import test from "node:test";
import { newNode, newEdge, newFlowNode, emptyDocument } from "../src/core/document.ts";
import { migrateGraph, migrateDocument } from "../src/core/migrate.ts";
import assert from "node:assert/strict";
import { connectionPort } from "../src/core/connect.ts";
import { type ContextSnapshot, type FlowspaceRun, type FlowNode } from "../src/types.ts";
import { createHostState } from "../src/host/state.ts";
import { loadInitialHostState } from "../src/host/documentService.ts";
import { checkGraph } from "../src/host/storage.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HostCatalog } from "../src/host/catalog.ts";
import { PackService } from "../src/host/packs/packService.ts";
import { PackTrustStore } from "../src/host/packs/trustStore.ts";

test("legacy off continuations become idempotent references without losing frozen content", () => {
  const source = newNode("note", 0, 0), target = newNode("agent", 400, 0);
  const edge = { ...newEdge(source.id, target.id, "continuation"), trigger: "off" as const,
    snapshotContent: { dataType: "record" as const, value: { nested: [null, "value"] } }, sentVersion: "v1" };
  const graph = { nodes: [source, target], edges: [edge] };
  migrateGraph(graph);
  assert.equal(edge.kind, "reference");
  assert.equal(edge.trigger, "off");
  assert.equal(edge.slot, "inject");
  assert.deepEqual(edge.snapshotContent, { dataType: "record", value: { nested: [null, "value"] } });
  assert.equal(edge.sentVersion, "v1");
  const first = structuredClone(graph);
  migrateGraph(graph);
  assert.deepEqual(graph, first);
});

test("fixed Flow reference inputs migrate to ref while ordinary in stays continuation", () => {
  const source = newNode("note", 0, 0), target = newFlowNode("flowspace/split", 400, 0);
  const implicit = newEdge(source.id, target.id, "reference");
  const explicit = { ...newEdge(source.id, target.id, "reference"), targetPort: "in" };
  const disabled = { ...newEdge(source.id, target.id, "continuation"), trigger: "off" as const, targetPort: "in" };
  const active = { ...newEdge(source.id, target.id, "continuation"), targetPort: "in" };
  const graph = { nodes: [source, target], edges: [implicit, explicit, disabled, active] };
  migrateGraph(graph);
  assert.deepEqual(graph.edges.map(edge => [edge.kind, edge.targetPort]), [
    ["reference", "ref"], ["reference", "ref"], ["reference", "ref"], ["continuation", "in"],
  ]);
  assert.equal(connectionPort(target, "reference", "in")?.id, "ref");
});

test("cold Host loading migrates every graph while preserving delayed tokens and frozen step history", async () => {
  const doc = emptyDocument(), source = { ...newNode("agent", 0, 0), sessionId: "stored-session" };
  const material = newNode("note", 0, 300), review = newFlowNode("flowspace/human-review", 400, 0), observer = newNode("agent", 800, 0);
  doc.nodes = [source, material, review, observer];
  doc.edges = [
    { ...newEdge(source.id, review.id, "continuation"), trigger: "confirm", logic: { delayMs: 5000 } },
    { ...newEdge(material.id, review.id, "reference"), targetPort: "in" },
    { ...newEdge(source.id, observer.id, "continuation"), trigger: "off" },
  ];
  const template = { id: "legacy-template", title: "Template", description: "", revision: 1, w: 800, h: 400,
    ports: [], nodes: structuredClone(doc.nodes), edges: structuredClone(doc.edges) };
  const snapshot = { id: "legacy-snapshot", title: "Snapshot", createdAt: 1, viewport: { x: 0, y: 0, zoom: 1 },
    nodes: structuredClone(doc.nodes), edges: structuredClone(doc.edges) };
  const frozen: ContextSnapshot = { id: "frozen-output", kind: "text", sourceNodeId: source.id, sourceSessionId: source.sessionId,
    title: "Frozen", text: "stored output", capturedAt: 1, version: "frozen-v1", taint: "untrusted",
    content: { dataType: "record", value: { nested: [null, "original"] }, taint: "untrusted" }, meta: { reason: "stored reason" } };
  const run: FlowspaceRun = { id: "delayed-run", title: "Delayed", origin: "canvas", state: "waiting", createdAt: 1, scope: null,
    roots: [source.id], participants: [source.id, review.id, observer.id], graph: { nodes: structuredClone(doc.nodes), edges: structuredClone(doc.edges) },
    notes: ["stored note"], tokens: [{ id: "delayed-token", edgeId: doc.edges[0].id, stepId: "completed-step", source: structuredClone(frozen),
      ready: false, consumed: false, dismissed: false, createdAt: 2, delayUntil: 5002, needsRelease: true, boundary: false }],
    steps: [{ id: "completed-step", requestId: "completed-request", nodeId: source.id, sessionId: source.sessionId, task: "original task",
      state: "completed", iteration: 1, createdAt: 1, endedAt: 2, sources: [structuredClone(frozen)], sourcePorts: ["in"],
      output: frozen.text, outputContent: structuredClone(frozen.content), portOutputs: { out: structuredClone(frozen) } },
    { id: "human-step", requestId: "human-request", nodeId: review.id, task: "original review", state: "awaiting", iteration: 1,
      createdAt: 2, sources: [structuredClone(frozen), { ...structuredClone(frozen), id: "frozen-ref", sourceNodeId: material.id }],
      sourcePorts: ["in", "in"], human: { question: "Stored question", options: ["out", "skip"],
        fields: [{ name: "text", label: "Review", type: "review", required: true }], initial: { text: "frozen answer" } } }],
  };
  const storedRun = structuredClone(run), storedDoc = structuredClone(doc);
  const tables = new Map<string, Map<string, unknown>>([
    ["documents", new Map([["main", doc]])], ["templates", new Map([[template.id, template]])],
    ["snapshots", new Map([[snapshot.id, snapshot]])], ["runs", new Map([[run.id, run]])],
  ]);
  const domain = { table(name: string) {
    const values = tables.get(name) ?? new Map(); tables.set(name, values);
    return { get: (id: string) => values.get(id), entries: () => values.entries(),
      put: async (id: string, value: unknown) => { values.set(id, value); } };
  } };
  const state = createHostState();
  await loadInitialHostState(domain as never, { trackWorktree() {} } as never, state);
  for (const graph of [state.doc, ...state.doc.templates!, ...state.doc.snapshots!, state.runs[0].graph]) {
    assert.equal(graph.edges[1].targetPort, "ref");
    assert.deepEqual([graph.edges[2].kind, graph.edges[2].slot], ["reference", "inject"]);
    assert.deepEqual(graph.edges.map(edge => edge.id), storedRun.graph.edges.map(edge => edge.id));
    assert.deepEqual(graph.edges[0], storedRun.graph.edges[0], "active delayed/confirmed continuation topology stays frozen");
  }
  assert.deepEqual(state.runs[0].graph.nodes, storedRun.graph.nodes);
  const { graph: _loadedGraph, ...loadedHistory } = state.runs[0];
  const { graph: _storedGraph, ...storedHistory } = storedRun;
  assert.deepEqual(loadedHistory, storedHistory, "tokens, human state, sources, sourcePorts and outputs remain byte-equivalent data");
  assert.deepEqual(run, storedRun, "loading does not mutate the stored run object");
  assert.deepEqual(doc, storedDoc, "loading does not mutate the stored document object");
});

function memoryDomain(initial: Array<[string, Array<[string, unknown]>]> = []) {
  const tables = new Map(initial.map(([name, rows]) => [name, new Map(rows)]));
  return { table(name: string) {
    const values = tables.get(name) ?? new Map<string, unknown>();
    tables.set(name, values);
    return { get: (id: string) => values.get(id), keys: () => values.keys(), entries: () => values.entries(),
      put: async (id: string, value: unknown) => { values.set(id, value); },
      delete: async (id: string) => { values.delete(id); } };
  } };
}

function card(source: FlowNode, options: Partial<FlowNode> = {}): FlowNode {
  return { ...newNode("display", 400, 0), sourceNodeId: source.id, fixed: false,
    text: "captured output", sourceSeq: 17, ...options };
}

test("display migration is deterministic and idempotent while preserving fixed and pinned captures", () => {
  const source = { ...newNode("agent", 0, 0), sessionId: "source-session" };
  const displays = [card(source), card(source, { fixed: true }), card(source, { pinned: true })];
  const detail = { ...newNode("detail", 400, 300), sourceNodeId: source.id, sourceSeq: 9, text: "detail capture" };
  const original = { nodes: [source, ...displays, detail], edges: [] };
  const first = structuredClone(original), second = structuredClone(original);
  migrateGraph(first);
  migrateGraph(second);
  assert.deepEqual(first, second, "loading the same legacy graph produces the same wire identities");
  assert.equal(first.edges.length, displays.length);
  for (const display of displays) {
    const migrated = first.nodes.find(node => node.id === display.id)!;
    const { sourceNodeId: _legacySource, ...presentation } = display;
    assert.deepEqual(migrated, presentation);
    assert.equal(first.edges.filter(edge => edge.target === display.id).length, 1);
    const edge = first.edges.find(edge => edge.target === display.id)!;
    assert.deepEqual([edge.kind, edge.source, edge.target], ["reference", source.id, display.id]);
  }
  assert.deepEqual(first.nodes.find(node => node.id === detail.id), detail, "details retain their accessory relationship");
  const migrated = structuredClone(first);
  migrateGraph(first);
  assert.deepEqual(first, migrated);
  assert.doesNotThrow(() => checkGraph(first, { mode: "load" }));
});

test("cold loading migrates display wires in document, templates, snapshots and run graphs without rewriting history", async () => {
  const doc = emptyDocument(), source = { ...newNode("agent", 0, 0), sessionId: "stored-session" };
  const display = card(source, { fixed: true });
  doc.nodes = [source, display];
  doc.templates = [{ id: "legacy-template", title: "Template", description: "", revision: 1, w: 800, h: 400,
    ports: [], nodes: structuredClone(doc.nodes), edges: [] }];
  doc.snapshots = [{ id: "legacy-snapshot", title: "Snapshot", createdAt: 1, viewport: { x: 0, y: 0, zoom: 1 },
    nodes: structuredClone(doc.nodes), edges: [] }];
  const captured = snapshotWithContent(source, { dataType: "record", value: { exact: [null, "stored"] }, taint: "untrusted" }, 1);
  const run: FlowspaceRun = { id: "stored-run", title: "Stored", origin: "canvas", state: "completed", createdAt: 1, scope: null,
    roots: [source.id], participants: [source.id], graph: { nodes: structuredClone(doc.nodes), edges: [] }, notes: [], tokens: [],
    steps: [{ id: "stored-step", requestId: "stored-request", nodeId: source.id, sessionId: source.sessionId,
      task: "original task", state: "completed", iteration: 1, createdAt: 1, endedAt: 2, sources: [captured], sourcePorts: ["in"],
      output: "stored output", outputContent: captured.content, portOutputs: { out: captured } }] };
  const originalDoc = structuredClone(doc), originalRun = structuredClone(run);
  const domain = memoryDomain([["documents", [["main", doc]]], ["runs", [[run.id, run]]]]);
  const state = createHostState();
  await loadInitialHostState(domain as never, { trackWorktree() {} } as never, state);
  for (const graph of [state.doc, ...state.doc.templates!, ...state.doc.snapshots!, state.runs[0].graph]) {
    assert.equal(graph.edges.length, 1);
    assert.equal(graph.edges[0].id, state.doc.edges[0].id);
    assert.deepEqual([graph.edges[0].source, graph.edges[0].target, graph.edges[0].kind], [source.id, display.id, "reference"]);
    assert.equal(graph.nodes.find(node => node.id === display.id)?.sourceNodeId, undefined);
    assert.equal(graph.nodes.find(node => node.id === display.id)?.sourceSeq, 17);
  }
  assert.deepEqual(state.runs[0].steps, originalRun.steps);
  assert.deepEqual(state.runs[0].tokens, originalRun.tokens);
  assert.deepEqual(doc, originalDoc);
  assert.deepEqual(run, originalRun);
  const migrated = structuredClone(state.doc);
  migrateDocument(state.doc);
  assert.deepEqual(state.doc, migrated);
});

test("old mode migrates effective kinds idempotently through document/template/snapshot graphs", () => {
  const a = newNode("agent", 0, 0), b = newNode("note", 300, 0), kinds = ["done", "error", "running", "container", "output", "tool", "usage"] as const;
  const edges = (["end", "change", "continuous"] as const).map(mode => ({ ...newEdge(a.id, b.id, "event"), event: { mode, kinds: [...kinds] } }));
  const doc = { ...emptyDocument(), nodes: [a, b], edges, templates: [{ id: "tpl", nodes: [a, b], edges: structuredClone(edges) }], snapshots: [{ id: "snap", nodes: [a, b], edges: structuredClone(edges) }] } as any;
  migrateDocument(doc); const once = structuredClone(doc); migrateDocument(doc); assert.deepEqual(doc, once);
  for (const graph of [doc, ...doc.templates, ...doc.snapshots]) {
    assert.deepEqual(graph.edges.map((edge: any) => edge.event.kinds), [["done", "error"], ["done", "error", "running", "container"], ["output", "tool", "usage"]]);
    assert.ok(graph.edges.every((edge: any) => !Object.hasOwn(edge.event, "mode")));
  }
});

test("a trusted migrate face upgrades old node config through frozen sandbox code", async (t) => {
  const previousHome = process.env.DSH_HOME;
  const home = await mkdtemp(join(tmpdir(), "flowspace-migration-"));
  process.env.DSH_HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });
  const dir = join(home, "flowspace/packs/migration-spec");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "pack.json"), JSON.stringify({
    protocol: 1, id: "migration-spec", version: "2.0.0", title: "Migration", runtime: "sandbox", entry: "./index.js", permissions: {},
    contributes: { nodes: [{
      flowType: "migration-spec/node", version: 2, title: "Node", family: "data", icon: "data", faces: ["migrate"],
      configSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, ports: [], capabilities: { resourceOnly: true },
    }] },
  }));
  await writeFile(join(dir, "index.js"), 'export default {"migration-spec/node":{migrate({oldConfig}){return {config:{text:oldConfig.legacy}}}}};');

  const records = new Map<string, unknown>();
  const catalog = new HostCatalog(() => {});
  const service = new PackService({
    trust: new PackTrustStore({ get: (key) => records.get(key), put: async (key, value) => { records.set(key, value); }, entries: () => records.entries() } as never),
    catalog, workspaceRoots: () => [], subprocess: () => undefined,
    values: { hydrate: async (value: unknown) => value, freeze: async (value: unknown) => value },
    register: () => () => {}, capability: () => async () => null, log: (error: unknown) => { throw error; },
  } as never);
  t.after(async () => { await service.dispose(); catalog.dispose(); });

  await service.reload();
  await service.trust("migration-spec");
  const doc = emptyDocument();
  doc.nodes = [{ ...newNode("flow", 0, 0), flowType: "migration-spec/node", configVersion: 1, config: { legacy: "preserved" } }];
  await service.migrateDocument(doc);
  assert.deepEqual(doc.nodes[0].config, { text: "preserved" });
  assert.equal(doc.nodes[0].configVersion, 2);
});
