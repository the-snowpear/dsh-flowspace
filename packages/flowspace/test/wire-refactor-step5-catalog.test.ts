import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { emptyDocument, newFlowNode, newNode } from "../src/core/document.ts";
import { listDescriptors } from "../src/core/nodes/registry.ts";
import { parsePackManifest } from "../src/core/nodes/catalog.ts";
import { ClientCatalog } from "../src/client/catalog.ts";
import { setLanguage } from "../src/client/i18n.ts";
import { QuickCreateMenu } from "../src/client/QuickCreateMenu.tsx";
import { compatibleCreateEntries, matchesCreateQuery, nodeCreateCatalog, wireCreateEntries, type QuickCreateSelection } from "../src/client/nodeCreateCatalog.ts";
import { useCanvasMenus, type UseCanvasMenusOptions } from "../src/client/canvas/useCanvasMenus.ts";
import type { QuickCreateState } from "../src/client/canvas/canvasGraphOps.ts";
import type { FlowspaceDocument, FlowNode, WorkflowTemplate } from "../src/types.ts";
import type { CatalogResponse } from "../src/sdk/index.ts";

function jsx(t: TestContext) {
  const globals = globalThis as typeof globalThis & { React?: typeof React; HTMLElement?: unknown };
  const before = globals.React, element = globals.HTMLElement;
  globals.React = React;
  Object.defineProperty(globals, "HTMLElement", { configurable: true, value: class {} });
  setLanguage("en");
  t.after(() => { globals.React = before; Object.defineProperty(globals, "HTMLElement", { configurable: true, value: element }); setLanguage("zh"); });
}

function descendants(node: React.ReactNode): React.ReactElement[] {
  if (Array.isArray(node)) return node.flatMap(descendants);
  if (!React.isValidElement(node)) return [];
  return [node, ...descendants((node.props as { children?: React.ReactNode }).children)];
}

function menuHarness(doc = emptyDocument(), options: Partial<UseCanvasMenusOptions> = {}) {
  const calls: Array<{ action: string; values: unknown[] }> = [];
  let quick: QuickCreateState | null = null, sequence = 0;
  const record = (action: string, ...values: unknown[]) => { calls.push({ action, values }); };
  const props = {
    doc, docRef: { current: doc }, snapshot: null, paletteDialog: { targetNodeId: null, query: "", index: 0 },
    quickCreate: null, selection: { nodes: [], groups: [], edge: null },
    viewportRef: { current: { getBoundingClientRect: () => ({ left: 30, top: 50, width: 1000, height: 700 }), clientWidth: 1000, clientHeight: 700 } },
    sessionWireDrop: { current: null }, clipboardRef: { current: null }, pendingFocusRef: { current: null },
    keepExpandedIds: new Set(), branchScroll: new Map(), lod: false, workspaceFilesList: [], tidyLabel: "tidy",
    setQuickCreate: (next: QuickCreateState | null) => { quick = next; }, setMenu() {}, setPayloadPeek() {},
    setTeamPicker: (value: unknown) => record("team", value), setSessionModal: (value: unknown) => record("sessions", value),
    setFormModal() {}, setSelection() {}, setInspectorOpen() {}, setRouteName: (value: unknown) => record("route", value),
    flush: async () => {}, reportError: (value: unknown) => { throw value; }, showToast() {},
    bridge: { sessions: async () => ["existing"], bind: async ({ nodeId }: { nodeId: string }) => ({ id: nodeId, sessionId: "bound" }),
      setDirectorFocus: async (...values: unknown[]) => record("focusDirector", ...values) },
    edit: (update: (next: FlowspaceDocument) => void) => update(doc),
    editNode: (id: string, patch: Partial<FlowNode>) => Object.assign(doc.nodes.find(node => node.id === id) ?? {}, patch),
    createCanvasNode: (kind: FlowNode["kind"], at?: unknown, affiliation?: unknown, pre?: unknown,
      extra?: { patch?: Partial<FlowNode>; flowType?: string; link?: (doc: FlowspaceDocument, node: FlowNode) => void }) => {
      record("node", kind, at, extra?.flowType, extra?.patch, !!extra?.link);
      const node = { ...(extra?.flowType ? newFlowNode(extra.flowType, 0, 0) : newNode(kind, 0, 0)), ...extra?.patch, id: `created-${++sequence}` };
      doc.nodes.push(node); extra?.link?.(doc, node); return node;
    },
    insertFanout: (...values: unknown[]) => record("fanout", ...values),
    handleInstantiateTemplate: (template: WorkflowTemplate, options?: unknown) => record("template", template.id, options),
    selectNode: (...values: unknown[]) => record("select", ...values), revealNode: (...values: unknown[]) => record("reveal", ...values),
    connectNodes() {}, createBoardCompanion() {}, launchScope() {}, groupSelected() {}, arrangeTopology() {}, fitView() {}, handleCaptureSnapshot() {},
    ...options,
  } as unknown as UseCanvasMenusOptions;
  let menus!: ReturnType<typeof useCanvasMenus>;
  function Capture() { menus = useCanvasMenus(props); return null; }
  renderToStaticMarkup(React.createElement(Capture));
  return { menus, props, calls, quick: () => quick };
}

test("Step 5.2 one catalog contains every canvas descriptor, role, controls, plan, session and template exactly once", t => {
  jsx(t);
  const doc = emptyDocument(), catalog = nodeCreateCatalog(doc);
  assert.equal(new Set(catalog.map(entry => entry.id)).size, catalog.length);
  assert.deepEqual(catalog.filter(entry => entry.id.includes("/") && !entry.id.startsWith("tpl-")).map(entry => entry.id),
    listDescriptors().filter(descriptor => descriptor.quickCreate.canvas).map(descriptor => descriptor.flowType));
  for (const id of ["node-agent", "node-director", "node-operator", "node-team", "node-role", "node-plan-agent", "node-existing", "node-note", "node-board", "node-file", "node-display", "tool-git", "tool-changes", "tool-terminal", "flowspace/fanout"])
    assert.ok(catalog.find(entry => entry.id === id), id);
  assert.ok(catalog.some(entry => entry.selection.action === "instantiate-template"));
  assert.equal(catalog.some(entry => entry.id === "flowspace/merge-sort"), false);
  assert.equal(catalog.some(entry => entry.selection.action === "create-node" && ["group", "detail"].includes(entry.selection.nodeKind)), false);
  assert.ok(catalog.every(entry => entry.keywords.length && entry.label));
  assert.equal(nodeCreateCatalog(doc, "en", false).some(entry => entry.id === "node-existing"), false);
});

test("Step 5.2 toolbar, Ctrl+K and canvas menu expose the same untruncated IDs, order and metadata", t => {
  jsx(t);
  const doc = emptyDocument();
  for (const locale of ["en", "zh"] as const) {
    setLanguage(locale);
    const expected = nodeCreateCatalog(doc, locale), h = menuHarness(doc);
    h.menus.openAddMenu({ x: 99, y: 77 });
    const toolbar = h.quick()!;
    assert.equal(toolbar.wire, null);
    assert.equal(toolbar.useDefaultPlacement, true);
    const html = renderToStaticMarkup(React.createElement(QuickCreateMenu, { anchor: toolbar.anchor, doc, onSelect() {}, onClose() {} }));
    const ids = [...html.matchAll(/data-create-id="([^"]+)"/g)].map(match => match[1]);
    assert.deepEqual(ids, expected.map(entry => entry.id));
    assert.ok(ids.length > 20);
    assert.deepEqual(h.menus.paletteEntries.slice(0, expected.length).map(({ id, label, detail, keywords }) => ({ id, label, detail, keywords })),
      expected.map(({ id, label, description: detail, keywords }) => ({ id, label, detail, keywords })));
    h.menus.openQuickCreate({ x: 190, y: 210 });
    const canvas = h.quick()!;
    assert.equal(canvas.wire, null);
    const right = renderToStaticMarkup(React.createElement(QuickCreateMenu, { anchor: canvas.anchor, doc, onSelect() {}, onClose() {} }));
    assert.deepEqual([...right.matchAll(/data-create-id="([^"]+)"/g)].map(match => match[1]), ids);
  }
});

test("Step 5.2 creation execution preserves control agent settings, role, Plan, paired fanout and exact placement", async t => {
  jsx(t);
  const existing = { ...newNode("agent", 0, 0), id: "existing-director", canvasRole: "director" as const, sessionId: "native-director" };
  const doc = { ...emptyDocument(), nodes: [existing] }, h = menuHarness(doc);
  const catalog = nodeCreateCatalog(doc);
  for (const id of ["node-director", "node-operator", "node-role", "node-plan-agent", "flowspace/condition", "flowspace/fanout", "node-team", "node-existing"])
    h.menus.executeCreateSelection(catalog.find(entry => entry.id === id)!.selection);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(doc.nodes.filter(node => node.canvasRole === "director").length, 2, "new director always creates; ask-director remains a separate command");
  const director = doc.nodes.find(node => node.canvasRole === "director" && node.id !== existing.id)!;
  assert.equal(director.trustTier, "collaborate"); assert.equal(director.nativeTrigger, "disabled");
  const operator = doc.nodes.find(node => node.canvasRole === "operator")!;
  assert.equal(operator.participation, "global"); assert.equal(operator.canvasToolsOnly, false);
  assert.ok(doc.nodes.some(node => node.kind === "role"));
  assert.ok(doc.nodes.some(node => node.planMode && node.roleLabel === "implementation"));
  assert.ok(doc.nodes.some(node => node.flowType === "flowspace/condition"));
  assert.deepEqual(h.calls.find(call => call.action === "fanout")?.values, [undefined, undefined]);
  assert.deepEqual(h.calls.find(call => call.action === "team")?.values, [{ at: undefined }]);
  assert.deepEqual(h.calls.find(call => call.action === "sessions")?.values, [["existing"]]);
  assert.ok(h.calls.filter(call => call.action === "node").every(call => call.values[1] === undefined && call.values[4] === false));
  const point = { x: 333, y: 444 };
  h.menus.openAddMenu({ x: 100, y: 100 }, point);
  h.menus.executeCreateSelection(catalog.find(entry => entry.id === "node-note")!.selection, h.quick());
  assert.deepEqual(h.calls.filter(call => call.action === "node").at(-1)?.values.slice(0, 2), ["note", point]);
  const template = catalog.find(entry => entry.selection.action === "instantiate-template")!;
  h.menus.executeCreateSelection(template.selection, h.quick());
  assert.deepEqual((h.calls.find(call => call.action === "template")!.values[1] as { at: unknown }).at, point);
});

test("Step 5.2 palette and QuickCreate choices use the same executor and keep ask-director separate", async t => {
  jsx(t);
  const run = async (via: "palette" | "quick") => {
    const doc = emptyDocument(), h = menuHarness(doc), entry = nodeCreateCatalog(doc).find(entry => entry.id === "node-plan-agent")!;
    if (via === "palette") h.menus.paletteEntries.find(item => item.id === entry.id)!.fn();
    else {
      const qc = { anchor: { x: 1, y: 2 }, world: { x: 333, y: 444 }, wire: null, useDefaultPlacement: true };
      const next = menuHarness(doc, { ...h.props, quickCreate: qc });
      next.menus.handleQuickCreateSelect(entry.selection);
    }
    return h.calls.filter(call => call.action === "node");
  };
  assert.deepEqual(await run("palette"), await run("quick"));
  const director = { ...newNode("agent", 0, 0), id: "director", canvasRole: "director" as const, sessionId: "already-bound" };
  const h = menuHarness({ ...emptyDocument(), nodes: [director] });
  h.menus.paletteEntries.find(entry => entry.id === "command-ctrl_ask_director")!.fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.calls.filter(call => call.action === "node").length, 0);
  assert.equal(h.calls.find(call => call.action === "focusDirector")?.values[0], director.id);
});

test("Step 5.2 wire variants retain continuation modes, paired fanout, reference snapshots and event ordering", t => {
  jsx(t);
  const source = newNode("agent", 0, 0), doc = { ...emptyDocument(), nodes: [source] }, catalog = nodeCreateCatalog(doc);
  const continuation = wireCreateEntries(catalog, { portKind: "continuation", direction: "out", sourceNode: source });
  assert.deepEqual(continuation.slice(0, 4).map(entry => entry.selection.action === "create-node" &&
    [entry.id, entry.selection.edgePatch?.mode, entry.selection.edgePatch?.trigger]), [
    ["cont-out-auto", "conclusion", "auto"], ["cont-out-confirm", "conclusion", "confirm"],
    ["cont-out-session", "session", "auto"], ["cont-out-fork", "fork", "confirm"],
  ]);
  assert.ok(continuation.some(entry => entry.selection.action === "create-fanout"));
  const incoming = wireCreateEntries(catalog, { portKind: "continuation", direction: "in", targetNode: source });
  assert.equal(incoming[0].selection.action, "create-fanout");
  const reference = wireCreateEntries(catalog, { portKind: "reference", direction: "out", sourceNode: source });
  assert.deepEqual(reference.slice(1, 3).map(entry => entry.selection), [{ action: "create-display", fixed: false }, { action: "create-display", fixed: true }]);
  const wire = { portKind: "event", direction: "out", sourceNode: source, portId: "event" } as const;
  const event = compatibleCreateEntries(doc, wireCreateEntries(catalog, wire), wire);
  assert.deepEqual(event.map(entry => entry.id), ["event-flowspace/notice", "event-flowspace/assign", "event-flowspace/condition", "event-note", "event-board", "event-agent"]);
  for (const entry of event) {
    assert.equal(entry.selection.action, "create-node");
    const selection = entry.selection as Extract<QuickCreateSelection, { action: "create-node" }>;
    assert.deepEqual(selection.edgePatch?.event, { kinds: ["done"], cooldownMs: 1000, maxTimes: 10 });
  }
});

test("Step 5.2 tool-only reference filtering and multi-token search retain compatibility and IDs", t => {
  jsx(t);
  const source = newFlowNode("flowspace/exec-terminal", 0, 0), doc = { ...emptyDocument(), nodes: [source] };
  const wire = { portKind: "reference", direction: "out", sourceNode: source, portId: "out" } as const;
  const entries = compatibleCreateEntries(doc, wireCreateEntries(nodeCreateCatalog(doc), wire), wire);
  assert.ok(entries.some(entry => entry.id === "ref-out-agent"));
  assert.equal(entries.some(entry => ["ref-out-follow", "ref-out-pinned", "flowspace/split"].includes(entry.id)), false);
  const catalog = nodeCreateCatalog(doc), operator = catalog.find(entry => entry.id === "node-operator")!;
  assert.equal(matchesCreateQuery(operator, "node-operator agent"), true);
  assert.equal(matchesCreateQuery(operator, "node-operator agent impossible"), false);
  const h = menuHarness(doc, { paletteDialog: { targetNodeId: null, query: "node-operator agent", index: 0 } });
  assert.deepEqual(h.menus.paletteEntries.map(entry => entry.id), ["node-operator"]);
});

test("Step 5.2 pack and locale refreshes appear in the same directory and preserve canvas:false wire-only nodes", async t => {
  jsx(t);
  const pack = parsePackManifest(JSON.parse(await readFile(new URL("./fixtures/packs/demo.keyword-router/pack.json", import.meta.url), "utf8")));
  const decl = pack.contributes.nodes![0];
  decl.title = { en: "Compass router", zh: "罗盘路由" };
  decl.description = { en: "Route guide records", zh: "按导览记录分流" };
  decl.quickCreate = { canvas: true, afterContinuationOut: true };
  let response: CatalogResponse = { catalogRevision: 1, packs: [], nodes: [decl], types: [], converters: [], widgets: {} };
  const client = new ClientCatalog(async () => response); t.after(() => client.dispose());
  await client.synchronize(1);
  const doc = emptyDocument();
  assert.equal(nodeCreateCatalog(doc, "en").find(entry => entry.id === decl.flowType)?.label, "Compass router");
  setLanguage("zh");
  assert.equal(menuHarness(doc).menus.paletteEntries.find(entry => entry.id === decl.flowType)?.label, "罗盘路由");
  const updated = structuredClone(decl); updated.quickCreate = { canvas: false, afterContinuationOut: true };
  response = { ...response, catalogRevision: 2, nodes: [updated] };
  await client.synchronize(2);
  assert.equal(nodeCreateCatalog(doc).some(entry => entry.id === decl.flowType), false);
  assert.ok(wireCreateEntries(nodeCreateCatalog(doc, "zh", true, true), { portKind: "continuation", direction: "out" }).some(entry => entry.id === decl.flowType));
  assert.equal(menuHarness(doc).menus.paletteEntries.some(entry => entry.id === decl.flowType), false);
});

test("Step 5.2 @ mention palette keeps node/file mentions without exposing create commands", t => {
  jsx(t);
  const target = { ...newNode("agent", 0, 0), id: "target" }, source = { ...newNode("note", 0, 0), id: "source", title: "Sundial source" };
  const doc = { ...emptyDocument(), nodes: [target, source] };
  const h = menuHarness(doc, { paletteDialog: { targetNodeId: target.id, query: "", index: 0 }, workspaceFilesList: ["guide/compass.md"] });
  assert.deepEqual(h.menus.paletteEntries.map(entry => entry.id), ["node-focus-source", "file-mention-guide/compass.md"]);
  h.menus.paletteEntries[0].fn();
  assert.equal(doc.edges[0].source, source.id); assert.equal(doc.edges[0].target, target.id);
  h.menus.paletteEntries[1].fn();
  assert.match(target.draft!, /@guide\/compass.md/);
});
