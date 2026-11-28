import { nodeFaces, nodeCapabilities } from "./nodes/policy.ts";
import type {
  ContextSnapshot,
  ContinuationEdge,
  EventEdge,
  FlowNode,
  FlowspaceRun,
  FlowToken,
  RunStep,
} from "../types.ts";
import { isContainer } from "./containers.ts";
import { uid } from "./document.ts";
import { activeEdges, isWithinHardBoundary } from "./graph.ts";

export { isWithinHardBoundary };
import { isExecutable } from "./nodes/registry.ts";
import { isActiveStep as activeStep, type RuntimeAdapter } from "./schedulerTypes.ts";

export function consumeToken(token: FlowToken): void {
  if (token.consumed) return;
  token.consumed = true;
  token.consumedAt = Date.now();
}

export function markTokenReady(
  run: FlowspaceRun,
  token: FlowToken,
  at = Date.now(),
): void {
  token.readyAt = at;
  if (token.fanoutBatchId) {
    token.readyOrder = run.fanoutReadyOrder = (run.fanoutReadyOrder ?? 0) + 1;
  }
}

export function addNoteOnce(run: FlowspaceRun, note: string): void {
  if (!run.notes.includes(note)) run.notes.push(note);
}

/** Active outlet IDs, retaining the implicit out route of legacy steps. */
export function stepRoutes(step: Pick<RunStep, "route" | "routes">): readonly string[] {
  return step.routes ?? [step.route ?? "out"];
}

/** A failed producer is settled when its error branch has a concrete delivery. */
export function errorIsRouted(run: FlowspaceRun, step: RunStep): boolean {
  return stepRoutes(step).includes("error") && run.tokens.some(
    (token) => token.stepId === step.id && !token.skip,
  );
}

export function hasAgentErrorOutlet(run: FlowspaceRun, nodeId: string): boolean {
  return activeEdges(run.graph.edges).some((edge) => {
    if (edge.source !== nodeId || edge.sourcePort !== "error") return false;
    const target = run.graph.nodes.find((node) => node.id === edge.target);
    return !!target && target.runMode !== "off" &&
      (isExecutable(target) || isContainer(target)) && isWithinHardBoundary(run, target.id);
  });
}

export function edgeFires(
  run: FlowspaceRun,
  edge: ContinuationEdge,
  step: RunStep,
  selected: boolean,
): boolean {
  const logic = edge.logic;
  const routed = logic?.negate ? !selected : selected;
  if (!routed) return false;
  if (step.iteration < (logic?.fromRound ?? 0)) return false;
  return (
    logic?.maxTimes === undefined ||
    run.tokens.filter((token) => token.edgeId === edge.id && !token.skip)
      .length < logic.maxTimes
  );
}

export function pushToken(
  run: FlowspaceRun,
  edge: ContinuationEdge | EventEdge,
  step: RunStep,
  target: FlowNode,
  source: ContextSnapshot | undefined,
  planGate: boolean,
  armDelay: (run: FlowspaceRun, token: FlowToken) => void,
  origin: Pick<FlowToken, "streamFrom" | "fanoutBatchId" | "deliveryFace"> = { streamFrom: step.streamFrom, fanoutBatchId: step.fanoutBatchId },
): void {
  const now = Date.now();
  if (!isWithinHardBoundary(run, target.id)) {
    addNoteOnce(run, `已截断越过操作员硬边界的投递：${target.title}`);
    const ignored: FlowToken = {
      id: uid(),
      edgeId: edge.id,
      stepId: step.id,
      source: source ?? {
        id: uid(),
        kind: "text",
        sourceNodeId: edge.source,
        text: "",
        title: "",
        capturedAt: now,
      },
      ...(source ? {} : { skip: true }),
      createdAt: now,
      ready: false,
      consumed: true,
      consumedAt: now,
      boundary: false,
      dismissed: true,
    };
    run.tokens.push(ignored);
    return;
  }
  // A5: reaching the selection/group/partial run.scope boundary ends cleanly with a note instead of parking.
  if (run.scope && !run.scope.includes(target.id)) {
    if (source) {
      addNoteOnce(run, `在 ${target.title} 处到达范围边界，可从这里继续`);
    }
    const stopped: FlowToken = {
      id: uid(),
      edgeId: edge.id,
      stepId: step.id,
      source: source ?? {
        id: uid(),
        kind: "text",
        sourceNodeId: edge.source,
        text: "",
        title: "",
        capturedAt: now,
      },
      ...(source ? {} : { skip: true }),
      createdAt: now,
      ready: false,
      consumed: true,
      consumedAt: now,
      boundary: false,
      dismissed: true,
    };
    run.tokens.push(stopped);
    return;
  }
  const edgeConfirm = edge.kind === "continuation" && edge.trigger === "confirm";
  const needsRelease =
    !!source &&
    (planGate ||
      edgeConfirm ||
      target.runMode === "confirm");
  const delayMs = edge.kind === "continuation" ? edge.logic?.delayMs : undefined;
  const delayUntil =
    source && delayMs ? now + delayMs : undefined;
  const ready = !needsRelease && delayUntil === undefined;
  const token: FlowToken = {
    id: uid(),
    edgeId: edge.id,
    stepId: step.id,
    ...(edge.kind === "continuation" && edge.emitMode === "stream" && nodeCapabilities(target).acceptsStream && nodeFaces(target).includes("stream")
      ? { deliveryFace: origin.deliveryFace?.face === "stream" ? origin.deliveryFace : { face: "stream" as const, done: true, index: run.tokens.filter(t => t.stepId === step.id && t.edgeId === edge.id && !t.skip).length } }
      : nodeFaces(target).includes("write") && isContainer(target) ? { deliveryFace: { face: "write" as const, operation: edge.kind === "continuation" ? edge.delivery?.mode : undefined } } : {}),
    ...(origin.streamFrom ? { streamFrom: origin.streamFrom } : {}),
    ...(origin.fanoutBatchId &&
    (target.generatedBy || target.flowType === "flowspace/merge-sort")
      ? { fanoutBatchId: origin.fanoutBatchId }
      : {}),
    source: source ?? {
      id: uid(),
      kind: "text",
      sourceNodeId: edge.source,
      text: "",
      title: "",
      capturedAt: now,
    },
    ...(source ? {} : { skip: true }),
    ...(source && planGate ? { planGate: true } : {}),
    ...(needsRelease ? { needsRelease: true } : {}),
    createdAt: now,
    delayUntil,
    readyAt: ready ? now : delayUntil,
    boundary: false,
    ready,
    consumed: false,
    dismissed: false,
  };
  if (ready) {
    markTokenReady(
      run,
      token,
      token.fanoutBatchId && step.endedAt ? step.endedAt : now,
    );
  }
  run.tokens.push(token);
  if (delayUntil !== undefined) armDelay(run, token);
}

/**
 * Capture upstream snapshots at exact `seq` and route tokens across outgoing active
 * edges, respecting `off` stops, `singleNodeOnly` mode, `scope` boundaries,
 * `confirm` gates, and `R2` Plan gates.
 */
export async function emitDownstreamTokens(
  runtime: RuntimeAdapter,
  armDelay: (run: FlowspaceRun, token: FlowToken) => void,
  run: FlowspaceRun,
  step: RunStep,
  sourceNode: FlowNode,
  sessionId: string | undefined,
  seq: number | undefined,
  output: string,
  planGateActive: boolean,
  forwarded?: ContextSnapshot,
  omit?: Set<string>,
): Promise<void> {
  // A3: "only" runs record results normally without advancing any downstream tokens.
  const outgoing = activeEdges(run.graph.edges).filter(
    (edge) => edge.source === sourceNode.id && canAdvanceOnly(run,edge),
  );
  if (planGateActive && outgoing.length) {
    addNoteOnce(
      run,
      `${sourceNode.title}：Plan 模式尚未退出计划态，已暂停自动接续等待确认计划`,
    );
  }
  for (const edge of outgoing) {
    if (omit?.has(edge.id)) continue;
    const target = run.graph.nodes.find((node) => node.id === edge.target);
    if (
      !target ||
      target.runMode === "off" ||
      (!isExecutable(target) && !isContainer(target))
    ) {
      continue;
    }
    const portId = edge.sourcePort ?? "out";
    const selected = stepRoutes(step).includes(portId);
    const agentError = sourceNode.kind === "agent" && stepRoutes(step).includes("error");
    const errorOutlet = sourceNode.kind === "agent" && portId === "error";
    // Agent errors are exclusive: even a negated ordinary edge must receive skip.
    const fires = step.state !== "skipped" && (agentError
      ? errorOutlet && edgeFires(run, edge, step, true)
      : !errorOutlet && edgeFires(run, edge, step, selected));
    try {
      const source = fires
        ? (step.portOutputs?.[portId] ?? forwarded ??
          (await runtime.capture({ ...sourceNode, sessionId }, edge.mode, seq, output)))
        : undefined;
      pushToken(run, edge, step, target, source, planGateActive, armDelay);
    } catch (error) {
      run.notes.push(`${sourceNode.title} → ${target.title}: ${String(error)}`);
      run.state = "error";
    }
  }
}

export function forwardThroughBypass(
  run: FlowspaceRun,
  node: FlowNode,
  token: FlowToken,
  step: RunStep,
  cycleEdges: Set<string>,
  armDelay: (run: FlowspaceRun, token: FlowToken) => void,
): void {
  addNoteOnce(run, `${node.title}：已旁路透传上游上下文`);
  for (const edge of activeEdges(run.graph.edges).filter(
    (candidate) => candidate.source === node.id && canAdvanceOnly(run,candidate),
  )) {
    const target = run.graph.nodes.find((entry) => entry.id === edge.target);
    if (!target || target.runMode === "off" ||
        (!isExecutable(target) && !isContainer(target))) {
      continue;
    }
    // A bypass cycle cannot generate additional copies of the same originating delivery.
    const fires = !token.skip && edgeFires(run, edge, step, true);
    if (
      cycleEdges.has(edge.id) &&
      run.tokens.some(
        (seen) =>
          seen.edgeId === edge.id &&
          seen.stepId === step.id &&
          Boolean(seen.skip) === !fires,
      )
    ) {
      continue;
    }
    pushToken(
      run,
      edge,
      step,
      target,
      fires ? token.source : undefined,
      false,
      armDelay,
      token,
    );
  }
}

export function hasDurableWait(run: FlowspaceRun): boolean {
  return (
    !!run.pendingEvents?.length ||
    !!run.fanouts?.some(
      (batch) =>
        !batch.mergeStepId ||
        batch.lanes.some(
          (lane) => lane.state === "queued" || lane.state === "running",
        ),
    ) ||
    run.steps.some((step) => step.state === "awaiting") ||
    run.steps.some((step) => Boolean(step.watching?.pendingWakeup)) ||
    run.tokens.some(
      (token) =>
        !token.consumed && !token.dismissed && token.delayUntil !== undefined,
    )
  );
}

export function settleRun(run: FlowspaceRun): void {
  for (const step of run.steps) {
    if (step.state === "completed" && stepRoutes(step).includes("error") && step.error) {
      step.state = "error";
    }
  }
  if (["paused", "cancelled", "interrupted"].includes(run.state)) return;
  if (run.steps.some((s) => s.state === "awaiting")) {
    run.state = "waiting";
  } else if (run.steps.some(activeStep)) {
    run.state = "running";
  } else if (
    run.tokens.some(
      (t) => !t.skip && !t.consumed && !t.dismissed && !t.ready,
    )
  ) {
    run.state = "waiting";
  } else if (
    run.pendingEvents?.length ||
    run.fanouts?.some((batch) =>
      batch.lanes.some((lane) => lane.state === "queued"),
    )
  ) {
    run.state = "waiting";
  } else if (
    run.steps.some((step) => {
      if (step.emission?.reminderStepId) return false;
      if (
        step.itemKey &&
        run.fanouts?.some(
          (batch) =>
            batch.id === step.fanoutBatchId &&
            batch.mergeStepId &&
            batch.lanes.some(
              (lane) => lane.item.key === step.itemKey && lane.adopted === false,
            ),
        )
      ) {
        return false;
      }
      if (["error", "aborted"].includes(step.state) && errorIsRouted(run, step)) return false;
      return ["error", "aborted", "interrupted"].includes(step.state);
    }) ||
    run.state === "error"
  ) {
    run.state = "error";
  } else if (
    run.tokens.some((t) => !t.skip && !t.consumed && !t.dismissed)
  ) {
    run.state = "error";
    addNoteOnce(
      run,
      "接续无法汇合：有分支被跳过或未产生本轮结果。可从目标节点手动继续。",
    );
  } else {
    run.state = "completed";
  }
}
import { canAdvanceOnly } from "./graph.ts";
