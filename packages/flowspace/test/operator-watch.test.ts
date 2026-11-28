import test from "node:test";
import { newNode, newControlAgentNode, emptyDocument, newEdge, newFlowNode } from "../src/core/document.ts";
import { resolveEffectivePolicy, resolveHumanStepPolicy, resolveReleaseTokenPolicy } from "../src/core/controlPolicy.ts";
import assert from "node:assert/strict";
import { createHostState } from "../src/host/state.ts";
import { type FlowspaceRun, type RunStep } from "../src/types.ts";
import { OperatorService } from "../src/host/operatorService.ts";
import { reachableWithEvents } from "../src/core/graph.ts";
import { type RuntimeAdapter, type SchedulerStore, Scheduler } from "../src/core/scheduler.ts";
import { WatchService } from "../src/host/watchService.ts";
import { DocumentService } from "../src/host/documentService.ts";
import { setTimeout as delay } from "node:timers/promises";

test("control policy resolves tier defaults and explicit limits", () => {
  const director = newNode("agent", 0, 0);
  director.canvasRole = "director";
  director.trustTier = "observe";
  const policy = resolveEffectivePolicy(director, { limits: { maxStartsPerStep: 4 } });
  assert.deepEqual(policy.scope, { kind: "canvas", canvasId: "main" });
  assert.ok(policy.allowedActions.includes("read_doc"));
  assert.equal(policy.allowedActions.includes("start"), false);
  assert.equal(policy.limits.maxStartsPerStep, 4);
  assert.equal(policy.releaseHandling, "confirm");
});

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
  inside.instruction = "run";
  state.doc = { ...emptyDocument(), nodes: [actor, group, inside, outside], edges: [] };
  state.runs.push(runOf([inside, outside]));
  const service = new OperatorService({ state, ctx: context(), scheduler: {} as never, triggers: {} as never, publish: () => {} });
  const result = await service.inspect({ view: "nodes" }, actor.sessionId);
  assert.deepEqual((result as { nodeDetails: { id: string }[] }).nodeDetails.map((node) => node.id), [group.id, inside.id]);
  await assert.rejects(() => service.start({ kind: "single", nodeIds: [inside.id] }, actor.sessionId));
  assert.equal(state.controlAudit.at(-1)?.ok, false);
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

test("operator quotas stop starts in one assistant turn and preserve audit", async () => {
  const state = createHostState();
  const actor = newControlAgentNode("operator", 0, 0);
  actor.sessionId = "operator-session";
  actor.trustTier = "autonomous";
  actor.canvasPolicy = { limits: { maxStartsPerTurn: 1 } };
  const target = newNode("agent", 100, 0, "target");
  target.instruction = "run";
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

test("concurrent idempotent starts reserve one run and one quota slot", async () => {
  const state = createHostState();
  const actor = newControlAgentNode("operator", 0, 0);
  actor.sessionId = "operator-session";
  actor.trustTier = "autonomous";
  const target = newNode("agent", 120, 0, "target");
  target.instruction = "run";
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

function fixture() {
  const state = createHostState();
  const actor = newControlAgentNode("operator", 0, 0);
  actor.sessionId = "actor-session";
  actor.trustTier = "autonomous";
  const targetNode = newNode("agent", 280, 0, "target");
  targetNode.sessionId = "target-session";
  state.doc = { ...emptyDocument(), nodes: [actor, targetNode], edges: [] };
  const sent: RunStep[] = [];
  let persistCount = 0;
  const runtime: RuntimeAdapter = {
    ensure: async (node) => node.sessionId ?? `${node.id}-session`,
    send: async (step) => sent.push(structuredClone(step)),
    cancel: async () => {},
    capture: async (node, mode, seq = 1, output = "output") => ({ id: `${node.id}:${seq}`, kind: mode, sourceNodeId: node.id, sourceSessionId: node.sessionId, seq, title: node.title, text: output, capturedAt: Date.now() }),
    reference: async (node) => ({ id: node.id, kind: "text", sourceNodeId: node.id, title: node.title, text: node.text, capturedAt: Date.now() }),
  };
  const store: SchedulerStore = {
    document: () => state.doc,
    changed: async () => {},
    bound: async (id, sessionId) => { state.doc.nodes.find((node) => node.id === id)!.sessionId = sessionId; },
    submitted: async () => {},
  };
  const scheduler = new Scheduler(runtime, store, state.runs);
  const ctx = { logger: { warn: () => {} } } as never;
  const watches = new WatchService({ state, scheduler, runtime, ctx, publish: () => {}, persist: async () => { persistCount += 1; } });
  const policy = resolveEffectivePolicy(actor, state.doc.settings.agentControl);
  return { state, actor, targetNode, scheduler, watches, policy, sent, runtime, persistCount: () => persistCount };
}

function run(id: string, nodeId: string, state: FlowspaceRun["state"] = "waiting"): FlowspaceRun {
  return {
    id,
    title: id,
    origin: "canvas",
    state,
    stateSeq: 0,
    createdAt: Date.now(),
    scope: null,
    roots: [nodeId],
    participants: [nodeId],
    graph: { nodes: [], edges: [] },
    steps: [],
    tokens: [],
    notes: [],
  };
}

test("terminal watch uses level matching and does not park an already finished target", async () => {
  const f = fixture();
  f.state.runs.push(run("target-run", f.targetNode.id, "completed"));
  const result = await f.watches.register({ runIds: ["target-run"], idempotencyKey: "done" }, f.actor, f.policy, new Set(f.state.doc.nodes.map((node) => node.id)));
  assert.equal((result as { alreadyMatched?: boolean }).alreadyMatched, true);
  assert.equal(f.state.runs.find((item) => item.watchOnly)?.steps.some((step) => step.state === "awaiting"), false);
});

test("edge watch ignores current pending work and wakes once when a new pending key arrives", async () => {
  const f = fixture();
  const target = run("target-run", f.targetNode.id);
  target.steps.push({ id: "human-1", nodeId: f.targetNode.id, requestId: "r1", state: "awaiting", iteration: 1, task: "", sources: [], createdAt: Date.now(), human: { question: "?", options: [] } });
  target.stateSeq = 1;
  f.state.runs.push(target);
  const first = await f.watches.register({ runIds: [target.id], edgeEvents: ["human_waiting"] }, f.actor, f.policy, new Set(f.state.doc.nodes.map((node) => node.id)));
  assert.equal((first as { alreadyMatched?: boolean }).alreadyMatched, undefined);
  const watchId = (first as { watchId: string }).watchId;
  target.steps.push({ id: "human-2", nodeId: f.targetNode.id, requestId: "r2", state: "awaiting", iteration: 1, task: "", sources: [], createdAt: Date.now(), output: "<unsafe>", human: { question: "?", options: [] } });
  target.stateSeq = 2;
  f.watches.onRunsChanged();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(f.state.watches.find((watch) => watch.id === watchId)?.state, "triggered");
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].requestId, /^watch:/);
});

test("failed native delivery keeps the pending wakeup durable for retry", async () => {
  const f = fixture();
  f.runtime.send = async () => { throw new Error("native send failed"); };
  const target = run("target-run", f.targetNode.id);
  f.state.runs.push(target);
  const registered = await f.watches.register({ runIds: [target.id], edgeEvents: ["human_waiting"] }, f.actor, f.policy, new Set(f.state.doc.nodes.map((node) => node.id)));
  const holder = f.state.runs.find((item) => item.watchOnly)!;
  target.steps.push({ id: "human", nodeId: f.targetNode.id, requestId: "human", state: "awaiting", iteration: 1, task: "", sources: [], createdAt: Date.now(), human: { question: "?", options: [] } });
  target.stateSeq = 1;
  f.watches.onRunsChanged();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const watch = f.state.watches.find((item) => item.id === (registered as { watchId: string }).watchId)!;
  const step = holder.steps[0];
  assert.equal(step.watching?.pendingWakeup?.watchId, watch.id);
  assert.equal(watch.deliveryAttempt, 1);
  assert.ok(f.persistCount() > 0);
});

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

const agentDelegationBoardContext = () => ({ tools: { register: () => () => undefined }, logger: { warn() {} } }) as never;

function humanFixture(delay = 0) {
  const state = createHostState();
  state.doc = emptyDocument();
  state.doc.settings.agentControl = { proposalDelaySec: delay };
  const actor = newControlAgentNode("operator", 0, 0);
  actor.sessionId = "operator-session";
  actor.trustTier = "autonomous";
  const human = newFlowNode("flowspace/human-choice", 320, 0);
  const run: FlowspaceRun = {
    id: "run-human",
    title: "human",
    origin: "canvas",
    state: "waiting",
    createdAt: 1,
    scope: null,
    roots: [human.id],
    participants: [human.id],
    graph: { nodes: [human], edges: [] },
    steps: [{
      id: "step-human", nodeId: human.id, requestId: "request", state: "awaiting", iteration: 1,
      task: "", sources: [], createdAt: 1,
      human: { question: "Choose", options: ["pass", "review"] },
    }],
    tokens: [],
    notes: [],
  };
  state.doc.nodes = [actor, human];
  state.runs.push(run);
  return { state, actor, human, run };
}

test("three-layer A1/A2 policies take the strictest target and allowed-node constraint", () => {
  const actor = newControlAgentNode("operator", 0, 0);
  actor.id = "operator";
  actor.trustTier = "autonomous";
  assert.equal(resolveHumanStepPolicy(actor, { defaultHumanPolicy: "allow" }, { mode: "confirm" }), "confirm");
  assert.equal(resolveHumanStepPolicy(actor, {}, { mode: "allow", allowedNodeIds: ["other"] }), "human-only");
  assert.equal(resolveReleaseTokenPolicy(actor, {}, { mode: "confirm" }, true), "confirm");
  assert.equal(resolveReleaseTokenPolicy(actor, {}, { mode: "allow", allowedNodeIds: ["other"] }, true), "human-only");
});

test("allow canvas_answer writes a proposal when delay is nonzero and submits immediately at zero", async () => {
  const delayed = humanFixture(10);
  const delayedService = new OperatorService({ state: delayed.state, ctx: agentDelegationBoardContext(), scheduler: {} as never, triggers: {} as never, publish: () => {} });
  const proposed = await delayedService.answer({ runId: delayed.run.id, stepId: "step-human", option: "pass", values: {}, rationale: "safe" }, delayed.actor.sessionId!);
  assert.equal((proposed as { state: string }).state, "proposed");
  assert.equal(delayed.run.steps[0].human?.proposal?.option, "pass");
  delayedService.dispose();

  const immediate = humanFixture(0);
  const runtime: RuntimeAdapter = {
    ensure: async node => node.sessionId ?? `${node.id}-session`, send: async () => {}, cancel: async () => {},
    capture: async node => ({ id: node.id, kind: "text", sourceNodeId: node.id, title: node.title, text: "", capturedAt: Date.now() }),
    reference: async node => ({ id: node.id, kind: "text", sourceNodeId: node.id, title: node.title, text: "", capturedAt: Date.now() }),
  };
  const store: SchedulerStore = { document: () => immediate.state.doc, changed: async () => {}, bound: async () => {}, submitted: async () => {} };
  const scheduler = new Scheduler(runtime, store, immediate.state.runs);
  const service = new OperatorService({ state: immediate.state, ctx: agentDelegationBoardContext(), scheduler, triggers: {} as never, publish: () => {} });
  const submitted = await service.answer({ runId: immediate.run.id, stepId: "step-human", option: "pass", rationale: "safe" }, immediate.actor.sessionId!);
  assert.equal((submitted as { state: string }).state, "submitted");
  service.dispose();
});

test("holdHuman changes leases and clears proposal submitAt inside a scheduler transaction", async () => {
  const fixture = humanFixture(10);
  fixture.run.steps[0].human!.proposal = {
    actorNodeId: fixture.actor.id, actorSessionId: fixture.actor.sessionId!, option: "pass", rationale: "safe", proposedAt: 1, submitAt: 2,
  };
  let transactions = 0;
  let persists = 0;
  const scheduler = {
    transact: async <T>(task: () => Promise<T>) => { transactions += 1; return task(); },
  } as never;
  const service = new OperatorService({ state: fixture.state, ctx: agentDelegationBoardContext(), scheduler, triggers: {} as never, publish: () => {}, persist: async () => { persists += 1; } });
  await service.holdHuman(fixture.run.id, "step-human", true);
  assert.equal(transactions, 1);
  assert.equal(fixture.run.steps[0].human!.proposal?.submitAt, undefined);
  assert.ok(fixture.state.humanHolds.has(`${fixture.run.id}:step-human`));
  await service.holdHuman(fixture.run.id, "step-human", false);
  assert.equal(transactions, 2);
  assert.equal(fixture.state.humanHolds.has(`${fixture.run.id}:step-human`), false);
  assert.equal(persists, 2);
  service.dispose();
});

test("scheduleProposal revalidates with humanAnswerPrecheck before submitting", async () => {
  const mkScheduler = (fixture: ReturnType<typeof humanFixture>) => {
    const runtime: RuntimeAdapter = {
      ensure: async node => node.sessionId ?? `${node.id}-session`, send: async () => {}, cancel: async () => {},
      capture: async node => ({ id: node.id, kind: "text", sourceNodeId: node.id, title: node.title, text: "", capturedAt: Date.now() }),
      reference: async node => ({ id: node.id, kind: "text", sourceNodeId: node.id, title: node.title, text: "", capturedAt: Date.now() }),
    };
    const store: SchedulerStore = { document: () => fixture.state.doc, changed: async () => {}, bound: async () => {}, submitted: async () => {} };
    return new Scheduler(runtime, store, fixture.state.runs);
  };

  const invalid = humanFixture(0.02);
  const schedulerInvalid = mkScheduler(invalid);
  const serviceInvalid = new OperatorService({ state: invalid.state, ctx: agentDelegationBoardContext(), scheduler: schedulerInvalid, triggers: {} as never, publish: () => {} });
  await serviceInvalid.answer({ runId: invalid.run.id, stepId: "step-human", option: "pass", rationale: "safe" }, invalid.actor.sessionId!);
  invalid.run.steps[0].human!.options = ["review"];
  await delay(80);
  assert.equal(invalid.run.steps[0].state, "awaiting");
  assert.equal(invalid.run.steps[0].human?.proposal?.option, "pass");
  assert.equal(invalid.run.steps[0].human?.proposal?.submitAt, undefined);
  serviceInvalid.dispose();

  const valid = humanFixture(0.02);
  const schedulerValid = mkScheduler(valid);
  const serviceValid = new OperatorService({ state: valid.state, ctx: agentDelegationBoardContext(), scheduler: schedulerValid, triggers: {} as never, publish: () => {} });
  await serviceValid.answer({ runId: valid.run.id, stepId: "step-human", option: "pass", rationale: "safe" }, valid.actor.sessionId!);
  for (let i = 0; i < 20 && valid.run.steps[0].state === "awaiting"; i += 1) await delay(20);
  assert.equal(valid.run.steps[0].state, "completed");
  assert.equal(valid.run.steps[0].human?.proposal, undefined);
  serviceValid.dispose();
});

const noopCtx = { logger: { warn() {} }, tools: { register: () => () => {} } } as never;

test("canvas_inspect does not taint unrelated views and wraps tainted watch payloads", async () => {
  const state = createHostState();
  const actor = newControlAgentNode("operator", 0, 0);
  actor.sessionId = "op-session";
  const worker = newNode("agent", 300, 0, "Worker");
  const variable = newFlowNode("flowspace/variable", 600, 0);
  state.doc = { ...emptyDocument(), nodes: [actor, worker, variable] };
  const targetRun: FlowspaceRun = {
    id: "run-tainted", title: "Tainted", origin: "canvas", state: "error", createdAt: 1,
    scope: null, roots: [worker.id], participants: [worker.id],
    graph: { nodes: [worker], edges: [] },
    steps: [{
      id: "step-1", nodeId: worker.id, requestId: "req-1", state: "error", iteration: 1,
      task: "", sources: [], createdAt: 1, error: "tainted failure", taint: "untrusted",
    }],
    tokens: [], notes: [],
  };
  state.runs.push(targetRun);
  state.watches.push({
    id: "watch-1", watcherRunId: "run-op", watcherStepId: "step-op", watcherNodeId: actor.id, watcherSessionId: actor.sessionId,
    targetRunIds: [targetRun.id], mode: "any", terminalEvents: ["completed", "error"], edgeEvents: [],
    cursors: {}, state: "triggered", createdAt: 1, deadlineAt: 1000, deliveryAttempt: 0,
    triggerPayload: JSON.stringify({ reason: "done", snapshot: [{ id: targetRun.id, steps: [{ id: "step-1", error: "tainted failure", taint: "untrusted" }] }] }),
  });
  const tainted: string[] = [];
  const service = new OperatorService({
    ctx: noopCtx, state, scheduler: {} as never,
    triggers: { list: () => [], inbox: () => [] } as never,
    markSessionTainted: async (sessionId) => { tainted.push(sessionId); },
    publish() {},
  });

  await service.inspect({ view: "variables" }, actor.sessionId);
  assert.deepEqual(tainted, [], "inspecting variables must not taint from an unrelated run error");

  const watchesView = await service.inspect({ view: "watches" }, actor.sessionId) as { watches: Array<{ triggerPayload?: string }> };
  assert.deepEqual(tainted, ["op-session"]);
  assert.match(watchesView.watches[0].triggerPayload ?? "", /<untrusted-external-data/);
});

test("WatchService alreadyMatched wraps tainted snapshot and taints watcher session", async () => {
  const state = createHostState();
  const actor = newControlAgentNode("operator", 0, 0);
  actor.sessionId = "op-session";
  const worker = newNode("agent", 300, 0, "Worker");
  state.doc = { ...emptyDocument(), nodes: [actor, worker] };
  const targetRun: FlowspaceRun = {
    id: "run-done", title: "Done", origin: "canvas", state: "completed", createdAt: 1,
    scope: null, roots: [worker.id], participants: [worker.id],
    graph: { nodes: [worker], edges: [] },
    steps: [{
      id: "step-1", nodeId: worker.id, requestId: "req-1", state: "completed", iteration: 1,
      task: "", sources: [], createdAt: 1, output: "untrusted payload", taint: "untrusted",
    }],
    tokens: [], notes: [],
  };
  const holderRun: FlowspaceRun = {
    id: "run-holder", title: "Holder", origin: "canvas", state: "running", createdAt: 1,
    scope: null, roots: [actor.id], participants: [actor.id],
    graph: { nodes: [actor], edges: [] },
    steps: [{
      id: "step-holder", nodeId: actor.id, sessionId: actor.sessionId, requestId: "req-h", state: "running",
      iteration: 1, task: "", sources: [], createdAt: 1,
    }],
    tokens: [], notes: [],
  };
  state.runs.push(targetRun, holderRun);
  const tainted: Array<[string, string]> = [];
  const watchService = new WatchService({
    ctx: noopCtx, state,
    scheduler: {
      sessionStep: () => ({ run: holderRun, step: holderRun.steps[0] }),
      transact: async <T>(fn: () => Promise<T>) => fn(),
    } as never,
    runtime: {} as never,
    markSessionTainted: async (sessionId, reason) => { tainted.push([sessionId, reason]); },
    publish() {},
  });
  const policy = resolveEffectivePolicy(actor, state.doc.settings.agentControl);
  const visible = new Set(state.doc.nodes.map((node) => node.id));
  const res = await watchService.register({ runIds: [targetRun.id], mode: "any" }, actor, policy, visible) as {
    alreadyMatched: boolean;
    snapshot: Array<{ taint?: string; steps: Array<{ output?: string }> }>;
  };
  assert.equal(res.alreadyMatched, true);
  assert.deepEqual(tainted, [["op-session", "watch-snapshot"]]);
  assert.equal(holderRun.steps[0].taint, "untrusted");
  assert.equal(res.snapshot[0].taint, "untrusted");
  assert.match(res.snapshot[0].steps[0].output ?? "", /<untrusted-external-data/);
});
