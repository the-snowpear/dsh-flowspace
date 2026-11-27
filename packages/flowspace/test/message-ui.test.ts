import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { emptyDocument, newNode } from "../src/core/document.ts";
import { messagePortPoint } from "../src/core/messages.ts";
import { launchPlan } from "../src/core/graph.ts";
import { nodeBox } from "../src/client/geometry.ts";
import { buildMessageWires, MessageWireIndex, messageEndpointBox, messagePath } from "../src/client/canvas/messageLinkScene.ts";
import { messageDirection, newMessageLink } from "../src/client/canvas/messageLinkScene.ts";
import { removeCanvasNodes } from "../src/client/canvas/canvasGraphOps.ts";
import { overviewPorts } from "../src/client/canvas/overviewScene.ts";
import { CanvasPointerDispatcher } from "../src/client/canvas/CanvasPointerDispatcher.ts";
import { BoxIndex } from "../src/client/boxIndex.ts";
import { InspectorMessageLinkSection } from "../src/client/surfaces/InspectorMessageLinkSection.tsx";
import { setLanguage } from "../src/client/i18n.ts";
function jsx(t: TestContext) {
  const globals = globalThis as typeof globalThis & { React?: typeof React };
  const previous = globals.React; globals.React = React; setLanguage("en");
  t.after(() => { setLanguage("zh"); if (previous) globals.React = previous; else delete globals.React; });
}

test("message ports share one bottom-edge coordinate across expanded, compact and overview hit targets", () => {
  const node = newNode("agent", 200, 100);
  const links = [newMessageLink(node.id, "peer")];
  for (const compact of [false, true]) {
    const box = nodeBox(node, compact), point = messagePortPoint(box);
    const port = overviewPorts(node, box, { incoming: new Map(), outgoing: new Map() }, links).find(port => port.kind === "message")!;
    assert.deepEqual({ x: box.x + port.x, y: box.y + port.y }, point);
    assert.equal(point.x, box.x + box.w - 44);
    assert.equal(point.y, box.y + box.h);
    assert.equal(port.linked, true);
    const card = { id: node.id, node, box, kind: "node" as const, visual: {
      title: node.title, detail: "", icon: "agent", kind: "agent", status: "draft", width: box.w, height: box.h, ports: [port],
    } };
    const index = new BoxIndex<string>(); index.set(node.id, box);
    const dispatcher = new CanvasPointerDispatcher({ cards: new Map([[node.id, card]]), index, catalogVersion: 0 }, []);
    assert.equal(dispatcher.cardAt({ x: point.x, y: point.y + 4 }, 1)?.port?.kind, "message");
  }
});

test("message wires remain outside execution edges and connect bidirectionally with safe idle defaults", () => {
  const a = newNode("agent", 0, 0), b = newNode("agent", 600, 0);
  const doc = { ...emptyDocument(), nodes: [a, b] };
  const before = launchPlan(doc, { kind: "global", nodeIds: [] }, new Set(), new Set());
  const link = newMessageLink(a.id, b.id);
  assert.deepEqual(link.delivery, { a: { whenBusy: "next-step", whenIdle: "hold" }, b: { whenBusy: "next-step", whenIdle: "hold" } });
  assert.equal(messageDirection(doc, a.id, b.id), "both");
  doc.messageLinks = [link];
  assert.equal(messageDirection(doc, a.id, b.id), undefined);
  assert.equal(messageDirection(doc, b.id, a.id), undefined);
  assert.deepEqual(launchPlan(doc, { kind: "global", nodeIds: [] }, new Set(), new Set()), before);
  assert.equal(doc.edges.length, 0);
  const wires = buildMessageWires(doc, null, false, new Set(), () => true);
  assert.equal(wires.length, 1);
  const indexed = new MessageWireIndex(wires);
  assert.equal(indexed.hit(wires[0].label, 10)?.link.id, link.id);
  assert.equal(indexed.hit({ x: -1000, y: -1000 }, 10), undefined);
  removeCanvasNodes(doc, [a.id]);
  assert.equal(doc.messageLinks.length, 0);
});

test("collapsed group message endpoints share the bottom proxy and internal links disappear only visually", () => {
  const group = { ...newNode("group", 100, 100), collapsed: true };
  const a = { ...newNode("agent", 150, 150), parentId: group.id };
  const b = { ...newNode("agent", 300, 150), parentId: group.id };
  const external = newNode("agent", 900, 100);
  const doc = { ...emptyDocument(), nodes: [group, a, b, external], messageLinks: [newMessageLink(a.id, b.id), newMessageLink(a.id, external.id)] };
  const wires = buildMessageWires(doc, null, true, new Set(), () => true);
  assert.equal(wires.length, 1);
  assert.equal(wires[0].sourceId, group.id);
  const box = messageEndpointBox(doc, a, true, new Set()).box;
  assert.deepEqual({ x: wires[0].from.x, y: wires[0].from.y }, messagePortPoint(box));
  assert.equal(doc.messageLinks.length, 2);
});

test("message paths use bottom tangents and preserve user waypoints", () => {
  const from = { x: 10, y: 20 }, to = { x: 500, y: 120 };
  const path = messagePath(from, to);
  assert.match(path, /^M 10 20 C 10 /);
  assert.ok(path.endsWith("500 120"));
  const bends = messagePath(from, to, [{ x: 100, y: 300 }, { x: 300, y: 300 }]);
  assert.match(bends, /L 300 300/);
  assert.ok(bends.endsWith("500 120"));
});

test("message inspector offers independent delivery and Host grants without exposing workflow controls", (t) => {
  jsx(t);
  const a = newNode("agent", 0, 0), b = newNode("agent", 600, 0), link = newMessageLink(a.id, b.id);
  const doc = { ...emptyDocument(), nodes: [a, b], messageLinks: [link] };
  const markup = renderToStaticMarkup(React.createElement(InspectorMessageLinkSection, { doc, snapshot: null,
    bridge: {} as never, link, edit() {}, remove() {}, setPaused() {},
  }));
  assert.match(markup, /Both directions/);
  assert.match(markup, /Hold without waking/);
  assert.match(markup, /Allow waking this endpoint/);
  assert.match(markup, /Pause all messages/);
  assert.match(markup, /Message history/);
  assert.doesNotMatch(markup, /Run workflow|Max rounds|Always include/);
});
