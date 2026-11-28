import type { FlowNode, NodeKind } from "../types.ts";
import type { AgentReferenceSlot, NodeCapabilities, PortSpec } from "../sdk/index.ts";

export interface BuiltinNodeSpec {
  kind: Exclude<NodeKind, "flow">;
  /** Ports declared in the exact same PortSpec format as Flow NodeDescriptors. */
  ports: (node: FlowNode) => PortSpec[];
  /** Capabilities declared in the exact same NodeCapabilities format as Flow NodeDescriptors. */
  capabilities: (node: FlowNode) => NodeCapabilities;
  /** Whether this node kind only participates via staffing (staffOf) and rejects all wire edges. */
  staffOnly?: boolean;
  /** Whether incoming reference wires to this node are single-occupancy (e.g. display card). */
  singleReferenceInput?: boolean;
  /** Whether this node has an Agent-style slot panel for incoming reference wires. */
  acceptsAgentSlots?: boolean;
  /** Whether outgoing continuation wires negotiate structured list/record output with the receiver. */
  negotiatesStructuredOutput?: boolean;
  /** Natural default slot when wired as a reference source to an Agent/Loadout. */
  defaultReferenceSlot?: Exclude<AgentReferenceSlot, "task">;
  /** Whether this node can be used as an ordinary text/context reference source. */
  ordinaryTextSource?: boolean;
}

const refOut = (dataType: PortSpec["dataType"] = "text"): PortSpec => ({
  id: "out", role: "reference", direction: "out", dataType,
});
const refIn = (dataType: PortSpec["dataType"] = "text"): PortSpec => ({
  id: "in", role: "reference", direction: "in", dataType,
});
const contIn = (dataType: PortSpec["dataType"] = "text"): PortSpec => ({
  id: "in", role: "continuation", direction: "in", dataType,
});
const contOut = (dataType: PortSpec["dataType"] = "text"): PortSpec => ({
  id: "out", role: "continuation", direction: "out", dataType,
});
const errorOut: PortSpec = {
  id: "error", role: "continuation", direction: "out", dataType: "text", fixed: "error", labelKey: "flow_error",
};
const eventOut: PortSpec = {
  id: "out", role: "event", direction: "out", dataType: "signal",
};

/**
 * Single declarative port and capability rule table for all built-in non-flow node kinds.
 * `connectionPort`, `canConnect`, wire-drop candidates, and inspector options derive from here.
 */
export const BUILTIN_NODE_SPECS: Record<Exclude<NodeKind, "flow">, BuiltinNodeSpec> = {
  agent: {
    kind: "agent",
    ports: () => [contIn("text"), contOut("text"), errorOut, refIn("text"), refOut("text"), eventOut],
    capabilities: () => ({ callsModel: true, acceptsEvents: true, emitsStatusEvents: true }),
    acceptsAgentSlots: true,
    negotiatesStructuredOutput: true,
    defaultReferenceSlot: "inject",
    ordinaryTextSource: true,
  },
  note: {
    kind: "note",
    ports: () => [contIn("text"), refOut("text"), eventOut],
    capabilities: () => ({ writableContainer: true, acceptsEvents: true, emitsStatusEvents: true }),
    defaultReferenceSlot: "context",
    ordinaryTextSource: true,
  },
  board: {
    kind: "board",
    ports: () => [contIn("text"), refOut("list"), eventOut],
    capabilities: () => ({ writableContainer: true, acceptsEvents: true, emitsStatusEvents: true }),
    defaultReferenceSlot: "context",
    ordinaryTextSource: true,
  },
  file: {
    kind: "file",
    ports: () => [contIn("text"), refOut("file"), eventOut],
    capabilities: () => ({ writableContainer: true, acceptsEvents: true, emitsStatusEvents: true }),
    defaultReferenceSlot: "inject",
    ordinaryTextSource: true,
  },
  display: {
    kind: "display",
    ports: () => [refIn("text"), refOut("text")],
    capabilities: () => ({}),
    singleReferenceInput: true,
    defaultReferenceSlot: "inject",
    ordinaryTextSource: true,
  },
  git: {
    kind: "git",
    ports: () => [refOut("text"), eventOut],
    capabilities: () => ({ emitsStatusEvents: true }),
    defaultReferenceSlot: "context",
    ordinaryTextSource: true,
  },
  changes: {
    kind: "changes",
    ports: () => [refOut("text")],
    capabilities: () => ({}),
    defaultReferenceSlot: "inject",
    ordinaryTextSource: true,
  },
  terminal: {
    kind: "terminal",
    ports: () => [refOut("text"), eventOut],
    capabilities: () => ({ emitsStatusEvents: true }),
    defaultReferenceSlot: "inject",
    ordinaryTextSource: true,
  },
  group: {
    kind: "group",
    ports: (node) => (node.fanout ? [refOut("text"), eventOut] : [refOut("text")]),
    capabilities: (node) => ({ emitsStatusEvents: !!node.fanout }),
  },
  detail: {
    kind: "detail",
    ports: () => [refOut("text")],
    capabilities: () => ({}),
  },
  role: {
    kind: "role",
    ports: () => [],
    capabilities: () => ({}),
    staffOnly: true,
  },
};

export function builtinSpecOf(kind: NodeKind): BuiltinNodeSpec | undefined {
  return kind === "flow" ? undefined : BUILTIN_NODE_SPECS[kind];
}

export function builtinPortsOf(node: FlowNode): PortSpec[] {
  return builtinSpecOf(node.kind)?.ports(node) ?? [];
}
