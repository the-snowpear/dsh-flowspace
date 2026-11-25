import assert from "node:assert/strict";
import test from "node:test";
import { canConnect } from "../src/core/connect.ts";
import { effectiveReferenceSlot, isInjectReference } from "../src/core/agentSlots.ts";
import { emptyDocument, newControlAgentNode, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { applyDocumentPatch, classifyDocumentDiff } from "../src/core/documentPatch.ts";
import { createFanoutPair, markFanoutOverrides, reconcileFanout } from "../src/core/fanout.ts";
import { launchPlan } from "../src/core/graph.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { registerPackManifest } from "../src/core/nodes/catalog.ts";
import { captureTemplate, instantiateTemplate, synchronizeTemplate } from "../src/core/templates.ts";
import { pasteSubgraphClipboard, serializeSubgraphClipboard } from "../src/client/subgraphs.ts";
import { Scheduler, type RuntimeAdapter } from "../src/core/scheduler.ts";
import { ReferenceService } from "../src/host/referenceService.ts";
import { createHostState } from "../src/host/state.ts";
import { checkDocument, documentSchema } from "../src/host/storage.ts";
import type { PackManifest } from "../src/sdk/index.ts";
import type { FlowEdge, FlowNode, RunStep } from "../src/types.ts";

const slots = (edge: FlowEdge) => ({ slot: edge.slot, slotOrder: edge.slotOrder, slotLabel: edge.slotLabel, slotPin: edge.slotPin });

test("slot-aware connection validation keeps legacy injection and rejects misplaced or unsupported slots", () => {
  const note = newNode("note", 0, 0), agent = newNode("agent", 400, 0), target = newFlowNode("flowspace/split", 800, 0);
  const connection = { source: note, target: agent, kind: "reference" as const };
  assert.equal(canConnect(connection).ok, true);
  assert.equal(canConnect({ ...connection, slot: "identity" }).ok, true);
  assert.equal(canConnect({ ...connection, slot: "context", slotPin: "turn" }).ok, true);
  assert.equal(canConnect({ ...connection, slot: "tool" }).ok, false);
  assert.equal(canConnect({ ...connection, slot: "task" }).ok, false);
  assert.equal(canConnect({ ...connection, target, slot: "context" }).ok, false);
  assert.equal(canConnect({ ...connection, kind: "continuation", slot: "inject" }).ok, false);
  const terminal = newFlowNode("flowspace/exec-terminal", 0, 0);
  assert.equal(canConnect({ source: terminal, target: agent, kind: "reference", slot: "context" }).ok, false);
  assert.equal(effectiveReferenceSlot(terminal, newEdge(terminal.id, agent.id, "reference")), "tool");
  assert.equal(isInjectReference(terminal, { kind: "continuation", trigger: "off" }), true);
});

test("identity options and slot metadata survive storage and enforce Agent-only fields", () => {
  const doc = emptyDocument(), note = newNode("note", 0, 0), agent = newNode("agent", 400, 0);
  agent.identityMode = "persona"; agent.maxCheckRounds = 3;
  const edge = { ...newEdge(note.id, agent.id, "reference"), slot: "context" as const, slotOrder: 2, slotLabel: "Research", slotPin: "turn" as const };
  doc.nodes = [note, agent]; doc.edges = [edge];
  const restored = documentSchema.parse(JSON.parse(JSON.stringify(doc))); checkDocument(restored, { mode: "edit" });
  assert.equal(restored.nodes[1].identityMode, "persona"); assert.equal(restored.nodes[1].maxCheckRounds, 3);
  assert.deepEqual(slots(restored.edges[0]), slots(edge));
  assert.equal(documentSchema.safeParse({ ...doc, nodes: [note, { ...agent, maxCheckRounds: 6 }] }).success, false);
  assert.throws(() => checkDocument({ ...doc, nodes: [{ ...note, identityMode: "append" }, agent] }), /Agent/);
});

test("clipboard, template instantiation and synchronization retain all authored slot fields", () => {
  const doc = emptyDocument(), group = newNode("group", 0, 0), note = newNode("note", 30, 60), agent = newNode("agent", 400, 60);
  note.parentId = group.id; agent.parentId = group.id; agent.identityMode = "persona"; agent.maxCheckRounds = 4;
  const edge = { ...newEdge(note.id, agent.id, "reference"), slot: "context" as const, slotOrder: 1, slotLabel: "Background", slotPin: "turn" as const };
  doc.nodes = [group, note, agent]; doc.edges = [edge];
  const pasted = pasteSubgraphClipboard(emptyDocument(), serializeSubgraphClipboard(doc, [note.id, agent.id]));
  assert.deepEqual(slots(pasted.edges[0]), slots(edge));
  assert.equal(pasted.nodes.find(node => node.kind === "agent")?.identityMode, "persona");
  const template = captureTemplate(doc, group.id, "Slots", "");
  const target = emptyDocument(), instance = instantiateTemplate(target, template, 0, 0, "Instance");
  assert.deepEqual(slots(target.edges[0]), slots(edge));
  assert.equal(target.nodes.find(node => node.kind === "agent")?.maxCheckRounds, 4);
  const updated = structuredClone(template); updated.revision++;
  updated.edges[0].slot = "identity"; updated.edges[0].slotLabel = "Role";
  updated.nodes.find(node => node.kind === "agent")!.identityMode = "append";
  synchronizeTemplate(target, instance.id, updated, false);
  assert.equal(target.edges[0].slot, "identity"); assert.equal(target.edges[0].slotLabel, "Role");
  assert.equal(target.nodes.find(node => node.kind === "agent")?.identityMode, "append");
});

test("fanout lanes copy slot metadata and an edited lane slot marks only that lane overridden", () => {
  const doc = emptyDocument(), { fan, master, group } = createFanoutPair(doc, 0, 0);
  master.identityMode = "persona"; master.maxCheckRounds = 4;
  const note = newNode("note", 10, 100); note.parentId = group.id; doc.nodes.push(note);
  doc.edges.push({ ...newEdge(note.id, master.id, "reference"), slot: "context", slotOrder: 2, slotLabel: "Lane context", slotPin: "turn" });
  reconcileFanout(doc, fan.id, [{ key: "one", value: 1 }, { key: "two", value: 2 }]);
  const generated = doc.edges.filter(edge => edge.generatedBy && edge.kind === "reference");
  assert.equal(generated.length, 2);
  for (const edge of generated) assert.deepEqual(slots(edge), { slot: "context", slotOrder: 2, slotLabel: "Lane context", slotPin: "turn" });
  for (const node of doc.nodes.filter(node => node.generatedBy && node.kind === "agent")) assert.equal(node.identityMode, "persona");
  const before = structuredClone(doc); generated[0].slot = "inject";
  markFanoutOverrides(before, doc);
  assert.ok(doc.nodes.filter(node => node.generatedBy && node.itemKey === generated[0].itemKey).every(node => node.overridden));
  assert.ok(doc.nodes.filter(node => node.generatedBy && node.itemKey !== generated[0].itemKey).every(node => !node.overridden));
});

test("director patches require native approval for sensitive slots and reject exclusive identity", () => {
  const doc = emptyDocument(), actor = newControlAgentNode("director", 0, 0), note = newNode("note", 100, 0), target = newNode("agent", 400, 0);
  actor.trustTier = "autonomous"; doc.nodes = [actor, note, target];
  const result = applyDocumentPatch(doc, [{ op: "add_edge", clientId: "$identity", source: note.id, target: target.id,
    kind: "reference", slot: "identity", slotLabel: "Role", slotOrder: 2, slotPin: "turn" }]);
  assert.equal(result.validation.ok, true);
  assert.ok(classifyDocumentDiff(doc, result.document, actor, new Set(), "full").approvals.some(item => item.code === "agent_slot"));
  const updated = applyDocumentPatch(result.document, [{ op: "update_edge", edgeId: result.document.edges[0].id,
    patch: { slot: "context", slotOrder: 3 } }]);
  assert.ok(classifyDocumentDiff(result.document, updated.document, actor, new Set(), "full").approvals.some(item => item.code === "agent_slot"));
  const exclusive = applyDocumentPatch(doc, [{ op: "update_node", nodeId: target.id, patch: { identityMode: "exclusive" } }]);
  assert.ok(classifyDocumentDiff(doc, exclusive.document, actor, new Set(), "full").hardErrors.some(item => item.code === "agent_identity_exclusive_forbidden"));
});

function referenceFixture() {
  const state = createHostState(), agent = { ...newNode("agent", 400, 0), sessionId: "session", task: "Task", draft: "Task" };
  const sources = ["legacy", "context", "identity", "inject", "off"].map(text => ({ ...newNode("note", 0, 0), text }));
  state.doc.nodes = [...sources, agent];
  state.doc.edges = sources.map((source, index) => ({ ...newEdge(source.id, agent.id, index === 4 ? "continuation" : "reference"),
    ...(index === 4 ? { trigger: "off" as const } : index > 0 ? { slot: sources[index].text as "context" | "identity" | "inject" } : {}) }));
  return { state, agent, sources };
}

test("ReferenceService resolves only inject references and off continuations", async t => {
  const { state, agent } = referenceFixture(); const reads: string[] = [];
  const service = new ReferenceService({ state, runtime: { reference: async (node: FlowNode) => {
    reads.push(node.text); return snapshotWithContent(node, { dataType: "text", value: node.text });
  } }, ctx: {}, variables: {}, operations: {}, teams: {}, scheduler: {}, resolveWorkspaceRoot: () => ".", persist: async () => {}, publish() {} } as never);
  t.after(() => service.dispose());
  const refs = await service.prepareReferences(agent.sessionId);
  assert.deepEqual(reads, ["legacy", "inject", "off"]);
  assert.deepEqual(refs.map(ref => ref.snapshot.text), reads);
  assert.equal(state.doc.edges[1].sentVersion, undefined);
});

test("Scheduler sources omit independently assembled slots and keep old/off reference behavior", async t => {
  const { state, agent } = referenceFixture(); const sent: RunStep[] = [];
  const runtime: RuntimeAdapter = { ensure: async () => agent.sessionId, send: async step => { sent.push(structuredClone(step)); }, cancel: async () => {},
    capture: async node => snapshotWithContent(node, { dataType: "text", value: node.text }),
    reference: async node => snapshotWithContent(node, { dataType: "text", value: node.text }) };
  const scheduler = new Scheduler(runtime, { document: () => state.doc, changed: async () => {}, bound: async () => {}, submitted: async () => {} });
  t.after(() => scheduler.dispose());
  await scheduler.start({ kind: "single", nodeIds: [agent.id] });
  assert.deepEqual(sent[0].sources.map(source => source.text), ["legacy", "inject", "off"]);
});

test("context changes do not masquerade as pending inject input for automatic reruns", () => {
  const { state, agent } = referenceFixture();
  agent.draft = ""; agent.lastSubmittedTask = agent.task; agent.rerun = "update";
  for (const edge of state.doc.edges) { edge.sentVersion = "sent"; edge.currentVersion = "sent"; }
  state.doc.edges[1].currentVersion = "new-context";
  assert.equal(launchPlan(state.doc, { kind: "global", nodeIds: [] }, new Set(), new Set()).roots.includes(agent.id), false);
  state.doc.edges[0].currentVersion = "new-inject";
  assert.equal(launchPlan(state.doc, { kind: "global", nodeIds: [] }, new Set(), new Set()).roots.includes(agent.id), true);
});

test("rerunning a failed Agent drops former inject snapshots moved to context but keeps real continuation input", async t => {
  for (const withContinuation of [false, true]) {
    const doc = emptyDocument(), source = { ...newNode("note", 0, 0), text: "frozen input" };
    const agent = { ...newNode("agent", 400, 0), task: "Retry", draft: "Retry" };
    const reference = newEdge(source.id, agent.id, "reference");
    doc.nodes = [source, agent]; doc.edges = [reference];
    if (withContinuation) doc.edges.push(newEdge(source.id, agent.id, "continuation"));
    const originalGraph = structuredClone({ nodes: doc.nodes, edges: doc.edges });
    const failed: RunStep = { id: "failed", nodeId: agent.id, requestId: "failed-request", state: "error", iteration: 1,
      task: agent.task, sources: [snapshotWithContent(source, { dataType: "text", value: source.text })], createdAt: 1 };
    reference.slot = "context";
    const sent: RunStep[] = [];
    const runtime: RuntimeAdapter = { ensure: async () => "retry-session", send: async step => { sent.push(structuredClone(step)); }, cancel: async () => {},
      capture: async node => snapshotWithContent(node, { dataType: "text", value: node.text }),
      reference: async node => snapshotWithContent(node, { dataType: "text", value: node.text }) };
    const scheduler = new Scheduler(runtime, { document: () => doc, changed: async () => {}, bound: async () => {}, submitted: async () => {} }, [{
      id: "previous", title: "previous", origin: "canvas", state: "error", scope: null, roots: [agent.id], participants: [agent.id],
      graph: originalGraph, steps: [failed], tokens: [], notes: [], createdAt: 1,
    }]);
    t.after(() => scheduler.dispose());
    await scheduler.rerunFailed("previous");
    assert.deepEqual(sent[0].sources.map(snapshot => snapshot.text), withContinuation ? ["frozen input"] : []);
    assert.equal(scheduler.runs[0].steps[0].sources.length, 1, "the original run remains frozen");
  }
});

test("a queued native message does not inject references that were moved or deleted before consumption", async t => {
  for (const change of ["slot", "delete"] as const) {
    const { state, agent } = referenceFixture();
    state.doc.edges = state.doc.edges.slice(0, 1);
    const original = state.doc.edges[0];
    const service = new ReferenceService({ state,
      runtime: { reference: async (node: FlowNode) => snapshotWithContent(node, { dataType: "text", value: node.text }),
        contextText: async () => { throw Error("A moved/deleted reference must not be injected"); } },
      ctx: { logger: { warn() {} } }, variables: {}, operations: {}, teams: { isLead: () => false },
      scheduler: { sessionStep: () => undefined, native: async () => {} }, resolveWorkspaceRoot: () => ".", persist: async () => {}, publish() {},
    } as never);
    t.after(() => service.dispose());
    const message = { id: "native-message", source: { kind: "user" }, content: [{ type: "text" as const, text: "Prompt" }] };
    const pending: Promise<unknown>[] = [];
    service.onInboxInserted(agent.sessionId, message, promise => pending.push(promise));
    await Promise.all(pending);
    if (change === "slot") original.slot = "context";
    else state.doc.edges = [];
    const decision = await service.onPreStep({ id: agent.sessionId, ctx: { tools: { restrict: () => () => {} } } }, { kind: "enter", messages: [message] });
    assert.deepEqual(decision.messages[0].content, message.content);
    assert.equal(original.sentVersion, undefined);
  }
});
