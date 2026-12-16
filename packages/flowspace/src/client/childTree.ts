import type { FlowNode, SubagentBrief, TeamMemberView, TeamModel, TeamRuntimeBrief } from "../types.ts";
import { clearBoxAlong, type Box } from "./geometry.ts";

type Pt = { x: number; y: number };

/**
 * Native children hang from an agent's bottom-centre port, beside its role
 * nodes: plain subagents and team members outside the roster. Members in a
 * slot live on their role node, or for a library slot in the lead's Crew tab.
 * Everything here is runtime state: derived, never saved in the document.
 */

export const CHILD_W = 208;
export const CHILD_H = 56;
export const CHILD_GAP = 16;
/** Drop from a port to the top of its child row. */
export const CHILD_DROP = 64;

export interface ChildCard {
  id: string;
  sessionId: string;
  title: string;
  /** Native name (`tester-2`); sigil seed and instance label. */
  name: string;
  running: boolean;
  model?: TeamModel;
  /** Agent node the card belongs to. */
  agentNodeId: string;
  /** A team member outside the roster, opened in the team room; plain subagents open in chat. */
  member: boolean;
  box: Box;
}

export interface ChildLink {
  id: string;
  from: Pt;
  to: Pt;
  active: boolean;
  /** Agent node whose bottom port anchors this link. */
  sourceNodeId: string;
}

/** Vertical S-curve from a bottom port down to a top socket; `reverse` runs the same curve back up. */
export function staffPath(from: Pt, to: Pt, reverse = false): string {
  const bend = Math.max(36, Math.abs(to.y - from.y) / 2);
  const [a, b, c, d] = [from, { x: from.x, y: from.y + bend }, { x: to.x, y: to.y - bend }, to];
  const [p0, p1, p2, p3] = reverse ? [d, c, b, a] : [a, b, c, d];
  return `M ${p0.x} ${p0.y} C ${p1.x} ${p1.y} ${p2.x} ${p2.y} ${p3.x} ${p3.y}`;
}

export const bottomPort = (box: Box): Pt => ({ x: box.x + box.w / 2, y: box.y + box.h });

/** The children in an agent's own row: plain subagents and team members outside the roster. */
export function rowChildren(sessionId: string, subagents: readonly SubagentBrief[], team: TeamRuntimeBrief | undefined) {
  const members = new Map(team?.members.filter((member) => member.depth === 1).map((member) => [member.sessionId, member]));
  const ids = new Set([...subagents.filter((sub) => sub.parentSessionId === sessionId).map((sub) => sub.sessionId), ...members.keys()]);
  return [...ids].flatMap((id): { sessionId: string; member?: TeamMemberView; sub?: SubagentBrief }[] => {
    const member = members.get(id);
    return member && member.slotId !== null ? [] : [{ sessionId: id, member, sub: subagents.find((sub) => sub.sessionId === id) }];
  });
}

function row(count: number, top: number, left: number): Box[] {
  return Array.from({ length: count }, (_, index) => ({
    x: Math.round(left + index * (CHILD_W + CHILD_GAP)), y: Math.round(top), w: CHILD_W, h: CHILD_H, compact: true,
  }));
}

const rowWidth = (count: number) => count * CHILD_W + Math.max(0, count - 1) * CHILD_GAP;

export function buildChildTree(opts: {
  /** Visible canvas nodes. */
  nodes: readonly FlowNode[];
  box: (node: FlowNode) => Box;
  obstacles?: readonly Box[];
  subagents: readonly SubagentBrief[];
  teams: Record<string, TeamRuntimeBrief> | undefined;
}): { cards: ChildCard[]; links: ChildLink[] } {
  const cards: ChildCard[] = [];
  const links: ChildLink[] = [];
  let occupied: Box[] | undefined;
  function placeRow(count: number, top: number, left: number): Box[] {
    occupied ??= [...opts.nodes.map(opts.box), ...(opts.obstacles ?? [])];
    const slot = clearBoxAlong({ x: Math.round(left), y: Math.round(top), w: rowWidth(count), h: CHILD_H }, occupied, "y", 1, CHILD_GAP);
    slot.y = Math.ceil(slot.y);
    occupied.push(slot);
    return row(count, slot.y, slot.x);
  }

  for (const agent of opts.nodes) {
    if (agent.kind !== "agent" || !agent.sessionId || agent.subAgentsExpanded === false) continue;
    const shown = rowChildren(agent.sessionId, opts.subagents, opts.teams?.[agent.sessionId]);
    if (!shown.length) continue;
    const box = opts.box(agent);
    const port = bottomPort(box);
    // Line up beside the role nodes that hang below this agent, or centre under it.
    const roles = opts.nodes.filter((node) => node.kind === "role" && node.staffOf === agent.id)
      .map(opts.box).filter((role) => role.y > port.y + 16);
    const top = roles.length ? Math.min(...roles.map((role) => role.y)) : port.y + CHILD_DROP;
    const left = roles.length ? Math.max(...roles.map((role) => role.x + role.w)) + 24 : port.x - rowWidth(shown.length) / 2;
    const boxes = placeRow(shown.length, top, left);
    shown.forEach(({ sessionId, member, sub }, index) => {
      const card: ChildCard = member ? {
        id: `child-${sessionId}`, sessionId, title: member.label, name: member.name, running: member.activity === "running",
        agentNodeId: agent.id, member: true, box: boxes[index],
        ...(member.model ? { model: { provider: member.provider ?? "", model: member.model } } : {}),
      } : {
        id: `child-${sessionId}`, sessionId, title: sub?.title ?? sessionId, name: sub?.title ?? sessionId,
        running: !!sub?.running, agentNodeId: agent.id, member: false, box: boxes[index],
      };
      cards.push(card);
      links.push({ id: card.id, from: port, to: { x: card.box.x + CHILD_W / 2, y: card.box.y }, active: card.running, sourceNodeId: agent.id });
    });
  }
  return { cards, links };
}
