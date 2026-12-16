import { isLoadoutNode } from "../../core/nodes/loadout.ts";
import { isUntrusted } from "../../core/untrusted.ts";
import { hasSideEffects } from "../../core/nodes/policy.ts";
import { connectionPort } from "../../core/connect.ts";
import { canPlugSlot, expandAgentReferences, isMessageSlot, type ExpandedAgentReference } from "../../core/agentSlots.ts";
import { agentReferenceSlots, type AgentReferenceSlot } from "../../sdk/index.ts";
import type { AgentPromptPreview, FlowEdge, FlowNode, FlowspaceDocument, FlowspaceSnapshot } from "../../types.ts";
import { clamp, type Box } from "../geometry.ts";

export const editableAgentSlots: readonly AgentReferenceSlot[] = agentReferenceSlots;
export const hasSlotPanel = (node: FlowNode | undefined): boolean => node?.kind === "agent" || !!node && isLoadoutNode(node);
export const slotIcons: Record<AgentReferenceSlot, string> = {
  identity: "person", skill: "star", context: "file", prompt: "sendTask", inject: "quote", tool: "bolt", check: "check",
};
export interface AgentSlotLayout {
  scale: number;
  nodeId: string;
  progress: number;
  portPoint: { x: number; y: number };
  panelBox: Box;
  corridorBox: Box;
}
/** Cards and the assembly panel consume the same expanded, deduplicated references. */
export function agentAssembly(doc: FlowspaceDocument, nodeId: string) {
  const nodes = new Map(doc.nodes.map(node => [node.id, node]));
  return {
    mounts: doc.edges.filter(edge => edge.kind === "reference" && edge.target === nodeId && isLoadoutNode(nodes.get(edge.source))),
    references: expandAgentReferences(doc, nodeId),
  };
}
export function agentSlotPreviewKey(doc: FlowspaceDocument, nodeId: string, snapshot: FlowspaceSnapshot | null): string {
  const nodes = new Map(doc.nodes.map(node => [node.id, node]));
  const targets = new Set([nodeId]), ids = new Set([nodeId]);
  for (const targetId of targets) for (const edge of doc.edges) {
    if (edge.kind !== "reference" || edge.target !== targetId) continue;
    ids.add(edge.source);
    if (isLoadoutNode(nodes.get(edge.source))) targets.add(edge.source);
  }
  return JSON.stringify([
    doc.nodes.filter(node => ids.has(node.id)).map(node => [node.id, node.kind, node.flowType, node.title, node.text,
      node.config, node.configVersion, node.resolvedPorts, node.sessionId, node.identityMode, node.taint, node.runMode,
      node.columns, node.items, node.selectedItems, node.cwd, node.branch, node.gitCommitOid, node.changesSessionId,
      node.terminalSessionId, node.terminalId, snapshot?.sourceVersions?.[node.id]]),
    doc.edges.filter(edge => edge.kind === "reference" && targets.has(edge.target)),
  ]);
}
export function slotReferenceReady(reference: ExpandedAgentReference, preview: AgentPromptPreview | undefined,
  snapshot: FlowspaceSnapshot | null): boolean {
  const { edge, source, slot, originEdgeId } = reference;
  if (slotReferenceRestricted(reference)) return false;
  if (snapshot?.diagnostics?.some(item => item.edgeId === edge.id || item.edgeId === originEdgeId)) return false;
  if (preview?.sections.some(section => section.edgeId === edge.id)) return true;
  // Tools and checks are runtime registrations, not system-prompt paragraphs.
  if (slot === "tool" || slot === "check") return slotAccepts(source, slot, edge.sourcePort);
  if (isMessageSlot(slot)) return true;
  return false;
}
export function slotReferenceRestricted(reference: ExpandedAgentReference): boolean {
  if (reference.slot === "prompt") return isUntrusted([reference.source, reference.edge.snapshotContent]);
  return reference.slot === "tool" && !!reference.edge.readOnlyOverride && hasSideEffects(reference.source);
}
export function slotEdges(doc: FlowspaceDocument, nodeId: string, slot: AgentReferenceSlot): FlowEdge[] {
  return agentAssembly(doc, nodeId).references.filter(reference => reference.slot === slot).map(reference => reference.edge);
}
export function slotAccepts(source: FlowNode, slot: AgentReferenceSlot, sourcePort?: string): boolean {
  return editableAgentSlots.includes(slot) && canPlugSlot(source, slot, {
    port: connectionPort(source, "reference", "out", sourcePort), taint: source.taint,
  }).ok;
}
export function reorderSlotEdges(doc: FlowspaceDocument, nodeId: string, slot: AgentReferenceSlot, edgeId: string, beforeId?: string): void {
  const edges = slotEdges(doc, nodeId, slot).filter(edge => doc.edges.includes(edge));
  const moved = edges.find(edge => edge.id === edgeId);
  if (!moved || edgeId === beforeId) return;
  const ordered = edges.filter(edge => edge !== moved);
  const index = beforeId ? ordered.findIndex(edge => edge.id === beforeId) : ordered.length;
  ordered.splice(index < 0 ? ordered.length : index, 0, moved);
  ordered.forEach((edge, order) => { if (edge.kind === "reference") edge.slotOrder = order; });
}
/** Position the floating panel in world coordinates while keeping its hub available for quick drags. */
export function sideSlotLayout(nodeId: string, direction: "in" | "out", progress: number, point: { x: number; y: number },
  viewport: Box, size: { w: number; h: number }, scale: number): AgentSlotLayout {
  const gap = 16 * scale, margin = 8 * scale;
  const width = Math.min(size.w * scale, viewport.w - 2 * margin);
  const height = Math.min(size.h * scale, viewport.h - 2 * margin);
  const leftRoom = point.x - viewport.x, rightRoom = viewport.x + viewport.w - point.x;
  const left = direction === "in" ? leftRoom >= width + gap || leftRoom > rightRoom : rightRoom < width + gap && leftRoom > rightRoom;
  const x = clamp(left ? point.x - width - gap : point.x + gap, viewport.x + margin, viewport.x + viewport.w - width - margin);
  const y = clamp(point.y - 22 * scale, viewport.y + margin, viewport.y + viewport.h - height - margin);
  const busX = left ? x + width : x;
  const socketEdge = point.x + (left ? -8 : 8) * scale;
  return { nodeId, progress, scale, portPoint: point, panelBox: { x, y, w: width, h: height },
    corridorBox: { x: Math.min(socketEdge, busX), y: point.y - gap, w: Math.abs(socketEdge - busX), h: 2 * gap } };
}
