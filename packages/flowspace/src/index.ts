import { resolvePackEdit } from "./host/packs/editHooks.ts";
import { Context, Service } from "@deepseek-ai/cordis";
import { Remote, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import type { Domain } from "@deepseek-ai/dsh-storage-domain";
import type {} from "@deepseek-ai/dsh-api-session-controller";
import type {} from "@deepseek-ai/dsh-workspace";
import type { SessionId } from "@deepseek-ai/dsh-session";
import { DEFAULT_LIST_LIMIT } from "./core/content.ts";
import { displayInputEdge, isSnapshotReference } from "./core/display.ts";
import {
  sanitizeDocumentForWire,
  syncUntitledAgentNode,
} from "./core/document.ts";
import { dataDescriptors } from "./core/nodes/data/index.ts";
import { mergeSort } from "./core/nodes/fanout.ts";
import { humanNodes, noticeNode } from "./core/nodes/interactions.ts";
import { judges } from "./core/nodes/judge/index.ts";
import { gitExec, isOperation, terminalExec } from "./core/nodes/operations.ts";
import { randomNode } from "./core/nodes/play.ts";
import { descriptorOf, registerDescriptor } from "./core/nodes/registry.ts";
import type { NodeDescriptor, NodeExecutor } from "./core/nodes/types.ts";
import { assignmentNode, variableNode } from "./core/nodes/variables.ts";
import { Scheduler } from "./core/scheduler.ts";
import { ContainerStore, registerContainerTools } from "./host/containers.ts";
import { DataFileWatch } from "./host/dataFileWatch.ts";
import { previewDataNode } from "./host/dataPreview.ts";
import { DocumentService, loadInitialHostState } from "./host/documentService.ts";
import { DirectorService } from "./host/directorService.ts";
import { inspectEdgePayload } from "./host/edgeInspector.ts";
import { registerFlowEmit } from "./host/flowEmit.ts";
import { HostGitService } from "./host/git.ts";
import { dataExecutor } from "./host/nodes/data.ts";
import {
  humanExecutor,
  noticeExecutor,
} from "./host/nodes/interactions.ts";
import { judgeExecutors } from "./host/nodes/judge/index.ts";
import { mergeExecutor } from "./host/nodes/merge.ts";
import { OperationService } from "./host/nodes/operations.ts";
import { ArenaStore, randomExecutor } from "./host/nodes/play.ts";
import { OperatorService } from "./host/operatorService.ts";
import { deriveNodeExplanations, derivePendingItems, explainNode, type PendingItemSources } from "./host/pendingItems.ts";
import { installNativePending } from "./host/nativePending.ts";
import { WatchService } from "./host/watchService.ts";
import { ReferenceService } from "./host/referenceService.ts";
import { DshRuntime } from "./host/runtime.ts";
import { SessionIngestor } from "./host/sessionIngestor.ts";
import { createHostState } from "./host/state.ts";
import { assertGraphRunnable, checkGraph, flowspaceDomain, packStateAccess } from "./host/storage.ts";
import { Connections, OAUTH_CALLBACK_PATH } from "./host/connections.ts";
import { observeBuiltinTrigger } from "./host/builtinTriggers.ts";
import { triggerConfig } from "./core/nodes/interactions.ts";
import { TriggerRuntime, flowspaceTriggersDomain } from "./host/triggerRuntime.ts";
import { getCredentials, getAuthorization, getWebServer, getPackSubprocess } from "./host/dshServices.ts";
import { listPackManifests } from "./core/nodes/catalog.ts";
import { MessageStore, flowspaceMessagesDomain } from "./host/messages/messageStore.ts";
import { MessageService } from "./host/messages/messageService.ts";
import { MessageAdapterRegistry } from "./host/messages/adapterRegistry.ts";
import { DshAgentAdapter } from "./host/messages/dshAgentAdapter.ts";
import { PackMessageAdapter } from "./host/messages/packAdapter.ts";
import { registerMessageTools } from "./host/messages/tools.ts";
import { executionHash } from "./host/executionGate.ts";
import { snapshotWithContent } from "./core/nodes/input.ts";
import { contentList } from "./core/content.ts";
import { readStaticSlot, checkBuiltinSlot } from "./host/slotSources.ts";
import { hasSideEffects, nodeFaces } from "./core/nodes/policy.ts";
import { isFlowspaceSideEffectTool, TaintGuard } from "./host/taintGuard.ts";
import { inheritTaint, isUntrusted, wrapUntrustedData } from "./core/untrusted.ts";
import { httpFetch } from "./host/packs/http.ts";
import { z } from "zod";
import { PackToolService } from "./host/packTools.ts";
import { PackService } from "./host/packs/packService.ts";
import { ScriptGrants } from "./host/packs/scriptService.ts";
import { scriptNode } from "./core/nodes/script.ts";
import { PackTrustStore } from "./host/packs/trustStore.ts";
import { createCapabilityBridge } from "./host/packs/capabilityBridge.ts";
import { streamLlmText } from "./host/llm.ts";
import { nativePromptSections, estimatedTokens } from "./host/promptPreview.ts";
import { AgentSlotService, skillMetadata } from "./host/agentSlots.ts";
import { collectInjectReferences, collectPromptReferences, readReferenceInput } from "./core/injectReferences.ts";
import { isVariableNode } from "./core/nodes/policy.ts";
import { HostCatalog } from "./host/catalog.ts";
import { CompositeService } from "./host/compositeService.ts";
import { expandComposites, packExpansion } from "./host/expandComposites.ts";
import type { SaveCompositeRequest, ExportScriptRequest } from "./types.ts";
import type { CatalogResponse, NodeManualRequest, NodeTriggerEvent } from "./sdk/index.ts";
import { createPackExecutor, type PackRunHandler } from "./host/packs/executor.ts";
import { packNodeOutputs, packTriggerOutputs, parsePackReadResult, type PackValueBoundary } from "./host/packs/values.ts";
import { TeamAssets } from "./host/teamAssets.ts";
import { TeamRuntime } from "./host/teamRuntime.ts";
import { HostToolBridge } from "./host/toolBridge.ts";
import { VariableStore } from "./host/variables.ts";
import { WorkspaceFs } from "./host/workspaceFs.ts";
import type {
  ContextSnapshot,
  SaveConnectionAccountRequest,
  BeginConnectionOAuthRequest,
  CompleteConnectionOAuthRequest,
  ConnectionOAuthPending,
  MessageHistoryRequest,
  MessageHistoryResponse,
  MessageGrantRequest,
  MessageActionRequest,
  AgentPromptPreview,
  ArchiveTeamAssetRequest,
  BindRequest,
  DataPreview,
  DataPreviewRequest,
  DebugStepRequest,
  DraftRequest,
  DraftResult,
  EdgePayloadPreview, ReferenceSnapshot, DisplayRefresh,
  ExtendLoopRequest,
  FilePreviewRequest,
  FlowNode,
  FlowspaceDocument,
  FlowspaceRun,
  FlowspaceSnapshot,
  GenerateReportRequest,
  GitActionRequest,
  GitDiffRequest,
  GitDiffResult,
  GitInspectRequest,
  GitRepoStatus,
  HumanAnswerRequest,
  InspectEdgeRequest,
  JsonObject,
  NodeExplanation,
  ResolvePendingRequest,
  ResolvePendingResult,
  LaunchPlan,
  LaunchTriggerRequest,
  ReleaseRequest,
  RemindEmissionRequest,
  RerunFailedRequest,
  RestoreSnapshotRequest,
  RoleDefinition,
  RunCommand,
  RunReport,
  RunStep,
  SaveRoleRequest,
  SaveTeamRequest,
  SessionBrief,
  SessionChangeDiffRequest,
  SessionChangesRequest,
  SessionChangeTurn,
  SessionFileDiffView,
  SessionTerminalBrief,
  SessionTerminalsRequest,
  SourceRequest,
  StartRequest,
  TeamBlueprint,
  TeamModelRoute,
  TerminalScreenReadRequest,
  TerminalScreenSnapshot,
  WorkflowImportRequest,
  WorkflowImportResult,
  WorkspaceBrief,
  WorkspaceFilePreview,
  WorkspaceFilesRequest,
  WorkspaceStructureBrief,
  WriteVariableRequest,
} from "./types.ts";

export type * from "./types.ts";

declare module "@deepseek-ai/dsh-llm/types" {
  interface LlmRequestPurposeMap { "flowspace-pack": true }
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    flowspace: FlowspaceService;
  }
}

/** Persistent canvas and orchestration for ordinary DSH Sessions. @typert service flowspace */
export class FlowspaceService extends TypertRemoteService {
  static inject = [
    "sessionController",
    "sessions",
    "agents",
    "sessionQuery",
    "storageDomain",
    "workspaceRegistry",
    "fs",
    "llm",
    "tools",
    "subagents",
    "sessionProjections",
  ];

  private state = createHostState();
  private nodeCatalog = new HostCatalog(() => this.catalogChanged());
  private domain!: Domain<typeof flowspaceDomain>;
  private workspaceFs!: WorkspaceFs;
  private teamAssets!: TeamAssets;
  private teams!: TeamRuntime;
  private scheduler!: Scheduler;
  private containers!: ContainerStore;
  private variables!: VariableStore;
  private operations!: OperationService;
  private triggers!: TriggerRuntime;
  private arena!: ArenaStore;
  private runtime!: DshRuntime;
  private dataFileWatch!: DataFileWatch;
  private references!: ReferenceService;
  private agentSlots!: AgentSlotService;
  private packs!: PackService;
  private scriptGrants!: ScriptGrants;
  private composites!: CompositeService;
  private packTools!: PackToolService;
  private readPackReference!: (source: FlowNode, portId?: string) => Promise<ContextSnapshot>;
  private taintGuard!: TaintGuard;
  private taintedPackCalls = new Set<string>();
  private messageDomain!: Domain<typeof flowspaceMessagesDomain>;
  private messages!: MessageService;
  private nativePending!: ReturnType<typeof installNativePending>;
  private messageAdapters = new MessageAdapterRegistry();
  private messageTurns = new Set<string>();
  private messageHops = new Map<string, number>();
  private connections!: Connections;
  private triggerDomain!: Domain<typeof flowspaceTriggersDomain>;
  private slotSyncQueued = false;
  private director!: DirectorService;
  private operator!: OperatorService;
  private watches!: WatchService;
  private ingestor!: SessionIngestor;
  private documents!: DocumentService;
  private toolBridge!: HostToolBridge;
  private nodeExecutors = new Map<string, NodeExecutor>();
  private packHashes = new Map<string, string>();
  private manualFaces = new Map<string, (request: NodeManualRequest, signal: AbortSignal) => Promise<NodeTriggerEvent | null>>();
  private git = new HostGitService();
  private disposed = false;

  constructor(ctx: Context) {
    super(ctx, "flowspace");
    this.ctx.effect(() => () => this.nodeCatalog.dispose());
  }

  registerNodeKind<C extends JsonObject>(
    descriptor: NodeDescriptor<C>,
    executor: NodeExecutor,
  ): () => void {
    return this.ctx.effect(() => {
      if (this.nodeExecutors.has(descriptor.flowType)) {
        throw new Error(`节点执行器已注册：${descriptor.flowType}`);
      }
      const unregister =
        descriptorOf(descriptor.flowType) === descriptor
          ? undefined
          : registerDescriptor(descriptor);
      this.nodeExecutors.set(descriptor.flowType, executor);
      return () => {
        this.nodeExecutors.delete(descriptor.flowType);
        unregister?.();
      };
    });
  }

  private packValueBoundary(): PackValueBoundary {
    return {
      hydrate: source => this.runtime.hydrateContent(source),
      freeze: (source, limit) => this.runtime.freezeContent(source, limit),
      validateHandle: (value,node) => this.packs.validateHandle(value,node),
      resolveFile: async (path, node) => (await this.workspaceFs.workspaceFile({ path, cwd: node.worktreePath ?? node.cwd })).full,
    };
  }

  /** Trusted Host integrations use this adapter; filesystem packs are admitted by the pack service. */
  registerPackNode(descriptor: NodeDescriptor, handlers: {
    run?: PackRunHandler;
    manual?: (request: NodeManualRequest, signal: AbortSignal) => Promise<NodeTriggerEvent | null>;
  }, codeSha256: string): () => void {
    return this.ctx.effect(() => {
      if (this.nodeExecutors.has(descriptor.flowType) || this.manualFaces.has(descriptor.flowType))
        throw new Error("节点执行器已注册：" + descriptor.flowType);
      const unregister = descriptorOf(descriptor.flowType) === descriptor ? undefined : registerDescriptor(descriptor);
      const boundary = this.packValueBoundary();
      const run = handlers.run && createPackExecutor(handlers.run, boundary);
      this.nodeExecutors.set(descriptor.flowType, async (node, step, signal, options) => {
        if (step.triggerValues !== undefined) {
          if (!handlers.manual) throw new Error("节点手动触发面不可用");
          const config = descriptor.configSchema.parse(node.config ?? descriptor.defaultConfig);
          signal.throwIfAborted();
          const event = await handlers.manual({ callId: step.id, flowType: node.flowType!, config, values: step.triggerValues }, signal);
          signal.throwIfAborted();
          return packNodeOutputs(node, event ?? { outputs: {}, routes: [] }, boundary, options?.listLimit);
        }
        if (!run) throw new Error("节点不提供执行面");
        return run(node, step, signal, options);
      });
      if (handlers.manual) this.manualFaces.set(descriptor.flowType, handlers.manual);
      this.packHashes.set(descriptor.flowType, codeSha256);
      return () => {
        this.nodeExecutors.delete(descriptor.flowType);
        this.manualFaces.delete(descriptor.flowType);
        this.packHashes.delete(descriptor.flowType);
        unregister?.();
      };
    });
  }

  protected async [Service.init](): Promise<void> {
    this.nativePending = installNativePending(this.ctx, () => this.state.doc.nodes, () => this.publish());
    this.domain = await this.ctx.storageDomain.open(flowspaceDomain);
    this.scriptGrants = new ScriptGrants(this.domain.table("script_grants"));
    this.composites = new CompositeService(() => this.ctx.workspaceRegistry.list().map(w => w.path), this.domain.table("composite_versions"), error => this.ctx.logger.warn("FlowSpace composite: %s", error));
    this.arena = new ArenaStore(this.domain.table("arena_results"));
    this.teamAssets = new TeamAssets(this.domain, this.ctx.llm);
    this.teams = new TeamRuntime(
      this.ctx,
      this.domain,
      this.teamAssets,
      () => this.publish(),
      () => this.state?.doc.nodes ?? [],
    );
    this.workspaceFs = new WorkspaceFs(this.ctx);
    await loadInitialHostState(this.domain, this.workspaceFs, this.state);

    this.taintGuard = new TaintGuard(this.ctx, {
      families: this.domain.table("canvas_session_family"), tainted: this.domain.table("tainted_sessions"),
      messageOwners: this.domain.table("family_message_owners"),
      boundSessionIds: () => this.state.doc.nodes.flatMap(node => node.sessionId ? [node.sessionId] : []),
      strictWebToolTaint: () => this.state.doc.settings.strictWebToolTaint === true,
      isSideEffectTool: isFlowspaceSideEffectTool,
      handlesToolApproval: exec => !!this.containers?.handlesToolApproval(exec) || !!this.variables?.handlesToolApproval(exec),
      onChanged: () => this.publish(), log: error => this.ctx.logger.warn("FlowSpace taint: %s", error),
    });
    await this.taintGuard.start();

    this.runtime = new DshRuntime(
      this.ctx,
      (id) => this.state.doc.nodes.find((n) => n.id === id),
      this.teams,
      this.nodeExecutors,
      this.domain.table("content_spills"),
      () => this.state.doc.settings.listLimit,
      (path, cwd) => this.workspaceFs.readFullText(path, cwd),
      { document: () => this.state.doc, readPack: (node, portId) => this.readPackReference(node, portId), scriptGrants: this.scriptGrants, codeSha256: node => this.packHashes.get(node.flowType ?? ""), persist: () => this.documents.persist(),
        prepareOperation: (node, step, signal, options) => this.operations.prepareGate(node, step, signal, options),
        attachAgent: async (node, sessionId) => {
          await this.taintGuard.bindRoot(sessionId);
          const agent = this.ctx.agents.get(sessionId as SessionId);
          if (agent) { await this.agentSlots.attach(node, agent); this.packTools?.attach(node, agent); }
        },
        isTainted: sessionId => this.taintGuard.isTainted(sessionId),
        assertCanFork: sessionId => this.taintGuard.assertCanFork(sessionId),
        beforeInput: async (sessionId, sources, tainted) => {
          await this.taintGuard.beforeInput(sessionId, sources);
          if (tainted) await this.taintGuard.mark(sessionId, "variable-input");
        } },
    );

    const executors = judgeExecutors(
      this.ctx,
      this.runtime.contextText.bind(this.runtime),
    );
    for (const descriptor of judges) {
      this.registerNodeKind(descriptor, executors[descriptor.flowType]);
    }
    const stepLimit = (step: RunStep) =>
      this.state.runs.find((run) =>
        run.steps.some((current) => current.id === step.id),
      )?.listLimit ??
      this.state.doc.settings.listLimit ??
      DEFAULT_LIST_LIMIT;
    this.registerNodeKind(mergeSort, mergeExecutor(this.ctx, stepLimit));
    const transform = dataExecutor(this.ctx, stepLimit);
    for (const descriptor of dataDescriptors) {
      this.registerNodeKind(descriptor, transform);
    }

    this.variables = new VariableStore(
      this.domain.table("variables"),
      () => this.state.doc,
      () => this.state.runs,
      () => this.publish(),
      (value) => {
        const write = value.history.at(-1);
        if (!write) return;
        const summary = JSON.stringify({ name: value.name, version: value.version, value: value.value });
        const node = this.state.doc.nodes.find(node => node.id === value.id);
        const changed = write.runId
          ? this.scheduler.variableChanged(value.id, summary, write.runId, write.stepId, value.taint)
          : node && this.triggers?.variableChanged(value.id, this.variables.reference(node), write.id);
        if (changed) void changed.catch(error => this.ctx.logger.warn("FlowSpace 变量事件：%s", error));
      },
      sessionId => this.taintGuard.isTainted(sessionId),
    );

    this.operations = new OperationService(
      this.ctx,
      this.git,
      () => this.state.doc,
      () => this.state.runs,
      (cwd) => this.resolveWorkspaceRoot(cwd),
      (id) =>
        [...this.state.live.values()].find((live) => live.sessionId === id)
          ?.effectiveCwd ??
        this.state.doc.nodes.find((node) => node.sessionId === id)
          ?.worktreePath ??
        this.state.doc.nodes.find((node) => node.sessionId === id)?.cwd,
      () => this.documents.persist(),
      (id) => this.scheduler.activeSessionStep(id),
    );
    this.registerNodeKind(gitExec, this.operations.execute);
    this.registerNodeKind(terminalExec, this.operations.execute);

    const packCheckResult = z.object({ ok: z.boolean(), feedback: z.string().optional(), taint: z.literal("untrusted").optional() });
    const isPackReadSource = (source: FlowNode) => nodeFaces(source).includes("read") && !source.flowType?.startsWith("flowspace/");
    const readPackSlot = async (source: FlowNode, portId?: string, signal = AbortSignal.timeout(2000)) => {
      const read = parsePackReadResult(source, portId, await this.packs.read(source, signal, portId));
      const content = read.type === "list" ? contentList(read.value as JsonObject[]) : { dataType: read.type as import("./types.ts").FlowDataType, value: read.value };
      return { read, snapshot: inheritTaint({ ...snapshotWithContent(source, content), version: read.version }, source, read) };
    };
    this.readPackReference = async (source, portId) => (await readPackSlot(source, portId)).snapshot;
    this.agentSlots = new AgentSlotService({
      document: () => this.state.doc,
      read: async (source, edge, target, sessionId) => {
        const owner = sessionId ? this.scheduler?.activeSessionStep(sessionId) : undefined;
        const captured = edge.kind === "reference" && (edge.snapshotContent !== undefined || edge.snapshotText !== undefined)
          ? await readReferenceInput(this.state.doc, source, edge, target, this.runtime)
          : isVariableNode(source) ? this.variables.reference(source, owner?.run, owner?.step)
          : source.kind === "agent" ? await this.runtime.capture(source, edge.kind === "continuation" ? edge.mode : "conclusion")
            : isPackReadSource(source) ? (await readPackSlot(source, edge.sourcePort)).snapshot
            : await readStaticSlot(this.state.doc, source, edge, target, this.runtime);
        const hydrated = await this.runtime.hydrateContent(captured);
        const expanded = this.variables.prepare(target, hydrated.text, owner?.run, owner?.step);
        return inheritTaint(hydrated, expanded, source);
      },
      readSkill: async (source, edge, target, sessionId) => {
        const frozen = edge.kind === "reference" && (edge.snapshotText !== undefined || edge.snapshotContent !== undefined);
        if (!frozen && isPackReadSource(source)) {
          const { read, snapshot } = await readPackSlot(source, edge.sourcePort);
          if (!read.name || !read.description) throw new Error("技能 read 面必须提供 name 与 description");
          return { name: read.name, description: read.description, content: snapshot.text,
            ...(isUntrusted(snapshot) ? { taint: "untrusted" as const } : {}) };
        }
        const snapshot = frozen ? await this.runtime.hydrateContent(await this.runtime.reference(source, edge, target)) : undefined;
        let text = snapshot?.text ?? source.text;
        if (!snapshot && source.kind === "file") {
          const values = (await this.runtime.reference(source, edge, target)).content?.value;
          const files = Array.isArray(values) ? values.filter((path): path is string => typeof path === "string") : [];
          const cwd = source.worktreePath ?? source.cwd;
          text = (await Promise.all(files.map((path) => this.workspaceFs.readFullText(path, cwd)))).join("\n\n");
        }
        const owner = sessionId ? this.scheduler.activeSessionStep(sessionId) : undefined;
        const expanded = this.variables.prepare(target, text, owner?.run, owner?.step);
        const { name, description, content } = skillMetadata(expanded.resolvedTask);
        return {
          name, description: description || source.title, content,
          ...(isUntrusted(snapshot) || isUntrusted(source) || isUntrusted(expanded) ? { taint: "untrusted" as const } : {}),
        };
      },
      check: async (source, output, round, signal, sessionId) => {
        if (source.flowType?.startsWith("flowspace/")) return checkBuiltinSlot(source, output, signal);
        const owner = this.scheduler.activeSessionStep(sessionId), callId = crypto.randomUUID();
        try {
          const result = await this.packs.invokeFace(source, "check",
            { callId, output: output.content?.value ?? output.text, round, ...(owner ? { runId: owner.run.id } : {}) },
            AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
          const checked = packCheckResult.parse(result);
          return inheritTaint(checked, this.packs.processOutputUntrusted(source) || this.taintedPackCalls.has(callId) ? { taint: "untrusted" } : undefined);
        } finally {
          this.taintedPackCalls.delete(callId);
        }
      },
      markUntrusted: sessionId => this.taintGuard.mark(sessionId, "agent-context-slot"),
      spill: (body, source, sessionId) => this.runtime.saveSlotContext(body, source, sessionId),
      expand: (text, target, sessionId) => {
        const owner = sessionId ? this.scheduler?.activeSessionStep(sessionId) : undefined;
        return this.variables.prepare(target, text, owner?.run, owner?.step).resolvedTask;
      },
    });

    const draw = randomExecutor(this.domain.table("play_counters"));
    this.registerNodeKind(randomNode, (node, step, signal, options) =>
      this.scheduler.transact(() => draw(node, step, signal, options)),
    );
    for (const descriptor of humanNodes) {
      this.registerNodeKind(descriptor, humanExecutor(this.ctx));
    }
    this.registerNodeKind(
      noticeNode,
      noticeExecutor((notice) => {
        if (this.state.notices.some((entry) => entry.id === notice.id)) return;
        this.state.notices = [...this.state.notices.slice(-39), notice];
        this.publish();
      }),
    );
    this.registerNodeKind(assignmentNode, (node, step, signal, options) =>
      this.scheduler.transact(() =>
        this.variables.assign(node, step, signal, options),
      ),
    );

    this.documents = new DocumentService({
      ctx: this.ctx,
      domain: this.domain,
      state: this.state,
      arena: this.arena,
      teamAssets: this.teamAssets,
      teams: this.teams,
      runtime: this.runtime,
      workspaceFs: this.workspaceFs,
      getScheduler: () => this.scheduler,
      getContainers: () => this.containers,
      getDataFileWatch: () => this.dataFileWatch,
      getReferences: () => this.references,
      getIngestor: () => this.ingestor,
      resolvePackEdit: (previous, next) => resolvePackEdit(this.packs, previous, next),
      publish: () => this.publish(),
    });

    this.scheduler = new Scheduler(
      this.runtime,
      {
        document: () => this.state.doc,
        validateRun: assertGraphRunnable,
        neededPorts: (node, input, ports) => this.packs.neededPorts(node, input, ports),
        expandRun: (run, participants) => expandComposites(run, participants, this.composites.definitions, async instance => {
          const callId = crypto.randomUUID();
          try {
            const raw = await this.packs.invokeFace(instance, "expand", { callId }, AbortSignal.timeout(2000));
            if (this.taintedPackCalls.has(callId) || this.packs.processOutputUntrusted(instance)) instance.taint = "untrusted";
            return packExpansion(instance, raw);
          } finally { this.taintedPackCalls.delete(callId); }
        }),
        changed: () => this.documents.persist(),
        deliver: async (run, edge, token, scheduleWrite) => {
          const source = await this.runtime.hydrateContent(token.source);
          const variable = run.graph.nodes.find(
            (node) =>
              node.id === edge.target && node.flowType === variableNode.flowType,
          );
          if (variable) {
            await this.variables.deliver(
              variable,
              run,
              run.steps.find((step) => step.id === token.stepId),
              edge.id,
              token.id,
              source,
            );
          } else {
            await this.containers.deliver(run, edge, token, source, scheduleWrite);
          }
        },
        variables: (run, step) => this.variables.scoped(run, step),
        prepareStep: async (run, step, node) => {
          const { resolvedTask, config, variables, taint } = this.variables.prepare(
            node,
            step.task,
            run,
            step,
          );
          if (taint) step.taint = taint;
          step.task = node.lanePersona
            ? `${node.lanePersona}\n\n${resolvedTask}`
            : resolvedTask;
          if (node.teamModel?.provider === "@available") {
            node.teamModel = await this.documents.availableModel(
              node.teamModel.model,
            );
          }
          if (variables.length) {
            step.variables = variables;
            step.resolvedConfig = config;
          }
          if (config?.provider === "@available") {
            const model = await this.documents.availableModel(
              String(config.model ?? "0"),
            );
            step.resolvedConfig = { ...config, ...model };
          }
        },
        toolsFor: (run, step) =>
          this.operations.prefetch(run, step).length
            ? ["provide_flow_parameters"]
            : [],
        recordAccumulator: async (run, step, node, source) => {
          await this.variables.recordAccumulator(
            run,
            step,
            node,
            await this.runtime.hydrateContent(source),
          );
        },
        bound: async (nodeId, sessionId, fork) => {
          const node = this.state.doc.nodes.find((n) => n.id === nodeId);
          if (!node) return;
          node.sessionId = sessionId;
          syncUntitledAgentNode(node);
          if (fork) {
            const source = this.state.doc.nodes.find(
              (n) => n.id === fork.sourceNodeId,
            );
            node.workspaceId = source?.workspaceId;
            node.cwd = source?.cwd;
            node.branch = source?.branch;
            node.worktreePath = source?.worktreePath;
          }
        },
        submitted: async (id, task, isContinuation) => {
          const n = this.state.doc.nodes.find((item) => item.id === id);
          if (n) {
            syncUntitledAgentNode(n);
            n.lastSubmittedTask = task;
            if (!isContinuation && n.draft.trim() && n.draft.trim() === task.trim()) n.draft = "";
          }
        },
      },
      this.state.runs,
    );

    this.references = new ReferenceService({
      ctx: this.ctx,
      state: this.state,
      runtime: this.runtime,
      variables: this.variables,
      operations: this.operations,
      teams: this.teams,
      scheduler: this.scheduler,
      resolveWorkspaceRoot: (cwd) => this.resolveWorkspaceRoot(cwd),
      persist: () => this.documents.persist(),
      publish: () => this.publish(),
    });

    this.director = new DirectorService({
      ctx: this.ctx,
      state: this.state,
      publish: () => this.publish(),
      saveDocument: (document) => this.documents.saveDocument(document),
      transact: (task) => this.scheduler.transact(() => Promise.resolve(task())),
      persist: () => this.documents.persist(),
    });

    this.ingestor = new SessionIngestor({
      ctx: this.ctx,
      state: this.state,
      runtime: this.runtime,
      workspaceFs: this.workspaceFs,
      teams: this.teams,
      scheduler: this.scheduler,
      publish: () => this.publish(),
      schedulePersist: () => this.documents.schedulePersist(),
      isMessageTurn: (sessionId, turn, starting) => {
        const key = sessionId + ":" + turn;
        if (!starting) return this.messageTurns.has(key);
        const agent = this.ctx.agents.get(sessionId as SessionId);
        const inputs = agent ? [...agent.inbox.nextStep, ...agent.inbox.nextTurn.slice(0, 1)] : [];
        if (inputs.length && inputs.every(message => message.source.kind === "flowspace-message")) this.messageTurns.add(key);
        else this.messageTurns.delete(key);
        this.messageHops.set(sessionId, 0);
        return this.messageTurns.has(key);
      },
    });

    this.toolBridge = new HostToolBridge({
      ctx: this.ctx,
      git: this.git,
      workspaceFs: this.workspaceFs,
      ingestor: this.ingestor,
    });

    this.containers = new ContainerStore(
      this.ctx,
      this.domain.table("container_changes"),
      () => this.state.doc,
      (options) => this.documents.persist(options),
      () => this.publish(),
      (request) => this.workspaceFs.workspacePath(request),
      sessionId => this.taintGuard.isTainted(sessionId),
      change => {
        void this.scheduler.variableChanged(change.nodeId, JSON.stringify({ revision: change.revision, after: change.after }),
          change.runId, change.stepId, isUntrusted(change.after) ? "untrusted" : undefined).catch(error => this.ctx.logger.warn("FlowSpace 容器事件：%s", error));
      },
      id => this.state.runs.find(run => run.id === id),
    );
    await this.containers.recover();

    this.triggerDomain = await this.ctx.storageDomain.open(flowspaceTriggersDomain);
    this.triggers = new TriggerRuntime({
      tables: {
        records: this.triggerDomain.table("trigger_records"), bootstrapped: this.triggerDomain.table("trigger_bootstrapped"),
        endpoints: this.triggerDomain.table("webhook_endpoints"),
      },
      document: () => this.state.doc, runs: () => this.state.runs,
      invoke: async (node, face, params, signal) => {
        const callId = crypto.randomUUID();
        try { return await this.packs.invokeFace(node, face, { ...params, callId }, signal); }
        finally { this.taintedPackCalls.delete(callId); }
      },
      packEvent: (node, event) => packTriggerOutputs(node, event, this.packValueBoundary(), this.state.doc.settings.listLimit),
      freeze: source => this.runtime.freezeTriggerContent(source),
      legacy: this.domain.table("triggers"),
      observe: node => observeBuiltinTrigger({
        ctx: this.ctx, git: this.git, document: () => this.state.doc, runs: () => this.state.runs,
        path: request => this.workspaceFs.workspacePath(request),
        changes: () => this.containers.changes().map(change => ({
          key: change.id, at: change.at, nodeId: change.nodeId,
          columnId: change.after?.kind === "board" ? change.after.columnId : undefined,
        })),
      }, node, triggerConfig.parse(node.config)),
      dispatch: (nodeId, item) => item.manualValues !== undefined
        ? this.scheduler.startManualTrigger(nodeId, item.manualValues, item.invocation, { runId: item.runId })
        : this.scheduler.startTriggered(nodeId, item.source, item.invocation, item.portOutputs, { runId: item.runId }),
      cancelRun: id => this.scheduler.command(id, "cancel"), changed: () => this.publish(),
      log: error => this.ctx.logger.warn("FlowSpace external trigger: %s", error),
    });
    this.watches = new WatchService({
      ctx: this.ctx,
      state: this.state,
      scheduler: this.scheduler,
      runtime: this.runtime,
      publish: () => this.publish(),
      persist: () => this.documents.persist(),
      isSessionTainted: id => this.taintGuard.isTainted(id),
      markSessionTainted: (id, reason) => this.taintGuard.mark(id, reason),
    });
    this.scheduler.setWatchNotifier(() => this.watches.onRunsChanged());
    this.scheduler.setWatchHooks({
      onStepFinished: (run, step) => this.watches.cleanupStep(run, step),
      onStepCancelled: (run, step) => this.watches.cleanupStep(run, step),
      onRunResumed: (run) => this.watches.resumePending(run),
    });
    this.operator = new OperatorService({
      ctx: this.ctx,
      state: this.state,
      scheduler: this.scheduler,
      triggers: this.triggers,
      publish: () => this.publish(),
      persist: () => this.documents.persist(),
      watches: this.watches,
      containers: this.containers,
      isSessionTainted: id => this.taintGuard.isTainted(id),
      markSessionTainted: (id, reason) => this.taintGuard.mark(id, reason),
    });
    this.scheduler.setControlHooks({
      onHumanAnswered: (run, step) => this.operator.onHumanAnswered(run, step),
      onTokenHandled: (run, token) => this.operator.onTokenHandled(run, token),
      onRunControl: (run, action) => this.operator.onRunControl(run, action),
    });

    registerFlowEmit(this.ctx, this.scheduler);
    registerContainerTools(this.ctx, this.containers, this.scheduler);
    this.variables.registerTools(this.ctx, this.scheduler);
    this.operations.registerTools(this.scheduler);

    this.ctx.on("llm/stream", (options, next) => {
      const source = next();
      const id = options.sessionId;
      if (!id || !this.scheduler.observesOutput(id)) return source;
      const scheduler = this.scheduler;
      const logger = this.ctx.logger;
      return (async function* () {
        let buffered = "",
          sentAt = 0;
        const emit = () => {
          if (!buffered) return;
          const delta = buffered;
          buffered = "";
          sentAt = Date.now();
          void scheduler
            .nativeStatus(id, "output", delta)
            .catch((error) => logger.warn("FlowSpace 输出事件：%s", error));
        };
        for await (const chunk of source) {
          if (chunk.type === "text-delta") {
            buffered += chunk.text;
            if (Date.now() - sentAt >= 200) emit();
          } else if (chunk.type === "finish") emit();
          yield chunk;
        }
      })();
    });

    this.packs = new PackService({
      trust: new PackTrustStore(this.domain.table("trusted_packs")), subprocess:()=>getPackSubprocess(this.ctx), catalog: this.nodeCatalog,
      workspaceRoots: () => this.ctx.workspaceRegistry.list().map(workspace => workspace.path),
      values: this.packValueBoundary(),
      previousSuccess: nodeId => this.state.runs.flatMap(run => run.steps).filter(step => step.nodeId === nodeId && step.state === "completed" && !step.error)
        .sort((a,b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0],
      isCallTainted: callId => this.taintedPackCalls.has(callId),
      tainted: callId => this.taintedPackCalls.delete(callId),
      register: (flowType, executor, hash) => {
        if (this.nodeExecutors.has(flowType)) throw new Error("节点执行器已注册：" + flowType);
        this.nodeExecutors.set(flowType, executor); this.packHashes.set(flowType, hash);
        return () => { this.nodeExecutors.delete(flowType); this.packHashes.delete(flowType); };
      },
      capability: (pack, nodeId, runId, callId, options) => {
        const run = this.state.runs.find(run => run.id === runId);
        const step = run?.steps.find(step => step.id === callId);
        const node = run?.graph.nodes.find(node => node.id === nodeId) ?? this.state.doc.nodes.find(node => node.id === nodeId);
        const lane = step?.fanoutId && step.itemKey ? JSON.stringify([step.fanoutId, step.itemKey]) : undefined;
        const spillLocators = new Set((step?.sources ?? []).flatMap(source => [
          source.textSpill?.locator, source.content?.spill?.locator, ...(source.content?.items?.map(item => item.spill?.locator) ?? []),
        ]).filter((value): value is string => !!value));
        // Anything this call read from untrusted inputs, the network or a process pack taints what it writes or sends.
        const callTainted = () => this.taintedPackCalls.has(callId) || !!node && this.packs.processOutputUntrusted(node);
        return createCapabilityBridge({ pack: pack.manifest, canvasId: this.state.doc.id, nodeId, runId, callId }, {
          state: packStateAccess(this.domain.table("pack_states"), () => callTainted() || isUntrusted(step) || isUntrusted(step?.sources), () => {
            this.taintedPackCalls.add(callId); if (step) step.taint = "untrusted";
          }),
          log: (level, message) => this.ctx.logger.info("Pack %s [%s]: %s", pack.manifest.id, level, message),
          progress: (ratio, detail) => { if (step) { step.output = detail ?? (ratio === undefined ? step.output : Math.round(ratio * 100) + "%"); this.publish(); } },
          readVariable: async name => {
            const value = this.variables.packReadWithTaint(name, runId, lane);
            if (value.taint) { this.taintedPackCalls.add(callId); if (step) step.taint = value.taint; }
            return value.value;
          },
          writeVariable: (name, operation, value) => {
            const taint = callTainted() || isUntrusted(step) || step?.sources.some(isUntrusted) ? "untrusted" as const : undefined;
            return this.scheduler.transact(() => this.variables.packWrite(name,
              operation as "set" | "append" | "increment" | "decrement" | "merge", value, runId, lane, pack.manifest.id, taint));
          },
          complete: async (request, signal) => {
            const provider = request.provider ?? (typeof node?.config?.provider === "string" ? node.config.provider : undefined);
            const model = request.model ?? (typeof node?.config?.model === "string" ? node.config.model : undefined);
            if (!provider || !model) throw new Error("节点模型调用需要选择 provider 和 model");
            const result = await streamLlmText(this.ctx.llm, { ...request, provider, model, purpose: "flowspace-pack", signal,
              trace: { operation: "pack:" + pack.manifest.id, record: options?.recordCall } });
            return { text: result.text, inputTokens: result.inputTokens, outputTokens: result.outputTokens };
          },
          messagePeers: async () => await this.messages.peers(nodeId) as unknown as JsonObject[],
          sendMessage: async request => await this.messages.send({ nodeId, portId: "message" }, request,
            { hop: this.messageHops.get("call:" + callId) ?? 0, tainted: callTainted() }) as unknown as JsonObject,
          fetchConnection: async request => {
            const response = await this.connections.fetch(pack.manifest.id, request.connectionKey, request, request.signal);
            this.taintedPackCalls.add(callId);
            if (step) step.taint = "untrusted";
            return response as unknown as JsonObject;
          },
          fetchHttp: async (request, signal) => {
            const response = await httpFetch(request, pack.manifest.permissions.hosts ?? [], signal);
            this.taintedPackCalls.add(callId);
            if (step) step.taint = "untrusted";
            return response as unknown as JsonObject;
          },
          isAuthorizedSpill: path => spillLocators.has(path),
          readFile: (path, signal) => spillLocators.has(path) ? this.runtime.readAuthorizedSpill(path, step?.sources ?? [])
            : this.workspaceFs.readFullText(path, node?.worktreePath ?? node?.cwd, signal),
          writeFile: async (path, content, signal) => {
            if ((this.taintedPackCalls.has(callId) || isUntrusted(step)) && !(step?.executionApproval?.reason === "tainted" && step.executionApproval.approved))
              throw new Error("此调用已接收不可信数据，请重新运行并确认文件写入");
            const target = await this.workspaceFs.checkedWatchTarget(path, node?.worktreePath ?? node?.cwd, signal);
            await this.ctx.fs.writeText(target, content); return { locatorOrPath: target.displayPath, bytes: Buffer.byteLength(content, "utf8") };
          },
        });
      },
      log: error => this.ctx.logger.warn("FlowSpace pack scan: %s", error),
    });
    this.packTools = new PackToolService({
      document: () => this.state.doc, fingerprint: node => this.packs.fingerprint(node),
      isTainted: sessionId => this.taintGuard.isTainted(sessionId),
      prepareOperation: (node, args, exec) => this.operations.prepareTool(node, args, exec),
      invoke: async (node, args, exec, preparation) => {
        if (isOperation(node.flowType)) return this.operations.executeAsTool(node, args, exec, preparation);
        const owner = exec.agent ? this.scheduler.activeSessionStep(exec.agent.id) : undefined;
        try {
          const result = await this.packs.invokeFace(node, "tool", { callId: exec.callId, args, ...(owner ? { runId: owner.run.id } : {}) }, exec.signal);
          const output = z.object({ content: z.string(), structured: z.json().optional() }).parse(result);
          if ((this.taintedPackCalls.has(exec.callId) || this.packs.processOutputUntrusted(node)) && exec.agent) {
            await this.taintGuard.mark(exec.agent.id, "pack-network");
            output.content = wrapUntrustedData(output.content, node.title);
          }
          return output;
        } finally {
          this.taintedPackCalls.delete(exec.callId);
        }
      },
    });
    this.connections = new Connections({
      accounts: this.domain.table("connection_accounts"),
      credentials: () => getCredentials(this.ctx), authorization: () => getAuthorization(this.ctx),
      connection: (packId, key) => listPackManifests().find(pack => pack.id === packId)?.connections?.[key],
      callbackOrigin: () => getWebServer(this.ctx)?.getOrigin(), onChanged: () => this.publish(),
    });
    const web = getWebServer(this.ctx);
    if (web) this.ctx.effect(() => web.register({ kind: "exact", path: OAUTH_CALLBACK_PATH, handler: async (req, res) => {
      const url = new URL(req.url ?? OAUTH_CALLBACK_PATH, web.getOrigin());
      try {
        await this.connections.handleCallback({ state: url.searchParams.get("state") ?? "",
          code: url.searchParams.get("code") ?? undefined, error: url.searchParams.get("error") ?? undefined });
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.end("授权完成，可以关闭此页面。");
      } catch {
        res.statusCode = 400;
        res.end("Authorization could not be completed.");
      }
    } }));
    this.registerNodeKind(scriptNode, this.packs.scriptExecutor(this.scriptGrants));
    await this.packs.start();
    await this.composites.start();
    if (web) this.ctx.effect(() => this.triggers.mountWebhookRoute(web));
    await this.triggers.start();
    this.messageDomain = await this.ctx.storageDomain.open(flowspaceMessagesDomain);
    this.messageAdapters.register(new DshAgentAdapter(this.ctx, id => this.state.doc.nodes.find(node => node.id === id)));
    this.messageAdapters.register(new PackMessageAdapter(this.packs,
      (_node, envelope) => {
        this.messageHops.set("call:" + envelope.id, envelope.hop + 1);
        if (envelope.taint) this.taintedPackCalls.add(envelope.id);
      },
      envelope => {
        this.messageHops.delete("call:" + envelope.id);
        this.taintedPackCalls.delete(envelope.id);
      },
      nodeId => this.messages.peers(nodeId),
      error => this.ctx.logger.warn("FlowSpace process message session: %s", error)));
    this.messages = new MessageService({
      store: new MessageStore({ records: this.messageDomain.table("message_records"), grants: this.messageDomain.table("message_link_grants"), endpoints: this.messageDomain.table("message_endpoint_state") },
        { spillParts: (parts, owner) => this.runtime.persistMessageParts(parts, owner), hydrateParts: spill => this.runtime.hydrateMessageParts(spill) }),
      adapters: this.messageAdapters, document: () => this.state.doc,
      fingerprint: node => node.kind === "flow" ? this.packs.fingerprint(node) : node.sessionId ?? node.id,
      isSessionTainted: id => this.taintGuard.isTainted(id), markSession: (id, reason) => this.taintGuard.mark(id, reason),
      currentHop: nodeId => { const node = this.state.doc.nodes.find(node => node.id === nodeId); return node?.sessionId ? this.messageHops.get(node.sessionId) ?? 0 : 0; },
      deliveryPaused: node => this.state.doc.settings.messagesPaused === true || this.state.runs.some(run => run.participants.includes(node.id) && run.state === "paused"),
      executionGate: async (node, message, { released }) => {
        if (!hasSideEffects(node)) return { allow: true };
        const hash = executionHash(node, this.packHashes.get(node.flowType ?? ""));
        const first = node.agentAuthored && node.agentAuthoredApproved !== hash;
        if (released && first) {
          const current = this.state.doc.nodes.find(current => current.id === node.id);
          if (current && executionHash(current, this.packHashes.get(current.flowType ?? "")) === hash) {
            current.agentAuthoredApproved = hash;
            await this.documents.persist();
          }
        }
        return { allow: released || !message.taint && !first, reason: message.taint ? "外部消息将进入有副作用的节点，需要确认" : "Agent 创建的节点首次接收消息需要确认" };
      },
      onChanged: () => this.publish(), log: error => this.ctx.logger.warn("FlowSpace messages: %s", error),
    });
    await this.messages.start();
    registerMessageTools(this.ctx, { document: () => this.state.doc, service: this.messages,
      isTainted: id => this.taintGuard.isTainted(id), hop: id => this.messageHops.get(id) ?? 0 });

    await this.scheduler.recover().catch((e) =>
      this.ctx.logger.warn("FlowSpace run recovery warning: %s", e),
    );

    this.dataFileWatch = new DataFileWatch(
      this.ctx.fs,
      (path, cwd, signal) =>
        this.workspaceFs.checkedWatchTarget(path, cwd, signal),
      (ids) => {
        void this.documents
          .refreshDataFiles(ids)
          .catch((error) =>
            this.ctx.logger.warn("FlowSpace 文件预览更新失败: %s", error),
          );
      },
    );
    this.ctx.effect(() => () => this.dataFileWatch.dispose());
    await this.dataFileWatch.sync(this.state.doc);
    const fileIds = this.state.doc.nodes
      .filter((node) => node.kind === "file")
      .map((node) => node.id);
    if (fileIds.length) await this.documents.refreshDataFiles(fileIds);
    await this.ingestor.hydrateBoundSessions().catch((e) =>
      this.ctx.logger.warn("FlowSpace session hydration: %s", e),
    );
    await this.nativePending.hydrate();
    await this.teams.hydrate();
    this.documents.syncTeams();

    for (const node of this.state.doc.nodes) {
      const agent = node.sessionId && this.ctx.agents.get(node.sessionId as SessionId);
      if (agent) await this.agentSlots.attach(node, agent);
    }
    this.ctx.on("agent/created", async ({ agent }) => {
      const node = this.state.doc.nodes.find(node => node.sessionId === agent.id);
      if (node) { await this.agentSlots.attach(node, agent); this.packTools.attach(node, agent); }
      return undefined;
    });
    this.ctx.on("agent/disposed", ({ agent }) => { this.agentSlots.detach(agent.id); this.packTools.detach(agent.id); });

    const report = (promise: Promise<unknown>): void => {
      void promise.catch((e) => this.ctx.logger.error("FlowSpace: %s", e));
    };

    this.ctx.on("agent/turn-stopping", async ({agent,turn,signal}) => {
      if(signal.aborted||this.messageTurns.has(agent.id+":"+turn))return;
      const node=this.state.doc.nodes.find(node=>node.sessionId===agent.id);
      if(!node)return;
      const owner=this.scheduler.activeSessionStep(agent.id);
      if(owner&&["cancelled","interrupted"].includes(owner.run.state))return;
      const output=inheritTaint(snapshotWithContent(node,{dataType:"text",value:this.state.turnOutput.get(agent.id)??""}),this.taintGuard.isTainted(agent.id)?{taint:"untrusted"}:undefined);
      const result=await this.agentSlots.checkTurn(node,agent,{turn,output,signal,
        completedRounds: owner ? Math.max(0,...(owner.step.checks??[]).map(check=>check.round)) : undefined,
        extraRounds: owner?.step.checkRetries});
      await this.scheduler.recordAgentChecks(agent.id,result.checks,result.limitReached);
    });

    this.ctx.on("agent/inbox/inserted", ({ agent, message }) => {
      this.references.onInboxInserted(agent.id, message, report);
    });

    this.ctx.on(
      "agent/pre-step",
      async (payload, next) => {
        const node = this.state.doc.nodes.find(node => node.sessionId === payload.agent.id);
        if (node) {
          this.packTools.attach(node, payload.agent);
          await this.taintGuard.bindRoot(payload.agent.id);
          const manifest = await this.agentSlots.beforeStep(node, payload.agent, payload);
          const active = this.scheduler.activeSessionStep(payload.agent.id);
          if (active) active.step.slotManifest = manifest;
        }
        const decision = await next();
        return this.references.onPreStep(payload.agent, decision);
      },
      { prepend: true },
    );

    this.ctx.on("agent/inbox/claimed", ({ agent, message, turn }) => {
      if (message.source.kind === "flowspace-message") this.messageHops.set(agent.id, Math.max(this.messageHops.get(agent.id) ?? 0, message.source.hop + 1));
      this.teams.claim(agent, turn, message.source.kind === "user");
      if (message.source.kind === "user") {
        report(
          this.scheduler.claim(
            "rpcId" in message.source ? message.source.rpcId : message.id,
            turn,
            this.teams.reference(agent.id),
          ),
        );
      }
    });

    this.ctx.on("agent/inbox/discarded", ({ message }) => {
      if (message.source.kind === "flowspace-message") report(this.messages.discardedByAdapter(message.source.messageId));
      this.references.onInboxDiscarded(message.id);
    });

    this.ctx.on("agent/status", ({ agent, status }) => {
      this.ingestor.onAgentStatus(agent.id, status);
      const node = this.state.doc.nodes.find(node => node.sessionId === agent.id);
      if (node && this.messages) this.messages.endpointChanged(node.id);
    });

    const rawCtx = this.ctx as unknown as {
      on(event: string, listener: (...args: unknown[]) => void): () => void;
    };
    rawCtx.on("subagent/start", (rawInfo: unknown) => {
      const info = rawInfo as { id?: string; parentSessionId?: string };
      if (info?.id && info?.parentSessionId) {
        this.ingestor.upsertSubagentBrief(info.id, info.parentSessionId, true);
      }
    });
    rawCtx.on("subagent/end", (rawInfo: unknown) => {
      const info = rawInfo as { id?: string; parentSessionId?: string };
      if (!info?.id) return;
      const parentId =
        info.parentSessionId ??
        this.state.subagents.get(info.id)?.parentSessionId;
      if (parentId) {
        this.ingestor.upsertSubagentBrief(info.id, parentId, false);
      }
    });
    rawCtx.on("api-session/added", (rawSummary: unknown) => {
      const summary = rawSummary as {
        sessionId?: string;
        origin?: string;
        parentSessionId?: string;
        running?: boolean;
      };
      if (
        summary?.origin === "subagent" &&
        summary.sessionId &&
        summary.parentSessionId
      ) {
        this.ingestor.upsertSubagentBrief(
          summary.sessionId,
          summary.parentSessionId,
          Boolean(summary.running),
        );
      }
    });

    this.ctx.on("session/event", (session, event) => {
      this.ingestor.onSessionEvent(session.id, event, report, session.header);
      if (event.type === "user/message" && event.data.source.kind === "flowspace-message") report(this.messages.confirmed(event.data.source.messageId));
    });

    await this.watches.recover().catch((e) =>
      this.ctx.logger.warn("FlowSpace watch recovery: %s", e),
    );

    this.ctx.effect(() => async () => {
      this.disposed = true;
      this.documents.dispose();
      this.director.dispose();
      this.operator.dispose();
      this.watches.dispose();
      await this.triggers.dispose();
      this.connections.dispose();
      await this.triggerDomain.close();
      await this.messages.dispose();
      await this.messageAdapters.dispose();
      await this.messageDomain.close();
      this.taintGuard.dispose();
      await this.taintGuard.flush();
      this.packTools.dispose();
      await this.packs.dispose();
      await this.composites.dispose();
      this.agentSlots.dispose();
      this.references.dispose();
      this.operations.dispose();
      await this.scheduler.dispose();
      this.state.listeners.forEach((fn) => fn());
      await this.domain.close();
    });
  }

  private catalogChanged(): void {
    if (!this.scheduler) { this.publish(); return; }
    void this.scheduler.transact(async () => {
      await this.packs?.migrateDocument(this.state.doc);
      await this.packs?.refreshDefinitions(this.state.doc);
      checkGraph(this.state.doc, { mode: "load" });
      await this.documents.persist();
    }).catch(error => this.ctx.logger.warn("FlowSpace catalog refresh: %s", error));
  }

  private publish(): void {
    if (this.agentSlots && !this.slotSyncQueued && !this.disposed) {
      this.slotSyncQueued = true;
      queueMicrotask(() => {
        this.slotSyncQueued = false;
        if (this.disposed) return;
        for (const node of this.state.doc.nodes) if (node.sessionId) void this.taintGuard.bindRoot(node.sessionId).catch(error => this.ctx.logger.warn("FlowSpace family binding: %s", error));
        for (const run of this.state.runs) {
          if (!["completed", "cancelled", "error", "interrupted"].includes(run.state)) continue;
          void this.packs?.releaseRun(run.id).catch(error => this.ctx.logger.warn("FlowSpace handle cleanup: %s", error));
        }
        if (this.packs) void this.packs.syncRemovedMessageSessions(new Set(this.state.doc.nodes.map(node => node.id)))
          .catch(error => this.ctx.logger.warn("FlowSpace message session cleanup: %s", error));
        this.packTools?.refresh();
        if (this.triggers) void this.triggers.sync().catch(error => this.ctx.logger.warn("FlowSpace trigger sync: %s", error));
        if (this.messages) void this.messages.syncLinks().catch(error => this.ctx.logger.warn("FlowSpace message links: %s", error));
        void this.agentSlots.refresh().catch(error => this.ctx.logger.warn("FlowSpace slot refresh: %s", error));
      });
    }
    this.state.listeners.forEach((fn) => fn());
  }

  @Remote
  async agentPromptPreview(request: { nodeId: string }): Promise<AgentPromptPreview> {
    const node = this.state.doc.nodes.find(node => node.id === request.nodeId && node.kind === "agent");
    if (!node) throw new Error("Agent 节点已移除");
    const agent = node.sessionId ? this.ctx.agents.get(node.sessionId as SessionId) : undefined;
    const slots = await this.agentSlots.preview(node, agent);
    const sections: AgentPromptPreview["sections"] = agent ? await nativePromptSections(agent, slots)
      : slots.sections.map(section => ({ id: section.id, title: section.title, text: section.text,
        slot: section.slot, edgeId: section.edgeId, tokens: section.estimatedTokens }));
    const prompts = await collectPromptReferences(this.state.doc, node, this.runtime, this.variables);
    for (const { edge, source, snapshot } of prompts.entries) {
      sections.push({ id: "prompt:" + edge.id, title: edge.slotLabel ?? source.title, text: snapshot.text,
        slot: "prompt", edgeId: edge.id, tokens: estimatedTokens(snapshot.text) });
    }
    const { entries } = await collectInjectReferences(this.state.doc, node, this.runtime, this.variables);
    for (const { edge, source, snapshot: captured } of entries) {
      const text = await this.runtime.contextText([captured], node.sessionId, true);
      sections.push({ id: "inject:" + edge.id, title: edge.slotLabel ?? source.title, text,
        slot: "inject", edgeId: edge.id, tokens: estimatedTokens(text) });
    }
    return { nodeId: node.id, ...(node.sessionId ? { sessionId: node.sessionId } : {}), draft: !agent,
      sections, contextUpdates: slots.contextUpdates, warnings: [...slots.warnings, ...prompts.warnings], effectiveIdentityMode: slots.effectiveIdentityMode };
  }

  @Remote
  async createPack(request: import("./sdk/index.ts").CreatePackRequest): Promise<void> {
    await this.packs.create(request);
  }

  private canvasScript(id: string): FlowNode {
    const node = this.state.doc.nodes.find(node => node.id === id && node.flowType === scriptNode.flowType);
    if (!node) throw new Error("请选择脚本节点 / Select a script node");
    return node;
  }

  @Remote
  reviewScript(request: { nodeId: string }): { hash: string; required: boolean; approved: boolean } {
    return this.scriptGrants.review(this.canvasScript(request.nodeId));
  }

  @Remote
  async approveScript(request: { nodeId: string; hash: string }): Promise<void> {
    await this.scheduler.transact(() => this.scriptGrants.approve(this.canvasScript(request.nodeId), request.hash));
    this.publish();
  }

  @Remote
  async exportScriptAsPack(request: ExportScriptRequest): Promise<void> {
    await this.packs.exportScript(this.canvasScript(request.nodeId), request);
  }

  @Remote
  async resetPack(request: { packId: string }): Promise<void> {
    await this.packs.reset(request.packId);
  }

  @Remote
  async setPackOutputTrust(request: { packId: string; trusted: boolean }): Promise<void> {
    await this.packs.setOutputTrust(request.packId, request.trusted);
  }

  @Remote
  async trustPack(request: { packId: string; devMode?: boolean }): Promise<void> {
    await this.packs.trust(request.packId, request.devMode);
  }

  @Remote
  async setPackEnabled(request: { packId: string; enabled: boolean }): Promise<void> {
    await this.packs.setEnabled(request.packId, request.enabled);
  }

  @Remote
  async setPackDevMode(request: { packId: string; devMode: boolean }): Promise<void> {
    await this.packs.setDevMode(request.packId, request.devMode);
  }

  @Remote
  async reloadPacks(): Promise<CatalogResponse> {
    await this.packs.reload();
    await this.composites.reload();
    return this.nodeCatalog.snapshot();
  }

  @Remote
  async saveComposite(request: SaveCompositeRequest): Promise<string> {
    return this.composites.save(structuredClone(this.state.doc),request);
  }

  @Remote
  listConnectionAccounts(request: { packId?: string; connectionKey?: string }): import("./sdk/index.ts").ConnectionAccountRecord[] {
    return this.connections.list(request);
  }

  @Remote
  saveConnectionAccount(request: SaveConnectionAccountRequest): Promise<import("./sdk/index.ts").ConnectionAccountRecord> {
    return this.connections.save(request);
  }

  @Remote
  beginConnectionOAuth(request: BeginConnectionOAuthRequest): Promise<ConnectionOAuthPending> {
    return this.connections.beginOAuth(request);
  }

  @Remote
  completeConnectionOAuth(request: CompleteConnectionOAuthRequest): Promise<import("./sdk/index.ts").ConnectionAccountRecord> {
    return this.connections.completeOAuth(request);
  }

  @Remote
  async revokeConnectionAccount(request: { id: string }): Promise<void> {
    await this.connections.revoke(request.id);
  }

  private requireDocumentNode(nodeId: string): FlowNode {
    const node = this.state.doc.nodes.find((candidate) => candidate.id === nodeId);
    if (!node) throw new Error("节点已移除");
    return node;
  }

  @Remote
  async nodeAction(request: { nodeId: string; actionId: string; payload?: import("./types.ts").JsonValue }):
    Promise<{ configPatch?: JsonObject; summary?: string; data?: import("./types.ts").JsonValue }> {
    const node = this.requireDocumentNode(request.nodeId);
    if (!descriptorOf(node.flowType)?.manifest?.actions?.some((action) => action.id === request.actionId)) throw new Error("节点未声明此操作");
    const callId = crypto.randomUUID();
    try {
      const result = await this.packs.invokeFace(node, "actions", {
        callId, actionId: request.actionId, ...(request.payload === undefined ? {} : { payload: request.payload }),
      }, AbortSignal.timeout(30_000));
      const validated = z.object({ configPatch: z.record(z.string(), z.json()).optional(), summary: z.string().optional(), data: z.json().optional() }).parse(result);
      if (validated.configPatch) descriptorOf(node.flowType)!.configSchema.parse({ ...node.config, ...validated.configPatch });
      return validated;
    } finally { this.taintedPackCalls.delete(callId); }
  }

  @Remote
  async nodeOptions(request: { nodeId: string; field: string; config: JsonObject }): Promise<Array<{ label: string; value: string }>> {
    const node = this.requireDocumentNode(request.nodeId);
    const callId = crypto.randomUUID();
    try {
      const result = await this.packs.invokeFace({ ...node, config: request.config }, "options",
        { callId, field: request.field }, AbortSignal.timeout(30_000));
      return z.array(z.object({ label: z.string(), value: z.string() })).parse(result);
    } finally { this.taintedPackCalls.delete(callId); }
  }

  @Remote
  sampleTrigger(request: { nodeId: string }): Promise<import("./types.ts").ContextSnapshot | null> {
    return this.triggers.sample(request.nodeId);
  }

  @Remote
  async drainTrigger(request: { nodeId: string }): Promise<void> {
    await this.triggers.drain(request.nodeId);
  }

  @Remote
  async skipTriggerInbox(request: { nodeId: string }): Promise<void> {
    await this.triggers.skip(request.nodeId);
  }

  @Remote
  async triggerWebhook(request: { nodeId: string; rotate?: boolean }): Promise<{ url: string }> {
    const web = getWebServer(this.ctx);
    if (!web) throw new Error("此配置未提供Web服务");
    const result = await this.triggers.ensureWebhook(request.nodeId, web.getOrigin(), request.rotate);
    return { url: result.url };
  }

  @Remote
  messageHistory(request: MessageHistoryRequest): Promise<MessageHistoryResponse> { return this.messages.history(request.linkId, request.cursor); }
  @Remote
  async setMessageGrant(request: MessageGrantRequest): Promise<void> { await this.messages.setGrant(request.linkId, request.nodeId, request); }
  @Remote
  async releaseMessage(request: MessageActionRequest): Promise<void> { await this.messages.release(request.id); }
  @Remote
  async discardMessage(request: MessageActionRequest): Promise<void> { await this.messages.discard(request.id); }

  @Remote
  catalog(): CatalogResponse {
    return this.nodeCatalog.snapshot();
  }

  private pendingSources(
    docCopy = sanitizeDocumentForWire(this.state.doc),
    runs = structuredClone(this.state.runs),
  ): PendingItemSources {
    const native = this.nativePending.list();
    const triggers = this.triggers?.list() ?? [];
    return {
      document: docCopy,
      runs,
      native,
      messages: this.messages?.pendingMessages() ?? [],
      triggerStatuses: triggers,
      triggers: triggers.flatMap((status) => {
        const inbox = this.triggers.inbox(status.id), first = inbox[0];
        return first ? [{ nodeId: status.id, eventId: first.eventId, summary: first.summary, at: first.at, count: inbox.length }] : [];
      }),
    };
  }

  @Remote
  explainNode(request: { nodeId: string }): NodeExplanation {
    const docCopy = sanitizeDocumentForWire(this.state.doc);
    const sources = this.pendingSources(docCopy);
    const diagnostics = this.nodeCatalog.diagnostics(docCopy);
    return explainNode(sources, request.nodeId, diagnostics);
  }

  @Remote
  async resolvePending(request: ResolvePendingRequest): Promise<ResolvePendingResult> {
    const sources = this.pendingSources();
    const item = derivePendingItems(sources).find((entry) => entry.id === request.itemId);
    if (!item) throw new Error("该待处理项已不存在或已处理");
    const allowedAction = item.actions.find(action => action.id === request.actionId) ??
      (item.kind === "human" && request.actionId === "submit" ? item.actions.find(action => action.id === "out" && action.mode === "human-input") : undefined);
    if (!allowedAction) {
      throw new Error(`该待处理项不支持操作：${request.actionId}`);
    }
    const payload = request.payload;
    switch (item.kind) {
      case "token":
        if (request.actionId === "extend") {
          const extraRounds = typeof payload?.extraRounds === "number" && payload.extraRounds > 0
            ? Math.trunc(payload.extraRounds) : 1;
          await this.scheduler.extendLoop({ runId: item.runId, edgeId: item.edgeId, nodeId: item.nodeId, extraRounds });
        } else if (request.actionId === "release") {
          await this.scheduler.release(item.runId, item.tokenId, true);
        } else if (request.actionId === "dismiss") {
          await this.scheduler.release(item.runId, item.tokenId, false);
        } else {
          throw new Error(`未知的令牌操作：${request.actionId}`);
        }
        return {};
      case "check":
      case "execution-approval":
      case "human": {
        if (allowedAction?.mode === "human-input" && payload === undefined) {
          return {};
        }
        const option = allowedAction.id;
        await this.scheduler.answerHuman(item.runId, item.stepId, option, payload);
        return {};
      }
      case "debug": {
        if (request.actionId !== "continue" && request.actionId !== "step" && request.actionId !== "skip") {
          throw new Error(`未知的断点操作：${request.actionId}`);
        }
        const task = typeof payload?.task === "string" ? payload.task : undefined;
        await this.scheduler.debugStep(item.runId, item.stepId, request.actionId, task);
        return {};
      }
      case "budget":
        await this.scheduler.command(item.runId, "resume");
        return {};
      case "watch":
        await this.watches.resumeWatchedStep(item.runId, item.stepId);
        return {};
      case "emission":
        await this.scheduler.remindEmission(item.runId, item.stepId);
        return {};
      case "message":
        if (request.actionId === "release") await this.messages.release(item.messageId);
        else if (request.actionId === "discard") await this.messages.discard(item.messageId);
        else throw new Error(`未知的消息操作：${request.actionId}`);
        return {};
      case "trigger":
        if (request.actionId === "drain") await this.triggers.drain(item.nodeId);
        else if (request.actionId === "skip") await this.triggers.skip(item.nodeId);
        else throw new Error(`未知的触发器操作：${request.actionId}`);
        return {};
      case "native-approval":
        return { openSessionId: item.sessionId };
    }
  }

  @Remote
  snapshot(): FlowspaceSnapshot {
    const sourceVersions = this.references.computeSourceVersions();
    const docCopy = sanitizeDocumentForWire(this.state.doc);
    this.references.syncLiveReferenceVersions(docCopy, sourceVersions);
    const runs = structuredClone(this.state.runs);
    const now = Date.now();
    for (const run of runs) {
      for (const step of run.steps) {
        const hold = this.state.humanHolds.get(`${run.id}:${step.id}`);
        if (hold && hold.until > now && step.human) step.human.heldByUser = true;
        else if (step.human) delete step.human.heldByUser;
      }
    }
    const sources = this.pendingSources(docCopy, runs);
    const live = [...this.state.live.values()].map(item => ({ ...item,
      pendingInput: sources.native.filter(pending => pending.sessionId === item.sessionId).map(pending => pending.kind) }));
    const triggers = [...sources.triggerStatuses];
    const diagnostics = this.nodeCatalog.diagnostics(docCopy);
    const pendingItems = derivePendingItems(sources);
    const nodeExplanations = deriveNodeExplanations(sources, diagnostics);
    return {
      document: docCopy,
      scriptReviews: Object.fromEntries(docCopy.nodes.filter(n => n.flowType === scriptNode.flowType).map(n => [n.id,this.scriptGrants.review(n)])),
      pendingItems,
      nodeExplanations,
      messageSummaries: this.messages?.summaries() ?? [],
      taintedSessionIds: this.taintGuard.listTainted(),
      webFetchedSessionIds: this.taintGuard.listWebFetched(),
      catalogRevision: this.nodeCatalog.revision,
      diagnostics,
      runs,
      live,
      nativeMessages: [...this.state.nativeMessages.values()].sort(
        (a, b) => a.time - b.time || a.seq - b.seq,
      ),
      nativeOperations: [...this.state.nativeOperations.values()],
      subagents: [...this.state.subagents.values()],
      sourceVersions,
      roles: this.teamAssets.listRoles(),
      teamBlueprints: this.teamAssets.listTeams(),
      teams: this.teams.snapshot(),
      containerChanges: this.containers.changes(),
      variables: this.variables.list(),
      triggers,
      notices: this.state.notices,
      arena: this.arena.list(),
      presentation: structuredClone(this.state.presentation),
      directorBatches: this.state.directorBatches.slice(-30).map(({ beforeNodes: _beforeNodes, beforeEdges: _beforeEdges, afterNodes: _afterNodes, afterEdges: _afterEdges, ...summary }) => structuredClone(summary)),
      controlAudit: structuredClone(this.state.controlAudit.slice(-500)),
      watches: structuredClone(this.state.watches),
      consumedDirectorFocus: { ...this.state.consumedDirectorFocus },
    };
  }

  @Remote
  listRoles(): RoleDefinition[] {
    return this.teamAssets.listRoles();
  }

  @Remote
  async saveRole(request: SaveRoleRequest): Promise<RoleDefinition> {
    return this.scheduler.transact(async () => {
      const role = await this.teamAssets.saveRole(request);
      this.publish();
      return role;
    });
  }

  @Remote
  async archiveRole(
    request: ArchiveTeamAssetRequest,
  ): Promise<RoleDefinition> {
    return this.scheduler.transact(async () => {
      const role = await this.teamAssets.archiveRole(request);
      this.publish();
      return role;
    });
  }

  @Remote
  listTeams(): TeamBlueprint[] {
    return this.teamAssets.listTeams();
  }

  @Remote
  async saveTeam(request: SaveTeamRequest): Promise<TeamBlueprint> {
    return this.scheduler.transact(async () => {
      const team = await this.teamAssets.saveTeam(request);
      this.publish();
      return team;
    });
  }

  @Remote
  async archiveTeam(request: ArchiveTeamAssetRequest): Promise<TeamBlueprint> {
    return this.scheduler.transact(async () => {
      const team = await this.teamAssets.archiveTeam(request);
      this.publish();
      return team;
    });
  }

  @Remote
  async listModelRoutes(): Promise<TeamModelRoute[]> {
    return this.teamAssets.listModelRoutes();
  }

  @Remote
  save(document: FlowspaceDocument): Promise<FlowspaceDocument> {
    return this.documents.save(document);
  }

  @Remote
  async revertContainerChange(id: string): Promise<void> {
    await this.scheduler.transact(() => this.containers.revert(id));
  }

  @Remote
  async trustNote(request: { nodeId: string; text: string }): Promise<void> {
    await this.scheduler.transact(() => this.containers.trustNote(request.nodeId, request.text));
  }

  @Remote
  async writeVariable(request: WriteVariableRequest): Promise<void> {
    await this.scheduler.transact(() => this.variables.manualWrite(request));
  }

  @Remote
  async launchTrigger(request: LaunchTriggerRequest): Promise<FlowspaceRun> {
    return this.triggers.launch(request.nodeId, request.values ?? {});
  }

  @Remote
  debugStep(request: DebugStepRequest): Promise<void> {
    return this.scheduler.debugStep(
      request.runId,
      request.stepId,
      request.action,
      request.task,
    );
  }

  @Remote
  generateReport(request: GenerateReportRequest): Promise<RunReport> {
    return this.documents.generateReport(request);
  }

  @Remote
  importWorkflow(
    request: WorkflowImportRequest,
  ): Promise<WorkflowImportResult> {
    return this.documents.importWorkflow(request);
  }

  @Remote
  draft(request: DraftRequest): Promise<DraftResult> {
    return this.documents.draft(request);
  }

  @Remote
  plan(request: StartRequest): LaunchPlan {
    this.references.syncLiveReferenceVersions(this.state.doc);
    return this.scheduler.plan(request);
  }

  @Remote
  start(request: StartRequest): Promise<FlowspaceRun> {
    this.references.syncLiveReferenceVersions(this.state.doc);
    return this.scheduler.start(request);
  }

  @Remote
  rerunFailed(request: RerunFailedRequest): Promise<FlowspaceRun> {
    return this.scheduler.rerunFailed(request.runId);
  }

  @Remote
  extendLoop(request: ExtendLoopRequest): Promise<void> {
    return this.scheduler.extendLoop(request);
  }

  @Remote
  command(request: RunCommand): Promise<void> {
    return this.scheduler.command(request.runId, request.action);
  }

  @Remote
  resumeWatchedStep(request: { runId: string; stepId: string }): Promise<void> {
    return this.watches.resumeWatchedStep(request.runId, request.stepId);
  }

  @Remote
  answerHuman(request: HumanAnswerRequest): Promise<void> {
    return this.scheduler.answerHuman(
      request.runId,
      request.stepId,
      request.option,
      request.values,
    );
  }

  @Remote
  holdHuman(request: { runId: string; stepId: string; hold: boolean }): Promise<void> {
    return this.operator.holdHuman(request.runId, request.stepId, request.hold);
  }

  @Remote
  interceptHumanProposal(request: { runId: string; stepId: string }): Promise<void> {
    return this.operator.interceptHumanProposal(request.runId, request.stepId);
  }

  @Remote
  remindEmission(request: RemindEmissionRequest): Promise<void> {
    return this.scheduler.remindEmission(request.runId, request.stepId);
  }

  @Remote
  previewData(
    request: DataPreviewRequest,
    signal: AbortSignal,
  ): Promise<DataPreview> {
    return previewDataNode(
      this.ctx,
      this.runtime,
      this.state.doc,
      this.state.runs,
      request,
      signal ?? new AbortController().signal,
    );
  }

  @Remote
  release(request: ReleaseRequest): Promise<void> {
    return this.scheduler.release(
      request.runId,
      request.tokenId,
      request.accept,
    );
  }

  @Remote
  restoreSnapshot(
    request: RestoreSnapshotRequest,
  ): Promise<FlowspaceDocument> {
    return this.documents.restoreSnapshot(request);
  }

  @Remote
  setDirectorFocus(request: { nodeId: string; focus: import("./types.ts").DirectorFocus }): void {
    this.director.setFocus(request.nodeId, request.focus);
  }

  @Remote
  dismissPresentation(): void {
    this.director.dismissPresentation();
  }

  @Remote
  revertDirectorBatch(batchId: string): Promise<{ batchId: string; revertedIds: string[]; skippedIds: string[] }> {
    return this.director.revertDirectorBatch(batchId);
  }

  @Remote
  revertDirectorTurn(turnKey: string): Promise<{ turnKey: string; revertedIds: string[]; skippedIds: string[] }> {
    return this.director.revertDirectorTurn(turnKey);
  }

  @Remote
  async readReferenceSnapshot(request: { edgeId: string }): Promise<ReferenceSnapshot> {
    const doc = this.state.doc;
    const edge = doc.edges.find(edge => edge.id === request.edgeId);
    if (edge?.kind !== "reference") throw new Error("请选择引用线");
    const source = doc.nodes.find(node => node.id === edge.source)!;
    const target = doc.nodes.find(node => node.id === edge.target)!;
    const live = { ...edge, snapshotTitle: undefined, snapshotText: undefined, snapshotContent: undefined };
    const capture = await readReferenceInput(doc, source, live, target, this.runtime, this.variables);
    const hydrated = await this.runtime.hydrateContent(capture);
    const content = hydrated.content?.dataType !== "text" ? hydrated.content : undefined;
    return { title: hydrated.title, text: hydrated.text, content: isUntrusted(hydrated)
      ? inheritTaint(content ?? { dataType: "text", value: hydrated.text }, hydrated) : content };
  }

  /**
   * Re-read what a following display shows and keep the card's cached copy current. Reading never runs a node:
   * a running Agent keeps its last conclusion, and pack read faces are read only when the card asks explicitly.
   */
  @Remote
  async refreshDisplay(request: { nodeId: string; read?: boolean }): Promise<DisplayRefresh> {
    if (typeof request?.nodeId !== "string") throw new Error("请选择展示卡");
    const display = this.state.doc.nodes.find(node => node.id === request.nodeId);
    if (display?.kind !== "display") throw new Error("请选择展示卡");
    const cached = (): DisplayRefresh => ({ title: display.title, text: display.text, at: display.sourceAt, turn: display.sourceTurn });
    const doc = this.state.doc;
    const input = displayInputEdge(doc, display.id);
    const source = input && doc.nodes.find(node => node.id === input.source);
    if (!input || !source || isSnapshotReference(input)) return cached();
    if (source.kind === "agent" && (!source.sessionId || this.state.live.get(source.id)?.running))
      return { ...cached(), pending: !!source.sessionId };
    if (request.read !== true && descriptorOf(source.flowType)?.manifest?.faces.includes("read")) return cached();
    const capture = await readReferenceInput(doc, source, input, display, this.runtime, this.variables);
    const hydrated = await this.runtime.hydrateContent(capture);
    const structured = hydrated.content?.dataType !== "text" ? hydrated.content : undefined;
    const untrusted = isUntrusted(hydrated);
    const content = untrusted ? inheritTaint(structured ?? { dataType: "text" as const, value: hydrated.text }, hydrated) : structured;
    const current = this.state.doc.nodes.find(node => node.id === display.id);
    const currentInput = current && displayInputEdge(this.state.doc, current.id);
    if (current?.kind === "display" && currentInput?.id === input.id && !isSnapshotReference(currentInput) &&
        (current.text !== hydrated.text || (current.taint === "untrusted") !== untrusted)) {
      if (current.text !== hydrated.text) {
        current.text = hydrated.text;
        if (hydrated.seq !== undefined) current.sourceSeq = hydrated.seq;
        delete current.sourceTurn;
        current.sourceAt = source.kind === "agent" ? this.state.live.get(source.id)?.updatedAt ?? Date.now() : Date.now();
      }
      // The taint describes the cached text, so a clean replacement clears it.
      if (untrusted) current.taint = "untrusted";
      else delete current.taint;
      this.publish();
      this.documents.schedulePersist();
    }
    return { title: hydrated.title, text: hydrated.text, content, at: current?.sourceAt, turn: current?.sourceTurn };
  }

  @Remote
  inspectEdgePayload(
    request: InspectEdgeRequest,
  ): Promise<EdgePayloadPreview> {
    return inspectEdgePayload(
      {
        ctx: this.ctx,
        state: this.state,
        runtime: this.runtime,
        references: this.references,
        workspaceFs: this.workspaceFs,
        variables: this.variables,
        readPack: this.readPackReference,
      },
      request,
    );
  }

  @Remote
  bind(request: BindRequest): Promise<FlowNode> {
    return this.documents.bind(request);
  }

  @Remote
  display(request: SourceRequest): Promise<FlowNode> {
    return this.documents.display(request);
  }

  @Remote
  sessions(): Promise<SessionBrief[]> {
    return this.toolBridge.sessions();
  }

  @Remote
  workspaces(): WorkspaceBrief[] {
    return this.toolBridge.workspaces();
  }

  @Remote
  projectStructures(): Promise<WorkspaceStructureBrief[]> {
    return this.toolBridge.projectStructures();
  }

  @Remote
  gitInspect(request: GitInspectRequest): Promise<GitRepoStatus> {
    return this.toolBridge.gitInspect(request);
  }

  @Remote
  gitDiff(request: GitDiffRequest): Promise<GitDiffResult> {
    return this.toolBridge.gitDiff(request);
  }

  @Remote
  gitAction(request: GitActionRequest): Promise<GitRepoStatus> {
    return this.toolBridge.gitAction(request);
  }

  @Remote
  sessionChanges(
    request: SessionChangesRequest,
  ): Promise<SessionChangeTurn[]> {
    return this.toolBridge.sessionChanges(request);
  }

  @Remote
  sessionChangeDiff(
    request: SessionChangeDiffRequest,
  ): Promise<SessionFileDiffView> {
    return this.toolBridge.sessionChangeDiff(request);
  }

  @Remote
  sessionTerminals(request: SessionTerminalsRequest): SessionTerminalBrief[] {
    return this.toolBridge.sessionTerminals(request);
  }

  @Remote
  openSessionTerminal(
    request: SessionTerminalsRequest,
  ): Promise<SessionTerminalBrief> {
    return this.toolBridge.openSessionTerminal(request);
  }

  @Remote
  readTerminalScreen(
    request: TerminalScreenReadRequest,
  ): Promise<TerminalScreenSnapshot> {
    return this.toolBridge.readTerminalScreen(request);
  }

  @Remote
  workspaceFiles(request: WorkspaceFilesRequest): Promise<string[]> {
    return this.workspaceFs.listFiles(request);
  }

  @Remote
  readWorkspaceFile(request: FilePreviewRequest): Promise<WorkspaceFilePreview> {
    return this.workspaceFs.readBoundedText(request);
  }

  public resolveWorkspaceRoot(cwd?: string): string {
    return this.workspaceFs.resolveWorkspaceRoot(cwd);
  }

  @Remote
  canvasPresence(sessionIds: string[]): void {
    this.state.canvasSessions = new Set(sessionIds);
  }

  @Remote
  async stopNode(nodeId: string): Promise<void> {
    const node = this.documents.agentNode(nodeId);
    if (!node.sessionId) return;
    const lead = this.teams.isLead(node.sessionId);
    if (lead) await this.scheduler.stopSettlingTeam(node.sessionId);
    this.ctx.sessionController.cancel({
      sessionId: node.sessionId as SessionId,
    });
    if (lead) await this.teams.interruptMembers(node.sessionId);
  }

  @Remote({ mode: "stream" })
  async *follow(signal: AbortSignal): AsyncIterable<FlowspaceSnapshot> {
    const COALESCE_MS = 16;
    let wake: (() => void) | undefined;
    let coalesceTimer: ReturnType<typeof setTimeout> | undefined;
    let changed = true;
    let lastYieldAt = 0;

    const flushNow = (): void => {
      clearTimeout(coalesceTimer);
      coalesceTimer = undefined;
      wake?.();
    };
    const notify = (): void => {
      changed = true;
      if (signal.aborted || this.disposed) {
        flushNow();
        return;
      }
      if (!wake) return;
      const elapsed = Date.now() - lastYieldAt;
      if (elapsed >= COALESCE_MS) {
        flushNow();
      } else if (!coalesceTimer) {
        coalesceTimer = setTimeout(flushNow, COALESCE_MS - elapsed);
      }
    };
    const onAbort = (): void => {
      changed = true;
      flushNow();
    };

    this.state.listeners.add(notify);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      while (!signal.aborted && !this.disposed) {
        if (!changed) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
        if (signal.aborted || this.disposed) break;
        changed = false;
        wake = undefined;
        lastYieldAt = Date.now();
        yield this.snapshot();
      }
    } finally {
      clearTimeout(coalesceTimer);
      this.state.listeners.delete(notify);
      signal.removeEventListener("abort", onAbort);
    }
  }
}

export default FlowspaceService;
