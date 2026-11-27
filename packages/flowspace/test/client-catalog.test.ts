import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { parsePackManifest } from "../src/core/nodes/catalog.ts";
import { descriptorOf, portsOf } from "../src/core/nodes/registry.ts";
import { catalogVersion, ClientCatalog, flowTitle, hydrateCanvasPorts } from "../src/client/catalog.ts";
import { setLanguage } from "../src/client/i18n.ts";
import { runtimeIndex } from "../src/client/sceneModel.ts";
import { wireInk } from "../src/client/canvas/wireCanvasPalette.ts";
import { ConfigForm } from "../src/client/nodes/ConfigForm.tsx";
import { GenericFlowCompact } from "../src/client/nodes/GenericFlowView.tsx";
import { GraphDiagnostics } from "../src/client/surfaces/GraphDiagnostics.tsx";
import { pasteSubgraphClipboard, serializeSubgraphClipboard } from "../src/client/subgraphs.ts";
import type { CatalogResponse, PackManifest } from "../src/sdk/index.ts";
import type { FlowspaceSnapshot } from "../src/types.ts";

const router = parsePackManifest(JSON.parse(await readFile(new URL("./fixtures/packs/demo.keyword-router/pack.json", import.meta.url), "utf8")));
const collection = parsePackManifest(JSON.parse(await readFile(new URL("./fixtures/packs/demo.collection-tools/pack.json", import.meta.url), "utf8")));
function catalog(revision: number, packs: PackManifest[] = [router]): CatalogResponse {
  return {
    catalogRevision: revision,
    packs: packs.map((pack) => ({ id: pack.id, version: pack.version, title: pack.title, runtime: pack.runtime,
      location: "user", trustState: "trusted", devMode: false, permissions: pack.permissions })),
    nodes: packs.flatMap((pack) => pack.contributes.nodes ?? []), types: packs.flatMap((pack) => pack.contributes.types ?? []),
    converters: [], widgets: {},
  };
}
function classicJsx(t: TestContext) {
  const globals = globalThis as typeof globalThis & { React?: typeof React };
  const previous = globals.React;
  globals.React = React;
  t.after(() => { if (previous) globals.React = previous; else delete globals.React; });
}

test("client catalog coalesces concurrent reads and updates online ports without changing built-ins", async (t) => {
  let reads = 0;
  let reply = catalog(1);
  let release!: (value: CatalogResponse) => void;
  const builtin = descriptorOf("flowspace/condition");
  const version = catalogVersion;
  const client = new ClientCatalog(() => {
    reads++;
    return reads === 1 ? new Promise((resolve) => { release = resolve; }) : Promise.resolve(reply);
  });
  t.after(() => client.dispose());
  const first = client.synchronize(1), duplicate = client.synchronize(1);
  assert.equal(reads, 1);
  release(reply);
  await Promise.all([first, duplicate]);
  await client.synchronize(1);
  assert.equal(reads, 1);
  assert.ok(catalogVersion > version);
  assert.equal(descriptorOf("flowspace/condition"), builtin);
  const node = newFlowNode("demo.keyword-router/route", 0, 0);
  const old = hydrateCanvasPorts({ ...emptyDocument(), nodes: [node] });
  const retained = structuredClone(old.nodes[0].resolvedPorts);
  const nextPack = structuredClone(router);
  nextPack.contributes.nodes![0].ports = nextPack.contributes.nodes![0].ports.filter((port) => !(port.kind === "fixed" && port.id === "else"));
  reply = catalog(2, [nextPack]);
  await client.synchronize(2);
  assert.equal(reads, 2);
  assert.equal(portsOf(old.nodes[0]).some((port) => port.id === "else"), false, "live declarations supersede stored ports");
  const next = hydrateCanvasPorts(old);
  assert.deepEqual(old.nodes[0].resolvedPorts, retained, "catalog updates never mutate an undo snapshot");
  assert.equal(next.nodes[0].resolvedPorts?.some((port) => port.id === "else"), false);
  client.dispose();
  assert.deepEqual(portsOf(next.nodes[0]), next.nodes[0].resolvedPorts, "unloaded packs preserve the last known ports");
});

test("catalog reset reloads a restarted Host and disposal ignores late results", async () => {
  let reply = catalog(4), reads = 0;
  const client = new ClientCatalog(async () => { reads++; return reply; });
  await client.synchronize(4);
  client.invalidate();
  reply = catalog(0);
  await client.synchronize(0);
  assert.equal(reads, 2);
  client.dispose();
  let release!: (value: CatalogResponse) => void;
  const late = new ClientCatalog(() => new Promise((resolve) => { release = resolve; }));
  const pending = late.synchronize(1);
  late.dispose();
  release(catalog(1));
  await pending;
  assert.equal(descriptorOf("demo.keyword-router/route"), undefined);
});

test("port hydration preserves one reversible document edit and pasted generic bindings", async (t) => {
  const client = new ClientCatalog(async () => catalog(1, [collection]));
  t.after(() => client.dispose());
  await client.synchronize(1);
  const concat = newFlowNode("demo.collection-tools/concat", 400, 0);
  const input = { ...newFlowNode("flowspace/constant", 0, 0), config: { mode: "list", value: "[]" } };
  const before = hydrateCanvasPorts({ ...emptyDocument(), nodes: [input, concat] });
  const beforePorts = structuredClone(before.nodes[1].resolvedPorts);
  const edited = hydrateCanvasPorts({ ...before, edges: [
    { ...newEdge(input.id, concat.id, "reference"), targetPort: "item_0" },
  ] });
  assert.deepEqual(before.nodes[1].resolvedPorts, beforePorts);
  assert.equal(portsOf(edited.nodes[1]).find((port) => port.id === "item_0")?.dataType, "list");
  assert.deepEqual(hydrateCanvasPorts(before), before, "restoring a single document snapshot restores both ports and the wire");
  const copied = structuredClone(edited);
  const pasted = pasteSubgraphClipboard(copied, serializeSubgraphClipboard(edited, [input.id, concat.id]), { x: 800, y: 0 });
  const pastedConcat = pasted.nodes.find((node) => node.flowType === concat.flowType)!;
  assert.equal(portsOf(pastedConcat).find((port) => port.id === "item_0")?.dataType, "list");
  assert.equal(edited.nodes.length, 2);
});

test("custom node cards and forms use localized metadata, conditions and real schema defaults", async (t) => {
  classicJsx(t);
  setLanguage("en");
  t.after(() => setLanguage("zh"));
  const pack = structuredClone(router);
  const decl = pack.contributes.nodes![0];
  decl.configSchema = { type: "object", properties: {
    visible: { type: "boolean", default: false },
    threshold: { type: "number", minimum: 0, maximum: 1, default: 0.8 },
    description: { type: "string", default: "" }, hidden: { type: "string", default: "" },
  } };
  decl.ports = [{ kind: "fixed", id: "in", role: "continuation", direction: "in", dataType: "text" }];
  decl.ui = {
    threshold: { label: { zh: "阈值", en: "Threshold" }, widget: "slider", order: 0 },
    description: { label: { zh: "备注", en: "Notes" }, placeholder: "Describe the route", help: "Only this node uses these notes.", widget: "textarea", rows: 4, order: 1 },
    hidden: { label: "Hidden field", visibleWhen: { field: "visible", eq: true } },
  };
  const client = new ClientCatalog(async () => catalog(1, [pack]));
  t.after(() => client.dispose());
  await client.synchronize(1);
  assert.equal(flowTitle(decl.flowType), "Keyword Route");
  const descriptor = descriptorOf(decl.flowType)!;
  const node = newFlowNode(decl.flowType, 0, 0);
  const form = renderToStaticMarkup(React.createElement(ConfigForm, {
    descriptor, value: descriptor.defaultConfig, connectedPorts: [], apply: async () => {},
  }));
  assert.match(form, /Threshold/);
  assert.match(form, /type="range"/);
  assert.match(form, /Describe the route/);
  assert.match(form, /Only this node uses these notes/);
  assert.match(form, /rows="4"/);
  assert.doesNotMatch(form, /Hidden field/);
  const compact = renderToStaticMarkup(React.createElement(GenericFlowCompact, {
    node, doc: emptyDocument(), snapshot: null, bridge: {} as never,
  }));
  assert.match(compact, /Keyword Route/);
});

test("diagnostics stay derived and paint disconnected wires without changing the document", (t) => {
  classicJsx(t);
  const node = newNode("agent", 0, 0);
  const document = { ...emptyDocument(), nodes: [node] };
  const diagnostic = { nodeId: node.id, edgeId: "broken-wire", code: "flow_missing_pack", message: "Missing <pack>" };
  const snapshot: FlowspaceSnapshot = { document, runs: [], live: [], pendingItems: [], catalogRevision: 3, diagnostics: [diagnostic] };
  const index = runtimeIndex(snapshot);
  assert.equal(index.nodeDiagnostics.get(node.id)?.[0], diagnostic);
  assert.equal(index.edgeDiagnostics.get("broken-wire")?.[0], diagnostic);
  assert.equal(Object.hasOwn(document, "diagnostics"), false);
  const rendered = renderToStaticMarkup(React.createElement(GraphDiagnostics, { diagnostics: [diagnostic], edge: true }));
  assert.match(rendered, /Missing &lt;pack&gt;/);
  const ink = wireInk({ edge: newEdge("a", "b", "reference"), evState: "broken" });
  assert.ok(ink.dash.length > 0);
  assert.equal(ink.animation, undefined);
});


test("a stored config with obsolete array and object shapes still opens for repair", async (t) => {
  classicJsx(t);
  const pack = structuredClone(router);
  pack.contributes.nodes![0].configSchema = { type: "object", properties: {
    words: { type: "array", items: { type: "string" } },
    details: { type: "object", properties: { note: { type: "string" } } },
  }, required: ["words", "details"] };
  const client = new ClientCatalog(async () => catalog(1, [pack]));
  t.after(() => client.dispose());
  await client.synchronize(1);
  const value = { words: "legacy string", details: ["old detail"] };
  const markup = renderToStaticMarkup(React.createElement(ConfigForm, {
    descriptor: descriptorOf("demo.keyword-router/route")!, value, connectedPorts: [], apply: async () => {},
  }));
  assert.match(markup, /fs-config-form/);
  assert.deepEqual(value, { words: "legacy string", details: ["old detail"] }, "opening a repair form never rewrites the stored config");
});
