import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { emptyDocument, newEdge, newNode } from "../src/core/document.ts";
import { createCanvasInteractionStore } from "../src/client/canvas/interactionStore.ts";
import { PointerTracker, type PointerSession } from "../src/client/canvas/pointerTracker.ts";
import { useCanvasGestures, type UseCanvasGesturesOptions } from "../src/client/canvas/useCanvasGestures.ts";
import { useWirePointer } from "../src/client/canvas/useWirePointer.ts";
import { CanvasInteractionContext } from "../src/client/canvas/interactionStore.ts";
import { applyMessageRoutes } from "../src/client/canvas/useMessageWireScene.ts";
import { buildMessageWires, messageEndpointBox, messageEndpointPoint, messagePath, newMessageLink } from "../src/client/canvas/messageLinkScene.ts";
import { nodeBox } from "../src/client/geometry.ts";
import { SceneWires } from "../src/client/sceneWires.ts";
import type { CanvasWorldProps } from "../src/client/canvas/canvasWorldTypes.ts";
import type { ConnectingState, SelectionState } from "../src/client/canvas/canvasTypes.ts";
import type { FlowspaceDocument } from "../src/types.ts";

class Pointer extends Event {
  readonly pointerId: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly button = 0;
  readonly pointerType = "mouse";
  readonly shiftKey = false;
  readonly ctrlKey = false;
  readonly altKey = false;
  constructor(type: string, pointerId = 1, x = 0, y = 0) {
    super(type, { cancelable: true });
    this.pointerId = pointerId; this.clientX = x; this.clientY = y;
  }
}
class Key extends Event {
  readonly key: string;
  constructor(_type = "keydown", options: { key?: string } = {}) {
    super("keydown", { cancelable: true }); this.key = options.key ?? "Escape";
  }
}

function eventEnvironment(t: TestContext) {
  const target = new EventTarget();
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  const add = target.addEventListener.bind(target), remove = target.removeEventListener.bind(target);
  target.addEventListener = (type, listener, options) => {
    if (listener) { const group = listeners.get(type) ?? new Set(); group.add(listener); listeners.set(type, group); }
    add(type, listener, options);
  };
  target.removeEventListener = (type, listener, options) => {
    if (listener) listeners.get(type)?.delete(listener);
    remove(type, listener, options);
  };
  let sequence = 0;
  const frames = new Map<number, FrameRequestCallback>();
  const queuedFrames: FrameRequestCallback[] = [];
  const raf = (callback: FrameRequestCallback) => { const id = ++sequence; frames.set(id, callback); queuedFrames.push(callback); return id; };
  const cancel = (id: number) => { frames.delete(id); };
  const globals = { window: target, document: { elementFromPoint: () => null, querySelector: () => null },
    KeyboardEvent: Key, requestAnimationFrame: raf, cancelAnimationFrame: cancel, React };
  const originals = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  t.after(() => { for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
  } });
  return { target, queuedFrames, frames,
    count: () => [...listeners.values()].reduce((total, group) => total + group.size, 0),
    flush: () => { const pending = [...frames.values()]; frames.clear(); for (const callback of pending) callback(0); },
    send: (type: string, id = 1, x = 0, y = 0) => target.dispatchEvent(new Pointer(type, id, x, y)),
    start: (id = 1, x = 0, y = 0) => new Pointer("pointerdown", id, x, y) as unknown as React.PointerEvent,
  };
}

test("Step 5.3 pointer replacement cancels before initializing the next owner and ignores stale frames", t => {
  const env = eventEnvironment(t), calls: string[] = [];
  let active: PointerSession | null = null;
  const tracker = new PointerTracker(session => { active = session; });
  tracker.track(env.start(), () => calls.push("old move"), (_, canceled) => { assert.equal(canceled, true); calls.push("old cancel"); }, () => calls.push("old begin"));
  env.send("pointermove", 1, 10, 20);
  const lateFrame = env.queuedFrames.at(-1)!;
  tracker.track(env.start(), () => calls.push("new move"), (_, canceled) => calls.push(canceled ? "new cancel" : "new end"), () => calls.push("new begin"));
  assert.deepEqual(calls, ["old begin", "old cancel", "new begin"]);
  lateFrame(0);
  assert.equal(active?.id, 2);
  assert.equal(env.count(), 5);
  env.send("pointerup", 2, 30, 40);
  assert.equal(active?.pointerId, 1);
  env.send("pointerup", 1, 30, 40);
  assert.deepEqual(calls, ["old begin", "old cancel", "new begin", "new move", "new end"]);
  assert.equal(active, null); assert.equal(env.count(), 0);
});

test("Step 5.3 pointer moves coalesce but mouseup commits its final coordinates exactly once", t => {
  const env = eventEnvironment(t), positions: number[][] = [], ends: boolean[] = [];
  const tracker = new PointerTracker(() => {});
  tracker.track(env.start(3), event => positions.push([event.clientX, event.clientY]), (_, canceled) => ends.push(canceled));
  env.send("pointermove", 4, 999, 999);
  env.send("pointermove", 3, 10, 10); env.send("pointermove", 3, 20, 25);
  assert.equal(env.frames.size, 1); env.flush();
  assert.deepEqual(positions, [[20, 25]]);
  env.send("pointermove", 3, 30, 35); env.send("pointerup", 3, 44, 55);
  env.flush(); env.send("pointerup", 3, 70, 80);
  assert.deepEqual(positions, [[20, 25], [44, 55]]); assert.deepEqual(ends, [false]); assert.equal(env.count(), 0);
});

test("Step 5.3 default browser environment never calls native animation methods with the environment as receiver", t => {
  const env = eventEnvironment(t), request = globalThis.requestAnimationFrame, cancel = globalThis.cancelAnimationFrame;
  let requests = 0, cancellations = 0;
  globalThis.requestAnimationFrame = function (this: unknown, callback) {
    assert.ok(this === undefined || this === globalThis, "requestAnimationFrame: Illegal invocation");
    requests++;
    return request(callback);
  };
  globalThis.cancelAnimationFrame = function (this: unknown, id) {
    assert.ok(this === undefined || this === globalThis, "cancelAnimationFrame: Illegal invocation");
    cancellations++;
    cancel(id);
  };
  const positions: number[][] = [], ended: boolean[] = [];
  const tracker = new PointerTracker(() => {});
  tracker.track(env.start(12), event => positions.push([event.clientX, event.clientY]), (_, canceled) => ended.push(canceled));
  env.send("pointermove", 12, 30, 40); env.flush();
  env.send("pointermove", 12, 50, 60); env.send("pointerup", 12, 70, 80);
  assert.deepEqual(positions, [[30, 40], [70, 80]]); assert.deepEqual(ended, [false]);
  tracker.track(env.start(13), () => assert.fail("canceled frame must not run"), (_, canceled) => ended.push(canceled));
  env.send("pointermove", 13, 90, 100); tracker.cancel(); env.flush();
  assert.equal(requests, 3); assert.equal(cancellations, 2); assert.deepEqual(ended, [false, true]);
  assert.equal(env.count(), 0);
});

for (const reason of ["Escape", "pointercancel", "blur", "unmount"] as const) {
  test(`Step 5.3 ${reason} cancels pending frames and releases every pointer listener without a commit`, t => {
    const env = eventEnvironment(t), moves: number[] = [], ends: boolean[] = [];
    const tracker = new PointerTracker(() => {});
    tracker.track(env.start(7), event => moves.push(event.clientX), (_, canceled) => ends.push(canceled));
    env.send("pointermove", 7, 30, 50);
    if (reason === "Escape") env.target.dispatchEvent(new Key());
    else if (reason === "unmount") tracker.cancel();
    else if (reason === "blur") env.target.dispatchEvent(new Event("blur"));
    else env.send("pointercancel", 7);
    for (const callback of env.queuedFrames) callback(0);
    env.send("pointerup", 7, 45, 55); tracker.cancel();
    assert.deepEqual(moves, []); assert.deepEqual(ends, [true]); assert.equal(env.count(), 0);
  });
}

function gestureFixture(t: TestContext, supplied?: FlowspaceDocument) {
  const env = eventEnvironment(t), store = createCanvasInteractionStore();
  const source = { ...newNode("agent", 0, 0, "Sender"), id: "source" };
  const target = { ...newNode("agent", 800, 0, "Recipient"), id: "target" };
  const document = supplied ?? { ...emptyDocument(), nodes: [source, target], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
  const docRef = { current: document };
  const classes = new Set<string>();
  const viewport = { style: { cursor: "pointer" }, classList: { add: (name: string) => classes.add(name), remove: (name: string) => classes.delete(name) },
    getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, width: 1600, height: 1000 }), clientWidth: 1600, clientHeight: 1000 };
  let connecting: ConnectingState | null = null, selection: SelectionState = { nodes: [], groups: [], edge: null }, dragging = false, edits = 0;
  const connects: unknown[][] = [];
  const edit = (mutate: (doc: FlowspaceDocument) => void) => { edits++; const next = structuredClone(docRef.current); mutate(next); docRef.current = next; };
  const nodes = new Map(document.nodes.map(node => [node.id, node]));
  const options: UseCanvasGesturesOptions = {
    interactionStore: store, attachedEdges: new Map(), areaRef: { current: viewport } as never, viewportRef: { current: viewport } as never,
    doc: document, docRef, snapshot: null, gestureRef: { current: null }, setGesture() {}, viewAnimToken: { current: 0 }, wheelTargetRef: { current: null }, pendingFocusRef: { current: null },
    nodesById: nodes, groupPorts: new Map(), endpointIndex: { nodes, ancestors: new Map(), ports: new Map(), branchScroll: new Map(), previewHeights: new Map() },
    visibleGroups: document.nodes.filter(node => node.kind === "group"), keepExpandedIds: new Set(), routingBoxes: document.nodes.map(node => nodeBox(node)), baseWireLayouts: [],
    prefs: { theme: "light", wheel: "pan", wireRouting: "avoid", snap: false, filter: "all", hiddenWorkspaces: [], showBranches: false, showWorktrees: false },
    lod: false, reducedMotion: true, spacePressed: false, tool: "pointer", selection, setSelection(next) { selection = typeof next === "function" ? next(selection) : next; },
    setInspectorOpen() {}, setHoveredEdgeId() {}, setConnecting(next) { connecting = typeof next === "function" ? next(connecting) : next; }, connecting,
    setSnapPreview() {}, setIsDragging(next) { dragging = typeof next === "function" ? next(dragging) : next; }, setHistory() {}, setFuture() {},
    commitEdit: next => { edits++; docRef.current = next; }, edit, setViewportDirect: next => { docRef.current.viewport = next; store.setCamera({ ...store.getCamera(), ...next }); },
    isNodeVisible: () => true, selectNode() {}, openWindow() {}, connectNodes: (...args) => { connects.push(args); }, createBoardCompanion() {}, createCanvasNode: () => source,
    insertFanout() {}, openQuickCreate() {}, openAnchoredMenu() {}, showToast() {},
  };
  let gestures!: ReturnType<typeof useCanvasGestures>;
  function Capture() { gestures = useCanvasGestures(options); return null; }
  renderToStaticMarkup(React.createElement(Capture));
  t.after(() => gestures.cancelPointer());
  return { env, store, gestures, source, target, docRef, viewport, connects, options,
    get connecting() { return connecting; }, get selection() { return selection; }, get dragging() { return dragging; }, get edits() { return edits; } };
}

test("Step 5.3 real gesture actions share one owner across ordinary and independent message drags", t => {
  const f = gestureFixture(t);
  f.gestures.startPortDrag(f.env.start(), [f.source.id], "continuation");
  assert.equal(f.connecting?.kind, "continuation"); assert.equal(f.dragging, true);
  f.store.setHover({ edgeId: "old", portKey: "message:old" });
  f.gestures.startMessageDrag(f.env.start(), f.source.id);
  assert.equal(f.connecting, null); assert.equal(f.dragging, true); assert.equal(f.env.count(), 5);
  assert.deepEqual(f.store.getHover(), { nodeId: null, edgeId: null, portKey: null });
  f.env.send("pointermove", 1, 830, 45);
  f.gestures.startPortDrag(f.env.start(), [f.source.id], "reference");
  f.env.flush();
  assert.equal(f.connecting?.kind, "reference", "old message cancellation cannot clear a new ordinary wire");
  assert.equal(f.docRef.current.messageLinks?.length ?? 0, 0);
  f.env.send("pointerup", 1, 830, 45);
  assert.equal(f.connects.length, 1); assert.equal(f.connects[0][2], "reference");
  assert.equal(f.docRef.current.messageLinks?.length ?? 0, 0); assert.equal(f.dragging, false);
  f.gestures.startMessageDrag(f.env.start(9), f.source.id);
  f.env.send("pointerup", 9, 830, 45);
  assert.equal(f.docRef.current.messageLinks?.length, 1); assert.equal(f.docRef.current.edges.length, 0);
  assert.deepEqual(f.docRef.current.messageLinks![0].a, { nodeId: "source", portId: "message" });
  assert.deepEqual(f.docRef.current.messageLinks![0].b, { nodeId: "target", portId: "message" });
  assert.equal(f.selection.messageLink, f.docRef.current.messageLinks![0].id); assert.equal(f.edits, 1);
});

test("Step 5.3 canceled message drags and an input press canceled before unplugging never edit or select", t => {
  const f = gestureFixture(t);
  for (const reason of ["Escape", "pointercancel", "blur"] as const) {
    f.gestures.startMessageDrag(f.env.start(), f.source.id); f.env.send("pointermove", 1, 830, 45);
    if (reason === "Escape") f.env.target.dispatchEvent(new Key());
    else if (reason === "blur") f.env.target.dispatchEvent(new Event("blur"));
    else f.env.send("pointercancel");
    f.env.flush(); f.env.send("pointerup", 1, 830, 45);
    assert.equal(f.store.getPointerSession(), null); assert.equal(f.dragging, false); assert.equal(f.edits, 0);
  }
  const edge = newEdge(f.source.id, f.target.id, "continuation");
  f.gestures.startInputEdgeDrag(f.env.start(), edge);
  f.gestures.startMessageDrag(f.env.start(), f.source.id);
  assert.equal(f.selection.edge, null, "replacement must not select the canceled input wire");
  f.gestures.cancelPointer(); assert.equal(f.edits, 0);
});

test("Step 5.3 message waypoint cancel preserves geometry and final pointerup commits only that waypoint", t => {
  const source = { ...newNode("agent", 0, 0), id: "source" }, target = { ...newNode("agent", 800, 0), id: "target" };
  const link = { ...newMessageLink(source.id, target.id), waypoints: [{ x: 300, y: 600 }, { x: 500, y: 650 }] };
  const doc = { ...emptyDocument(), nodes: [source, target], edges: [], messageLinks: [link], viewport: { x: 0, y: 0, zoom: 1 } };
  const f = gestureFixture(t, doc), wire = buildMessageWires(doc, null, false, new Set(), () => true)[0];
  f.gestures.startMessageWaypointDrag(f.env.start(6, 300, 600), wire, 0);
  f.env.send("pointermove", 6, 350, 700); f.env.flush(); f.env.target.dispatchEvent(new Event("blur"));
  assert.deepEqual(f.docRef.current.messageLinks![0].waypoints, link.waypoints); assert.equal(f.edits, 0);
  f.gestures.startMessageWaypointDrag(f.env.start(6, 300, 600), wire, 0);
  f.env.send("pointermove", 6, 360, 710); f.env.send("pointerup", 6, 390, 720); f.env.flush();
  assert.deepEqual(f.docRef.current.messageLinks![0].waypoints, [{ x: 390, y: 720 }, { x: 500, y: 650 }]);
  assert.equal(f.edits, 1); assert.equal(f.docRef.current.edges.length, 0); assert.equal(f.store.getPointerSession(), null);
});

test("Step 5.3 message drops onto folded member proxies keep the member endpoint", t => {
  const source = { ...newNode("agent", 0, 0), id: "source" }, group = { ...newNode("group", 800, 0), id: "group", collapsed: true },
    member = { ...newNode("agent", 840, 80), id: "member", parentId: group.id };
  const doc = { ...emptyDocument(), nodes: [source, group, member], viewport: { x: 0, y: 0, zoom: 1 } };
  const f = gestureFixture(t, doc), endpoint = messageEndpointBox(doc, member, false, new Set()), point = messageEndpointPoint(doc, member, endpoint);
  f.gestures.startMessageDrag(f.env.start(), source.id); f.env.send("pointerup", 1, point.x, point.y);
  assert.equal(f.docRef.current.messageLinks![0].b.nodeId, member.id); assert.equal(f.docRef.current.edges.length, 0);
});

test("Step 5.3 queued wire hover cannot resurrect after another gesture starts and ends", t => {
  const f = gestureFixture(t);
  let hover!: ReturnType<typeof useWirePointer>;
  const wireScene = new SceneWires();
  function Capture() { hover = useWirePointer({ wireLayouts: [], messageWires: [], staffWires: [], connecting: null, staffDrag: null, messageDrag: null,
    viewportRef: { current: f.viewport }, tool: "pointer", spacePressed: false, wireScene: { cache: wireScene } } as unknown as CanvasWorldProps); return null; }
  renderToStaticMarkup(React.createElement(CanvasInteractionContext.Provider, { value: f.store }, React.createElement(Capture)));
  const stale = { x: 10, y: 10, blocked: false, tag: "old-edge", pointerEpoch: f.store.getPointerEpoch() };
  hover.evaluateHover(stale); assert.equal(f.store.getHover().edgeId, "old-edge");
  f.gestures.startMessageDrag(f.env.start(), f.source.id); f.gestures.cancelPointer();
  hover.evaluateHover(stale);
  assert.deepEqual(f.store.getHover(), { nodeId: null, edgeId: null, portKey: null }); assert.equal(f.viewport.style.cursor, "");
  hover.evaluateHover({ ...stale, tag: "fresh-edge", pointerEpoch: f.store.getPointerEpoch() });
  assert.equal(f.store.getHover().edgeId, "fresh-edge");
});

test("Step 5.3 message worker results preserve manual waypoints and reject older routing generations", () => {
  const source = newNode("agent", 0, 0), target = newNode("agent", 800, 0), link = newMessageLink(source.id, target.id);
  const doc = { ...emptyDocument(), nodes: [source, target], messageLinks: [link] };
  const wires = buildMessageWires(doc, null, false, new Set(), () => true);
  const paths = new Map([[link.id, "M 10 20 L 30 20 L 30 80"]]);
  assert.equal(applyMessageRoutes(wires, "new", { key: "old", paths })[0], wires[0]);
  assert.equal(applyMessageRoutes(wires, "new", { key: "new", paths })[0].path, paths.get(link.id));
  link.waypoints = [{ x: 400, y: 900 }];
  const manual = buildMessageWires(doc, null, false, new Set(), () => true);
  assert.equal(applyMessageRoutes(manual, "new", { key: "new", paths })[0].path, messagePath(manual[0].from, manual[0].to, link.waypoints));
});
