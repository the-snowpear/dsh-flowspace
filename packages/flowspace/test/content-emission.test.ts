import test, { type TestContext } from "node:test";
import { contentList, textOfContent, DEFAULT_LIST_LIMIT } from "../src/core/content.ts";
import assert from "node:assert/strict";
import { type SaveTextSpill } from "@deepseek-ai/dsh-spill";
import { type ContentSpillTable, ContentSpills, MAX_INLINE_CONTEXT_BYTES } from "../src/host/content.ts";
import { type Context } from "@deepseek-ai/cordis";
import { type ContextSnapshot, type RunStep, type FlowEdge, type JsonValue } from "../src/types.ts";
import { newFlowNode, newNode, newEdge, emptyDocument } from "../src/core/document.ts";
import { DshRuntime } from "../src/host/runtime.ts";
import { boardContent } from "../src/core/board.ts";
import { builtinTemplates, contentFlowTemplateId, instantiateTemplate } from "../src/client/templates.ts";
import { tFor } from "../src/client/i18n.ts";
import { fanoutPair, staticFanoutContent } from "../src/core/fanout.ts";
import { checkDocument, documentSchema } from "../src/host/storage.ts";
import { registerDescriptor } from "../src/core/nodes/registry.ts";
import { z } from "zod";
import { type RuntimeAdapter, type SchedulerStore, Scheduler } from "../src/core/scheduler.ts";
import { stampGeneratedBatch, mergePendingGeneration } from "../src/core/generation.ts";

test("list snapshots freeze nested JSON and report the starting count on truncation", () => {
  const record = { nested: [false, null, ["汉字"]] };
  const list = contentList([record, [], null], 2);
  record.nested.pop();
  assert.deepEqual(list.items!.map(item => item.value), [{ nested: [false, null, ["汉字"]] }, []]);
  assert.equal(list.originalCount, 3);
  assert.deepEqual(JSON.parse(textOfContent(list)), [{ nested: [false, null, ["汉字"]] }, []]);
  assert.equal(contentList([]).originalCount, undefined);
  const capped = contentList(Array.from({ length: 1002 }, (_, i) => i));
  assert.equal(capped.items!.length, DEFAULT_LIST_LIMIT);
  assert.equal(capped.originalCount, 1002);
});

const sample = (text: string): ContextSnapshot => ({
  kind: "text", id: "snapshot", sourceNodeId: "board", title: "展品", text, capturedAt: 1,
});

function spillFixture() {
  const writes: SaveTextSpill[] = [];
  const files = new Map<string, string>();
  const records = new Map<string, NonNullable<ReturnType<ContentSpillTable["get"]>>>();
  const table: ContentSpillTable = {
    get: id => records.get(id), entries: () => records.entries(), put: async (id, row) => { records.set(id, row); },
  };
  const ctx = {
    fs: { resolve: async (locator: string) => locator, readText: async (locator: string) => files.get(locator) },
    get: () => ({ saveText: async (input: SaveTextSpill) => {
      writes.push(input);
      const locator = `fixture:${writes.length}`;
      files.set(locator, input.content);
      return { locator, bytes: Buffer.byteLength(input.content, "utf8"), retrievalHint: "Read the saved item" };
    } }),
  } as unknown as Context;
  return { writes, ctx, table };
}

test("individual spills preserve exact text and nested JSON through restarts and pure Host execution", async () => {
  const { ctx, table, writes } = spillFixture();
  const spills = new ContentSpills(ctx, table);
  const atLimit = "a".repeat(MAX_INLINE_CONTEXT_BYTES);
  const large = "展".repeat(22000);
  const record = { original: [large, null, { note: "完整" }] };
  const input = { ...sample(large), content: contentList([atLimit, record, null], 3, ["small", "big", "null"]) };
  const stored = await spills.freeze(input, 3);
  assert.equal(writes.length, 2);
  assert.equal(stored.content!.items![0].value, atLimit);
  assert.equal(stored.content!.items![1].value, undefined);
  assert.ok(stored.content!.items![1].spill);
  assert.deepEqual(stored.content!.items![2], { key: "null", value: null });
  assert.equal(stored.text.includes(large), false);
  assert.match(stored.text, /完整内容：fixture:2/);
  const reloaded = JSON.parse(JSON.stringify(stored)) as ContextSnapshot;
  assert.deepEqual(await new ContentSpills(ctx, table).hydrate(reloaded), input);
  const flow = newFlowNode("flowspace/condition", 0, 0);
  const runtime = new DshRuntime(ctx, () => flow, {} as never, new Map([
    [flow.flowType!, async (_node, step) => {
      assert.deepEqual(step.sources[0], input);
      return { route: "pass", output: "passed", source: step.sources[0] };
    }],
  ]), table);
  const result = await runtime.execute(flow, { sources: [reloaded] } as RunStep, new AbortController().signal);
  assert.ok("source" in result);
  assert.equal(result.source, reloaded);
  assert.equal(writes.length, 2);
  assert.equal(await runtime.contextText([reloaded]), large);
  const nativeContext = await runtime.contextText([reloaded], "recipient");
  assert.match(nativeContext, /完整内容：fixture:2/);
  assert.match(nativeContext, /Read the saved item/);
  assert.ok(Buffer.byteLength(nativeContext, "utf8") < MAX_INLINE_CONTEXT_BYTES);
});

test("frozen board and file references retain their native rendering, stable origin and configured limit", async () => {
  const { ctx, table } = spillFixture();
  const board = newNode("board", 0, 0);
  board.columns = [{ id: "todo", name: "待办", role: "todo", cards: [
    { id: "a", text: "A" }, { id: "b", text: "B" }, { id: "c", text: "C", done: true },
  ] }];
  board.selectedItems = ["b", "c"];
  const runtime = new DshRuntime(ctx, id => id === board.id ? board : undefined, {} as never, new Map(), table, () => 1);
  const source = await runtime.reference(board);
  assert.deepEqual(source.content!.items!.map(item => item.key), ["b"]);
  assert.equal(source.content!.originalCount, 2);
  assert.equal(source.text, "## [待办]\n- [ ] B");
  board.boardSettings = { refScope: "open-only" };
  assert.deepEqual(boardContent(board)?.items?.map(item => item.key), ["a", "b"]);
  const edge = newEdge(board.id, "recipient", "reference");
  const card = await runtime.reference(board, { ...edge, sourceItemKey: "c" });
  assert.deepEqual(card.content, { dataType: "record", value: { id: "c", text: "C", done: true, columnId: "todo", column: "待办" } });
  const frozen = await runtime.reference(board, { ...edge,
    snapshotContent: contentList([{ nested: [null] }, "discard"], 2), snapshotText: "manual preview",
  });
  assert.equal(frozen.content!.originalCount, 2);
  assert.deepEqual(frozen.content!.items!.map(item => item.value), [{ nested: [null] }]);
  assert.equal(frozen.text, '[{"nested":[null]}]');
  const file = newNode("file", 0, 0);
  const empty = await runtime.reference(file);
  assert.deepEqual(empty.content, { dataType: "file", value: [] });
  assert.match(empty.text, /未配置/);
});

test("the bilingual content template has stable slots and three static draft items in each independent copy", () => {
  for (const locale of ["zh", "en"] as const) {
    const template = () => builtinTemplates(locale).find(t => t.id === contentFlowTemplateId)!;
    const builtin = template();
    assert.deepEqual(template(), builtin);
    assert.equal(builtin.nodes.filter(node => node.generatedBy || node.sessionId).length, 0);
    const doc = emptyDocument();
    for (const offset of [0, 2200]) {
      const group = instantiateTemplate(doc, builtin, offset, 0, tFor(locale, builtin.title));
      const laneGroup = doc.nodes.find(node => node.parentId === group.id && node.fanout)!;
      const pair = fanoutPair(doc, laneGroup.fanout!.fanId)!;
      assert.equal(pair.merge.parentId, laneGroup.id);
      const master = doc.nodes.find(node => node.masterOf === pair.fan.id)!;
      assert.equal(master.templateSlotId, "slot-content-master");
      const items = staticFanoutContent(doc, pair.fan.id)!.items!;
      assert.equal(items.length, 3);
      assert.equal(items[0].value, locale === "en" ? "Mechanical star chart" : "机械星图");
    }
    checkDocument(documentSchema.parse(doc));
  }
});

function setup(t: TestContext, formats: ["list" | "record", "stream" | "end"][], cap = 1000) {
  const doc = emptyDocument();
  doc.settings.listLimit = cap;
  const producer = { ...newNode("agent", 0, 0), title: "producer", instruction: "items", draft: "items" };
  doc.nodes.push(producer);
  const calls: RunStep[] = [];
  for (const [i, [dataType, mode]] of formats.entries()) {
    const flowType = `fixture/emission-${i}-${dataType}`;
    t.after(registerDescriptor({
      flowType, version: 1, family: "data", icon: "braces", titleKey: "flow_node", descKey: "flow_node",
      size: { compact: [256, 96], full: [312, 200] }, configSchema: z.object({}), defaultConfig: {},
      capabilities: {}, quickCreate: { canvas: true }, experimental: true,
      ports: () => [{ id: "in", role: "continuation", direction: "in", dataType }],
    }));
    const target = newFlowNode(flowType, 400, i * 200);
    doc.nodes.push(target);
    const edge: FlowEdge = { ...newEdge(producer.id, target.id, "continuation"), emitMode: mode, trigger: "confirm" };
    doc.edges.push(edge);
  }
  const runtime: RuntimeAdapter = {
    ensure: async node => `session-${node.id}`,
    send: async step => { calls.push(structuredClone(step)); },
    capture: async (node, mode, seq, output) => ({
      id: "capture", kind: mode, sourceNodeId: node.id, title: node.title, seq, capturedAt: 3, text: output ?? "",
    }),
    reference: async node => ({ id: "ref", kind: "text", sourceNodeId: node.id, title: node.title, capturedAt: 2, text: node.text }),
    cancel: async () => {},
    execute: async (_node, step) => ({ route: "out", output: "ok", source: step.sources[0] }),
  };
  const store: SchedulerStore = {
    document: () => doc, changed: async () => {}, submitted: async () => {},
    bound: async (id, sessionId) => { doc.nodes.find(node => node.id === id)!.sessionId = sessionId; },
  };
  const scheduler = new Scheduler(runtime, store);
  const start = () => scheduler.start({ kind: "single", nodeIds: [producer.id] });
  return { doc, producer, calls, scheduler, start, runtime, store };
}

test("claimed-turn streaming and end-mode receipts preserve order, cap, keys and exact owner", async t => {
  const f = setup(t, [["list", "stream"], ["list", "end"]], 3);
  const first = await f.start();
  const session = f.calls[0].sessionId!;
  assert.equal(f.scheduler.canEmit(session), false);
  await f.scheduler.claim(f.calls[0].requestId, 2);
  await f.start(); // Another request is queued in the same native Session.
  assert.equal(f.scheduler.canEmit(session), true);
  const sig = new AbortController().signal;
  const run = f.scheduler.runs.find(item => item.id === first.id)!;
  const emit = (id: string, values: JsonValue[]) => f.scheduler.emit(session, id, values, sig);
  assert.deepEqual(await emit("a", ["same"]), { accepted: 1, total: 1 });
  assert.deepEqual(await emit("a", ["same"]), { accepted: 1, total: 1 });
  assert.deepEqual(await emit("b", ["other", "same", "truncated"]), { accepted: 2, total: 4 });
  assert.deepEqual(run.tokens.map(token => token.edgeId), [f.doc.edges[0].id, f.doc.edges[0].id]);
  assert.equal(run.tokens[1].source.content?.originalCount, 3);
  assert.deepEqual(run.tokens.flatMap(token => token.source.content!.items!.map(item => item.key)),
    contentList(["same", "other", "same"]).items!.map(item => item.key));
  await f.scheduler.finish(session, 2, "completed", 9, "done");
  assert.equal(run.tokens.length, 3);
  assert.equal(run.tokens[2].edgeId, f.doc.edges[1].id);
  assert.equal(run.tokens[2].source.content?.originalCount, 4);
  assert.equal(run.tokens[2].source.seq, 9);
  assert.deepEqual(run.tokens[2].source.content?.items?.map(item => item.value), ["same", "other", "same"]);
  assert.equal(run.steps[0].emission?.closed, true);
  assert.equal(f.scheduler.canEmit(session), false);
  await f.scheduler.claim(f.calls[1].requestId, 3);
  await emit("c", ["second run"]);
  assert.deepEqual(f.scheduler.runs[1].steps[0].emission?.items.map(item => item.value), ["second run"]);
  assert.equal(run.tokens.length, 3);
});

test("an invalid record batch is atomic; record consumers receive one snapshot per object", async t => {
  const f = setup(t, [["list", "stream"], ["record", "end"]]);
  await f.start();
  const step = f.calls[0], sig = new AbortController().signal;
  await f.scheduler.claim(step.requestId, 1);
  const run = f.scheduler.runs[0];
  await assert.rejects(f.scheduler.emit(step.sessionId!, "bad", [{ a: 1 }, null], sig), /JSON 对象/);
  assert.equal(run.tokens.length, 0);
  await f.scheduler.emit(step.sessionId!, "good", [{ nested: [null] }, {}], sig);
  await f.scheduler.finish(step.sessionId!, 1, "completed", 12, "done");
  assert.deepEqual(run.tokens.slice(1).map(token => token.source.content),
    [{ dataType: "record", value: { nested: [null] } }, { dataType: "record", value: {} }]);
  await f.scheduler.finish(step.sessionId!, 1, "completed", 13, "repeated notification");
  assert.equal(run.tokens.length, 3);
});

test("interrupted or cancelled native turns never release buffered items", async t => {
  const f = setup(t, [["list", "stream"], ["list", "end"]]);
  await f.start();
  const step = f.calls[0], run = f.scheduler.runs[0];
  await f.scheduler.claim(step.requestId, 4);
  await assert.rejects(f.scheduler.emit(step.sessionId!, "aborted", [1], AbortSignal.abort()));
  assert.equal(run.tokens.length, 0);
  await f.scheduler.emit(step.sessionId!, "a", [1], new AbortController().signal);
  await f.scheduler.command(run.id, "cancel");
  await f.scheduler.finish(step.sessionId!, 4, "completed", 44, "- should not send");
  assert.equal(run.tokens.length, 1);
  assert.equal(run.tokens[0].consumed, true);
  assert.equal(run.steps[0].emission?.closed, true);
  assert.equal(f.scheduler.canEmit(step.sessionId!), false);
});

test("cold reconciliation after streaming delivers buffered end edges exactly once", async t => {
  const f = setup(t, [["list", "stream"], ["list", "end"]]);
  await f.start();
  const step = f.calls[0];
  await f.scheduler.claim(step.requestId, 1);
  await f.scheduler.emit(step.sessionId!, "saved", [42], new AbortController().signal);
  f.runtime.reconcile = async () => ({ state: "completed", endedAt: 5, endSeq: 4, output: "done" });
  const restored = new Scheduler(f.runtime, f.store, structuredClone(f.scheduler.runs));
  await restored.recover();
  await restored.recover();
  const run = restored.runs[0];
  assert.equal(run.tokens.length, 2);
  assert.deepEqual(run.tokens.map(token => token.edgeId), f.doc.edges.map(edge => edge.id));
  assert.equal(run.steps[0].emission?.closed, true);
  assert.equal(f.calls.length, 1);
});

test("cancellation during a spill writes no receipt or downstream delivery", async t => {
  const f = setup(t, [["list", "stream"]]);
  await f.start();
  const step = f.calls[0];
  await f.scheduler.claim(step.requestId, 1);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.runtime.freezeContent = async source => {
    started.resolve();
    await release.promise;
    return source;
  };
  const controller = new AbortController();
  const pending = f.scheduler.emit(step.sessionId!, "a", ["large".repeat(20000)], controller.signal);
  await started.promise;
  controller.abort();
  release.resolve();
  await assert.rejects(pending);
  assert.equal(f.scheduler.runs[0].tokens.length, 0);
  assert.equal(f.scheduler.runs[0].steps[0].emission?.calls.length ?? 0, 0);
});

test("a pending save adopts only unseen lane elements while an acknowledged undo removes the whole batch", () => {
  const base = emptyDocument();
  const fan = newFlowNode("flowspace/fanout", 0, 0);
  base.nodes = [fan];
  const host = structuredClone(base);
  const lane = { ...newNode("agent", 350, 120), generatedBy: fan.id };
  host.nodes.push(lane);
  host.edges.push({ ...newEdge(fan.id, lane.id, "continuation"), generatedBy: fan.id });
  assert.equal(stampGeneratedBatch(host, new Set([fan.id]), new Set()), true);
  const pendingEdit = { ...base, title: "My edit" };
  const accepted = mergePendingGeneration(pendingEdit, host);
  assert.equal(accepted.title, "My edit");
  assert.equal(accepted.generationRevision, 1);
  assert.equal(accepted.nodes[1].generatedRevision, 1);
  assert.equal(accepted.edges[0].generatedRevision, 1);
  const undo = { ...pendingEdit, generationRevision: accepted.generationRevision };
  assert.equal(mergePendingGeneration(undo, host), undo);
  assert.equal(mergePendingGeneration({ ...base, nodes: [] }, host).nodes.length, 0);
  assert.equal(stampGeneratedBatch(host, new Set(host.nodes.map(n => n.id)), new Set(host.edges.map(e => e.id))), false);
  assert.equal(host.generationRevision, 1);
});
