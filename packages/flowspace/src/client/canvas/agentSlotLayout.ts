import { isLoadoutNode } from "../../core/nodes/loadout.ts";
import { connectionPort } from "../../core/connect.ts";
import { canPlugSlot, effectiveReferenceSlot } from "../../core/agentSlots.ts";
import type { AgentReferenceSlot } from "../../sdk/index.ts";
import type { FlowEdge, FlowNode, FlowspaceDocument } from "../../types.ts";
import { endpoint, type Box } from "../geometry.ts";

export const agentSlots: readonly AgentReferenceSlot[] = ["identity", "context", "inject", "skill", "tool", "check", "task"];
export const editableAgentSlots: readonly AgentReferenceSlot[] = ["identity", "context", "inject", "skill", "tool", "check"];
export const hasSlotPanel = (node: FlowNode | undefined): boolean => node?.kind === "agent" || !!node && isLoadoutNode(node);
export const slotIcons: Record<AgentReferenceSlot, string> = {
  identity: "person", context: "file", inject: "chat", skill: "book", tool: "bolt", check: "check", task: "play",
};
export interface AgentSlotLayout {
  nodeId: string;
  progress: number;
  portPoint: { x: number; y: number };
  panelBox: Box;
  corridorBox: Box;
}
export function slotEdges(doc: FlowspaceDocument, nodeId: string, slot: AgentReferenceSlot): FlowEdge[] {
  const nodes = new Map(doc.nodes.map(node => [node.id, node]));
  return doc.edges.filter(edge => {
    if (edge.target !== nodeId) return false;
    if (slot === "task") return edge.kind === "continuation";
    const source = nodes.get(edge.source);
    return edge.kind === "reference" && source && effectiveReferenceSlot(source, edge) === slot;
  }).toSorted((a, b) => (a.slotOrder ?? 0) - (b.slotOrder ?? 0));
}
export function slotAccepts(source: FlowNode, slot: AgentReferenceSlot, sourcePort?: string): boolean {
  return editableAgentSlots.includes(slot) && canPlugSlot(source, slot, {
    port: connectionPort(source, "reference", "out", sourcePort),
  }).ok;
}
export function reorderSlotEdges(doc: FlowspaceDocument, nodeId: string, slot: AgentReferenceSlot, edgeId: string, beforeId?: string): void {
  const edges = slotEdges(doc, nodeId, slot);
  const moved = edges.find(edge => edge.id === edgeId);
  if (!moved || edgeId === beforeId) return;
  const ordered = edges.filter(edge => edge !== moved);
  const index = beforeId ? ordered.findIndex(edge => edge.id === beforeId) : ordered.length;
  ordered.splice(index < 0 ? ordered.length : index, 0, moved);
  ordered.forEach((edge, order) => { edge.slotOrder = order; });
}
/** The float never changes document geometry or the actual reference endpoint. */
export function agentSlotLayout(doc: FlowspaceDocument, nodeId: string, progress: number, lod: boolean,
  isVisible: (node: FlowNode | undefined) => boolean, expanded?: Set<string>): AgentSlotLayout | null {
  const node = doc.nodes.find(node => node.id === nodeId);
  if (lod || !node || !hasSlotPanel(node) || !isVisible(node)) return null;
  const point = endpoint(doc, nodeId, "reference", "in", false, expanded);
  const width = 324, height = 504;
  const viewLeft = -doc.viewport.x / doc.viewport.zoom, viewTop = -doc.viewport.y / doc.viewport.zoom;
  const left = point.x - width - 24;
  const x = left < viewLeft + 12 ? point.x + point.box.w + 24 : left;
  const y = Math.max(viewTop + 12, point.y - 50);
  const panelBox = { x, y, w: width, h: height };
  const gapLeft = Math.min(point.x, x + (x < point.x ? width : 0));
  const gapRight = Math.max(point.x, x + (x < point.x ? width : 0));
  return { nodeId, progress, portPoint: { x: point.x, y: point.y }, panelBox,
    corridorBox: { x: gapLeft - 6, y, w: gapRight - gapLeft + 12, h: height } };
}
