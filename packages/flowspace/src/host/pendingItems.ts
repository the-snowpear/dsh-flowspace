import type { FlowNode, FlowspaceDocument, FlowspaceRun, PendingItem, RunStep, TriggerStatus } from "../types.ts";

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
  if (node.flowType === "flowspace/human-score") return "score";
  if (node.flowType === "flowspace/human-review") return "review";
  if (node.flowType === "flowspace/human-choice") return "select";
  if (step.human?.fields?.length) return "form";
  return "approval";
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
      if (node) items.push({ id: `emission:${run.id}:${step.id}`, kind: "emission", runId: run.id, stepId: step.id,
        nodeId: node.id, title: node.title, detail: step.error ?? step.task, createdAt: step.createdAt });
    }
    if (!["running", "waiting", "paused"].includes(run.state)) continue;
    const edges = new Map(run.graph.edges.map(edge => [edge.id, edge]));
    if (run.budgetPause) {
      const pause = run.budgetPause;
      const nodeId = pause.nodeId ?? run.roots[0] ?? run.participants[0] ?? "";
      items.push({ id: `budget:${run.id}`, kind: "budget", runId: run.id, nodeId,
        title: graphNodes.get(nodeId)?.title ?? run.title, detail: `${pause.dimension}: ${pause.value} / ${pause.limit}`,
        createdAt: pause.at, dimension: pause.dimension, value: pause.value, limit: pause.limit });
    }
    for (const step of run.steps) {
      if (step.state !== "awaiting") continue;
      const node = graphNodes.get(step.nodeId);
      if (!node) continue;
      const base = { id: `step:${run.id}:${step.id}`, nodeId: node.id, title: node.title,
        detail: step.human?.question ?? step.watching?.summary ?? step.task,
        createdAt: step.createdAt, runId: run.id, stepId: step.id };
      if (step.checkLimitReached && step.human) items.push({ ...base, kind: "check" });
      else if (step.human?.operation) items.push({ ...base, kind: "execution-approval" });
      else if (step.human) items.push({ ...base, kind: "human", humanKind: humanKind(node, step) });
      else if (step.debug && !(run.budgetPause && step.debug.reason === "budget"))
        items.push({ ...base, kind: "debug", reason: step.debug.reason });
      else if (step.watching?.resumeRequired) items.push({ ...base, kind: "watch" });
    }
    for (const token of run.tokens) {
      if (token.ready || token.consumed || token.dismissed || (token.delayUntil !== undefined && !token.needsRelease)) continue;
      const edge = edges.get(token.edgeId), node = edge && graphNodes.get(edge.target);
      if (!edge || !node) continue;
      items.push({ id: `token:${run.id}:${token.id}`, kind: "token", nodeId: node.id,
        title: `${token.source.title} → ${node.title}`, detail: token.source.text, createdAt: token.createdAt,
        runId: run.id, tokenId: token.id, edgeId: edge.id, sourceNodeId: edge.source,
        gate: token.loopCapReached ? "loop-cap" : token.boundary ? "boundary" : token.planGate ? "plan" : "confirmation" });
    }
  }
  for (const pending of input.native) {
    const node = input.document.nodes.find(node => !node.removed && node.sessionId === pending.sessionId);
    if (!node) continue;
    items.push({ id: `native:${pending.sessionId}:${pending.id}`, kind: "native-approval", nodeId: node.id,
      title: node.title, detail: pending.detail, createdAt: pending.createdAt,
      sessionId: pending.sessionId, interactionKind: pending.kind });
  }
  for (const message of input.messages) {
    const node = nodes.get(message.nodeId), link = input.document.messageLinks?.find(link => link.id === message.linkId);
    if (!node || !link || !nodes.has(message.fromNodeId)) continue;
    items.push({ id: `message:${message.id}`, kind: "message", nodeId: node.id, title: node.title,
      detail: message.preview, reason: message.reason, createdAt: message.createdAt,
      messageId: message.id, linkId: message.linkId, fromNodeId: message.fromNodeId });
  }
  for (const trigger of input.triggers) {
    const node = nodes.get(trigger.nodeId);
    if (!node || !trigger.count) continue;
    const status = input.triggerStatuses.find(status => status.id === node.id);
    items.push({ id: `trigger:${node.id}:${trigger.eventId}`, kind: "trigger", nodeId: node.id,
      title: node.title, detail: [status?.error ?? status?.pausedReason, trigger.summary].filter(Boolean).join("\n"),
      createdAt: trigger.at, eventId: trigger.eventId, queuedCount: trigger.count });
  }
  return items.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}
