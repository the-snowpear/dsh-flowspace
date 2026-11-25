import type { MessageLink } from "../../sdk/index.ts";
import type { FlowNode, FlowspaceDocument, FlowspaceSnapshot } from "../../types.ts";
import { messagePortPoint } from "../../core/messages.ts";
import { BoxIndex } from "../boxIndex.ts";
import { collapsedAncestor, groupBox, inferGroupPorts, nodeBox, type Box } from "../geometry.ts";
import { pathExtent, sampleWirePath } from "../sceneWires.ts";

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
  pulseAt?: number;
  pulseBack?: boolean;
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
export function buildMessageWires(doc: FlowspaceDocument, snapshot: FlowspaceSnapshot | null, lod: boolean, expanded: Set<string>,
  visible: (node: FlowNode | undefined, allowCollapsed?: boolean) => boolean, previewHeights?: Map<string, number>): MessageWireLayout[] {
  const nodes = new Map(doc.nodes.map(node => [node.id, node]));
  const summaries = new Map(snapshot?.messageSummaries?.map(summary => [summary.linkId, summary]));
  const broken = new Set(snapshot?.diagnostics?.flatMap(item => item.messageLinkId ? [item.messageLinkId] : []));
  return (doc.messageLinks ?? []).flatMap(link => {
    const a = nodes.get(link.a.nodeId), b = nodes.get(link.b.nodeId);
    if (!a || !b || !visible(a, true) || !visible(b, true)) return [];
    const fromBox = messageEndpointBox(doc, a, lod, expanded, previewHeights), toBox = messageEndpointBox(doc, b, lod, expanded, previewHeights);
    if (fromBox.id === toBox.id) return [];
    const from = { ...messagePortPoint(fromBox.box), box: fromBox.box }, to = { ...messagePortPoint(toBox.box), box: toBox.box };
    const path = messagePath(from, to, link.waypoints);
    const samples = sampleWirePath(path), mid = samples[Math.floor(samples.length / 2)]?.point ?? from;
    const summary = summaries.get(link.id);
    const latest = summary?.recent.filter(message => message.state === "accepted" || message.state === "delivered")
      .toSorted((a, b) => b.updatedAt - a.updatedAt)[0];
    return [{ link, from, to, sourceId: fromBox.id, targetId: toBox.id, path, extent: pathExtent(path), label: mid,
      broken: broken.has(link.id), held: summary?.counts.held ?? 0,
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
