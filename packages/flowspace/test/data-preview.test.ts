import test from "node:test";
import { emptyDocument, newNode, newFlowNode, newEdge } from "../src/core/document.ts";
import { createFanoutPair, staticFanoutContent, reconcileFanout } from "../src/core/fanout.ts";
import { contentList } from "../src/core/content.ts";
import { createStaticResolver } from "../src/core/nodes/data/preview.ts";
import assert from "node:assert/strict";
import { type FlowEdge, type ContextSnapshot, type FlowspaceRun } from "../src/types.ts";
import { previewDataNode } from "../src/host/dataPreview.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { mkdtemp, writeFile, unlink, rmdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { type ContentSpillTable, ContentSpills } from "../src/host/content.ts";
import { DshRuntime } from "../src/host/runtime.ts";
import { DataFileWatch } from "../src/host/dataFileWatch.ts";
import { type FsTarget } from "@deepseek-ai/dsh-fs";

test("static draft edits propagate across transforms into keyed lanes and never replace continuation delivery", () => {
  const doc = emptyDocument();
  const note = { ...newNode("note", 0, 0), text: "甲\n乙\n甲" };
  const split = newFlowNode("flowspace/split", 320, 0);
  const ref = { ...newEdge(note.id, split.id, "reference"), targetPort: "in" };
  doc.nodes.push(note, split);
  doc.edges.push(ref);
  const { fan } = createFanoutPair(doc, 720, 0, { sourceId: split.id });
  const wire = doc.edges.find(edge => edge.source === split.id && edge.target === fan.id)!;
  const initial = contentList(["甲", "乙", "甲"]);
  const resolver = createStaticResolver(doc);
  assert.deepEqual(resolver.output(split.id), { state: "ready", content: initial });
  assert.deepEqual(resolver.edge(wire.id), { state: "ready", content: initial });
  assert.deepEqual(staticFanoutContent(doc, fan.id), initial);
  reconcileFanout(doc, fan.id, initial.items!);
  const identity = new Map(doc.nodes.filter(n => n.generatedBy === fan.id).map(n => [n.itemKey, n.id]));
  note.text = "乙\n丙\n甲\n甲";
  const changed = staticFanoutContent(doc, fan.id)!;
  assert.deepEqual(changed.items?.map(item => item.value), ["乙", "丙", "甲", "甲"]);
  reconcileFanout(doc, fan.id, changed.items!);
  for (const n of doc.nodes.filter(n => n.generatedBy === fan.id)) if (identity.has(n.itemKey))
    assert.equal(n.id, identity.get(n.itemKey));
  assert.equal(wire.snapshotContent, undefined);
  assert.equal(staticFanoutContent({ ...doc, edges: [wire] }, fan.id), undefined);
  note.text = "";
  const empty = staticFanoutContent(doc, fan.id);
  assert.deepEqual(empty?.items, []);
  wire.source = newNode("agent", 0, 0).id;
  assert.equal(staticFanoutContent(doc, fan.id), undefined);
});

test("named-port previews mirror dispatch order and distinguish frozen references from live edits", () => {
  const doc = emptyDocument();
  const text = { ...newNode("note", 0, 0), text: "note" };
  const constant = newFlowNode("flowspace/constant", 0, 0);
  constant.config = { mode: "text", value: "static" };
  const tpl = newFlowNode("flowspace/template", 0, 0);
  tpl.config = { inputs: ["主动", "引用"], template: "{{主动}} + {{引用}}" };
  const ref: FlowEdge = { ...newEdge(text.id, tpl.id, "reference"), targetPort: "引用" };
  const cont = { ...newEdge(constant.id, tpl.id, "continuation"), targetPort: "主动" };
  doc.nodes = [text, constant, tpl]; doc.edges = [ref, cont];
  const a = createStaticResolver(doc);
  const inputs = a.inputs(tpl.id);
  assert.ok(inputs.state === "ready");
  assert.deepEqual(inputs.inputs.map(input => input.port), ["主动", "引用"]);
  assert.deepEqual(a.output(tpl.id), { state: "ready", content: { dataType: "text", value: "static + note" } });
  const original = a.signature(tpl.id);
  text.x += 600; doc.viewport.zoom = .4; doc.prefs = { theme: "light" };
  assert.equal(createStaticResolver(doc).signature(tpl.id), original);
  text.text = "edited";
  assert.notEqual(createStaticResolver(doc).signature(tpl.id), original);
  ref.snapshotText = "frozen";
  const frozen = createStaticResolver(doc).signature(tpl.id);
  text.text = "another edit";
  assert.equal(createStaticResolver(doc).signature(tpl.id), frozen);
  assert.deepEqual(createStaticResolver(doc).output(tpl.id), { state: "ready", content: { dataType: "text", value: "static + frozen" } });
  ref.snapshotText = "";
  const frozenEmpty = createStaticResolver(doc).signature(tpl.id);
  text.text = "live output must remain hidden";
  assert.equal(createStaticResolver(doc).signature(tpl.id), frozenEmpty);
  assert.deepEqual(createStaticResolver(doc).output(tpl.id), { state: "ready", content: { dataType: "text", value: "static + " } });
});

test("a display previews what its input wire carries, keeps its copy when unwired and waits behind an Agent", () => {
  const doc = emptyDocument();
  const note = { ...newNode("note", 0, 0), text: "甲\n乙" };
  const display = { ...newNode("display", 300, 0), text: "cached copy" };
  const split = newFlowNode("flowspace/split", 600, 0);
  const input = newEdge(note.id, display.id, "reference");
  doc.nodes = [note, display, split];
  doc.edges = [input, { ...newEdge(display.id, split.id, "reference"), targetPort: "in" }];
  assert.deepEqual(createStaticResolver(doc).output(display.id), { state: "ready", content: { dataType: "text", value: "甲\n乙" } });
  assert.deepEqual(createStaticResolver(doc).output(split.id), { state: "ready", content: contentList(["甲", "乙"]) });
  const { fan } = createFanoutPair(doc, 900, 0, { sourceId: display.id });
  assert.deepEqual(staticFanoutContent(doc, fan.id)?.items?.map(item => item.value), ["甲", "乙"]);
  Object.assign(input, { snapshotText: "frozen" });
  assert.deepEqual(createStaticResolver(doc).output(display.id), { state: "ready", content: { dataType: "text", value: "frozen" } });
  doc.edges = doc.edges.filter(edge => edge !== input);
  assert.deepEqual(createStaticResolver(doc).output(display.id), { state: "ready", content: { dataType: "text", value: "cached copy" } });
  const agent = newNode("agent", 0, 300);
  doc.nodes.push(agent);
  doc.edges.push(newEdge(agent.id, display.id, "reference"));
  assert.equal(createStaticResolver(doc).output(display.id).state, "dynamic");
  assert.equal(staticFanoutContent(doc, fan.id), undefined);
});

test("rules stop at model, code, dynamic or cyclic dependencies and accept explicit trial results", () => {
  const doc = emptyDocument();
  const note = { ...newNode("note", 0, 0), text: "a" };
  const split = newFlowNode("flowspace/split", 0, 0);
  const map = newFlowNode("flowspace/map", 0, 0);
  map.config!.mode = "ai";
  const end = newFlowNode("flowspace/join", 0, 0);
  const edges = [newEdge(note.id, split.id, "reference"), newEdge(split.id, map.id, "continuation"), newEdge(map.id, end.id, "continuation")];
  doc.nodes = [note, split, map, end]; doc.edges = [...edges];
  let result = createStaticResolver(doc).output(end.id);
  assert.ok(result.state === "needs-ai" && result.nodeId === map.id);
  assert.deepEqual(result.inputs[0].source.content, contentList(["a"]));
  map.config!.mode = "code";
  result = createStaticResolver(doc).output(end.id);
  assert.ok(result.state === "needs-code" && result.nodeId === map.id);
  assert.deepEqual(createStaticResolver(doc, { nodes: new Map([[map.id, contentList(["result"])]]) }).output(end.id),
    { state: "ready", content: { dataType: "text", value: "result" } });
  const agent = newNode("agent", 0, 0); doc.nodes.push(agent);
  doc.edges.push(newEdge(agent.id, end.id, "continuation"));
  assert.equal(createStaticResolver(doc).output(end.id).state, "dynamic");
  doc.edges = [...edges, newEdge(end.id, split.id, "continuation")];
  const cycle = createStaticResolver(doc);
  assert.equal(cycle.output(end.id).state, "dynamic");
  assert.equal(typeof cycle.signature(end.id), "string");
});

const signal = new AbortController().signal;

const noIO = {
  previewFile: async (): Promise<ContextSnapshot> => { throw new Error("unexpected file read"); },
  hydrateContent: async (source: ContextSnapshot) => source,
};

function mockModel() {
  const calls: { operation: string; item: unknown }[] = [];
  const ctx = { llm: { async *stream(options: { messages: { content: { text: string }[] }[] }) {
    const payload = JSON.parse(options.messages[0].content[0].text);
    calls.push(payload);
    yield { type: "text-delta", text: JSON.stringify({ value: { reviewed: payload.item } }) };
    yield { type: "usage", usage: { inputTokens: 3, outputTokens: 1 } };
    yield { type: "finish", reason: { kind: "stop" } };
  } } } as unknown as Parameters<typeof previewDataNode>[0];
  return { ctx, calls };
}

function mapNode(mode: "ai" | "code") {
  const node = newFlowNode("flowspace/map", 0, 0);
  node.config = { ...node.config, mode, ai: { provider: "fixture", model: "preview", instruction: "Review items" },
    code: { source: "input => ({ item:input.item, index:input.index })", timeoutMs: 1000 } };
  return node;
}

test("an AI dependency is never invoked by another preview, including when its consumer requests a trial", async () => {
  const { ctx, calls } = mockModel(), doc = emptyDocument();
  const constant = newFlowNode("flowspace/constant", 0, 0), upstream = mapNode("ai"), target = mapNode("ai");
  const passiveCode = mapNode("code");
  constant.config = { mode: "list", value: '["live"]' };
  doc.nodes = [constant, upstream, target, passiveCode];
  doc.edges = [newEdge(constant.id, upstream.id, "continuation"), newEdge(upstream.id, target.id, "continuation"),
    newEdge(upstream.id, passiveCode.id, "continuation")];
  assert.equal((await previewDataNode(ctx, noIO, doc, [], { nodeId: target.id, tryModel: true }, signal)).state, "waiting");
  assert.equal((await previewDataNode(ctx, noIO, doc, [], { nodeId: passiveCode.id, tryModel: true }, signal)).state, "waiting");
  assert.equal(calls.length, 0);
  const frozen = snapshotWithContent(upstream, contentList(["captured"], 2, ["old-item"]));
  const run = { graph: structuredClone({ nodes: doc.nodes, edges: doc.edges }),
    steps: [{ nodeId: target.id, state: "completed", createdAt: 10, sources: [frozen], sourcePorts: ["in"] }],
    accumulators: [{ nodeId: "unused", content: contentList(["original"]) }] } as FlowspaceRun;
  const saved = structuredClone(run);
  const trial = await previewDataNode(ctx, noIO, doc, [run], { nodeId: target.id, tryModel: true }, signal);
  assert.deepEqual(trial.lines.map(line => JSON.parse(line)), [{ reviewed: "captured" }]);
  assert.equal(calls.length, 1);
  assert.deepEqual(run, saved);
  const newSource = newNode("agent", 0, 0, "Different source");
  doc.nodes.push(newSource);
  doc.edges.find(edge => edge.target === target.id)!.source = newSource.id;
  assert.equal((await previewDataNode(ctx, noIO, doc, [run], { nodeId: target.id, tryModel: true }, signal)).state, "waiting");
  assert.equal(calls.length, 1);
});

test("static file preview reads the same complete input once, returns bounded rows and writes no spill or Session", async t => {
  const { ctx, calls } = mockModel(), doc = emptyDocument();
  const cwd = await mkdtemp(join(tmpdir(), "flowspace-preview-"));
  const lines = ["x".repeat(70000), ...Array.from({ length: 8 }, (_, i) => `row-${i + 2}`)];
  await writeFile(join(cwd, "guide.txt"), lines.join("\n"));
  t.after(async () => { await unlink(join(cwd, "guide.txt")); await rmdir(cwd); });
  const file = { ...newNode("file", 0, 0), cwd, selectedItems: ["guide.txt"] };
  const split = newFlowNode("flowspace/split", 400, 0);
  doc.settings.listLimit = 8;
  doc.nodes = [file, split];
  doc.edges = [newEdge(file.id, split.id, "reference")];
  let reads = 0;
  const table: ContentSpillTable = { get: () => undefined, entries: () => new Map().entries(), put: async () => { throw new Error("preview wrote a spill"); } };
  const runtime = new DshRuntime({} as never, () => undefined, {} as never, new Map(), table, () => 8,
    async (path, folder) => { reads++; return readFile(join(folder!, path), "utf8"); });
  const preview = await previewDataNode(ctx, runtime, doc, [], { nodeId: split.id }, signal);
  assert.equal(preview.state, "ready");
  assert.equal(preview.count, 8);
  assert.equal(preview.remaining, 2);
  assert.equal(preview.originalCount, 9);
  assert.equal(preview.lines.length, 6);
  assert.ok(preview.lines[0].length <= 512);
  assert.equal(preview.lines[5], "row-6");
  assert.equal(reads, 1);
  assert.equal(calls.length, 0);
});

test("frozen spill-only text is fully restored before parsing and unregistered locators produce a bounded error", async () => {
  const { ctx, calls } = mockModel(), doc = emptyDocument();
  const note = newNode("note", 0, 0), split = newFlowNode("flowspace/split", 0, 0);
  const key = "fixture:known";
  const row = { locator: key, encoding: "text", preview: "partial", bytes: 30, retrievalHint: "" };
  const records = new Map([["known", row]]);
  const spills = new ContentSpills({ fs: { resolve: async () => key, readText: async () => "complete\nsecond" } } as never, {
    get: () => undefined, entries: () => records.entries() as ReturnType<ContentSpillTable["entries"]>,
    put: async () => { throw new Error("unexpected spill"); },
  });
  doc.nodes = [note, split];
  const edge = { ...newEdge(note.id, split.id, "reference"), snapshotContent: {
    dataType: "text" as const, spill: { locator: key, preview: "partial", bytes: 30 },
  } };
  doc.edges = [edge];
  const runtime = { ...noIO, hydrateContent: (source: ContextSnapshot) => spills.hydrate(source) };
  assert.deepEqual((await previewDataNode(ctx, runtime, doc, [], { nodeId: split.id }, signal)).lines, ["complete", "second"]);
  edge.snapshotContent.spill.locator = "missing";
  const error = await previewDataNode(ctx, runtime, doc, [], { nodeId: split.id }, signal);
  assert.equal(error.state, "error");
  assert.match(error.message!, /spill/);
  assert.equal(calls.length, 0);
});

const target = (path: string): FsTarget => ({ displayPath: path, targetKey: path as FsTarget["targetKey"] });

const tick = () => new Promise<void>(resolve => queueMicrotask(resolve));

function fixture() {
  const doc = emptyDocument();
  const a = { ...newNode("file", 0, 0), selectedItems: ["same.md"], cwd: "/project" };
  const b = { ...newNode("file", 0, 0), selectedItems: ["./same.md"], cwd: "/project" };
  const split = newFlowNode("flowspace/split", 300, 0);
  const first = newEdge(a.id, split.id, "reference"), second = newEdge(b.id, split.id, "reference");
  doc.nodes = [a, b, split];
  doc.edges = [first, second];
  return { doc, a, b, split, first, second };
}

test("edits and restores share checked paths across file nodes, notify their current owners, and dispose exact watches", async () => {
  const { doc, a, b, split, first, second } = fixture();
  const checked: string[] = [], opened: string[] = [], closed: string[] = [], messages: string[][] = [];
  const listeners = new Map<string, (error?: Error) => void>();
  const watch = new DataFileWatch({ watch: async (file, changed) => {
    opened.push(file.displayPath); listeners.set(file.displayPath, changed);
    return async () => { closed.push(file.displayPath); };
  } }, async (path, cwd) => {
    assert.equal(cwd, "/project"); checked.push(path);
    return target(path.replace(/^\.\//, ""));
  }, ids => messages.push(ids));
  await watch.sync(doc);
  assert.deepEqual(opened, ["same.md"]);
  await watch.sync({ ...doc, viewport: { x: 400, y: 200, zoom: .4 } });
  assert.deepEqual(checked, ["same.md", "./same.md"]);
  const old = listeners.get("same.md")!;
  old(); old(); await tick();
  assert.deepEqual(messages, [[a.id, b.id]]);
  b.selectedItems = ["next.md"];
  await watch.sync(doc);
  assert.deepEqual(opened, ["same.md", "next.md"]);
  old(); listeners.get("next.md")!(); await tick();
  assert.deepEqual(messages[1], [a.id, b.id]);
  const frozen = { ...first, snapshotText: "archived" };
  const listTarget = newFlowNode("flowspace/dedupe", 350, 0);
  const generated = { ...newEdge(a.id, split.id, "reference"), generatedBy: "fan" };
  doc.nodes.push(listTarget);
  doc.edges = [frozen, generated, newEdge(b.id, listTarget.id, "reference")];
  await watch.sync(doc);
  old(); await tick();
  assert.equal(messages.length, 2);
  assert.deepEqual(closed, ["same.md", "next.md"]);
  doc.edges = [first, second];
  await watch.sync(doc);
  assert.deepEqual(opened.slice(-2), ["same.md", "next.md"]);
  const restored = listeners.get("same.md")!;
  await watch.dispose(); restored(); await tick();
  assert.equal(messages.length, 2);
  assert.deepEqual(closed, opened);
});

test("superseded or disposed asynchronous setup closes returned handles and discards stale events", async () => {
  const { doc, a, first } = fixture();
  doc.edges = [first];
  const entered = Promise.withResolvers<void>(), delayed = Promise.withResolvers<void>();
  const closed: string[] = [], messages: string[][] = [];
  const callbacks = new Map<string, () => void>();
  const watcher = new DataFileWatch({ watch: async (file, changed) => {
    callbacks.set(file.displayPath, changed);
    if (file.displayPath === "same.md") { entered.resolve(); await delayed.promise; }
    return async () => { closed.push(file.displayPath); };
  } }, async name => target(name), ids => messages.push(ids));
  const firstSync = watcher.sync(doc);
  await entered.promise;
  a.selectedItems = ["final.md"];
  const latest = watcher.sync(doc);
  callbacks.get("same.md")!(); delayed.resolve();
  await Promise.all([firstSync, latest]);
  assert.deepEqual(closed, ["same.md"]);
  callbacks.get("same.md")!(); callbacks.get("final.md")!(); await tick();
  assert.deepEqual(messages, [[a.id]]);
  await watcher.dispose();
  assert.deepEqual(closed, ["same.md", "final.md"]);
});
