import { allNodePorts, connectionPort } from "../../core/connect.ts";
import type { PortSpec } from "../../core/nodes/types.ts";
import type { Box } from "../../core/geometry.ts";
import type { FlowEdge, FlowNode } from "../../types.ts";
import { hasSlotPanel, sideSlotLayout, type AgentSlotLayout } from "./agentSlotLayout.ts";

export type PortSide = PortSpec["direction"];

export function referencePorts(node: FlowNode, side: PortSide) {
  return allNodePorts(node).filter(port => port.role === "reference" && port.direction === side);
}

export function hasReferencePanel(node: FlowNode, side: PortSide) {
  return hasSlotPanel(node) ? side === "in" : referencePorts(node, side).length > 1;
}

export function referencePortId(edge: FlowEdge, node: FlowNode, side: PortSide) {
  return (side === "in" ? edge.targetPort : edge.sourcePort) ?? connectionPort(node, "reference", side)?.id;
}

export interface NodeReferenceLayout extends AgentSlotLayout {
  direction: PortSide;
  ports: PortSpec[];
}

export function referencePanelLayout(node: FlowNode, direction: PortSide, progress: number, point: { x: number; y: number },
  viewport: Box, edgeCount: number, scale = 1): NodeReferenceLayout | null {
  const ports = referencePorts(node, direction);
  if (hasSlotPanel(node) || ports.length < 2) return null;
  const size = { w: 216, h: Math.min(420, 44 + ports.length * 32 + edgeCount * 26) };
  return { ...sideSlotLayout(node.id, direction, progress, point, viewport, size, scale), direction, ports };
}
