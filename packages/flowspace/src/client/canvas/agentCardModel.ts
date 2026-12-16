/**
 * Pure view model for the full Agent card (docs/node-cards/agent.md §4.3–4.5): what each slot item
 * says about itself, which references ride with the next message, how the assembly is grouped and
 * what every round received and returned. Rendering stays in AgentNodeBody; nothing here runs work.
 */
import type { AgentReferenceSlot } from "../../sdk/index.ts";
import type { ContinuationEdge, FlowEdge, FlowNode, FlowspaceRun, RunStep } from "../../types.ts";
import { isMessageSlot, type ExpandedAgentReference } from "../../core/agentSlots.ts";
import { containerPermission } from "../../core/containers.ts";
import { hasSideEffects } from "../../core/nodes/policy.ts";
import { capsuleStateOf } from "../geometry.ts";
import { slotReferenceRestricted } from "./agentSlotLayout.ts";

/** One state word on a slot item; `key` is an i18n key, `tone` colours only the text. */
export interface SlotWord {
  key: string;
  params?: Record<string, string | number>;
  tone?: "warn" | "danger";
}

export type AssemblyGroupId = "setup" | "reference" | "ability";

/** Standing configuration, in card order. Message slots ride with the next message instead. */
export const agentAssemblyGroups: readonly { id: AssemblyGroupId; slots: readonly AgentReferenceSlot[] }[] = [
  { id: "setup", slots: ["identity", "skill"] },
  { id: "reference", slots: ["context"] },
  { id: "ability", slots: ["tool", "check"] },
];

/** An item at or above this many prompt tokens names its own size; the total stays in the section title. */
export const HEAVY_SLOT_TOKENS = 2000;

/** Prompt size judged by length, for text the Host has not counted. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

export function formatTokenCount(count: number): string {
  if (count < 1000) return String(Math.max(0, Math.round(count)));
  const value = count / 1000;
  return `${value < 10 ? value.toFixed(1).replace(/\.0$/, "") : Math.round(value)}k`;
}

export function isFrozenReference(edge: FlowEdge): boolean {
  return edge.kind === "reference" && (edge.snapshotText !== undefined || edge.snapshotContent !== undefined);
}

export interface SlotWordContext {
  agent: FlowNode;
  sourceVersions?: Record<string, string>;
  /** Title of the loadout the item was inherited from. */
  viaTitle?: string;
  needsRepair?: boolean;
  tokens?: number;
}

/** The words written after a slot item's name, most important first (agent.md §4.3 table). */
export function slotItemWords(reference: ExpandedAgentReference, context: SlotWordContext): SlotWord[] {
  const { edge, slot, source } = reference;
  const words: SlotWord[] = [];
  if (context.needsRepair) words.push({ key: "agent_card_word_repair", tone: "danger" });
  const restricted = slotReferenceRestricted(reference);
  if (isMessageSlot(slot)) {
    if (restricted) words.push({ key: "agent_card_word_restricted", tone: "warn" });
    const state = capsuleStateOf(edge, context.sourceVersions);
    if (state === "always") words.push({ key: "agent_card_word_always" });
    else if (state === "updated") words.push({ key: "agent_card_word_updated" });
  } else if (slot === "identity") {
    words.push({ key: `agent_card_word_identity_${context.agent.identityMode ?? "append"}` });
  } else if (slot === "context") {
    words.push({ key: edge.slotPin === "turn" ? "agent_card_word_turn" : "agent_card_word_live" });
  } else if (slot === "tool") {
    if (restricted) words.push({ key: "agent_card_word_restricted", tone: "warn" });
    else {
      const writes = edge.permission ? edge.permission !== "read" : hasSideEffects(source);
      words.push({ key: writes ? "agent_card_word_read_write" : "agent_card_word_read_only" });
    }
    if (edge.ask) words.push({ key: "agent_card_word_ask" });
  } else if (slot === "check") {
    words.push({ key: "agent_card_word_rounds", params: { count: Math.max(1, Math.min(5, context.agent.maxCheckRounds ?? 2)) } });
  }
  const access = slot === "tool" ? "read" : containerPermission(source, edge);
  if (access !== "read") {
    words.push({ key: edge.ask ? "agent_card_word_edit_ask" : access === "edit" ? "agent_card_word_edit" : "flow_permission_advance" });
  }
  if (isFrozenReference(edge)) words.push({ key: "agent_card_word_snapshot" });
  if (context.viaTitle) words.push({ key: "agent_card_word_from", params: { title: context.viaTitle } });
  if ((context.tokens ?? 0) >= HEAVY_SLOT_TOKENS) {
    words.push({ key: "agent_card_word_tokens", params: { count: formatTokenCount(context.tokens!) } });
  }
  return words;
}

export interface ContinuationAttachment {
  edgeId: string;
  sourceId: string;
  mode: ContinuationEdge["mode"];
}

export interface TaskAttachments {
  /** Message-slot references that go out with the next message, from ▶ or the chat box alike. */
  pending: ExpandedAgentReference[];
  /** Already delivered and not due again; folded into a single "sent N". */
  sent: ExpandedAgentReference[];
  /** What an upstream continuation attaches; it only rides along when that wire fires. */
  continuation: ContinuationAttachment[];
}

export function taskAttachments(
  references: readonly ExpandedAgentReference[],
  incoming: readonly FlowEdge[],
  sourceVersions?: Record<string, string>,
): TaskAttachments {
  const pending: ExpandedAgentReference[] = [];
  const sent: ExpandedAgentReference[] = [];
  for (const reference of references) {
    if (!isMessageSlot(reference.slot)) continue;
    (capsuleStateOf(reference.edge, sourceVersions) === "sent" ? sent : pending).push(reference);
  }
  const continuation = incoming.filter((edge): edge is ContinuationEdge => edge.kind === "continuation")
    .map(edge => ({ edgeId: edge.id, sourceId: edge.source, mode: edge.mode }));
  return { pending, sent, continuation };
}

export type RoundTrigger =
  | { kind: "upstream"; nodeIds: string[] }
  | { kind: "card" | "chat" | "director" | "trigger" };

export interface AgentRound {
  step: RunStep;
  trigger: RoundTrigger;
  tokens?: number;
  /** The task this round sent differs from the task on the card now. */
  outdatedTask: boolean;
}

/** Newest round first. A round is one scheduler step of this agent; its trigger comes from the run. */
export function agentRounds(steps: readonly RunStep[], runs: readonly FlowspaceRun[], currentTask: string): AgentRound[] {
  const runOf = new Map<string, FlowspaceRun>();
  const nodeOfStep = new Map<string, string>();
  for (const run of runs) for (const step of run.steps) { runOf.set(step.id, run); nodeOfStep.set(step.id, step.nodeId); }
  const task = currentTask.trim();
  return [...steps].reverse().map(step => {
    const run = runOf.get(step.id);
    const upstream = [...new Set((step.upstreamStepIds ?? []).flatMap(id => nodeOfStep.get(id) ?? []))];
    const trigger: RoundTrigger = upstream.length ? { kind: "upstream", nodeIds: upstream }
      : run?.spawnedBy ? { kind: "director" }
      : run?.origin === "chat" ? { kind: "chat" }
      : run?.origin === "trigger" ? { kind: "trigger" }
      : { kind: "card" };
    const sentTask = step.task.trim();
    const tokens = step.telemetry ? (step.telemetry.inputTokens || 0) + (step.telemetry.outputTokens || 0) : undefined;
    return {
      step,
      trigger,
      ...(tokens ? { tokens } : {}),
      outdatedTask: trigger.kind !== "chat" && !!sentTask && !!task && sentTask !== task,
    };
  });
}

/** ▶ sends the task itself; the chat draft stays in the composer (agent.md §4.1). */
export function agentTaskLaunch(node: FlowNode, kind: "single" | "only"): { kind: "single" | "only"; nodeIds: string[]; inputText?: string } {
  const task = node.kind === "agent" ? node.instruction.trim() : "";
  return { kind, nodeIds: [node.id], ...(task ? { inputText: node.instruction } : {}) };
}
