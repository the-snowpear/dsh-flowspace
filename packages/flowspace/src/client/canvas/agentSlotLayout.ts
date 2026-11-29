import { isLoadoutNode } from "../../core/nodes/loadout.ts";
import { hasSideEffects } from "../../core/nodes/policy.ts";
import { connectionPort } from "../../core/connect.ts";
import { canPlugSlot, expandAgentReferences, type ExpandedAgentReference } from "../../core/agentSlots.ts";
import type { AgentReferenceSlot } from "../../sdk/index.ts";
import type { AgentPromptPreview, FlowEdge, FlowNode, FlowspaceDocument, FlowspaceSnapshot } from "../../types.ts";
import { endpoint, type Box } from "../geometry.ts";

export const agentSlots: readonly AgentReferenceSlot[] = ["identity", "context", "inject", "skill", "tool", "check", "task"];
export const editableAgentSlots: readonly AgentReferenceSlot[] = ["identity", "context", "inject", "skill", "tool", "check"];
export const hasSlotPanel = (node: FlowNode | undefined): boolean => node?.kind === "agent" || !!node && isLoadoutNode(node);
export const slotIcons: Record<AgentReferenceSlot, string> = {
  identity: "person", context: "file", inject: "chat", skill: "star", tool: "bolt", check: "check", task: "play",
};
export interface AgentSlotLayout {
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
  if (slot === "inject") return true;
  return false;
}
export function slotReferenceRestricted(reference: ExpandedAgentReference): boolean {
  return reference.slot === "tool" && !!reference.edge.readOnlyOverride && hasSideEffects(reference.source);
}
export function slotEdges(doc: FlowspaceDocument, nodeId: string, slot: AgentReferenceSlot): FlowEdge[] {
  return slot === "task" ? doc.edges.filter(edge => edge.target === nodeId && edge.kind === "continuation")
    : agentAssembly(doc, nodeId).references.filter(reference => reference.slot === slot).map(reference => reference.edge);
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
/** The float never changes document geometry or the actual reference endpoint. */
export function agentSlotLayout(doc: FlowspaceDocument, nodeId: string, progress: number, lod: boolean,
  isVisible: (node: FlowNode | undefined) => boolean, expanded?: Set<string>): AgentSlotLayout | null {
  const node = doc.nodes.find(node => node.id === nodeId);
  if (lod || !node || !hasSlotPanel(node) || !isVisible(node)) return null;
  const point = endpoint(doc, nodeId, "reference", "in", false, expanded);
  // The gap leaves room for the visible cable that runs from the panel's bus into the port.
  const width = 184, height = 420, gap = 10;
  const viewLeft = -doc.viewport.x / doc.viewport.zoom, viewTop = -doc.viewport.y / doc.viewport.zoom;
  const left = point.x - width - gap;
  const x = left < viewLeft + 12 ? point.x + point.box.w + gap : left;
  const y = Math.max(viewTop + 12, point.y - 22);
  const panelBox = { x, y, w: width, h: height };
  const gapLeft = Math.min(point.x, x + (x < point.x ? width : 0));
  const gapRight = Math.max(point.x, x + (x < point.x ? width : 0));
  // The corridor only bridges the gap near the port, so it never blocks canvas space beside a short panel.
  const corridorTop = Math.min(y, point.y - 16);
  return { nodeId, progress, portPoint: { x: point.x, y: point.y }, panelBox,
    corridorBox: { x: gapLeft - 6, y: corridorTop, w: gapRight - gapLeft + 12, h: Math.max(point.y + 72 - corridorTop, 96) } };
}
