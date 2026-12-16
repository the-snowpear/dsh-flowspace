import type { FlowNode, FlowspaceSnapshot, NativeAgentMessage, TeamMemberView, TeamModel, TeamRuntimeBrief, TeamSlotView, TeamTaskView } from "../types.ts";
import type { SigilTone } from "./TeamControls.tsx";
import { t } from "./i18n.ts";
import { inlineRoleDescription, roleLabel, slotIdFor, staffNodes } from "../core/team.ts";

/** One face in the team room: the lead, a member, or a slot nobody fills yet. */
export interface CrewRow {
  id: string;
  kind: "lead" | "member" | "vacant";
  /** A member reads "审校员 1" (see `memberName`). */
  label: string;
  /** Sigil seed: a member's native name (its first instance equals the slot ID). */
  seed: string;
  /** A member's native name, for tooltips and the member's details. */
  instance?: string;
  model?: TeamModel;
  tone: SigilTone;
  group: CrewGroup;
  status: string;
  slotId: string | null;
  slotLabel?: string;
  roleTitle?: string;
  maxInstances?: number;
  outside?: boolean;
  member?: TeamMemberView;
  /** The task this face is working on now. */
  task?: TeamTaskView;
  tasks: { done: number; total: number };
  /** 0–1 share of its tasks that are done; absent without tasks. */
  progress?: number;
  messages: number;
}

export type CrewGroup = "running" | "idle" | "vacant";

export interface CrewMessage {
  id: string;
  from: string;
  to: string;
  text: string;
  at: number;
  seq: number;
  settled: boolean;
}

const memberModel = (member: TeamMemberView): TeamModel | undefined =>
  member.model ? { provider: member.provider ?? "", model: member.model } : undefined;

export function leadTone(status: string): SigilTone {
  if (status === "running" || status === "settling" || status === "queued") return "running";
  if (status === "failed" || status === "error") return "failed";
  return "idle";
}

/**
 * The lead model the next round runs with: the blueprint's or the canvas
 * lead's own, else the model the lead is bound to now. Undefined until known.
 */
export function nextLeadModel(lead: FlowNode, snapshot: FlowspaceSnapshot | null): TeamModel | undefined {
  const blueprint = snapshot?.teamBlueprints?.find((team) => team.id === lead.teamRef?.teamId);
  return blueprint?.lead.model ?? lead.teamConfig?.model ?? (lead.sessionId ? snapshot?.teams?.[lead.sessionId]?.leadModel : undefined);
}

/**
 * Slots the team's next round runs with: the library blueprint's slots, then
 * each wired role node. Mirrors the Host's roster, so a card can tell when an
 * edit still waits for the next round. A model nobody knows yet is empty.
 */
export function draftSlots(node: FlowNode, nodes: readonly FlowNode[], snapshot: FlowspaceSnapshot | null): TeamSlotView[] {
  const roles = snapshot?.roles ?? [];
  const blueprint = snapshot?.teamBlueprints?.find((team) => team.id === node.teamRef?.teamId);
  const leadModel = nextLeadModel(node, snapshot);
  const slots = (blueprint?.slots ?? []).flatMap((slot): TeamSlotView[] => {
    const role = roles.find((role) => role.id === slot.roleId);
    return role ? [{ ...slot, roleTitle: role.title, description: role.description, persona: role.persona,
      model: slot.model ?? role.model, maxInstances: slot.maxInstances ?? 1 }] : [];
  });
  const taken = new Set(slots.map((slot) => slot.slotId));
  for (const staff of staffNodes(nodes, node.id)) {
    const role = staff.roleRef ? roles.find((role) => role.id === staff.roleRef) : undefined;
    const label = roleLabel(staff);
    const slotId = staff.slotId && !taken.has(staff.slotId) ? staff.slotId : slotIdFor(label, taken);
    taken.add(slotId);
    // An inline role without a model of its own follows the lead.
    const model = staff.teamModel ?? role?.model ?? leadModel;
    slots.push({ slotId, label, roleTitle: role?.title ?? label, maxInstances: staff.maxInstances ?? 1, nodeId: staff.id,
      description: role?.description ?? inlineRoleDescription(staff, label), persona: role?.persona ?? staff.text,
      model: model ?? { provider: "", model: "" } });
  }
  return slots;
}

const sameModel = (a: TeamModel, b: TeamModel) =>
  a.provider === b.provider && a.model === b.model && (a.reasoningEffort ?? "") === (b.reasoningEffort ?? "");

/** The next round's slot differs from the one the lead runs with now. */
export function slotChanged(next: TeamSlotView, current: TeamSlotView): boolean {
  return next.label !== current.label || next.description !== current.description || next.persona !== current.persona ||
    next.maxInstances !== current.maxInstances || !sameModel(next.model, current.model);
}

/** "审校员 1": the slot's name and the member's number in it. Members outside the roster keep their native label. */
export function memberName(member: TeamMemberView, slots: readonly TeamSlotView[]): string {
  const slot = member.slotId === null ? undefined : slots.find((slot) => slot.slotId === member.slotId);
  return slot && member.ordinal ? `${slot.label} ${member.ordinal}` : member.label;
}

/** Display names of every member of the running teams, keyed by session. */
export function memberNames(teams: Record<string, TeamRuntimeBrief> | undefined): Map<string, string> {
  return new Map(Object.values(teams ?? {}).flatMap((team) =>
    team.members.map((member) => [member.sessionId, memberName(member, team.slots)] as const)));
}

/**
 * One row per seat of a slot: members that hold one, in delegation order, then
 * empty seats (undefined), then members delegated under an earlier configuration.
 */
export function roleSeats(members: readonly TeamMemberView[], maxInstances: number): (TeamMemberView | undefined)[] {
  const order = (a: TeamMemberView, b: TeamMemberView) => (a.ordinal ?? 0) - (b.ordinal ?? 0);
  const seated = members.filter((member) => !member.stale).sort(order);
  const vacant = Array.from({ length: Math.max(0, maxInstances - seated.length) }, () => undefined);
  return [...seated, ...vacant, ...members.filter((member) => member.stale).sort(order)];
}

/** The task a member works on now, from the team board. */
export function memberTask(member: TeamMemberView, tasks: readonly TeamTaskView[]): TeamTaskView | undefined {
  return tasks.find((task) => task.status === "in_progress" && (task.ownerId === member.sessionId || task.ownerName === member.name));
}

export function buildCrew(node: FlowNode, snapshot: FlowspaceSnapshot | null, status: string,
  nodes: readonly FlowNode[] = snapshot?.document.nodes ?? []) {
  const runtime = node.sessionId ? snapshot?.teams?.[node.sessionId] : undefined;
  const blueprint = snapshot?.teamBlueprints?.find((team) => team.id === node.teamRef?.teamId);
  const leadModel = runtime?.leadModel ?? blueprint?.lead.model ?? node.teamConfig?.model;
  const slots: TeamSlotView[] = runtime?.slots ?? draftSlots(node, nodes, snapshot);
  const members = runtime?.members ?? [];
  const tasks = runtime?.tasks ?? [];
  const leadId = node.sessionId ?? "lead";

  const endpoints = new Set([leadId, ...members.map((member) => member.sessionId)]);
  const messages: CrewMessage[] = (snapshot?.nativeMessages ?? [])
    .filter((message: NativeAgentMessage) => endpoints.has(message.fromSessionId) && endpoints.has(message.toSessionId)
      && message.fromSessionId !== message.toSessionId && message.text.trim())
    .map((message) => ({ id: message.id, from: message.fromSessionId, to: message.toSessionId, text: message.text,
      at: message.time, seq: message.seq, settled: message.kind === "subagent-settled" }))
    .sort((a, b) => a.at - b.at || a.seq - b.seq);
  const talk = new Map<string, number>();
  for (const message of messages) for (const id of [message.from, message.to]) talk.set(id, (talk.get(id) ?? 0) + 1);

  const owned = (id: string, name?: string) => tasks.filter((task) =>
    task.ownerId === id || (name !== undefined && task.ownerName === name) || (id === leadId && task.ownerName === "lead"));
  const taskFacts = (list: TeamTaskView[]) => {
    const done = list.filter((task) => task.status === "completed").length;
    return {
      task: list.find((task) => task.status === "in_progress"),
      tasks: { done, total: list.length },
      ...(list.length ? { progress: done / list.length } : {}),
    };
  };

  const rows: CrewRow[] = [];
  const tone = leadTone(status);
  rows.push({
    id: leadId, kind: "lead", label: t("teamLead"), seed: "lead", model: leadModel, tone,
    group: tone === "running" ? "running" : "idle", status: t(status), slotId: null,
    messages: talk.get(leadId) ?? 0, ...taskFacts(owned(leadId)),
  });
  const memberRow = (member: TeamMemberView, slot: TeamSlotView | undefined): CrewRow => {
    const running = member.activity === "running";
    return {
      id: member.sessionId, kind: "member", label: memberName(member, slots), seed: member.name, instance: member.name,
      model: memberModel(member) ?? slot?.model,
      tone: running ? "running" : "idle", group: running ? "running" : "idle",
      status: t(running ? "running" : "teamIdle"), slotId: member.slotId,
      slotLabel: slot?.label, roleTitle: slot?.roleTitle, maxInstances: slot?.maxInstances,
      outside: member.slotId === null, member, messages: talk.get(member.sessionId) ?? 0,
      ...taskFacts(owned(member.sessionId, member.name)),
    };
  };
  for (const slot of slots) {
    const occupants = members.filter((member) => member.slotId === slot.slotId);
    if (!occupants.length) {
      rows.push({
        id: `vacant:${slot.slotId}`, kind: "vacant", label: slot.label, seed: slot.slotId, model: slot.model,
        tone: "vacant", group: "vacant", status: t("teamVacant"), slotId: slot.slotId, slotLabel: slot.label,
        roleTitle: slot.roleTitle, maxInstances: slot.maxInstances, messages: 0, tasks: { done: 0, total: 0 },
      });
    }
    for (const member of occupants) rows.push(memberRow(member, slot));
  }
  for (const member of members) {
    if (member.slotId === null || !slots.some((slot) => slot.slotId === member.slotId)) rows.push(memberRow(member, undefined));
  }
  return { rows, messages, slots, members, tasks, runtime, blueprint, leadModel, leadId };
}

export function relativeTime(at: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 10) return t("teamJustNow");
  if (seconds < 60) return t("teamSecondsAgo", { count: seconds });
  if (seconds < 3600) return t("teamMinutesAgo", { count: Math.floor(seconds / 60) });
  return t("teamHoursAgo", { count: Math.floor(seconds / 3600) });
}
