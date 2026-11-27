import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { emptyDocument, newFlowNode, newNode } from "../src/core/document.ts";
import { parsePackManifest, registerPackManifest } from "../src/core/nodes/catalog.ts";
import { setLanguage } from "../src/client/i18n.ts";
import { viewOf } from "../src/client/nodes/index.ts";
import { FlowShell, type FlowShellProps } from "../src/client/nodes/FlowShell.tsx";
import { OperationFull } from "../src/client/nodes/OperationView.tsx";
import { HumanFull, HumanChoiceFull } from "../src/client/nodes/InteractionViews.tsx";
import { HumanApproval } from "../src/client/nodes/judge/HumanApproval.tsx";
import { useCanvasActions, type UseCanvasActionsOptions } from "../src/client/canvas/useCanvasActions.ts";
import { CanvasRouteSurfaces } from "../src/client/canvas/CanvasChrome.tsx";
import { ViewportCard } from "../src/client/canvas/ViewportCard.tsx";
import { ActivitySurface } from "../src/client/surfaces/ActivitySurface.tsx";
import { RunOverviewDock } from "../src/client/surfaces/RunOverviewDock.tsx";
import { summarizeRunSteps } from "../src/client/surfaces/RunWidgets.tsx";
import type { CanvasSnapshot, FlowNode, FlowspaceDocument, FlowspaceRun, FlowspaceSnapshot, RunStep } from "../src/types.ts";

function jsx(t: TestContext) {
  const globals = globalThis as typeof globalThis & { React?: typeof React };
  const previous = globals.React;
  globals.React = React;
  setLanguage("en");
  t.after(() => { setLanguage("zh"); if (previous) globals.React = previous; else delete globals.React; });
}

function waitingRun(node: FlowNode): FlowspaceRun {
  const step: RunStep = {
    id: "step", nodeId: node.id, requestId: "request", state: "awaiting", iteration: 1,
    task: "", sources: [], createdAt: 1,
    human: { operation: true, question: "Approve this execution", options: ["execute", "reject"] },
    executionApproval: { hash: "execution", approved: false, reason: "agent-authored" },
  };
  return { id: "run", title: "Run", origin: "canvas", state: "waiting", createdAt: 1,
    scope: null, roots: [node.id], participants: [node.id], graph: { nodes: [node], edges: [] },
    steps: [step], tokens: [], notes: [] };
}

function descendants(node: React.ReactNode): React.ReactElement[] {
  if (Array.isArray(node)) return node.flatMap(descendants);
  if (!React.isValidElement(node)) return [];
  return [node, ...descendants((node.props as { children?: React.ReactNode }).children)];
}

test("FlowShell renders execution approvals for assign, variable, custom packs and external triggers", async (t) => {
  jsx(t);
  for (const fixture of ["demo.keyword-router", "demo.feed-trigger"]) {
    const manifest = parsePackManifest(JSON.parse(await readFile(new URL(`./fixtures/packs/${fixture}/pack.json`, import.meta.url), "utf8")));
    t.after(registerPackManifest(manifest));
  }
  for (const flowType of ["flowspace/assign", "flowspace/variable", "demo.keyword-router/route", "demo.feed-trigger/new-item"]) {
    const node = newFlowNode(flowType, 0, 0), run = waitingRun(node);
    const doc = { ...emptyDocument(), nodes: [node] };
    const markup = renderToStaticMarkup(React.createElement(viewOf(flowType).Full, { node, run, doc, snapshot: null, bridge: {} as never }));
    assert.equal(markup.match(/class="fs-human-approval approval-box"/g)?.length, 1, flowType);
    assert.match(markup, />Reject<\/button>/, flowType);
    assert.doesNotMatch(markup, />Skip<\/button>/, flowType);
    assert.match(markup, /fs-flow-extra-inner[^]*?fs-human-approval/, flowType);
  }
});

test("operation and human views render the operation approval exactly once", (t) => {
  jsx(t);
  for (const [flowType, View] of [["flowspace/exec-terminal", OperationFull], ["flowspace/human-form", HumanFull]] as const) {
    const node = newFlowNode(flowType, 0, 0), run = waitingRun(node);
    const markup = renderToStaticMarkup(React.createElement(View, { node, run, doc: emptyDocument(), snapshot: null, bridge: {} as never }));
    assert.equal(markup.match(/class="fs-human-approval approval-box"/g)?.length, 1, flowType);
  }
  const node = newFlowNode("flowspace/assign", 0, 0), run = waitingRun(node);
  run.steps[0].executionApproval = undefined;
  const markup = renderToStaticMarkup(React.createElement(FlowShell, { node, run, doc: emptyDocument(), snapshot: null, bridge: {} as never }));
  assert.doesNotMatch(markup, /fs-human-approval/);
});

test("ordinary human forms remain submittable with retained approved execution metadata", (t) => {
  jsx(t);
  const node = newFlowNode("flowspace/human-form", 0, 0), run = waitingRun(node);
  const answers: unknown[][] = [];
  run.steps[0].executionApproval!.approved = true;
  run.steps[0].human = { question: "Submit a reply", options: ["out", "skip"],
    fields: [{ name: "reply", label: "Reply", type: "text", required: true }], initial: { reply: "Ready" } };
  const props = { node, run, doc: emptyDocument(), snapshot: null,
    bridge: { answerHuman: async (...args: unknown[]) => { answers.push(args); } } as never };
  const view = HumanFull(props);
  const panel = descendants(view).find(element => element.type === HumanApproval)!;
  assert.ok(panel, "the form keeps its own answer controls after execution approval");
  let controls!: ReturnType<typeof HumanApproval>;
  function Capture() {
    controls = HumanApproval(panel.props as React.ComponentProps<typeof HumanApproval>);
    return controls;
  }
  const markup = renderToStaticMarkup(React.createElement(Capture));
  assert.match(markup, /value="Ready"/);
  const submit = descendants(controls).find(element => element.type === "button" &&
    (element.props as { className?: string }).className === "button button-primary")!;
  assert.ok(submit);
  (submit.props as { onClick: () => void }).onClick();
  assert.deepEqual(answers, [[run.id, run.steps[0].id, "out", { reply: "Ready" }]]);
});

test("ordinary human choices remain clickable with retained approved execution metadata", (t) => {
  jsx(t);
  const node = newFlowNode("flowspace/human-choice", 0, 0), run = waitingRun(node);
  const answers: unknown[][] = [];
  run.steps[0].executionApproval!.approved = true;
  run.steps[0].human = { question: "Pick a route", options: ["pass", "review"] };
  const props = { node, run, doc: emptyDocument(), snapshot: null,
    bridge: { answerHuman: async (...args: unknown[]) => { answers.push(args); } } as never };
  let shell!: React.ReactElement<FlowShellProps>;
  function Capture() {
    shell = HumanChoiceFull(props);
    return shell;
  }
  const markup = renderToStaticMarkup(React.createElement(Capture));
  assert.match(markup, /<button[^>]*data-branch-id="pass"[^>]*is-pickable/);
  assert.ok(shell.props.choose);
  shell.props.choose.pick("pass");
  assert.deepEqual(answers, [[run.id, run.steps[0].id, "pass", {}]]);
});

test("awaiting steps are blockers and the run dock passes watch resume capability", (t) => {
  jsx(t);
  const node = newNode("agent", 0, 0), run = waitingRun(node);
  const doc = { ...emptyDocument(), nodes: [node] };
  const snapshot: FlowspaceSnapshot = { document: doc, runs: [run], live: [], pendingItems: [] };
  assert.equal(summarizeRunSteps(run, snapshot).blocker?.state, "awaiting");
  run.steps[0].human = undefined;
  run.steps[0].watching = { resumeRequired: true, summary: "Watch finished", targetRunIds: [] } as RunStep["watching"];
  snapshot.pendingItems = [{ id: "watch:run:step", kind: "watch", runId: run.id, stepId: run.steps[0].id,
    nodeId: node.id, title: node.title, detail: "Watch finished", createdAt: 1 }];
  const markup = renderToStaticMarkup(React.createElement(RunOverviewDock, {
    doc, snapshot, tab: "waiting", bridge: {} as never,
    onRevealNode() {}, onRunCommand() {}, onRerunFailed() {}, onReleaseToken() {}, onExtractStep() {}, onPinDeliverable() {},
  }));
  assert.match(markup, />Resume wake-up<\/button>/);
});

test("activity route receives the live bridge and loop extension callback", (t) => {
  jsx(t);
  const bridge = {} as never, extendLoop = () => {};
  const tree = CanvasRouteSurfaces({ routeName: "activity", bridge, extendLoop } as never);
  const activity = descendants(tree).find(element => element.type === ActivitySurface)!;
  assert.ok(activity);
  assert.equal((activity.props as { bridge: unknown }).bridge, bridge);
  assert.equal((activity.props as { onExtendLoop: unknown }).onExtendLoop, extendLoop);
});

test("snapshot restore preserves message pipes, clones them and retains live session bindings", (t) => {
  jsx(t);
  const node = { ...newNode("agent", 0, 0), sessionId: "live-session", cwd: "D:/live" };
  const doc = { ...emptyDocument(), nodes: [node], messageLinks: [] };
  const savedNode = { ...node, sessionId: "old-session", cwd: "D:/old" };
  const messageLinks = [{ id: "pipe", a: { nodeId: node.id, portId: "message" }, b: { nodeId: "other", portId: "message" } }];
  const snap = { nodes: [savedNode], edges: [], messageLinks, viewport: { x: 4, y: 5, zoom: 0.8 } } as unknown as CanvasSnapshot;
  let actions!: ReturnType<typeof useCanvasActions>;
  function Hook() {
    actions = useCanvasActions({
      docRef: { current: doc }, selection: { nodes: [], groups: [], edge: null }, vpSize: { width: 1000, height: 800 },
      edit: (apply: (value: FlowspaceDocument) => void) => apply(doc), setRouteName() {}, showToast() {},
    } as unknown as UseCanvasActionsOptions);
    return null;
  }
  renderToStaticMarkup(React.createElement(Hook));
  actions.handleRestoreSnapshot(snap);
  assert.deepEqual(doc.messageLinks, messageLinks);
  assert.notEqual(doc.messageLinks, messageLinks);
  assert.equal(doc.nodes[0].sessionId, "live-session");
  assert.equal(doc.nodes[0].cwd, "D:/live");
  assert.deepEqual(doc.viewport, snap.viewport);
  actions.handleRestoreSnapshot({ ...snap, messageLinks: undefined });
  assert.deepEqual(doc.messageLinks, []);
});

test("ViewportCard invalidates memoized views when presentation, audit or diagnostics change", () => {
  const node = newNode("agent", 0, 0), doc = { ...emptyDocument(), nodes: [node] };
  const snapshot: FlowspaceSnapshot = { document: doc, runs: [], live: [], pendingItems: [] };
  const compare = (ViewportCard as unknown as { compare: (a: unknown, b: unknown) => boolean }).compare;
  const before = { node, snapshot };
  assert.equal(compare(before, { ...before }), true);
  for (const key of ["presentation", "controlAudit", "diagnostics"]) {
    assert.equal(compare(before, { node, snapshot: { ...snapshot, [key]: [] } }), false, key);
  }
});

test("canvas wiring protects all modal, structure inspector and slot/message hit targets", async () => {
  const source = (path: string) => readFile(new URL(`../src/client/${path}`, import.meta.url), "utf8");
  const app = await source("CanvasApp.tsx"), world = await source("canvas/CanvasWorld.tsx");
  const modalGuard = app.slice(app.indexOf("hasOpenDialog: Boolean("), app.indexOf("hasKeyModal:"));
  for (const name of ["packsOpen", "variablePanel", "arenaOpen", "batchHumanId", "reportRun", "teamPicker", "workflowImport"])
    assert.match(modalGuard, new RegExp(`\\b${name}\\b`));
  assert.match(app, /selectedStructureCard=\{scene\.derivedStructure\.cards\.find\(card => card\.id === selectedStructureId\)\}/);
  const contextMenu = world.slice(world.indexOf("onContextMenu={(ev) =>"), world.indexOf("{/* Dot grid"));
  for (const selector of [".fs-agent-slots", ".fs-agent-slot-corridor", ".fs-message-tag", ".fs-message-waypoint", ".fs-message-port"])
    assert.ok(contextMenu.includes(selector), selector);
});
