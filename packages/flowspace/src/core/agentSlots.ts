import type { FlowEdge, FlowNode, FlowspaceDocument, ReferenceEdge } from "../types.ts";
import type { AgentReferenceSlot, AgentSlotConnection, ManifestNodeDecl, NodeCapabilities, PortSpec } from "../sdk/index.ts";
import { builtinSpecOf } from "./builtinSpecs.ts";
import { manifestNodeOf } from "./nodes/catalog.ts";
import { dataMode } from "./nodes/data/descriptors.ts";
import { isOperation } from "./nodes/operations.ts";
import { portsOf } from "./nodes/registry.ts";
import { isLoadoutNode } from "./nodes/loadout.ts";
import { inheritTaint } from "./untrusted.ts";
import { extractFileNodePaths } from "./utils.ts";

export type SlotDescriptor = Pick<ManifestNodeDecl, "faces"> & { capabilities?: NodeCapabilities };
export interface SlotOptions {
  descriptor?: SlotDescriptor;
  port?: PortSpec;
  taint?: "untrusted";
}
export type SlotResult = { ok: true } | { ok: false; reason: string };

const staticDataSources = new Set(["flowspace/variable", "flowspace/constant", "flowspace/split", "flowspace/join", "flowspace/extract",
  "flowspace/map", "flowspace/filter", "flowspace/sort", "flowspace/dedupe", "flowspace/template", "flowspace/parse"]);

function sourceDescriptor(source: FlowNode, options: SlotOptions): SlotDescriptor | undefined {
  return options.descriptor ?? manifestNodeOf(source.flowType);
}

export function canPlugSlot(source: FlowNode, slot: AgentReferenceSlot, options: SlotOptions = {}): SlotResult {
  if (slot === "task") return { ok: false, reason: "flow_slot_task_continuation" };
  const builtin = builtinSpecOf(source.kind);
  if (builtin && !builtin.ordinaryTextSource) return { ok: false, reason: "flow_slot_requires_text" };
  if ((slot === "identity" || slot === "skill") && options.taint === "untrusted")
    return { ok: false, reason: "flow_slot_untrusted" };
  const descriptor = sourceDescriptor(source, options);
  const faces = descriptor?.faces ?? [];
  const purpose = options.port?.purpose;
  if (purpose && slot !== purpose) return { ok: false, reason: "flow_slot_port_purpose" };
  if (isLoadoutNode(source)) return { ok: true };
  if (slot === "tool") return isOperation(source.flowType) || purpose === "tool" || faces.includes("tool") ||
      descriptor?.capabilities?.exposesAgentTool === true
    ? { ok: true } : { ok: false, reason: "flow_slot_requires_tool" };
  if (slot === "check") return purpose === "check" || faces.includes("check") ||
      source.kind === "flow" && (source.flowType === "flowspace/condition" || source.flowType === "flowspace/code")
    ? { ok: true } : { ok: false, reason: "flow_slot_requires_check" };
  if (slot === "skill") {
    if (source.kind === "note" || faces.includes("read")) return { ok: true };
    if (source.kind === "file") {
      const paths = extractFileNodePaths(source);
      if (paths.length && paths.every(path => /\.md$/i.test(path))) return { ok: true };
    }
    return { ok: false, reason: "flow_slot_requires_skill" };
  }
  if (builtin?.ordinaryTextSource) return { ok: true };
  if (source.kind === "flow" && !isOperation(source.flowType)) {
    if (faces.includes("read")) return { ok: true };
    if (staticDataSources.has(source.flowType ?? "") && dataMode(source) === "rule") return { ok: true };
    // Existing reference injection remains available to registered custom text providers.
    if (slot === "inject" && options.port?.role === "reference" && options.port.direction === "out" && !purpose)
      return { ok: true };
  }
  return { ok: false, reason: "flow_slot_requires_text" };
}

/** New wires use their source's natural slot; an explicit drop target takes precedence in the caller. */
export function defaultSlotForSource(source: FlowNode, options: SlotOptions = {}): Exclude<AgentReferenceSlot, "task"> {
  if (options.port?.purpose) return options.port.purpose;
  const builtin = builtinSpecOf(source.kind);
  if (builtin?.defaultReferenceSlot) return builtin.defaultReferenceSlot;
  const descriptor = sourceDescriptor(source, options);
  if (isOperation(source.flowType) || descriptor?.faces.includes("tool") || descriptor?.capabilities?.exposesAgentTool)
    return "tool";
  if (source.kind === "flow" && (source.flowType === "flowspace/variable" || source.flowType === "flowspace/constant"))
    return "context";
  return "inject";
}

/** Missing slot on an old wire keeps legacy injection, except the existing operation-tool references. */
export function effectiveReferenceSlot(
  source: FlowNode, edge: Pick<FlowEdge, "kind"> & Partial<Pick<FlowEdge, "sourcePort">> & AgentSlotConnection, options: SlotOptions = {},
): AgentReferenceSlot {
  if (edge.kind !== "reference") return "inject";
  if (edge.slot) return edge.slot;
  const port = options.port ?? portsOf(source).find(port => port.role === "reference" && port.direction === "out" && port.id === (edge.sourcePort ?? "out"));
  if (port?.purpose) return port.purpose;
  if (isOperation(source.flowType)) return "tool";
  return "inject";
}

/** Only reference edges targeting the inject slot participate in per-message reference injection. */
export function isInjectReference(source: FlowNode, edge: Pick<FlowEdge, "kind"> & Partial<Pick<FlowEdge, "sourcePort">> & AgentSlotConnection): boolean {
  if (edge.kind !== "reference") return false;
  return effectiveReferenceSlot(source, edge) === "inject";
}

export interface ExpandedAgentReference {
  source: FlowNode;
  edge: ReferenceEdge;
  slot: Exclude<AgentReferenceSlot, "task">;
  originEdgeId: string;
  via: string[];
  order: number;
}

/** Direct attachments win deduplication; equipment still appears first in the assembled order. */
export function expandAgentReferences(graph: Pick<FlowspaceDocument, "nodes" | "edges">, targetId: string): ExpandedAgentReference[] {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const sortedInputs = (id: string) => graph.edges.map((edge, order) => ({ edge, order }))
    .filter((entry): entry is { edge: ReferenceEdge; order: number } => entry.edge.kind === "reference" && entry.edge.target === id)
    .sort((a, b) => (a.edge.slotOrder ?? 0) - (b.edge.slotOrder ?? 0) || a.order - b.order);
  const direct: ExpandedAgentReference[] = [], equipment: ExpandedAgentReference[] = [], seen = new Set<string>();
  const append = (entries: ExpandedAgentReference[], edge: ReferenceEdge, source: FlowNode, via: string[], path: string[], readOnly: boolean) => {
    const slot = effectiveReferenceSlot(source, edge);
    if (slot === "task") throw new Error("装备包不能包含任务插槽");
    const key = JSON.stringify([source.id, slot]); if (seen.has(key)) return;
    seen.add(key);
    const virtualId = "loadout:" + JSON.stringify([...path, edge.id]);
    const mount = via.length ? graph.edges.find((candidate): candidate is ReferenceEdge => candidate.kind === "reference" && candidate.id === path[0]) : undefined;
    entries.push({ source: inheritTaint(source, ...via.map(id => nodes.get(id))), slot,
      originEdgeId: edge.id, via: [...via], order: 0,
      edge: via.length ? { ...edge, id: virtualId, target: targetId, sentVersion: mount?.loadoutSentVersions?.[virtualId],
        ...(readOnly ? { readOnlyOverride: true, permission: "read" as const, ask: false } : {}) } : edge });
  };
  const visit = (loadout: FlowNode, via: string[], path: string[], readOnly: boolean) => {
    if (via.includes(loadout.id)) throw new Error("装备包引用形成循环");
    const ancestry = [...via, loadout.id];
    if (ancestry.length > 3) throw new Error("装备包最多嵌套三层");
    const incoming = sortedInputs(loadout.id), local: ExpandedAgentReference[] = [];
    for (const { edge } of incoming) {
      const source = nodes.get(edge.source);
      if (source && !isLoadoutNode(source)) append(local, edge, source, ancestry, path, readOnly);
    }
    for (const { edge } of incoming) {
      const source = nodes.get(edge.source);
      if (source && isLoadoutNode(source)) visit(source, ancestry, [...path, edge.id], readOnly || edge.readOnlyOverride === true);
    }
    equipment.push(...local);
  };
  const incoming = sortedInputs(targetId);
  for (const { edge } of incoming) {
    const source = nodes.get(edge.source);
    if (source && !isLoadoutNode(source)) append(direct, edge, source, [], [], false);
  }
  for (const { edge } of incoming) {
    const source = nodes.get(edge.source);
    if (source && isLoadoutNode(source)) visit(source, [], [edge.id], edge.readOnlyOverride === true);
  }
  return [...equipment, ...direct].map((reference, order) => ({ ...reference, order }));
}

export function markAgentReferenceSent(graph: Pick<FlowspaceDocument, "nodes" | "edges">, targetId: string, edgeId: string, version: string): void {
  const direct = graph.edges.find((edge): edge is ReferenceEdge => edge.kind === "reference" && edge.id === edgeId);
  if (direct) { direct.sentVersion = version; direct.currentVersion = version; return; }
  const reference = expandAgentReferences(graph, targetId).find(reference => reference.edge.id === edgeId);
  if (!reference?.via.length) return;
  const mount = graph.edges.find((edge): edge is ReferenceEdge => edge.kind === "reference" && edge.source === reference.via[0] && edge.target === targetId &&
    edgeId.startsWith("loadout:" + JSON.stringify([edge.id]).slice(0, -1)));
  if (mount) (mount.loadoutSentVersions ??= {})[edgeId] = version;
}

/** Validate even unmounted equipment: a later Agent connection cannot activate an existing cycle. */
export function validateLoadouts(graph: Pick<FlowspaceDocument, "nodes" | "edges">): void {
  for (const node of graph.nodes) if (isLoadoutNode(node)) {
    const virtual = { ...node, id: "loadout-validation:" + node.id, kind: "agent" as const, flowType: undefined };
    const edge: ReferenceEdge = { id: virtual.id, source: node.id, target: virtual.id, kind: "reference", always: true };
    expandAgentReferences({ nodes: [...graph.nodes, virtual], edges: [...graph.edges, edge] }, virtual.id);
  }
}
