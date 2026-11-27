import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { emptyDocument, newEdge, newNode } from "../src/core/document.ts";
import { effectiveReferenceSlot, isInjectReference } from "../src/core/agentSlots.ts";
import { addWire, checkDraggedWire, matchesWire } from "../src/client/canvas/canvasGraphOps.ts";
import { agentSlotLayout, reorderSlotEdges, slotAccepts, slotEdges } from "../src/client/canvas/agentSlotLayout.ts";
import { AgentSlotPanel } from "../src/client/canvas/AgentSlotPanel.tsx";
import { endpoint, nodeBox } from "../src/client/geometry.ts";
import { setLanguage } from "../src/client/i18n.ts";
import { wireInk } from "../src/client/canvas/wireCanvasPalette.ts";

function jsx(t: TestContext) {
  const globals = globalThis as typeof globalThis & { React?: typeof React };
  const previous = globals.React;
  globals.React = React; setLanguage("en");
  t.after(() => { setLanguage("zh"); if (previous) globals.React = previous; else delete globals.React; });
}

test("new references choose a source slot while old missing-slot wires stay injected", () => {
  const note = newNode("note", 0, 0), agent = newNode("agent", 500, 0), file = newNode("file", 0, 300);
  const doc = { ...emptyDocument(), nodes: [note, agent, file] };
  addWire(doc, note, agent, "reference");
  addWire(doc, file, agent, "reference");
  assert.equal(doc.edges[0].slot, "context");
  assert.equal(doc.edges[1].slot, "inject");
  addWire(doc, note, agent, "reference", { slot: "identity" });
  assert.equal(doc.edges.length, 3, "one source can supply distinct slots");
  addWire(doc, note, agent, "reference", { slot: "identity" });
  assert.equal(doc.edges.length, 3, "the same source and slot does not duplicate");
  assert.equal(matchesWire(doc.edges[0], doc.edges[2]), false);
  const legacy = newEdge(note.id, agent.id, "reference");
  assert.equal(effectiveReferenceSlot(note, legacy), "inject");
  assert.equal(isInjectReference(note, legacy), true);
  assert.equal(isInjectReference(note, doc.edges[0]), false);
  assert.equal(isInjectReference(note, { ...legacy, kind: "continuation", trigger: "off" }), true);
});

test("explicit drop slots use Host-compatible rules and task never becomes a reference slot", () => {
  const note = newNode("note", 0, 0), agent = newNode("agent", 500, 0);
  assert.equal(checkDraggedWire(note, agent, "reference", { slot: "identity" }, "in", []).ok, true);
  assert.equal(checkDraggedWire(note, agent, "reference", { slot: "tool" }, "in", []).ok, false);
  assert.equal(slotAccepts(note, "skill"), true);
  assert.equal(slotAccepts(note, "task"), false);
});

test("slot order changes atomically without touching other slots or task wires", () => {
  const a = newNode("note", 0, 0), b = newNode("note", 0, 200), agent = newNode("agent", 500, 0);
  const first = { ...newEdge(a.id, agent.id, "reference"), slot: "context" as const },
    second = { ...newEdge(b.id, agent.id, "reference"), slot: "context" as const },
    identity = { ...newEdge(a.id, agent.id, "reference"), slot: "identity" as const },
    task = newEdge(a.id, agent.id, "continuation");
  const doc = { ...emptyDocument(), nodes: [a, b, agent], edges: [first, second, identity, task] };
  const before = structuredClone(doc);
  reorderSlotEdges(doc, agent.id, "context", second.id, first.id);
  assert.deepEqual(slotEdges(doc, agent.id, "context").map(edge => edge.id), [second.id, first.id]);
  assert.deepEqual(slotEdges(doc, agent.id, "task").map(edge => edge.id), [task.id]);
  assert.equal(identity.slotOrder, undefined);
  assert.deepEqual(before.nodes, doc.nodes);
  reorderSlotEdges(doc, agent.id, "context", second.id);
  assert.deepEqual(slotEdges(doc, agent.id, "context").map(edge => edge.id), [first.id, second.id]);
});

test("empty Agent slot floats preserve card boxes and reference endpoints and stay out of LOD/collapsed nodes", () => {
  const agent = newNode("agent", 500, 200), doc = { ...emptyDocument(), nodes: [agent] };
  const before = structuredClone(doc), box = nodeBox(agent), point = endpoint(doc, agent.id, "reference", "in");
  const layout = agentSlotLayout(doc, agent.id, 1, false, () => true)!;
  assert.ok(layout);
  assert.deepEqual(layout.portPoint, { x: point.x, y: point.y });
  assert.deepEqual(nodeBox(agent), box);
  assert.deepEqual(doc, before);
  assert.equal(agentSlotLayout(doc, agent.id, 1, true, () => true), null);
  assert.equal(agentSlotLayout(doc, agent.id, 1, false, () => false), null);
});

test("slot panel presents all rows, sources, native preview action and only valid drop targets", (t) => {
  jsx(t);
  const note = { ...newNode("note", 0, 0), text: "Identity details" }, agent = newNode("agent", 500, 200);
  const edge = { ...newEdge(note.id, agent.id, "reference"), slot: "context" as const };
  const doc = { ...emptyDocument(), nodes: [note, agent], edges: [edge] };
  const layout = agentSlotLayout(doc, agent.id, 1, false, () => true)!;
  const markup = renderToStaticMarkup(React.createElement(AgentSlotPanel, {
    layout, doc, snapshot: null, bridge: {} as never, connecting: null,
    edit() {}, open() {}, close() {}, inspect() {},
  }));
  for (const name of ["Identity", "Live context", "Message attachment", "Skills", "Tools", "Checks", "Task"]) assert.match(markup, new RegExp(name));
  assert.match(markup, /Prompt preview/);
  assert.match(markup, /data-agent-slot="identity"/);
  assert.match(markup, /data-agent-slot="skill"/);
  assert.match(markup, /data-agent-slot="check"/);
  assert.doesNotMatch(markup, /data-agent-slot="task"/);
  assert.match(markup, /Disconnect reference/);
  assert.match(markup, /Update each step/);
  assert.equal(wireInk({ edge, evState: "slot-identity" }).color, "violet");
});
