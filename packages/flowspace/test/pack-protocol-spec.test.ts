import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { canConnect, matchPortTypes } from "../src/core/connect.ts";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import {
  evalPortTemplates, parsePackManifest, reconcileResolvedPorts, registerPackManifest,
} from "../src/core/nodes/catalog.ts";
import { portsOf } from "../src/core/nodes/registry.ts";
import type { PackManifest, PortSpec, PortTemplate } from "../src/sdk/index.ts";
import type { FlowNode } from "../src/types.ts";
import keywordRouter from "./fixtures/packs/demo.keyword-router/index.ts";
import collectionTools from "./fixtures/packs/demo.collection-tools/index.ts";
import tracker from "./fixtures/packs/demo.tracker/index.ts";
import feed from "./fixtures/packs/demo.feed-trigger/index.ts";

const packIds = ["demo.keyword-router", "demo.collection-tools", "demo.tracker", "demo.feed-trigger", "py-csv"];
const fixtures: PackManifest[] = await Promise.all(packIds.map(async (id) =>
  parsePackManifest(JSON.parse(await readFile(new URL("./fixtures/packs/" + id + "/pack.json", import.meta.url), "utf8"))),
));
const declarations = fixtures.flatMap((pack) => pack.contributes.nodes ?? []);
const declaration = (flowType: string) => declarations.find((node) => node.flowType === flowType)!;
function install(t: TestContext) {
  const disposers = fixtures.map((manifest) => registerPackManifest(manifest));
  t.after(() => disposers.reverse().forEach((dispose) => dispose()));
}
function node(flowType: string, config: FlowNode["config"] = {}) {
  return { ...newFlowNode(flowType, 0, 0), config };
}
function port(ports: readonly PortSpec[], id: string, direction: PortSpec["direction"] = "in") {
  const found = ports.find((item) => item.id === id && item.direction === direction);
  assert.ok(found, "Missing port " + direction + ":" + id);
  return found;
}
const customMatch = { kind: "reference" as const, targetKind: "flow" as const, targetFlowType: "demo.test/node" };

test("all five complete pack fixtures parse and every declared entry is present", async () => {
  assert.deepEqual(fixtures.map((pack) => pack.id), packIds);
  for (const pack of fixtures) {
    const code = await readFile(new URL("./fixtures/packs/" + pack.id + "/" + pack.entry, import.meta.url), "utf8");
    assert.ok(code.length > 0);
    for (const widget of Object.values(pack.contributes.widgets ?? {})) {
      assert.ok((await readFile(new URL("./fixtures/packs/" + pack.id + "/" + widget.entry, import.meta.url), "utf8")).length > 0);
    }
    for (const node of pack.contributes.nodes ?? []) {
      const config = node.flowType === "demo.keyword-router/route" ? { words: ["urgent", "billing"] } : {};
      assert.ok(evalPortTemplates(node.ports, config).length > 0, node.flowType);
    }
  }
  assert.equal(fixtures[4].contributes.types?.[0].id, "py-csv/dataset-handle", "custom package IDs do not require a dot");
});

test("manifest parsing rejects invalid package namespaces, runtimes and tool port placement", () => {
  assert.throws(() => parsePackManifest({ ...fixtures[0], id: "flowspace" }));
  assert.throws(() => parsePackManifest({ ...fixtures[0], protocol: 2 }));
  assert.throws(() => parsePackManifest({ ...fixtures[0], runtime: "browser" }));
  const foreign = structuredClone(fixtures[0]);
  foreign.contributes.nodes![0].flowType = "another-pack/route";
  assert.throws(() => parsePackManifest(foreign));
  const tool = structuredClone(fixtures[2]);
  const spec = tool.contributes.nodes![0].ports.find((item) => item.kind === "fixed" && item.id === "tool")!;
  spec.direction = "in";
  assert.throws(() => parsePackManifest(tool));
});

test("sample 1 routes from an Agent and each ports cannot collide with reserved branches", async (t) => {
  install(t);
  const route = node("demo.keyword-router/route", { words: ["urgent", "billing", "error"] });
  const ports = portsOf(route);
  assert.deepEqual(ports.filter((item) => item.direction === "out").map((item) => item.id),
    ["word:urgent", "word:billing", "word:error", "else", "error"]);
  assert.equal(canConnect({ source: newNode("agent", 0, 0), target: route, kind: "continuation" }).ok, true);
  const run = keywordRouter["demo.keyword-router/route"].run;
  assert.deepEqual(await run({ inputs: { in: "urgent billing" }, config: { words: ["urgent", "billing"] } }),
    { route: "word:urgent", outputs: { "word:urgent": "urgent billing" }, summary: "命中: urgent" });
  assert.deepEqual(await run({ inputs: { in: "hello" }, config: { words: ["urgent"] } }),
    { route: "else", outputs: { else: "hello" }, summary: "未命中 → else" });
});

test("port conditions compose, cases stay ordered and each IDs use the configured fields", () => {
  const templates: PortTemplate[] = [
    { kind: "fixed", id: "ordered", role: "continuation", direction: "out", typeCases: [
      { when: { field: "enabled", eq: true }, dataType: "record" },
      { when: { field: "format", in: ["lines", "json"] }, dataType: "text" },
    ], defaultDataType: "list" },
    { kind: "fixed", id: "conditional", role: "reference", direction: "in", dataType: "text", when: {
      and: [{ field: "token", notEmpty: true }, { or: [{ field: "mode", eq: "a" }, { field: "mode", eq: "b" }] }],
      not: { field: "disabled", eq: true },
    } },
    { kind: "each", field: "branches", role: "continuation", direction: "out", dataType: "text" },
    { kind: "each", field: "slots", idPrefix: "slot:", itemIdField: "key", itemLabelField: "name",
      role: "reference", direction: "in", dataType: "text" },
  ];
  const resolved = evalPortTemplates(templates, {
    enabled: true, format: "json", token: "present", mode: "b", disabled: false,
    branches: [{ id: "error", label: "Custom error" }], slots: [{ key: "one", name: "First" }],
  });
  assert.equal(port(resolved, "ordered", "out").dataType, "record");
  assert.equal(port(resolved, "conditional").dataType, "text");
  assert.equal(port(resolved, "branches:error", "out").label, "Custom error");
  assert.equal(port(resolved, "slot:one").label, "First");
  assert.equal(port(evalPortTemplates(templates, {}), "ordered", "out").dataType, "list");
  assert.equal(evalPortTemplates(templates, { token: "", mode: "a" }).some((item) => item.id === "conditional"), false);
  assert.equal(evalPortTemplates(templates, { token: "x", mode: "a", disabled: true }).some((item) => item.id === "conditional"), false);
  assert.throws(() => evalPortTemplates([templates[0], templates[0]], {}), /duplicate|unique|重复/i);
  assert.throws(() => evalPortTemplates([templates[2]], { branches: [""] }), /empty|id|空/i);
  assert.throws(() => evalPortTemplates([templates[2]], { branches: ["same", "same"] }), /duplicate|unique|重复/i);
});

test("sample 2 grows one free input, converges the whole generic group and releases stale bindings", async (t) => {
  install(t);
  const concat = node("demo.collection-tools/concat", { separator: " | " });
  const first = node("flowspace/constant", { mode: "list", value: "[]" });
  const second = node("flowspace/constant", { mode: "list", value: "[]" });
  const note = newNode("note", 0, 0);
  const initial = portsOf(concat);
  assert.deepEqual(initial.filter((item) => item.typeGroup && item.direction === "in").map((item) => item.id), ["item_0", "item_1"]);
  assert.equal(canConnect({ source: newNode("agent", 0, 0), target: concat, kind: "continuation" }).ok, true);
  assert.equal(canConnect({ source: first, target: concat, kind: "reference", targetPort: "item_0" }).ok, true);
  const doc = { ...emptyDocument(), nodes: [concat, first, second, note], edges: [
    { ...newEdge(first.id, concat.id, "reference"), targetPort: "item_0" },
  ] };
  reconcileResolvedPorts(doc);
  for (const item of portsOf(concat).filter((item) => item.typeGroup)) assert.equal(item.dataType, "list");
  assert.equal(canConnect({ source: note, target: concat, kind: "reference", targetPort: "item_1" }).ok, false,
    "a note cannot silently convert into a resolved list generic");
  doc.edges.push({ ...newEdge(second.id, concat.id, "reference"), targetPort: "item_1" });
  reconcileResolvedPorts(doc);
  assert.deepEqual(portsOf(concat).filter((item) => item.typeGroup && item.direction === "in").map((item) => item.id), ["item_0", "item_1", "item_2"]);
  doc.edges = [];
  reconcileResolvedPorts(doc);
  assert.deepEqual(portsOf(concat).filter((item) => item.typeGroup && item.direction === "in").map((item) => item.id), ["item_0", "item_1"]);
  for (const item of portsOf(concat).filter((item) => item.typeGroup)) assert.equal(item.dataType, "any");
  const run = collectionTools["demo.collection-tools/concat"].run;
  assert.deepEqual(await run({ inputs: { in: true, item_1: [3], item_0: [1, 2] }, config: { separator: " | " } }), { outputs: { out: [1, 2, 3] } });
  assert.deepEqual(await run({ inputs: { item_0: { a: 1 }, item_1: { b: 2 } }, config: { separator: " | " } }), { outputs: { out: { a: 1, b: 2 } } });
  assert.deepEqual(await run({ inputs: { item_1: "b", item_0: "a" }, config: { separator: " | " } }), { outputs: { out: "a | b" } });
});

test("generic ports strictly intersect allowed types without text conversion", () => {
  const templates = declaration("demo.collection-tools/concat").ports;
  const generic = port(evalPortTemplates(templates, {}), "item_0");
  const text: PortSpec = { id: "out", direction: "out", role: "reference", dataType: "text" };
  assert.equal(matchPortTypes(text, generic, customMatch).ok, true);
  assert.equal(matchPortTypes({ ...text, dataType: "file" }, generic, customMatch).ok, false);
  const resolved = port(evalPortTemplates(templates, {}, { groupTypes: { $T: "list" } }), "item_0");
  assert.equal(matchPortTypes(text, resolved, customMatch).ok, false);
  assert.equal(matchPortTypes({ ...text, dataType: "list" }, resolved, customMatch).ok, true);
  assert.equal(matchPortTypes({ ...generic, direction: "out", allowedTypes: ["file"] }, generic, customMatch).ok, false);
});

test("sample 3 accepts a record, exposes only an Agent tool and keeps request arguments distinct", async (t) => {
  install(t);
  const ticket = node("demo.tracker/create-ticket", { account: "account-1", projectKey: "OPS" });
  const source = node("demo.feed-trigger/new-item");
  const agent = newNode("agent", 0, 0);
  const split = node("flowspace/split");
  assert.equal(canConnect({ source, target: ticket, kind: "continuation", sourcePort: "out" }).ok, true);
  const toolLink = { source: ticket, target: agent, kind: "reference" as const, sourcePort: "tool" };
  assert.equal(canConnect(toolLink).ok, true);
  assert.equal(canConnect({ ...toolLink, target: split }).ok, false);
  assert.equal(canConnect({ ...toolLink, snapshotText: "frozen tool" }).ok, false);
  const requests: unknown[] = [];
  const ctx = { connection: { fetch: async (key: string, request: unknown) => {
    requests.push({ key, request }); return { data: { id: 17 } };
  } } };
  const implementation = tracker["demo.tracker/create-ticket"];
  assert.deepEqual(await implementation.run({ inputs: { in: { title: "Run title", body: "Body" } }, config: ticket.config }, ctx),
    { outputs: { out: { id: 17 } }, summary: "Ticket #17" });
  assert.deepEqual(await implementation.tool({ args: { title: "Tool title" }, config: ticket.config }, ctx),
    { content: "已创建工单 #17" });
  assert.deepEqual(requests, [
    { key: "tracker", request: { accountId: "account-1", path: "/api/tickets", method: "POST", json: { project: "OPS", title: "Run title", body: "Body" } } },
    { key: "tracker", request: { accountId: "account-1", path: "/api/tickets", method: "POST", json: { project: "OPS", title: "Tool title", body: "" } } },
  ]);
});

test("sample 4 uses an external poll source, bootstraps without replay and reports cursor gaps", async (t) => {
  install(t);
  const trigger = node("demo.feed-trigger/new-item");
  assert.equal(portsOf(trigger).some((item) => item.direction === "in"), false,
    "a poll source is external; do not add a synthetic graph input");
  const route = node("demo.keyword-router/route", { words: ["urgent"] });
  assert.equal(canConnect({ source: trigger, target: route, kind: "continuation", sourcePort: "text" }).ok, true);
  const poll = feed["demo.feed-trigger/new-item"].poll;
  const config = { account: "account-1", channelId: "中文/updates" };
  const event = { id: 3, title: "urgent", body: "Ticket body" };
  const urls: string[] = [];
  const ctx = { connection: { fetch: async (_key: string, request: { url: string }) => {
    urls.push(request.url); return { status: 200, data: { nextCursor: "cursor-2", events: [event] } };
  } } };
  assert.deepEqual(await poll({ config }, ctx), { cursor: "cursor-2", events: [] });
  assert.deepEqual(await poll({ config, cursor: "cursor-1" }, ctx), { cursor: "cursor-2", events: [
    { id: "3", summary: "urgent", outputs: { out: event, text: "urgent\n\nTicket body" } },
  ] });
  assert.ok(urls[0].endsWith(encodeURIComponent(config.channelId) + "/events?limit=0"));
  let request = 0;
  const gap = await poll({ config, cursor: "expired" }, { connection: { fetch: async () =>
    ++request === 1 ? { status: 410, data: {} } : { status: 200, data: { nextCursor: "head" } },
  } });
  assert.deepEqual(gap, { events: [], cursor: "head", gap: true });
});

test("sample 5 accepts real File references plus a launch signal and rejects a note as csv_file", (t) => {
  install(t);
  const csv = node("py-csv/filter", { threshold: 0.8 });
  const file = { ...newNode("file", 0, 0), text: "data/中文.csv" };
  const note = newNode("note", 0, 0);
  assert.equal(canConnect({ source: file, target: csv, kind: "reference", targetPort: "csv_file" }).ok, true);
  assert.equal(canConnect({ source: note, target: csv, kind: "reference", targetPort: "csv_file" }).ok, false);
  assert.equal(canConnect({ source: newNode("agent", 0, 0), target: csv, kind: "continuation" }).ok, true);
  const handle = port(portsOf(csv), "handle", "out");
  assert.equal(handle.dataType, "py-csv/dataset-handle");
  const input = { ...handle, direction: "in" as const };
  assert.equal(matchPortTypes(handle, input, { ...customMatch, kind: "continuation" }).ok, true);
  assert.equal(matchPortTypes(handle, { ...input, dataType: "text" }, customMatch).ok, false);
  assert.equal(matchPortTypes(handle, { ...input, dataType: "another-pack/handle" }, customMatch).ok, false);
  assert.deepEqual(matchPortTypes({ ...handle, dataType: "demo.data/json" }, { ...input, dataType: "text" }, {
    ...customMatch, customTypeToText: (id) => id === "demo.data/json",
  }), { ok: true, convert: "text" });
});
