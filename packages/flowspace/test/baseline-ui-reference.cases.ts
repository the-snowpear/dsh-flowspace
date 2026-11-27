import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { canConnect } from "../src/core/connect.ts";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { addWire, canCreateWire, checkDraggedWire } from "../src/client/canvas/canvasGraphOps.ts";
import { QuickCreateMenu } from "../src/client/QuickCreateMenu.tsx";
import { isWaitingNodeStatus, nodeStatusOf } from "../src/client/surfaces/formatters.ts";
import { ReferenceService } from "../src/host/referenceService.ts";
import { createHostState } from "../src/host/state.ts";
import { checkGraph } from "../src/host/storage.ts";
import type { FlowspaceRun, FlowspaceSnapshot } from "../src/types.ts";

test("D: human and watch steps remain visible as waiting while awaiting a decision", () => {
  const agent = newNode("agent", 0, 0);
  const human = newFlowNode("flowspace/human-choice", 400, 0);
  const document = { ...emptyDocument(), nodes: [agent, human] };
  const run: FlowspaceRun = {
    id: "waiting", title: "Waiting", origin: "canvas", state: "waiting", createdAt: 1,
    scope: null, roots: [agent.id], participants: [agent.id, human.id],
    graph: { nodes: document.nodes, edges: [] }, tokens: [], notes: [],
    steps: document.nodes.map((node) => ({
      id: node.id, nodeId: node.id, requestId: node.id, state: "awaiting", iteration: 1,
      task: "", sources: [], createdAt: 1,
    })),
  };
  const snapshot: FlowspaceSnapshot = { document, runs: [run], live: [], pendingItems: [] };
  for (const node of document.nodes) {
    assert.equal(nodeStatusOf(snapshot, node.id), "awaiting");
    assert.equal(isWaitingNodeStatus(nodeStatusOf(snapshot, node.id)), true);
  }
  assert.equal(isWaitingNodeStatus("waiting"), true);
  assert.equal(isWaitingNodeStatus("input"), true);
  assert.equal(isWaitingNodeStatus("completed"), false);
  assert.equal(isWaitingNodeStatus("running"), false);
});

test("H: tool references only offer Agent targets while legacy connections still load", (t) => {
  // tsx uses classic JSX in tests; production builds use the automatic JSX runtime.
  const globals = globalThis as typeof globalThis & { React?: typeof React };
  const previousReact = globals.React;
  globals.React = React;
  t.after(() => {
    if (previousReact) globals.React = previousReact;
    else delete globals.React;
  });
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
    const markup = renderToStaticMarkup(React.createElement(QuickCreateMenu, {
      anchor: { x: 0, y: 0 }, doc,
      wireContext: { portKind: "reference", direction: "out", portId: "out", sourceNode: source },
      onSelect() {}, onClose() {},
    }));
    assert.match(markup, /ref-out-agent/);
    assert.doesNotMatch(markup, /ref-out-follow|ref-out-pinned|flowspace[/]split/);
  }
});

test("H: operation references mount tools without adding an empty context capsule", async () => {
  const state = createHostState();
  const target = { ...newNode("agent", 400, 0), sessionId: "target" };
  const terminal = newFlowNode("flowspace/exec-terminal", 0, 0);
  const git = newFlowNode("flowspace/exec-git", 0, 400);
  const note = { ...newNode("note", 0, 800), text: "Context to keep" };
  const continuation = { ...newEdge(terminal.id, target.id, "continuation"), trigger: "off" as const };
  state.doc.nodes = [terminal, git, note, target];
  state.doc.edges = [
    newEdge(terminal.id, target.id, "reference"), newEdge(git.id, target.id, "reference"),
    newEdge(note.id, target.id, "reference"), continuation,
  ];
  const called: string[] = [];
  const service = new ReferenceService({
    state,
    runtime: { hydrateContent: async (source: unknown) => source, reference: async (source: typeof note) => {
      called.push(source.id);
      return { id: source.id, kind: "text", sourceNodeId: source.id, title: source.title,
        text: source.text, capturedAt: 1 };
    } } as never,
    ctx: {} as never, variables: {} as never, operations: {} as never, teams: {} as never,
    scheduler: {} as never, resolveWorkspaceRoot: () => ".", persist: async () => {}, publish() {},
  });
  try {
    const entries = await service.prepareReferences(target.sessionId);
    assert.deepEqual(called, [note.id, terminal.id]);
    assert.deepEqual(entries.map((entry) => entry.edgeId), [state.doc.edges[2].id, continuation.id]);
    assert.equal(state.doc.edges[0].currentVersion, undefined);
    assert.equal(state.doc.edges[1].currentVersion, undefined);
  } finally {
    service.dispose();
  }
});
