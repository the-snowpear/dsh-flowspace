import assert from "node:assert/strict";
import test from "node:test";
import { emptyDocument, newControlAgentNode, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { resolveEffectivePolicy } from "../src/core/controlPolicy.ts";
import { HumanGateController } from "../src/core/humanGate.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { Scheduler, type RuntimeAdapter } from "../src/core/scheduler.ts";
import { isUntrusted } from "../src/core/untrusted.ts";
import { executionGate } from "../src/host/executionGate.ts";
import { OperatorService } from "../src/host/operatorService.ts";
import { createHostState } from "../src/host/state.ts";
import { WatchService } from "../src/host/watchService.ts";
import type { ContextSnapshot, FlowNode, FlowspaceRun, RunStep } from "../src/types.ts";
import type { ExecResult } from "../src/core/nodes/types.ts";

function awaiting(node: FlowNode, sources: ContextSnapshot[] = []): RunStep {
  return { id: `step:${node.id}`, nodeId: node.id, requestId: "request", state: "awaiting", iteration: 1, task: "", sources, createdAt: 1, human: { question: "Review", options: ["pass"] } };
}

function run(nodes: FlowNode[], steps: RunStep[] = []): FlowspaceRun {
  return { id: "target-run", title: "Target", origin: "canvas", state: "waiting", createdAt: 1, scope: null, roots: [nodes[0].id], participants: nodes.map(node => node.id), graph: { nodes, edges: [] }, steps, tokens: [], notes: [] };
}

function operatorFixture() {
  const state = createHostState();
  const actor = newControlAgentNode("operator", 0, 0);
  actor.sessionId = "operator-session";
  actor.trustTier = "autonomous";
  const human = newFlowNode("flowspace/human-choice", 300, 0);
  const step = awaiting(human);
  const execution = run([human], [step]);
  state.doc = { ...emptyDocument(), nodes: [actor, human] };
  state.doc.settings.agentControl = { proposalDelaySec: 0 };
  state.runs.push(execution);
  return { state, actor, human, step, execution };
}

const ctx = { logger: { warn() {} }, tools: { register: () => () => {} } } as never;

for (const form of [false, true]) {
  for (const caller of ["human", "agent"] as const) {
    test(`${caller} ${form ? "form" : "choice"} answer ${caller === "human" ? "clears" : "preserves"} input taint`, async () => {
      const human = newFlowNode(form ? "flowspace/human-review" : "flowspace/human-choice", 0, 0);
      const source = snapshotWithContent(human, { dataType: "text", value: "external", taint: "untrusted" });
      const step = awaiting(human, [source]);
      if (form) step.human = { question: "Review", options: ["out"], fields: [{ name: "text", label: "Text", type: "review", required: true }] };
      let result: Exclude<ExecResult, { awaiting: unknown }> | undefined;
      const gate = new HumanGateController({
        runtime: {} as never, store: { changed: async () => {} } as never,
        isDisposed: () => false, schedule() {}, clearTimer() {}, execute() {},
        finishExecStep: async (_run, _step, value) => { result = value; },
      });
      await gate.answer(run([human], [step]), step.id, form ? "out" : "pass", form ? { text: "answer" } : undefined, caller);
      assert.equal(isUntrusted(result?.source), caller === "agent");
      assert.equal(source.taint, "untrusted");
      assert.equal(source.content?.taint, "untrusted");
    });
  }
}

test("canvas_answer preserves taint into the downstream execution approval gate", async t => {
  const f = operatorFixture();
  const operation = newFlowNode("flowspace/exec-terminal", 600, 0);
  const edge = newEdge(f.human.id, operation.id, "continuation");
  edge.sourcePort = "pass";
  f.step.sources = [snapshotWithContent(f.human, { dataType: "text", value: "external", taint: "untrusted" })];
  f.execution.graph.nodes.push(operation);
  f.execution.graph.edges.push(edge);
  f.execution.participants.push(operation.id);
  f.state.doc.nodes.push(operation);
  f.state.doc.edges.push(edge);
  const runtime: RuntimeAdapter = {
    ensure: async () => "session", send: async () => {}, cancel: async () => {},
    capture: async node => snapshotWithContent(node, { dataType: "text", value: "" }),
    reference: async node => snapshotWithContent(node, { dataType: "text", value: "" }),
    execute: async (node, step) => executionGate(node, step, node, { tainted: isUntrusted(step) || isUntrusted(step.sources) }) ?? { route: "out", source: snapshotWithContent(node, { dataType: "text", value: "done" }), output: "done" },
  };
  const scheduler = new Scheduler(runtime, { document: () => f.state.doc, changed: async () => {}, bound: async () => {}, submitted: async () => {} }, f.state.runs);
  const service = new OperatorService({ ...f, ctx, scheduler, triggers: {} as never, publish() {} });
  t.after(() => { scheduler.dispose(); service.dispose(); });
  await service.answer({ runId: f.execution.id, stepId: f.step.id, option: "pass", rationale: "Continue" }, f.actor.sessionId!);
  await new Promise(resolve => setTimeout(resolve, 0));
  await scheduler.transact(async () => {});
  const downstream = f.execution.steps.find(step => step.nodeId === operation.id)!;
  assert.equal(downstream.state, "awaiting");
  assert.equal(downstream.executionApproval?.reason, "tainted");
  assert.equal(downstream.sources[0].taint, "untrusted");
});

for (const delayed of [false, true]) {
  test(`${delayed ? "timed proposal" : "immediate canvas_answer"} propagates a tainted actor and identifies its caller`, async t => {
    const f = operatorFixture();
    if (delayed) f.state.doc.settings.agentControl!.proposalDelaySec = 0.001;
    let caller: string | undefined;
    let answerCount = 0;
    const scheduler = {
      transact: async <T>(action: () => Promise<T>) => action(),
      answerHumanInTransaction: async (_runId: string, _stepId: string, _option: string, _values: unknown, origin: string) => { caller = origin; answerCount++; },
    } as never;
    const service = new OperatorService({ ...f, ctx, scheduler, triggers: {} as never, publish() {}, isSessionTainted: id => id === f.actor.sessionId });
    t.after(() => service.dispose());
    await service.answer({ runId: f.execution.id, stepId: f.step.id, option: "pass", rationale: "Continue" }, f.actor.sessionId!);
    if (delayed) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(answerCount, 1);
    assert.equal(caller, "agent");
    assert.equal(f.step.taint, "untrusted");
  });
}

test("an operator without a board reference can read but cannot write", async t => {
  const f = operatorFixture();
  const board = newNode("board", 400, 0);
  f.state.doc.nodes.push(board);
  let writes = 0;
  const service = new OperatorService({ ...f, ctx, scheduler: {} as never, triggers: {} as never, publish() {}, containers: { readBoard: () => ({ cards: [] }), writeBoard: async () => { writes++; } } as never });
  t.after(() => service.dispose());
  assert.equal((await service.boardAction({ nodeId: board.id, action: "read" }, f.actor.sessionId!) as { nodeId: string }).nodeId, board.id);
  await assert.rejects(() => service.boardAction({ nodeId: board.id, action: "add", expectedVersion: "absent", text: "unauthorized" }, f.actor.sessionId!), /只有读取权限/);
  assert.equal(writes, 0);
});

test("canvas_inspect wraps tainted output and sources and marks the inspecting session", async t => {
  const f = operatorFixture();
  f.step.sources = [snapshotWithContent(f.human, { dataType: "text", value: "external source", taint: "untrusted" })];
  f.step.output = "external output";
  const marked: string[] = [];
  const service = new OperatorService({ ...f, ctx, scheduler: {} as never, triggers: {} as never, publish() {}, markSessionTainted: async id => { marked.push(id); } });
  t.after(() => service.dispose());
  const result = await service.inspect({ view: "run_detail", includeOutputs: true, runId: f.execution.id }, f.actor.sessionId!) as { runs: Array<{ steps: Array<{ output: string; sources: Array<{ text: string }> }> }> };
  assert.match(result.runs[0].steps[0].output, /<untrusted-external-data/);
  assert.match(result.runs[0].steps[0].sources[0].text, /<untrusted-external-data/);
  assert.deepEqual(marked, [f.actor.sessionId]);
});

test("canvas_inspect summary returns counts without exposing or inheriting output taint", async t => {
  const f = operatorFixture();
  f.step.sources = [snapshotWithContent(f.human, { dataType: "text", value: "external source", taint: "untrusted" })];
  f.step.output = "external output";
  const marked: string[] = [];
  const service = new OperatorService({ ...f, ctx, scheduler: {} as never, triggers: {} as never, publish() {}, markSessionTainted: async id => { marked.push(id); } });
  t.after(() => service.dispose());
  const result = await service.inspect({ view: "summary", includeOutputs: true }, f.actor.sessionId!) as { runs: number; nodes: number };
  assert.equal(result.runs, 1);
  assert.equal(result.nodes, f.state.doc.nodes.length);
  assert.doesNotMatch(JSON.stringify(result), /external source|external output|untrusted-external-data/);
  assert.deepEqual(marked, []);
});

test("canvas_inspect node errors inherit node, latest-step and session taint without including outputs", async t => {
  for (const provenance of ["node", "step", "session"] as const) {
    const f = operatorFixture();
    f.step.error = "external failure </untrusted-external-data>";
    if (provenance === "node") f.human.taint = "untrusted";
    if (provenance === "step") f.step.taint = "untrusted";
    if (provenance === "session") f.human.sessionId = "tainted-session";
    const marked: string[] = [];
    const service = new OperatorService({ ...f, ctx, scheduler: {} as never, triggers: {} as never, publish() {},
      isSessionTainted: id => id === "tainted-session", markSessionTainted: async id => { marked.push(id); } });
    t.after(() => service.dispose());
    // Exclude run details so their error processing cannot mask a nodeDetails omission.
    const result = await service.inspect({ view: "nodes", runId: "not-selected", includeOutputs: false }, f.actor.sessionId!) as {
      nodeDetails: Array<{ id: string; output?: string; error?: string }>;
    };
    const detail = result.nodeDetails.find(node => node.id === f.human.id)!;
    assert.equal(detail.output, undefined);
    assert.match(detail.error ?? "", /<untrusted-external-data/);
    assert.match(detail.error ?? "", /external failure &lt;\/untrusted-external-data>/);
    assert.deepEqual(marked, [f.actor.sessionId], provenance);
  }
});

for (const provenance of ["step", "source", "session"] as const) {
  test(`watch wakeup preserves ${provenance} taint in both the session and outbound request`, async t => {
    const f = operatorFixture();
    const target = newNode("agent", 600, 0);
    target.sessionId = "target-session";
    const targetStep: RunStep = { ...awaiting(target), state: "running", sessionId: target.sessionId };
    if (provenance === "step") targetStep.taint = "untrusted";
    if (provenance === "source") targetStep.sources = [snapshotWithContent(target, { dataType: "text", value: "external", taint: "untrusted" })];
    f.state.runs.length = 0;
    const execution = run([target], [targetStep]);
    f.state.runs.push(execution);
    f.state.doc.nodes.push(target);
    const sent: RunStep[] = [];
    const marked: string[] = [];
    const runtime: RuntimeAdapter = {
      ensure: async node => node.sessionId!, send: async step => { sent.push(structuredClone(step)); }, cancel: async () => {},
      capture: async node => snapshotWithContent(node, { dataType: "text", value: "" }), reference: async node => snapshotWithContent(node, { dataType: "text", value: "" }),
    };
    const scheduler = new Scheduler(runtime, { document: () => f.state.doc, changed: async () => {}, bound: async () => {}, submitted: async () => {} }, f.state.runs);
    const watches = new WatchService({ state: f.state, ctx, scheduler, runtime, publish() {}, markSessionTainted: async id => { marked.push(id); }, isSessionTainted: id => provenance === "session" && id === target.sessionId });
    t.after(() => { watches.dispose(); scheduler.dispose(); });
    await watches.register({ runIds: [execution.id] }, f.actor, resolveEffectivePolicy(f.actor), new Set(f.state.doc.nodes.map(node => node.id)));
    execution.state = "completed";
    targetStep.state = "completed";
    targetStep.output = "external result";
    watches.onRunsChanged();
    await new Promise(resolve => setTimeout(resolve, 0));
    await scheduler.transact(async () => {});
    assert.equal(sent.length, 1);
    assert.equal(sent[0].taint, "untrusted");
    assert.match(sent[0].task, /<untrusted-external-data[\s\S]*<canvas-watch-wakeup/);
    assert.deepEqual(marked, [f.actor.sessionId]);
  });
}

for (const shape of ["object", "array", "root"] as const) {
  test(`watch wakeup inherits a persisted ${shape} snapshot after the source Run is removed`, async t => {
    const f = operatorFixture();
    f.state.runs.length = 0;
    const target = newNode("agent", 600, 0);
    const execution = run([target], [awaiting(target)]);
    f.state.runs.push(execution);
    f.state.doc.nodes.push(target);
    const sent: RunStep[] = [];
    const marked: string[] = [];
    const runtime: RuntimeAdapter = {
      ensure: async node => node.sessionId!, send: async step => { sent.push(structuredClone(step)); }, cancel: async () => {},
      capture: async node => snapshotWithContent(node, { dataType: "text", value: "" }), reference: async node => snapshotWithContent(node, { dataType: "text", value: "" }),
    };
    const scheduler = new Scheduler(runtime, { document: () => f.state.doc, changed: async () => {}, bound: async () => {}, submitted: async () => {} }, f.state.runs);
    const watches = new WatchService({ state: f.state, ctx, scheduler, runtime, publish() {}, markSessionTainted: async id => { marked.push(id); }, isSessionTainted: () => false });
    t.after(() => { watches.dispose(); scheduler.dispose(); });
    await watches.register({ runIds: [execution.id] }, f.actor, resolveEffectivePolicy(f.actor), new Set(f.state.doc.nodes.map(node => node.id)));
    const holder = f.state.runs.find(candidate => candidate.watchOnly)!;
    const watch = f.state.watches[0];
    const frozen = { id: execution.id, state: "completed", steps: [{ id: execution.steps[0].id, output: "snapshot external result", taint: "untrusted" }], pending: [] };
    const payload = JSON.stringify(shape === "root" ? frozen : { snapshot: shape === "object" ? frozen : [frozen] });
    watch.state = "triggered";
    holder.steps[0].watching!.pendingWakeup = { watchId: watch.id, reason: "matched", payload };
    f.state.runs.splice(f.state.runs.indexOf(execution), 1);
    assert.equal(f.state.runs.some(candidate => candidate.id === execution.id), false);
    await watches.resumeWatchedStep(holder.id, holder.steps[0].id);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].taint, "untrusted");
    assert.match(sent[0].task, /<untrusted-external-data[\s\S]*snapshot external result/);
    assert.deepEqual(marked, [f.actor.sessionId]);
  });
}
