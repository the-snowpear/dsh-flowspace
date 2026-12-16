import { capturedVersion, collectInjectReferences, collectPromptReferences, formatPromptSlotTexts, readReferenceInput } from "./injectReferences.ts";
import { canAdvanceOnly } from "./graph.ts";
import { edgeFires } from "./schedulerTokens.ts";
import { displayReplacements, expandAgentReferences, isInjectReference, referenceBindingKey, markAgentReferenceSent } from "./agentSlots.ts";
import type {
  ContextSnapshot,
  DataCallTrace,
  ExtendLoopRequest,
  FlowContent,
  FlowEdge,
  FlowNode,
  FlowspaceRun,
  FlowToken,
  JsonObject,
  JsonValue,
  ReferenceEdge,
  RunFanout,
  RunFanoutLane,
  RunStep,
  StartRequest,
  TeamReference,
  InvocationContext,
} from "../types.ts";
import { migrateRun } from "./migrate.ts";
import { budgetHit } from "./budget.ts";
import { DEFAULT_LIST_LIMIT } from "./content.ts";
import { connectionPort } from "./connect.ts";
import {
  members,
  syncUntitledAgentNode,
  syncUntitledAgentTitles,
  uid,
} from "./document.ts";
import { EmissionController } from "./emissionController.ts";
import {
  EventRouter,
  isNativeEventSubscribed,
  isStreamingOutputObserved,
} from "./eventRouter.ts";
import { staticFanoutContent } from "./fanout.ts";
import {
  ancestorsOf,
  graphOrder,
  isFanoutMaster,
  launchPlan,
  reachable,
  reachableWithEvents,
} from "./graph.ts";
import { resolveEffectivePolicy, resolveVisibleNodeIds } from "./controlPolicy.ts";
import {
  advanceGraph,
  applyExtendLoop,
  collectCompletedUpstreamSources,
  deliverContainers,
} from "./graphAdvance.ts";
import { HumanGateController } from "./humanGate.ts";
import { mergePrimaryInputs, snapshotWithContent, withSnapshotMeta } from "./nodes/input.ts";
import { inheritTaint } from "./untrusted.ts";
import { emitsTriggers, isAgentToolReference, nodeFaces, nodeCapabilities } from "./nodes/policy.ts";
import { descriptorOf, isExecutable, portsOf } from "./nodes/registry.ts";
import type { ExecResult } from "./nodes/types.ts";
import { FanoutExecution, laneSessionTitle } from "./runFanout.ts";
import {
  addNoteOnce,
  consumeToken,
  emitDownstreamTokens,
  hasDurableWait,
  hasAgentErrorOutlet,
  markTokenReady,
  pushToken,
  settleRun,
} from "./schedulerTokens.ts";
import {
  isActiveStep as activeStep,
  type RuntimeAdapter,
  type SchedulerControlHooks,
  type SchedulerStore,
  type SchedulerWatchHooks,
} from "./schedulerTypes.ts";
import { staffedIds, teamIdOf } from "./team.ts";

export type { RuntimeAdapter, SchedulerStore };

/** Durable run ownership. A promise queue serializes commands, never model execution. */
export class Scheduler {
  readonly runs: FlowspaceRun[];
  private serial: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private teamSettlements = new Set<string>();
  private executions = new Map<string, AbortController>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private fanout: FanoutExecution;
  private events: EventRouter;
  private emissions: EmissionController;
  private humanGate: HumanGateController;
  private watchHooks?: SchedulerWatchHooks;
  private controlHooks?: SchedulerControlHooks;
  private watchNotifier?: (runs: FlowspaceRun[]) => void | Promise<void>;

  private agentAccess(invocation: InvocationContext | undefined): { actor: FlowNode; visible: Set<string> } | undefined {
    if (!invocation || invocation.kind !== "agent") return undefined;
    const doc = this.store.document();
    const actor = doc.nodes.find(
      (node) =>
        node.id === invocation.actorNodeId &&
        node.kind === "agent" &&
        node.canvasRole === invocation.actorRole,
    );
    if (!actor) throw new Error("操作员发起节点不存在或角色已变更");
    const policy = resolveEffectivePolicy(actor, doc.settings.agentControl);
    return { actor, visible: resolveVisibleNodeIds(doc, policy, actor.id) };
  }

  private expandedIds(doc: ReturnType<SchedulerStore["document"]>, ids: string[]): string[] {
    return ids.flatMap((id) =>
      doc.nodes.find((node) => node.id === id)?.kind === "group"
        ? members(doc, id)
        : [id],
    );
  }

  private validateAgentRequest(request: StartRequest, invocation: InvocationContext | undefined): { visible?: Set<string> } {
    const access = this.agentAccess(invocation);
    if (!access) return {};
    const doc = this.store.document();
    const explicit = this.expandedIds(doc, request.nodeIds);
    if (explicit.some((id) => !access.visible.has(id))) {
      throw new Error("启动目标超出操作员作用域");
    }
    return { visible: access.visible };
  }

  private rejectAgentGateBypass(plan: { roots: string[]; hardBoundaryScope?: string[] }, invocation: InvocationContext | undefined, doc = this.store.document()): void {
    if (!invocation || invocation.kind !== "agent") return;
    const links = doc.edges.filter((edge) => edge.kind === "continuation");
    const access = this.agentAccess(invocation);
    const hardBoundary = plan.hardBoundaryScope
      ? new Set(plan.hardBoundaryScope)
      : access?.visible;
    const fullReachable = new Set(
      reachableWithEvents(plan.roots, links, doc.nodes).filter((id) => !hardBoundary || hardBoundary.has(id)),
    );
    const roots = new Set(plan.roots);
    const pendingNodes = new Set<string>();
    const pendingGateSources = new Set<string>();
    const pendingHumanNodes = new Set<string>();
    for (const run of this.runs) {
      if (!["running", "waiting", "paused"].includes(run.state)) continue;
      for (const step of run.steps) {
        if (step.state === "awaiting" || step.debug) pendingNodes.add(step.nodeId);
        if (step.human?.operation) pendingHumanNodes.add(step.nodeId);
        if (step.debug || (run.budgetPause?.nodeId && run.budgetPause.nodeId === step.nodeId)) pendingGateSources.add(step.nodeId);
      }
      for (const token of run.tokens) {
        if (token.consumed || token.dismissed) continue;
        if (!(token.needsRelease || token.planGate || token.loopCapReached)) continue;
        const edge = run.graph.edges.find((candidate) => candidate.id === token.edgeId);
        if (edge) {
          pendingNodes.add(edge.target);
          pendingGateSources.add(edge.source);
        }
      }
    }
    for (const targetId of fullReachable) {
      const ancestors = new Set(
        ancestorsOf([targetId], links, doc.nodes).filter((id) => !hardBoundary || hardBoundary.has(id)),
      );
      for (const gateId of ancestors) {
        if (roots.has(gateId)) continue;
        const gate = doc.nodes.find((candidate) => candidate.id === gateId);
        if (gate?.runMode === "confirm" || gate && nodeCapabilities(gate).needsHuman) {
          throw new Error("上游存在人工门禁，不能绕过启动下游节点");
        }
      }
      for (const edge of links) {
        if (edge.trigger !== "confirm" || edge.target !== targetId) continue;
        if (roots.has(edge.source) || !ancestors.has(edge.source)) continue;
        throw new Error("上游存在未放行的确认门禁，不能绕过启动下游节点");
      }
      for (const nodeId of pendingNodes) {
        if (!ancestors.has(nodeId) || roots.has(nodeId)) continue;
        const node = doc.nodes.find((candidate) => candidate.id === nodeId);
        if (node && nodeCapabilities(node).needsHuman || pendingGateSources.has(nodeId) || pendingHumanNodes.has(nodeId)) {
          throw new Error("上游存在等待中的人工门禁或暂停，不能绕过启动下游节点");
        }
      }
    }
  }

  private validateRunBoundary(run: FlowspaceRun, invocation: InvocationContext | undefined): Set<string> | undefined {
    const access = this.agentAccess(invocation);
    if (!access) return undefined;
    const affected = new Set([
      ...run.roots,
      ...run.participants,
      ...run.steps.map((step) => step.nodeId),
    ]);
    if ([...affected].some((id) => !access.visible.has(run.graph.compositeOwners?.[id]?.instanceId ?? id))) {
      throw new Error("目标运行超出操作员作用域");
    }
    return access.visible;
  }

  private rejectSelfOrAncestorControl(run: FlowspaceRun, invocation: InvocationContext | undefined): void {
    if (!invocation || invocation.kind !== "agent") return;
    let current = invocation.parentRunId
      ? this.runs.find((candidate) => candidate.id === invocation.parentRunId)
      : this.sessionStep(invocation.actorSessionId)?.run;
    while (current) {
      if (current.id === run.id) throw new Error("不能暂停或取消调用方自身所属运行及其祖先");
      current = current.spawnedBy?.parentRunId
        ? this.runs.find((candidate) => candidate.id === current!.spawnedBy!.parentRunId)
        : undefined;
    }
  }

  private validateSelfReachability(
    roots: string[],
    invocation: InvocationContext | undefined,
    hardBoundaryScope?: Iterable<string>,
    doc = this.store.document(),
  ): void {
    if (!invocation || invocation.kind !== "agent") return;
    const boundary = hardBoundaryScope ? new Set(hardBoundaryScope) : undefined;
    const reachable = reachableWithEvents(roots, doc.edges, doc.nodes)
      .filter((id) => !boundary || boundary.has(id));
    if (reachable.includes(invocation.actorNodeId)) {
      throw new Error("拒绝启动包含或可达操作员自身的子图，防止自递归重入");
    }
  }

  constructor(
    private runtime: RuntimeAdapter,
    private store: SchedulerStore,
    runs: FlowspaceRun[] = [],
  ) {
    this.runs = runs;
    this.fanout = new FanoutExecution(runtime, store, runs);
    this.events = new EventRouter({
      runtime,
      store,
      schedule: (id, deadline, action) => this.schedule(id, deadline, action),
      armDelay: (run, token) => this.armDelay(run, token),
      advance: (run) => this.advance(run),
      settle: (run) => settleRun(run),
      enqueueEventTarget: (run, nodeId, sources, origin) =>
        this.enqueue(run, nodeId, sources, true, undefined, origin),
    });
    this.emissions = new EmissionController({
      runtime,
      store,
      isDisposed: () => this.disposed,
      activeSessionStep: (sessionId) => this.activeSessionStep(sessionId),
      armDelay: (run, token) => this.armDelay(run, token),
      advance: (run) => this.advance(run),
      settle: (run) => settleRun(run),
    });
    this.humanGate = new HumanGateController({
      runtime,
      store,
      isDisposed: () => this.disposed,
      schedule: (id, deadline, action) => this.schedule(id, deadline, action),
      clearTimer: (id) => this.clearTimer(id),
      execute: (run, step, node) => this.execute(run, step, node),
      answerCheckLimit: (run, step, option) => this.answerCheckLimit(run, step, option),
      finishExecStep: (run, step, result, skipped) =>
        this.finishExecStep(run, step, result, skipped),
    });
  }

  setWatchHooks(hooks: SchedulerWatchHooks | undefined): void {
    this.watchHooks = hooks;
  }

  setWatchNotifier(notifier: ((runs: FlowspaceRun[]) => void | Promise<void>) | undefined): void {
    this.watchNotifier = notifier;
  }

  setControlHooks(hooks: SchedulerControlHooks | undefined): void {
    this.controlHooks = hooks;
  }

  transact<T>(action: () => Promise<T>): Promise<T> {
    const next = this.serial.then(async () => {
      const before = new Map(this.runs.map((run) => [run.id, this.runStateSignature(run)]));
      const result = await action();
      let changed = this.runs.length !== before.size;
      for (const run of this.runs) {
        const prior = before.get(run.id);
        if (prior !== this.runStateSignature(run)) {
          run.stateSeq = (run.stateSeq ?? 0) + 1;
          changed = true;
        }
      }
      if (changed && this.watchNotifier) void this.watchNotifier(this.runs);
      return result;
    });
    this.serial = next.catch(() => undefined);
    return next;
  }

  private runStateSignature(run: FlowspaceRun): string {
    return JSON.stringify({
      state: run.state,
      pausedBy: run.pausedBy,
      budgetPause: run.budgetPause,
      steps: run.steps.map((step) => ({
        id: step.id,
        state: step.state,
        endedAt: step.endedAt,
        watching: step.watching,
        human: step.human,
        debug: step.debug,
      })),
      tokens: run.tokens.map((token) => ({ id: token.id, ready: token.ready, consumed: token.consumed, dismissed: token.dismissed, needsRelease: token.needsRelease, planGate: token.planGate })),
    });
  }

  busy(): Set<string> {
    const sessions = new Set(this.runtime.running?.() ?? []);
    return new Set([
      ...this.runs.flatMap((r) => r.steps.filter(activeStep).map((s) => s.nodeId)),
      ...this.runs.flatMap((r) => r.steps.filter((s) => s.state === "awaiting" && Boolean(s.watching)).map((s) => s.nodeId)),
      ...this.store
        .document()
        .nodes.filter((n) => n.sessionId && sessions.has(n.sessionId))
        .map((n) => n.id),
    ]);
  }

  waiting(): Set<string> {
    return new Set(
      this.runs.flatMap((r) =>
        r.tokens
          .filter(
            (t) =>
              !t.ready &&
              !t.consumed &&
              !t.dismissed &&
              (!t.delayUntil || t.needsRelease),
          )
          .flatMap((t) => {
            const edge = r.graph.edges.find((e) => e.id === t.edgeId);
            return edge ? [edge.target] : [];
          }),
      ),
    );
  }

  plan(request: StartRequest) {
    return launchPlan(
      this.store.document(),
      request,
      this.busy(),
      this.waiting(),
    );
  }

  async start(request: StartRequest, invocation?: InvocationContext): Promise<FlowspaceRun> {
    return this.transact(async () => {
      const doc = this.store.document();
      syncUntitledAgentTitles(doc);
      const effectiveKind = request.kind;
      const access = this.agentAccess(invocation);
      this.validateAgentRequest(request, invocation);
      const requested = effectiveKind === "global"
        ? doc.nodes.filter(node => node.runMode === "auto" && !node.generatedBy && !node.masterOf).map(node => node.id)
        : this.expandedIds(doc, request.nodeIds);
      this.store.validateRun?.(doc, requested.filter(id => !access || access.visible.has(id)));
      const planningDoc = access
        ? {
            ...doc,
            nodes: doc.nodes.filter((node) => access.visible.has(node.id)),
            edges: doc.edges.filter((edge) => access.visible.has(edge.source) && access.visible.has(edge.target)),
          }
        : doc;
      const manualDirect = effectiveKind === "single" || effectiveKind === "only";
      const plan = launchPlan(
        planningDoc,
        request,
        access ? new Set([...this.busy()].filter((id) => access.visible.has(id))) : manualDirect ? new Set() : this.busy(),
        access ? new Set([...this.waiting()].filter((id) => access.visible.has(id))) : manualDirect ? new Set() : this.waiting(),
      );
      plan.roots = plan.roots.filter(
        (id) => !request.excludeRootIds?.includes(id),
      );
      const waitingNodeIds = new Set(
        this.runs.flatMap((run) => run.steps
          .filter((step) => step.state === "awaiting" && step.watching)
          .map((step) => step.nodeId)),
      );
      if (plan.roots.some((id) => waitingNodeIds.has(id))) {
        throw new Error("该节点正在等待监听，请先取消等待");
      }
      if (access) {
        plan.roots = plan.roots.filter((id) => access.visible.has(id));
        plan.later = plan.later.filter((id) => access.visible.has(id));
        plan.confirmation = plan.confirmation.filter((id) => access.visible.has(id));
        plan.skipped = plan.skipped.filter((entry) => access.visible.has(entry.nodeId));
        this.validateSelfReachability(plan.roots, invocation, access?.visible);
        this.rejectAgentGateBypass({ ...plan, hardBoundaryScope: access ? [...access.visible] : undefined }, invocation);
      }
      if (!plan.roots.length) throw new Error("没有可启动的 Agent 或静态输入节点");

      const expandIds = (ids: string[]) =>
        ids.flatMap((id) =>
          doc.nodes.find((n) => n.id === id)?.kind === "group"
            ? members(doc, id)
            : [id],
        );

      let scope =
        effectiveKind === "global" || effectiveKind === "single"
          ? null
          : effectiveKind === "to-node"
            ? ancestorsOf(expandIds(request.nodeIds), doc.edges, doc.nodes)
            : expandIds(request.nodeIds);

      const groupTitles =
        effectiveKind === "group"
          ? request.nodeIds
              .map(
                (id) =>
                  doc.nodes.find((n) => n.id === id && n.kind === "group")
                    ?.title,
              )
              .filter((t): t is string => Boolean(t?.trim()))
          : [];
      const customTitle = groupTitles.length
        ? groupTitles.join(" · ")
        : undefined;

      const hardBoundaryScope = access ? [...access.visible] : undefined;
      if (access) {
        const permitted = new Set(access.visible);
        scope = scope ? [...new Set(scope.filter((id) => permitted.has(id)))] : [...permitted];
      }
      const run = await this.create(plan.roots, scope, "canvas", customTitle, invocation, hardBoundaryScope, undefined, effectiveKind === "only");
      if (access) run.participants = run.participants.filter((id) => access.visible.has(run.graph.compositeOwners?.[id]?.instanceId ?? id));
      await this.store.changed();

      for (const id of run.roots) {
        const node = run.graph.nodes.find((n) => n.id === id)!;
        let sources: ContextSnapshot[] = [];
        const sourcePorts: string[] = [];
        let treatAsContinuation = false;
        if (node.kind === "agent" && node.sessionOrigin?.fork && !node.sessionId) {
          const forkSource = run.graph.nodes.find((n) => n.id === node.sessionOrigin!.fork);
          if (!forkSource) {
            run.state = "error";
            run.notes.push(`${node.title}：分叉来源节点不存在`);
            continue;
          }
          try {
            sources = [await this.runtime.capture(forkSource, "fork")];
          } catch (error) {
            run.state = "error";
            run.notes.push(String(error));
            continue;
          }
        }
        if (
          effectiveKind === "single" ||
          effectiveKind === "only" ||
          effectiveKind === "to-node"
        ) {
          const seeded = await collectCompletedUpstreamSources(
            this.runtime,
            run,
            id,
            this.runs,
            sourcePorts,
          );
          if (seeded.length) {
            // Avoid duplicating context from the fork origin on first fork turn.
            const forkOriginId = sources.find((s) => s.kind === "fork")?.sourceNodeId;
            const filtered = forkOriginId
              ? seeded.filter((s) => s.sourceNodeId !== forkOriginId)
              : seeded;
            sources = [...sources, ...filtered];
            if (effectiveKind === "to-node" && filtered.length) {
              treatAsContinuation = true;
            }
          }
        }
        await this.enqueue(run, id, sources, treatAsContinuation, undefined,
          sourcePorts.length ? { sourcePorts } : {}, undefined, request.inputText);
      }
      if (run.fanouts?.length) await this.advance(run);
      settleRun(run);
      await this.store.changed();
      return structuredClone(run);
    });
  }

  /** A manual face is a real root step so validation and execution approvals precede pack code. */
  startManualTrigger(nodeId: string, values: JsonObject = {}, invocation?: InvocationContext, options?: { runId: string }): Promise<FlowspaceRun> {
    return this.transact(async () => {
      if (options) {
        const existing = this.runs.find(run => run.id === options.runId);
        if (existing) {
          if (existing.triggerId !== nodeId) throw new Error("运行 ID 已被其他触发器占用");
          this.validateRunBoundary(existing, invocation);
          if (!existing.steps.length) this.runs.splice(this.runs.indexOf(existing), 1);
          else {
            await this.store.changed();
            await this.advance(existing);
            settleRun(existing);
            await this.store.changed();
            return structuredClone(existing);
          }
        }
      }
      const doc = this.store.document();
      const access = this.agentAccess(invocation);
      if (access && !access.visible.has(nodeId)) throw new Error("触发器超出操作员作用域");
      this.validateSelfReachability([nodeId], invocation, access?.visible);
      const node = doc.nodes.find((candidate) => candidate.id === nodeId && nodeFaces(candidate).includes("manual"));
      if (!node || node.kind !== "flow") throw new Error("手动触发器已移除或不支持 manual 面");
      if (node.runMode === "off" || node.runMode === "bypass") throw new Error("手动触发器已停用或旁路");
      const run = await this.create([nodeId], access ? [...access.visible] : null, "trigger", node.title, invocation,
        access ? [...access.visible] : undefined, options?.runId);
      if (access) run.participants = run.participants.filter((id) => access.visible.has(id));
      run.triggerId = nodeId;
      await this.store.changed();
      await this.enqueue(run, nodeId, [], false, undefined, { triggerValues: structuredClone(values) });
      settleRun(run);
      await this.store.changed();
      return structuredClone(run);
    });
  }

  startTriggered(
    nodeId: string,
    input: ContextSnapshot,
    invocation?: InvocationContext,
    portOutputs?: Record<string, ContextSnapshot>,
    options?: { runId: string },
  ): Promise<FlowspaceRun> {
    return this.transact(async () => {
      if (options) {
        const existing = this.runs.find(run => run.id === options.runId);
        if (existing) {
          if (existing.triggerId !== nodeId) throw new Error("运行 ID 已被其他触发器占用");
          this.validateRunBoundary(existing, invocation);
          if (!existing.steps.length && !existing.tokens.length) this.runs.splice(this.runs.indexOf(existing), 1);
          else {
            await this.store.changed();
            await this.advance(existing);
            settleRun(existing);
            await this.store.changed();
            return structuredClone(existing);
          }
        }
      }
      const doc = this.store.document();
      const access = this.agentAccess(invocation);
      if (access && !access.visible.has(nodeId)) throw new Error("触发器超出操作员作用域");
      this.validateSelfReachability([nodeId], invocation, access?.visible);
      const node = doc
        .nodes.find(
          (n) => n.id === nodeId && emitsTriggers(n),
        );
      if (!node) throw new Error("触发器已移除");
      input = (await this.runtime.freezeContent?.(input, doc.settings.listLimit ?? DEFAULT_LIST_LIMIT)) ?? input;
      const outputs = portOutputs && Object.fromEntries(await Promise.all(Object.entries(portOutputs).map(
        async ([portId, source]) => [portId, (await this.runtime.freezeContent?.(source, doc.settings.listLimit ?? DEFAULT_LIST_LIMIT)) ?? source],
      )));
      const run = await this.create(
        [nodeId],
        access ? [...access.visible] : null,
        "trigger",
        node.title,
        invocation,
        access ? [...access.visible] : undefined,
        options?.runId,
      );
      if (access) run.participants = run.participants.filter((id) => access.visible.has(id));
      run.triggerId = nodeId;
      const routes = outputs && Object.keys(outputs).length ? Object.keys(outputs) : ["out"];
      const now = Date.now();
      const step: RunStep = {
        id: uid(),
        requestId: uid(),
        nodeId,
        state: "completed",
        iteration: 1,
        route: routes.length === 1 ? routes[0] : undefined,
        routes,
        ...(outputs ? { portOutputs: outputs } : {}),
        sources: [input],
        task: "",
        output: input.text,
        createdAt: now,
        endedAt: now,
      };
      run.steps.push(step);
      await emitDownstreamTokens(
        this.runtime,
        (r, t) => this.armDelay(r, t),
        run,
        step,
        node,
        undefined,
        undefined,
        input.text,
        false,
        input,
      );
      if (options) await this.store.changed();
      await this.advance(run);
      settleRun(run);
      await this.store.changed();
      return structuredClone(run);
    });
  }

  nativeStatus(
    sessionId: string,
    kind: "tool" | "output" | "usage",
    summary: string,
    seq?: number,
  ): Promise<void> {
    return this.transact(async () => {
      const owner = this.activeSessionStep(sessionId);
      if (!owner || !isNativeEventSubscribed(owner, kind)) return;
      await this.events.recordStatus(
        owner.run,
        owner.step,
        kind,
        summary,
        undefined,
        seq,
      );
      await this.advance(owner.run);
      await this.store.changed();
    });
  }

  observesOutput(sessionId: string): boolean {
    return isStreamingOutputObserved(this.activeSessionStep(sessionId));
  }

  variableChanged(
    nodeId: string,
    summary: string,
    runId?: string,
    stepId?: string,
    taint?: "untrusted",
  ): Promise<void> {
    return this.transact(async () => {
      if (!runId) return;
      const run = this.runs.find(candidate => candidate.id === runId);
      if (!run || ["cancelled", "interrupted", "error"].includes(run.state)) return;
      if (!run.graph.edges.some(edge => edge.source === nodeId && edge.kind === "event" &&
          edge.event?.kinds.includes("container"))) return;
      const now = Date.now();
      const original = run.steps.find((step) => step.id === stepId);
      const step: RunStep = original
        ? { ...original, nodeId, ...(taint ? { taint } : {}) }
        : {
            id: uid(),
            nodeId,
            requestId: uid(),
            state: "completed",
            iteration: 1,
            createdAt: now,
            endedAt: now,
            task: "",
            sources: [],
            output: summary,
            ...(taint ? { taint } : {}),
          };
      if (!original) run.steps.push(step);
      await this.events.recordStatus(run, step, "container", summary);
      await this.advance(run);
      settleRun(run);
      await this.store.changed();
    });
  }

  /** Rerun failed/interrupted nodes of a run and their affected downstream while reusing completed upstream snapshots (R5). */
  async rerunFailed(runId: string, invocation?: InvocationContext): Promise<FlowspaceRun> {
    return this.transact(async () => {
      const prev = this.requireRun(runId);
      const visible = this.validateRunBoundary(prev, invocation);
      const canvas = this.store.document();
      const latestByNode = new Map<string, RunStep>();
      for (const step of prev.steps) latestByNode.set(step.nodeId, step);
      const failed = [...latestByNode.entries()]
        .filter(([, step]) =>
          ["error", "aborted", "interrupted"].includes(step.state),
        )
        .map(([nodeId]) => nodeId);
      const owners = failed.some(id => prev.graph.compositeOwners?.[id]) ? prev.graph.compositeOwners : undefined;
      const liveNodes = new Map(canvas.nodes.map(n => [n.id,n]));
      const frozenGraph = owners && { ...prev.graph, nodes: prev.graph.nodes.flatMap(n => owners[n.id] ? [n] : liveNodes.get(n.id) ?? []) };
      const doc = frozenGraph ? { ...canvas, ...frozenGraph } : canvas;
      const access = visible && new Set(doc.nodes.filter(n => visible.has(owners?.[n.id]?.instanceId ?? n.id)).map(n => n.id));
      const failedRoots = failed
        .filter((nodeId) =>
          doc.nodes.some((n) => n.id === nodeId && (isExecutable(n) ||
              latestByNode.get(nodeId)?.triggerValues !== undefined && nodeFaces(n).includes("manual"))),
        );
      if (access && failedRoots.some((id) => !access.has(id))) {
        throw new Error("失败节点超出操作员作用域");
      }
      const activeNodes = this.busy();
      if (failedRoots.some((id) => activeNodes.has(id))) {
        throw new Error("失败节点仍在运行中，不能并发重跑");
      }
      this.validateSelfReachability(failedRoots, invocation, access,doc);
      this.rejectAgentGateBypass({ roots: failedRoots, hardBoundaryScope: access ? [...access] : undefined }, invocation,doc);
      if (!failedRoots.length) {
        throw new Error("该次运行没有可重跑的失败或中断节点");
      }
      const reachableFailed = reachable(failedRoots, doc.edges, doc.nodes);
      const scope = prev.scope
        ? [...new Set([...prev.scope, ...reachableFailed])]
        : null;
      const boundedScope = access
        ? [...new Set([...(prev.hardBoundaryScope ?? access), ...access].filter((id) => access.has(id)))]
        : prev.hardBoundaryScope;
      const boundedRunScope = access
        ? (scope ? scope.filter((id) => access.has(id)) : [...access])
        : scope;
      const run = await this.create(failedRoots, boundedRunScope, "canvas", undefined, invocation, boundedScope,undefined,!!prev.singleNodeOnly,frozenGraph);
      if (access) run.participants = run.participants.filter((id) => access.has(id));
      run.forceRerun = true;
      run.notes.push(`自运行 ${prev.title} 局部重跑失败节点及下游`);
      await this.store.changed();
      for (const id of run.roots) {
        const failedStep = latestByNode.get(id);
        const target = run.graph.nodes.find(node => node.id === id);
        const kept = (failedStep?.sources ?? []).flatMap((source, index) => {
          if (target?.kind !== "agent") return [{ source, index }];
          const oldEdges = [...prev.graph.edges, ...expandAgentReferences(prev.graph, id).map(reference => reference.edge)]
            .filter(edge => edge.source === source.sourceNodeId && edge.target === id);
          const hadContinuation = oldEdges.some(edge => edge.kind === "continuation");
          const wasReference = oldEdges.some(edge => edge.kind === "reference");
          if (!wasReference || hadContinuation) return [{ source, index }];
          const currentSource = run.graph.nodes.find(node => node.id === source.sourceNodeId);
          const currentReferences = [...run.graph.edges, ...expandAgentReferences(run.graph, id).map(reference => reference.edge)];
          const stillInjected = currentSource && currentReferences.some(edge => edge.source === currentSource.id &&
            edge.target === id && isInjectReference(currentSource, edge));
          return stillInjected ? [{ source, index }] : [];
        });
        const preservedSources = kept.map(({ source }) => source);
        await this.enqueue(
          run,
          id,
          preservedSources,
          preservedSources.length > 0,
          undefined,
          { sourcePorts: failedStep?.sourcePorts && kept.map(({ index }) => failedStep.sourcePorts![index]),
            ...(failedStep?.triggerValues ? { triggerValues: structuredClone(failedStep.triggerValues) } : {}) },
          failedStep,
        );
      }
      settleRun(run);
      await this.store.changed();
      return structuredClone(run);
    });
  }

  private async create(
    roots: string[],
    scope: string[] | null,
    origin: FlowspaceRun["origin"],
    customTitle?: string,
    invocation?: InvocationContext,
    hardBoundaryScope?: string[] | null,
    allocatedRunId?: string,
    singleNodeOnly = false,
    frozenGraph?: FlowspaceRun["graph"],
  ): Promise<FlowspaceRun> {
    const canvas = this.store.document();
    const doc = frozenGraph ? { ...canvas, ...frozenGraph } : canvas;
    const participants = singleNodeOnly
      ? [...roots]
      : reachableWithEvents(roots, doc.edges, doc.nodes)
          .filter(id => (!scope || scope.includes(id)) && (!hardBoundaryScope || hardBoundaryScope.includes(id)));
    this.store.validateRun?.(doc, participants);
    const runId = allocatedRunId ?? uid();
    const run: FlowspaceRun = {
      id: runId,
      title:
        customTitle ||
        roots
          .map((id) => doc.nodes.find((n) => n.id === id)?.title)
          .filter(Boolean)
          .join(" · "),
      origin,
      budget: doc.settings.budget,
      state: "running",
      createdAt: Date.now(),
      scope,
      ...(singleNodeOnly ? { singleNodeOnly: true } : {}),
      ...(invocation ? { invocation: structuredClone(invocation) } : {}),
      ...(invocation?.kind === "agent" ? {
        spawnedBy: {
          rootRunId: invocation.rootRunId ?? runId,
          ...(invocation.parentRunId ? { parentRunId: invocation.parentRunId } : {}),
          ...(invocation.parentStepId ? { parentStepId: invocation.parentStepId } : {}),
          actorNodeId: invocation.actorNodeId,
          ...(invocation.actorSessionId ? { actorSessionId: invocation.actorSessionId } : {}),
          depth: invocation.depth ?? 1,
          ...(invocation.idempotencyScopeKey ? { idempotencyScopeKey: invocation.idempotencyScopeKey } : {}),
        },
      } : {}),
      ...(hardBoundaryScope !== undefined && hardBoundaryScope !== null ? { hardBoundaryScope: [...hardBoundaryScope] } : {}),
      roots,
      participants: singleNodeOnly ? [...roots] : reachable(roots, doc.edges, doc.nodes),
      graph: structuredClone(frozenGraph ?? {
        nodes: doc.nodes,
        edges: doc.edges,
        ...(doc.loopLimits ? { loopLimits: doc.loopLimits } : {}),
      }),
      listLimit: doc.settings.listLimit ?? DEFAULT_LIST_LIMIT,
      stateSeq: 0,
      steps: [],
      tokens: [],
      notes: [],
      deliverables: [],
    };
    if (!frozenGraph) await this.store.expandRun?.(run,participants);
    if (run.graph.compositeOwners) {
      const included = new Set(participants);
      const expanded = run.graph.nodes.filter(n => included.has(n.id) || Object.hasOwn(run.graph.compositeOwners!, n.id));
      this.store.validateRun?.(run.graph,expanded.map(n => n.id));
      if (invocation?.kind === "agent") {
        const expandedDocument = { ...doc,...run.graph };
        this.validateSelfReachability(run.roots,invocation,run.hardBoundaryScope ?? undefined,expandedDocument);
        this.rejectAgentGateBypass({roots:run.roots,hardBoundaryScope:run.hardBoundaryScope ?? undefined},invocation,expandedDocument);
      }
    }
    for (const node of run.graph.nodes) {
      if (node.flowType !== "flowspace/fanout") continue;
      const inputs = run.graph.edges.filter(
        (edge): edge is ReferenceEdge => edge.target === node.id && edge.kind === "reference",
      );
      for (const edge of inputs) {
        const frozen = staticFanoutContent(
          { nodes: run.graph.nodes, edges: [edge], settings: doc.settings },
          node.id,
        );
        if (!frozen) continue;
        if (inputs.length > 1 && frozen.items) {
          frozen.items = frozen.items.map((item) => ({
            ...item,
            key: JSON.stringify([edge.id, item.key]),
          }));
        }
        edge.snapshotContent = frozen;
      }
    }
    this.runs.push(run);
    return run;
  }

  /** Only direct user input not already owned by a workflow creates a chat run. */
  native(
    sessionId: string,
    requestId: string,
    task: string,
    canvas = false,
    sources: ContextSnapshot[] = [],
  ): Promise<void> {
    return this.transact(async () => {
      if (this.runs.some((r) => r.steps.some((s) => s.requestId === requestId)))
        return;
      const doc = this.store.document(),
        node = doc.nodes.find(
          (n) => n.kind === "agent" && n.sessionId === sessionId,
        );
      if (node?.canvasRole && node.nativeTrigger === "disabled") {
        return;
      }
      if (
        !node ||
        node.generatedBy ||
        isFanoutMaster(doc, node) ||
        node.runMode === "off" ||
        node.runMode === "bypass" ||
        !(
          canvas ||
          (node.nativeTrigger === "inherit"
            ? doc.settings.nativeChatTriggers
            : node.nativeTrigger === "enabled")
        )
      ) {
        return;
      }
      syncUntitledAgentNode(node);
      const run = await this.create([node.id], null, canvas ? "canvas" : "chat");
      const teamId = teamIdOf(node, staffedIds(doc.nodes));
      run.steps.push({
        id: uid(),
        nodeId: node.id,
        requestId,
        sessionId,
        ...(teamId ? { teamRef: node.teamRef ?? { teamId } } : {}),
        state: "queued",
        iteration: 1,
        task,
        sources,
        createdAt: Date.now(),
      });
      await this.store.submitted(node.id, task, false);
      await this.store.changed();
    });
  }

  createWatchOnly(
    sessionId: string,
    actorNodeId: string,
    currentTurn?: number,
    hardBoundaryScope?: string[],
  ): Promise<{ run: FlowspaceRun; step: RunStep }> {
    return this.transact(async () => {
      const doc = this.store.document();
      const run: FlowspaceRun = {
        id: uid(),
        title: "监听等待",
        origin: "chat",
        watchOnly: true,
        state: "waiting",
        stateSeq: 0,
        createdAt: Date.now(),
        scope: hardBoundaryScope ? [...hardBoundaryScope] : null,
        hardBoundaryScope: hardBoundaryScope ? [...hardBoundaryScope] : undefined,
        roots: [actorNodeId],
        participants: [actorNodeId],
        graph: structuredClone({ nodes: doc.nodes, edges: doc.edges }),
        listLimit: doc.settings.listLimit ?? DEFAULT_LIST_LIMIT,
        steps: [],
        tokens: [],
        notes: [],
        deliverables: [],
      };
      const step: RunStep = {
        id: uid(),
        nodeId: actorNodeId,
        requestId: `watch-only:${sessionId}:${currentTurn ?? "direct"}`,
        sessionId,
        turn: currentTurn,
        state: "awaiting",
        iteration: 1,
        task: "等待监听目标",
        sources: [],
        createdAt: Date.now(),
        watching: { watchIds: [], targetRunIds: [], summary: "等待监听目标", wakeups: 0, maxWakeups: 10 },
      };
      run.steps.push(step);
      this.runs.push(run);
      await this.store.changed();
      return { run, step };
    });
  }

  registerSideRequest(stepId: string, requestId: string): Promise<boolean> {
    return this.transact(async () => {
      const step = this.runs.flatMap((run) => run.steps).find((candidate) => candidate.id === stepId);
      if (!step || step.endedAt) return false;
      step.sideRequestIds ??= [];
      if (!step.sideRequestIds.includes(requestId)) step.sideRequestIds.push(requestId);
      await this.store.changed();
      return true;
    });
  }

  /** Confirm a native turn after the session has emitted `turn/start`. */
  onTurnStart(sessionId: string, turn: number, requestId?: string): Promise<void> {
    return this.transact(async () => {
      const candidates = this.runs
        .filter((run) => !["cancelled", "interrupted"].includes(run.state))
        .flatMap((run) => run.steps.map((step) => ({ run, step })))
        .filter(({ step }) => step.sessionId === sessionId && !step.endedAt);
      const owned = requestId
        ? candidates.find(({ step }) => step.requestId === requestId)
          ?? candidates.find(({ step }) => step.turn === turn && !step.sideTurns?.includes(turn))
          ?? candidates.find(({ step }) => step.turn === undefined && step.checkRetries && step.state === "running")
        : candidates.find(({ step }) => step.turn === turn && !step.sideTurns?.includes(turn))
          ?? candidates.find(({ step }) => step.turn === undefined && (step.watching?.pendingWakeup || step.checkRetries && step.state === "running"));
      const pending = owned?.step.watching?.pendingWakeup;
      const sideTurn = owned?.step.sideTurns?.includes(turn) === true;
      if (!owned) return;
      const { step } = owned;
      const beforeWatching = step.watching ? structuredClone(step.watching) : undefined;
      const beforeTurn = step.turn;
      const beforeStartedRequestId = step.turnStartedRequestId;
      const beforeState = step.state;
      if (step.turn === undefined && !sideTurn) step.turn = turn;
      if (!sideTurn && pending && (!requestId || requestId === step.requestId)) {
        step.turnStartedRequestId = step.requestId;
        delete step.watching!.pendingWakeup;
        step.watching!.resumeRequired = false;
      } else if (!sideTurn && step.turn === turn) {
        step.turnStartedRequestId ??= step.requestId;
      }
      if (step.state === "queued") step.state = "running";
      try {
        await this.store.changed();
      } catch (error) {
        if (beforeWatching) step.watching = beforeWatching;
        else delete step.watching;
        if (beforeTurn === undefined) delete step.turn;
        else step.turn = beforeTurn;
        if (beforeStartedRequestId === undefined) delete step.turnStartedRequestId;
        else step.turnStartedRequestId = beforeStartedRequestId;
        step.state = beforeState;
        throw error;
      }
    });
  }

  claim(
    requestId: string,
    turn: number,
    teamRef?: TeamReference,
  ): Promise<void> {
    return this.transact(async () => {
      const step = this.runs
        .flatMap((r) => r.steps)
        .find((s) => s.requestId === requestId);
      const sideStep = this.runs
        .flatMap((r) => r.steps)
        .find((s) => s.sideRequestIds?.includes(requestId) && !s.endedAt);
      if (sideStep) {
        sideStep.sideTurns ??= [];
        if (!sideStep.sideTurns.includes(turn)) sideStep.sideTurns.push(turn);
        await this.store.changed();
        return;
      }
      if (!step || step.endedAt) return;
      const existing = this.runs
        .flatMap((r) => r.steps)
        .find(
          (s) =>
            s !== step &&
            s.sessionId === step.sessionId &&
            s.turn === turn &&
            !s.endedAt,
        );
      if (existing) {
        const owner = this.runs.find((r) => r.steps.includes(step));
        const existingOwner = this.runs.find((r) => r.steps.includes(existing));
        const stepIsChat = owner?.origin === "chat" && !owner.watchOnly;
        const existingIsChat = existingOwner?.origin === "chat" && !existingOwner.watchOnly;
        if (stepIsChat && existingIsChat && owner) {
          existing.task += "\n\n" + step.task;
          owner.steps = owner.steps.filter((candidate) => candidate !== step);
          if (!owner.steps.length) this.runs.splice(this.runs.indexOf(owner), 1);
          await this.store.changed();
          return;
        }
        if (stepIsChat && !existingIsChat && existingOwner) {
          existing.task += "\n\n" + step.task;
          if (owner) {
            owner.steps = owner.steps.filter((candidate) => candidate !== step);
            if (!owner.steps.length) this.runs.splice(this.runs.indexOf(owner), 1);
          }
          await this.store.changed();
          return;
        }
        if (existingIsChat && !stepIsChat && owner) {
          step.task += "\n\n" + existing.task;
          if (existingOwner) {
            existingOwner.steps = existingOwner.steps.filter((candidate) => candidate !== existing);
            if (!existingOwner.steps.length) this.runs.splice(this.runs.indexOf(existingOwner), 1);
          }
        } else {
          existing.task += "\n\n" + step.task;
          existing.turn = turn;
          step.turn = turn;
          existing.state = "running";
          step.state = "running";
          if (teamRef) {
            existing.teamRef = teamRef;
            step.teamRef = teamRef;
          }
          const existingRun = existingOwner;
          if (existingRun) await this.events.recordStatus(existingRun, existing, "running");
          if (owner && owner !== existingRun) await this.events.recordStatus(owner, step, "running");
          await this.store.changed();
          return;
        }
      }
      step.turn = turn;
      if (teamRef) step.teamRef = teamRef;
      step.state = "running";
      const run = this.runs.find((r) => r.steps.includes(step));
      if (run) {
        await this.events.recordStatus(run, step, "running");
        await this.advance(run);
      }
      await this.store.changed();
    });
  }

  /** Record native step/token telemetry from DSH session events inside the scheduler transaction queue. */
  recordTelemetry(
    sessionId: string,
    turn: number,
    delta: {
      addStep?: boolean;
      inputTokens?: number;
      outputTokens?: number;
    },
  ): Promise<boolean> {
    return this.transact(async () => {
      const step = this.runs
        .flatMap((r) => r.steps)
        .find(
          (s) =>
            s.sessionId === sessionId &&
            !s.endedAt &&
            (s.turn === turn || s.sideTurns?.includes(turn) === true || s.turn === undefined || s.state === "settling"),
        );
      if (!step) return false;
      step.telemetry ??= { stepCount: 0, inputTokens: 0, outputTokens: 0 };
      if (delta.addStep) step.telemetry.stepCount += 1;
      if (typeof delta.inputTokens === "number") {
        step.telemetry.inputTokens += delta.inputTokens;
      }
      if (typeof delta.outputTokens === "number") {
        step.telemetry.outputTokens += delta.outputTokens;
      }
      const owner = this.runs.find((run) => run.steps.includes(step));
      if (
        owner &&
        (owner.budget ||
          owner.graph.nodes.find((node) => node.id === step.nodeId)?.budget)
      ) {
        if (await this.enforceBudget(owner, step, false)) {
          await this.store.changed();
        }
      }
      return true;
    });
  }

  private async enforceBudget(
    run: FlowspaceRun,
    step: RunStep,
    beforeDispatch: boolean,
  ): Promise<boolean> {
    if (["cancelled", "interrupted", "error", "completed"].includes(run.state))
      return false;
    const hit = budgetHit(run, step, beforeDispatch, Date.now());
    if (!hit) return false;
    if (!run.budgetPause) {
      run.state = "paused";
      run.pausedBy = "budget";
      const { key: _key, ...details } = hit;
      run.budgetPause = details;
      await this.events.recordStatus(
        run,
        step,
        "budget",
        `${hit.dimension}: ${hit.value} / ${hit.limit}`,
      );
      await this.events.deliverEvents(run, true);
    }
    return true;
  }

  private armBudget(run: FlowspaceRun, step: RunStep): void {
    const limits = run.graph.nodes.find((node) => node.id === step.nodeId)?.budget;
    for (const [scope, duration, start] of [
      ["run", run.budget?.seconds, run.createdAt],
      [step.id, limits?.seconds, step.startedAt ?? Date.now()],
    ] as const) {
      if (duration === undefined) continue;
      this.schedule(
        `budget:${run.id}:${scope}`,
        start + duration * 1000 + 1,
        async () => {
          if (await this.enforceBudget(run, step, false)) {
            await this.store.changed();
          }
        },
      );
    }
  }

  deliverable(
    sessionId: string,
    turn: number,
    seq: number,
    time: number,
    files: { path: string; description?: string }[],
  ): Promise<void> {
    return this.transact(async () => {
      const run = [...this.runs]
        .reverse()
        .find((r) =>
          r.steps.some(
            (s) =>
              s.sessionId === sessionId &&
              (s.turn === turn || (!s.endedAt && s.turn === undefined)),
          ),
        );
      const node = this.store
        .document()
        .nodes.find((n) => n.sessionId === sessionId);
      if (!run || !node) return;
      run.deliverables ??= [];
      for (const file of files) {
        const id = `${sessionId}:${seq}:${file.path}`;
        if (run.deliverables.some((d) => d.id === id)) continue;
        run.deliverables.push({
          id,
          nodeId: node.id,
          sessionId,
          turn,
          seq,
          time,
          path: file.path,
          description: file.description,
        });
      }
      await this.store.changed();
    });
  }

  activeSessionStep(sessionId: string) {
    for (const run of this.runs) {
      if (run.state === "cancelled" || run.state === "interrupted") continue;
      const step = run.steps.find(
        (entry) =>
          entry.sessionId === sessionId &&
          entry.state === "running" &&
          entry.turn !== undefined &&
          !entry.endedAt,
      );
      if (step) return { run, step };
    }
  }

  sessionStep(sessionId: string) {
    let fallback: { run: FlowspaceRun; step: RunStep } | undefined;
    for (const run of this.runs) {
      if (["cancelled", "interrupted"].includes(run.state)) continue;
      const step = run.steps.find((entry) =>
        entry.sessionId === sessionId &&
        !entry.endedAt &&
        (activeStep(entry) || (entry.state === "awaiting" && Boolean(entry.watching))),
      );
      if (!step) continue;
      const result = { run, step };
      if (step.state === "awaiting" && step.watching) return result;
      if ((step.requestHistory?.length ?? 0) > 0) return result;
      if (run.origin !== "chat" || run.watchOnly) return result;
      fallback ??= result;
    }
    return fallback;
  }

  finishAwaitingWatch(runId: string, stepId: string, note?: string): Promise<void> {
    return this.transact(async () => {
      const run = this.runs.find((candidate) => candidate.id === runId);
      const step = run?.steps.find((candidate) => candidate.id === stepId);
      if (!run || !step || step.state !== "awaiting" || step.watching?.watchIds.length || step.watching?.pendingWakeup) return;
      if (note) addNoteOnce(run, note);
      const node = run.graph.nodes.find((candidate) => candidate.id === step.nodeId);
      if (!node) return;
      await this.finishStep(run, step, step.sessionId ?? node.sessionId ?? "", "completed");
      if (run.watchOnly && run.steps.every((candidate) => candidate.endedAt)) run.state = "completed";
      await this.store.changed();
    });
  }

  canEmit(sessionId: string): boolean {
    return this.emissions.canEmit(sessionId);
  }

  emit(
    sessionId: string,
    callId: string,
    values: JsonValue[],
    signal: AbortSignal,
  ): Promise<{ accepted: number; total: number }> {
    const owner = this.emissions.owner(sessionId);
    return this.transact(() =>
      this.emissions.admitEmit(owner, sessionId, callId, values, signal),
    );
  }

  finish(
    sessionId: string,
    turn: number,
    ending: string,
    seq: number,
    output: string,
    error?: string,
    teamFollowup = false,
  ): Promise<void> {
    return this.transact(async () => {
      const matches = (s: RunStep) =>
        s.sessionId === sessionId && !s.endedAt && s.turn === turn;
      const sideMatches = (s: RunStep) =>
        s.sessionId === sessionId && !s.endedAt && s.sideTurns?.includes(turn) === true;
      const settling = (s: RunStep) =>
        s.sessionId === sessionId && s.state === "settling";
      const run =
        this.runs.find((r) => r.steps.some(matches)) ??
        this.runs.find((r) => r.steps.some(sideMatches)) ??
        (teamFollowup
          ? this.runs.findLast((r) => r.steps.some(settling))
          : undefined);
      const sideStep = run?.steps.find(sideMatches);
      const step = run?.steps.find(matches) ?? sideStep ?? run?.steps.findLast(settling);
      if (!run || !step || seq <= (step.endSeq ?? -1)) return;
      if (sideStep) {
        step.sideTurns = (step.sideTurns ?? []).filter((candidate) => candidate !== turn);
        if (step.watching?.watchIds.length && ending === "completed") {
          step.output = output || step.output;
          await this.store.changed();
          return;
        }
      } else {
        step.turn = turn;
      }
      step.endSeq = seq;
      if (output || step.output === undefined) step.output = output;
      if (step.teamRef && ending === "completed" && this.runtime.waitForTeam) {
        step.state = "settling";
        await this.store.changed();
        this.waitForTeam(run, step, sessionId);
      } else {
        await this.finishStep(run, step, sessionId, ending, error);
        if (!sideStep) {
          const shared = this.runs.flatMap((candidateRun) => candidateRun.steps
            .filter((candidateStep) => candidateStep !== step && matches(candidateStep))
            .map((candidateStep) => ({ run: candidateRun, step: candidateStep })));
          for (const peer of shared) await this.finishStep(peer.run, peer.step, sessionId, ending, error);
        }
      }
    });
  }

  private waitForTeam(
    run: FlowspaceRun,
    step: RunStep,
    sessionId: string,
  ): void {
    if (this.teamSettlements.has(step.id)) return;
    this.teamSettlements.add(step.id);
    const finish = (ending: string, error?: string) =>
      this.transact(async () => {
        this.teamSettlements.delete(step.id);
        if (step.state === "settling") {
          await this.finishStep(run, step, sessionId, ending, error);
        }
      });
    void this.runtime
      .waitForTeam!(sessionId)
      .then(
        () => finish("completed"),
        (error) => finish("error", String(error)),
      )
      .catch((error) => console.error("FlowSpace team settlement:", error));
  }

  recordAgentChecks(sessionId: string, checks: NonNullable<RunStep["checks"]>, limitReached: boolean): Promise<void> {
    return this.transact(async () => {
      const owner = this.activeSessionStep(sessionId);
      if (!owner) return;
      (owner.step.checks ??= []).push(...checks);
      owner.step.checkLimitReached = limitReached;
      await this.store.changed();
    });
  }

  private async answerCheckLimit(run: FlowspaceRun, step: RunStep, option: string): Promise<void> {
    const feedback = step.human!.question;
    delete step.human;
    step.checkLimitReached = false;
    if (option === "retry-check") {
      step.checkRetries = (step.checkRetries ?? 0) + 1;
      (step.requestHistory ??= []).push(step.requestId);
      step.requestId = uid();
      delete step.turn;
      delete step.turnStartedRequestId;
      delete step.endedAt;
      step.state = "running";
      run.state = "running";
      await this.store.changed();
      if (this.runtime.retryCheck) await this.runtime.retryCheck(step);
      else await this.runtime.send({ ...step, task: "请根据收尾检查反馈修正后重新检查。\n" + feedback });
      return;
    }
    await this.finishStep(run, step, step.sessionId!, option === "error" ? "error" : "completed", option === "error" ? feedback : undefined);
  }

  private async finishStep(
    run: FlowspaceRun,
    step: RunStep,
    sessionId: string,
    ending: string,
    error?: string,
  ): Promise<void> {
    if (ending !== "completed" && step.watching) {
      await this.watchHooks?.onStepFinished?.(run, step, ending);
    }
    if (ending === "completed" && step.checkLimitReached && !["cancelled", "interrupted"].includes(run.state)) {
      const lastRound = Math.max(0, ...(step.checks ?? []).map(check => check.round));
      const failures = (step.checks ?? []).filter(check => check.round === lastRound && !check.ok);
      step.state = "awaiting";
      step.human = { humanOnly: true, question: "收尾检查已达上限，请决定后续操作。\n" + failures.map(check => check.feedback || check.error || "检查未通过").join("\n"),
        options: ["proceed", "retry-check", ...(hasAgentErrorOutlet(run, step.nodeId) ? ["error"] : [])] };
      run.state = "waiting";
      this.clearTimer(`budget:${run.id}:${step.id}`);
      await this.events.recordStatus(run, step, "waiting");
      await this.store.changed();
      return;
    }
    if (
      ending === "completed" &&
      step.watching &&
      (step.watching.watchIds.length > 0 || Boolean(step.watching.pendingWakeup))
    ) {
      step.state = "awaiting";
      run.state = "waiting";
      if (run.watchOnly && step.watching.watchIds.length === 0 && !step.watching.pendingWakeup) {
        step.endedAt = Date.now();
      }
      await this.store.changed();
      return;
    }
    step.endedAt = Date.now();
    step.telemetry ??= { stepCount: 1, inputTokens: 0, outputTokens: 0 };
    if (step.telemetry.stepCount === 0) step.telemetry.stepCount = 1;
    step.telemetry.durationMs = Math.max(0, step.endedAt - step.createdAt);
    step.state =
      ending === "completed" ||
      ending === "aborted" ||
      ending === "interrupted"
        ? ending
        : "error";
    step.error = error ?? (step.state === "error" ? ending : undefined);
    this.clearTimer(`budget:${run.id}:${step.id}`);
    await this.enforceBudget(run, step, false);
    if (step.parameterRetryFor) {
      const target = run.steps.find(
        (entry) => entry.id === step.parameterRetryFor,
      );
      if (
        target?.operation &&
        target.state === "awaiting" &&
        !["cancelled", "interrupted"].includes(run.state)
      ) {
        const data = step.operationParameters?.[target.nodeId] ?? {};
        for (const field of target.operation.missing) {
          if (data[field]?.trim()) target.operation.values[field] = data[field];
        }
        target.operation.missing = target.operation.missing.filter(
          (field) => !target.operation!.values[field]?.trim(),
        );
        target.operation.review = true;
        delete target.human;
        target.state = "running";
        await this.store.changed();
        this.execute(
          run,
          target,
          run.graph.nodes.find((node) => node.id === target.nodeId)!,
        );
      }
      if (step.state === "error" || step.state === "interrupted") {
        step.state = "skipped";
      }
      settleRun(run);
      await this.store.changed();
      return;
    }
    await this.events.recordStatus(
      run,
      step,
      step.state === "completed" ? "done" : "error",
      step.error ?? step.output,
      ending,
    );

    if (
      step.state === "completed" &&
      !["cancelled", "interrupted"].includes(run.state)
    ) {
      step.route = "out";
      const node = run.graph.nodes.find((n) => n.id === step.nodeId)!;
      const planGateActive = Boolean(
        await this.runtime.isPlanModeActive?.(sessionId),
      );
      if (!run.watchOnly) await this.emissions.deliverAgentResult(run, step, node, planGateActive);
      await this.store.changed();
      if (run.state !== "error") await this.advance(run);
    } else if (
      ["error", "aborted"].includes(step.state) &&
      !["cancelled", "interrupted"].includes(run.state) &&
      hasAgentErrorOutlet(run, step.nodeId)
    ) {
      if (step.emission) step.emission.closed = true;
      const node = run.graph.nodes.find((n) => n.id === step.nodeId)!;
      step.route = "error";
      step.routes = ["error"];
      step.error ??= ending;
      const input = step.output?.trim()
        ? snapshotWithContent(node, { dataType: "text", value: step.output }, step.endedAt)
        : await mergePrimaryInputs(node, step, this.runtime.contextText?.bind(this.runtime));
      const source = withSnapshotMeta(inheritTaint(input, step, step.sources), { error: step.error, route: "error" });
      step.portOutputs = { error: source };
      await emitDownstreamTokens(this.runtime, (r, t) => this.armDelay(r, t), run, step,
        node, sessionId, step.endSeq, step.output ?? "", false, source);
      await this.store.changed();
      await this.advance(run);
    } else {
      if (step.emission) step.emission.closed = true;
      if (
        step.fanoutBatchId ||
        run.fanouts?.some((batch) => batch.producerStepId === step.id)
      ) {
        await this.advance(run);
      }
    }
    settleRun(run);
    await this.store.changed();
  }

  remindEmission(runId: string, stepId: string): Promise<void> {
    return this.transact(async () => {
      const run = this.requireRun(runId);
      const prior = run.steps.find((step) => step.id === stepId);
      if (!prior?.emission?.missing) {
        throw new Error("该步骤没有需要补交的结构化输出");
      }
      if (prior.emission.reminderStepId) return;
      if (["cancelled", "interrupted", "paused"].includes(run.state)) {
        throw new Error("当前运行无法补交输出");
      }
      run.state = "running";
      await this.enqueue(run, prior.nodeId, prior.sources, true, prior);
      settleRun(run);
      await this.store.changed();
    });
  }

  stopSettlingTeam(sessionId: string): Promise<void> {
    return this.transact(async () => {
      for (const run of this.runs) {
        for (const step of run.steps) {
          if (step.sessionId === sessionId && step.state === "settling") {
            await this.watchHooks?.onStepCancelled?.(run, step);
            await this.finishStep(run, step, sessionId, "aborted");
          }
        }
      }
    });
  }

  private async finishExecStep(
    run: FlowspaceRun,
    step: RunStep,
    result: Exclude<ExecResult, { awaiting: unknown }>,
    skipped = false,
  ): Promise<void> {
    const node = run.graph.nodes.find((n) => n.id === step.nodeId)!;
    step.state = skipped ? "skipped" : "completed";
    const routes = result.routes ?? (result.route !== undefined ? [result.route] :
      Object.keys(result.portOutputs ?? {}).length ? Object.keys(result.portOutputs!) :
      portsOf(node).some((port) => port.id === "out" && port.role === "continuation" && port.direction === "out") ? ["out"] : []);
    step.routes = [...new Set(routes)];
    step.route = result.route ?? (step.routes.length === 1 ? step.routes[0] : undefined);
    const errorRoute = step.routes.includes("error");
    if (errorRoute) step.error ??= result.source.meta?.error ?? result.output;
    if (errorRoute) result.source = withSnapshotMeta(result.source, { error: step.error, route: "error" });
    step.portOutputs = result.portOutputs ?? Object.fromEntries(step.routes.map((route) => [route, result.source]));
    if (step.portOutputs.error && errorRoute)
      step.portOutputs.error = withSnapshotMeta(step.portOutputs.error, { error: step.error, route: "error" });
    if (result.writeResult) step.writeResult = result.writeResult;
    if (result.cacheKey) step.cacheKey = result.cacheKey;
    step.output = result.output;
    step.verdict = result.verdict;
    if (result.dataCalls) step.dataCalls = result.dataCalls;
    if (
      !skipped &&
      !errorRoute &&
      descriptorOf(node.flowType)?.family === "data"
    ) {
      step.outputContent = result.source.content;
      if (nodeCapabilities(node).accumulates && result.source.content) {
        await this.store.recordAccumulator?.(run, step, node, result.source);
        const states = (run.accumulators ??= []);
        const state = states.find((existing) => existing.nodeId === node.id);
        if (state) state.content = result.source.content;
        else states.push({ nodeId: node.id, content: result.source.content });
      }
    }
    step.endedAt = Date.now();
    step.telemetry = {
      stepCount: 1,
      inputTokens: 0,
      outputTokens: 0,
      ...result.telemetry,
      durationMs: step.endedAt - step.createdAt,
    };
    this.clearTimer(`budget:${run.id}:${step.id}`);
    await this.enforceBudget(run, step, false);
    if (!skipped) {
      await this.events.recordStatus(
        run,
        step,
        errorRoute ? "error" : "done",
        result.output,
        step.route,
      );
    }
    await emitDownstreamTokens(
      this.runtime,
      (r, t) => this.armDelay(r, t),
      run,
      step,
      node,
      undefined,
      undefined,
      result.output,
      false,
      result.source,
      new Set(run.tokens.filter(t => t.stepId === step.id && t.streamFrom === step.id && !t.deliveryFace).map(t => t.edgeId)),
    );
    await this.advance(run);
    settleRun(run);
    await this.store.changed();
  }

  private execute(run: FlowspaceRun, step: RunStep, node: FlowNode): void {
    const controller = new AbortController();
    this.executions.set(step.id, controller);
    const recordCall = (trace: DataCallTrace) =>
      this.transact(async () => {
        if (this.disposed) return;
        (step.dataCalls ??= []).push(trace);
        const telemetry = (step.telemetry ??= {
          stepCount: 0,
          inputTokens: 0,
          outputTokens: 0,
        });
        telemetry.stepCount++;
        telemetry.inputTokens += trace.inputTokens;
        telemetry.outputTokens += trace.outputTokens;
        await this.enforceBudget(run, step, false);
        await this.store.changed();
      });
    const dispatch = async (previous?: FlowContent): Promise<ExecResult> => {
      if (!this.runtime.execute) throw new Error("Host 未注册节点执行器");
      const configured = step.resolvedConfig
        ? { ...node, config: step.resolvedConfig }
        : node;
      return this.runtime.execute(configured, step, controller.signal, {
        runId: run.id,
        listLimit: run.listLimit,
        previous, forceRerun: run.forceRerun || node.rerun === "always",
        emit: result => this.transact(async () => {
          controller.signal.throwIfAborted();
          if (step.state !== "running" || this.disposed) throw new Error("Stream step ended");
          for (const edge of run.graph.edges) {
            if (edge.source !== node.id || edge.kind !== "continuation" || edge.emitMode !== "stream" || !canAdvanceOnly(run, edge)) continue;
            const target = run.graph.nodes.find(n => n.id === edge.target), port = edge.sourcePort ?? "out";
            if (!target || target.runMode === "off" || !edgeFires(run, edge, step, result.routes?.includes(port) ?? false)) continue;
            const source = result.portOutputs?.[port];
            if (!source) continue;
            const index = run.tokens.filter(t => t.edgeId === edge.id && t.stepId === step.id).length;
            pushToken(run, edge, step, target, inheritTaint(source, step, step.sources), false, (r,t) => this.armDelay(r,t),
              { streamFrom: step.id, fanoutBatchId: step.fanoutBatchId, deliveryFace: { face: "stream", index, done: false } });
          }
          await this.store.changed(); await this.advance(run);
        }),
        recordCall,
      });
    };
    const complete = async (result?: ExecResult, error?: unknown) => {
      this.executions.delete(step.id);
      if (controller.signal.aborted || step.state !== "running" || this.disposed)
        return;
      if (!result) {
        step.error = String(error);
        result = {
          route: "error",
          output: step.error,
          source: withSnapshotMeta(await mergePrimaryInputs(node, step, this.runtime.contextText?.bind(this.runtime)), { error: step.error }),
        };
      }
      if (result.operation) step.operation = result.operation;
      if (result.operationResult) step.operationResult = result.operationResult;
      if ("awaiting" in result) {
        step.state = "awaiting";
        step.human = result.awaiting;
        this.humanGate.armHuman(run, step);
        await this.events.recordStatus(
          run,
          step,
          "waiting",
          step.human.question,
        );
        await this.advance(run);
        settleRun(run);
        await this.store.changed();
      } else {
        await this.finishExecStep(run, step, result);
      }
    };
    const work =
      nodeCapabilities(node).accumulates
        ? this.transact(async () => {
            if (
              controller.signal.aborted ||
              step.state !== "running" ||
              this.disposed
            )
              return;
            const previous = run.accumulators?.find(
              (state) => state.nodeId === node.id,
            )?.content;
            let result: ExecResult;
            try {
              result = await dispatch(previous);
            } catch (error) {
              await complete(undefined, error);
              return;
            }
            await complete(result);
          })
        : dispatch().then(
            (result) => this.transact(() => complete(result)),
            (error) => this.transact(() => complete(undefined, error)),
          );
    void work.catch((error) =>
      console.error("FlowSpace 节点执行收尾失败", error),
    );
  }

  private clearTimer(id: string): void {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
  }

  private schedule(
    id: string,
    deadline: number,
    action: () => Promise<void>,
  ): void {
    this.clearTimer(id);
    if (this.disposed) return;
    const timer = setTimeout(() => {
      this.timers.delete(id);
      if (Date.now() < deadline) this.schedule(id, deadline, action);
      else
        void this.transact(action).catch((error) =>
          console.error("FlowSpace 调度定时器", error),
        );
    }, Math.min(2_147_483_647, Math.max(0, deadline - Date.now())));
    timer.unref();
    this.timers.set(id, timer);
  }

  private armDelay(run: FlowspaceRun, token: FlowToken): void {
    if (token.delayUntil === undefined) return;
    this.schedule(token.id, token.delayUntil, async () => {
      if (
        this.disposed ||
        token.consumed ||
        token.dismissed ||
        ["cancelled", "interrupted"].includes(run.state)
      ) {
        return;
      }
      delete token.delayUntil;
      token.ready = !token.needsRelease && !token.loopCapReached;
      if (token.ready) markTokenReady(run, token);
      await this.advance(run);
      settleRun(run);
      await this.store.changed();
    });
  }

  answerHuman(
    runId: string,
    stepId: string,
    option: string,
    values?: JsonObject,
    caller: "human" | "agent" = "human",
  ): Promise<void> {
    return this.transact(async () => {
      const run = this.requireRun(runId);
      const step = run.steps.find((entry) => entry.id === stepId);
      await this.humanGate.answer(run, stepId, option, values, caller);
      if (step) this.controlHooks?.onHumanAnswered?.(run, step);
    });
  }

  /** Submit a human answer while the caller already owns the scheduler transaction. */
  answerHumanInTransaction(
    runId: string,
    stepId: string,
    option: string,
    values?: JsonObject,
    caller: "human" | "agent" = "human",
  ): Promise<void> {
    return this.humanGate.answer(this.requireRun(runId), stepId, option, values, caller);
  }

  private async advance(run: FlowspaceRun): Promise<void> {
    if (this.disposed) return;
    if (run.state === "paused") await this.fanout.collectCompleted(run);
    else if (!["cancelled", "interrupted", "error"].includes(run.state)) {
      await this.advanceRun(run);
    }
    await this.wakeFanouts(run);
  }

  private async wakeFanouts(except: FlowspaceRun): Promise<void> {
    for (const other of this.runs) {
      if (
        other === except ||
        !["running", "waiting"].includes(other.state) ||
        !this.fanout.hasAdmission(other)
      ) {
        continue;
      }
      await this.advanceRun(other);
      settleRun(other);
    }
  }

  private async advanceRun(run: FlowspaceRun): Promise<void> {
    let expanded: boolean;
    do {
      await advanceGraph(
        {
          runtime: this.runtime,
          store: this.store,
          armDelay: (r, t) => this.armDelay(r, t),
          enqueue: (r, nodeId, sources, isCont, rem, origin) =>
            this.enqueue(r, nodeId, sources, isCont, rem, origin),
        },
        run,
      );
      await deliverContainers(this.store, run, (token, edge, source) => this.enqueue(run, edge.target, [source], true, undefined, {
        deliveryFace: { face: "write", operation: edge.kind === "continuation" ? edge.delivery?.mode : undefined },
        sourcePorts: [edge.targetPort ?? "in"], upstreamStepIds: [token.stepId], fanoutBatchId: token.fanoutBatchId,
      }));
      await this.events.deliverEvents(run);
      expanded = await this.fanout.pump(
        run,
        (edge, step, input, batch) => {
          const target = run.graph.nodes.find((node) => node.id === edge.target)!;
          pushToken(
            run,
            edge,
            step,
            target,
            input,
            false,
            (r, t) => this.armDelay(r, t),
            { fanoutBatchId: batch.id },
          );
        },
        (merge, batch, result, error) =>
          this.finishMerge(run, merge, batch, result, error),
        (batch, lane) => this.cancelFanoutLane(run, batch, lane),
      );
    } while (expanded && run.state !== "error");
  }

  private async finishMerge(
    run: FlowspaceRun,
    node: FlowNode,
    batch: RunFanout,
    source: ContextSnapshot,
    error?: string,
  ): Promise<void> {
    const now = Date.now();
    const step: RunStep = {
      id: uid(),
      requestId: uid(),
      nodeId: node.id,
      iteration:
        run.steps.filter((other) => other.nodeId === node.id).length + 1,
      fanoutId: batch.fanId,
      fanoutBatchId: batch.id,
      state: error ? "error" : "completed",
      route: error ? "error" : "out",
      error,
      task: "",
      sources: [source],
      output: source.text,
      createdAt: now,
      endedAt: now,
    };
    batch.mergeStepId = step.id;
    run.steps.push(step);
    if (
      run.graph.edges.some(
        (edge) => edge.source === batch.groupId && edge.kind === "event",
      )
    ) {
      await this.events.recordStatus(
        run,
        { ...step, nodeId: batch.groupId },
        error ? "error" : "done",
        error ?? source.text,
      );
    }
    if (!error && node.config?.sortMode && node.config.sortMode !== "off") {
      step.state = "running";
      delete step.route;
      delete step.endedAt;
      await this.store.changed();
      this.execute(run, step, node);
      return;
    }
    await emitDownstreamTokens(
      this.runtime,
      (r, t) => this.armDelay(r, t),
      run,
      step,
      node,
      undefined,
      undefined,
      source.text,
      false,
      source,
    );
  }

  private async cancelFanoutLane(
    run: FlowspaceRun,
    batch: RunFanout,
    lane: RunFanoutLane,
  ): Promise<void> {
    for (const step of run.steps.filter(
      (s) =>
        s.fanoutBatchId === batch.id &&
        s.itemKey === lane.item.key &&
        (activeStep(s) || s.state === "awaiting"),
    )) {
      await this.stopStep(step);
      step.state = "aborted";
      step.endedAt = Date.now();
    }
    const edges = new Set(
      run.graph.edges
        .filter(
          (edge) =>
            edge.generatedBy === batch.fanId && edge.itemKey === lane.item.key,
        )
        .map((edge) => edge.id),
    );
    for (const token of run.tokens) {
      if (
        token.fanoutBatchId !== batch.id ||
        !edges.has(token.edgeId) ||
        token.consumed
      ) {
        continue;
      }
      this.clearTimer(token.id);
      token.dismissed = true;
      consumeToken(token);
    }
    lane.state = "cancelled";
    lane.endedAt = Date.now();
  }

  /** Extend bounded-loop round budget (`+1 Round` gate) and immediately advance parked feedback tokens. */
  extendLoop(request: ExtendLoopRequest, invocation?: InvocationContext): Promise<void> {
    return this.transact(() => this.extendLoopInTransaction(request, invocation));
  }

  /** Used by Host controls that reserve their loop quota in the same scheduler transaction. */
  async extendLoopInTransaction(request: ExtendLoopRequest, invocation?: InvocationContext): Promise<void> {
    const run = this.requireRun(request.runId);
    const access = this.validateRunBoundary(run, invocation);
    if (access) {
      const order = graphOrder(run.graph.nodes, run.graph.edges, run.roots);
      const targetIds = request.edgeId
        ? run.graph.edges.filter((edge) => edge.id === request.edgeId).flatMap((edge) => [edge.source, edge.target])
        : request.nodeId
          ? [request.nodeId]
          : run.roots;
      const compIds = new Set(targetIds.map((id) => order.component.get(id)).filter((id): id is number => id !== undefined));
      const componentNodes = run.graph.nodes.filter((node) => compIds.has(order.component.get(node.id) ?? -1));
      const componentEdges = run.graph.edges.filter((edge) => compIds.has(order.component.get(edge.source) ?? -1) || compIds.has(order.component.get(edge.target) ?? -1));
      if (componentNodes.some((node) => !access.has(node.id)) || componentEdges.some((edge) => !access.has(edge.source) || !access.has(edge.target))) {
        throw new Error("目标循环超出操作员作用域");
      }
      this.validateSelfReachability(componentNodes.map((node) => node.id), invocation, access);
    }
    if (["cancelled", "interrupted"].includes(run.state)) return;
    const handledLoopTokens = run.tokens.filter((token) => {
      const edge = run.graph.edges.find((candidate) => candidate.id === token.edgeId);
      return !token.consumed && !token.dismissed && token.loopCapReached &&
        (!request.edgeId || edge?.id === request.edgeId) &&
        (!request.nodeId || edge?.target === request.nodeId);
    });
    const changed = applyExtendLoop(run, request);
    if (!changed) return;
    for (const token of handledLoopTokens) this.controlHooks?.onTokenHandled?.(run, token);
    await this.advance(run);
    settleRun(run);
    await this.store.changed();
  }

  private async enqueue(
    run: FlowspaceRun,
    nodeId: string,
    sources: ContextSnapshot[],
    isContinuation = false,
    reminder?: RunStep,
    origin: Pick<
      RunStep,
      "deliveryFace" | "skippedInputs" | "streamFrom" | "fanoutBatchId" | "sourcePorts" | "upstreamStepIds" | "triggerValues"
    > = {},
    retry?: RunStep,
    overrideTask?: string,
  ): Promise<void> {
    const liveDoc = this.store.document();
    const liveNode = liveDoc.nodes.find((n) => n.id === nodeId);
    const node = run.graph.nodes.find((n) => n.id === nodeId)!;
    if (!node.generatedBy && liveNode?.instruction !== undefined) {
      node.instruction = liveNode.instruction;
    }
    if (!node.generatedBy && liveNode?.planMode !== undefined) {
      node.planMode = liveNode.planMode;
    }
    syncUntitledAgentNode(node);
    if (liveNode) syncUntitledAgentNode(liveNode);

    const task = overrideTask?.trim() || (reminder
      ? `请调用 flow_emit 补交上一轮任务要求的结构化内容。\n\n${reminder.task}`
      : isContinuation
        ? node.instruction.trim() || node.draft.trim()
        : node.draft.trim() || node.instruction.trim()) || retry?.promptInput?.handwritten || "";
    const step: RunStep = {
      id: uid(),
      nodeId,
      requestId: uid(),
      state: "queued",
      iteration: run.steps.filter((s) => s.nodeId === nodeId).length + 1,
      task,
      sources: [...sources],
      ...(node.generatedBy
        ? { fanoutId: node.generatedBy, itemKey: node.itemKey }
        : {}),
      ...origin,
      createdAt: Date.now(),
      ...(reminder ? { reminderFor: reminder.id } : {}),
    };
    if (node.kind === "flow") {
      step.sourcePorts = [
        ...(origin.sourcePorts ??
          sources.map(
            (source) =>
              run.graph.edges.find(
                (edge) =>
                  edge.source === source.sourceNodeId && edge.target === nodeId,
              )?.targetPort ?? "in",
          )),
      ];
    }
    run.steps.push(step);
    if (reminder?.emission) reminder.emission.reminderStepId = step.id;
    try {
      const pendingSentUpdates: { edge: ReferenceEdge; version: string }[] = [];
      let promptText = "";
      const owners = run.graph.compositeOwners;
      const usesComposite = owners && (owners[node.id] || run.graph.edges.some(e => e.kind === "reference" && e.target === node.id && owners[e.source]));
      const referenceGraph = usesComposite ? { ...liveDoc, edges: run.graph.edges, nodes: [...liveDoc.nodes, ...run.graph.nodes.filter(n => owners[n.id])] } : liveDoc;
      const variables = this.store.variables?.(run, step);
      const defaultPort = connectionPort(liveNode ?? node, "reference", "in")?.id ?? "ref";
      const removeReplacedInputs = (replace: (sourceId: string, port: string) => boolean) => {
        const keep = step.sources.map((source, i) => !replace(source.sourceNodeId, step.sourcePorts?.[i] ?? defaultPort));
        step.sources = step.sources.filter((_, i) => keep[i]);
        if (step.sourcePorts) step.sourcePorts = step.sourcePorts.filter((_, i) => keep[i]);
      };
      if (!reminder && node.kind === "agent") {
        const prompts = await collectPromptReferences(referenceGraph, liveNode ?? node, this.runtime, variables, run.listLimit, retry?.promptInput?.bindings);
        run.notes.push(...prompts.warnings);
        if (prompts.entries.length) {
          promptText = formatPromptSlotTexts(prompts.entries);
          step.promptInput = { handwritten: task, bindings: Object.fromEntries(prompts.entries.map(({ edge }) => [edge.id, referenceBindingKey(edge)])) };
          pendingSentUpdates.push(...prompts.entries);
        }
        if (!task && !promptText) throw new Error(`${node.title}：尚未填写指令或消息`);
        const { entries, replaced } = await collectInjectReferences(referenceGraph, liveNode ?? node, this.runtime,
          variables, run.listLimit, retry ? sources : []);
        if (replaced.size) removeReplacedInputs(sourceId => replaced.has(sourceId));
        for (const entry of entries) {
          step.sources.push(entry.snapshot);
          step.sourcePorts?.push(entry.edge.targetPort ?? defaultPort);
          pendingSentUpdates.push(entry);
        }
      } else if (!reminder) {
        const nodes = new Map(referenceGraph.nodes.map(source => [source.id, source]));
        const references = referenceGraph.edges.flatMap(edge => {
          if (edge.kind !== "reference" || edge.target !== nodeId) return [];
          const source = nodes.get(edge.source);
          return source && !isAgentToolReference(source, edge) ? [{ source, edge, port: edge.targetPort ?? defaultPort }] : [];
        });
        const replacedByPort = new Map<string, Set<string>>();
        for (const ref of references) {
          if (ref.source.kind === "display" && !replacedByPort.has(ref.port)) {
            replacedByPort.set(ref.port, displayReplacements(referenceGraph, references.filter(other => other.port === ref.port)));
          }
        }
        if (replacedByPort.size) removeReplacedInputs((sourceId, port) => replacedByPort.get(port)?.has(sourceId) ?? false);
        for (const { source, edge, port } of references) {
          if (replacedByPort.get(port)?.has(source.id)) continue;
          if (retry && sources.some((saved, i) => saved.sourceNodeId === source.id && (!origin.sourcePorts || origin.sourcePorts[i] === port))) continue;
          const fanoutInput = node.flowType === "flowspace/fanout" && edge.snapshotContent === undefined && edge.snapshotText === undefined
            ? staticFanoutContent({ nodes: referenceGraph.nodes, edges: [edge], settings: liveDoc.settings }, nodeId) : undefined;
          if (fanoutInput?.items && references.length > 1) {
            fanoutInput.items = fanoutInput.items.map(item => ({ ...item, key: JSON.stringify([edge.id, item.key]) }));
          }
          const captured = await readReferenceInput(referenceGraph, source, fanoutInput ? { ...edge, snapshotContent: fanoutInput } : edge,
            liveNode ?? node, this.runtime, variables, run.listLimit);
          if (captured.referenceKind === "board-card" && captured.missing) continue;
          step.sources.push(captured);
          step.sourcePorts?.push(port);
          pendingSentUpdates.push({ edge, version: capturedVersion(captured) });
        }
      }
      if (
        new Set(
          step.sources
            .filter((s) => s.kind === "session")
            .map((s) => s.sourceSessionId),
        ).size > 3
      ) {
        throw new Error("一次会话引用最多包含三个来源；更多来源可改用结论");
      }
      await this.store.prepareStep?.(run, step, node);
      // Only the handwritten task is a workflow template here. Notes already had their variables filled in when
      // they were collected, and every other prompt message keeps its literal text.
      if (promptText) step.task = [promptText, step.task].filter(Boolean).join("\n\n");
      const debug = {
        originalTask: task,
        continuation: isContinuation,
        references: pendingSentUpdates.map(({ edge, version }) => ({
          edgeId: edge.id,
          binding: referenceBindingKey(edge),
          version,
        })),
        tools: this.store.toolsFor?.(run, step) ?? [],
      };
      const over =
        !nodeCapabilities(node).eventSink &&
        (await this.enforceBudget(run, step, true));
      if (over || node.breakpoint || run.singleStep) {
        step.state = "awaiting";
        step.debug = { reason: over ? "budget" : "breakpoint", ...debug };
        run.singleStep = false;
        if (!over) await this.events.recordStatus(run, step, "waiting");
        await this.store.changed();
        return;
      }
      await this.admitPrepared(run, step, node, debug);
    } catch (e) {
      step.state = "error";
      step.error = String(e);
      step.endedAt = Date.now();
      if (node.kind === "agent" && hasAgentErrorOutlet(run, node.id))
        await this.finishStep(run, step, step.sessionId ?? "", "error", step.error);
    }
  }

  private async admitPrepared(
    run: FlowspaceRun,
    step: RunStep,
    node: FlowNode,
    prepared: Pick<
      NonNullable<RunStep["debug"]>,
      "references" | "originalTask" | "continuation"
    >,
  ): Promise<void> {
    const { originalTask, continuation, references } = prepared;
    const liveDoc = this.store.document();
    const pendingSentUpdates = references.flatMap(({ edgeId, version, binding }) => {
      const edge = liveDoc.edges.find((e): e is ReferenceEdge => e.kind === "reference" && e.id === edgeId && e.target === node.id) ??
        (node.kind === "agent" ? expandAgentReferences(liveDoc, node.id).find(reference => reference.edge.id === edgeId)?.edge : undefined);
      return edge && (!binding || binding === referenceBindingKey(edge)) ? [{ edge, version, binding }] : [];
    });
    const nodeId = node.id;
    let fork = step.sources.find((s) => s.kind === "fork");
    step.startedAt = Date.now();
    this.armBudget(run, step);
    if (node.kind === "flow") {
      step.state = "running";
      for (const { edge, version } of pendingSentUpdates)
        edge.sentVersion = version;
      if (node.flowType === "flowspace/fanout") {
        await this.fanout.receive(run, node, step);
        await this.store.changed();
        return;
      }
      await this.store.changed();
      this.execute(run, step, node);
      return;
    }
    const current = liveDoc.nodes.find((n) => n.id === nodeId);
    if (current?.sessionId) node.sessionId = current.sessionId;
    if (!fork && !node.sessionId && !node.generatedBy && node.sessionOrigin?.fork) {
      const forkSource =
        run.graph.nodes.find((n) => n.id === node.sessionOrigin!.fork) ??
        liveDoc.nodes.find((n) => n.id === node.sessionOrigin!.fork);
      if (!forkSource) throw new Error(`${node.title}：分叉来源节点不存在`);
      const liveSource = liveDoc.nodes.find((n) => n.id === forkSource.id);
      const sourceWithSession = liveSource?.sessionId ? { ...forkSource, sessionId: liveSource.sessionId } : forkSource;
      const upstreamSeq = step.sources.find((s) => s.sourceNodeId === forkSource.id)?.seq;
      fork = await this.runtime.capture(sourceWithSession, "fork", upstreamSeq);
      // Fork inherits conversation history directly; omit redundant conclusion from the fork origin on first turn.
      step.sources = [fork, ...step.sources.filter((s) => s.sourceNodeId !== forkSource.id)];
    }
    step.sessionId = await this.runtime.ensure(
      node,
      node.sessionId || node.generatedBy ? undefined : fork,
      laneSessionTitle(run, node),
    );
    node.sessionId = step.sessionId;
    const teamId = teamIdOf(node, staffedIds(liveDoc.nodes));
    if (teamId) {
      step.teamRef =
        this.runtime.teamReference?.(step.sessionId) ??
        node.teamRef ??
        { teamId };
    }
    await this.store.bound(nodeId, step.sessionId, fork);
    await this.store.changed();
    await this.runtime.send(step);
    const currentDoc = this.store.document();
    for (const { edge, version, binding } of pendingSentUpdates) {
      markAgentReferenceSent(currentDoc, nodeId, edge.id, version, binding);
    }
    if (!step.reminderFor) {
      await this.store.submitted(nodeId, originalTask, continuation);
    }
    await this.store.changed();
  }

  debugStep(
    runId: string,
    stepId: string,
    action: "continue" | "step" | "skip",
    task?: string,
  ): Promise<void> {
    return this.transact(async () => {
      const run = this.requireRun(runId);
      const step = run.steps.find((entry) => entry.id === stepId);
      if (!step?.debug || step.state !== "awaiting" || run.budgetPause) {
        throw new Error("此步骤未处于可放行的断点");
      }
      const prepared = step.debug;
      if (task !== undefined) step.task = task;
      delete step.debug;
      run.state = "running";
      run.singleStep = action === "step";
      if (action === "skip") {
        await this.humanGate.resolveHuman(run, step, "skip", true);
      } else {
        step.state = "queued";
        const node = run.graph.nodes.find((n) => n.id === step.nodeId)!;
        try {
          await this.admitPrepared(run, step, node, prepared);
        } catch (error) {
          step.state = "error";
          step.endedAt = Date.now();
          step.error = String(error);
          if (node.kind === "agent" && hasAgentErrorOutlet(run, node.id))
            await this.finishStep(run, step, step.sessionId ?? "", "error", step.error);
        }
      }
      settleRun(run);
      await this.store.changed();
    });
  }

  release(runId: string, tokenId: string, accept: boolean): Promise<void> {
    return this.transact(async () => {
      await this.releaseInTransaction(runId, tokenId, accept);
    });
  }

  /** Release a token while the caller already owns the scheduler transaction. */
  async releaseInTransaction(runId: string, tokenId: string, accept: boolean): Promise<void> {
      const run = this.requireRun(runId),
        token = run.tokens.find((t) => t.id === tokenId);
      if (
        !token ||
        token.consumed ||
        token.dismissed ||
        ["cancelled", "interrupted"].includes(run.state)
      ) {
        return;
      }
      if (!accept) {
        this.clearTimer(token.id);
        token.dismissed = true;
        consumeToken(token);
        delete token.loopCapReached;
        delete token.planGate;
      } else {
        if (token.loopCapReached) {
          applyExtendLoop(run, { runId, edgeId: token.edgeId, extraRounds: 1 });
        }
        delete token.planGate;
        delete token.needsRelease;
        token.ready = token.delayUntil === undefined;
        if (token.ready) markTokenReady(run, token);
        token.boundary = false;
      }
      this.controlHooks?.onTokenHandled?.(run, token);
      if (run.state === "waiting") run.state = "running";
      await this.advance(run);
      settleRun(run);
      await this.store.changed();
  }

  command(
    runId: string,
    action: "pause" | "resume" | "cancel",
    invocation?: InvocationContext,
  ): Promise<void> {
    let resumed: FlowspaceRun | undefined;
    const next = this.transact(async () => {
      const run = this.requireRun(runId);
      this.validateRunBoundary(run, invocation);
      if (action === "pause" || action === "cancel") this.rejectSelfOrAncestorControl(run, invocation);
      if (action === "pause") {
        if (["running", "waiting"].includes(run.state)) {
          run.state = "paused";
          run.pausedBy = invocation?.kind === "agent" ? "agent" : "user";
        }
      } else if (action === "resume") {
        if (!["paused", "interrupted"].includes(run.state)) return;
        if (invocation?.kind === "agent" && run.budgetPause) throw new Error("B 类预算暂停必须由用户亲自恢复");
        this.store.validateRun?.(run.graph, run.participants);
        resumed = run;
        run.state = "running";
        delete run.pausedBy;
        if (run.budgetPause) {
          const { nodeId, dimension } = run.budgetPause;
          (run.budgetAcknowledged ??= []).push(
            `${nodeId ?? "run"}:${dimension}`,
          );
          delete run.budgetPause;
          for (const step of run.steps) {
            if (step.debug?.reason === "budget") step.debug.reason = "breakpoint";
          }
        }
        this.restoreWaits(run);
        await this.advance(run);
        settleRun(run);
      } else {
        run.state = "cancelled";
        delete run.pausedBy;
        delete run.pendingEvents;
        for (const step of run.steps.filter(
          (s) => activeStep(s) || s.state === "awaiting",
        )) {
          await this.stopStep(step);
          await this.watchHooks?.onStepCancelled?.(run, step);
          step.state = "aborted";
          step.endedAt = Date.now();
        }
        for (const token of run.tokens) {
          this.clearTimer(token.id);
          consumeToken(token);
        }
        for (const batch of run.fanouts ?? []) {
          batch.closed = true;
          for (const lane of batch.lanes) {
            if (lane.state === "queued" || lane.state === "running") {
              lane.state = "cancelled";
              lane.endedAt = Date.now();
            }
          }
        }
        await this.wakeFanouts(run);
      }
      this.controlHooks?.onRunControl?.(run, action);
      await this.store.changed();
    });
    return next.then(async () => {
      if (resumed) await this.watchHooks?.onRunResumed?.(resumed);
    });
  }

  private async stopStep(step: RunStep): Promise<void> {
    this.clearTimer(step.id);
    if (step.emission) step.emission.closed = true;
    const controller = this.executions.get(step.id);
    if (controller) {
      controller.abort();
      this.executions.delete(step.id);
    } else if (step.sessionId) {
      await this.runtime.cancel(step).catch(() => {});
    }
  }

  /** Safely interrupt all active runs before restoring a canvas snapshot (R10). */
  async interruptAllActive(reasonNote: string): Promise<void> {
    for (const run of this.runs) {
      if (!["running", "waiting", "paused"].includes(run.state)) continue;
      run.state = "interrupted";
      for (const step of run.steps) {
        if (activeStep(step) || step.state === "awaiting") {
          await this.stopStep(step);
          await this.watchHooks?.onStepCancelled?.(run, step);
          step.state = "interrupted";
          step.endedAt = Date.now();
        }
      }
      for (const token of run.tokens) {
        this.clearTimer(token.id);
        if (!token.consumed && !token.dismissed) {
          token.dismissed = true;
        }
      }
      addNoteOnce(run, reasonNote);
    }
  }

  private restoreWaits(run: FlowspaceRun): void {
    for (const batch of run.pendingEvents ?? []) this.events.armEvent(run, batch);
    for (const step of run.steps) {
      if (step.state === "awaiting") this.humanGate.armHuman(run, step);
    }
    for (const token of run.tokens) {
      if (!token.consumed && !token.dismissed) this.armDelay(run, token);
    }
  }

  recover(): Promise<void> {
    return this.transact(async () => {
      const resume: FlowspaceRun[] = [];
      for (const run of this.runs) {
        migrateRun(run);
        if (!["running", "waiting", "paused"].includes(run.state)) continue;
        const hadActiveSteps = run.steps.some(activeStep);
        const resumable =
          hasDurableWait(run) || (run.state === "paused" && !hadActiveSteps);
        if (!resumable) run.state = "interrupted";
        for (const step of run.steps) {
          // C25 proposals are intentionally human-adopted after a Host restart.
          if (step.state === "awaiting" && step.human?.proposal?.submitAt !== undefined) {
            delete step.human.proposal.submitAt;
          }
          const pendingWakeup = step.watching?.pendingWakeup;
          const wakeupStarted = Boolean(
            pendingWakeup && step.turnStartedRequestId && step.turnStartedRequestId === step.requestId,
          );
          if (wakeupStarted) {
            delete step.watching!.pendingWakeup;
            delete step.watching!.resumeRequired;
          }
          if (
            pendingWakeup &&
            ["queued", "running", "awaiting"].includes(step.state) &&
            !wakeupStarted
          ) {
            step.state = "awaiting";
            if (run.state === "paused") {
              delete step.watching!.resumeRequired;
            } else {
              step.watching!.resumeRequired = true;
              run.state = "waiting";
            }
            continue;
          }
          if (
            activeStep(step) ||
            (resumable &&
              step.fanoutBatchId &&
              step.sessionId &&
              step.state === "interrupted" &&
              step.endSeq === undefined)
          ) {
            let patch: Partial<RunStep>;
            try {
              patch =
                step.sessionId && this.runtime.reconcile
                  ? await this.runtime.reconcile(step)
                  : { state: "interrupted", endedAt: Date.now() };
            } catch (err) {
              patch = {
                state: "interrupted",
                endedAt: Date.now(),
                error: String(err),
              };
            }
            Object.assign(step, patch);
            if (step.state === "completed") {
              const source = run.graph.nodes.find((n) => n.id === step.nodeId);
              if (source?.kind === "agent") {
                try {
                  const planGateActive = step.sessionId
                    ? Boolean(
                        await this.runtime.isPlanModeActive?.(step.sessionId),
                      )
                    : false;
                  step.route ??= "out";
                  if (!run.watchOnly) {
                    await this.emissions.deliverAgentResult(
                      run,
                      step,
                      source,
                      planGateActive,
                    );
                  }
                } catch (err) {
                  addNoteOnce(
                    run,
                    `${source.title}：恢复捕获结果失败（${String(err)}）`,
                  );
                }
              }
            } else if (step.emission && !activeStep(step)) {
              step.emission.closed = true;
            }
          }
        }
        if (resumable) {
          this.restoreWaits(run);
          resume.push(run);
        }
        if (hadActiveSteps || !resumable) {
          addNoteOnce(
            run,
            "Host 已重新启动。保留已完成结果；继续只推进尚未投递的接续，中断节点请手动重跑。",
          );
        }
      }
      for (const run of resume) {
        await this.advance(run);
        settleRun(run);
      }
      await this.store.changed();
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const id of this.timers.keys()) this.clearTimer(id);
    await this.transact(async () => {
      for (const run of this.runs.filter((r) =>
        ["running", "waiting", "paused"].includes(r.state),
      )) {
        const active = run.steps.filter(activeStep);
        if (hasDurableWait(run)) {
          if (run.state !== "paused") run.state = "waiting";
        } else if (run.state !== "paused" || active.length) {
          run.state = "interrupted";
        }
        for (const step of active) {
          if (step.watching?.pendingWakeup && step.turn === undefined) {
            step.state = "awaiting";
            if (run.state === "paused") delete step.watching.resumeRequired;
            else {
              step.watching.resumeRequired = true;
              run.state = "waiting";
            }
            continue;
          }
          await this.stopStep(step);
          step.state = "interrupted";
          step.endedAt = Date.now();
        }
      }
      await this.store.changed();
    });
  }

  private requireRun(id: string): FlowspaceRun {
    const run = this.runs.find((r) => r.id === id);
    if (!run) throw new Error("运行记录不存在");
    return run;
  }
}
