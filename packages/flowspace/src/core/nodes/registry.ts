import type { FlowNode, JsonObject } from "../../types.ts";
import type { NodeDescriptor, PortSpec } from "./types.ts";
import { judges } from "./judge/index.ts";
import { fanout, mergeSort } from "./fanout.ts";
import { dataDescriptors, dataMode } from "./data/descriptors.ts";
import { assignmentNode, variableNode } from "./variables.ts";
import { gitExec, terminalExec } from "./operations.ts";
import { humanNodes, noticeNode, triggerNode } from "./interactions.ts";
import { randomNode } from "./play.ts";
import { loadout } from "./loadout.ts";
import { scriptNode } from "./script.ts";
import { evalPortTemplates, templateGroupTypes } from "./portTemplates.ts";

export const DEFAULT_FLOW_SIZE: NodeDescriptor["size"] = {
  compact: [256, 96],
  full: [312, 200],
};

const descriptors = new Map<string, NodeDescriptor>([...judges, fanout, mergeSort, variableNode, assignmentNode,
  gitExec, terminalExec, triggerNode, noticeNode, randomNode, loadout, scriptNode, ...humanNodes, ...dataDescriptors].map(descriptor => [descriptor.flowType, descriptor]));

const descriptorListeners = new Set<() => void>();
export function subscribeDescriptors(listener: () => void): () => void {
  descriptorListeners.add(listener);
  return () => { descriptorListeners.delete(listener); };
}
const descriptorsChanged = () => descriptorListeners.forEach((listener) => listener());

export function registerDescriptor<C extends JsonObject>(
  descriptor: NodeDescriptor<C>,
): () => void {
  const { flowType } = descriptor;
  if (descriptors.has(flowType)) throw new Error(`节点类型已注册：${flowType}`);
  descriptors.set(flowType, descriptor);
  descriptorsChanged();
  let registered = true;
  return () => {
    if (!registered) return;
    registered = false;
    descriptors.delete(flowType);
    descriptorsChanged();
  };
}

export function descriptorOf(flowType: string | undefined): NodeDescriptor | undefined {
  return flowType ? descriptors.get(flowType) : undefined;
}

export function listDescriptors(): NodeDescriptor[] {
  return [...descriptors.values()];
}

export function isExecutable(node: FlowNode): boolean {
  const descriptor = node.kind === "flow" ? descriptorOf(node.flowType) : undefined;
  return node.kind === "agent" || (!!descriptor && !descriptor.capabilities.resourceOnly);
}

export function flowRunsCode(node: FlowNode): boolean {
  return node.kind === "flow" && (descriptorOf(node.flowType)?.capabilities.runsCode === true ||
    (node.flowType === mergeSort.flowType && node.config?.sortMode === "code") || dataMode(node) === "code");
}

export function portsOf(node: FlowNode): PortSpec[] {
  const descriptor = node.kind === "flow" ? descriptorOf(node.flowType) : undefined;
  if (!descriptor) return node.resolvedPorts ?? [];
  if (descriptor.faces?.includes("define") && node.resolvedPorts) return node.resolvedPorts;
  if (!descriptor.portTemplates) return descriptor.ports(node.config ?? descriptor.defaultConfig);
  const config = node.flowType?.startsWith("flowspace/")
    ? { ...descriptor.defaultConfig, ...node.config } : node.config ?? descriptor.defaultConfig;
  try {
    return evalPortTemplates(descriptor.portTemplates, config, { resolvedPorts: node.resolvedPorts });
  } catch (error) {
    if (node.flowType?.startsWith("flowspace/")) throw error;
    // The Host diagnoses invalid custom configuration. Keep current static sockets renderable.
    const groups = templateGroupTypes(descriptor.portTemplates);
    const fixed = descriptor.portTemplates.filter((template) => template.kind !== "each").map((template) => ({
      ...template, ...(template.typeGroup ? { allowedTypes: groups.get(template.typeGroup) } : {}),
    }));
    const ports = evalPortTemplates(fixed, config, { resolvedPorts: node.resolvedPorts });
    for (const port of node.resolvedPorts ?? []) {
      if (descriptor.portTemplates.some((template) => template.kind === "each" &&
          template.role === port.role && template.direction === port.direction &&
          port.id.startsWith(template.idPrefix ?? template.field + ":")) &&
          !ports.some((current) => current.role === port.role && current.direction === port.direction && current.id === port.id)) {
        ports.push(port);
      }
    }
    return ports;
  }
}

export function sizeOf(node: Pick<FlowNode, "flowType">, compact: boolean): [number, number] {
  const size = descriptorOf(node.flowType)?.size ?? DEFAULT_FLOW_SIZE;
  return compact ? size.compact : size.full;
}
