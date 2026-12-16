import { useState } from "react";
import type { FlowNode, FlowspaceDocument, FlowspaceSnapshot, RoleDefinition, TeamModel, TeamModelRoute } from "../../../types.ts";
import { uid } from "../../../core/document.ts";
import { inlineRoleDescription, MAX_ROLE_MEMBERS, MAX_TEAM_SLOTS, SLOT_ID, staffNodes } from "../../../core/team.ts";
import type { CanvasBridge } from "../../bridge.ts";
import { useModelRoutesState } from "../../hooks/useModelRoutes.ts";
import { t } from "../../i18n.ts";
import { Icon } from "../../icons.tsx";
import { roleCardModel, type RoleCardModel } from "../../roleCard.ts";
import { SeatList } from "../../TeamCanvas.tsx";
import { ModelChip, ModelSelect, Stepper } from "../../TeamControls.tsx";
import { memberName, memberTask } from "../../teamCrew.ts";
import type { MenuItem } from "../../ui/ContextMenu.tsx";
import { Select } from "../../ui/Select.tsx";
import { staffRole } from "../canvasGraphOps.ts";
import type { AnchorTarget, CardActionHandlers } from "../canvasTypes.ts";

/* ---------- Actions: source, team and settings (docs/node-cards/role.md 4.6) ---------- */

export type RoleActionDeps = Pick<CardActionHandlers, "edit" | "editNode" | "openAnchoredMenu" | "openTeamLibrary" | "showToast"> & {
  doc: FlowspaceDocument;
  snapshot: FlowspaceSnapshot | null;
  bridge: CanvasBridge;
  reportError: (error: unknown) => void;
};

const firstLine = (text: string) => text.split(/\r?\n/).find((line) => line.trim())?.trim() ?? "";

/** Agents on the canvas the role may join, nearest first; a full team cannot take it. */
function teamChoices(node: FlowNode, deps: RoleActionDeps): MenuItem[] {
  const centre = (other: FlowNode) => Math.hypot(other.x + other.width / 2 - node.x - node.width / 2,
    other.y + other.height / 2 - node.y - node.height / 2);
  const agents = deps.doc.nodes.filter((other) => other.kind === "agent").sort((a, b) => centre(a) - centre(b)).slice(0, 10);
  if (!agents.length) return [{ label: t("roleNoAgents"), disabled: true }];
  return agents.map((agent) => {
    const slots = agent.teamRef ? deps.snapshot?.teamBlueprints?.find((team) => team.id === agent.teamRef?.teamId)?.slots ?? [] : [];
    const full = staffNodes(deps.doc.nodes, agent.id).filter((other) => other.id !== node.id).length + slots.length >= MAX_TEAM_SLOTS;
    return {
      label: agent.title, description: full ? t("teamSlotsFull") : undefined, disabled: full,
      fn: () => deps.edit((doc) => { staffRole(doc, node.id, agent.id, slots); }),
    };
  });
}

/** Library roles the card may instantiate instead; the new role brings its own model. */
function libraryChoices(node: FlowNode, deps: RoleActionDeps): MenuItem[] {
  const roles = (deps.snapshot?.roles ?? []).filter((role) => !role.archived && role.id !== node.roleRef);
  if (!roles.length) {
    return [{ label: t("roleNoLibraryRoles"), disabled: true }, { label: t("teamOpenLibrary"), icon: "team", fn: () => deps.openTeamLibrary() }];
  }
  return roles.map((role) => ({
    label: role.title, description: role.model.model, fn: () => deps.editNode(node.id, usingRole(node, role)),
  }));
}

/** Makes the card instantiate a library role, which brings its own model and, unless the card was renamed, its name. */
function usingRole(node: FlowNode, role: RoleDefinition): Partial<FlowNode> {
  return { roleRef: role.id, teamModel: undefined, ...(!node.customTitle || !node.title.trim() ? { title: role.title } : {}) };
}

/** Copies the library role onto the card and drops the reference; members keep the model they had. */
function definedHere(node: FlowNode, library: RoleDefinition | undefined): Partial<FlowNode> {
  const model = node.teamModel ?? library?.model;
  return {
    roleRef: undefined,
    ...(library ? { instruction: library.description, text: library.persona } : {}),
    ...(model ? { teamModel: model } : {}),
  };
}

/** Saves the card as a new library role and makes the card use it. */
function saveToLibrary(node: FlowNode, model: TeamModel, deps: RoleActionDeps) {
  const title = node.title.trim() || t("teamRoleUntitled");
  void deps.bridge.saveRole({ id: uid(), title, description: inlineRoleDescription(node, title), persona: node.text, model, revision: 0 })
    .then((saved) => {
      deps.editNode(node.id, { roleRef: saved.id, teamModel: undefined });
      deps.showToast(t("roleSavedToLibrary", { title: saved.title }));
    })
    .catch(deps.reportError);
}

/** The role card's entries for its ⋯ menu; submenus open at `anchor`. */
export function roleMenuItems(node: FlowNode, anchor: AnchorTarget, deps: RoleActionDeps): MenuItem[] {
  const card = roleCardModel(node, deps.doc.nodes, deps.snapshot, []);
  const library = card.library;
  const source: MenuItem[] = node.roleRef ? [
    { label: t("roleDefineHere"), icon: "note", fn: () => deps.editNode(node.id, definedHere(node, library)) },
    { label: t("roleSwitchLibrary"), icon: "person", fn: () => deps.openAnchoredMenu(anchor, libraryChoices(node, deps)) },
    ...(library ? [{ label: t("roleEditInLibrary"), icon: "team", fn: () => deps.openTeamLibrary({ kind: "role", id: library.id }) }] : []),
  ] : [
    {
      label: t("roleSaveToLibrary"), icon: "download", disabled: !card.model,
      description: card.model ? undefined : t("roleSaveNeedsModel"),
      fn: () => card.model && saveToLibrary(node, card.model, deps),
    },
    { label: t("roleUseLibrary"), icon: "person", fn: () => deps.openAnchoredMenu(anchor, libraryChoices(node, deps)) },
  ];
  return [
    ...source,
    { divider: true },
    node.staffOf
      ? { label: t("teamRoleDisconnect"), icon: "unplug", fn: () => deps.editNode(node.id, { staffOf: undefined }) }
      : { label: t("roleJoinTeam"), icon: "team", fn: () => deps.openAnchoredMenu(anchor, teamChoices(node, deps)) },
    { divider: true },
  ];
}

/* ---------- Full body ---------- */

export interface RoleNodeBodyProps {
  node: FlowNode;
  card: RoleCardModel;
  routes: TeamModelRoute[];
  deps: RoleActionDeps;
  /** Opens the team room on a member, or on the whole team. */
  onOpenMember: (sessionId?: string) => void;
}

export function RoleNodeBody({ node, card, routes, deps, onOpenMember }: RoleNodeBodyProps) {
  const editRole = (patch: Partial<FlowNode>) => deps.editNode(node.id, patch);
  const seated = card.runtime && !card.problem;
  return (
    <div className="fs-role">
      {card.problem && <ProblemStrip node={node} card={card} routes={routes} deps={deps} />}
      <div className="fs-role-main node-scroll">
        <section className="fs-role-duty" aria-label={t("teamRoleDuty")}>
          {node.roleRef ? (
            <p className={`fs-role-duty-text${card.library?.description ? " user-content" : " is-empty"}`}>
              {card.library?.description || t("roleNoDuty")}
            </p>
          ) : (
            <textarea className="fs-role-duty-input" rows={2} value={node.instruction} spellCheck={false}
              aria-label={t("teamRoleDuty")} placeholder={t("teamRoleDutyPlaceholder")}
              onChange={(event) => editRole({ instruction: event.target.value })} />
          )}
        </section>
        {seated
          ? <SeatList seats={card.seats} slots={card.runtime!.slots} tasks={card.runtime!.tasks} onOpen={onOpenMember} />
          : <Setup node={node} card={card} routes={routes} onEdit={editRole} />}
      </div>
      <Footer node={node} card={card} deps={deps} seated={!!seated} />
    </div>
  );
}

function Setup({ node, card, routes, onEdit }: {
  node: FlowNode; card: RoleCardModel; routes: TeamModelRoute[]; onEdit: (patch: Partial<FlowNode>) => void;
}) {
  const [personaOpen, setPersonaOpen] = useState(false);
  const persona = card.library?.persona ?? node.text;
  const count = node.maxInstances ?? 1;
  return (
    <div className="fs-role-setup">
      <div className="fs-role-setting">
        <span className="fs-role-key">{t("teamRolePersona")}</span>
        <button type="button" className="fs-role-value" aria-expanded={personaOpen} onClick={() => setPersonaOpen((open) => !open)}>
          <span className={persona.trim() ? "user-content" : "is-empty"}>{firstLine(persona) || t("rolePersonaEmpty")}</span>
          <Icon name="chevronDown" />
        </button>
      </div>
      {personaOpen && (node.roleRef
        ? <p className="fs-role-persona user-content">{persona || t("rolePersonaEmpty")}</p>
        : <textarea className="fs-role-persona" rows={5} value={node.text} spellCheck={false} autoFocus
            aria-label={t("teamRolePersona")} placeholder={t("teamRolePersonaPlaceholder")}
            onChange={(event) => onEdit({ text: event.target.value })} />)}
      <div className="fs-role-setting">
        <span className="fs-role-key">{t("teamRoleModel")}</span>
        <RoleModel node={node} card={card} routes={routes} onEdit={onEdit} />
      </div>
      <div className="fs-role-setting">
        <span className="fs-role-key">{t("teamMaxInstances")}</span>
        <span className="fs-role-value fs-role-count" role="group" aria-label={t("teamMaxInstances")}>
          <span>{t("teamInstanceLimit", { count })}</span>
          <span className="fs-role-steps">
            <button type="button" aria-label={t("teamDecrease")} disabled={count <= 1}
              onClick={() => onEdit({ maxInstances: count - 1 })}><Icon name="off" /></button>
            <button type="button" aria-label={t("teamIncrease")} disabled={count >= MAX_ROLE_MEMBERS}
              onClick={() => onEdit({ maxInstances: count + 1 })}><Icon name="plus" /></button>
          </span>
        </span>
      </div>
    </div>
  );
}

/** The model row says where the model comes from: the lead, the library role, or the card itself. */
function RoleModel({ node, card, routes, onEdit }: {
  node: FlowNode; card: RoleCardModel; routes: TeamModelRoute[]; onEdit: (patch: Partial<FlowNode>) => void;
}) {
  const shown = node.teamModel ?? card.library?.model;
  const missing = !!shown && routes.length > 0 && !routes.some((route) => route.provider === shown.provider && route.model === shown.model);
  const summary = card.follows
    ? <span className="fs-role-model-text">{card.model ? t("roleFollowLeadModel", { model: card.model.model }) : t("roleFollowLead")}</span>
    : <>
        {card.overridden && <span className="fs-role-model-text">{t("roleOverridden")} ·</span>}
        <ModelChip model={shown} missing={missing} quiet />
      </>;
  return (
    <ModelSelect label={t("teamRoleModel")} value={node.teamModel} routes={routes} summary={summary}
      allowEmpty={card.library ? t("roleUseLibraryModel", { role: card.library.title }) : t("roleFollowLead")}
      onChange={(teamModel) => onEdit({ teamModel })} />
  );
}

/** Shown only when the team cannot start with this role, with the ways out. */
function ProblemStrip({ node, card, routes, deps }: { node: FlowNode; card: RoleCardModel; routes: TeamModelRoute[]; deps: RoleActionDeps }) {
  const own = node.teamModel ?? card.library?.model;
  return (
    <div className="fs-agent-pending fs-role-pending" role="status">
      <span className="fs-agent-pending-title">
        <b className="user-content">{card.problem === "missing"
          ? t("roleLibraryUnavailable", { role: node.title.trim() || t("teamRoleUntitled") })
          : t("roleModelUnavailable", { model: own?.model ?? "" })}</b>
      </span>
      <div className="fs-agent-pending-actions">
        {card.problem === "missing" ? (
          <>
            <button type="button" className="button" onClick={() => deps.editNode(node.id, definedHere(node, undefined))}>{t("roleDefineHere")}</button>
            <button type="button" className="button"
              onClick={(event) => deps.openAnchoredMenu(event.currentTarget, libraryChoices(node, deps))}>{t("roleSwitchLibrary")}</button>
          </>
        ) : (
          <ModelSelect label={t("roleChangeModel")} value={node.teamModel} routes={routes} summary={t("roleChangeModel")}
            allowEmpty={card.library ? t("roleUseLibraryModel", { role: card.library.title }) : t("roleFollowLead")}
            onChange={(teamModel) => deps.editNode(node.id, { teamModel })} />
        )}
      </div>
    </div>
  );
}

/** Where the role comes from, and the one thing to do about it; a running team shows the model in use. */
function Footer({ node, card, deps, seated }: { node: FlowNode; card: RoleCardModel; deps: RoleActionDeps; seated: boolean }) {
  const library = card.library;
  const source = library ? t("roleLibrarySource", { title: library.title, revision: library.revision })
    : node.roleRef ? t("roleLibraryGone") : t("teamRoleInline");
  let action = null;
  if (card.pending) {
    action = <span className="fs-role-next" title={t("roleNextRoundHint")}>{t("roleNextRound")}</span>;
  } else if (!card.lead) {
    action = <button type="button" className="fs-role-link"
      onClick={(event) => deps.openAnchoredMenu(event.currentTarget, teamChoices(node, deps))}>{t("roleJoinTeam")}</button>;
  } else if (!seated && library) {
    action = <button type="button" className="fs-role-link"
      onClick={() => deps.openTeamLibrary({ kind: "role", id: library.id })}>{t("roleEditInLibrary")}</button>;
  } else if (!seated && !node.roleRef && card.model) {
    const model = card.model;
    action = <button type="button" className="fs-role-link" onClick={() => saveToLibrary(node, model, deps)}>{t("roleSaveToLibrary")}</button>;
  }
  return (
    <footer className="fs-role-foot">
      <span className="fs-role-source">
        {seated && card.model && <span>{card.model.model}</span>}
        <span className="user-content">{source}</span>
        {library?.archived && <span className="fs-role-warn">{t("teamArchived")}</span>}
      </span>
      {action}
    </footer>
  );
}

/* ---------- Compact body: duty, then what the role is up to ---------- */

export function RoleCompactBody({ node, card }: { node: FlowNode; card: RoleCardModel }) {
  const duty = firstLine(node.roleRef ? card.library?.description ?? "" : node.instruction);
  const runtime = card.runtime;
  const members = card.seats.filter((seat) => seat !== undefined);
  const busy = members.find((member) => member.activity === "running");
  const setup = [card.model?.model ?? (card.follows ? t("roleFollowLead") : ""), t("teamInstanceLimit", { count: node.maxInstances ?? 1 })]
    .filter(Boolean).join(" · ");
  const now = runtime && busy
    ? t("roleMemberDoing", { name: memberName(busy, runtime.slots), task: memberTask(busy, runtime.tasks)?.subject ?? t("roleWorking") })
    : members.length ? t("roleMembersIdle", { count: members.length }) : setup;
  return <>
    <p className={`compact-summary${duty ? " user-content" : " is-empty"}`}>{duty || t("roleNoDuty")}</p>
    <div className="compact-meta"><span className="compact-meta-text user-content">{now}</span></div>
  </>;
}

/* ---------- Inspector: every field the card shows, plus the slot name ---------- */

export function RoleInspectorFields({ node, snapshot, bridge, onEdit }: {
  node: FlowNode;
  snapshot: FlowspaceSnapshot | null;
  bridge?: CanvasBridge;
  onEdit: (patch: Partial<FlowNode>) => void;
}) {
  const { routes } = useModelRoutesState(bridge);
  const library = node.roleRef ? snapshot?.roles?.find((role) => role.id === node.roleRef) : undefined;
  const roles = (snapshot?.roles ?? []).filter((role) => !role.archived || role.id === node.roleRef);
  return (
    <section className="fs-role-inspector">
      <label className="fs-field"><span className="field-label">{t("teamRoleName")}</span>
        <input className="text-field" value={node.title} placeholder={t("teamRoleUntitled")} spellCheck={false}
          onChange={(event) => onEdit({ title: event.target.value, customTitle: true })} />
      </label>
      <label className="fs-field"><span className="field-label">{t("roleSource")}</span>
        <Select className="text-field select-field" value={node.roleRef ?? ""} onChange={(event) => {
          const role = roles.find((candidate) => candidate.id === event.target.value);
          onEdit(role ? usingRole(node, role) : definedHere(node, library));
        }}>
          <option value="">{t("teamRoleInline")}</option>
          {node.roleRef && !library && <option value={node.roleRef}>{t("roleLibraryGone")}</option>}
          {roles.map((role) => <option key={role.id} value={role.id}>{role.title}</option>)}
        </Select>
      </label>
      {node.roleRef ? (
        <>
          <div className="fs-field"><span className="field-label">{t("teamRoleDuty")}</span>
            <p className="inspector-description user-content">{library?.description || t("roleNoDuty")}</p></div>
          <div className="fs-field"><span className="field-label">{t("teamRolePersona")}</span>
            <p className="inspector-description user-content">{library?.persona || t("rolePersonaEmpty")}</p></div>
        </>
      ) : (
        <>
          <label className="fs-field"><span className="field-label">{t("teamRoleDuty")}</span>
            <textarea className="text-field" rows={2} value={node.instruction} placeholder={t("teamRoleDutyPlaceholder")}
              spellCheck={false} onChange={(event) => onEdit({ instruction: event.target.value })} />
          </label>
          <label className="fs-field"><span className="field-label">{t("teamRolePersona")}</span>
            <textarea className="text-field" rows={5} value={node.text} placeholder={t("teamRolePersonaPlaceholder")}
              spellCheck={false} onChange={(event) => onEdit({ text: event.target.value })} />
          </label>
        </>
      )}
      <div className="fs-field"><span className="field-label">{t("teamRoleModel")}</span>
        <ModelSelect label={t("teamRoleModel")} value={node.teamModel} routes={routes}
          allowEmpty={library ? t("roleUseLibraryModel", { role: library.title }) : t("roleFollowLead")}
          onChange={(teamModel) => onEdit({ teamModel })} />
      </div>
      <div className="fs-field"><span className="field-label">{t("teamMaxInstances")}</span>
        <Stepper value={node.maxInstances ?? 1} max={MAX_ROLE_MEMBERS} label={t("teamMaxInstances")}
          onChange={(maxInstances) => onEdit({ maxInstances })} />
      </div>
      <details className="fs-control-advanced">
        <summary>{t("advancedSettings")}</summary>
        <label className="fs-field"><span className="field-label">{t("teamSlotId")}</span>
          {/* Only a valid native slot name is kept; the Host derives one from the name otherwise. */}
          <input key={node.slotId} className="text-field" defaultValue={node.slotId ?? ""} pattern={SLOT_ID.source} spellCheck={false}
            onBlur={(event) => {
              const slotId = event.target.value.trim();
              if (SLOT_ID.test(slotId)) onEdit({ slotId });
              else event.target.value = node.slotId ?? "";
            }} />
        </label>
      </details>
    </section>
  );
}
