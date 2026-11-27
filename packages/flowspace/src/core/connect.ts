import type { FlowEdge, FlowNode } from "../types.ts";
import { hasStreamingEvents } from "./eventPolicy.ts";
import { findBoardCard } from "./board.ts";
import { isContainer } from "./containers.ts";
import { canPlugSlot, effectiveReferenceSlot } from "./agentSlots.ts";
import { isLoadoutNode } from "./nodes/loadout.ts";
import { hasStatusPort, isAgentToolReference, isCustomFlowNode, nodeCapabilities } from "./nodes/policy.ts";
import { descriptorOf, portsOf } from "./nodes/registry.ts";
import { customTypeOf } from "./nodes/catalog.ts";
import type { PortSpec } from "./nodes/types.ts";

export function connectionPort(
  node: FlowNode, role: FlowEdge["kind"], direction: PortSpec["direction"], portId?: string,
): PortSpec | undefined {
  const id = portId ?? direction;
  if (role === "event") {
    if (direction === "out") return hasStatusPort(node)
      ? { id, role, direction, dataType: "signal" } : undefined;
    return connectionPort(node, "continuation", "in", portId);
  }
  if (node.kind === "flow") {
    const ports = portsOf(node);
    const flowId = portId ?? (role === "reference" && direction === "in" &&
      ports.some(port => port.id === "ref" && port.role === role && port.direction === direction) ? "ref" : id);
    return ports.find((port) => port.id === flowId && port.role === role && port.direction === direction);
  }
  if (node.kind === "agent" && role === "continuation" && direction === "out" && id === "error")
    return { id, role, direction, dataType: "text", fixed: "error", labelKey: "flow_error" };
  if (id !== direction || node.kind === "role") return undefined;
  if (role === "continuation" && direction === "in" && isContainer(node))
    return { id, role, direction, dataType: "text" };
  if (node.kind === "display" && role === "reference" && direction === "in")
    return { id, role, direction, dataType: "text" };
  if ((direction === "in" || role === "continuation") && node.kind !== "agent") return undefined;
  const dataType = node.kind === "board" ? "list" : node.kind === "file" ? "file" : "text";
  return { id, role, direction, dataType };
}

type PortSelection = Pick<FlowEdge, "kind" | "sourcePort" | "targetPort" | "sourceItemKey" | "snapshotContent">;

export function structuredInput(target: FlowNode, portId?: string): "list" | "record" | undefined {
  const type = connectionPort(target, "continuation", "in", portId)?.dataType;
  return type === "list" || type === "record" ? type : undefined;
}

export function canStreamTo(target: FlowNode, portId?: string): boolean {
  if (!structuredInput(target, portId)) return false;
  return nodeCapabilities(target).acceptsStream === true;
}

/** The ordinary merged result becomes the pass branch when sorting is enabled. */
export function mergeResultPort(config: FlowNode["config"], portId?: string): string | undefined {
  if (portId && portId !== "out" && portId !== "pass") return portId;
  if (config?.sortMode && config.sortMode !== "off") return "pass";
  return portId === "pass" ? "out" : portId;
}

/** A native Agent negotiates structured output per receiving port. */
export function connectionOutput(source: FlowNode, target: FlowNode, edge: PortSelection): PortSpec | undefined {
  const port = connectionPort(source, edge.kind, "out", edge.sourcePort);
  if (!port) return undefined;
  if (edge.kind === "reference" && edge.snapshotContent) return { ...port, dataType: edge.snapshotContent.dataType };
  if (edge.kind === "reference" && source.kind === "file" &&
      nodeCapabilities(target).acceptsStream &&
      connectionPort(target, "reference", "in", edge.targetPort)?.dataType === "list")
    return { ...port, dataType: "list" };
  if (edge.kind === "reference" && source.kind === "board" && edge.sourceItemKey !== undefined)
    return { ...port, dataType: "record" };
  if (edge.kind === "continuation" && source.kind === "agent" && edge.sourcePort !== "error")
    return { ...port, dataType: structuredInput(target, edge.targetPort) ?? port.dataType };
  return port;
}

interface Connection {
  source: FlowNode | undefined;
  target: FlowNode | undefined;
  kind: FlowEdge["kind"];
  sourcePort?: string;
  targetPort?: string;
  mode?: FlowEdge["mode"];
  sourceItemKey?: string;
  snapshotContent?: FlowEdge["snapshotContent"];
  snapshotText?: string;
  edges?: readonly FlowEdge[];
  edgeId?: string;
  permission?: FlowEdge["permission"];
  ask?: FlowEdge["ask"];
  readOnlyOverride?: FlowEdge["readOnlyOverride"];
  delivery?: FlowEdge["delivery"];
  event?: FlowEdge["event"];
  slot?: FlowEdge["slot"];
  slotOrder?: FlowEdge["slotOrder"];
  slotLabel?: FlowEdge["slotLabel"];
  slotPin?: FlowEdge["slotPin"];
}

export type ConnectionResult = { ok: true; convert?: "text" } | { ok: false; reason: string };

export interface PortMatchOptions {
  kind: FlowEdge["kind"];
  targetKind: FlowNode["kind"];
  targetFlowType?: string;
  customTypeToText?: (id: string) => boolean;
}

/** Pure matching contract; native non-generic destinations retain their existing conversion rules. */
export function matchPortTypes(output: PortSpec, input: PortSpec, options: PortMatchOptions): ConnectionResult {
  const mismatch: ConnectionResult = { ok: false, reason: "flow_type_mismatch" };
  if (output.purpose) {
    return options.kind === "reference" && options.targetKind === "agent"
      ? { ok: true }
      : { ok: false, reason: output.purpose === "tool" ? "flow_tool_agent_only" : "flow_check_agent_only" };
  }
  if (output.typeGroup || input.typeGroup) {
    if (output.dataType === "any" && input.dataType === "any") {
      if (!output.typeGroup || !input.typeGroup) return mismatch;
      return output.allowedTypes?.some((type) => input.allowedTypes?.includes(type)) ? { ok: true } : mismatch;
    }
    if (output.typeGroup && output.dataType === "any") {
      return input.dataType !== "any" && output.allowedTypes?.includes(input.dataType) ? { ok: true } : mismatch;
    }
    if (input.typeGroup && input.dataType === "any") {
      return output.dataType !== "any" && input.allowedTypes?.includes(output.dataType) ? { ok: true } : mismatch;
    }
    return output.dataType === input.dataType ? { ok: true } : mismatch;
  }
  const customTarget = isCustomFlowNode({ kind: options.targetKind, flowType: options.targetFlowType });
  if (!customTarget) {
    if (output.dataType !== input.dataType) {
      if (options.kind === "reference") return { ok: true, convert: "text" };
      if (input.dataType !== "text") return mismatch;
    }
    return { ok: true };
  }
  if (output.dataType === input.dataType || input.dataType === "any" ||
      options.kind === "continuation" && input.dataType === "signal") return { ok: true };
  if (input.dataType === "text" && output.dataType !== "any" &&
      (!output.dataType.includes("/") || options.customTypeToText?.(output.dataType))) return { ok: true, convert: "text" };
  return mismatch;
}

function occupiedGrowPort(node: FlowNode, port: PortSpec, connection: Connection): boolean {
  const template = descriptorOf(node.flowType)?.portTemplates?.find((entry) => entry.kind === "grow" &&
    entry.role === port.role && entry.direction === port.direction && port.id.startsWith(entry.prefix) &&
    /^(0|[1-9][0-9]*)$/.test(port.id.slice(entry.prefix.length)));
  return !!template && !!connection.edges?.some((edge) => edge.id !== connection.edgeId && edge.kind === port.role &&
    (port.direction === "in" ? edge.target : edge.source) === node.id &&
    ((port.direction === "in" ? edge.targetPort : edge.sourcePort) ?? port.direction) === port.id);
}

export function canConnect(connection: Connection): ConnectionResult {
  const { source, target, kind, targetPort, sourceItemKey } = connection;
  if (!source || !target) return { ok: false, reason: "flow_missing_endpoint" };
  if (isLoadoutNode(source) && (kind !== "reference" || target.kind !== "agent" && !isLoadoutNode(target)))
    return { ok: false, reason: "flow_slot_agent_reference" };
  const hasSlotFields = connection.slot !== undefined || connection.slotOrder !== undefined ||
    connection.slotLabel !== undefined || connection.slotPin !== undefined;
  if (hasSlotFields && (kind !== "reference" || target.kind !== "agent" && !isLoadoutNode(target)))
    return { ok: false, reason: "flow_slot_agent_reference" };
  const loadoutMount = kind === "reference" && isLoadoutNode(source) && (target.kind === "agent" || isLoadoutNode(target));
  if (connection.readOnlyOverride !== undefined && !loadoutMount)
    return { ok: false, reason: "flow_invalid_permission" };
  const liveReference = kind === "reference" && (target.kind === "agent" || isLoadoutNode(target)) &&
    connection.snapshotContent === undefined && connection.snapshotText === undefined;
  if (connection.permission !== undefined && (!liveReference || !isContainer(source)))
    return { ok: false, reason: "flow_invalid_permission" };
  if (connection.ask !== undefined && (!liveReference || !isContainer(source) && !isAgentToolReference(source, connection)))
    return { ok: false, reason: "flow_invalid_permission" };
  if (kind === "event") {
    if (!connectionPort(source, "event", "out", connection.sourcePort) ||
        !connectionPort(target, "event", "in", targetPort) ||
        !nodeCapabilities(target).acceptsEvents)
      return { ok: false, reason: "flow_evt_target" };
    if (hasStreamingEvents(connection.event) && nodeCapabilities(target).callsModel)
      return { ok: false, reason: "flow_evt_model" };
    return { ok: true };
  }
  if (kind === "continuation" && isContainer(target) && connection.mode && connection.mode !== "conclusion")
    return { ok: false, reason: "flow_invalid_delivery" };
  if (connection.delivery && (kind !== "continuation" || !isContainer(target)))
    return { ok: false, reason: "flow_invalid_delivery" };
  if (source.kind === "role" || target.kind === "role") return { ok: false, reason: "flow_staff_only" };
  if (sourceItemKey !== undefined && (kind !== "reference" || source.kind !== "board" ||
      !findBoardCard(source.columns ?? [], sourceItemKey))) return { ok: false, reason: "flow_invalid_board_card" };
  const output = connectionOutput(source, target, connection);
  const input = connectionPort(target, kind, "in", targetPort);
  if (!output) return { ok: false, reason: "flow_invalid_output" };
  if (output.purpose && (kind !== "reference" || target.kind !== "agent" && !isLoadoutNode(target)))
    return { ok: false, reason: output.purpose === "tool" ? "flow_tool_agent_only" : "flow_check_agent_only" };
  if (!input) return { ok: false, reason: "flow_invalid_input" };
  if (kind === "reference" && target.kind === "display" && connection.edges?.some(edge =>
    edge.id !== connection.edgeId && edge.kind === "reference" && edge.target === target.id))
    return { ok: false, reason: "flow_port_occupied" };
  if (kind === "reference" && (target.kind === "agent" || isLoadoutNode(target))) {
    const slot = effectiveReferenceSlot(source, connection, { port: output });
    // A legacy unslotted reference keeps exactly the pre-slot injection contract.
    if (connection.slot !== undefined || slot !== "inject") {
      const placement = canPlugSlot(source, slot, { port: output, taint: source.taint });
      if (!placement.ok) return placement;
    }
  }
  if (output.purpose && (connection.snapshotContent !== undefined || connection.snapshotText !== undefined))
    return { ok: false, reason: "flow_tool_snapshot" };
  if (occupiedGrowPort(source, output, connection) || occupiedGrowPort(target, input, connection))
    return { ok: false, reason: "flow_port_occupied" };
  if (connection.mode === "fork" && (source.kind === "flow" || target.kind !== "agent" || target.sessionId ||
      connection.edges?.some((edge) => edge.id !== connection.edgeId && edge.target === target.id && edge.mode === "fork")))
    return { ok: false, reason: "flow_invalid_fork" };
  if (customTypeOf(output.dataType)?.representation === "handle" &&
      target.flowType?.split("/")[0] !== output.dataType.split("/")[0])
    return { ok: false, reason: "flow_handle_pack_only" };
  if (kind === "reference" && isLoadoutNode(target)) return { ok: true };
  return matchPortTypes(output, input, {
    kind, targetKind: target.kind, targetFlowType: target.flowType,
    customTypeToText: (id) => customTypeOf(id)?.serializableToText === true,
  });
}
