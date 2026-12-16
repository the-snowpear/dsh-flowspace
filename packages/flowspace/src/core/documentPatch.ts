import { agentReferenceSlots } from "../sdk/index.ts";
import { hasStreamingEvents } from "./eventPolicy.ts";
import { z } from "zod";
import { canConnect, canStreamTo, connectionPort, supportsEmission } from "./connect.ts";
import { canLinkMessage } from "./messages.ts";
import { resolveEffectivePolicy, resolveVisibleNodeIds } from "./controlPolicy.ts";
import { instantiateTemplate } from "./templates.ts";
import { groupDescendants, newEdge, newFlowNode, newNode, uid } from "./document.ts";
import { isExecutable, descriptorOf, portsOf } from "./nodes/registry.ts";
import { triggerConfig, triggerNode } from "./nodes/interactions.ts";
import { reconcileResolvedPorts } from "./nodes/catalog.ts";
import { isOperation } from "./nodes/operations.ts";
import { clearOperationApproval, disableTrigger, hasSideEffects, isAgentToolReference, isBuiltinTrigger,
  isCustomFlowNode, isTriggerNode, nodeCapabilities } from "./nodes/policy.ts";
import { deepEqual } from "./utils.ts";
import { defaultSlotForSource, effectiveReferenceSlot, validateLoadouts } from "./agentSlots.ts";
import { isLoadoutNode } from "./nodes/loadout.ts";
import {
  AgentHumanPolicy,
  BoardColumn,
  BoardColumnColor,
  BoardColumnRole,
  CanvasAgentRole,
  CanvasControlPolicy,
  CanvasTrustTier,
  ContinuationEdge,
  EventEdge,
  FlowEdge,
  MessageLink,
  FlowNode,
  FlowspaceDocument,
  JsonObject,
  ReferenceEdge,
  TeamModel,
} from "../types.ts";
import { cyclesOf, reconcileLoopLimits } from "./graph.ts";
import { normalizeEdgeShape } from "./migrate.ts";
import { DELIVERY_MODES, defaultDelivery, referenceSlotChange } from "./containers.ts";
import { noteTextPatch } from "./note.ts";

const strict = z.strictObject;
const jsonObject = z.record(z.string(), z.json());
const boardColumn = strict({
  id: z.string(), name: z.string(), cards: z.array(z.record(z.string(), z.json())),
  role: z.enum(["backlog", "todo", "doing", "done", "custom"]).optional(),
  color: z.enum(["neutral", "blue", "teal", "green", "amber", "violet", "red"]).optional(),
  wipLimit: z.number().int().positive().optional(), collapsed: z.boolean().optional(),
});
const controlPolicy = strict({
  scope: strict({ kind: z.enum(["canvas", "groups", "nodes"]), ids: z.array(z.string()).optional(), canvasId: z.string().optional() }).optional(),
  humanHandling: z.enum(["allow", "confirm", "human-only"]).optional(),
  releaseHandling: z.enum(["allow", "confirm", "human-only"]).optional(),
  allowedActions: z.array(z.enum(["inspect", "read_doc", "validate", "present", "edit_add", "edit_full", "start", "control", "watch", "answer", "release", "board"])).optional(),
  limits: z.record(z.string(), z.number()).optional(),
});
const patchField = strict({
  title: z.string().optional(), instruction: z.string().optional(), draft: z.string().optional(),
  sessionOrigin: strict({ fork: z.string().min(1) }).nullable().optional(),
  text: z.string().optional(), config: jsonObject.optional(), x: z.number().finite().optional(), y: z.number().finite().optional(),
  width: z.number().positive().optional(), height: z.number().positive().optional(), parentId: z.string().optional(),
  color: z.enum(["violet", "teal", "blue", "amber"]).optional(), runMode: z.enum(["auto", "confirm", "bypass", "off"]).optional(), staffOf: z.string().optional(),
  nativeTrigger: z.enum(["inherit", "enabled", "disabled"]).optional(), planMode: z.boolean().optional(), canvasToolsOnly: z.boolean().optional(),
  rerun: z.enum(["change", "update", "always"]).optional(), roleLabel: z.string().optional(), breakpoint: z.boolean().optional(),
  budget: strict({ tokens: z.number().int().positive().optional(), seconds: z.number().positive().optional(), rounds: z.number().int().positive().optional() }).optional(),
  canvasRole: z.enum(["director", "operator"]).optional(), trustTier: z.enum(["observe", "collaborate", "autonomous"]).optional(), canvasPolicy: controlPolicy.optional(),
  columns: z.array(boardColumn).optional(),
  identityMode: z.enum(["append", "persona", "exclusive"]).optional(),
  maxCheckRounds: z.number().int().min(1).max(5).optional(),
  trigger: strict({ enabled: z.boolean(), intervalSec: z.number().int().min(5).max(86400).optional(),
    cooldownSec: z.number().nonnegative().optional(), dailyLimit: z.number().int().positive().optional(),
    busy: z.enum(["queue", "skip", "interrupt"]).optional() }).optional(),
});
const edgePatch = strict({
  sourcePort: z.string().optional(), targetPort: z.string().optional(), mode: z.enum(["conclusion", "session"]).optional(),
  trigger: z.enum(["auto", "confirm"]).optional(), always: z.boolean().optional(),
  emitMode: z.enum(["stream", "end"]).optional(), permission: z.enum(["read", "advance", "edit"]).optional(), ask: z.boolean().optional(),
  readOnlyOverride: z.boolean().optional(),
  delivery: strict({ mode: z.enum(DELIVERY_MODES), columnId: z.string().optional() }).optional(),
  logic: strict({ negate: z.boolean().optional(), fromRound: z.number().int().nonnegative().optional(), maxTimes: z.number().int().nonnegative().optional(), delayMs: z.number().int().nonnegative().optional() }).optional(),
  event: strict({ mode: z.enum(["end", "change", "continuous"]).optional(), kinds: z.array(z.enum(["running", "waiting", "done", "error", "budget", "output", "tool", "usage", "container"])), reasons: z.array(z.string()).optional(), cooldownMs: z.number().int().nonnegative().optional(), maxTimes: z.number().int().positive().optional(), full: z.boolean().optional() }).optional(),
  agentReleasePolicy: strict({ mode: z.enum(["allow", "confirm", "human-only"]), allowedNodeIds: z.array(z.string()).optional() }).optional(),
  slot: z.enum(agentReferenceSlots).optional(),
  slotOrder: z.number().finite().optional(), slotLabel: z.string().optional(), slotPin: z.enum(["live", "turn"]).optional(),
});
const messageEndpoint = strict({ nodeId: z.string().min(1), portId: z.literal("message") });
const messageDelivery = strict({ whenBusy: z.enum(["next-step", "next-turn", "hold"]), whenIdle: z.enum(["hold", "wake"]) });
const messageLinkPatch = strict({
  direction: z.enum(["both", "a-to-b", "b-to-a"]).optional(), enabled: z.boolean().optional(),
  delivery: strict({ a: messageDelivery, b: messageDelivery }).optional(),
  limits: strict({ maxHops: z.number().int().positive(), perMinute: z.number().int().positive() }).optional(), title: z.string().optional(),
  waypoints: z.array(strict({ x: z.number().finite(), y: z.number().finite() })).optional(),
});
function newMessageLink(id: string, a: MessageLink["a"], b: MessageLink["b"], patch: Partial<MessageLink> = {}): MessageLink {
  return { id, a, b, direction: "both", enabled: false,
    delivery: { a: { whenBusy: "next-step", whenIdle: "hold" }, b: { whenBusy: "next-step", whenIdle: "hold" } },
    limits: { maxHops: 8, perMinute: 20 }, ...structuredClone(patch) };
}

const clientId = z.string().trim().regex(/^\$.+$/, "临时 ID 必须以 $ 开头");

export const documentPatchSchema = z.discriminatedUnion("op", [
  strict({ op: z.literal("add_node"), clientId: clientId, kind: z.enum(["agent", "note", "file", "display", "group", "board", "detail", "git", "changes", "terminal", "role", "flow"]), flowType: z.string().optional(), title: z.string(), identityMode: z.enum(["append", "persona", "exclusive"]).optional(), maxCheckRounds: z.number().int().min(1).max(5).optional(), x: z.number().finite().optional(), y: z.number().finite().optional(), width: z.number().positive().optional(), height: z.number().positive().optional(), parentId: z.string().optional(), instruction: z.string().optional(), draft: z.string().optional(), sessionOrigin: strict({ fork: z.string().min(1) }).optional(), text: z.string().optional(), config: jsonObject.optional(), columns: z.array(boardColumn).optional(), color: z.enum(["violet", "teal", "blue", "amber"]).optional(), runMode: z.enum(["auto", "confirm", "bypass", "off"]).optional(), planMode: z.boolean().optional(), rerun: z.enum(["change", "update", "always"]).optional(), roleLabel: z.string().optional(), canvasRole: z.enum(["director", "operator"]).optional(), trustTier: z.enum(["observe", "collaborate", "autonomous"]).optional(), canvasPolicy: controlPolicy.optional(), staffOf: z.string().optional(), slotId: z.string().optional(), roleRef: z.string().optional(), teamModel: z.object({ provider: z.string(), model: z.string(), reasoningEffort: z.string().optional() }).optional() }),
  strict({ op: z.literal("update_node"), nodeId: z.string().min(1), patch: patchField }),
  strict({ op: z.literal("remove_node"), nodeId: z.string().min(1), cascadeChildren: z.boolean().optional() }),
  strict({ op: z.literal("add_edge"), clientId: clientId, source: z.string().min(1), target: z.string().min(1), kind: z.enum(["reference", "continuation", "event"]), slot: z.enum(agentReferenceSlots).optional(), slotOrder: z.number().finite().optional(), slotLabel: z.string().optional(), slotPin: z.enum(["live", "turn"]).optional(), sourcePort: z.string().optional(), targetPort: z.string().optional(), mode: z.enum(["conclusion", "session"]).optional(), trigger: z.enum(["auto", "confirm"]).optional(), always: z.boolean().optional(), emitMode: z.enum(["stream", "end"]).optional(), permission: z.enum(["read", "advance", "edit"]).optional(), ask: z.boolean().optional(), readOnlyOverride: z.boolean().optional(), delivery: z.object({ mode: z.enum(DELIVERY_MODES), columnId: z.string().optional() }).optional(), logic: z.object({ negate: z.boolean().optional(), fromRound: z.number().int().nonnegative().optional(), maxTimes: z.number().int().nonnegative().optional(), delayMs: z.number().int().nonnegative().optional() }).optional(), event: z.object({ mode: z.enum(["end", "change", "continuous"]).optional(), kinds: z.array(z.string()), reasons: z.array(z.string()).optional(), cooldownMs: z.number().int().nonnegative().optional(), maxTimes: z.number().int().positive().optional(), full: z.boolean().optional() }).optional(), agentReleasePolicy: z.object({ mode: z.enum(["allow", "confirm", "human-only"]), allowedNodeIds: z.array(z.string()).optional() }).optional() }),
  strict({ op: z.literal("update_edge"), edgeId: z.string().min(1), patch: edgePatch }),
  strict({ op: z.literal("remove_edge"), edgeId: z.string().min(1) }),
  strict({ op: z.literal("set_loop_limit"), nodeIds: z.array(z.string().min(1)).min(1), maxRounds: z.number().int().positive() }),
  strict({ op: z.literal("add_message_link"), clientId, a: messageEndpoint, b: messageEndpoint, ...messageLinkPatch.shape }),
  strict({ op: z.literal("update_message_link"), messageLinkId: z.string().min(1), patch: messageLinkPatch }),
  strict({ op: z.literal("remove_message_link"), messageLinkId: z.string().min(1) }),
  strict({ op: z.literal("instantiate_template"), templateId: z.string().min(1), groupClientId: clientId.optional(), x: z.number().finite().optional(), y: z.number().finite().optional(), title: z.string().optional() }),
  strict({ op: z.literal("move_to_group"), groupId: z.string().min(1), nodeIds: z.array(z.string().min(1)).min(1) }),
  strict({ op: z.literal("group_nodes"), groupClientId: clientId, nodeIds: z.array(z.string().min(1)).min(1), title: z.string().optional(), x: z.number().finite().optional(), y: z.number().finite().optional(), width: z.number().positive().optional(), height: z.number().positive().optional(), parentId: z.string().optional() }),
  strict({ op: z.literal("upsert_board_columns"), nodeId: z.string().min(1), columns: z.array(boardColumn) }),
  strict({ op: z.literal("add_board_column"), nodeId: z.string().min(1), columnId: z.string().trim().min(1).optional(), name: z.string(), role: z.enum(["backlog", "todo", "doing", "done", "custom"]).optional(), color: z.enum(["neutral", "blue", "teal", "green", "amber", "violet", "red"]).optional(), afterColumnId: z.string().optional() }),
  strict({ op: z.literal("rename_board_column"), nodeId: z.string().min(1), columnId: z.string().min(1), name: z.string().optional(), role: z.enum(["backlog", "todo", "doing", "done", "custom"]).optional(), color: z.enum(["neutral", "blue", "teal", "green", "amber", "violet", "red"]).optional() }),
]);

export function parseDocumentPatchOps(input: unknown): DocumentPatchOp[] {
  const parsed = z.array(documentPatchSchema).safeParse(input);
  if (!parsed.success) throw new Error(`补丁格式无效：${z.prettifyError(parsed.error)}`);
  const ids = new Set<string>();
  for (const op of parsed.data as DocumentPatchOp[]) {
    const client = op.op === "add_node" || op.op === "add_edge" || op.op === "add_message_link"
      ? op.clientId
      : op.op === "instantiate_template" || op.op === "group_nodes"
        ? op.groupClientId
        : undefined;
    if (client && (ids.has(client) || !client.startsWith("$"))) throw new Error(`临时 ID 重复或格式无效：${client}`);
    if (client) ids.add(client);
  }
  return parsed.data as DocumentPatchOp[];
}

export type DocumentPatchOp =
  | {
      op: "add_node";
      clientId: string;
      kind: FlowNode["kind"];
      flowType?: string;
      identityMode?: FlowNode["identityMode"];
      maxCheckRounds?: number;
      title: string;
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      parentId?: string;
      instruction?: string;
      draft?: string;
      sessionOrigin?: { fork: string };
      text?: string;
      config?: JsonObject;
      columns?: FlowNode["columns"];
      color?: FlowNode["color"];
      runMode?: FlowNode["runMode"];
      planMode?: boolean;
      rerun?: FlowNode["rerun"];
      roleLabel?: string;
      canvasRole?: CanvasAgentRole;
      trustTier?: CanvasTrustTier;
      canvasPolicy?: CanvasControlPolicy;
      staffOf?: string;
      slotId?: string;
      roleRef?: string;
      teamModel?: TeamModel;
    }
  | {
      op: "update_node";
      nodeId: string;
      patch: Partial<Pick<FlowNode, "identityMode" | "maxCheckRounds" | "title" | "instruction" | "draft" | "text" | "config" | "trigger" | "x" | "y" | "width" | "height" | "parentId" | "staffOf" | "color" | "runMode" | "nativeTrigger" | "planMode" | "canvasToolsOnly" | "rerun" | "roleLabel" | "breakpoint" | "budget" | "canvasRole" | "trustTier" | "canvasPolicy">> & { columns?: FlowNode["columns"]; sessionOrigin?: { fork: string } | null };
    }
  | { op: "remove_node"; nodeId: string; cascadeChildren?: boolean }
  | {
      op: "add_edge";
      clientId: string;
      source: string;
      target: string;
      kind: FlowEdge["kind"];
      sourcePort?: string;
      targetPort?: string;
      slot?: ReferenceEdge["slot"];
      slotOrder?: number;
      slotLabel?: string;
      slotPin?: ReferenceEdge["slotPin"];
      mode?: ContinuationEdge["mode"];
      trigger?: ContinuationEdge["trigger"];
      always?: boolean;
      emitMode?: ContinuationEdge["emitMode"];
      permission?: ReferenceEdge["permission"];
      ask?: boolean;
      readOnlyOverride?: boolean;
      delivery?: ContinuationEdge["delivery"];
      logic?: ContinuationEdge["logic"];
      event?: EventEdge["event"];
      agentReleasePolicy?: { mode: AgentHumanPolicy; allowedNodeIds?: string[] };
    }
  | {
      op: "update_edge";
      edgeId: string;
      patch: {
        sourcePort?: string;
        targetPort?: string;
        mode?: ContinuationEdge["mode"];
        trigger?: ContinuationEdge["trigger"];
        always?: boolean;
        emitMode?: ContinuationEdge["emitMode"];
        permission?: ReferenceEdge["permission"];
        ask?: boolean;
        readOnlyOverride?: boolean;
        delivery?: ContinuationEdge["delivery"];
        logic?: ContinuationEdge["logic"];
        event?: EventEdge["event"];
        agentReleasePolicy?: { mode: AgentHumanPolicy; allowedNodeIds?: string[] };
        slot?: ReferenceEdge["slot"];
        slotOrder?: number;
        slotLabel?: string;
        slotPin?: ReferenceEdge["slotPin"];
      };
    }
  | { op: "remove_edge"; edgeId: string }
  | { op: "set_loop_limit"; nodeIds: string[]; maxRounds: number }
  | ({ op: "add_message_link"; clientId: string; a: MessageLink["a"]; b: MessageLink["b"] } & Partial<Pick<MessageLink, "direction" | "enabled" | "delivery" | "limits" | "title" | "waypoints">>)
  | { op: "update_message_link"; messageLinkId: string; patch: Partial<Pick<MessageLink, "direction" | "enabled" | "delivery" | "limits" | "title" | "waypoints">> }
  | { op: "remove_message_link"; messageLinkId: string }
  | { op: "instantiate_template"; templateId: string; groupClientId?: string; x?: number; y?: number; title?: string }
  | { op: "move_to_group"; groupId: string; nodeIds: string[] }
  | { op: "group_nodes"; groupClientId: string; nodeIds: string[]; title?: string; x?: number; y?: number; width?: number; height?: number; parentId?: string }
  | { op: "upsert_board_columns"; nodeId: string; columns: BoardColumn[] }
  | { op: "add_board_column"; nodeId: string; columnId?: string; name: string; role?: BoardColumnRole; color?: BoardColumnColor; afterColumnId?: string }
  | { op: "rename_board_column"; nodeId: string; columnId: string; name?: string; role?: BoardColumnRole; color?: BoardColumnColor };

export interface DocumentValidationIssue {
  code: string;
  message: string;
  path?: string;
  severity: "error" | "warning";
}

export interface DocumentValidationResult {
  ok: boolean;
  errors: DocumentValidationIssue[];
  warnings: DocumentValidationIssue[];
  healthScore: number;
}

export interface ValidateDocumentOptions {
  ops?: DocumentPatchOp[];
  previous?: FlowspaceDocument;
}

export interface ApplyDocumentPatchOptions {
  actorNodeId?: string;
  directorRevision?: number;
  allocateId?: () => string;
}

export interface ApplyDocumentPatchResult {
  document: FlowspaceDocument;
  idMap: Record<string, string>;
  createdNodeIds: string[];
  updatedNodeIds: string[];
  deletedNodeIds: string[];
  createdEdgeIds: string[];
  updatedEdgeIds: string[];
  deletedEdgeIds: string[];
  createdMessageLinkIds: string[];
  updatedMessageLinkIds: string[];
  deletedMessageLinkIds: string[];
  beforeMessageLinks: MessageLink[];
  afterMessageLinks: MessageLink[];
  beforeNodes: FlowNode[];
  beforeEdges: FlowEdge[];
  afterNodes: FlowNode[];
  afterEdges: FlowEdge[];
  validation: DocumentValidationResult;
}

function issue(
  severity: DocumentValidationIssue["severity"],
  code: string,
  message: string,
  path?: string,
): DocumentValidationIssue {
  return { severity, code, message, ...(path ? { path } : {}) };
}

/**
 * Director-created nodes start disarmed and need a first-run review. Edits keep the user's trigger
 * switch (switching it on, or changing an armed trigger, is approved in `classifyDocumentDiff`) and
 * only re-arm execution review when the executable definition changed; moves and renames do not.
 */
function markDirectorNode(node: FlowNode, options: ApplyDocumentPatchOptions, authored = true, definitionChanged = authored): void {
  if (authored && options.actorNodeId) node.authoredByDirectorNodeId = options.actorNodeId;
  if (options.directorRevision !== undefined) node.directorRevision = options.directorRevision;
  if (!definitionChanged || !(hasSideEffects(node) || isTriggerNode(node))) return;
  node.agentAuthored = true;
  clearOperationApproval(node);
  if (authored && isTriggerNode(node)) disableTrigger(node);
}

const DEFINITION_FIELDS = ["kind", "flowType", "config", "configVersion"] as const;

function markDirectorEdge(edge: FlowEdge | MessageLink, options: ApplyDocumentPatchOptions, authored = true): void {
  if (authored && options.actorNodeId) edge.authoredByDirectorNodeId = options.actorNodeId;
  if (options.directorRevision !== undefined) edge.directorRevision = options.directorRevision;
}

function sanitizeTemplateNodes(doc: FlowspaceDocument, nodeIds: Set<string>, options: ApplyDocumentPatchOptions): void {
  for (const node of doc.nodes) {
    if (!nodeIds.has(node.id)) continue;
    delete node.canvasRole;
    delete node.trustTier;
    delete node.canvasPolicy;
    delete node.agentAuthoredApproved;
    delete node.authoredByDirectorNodeId;
    delete node.directorRevision;
    disableTrigger(node);
    const descriptor = descriptorOf(node.flowType);
    if (descriptor) {
      const parsed = descriptor.configSchema.safeParse(node.config ?? descriptor.defaultConfig);
      if (parsed.success) node.config = parsed.data;
    }
    markDirectorNode(node, options);
  }
}

/** Text written into a note renames it like any other edit, unless the patch names it. */
function assignNodePatch(node: FlowNode, patch: Record<string, unknown>): void {
  Object.assign(node, node.kind === "note" && typeof patch.text === "string" ? noteTextPatch(node, patch.text) : {}, patch);
}

function updatePatchedEdge(edge: FlowEdge, patch: Extract<DocumentPatchOp, { op: "update_edge" }>["patch"]) {
  if (edge.kind === "reference" && patch.slot !== undefined && patch.slot !== edge.slot)
    Object.assign(edge, referenceSlotChange(edge, patch.slot));
  Object.assign(edge, structuredClone(patch));
  normalizeEdgeShape(edge);
}

/** Apply a validated batch and return a complete element-level change summary. */
export function applyDocumentPatch(
  input: FlowspaceDocument,
  rawOps: DocumentPatchOp[] | unknown,
  options: ApplyDocumentPatchOptions = {},
): ApplyDocumentPatchResult {
  const ops = parseDocumentPatchOps(rawOps);
  if (ops.length > 60) throw new Error("单次补丁最多包含 60 个操作");
  for (const op of ops) {
    for (const value of Object.values(op)) {
      if (typeof value === "string" && value.length > 8000) throw new Error("补丁文本字段不能超过 8000 个字符");
    }
  }
  const before = structuredClone(input);
  reconcileResolvedPorts(before);
  const document = structuredClone(before);
  const allocateId = options.allocateId ?? uid;
  const ids = new Set([...document.nodes.map((node) => node.id), ...document.edges.map((edge) => edge.id), ...(document.messageLinks ?? []).map(link => link.id)]);
  const idMap = new Map<string, string>();
  const reserve = (clientId: string | undefined) => {
    if (!clientId) return;
    if (idMap.has(clientId) || ids.has(clientId)) throw new Error(`临时 ID 重复：${clientId}`);
    const id = allocateId();
    idMap.set(clientId, id);
    ids.add(id);
  };
  for (const op of ops) {
    if (op.op === "add_node" || op.op === "add_edge" || op.op === "add_message_link") reserve(op.clientId);
    if (op.op === "instantiate_template") reserve(op.groupClientId);
    if (op.op === "group_nodes") reserve(op.groupClientId);
  }
  const resolve = (value: string): string => {
    const resolved = idMap.get(value) ?? value;
    if (!document.nodes.some((node) => node.id === resolved) && !document.edges.some((edge) => edge.id === resolved) && !document.messageLinks?.some(link => link.id === resolved)) {
      throw new Error(`引用不存在：${value}`);
    }
    return resolved;
  };
  for (const op of ops) {
    if (op.op === "add_node") {
      const node = op.kind === "flow" && op.flowType ? newFlowNode(op.flowType, op.x ?? 0, op.y ?? 0) : newNode(op.kind, op.x ?? 0, op.y ?? 0, op.title);
      node.id = idMap.get(op.clientId)!;
      Object.assign(node, {
        title: op.title,
        ...(op.identityMode !== undefined ? { identityMode: op.identityMode } : {}),
        ...(op.maxCheckRounds !== undefined ? { maxCheckRounds: op.maxCheckRounds } : {}),
        ...(op.parentId !== undefined ? { parentId: resolve(op.parentId) } : {}),
        ...(op.width !== undefined ? { width: op.width } : {}),
        ...(op.height !== undefined ? { height: op.height } : {}),
        ...(op.instruction !== undefined ? { instruction: op.instruction } : {}),
        ...(op.draft !== undefined ? { draft: op.draft } : op.instruction !== undefined ? { draft: op.instruction } : {}),
        ...(op.sessionOrigin !== undefined ? { sessionOrigin: { fork: resolve(op.sessionOrigin.fork) } } : {}),
        ...(op.text !== undefined ? { text: op.text } : {}),
        ...(op.config !== undefined ? { config: structuredClone(op.config) } : {}),
        ...(op.columns !== undefined ? { columns: structuredClone(op.columns as BoardColumn[]) } : {}),
        ...(op.color !== undefined ? { color: op.color } : {}),
        ...(op.runMode !== undefined ? { runMode: op.runMode } : {}),
        ...(op.planMode !== undefined ? { planMode: op.planMode } : {}),
        ...(op.rerun !== undefined ? { rerun: op.rerun } : {}),
        ...(op.roleLabel !== undefined ? { roleLabel: op.roleLabel } : {}),
        ...(op.canvasRole !== undefined ? { canvasRole: op.canvasRole } : {}),
        ...(op.trustTier !== undefined ? { trustTier: op.trustTier } : {}),
        ...(op.canvasPolicy !== undefined ? { canvasPolicy: op.canvasPolicy } : {}),
        ...(op.staffOf !== undefined ? { staffOf: resolve(op.staffOf) } : {}),
        ...(op.slotId !== undefined ? { slotId: op.slotId } : {}),
        ...(op.roleRef !== undefined ? { roleRef: op.roleRef } : {}),
        ...(op.teamModel !== undefined ? { teamModel: op.teamModel } : {}),
      });
      if (node.kind === "flow") {
        const descriptor = descriptorOf(node.flowType);
        if (descriptor) {
          const parsed = descriptor.configSchema.safeParse(node.config ?? descriptor.defaultConfig);
          if (parsed.success) node.config = parsed.data;
        }
      }
      markDirectorNode(node, options);
      document.nodes.push(node);
      continue;
    }
    if (op.op === "update_node") {
      const id = resolve(op.nodeId);
      const node = document.nodes.find((item) => item.id === id);
      if (!node) throw new Error(`节点不存在：${op.nodeId}`);
      if ("columns" in op.patch) throw new Error("不能通过 update_node 直接改写看板列");
      const patch = structuredClone(op.patch) as Record<string, unknown>;
      if (patch.parentId !== undefined) patch.parentId = resolve(String(patch.parentId));
      if (patch.staffOf !== undefined) patch.staffOf = resolve(String(patch.staffOf));
      if (patch.sessionOrigin === null) {
        delete node.sessionOrigin;
        delete patch.sessionOrigin;
      } else if (patch.sessionOrigin && typeof patch.sessionOrigin === "object" && "fork" in patch.sessionOrigin) {
        patch.sessionOrigin = { fork: resolve(String((patch.sessionOrigin as { fork: string }).fork)) };
      }
      const definitionChanged = DEFINITION_FIELDS.some((field) => field in patch && !deepEqual(node[field], patch[field]));
      assignNodePatch(node, patch);
      markDirectorNode(node, options, false, definitionChanged);
      continue;
    }
    if (op.op === "remove_node") {
      const id = resolve(op.nodeId);
      const removed = new Set([id]);
      if (op.cascadeChildren) {
        let changed = true;
        while (changed) {
          changed = false;
          for (const node of document.nodes) if (node.parentId && removed.has(node.parentId) && !removed.has(node.id)) { removed.add(node.id); changed = true; }
        }
      }
      document.nodes = document.nodes.filter((node) => !removed.has(node.id));
      document.edges = document.edges.filter((edge) => !removed.has(edge.source) && !removed.has(edge.target));
      if (document.messageLinks) document.messageLinks = document.messageLinks.filter(link => !removed.has(link.a.nodeId) && !removed.has(link.b.nodeId));
      continue;
    }
    if (op.op === "move_to_group") {
      const groupId = resolve(op.groupId);
      const group = document.nodes.find((node) => node.id === groupId);
      if (!group || group.kind !== "group") throw new Error(`目标分组不存在：${op.groupId}`);
      for (const nodeRef of op.nodeIds) {
        const node = document.nodes.find((item) => item.id === resolve(nodeRef));
        if (!node || node.id === group.id) throw new Error(`节点不存在：${nodeRef}`);
        node.parentId = group.id;
        markDirectorNode(node, options, false);
      }
      continue;
    }
    if (op.op === "group_nodes") {
      const group = newNode("group", op.x ?? 0, op.y ?? 0, op.title ?? "新分组");
      group.id = idMap.get(op.groupClientId)!;
      if (op.width !== undefined) group.width = op.width;
      if (op.height !== undefined) group.height = op.height;
      if (op.parentId !== undefined) group.parentId = resolve(op.parentId);
      document.nodes.push(group);
      markDirectorNode(group, options);
      for (const nodeRef of op.nodeIds) {
        const node = document.nodes.find((item) => item.id === resolve(nodeRef));
        if (!node || node.id === group.id) throw new Error(`节点不存在：${nodeRef}`);
        node.parentId = group.id;
        markDirectorNode(node, options, false);
      }
      continue;
    }
    if (op.op === "upsert_board_columns") {
      const board = document.nodes.find((node) => node.id === resolve(op.nodeId));
      if (!board || board.kind !== "board") throw new Error("目标节点不是看板");
      if (before.nodes.some((node) => node.id === board.id && node.kind === "board")) {
        throw new Error("不能通过 upsert_board_columns 覆盖已有看板，请使用 add_board_column 或 rename_board_column");
      }
      board.columns = structuredClone(op.columns);
      board.text = board.columns.map((column) => `${column.name}: ${column.cards.length}`).join("\n");
      markDirectorNode(board, options, false);
      continue;
    }
    if (op.op === "add_edge") {
      const edge = newEdge(resolve(op.source), resolve(op.target), op.kind);
      edge.id = op.clientId ? idMap.get(op.clientId)! : edge.id;
      if (op.sourcePort !== undefined) edge.sourcePort = op.sourcePort;
      if (op.targetPort !== undefined) edge.targetPort = op.targetPort;
      if (edge.kind === "continuation") {
        if (op.mode !== undefined) edge.mode = op.mode;
        if (op.trigger !== undefined) edge.trigger = op.trigger;
        if (op.emitMode !== undefined) edge.emitMode = op.emitMode;
        const delivery = op.delivery ?? defaultDelivery(document.nodes.find(node => node.id === edge.target));
        if (delivery) edge.delivery = delivery;
        if (op.logic !== undefined) edge.logic = op.logic;
        if (op.agentReleasePolicy !== undefined) edge.agentReleasePolicy = op.agentReleasePolicy;
      } else if (edge.kind === "reference") {
        if (op.always !== undefined) edge.always = op.always;
        if (op.slot !== undefined) edge.slot = op.slot;
        if (op.slotOrder !== undefined) edge.slotOrder = op.slotOrder;
        if (op.slotLabel !== undefined) edge.slotLabel = op.slotLabel;
        if (op.slotPin !== undefined) edge.slotPin = op.slotPin;
        if (op.permission !== undefined) edge.permission = op.permission;
        if (op.ask !== undefined) edge.ask = op.ask;
        if (op.readOnlyOverride !== undefined) edge.readOnlyOverride = op.readOnlyOverride;
      } else if (edge.kind === "event") {
        if (op.event !== undefined) edge.event = op.event;
      }
      normalizeEdgeShape(edge);
      const source = document.nodes.find(node => node.id === edge.source), target = document.nodes.find(node => node.id === edge.target);
      if (edge.kind === "reference" && edge.slot === undefined && source && !isLoadoutNode(source) &&
          (target?.kind === "agent" || isLoadoutNode(target)))
        edge.slot = defaultSlotForSource(source, { port: connectionPort(source, "reference", "out", edge.sourcePort) });
      markDirectorEdge(edge, options);
      document.edges.push(edge);
      continue;
    }
    if (op.op === "update_edge") {
      const edge = document.edges.find((item) => item.id === resolve(op.edgeId));
      if (!edge) throw new Error(`连线不存在：${op.edgeId}`);
      updatePatchedEdge(edge, op.patch);
      markDirectorEdge(edge, options, false);
      continue;
    }
    if (op.op === "remove_edge") {
      const id = resolve(op.edgeId);
      document.edges = document.edges.filter((edge) => edge.id !== id);
      continue;
    }
    if (op.op === "set_loop_limit") {
      const resolvedIds = op.nodeIds.map(resolve);
      const key = [...new Set(resolvedIds)].sort().join(",");
      (document.loopLimits ??= {})[key] = Math.max(1, Math.trunc(op.maxRounds));
      continue;
    }
    if (op.op === "add_message_link") {
      const { op: _op, clientId: _clientId, a, b, ...patch } = op;
      const link = newMessageLink(idMap.get(op.clientId)!, { ...a, nodeId: resolve(a.nodeId) }, { ...b, nodeId: resolve(b.nodeId) }, patch);
      markDirectorEdge(link, options);
      (document.messageLinks ??= []).push(link);
      continue;
    }
    if (op.op === "update_message_link") {
      const link = document.messageLinks?.find(link => link.id === resolve(op.messageLinkId));
      if (!link) throw new Error("消息线不存在：" + op.messageLinkId);
      Object.assign(link, structuredClone(op.patch)); markDirectorEdge(link, options, false); continue;
    }
    if (op.op === "remove_message_link") {
      const id = resolve(op.messageLinkId);
      document.messageLinks = (document.messageLinks ?? []).filter(link => link.id !== id); continue;
    }
    if (op.op === "instantiate_template") {
      const template = document.templates?.find((item) => item.id === op.templateId);
      if (!template) throw new Error(`模板不存在：${op.templateId}`);
      const beforeIds = new Set(document.nodes.map((node) => node.id));
      const group = instantiateTemplate(document, template, op.x ?? 0, op.y ?? 0, op.title ?? template.title, undefined, allocateId);
      const reserved = op.groupClientId ? idMap.get(op.groupClientId) : undefined;
      if (reserved) {
        const old = group.id;
        group.id = reserved;
        for (const node of document.nodes) if (node.parentId === old) node.parentId = reserved;
      }
      const created = new Set(document.nodes.filter((node) => !beforeIds.has(node.id)).map((node) => node.id));
      sanitizeTemplateNodes(document, created, options);
      for (const edge of document.edges) if (created.has(edge.source) || created.has(edge.target)) {
        delete edge.authoredByDirectorNodeId;
        delete edge.directorRevision;
        markDirectorEdge(edge, options);
      }
      continue;
    }
    if (op.op === "add_board_column" || op.op === "rename_board_column") {
      const board = document.nodes.find((node) => node.id === resolve(op.nodeId));
      if (!board || board.kind !== "board") throw new Error("目标节点不是看板");
      board.columns ??= [];
      if (op.op === "add_board_column") {
        if (board.columns.some((column) => column.id === op.columnId)) throw new Error(`看板列 ID 重复：${op.columnId}`);
        const column = { id: op.columnId ?? allocateId(), name: op.name, cards: [], ...(op.role ? { role: op.role } : {}), ...(op.color ? { color: op.color } : {}) };
        const index = op.afterColumnId ? board.columns.findIndex((item) => item.id === op.afterColumnId) + 1 : board.columns.length;
        board.columns.splice(index < 0 ? board.columns.length : index, 0, column);
      } else {
        const column = board.columns.find((item) => item.id === op.columnId);
        if (!column) throw new Error(`看板列不存在：${op.columnId}`);
        Object.assign(column, { ...(op.name !== undefined ? { name: op.name } : {}), ...(op.role !== undefined ? { role: op.role } : {}), ...(op.color !== undefined ? { color: op.color } : {}) });
      }
      board.text = board.columns.map((column) => `${column.name}: ${column.cards.length}`).join("\n");
      markDirectorNode(board, options, false);
    }
  }
  reconcileResolvedPorts(document);
  const reconciledLoops = reconcileLoopLimits(document.nodes, document.edges, document.loopLimits);
  if (reconciledLoops) document.loopLimits = reconciledLoops;
  else delete document.loopLimits;
  const beforeNodeIds = new Set(before.nodes.map((node) => node.id));
  const beforeEdgeIds = new Set(before.edges.map((edge) => edge.id));
  const afterNodeIds = new Set(document.nodes.map((node) => node.id));
  const afterEdgeIds = new Set(document.edges.map((edge) => edge.id));
  const updatedNodeIds = document.nodes.filter((node) => beforeNodeIds.has(node.id) && JSON.stringify(before.nodes.find((old) => old.id === node.id)) !== JSON.stringify(node)).map((node) => node.id);
  const updatedEdgeIds = document.edges.filter((edge) => beforeEdgeIds.has(edge.id) && JSON.stringify(before.edges.find((old) => old.id === edge.id)) !== JSON.stringify(edge)).map((edge) => edge.id);
  const beforeMessages = new Map((before.messageLinks ?? []).map(link => [link.id, link]));
  const afterMessages = new Map((document.messageLinks ?? []).map(link => [link.id, link]));
  const validation = validateDocument(document, { previous: before });
  return {
    document,
    idMap: Object.fromEntries(idMap),
    createdNodeIds: document.nodes.filter((node) => !beforeNodeIds.has(node.id)).map((node) => node.id),
    updatedNodeIds,
    deletedNodeIds: before.nodes.filter((node) => !afterNodeIds.has(node.id)).map((node) => node.id),
    createdEdgeIds: document.edges.filter((edge) => !beforeEdgeIds.has(edge.id)).map((edge) => edge.id),
    updatedEdgeIds,
    deletedEdgeIds: before.edges.filter((edge) => !afterEdgeIds.has(edge.id)).map((edge) => edge.id),
    createdMessageLinkIds: [...afterMessages.keys()].filter(id => !beforeMessages.has(id)),
    updatedMessageLinkIds: [...afterMessages.keys()].filter(id => beforeMessages.has(id) && !deepEqual(beforeMessages.get(id), afterMessages.get(id))),
    deletedMessageLinkIds: [...beforeMessages.keys()].filter(id => !afterMessages.has(id)),
    beforeMessageLinks: before.messageLinks ?? [],
    afterMessageLinks: document.messageLinks ?? [],
    beforeNodes: before.nodes,
    beforeEdges: before.edges,
    afterNodes: document.nodes,
    afterEdges: document.edges,
    validation,
  };
}

function applyPreviewOps(doc: FlowspaceDocument, ops: DocumentPatchOp[], errors: DocumentValidationIssue[], originalBoardIds = new Set<string>()): void {
  const idMap = new Map<string, string>();
  const resolve = (value: string | undefined, path: string): string | undefined => {
    if (value === undefined) return undefined;
    const resolved = idMap.get(value) ?? value;
    if (!doc.nodes.some((node) => node.id === resolved) && !doc.edges.some((edge) => edge.id === resolved) && !doc.messageLinks?.some(link => link.id === resolved)) {
      errors.push(issue("error", "unknown_ref", `引用不存在：${value}`, path));
      return undefined;
    }
    return resolved;
  };
  const edgeIds = new Set(doc.edges.map((edge) => edge.id));
  for (const [index, op] of ops.entries()) {
    const path = `ops[${index}]`;
    if (!op || typeof op !== "object" || !("op" in op)) {
      errors.push(issue("error", "invalid_op", "补丁操作必须包含 op", path));
      continue;
    }
    const textValues = Object.values(op as Record<string, unknown>).filter((value): value is string => typeof value === "string");
    if (textValues.some((value) => value.length > 8000)) errors.push(issue("error", "text_limit", "补丁文本字段不能超过 8000 个字符", path));
    if (op.op === "add_node") {
      if (!op.clientId.trim() || idMap.has(op.clientId) || doc.nodes.some((node) => node.id === op.clientId) || edgeIds.has(op.clientId)) {
        errors.push(issue("error", "duplicate_client_id", `临时 ID 重复：${op.clientId}`, `${path}.clientId`));
        continue;
      }
      const id = uid();
      idMap.set(op.clientId, id);
      const parentId = op.parentId === undefined ? undefined : resolve(op.parentId, `${path}.parentId`);
      const node = op.kind === "flow" && op.flowType
        ? newFlowNode(op.flowType, op.x ?? 0, op.y ?? 0)
        : newNode(op.kind, op.x ?? 0, op.y ?? 0, op.title);
      Object.assign(node, {
        id,
        title: op.title,
        ...(op.identityMode !== undefined ? { identityMode: op.identityMode } : {}),
        ...(op.maxCheckRounds !== undefined ? { maxCheckRounds: op.maxCheckRounds } : {}),
        parentId,
        ...(op.width !== undefined ? { width: op.width } : {}),
        ...(op.height !== undefined ? { height: op.height } : {}),
        ...(op.instruction !== undefined ? { instruction: op.instruction } : {}),
        ...(op.draft !== undefined ? { draft: op.draft } : op.instruction !== undefined ? { draft: op.instruction } : {}),
        ...(op.sessionOrigin !== undefined ? { sessionOrigin: { fork: resolve(op.sessionOrigin.fork, `${path}.sessionOrigin.fork`) ?? op.sessionOrigin.fork } } : {}),
        ...(op.text !== undefined ? { text: op.text } : {}),
        ...(op.config !== undefined ? { config: op.config } : {}),
        ...(op.columns !== undefined ? { columns: op.columns } : {}),
        ...(op.color !== undefined ? { color: op.color } : {}),
        ...(op.runMode !== undefined ? { runMode: op.runMode } : {}),
        ...(op.planMode !== undefined ? { planMode: op.planMode } : {}),
        ...(op.rerun !== undefined ? { rerun: op.rerun } : {}),
        ...(op.roleLabel !== undefined ? { roleLabel: op.roleLabel } : {}),
        ...(op.canvasRole !== undefined ? { canvasRole: op.canvasRole } : {}),
        ...(op.trustTier !== undefined ? { trustTier: op.trustTier } : {}),
        ...(op.canvasPolicy !== undefined ? { canvasPolicy: op.canvasPolicy } : {}),
        ...(op.staffOf !== undefined ? { staffOf: resolve(op.staffOf, `${path}.staffOf`) } : {}),
        ...(op.slotId !== undefined ? { slotId: op.slotId } : {}),
        ...(op.roleRef !== undefined ? { roleRef: op.roleRef } : {}),
        ...(op.teamModel !== undefined ? { teamModel: op.teamModel } : {}),
      });
      doc.nodes.push(node);
      continue;
    }
    if (op.op === "update_node") {
      const id = resolve(op.nodeId, `${path}.nodeId`);
      const node = id ? doc.nodes.find((item) => item.id === id) : undefined;
      if (!node) continue;
      if ("columns" in op.patch) {
        errors.push(issue("error", "board_columns_patch_forbidden", "不能通过 update_node 直接改写看板列", `${path}.patch.columns`));
      }
      const patch = { ...op.patch } as Record<string, unknown>;
      delete patch.columns;
      if (patch.parentId !== undefined) patch.parentId = resolve(String(patch.parentId), `${path}.patch.parentId`);
      if (patch.staffOf !== undefined) patch.staffOf = resolve(String(patch.staffOf), `${path}.patch.staffOf`);
      if (patch.sessionOrigin === null) {
        delete node.sessionOrigin;
        delete patch.sessionOrigin;
      } else if (patch.sessionOrigin && typeof patch.sessionOrigin === "object" && "fork" in patch.sessionOrigin) {
        const resolvedFork = resolve(String((patch.sessionOrigin as { fork: string }).fork), `${path}.patch.sessionOrigin.fork`);
        if (resolvedFork) patch.sessionOrigin = { fork: resolvedFork };
      }
      assignNodePatch(node, patch);
      continue;
    }
    if (op.op === "remove_node") {
      const id = resolve(op.nodeId, `${path}.nodeId`);
      if (!id) continue;
      const removed = new Set([id]);
      if (op.cascadeChildren) {
        let changed = true;
        while (changed) {
          changed = false;
          for (const node of doc.nodes) if (node.parentId && removed.has(node.parentId) && !removed.has(node.id)) {
            removed.add(node.id);
            changed = true;
          }
        }
      }
      doc.nodes = doc.nodes.filter((node) => !removed.has(node.id));
      doc.edges = doc.edges.filter((edge) => !removed.has(edge.source) && !removed.has(edge.target));
      if (doc.messageLinks) doc.messageLinks = doc.messageLinks.filter(link => !removed.has(link.a.nodeId) && !removed.has(link.b.nodeId));
      continue;
    }
    if (op.op === "move_to_group") {
      const groupId = resolve(op.groupId, `${path}.groupId`);
      const group = groupId ? doc.nodes.find((node) => node.id === groupId) : undefined;
      if (!group || group.kind !== "group") {
        errors.push(issue("error", "invalid_parent", `目标分组不存在：${op.groupId}`, `${path}.groupId`));
        continue;
      }
      for (const nodeRef of op.nodeIds) {
        const id = resolve(nodeRef, `${path}.nodeIds`);
        const node = id ? doc.nodes.find((item) => item.id === id) : undefined;
        if (!node || node.id === group.id) errors.push(issue("error", "unknown_ref", `节点不存在：${nodeRef}`, `${path}.nodeIds`));
        else node.parentId = group.id;
      }
      continue;
    }
    if (op.op === "group_nodes") {
      if (idMap.has(op.groupClientId) || doc.nodes.some((node) => node.id === op.groupClientId) || edgeIds.has(op.groupClientId)) {
        errors.push(issue("error", "duplicate_client_id", `临时 ID 重复：${op.groupClientId}`, `${path}.groupClientId`));
        continue;
      }
      const group = newNode("group", op.x ?? 0, op.y ?? 0, op.title ?? "新分组");
      group.id = uid();
      idMap.set(op.groupClientId, group.id);
      if (op.parentId !== undefined) group.parentId = resolve(op.parentId, `${path}.parentId`);
      if (op.width !== undefined) group.width = op.width;
      if (op.height !== undefined) group.height = op.height;
      doc.nodes.push(group);
      for (const nodeRef of op.nodeIds) {
        const id = resolve(nodeRef, `${path}.nodeIds`);
        const node = id ? doc.nodes.find((item) => item.id === id) : undefined;
        if (!node || node.id === group.id) errors.push(issue("error", "unknown_ref", `节点不存在：${nodeRef}`, `${path}.nodeIds`));
        else node.parentId = group.id;
      }
      continue;
    }
    if (op.op === "upsert_board_columns") {
      const id = resolve(op.nodeId, `${path}.nodeId`);
      const board = id ? doc.nodes.find((node) => node.id === id) : undefined;
       if (!board || board.kind !== "board") {
        errors.push(issue("error", "unknown_ref", `目标看板不存在：${op.nodeId}`, `${path}.nodeId`));
        continue;
      }
       if (originalBoardIds.has(board.id)) {
         errors.push(issue("error", "board_columns_patch_forbidden", "不能通过 upsert_board_columns 覆盖已有看板，请使用 add_board_column 或 rename_board_column", `${path}.nodeId`));
         continue;
       }
      board.columns = structuredClone(op.columns);
      board.text = board.columns.map((column) => `${column.name}: ${column.cards.length}`).join("\n");
      continue;
    }
    if (op.op === "add_edge") {
      const source = resolve(op.source, `${path}.source`);
      const target = resolve(op.target, `${path}.target`);
      if (!source || !target) continue;
      const id = op.clientId ? (idMap.get(op.clientId) ?? uid()) : uid();
      if (op.clientId) {
        if (idMap.has(op.clientId) || doc.nodes.some((node) => node.id === op.clientId) || edgeIds.has(op.clientId)) {
          errors.push(issue("error", "duplicate_client_id", `临时 ID 重复：${op.clientId}`, `${path}.clientId`));
          continue;
        }
        idMap.set(op.clientId, id);
      }
      const edge: FlowEdge = {
        ...newEdge(source, target, op.kind),
        id,
        ...(op.sourcePort !== undefined ? { sourcePort: op.sourcePort } : {}),
        ...(op.targetPort !== undefined ? { targetPort: op.targetPort } : {}),
      };
      if (edge.kind === "reference") {
        if (op.slot !== undefined) edge.slot = op.slot;
        if (op.slotOrder !== undefined) edge.slotOrder = op.slotOrder;
        if (op.slotLabel !== undefined) edge.slotLabel = op.slotLabel;
        if (op.slotPin !== undefined) edge.slotPin = op.slotPin;
        if (op.always !== undefined) edge.always = op.always;
        if (op.permission !== undefined) edge.permission = op.permission;
        if (op.ask !== undefined) edge.ask = op.ask;
        if (op.readOnlyOverride !== undefined) edge.readOnlyOverride = op.readOnlyOverride;
      } else if (edge.kind === "continuation") {
        if (op.mode !== undefined) edge.mode = op.mode;
        if (op.trigger !== undefined) edge.trigger = op.trigger;
        if (op.emitMode !== undefined) edge.emitMode = op.emitMode;
        const delivery = op.delivery ?? defaultDelivery(doc.nodes.find(node => node.id === target));
        if (delivery) edge.delivery = delivery;
        if (op.logic !== undefined) edge.logic = op.logic;
        if (op.agentReleasePolicy !== undefined) edge.agentReleasePolicy = op.agentReleasePolicy;
      } else if (edge.kind === "event") {
        if (op.event !== undefined) edge.event = op.event;
      }
      normalizeEdgeShape(edge);
      doc.edges.push(edge);
      const sourceNode = doc.nodes.find(node => node.id === source), targetNode = doc.nodes.find(node => node.id === target);
      if (edge.kind === "reference" && edge.slot === undefined && sourceNode && !isLoadoutNode(sourceNode) &&
          (targetNode?.kind === "agent" || isLoadoutNode(targetNode)))
        edge.slot = defaultSlotForSource(sourceNode, { port: connectionPort(sourceNode, "reference", "out", edge.sourcePort) });
      edgeIds.add(id);
      continue;
    }
    if (op.op === "update_edge") {
      const id = resolve(op.edgeId, `${path}.edgeId`);
      const edge = id ? doc.edges.find((item) => item.id === id) : undefined;
      if (edge) updatePatchedEdge(edge, op.patch);
      continue;
    }
    if (op.op === "remove_edge") {
      const id = resolve(op.edgeId, `${path}.edgeId`);
      if (id) doc.edges = doc.edges.filter((edge) => edge.id !== id);
      continue;
    }
    if (op.op === "set_loop_limit") {
      const resolvedIds = op.nodeIds.map((nid, i) => resolve(nid, `${path}.nodeIds[${i}]`)).filter((nid): nid is string => !!nid);
      if (resolvedIds.length) {
        const key = [...new Set(resolvedIds)].sort().join(",");
        (doc.loopLimits ??= {})[key] = Math.max(1, Math.trunc(op.maxRounds));
      }
      continue;
    }
    if (op.op === "add_message_link") {
      const a = resolve(op.a.nodeId, path + ".a.nodeId"), b = resolve(op.b.nodeId, path + ".b.nodeId");
      if (!a || !b) continue;
      const id = uid(); idMap.set(op.clientId, id);
      const { op: _op, clientId: _clientId, a: _a, b: _b, ...patch } = op;
      (doc.messageLinks ??= []).push(newMessageLink(id, { nodeId: a, portId: "message" }, { nodeId: b, portId: "message" }, patch));
      continue;
    }
    if (op.op === "update_message_link") {
      const id = resolve(op.messageLinkId, path + ".messageLinkId");
      const link = doc.messageLinks?.find(link => link.id === id);
      if (link) Object.assign(link, structuredClone(op.patch)); continue;
    }
    if (op.op === "remove_message_link") {
      const id = resolve(op.messageLinkId, path + ".messageLinkId");
      doc.messageLinks = (doc.messageLinks ?? []).filter(link => link.id !== id); continue;
    }
    if (op.op === "instantiate_template") {
      const template = doc.templates?.find((item) => item.id === op.templateId);
      if (!template) {
        errors.push(issue("error", "unknown_ref", `模板不存在：${op.templateId}`, `${path}.templateId`));
        continue;
      }
      const group = instantiateTemplate(doc, template, op.x ?? 0, op.y ?? 0, op.title ?? template.title);
      if (op.groupClientId) {
        if (idMap.has(op.groupClientId) || doc.nodes.some((node) => node.id === op.groupClientId) || edgeIds.has(op.groupClientId)) {
          errors.push(issue("error", "duplicate_client_id", `临时 ID 重复：${op.groupClientId}`, `${path}.groupClientId`));
        } else idMap.set(op.groupClientId, group.id);
      }
      continue;
    }
    if (op.op === "add_board_column" || op.op === "rename_board_column") {
      const id = resolve(op.nodeId, `${path}.nodeId`);
      const board = id ? doc.nodes.find((node) => node.id === id) : undefined;
      if (!board || board.kind !== "board") continue;
      board.columns ??= [];
      if (op.op === "add_board_column") {
        const columnId = op.columnId ?? uid();
        board.columns.push({ id: columnId, name: op.name, cards: [], ...(op.role ? { role: op.role } : {}), ...(op.color ? { color: op.color } : {}) });
      } else {
        const column = board.columns.find((item) => item.id === op.columnId);
        if (column) Object.assign(column, { ...(op.name !== undefined ? { name: op.name } : {}), ...(op.role !== undefined ? { role: op.role } : {}), ...(op.color !== undefined ? { color: op.color } : {}) });
      }
    }
  }
}

function addReachable(edges: FlowEdge[], start: string, seen: Set<string>): void {
  const pending = [start];
  while (pending.length) {
    const current = pending.pop()!;
    for (const edge of edges) {
      if (edge.source !== current || edge.kind === "reference" || seen.has(edge.target)) continue;
      seen.add(edge.target);
      pending.push(edge.target);
    }
  }
}

/** Collect every static document error and warning without stopping at the first issue. */
export function validateDocument(
  input: FlowspaceDocument,
  options: ValidateDocumentOptions = {},
): DocumentValidationResult {
  const errors: DocumentValidationIssue[] = [];
  const warnings: DocumentValidationIssue[] = [];
  const doc = structuredClone(input);
  if (options.ops && options.ops.length > 60) errors.push(issue("error", "ops_limit", "单次补丁最多包含 60 个操作", "ops"));
  if (options.ops?.length) {
    const parsed = z.array(documentPatchSchema).safeParse(options.ops.slice(0, 60));
    if (!parsed.success) errors.push(issue("error", "invalid_op", `补丁格式无效：${z.prettifyError(parsed.error)}`, "ops"));
    else applyPreviewOps(doc, parsed.data as DocumentPatchOp[], errors, new Set(input.nodes.filter((node) => node.kind === "board").map((node) => node.id)));
  }
  try { validateLoadouts(doc); } catch (error) { errors.push(issue("error", "invalid_loadout", String(error), "nodes")); }
  const nodesById = new Map<string, FlowNode>();
  const duplicateNodeIds = new Set<string>();
  for (const node of doc.nodes) {
    if (nodesById.has(node.id)) duplicateNodeIds.add(node.id);
    nodesById.set(node.id, node);
  }
  for (const id of duplicateNodeIds) errors.push(issue("error", "duplicate_node_id", `节点 ID 重复：${id}`, `nodes.${id}`));
  const edgeIds = new Set<string>();
  for (const edge of doc.edges) {
    if (edgeIds.has(edge.id)) errors.push(issue("error", "duplicate_edge_id", `连线 ID 重复：${edge.id}`, `edges.${edge.id}`));
    edgeIds.add(edge.id);
    if (!nodesById.has(edge.source)) errors.push(issue("error", "missing_endpoint", `连线来源不存在：${edge.source}`, `edges.${edge.id}.source`));
    if (!nodesById.has(edge.target)) errors.push(issue("error", "missing_endpoint", `连线目标不存在：${edge.target}`, `edges.${edge.id}.target`));
  }
  const sessions = new Map<string, string>();
  for (const node of doc.nodes) {
    if (node.sessionId) {
      const previous = sessions.get(node.sessionId);
      if (previous) errors.push(issue("error", "duplicate_session_id", `会话同时绑定多个 Agent：${node.sessionId}`, `nodes.${node.id}.sessionId`));
      sessions.set(node.sessionId, node.id);
    }
    if (node.kind !== "agent" && (node.canvasRole !== undefined || node.trustTier !== undefined || node.canvasPolicy !== undefined)) {
      errors.push(issue("error", "control_role_kind", "画布控制角色、信任档位与策略只能用于 Agent 节点", `nodes.${node.id}`));
    }
    if (node.kind !== "agent" && (node.identityMode !== undefined || node.maxCheckRounds !== undefined))
      errors.push(issue("error", "agent_slot_kind", "身份模式与收尾检查次数只能用于 Agent 节点", `nodes.${node.id}`));
    if (node.sessionOrigin) {
      const forkSource = nodesById.get(node.sessionOrigin.fork);
      if (node.kind !== "agent" || !forkSource || forkSource.kind !== "agent" || forkSource.id === node.id) {
        errors.push(issue("error", "invalid_session_origin", "会话来源分叉只能用于 Agent 节点且必须指向另一个存在的 Agent 节点", `nodes.${node.id}.sessionOrigin`));
      }
    }
    if (node.parentId) {
      const parent = nodesById.get(node.parentId);
      if (!parent || parent.kind !== "group" || parent.id === node.id) errors.push(issue("error", "invalid_parent", `节点分组无效：${node.parentId}`, `nodes.${node.id}.parentId`));
      let depth = 0;
      let current = parent;
      const ancestors = new Set<string>();
      while (current?.parentId && depth < 10) {
        if (ancestors.has(current.id)) {
          errors.push(issue("error", "invalid_parent", "分组层级存在循环", `nodes.${node.id}.parentId`));
          break;
        }
        ancestors.add(current.id);
        depth++;
        current = nodesById.get(current.parentId);
      }
      if (depth > 1 || (depth === 1 && node.kind === "group")) errors.push(issue("error", "group_depth", "分组最多支持两层嵌套", `nodes.${node.id}.parentId`));
    }
    if (node.fanout) {
      const fan = nodesById.get(node.fanout.fanId);
      const merge = nodesById.get(node.fanout.mergeId);
      if (node.kind !== "group" || !fan || !merge || fan.flowType !== "flowspace/fanout" || merge.flowType !== "flowspace/merge-sort" || fan.parentId !== node.id || merge.parentId !== node.id) {
        errors.push(issue("error", "invalid_fanout", "扇出分组缺少合法的 fan/merge 节点", `nodes.${node.id}.fanout`));
      }
    }
    if (node.generatedBy && (!node.itemKey || (!node.masterNodeId && !node.overridden) || node.laneIndex === undefined || nodesById.get(node.generatedBy)?.flowType !== "flowspace/fanout")) {
      errors.push(issue("error", "invalid_lane", "泳道节点缺少条目、母版或扇出来源", `nodes.${node.id}`));
    }
    if (node.kind === "flow") {
      const descriptor = descriptorOf(node.flowType);
      if (!descriptor) {
        errors.push(issue("error", "invalid_flow_type", `没有找到流程节点描述符：${node.flowType ?? ""}`, `nodes.${node.id}.flowType`));
      } else {
        if ((node.configVersion ?? 1) > descriptor.version) errors.push(issue("error", "invalid_config_version", `${node.title}：配置版本高于已安装描述符`, `nodes.${node.id}.configVersion`));
        const parsed = descriptor.configSchema.safeParse(node.config ?? descriptor.defaultConfig);
        if (!parsed.success) {
          errors.push(issue("error", "invalid_flow_config", `${node.title}：节点配置无效`, `nodes.${node.id}.config`));
          if (descriptor.family === "exec") warnings.push(issue("warning", "exec_config_missing", `操作节点「${node.title}」缺少必填参数`, `nodes.${node.id}.config`));
        }
      }
    }
    if (node.teamRef && node.teamConfig) errors.push(issue("error", "team_config_conflict", "团队引用与画布内编制不能同时存在", `nodes.${node.id}`));
    if (node.staffOf !== undefined) {
      if (node.kind !== "role" || nodesById.get(node.staffOf)?.kind !== "agent") errors.push(issue("error", "invalid_staffing", "岗位只能接入 Agent 团队", `nodes.${node.id}.staffOf`));
    }
    if (node.kind === "board") {
      const ids = new Set<string>();
      for (const column of node.columns ?? []) {
        if (!column.name.trim()) errors.push(issue("error", "empty_board_column", "看板列名称不能为空", `nodes.${node.id}.columns`));
        if (ids.has(column.id)) errors.push(issue("error", "duplicate_board_column", `看板列 ID 重复：${column.id}`, `nodes.${node.id}.columns`));
        ids.add(column.id);
      }
    }
  }
  const staffSlots = new Map<string, Set<string>>();
  for (const node of doc.nodes) if (node.staffOf && node.slotId) {
    const slots = staffSlots.get(node.staffOf) ?? new Set<string>();
    if (slots.has(node.slotId)) errors.push(issue("error", "duplicate_staff_slot", `同一团队的岗位名重复：${node.slotId}`, `nodes.${node.id}.slotId`));
    slots.add(node.slotId);
    staffSlots.set(node.staffOf, slots);
  }
  for (const edge of doc.edges) {
    const source = nodesById.get(edge.source);
    const target = nodesById.get(edge.target);
    let result: ReturnType<typeof canConnect>;
    try {
      result = canConnect({ ...edge, source, target, edges: doc.edges, edgeId: edge.id });
    } catch {
      errors.push(issue("error", "invalid_flow_config", "连线端点的流程节点配置无效", `edges.${edge.id}`));
      continue;
    }
    if (!result.ok) {
      errors.push(issue("error", result.reason, `连线无效：${edge.source} → ${edge.target}`, `edges.${edge.id}`));
      continue;
    }
    if (edge.kind === "event") {
      const seen = new Set<string>([edge.target]);
      addReachable(doc.edges, edge.target, seen);
      if ((target?.kind === "agent" || seen.has(edge.source) || hasStreamingEvents(edge.event)) && !edge.event?.cooldownMs) errors.push(issue("error", "event_cooldown", "高频事件、发往 Agent 或构成环路的事件线需要冷却时间", `edges.${edge.id}.event.cooldownMs`));
      if (seen.has(edge.source) && !edge.event?.maxTimes) errors.push(issue("error", "event_loop_limit", "事件环路需要次数上限", `edges.${edge.id}.event.maxTimes`));
    }
    if (edge.kind === "continuation" && edge.emitMode && (!source || !target || !supportsEmission(source, target, edge.targetPort))) errors.push(issue("error", "invalid_emit_mode", "该连线不支持选择产出时机", `edges.${edge.id}.emitMode`));
    if (edge.kind === "continuation" && edge.emitMode === "stream" && target && !canStreamTo(target, edge.targetPort)) errors.push(issue("error", "invalid_stream_mode", "随出随发需要扇出、合并分拣或数据节点", `edges.${edge.id}.emitMode`));
  }
  for (const node of doc.nodes) {
    if (!isBuiltinTrigger(node)) continue;
    const parsed = triggerConfig.safeParse(node.config ?? {});
    if (!parsed.success) {
      errors.push(issue("error", "invalid_trigger", `触发器「${node.title}」配置无效`, `nodes.${node.id}.config`));
      continue;
    }
    if (node.trigger?.enabled && ["cron", "rrule"].includes(parsed.data.mode) && !parsed.data.schedule.trim()) {
      errors.push(issue("error", "invalid_trigger", `触发器「${node.title}」缺少计划表达式`, `nodes.${node.id}.config.schedule`));
    }
    if (parsed.data.match && parsed.data.mode === "terminal") {
      try { new RegExp(parsed.data.match, "u"); } catch (error) {
        errors.push(issue("error", "invalid_trigger", error instanceof Error ? error.message : String(error), `nodes.${node.id}.config.match`));
      }
    }
  }

  const incoming = new Map<string, number>();
  const outgoing = new Map<string, number>();
  for (const node of doc.nodes) { incoming.set(node.id, 0); outgoing.set(node.id, 0); }
  for (const edge of doc.edges) {
    incoming.set(edge.target, (incoming.get(edge.target) ?? 0) + 1);
    outgoing.set(edge.source, (outgoing.get(edge.source) ?? 0) + 1);
  }
  for (const node of doc.nodes) {
    const taskEmpty = node.kind === "agent" && !node.instruction.trim() && !node.draft.trim();
    if (taskEmpty && node.canvasRole !== "director") warnings.push(issue("warning", "empty_agent_task", `Agent「${node.title}」没有任务内容`, `nodes.${node.id}`));
    if (isExecutable(node) && node.canvasRole !== "director" && !isTriggerNode(node) && (incoming.get(node.id) ?? 0) === 0 && (outgoing.get(node.id) ?? 0) === 0) warnings.push(issue("warning", "orphan_node", `可执行节点「${node.title}」没有任何连线`, `nodes.${node.id}`));
    if (hasSideEffects(node) && node.agentAuthored) warnings.push(issue("warning", "agent_authored_operation", `操作节点「${node.title}」首次执行需要确认`, `nodes.${node.id}`));
    if (isTriggerNode(node) && node.trigger?.enabled === false) warnings.push(issue("warning", "disabled_trigger", `触发器「${node.title}」当前已停用`, `nodes.${node.id}`));
    if (descriptorOf(node.flowType)?.family === "logic" && nodeCapabilities(node).emitsStatusEvents) {
      for (const port of portsOf(node).filter((item) => item.direction === "out" && item.role === "continuation")) {
        if (!doc.edges.some((edge) => edge.source === node.id && edge.sourcePort === port.id)) warnings.push(issue("warning", "dead_branch", `分支出口「${port.id}」没有连线`, `nodes.${node.id}.ports.${port.id}`));
      }
    }
    if (node.kind === "file" && !node.text.trim()) warnings.push(issue("warning", "invalid_reference_scope", `文件引用「${node.title}」没有路径`, `nodes.${node.id}.text`));
    if (node.kind === "board" && !(node.columns ?? []).some((column) => column.cards.length)) warnings.push(issue("warning", "invalid_reference_scope", `看板「${node.title}」为空`, `nodes.${node.id}.columns`));
  }
  for (const node of doc.nodes) if (node.canvasPolicy?.scope?.ids) {
    const known = new Set(doc.nodes.map((item) => item.id));
    if (node.canvasPolicy.scope.ids.some((id) => !known.has(id))) warnings.push(issue("warning", "invalid_reference_scope", `控制范围包含不存在的节点`, `nodes.${node.id}.canvasPolicy.scope.ids`));
  }
  for (const cycle of cyclesOf(doc.nodes, doc.edges, doc.loopLimits)) {
    const component = new Set(cycle.nodeIds);
    if (cycle.maxRounds > 10 || !doc.edges.some((edge) => component.has(edge.source) && !component.has(edge.target) && edge.kind !== "reference")) {
      warnings.push(issue("warning", "high_risk_cycle", `流程循环可能没有安全出口`, `nodes.${cycle.key}`));
    }
  }

  const messageIds = new Set<string>();
  for (const link of doc.messageLinks ?? []) {
    if (messageIds.has(link.id)) errors.push(issue("error", "duplicate_message_link_id", "消息线 ID 重复", "messageLinks." + link.id));
    messageIds.add(link.id);
    const match = canLinkMessage(doc, link.a, link.b, { direction: link.direction, excludeLinkId: link.id });
    if (match.ok) continue;
    const prior = options.previous?.messageLinks?.find(entry => entry.id === link.id);
    const unchanged = prior && deepEqual(prior, link) && [link.a.nodeId, link.b.nodeId].every(id =>
      deepEqual(doc.nodes.find(node => node.id === id), options.previous?.nodes.find(node => node.id === id)));
    (unchanged ? warnings : errors).push(issue(unchanged ? "warning" : "error", match.reason, "消息线端点或方向无效", "messageLinks." + link.id));
  }

  if (options.previous) {
    const priorNodes = new Map(options.previous.nodes.map(node => [node.id, node]));
    const priorEdges = new Map(options.previous.edges.map(edge => [edge.id, edge]));
    const custom = isCustomFlowNode;
    const unchangedNode = (id: string) => deepEqual(nodesById.get(id), priorNodes.get(id));
    const nodeProblems = new Set(["invalid_flow_type", "invalid_flow_config", "invalid_config_version"]);
    const edgeProblems = new Set(["invalid_flow_config", "flow_invalid_input", "flow_invalid_output", "flow_type_mismatch",
      "flow_tool_agent_only", "flow_check_agent_only", "flow_port_occupied", "flow_single_value_port", "flow_invalid_fork", "flow_invalid_permission", "flow_invalid_delivery",
      "flow_evt_target", "flow_evt_model", "event_cooldown", "event_loop_limit", "invalid_emit_mode", "invalid_stream_mode",
      "flow_continuation_event_conflict",
      "flow_slot_agent_reference", "flow_slot_untrusted", "flow_slot_port_purpose",
      "flow_slot_requires_tool", "flow_slot_requires_check", "flow_slot_requires_skill", "flow_slot_requires_text"]);
    for (let index = errors.length - 1; index >= 0; index--) {
      const problem = errors[index];
      const node = doc.nodes.find(node => problem.path === `nodes.${node.id}` || problem.path?.startsWith(`nodes.${node.id}.`));
      const edge = doc.edges.find(edge => problem.path === `edges.${edge.id}` || problem.path?.startsWith(`edges.${edge.id}.`));
      const source = edge && nodesById.get(edge.source), target = edge && nodesById.get(edge.target);
      const existingNode = node && nodeProblems.has(problem.code) && custom(node) && unchangedNode(node.id);
      const existingEdge = edge && edgeProblems.has(problem.code) && deepEqual(edge, priorEdges.get(edge.id)) &&
        unchangedNode(edge.source) && unchangedNode(edge.target) && (problem.code === "flow_continuation_event_conflict" ||
          custom(source) || custom(target) || target?.flowType === "flowspace/script" ||
          edge.kind === "reference" && isOperation(source?.flowType) && target?.kind !== "agent" && !isLoadoutNode(target));
      if (existingNode || existingEdge) {
        errors.splice(index, 1);
        warnings.push({ ...problem, severity: "warning" });
      }
    }
  }
  const validateNestedGraph = (graph: { nodes: FlowNode[]; edges: FlowEdge[]; loopLimits?: Record<string, number>; messageLinks?: MessageLink[] }, prefix: string,
    previous?: { nodes: FlowNode[]; edges: FlowEdge[]; loopLimits?: Record<string, number>; messageLinks?: MessageLink[] }) => {
    const nested = validateDocument({
      version: 1,
      id: "main",
      title: "nested",
      nodes: graph.nodes,
      edges: graph.edges,
      ...(graph.loopLimits ? { loopLimits: graph.loopLimits } : {}),
      messageLinks: graph.messageLinks,
      viewport: { x: 0, y: 0, zoom: 1 },
      settings: doc.settings,
    }, { previous: previous && { ...doc, ...previous, templates: undefined, snapshots: undefined } });
    errors.push(...nested.errors.map((item) => ({ ...item, path: item.path ? `${prefix}.${item.path}` : prefix })));
    warnings.push(...nested.warnings.map((item) => ({ ...item, path: item.path ? `${prefix}.${item.path}` : prefix })));
  };
  for (const [index, template] of (doc.templates ?? []).entries())
    validateNestedGraph(template, `templates[${index}]`, options.previous?.templates?.find(item => item.id === template.id));
  for (const [index, snapshot] of (doc.snapshots ?? []).entries())
    validateNestedGraph(snapshot, `snapshots[${index}]`, options.previous?.snapshots?.find(item => item.id === snapshot.id));

  const healthScore = Math.max(0, Math.min(100, 100 - errors.length * 10 - warnings.length * 3));
  return { ok: errors.length === 0, errors, warnings, healthScore };
}

export interface DocumentDiffApproval {
  code: string;
  message: string;
  path?: string;
}

export interface DocumentDiffClassification {
  ok: boolean;
  hardErrors: DocumentValidationIssue[];
  errors: DocumentValidationIssue[];
  approvals: DocumentDiffApproval[];
  warnings: DocumentValidationIssue[];
  createdNodeIds: string[];
  updatedNodeIds: string[];
  deletedNodeIds: string[];
  createdEdgeIds: string[];
  updatedEdgeIds: string[];
  deletedEdgeIds: string[];
  createdMessageLinkIds: string[];
  updatedMessageLinkIds: string[];
  deletedMessageLinkIds: string[];
  requiresApproval: boolean;
}

function scopeContains(actor: FlowNode, id: string, doc: FlowspaceDocument): boolean {
  const scope = actor.canvasPolicy?.scope;
  if (!scope || scope.kind === "canvas") return true;
  if (scope.ids?.includes(id)) return true;
  if (scope.kind === "groups") {
    return scope.ids?.some((groupId) => groupId === id || groupDescendants(doc, groupId).includes(id)) ?? false;
  }
  return false;
}

function isActiveRun(id: string, activeRunNodes: FlowNode[] | Set<string>): boolean {
  return activeRunNodes instanceof Set ? activeRunNodes.has(id) : activeRunNodes.some((node) => node.id === id);
}

function policyRank(mode: AgentHumanPolicy | undefined): number {
  return mode === "human-only" ? 2 : mode === "confirm" ? 1 : 0;
}

function policyIsWeaker(
  before: CanvasControlPolicy | undefined,
  after: CanvasControlPolicy | undefined,
  defaults: CanvasControlPolicy & { mode?: AgentHumanPolicy; allowedNodeIds?: string[] } = {},
): boolean {
  if (!before && !after) return false;
  if (before && !after) return true;
  const prior = { ...defaults, ...(before ?? {}) };
  const next = { ...defaults, ...(after ?? {}) };
  const beforeMode = (prior as CanvasControlPolicy & { mode?: AgentHumanPolicy }).mode ?? prior.humanHandling;
  const afterMode = (next as CanvasControlPolicy & { mode?: AgentHumanPolicy }).mode ?? next.humanHandling;
  if (policyRank(afterMode) < policyRank(beforeMode)) return true;
  if (policyRank(next.humanHandling) < policyRank(prior.humanHandling)) return true;
  if (policyRank(next.releaseHandling) < policyRank(prior.releaseHandling)) return true;
  const beforeActions = prior.allowedActions;
  const afterActions = next.allowedActions;
  if (beforeActions && (!afterActions || beforeActions.some((action) => !afterActions.includes(action)))) return true;
  const beforeAllowedNodeIds = (prior as CanvasControlPolicy & { allowedNodeIds?: string[] }).allowedNodeIds;
  const afterAllowedNodeIds = (next as CanvasControlPolicy & { allowedNodeIds?: string[] }).allowedNodeIds;
  if (beforeAllowedNodeIds?.length && (!afterAllowedNodeIds || afterAllowedNodeIds.some((id) => !beforeAllowedNodeIds.includes(id)) ||
      beforeAllowedNodeIds.some((id) => !afterAllowedNodeIds.includes(id)))) return true;
  const beforeScope = prior.scope;
  const afterScope = next.scope;
  if (beforeScope && afterScope) {
    const scopeRank = (kind: "canvas" | "groups" | "nodes") => kind === "canvas" ? 3 : kind === "groups" ? 2 : 1;
    if (scopeRank(afterScope.kind) > scopeRank(beforeScope.kind)) return true;
    if (beforeScope.kind === afterScope.kind && beforeScope.ids) {
      if (!afterScope.ids || afterScope.ids.some((id) => !beforeScope.ids!.includes(id))) return true;
    }
  }
  for (const [key, value] of Object.entries(prior.limits ?? {})) {
    const nextValue = (next.limits as Record<string, number | undefined> | undefined)?.[key];
    if (typeof value === "number" && typeof nextValue === "number" && nextValue > value) return true;
  }
  return false;
}

function effectivePolicyIsWeaker(before: FlowNode, after: FlowNode, beforeDoc: FlowspaceDocument, afterDoc: FlowspaceDocument): boolean {
  const prior = resolveEffectivePolicy(before, beforeDoc.settings.agentControl);
  const next = resolveEffectivePolicy(after, afterDoc.settings.agentControl);
  if (prior.allowedActions.some((action) => !next.allowedActions.includes(action))) return true;
  if (next.allowedActions.some((action) => !prior.allowedActions.includes(action))) return true;
  if (policyRank(next.humanHandling) < policyRank(prior.humanHandling) || policyRank(next.releaseHandling) < policyRank(prior.releaseHandling)) return true;
  const beforeVisible = resolveVisibleNodeIds(beforeDoc, prior, before.id);
  const afterVisible = resolveVisibleNodeIds(afterDoc, next, after.id);
  if ([...afterVisible].some((id) => !beforeVisible.has(id))) return true;
  for (const key of Object.keys(prior.limits) as Array<keyof typeof prior.limits>) {
    if (next.limits[key] > prior.limits[key]) return true;
  }
  return false;
}

function controlPolicyWithinActor(actorPolicy: ReturnType<typeof resolveEffectivePolicy>, effective: ReturnType<typeof resolveEffectivePolicy>, targetDoc: FlowspaceDocument): boolean {
  if (effective.allowedActions.some((action) => !actorPolicy.allowedActions.includes(action))) return false;
  const scopeRank = (kind: "canvas" | "groups" | "nodes") => kind === "canvas" ? 3 : kind === "groups" ? 2 : 1;
  if (scopeRank(effective.scope.kind) > scopeRank(actorPolicy.scope.kind)) return false;
  if (policyRank(effective.humanHandling) < policyRank(actorPolicy.humanHandling) || policyRank(effective.releaseHandling) < policyRank(actorPolicy.releaseHandling)) return false;
  if ([...resolveVisibleNodeIds(targetDoc, effective)].some((id) => !resolveVisibleNodeIds(targetDoc, actorPolicy).has(id))) return false;
  for (const key of Object.keys(actorPolicy.limits) as Array<keyof typeof actorPolicy.limits>) {
    if (effective.limits[key] > actorPolicy.limits[key]) return false;
  }
  return true;
}

function isContainerNode(node: FlowNode | undefined): boolean {
  return !!node && (nodeCapabilities(node).writableContainer === true || node.kind === "changes");
}

function isExecNode(node: FlowNode | undefined): boolean {
  return !!node && hasSideEffects(node);
}

/** Scan the final document diff for stage-2 hard boundaries and native approvals. */
export function classifyDocumentDiff(
  beforeDoc: FlowspaceDocument,
  afterDoc: FlowspaceDocument,
  actorNode: FlowNode,
  activeRunNodes: FlowNode[] | Set<string> = new Set(),
  phaseLimit: "add_only" | "collaborate" | "full" = "add_only",
): DocumentDiffClassification {
  const hardErrors: DocumentValidationIssue[] = [];
  const approvals: DocumentDiffApproval[] = [];
  const beforeNodes = new Map(beforeDoc.nodes.map((node) => [node.id, node]));
  const afterNodes = new Map(afterDoc.nodes.map((node) => [node.id, node]));
  const beforeEdges = new Map(beforeDoc.edges.map((edge) => [edge.id, edge]));
  const afterEdges = new Map(afterDoc.edges.map((edge) => [edge.id, edge]));
  const createdNodeIds = [...afterNodes.keys()].filter((id) => !beforeNodes.has(id));
  const updatedNodeIds = [...afterNodes.keys()].filter((id) => beforeNodes.has(id) && JSON.stringify(beforeNodes.get(id)) !== JSON.stringify(afterNodes.get(id)));
  const deletedNodeIds = [...beforeNodes.keys()].filter((id) => !afterNodes.has(id));
  const createdEdgeIds = [...afterEdges.keys()].filter((id) => !beforeEdges.has(id));
  const updatedEdgeIds = [...afterEdges.keys()].filter((id) => beforeEdges.has(id) && JSON.stringify(beforeEdges.get(id)) !== JSON.stringify(afterEdges.get(id)));
  const deletedEdgeIds = [...beforeEdges.keys()].filter((id) => !afterEdges.has(id));
  const beforeMessageLinks = new Map((beforeDoc.messageLinks ?? []).map(link => [link.id, link]));
  const afterMessageLinks = new Map((afterDoc.messageLinks ?? []).map(link => [link.id, link]));
  const createdMessageLinkIds = [...afterMessageLinks.keys()].filter(id => !beforeMessageLinks.has(id));
  const updatedMessageLinkIds = [...afterMessageLinks.keys()].filter(id => beforeMessageLinks.has(id) && !deepEqual(beforeMessageLinks.get(id), afterMessageLinks.get(id)));
  const deletedMessageLinkIds = [...beforeMessageLinks.keys()].filter(id => !afterMessageLinks.has(id));
  const owned = (node: FlowNode | undefined) => node?.authoredByDirectorNodeId === actorNode.id;
  const ownedEdge = (edge: FlowEdge | undefined) => edge?.authoredByDirectorNodeId === actorNode.id;
  const actorPolicy = resolveEffectivePolicy(actorNode, beforeDoc.settings.agentControl);
  const hard = (code: string, message: string, path?: string) => hardErrors.push(issue("error", code, message, path));
  const approve = (code: string, message: string, path?: string) => approvals.push({ code, message, ...(path ? { path } : {}) });
  const slotRisk = (edge: FlowEdge, graphNodes: Map<string, FlowNode>) => {
    const source = graphNodes.get(edge.source), target = graphNodes.get(edge.target);
    if (!source || edge.kind !== "reference" || target?.kind !== "agent" && !isLoadoutNode(target)) return false;
    return ["identity", "skill", "prompt", "check", "tool"].includes(effectiveReferenceSlot(source, edge));
  };

  for (const id of [...createdNodeIds, ...updatedNodeIds]) {
    const after = afterNodes.get(id)!;
    if (after.identityMode === "exclusive" && beforeNodes.get(id)?.identityMode !== "exclusive")
      hard("agent_identity_exclusive_forbidden", "导演不能启用独占身份模式", `nodes.${id}.identityMode`);
  }

  if (!afterNodes.has(actorNode.id)) hard("director_self_delete", "不能删除导演自身", `nodes.${actorNode.id}`);
  for (const id of [...updatedNodeIds, ...deletedNodeIds]) {
    if (!scopeContains(actorNode, id, beforeDoc)) hard("scope_exceeded", `变更超出导演授权范围：${id}`, `nodes.${id}`);
  }
  for (const id of updatedNodeIds) {
    if (!scopeContains(actorNode, id, afterDoc)) hard("scope_exceeded", `变更将节点移出导演授权范围：${id}`, `nodes.${id}`);
  }
  for (const id of [...updatedEdgeIds, ...deletedEdgeIds]) {
    const beforeEdge = beforeEdges.get(id);
    if (beforeEdge && (!scopeContains(actorNode, beforeEdge.source, beforeDoc) || !scopeContains(actorNode, beforeEdge.target, beforeDoc))) {
      hard("scope_exceeded", `连线端点超出导演授权范围：${beforeEdge.source} → ${beforeEdge.target}`, `edges.${id}`);
    }
    const afterEdge = afterEdges.get(id);
    if (afterEdge && (!scopeContains(actorNode, afterEdge.source, afterDoc) || !scopeContains(actorNode, afterEdge.target, afterDoc))) {
      hard("scope_exceeded", `连线端点超出导演授权范围：${afterEdge.source} → ${afterEdge.target}`, `edges.${id}`);
    }
  }
  if (phaseLimit === "add_only") {
    for (const id of [...updatedNodeIds, ...deletedNodeIds]) if (beforeNodes.has(id) && id !== actorNode.id && !owned(beforeNodes.get(id))) hard("existing_node_edit_forbidden", "阶段 2 只能编辑本导演自建节点", `nodes.${id}`);
    for (const id of [...updatedEdgeIds, ...deletedEdgeIds]) if (beforeEdges.has(id) && (!beforeEdges.get(id)?.authoredByDirectorNodeId || beforeEdges.get(id)!.authoredByDirectorNodeId !== actorNode.id)) hard("existing_edge_edit_forbidden", "阶段 2 不能修改或删除已有连线", `edges.${id}`);
  }
  if (phaseLimit === "collaborate") {
    for (const id of [...updatedNodeIds, ...deletedNodeIds]) {
      if (beforeNodes.has(id) && id !== actorNode.id && !owned(beforeNodes.get(id))) approve("collaborate_existing_edit", "协作档修改或删除非导演自建元素需要确认", `nodes.${id}`);
    }
    for (const id of [...updatedEdgeIds, ...deletedEdgeIds]) {
      if (beforeEdges.has(id) && !ownedEdge(beforeEdges.get(id))) approve("collaborate_existing_edit", "协作档修改或删除非导演自建连线需要确认", `edges.${id}`);
    }
  }
  for (const id of updatedNodeIds) {
    const before = beforeNodes.get(id)!;
    const after = afterNodes.get(id)!;
    if (before.kind === "board" && JSON.stringify(before.columns ?? []) !== JSON.stringify(after.columns ?? [])) {
      const beforeColumns = new Map((before.columns ?? []).map((column) => [column.id, column]));
      const afterColumns = new Map((after.columns ?? []).map((column) => [column.id, column]));
      for (const [columnId, column] of beforeColumns) {
        const next = afterColumns.get(columnId);
        if (!next) {
          hard("board_columns_patch_forbidden", "不能删除已有看板列", `nodes.${id}.columns.${columnId}`);
          continue;
        }
        const nextCards = new Map(next.cards.map((card) => [card.id, card]));
        for (const card of column.cards) {
          const current = nextCards.get(card.id);
          if (!current || JSON.stringify(current) !== JSON.stringify(card)) {
            hard("board_columns_patch_forbidden", "不能修改或丢失已有看板卡片", `nodes.${id}.columns.${columnId}.cards.${card.id}`);
          }
        }
      }
    }
    if (id === actorNode.id && (before.canvasRole !== after.canvasRole || before.trustTier !== after.trustTier || JSON.stringify(before.canvasPolicy) !== JSON.stringify(after.canvasPolicy))) hard("director_policy_edit", "不能修改导演自身权限", `nodes.${id}`);
    if (isActiveRun(id, activeRunNodes)) {
      if (phaseLimit !== "add_only") approve("active_run_edit", `修改运行中节点「${after.title}」会影响尚未执行下游的节点指令与 planMode，需要确认`, `nodes.${id}`);
      else hard("running_node_edit_forbidden", "不能编辑已绑定或执行过的节点", `nodes.${id}`);
    }
    if (before.planMode && after.planMode === false) approve("disable_plan_mode", `关闭节点「${after.title}」的计划模式需要确认`, `nodes.${id}.planMode`);
    if (before.canvasToolsOnly && after.canvasToolsOnly === false) approve("disable_canvas_tools_only", `关闭节点「${after.title}」的画布工具限制需要确认`, `nodes.${id}.canvasToolsOnly`);
    const beforeTier = before.trustTier ?? "collaborate";
    const afterTier = after.trustTier ?? "collaborate";
    const tierUpgrade = (beforeTier === "observe" && (afterTier === "collaborate" || afterTier === "autonomous")) || (beforeTier === "collaborate" && afterTier === "autonomous");
    if (id !== actorNode.id && after.canvasRole && ((before.canvasRole !== after.canvasRole) || tierUpgrade)) approve("control_role_change", `为节点「${after.title}」设置或提升画布控制角色需要确认`, `nodes.${id}.canvasRole`);
    if (effectivePolicyIsWeaker(before, after, beforeDoc, afterDoc)) approve("weaken_control_policy", `弱化节点「${after.title}」的画布权限需要确认`, `nodes.${id}.canvasPolicy`);
    const beforeAgentPolicy = before.config?.agentPolicy as CanvasControlPolicy | undefined;
    const afterAgentPolicy = after.config?.agentPolicy as CanvasControlPolicy | undefined;
    if (policyIsWeaker(beforeAgentPolicy, afterAgentPolicy, { humanHandling: "allow" })) approve("weaken_agent_policy", `弱化节点「${after.title}」的人工策略需要确认`, `nodes.${id}.config.agentPolicy`);
    if (after.canvasRole && after.id !== actorNode.id) {
      const effective = resolveEffectivePolicy(after, afterDoc.settings.agentControl);
      if (!controlPolicyWithinActor(actorPolicy, effective, afterDoc)) hard("control_role_escalation", `节点「${after.title}」的控制权限超出导演自身权限`, `nodes.${id}.canvasRole`);
      if (phaseLimit === "add_only") hard("control_role_edit_forbidden", "阶段 2 不允许设置或提权既有节点的控制角色", `nodes.${id}.canvasRole`);
    }
    if (after.canvasRole || after.canvasPolicy) {
      const effective = resolveEffectivePolicy({ ...after, canvasRole: after.canvasRole ?? before.canvasRole }, afterDoc.settings.agentControl);
      if (!controlPolicyWithinActor(actorPolicy, effective, afterDoc)) hard("control_role_escalation", `节点「${after.title}」的控制权限超出导演自身权限`, `nodes.${id}.canvasPolicy`);
    }
    if (after.staffOf && beforeNodes.get(after.staffOf)?.kind === "agent") hard("staff_existing_agent_forbidden", "不能让岗位接管已有 Agent 团队", `nodes.${id}.staffOf`);
    if (after.parentId && beforeNodes.get(after.parentId)?.fanout) hard("fanout_parent_forbidden", "不能把节点挂到已有扇出分组", `nodes.${id}.parentId`);
  }
  for (const id of deletedNodeIds) {
    const node = beforeNodes.get(id)!;
    if (isActiveRun(id, activeRunNodes)) {
      if (phaseLimit !== "add_only") approve("active_node_delete", `删除运行中节点「${node.title}」会影响尚未执行下游的节点指令与 planMode，需要确认`, `nodes.${id}`);
      else hard("active_node_delete_forbidden", `不能删除已绑定或执行过的节点「${node.title}」`, `nodes.${id}`);
    }
    if (node.sessionId) approve("bound_node_delete", `删除已绑定会话的节点「${node.title}」需要确认`, `nodes.${id}`);
    if (node.kind === "group" && beforeDoc.nodes.some((item) => item.parentId === id)) approve("non_empty_group_delete", `删除非空分组「${node.title}」需要确认`, `nodes.${id}`);
  }
  if (deletedNodeIds.length >= 3) approve("bulk_delete", "单批删除三个或更多节点需要确认", "nodes");
  for (const id of createdNodeIds) {
    const node = afterNodes.get(id)!;
    if (node.parentId && beforeNodes.has(node.parentId) && !scopeContains(actorNode, node.parentId, beforeDoc)) hard("scope_exceeded", `新节点的父分组超出导演授权范围：${node.parentId}`, `nodes.${id}.parentId`);
    if (!scopeContains(actorNode, id, afterDoc)) hard("scope_exceeded", `新节点超出导演授权范围：${id}`, `nodes.${id}`);
    if (node.parentId && beforeNodes.get(node.parentId)?.fanout) hard("fanout_parent_forbidden", "不能把新节点挂到已有扇出分组", `nodes.${id}.parentId`);
    if (node.staffOf && beforeNodes.has(node.staffOf) && beforeNodes.get(node.staffOf)!.kind === "agent") hard("staff_existing_agent_forbidden", "不能让岗位接管已有 Agent 团队", `nodes.${id}.staffOf`);
    if (node.canvasRole && node.id !== actorNode.id) {
      const effective = resolveEffectivePolicy(node, afterDoc.settings.agentControl);
      if (!controlPolicyWithinActor(actorPolicy, effective, afterDoc)) hard("control_role_escalation", `节点「${node.title}」的控制权限超出导演自身权限`, `nodes.${id}.canvasRole`);
      if (phaseLimit === "add_only") hard("control_role_create_forbidden", "阶段 2 不允许创建带控制角色的节点", `nodes.${id}.canvasRole`);
      else approve("control_role_change", `为节点「${node.title}」设置画布控制角色需要确认`, `nodes.${id}.canvasRole`);
    }
    if (node.canvasRole || node.canvasPolicy) {
      const effective = resolveEffectivePolicy(node, afterDoc.settings.agentControl);
      if (!controlPolicyWithinActor(actorPolicy, effective, afterDoc)) hard("control_role_escalation", `节点「${node.title}」的控制权限超出导演自身权限`, `nodes.${id}.canvasPolicy`);
    }
    if (node.trigger?.enabled === true) approve("enable_trigger", `启用触发器「${node.title}」需要确认`, `nodes.${id}.trigger.enabled`);
  }
  for (const id of updatedNodeIds) {
    const before = beforeNodes.get(id)!;
    const after = afterNodes.get(id)!;
    if (after.trigger?.enabled === true && before.trigger?.enabled !== true) approve("enable_trigger", `启用触发器「${after.title}」需要确认`, `nodes.${id}.trigger.enabled`);
    else if (after.trigger?.enabled === true && isTriggerNode(after) &&
      (DEFINITION_FIELDS.some((field) => !deepEqual(before[field], after[field])) || !deepEqual(before.trigger, after.trigger)))
      approve("enable_trigger", `修改已启用的触发器「${after.title}」需要确认`, `nodes.${id}`);
  }
  if (beforeDoc.settings.automaticTriggers !== true && afterDoc.settings.automaticTriggers === true) approve("enable_automatic_triggers", "开启自动触发需要确认", "settings.automaticTriggers");
  for (const id of createdEdgeIds) {
    const edge = afterEdges.get(id)!;
    if (!scopeContains(actorNode, edge.source, afterDoc)) hard("scope_exceeded", `连线来源超出导演授权范围：${edge.source}`, `edges.${id}.source`);
    if (!scopeContains(actorNode, edge.target, afterDoc)) hard("scope_exceeded", `连线目标超出导演授权范围：${edge.target}`, `edges.${id}.target`);
    if (phaseLimit === "add_only" && beforeNodes.has(edge.target) && !owned(beforeNodes.get(edge.target))) hard("existing_edge_target_forbidden", "阶段 2 新连线不能指向已有非导演自建节点", `edges.${id}.target`);
    if (phaseLimit === "collaborate" && beforeNodes.has(edge.target) && !owned(beforeNodes.get(edge.target))) approve("collaborate_edge_target", "协作档新增连线指向已有非导演自建节点需要确认", `edges.${id}.target`);
    const source = afterNodes.get(edge.source);
    const target = afterNodes.get(edge.target);
    if (edge.kind === "reference" && (isContainerNode(source) || isContainerNode(target)) && (edge.permission === "edit" || edge.permission === "advance" || edge.ask === false)) approve("container_reference", `引用容器「${source?.title ?? target?.title ?? edge.target}」的写入权限需要确认`, `edges.${id}`);
    if (isExecNode(source) || isExecNode(target)) approve("exec_reference", `引用执行节点需要确认`, `edges.${id}`);
    if (source && isAgentToolReference(source, edge)) approve("tool_reference", "引用节点工具需要确认", `edges.${id}`);
    if (slotRisk(edge, afterNodes)) approve("agent_slot", "为 Agent 挂载身份、技能、消息指令、能力或收尾检查需要确认", `edges.${id}`);
  }
  for (const id of updatedEdgeIds) {
    const before = beforeEdges.get(id)!;
    const after = afterEdges.get(id)!;
    const source = afterNodes.get(after.source);
    const target = afterNodes.get(after.target);
    if (policyIsWeaker(
      (before.kind === "continuation" ? before.agentReleasePolicy : undefined) as CanvasControlPolicy | undefined,
      (after.kind === "continuation" ? after.agentReleasePolicy : undefined) as CanvasControlPolicy | undefined,
      { releaseHandling: "confirm" },
    )) approve("weaken_release_policy", "弱化连线放行策略需要确认", `edges.${id}.agentReleasePolicy`);
    if (after.kind === "reference" && (isContainerNode(source) || isContainerNode(target)) && (after.permission === "edit" || after.permission === "advance" || after.ask === false)) approve("container_reference", `引用容器的写入权限需要确认`, `edges.${id}`);
    if (isExecNode(source) || isExecNode(target)) approve("exec_reference", "引用执行节点需要确认", `edges.${id}`);
    if (source && isAgentToolReference(source, after)) approve("tool_reference", "修改节点工具引用需要确认", `edges.${id}`);
    if (slotRisk(before, beforeNodes) || slotRisk(after, afterNodes))
      approve("agent_slot", "修改 Agent 身份、技能、消息指令、能力或收尾检查引用需要确认", `edges.${id}`);
  }
  if ((phaseLimit === "collaborate" || phaseLimit === "full") && (createdEdgeIds.length || updatedEdgeIds.length)) {
    const gated = new Set<string>();
    const gateSources = new Set<string>();
    for (const node of beforeDoc.nodes) {
      if (node.runMode === "confirm" || nodeCapabilities(node).needsHuman || isExecNode(node)) gateSources.add(node.id);
    }
    for (const edge of beforeDoc.edges) if (edge.kind === "continuation" && edge.trigger === "confirm") gateSources.add(edge.target);
    const queue = [...gateSources];
    while (queue.length) {
      const source = queue.shift()!;
      if (gated.has(source)) continue;
      gated.add(source);
      for (const edge of beforeDoc.edges) {
        if (edge.source === source && edge.kind !== "reference" && !gated.has(edge.target)) queue.push(edge.target);
      }
    }
    for (const id of createdEdgeIds) {
      const edge = afterEdges.get(id)!;
      if (edge.kind === "reference") continue;
      if (!beforeNodes.has(edge.target) || !gated.has(edge.target) || gated.has(edge.source)) continue;
      approve("gate_bypass", "新增连线接入既有门禁下游，需要确认以避免绕过人工或执行关卡", `edges.${id}`);
    }
  }
  for (const id of [...createdMessageLinkIds, ...updatedMessageLinkIds, ...deletedMessageLinkIds]) {
    const before = beforeMessageLinks.get(id), after = afterMessageLinks.get(id);
    if (before && (!scopeContains(actorNode, before.a.nodeId, beforeDoc) || !scopeContains(actorNode, before.b.nodeId, beforeDoc)) ||
        after && (!scopeContains(actorNode, after.a.nodeId, afterDoc) || !scopeContains(actorNode, after.b.nodeId, afterDoc)))
      hard("scope_exceeded", "消息线端点超出导演授权范围", "messageLinks." + id);
    if (before && before.authoredByDirectorNodeId !== actorNode.id) {
      if (phaseLimit === "add_only") hard("existing_message_link_edit_forbidden", "当前阶段不能修改已有消息线", "messageLinks." + id);
      if (phaseLimit === "collaborate") approve("collaborate_existing_edit", "修改非导演自建消息线需要确认", "messageLinks." + id);
    }
    if (!after) continue;
    if ((after.delivery.a.whenIdle === "wake" && before?.delivery.a.whenIdle !== "wake") ||
        (after.delivery.b.whenIdle === "wake" && before?.delivery.b.whenIdle !== "wake"))
      hard("message_wake_forbidden", "导演不能授予消息唤醒权限", "messageLinks." + id + ".delivery");
    if (!before || after.enabled && !before.enabled || after.limits.maxHops > before.limits.maxHops ||
        after.limits.perMinute > before.limits.perMinute || after.direction !== before.direction ||
        after.delivery.a.whenBusy !== before.delivery.a.whenBusy || after.delivery.b.whenBusy !== before.delivery.b.whenBusy)
      approve("message_link", "新增、启用或放宽消息线需要确认", "messageLinks." + id);
  }
  const warnings = validateDocument(afterDoc).warnings;
  return {
    ok: hardErrors.length === 0,
    hardErrors,
    errors: hardErrors,
    approvals,
    warnings,
    createdNodeIds, updatedNodeIds, deletedNodeIds, createdEdgeIds, updatedEdgeIds, deletedEdgeIds,
    createdMessageLinkIds, updatedMessageLinkIds, deletedMessageLinkIds,
    requiresApproval: approvals.length > 0,
  };
}

function transientFree(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value;
  const copy: Record<string, unknown> = {};
  const omitted = new Set(["viewport", "prefs", "tab", "window", "nudge", "collapsed", "subAgentsExpanded", "continuationCollapsed", "gitTab", "sentVersion", "currentVersion", "lastSubmittedTask", "directorRevision", "generatedRevision", "taint", "agentAuthoredApproved", "loadoutSentVersions"]);
  for (const [key, item] of Object.entries(value)) if (!omitted.has(key)) copy[key] = item;
  return copy;
}

function equalStructure(a: unknown, b: unknown): boolean {
  return JSON.stringify(transientFree(a)) === JSON.stringify(transientFree(b));
}

function mergeElement<T extends Record<string, unknown>>(base: T | undefined, local: T | undefined, host: T | undefined): { value: T | undefined; conflict: boolean } {
  if (!host) {
    if (!base || !local || equalStructure(local, base)) return { value: undefined, conflict: false };
    return { value: local, conflict: true };
  }
  if (!base) {
    if (!local) return { value: host, conflict: false };
    return { value: local, conflict: !equalStructure(local, host) };
  }
  if (!local) return { value: base ? undefined : host, conflict: Boolean(base && !equalStructure(host, base)) };
  const result = { ...local } as T;
  let conflict = false;
  for (const key of new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(host)])) {
    const oldValue = (base as Record<string, unknown>)[key];
    const localValue = local[key];
    const hostValue = host[key];
    if (JSON.stringify(hostValue) === JSON.stringify(oldValue)) continue;
    if (JSON.stringify(localValue) === JSON.stringify(oldValue)) {
      if (key in host) (result as Record<string, unknown>)[key] = hostValue;
      else delete result[key];
      continue;
    }
    if (JSON.stringify(localValue) !== JSON.stringify(hostValue)) conflict = true;
  }
  return { value: result, conflict };
}

/** Merge unseen director batches into a stale client document, preserving user edits per element. */
export function mergePendingDirectorBatches(
  local: FlowspaceDocument,
  host: FlowspaceDocument,
  batches: Array<Partial<import("../types.ts").DirectorBatch> & { id: string; resultDirectorRevision: number }>,
  beforeBatches: Array<Partial<import("../types.ts").DirectorBatch> & { id: string; resultDirectorRevision: number }> = [],
): FlowspaceDocument {
  if ((host.directorRevision ?? 0) <= (local.directorRevision ?? 0)) return local;
  const unseen = batches
    .filter((batch) => batch.resultDirectorRevision > (local.directorRevision ?? 0))
    .toSorted((a, b) => a.resultDirectorRevision - b.resultDirectorRevision);
  // Only unseen batches define the three-way base. Already observed batches are
  // part of the client's local history and must never widen this baseline.
  void beforeBatches;
  const all = unseen;
  const baseNodes = new Map<string, FlowNode | undefined>();
  const baseEdges = new Map<string, FlowEdge | undefined>();
  const baseLinks = new Map<string, MessageLink | undefined>();
  for (const batch of all) {
    for (const id of batch.createdMessageLinkIds ?? []) if (!baseLinks.has(id)) baseLinks.set(id, undefined);
    for (const link of batch.beforeMessageLinks ?? []) if (!baseLinks.has(link.id)) baseLinks.set(link.id, link);
    for (const id of batch.createdNodeIds ?? []) if (!baseNodes.has(id)) baseNodes.set(id, undefined);
    for (const id of batch.createdEdgeIds ?? []) if (!baseEdges.has(id)) baseEdges.set(id, undefined);
    for (const node of batch.beforeNodes ?? []) if (!baseNodes.has(node.id)) baseNodes.set(node.id, node);
    for (const edge of batch.beforeEdges ?? []) if (!baseEdges.has(edge.id)) baseEdges.set(edge.id, edge);
  }
  const hostNodes = new Map(host.nodes.map((node) => [node.id, node]));
  const hostEdges = new Map(host.edges.map((edge) => [edge.id, edge]));
  const localNodes = new Map(local.nodes.map((node) => [node.id, node]));
  const localEdges = new Map(local.edges.map((edge) => [edge.id, edge]));
  const hostLinks = new Map((host.messageLinks ?? []).map(link => [link.id, link]));
  const localLinks = new Map((local.messageLinks ?? []).map(link => [link.id, link]));
  const touchedLinks = new Set(all.flatMap(batch => [...batch.createdMessageLinkIds ?? [], ...batch.updatedMessageLinkIds ?? [], ...batch.deletedMessageLinkIds ?? []]));
  const touchedNodes = new Set(all.flatMap((batch) => [...(batch.createdNodeIds ?? []), ...(batch.updatedNodeIds ?? []), ...(batch.deletedNodeIds ?? [])]));
  const touchedEdges = new Set(all.flatMap((batch) => [...(batch.createdEdgeIds ?? []), ...(batch.updatedEdgeIds ?? []), ...(batch.deletedEdgeIds ?? [])]));
  const statuses = (id: string, conflict: boolean) => {
    if (!conflict) return;
    for (const batch of unseen) if (batch.elementStatuses && Object.hasOwn(batch.elementStatuses, id)) batch.elementStatuses[id] = "superseded";
  };
  for (const id of touchedNodes) {
    const merged = mergeElement(baseNodes.get(id) as unknown as Record<string, unknown> | undefined, localNodes.get(id) as unknown as Record<string, unknown> | undefined, hostNodes.get(id) as unknown as Record<string, unknown> | undefined);
    statuses(id, merged.conflict);
    if (merged.value) localNodes.set(id, merged.value as unknown as FlowNode); else localNodes.delete(id);
  }
  for (const id of touchedEdges) {
    const merged = mergeElement(baseEdges.get(id) as unknown as Record<string, unknown> | undefined, localEdges.get(id) as unknown as Record<string, unknown> | undefined, hostEdges.get(id) as unknown as Record<string, unknown> | undefined);
    statuses(id, merged.conflict);
    if (merged.value) localEdges.set(id, merged.value as unknown as FlowEdge); else localEdges.delete(id);
  }
  for (const [id, node] of hostNodes) if (!localNodes.has(id) && !touchedNodes.has(id) && !baseNodes.has(id)) localNodes.set(id, node);
  for (const [id, edge] of hostEdges) if (!localEdges.has(id) && !touchedEdges.has(id) && !baseEdges.has(id)) localEdges.set(id, edge);
  for (const id of touchedLinks) {
    const merged = mergeElement(baseLinks.get(id) as unknown as Record<string, unknown> | undefined, localLinks.get(id) as unknown as Record<string, unknown> | undefined, hostLinks.get(id) as unknown as Record<string, unknown> | undefined);
    statuses(id, merged.conflict);
    if (merged.value) localLinks.set(id, merged.value as unknown as MessageLink); else localLinks.delete(id);
  }
  for (const [id, link] of hostLinks) if (!localLinks.has(id) && !touchedLinks.has(id) && !baseLinks.has(id)) localLinks.set(id, link);
  const nodes = [...localNodes.values()];
  const nodeIds = new Set(nodes.map((node) => node.id));
  const edges = [...localEdges.values()].filter((edge) => nodeIds.has(edge.source) && nodeIds.has(edge.target));
  const messageLinks = [...localLinks.values()].filter(link => nodeIds.has(link.a.nodeId) && nodeIds.has(link.b.nodeId));
  return { ...local, nodes, edges, ...(local.messageLinks || host.messageLinks ? { messageLinks } : {}), directorRevision: host.directorRevision };
}
