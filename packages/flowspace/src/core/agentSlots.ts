import type { FlowEdge, FlowNode } from "../types.ts";
import type { AgentReferenceSlot, AgentSlotConnection, ManifestNodeDecl, NodeCapabilities, PortSpec } from "../sdk/index.ts";
import { manifestNodeOf } from "./nodes/catalog.ts";
import { dataMode } from "./nodes/data/descriptors.ts";
import { isOperation } from "./nodes/operations.ts";
import { portsOf } from "./nodes/registry.ts";
import { extractFileNodePaths } from "./utils.ts";

export type SlotDescriptor = Pick<ManifestNodeDecl, "faces"> & { capabilities?: NodeCapabilities };
export interface SlotOptions {
  descriptor?: SlotDescriptor;
  port?: PortSpec;
  taint?: "untrusted";
}
export type SlotResult = { ok: true } | { ok: false; reason: string };

const ordinaryTextSources = new Set(["note", "file", "board", "display", "git", "changes", "terminal", "agent"]);
const staticDataSources = new Set(["flowspace/variable", "flowspace/constant", "flowspace/filter", "flowspace/sort", "flowspace/dedupe", "flowspace/template"]);

function sourceDescriptor(source: FlowNode, options: SlotOptions): SlotDescriptor | undefined {
  return options.descriptor ?? manifestNodeOf(source.flowType);
}

export function canPlugSlot(source: FlowNode, slot: AgentReferenceSlot, options: SlotOptions = {}): SlotResult {
  if (slot === "task") return { ok: false, reason: "flow_slot_task_continuation" };
  if (["role", "group", "detail"].includes(source.kind)) return { ok: false, reason: "flow_slot_requires_text" };
  if ((slot === "identity" || slot === "skill") && options.taint === "untrusted")
    return { ok: false, reason: "flow_slot_untrusted" };
  const descriptor = sourceDescriptor(source, options);
  const faces = descriptor?.faces ?? [];
  const purpose = options.port?.purpose;
  if (purpose && slot !== purpose) return { ok: false, reason: "flow_slot_port_purpose" };
  if (source.kind === "flow" && source.flowType === "flowspace/loadout") return { ok: true };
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
  if (ordinaryTextSources.has(source.kind)) return { ok: true };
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
  const descriptor = sourceDescriptor(source, options);
  if (isOperation(source.flowType) || descriptor?.faces.includes("tool") || descriptor?.capabilities?.exposesAgentTool)
    return "tool";
  if (["note", "board", "git", "changes", "terminal"].includes(source.kind) ||
      source.kind === "flow" && (source.flowType === "flowspace/variable" || source.flowType === "flowspace/constant"))
    return "context";
  return "inject";
}

/** Missing slot on an old wire keeps legacy injection, except the existing operation-tool references. */
export function effectiveReferenceSlot(
  source: FlowNode, edge: Pick<FlowEdge, "kind"> & Partial<Pick<FlowEdge, "trigger" | "sourcePort">> & AgentSlotConnection, options: SlotOptions = {},
): AgentReferenceSlot {
  if (edge.kind !== "reference") return "inject";
  if (edge.slot) return edge.slot;
  const port = options.port ?? portsOf(source).find(port => port.role === "reference" && port.direction === "out" && port.id === (edge.sourcePort ?? "out"));
  if (port?.purpose) return port.purpose;
  if (isOperation(source.flowType)) return "tool";
  return "inject";
}

/** Disabled continuation wires retain legacy injection; other Agent slots assemble independently. */
export function isInjectReference(source: FlowNode, edge: Pick<FlowEdge, "kind"> & Partial<Pick<FlowEdge, "trigger" | "sourcePort">> & AgentSlotConnection): boolean {
  if (edge.kind !== "reference") return edge.kind === "continuation" && edge.trigger === "off";
  return effectiveReferenceSlot(source, edge) === "inject";
}
