import assert from "node:assert/strict";
import test from "node:test";
import { emptyDocument, newControlAgentNode, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { collectCompletedUpstreamSources } from "../src/core/graphAdvance.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { Scheduler, type RuntimeAdapter, type SchedulerStore } from "../src/core/scheduler.ts";
import { OperatorService } from "../src/host/operatorService.ts";
import { createHostState } from "../src/host/state.ts";
import { triggerFixture } from "./trigger-fixture.ts";
import type { FlowEdge, FlowspaceRun, RunStep } from "../src/types.ts";

function fixture(count = 3) {
  const doc = emptyDocument();
  doc.nodes = Array.from({ length: count }, (_, i) => ({
    ...newNode("agent", i * 400, 0, String(i)), task: "task " + i, draft: "task " + i,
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

function runOf(nodes: ReturnType<typeof newNode>[], edges: FlowEdge[]): FlowspaceRun {
  return { id: "history", title: "history", origin: "canvas", state: "completed", createdAt: 1,
    scope: null, roots: [], participants: nodes.map((node) => node.id), graph: { nodes, edges },
    steps: [], tokens: [], notes: [] };
}

function operatorFor(f: ReturnType<typeof fixture>, nodeIds = f.doc.nodes.map((node) => node.id), maxLoopExtensions = 1) {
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

async function parkedCycle(f: ReturnType<typeof fixture>) {
  f.edge(0, 1);
  f.edge(1, 2, { maxRounds: 1 });
  f.edge(2, 1, { maxRounds: 1 });
  await f.scheduler.start({ kind: "single", nodeIds: [f.doc.nodes[0].id] });
  for (let i = 0; i < 3; i++) await f.finish(i);
  return f.scheduler.runs[0];
}

test("baseline A: event target and its continuation descendants join the running graph", async () => {
  const f = fixture();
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

test("baseline B: releasing a capped token extends every edge of the SCC", async () => {
  const f = fixture();
  const run = await parkedCycle(f);
  const token = run.tokens.find((entry) => entry.loopCapReached)!;
  await f.scheduler.release(run.id, token.id, true);
  assert.deepEqual(run.graph.edges.slice(1).map((edge) => edge.maxRounds), [2, 2]);
  assert.equal(f.sent[3].nodeId, f.doc.nodes[1].id);
  await f.finish(3);
  await f.finish(4);
  assert.equal(run.state, "waiting");
  assert.ok(run.tokens.some((entry) => entry.loopCapReached && !entry.consumed));
});

test("baseline B: operator release and extend_loop share their loop quota", async () => {
  const f = fixture();
  const { actor, service } = operatorFor(f);
  const run = await parkedCycle(f);
  await service.control({ runId: run.id, action: "extend_loop", nodeId: f.doc.nodes[1].id }, actor.sessionId!);
  await f.finish(3);
  await f.finish(4);
  const token = run.tokens.find((entry) => entry.loopCapReached && !entry.consumed)!;
  await assert.rejects(() => service.release({ runId: run.id, tokenId: token.id, accept: true, rationale: "再运行一次" }, actor.sessionId!), /循环扩展配额/);
  assert.equal(token.loopCapReached, true);
  service.dispose();
});

test("baseline B: operator release validates hidden members of the entire SCC", async () => {
  const f = fixture();
  const { actor, service } = operatorFor(f, f.doc.nodes.slice(0, 2).map((node) => node.id));
  const run = await parkedCycle(f);
  const hidden = f.doc.nodes[2];
  run.participants = run.participants.filter((id) => id !== hidden.id);
  run.steps = run.steps.filter((step) => step.nodeId !== hidden.id);
  const token = run.tokens.find((entry) => entry.loopCapReached && !entry.consumed)!;
  // The visible feedback endpoints are insufficient to authorize another SCC member.
  const extra = newEdge(f.doc.nodes[1].id, f.doc.nodes[0].id, "continuation");
  run.graph.edges.push(extra);
  token.edgeId = extra.id;
  await assert.rejects(() => service.release({ runId: run.id, tokenId: token.id, accept: true, rationale: "再运行一次" }, actor.sessionId!), /目标循环超出/);
  service.dispose();
});

test("baseline E: bypassed agents still forward to writable containers", async () => {
  const f = fixture(2);
  f.doc.nodes[1].participation = "bypassed";
  f.doc.nodes.push(newNode("note", 800, 0, "result"));
  f.edge(0, 1);
  f.edge(1, 2);
  await f.scheduler.start({ kind: "single", nodeIds: [f.doc.nodes[0].id] });
  await f.finish(0, "forwarded result");
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.delivered, ["forwarded result"]);
  assert.equal(f.scheduler.runs[0].state, "completed");
});

test("baseline F: status events do not invoke bypassed agents", async () => {
  const f = fixture();
  f.doc.nodes[1].participation = "bypassed";
  f.edge(0, 1, { kind: "event", event: { mode: "end", kinds: ["done"] } });
  f.edge(1, 2);
  await f.scheduler.start({ kind: "single", nodeIds: [f.doc.nodes[0].id] });
  await f.finish(0);
  assert.equal(f.sent.length, 1);
  assert.equal(f.scheduler.runs[0].tokens.length, 0);
  assert.equal(f.scheduler.runs[0].state, "completed");
});

test("baseline G: from-node consumes the latest completed structured flow output", async () => {
  const f = fixture(1);
  const source = newFlowNode("flowspace/parse", 0, 0);
  f.doc.nodes.unshift(source);
  f.edge(0, 1);
  const prior = runOf(f.doc.nodes, f.doc.edges);
  prior.steps.push({ id: "old", requestId: "old", nodeId: source.id, state: "completed", iteration: 1,
    task: "", sources: [], createdAt: 1, endedAt: 2, route: "out", outputContent: { dataType: "record", value: { version: 1 } } },
    { id: "latest", requestId: "latest", nodeId: source.id, state: "completed", iteration: 2,
    task: "", sources: [], createdAt: 3, endedAt: 4, route: "out", outputContent: { dataType: "record", value: { version: 2 } } });
  f.scheduler.runs.push(prior);
  await f.scheduler.start({ kind: "from-node", nodeIds: [f.doc.nodes[1].id] });
  assert.deepEqual(f.sent[0].sources[0].content, { dataType: "record", value: { version: 2 } });
});

test("baseline G: completed flow branches are respected and missing flow output permits upstream capture", async () => {
  const f = fixture(2);
  f.doc.nodes[0].sessionId = "upstream";
  const gate = newFlowNode("flowspace/condition", 400, 0);
  f.doc.nodes.splice(1, 0, gate);
  f.edge(0, 1, { mode: "session" });
  f.edge(1, 2, { mode: "fork", sourcePort: "yes" });
  const run = runOf(f.doc.nodes, f.doc.edges);
  run.steps.push({ id: "branch", requestId: "branch", nodeId: gate.id, state: "completed", iteration: 1,
    task: "", sources: [], createdAt: 1, endedAt: 2, route: "no", output: "not selected" });
  assert.deepEqual(await collectCompletedUpstreamSources(f.runtime, run, f.doc.nodes[2].id), []);
  run.graph.edges.push({ ...newEdge(gate.id, f.doc.nodes[2].id, "continuation"), sourcePort: "no" });
  const selected = await collectCompletedUpstreamSources(f.runtime, run, f.doc.nodes[2].id);
  assert.deepEqual(selected.map((source) => source.text), ["not selected"]);
  run.graph.edges.pop();
  run.steps = [];
  const sources = await collectCompletedUpstreamSources(f.runtime, run, f.doc.nodes[2].id);
  assert.equal(sources.length, 1);
  assert.equal(sources[0].sourceSessionId, "upstream");
  assert.equal(sources[0].kind, "session");
});

test("baseline H: scheduler treats exec references as tools without injecting empty notes", async () => {
  const f = fixture(1);
  f.doc.nodes.push(newFlowNode("flowspace/exec-terminal", 400, 0));
  f.edge(1, 0, { kind: "reference" });
  let references = 0;
  f.runtime.reference = async (node) => { references++; return snapshotWithContent(node, { dataType: "text", value: "" }); };
  await f.scheduler.start({ kind: "single", nodeIds: [f.doc.nodes[0].id] });
  assert.equal(references, 0);
  assert.equal(f.sent[0].sources.length, 0);
});

test("baseline variableChanged: only unified triggers create runs; the global switch does not gate in-run events", async t => {
  const f = fixture(1);
  f.doc.nodes.unshift(newFlowNode("flowspace/variable", 0, 0));
  f.edge(0, 1, { kind: "event", event: { mode: "change", kinds: ["container"] } });
  const trigger = newFlowNode("flowspace/trigger", 800, 0);
  trigger.config = { mode: "variable", sourceNodeId: f.doc.nodes[0].id }; trigger.trigger = { enabled: true };
  f.doc.nodes.push(trigger); f.edge(2, 1);
  const unified = triggerFixture(f.doc); t.after(() => unified.runtime.dispose()); t.after(() => f.scheduler.dispose());
  unified.deps.runs = () => f.scheduler.runs;
  unified.deps.dispatch = (id, item) => f.scheduler.startTriggered(id, item.source, undefined, undefined, { runId: item.runId });
  await f.scheduler.variableChanged(f.doc.nodes[0].id, "disabled by default");
  assert.equal(f.scheduler.runs.length, 0);
  f.doc.settings.automaticTriggers = false;
  await f.scheduler.variableChanged(f.doc.nodes[0].id, "disabled");
  assert.equal(f.scheduler.runs.length, 0);
  f.doc.settings.automaticTriggers = true;
  await f.scheduler.variableChanged(f.doc.nodes[0].id, "enabled");
  assert.equal(f.scheduler.runs.length, 0);
  f.doc.settings.automaticTriggers = false;
  await unified.runtime.variableChanged(f.doc.nodes[0].id, snapshotWithContent(f.doc.nodes[0], { dataType: "text", value: "enabled" }), "write-1");
  assert.equal(f.scheduler.runs.length, 0); assert.equal(unified.runtime.inbox(trigger.id).length, 1);
  f.doc.settings.automaticTriggers = true;
  await unified.runtime.tick();
  assert.equal(f.scheduler.runs.length, 1);
  assert.equal(f.sent.length, 1);
  await f.finish(0);
  f.doc.settings.automaticTriggers = false;
  await f.scheduler.variableChanged(f.doc.nodes[0].id, "in-run", f.scheduler.runs[0].id);
  assert.equal(f.scheduler.runs.length, 1);
  assert.equal(f.sent.length, 2);
});

test("baseline B: concurrent release and extend_loop cannot spend the same quota slot", async () => {
  const f = fixture();
  const { actor, service } = operatorFor(f);
  const run = await parkedCycle(f);
  const token = run.tokens.find((entry) => entry.loopCapReached && !entry.consumed)!;
  const outcomes = await Promise.allSettled([
    service.release({ runId: run.id, tokenId: token.id, accept: true, rationale: "再运行一次" }, actor.sessionId!),
    service.control({ runId: run.id, action: "extend_loop", nodeId: f.doc.nodes[1].id }, actor.sessionId!),
  ]);
  assert.equal(outcomes.filter((result) => result.status === "fulfilled").length, 1);
  assert.deepEqual(run.graph.edges.slice(1).map((edge) => edge.maxRounds), [2, 2]);
  service.dispose();
});
