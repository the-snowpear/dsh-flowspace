import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { emptyDocument, newFlowNode, newNode } from "../src/core/document.ts";
import { portsOf } from "../src/core/nodes/registry.ts";
import { addWire } from "../src/client/canvas/canvasGraphOps.ts";
import { agentSlotLayout, hasSlotPanel, slotAccepts, slotEdges } from "../src/client/canvas/agentSlotLayout.ts";
import { AgentSlotPanel } from "../src/client/canvas/AgentSlotPanel.tsx";
import { LoadoutCompact, LoadoutFields } from "../src/client/nodes/LoadoutView.tsx";
import { AgentCheckResults } from "../src/client/nodes/AgentCheckResults.tsx";
import { viewOf } from "../src/client/nodes/index.ts";
import { setLanguage } from "../src/client/i18n.ts";
import type { RunStep } from "../src/types.ts";
function jsx(t: TestContext) {
  const globals = globalThis as typeof globalThis & { React?: typeof React };
  const previous = globals.React; globals.React = React; setLanguage("en");
  t.after(() => { setLanguage("zh"); if (previous) globals.React = previous; else delete globals.React; });
}

test("loadout is a reusable slot target with no execution ports", (t) => {
  jsx(t);
  const note = newNode("note", 0, 0), loadout = newFlowNode("flowspace/loadout", 400, 0), agent = newNode("agent", 800, 0);
  const doc = { ...emptyDocument(), nodes: [note, loadout, agent] };
  assert.equal(hasSlotPanel(loadout), true);
  assert.equal(portsOf(loadout).every(port => port.role === "reference"), true);
  addWire(doc, note, loadout, "reference");
  addWire(doc, note, loadout, "reference", { slot: "skill" });
  addWire(doc, loadout, agent, "reference");
  assert.equal(doc.edges.length, 3);
  assert.equal(doc.edges[0].slot, "context");
  assert.equal(slotEdges(doc, loadout.id, "skill").length, 1);
  assert.ok(agentSlotLayout(doc, loadout.id, 1, false, () => true));
  const view = viewOf(loadout.flowType);
  assert.equal(view.Compact, LoadoutCompact);
  const compact = renderToStaticMarkup(React.createElement(LoadoutCompact, { node: loadout, doc, snapshot: null, bridge: {} as never }));
  assert.match(compact, /2 sources equipped/);
  const layout = agentSlotLayout(doc, loadout.id, 1, false, () => true)!;
  const panel = renderToStaticMarkup(React.createElement(AgentSlotPanel, { layout, doc, snapshot: null, bridge: {} as never,
    connecting: null, edit() {}, open() {}, close() {}, inspect() {} }));
  assert.match(panel, /Loadout/);
  assert.match(panel, /data-agent-slot="skill"/);
  assert.match(panel, /data-agent-slot="check"/);
  assert.doesNotMatch(panel, /Prompt preview|data-agent-slot="task"/);
  const fields = renderToStaticMarkup(React.createElement(LoadoutFields, { nodeId: loadout.id, doc, editEdge() {}, disconnect() {} }));
  assert.match(fields, /Order in slot/);
  assert.match(fields, /Incoming references define this loadout/);
});

test("skill and check drop targets use the appropriate sources and new rule ports remain visible", () => {
  const note = newNode("note", 0, 0), file = { ...newNode("file", 0, 0), text: "guide.md" };
  assert.equal(slotAccepts(note, "skill"), true);
  assert.equal(slotAccepts(file, "skill"), true);
  assert.equal(slotAccepts(note, "check"), false);
  const condition = newFlowNode("flowspace/condition", 0, 0);
  const check = portsOf(condition).find(port => port.purpose === "check");
  assert.ok(check);
  assert.equal(slotAccepts(condition, "check", check.id), true);
  const filter = newFlowNode("flowspace/filter", 0, 0);
  assert.ok(portsOf(filter).some(port => port.role === "reference" && port.direction === "out"));
  assert.equal(portsOf({ ...filter, config: { ...filter.config, mode: "ai" } }).some(port => port.role === "reference" && port.direction === "out"), false);
});

test("completion check results distinguish retries, errors and the retry limit without raw HTML", (t) => {
  jsx(t);
  const checkNode = { ...newFlowNode("flowspace/condition", 0, 0), title: "Acceptance" };
  const step: RunStep = { id: "step", nodeId: "agent", requestId: "r", state: "completed", iteration: 1,
    task: "", sources: [], createdAt: 1, checkLimitReached: true, checks: [
      { nodeId: checkNode.id, edgeId: "edge", round: 1, ok: false, feedback: "<fix output>", at: 1 },
      { nodeId: checkNode.id, edgeId: "edge", round: 2, ok: false, error: "Service unavailable", at: 2 },
      { nodeId: checkNode.id, edgeId: "edge", round: 3, ok: true, at: 3 },
    ] };
  const markup = renderToStaticMarkup(React.createElement(AgentCheckResults, { step, nodes: [checkNode] }));
  assert.match(markup, /Completion checks/);
  assert.match(markup, /Retry limit reached/);
  assert.match(markup, /Returned for revision/);
  assert.match(markup, /Check error/);
  assert.match(markup, /Passed/);
  assert.match(markup, /&lt;fix output&gt;/);
  assert.equal(renderToStaticMarkup(React.createElement(AgentCheckResults, {})), "");
});
