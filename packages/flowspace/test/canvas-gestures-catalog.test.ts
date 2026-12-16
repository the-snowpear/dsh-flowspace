import { computeInputHubLayout, endpoint, edgeAtInputPort } from "../src/core/geometry.ts";
import test, { type TestContext } from "node:test";
import * as React from "react";
import { type PointerSession, PointerTracker } from "../src/client/canvas/pointerTracker.ts";
import assert from "node:assert/strict";
import { emptyDocument, newNode, newEdge, newFlowNode } from "../src/core/document.ts";
import { hasReferencePanel, referencePanelLayout } from "../src/client/canvas/nodeReferenceSlots.ts";
import { droppedWireEnds, connectCanvasNodes } from "../src/client/canvas/canvasGraphOps.ts";
import { nodeCreateCatalog, filterCreateCatalog, wireCreateEntries } from "../src/client/nodeCreateCatalog.ts";
import { listDescriptors } from "../src/core/nodes/registry.ts";

test("named reference drawers flip at the viewport edge and commit the chosen sockets in either drag direction", () => {
  const doc = emptyDocument(), source = newFlowNode("test/weather", 0, 0), target = newFlowNode("test/receiver", 500, 0);
  doc.nodes = [source, target];
  source.resolvedPorts = ["temperature", "advice"].map(id => ({ id, direction: "out", role: "reference", dataType: "text" }));
  target.resolvedPorts = [{ id: "one", direction: "in", role: "reference", dataType: "text" }];
  const viewport = { x: 0, y: 0, w: 1000, h: 600 };
  assert.equal(hasReferencePanel(target, "in"), false);
  assert.equal(referencePanelLayout(target, "in", 1, {x: 500, y: 350}, viewport, 0), null);
  target.resolvedPorts.push({ ...target.resolvedPorts[0], id: "two" });
  for (const [node, direction] of [[source, "out"], [target, "in"]] as const) {
    assert.equal(hasReferencePanel(node, direction), true);
    for (const x of [12, 500, 988]) {
      const panel = referencePanelLayout(node, direction, 1, { x, y: 590 }, viewport, 4)!;
      assert.equal(panel.panelBox.x < x, x === 988 || x === 500 && direction === "in");
      assert.ok(panel.panelBox.y + panel.panelBox.h <= viewport.h);
      assert.ok(x < panel.corridorBox.x || x > panel.corridorBox.x + panel.corridorBox.w, "the corridor leaves the hub draggable");
    }
  }
  connectCanvasNodes(doc, [source.id], [target.id], "reference", droppedWireEnds({ sourcePort: "advice" }, "two"));
  connectCanvasNodes(doc, [source.id], [target.id], "reference", droppedWireEnds({ direction: "in", targetPort: "one" }, "temperature"));
  assert.deepEqual(doc.edges.map(e => [e.sourcePort, e.targetPort]), [["advice", "two"], ["temperature", "one"]]);
});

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

test("pointer replacement cancels before initializing the next owner and ignores stale frames", t => {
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

test("pointer moves coalesce but mouseup commits its final coordinates exactly once", t => {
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

test("default browser environment never calls native animation methods with the environment as receiver", t => {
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
  test(`${reason} cancels pending frames and releases every pointer listener without a commit`, t => {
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

test("one catalog contains every canvas descriptor, role, controls, plan, session and template exactly once", t => {

  const doc = emptyDocument(), catalog = nodeCreateCatalog(doc);
  assert.equal(new Set(catalog.map(entry => entry.id)).size, catalog.length);
  const flatFlowIds = catalog
    .flatMap(entry => entry.subtypes ?? [entry])
    .filter(entry => entry.id.includes("/") && !entry.id.startsWith("tpl-"))
    .map(entry => entry.id);
  const expectedFlowIds = listDescriptors().filter(descriptor => descriptor.quickCreate.canvas).map(descriptor => descriptor.flowType);
  assert.equal(new Set(flatFlowIds).size, flatFlowIds.length);
  assert.deepEqual([...flatFlowIds].sort(), [...expectedFlowIds].sort());
  for (const groupId of ["group-judge", "group-human", "group-list-source", "group-list-transform"])
    assert.ok(catalog.find(entry => entry.id === groupId && (entry.subtypes?.length ?? 0) > 1), groupId);
  for (const id of ["node-agent", "node-director", "node-operator", "node-team", "node-role", "node-plan-agent", "node-existing", "node-note", "node-board", "node-file", "node-display", "tool-git", "tool-changes", "tool-terminal", "flowspace/fanout"])
    assert.ok(catalog.find(entry => entry.id === id), id);
  assert.ok(catalog.some(entry => entry.selection.action === "instantiate-template"));
  assert.equal(catalog.some(entry => entry.id === "flowspace/merge-sort"), false);
  assert.equal(catalog.some(entry => entry.selection.action === "create-node" && ["group", "detail"].includes(entry.selection.nodeKind)), false);
  assert.ok(catalog.every(entry => entry.keywords.length && entry.label));
  assert.equal(nodeCreateCatalog(doc, "en", false).some(entry => entry.id === "node-existing"), false);
});

test("control and plan catalog selections create agents with their authored policy and placement", () => {
  const catalog = nodeCreateCatalog(emptyDocument());
  for (const role of ["director", "operator", "plan-agent"]) {
    const selection = catalog.find(item => item.id === `node-${role}`)!.selection;
    assert.equal(selection.action, "create-node");
    if (selection.action !== "create-node") throw Error("Missing node creation action");
    const node = { ...newNode(selection.nodeKind, 333, 444), ...selection.nodePatch };
    assert.deepEqual([node.kind, node.x, node.y], ["agent", 333, 444]);
    if (role === "plan-agent") assert.equal(node.planMode, true);
    else { assert.equal(node.canvasRole, role); assert.equal(node.nativeTrigger, role === "director" ? "disabled" : "inherit"); }
  }
});

test("filterCreateCatalog keeps 4 grouped families on empty query and directly matches subtypes on search", () => {
  const catalog = nodeCreateCatalog(emptyDocument(), "zh");
  const browse = filterCreateCatalog(catalog, "");
  for (const id of ["group-judge", "group-human", "group-list-source", "group-list-transform"]) {
    assert.ok(browse.some((entry) => entry.id === id), `browse mode shows ${id}`);
  }
  for (const [query, expectedId] of [
    ["ai-judge", "flowspace/ai-judge"],
    ["human-score", "flowspace/human-score"],
    ["dedupe", "flowspace/dedupe"],
    ["parse", "flowspace/parse"],
  ] as const) {
    const matches = filterCreateCatalog(catalog, query);
    assert.ok(matches.some((entry) => entry.id === expectedId), `search "${query}" directly surfaces ${expectedId}`);
  }
});

test("a named input expands only its own wires and retains shared event identities", () => {
  const doc = emptyDocument(), a = newNode("agent", 0, 0), b = newNode("agent", 0, 400), target = newFlowNode("flowspace/script", 400, 0);
  target.config = { ...target.config, inputs: ["left", "right"].map(id => ({ id, dataType: "text" })) };
  doc.nodes = [a, b, target];
  const event = { ...newEdge(a.id, target.id, "event"), targetPort: "left" };
  const left = { ...newEdge(b.id, target.id, "continuation"), targetPort: "left" };
  doc.edges = [event, left, { ...newEdge(b.id, target.id, "continuation"), targetPort: "right" }];
  const params = { doc, nodeId: target.id, kind: "continuation" as const, progress: 1 };
  const hub = computeInputHubLayout({ ...params, portId: "left" })!;
  assert.deepEqual(hub.portPoint, endpoint(doc, target.id, "continuation", "in", false, undefined, undefined, "left"));
  assert.deepEqual(new Set(hub.satellites.map(sat => sat.edge)), new Set([left, event]));
  assert.equal(computeInputHubLayout({ ...params, portId: "right" }), null);
  assert.equal(edgeAtInputPort({ ...target, flowType: "flowspace/composite.demo" }, event, "continuation", "left"), false);
  assert.equal(edgeAtInputPort({ ...target, flowType: "flowspace/composite.demo" }, event, "event", "left"), true);
  const catalog = nodeCreateCatalog(doc);
  assert.ok(wireCreateEntries(catalog, { portKind: "event", direction: "out", sourceNode: a }).some(entry => entry.selection.action === "create-node" && entry.selection.flowType === "flowspace/script"));
  assert.equal(wireCreateEntries(catalog, { portKind: "continuation", direction: "out", sourceNode: target }).some(entry => entry.id === "cont-out-fork"), false);
});
