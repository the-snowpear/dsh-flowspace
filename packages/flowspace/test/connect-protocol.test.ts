import { validateDocument } from "../src/core/documentPatch.ts";
import test, { type TestContext } from "node:test";
import { listDescriptors, portsOf, registerDescriptor } from "../src/core/nodes/registry.ts";
import assert from "node:assert/strict";
import { newFlowNode, emptyDocument, newNode, newEdge } from "../src/core/document.ts";
import { evalPortTemplates, installDeclarations, registerPackManifest, reconcileResolvedPorts } from "../src/core/nodes/catalog.ts";
import { type PortTemplate, type PackManifest, type ManifestNodeDecl } from "../src/sdk/index.ts";
import { connectionPort, canConnect, connectionOutput, canStreamTo } from "../src/core/connect.ts";
import { hasStatusPort, nodeCapabilities } from "../src/core/nodes/policy.ts";
import { z } from "zod";
import { checkDocument, checkGraph, documentSchema, legacyWorkflowTemplateSchema } from "../src/host/storage.ts";
import { BUILTIN_NODE_SPECS } from "../src/core/builtinSpecs.ts";
import { captureTemplate, instantiateTemplate, synchronizeTemplate } from "../src/client/templates.ts";
import { type NodeExecutor, type ExecResult } from "../src/core/nodes/types.ts";
import { type FlowspaceRun, type RunStep, type FlowEdge } from "../src/types.ts";
import { type RuntimeAdapter, type SchedulerStore, Scheduler } from "../src/core/scheduler.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { unpackNodeInputs, type PackValueBoundary } from "../src/host/packs/values.ts";
import { captureComposite, compositeCandidates, compositeDeclaration } from "../src/core/composites.ts";
import { expandComposites } from "../src/host/expandComposites.ts";
import { connectCanvasNodes, canCreateWire, checkDraggedWire, addWire } from "../src/client/canvas/canvasGraphOps.ts";

function pack(): PackManifest {
  return { protocol: 1, id: "migration-spec", version: "1.0.0", runtime: "sandbox", title: "Spec", permissions: {}, contributes: { nodes: [{
    flowType: "migration-spec/dynamic", version: 1, family: "data", icon: "data", title: { zh: "动态", en: "Dynamic" }, faces: ["run"], capabilities: {},
    configSchema: { type: "object", properties: { names: { type: "array", items: { type: "string" }, default: ["first"] } } },
    ports: [
      { kind: "fixed", id: "in", role: "continuation", direction: "in", dataType: "text" },
      { kind: "each", field: "names", role: "continuation", direction: "out", dataType: "text" },
    ],
  }] } };
}

test("all 27 original built-ins plus loadout have template-backed ports and defined empty-config behavior", () => {
  const builtins = listDescriptors().filter((descriptor) => descriptor.flowType.startsWith("flowspace/") && descriptor.flowType !== "flowspace/script");
  assert.equal(builtins.length, 28);
  for (const descriptor of builtins) {
    assert.ok(descriptor.portTemplates?.length, descriptor.flowType);
    const parsed = descriptor.configSchema.safeParse({});
    const defaults = parsed.success ? parsed.data : descriptor.defaultConfig;
    assert.deepEqual(portsOf({ ...newFlowNode(descriptor.flowType, 0, 0), config: {} }), descriptor.ports(defaults), descriptor.flowType);
    assert.deepEqual(descriptor.ports(defaults), evalPortTemplates(descriptor.portTemplates!, defaults), descriptor.flowType);
  }
  const merge = newFlowNode("flowspace/merge-sort", 0, 0);
  merge.config = {};
  assert.equal(portsOf(merge).find((port) => port.id === "out")?.dataType, "list");
});

test("adjacent each declarations keep item-wise socket order when one role is hidden", () => {
  const templates: PortTemplate[] = [
    { kind: "each", field: "inputs", idPrefix: "", role: "continuation", direction: "in", dataType: "text" },
    { kind: "each", field: "inputs", idPrefix: "", role: "reference", direction: "in", dataType: "text", when: { field: "references", eq: true } },
  ];
  assert.deepEqual(evalPortTemplates(templates, { inputs: ["a", "b"], references: true }).map((port) => [port.role, port.id, port.label]),
    [["continuation", "a", "a"], ["reference", "a", "a"], ["continuation", "b", "b"], ["reference", "b", "b"]]);
  assert.deepEqual(evalPortTemplates(templates, { inputs: ["a", "b"], references: false }).map((port) => [port.role, port.id]),
    [["continuation", "a"], ["continuation", "b"]]);
});

test("invalid custom configurations keep saved ports while current fixed ports remain renderable", t => {
  const manifest = pack();
  let dispose = registerPackManifest(manifest);
  t.after(dispose);
  const node = newFlowNode("migration-spec/dynamic", 0, 0);
  const doc = { ...emptyDocument(), nodes: [node] };
  reconcileResolvedPorts(doc);
  const saved = structuredClone(node.resolvedPorts);
  node.config = { names: "old config format" };
  const before = structuredClone(doc);
  assert.doesNotThrow(() => reconcileResolvedPorts(doc));
  assert.deepEqual(doc, before);
  assert.deepEqual(portsOf(node).map((port) => port.id), ["in", "names:first"]);
  dispose();
  manifest.contributes.nodes![0].ports[0] = { kind: "fixed", id: "launch", role: "continuation", direction: "in", dataType: "signal" };
  dispose = registerPackManifest(manifest);
  t.after(dispose);
  assert.deepEqual(portsOf(node).map((port) => port.id), ["launch", "names:first"]);
  assert.deepEqual(node.resolvedPorts, saved);
  dispose();
  assert.deepEqual(portsOf(node), saved);
});

const renamedReferenceInputs = new Set([
  "flowspace/fanout", "flowspace/assign", "flowspace/exec-git", "flowspace/exec-terminal",
  "flowspace/human-form", "flowspace/human-score", "flowspace/human-review",
  "flowspace/split", "flowspace/join", "flowspace/extract", "flowspace/map", "flowspace/filter",
  "flowspace/sort", "flowspace/dedupe", "flowspace/constant", "flowspace/accumulate", "flowspace/parse",
]);

const addedJudgeReferenceInputs = new Set([
  "flowspace/condition", "flowspace/code", "flowspace/ai-judge", "flowspace/human-choice", "flowspace/random",
]);

test("display input and Judge reference additions have explicit compatibility boundaries", () => {
  const note = newNode("note", 0, 0), display = newNode("display", 300, 0);
  assert.deepEqual(connectionPort(display, "reference", "in"), { id: "in", direction: "in", role: "reference", dataType: "text" });
  assert.deepEqual(canConnect({ source: note, target: display, kind: "reference" }), { ok: true });
  assert.equal(connectionPort(display, "reference", "in", "ref"), undefined);
  assert.equal(connectionPort(display, "continuation", "in"), undefined);
  for (const flowType of addedJudgeReferenceInputs) {
    const judge = newFlowNode(flowType, 0, 0);
    assert.equal(canConnect({ source: note, target: judge, kind: "reference", targetPort: "ref" }).ok, true, flowType);
    assert.equal(connectionPort(judge, "reference", "in", "in"), undefined, flowType);
    assert.equal(connectionPort(judge, "continuation", "in", "in")?.role, "continuation", flowType);
  }
});

test("fixed reference aliases are isolated and Agent error output stays text", () => {
  for (const flowType of renamedReferenceInputs) {
    const node = newFlowNode(flowType, 0, 0);
    assert.equal(connectionPort(node, "reference", "in")?.id, "ref", flowType);
    assert.equal(connectionPort(node, "reference", "in", "in"), undefined, flowType);
    assert.equal(connectionPort(node, "continuation", "in")?.id, "in", flowType);
  }
  const agent = newNode("agent", 0, 0);
  assert.deepEqual(connectionPort(agent, "continuation", "out", "error"), {
    id: "error", role: "continuation", direction: "out", dataType: "text", fixed: "error", labelKey: "flow_error",
  });
  const listTarget = newFlowNode("flowspace/fanout", 0, 0);
  assert.equal(connectionOutput(agent, listTarget, { kind: "continuation", sourcePort: "out" })?.dataType, "list");
  assert.equal(connectionOutput(agent, listTarget, { kind: "continuation", sourcePort: "error" })?.dataType, "text");
});

test("only note, board and file gain status-event source capability", () => {
  for (const kind of ["note", "board", "file"] as const) {
    const source = newNode(kind, 0, 0);
    assert.equal(hasStatusPort(source), true);
    assert.deepEqual(connectionPort(source, "event", "out"), { id: "out", role: "event", direction: "out", dataType: "signal" });
  }
  for (const kind of ["display", "changes", "role", "group"] as const) assert.equal(hasStatusPort(newNode(kind, 0, 0)), false);
  const assign = newFlowNode("flowspace/assign", 0, 0);
  assert.equal(nodeCapabilities(assign).acceptsEvents, true);
  assert.equal(nodeCapabilities(assign).sideEffects, true);
  assert.equal(hasStatusPort(assign), false);
});

test("legacy continuation, reference, staffing, fork and board-card rules", () => {
  const a = newNode("agent", 0, 0), b = newNode("agent", 0, 0);
  const board = newNode("board", 0, 0), role = newNode("role", 0, 0);
  for (const [source, target, kind, ok] of [
    [a, b, "continuation", true], [a, b, "reference", true], [board, b, "reference", true],
    [board, b, "continuation", false], [role, b, "reference", false], [b, role, "continuation", false],
    [a, board, "reference", false], [undefined, b, "reference", false],
  ] as const) assert.equal(canConnect({ source, target, kind }).ok, ok);
  const doc = { ...emptyDocument(), nodes: [a, b] };
  connectCanvasNodes(doc, [a.id], [a.id, b.id], "continuation");
  assert.deepEqual(doc.edges.map(edge => [edge.source, edge.target]), [[a.id, b.id]]);
  const sourceItemKey = board.columns![0].cards[0].id;
  assert.ok(canConnect({ source: board, target: b, kind: "reference", sourceItemKey }).ok);
  assert.equal(canConnect({ source: board, target: b, kind: "reference", sourceItemKey: "missing" }).ok, false);
  assert.equal(canConnect({ source: a, target: b, kind: "reference", sourceItemKey }).ok, false);
  const forkTarget = { ...b, sessionOrigin: { fork: a.id } };
  const forkDoc = { ...emptyDocument(), nodes: [a, forkTarget], edges: [newEdge(a.id, forkTarget.id, "continuation")] };
  assert.doesNotThrow(() => checkDocument(forkDoc));
  const boundDoc = { ...emptyDocument(), nodes: [a, { ...forkTarget, sessionId: "bound" }], edges: [] };
  assert.doesNotThrow(() => checkDocument(boundDoc, { mode: "edit", previous: boundDoc }));
  const mutatedBound = { ...emptyDocument(), nodes: [a, { ...b, sessionId: "bound", sessionOrigin: undefined }], edges: [] };
  assert.throws(() => checkDocument(mutatedBound, { mode: "edit", previous: boundDoc }), /会话已创建/);
  assert.throws(() => checkDocument({ ...emptyDocument(), nodes: [{ ...a, sessionOrigin: { fork: a.id } }], edges: [] }));
  assert.throws(() => checkDocument({ ...emptyDocument(), nodes: [board, { ...b, sessionOrigin: { fork: board.id } }], edges: [] }));
});

test("registry port identity, direction, role and data type apply in both directions", (t) => {
  t.after(registerDescriptor({
    flowType: "test/typed", version: 1, family: "data", titleKey: "flow_node", descKey: "flow_node",
    icon: "braces", configSchema: z.object({}), defaultConfig: {}, capabilities: { acceptsStream: true },
    size: { compact: [256, 96], full: [312, 200] }, experimental: true, quickCreate: { canvas: true },
    ports: () => [
      { id: "in", role: "continuation", direction: "in", dataType: "list" },
      { id: "yes", role: "continuation", direction: "out", dataType: "list" },
      { id: "ref", role: "reference", direction: "out", dataType: "record" },
    ],
  }));
  const a = newFlowNode("test/typed", 0, 0), b = newFlowNode("test/typed", 10, 10);
  const agent = newNode("agent", 20, 20);
  assert.equal(connectionOutput(agent, b, { kind: "continuation" })?.dataType, "list");
  assert.equal(canStreamTo(b), true);
  assert.equal(canStreamTo(a, "yes"), false);
  assert.equal(canStreamTo(agent), false);
  assert.ok(canConnect({ source: a, sourcePort: "yes", target: b, kind: "continuation" }).ok);
  assert.ok(canConnect({ source: a, sourcePort: "yes", target: agent, kind: "continuation" }).ok);
  assert.ok(canConnect({ source: agent, target: b, kind: "continuation" }).ok);
  assert.equal(canConnect({ source: newFlowNode("flowspace/condition", 0, 0), sourcePort: "pass", target: b, kind: "continuation" }).ok, false);
  for (const sourcePort of ["in", "ref", "deleted", "out"])
    assert.equal(canConnect({ source: a, sourcePort, target: agent, kind: "continuation" }).ok, false);
  assert.deepEqual(canConnect({ source: a, sourcePort: "ref", target: agent, kind: "reference" }),
    { ok: true, convert: "text" });
  assert.equal(canConnect({ source: newFlowNode("vendor/missing", 0, 0), target: agent, kind: "continuation" }).ok, false);

  const doc = emptyDocument();
  doc.nodes = [agent, a, b];
  doc.edges = [{ ...newEdge(agent.id, a.id, "continuation"), emitMode: "stream" }];
  assert.doesNotThrow(() => checkDocument(doc));
  doc.edges = [{ ...newEdge(a.id, b.id, "continuation"), sourcePort: "yes", emitMode: "stream" }];
  assert.throws(() => checkDocument(doc, { mode: "edit" }));
  const savedEdge = structuredClone(doc.edges[0]);
  assert.deepEqual(checkDocument(doc, { mode: "load" }).map(({ edgeId, code }) => ({ edgeId, code })),
    [{ edgeId: savedEdge.id, code: "flow_invalid_emit_mode" }]);
  assert.deepEqual(doc.edges[0], savedEdge);
  assert.doesNotThrow(() => checkDocument(structuredClone(doc), { mode: "edit", previous: doc }));
  doc.edges = [{ ...newEdge(agent.id, agent.id, "continuation"), emitMode: "end" }];
  assert.throws(() => checkDocument(doc));
});

test("synchronizeTemplate preserves flow config, budget, breakpoint, and board settings on unbound slots", () => {
  const doc = emptyDocument();
  const group = newNode("group", 0, 0, "Flow Group");
  const agent = newNode("agent", 40, 80, "Worker");
  agent.parentId = group.id;
  agent.instruction = "Initial task";
  agent.draft = "Initial task";
  const flow = newFlowNode("flowspace/condition", 400, 80);
  flow.parentId = group.id;
  doc.nodes.push(group, agent, flow);
  doc.edges.push(newEdge(agent.id, flow.id, "continuation"));

  const v1 = captureTemplate(doc, group.id, "Tpl", "desc");
  const targetDoc = emptyDocument();
  const instance = instantiateTemplate(targetDoc, v1, 100, 100, "Instance");

  // Update v2 with newer persisted fields
  const v2 = structuredClone(v1);
  v2.revision = 2;
  const tplAgent = v2.nodes.find((n) => n.kind === "agent")!;
  tplAgent.breakpoint = true;
  tplAgent.budget = { tokens: 5000, rounds: 3 };
  tplAgent.canvasToolsOnly = true;
  tplAgent.teamConfig = { persona: "Lead", norms: "Strict" };
  const tplFlow = v2.nodes.find((n) => n.kind === "flow")!;
  tplFlow.config = { ...tplFlow.config, branches: [{ id: "yes", label: "Yes", rules: [{ field: "text", op: "contains", value: "PASS" }] }] };

  synchronizeTemplate(targetDoc, instance.id, v2, false);

  const syncedAgent = targetDoc.nodes.find((n) => n.kind === "agent" && n.parentId === instance.id)!;
  const syncedFlow = targetDoc.nodes.find((n) => n.kind === "flow" && n.parentId === instance.id)!;
  assert.equal(syncedAgent.breakpoint, true);
  assert.deepEqual(syncedAgent.budget, { tokens: 5000, rounds: 3 });
  assert.equal(syncedAgent.canvasToolsOnly, true);
  assert.deepEqual(syncedAgent.teamConfig, { persona: "Lead", norms: "Strict" });
  assert.deepEqual(syncedFlow.config, tplFlow.config);
});

function install(t: TestContext) {
  const base = { version: 1, family: "data" as const, icon: "data", title: "Source", configSchema: { type: "object" as const }, capabilities: {} };
  const outputs: ManifestNodeDecl["ports"] = ["left", "right", "out", "error"].map((id) => ({
    kind: "fixed", id, role: "continuation", direction: "out", dataType: "text",
  }));
  const manifest: PackManifest = { protocol: 1, id: "multi-spec", version: "1.0.0", runtime: "sandbox", title: "Spec", permissions: {}, contributes: { nodes: [
    { ...base, flowType: "multi-spec/source", faces: ["run"], ports: outputs },
    { ...base, flowType: "multi-spec/join", faces: ["run"], ports: [
      { kind: "fixed", id: "in", role: "continuation", direction: "in", dataType: "text" }, ...outputs,
    ] },
    { ...base, flowType: "multi-spec/trigger", faces: ["manual"], capabilities: { resourceOnly: true, emitsTriggerTokens: true }, ports: outputs },
  ] } };
  t.after(registerPackManifest(manifest));
}

function fixture(execute: NodeExecutor, runs: FlowspaceRun[] = []) {
  const doc = emptyDocument();
  const source = newFlowNode("multi-spec/source", 0, 0);
  const left = { ...newNode("agent", 400, 0), instruction: "left" };
  const right = { ...newNode("agent", 400, 300), instruction: "right" };
  doc.nodes = [source, left, right];
  const sent: RunStep[] = [];
  const executions: RunStep[] = [];
  const runtime: RuntimeAdapter = {
    execute: async (node, step, signal, options) => { executions.push(structuredClone(step)); return execute(node, step, signal, options); },
    ensure: async (node) => node.sessionId ?? "session-" + node.id,
    send: async (step) => { sent.push(structuredClone(step)); }, cancel: async () => {},
    capture: async (node, _mode, _seq, output = "") => snapshotWithContent(node, { dataType: "text", value: output }),
    reference: async (node) => snapshotWithContent(node, { dataType: "text", value: node.text }),
  };
  const store: SchedulerStore = { document: () => doc, changed: async () => {},
    bound: async (id, sessionId) => { doc.nodes.find((node) => node.id === id)!.sessionId = sessionId; }, submitted: async () => {},
  };
  const scheduler = new Scheduler(runtime, store, runs);
  const edge = (from: number, to: number, options: Partial<FlowEdge> = {}) => {
    const edge = { ...newEdge(doc.nodes[from].id, doc.nodes[to].id, "continuation"), ...options };
    doc.edges.push(edge);
    return edge;
  };
  return { doc, source, left, right, runtime, store, scheduler, executions, sent, edge };
}

async function settled(scheduler: Scheduler) {
  for (let i = 0; i < 3; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await scheduler.transact(async () => {});
  }
}

const output = (node: Parameters<NodeExecutor>[0], value: string) => snapshotWithContent(node, { dataType: "text", value });

const both = (node: Parameters<NodeExecutor>[0]): ExecResult => ({ output: "both", source: output(node, "summary"),
  portOutputs: { left: output(node, "L"), right: output(node, "R") } });

test("confirmation recovery preserves port-specific outputs without executing the producer again", async (t) => {
  install(t);
  const f = fixture(async (node) => both(node));
  f.edge(0, 1, { sourcePort: "left", trigger: "confirm" });
  f.edge(0, 2, { sourcePort: "right", trigger: "confirm" });
  await f.scheduler.start({ kind: "single", nodeIds: [f.source.id] });
  await settled(f.scheduler);
  const persisted = JSON.parse(JSON.stringify(f.scheduler.runs)) as FlowspaceRun[];
  const recovered = new Scheduler({ ...f.runtime, execute: async () => { throw new Error("producer must not replay"); } }, f.store, persisted);
  await recovered.recover();
  await recovered.command(persisted[0].id, "resume");
  for (const token of persisted[0].tokens) await recovered.release(persisted[0].id, token.id, true);
  assert.deepEqual(f.sent.map((step) => step.sources[0].text), ["L", "R"]);
  assert.deepEqual(persisted[0].steps[0].routes, ["left", "right"]);
  assert.equal(f.executions.length, 1);
});

const boundary: PackValueBoundary = { hydrate: async (source) => source, freeze: async (source) => structuredClone(source) };

test("the scheduler reads two outlets from one provider into the receiving pack's named inputs", async t => {
  const base = { version: 1, family: "data" as const, icon: "data", title: "References", configSchema: { type: "object" as const } };
  const ports = (ids: string[], direction: "in" | "out"): ManifestNodeDecl["ports"] => ids.map(id => ({
    kind: "fixed", direction, id, role: "reference", dataType: "text",
  }));
  t.after(registerPackManifest({ protocol: 1, id: "ref-pair", version: "1.0.0", title: "Named inputs", runtime: "sandbox", permissions: {}, contributes: { nodes: [
    { ...base, flowType: "ref-pair/provider", faces: ["read"], capabilities: { resourceOnly: true }, ports: ports(["temp", "advice"], "out") },
    { ...base, flowType: "ref-pair/consumer", faces: ["run"], capabilities: {}, ports: ports(["summary", "observation"], "in") },
  ] } }));
  const received: unknown[] = [];
  const f = fixture(async (node, step) => {
    received.push(await unpackNodeInputs(node, step, boundary)); return { output: "done", source: output(node, "done") };
  });
  t.after(() => f.scheduler.dispose());
  f.runtime.reference = async (node, edge) => output(node, edge?.sourcePort === "advice" ? "Light jacket" : "21 °C");
  const provider = newFlowNode("ref-pair/provider", 0, 0), consumer = newFlowNode("ref-pair/consumer", 400, 0);
  f.doc.nodes = [provider, consumer]; f.doc.edges = [["advice", "summary"], ["temp", "observation"]].map(([sourcePort, targetPort]) => ({
    ...newEdge(provider.id, consumer.id, "reference"), sourcePort, targetPort,
  }));
  checkDocument(f.doc); await f.scheduler.start({ kind: "single", nodeIds: [consumer.id] }); await settled(f.scheduler);
  assert.deepEqual(received, [{ summary: "Light jacket", observation: "21 °C" }]);

  const wrappers = [provider, consumer].map(node => {
    const { ports } = compositeCandidates(f.doc, [node.id]);
    const definition = captureComposite(f.doc, { id: `bundle-${node.id}`, expectedVersion: 0, title: node.title, description: "", nodeIds: [node.id], params: [],
      ports: ports.map(port => ({ ...port, name: `public-${port.portId}` })),
    });
    const declaration = compositeDeclaration(definition, true), type = declaration.flowType;
    t.after(installDeclarations([declaration], []));
    return { type, definition, instance: newFlowNode(type, node.x, node.y) };
  });
  const [from, to] = wrappers.map(w => w.instance);
  const run = structuredClone(f.scheduler.runs[0]);
  run.graph.nodes = [from, to]; run.roots = run.participants = [to.id];
  run.graph.edges = f.doc.edges.map(e => ({ ...e, source: from.id, target: to.id, sourcePort: `public-${e.sourcePort}`, targetPort: `public-${e.targetPort}` }));
  await expandComposites(run, [to.id], new Map(wrappers.map(w => [w.type, w.definition])));
  assert.deepEqual(run.graph.edges.map(e => [e.sourcePort, e.targetPort]), [["advice", "summary"], ["temp", "observation"]]);
});

test("record input accepts one live exclusive branch and rejects two simultaneous records at the Host boundary", async (t) => {
  install(t);
  const dispose = registerPackManifest({ protocol: 1, id: "record-spec", version: "1.0.0", title: "Record", runtime: "sandbox", permissions: {}, contributes: { nodes: [{
    flowType: "record-spec/join", version: 1, title: "Record Join", family: "data", icon: "data", faces: ["run"], capabilities: {}, configSchema: { type: "object" },
    ports: [{ kind: "fixed", id: "in", role: "continuation", direction: "in", dataType: "record" },
      { kind: "fixed", id: "out", role: "continuation", direction: "out", dataType: "record" },
      { kind: "fixed", id: "error", role: "continuation", direction: "out", dataType: "text" }],
  }] } });
  t.after(dispose);
  for (const routes of [["right"], ["left", "right"]]) {
    let received: unknown;
    const f = fixture(async (node, step) => {
      if (node.flowType === "multi-spec/source") return { output: "records", source: output(node, ""), routes,
        portOutputs: { left: snapshotWithContent(node, { dataType: "record", value: { branch: "left" } }),
          right: snapshotWithContent(node, { dataType: "record", value: { branch: "right" } }) } };
      received = await unpackNodeInputs(node, step, boundary);
      return { output: "done", source: output(node, ""), routes: [] };
    });
    f.doc.nodes[1] = newFlowNode("record-spec/join", 400, 0);
    f.doc.nodes.splice(2, 1);
    f.edge(0, 1, { sourcePort: "left" });
    f.edge(0, 1, { sourcePort: "right" });
    await f.scheduler.start({ kind: "single", nodeIds: [f.source.id] });
    await settled(f.scheduler);
    if (routes.length === 1) {
      assert.deepEqual(received, { in: { branch: "right" } });
      assert.equal(f.scheduler.runs[0].state, "completed");
    } else {
      assert.equal(received, undefined);
      assert.match(f.scheduler.runs[0].steps.find((step) => step.nodeId === f.doc.nodes[1].id)?.error ?? "", /同时收到多份数据/);
      assert.equal(f.scheduler.runs[0].state, "error");
    }
  }
});

test("tool references only offer Agent targets while legacy connections still load", (t) => {
  for (const flowType of ["flowspace/exec-terminal", "flowspace/exec-git"]) {
    const source = newFlowNode(flowType, 0, 0);
    const target = newFlowNode("flowspace/split", 400, 0);
    const agent = newNode("agent", 400, 400);
    const link = { source, target, kind: "reference" as const, sourcePort: "out", targetPort: "in" };
    assert.deepEqual(canConnect(link), { ok: false, reason: "flow_tool_agent_only" });
    const legacy = { nodes: [source, target], edges: [newEdge(source.id, target.id, "reference")] };
    const loaded = checkGraph(legacy, { mode: "load" });
    assert.equal(legacy.edges.length, 1, "legacy wires stay present for repair");
    assert.ok(loaded.some((diagnostic) => diagnostic.edgeId === legacy.edges[0].id && diagnostic.code === "flow_tool_agent_only"));
    assert.equal(canCreateWire(link).ok, false);
    assert.equal(checkDraggedWire(source, target, "reference", { sourcePort: "out" }, "in", []).ok, false);
    assert.equal(checkDraggedWire(target, source, "reference", { direction: "in", targetPort: "in" }, "out", []).ok, false);
    assert.equal(checkDraggedWire(source, agent, "reference", { sourcePort: "out" }, "in", []).ok, true);
    assert.equal(canCreateWire({ ...link, kind: "continuation" }).ok, true);
    const doc = { ...emptyDocument(), nodes: [source, target, agent] };
    addWire(doc, source, target, "reference");
    addWire(doc, source, agent, "reference");
    assert.deepEqual(doc.edges.map((edge) => edge.target), [agent.id]);
  }
});

test("same-direction continuation and event wires reject on edit, allow reverse, and tolerate on load", () => {
  const a = newNode("agent", 0, 0, "A");
  const b = newNode("agent", 400, 0, "B");
  const cont = newEdge(a.id, b.id, "continuation");
  const evForward = newEdge(a.id, b.id, "event");
  const evReverse = newEdge(b.id, a.id, "event");

  assert.deepEqual(canConnect({ source: a, target: b, kind: "event", edges: [cont] }), {
    ok: false,
    reason: "flow_continuation_event_conflict",
  });
  assert.deepEqual(canConnect({ source: a, target: b, kind: "continuation", edges: [evForward] }), {
    ok: false,
    reason: "flow_continuation_event_conflict",
  });
  assert.equal(canConnect({ source: b, target: a, kind: "event", edges: [cont] }).ok, true);

  const legacy = { nodes: [a, b], edges: [cont, evForward] };
  const loadDiags = checkGraph(legacy, { mode: "load" });
  assert.equal(legacy.edges.length, 2, "load tolerates both conflicting edges without deleting either");
  assert.ok(loadDiags.some((d) => d.code === "flow_continuation_event_conflict"));

  assert.throws(() => checkGraph(structuredClone(legacy), { mode: "edit" }));
  assert.doesNotThrow(() => checkGraph({ nodes: [a, b], edges: [cont, evReverse] }, { mode: "edit" }));
  // Unrelated edits on a document that already contained a legacy conflict stay allowed.
  const unrelatedEdit = structuredClone(legacy);
  unrelatedEdit.nodes.push(newNode("note", 0, 300, "Note"));
  const editDiags = checkGraph(unrelatedEdit, { mode: "edit", previous: legacy });
  assert.ok(editDiags.some((d) => d.code === "flow_continuation_event_conflict"));
});

test("strict edit schema rejects cross-kind edge fields while legacy load schema strips and migrates them", () => {
  const a = newNode("agent", 0, 0, "A");
  const b = newNode("agent", 400, 0, "B");
  const docWithBadRef = {
    ...emptyDocument(),
    nodes: [a, b],
    edges: [{ ...newEdge(a.id, b.id, "reference"), trigger: "auto" }],
  };
  assert.throws(() => documentSchema.parse(docWithBadRef));

  const docWithBadContSlot = {
    ...emptyDocument(),
    nodes: [a, b],
    edges: [{ ...newEdge(a.id, b.id, "continuation"), slot: "context" }],
  };
  assert.throws(() => documentSchema.parse(docWithBadContSlot));

  const docWithLegacyOff = {
    ...emptyDocument(),
    nodes: [a, b],
    edges: [{ ...newEdge(a.id, b.id, "continuation"), trigger: "off" }],
  };
  assert.throws(() => documentSchema.parse(docWithLegacyOff));

  const docWithEdgeMaxRounds = {
    ...emptyDocument(),
    nodes: [a, b],
    edges: [{ ...newEdge(a.id, b.id, "continuation"), maxRounds: 3 }],
  };
  assert.throws(() => documentSchema.parse(docWithEdgeMaxRounds));

  const parsedLegacy = legacyWorkflowTemplateSchema.parse({
    id: "tpl-legacy",
    title: "Legacy",
    description: "",
    revision: 1,
    w: 800,
    h: 400,
    ports: [],
    nodes: [a, b],
    edges: [
      { ...newEdge(a.id, b.id, "continuation"), trigger: "off", maxRounds: 4 },
      { ...newEdge(a.id, b.id, "reference"), trigger: "confirm", mode: "session" },
    ],
  });
  assert.equal(parsedLegacy.edges[0].kind, "reference");
  assert.equal("trigger" in parsedLegacy.edges[0], false);
  assert.equal("maxRounds" in parsedLegacy.edges[0], false);
  assert.equal("trigger" in parsedLegacy.edges[1], false);
  assert.equal("mode" in parsedLegacy.edges[1], false);
});

test("declarative BUILTIN_NODE_SPECS drives ports and capabilities for every non-flow node kind", () => {
  const expectedKinds = ["agent", "note", "board", "file", "display", "git", "changes", "terminal", "group", "detail", "role"] as const;
  assert.deepEqual([...Object.keys(BUILTIN_NODE_SPECS)].sort(), [...expectedKinds].sort());
  for (const kind of expectedKinds) {
    const node = newNode(kind, 0, 0);
    const spec = BUILTIN_NODE_SPECS[kind];
    assert.deepEqual(nodeCapabilities(node), spec.capabilities(node), kind);
    assert.equal(hasStatusPort(node), spec.ports(node).some((p) => p.role === "event" && p.direction === "out"), kind);
  }
});

test("script inputs validate event records, single-value arrivals and producer streaming at edit time", () => {
  const doc = emptyDocument(), a = newNode("agent", 0, 0), b = newNode("agent", 0, 400);
  const script = newFlowNode("flowspace/script", 400, 0);
  script.config = { ...script.config, inputs: [{ id: "rows", dataType: "list" }, { id: "item", dataType: "record" }], outputs: [{ id: "out", dataType: "list" }] };
  doc.nodes = [a, b, script];
  const evt = { ...newEdge(a.id, script.id, "event"), targetPort: "rows" };
  doc.edges = [evt];
  assert.deepEqual(canCreateWire({ ...evt, source: a, target: script }), { ok: false, reason: "flow_type_mismatch" });
  assert.throws(() => checkGraph(doc, { mode: "edit" }));
  evt.targetPort = "item";
  assert.deepEqual(checkGraph(doc, { mode: "edit" }), []);
  doc.edges = [a, b].map(source => ({ ...newEdge(source.id, script.id, "continuation"), targetPort: "item" }));
  assert.throws(() => checkGraph(doc, { mode: "edit" }));
  assert.ok(validateDocument(doc).errors.some(item => item.code === "flow_single_value_port"));
  assert.deepEqual(checkGraph(structuredClone(doc), { mode: "load" }), [], "historical graphs still validate actual arrivals at execution");
  const filter = newFlowNode("flowspace/filter", 800, 0);
  doc.nodes.push(filter);
  doc.edges = [{ ...newEdge(script.id, filter.id, "continuation"), emitMode: "stream" }];
  assert.deepEqual(checkGraph(doc, { mode: "edit" }), []);
  assert.deepEqual(validateDocument(doc).errors, []);
});

test("only references persist placed capsules and Agent assembly slots", () => {
  const doc = emptyDocument(), note = newNode("note", 0, 0), agent = newNode("agent", 400, 0);
  doc.nodes = [note, agent];
  const ref = newEdge(note.id, agent.id, "reference");
  const accepts = (edge: object) => documentSchema.safeParse({ ...doc, edges: [edge] }).success;
  assert.equal(accepts({ ...ref, placedCapsules: ["capsule"], slot: "inject" }), true);
  assert.equal(accepts({ ...ref, slot: "prompt" }), true);
  assert.equal(accepts({ ...ref, slot: "message" }), false);
  assert.equal(accepts({ ...ref, mode: "session" }), false);
  assert.equal(accepts({ ...ref, slot: "task" }), false);
  for (const kind of ["event", "continuation"] as const) assert.equal(accepts({ ...newEdge(agent.id, note.id, kind), placedCapsules: [] }), false);
});
