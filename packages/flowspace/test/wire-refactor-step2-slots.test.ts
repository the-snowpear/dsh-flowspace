import assert from "node:assert/strict";
import test from "node:test";
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ToolDefinition, ToolRunContext } from "@deepseek-ai/dsh-tools";
import { defaultSlotForSource, effectiveReferenceSlot, expandAgentReferences, markAgentReferenceSent } from "../src/core/agentSlots.ts";
import { canConnect } from "../src/core/connect.ts";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { applyDocumentPatch, parseDocumentPatchOps, validateDocument } from "../src/core/documentPatch.ts";
import { registerPackManifest } from "../src/core/nodes/catalog.ts";
import { portsOf } from "../src/core/nodes/registry.ts";
import { builtinTemplates, captureTemplate, instantiateTemplate, localizedStarterDocument } from "../src/core/templates.ts";
import { ContainerStore } from "../src/host/containers.ts";
import { PackToolService } from "../src/host/packTools.ts";
import { checkDocument, documentSchema } from "../src/host/storage.ts";
import { VariableStore } from "../src/host/variables.ts";
import type { PackManifest, PortSpec } from "../src/sdk/index.ts";
import type { ContainerChange, FlowEdge, VariableRecord, WorkflowTemplate } from "../src/types.ts";

function memoryTable<T>() {
  const records = new Map<string, T>();
  return { get: (id: string) => records.get(id), entries: () => records.entries(),
    put: async (id: string, value: T) => { records.set(id, value); }, delete: async (id: string) => { records.delete(id); } };
}

test("Step 2 natural slots cover every built-in source and preserve legacy missing slots", () => {
  const agent = newNode("agent", 400, 0);
  for (const kind of ["note", "board", "git", "file", "changes", "terminal", "display", "agent"] as const) {
    const source = newNode(kind, 0, 0);
    assert.equal(defaultSlotForSource(source), ["note", "board", "git"].includes(kind) ? "context" : "inject", kind);
    assert.equal(effectiveReferenceSlot(source, newEdge(source.id, agent.id, "reference")), "inject", kind);
  }
  for (const type of ["variable", "constant"])
    assert.equal(defaultSlotForSource(newFlowNode("flowspace/" + type, 0, 0)), "context", type);
  for (const type of ["exec-terminal", "exec-git"])
    assert.equal(defaultSlotForSource(newFlowNode("flowspace/" + type, 0, 0)), "tool", type);
  const source = newFlowNode("slot-test/resource", 0, 0);
  assert.equal(defaultSlotForSource(source, { descriptor: { faces: ["tool"] } }), "tool");
  assert.equal(defaultSlotForSource(source, { descriptor: { faces: ["read"] } }), "inject");
  assert.equal(defaultSlotForSource(source, { descriptor: { faces: [], capabilities: { exposesAgentTool: true } } }), "tool");
  const port: PortSpec = { id: "check", role: "reference", direction: "out", dataType: "text", purpose: "check" };
  assert.equal(defaultSlotForSource(source, { descriptor: { faces: ["tool"] }, port }), "check");
});

test("Step 2 director additions persist natural slots, explicit choices and loadout mount overrides", () => {
  const doc = emptyDocument(), agent = newNode("agent", 400, 0), kit = newFlowNode("flowspace/loadout", 200, 0);
  const sources = [newNode("note", 0, 0), newNode("changes", 0, 100), newNode("terminal", 0, 200),
    newFlowNode("flowspace/exec-terminal", 0, 300)];
  doc.nodes = [agent, kit, ...sources];
  const ops = parseDocumentPatchOps([
    ...sources.map((source, index) => ({ op: "add_edge", clientId: "$natural" + index,
      source: source.id, target: agent.id, kind: "reference" })),
    { op: "add_edge", clientId: "$explicit", source: sources[0].id, target: agent.id, kind: "reference", slot: "skill" },
    { op: "add_edge", clientId: "$grant", source: sources[0].id, target: kit.id, kind: "reference", permission: "edit", ask: true },
    { op: "add_edge", clientId: "$mount", source: kit.id, target: agent.id, kind: "reference", readOnlyOverride: true },
  ]);
  assert.equal(validateDocument(doc, { ops }).ok, true);
  const result = applyDocumentPatch(doc, ops);
  assert.equal(result.validation.ok, true);
  const edge = (clientId: string) => result.document.edges.find(item => item.id === result.idMap[clientId])!;
  assert.deepEqual(sources.map((_source, index) => edge("$natural" + index).slot), ["context", "inject", "inject", "tool"]);
  assert.equal(edge("$explicit").slot, "skill");
  assert.equal(edge("$grant").slot, "context");
  assert.equal(edge("$mount").slot, undefined);
  assert.equal(edge("$mount").readOnlyOverride, true);
  const updated = applyDocumentPatch(result.document, [{ op: "update_edge", edgeId: edge("$mount").id,
    patch: { readOnlyOverride: false } }]);
  assert.equal(updated.document.edges.find(item => item.id === edge("$mount").id)?.readOnlyOverride, false);
});

test("Step 2 template creation and instantiation persist natural slots for new Agent references", () => {
  for (const locale of ["zh", "en"] as const) {
    for (const template of builtinTemplates(locale)) {
      const nodes = new Map(template.nodes.map(node => [node.id, node]));
      for (const display of template.nodes.filter(node => node.kind === "display")) {
        assert.equal(display.sourceNodeId, undefined);
        assert.equal(template.edges.filter(edge => edge.kind === "reference" && edge.target === display.id).length, 1);
      }
      for (const edge of template.edges) {
        const source = nodes.get(edge.source)!, target = nodes.get(edge.target)!;
        if (edge.kind !== "reference" || target.kind !== "agent") continue;
        const port = portsOf(source).find(port => port.role === "reference" && port.direction === "out" && port.id === (edge.sourcePort ?? "out"));
        assert.equal(edge.slot, defaultSlotForSource(source, { port }), template.id + ":" + source.kind);
      }
    }
    const starter = localizedStarterDocument(locale);
    assert.ok(starter.edges.some(edge => edge.kind === "reference"));
    assert.ok(starter.edges.filter(edge => edge.kind === "reference").every(edge => edge.slot === "context"));
  }
  const doc = emptyDocument(), group = newNode("group", 0, 0), terminal = newNode("terminal", 20, 20), agent = newNode("agent", 400, 20);
  terminal.parentId = agent.parentId = group.id;
  doc.nodes = [group, terminal, agent]; doc.edges = [newEdge(terminal.id, agent.id, "reference")];
  const captured = captureTemplate(doc, group.id, "Terminal attachment", "");
  assert.equal(captured.edges[0].slot, "inject");
  assert.equal(doc.edges[0].slot, undefined);
  const legacyTemplate: WorkflowTemplate = { ...captured, edges: captured.edges.map(({ slot: _slot, ...edge }) => edge) };
  const copy = emptyDocument(); instantiateTemplate(copy, legacyTemplate, 0, 0, "New instance");
  assert.equal(copy.edges[0].slot, "inject");
  const display = { ...newNode("display", 700, 20), sourceNodeId: agent.id };
  const withLegacyDisplay = { ...captured, nodes: [...captured.nodes, display] };
  withLegacyDisplay.nodes.at(-1)!.sourceNodeId = captured.nodes.find(node => node.kind === "agent")!.id;
  const withDisplay = emptyDocument(); instantiateTemplate(withDisplay, withLegacyDisplay, 0, 0, "Display instance");
  const createdDisplay = withDisplay.nodes.find(node => node.kind === "display")!;
  assert.equal(createdDisplay.sourceNodeId, undefined);
  assert.ok(withDisplay.edges.some(edge => edge.kind === "reference" && edge.target === createdDisplay.id &&
    withDisplay.nodes.find(node => node.id === edge.source)?.kind === "agent"));
});

test("Step 2 only loadout mounts accept readOnlyOverride and container grants can target loadouts", () => {
  const note = newNode("note", 0, 0), kit = newFlowNode("flowspace/loadout", 200, 0);
  const inner = newFlowNode("flowspace/loadout", 200, 200), agent = newNode("agent", 500, 0), display = newNode("display", 500, 200);
  for (const target of [agent, kit]) {
    assert.equal(canConnect({ source: inner, target, kind: "reference", readOnlyOverride: true }).ok, true);
    assert.equal(canConnect({ source: inner, target, kind: "reference", readOnlyOverride: false }).ok, true);
  }
  for (const source of [note, agent]) for (const readOnlyOverride of [true, false])
    assert.deepEqual(canConnect({ source, target: agent, kind: "reference", readOnlyOverride }), { ok: false, reason: "flow_invalid_permission" });
  assert.equal(canConnect({ source: kit, target: display, kind: "reference", readOnlyOverride: true }).ok, false);
  assert.deepEqual(canConnect({ source: note, target: kit, kind: "reference", permission: "edit", ask: true }), { ok: true });
  assert.equal(canConnect({ source: note, target: kit, kind: "reference", permission: "edit", snapshotText: "frozen" }).ok, false);
  const doc = { ...emptyDocument(), nodes: [note, kit, agent], edges: [
    { ...newEdge(note.id, kit.id, "reference"), permission: "edit" as const, ask: true },
    { ...newEdge(kit.id, agent.id, "reference"), readOnlyOverride: true },
  ] };
  const parsed = documentSchema.parse(doc);
  assert.equal(parsed.edges[1].readOnlyOverride, true);
  assert.deepEqual(checkDocument(parsed), []);
  const invalid = structuredClone(doc); invalid.edges[0].readOnlyOverride = true;
  assert.throws(() => checkDocument(documentSchema.parse(invalid)), /授权/);
});

test("Step 2 direct grants win deduplication while nested readonly mounts lower every inherited virtual edge", () => {
  const doc = emptyDocument(), agent = newNode("agent", 700, 0), kit = newFlowNode("flowspace/loadout", 300, 0);
  const inner = newFlowNode("flowspace/loadout", 100, 0), note = newNode("note", 0, 100), other = newNode("note", 0, 200);
  const check = newFlowNode("flowspace/condition", 0, 300);
  doc.nodes = [agent, kit, inner, note, other, check];
  const direct: FlowEdge = { ...newEdge(note.id, agent.id, "reference"), slot: "context", permission: "edit", ask: true, slotLabel: "Direct" };
  const mount = newEdge(kit.id, agent.id, "reference"), nested = newEdge(inner.id, kit.id, "reference");
  doc.edges = [mount, nested,
    { ...newEdge(note.id, inner.id, "reference"), slot: "context", permission: "read", slotLabel: "Equipment" },
    { ...newEdge(other.id, inner.id, "reference"), slot: "context", permission: "edit", ask: true },
    { ...newEdge(note.id, inner.id, "reference"), slot: "skill" },
    { ...newEdge(check.id, inner.id, "reference"), slot: "check", sourcePort: "check" }, direct];
  let refs = expandAgentReferences(doc, agent.id);
  assert.deepEqual(refs.map(ref => [ref.source.id, ref.slot]), [[other.id, "context"], [note.id, "skill"], [check.id, "check"], [note.id, "context"]]);
  assert.equal(refs.at(-1)!.edge, direct);
  assert.equal(refs[0].edge.permission, "edit"); assert.equal(refs[0].edge.ask, true);
  const virtualIds = refs.filter(ref => ref.via.length).map(ref => ref.edge.id);
  for (const overridden of [mount, nested]) {
    overridden.readOnlyOverride = true;
    refs = expandAgentReferences(doc, agent.id);
    assert.deepEqual(refs.filter(ref => ref.via.length).map(ref => ref.edge.id), virtualIds);
    for (const ref of refs.filter(ref => ref.via.length)) {
      assert.equal(ref.edge.permission, "read"); assert.equal(ref.edge.ask, false); assert.equal(ref.edge.readOnlyOverride, true);
      assert.deepEqual(ref.via, [kit.id, inner.id]);
    }
    assert.equal(refs.at(-1)!.edge.permission, "edit"); assert.equal(refs.at(-1)!.edge.ask, true);
    delete overridden.readOnlyOverride;
  }
  const attachment: FlowEdge = { ...newEdge(other.id, inner.id, "reference"), slot: "inject", always: false };
  doc.edges.push(attachment);
  const virtual = expandAgentReferences(doc, agent.id).find(ref => ref.originEdgeId === attachment.id)!;
  markAgentReferenceSent(doc, agent.id, virtual.edge.id, "v1");
  assert.equal(expandAgentReferences(doc, agent.id).find(ref => ref.originEdgeId === attachment.id)!.edge.sentVersion, "v1");
  assert.equal(attachment.sentVersion, undefined);
});

test("Step 2 each loadout's own direct entries override duplicate entries from its nested equipment", () => {
  const doc = emptyDocument(), agent = newNode("agent", 600, 0), kit = newFlowNode("flowspace/loadout", 400, 0);
  const inner = newFlowNode("flowspace/loadout", 200, 0), note = newNode("note", 0, 0), other = newNode("note", 0, 200);
  const direct: FlowEdge = { ...newEdge(note.id, kit.id, "reference"), slot: "context", permission: "edit", ask: true };
  doc.nodes = [agent, kit, inner, note, other]; doc.edges = [newEdge(kit.id, agent.id, "reference"),
    { ...newEdge(inner.id, kit.id, "reference"), readOnlyOverride: true },
    { ...newEdge(note.id, inner.id, "reference"), slot: "context", permission: "read" },
    { ...newEdge(other.id, inner.id, "reference"), slot: "context", permission: "edit" }, direct];
  const references = expandAgentReferences(doc, agent.id);
  assert.deepEqual(references.map(ref => ref.source.id), [other.id, note.id]);
  assert.equal(references[1].originEdgeId, direct.id); assert.deepEqual(references[1].via, [kit.id]);
  assert.equal(references[1].edge.permission, "edit"); assert.equal(references[1].edge.ask, true);
  assert.equal(references[0].edge.permission, "read"); assert.equal(references[0].edge.ask, false);
});

test("Step 2 writable container and variable tools resolve loadout virtual grants and revoke them live", async () => {
  const doc = emptyDocument(), agent = { ...newNode("agent", 700, 0), sessionId: "slot-session" };
  const kit = newFlowNode("flowspace/loadout", 300, 0), inner = newFlowNode("flowspace/loadout", 100, 0);
  const note = { ...newNode("note", 0, 100), text: "before" }, board = newNode("board", 0, 200);
  const file = { ...newNode("file", 0, 300), selectedItems: ["notes.txt"] }, variable = newFlowNode("flowspace/variable", 0, 400);
  variable.config = { name: "answer", type: "text", scope: "canvas", initial: "before" };
  const mount = newEdge(kit.id, agent.id, "reference"), nested = newEdge(inner.id, kit.id, "reference");
  doc.nodes = [agent, kit, inner, note, board, file, variable];
  doc.edges = [mount, nested, ...[note, board, file, variable].map(source => ({ ...newEdge(source.id, inner.id, "reference"),
    slot: "context" as const, permission: "edit" as const, ask: false }))];
  const containers = new ContainerStore({} as never, memoryTable<ContainerChange>() as never, () => doc, async () => {}, () => {}, () => ({ base: ".", full: "notes.txt", rel: "notes.txt" }));
  for (const kind of ["note", "board", "file"] as const) {
    const [granted] = containers.mounts(agent.sessionId, kind);
    assert.ok(granted.edge.id.startsWith("loadout:")); assert.equal(granted.permission, "edit");
  }
  const noteMount = containers.mounts(agent.sessionId, "note")[0];
  const read = await containers.read(noteMount);
  await containers.write(noteMount, { edgeId: noteMount.edge.id, expectedVersion: read.version!, text: "after" }, { by: agent.sessionId }, "note-write", new AbortController().signal);
  assert.equal(doc.nodes.find(node => node.id === note.id)?.text, "after");
  const variables = new VariableStore(memoryTable<VariableRecord>() as never, () => doc, () => [], () => {}, () => {});
  const tools = new Map<string, ToolDefinition>(), whens = new Map<string, (exec: { agent: { id: string } }) => boolean>();
  const ctx = { tools: { register: (definition: ToolDefinition, options: { when: (exec: { agent: { id: string } }) => boolean }) => {
    tools.set(definition.name, definition); whens.set(definition.name, options.when);
  } } } as unknown as Context;
  variables.registerTools(ctx, { activeSessionStep: () => undefined, transact: (fn: () => unknown) => fn() } as never);
  const variableEdge = expandAgentReferences(doc, agent.id).find(ref => ref.source.id === variable.id)!.edge;
  const exec = { agent: { id: agent.sessionId }, signal: new AbortController().signal, callId: "var-write" } as ToolRunContext;
  assert.equal(whens.get("var_set")!({ agent: { id: agent.sessionId } }), true);
  assert.deepEqual(await tools.get("var_set")!.execute({ edgeId: variableEdge.id, value: "after", expectedVersion: 0 }, exec), { value: "after", version: 1 });
  assert.equal(variables.read(variable, {}).value, "after");
  nested.readOnlyOverride = true;
  for (const kind of ["note", "board", "file"] as const) assert.equal(containers.mounts(agent.sessionId, kind).length, 0);
  assert.throws(() => containers.mount(agent.sessionId, "note", noteMount.edge.id), /授权/);
  assert.equal(whens.get("var_set")!({ agent: { id: agent.sessionId } }), false);
  await assert.rejects(async () => tools.get("var_set")!.execute({ edgeId: variableEdge.id, value: "forbidden" }, exec), /授权/);
  assert.equal(variables.read(variable, {}).value, "after");
  doc.edges.push({ ...newEdge(variable.id, agent.id, "reference"), slot: "context", permission: "edit", ask: false });
  assert.equal(whens.get("var_set")!({ agent: { id: agent.sessionId } }), true);
});

test("Step 2 readonly loadout mounts keep pure tool faces and revoke side-effect registrations and retained definitions", async t => {
  const manifest: PackManifest = { protocol: 1, id: "step2-slots", version: "1.0.0", title: "Step 2 tools", runtime: "sandbox", permissions: {},
    contributes: { nodes: [false, true].map(sideEffects => ({ flowType: "step2-slots/" + (sideEffects ? "write" : "read"),
      version: 1, family: "data", title: "Tool", icon: "data", faces: ["tool"], capabilities: { sideEffects },
      configSchema: { type: "object", properties: {} }, toolSchema: { parameters: { type: "object", properties: {} }, description: "Run a tool" },
      ports: [{ kind: "fixed", id: "tool", direction: "out", role: "reference", dataType: "text", purpose: "tool" }] })) } };
  t.after(registerPackManifest(manifest));
  const doc = emptyDocument(), target = { ...newNode("agent", 700, 0), sessionId: "tool-session" };
  const kit = newFlowNode("flowspace/loadout", 300, 0), pure = newFlowNode("step2-slots/read", 0, 0), effect = newFlowNode("step2-slots/write", 0, 200);
  const mount = newEdge(kit.id, target.id, "reference");
  doc.nodes = [target, kit, pure, effect]; doc.edges = [mount, ...[pure, effect].map(source => ({ ...newEdge(source.id, kit.id, "reference"),
    sourcePort: "tool", slot: "tool" as const, ask: false }))];
  const definitions = new Map<string, ToolDefinition>();
  const registry = { get: (name: string) => definitions.get(name), register: (definition: ToolDefinition) => {
    definitions.set(definition.name, definition); return () => { definitions.delete(definition.name); };
  } };
  const agent = { id: target.sessionId, ctx: { get: () => registry } } as unknown as Agent;
  let invocations = 0;
  const service = new PackToolService({ document: () => doc, invoke: async () => { invocations++; return { content: "ok" }; } });
  t.after(() => service.dispose()); service.attach(target, agent);
  assert.equal(service.tools(agent.id).length, 2);
  const effectBinding = service.tools(agent.id).find(binding => binding.nodeId === effect.id)!;
  const retained = definitions.get(effectBinding.name)!;
  const exec = { agent, signal: new AbortController().signal } as ToolRunContext;
  mount.readOnlyOverride = true;
  await assert.rejects(async () => retained.execute({}, exec), /引用/);
  service.refresh();
  assert.deepEqual(service.tools(agent.id).map(binding => binding.nodeId), [pure.id]);
  assert.equal(definitions.has(effectBinding.name), false);
  assert.deepEqual(await definitions.get(service.tools(agent.id)[0].name)!.execute({}, exec), { content: "ok" });
  assert.equal(invocations, 1);
  doc.edges.push({ ...newEdge(effect.id, target.id, "reference"), sourcePort: "tool", slot: "tool", ask: false });
  service.refresh();
  assert.equal(service.tools(agent.id).length, 2);
  assert.equal(service.tools(agent.id).find(binding => binding.nodeId === effect.id)!.edgeId.startsWith("loadout:"), false);
});
