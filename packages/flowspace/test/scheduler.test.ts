import test, { type TestContext } from "node:test";
import { emptyDocument, newNode, newEdge, newFlowNode, newControlAgentNode } from "../src/core/document.ts";
import { cycleKeyOf, setCycleMaxRounds } from "../src/core/graph.ts";
import { type RunStep, type FlowEdge, type ContextSnapshot, type FlowspaceRun, type FlowNode, type VariableRecord } from "../src/types.ts";
import { type RuntimeAdapter, type SchedulerStore, Scheduler } from "../src/core/scheduler.ts";
import assert from "node:assert/strict";
import { type NodeExecutor, type PortSpec } from "../src/core/nodes/types.ts";
import { registerDescriptor } from "../src/core/nodes/registry.ts";
import { z } from "zod";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { createHostState } from "../src/host/state.ts";
import { OperatorService } from "../src/host/operatorService.ts";
import { SerialQueue, KeyedSerialQueue } from "../src/host/serialQueue.ts";
import { emissionTargets } from "../src/core/emission.ts";
import { memoryTable } from "./trigger-fixture.ts";
import { VariableStore } from "../src/host/variables.ts";
import { DshRuntime } from "../src/host/runtime.ts";
import { captureComposite, compositeDeclaration, compositeType, type CompositeDefinition } from "../src/core/composites.ts";
import { installDeclarations } from "../src/core/nodes/catalog.ts";
import { expandComposites } from "../src/host/expandComposites.ts";
import { derivePendingItems, explainNode } from "../src/host/pendingItems.ts";
import { assertGraphRunnable } from "../src/host/storage.ts";
import { migrateRun } from "../src/core/migrate.ts";

test("composite runs expand frozen steps across scopes, including confirmed edges, human waits, references and status events", async (t) => {
  const f = fixture(0);
  t.after(() => f.scheduler.dispose());
  const first = newFlowNode("flowspace/constant", 0, 0),
    human = newFlowNode("flowspace/human-review", 1, 1),
    eventTarget = newFlowNode("flowspace/script", 2, 2),
    note = newNode("note", 1, 2);
  first.id = "first";
  human.id = "review";
  eventTarget.id = "on.done";
  note.text = "private reference";
  eventTarget.config!.inputs = [{ id: "in", dataType: "record" }];
  const confirmed = { ...newEdge(first.id, human.id, "continuation"), trigger: "confirm" as const };
  const event = newEdge(human.id, eventTarget.id, "event");
  event.event = { kinds: ["done"], cooldownMs: 0, maxTimes: 1 };
  const graph = {
    nodes: [first, human, eventTarget, note],
    edges: [confirmed, event, { ...newEdge(note.id, human.id, "reference"), targetPort: "ref" }],
  };
  const base = {
    id: "review-pipeline",
    title: "Review pipeline",
    description: "",
    expectedVersion: 0,
    nodeIds: graph.nodes.map((n) => n.id),
    params: [{ name: "greeting", field: "value", nodeId: first.id }],
    ports: [
      { nodeId: human.id, portId: "out", direction: "out" as const, role: "continuation" as const, name: "result" },
    ],
  };
  const d = captureComposite(graph, base),
    type = compositeType(d.id, 1);
  const dispose = installDeclarations([compositeDeclaration(d, true)], []);
  t.after(dispose);
  const instance = newFlowNode(type, 0, 0),
    external = newFlowNode("flowspace/script", 1, 1),
    group = newNode("group", 0, 0);
  instance.id = "instance";
  instance.parentId = group.id;
  instance.config!.greeting = "promoted";
  f.doc.nodes = [instance, external, group];
  f.doc.edges = [{ ...newEdge(instance.id, external.id, "continuation"), sourcePort: "result" }];
  const original = structuredClone(f.doc);
  f.store.validateRun = assertGraphRunnable;
  f.store.expandRun = (run, ids) => expandComposites(run, ids, new Map([[type, d]]));
  f.runtime.execute = async (n, step) => {
    if (n.flowType === human.flowType) {
      assert.ok(step.sources.some((s) => s.text === "private reference"));
      return { awaiting: { question: "Accept?", options: ["out"] } };
    }
    const value = n.config?.value ?? "processed";
    return {
      output: String(value),
      source: { ...snapshotWithContent(n, { dataType: "text", value }), taint: "untrusted" },
    };
  };
  for (const kind of ["only", "selection", "group", "to-node", "single"] as const) {
    const started = await f.scheduler.start({ kind, nodeIds: [kind === "group" ? group.id : instance.id] });
    await settled(f.scheduler);
    const run = f.scheduler.runs.find((r) => r.id === started.id)!;
    assert.deepEqual(run.roots, ["instance::first"]);
    assert.equal(run.steps[0]!.output, "promoted");
    assert.equal(run.graph.compositeOwners![run.roots[0]!]!.instanceId, instance.id);
    assert.deepEqual(run.graph.compositeOwners![run.roots[0]!]!.path, [instance.title]);
    assert.ok(!run.graph.nodes.some((n) => n.id === instance.id));
    const sources = { document: f.doc, runs: [run], native: [], triggers: [], triggerStatuses: [], messages: [] };
    const gate = derivePendingItems(sources).find((p) => p.kind === "token");
    assert.ok(gate?.kind === "token");
    assert.equal(run.tokens.find((t) => t.id === gate.tokenId)?.source.taint, "untrusted");
    assert.ok(explainNode(sources, instance.id).reasons.some((r) => r.pendingItemId === gate.id));
    await f.scheduler.release(run.id, gate.tokenId, true);
    await settled(f.scheduler);
    const pending = derivePendingItems(sources).find((p) => p.kind === "human");
    assert.ok(pending?.kind === "human");
    await f.scheduler.answerHuman(run.id, pending.stepId, "out");
    await settled(f.scheduler);
    assert.ok(run.steps.some((s) => s.nodeId === "instance::on.done" && s.state === "completed"));
    assert.equal(
      run.steps.some((s) => s.nodeId === external.id),
      kind === "single",
    );
    assert.equal(run.state, "completed");
    const restored = structuredClone(run);
    migrateRun(restored);
    const once = structuredClone(restored);
    migrateRun(restored);
    assert.deepEqual(restored, once);
    assert.deepEqual(f.doc, original);
  }
});

test("nested composite instances retain disjoint identities, authorization bounds and cycle limits", async (t) => {
  const first = newFlowNode("flowspace/script", 0, 0),
    next = newFlowNode("flowspace/script", 0, 1);
  first.id = "same";
  next.id = "inside";
  const graph = {
    nodes: [first, next],
    edges: [newEdge(first.id, next.id, "continuation"), newEdge(next.id, first.id, "continuation")],
    loopLimits: { "inside,same": 7 },
  };
  const make = (id: string, g: CompositeDefinition["graph"]) =>
    captureComposite(g, {
      id,
      title: id,
      description: "",
      expectedVersion: 0,
      nodeIds: g.nodes.map((n) => n.id),
      params: [],
      ports: [],
    });
  const leaf = make("cycle-leaf", graph),
    leafType = compositeType(leaf.id, 1);
  t.after(installDeclarations([compositeDeclaration(leaf, true)], []));
  const nested = newFlowNode(leafType, 0, 0);
  nested.id = "child";
  const parent = make("outer-cycle", { nodes: [nested], edges: [] }),
    parentType = compositeType(parent.id, 1);
  t.after(installDeclarations([compositeDeclaration(parent, true)], []));
  const one = newFlowNode(parentType, 0, 0),
    two = newFlowNode(parentType, 1, 1);
  one.id = "one";
  two.id = "two";
  const run = {
    graph: { nodes: [one, two], edges: [] },
    roots: [one.id],
    participants: [one.id, two.id],
    scope: [one.id],
    hardBoundaryScope: [one.id],
  } as unknown as FlowspaceRun;
  const definitions = new Map([
    [parentType, parent],
    [leafType, leaf],
  ]);
  await expandComposites(run, [one.id, two.id], definitions);
  assert.deepEqual(run.scope, ["one::child::same", "one::child::inside"]);
  assert.deepEqual(run.scope, run.hardBoundaryScope);
  assert.equal(new Set(run.graph.nodes.map((n) => n.id)).size, 4);
  assert.deepEqual(Object.values(run.graph.loopLimits!), [7, 7]);
  assert.deepEqual(run.graph.compositeOwners![run.roots[0]!]!.path, [one.title, nested.title]);
});

test("retrying a failed internal step uses the frozen graph and resumes its breakpoint", async (t) => {
  const f = fixture(0);
  t.after(() => f.scheduler.dispose());
  const inner = newFlowNode("flowspace/script", 0, 0);
  inner.breakpoint = true;
  inner.id = "work";
  const d = captureComposite(
    { nodes: [inner], edges: [] },
    {
      id: "retry-work",
      title: "Retry work",
      description: "",
      expectedVersion: 0,
      nodeIds: [inner.id],
      params: [],
      ports: [],
    },
  );
  const type = compositeType(d.id, 1);
  t.after(installDeclarations([compositeDeclaration(d, true)], []));
  const instance = newFlowNode(type, 0, 0);
  f.doc.nodes = [instance];
  f.doc.edges = [];
  f.store.expandRun = (run, ids) => expandComposites(run, ids, new Map([[type, d]]));
  let calls = 0;
  f.runtime.execute = async (node) => {
    if (++calls === 1) throw new Error("retry this step");
    return { output: "ok", source: snapshotWithContent(node, { dataType: "text", value: "ok" }) };
  };
  const start = await f.scheduler.start({ kind: "only", nodeIds: [instance.id] });
  const first = f.scheduler.runs.find((r) => r.id === start.id)!;
  assert.equal(first.steps[0]?.debug?.reason, "breakpoint");
  await f.scheduler.debugStep(first.id, first.steps[0]!.id, "continue");
  await settled(f.scheduler);
  assert.equal(first.steps[0]?.state, "error");
  const restarted = await f.scheduler.rerunFailed(first.id);
  const retry = f.scheduler.runs.find((r) => r.id === restarted.id)!;
  assert.deepEqual(retry.roots, first.roots);
  assert.deepEqual(retry.graph.compositeOwners, first.graph.compositeOwners);
  await f.scheduler.debugStep(retry.id, retry.steps[0]!.id, "continue");
  await settled(f.scheduler);
  assert.equal(retry.steps[0]?.output, "ok");
  assert.equal(calls, 2);
});

function fixture(count = 3) {
  const doc = emptyDocument();
  doc.nodes = Array.from({ length: count }, (_, i) => ({
    ...newNode("agent", i * 400, 0, String(i)),
    instruction: `task ${i}`,
    draft: `task ${i}`,
  }));
  const sent: RunStep[] = [],
    cancelled: string[] = [];
  const planActiveSessions = new Set<string>();
  const runtime: RuntimeAdapter = {
    ensure: async (n, fork) =>
      n.sessionId ?? `${fork ? "fork" : "session"}-${n.id}`,
    send: async (s) => {
      sent.push(structuredClone(s));
    },
    cancel: async (s) => {
      cancelled.push(s.requestId);
    },
    capture: async (n, mode, seq = 1, output = `output ${n.title}`) => ({
      id: `${n.id}-${seq}`,
      kind: mode,
      sourceNodeId: n.id,
      sourceSessionId: n.sessionId,
      seq,
      title: n.title,
      text: output,
      capturedAt: 1,
    }),
    reference: async (n) => ({
      id: n.id,
      kind: "text",
      sourceNodeId: n.id,
      title: n.title,
      text: n.text,
      capturedAt: 1,
    }),
    isPlanModeActive: (sessionId) => planActiveSessions.has(sessionId),
  };
  const store: SchedulerStore = {
    document: () => doc,
    changed: async () => {},
    bound: async (id, sessionId) => {
      doc.nodes.find((n) => n.id === id)!.sessionId = sessionId;
    },
    submitted: async (id, task) => {
      const n = doc.nodes.find((n) => n.id === id)!;
      n.draft = "";
      n.lastSubmittedTask = task;
    },
  };
  const scheduler = new Scheduler(runtime, store);
  const edge = (a: number, b: number, opts: Partial<FlowEdge> = {}) => {
    const e = {
      ...newEdge(doc.nodes[a].id, doc.nodes[b].id, "continuation"),
      ...opts,
    };
    doc.edges.push(e);
    return e;
  };
  let turn = 0;
  const finish = async (
    index: number,
    ending = "completed",
    output = `result ${index}`,
  ) => {
    const step = sent[index];
    const t = ++turn;
    await scheduler.claim(step.requestId, t);
    await scheduler.finish(step.sessionId!, t, ending, t * 10, output);
  };
  return {
    doc,
    sent,
    scheduler,
    edge,
    finish,
    cancelled,
    planActiveSessions,
    runtime,
    store,
  };
}

test("serial runs enqueue only roots, then each successor once", async () => {
  const f = fixture();
  f.edge(0, 1);
  f.edge(1, 2);
  await f.scheduler.start({ kind: "global", nodeIds: [] });
  assert.equal(f.sent.length, 1);
  await f.finish(0);
  assert.equal(f.sent.length, 2);
  await f.finish(1);
  await f.finish(2);
  assert.equal(f.scheduler.runs[0].state, "completed");
});

test("join waits for all active upstreams and explicit confirmation", async () => {
  const f = fixture();
  f.edge(0, 2);
  f.edge(1, 2, { trigger: "confirm" });
  await f.scheduler.start({ kind: "global", nodeIds: [] });
  await f.finish(0);
  assert.equal(f.sent.length, 2);
  await f.finish(1);
  assert.equal(f.sent.length, 2);
  const r = f.scheduler.runs[0];
  await f.scheduler.release(r.id, r.tokens.find((t) => !t.ready)!.id, true);
  assert.equal(f.sent.length, 3);
  assert.equal(f.sent[2].sources.length, 2);
});

test("cycle parks at three rounds with loopCapReached, supports +1 round extendLoop and dismiss", async () => {
  const f = fixture();
  f.edge(0, 1);
  f.edge(1, 2);
  f.edge(2, 1);
  const run = await f.scheduler.start({ kind: "global", nodeIds: [] });
  for (let i = 0; i < 7; i++) await f.finish(i);
  assert.equal(f.sent.length, 7);
  assert.equal(f.sent.filter((s) => s.nodeId === f.doc.nodes[1].id).length, 3);
  // Bounded loop parks token at round cap (`waiting`) instead of silently dropping
  assert.equal(f.scheduler.runs[0].state, "waiting");
  const parked = f.scheduler.runs[0].tokens.find((t) => t.loopCapReached);
  assert.ok(parked, "feedback token is marked loopCapReached");

  // Grant +1 round via extendLoop -> runs round 4 of (1 -> 2) while preserving external root 0 input
  await f.scheduler.extendLoop({
    runId: run.id,
    nodeId: f.doc.nodes[1].id,
    extraRounds: 1,
  });
  assert.equal(f.sent.length, 8);
  assert.equal(f.sent[7].nodeId, f.doc.nodes[1].id);
  assert.equal(f.sent[7].sources.length, 2);
  await f.finish(7);
  await f.finish(8);
  assert.equal(f.scheduler.runs[0].state, "waiting");

  // Dismissing the parked loop token settles the run cleanly to completed
  const secondParked = f.scheduler.runs[0].tokens.find((t) => t.loopCapReached)!;
  await f.scheduler.release(run.id, secondParked.id, false);
  assert.equal(f.scheduler.runs[0].state, "completed");
});

test("native chat default and node overrides, duplicate request deduplication", async () => {
  const f = fixture(2);
  f.edge(0, 1);
  const n = f.doc.nodes[0];
  n.sessionId = "native";
  await f.scheduler.native("native", "input1", "hello");
  await f.scheduler.native("native", "input1", "hello");
  assert.equal(f.scheduler.runs.length, 1);
  n.nativeTrigger = "disabled";
  await f.scheduler.native("native", "input2", "hello");
  assert.equal(f.scheduler.runs.length, 1);
  await f.scheduler.native("native", "input3", "hello", true);
  assert.equal(f.scheduler.runs.length, 2);
});

test("restart marks work interrupted without resending and survives deleted external sessions", async () => {
  const f = fixture(3);
  f.edge(0, 1);
  f.edge(1, 2);
  f.doc.nodes[2].runMode = "confirm";
  await f.scheduler.start({ kind: "global", nodeIds: [] });
  await f.finish(0, "completed", "done-0");
  // Simulate step 1 throwing session/not-found during reconcile while step 0 stays safe
  f.runtime.reconcile = async () => {
    throw new Error("session/not-found");
  };
  await f.scheduler.recover();
  assert.equal(f.scheduler.runs[0].state, "interrupted");
  assert.equal(f.sent.length, 2);
});

test("Muted (`off`) intermediate branch never deadlocks sibling diamond joins", async () => {
  const f = fixture(4);
  // Diamond: 0 -> 1 (off) -> 3 AND 0 -> 2 (active) -> 3
  f.doc.nodes[1].runMode = "off";
  f.edge(0, 1);
  f.edge(1, 3);
  f.edge(0, 2);
  f.edge(2, 3);

  await f.scheduler.start({ kind: "global", nodeIds: [] });
  assert.equal(f.sent.length, 1);
  await f.finish(0, "completed", "root-out");

  // Only Node 2 runs
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1].nodeId, f.doc.nodes[2].id);

  await f.finish(1, "completed", "branch-2-out");
  // Join Node 3 fires cleanly with branch 2's output instead of deadlocking on paused Node 1!
  assert.equal(f.sent.length, 3);
  assert.equal(f.sent[2].nodeId, f.doc.nodes[3].id);
  assert.equal(f.sent[2].sources[0].text, "branch-2-out");

  await f.finish(2, "completed", "joined-done");
  assert.equal(f.scheduler.runs[0].state, "completed");
});

function judgeFixture(t: TestContext, count: number, execute: NodeExecutor, index = 1) {
  const type = "test/scheduler-judge";
  t.after(registerDescriptor({
    flowType: type, version: 1, family: "logic", icon: "logic-branch", titleKey: "flow_node",
    descKey: "flow_node", experimental: true, configSchema: z.object({}), defaultConfig: {},
    quickCreate: { canvas: true }, capabilities: {}, size: { compact: [256, 96], full: [312, 200] },
    ports: (): PortSpec[] => [
      { id: "in", role: "continuation", direction: "in", dataType: "text" },
      ...["pass", "else", "timeout", "error"].map((id): PortSpec => ({
        id, role: "continuation", direction: "out", dataType: "text",
      })),
    ],
  }));
  const f = fixture(count);
  const judge = newFlowNode(type, 400 * index, 0);
  f.doc.nodes[index] = judge;
  const executed: RunStep[] = [];
  f.runtime.execute = async (node, step, signal) => {
    executed.push(structuredClone(step));
    return execute(node, step, signal);
  };
  t.after(() => f.scheduler.dispose());
  return { ...f, judge, executed };
}

async function settled(scheduler: Scheduler) {
  await new Promise<void>(resolve => setImmediate(resolve));
  await scheduler.transact(async () => {});
}

test("required session configuration failures stop dispatch and leave the draft retryable", async t => {
  for (const failure of ["directory", "directory-service", "plan", "plan-service", "agent"] as const) {
    const f = fixture(1), node = f.doc.nodes[0];
    t.after(() => f.scheduler.dispose());
    node.workspaceId = "workspace"; node.worktreePath = "C:/isolated";
    node.planMode = true;
    let prompts = 0;
    const runtime = new DshRuntime({
      workspaceRegistry: { list: () => [{ id: "workspace", path: "C:/main" }] },
      sessionController: {
        create: async () => ({ sessionId: "session" }), rename: async () => {},
        resolveAgent: async () => failure === "agent" ? { error: "unavailable" } : { agent: { id: "session" } },
        prompt: async () => { prompts++; },
      },
      get: (name: string) => name === "workingDirectory" ? failure === "directory-service" ? undefined : {
        set: async () => { if (failure === "directory") throw new Error("directory denied"); return "C:/isolated"; },
      } : name === "commands" ? {
        // "plan-service": the agent's preset registers no /plan command.
        execute: async () => failure === "plan-service" ? undefined
          : { result: failure === "plan" ? { kind: "error", text: "plan denied" } : { kind: "success" } },
      } : undefined,
      sessionProjections: { snapshot: () => ({ values: {} }) },
    } as never, () => node, { wantsTeam: () => false } as never, new Map(), memoryTable());
    f.runtime.ensure = runtime.ensure.bind(runtime);
    f.runtime.send = runtime.send.bind(runtime);
    const run = await f.scheduler.start({ kind: "only", nodeIds: [node.id] });
    await settled(f.scheduler);
    assert.equal(prompts, 0, failure);
    assert.equal(run.steps[0].state, "error", failure);
    assert.ok(run.steps[0].error, failure);
    assert.equal(node.draft, "task 0", failure);
    assert.equal(node.lastSubmittedTask, undefined, failure);
  }
});

test("existing and forked sessions apply the explicit directory before they can send", async () => {
  const node = newNode("agent", 0, 0); node.cwd = "C:/isolated"; node.planMode = undefined;
  const directories: string[] = [];
  const runtime = new DshRuntime({
    sessionController: { fork: async () => ({ sessionId: "forked" }), rename: async () => {},
      resolveAgent: async () => ({ agent: {} }) },
    get: (name: string) => name === "workingDirectory" ? { set: async (_: unknown, path: string) => { directories.push(path); return path; } } : undefined,
  } as never, () => node, { wantsTeam: () => false } as never, new Map(), memoryTable());
  assert.equal(await runtime.ensure(node, { sourceSessionId: "source" } as ContextSnapshot), "forked");
  node.sessionId = "existing";
  assert.equal(await runtime.ensure(node), "existing");
  assert.deepEqual(directories, ["C:/isolated", "C:/isolated"]);
});

test("plan mode is selected through the session's /plan command only when its state differs", async () => {
  const node = newNode("agent", 0, 0); node.planMode = false;
  const lines: string[] = [];
  let plan: { active: boolean; pending: boolean } | undefined;
  const runtime = new DshRuntime({
    sessionController: { create: async () => ({ sessionId: "session" }), rename: async () => {},
      resolveAgent: async () => ({ agent: { id: "session", session: {} } }) },
    sessionProjections: { snapshot: () => ({ values: plan ? { plan } : {} }) },
    get: (name: string) => name === "commands" ? { execute: async (_: unknown, line: string) => {
      lines.push(line);
      plan = { active: line === "/plan", pending: false };
      return { result: { kind: "success" } };
    } } : undefined,
  } as never, () => node, { wantsTeam: () => false } as never, new Map(), memoryTable());
  // Plan mode moved into agent presets: a card with it off binds even where the host has no plan state.
  assert.equal(await runtime.ensure(node), "session");
  node.sessionId = "session"; node.planMode = true;
  plan = { active: false, pending: false };
  await runtime.ensure(node);
  await runtime.ensure(node);
  node.planMode = false;
  await runtime.ensure(node);
  assert.deepEqual(lines, ["/plan", "/plan off"]);
});

test("restart restores both human deadlines and expired delay tokens without replaying an agent or executor", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 7000 });
  const f = judgeFixture(t, 4, async () => ({
    awaiting: { question: "Release?", options: ["pass"], timeoutAction: "default",
      defaultOption: "pass", deadline: Date.now() + 200 },
  }));
  f.edge(0, 1);
  f.edge(0, 2, { logic: { delayMs: 100 } });
  f.edge(1, 3, { sourcePort: "pass" });
  await f.scheduler.start({ kind: "global", nodeIds: [] });
  const run = f.scheduler.runs[0];
  await f.finish(0, "completed", "persisted input");
  await settled(f.scheduler);
  assert.equal(run.steps.find(s => s.nodeId === f.judge.id)?.state, "awaiting");
  await f.scheduler.dispose();
  const saved = structuredClone(f.scheduler.runs);
  t.mock.timers.tick(125);
  assert.equal(f.sent.length, 1);
  const next = new Scheduler(f.runtime, f.store, saved);
  t.after(() => next.dispose());
  await next.recover();
  t.mock.timers.tick(1);
  await settled(next);
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1].nodeId, f.doc.nodes[2].id);
  assert.equal(saved[0].steps.find(s => s.nodeId === f.judge.id)?.state, "awaiting");
  t.mock.timers.tick(75);
  await settled(next);
  assert.equal(saved[0].steps.find(s => s.nodeId === f.judge.id)?.route, "pass");
  assert.deepEqual(f.sent.map(s => s.nodeId), [f.doc.nodes[0].id, f.doc.nodes[2].id, f.doc.nodes[3].id]);
  assert.equal(f.executed.length, 1);
  for (const [i, step] of f.sent.slice(1).entries()) {
    await next.claim(step.requestId, i + 2);
    await next.finish(step.sessionId!, i + 2, "completed", (i + 2) * 10, "done");
  }
  assert.equal(saved[0].state, "completed");
});

function restartFixture(t: TestContext) {
  const type = "test/recovery";
  t.after(registerDescriptor({
    flowType: type, version: 1, family: "logic", titleKey: "flow_node", descKey: "flow_node",
    icon: "logic-branch", configSchema: z.object({}), defaultConfig: {}, ports: () => [],
    size: { compact: [256, 96], full: [312, 200] }, capabilities: {}, quickCreate: {canvas: true}, experimental: true,
  }));
  const doc = emptyDocument();
  const agent = (id: string) => ({ ...newNode("agent", 0, 0, id), id, draft: id });
  const question = { ...newFlowNode(type, 0, 0), id: "question" };
  const runningCode = { ...newFlowNode(type, 0, 0), id: "running-code" };
  doc.nodes = [agent("source"), agent("inflight"), runningCode, question, agent("after-delay"), agent("after-choice")];
  const delay = { ...newEdge("source", "after-delay", "continuation"), logic: { delayMs: 10 } };
  doc.edges = [delay, newEdge("source", question.id, "continuation"),
    { ...newEdge(question.id, "after-choice", "continuation"), sourcePort: "pass" }];
  const snapshot: ContextSnapshot = {
    id: "snapshot", kind: "text", sourceNodeId: "source", title: "Upstream", text: "saved work", capturedAt: 100,
  };
  const step = (nodeId: string, state: RunStep["state"]): RunStep => ({
    id: nodeId, nodeId, requestId: nodeId, task: "", sources: [], createdAt: 100, iteration: 1, state,
  });
  const run: FlowspaceRun = {
    id: "run", title: "Mixed restart", origin: "canvas", state: "running", createdAt: 100,
    scope: null, roots: ["source", "inflight", "running-code"], participants: doc.nodes.map(n => n.id),
    graph: {nodes: doc.nodes, edges: doc.edges}, notes: [],
    steps: [step("source", "completed"), { ...step("inflight", "running"), sessionId: "native-agent" },
      step("running-code", "running"), { ...step("question", "awaiting"), sources: [snapshot],
        human: {question: "Proceed?", options: ["pass"], timeoutAction: "wait"} }],
    tokens: [{ id: "delay-token", edgeId: delay.id, stepId: "source", source: snapshot,
      consumed: false, dismissed: false, boundary: false, ready: false, createdAt: 100, readyAt: 110, delayUntil: 110 }],
  };
  const sent: string[] = [], reconciled: string[] = [], cancelled: string[] = [];
  const runtime: RuntimeAdapter = {
    ensure: async n => n.id, send: async s => { sent.push(s.nodeId); },
    cancel: async s => { cancelled.push(s.nodeId); }, execute: async () => assert.fail("replayed executor"),
    capture: async () => snapshot, reference: async () => snapshot,
    reconcile: async s => { reconciled.push(s.nodeId); return {state: "interrupted", endedAt: 100}; },
  };
  const store: SchedulerStore = {
    document: () => doc, changed: async () => {}, bound: async () => {}, submitted: async () => {},
  };
  return { run, runtime, store, sent, reconciled, cancelled };
}

for (const graceful of [false, true]) {
  test(`mixed human/delay waits survive ${graceful ? "Host shutdown" : "Host loss"} alongside an active Agent and executor`, async t => {
    t.mock.timers.enable({apis: ["setTimeout", "Date"], now: 100});
    const f = restartFixture(t);
    if (graceful) await new Scheduler(f.runtime, f.store, [f.run]).dispose();
    const saved = structuredClone(f.run);
    const next = new Scheduler(f.runtime, f.store, [saved]);
    t.after(() => next.dispose());
    await next.recover();
    assert.equal(saved.state, "waiting");
    assert.deepEqual(f.reconciled, graceful ? [] : ["inflight"]);
    assert.deepEqual(f.cancelled, graceful ? ["inflight"] : []);
    for (const id of ["inflight", "running-code"]) assert.equal(saved.steps.find(s => s.id === id)?.state, "interrupted");
    assert.deepEqual(f.sent, []);
    t.mock.timers.tick(10);
    await next.transact(async () => {});
    assert.deepEqual(f.sent, ["after-delay"]);
    await next.command(saved.id, "pause");
    await next.answerHuman(saved.id, "question", "pass");
    assert.equal(saved.state, "paused");
    assert.equal(saved.steps.find(s => s.id === "question")?.route, "pass");
    assert.deepEqual(f.sent, ["after-delay"]);
    await next.command(saved.id, "resume");
    assert.deepEqual(f.sent, ["after-delay", "after-choice"]);
    assert.deepEqual(saved.tokens.filter(token => !token.consumed), []);
  });
}

function baselineSchedulerFixture(count = 3) {
  const doc = emptyDocument();
  doc.nodes = Array.from({ length: count }, (_, i) => ({
    ...newNode("agent", i * 400, 0, String(i)), instruction: "task " + i, draft: "task " + i,
  }));
  const sent: RunStep[] = [];
  const delivered: string[] = [];
  const runtime: RuntimeAdapter = {
    ensure: async (node) => node.sessionId ?? "session-" + node.id,
    send: async (step) => { sent.push(structuredClone(step)); },
    cancel: async () => {},
    capture: async (node, mode, seq = 1, output = "output " + node.title) => ({
      id: node.id + "-" + seq, kind: mode, sourceNodeId: node.id,
      sourceSessionId: node.sessionId, seq, title: node.title, text: output, capturedAt: 1,
    }),
    reference: async (node) => snapshotWithContent(node, { dataType: "text", value: node.text }),
  };
  const store: SchedulerStore = {
    document: () => doc, changed: async () => {},
    bound: async (id, sessionId) => { doc.nodes.find((node) => node.id === id)!.sessionId = sessionId; },
    submitted: async () => {},
    deliver: async (_run, _edge, token) => { delivered.push(token.source.text); },
  };
  const scheduler = new Scheduler(runtime, store);
  const edge = (a: number, b: number, options: Partial<FlowEdge> = {}) => {
    const result = { ...newEdge(doc.nodes[a].id, doc.nodes[b].id, "continuation"), ...options };
    doc.edges.push(result);
    return result;
  };
  const finish = async (index: number, output = "result " + index) => {
    const step = sent[index];
    await scheduler.claim(step.requestId, index + 1);
    await scheduler.finish(step.sessionId!, index + 1, "completed", (index + 1) * 10, output);
  };
  return { doc, sent, delivered, runtime, scheduler, edge, finish };
}

function operatorFor(f: ReturnType<typeof baselineSchedulerFixture>, nodeIds = f.doc.nodes.map((node) => node.id), maxLoopExtensions = 1) {
  const actor = newControlAgentNode("operator", 0, 300);
  actor.sessionId = "operator-session";
  actor.trustTier = "autonomous";
  actor.canvasPolicy = { scope: { kind: "nodes", ids: nodeIds }, limits: { maxLoopExtensions } };
  f.doc.nodes.push(actor);
  const state = createHostState();
  state.doc = f.doc;
  state.runs = f.scheduler.runs;
  const service = new OperatorService({
    state, ctx: { tools: { register: () => () => {} } } as never,
    scheduler: f.scheduler, triggers: {} as never, publish: () => {},
  });
  return { actor, service };
}

async function parkedCycle(f: ReturnType<typeof baselineSchedulerFixture>) {
  f.edge(0, 1);
  f.edge(1, 2);
  f.edge(2, 1);
  setCycleMaxRounds(f.doc, cycleKeyOf([f.doc.nodes[1].id, f.doc.nodes[2].id]), 1);
  await f.scheduler.start({ kind: "single", nodeIds: [f.doc.nodes[0].id] });
  for (let i = 0; i < 3; i++) await f.finish(i);
  return f.scheduler.runs[0];
}

test("event target and its continuation descendants join the running graph", async () => {
  const f = baselineSchedulerFixture();
  f.edge(0, 1, { kind: "event", event: { mode: "end", kinds: ["done"] } });
  f.edge(1, 2);
  await f.scheduler.start({ kind: "single", nodeIds: [f.doc.nodes[0].id] });
  assert.deepEqual(f.scheduler.runs[0].participants, [f.doc.nodes[0].id]);
  await f.finish(0);
  assert.deepEqual(new Set(f.scheduler.runs[0].participants), new Set(f.doc.nodes.map((node) => node.id)));
  await f.finish(1);
  assert.equal(f.sent[2].nodeId, f.doc.nodes[2].id);
  await f.finish(2);
  assert.equal(f.scheduler.runs[0].state, "completed");
});

test("concurrent release and extend_loop cannot spend the same quota slot", async () => {
  const f = baselineSchedulerFixture();
  const { actor, service } = operatorFor(f);
  const run = await parkedCycle(f);
  const token = run.tokens.find((entry) => entry.loopCapReached && !entry.consumed)!;
  const outcomes = await Promise.allSettled([
    service.release({ runId: run.id, tokenId: token.id, accept: true, rationale: "再运行一次" }, actor.sessionId!),
    service.control({ runId: run.id, action: "extend_loop", nodeId: f.doc.nodes[1].id }, actor.sessionId!),
  ]);
  assert.equal(outcomes.filter((result) => result.status === "fulfilled").length, 1);
  const key = cycleKeyOf([f.doc.nodes[1].id, f.doc.nodes[2].id]);
  assert.equal(run.graph.loopLimits?.[key], 2);
  service.dispose();
});

test("host/serialQueue serializes execution and isolates errors", async () => {
  const order: string[] = [];
  const errors: unknown[] = [];
  const q = new SerialQueue((e) => errors.push(e));
  const p1 = q.run(async () => {
    await new Promise((r) => setTimeout(r, 15));
    order.push("first");
    throw new Error("boom");
  });
  const p2 = q.run(async () => {
    order.push("second");
    return 42;
  });
  await assert.rejects(p1, /boom/);
  assert.equal(await p2, 42);
  assert.deepEqual(order, ["first", "second"]);
  assert.equal(errors.length, 1);

  const keyed = new KeyedSerialQueue();
  const kOrder: string[] = [];
  await Promise.all([
    keyed.run("a", async () => {
      await new Promise((r) => setTimeout(r, 10));
      kOrder.push("a1");
    }),
    keyed.run("a", async () => {
      kOrder.push("a2");
    }),
    keyed.run("b", async () => {
      kOrder.push("b1");
    }),
  ]);
  assert.equal(kOrder.indexOf("a1") < kOrder.indexOf("a2"), true);
});

function wireFixture(count = 4) {
  const doc = emptyDocument();
  doc.nodes = Array.from({ length: count }, (_, index) => ({
    ...newNode("agent", index * 400, 0, `Agent ${index}`), instruction: `task ${index}`, draft: `task ${index}`,
  }));
  const sent: RunStep[] = [];
  const runtime: RuntimeAdapter = {
    ensure: async node => node.sessionId ?? `session-${node.id}`,
    send: async step => { sent.push(structuredClone(step)); },
    cancel: async () => {},
    capture: async (node, mode, seq, output = "") => ({
      id: crypto.randomUUID(), kind: mode, sourceNodeId: node.id, sourceSessionId: node.sessionId,
      title: node.title, text: output, seq, capturedAt: 1,
    }),
    reference: async node => ({ id: node.id, kind: "text", sourceNodeId: node.id,
      title: node.title, text: node.text, capturedAt: 1 }),
  };
  const store: SchedulerStore = {
    document: () => doc,
    changed: async () => {},
    bound: async (id, sessionId) => { doc.nodes.find(node => node.id === id)!.sessionId = sessionId; },
    submitted: async () => {},
  };
  const scheduler = new Scheduler(runtime, store);
  const edge = (from: number, to: number, patch: Partial<FlowEdge> = {}) => {
    const value = { ...newEdge(doc.nodes[from].id, doc.nodes[to].id, "continuation"), ...patch };
    doc.edges.push(value);
    return value;
  };
  const finish = async (index: number, ending = "completed", output = "", error?: string) => {
    const step = sent[index];
    await scheduler.claim(step.requestId, index + 1);
    await scheduler.finish(step.sessionId!, index + 1, ending, index + 10, output, error);
  };
  return { doc, runtime, store, scheduler, edge, sent, finish };
}

for (const ending of ["error", "aborted"]) {
  test(`Agent ${ending} routes its error and skips ordinary branches through a join`, async t => {
    const f = wireFixture();
    t.after(() => f.scheduler.dispose());
    const ordinary = f.edge(0, 1, { logic: { negate: true } });
    const recovery = f.edge(0, 2, { sourcePort: "error" });
    f.edge(1, 3);
    f.edge(2, 3);
    await f.scheduler.start({ kind: "global", nodeIds: [] });
  const run = f.scheduler.runs[0];
    const failed = run.steps[0];
    failed.taint = "untrusted";
    await f.finish(0, ending, "partial result", "native failure");
    assert.equal(failed.state, ending);
    assert.equal(failed.route, "error");
    assert.equal(run.state, "running");
    assert.equal(run.steps.find(step => step.nodeId === f.doc.nodes[1].id)?.state, "skipped");
    assert.equal(run.tokens.find(token => token.edgeId === ordinary.id)?.skip, true);
    assert.equal(run.tokens.find(token => token.edgeId === recovery.id)?.skip, undefined);
    assert.equal(f.sent[1].nodeId, f.doc.nodes[2].id);
    assert.equal(f.sent[1].sources[0].text, "partial result");
    assert.deepEqual(f.sent[1].sources[0].meta, { error: "native failure", route: "error" });
    assert.equal(f.sent[1].sources[0].taint, "untrusted");
    await f.finish(1, "completed", "recovered");
    assert.equal(f.sent[2].nodeId, f.doc.nodes[3].id);
    assert.deepEqual(f.sent[2].sources.map(source => source.text), ["recovered"]);
    await f.finish(2, "completed", "done");
    assert.equal(run.state, "completed");
    assert.equal(run.steps[0].state, ending);
  });
}

test("an Agent error without output preserves original structured input", async t => {
  const f = wireFixture(3);
  t.after(() => f.scheduler.dispose());
  f.edge(0, 1);
  f.edge(1, 2, { sourcePort: "error" });
  const original: ContextSnapshot = { id: "record", kind: "text", sourceNodeId: f.doc.nodes[0].id,
    title: "Record", text: '{"value":7}', content: { dataType: "record", value: { value: 7 } }, capturedAt: 1 };
  f.runtime.capture = async () => original;
  await f.scheduler.start({ kind: "global", nodeIds: [] });
  const run = f.scheduler.runs[0];
  await f.finish(0, "completed", original.text);
  await f.finish(1, "error", "", "upstream failed");
  assert.deepEqual(f.sent[2].sources[0].content, original.content);
  assert.equal(f.sent[2].sources[0].meta?.error, "upstream failed");
  assert.equal(original.meta, undefined, "historical input stays immutable");
  await f.finish(2, "completed", "handled");
  assert.equal(run.state, "completed");
});

test("an unconnected Agent failure retains the legacy error and local rerun", async t => {
  const f = wireFixture(2);
  t.after(() => f.scheduler.dispose());
  f.edge(0, 1);
  await f.scheduler.start({ kind: "global", nodeIds: [] });
  const run = f.scheduler.runs[0];
  await f.finish(0, "error", "", "failed without handler");
  assert.equal(run.state, "error");
  assert.equal(f.sent.length, 1);
  await f.scheduler.rerunFailed(run.id);
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1].nodeId, f.doc.nodes[0].id);
});

test("confirmed Agent error survives restart and explicit resume retains its original branch", async t => {
  const f = wireFixture(3);
  t.after(() => f.scheduler.dispose());
  f.edge(0, 1);
  const edge = f.edge(0, 2, { sourcePort: "error", trigger: "confirm" });
  await f.scheduler.start({ kind: "global", nodeIds: [] });
  const run = f.scheduler.runs[0];
  await f.finish(0, "aborted", "partial", "timed out");
  assert.equal(run.state, "waiting");
  const next = new Scheduler(f.runtime, f.store, structuredClone(f.scheduler.runs));
  t.after(() => next.dispose());
  await next.recover();
  const restored = next.runs[0];
  const token = restored.tokens.find(token => token.edgeId === edge.id)!;
  assert.equal(f.sent.length, 1);
  assert.equal(token.source.meta?.error, "timed out");
  assert.equal(restored.state, "interrupted");
  await next.command(restored.id, "resume");
  await next.release(restored.id, token.id, true);
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1].nodeId, f.doc.nodes[2].id);
  await next.claim(f.sent[1].requestId, 2);
  await next.finish(f.sent[1].sessionId!, 2, "completed", 20, "handled");
  assert.equal(restored.state, "completed");
});

test("successful Agents never emit on error, including structured error targets", async t => {
  const f = wireFixture(2);
  t.after(() => f.scheduler.dispose());
  f.doc.nodes[1] = newFlowNode("flowspace/dedupe", 400, 0);
  f.edge(0, 1, { sourcePort: "error", logic: { negate: true } });
  await f.scheduler.start({ kind: "global", nodeIds: [] });
  const run = f.scheduler.runs[0];
  assert.deepEqual(emissionTargets(run, f.doc.nodes[0].id), []);
  assert.equal(f.scheduler.canEmit(f.sent[0].sessionId!), false);
  await f.finish(0, "completed", "plain text is valid on success");
  assert.equal(run.state, "completed");
  assert.equal(run.steps.find(step => step.nodeId === f.doc.nodes[1].id)?.state, "skipped");
});

test("Agent dispatch errors reach the connected handler with the original input", async t => {
  const f = wireFixture(2);
  t.after(() => f.scheduler.dispose());
  f.edge(0, 1, { sourcePort: "error" });
  f.runtime.ensure = async (node: FlowNode) => {
    if (node.id === f.doc.nodes[0].id) throw new Error("native session unavailable");
    return `session-${node.id}`;
  };
  await f.scheduler.start({ kind: "global", nodeIds: [] });
  const run = f.scheduler.runs[0];
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].nodeId, f.doc.nodes[1].id);
  assert.match(f.sent[0].sources[0].meta?.error ?? "", /native session unavailable/);
  assert.equal(run.state, "running");
  await f.finish(0, "completed", "handled");
  assert.equal(run.state, "completed");
});

function runOf(nodes: FlowNode[]): FlowspaceRun {
  return { id: "same-run", title: "Run", origin: "canvas", state: "running", createdAt: 1, scope: null,
    roots: [nodes[0].id], participants: nodes.map(node => node.id), graph: { nodes, edges: [] }, tokens: [], notes: [], steps: [] };
}

test("out-of-run and missing-run variable events never create a Run, even with automatic triggers enabled", async () => {
  const source = newFlowNode("flowspace/variable", 0, 0), target = newFlowNode("flowspace/notice", 400, 0);
  const edge = { ...newEdge(source.id, target.id, "event"), event: { kinds: ["container" as const] } };
  const doc = { ...emptyDocument(), nodes: [source, target], edges: [edge] }; doc.settings.automaticTriggers = true;
  const scheduler = new Scheduler({} as never, { document: () => doc, changed: async () => {} } as never);
  await scheduler.variableChanged(source.id, "42"); await scheduler.variableChanged(source.id, "43", "removed-run");
  assert.deepEqual(scheduler.runs, []);
});

test("variable events use only frozen event topology and remain in their owning Run", async () => {
  const source = newFlowNode("flowspace/variable", 0, 0), target = newNode("note", 400, 0);
  const edge = { ...newEdge(source.id, target.id, "event"), event: { kinds: ["container" as const] } };
  const run = runOf([source, target]); run.graph.edges = [edge];
  const doc = { ...emptyDocument(), nodes: [source, target], edges: [] };
  const scheduler = new Scheduler({} as never, { document: () => doc, changed: async () => {} } as never, [run]);
  await scheduler.variableChanged(source.id, "{\"value\":42}", run.id);
  assert.equal(scheduler.runs.length, 1); assert.equal(run.events?.[0].nodeId, source.id);
  assert.equal(run.events?.[0].summary, '{"value":42}'); assert.equal(run.tokens[0].edgeId, edge.id);
});

async function drain(scheduler: Scheduler) {
  for (let index = 0; index < 5; index++) {
    await new Promise<void>(resolve => setImmediate(resolve));
    await scheduler.transact(async () => {});
  }
}

for (const approval of ["clean", "execute", "reject", "container"] as const) test(`status → assign updates only its owning Run; tainted event approval=${approval}`, async t => {
  const doc = emptyDocument(), origin = { ...newNode("agent", 0, 0), sessionId: "event-agent" },
    assign = newFlowNode("flowspace/assign", 400, 0), variable = newFlowNode("flowspace/variable", 800, 0);
  assign.config = { name: "observation", operation: "set", inputValue: true };
  variable.config = { name: "observation", type: "record", scope: "run", initial: "{}" };
  doc.nodes = [origin, assign, variable]; doc.settings.automaticTriggers = true;
  doc.edges = [{ ...newEdge(origin.id, assign.id, "event"), event: { kinds: ["output"], cooldownMs: 1000 } }];
  const input = snapshotWithContent(origin, { dataType: "text", value: "external input" });
  if (approval !== "clean" && approval !== "container") input.taint = "untrusted";
  const sourceStep: RunStep = { id: "source-step", requestId: "request", nodeId: origin.id, sessionId: origin.sessionId,
    task: "Observe", state: "running", sources: [input], turn: 1, iteration: 1, createdAt: 1 };
  const run: FlowspaceRun = { id: "owning-run", title: "Run", state: "running", origin: "canvas", scope: null, createdAt: 1,
    roots: [origin.id], participants: [origin.id], graph: { nodes: structuredClone(doc.nodes), edges: structuredClone(doc.edges) },
    steps: [sourceStep], tokens: [], notes: [] };
  const runs = [run];
  const table = memoryTable<VariableRecord>();
  const variables = new VariableStore(table as never, () => doc, () => runs, () => {}, () => {});
  const runtime = new DshRuntime({} as never, id => doc.nodes.find(node => node.id === id), {} as never,
    new Map([[assign.flowType!, variables.assign]]), memoryTable() as never, () => 1000);
  const scheduler = new Scheduler(runtime, { document: () => doc, changed: async () => {}, bound: async () => {}, submitted: async () => {} }, runs);
  t.after(() => scheduler.dispose());
  // All three cases traverse the real EventRouter → Scheduler → DshRuntime → VariableStore path.
  if (approval === "container") {
    run.graph.edges[0].source = variable.id;
    run.graph.edges[0].event = { kinds: ["container"] };
    // Container/variable callbacks retain provenance even when their owner step was clean.
    await scheduler.variableChanged(variable.id, "bearing=42", run.id, sourceStep.id, "untrusted");
  } else await scheduler.nativeStatus(origin.sessionId, "output", "bearing=42", 7);
  await drain(scheduler);
  assert.equal(scheduler.runs.length, 1);
  const assigned = run.steps.find(step => step.nodeId === assign.id)!; assert.ok(assigned);
  if (approval !== "clean") {
    assert.equal(assigned.state, "awaiting"); assert.equal(assigned.executionApproval?.reason, "tainted");
    assert.equal(assigned.executionApproval?.approved, false); assert.deepEqual(variables.read(variable, { runId: run.id }).value, {});
    assert.equal(table.rows.size, 0, "no variable write before human approval");
    assert.equal(run.tokens[0].source.taint, "untrusted");
    await scheduler.answerHuman(run.id, assigned.id, approval === "container" ? "execute" : approval); await drain(scheduler);
  }
  const record = variables.read(variable, { runId: run.id });
  if (approval === "reject") { assert.deepEqual(record.value, {}); assert.equal(table.rows.size, 0); assert.equal(assigned.route, "error"); }
  else {
    assert.equal(assigned.state, "completed"); assert.equal(record.version, 1);
    assert.equal((record.value as Record<string, unknown>).kind, approval === "container" ? "container" : "output");
    assert.equal((record.value as Record<string, unknown>).summary, "bearing=42");
    assert.equal((record.value as Record<string, unknown>).seq, approval === "container" ? undefined : 7);
    assert.equal(record.history[0].runId, run.id); assert.equal(record.history[0].stepId, assigned.id);
    assert.equal(record.taint, approval === "clean" ? undefined : "untrusted");
  }
  assert.equal(scheduler.runs.length, 1); assert.deepEqual(variables.read(variable, { runId: "another-run" }).value, {});
});

function makeSchedulerFixture() {
  const doc = emptyDocument();
  doc.nodes = ["Analyze", "Review", "Summarize"].map((title, i) => ({
    ...newNode("agent", i * 400, 0, title),
    instruction: `initial ${title}`,
    draft: `initial ${title}`,
  }));
  const sent: RunStep[] = [];
  const runtime: RuntimeAdapter = {
    ensure: async (n) => n.sessionId ?? `session-${n.id}`,
    send: async (s) => {
      sent.push(structuredClone(s));
    },
    cancel: async () => {},
    capture: async (n, mode, seq = 1, output = `out-${n.title}`) => ({
      id: `${n.id}-${seq}`,
      kind: mode,
      sourceNodeId: n.id,
      sourceSessionId: n.sessionId,
      seq,
      title: n.title,
      text: output,
      version: String(seq),
      capturedAt: 1,
    }),
    reference: async (n, edge) => ({
      id: n.id,
      kind: "text",
      sourceNodeId: n.id,
      title: edge?.snapshotTitle || n.title,
      text: edge?.snapshotText || n.text,
      version: edge?.snapshotText ? `snap:${edge.snapshotText}` : `v:${n.text}`,
      capturedAt: 1,
    }),
  };
  const scheduler = new Scheduler(runtime, {
    document: () => doc,
    changed: async () => {},
    bound: async (id, sessionId) => {
      doc.nodes.find((n) => n.id === id)!.sessionId = sessionId;
    },
    submitted: async (id, task, isContinuation) => {
      const n = doc.nodes.find((n) => n.id === id)!;
      n.lastSubmittedTask = isContinuation ? task : n.instruction || task;
      if (!isContinuation && n.draft === task) n.draft = "";
    },
  });
  return { doc, sent, scheduler };
}

test("upstream continuation uses instruction and preserves live chat draft", async () => {
  const { doc, sent, scheduler } = makeSchedulerFixture();
  const [a, b] = doc.nodes;
  b.sessionId = "live-session-b";
  b.instruction = "Auto review upstream conclusions carefully";
  b.draft = "Half-typed manual question in chat box";
  doc.edges.push(newEdge(a.id, b.id, "continuation"));

  await scheduler.start({ kind: "single", nodeIds: [a.id] });
  assert.equal(sent.length, 1);
  await scheduler.claim(sent[0].requestId, 1);
  await scheduler.finish(sent[0].sessionId!, 1, "completed", 10, "A done");

  assert.equal(sent.length, 2);
  assert.equal(sent[1].task, "Auto review upstream conclusions carefully");
  assert.equal(
    b.draft,
    "Half-typed manual question in chat box",
    "live chat draft must not be wiped by upstream continuation",
  );
});

test("rerunFailed re-executes only failed step and downstream while keeping completed upstream context", async () => {
  const { doc, sent, scheduler } = makeSchedulerFixture();
  const [a, b, c] = doc.nodes;
  doc.edges.push(
    newEdge(a.id, b.id, "continuation"),
    newEdge(b.id, c.id, "continuation"),
  );

  const run = await scheduler.start({ kind: "global", nodeIds: [] });
  await scheduler.claim(sent[0].requestId, 1);
  await scheduler.finish(sent[0].sessionId!, 1, "completed", 10, "COMPUTED_42");
  assert.equal(sent.length, 2);

  // B fails with an error
  await scheduler.claim(sent[1].requestId, 2);
  await scheduler.finish(sent[1].sessionId!, 2, "error", 20, "", "rate limit");
  assert.equal(scheduler.runs[0].state, "error");
  assert.equal(sent.length, 2);

  // Rerun failed nodes of run: A must NOT re-run; B starts with COMPUTED_42 and advances to C
  const retried = await scheduler.rerunFailed(run.id);
  assert.deepEqual(retried.roots, [b.id]);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].nodeId, b.id);
  assert.equal(sent[2].sources[0]?.text, "COMPUTED_42");

  await scheduler.claim(sent[2].requestId, 3);
  await scheduler.finish(sent[2].sessionId!, 3, "completed", 30, "REVIEW_OK");
  assert.equal(sent.length, 4);
  assert.equal(sent[3].nodeId, c.id);
});

test("unified runMode (auto, confirm, bypass, off) works consistently on both Agent and executable Flow nodes", async (t) => {
  t.after(registerDescriptor({
    flowType: "test/echo-flow", version: 1, family: "data", titleKey: "flow_node", descKey: "flow_node",
    icon: "data", configSchema: z.object({}), defaultConfig: {}, capabilities: {},
    size: { compact: [240, 88], full: [280, 160] }, experimental: true, quickCreate: { canvas: false },
    ports: () => [
      { id: "in", role: "continuation", direction: "in", dataType: "text" },
      { id: "out", role: "continuation", direction: "out", dataType: "text" },
    ],
  }));
  // 1. Flow node confirm holds incoming token until released; bypass forwards upstream input without executing.
  for (const mode of ["confirm", "bypass", "off"] as const) {
    const doc = emptyDocument();
    const a = { ...newNode("agent", 0, 0, "A"), instruction: "start" };
    const flow = { ...newFlowNode("test/echo-flow", 350, 0), runMode: mode };
    const b = { ...newNode("agent", 700, 0, "B"), instruction: "finish" };
    doc.nodes = [a, flow, b];
    doc.edges = [newEdge(a.id, flow.id, "continuation"), newEdge(flow.id, b.id, "continuation")];
    const sent: RunStep[] = [];
    let flowExecuted = 0;
    const scheduler = new Scheduler({
      ensure: async (n) => n.sessionId ?? `s-${n.id}`,
      send: async (s) => { sent.push(structuredClone(s)); },
      cancel: async () => {},
      capture: async (n, k, seq = 1, text = "") => ({ id: `${n.id}-${seq}`, kind: k, sourceNodeId: n.id, sourceSessionId: n.sessionId, title: n.title, text, seq, capturedAt: 1 }),
      reference: async (n) => ({ id: n.id, kind: "text", sourceNodeId: n.id, title: n.title, text: n.text, capturedAt: 1 }),
      execute: async (node, step) => {
        flowExecuted++;
        return { output: `flow(${step.sources[0]?.text ?? ""})`, source: snapshotWithContent(node, { dataType: "text", value: `flow(${step.sources[0]?.text ?? ""})` }) };
      },
    }, {
      document: () => doc, changed: async () => {}, submitted: async () => {},
      bound: async (id, sid) => { doc.nodes.find((n) => n.id === id)!.sessionId = sid; },
    });
    await scheduler.start({ kind: "single", nodeIds: [a.id] });
    await scheduler.claim(sent[0].requestId, 1);
    await scheduler.finish(sent[0].sessionId!, 1, "completed", 10, "payload-A");
    const run = scheduler.runs[0];
    if (mode === "confirm") {
      assert.equal(flowExecuted, 0);
      assert.equal(run.state, "waiting");
      const tok = run.tokens.find((tk) => !tk.ready && !tk.consumed)!;
      await scheduler.release(run.id, tok.id, true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      await scheduler.transact(async () => {});
      assert.equal(flowExecuted, 1);
      assert.equal(sent.length, 2);
      assert.equal(sent[1].sources[0].text, "flow(payload-A)");
    } else if (mode === "bypass") {
      assert.equal(flowExecuted, 0, "bypassed flow node must not execute");
      assert.equal(sent.length, 2);
      assert.equal(sent[1].nodeId, b.id);
      assert.equal(sent[1].sources[0].text, "payload-A");
    } else {
      assert.equal(flowExecuted, 0, "off flow node must not execute");
      assert.equal(sent.length, 1, "off flow node must not forward downstream");
      assert.equal(run.state, "completed");
    }
  }
});

test("manual start prefers one-shot draft and falls back to instruction; continuation only uses instruction", async () => {
  const { doc, sent, scheduler } = makeSchedulerFixture();
  const [a, b] = doc.nodes;
  a.instruction = "Persistent instruction A";
  a.draft = "One-shot draft A";
  b.instruction = "Persistent instruction B";
  b.draft = "Unrelated user draft B";
  doc.edges.push(newEdge(a.id, b.id, "continuation"));

  // Manual start uses draft, clears draft on submitted, keeps instruction intact.
  await scheduler.start({ kind: "single", nodeIds: [a.id] });
  assert.equal(sent[0].task, "One-shot draft A");
  assert.equal(a.draft, "");
  assert.equal(a.instruction, "Persistent instruction A");

  // Continuation to B uses B's instruction and never touches B's draft.
  await scheduler.claim(sent[0].requestId, 1);
  await scheduler.finish(sent[0].sessionId!, 1, "completed", 10, "A-out");
  assert.equal(sent[1].task, "Persistent instruction B");
  assert.equal(b.draft, "Unrelated user draft B");

  // Second manual start on A (now with empty draft) falls back to instruction without clearing instruction.
  await scheduler.start({ kind: "only", nodeIds: [a.id] });
  assert.equal(sent[2].task, "Persistent instruction A");
  assert.equal(a.instruction, "Persistent instruction A");
});

test("start verbs: single with upstream capture, only (no downstream), and to-node with clean scope boundary", async () => {
  const f = fixture(3);
  const [a, b, c] = f.doc.nodes;
  f.edge(0, 1);
  f.edge(1, 2);

  // 1. to-node on B runs A -> B and terminates cleanly at scope boundary without boundary pending tokens.
  const toStarted = await f.scheduler.start({ kind: "to-node", nodeIds: [b.id] });
  const toRun = f.scheduler.runs.find((r) => r.id === toStarted.id)!;
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].nodeId, a.id);
  await f.finish(0, "completed", "A-result");
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1].nodeId, b.id);
  await f.finish(1, "completed", "B-result");
  assert.equal(f.sent.length, 2, "C must not run outside to-node scope");
  assert.equal(toRun.state, "completed", "scope boundary completes cleanly instead of waiting");
  assert.equal(toRun.tokens.some((tk) => tk.boundary && !tk.dismissed), false, "no pending boundary tokens");
  assert.ok(toRun.notes.some((note) => note.includes("到达范围边界，可从这里继续")), `expected boundary note in ${JSON.stringify(toRun.notes)}`);

  // 2. only on B runs strictly B without advancing to C.
  const onlyStarted = await f.scheduler.start({ kind: "only", nodeIds: [b.id] });
  const onlyRun = f.scheduler.runs.find((r) => r.id === onlyStarted.id)!;
  assert.equal(f.sent.length, 3);
  assert.equal(f.sent[2].nodeId, b.id);
  await f.finish(2, "completed", "B-only-result");
  assert.equal(f.sent.length, 3, "only must not trigger downstream C");
  assert.equal(onlyRun.state, "completed");

  // 3. single collects the completed upstream A and advances B -> C.
  const fromStarted = await f.scheduler.start({ kind: "single", nodeIds: [b.id] });
  const fromRun = f.scheduler.runs.find((r) => r.id === fromStarted.id)!;
  assert.equal(f.sent.length, 4);
  assert.equal(f.sent[3].nodeId, b.id);
  assert.equal(f.sent[3].sources[0]?.text, "output 0");
  await f.finish(3, "completed", "B-from-result");
  assert.equal(f.sent.length, 5);
  assert.equal(f.sent[4].nodeId, c.id);
  await f.finish(4, "completed", "C-result");
  assert.equal(fromRun.state, "completed");
});

test("Agent sessionOrigin.fork triggers session fork on first run without edge mode fork", async () => {
  const f = fixture(2);
  const [a, b] = f.doc.nodes;
  b.sessionOrigin = { fork: a.id };
  const e = f.edge(0, 1);
  assert.equal(e.kind === "continuation" ? e.mode : undefined, "conclusion");

  await f.scheduler.start({ kind: "single", nodeIds: [a.id] });
  await f.finish(0, "completed", "baseline");
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1].nodeId, b.id);
  assert.equal(b.sessionId, `fork-${b.id}`, "sessionOrigin.fork invoked runtime.ensure with fork info");
});

test("cycle-level loopLimits enforce cap across SCC and extendLoop increments cycle limit", async () => {
  const f = fixture(3);
  const [start, a, b] = f.doc.nodes;
  f.edge(0, 1);
  f.edge(1, 2);
  f.edge(2, 1);
  const key = cycleKeyOf([a.id, b.id]);
  setCycleMaxRounds(f.doc, key, 1);

  const started = await f.scheduler.start({ kind: "single", nodeIds: [start.id] });
  const run = f.scheduler.runs.find((r) => r.id === started.id)!;
  await f.finish(0, "completed", "seed");
  await f.finish(1, "completed", "a1");
  await f.finish(2, "completed", "b1");
  assert.equal(run.state, "waiting");
  const loopTok = run.tokens.find((tk) => tk.loopCapReached && !tk.consumed)!;
  assert.ok(loopTok);

  await f.scheduler.extendLoop({ runId: run.id, edgeId: loopTok.edgeId, nodeId: a.id, extraRounds: 1 });
  assert.equal(run.graph.loopLimits?.[key], 2);
  assert.equal(f.sent.length, 4);
  assert.equal(f.sent[3].nodeId, a.id);
});

test("starting at a script restores both inputs wired to the same completed Agent", async t => {
  const f = fixture(1); t.after(() => f.scheduler.dispose());
  const source = f.doc.nodes[0], script = newFlowNode("flowspace/script", 400, 0);
  source.sessionId = "previous-agent";
  script.config = { ...script.config, inputs: ["left", "right"].map(id => ({ id, dataType: "text" })) };
  f.doc.nodes.push(script);
  f.doc.edges = ["left", "right"].map(targetPort => ({ ...newEdge(source.id, script.id, "continuation"), targetPort }));
  await f.scheduler.start({ kind: "only", nodeIds: [script.id] });
  const step = f.scheduler.runs[0].steps[0];
  assert.deepEqual(step.sourcePorts, ["left", "right"]);
  assert.deepEqual(step.sources.map(source => source.sourceNodeId), [source.id, source.id]);
});
