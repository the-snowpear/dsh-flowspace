import assert from "node:assert/strict";
import test from "node:test";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { emissionTargets } from "../src/core/emission.ts";
import { Scheduler, type RuntimeAdapter, type SchedulerStore } from "../src/core/scheduler.ts";
import type { ContextSnapshot, FlowEdge, FlowNode, RunStep } from "../src/types.ts";

function fixture(count = 4) {
  const doc = emptyDocument();
  doc.nodes = Array.from({ length: count }, (_, index) => ({
    ...newNode("agent", index * 400, 0, `Agent ${index}`), task: `task ${index}`, draft: `task ${index}`,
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
  test(`Step 1: Agent ${ending} routes its error and skips ordinary branches through a join`, async t => {
    const f = fixture();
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

test("Step 1: an Agent error without output preserves original structured input", async t => {
  const f = fixture(3);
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

test("Step 1: an unconnected Agent failure retains the legacy error and local rerun", async t => {
  const f = fixture(2);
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

test("Step 1: confirmed Agent error survives restart and explicit resume retains its original branch", async t => {
  const f = fixture(3);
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

test("Step 1: successful Agents never emit on error, including structured error targets", async t => {
  const f = fixture(2);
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

test("Step 1: Agent dispatch errors reach the connected handler with the original input", async t => {
  const f = fixture(2);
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
