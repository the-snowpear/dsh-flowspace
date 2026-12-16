import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { SessionReference } from "@deepseek-ai/dsh-api-session-controller/client";
import type { MainPanelId } from "@deepseek-ai/dsh-client-ui-layout/client";
import { useSyncExternalStore } from "react";
import { sanitizeDocumentForWire } from "../core/document.ts";
import type {
  AgentPromptPreview,
  ContextSnapshot, ConnectionAccountRecord, ConnectionAccountListRequest, SaveConnectionAccountRequest,
  BeginConnectionOAuthRequest, ConnectionOAuthPending, CompleteConnectionOAuthRequest, RevokeConnectionAccountRequest,
  MessageHistoryRequest, MessageHistoryResponse, MessageGrantRequest, MessageActionRequest,
  ArchiveTeamAssetRequest,
  BindRequest,
  DataPreview,
  DataPreviewRequest,
  DirectorFocus,
  DebugStepRequest,
  EdgePayloadPreview, ReferenceSnapshot, DisplayRefresh,
  ExtendLoopRequest,
  FlowNode,
  FlowspaceDocument,
  FlowspaceRun,
  FlowspaceSnapshot,
  GitActionRequest,
  GitDiffRequest,
  GitDiffResult,
  GitRepoStatus,
  InspectEdgeRequest,
  JsonObject,
  LaunchPlan,
  NodeExplanation,
  ResolvePendingRequest,
  ResolvePendingResult,
  RoleDefinition,
  RunReport,
  SaveRoleRequest,
  SaveTeamRequest,
  SessionBrief,
  SessionChangeTurn,
  SessionFileDiffView,
  SessionTerminalBrief,
  SourceRequest,
  StartRequest,
  TeamBlueprint,
  TeamMemberView,
  TeamModel,
  TeamModelRoute,
  TerminalScreenSnapshot,
  WorkspaceBrief,
  WorkflowImportRequest,
  WorkflowImportResult,
  WorkspaceFilePreview,
  WorkspaceStructureBrief,
  WriteVariableRequest,
} from "../types.ts";
import type { RemoteResult } from "@deepseek-ai/dsh-typert-protocol";
import type {} from "../../lib/typert.remote-client.js";
import type {} from "@deepseek-ai/dsh-client-locale/client";
import type {} from "@deepseek-ai/dsh-subagent/remote";
import { setLanguage } from "./i18n.ts";
import type { CatalogResponse, NodeActionResult } from "../sdk/index.ts";
import { catalogVersion, ClientCatalog } from "./catalog.ts";
import { reuseRunHistory, shareSnapshotValue } from "./sceneModel.ts";
import { createDraftPersistence } from "./draftPersistence.ts";

export { sanitizeDocumentForWire };

export interface CanvasBridge {
  saveComposite(request: import("../core/composites.ts").SaveCompositeRequest): Promise<string>;
  reviewScript(request: { nodeId: string }): Promise<{ hash: string; required: boolean; approved: boolean }>;
  approveScript(request: { nodeId: string; hash: string }): Promise<void>;
  exportScriptAsPack(request: { nodeId: string; workspace: string; id: string; title: string; description?: string }): Promise<void>;
  useSnapshot(): FlowspaceSnapshot | null;
  useValue<T>(read: (snapshot: FlowspaceSnapshot | null) => T): T;
  connect(): () => void;
  messageHistory(request: MessageHistoryRequest): Promise<MessageHistoryResponse>;
  setMessageGrant(request: MessageGrantRequest): Promise<void>;
  releaseMessage(request: MessageActionRequest): Promise<void>;
  discardMessage(request: MessageActionRequest): Promise<void>;
  listConnectionAccounts(request: ConnectionAccountListRequest): Promise<ConnectionAccountRecord[]>;
  saveConnectionAccount(request: SaveConnectionAccountRequest): Promise<ConnectionAccountRecord>;
  beginConnectionOAuth(request: BeginConnectionOAuthRequest): Promise<ConnectionOAuthPending>;
  completeConnectionOAuth(request: CompleteConnectionOAuthRequest): Promise<ConnectionAccountRecord>;
  revokeConnectionAccount(request: RevokeConnectionAccountRequest): Promise<void>;
  nodeOptions(request: { nodeId: string; field: string; config: JsonObject }): Promise<Array<{ label: string; value: string }>>;
  sampleTrigger(request: { nodeId: string }): Promise<ContextSnapshot | null>;
  drainTrigger(request: { nodeId: string }): Promise<void>;
  skipTriggerInbox(request: { nodeId: string }): Promise<void>;
  triggerWebhook(request: { nodeId: string; rotate?: boolean }): Promise<{ url: string }>;
  nodeAction(request: { nodeId: string; actionId: string; payload?: import("../types.ts").JsonValue }): Promise<NodeActionResult>;
  catalog(): Promise<CatalogResponse>;
  createPack(request: import("../sdk/index.ts").CreatePackRequest): Promise<void>;
  trustPack(request: { packId: string; devMode?: boolean }): Promise<void>;
  setPackOutputTrust(request: { packId: string; trusted: boolean }): Promise<void>;
  resetPack(request: { packId: string }): Promise<void>;
  setPackEnabled(request: { packId: string; enabled: boolean }): Promise<void>;
  setPackDevMode(request: { packId: string; devMode: boolean }): Promise<void>;
  reloadPacks(): Promise<CatalogResponse>;
  agentPromptPreview(request: { nodeId: string }): Promise<AgentPromptPreview>;
  save(doc: FlowspaceDocument): Promise<FlowspaceDocument>;
  revertContainerChange(id: string): Promise<void>;
  /** Clears the external-content mark of a note, for exactly the text the user read. */
  trustNote(request: { nodeId: string; text: string }): Promise<void>;
  writeVariable(request: WriteVariableRequest): Promise<void>;
  launchTrigger(nodeId: string, values: JsonObject): Promise<FlowspaceRun>;
  debugStep(request: DebugStepRequest): Promise<void>;
  generateReport(runId: string, model: TeamModel): Promise<RunReport>;
  importWorkflow(request: WorkflowImportRequest): Promise<WorkflowImportResult>;
  listRoles(): Promise<RoleDefinition[]>;
  saveRole(request: SaveRoleRequest): Promise<RoleDefinition>;
  archiveRole(request: ArchiveTeamAssetRequest): Promise<RoleDefinition>;
  listTeams(): Promise<TeamBlueprint[]>;
  saveTeam(request: SaveTeamRequest): Promise<TeamBlueprint>;
  archiveTeam(request: ArchiveTeamAssetRequest): Promise<TeamBlueprint>;
  listModelRoutes(): Promise<TeamModelRoute[]>;
  plan(req: StartRequest): Promise<LaunchPlan>;
  start(req: StartRequest): Promise<void>;
  rerunFailed(runId: string): Promise<void>;
  extendLoop(req: ExtendLoopRequest): Promise<void>;
  command(runId: string, action: "pause" | "resume" | "cancel"): Promise<void>;
  resumeWatchedStep(runId: string, stepId: string): Promise<void>;
  release(runId: string, tokenId: string, accept: boolean): Promise<void>;
  explainNode(nodeId: string): Promise<NodeExplanation>;
  resolvePending(req: ResolvePendingRequest): Promise<ResolvePendingResult>;
  answerHuman(runId: string, stepId: string, option: string, values?: JsonObject): Promise<void>;
  holdHuman(runId: string, stepId: string, hold: boolean): Promise<void>;
  interceptHumanProposal(runId: string, stepId: string): Promise<void>;
  remindEmission(runId: string, stepId: string): Promise<void>;
  restoreSnapshot(snapshotId: string): Promise<FlowspaceDocument>;
  readReferenceSnapshot(req: { edgeId: string }): Promise<ReferenceSnapshot>;
  refreshDisplay(req: { nodeId: string; read?: boolean }): Promise<DisplayRefresh>;
  inspectEdgePayload(req: InspectEdgeRequest): Promise<EdgePayloadPreview>;
  previewData(req: DataPreviewRequest, signal?: AbortSignal): Promise<DataPreview>;
  bind(req: BindRequest): Promise<FlowNode>;
  display(req: SourceRequest): Promise<FlowNode>;
  sessions(): Promise<SessionBrief[]>;
  workspaces(): Promise<WorkspaceBrief[]>;
  projectStructures(): Promise<WorkspaceStructureBrief[]>;
  gitInspect(cwd?: string): Promise<GitRepoStatus>;
  gitDiff(req: GitDiffRequest): Promise<GitDiffResult>;
  gitAction(req: GitActionRequest): Promise<GitRepoStatus>;
  sessionChanges(sessionId: string): Promise<SessionChangeTurn[]>;
  sessionChangeDiff(
    sessionId: string,
    seq: number,
    fileIndex?: number,
  ): Promise<SessionFileDiffView>;
  sessionTerminals(sessionId: string): Promise<SessionTerminalBrief[]>;
  openSessionTerminal(sessionId: string): Promise<SessionTerminalBrief>;
  readTerminalScreen(
    sessionId: string,
    terminalId?: string,
    lines?: number,
  ): Promise<TerminalScreenSnapshot>;
  workspaceFiles(cwd?: string): Promise<string[]>;
  readWorkspaceFile(path: string, cwd?: string): Promise<WorkspaceFilePreview>;
  retain(node: FlowNode): SessionReference;
  retainTeamMember(member: TeamMemberView): SessionReference;
  interruptTeamMember(sessionId: string): Promise<void>;
  openChat(sessionId: string): void;
  openCanvas(nodeId?: string): void;
  presence(ids: string[]): void;
  stopNode(nodeId: string): Promise<void>;
  takeFocus(): string | undefined;
  setDirectorFocus(nodeId: string, focus: DirectorFocus): Promise<void>;
  dismissPresentation(): Promise<void>;
  revertDirectorBatch(batchId: string): Promise<{ batchId: string; revertedIds: string[]; skippedIds: string[] }>;
  revertDirectorTurn(turnKey: string): Promise<{ turnKey: string; revertedIds: string[]; skippedIds: string[] }>;
  directorFocus(nodeId: string): DirectorFocus | undefined;
  fillConversationDraft(sessionId: string, text: string): void;
}

export type FlowspaceBridge = CanvasBridge;

function value<T>(result: RemoteResult<T>): T {
  if (!result.ok) throw result.error;
  return result.value;
}
export class FlowClient implements CanvasBridge {
  private catalogSync = new ClientCatalog(() => this.catalog());
  private publishedCatalogVersion = -1;
  private snapshot: FlowspaceSnapshot | null = null;
  private hostSnapshot: FlowspaceSnapshot | null = null;
  private pendingPresence?: string[];
  private listeners = new Set<() => void>();
  private stream?: { dispose(): void };
  private focus?: string;
  private directorFocusByNode = new Map<string, DirectorFocus>();
  private connectCount = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private draftSavers = new Map<string, () => Promise<void>>();
  /** Unsent card drafts a freshly bound session starts its native composer with, by node id. */
  private draftSeeds = new Map<string, string>();
  constructor(private ctx: Context) {
    setLanguage(ctx.locale.getLocale().active);
    ctx.effect(() =>
      ctx.locale.subscribe(() => {
        setLanguage(ctx.locale.getLocale().active);
        if (this.snapshot) {
          this.snapshot = { ...this.snapshot };
          this.listeners.forEach(fn => fn());
        }
      }),
    );
    ctx.on("connection/reset", () => {
      this.catalogSync.invalidate();
      if (this.connectCount && !this.disposed) {
        this.read();
      }
    });
    ctx.effect(() =>
      ctx.uiSession.sessionStatus.subscribe(() => {
        if (this.hostSnapshot) this.publish(this.hostSnapshot);
      }),
    );
  }
  private subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };
  useSnapshot = (): FlowspaceSnapshot | null => useSyncExternalStore(this.subscribe, () => this.snapshot);
  useValue = <T,>(read: (snapshot: FlowspaceSnapshot | null) => T): T =>
    useSyncExternalStore(this.subscribe, () => read(this.snapshot));
  private publish(snapshot: FlowspaceSnapshot): void {
    snapshot = this.hostSnapshot ? shareSnapshotValue(this.hostSnapshot, snapshot) : snapshot;
    this.hostSnapshot = snapshot;
    const statuses = this.ctx.uiSession.sessionStatus.getSnapshot();
    const byNode = new Map(snapshot.live.map(item => [item.nodeId, item]));
    const live = snapshot.document.nodes.flatMap((node) => {
      if (!node.sessionId) return [];
      const host = byNode.get(node.id),
        status = statuses.get(node.sessionId as SessionId);
      return [
        {
          nodeId: node.id,
          sessionId: node.sessionId,
          output: host?.output ?? "",
          seq: host?.seq ?? -1,
          running: status?.running ?? host?.running ?? false,
          pendingInput: status?.pendingInteraction
            ? [status.pendingInteraction.kind]
            : [],
          updatedAt: host?.updatedAt,
          effectiveCwd: host?.effectiveCwd,
          changesTurns: host?.changesTurns,
        },
      ];
    });
    const next = { ...snapshot, live: this.snapshot ? shareSnapshotValue(this.snapshot.live, live) : live };
    for (const [nodeId, token] of Object.entries(next.consumedDirectorFocus ?? {})) {
      if (this.directorFocusByNode.get(nodeId)?.token === token) this.directorFocusByNode.delete(nodeId);
    }
    if (this.publishedCatalogVersion === catalogVersion && this.snapshot && (Object.keys(next) as (keyof FlowspaceSnapshot)[]).every(key => this.snapshot![key] === next[key])) return;
    reuseRunHistory(this.snapshot, next);
    this.snapshot = next;
    this.publishedCatalogVersion = catalogVersion;
    this.listeners.forEach((fn) => fn());
  }
  connect(): () => void {
    if (!this.connectCount++) this.read();
    return () => {
      if (!--this.connectCount) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = undefined;
        const active = this.stream;
        this.stream = undefined;
        active?.dispose();
        this.presence([]);
      }
    };
  }
  private read(): void {
    if (this.disposed) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const prev = this.stream;
    this.stream = undefined;
    prev?.dispose();
    const handle = this.ctx.remote.flowspace.follow();
    this.stream = handle;
    void (async () => {
      try {
        for await (const snapshot of handle) {
          await this.catalogSync.synchronize(snapshot.catalogRevision ?? 0);
          if (this.stream === handle && !this.disposed) this.publish(snapshot);
        }
      } catch (e) {
        if (this.stream === handle && this.connectCount > 0 && !this.disposed) {
          console.warn("FlowSpace stream interrupted, reconnecting:", e);
        }
      } finally {
        if (this.stream === handle && this.connectCount > 0 && !this.disposed) {
          this.reconnectTimer = setTimeout(() => {
            if (this.connectCount > 0 && !this.disposed) this.read();
          }, 250);
        }
      }
    })();
  }
  async agentPromptPreview(request: { nodeId: string }): Promise<AgentPromptPreview> {
    return value(await this.ctx.remote.flowspace.agentPromptPreview(request));
  }
  async setPackOutputTrust(request: { packId: string; trusted: boolean }): Promise<void> { value(await this.ctx.remote.flowspace.setPackOutputTrust(request)); }
  async resetPack(request: { packId: string }): Promise<void> { value(await this.ctx.remote.flowspace.resetPack(request)); }
  async createPack(request: import("../sdk/index.ts").CreatePackRequest): Promise<void> {
    value(await this.ctx.remote.flowspace.createPack(request));
  }

  async saveComposite(request: import("../core/composites.ts").SaveCompositeRequest) { return value(await this.ctx.remote.flowspace.saveComposite(request)); }
  async reviewScript(request: { nodeId: string }) { return value(await this.ctx.remote.flowspace.reviewScript(request)); }
  async approveScript(request: { nodeId: string; hash: string }) { value(await this.ctx.remote.flowspace.approveScript(request)); }
  async exportScriptAsPack(request: { nodeId: string; workspace: string; id: string; title: string; description?: string }) { value(await this.ctx.remote.flowspace.exportScriptAsPack(request)); }
  async trustPack(request: { packId: string; devMode?: boolean }): Promise<void> {
    value(await this.ctx.remote.flowspace.trustPack(request));
  }
  async setPackEnabled(request: { packId: string; enabled: boolean }): Promise<void> {
    value(await this.ctx.remote.flowspace.setPackEnabled(request));
  }
  async setPackDevMode(request: { packId: string; devMode: boolean }): Promise<void> {
    value(await this.ctx.remote.flowspace.setPackDevMode(request));
  }
  async reloadPacks(): Promise<CatalogResponse> {
    return value(await this.ctx.remote.flowspace.reloadPacks());
  }
  async messageHistory(request: MessageHistoryRequest): Promise<MessageHistoryResponse> {
    return value(await this.ctx.remote.flowspace.messageHistory(request));
  }
  async setMessageGrant(request: MessageGrantRequest): Promise<void> { value(await this.ctx.remote.flowspace.setMessageGrant(request)); }
  async releaseMessage(request: MessageActionRequest): Promise<void> { value(await this.ctx.remote.flowspace.releaseMessage(request)); }
  async discardMessage(request: MessageActionRequest): Promise<void> { value(await this.ctx.remote.flowspace.discardMessage(request)); }
  async listConnectionAccounts(request: ConnectionAccountListRequest): Promise<ConnectionAccountRecord[]> { return value(await this.ctx.remote.flowspace.listConnectionAccounts(request)); }
  async saveConnectionAccount(request: SaveConnectionAccountRequest): Promise<ConnectionAccountRecord> { return value(await this.ctx.remote.flowspace.saveConnectionAccount(request)); }
  async beginConnectionOAuth(request: BeginConnectionOAuthRequest): Promise<ConnectionOAuthPending> { return value(await this.ctx.remote.flowspace.beginConnectionOAuth(request)); }
  async completeConnectionOAuth(request: CompleteConnectionOAuthRequest): Promise<ConnectionAccountRecord> { return value(await this.ctx.remote.flowspace.completeConnectionOAuth(request)); }
  async revokeConnectionAccount(request: RevokeConnectionAccountRequest): Promise<void> { value(await this.ctx.remote.flowspace.revokeConnectionAccount(request)); }
  async nodeOptions(request: { nodeId: string; field: string; config: JsonObject }): Promise<Array<{ label: string; value: string }>> { return value(await this.ctx.remote.flowspace.nodeOptions(request)); }
  async sampleTrigger(request: { nodeId: string }): Promise<ContextSnapshot | null> { return value(await this.ctx.remote.flowspace.sampleTrigger(request)); }
  async drainTrigger(request: { nodeId: string }): Promise<void> { value(await this.ctx.remote.flowspace.drainTrigger(request)); }
  async skipTriggerInbox(request: { nodeId: string }): Promise<void> { value(await this.ctx.remote.flowspace.skipTriggerInbox(request)); }
  async triggerWebhook(request: { nodeId: string; rotate?: boolean }): Promise<{ url: string }> { return value(await this.ctx.remote.flowspace.triggerWebhook(request)); }
  async nodeAction(request: { nodeId: string; actionId: string; payload?: import("../types.ts").JsonValue }): Promise<NodeActionResult> {
    return value(await this.ctx.remote.flowspace.nodeAction(request));
  }
  async catalog(): Promise<CatalogResponse> {
    return value(await this.ctx.remote.flowspace.catalog());
  }
  async save(doc: FlowspaceDocument): Promise<FlowspaceDocument> {
    const clean = sanitizeDocumentForWire(doc);
    return value(await this.ctx.remote.flowspace.save(clean));
  }
  async revertContainerChange(id: string): Promise<void> {
    value(await this.ctx.remote.flowspace.revertContainerChange(id));
  }
  async trustNote(request: { nodeId: string; text: string }): Promise<void> {
    value(await this.ctx.remote.flowspace.trustNote(request));
  }
  async writeVariable(request: WriteVariableRequest): Promise<void> {
    value(await this.ctx.remote.flowspace.writeVariable(request));
  }
  async launchTrigger(nodeId: string, values: JsonObject) {
    return value(await this.ctx.remote.flowspace.launchTrigger({ nodeId, values }));
  }
  async debugStep(request: DebugStepRequest) {
    value(await this.ctx.remote.flowspace.debugStep(request));
  }
  async generateReport(runId: string, model: TeamModel) {
    return value(await this.ctx.remote.flowspace.generateReport({ runId, model }));
  }
  async importWorkflow(request: WorkflowImportRequest): Promise<WorkflowImportResult> {
    return value(await this.ctx.remote.flowspace.importWorkflow(request));
  }
  async dismissPresentation(): Promise<void> {
    const remote = this.ctx.remote.flowspace as unknown as { dismissPresentation(): Promise<RemoteResult<void>> };
    value(await remote.dismissPresentation());
  }
  async revertDirectorBatch(batchId: string) {
    const remote = this.ctx.remote.flowspace as unknown as { revertDirectorBatch(batchId: string): Promise<RemoteResult<{ batchId: string; revertedIds: string[]; skippedIds: string[] }>> };
    return value(await remote.revertDirectorBatch(batchId));
  }
  async revertDirectorTurn(turnKey: string) {
    const remote = this.ctx.remote.flowspace as unknown as { revertDirectorTurn(turnKey: string): Promise<RemoteResult<{ turnKey: string; revertedIds: string[]; skippedIds: string[] }>> };
    return value(await remote.revertDirectorTurn(turnKey));
  }
  directorFocus(nodeId: string): DirectorFocus | undefined {
    const focus = this.directorFocusByNode.get(nodeId);
    return focus ? structuredClone(focus) : undefined;
  }
  fillConversationDraft(sessionId: string, text: string): void {
    const scope = this.ctx.sessions.scope(sessionId as SessionId);
    if (scope) this.ctx.conversation.input.for(scope).setDraft(text);
  }
  async setDirectorFocus(nodeId: string, focus: DirectorFocus): Promise<void> {
    this.directorFocusByNode.set(nodeId, structuredClone(focus));
    this.listeners.forEach((fn) => fn());
    const remote = this.ctx.remote.flowspace as unknown as { setDirectorFocus(request: { nodeId: string; focus: DirectorFocus }): Promise<RemoteResult<void>> };
    value(await remote.setDirectorFocus({ nodeId, focus }));
  }
  async listRoles(): Promise<RoleDefinition[]> {
    return value(await this.ctx.remote.flowspace.listRoles());
  }
  async saveRole(request: SaveRoleRequest): Promise<RoleDefinition> {
    return value(await this.ctx.remote.flowspace.saveRole(request));
  }
  async archiveRole(request: ArchiveTeamAssetRequest): Promise<RoleDefinition> {
    return value(await this.ctx.remote.flowspace.archiveRole(request));
  }
  async listTeams(): Promise<TeamBlueprint[]> {
    return value(await this.ctx.remote.flowspace.listTeams());
  }
  async saveTeam(request: SaveTeamRequest): Promise<TeamBlueprint> {
    return value(await this.ctx.remote.flowspace.saveTeam(request));
  }
  async archiveTeam(request: ArchiveTeamAssetRequest): Promise<TeamBlueprint> {
    return value(await this.ctx.remote.flowspace.archiveTeam(request));
  }
  async listModelRoutes(): Promise<TeamModelRoute[]> {
    return value(await this.ctx.remote.flowspace.listModelRoutes());
  }
  async plan(req: StartRequest): Promise<LaunchPlan> {
    await Promise.all([...this.draftSavers.values()].map((save) => save()));
    return value(await this.ctx.remote.flowspace.plan(req));
  }
  async start(req: StartRequest): Promise<void> {
    await Promise.all([...this.draftSavers.values()].map((save) => save()));
    const run = value(await this.ctx.remote.flowspace.start(req));
    for (const step of run.steps) {
      const scope =
        step.sessionId && this.ctx.sessions.scope(step.sessionId as SessionId);
      if (!scope) continue;
      const input = this.ctx.conversation.input.for(scope);
      if (input.state.getSnapshot().draft.trim() === step.task)
        input.setDraft("");
    }
  }
  async rerunFailed(runId: string): Promise<void> {
    value(await this.ctx.remote.flowspace.rerunFailed({ runId }));
  }
  async extendLoop(req: ExtendLoopRequest): Promise<void> {
    value(await this.ctx.remote.flowspace.extendLoop(req));
  }
  async command(
    runId: string,
    action: "pause" | "resume" | "cancel",
  ): Promise<void> {
    value(await this.ctx.remote.flowspace.command({ runId, action }));
  }
  async resumeWatchedStep(runId: string, stepId: string): Promise<void> {
    const remote = this.ctx.remote.flowspace as unknown as {
      resumeWatchedStep(request: { runId: string; stepId: string }): Promise<RemoteResult<void>>;
    };
    value(await remote.resumeWatchedStep({ runId, stepId }));
  }
  async release(
    runId: string,
    tokenId: string,
    accept: boolean,
  ): Promise<void> {
    value(await this.ctx.remote.flowspace.release({ runId, tokenId, accept }));
  }
  async explainNode(nodeId: string): Promise<NodeExplanation> {
    return value(await this.ctx.remote.flowspace.explainNode({ nodeId }));
  }
  async resolvePending(req: ResolvePendingRequest): Promise<ResolvePendingResult> {
    const res = value(await this.ctx.remote.flowspace.resolvePending(req));
    if (res.openSessionId) this.openChat(res.openSessionId);
    return res;
  }
  async restoreSnapshot(snapshotId: string): Promise<FlowspaceDocument> {
    return value(
      await this.ctx.remote.flowspace.restoreSnapshot({ snapshotId }),
    );
  }
  async answerHuman(runId: string, stepId: string, option: string, values?: JsonObject): Promise<void> {
    value(await this.ctx.remote.flowspace.answerHuman({ runId, stepId, option, values }));
  }
  async holdHuman(runId: string, stepId: string, hold: boolean): Promise<void> {
    const remote = this.ctx.remote.flowspace as unknown as {
      holdHuman(request: { runId: string; stepId: string; hold: boolean }): Promise<RemoteResult<void>>;
    };
    value(await remote.holdHuman({ runId, stepId, hold }));
  }
  async interceptHumanProposal(runId: string, stepId: string): Promise<void> {
    const remote = this.ctx.remote.flowspace as unknown as {
      interceptHumanProposal(request: { runId: string; stepId: string }): Promise<RemoteResult<void>>;
    };
    value(await remote.interceptHumanProposal({ runId, stepId }));
  }
  async remindEmission(runId: string, stepId: string): Promise<void> {
    value(await this.ctx.remote.flowspace.remindEmission({ runId, stepId }));
  }
  async readReferenceSnapshot(req: { edgeId: string }): Promise<ReferenceSnapshot> {
    return value(await this.ctx.remote.flowspace.readReferenceSnapshot(req));
  }
  async refreshDisplay(req: { nodeId: string; read?: boolean }): Promise<DisplayRefresh> {
    return value(await this.ctx.remote.flowspace.refreshDisplay(req));
  }

  async inspectEdgePayload(
    req: InspectEdgeRequest,
  ): Promise<EdgePayloadPreview> {
    return value(await this.ctx.remote.flowspace.inspectEdgePayload(req));
  }
  async previewData(req: DataPreviewRequest, signal?: AbortSignal): Promise<DataPreview> {
    return value(await this.ctx.remote.flowspace.previewData(req, signal));
  }
  async bind(req: BindRequest): Promise<FlowNode> {
    const node = value(await this.ctx.remote.flowspace.bind(req));
    if (node.draft.trim()) this.draftSeeds.set(node.id, node.draft);
    return node;
  }
  async display(req: SourceRequest): Promise<FlowNode> {
    return value(await this.ctx.remote.flowspace.display(req));
  }
  async sessions(): Promise<SessionBrief[]> {
    return value(await this.ctx.remote.flowspace.sessions());
  }
  async stopNode(nodeId: string): Promise<void> {
    value(await this.ctx.remote.flowspace.stopNode(nodeId));
  }
  async workspaces(): Promise<WorkspaceBrief[]> {
    return value(await this.ctx.remote.flowspace.workspaces());
  }
  async projectStructures(): Promise<WorkspaceStructureBrief[]> {
    return value(await this.ctx.remote.flowspace.projectStructures());
  }
  async gitInspect(cwd?: string): Promise<GitRepoStatus> {
    return value(await this.ctx.remote.flowspace.gitInspect({ cwd }));
  }
  async gitDiff(req: GitDiffRequest): Promise<GitDiffResult> {
    return value(await this.ctx.remote.flowspace.gitDiff(req));
  }
  async gitAction(req: GitActionRequest): Promise<GitRepoStatus> {
    return value(await this.ctx.remote.flowspace.gitAction(req));
  }
  async sessionChanges(sessionId: string): Promise<SessionChangeTurn[]> {
    return value(
      await this.ctx.remote.flowspace.sessionChanges({ sessionId }),
    );
  }
  async sessionChangeDiff(
    sessionId: string,
    seq: number,
    fileIndex?: number,
  ): Promise<SessionFileDiffView> {
    return value(
      await this.ctx.remote.flowspace.sessionChangeDiff({
        sessionId,
        seq,
        fileIndex,
      }),
    );
  }
  async sessionTerminals(sessionId: string): Promise<SessionTerminalBrief[]> {
    return value(
      await this.ctx.remote.flowspace.sessionTerminals({ sessionId }),
    );
  }
  async openSessionTerminal(sessionId: string): Promise<SessionTerminalBrief> {
    return value(
      await this.ctx.remote.flowspace.openSessionTerminal({ sessionId }),
    );
  }
  async readTerminalScreen(
    sessionId: string,
    terminalId?: string,
    lines?: number,
  ): Promise<TerminalScreenSnapshot> {
    return value(
      await this.ctx.remote.flowspace.readTerminalScreen({
        sessionId,
        terminalId,
        lines,
      }),
    );
  }
  async workspaceFiles(cwd?: string): Promise<string[]> {
    return value(await this.ctx.remote.flowspace.workspaceFiles({ cwd }));
  }
  async readWorkspaceFile(
    path: string,
    cwd?: string,
  ): Promise<WorkspaceFilePreview> {
    return value(
      await this.ctx.remote.flowspace.readWorkspaceFile({ path, cwd }),
    );
  }
  retain(node: FlowNode): SessionReference {
    const reference = this.ctx.sessions.retain(node.sessionId as SessionId, {
      source: "flowspace",
    });
    void reference.ready.then((binding) => {
      this.ctx.conversation.input.requestDraftInitialization(binding, {
        prompt: node.draft,
        whenDraftExists: "keep",
      });
    });
    return reference;
  }
  retainTeamMember(member: TeamMemberView): SessionReference {
    return this.ctx.sessions.retain({
      parentSessionId: member.parentId as SessionId,
      childSessionId: member.sessionId as SessionId,
      mode: member.mode === "external" ? "unknown" : member.mode,
    }, { source: "flowspace" });
  }
  async interruptTeamMember(sessionId: string): Promise<void> {
    value(await this.ctx.remote.subagents.interruptByUser(sessionId as SessionId));
  }
  watchDraft(actx: Context, nodeId: string): () => void {
    const input = this.ctx.conversation.input.for(actx);
    const seed = this.draftSeeds.get(nodeId);
    this.draftSeeds.delete(nodeId);
    if (seed && !input.state.getSnapshot().draft.trim()) input.setDraft(seed);
    const node = this.hostSnapshot?.document.nodes.find(node => node.id === nodeId);
    const persist = createDraftPersistence(nodeId, node ? { draft: node.draft,
      docRevision: this.hostSnapshot?.document.docRevision ?? 0 } : undefined,
      async request => value(await this.ctx.remote.flowspace.draft(request)));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = async (): Promise<void> => {
      clearTimeout(timer);
      const draft = input.state.getSnapshot().draft;
      await persist(draft);
    };
    this.draftSavers.set(nodeId, flush);
    const save = (): void => {
      void flush().catch((error) => input.notify("error", String(error)));
    };
    let previousDraft = input.state.getSnapshot().draft;
    const stop = input.state.subscribe(() => {
      clearTimeout(timer);
      const current = input.state.getSnapshot().draft;
      const cleared = previousDraft !== "" && current === "";
      previousDraft = current;
      // Native submission clears its editor before the user types another prompt.
      // Keep that acknowledgement in the queue even when both changes happen within 400 ms.
      if (cleared) save(); else timer = setTimeout(save, 400);
    });
    return () => {
      stop();
      clearTimeout(timer);
      this.draftSavers.delete(nodeId);
      void Promise.resolve()
        .then(flush)
        .catch(() => {
          /* Remote can be withdrawn before an unmount cleanup. */
        });
    };
  }
  openChat(sessionId: string): void {
    this.ctx.uiWorkspace.openSession(sessionId as SessionId);
  }
  openCanvas(nodeId?: string): void {
    this.focus = nodeId;
    this.ctx.layout.selectPanel("flowspace" as MainPanelId);
    if (nodeId && this.snapshot) {
      this.snapshot = { ...this.snapshot };
      this.listeners.forEach(fn => fn());
    }
  }
  takeFocus(): string | undefined {
    const id = this.focus;
    this.focus = undefined;
    return id;
  }
  presence(ids: string[]): void {
    const queued = this.pendingPresence !== undefined;
    this.pendingPresence = ids;
    if (queued) return;
    void Promise.resolve()
      .then(() => {
        const latest = this.pendingPresence!;
        this.pendingPresence = undefined;
        return this.ctx.remote.flowspace.canvasPresence(latest);
      })
      .then(value)
      .catch(() => {
        /* The namespace may already be withdrawn during plugin teardown. */
      });
  }
  dispose(): void {
    this.disposed = true;
    this.catalogSync.dispose();
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const active = this.stream;
    this.stream = undefined;
    active?.dispose();
    this.listeners.clear();
    this.draftSavers.clear();
    this.draftSeeds.clear();
  }
}
