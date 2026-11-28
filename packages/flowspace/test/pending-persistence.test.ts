import test, { type TestContext } from "node:test";
import { createHostState, MAX_NATIVE_MESSAGES, capMapSize, pruneHostState, MAX_CONTROL_AUDIT } from "../src/host/state.ts";
import { emptyDocument, newNode, newEdge, newFlowNode } from "../src/core/document.ts";
import { type FlowspaceRun, type RunStep, type MessageLink, type DirectorBatch, type ControlAuditEntry, type CanvasWatchRecord, type FlowspaceDocument, type DraftResult, type DraftRequest, type PendingItem } from "../src/types.ts";
import { DocumentService } from "../src/host/documentService.ts";
import assert from "node:assert/strict";
import { SnapshotFeed } from "../src/host/snapshotFeed.ts";
import { type PendingItemSources, derivePendingItems } from "../src/host/pendingItems.ts";
import { installNativePending } from "../src/host/nativePending.ts";
import { Scheduler } from "../src/core/scheduler.ts";
import { createDraftPersistence, reconcileCanvasDrafts } from "../src/client/draftPersistence.ts";
import { type CanvasBridge } from "../src/client/bridge.ts";
import { pendingActions } from "../src/client/surfaces/PendingItemsView.tsx";

function fakeTable<V>() {
  const data = new Map<string, V>();
  let puts = 0;
  let deletes = 0;
  return {
    get: (k: string) => data.get(k),
    put: async (k: string, v: V) => {
      puts++;
      data.set(k, v);
    },
    delete: async (k: string) => {
      deletes++;
      data.delete(k);
    },
    keys: () => data.keys(),
    entries: () => data.entries(),
    counts: () => ({ puts, deletes }),
  };
}

function makeRun(id: string, state: FlowspaceRun["state"] = "running"): FlowspaceRun {
  return {
    id,
    title: `Run ${id}`,
    origin: "canvas",
    state,
    createdAt: 1000,
    scope: null,
    roots: [],
    participants: [],
    graph: { nodes: [], edges: [] },
    steps: [],
    tokens: [],
    notes: [],
  };
}

test("DocumentService.persist skips unchanged documents, templates, snapshots, and historical runs", async () => {
  const docs = fakeTable<unknown>();
  const templates = fakeTable<unknown>();
  const snapshots = fakeTable<unknown>();
  const runs = fakeTable<unknown>();
  const domain = {
    table: (name: string) => {
      if (name === "documents") return docs;
      if (name === "templates") return templates;
      if (name === "snapshots") return snapshots;
      if (name === "runs") return runs;
      throw new Error(`unexpected table ${name}`);
    },
  };

  const state = createHostState();
  state.doc = {
    ...emptyDocument(),
    templates: [
      {
        id: "tpl-1",
        title: "T1",
        description: "",
        revision: 1,
        nodes: [],
        edges: [],
        createdAt: 1,
      },
    ],
    snapshots: [
      {
        id: "snap-1",
        title: "S1",
        createdAt: 1,
        nodes: [],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      },
    ],
  };
  state.runs.push(makeRun("run-old", "completed"), makeRun("run-live", "running"));

  let arenaSettles = 0;
  let publishes = 0;
  const service = new DocumentService({
    ctx: { logger: { warn: () => {} } } as never,
    domain: domain as never,
    state,
    arena: {
      settle: async () => {
        arenaSettles++;
      },
    } as never,
    teamAssets: {} as never,
    teams: {} as never,
    runtime: {} as never,
    workspaceFs: {} as never,
    getScheduler: () => ({}) as never,
    getContainers: () => ({ changes: () => [] }) as never,
    getDataFileWatch: () => ({ sync: async () => {} }) as never,
    getReferences: () => ({ syncLiveReferenceVersions: () => ({}) }) as never,
    getIngestor: () => ({}) as never,
    publish: () => {
      publishes++;
    },
  });

  // First persist after seed: nothing changed -> 0 table writes, 1 arena settle for completed run-old
  await service.persist();
  assert.equal(docs.counts().puts, 0);
  assert.equal(templates.counts().puts, 0);
  assert.equal(snapshots.counts().puts, 0);
  assert.equal(runs.counts().puts, 0);
  assert.equal(arenaSettles, 1);
  assert.equal(publishes, 1);

  // Mutate ONLY run-live: should write ONLY run-live (0 doc/template/snapshot puts, 0 re-settle)
  state.runs[1].notes.push("step 1");
  await service.persist();
  assert.equal(docs.counts().puts, 0);
  assert.equal(templates.counts().puts, 0);
  assert.equal(snapshots.counts().puts, 0);
  assert.equal(runs.counts().puts, 1);
  assert.equal(arenaSettles, 1);
  assert.equal(publishes, 2);

  // Silent persist writes changed run without incrementing publishes
  state.runs[1].state = "completed";
  await service.persist({ silent: true });
  assert.equal(runs.counts().puts, 2);
  assert.equal(arenaSettles, 2);
  assert.equal(publishes, 2);

  const revNode = newNode("agent", 0, 0, "Revision checks");
  revNode.task = "draft";
  revNode.draft = "draft";
  state.doc.nodes.push(revNode);
  await service.persist({ silent: true });
  const structureRevision = state.doc.docRevision ?? 0;
  assert.equal(state.elementRevs.nodes.get(revNode.id), structureRevision);
  revNode.x += 96;
  await service.persist({ silent: true });
  assert.equal((state.layoutRevs.get(revNode.id) ?? 0) <= (state.doc.docRevision ?? 0), true);
  assert.equal(state.elementRevs.nodes.get(revNode.id), structureRevision);
  revNode.draft = "edited draft";
  await service.persist({ silent: true });
  assert.equal((state.draftRevs.get(revNode.id) ?? 0) <= (state.doc.docRevision ?? 0), true);
  assert.equal(state.elementRevs.nodes.get(revNode.id), structureRevision);

  // Repeat persist with no changes: 0 extra writes and 0 extra arena settles
  await service.persist({ silent: true });
  assert.equal(runs.counts().puts, 2);
  assert.equal(arenaSettles, 2);
});

test("pruneHostState removes deleted nodes and bounds nativeMessages", () => {
  const state = createHostState();
  const kept = newNode("agent", 0, 0, "Kept");
  state.doc.nodes.push(kept);
  state.live.set(kept.id, {
    nodeId: kept.id,
    sessionId: "s-kept",
    running: false,
    output: "",
    seq: 1,
    pendingInput: [],
  });
  state.live.set("removed-node", {
    nodeId: "removed-node",
    sessionId: "s-removed",
    running: false,
    output: "",
    seq: 1,
    pendingInput: [],
  });
  state.nativeOperations.set("removed-node:git", {
    nodeId: "removed-node",
    kind: "git",
    command: "git status",
    at: 1,
    seq: 1,
  });
  state.injectedSteps.add("stale-step");

  for (let i = 0; i < MAX_NATIVE_MESSAGES + 25; i++) {
    state.nativeMessages.set(`m-${i}`, {
      id: `m-${i}`,
      fromSessionId: "a",
      toSessionId: "b",
      kind: "agent-message",
      text: "hi",
      seq: i,
      time: i,
    });
  }
  capMapSize(state.nativeMessages, MAX_NATIVE_MESSAGES);
  pruneHostState(state);

  assert.equal(state.live.has(kept.id), true);
  assert.equal(state.live.has("removed-node"), false);
  assert.equal(state.nativeOperations.size, 0);
  assert.equal(state.injectedSteps.size, 0);
  assert.equal(state.nativeMessages.size, MAX_NATIVE_MESSAGES);
  assert.equal(state.nativeMessages.has("m-0"), false);
  assert.equal(state.nativeMessages.has(`m-${MAX_NATIVE_MESSAGES + 24}`), true);
});

test("snapshot followers get the current state immediately and coalesce bursts without replaying stale states", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let state = 0, reads = 0;
  const feed = new SnapshotFeed(() => { reads++; return state; });
  const controller = new AbortController();
  const first = feed.follow(controller.signal);
  assert.equal((await first.next()).value, 0);
  const update = first.next();
  for (state = 1; state <= 15; state++) {
    feed.publish();
    t.mock.timers.tick(1);
  }
  assert.equal(reads, 1);
  const second = feed.follow(controller.signal);
  state = 15;
  assert.equal((await second.next()).value, 15);
  const later = second.next();
  t.mock.timers.tick(1);
  assert.equal((await update).value, 15);
  assert.equal(reads, 3);
  state = 16;
  feed.publish();
  t.mock.timers.tick(16);
  assert.equal((await later).value, 16);
  state = 17;
  feed.publish();
  t.mock.timers.tick(16);
  assert.equal((await first.next()).value, 17);

  const pending = first.next();
  controller.abort();
  assert.ok((await pending).done);
  assert.ok((await second.next()).done);
});

test("closing a feed with pending changes ends waiting streams without reading the disposed Host", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0;
  const feed = new SnapshotFeed(() => ++reads);
  feed.publish();
  assert.equal(reads, 0);
  const stream = feed.follow(new AbortController().signal);
  assert.equal((await stream.next()).value, 1);
  const pending = stream.next();
  feed.publish();
  feed.close();
  t.mock.timers.tick(32);
  assert.ok((await pending).done);
  assert.equal(reads, 1);
});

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

test("Host derives every human input, execution approval and check blocker exactly once", () => {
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

test("Host keeps token gates distinct and excludes delays, settled and invalid gates", () => {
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

test("Host derives independent held messages, native requests and one actionable trigger queue", () => {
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

test("native installation prepends observers, hydrates cold sessions and follows projection changes", async () => {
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

function table() {
  const rows = new Map<string, unknown>();
  const calls: { kind: "put" | "delete"; id: string }[] = [];
  let failPut = false, failDelete = false;
  let onPut: (() => Promise<void>) | undefined;
  return { rows, calls, get: (id: string) => rows.get(id), keys: () => rows.keys(), entries: () => rows.entries(),
    put: async (id: string, value: unknown) => {
      calls.push({ kind: "put", id });
      if (failPut) { failPut = false; throw Error("put failed"); }
      await onPut?.(); rows.set(id, structuredClone(value));
    },
    delete: async (id: string) => {
      calls.push({ kind: "delete", id });
      if (failDelete) { failDelete = false; throw Error("delete failed"); }
      rows.delete(id);
    },
    rejectPut: () => { failPut = true; }, rejectDelete: () => { failDelete = true; },
    interceptPut: (callback: (() => Promise<void>) | undefined) => { onPut = callback; },
  };
}

function batch(id: string): DirectorBatch {
  return { id, kind: "apply", at: 1, actorNodeId: "director", actorSessionId: "director-session", turnKey: "turn", baseDocRevision: 0,
    resultDirectorRevision: 1, summary: id, opsCount: 1, createdNodeIds: [], updatedNodeIds: [], deletedNodeIds: [], createdEdgeIds: [],
    updatedEdgeIds: [], deletedEdgeIds: [], beforeNodes: [], beforeEdges: [], afterNodes: [], afterEdges: [], elementStatuses: {} };
}

function audit(id: string): ControlAuditEntry {
  return { id, at: 1, actorNodeId: "actor", actorSessionId: "session", actorRole: "operator", tool: "inspect", targetIds: [], summary: id, ok: true };
}

function watch(id: string): CanvasWatchRecord {
  return { id, watcherRunId: "run", watcherStepId: "step", watcherNodeId: "agent", watcherSessionId: "session", targetRunIds: [],
    mode: "any", terminalEvents: [], edgeEvents: [], cursors: {}, state: "active", createdAt: 1, deadlineAt: 20000, deliveryAttempt: 0 };
}

function persistenceFixture(t: TestContext, seeded = false) {
  const state = createHostState();
  const a = { ...newNode("agent", 0, 0, "Agent A"), id: "a", task: "First task", draft: "first" },
    b = { ...newNode("agent", 400, 0, "Agent B"), id: "b", task: "Second task", draft: "second" };
  state.doc = { ...emptyDocument(), docRevision: 3, nodes: [a, b] };
  if (seeded) { state.directorBatches = [batch("batch")]; state.controlAudit = [audit("audit")]; state.watches = [watch("watch")]; }
  const tables = Object.fromEntries(["documents", "templates", "snapshots", "runs", "director_batches", "control_audit", "watches"].map(name => [name, table()]));
  tables.documents.rows.set("main", structuredClone(state.doc));
  for (const [name, rows] of [["director_batches", state.directorBatches], ["control_audit", state.controlAudit], ["watches", state.watches]] as const)
    for (const row of rows) tables[name].rows.set(row.id, structuredClone(row));
  let publishes = 0;
  const scheduler = new Scheduler({} as never, { document: () => state.doc, changed: async () => {}, bound: async () => {}, submitted: async () => {} }, state.runs);
  const service = new DocumentService({ state, domain: { table: (name: string) => tables[name] } as never,
    ctx: { logger: { warn() {} }, sessionController: { rename: async () => {} } } as never,
    arena: { settle: async () => {} } as never, teams: { isLead: () => false, ownsNode: () => true, sync: async () => {} } as never,
    teamAssets: {} as never, runtime: {} as never, workspaceFs: { trackWorktree() {} } as never,
    getScheduler: () => scheduler, getContainers: () => ({ changes: () => [] }) as never,
    getDataFileWatch: () => ({ sync: async () => {} }) as never,
    getReferences: () => ({ syncLiveReferenceVersions() {}, invalidateFileFingerprints() {}, pruneToolRestrictions() {} }) as never,
    getIngestor: () => ({}) as never, publish: () => { publishes++; },
  });
  t.after(async () => { service.dispose(); await scheduler.dispose(); });
  const persisted = () => tables.documents.rows.get("main") as FlowspaceDocument;
  return { state, service, scheduler, tables, a, b, persisted, publishes: () => publishes };
}

const deferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
};

test("persist seeds and incrementally writes/deletes only changed director, audit and watch rows", async t => {
  const f = persistenceFixture(t, true), names = ["director_batches", "control_audit", "watches"];
  await f.service.persist(); await f.service.persist();
  for (const name of names) assert.deepEqual(f.tables[name].calls, []);
  f.state.directorBatches[0].summary = "Updated director"; await f.service.persist();
  assert.deepEqual(f.tables.director_batches.calls, [{ kind: "put", id: "batch" }]);
  assert.deepEqual(f.tables.control_audit.calls, []); assert.deepEqual(f.tables.watches.calls, []);
  f.state.controlAudit[0].ok = false; f.state.watches[0].deliveryAttempt = 1; await f.service.persist();
  assert.deepEqual(f.tables.control_audit.calls, [{ kind: "put", id: "audit" }]);
  assert.deepEqual(f.tables.watches.calls, [{ kind: "put", id: "watch" }]);
  f.state.directorBatches.push(batch("new-batch")); f.state.controlAudit.push(audit("new-audit")); f.state.watches.push(watch("new-watch"));
  await f.service.persist();
  for (const name of names) assert.equal(f.tables[name].calls.length, 2);
  f.state.directorBatches.shift(); f.state.controlAudit.shift(); f.state.watches.shift(); await f.service.persist();
  for (const [name, id] of [["director_batches", "batch"], ["control_audit", "audit"], ["watches", "watch"]]) {
    assert.deepEqual(f.tables[name].calls.at(-1), { kind: "delete", id }); assert.equal(f.tables[name].rows.has(id), false);
  }
  await f.service.persist(); for (const name of names) assert.equal(f.tables[name].calls.length, 3);
});

test("incremental caches retry failed puts/deletes and respect director/audit retention", async t => {
  const f = persistenceFixture(t, true);
  for (const [name, change] of [["director_batches", () => { f.state.directorBatches[0].summary += " changed"; }],
    ["control_audit", () => { f.state.controlAudit[0].summary += " changed"; }], ["watches", () => { f.state.watches[0].deliveryAttempt++; }]] as const) {
    change(); f.tables[name].rejectPut(); await assert.rejects(f.service.persist(), /put failed/);
    await f.service.persist(); assert.equal(f.tables[name].calls.filter(call => call.kind === "put").length, 2);
    await f.service.persist(); assert.equal(f.tables[name].calls.filter(call => call.kind === "put").length, 2);
  }
  f.state.watches = []; f.tables.watches.rejectDelete(); await assert.rejects(f.service.persist(), /delete failed/);
  await f.service.persist(); assert.equal(f.tables.watches.rows.size, 0);
  assert.equal(f.tables.watches.calls.filter(call => call.kind === "delete").length, 2);
  f.state.directorBatches = Array.from({ length: 101 }, (_, i) => batch(`b${i}`));
  f.state.controlAudit = Array.from({ length: MAX_CONTROL_AUDIT + 1 }, (_, i) => audit(`a${i}`));
  await f.service.persist(); assert.equal(f.tables.director_batches.rows.size, 100);
  assert.equal(f.tables.control_audit.rows.size, MAX_CONTROL_AUDIT);
  assert.equal(f.tables.director_batches.rows.has("b0"), false); assert.equal(f.tables.control_audit.rows.has("a0"), false);
  const counts = [f.tables.director_batches.calls.length, f.tables.control_audit.calls.length];
  await f.service.persist(); assert.deepEqual([f.tables.director_batches.calls.length, f.tables.control_audit.calls.length], counts);
});

test("draft uses node-scoped CAS, advances revisions and keeps old sequential callers working", async t => {
  const f = persistenceFixture(t);
  const first = await f.service.draft({ nodeId: "a", draft: "stream one", expectedRevision: 3, expectedDraft: "first" });
  assert.equal(first.draft, "stream one"); assert.ok(first.docRevision > 3); assert.equal(first.draftRevision, first.docRevision);
  assert.equal(f.state.elementRevs.nodes.get("a"), 3); assert.equal(f.state.draftRevs.get("a"), first.draftRevision);
  assert.equal(f.persisted().nodes[0].draft, "stream one");
  await assert.rejects(f.service.draft({ nodeId: "a", draft: "stale", expectedRevision: 3 }), /草稿已由其他操作更新/);
  await assert.rejects(f.service.draft({ nodeId: "a", draft: "stale", expectedDraft: "first" }), /草稿已由其他操作更新/);
  const other = await f.service.draft({ nodeId: "b", draft: "other node", expectedRevision: 3 });
  assert.ok(other.docRevision > first.docRevision);
  const next = await f.service.draft({ nodeId: "a", draft: "stream two", expectedRevision: first.docRevision, expectedDraft: first.draft });
  assert.ok(next.docRevision > other.docRevision);
  const count = f.tables.documents.calls.length;
  const duplicate = await f.service.draft({ nodeId: "a", draft: "stream two", expectedRevision: 0, expectedDraft: "first" });
  assert.equal(duplicate.docRevision, next.docRevision); assert.equal(f.tables.documents.calls.length, count);
  await f.service.draft({ nodeId: "a", draft: "legacy sequential" });
  assert.equal(f.persisted().nodes[0].draft, "legacy sequential");
});

test("real Scheduler queue preserves newer drafts against stale canvas saves and legacy queued drafts", async t => {
  const f = persistenceFixture(t), stale = structuredClone(f.state.doc);
  stale.nodes[0].x = 96;
  const gate = deferred(), entered = deferred();
  const barrier = f.scheduler.transact(async () => { entered.resolve(); await gate.promise; });
  await entered.promise;
  const write = f.service.draft({ nodeId: "a", draft: "latest native input", expectedDraft: "first" });
  const layout = f.service.save(stale);
  const legacy = f.service.draft({ nodeId: "a", draft: "legacy stale input" });
  const rejected = assert.rejects(legacy, /草稿已由其他操作更新/);
  gate.resolve(); await barrier; await write; const accepted = await layout; await rejected;
  assert.equal(accepted.nodes[0].x, 96); assert.equal(accepted.nodes[0].draft, "latest native input");
  assert.equal(f.persisted().nodes[0].draft, "latest native input");
  const outgoing = structuredClone(f.state.doc); outgoing.nodes[0].draft = "full save change";
  const save = f.service.save(outgoing);
  const oldDraft = f.service.draft({ nodeId: "a", draft: "previous editor state", expectedDraft: "latest native input" });
  const rejects = assert.rejects(oldDraft, /草稿已由其他操作更新/);
  await save; await rejects; assert.equal(f.persisted().nodes[0].draft, "full save change");
});

test("draft document-write failure restores document/revision state and retry commits once", async t => {
  const f = persistenceFixture(t), before = structuredClone(f.state.doc), revisions = [...f.state.draftRevs];
  f.tables.documents.rejectPut();
  await assert.rejects(f.service.draft({ nodeId: "a", draft: "retry safely", expectedDraft: "first" }), /put failed/);
  assert.deepEqual(f.state.doc, before); assert.deepEqual([...f.state.draftRevs], revisions);
  assert.deepEqual(f.persisted(), before); assert.equal(f.publishes(), 0);
  const saved = await f.service.draft({ nodeId: "a", draft: "retry safely", expectedDraft: "first" });
  assert.equal(saved.docRevision, 4); assert.equal(f.persisted().nodes[0].draft, "retry safely"); assert.equal(f.publishes(), 1);
});

test("an auxiliary-table failure never rolls back an already committed draft and retries idempotently", async t => {
  const f = persistenceFixture(t, true); f.state.watches[0].deliveryAttempt = 2; f.tables.watches.rejectPut();
  await assert.rejects(f.service.draft({ nodeId: "a", draft: "committed", expectedDraft: "first" }), /put failed/);
  assert.equal(f.state.doc.nodes[0].draft, "committed"); assert.equal(f.persisted().nodes[0].draft, "committed");
  const revision = f.state.doc.docRevision, writes = f.tables.documents.calls.length;
  const accepted = await f.service.draft({ nodeId: "a", draft: "committed", expectedDraft: "first" });
  assert.equal(accepted.docRevision, revision); assert.equal(f.tables.documents.calls.length, writes);
  assert.equal((f.tables.watches.rows.get("watch") as CanvasWatchRecord).deliveryAttempt, 2);
});

test("deferred persistence waits for the Scheduler transaction before touching storage", async t => {
  const f = persistenceFixture(t), gate = deferred(), entered = deferred();
  const blocker = f.scheduler.transact(async () => { entered.resolve(); await gate.promise; }); await entered.promise;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  f.state.doc.nodes[0].draft = "deferred"; f.service.schedulePersist();
  t.mock.timers.tick(400);
  assert.equal(f.tables.documents.calls.length, 0);
  gate.resolve(); await blocker; await f.scheduler.transact(async () => {});
  assert.equal(f.tables.documents.calls.length, 1); assert.equal(f.persisted().nodes[0].draft, "deferred");
});

test("streaming draft saves serialize against acknowledgements even before any snapshot arrives", async () => {
  const gate = deferred<DraftResult>(), sent: DraftRequest[] = [];
  const persist = createDraftPersistence("a", { draft: "base", docRevision: 3 }, async request => {
    sent.push(request);
    return sent.length === 1 ? gate.promise : { draft: request.draft, docRevision: 5, draftRevision: 5 };
  });
  const first = persist("one"), second = persist("two"), duplicate = persist("two");
  await Promise.resolve(); assert.equal(sent.length, 1);
  gate.resolve({ draft: "one", docRevision: 4, draftRevision: 4 });
  await Promise.all([first, second, duplicate]);
  assert.deepEqual(sent, [{ nodeId: "a", draft: "one", expectedRevision: 3, expectedDraft: "base" },
    { nodeId: "a", draft: "two", expectedRevision: 4, expectedDraft: "one" }]);
});

test("failed editor writes retain their expected base and never silently retry as a blind overwrite", async () => {
  const sent: DraftRequest[] = [];
  const persist = createDraftPersistence("a", { draft: "base", docRevision: 3 }, async request => {
    sent.push(request); if (sent.length === 1) throw Error("draft conflict");
    return { draft: request.draft, docRevision: 4, draftRevision: 4 };
  });
  await assert.rejects(persist("new"), /draft conflict/); await persist("new");
  assert.deepEqual(sent[0], sent[1]); assert.equal(sent[1].expectedDraft, "base");
});

test("canvas acknowledgement merges current drafts and revision without overwriting newer local edits", () => {
  const base = { ...emptyDocument(), docRevision: 3, nodes: [{ ...newNode("agent", 0, 0, "Agent"), id: "a", draft: "base" }] };
  const host = structuredClone(base); host.docRevision = 4; host.nodes[0].draft = "Host latest";
  const local = structuredClone(base); local.nodes[0].x = 120;
  const accepted = reconcileCanvasDrafts(base, local, host);
  assert.equal(accepted.docRevision, 4); assert.equal(accepted.nodes[0].x, 120); assert.equal(accepted.nodes[0].draft, "Host latest");
  local.nodes[0].draft = "typed after submission";
  const concurrent = reconcileCanvasDrafts(base, local, host);
  assert.equal(concurrent.nodes[0].draft, "typed after submission"); assert.equal(concurrent.docRevision, 3);
  const repeated = reconcileCanvasDrafts(host, concurrent, { ...host, docRevision: 5 });
  assert.equal(repeated.nodes[0].draft, "typed after submission"); assert.equal(repeated.docRevision, 3, "a second snapshot cannot erase the unresolved draft base");
  assert.equal(reconcileCanvasDrafts(host, accepted, base), accepted, "older snapshots cannot move revisions backwards");
  assert.equal(base.nodes[0].draft, "base"); assert.equal(host.nodes[0].x, 0);
});

test("rapid native submit/clear/new input keeps the empty acknowledgement before the next draft", async t => {
  const f = persistenceFixture(t);
  const persist = createDraftPersistence("a", { draft: "first", docRevision: 3 }, request => f.service.draft(request));
  await persist("submitted prompt");
  await f.scheduler.transact(async () => { f.state.doc.nodes[0].draft = ""; await f.service.persist(); });
  const clear = persist(""), next = persist("next prompt before snapshot"), latest = persist("next prompt complete");
  await Promise.all([clear, next, latest]);
  assert.equal(f.persisted().nodes[0].draft, "next prompt complete");
  assert.equal(f.state.draftRevs.get("a"), f.state.doc.docRevision);
});

test("save acknowledgements preserve concurrent local text without granting a conflicting draft a fresh base", () => {
  const base = { ...emptyDocument(), docRevision: 1, nodes: [{ ...newNode("agent", 0, 0, "A"), id: "a", draft: "base" }] };
  const sent = structuredClone(base); sent.nodes[0].x = 50;
  const local = structuredClone(sent); local.nodes[0].draft = "typed in flight";
  const accepted = structuredClone(sent); accepted.docRevision = 2;
  const normal = reconcileCanvasDrafts(sent, local, accepted);
  assert.equal(normal.docRevision, 2); assert.equal(normal.nodes[0].draft, "typed in flight");
  accepted.nodes[0].draft = "another editor";
  const conflict = reconcileCanvasDrafts(sent, local, accepted);
  assert.equal(conflict.docRevision, 1); assert.equal(conflict.nodes[0].draft, "typed in flight");
});

test("shared pending actions route exact Host identities and retain loop extension, dismiss, messages and trigger controls", async () => {
  const calls: unknown[][] = [];
  const bridge = Object.fromEntries(["extendLoop", "release", "openChat", "resumeWatchedStep", "remindEmission", "command", "releaseMessage", "discardMessage", "drainTrigger", "skipTriggerInbox"]
    .map(method => [method, (...args: unknown[]) => { calls.push([method, ...args]); return Promise.resolve(); }])) as unknown as CanvasBridge;
  const base = { id: "pending", nodeId: "target", title: "Target", detail: "", createdAt: 1 };
  const token: PendingItem = { ...base, kind: "token", runId: "run-A", tokenId: "token-B", edgeId: "edge-C", sourceNodeId: "source", gate: "confirmation" };
  for (const gate of ["confirmation", "boundary", "plan"] as const) {
    const actions = pendingActions({ ...token, gate }, bridge);
    assert.deepEqual(actions.map(action => action.id), ["release", "dismiss"]);
    await actions[0].invoke(); await actions[1].invoke();
  }
  await pendingActions({ ...token, gate: "loop-cap" }, bridge)[0].invoke();
  await pendingActions({ ...base, kind: "native-approval", sessionId: "session-Z", interactionKind: "approval" }, bridge)[0].invoke();
  await pendingActions({ ...base, kind: "watch", runId: "run-A", stepId: "step-B" }, bridge)[0].invoke();
  await pendingActions({ ...base, kind: "emission", runId: "run-C", stepId: "step-D" }, bridge)[0].invoke();
  await pendingActions({ ...base, kind: "budget", runId: "run-A", dimension: "tokens", value: 101, limit: 100 }, bridge)[0].invoke();
  for (const action of pendingActions({ ...base, kind: "message", messageId: "message-D", linkId: "pipe-E", fromNodeId: "sender" }, bridge)) await action.invoke();
  for (const action of pendingActions({ ...base, kind: "trigger", eventId: "head-F", queuedCount: 9 }, bridge)) await action.invoke();
  assert.deepEqual(calls, [
    ...Array.from({ length: 3 }, () => [["release", "run-A", "token-B", true], ["release", "run-A", "token-B", false]]).flat(),
    ["extendLoop", { runId: "run-A", edgeId: "edge-C", nodeId: "target", extraRounds: 1 }],
    ["openChat", "session-Z"], ["resumeWatchedStep", "run-A", "step-B"], ["remindEmission", "run-C", "step-D"], ["command", "run-A", "resume"],
    ["releaseMessage", { id: "message-D" }], ["discardMessage", { id: "message-D" }],
    ["drainTrigger", { nodeId: "target" }], ["skipTriggerInbox", { nodeId: "target" }],
  ]);
});
