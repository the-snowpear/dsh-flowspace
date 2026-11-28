import test from "node:test";
import { transformData, type DataInput, dataItems } from "../src/core/nodes/data/index.ts";
import { type JsonObject, type FlowContent, type JsonValue, type RunStep, type ContextSnapshot, type FlowNode, type FlowspaceDocument, type FlowspaceRun, type VariableRecord } from "../src/types.ts";
import { newFlowNode, emptyDocument, newNode, newEdge } from "../src/core/document.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import assert from "node:assert/strict";
import { contentList } from "../src/core/content.ts";
import { portsOf } from "../src/core/nodes/registry.ts";
import { runDataCode } from "../src/host/nodes/judge/code.ts";
import { evaluateData, dataExecutor } from "../src/host/nodes/data.ts";
import { type RuntimeAdapter, Scheduler } from "../src/core/scheduler.ts";
import { pathValues, extractValues } from "../src/core/nodes/data/text.ts";
import { dataDescriptors } from "../src/core/nodes/data/descriptors.ts";
import { dict } from "../src/client/i18n.ts";
import { z } from "zod";
import { visibleDataFields } from "../src/client/nodes/dataForm.ts";
import { VariableStore } from "../src/host/variables.ts";
import { type KvTable } from "@deepseek-ai/dsh-storage-domain";

const root = { id: "source", title: "Source" };

const input = (content: FlowContent, port = "in"): DataInput => ({ port, source: snapshotWithContent(root, content, 0) });

const textInput = (value: string, port = "in") => input({ dataType: "text", value }, port);

function configured(slug: string, config: JsonObject = {}) {
  const node = newFlowNode("flowspace/" + slug, 0, 0);
  node.config = { ...node.config, ...config };
  return node;
}

const values = (result: FlowContent) => result.items!.map(item => item.value);

test("line split, structured JSON path and context parsing respect source order, nulls and the configured limit", () => {
  const result = transformData(configured("split"), [textInput("甲\n甲\n乙\n")], 2);
  assert.deepEqual(values(result), ["甲", "甲"]);
  assert.equal(new Set(result.items!.map(item => item.key)).size, 2);
  assert.equal(result.originalCount, 3);
  const record = input({ dataType: "record", value: { tasks: [null, { text: "内容" }] } });
  record.source.text = "# Human-readable details";
  assert.deepEqual(values(transformData(configured("extract", { mode: "json-path", path: "$.tasks[*]" }), [record])),
    [null, { text: "内容" }]);
  assert.deepEqual(values(transformData(configured("parse", { kind: "todos" }),
    [textInput("- [ ] 未完成\n- [x] 已完成\nTODO: 复核")])), ["未完成", "复核"]);
});

test("constants parse multiline text or nested JSON; joins support delimiters, numbered lists and item templates", () => {
  assert.equal(transformData(configured("constant", { value: " literal " }), []).value, " literal ");
  const list = transformData(configured("constant", { mode: "list", value: '[null,{"name":"A","field":["一"]},"$&"]' }), []);
  assert.deepEqual(values(list), [null, { name: "A", field: ["一"] }, "$&"]);
  assert.deepEqual(values(transformData(configured("constant", { mode: "list", value: "甲\r\n 乙\n甲" }), [])), ["甲", "乙", "甲"]);
  assert.equal(transformData(configured("join", { delimiter: " / " }), [input(contentList(["一", "二"]))]).value, "一 / 二");
  assert.equal(transformData(configured("join", { mode: "numbered" }), [input(contentList(["一", "二"]))]).value, "1. 一\n2. 二");
  const joined = transformData(configured("join", { mode: "template", template: "{{n}}={{item.name}}", delimiter: " | " }),
    [input(contentList([{ name: "一" }, { name: "$&" }]))]);
  assert.equal(joined.value, "1=一 | 2=$&");
});

test("named template ports bind by ID independent of edge arrival order and preserve record paths", () => {
  const node = configured("template", { inputs: ["资料", "标题", "资料.别名"],
    template: "{{标题}}／{{资料.rows[0].text}}／{{资料.别名}}" });
  assert.deepEqual(portsOf(node).filter(port => port.direction === "in" && port.role === "reference").map(port => port.id),
    ["资料", "标题", "资料.别名"]);
  const inputs = [textInput("简报", "标题"), textInput("另名", "资料.别名"),
    input({ dataType: "record", value: { rows: [{ text: "$1" }] } }, "资料")];
  assert.equal(transformData(node, inputs).value, "简报／$1／另名");
  assert.equal(transformData(node, [...inputs].reverse()).value, "简报／$1／另名");
});

test("mapping and filtering keep native keys; stable sorting puts missing fields last and leaves source untouched", () => {
  const original: JsonValue[] = [{ text: "z", score: 2 }, { text: "a", score: 3 }, { text: "b", score: 2 }, { text: "missing" }];
  const keys = ["c-z", "c-a", "c-b", "c-m"];
  const source = input(contentList(original, 100, keys));
  const mapped = transformData(configured("map", { template: "{{index}}:{{text}}/{{item.score}}" }), [source]);
  assert.deepEqual(mapped.items!.map(item => [item.key, item.value]), [
    ["c-z", "0:z/2"], ["c-a", "1:a/3"], ["c-b", "2:b/2"], ["c-m", "3:missing/"],
  ]);
  const rules = { match: "all", rules: [{ field: "json", path: "score", op: "gt", value: "2" }] };
  assert.deepEqual(transformData(configured("filter", { condition: rules }), [source]).items!.map(item => item.key), ["c-a"]);
  assert.deepEqual(transformData(configured("sort", { path: "score", order: "desc" }), [source]).items!.map(item => item.key),
    ["c-a", "c-z", "c-b", "c-m"]);
  assert.deepEqual(transformData(configured("sort", { mode: "rule", condition: rules }), [source]).items!.map(item => item.key),
    ["c-a", "c-z", "c-b", "c-m"]);
  assert.deepEqual(source.source.content!.items!.map(item => item.key), keys);
});

test("deduplication uses JSON value equality, optional normalization, and retains the first native key", () => {
  const source = input(contentList([{ b: 1, a: " X　Y " }, { a: "x y", b: 1 }, { a: " X　Y ", b: 1 }, 1, "1", null, null],
    10, ["first", "second", "third", "num", "str", "null", "duplicate-null"]));
  assert.deepEqual(transformData(configured("dedupe"), [source]).items!.map(item => item.key), ["first", "second", "num", "str", "null"]);
  assert.deepEqual(transformData(configured("dedupe", { mode: "normalized" }), [source]).items!.map(item => item.key),
    ["first", "num", "str", "null"]);
});

test("accumulation appends repeated native keys without collisions and carries source truncation counts", () => {
  const a = input(contentList(["a", "b"], 2, ["card-id", 'repeat:["card-id",2]']));
  const b = input(contentList(["b", "c", "d"], 2, ["card-id", "new", "truncated"]));
  const accumulator = configured("accumulate");
  const first = transformData(accumulator, [a], 6);
  const second = transformData(accumulator, [b], 6, first);
  const third = transformData(accumulator, [b], 6, second);
  assert.deepEqual(values(third), ["a", "b", "b", "c", "b", "c"]);
  assert.equal(third.originalCount, 8);
  assert.equal(new Set(third.items!.map(item => item.key)).size, 6);
  assert.deepEqual(third.items!.slice(0, 2), first.items);
  assert.deepEqual(values(transformData(accumulator, [b], 6)), ["b", "c"]);
  assert.equal(dataItems([a, b], 1).originalCount, 5);
  assert.equal(transformData(configured("join"), [b], 1).originalCount, 3);
});

const signal = new AbortController().signal;

const source = snapshotWithContent({ id: "source", title: "Records" },
  contentList([null, { values: ["雪\u0000", null] }], 3, ["alpha", "beta"]));

const inputs = [{ port: "in", source }];

type Model = Parameters<typeof evaluateData>[0];

type Stream = Model["llm"]["stream"];

function fakeStream(complete: (payload: JsonObject) => string): Model {
  const stream = async function* (options: Parameters<Stream>[0]) {
    assert.equal(options.purpose, "flowspace-transform");
    const message = options.messages[0].content[0];
    assert.equal(message.type, "text");
    const payload = JSON.parse(message.text);
    yield { type: "text-delta", text: complete(payload) };
    yield { type: "usage", usage: { inputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1, outputTokens: 3 } };
    yield { type: "finish", reason: { kind: "stop" } };
  };
  return { llm: { stream: stream as Stream } };
}

function dataExecutorConfigured(kind: string, mode: "ai" | "code", script = "(input) => input.item") {
  const node = newFlowNode(`flowspace/${kind}`, 0, 0);
  node.config = { ...node.config, mode, ai: { provider: "fixture", model: "cpu", instruction: "Inspect items" },
    code: { source: script, timeoutMs: 1000 } };
  return node;
}

test("QuickJS transforms return lossless JSON for an ordered batch and reject lossy return values", async () => {
  const values = await runDataCode("(input) => ({ i:input.index, nested:[input.item,null] })",
    [{ ...source, index: 0, item: false }, { ...source, index: 1, item: { s: "\u0000\ud800" } }], 500, signal);
  assert.deepEqual(values, [{ i: 0, nested: [false, null] }, { i: 1, nested: [{ s: "\u0000\ud800" }, null] }]);
  for (const body of ["undefined", "NaN", "({bad:undefined})", "[,1]", "new Date(0)", "({toJSON(){return 1}})",
    "(()=>{const o={};o.loop=o;return o})()", "Object.assign([1],{extra:0})",
    "Object.defineProperty({},'hidden',{value:1})", "Promise.resolve(1)", "(()=>{})"]) {
    await assert.rejects(runDataCode(`() => ${body}`, [source], 500, signal));
  }
});

test("item-level AI requests retain keys, cumulative native usage and the successful prefix on malformed output", async () => {
  const ai = dataExecutorConfigured("map", "ai");
  const ctx = fakeStream(payload => JSON.stringify({ value: [payload.item, "checked"] }));
  const result = await evaluateData(ctx, ai, inputs, 10, signal);
  assert.deepEqual(result.dataCalls?.map(call => [call.itemKey, call.index, call.inputTokens, call.outputTokens, call.provider, call.model]), [
    ["alpha", 0, 8, 3, "fixture", "cpu"], ["beta", 1, 8, 3, "fixture", "cpu"],
  ]);
  assert.deepEqual(result.telemetry, { inputTokens: 16, outputTokens: 6, stepCount: 2 });
  assert.deepEqual(result.source.content?.items?.map(item => item.key), ["alpha", "beta"]);
  const failure = await evaluateData(fakeStream(payload => payload.index === 0 ? '{"value":null}' : "broken"), ai, inputs, 10, signal);
  assert.equal(failure.route, "error");
  assert.equal(failure.dataCalls?.length, 2);
  assert.match(failure.dataCalls![1].error!, /JSON/);
  assert.equal(failure.dataCalls![0].error, undefined);
  assert.equal(failure.telemetry?.outputTokens, 6);
});

test("concurrent streamed appends commit once in admission order and isolate each run's accumulator", async () => {
  const doc = emptyDocument(), a = newNode("agent", 0, 0, "A"), b = newNode("agent", 0, 300, "B");
  a.instruction = b.instruction = "Emit";
  const acc = newFlowNode("flowspace/accumulate", 420, 0);
  doc.nodes = [a, b, acc];
  doc.edges = [a, b].map(node => ({ ...newEdge(node.id, acc.id, "continuation"), emitMode: "stream" }));
  const sent: RunStep[] = [], noopModel = fakeStream(() => { throw new Error("unexpected model call"); });
  const plain = (node: typeof a, text: string): ContextSnapshot => snapshotWithContent(node, { dataType: "text", value: text });
  const runtime: RuntimeAdapter = {
    ensure: async node => `session-${node.id}`, send: async step => { sent.push(step); }, cancel: async () => {},
    reference: async node => plain(node, node.text), capture: async (node, _mode, _seq, output = "") => plain(node, output),
    execute: dataExecutor(noopModel),
  };
  const store = { document: () => doc, changed: async () => {}, submitted: async () => {}, bound: async () => {} };
  const scheduler = new Scheduler(runtime, store);
  await scheduler.start({ kind: "single", nodeIds: [a.id] });
  await scheduler.start({ kind: "single", nodeIds: [b.id] });
  for (const step of sent) await scheduler.claim(step.requestId, 1);
  await Promise.all([
    scheduler.emit(sent[0].sessionId!, "a1", ["first"], signal), scheduler.emit(sent[1].sessionId!, "b1", [null], signal),
    scheduler.emit(sent[0].sessionId!, "a2", ["second"], signal), scheduler.emit(sent[0].sessionId!, "a2", ["second"], signal),
  ]);
  for (const step of sent) await scheduler.finish(step.sessionId!, 1, "completed", 5, "done");
  await scheduler.transact(async () => {});
  const [first, second] = scheduler.runs;
  assert.deepEqual(first.steps.filter(s => s.nodeId === acc.id).map(s => s.outputContent!.items!.map(item => item.value)),
    [["first"], ["first", "second"]]);
  assert.deepEqual(second.accumulators![0].content.items!.map(item => item.value), [null]);
  assert.deepEqual(first.accumulators![0].content.items!.map(item => item.value), ["first", "second"]);
  const reopened = new Scheduler(runtime, store, structuredClone(scheduler.runs));
  await reopened.recover();
  assert.deepEqual(reopened.runs.map(r => r.accumulators), scheduler.runs.map(r => r.accumulators));
});

const markdown = ["序言", "# 星图", "条目 A", "## 日期", "条目 B", "~~~ts", "# code", "~~~", "# 对照表", "条目 C"].join("\n");

test("extract keeps JSON values typed and respects Markdown section depth", () => {
  const record = { items: [{ "a.b": null }, { "a.b": [0, false] }] };
  assert.deepEqual(pathValues(record, "$.items[*]['a.b']"), [null, [0, false]]);
  assert.deepEqual(pathValues(record, "items[1][\"a.b\"][0]"), [0]);
  assert.deepEqual(pathValues(record, "$.missing"), []);
  assert.deepEqual(pathValues(record, "$.constructor"), []);
  assert.throws(() => pathValues(record, "$.items[no]"), /下标/);
  assert.deepEqual(extractValues({ mode: "json-path", path: "$.items[*][\"a.b\"]" },
    "~~~json\n" + JSON.stringify(record) + "\n~~~"), [null, [0, false]]);
  assert.deepEqual(extractValues({ mode: "heading", heading: "星图" }, markdown), ["条目 A\n## 日期\n条目 B\n~~~ts\n# code\n~~~"]);
  assert.deepEqual(extractValues({ mode: "regex", pattern: "(?<key>[A-Z]):(\\d+)" }, "A:1 B:2"), [{ key: "A" }, { key: "B" }]);
});

test("each data operation exposes the fields and localized mode choices supported by its descriptor", () => {
  for (const descriptor of dataDescriptors) {
    assert.ok(dict[descriptor.titleKey]?.every(Boolean) && dict[descriptor.descKey]?.every(Boolean));
    const schema = z.toJSONSchema(descriptor.configSchema) as { properties: Record<string, { enum?: string[] }> };
    for (const mode of schema.properties.mode?.enum ?? [""]) {
      const fields = visibleDataFields(descriptor.flowType, { ...descriptor.defaultConfig, mode });
      assert.ok(fields?.every(field => Object.hasOwn(schema.properties, field)), descriptor.flowType + "/" + mode);
      if (mode) assert.ok(dict["flow_data_choice_" + mode]?.every(Boolean), mode);
    }
  }
  assert.deepEqual(visibleDataFields("flowspace/join", { mode: "template" }), ["mode","delimiter","template"]);
  assert.deepEqual(visibleDataFields("flowspace/map", { mode: "ai" }), ["mode","ai"]);
  assert.deepEqual(visibleDataFields("flowspace/map", { mode: "code" }), ["mode","code"]);
  assert.deepEqual(visibleDataFields("flowspace/template", {}), ["inputs","template"]);
  assert.equal(visibleDataFields("vendor/custom-data", {}), undefined);
});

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
