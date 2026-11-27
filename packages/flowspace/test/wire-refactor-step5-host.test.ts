import assert from "node:assert/strict";
import test from "node:test";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { derivePendingItems, type PendingItemSources } from "../src/host/pendingItems.ts";
import { NativePendingTracker, installNativePending } from "../src/host/nativePending.ts";
import { MessageService } from "../src/host/messages/messageService.ts";
import { MessageAdapterRegistry } from "../src/host/messages/adapterRegistry.ts";
import type { StoredMessage } from "../src/host/messages/messageStore.ts";
import type { FlowspaceRun, MessageLink, RunStep } from "../src/types.ts";

function fixture() {
  const document = emptyDocument(), source = { ...newNode("agent", 0, 0), id: "source", title: "Source", sessionId: "session" };
  const target = { ...newNode("agent", 500, 0), id: "target", title: "Target" };
  const edge = { ...newEdge(source.id, target.id), id: "edge" };
  document.nodes = [source, target]; document.edges = [edge];
  const run: FlowspaceRun = { id: "run", title: "Pending run", origin: "canvas", state: "waiting", createdAt: 1,
    scope: null, roots: [source.id], participants: [source.id, target.id], graph: { nodes: document.nodes, edges: document.edges },
    steps: [], tokens: [], notes: [] };
  const input: PendingItemSources = { document, runs: [run], native: [], messages: [], triggers: [], triggerStatuses: [] };
  const step = (id: string, extra: Partial<RunStep> = {}): RunStep => ({ id, nodeId: target.id, state: "awaiting", requestId: id,
    iteration: 1, task: "Task", sources: [], createdAt: 2, ...extra });
  return { input, document, run, source, target, edge, step };
}

test("Step 5 Host derives every human input, execution approval and check blocker exactly once", () => {
  const f = fixture();
  const cases = [
    { id: "approve", node: f.target, humanKind: "approval", human: { question: "Approve handoff", options: ["yes", "no"] } },
    { id: "form", node: newFlowNode("flowspace/human-form", 0, 0), humanKind: "form", human: { question: "Owner", options: ["out"], fields: [{ name: "owner", label: "Owner", type: "text" as const }] } },
    { id: "select", node: newFlowNode("flowspace/human-choice", 0, 0), humanKind: "select", human: { question: "Choose", options: ["A", "B"] } },
    { id: "score", node: newFlowNode("flowspace/human-score", 0, 0), humanKind: "score", human: { question: "Rate", options: ["out"], fields: [{ name: "score", label: "Rate", type: "score" as const }] } },
    { id: "review", node: newFlowNode("flowspace/human-review", 0, 0), humanKind: "review", human: { question: "Review", options: ["out"], fields: [{ name: "review", label: "Review", type: "review" as const }] } },
  ];
  f.run.graph.nodes = [...f.document.nodes, ...cases.slice(1).map(value => value.node)];
  f.run.steps = cases.map(value => f.step(value.id, { nodeId: value.node.id, human: value.human }));
  f.run.steps.push(f.step("execute", { executionApproval: { hash: "frozen-config", approved: false, reason: "tainted" },
    human: { operation: true, question: "Confirm terminal command", options: ["execute", "reject"] } }),
  f.step("check", { checkLimitReached: true, human: { humanOnly: true, question: "2 checks failed", options: ["proceed", "error", "retry-check"] } }));
  const before = structuredClone(f.input), result = derivePendingItems(f.input);
  assert.deepEqual(result.filter(item => item.kind === "human").map(item => [item.stepId, item.humanKind, item.detail]).sort(),
    cases.map(value => [value.id, value.humanKind, value.human.question]).sort());
  assert.deepEqual(result.filter(item => item.kind !== "human").map(item => [item.kind, item.id, item.detail]),
    [["check", "step:run:check", "2 checks failed"], ["execution-approval", "step:run:execute", "Confirm terminal command"]]);
  assert.equal(result.length, 7); assert.deepEqual(f.input, before);
  for (const state of ["completed", "cancelled", "interrupted", "error"] as const) {
    f.run.state = state; assert.deepEqual(derivePendingItems(f.input), [], state);
  }
});

test("Step 5 Host keeps token gates distinct and excludes delays, settled and invalid gates", () => {
  const f = fixture(), source = { id: "source-output", sourceNodeId: f.source.id, title: "Source", kind: "text" as const,
    text: "Validated input", capturedAt: 1 };
  const token = (id: string, flags = {}) => ({ id, edgeId: f.edge.id, stepId: "previous", source, createdAt: 3,
    ready: false, consumed: false, boundary: false, dismissed: false, ...flags });
  f.run.tokens = [token("confirmation"), token("boundary", { boundary: true }), token("plan", { planGate: true }),
    token("loop", { loopCapReached: true }), token("delayed", { delayUntil: 999 }),
    token("delayed-manual", { delayUntil: 999, needsRelease: true }), token("ready", { ready: true }),
    token("consumed", { consumed: true }), token("dismissed", { dismissed: true }), token("missing", { edgeId: "missing" })];
  const result = derivePendingItems(f.input);
  assert.deepEqual(result.map(item => item.kind === "token" ? [item.tokenId, item.gate] : []).sort(),
    [["boundary", "boundary"], ["confirmation", "confirmation"], ["delayed-manual", "confirmation"], ["loop", "loop-cap"], ["plan", "plan"]]);
  for (const item of result) assert.deepEqual([item.nodeId, item.title, item.detail], ["target", "Source → Target", "Validated input"]);
});

test("Step 5 Host preserves structured-output reminders in error/completed runs and suppresses repeats", () => {
  const f = fixture();
  f.run.steps = [f.step("missing-output", { state: "error", error: "No flow_emit call", emission: {
    missing: true, closed: true, items: [], calls: [], total: 0, limit: 100,
  } })];
  for (const state of ["error", "completed", "running", "waiting"] as const) {
    f.run.state = state;
    assert.deepEqual(derivePendingItems(f.input), [{ id: "emission:run:missing-output", kind: "emission", runId: "run",
      stepId: "missing-output", nodeId: "target", title: "Target", detail: "No flow_emit call", createdAt: 2 }], state);
  }
  for (const state of ["paused", "cancelled", "interrupted"] as const) {
    f.run.state = state; assert.deepEqual(derivePendingItems(f.input), [], state);
  }
  f.run.state = "error";
  f.run.steps[0].emission!.reminderStepId = "retry-step";
  assert.deepEqual(derivePendingItems(f.input), []);
  delete f.run.steps[0].emission!.reminderStepId; f.run.steps[0].emission!.missing = false;
  assert.deepEqual(derivePendingItems(f.input), []);
});

test("Step 5 Host exposes breakpoint/watch and a single budget resume item", () => {
  const f = fixture();
  const debug = { reason: "breakpoint" as const, tools: [], originalTask: "Inspect", continuation: false, references: [] };
  f.run.steps = [f.step("break", { debug }), f.step("budget", { debug: { ...debug, reason: "budget" } }),
    f.step("watch", { watching: { summary: "Dependent run ended", resumeRequired: true, watchIds: ["w"], targetRunIds: ["child"], wakeups: 1, maxWakeups: 2 } }),
    f.step("automatic-watch", { watching: { summary: "Still watching", watchIds: ["w"], targetRunIds: ["child"], wakeups: 0, maxWakeups: 2 } })];
  f.run.budgetPause = { nodeId: "target", dimension: "tokens", value: 1001, limit: 1000, at: 5 };
  const result = derivePendingItems(f.input);
  assert.deepEqual(result.map(item => item.kind), ["debug", "watch", "budget"]);
  assert.deepEqual(result[2], { id: "budget:run", kind: "budget", runId: "run", nodeId: "target", title: "Target",
    detail: "tokens: 1001 / 1000", createdAt: 5, dimension: "tokens", value: 1001, limit: 1000 });
  f.run.steps[0].state = "completed"; assert.equal(derivePendingItems(f.input).some(item => item.kind === "debug"), false);
});

test("Step 5 Host derives independent held messages, native requests and one actionable trigger queue", () => {
  const f = fixture();
  f.document.messageLinks = [{ id: "pipe", a: { nodeId: "source", portId: "message" }, b: { nodeId: "target", portId: "message" }, enabled: false } as MessageLink];
  f.input.native = [{ id: "approval-7", sessionId: "session", kind: "approval", detail: "Allow terminal", createdAt: 3 },
    { id: "foreign", sessionId: "not-on-canvas", kind: "question", detail: "unrelated", createdAt: 2 }];
  f.input.messages = [{ id: "held-1", linkId: "pipe", nodeId: "target", fromNodeId: "source", preview: "Hand over report", reason: "Waiting for release", createdAt: 4 },
    { id: "removed", linkId: "removed-pipe", nodeId: "target", fromNodeId: "source", preview: "stale", createdAt: 1 }];
  f.input.triggers = [{ nodeId: "source", eventId: "event-1", summary: "File changed", at: 5, count: 4 }];
  f.input.triggerStatuses = [{ id: "source", hits: 2, missed: 0, pausedReason: "Global switch off" }];
  const result = derivePendingItems(f.input);
  assert.deepEqual(result, [
    { id: "native:session:approval-7", kind: "native-approval", nodeId: "source", title: "Source", detail: "Allow terminal", createdAt: 3, sessionId: "session", interactionKind: "approval" },
    { id: "message:held-1", kind: "message", nodeId: "target", title: "Target", detail: "Hand over report", reason: "Waiting for release", createdAt: 4, messageId: "held-1", linkId: "pipe", fromNodeId: "source" },
    { id: "trigger:source:event-1", kind: "trigger", nodeId: "source", title: "Source", detail: "Global switch off\nFile changed", createdAt: 5, eventId: "event-1", queuedCount: 4 },
  ]);
  f.document.nodes[1].removed = true;
  assert.equal(derivePendingItems(f.input).some(item => item.kind === "message"), false);
});

test("Step 5 held message source includes entries beyond recent three and excludes terminal/expired rows", () => {
  const f = fixture(), now = 9 * 86400_000;
  f.document.messageLinks = [{ id: "pipe", a: { nodeId: "source", portId: "message" }, b: { nodeId: "target", portId: "message" }, enabled: true } as MessageLink];
  const records: StoredMessage[] = Array.from({ length: 6 }, (_, index) => ({ preview: `Body ${index}`, envelope: {
    id: `m${index}`, linkId: "pipe", from: { nodeId: "source", portId: "message" }, to: { nodeId: "target", portId: "message" },
    state: "held", parts: [], hop: 0, seq: index + 1, attempts: 0, createdAt: now - 100, updatedAt: now,
  } }));
  records[4].envelope.state = "delivered"; records[5].envelope.createdAt = now - 7 * 86400_000;
  const service = new MessageService({ store: { records: () => structuredClone(records) } as never,
    adapters: new MessageAdapterRegistry(), document: () => f.document, fingerprint: () => "hash", isSessionTainted: () => false,
    markSession: async () => {}, now: () => now });
  assert.deepEqual(service.pendingMessages().map(item => [item.id, item.preview]), [["m0", "Body 0"], ["m1", "Body 1"], ["m2", "Body 2"], ["m3", "Body 3"]]);
});

test("Step 5 native waterfall tracking preserves outcomes, aborts and failures without answering", async () => {
  let changes = 0, invoked = 0;
  const tracker = new NativePendingTracker(() => changes++, () => 123);
  const abort = new AbortController();
  let finish!: (value: string) => void;
  const work = tracker.track("approval", { agent: { id: "s" }, toolName: "terminal", reason: "Write file", signal: abort.signal }, () => {
    invoked++; return new Promise<string>(resolve => { finish = resolve; });
  });
  assert.equal(invoked, 1);
  assert.deepEqual(tracker.list(["s"]), [{ id: "approval:1", sessionId: "s", kind: "approval", detail: "terminal\nWrite file", createdAt: 123 }]);
  abort.abort(); assert.deepEqual(tracker.list(["s"]), []); finish("rejected"); assert.equal(await work, "rejected");
  await assert.rejects(tracker.track("question", { agent: { id: "s" }, questions: [{ question: "Plan?" }] }, async () => { throw Error("native failure"); }), /native failure/);
  assert.deepEqual(tracker.list(["s"]), []); assert.equal(changes, 4);
  assert.equal(await tracker.track("approval", { agent: { id: "s" }, signal: abort.signal }, async () => "cancelled"), "cancelled");
  assert.deepEqual(tracker.list(["s"]), []);
});

test("Step 5 native continued-question projection deduplicates live requests and clears settled items", async () => {
  const tracker = new NativePendingTracker(() => {}, () => 99);
  tracker.project("s", { active: [{ callId: "call", questions: [{ question: "Pick a path" }], state: "open" }] });
  let finish!: (value: string) => void;
  const work = tracker.track("question", { agent: { id: "s" }, wait: { callId: "call" }, questions: [{ question: "Pick a path" }] },
    () => new Promise<string>(resolve => { finish = resolve; }));
  assert.equal(tracker.list(["s"]).length, 1); assert.equal(tracker.list(["s"])[0].createdAt, 99);
  finish("continued"); await work;
  assert.deepEqual(tracker.list(["s"]), [{ id: "call", sessionId: "s", kind: "question", detail: "Pick a path", createdAt: 0 }]);
  tracker.project("s", { active: [] }); assert.deepEqual(tracker.list(["s"]), []);
  tracker.project("s", { active: [{ callId: "new", questions: [{ question: "Another?" }], state: "continued" }] });
  tracker.clearSession("s"); assert.deepEqual(tracker.list(["s"]), []);
});

test("Step 5 native installation prepends observers, hydrates cold sessions and follows projection changes", async () => {
  const handlers = new Map<string, (...args: any[]) => any>(), options = new Map<string, unknown>();
  let changed = 0, project!: (session: { id: string }, key: string, value: unknown) => void;
  const cold = { active: [{ callId: "cold", questions: [{ question: "Resume review?" }], state: "continued" }] };
  const ctx = { on: (name: string, fn: (...args: any[]) => any, option?: unknown) => { handlers.set(name, fn); options.set(name, option); },
    sessionProjections: { onChanged: (fn: typeof project) => { project = fn; }, snapshot: () => ({ values: { userQuestions: cold } }) },
    sessions: { get: () => undefined }, sessionQuery: { observeSession: async () => ({ projections: { values: { userQuestions: cold } }, [Symbol.dispose]() {} }) },
  };
  const tracker = installNativePending(ctx as never, () => [{ ...newNode("agent", 0, 0), sessionId: "s" }], () => changed++);
  await tracker.hydrate(); assert.equal(tracker.list()[0].detail, "Resume review?");
  assert.deepEqual(options.get("approval/request"), { prepend: true });
  assert.deepEqual(options.get("user-questions/request"), { prepend: true });
  project({ id: "s" }, "userQuestions", { active: [] }); assert.deepEqual(tracker.list(), []);
  assert.equal(await handlers.get("approval/request")!({ agent: { id: "s" }, toolName: "write" }, async () => {
    assert.equal(tracker.list()[0].detail, "write"); return "allowed-once";
  }), "allowed-once");
  assert.deepEqual(tracker.list(), []); assert.equal(changed, 3);
});
