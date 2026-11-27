import assert from "node:assert/strict";
import test from "node:test";
import { emptyDocument, newFlowNode, newNode } from "../src/core/document.ts";
import { contentList } from "../src/core/content.ts";
import { HumanGateController } from "../src/core/humanGate.ts";
import { mergePrimaryInputs, snapshotWithContent, withSnapshotMeta } from "../src/core/nodes/input.ts";
import { noticeExecutor } from "../src/host/nodes/interactions.ts";
import { judgeExecutors } from "../src/host/nodes/judge/index.ts";
import { OperationService } from "../src/host/nodes/operations.ts";
import { evaluateData } from "../src/host/nodes/data.ts";
import { mergeExecutor } from "../src/host/nodes/merge.ts";
import { VariableStore } from "../src/host/variables.ts";
import { flowContentSchema } from "../src/host/storage.ts";
import type { ExecResult } from "../src/core/nodes/types.ts";
import type { ContextSnapshot, FlowNode, FlowspaceDocument, FlowspaceRun, RunStep, VariableRecord } from "../src/types.ts";

const signal = () => new AbortController().signal;
const sourceNode = newNode("note", 0, 0, "Input");
const text = (value: string) => snapshotWithContent(sourceNode, { dataType: "text", value });
const record = (value = { message: "hello", nested: [null] }) => snapshotWithContent(sourceNode, { dataType: "record", value });
function step(node: FlowNode, sources: ContextSnapshot[], sourcePorts?: string[]): RunStep {
  return { id: "step", requestId: "request", nodeId: node.id, state: "running", iteration: 1, task: "Task", sources, sourcePorts, createdAt: 10 };
}
function execution(doc: FlowspaceDocument, current: RunStep): FlowspaceRun {
  return { id: "run", title: "Run", origin: "canvas", state: "running", createdAt: 1, scope: null,
    roots: [current.nodeId], participants: doc.nodes.map(node => node.id), graph: { nodes: doc.nodes, edges: doc.edges }, steps: [current], tokens: [], notes: [] };
}
function completed(result: ExecResult) {
  assert.ok(!("awaiting" in result));
  if ("awaiting" in result) throw new Error("Unexpected human gate");
  return result;
}

test("Step 1 payload: continuation inputs exclude ref ports, keep single identity and keep empty input empty", async () => {
  const node = newFlowNode("flowspace/condition", 0, 0);
  const first = record(), reference = text("reference material");
  assert.equal(await mergePrimaryInputs(node, step(node, [reference, first], ["ref", "in"])), first);
  const empty = await mergePrimaryInputs(node, step(node, [reference], ["ref"]));
  assert.deepEqual(empty.content, { dataType: "text", value: "" });
  assert.equal(empty.meta, undefined);
  assert.equal(empty.capturedAt, 10);
  assert.equal(await mergePrimaryInputs(node, step(node, [first])), first);
});

test("Step 1 payload: all lists concatenate in order with item identity, spill counts and taint", async () => {
  const node = newFlowNode("flowspace/notice", 0, 0);
  const first = snapshotWithContent(sourceNode, contentList(["one", null], 1, ["native-one"]));
  const second = snapshotWithContent(sourceNode, { dataType: "list", items: [
    { key: "large", spill: { locator: "spill://two", preview: "two", bytes: 70_000 }, taint: "untrusted" },
  ] });
  const result = await mergePrimaryInputs(node, step(node, [first, text("ref"), second], ["in", "ref", "in"]));
  assert.deepEqual(result.content?.items, [...first.content!.items!, ...second.content!.items!]);
  assert.equal(result.content?.originalCount, 3);
  assert.equal(result.meta?.mergedCount, 2);
  assert.equal(result.taint, "untrusted");
  assert.equal(result.content?.taint, "untrusted");
  assert.equal(first.meta, undefined);
});

test("Step 1 payload: record mixtures retain nested values and nulls as a list while text uses full context", async () => {
  const node = newFlowNode("flowspace/notice", 0, 0);
  const structured = record();
  const result = await mergePrimaryInputs(node, step(node, [text("first"), structured, snapshotWithContent(sourceNode, { dataType: "record", value: null })]));
  assert.deepEqual(result.content?.items?.map(item => item.value), ["first", structured.content!.value, null]);
  assert.equal(result.meta?.mergedCount, 3);
  let selected: ContextSnapshot[] = [];
  const a = text("a"), b = text("b");
  const projected = await mergePrimaryInputs(node, step(node, [a, text("ignored"), b], ["in", "ref", "in"]), async sources => {
    selected = sources;
    return sources.map(source => source.text + " full").join("\n\n");
  });
  assert.deepEqual(selected, [a, b]);
  assert.equal(projected.text, "a full\n\nb full");
  assert.equal(projected.meta?.mergedCount, 2);
});

test("Step 1 payload: colliding list keys receive stable route keys and remain valid persisted content", async () => {
  const node = newFlowNode("flowspace/notice", 0, 0);
  const first = snapshotWithContent(sourceNode, contentList(["same", "first"]));
  const second = snapshotWithContent(sourceNode, contentList(["same", "second"]));
  second.content!.items![0].taint = "untrusted";
  const key = first.content!.items![0].key;
  const inputs = [first, second, { ...second, content: { dataType: "list" as const, items: [{ key, spill: { locator: "spill://item", preview: "same", bytes: 10 } }] } }];
  const merged = await mergePrimaryInputs(node, step(node, inputs));
  const replayed = await mergePrimaryInputs(node, step(node, inputs));
  assert.equal(merged.content?.items?.[0].key, key);
  assert.equal(merged.content?.items?.[1].key, first.content!.items![1].key);
  assert.equal(merged.content?.items?.[3].key, second.content!.items![1].key);
  assert.equal(new Set(merged.content?.items?.map(item => item.key)).size, 5);
  assert.deepEqual(merged.content?.items?.map(item => item.value), ["same", "first", "same", "second", undefined]);
  assert.equal(merged.content?.items?.[2].taint, "untrusted");
  assert.equal(merged.content?.items?.[4].spill?.locator, "spill://item");
  assert.deepEqual(merged.content, replayed.content);
  assert.deepEqual(flowContentSchema.parse(JSON.parse(JSON.stringify(merged.content))), merged.content);
});

test("Step 1 payload: condition, code and AI judges forward typed payloads with route and verdict metadata", async () => {
  const input = snapshotWithContent(sourceNode, contentList([{ value: null }, "second"]));
  const ctx = { llm: { async *stream() {
    yield { type: "text-delta", index: 0, text: '{"branch":"pass","reason":"matched criteria","confidence":0.9}' };
  } } };
  const executors = judgeExecutors(ctx as never, async sources => sources.map(source => source.text).join("\n\n"));
  for (const type of ["condition", "code", "ai-judge"] as const) {
    const node = newFlowNode("flowspace/" + type, 0, 0);
    if (type === "condition") node.config = { ...node.config, branches: [{ id: "pass", label: "Passed", match: "all", rules: [{ field: "text", op: "contains", value: "second" }] }] };
    if (type === "code") node.config = { ...node.config, source: "input => input.content.dataType === 'list'" };
    if (type === "ai-judge") node.config = { ...node.config, provider: "fixture", model: "judge" };
    const result = completed(await executors[node.flowType!](node, step(node, [input]), signal()));
    assert.equal(result.route, "pass", type);
    assert.equal(result.source.content, input.content, type);
    assert.equal(result.source.meta?.route, "pass", type);
    assert.equal(input.meta, undefined);
    if (type === "ai-judge") {
      assert.equal(result.source.meta?.reason, "matched criteria");
      assert.equal(result.source.meta?.confidence, 0.9);
    }
  }
});

test("Step 1 payload: notice forwards its original main payload while recording its own notification text", async () => {
  const node = newFlowNode("flowspace/notice", 0, 0);
  node.config = { ...node.config, message: "Notification body" };
  const input = record();
  const notices: { text: string }[] = [];
  const result = completed(await noticeExecutor(notice => notices.push(notice))(node, step(node, [text("reference"), input], ["ref", "in"]), signal()));
  assert.equal(result.source, input);
  assert.equal(result.output, "Notification body");
  assert.equal(notices[0].text, "Notification body");
  assert.deepEqual(result.source.content?.value, { message: "hello", nested: [null] });
});

test("Step 1 payload: terminal parameters merge all continuation inputs and nonzero output carries exit metadata", async () => {
  const node = newFlowNode("flowspace/exec-terminal", 0, 0);
  node.config = { ...node.config, program: "fixture", parameters: [{ name: "input", source: "template", value: "{{input}}" }] };
  const doc = { ...emptyDocument(), nodes: [node] };
  const ctx = { get: (name: string) => name === "subprocess" ? {
    resolveExecutable: async () => "fixture",
    spawn: ({ argv }: { argv: string[] }) => {
      assert.deepEqual(argv, ["fixture", "left\n\nright"]);
      return { done: Promise.resolve({ exitCode: 7 }), collected: {
        stdout: { readFrom: () => ({ text: "partial output" }) }, stderr: { readFrom: () => ({ text: "stderr details" }) },
      } };
    },
  } : undefined };
  const operations = new OperationService(ctx as never, {} as never, () => doc, () => [], () => "/workspace", () => undefined);
  const result = completed(await operations.execute(node, step(node, [text("left"), text("reference"), { ...text("right"), taint: "untrusted" }], ["in", "ref", "in"]), signal()));
  assert.equal(result.route, "error");
  assert.equal(result.output, "partial output\nstderr details");
  assert.equal(result.source.content?.value, result.output);
  assert.equal(result.source.meta?.exitCode, 7);
  assert.match(result.source.meta?.error ?? "", /退出码 7/);
  assert.equal(result.source.meta?.mergedCount, 2);
  assert.equal(result.source.taint, "untrusted");
});

test("Step 1 payload: variable assignment receives the whole merged list", async () => {
  const variable = newFlowNode("flowspace/variable", 0, 0), assign = newFlowNode("flowspace/assign", 300, 0);
  variable.config = { name: "items", scope: "canvas", type: "list", initial: "[]" };
  assign.config = { ...assign.config, name: "items", operation: "set", inputValue: true };
  const doc = { ...emptyDocument(), nodes: [variable, assign] }, values = new Map<string, VariableRecord>();
  const table = { entries: () => values.entries(), get: (id: string) => values.get(id), put: async (id: string, value: VariableRecord) => { values.set(id, value); }, delete: async (id: string) => { values.delete(id); } };
  const store = new VariableStore(table as never, () => doc, () => [], () => {}, () => {});
  const first = snapshotWithContent(sourceNode, contentList(["one"])), second = snapshotWithContent(sourceNode, contentList(["two", null]));
  const result = completed(await store.assign(assign, step(assign, [first, text("reference"), second], ["in", "ref", "in"]), signal()));
  assert.deepEqual(store.reference(variable).content?.items?.map(item => item.value), ["one", "two", null]);
  assert.equal(result.source.meta?.mergedCount, 2);
  assign.config = { ...assign.config, value: '["configured"]' };
  await store.assign(assign, { ...step(assign, [text("reference")], ["ref"]), id: "without-input" }, signal());
  assert.deepEqual(store.reference(variable).content?.items?.map(item => item.value), ["configured"]);
});

test("Step 1 payload: human choice retains a record, and human scoring reviews all merged inputs", async () => {
  const results: Array<Exclude<ExecResult, { awaiting: unknown }>> = [];
  const gate = new HumanGateController({ runtime: {} as never, store: { changed: async () => {} } as never,
    isDisposed: () => false, schedule() {}, clearTimer() {}, execute() {}, finishExecStep: async (_run, _step, result) => { results.push(result); } });
  const choice = newFlowNode("flowspace/human-choice", 0, 0), input = record();
  const current = step(choice, [text("reference"), input], ["ref", "in"]);
  current.state = "awaiting"; current.human = { question: "Select", options: ["pass"] };
  await gate.answer(execution({ ...emptyDocument(), nodes: [choice] }, current), current.id, "pass");
  assert.deepEqual(results[0].source.content, input.content);
  assert.equal(results[0].source.meta?.route, "pass");
  const score = newFlowNode("flowspace/human-score", 0, 0);
  const source = await gate.humanSource(score, step(score, [snapshotWithContent(sourceNode, contentList(["one"])), snapshotWithContent(sourceNode, contentList(["two"]))], ["in", "in"]), { score: 5 });
  assert.deepEqual(source.content?.value, { score: 5, reviewed: ["one", "two"] });
  assert.equal(source.meta?.mergedCount, 2);
});

test("Step 1 payload: data and merge errors preserve original structured input and attach the reason", async () => {
  const input = record();
  const parse = newFlowNode("flowspace/parse", 0, 0);
  parse.config = { ...parse.config, mode: "code", code: { source: "() => { throw new Error('parse failed') }", timeoutMs: 1000 } };
  const parsed = await evaluateData({ llm: {} as never }, parse, [{ port: "in", source: input }], 100, signal());
  assert.equal(parsed.route, "error");
  assert.equal(parsed.source.content, input.content);
  assert.match(parsed.source.meta?.error ?? "", /parse failed/);
  const merge = newFlowNode("flowspace/merge-sort", 0, 0);
  merge.config = { ...merge.config, sortMode: "code", code: { source: "() => { throw new Error('sort failed') }", timeoutMs: 1000 } };
  const merged = completed(await mergeExecutor({ llm: {} as never })(merge, step(merge, [input]), signal()));
  assert.equal(merged.route, "error");
  assert.equal(merged.source.content, input.content);
  assert.match(merged.source.meta?.error ?? "", /sort failed/);
  merge.config = { ...merge.config, sortMode: "ai", ai: { provider: "fixture", model: "judge", instruction: "", threshold: 0,
    passDescription: "passed", failDescription: "failed" } };
  const rejected = completed(await mergeExecutor({ llm: { async *stream() {
    yield { type: "text-delta", index: 0, text: "invalid" };
  } } })(merge, step(merge, [input]), signal()));
  assert.equal(rejected.route, "error");
  assert.equal(rejected.source.content, input.content);
  assert.match(rejected.source.meta?.error ?? "", /连续两次/);
});

test("Step 1 payload: metadata additions preserve prior metadata and never mutate frozen snapshots", () => {
  const input = withSnapshotMeta(record(), { mergedCount: 2 });
  const output = withSnapshotMeta(input, { route: "error", error: "failure", exitCode: 3 });
  assert.deepEqual(JSON.parse(JSON.stringify(output)).meta, { mergedCount: 2, route: "error", error: "failure", exitCode: 3 });
  assert.deepEqual(input.meta, { mergedCount: 2 });
});
