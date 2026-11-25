import type {
  AgentHumanPolicy,
  CanvasAgentControlSettings,
  CanvasControlAction,
  CanvasControlLimits,
  CanvasControlPolicy,
  CanvasControlScope,
  CanvasTrustTier,
  FlowNode,
  FlowspaceDocument,
} from "../types.ts";

const POLICY_RANK: Record<AgentHumanPolicy, number> = {
  allow: 0,
  confirm: 1,
  "human-only": 2,
};

function strictestPolicy(...policies: Array<AgentHumanPolicy | undefined>): AgentHumanPolicy {
  return policies.filter((policy): policy is AgentHumanPolicy => policy !== undefined).reduce<AgentHumanPolicy>(
    (current, policy) => POLICY_RANK[policy] > POLICY_RANK[current] ? policy : current,
    "allow",
  );
}

export interface EffectiveCanvasControlPolicy {
  scope: CanvasControlScope;
  humanHandling: AgentHumanPolicy;
  releaseHandling: AgentHumanPolicy;
  allowedActions: CanvasControlAction[];
  limits: Required<CanvasControlLimits>;
}

const DEFAULT_LIMITS: Required<CanvasControlLimits> = {
  maxSpawnDepth: 3,
  maxStartsPerStep: 10,
  maxStartsPerTurn: 10,
  maxTreeRuns: 30,
  maxAutoRetries: 3,
  maxLoopExtensions: 3,
  maxWakeupsPerStep: 10,
  maxWatchRegistrationsPerStep: 20,
  maxWatchDurationSec: 3600,
};

const OPERATOR_OBSERVE_ACTIONS: CanvasControlAction[] = ["inspect", "board"];
const DIRECTOR_OBSERVE_ACTIONS: CanvasControlAction[] = [
  "inspect", "read_doc", "validate", "present", "board",
];
const OPERATOR_COLLABORATE_ACTIONS: CanvasControlAction[] = [
  "inspect", "start", "control", "watch", "answer", "release", "board",
];
const DIRECTOR_COLLABORATE_ACTIONS: CanvasControlAction[] = [
  "inspect", "read_doc", "validate", "present", "edit_add",
  "start", "control", "watch", "answer", "release", "board",
];

function actionsForTier(
  tier: CanvasTrustTier,
  role: FlowNode["canvasRole"],
): CanvasControlAction[] {
  const director = role === "director";
  if (tier === "observe") {
    return [...(director ? DIRECTOR_OBSERVE_ACTIONS : OPERATOR_OBSERVE_ACTIONS)];
  }
  const actions = director
    ? DIRECTOR_COLLABORATE_ACTIONS
    : OPERATOR_COLLABORATE_ACTIONS;
  return [...actions, ...(tier === "autonomous" && director ? ["edit_full" as const] : [])];
}

/** Resolve the role/tier defaults and apply an agent's explicit policy overrides. */
export function resolveEffectivePolicy(
  node: Pick<FlowNode, "canvasRole" | "trustTier" | "canvasPolicy">,
  canvasSettings: CanvasAgentControlSettings = {},
): EffectiveCanvasControlPolicy {
  const tier = node.trustTier ?? "collaborate";
  const explicit = node.canvasPolicy ?? {};
  const actions = explicit.allowedActions
    ? [...new Set(explicit.allowedActions)]
    : actionsForTier(tier, node.canvasRole);
  const limits = {
    ...DEFAULT_LIMITS,
    ...(canvasSettings.limits ?? {}),
    ...(explicit.limits ?? {}),
  };
  return {
    scope: explicit.scope ?? { kind: "canvas", canvasId: "main" },
    humanHandling:
      explicit.humanHandling ??
      canvasSettings.defaultHumanPolicy ??
      "allow",
    releaseHandling:
      explicit.releaseHandling ??
      canvasSettings.defaultReleasePolicy ??
      (tier === "autonomous" ? "allow" : "confirm"),
    allowedActions: actions,
    limits,
  };
}

/** Resolve A1 policy by taking the strictest canvas, caller and target policy. */
export function resolveHumanStepPolicy(
  actor: Pick<FlowNode, "id" | "trustTier" | "canvasRole" | "canvasPolicy">,
  canvasSettings: CanvasAgentControlSettings = {},
  targetAgentPolicy?: { mode: AgentHumanPolicy; allowedNodeIds?: string[] },
): AgentHumanPolicy {
  if (targetAgentPolicy?.allowedNodeIds?.length && !targetAgentPolicy.allowedNodeIds.includes(actor.id)) {
    return "human-only";
  }
  const effective = resolveEffectivePolicy(actor, canvasSettings);
  return strictestPolicy(
    canvasSettings.defaultHumanPolicy,
    effective.humanHandling,
    targetAgentPolicy?.mode,
  );
}

/** Resolve A2 policy by taking the strictest canvas, caller and edge/gate policy. */
export function resolveReleaseTokenPolicy(
  actor: Pick<FlowNode, "id" | "trustTier" | "canvasRole" | "canvasPolicy">,
  canvasSettings: CanvasAgentControlSettings = {},
  targetReleasePolicy?: { mode: AgentHumanPolicy; allowedNodeIds?: string[] },
  isGateEdge = false,
): AgentHumanPolicy {
  if (targetReleasePolicy?.allowedNodeIds?.length && !targetReleasePolicy.allowedNodeIds.includes(actor.id)) {
    return "human-only";
  }
  const effective = resolveEffectivePolicy(actor, canvasSettings);
  const canvasDefault = canvasSettings.defaultReleasePolicy ??
    (actor.trustTier === "autonomous" ? "allow" : "confirm");
  return strictestPolicy(
    canvasDefault,
    effective.releaseHandling,
    isGateEdge ? targetReleasePolicy?.mode : undefined,
  );
}

function descendants(doc: FlowspaceDocument, groupId: string, ids: Set<string>): void {
  for (const node of doc.nodes) {
    if (node.parentId !== groupId || ids.has(node.id)) continue;
    ids.add(node.id);
    if (node.kind === "group") descendants(doc, node.id, ids);
  }
}

/** Return node IDs visible within a policy scope, including selected groups' descendants. */
export function resolveVisibleNodeIds(
  doc: FlowspaceDocument,
  policy: EffectiveCanvasControlPolicy | CanvasControlPolicy,
  _actorNodeId?: string,
): Set<string> {
  const scope = policy.scope ?? { kind: "canvas" as const };
  if (scope.kind === "canvas") return new Set(doc.nodes.map((node) => node.id));
  const known = new Set(doc.nodes.map((node) => node.id));
  const visible = new Set<string>();
  for (const id of scope.ids ?? []) {
    if (!known.has(id)) continue;
    visible.add(id);
    if (scope.kind === "groups" && doc.nodes.find((node) => node.id === id)?.kind === "group") {
      descendants(doc, id, visible);
    }
  }
  return visible;
}

export function scopeAllowsNode(
  doc: FlowspaceDocument,
  policy: EffectiveCanvasControlPolicy | CanvasControlPolicy,
  nodeId: string,
): boolean {
  return resolveVisibleNodeIds(doc, policy).has(nodeId);
}

export function scopeAllowsGroup(
  doc: FlowspaceDocument,
  policy: EffectiveCanvasControlPolicy | CanvasControlPolicy,
  groupId: string,
): boolean {
  const visible = resolveVisibleNodeIds(doc, policy);
  if (visible.has(groupId)) return true;
  const group = doc.nodes.find((node) => node.id === groupId);
  if (!group || group.kind !== "group") return false;
  return [...visible].some((id) => doc.nodes.find((node) => node.id === id)?.parentId === groupId);
}
