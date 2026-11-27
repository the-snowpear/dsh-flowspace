import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { expandAgentReferences } from "../src/core/agentSlots.ts";
import { addNodeMention, addWire, connectCanvasNodes } from "../src/client/canvas/canvasGraphOps.ts";
import { agentAssembly, agentSlotLayout, agentSlotPreviewKey, slotAccepts, slotEdges, slotReferenceReady } from "../src/client/canvas/agentSlotLayout.ts";
import { AgentSlotPanel } from "../src/client/canvas/AgentSlotPanel.tsx";
import { AgentNodeBody, type AgentNodeBodyProps } from "../src/client/canvas/cards/AgentNodeBody.tsx";
import { renderBasicNodeFullBody, type BasicNodeFullBodyProps } from "../src/client/canvas/cards/BasicNodeBodies.tsx";
import { AgentCheckResults } from "../src/client/nodes/AgentCheckResults.tsx";
import { InspectorEdgeSection } from "../src/client/surfaces/InspectorEdgeSection.tsx";
import { setLanguage } from "../src/client/i18n.ts";
import type { MenuItem } from "../src/client/ui/ContextMenu.tsx";
import type { AgentPromptPreview, FlowEdge, FlowNode, FlowspaceDocument, FlowspaceSnapshot, RunStep } from "../src/types.ts";

function setup(t: TestContext) {
  const globals = globalThis as typeof globalThis & { React?: typeof React };
  const previous = globals.React;
  globals.React = React; setLanguage("en");
  t.after(() => { setLanguage("zh"); if (previous) globals.React = previous; else delete globals.React; });
}
function elements(node: React.ReactNode): React.ReactElement<any>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!React.isValidElement(node)) return [];
  return [node, ...elements((node.props as { children?: React.ReactNode }).children)];
}
function body(doc: FlowspaceDocument, node: FlowNode, overrides: Partial<AgentNodeBodyProps> = {}) {
  return AgentNodeBody({ node, placement: "canvas", docSettings: doc.settings, snapshot: null,
    nodesById: new Map(doc.nodes.map(node => [node.id, node])), crewNodes: [], workspaces: [], projectStructures: [], activeWorkspaceId: "",
    bridge: {} as never, cardActions: {} as never, state: "draft", live: undefined, nodeSteps: [], waitingGates: [],
    incomingRefs: doc.edges.filter(edge => edge.target === node.id && edge.kind === "reference"), references: agentAssembly(doc, node.id).references,
    hasForkInbound: false, hasActiveInboundContinuation: false, latestOutput: "", isTeam: false, staffed: new Set(), teamSlots: [],
    rowChildren: 0, modelRoutes: [], ui: undefined, emissionReminder: null, openTeam() {}, reportError(error) { throw error; },
    renderConversation() { return null; }, onPresenceChange() {}, setEditingNodeId() {}, setPaletteDialog() {}, setPayloadPeek() {}, setQuoteState() {},
    ...overrides });
}
function panel(doc: FlowspaceDocument, node: FlowNode) {
  return React.createElement(AgentSlotPanel, { layout: agentSlotLayout(doc, node.id, 1, false, () => true)!, doc,
    snapshot: null, bridge: {} as never, connecting: null, edit() {}, open() {}, close() {}, inspect() {} });
}
function inspector(doc: FlowspaceDocument, edge: FlowEdge, edit = (_id: string, _patch: Partial<FlowEdge>) => {}) {
  return InspectorEdgeSection({ doc, snapshot: null, selectedEdge: edge, onEditEdge: edit,
    titleOf: id => doc.nodes.find(node => node.id === id)?.title ?? id, triggerExtendLoop() {}, onDeleteSelection() {}, onReleaseToken() {} });
}

test("Step 2: drag connections and mentions use the same natural source slots and never insert a display", () => {
  const source = newNode("agent", 0, 0), target = newNode("agent", 400, 0), file = newNode("file", 0, 300),
    changes = newNode("changes", 0, 600), terminal = newNode("terminal", 0, 900), note = newNode("note", 0, 1200);
  const doc = { ...emptyDocument(), nodes: [source, target, file, changes, terminal, note] };
  connectCanvasNodes(doc, [source.id, file.id, changes.id, terminal.id], [target.id], "reference");
  addNodeMention(doc, note, target);
  addNodeMention(doc, source, target);
  assert.equal(doc.nodes.length, 6);
  assert.deepEqual(doc.edges.map(edge => edge.slot), ["inject", "inject", "inject", "inject", "context"]);
  assert.ok(doc.edges.every(edge => edge.kind === "reference" && edge.target === target.id));
  connectCanvasNodes(doc, [source.id], [target.id], "reference", { slot: "identity" });
  assert.equal(doc.edges.at(-1)!.source, source.id);
  assert.equal(doc.edges.at(-1)!.slot, "identity");
});

test("Step 2: tainted sources cannot be advertised as identity or skill drop targets", () => {
  const source = { ...newNode("note", 0, 0), taint: "untrusted" as const };
  assert.equal(slotAccepts(source, "identity"), false);
  assert.equal(slotAccepts(source, "skill"), false);
  assert.equal(slotAccepts(source, "context"), true);
  assert.equal(slotAccepts(source, "inject"), true);
});

test("Step 2: Agent card and assembly panel render all six expanded slots plus the mounted loadout", t => {
  setup(t);
  const node = newNode("agent", 800, 0), loadout = { ...newFlowNode("flowspace/loadout", 400, 0), title: "Writing kit" };
  const identity = newNode("note", 0, 0, "Voice"), context = newNode("note", 0, 200, "Context"),
    attachment = newNode("file", 0, 400, "Report"), skill = newNode("note", 0, 600, "Style guide"),
    tool = newFlowNode("flowspace/exec-terminal", 0, 800), check = newFlowNode("flowspace/condition", 0, 1000);
  const doc = { ...emptyDocument(), nodes: [node, loadout, identity, context, attachment, skill, tool, check] };
  const ref = (source: FlowNode, slot: FlowEdge["slot"], target = node, sourcePort?: string) => {
    doc.edges.push({ ...newEdge(source.id, target.id, "reference"), slot, sourcePort });
  };
  ref(identity, "identity"); ref(context, "context", loadout); ref(attachment, "inject"); ref(skill, "skill");
  ref(tool, "tool"); ref(check, "check", node, "check"); ref(loadout, undefined);
  const tree = body(doc, node), markup = renderToStaticMarkup(tree), panelMarkup = renderToStaticMarkup(panel(doc, node));
  const references = agentAssembly(doc, node.id).references;
  for (const reference of references) {
    assert.ok(markup.includes('data-reference-edge="' + reference.edge.id.replaceAll('"', "&quot;") + '"'));
    assert.ok(panelMarkup.includes('data-reference-edge="' + reference.edge.id.replaceAll('"', "&quot;") + '"'));
  }
  for (const slot of ["identity", "context", "inject", "skill", "tool", "check"])
    assert.match(markup, new RegExp('data-reference-slot="' + slot + '"'));
  assert.match(markup, /data-reference-slot="loadout"/);
  assert.match(markup, /From: Writing kit/);
  assert.match(panelMarkup, /Mounted loadouts|Read-only override|From: Writing kit/);
  assert.equal(slotEdges(doc, node.id, "inject").some(edge => edge.source === loadout.id), false);
});

test("Step 2: direct capsule menus change slots and refresh policy, rearm attachments and open assembly/inspector", t => {
  setup(t);
  const node = newNode("agent", 400, 0), source = newNode("note", 0, 0), attachment = newNode("file", 0, 200);
  const context = { ...newEdge(source.id, node.id, "reference"), slot: "context" as const },
    inject = { ...newEdge(attachment.id, node.id, "reference"), slot: "inject" as const, sentVersion: "v1" };
  const doc = { ...emptyDocument(), nodes: [node, source, attachment], edges: [context, inject] };
  let menu: MenuItem[] = [], inspected = "", opened = "";
  const edits: Partial<FlowEdge>[] = [];
  const tree = body(doc, node, { cardActions: { openAnchoredMenu(_anchor, items) { menu = items; }, editEdge(_id, patch) { edits.push(patch); },
    edit(change) { change(doc); }, inspectEdge(id) { inspected = id; }, openInputHub(id) { opened = id; } } as AgentNodeBodyProps["cardActions"] });
  const click = (id: string) => elements(tree).find(element => element.props["data-reference-edge"] === id)!.props.onClick({
    currentTarget: { getBoundingClientRect: () => ({ left: 10, bottom: 20 }) } });
  click(context.id);
  menu.find(item => item.label === "Identity")!.fn!();
  menu.find(item => item.label === "Pin for this turn")!.fn!();
  menu.find(item => item.label === "Inspect")!.fn!();
  assert.deepEqual(edits, [{ slot: "identity", slotOrder: 0 }, { slotPin: "turn" }]);
  assert.equal(inspected, context.id);
  click(inject.id);
  menu.find(item => item.icon === "refresh")!.fn!();
  assert.equal(inject.sentVersion, "");
  elements(tree).find(element => element.props.className === "fs-assembly-open")!.props.onClick();
  assert.equal(opened, node.id);
});

test("Step 2: loadout panel separates mounts and inspector toggles read-only without offering a mount slot", t => {
  setup(t);
  const node = newNode("agent", 800, 0), loadout = newFlowNode("flowspace/loadout", 400, 0), source = newNode("board", 0, 0, "Editorial");
  const mount = { ...newEdge(loadout.id, node.id, "reference"), readOnlyOverride: true };
  const doc = { ...emptyDocument(), nodes: [node, loadout, source], edges: [
    { ...newEdge(source.id, loadout.id, "reference"), slot: "context" as const, permission: "edit" as const }, mount] };
  const changes: Partial<FlowEdge>[] = [];
  const tree = inspector(doc, mount, (_id, patch) => changes.push(patch));
  const markup = renderToStaticMarkup(tree);
  assert.match(markup, /Read-only override|Editorial|Live context/);
  assert.ok(!elements(tree).some(element => element.type === "select" && element.props.value === "inject"));
  elements(tree).find(element => element.props.role === "switch" && element.props["aria-label"] === "Read-only override")!.props.onClick();
  assert.deepEqual(changes, [{ readOnlyOverride: false }]);
  const panelMarkup = renderToStaticMarkup(panel(doc, node));
  assert.match(panelMarkup, /data-loadout-mount=/);
  assert.match(panelMarkup, /From:/);
  assert.doesNotMatch(panelMarkup, /class="fs-slot-select"/);
});

test("Step 2: prompt refresh fingerprints include nested equipment source content and internal wiring", () => {
  const node = newNode("agent", 800, 0), outer = newFlowNode("flowspace/loadout", 600, 0), inner = newFlowNode("flowspace/loadout", 400, 0), source = newNode("note", 0, 0);
  const internal: FlowEdge = { ...newEdge(source.id, inner.id, "reference"), slot: "context" };
  const doc = { ...emptyDocument(), nodes: [node, outer, inner, source], edges: [internal,
    newEdge(inner.id, outer.id, "reference"), newEdge(outer.id, node.id, "reference")] };
  const first = agentSlotPreviewKey(doc, node.id, null);
  source.text = "Updated background";
  const second = agentSlotPreviewKey(doc, node.id, null);
  assert.notEqual(second, first);
  internal.slotPin = "turn";
  const third = agentSlotPreviewKey(doc, node.id, null);
  assert.notEqual(third, second);
  assert.notEqual(agentSlotPreviewKey(doc, node.id, { document: doc, runs: [], live: [], sourceVersions: { [source.id]: "v2" } }), third);
});

test("Step 2: ready state matches virtual prompt sections and tools/checks do not wait for a system paragraph", () => {
  const node = newNode("agent", 800, 0), loadout = newFlowNode("flowspace/loadout", 400, 0), source = newNode("note", 0, 0),
    tool = newFlowNode("flowspace/exec-terminal", 0, 200), check = newFlowNode("flowspace/condition", 0, 400);
  const doc = { ...emptyDocument(), nodes: [node, loadout, source, tool, check], edges: [
    { ...newEdge(source.id, loadout.id, "reference"), slot: "context" as const },
    { ...newEdge(tool.id, loadout.id, "reference"), slot: "tool" as const },
    { ...newEdge(check.id, loadout.id, "reference"), slot: "check" as const, sourcePort: "check" }, newEdge(loadout.id, node.id, "reference")] };
  const references = expandAgentReferences(doc, node.id), context = references.find(reference => reference.slot === "context")!;
  const preview: AgentPromptPreview = { nodeId: node.id, draft: true, contextUpdates: 0, effectiveIdentityMode: "append", warnings: [],
    sections: [{ id: "context", title: "Background", text: "", slot: "context", edgeId: context.edge.id, tokens: 0 }] };
  assert.equal(slotReferenceReady(context, preview, null), true);
  assert.equal(slotReferenceReady(context, { ...preview, sections: [{ ...preview.sections[0], edgeId: context.originEdgeId }] }, null), false);
  assert.ok(references.filter(reference => reference.slot === "tool" || reference.slot === "check").every(reference => slotReferenceReady(reference, undefined, null)));
  doc.edges.at(-1)!.readOnlyOverride = true;
  const restricted = expandAgentReferences(doc, node.id);
  assert.equal(slotReferenceReady(restricted.find(reference => reference.slot === "tool")!, undefined, null), false);
  assert.equal(slotReferenceReady(restricted.find(reference => reference.slot === "check")!, undefined, null), true);
});

test("Step 2: check limit appears as a human todo and execution details route all three actions to the owning run", async t => {
  setup(t);
  const node = { ...newNode("agent", 400, 0), tab: "execution" as const }, check = newFlowNode("flowspace/condition", 0, 0);
  const doc = { ...emptyDocument(), nodes: [node, check] };
  const step: RunStep = { id: "step", nodeId: node.id, requestId: "request", task: "", state: "awaiting", iteration: 1, createdAt: 1,
    sources: [], checkLimitReached: true, human: { humanOnly: true, question: "Acceptance: fix output", options: ["proceed", "retry-check", "error"] },
    checks: [{ edgeId: "check-edge", nodeId: check.id, round: 2, ok: false, feedback: "fix output", at: 1 }] };
  const snapshot: FlowspaceSnapshot = { document: doc, live: [], pendingItems: [], runs: [{ id: "run", state: "waiting", title: "Run", origin: "canvas", createdAt: 1,
    scope: null, roots: [node.id], participants: [node.id], graph: doc, notes: [], tokens: [], steps: [step] }] };
  const answers: string[][] = [];
  const tree = body(doc, node, { snapshot, nodeSteps: [step], bridge: { async answerHuman(...args: string[]) { answers.push(args); } } as never });
  const markup = renderToStaticMarkup(tree);
  assert.match(markup, /Completion checks need your decision/);
  assert.match(markup, /Acceptance: fix output/);
  assert.match(markup, /Waiting for your decision/);
  const results = elements(tree).filter(element => element.type === AgentCheckResults);
  assert.equal(results.length, 2, "the card todo and execution tab both render check details");
  const controls = AgentCheckResults(results[0].props);
  for (const button of elements(controls).filter(element => element.type === "button")) button.props.onClick();
  await Promise.resolve();
  assert.deepEqual(answers, [["run", "step", "proceed"], ["run", "step", "retry-check"], ["run", "step", "error"]]);
  const noError = AgentCheckResults({ step: { ...step, human: { ...step.human!, options: ["proceed", "retry-check"] } }, answer() {} });
  assert.equal(elements(noError).filter(element => element.type === "button").length, 2);
});

test("Step 2: a display has an authored reference source that can be removed independently", () => {
  const source = newNode("agent", 0, 0), display = newNode("display", 400, 0);
  const doc = { ...emptyDocument(), nodes: [source, display] };
  addWire(doc, source, display, "reference");
  assert.equal(doc.edges.length, 1);
  assert.equal(doc.edges[0].source, source.id);
  assert.equal(doc.edges[0].target, display.id);
  assert.equal(display.sourceNodeId, undefined);
  doc.edges = [];
  assert.equal(doc.nodes.length, 2);
});

test("Step 2: display follow and reveal actions use the current reference source after replacement", t => {
  setup(t);
  const previous = newNode("agent", 0, 0), source = newNode("agent", 0, 400),
    display = { ...newNode("display", 400, 0), sourceNodeId: previous.id, text: "Captured", fixed: true };
  const doc = { ...emptyDocument(), nodes: [previous, source, display], edges: [newEdge(source.id, display.id, "reference")] };
  let revealed = "";
  const edits: Partial<FlowNode>[] = [];
  const props: BasicNodeFullBodyProps = { node: display, placement: "canvas", box: { x: 0, y: 0, w: 300, h: 300 }, doc, liveDoc: doc,
    snapshot: { document: doc, runs: [], live: [{ nodeId: source.id, sessionId: "session", running: false, output: "Replacement output", seq: 2, pendingInput: [] }] },
    nodesById: new Map(doc.nodes.map(node => [node.id, node])), outgoingEdges: [], flowRun: undefined, bridge: {} as never,
    cardActions: { editNode(_id: string, patch: Partial<FlowNode>) { edits.push(patch); }, revealNode(id: string) { revealed = id; } } as never,
    staffTeam: undefined, roleRunning: false, roleMembers: [], openRoleMember() {}, modelRoutes: [], workspaceFilesList: [], activeWorkspaceCwd: undefined,
    ui: undefined, reportError(error) { throw error; }, setFormModal() {}, setFileInputDrafts() {}, setFileModal() {}, setEditingNodeId() {} };
  const tree = renderBasicNodeFullBody(props);
  elements(tree).find(element => element.props.className === "display-mode")!.props.onClick();
  elements(tree).find(element => element.props.className === "text-button")!.props.onClick();
  assert.deepEqual(edits, [{ fixed: false, text: "Replacement output" }]);
  assert.equal(revealed, source.id);
  doc.edges = [];
  assert.equal(elements(renderBasicNodeFullBody(props)).find(element => element.props.className === "text-button")!.props.disabled, true);
});
