import assert from "node:assert/strict";
import test from "node:test";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { expandAgentReferences, markAgentReferenceSent, validateLoadouts, canPlugSlot } from "../src/core/agentSlots.ts";
import { canConnect } from "../src/core/connect.ts";
import { portsOf, isExecutable } from "../src/core/nodes/registry.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { checkDocument } from "../src/host/storage.ts";
import { checkBuiltinSlot, readStaticSlot } from "../src/host/slotSources.ts";
import { ReferenceService } from "../src/host/referenceService.ts";
import { createHostState } from "../src/host/state.ts";
import { Scheduler, type RuntimeAdapter } from "../src/core/scheduler.ts";
import type { FlowEdge, FlowNode, RunStep } from "../src/types.ts";

test("loadouts collect ordered slots before direct wires and deduplicate source/slot pairs", () => {
  const doc = emptyDocument(), kit = newFlowNode("flowspace/loadout", 0, 0), inner = newFlowNode("flowspace/loadout", 0, 200), agent = newNode("agent", 500, 0);
  const note = newNode("note", 0, 300), other = newNode("note", 0, 400);
  doc.nodes = [kit, inner, note, other, agent];
  doc.edges = [
    { ...newEdge(note.id, agent.id, "reference"), slot: "identity", slotLabel: "direct duplicate" },
    newEdge(kit.id, agent.id, "reference"), newEdge(inner.id, kit.id, "reference"),
    { ...newEdge(note.id, inner.id, "reference"), slot: "identity", slotLabel: "kit identity", slotOrder: 2 },
    { ...newEdge(other.id, kit.id, "reference"), slot: "context", slotOrder: -1 },
    { ...newEdge(note.id, agent.id, "reference"), slot: "inject" },
  ];
  assert.equal(isExecutable(kit), false); assert.ok(portsOf(kit).every(port => port.role === "reference"));
  const references = expandAgentReferences(doc, agent.id);
  assert.deepEqual(references.map(ref => [ref.source.id, ref.slot]), [[other.id, "context"], [note.id, "identity"], [note.id, "inject"]]);
  assert.equal(references[1].edge.slotLabel, "direct duplicate"); assert.equal(references[1].edge.target, agent.id);
  assert.equal(references[1].originEdgeId, doc.edges[0].id); assert.equal(references[1].via.length, 0);
  assert.deepEqual(checkDocument(doc, { mode: "edit" }), []);
  const operation = newFlowNode("flowspace/exec-terminal", 0, 0);
  assert.equal(canConnect({ source: operation, target: kit, kind: "reference", slot: "tool" }).ok, true);
});

test("loadout cycles and more than three layers reject before execution", () => {
  const doc = emptyDocument(), agent = newNode("agent", 500, 0), kits = Array.from({ length: 4 }, () => newFlowNode("flowspace/loadout", 0, 0));
  doc.nodes = [agent, ...kits]; doc.edges = [newEdge(kits[0].id, agent.id, "reference"),
    ...kits.slice(1).map((kit, index) => newEdge(kit.id, kits[index].id, "reference"))];
  assert.throws(() => expandAgentReferences(doc, agent.id), /三层/);
  doc.edges.pop(); assert.doesNotThrow(() => validateLoadouts(doc));
  doc.edges.push(newEdge(kits[0].id, kits[2].id, "reference"));
  assert.throws(() => checkDocument(doc), /循环/);
});

test("equipment taint survives expansion and cannot enter identity or skills", () => {
  const doc = emptyDocument(), kit = newFlowNode("flowspace/loadout", 0, 0), agent = newNode("agent", 400, 0), note = newNode("note", 0, 100);
  kit.taint = "untrusted"; doc.nodes = [kit, agent, note];
  doc.edges = [newEdge(kit.id, agent.id, "reference"), { ...newEdge(note.id, kit.id, "reference"), slot: "identity" }];
  const ref = expandAgentReferences(doc, agent.id)[0];
  assert.equal(ref.source.taint, "untrusted"); assert.equal(note.taint, undefined);
  assert.equal(canPlugSlot(ref.source, "identity", { taint: ref.source.taint }).ok, false);
  assert.equal(canPlugSlot(ref.source, "skill", { taint: ref.source.taint }).ok, false);
});

test("each Agent mount owns independent inject freshness", async t => {
  const state = createHostState(), kit = newFlowNode("flowspace/loadout", 0, 0), note = { ...newNode("note", 0, 100), text: "shared" };
  const agents = ["one", "two"].map(sessionId => ({ ...newNode("agent", 400, 0), sessionId }));
  state.doc.nodes = [kit, note, ...agents];
  const leaf: FlowEdge = { ...newEdge(note.id, kit.id, "reference"), slot: "inject", always: false };
  state.doc.edges = [leaf, ...agents.map(agent => newEdge(kit.id, agent.id, "reference"))];
  const service = new ReferenceService({ state, runtime: { reference: async (node: FlowNode) => snapshotWithContent(node, { dataType: "text", value: node.text }) },
    ctx: {}, variables: {}, operations: {}, teams: {}, scheduler: {}, resolveWorkspaceRoot: () => ".", persist: async () => {}, publish() {} } as never);
  t.after(() => service.dispose());
  const first = await service.prepareReferences("one"); assert.equal(first.length, 1);
  markAgentReferenceSent(state.doc, agents[0].id, first[0].edgeId, first[0].version);
  assert.equal((await service.prepareReferences("one")).length, 0);
  assert.equal((await service.prepareReferences("two")).length, 1);
  assert.equal(leaf.sentVersion, undefined);
  assert.ok(state.doc.edges[1].loadoutSentVersions);
});

test("Scheduler inject expands equipment values without injecting the kit's empty text", async t => {
  const doc = emptyDocument(), kit = newFlowNode("flowspace/loadout", 0, 0), note = { ...newNode("note", 0, 100), text: "equipment" };
  const agent = { ...newNode("agent", 400, 0), task: "Task", draft: "Task" }; doc.nodes = [kit, note, agent];
  doc.edges = [newEdge(kit.id, agent.id, "reference"), { ...newEdge(note.id, kit.id, "reference"), slot: "inject" }];
  const sent: RunStep[] = [];
  const runtime: RuntimeAdapter = { ensure: async () => "session", send: async step => { sent.push(step); }, cancel: async () => {},
    capture: async node => snapshotWithContent(node, { dataType: "text", value: node.text }), reference: async node => snapshotWithContent(node, { dataType: "text", value: node.text }) };
  const scheduler = new Scheduler(runtime, { document: () => doc, changed: async () => {}, bound: async () => {}, submitted: async () => {} });
  t.after(() => scheduler.dispose()); await scheduler.start({ kind: "single", nodeIds: [agent.id] });
  assert.deepEqual(sent[0].sources.map(source => source.text), ["equipment"]);
  assert.ok(doc.edges[0].loadoutSentVersions);
});

test("rule-only data reference outputs evaluate immediately and preserve upstream taint", async () => {
  const doc = emptyDocument(), note = { ...newNode("note", 0, 0), text: "alpha\nbeta", taint: "untrusted" as const };
  const split = newFlowNode("flowspace/split", 300, 0), join = newFlowNode("flowspace/join", 600, 0), agent = newNode("agent", 900, 0);
  doc.nodes = [note, split, join, agent]; doc.edges = [newEdge(note.id, split.id, "reference"), newEdge(split.id, join.id, "reference")];
  const edge = { ...newEdge(join.id, agent.id, "reference"), slot: "context" as const }; doc.edges.push(edge);
  assert.equal(canConnect({ ...edge, source: join, target: agent }).ok, true);
  const result = await readStaticSlot(doc, join, edge, agent, { reference: async () => { throw Error("No runtime execution"); }, hydrateContent: async value => value,
    previewFile: async () => { throw Error("No file expected"); } });
  assert.equal(result.text, "alpha\nbeta"); assert.equal(result.taint, "untrusted");
  const filter = newFlowNode("flowspace/filter", 0, 0);
  for (const mode of ["code", "ai"]) assert.equal(portsOf({ ...filter, config: { ...filter.config, mode } }).some(port => port.role === "reference" && port.direction === "out"), false);
});

test("built-in checks use the first successful branch without creating a workflow", async () => {
  const condition = newFlowNode("flowspace/condition", 0, 0), code = newFlowNode("flowspace/code", 0, 0);
  assert.deepEqual(await checkBuiltinSlot(condition, "PASS", new AbortController().signal), { ok: true });
  assert.equal((await checkBuiltinSlot(condition, "needs revision", new AbortController().signal)).ok, false);
  code.config = { ...code.config, source: "(input) => input.text.includes('approved')" };
  assert.deepEqual(await checkBuiltinSlot(code, "approved", new AbortController().signal), { ok: true });
  assert.equal((await checkBuiltinSlot(code, "no", new AbortController().signal)).ok, false);
});
