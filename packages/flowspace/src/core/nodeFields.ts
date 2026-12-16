import type { FlowEdge, FlowNode, JsonObject, MessageLink } from "../types.ts";
import { clearOperationApproval, disableTrigger, stripConnectionAccounts } from "./nodes/policy.ts";

/** Ephemeral UI-only fields stripped on template capture, instantiation, snapshot and clipboard copy. */
export const EPHEMERAL_UI_NODE_FIELDS = ["window", "nudge"] as const satisfies readonly (keyof FlowNode)[];

/** Host/session-identity fields stripped when creating a fresh copy of a node (clipboard / template instantiation). */
export const SESSION_IDENTITY_NODE_FIELDS = [
  "sessionId",
  "lastSubmittedTask",
] as const satisfies readonly (keyof FlowNode)[];

export const DIRECTOR_RUNTIME_NODE_FIELDS = [
  "agentAuthored",
  "agentAuthoredApproved",
  "authoredByDirectorNodeId",
  "directorRevision",
] as const satisfies readonly (keyof FlowNode)[];

/** Host identity fields are never copied into a user-created/template instance. */
export const DIRECTOR_IDENTITY_NODE_FIELDS = [
  "agentAuthored",
  "agentAuthoredApproved",
  "authoredByDirectorNodeId",
  "directorRevision",
  "canvasRole",
  "trustTier",
  "canvasPolicy",
] as const satisfies readonly (keyof FlowNode)[];

/** All machine- and session-bound fields stripped when capturing a portable workflow template. */
export const PORTABLE_STRIP_NODE_FIELDS = [
  ...SESSION_IDENTITY_NODE_FIELDS,
  ...EPHEMERAL_UI_NODE_FIELDS,
  ...DIRECTOR_IDENTITY_NODE_FIELDS,
  "workspaceId",
  "cwd",
  "branch",
  "worktreePath",
  "changesSessionId",
  "changesSeq",
  "changesTurn",
  "terminalSessionId",
  "terminalId",
] as const satisfies readonly (keyof FlowNode)[];

/** Host-owned binding fields preserved when an already-bound node is saved, restored, or reconciled in a fanout lane. */
export const PRESERVED_BOUND_NODE_FIELDS = [
  "sessionId",
  "cwd",
  "workspaceId",
  "branch",
  "worktreePath",
  "lastSubmittedTask",
] as const satisfies readonly (keyof FlowNode)[];

/** Edge runtime-freshness fields stripped when capturing a portable template or cloning a fanout edge. */
export const PORTABLE_STRIP_EDGE_FIELDS = [
  "loadoutSentVersions",
  "sentVersion",
  "currentVersion",
  "authoredByDirectorNodeId",
  "directorRevision",
] as const;

/**
 * Authored node fields synchronized from a template slot onto an unbound canvas instance
 * when `keepTasks` is false. Centralizing this list prevents silent field loss as FlowNode grows.
 */
export const TEMPLATE_SYNC_NODE_FIELDS = [
  "title",
  "titleKey",
  "customTitle",
  "instruction",
  "sessionOrigin",
  "text",
  "taint",
  "flowType",
  "config",
  "configVersion",
  "trigger",
  "breakpoint",
  "budget",
  "canvasToolsOnly",
  "laneBindings",
  "lanePersona",
  "agentPreset",
  "identityMode",
  "maxCheckRounds",
  "planMode",
  "teamRef",
  "teamConfig",
  "teamLayout",
  "roleRef",
  "teamModel",
  "maxInstances",
  "slotId",
  "roleLabel",
  "nativeTrigger",
  "runMode",
  "rerun",
  "fixed",
  "expanded",
  "pinned",
  "color",
  "columns",
  "boardSettings",
  "items",
  "selectedItems",
  "gitTab",
  "gitCommitOid",
] as const satisfies readonly (keyof FlowNode)[];

/** Authored node fields whose divergence from a fanout master marks the lane as overridden. */
export const FANOUT_OVERRIDE_NODE_FIELDS = [
  "title",
  "instruction",
  "draft",
  "sessionOrigin",
  "text",
  "config",
  "configVersion",
  "breakpoint",
  "budget",
  "canvasToolsOnly",
  "agentAuthored",
  "canvasRole",
  "trustTier",
  "canvasPolicy",
  "laneBindings",
  "lanePersona",
  "agentPreset",
  "identityMode",
  "maxCheckRounds",
  "columns",
  "boardSettings",
  "selectedItems",
  "items",
  "roleLabel",
  "planMode",
  "teamRef",
  "teamConfig",
  "teamLayout",
  "roleRef",
  "teamModel",
  "maxInstances",
  "slotId",
  "nativeTrigger",
  "runMode",
  "rerun",
] as const satisfies readonly (keyof FlowNode)[];

/** Authored edge fields whose divergence from a fanout master marks the lane as overridden. */
export const FANOUT_OVERRIDE_EDGE_FIELDS = [
  "kind",
  "source",
  "target",
  "sourcePort",
  "targetPort",
  "mode",
  "trigger",
  "emitMode",
  "always",
  "logic",
  "sourceItemKey",
  "permission",
  "ask",
  "delivery",
  "event",
  "slot",
  "slotOrder",
  "slotLabel",
  "slotPin",
] as const;

export function stripFields<T extends object>(target: T, fields: readonly string[]): T {
  const record = target as Record<string, unknown>;
  for (const field of fields) delete record[field];
  return target;
}

/** A flow node's mark describes its last result, which is not copied. On a content card it belongs to the copied text. */
function dropResultTaint(node: FlowNode): void {
  if (node.kind === "flow") delete node.taint;
}

export function stripForPortableTemplate(node: FlowNode): FlowNode {
  stripFields(node, PORTABLE_STRIP_NODE_FIELDS);
  dropResultTaint(node);
  disableTrigger(node);
  clearOperationApproval(node);
  stripConnectionAccounts(node);
  return node;
}

export function stripForFreshInstance(node: FlowNode): FlowNode {
  stripFields(node, SESSION_IDENTITY_NODE_FIELDS);
  stripFields(node, EPHEMERAL_UI_NODE_FIELDS);
  stripFields(node, DIRECTOR_IDENTITY_NODE_FIELDS);
  dropResultTaint(node);
  disableTrigger(node);
  clearOperationApproval(node);
  stripConnectionAccounts(node);
  return node;
}

export function stripEdgeForPortableTemplate(edge: FlowEdge): FlowEdge {
  return stripFields(edge, PORTABLE_STRIP_EDGE_FIELDS);
}

export function copyBoundNodeFields(target: FlowNode, prior: FlowNode): void {
  for (const field of PRESERVED_BOUND_NODE_FIELDS) {
    if (prior[field] !== undefined) {
      (target as unknown as Record<string, unknown>)[field] = prior[field];
    }
  }
}

export function syncTemplateAuthoredFields(target: FlowNode, source: FlowNode): void {
  for (const field of TEMPLATE_SYNC_NODE_FIELDS) {
    const value = source[field];
    if (value === undefined) {
      delete (target as unknown as Record<string, unknown>)[field];
    } else {
      (target as unknown as Record<string, unknown>)[field] =
        typeof value === "object" && value !== null ? structuredClone(value) : value;
    }
  }
  target.draft = source.draft;
}

/** Remap fork session origin when copying or instantiating a subgraph/template. */
export function remapSessionOrigin(
  node: FlowNode,
  ids: ReadonlyMap<string, string>,
): void {
  if (!node.sessionOrigin?.fork) return;
  const remapped = ids.get(node.sessionOrigin.fork);
  if (remapped) node.sessionOrigin = { fork: remapped };
}

/** Remap scoped canvas-control references when a node is copied or instantiated. */
export function remapCanvasPolicyScope(
  node: FlowNode,
  ids: ReadonlyMap<string, string>,
): void {
  const scope = node.canvasPolicy?.scope;
  if (!scope?.ids) return;
  scope.ids = scope.ids.map((id) => ids.get(id) ?? id);
}

/** Remap target Agent IDs inside an artificial-input node policy when copied. */
export function remapNodeAgentPolicy(
  node: FlowNode,
  ids: ReadonlyMap<string, string>,
): void {
  const policy = node.config?.agentPolicy;
  const allowed = policy && typeof policy === "object" && !Array.isArray(policy)
    && Array.isArray(policy.allowedNodeIds)
    ? policy.allowedNodeIds.filter((id): id is string => typeof id === "string")
    : undefined;
  if (!allowed) return;
  node.config = {
    ...node.config,
    agentPolicy: {
      ...(policy as JsonObject),
      allowedNodeIds: allowed.map((id) => ids.get(id) ?? id),
    },
  };
}

/** Remap node references inside a release policy when an edge is copied. */
export function remapAgentReleasePolicy(
  edge: FlowEdge,
  ids: ReadonlyMap<string, string>,
): void {
  if (edge.kind !== "continuation") return;
  const allowed = edge.agentReleasePolicy?.allowedNodeIds;
  if (!allowed) return;
  edge.agentReleasePolicy!.allowedNodeIds = allowed.map((id) => ids.get(id) ?? id);
}

/** Portable message links have no grants or messages; copied endpoints always start disabled and held. */
export function cloneMessageLinks(
  links: readonly MessageLink[] | undefined, ids: ReadonlyMap<string, string>,
  options: { x?: number; y?: number; allocateId?: () => string } = {},
): MessageLink[] {
  return (links ?? []).flatMap((link) => {
    const a = ids.get(link.a.nodeId), b = ids.get(link.b.nodeId);
    if (!a || !b) return [];
    const clone = structuredClone(link);
    clone.id = (options.allocateId ?? (() => crypto.randomUUID()))();
    clone.a.nodeId = a;
    clone.b.nodeId = b;
    clone.enabled = false;
    clone.delivery.a.whenIdle = clone.delivery.b.whenIdle = "hold";
    delete clone.authoredByDirectorNodeId;
    delete clone.directorRevision;
    if (clone.waypoints) clone.waypoints = clone.waypoints.map(point => ({ ...point, x: point.x + (options.x ?? 0), y: point.y + (options.y ?? 0) }));
    return [clone];
  });
}
