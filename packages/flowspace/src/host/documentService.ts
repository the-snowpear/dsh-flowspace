import { reconcileLoadoutReceipts, referenceBindingKey } from "../core/agentSlots.ts";
import { scriptType } from "../core/nodes/script.ts";
import { cloneMessageLinks } from "../core/nodeFields.ts";
import { canonicalJson } from "../core/utils.ts";
import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session";
import type { Domain } from "@deepseek-ai/dsh-storage-domain";
import { mergeResultPort } from "../core/connect.ts";
import { snapshotPatch } from "../core/display.ts";
import { migrateDocument, migrateRun } from "../core/migrate.ts";
import { inheritTaint, isUntrusted } from "../core/untrusted.ts";
import { rebaseContainerChanges } from "../core/containers.ts";
import {
  emptyDocument,
  newEdge,
  newNode,
  sanitizeDocumentForWire,
  syncUntitledAgentNode,
  syncUntitledAgentTitles,
  uid,
  workflowNodes,
} from "../core/document.ts";
import { laneTitle } from "../core/fanout.ts";
import { mergePendingGeneration, stampGeneratedBatch } from "../core/generation.ts";
import { mergePendingDirectorBatches } from "../core/documentPatch.ts";
import { copyBoundNodeFields } from "../core/nodeFields.ts";
import { triggerNode } from "../core/nodes/interactions.ts";
import { reconcileResolvedPorts } from "../core/nodes/catalog.ts";
import { clearOperationApproval, disableTrigger } from "../core/nodes/policy.ts";
import type { Scheduler } from "../core/scheduler.ts";
import { isTeamNode, staffedIds } from "../core/team.ts";
import type {
  BindRequest,
  DraftRequest,
  DraftResult,
  FlowNode,
  FlowspaceDocument,
  GenerateReportRequest,
  RestoreSnapshotRequest,
  RunReport,
  SourceRequest,
  TeamDependencies,
  TeamModel,
  WorkflowImportRequest,
  WorkflowImportResult,
} from "../types.ts";
import type { ContainerStore } from "./containers.ts";
import type { DataFileWatch } from "./dataFileWatch.ts";
import { resolveStaticFanout } from "./dataPreview.ts";
import { reconcileFanoutDrafts } from "./fanoutDrafts.ts";
import { validateTriggers } from "./nodes/interactions.ts";
import { ArenaStore, buildReport } from "./nodes/play.ts";
import type { ReferenceService } from "./referenceService.ts";
import type { DshRuntime } from "./runtime.ts";
import type { SessionIngestor } from "./sessionIngestor.ts";
import { MAX_CONTROL_AUDIT, pruneHostState, type FlowspaceHostState } from "./state.ts";
import {
  checkDocument,
  documentSchema,
  type flowspaceDomain,
  legacyDocumentSchema,
  legacyWorkflowTemplateSchema,
} from "./storage.ts";
import type { TeamAssets } from "./teamAssets.ts";
import type { TeamRuntime } from "./teamRuntime.ts";
import type { WorkspaceFs } from "./workspaceFs.ts";

const STRUCTURE_TRANSIENT_FIELDS = new Set([
  "viewport", "prefs", "tab", "window", "nudge", "collapsed", "subAgentsExpanded",
  "continuationCollapsed", "gitTab", "sentVersion", "currentVersion", "lastSubmittedTask",
  "directorRevision", "generatedRevision", "x", "y", "width", "height", "draft", "taint", "agentAuthoredApproved", "loadoutSentVersions",
]);
function structureFingerprint(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return JSON.stringify(value);
  return JSON.stringify(Object.fromEntries(
    Object.entries(value).filter(([key]) => !STRUCTURE_TRANSIENT_FIELDS.has(key)),
  ));
}

/** Hydrates document, templates, snapshots, and runs from storage on startup. */
export async function loadInitialHostState(
  domain: Domain<typeof flowspaceDomain>,
  workspaceFs: WorkspaceFs,
  state: FlowspaceHostState,
): Promise<void> {
  const storedDoc = sanitizeDocumentForWire(
    structuredClone(domain.table("documents").get("main") ?? emptyDocument()),
  );
  const storedTemplates = [...domain.table("templates").entries()].map(
    ([, tpl]) => structuredClone(tpl),
  );
  const storedSnapshots = [...domain.table("snapshots").entries()]
    .map(([, snap]) => structuredClone(snap))
    .sort((a, b) => b.createdAt - a.createdAt);

  if (storedTemplates.length) {
    storedDoc.templates = storedTemplates;
  } else if (storedDoc.templates?.length) {
    for (const tpl of storedDoc.templates) {
      await domain.table("templates").put(tpl.id, structuredClone(tpl));
    }
  }
  if (storedSnapshots.length) {
    storedDoc.snapshots = storedSnapshots;
  } else if (storedDoc.snapshots?.length) {
    for (const snap of storedDoc.snapshots) {
      await domain.table("snapshots").put(snap.id, structuredClone(snap));
    }
  }

  checkDocument(storedDoc, { mode: "load" });
  validateTriggers(storedDoc);
  syncUntitledAgentTitles(storedDoc);
  state.doc = sanitizeDocumentForWire(storedDoc);
  for (const n of state.doc.nodes) {
    workspaceFs.trackWorktree(n.worktreePath);
  }
  state.runs = [...domain.table("runs").entries()]
    .map(([, r]) => structuredClone(r))
    .sort((a, b) => a.createdAt - b.createdAt);
  for (const run of state.runs) migrateRun(run);
  state.watches = [...domain.table("watches").entries()]
    .map(([, watch]) => structuredClone(watch))
    .sort((a, b) => a.createdAt - b.createdAt);
  state.directorBatches = [...domain.table("director_batches").entries()]
    .map(([, batch]) => structuredClone(batch))
    .sort((a, b) => a.resultDirectorRevision - b.resultDirectorRevision)
    .slice(-100);
  const latestDirectorRevision = state.directorBatches.at(-1)?.resultDirectorRevision;
  if (latestDirectorRevision !== undefined && (state.doc.directorRevision ?? 0) < latestDirectorRevision) state.doc.directorRevision = latestDirectorRevision;
  state.controlAudit = [...domain.table("control_audit").entries()]
    .map(([, entry]) => structuredClone(entry))
    .sort((a, b) => a.at - b.at)
    .slice(-MAX_CONTROL_AUDIT);
  state.elementRevs.nodes.clear();
  state.elementRevs.edges.clear();
  const revision = state.doc.docRevision ?? 0;
  for (const node of state.doc.nodes) state.elementRevs.nodes.set(node.id, revision);
  for (const edge of state.doc.edges) state.elementRevs.edges.set(edge.id, revision);
  for (const link of state.doc.messageLinks ?? []) state.elementRevs.edges.set("message:" + link.id, revision);
}

export interface DocumentServiceDeps {
  ctx: Context;
  domain: Domain<typeof flowspaceDomain>;
  state: FlowspaceHostState;
  arena: ArenaStore;
  teamAssets: TeamAssets;
  teams: TeamRuntime;
  runtime: DshRuntime;
  workspaceFs: WorkspaceFs;
  getScheduler: () => Scheduler;
  getContainers: () => ContainerStore;
  getDataFileWatch: () => DataFileWatch;
  getReferences: () => ReferenceService;
  resolvePackEdit?(previous: FlowspaceDocument, next: FlowspaceDocument): Promise<void>;
  getIngestor: () => SessionIngestor;
  publish: () => void;
}

/**
 * Owns Host document mutations, dirty-tracked storage persistence, workflow import,
 * snapshot restore, agent session binding, display extraction, and run report generation.
 */
export class DocumentService {
  private deferredPersistTimer?: ReturnType<typeof setTimeout>;
  private reportRequests = new Map<string, Promise<RunReport>>();
  private lastDocJson?: string;
  private lastTemplateJson = new Map<string, string>();
  private lastSnapshotJson = new Map<string, string>();
  private lastRunJson = new Map<string, string>();
  private lastDirectorJson = new Map<string, string>();
  private lastAuditJson = new Map<string, string>();
  private lastWatchJson = new Map<string, string>();
  private settledArenaRuns = new Set<string>();

  constructor(private readonly deps: DocumentServiceDeps) {
    this.seedPersistedState();
  }

  /** Captures initial storage signatures so subsequent `persist()` only writes dirty rows. */
  seedPersistedState(): void {
    const { state } = this.deps;
    const cleanDoc = sanitizeDocumentForWire(state.doc);
    const revision = cleanDoc.docRevision ?? 0;
    state.elementRevs.nodes.clear();
    state.elementRevs.edges.clear();
    state.layoutRevs.clear();
    state.draftRevs.clear();
    for (const node of cleanDoc.nodes) {
      state.elementRevs.nodes.set(node.id, revision);
      state.layoutRevs.set(node.id, revision);
      state.draftRevs.set(node.id, revision);
    }
    for (const edge of cleanDoc.edges) state.elementRevs.edges.set(edge.id, revision);
    for (const link of cleanDoc.messageLinks ?? []) state.elementRevs.edges.set("message:" + link.id, revision);
    this.lastDocJson = JSON.stringify(cleanDoc);
    this.lastTemplateJson.clear();
    for (const tpl of cleanDoc.templates ?? []) {
      this.lastTemplateJson.set(tpl.id, JSON.stringify(tpl));
    }
    this.lastSnapshotJson.clear();
    for (const snap of cleanDoc.snapshots ?? []) {
      this.lastSnapshotJson.set(snap.id, JSON.stringify(snap));
    }
    this.lastRunJson.clear();
    for (const run of state.runs) {
      this.lastRunJson.set(run.id, JSON.stringify(run));
    }
    this.lastDirectorJson = new Map(state.directorBatches.slice(-100).map(batch => [batch.id, JSON.stringify(batch)]));
    this.lastAuditJson = new Map(state.controlAudit.slice(-MAX_CONTROL_AUDIT).map(entry => [entry.id, JSON.stringify(entry)]));
    this.lastWatchJson = new Map(state.watches.map(watch => [watch.id, JSON.stringify(watch)]));
  }

  schedulePersist(): void {
    clearTimeout(this.deferredPersistTimer);
    this.deferredPersistTimer = setTimeout(() => {
      void this.deps.getScheduler().transact(() => this.persist({ silent: true })).catch((e) =>
        this.deps.ctx.logger.warn("FlowSpace deferred persist: %s", e),
      );
    }, 350);
  }

  async persist(options?: { silent?: boolean }): Promise<void> {
    clearTimeout(this.deferredPersistTimer);
    const { domain, state, arena, getReferences, publish } = this.deps;
    getReferences().syncLiveReferenceVersions(state.doc);
    const cleanDoc = sanitizeDocumentForWire(state.doc);
    const priorPersisted = this.lastDocJson ? JSON.parse(this.lastDocJson) as FlowspaceDocument : undefined;
    let docRevision = Math.max(cleanDoc.docRevision ?? 0, priorPersisted?.docRevision ?? 0);
    const priorNodes = new Map((priorPersisted?.nodes ?? []).map((node) => [node.id, node]));
    const priorEdges = new Map((priorPersisted?.edges ?? []).map((edge) => [edge.id, edge]));
    const advance = () => { docRevision += 1; return docRevision; };
    const priorDoc = state.doc;
    const priorRevs = {
      nodes: new Map(state.elementRevs.nodes),
      edges: new Map(state.elementRevs.edges),
      settings: state.elementRevs.settings,
      layout: new Map(state.layoutRevs),
      drafts: new Map(state.draftRevs),
    };
    const nextNodes = new Map(state.elementRevs.nodes);
    const nextEdges = new Map(state.elementRevs.edges);
    let nextSettings = state.elementRevs.settings;
    const nextLayout = new Map(state.layoutRevs);
    const nextDrafts = new Map(state.draftRevs);
    for (const node of cleanDoc.nodes) {
      const previous = priorNodes.get(node.id);
      const structureChanged = !previous || structureFingerprint(previous) !== structureFingerprint(node);
      const layoutChanged = !previous || JSON.stringify([previous.x, previous.y, previous.width, previous.height]) !== JSON.stringify([node.x, node.y, node.width, node.height]);
      const draftChanged = !previous || previous.draft !== node.draft;
      if (!structureChanged && !layoutChanged && !draftChanged) continue;
      const revision = advance();
      if (structureChanged) nextNodes.set(node.id, revision);
      if (layoutChanged) nextLayout.set(node.id, revision);
      if (draftChanged) nextDrafts.set(node.id, revision);
    }
    for (const edge of cleanDoc.edges) {
      const previous = priorEdges.get(edge.id);
      if (!previous || structureFingerprint(previous) !== structureFingerprint(edge)) nextEdges.set(edge.id, advance());
    }
    const priorLinks = new Map((priorPersisted?.messageLinks ?? []).map(link => [link.id, link]));
    for (const link of cleanDoc.messageLinks ?? []) if (structureFingerprint(link) !== structureFingerprint(priorLinks.get(link.id)))
      nextEdges.set("message:" + link.id, advance());
    for (const id of priorLinks.keys()) if (!cleanDoc.messageLinks?.some(link => link.id === id)) { advance(); nextEdges.delete("message:" + id); }
    if (priorPersisted && structureFingerprint(priorPersisted.settings) !== structureFingerprint(cleanDoc.settings)) {
      nextSettings = advance();
    }
    for (const id of priorNodes.keys()) if (!cleanDoc.nodes.some((node) => node.id === id)) {
      advance();
      nextNodes.delete(id);
      nextLayout.delete(id);
      nextDrafts.delete(id);
    }
    for (const id of priorEdges.keys()) if (!cleanDoc.edges.some((edge) => edge.id === id)) {
      advance();
      nextEdges.delete(id);
    }
    if (docRevision > 0 || cleanDoc.docRevision !== undefined) cleanDoc.docRevision = docRevision;
    else delete cleanDoc.docRevision;

    const docJson = JSON.stringify(cleanDoc);
    if (docJson !== this.lastDocJson) {
      try {
        for (const previous of priorNodes.values()) {
          if (previous.flowType !== scriptType) continue;
          const current = cleanDoc.nodes.find(node => node.id === previous.id);
          if (current?.flowType !== previous.flowType || current?.config?.code !== previous.config?.code ||
              canonicalJson(current?.config?.permissions) !== canonicalJson(previous.config?.permissions)) {
            await domain.table("script_grants").delete(previous.id);
          }
        }
        await domain.table("documents").put("main", structuredClone(cleanDoc));
      } catch (error) {
        state.doc = priorDoc;
        state.elementRevs.nodes = priorRevs.nodes;
        state.elementRevs.edges = priorRevs.edges;
        state.elementRevs.settings = priorRevs.settings;
        state.layoutRevs = priorRevs.layout;
        state.draftRevs = priorRevs.drafts;
        throw error;
      }
      this.lastDocJson = docJson;
    }
    state.elementRevs.nodes = nextNodes;
    state.elementRevs.edges = nextEdges;
    state.elementRevs.settings = nextSettings;
    state.layoutRevs = nextLayout;
    state.draftRevs = nextDrafts;
    state.doc = cleanDoc;

    for (const batch of state.directorBatches) {
      const created = [...batch.createdNodeIds, ...batch.createdEdgeIds, ...(batch.createdMessageLinkIds ?? [])];
      if (created.length && created.every((id) => !cleanDoc.nodes.some((node) => node.id === id) && !cleanDoc.edges.some((edge) => edge.id === id) && !cleanDoc.messageLinks?.some(link => link.id === id))) {
        for (const id of created) if (batch.elementStatuses[id] === "applied") batch.elementStatuses[id] = "reverted";
      }
    }

    let directorTable: ReturnType<typeof domain.table> | undefined;
    try { directorTable = domain.table("director_batches"); } catch { directorTable = undefined; }
    const retainedDirector = state.directorBatches.slice(-100);
    if (directorTable) {
      const retainedDirectorIds = new Set(retainedDirector.map((batch) => batch.id));
      for (const id of directorTable.keys()) if (!retainedDirectorIds.has(id)) {
        await directorTable.delete(id);
        this.lastDirectorJson.delete(id);
      }
      for (const batch of retainedDirector) {
        const json = JSON.stringify(batch);
        if (this.lastDirectorJson.get(batch.id) === json) continue;
        await directorTable.put(batch.id, structuredClone(batch));
        this.lastDirectorJson.set(batch.id, json);
      }
    }
    let auditTable: ReturnType<typeof domain.table> | undefined;
    try { auditTable = domain.table("control_audit"); } catch { auditTable = undefined; }
    if (auditTable) {
      const retainedAudit = state.controlAudit.slice(-MAX_CONTROL_AUDIT);
      const retainedIds = new Set(retainedAudit.map((entry) => entry.id));
      for (const id of auditTable.keys()) if (!retainedIds.has(id)) {
        await auditTable.delete(id);
        this.lastAuditJson.delete(id);
      }
      for (const entry of retainedAudit) {
        const json = JSON.stringify(entry);
        if (this.lastAuditJson.get(entry.id) === json) continue;
        await auditTable.put(entry.id, structuredClone(entry));
        this.lastAuditJson.set(entry.id, json);
      }
    }

    const templatesTable = domain.table("templates");
    const retainedTemplates = new Set(
      (cleanDoc.templates ?? []).map((t) => t.id),
    );
    for (const id of templatesTable.keys()) {
      if (!retainedTemplates.has(id)) {
        await templatesTable.delete(id);
        this.lastTemplateJson.delete(id);
      }
    }
    for (const tpl of cleanDoc.templates ?? []) {
      const json = JSON.stringify(tpl);
      if (this.lastTemplateJson.get(tpl.id) !== json) {
        await templatesTable.put(tpl.id, structuredClone(tpl));
        this.lastTemplateJson.set(tpl.id, json);
      }
    }

    const snapshotsTable = domain.table("snapshots");
    const retainedSnapshots = new Set(
      (cleanDoc.snapshots ?? []).map((s) => s.id),
    );
    for (const id of snapshotsTable.keys()) {
      if (!retainedSnapshots.has(id)) {
        await snapshotsTable.delete(id);
        this.lastSnapshotJson.delete(id);
      }
    }
    for (const snap of cleanDoc.snapshots ?? []) {
      const json = JSON.stringify(snap);
      if (this.lastSnapshotJson.get(snap.id) !== json) {
        await snapshotsTable.put(snap.id, structuredClone(snap));
        this.lastSnapshotJson.set(snap.id, json);
      }
    }

    const runsTable = domain.table("runs");
    const retainedRuns = new Set(state.runs.map((r) => r.id));
    for (const id of runsTable.keys()) {
      if (!retainedRuns.has(id)) {
        await runsTable.delete(id);
        this.lastRunJson.delete(id);
        this.settledArenaRuns.delete(id);
      }
    }
    for (const run of state.runs) {
      const json = JSON.stringify(run);
      if (this.lastRunJson.get(run.id) !== json) {
        await runsTable.put(run.id, structuredClone(run));
        this.lastRunJson.set(run.id, json);
      }
      if (run.state === "completed" && !this.settledArenaRuns.has(run.id)) {
        await arena.settle(run);
        this.settledArenaRuns.add(run.id);
      }
    }
    let watchesTable: ReturnType<typeof domain.table> | undefined;
    try { watchesTable = domain.table("watches"); } catch { watchesTable = undefined; }
    if (watchesTable) {
      const retainedWatches = new Set(state.watches.map((watch) => watch.id));
      for (const id of watchesTable.keys()) {
        if (!retainedWatches.has(id)) {
          await watchesTable.delete(id);
          this.lastWatchJson.delete(id);
        }
      }
      for (const watch of state.watches) {
        const json = JSON.stringify(watch);
        if (this.lastWatchJson.get(watch.id) === json) continue;
        await watchesTable.put(watch.id, structuredClone(watch));
        this.lastWatchJson.set(watch.id, json);
      }
    }
    if (!options?.silent) publish();
  }

  async availableModel(index: string): Promise<TeamModel> {
    const models = await this.deps.teamAssets.listModelRoutes();
    const fixtures = models.filter((model) => model.provider === "flowspace-test");
    const routes = fixtures.length ? fixtures : models;
    if (!routes.length) throw new Error("请先配置可用的模型");
    const { provider, model } = routes[(Number(index) || 0) % routes.length];
    return { provider, model };
  }

  async save(document: FlowspaceDocument): Promise<FlowspaceDocument> {
    const { state } = this.deps;
    const submittedRevision = Math.min(document.docRevision ?? state.doc.docRevision ?? 0, state.doc.docRevision ?? 0);
    return this.deps.getScheduler().transact(() => {
      const next = documentSchema.parse(sanitizeDocumentForWire(document));
      if (next.id === state.doc.id) {
        const currentNodes = new Map(state.doc.nodes.map(node => [node.id, node]));
        for (const node of next.nodes) {
          const current = currentNodes.get(node.id);
          if (current && (state.draftRevs.get(node.id) ?? 0) > submittedRevision) node.draft = current.draft;
        }
      }
      next.docRevision = this.deps.state.doc.docRevision;
      if (next.directorRevision !== undefined) {
        next.directorRevision = Math.min(next.directorRevision, this.deps.state.doc.directorRevision ?? 0);
      }
      return this.saveDocument(next);
    });
  }

  async saveDocument(
    next: FlowspaceDocument,
    portable = false,
    importedAssets?: TeamDependencies,
  ): Promise<FlowspaceDocument> {
    const {
      ctx,
      state,
      teams,
      teamAssets,
      runtime,
      workspaceFs,
      getContainers,
      getDataFileWatch,
      getReferences,
    } = this.deps;
    const previous = state.doc;
    const directorWrite = (next.directorRevision ?? 0) > (previous.directorRevision ?? 0);
    if (!portable && next.id === previous.id) {
      next = rebaseContainerChanges(next, getContainers().changes());
    }
    next.containerRevision = previous.containerRevision;
    if (!portable) next = mergePendingGeneration(next, previous);
    const unseenDirectorBatches = !portable && (next.directorRevision ?? 0) < (previous.directorRevision ?? 0)
      ? state.directorBatches.filter((batch) => batch.resultDirectorRevision > (next.directorRevision ?? 0))
      : [];
    if (unseenDirectorBatches.length) next = mergePendingDirectorBatches(next, previous, unseenDirectorBatches);
    next.generationRevision = previous.generationRevision;
    const previousNodes = new Map(state.doc.nodes.map((node) => [node.id, node]));
    const previousEdges = new Map(state.doc.edges.map((edge) => [edge.id, edge]));
    const hostDirectorNodeIds = new Set(unseenDirectorBatches.flatMap((batch) => batch.createdNodeIds));
    const hostDirectorEdgeIds = new Set(unseenDirectorBatches.flatMap((batch) => batch.createdEdgeIds));
    const markUserModified = (id: string, revision: number | undefined) => {
      if (revision === undefined) return;
      const batch = [...state.directorBatches]
        .toReversed()
        .find((candidate) => candidate.kind === "apply" && candidate.resultDirectorRevision <= revision && candidate.elementStatuses[id] === "applied");
      if (batch) batch.elementStatuses[id] = "user_modified" as never;
    };
    for (const node of next.nodes) {
      const prior = previousNodes.get(node.id);
      const userChanged = Boolean(prior && prior.directorRevision !== undefined && (
        structureFingerprint(prior) !== structureFingerprint(node) ||
        JSON.stringify([prior.x, prior.y, prior.width, prior.height]) !== JSON.stringify([node.x, node.y, node.width, node.height]) ||
        prior.draft !== node.draft
      ));
      const old =
        portable && prior?.teamRef?.teamId !== node.teamRef?.teamId
          ? undefined
          : prior;
      if (!old && !hostDirectorNodeIds.has(node.id) && !directorWrite) {
        delete node.agentAuthored;
        delete node.agentAuthoredApproved;
        delete node.authoredByDirectorNodeId;
        delete node.directorRevision;
        if (node.sessionId && !state.canvasSessions.has(node.sessionId)) {
          delete node.sessionId;
          delete node.lastSubmittedTask;
        }
      }
      if (old?.sessionId) {
        copyBoundNodeFields(node, old);
        node.teamRef = old.teamRef;
        if (node.teamRef) delete node.teamConfig;
      }
      if (old && !directorWrite) {
        const configChanged = JSON.stringify(old.config) !== JSON.stringify(node.config);
        if (old.agentAuthored === undefined) delete node.agentAuthored;
        else node.agentAuthored = old.agentAuthored;
        if (old.agentAuthoredApproved === undefined || configChanged) delete node.agentAuthoredApproved;
        else node.agentAuthoredApproved = old.agentAuthoredApproved;
        if (old.authoredByDirectorNodeId === undefined) delete node.authoredByDirectorNodeId;
        else node.authoredByDirectorNodeId = old.authoredByDirectorNodeId;
        if (old.directorRevision === undefined) delete node.directorRevision;
        else node.directorRevision = old.directorRevision;
      }
      if (
        node.sessionId &&
        teams.isLead(node.sessionId) &&
        !teams.ownsNode(node.sessionId, node.id)
      ) {
        throw new Error("团队主管会话必须由对应的画布团队节点创建");
      }
      if (old) node.lastSubmittedTask = old.lastSubmittedTask;
      if (userChanged && !directorWrite) markUserModified(node.id, prior?.directorRevision);
      syncUntitledAgentNode(node);
      if (node.worktreePath) workspaceFs.trackWorktree(node.worktreePath);
      if (
        node.kind === "agent" &&
        node.sessionId &&
        old &&
        old.planMode !== node.planMode
      ) {
        void runtime.ensure(node).catch(() => {});
      }
    }
    for (const edge of next.edges) {
      const old = previousEdges.get(edge.id);
      if (edge.kind === "reference") {
        const same = !portable && old?.kind === "reference" && referenceBindingKey(old) === referenceBindingKey(edge);
        if (same && old.loadoutSentVersions) edge.loadoutSentVersions = reconcileLoadoutReceipts(previous, next, old, edge);
        else delete edge.loadoutSentVersions;
        if (same && old.sentVersion && edge.sentVersion !== "") edge.sentVersion = old.sentVersion;
        else delete edge.sentVersion;
      }
      const userChanged = Boolean(old && old.directorRevision !== undefined && structureFingerprint(old) !== structureFingerprint(edge));
      if (!old && !hostDirectorEdgeIds.has(edge.id) && !directorWrite) {
        delete edge.authoredByDirectorNodeId;
        delete edge.directorRevision;
      }
      if (!directorWrite) {
        if (old?.authoredByDirectorNodeId === undefined) delete edge.authoredByDirectorNodeId;
        else edge.authoredByDirectorNodeId = old.authoredByDirectorNodeId;
        if (old?.directorRevision === undefined) delete edge.directorRevision;
        else edge.directorRevision = old.directorRevision;
      }
      if (userChanged && !directorWrite) markUserModified(edge.id, old?.directorRevision);
    }
    const byId = new Map(next.nodes.map((node) => [node.id, node]));
    for (const edge of next.edges) {
      const source = byId.get(edge.source);
      if (
        source?.flowType === "flowspace/merge-sort" &&
        edge.kind === "continuation"
      ) {
        edge.sourcePort = mergeResultPort(source.config, edge.sourcePort);
      }
    }
    for (const node of next.nodes) {
      const merge = node.fanout && byId.get(node.fanout.mergeId);
      if (merge) {
        for (const port of node.ports ?? []) {
          if (
            port.direction === "out" &&
            port.kind === "continuation" &&
            port.nodes.includes(merge.id)
          ) {
            port.portId = mergeResultPort(merge.config, port.portId);
          }
        }
      }
      if (node.staffOf !== undefined && !byId.has(node.staffOf)) {
        delete node.staffOf;
      }
    }
    await this.deps.resolvePackEdit?.(previous, next);
    checkDocument(next, { mode: "edit", previous: portable ? undefined : previous });
    validateTriggers(next);
    await reconcileFanoutDrafts(
      next,
      portable ? emptyDocument() : previous,
      state.runs,
      (fanId) => resolveStaticFanout(ctx, runtime, next, fanId),
    );
    reconcileResolvedPorts(next);
    if (importedAssets) await teamAssets.addImported(importedAssets);
    state.doc = sanitizeDocumentForWire(next);
    pruneHostState(state);
    getReferences().invalidateFileFingerprints();
    getReferences().pruneToolRestrictions(next);
    await this.persist();
    await getDataFileWatch().sync(next);
    await this.renameLaneSessions(previous, next);
    this.syncTeams();
    return structuredClone(state.doc);
  }

  refreshDataFiles(ids: string[]): Promise<void> {
    const { ctx, state, runtime, getScheduler, getReferences, publish } =
      this.deps;
    getReferences().invalidateFileFingerprints(ids);
    return getScheduler().transact(async () => {
      const previous = state.doc;
      const next = structuredClone(previous);
      const changed = await reconcileFanoutDrafts(
        next,
        previous,
        state.runs,
        (fanId) => resolveStaticFanout(ctx, runtime, next, fanId),
        ids,
      );
      if (changed) {
        stampGeneratedBatch(
          next,
          new Set(previous.nodes.map((node) => node.id)),
          new Set(previous.edges.map((edge) => edge.id)),
        );
        state.doc = next;
        await this.persist();
        await this.renameLaneSessions(previous, next);
      } else {
        publish();
      }
    });
  }

  async renameLaneSessions(
    previous: FlowspaceDocument,
    next: FlowspaceDocument,
  ): Promise<void> {
    const { ctx } = this.deps;
    const previousNodes = new Map(previous.nodes.map((node) => [node.id, node]));
    const laneGroups = (nodes: FlowNode[]) =>
      new Map(
        nodes.flatMap((node) =>
          node.fanout ? [[node.fanout.fanId, node] as const] : [],
        ),
      );
    const priorGroups = laneGroups(previous.nodes),
      groups = laneGroups(next.nodes);
    for (const lane of next.nodes) {
      if (!lane.generatedBy || !lane.sessionId) continue;
      const prior = previousNodes.get(lane.id);
      const title = laneTitle(groups.get(lane.generatedBy), lane);
      if (
        !title ||
        (prior &&
          prior.sessionId === lane.sessionId &&
          title === laneTitle(priorGroups.get(lane.generatedBy), prior))
      ) {
        continue;
      }
      await ctx.sessionController
        .rename({ sessionId: lane.sessionId as SessionId, title })
        .catch((error) =>
          ctx.logger.warn("FlowSpace 泳道会话重命名失败: %s", error),
        );
    }
  }

  syncTeams(): void {
    const { state, teams } = this.deps;
    const staffed = staffedIds(state.doc.nodes);
    for (const node of state.doc.nodes) {
      if (node.kind !== "agent" || !node.sessionId) continue;
      if (isTeamNode(node, staffed) !== teams.isLead(node.sessionId)) {
        void teams.sync(node.id).catch(() => {});
      }
    }
  }

  async importWorkflow(
    request: WorkflowImportRequest,
  ): Promise<WorkflowImportResult> {
    const { state, teamAssets, getScheduler } = this.deps;
    return getScheduler().transact(async () => {
      if (!!request.document === !!request.template) {
        throw new Error("Choose one canvas or workflow template to import.");
      }
      const template =
        request.template && legacyWorkflowTemplateSchema.parse(request.template);
      const next = request.document
        ? legacyDocumentSchema.parse(sanitizeDocumentForWire(request.document))
        : structuredClone(state.doc);
      if (template) {
        if (next.templates?.some((existing) => existing.id === template.id)) {
          template.id = uid();
        }
        delete template.builtin;
        next.templates = [...(next.templates ?? []), template];
      }
      migrateDocument(next);
      const nodes = template?.nodes ?? workflowNodes(next);
      if (!request.enableAgentControl) {
        for (const node of nodes) {
          delete node.canvasRole;
          delete node.trustTier;
          delete node.canvasPolicy;
        }
        if (request.document) delete next.settings.agentControl;
      }
      for (const node of nodes) {
        clearOperationApproval(node);
        delete node.authoredByDirectorNodeId;
        delete node.directorRevision;
      }
      for (const edge of [...next.edges, ...(template?.edges ?? []), ...(next.templates ?? []).flatMap((item) => item.edges)]) {
        delete edge.authoredByDirectorNodeId;
        delete edge.directorRevision;
      }
      for (const graph of request.document ? [next, ...(next.templates ?? []), ...(next.snapshots ?? [])] : template ? [template] : []) {
        if (graph.messageLinks) graph.messageLinks = cloneMessageLinks(graph.messageLinks, new Map(graph.nodes.map(node => [node.id, node.id])));
      }
      if (!request.enableTriggers) {
        for (const node of nodes) disableTrigger(node);
      }
      const refs = new Set(
        nodes.flatMap((node) => (node.teamRef ? [node.teamRef.teamId] : [])),
      );
      const plan = await teamAssets.prepareImport(request, refs);
      if (plan.missing.length) {
        return { kind: "missing-models", models: plan.missing };
      }
      const staffed = staffedIds(nodes);
      for (const node of nodes) {
        if (node.roleRef) {
          node.roleRef = plan.roleIds.get(node.roleRef) ?? node.roleRef;
        }
        if (!isTeamNode(node, staffed)) continue;
        if (node.teamRef) {
          node.teamRef.teamId =
            plan.teamIds.get(node.teamRef.teamId) ?? node.teamRef.teamId;
        }
        delete node.sessionId;
        delete node.lastSubmittedTask;
      }
      return {
        kind: "imported",
        document: await this.saveDocument(
          next,
          !!request.document,
          plan.additions,
        ),
      };
    });
  }

  async draft(request: DraftRequest): Promise<DraftResult> {
    const { state, getScheduler } = this.deps;
    // Legacy callers have no base fields: capture their base before joining the transaction queue.
    const expectedDraft = request.expectedDraft ?? (request.expectedRevision === undefined
      ? state.doc.nodes.find(node => node.id === request.nodeId)?.draft : undefined);
    const expectedRevision = Math.min(request.expectedRevision ?? state.doc.docRevision ?? 0, state.doc.docRevision ?? 0);
    return getScheduler().transact(async () => {
      const node = this.agentNode(request.nodeId);
      const draftRevision = state.draftRevs.get(node.id) ?? 0;
      if (node.draft !== request.draft && (expectedDraft !== undefined
        ? node.draft !== expectedDraft : draftRevision > expectedRevision)) {
        throw new Error("草稿已由其他操作更新，请保留当前输入并刷新后重试");
      }
      const previous = structuredClone(state.doc), previousJson = this.lastDocJson;
      const revisions = { nodes: new Map(state.elementRevs.nodes), edges: new Map(state.elementRevs.edges),
        settings: state.elementRevs.settings, layout: new Map(state.layoutRevs), drafts: new Map(state.draftRevs) };
      node.draft = request.draft;
      syncUntitledAgentNode(node);
      try { await this.persist(); }
      catch (error) {
        // A later auxiliary-table failure must not roll back an already committed document.
        if (this.lastDocJson === previousJson) {
          state.doc = previous;
          state.elementRevs.nodes = revisions.nodes; state.elementRevs.edges = revisions.edges;
          state.elementRevs.settings = revisions.settings;
          state.layoutRevs = revisions.layout; state.draftRevs = revisions.drafts;
        }
        throw error;
      }
      return { draft: request.draft, docRevision: state.doc.docRevision ?? 0, draftRevision: state.draftRevs.get(node.id) ?? 0 };
    });
  }

  async restoreSnapshot(
    request: RestoreSnapshotRequest,
  ): Promise<FlowspaceDocument> {
    const { state, getScheduler, getDataFileWatch } = this.deps;
    return getScheduler().transact(async () => {
      const snap = (state.doc.snapshots ?? []).find(
        (s) => s.id === request.snapshotId,
      );
      if (!snap) throw new Error("状态快照不存在");

      await getScheduler().interruptAllActive(
        `已恢复工作状态快照「${snap.title}」，原在途调度已安全中断`,
      );

      const liveNodes = state.doc.nodes;
      const restoredNodes = structuredClone(snap.nodes).map((n) => {
        const cur = liveNodes.find((x) => x.id === n.id);
        if (cur?.sessionId && cur.teamRef?.teamId === n.teamRef?.teamId) {
          copyBoundNodeFields(n, cur);
        }
        return n;
      });

      const nextDoc: FlowspaceDocument = sanitizeDocumentForWire({
        ...state.doc,
        nodes: restoredNodes,
        edges: structuredClone(snap.edges),
        ...(snap.loopLimits ? { loopLimits: structuredClone(snap.loopLimits) } : { loopLimits: undefined }),
        messageLinks: structuredClone(snap.messageLinks ?? []),
        viewport: structuredClone(snap.viewport),
      });
      checkDocument(nextDoc, { mode: "load" });
      validateTriggers(nextDoc);
      state.doc = nextDoc;
      pruneHostState(state);
      this.deps.getReferences().invalidateFileFingerprints();
      await this.persist();
      await getDataFileWatch().sync(nextDoc);
      this.syncTeams();
      return structuredClone(state.doc);
    });
  }

  async bind(request: BindRequest): Promise<FlowNode> {
    const { ctx, state, teams, runtime, workspaceFs, getScheduler, getIngestor } =
      this.deps;
    return getScheduler().transact(async () => {
      const node = this.agentNode(request.nodeId);
      if (node.sessionId) {
        return structuredClone(
          sanitizeDocumentForWire(state.doc).nodes.find(
            (n) => n.id === node.id,
          )!,
        );
      }
      if (node.sessionOrigin?.fork) {
        throw new Error("分叉草稿将在接续时创建会话");
      }
      if (
        request.sessionId &&
        state.doc.nodes.some((n) => n.sessionId === request.sessionId)
      ) {
        throw new Error("该会话已在画布中");
      }
      node.workspaceId = request.workspaceId ?? node.workspaceId;
      node.cwd = request.cwd ?? node.cwd;
      node.branch = request.branch ?? node.branch;
      node.worktreePath = request.worktreePath ?? node.worktreePath;
      if (node.worktreePath) {
        workspaceFs.trackWorktree(node.worktreePath);
      }
      if (request.sessionId) {
        if (node.teamRef || teams.isLead(request.sessionId)) {
          throw new Error("团队主管会话必须由对应的画布团队节点创建");
        }
        using observation = await ctx.sessionQuery.observeSession(
          request.sessionId as SessionId,
        );
        node.sessionId = request.sessionId;
        node.cwd = observation.header.cwd;
        for (const ev of observation.events) {
          getIngestor().recordNativeMessage(request.sessionId, ev);
        }
      } else {
        node.sessionId = await runtime.ensure(node);
      }
      syncUntitledAgentNode(node);
      await this.persist();
      if (request.sessionId) this.syncTeams();
      return structuredClone(state.doc.nodes.find((n) => n.id === node.id)!);
    });
  }

  async display(request: SourceRequest): Promise<FlowNode> {
    const { state, runtime, getScheduler } = this.deps;
    return getScheduler().transact(async () => {
      const source = state.doc.nodes.find((n) => n.id === request.nodeId);
      if (!source) throw new Error("来源节点不存在");
      const captured =
        request.text === undefined
          ? source.kind === "agent"
            ? await runtime.capture(source, "conclusion", request.seq)
            : await runtime.reference(source)
          : undefined;
      // A quoted selection or message is an excerpt snapshot; otherwise the card follows unless asked to freeze.
      const excerpt = request.text !== undefined;
      const text = request.text ?? captured?.text ?? "";
      const at = Date.now();
      const node: FlowNode = {
        ...newNode(
          "display",
          source.x + source.width + 60,
          source.y + 40,
          `${source.title} · ${excerpt ? "摘录" : source.kind === "agent" ? "结论" : "内容"}`,
        ),
        customTitle: excerpt,
        text,
        sourceSeq: request.seq ?? captured?.seq,
        sourceAt: at,
      };
      const edge = newEdge(source.id, node.id, "reference");
      if (excerpt || request.fixed) {
        // A frozen copy keeps the provenance a live read would have had, including a tainted source session.
        const tainted = captured ? isUntrusted(captured) : source.taint === "untrusted" || runtime.isTaintedSession?.(source.sessionId) === true;
        const content = tainted ? inheritTaint(captured?.content ?? { dataType: "text" as const, value: text }, { taint: "untrusted" })
          : captured?.content;
        Object.assign(edge, snapshotPatch(text, content, { at, ...(excerpt ? { excerpt: true } : {}) }));
      }
      state.doc.nodes.push(node);
      state.doc.edges.push(edge);
      await this.persist();
      return structuredClone(node);
    });
  }

  async generateReport(request: GenerateReportRequest): Promise<RunReport> {
    const { ctx, state, getScheduler } = this.deps;
    const run = state.runs.find((r) => r.id === request.runId);
    if (
      !run ||
      !["completed", "cancelled", "error", "interrupted"].includes(run.state)
    ) {
      throw new Error("运行结束后才能生成战报");
    }
    if (run.report) return run.report;
    const existing = this.reportRequests.get(run.id);
    if (existing) return existing;
    const job = buildReport(ctx, structuredClone(run), request.model)
      .then((report) =>
        getScheduler().transact(async () => {
          run.report = report;
          await this.persist();
          return report;
        }),
      )
      .finally(() => this.reportRequests.delete(run.id));
    this.reportRequests.set(run.id, job);
    return job;
  }

  agentNode(id: string): FlowNode {
    const n = this.deps.state.doc.nodes.find((item) => item.id === id);
    if (!n || n.kind !== "agent") throw new Error("Agent 节点不存在");
    return n;
  }

  dispose(): void {
    clearTimeout(this.deferredPersistTimer);
    this.reportRequests.clear();
  }
}
