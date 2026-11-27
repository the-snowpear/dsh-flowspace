import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { connectionPort } from "../src/core/connect.ts";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { migrateDocument, migrateGraph } from "../src/core/migrate.ts";
import { registerDescriptor } from "../src/core/nodes/registry.ts";
import { checkDocument, checkGraph } from "../src/host/storage.ts";
import { DocumentService, loadInitialHostState } from "../src/host/documentService.ts";
import { createHostState } from "../src/host/state.ts";
import type { ContextSnapshot, FlowspaceRun } from "../src/types.ts";

test("Step 1 legacy off continuations become idempotent references without losing frozen content", () => {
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

test("Step 1 a pending fork remains a one-shot confirmed continuation", () => {
  const source = newNode("agent", 0, 0), target = newNode("agent", 400, 0);
  const edge = { ...newEdge(source.id, target.id, "continuation"), trigger: "off" as const, mode: "fork" as const };
  const graph = { nodes: [source, target], edges: [edge] };
  migrateGraph(graph);
  assert.deepEqual([edge.kind, edge.trigger, edge.mode], ["continuation", "confirm", "fork"]);
  const first = structuredClone(graph);
  migrateGraph(graph);
  assert.deepEqual(graph, first);
});

test("Step 1 a bound Agent retains its recorded fork origin while an off wire becomes reference", () => {
  const source = newNode("agent", 0, 0), target = { ...newNode("agent", 400, 0), sessionId: "existing-session" };
  const edge = { ...newEdge(source.id, target.id, "continuation"), trigger: "off" as const, originMode: "fork" as const };
  const graph = { nodes: [source, target], edges: [edge] };
  checkGraph(graph, { mode: "load" });
  assert.deepEqual([edge.kind, edge.mode, edge.originMode, edge.trigger, edge.slot], ["reference", "conclusion", "fork", "off", "inject"]);
});

test("Step 1 fixed Flow reference inputs migrate to ref while ordinary in stays continuation", () => {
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

test("Step 1 custom in ports and authored template input names remain compatible", t => {
  t.after(registerDescriptor({ flowType: "migration/custom", version: 1, family: "data", titleKey: "custom", descKey: "custom",
    icon: "braces", configSchema: z.object({}), defaultConfig: {}, ports: () => [
      { id: "in", role: "reference", direction: "in", dataType: "text" },
    ], capabilities: {}, quickCreate: { canvas: true }, size: { compact: [256, 96], full: [312, 200] }, experimental: true }));
  const source = newNode("note", 0, 0), custom = newFlowNode("migration/custom", 400, 0), named = newFlowNode("flowspace/template", 800, 0);
  named.config = { ...named.config, inputs: ["in"], template: "{{in}}" };
  const graph = { nodes: [source, custom, named], edges: [custom, named].map(target => ({ ...newEdge(source.id, target.id, "reference"), targetPort: "in" })) };
  migrateGraph(graph);
  assert.deepEqual(graph.edges.map(edge => edge.targetPort), ["in", "in"]);
  assert.equal(connectionPort(custom, "reference", "in")?.id, "in");
});

test("Step 1 loading migrates templates and snapshots, while editing rejects disabled continuations", () => {
  const doc = emptyDocument(), source = newNode("agent", 0, 0), target = newNode("agent", 400, 0);
  doc.nodes = [source, target];
  doc.edges = [{ ...newEdge(source.id, target.id, "continuation"), trigger: "off" }];
  doc.templates = [{ id: "legacy-template", title: "Legacy", description: "", revision: 1, w: 800, h: 400,
    ports: [], nodes: structuredClone(doc.nodes), edges: structuredClone(doc.edges) }];
  doc.snapshots = [{ id: "legacy-snapshot", title: "Legacy", createdAt: 1, viewport: { x: 0, y: 0, zoom: 1 },
    nodes: structuredClone(doc.nodes), edges: structuredClone(doc.edges) }];
  assert.throws(() => checkGraph(structuredClone(doc), { mode: "edit" }), /接续线仅支持/);
  checkDocument(doc, { mode: "load" });
  for (const graph of [doc, ...doc.templates!, ...doc.snapshots!]) assert.equal(graph.edges[0].kind, "reference");
  const first = structuredClone(doc);
  migrateDocument(doc);
  assert.deepEqual(doc, first);
  assert.doesNotThrow(() => checkDocument(doc, { mode: "edit", previous: first }));
});

test("Step 1 document and template imports migrate old disabled continuations before edit validation", async t => {
  const state = createHostState(), tables = new Map<string, Map<string, unknown>>();
  const domain = { table(name: string) {
    const values = tables.get(name) ?? new Map(); tables.set(name, values);
    return { get: (id: string) => values.get(id), keys: () => values.keys(), entries: () => values.entries(),
      put: async (id: string, value: unknown) => { values.set(id, value); }, delete: async (id: string) => { values.delete(id); } };
  } };
  const service = new DocumentService({ state, domain, ctx: {}, arena: {}, runtime: {}, teams: { isLead: () => false },
    teamAssets: { prepareImport: async () => ({ missing: [], roleIds: new Map(), teamIds: new Map(), additions: {} }), addImported: async () => {} },
    workspaceFs: { trackWorktree() {} }, publish() {}, getScheduler: () => ({ transact: async <T>(fn: () => Promise<T>) => fn() }),
    getContainers: () => ({ changes: () => [] }), getDataFileWatch: () => ({ sync: async () => {} }),
    getReferences: () => ({ invalidateFileFingerprints() {}, pruneToolRestrictions() {}, syncLiveReferenceVersions() {} }),
  } as never);
  t.after(() => service.dispose());
  const doc = emptyDocument(), source = newNode("agent", 0, 0), target = newNode("agent", 400, 0);
  doc.nodes = [source, target]; doc.edges = [{ ...newEdge(source.id, target.id, "continuation"), trigger: "off" }];
  assert.equal((await service.importWorkflow({ document: doc })).kind, "imported");
  assert.equal(state.doc.edges[0].kind, "reference");
  assert.equal(state.doc.edges[0].slot, "inject");
  const template = { id: "old-template", title: "Legacy", description: "", revision: 1, w: 800, h: 400,
    ports: [], nodes: doc.nodes, edges: doc.edges };
  assert.equal((await service.importWorkflow({ template })).kind, "imported");
  assert.equal(state.doc.templates?.[0].edges[0].kind, "reference");
  assert.equal(state.doc.templates?.[0].edges[0].slot, "inject");
  assert.equal(doc.edges[0].kind, "continuation", "import does not mutate the caller's document");
});

test("Step 1 cold Host loading migrates every graph while preserving delayed tokens and frozen step history", async () => {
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
