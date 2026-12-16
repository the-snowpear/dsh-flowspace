import type { FlowNode, FlowspaceSnapshot, RoleDefinition, TeamMemberView, TeamModel, TeamModelRoute, TeamRuntimeBrief } from "../types.ts";
import { t } from "./i18n.ts";
import { draftSlots, roleSeats, slotChanged } from "./teamCrew.ts";

/** What a role card says about itself (docs/node-cards/role.md 4.4). */
export type RoleState = "loose" | "blocked" | "ready" | "vacant" | "working" | "idle";

/** Why a team cannot start with a role: its library role is gone, or its own model is unavailable. */
export type RoleProblem = "missing" | "model";

export interface RoleCardModel {
  state: RoleState;
  /** Members at work now. */
  working: number;
  problem?: RoleProblem;
  /** The agent the role staffs. */
  lead?: FlowNode;
  runtime?: TeamRuntimeBrief;
  /** The library role the card instantiates. */
  library?: RoleDefinition;
  /** The model members get in this round (the next one before the team runs); undefined while unknown. */
  model?: TeamModel;
  /** An inline role without a model of its own takes the lead's. */
  follows: boolean;
  /** A library role whose model this card replaces. */
  overridden: boolean;
  headcount: number;
  /** One row per seat while the lead runs as a team (see `roleSeats`). */
  seats: (TeamMemberView | undefined)[];
  /** Edits made while the team runs wait for its next round. */
  pending: boolean;
}

const known = (model: TeamModel | undefined) => (model?.model ? model : undefined);

/** Only a model the role picks itself can block it; the lead's own model is the lead's problem. */
export function roleProblem(node: FlowNode, snapshot: FlowspaceSnapshot | null, routes: readonly TeamModelRoute[]): RoleProblem | undefined {
  const library = node.roleRef ? snapshot?.roles?.find((role) => role.id === node.roleRef) : undefined;
  if (node.roleRef && !library) return "missing";
  const own = node.teamModel ?? library?.model;
  const unavailable = !!own && routes.length > 0 && !routes.some((route) => route.provider === own.provider && route.model === own.model);
  return unavailable ? "model" : undefined;
}

export function roleCardModel(node: FlowNode, nodes: readonly FlowNode[], snapshot: FlowspaceSnapshot | null,
  routes: readonly TeamModelRoute[]): RoleCardModel {
  const lead = node.staffOf ? nodes.find((candidate) => candidate.id === node.staffOf && candidate.kind === "agent") : undefined;
  const library = node.roleRef ? snapshot?.roles?.find((role) => role.id === node.roleRef) : undefined;
  const runtime = lead?.sessionId ? snapshot?.teams?.[lead.sessionId] : undefined;
  const next = lead && draftSlots(lead, nodes, snapshot).find((slot) => slot.nodeId === node.id);
  const current = runtime?.slots.find((slot) => slot.nodeId === node.id);
  const members = runtime?.members.filter((member) => member.nodeId === node.id) ?? [];
  const working = members.filter((member) => member.activity === "running").length;
  const problem = roleProblem(node, snapshot, routes);
  const headcount = current?.maxInstances ?? node.maxInstances ?? 1;
  return {
    state: problem ? "blocked" : !lead ? "loose" : !runtime ? "ready" : working ? "working" : members.length ? "idle" : "vacant",
    working, problem, lead, runtime, library,
    model: known(current?.model) ?? known(next?.model) ?? known(node.teamModel ?? library?.model),
    follows: !node.roleRef && !node.teamModel,
    overridden: !!library && !!node.teamModel,
    headcount,
    seats: runtime ? roleSeats(members, headcount) : [],
    pending: !!runtime && !!next && (!current || slotChanged(next, current)),
  };
}

/** The card's state in words; a staffed role whose team has not run says nothing. */
export function roleStateText(model: Pick<RoleCardModel, "state" | "working">): string {
  switch (model.state) {
    case "loose": return t("roleLoose");
    case "blocked": return t("roleBlocked");
    case "working": return t("teamMembersActive", { active: model.working });
    case "idle": return t("teamIdle");
    case "vacant": return t("teamVacant");
    case "ready": return "";
  }
}
