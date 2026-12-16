import { hasSlotPanel } from "./agentSlotLayout.ts";
import { defaultSlotForSource } from "../../core/agentSlots.ts";
import type { AgentReferenceSlot } from "../../sdk/index.ts";
import type { ContextMode, ContinuationEdge, EventEdge, FlowEdge, FlowNode, FlowspaceDocument, ReferenceEdge, TeamSlot } from "../../types.ts";
import { connectionPort } from "../../core/connect.ts";
import { defaultDelivery } from "../../core/containers.ts";
import { groupDescendants, newEdge } from "../../core/document.ts";
import { portsOf } from "../../core/nodes/registry.ts";
import { MAX_TEAM_SLOTS, slotIdFor, staffNodes } from "../../core/team.ts";
import { nodeBox, reflowCanvasItem } from "../geometry.ts";
import { canCreateWire } from "../wireCompatibility.ts";
export { canCreateWire } from "../wireCompatibility.ts";
import { t } from "../i18n.ts";
import type { WireDropContext } from "../QuickCreateMenu.tsx";

export type RouteId =
  | "canvas"
  | "conversation"
  | "workflows"
  | "activity"
  | "settings"
  | "packs"
  | "team";

export interface PaletteEntry {
  id?: string;
  keywords?: string[];
  label: string;
  detail?: string;
  section: string;
  icon: string;
  fn: () => void;
}

export interface QuickCreateState {
  anchor: { x: number; y: number };
  world: { x: number; y: number };
  useDefaultPlacement?: boolean;
  wire: WireDropContext | null;
}

export interface PayloadPeekState {
  edgeId: string;
  anchor: { x: number; y: number };
}

export interface WireEnds {
  sourcePort?: string;
  targetPort?: string;
  sourceItemKey?: string;
  slot?: AgentReferenceSlot;
}
export type WireAnchor = WireEnds & {
  mode?: ContextMode;
  edgeId?: string;
  direction?: "in" | "out";
};

export const HOST_THEME_ATTRS = [
  "data-ds-dark-theme",
  "data-ds-light-theme",
  "data-theme",
  "class",
];

/**
 * Reads the DSH host theme from both `<html>` and `<body>` with one rule set, so the
 * first render and later MutationObserver updates agree (no dark→light flash on mount).
 */
export function detectHostDark(): boolean {
  if (typeof document === "undefined") return true;
  for (const el of [document.body, document.documentElement]) {
    if (!el) continue;
    if (el.hasAttribute("data-ds-dark-theme")) return true;
    if (el.hasAttribute("data-ds-light-theme")) return false;
    const attr = el.getAttribute("data-theme");
    if (attr === "dark") return true;
    if (attr === "light") return false;
    if (el.classList.contains("dark")) return true;
    if (el.classList.contains("light")) return false;
  }
  return typeof window !== "undefined" && window.matchMedia
    ? window.matchMedia("(prefers-color-scheme: dark)").matches
    : true;
}

export function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    Boolean(
      target.closest(
        'input, textarea, select, [contenteditable="true"], [contenteditable=""]',
      ),
    )
  );
}

export function wirePortIds(
  node: FlowNode,
  kind: FlowEdge["kind"],
  direction: "in" | "out",
): string[] {
  if (kind === "event" && !node.flowType?.startsWith("flowspace/composite.")) {
    return direction === "in"
      ? wirePortIds(node, "continuation", "in")
      : connectionPort(node, kind, direction)
        ? ["out"]
        : [];
  }
  if (node.kind === "flow") {
    return portsOf(node)
      .filter((port) => port.direction === direction && port.role === kind)
      .map((port) => port.id);
  }
  if (node.kind === "agent" && kind === "continuation" && direction === "out") return ["out", "error"];
  return connectionPort(node, kind, direction) ? [direction] : [];
}

export function droppedWireEnds(anchor: WireAnchor, portId?: string, slot = anchor.slot): WireEnds {
  return anchor.direction === "in" ? { sourcePort: portId, targetPort: anchor.targetPort, slot }
    : { sourcePort: anchor.sourcePort, targetPort: portId, sourceItemKey: anchor.sourceItemKey, slot };
}

export function checkDraggedWire(
  fixed: FlowNode,
  candidate: FlowNode,
  kind: FlowEdge["kind"],
  anchor: WireAnchor,
  portId: string | undefined,
  edges: FlowEdge[],
) {
  const ends =
    anchor.direction === "in"
      ? { source: candidate, target: fixed }
      : { source: fixed, target: candidate };
  return canCreateWire({ ...anchor, ...ends, ...droppedWireEnds(anchor, portId), kind, edges });
}

export function matchesWire(
  candidate: FlowEdge,
  edge: Pick<FlowEdge, "source" | "target" | "kind"> & WireEnds,
) {
  const candSlot = candidate.kind === "reference" ? (candidate.slot ?? "inject") : "inject";
  const edgeSlot = edge.kind === "reference" ? (edge.slot ?? "inject") : "inject";
  const candItem = candidate.kind === "reference" ? candidate.sourceItemKey : undefined;
  const edgeItem = edge.kind === "reference" ? edge.sourceItemKey : undefined;
  return (
    candidate.source === edge.source &&
    candidate.target === edge.target &&
    candidate.kind === edge.kind &&
    candSlot === edgeSlot &&
    candItem === edgeItem &&
    (candidate.sourcePort ?? "out") === (edge.sourcePort ?? "out") &&
    (candidate.targetPort ?? "in") === (edge.targetPort ?? "in")
  );
}

export type AnyEdgePatch = Partial<ContinuationEdge> | Partial<ReferenceEdge> | Partial<EventEdge>;

export function addWire(
  doc: FlowspaceDocument,
  source: FlowNode,
  target: FlowNode,
  kind: FlowEdge["kind"],
  patch: AnyEdgePatch = {},
) {
  let edge: FlowEdge;
  if (kind === "reference") {
    const refPatch = patch as Partial<ReferenceEdge>;
    const refEdge: ReferenceEdge = {
      ...(newEdge(source.id, target.id, "reference") as ReferenceEdge),
      ...refPatch,
      kind: "reference",
      source: source.id,
      target: target.id,
    };
    if (hasSlotPanel(target) && refEdge.slot === undefined) {
      refEdge.slot = defaultSlotForSource(source, { port: connectionPort(source, kind, "out", refEdge.sourcePort) });
    }
    edge = refEdge;
  } else if (kind === "event") {
    const evtPatch = patch as Partial<EventEdge>;
    edge = {
      ...(newEdge(source.id, target.id, "event") as EventEdge),
      ...evtPatch,
      kind: "event",
      source: source.id,
      target: target.id,
    };
  } else {
    const contPatch = patch as Partial<ContinuationEdge>;
    const delivery = defaultDelivery(target);
    edge = {
      ...(newEdge(source.id, target.id, "continuation") as ContinuationEdge),
      ...(delivery ? { delivery } : {}),
      ...contPatch,
      kind: "continuation",
      source: source.id,
      target: target.id,
    };
  }
  const check = canCreateWire({ ...edge, source, target, edges: doc.edges });
  if (check.ok && !doc.edges.some((candidate) => matchesWire(candidate, edge))) {
    doc.edges.push(edge);
  }
}

/** Connecting Agents references the source session directly, just like mentions and explicit slot drops. */
export function connectCanvasNodes(doc: FlowspaceDocument, fromIds: string[], toIds: string[], kind: FlowEdge["kind"], ends: WireEnds = {}): void {
  for (const source of doc.nodes.filter(node => fromIds.includes(node.id))) {
    const capture = kind === "reference" && ["git", "changes", "terminal"].includes(source.kind) && source.text.trim()
      ? { snapshotTitle: source.title, snapshotText: source.text } : {};
    const patch: AnyEdgePatch = kind === "reference"
      ? { sourcePort: ends.sourcePort, targetPort: ends.targetPort, sourceItemKey: ends.sourceItemKey, slot: ends.slot, ...capture }
      : { sourcePort: ends.sourcePort, targetPort: ends.targetPort };
    for (const target of doc.nodes.filter(node => toIds.includes(node.id) && node.id !== source.id))
      addWire(doc, source, target, kind, patch);
  }
}

/** Mentions attach context; they never create an execution edge. */
export function addNodeMention(doc: FlowspaceDocument, source: FlowNode, target: FlowNode): void {
  if (!doc.edges.some(edge => edge.kind === "reference" && edge.source === source.id && edge.target === target.id))
    addWire(doc, source, target, "reference");
  target.draft = `${target.draft ? target.draft + " " : ""}@${source.title} `;
}

/**
 * Wires a role node into an agent's team. The role keeps its slot name unless
 * another role holds it; a lead taking its first role grows to fit its Crew tab.
 * `blueprintSlots` are the library slots the team already has.
 */
export function staffRole(doc: FlowspaceDocument, roleId: string, teamId: string,
  blueprintSlots: readonly TeamSlot[] = []): "staffed" | "full" | undefined {
  const role = doc.nodes.find((node) => node.id === roleId && node.kind === "role");
  const team = doc.nodes.find((node) => node.id === teamId);
  if (!role || team?.kind !== "agent") return;
  const others = staffNodes(doc.nodes, teamId).filter((node) => node.id !== roleId);
  if (others.length + blueprintSlots.length >= MAX_TEAM_SLOTS) return "full";
  const taken = new Set([...blueprintSlots.map((slot) => slot.slotId), ...others.flatMap((node) => node.slotId ? [node.slotId] : [])]);
  role.staffOf = teamId;
  if (!role.slotId || taken.has(role.slotId)) role.slotId = slotIdFor(role.title, taken);
  if (!team.teamRef && !others.length) {
    const previous = nodeBox(team);
    team.width = Math.max(team.width, 440);
    team.height = Math.max(team.height, 540);
    reflowCanvasItem(doc, team, previous);
  }
  return "staffed";
}

export function removeCanvasNodes(doc: FlowspaceDocument, selected: string[]) {
  const ids = new Set(selected);
  for (const group of doc.nodes.filter((node) => node.fanout)) {
    if (
      ids.has(group.id) ||
      ids.has(group.fanout!.fanId) ||
      ids.has(group.fanout!.mergeId)
    ) {
      ids.add(group.id);
      for (const id of groupDescendants(doc, group.id)) ids.add(id);
    }
  }
  doc.nodes = doc.nodes.filter((node) => !ids.has(node.id));
  for (const node of doc.nodes) {
    if (node.parentId && ids.has(node.parentId)) delete node.parentId;
  }
  doc.edges = doc.edges.filter(
    (edge) => !ids.has(edge.source) && !ids.has(edge.target),
  );
  if (doc.messageLinks) doc.messageLinks = doc.messageLinks.filter(link => !ids.has(link.a.nodeId) && !ids.has(link.b.nodeId));
}

export function linkWireDrop(
  doc: FlowspaceDocument,
  wire: WireDropContext,
  created: FlowNode,
  patch: AnyEdgePatch = {},
) {
  const originId =
    wire.direction === "out" ? wire.sourceNode?.id : wire.targetNode?.id;
  const ids = wire.nodeIds ?? (originId ? [originId] : []);
  const kind = patch.kind ?? wire.portKind;
  for (const anchor of doc.nodes.filter((node) => ids.includes(node.id))) {
    const [source, target] =
      wire.direction === "out" ? [anchor, created] : [created, anchor];
    const ports: AnyEdgePatch =
      wire.direction === "out"
        ? kind === "reference"
          ? { sourcePort: wire.portId, sourceItemKey: wire.sourceItemKey }
          : { sourcePort: wire.portId }
        : { targetPort: wire.portId };
    addWire(doc, source, target, kind, { ...patch, ...ports } as AnyEdgePatch);
  }
}

export function dictRoleLabel(role: string): string {
  const key = `role_${role}`;
  const val = t(key);
  return val === key ? role : val;
}
