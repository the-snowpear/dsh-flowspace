import { agentReferenceSlots } from "../sdk/index.ts";
import { nodeFaces, nodeCapabilities } from "./nodes/policy.ts";
import type { FlowEdge, FlowNode, FlowspaceDocument, ReferenceEdge } from "../types.ts";
import type { AgentReferenceSlot, AgentSlotConnection, ManifestNodeDecl, NodeCapabilities, PortSpec } from "../sdk/index.ts";
import { builtinSpecOf } from "./builtinSpecs.ts";
import { manifestNodeOf } from "./nodes/catalog.ts";
import { dataMode } from "./nodes/data/descriptors.ts";
import { isOperation } from "./nodes/operations.ts";
import { portsOf } from "./nodes/registry.ts";
import { isLoadoutNode } from "./nodes/loadout.ts";
import { inheritTaint, isUntrusted } from "./untrusted.ts";
import { capsuleStateOf } from "./geometry.ts";
import { extractFileNodePaths } from "./utils.ts";

export type SlotDescriptor = Pick<ManifestNodeDecl, "faces"> & { capabilities?: NodeCapabilities };
export interface SlotOptions {
  descriptor?: SlotDescriptor;
  port?: PortSpec;
  taint?: "untrusted";
}
export type SlotResult = { ok: true } | { ok: false; reason: string };

function sourceDescriptor(source: FlowNode, options: SlotOptions): SlotDescriptor | undefined {
  return options.descriptor ?? manifestNodeOf(source.flowType) ?? { faces: nodeFaces(source), capabilities: nodeCapabilities(source) };
}

export function canPlugSlot(source: FlowNode, slot: AgentReferenceSlot, options: SlotOptions = {}): SlotResult {
  if (!agentReferenceSlots.includes(slot)) return { ok: false, reason: "flow_slot_agent_reference" };
  const builtin = builtinSpecOf(source.kind);
  if (builtin && !builtin.ordinaryTextSource) return { ok: false, reason: "flow_slot_requires_text" };
  if ((slot === "identity" || slot === "skill" || slot === "prompt") && (options.taint === "untrusted" || source.taint === "untrusted"))
    return { ok: false, reason: "flow_slot_untrusted" };
  const descriptor = sourceDescriptor(source, options);
  const faces = descriptor?.faces ?? [];
  const purpose = options.port?.purpose;
  if (purpose && slot !== purpose) return { ok: false, reason: "flow_slot_port_purpose" };
  if (isLoadoutNode(source)) return { ok: true };
  if (slot === "tool") return isOperation(source.flowType) || purpose === "tool" || faces.includes("tool") ||
      descriptor?.capabilities?.exposesAgentTool === true
    ? { ok: true } : { ok: false, reason: "flow_slot_requires_tool" };
  if (slot === "check") return purpose === "check" || faces.includes("check")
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
    if (descriptor?.capabilities?.staticReadable && dataMode(source) === "rule") return { ok: true };
    // Existing reference injection remains available to registered custom text providers.
    if (slot === "inject" && options.port?.role === "reference" && options.port.direction === "out" && !purpose)
      return { ok: true };
  }
  return { ok: false, reason: "flow_slot_requires_text" };
}

/** New wires use their source's natural slot; an explicit drop target takes precedence in the caller. */
export function defaultSlotForSource(source: FlowNode, options: SlotOptions = {}): AgentReferenceSlot {
  if (options.port?.purpose) return options.port.purpose;
  if (options.port && portsOf(source).some(port => port.role === "reference" && port.direction === "out" && port.purpose === "tool"))
    return sourceDescriptor(source, options)?.capabilities?.defaultReferenceSlot ?? "inject";
  const builtin = builtinSpecOf(source.kind);
  if (builtin?.defaultReferenceSlot) return builtin.defaultReferenceSlot;
  const descriptor = sourceDescriptor(source, options);
  if (isOperation(source.flowType) || descriptor?.faces.includes("tool") || descriptor?.capabilities?.exposesAgentTool)
    return "tool";
  return descriptor?.capabilities?.defaultReferenceSlot ?? "inject";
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

export function isPromptReference(source: FlowNode, edge: FlowEdge): boolean {
  return edge.kind === "reference" && effectiveReferenceSlot(source, edge) === "prompt";
}

export function isMessageSlot(slot: AgentReferenceSlot | undefined): slot is "prompt" | "inject" {
  return slot === "prompt" || slot === "inject";
}

export interface ExpandedAgentReference {
  source: FlowNode;
  edge: ReferenceEdge;
  slot: AgentReferenceSlot;
  originEdgeId: string;
  via: string[];
  order: number;
}

/** A display stands in for its direct input among references delivered to the same slot or port. */
export function displayReplacements(doc: Pick<FlowspaceDocument, "edges">, references: readonly { source: FlowNode }[]): Set<string> {
  const displays = new Set(references.filter(ref => ref.source.kind === "display").map(ref => ref.source.id));
  if (!displays.size) return new Set();
  return new Set(doc.edges.filter(edge => edge.kind === "reference" && displays.has(edge.target)).map(edge => edge.source));
}

export function hasPendingPrompt(doc: FlowspaceDocument, references: readonly ExpandedAgentReference[], versions?: Record<string, string>): boolean {
  const prompts = references.filter(ref => ref.slot === "prompt");
  const replaced = displayReplacements(doc, prompts);
  return prompts.some(({ source, edge }) => {
    if (replaced.has(source.id) || isUntrusted([source, edge.snapshotContent]) || capsuleStateOf(edge, versions) === "sent") return false;
    const text = edge.snapshotText ?? (source.kind === "note" && !edge.snapshotContent ? source.text : undefined);
    return text === undefined || !!text.trim();
  });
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
    const key = JSON.stringify([source.id, edge.sourcePort ?? "out", slot]); if (seen.has(key)) return;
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

/** A receipt belongs to the same attachment and receiving port, including after canvas undo. */
export function referenceBindingKey(edge: ReferenceEdge): string {
  return JSON.stringify([edge.source, edge.target, edge.sourcePort ?? "out", edge.targetPort ?? "in", edge.sourceItemKey, edge.slot ?? "inject"]);
}

export function markAgentReferenceSent(graph: Pick<FlowspaceDocument, "nodes" | "edges">, targetId: string, edgeId: string, version: string, binding?: string): void {
  const direct = graph.edges.find((edge): edge is ReferenceEdge => edge.kind === "reference" && edge.id === edgeId && edge.target === targetId);
  if (direct && (!binding || referenceBindingKey(direct) === binding)) { direct.sentVersion = version; direct.currentVersion = version; return; }
  const reference = expandAgentReferences(graph, targetId).find(reference => reference.edge.id === edgeId);
  if (!reference?.via.length || binding && referenceBindingKey(reference.edge) !== binding) return;
  const mount = graph.edges.find((edge): edge is ReferenceEdge => edge.kind === "reference" && edge.source === reference.via[0] && edge.target === targetId &&
    edgeId.startsWith("loadout:" + JSON.stringify([edge.id]).slice(0, -1)));
  if (mount) (mount.loadoutSentVersions ??= {})[edgeId] = version;
}

/** Only the Host issues receipts. A canvas edit may re-arm a specific inherited capsule. */
export function reconcileLoadoutReceipts(previous: FlowspaceDocument, next: FlowspaceDocument, old: ReferenceEdge, mount: ReferenceEdge) {
  const bindings = new Map(expandAgentReferences(previous, old.target).map(ref => [ref.edge.id, referenceBindingKey(ref.edge)]));
  const receipts: Record<string, string> = {};
  for (const { edge } of expandAgentReferences(next, mount.target)) {
    const version = old.loadoutSentVersions?.[edge.id];
    if (version && mount.loadoutSentVersions?.[edge.id] !== "" && bindings.get(edge.id) === referenceBindingKey(edge))
      receipts[edge.id] = version;
  }
  return Object.keys(receipts).length ? receipts : undefined;
}

/** Validate even unmounted equipment: a later Agent connection cannot activate an existing cycle. */
export function validateLoadouts(graph: Pick<FlowspaceDocument, "nodes" | "edges">): void {
  for (const node of graph.nodes) if (isLoadoutNode(node)) {
    const virtual = { ...node, id: "loadout-validation:" + node.id, kind: "agent" as const, flowType: undefined };
    const edge: ReferenceEdge = { id: virtual.id, source: node.id, target: virtual.id, kind: "reference", always: true };
    expandAgentReferences({ nodes: [...graph.nodes, virtual], edges: [...graph.edges, edge] }, virtual.id);
  }
}
