import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { z } from "zod";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { cycleEdgesOf, setCycleMaxRounds } from "../src/core/graph.ts";
import { registerDescriptor } from "../src/core/nodes/registry.ts";
import { addNodeMention, wirePortIds } from "../src/client/canvas/canvasGraphOps.ts";
import { portY } from "../src/client/geometry.ts";
import { setLanguage } from "../src/client/i18n.ts";
import { EdgeLogicForm } from "../src/client/nodes/ConfigForm.tsx";
import { edgeLabels } from "../src/client/nodes/edgeLabels.ts";
import { InspectorEdgeSection } from "../src/client/surfaces/InspectorEdgeSection.tsx";
import { formatStepTelemetrySummary } from "../src/client/surfaces/formatters.ts";
import type { FlowEdge, FlowNode, FlowspaceDocument, FlowspaceSnapshot, RunStep } from "../src/types.ts";

function setup(t: TestContext) {
  const globals = globalThis as typeof globalThis & { React?: typeof React };
  const previous = globals.React;
  globals.React = React;
  setLanguage("en");
  t.after(() => { setLanguage("zh"); if (previous) globals.React = previous; else delete globals.React; });
}

function elements(node: React.ReactNode): React.ReactElement<any>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!React.isValidElement(node)) return [];
  return [node, ...elements((node.props as { children?: React.ReactNode }).children)];
}

function inspector(doc: FlowspaceDocument, edge: FlowEdge, edit = (_id: string, _patch: Partial<FlowEdge>) => {}, snapshot: FlowspaceSnapshot | null = null) {
  return InspectorEdgeSection({ doc, selectedEdge: edge, snapshot, onEditEdge: edit,
    titleOf: id => doc.nodes.find(node => node.id === id)?.title ?? id,
    triggerExtendLoop() {}, onDeleteSelection() {}, onReleaseToken() {} });
}

test("Step 1: Agent and material mentions reuse reference wires without creating inactive continuation", () => {
  const doc = emptyDocument();
  const agent = newNode("agent", 0, 0, "Reviewer"), note = newNode("note", 0, 0, "Criteria"), target = newNode("agent", 400, 0);
  doc.nodes = [agent, note, target];
  const continuation = newEdge(agent.id, target.id, "continuation");
  doc.edges = [continuation];
  addNodeMention(doc, agent, target);
  addNodeMention(doc, agent, target);
  addNodeMention(doc, note, target);
  assert.deepEqual(doc.edges.map(edge => edge.kind), ["continuation", "reference", "reference"]);
  assert.equal(continuation.trigger, "auto");
  assert.match(target.draft, /@Reviewer.*@Criteria/);
  assert.equal(target.task, target.draft);
});

test("Step 1: Agent error socket is selectable and exactly 24px below continuation in both LODs", () => {
  const node = newNode("agent", 0, 0);
  assert.deepEqual(wirePortIds(node, "continuation", "out"), ["out", "error"]);
  assert.deepEqual(wirePortIds(node, "continuation", "in"), ["in"]);
  for (const compact of [false, true]) {
    assert.equal(portY(node, "continuation", compact, "error", 0, undefined, "out") -
      portY(node, "continuation", compact, "out", 0, undefined, "out"), 24);
  }
});

test("Step 1: loop limits update exactly one SCC, excluding bridges, separate cycles and inactive edges", () => {
  const edge = (source: string, target: string, trigger: FlowEdge["trigger"] = "auto") => ({ ...newEdge(source, target, "continuation"), trigger });
  const a = edge("a", "b"), b = edge("b", "c"), c = edge("c", "a"), bridge = edge("c", "d");
  const d = edge("d", "e"), e = edge("e", "d"), off = edge("a", "b", "off"), self = edge("x", "x");
  const all = [a, b, c, bridge, d, e, off, self];
  assert.deepEqual(cycleEdgesOf(all), new Set([a.id, b.id, c.id, d.id, e.id, self.id]));
  assert.deepEqual(cycleEdgesOf(all, bridge.id), new Set());
  setCycleMaxRounds(all, b.id, 7);
  assert.deepEqual([a.maxRounds, b.maxRounds, c.maxRounds], [7, 7, 7]);
  assert.ok([bridge, d, e, off, self].every(candidate => candidate.maxRounds === 3));
});

test("Step 1: continuation inspector limits trigger choices and hides inapplicable modes", t => {
  setup(t);
  const doc = emptyDocument();
  const source = newNode("agent", 0, 0), target = newNode("agent", 400, 0);
  doc.nodes = [source, target];
  const edge = newEdge(source.id, target.id, "continuation");
  doc.edges = [edge];
  const edits: Partial<FlowEdge>[] = [];
  let tree = inspector(doc, edge, (_id, patch) => edits.push(patch));
  const choice = elements(tree).find(element => element.props.className === "choice-buttons")!;
  const triggers = elements(choice.props.children).filter(element => element.type === "button");
  assert.deepEqual(triggers.map(button => button.props.children), ["Automatic", "Confirm first"]);
  triggers[1].props.onClick();
  assert.deepEqual(edits.pop(), { trigger: "confirm" });
  assert.equal(elements(tree).filter(element => element.props.className === "mode-options")[0].props.children.length, 3);
  assert.doesNotMatch(renderToStaticMarkup(tree), /id="fs-edge-rounds"/);
  target.sessionId = "already-bound";
  tree = inspector(doc, edge);
  assert.equal(elements(tree).filter(element => element.props.className === "mode-options")[0].props.children.length, 2);
  const advanced = elements(tree).find(element => element.type === "details" && elements(element.props.children).some(child => child.type === EdgeLogicForm));
  assert.ok(advanced);
  assert.equal(advanced.props.open, undefined, "advanced controls start collapsed");
  const flow = newFlowNode("flowspace/notice", 800, 0);
  doc.nodes.push(flow);
  edge.source = flow.id;
  assert.equal(elements(inspector(doc, edge)).some(element => element.props.className === "mode-options"), false);
});

test("Step 1: container delivery hides mode, output negotiation, loop and advanced settings", t => {
  setup(t);
  const doc = emptyDocument();
  const source = newNode("agent", 0, 0), board = newNode("board", 400, 0);
  doc.nodes = [source, board];
  const edge = newEdge(source.id, board.id, "continuation");
  edge.emitMode = "stream";
  doc.edges = [edge, newEdge(board.id, source.id, "continuation")];
  const tree = inspector(doc, edge);
  assert.ok(!elements(tree).some(element => element.props.className === "mode-options" || element.type === EdgeLogicForm ||
    element.props.id === "fs-edge-rounds" || element.props.id === "fs-edge-emit-mode"));
  const markup = renderToStaticMarkup(tree);
  assert.match(markup, /One card per line/);
  assert.equal(edgeLabels(edge, source, board).type, "One card per line");
  assert.equal(edgeLabels({ ...edge, delivery: { mode: "paragraph" } }, source, board).type, "One card for the full text");
  assert.equal(edgeLabels({ ...edge, target: "note" }, source, newNode("note", 0, 0)).type, "Replace");
});

test("Step 1: structured Agent labels name flow_emit and keep mode selection out of the inspector", t => {
  setup(t);
  const doc = emptyDocument();
  const source = newNode("agent", 0, 0), list = newFlowNode("flowspace/fanout", 400, 0);
  doc.nodes = [source, list];
  const edge = { ...newEdge(source.id, list.id, "continuation"), emitMode: "stream" as const };
  doc.edges = [edge];
  assert.equal(edgeLabels(edge, source, list).type, "List (flow_emit) · Streaming");
  assert.equal(edgeLabels(edge, source, list).list, false, "preview counts must not replace the flow_emit label");
  assert.ok(!elements(inspector(doc, edge)).some(element => element.props.className === "mode-options"));
  t.after(registerDescriptor({ flowType: "test/record-input", version: 1, family: "data", titleKey: "flow_data_record", descKey: "flow_node",
    icon: "braces", configSchema: z.object({}), defaultConfig: {}, capabilities: {}, quickCreate: {}, experimental: true,
    ports: () => [{ id: "in", role: "continuation", direction: "in", dataType: "record" }] }));
  const record = newFlowNode("test/record-input", 400, 0);
  assert.equal(edgeLabels({ ...edge, target: record.id, emitMode: "end" }, source, record).type, "Record (flow_emit)");
});

test("Step 1: cyclic edge inspector displays editable loop rounds and maxTimes explains hard truncation", t => {
  setup(t);
  const doc = emptyDocument();
  const a = newNode("agent", 0, 0), b = newNode("agent", 400, 0);
  doc.nodes = [a, b];
  const edge = newEdge(a.id, b.id, "continuation");
  doc.edges = [edge, newEdge(b.id, a.id, "continuation")];
  const changes: Partial<FlowEdge>[] = [];
  const tree = inspector(doc, edge, (_id, patch) => changes.push(patch));
  const field = elements(tree).find(element => element.type === "input" && element.props.id === "fs-edge-rounds")!;
  field.props.onChange({ target: { value: "6" } });
  assert.deepEqual(changes, [{ maxRounds: 6 }]);
  const form = EdgeLogicForm({ edge, apply() {} });
  assert.match(renderToStaticMarkup(form), /Per-edge hard limit: silently stops at this count/);
});

test("Step 1: merged input metadata is visible in edge inspection and node run summaries", t => {
  setup(t);
  const doc = emptyDocument();
  const source = newNode("agent", 0, 0), target = newNode("agent", 400, 0);
  doc.nodes = [source, target];
  const edge = newEdge(source.id, target.id, "continuation");
  doc.edges = [edge];
  const snapshotSource = { id: "packet", sourceNodeId: source.id, kind: "text" as const, title: "Merged", text: "A\n\nB", capturedAt: 1,
    meta: { mergedCount: 2 } };
  const step: RunStep = { id: "step", requestId: "request", nodeId: source.id, task: "", state: "completed", iteration: 1,
    createdAt: 1, sources: [], portOutputs: { out: snapshotSource } };
  const snapshot: FlowspaceSnapshot = { document: doc, live: [], pendingItems: [], runs: [{ id: "run", state: "completed", title: "Run", createdAt: 1,
    origin: "canvas", scope: null, roots: [source.id], participants: [source.id, target.id], graph: doc, notes: [], steps: [step],
    tokens: [{ id: "token", edgeId: edge.id, stepId: step.id, source: snapshotSource, ready: true, consumed: true, dismissed: false, boundary: false }] }] };
  assert.match(formatStepTelemetrySummary(step), /Merged 2 inputs/);
  assert.match(renderToStaticMarkup(inspector(doc, edge, undefined, snapshot)), /Merged 2 inputs/);
});
