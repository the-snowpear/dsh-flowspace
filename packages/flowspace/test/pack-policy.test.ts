import assert from "node:assert/strict";
import test from "node:test";
import { canConnect, canStreamTo, structuredInput } from "../src/core/connect.ts";
import { listDescriptors, portsOf } from "../src/core/nodes/registry.ts";
import { emptyDocument, newControlAgentNode, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { applyDocumentPatch, classifyDocumentDiff } from "../src/core/documentPatch.ts";
import { registerPackManifest } from "../src/core/nodes/catalog.ts";
import { hasSideEffects, hasStatusPort, isAgentToolReference, nodeFaces, triggerKind } from "../src/core/nodes/policy.ts";
import { stripForFreshInstance, stripForPortableTemplate } from "../src/core/nodeFields.ts";
import { captureTemplate, instantiateTemplate } from "../src/core/templates.ts";
import { pasteSubgraphClipboard, serializeSubgraphClipboard } from "../src/client/subgraphs.ts";
import { checkDocument, documentSchema } from "../src/host/storage.ts";
import { TriggerService } from "../src/host/nodes/interactions.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { OperatorService } from "../src/host/operatorService.ts";
import { createHostState } from "../src/host/state.ts";
import { DocumentService } from "../src/host/documentService.ts";
import type { ManifestNodeDecl, PackManifest } from "../src/sdk/index.ts";
import type { FlowspaceRun, TriggerStatus } from "../src/types.ts";

const declaration = (name = "step"): ManifestNodeDecl => ({ flowType: `policy.test/${name}`, version: 1, family: "exec",
  icon: "bolt", title: name, faces: ["run"], configSchema: { type: "object", properties: { account: { type: "string" } } },
  ui: { account: { widget: "connection", connectionKey: "api" } }, capabilities: {}, ports: [
    { kind: "fixed", id: "in", role: "continuation", direction: "in", dataType: "text" },
    { kind: "fixed", id: "out", role: "continuation", direction: "out", dataType: "text" },
  ] });
const pack = (node = declaration()): PackManifest => ({ protocol: 1, id: "policy.test", version: "1.0.0", title: "Policy",
  runtime: "sandbox", permissions: {}, connections: { api: { type: "api-key", title: "API", hosts: ["api.example.com"], apiKey: { in: "header", name: "Authorization" } } },
  contributes: { nodes: [node] } });

test("side effects derive from runtime and requested capabilities, not only author flags", () => {
  const variants: Array<Partial<PackManifest>> = [
    { runtime: "node" }, { runtime: "python" }, { permissions: { hosts: ["api.example.com"] } },
    { permissions: { connections: ["api"] } }, { permissions: { files: "workspace-write" } },
  ];
  for (const variant of variants) {
    const manifest = { ...pack(), ...variant }, dispose = registerPackManifest(manifest);
    try { assert.equal(hasSideEffects(newFlowNode("policy.test/step", 0, 0)), true, JSON.stringify(variant)); }
    finally { dispose(); }
  }
  const dispose = registerPackManifest(pack());
  try { assert.equal(hasSideEffects(newFlowNode("policy.test/step", 0, 0)), false); }
  finally { dispose(); }
  assert.equal(hasSideEffects(newFlowNode("flowspace/exec-terminal", 0, 0)), true);
});

test("custom event/status capabilities and tool ports drive their shared behavior", t => {
  const nodeDecl = declaration();
  nodeDecl.faces = ["run", "tool"];
  nodeDecl.capabilities = { acceptsEvents: true, emitsStatusEvents: true, exposesAgentTool: true };
  nodeDecl.ports.push({ kind: "fixed", id: "tool", role: "reference", direction: "out", dataType: "signal", purpose: "tool" },
    { kind: "fixed", id: "read", role: "reference", direction: "out", dataType: "text" });
  t.after(registerPackManifest(pack(nodeDecl)));
  const node = newFlowNode(nodeDecl.flowType, 0, 0), agent = newNode("agent", 400, 0);
  assert.equal(hasStatusPort(node), true);
  assert.equal(canConnect({ source: agent, target: node, kind: "event" }).ok, true);
  assert.equal(isAgentToolReference(node, { kind: "reference", sourcePort: "tool" }), true);
  assert.equal(isAgentToolReference(node, { kind: "reference", sourcePort: "read" }), false);
  assert.equal(isAgentToolReference(node, { kind: "continuation", sourcePort: "out", slot: "tool" }), false);
});

test("every built-in streaming input keeps the prior data-family and fanout eligibility", () => {
  for (const descriptor of listDescriptors().filter(item => item.flowType.startsWith("flowspace/"))) {
    for (const config of [undefined, descriptor.defaultConfig]) {
      const node = { ...newFlowNode(descriptor.flowType, 0, 0), config };
      for (const port of portsOf(node).filter(item => item.direction === "in" && item.role === "continuation")) {
        const before = !!structuredInput(node, port.id) && (descriptor.family === "data" ||
          node.flowType === "flowspace/fanout" || node.flowType === "flowspace/merge-sort");
        assert.equal(canStreamTo(node, port.id), before, descriptor.flowType + ":" + port.id);
      }
    }
  }
});

test("legacy trigger policy migrates once and exec references become tool slots", () => {
  const doc = emptyDocument(), trigger = newFlowNode("flowspace/trigger", 0, 0);
  trigger.config = { ...trigger.config, mode: "interval", intervalSec: 2, enabled: true, cooldownSec: 4, dailyLimit: 7, busy: "queue" };
  const operation = newFlowNode("flowspace/exec-terminal", 300, 0), agent = newNode("agent", 600, 0);
  doc.nodes = [trigger, operation, agent]; doc.edges = [newEdge(operation.id, agent.id, "reference")];
  checkDocument(doc);
  assert.deepEqual(trigger.trigger, { enabled: true, cooldownSec: 4, dailyLimit: 7, busy: "queue" });
  for (const key of ["enabled", "cooldownSec", "dailyLimit", "busy"]) assert.equal(trigger.config?.[key], undefined);
  assert.equal(trigger.config?.intervalSec, 2);
  assert.equal(doc.edges[0].slot, "tool");
  assert.equal(triggerKind(trigger), "clock");
  assert.equal(nodeFaces(trigger).includes("poll"), false);
  const saved = documentSchema.parse(doc); checkDocument(saved);
  assert.deepEqual(saved.nodes[0].trigger, trigger.trigger);
  const before = structuredClone(saved);
  saved.nodes[2].text = "unrelated";
  assert.doesNotThrow(() => checkDocument(saved, { mode: "edit", previous: before }));
});

test("portable templates and copied instances disable custom triggers and strip credentials and trust", t => {
  const decl = declaration("trigger"); decl.faces = ["manual", "poll"]; decl.capabilities = { resourceOnly: true, emitsTriggerTokens: true };
  t.after(registerPackManifest(pack(decl)));
  const doc = emptyDocument(), group = newNode("group", 0, 0), source = newFlowNode(decl.flowType, 100, 100);
  source.parentId = group.id; source.trigger = { enabled: true, intervalSec: 30 }; source.config = { account: "secret-account-id" };
  source.agentAuthoredApproved = "trusted"; source.taint = "untrusted"; doc.nodes = [group, source];
  for (const cleanup of [stripForPortableTemplate, stripForFreshInstance]) {
    const clean = cleanup(structuredClone(source));
    assert.equal(clean.trigger?.enabled, false); assert.equal(clean.config?.account, "");
    assert.equal(clean.agentAuthoredApproved, undefined); assert.equal(clean.taint, undefined);
  }
  const template = captureTemplate(doc, group.id, "Trigger", "");
  assert.equal(template.nodes[0].trigger?.enabled, false);
  assert.equal(template.nodes[0].config?.account, "");
  const instantiated = emptyDocument(); instantiateTemplate(instantiated, template, 0, 0, "Copy");
  assert.equal(instantiated.nodes.find(node => node.flowType === decl.flowType)?.trigger?.enabled, false);
  const clipboard = serializeSubgraphClipboard(doc, [source.id]);
  const pasted = pasteSubgraphClipboard(emptyDocument(), clipboard);
  assert.equal(pasted.nodes[0].trigger?.enabled, false); assert.equal(pasted.nodes[0].config?.account, "");
  assert.equal(source.trigger.enabled, true); assert.equal(source.config.account, "secret-account-id");
});

test("director-created custom side effects and triggers require review and never self-enable", t => {
  const trigger = declaration("trigger"); trigger.faces = ["manual"]; trigger.capabilities = { resourceOnly: true, emitsTriggerTokens: true };
  const manifest = pack(); manifest.runtime = "node"; manifest.contributes.nodes!.push(trigger);
  t.after(registerPackManifest(manifest));
  const doc = emptyDocument(), actor = newControlAgentNode("director", 0, 0);
  actor.trustTier = "autonomous"; doc.nodes = [actor];
  const added = applyDocumentPatch(doc, [
    { op: "add_node", clientId: "$effect", kind: "flow", flowType: "policy.test/step", title: "Effect" },
    { op: "add_node", clientId: "$trigger", kind: "flow", flowType: trigger.flowType, title: "Trigger" },
  ], { actorNodeId: actor.id, directorRevision: 1 });
  for (const node of added.document.nodes.filter(node => node.id !== actor.id)) {
    assert.equal(node.agentAuthored, true); assert.equal(node.agentAuthoredApproved, undefined);
  }
  const createdTrigger = added.document.nodes.find(node => node.flowType === trigger.flowType)!;
  assert.equal(createdTrigger.trigger?.enabled, false);
  const enabled = structuredClone(added.document); enabled.nodes.find(node => node.id === createdTrigger.id)!.trigger!.enabled = true;
  assert.ok(classifyDocumentDiff(added.document, enabled, actor, new Set(), "full").approvals.some(item => item.code === "enable_trigger"));
});

test("custom manual triggers delegate raw values to Scheduler without running a handler first", async t => {
  const decl = declaration("manual"); decl.faces = ["manual"]; decl.capabilities = { resourceOnly: true, emitsTriggerTokens: true };
  t.after(registerPackManifest(pack(decl)));
  const node = newFlowNode(decl.flowType, 0, 0), doc = emptyDocument(); doc.nodes = [node];
  const records = new Map<string, TriggerStatus>();
  const calls: unknown[][] = [];
  const service = new TriggerService({ logger: { warn() {} } } as never,
    { get: (id: string) => records.get(id), entries: () => records.entries(), put: async (id: string, value: TriggerStatus) => { records.set(id, value); } } as never,
    { startManualTrigger: async (...args: unknown[]) => { calls.push(args); return { id: "run" } as FlowspaceRun; },
      startTriggered: async () => { throw Error("Manual package code must enter a Scheduler step"); } } as never,
    {} as never, () => doc, () => [], () => {}, () => { throw Error("unused"); }, () => []);
  await service.launch(node.id, { input: "go" });
  assert.deepEqual(calls, [[node.id, { input: "go" }, undefined]]);
  assert.equal(records.get(node.id)?.hits, 1);
});

test("custom needsHuman nodes appear in the operator pending list", t => {
  const decl = declaration("human"); decl.capabilities = { needsHuman: true }; decl.family = "human";
  t.after(registerPackManifest(pack(decl)));
  const state = createHostState(), actor = newControlAgentNode("operator", 0, 0), human = newFlowNode(decl.flowType, 300, 0);
  actor.sessionId = "operator"; actor.trustTier = "autonomous"; state.doc.nodes = [actor, human];
  state.runs = [{ id: "run", title: "run", origin: "canvas", state: "waiting", createdAt: 1, scope: null,
    roots: [human.id], participants: [human.id], graph: { nodes: state.doc.nodes, edges: [] }, tokens: [], notes: [],
    steps: [{ id: "step", nodeId: human.id, requestId: "req", state: "awaiting", iteration: 1, task: "", sources: [], createdAt: 1,
      human: { question: "Review", options: ["out"], fields: [] } }] }];
  const service = new OperatorService({ ctx: { tools: { register: () => () => {} } }, state, scheduler: {}, triggers: {}, publish() {} } as never);
  t.after(() => service.dispose());
  return service.pendingList({}, "operator").then(result => {
    assert.match(JSON.stringify(result), /policy.test\/human/);
  });
});

test("workflow import disables custom triggers at the Host boundary", async t => {
  const decl = declaration("imported-trigger"); decl.faces = ["manual"]; decl.capabilities = { resourceOnly: true, emitsTriggerTokens: true };
  t.after(registerPackManifest(pack(decl)));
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
  const doc = emptyDocument(), node = newFlowNode(decl.flowType, 0, 0);
  node.trigger = { enabled: true, cooldownSec: 3 }; node.agentAuthoredApproved = "approval"; doc.nodes = [node];
  const result = await service.importWorkflow({ document: doc });
  assert.equal(result.kind, "imported");
  assert.equal(state.doc.nodes[0].trigger?.enabled, false);
  assert.equal(state.doc.nodes[0].trigger?.cooldownSec, 3);
  assert.equal(state.doc.nodes[0].agentAuthoredApproved, undefined);
});

test("clock triggers read only node.trigger policy after legacy migration", async () => {
  const node = newFlowNode("flowspace/trigger", 0, 0), doc = emptyDocument();
  node.config = { ...node.config, mode: "interval", intervalSec: 10, enabled: true };
  node.trigger = { enabled: false, dailyLimit: 1 }; doc.nodes = [node]; doc.settings.automaticTriggers = true;
  checkDocument(doc);
  const records = new Map<string, TriggerStatus>(), fired: string[] = [];
  const service = new TriggerService({ logger: { warn() {} } } as never,
    { get: (id: string) => records.get(id), entries: () => records.entries(), put: async (id: string, value: TriggerStatus) => { records.set(id, value); } } as never,
    { startTriggered: async (id: string) => { fired.push(id); return { id: "run" } as FlowspaceRun; } } as never,
    {} as never, () => doc, () => [], () => {}, () => { throw Error("unused"); }, () => []);
  const start = Date.now() + 100;
  await service.tick(start); await service.tick(start + 11000);
  assert.equal(fired.length, 0);
  node.trigger.enabled = true;
  await service.tick(start + 12000); await service.tick(start + 23000); await service.tick(start + 34000);
  assert.equal(fired.length, 1);
  assert.equal(records.get(node.id)?.missed, 1);
});
