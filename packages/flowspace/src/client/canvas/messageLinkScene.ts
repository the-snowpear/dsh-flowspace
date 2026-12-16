import type { MessageLink } from "../../sdk/index.ts";
import type { FlowNode, FlowspaceDocument, FlowspaceSnapshot, WireRoutingMode } from "../../types.ts";
import { canLinkMessage, messagePortPoint } from "../../core/messages.ts";
import { uid } from "../../core/document.ts";
import { BoxIndex } from "../boxIndex.ts";
import { collapsedAncestor, groupBox, inferGroupPorts, nodeBox, type Box } from "../geometry.ts";
import { insertWireWaypoint, routeMessagePath } from "../wireRouting.ts";
import { pathExtent, sampleWirePath } from "../sceneWires.ts";

export function newMessageLink(a: string, b: string, direction: MessageLink["direction"] = "both"): MessageLink {
  return { id: uid(), a: { nodeId: a, portId: "message" }, b: { nodeId: b, portId: "message" }, direction, enabled: true,
    delivery: { a: { whenBusy: "next-step", whenIdle: "hold" }, b: { whenBusy: "next-step", whenIdle: "hold" } }, limits: { maxHops: 8, perMinute: 20 } };
}

export function messageDirection(doc: FlowspaceDocument, a: string, b: string): MessageLink["direction"] | undefined {
  return (["both", "a-to-b", "b-to-a"] as const).find(direction => canLinkMessage(doc,
    { nodeId: a, portId: "message" }, { nodeId: b, portId: "message" }, { direction }).ok);
}

export interface MessageWireLayout {
  link: MessageLink;
  from: { x: number; y: number; box: Box };
  to: { x: number; y: number; box: Box };
  sourceId: string;
  targetId: string;
  path: string;
  extent: Box;
  label: { x: number; y: number };
  broken: boolean;
  held: number;
  /** Messages archived or accepted but not yet confirmed by the receiver. */
  inflight: number;
  pulseAt?: number;
  pulseBack?: boolean;
}
/** Reverse sampled geometry for the opposite direction without rerouting across cards. */
export function reverseMessagePath(path: string): string {
  return sampleWirePath(path).toReversed().map(({ point }, index) => `${index ? "L" : "M"} ${point.x} ${point.y}`).join(" ");
}
export function messageWireProjection(wire: MessageWireLayout) {
  const backwards = wire.link.direction === "b-to-a";
  const reverse = backwards || wire.pulseBack ? reverseMessagePath(wire.path) : undefined;
  return {
    from: backwards ? wire.to : wire.from, to: backwards ? wire.from : wire.to,
    sourceId: backwards ? wire.targetId : wire.sourceId, targetId: backwards ? wire.sourceId : wire.targetId,
    path: backwards ? reverse! : wire.path,
    pulsePath: wire.pulseBack ? reverse! : wire.path,
    messageWaypoints: backwards ? wire.link.waypoints?.toReversed() : wire.link.waypoints,
  };
}
/** Hit testing uses the saved A-to-B path even when delivery is projected B-to-A. */
export function insertMessageWaypoint(wire: Pick<MessageWireLayout, "link" | "path">, point: { x: number; y: number }) {
  const waypoints = wire.link.waypoints ?? [];
  const legs: { x: number; y: number }[][] = [[]];
  for (const { point: sample } of sampleWirePath(wire.path)) {
    const next = waypoints[legs.length - 1];
    legs.at(-1)!.push(sample);
    if (next && next.x === sample.x && next.y === sample.y) legs.push([sample]);
  }
  return insertWireWaypoint(waypoints, { legs }, point);
}

export function messagePath(from: { x: number; y: number }, to: { x: number; y: number }, waypoints: readonly { x: number; y: number }[] = []): string {
  if (waypoints.length) {
    const first = waypoints[0], last = waypoints.at(-1)!;
    return "M " + from.x + " " + from.y + " C " + from.x + " " + (from.y + 40) + " " + first.x + " " + first.y + " " + first.x + " " + first.y +
      waypoints.slice(1).map(point => " L " + point.x + " " + point.y).join("") +
      " C " + last.x + " " + last.y + " " + to.x + " " + (to.y + 40) + " " + to.x + " " + to.y;
  }
  const depth = Math.max(48, Math.min(180, Math.abs(from.x - to.x) * .22 + Math.abs(from.y - to.y) * .12));
  const bottom = Math.max(from.y, to.y) + depth;
  return "M " + from.x + " " + from.y + " C " + from.x + " " + bottom + " " + to.x + " " + bottom + " " + to.x + " " + to.y;
}
export function messageEndpointBox(doc: FlowspaceDocument, node: FlowNode, lod: boolean, expanded: Set<string>, previewHeights?: Map<string, number>) {
  const group = collapsedAncestor(doc, node.id);
  if (group) {
    const ports = inferGroupPorts(doc, group).filter(port => !port.hidden);
    const rows = Math.max(ports.filter(port => port.direction === "in").length, ports.filter(port => port.direction === "out").length);
    return { id: group.id, box: groupBox(group, rows, { doc, lod, keepExpandedIds: expanded }) };
  }
  return { id: node.id, box: nodeBox(node, lod, expanded.has(node.id), previewHeights?.get(node.id)) };
}
export function messageEndpointPoint(doc: FlowspaceDocument, node: FlowNode, endpoint: { id: string; box: Box }) {
  const point = messagePortPoint(endpoint.box);
  if (endpoint.id === node.id) return point;
  const members = new Set<string>();
  for (const link of doc.messageLinks ?? []) {
    const a = collapsedAncestor(doc, link.a.nodeId)?.id ?? link.a.nodeId;
    const b = collapsedAncestor(doc, link.b.nodeId)?.id ?? link.b.nodeId;
    if (a === b) continue;
    if (a === endpoint.id) members.add(link.a.nodeId);
    if (b === endpoint.id) members.add(link.b.nodeId);
  }
  const ids = [...members].sort();
  const index = ids.indexOf(node.id);
  const gap = Math.min(26, Math.max(1, (endpoint.box.w - 48) / Math.max(1, ids.length - 1)));
  return { x: point.x - gap * (ids.length - 1 - Math.max(0, index)), y: point.y };
}

export function groupedMessagePorts(wires: MessageWireLayout[], nodesById: Map<string, FlowNode>) {
  const groups = new Map<string, { point: { x: number; y: number }; nodeId: string; links: number; held: number }>();
  for (const wire of wires) for (const [id, point, nodeId] of [[wire.sourceId, wire.from, wire.link.a.nodeId], [wire.targetId, wire.to, wire.link.b.nodeId]] as const) {
    if (nodesById.get(id)?.kind !== "group") continue;
    const key = JSON.stringify([id, nodeId]), previous = groups.get(key);
    groups.set(key, { point, nodeId, links: (previous?.links ?? 0) + 1, held: (previous?.held ?? 0) + wire.held });
  }
  return groups;
}

export function buildMessageWires(doc: FlowspaceDocument, snapshot: FlowspaceSnapshot | null, lod: boolean, expanded: Set<string>,
  visible: (node: FlowNode | undefined, allowCollapsed?: boolean) => boolean, previewHeights?: Map<string, number>,
  routing?: { mode: WireRoutingMode; boxes: Box[] }): MessageWireLayout[] {
  const nodes = new Map(doc.nodes.map(node => [node.id, node]));
  const summaries = new Map(snapshot?.messageSummaries?.map(summary => [summary.linkId, summary]));
  const broken = new Set(snapshot?.diagnostics?.flatMap(item => item.messageLinkId ? [item.messageLinkId] : []));
  return (doc.messageLinks ?? []).flatMap(link => {
    const a = nodes.get(link.a.nodeId), b = nodes.get(link.b.nodeId);
    if (!a || !b || !visible(a, true) || !visible(b, true)) return [];
    const fromBox = messageEndpointBox(doc, a, lod, expanded, previewHeights), toBox = messageEndpointBox(doc, b, lod, expanded, previewHeights);
    if (fromBox.id === toBox.id) return [];
    const from = { ...messageEndpointPoint(doc, a, fromBox), box: fromBox.box }, to = { ...messageEndpointPoint(doc, b, toBox), box: toBox.box };
    const path = routing?.mode === "avoid" && !link.waypoints?.length ? routeMessagePath(from, to, routing.boxes) : messagePath(from, to, link.waypoints);
    const samples = sampleWirePath(path), mid = samples[Math.floor(samples.length / 2)]?.point ?? from;
    const summary = summaries.get(link.id);
    const latest = summary?.recent.filter(message => message.state === "accepted" || message.state === "delivered")
      .toSorted((a, b) => b.updatedAt - a.updatedAt)[0];
    return [{ link, from, to, sourceId: fromBox.id, targetId: toBox.id, path, extent: pathExtent(path), label: mid,
      broken: broken.has(link.id), held: summary?.counts.held ?? 0,
      inflight: (summary?.counts.pending ?? 0) + (summary?.counts.accepted ?? 0),
      pulseAt: latest?.updatedAt, pulseBack: latest?.from.nodeId === link.b.nodeId }];
  });
}
export class MessageWireIndex {
  private boxes = new BoxIndex<string>();
  private rows = new Map<string, { wire: MessageWireLayout; points: ReturnType<typeof sampleWirePath> }>();
  constructor(wires: MessageWireLayout[]) {
    for (const wire of wires) { this.boxes.set(wire.link.id, wire.extent); this.rows.set(wire.link.id, { wire, points: sampleWirePath(wire.path) }); }
  }
  hit(point: { x: number; y: number }, tolerance: number): MessageWireLayout | undefined {
    let nearest: MessageWireLayout | undefined, distance = tolerance * tolerance;
    for (const id of this.boxes.query({ x: point.x - tolerance, y: point.y - tolerance, w: tolerance * 2, h: tolerance * 2 })) {
      const row = this.rows.get(id)!;
      for (let index = 1; index < row.points.length; index++) {
        const a = row.points[index - 1].point, b = row.points[index].point;
        const dx = b.x - a.x, dy = b.y - a.y, length = dx * dx + dy * dy;
        const t = length ? Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / length)) : 0;
        const gap = (point.x - a.x - dx * t) ** 2 + (point.y - a.y - dy * t) ** 2;
        if (gap <= distance) { distance = gap; nearest = row.wire; }
      }
    }
    return nearest;
  }
}
