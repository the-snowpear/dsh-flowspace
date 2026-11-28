import type { FlowEdge, FlowNode, JsonObject } from "../../types.ts";
import type { NodeCapabilities, NodeFace, PackManifest } from "../../sdk/index.ts";
import { builtinSpecOf } from "../builtinSpecs.ts";
import { listPackManifests, manifestNodeOf } from "./catalog.ts";
import { dataMode } from "./data/descriptors.ts";
import { triggerNode } from "./interactions.ts";
import { isOperation } from "./operations.ts";
import { descriptorOf, portsOf } from "./registry.ts";
import { variableNode } from "./variables.ts";

export const isCustomFlowNode = (node: Pick<FlowNode, "kind" | "flowType"> | undefined): boolean =>
  node?.kind === "flow" && !!node.flowType && (!node.flowType.startsWith("flowspace/") || node.flowType.startsWith("flowspace/composite."));

export function nodeCapabilities(node: FlowNode): NodeCapabilities {
  const builtin = builtinSpecOf(node.kind);
  if (builtin) return builtin.capabilities(node);
  const capabilities = descriptorOf(node.flowType)?.capabilities ?? {};
  return { ...capabilities, ...(dataMode(node) === "ai" ? { callsModel: true } : {}) };
}

export function nodeFaces(node: FlowNode): NodeFace[] {
  if (node.kind !== "flow") return [];
  if (node.flowType === triggerNode.flowType) return (node.config?.mode ?? "launchpad") === "launchpad" ? ["manual"] : [];
  const descriptor = descriptorOf(node.flowType);
  return descriptor?.faces ?? descriptor?.manifest?.faces ??
    (descriptor && !descriptor.capabilities.resourceOnly ? ["run"] : []);
}

export function packOfNode(node: FlowNode): PackManifest | undefined {
  return listPackManifests().find(pack => pack.contributes.nodes?.some(declaration => declaration.flowType === node.flowType));
}

/** Permission-bearing runtimes and requests are side effects even when an author omits the flag. */
export function hasSideEffects(node: FlowNode): boolean {
  if (node.flowType === "flowspace/script") {
    const p = node.config?.permissions as PackManifest["permissions"] | undefined;
    return !!(p?.hosts?.length || p?.llm || p?.files === "workspace-write" || p?.vars === "write");
  }
  if (nodeCapabilities(node).sideEffects) return true;
  const pack = packOfNode(node);
  return !!pack && (pack.runtime === "node" || pack.runtime === "python" ||
    !!pack.permissions.hosts?.length || !!pack.permissions.connections?.length || pack.permissions.files === "workspace-write");
}

export function isTriggerNode(node: FlowNode): boolean {
  return !!nodeCapabilities(node).emitsTriggerTokens || nodeFaces(node).some(face => ["poll", "webhook", "manual"].includes(face));
}
export const emitsTriggers = isTriggerNode;

export function triggerKind(node: FlowNode): "manual" | "clock" | "external" | undefined {
  if (!isTriggerNode(node)) return undefined;
  if (node.flowType === triggerNode.flowType) {
    const mode = node.config?.mode ?? "launchpad";
    return mode === "launchpad" ? "manual" : ["interval", "cron", "rrule"].includes(String(mode)) ? "clock" : "external";
  }
  return nodeFaces(node).some(face => face === "poll" || face === "webhook") ? "external" : "manual";
}

export const isVariableNode = (node: FlowNode | undefined): boolean => node?.flowType === variableNode.flowType;
export const isBuiltinTrigger = (node: FlowNode): boolean => node.flowType === triggerNode.flowType;
export const hasStatusPort = (node: FlowNode): boolean => !!nodeCapabilities(node).emitsStatusEvents;
export const isAgentToolNode = (node: FlowNode): boolean => !!nodeCapabilities(node).exposesAgentTool || nodeFaces(node).includes("tool");
export function isAgentToolReference(node: FlowNode, edge: { kind: FlowEdge["kind"]; sourcePort?: string; slot?: string }): boolean {
  return edge.kind === "reference" && (edge.slot === "tool" ||
    portsOf(node).some(port => port.role === "reference" && port.direction === "out" && port.id === (edge.sourcePort ?? "out") && port.purpose === "tool"));
}

export function hasStaticReference(node: FlowNode): boolean {
  return isVariableNode(node) || nodeFaces(node).includes("read") ||
    node.kind === "flow" && dataMode(node) === "rule" && portsOf(node).some(port => port.role === "reference" && port.direction === "out" && !port.purpose);
}

/** Built-in root semantics stay local to node definitions; custom roots are driven by their run face and ports. */
export function canStartFlowNode(node: FlowNode, hasReferences: boolean): boolean {
  if (node.flowType === "flowspace/script" || node.flowType?.startsWith("flowspace/composite.")) return !nodeCapabilities(node).resourceOnly;
  if (node.flowType === "flowspace/constant" || node.flowType === "flowspace/random" ||
      node.flowType === "flowspace/assign" && node.config?.inputValue === false) return true;
  if (isCustomFlowNode(node)) return nodeFaces(node).includes("run") &&
    (hasReferences || !portsOf(node).some(port => port.direction === "in" && port.role === "continuation"));
  return hasReferences && (node.flowType === "flowspace/fanout" || descriptorOf(node.flowType)?.family === "data");
}


/** Old trigger documents are accepted at load boundaries, never left with two editable enable switches. */
export function migrateLegacyTriggerPolicy(node: FlowNode): void {
  if (!isBuiltinTrigger(node)) return;
  const config = { ...node.config };
  node.trigger = { enabled: typeof config.enabled === "boolean" ? config.enabled : false,
    ...(typeof config.cooldownSec === "number" ? { cooldownSec: config.cooldownSec } : {}),
    ...(typeof config.dailyLimit === "number" ? { dailyLimit: config.dailyLimit } : {}),
    ...(["queue", "skip", "interrupt"].includes(String(config.busy)) ? { busy: config.busy as "queue" | "skip" | "interrupt" } : {}),
    ...node.trigger };
  for (const key of ["enabled", "cooldownSec", "dailyLimit", "busy"]) delete config[key];
  node.config = config;
}

export function disableTrigger(node: FlowNode): void {
  migrateLegacyTriggerPolicy(node);
  if (node.trigger || isTriggerNode(node)) node.trigger = { ...node.trigger, enabled: false };
}

export function clearOperationApproval(node: FlowNode): void {
  delete node.agentAuthoredApproved;
  if (isOperation(node.flowType)) node.config = { ...node.config, approved: [] };
}

/** Accounts are environment-specific selections, never part of a portable definition. */
export function stripConnectionAccounts(node: FlowNode): void {
  const ui = manifestNodeOf(node.flowType)?.ui;
  if (!node.config || !ui) return;
  const config: JsonObject = { ...node.config };
  for (const [field, meta] of Object.entries(ui)) if (meta.widget === "connection") config[field] = "";
  node.config = config;
}
