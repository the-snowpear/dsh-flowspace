import { agentReferenceSlots } from "../sdk/index.ts";
import { z } from "zod";
import { defineDomain, domainTable } from "@deepseek-ai/dsh-storage-domain";
import { sanitizeDocumentForWire } from "../core/document.ts";
import { canConnect, canStreamTo, supportsEmission } from "../core/connect.ts";
import { hasStreamingEvents } from "../core/eventPolicy.ts";
import { migrateDocument, migrateGraph, migrateRun } from "../core/migrate.ts";
import { reconcileLoopLimits } from "../core/graph.ts";
import { canLinkMessage } from "../core/messages.ts";
import { descriptorOf } from "../core/nodes/registry.ts";
import { reconcileResolvedPorts, fieldUi } from "../core/nodes/catalog.ts";
import { isOperation } from "../core/nodes/operations.ts";
import { isAgentToolReference, isCustomFlowNode, migrateLegacyTriggerPolicy } from "../core/nodes/policy.ts";
import { deepEqual } from "../core/utils.ts";
import { validateLoadouts } from "../core/agentSlots.ts";
import { isLoadoutNode } from "../core/nodes/loadout.ts";
import { tFor } from "../core/i18n.ts";
import { BOARD_COLORS, BOARD_LIMITS, BOARD_PRIORITIES, BOARD_REF_SCOPES, BOARD_ROLES, pruneBoardReferences } from "../core/board.ts";
import { DELIVERY_MODES } from "../core/containers.ts";
import { VARIABLE_SCOPES, VARIABLE_TYPES } from "../core/nodes/variables.ts";
import { MAX_ROLE_MEMBERS, MAX_TEAM_SLOTS, SLOT_ID } from "../core/team.ts";
import { trustedPackSchema } from "./packs/trustStore.ts";
import { familyMessageOwnersSchema, sessionFamilySchema, taintedSessionSchema } from "./taintGuard.ts";
import { connectionAccountSchema } from "./connections.ts";
import type {
  AgentHumanPolicy,
  CanvasAgentControlSettings,
  CanvasControlLimits,
  CanvasControlPolicy,
  CanvasControlScope,
  CanvasWatchRecord,
  CanvasSnapshot,
  DirectorBatch,
  DirectorElementStatus,
  FlowContent,
  FlowEdge,
  FlowNode,
  GraphDiagnostic,
  FlowspaceDocument,
  FlowspaceRun,
  MessageLink,
  RoleDefinition,
  TeamBlueprint,
  VariableRecord,
  WorkflowTemplate,
} from "../types.ts";

export { sanitizeDocumentForWire };

/** Legacy pack state keys are JSON arrays. A separate key space lets any old JSON object remain a guest value. */
export function packStateAccess(table: import("./packs/capabilityBridge.ts").CapabilityDependencies["state"], tainted: () => boolean, markTainted: () => void): typeof table {
  return {
    get(key) {
      const stored = table.get("v2:" + key);
      if (stored === undefined) return table.get(key);
      const row = packStateValue.parse(stored);
      if (row.taint) markTainted();
      return row.value;
    },
    put(key, value) { return table.put("v2:" + key, { value, ...(tainted() ? { taint: "untrusted" } : {}) }); },
    async delete(key) {
      await table.delete(key);
      return table.delete("v2:" + key);
    },
  };
}
const packStateValue = z.strictObject({ value: z.json(), taint: z.literal("untrusted").optional() });

export const variableRecordSchema: z.ZodType<VariableRecord> = z.object({
  taint: z.literal("untrusted").optional(),
  id: z.string(),
  key: z.string(),
  name: z.string(),
  scope: z.enum(VARIABLE_SCOPES),
  type: z.enum(VARIABLE_TYPES),
  runId: z.string().optional(),
  lane: z.string().optional(),
  version: z.number().int().nonnegative(),
  value: z.json(),
  history: z.array(
    z.object({
      taint: z.literal("untrusted").optional(), fromTaint: z.literal("untrusted").optional(), toTaint: z.literal("untrusted").optional(),
      id: z.string(),
      writer: z.string(),
      at: z.number(),
      version: z.number().int().positive(),
      from: z.json(),
      to: z.json(),
      runId: z.string().optional(),
      stepId: z.string().optional(),
    }),
  ),
});

const assetId = z.string().trim().min(1);
export const teamModelSchema = z.object({
  provider: assetId,
  model: assetId,
  reasoningEffort: assetId.optional(),
});

export const saveRoleSchema = z.object({
  id: assetId,
  title: assetId,
  description: z.string(),
  persona: z.string(),
  model: teamModelSchema,
  revision: z.number().int().nonnegative(),
});

export const saveTeamSchema = z.object({
  id: assetId,
  title: assetId,
  lead: z.object({ persona: z.string(), model: teamModelSchema }),
  slots: z.array(z.object({
    slotId: z.string().regex(/^(?!lead$)[a-z][a-z0-9-]{0,31}$/, "Invalid native subagent slot name"),
    roleId: assetId,
    label: assetId,
    model: teamModelSchema.optional(),
    maxInstances: z.number().int().positive().optional(),
    nodeId: assetId.optional(),
  })).min(1).max(MAX_TEAM_SLOTS),
  norms: z.string(),
  revision: z.number().int().nonnegative(),
}).refine((team) => new Set(team.slots.map((slot) => slot.slotId)).size === team.slots.length, {
  path: ["slots"],
  message: "Slot names must be unique",
});

const revisionFields = {
  revision: z.number().int().positive(),
  archived: z.boolean().optional(),
};
export const roleDefinitionSchema: z.ZodType<RoleDefinition> = saveRoleSchema.extend(revisionFields);
export const teamBlueprintSchema: z.ZodType<TeamBlueprint> = saveTeamSchema.safeExtend(revisionFields);
export const archiveTeamAssetSchema = z.object({
  id: assetId,
  revision: revisionFields.revision,
});
export const teamReferenceSchema = z.object({
  teamId: assetId,
  revision: revisionFields.revision.optional(),
});
export const teamDependenciesSchema = z.object({
  teams: z.array(teamBlueprintSchema),
  roles: z.array(roleDefinitionSchema),
}).refine(({ teams, roles }) =>
  new Set(teams.map((team) => team.id)).size === teams.length &&
  new Set(roles.map((role) => role.id)).size === roles.length,
  "Team dependency IDs must be unique",
);
export const teamModelReplacementSchema = z.array(z.object({ from: teamModelSchema, to: teamModelSchema }));
const teamSessionSchema = z.object({
  leadSessionId: assetId,
  nodeId: assetId,
  roster: z.object({
    team: teamBlueprintSchema,
    roles: z.array(roleDefinitionSchema),
  }),
  delegations: z.array(z.object({
    sessionId: assetId,
    slotId: assetId,
    roleId: assetId,
    model: teamModelSchema,
    roleRevision: revisionFields.revision,
    /** The canvas role node the member was delegated through. */
    nodeId: assetId.optional(),
  })),
  /** Subagents the session already had when it became a team; they stay plain subagents. */
  priorChildren: z.array(assetId).optional(),
  /** The node lost its roles: the session is a plain agent again, its member record kept. */
  released: z.boolean().optional(),
});
export type TeamSessionRecord = z.infer<typeof teamSessionSchema>;

const groupPort = z.object({
  id: z.string(),
  portId: z.string().optional(),
  kind: z.enum(["reference", "continuation", "event"]),
  direction: z.enum(["in", "out"]),
  name: z.string(),
  nodes: z.array(z.string()),
  hidden: z.boolean(),
});

const budget = z.object({
  tokens: z.number().int().positive().optional(), seconds: z.number().positive().optional(), rounds: z.number().int().positive().optional(),
});

const boardChecklistItem = z.object({
  id: z.string(),
  text: z.string().max(BOARD_LIMITS.checklistText),
  done: z.boolean(),
});

const boardCard = z.object({
  taint: z.literal("untrusted").optional(),
  id: z.string(),
  text: z.string(),
  description: z.string().max(BOARD_LIMITS.description).optional(),
  done: z.boolean().optional(),
  priority: z.enum(BOARD_PRIORITIES).optional(),
  tags: z.array(z.string().min(1).max(BOARD_LIMITS.tag)).max(BOARD_LIMITS.tags).optional(),
  dueDate: z.iso.date().optional(),
  checklist: z.array(boardChecklistItem).max(BOARD_LIMITS.checklist).optional(),
  comments: z.array(z.object({ id: z.string(), by: z.string(), text: z.string(), createdAt: z.number() })).optional(),
  author: z.string().optional(),
  previousColumnId: z.string().optional(),
  createdAt: z.number().int().nonnegative().optional(),
  updatedAt: z.number().int().nonnegative().optional(),
});

const boardColumn = z.object({
  id: z.string(),
  name: z.string(),
  cards: z.array(boardCard),
  role: z.enum(BOARD_ROLES).optional(),
  color: z.enum(BOARD_COLORS).optional(),
  wipLimit: z.number().int().positive().max(BOARD_LIMITS.wip).optional(),
  collapsed: z.boolean().optional(),
});

const boardSettings = z.object({
  view: z.enum(["board", "list"]).optional(),
  autoMoveDone: z.boolean().optional(),
  showCompleted: z.boolean().optional(),
  refScope: z.enum(BOARD_REF_SCOPES).optional(),
});

const windowState = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  w: z.number().positive(),
  h: z.number().positive(),
  snap: z.enum(["left", "right", "max"]).nullable().optional(),
  z: z.number().optional(),
});

const fanoutPairIds = z.object({ fanId: assetId, mergeId: assetId });
const generationRevision = z.number().int().nonnegative().optional();
const canvasScope: z.ZodType<CanvasControlScope> = z.object({
  kind: z.enum(["canvas", "groups", "nodes"]),
  ids: z.array(assetId).optional(),
  canvasId: assetId.optional(),
});
const canvasLimits: z.ZodType<CanvasControlLimits> = z.object({
  maxSpawnDepth: z.number().int().nonnegative().optional(),
  maxStartsPerStep: z.number().int().positive().optional(),
  maxStartsPerTurn: z.number().int().positive().optional(),
  maxTreeRuns: z.number().int().positive().optional(),
  maxAutoRetries: z.number().int().nonnegative().optional(),
  maxLoopExtensions: z.number().int().nonnegative().optional(),
  maxWakeupsPerStep: z.number().int().positive().optional(),
  maxWatchRegistrationsPerStep: z.number().int().positive().optional(),
  maxWatchDurationSec: z.number().positive().optional(),
});
const canvasPolicy: z.ZodType<CanvasControlPolicy> = z.object({
  scope: canvasScope.optional(),
  humanHandling: z.enum(["allow", "confirm", "human-only"] satisfies [AgentHumanPolicy, ...AgentHumanPolicy[]]).optional(),
  releaseHandling: z.enum(["allow", "confirm", "human-only"] satisfies [AgentHumanPolicy, ...AgentHumanPolicy[]]).optional(),
  allowedActions: z.array(z.enum([
    "inspect", "read_doc", "validate", "present", "edit_add", "edit_full",
    "start", "control", "watch", "answer", "release", "board",
  ])).optional(),
  limits: canvasLimits.optional(),
});
const agentControlSettings: z.ZodType<CanvasAgentControlSettings> = z.object({
  defaultHumanPolicy: z.enum(["allow", "confirm", "human-only"] satisfies [AgentHumanPolicy, ...AgentHumanPolicy[]]).optional(),
  defaultReleasePolicy: z.enum(["allow", "confirm", "human-only"] satisfies [AgentHumanPolicy, ...AgentHumanPolicy[]]).optional(),
  proposalDelaySec: z.number().nonnegative().optional(),
  autoWakeWatchesOnRestart: z.boolean().optional(),
  limits: canvasLimits.optional(),
});
const customDataType = z.templateLiteral([z.string(), "/", z.string()]).refine(
  value => /^(?!flowspace\/)[a-z0-9][a-z0-9._-]{1,62}\/[a-z0-9][a-z0-9._-]{0,62}$/.test(value),
  "无效的自定义数据类型",
);
const valueDataType = z.union([z.enum(["text", "list", "record", "signal", "file"]), customDataType]);
export const resolvedPortSchema = z.object({
  id: z.string().min(1),
  role: z.enum(["continuation", "reference", "event"]),
  direction: z.enum(["in", "out"]),
  dataType: z.union([valueDataType, z.literal("any")]),
  purpose: z.enum(["tool", "check"]).optional(),
  typeGroup: z.templateLiteral(["$", z.string().min(1)]).optional(),
  allowedTypes: z.array(valueDataType).optional(),
  labelKey: z.string().optional(),
  label: z.union([z.string(), z.object({ zh: z.string(), en: z.string() }).catchall(z.string())]).optional(),
  fixed: z.literal("error").optional(),
});
export const nodeTriggerPolicySchema = z.object({
  enabled: z.boolean(),
  intervalSec: z.number().int().min(5).max(86400).optional(),
  cooldownSec: z.number().nonnegative().optional(),
  dailyLimit: z.number().int().positive().optional(),
  busy: z.enum(["queue", "skip", "interrupt"]).optional(),
});
const node = z.object({
  canvasRole: z.enum(["director", "operator"]).optional(),
  trustTier: z.enum(["observe", "collaborate", "autonomous"]).optional(),
  canvasPolicy: canvasPolicy.optional(),
  agentAuthored: z.boolean().optional(),
  agentAuthoredApproved: z.string().optional(),
  taint: z.literal("untrusted").optional(),
  authoredByDirectorNodeId: z.string().optional(),
  directorRevision: z.number().int().nonnegative().optional(),
  breakpoint: z.boolean().optional(),
  budget: budget.optional(),
  laneBindings: z.object({ provider: z.string().optional(), model: z.string().optional(),
    persona: z.string().optional(), cwd: z.string().optional() }).optional(),
  lanePersona: z.string().optional(),
  canvasToolsOnly: z.boolean().optional(),
  id: z.string(),
  kind: z.enum([
    "agent",
    "note",
    "file",
    "display",
    "group",
    "board",
    "detail",
    "git",
    "changes",
    "terminal",
    "role",
    "flow",
  ]),
  flowType: z.string().regex(/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/).optional(),
  config: z.record(z.string(), z.json()).optional(),
  configVersion: z.number().int().nonnegative().optional(),
  configUiPatch: z.record(z.string(), fieldUi).optional(),
  resolvedUi: z.record(z.string(), fieldUi).optional(),
  resolvedPorts: z.array(resolvedPortSchema).optional(),
  trigger: nodeTriggerPolicySchema.optional(),
  identityMode: z.enum(["append", "persona", "exclusive"]).optional(),
  maxCheckRounds: z.number().int().min(1).max(5).optional(),
  title: z.string(),
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().positive(),
  height: z.number().positive(),
  expanded: z.boolean(),
  parentId: z.string().optional(),
  fanout: fanoutPairIds.optional(),
  masterOf: assetId.optional(),
  generatedBy: assetId.optional(),
  itemKey: assetId.optional(),
  itemTitle: z.string().optional(),
  masterNodeId: assetId.optional(),
  laneIndex: z.number().int().nonnegative().optional(),
  overridden: z.boolean().optional(),
  removed: z.boolean().optional(),
  generatedRevision: generationRevision,
  sessionId: z.string().optional(),
  workspaceId: z.string().optional(),
  cwd: z.string().optional(),
  branch: z.string().optional(),
  worktreePath: z.string().optional(),
  agentPreset: z.string().optional(),
  teamRef: teamReferenceSchema.optional(),
  teamConfig: z.object({
    persona: z.string(),
    norms: z.string(),
    model: teamModelSchema.optional(),
  }).optional(),
  teamLayout: z.enum(["row", "orbit", "tree"]).optional(),
  roleRef: assetId.optional(),
  teamModel: teamModelSchema.optional(),
  maxInstances: z.number().int().positive().max(MAX_ROLE_MEMBERS).optional(),
  staffOf: z.string().optional(),
  slotId: z.string().regex(SLOT_ID, "Invalid native subagent slot name").optional(),
  planMode: z.boolean().optional(),
  customTitle: z.boolean().optional(),
  subAgentsExpanded: z.boolean().optional(),
  instruction: z.string(),
  draft: z.string(),
  sessionOrigin: z.object({ fork: z.string().min(1) }).optional(),
  nativeTrigger: z.enum(["inherit", "enabled", "disabled"]),
  runMode: z.enum(["auto", "confirm", "bypass", "off"]),
  text: z.string(),
  sourceNodeId: z.string().optional(),
  sourceSeq: z.number().optional(),
  sourceTurn: z.number().int().nonnegative().optional(),
  sourceAt: z.number().finite().optional(),
  fixed: z.boolean(),
  collapsed: z.boolean(),
  lastSubmittedTask: z.string().optional(),
  tab: z.enum(["task", "conversation", "execution", "crew"]).optional(),
  pinned: z.boolean().optional(),
  roleLabel: z.string().optional(),
  rerun: z.enum(["change", "update", "always"]).optional(),
  logic: z.enum(["all", "any"]).optional(),
  color: z.enum(["violet", "teal", "blue", "amber"]).optional(),
  ports: z.array(groupPort).optional(),
  templateId: z.string().optional(),
  templateRevision: z.number().int().positive().optional(),
  templateSlotId: z.string().optional(),
  titleKey: z.string().optional(),
  window: windowState.nullable().optional(),
  columns: z.array(boardColumn).optional(),
  boardSettings: boardSettings.optional(),
  items: z.array(z.string()).optional(),
  selectedItems: z.array(z.string()).optional(),
  nudge: z
    .object({
      by: z.string(),
      origX: z.number().finite().optional(),
      origY: z.number().finite().optional(),
      origW: z.number().positive().optional(),
      origH: z.number().positive().optional(),
    })
    .optional(),
  gitTab: z.enum(["changes", "history", "branches"]).optional(),
  gitCommitOid: z.string().optional(),
  changesSessionId: z.string().optional(),
  changesSeq: z.number().optional(),
  changesTurn: z.number().optional(),
  terminalSessionId: z.string().optional(),
  terminalId: z.string().optional(),
});

const waypoint = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
});

const spill = z.object({
  locator: z.string().min(1), preview: z.string(), bytes: z.number().int().nonnegative(),
});
const contentItem = z.object({
  taint: z.literal("untrusted").optional(),
  key: z.string().min(1), value: z.json().optional(), spill: spill.optional(),
}).refine(item => (item.value !== undefined) !== !!item.spill, "条目必须包含一个值或 spill 引用");

export const flowContentSchema: z.ZodType<FlowContent> = z.object({
  taint: z.literal("untrusted").optional(),
  dataType: valueDataType,
  value: z.json().optional(),
  items: z.array(contentItem).optional(),
  originalCount: z.number().int().nonnegative().optional(),
  spill: spill.optional(),
}).superRefine((content, ctx) => {
  if (content.dataType === "list") {
    if (!content.items || content.spill || content.value !== undefined)
      ctx.addIssue({ code: "custom", message: "列表内容必须使用有序条目" });
    else if (new Set(content.items.map(item => item.key)).size !== content.items.length)
      ctx.addIssue({ code: "custom", path: ["items"], message: "列表条目标识重复" });
    else if (content.originalCount !== undefined && content.originalCount < content.items.length)
      ctx.addIssue({ code: "custom", path: ["originalCount"], message: "原始项数小于已保留项数" });
    return;
  }
  if (content.items || (content.spill && content.value !== undefined)) {
    ctx.addIssue({ code: "custom", message: "内容值与条目、spill 引用不能混用" });
  } else if (!content.spill && (
    (content.dataType === "text" && typeof content.value !== "string") ||
    (content.dataType === "record" && (!content.value || typeof content.value !== "object" || Array.isArray(content.value))) ||
    ((content.dataType === "file" || content.dataType.includes("/")) && content.value === undefined)
  )) {
    ctx.addIssue({ code: "custom", path: ["value"], message: "内容与端口类型不符" });
  }
});

const snapshotMetaSchema = z.strictObject({
  at: z.number().finite(),
  turn: z.number().int().nonnegative().optional(),
  excerpt: z.boolean().optional(),
});

const edgeBaseShape = {
  id: z.string(),
  source: z.string(),
  target: z.string(),
  generatedBy: assetId.optional(),
  itemKey: assetId.optional(),
  masterEdgeId: assetId.optional(),
  generatedRevision: generationRevision,
  sourcePort: z.string().optional(),
  targetPort: z.string().optional(),
  waypoints: z.array(waypoint).optional(),
  authoredByDirectorNodeId: z.string().optional(),
  directorRevision: z.number().int().nonnegative().optional(),
};

const edgeEventConfigSchema = z.object({
  mode: z.enum(["end", "change", "continuous"]).optional(),
  kinds: z.array(z.enum(["running", "waiting", "done", "error", "budget", "output", "tool", "usage", "container"])),
  reasons: z.array(z.string()).optional(),
  cooldownMs: z.number().int().nonnegative().optional(),
  maxTimes: z.number().int().positive().optional(),
  full: z.boolean().optional(),
});

const continuationEdgeSchema = z.strictObject({
  ...edgeBaseShape,
  kind: z.literal("continuation"),
  mode: z.enum(["conclusion", "session"]),
  trigger: z.enum(["auto", "confirm"]),
  emitMode: z.enum(["stream", "end"]).optional(),
  delivery: z.object({ mode: z.enum(DELIVERY_MODES), columnId: z.string().optional() }).optional(),
  logic: z.object({
    negate: z.boolean().optional(),
    fromRound: z.number().int().nonnegative().optional(),
    maxTimes: z.number().int().nonnegative().optional(),
    delayMs: z.number().int().nonnegative().optional(),
  }).optional(),
  agentReleasePolicy: z.object({
    mode: z.enum(["allow", "confirm", "human-only"]),
    allowedNodeIds: z.array(z.string()).optional(),
  }).optional(),
});

const referenceEdgeSchema = z.strictObject({
  ...edgeBaseShape,
  kind: z.literal("reference"),
  placedCapsules: z.array(z.string()).optional(),
  always: z.boolean(),
  slot: z.enum(agentReferenceSlots).optional(),
  slotOrder: z.number().finite().optional(),
  slotLabel: z.string().optional(),
  slotPin: z.enum(["live", "turn"]).optional(),
  permission: z.enum(["read", "advance", "edit"]).optional(),
  ask: z.boolean().optional(),
  readOnlyOverride: z.boolean().optional(),
  loadoutSentVersions: z.record(z.string(), z.string()).optional(),
  sentVersion: z.string().optional(),
  currentVersion: z.string().optional(),
  sourceItemKey: z.string().optional(),
  snapshotTitle: z.string().optional(),
  snapshotText: z.string().optional(),
  snapshotContent: flowContentSchema.optional(),
  snapshotMeta: snapshotMetaSchema.optional(),
});

const eventEdgeSchema = z.strictObject({
  ...edgeBaseShape,
  kind: z.literal("event"),
  event: edgeEventConfigSchema,
});

const edge: z.ZodType<FlowEdge> = z.discriminatedUnion("kind", [
  continuationEdgeSchema,
  referenceEdgeSchema,
  eventEdgeSchema,
]);

const legacyNode = node.extend({
  instruction: z.string().optional(),
  draft: z.string().optional(),
  runMode: z.enum(["auto", "confirm", "bypass", "off"]).optional(),
  task: z.string().optional(),
  continuationPrompt: z.string().optional(),
  continuationCollapsed: z.boolean().optional(),
  participation: z.enum(["global", "manual", "paused", "bypassed"]).optional(),
}).passthrough();

const legacyEdge = z.object({
  ...edgeBaseShape,
  kind: z.enum(["reference", "continuation", "event"]),
  loadoutSentVersions: z.record(z.string(), z.string()).optional(),
  readOnlyOverride: z.boolean().optional(),
  slot: z.enum(agentReferenceSlots).optional(),
  slotOrder: z.number().finite().optional(),
  slotLabel: z.string().optional(),
  slotPin: z.enum(["live", "turn"]).optional(),
  emitMode: z.enum(["stream", "end"]).optional(),
  permission: z.enum(["read", "advance", "edit"]).optional(),
  ask: z.boolean().optional(),
  delivery: z.object({ mode: z.enum(DELIVERY_MODES), columnId: z.string().optional() }).optional(),
  logic: z.object({
    negate: z.boolean().optional(),
    fromRound: z.number().int().nonnegative().optional(),
    maxTimes: z.number().int().nonnegative().optional(),
    delayMs: z.number().int().nonnegative().optional(),
  }).optional(),
  event: edgeEventConfigSchema.optional(),
  mode: z.enum(["conclusion", "session", "fork"]).optional(),
  trigger: z.enum(["off", "auto", "confirm"]).optional(),
  maxRounds: z.number().int().positive().optional(),
  always: z.boolean().optional(),
  sentVersion: z.string().optional(),
  currentVersion: z.string().optional(),
  sourceItemKey: z.string().optional(),
  snapshotTitle: z.string().optional(),
  snapshotText: z.string().optional(),
  snapshotContent: flowContentSchema.optional(),
  snapshotMeta: snapshotMetaSchema.optional(),
  originMode: z.enum(["conclusion", "session", "fork"]).optional(),
  agentReleasePolicy: z.object({
    mode: z.enum(["allow", "confirm", "human-only"]),
    allowedNodeIds: z.array(z.string()).optional(),
  }).optional(),
}).passthrough();

const loopLimitsSchema = z.record(z.string(), z.number().int().positive()).optional();
export const compositeGraphSchema = z.object({ nodes: z.array(legacyNode), edges: z.array(legacyEdge), loopLimits: loopLimitsSchema,
  messageLinks: z.array(z.unknown()).max(0, "组合节点暂不支持消息线 / Composite nodes do not support message links yet").optional(),
}).transform(raw => {
  const graph = raw as unknown as import("../core/composites.ts").CompositeGraph;
  migrateGraph(graph);
  return graph;
});

const messageEndpoint = z.object({ nodeId: z.string().min(1), portId: z.literal("message") });
const messageDelivery = z.object({ whenBusy: z.enum(["next-step", "next-turn", "hold"]).default("next-step"), whenIdle: z.enum(["hold", "wake"]).default("hold") });
export const messageLinkSchema: z.ZodType<MessageLink> = z.object({
  id: z.string().min(1), a: messageEndpoint, b: messageEndpoint,
  direction: z.enum(["both", "a-to-b", "b-to-a"]).default("both"), enabled: z.boolean().default(false),
  delivery: z.object({ a: messageDelivery.default({ whenBusy: "next-step", whenIdle: "hold" }), b: messageDelivery.default({ whenBusy: "next-step", whenIdle: "hold" }) })
    .default({ a: { whenBusy: "next-step", whenIdle: "hold" }, b: { whenBusy: "next-step", whenIdle: "hold" } }),
  limits: z.object({ maxHops: z.number().int().positive().default(8), perMinute: z.number().int().positive().default(20) }).default({ maxHops: 8, perMinute: 20 }),
  title: z.string().optional(), waypoints: z.array(z.object({ x: z.number().finite(), y: z.number().finite() })).optional(),
  authoredByDirectorNodeId: z.string().optional(), directorRevision: z.number().int().nonnegative().optional(),
});

export const portableGraphSchema = z.strictObject({ nodes: z.array(node.strict()), edges: z.array(edge), loopLimits: loopLimitsSchema });

export const workflowTemplateSchema: z.ZodType<WorkflowTemplate> = z.object({
  id: z.string(),
  fanout: fanoutPairIds.optional(),
  title: z.string(),
  description: z.string(),
  revision: z.number().int().positive(),
  builtin: z.boolean().optional(),
  color: z.enum(["violet", "teal", "blue", "amber"]).optional(),
  w: z.number().positive(),
  h: z.number().positive(),
  nodes: z.array(node),
  edges: z.array(edge),
  loopLimits: loopLimitsSchema,
  messageLinks: z.array(messageLinkSchema).optional(),
  ports: z.array(groupPort),
});

export const legacyWorkflowTemplateSchema = z.object({
  id: z.string(),
  fanout: fanoutPairIds.optional(),
  title: z.string(),
  description: z.string(),
  revision: z.number().int().positive(),
  builtin: z.boolean().optional(),
  color: z.enum(["violet", "teal", "blue", "amber"]).optional(),
  w: z.number().positive(),
  h: z.number().positive(),
  nodes: z.array(legacyNode),
  edges: z.array(legacyEdge),
  loopLimits: loopLimitsSchema,
  messageLinks: z.array(messageLinkSchema).optional(),
  ports: z.array(groupPort),
}).transform((raw) => {
  const tpl = structuredClone(raw) as unknown as WorkflowTemplate;
  migrateGraph(tpl);
  return tpl;
});

export const canvasSnapshotSchema: z.ZodType<CanvasSnapshot> = z.object({
  id: z.string(),
  title: z.string(),
  createdAt: z.number(),
  nodes: z.array(node),
  edges: z.array(edge),
  loopLimits: loopLimitsSchema,
  messageLinks: z.array(messageLinkSchema).optional(),
  viewport: z.object({
    x: z.number(),
    y: z.number(),
    zoom: z.number().positive(),
  }),
  summary: z
    .object({
      drafts: z.number(),
      stopping: z.number(),
      awaiting: z.number(),
      queued: z.number(),
      recentOutputs: z.array(
        z.object({
          title: z.string(),
          snippet: z.string(),
        }),
      ),
    })
    .optional(),
});

const legacyCanvasSnapshotSchema = z.object({
  id: z.string(),
  title: z.string(),
  createdAt: z.number(),
  nodes: z.array(legacyNode),
  edges: z.array(legacyEdge),
  loopLimits: loopLimitsSchema,
  messageLinks: z.array(messageLinkSchema).optional(),
  viewport: z.object({
    x: z.number(),
    y: z.number(),
    zoom: z.number().positive(),
  }),
  summary: z
    .object({
      drafts: z.number(),
      stopping: z.number(),
      awaiting: z.number(),
      queued: z.number(),
      recentOutputs: z.array(
        z.object({
          title: z.string(),
          snippet: z.string(),
        }),
      ),
    })
    .optional(),
}).transform((raw) => {
  const snap = structuredClone(raw) as unknown as CanvasSnapshot;
  migrateGraph(snap);
  return snap;
});

const documentSettingsSchema = z.object({
  nativeChatTriggers: z.boolean(),
  reducedMotion: z.boolean(),
  automaticTriggers: z.boolean().optional(),
  strictWebToolTaint: z.boolean().optional(),
  messagesPaused: z.boolean().optional(),
  budget: budget.optional(),
  triggerGuards: z.object({
    cooldownSec: z.number().nonnegative().optional(), dailyLimit: z.number().int().positive().optional(),
    busy: z.enum(["skip", "queue", "interrupt"]).optional(),
  }).optional(),
  listLimit: z.number().int().positive().optional(),
  agentControl: agentControlSettings.optional(),
});

const documentPrefsSchema = z
  .object({
    theme: z.enum(["dark", "light", "auto"]).optional(),
    wheel: z.enum(["zoom", "pan"]).optional(),
    wireRouting: z.enum(["avoid", "overlap"]).optional(),
    snap: z.boolean().optional(),
    filter: z.enum(["auto", "running", "3d", "7d", "all"]).optional(),
    hiddenWorkspaces: z.array(z.string()).optional(),
    showBranches: z.boolean().optional(),
    showWorktrees: z.boolean().optional(),
  })
  .optional();

export const documentSchema: z.ZodType<FlowspaceDocument> = z.object({
  containerRevision: z.number().int().nonnegative().optional(),
  version: z.literal(1),
  docRevision: z.number().int().nonnegative().optional(),
  directorRevision: z.number().int().nonnegative().optional(),
  generationRevision,
  id: z.literal("main"),
  title: z.string(),
  nodes: z.array(node),
  edges: z.array(edge),
  loopLimits: loopLimitsSchema,
  messageLinks: z.array(messageLinkSchema).optional(),
  viewport: z.object({
    x: z.number(),
    y: z.number(),
    zoom: z.number().positive(),
  }),
  settings: documentSettingsSchema,
  prefs: documentPrefsSchema,
  templates: z.array(workflowTemplateSchema).optional(),
  snapshots: z.array(canvasSnapshotSchema).optional(),
});

export const legacyDocumentSchema = z.object({
  containerRevision: z.number().int().nonnegative().optional(),
  version: z.literal(1),
  docRevision: z.number().int().nonnegative().optional(),
  directorRevision: z.number().int().nonnegative().optional(),
  generationRevision,
  id: z.literal("main"),
  title: z.string(),
  nodes: z.array(legacyNode),
  edges: z.array(legacyEdge),
  loopLimits: loopLimitsSchema,
  messageLinks: z.array(messageLinkSchema).optional(),
  viewport: z.object({
    x: z.number(),
    y: z.number(),
    zoom: z.number().positive(),
  }),
  settings: documentSettingsSchema,
  prefs: documentPrefsSchema,
  templates: z.array(legacyWorkflowTemplateSchema).optional(),
  snapshots: z.array(legacyCanvasSnapshotSchema).optional(),
}).transform((raw) => {
  const doc = structuredClone(raw) as unknown as FlowspaceDocument;
  migrateDocument(doc);
  return doc;
});

const directorElementStatus = z.enum(["applied", "reverted", "superseded", "user_modified"] satisfies [DirectorElementStatus, ...DirectorElementStatus[]]);
const directorBatchSummary = z.object({
  id: z.string(),
  at: z.number(),
  actorNodeId: z.string(),
  actorSessionId: z.string(),
  runId: z.string().optional(),
  stepId: z.string().optional(),
  kind: z.enum(["apply", "revert"]),
  revertOf: z.string().optional(),
  turnKey: z.string(),
  baseDocRevision: z.number().int().nonnegative(),
  resultDirectorRevision: z.number().int().nonnegative(),
  summary: z.string(),
  reason: z.string().optional(),
  opsCount: z.number().int().nonnegative(),
  createdNodeIds: z.array(z.string()),
  updatedNodeIds: z.array(z.string()),
  deletedNodeIds: z.array(z.string()),
  createdEdgeIds: z.array(z.string()),
  updatedEdgeIds: z.array(z.string()),
  deletedEdgeIds: z.array(z.string()),
  createdMessageLinkIds: z.array(z.string()).optional(),
  updatedMessageLinkIds: z.array(z.string()).optional(),
  deletedMessageLinkIds: z.array(z.string()).optional(),
  elementStatuses: z.record(z.string(), directorElementStatus),
  revertedAt: z.number().optional(),
  revertedBy: z.string().optional(),
});
const directorBatchSchema = directorBatchSummary.extend({
  beforeNodes: z.array(legacyNode),
  beforeEdges: z.array(legacyEdge),
  afterNodes: z.array(legacyNode),
  afterEdges: z.array(legacyEdge),
  beforeMessageLinks: z.array(messageLinkSchema).optional(),
  afterMessageLinks: z.array(messageLinkSchema).optional(),
}).transform((raw) => {
  const batch = structuredClone(raw) as unknown as DirectorBatch;
  migrateGraph({ nodes: batch.beforeNodes, edges: batch.beforeEdges });
  migrateGraph({ nodes: batch.afterNodes, edges: batch.afterEdges });
  return batch;
});
const controlAuditSchema = z.object({
  id: z.string(),
  at: z.number(),
  actorNodeId: z.string(),
  actorSessionId: z.string(),
  actorRole: z.enum(["director", "operator"]),
  runId: z.string().optional(),
  stepId: z.string().optional(),
  turn: z.number().int().nonnegative().optional(),
  tool: z.string(),
  targetIds: z.array(z.string()),
  summary: z.string(),
  approved: z.boolean().optional(),
  ok: z.boolean(),
  error: z.string().optional(),
});
const watchRecordSchema: z.ZodType<CanvasWatchRecord> = z.object({
  id: z.string(),
  watcherRunId: z.string(),
  watcherStepId: z.string(),
  watcherNodeId: z.string(),
  watcherSessionId: z.string(),
  targetRunIds: z.array(z.string()),
  mode: z.enum(["any", "all"]),
  terminalEvents: z.array(z.string()),
  edgeEvents: z.array(z.enum(["human_waiting", "security_waiting", "paused"])),
  cursors: z.record(z.string(), z.object({
    stateSeq: z.number().int().nonnegative(),
    seenPendingKeys: z.array(z.string()),
  })),
  state: z.enum(["active", "ready_to_wake", "triggered", "timeout", "cancelled", "expired"]),
  createdAt: z.number(),
  deadlineAt: z.number(),
  triggeredAt: z.number().optional(),
  triggerPayload: z.string().optional(),
  deliveryAttempt: z.number().int().nonnegative(),
  wakeupRequestId: z.string().optional(),
  idempotencyScopeKey: z.string().optional(),
});

const containerEntrySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("board"), columnId: z.string(), beforeId: z.string().optional(), card: boardCard, taint: z.literal("untrusted").optional() }),
  z.object({ kind: z.literal("note"), text: z.string(), taint: z.literal("untrusted").optional() }),
  z.object({ kind: z.literal("file"), text: z.string(), path: z.string(), cwd: z.string(), taint: z.literal("untrusted").optional() }),
]).nullable();

export const flowspaceDomain = defineDomain({
  name: "flowspace",
  version: 1,
  tables: {
    connection_accounts: domainTable(connectionAccountSchema),
    canvas_session_family: domainTable(sessionFamilySchema),
    tainted_sessions: domainTable(taintedSessionSchema),
    family_message_owners: domainTable(familyMessageOwnersSchema),
    trusted_packs: domainTable(trustedPackSchema),
    pack_states: domainTable(z.json()),
    script_grants: domainTable(z.string()),
    composite_versions: domainTable(z.string()),
    documents: domainTable(legacyDocumentSchema),
    runs: domainTable(
      z.custom<FlowspaceRun>(
        (v) => typeof v === "object" && v !== null && "id" in v && "steps" in v,
      ).transform((run) => {
        // Older runs only timestamped the snapshot captured when producing a token.
        for (const token of run.tokens) token.createdAt ??= token.source.capturedAt;
        migrateRun(run);
        return run;
      }),
    ),
    templates: domainTable(legacyWorkflowTemplateSchema),
    snapshots: domainTable(legacyCanvasSnapshotSchema),
    roles: domainTable(roleDefinitionSchema),
    teams: domainTable(teamBlueprintSchema),
    team_sessions: domainTable(teamSessionSchema),
    variables: domainTable(variableRecordSchema),
    play_counters: domainTable(z.object({ next: z.number().int().nonnegative(), lastStep: z.string(), index: z.number().int().nonnegative() })),
    arena_results: domainTable(z.object({ id: z.string(), runId: z.string(), tag: z.string(), model: teamModelSchema, won: z.boolean() })),
    triggers: domainTable(z.object({
      id: z.string(), nextAt: z.number().optional(), lastAt: z.number().optional(), hits: z.number(),
      missed: z.number(), day: z.string().optional(), configKey: z.string().optional(),
      queued: z.array(z.custom<import("../types.ts").ContextSnapshot>()).optional(),
      observed: z.record(z.string(), z.string()).optional(),
    })),
    content_spills: domainTable(spill.extend({
      encoding: z.enum(["text", "json"]), retrievalHint: z.string(),
    })),
    container_changes: domainTable(z.object({
      id: z.string(), nodeId: z.string(), itemId: z.string().optional(), edgeId: z.string().optional(),
      sessionId: z.string().optional(), runId: z.string().optional(), stepId: z.string().optional(),
      by: z.string(), at: z.number(), revision: z.number().int().positive(),
      before: containerEntrySchema,
      after: containerEntrySchema,
      beforeVersion: z.string(), afterVersion: z.string(),
      pending: z.boolean().optional(), revertedBy: z.string().optional(),
    })),
    director_batches: domainTable(directorBatchSchema),
    control_audit: domainTable(controlAuditSchema),
    watches: domainTable(watchRecordSchema),
  },
});

export type GraphShape = Pick<FlowspaceDocument, "nodes" | "edges" | "loopLimits" | "messageLinks">;
export interface GraphCheckOptions {
  mode?: "load" | "edit";
  previous?: GraphShape;
}

const isCustomNode = isCustomFlowNode;
const isLegacyToolEdge = (edge: FlowEdge, source: FlowNode | undefined, target: FlowNode | undefined) =>
  edge.kind === "reference" && isOperation(source?.flowType) && target?.kind !== "agent" && !isLoadoutNode(target);

/** Custom-package problems are derived diagnostics; structural errors still reject the document. */
export function checkGraph(graph: GraphShape, options: GraphCheckOptions = {}): GraphDiagnostic[] {
  if (options.mode === "edit" && graph.edges.some(edge => edge.kind === "continuation" && edge.trigger !== "auto" && edge.trigger !== "confirm"))
    throw new Error("接续线仅支持自动或等待确认；静态材料请使用引用线");
  migrateGraph(graph, { legacyContinuations: options.mode !== "edit", legacySlotGrants: options.mode !== "edit" });
  validateLoadouts(graph);
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  if (nodes.size !== graph.nodes.length) throw new Error("节点身份重复");
  if (new Set(graph.edges.map(edge => edge.id)).size !== graph.edges.length) throw new Error("连线身份重复");
  const previousNodes = new Map(options.previous?.nodes.map(node => [node.id, node]));
  const previousEdges = new Map(options.previous?.edges.map(edge => [edge.id, edge]));
  const changedNodes = new Set(graph.nodes.filter(node => !deepEqual(node, previousNodes.get(node.id))).map(node => node.id));
  const changedEdges = new Set(graph.edges.filter(edge => !deepEqual(edge, previousEdges.get(edge.id))).map(edge => edge.id));
  const diagnostics: GraphDiagnostic[] = [];
  const invalidNodes = new Set<string>();
  const report = (problem: GraphDiagnostic, node?: FlowNode, edge?: FlowEdge) => {
    const source = edge && nodes.get(edge.source), target = edge && nodes.get(edge.target);
    const tolerable = problem.code === "flow_continuation_event_conflict" || (target?.flowType === "flowspace/script" && ["flow_type_mismatch", "flow_port_occupied", "flow_single_value_port"].includes(problem.code)) || isCustomNode(node) || isCustomNode(source) || isCustomNode(target) ||
      !!edge && isLegacyToolEdge(edge, source, target);
    const unchanged = edge
      ? !changedEdges.has(edge.id) && !changedNodes.has(edge.source) && !changedNodes.has(edge.target)
      : !!node && !changedNodes.has(node.id);
    if (!tolerable || options.mode === "edit" && (!options.previous || !unchanged)) throw new Error(problem.message);
    diagnostics.push(problem);
  };
  for (const n of graph.nodes) {
    migrateLegacyTriggerPolicy(n);
    if (n.kind !== "agent" && (n.identityMode !== undefined || n.maxCheckRounds !== undefined))
      throw new Error("身份模式与收尾检查次数只能用于 Agent 节点");
    if (n.kind !== "agent" && (n.canvasRole !== undefined || n.trustTier !== undefined || n.canvasPolicy !== undefined)) {
      throw new Error("画布控制角色、信任档位与策略只能用于 Agent 节点");
    }
    if (n.sessionOrigin) {
      const forkSource = nodes.get(n.sessionOrigin.fork);
      if (n.kind !== "agent" || !forkSource || forkSource.kind !== "agent" || forkSource.id === n.id) {
        throw new Error("会话来源分叉只能用于 Agent 节点且必须指向另一个存在的 Agent 节点");
      }
    }
    if (options.mode === "edit" && n.sessionId) {
      const prev = previousNodes.get(n.id);
      if (prev?.sessionId && !deepEqual(n.sessionOrigin, prev.sessionOrigin)) {
        throw new Error("会话已创建，不能修改会话分叉来源");
      }
    }
    if (n.fanout) {
      const fan = nodes.get(n.fanout.fanId), merge = nodes.get(n.fanout.mergeId);
      if (n.kind !== "group" || fan?.flowType !== "flowspace/fanout" || merge?.flowType !== "flowspace/merge-sort" ||
          fan.parentId !== n.id || merge.parentId !== n.id) throw new Error("扇出与合并必须位于所属的扇出分组内");
    }
    if (n.generatedBy && (!n.itemKey || (!n.masterNodeId && !n.overridden) || n.laneIndex === undefined ||
        nodes.get(n.generatedBy)?.flowType !== "flowspace/fanout")) throw new Error("泳道节点缺少条目、母版或扇出来源");
    if (n.window === null) {
      delete n.window;
    } else if (n.window && n.window.snap === null) {
      delete n.window.snap;
    }
    if (n.kind === "board") graph.edges = pruneBoardReferences(n, graph.edges);
    if (n.kind !== "flow") continue;
    const descriptor = descriptorOf(n.flowType);
    if (!descriptor) {
      invalidNodes.add(n.id);
      report({ nodeId: n.id, code: "flow_missing_pack", message: `${n.title}：节点包未安装、未启用或未获信任（${n.flowType ?? ""}）` }, n);
      continue;
    }
    const version = n.configVersion ?? 1;
    if (version > descriptor.version) {
      invalidNodes.add(n.id);
      report({ nodeId: n.id, code: "flow_config_version", message: `${n.title}：配置版本 ${version} 高于已安装的 ${descriptor.version}` }, n);
      continue;
    }
    let config = n.config ?? descriptor.defaultConfig;
    if (n.config && version < descriptor.version && descriptor.migrate) {
      try { config = descriptor.migrate(structuredClone(n.config), version); }
      catch (error) {
        invalidNodes.add(n.id);
        report({ nodeId: n.id, code: "flow_migration_failed", message: `${n.title}：配置迁移失败（${error instanceof Error ? error.message : String(error)}）` }, n);
        continue;
      }
    }
    const parsed = descriptor.configSchema.safeParse(config);
    if (!parsed.success) {
      invalidNodes.add(n.id);
      report({ nodeId: n.id, code: "flow_invalid_config", message: `${n.title}：节点配置无效（${z.prettifyError(parsed.error)}）` }, n);
      continue;
    }
    try { descriptor.ports(parsed.data); }
    catch (error) {
      invalidNodes.add(n.id);
      report({ nodeId: n.id, code: "flow_invalid_ports", message: `${n.title}：端口定义无效（${error instanceof Error ? error.message : String(error)}）` }, n);
      continue;
    }
    n.config = parsed.data;
    n.configVersion = descriptor.version;
  }
  // A broken package keeps its authored config and last known ports; healthy nodes still reconcile.
  reconcileResolvedPorts({ nodes: graph.nodes.filter(node => !invalidNodes.has(node.id)), edges: graph.edges });
  for (const edge of graph.edges) {
    const source = nodes.get(edge.source), target = nodes.get(edge.target);
    if (!source || !target) throw new Error(tFor("zh", "flow_missing_endpoint"));
    if (invalidNodes.has(source.id) || invalidNodes.has(target.id)) {
      report({ edgeId: edge.id, code: "flow_endpoint_needs_repair", message: "连线端点需要修复节点包或配置" }, undefined, edge);
      continue;
    }
    if (edge.kind === "reference" && target.kind === "agent" && edge.slot === undefined && isAgentToolReference(source, edge))
      edge.slot = "tool";
    const result = canConnect({
      ...edge, source, target,
      edges: graph.edges, edgeId: edge.id,
    });
    // Existing graphs can deliver mutually exclusive records through separate branches.
    // Check new bindings here and the actual arrival count in unpackNodeInputs at execution.
    const existingSingleValue = !result.ok && result.reason === "flow_single_value_port" && (options.mode === "load" ||
      options.previous && !changedEdges.has(edge.id) && !changedNodes.has(edge.target));
    if (result.ok || existingSingleValue) {
      if (edge.kind === "event") {
        const seen = new Set([edge.target]);
        const pending = [edge.target];
        while (pending.length) {
          const current = pending.pop()!;
          for (const link of graph.edges) {
            if (link.source !== current || link.kind === "reference" || seen.has(link.target)) continue;
            seen.add(link.target);
            pending.push(link.target);
          }
        }
        if ((target?.kind === "agent" || seen.has(edge.source) || hasStreamingEvents(edge.event)) && !edge.event?.cooldownMs)
          report({ edgeId: edge.id, code: "flow_event_cooldown", message: "高频事件、发往 Agent 或构成环路的事件线需要冷却时间" }, undefined, edge);
        if (seen.has(edge.source) && !edge.event?.maxTimes)
          report({ edgeId: edge.id, code: "flow_event_loop_limit", message: "事件环路需要次数上限" }, undefined, edge);
      }
      if (edge.kind === "continuation" && edge.emitMode && !supportsEmission(source, target, edge.targetPort))
        report({ edgeId: edge.id, code: "flow_invalid_emit_mode", message: "该连线不支持选择产出时机" }, undefined, edge);
      if (edge.kind === "continuation" && edge.emitMode === "stream" && target && !canStreamTo(target, edge.targetPort))
        report({ edgeId: edge.id, code: "flow_invalid_stream_mode", message: "目标端口不接受流式产出" }, undefined, edge);
      continue;
    }
    report({ edgeId: edge.id, code: result.reason, message: tFor("zh", result.reason) }, undefined, edge);
  }
  const reconciledLoops = reconcileLoopLimits(graph.nodes, graph.edges, graph.loopLimits);
  if (reconciledLoops) graph.loopLimits = reconciledLoops;
  else delete graph.loopLimits;
  if (graph.messageLinks) {
    graph.messageLinks = graph.messageLinks.filter(link => nodes.has(link.a.nodeId) && nodes.has(link.b.nodeId));
    if (new Set(graph.messageLinks.map(link => link.id)).size !== graph.messageLinks.length) throw new Error("消息线身份重复");
    const previousLinks = new Map(options.previous?.messageLinks?.map(link => [link.id, link]));
    for (const link of graph.messageLinks) {
      const result = canLinkMessage(graph, link.a, link.b, { direction: link.direction, excludeLinkId: link.id });
      if (result.ok) continue;
      const unchanged = deepEqual(link, previousLinks.get(link.id)) && !changedNodes.has(link.a.nodeId) && !changedNodes.has(link.b.nodeId);
      if (options.mode === "edit" && (!options.previous || !unchanged)) throw new Error("消息线无效：" + result.reason);
      diagnostics.push({ messageLinkId: link.id, code: result.reason, message: "消息线已断开：" + result.reason });
    }
  }
  return diagnostics;
}

/** No graph mutation or edge filtering: broken links on either side of the run remain blocking. */
export function assertGraphRunnable(graph: GraphShape, participantIds: readonly string[]): void {
  const participants = new Set(participantIds);
  const edges = new Map(graph.edges.map(edge => [edge.id, edge]));
  const problems = checkGraph(structuredClone(graph), { mode: "load" }).filter(problem => {
    if (problem.messageLinkId) return false;
    if (problem.nodeId && participants.has(problem.nodeId)) return true;
    const edge = problem.edgeId && edges.get(problem.edgeId);
    return !!edge && (participants.has(edge.source) || participants.has(edge.target));
  });
  if (problems.length) throw new Error("请先修复参与流程的节点或连线：\n" + problems.map(problem => problem.message).join("\n"));
}

export function checkDocument(doc: FlowspaceDocument, options: GraphCheckOptions & { previous?: FlowspaceDocument } = {}): GraphDiagnostic[] {
  const diagnostics = checkGraph(doc, options);
  for (const template of doc.templates ?? []) checkGraph(template, { ...options, previous: options.previous?.templates?.find(item => item.id === template.id) });
  for (const snapshot of doc.snapshots ?? []) checkGraph(snapshot, { ...options, previous: options.previous?.snapshots?.find(item => item.id === snapshot.id) });

  const sessions = doc.nodes.flatMap((n) => (n.sessionId ? [n.sessionId] : []));
  if (sessions.length !== new Set(sessions).size)
    throw new Error("一个会话只能对应一个 Agent 节点");
  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  const staffSlots = new Map<string, Set<string>>();
  for (const n of doc.nodes) {
    if (n.kind !== "agent" && (n.canvasRole !== undefined || n.trustTier !== undefined || n.canvasPolicy !== undefined)) {
      throw new Error("画布控制角色、信任档位与策略只能用于 Agent 节点");
    }
    if ((n.teamRef || n.teamConfig) && n.kind !== "agent") throw new Error("团队必须使用 Agent 节点");
    if (n.teamRef && n.teamConfig) throw new Error("团队只能引用编制库或在画布上组建，不能同时使用");
    if (n.staffOf !== undefined) {
      if (n.kind !== "role") throw new Error("只有岗位节点可以接入团队");
      if (byId.get(n.staffOf)?.kind !== "agent") throw new Error("岗位节点只能接入 Agent 节点");
      const taken = staffSlots.get(n.staffOf) ?? new Set<string>();
      if (n.slotId && taken.has(n.slotId)) throw new Error(`同一团队的岗位名重复: ${n.slotId}`);
      if (n.slotId) taken.add(n.slotId);
      staffSlots.set(n.staffOf, taken);
    }
    if (!n.parentId) continue;
    const parent = doc.nodes.find((p) => p.id === n.parentId);
    if (!parent || parent.kind !== "group" || parent.id === n.id)
      throw new Error("无效分组");
    const grand =
      parent.parentId && doc.nodes.find((p) => p.id === parent.parentId);
    if (grand && (grand.parentId || n.kind === "group"))
      throw new Error("分组最多两层");
  }
  return diagnostics;
}
