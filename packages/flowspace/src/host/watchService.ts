import type { Context } from "@deepseek-ai/cordis";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import type {
  CanvasAgentRole,
  CanvasControlLimits,
  CanvasWatchRecord,
  FlowNode,
  FlowspaceRun,
  RunStep,
} from "../types.ts";
import type { EffectiveCanvasControlPolicy } from "../core/controlPolicy.ts";
import type { Scheduler } from "../core/scheduler.ts";
import type { RuntimeAdapter } from "../core/schedulerTypes.ts";
import { addNoteOnce, settleRun } from "../core/schedulerTokens.ts";
import { isUntrusted, wrapUntrustedData } from "../core/untrusted.ts";
import type { FlowspaceHostState } from "./state.ts";

export interface WatchRegisterArgs {
  runIds: string[];
  mode?: "any" | "all";
  terminalEvents?: string[];
  edgeEvents?: Array<"human_waiting" | "security_waiting" | "paused">;
  timeoutSec?: number;
  reason?: string;
  idempotencyKey?: string;
}

export interface WatchCancelArgs {
  watchId?: string;
  all?: boolean;
}

interface WatchServiceDeps {
  ctx: Context;
  state: FlowspaceHostState;
  scheduler: Scheduler;
  runtime: RuntimeAdapter;
  publish: () => void;
  persist?: () => Promise<void>;
  markSessionTainted?: (sessionId: string, reason: string) => Promise<void>;
  isSessionTainted?: (sessionId: string) => boolean;
}

const DEFAULT_TERMINAL_EVENTS = ["completed", "error", "cancelled", "interrupted"];
const DEFAULT_EDGE_EVENTS: Array<"human_waiting" | "security_waiting" | "paused"> = [];

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function truncate(value: string | undefined, max = 2000): string | undefined {
  if (value === undefined) return undefined;
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function pendingKeys(run: FlowspaceRun): string[] {
  const keys: string[] = [];
  if (run.state === "paused") keys.push(`run:paused:${run.stateSeq ?? 0}`);
  for (const step of run.steps) {
    if (step.state === "awaiting") {
      if (step.human) keys.push(`human:${step.id}:${step.human.deadline ?? ""}`);
      if (step.debug) keys.push(`security:${step.id}:${step.debug.reason}`);
      if (step.watching) keys.push(`watching:${step.id}:${step.watching.summary}`);
    }
  }
  for (const token of run.tokens) {
    if (token.consumed || token.dismissed) continue;
    if (token.needsRelease || token.planGate || token.boundary || token.loopCapReached) {
      keys.push(`token:${token.id}`);
    }
  }
  return keys;
}

function snapshot(run: FlowspaceRun): unknown {
  return {
    id: run.id,
    state: run.state,
    stateSeq: run.stateSeq ?? 0,
    pausedBy: run.pausedBy,
    budgetPause: run.budgetPause,
    steps: run.steps.map((step) => ({
      id: step.id,
      nodeId: step.nodeId,
      state: step.state,
      output: truncate(step.output),
      error: truncate(step.error),
      ...(isUntrusted(step) || isUntrusted(step.sources) ? { taint: "untrusted" } : {}),
    })),
    pending: pendingKeys(run),
  };
}

function rootIds(run: FlowspaceRun): Set<string> {
  return new Set([...run.roots, ...run.participants, ...run.steps.map((step) => step.nodeId)]);
}

function limit(policy: EffectiveCanvasControlPolicy, settings: CanvasControlLimits | undefined, key: keyof CanvasControlLimits, fallback: number): number {
  return policy.limits[key] ?? settings?.[key] ?? fallback;
}

export class WatchService {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly watcherCreations = new Map<string, Promise<{ run: FlowspaceRun; step: RunStep }>>();
  private evaluationQueued = false;
  private evaluating = false;
  private disposed = false;

  constructor(private readonly deps: WatchServiceDeps) {}

  private actorSession(actor: FlowNode): string {
    return actor.sessionId ?? actor.id;
  }

  private watcherStep(actor: FlowNode): { run: FlowspaceRun; step: RunStep } | undefined {
    return this.deps.scheduler.sessionStep(this.actorSession(actor));
  }

  private async ensureWatcherStep(actor: FlowNode, currentTurn?: number): Promise<{ run: FlowspaceRun; step: RunStep }> {
    const existing = this.watcherStep(actor);
    if (existing) return existing;
    const sessionId = this.actorSession(actor);
    const inFlight = this.watcherCreations.get(sessionId);
    if (inFlight) return inFlight;
    const creation = this.deps.scheduler.createWatchOnly(
      sessionId,
      actor.id,
      currentTurn,
      undefined,
    );
    this.watcherCreations.set(sessionId, creation);
    try {
      return await creation;
    } finally {
      this.watcherCreations.delete(sessionId);
    }
  }

  private visibleRun(run: FlowspaceRun, visible: Set<string>): boolean {
    return [...rootIds(run)].every((id) => visible.has(id));
  }

  private deadlock(watcherRunId: string, targetIds: string[]): boolean {
    const edges = new Map<string, string[]>();
    const add = (from: string, to: string) => edges.set(from, [...(edges.get(from) ?? []), to]);
    for (const run of this.deps.state.runs) {
      if (run.spawnedBy?.parentRunId) add(run.spawnedBy.parentRunId, run.id);
    }
    for (const watch of this.deps.state.watches) {
      const watcher = this.deps.state.runs.find((run) => run.id === watch.watcherRunId);
      const watcherStep = watcher?.steps.find((step) => step.id === watch.watcherStepId);
      const hasPendingDelivery = watcherStep?.watching?.pendingWakeup?.watchId === watch.id;
      if (["active", "ready_to_wake"].includes(watch.state) || (watch.state === "triggered" && hasPendingDelivery)) {
        for (const targetId of watch.targetRunIds) add(watch.watcherRunId, targetId);
      }
    }
    const seen = new Set<string>();
    const queue = [...targetIds];
    while (queue.length) {
      const current = queue.shift()!;
      if (current === watcherRunId) return true;
      if (seen.has(current)) continue;
      seen.add(current);
      queue.push(...(edges.get(current) ?? []));
    }
    return false;
  }

  private schedule(watch: CanvasWatchRecord): void {
    const previous = this.timers.get(watch.id);
    if (previous) clearTimeout(previous);
    const delay = Math.max(1, watch.deadlineAt - Date.now());
    const timer = setTimeout(() => {
      void this.timeout(watch.id);
    }, delay);
    timer.unref?.();
    this.timers.set(watch.id, timer);
  }

  private clear(watchId: string): void {
    const timer = this.timers.get(watchId);
    if (timer) clearTimeout(timer);
    this.timers.delete(watchId);
  }

  async register(
    args: WatchRegisterArgs,
    actor: FlowNode,
    policy: EffectiveCanvasControlPolicy,
    visible: Set<string>,
    exec?: ToolRunContext,
  ): Promise<unknown> {
    const tier = actor.trustTier ?? "collaborate";
    if (actor.canvasRole === undefined || tier === "observe" || !policy.allowedActions.includes("watch")) {
      throw new Error("当前 Agent 无权注册监听");
    }
    const currentTurn = typeof (exec as unknown as { turn?: unknown } | undefined)?.turn === "number"
      ? (exec as unknown as { turn: number }).turn
      : undefined;
    const targetIds = unique(args.runIds);
    const targets = targetIds.map((id) => this.deps.state.runs.find((run) => run.id === id));
    if (targets.some((run) => !run)) throw new Error("监听目标运行不存在");
    if (targets.some((run) => !this.visibleRun(run!, visible))) throw new Error("监听目标超出作用域");
    const maxDurationSec = limit(policy, this.deps.state.doc.settings.agentControl?.limits, "maxWatchDurationSec", 3600);
    if (args.timeoutSec !== undefined && args.timeoutSec > maxDurationSec) throw new Error(`监听时长超过上限（${maxDurationSec} 秒）`);
    const existingHolder = this.watcherStep(actor);
    const candidateWatcherRunId = existingHolder?.run.id ?? `watch-candidate:${this.actorSession(actor)}`;
    if (this.deadlock(candidateWatcherRunId, targetIds)) throw new Error("拒绝注册会形成监听死锁环");
    let holder: { run: FlowspaceRun; step: RunStep } | undefined;
    let createdHolder = false;
    try {
      holder = existingHolder ?? await this.ensureWatcherStep(actor, currentTurn);
      createdHolder = !existingHolder;
      const result = await this.deps.scheduler.transact(async () => {
        const freshTargets = targetIds.map((id) => this.deps.state.runs.find((run) => run.id === id));
        if (freshTargets.some((run) => !run)) throw new Error("监听目标运行不存在");
        if (freshTargets.some((run) => !this.visibleRun(run!, visible))) throw new Error("监听目标超出作用域");
        if (this.deadlock(holder!.run.id, targetIds)) throw new Error("拒绝注册会形成监听死锁环");

      const maxRegistrations = limit(policy, this.deps.state.doc.settings.agentControl?.limits, "maxWatchRegistrationsPerStep", 20);
        const activeCount = this.deps.state.watches.filter((watch) =>
          watch.watcherStepId === holder!.step.id && ["active", "ready_to_wake"].includes(watch.state),
      ).length;
        const timeoutSec = Math.max(1, args.timeoutSec ?? maxDurationSec);
        const mode = args.mode ?? "any";
        const terminalEvents = unique(args.terminalEvents?.length ? args.terminalEvents : DEFAULT_TERMINAL_EVENTS);
        const edgeEvents = unique(args.edgeEvents?.length ? args.edgeEvents : DEFAULT_EDGE_EVENTS) as Array<"human_waiting" | "security_waiting" | "paused">;
        const scopeKey = `step:${holder!.step.id}`;
        const idempotencyScopeKey = args.idempotencyKey?.trim()
          ? `${this.actorSession(actor)}:${scopeKey}:${args.idempotencyKey.trim()}`
          : undefined;
        if (idempotencyScopeKey) {
          const prior = this.deps.state.watches.find((watch) => watch.idempotencyScopeKey === idempotencyScopeKey);
          if (prior) return { watchId: prior.id, state: prior.state, deduplicated: true, remainingRegistrations: Math.max(0, maxRegistrations - activeCount) };
        }
        if (activeCount >= maxRegistrations) throw new Error(`已达到本步骤监听配额（${maxRegistrations}）`);
        const now = Date.now();
        const watch: CanvasWatchRecord = {
        id: `watch:${crypto.randomUUID()}`,
        watcherRunId: holder!.run.id,
        watcherStepId: holder!.step.id,
        watcherNodeId: actor.id,
        watcherSessionId: this.actorSession(actor),
        targetRunIds: targetIds,
        mode,
        terminalEvents,
        edgeEvents,
        cursors: Object.fromEntries(freshTargets.map((run) => [run!.id, { stateSeq: run!.stateSeq ?? 0, seenPendingKeys: pendingKeys(run!) }])),
        state: "active",
        createdAt: now,
        deadlineAt: now + timeoutSec * 1000,
        deliveryAttempt: 0,
        ...(idempotencyScopeKey ? { idempotencyScopeKey } : {}),
      };
        const terminal = freshTargets.map((run) => terminalEvents.includes(run!.state));
        const terminalReady = mode === "all" ? freshTargets.length > 0 && terminal.every(Boolean) : terminal.some(Boolean);
        const currentPending = freshTargets.flatMap((run) => pendingKeys(run!));
        this.deps.state.watches.push(watch);
      if (terminalReady) {
        const untrusted = freshTargets.some((target) =>
          target!.steps.some((entry) => isUntrusted(entry) || isUntrusted(entry.sources) ||
            Boolean(entry.sessionId && this.deps.isSessionTainted?.(entry.sessionId))) ||
          target!.graph.nodes.some((node) => Boolean(node.sessionId && this.deps.isSessionTainted?.(node.sessionId))) ||
          target!.tokens.some((token) => isUntrusted(token.source)),
        );
        const snapshots = freshTargets.map((run) => {
          const raw = snapshot(run!) as { steps: Array<{ id: string; output?: string; error?: string; taint?: "untrusted" }> };
          if (!untrusted) return raw;
          return {
            ...raw,
            taint: "untrusted" as const,
            steps: raw.steps.map((entry) => ({
              ...entry,
              ...(entry.output !== undefined ? { output: wrapUntrustedData(entry.output, `watch-snapshot:${entry.id}`) } : {}),
              ...(entry.error !== undefined ? { error: wrapUntrustedData(entry.error, `watch-snapshot:${entry.id}`) } : {}),
            })),
          };
        });
        watch.state = "triggered";
        watch.triggeredAt = now;
        watch.triggerPayload = JSON.stringify({ reason: args.reason ?? "目标运行已达终态", snapshot: freshTargets.map((run) => snapshot(run!)) });
        if (untrusted) {
          await this.deps.markSessionTainted?.(watch.watcherSessionId, "watch-snapshot");
          holder!.step.taint = "untrusted";
        }
        if (holder!.run.watchOnly && holder!.step.state === "awaiting" && !holder!.step.sideTurns?.length) {
          holder!.step.state = "completed";
          holder!.step.endedAt = Date.now();
          settleRun(holder!.run);
        }
        await this.deps.persist?.();
        return { watchId: watch.id, state: watch.state, alreadyMatched: true, snapshot: snapshots, currentPending, remainingRegistrations: Math.max(0, maxRegistrations - activeCount) };
      }
        holder!.step.watching ??= { watchIds: [], targetRunIds: [], summary: args.reason ?? "等待目标运行", wakeups: 0, maxWakeups: limit(policy, this.deps.state.doc.settings.agentControl?.limits, "maxWakeupsPerStep", 10) };
        holder!.step.watching.maxWakeups = limit(policy, this.deps.state.doc.settings.agentControl?.limits, "maxWakeupsPerStep", holder!.step.watching.maxWakeups);
        holder!.step.watching.watchIds.push(watch.id);
        holder!.step.watching.targetRunIds = unique([...holder!.step.watching.targetRunIds, ...targetIds]);
        holder!.step.watching.summary = args.reason ?? holder!.step.watching.summary;
        holder!.step.watching.deadline = Math.max(holder!.step.watching.deadline ?? 0, watch.deadlineAt);
        holder!.step.controlStats ??= { starts: 0, wakeups: 0, watchRegistrations: 0 };
        holder!.step.controlStats.watchRegistrations += 1;
        if (holder!.step.state !== "running" && holder!.step.state !== "settling") holder!.step.state = "awaiting";
        if (holder!.run.state !== "paused" && holder!.step.state === "awaiting") holder!.run.state = "waiting";
        holder!.run.stateSeq = (holder!.run.stateSeq ?? 0) + 1;
        this.schedule(watch);
        await this.deps.persist?.();
        return { watchId: watch.id, state: watch.state, currentPending, remainingRegistrations: Math.max(0, maxRegistrations - activeCount - 1) };
      });
      this.deps.publish();
      return result;
    } catch (error) {
      if (createdHolder && holder) {
        await this.deps.scheduler.transact(async () => {
          const hasWatch = this.deps.state.watches.some((watch) => watch.watcherRunId === holder!.run.id);
          const index = this.deps.state.runs.findIndex((run) => run.id === holder!.run.id && run.watchOnly);
          if (!hasWatch && index >= 0) {
            this.deps.state.runs.splice(index, 1);
            await this.deps.persist?.();
          }
        });
      }
      throw error;
    }
  }

  async cancel(
    args: WatchCancelArgs,
    actor: FlowNode,
    policy: EffectiveCanvasControlPolicy,
    visible: Set<string>,
    _exec?: ToolRunContext,
  ): Promise<unknown> {
    if (actor.canvasRole === undefined || (actor.trustTier ?? "collaborate") === "observe" || !policy.allowedActions.includes("watch")) throw new Error("当前 Agent 无权取消监听");
    const sessionId = this.actorSession(actor);
    const finishedSteps: Array<{ runId: string; stepId: string }> = [];
    const cancelled = await this.deps.scheduler.transact(async () => {
      const ids: string[] = [];
      for (const watch of this.deps.state.watches) {
        const watcherRun = this.deps.state.runs.find((candidate) => candidate.id === watch.watcherRunId);
        const watcherStep = watcherRun?.steps.find((candidate) => candidate.id === watch.watcherStepId);
        const pendingThisWatch = watcherStep?.watching?.pendingWakeup?.watchId === watch.id;
        if (!["active", "ready_to_wake"].includes(watch.state) && !(pendingThisWatch && ["triggered", "timeout"].includes(watch.state))) continue;
        if (watch.watcherSessionId !== sessionId || !watch.targetRunIds.every((id) => {
          const run = this.deps.state.runs.find((candidate) => candidate.id === id);
          return run && this.visibleRun(run, visible);
        })) continue;
        if (args.watchId && watch.id !== args.watchId) continue;
        if (!args.all && !args.watchId) continue;
        watch.state = "cancelled";
        this.clear(watch.id);
        ids.push(watch.id);
        const run = watcherRun;
        const step = watcherStep;
        if (step?.watching) {
          step.watching.watchIds = step.watching.watchIds.filter((id) => id !== watch.id);
          if (step.watching.pendingWakeup?.watchId === watch.id) delete step.watching.pendingWakeup;
          delete step.watching.resumeRequired;
        }
        if (run && step && step.state === "awaiting" && !step.sideTurns?.length && !step.watching?.watchIds.length && !step.watching?.pendingWakeup) {
          if (run.watchOnly) {
            step.state = "completed";
            step.endedAt = Date.now();
            addNoteOnce(run, "等待已取消");
            settleRun(run);
          } else {
            finishedSteps.push({ runId: run.id, stepId: step.id });
          }
        }
      }
      await this.deps.persist?.();
      return ids;
    });
    for (const { runId, stepId } of finishedSteps) {
      await this.deps.scheduler.finishAwaitingWatch(runId, stepId, "等待已取消");
    }
    this.deps.publish();
    return { cancelledIds: cancelled };
  }

  private async timeout(watchId: string): Promise<void> {
    await this.deps.scheduler.transact(async () => {
      const watch = this.deps.state.watches.find((candidate) => candidate.id === watchId);
      if (!watch || watch.state !== "active") return;
      watch.state = "timeout";
      watch.triggeredAt = Date.now();
      const targets = watch.targetRunIds
        .map((id) => this.deps.state.runs.find((run) => run.id === id))
        .filter((run): run is FlowspaceRun => Boolean(run));
      watch.triggerPayload = JSON.stringify({ reason: "监听超时", snapshot: targets.map((run) => snapshot(run)) });
      this.clear(watch.id);
      await this.triggerWakeup(watch, "timeout", watch.triggerPayload);
      await this.deps.persist?.();
    });
    this.deps.publish();
  }

  private matchesEdge(watch: CanvasWatchRecord, run: FlowspaceRun): boolean {
    if (!watch.edgeEvents.length) return false;
    const cursor = watch.cursors[run.id] ?? { stateSeq: 0, seenPendingKeys: [] };
    const current = pendingKeys(run).filter((key) =>
      (key.startsWith("human:") && watch.edgeEvents.includes("human_waiting")) ||
      (key.startsWith("security:") && watch.edgeEvents.includes("security_waiting")) ||
      (key.startsWith("run:paused:") && watch.edgeEvents.includes("paused")) ||
      key.startsWith("token:") && watch.edgeEvents.includes("security_waiting"),
    );
    const seen = new Set(cursor.seenPendingKeys);
    const newPending = current.some((key) => !seen.has(key));
    const paused = watch.edgeEvents.includes("paused") && run.state === "paused" && (run.stateSeq ?? 0) > cursor.stateSeq;
    cursor.stateSeq = run.stateSeq ?? cursor.stateSeq;
    cursor.seenPendingKeys = current;
    return newPending || paused;
  }

  private async evaluate(): Promise<void> {
    if (this.evaluating) return;
    this.evaluating = true;
    try {
      for (const watch of this.deps.state.watches.filter((candidate) => candidate.state === "active")) {
        const targets = watch.targetRunIds.map((id) => this.deps.state.runs.find((run) => run.id === id)).filter((run): run is FlowspaceRun => Boolean(run));
        const terminal = targets.map((run) => watch.terminalEvents.includes(run.state));
        const edge = targets.map((run) => this.matchesEdge(watch, run));
        const matched = watch.mode === "all"
          ? targets.length > 0 && targets.every((_, index) => terminal[index] || edge[index])
          : terminal.some(Boolean) || edge.some(Boolean);
        if (!matched) continue;
        watch.state = "triggered";
        watch.triggeredAt = Date.now();
        watch.triggerPayload = JSON.stringify({ reason: "监听目标已满足条件", snapshot: targets.map((run) => snapshot(run)) });
        this.clear(watch.id);
        await this.triggerWakeup(watch, "matched", watch.triggerPayload);
      }
      await this.deps.persist?.();
    } finally {
      this.evaluating = false;
    }
  }

  private expireWakeups(run: FlowspaceRun, step: RunStep): void {
    for (const watch of this.deps.state.watches) {
      if (watch.watcherRunId !== run.id || watch.watcherStepId !== step.id) continue;
      if (["active", "ready_to_wake", "triggered", "timeout"].includes(watch.state)) {
        watch.state = "expired";
        this.clear(watch.id);
      }
    }
    step.watching!.watchIds = [];
    delete step.watching!.pendingWakeup;
    delete step.watching!.resumeRequired;
    step.state = "error";
    step.error = "达到单步最大唤醒次数上限";
    step.endedAt = Date.now();
    run.state = "error";
    run.stateSeq = (run.stateSeq ?? 0) + 1;
  }

  private async triggerWakeup(
    watch: CanvasWatchRecord,
    reason: string,
    payload: string,
    options: { preserveResumeRequired?: boolean } = {},
  ): Promise<void> {
    const run = this.deps.state.runs.find((candidate) => candidate.id === watch.watcherRunId);
    const step = run?.steps.find((candidate) => candidate.id === watch.watcherStepId);
    if (!run || !step || step.endedAt || !step.watching) return;
    step.watching.watchIds = step.watching.watchIds.filter((id) => id !== watch.id);
    if (step.state === "running" || step.state === "settling") {
      step.watching.pendingWakeup = { watchId: watch.id, reason, payload };
      run.stateSeq = (run.stateSeq ?? 0) + 1;
      return;
    }
    if (run.state === "paused") {
      step.watching.pendingWakeup = { watchId: watch.id, reason, payload };
      delete step.watching.resumeRequired;
      run.stateSeq = (run.stateSeq ?? 0) + 1;
      return;
    }
    if (step.watching.wakeups >= step.watching.maxWakeups) {
      this.expireWakeups(run, step);
      return;
    }
    step.watching.wakeups += 1;
    step.controlStats ??= { starts: 0, wakeups: 0, watchRegistrations: 0 };
    step.controlStats.wakeups += 1;
    watch.deliveryAttempt += 1;
    watch.wakeupRequestId = `watch:${watch.id}:a${String(watch.deliveryAttempt)}`;
    step.requestHistory ??= [];
    if (step.requestId && !step.requestHistory.includes(step.requestId)) step.requestHistory.push(step.requestId);
    step.requestId = watch.wakeupRequestId;
    delete step.turnStartedRequestId;
    delete step.turn;
    step.watching.pendingWakeup = { watchId: watch.id, reason, payload };
    if (!options.preserveResumeRequired) delete step.watching.resumeRequired;
    step.state = "queued";
    run.state = "running";
    run.stateSeq = (run.stateSeq ?? 0) + 1;
    const safeReason = escapeXml(reason);
    let summary = payload;
    const targets = this.deps.state.runs.filter((target) => watch.targetRunIds.includes(target.id));
    let untrusted = targets.some((target) =>
      target.steps.some((entry) => isUntrusted(entry) || isUntrusted(entry.sources) ||
        Boolean(entry.sessionId && this.deps.isSessionTainted?.(entry.sessionId))) ||
      target.graph.nodes.some((node) => Boolean(node.sessionId && this.deps.isSessionTainted?.(node.sessionId))) ||
      target.tokens.some((token) => isUntrusted(token.source)),
    );
    try {
      const parsed = JSON.parse(payload) as { snapshot?: unknown; reason?: string };
      summary = JSON.stringify({ reason: parsed.reason ?? reason, snapshot: parsed.snapshot ?? parsed });
      const snapshots = Array.isArray(parsed.snapshot) ? parsed.snapshot : [parsed.snapshot ?? parsed];
      untrusted ||= snapshots.some((target) => isUntrusted(target) ||
        (typeof target === "object" && target !== null && "steps" in target && isUntrusted(target.steps)),
      );
    } catch {
      summary = payload;
    }
    const wakeup = `<canvas-watch-wakeup watchId="${escapeXml(watch.id)}" reason="${safeReason}" attempt="${watch.deliveryAttempt}">${escapeXml(summary.slice(0, 12000))}</canvas-watch-wakeup>`;
    if (untrusted) {
      await this.deps.markSessionTainted?.(watch.watcherSessionId, "watch-wakeup");
      step.taint = "untrusted";
    }
    const outbound = structuredClone(step);
    outbound.task = `${step.task}\n\n${untrusted ? wrapUntrustedData(wakeup, "watch-wakeup") : wakeup}`;
    // Persist the allocation before touching the native Session. A send failure
    // therefore leaves the pending wakeup durable for a later retry.
    await this.deps.persist?.();
    try {
      const observed = await this.deps.runtime.observeRequest?.(outbound.sessionId ?? "", outbound.requestId);
      if (!observed?.queued && !observed?.started) await this.deps.runtime.send(outbound);
    } catch (error) {
      step.state = "awaiting";
      if ((run.state as string) !== "paused") {
        run.state = "waiting";
        step.watching.resumeRequired = true;
      } else {
        delete step.watching.resumeRequired;
      }
      await this.deps.persist?.();
      throw error;
    }
  }

  onRunsChanged(): void {
    if (this.disposed) return;
    if (this.evaluationQueued || this.evaluating) return;
    this.evaluationQueued = true;
    void this.deps.scheduler.transact(async () => {
      this.evaluationQueued = false;
      for (const run of this.deps.state.runs) {
        if (run.state === "paused") continue;
        for (const step of run.steps) {
          const pending = step.watching?.pendingWakeup;
          if (!pending || step.state !== "awaiting" || step.watching?.resumeRequired) continue;
          const watch = this.deps.state.watches.find((candidate) => candidate.id === pending.watchId);
          if (watch) await this.triggerWakeup(watch, pending.reason, pending.payload);
        }
      }
      await this.evaluate();
    }).catch((error) => this.deps.ctx.logger.warn("FlowSpace watch evaluation: %s", error));
  }

  async recover(): Promise<void> {
    const autoWake = this.deps.state.doc.settings.agentControl?.autoWakeWatchesOnRestart === true;
    await this.deps.scheduler.transact(async () => {
      for (const watch of this.deps.state.watches) {
        if (watch.state === "cancelled" || watch.state === "expired") continue;
        const run = this.deps.state.runs.find((candidate) => candidate.id === watch.watcherRunId);
        const step = run?.steps.find((candidate) => candidate.id === watch.watcherStepId);
        if (!run || !step?.watching || step.endedAt) {
          this.clear(watch.id);
          continue;
        }
        const targets = watch.targetRunIds
          .map((id) => this.deps.state.runs.find((run) => run.id === id))
          .filter((run): run is FlowspaceRun => Boolean(run));
        const terminal = targets.map((run) => watch.terminalEvents.includes(run.state));
        const edge = targets.map((run) => this.matchesEdge(watch, run));
        const matched = targets.length > 0 && (
          watch.mode === "all"
            ? targets.every((_, index) => terminal[index] || edge[index])
            : terminal.some(Boolean) || edge.some(Boolean)
        );
        let matchedNow = false;
        if (watch.state === "active" && Date.now() >= watch.deadlineAt) {
          watch.state = "timeout";
          matchedNow = true;
          watch.triggeredAt = Date.now();
          watch.triggerPayload = JSON.stringify({ reason: "监听超时", snapshot: targets.map((run) => snapshot(run)) });
          this.clear(watch.id);
        } else if (watch.state === "active" && matched) {
          watch.state = "triggered";
          matchedNow = true;
          watch.triggeredAt = Date.now();
          watch.triggerPayload = JSON.stringify({ reason: "重启后监听目标已满足条件", snapshot: targets.map((run) => snapshot(run)) });
          this.clear(watch.id);
        }
        if (!["triggered", "timeout", "ready_to_wake"].includes(watch.state)) {
          this.schedule(watch);
          continue;
        }
        const pendingAlready = step.watching.pendingWakeup?.watchId === watch.id;
        if (watch.state === "triggered" && !pendingAlready && !matchedNow) continue;
        if (watch.state === "timeout" && watch.deliveryAttempt > 0 && !pendingAlready && !matchedNow) continue;
        const reason = watch.state === "timeout" ? "timeout" : "matched";
        let payloadReason = watch.state === "timeout" ? "监听超时" : "重启后监听已就绪";
        if (watch.triggerPayload) {
          try {
            const prior = JSON.parse(watch.triggerPayload) as { reason?: unknown };
            if (typeof prior.reason === "string") payloadReason = prior.reason;
          } catch {
            // Rebuild the durable payload below when an older record is malformed.
          }
        }
        const payload = JSON.stringify({ reason: payloadReason, snapshot: targets.map((target) => snapshot(target)) });
        watch.triggerPayload = payload;
        if (step.watching.pendingWakeup?.watchId === watch.id) {
          step.watching.pendingWakeup.reason = reason;
          step.watching.pendingWakeup.payload = payload;
        } else {
          step.watching.pendingWakeup = { watchId: watch.id, reason, payload };
        }
        if (run.state === "paused") {
          delete step.watching.resumeRequired;
          continue;
        }
        step.state = "awaiting";
        run.state = "waiting";
        run.stateSeq = (run.stateSeq ?? 0) + 1;
        if (!pendingAlready && autoWake) {
          await this.triggerWakeup(watch, reason, payload);
        } else {
          step.watching.resumeRequired = true;
        }
      }
      await this.deps.persist?.();
    });
    this.deps.publish();
  }

  async resumeWatchedStep(runId: string, stepId: string): Promise<void> {
    await this.deps.scheduler.transact(async () => {
      const run = this.deps.state.runs.find((candidate) => candidate.id === runId);
      const step = run?.steps.find((candidate) => candidate.id === stepId);
      const pending = step?.watching?.pendingWakeup;
      if (!run || !step || !pending) throw new Error("没有可继续唤醒的监听步骤");
      if (run.state === "paused") throw new Error("运行已暂停，请先恢复运行");
      const watch = this.deps.state.watches.find((candidate) => candidate.id === pending.watchId);
      if (!watch) throw new Error("监听记录不存在");
      watch.state = "triggered";
      await this.triggerWakeup(watch, pending.reason, pending.payload, { preserveResumeRequired: true });
      const wasResumeRequired = step.watching!.resumeRequired;
      step.watching!.resumeRequired = false;
      try {
        await this.deps.persist?.();
      } catch (error) {
        if (wasResumeRequired === undefined) delete step.watching!.resumeRequired;
        else step.watching!.resumeRequired = wasResumeRequired;
        throw error;
      }
    });
    this.deps.publish();
  }

  async cleanupStep(run: FlowspaceRun, step: RunStep): Promise<void> {
    for (const watch of this.deps.state.watches) {
      if (watch.watcherRunId !== run.id || watch.watcherStepId !== step.id) continue;
      if (["active", "ready_to_wake", "triggered", "timeout"].includes(watch.state)) watch.state = "cancelled";
      this.clear(watch.id);
    }
    if (step.watching) {
      step.watching.watchIds = [];
      delete step.watching.pendingWakeup;
      delete step.watching.resumeRequired;
    }
    await this.deps.persist?.();
  }

  async resumePending(run: FlowspaceRun): Promise<void> {
    await this.deps.scheduler.transact(async () => {
      if (run.state === "paused") return;
      for (const step of run.steps) {
        const pending = step.watching?.pendingWakeup;
        if (!pending || step.watching?.resumeRequired) continue;
        const watch = this.deps.state.watches.find((candidate) => candidate.id === pending.watchId);
        if (!watch) continue;
        await this.triggerWakeup(watch, pending.reason, pending.payload);
      }
      await this.deps.persist?.();
    });
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}

export type { CanvasAgentRole };
