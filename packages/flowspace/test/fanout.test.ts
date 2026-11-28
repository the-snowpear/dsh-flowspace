import test from "node:test";
import { emptyDocument, newNode, newFlowNode, newEdge } from "../src/core/document.ts";
import { createFanoutPair, reconcileFanout, staticFanoutContent, markFanoutOverrides, syncExistingFanout, fanoutPair } from "../src/core/fanout.ts";
import assert from "node:assert/strict";
import { documentSchema, checkDocument } from "../src/host/storage.ts";
import { contentList } from "../src/core/content.ts";
import { duplicateSubgraph } from "../src/client/subgraphs.ts";
import { type RunStep, type FlowspaceSnapshot, type FlowspaceRun, type FlowNode, type ContextSnapshot } from "../src/types.ts";
import { type RuntimeAdapter, type SchedulerStore, Scheduler } from "../src/core/scheduler.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { fanoutSession } from "../src/client/FanoutSessions.tsx";
import { mergeExecutor } from "../src/host/nodes/merge.ts";
import { mergeSort } from "../src/core/nodes/fanout.ts";

test("ten static lanes track source order, stable identities, prior Sessions and the 11th-row fold", () => {
  const doc = emptyDocument();
  const note = newNode("note", 0, 0);
  doc.nodes.push(note);
  const { fan, group } = createFanoutPair(doc, 350, 0, { sourceId: note.id });
  const labels = Array.from({ length: 10 }, (_, i) => `Entry ${i}`);
  note.text = labels.join("\n");
  const sync = () => reconcileFanout(doc, fan.id, staticFanoutContent(doc, fan.id)!.items!);
  assert.ok(sync());
  const rows = () => doc.nodes.filter(n => n.generatedBy === fan.id);
  assert.equal(rows().length, 10);
  assert.equal(group.collapsed, false);
  const before = new Map(rows().map(node => [node.itemTitle!, node.id]));
  rows()[0].sessionId = "previous-session";
  note.text = [...labels.slice(1).reverse(), "New 1", "New 2"].join("\n");
  sync();
  assert.equal(group.collapsed, true);
  assert.deepEqual(rows().filter(row => !row.removed).map(row => row.itemTitle), note.text.split("\n"));
  assert.equal(rows()[0].id, before.get("Entry 9"));
  assert.equal(rows().at(-1)?.removed, true);
  assert.equal(rows().at(-1)?.sessionId, "previous-session");
  group.collapsed = false;
  assert.equal(sync(), false);
  assert.equal(group.collapsed, false);
  note.text = "Entry 0\nNew 2";
  sync();
  assert.deepEqual(rows().map(row => row.itemTitle), ["Entry 0", "New 2"]);
  assert.equal(rows()[0].id, before.get("Entry 0"));
  assert.equal(rows()[0].sessionId, "previous-session");
  assert.equal(rows()[0].removed, undefined);
  const persisted = documentSchema.parse(JSON.parse(JSON.stringify(doc)));
  checkDocument(persisted);
  assert.equal(reconcileFanout(persisted, fan.id, staticFanoutContent(persisted, fan.id)!.items!), false);
});

test("mother edits sync slots and distinct named wires, preserve references and respect per-lane overrides", () => {
  const doc = emptyDocument();
  const { fan, master, group, merge } = createFanoutPair(doc, 0, 0);
  const judge = { ...newFlowNode("flowspace/condition", 600, 100), parentId: group.id };
  const note = newNode("note", -300, 0);
  doc.nodes.push(judge, note);
  const tail = doc.edges.find(e => e.target === merge.id)!;
  tail.target = judge.id; tail.targetPort = "in";
  doc.edges.push(...["pass", "else"].map(port => ({ ...newEdge(judge.id, merge.id, "continuation"), sourcePort: port, targetPort: "in" })),
    { ...newEdge(note.id, master.id, "reference"), always: true });
  const items = contentList(["a", "b"]).items!;
  const frozen = structuredClone(doc);
  reconcileFanout(doc, fan.id, items);
  reconcileFanout(frozen, fan.id, items);
  assert.deepEqual(doc.nodes.map(node => node.id), frozen.nodes.map(node => node.id));
  assert.deepEqual(doc.edges.map(edge => edge.id), frozen.edges.map(edge => edge.id));
  assert.equal(judge.masterOf, fan.id);
  const firstWires = doc.edges.filter(edge => edge.itemKey === items[0].key);
  assert.deepEqual(firstWires.filter(edge => edge.target === merge.id).map(edge => edge.sourcePort), ["pass", "else"]);
  assert.ok(firstWires.some(edge => edge.source === note.id && edge.kind === "reference"));
  const prior = structuredClone(doc);
  const first = doc.nodes.find(node => node.masterNodeId === master.id && node.itemKey === items[0].key)!;
  first.instruction = "personal override";
  markFanoutOverrides(prior, doc);
  master.instruction = "new mother";
  syncExistingFanout(doc, fan.id);
  const copies = doc.nodes.filter(node => node.masterNodeId === master.id);
  assert.deepEqual(copies.map(node => node.instruction), ["personal override", "new mother"]);
  assert.ok(doc.nodes.filter(node => node.itemKey === items[0].key).every(node => node.overridden));
  const second = copies[1];
  second.sessionId = "bound"; fan.config!.followMaster = false;
  master.instruction = "another amendment";
  syncExistingFanout(doc, fan.id);
  assert.equal(doc.nodes.find(node => node.id === second.id)?.instruction, "new mother");
  assert.equal(doc.nodes.find(node => node.id === second.id)?.sessionId, "bound");
  assert.ok(fanoutPair(doc, fan.id));
  checkDocument(documentSchema.parse(doc));
});

test("a duplicated bracket retains both external wires and independently remaps its mother graph", () => {
  const doc = emptyDocument(), source = newNode("agent", 0, 0), target = newNode("agent", 1600, 0);
  doc.nodes.push(source, target);
  const { group, fan, merge, master } = createFanoutPair(doc, 370, 0, { sourceId: source.id });
  doc.edges.push({ ...newEdge(merge.id, target.id, "continuation"), sourcePort: "out" });
  reconcileFanout(doc, fan.id, [{ key: "a", value: "a" }]);
  const copy = duplicateSubgraph(doc, [fan.id]);
  const paired = copy.nodes.find(n => n.fanout)!;
  const copiedFan = paired.fanout!.fanId, copiedMerge = paired.fanout!.mergeId;
  assert.notEqual(paired.id, group.id);
  assert.notEqual(copiedFan, fan.id);
  assert.notEqual(copiedMerge, merge.id);
  assert.equal(copy.nodes.some(n => n.masterOf === copiedFan && n.id !== master.id), true);
  assert.equal(copy.nodes.some(n => n.generatedBy), false);
  assert.ok(copy.edges.some(e => e.source === source.id && e.target === copiedFan));
  assert.ok(copy.edges.some(e => e.source === copiedMerge && e.target === target.id));
});

function fixture(dynamic = false) {
  const doc = emptyDocument();
  const source = newNode(dynamic ? "agent" : "note", 0, 0, "Source");
  source.text = "apple\npear";
  source.instruction = source.draft = "Emit items";
  const sink = newNode("agent", 1800, 0, "Summary");
  sink.instruction = sink.draft = "Deliver";
  doc.nodes.push(source, sink);
  const pair = createFanoutPair(doc, 320, 0, { title: "Review", sourceId: source.id });
  doc.edges.push(newEdge(pair.merge.id, sink.id, "continuation"));
  if (dynamic) doc.edges.find(edge => edge.target === pair.fan.id)!.emitMode = "stream";
  const sent: RunStep[] = [], titles: string[] = [];
  const runtime: RuntimeAdapter = {
    ensure: async (node, _fork, title) => {
      if (title) titles.push(title);
      return node.sessionId ?? `session-${node.id}`;
    },
    send: async step => { sent.push(step); }, cancel: async () => {},
    capture: async (node, kind, seq = 1, text = "") => ({
      id: crypto.randomUUID(), sourceNodeId: node.id, sourceSessionId: node.sessionId, title: node.title, kind, seq, text, capturedAt: seq,
    }),
    reference: async (node, edge) => snapshotWithContent(node, edge?.snapshotContent ?? { dataType: "text", value: node.text }),
  };
  const store: SchedulerStore = {
    document: () => doc, changed: async () => {}, submitted: async () => {},
    bound: async (id, sessionId) => { const node = doc.nodes.find(node => node.id === id); if (node) node.sessionId = sessionId; },
  };
  const scheduler = new Scheduler(runtime, store);
  let turn = 0;
  async function finish(step: RunStep, output = "done") {
    const n = step.turn ?? ++turn;
    await scheduler.claim(step.requestId, n);
    await scheduler.finish(step.sessionId!, n, "completed", 99, output);
  }
  return { doc, source, sink, pair, sent, titles, scheduler, runtime, store, finish };
}

test("static fanout freezes two levels of work, binds separate Sessions, and merges out-of-order completions once", async () => {
  const f = fixture();
  const { master, fan, group, merge } = f.pair;
  const secondMaster = { ...newNode("agent", master.x + 350, master.y), masterOf: fan.id, parentId: group.id, instruction: "Check each review" };
  const terminal = f.doc.edges.find(edge => edge.source === master.id && edge.target === merge.id)!;
  terminal.source = secondMaster.id;
  f.doc.edges.push(newEdge(master.id, secondMaster.id, "continuation"));
  f.doc.nodes.push(secondMaster);
  const started = await f.scheduler.start({ kind: "global", nodeIds: [] });
  const run = f.scheduler.runs[0];
  assert.deepEqual(started.roots, [fan.id]);
  assert.deepEqual(f.sent.map(step => step.sources[0].content?.value), ["apple", "pear"]);
  assert.deepEqual(f.titles, ["Review #1 · apple", "Review #2 · pear"]);
  assert.equal(new Set(f.sent.map(step => step.sessionId)).size, 2);
  assert.deepEqual(f.scheduler.plan({ kind: "single", nodeIds: [master.id, f.sent[0].nodeId] }).roots, []);
  f.source.text = "third";
  const generated = f.doc.nodes.filter(node => node.generatedBy);
  for (const node of generated) node.instruction = "Changed after launch";
  // Undo all generated cards while the native requests are active.
  f.doc.nodes = f.doc.nodes.filter(node => !node.generatedBy);
  f.doc.edges = f.doc.edges.filter(edge => !edge.generatedBy);
  await f.finish(f.sent[1], "first-pear");
  await f.finish(f.sent[2], "checked-pear");
  assert.equal(f.sent.length, 3);
  assert.equal(f.sent[2].task, secondMaster.instruction);
  await f.finish(f.sent[0], "first-apple");
  await f.finish(f.sent[3], "checked-apple");
  assert.equal(f.sent[4].nodeId, f.sink.id);
  const result = f.sent[4].sources[0].content!.items!;
  assert.deepEqual(result.map(item => item.value), ["checked-apple", "checked-pear"]);
  assert.deepEqual(result.map(item => item.key), run.fanouts![0].lanes.map(lane => lane.item.key));
  assert.equal(f.doc.nodes.some(node => node.generatedBy), false);
  await f.finish(f.sent[4]);
  assert.equal(run.state, "completed");
  assert.equal(run.steps.filter(step => step.nodeId === merge.id).length, 1);
  assert.ok(!run.steps.find(step => step.nodeId === master.id || step.nodeId === secondMaster.id));
});

test("a native lane error closes the all barrier and records the failed merge", async () => {
  const f = fixture();
  f.source.text = "one";
  await f.scheduler.start({ kind: "global", nodeIds: [] });
  const [lane] = f.sent;
  await f.scheduler.claim(lane.requestId, 1);
  await f.scheduler.finish(lane.sessionId!, 1, "error", 101, "", "review unavailable");
  const run = f.scheduler.runs[0];
  assert.equal(run.fanouts![0].lanes[0].state, "error");
  assert.equal(run.steps.find(step => step.nodeId === f.pair.merge.id)?.route, "error");
  assert.equal(run.state, "error");
  assert.equal(f.sent.length, 1);
});

test("bounded quorum adopts the earliest completions, restores source order and drains the remaining lanes", async () => {
  const f = fixture();
  f.source.text = "A\nB\nC\nD";
  f.pair.fan.config!.concurrency = 3;
  f.pair.merge.config = { ...f.pair.merge.config, wait: "quorum", quorum: 2 };
  await f.scheduler.start({ kind: "global", nodeIds: [] });
  const run = f.scheduler.runs[0], batch = run.fanouts![0];
  const lane = (text: string) => f.sent.find(step => step.itemKey && step.sources[0].text === text)!;
  assert.equal(f.sent.length, 3);
  assert.equal(batch.lanes[3].state, "queued");
  assert.equal(f.doc.nodes.find(node => node.itemTitle === "D")!.sessionId, undefined);
  await f.finish(lane("C"), "third");
  assert.equal(lane("D").state, "queued");
  assert.equal(batch.mergeStepId, undefined);
  await f.finish(lane("A"), "first");
  const sink = f.sent.find(step => step.nodeId === f.sink.id)!;
  assert.deepEqual(sink.sources[0].content!.items!.map(item => item.value), ["first", "third"]);
  assert.deepEqual(batch.lanes.map(lane => lane.adopted), [true, false, true, false]);
  await f.finish(sink);
  await f.finish(lane("D"), "late D");
  await f.finish(lane("B"), "late B");
  assert.equal(run.state, "completed");
  assert.equal(batch.lanes[1].result?.text, "late B");
  assert.equal(run.steps.filter(step => step.nodeId === f.pair.merge.id).length, 1);
});

test("any with cancellation stops only open siblings, ignores future streamed items and never opens their Sessions", async () => {
  const f = fixture(true);
  f.pair.fan.config!.concurrency = 2;
  f.pair.merge.config = { ...f.pair.merge.config, wait: "any", cancelRest: true, output: "text" };
  const cancelled: string[] = [];
  f.runtime.cancel = async step => { cancelled.push(step.id); };
  await f.scheduler.start({ kind: "global", nodeIds: [] });
  const run = f.scheduler.runs[0], producer = f.sent[0], signal = new AbortController().signal;
  await f.scheduler.claim(producer.requestId, 3);
  await f.scheduler.emit(producer.sessionId!, "first", ["A", "B", "C"], signal);
  const [a, b] = f.sent.slice(1);
  await f.finish(b, "B won");
  assert.deepEqual(cancelled, [a.id]);
  assert.equal(a.state, "aborted");
  const sink = f.sent.find(step => step.nodeId === f.sink.id)!;
  assert.equal(sink.sources[0].content?.value, "B won");
  await f.scheduler.emit(producer.sessionId!, "late", ["D"], signal);
  const batch = run.fanouts![0];
  assert.deepEqual(batch.lanes.map(lane => lane.state), ["cancelled", "completed", "cancelled", "cancelled"]);
  assert.equal(f.titles.length, 2);
  await f.finish(producer);
  await f.finish(sink);
  assert.equal(run.state, "completed");
});

test("shared fanout capacity wakes a different run when a paused run releases its last active slot", async () => {
  const f = fixture();
  f.pair.fan.config!.concurrency = 1;
  f.source.text = "A\nB";
  const one = await f.scheduler.start({ kind: "single", nodeIds: [f.pair.fan.id] });
  f.source.text = "X";
  const two = await f.scheduler.start({ kind: "single", nodeIds: [f.pair.fan.id] });
  assert.equal(f.sent.length, 1);
  await f.scheduler.command(one.id, "pause");
  await f.finish(f.sent[0], "done A");
  assert.equal(f.scheduler.runs.find(run => run.id === one.id)!.state, "paused");
  assert.equal(f.sent[1].sources[0].text, "X");
  await f.scheduler.command(one.id, "resume");
  assert.equal(f.sent.length, 2);
  await f.scheduler.command(two.id, "cancel");
  assert.equal(f.sent[2].sources[0].text, "B");
});

test("restart reconciles dispatched lanes and sends only previously unstarted items", async () => {
  const f = fixture();
  f.source.text = "A\nB\nC";
  f.pair.fan.config!.concurrency = 2;
  f.pair.merge.config = { ...f.pair.merge.config, wait: "any" };
  await f.scheduler.start({ kind: "global", nodeIds: [] });
  const [a, b] = f.sent;
  await f.scheduler.claim(a.requestId, 1);
  await f.scheduler.claim(b.requestId, 1);
  const state = structuredClone(f.scheduler.runs);
  let reconciliations = 0;
  f.runtime.reconcile = async step => {
    reconciliations++;
    return step.id === a.id ? { state: "completed", output: "A was saved", endSeq: 8, endedAt: 128 } :
      { state: "interrupted", endedAt: 130 };
  };
  const recovered = new Scheduler(f.runtime, f.store, state);
  await recovered.recover();
  assert.equal(reconciliations, 2);
  assert.deepEqual(f.sent.filter(step => step.itemKey).map(step => step.sources[0].text), ["A", "B", "C"]);
  const run = recovered.runs[0];
  assert.equal(run.fanouts![0].lanes[1].state, "error");
  assert.equal(run.fanouts![0].lanes[1].adopted, false);
  const downstream = f.sent.filter(step => step.nodeId === f.sink.id);
  assert.equal(downstream.length, 1);
  assert.deepEqual(downstream[0].sources[0].content!.items!.map(item => item.value), ["A was saved"]);
});

function fanoutSessionsFixture() {
  const document = emptyDocument();
  const group = { ...newNode("group", 0, 0, "审稿"), fanout: { fanId: "fan", mergeId: "merge" } };
  const worker = (key: string, index: number, sessionId?: string, removed = false) => ({
    ...newNode("agent", 0, 0), generatedBy: "fan", parentId: group.id, itemKey: key, itemTitle: key.toUpperCase(),
    laneIndex: index, sessionId, removed,
  });
  document.nodes = [group, worker("b", 1, "b-first"), worker("b", 1, "b-last"), worker("a", 0, "a"),
    worker("c", 2), worker("gone", 3, "retired", true), { ...newNode("agent", 0, 300), sessionId: "ordinary" }];
  return { document, runs: [], live: [], pendingItems: [] } as FlowspaceSnapshot;
}

test("a native lane session resolves its frozen group after generated cards are undone", () => {
  const snapshot = fanoutSessionsFixture();
  const graph = structuredClone({ nodes: snapshot.document.nodes, edges: [] });
  snapshot.runs = [{ graph } as FlowspaceRun];
  snapshot.document.nodes = snapshot.document.nodes.filter(node => !node.generatedBy);
  const history = fanoutSession(snapshot, "a")!;
  assert.equal(history.lane.title, "A");
  assert.equal(history.group, "审稿");
  assert.equal(fanoutSession(null, "a"), undefined);
});

const quiet = { llm: { async *stream() { throw new Error("unexpected model request"); } } };

const signal = new AbortController().signal;

function stepWith(node: FlowNode, sources: ContextSnapshot[]): RunStep {
  return { id: "step", nodeId: node.id, requestId: "req", iteration: 1, state: "running", task: "", sources, createdAt: 42 };
}

function mergeSortFixture() {
  const node = newFlowNode("flowspace/merge-sort", 0, 0);
  const source = snapshotWithContent(node, contentList([{ name: "第二项", ok: false }, { name: "第一项", ok: true }]));
  const step = stepWith(node, [source]);
  return { node, source, step };
}

test("condition routing preserves order, typed payload, and the original frozen aggregate", async () => {
  const { node, step, source } = mergeSortFixture();
  const exec = mergeExecutor(quiet);
  for (const [path, expected] of [["[0].ok", "fail"], ["[1].ok", "pass"]]) {
    node.config = { ...mergeSort.defaultConfig, sortMode: "condition", condition: {
      match: "all", rules: [{ field: "json", path, op: "equals", value: "true" }],
    } };
    const result = await exec(node, step, signal);
    assert.ok("route" in result);
    assert.equal(result.route, expected);
    assert.equal(result.source, source);
    assert.equal(result.output, source.text);
  }
});
