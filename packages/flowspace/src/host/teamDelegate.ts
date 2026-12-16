import type { Agent, AgentOptions } from "@deepseek-ai/dsh-agent";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-tools";
import { z } from "zod";
import type { TeamModel, TeamSlot } from "../types.ts";
import type { TeamSessionRecord } from "./storage.ts";

export const teamDelegateName = "team_delegate";
const inputSchema = z.object({ slot: z.string().min(1), task: z.string().trim().min(1) });

export function teamAgentOptions(model: TeamModel) {
  return { ...model, reasoningEffort: model.reasoningEffort as AgentOptions["reasoningEffort"] };
}

/** Each slot with its role and effective model; a draft role that follows the lead may not have one yet. */
export function rosterSlots<R extends { id: string; model?: TeamModel }>(roster: { roles: readonly R[]; team: { slots: readonly TeamSlot[] } }) {
  return roster.team.slots.map((slot) => {
    const role: R = roster.roles.find((role) => role.id === slot.roleId)!;
    const model: TeamModel | R["model"] = slot.model ?? role.model;
    return { ...slot, role, model, maxInstances: slot.maxInstances ?? 1 };
  });
}

type Delegation = TeamSessionRecord["delegations"][number];

/**
 * The member was delegated under the slot's current role revision and model.
 * Members from an earlier configuration keep theirs and hold no seat.
 */
export function holdsSeat(slot: { roleId: string; role: { revision: number }; model: TeamModel }, child: Delegation): boolean {
  return child.roleId === slot.roleId && child.roleRevision === slot.role.revision &&
    child.model.provider === slot.model.provider && child.model.model === slot.model.model &&
    child.model.reasoningEffort === slot.model.reasoningEffort;
}

/**
 * The slot a member fills in the current roster: the role node it was delegated
 * through (inline roles carry it in their id), else the library slot by name and role.
 * Slot names freed by a removed role node can be reused, so they never decide alone.
 */
export function slotOf<T extends TeamSlot>(slots: readonly T[], child: Delegation): T | undefined {
  const nodeId = child.nodeId ?? (child.roleId.startsWith("canvas-") ? child.roleId.slice("canvas-".length) : undefined);
  return nodeId
    ? slots.find((slot) => slot.nodeId === nodeId)
    : slots.find((slot) => !slot.nodeId && slot.slotId === child.slotId && slot.roleId === child.roleId);
}

/**
 * Members numbered per slot in delegation order (1-based, so names read "审校员 1"),
 * and whether each was delegated under an earlier configuration of its slot.
 */
export function memberSeats<T extends TeamSlot & { role: { revision: number }; model: TeamModel }>(
  slots: readonly T[], delegations: readonly Delegation[],
) {
  const counts = new Map<string, number>();
  const seats = new Map<string, { ordinal: number; stale: boolean }>();
  for (const child of delegations) {
    const slot = slotOf(slots, child);
    if (!slot) continue;
    const ordinal = (counts.get(slot.slotId) ?? 0) + 1;
    counts.set(slot.slotId, ordinal);
    seats.set(child.sessionId, { ordinal, stale: !holdsSeat(slot, child) });
  }
  return seats;
}

export function planDelegation(record: TeamSessionRecord, args: unknown, names: Set<string>) {
  const { slot: slotId, task } = inputSchema.parse(args);
  const slots = rosterSlots(record.roster);
  const slot = slots.find((slot) => slot.slotId === slotId);
  if (!slot) throw new Error(`Unknown team slot "${slotId}". Use a slot ID from <team-brief>.`);
  const count = record.delegations.filter((child) => slotOf(slots, child)?.slotId === slotId && holdsSeat(slot, child)).length;
  if (count >= slot.maxInstances) {
    throw new Error(`Slot "${slotId}" reached its ${slot.maxInstances}-member limit. Use send_message to reuse a member.`);
  }
  let name = slotId;
  for (let index = 2; names.has(name); index++) {
    const suffix = `-${index}`;
    name = slotId.slice(0, 32 - suffix.length) + suffix;
  }
  const persona = [slot.role.description, slot.role.persona].filter(Boolean).join("\n");
  return { slot, name, prompt: `<role-persona>\n${persona}\n</role-persona>\n\n${task}` };
}

interface DelegatedMember {
  name: string;
  label: string;
  model: string;
}

export function registerTeamDelegate(
  ctx: Context,
  isLead: (sessionId: string) => boolean,
  delegate: (agent: Agent, args: unknown, signal: AbortSignal) => Promise<DelegatedMember>,
) {
  return ctx.tools.register({
    name: teamDelegateName,
    description: "Start a FlowSpace team member in a slot from <team-brief>. FlowSpace assigns the role and model. Returns the member name immediately. Use send_message to reuse a member. The native runtime delivers results to the lead.",
    parameters: {
      type: "object",
      properties: { slot: { type: "string" }, task: { type: "string" } },
      required: ["slot", "task"],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: "object",
        properties: { name: { type: "string" }, label: { type: "string" }, model: { type: "string" } },
        required: ["name", "label", "model"],
        additionalProperties: false,
      },
      render: (_args, value) => [{
        type: "text",
        text: JSON.stringify({ name: (value as unknown as DelegatedMember).name }),
      }],
      presentationMeta: (_args, value) => value,
    },
    presentResult: (_args, result) => {
      const meta = result.meta as unknown as DelegatedMember | undefined;
      return result.isError || !meta ? undefined : {
        card: "generic",
        title: `派给 ${meta.label} · ${meta.model}`,
      };
    },
    async execute(args, exec) {
      if (!exec.agent) throw new Error("team_delegate requires a calling team lead.");
      return delegate(exec.agent, args, exec.signal);
    },
  }, { when: ({ agent }) => isLead(agent.id) });
}
