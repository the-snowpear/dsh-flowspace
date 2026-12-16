import { scriptType } from "./nodes/script.ts";
import type {
  ContinuationEdge,
  EventEdge,
  FlowEdge,
  FlowNode,
  ReferenceEdge,
} from "../types.ts";
import { hasStreamingEvents } from "./eventPolicy.ts";
import { findBoardCard } from "./board.ts";
import { builtinPortsOf, builtinSpecOf } from "./builtinSpecs.ts";
import { isOperation } from "./nodes/operations.ts";
import { isContainer, readOnlyContainerSlot } from "./containers.ts";
import { isUntrusted } from "./untrusted.ts";
import { canPlugSlot, effectiveReferenceSlot } from "./agentSlots.ts";
import { isLoadoutNode } from "./nodes/loadout.ts";
import { hasStatusPort, isAgentToolReference, isCustomFlowNode, nodeCapabilities, nodeFaces } from "./nodes/policy.ts";
import { descriptorOf, portsOf } from "./nodes/registry.ts";
import { customTypeOf } from "./nodes/catalog.ts";
import type { PortSpec } from "./nodes/types.ts";

/** All declared ports for any node (built-in or flow) from the unified table + Flow registry. */
export function allNodePorts(node: FlowNode): PortSpec[] {
  if (node.kind === "flow") return portsOf(node);
  return builtinPortsOf(node);
}

export function connectionPort(
  node: FlowNode, role: FlowEdge["kind"], direction: PortSpec["direction"], portId?: string,
): PortSpec | undefined {
  const id = portId ?? direction;
  if (role === "event") {
    if (node.flowType?.startsWith("flowspace/composite.")) return allNodePorts(node).find(port => port.role === role && port.direction === direction && port.id === id);
    if (direction === "out") {
      const declared = allNodePorts(node).find((port) => port.role === "event" && port.direction === "out" && port.id === id);
      if (declared) return declared;
      return hasStatusPort(node) ? { id, role, direction, dataType: "signal" } : undefined;
    }
    return connectionPort(node, "continuation", "in", portId);
  }
  const ports = allNodePorts(node);
  const resolvedId = portId ?? (node.kind === "flow" && role === "reference" && direction === "in" &&
    ports.some(port => port.id === "ref" && port.role === role && port.direction === direction) ? "ref" : id);
  return ports.find((port) => port.id === resolvedId && port.role === role && port.direction === direction);
}

/** A canvas wire can keep its id when either end is reconnected. */
export function sameWireEndpoints(a: FlowEdge, b: FlowEdge): boolean {
  return a.kind === b.kind && a.source === b.source && a.target === b.target &&
    (a.sourcePort ?? "out") === (b.sourcePort ?? "out") && (a.targetPort ?? "in") === (b.targetPort ?? "in");
}

type PortSelection = {
  kind: FlowEdge["kind"];
  sourcePort?: string;
  targetPort?: string;
  sourceItemKey?: string;
  snapshotContent?: ReferenceEdge["snapshotContent"];
};

export function structuredInput(target: FlowNode, portId?: string): "list" | "record" | undefined {
  const type = connectionPort(target, "continuation", "in", portId)?.dataType;
  return type === "list" || type === "record" ? type : undefined;
}

export function supportsEmission(source: FlowNode, target: FlowNode, portId?: string): boolean {
  if (source.kind === "agent") return !!structuredInput(target, portId);
  return (source.flowType === scriptType || !!descriptorOf(source.flowType)?.manifest?.faces.some(face => face === "run" || face === "stream")) && canStreamTo(target, portId);
}

export function canStreamTo(target: FlowNode, portId?: string): boolean {
  if (!structuredInput(target, portId) && !(nodeFaces(target).includes("stream") && connectionPort(target, "continuation", "in", portId))) return false;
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
  if (edge.kind === "event") return { ...port, dataType: "record" };
  if (edge.kind === "reference" && edge.snapshotContent) return { ...port, dataType: edge.snapshotContent.dataType };
  if (edge.kind === "reference" && source.kind === "file" &&
      nodeCapabilities(target).acceptsStream &&
      connectionPort(target, "reference", "in", edge.targetPort)?.dataType === "list")
    return { ...port, dataType: "list" };
  if (edge.kind === "reference" && source.kind === "board" && edge.sourceItemKey !== undefined)
    return { ...port, dataType: "record" };
  if (edge.kind === "continuation" && builtinSpecOf(source.kind)?.negotiatesStructuredOutput && edge.sourcePort !== "error")
    return { ...port, dataType: structuredInput(target, edge.targetPort) ?? port.dataType };
  return port;
}

interface Connection {
  source: FlowNode | undefined;
  target: FlowNode | undefined;
  kind: FlowEdge["kind"];
  sourcePort?: string;
  targetPort?: string;
  mode?: ContinuationEdge["mode"];
  sourceItemKey?: string;
  snapshotContent?: ReferenceEdge["snapshotContent"];
  snapshotText?: string;
  edges?: readonly FlowEdge[];
  edgeId?: string;
  permission?: ReferenceEdge["permission"];
  ask?: ReferenceEdge["ask"];
  readOnlyOverride?: ReferenceEdge["readOnlyOverride"];
  delivery?: ContinuationEdge["delivery"];
  event?: EventEdge["event"];
  slot?: ReferenceEdge["slot"];
  slotOrder?: ReferenceEdge["slotOrder"];
  slotLabel?: ReferenceEdge["slotLabel"];
  slotPin?: ReferenceEdge["slotPin"];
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
    return options.kind === "reference" && builtinSpecOf(options.targetKind)?.acceptsAgentSlots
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
  const customTarget = options.targetFlowType === scriptType || isCustomFlowNode({ kind: options.targetKind, flowType: options.targetFlowType });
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

export function singleValueInput(target: FlowNode, kind: FlowEdge["kind"], portId?: string): boolean {
  if (target.flowType !== scriptType && !isCustomFlowNode(target)) return false;
  const type = connectionPort(target, kind, "in", portId)?.dataType;
  return type === "record" || !!type?.includes("/");
}

export function occupiedGrowPort(node: FlowNode, port: PortSpec, connection: Pick<Connection, "edges" | "edgeId">): boolean {
  const template = descriptorOf(node.flowType)?.portTemplates?.find((entry) => entry.kind === "grow" &&
    entry.role === port.role && entry.direction === port.direction && port.id.startsWith(entry.prefix) &&
    /^(0|[1-9][0-9]*)$/.test(port.id.slice(entry.prefix.length)));
  return !!template && !!connection.edges?.some((edge) => edge.id !== connection.edgeId &&
    (edge.kind === port.role || port.direction === "in" && port.role === "continuation" && edge.kind === "event" && !node.flowType?.startsWith("flowspace/composite.")) &&
    (port.direction === "in" ? edge.target : edge.source) === node.id &&
    ((port.direction === "in" ? edge.targetPort : edge.sourcePort) ?? port.direction) === port.id);
}

export function canConnect(connection: Connection): ConnectionResult {
  const { source, target, kind, targetPort, sourceItemKey } = connection;
  if (!source || !target) return { ok: false, reason: "flow_missing_endpoint" };
  const sourceSpec = builtinSpecOf(source.kind);
  const targetSpec = builtinSpecOf(target.kind);
  const packInputs = target.flowType === scriptType || isCustomFlowNode(target);
  const targetAcceptsSlots = Boolean(targetSpec?.acceptsAgentSlots || isLoadoutNode(target));

  // A8: same-direction continuation + event between the same pair is disallowed (reverse direction is fine).
  if ((kind === "continuation" || kind === "event") && connection.edges?.some((edge) =>
    edge.id !== connection.edgeId &&
    edge.source === source.id &&
    edge.target === target.id &&
    (kind === "continuation" ? edge.kind === "event" : edge.kind === "continuation"),
  )) {
    return { ok: false, reason: "flow_continuation_event_conflict" };
  }

  if (kind === "reference" && isOperation(source.flowType) && !targetAcceptsSlots)
    return { ok: false, reason: "flow_tool_agent_only" };
  if (isLoadoutNode(source) && (kind !== "reference" || !targetAcceptsSlots))
    return { ok: false, reason: "flow_slot_agent_reference" };
  const hasSlotFields = connection.slot !== undefined || connection.slotOrder !== undefined ||
    connection.slotLabel !== undefined || connection.slotPin !== undefined;
  if (hasSlotFields && (kind !== "reference" || !targetAcceptsSlots))
    return { ok: false, reason: "flow_slot_agent_reference" };
  const loadoutMount = kind === "reference" && isLoadoutNode(source) && targetAcceptsSlots;
  if (connection.readOnlyOverride !== undefined && !loadoutMount)
    return { ok: false, reason: "flow_invalid_permission" };
  const liveReference = kind === "reference" && targetAcceptsSlots &&
    connection.snapshotContent === undefined && connection.snapshotText === undefined;
  if (connection.permission !== undefined && (!liveReference || !isContainer(source)))
    return { ok: false, reason: "flow_invalid_permission" };
  if (readOnlyContainerSlot(connection.slot) && (connection.permission && connection.permission !== "read" || connection.ask))
    return { ok: false, reason: "flow_invalid_permission" };
  if (connection.ask !== undefined && (!liveReference || !isContainer(source) && !isAgentToolReference(source, connection)))
    return { ok: false, reason: "flow_invalid_permission" };
  if (kind === "event") {
    const output = connectionOutput(source, target, connection);
    const input = connectionPort(target, "event", "in", targetPort);
    if (!output || !input ||
        !nodeCapabilities(target).acceptsEvents)
      return { ok: false, reason: "flow_evt_target" };
    if (hasStreamingEvents(connection.event) && nodeCapabilities(target).callsModel)
      return { ok: false, reason: "flow_evt_model" };
    if (packInputs) {
      const match = matchPortTypes(output, input, { kind: "continuation", targetKind: target.kind, targetFlowType: target.flowType });
      if (!match.ok) return match;
    }
    if (occupiedGrowPort(target, input, connection)) return { ok: false, reason: "flow_port_occupied" };
    return { ok: true };
  }
  if (kind === "continuation" && isContainer(target) && connection.mode && connection.mode !== "conclusion")
    return { ok: false, reason: "flow_invalid_delivery" };
  if (connection.delivery && (kind !== "continuation" || !isContainer(target)))
    return { ok: false, reason: "flow_invalid_delivery" };
  if (sourceSpec?.staffOnly || targetSpec?.staffOnly) return { ok: false, reason: "flow_staff_only" };
  if (sourceItemKey !== undefined && (kind !== "reference" || source.kind !== "board" ||
      !findBoardCard(source.columns ?? [], sourceItemKey))) return { ok: false, reason: "flow_invalid_board_card" };
  const output = connectionOutput(source, target, connection);
  const input = connectionPort(target, kind, "in", targetPort);
  if (!output) return { ok: false, reason: "flow_invalid_output" };
  if (output.purpose && (kind !== "reference" || !targetAcceptsSlots))
    return { ok: false, reason: output.purpose === "tool" ? "flow_tool_agent_only" : "flow_check_agent_only" };
  if (!input) return { ok: false, reason: "flow_invalid_input" };
  if (kind === "reference" && targetSpec?.singleReferenceInput && connection.edges?.some(edge =>
    edge.id !== connection.edgeId && edge.kind === "reference" && edge.target === target.id))
    return { ok: false, reason: "flow_port_occupied" };
  if (kind === "reference" && targetAcceptsSlots) {
    const slot = effectiveReferenceSlot(source, connection, { port: output });
    // A legacy unslotted reference keeps exactly the pre-slot injection contract.
    if (connection.slot !== undefined || slot !== "inject") {
      const placement = canPlugSlot(source, slot, { port: output, taint: isUntrusted(connection.snapshotContent) ? "untrusted" : source.taint });
      if (!placement.ok) return placement;
    }
  }
  if (output.purpose && (connection.snapshotContent !== undefined || connection.snapshotText !== undefined))
    return { ok: false, reason: "flow_tool_snapshot" };
  if (occupiedGrowPort(source, output, connection) || occupiedGrowPort(target, input, connection))
    return { ok: false, reason: "flow_port_occupied" };
  if (customTypeOf(output.dataType)?.representation === "handle" &&
      target.flowType?.split("/")[0] !== output.dataType.split("/")[0])
    return { ok: false, reason: "flow_handle_pack_only" };
  if (kind === "reference" && isLoadoutNode(target)) return { ok: true };
  const match = matchPortTypes(output, input, {
    kind, targetKind: target.kind, targetFlowType: target.flowType,
    customTypeToText: (id) => customTypeOf(id)?.serializableToText === true,
  });
  if (!match.ok) return match;
  // Distinct outlets of one producer can be mutually exclusive. The consumer verifies actual arrivals.
  if (singleValueInput(target, kind, targetPort) &&
      connection.edges?.some(edge => edge.id !== connection.edgeId && edge.kind !== "event" && edge.target === target.id &&
        (kind === "reference" || edge.kind === "reference" || edge.source !== source.id || (edge.sourcePort ?? "out") === (connection.sourcePort ?? "out")) &&
        (connectionPort(target, edge.kind, "in", edge.targetPort)?.id === input.id)))
    return { ok: false, reason: "flow_single_value_port" };
  return match;
}
