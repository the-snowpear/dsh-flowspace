import type { MessageLink, MessageState, MessageEndpoint, MessageEnvelope } from "./sdk/index.ts";
export type { MessageLink, MessageState, MessageEndpoint, MessageEnvelope };
export interface CompositePort { nodeId: string; portId: string; role: PortSpec["role"]; direction: PortSpec["direction"]; name: string }
export interface CompositeParam { nodeId: string; field: string; name: string }
export interface SaveCompositeRequest { id: string; title: string; description: string; workspace?: string; expectedVersion: number;
  nodeIds: string[]; ports: CompositePort[]; params: CompositeParam[] }
export interface ExportScriptRequest { nodeId: string; workspace: string; id: string; title: string; description?: string }
import type { AgentReferenceSlot, GraphDiagnostic, NodeTriggerPolicy, PortSpec, SlotManifestEntry, ValueDataType } from "./sdk/index.ts";
export type { GraphDiagnostic } from "./sdk/index.ts";
export type { ConnectionAccountRecord } from "./sdk/index.ts";
export interface ConnectionAccountListRequest { packId?: string; connectionKey?: string; }
export interface SaveConnectionAccountRequest {
  packId: string; connectionKey: string; label: string; boundOrigin?: string;
  apiKey?: string; username?: string; password?: string;
}
export interface BeginConnectionOAuthRequest {
  packId: string; connectionKey: string; label: string; boundOrigin?: string; clientId?: string; clientSecret?: string;
}
export interface ConnectionOAuthPending { pendingId: string; authorizationUrl: string; redirectUri: string; expiresAt: number; }
export interface CompleteConnectionOAuthRequest { pendingId: string; code: string; }
export interface RevokeConnectionAccountRequest { id: string; }
/** Persisted canvas vocabulary. Session history remains owned by DSH. */
export type NodeKind =
  | "agent"
  | "note"
  | "file"
  | "display"
  | "group"
  | "board"
  | "detail"
  | "git"
  | "changes"
  | "terminal"
  | "role"
  | "flow";
export type ContextMode = "conclusion" | "session";
export type ContinuationTrigger = "auto" | "confirm";
export type Trigger = ContinuationTrigger;
export type NativeTrigger = "inherit" | "enabled" | "disabled";
export type RunMode = "auto" | "confirm" | "bypass" | "off";
export type GroupColor = "violet" | "teal" | "blue" | "amber";
export type AgentTab = "task" | "conversation" | "execution" | "crew";
export type TeamLayout = "row" | "orbit" | "tree";
export type RerunRule = "change" | "update" | "always";
export type VisualFilter = "auto" | "running" | "3d" | "7d" | "all";
export type WireRoutingMode = "avoid" | "overlap";
export type GitPanelTab = "changes" | "history" | "branches";

export type CanvasAgentRole = "director" | "operator";
export type CanvasTrustTier = "observe" | "collaborate" | "autonomous";
/** Trust tier captured on an agent-initiated run for audit and boundary checks. */
export type AgentTrustTier = CanvasTrustTier;
export type AgentHumanPolicy = "allow" | "confirm" | "human-only";

export type InvocationContext =
  | { kind: "human" }
  | {
      kind: "agent";
      actorNodeId: string;
      actorSessionId: string;
      actorRole: CanvasAgentRole;
      trustTier: AgentTrustTier;
      turn?: number;
      scopeKey?: string;
      rootRunId?: string;
      parentRunId?: string;
      parentStepId?: string;
      depth?: number;
      idempotencyScopeKey?: string;
    };

export interface RunSpawnOrigin {
  rootRunId: string;
  parentRunId?: string;
  parentStepId?: string;
  actorNodeId: string;
  actorSessionId?: string;
  depth: number;
  idempotencyScopeKey?: string;
}

export interface CanvasWatchCursor {
  stateSeq: number;
  seenPendingKeys: string[];
}

export type CanvasWatchState =
  | "active"
  | "ready_to_wake"
  | "triggered"
  | "timeout"
  | "cancelled"
  | "expired";

export interface CanvasWatchRecord {
  id: string;
  watcherRunId: string;
  watcherStepId: string;
  watcherNodeId: string;
  watcherSessionId: string;
  targetRunIds: string[];
  mode: "any" | "all";
  terminalEvents: string[];
  edgeEvents: Array<"human_waiting" | "security_waiting" | "paused">;
  cursors: Record<string, CanvasWatchCursor>;
  state: CanvasWatchState;
  createdAt: number;
  deadlineAt: number;
  triggeredAt?: number;
  triggerPayload?: string;
  deliveryAttempt: number;
  wakeupRequestId?: string;
  idempotencyScopeKey?: string;
}

export type CanvasControlAction =
  | "inspect"
  | "read_doc"
  | "validate"
  | "present"
  | "edit_add"
  | "edit_full"
  | "start"
  | "control"
  | "watch"
  | "answer"
  | "release"
  | "board";

export interface CanvasControlScope {
  kind: "canvas" | "groups" | "nodes";
  ids?: string[];
  canvasId?: string;
}

export interface CanvasControlLimits {
  maxSpawnDepth?: number;
  maxStartsPerStep?: number;
  maxStartsPerTurn?: number;
  maxTreeRuns?: number;
  maxAutoRetries?: number;
  maxLoopExtensions?: number;
  maxWakeupsPerStep?: number;
  maxWatchRegistrationsPerStep?: number;
  maxWatchDurationSec?: number;
}

export interface CanvasControlPolicy {
  scope?: CanvasControlScope;
  humanHandling?: AgentHumanPolicy;
  releaseHandling?: AgentHumanPolicy;
  allowedActions?: CanvasControlAction[];
  limits?: CanvasControlLimits;
}

export interface CanvasAgentControlSettings {
  defaultHumanPolicy?: AgentHumanPolicy;
  defaultReleasePolicy?: AgentHumanPolicy;
  /** Delay before an A1 allow proposal is submitted automatically. */
  proposalDelaySec?: number;
  autoWakeWatchesOnRestart?: boolean;
  limits?: CanvasControlLimits;
}

export interface DirectorPresentationStep {
  title: string;
  detail: string;
  nodeIds: string[];
}

export interface DirectorPresentation {
  id: string;
  batchId?: string;
  nodeIds: string[];
  groupIds: string[];
  title: string;
  summary: string;
  usageHint?: string;
  steps?: DirectorPresentationStep[];
  canTryRun?: boolean;
  expandGroups?: boolean;
  createdAt: number;
}

export interface DirectorFocus {
  token: string;
  nodeIds: string[];
  viewport: { x: number; y: number; w: number; h: number };
}

export type DirectorElementStatus = "applied" | "reverted" | "superseded" | "user_modified";

/** Lightweight director history entry sent to clients. Full before/after data stays in Host storage. */
export interface DirectorBatchSummary {
  id: string;
  at: number;
  actorNodeId: string;
  actorSessionId: string;
  runId?: string;
  stepId?: string;
  kind: "apply" | "revert";
  revertOf?: string;
  turnKey: string;
  baseDocRevision: number;
  resultDirectorRevision: number;
  summary: string;
  reason?: string;
  opsCount: number;
  createdNodeIds: string[];
  updatedNodeIds: string[];
  deletedNodeIds: string[];
  createdEdgeIds: string[];
  updatedEdgeIds: string[];
  deletedEdgeIds: string[];
  createdMessageLinkIds?: string[];
  updatedMessageLinkIds?: string[];
  deletedMessageLinkIds?: string[];
  elementStatuses: Record<string, DirectorElementStatus>;
}

export interface DirectorBatch extends DirectorBatchSummary {
  beforeNodes: FlowNode[];
  beforeEdges: FlowEdge[];
  afterNodes: FlowNode[];
  afterEdges: FlowEdge[];
  beforeMessageLinks?: MessageLink[];
  afterMessageLinks?: MessageLink[];
  revertedAt?: number;
  revertedBy?: string;
}

export interface ControlAuditEntry {
  id: string;
  at: number;
  actorNodeId: string;
  actorSessionId: string;
  actorRole: CanvasAgentRole;
  runId?: string;
  stepId?: string;
  turn?: number;
  tool: string;
  targetIds: string[];
  summary: string;
  approved?: boolean;
  ok: boolean;
  error?: string;
}

export interface TeamModel {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

export interface RoleDefinition {
  id: string;
  title: string;
  description: string;
  persona: string;
  model: TeamModel;
  revision: number;
  archived?: boolean;
}

export interface TeamSlot {
  slotId: string;
  roleId: string;
  label: string;
  model?: TeamModel;
  maxInstances?: number;
  /** Role node on the canvas that staffs this slot. */
  nodeId?: string;
}

export interface TeamBlueprint {
  id: string;
  title: string;
  lead: { persona: string; model: TeamModel };
  slots: TeamSlot[];
  norms: string;
  revision: number;
  archived?: boolean;
}

export type SaveRoleRequest = Omit<RoleDefinition, "archived">;
export type SaveTeamRequest = Omit<TeamBlueprint, "archived">;
export interface ArchiveTeamAssetRequest {
  id: string;
  revision: number;
}

export interface TeamModelRoute {
  provider: string;
  providerName: string;
  model: string;
  name: string;
}

export interface TeamReference {
  teamId: string;
  revision?: number;
}

/** Lead settings of a team composed on the canvas from role nodes. */
export interface CanvasTeamConfig {
  persona: string;
  norms: string;
  /** Absent: the lead keeps the session's default model. */
  model?: TeamModel;
}

export interface TeamDependencies {
  teams: TeamBlueprint[];
  roles: RoleDefinition[];
}

export interface TeamModelReplacement {
  from: TeamModel;
  to: TeamModel;
}

export interface WorkflowImportRequest {
  document?: FlowspaceDocument;
  template?: WorkflowTemplate;
  dependencies?: TeamDependencies;
  copyAssets?: boolean;
  replacements?: TeamModelReplacement[];
  enableTriggers?: boolean;
  enableAgentControl?: boolean;
}

export type WorkflowImportResult =
  | { kind: "imported"; document: FlowspaceDocument }
  | { kind: "missing-models"; models: TeamModel[] };

export interface TeamSlotView {
  slotId: string;
  label: string;
  roleTitle: string;
  /** The role's duty and persona as members receive them; a card compares them to spot edits that wait for the next round. */
  description: string;
  persona: string;
  model: TeamModel;
  maxInstances: number;
  nodeId?: string;
}

export interface TeamMemberView {
  sessionId: string;
  parentId: string;
  depth: number;
  name: string;
  label: string;
  activity: "running" | "idle";
  mode: "continuable" | "one-shot" | "external";
  slotId: string | null;
  /** The canvas role node whose slot this member fills now. */
  nodeId?: string;
  /** Position among its slot's members in delegation order, from 1. */
  ordinal?: number;
  /** Delegated under an earlier role revision or model of its slot: it keeps working but holds no seat. */
  stale?: boolean;
  provider?: string;
  model?: string;
}

export interface TeamTaskView {
  id: string;
  subject: string;
  description: string;
  status: "pending" | "in_progress" | "completed";
  ownerId?: string;
  ownerName?: string;
  blockedBy: string[];
  ready: boolean;
}

export interface TeamRuntimeBrief {
  leadSessionId: string;
  nodeId: string;
  teamId: string;
  title: string;
  revision: number;
  enabled: boolean;
  leadModel: TeamModel;
  slots: TeamSlotView[];
  tasks: TeamTaskView[];
  members: TeamMemberView[];
  capacity: { active: number; max: number };
}

export interface GroupPort {
  id: string;
  portId?: string;
  kind: WireKind;
  direction: "in" | "out";
  name: string;
  nodes: string[];
  hidden: boolean;
}

export type BoardCardPriority = "none" | "low" | "medium" | "high" | "urgent";
export type BoardColumnRole = "backlog" | "todo" | "doing" | "done" | "custom";
export type BoardColumnColor = "neutral" | "blue" | "teal" | "green" | "amber" | "violet" | "red";
export type BoardViewMode = "board" | "list";
export type BoardRefScope = "selected-or-all" | "open-only" | "all";

export type ContainerPermission = "read" | "advance" | "edit";

export interface BoardComment {
  id: string;
  by: string;
  text: string;
  createdAt: number;
}

export interface BoardChecklistItem {
  id: string;
  text: string;
  done: boolean;
}

export interface BoardCard {
  taint?: "untrusted";
  id: string;
  text: string;
  description?: string;
  done?: boolean;
  priority?: BoardCardPriority;
  tags?: string[];
  dueDate?: string;
  checklist?: BoardChecklistItem[];
  comments?: BoardComment[];
  author?: string;
  previousColumnId?: string;
  createdAt?: number;
  updatedAt?: number;
}

export interface BoardColumn {
  id: string;
  name: string;
  cards: BoardCard[];
  role?: BoardColumnRole;
  color?: BoardColumnColor;
  wipLimit?: number;
  collapsed?: boolean;
}

export interface BoardSettings {
  view?: BoardViewMode;
  autoMoveDone?: boolean;
  showCompleted?: boolean;
  refScope?: BoardRefScope;
}

export interface WindowState {
  x: number;
  y: number;
  w: number;
  h: number;
  snap?: "left" | "right" | "max" | null;
  z?: number;
}

export interface NodeNudge {
  by: string;
  origX?: number;
  origY?: number;
  origW?: number;
  origH?: number;
}

/** Flow configs cross the DSH RPC and storage boundaries as JSON. */
export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;
export interface JsonObject {
  [key: string]: JsonValue;
}

export type FlowDataType = ValueDataType;

export interface FlowSpill {
  locator: string;
  preview: string;
  bytes: number;
}

export interface FlowItem {
  taint?: "untrusted";
  key: string;
  value?: JsonValue;
  spill?: FlowSpill;
}

/** Lists retain identity and source order. A spilled value is represented by its locator. */
export interface FlowContent {
  taint?: "untrusted";
  dataType: FlowDataType;
  value?: JsonValue;
  items?: FlowItem[];
  originalCount?: number;
  spill?: FlowSpill;
}

export interface FanoutPairIds {
  fanId: string;
  mergeId: string;
}

export interface FlowNode {
  id: string;
  canvasRole?: CanvasAgentRole;
  trustTier?: CanvasTrustTier;
  canvasPolicy?: CanvasControlPolicy;
  agentAuthored?: boolean;
  agentAuthoredApproved?: string;
  taint?: "untrusted";
  authoredByDirectorNodeId?: string;
  directorRevision?: number;
  breakpoint?: boolean;
  budget?: BudgetLimits;
  laneBindings?: { provider?: string; model?: string; persona?: string; cwd?: string };
  lanePersona?: string;
  canvasToolsOnly?: boolean;
  kind: NodeKind;
  flowType?: string;
  config?: JsonObject;
  configVersion?: number;
  /** Cached declared ports; only growth and generic bindings hydrate while a descriptor is present. */
  configUiPatch?: Record<string, import("./sdk/index.ts").FieldUiMeta>;
  resolvedUi?: Record<string, import("./sdk/index.ts").FieldUiMeta>;
  resolvedPorts?: PortSpec[];
  trigger?: NodeTriggerPolicy;
  identityMode?: "append" | "persona" | "exclusive";
  maxCheckRounds?: number;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  expanded: boolean;
  parentId?: string;
  fanout?: FanoutPairIds;
  masterOf?: string;
  generatedBy?: string;
  masterNodeId?: string;
  itemKey?: string;
  itemTitle?: string;
  laneIndex?: number;
  overridden?: boolean;
  removed?: boolean;
  generatedRevision?: number;
  sessionId?: string;
  workspaceId?: string;
  cwd?: string;
  branch?: string;
  worktreePath?: string;
  agentPreset?: string;
  teamRef?: TeamReference;
  /** Canvas-composed team (no library blueprint). Mutually exclusive with `teamRef`. */
  teamConfig?: CanvasTeamConfig;
  teamLayout?: TeamLayout;
  /** Role node: library role it instantiates; absent means an inline role (`text` = persona). */
  roleRef?: string;
  /** Role node: model for an inline role (absent: it follows the lead), or an override for a library role. */
  teamModel?: TeamModel;
  /** Role node: headcount, the most members the slot holds under its current role and model. */
  maxInstances?: number;
  /** Role node: team node this role staffs (a staffing wire). */
  staffOf?: string;
  /** Role node: native subagent slot name. */
  slotId?: string;
  planMode?: boolean;
  customTitle?: boolean;
  subAgentsExpanded?: boolean;
  /** Persistent instruction used when triggered by upstream completion (or manual fallback). */
  instruction: string;
  /** One-shot manual message draft; cleared after manual submission. */
  draft: string;
  /** Optional fork source for unbound Agent drafts (session birth origin). */
  sessionOrigin?: { fork: string };
  continuationCollapsed?: boolean;
  nativeTrigger: NativeTrigger;
  runMode: RunMode;
  text: string;
  sourceNodeId?: string;
  sourceSeq?: number;
  /** Display: source round (Agent turn) of the content shown while following. */
  sourceTurn?: number;
  /** Display: when the content shown while following was produced (epoch ms). */
  sourceAt?: number;
  /** Retired for displays, whose snapshot lives on the input wire; still used by other kinds. */
  fixed: boolean;
  collapsed: boolean;
  /** Read-only history of last submitted prompt. */
  lastSubmittedTask?: string;
  /** Optional rich canvas UI metadata persisted in DSH storageDomain */
  tab?: AgentTab;
  pinned?: boolean;
  roleLabel?: string;
  rerun?: RerunRule;
  logic?: "all" | "any";
  color?: GroupColor;
  ports?: GroupPort[];
  templateId?: string;
  templateRevision?: number;
  templateSlotId?: string;
  titleKey?: string;
  window?: WindowState | null;
  columns?: BoardColumn[];
  boardSettings?: BoardSettings;
  items?: string[];
  selectedItems?: string[];
  nudge?: NodeNudge;
  /** Tool node bindings (Git / Changes / Terminal) */
  gitTab?: GitPanelTab;
  gitCommitOid?: string;
  changesSessionId?: string;
  changesSeq?: number;
  changesTurn?: number;
  terminalSessionId?: string;
  terminalId?: string;
}

export interface Waypoint {
  x: number;
  y: number;
}

export interface FlowEdgeBase {
  id: string;
  source: string;
  target: string;
  sourcePort?: string;
  targetPort?: string;
  generatedBy?: string;
  masterEdgeId?: string;
  itemKey?: string;
  generatedRevision?: number;
  waypoints?: Waypoint[];
  authoredByDirectorNodeId?: string;
  directorRevision?: number;
}

/** Boards file cards by line, paragraph or list; a note adds a section or has its text replaced. */
export type DeliveryMode = "lines" | "paragraph" | "list" | "append" | "replace";

export interface ContinuationEdge extends FlowEdgeBase {
  kind: "continuation";
  mode: ContextMode;
  trigger: ContinuationTrigger;
  emitMode?: "stream" | "end";
  /** How a container takes the result. Wires without it keep the original behaviour: lines on a board, replace elsewhere. */
  delivery?: { mode: DeliveryMode; columnId?: string };
  logic?: {
    negate?: boolean;
    fromRound?: number;
    maxTimes?: number;
    delayMs?: number;
  };
  agentReleasePolicy?: { mode: AgentHumanPolicy; allowedNodeIds?: string[] };
}

export interface ReferenceEdge extends FlowEdgeBase {
  kind: "reference";
  always: boolean;
  slot?: AgentReferenceSlot;
  slotOrder?: number;
  slotLabel?: string;
  slotPin?: "live" | "turn";
  permission?: ContainerPermission;
  ask?: boolean;
  /** A persisted loadout mount can only lower inherited container and tool permissions. */
  readOnlyOverride?: boolean;
  loadoutSentVersions?: Record<string, string>;
  sentVersion?: string;
  currentVersion?: string;
  sourceItemKey?: string;
  snapshotTitle?: string;
  snapshotText?: string;
  snapshotContent?: FlowContent;
  /** Where a snapshot on this wire came from. Absent for live wires and for snapshots without known provenance. */
  snapshotMeta?: ReferenceSnapshotMeta;
  placedCapsules?: string[];
}

export interface ReferenceSnapshotMeta {
  /** When the snapshotted content was produced or captured (epoch ms). */
  at: number;
  /** Source round the snapshot shows (Agent turn or run step round), when known. */
  turn?: number;
  /** The snapshot is a selection from the source rather than its whole output. */
  excerpt?: boolean;
}

export interface EventEdge extends FlowEdgeBase {
  kind: "event";
  event: EventPolicy;
}

export type FlowEdge = ContinuationEdge | ReferenceEdge | EventEdge;

export type WireKind = "reference" | "continuation" | "event";
export type FlowEventKind = "running" | "waiting" | "done" | "error" | "budget" | "output" | "tool" | "usage" | "container";
export interface EventPolicy {
  /** Legacy load compatibility; runtime subscriptions are determined by kinds. */
  mode?: "end" | "change" | "continuous";
  kinds: FlowEventKind[];
  reasons?: string[];
  cooldownMs?: number;
  maxTimes?: number;
  full?: boolean;
}
export interface FlowEvent {
  id: string;
  taint?: "untrusted";
  nodeId: string;
  stepId: string;
  kind: FlowEventKind;
  at: number;
  round: number;
  reason?: string;
  sessionId?: string;
  seq?: number;
  telemetry?: StepTelemetry;
  summary?: string;
}
export interface TriggerGuards {
  cooldownSec?: number;
  dailyLimit?: number;
  busy?: "skip" | "queue" | "interrupt";
}
export interface TriggerStatus {
  id: string;
  skipped?: number;
  queuedCount?: number;
  gap?: boolean;
  samplePreview?: ContextSnapshot;
  error?: string;
  pausedReason?: string;
  nextAt?: number;
  lastAt?: number;
  missed: number;
  day?: string;
  hits: number;
  configKey?: string;
  queued?: ContextSnapshot[];
  observed?: Record<string, string>;
}
export interface FlowNotice {
  id: string;
  title: string;
  text: string;
  at: number;
  system?: boolean;
  sound?: boolean;
}

export interface WorkflowTemplate {
  id: string;
  fanout?: FanoutPairIds;
  title: string;
  description: string;
  revision: number;
  builtin?: boolean;
  color?: GroupColor;
  w: number;
  h: number;
  nodes: FlowNode[];
  edges: FlowEdge[];
  loopLimits?: Record<string, number>;
  messageLinks?: MessageLink[];
  ports: GroupPort[];
}

export interface CanvasSnapshot {
  id: string;
  title: string;
  createdAt: number;
  nodes: FlowNode[];
  edges: FlowEdge[];
  loopLimits?: Record<string, number>;
  messageLinks?: MessageLink[];
  viewport: { x: number; y: number; zoom: number };
  summary?: {
    drafts: number;
    stopping: number;
    awaiting: number;
    queued: number;
    recentOutputs: { title: string; snippet: string }[];
  };
}

export interface CanvasPrefs {
  theme?: "dark" | "light" | "auto";
  wheel?: "zoom" | "pan";
  wireRouting?: WireRoutingMode;
  snap?: boolean;
  filter?: VisualFilter;
  hiddenWorkspaces?: string[];
  showBranches?: boolean;
  showWorktrees?: boolean;
}

export interface FlowspaceDocument {
  version: 1;
  docRevision?: number;
  directorRevision?: number;
  generationRevision?: number;
  id: string;
  title: string;
  nodes: FlowNode[];
  edges: FlowEdge[];
  /** Cycle-level maxRounds keyed by sorted SCC node IDs (e.g. "a,b"). */
  loopLimits?: Record<string, number>;
  messageLinks?: MessageLink[];
  viewport: { x: number; y: number; zoom: number };
  settings: { nativeChatTriggers: boolean; reducedMotion: boolean; listLimit?: number; automaticTriggers?: boolean;
    strictWebToolTaint?: boolean;
    messagesPaused?: boolean;
    triggerGuards?: TriggerGuards; budget?: BudgetLimits; agentControl?: CanvasAgentControlSettings };
  containerRevision?: number;
  prefs?: CanvasPrefs;
  templates?: WorkflowTemplate[];
  snapshots?: CanvasSnapshot[];
}

export type ContainerEntry =
  | { kind: "board"; columnId: string; beforeId?: string; card: BoardCard; taint?: "untrusted" }
  | { kind: "note"; text: string; taint?: "untrusted" }
  | { kind: "file"; text: string; path: string; cwd: string; taint?: "untrusted" };

export interface ContainerChange {
  id: string;
  nodeId: string;
  itemId?: string;
  edgeId?: string;
  sessionId?: string;
  runId?: string;
  stepId?: string;
  by: string;
  at: number;
  revision: number;
  before: ContainerEntry | null;
  after: ContainerEntry | null;
  beforeVersion: string;
  afterVersion: string;
  pending?: boolean;
  revertedBy?: string;
}

export type VariableScope = "run" | "canvas" | "lane";
export type VariableType = "text" | "number" | "boolean" | "list" | "record";
export interface VariableValue {
  taint?: "untrusted";
  key: string;
  id: string;
  name: string;
  scope: VariableScope;
  type: VariableType;
  runId?: string;
  lane?: string;
  version: number;
  value: JsonValue;
}
export interface VariableWrite {
  taint?: "untrusted";
  fromTaint?: "untrusted";
  toTaint?: "untrusted";
  id: string;
  writer: string;
  at: number;
  from: JsonValue;
  to: JsonValue;
  version: number;
  runId?: string;
  stepId?: string;
}
export interface VariableRecord extends VariableValue {
  history: VariableWrite[];
}

export interface ContextSnapshot {
  taint?: "untrusted";
  id: string;
  kind: "conclusion" | "session" | "fork" | "text" | "file";
  referenceKind?:
    | "file"
    | "changes"
    | "git"
    | "terminal"
    | "display"
    | "note"
    | "board-card"
    | "board"
    | "variable";
  missing?: boolean;
  sourceNodeId: string;
  sourceSessionId?: string;
  seq?: number;
  title: string;
  text: string;
  content?: FlowContent;
  meta?: {
    reason?: string;
    confidence?: number;
    error?: string;
    exitCode?: number;
    route?: string;
    mergedCount?: number;
  };
  textSpill?: FlowSpill;
  capturedAt: number;
  version?: string;
}

export interface StepTelemetry {
  stepCount: number;
  inputTokens: number;
  outputTokens: number;
  durationMs?: number;
}

export interface DataCallTrace {
  id: string;
  operation: string;
  itemKey?: string;
  index?: number;
  provider: string;
  model: string;
  startedAt: number;
  endedAt: number;
  inputTokens: number;
  outputTokens: number;
  error?: string;
  inputSummary: string;
  outputSummary?: string;
}

export type StepState =
  | "queued"
  | "running"
  | "settling"
  | "awaiting"
  | "skipped"
  | "completed"
  | "error"
  | "aborted"
  | "interrupted";

export interface StepEmission {
  items: FlowItem[];
  calls: { id: string; accepted: number; total: number }[];
  total: number;
  limit: number;
  closed: boolean;
  missing?: boolean;
  reminderStepId?: string;
}

export interface AgentCheckRecord {
  nodeId: string;
  edgeId: string;
  round: number;
  ok: boolean;
  feedback?: string;
  error?: string;
  at: number;
}

export interface RunStep {
  writeResult?: { version?: string | number; summary?: string; data?: JsonValue };
  cacheKey?: string;
  skippedInputs?: string[];
  checks?: AgentCheckRecord[];
  checkLimitReached?: boolean;
  checkRetries?: number;
  taint?: "untrusted";
  webFetched?: boolean;
  debug?: { reason: "breakpoint" | "budget"; tools: string[]; originalTask: string; continuation: boolean;
    references: { edgeId: string; version: string; binding?: string }[] };
  startedAt?: number;
  operationParameters?: Record<string, Record<string, string>>;
  parameterRetryFor?: string;
  operation?: PreparedOperation;
  operationResult?: { exitCode: number | null; timedOut: boolean; stdout: string; stderr: string };
  upstreamStepIds?: string[];
  variables?: VariableValue[];
  resolvedConfig?: JsonObject;
  id: string;
  nodeId: string;
  fanoutId?: string;
  itemKey?: string;
  fanoutBatchId?: string;
  streamFrom?: string;
  deliveryFace?: { face: "stream"; index: number; done: boolean } | { face: "write"; operation?: string };
  requestId: string;
  requestHistory?: string[];
  sideRequestIds?: string[];
  sideTurns?: number[];
  controlStats?: { starts: number; wakeups: number; watchRegistrations: number };
  watching?: {
    watchIds: string[];
    targetRunIds: string[];
    summary: string;
    deadline?: number;
    wakeups: number;
    maxWakeups: number;
    resumeRequired?: boolean;
    pendingWakeup?: { watchId: string; reason: string; payload: string };
  };
  sessionId?: string;
  teamRef?: TeamReference;
  turn?: number;
  /** Request ID confirmed by the native session's turn/start event. */
  turnStartedRequestId?: string;
  state: StepState;
  iteration: number;
  task: string;
  /** Re-read these prompt bindings on an explicit failed-step retry, including previously sent versions. */
  promptInput?: { handwritten: string; bindings: Record<string, string> };
  sources: ContextSnapshot[];
  /** Target port for each source of a registered node, in the same order. */
  sourcePorts?: string[];
  routes?: string[];
  portOutputs?: Record<string, ContextSnapshot>;
  executionApproval?: { hash: string; approved: boolean; reason: "agent-authored" | "tainted" | "script" };
  triggerValues?: JsonObject;
  slotManifest?: SlotManifestEntry[];
  createdAt: number;
  endedAt?: number;
  endSeq?: number;
  output?: string;
  outputContent?: FlowContent;
  dataCalls?: DataCallTrace[];
  error?: string;
  telemetry?: StepTelemetry;
  route?: string;
  emission?: StepEmission;
  reminderFor?: string;
  verdict?: {
    branch: string; reason?: string; confidence?: number;
    provider?: string; model?: string; inputSummary?: string; rawOutputs?: string[];
  };
  human?: {
    humanKind?: import("./sdk/index.ts").HumanKind;
    humanOnly?: boolean;
    operation?: boolean;
    fields?: HumanField[];
    initial?: JsonObject;
    question: string;
    options: string[];
    deadline?: number;
    timeoutAction?: "wait" | "skip" | "default" | "timeout-port";
    defaultOption?: string;
    proposal?: {
      actorNodeId: string;
      actorSessionId: string;
      option: string;
      values?: JsonObject;
      rationale: string;
      proposedAt: number;
      submitAt?: number;
    };
    interceptedByUser?: boolean;
    heldByUser?: boolean;
  };
}

export interface HumanField {
  name: string;
  label: string;
  type: "text" | "number" | "boolean" | "select" | "score" | "review" | "like";
  required?: boolean;
  choices?: string[];
}

export interface PreparedOperation {
  cwd: string;
  sessionId?: string;
  values: Record<string, string>;
  missing: string[];
  preview: string;
  revision?: string;
  approved?: boolean;
  review?: boolean;
}

export interface FlowToken {
  id: string;
  edgeId: string;
  stepId: string;
  /** Native emitting step for stream propagation across intermediate transformations. */
  streamFrom?: string;
  deliveryFace?: { face: "stream"; index: number; done: boolean } | { face: "write"; operation?: string };
  fanoutBatchId?: string;
  source: ContextSnapshot;
  skip?: true;
  createdAt: number;
  readyAt?: number;
  readyOrder?: number;
  delayUntil?: number;
  needsRelease?: true;
  consumedAt?: number;
  ready: boolean;
  consumed: boolean;
  boundary: boolean;
  dismissed: boolean;
  loopCapReached?: boolean;
  planGate?: boolean;
}

export interface PresentedDeliverable {
  id: string;
  nodeId: string;
  sessionId: string;
  turn: number;
  seq: number;
  time: number;
  path: string;
  description?: string;
}

/** Per-run input and delivery state for one generated lane, in source order. */
export interface RunFanoutLane {
  item: FlowItem;
  fanStepId: string;
  input: ContextSnapshot;
  state: "queued" | "running" | "completed" | "skipped" | "error" | "cancelled";
  result?: ContextSnapshot;
  endedAt?: number;
  adopted?: boolean;
  readyOrder?: number;
  score?: number;
  model?: TeamModel;
}

export interface RunFanout {
  id: string;
  producerStepId?: string;
  fanId: string;
  mergeId: string;
  groupId: string;
  closed: boolean;
  lanes: RunFanoutLane[];
  mergeStepId?: string;
}

export interface FlowspaceRun {
  forceRerun?: boolean;
  id: string;
  title: string;
  origin: "canvas" | "chat" | "trigger";
  triggerId?: string;
  events?: FlowEvent[];
  pendingEvents?: { edgeId: string; event: FlowEvent; content: string; dueAt: number }[];
  budget?: BudgetLimits;
  budgetPause?: { nodeId?: string; dimension: keyof BudgetLimits; value: number; limit: number; at: number };
  budgetAcknowledged?: string[];
  singleStep?: boolean;
  /** Launched via StartRequest.kind === "only": records results without advancing downstream tokens. */
  singleNodeOnly?: boolean;
  spawnedBy?: RunSpawnOrigin;
  watchOnly?: boolean;
  stateSeq?: number;
  report?: RunReport;
  state:
    | "running"
    | "waiting"
    | "paused"
    | "completed"
    | "cancelled"
    | "interrupted"
    | "error";
  createdAt: number;
  scope: string[] | null;
  /** The caller that created or re-started this run. */
  invocation?: InvocationContext;
  /** Hard authorization boundary for agent-created runs. */
  hardBoundaryScope?: string[] | null;
  pausedBy?: "user" | "agent" | "budget";
  roots: string[];
  participants: string[];
  graph: { nodes: FlowNode[]; edges: FlowEdge[]; loopLimits?: Record<string, number>;
    compositeOwners?: Record<string, { instanceId: string; path: string[] }>; containerRevision?: number };
  listLimit?: number;
  steps: RunStep[];
  tokens: FlowToken[];
  fanouts?: RunFanout[];
  accumulators?: { nodeId: string; content: FlowContent }[];
  fanoutReadyOrder?: number;
  notes: string[];
  deliverables?: PresentedDeliverable[];
}

export interface RunReport {
  summary: string;
  seconds: number;
  tokens: number;
  rounds: number;
  bestNode?: string;
  artifacts: PresentedDeliverable[];
}
export interface ArenaResult {
  id: string;
  runId: string;
  tag: string;
  model: TeamModel;
  won: boolean;
}

export interface BudgetLimits {
  tokens?: number;
  seconds?: number;
  rounds?: number;
}

export interface SessionBrief {
  sessionId: string;
  title: string;
  cwd?: string;
  running: boolean;
  updatedAt?: number;
}
export interface SubagentBrief {
  sessionId: string;
  parentSessionId: string;
  title: string;
  running: boolean;
  updatedAt?: number;
}
export interface NativeAgentMessage {
  id: string;
  fromSessionId: string;
  toSessionId: string;
  kind: "agent-message" | "subagent-settled" | "team-message";
  text: string;
  summary?: string;
  seq: number;
  time: number;
}

export interface NativeOperation {
  nodeId: string;
  kind: "terminal" | "git";
  command: string;
  cwd?: string;
  at: number;
  seq: number;
}
export interface WorkspaceBrief {
  id: string;
  name: string;
  path: string;
}
export interface WorkspaceFilePreview {
  path: string;
  content: string;
  truncated: boolean;
}
export interface SessionChangeFile {
  path: string;
  display: string;
  added: number;
  deleted: number;
  binary?: boolean;
  oversized?: boolean;
}
export interface SessionChangeTurn {
  sessionId: string;
  turn: number;
  seq: number;
  cwd: string;
  total: number;
  added: number;
  deleted: number;
  files: SessionChangeFile[];
}
export interface DiffHunkView {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}
export interface SessionFileDiffView {
  path: string;
  display: string;
  kind: "text" | "binary" | "oversized";
  hunks: DiffHunkView[];
  formatted: string;
}
export interface SessionTerminalBrief {
  id: string;
  sessionId: string;
  title: string;
  cwd: string;
  state: "running" | "exited" | "failed";
  exitCode: number | null;
  origin: "user" | "agent";
}
export interface TerminalScreenSnapshot {
  sessionId: string;
  terminalId: string;
  title: string;
  state: "running" | "exited" | "failed";
  text: string;
  totalLines: number;
  truncated: boolean;
}

/** OMP-migrated Host Git models */
export interface GitFileChange {
  path: string;
  origPath?: string;
  status: "M" | "A" | "D" | "R" | "U" | "?";
  staged: boolean;
  added?: number;
  deleted?: number;
}
export interface GitBranchInfo {
  name: string;
  current: boolean;
  upstream?: string;
  ahead: number;
  behind: number;
  commitOid: string;
  worktreePath?: string;
}
export interface GitWorktreeInfo {
  path: string;
  head: string;
  branch?: string;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  isMain: boolean;
}
export interface GitCommitInfo {
  oid: string;
  shortOid: string;
  parents: string[];
  subject: string;
  author: string;
  relativeTime: string;
  timestamp: number;
  refs: string[];
}
export interface GitRepoStatus {
  isGitRepo: boolean;
  cwd: string;
  topLevel?: string;
  commonDir?: string;
  branch: string;
  detached: boolean;
  upstream?: string;
  ahead: number;
  behind: number;
  revision: string;
  staged: GitFileChange[];
  unstaged: GitFileChange[];
  branches: GitBranchInfo[];
  worktrees: GitWorktreeInfo[];
  commits: GitCommitInfo[];
}
export interface GitDiffResult {
  title: string;
  text: string;
  hunks: DiffHunkView[];
  truncated: boolean;
}
export interface WorkspaceStructureBrief {
  id: string;
  name: string;
  path: string;
  isGitRepo: boolean;
  currentBranch?: string;
  branches: GitBranchInfo[];
  worktrees: GitWorktreeInfo[];
}

export interface LiveNodeState {
  nodeId: string;
  sessionId: string;
  running: boolean;
  output: string;
  seq: number;
  pendingInput: string[];
  updatedAt?: number;
  effectiveCwd?: string;
  changesTurns?: SessionChangeTurn[];
}
export interface AgentPromptPreview {
  nodeId: string;
  sessionId?: string;
  draft: boolean;
  sections: Array<{ id: string; title: string; text: string; slot?: AgentReferenceSlot; edgeId?: string; tokens: number }>;
  contextUpdates: number;
  warnings: string[];
  effectiveIdentityMode: "append" | "persona" | "exclusive";
}

export interface MessageLinkSummary {
  linkId: string;
  counts: Record<MessageState, number>;
  recent: Array<{ id: string; seq: number; from: MessageEndpoint; to: MessageEndpoint; state: MessageState;
    preview: string; taint?: "untrusted"; updatedAt: number }>;
  grants?: Array<{ nodeId: string; trusted: boolean; allowWake: boolean }>;
}
export interface MessageHistoryRequest { linkId: string; cursor?: string; }
export interface MessageHistoryResponse { messages: MessageEnvelope[]; nextCursor?: string; }
export interface MessageActionRequest { id: string; }
export interface MessageGrantRequest { linkId: string; nodeId: string; trusted?: boolean; allowWake?: boolean; }

export interface PendingItemAction {
  id: string;
  label: string;
  icon?: string;
  primary?: boolean;
  /** Optional client UI affordance hint (form/debug inputs or client chat focus). */
  mode?: "direct" | "human-input" | "debug-input" | "open-chat";
}

export interface ResolvePendingRequest {
  itemId: string;
  actionId: string;
  payload?: JsonObject;
}

export interface ResolvePendingResult {
  openSessionId?: string;
}

export type NodeExplanationCode =
  | "run_mode_off"
  | "run_mode_bypass"
  | "run_mode_confirm"
  | "waiting_inputs"
  | "edge_confirm"
  | "plan_gate"
  | "loop_cap"
  | "breakpoint"
  | "budget"
  | "human_wait"
  | "execution_approval"
  | "check_limit"
  | "native_approval"
  | "emission_missing"
  | "watch_wait"
  | "message_wait"
  | "trigger_wait"
  | "trigger_disabled"
  | "automatic_triggers_off"
  | "native_chat_triggers_off"
  | "no_prompt"
  | "rerun_unchanged"
  | "upstream_skipped"
  | "upstream_error"
  | "out_of_scope"
  | "missing_pack"
  | "graph_diagnostic";

export interface NodeExplanationReason {
  code: NodeExplanationCode;
  summary: string;
  /** Authored UI copy; summary remains available to non-UI consumers. */
  textKey?: string;
  textValues?: Record<string, string | number>;
  detail?: string;
  severity: "info" | "waiting" | "blocked" | "error";
  edgeId?: string;
  runId?: string;
  pendingItemId?: string;
}

export interface NodeExplanation {
  nodeId: string;
  state: "running" | "waiting" | "idle" | "blocked" | "error" | "off" | "bypass";
  headline?: string;
  reasons: NodeExplanationReason[];
}

export interface NodeExplanationSummary {
  headline: string;
  textKey?: string;
  textValues?: Record<string, string | number>;
  count: number;
  severity: NodeExplanationReason["severity"];
}

/** Host-owned, actionable queue; clients render these identities without reconstructing blockers. */
export type PendingItem = {
  id: string;
  nodeId: string;
  title: string;
  detail: string;
  createdAt: number;
  actions: PendingItemAction[];
} & (
  | { kind: "human"; humanKind: "approval" | "form" | "select" | "score" | "review"; runId: string; stepId: string }
  | { kind: "execution-approval" | "check" | "watch" | "emission"; runId: string; stepId: string }
  | { kind: "debug"; runId: string; stepId: string; reason: "breakpoint" | "budget" }
  | { kind: "budget"; runId: string; dimension: keyof BudgetLimits; value: number; limit: number }
  | { kind: "native-approval"; sessionId: string; interactionKind: string }
  | { kind: "token"; runId: string; tokenId: string; edgeId: string; sourceNodeId: string;
      gate: "confirmation" | "plan" | "loop-cap" }
  | { kind: "message"; messageId: string; linkId: string; fromNodeId: string; reason?: string }
  | { kind: "trigger"; eventId: string; queuedCount: number }
);

export interface FlowspaceSnapshot {
  scriptReviews?: Record<string,{ hash: string; required: boolean; approved: boolean }>;
  taintedSessionIds?: string[];
  webFetchedSessionIds?: string[];
  document: FlowspaceDocument;
  catalogRevision?: number;
  diagnostics?: GraphDiagnostic[];
  runs: FlowspaceRun[];
  live: LiveNodeState[];
  pendingItems: PendingItem[];
  nodeExplanations?: Record<string, NodeExplanationSummary>;
  nativeMessages?: NativeAgentMessage[];
  messageSummaries?: MessageLinkSummary[];
  nativeOperations?: NativeOperation[];
  subagents?: SubagentBrief[];
  sourceVersions?: Record<string, string>;
  roles?: RoleDefinition[];
  teamBlueprints?: TeamBlueprint[];
  teams?: Record<string, TeamRuntimeBrief>;
  containerChanges?: ContainerChange[];
  variables?: VariableRecord[];
  triggers?: TriggerStatus[];
  notices?: FlowNotice[];
  arena?: ArenaResult[];
  presentation?: DirectorPresentation | null;
  directorBatches?: DirectorBatchSummary[];
  controlAudit?: ControlAuditEntry[];
  watches?: CanvasWatchRecord[];
  consumedDirectorFocus?: Record<string, string>;
}
export interface StartRequest {
  nodeIds: string[];
  kind:
    | "single"
    | "only"
    | "selection"
    | "group"
    | "global"
    | "to-node";
  excludeRootIds?: string[];
  inputText?: string;
}
export interface LaunchPlan {
  roots: string[];
  later: string[];
  confirmation: string[];
  skipped: { nodeId: string; reason: string }[];
}
export interface RunCommand {
  runId: string;
  action: "pause" | "resume" | "cancel";
}
export interface RerunFailedRequest {
  runId: string;
}
export interface ReleaseRequest {
  runId: string;
  tokenId: string;
  accept: boolean;
}
export interface BindRequest {
  nodeId: string;
  sessionId?: string;
  workspaceId?: string;
  cwd?: string;
  branch?: string;
  worktreePath?: string;
}
export interface DraftRequest {
  nodeId: string;
  draft: string;
  expectedRevision?: number;
  expectedDraft?: string;
}
export interface DraftResult {
  draft: string;
  docRevision: number;
  draftRevision: number;
}
export interface SourceRequest {
  nodeId: string;
  text?: string;
  seq?: number;
  fixed: boolean;
}
export interface WorkspaceFilesRequest {
  cwd?: string;
}
export interface FilePreviewRequest {
  path: string;
  cwd?: string;
}
export interface GitInspectRequest {
  cwd?: string;
}
export interface GitDiffRequest {
  cwd?: string;
  target: "working" | "staged" | "commit" | "all";
  path?: string;
  commitOid?: string;
}
export interface GitActionRequest {
  cwd?: string;
  expectedRevision?: string;
  action:
    | "init"
    | "stage"
    | "unstage"
    | "stageAll"
    | "unstageAll"
    | "discard"
    | "commit"
    | "createBranch"
    | "checkoutBranch"
    | "fetch"
    | "pull"
    | "push"
    | "createWorktree"
    | "removeWorktree";
  paths?: string[];
  message?: string;
  branch?: string;
  baseRef?: string;
  worktreePath?: string;
}
export interface ExtendLoopRequest {
  runId: string;
  edgeId?: string;
  nodeId?: string;
  extraRounds?: number;
}
export interface HumanAnswerRequest {
  runId: string;
  stepId: string;
  option: string;
  values?: JsonObject;
}
export interface InspectEdgeRequest {
  edgeId: string;
  runId?: string;
}
export interface DataPreviewRequest {
  nodeId: string;
  tryModel?: boolean;
}
export interface DataPreview {
  state: "ready" | "waiting" | "trial" | "error";
  lines: string[];
  count: number;
  remaining: number;
  originalCount?: number;
  message?: string;
  telemetry?: StepTelemetry;
}
export interface ReferenceSnapshot {
  title: string;
  text: string;
  content?: FlowContent;
}

/** What a display card shows after the Host refreshed its cached copy of the followed source. */
export interface DisplayRefresh extends ReferenceSnapshot {
  /** When the shown content was produced (epoch ms), when known. */
  at?: number;
  /** Source round (Agent turn), when known. */
  turn?: number;
  /** The Host kept the previous version because the source is still running. */
  pending?: boolean;
}

export interface EdgePayloadPreview {
  edgeId: string;
  kind: WireKind;
  mode: string;
  sourceTitle: string;
  targetTitle: string;
  sessionId?: string;
  seq?: number;
  byteLength: number;
  willSpill: boolean;
  itemCount?: number;
  originalCount?: number;
  freshness: "pending" | "sent" | "updated" | "always" | "live" | "event_waiting_payload" | "event_delivered_payload";
  summary: string;
  content: string;
}
export interface RestoreSnapshotRequest {
  snapshotId: string;
}
export interface SessionChangesRequest {
  sessionId: string;
}
export interface SessionChangeDiffRequest {
  sessionId: string;
  seq: number;
  fileIndex?: number;
}
export interface SessionTerminalsRequest {
  sessionId: string;
}
export interface TerminalScreenReadRequest {
  sessionId: string;
  terminalId?: string;
  lines?: number;
}
export interface WriteVariableRequest {
  id: string;
  runId?: string;
  lane?: string;
  expectedVersion: number;
  value?: JsonValue;
}
export interface LaunchTriggerRequest {
  nodeId: string;
  values?: JsonObject;
}
export interface DebugStepRequest {
  runId: string;
  stepId: string;
  action: "continue" | "step" | "skip";
  task?: string;
}
export interface GenerateReportRequest {
  runId: string;
  model: TeamModel;
}
export interface RemindEmissionRequest {
  runId: string;
  stepId: string;
}
