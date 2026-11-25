import assert from "node:assert/strict";
import test from "node:test";
import { newControlAgentNode, newEdge, newNode, emptyDocument } from "../src/core/document.ts";
import { reachableWithEvents } from "../src/core/graph.ts";
import { Scheduler, type RuntimeAdapter, type SchedulerStore } from "../src/core/scheduler.ts";
import { pushToken } from "../src/core/schedulerTokens.ts";
import { OperatorService } from "../src/host/operatorService.ts";
import { createHostState } from "../src/host/state.ts";
import type { FlowspaceRun } from "../src/types.ts";

function context() {
  return {
    tools: { register: () => () => undefined },
  } as never;
}

function runOf(nodes: ReturnType<typeof newNode>[], edges = []): FlowspaceRun {
  return {
    id: "run-1",
    title: "run",
    origin: "canvas",
    state: "waiting",
    createdAt: 1,
    scope: null,
    roots: [nodes[0].id],
    participants: nodes.map((node) => node.id),
    graph: { nodes: structuredClone(nodes), edges },
    steps: [],
    tokens: [],
    notes: [],
  };
}

test("observe operator sees only its visible nodes and records denied writes", async () => {
  const state = createHostState();
  const actor = newControlAgentNode("operator", 0, 0);
  actor.sessionId = "operator-session";
  actor.trustTier = "observe";
  const inside = newNode("agent", 120, 0, "inside");
  const outside = newNode("agent", 240, 0, "outside");
  const group = newNode("group", 0, 0, "scope");
  inside.parentId = group.id;
  actor.canvasPolicy = { scope: { kind: "groups", ids: [group.id] } };
  inside.task = "run";
  state.doc = { ...emptyDocument(), nodes: [actor, group, inside, outside], edges: [] };
  state.runs.push(runOf([inside, outside]));
  const service = new OperatorService({ state, ctx: context(), scheduler: {} as never, triggers: {} as never, publish: () => {} });
  const result = await service.inspect({ view: "nodes" }, actor.sessionId);
  assert.deepEqual((result as { nodeDetails: { id: string }[] }).nodeDetails.map((node) => node.id), [group.id, inside.id]);
  await assert.rejects(() => service.start({ kind: "single", nodeIds: [inside.id] }, actor.sessionId));
  assert.equal(state.controlAudit.at(-1)?.ok, false);
  service.dispose();
});

test("operator global start carries a hard boundary and invocation", async () => {
  const state = createHostState();
  const actor = newControlAgentNode("operator", 0, 0);
  actor.sessionId = "operator-session";
  actor.trustTier = "autonomous";
  const target = newNode("agent", 120, 0, "target");
  target.task = "run";
  const outside = newNode("agent", 240, 0, "outside");
  state.doc = { ...emptyDocument(), nodes: [actor, target, outside], edges: [] };
  let seenInvocation: unknown;
  const run = runOf([target]);
  run.hardBoundaryScope = [actor.id, target.id];
  const scheduler = {
    plan: () => ({ roots: [target.id, outside.id], later: [], confirmation: [], skipped: [] }),
    start: async (_request: unknown, invocation: unknown) => { seenInvocation = invocation; return run; },
  };
  const service = new OperatorService({ state, ctx: context(), scheduler: scheduler as never, triggers: {} as never, publish: () => {} });
  const result = await service.start({ kind: "global" }, actor.sessionId);
  assert.deepEqual((result as { hardBoundaryScope: string[] }).hardBoundaryScope, [actor.id, target.id]);
  assert.equal((seenInvocation as { kind: string }).kind, "agent");
  assert.equal(state.controlAudit.at(-1)?.ok, true);
  service.dispose();
});

test("continuation and event reachability reject operator self-recursion", () => {
  const actor = newControlAgentNode("operator", 0, 0);
  const target = newNode("agent", 120, 0, "target");
  const continuation = newEdge(target.id, actor.id, "continuation");
  const event = newEdge(target.id, actor.id, "event");
  assert.equal(reachableWithEvents([target.id], [continuation], [actor, target]).includes(actor.id), true);
  assert.equal(reachableWithEvents([target.id], [event], [actor, target]).includes(actor.id), true);
});

test("out-of-boundary tokens are consumed and dismissed", () => {
  const actor = newControlAgentNode("operator", 0, 0);
  const target = newNode("agent", 120, 0, "outside");
  const edge = newEdge(actor.id, target.id, "continuation");
  const run = runOf([actor, target], [edge]);
  run.hardBoundaryScope = [actor.id];
  pushToken(run, edge, { id: "step", nodeId: actor.id, requestId: "req", state: "completed", iteration: 1, task: "", sources: [], createdAt: 1 }, target, undefined, false, () => {});
  assert.equal(run.tokens.at(-1)?.dismissed, true);
  assert.equal(run.tokens.at(-1)?.consumed, true);
});

test("pending list exposes human gates only inside operator scope", async () => {
  const state = createHostState();
  const actor = newControlAgentNode("operator", 0, 0);
  actor.sessionId = "operator-session";
  actor.trustTier = "observe";
  const human = newNode("flow", 100, 0, "human");
  human.flowType = "flowspace/human-choice";
  const run = runOf([human]);
  run.steps.push({ id: "step", nodeId: human.id, requestId: "req", state: "awaiting", iteration: 1, task: "", sources: [], createdAt: 1, human: { question: "Continue?", options: ["out"], fields: [] } });
  state.doc = { ...emptyDocument(), nodes: [actor, human], edges: [] };
  state.runs.push(run);
  const service = new OperatorService({ state, ctx: context(), scheduler: {} as never, triggers: {} as never, publish: () => {} });
  const result = await service.pendingList({}, actor.sessionId);
  assert.equal((result as { items: { type: string; question: string }[] }).items[0]?.type, "human");
  assert.equal((result as { items: { type: string; question: string }[] }).items[0]?.question, "Continue?");
  service.dispose();
});

test("operator quotas stop starts in one assistant turn and preserve audit", async () => {
  const state = createHostState();
  const actor = newControlAgentNode("operator", 0, 0);
  actor.sessionId = "operator-session";
  actor.trustTier = "autonomous";
  actor.canvasPolicy = { limits: { maxStartsPerTurn: 1 } };
  const target = newNode("agent", 100, 0, "target");
  target.task = "run";
  state.doc = { ...emptyDocument(), nodes: [actor, target], edges: [] };
  let sequence = 0;
  const scheduler = {
    plan: () => ({ roots: [target.id], later: [], confirmation: [], skipped: [] }),
    start: async () => runOf([target], []),
  };
  const service = new OperatorService({ state, ctx: context(), scheduler: scheduler as never, triggers: {} as never, publish: () => {} });
  await service.start({ kind: "single", nodeIds: [target.id], inputText: `turn-${++sequence}` }, actor.sessionId);
  await assert.rejects(() => service.start({ kind: "single", nodeIds: [target.id] }, actor.sessionId));
  assert.equal(state.controlAudit.at(-1)?.ok, false);
  service.dispose();
});

test("trigger starts forward invocation context and control rejects out-of-scope runs", async () => {
  const state = createHostState();
  const actor = newControlAgentNode("operator", 0, 0);
  actor.sessionId = "operator-session";
  actor.trustTier = "autonomous";
  const trigger = newNode("flow", 100, 0, "launchpad");
  trigger.flowType = "flowspace/trigger";
  const outside = newNode("agent", 240, 0, "outside");
  state.doc = { ...emptyDocument(), nodes: [actor, trigger, outside], edges: [] };
  const triggerRun = runOf([trigger]);
  let seenInvocation: unknown;
  const service = new OperatorService({
    state,
    ctx: context(),
    scheduler: { plan: () => ({ roots: [], later: [], confirmation: [], skipped: [] }) } as never,
    triggers: { launch: async (_id: string, _values: unknown, invocation: unknown) => { seenInvocation = invocation; return triggerRun; } } as never,
    publish: () => {},
  });
  await service.start({ triggerNodeId: trigger.id, values: { answer: "yes" } }, actor.sessionId);
  assert.equal((seenInvocation as { actorNodeId: string }).actorNodeId, actor.id);
  state.runs.push(runOf([outside]));
  await assert.rejects(() => service.control({ runId: state.runs[0].id, action: "pause" }, actor.sessionId));
  service.dispose();
});

test("new Operator control nodes disable native chat triggers", () => {
  assert.equal(newControlAgentNode("operator", 0, 0).nativeTrigger, "inherit");
});

function schedulerFixture(state: ReturnType<typeof createHostState>) {
  const runtime: RuntimeAdapter = {
    ensure: async (node) => node.sessionId ?? `${node.id}-session`,
    send: async () => {},
    cancel: async () => {},
    capture: async (node, mode) => ({ id: `${node.id}:capture`, kind: mode, sourceNodeId: node.id, title: node.title, text: node.text, capturedAt: Date.now() }),
    reference: async (node) => ({ id: `${node.id}:reference`, kind: "text", sourceNodeId: node.id, title: node.title, text: node.text, capturedAt: Date.now() }),
  };
  const store: SchedulerStore = {
    document: () => state.doc,
    changed: async () => {},
    bound: async (nodeId, sessionId) => { const node = state.doc.nodes.find((candidate) => candidate.id === nodeId); if (node) node.sessionId = sessionId; },
    submitted: async () => {},
  };
  return new Scheduler(runtime, store, state.runs);
}

test("static transitive human ancestors cannot be bypassed by an operator", async () => {
  const state = createHostState();
  const actor = newControlAgentNode("operator", 0, 0);
  actor.sessionId = "operator-session";
  actor.trustTier = "autonomous";
  const human = newNode("flow", 120, 0, "human gate");
  human.flowType = "flowspace/human-choice";
  const middle = newNode("agent", 240, 0, "middle");
  middle.task = "middle";
  const target = newNode("agent", 360, 0, "target");
  target.task = "target";
  state.doc = { ...emptyDocument(), nodes: [actor, human, middle, target], edges: [newEdge(human.id, middle.id, "continuation"), newEdge(middle.id, target.id, "continuation")] };
  const scheduler = schedulerFixture(state);
  const invocation = { kind: "agent" as const, actorNodeId: actor.id, actorSessionId: actor.sessionId, actorRole: "operator" as const, trustTier: "autonomous" as const, scopeKey: "turn:gate", rootRunId: "gate", depth: 1 };
  await assert.rejects(() => scheduler.start({ kind: "single", nodeIds: [target.id] }, invocation), /人工门禁/);
});

test("self reachability is intersected with the operator hard boundary", async () => {
  const state = createHostState();
  const actor = newControlAgentNode("operator", 0, 0);
  actor.sessionId = "operator-session";
  actor.trustTier = "autonomous";
  actor.canvasPolicy = { scope: { kind: "nodes", ids: [] } };
  const target = newNode("agent", 160, 0, "target");
  target.task = "target";
  state.doc = { ...emptyDocument(), nodes: [actor, target], edges: [newEdge(target.id, actor.id, "event")] };
  actor.canvasPolicy = { scope: { kind: "nodes", ids: [target.id] } };
  const scheduler = schedulerFixture(state);
  const invocation = { kind: "agent" as const, actorNodeId: actor.id, actorSessionId: actor.sessionId, actorRole: "operator" as const, trustTier: "autonomous" as const, scopeKey: "turn:boundary", rootRunId: "boundary", depth: 1 };
  const run = await scheduler.start({ kind: "single", nodeIds: [target.id] }, invocation);
  assert.deepEqual(run.hardBoundaryScope, [target.id]);
});

test("rerunFailed rejects a concurrent rerun while the replacement is active", async () => {
  const state = createHostState();
  const target = newNode("agent", 0, 0, "failed");
  target.task = "retry";
  state.doc = { ...emptyDocument(), nodes: [target], edges: [] };
  const scheduler = schedulerFixture(state);
  const failed = runOf([target]);
  failed.id = "failed-run";
  failed.state = "error";
  failed.steps.push({ id: "failed-step", nodeId: target.id, requestId: "failed-request", state: "error", iteration: 1, task: "retry", sources: [], createdAt: 1, endedAt: 2, error: "failed" });
  state.runs.push(failed);
  const results = await Promise.allSettled([scheduler.rerunFailed(failed.id), scheduler.rerunFailed(failed.id)]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);
  assert.match(String(results.find((result) => result.status === "rejected")?.reason), /并发重跑|运行中/);
});

test("concurrent idempotent starts reserve one run and one quota slot", async () => {
  const state = createHostState();
  const actor = newControlAgentNode("operator", 0, 0);
  actor.sessionId = "operator-session";
  actor.trustTier = "autonomous";
  const target = newNode("agent", 120, 0, "target");
  target.task = "run";
  state.doc = { ...emptyDocument(), nodes: [actor, target], edges: [] };
  let serial = Promise.resolve();
  const transact = <T>(task: () => Promise<T>) => {
    const next = serial.then(task);
    serial = next.then(() => undefined, () => undefined);
    return next;
  };
  let starts = 0;
  const scheduler = {
    transact,
    sessionStep: () => undefined,
    plan: () => ({ roots: [target.id], later: [], confirmation: [], skipped: [] }),
    start: async () => { starts += 1; await new Promise((resolve) => setTimeout(resolve, 5)); return runOf([target]); },
  };
  const service = new OperatorService({ state, ctx: context(), scheduler: scheduler as never, triggers: {} as never, publish: () => {} });
  const [first, second] = await Promise.all([
    service.start({ kind: "single", nodeIds: [target.id], idempotencyKey: "same" }, actor.sessionId),
    service.start({ kind: "single", nodeIds: [target.id], idempotencyKey: "same" }, actor.sessionId),
  ]);
  assert.equal(starts, 1);
  assert.equal((first as { deduplicated?: boolean }).deduplicated ?? false, false);
  assert.equal((second as { deduplicated?: boolean }).deduplicated, true);
  service.dispose();
});

test("OperatorService internal caches evict least-recently-used entries at 500", () => {
  const state = createHostState();
  const service = new OperatorService({ state, ctx: context(), scheduler: {} as never, triggers: {} as never, publish: () => {} });
  const cache = (service as unknown as { turnStats: Map<string, unknown>; touch: (map: Map<string, unknown>, key: string, value: unknown) => void });
  for (let index = 0; index < 600; index += 1) cache.touch(cache.turnStats, `turn-${index}`, { starts: 0 });
  assert.equal(cache.turnStats.size, 500);
  assert.equal(cache.turnStats.has("turn-0"), false);
  assert.equal(cache.turnStats.has("turn-599"), true);
  service.dispose();
});

test("Director defaults remain manual and native-chat disabled", () => {
  const director = newControlAgentNode("director", 0, 0);
  assert.equal(director.participation, "manual");
  assert.equal(director.nativeTrigger, "disabled");
});

test("step start quota is rejected inside the transactional reservation", async () => {
  const state = createHostState();
  const actor = newControlAgentNode("operator", 0, 0);
  actor.sessionId = "operator-session";
  actor.trustTier = "autonomous";
  actor.canvasPolicy = { limits: { maxStartsPerStep: 1 } };
  const target = newNode("agent", 120, 0, "target");
  target.task = "run";
  state.doc = { ...emptyDocument(), nodes: [actor, target], edges: [] };
  const owner = runOf([actor]);
  owner.steps.push({ id: "owner-step", nodeId: actor.id, requestId: "owner-request", sessionId: actor.sessionId, state: "running", iteration: 1, task: "", sources: [], createdAt: 1, controlStats: { starts: 1, wakeups: 0, watchRegistrations: 0 } });
  const scheduler = {
    transact: async <T>(task: () => Promise<T>) => task(),
    sessionStep: () => ({ run: owner, step: owner.steps[0] }),
    plan: () => ({ roots: [target.id], later: [], confirmation: [], skipped: [] }),
    start: async () => { throw new Error("should not start"); },
  };
  const service = new OperatorService({ state, ctx: context(), scheduler: scheduler as never, triggers: {} as never, publish: () => {} });
  await assert.rejects(() => service.start({ kind: "single", nodeIds: [target.id] }, actor.sessionId), /本步骤启动配额/);
  service.dispose();
});

test("spawn depth quota is checked before a transactional start", async () => {
  const state = createHostState();
  const actor = newControlAgentNode("operator", 0, 0);
  actor.sessionId = "operator-session";
  actor.trustTier = "autonomous";
  const target = newNode("agent", 120, 0, "target");
  target.task = "run";
  state.doc = { ...emptyDocument(), nodes: [actor, target], edges: [] };
  const owner = runOf([actor]);
  owner.spawnedBy = { rootRunId: "root", actorNodeId: actor.id, actorSessionId: actor.sessionId, depth: 3 };
  owner.steps.push({ id: "owner-step", nodeId: actor.id, requestId: "owner-request", sessionId: actor.sessionId, state: "running", iteration: 1, task: "", sources: [], createdAt: 1 });
  const scheduler = {
    transact: async <T>(task: () => Promise<T>) => task(),
    sessionStep: () => ({ run: owner, step: owner.steps[0] }),
    plan: () => ({ roots: [target.id], later: [], confirmation: [], skipped: [] }),
    start: async () => { throw new Error("should not start"); },
  };
  const service = new OperatorService({ state, ctx: context(), scheduler: scheduler as never, triggers: {} as never, publish: () => {} });
  await assert.rejects(() => service.start({ kind: "single", nodeIds: [target.id] }, actor.sessionId), /最大派生深度/);
  service.dispose();
});
