import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { emptyDocument, newFlowNode, newNode } from "../src/core/document.ts";
import { setLanguage } from "../src/client/i18n.ts";
import { PendingItemsView, PendingItemRow, pendingActions } from "../src/client/surfaces/PendingItemsView.tsx";
import { RunOverviewDock } from "../src/client/surfaces/RunOverviewDock.tsx";
import { ActivitySurface } from "../src/client/surfaces/ActivitySurface.tsx";
import { HumanApproval } from "../src/client/nodes/judge/HumanApproval.tsx";
import { AgentCheckResults } from "../src/client/nodes/AgentCheckResults.tsx";
import { CanvasBottomDrawer, CanvasRouteSurfaces } from "../src/client/canvas/CanvasChrome.tsx";
import { CanvasTopBar } from "../src/client/canvas/CanvasTopBar.tsx";
import type { CanvasBridge } from "../src/client/bridge.ts";
import type { FlowspaceRun, FlowspaceSnapshot, PendingItem, RunStep } from "../src/types.ts";

function jsx(t: TestContext) {
  const globals = globalThis as typeof globalThis & { React?: typeof React };
  const before = globals.React;
  globals.React = React;
  setLanguage("en");
  t.after(() => { setLanguage("zh"); if (before) globals.React = before; else delete globals.React; });
}

function descendants(node: React.ReactNode): React.ReactElement[] {
  if (Array.isArray(node)) return node.flatMap(descendants);
  if (!React.isValidElement(node)) return [];
  return [node, ...descendants((node.props as { children?: React.ReactNode }).children)];
}

function fixture() {
  const node = { ...newFlowNode("flowspace/human-form", 0, 0), id: "human", title: "Release checklist" };
  const agent = { ...newNode("agent", 0, 0), id: "agent", title: "Reviewer", sessionId: "session-7" };
  const doc = { ...emptyDocument(), nodes: [node, agent] };
  const step: RunStep = { id: "step-9", nodeId: node.id, requestId: "request-4", state: "awaiting", iteration: 1,
    task: "Review release", sources: [], createdAt: 100,
    human: { question: "Choose the rollout", options: ["out", "skip"],
      fields: [{ name: "reply", label: "Release note", type: "text", required: true }], initial: { reply: "Ship compass" } } };
  const run: FlowspaceRun = { id: "run-7", title: "Compass release", origin: "canvas", state: "waiting", createdAt: 100,
    roots: [node.id], participants: [node.id], scope: null, graph: { nodes: [node, agent], edges: [] }, steps: [step], tokens: [], notes: [] };
  const item: PendingItem = { kind: "human", humanKind: "form", id: "human:run-7:step-9", title: node.title,
    detail: step.human!.question, nodeId: node.id, runId: run.id, stepId: step.id, createdAt: 100 };
  const snapshot: FlowspaceSnapshot = { document: doc, runs: [run], live: [], pendingItems: [item] };
  return { node, agent, doc, step, run, item, snapshot };
}

const noop = () => {};

test("Step 5.1 topbar uses the same pending count and opens the unified queue", t => {
  jsx(t);
  const f = fixture();
  f.snapshot.pendingItems.push({ kind: "message", id: "held", messageId: "message-1", linkId: "link-1",
    fromNodeId: "sender", nodeId: "agent", title: "Held", detail: "Ready", createdAt: 101 });
  let opened = 0;
  const view = CanvasTopBar({ ...f, workspaces: [], selection: { nodes: [], groups: [] },
    onOpenPending: () => { opened++; } } as never);
  const control = descendants(view).find(element => element.type === "button" &&
    (element.props as { className?: string }).className === "waiting-button")!;
  assert.match(renderToStaticMarkup(control), /2 waiting/);
  (control.props as { onClick: () => void }).onClick();
  assert.equal(opened, 1);
});
const panelActions = { onRevealNode: noop, onRunCommand: noop, onRerunFailed: noop, onReleaseToken: noop,
  onExtractStep: noop, onPinDeliverable: noop, onReturnCanvas: noop, onTabChange: noop };

test("Step 5.1 dock and Activity render the same Host queue, including held messages and trigger counts", t => {
  jsx(t);
  const { doc, snapshot, item } = fixture();
  snapshot.pendingItems = [item,
    { kind: "message", id: "message:held-2", messageId: "held-2", linkId: "pipe-1", fromNodeId: "sender",
      nodeId: "agent", title: "Editorial review", detail: "Hold until release", createdAt: 101 },
    { kind: "trigger", id: "trigger:clock", eventId: "event-1", queuedCount: 4,
      nodeId: "clock", title: "Release schedule", detail: "Tuesday launch", createdAt: 102 },
  ];
  const props = { doc, snapshot, bridge: {} as CanvasBridge, ...panelActions, tab: "waiting" as const };
  const dock = renderToStaticMarkup(React.createElement(RunOverviewDock, props));
  const full = renderToStaticMarkup(React.createElement(ActivitySurface, props));
  for (const html of [dock, full]) {
    assert.deepEqual([...html.matchAll(/data-pending-id="([^"]+)"/g)].map(match => match[1]), snapshot.pendingItems.map(item => item.id));
    assert.match(html, /value="Ship compass"/);
    assert.match(html, /Hold until release/);
    assert.match(html, /4 pending items/);
    assert.match(html, /data-pending-action="discard"/);
    assert.match(html, /data-pending-action="drain"/);
  }
  snapshot.pendingItems = [];
  snapshot.live = [{ nodeId: "agent", sessionId: "session-7", output: "", seq: 0, running: true, pendingInput: ["approval"] }];
  const empty = renderToStaticMarkup(React.createElement(PendingItemsView, { doc, snapshot, onRevealNode: noop }));
  assert.doesNotMatch(empty, /data-pending-id=/, "client must not reconstruct pending items from live or run state");
});

test("Step 5.1 shared pending actions route exact Host identities and retain loop extension, dismiss, messages and trigger controls", async () => {
  const calls: unknown[][] = [];
  const bridge = Object.fromEntries(["extendLoop", "release", "openChat", "resumeWatchedStep", "remindEmission", "command", "releaseMessage", "discardMessage", "drainTrigger", "skipTriggerInbox"]
    .map(method => [method, (...args: unknown[]) => { calls.push([method, ...args]); return Promise.resolve(); }])) as unknown as CanvasBridge;
  const base = { id: "pending", nodeId: "target", title: "Target", detail: "", createdAt: 1 };
  const token: PendingItem = { ...base, kind: "token", runId: "run-A", tokenId: "token-B", edgeId: "edge-C", sourceNodeId: "source", gate: "confirmation" };
  for (const gate of ["confirmation", "boundary", "plan"] as const) {
    const actions = pendingActions({ ...token, gate }, bridge);
    assert.deepEqual(actions.map(action => action.id), ["release", "dismiss"]);
    await actions[0].invoke(); await actions[1].invoke();
  }
  await pendingActions({ ...token, gate: "loop-cap" }, bridge)[0].invoke();
  await pendingActions({ ...base, kind: "native-approval", sessionId: "session-Z", interactionKind: "approval" }, bridge)[0].invoke();
  await pendingActions({ ...base, kind: "watch", runId: "run-A", stepId: "step-B" }, bridge)[0].invoke();
  await pendingActions({ ...base, kind: "emission", runId: "run-C", stepId: "step-D" }, bridge)[0].invoke();
  await pendingActions({ ...base, kind: "budget", runId: "run-A", dimension: "tokens", value: 101, limit: 100 }, bridge)[0].invoke();
  for (const action of pendingActions({ ...base, kind: "message", messageId: "message-D", linkId: "pipe-E", fromNodeId: "sender" }, bridge)) await action.invoke();
  for (const action of pendingActions({ ...base, kind: "trigger", eventId: "head-F", queuedCount: 9 }, bridge)) await action.invoke();
  assert.deepEqual(calls, [
    ...Array.from({ length: 3 }, () => [["release", "run-A", "token-B", true], ["release", "run-A", "token-B", false]]).flat(),
    ["extendLoop", { runId: "run-A", edgeId: "edge-C", nodeId: "target", extraRounds: 1 }],
    ["openChat", "session-Z"], ["resumeWatchedStep", "run-A", "step-B"], ["remindEmission", "run-C", "step-D"], ["command", "run-A", "resume"],
    ["releaseMessage", { id: "message-D" }], ["discardMessage", { id: "message-D" }],
    ["drainTrigger", { nodeId: "target" }], ["skipTriggerInbox", { nodeId: "target" }],
  ]);
});

test("Step 5.1 pending form controls retain initial values and target the captured run and step", t => {
  jsx(t);
  const f = fixture(), answers: unknown[][] = [];
  const bridge = { answerHuman: async (...args: unknown[]) => { answers.push(args); } } as unknown as CanvasBridge;
  let row!: ReturnType<typeof PendingItemRow>;
  function CaptureRow() { row = PendingItemRow({ ...f, bridge, onRevealNode: noop }); return row; }
  renderToStaticMarkup(React.createElement(CaptureRow));
  const panel = descendants(row).find(element => element.type === HumanApproval)!;
  assert.ok(panel);
  let controls!: ReturnType<typeof HumanApproval>;
  function CaptureControls() { controls = HumanApproval(panel.props as React.ComponentProps<typeof HumanApproval>); return controls; }
  const html = renderToStaticMarkup(React.createElement(CaptureControls));
  assert.match(html, /value="Ship compass"/);
  const submit = descendants(controls).find(element => element.type === "button" && (element.props as { className?: string }).className === "button button-primary")!;
  (submit.props as { onClick: () => void }).onClick();
  assert.deepEqual(answers, [["run-7", "step-9", "out", { reply: "Ship compass" }]]);
});

test("Step 5.1 score, review, choice and execution approvals keep concrete native controls in the unified queue", t => {
  jsx(t);
  const f = fixture();
  const render = (item: PendingItem) => renderToStaticMarkup(React.createElement(PendingItemRow,
    { ...f, item, bridge: {} as CanvasBridge, onRevealNode: noop }));
  f.step.human = { question: "Quality", options: ["out", "skip"],
    fields: [{ name: "rating", label: "Quality", type: "score", required: true }], initial: { rating: 4 } };
  const score = render({ ...f.item, kind: "human", humanKind: "score" });
  assert.equal(score.match(/role="radio"/g)?.length, 5);
  assert.match(score, /role="radio" aria-checked="true" aria-label="4"/);
  f.step.human = { question: "Review", options: ["out", "skip"],
    fields: [{ name: "review", label: "Summary", type: "review", required: true }], initial: { review: "All release gates passed" } };
  assert.match(render({ ...f.item, kind: "human", humanKind: "review" }), /<textarea[^>]*>All release gates passed<\/textarea>/);
  f.node.flowType = "flowspace/human-choice";
  f.node.config = { options: [{ id: "ship", label: "Ship now" }, { id: "hold", label: "Keep on hold" }] };
  f.step.human = { question: "Release?", options: ["ship", "hold"] };
  const choices = render({ ...f.item, kind: "human", humanKind: "select" });
  assert.match(choices, />Ship now<\/button>/);
  assert.match(choices, />Keep on hold<\/button>/);
  f.step.human = { question: 'D:/workspace\n["node","--version"]', operation: true, options: ["execute", "reject"] };
  const operation = render({ ...f.item, kind: "execution-approval" });
  assert.match(operation, /D:\/workspace/);
  assert.match(operation, /node --version/);
  assert.match(operation, />Reject<\/button>/);
  assert.doesNotMatch(operation, />Skip<\/button>/);
});

test("Step 5.1 same-step approval to form transition remounts controls while value and hold updates preserve the gate", t => {
  jsx(t);
  const f = fixture(), formHuman = structuredClone(f.step.human!);
  const control = (item: PendingItem) => {
    let row!: ReturnType<typeof PendingItemRow>;
    function Capture() { row = PendingItemRow({ ...f, item, bridge: {} as CanvasBridge, onRevealNode: noop }); return row; }
    renderToStaticMarkup(React.createElement(Capture));
    const approval = descendants(row).find(element => element.type === HumanApproval)!;
    assert.ok(approval);
    return approval;
  };
  f.step.human = { operation: true, question: "Authorize the form", options: ["execute", "reject"] };
  f.step.executionApproval = { hash: "form-input-v1", approved: false, reason: "tainted" };
  const execution = control({ ...f.item, kind: "execution-approval" });
  f.step.human.question = 'D:/workspace\n["node","--version"]';
  f.step.human.options = ["execute", "retry", "reject"];
  f.step.executionApproval.hash = "command-v1";
  const retry = control({ ...f.item, kind: "execution-approval" });
  assert.notEqual(retry.key, execution.key);
  f.step.human.question = 'D:/workspace\n["node","--help"]';
  f.step.executionApproval.hash = "command-v2";
  const changedCommand = control({ ...f.item, kind: "execution-approval" });
  assert.notEqual(changedCommand.key, retry.key, "retry with a changed command resets the old approval pending state");
  f.step.executionApproval.hash = "command-v3";
  assert.notEqual(control({ ...f.item, kind: "execution-approval" }).key, changedCommand.key,
    "changed execution inputs reset even when the displayed command stays the same");
  f.step.executionApproval.approved = true;
  f.step.human = formHuman;
  const form = control(f.item);
  assert.notEqual(form.key, execution.key, "new gate discards successful approval's pending flag and initial values even without a running frame");
  assert.match(renderToStaticMarkup(form), /value="Ship compass"/);
  assert.doesNotMatch(renderToStaticMarkup(form), /disabled=""/);
  f.step.human.initial = { reply: "Host refreshed initial" };
  f.step.human.heldByUser = true;
  f.step.human.proposal = { actorNodeId: "operator", actorSessionId: "operator-session", option: "out",
    values: { reply: "Operator proposal" }, rationale: "Ready", proposedAt: 120 };
  assert.equal(control(f.item).key, form.key, "snapshot initial/proposal/hold changes do not discard a person's edited answer");
  f.step.human.question = "Review the changed rollout";
  assert.notEqual(control(f.item).key, form.key, "a different question phase receives fresh controls");
});

test("Step 5.1 check limit answers and run/node navigation use the pending item", async t => {
  jsx(t);
  const f = fixture(), calls: unknown[][] = [];
  f.step.checkLimitReached = true;
  f.step.checks = [{ edgeId: "check-edge", nodeId: "lint", ok: false, feedback: "Fix whitespace", round: 3, at: 99 }];
  f.step.human = { humanOnly: true, question: "Review check", options: ["proceed", "error", "retry-check"] };
  const item: PendingItem = { ...f.item, kind: "check" };
  let row!: ReturnType<typeof PendingItemRow>;
  function Capture() { row = PendingItemRow({ ...f, item, bridge: { answerHuman: async (...args: unknown[]) => { calls.push(args); } } as never,
    onRevealNode: id => { calls.push(["node", id]); }, onRevealRun: id => { calls.push(["run", id]); } }); return row; }
  const html = renderToStaticMarkup(React.createElement(Capture));
  assert.match(html, /Fix whitespace/);
  const check = descendants(row).find(element => element.type === AgentCheckResults)!;
  const answer = (check.props as React.ComponentProps<typeof AgentCheckResults>).answer!;
  answer("retry-check");
  await Promise.resolve();
  for (const className of ["button-quiet", "text-button fs-pending-run"]) {
    const button = descendants(row).find(element => element.type === "button" && (element.props as { className?: string }).className === className)!;
    (button.props as { onClick: () => void }).onClick();
  }
  assert.deepEqual(calls, [["run-7", "step-9", "retry-check"], ["node", "human"], ["run", "run-7"]]);
});

test("Step 5.1 an unresolved pending action blocks duplicate clicks and re-enables after settlement", async t => {
  jsx(t);
  const f = fixture();
  let release!: () => void, count = 0;
  const promise = new Promise<void>(resolve => { release = resolve; });
  const bridge = { releaseMessage: () => { count++; return promise; } } as unknown as CanvasBridge;
  const item: PendingItem = { id: "held", kind: "message", messageId: "message", linkId: "pipe", nodeId: "agent", fromNodeId: "source", title: "Held", detail: "Body", createdAt: 10 };
  let row!: ReturnType<typeof PendingItemRow>;
  function Capture() { row = PendingItemRow({ ...f, item, bridge, onRevealNode: noop }); return row; }
  renderToStaticMarkup(React.createElement(Capture));
  const control = descendants(row).find(element => (element.props as Record<string, unknown>)["data-pending-action"] === "release")!;
  const click = (control.props as { onClick: () => void }).onClick;
  click(); click(); assert.equal(count, 1);
  release(); await promise; await Promise.resolve();
  click(); assert.equal(count, 2);
});

test("Step 5.1 Canvas wiring gives dock and Activity a concrete Run jump and focused Run view", t => {
  jsx(t);
  const f = fixture(), revealRun = noop;
  const drawer = CanvasBottomDrawer({ ...f, bottomOpen: true, bottomTab: "waiting", revealRun } as never);
  const dock = descendants(drawer).find(element => element.type === RunOverviewDock)!;
  assert.equal((dock.props as React.ComponentProps<typeof RunOverviewDock>).onRevealRun, revealRun);
  const surfaces = CanvasRouteSurfaces({ ...f, routeName: "activity", activityTab: "runs", activityRunId: f.run.id, revealRun } as never);
  const activity = descendants(surfaces).find(element => element.type === ActivitySurface)!;
  assert.equal((activity.props as React.ComponentProps<typeof ActivitySurface>).onRevealRun, revealRun);
  assert.equal((activity.props as React.ComponentProps<typeof ActivitySurface>).focusedRunId, f.run.id);
  f.snapshot.runs.push({ ...f.run, id: "other", title: "Unrelated execution" });
  const html = renderToStaticMarkup(React.createElement(ActivitySurface, { ...f, ...panelActions, focusedRunId: f.run.id, tab: "runs" }));
  assert.match(html, /Compass release/);
  assert.doesNotMatch(html, /Unrelated execution/);
});
