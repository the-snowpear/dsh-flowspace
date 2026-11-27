import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { emptyDocument, newControlAgentNode, newNode, newEdge, newFlowNode } from "../src/core/document.ts";
import { canConnect } from "../src/core/connect.ts";
import { eventQuickCreateEntries } from "../src/client/QuickCreateMenu.tsx";
import { EventSettings } from "../src/client/nodes/InteractionViews.tsx";
import { buildMessageWires, groupedMessagePorts, messagePath, messageWireProjection } from "../src/client/canvas/messageLinkScene.ts";
import { newMessageLink } from "../src/client/canvas/messageLinkScene.ts";
import { nodeBox } from "../src/client/geometry.ts";
import { sampleWirePath, buildRoutingResult, RouteObstacles } from "../src/client/sceneWires.ts";
import { MiniGraph } from "../src/client/surfaces/MiniGraph.tsx";
import { setLanguage } from "../src/client/i18n.ts";
import { DirectorService } from "../src/host/directorService.ts";
import { createHostState } from "../src/host/state.ts";
import { OperatorService } from "../src/host/operatorService.ts";
import { triggerFixture } from "./trigger-fixture.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";

function jsx(t: TestContext) {
  const globals = globalThis as typeof globalThis & { React?: typeof React }, previous = globals.React;
  globals.React = React; setLanguage("en"); t.after(() => { globals.React = previous; setLanguage("zh"); });
}

test("Step 4 event drop menu offers six valid targets including a cooled Agent", () => {
  const source = newNode("agent", 0, 0), entries = eventQuickCreateEntries(); assert.equal(entries.length, 6);
  const targets: string[] = [];
  for (const { selection } of entries) {
    assert.equal(selection.action, "create-node"); if (selection.action !== "create-node") throw Error("Expected node");
    const target = selection.flowType ? newFlowNode(selection.flowType, 400, 0) : newNode(selection.nodeKind, 400, 0);
    targets.push(selection.flowType ?? target.kind); assert.equal(canConnect({ ...selection.edgePatch, source, target, kind: "event" }).ok, true);
    if (target.kind === "agent") assert.equal(selection.edgePatch?.event?.cooldownMs, 1000);
  }
  assert.deepEqual(targets.sort(), ["agent", "board", "note", "flowspace/notice", "flowspace/assign", "flowspace/condition"].sort());
});

test("Step 4 EventSettings renders all nine lifecycle/streaming choices without a mode selector", t => {
  jsx(t); const edge = { ...newEdge("a", "b", "event"), event: { kinds: ["container", "tool"] as ("container" | "tool")[], cooldownMs: 1000 } };
  const html = renderToStaticMarkup(React.createElement(EventSettings, { edge, edit() {} }));
  assert.match(html, /Lifecycle events/); assert.match(html, /Streaming events/); assert.equal((html.match(/type="checkbox"/g) ?? []).length, 9);
  assert.doesNotMatch(html, /choice-buttons/); assert.match(html, /Requires a cooldown/);
});

test("Step 4 message routing avoids intervening cards and uses the same geometry in Worker results", () => {
  const a = newNode("agent", 0, 0), b = newNode("agent", 950, 0), blocker = newNode("note", 480, 200);
  const link = newMessageLink(a.id, b.id), doc = { ...emptyDocument(), nodes: [a, b, blocker], messageLinks: [link] };
  const boxes = doc.nodes.map(node => nodeBox(node)), obstacle = boxes[2]; obstacle.h = 500;
  const [wire] = buildMessageWires(doc, null, false, new Set(), () => true, undefined, { mode: "avoid", boxes });
  assert.notEqual(wire.path, messagePath(wire.from, wire.to));
  for (const { point } of sampleWirePath(wire.path)) assert.ok(!(point.x > obstacle.x && point.x < obstacle.x + obstacle.w && point.y > obstacle.y && point.y < obstacle.y + obstacle.h), JSON.stringify(point));
  const obstacles = new RouteObstacles(); obstacles.update(boxes);
  const result = buildRoutingResult({ kind: "guide", id: link.id, key: "same", from: wire.from, to: wire.to, mode: "avoid", edgeKind: "reference", message: true }, obstacles);
  assert.equal(result.kind, "guide"); if (result.kind === "guide") assert.equal(result.entry.path, wire.path);
  assert.equal(messageWireProjection(wire).path, wire.path, "canvas projection must retain the obstacle route");
  const back = messageWireProjection({ ...wire, link: { ...link, direction: "b-to-a" }, pulseBack: true });
  assert.equal(back.path, back.pulsePath);
  const reversed = sampleWirePath(back.path);
  assert.deepEqual(reversed[0].point, { x: wire.to.x, y: wire.to.y });
  assert.deepEqual(reversed.at(-1)?.point, { x: wire.from.x, y: wire.from.y });
  for (const { point } of reversed) assert.ok(!(point.x > obstacle.x && point.x < obstacle.x + obstacle.w && point.y > obstacle.y && point.y < obstacle.y + obstacle.h));
  link.waypoints = [{ x: 400, y: 1100 }];
  const [manual] = buildMessageWires(doc, null, false, new Set(), () => true, undefined, { mode: "avoid", boxes });
  assert.equal(manual.path, messagePath(manual.from, manual.to, link.waypoints));
});

test("Step 4 folded group ports retain every member and aggregate real held counts without overlap", () => {
  const group = { ...newNode("group", 0, 0), collapsed: true }, a = { ...newNode("agent", 0, 100), parentId: group.id },
    b = { ...newNode("agent", 200, 100), parentId: group.id }, c = newNode("agent", 1000, 0), d = newNode("agent", 1600, 0);
  const links = [newMessageLink(a.id, c.id), newMessageLink(a.id, d.id), newMessageLink(b.id, c.id), newMessageLink(a.id, b.id)];
  const doc = { ...emptyDocument(), nodes: [group, a, b, c, d], messageLinks: links };
  const snapshot = { messageSummaries: links.map((link, i) => ({ linkId: link.id, counts: { held: i + 1 }, recent: [] })) } as never;
  const wires = buildMessageWires(doc, snapshot, true, new Set(), () => true);
  assert.equal(wires.length, 3); assert.equal(doc.messageLinks.length, 4);
  const ports = [...groupedMessagePorts(wires, new Map(doc.nodes.map(node => [node.id, node]))).values()];
  assert.equal(ports.length, 2); const pa = ports.find(port => port.nodeId === a.id)!, pb = ports.find(port => port.nodeId === b.id)!;
  assert.deepEqual([pa.links, pa.held, pb.links, pb.held], [2, 3, 1, 3]); assert.notEqual(pa.point.x, pb.point.x);
});

test("Step 4 MiniGraph renders a distinct message link from its explicit template collection", t => {
  jsx(t); const a = newNode("agent", 0, 0), b = newNode("agent", 700, 0), link = newMessageLink(a.id, b.id);
  const html = renderToStaticMarkup(React.createElement(MiniGraph, { nodes: [a, b], edges: [], messageLinks: [link], wireRouting: "avoid" }));
  assert.match(html, /class="mg-message"/); assert.ok(html.includes('data-message-link-id="' + link.id + '"')); assert.doesNotMatch(html, /class="mg-flow/);
});

test("Step 4 director catalog explains independent message ports and audit includes add/update/delete link IDs", async t => {
  const actor = newControlAgentNode("director", 0, 0); actor.sessionId = "director"; actor.trustTier = "autonomous";
  const a = newNode("agent", 500, 0), b = newNode("agent", 1000, 0), state = createHostState(); state.doc.nodes = [actor, a, b];
  const service = new DirectorService({ state, ctx: { tools: { register: () => () => {} } }, publish() {}, requestApproval: async () => true,
    saveDocument: async (doc: typeof state.doc) => doc, transact: async (work: () => Promise<unknown>) => work() } as never); t.after(() => service.dispose());
  const catalog = service.readDocument({ section: "node_catalog" }, actor.sessionId) as any;
  assert.equal(catalog.catalog.messagePort.id, "message"); assert.equal(catalog.catalog.messageLinks.collection, "messageLinks");
  assert.match(catalog.catalog.messageLinks.rule, /send_message.*团队/);
  const created = await service.applyChanges({ expectedRevision: state.doc.docRevision ?? 0, summary: "connect", ops: [{ op: "add_message_link", clientId: "$m", a: { nodeId: a.id, portId: "message" }, b: { nodeId: b.id, portId: "message" } }] }, actor.sessionId);
  const id = created.idMap.$m; assert.ok(state.controlAudit.at(-1)?.targetIds.includes(id));
  await service.applyChanges({ expectedRevision: state.doc.docRevision ?? 0, summary: "rename", ops: [{ op: "update_message_link", messageLinkId: id, patch: { title: "Signal" } }] }, actor.sessionId);
  assert.ok(state.controlAudit.at(-1)?.targetIds.includes(id));
  await service.applyChanges({ expectedRevision: state.doc.docRevision ?? 0, summary: "disconnect", ops: [{ op: "remove_message_link", messageLinkId: id }] }, actor.sessionId);
  assert.ok(state.controlAudit.at(-1)?.targetIds.includes(id)); assert.deepEqual(state.doc.messageLinks, []);
});

test("Step 4 operator inspects and skips the unified trigger inbox with audit and scope checks", async t => {
  const actor = newControlAgentNode("operator", 0, 0); actor.sessionId = "operator"; actor.trustTier = "autonomous";
  const trigger = newFlowNode("flowspace/trigger", 600, 0); trigger.config = { mode: "variable" }; trigger.trigger = { enabled: true };
  const state = createHostState(); state.doc.nodes = [actor, trigger]; const f = triggerFixture(state.doc); t.after(() => f.runtime.dispose());
  await f.runtime.variableChanged("v", snapshotWithContent(trigger, { dataType: "text", value: "42" }), "write");
  const service = new OperatorService({ state, ctx: { tools: { register: () => () => {} } }, triggers: f.runtime, scheduler: {}, publish() {} } as never); t.after(() => service.dispose());
  const result = await service.inspect({ view: "triggers" }, actor.sessionId) as any;
  assert.equal(result.triggers[0].queuedCount, 1); assert.equal(result.triggers[0].inbox[0].summary, "42");
  await service.skipTriggerInbox(trigger.id, actor.sessionId); assert.equal(f.runtime.inbox(trigger.id).length, 0);
  assert.equal(state.controlAudit.at(-1)?.tool, "canvas_trigger_skip");
  await assert.rejects(() => service.skipTriggerInbox("outside", actor.sessionId), /作用域/);
});
