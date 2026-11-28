import type {
  ContextSnapshot,
  EventEdge,
  FlowEvent,
  FlowEventKind,
  FlowNode,
  FlowspaceRun,
  FlowToken,
  JsonObject,
  RunStep,
} from "../types.ts";
import { isStreamingEvent } from "./eventPolicy.ts";
import { inheritTaint } from "./untrusted.ts";
import { uid } from "./document.ts";
import { isWithinHardBoundary, reachable } from "./graph.ts";
import { snapshotWithContent } from "./nodes/input.ts";
import { consumeToken, pushToken } from "./schedulerTokens.ts";
import type { RuntimeAdapter, SchedulerStore } from "./schedulerTypes.ts";

export interface EventRouterHost {
  runtime: RuntimeAdapter;
  store: SchedulerStore;
  schedule: (id: string, deadline: number, action: () => Promise<void>) => void;
  armDelay: (run: FlowspaceRun, token: FlowToken) => void;
  advance: (run: FlowspaceRun) => Promise<void>;
  settle: (run: FlowspaceRun) => void;
  enqueueEventTarget: (
    run: FlowspaceRun,
    nodeId: string,
    sources: ContextSnapshot[],
    origin: Pick<RunStep, "upstreamStepIds" | "sourcePorts">,
  ) => Promise<void>;
}

/**
 * Routes subscribed events within one Run with cooldown batching and maxTimes limits.
 */
export class EventRouter {
  constructor(private readonly host: EventRouterHost) {}

  async recordStatus(
    run: FlowspaceRun,
    step: RunStep,
    kind: FlowEventKind,
    summary?: string,
    reason?: string,
    seq?: number,
  ): Promise<void> {
    const edges = run.graph.edges.filter(
      (edge): edge is EventEdge => edge.kind === "event" && edge.source === step.nodeId,
    );
    if (!edges.length && ["tool", "output", "usage"].includes(kind)) return;
    const event: FlowEvent = inheritTaint({
      id: uid(),
      nodeId: step.nodeId,
      stepId: step.id,
      at: Date.now(),
      round: step.iteration,
      kind,
      summary: summary?.slice(0, 512),
      reason,
      sessionId: step.sessionId,
      seq: seq ?? step.endSeq,
      telemetry: step.telemetry && { ...step.telemetry },
    }, step, step.sources, step.portOutputs && Object.values(step.portOutputs));
    (run.events ??= []).push(event);
    for (const edge of edges) {
      const policy = edge.event;
      const streaming = isStreamingEvent(kind);
      if (
        !(policy?.kinds ?? ["done", "error"]).includes(kind) ||
        (policy?.reasons?.length && (!reason || !policy.reasons.includes(reason)))
      ) {
        continue;
      }
      const prior = run.tokens.filter(
        (token) => token.edgeId === edge.id && !token.skip,
      );
      if (prior.length >= (policy?.maxTimes ?? Infinity)) continue;
      const dueAt = (prior.at(-1)?.createdAt ?? 0) + (policy?.cooldownMs ?? 0);
      const pending = run.pendingEvents?.find(
        (batch) =>
          batch.edgeId === edge.id &&
          batch.event.kind === kind &&
          batch.event.stepId === step.id,
      );
      if (streaming && (pending || dueAt > event.at)) {
        const batch = pending ?? {
          edgeId: edge.id,
          event,
          content: "",
          dueAt,
        };
        if (!pending) (run.pendingEvents ??= []).push(batch);
        batch.event = event;
        batch.content +=
          (batch.content && kind !== "output" ? "\n" : "") + (summary ?? "");
        this.armEvent(run, batch);
      } else if (dueAt <= event.at) {
        await this.sendEvent(run, edge, event, summary);
      }
    }
  }

  async sendEvent(
    run: FlowspaceRun,
    edge: EventEdge,
    event: FlowEvent,
    content?: string,
  ): Promise<void> {
    const origin = run.graph.nodes.find((node) => node.id === event.nodeId);
    if (!canAdvanceOnly(run,edge)) return;
    const target = run.graph.nodes.find((node) => node.id === edge.target);
    const step = run.steps.find((s) => s.id === event.stepId);
    if (
      !origin ||
      !step ||
      !target ||
      target.runMode === "off" ||
      target.runMode === "bypass" ||
      !isWithinHardBoundary(run, edge.target) ||
      !isWithinHardBoundary(run, edge.source)
    ) {
      if (!isWithinHardBoundary(run, edge.target)) {
        run.tokens.push({
          id: uid(),
          edgeId: edge.id,
          stepId: event.stepId,
          source: snapshotWithContent(origin ?? target ?? { id: edge.source, title: "" }, { dataType: "text", value: "" }),
          createdAt: Date.now(),
          ready: false,
          consumed: true,
          consumedAt: Date.now(),
          boundary: false,
          dismissed: true,
        });
      }
      return;
    }
    const value = JSON.parse(
      JSON.stringify({
        ...event,
        ...(edge.event?.full || isStreamingEvent(event.kind)
          ? { content }
          : {}),
      }),
    ) as JsonObject;
    const snapshot = inheritTaint({
      ...snapshotWithContent(origin, { dataType: "record", value }),
      seq: event.seq,
      sourceSessionId: event.sessionId,
    }, event, step, step.sources, step.portOutputs && Object.values(step.portOutputs));
    const frozen =
      (await this.host.runtime.freezeContent?.(
        snapshot,
        run.listLimit,
        event.sessionId,
      )) ?? snapshot;
    const reachableTargets = reachable(
      [target.id],
      run.graph.edges.filter((link) =>
        isWithinHardBoundary(run, link.source) && isWithinHardBoundary(run, link.target)),
      run.graph.nodes,
    );
    run.participants = [...new Set([...run.participants, ...reachableTargets])];
    pushToken(run, edge, step, target, frozen, false, this.host.armDelay);
  }

  armEvent(
    run: FlowspaceRun,
    batch: NonNullable<FlowspaceRun["pendingEvents"]>[number],
  ): void {
    const timer = `event:${run.id}:${batch.edgeId}:${batch.event.stepId}:${batch.event.kind}`;
    this.host.schedule(timer, batch.dueAt, async () => {
      if (
        !run.pendingEvents?.includes(batch) ||
        ["cancelled", "interrupted", "error"].includes(run.state)
      ) {
        return;
      }
      const edge = run.graph.edges.find((e): e is EventEdge => e.kind === "event" && e.id === batch.edgeId);
      const prior = run.tokens.filter(
        (token) => token.edgeId === batch.edgeId && !token.skip,
      );
      const dueAt =
        (prior.at(-1)?.createdAt ?? 0) + (edge?.event?.cooldownMs ?? 0);
      if (dueAt > Date.now()) {
        batch.dueAt = dueAt;
        this.armEvent(run, batch);
        return;
      }
      run.pendingEvents = run.pendingEvents.filter((other) => other !== batch);
      if (edge && prior.length < (edge.event?.maxTimes ?? Infinity)) {
        await this.sendEvent(run, edge, batch.event, batch.content);
      }
      await this.host.advance(run);
      this.host.settle(run);
      await this.host.store.changed();
    });
  }

  async deliverEvents(run: FlowspaceRun, budgetOnly = false): Promise<void> {
    const edges = new Map(
      run.graph.edges
        .filter((edge): edge is EventEdge => edge.kind === "event")
        .map((edge) => [edge.id, edge]),
    );
    for (const token of run.tokens) {
      const edge = edges.get(token.edgeId);
      if (!edge || token.consumed || !token.ready || token.dismissed) continue;
      const target = run.graph.nodes.find((node) => node.id === edge.target);
      if (!isWithinHardBoundary(run, edge.target) ||
          target?.runMode === "off" ||
          target?.runMode === "bypass") {
        token.dismissed = true;
        consumeToken(token);
        continue;
      }
      if (
        budgetOnly &&
        (!edge.event?.kinds.includes("budget") ||
          run.graph.nodes.find((node) => node.id === edge.target)?.flowType !==
            "flowspace/notice")
      ) {
        continue;
      }
      consumeToken(token);
      if (!token.skip) {
        await this.host.enqueueEventTarget(run, edge.target, [token.source], {
          upstreamStepIds: [token.stepId],
          sourcePorts: [edge.targetPort ?? "in"],
        });
      }
    }
  }
}

export function isStreamingOutputObserved(
  owner: { run: FlowspaceRun; step: RunStep } | undefined,
): boolean {
  return !!owner?.run.graph.edges.some(
    (edge) =>
      edge.kind === "event" &&
      edge.source === owner.step.nodeId &&
      edge.event?.kinds.includes("output"),
  );
}

export function isNativeEventSubscribed(
  owner: { run: FlowspaceRun; step: RunStep } | undefined,
  kind: "tool" | "output" | "usage",
): boolean {
  return !!owner?.run.graph.edges.some(
    (edge) =>
      edge.kind === "event" &&
      edge.source === owner.step.nodeId &&
      edge.event?.kinds.includes(kind),
  );
}

export type EventNode = FlowNode;
import { canAdvanceOnly } from "./graph.ts";
