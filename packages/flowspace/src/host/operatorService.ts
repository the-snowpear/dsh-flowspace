import { hasSideEffects, isVariableNode, nodeCapabilities } from "../core/nodes/policy.ts";
import type { Context } from "@deepseek-ai/cordis";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import { z } from "zod";
import {
  resolveEffectivePolicy,
  resolveHumanStepPolicy,
  resolveReleaseTokenPolicy,
  resolveVisibleNodeIds,
  type EffectiveCanvasControlPolicy,
} from "../core/controlPolicy.ts";
import { checkAnswers } from "../core/nodes/interactions.ts";
import { boardIdsForReference, containerPermission } from "../core/containers.ts";
import { normalizeBoardColumns } from "../core/board.ts";
import { graphOrder } from "../core/graph.ts";
import { isUntrusted, wrapUntrustedData } from "../core/untrusted.ts";
import type { Scheduler } from "../core/scheduler.ts";
import type {
  CanvasControlAction,
  CanvasWatchRecord,
  ControlAuditEntry,
  FlowNode,
  FlowEdge,
  FlowspaceRun,
  ExtendLoopRequest,
  InvocationContext,
  JsonObject,
  ReferenceEdge,
} from "../types.ts";
import { appendControlAudit, type FlowspaceHostState } from "./state.ts";
import { requestToolApproval, jsonToolOutput, zodToolSchema } from "./toolPrimitives.ts";
import type { ContainerStore } from "./containers.ts";
import type { TriggerRuntime } from "./triggerRuntime.ts";
import type { WatchService } from "./watchService.ts";

const inspectArgs = z.object({
  view: z.enum(["summary", "nodes", "groups", "runs", "run_detail", "boards", "variables", "watches", "triggers"]).optional(),
  ids: z.array(z.string()).optional(),
  runId: z.string().optional(),
  includeOutputs: z.boolean().optional(),
  limit: z.number().int().positive().max(200).optional(),
});

const pendingArgs = z.object({
  runId: z.string().optional(),
  kind: z.enum(["all", "human", "release", "security"]).optional(),
});

const startArgs = z.object({
  kind: z.enum(["single", "only", "selection", "group", "global", "from-node", "to-node"]).optional(),
  nodeIds: z.array(z.string()).optional(),
  excludeRootIds: z.array(z.string()).optional(),
  triggerNodeId: z.string().optional(),
  triggerAction: z.enum(["launch", "drain"]).optional(),
  values: z.record(z.string(), z.unknown()).optional(),
  triggerValues: z.record(z.string(), z.unknown()).optional(),
  inputText: z.string().optional(),
  idempotencyKey: z.string().optional(),
  dryRun: z.boolean().optional(),
});

const controlArgs = z.object({
  runId: z.string(),
  action: z.enum(["pause", "resume", "cancel", "rerun_failed", "extend_loop"]),
  edgeId: z.string().optional(),
  nodeId: z.string().optional(),
  extraRounds: z.number().int().positive().optional(),
});

const watchArgs = z.object({
  runIds: z.array(z.string()).min(1),
  mode: z.enum(["any", "all"]).optional(),
  terminalEvents: z.array(z.string()).optional(),
  edgeEvents: z.array(z.enum(["human_waiting", "security_waiting", "paused"])).optional(),
  timeoutSec: z.number().positive().optional(),
  reason: z.string().optional(),
  idempotencyKey: z.string().optional(),
});

const watchCancelArgs = z.object({
  watchId: z.string().optional(),
  all: z.boolean().optional(),
});

const answerArgs = z.strictObject({
  runId: z.string(),
  stepId: z.string(),
  option: z.string(),
  values: z.record(z.string(), z.json()).optional(),
  rationale: z.string(),
});

const releaseArgs = z.strictObject({
  runId: z.string(),
  tokenId: z.string(),
  accept: z.boolean(),
  rationale: z.string(),
});

const boardActionArgs = z.strictObject({
  nodeId: z.string(),
  action: z.enum(["read", "add", "edit", "delete", "move", "toggle", "comment", "check"]),
  itemId: z.string().optional(),
  expectedVersion: z.string().optional(),
  text: z.string().optional(),
  columnId: z.string().optional(),
  checklistId: z.string().optional(),
});

type OperatorAccess = {
  actor: FlowNode;
  policy: EffectiveCanvasControlPolicy;
  visible: Set<string>;
};

export interface OperatorServiceDeps {
  ctx: Context;
  state: FlowspaceHostState;
  scheduler: Scheduler;
  triggers: TriggerRuntime;
  publish: () => void;
  persist?: () => Promise<void>;
  watches?: WatchService;
  containers?: ContainerStore;
  markSessionTainted?: (sessionId: string, reason: string) => Promise<void>;
  isSessionTainted?: (sessionId: string) => boolean;
}

function truncate(value: string | undefined, max = 2000): string | undefined {
  if (value === undefined) return undefined;
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value;
}

const isSideEffectNode = hasSideEffects;

function invocationFor(actor: FlowNode, turn?: number): Extract<InvocationContext, { kind: "agent" }> {
  return {
    kind: "agent",
    actorNodeId: actor.id,
    actorSessionId: actor.sessionId ?? actor.id,
    actorRole: actor.canvasRole ?? "operator",
    trustTier: actor.trustTier ?? "collaborate",
    ...(turn === undefined ? {} : { turn }),
  };
}

/** Host-owned read/start/control tools for Canvas Operator agents. */
export class OperatorService {
  private static readonly MAX_CACHE_ENTRIES = 500;
  private readonly disposers: (() => void)[] = [];
  private readonly startsByTurn = new Map<string, number>();
  private readonly idempotentStarts = new Map<string, unknown>();
  private readonly retriesByRun = new Map<string, number>();
  private readonly loopExtensionsByRun = new Map<string, number>();
  private readonly activeTurns = new Map<string, number>();
  private readonly turnStats = new Map<string, { starts: number; wakeups: number; watchRegistrations: number }>();
  private readonly pendingStarts = new Map<string, {
    promise: Promise<unknown>;
    resolve: (value: unknown) => void;
    reject: (reason?: unknown) => void;
  }>();
  private readonly proposalTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly releaseApprovals = new Map<string, AbortController>();
  private readonly userHandledRelease = new Set<string>();
  private readonly humanApprovals = new Map<string, AbortController>();
  private readonly userHandledHuman = new Set<string>();

  private touch<K, V>(map: Map<K, V>, key: K, value: V): void {
    map.delete(key);
    map.set(key, value);
    while (map.size > OperatorService.MAX_CACHE_ENTRIES) map.delete(map.keys().next().value!);
  }

  private cached<K, V>(map: Map<K, V>, key: K): V | undefined {
    const value = map.get(key);
    if (value !== undefined) this.touch(map, key, value);
    return value;
  }

  constructor(private readonly deps: OperatorServiceDeps) {
    this.registerTools();
    this.registerTurnLifecycle();
  }

  private registerTurnLifecycle(): void {
    const rawCtx = this.deps.ctx as unknown as {
      on?: (event: string, listener: (...args: unknown[]) => unknown, options?: unknown) => (() => void);
    };
    if (!rawCtx.on) return;
    const sessionOf = (payload: unknown): string | undefined => {
      if (!payload || typeof payload !== "object") return undefined;
      const value = payload as Record<string, unknown>;
      const agent = value.agent;
      if (agent && typeof agent === "object" && typeof (agent as Record<string, unknown>).id === "string") return (agent as Record<string, unknown>).id as string;
      return typeof value.sessionId === "string" ? value.sessionId : undefined;
    };
    const start = (payload: unknown) => {
      const sessionId = sessionOf(payload);
      const turn = (payload as { turn?: unknown } | undefined)?.turn;
      if (sessionId && typeof turn === "number" && this.anyOperator(sessionId)) this.touch(this.activeTurns, sessionId, turn);
    };
    for (const event of ["agent/pre-step", "agent/inbox/claimed"]) {
      this.disposers.push(rawCtx.on(event, (payload, next) => {
        start(payload);
        return typeof next === "function" ? next() : undefined;
      }));
    }
  }

  private actor(sessionId: string): FlowNode | undefined {
    return this.deps.state.doc.nodes.find(
      (node) => node.kind === "agent" && node.sessionId === sessionId,
    );
  }

  private access(sessionId: string, action: CanvasControlAction): OperatorAccess | undefined {
    const actor = this.actor(sessionId);
    if (!actor || actor.canvasRole === undefined) return undefined;
    const policy = resolveEffectivePolicy(actor, this.deps.state.doc.settings.agentControl);
    if (!policy.allowedActions.includes(action)) return undefined;
    return { actor, policy, visible: resolveVisibleNodeIds(this.deps.state.doc, policy, actor.id) };
  }

  private anyOperator(sessionId: string): { actor: FlowNode; policy: EffectiveCanvasControlPolicy } | undefined {
    const actor = this.actor(sessionId);
    if (!actor || actor.canvasRole === undefined) return undefined;
    return { actor, policy: resolveEffectivePolicy(actor, this.deps.state.doc.settings.agentControl) };
  }

  private turnKey(sessionId: string, turn: number | undefined, exec?: ToolRunContext): string {
    const rootCallId = (exec as unknown as { rootCallId?: string } | undefined)?.rootCallId;
    return `${sessionId}:${turn ?? rootCallId ?? "direct"}`;
  }

  private currentTurn(sessionId: string, exec?: ToolRunContext): number | undefined {
    const active = this.cached(this.activeTurns, sessionId);
    if (active !== undefined) return active;
    const candidate = (exec as unknown as { turn?: unknown } | undefined)?.turn;
    return typeof candidate === "number" ? candidate : undefined;
  }

  private resolveInvocationContext(sessionId: string, exec?: ToolRunContext): Extract<InvocationContext, { kind: "agent" }> {
    const actor = this.actor(sessionId);
    if (!actor?.canvasRole) throw new Error("画布控制 Agent 不存在");
    const current = typeof (this.deps.scheduler as unknown as { sessionStep?: (id: string) => { run: FlowspaceRun; step: FlowspaceRun["steps"][number] } | undefined }).sessionStep === "function"
      ? this.deps.scheduler.sessionStep(sessionId)
      : undefined;
    if (current) {
      const rootRunId = current.run.spawnedBy?.rootRunId ?? current.run.id;
      return {
        ...invocationFor(actor, current.step.turn ?? this.currentTurn(sessionId, exec)),
        scopeKey: `step:${current.step.id}`,
        rootRunId,
        parentRunId: current.run.id,
        parentStepId: current.step.id,
        depth: (current.run.spawnedBy?.depth ?? 0) + 1,
      };
    }
    const turn = this.currentTurn(sessionId, exec);
    const scopeKey = `turn:${sessionId}:${turn ?? "direct"}`;
    const statKey = `${sessionId}:${scopeKey}`;
    if (!this.turnStats.has(statKey)) this.touch(this.turnStats, statKey, { starts: 0, wakeups: 0, watchRegistrations: 0 });
    return {
      ...invocationFor(actor, turn),
      scopeKey,
      rootRunId: scopeKey,
      depth: 1,
    };
  }

  private async reserveStart(
    invocation: InvocationContext,
    policy: EffectiveCanvasControlPolicy,
    idempotencyScope?: string,
  ): Promise<{ used: number; remainingTreeRuns: number; deduplicated?: unknown; pending?: Promise<unknown> }> {
    if (invocation.kind !== "agent") return { used: 0, remainingTreeRuns: policy.limits.maxTreeRuns };
    if (typeof (this.deps.scheduler as unknown as { transact?: unknown }).transact !== "function") {
      const key = `${invocation.actorSessionId}:${invocation.scopeKey ?? "direct"}`;
      if (idempotencyScope) {
        const prior = this.cached(this.idempotentStarts, idempotencyScope);
        if (prior !== undefined) return { used: 0, remainingTreeRuns: policy.limits.maxTreeRuns, deduplicated: prior };
        const pending = this.pendingStarts.get(idempotencyScope);
        if (pending) return { used: 0, remainingTreeRuns: policy.limits.maxTreeRuns, pending: pending.promise };
      }
      const stats = this.cached(this.turnStats, key) ?? { starts: 0, wakeups: 0, watchRegistrations: 0 };
      if (stats.starts >= policy.limits.maxStartsPerTurn) throw new Error(`已达到本回合启动配额（${policy.limits.maxStartsPerTurn}）`);
      stats.starts += 1;
      this.touch(this.turnStats, key, stats);
      this.reservePendingStart(idempotencyScope);
      return { used: stats.starts, remainingTreeRuns: Math.max(0, policy.limits.maxTreeRuns - this.deps.state.runs.length - 1) };
    }
    return this.deps.scheduler.transact(async () => {
      if (idempotencyScope) {
        const prior = this.cached(this.idempotentStarts, idempotencyScope);
        if (prior !== undefined) return { used: 0, remainingTreeRuns: policy.limits.maxTreeRuns, deduplicated: prior };
        const pending = this.pendingStarts.get(idempotencyScope);
        if (pending) return { used: 0, remainingTreeRuns: policy.limits.maxTreeRuns, pending: pending.promise };
      }
      if ((invocation.depth ?? 1) > policy.limits.maxSpawnDepth) throw new Error(`已达到最大派生深度（${policy.limits.maxSpawnDepth}）`);
      const key = `${invocation.actorSessionId}:${invocation.scopeKey ?? "direct"}`;
      const current = this.deps.scheduler.sessionStep(invocation.actorSessionId);
      let used: number;
      if (current && invocation.scopeKey?.startsWith("step:")) {
        current.step.controlStats ??= { starts: 0, wakeups: 0, watchRegistrations: 0 };
        used = current.step.controlStats.starts;
        if (used >= policy.limits.maxStartsPerStep) throw new Error(`已达到本步骤启动配额（${policy.limits.maxStartsPerStep}）`);
        current.step.controlStats.starts += 1;
        used += 1;
      } else {
        const stats = this.cached(this.turnStats, key) ?? { starts: 0, wakeups: 0, watchRegistrations: 0 };
        used = stats.starts;
        if (used >= policy.limits.maxStartsPerTurn) throw new Error(`已达到本回合启动配额（${policy.limits.maxStartsPerTurn}）`);
        stats.starts += 1;
        this.touch(this.turnStats, key, stats);
        used += 1;
      }
      const rootRunId = invocation.rootRunId;
      const treeRuns = rootRunId ? this.deps.state.runs.filter((run) => (run.spawnedBy?.rootRunId ?? run.id) === rootRunId).length : this.deps.state.runs.length;
      if (treeRuns >= policy.limits.maxTreeRuns) throw new Error(`已达到运行树配额（${policy.limits.maxTreeRuns}）`);
      this.reservePendingStart(idempotencyScope);
      return { used, remainingTreeRuns: Math.max(0, policy.limits.maxTreeRuns - treeRuns - 1) };
    });
  }

  private reservePendingStart(scope?: string): void {
    if (!scope) return;
    let resolve!: (value: unknown) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<unknown>((resolveValue, rejectValue) => {
      resolve = resolveValue;
      reject = rejectValue;
    });
    // The first caller can fail before another caller awaits this reservation.
    void promise.catch(() => undefined);
    this.pendingStarts.set(scope, { promise, resolve, reject });
    while (this.pendingStarts.size > OperatorService.MAX_CACHE_ENTRIES) this.pendingStarts.delete(this.pendingStarts.keys().next().value!);
  }

  private async releaseStartReservation(invocation: InvocationContext, idempotencyScope?: string): Promise<void> {
    if (invocation.kind !== "agent") return;
    const release = () => {
      if (idempotencyScope) this.settlePendingStart(idempotencyScope, undefined, new Error("启动在提交前被拒绝"));
      const current = this.deps.scheduler.sessionStep(invocation.actorSessionId);
      if (current && invocation.scopeKey?.startsWith("step:")) {
        const stats = current.step.controlStats;
        if (stats && stats.starts > 0) stats.starts -= 1;
        return;
      }
      const key = `${invocation.actorSessionId}:${invocation.scopeKey ?? "direct"}`;
      const stats = this.cached(this.turnStats, key);
      if (stats && stats.starts > 0) this.touch(this.turnStats, key, { ...stats, starts: stats.starts - 1 });
    };
    const scheduler = this.deps.scheduler as unknown as { transact?: <T>(task: () => Promise<T>) => Promise<T> };
    if (scheduler.transact) await scheduler.transact(async () => release());
    else release();
  }

  private settlePendingStart(scope: string | undefined, result: unknown, error?: unknown): void {
    if (!scope) return;
    const pending = this.pendingStarts.get(scope);
    if (!pending) return;
    this.pendingStarts.delete(scope);
    if (error) pending.reject(error);
    else pending.resolve(result);
  }

  private async audit(
    sessionId: string,
    tool: string,
    targetIds: string[],
    summary: string,
    ok: boolean,
    error?: unknown,
    approved?: boolean,
    turn?: number,
  ): Promise<void> {
    const actor = this.actor(sessionId);
    const effectiveTurn = turn ?? this.cached(this.activeTurns, sessionId);
    const entry: ControlAuditEntry = {
      id: crypto.randomUUID(),
      at: Date.now(),
      actorNodeId: actor?.id ?? sessionId,
      actorSessionId: sessionId,
      actorRole: actor?.canvasRole ?? "operator",
      ...(effectiveTurn === undefined ? {} : { turn: effectiveTurn }),
      tool,
      targetIds: [...new Set(targetIds)],
      summary,
      ...(approved === undefined ? {} : { approved }),
      ok,
      ...(error ? { error: String(error) } : {}),
    };
    appendControlAudit(this.deps.state, entry);
    try {
      await this.deps.persist?.();
    } finally {
      this.deps.publish();
    }
  }

  private requireAccess(sessionId: string, action: CanvasControlAction, tool: string): OperatorAccess {
    const access = this.access(sessionId, action);
    if (!access) throw new Error(`当前操作员无权调用 ${tool}`);
    return access;
  }

  private key(runId: string, itemId: string): string {
    return `${runId}:${itemId}`;
  }

  private async transact<T>(task: () => Promise<T> | T): Promise<T> {
    const scheduler = this.deps.scheduler as unknown as {
      transact?: <R>(action: () => Promise<R>) => Promise<R>;
    };
    return scheduler.transact ? scheduler.transact(async () => task()) : task();
  }

  private clearProposalTimer(key: string): void {
    const timer = this.proposalTimers.get(key);
    if (timer) clearTimeout(timer);
    this.proposalTimers.delete(key);
  }

  private clearHumanHold(key: string): void {
    const hold = this.deps.state.humanHolds.get(key);
    if (!hold) return;
    clearTimeout(hold.timer);
    this.deps.state.humanHolds.delete(key);
  }

  private scheduleProposal(runId: string, stepId: string, submitAt: number): void {
    const key = this.key(runId, stepId);
    this.clearProposalTimer(key);
    const timer = setTimeout(() => {
      this.proposalTimers.delete(key);
      void this.transact(async () => {
        const run = this.deps.state.runs.find((candidate) => candidate.id === runId);
        const step = run?.steps.find((candidate) => candidate.id === stepId);
        const human = step?.human;
        const proposal = human?.proposal;
        if (!run || !step || step.state !== "awaiting" || !human || !proposal ||
            proposal.submitAt !== submitAt ||
            ["paused", "cancelled", "interrupted", "error"].includes(run.state) ||
            this.deps.state.humanHolds.has(key) || human.interceptedByUser) return;
        const freshAccess = this.access(proposal.actorSessionId, "answer");
        if (!freshAccess) {
          delete proposal.submitAt;
          await this.deps.persist?.();
          return;
        }
        let fresh: ReturnType<OperatorService["humanAnswerPrecheck"]>;
        try {
          fresh = this.humanAnswerPrecheck(freshAccess, {
            runId,
            stepId,
            option: proposal.option,
            ...(proposal.values !== undefined ? { values: proposal.values } : {}),
            rationale: proposal.rationale,
          });
        } catch {
          delete proposal.submitAt;
          await this.deps.persist?.();
          return;
        }
        if (fresh.policy !== "allow") {
          delete proposal.submitAt;
          await this.deps.persist?.();
          return;
        }
        const scheduler = this.deps.scheduler as unknown as {
          answerHumanInTransaction?: (runId: string, stepId: string, option: string, values?: JsonObject, caller?: "human" | "agent") => Promise<void>;
        };
        if (!scheduler.answerHumanInTransaction) return;
        if (this.deps.isSessionTainted?.(proposal.actorSessionId)) step.taint = "untrusted";
        delete human.proposal;
        await scheduler.answerHumanInTransaction(runId, stepId, proposal.option, proposal.values, "agent");
      }).then(() => this.deps.publish()).catch((error) => {
        this.deps.ctx.logger.warn("FlowSpace 代答提案提交失败：%s", error);
      });
    }, Math.max(0, submitAt - Date.now()));
    timer.unref?.();
    this.proposalTimers.set(key, timer);
  }

  private targetHumanPolicy(node: FlowNode): { mode: "allow" | "confirm" | "human-only"; allowedNodeIds?: string[] } | undefined {
    const value = node.config?.agentPolicy;
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const mode = value.mode;
    if (mode !== "allow" && mode !== "confirm" && mode !== "human-only") return undefined;
    const allowedNodeIds = Array.isArray(value.allowedNodeIds)
      ? value.allowedNodeIds.filter((id): id is string => typeof id === "string")
      : undefined;
    return { mode, ...(allowedNodeIds ? { allowedNodeIds } : {}) };
  }

  /** Hook installed on Scheduler so manual UI actions withdraw agent approval cards. */
  onHumanAnswered(run: FlowspaceRun, step: FlowspaceRun["steps"][number]): void {
    const key = this.key(run.id, step.id);
    this.clearProposalTimer(key);
    this.clearHumanHold(key);
    const approval = this.humanApprovals.get(key);
    if (approval) {
      this.userHandledHuman.add(key);
      approval.abort();
    }
  }

  onTokenHandled(run: FlowspaceRun, token: FlowspaceRun["tokens"][number]): void {
    const key = this.key(run.id, token.id);
    const approval = this.releaseApprovals.get(key);
    if (approval) {
      this.userHandledRelease.add(key);
      approval.abort();
    }
  }

  onRunControl(run: FlowspaceRun, _action: "pause" | "resume" | "cancel"): void {
    for (const [key, approval] of this.releaseApprovals) {
      if (key.startsWith(`${run.id}:`)) {
        this.userHandledRelease.add(key);
        approval.abort();
      }
    }
    for (const step of run.steps) {
      const key = this.key(run.id, step.id);
      this.clearProposalTimer(key);
      this.clearHumanHold(key);
    }
  }

  async holdHuman(runId: string, stepId: string, hold: boolean): Promise<void> {
    await this.transact(async () => {
      const run = this.deps.state.runs.find((candidate) => candidate.id === runId);
      const step = run?.steps.find((candidate) => candidate.id === stepId);
      if (!run || !step || step.state !== "awaiting" || !step.human || step.human.operation) {
        throw new Error("该步骤当前没有可填写的人工作答");
      }
      const key = this.key(runId, stepId);
      if (!hold) {
        this.clearHumanHold(key);
        await this.deps.persist?.();
        return;
      }
      const until = Date.now() + 60_000;
      this.clearHumanHold(key);
      let timer!: ReturnType<typeof setTimeout>;
      timer = setTimeout(() => {
        void this.transact(async () => {
          const current = this.deps.state.humanHolds.get(key);
          if (!current || current.timer !== timer) return;
          clearTimeout(current.timer);
          this.deps.state.humanHolds.delete(key);
          await this.deps.persist?.();
        }).then(() => this.deps.publish()).catch((error) => {
          this.deps.ctx.logger.warn("FlowSpace 人工填写租约清理失败：%s", error);
        });
      }, 60_000);
      timer.unref?.();
      this.deps.state.humanHolds.set(key, { until, timer });
      const proposal = step.human.proposal;
      if (proposal?.submitAt !== undefined) {
        this.clearProposalTimer(key);
        delete proposal.submitAt;
      }
      await this.deps.persist?.();
    });
    this.deps.publish();
  }

  async interceptHumanProposal(runId: string, stepId: string): Promise<void> {
    await this.transact(async () => {
      const run = this.deps.state.runs.find((candidate) => candidate.id === runId);
      const step = run?.steps.find((candidate) => candidate.id === stepId);
      if (!run || !step || step.state !== "awaiting" || !step.human?.proposal) {
        throw new Error("该步骤没有待拦截的代答提案");
      }
      const key = this.key(runId, stepId);
      this.clearProposalTimer(key);
      delete step.human.proposal;
      step.human.interceptedByUser = true;
      const approval = this.humanApprovals.get(key);
      if (approval) {
        this.userHandledHuman.add(key);
        approval.abort();
      }
    });
    await this.deps.persist?.();
    this.deps.publish();
  }

  private registerTools(): void {
    const { ctx } = this.deps;
    this.disposers.push(ctx.tools.register({
      name: "canvas_inspect",
      description: "Inspect the scope-filtered FlowSpace nodes, runs, queues, outputs and telemetry.",
      parameters: zodToolSchema(inspectArgs),
      output: jsonToolOutput,
      execute: async (args, exec) => this.inspect(inspectArgs.parse(args), exec.agent?.id ?? "", exec),
    }, { when: ({ agent }) => Boolean(this.anyOperator(agent.id)) }));
    this.disposers.push(ctx.tools.register({
      name: "canvas_pending_list",
      description: "List scope-filtered human gates, release tokens and debug or budget pauses.",
      parameters: zodToolSchema(pendingArgs),
      output: jsonToolOutput,
      execute: async (args, exec) => this.pendingList(pendingArgs.parse(args), exec.agent?.id ?? "", exec),
    }, { when: ({ agent }) => Boolean(this.anyOperator(agent.id)) }));
    this.disposers.push(ctx.tools.register({
      name: "canvas_trigger_skip", description: "Discard the pending inbox of a visible trigger. Inspect with canvas_inspect view=triggers; process one event with canvas_start triggerAction=drain.",
      parameters: zodToolSchema(z.strictObject({ nodeId: z.string() })), output: jsonToolOutput,
      execute: async (args, exec) => {
        await this.skipTriggerInbox(z.object({ nodeId: z.string() }).parse(args).nodeId, exec.agent?.id ?? "", exec);
        return { skipped: true };
      },
    }, { when: ({ agent }) => Boolean(this.anyOperator(agent.id)) }));
    this.disposers.push(ctx.tools.register({
      name: "canvas_start",
      description: "Start a scope-limited FlowSpace graph or launchpad trigger as an Operator.",
      parameters: zodToolSchema(startArgs),
      output: jsonToolOutput,
      execute: async (args, exec) => this.start(startArgs.parse(args), exec.agent?.id ?? "", exec),
    }, { when: ({ agent }) => Boolean(this.anyOperator(agent.id)) }));
    this.disposers.push(ctx.tools.register({
      name: "canvas_control",
      description: "Pause, resume, cancel, rerun failed steps or extend a loop in a visible run.",
      parameters: zodToolSchema(controlArgs),
      output: jsonToolOutput,
      execute: async (args, exec) => this.control(controlArgs.parse(args), exec.agent?.id ?? "", exec),
    }, { when: ({ agent }) => Boolean(this.anyOperator(agent.id)) }));
    this.disposers.push(ctx.tools.register({
      name: "canvas_watch_run",
      description: "Wait for terminal or new pending events from visible FlowSpace runs.",
      parameters: zodToolSchema(watchArgs),
      output: jsonToolOutput,
      execute: async (args, exec) => this.watch(watchArgs.parse(args), exec.agent?.id ?? "", exec),
    }, { when: ({ agent }) => Boolean(this.anyOperator(agent.id)) }));
    this.disposers.push(ctx.tools.register({
      name: "canvas_watch_cancel",
      description: "Cancel one or all FlowSpace run watches owned by the current agent.",
      parameters: zodToolSchema(watchCancelArgs),
      output: jsonToolOutput,
      execute: async (args, exec) => this.watchCancel(watchCancelArgs.parse(args), exec.agent?.id ?? "", exec),
    }, { when: ({ agent }) => Boolean(this.anyOperator(agent.id)) }));
    this.disposers.push(ctx.tools.register({
      name: "canvas_answer",
      description: "Answer a visible FlowSpace human step, with a reviewable proposal when policy allows.",
      parameters: zodToolSchema(answerArgs),
      output: jsonToolOutput,
      execute: async (args, exec) => this.answer(answerArgs.parse(args), exec.agent?.id ?? "", exec),
    }, { when: ({ agent }) => Boolean(this.anyOperator(agent.id)) }));
    this.disposers.push(ctx.tools.register({
      name: "canvas_release",
      description: "Release a visible FlowSpace continuation gate or boundary token.",
      parameters: zodToolSchema(releaseArgs),
      output: jsonToolOutput,
      execute: async (args, exec) => this.release(releaseArgs.parse(args), exec.agent?.id ?? "", exec),
    }, { when: ({ agent }) => Boolean(this.anyOperator(agent.id)) }));
    this.disposers.push(ctx.tools.register({
      name: "canvas_board_action",
      description: "Read or edit a visible FlowSpace board with explicit version checks.",
      parameters: zodToolSchema(boardActionArgs),
      output: jsonToolOutput,
      execute: async (args, exec) => this.boardAction(boardActionArgs.parse(args), exec.agent?.id ?? "", exec),
    }, { when: ({ agent }) => Boolean(this.anyOperator(agent.id)) }));
  }

  async skipTriggerInbox(nodeId: string, sessionId: string, exec?: ToolRunContext): Promise<void> {
    try {
      const access = this.requireAccess(sessionId, "control", "canvas_trigger_skip");
      if (!access.visible.has(nodeId)) throw new Error("触发器超出操作员作用域");
      if ((access.actor.trustTier ?? "collaborate") === "collaborate") {
        if (!exec) throw new Error("处理收件箱需要用户批准");
        await requestToolApproval(this.deps.ctx, exec, "canvas_trigger_skip", "允许跳过此触发器当前收件箱中的事件？", "收件箱处理未获批准");
      }
      const fresh = this.requireAccess(sessionId, "control", "canvas_trigger_skip");
      if (!fresh.visible.has(nodeId)) throw new Error("触发器已超出作用域");
      if ((fresh.actor.trustTier ?? "collaborate") === "collaborate" && access.actor.trustTier === "autonomous")
        throw new Error("处理策略已收紧，需要重新获得用户批准");
      await this.deps.triggers.skip(nodeId);
      await this.audit(sessionId, "canvas_trigger_skip", [nodeId], "跳过触发器收件箱", true);
    } catch (error) {
      await this.audit(sessionId, "canvas_trigger_skip", [nodeId], "处理触发器收件箱失败", false, error);
      throw error;
    }
  }

  private async watch(args: z.infer<typeof watchArgs>, sessionId: string, exec?: ToolRunContext): Promise<unknown> {
    try {
      const access = this.requireAccess(sessionId, "watch", "canvas_watch_run");
      if (!this.deps.watches) throw new Error("监听服务尚未初始化");
      const result = await this.deps.watches.register(args, access.actor, access.policy, access.visible, exec);
      await this.audit(sessionId, "canvas_watch_run", args.runIds, "注册画布监听", true);
      return result;
    } catch (error) {
      await this.audit(sessionId, "canvas_watch_run", args.runIds, "注册画布监听被拒绝", false, error);
      throw error;
    }
  }

  private async watchCancel(args: z.infer<typeof watchCancelArgs>, sessionId: string, exec?: ToolRunContext): Promise<unknown> {
    try {
      const access = this.requireAccess(sessionId, "watch", "canvas_watch_cancel");
      if (!this.deps.watches) throw new Error("监听服务尚未初始化");
      const result = await this.deps.watches.cancel(args, access.actor, access.policy, access.visible, exec);
      await this.audit(sessionId, "canvas_watch_cancel", args.watchId ? [args.watchId] : [], "取消画布监听", true);
      return result;
    } catch (error) {
      await this.audit(sessionId, "canvas_watch_cancel", args.watchId ? [args.watchId] : [], "取消画布监听被拒绝", false, error);
      throw error;
    }
  }

  async inspect(args: z.infer<typeof inspectArgs>, sessionId: string, _exec?: ToolRunContext): Promise<unknown> {
    const targets = args.ids ?? [];
    try {
      const access = this.requireAccess(sessionId, "inspect", "canvas_inspect");
      const view = args.view ?? "summary";
      const limit = args.limit ?? 50;
      const visible = access.visible;
      let exposedUntrusted = false;
      const inspectText = (text: string | undefined, untrusted: boolean, max: number, source: string) => {
        const result = truncate(text, max);
        if (result === undefined || !untrusted) return result;
        exposedUntrusted = true;
        return wrapUntrustedData(result, source);
      };
      const untrustedStep = (step: FlowspaceRun["steps"][number]) =>
        isUntrusted(step) || isUntrusted(step.sources) ||
        Boolean(step.sessionId && this.deps.isSessionTainted?.(step.sessionId));
      const selected = targets.length ? new Set(targets.filter((id) => visible.has(id))) : undefined;
      const nodes = this.deps.state.doc.nodes.filter((node) => visible.has(node.id) && (!selected || selected.has(node.id)));
      const runs = this.deps.state.runs
        .filter((run) => run.roots.some((id) => visible.has(id)) && (!args.runId || run.id === args.runId))
        .slice(-limit);
      const visibleRun = (run: FlowspaceRun) => {
        const graphNodes = run.graph.nodes.filter((node) => visible.has(node.id));
        const graphIds = new Set(graphNodes.map((node) => node.id));
        const graphEdges = run.graph.edges.filter((edge) => graphIds.has(edge.source) && graphIds.has(edge.target));
        const steps = run.steps.filter((step) => visible.has(step.nodeId)).map((step) => ({
          id: step.id,
          nodeId: step.nodeId,
          state: step.state,
          iteration: step.iteration,
          createdAt: step.createdAt,
          endedAt: step.endedAt,
          route: step.route,
          controlStats: step.controlStats,
          watching: step.watching,
          telemetry: step.telemetry,
          sources: args.includeOutputs ? step.sources.filter((source) => !source.sourceNodeId || visible.has(source.sourceNodeId)).map((source) => ({ id: source.id, title: source.title, text: inspectText(source.text, untrustedStep(step) || isUntrusted(source), 1200, `canvas-inspect:${source.id}`) })) : [],
          output: args.includeOutputs ? inspectText(step.output, untrustedStep(step), 2000, `canvas-inspect:${step.id}`) : undefined,
          error: inspectText(step.error, untrustedStep(step), 1000, `canvas-inspect:${step.id}`),
          ...(step.human ? { human: { question: step.human.question, options: step.human.options, fields: step.human.fields, deadline: step.human.deadline } } : {}),
        }));
        const tokens = run.tokens.filter((token) => {
          const edge = run.graph.edges.find((candidate) => candidate.id === token.edgeId);
          return edge && visible.has(edge.source) && visible.has(edge.target);
        }).map((token) => ({ id: token.id, edgeId: token.edgeId, stepId: token.stepId, ready: token.ready, consumed: token.consumed, dismissed: token.dismissed, needsRelease: token.needsRelease, boundary: token.boundary, planGate: token.planGate, loopCapReached: token.loopCapReached }));
        return {
          id: run.id,
          title: run.title,
          origin: run.origin,
          state: run.state,
          stateSeq: run.stateSeq,
          spawnedBy: run.spawnedBy,
          watchOnly: run.watchOnly,
          createdAt: run.createdAt,
          roots: run.roots.filter((id) => visible.has(id)),
          participants: run.participants.filter((id) => visible.has(id)),
          scope: run.scope?.filter((id) => visible.has(id)) ?? null,
          steps,
          tokens,
          ...(view === "run_detail" ? { graph: { nodes: graphNodes.map((node) => ({ id: node.id, title: node.title, kind: node.kind, flowType: node.flowType })), edges: graphEdges } } : {}),
        };
      };
      const nodeDetail = (node: FlowNode) => {
        const steps = this.deps.state.runs.flatMap((run) => run.steps.filter((step) => step.nodeId === node.id));
        const latest = steps.at(-1);
        const live = this.deps.state.live.get(node.id);
        const untrusted = Boolean(latest && untrustedStep(latest)) || isUntrusted(node) || Boolean(node.sessionId && this.deps.isSessionTainted?.(node.sessionId));
        return {
          id: node.id,
          title: node.title,
          kind: node.kind,
          flowType: node.flowType,
          parentId: node.parentId,
          state: latest?.state ?? (live?.running ? "running" : "idle"),
          output: args.includeOutputs ? inspectText(latest?.output ?? live?.output, untrusted, 2000, `canvas-inspect:${node.id}`) : undefined,
          error: inspectText(latest?.error, untrusted, 1000, `canvas-inspect:${node.id}`),
          telemetry: latest?.telemetry,
        };
      };
      const self = { nodeId: access.actor.id, trustTier: access.actor.trustTier ?? "collaborate", scope: access.policy.scope, limits: access.policy.limits, remainingStarts: Math.max(0, access.policy.limits.maxStartsPerTurn - (this.cached(this.startsByTurn, this.turnKey(sessionId, this.currentTurn(sessionId))) ?? 0)) };
      const untrustedWatch = (watch: CanvasWatchRecord) => {
        const watchedRuns = this.deps.state.runs.filter((candidate) => watch.targetRunIds.includes(candidate.id));
        if (watchedRuns.some((target) =>
          target.steps.some((entry) => untrustedStep(entry)) ||
          target.graph.nodes.some((node) => Boolean(node.sessionId && this.deps.isSessionTainted?.(node.sessionId))) ||
          target.tokens.some((token) => isUntrusted(token.source)),
        )) return true;
        if (!watch.triggerPayload) return false;
        try {
          const parsed = JSON.parse(watch.triggerPayload) as { snapshot?: unknown };
          const snapshots = Array.isArray(parsed.snapshot) ? parsed.snapshot : [parsed.snapshot ?? parsed];
          return snapshots.some((target) => isUntrusted(target) ||
            (typeof target === "object" && target !== null && "steps" in target && isUntrusted((target as { steps?: unknown }).steps)));
        } catch { return false; }
      };
      let result: unknown;
      if (view === "summary") {
        const activeNodes = nodes.filter((node) => {
          const latest = this.deps.state.runs.flatMap((run) => run.steps.filter((step) => step.nodeId === node.id)).at(-1);
          const state = latest?.state ?? (this.deps.state.live.get(node.id)?.running ? "running" : "idle");
          return ["running", "queued", "awaiting"].includes(state);
        }).length;
        const waitingTokens = runs.flatMap((run) => run.tokens.filter((token) => {
          const edge = run.graph.edges.find((candidate) => candidate.id === token.edgeId);
          return edge && visible.has(edge.target) && !token.consumed && !token.dismissed;
        })).length;
        result = { view, self, runs: runs.length, activeNodes, waitingTokens, nodes: nodes.length };
      } else if (view === "nodes") {
        result = { view, self, nodeDetails: nodes.map(nodeDetail) };
      } else if (view === "groups") {
        result = { view, self, groups: nodes.filter((node) => node.kind === "group").map(nodeDetail) };
      } else if (view === "runs" || view === "run_detail") {
        result = { view, self, runs: runs.map(visibleRun) };
      } else if (view === "boards") {
        result = { view, self, boards: nodes.filter((node) => node.kind === "board").map(nodeDetail) };
      } else if (view === "variables") {
        result = { view, self, variables: nodes.filter((node) => isVariableNode(node)).map((node) => ({ id: node.id, title: node.title })) };
      } else if (view === "triggers") {
        result = {
          view,
          self,
          triggers: this.deps.triggers.list().filter(status => visible.has(status.id) && (!selected || selected.has(status.id)))
            .map(status => ({ ...status, inbox: this.deps.triggers.inbox(status.id).map(item => ({
              eventId: item.eventId, runId: item.runId, at: item.at,
              summary: inspectText(item.summary, isUntrusted(item.source), 512, "trigger:" + status.id),
            })) })),
        };
      } else {
        result = {
          view,
          self,
          watches: this.deps.state.watches
            .filter((watch) => watch.targetRunIds.every((id) => {
              const run = this.deps.state.runs.find((candidate) => candidate.id === id);
              return run && run.roots.some((root) => visible.has(root));
            }) && (!args.runId || watch.watcherRunId === args.runId))
            .slice(-limit)
            .map((watch) => watch.triggerPayload && untrustedWatch(watch)
              ? { ...watch, triggerPayload: inspectText(watch.triggerPayload, true, 12000, `canvas-watch:${watch.id}`) }
              : watch),
        };
      }
      if (exposedUntrusted && view !== "summary") {
        await this.deps.markSessionTainted?.(sessionId, "canvas-inspect");
      }
      await this.audit(sessionId, "canvas_inspect", targets, `查看画布 ${view}`, true);
      return result;
    } catch (error) {
      await this.audit(sessionId, "canvas_inspect", targets, "查看画布被拒绝", false, error);
      throw error;
    }
  }

  async pendingList(args: z.infer<typeof pendingArgs>, sessionId: string, _exec?: ToolRunContext): Promise<unknown> {
    try {
      const access = this.requireAccess(sessionId, "inspect", "canvas_pending_list");
      const kind = args.kind ?? "all";
      const visible = access.visible;
      const items: unknown[] = [];
      for (const run of this.deps.state.runs) {
        if (args.runId && run.id !== args.runId) continue;
        if (!run.roots.some((id) => visible.has(id))) continue;
        for (const step of run.steps) {
          if (!visible.has(step.nodeId)) continue;
          const node = run.graph.nodes.find((candidate) => candidate.id === step.nodeId);
          if (step.state === "awaiting" && step.human && node &&
              (nodeCapabilities(node).needsHuman || step.human.humanOnly || step.checkLimitReached)) {
            if (kind !== "all" && kind !== "human") continue;
            const heldByUser = this.deps.state.humanHolds.has(this.key(run.id, step.id));
            const effectivePolicy = step.human.humanOnly || step.checkLimitReached ? "human-only" : resolveHumanStepPolicy(
              access.actor,
              this.deps.state.doc.settings.agentControl,
              this.targetHumanPolicy(node),
            );
            const delegatable = effectivePolicy !== "human-only" && !run.budgetPause &&
              !step.human.operation && !step.debug && !heldByUser && !step.human.interceptedByUser;
            items.push({ type: "human", runId: run.id, stepId: step.id, nodeId: step.nodeId, flowType: node.flowType, question: step.human.question, options: step.human.options, fields: step.human.fields, deadline: step.human.deadline, effectivePolicy, delegatable, heldByUser, proposal: step.human.proposal });
          }
          if (step.state === "awaiting" && step.human?.operation && (kind === "all" || kind === "security")) {
            items.push({ type: "operation", runId: run.id, stepId: step.id, nodeId: step.nodeId, question: step.human.question, options: step.human.options, effectivePolicy: "human-only", delegatable: false });
          }
          if (step.debug && (kind === "all" || kind === "security")) items.push({ type: "debug", runId: run.id, stepId: step.id, nodeId: step.nodeId, reason: step.debug.reason, effectivePolicy: "human-only", delegatable: false });
          if (step.state === "awaiting" && step.watching && (kind === "all" || kind === "security")) {
            items.push({ type: "watch", runId: run.id, stepId: step.id, nodeId: step.nodeId, targetRunIds: step.watching.targetRunIds, resumeRequired: step.watching.resumeRequired, summary: step.watching.summary });
          }
        }
        if (run.budgetPause?.nodeId && visible.has(run.budgetPause.nodeId) && (kind === "all" || kind === "security")) items.push({ type: "budgetPause", runId: run.id, nodeId: run.budgetPause.nodeId, dimension: run.budgetPause.dimension, value: run.budgetPause.value, limit: run.budgetPause.limit, effectivePolicy: "human-only", delegatable: false });
        for (const token of run.tokens) {
          const edge = run.graph.edges.find((candidate) => candidate.id === token.edgeId);
          if (!edge || !visible.has(edge.target) || token.consumed || token.dismissed) continue;
          const release = token.needsRelease || token.boundary || token.loopCapReached || token.planGate;
          if (!release || (kind !== "all" && kind !== "release" && kind !== "security")) continue;
          if (kind === "release" && token.planGate) continue;
          if (kind === "security" && !token.planGate) continue;
          const targetNode = run.graph.nodes.find((candidate) => candidate.id === edge.target);
          const isGateEdge = edge.kind === "continuation" && edge.trigger === "confirm" && !token.loopCapReached;
          const effectivePolicy = token.planGate
            ? "human-only" as const
            : resolveReleaseTokenPolicy(
              access.actor,
              this.deps.state.doc.settings.agentControl,
              isGateEdge ? edge.agentReleasePolicy : undefined,
              isGateEdge,
            );
          items.push({ type: token.planGate ? "security" : "release", runId: run.id, tokenId: token.id, edgeId: edge.id, nodeId: edge.target, needsRelease: token.needsRelease, loopCapReached: token.loopCapReached, planGate: token.planGate, effectivePolicy, delegatable: effectivePolicy !== "human-only" && !token.planGate, targetTitle: targetNode?.title });
        }
      }
      const result = { items };
      await this.audit(sessionId, "canvas_pending_list", args.runId ? [args.runId] : [], "查看待处理项", true);
      return result;
    } catch (error) {
      await this.audit(sessionId, "canvas_pending_list", args.runId ? [args.runId] : [], "查看待处理项被拒绝", false, error);
      throw error;
    }
  }

  private visibleRun(access: OperatorAccess, run: FlowspaceRun): boolean {
    return [...new Set([
      ...run.roots,
      ...run.participants,
      ...run.steps.map((step) => step.nodeId),
    ])].every((id) => access.visible.has(id));
  }

  private loopReleasePrecheck(access: OperatorAccess, run: FlowspaceRun, edge: FlowEdge): { key: string; used: number } {
    const order = graphOrder(run.graph.nodes, run.graph.edges, run.roots);
    const component = order.component.get(edge.target);
    if (run.graph.nodes.some((node) =>
      order.component.get(node.id) === component && !access.visible.has(node.id))) {
      throw new Error("目标循环超出操作员作用域");
    }
    const key = `${access.actor.id}:${run.id}`;
    const used = this.cached(this.loopExtensionsByRun, key) ?? 0;
    if (used + 1 > access.policy.limits.maxLoopExtensions) {
      throw new Error(`已达到循环扩展配额（${access.policy.limits.maxLoopExtensions}）`);
    }
    return { key, used };
  }

  private humanAnswerPrecheck(
    access: OperatorAccess,
    args: z.infer<typeof answerArgs>,
  ): { run: FlowspaceRun; step: FlowspaceRun["steps"][number]; node: FlowNode; policy: "allow" | "confirm" | "human-only" } {
    const run = this.deps.state.runs.find((candidate) => candidate.id === args.runId);
    if (!run) throw new Error("运行不存在");
    if (run.budgetPause) throw new Error("B 类预算暂停不能通过 canvas_answer 绕过");
    if (!this.visibleRun(access, run)) throw new Error("目标运行超出操作员作用域");
    const step = run.steps.find((candidate) => candidate.id === args.stepId);
    const node = step && run.graph.nodes.find((candidate) => candidate.id === step.nodeId);
    if (!step || !node || step.state !== "awaiting" || !step.human) throw new Error("该步骤没有等待回答的问题");
    if (step.human.humanOnly || step.checkLimitReached) throw new Error("该收尾检查或人工步骤要求用户亲自回答");
    if (step.human.operation || step.debug) throw new Error("B 类安全审批不能通过 canvas_answer 绕过");
    if (!nodeCapabilities(node).needsHuman) throw new Error("只有人工节点可以使用 canvas_answer");
    if (step.human.interceptedByUser) throw new Error("用户已拦截该代答提案");
    if (this.deps.state.humanHolds.has(this.key(run.id, step.id))) throw new Error("用户正在填写");
    if (!step.human.options.includes(args.option)) throw new Error("无效的人工选项");
    if (args.option === "out" && step.human.fields) checkAnswers(step.human.fields, (args.values ?? {}) as JsonObject);
    const policy = resolveHumanStepPolicy(
      access.actor,
      this.deps.state.doc.settings.agentControl,
      this.targetHumanPolicy(node),
    );
    return { run, step, node, policy };
  }

  async answer(args: z.infer<typeof answerArgs>, sessionId: string, exec?: ToolRunContext): Promise<unknown> {
    const targets = [args.runId, args.stepId];
    try {
      const access = this.requireAccess(sessionId, "answer", "canvas_answer");
      const initial = this.humanAnswerPrecheck(access, args);
      if (initial.policy === "human-only") throw new Error("该人工步骤要求用户亲自回答");
      const key = this.key(args.runId, args.stepId);
      if (initial.policy === "confirm") {
        if (!exec) throw new Error("该人工回答需要用户批准");
        const controller = new AbortController();
        const abortFromExec = () => controller.abort();
        exec.signal.addEventListener("abort", abortFromExec, { once: true });
        this.humanApprovals.set(key, controller);
        try {
          await requestToolApproval(
            this.deps.ctx,
            exec,
            "canvas_answer",
            `允许 Agent 代答「${initial.node.title}」并选择“${args.option}”？理由：${args.rationale}`,
            "人工回答未获批准",
            controller.signal,
          );
        } catch (error) {
          if (this.userHandledHuman.delete(key)) {
            await this.audit(sessionId, "canvas_answer", targets, "用户已处理人工回答", true, undefined, false);
            return { ok: true, runId: args.runId, stepId: args.stepId, handledByUser: true, message: "用户已处理" };
          }
          throw error;
        } finally {
          exec.signal.removeEventListener("abort", abortFromExec);
          this.humanApprovals.delete(key);
        }
        if (this.userHandledHuman.delete(key)) {
          await this.audit(sessionId, "canvas_answer", targets, "用户已处理人工回答", true, undefined, false);
          return { ok: true, runId: args.runId, stepId: args.stepId, handledByUser: true, message: "用户已处理" };
        }
        const result = await this.transact(async () => {
          exec.signal.throwIfAborted();
          const freshAccess = this.requireAccess(sessionId, "answer", "canvas_answer");
          const fresh = this.humanAnswerPrecheck(freshAccess, args);
          if (fresh.policy === "human-only") throw new Error("人工策略已收紧，需要用户亲自回答");
          if (this.userHandledHuman.delete(key)) return { ok: true, runId: args.runId, stepId: args.stepId, handledByUser: true, message: "用户已处理" };
          const scheduler = this.deps.scheduler as unknown as {
            answerHumanInTransaction?: (runId: string, stepId: string, option: string, values?: JsonObject, caller?: "human" | "agent") => Promise<void>;
          };
          if (this.deps.isSessionTainted?.(sessionId)) fresh.step.taint = "untrusted";
          if (scheduler.answerHumanInTransaction) await scheduler.answerHumanInTransaction(args.runId, args.stepId, args.option, args.values as JsonObject | undefined, "agent");
          else await this.deps.scheduler.answerHuman(args.runId, args.stepId, args.option, args.values as JsonObject | undefined, "agent");
          return { ok: true, state: "submitted" as const, runId: args.runId, stepId: args.stepId, route: args.option };
        });
        await this.audit(sessionId, "canvas_answer", targets, `确认后提交人工回答：${args.option}`, true, undefined, true);
        return result;
      }

      const delaySec = this.deps.state.doc.settings.agentControl?.proposalDelaySec ?? 10;
      if (delaySec <= 0) {
        const result = await this.transact(async () => {
          const freshAccess = this.requireAccess(sessionId, "answer", "canvas_answer");
          const fresh = this.humanAnswerPrecheck(freshAccess, args);
          if (fresh.policy !== "allow") throw new Error("人工策略已变化，需要用户处理");
          const scheduler = this.deps.scheduler as unknown as {
            answerHumanInTransaction?: (runId: string, stepId: string, option: string, values?: JsonObject, caller?: "human" | "agent") => Promise<void>;
          };
          if (this.deps.isSessionTainted?.(sessionId)) fresh.step.taint = "untrusted";
          if (scheduler.answerHumanInTransaction) await scheduler.answerHumanInTransaction(args.runId, args.stepId, args.option, args.values as JsonObject | undefined, "agent");
          else await this.deps.scheduler.answerHuman(args.runId, args.stepId, args.option, args.values as JsonObject | undefined, "agent");
          return { ok: true, state: "submitted" as const, runId: args.runId, stepId: args.stepId, route: args.option };
        });
        await this.audit(sessionId, "canvas_answer", targets, `立即提交人工回答：${args.option}`, true);
        return result;
      }

      const submitAt = Date.now() + delaySec * 1000;
      await this.transact(async () => {
        const freshAccess = this.requireAccess(sessionId, "answer", "canvas_answer");
        const fresh = this.humanAnswerPrecheck(freshAccess, args);
        if (fresh.policy !== "allow") throw new Error("人工策略已变化，需要用户处理");
        fresh.step.human!.proposal = {
          actorNodeId: freshAccess.actor.id,
          actorSessionId: freshAccess.actor.sessionId ?? sessionId,
          option: args.option,
          ...(args.values ? { values: args.values as JsonObject } : {}),
          rationale: args.rationale,
          proposedAt: Date.now(),
          submitAt,
        };
      });
      this.scheduleProposal(args.runId, args.stepId, submitAt);
      await this.audit(sessionId, "canvas_answer", targets, `提出人工代答：${args.option}`, true);
      return { ok: true, state: "proposed" as const, runId: args.runId, stepId: args.stepId, submitAt };
    } catch (error) {
      await this.audit(sessionId, "canvas_answer", targets, "人工回答被拒绝或失败", false, error);
      throw error;
    }
  }

  async release(args: z.infer<typeof releaseArgs>, sessionId: string, exec?: ToolRunContext): Promise<unknown> {
    const targets = [args.runId, args.tokenId];
    try {
      const access = this.requireAccess(sessionId, "release", "canvas_release");
      const run = this.deps.state.runs.find((candidate) => candidate.id === args.runId);
      if (!run) throw new Error("运行不存在");
      if (!this.visibleRun(access, run)) throw new Error("目标运行超出操作员作用域");
      const token = run.tokens.find((candidate) => candidate.id === args.tokenId);
      const edge = token && run.graph.edges.find((candidate) => candidate.id === token.edgeId);
      if (!token || !edge || token.consumed || token.dismissed ||
          !(token.needsRelease || token.loopCapReached || token.planGate)) throw new Error("令牌当前不在待放行状态");
      if (!access.visible.has(edge.source) || !access.visible.has(edge.target)) throw new Error("令牌端点超出操作员作用域");
      if (token.planGate) throw new Error("Plan 门控必须由用户处理");
      if (args.accept && token.loopCapReached) this.loopReleasePrecheck(access, run, edge);
      const isGateEdge = edge.kind === "continuation" && edge.trigger === "confirm" && !token.loopCapReached;
      const policy = resolveReleaseTokenPolicy(
        access.actor,
        this.deps.state.doc.settings.agentControl,
        isGateEdge ? edge.agentReleasePolicy : undefined,
        isGateEdge,
      );
      if (policy === "human-only") throw new Error("该放行门控要求用户亲自处理");
      const key = this.key(args.runId, args.tokenId);
      if (policy === "confirm") {
        if (!exec) throw new Error("该流程放行需要用户批准");
        const controller = new AbortController();
        const abortFromExec = () => controller.abort();
        exec.signal.addEventListener("abort", abortFromExec, { once: true });
        this.releaseApprovals.set(key, controller);
        try {
          await requestToolApproval(
            this.deps.ctx,
            exec,
            "canvas_release",
            `允许 Agent ${args.accept ? "放行" : "撤下"}「${edge.source} → ${edge.target}」？理由：${args.rationale}`,
            "流程放行未获批准",
            controller.signal,
          );
        } catch (error) {
          if (this.userHandledRelease.delete(key)) {
            const current = this.deps.state.runs.find((candidate) => candidate.id === args.runId)?.tokens.find((candidate) => candidate.id === args.tokenId);
            await this.audit(sessionId, "canvas_release", targets, "用户已处理流程放行", true, undefined, false);
            return { ok: true, runId: args.runId, tokenId: args.tokenId, accepted: current ? !current.dismissed : args.accept, handledByUser: true, message: "用户已处理" };
          }
          throw error;
        } finally {
          exec.signal.removeEventListener("abort", abortFromExec);
          this.releaseApprovals.delete(key);
        }
        if (this.userHandledRelease.delete(key)) {
          const handled = this.deps.state.runs.find((candidate) => candidate.id === args.runId)?.tokens.find((candidate) => candidate.id === args.tokenId);
          await this.audit(sessionId, "canvas_release", targets, "用户已处理流程放行", true, undefined, false);
          return { ok: true, runId: args.runId, tokenId: args.tokenId, accepted: handled ? !handled.dismissed : args.accept, handledByUser: true, message: "用户已处理" };
        }
        const current = this.deps.state.runs.find((candidate) => candidate.id === args.runId)?.tokens.find((candidate) => candidate.id === args.tokenId);
        if (!current || current.consumed || current.dismissed) {
          await this.audit(sessionId, "canvas_release", targets, "用户已处理流程放行", true, undefined, false);
          return { ok: true, runId: args.runId, tokenId: args.tokenId, accepted: current ? !current.dismissed : args.accept, handledByUser: true, message: "用户已处理" };
        }
      }
      const result = await this.transact(async () => {
        exec?.signal.throwIfAborted();
        const freshAccess = this.requireAccess(sessionId, "release", "canvas_release");
        const freshRun = this.deps.state.runs.find((candidate) => candidate.id === args.runId);
        const fresh = freshRun?.tokens.find((candidate) => candidate.id === args.tokenId);
        const freshEdge = fresh && freshRun?.graph.edges.find((candidate) => candidate.id === fresh.edgeId);
        if (fresh?.planGate) throw new Error("Plan 门控必须由用户处理");
        if (!fresh || fresh.consumed || fresh.dismissed || !(fresh.needsRelease || fresh.loopCapReached)) {
          return { ok: true, runId: args.runId, tokenId: args.tokenId, accepted: fresh ? !fresh.dismissed : args.accept, handledByUser: true, message: "用户已处理" };
        }
        if (!freshRun || !this.visibleRun(freshAccess, freshRun) || !freshEdge ||
            !freshAccess.visible.has(freshEdge.source) || !freshAccess.visible.has(freshEdge.target)) {
          throw new Error("令牌或端点已超出操作员作用域");
        }
        const freshIsGateEdge = freshEdge.kind === "continuation" && freshEdge.trigger === "confirm" && !fresh.loopCapReached;
        const freshPolicy = resolveReleaseTokenPolicy(
          freshAccess.actor,
          this.deps.state.doc.settings.agentControl,
          freshIsGateEdge ? freshEdge.agentReleasePolicy : undefined,
          freshIsGateEdge,
        );
        if (freshPolicy === "human-only" || (policy === "allow" && freshPolicy !== "allow")) {
          throw new Error("放行策略已收紧，需要用户处理");
        }
        const loopRelease = args.accept && fresh.loopCapReached
          ? this.loopReleasePrecheck(freshAccess, freshRun, freshEdge)
          : undefined;
        const scheduler = this.deps.scheduler as unknown as {
          releaseInTransaction?: (runId: string, tokenId: string, accept: boolean) => Promise<void>;
        };
        if (scheduler.releaseInTransaction) await scheduler.releaseInTransaction(args.runId, args.tokenId, args.accept);
        else await this.deps.scheduler.release(args.runId, args.tokenId, args.accept);
        if (loopRelease) this.touch(this.loopExtensionsByRun, loopRelease.key, loopRelease.used + 1);
        const after = this.deps.state.runs.find((candidate) => candidate.id === args.runId)?.tokens.find((candidate) => candidate.id === args.tokenId);
        return { ok: true, runId: args.runId, tokenId: args.tokenId, accepted: after ? !after.dismissed : args.accept };
      });
      await this.audit(sessionId, "canvas_release", targets, `${args.accept ? "放行" : "撤下"}流程令牌`, true, undefined, policy === "confirm");
      return result;
    } catch (error) {
      await this.audit(sessionId, "canvas_release", targets, "流程放行被拒绝或失败", false, error);
      throw error;
    }
  }

  async boardAction(args: z.infer<typeof boardActionArgs>, sessionId: string, exec?: ToolRunContext): Promise<unknown> {
    const targets = [args.nodeId, ...(args.itemId ? [args.itemId] : [])];
    try {
      const access = this.requireAccess(sessionId, "board", "canvas_board_action");
      const node = this.deps.state.doc.nodes.find((candidate) => candidate.id === args.nodeId);
      if (!node || node.kind !== "board" || !access.visible.has(node.id)) throw new Error("目标看板不可见或不存在");
      const refs = this.deps.state.doc.edges.filter((edge): edge is ReferenceEdge => edge.kind === "reference" && edge.source === node.id && edge.target === access.actor.id);
      const store = this.deps.containers;
      if (!store) throw new Error("看板存储服务尚未初始化");
      if (args.action === "read") {
        const result = store.readBoard(node, refs);
        const rawEntries = Array.isArray(result.entries) ? result.entries : [];
        const untrustedBoard = isUntrusted(node) || rawEntries.some((item) => isUntrusted(item.entry) || (item.entry?.kind === "board" && isUntrusted(item.entry.card)));
        if (untrustedBoard) {
          await this.deps.markSessionTainted?.(sessionId, "canvas-board-read");
        }
        const entries = untrustedBoard ? rawEntries.map((item) => {
          if (item.entry?.kind !== "board" || !(isUntrusted(node) || isUntrusted(item.entry) || isUntrusted(item.entry.card))) return item;
          const card = item.entry.card;
          return {
            ...item,
            entry: {
              ...item.entry,
              card: {
                ...card,
                text: wrapUntrustedData(card.text, `board-card:${card.id}`),
                ...(card.description ? { description: wrapUntrustedData(card.description, `board-card:${card.id}`) } : {}),
                ...(card.comments ? { comments: card.comments.map((comment) => ({ ...comment, text: wrapUntrustedData(comment.text, `board-comment:${comment.id}`) })) } : {}),
              },
            },
          };
        }) : rawEntries;
        await this.audit(sessionId, "canvas_board_action", targets, "读取看板", true);
        return { nodeId: node.id, ...result, ...(Array.isArray(result.entries) ? { entries } : {}) };
      }
      if ((access.actor.trustTier ?? "collaborate") === "observe") throw new Error("observe 档只能读取看板");
      if (!args.expectedVersion) throw new Error("看板写入必须提供 expectedVersion");
      const explicit = refs.length > 0;
      const permissions = refs.map((edge) => containerPermission(node, edge));
      const permission = permissions.reduce<"read" | "advance" | "edit">((strictest, value) => {
        const rank = { read: 0, advance: 1, edit: 2 } as const;
        return rank[value] < rank[strictest] ? value : strictest;
      }, permissions[0] ?? "read");
      if (permission === "read") throw new Error("看板引用只有读取权限");
      const allowedIds = explicit
        ? new Set(refs.flatMap((edge) => [...boardIdsForReference(node, edge)]))
        : new Set(normalizeBoardColumns(node.columns).flatMap((column) => column.cards.map((card) => card.id)));
      const referenceIds = new Set(refs.map((edge) => edge.id));
      const referenceScopes = new Map(refs.map((edge) => [edge.id, [...boardIdsForReference(node, edge)].sort()]));
      if (permission === "advance" && ["add", "edit", "delete"].includes(args.action)) throw new Error("advance 权限仅允许移动、切换、勾选或评论");
      if (permission === "advance" && args.itemId && !allowedIds.has(args.itemId)) throw new Error("当前引用未授权此卡片");
      if (args.action === "add" && args.expectedVersion !== "absent") throw new Error("新增卡片的 expectedVersion 必须为 absent");
      if (args.action !== "add" && !args.itemId) throw new Error("此看板操作需要 itemId");
      const asking = refs.some((edge) => edge.ask === true);
      if (asking) {
        if (!exec) throw new Error("该看板写入需要用户批准");
        await requestToolApproval(this.deps.ctx, exec, "canvas_board_action", `允许 Agent 修改看板「${node.title}」？`, "看板改动未获批准");
      }
      const result = await this.transact(async () => {
        exec?.signal.throwIfAborted();
        const freshAccess = this.requireAccess(sessionId, "board", "canvas_board_action");
        const current = this.deps.state.doc.nodes.find((candidate) => candidate.id === args.nodeId);
        if (!current || current.kind !== "board" || !freshAccess.visible.has(current.id)) throw new Error("看板已移除或不可见");
        if ((freshAccess.actor.trustTier ?? "collaborate") === "observe") throw new Error("observe 档只能读取看板");
        const freshRefs = this.deps.state.doc.edges.filter((edge): edge is ReferenceEdge => edge.kind === "reference" && edge.source === current.id && edge.target === freshAccess.actor.id);
        const freshPermission = freshRefs.map((edge) => containerPermission(current, edge)).reduce<"read" | "advance" | "edit">((strictest, value) => {
          const rank = { read: 0, advance: 1, edit: 2 } as const;
          return rank[value] < rank[strictest] ? value : strictest;
        }, freshRefs[0] ? containerPermission(current, freshRefs[0]) : "read");
        const freshReferenceIds = new Set(freshRefs.map((edge) => edge.id));
        const sameReferenceIds = freshReferenceIds.size === referenceIds.size && [...referenceIds].every((id) => freshReferenceIds.has(id));
        const sameReferenceScopes = sameReferenceIds && [...freshRefs].every((edge) => {
          const previous = referenceScopes.get(edge.id);
          const currentIds = [...boardIdsForReference(current, edge)].sort();
          return previous !== undefined && previous.length === currentIds.length && previous.every((id, index) => id === currentIds[index]) &&
            edge.sourceItemKey === refs.find((candidate) => candidate.id === edge.id)?.sourceItemKey;
        });
        if (freshPermission !== permission || freshRefs.some((edge) => edge.ask === true) !== asking || !sameReferenceIds || !sameReferenceScopes) {
          throw new Error("看板授权已变化，请重新读取后再试");
        }
        const freshAllowedIds = freshRefs.length
          ? new Set(freshRefs.flatMap((edge) => [...boardIdsForReference(current, edge)]))
          : new Set(normalizeBoardColumns(current.columns).flatMap((column) => column.cards.map((card) => card.id)));
        const sameAllowedIds = freshAllowedIds.size === allowedIds.size && [...allowedIds].every((id) => freshAllowedIds.has(id));
        if (!sameAllowedIds) throw new Error("看板引用范围已变化，请重新读取后再试");
        if (freshPermission === "advance" && args.itemId && !freshAllowedIds.has(args.itemId)) throw new Error("当前引用未授权此卡片");
        return store.writeBoardAction(current, {
          action: args.action as Exclude<typeof args.action, "read">,
          itemId: args.itemId,
          expectedVersion: args.expectedVersion!,
          text: args.text,
          columnId: args.columnId,
          checklistId: args.checklistId,
        }, {
          by: freshAccess.actor.id,
          sessionId,
          edgeId: freshRefs[0]?.id,
          runId: this.deps.scheduler.activeSessionStep(sessionId)?.run.id,
          stepId: this.deps.scheduler.activeSessionStep(sessionId)?.step.id,
        }, JSON.stringify([sessionId, exec?.callId ?? "direct"]), exec?.signal ?? new AbortController().signal, permission === "edit" ? "edit" : "advance", freshAllowedIds, freshRefs[0]);
      });
      await this.audit(sessionId, "canvas_board_action", targets, `写入看板：${args.action}`, true, undefined, asking);
      return { id: result.id, nodeId: node.id, itemId: result.itemId ?? null, version: result.afterVersion };
    } catch (error) {
      await this.audit(sessionId, "canvas_board_action", targets, "看板操作被拒绝或失败", false, error);
      throw error;
    }
  }

  async start(args: z.infer<typeof startArgs>, sessionId: string, exec?: ToolRunContext): Promise<unknown> {
    const targets = [...(args.nodeIds ?? []), ...(args.triggerNodeId ? [args.triggerNodeId] : [])];
    let invocation: InvocationContext | undefined;
    try {
      const access = this.requireAccess(sessionId, "start", "canvas_start");
      const turn = this.currentTurn(sessionId, exec);
      invocation = this.resolveInvocationContext(sessionId, exec);
      const key = `${sessionId}:${invocation.scopeKey ?? this.turnKey(sessionId, turn, exec)}`;
      const idempotencyKey = args.idempotencyKey?.trim();
      const idempotencyScope = idempotencyKey ? `${sessionId}:${invocation.scopeKey ?? key}:${idempotencyKey}` : undefined;
      if (idempotencyScope) {
        const prior = this.cached(this.idempotentStarts, idempotencyScope);
        if (prior) {
          const deduplicated = { ...(prior as Record<string, unknown>), deduplicated: true };
          await this.audit(sessionId, "canvas_start", targets, "幂等启动请求已去重", true);
          return deduplicated;
        }
        const pending = this.pendingStarts.get(idempotencyScope);
        if (pending) {
          const pendingResult = await pending.promise;
          const deduplicated = { ...(pendingResult as Record<string, unknown>), deduplicated: true };
          await this.audit(sessionId, "canvas_start", targets, "并发幂等启动请求已去重", true);
          return deduplicated;
        }
      }
      const currentStep = typeof (this.deps.scheduler as unknown as { sessionStep?: unknown }).sessionStep === "function"
        ? this.deps.scheduler.sessionStep(sessionId)
        : undefined;
      const used = currentStep?.step.controlStats?.starts ?? this.cached(this.startsByTurn, key) ?? this.cached(this.turnStats, key)?.starts ?? 0;
      const max = access.policy.limits.maxStartsPerTurn;
      if (used >= max) throw new Error(`已达到本回合启动配额（${max}）`);
      const visible = access.visible;
      if (args.nodeIds?.some((id) => !visible.has(id)) || (args.triggerNodeId && !visible.has(args.triggerNodeId))) throw new Error("启动目标超出操作员作用域");
      if (args.dryRun) {
        const plan = this.deps.scheduler.plan({ kind: args.kind ?? "selection", nodeIds: args.nodeIds ?? [] });
        await this.audit(sessionId, "canvas_start", targets, "预览启动计划", true);
        return { roots: plan.roots.filter((id) => visible.has(id)), later: plan.later.filter((id) => visible.has(id)), confirmation: plan.confirmation.filter((id) => visible.has(id)), skipped: plan.skipped.filter((item) => visible.has(item.nodeId)), remainingStarts: Math.max(0, max - used) };
      }
      const kind = args.kind ?? (args.nodeIds?.length === 1 ? "single" : "selection");
      const requestedIds = new Set(args.nodeIds ?? []);
      const selectedNodes = this.deps.state.doc.nodes.filter((node) => visible.has(node.id) && (requestedIds.has(node.id) || (node.parentId ? requestedIds.has(node.parentId) : false)));
      const planned = args.triggerNodeId ? undefined : this.deps.scheduler.plan({ kind, nodeIds: args.nodeIds ?? [], excludeRootIds: args.excludeRootIds, inputText: args.inputText });
      const approvalNeeded = (access.actor.trustTier ?? "collaborate") === "collaborate" && (
        kind === "global" ||
        Boolean(args.triggerNodeId) ||
        selectedNodes.some(isSideEffectNode)
      );
      const directorApproval = access.actor.canvasRole === "director" && (access.actor.trustTier ?? "collaborate") === "collaborate";
      if (approvalNeeded || directorApproval) {
        if (!exec) throw new Error("此启动需要用户批准");
        const names = selectedNodes.map((node) => node.title).filter(Boolean);
        const downstream = planned?.later.map((id) => this.deps.state.doc.nodes.find((node) => node.id === id)?.title).filter(Boolean) ?? [];
        await requestToolApproval(
          this.deps.ctx,
          exec,
          "canvas_start",
          `${directorApproval ? "允许导演启动画布流程" : "允许操作员启动需要确认的画布流程"}？节点：${[...names, ...downstream].join("、") || "按计划可达节点"}。预计影响下游：${downstream.join("、") || "无"}`,
          "启动未获批准",
        );
      }
      exec?.signal.throwIfAborted();
      const freshAccess = this.requireAccess(sessionId, "start", "canvas_start");
      if (args.nodeIds?.some((id) => !freshAccess.visible.has(id)) || (args.triggerNodeId && !freshAccess.visible.has(args.triggerNodeId))) {
        throw new Error("启动目标在审批等待期间已超出操作员作用域");
      }
      const freshRequestedIds = new Set(args.nodeIds ?? []);
      const freshSelectedNodes = this.deps.state.doc.nodes.filter((node) => freshAccess.visible.has(node.id) && (freshRequestedIds.has(node.id) || (node.parentId ? freshRequestedIds.has(node.parentId) : false)));
      const freshPlanned = args.triggerNodeId ? undefined : this.deps.scheduler.plan({ kind, nodeIds: args.nodeIds ?? [], excludeRootIds: args.excludeRootIds, inputText: args.inputText });
      const freshApprovalNeeded = (freshAccess.actor.trustTier ?? "collaborate") === "collaborate" && (
        kind === "global" || Boolean(args.triggerNodeId) || freshSelectedNodes.some(isSideEffectNode)
      );
      const freshDirectorApproval = freshAccess.actor.canvasRole === "director" && (freshAccess.actor.trustTier ?? "collaborate") === "collaborate";
      if ((!approvalNeeded && freshApprovalNeeded) || (!directorApproval && freshDirectorApproval)) {
        throw new Error("审批等待期间启动策略已收紧，需要重新获得用户批准");
      }
      invocation = this.resolveInvocationContext(sessionId, exec);
      const reservation = await this.reserveStart(invocation, freshAccess.policy, idempotencyScope);
      if (reservation.deduplicated) {
        const deduplicated = { ...(reservation.deduplicated as Record<string, unknown>), deduplicated: true };
        await this.audit(sessionId, "canvas_start", targets, "幂等启动请求已去重", true);
        return deduplicated;
      }
      if (reservation.pending) {
        const pendingResult = await reservation.pending;
        const deduplicated = { ...(pendingResult as Record<string, unknown>), deduplicated: true };
        await this.audit(sessionId, "canvas_start", targets, "并发幂等启动请求已去重", true);
        return deduplicated;
      }
      let committed = false;
      let committedAccess: OperatorAccess;
      let run: FlowspaceRun;
      try {
        committedAccess = this.requireAccess(sessionId, "start", "canvas_start");
        if (args.nodeIds?.some((id) => !committedAccess.visible.has(id)) || (args.triggerNodeId && !committedAccess.visible.has(args.triggerNodeId))) {
          throw new Error("启动目标在提交前已超出操作员作用域");
        }
        const committedSelectedNodes = this.deps.state.doc.nodes.filter((node) => committedAccess.visible.has(node.id) && (freshRequestedIds.has(node.id) || (node.parentId ? freshRequestedIds.has(node.parentId) : false)));
        const committedApprovalNeeded = (committedAccess.actor.trustTier ?? "collaborate") === "collaborate" && (kind === "global" || Boolean(args.triggerNodeId) || committedSelectedNodes.some(isSideEffectNode));
        const committedDirectorApproval = committedAccess.actor.canvasRole === "director" && (committedAccess.actor.trustTier ?? "collaborate") === "collaborate";
        if ((!approvalNeeded && committedApprovalNeeded) || (!directorApproval && committedDirectorApproval)) {
          throw new Error("启动策略在提交前已收紧，需要重新获得用户批准");
        }
        invocation = this.resolveInvocationContext(sessionId, exec);
        if (args.triggerNodeId) {
          run = args.triggerAction === "drain"
            ? await this.deps.triggers.launchPending(args.triggerNodeId, invocation)
            : await this.deps.triggers.launch(args.triggerNodeId, (args.values ?? args.triggerValues ?? {}) as JsonObject, invocation);
        } else {
          run = await this.deps.scheduler.start({ kind, nodeIds: args.nodeIds ?? [], excludeRootIds: args.excludeRootIds, inputText: args.inputText }, invocation);
        }
        committed = true;
      } catch (error) {
        if (!committed) await this.releaseStartReservation(invocation, idempotencyScope);
        throw error;
      }
      this.touch(this.startsByTurn, key, reservation.used);
       const result = { runId: run.id, state: run.state, roots: run.roots, later: freshPlanned?.later.filter((id) => committedAccess.visible.has(id)) ?? [], confirmation: freshPlanned?.confirmation.filter((id) => committedAccess.visible.has(id)) ?? [], skipped: freshPlanned?.skipped.filter((item) => committedAccess.visible.has(item.nodeId)) ?? [], hardBoundaryScope: run.hardBoundaryScope, remainingStarts: Math.max(0, committedAccess.policy.limits.maxStartsPerTurn - reservation.used), remainingTreeRuns: reservation.remainingTreeRuns };
      if (idempotencyScope) {
        this.touch(this.idempotentStarts, idempotencyScope, result);
        this.settlePendingStart(idempotencyScope, result);
      }
      await this.audit(sessionId, "canvas_start", targets.length ? targets : run.roots, `启动画布运行 ${run.id}`, true, undefined, approvalNeeded || directorApproval);
      return result;
    } catch (error) {
      this.settlePendingStart(
        invocation?.kind === "agent" && typeof invocation.scopeKey === "string" && args.idempotencyKey?.trim()
          ? `${sessionId}:${invocation.scopeKey}:${args.idempotencyKey.trim()}`
          : undefined,
        undefined,
        error,
      );
      await this.audit(sessionId, "canvas_start", targets, "启动画布被拒绝或失败", false, error);
      throw error;
    }
  }

  async control(args: z.infer<typeof controlArgs>, sessionId: string, exec?: ToolRunContext): Promise<unknown> {
    try {
      const access = this.requireAccess(sessionId, "control", "canvas_control");
      let run = this.deps.state.runs.find((candidate) => candidate.id === args.runId);
      if (!run) throw new Error("运行不存在");
      const initialRun = run;
      if (!this.visibleRun(access, run)) throw new Error("目标运行超出操作员作用域");
      let invocation = this.resolveInvocationContext(sessionId, exec);
      if (args.action === "rerun_failed") {
        const approvalNeeded = access.actor.canvasRole === "director" && (access.actor.trustTier ?? "collaborate") === "collaborate";
        if (approvalNeeded) {
          if (!exec) throw new Error("导演重跑失败节点需要用户批准");
           const affected = initialRun.steps.filter((step) => ["error", "aborted", "interrupted"].includes(step.state)).map((step) => initialRun.graph.nodes.find((node) => node.id === step.nodeId)?.title).filter(Boolean);
          await requestToolApproval(this.deps.ctx, exec, "canvas_control", `允许导演重跑失败节点${affected.length ? `：${affected.join("、")}` : ""}及预计下游？`, "重跑未获批准");
        }
        exec?.signal.throwIfAborted();
        const freshAccess = this.requireAccess(sessionId, "control", "canvas_control");
        const freshRun = this.deps.state.runs.find((candidate) => candidate.id === args.runId);
        if (!freshRun || !this.visibleRun(freshAccess, freshRun)) throw new Error("目标运行在审批等待期间已超出操作员作用域");
        const freshApprovalNeeded = freshAccess.actor.canvasRole === "director" && (freshAccess.actor.trustTier ?? "collaborate") === "collaborate";
        if (!approvalNeeded && freshApprovalNeeded) throw new Error("运行控制策略已收紧，需要重新获得用户批准");
        run = freshRun;
        invocation = this.resolveInvocationContext(sessionId, exec);
        const retryKey = `${freshAccess.actor.id}:${run.id}`;
        const used = this.cached(this.retriesByRun, retryKey) ?? 0;
        if (used >= freshAccess.policy.limits.maxAutoRetries) throw new Error(`已达到自动重试配额（${freshAccess.policy.limits.maxAutoRetries}）`);
        const busy = typeof (this.deps.scheduler as unknown as { busy?: unknown }).busy === "function"
          ? this.deps.scheduler.busy()
          : new Set<string>();
        if (run.steps.some((step) => ["queued", "running", "settling"].includes(step.state) && busy.has(step.nodeId))) {
          throw new Error("运行仍在执行中，不能并发重跑");
        }
        if (typeof (this.deps.scheduler as unknown as { transact?: unknown }).transact === "function") {
          await this.deps.scheduler.transact(async () => {
            const latestAccess = this.requireAccess(sessionId, "control", "canvas_control");
            const latestRun = this.deps.state.runs.find((candidate) => candidate.id === args.runId);
            if (!latestRun || !this.visibleRun(latestAccess, latestRun)) throw new Error("目标运行在提交前已超出操作员作用域");
            const latestApprovalNeeded = latestAccess.actor.canvasRole === "director" && (latestAccess.actor.trustTier ?? "collaborate") === "collaborate";
            if (!approvalNeeded && latestApprovalNeeded) throw new Error("运行控制策略已收紧，需要重新获得用户批准");
            const current = this.cached(this.retriesByRun, retryKey) ?? 0;
            if (current >= latestAccess.policy.limits.maxAutoRetries) throw new Error(`已达到自动重试配额（${latestAccess.policy.limits.maxAutoRetries}）`);
            this.touch(this.retriesByRun, retryKey, current + 1);
          });
        } else {
          this.touch(this.retriesByRun, retryKey, used + 1);
        }
        await this.reserveStart(invocation, freshAccess.policy);
        const commitAccess = this.requireAccess(sessionId, "control", "canvas_control");
        const commitRun = this.deps.state.runs.find((candidate) => candidate.id === args.runId);
        if (!commitRun || !this.visibleRun(commitAccess, commitRun)) throw new Error("目标运行在提交前已超出操作员作用域");
        const commitApprovalNeeded = commitAccess.actor.canvasRole === "director" && (commitAccess.actor.trustTier ?? "collaborate") === "collaborate";
        if (!approvalNeeded && commitApprovalNeeded) throw new Error("运行控制策略已收紧，需要重新获得用户批准");
        invocation = this.resolveInvocationContext(sessionId, exec);
        const next = await this.deps.scheduler.rerunFailed(commitRun.id, invocation);
        await this.audit(sessionId, "canvas_control", [run.id], "重跑失败节点", true);
        return { runId: commitRun.id, state: commitRun.state, newRunId: next.id };
      }
      const initialTier = access.actor.trustTier ?? "collaborate";
      const initialApprovalNeeded = initialTier === "collaborate" && (
        (args.action === "cancel" && (run.invocation?.kind !== "agent" || run.invocation.actorNodeId !== access.actor.id)) ||
        (args.action === "resume" && (run.pausedBy === "user" || run.pausedBy === "budget"))
      );
      const initialPausedBy = run.pausedBy;
      const initialInvocation = run.invocation ? structuredClone(run.invocation) : undefined;
      if (initialApprovalNeeded) {
        if (!exec) throw new Error("取消其他来源的运行需要用户批准");
        await requestToolApproval(this.deps.ctx, exec, "canvas_control", args.action === "resume" ? "允许操作员恢复人工或预算暂停的画布运行？" : "允许操作员取消其他来源的画布运行？", `${args.action} 未获批准`);
      }
      exec?.signal.throwIfAborted();
      const freshAccess = this.requireAccess(sessionId, "control", "canvas_control");
      const freshRun = this.deps.state.runs.find((candidate) => candidate.id === args.runId);
      if (!freshRun || !this.visibleRun(freshAccess, freshRun)) throw new Error("目标运行在审批等待期间已超出操作员作用域");
      const freshApprovalNeeded = (freshAccess.actor.trustTier ?? "collaborate") === "collaborate" && (
        (args.action === "cancel" && (freshRun.invocation?.kind !== "agent" || freshRun.invocation.actorNodeId !== freshAccess.actor.id)) ||
        (args.action === "resume" && (freshRun.pausedBy === "user" || freshRun.pausedBy === "budget"))
      );
      if (!initialApprovalNeeded && freshApprovalNeeded) throw new Error("运行控制策略已收紧，需要重新获得用户批准");
      if ((args.action === "cancel" || args.action === "resume") && JSON.stringify(initialInvocation) !== JSON.stringify(freshRun.invocation)) {
        throw new Error("运行来源在审批等待期间已变化，请重新发起控制");
      }
      if (args.action === "resume" && initialPausedBy !== freshRun.pausedBy) throw new Error("运行暂停状态在审批等待期间已变化，请重新发起控制");
      run = freshRun;
      invocation = this.resolveInvocationContext(sessionId, exec);
      if (args.action === "extend_loop") {
        const extra = Math.max(1, args.extraRounds ?? 1);
        await this.transact(async () => {
          const latestAccess = this.requireAccess(sessionId, "control", "canvas_control");
          const latestRun = this.deps.state.runs.find((candidate) => candidate.id === args.runId);
          if (!latestRun || !this.visibleRun(latestAccess, latestRun)) throw new Error("目标运行在提交前已超出操作员作用域");
          const key = `${latestAccess.actor.id}:${latestRun.id}`;
          const used = this.cached(this.loopExtensionsByRun, key) ?? 0;
          if (used + extra > latestAccess.policy.limits.maxLoopExtensions) throw new Error(`已达到循环扩展配额（${latestAccess.policy.limits.maxLoopExtensions}）`);
          invocation = this.resolveInvocationContext(sessionId, exec);
          const request = { runId: latestRun.id, edgeId: args.edgeId, nodeId: args.nodeId, extraRounds: extra };
          const scheduler = this.deps.scheduler as unknown as {
            extendLoopInTransaction?: (request: ExtendLoopRequest, invocation?: InvocationContext) => Promise<void>;
          };
          if (scheduler.extendLoopInTransaction) await scheduler.extendLoopInTransaction(request, invocation);
          else await this.deps.scheduler.extendLoop(request, invocation);
          this.touch(this.loopExtensionsByRun, key, used + extra);
        });
        await this.audit(sessionId, "canvas_control", [run.id], "扩展循环轮数", true);
        return { runId: run.id, state: run.state };
      }
      exec?.signal.throwIfAborted();
      const commitAccess = this.requireAccess(sessionId, "control", "canvas_control");
      const commitRun = this.deps.state.runs.find((candidate) => candidate.id === args.runId);
      if (!commitRun || !this.visibleRun(commitAccess, commitRun)) throw new Error("目标运行在提交前已超出操作员作用域");
      const commitApprovalNeeded = (commitAccess.actor.trustTier ?? "collaborate") === "collaborate" && (
        (args.action === "cancel" && (commitRun.invocation?.kind !== "agent" || commitRun.invocation.actorNodeId !== commitAccess.actor.id)) ||
        (args.action === "resume" && (commitRun.pausedBy === "user" || commitRun.pausedBy === "budget"))
      );
      if (!initialApprovalNeeded && commitApprovalNeeded) throw new Error("运行控制策略已收紧，需要重新获得用户批准");
      if ((args.action === "cancel" || args.action === "resume") && JSON.stringify(freshRun.invocation) !== JSON.stringify(commitRun.invocation)) throw new Error("运行来源在提交前已变化，请重新发起控制");
      if (args.action === "resume" && freshRun.pausedBy !== commitRun.pausedBy) throw new Error("运行暂停状态在提交前已变化，请重新发起控制");
      invocation = this.resolveInvocationContext(sessionId, exec);
      await this.deps.scheduler.command(commitRun.id, args.action, invocation);
      await this.audit(sessionId, "canvas_control", [commitRun.id], `${args.action} 运行`, true, undefined, initialApprovalNeeded);
      return { runId: commitRun.id, state: this.deps.state.runs.find((entry) => entry.id === commitRun.id)?.state ?? commitRun.state };
    } catch (error) {
      await this.audit(sessionId, "canvas_control", [args.runId], "画布控制被拒绝或失败", false, error);
      throw error;
    }
  }

  dispose(): void {
    for (const dispose of this.disposers.splice(0)) dispose();
    this.startsByTurn.clear();
    this.idempotentStarts.clear();
    this.retriesByRun.clear();
    this.loopExtensionsByRun.clear();
    this.activeTurns.clear();
    for (const timer of this.proposalTimers.values()) clearTimeout(timer);
    this.proposalTimers.clear();
    for (const hold of this.deps.state.humanHolds.values()) clearTimeout(hold.timer);
    this.deps.state.humanHolds.clear();
    for (const controller of this.releaseApprovals.values()) controller.abort();
    for (const controller of this.humanApprovals.values()) controller.abort();
    this.releaseApprovals.clear();
    this.humanApprovals.clear();
    this.userHandledHuman.clear();
    this.userHandledRelease.clear();
    for (const pending of this.pendingStarts.values()) pending.reject(new Error("OperatorService 已释放"));
    this.pendingStarts.clear();
  }
}
