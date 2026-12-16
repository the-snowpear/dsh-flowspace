import test from "node:test";
import { newNode, newEdge, newFlowNode, emptyDocument } from "../src/core/document.ts";
import { migrateGraph, migrateDocument, migrateRun } from "../src/core/migrate.ts";
import { cycleKeyOf, reconcileLoopLimits } from "../src/core/graph.ts";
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
import { legacyDocumentSchema } from "../src/host/storage.ts";

test("canvas, template, snapshot and run loading preserve pinned composite identity and authored script bytes", () => {
  const canvas = emptyDocument();
  const pinned = newFlowNode("flowspace/composite.2.example", 0, 0);
  const script = newFlowNode("flowspace/script", 0, 0);
  script.config!.code = "export default {run(){return {outputs:{out:'keep {{x}}'}}}}\n";
  script.config!.permissions = { vars: "read" };
  const graph = { nodes: [pinned, script], edges: [] };
  const initial = {
    ...canvas,
    ...graph,
    templates: [
      { ...graph, id: "template", title: "Template", description: "", revision: 1, w: 300, h: 200, ports: [] },
    ],
    snapshots: [{ ...graph, id: "snapshot", title: "Snapshot", createdAt: 1, viewport: canvas.viewport }],
  };
  const loaded = legacyDocumentSchema.parse(initial);
  for (const g of [loaded, ...loaded.templates!, ...loaded.snapshots!]) {
    assert.equal(g.nodes[0]!.flowType, pinned.flowType);
    assert.equal(g.nodes[0]!.configVersion, 2);
    assert.deepEqual(g.nodes[1]!.config, script.config);
  }
  assert.deepEqual(legacyDocumentSchema.parse(loaded), loaded);
  const run = {
    graph: { ...structuredClone(graph), compositeOwners: { inner: { instanceId: pinned.id, path: ["Saved"] } } },
    tokens: [],
  } as unknown as FlowspaceRun;
  migrateRun(run);
  const cold = structuredClone(run);
  migrateRun(run);
  assert.deepEqual(run, cold);
  assert.equal(run.graph.nodes[0]!.configVersion, 2);
  assert.deepEqual(run.graph.nodes[1]!.config, script.config);
});

test("legacy off continuations become idempotent references without losing frozen content", () => {
  const source = newNode("note", 0, 0), target = newNode("agent", 400, 0);
  const edge = { ...newEdge(source.id, target.id, "continuation"), trigger: "off" as const,
    snapshotContent: { dataType: "record" as const, value: { nested: [null, "value"] } }, sentVersion: "v1" };
  const graph = { nodes: [source, target], edges: [edge] };
  migrateGraph(graph);
  assert.equal(edge.kind, "reference");
  assert.equal("trigger" in edge, false);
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

test("display migration is deterministic and idempotent and moves fixed captures onto their input wire", () => {
  const source = { ...newNode("agent", 0, 0), sessionId: "source-session" };
  const fixed = card(source, { fixed: true }), pinned = card(source, { pinned: true });
  const displays = [card(source), fixed, pinned];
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
    assert.deepEqual(migrated, { ...presentation, fixed: false }, "pinning stays a layout choice; the card itself no longer freezes");
    assert.equal(first.edges.filter(edge => edge.target === display.id).length, 1);
    const edge = first.edges.find(edge => edge.target === display.id)!;
    assert.deepEqual([edge.kind, edge.source, edge.target], ["reference", source.id, display.id]);
    assert.equal(edge.kind === "reference" ? edge.snapshotText : undefined, display === fixed ? "captured output" : undefined);
  }
  assert.deepEqual(first.nodes.find(node => node.id === detail.id), detail, "details retain their accessory relationship");
  const migrated = structuredClone(first);
  migrateGraph(first);
  assert.deepEqual(first, migrated);
  assert.doesNotThrow(() => checkGraph(first, { mode: "load" }));
});

test("a fixed display keeps its version on the input wire, follows when empty and stays a detached copy without one", () => {
  const source = { ...newNode("note", 0, 0), text: "current note" };
  const tainted = { ...card(source, { fixed: true }), taint: "untrusted" as const, sourceNodeId: undefined };
  const empty = { ...card(source, { fixed: true, text: "" }), sourceNodeId: undefined };
  const frozen = { ...card(source, { fixed: true, text: "card copy" }), sourceNodeId: undefined };
  const detached = { ...card(source, { fixed: true, text: "orphan copy" }), sourceNodeId: undefined };
  const frozenWire = { ...newEdge(source.id, frozen.id, "reference"), snapshotText: "wire copy", snapshotMeta: { at: 3, turn: 2 } };
  const graph = { nodes: [source, tainted, empty, frozen, detached],
    edges: [newEdge(source.id, tainted.id, "reference"), newEdge(source.id, empty.id, "reference"), frozenWire] };
  migrateGraph(graph);
  const input = (id: string) => graph.edges.find(edge => edge.target === id)!;
  assert.deepEqual(input(tainted.id), { ...input(tainted.id), snapshotText: "captured output",
    snapshotContent: { dataType: "text", value: "captured output", taint: "untrusted" } });
  assert.equal(input(empty.id).kind === "reference" && input(empty.id).snapshotText, undefined, "an empty fixed card follows its source");
  assert.deepEqual(input(frozen.id), frozenWire, "an existing wire snapshot wins over the card's own copy");
  assert.equal(detached.text, "orphan copy");
  assert.ok(graph.nodes.every(node => node.kind !== "display" || node.fixed === false));
  const once = structuredClone(graph);
  migrateGraph(graph);
  assert.deepEqual(graph, once);
  assert.doesNotThrow(() => checkGraph(graph, { mode: "load" }));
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
    assert.equal(graph.nodes.find(node => node.id === display.id)?.fixed, false);
    assert.equal(graph.edges[0].kind === "reference" ? graph.edges[0].snapshotText : undefined, "captured output");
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

test("Stage A migration upgrades participation, prompts, fork origin, cycle loopLimits, and strips legacy fields idempotently", () => {
  const a = newNode("agent", 0, 0, "A");
  const b = newNode("agent", 400, 0, "B");
  const c = newNode("agent", 800, 0, "C");
  const d = newNode("agent", 1200, 0, "D");
  for (const n of [a, b, c, d]) {
    delete (n as unknown as Record<string, unknown>).runMode;
    delete (n as unknown as Record<string, unknown>).instruction;
  }
  Object.assign(a, { participation: "global", task: "First shot", continuationPrompt: "Repeat A", draft: "" });
  Object.assign(b, { participation: "manual", task: "Only task", draft: "" });
  Object.assign(c, { participation: "bypassed", sessionId: "bound-c", task: "Old C", continuationPrompt: "Auto C", draft: "Live draft C" });
  Object.assign(d, { participation: "paused", task: "Paused D", draft: "" });

  const forkEdge = { ...newEdge(a.id, b.id, "continuation"), mode: "fork" as never, originMode: "fork" as never, maxRounds: 5 };
  const cycleForward = { ...newEdge(b.id, c.id, "continuation"), maxRounds: 4 };
  const cycleBack = { ...newEdge(c.id, b.id, "continuation"), maxRounds: 2 };
  const badRef = { ...newEdge(a.id, d.id, "reference"), trigger: "confirm", mode: "session" };

  const doc = {
    ...emptyDocument(),
    nodes: [a, b, c, d],
    edges: [forkEdge, cycleForward, cycleBack, badRef],
  } as any;
  doc.templates = [{ id: "tpl", title: "T", description: "", revision: 1, w: 800, h: 400, ports: [], nodes: structuredClone(doc.nodes), edges: structuredClone(doc.edges) }];
  doc.snapshots = [{ id: "snap", title: "S", createdAt: 1, viewport: { x: 0, y: 0, zoom: 1 }, nodes: structuredClone(doc.nodes), edges: structuredClone(doc.edges) }];

  migrateDocument(doc);
  const once = structuredClone(doc);
  migrateDocument(doc);
  assert.deepEqual(doc, once, "migration must be strictly idempotent");

  for (const graph of [doc, doc.templates[0], doc.snapshots[0]]) {
    const [ma, mb, mc, md] = graph.nodes;
    // A1: participation -> runMode
    assert.deepEqual([ma.runMode, mb.runMode, mc.runMode, md.runMode], ["auto", "confirm", "bypass", "off"]);
    for (const node of graph.nodes) {
      assert.equal("participation" in node, false);
      assert.equal("task" in node, false);
      assert.equal("continuationPrompt" in node, false);
    }
    for (const edge of graph.edges) assert.equal("originMode" in edge, false);
    // A2: instruction & draft rules
    assert.deepEqual([ma.instruction, ma.draft], ["Repeat A", "First shot"]);
    assert.deepEqual([mb.instruction, mb.draft], ["Only task", ""]);
    assert.deepEqual([mc.instruction, mc.draft], ["Auto C", "Live draft C"]);
    // A6: fork edge moved to target sessionOrigin
    assert.equal(graph.edges[0].mode, "conclusion");
    assert.deepEqual(mb.sessionOrigin, { fork: ma.id });
    // A7: cycle loopLimits uses min(maxRounds) inside SCC and drops non-cycle maxRounds
    const key = cycleKeyOf([mb.id, mc.id]);
    assert.deepEqual(graph.loopLimits, { [key]: 2 });
    for (const edge of graph.edges) assert.equal("maxRounds" in edge, false);
    // A9: cross-kind fields stripped from reference edge
    assert.equal("trigger" in graph.edges[3], false);
    assert.equal("mode" in graph.edges[3], false);
  }

  // A7: SCC merge/split reconciliation takes minimum of overlapping cycle limits
  const e = newNode("agent", 1600, 0, "E");
  const mergedNodes = [b, c, e];
  const mergedEdges = [
    newEdge(b.id, c.id, "continuation"),
    newEdge(c.id, e.id, "continuation"),
    newEdge(e.id, b.id, "continuation"),
  ];
  const reconciled = reconcileLoopLimits(mergedNodes, mergedEdges, {
    [cycleKeyOf([b.id, c.id])]: 4,
    [cycleKeyOf([c.id, e.id])]: 2,
  });
  assert.deepEqual(reconciled, { [cycleKeyOf([b.id, c.id, e.id])]: 2 });
});

test("migrateRun cleanly settles legacy persisted boundary tokens and completes waiting runs", () => {
  const a = newNode("agent", 0, 0, "A");
  const b = newNode("agent", 400, 0, "BoundaryTarget");
  const edge = newEdge(a.id, b.id, "continuation");
  const run: FlowspaceRun = {
    id: "legacy-boundary-run",
    title: "Legacy Boundary",
    origin: "canvas",
    state: "waiting",
    createdAt: 1,
    scope: [a.id],
    roots: [a.id],
    participants: [a.id],
    graph: { nodes: [a, b], edges: [edge] },
    notes: [],
    steps: [{ id: "s1", requestId: "r1", nodeId: a.id, state: "completed", iteration: 1, task: "go", sources: [], createdAt: 1, endedAt: 2 }],
    tokens: [{
      id: "tok-boundary",
      edgeId: edge.id,
      stepId: "s1",
      source: { id: "src-1", kind: "text", sourceNodeId: a.id, title: "A", text: "done", capturedAt: 2 },
      ready: false,
      consumed: false,
      dismissed: false,
      boundary: true,
      needsRelease: true,
      createdAt: 2,
    }],
  };

  migrateRun(run);
  assert.equal(run.state, "completed");
  assert.equal(run.tokens[0].boundary, false);
  assert.equal(run.tokens[0].dismissed, true);
  assert.equal(run.tokens[0].consumed, true);
  assert.ok(run.notes.includes("在 BoundaryTarget 处到达范围边界，可从这里继续"));
});
