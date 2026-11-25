import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { z } from "zod";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { applyDocumentPatch, validateDocument } from "../src/core/documentPatch.ts";
import { parsePackManifest, registerPackManifest } from "../src/core/nodes/catalog.ts";
import { descriptorOf, portsOf, registerDescriptor } from "../src/core/nodes/registry.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { Scheduler, type RuntimeAdapter } from "../src/core/scheduler.ts";
import { assertGraphRunnable, checkDocument, checkGraph, documentSchema, flowContentSchema } from "../src/host/storage.ts";
import { DocumentService, loadInitialHostState } from "../src/host/documentService.ts";
import { createHostState } from "../src/host/state.ts";
import type { FlowNode, FlowspaceDocument, RunStep } from "../src/types.ts";

const packIds = ["demo.keyword-router", "demo.collection-tools", "demo.tracker", "demo.feed-trigger", "py-csv"];
const fixtures = await Promise.all(packIds.map(async id => parsePackManifest(JSON.parse(
  await readFile(new URL(`./fixtures/packs/${id}/pack.json`, import.meta.url), "utf8"),
))));

test("all five packs survive actual document validation and persistence with usable upstreams", t => {
  const dispose = fixtures.map(registerPackManifest);
  t.after(() => dispose.reverse().forEach(stop => stop()));
  for (const pack of fixtures) {
    const doc = emptyDocument();
    const target = newFlowNode(pack.contributes.nodes![0].flowType, 400, 0);
    const agent = { ...newNode("agent", 0, 0), draft: "run", task: "run" };
    doc.nodes = [agent, target];
    if (pack.id === "demo.feed-trigger") {
      doc.edges = [{ ...newEdge(target.id, agent.id, "continuation"), sourcePort: "out" }];
    } else {
      doc.edges = [newEdge(agent.id, target.id, "continuation")];
    }
    if (pack.id === "py-csv") {
      const file = { ...newNode("file", 0, 300), text: "数据.csv", selectedItems: ["数据.csv"] };
      doc.nodes.push(file);
      doc.edges.push({ ...newEdge(file.id, target.id, "reference"), targetPort: "csv_file" });
    }
    if (pack.id === "demo.collection-tools") {
      const note = { ...newNode("note", 0, 300), text: "text" };
      doc.nodes.push(note);
      doc.edges.push({ ...newEdge(note.id, target.id, "reference"), targetPort: "item_1" });
    }
    assert.deepEqual(checkDocument(doc, { mode: "edit" }), [], pack.id);
    const restored = documentSchema.parse(JSON.parse(JSON.stringify(doc)));
    assert.deepEqual(checkDocument(restored, { mode: "load" }), [], pack.id);
    assert.deepEqual(restored.nodes.find(node => node.id === target.id)!.resolvedPorts, target.resolvedPorts);
    if (pack.id === "demo.collection-tools") {
      assert.equal(target.resolvedPorts!.find(port => port.id === "out")!.dataType, "text");
      assert.ok(target.resolvedPorts!.some(port => port.id === "item_2"));
    }
  }
});

test("schemas preserve new portable fields and reject any as a runtime value type", () => {
  const doc = emptyDocument();
  const node = newFlowNode("acme.media/image_node", 0, 0), agent = newNode("agent", 300, 0);
  node.trigger = { enabled: false, intervalSec: 30, busy: "queue" };
  node.resolvedPorts = [{ id: "out", direction: "out", role: "reference", dataType: "acme.media/image", typeGroup: "$T",
    allowedTypes: ["acme.media/image"], label: { zh: "图像", en: "Image" } }];
  doc.nodes = [node, agent];
  doc.edges = [{ ...newEdge(node.id, agent.id, "reference"), slot: "context", slotOrder: 2, slotLabel: "Image", slotPin: "turn" }];
  const restored = documentSchema.parse(doc);
  assert.deepEqual(restored.nodes[0].trigger, node.trigger);
  assert.deepEqual(restored.nodes[0].resolvedPorts, node.resolvedPorts);
  assert.equal(restored.edges[0].slot, "context");
  assert.equal(restored.edges[0].slotPin, "turn");
  assert.equal(flowContentSchema.safeParse({ dataType: "acme.media/image", value: { width: 1 } }).success, true);
  assert.equal(flowContentSchema.safeParse({ dataType: "py-csv/dataset-handle", value: null }).success, true);
  assert.equal(flowContentSchema.safeParse({ dataType: "any", value: "x" }).success, false);
  assert.equal(flowContentSchema.safeParse({ dataType: "flowspace/fake", value: "x" }).success, false);
  assert.equal(flowContentSchema.safeParse({ dataType: "acme.media/image" }).success, false);
  assert.equal(documentSchema.safeParse({ ...doc, edges: [{ ...doc.edges[0], slot: "task" }] }).success, false);
});

test("removed ports diagnose after cold load while missing packs preserve resolved ports and wires", () => {
  const pack = structuredClone(fixtures[0]), doc = emptyDocument();
  let dispose = registerPackManifest(pack);
  const route = newFlowNode(pack.contributes.nodes![0].flowType, 0, 0), agent = newNode("agent", 400, 0);
  doc.nodes = [route, agent];
  doc.edges = [{ ...newEdge(route.id, agent.id, "continuation"), sourcePort: "else" }];
  assert.deepEqual(checkDocument(doc, { mode: "edit" }), []);
  const stored = JSON.stringify(doc), originalPorts = structuredClone(route.resolvedPorts);
  dispose();
  const missing = documentSchema.parse(JSON.parse(stored));
  const missingProblems = checkDocument(missing, { mode: "load" });
  assert.ok(missingProblems.some(problem => problem.nodeId === route.id && problem.code === "flow_missing_pack"));
  assert.ok(missingProblems.some(problem => problem.edgeId === doc.edges[0].id));
  assert.deepEqual(portsOf(missing.nodes[0]), originalPorts);
  assert.deepEqual(missing.edges, doc.edges);
  pack.contributes.nodes![0].ports = pack.contributes.nodes![0].ports.filter(port => port.kind !== "fixed" || port.id !== "else");
  dispose = registerPackManifest(pack);
  try {
    const changed = documentSchema.parse(JSON.parse(stored));
    assert.ok(checkDocument(changed, { mode: "load" }).some(problem => problem.edgeId === doc.edges[0].id));
    assert.equal(portsOf(changed.nodes[0]).some(port => port.id === "else"), false);
    assert.equal(changed.edges.length, 1);
  } finally { dispose(); }
});

test("invalid changed package config stays editable around unrelated nodes but rejects changed problems", t => {
  const pack = structuredClone(fixtures[0]);
  pack.contributes.nodes![0].configSchema = { type: "object", properties: { words: { type: "array", items: { type: "string" } },
    requiredFlag: { type: "boolean" } }, required: ["requiredFlag"], additionalProperties: false };
  t.after(registerPackManifest(pack));
  const doc = emptyDocument();
  const broken = newFlowNode(pack.contributes.nodes![0].flowType, 0, 0), note = newNode("note", 300, 0);
  broken.config = { words: ["urgent"] };
  broken.resolvedPorts = [{ id: "saved", role: "continuation", direction: "out", dataType: "text" }];
  doc.nodes = [broken, note];
  const before = structuredClone(broken);
  assert.ok(checkDocument(doc).some(problem => problem.code === "flow_invalid_config"));
  assert.deepEqual(doc.nodes[0], before);
  const unrelated = structuredClone(doc);
  unrelated.nodes[1].text = "edited";
  assert.doesNotThrow(() => checkDocument(unrelated, { mode: "edit", previous: doc }));
  const edited = structuredClone(doc); edited.nodes[0].config!.words = ["changed"];
  assert.throws(() => checkDocument(edited, { mode: "edit", previous: doc }), /配置无效/);
  const fixed = structuredClone(doc); fixed.nodes[0].config!.requiredFlag = true;
  assert.deepEqual(checkDocument(fixed, { mode: "edit", previous: doc }), []);
  const patch = applyDocumentPatch(doc, [{ op: "update_node", nodeId: note.id, patch: { text: "director edit" } }]);
  assert.equal(patch.validation.ok, true);
  assert.ok(patch.validation.warnings.some(problem => problem.code === "invalid_flow_config"));
  assert.equal(validateDocument(doc).ok, false, "an explicit validation report still exposes the broken package");
});

test("failed migrations preserve old config and built-in errors remain strict", t => {
  const builtin = descriptorOf("flowspace/condition")!;
  t.after(registerDescriptor({ ...builtin, flowType: "demo/migration", version: 2, configSchema: z.object({ current: z.string() }),
    defaultConfig: { current: "" }, migrate(old) { (old as { obsolete: string }).obsolete = "mutated"; throw new Error("bad migration"); }, ports: () => [] }));
  const doc = emptyDocument();
  const node = newFlowNode("demo/migration", 0, 0);
  node.configVersion = 1; node.config = { obsolete: "preserve" };
  doc.nodes = [node];
  assert.equal(checkGraph(doc)[0].code, "flow_migration_failed");
  assert.deepEqual(node.config, { obsolete: "preserve" });
  assert.equal(node.configVersion, 1);
  const invalidBuiltin = newFlowNode("flowspace/template", 0, 0);
  invalidBuiltin.config = { inputs: ["in"], template: "{{unknown}}" };
  assert.throws(() => checkGraph({ nodes: [invalidBuiltin], edges: [] }, { mode: "load" }), /配置无效/);
  assert.throws(() => checkGraph({ nodes: [node, node], edges: [] }, { mode: "load" }), /身份重复/);
});

test("legacy operation references to non-Agents load disconnected and new edits reject them", () => {
  const doc = emptyDocument(), operation = newFlowNode("flowspace/exec-terminal", 0, 0), target = newFlowNode("flowspace/split", 400, 0);
  doc.nodes = [operation, target]; doc.edges = [newEdge(operation.id, target.id, "reference")];
  assert.equal(checkDocument(doc)[0].code, "flow_tool_agent_only");
  assert.equal(doc.edges.length, 1);
  assert.throws(() => checkDocument(structuredClone(doc), { mode: "edit" }), /Agent/);
  assert.doesNotThrow(() => checkDocument(structuredClone(doc), { mode: "edit", previous: doc }));
});

test("initial Host loading retains missing-pack canvas, templates and snapshots", async () => {
  const doc = emptyDocument(), missing = newFlowNode("acme.media/missing", 0, 0);
  missing.config = { preserved: true }; doc.nodes = [missing];
  const template = { id: "tpl", title: "Stored template", description: "", revision: 1, w: 400, h: 300,
    nodes: [structuredClone(missing)], edges: [], ports: [] };
  const snapshot = { id: "snap", title: "Stored snapshot", createdAt: 1,
    nodes: [structuredClone(missing)], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
  const tables = new Map<string, Map<string, unknown>>([
    ["documents", new Map([["main", doc]])], ["templates", new Map([["tpl", template]])], ["snapshots", new Map([["snap", snapshot]])],
  ]);
  const domain = { table(name: string) {
    const values = tables.get(name) ?? new Map(); tables.set(name, values);
    return { get: (id: string) => values.get(id), entries: () => values.entries(), put: async (id: string, value: unknown) => { values.set(id, value); } };
  } };
  const state = createHostState();
  await loadInitialHostState(domain as never, { trackWorktree() {} } as never, state);
  assert.deepEqual(state.doc.nodes[0].config, missing.config);
  assert.equal(state.doc.templates?.[0].nodes[0].flowType, missing.flowType);
  assert.equal(state.doc.snapshots?.[0].nodes[0].flowType, missing.flowType);
});

test("DocumentService saves unrelated edits around a missing pack and strictly rejects importing it", async t => {
  const state = createHostState();
  const missing = newFlowNode("acme.media/missing", 0, 0), note = newNode("note", 300, 0);
  missing.config = { preserve: true }; state.doc.nodes = [missing, note];
  const tables = new Map<string, Map<string, unknown>>();
  const domain = { table(name: string) {
    const values = tables.get(name) ?? new Map(); tables.set(name, values);
    return { get: (id: string) => values.get(id), entries: () => values.entries(), keys: () => values.keys(),
      put: async (id: string, value: unknown) => { values.set(id, value); }, delete: async (id: string) => { values.delete(id); } };
  } };
  const service = new DocumentService({ state, domain,
    ctx: {}, arena: {}, runtime: {}, teams: { isLead: () => false },
    teamAssets: { prepareImport: async () => ({ missing: [], roleIds: new Map(), teamIds: new Map(), additions: {} }) },
    workspaceFs: { trackWorktree() {} }, publish() {},
    getScheduler: () => ({ transact: async <T>(work: () => Promise<T>) => work() }),
    getContainers: () => ({ changes: () => [] }), getDataFileWatch: () => ({ sync: async () => {} }),
    getReferences: () => ({ invalidateFileFingerprints() {}, pruneToolRestrictions() {}, syncLiveReferenceVersions() {} }),
  } as never);
  t.after(() => service.dispose());
  const edited = structuredClone(state.doc); edited.nodes[1].text = "save succeeds";
  const saved = await service.saveDocument(edited);
  assert.equal(saved.nodes[1].text, "save succeeds");
  assert.deepEqual(saved.nodes[0].config, missing.config);
  assert.ok(tables.get("documents")?.has("main"));
  const invalidEdit = structuredClone(saved); invalidEdit.nodes[0].config!.preserve = false;
  await assert.rejects(service.saveDocument(invalidEdit), /节点包/);
  await assert.rejects(service.importWorkflow({ document: saved }), /节点包/);
  assert.deepEqual(state.doc.nodes[0].config, missing.config);
});

function schedulerFor(doc: FlowspaceDocument) {
  const sent: RunStep[] = [];
  const runtime: RuntimeAdapter = {
    ensure: async node => `session-${node.id}`, send: async step => { sent.push(step); }, cancel: async () => {},
    capture: async node => snapshotWithContent(node, { dataType: "text", value: node.text }),
    reference: async node => snapshotWithContent(node, { dataType: "text", value: node.text }),
  };
  const scheduler = new Scheduler(runtime, { document: () => doc, changed: async () => {}, validateRun: assertGraphRunnable,
    bound: async (id, sessionId) => { doc.nodes.find(node => node.id === id)!.sessionId = sessionId; }, submitted: async () => {} });
  return { scheduler, sent };
}

test("run guards reject broken participants and incident wires before creating a run", async t => {
  const doc = emptyDocument(), broken = newFlowNode("acme.media/missing", 300, 0);
  const agent = { ...newNode("agent", 0, 0), task: "Run", draft: "Run" }, other = { ...newNode("agent", 600, 0), task: "Other", draft: "Other" };
  doc.nodes = [agent, broken, other];
  doc.edges = [newEdge(broken.id, agent.id, "reference")];
  const { scheduler, sent } = schedulerFor(doc); t.after(() => scheduler.dispose());
  await assert.rejects(scheduler.start({ kind: "single", nodeIds: [broken.id] }), /修复/);
  await assert.rejects(scheduler.start({ kind: "single", nodeIds: [agent.id] }), /修复/);
  await assert.rejects(scheduler.start({ kind: "global", nodeIds: [] }), /修复/);
  assert.equal(scheduler.runs.length, 0); assert.equal(sent.length, 0);
  await scheduler.start({ kind: "single", nodeIds: [other.id] });
  assert.equal(sent.length, 1);
});

test("trigger starts reject broken downstream nodes without losing the original graph", async t => {
  const doc = emptyDocument(), trigger = newFlowNode("flowspace/trigger", 0, 0), broken = newFlowNode("acme.media/missing", 300, 0);
  doc.nodes = [trigger, broken]; doc.edges = [newEdge(trigger.id, broken.id, "continuation")];
  const { scheduler } = schedulerFor(doc); t.after(() => scheduler.dispose());
  await assert.rejects(scheduler.startTriggered(trigger.id, snapshotWithContent(trigger, { dataType: "text", value: "event" })), /修复/);
  assert.equal(scheduler.runs.length, 0);
  assert.equal(doc.edges.length, 1);
});
