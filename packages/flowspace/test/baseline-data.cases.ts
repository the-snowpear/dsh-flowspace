import assert from "node:assert/strict";
import test from "node:test";
import type { KvTable } from "@deepseek-ai/dsh-storage-domain";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { primaryInput, snapshotWithContent } from "../src/core/nodes/input.ts";
import { ContainerStore } from "../src/host/containers.ts";
import { VariableStore } from "../src/host/variables.ts";
import { humanExecutor, noticeExecutor } from "../src/host/nodes/interactions.ts";
import { OperationService } from "../src/host/nodes/operations.ts";
import type { ContainerChange, ContextSnapshot, FlowNode, FlowspaceDocument, FlowspaceRun, FlowToken, RunStep, VariableRecord } from "../src/types.ts";

function memoryTable<T>() {
  const records = new Map<string, T>();
  return {
    entries: () => records.entries(),
    get: (key: string) => records.get(key),
    put: async (key: string, value: T) => { records.set(key, structuredClone(value)); },
    delete: async (key: string) => { records.delete(key); },
  } as KvTable<string, T>;
}

function stepFor(node: FlowNode, sources: ContextSnapshot[] = [], sourcePorts?: string[]): RunStep {
  return { id: "step", nodeId: node.id, requestId: "request", state: "running", iteration: 1,
    task: "task", sources, sourcePorts, createdAt: 1 };
}

function runFor(doc: FlowspaceDocument, step: RunStep): FlowspaceRun {
  return { id: "run", title: "Run", origin: "canvas", state: "running", createdAt: 1,
    scope: null, roots: [step.nodeId], participants: [step.nodeId], graph: { nodes: doc.nodes, edges: doc.edges },
    steps: [step], tokens: [], notes: [] };
}

function tokenFor(id: string, edgeId: string, source: ContextSnapshot): FlowToken {
  return { id, edgeId, stepId: "step", source, createdAt: 1, ready: true, consumed: false,
    boundary: false, dismissed: false };
}

for (const kind of ["note", "board"] as const) {
  test(`C: ${kind} delivery distinguishes stream tokens and replay stays idempotent`, async () => {
    const doc = emptyDocument();
    const sourceNode = newNode("agent", 0, 0);
    const target = newNode(kind, 300, 0);
    if (target.columns) target.columns = target.columns.map(column => ({ ...column, cards: [] }));
    const edge = newEdge(sourceNode.id, target.id, "continuation");
    edge.delivery = { mode: "paragraph" };
    doc.nodes = [sourceNode, target]; doc.edges = [edge];
    const run = runFor(doc, stepFor(sourceNode));
    const store = new ContainerStore({} as never, memoryTable<ContainerChange>(), () => doc,
      async () => {}, () => {}, () => { throw new Error("No filesystem access expected"); });
    const first = snapshotWithContent(sourceNode, { dataType: "text", value: "first" });
    const second = snapshotWithContent(sourceNode, { dataType: "text", value: "second" });
    const firstToken = tokenFor("token-1", edge.id, first), secondToken = tokenFor("token-2", edge.id, second);
    await store.deliver(run, edge, firstToken, first);
    await store.deliver(run, edge, secondToken, second);
    await store.deliver(run, edge, firstToken, first);
    assert.equal(store.changes().length, 2);
    const live = doc.nodes.find(node => node.id === target.id)!;
    if (kind === "note") assert.equal(live.text, "second");
    else assert.deepEqual(live.columns!.flatMap(column => column.cards.map(card => card.text)), ["first", "second"]);
  });
}

test("C: variable delivery retains distinct stream tokens and deduplicates their replay", async () => {
  const doc = emptyDocument();
  const variable = newFlowNode("flowspace/variable", 0, 0);
  variable.config = { name: "result", scope: "canvas", type: "text", initial: "" };
  doc.nodes = [variable];
  const step = stepFor(newNode("agent", 0, 0)), run = runFor(doc, step);
  const store = new VariableStore(memoryTable<VariableRecord>(), () => doc, () => [run], () => {}, () => {});
  const first = snapshotWithContent(variable, { dataType: "text", value: "first" });
  const second = snapshotWithContent(variable, { dataType: "text", value: "second" });
  await store.deliver(variable, run, step, "edge", "token-1", first);
  await store.deliver(variable, run, step, "edge", "token-2", second);
  await store.deliver(variable, run, step, "edge", "token-1", first);
  assert.equal(store.read(variable, {}).value, "second");
  assert.equal(store.read(variable, {}).version, 2);
  await store.deliver(variable, { ...run, id: "other-run" }, step, "edge", "token-1", first);
  assert.equal(store.read(variable, {}).value, "first");
  assert.equal(store.read(variable, {}).version, 3);
});

test("single input selection prefers the continuation source before appended references", () => {
  const node = newFlowNode("flowspace/assign", 0, 0);
  const reference = snapshotWithContent(node, { dataType: "text", value: "reference" });
  const continuation = snapshotWithContent(node, { dataType: "text", value: "continuation" });
  assert.equal(primaryInput(node, stepFor(node, [reference, continuation, reference], ["context", "in", "in"])), continuation);
  assert.equal(primaryInput(node, stepFor(node, [continuation, reference], ["in", "in"])), continuation);
  assert.equal(primaryInput(node, stepFor(node, [continuation, reference])), reference);
  assert.equal(primaryInput(node, stepFor(node)), undefined);
});

test("assignment reads continuation input while references use the isolated ref port", async () => {
  const doc = emptyDocument();
  const variable = newFlowNode("flowspace/variable", 0, 0);
  variable.config = { name: "result", scope: "canvas", type: "text", initial: "" };
  const assignment = newFlowNode("flowspace/assign", 300, 0);
  assignment.config = { ...assignment.config, name: "result" };
  doc.nodes = [variable, assignment];
  const store = new VariableStore(memoryTable<VariableRecord>(), () => doc, () => [], () => {}, () => {});
  const sources = ["continuation", "reference"].map(value => snapshotWithContent(variable, { dataType: "text", value }));
  await store.assign(assignment, stepFor(assignment, sources, ["in", "ref"]), new AbortController().signal);
  assert.equal(store.read(variable, {}).value, "continuation");
});

test("human review and notice use the primary input, not the last reference", async () => {
  const review = newFlowNode("flowspace/human-review", 0, 0);
  const sources = ["continuation", "reference"].map(value => snapshotWithContent(review, { dataType: "text", value }));
  const result = await humanExecutor({} as never)(review, stepFor(review, sources, ["in", "ref"]), new AbortController().signal);
  assert.ok("awaiting" in result);
  assert.deepEqual(result.awaiting.initial, { text: "continuation" });
  const notice = newFlowNode("flowspace/notice", 0, 0);
  const notices: string[] = [];
  await noticeExecutor(value => notices.push(value.text))(notice, stepFor(notice, sources, ["in", "ref"]), new AbortController().signal);
  assert.deepEqual(notices, ["continuation"]);
});

test("operation templates and upstream parameters use continuation input before references", async () => {
  const doc = emptyDocument(), node = newFlowNode("flowspace/exec-terminal", 0, 0);
  node.agentAuthored = true;
  node.config = { ...node.config, program: "unused", parameters: [
    { name: "arg", source: "upstream", value: "" },
    { name: "text", source: "template", value: "{{input}}" },
  ] };
  doc.nodes = [node];
  const service = new OperationService({} as never, {} as never, () => doc, () => [], () => "/workspace", () => undefined);
  const sources = ["continuation", "reference"].map(arg => snapshotWithContent(node, { dataType: "record", value: { arg } }));
  const result = await service.execute(node, stepFor(node, sources, ["in", "ref"]), new AbortController().signal);
  assert.ok("awaiting" in result);
  assert.deepEqual(result.operation?.values, { arg: "continuation", text: sources[0].text });
  service.dispose();
});
