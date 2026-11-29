import { tFor } from "../core/i18n.ts";
import { isExecutable } from "../core/nodes/registry.ts";
import { isTriggerNode, nodeCapabilities } from "../core/nodes/policy.ts";
import type {
  FlowNode,
  FlowspaceDocument,
  FlowspaceRun,
  GraphDiagnostic,
  NodeExplanation,
  NodeExplanationReason,
  NodeExplanationSummary,
  PendingItem,
  PendingItemAction,
  RunStep,
  TriggerStatus,
} from "../types.ts";

export interface NativePendingInteraction {
  id: string;
  sessionId: string;
  kind: string;
  detail: string;
  createdAt: number;
}
export interface PendingMessage {
  id: string;
  linkId: string;
  fromNodeId: string;
  nodeId: string;
  preview: string;
  reason?: string;
  createdAt: number;
}
export interface PendingTrigger {
  nodeId: string;
  eventId: string;
  summary: string;
  at: number;
  count: number;
}
export interface PendingItemSources {
  document: FlowspaceDocument;
  runs: readonly FlowspaceRun[];
  native: readonly NativePendingInteraction[];
  messages: readonly PendingMessage[];
  triggers: readonly PendingTrigger[];
  triggerStatuses: readonly TriggerStatus[];
}

function humanKind(node: FlowNode, step: RunStep): Extract<PendingItem, { kind: "human" }>["humanKind"] {
  return step.human?.humanKind ?? nodeCapabilities(node).humanKind ?? (step.human?.fields?.length ? "form" : "approval");
}

function tokenActions(gate: Extract<PendingItem, { kind: "token" }>["gate"]): PendingItemAction[] {
  if (gate === "loop-cap") {
    return [
      { id: "extend", label: "extendLoopOne", icon: "loopPlus", primary: true, mode: "direct" },
      { id: "dismiss", label: "dismiss", mode: "direct" },
    ];
  }
  return [
    { id: "release", label: "release", icon: "play", primary: true, mode: "direct" },
    { id: "dismiss", label: "dismiss", mode: "direct" },
  ];
}

function optionLabelKey(option: string): string {
  switch (option) {
    case "execute": return "flow_exec_now";
    case "skip": return "flow_exec_skip";
    case "reject": return "flow_exec_reject";
    case "retry": return "flow_exec_retry";
    default: return option;
  }
}

function humanStepActions(
  kind: "check" | "execution-approval" | "human",
  hKind: Extract<PendingItem, { kind: "human" }>["humanKind"] | undefined,
  step: RunStep,
): PendingItemAction[] {
  if (kind === "check") {
    return [
      { id: "proceed", label: "agent_checks_proceed", primary: true, mode: "direct" },
      { id: "retry", label: "agent_checks_retry_action", mode: "direct" },
      { id: "error", label: "agent_checks_error_action", mode: "direct" },
    ];
  }
  if (kind === "execution-approval") {
    const opts = step.human?.options ?? [];
    if (opts.length) {
      return opts.map((opt) => ({
        id: opt,
        label: optionLabelKey(opt),
        primary: opt === "execute",
        mode: step.human?.fields?.length ? "human-input" : "direct",
      }));
    }
    return [
      { id: "execute", label: "flow_exec_now", primary: true, mode: "direct" },
      { id: "reject", label: "flow_exec_reject", mode: "direct" },
    ];
  }
  if ((hKind === "select" || hKind === "approval") && step.human?.options?.length && !step.human?.fields?.length) {
    return step.human.options.map((opt, index) => ({
      id: opt,
      label: optionLabelKey(opt),
      primary: index === 0,
      mode: "direct",
    }));
  }
  return (step.human?.options ?? ["out"]).map(option => ({
    id: option, label: option === "out" ? "flow_human_submit" : optionLabelKey(option),
    primary: option === "out", mode: "human-input",
  }));
}

/** Read-only derivation at the snapshot boundary. Runtime owners still authorize every action. */
export function derivePendingItems(input: PendingItemSources): PendingItem[] {
  const items: PendingItem[] = [];
  const nodes = new Map(input.document.nodes.filter(node => !node.removed).map(node => [node.id, node]));
  for (const run of input.runs) {
    const graphNodes = new Map(run.graph.nodes.map(node => [node.id, node]));
    // Missing structured output can be resubmitted even after an error/completed run.
    if (!["cancelled", "interrupted", "paused"].includes(run.state)) for (const step of run.steps) {
      if (!step.emission?.missing || step.emission.reminderStepId) continue;
      const node = graphNodes.get(step.nodeId);
      if (node) items.push({
        id: `emission:${run.id}:${step.id}`, kind: "emission", runId: run.id, stepId: step.id,
        nodeId: node.id, title: node.title, detail: step.error ?? step.task, createdAt: step.createdAt,
        actions: [{ id: "remind", label: "flow_emit_remind", icon: "refresh", primary: true, mode: "direct" }],
      });
    }
    if (!["running", "waiting", "paused"].includes(run.state)) continue;
    const edges = new Map(run.graph.edges.map(edge => [edge.id, edge]));
    if (run.budgetPause) {
      const pause = run.budgetPause;
      const nodeId = pause.nodeId ?? run.roots[0] ?? run.participants[0] ?? "";
      items.push({
        id: `budget:${run.id}`, kind: "budget", runId: run.id, nodeId,
        title: graphNodes.get(nodeId)?.title ?? run.title, detail: `${pause.dimension}: ${pause.value} / ${pause.limit}`,
        createdAt: pause.at, dimension: pause.dimension, value: pause.value, limit: pause.limit,
        actions: [{ id: "resume", label: "resume", icon: "play", primary: true, mode: "direct" }],
      });
    }
    for (const step of run.steps) {
      if (step.state !== "awaiting") continue;
      const node = graphNodes.get(step.nodeId);
      if (!node) continue;
      const base = {
        id: `step:${run.id}:${step.id}`, nodeId: node.id, title: node.title,
        detail: step.human?.question ?? step.watching?.summary ?? step.task,
        createdAt: step.createdAt, runId: run.id, stepId: step.id,
      };
      if (step.checkLimitReached && step.human) {
        items.push({ ...base, kind: "check", actions: humanStepActions("check", undefined, step) });
      } else if (step.human?.operation) {
        items.push({ ...base, kind: "execution-approval", actions: humanStepActions("execution-approval", undefined, step) });
      } else if (step.human) {
        const hk = humanKind(node, step);
        items.push({ ...base, kind: "human", humanKind: hk, actions: humanStepActions("human", hk, step) });
      } else if (step.debug && !(run.budgetPause && step.debug.reason === "budget")) {
        items.push({
          ...base, kind: "debug", reason: step.debug.reason,
          actions: [
            { id: "continue", label: "flow_bp_continue", icon: "play", primary: true, mode: "debug-input" },
            { id: "step", label: "flow_bp_step", mode: "debug-input" },
            { id: "skip", label: "flow_bp_skip", mode: "direct" },
          ],
        });
      } else if (step.watching?.resumeRequired) {
        items.push({
          ...base, kind: "watch",
          actions: [{ id: "resume", label: "ctrl_resume_watch", icon: "refresh", primary: true, mode: "direct" }],
        });
      }
    }
    for (const token of run.tokens) {
      if (token.ready || token.consumed || token.dismissed || token.boundary || (token.delayUntil !== undefined && !token.needsRelease)) continue;
      const edge = edges.get(token.edgeId), node = edge && graphNodes.get(edge.target);
      if (!edge || !node) continue;
      const gate = token.loopCapReached ? "loop-cap" : token.planGate ? "plan" : "confirmation";
      items.push({
        id: `token:${run.id}:${token.id}`, kind: "token", nodeId: node.id,
        title: `${token.source.title} → ${node.title}`, detail: token.source.text, createdAt: token.createdAt,
        runId: run.id, tokenId: token.id, edgeId: edge.id, sourceNodeId: edge.source,
        gate,
        actions: tokenActions(gate),
      });
    }
  }
  for (const pending of input.native) {
    const node = input.document.nodes.find(node => !node.removed && node.sessionId === pending.sessionId);
    if (!node) continue;
    items.push({
      id: `native:${pending.sessionId}:${pending.id}`, kind: "native-approval", nodeId: node.id,
      title: node.title, detail: pending.detail, createdAt: pending.createdAt,
      sessionId: pending.sessionId, interactionKind: pending.kind,
      actions: [{ id: "open", label: "openApprovalTab", icon: "chat", primary: true, mode: "open-chat" }],
    });
  }
  for (const message of input.messages) {
    const node = nodes.get(message.nodeId), link = input.document.messageLinks?.find(link => link.id === message.linkId);
    if (!node || !link || !nodes.has(message.fromNodeId)) continue;
    items.push({
      id: `message:${message.id}`, kind: "message", nodeId: node.id, title: node.title,
      detail: message.preview, reason: message.reason, createdAt: message.createdAt,
      messageId: message.id, linkId: message.linkId, fromNodeId: message.fromNodeId,
      actions: [
        { id: "release", label: "message_release", icon: "play", primary: true, mode: "direct" },
        { id: "discard", label: "message_discard", mode: "direct" },
      ],
    });
  }
  for (const trigger of input.triggers) {
    const node = nodes.get(trigger.nodeId);
    if (!node || !trigger.count) continue;
    const status = input.triggerStatuses.find(status => status.id === node.id);
    items.push({
      id: `trigger:${node.id}:${trigger.eventId}`, kind: "trigger", nodeId: node.id,
      title: node.title, detail: [status?.error ?? status?.pausedReason, trigger.summary].filter(Boolean).join("\n"),
      createdAt: trigger.at, eventId: trigger.eventId, queuedCount: trigger.count,
      actions: [
        { id: "drain", label: "trigger_drain", icon: "play", primary: true, mode: "direct" },
        { id: "skip", label: "trigger_skip", mode: "direct" },
      ],
    });
  }
  return items.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

function reasonText(key: string, textValues?: Record<string, string | number>) {
  const textKey = "explain_reason_" + key;
  return { summary: tFor("zh", textKey, textValues), textKey, ...(textValues ? { textValues } : {}) };
}

function pendingItemToReason(item: PendingItem): NodeExplanationReason {
  switch (item.kind) {
    case "token":
      if (item.gate === "loop-cap") {
        return { code: "loop_cap", ...reasonText("loop_cap"), detail: item.title, severity: "waiting", edgeId: item.edgeId, runId: item.runId, pendingItemId: item.id };
      }
      if (item.gate === "plan") {
        return { code: "plan_gate", ...reasonText("plan_wait"), detail: item.title, severity: "waiting", edgeId: item.edgeId, runId: item.runId, pendingItemId: item.id };
      }
      return { code: "edge_confirm", ...reasonText("edge_wait"), detail: item.title, severity: "waiting", edgeId: item.edgeId, runId: item.runId, pendingItemId: item.id };
    case "human":
      return { code: "human_wait", ...reasonText("human_wait"), detail: item.detail, severity: "waiting", runId: item.runId, pendingItemId: item.id };
    case "execution-approval":
      return { code: "execution_approval", ...reasonText("execution_approval"), detail: item.detail, severity: "waiting", runId: item.runId, pendingItemId: item.id };
    case "check":
      return { code: "check_limit", ...reasonText("check_limit"), severity: "waiting", runId: item.runId, pendingItemId: item.id };
    case "debug":
      return { code: "breakpoint", ...reasonText("breakpoint"), severity: "waiting", runId: item.runId, pendingItemId: item.id };
    case "budget":
      return { code: "budget", ...reasonText("budget", { detail: item.detail }), severity: "blocked", runId: item.runId, pendingItemId: item.id };
    case "watch":
      return { code: "watch_wait", ...reasonText("watch_wait"), severity: "waiting", runId: item.runId, pendingItemId: item.id };
    case "native-approval":
      return { code: "native_approval", ...reasonText("native_approval"), detail: item.detail, severity: "waiting", pendingItemId: item.id };
    case "emission":
      return { code: "emission_missing", ...reasonText("emission_missing"), severity: "error", runId: item.runId, pendingItemId: item.id };
    case "message":
      return { code: "message_wait", ...reasonText("message_wait"), detail: item.detail, severity: "waiting", pendingItemId: item.id };
    case "trigger":
      return { code: "trigger_wait", ...reasonText("trigger_wait", { count: item.queuedCount }), detail: item.detail, severity: "waiting", pendingItemId: item.id };
  }
}

const SURFACE_CODES = new Set<NodeExplanationReason["code"]>([
  "missing_pack",
  "graph_diagnostic",
  "loop_cap",
  "plan_gate",
  "edge_confirm",
  "human_wait",
  "execution_approval",
  "check_limit",
  "breakpoint",
  "budget",
  "watch_wait",
  "native_approval",
  "emission_missing",
  "message_wait",
  "trigger_wait",
  "run_mode_off",
  "run_mode_bypass",
  "waiting_inputs",
  "upstream_error",
  "upstream_skipped",
  "out_of_scope",
  "trigger_disabled",
  "automatic_triggers_off",
]);

function explainNodeWithItems(
  sources: PendingItemSources,
  nodeId: string,
  allPending: readonly PendingItem[],
  diagnostics: readonly GraphDiagnostic[] = [],
): NodeExplanation {
  const doc = sources.document;
  const node = doc.nodes.find((n) => n.id === nodeId && !n.removed) ?? sources.runs.findLast(run => run.graph.compositeOwners?.[nodeId])?.graph.nodes.find(n => n.id === nodeId);
  if (!node) return { nodeId, state: "idle", reasons: [] };

  const reasons: NodeExplanationReason[] = [];
  const seen = new Set<string>();
  const push = (reason: NodeExplanationReason) => {
    const key = `${reason.code}:${reason.pendingItemId ?? ""}:${reason.edgeId ?? ""}:${reason.summary}:${reason.detail ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    reasons.push(reason);
  };

  // 1. Graph diagnostics on this node or its connected edges
  const touchedEdgeIds = new Set(
    doc.edges.filter((e) => e.source === nodeId || e.target === nodeId).map((e) => e.id),
  );
  for (const diag of diagnostics) {
    if (diag.nodeId === nodeId || (diag.edgeId && touchedEdgeIds.has(diag.edgeId))) {
      push({
        code: diag.code === "flow_missing_pack" ? "missing_pack" : "graph_diagnostic",
        ...reasonText(diag.code === "flow_missing_pack" ? "missing_pack" : "graph_diagnostic", { type: node.flowType ?? "" }),
        detail: diag.message,
        severity: "error",
        ...(diag.edgeId ? { edgeId: diag.edgeId } : {}),
      });
    }
  }

  // 2. Live pending items (shared directly with derivePendingItems)
  for (const item of allPending) {
    if (item.nodeId === nodeId || ("runId" in item && sources.runs.find(r => r.id === item.runId)?.graph.compositeOwners?.[item.nodeId]?.instanceId === nodeId)) push(pendingItemToReason(item));
  }

  // 3. Node runMode
  if (isExecutable(node)) {
    if (node.runMode === "off") {
      push({ code: "run_mode_off", ...reasonText("run_mode_off"), severity: "blocked" });
    } else if (node.runMode === "bypass") {
      push({ code: "run_mode_bypass", ...reasonText("run_mode_bypass"), severity: "info" });
    } else if (node.runMode === "confirm" && !reasons.some((r) => r.code === "edge_confirm")) {
      push({ code: "run_mode_confirm", ...reasonText("run_mode_confirm"), severity: "info" });
    }
  }

  // 4. Active / latest run state
  const activeRun = [...sources.runs].toReversed().find(
    (r) => ["running", "waiting", "paused"].includes(r.state) && r.graph.nodes.some((n) => n.id === nodeId),
  );
  const latestRun = activeRun ?? [...sources.runs].toReversed().find(
    (r) => r.graph.nodes.some((n) => n.id === nodeId),
  );
  const latestStep = latestRun ? [...latestRun.steps].toReversed().find((s) => s.nodeId === nodeId) : undefined;

  if (latestRun) {
    const boundaryNote = latestRun.notes.findLast((note) => note.includes(`在 ${node.title} 处到达范围边界`));
    if (boundaryNote) {
      push({ code: "out_of_scope", ...reasonText("out_of_scope", { title: node.title }), severity: "info", runId: latestRun.id });
    } else {
      const boundary = latestRun.hardBoundaryScope ?? latestRun.scope;
      if (boundary && !boundary.includes(nodeId)) {
        const reachedFromUpstream = latestRun.graph.edges.some(
          (e) =>
            e.kind === "continuation" &&
            e.target === nodeId &&
            latestRun.steps.some((s) => s.nodeId === e.source && s.state === "completed"),
        );
        if (reachedFromUpstream) {
          push({
            code: "out_of_scope",
            ...reasonText("out_of_scope", { title: node.title }),
            severity: "info",
            runId: latestRun.id,
          });
        }
      }
    }
    if (latestStep?.state === "skipped" && latestStep.error) {
      push({ code: "rerun_unchanged", ...reasonText("rerun_skipped"), detail: latestStep.error, severity: "info", runId: latestRun.id });
    }
  }

  if (activeRun && isExecutable(node) && node.runMode !== "off") {
    const incomingCont = activeRun.graph.edges.filter(
      (e) => e.kind === "continuation" && e.target === nodeId,
    );
    const hasActiveStep = activeRun.steps.some(
      (s) => s.nodeId === nodeId && ["queued", "running", "awaiting"].includes(s.state),
    );
    if (incomingCont.length > 0 && !hasActiveStep) {
      const receivedEdgeIds = new Set(
        activeRun.tokens.filter((t) => !t.dismissed && !t.consumed).map((t) => t.edgeId),
      );
      const missingEdges = incomingCont.filter((e) => !receivedEdgeIds.has(e.id));
      if (missingEdges.length > 0 && (receivedEdgeIds.size > 0 || activeRun.participants.includes(nodeId))) {
        const errorNames: string[] = [];
        const skippedNames: string[] = [];
        const pendingNames: string[] = [];
        for (const edge of missingEdges) {
          const srcNode = activeRun.graph.nodes.find((n) => n.id === edge.source);
          if (!srcNode || srcNode.runMode === "off") continue;
          const srcStep = [...activeRun.steps].toReversed().find((s) => s.nodeId === srcNode.id);
          if (srcStep && (srcStep.state === "error" || srcStep.state === "aborted" || srcStep.state === "interrupted")) {
            errorNames.push(srcNode.title);
          } else if (srcStep?.state === "skipped") {
            skippedNames.push(srcNode.title);
          } else if (!srcStep || ["queued", "running", "awaiting"].includes(srcStep.state)) {
            pendingNames.push(srcNode.title);
          }
        }
        if (errorNames.length) {
          push({ code: "upstream_error", ...reasonText("upstream_error", { names: [...new Set(errorNames)].join(", ") }), severity: "error", runId: activeRun.id });
        }
        if (skippedNames.length) {
          push({ code: "upstream_skipped", ...reasonText("upstream_skipped", { names: [...new Set(skippedNames)].join(", ") }), severity: "blocked", runId: activeRun.id });
        }
        if (pendingNames.length) {
          push({ code: "waiting_inputs", ...reasonText("waiting_inputs", { names: [...new Set(pendingNames)].join(", ") }), severity: "waiting", runId: activeRun.id });
        }
      }
    }
  }

  // 5. Trigger node status
  if (isTriggerNode(node)) {
    if (!node.trigger?.enabled) {
      push({ code: "trigger_disabled", ...reasonText("trigger_disabled"), severity: "blocked" });
    } else if (!doc.settings.automaticTriggers) {
      push({ code: "automatic_triggers_off", ...reasonText("automatic_triggers_off"), severity: "blocked" });
    }
  }

  // 6. Incoming confirmation wire + Agent settings explanations
  const confirmEdges = doc.edges.filter(
    (e) => e.kind === "continuation" && e.target === nodeId && e.trigger === "confirm",
  );
  if (confirmEdges.length && !reasons.some((r) => r.code === "edge_confirm" || r.code === "run_mode_confirm")) {
    push({ code: "edge_confirm", ...reasonText("edge_confirm"), severity: "info", edgeId: confirmEdges[0].id });
  }

  if (node.kind === "agent") {
    if (node.planMode && !reasons.some((r) => r.code === "plan_gate")) {
      push({ code: "plan_gate", ...reasonText("plan_gate"), severity: "info" });
    }
    const nativeEnabled =
      node.nativeTrigger === "enabled" ||
      (node.nativeTrigger === "inherit" && doc.settings.nativeChatTriggers);
    if (!nativeEnabled) {
      push({ code: "native_chat_triggers_off", ...reasonText("native_chat_triggers_off"), severity: "info" });
    }
    const hasIncomingCont = doc.edges.some((e) => e.kind === "continuation" && e.target === nodeId);
    if (!node.instruction.trim() && !node.draft.trim() && !hasIncomingCont && node.canvasRole !== "director") {
      push({ code: "no_prompt", ...reasonText("no_prompt"), severity: "info" });
    }
    if (node.lastSubmittedTask && (node.rerun ?? "change") !== "always" && !reasons.some((r) => r.code === "rerun_unchanged")) {
      push({
        code: "rerun_unchanged",
        ...reasonText(node.rerun === "update" ? "rerun_update" : "rerun_change"),
        severity: "info",
      });
    }
  }

  let state: NodeExplanation["state"] = "idle";
  if (node.runMode === "off") state = "off";
  else if (node.runMode === "bypass") state = "bypass";
  else if (latestStep?.state === "running" || latestStep?.state === "queued" || latestStep?.state === "settling") state = "running";
  else if (reasons.some((r) => r.severity === "error") || latestStep?.state === "error") state = "error";
  else if (reasons.some((r) => r.severity === "waiting")) state = "waiting";
  else if (reasons.some((r) => r.severity === "blocked")) state = "blocked";

  const headline = reasons[0]?.summary;
  return { nodeId, state, ...(headline ? { headline } : {}), reasons };
}

export function explainNode(
  sources: PendingItemSources,
  nodeId: string,
  diagnostics: readonly GraphDiagnostic[] = [],
): NodeExplanation {
  return explainNodeWithItems(sources, nodeId, derivePendingItems(sources), diagnostics);
}

export function deriveNodeExplanations(
  sources: PendingItemSources,
  diagnostics: readonly GraphDiagnostic[] = [],
): Record<string, NodeExplanationSummary> {
  const allPending = derivePendingItems(sources);
  const out: Record<string, NodeExplanationSummary> = {};
  for (const node of sources.document.nodes) {
    if (node.removed || (!isExecutable(node) && !allPending.some((p) => p.nodeId === node.id))) continue;
    const explanation = explainNodeWithItems(sources, node.id, allPending, diagnostics);
    const primary = explanation.reasons.find(
      (r) =>
        SURFACE_CODES.has(r.code) &&
        // Only surface edge_confirm/plan_gate on card summary when actively waiting (pending item)
        ((r.code !== "edge_confirm" && r.code !== "plan_gate") || r.severity === "waiting"),
    );
    if (primary) {
      out[node.id] = { headline: primary.summary, textKey: primary.textKey, textValues: primary.textValues, count: explanation.reasons.length, severity: primary.severity };
    }
  }
  return out;
}
