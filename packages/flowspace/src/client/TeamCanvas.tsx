import { useMemo, useState, type CSSProperties } from "react";
import type { CanvasTeamConfig, FlowNode, FlowspaceSnapshot, TeamMemberView, TeamModelRoute, TeamSlotView, TeamTaskView } from "../types.ts";
import { buildCrew, memberName, memberTask, relativeTime, roleSeats } from "./teamCrew.ts";
import type { ChildCard } from "./childTree.ts";
import { useModelRoutes } from "./hooks/useModelRoutes.ts";
import { ModelChip, ModelSelect, TeamAvatar, hueStyle } from "./TeamControls.tsx";
import { Icon } from "./icons.tsx";
import { t } from "./i18n.ts";

export { useModelRoutes };

type Pt = { x: number; y: number };

/* ---------- Cross-highlight: one role lights its card, wire and rows ---------- */

function markStaff(id: string | undefined, on: boolean) {
  if (!id) return;
  for (const element of Array.from(document.querySelectorAll<HTMLElement | SVGElement>(`[data-staff-id="${CSS.escape(id)}"]`))) {
    if (on) element.setAttribute("data-staff-hot", "");
    else element.removeAttribute("data-staff-hot");
  }
}

export function staffHover(id: string | undefined) {
  return {
    onPointerEnter: () => markStaff(id, true),
    onPointerLeave: () => markStaff(id, false),
  };
}

/* ---------- Seats: one row per member a slot may hold ---------- */

/**
 * A slot's seats, as `roleSeats` orders them: members in seats, open seats,
 * then members kept from an earlier configuration. Role cards and the lead's
 * Crew tab share these rows.
 */
export function SeatList({ seats, slots, tasks, max = 3, onOpen }: {
  seats: readonly (TeamMemberView | undefined)[];
  slots: readonly TeamSlotView[];
  tasks: readonly TeamTaskView[];
  max?: number;
  /** Opens the team room on a member, or on the whole team. */
  onOpen: (sessionId?: string) => void;
}) {
  const shown = seats.slice(0, max);
  const hidden = seats.slice(max);
  const members = hidden.filter((seat) => seat).length;
  return (
    <ul className="fs-seats">
      {shown.map((member, index) => {
        if (!member) {
          return (
            <li key={`open-${index}`} className="fs-seat is-open">
              <i className="fs-seat-dot" aria-hidden="true" />
              <span className="fs-seat-name">{t("roleSeatOpen")}</span>
              <span className="fs-seat-what">{t("roleSeatOpenHint")}</span>
            </li>
          );
        }
        const running = member.activity === "running";
        const task = running ? memberTask(member, tasks) : undefined;
        return (
          <li key={member.sessionId}>
            <button type="button" className="fs-seat" data-running={running || undefined} data-stale={member.stale || undefined}
              title={member.name} onClick={() => onOpen(member.sessionId)}>
              <i className="fs-seat-dot" aria-hidden="true" />
              <span className="fs-seat-name user-content">{memberName(member, slots)}</span>
              <span className="fs-seat-what user-content">
                {running ? [t("roleWorking"), task?.subject].filter(Boolean).join(" · ") : t("teamIdle")}
              </span>
              {member.stale && <span className="fs-seat-tag" title={t("roleStaleHint")}>{t("roleStale")}</span>}
              <Icon name="chev" />
            </button>
          </li>
        );
      })}
      {hidden.length > 0 && (
        <li>
          <button type="button" className="fs-seat-more" onClick={() => onOpen()}>
            {members ? t("roleMoreMembers", { count: members }) : t("roleMoreOpen", { count: hidden.length })}
          </button>
        </li>
      )}
    </ul>
  );
}

/* ---------- Crew tab inside a team lead's card ---------- */

/**
 * The lead's settings, the slots its library blueprint brings (canvas roles
 * show their members on their own cards), and what the team is busy with.
 */
export function CrewFrame({ node, nodes, snapshot, status, routes, onEditTeam, onOpen }: {
  node: FlowNode;
  nodes: readonly FlowNode[];
  snapshot: FlowspaceSnapshot | null;
  status: string;
  routes: TeamModelRoute[];
  onEditTeam: (config: CanvasTeamConfig) => void;
  /** Open the team room, optionally focused on one crew row. */
  onOpen: (rowId?: string) => void;
}) {
  const crew = useMemo(() => buildCrew(node, snapshot, status, nodes), [node, snapshot, status, nodes]);
  const { rows, messages, tasks, slots } = crew;
  const runtime = node.sessionId ? snapshot?.teams?.[node.sessionId] : undefined;
  const [settings, setSettings] = useState(false);
  // Library teams carry their own lead; an agent that took role nodes keeps optional settings.
  const config = node.teamRef ? undefined : node.teamConfig ?? { persona: "", norms: "" };
  const library = slots.filter((slot) => !slot.nodeId);
  const members = rows.filter((row) => row.kind === "member");
  const working = members.filter((row) => row.tone === "running").length;
  const last = messages.at(-1);
  const done = tasks.filter((task) => task.status === "completed").length;
  const active = tasks.filter((task) => task.status === "in_progress").length;

  return (
    <div className="node-scroll fs-crew">
      {config && (
        <div className="fs-crew-settings" data-open={settings || undefined}>
          <button type="button" className="fs-crew-settings-toggle" aria-expanded={settings}
            onClick={() => setSettings((open) => !open)}>
            <Icon name="lead" /><span>{t("teamLeadSettings")}</span>
            {config.model?.model ? <ModelChip model={config.model} quiet /> : <small>{t("teamLeadModelDefault")}</small>}
            <Icon name="chev" />
          </button>
          <div className="fs-crew-settings-body" {...(!settings ? { inert: "" } : {})}>
            <div>
              <ModelSelect label={t("teamRoleModel")} value={config.model} routes={routes}
                allowEmpty={t("teamLeadModelDefault")} placeholder={t("teamLeadModelDefault")}
                onChange={(model) => onEditTeam({ ...config, model })} />
              <label className="fs-crew-field"><span>{t("teamLeadPersona")}</span>
                <textarea rows={3} value={config.persona} placeholder={t("teamLeadPersonaPlaceholder")} spellCheck={false}
                  onChange={(event) => onEditTeam({ ...config, persona: event.target.value })} /></label>
              <label className="fs-crew-field"><span>{t("teamNorms")}</span>
                <textarea rows={2} value={config.norms} placeholder={t("teamNormsPlaceholder")} spellCheck={false}
                  onChange={(event) => onEditTeam({ ...config, norms: event.target.value })} /></label>
            </div>
          </div>
        </div>
      )}

      {library.map((slot) => (
        <section key={slot.slotId} className="fs-crew-slot" style={hueStyle(slot.model.model ? slot.model : undefined)}>
          <header>
            <TeamAvatar label={slot.label} seed={slot.slotId} model={slot.model.model ? slot.model : undefined} size="xs" />
            <strong className="user-content">{slot.label}</strong>
            <small>{[slot.model.model, t("teamInstanceLimit", { count: slot.maxInstances })].filter(Boolean).join(" · ")}</small>
          </header>
          {runtime && (
            <SeatList seats={roleSeats(runtime.members.filter((member) => member.slotId === slot.slotId), slot.maxInstances)}
              slots={runtime.slots} tasks={tasks} onOpen={onOpen} />
          )}
        </section>
      ))}

      {slots.length ? (
        <p className="fs-crew-summary">
          <span>{members.length ? t("teamMemberCountLine", { count: members.length, running: working }) : t("teamNoMembersYet")}</span>
          {last && <span>{t("teamMessagesLine", { count: messages.length, time: relativeTime(last.at, Date.now()) })}</span>}
        </p>
      ) : <p className="fs-crew-empty">{t("teamNoSlotsYet")}</p>}

      <footer className="fs-crew-foot">
        <span className="fs-crew-taskbar" aria-label={t("teamTasksLine", { done, total: tasks.length })}>
          <i style={{ "--done": tasks.length ? done / tasks.length : 0, "--active": tasks.length ? active / tasks.length : 0 } as CSSProperties} />
        </span>
        <small>
          {t("teamTasksLine", { done, total: tasks.length })}
          {active > 0 && <> · {t("teamTasksActive", { count: active })}</>}
        </small>
        <button type="button" className="text-button fs-crew-room" onClick={() => onOpen()}>
          {t("teamOpenRoom")}<Icon name="chev" />
        </button>
      </footer>
    </div>
  );
}

/* ---------- Staffing wires (world space) ---------- */

export interface StaffWire {
  id: string;
  /** Team node's staffing port (bottom centre). */
  from: Pt;
  /** Role node's socket (top centre). */
  to: Pt;
  active: boolean;
}

/* ---------- Native children: plain subagents and members outside the roster (world space) ---------- */

export function ChildCards({ cards, onOpen }: { cards: readonly ChildCard[]; onOpen: (card: ChildCard) => void }) {
  return (
    <>
      {cards.map((card) => (
        <button key={card.id} type="button" className="fs-child-card" data-running={card.running || undefined}
          data-member={card.member || undefined}
          style={{ left: card.box.x, top: card.box.y, width: card.box.w, height: card.box.h, ...hueStyle(card.model) }}
          title={card.member ? `${t("teamOpenMember")} · ${card.name}` : t("openChatView")}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => { event.stopPropagation(); onOpen(card); }}>
          <TeamAvatar label={card.title} seed={card.name} model={card.model} active={card.running} size="sm" />
          <span className="fs-child-copy">
            <strong className="user-content">{card.title}</strong>
            <small>
              {card.member ? t("teamOutsideRoster") : t("subagent")}
              {card.running && <span> · {t("running")}</span>}
              {card.model?.model && <span> · {card.model.model}</span>}
            </small>
          </span>
          <i className="fs-child-dot" aria-hidden="true" />
        </button>
      ))}
    </>
  );
}
