import assert from "node:assert/strict";
import test from "node:test";
import { emptyDocument, newControlAgentNode, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { resolveEffectivePolicy } from "../src/core/controlPolicy.ts";
import { mergePendingDirectorBatches } from "../src/core/documentPatch.ts";
import { Scheduler, type RuntimeAdapter, type SchedulerStore } from "../src/core/scheduler.ts";
import { DocumentService } from "../src/host/documentService.ts";
import { DirectorService } from "../src/host/directorService.ts";
import { OperatorService } from "../src/host/operatorService.ts";
import { createHostState } from "../src/host/state.ts";
import { WatchService } from "../src/host/watchService.ts";
import type { FlowspaceRun, RunStep } from "../src/types.ts";

function runtimeFixture() {
  const state = createHostState();
  const actor = newControlAgentNode("operator", 0, 0);
  actor.sessionId = "operator-session";
  actor.trustTier = "autonomous";
  actor.task = actor.draft = "Operate this workflow";
  const target = newNode("agent", 400, 0, "Target");
  target.task = target.draft = "Continue the workflow";
  state.doc = { ...emptyDocument(), nodes: [actor, target], edges: [] };
  const sent: RunStep[] = [];
  const runtime: RuntimeAdapter = {
    ensure: async (node) => node.sessionId ?? `${node.id}-session`,
    send: async (step) => { sent.push(structuredClone(step)); },
    cancel: async () => {},
    capture: async (node, mode, seq, output) => ({
      id: `${node.id}:${seq ?? 0}`, kind: mode, sourceNodeId: node.id,
      title: node.title, text: output ?? "Result", capturedAt: Date.now(),
    }),
    reference: async (node) => ({
      id: node.id, kind: "text", sourceNodeId: node.id, title: node.title,
      text: node.text, capturedAt: Date.now(),
    }),
  };
  const store: SchedulerStore = {
    document: () => state.doc,
    changed: async () => {},
    bound: async (id, sessionId) => { state.doc.nodes.find((node) => node.id === id)!.sessionId = sessionId; },
    submitted: async () => {},
  };
  const scheduler = new Scheduler(runtime, store, state.runs);
  const watches = new WatchService({
    state, scheduler, runtime, ctx: { logger: { warn() {} } } as never,
    publish: () => {}, persist: async () => {},
  });
  return { state, actor, target, runtime, sent, scheduler, watches };
}

function waitingRun(id: string, nodeId: string): FlowspaceRun {
  return {
    id, title: id, origin: "canvas", state: "waiting", stateSeq: 0,
    createdAt: Date.now(), scope: null, roots: [nodeId], participants: [nodeId],
    graph: { nodes: [], edges: [] }, steps: [], tokens: [], notes: [],
  };
}

function documentFixture() {
  const state = createHostState();
  const table = () => ({
    keys: () => [][Symbol.iterator](), entries: () => [][Symbol.iterator](),
    put: async () => {}, delete: async () => {}, get: () => undefined,
  });
  const service = new DocumentService({
    state, domain: { table } as never,
    ctx: { logger: { warn() {} }, sessionController: { rename: async () => {} } } as never,
    arena: { settle: async () => {} } as never,
    teams: { isLead: () => false, ownsNode: () => true, sync: async () => {} } as never,
    teamAssets: {} as never, runtime: {} as never,
    workspaceFs: { trackWorktree() {} } as never,
    getScheduler: () => ({ transact: async (task: () => Promise<unknown>) => task() }) as never,
    getContainers: () => ({ changes: () => [] }) as never,
    getDataFileWatch: () => ({ sync: async () => {} }) as never,
    getReferences: () => ({ syncLiveReferenceVersions() {}, invalidateFileFingerprints() {}, pruneToolRestrictions() {} }) as never,
    getIngestor: () => ({}) as never, publish: () => {},
  });
  return { state, service };
}

function eventContext() {
  const listeners = new Map<string, (...args: any[]) => unknown>();
  const ctx = {
    tools: { register: () => () => {} },
    on: (event: string, listener: (...args: any[]) => unknown) => {
      listeners.set(event, listener);
      return () => { listeners.delete(event); };
    },
  };
  return { ctx: ctx as never, listeners };
}

test("operators may pause and cancel a spawned child while their own running workflow stays protected", async (t) => {
  const f = runtimeFixture();
  t.after(() => f.watches.dispose());
  const parent = await f.scheduler.start({ kind: "single", nodeIds: [f.actor.id] });
  const invocation = {
    kind: "agent" as const, actorNodeId: f.actor.id, actorSessionId: f.actor.sessionId!,
    actorRole: "operator" as const, trustTier: "autonomous" as const,
    parentRunId: parent.id, parentStepId: parent.steps[0].id, rootRunId: parent.id, depth: 1,
  };
  const child = await f.scheduler.start({ kind: "single", nodeIds: [f.target.id] }, invocation);
  await f.scheduler.command(child.id, "pause", invocation);
  assert.equal(f.state.runs.find((run) => run.id === child.id)?.state, "paused");
  await f.scheduler.command(child.id, "cancel", invocation);
  assert.equal(f.state.runs.find((run) => run.id === child.id)?.state, "cancelled");
  await assert.rejects(() => f.scheduler.command(parent.id, "pause", invocation), /自身所属运行及其祖先/);
});

test("client saves cannot forge director revisions or Host-owned execution approvals", async (t) => {
  const f = documentFixture();
  t.after(() => f.service.dispose());
  const node = newFlowNode("flowspace/exec-terminal", 0, 0);
  node.agentAuthored = true;
  node.agentAuthoredApproved = "host-approval";
  node.authoredByDirectorNodeId = "host-director";
  node.directorRevision = 1;
  f.state.doc.nodes.push(node);
  f.state.doc.directorRevision = 1;
  await f.service.persist();
  const priorRevision = f.state.doc.docRevision!;
  const submitted = structuredClone(f.state.doc);
  submitted.directorRevision = 900;
  submitted.docRevision = 900;
  submitted.nodes[0].agentAuthored = false;
  submitted.nodes[0].agentAuthoredApproved = "forged-approval";
  submitted.nodes[0].authoredByDirectorNodeId = "forged-director";
  submitted.nodes[0].directorRevision = 900;
  const saved = await f.service.save(submitted);
  assert.equal(saved.directorRevision, 1);
  assert.ok(saved.docRevision! >= priorRevision && saved.docRevision! < 900);
  assert.equal(saved.nodes[0].agentAuthored, true);
  assert.equal(saved.nodes[0].agentAuthoredApproved, "host-approval");
  assert.equal(saved.nodes[0].authoredByDirectorNodeId, "host-director");
  assert.equal(saved.nodes[0].directorRevision, 1);
});

test("nested configuration fields named like canvas geometry still advance structural revisions", async (t) => {
  const f = documentFixture();
  t.after(() => f.service.dispose());
  const node = newFlowNode("flowspace/variable", 0, 0);
  node.config = { ...node.config, initial: { x: 1, collapsed: false } };
  f.state.doc.nodes.push(node);
  await f.service.persist();
  const priorRevision = f.state.elementRevs.nodes.get(node.id)!;
  f.state.doc.nodes[0].config!.initial = { x: 2, collapsed: true };
  await f.service.persist();
  assert.ok(f.state.elementRevs.nodes.get(node.id)! > priorRevision);
});

test("unseen director additions preserve unrelated nodes and edges deleted by the user", () => {
  const before = emptyDocument();
  const removed = newNode("note", 0, 0, "User deleted this");
  const left = newNode("agent", 400, 0, "Left");
  const right = newNode("agent", 800, 0, "Right");
  const removedEdge = newEdge(left.id, right.id, "continuation");
  before.nodes.push(removed, left, right);
  before.edges.push(removedEdge);
  const local = structuredClone(before);
  local.nodes = local.nodes.filter((node) => node.id !== removed.id);
  local.edges = [];
  const host = structuredClone(before);
  const addition = newNode("note", 1200, 0, "Director addition");
  addition.directorRevision = 1;
  host.nodes.push(addition);
  host.directorRevision = 1;
  const merged = mergePendingDirectorBatches(local, host, [{
    id: "addition", resultDirectorRevision: 1, createdNodeIds: [addition.id],
    beforeNodes: before.nodes, beforeEdges: before.edges,
  }]);
  assert.equal(merged.nodes.some((node) => node.id === removed.id), false);
  assert.equal(merged.edges.some((edge) => edge.id === removedEdge.id), false);
  assert.equal(merged.nodes.some((node) => node.id === addition.id), true);
});

test("director deletion conflicts preserve user changes inside nested configuration", () => {
  const before = emptyDocument();
  const node = newFlowNode("flowspace/variable", 0, 0);
  node.config = { ...node.config, initial: { collapsed: false } };
  before.nodes.push(node);
  const local = structuredClone(before);
  local.nodes[0].config!.initial = { collapsed: true };
  const host = { ...before, nodes: [], directorRevision: 1 };
  const merged = mergePendingDirectorBatches(local, host, [{
    id: "delete", resultDirectorRevision: 1, deletedNodeIds: [node.id],
    beforeNodes: before.nodes, beforeEdges: [],
  }]);
  assert.equal(merged.nodes.length, 1);
  assert.deepEqual(merged.nodes[0].config!.initial, { collapsed: true });
});

test("an autonomous operator cannot acknowledge a B-class budget pause through run control", async (t) => {
  const f = runtimeFixture();
  t.after(() => f.watches.dispose());
  const paused = waitingRun("budget-run", f.target.id);
  paused.state = "paused";
  paused.pausedBy = "budget";
  paused.budgetPause = { dimension: "tokens", value: 101, limit: 100, at: Date.now() };
  f.state.runs.push(paused);
  const service = new OperatorService({
    state: f.state, ctx: eventContext().ctx, scheduler: f.scheduler,
    triggers: {} as never, publish: () => {},
  });
  t.after(() => service.dispose());
  await assert.rejects(() => service.control({ runId: paused.id, action: "resume" }, f.actor.sessionId!), /预算暂停/);
  assert.equal(paused.state, "paused");
  assert.ok(paused.budgetPause);
});

test("native DSH turn numbers keep direct-chat start quotas stable across model steps and steering", async (t) => {
  const f = runtimeFixture();
  t.after(() => f.watches.dispose());
  f.actor.canvasPolicy = { limits: { maxStartsPerTurn: 1 } };
  const events = eventContext();
  const service = new OperatorService({
    state: f.state, ctx: events.ctx,
    scheduler: {
      plan: () => ({ roots: [f.target.id], later: [], confirmation: [], skipped: [] }),
      start: async () => waitingRun("child", f.target.id),
    } as never,
    triggers: {} as never, publish: () => {},
  });
  t.after(() => service.dispose());
  await events.listeners.get("agent/pre-step")!({ agent: { id: f.actor.sessionId }, turn: 7, step: 1 }, async () => undefined);
  await service.start({ kind: "single", nodeIds: [f.target.id] }, f.actor.sessionId!);
  events.listeners.get("agent/inbox/claimed")?.({ agent: { id: f.actor.sessionId }, turn: 7 });
  await events.listeners.get("agent/pre-step")!({ agent: { id: f.actor.sessionId }, turn: 7, step: 2 }, async () => undefined);
  await assert.rejects(() => service.start({ kind: "single", nodeIds: [f.target.id] }, f.actor.sessionId!), /启动配额/);
  await events.listeners.get("agent/pre-step")!({ agent: { id: f.actor.sessionId }, turn: 8, step: 1 }, async () => undefined);
  await service.start({ kind: "single", nodeIds: [f.target.id] }, f.actor.sessionId!);
});

test("director batches share one native turn through steering and separate on the next real turn", async (t) => {
  const state = createHostState();
  const actor = newControlAgentNode("director", 0, 0);
  actor.sessionId = "director-session";
  state.doc.nodes.push(actor);
  const events = eventContext();
  const service = new DirectorService({ state, ctx: events.ctx, publish: () => {} });
  t.after(() => service.dispose());
  const create = (clientId: string) => service.applyChanges({
    expectedRevision: 0, summary: "Add a note",
    ops: [{ op: "add_node", clientId, kind: "note", title: "Note" }],
  }, actor.sessionId!);
  await events.listeners.get("agent/pre-step")!({ agent: { id: actor.sessionId }, turn: 7 }, async () => undefined);
  const first = await create("$first");
  events.listeners.get("agent/inbox/inserted")?.({ agent: { id: actor.sessionId }, message: { source: { kind: "user" } } });
  events.listeners.get("agent/inbox/claimed")?.({ agent: { id: actor.sessionId }, turn: 7 });
  await events.listeners.get("agent/pre-step")!({ agent: { id: actor.sessionId }, turn: 7 }, async () => undefined);
  const second = await create("$second");
  assert.equal(second.turnKey, first.turnKey);
  await events.listeners.get("agent/pre-step")!({ agent: { id: actor.sessionId }, turn: 8 }, async () => undefined);
  const third = await create("$third");
  assert.notEqual(third.turnKey, first.turnKey);
});

test("approved director additions retain their node and edge identity through the commit recheck", async (t) => {
  const state = createHostState();
  const actor = newControlAgentNode("director", 0, 0);
  actor.sessionId = "director-session";
  actor.trustTier = "autonomous";
  state.doc.nodes.push(actor);
  let approvals = 0;
  const service = new DirectorService({
    state, ctx: eventContext().ctx, publish: () => {},
    requestApproval: async () => { approvals++; return true; },
  });
  t.after(() => service.dispose());
  const result = await service.applyChanges({
    expectedRevision: 0, summary: "Add an observer with a writable note",
    ops: [
      { op: "add_node", clientId: "$observer", kind: "agent", title: "Observer", canvasRole: "operator", trustTier: "observe" },
      { op: "add_node", clientId: "$note", kind: "note", title: "Shared note" },
      { op: "add_edge", clientId: "$edge", source: "$note", target: "$observer", kind: "reference", permission: "edit" },
    ],
  }, actor.sessionId);
  assert.equal(approvals, 1);
  assert.equal(result.createdNodeIds.length, 2);
  assert.equal(result.createdEdgeIds.length, 1);
  assert.equal(state.doc.edges[0].target, result.idMap.$observer);
});

test("cancelling the last workflow watch releases the operator result to its downstream node", async (t) => {
  const f = runtimeFixture();
  t.after(() => f.watches.dispose());
  const watched = newNode("agent", 800, 0, "Watched work");
  f.state.doc.nodes.push(watched);
  f.state.doc.edges.push(newEdge(f.actor.id, f.target.id, "continuation"));
  f.state.runs.push(waitingRun("watched-run", watched.id));
  const parent = await f.scheduler.start({ kind: "single", nodeIds: [f.actor.id] });
  await f.scheduler.claim(parent.steps[0].requestId, 1);
  const visible = new Set(f.state.doc.nodes.map((node) => node.id));
  const policy = resolveEffectivePolicy(f.actor);
  await f.watches.register({ runIds: ["watched-run"] }, f.actor, policy, visible);
  await f.scheduler.finish(f.actor.sessionId!, 1, "completed", 10, "Operator result");
  assert.equal(f.state.runs.find((run) => run.id === parent.id)?.steps[0].state, "awaiting");
  await f.watches.cancel({ all: true }, f.actor, policy, visible);
  assert.ok(f.sent.some((step) => step.nodeId === f.target.id));
  assert.equal(f.state.runs.find((run) => run.id === parent.id)?.steps[0].state, "completed");
});

test("recovery never reopens a completed step for an already delivered timeout", async (t) => {
  const f = runtimeFixture();
  t.after(() => f.watches.dispose());
  f.state.runs.push(waitingRun("watched-run", f.target.id));
  await f.watches.register({ runIds: ["watched-run"] }, f.actor, resolveEffectivePolicy(f.actor), new Set(f.state.doc.nodes.map((node) => node.id)));
  const holder = f.state.runs.find((run) => run.watchOnly)!;
  const watch = f.state.watches[0];
  watch.state = "timeout";
  watch.deliveryAttempt = 1;
  holder.state = "completed";
  holder.steps[0].state = "completed";
  holder.steps[0].endedAt = Date.now();
  holder.steps[0].watching!.watchIds = [];
  await f.watches.recover();
  assert.equal(holder.state, "completed");
  assert.equal(holder.steps[0].state, "completed");
  assert.equal(holder.steps[0].watching!.pendingWakeup, undefined);
  assert.equal(f.sent.length, 0);
});

test("delivered timeout history cannot replace a different active watch during recovery", async (t) => {
  const f = runtimeFixture();
  t.after(() => f.watches.dispose());
  f.state.runs.push(waitingRun("watched-run", f.target.id));
  const policy = resolveEffectivePolicy(f.actor);
  const visible = new Set(f.state.doc.nodes.map((node) => node.id));
  await f.watches.register({ runIds: ["watched-run"], idempotencyKey: "first" }, f.actor, policy, visible);
  await f.watches.register({ runIds: ["watched-run"], idempotencyKey: "second" }, f.actor, policy, visible);
  const holder = f.state.runs.find((run) => run.watchOnly)!;
  const first = f.state.watches[0];
  first.state = "timeout";
  first.deliveryAttempt = 1;
  holder.steps[0].watching!.watchIds = [f.state.watches[1].id];
  await f.watches.recover();
  assert.equal(holder.steps[0].watching!.pendingWakeup, undefined);
  assert.equal(holder.steps[0].watching!.resumeRequired, undefined);
  assert.deepEqual(holder.steps[0].watching!.watchIds, [f.state.watches[1].id]);
});

test("a failed idempotent start rejects its callers without an unhandled reservation rejection", async (t) => {
  const f = runtimeFixture();
  t.after(() => f.watches.dispose());
  const service = new OperatorService({
    state: f.state, ctx: eventContext().ctx, scheduler: f.scheduler,
    triggers: {} as never, publish: () => {},
  });
  t.after(() => service.dispose());
  await assert.rejects(() => service.start({ kind: "selection", nodeIds: [], idempotencyKey: "empty" }, f.actor.sessionId!));
  await new Promise<void>((resolve) => setImmediate(resolve));
});
