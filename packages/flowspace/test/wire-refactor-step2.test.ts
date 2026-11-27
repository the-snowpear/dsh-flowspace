import assert from "node:assert/strict";
import test from "node:test";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { createFanoutPair } from "../src/core/fanout.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { Scheduler, type RuntimeAdapter, type SchedulerStore } from "../src/core/scheduler.ts";
import type { FlowEdge, RunStep } from "../src/types.ts";

function fixture(count = 3) {
  const doc = emptyDocument();
  doc.nodes = Array.from({ length: count }, (_, i) => ({
    ...newNode("agent", i * 400, 0, `Agent ${i}`), task: `task ${i}`, draft: `task ${i}`,
  }));
  const sent: RunStep[] = [], retries: RunStep[] = [];
  const runtime: RuntimeAdapter = {
    ensure: async node => node.sessionId ?? `session-${node.id}`,
    send: async step => { sent.push(structuredClone(step)); },
    retryCheck: async step => { retries.push(structuredClone(step)); },
    cancel: async () => {},
    capture: async (node, mode, seq, output = "") => ({ id: `${node.id}:${seq}`, kind: mode,
      sourceNodeId: node.id, sourceSessionId: node.sessionId, title: node.title, text: output, seq, capturedAt: 1 }),
    reference: async node => ({ id: node.id, kind: "text", sourceNodeId: node.id,
      title: node.title, text: node.text, capturedAt: 1 }),
  };
  const store: SchedulerStore = {
    document: () => doc, changed: async () => {}, submitted: async () => {},
    bound: async (id, sessionId) => { doc.nodes.find(node => node.id === id)!.sessionId = sessionId; },
  };
  const scheduler = new Scheduler(runtime, store);
  const edge = (from: number, to: number, patch: Partial<FlowEdge> = {}) => {
    const value = { ...newEdge(doc.nodes[from].id, doc.nodes[to].id, "continuation"), ...patch };
    doc.edges.push(value); return value;
  };
  const finish = async (index: number) => {
    const step = sent[index];
    await scheduler.claim(step.requestId, index + 1);
    await scheduler.finish(step.sessionId!, index + 1, "completed", index * 10 + 10, `result ${index}`);
  };
  const hitLimit = async () => {
    const step = sent[0];
    await scheduler.claim(step.requestId, 1);
    await scheduler.recordAgentChecks(step.sessionId!, [
      { nodeId: "check", edgeId: "check-ref", at: 1, round: 1, ok: false, feedback: "first failure" },
      { nodeId: "check", edgeId: "check-ref", at: 2, round: 2, ok: false, feedback: "fix the final result" },
    ], true);
    await scheduler.finish(step.sessionId!, 1, "completed", 10, "unchecked result");
    return scheduler.runs[0];
  };
  return { doc, sent, retries, runtime, store, scheduler, edge, finish, hitLimit };
}

test("Step 2: later Agents use hot-added and edited references, while run topology and earlier snapshots stay frozen", async t => {
  const f = fixture(); t.after(() => f.scheduler.dispose());
  const ab = f.edge(0, 1); f.edge(1, 2);
  const old = { ...newNode("note", 0, 400, "old material"), text: "before start" };
  f.doc.nodes.push(old);
  const oldRef = { ...newEdge(old.id, f.doc.nodes[1].id, "reference"), slot: "inject" as const };
  f.doc.edges.push(oldRef);
  await f.scheduler.start({ kind: "single", nodeIds: [f.doc.nodes[0].id] });
  const run = f.scheduler.runs[0], frozen = structuredClone(run.graph);
  const hot = { ...newNode("note", 0, 600, "hot material"), text: "new first version" };
  const extra = { ...newNode("agent", 1200, 0, "new successor"), task: "must not run" };
  f.doc.nodes.push(hot, extra);
  f.doc.edges = f.doc.edges.filter(edge => edge.id !== oldRef.id && edge.id !== ab.id);
  f.doc.edges.push({ ...newEdge(hot.id, f.doc.nodes[1].id, "reference"), slot: "inject" });
  f.doc.edges.push(newEdge(f.doc.nodes[0].id, extra.id, "continuation"));
  await f.finish(0);
  assert.equal(f.sent[1].nodeId, f.doc.nodes[1].id, "the frozen continuation still executes");
  assert.deepEqual(f.sent[1].sources.map(source => source.text), ["result 0", "new first version"]);
  const admitted = structuredClone(run.steps[1].sources);
  hot.text = "second version";
  f.doc.edges = f.doc.edges.filter(edge => edge.source !== hot.id);
  f.doc.edges.push({ ...newEdge(hot.id, f.doc.nodes[2].id, "reference"), slot: "inject" });
  await f.finish(1);
  assert.deepEqual(f.sent[2].sources.map(source => source.text), ["result 1", "second version"]);
  assert.deepEqual(run.steps[1].sources, admitted, "editing live material never changes an admitted snapshot");
  assert.deepEqual(run.graph.edges, frozen.edges, "reference metadata and hot topology do not rewrite the historical graph");
  assert.equal(run.graph.nodes.find(node => node.id === old.id)?.text, "before start");
  assert.equal(f.sent.some(step => step.nodeId === extra.id), false);
});

test("Step 2: a Flow successor resolves hot references at ref, separate from its frozen continuation input", async t => {
  const f = fixture(2); t.after(() => f.scheduler.dispose());
  f.doc.nodes[1] = newFlowNode("flowspace/condition", 400, 0); f.edge(0, 1);
  const executed: RunStep[] = [];
  f.runtime.execute = async (_node, step) => {
    executed.push(structuredClone(step));
    return { output: "ok", route: "yes", source: step.sources[0] };
  };
  await f.scheduler.start({ kind: "single", nodeIds: [f.doc.nodes[0].id] });
  const note = { ...newNode("note", 0, 400, "criteria"), text: "current criteria" };
  f.doc.nodes.push(note); f.doc.edges.push(newEdge(note.id, f.doc.nodes[1].id, "reference"));
  await f.finish(0);
  await f.scheduler.transact(async () => {});
  assert.equal(executed.length, 1);
  assert.deepEqual(executed[0].sources.map(source => source.text), ["result 0", "current criteria"]);
  assert.deepEqual(executed[0].sourcePorts, ["in", "ref"]);
  assert.equal(f.scheduler.runs[0].graph.nodes.some(node => node.id === note.id), false);
});

test("Step 2: a removed inject reference is absent from the next step, despite remaining in run.graph", async t => {
  const f = fixture(2); t.after(() => f.scheduler.dispose()); f.edge(0, 1);
  const note = { ...newNode("note", 0, 400, "removed material"), text: "do not inject" };
  f.doc.nodes.push(note);
  const ref = { ...newEdge(note.id, f.doc.nodes[1].id, "reference"), slot: "inject" as const };
  f.doc.edges.push(ref);
  await f.scheduler.start({ kind: "single", nodeIds: [f.doc.nodes[0].id] });
  f.doc.edges = f.doc.edges.filter(edge => edge.id !== ref.id);
  await f.finish(0);
  assert.equal(f.scheduler.runs[0].graph.edges.some(edge => edge.id === ref.id), true);
  assert.deepEqual(f.sent[1].sources.map(source => source.text), ["result 0"]);
});

test("Step 2: failed checks park in human-only awaiting without continuation tokens, then proceed once", async t => {
  const f = fixture(2); t.after(() => f.scheduler.dispose()); f.edge(0, 1);
  await f.scheduler.start({ kind: "single", nodeIds: [f.doc.nodes[0].id] });
  const run = await f.hitLimit(), step = run.steps[0];
  assert.equal(run.state, "waiting"); assert.equal(step.state, "awaiting");
  assert.equal(step.human?.humanOnly, true);
  assert.deepEqual(step.human?.options, ["proceed", "retry-check"]);
  assert.match(step.human!.question, /fix the final result/);
  assert.doesNotMatch(step.human!.question, /first failure/);
  assert.equal(step.endedAt, undefined); assert.equal(run.tokens.length, 0); assert.equal(f.sent.length, 1);
  await assert.rejects(f.scheduler.answerHuman(run.id, step.id, "proceed", undefined, "agent"), /真人/);
  assert.equal(step.state, "awaiting");
  await f.scheduler.answerHuman(run.id, step.id, "proceed");
  assert.equal(step.state, "completed"); assert.equal(step.checkLimitReached, false);
  assert.equal(f.sent.length, 2); assert.equal(f.sent[1].sources[0].text, "unchecked result");
  await assert.rejects(f.scheduler.answerHuman(run.id, step.id, "proceed"), /没有等待/);
  await f.finish(1); assert.equal(run.state, "completed");
});

test("Step 2: retry-check steers the same step and Run, binds the new native turn, and retains cumulative checks", async t => {
  const f = fixture(2); t.after(() => f.scheduler.dispose()); f.edge(0, 1);
  await f.scheduler.start({ kind: "single", nodeIds: [f.doc.nodes[0].id] });
  const run = await f.hitLimit(), step = run.steps[0], originalRequest = step.requestId;
  await f.scheduler.answerHuman(run.id, step.id, "retry-check");
  assert.equal(f.scheduler.runs.length, 1); assert.equal(run.steps.length, 1);
  assert.equal(f.sent.length, 1, "retry does not replay the original task");
  assert.equal(f.retries.length, 1); assert.equal(f.retries[0].id, step.id);
  assert.equal(step.checkRetries, 1); assert.notEqual(step.requestId, originalRequest);
  assert.deepEqual(step.requestHistory, [originalRequest]);
  assert.equal(step.state, "running"); assert.equal(run.state, "running");
  await f.scheduler.onTurnStart(step.sessionId!, 2, "native-steer-source");
  assert.equal(f.scheduler.activeSessionStep(step.sessionId!)?.step, step);
  await f.scheduler.recordAgentChecks(step.sessionId!, [{ nodeId: "check", edgeId: "check-ref", at: 3, round: 3, ok: false, feedback: "third failure" }], true);
  await f.scheduler.finish(step.sessionId!, 2, "completed", 20, "corrected result");
  assert.equal(step.state, "awaiting"); assert.equal(step.checks?.length, 3);
  assert.match(step.human!.question, /third failure/); assert.equal(run.tokens.length, 0);
  await f.scheduler.answerHuman(run.id, step.id, "proceed");
  assert.equal(f.sent[1].sources[0].text, "corrected result");
});

test("Step 2: the human error action uses the Agent error branch and skips normal successors", async t => {
  const f = fixture(); t.after(() => f.scheduler.dispose());
  const ordinary = f.edge(0, 1); const error = f.edge(0, 2, { sourcePort: "error" });
  await f.scheduler.start({ kind: "single", nodeIds: [f.doc.nodes[0].id] });
  const run = await f.hitLimit(), step = run.steps[0];
  assert.deepEqual(step.human?.options, ["proceed", "retry-check", "error"]);
  await f.scheduler.answerHuman(run.id, step.id, "error");
  assert.equal(step.state, "error"); assert.equal(step.route, "error");
  assert.equal(run.state, "running"); assert.equal(run.tokens.find(token => token.edgeId === ordinary.id)?.skip, true);
  assert.equal(run.tokens.find(token => token.edgeId === error.id)?.skip, undefined);
  assert.equal(f.sent[1].nodeId, f.doc.nodes[2].id);
  assert.match(f.sent[1].sources[0].meta?.error ?? "", /fix the final result/);
  await f.finish(1); assert.equal(run.state, "completed");
});

test("Step 2: cold recovery keeps check decisions awaiting and never submits another prompt", async t => {
  const f = fixture(2); t.after(() => f.scheduler.dispose()); f.edge(0, 1);
  await f.scheduler.start({ kind: "single", nodeIds: [f.doc.nodes[0].id] });
  const original = await f.hitLimit();
  const next = new Scheduler(f.runtime, f.store, structuredClone(f.scheduler.runs));
  t.after(() => next.dispose()); await next.recover();
  const run = next.runs[0];
  assert.equal(run.state, "waiting"); assert.deepEqual(run.steps[0].human, original.steps[0].human);
  assert.equal(run.steps[0].state, "awaiting"); assert.equal(f.sent.length, 1); assert.equal(f.retries.length, 0);
  await assert.rejects(next.answerHuman(run.id, run.steps[0].id, "retry-check", undefined, "agent"), /真人/);
  await next.answerHuman(run.id, run.steps[0].id, "proceed");
  assert.equal(f.sent.length, 2);
});

test("Step 2: admission marks a hot-mounted equipment capsule sent without changing historical topology", async t => {
  const f = fixture(2); t.after(() => f.scheduler.dispose()); f.edge(0, 1);
  f.doc.nodes[1].breakpoint = true;
  await f.scheduler.start({ kind: "single", nodeIds: [f.doc.nodes[0].id] });
  const run = f.scheduler.runs[0], frozen = structuredClone(run.graph.edges);
  const kit = newFlowNode("flowspace/loadout", 400, 400);
  const note = { ...newNode("note", 0, 400, "equipment attachment"), text: "admitted capsule" };
  const mount = newEdge(kit.id, f.doc.nodes[1].id, "reference");
  f.doc.nodes.push(kit, note);
  f.doc.edges.push(mount, { ...newEdge(note.id, kit.id, "reference"), slot: "inject" });
  await f.finish(0);
  const step = run.steps[1];
  assert.equal(step.state, "awaiting"); assert.equal(f.sent.length, 1);
  const prepared = step.debug!.references[0];
  assert.match(prepared.edgeId, /^loadout:/);
  assert.equal(mount.loadoutSentVersions, undefined);
  note.text = "edited after the breakpoint";
  await f.scheduler.debugStep(run.id, step.id, "continue");
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1].sources.at(-1)?.text, "admitted capsule", "the admitted capsule stays frozen at a breakpoint");
  assert.equal(mount.loadoutSentVersions?.[prepared.edgeId], prepared.version);
  assert.deepEqual(run.graph.edges, frozen);
});

test("Step 2: static fanout prepares the current reference as a list when its preceding step completes", async t => {
  const f = fixture(1); t.after(() => f.scheduler.dispose());
  const note = { ...newNode("note", 0, 400, "live items"), text: "old item" };
  f.doc.nodes.push(note);
  const pair = createFanoutPair(f.doc, 400, 0, { sourceId: note.id });
  f.doc.edges.push(newEdge(f.doc.nodes[0].id, pair.fan.id, "continuation"));
  f.runtime.capture = async (node, kind, seq) => ({ ...snapshotWithContent(node, { dataType: "list", items: [] }), kind, seq });
  f.runtime.reference = async (node, edge) => snapshotWithContent(node, edge?.snapshotContent ?? { dataType: "text", value: node.text });
  await f.scheduler.start({ kind: "single", nodeIds: [f.doc.nodes[0].id] });
  note.text = "hot apple\nhot pear";
  await f.scheduler.claim(f.sent[0].requestId, 1);
  await f.scheduler.emit(f.sent[0].sessionId!, "empty-items", [], new AbortController().signal);
  await f.finish(0);
  const run = f.scheduler.runs[0];
  assert.deepEqual(f.sent.slice(1).map(step => step.sources[0].content?.value), ["hot apple", "hot pear"]);
  assert.equal(run.graph.nodes.find(node => node.id === note.id)?.text, "old item");
  assert.equal(f.doc.edges.find(edge => edge.source === note.id && edge.target === pair.fan.id)?.targetPort, "ref");
  assert.equal(pair.group.ports?.find(port => port.kind === "reference")?.portId, "ref");
});
