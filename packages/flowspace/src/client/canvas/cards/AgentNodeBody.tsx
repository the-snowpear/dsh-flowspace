import { Fragment, useEffect, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import type { SessionReference } from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  AgentPromptPreview,
  AgentTab,
  FlowEdge,
  FlowNode,
  FlowspaceDocument,
  FlowspaceRun,
  FlowspaceSnapshot,
  FlowToken,
  LiveNodeState,
  ReferenceEdge,
  RunStep,
  TeamModelRoute,
  TeamSlotView,
  WorkspaceBrief,
  WorkspaceStructureBrief,
} from "../../../types.ts";
import type { AgentReferenceSlot } from "../../../sdk/index.ts";
import { referenceTitle } from "../../../core/document.ts";
import { isMessageSlot, markAgentReferenceSent, type ExpandedAgentReference } from "../../../core/agentSlots.ts";
import { isLoadoutNode } from "../../../core/nodes/loadout.ts";
import type { CanvasBridge } from "../../bridge.ts";
import { NodeExplainChip } from "../../components/NodeExplainChip.tsx";
import { t } from "../../i18n.ts";
import { Icon, kindIconName } from "../../icons.tsx";
import { findTokenPendingItem, pendingActionLabel } from "../../surfaces/PendingItemsView.tsx";
import { formatStepDuration } from "../../surfaces/formatters.ts";
import { relativeTime } from "../../teamCrew.ts";
import { CrewFrame } from "../../TeamCanvas.tsx";
import { AgentCheckResults } from "../../nodes/AgentCheckResults.tsx";
import { agentSlotPreviewKey, editableAgentSlots, slotAccepts, slotIcons } from "../agentSlotLayout.ts";
import {
  agentAssemblyGroups,
  agentRounds,
  estimateTokens,
  formatTokenCount,
  slotItemWords,
  taskAttachments,
  type AgentRound,
  type ContinuationAttachment,
  type SlotWord,
} from "../agentCardModel.ts";
import type { PayloadPeekState } from "../canvasGraphOps.ts";
import type { CardActionHandlers } from "../canvasTypes.ts";
import { EmbeddedSession, type CardUiState } from "../ViewportCard.tsx";

export interface AgentNodeBodyProps {
  node: FlowNode;
  placement: "canvas" | "window" | "conversation";
  doc: FlowspaceDocument;
  snapshot: FlowspaceSnapshot | null;
  nodesById: Map<string, FlowNode>;
  crewNodes: FlowNode[];
  workspaces: WorkspaceBrief[];
  projectStructures: WorkspaceStructureBrief[];
  activeWorkspaceId: string;
  bridge: CanvasBridge;
  cardActions: CardActionHandlers;
  state: string;
  live: LiveNodeState | undefined;
  nodeSteps: RunStep[];
  waitingGates: { run: FlowspaceRun; token: FlowToken }[];
  incomingRefs: FlowEdge[];
  /** Every wire entering the card; continuation wires become "on continuation" attachments. */
  incomingEdges: FlowEdge[];
  references: ExpandedAgentReference[];
  diagnostics: readonly { message: string }[] | undefined;
  edgeDiagnostics: ReadonlyMap<string, readonly unknown[]>;
  /** The header's ▶: sends the task, or points at the empty task box. */
  runAgent: () => void;
  /** A paused breakpoint, shown in the pending strip so the fixed zone never moves. */
  breakpointView: ReactNode;
  setHoveredEdgeId: Dispatch<SetStateAction<string | null>>;
  hasForkInbound: boolean;
  latestOutput: string;
  isTeam: boolean;
  staffed: Set<string>;
  teamSlots: TeamSlotView[];
  rowChildren: number;
  modelRoutes: TeamModelRoute[];
  ui: CardUiState | undefined;
  emissionReminder: ReactNode;
  openTeam: (nodeId: string, rowId?: string) => void;
  reportError: (err: unknown) => void;
  renderConversation: (node: FlowNode | undefined, reference: SessionReference) => ReactNode;
  onPresenceChange: (sessionId: string, mounted: boolean) => void;
  setEditingNodeId: Dispatch<SetStateAction<string | null>>;
  setPaletteDialog: Dispatch<
    SetStateAction<{ targetNodeId: string | null; query: string; index: number } | null>
  >;
  setPayloadPeek: Dispatch<SetStateAction<PayloadPeekState | null>>;
  setQuoteState: Dispatch<SetStateAction<{ nodeId: string; text: string } | null>>;
}

/** Latest conversation activity the user has seen on the 对话 tab, per node (drives the unread dot). */
const seenConversation = new Map<string, number>();

/** Running time beside the header status; ticks on its own so the card does not re-render. */
export function AgentElapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  const hours = Math.floor(seconds / 3600);
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    <time className="fs-agent-elapsed">
      {hours ? `${hours}:${pad(Math.floor(seconds / 60) % 60)}` : pad(Math.floor(seconds / 60))}:{pad(seconds % 60)}
    </time>
  );
}

function lastLine(text: string | undefined): string {
  return text?.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1) ?? "";
}

const markIcon = (slot: string) =>
  slot === "loadout" ? "box" : slot === "continuation" ? "chev" : slotIcons[slot as AgentReferenceSlot] ?? "file";

export function SlotMark({ slot, small }: { slot: string; small?: boolean }) {
  return (
    <i className={`fs-slot-mark${small ? " is-small" : ""}`} data-slot={slot} aria-hidden="true">
      <Icon name={markIcon(slot)} />
    </i>
  );
}

function SlotWords({ words }: { words: SlotWord[] }) {
  if (!words.length) return null;
  return (
    <span className="fs-slot-words">
      {words.map((word, index) => (
        <span key={index} className={word.tone ? `is-${word.tone}` : undefined}>{t(word.key, word.params)}</span>
      ))}
    </span>
  );
}

/** Prompt sizes come from the Host preview only while the overview is on screen; otherwise text length estimates. */
function useAgentPromptPreview(bridge: CanvasBridge, doc: FlowspaceDocument, nodeId: string,
  snapshot: FlowspaceSnapshot | null, enabled: boolean): AgentPromptPreview | undefined {
  const key = enabled ? agentSlotPreviewKey(doc, nodeId, snapshot) : "";
  const [preview, setPreview] = useState<AgentPromptPreview>();
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void bridge.agentPromptPreview({ nodeId }).then((value) => { if (active) setPreview(value); }, () => {});
    return () => { active = false; };
  }, [bridge, nodeId, key, enabled]);
  return enabled ? preview : undefined;
}

const ATTACHMENT_LIMIT = 6;
const GROUP_LIMIT = 4;

export function AgentNodeBody({
  node,
  placement,
  doc,
  snapshot,
  nodesById,
  crewNodes,
  workspaces,
  projectStructures,
  activeWorkspaceId,
  bridge,
  cardActions,
  state,
  live,
  nodeSteps,
  waitingGates,
  incomingRefs,
  incomingEdges,
  references,
  diagnostics,
  edgeDiagnostics,
  runAgent,
  breakpointView,
  setHoveredEdgeId,
  hasForkInbound,
  latestOutput,
  isTeam,
  teamSlots,
  rowChildren,
  modelRoutes,
  ui,
  emissionReminder,
  openTeam,
  reportError,
  renderConversation,
  onPresenceChange,
  setEditingNodeId,
  setPaletteDialog,
  setPayloadPeek,
  setQuoteState,
}: AgentNodeBodyProps) {
  const {
    editNode,
    editEdge,
    edit,
    revealNode,
    bindAgentSession,
    openAnchoredMenu,
    extractDisplayFrom,
    openInputHub,
    inspectEdge,
  } = cardActions;

  // 对话 is the native DSH conversation, so opening it creates the session (agent.md §4.4).
  // Only a click binds: a 对话 tab restored without a session falls back to the overview.
  const [binding, setBinding] = useState(false);
  const activeTab: AgentTab = node.tab ?? "task";
  const effectiveTab: AgentTab =
    placement === "conversation" || binding
      ? "conversation"
      : (activeTab === "crew" && !isTeam) || (activeTab === "conversation" && !node.sessionId && !hasForkInbound)
        ? "task"
        : activeTab;
  const openConversation = () => {
    if (node.sessionId || hasForkInbound) {
      editNode(node.id, { tab: "conversation" });
    } else if (!binding) {
      setBinding(true);
      void bindAgentSession(node).finally(() => setBinding(false));
    }
  };
  const tabs: AgentTab[] = isTeam
    ? ["task", "conversation", "execution", "crew"]
    : ["task", "conversation", "execution"];
  const [pendingOpen, setPendingOpen] = useState(false);

  const wsName =
    workspaces.find((w) => w.id === node.workspaceId)?.name ||
    node.cwd?.split(/[\\/]/).filter(Boolean).pop() ||
    t("currentWorkspace");
  const affiliationLabel = [
    wsName,
    node.branch,
    node.worktreePath ? node.worktreePath.split(/[\\/]/).pop() : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  const checkAwaiting = nodeSteps.filter(step => step.state === "awaiting" && step.checkLimitReached && step.human?.humanOnly);
  const answerCheck = (step: RunStep, option: string) => {
    const run = snapshot!.runs.find(run => run.steps.some(candidate => candidate.id === step.id))!;
    void bridge.answerHuman(run.id, step.id, option).catch(reportError);
  };
  const directorFocus = node.canvasRole === "director" ? bridge.directorFocus(node.id) : undefined;
  const hasNativeConversation = Boolean(
    node.sessionId && snapshot?.nativeMessages?.some((message) =>
      message.toSessionId === node.sessionId || message.fromSessionId === node.sessionId,
    ),
  );
  const quickDirectorPrompts = [
    { icon: "gauge", text: t("ctrl_prompt_health") },
    { icon: "eye", text: t("ctrl_prompt_tour") },
    { icon: "help", text: t("ctrl_prompt_explain") },
    { icon: "pause", text: t("ctrl_prompt_blocker") },
  ];
  const directorBuildPrompt = t("ctrl_prompt_build");
  const sendDirectorPrompt = (prompt: string) => {
    if (!node.sessionId) {
      // The bound session's native composer starts with this draft.
      editNode(node.id, { draft: prompt });
      openConversation();
      return;
    }
    bridge.fillConversationDraft(node.sessionId, prompt);
    bridge.openChat(node.sessionId);
  };

  // Unread dot on 对话: activity newer than what the user last saw on that tab.
  const activityAt = Math.max(
    live?.updatedAt ?? 0,
    ...nodeSteps.map((step) => step.endedAt ?? step.startedAt ?? step.createdAt),
  );
  useEffect(() => {
    const seen = seenConversation.get(node.id);
    if (effectiveTab === "conversation" || seen === undefined) {
      seenConversation.set(node.id, Math.max(activityAt, seen ?? 0));
    }
  }, [node.id, effectiveTab, activityAt]);
  const unread = Boolean(node.sessionId) && effectiveTab !== "conversation" &&
    activityAt > (seenConversation.get(node.id) ?? activityAt);
  const needsRepair = Boolean(diagnostics?.length);

  const sourceVersions = snapshot?.sourceVersions;
  const attachments = taskAttachments(references, incomingEdges, sourceVersions);
  const mounts = incomingRefs.filter(
    (edge): edge is ReferenceEdge => edge.kind === "reference" && isLoadoutNode(nodesById.get(edge.source)),
  );
  const standing = references.filter((reference) => !isMessageSlot(reference.slot));
  const preview = useAgentPromptPreview(
    bridge, doc, node.id, snapshot,
    placement !== "conversation" && effectiveTab === "task" && standing.length > 0,
  );
  const tokensOf = (reference: ExpandedAgentReference) =>
    reference.slot === "tool" || reference.slot === "check" || isMessageSlot(reference.slot)
      ? 0
      : preview?.sections.find((section) => section.edgeId === reference.edge.id)?.tokens ??
        estimateTokens(reference.edge.snapshotText ?? reference.source.text ?? "");
  const promptTotal = standing.reduce((sum, reference) => sum + tokensOf(reference), 0);
  const repairOf = (reference: ExpandedAgentReference) =>
    edgeDiagnostics.has(reference.edge.id) || edgeDiagnostics.has(reference.originEdgeId);
  // Hovering an item lights the wire on the canvas: the direct wire, or the loadout mount it came through.
  const wireOf = (reference: ExpandedAgentReference) => reference.via.length
    ? incomingRefs.find((edge) => edge.source === reference.via[0])?.id
    : reference.originEdgeId;
  const hoverWire = (edgeId: string | undefined) => ({
    onPointerEnter: () => { if (edgeId) setHoveredEdgeId(edgeId); },
    onPointerLeave: () => { if (edgeId) setHoveredEdgeId((current) => (current === edgeId ? null : current)); },
  });
  const peek = (edgeId: string, anchor: HTMLElement) => {
    const rect = anchor.getBoundingClientRect();
    setPayloadPeek({ edgeId, anchor: { x: rect.left, y: rect.bottom } });
  };

  const referenceMenu = (reference: ExpandedAgentReference, anchor: HTMLElement) => {
    const { edge: refEdge, source: src, slot, via, originEdgeId } = reference;
    const inherited = !!via.length;
    const messageSlot = isMessageSlot(slot);
    const origin = via.map(id => nodesById.get(id)?.title).join(" → ");
    openAnchoredMenu(anchor, [
      { label: t("inspect"), icon: "eye", fn: () => inspectEdge(originEdgeId) },
      { label: t("inspectPayload"), icon: "xray", fn: () => peek(originEdgeId, anchor) },
      { label: t("viewSource"), icon: "chev", fn: () => revealNode(refEdge.source) },
      ...(inherited ? [
        { label: t("agent_slot_from", { title: origin }), icon: "box", fn: () => openInputHub(via.at(-1)!, "reference") },
      ] : [
        { divider: true },
        { heading: t("agent_slot_move") },
        ...editableAgentSlots.filter(next => slotAccepts(src, next, refEdge.sourcePort)).map(next => ({
          label: t("agent_slot_" + next), icon: slotIcons[next], checked: slot === next,
          fn: () => editEdge(refEdge.id, { slot: next, slotOrder: 0 }),
        })),
      ]),
      ...(slot === "context" && !inherited ? [
        { divider: true },
        ...(["live", "turn"] as const).map(pin => ({ label: t("agent_slot_" + pin), icon: "pin",
          checked: (refEdge.slotPin ?? "live") === pin, fn: () => editEdge(refEdge.id, { slotPin: pin }) })),
      ] : []),
      ...(messageSlot && refEdge.sentVersion && !refEdge.always ? [{
        label: t("rearmCapsule"),
        icon: "refresh",
        fn: () => edit(document => markAgentReferenceSent(document, node.id, refEdge.id, "")),
      }] : []),
      ...(messageSlot && !inherited ? [{
        label: t("always"),
        icon: "pin",
        checked: refEdge.always,
        fn: () => editEdge(refEdge.id, { always: !refEdge.always }),
      }] : []),
      ...(!inherited ? [{
        label: t("deleteConnection"),
        icon: "trash",
        danger: true,
        fn: () => edit((d) => { d.edges = d.edges.filter((x) => x.id !== refEdge.id); }),
      }] : []),
    ]);
  };
  const mountMenu = (edge: ReferenceEdge, anchor: HTMLElement) => openAnchoredMenu(anchor, [
    { label: t("inspect"), icon: "eye", fn: () => inspectEdge(edge.id) },
    { label: t("agent_slots_title"), icon: "box", fn: () => openInputHub(node.id, "reference") },
    { label: t("loadout_read_only"), icon: "shield", checked: edge.readOnlyOverride,
      fn: () => editEdge(edge.id, { readOnlyOverride: !edge.readOnlyOverride }) },
    { label: t("deleteConnection"), icon: "trash", danger: true,
      fn: () => edit(document => { document.edges = document.edges.filter(item => item.id !== edge.id); }) },
  ]);
  const itemHandlers = (reference: ExpandedAgentReference) => ({
    onClick: (event: { currentTarget: HTMLElement }) => peek(reference.originEdgeId, event.currentTarget),
    onDoubleClick: () => revealNode(reference.edge.source),
    onContextMenu: (event: { preventDefault(): void; stopPropagation(): void; currentTarget: HTMLElement }) => {
      event.preventDefault();
      event.stopPropagation();
      referenceMenu(reference, event.currentTarget);
    },
    ...hoverWire(wireOf(reference)),
  });
  const wordsOf = (reference: ExpandedAgentReference, tokens?: number) => slotItemWords(reference, {
    agent: node,
    sourceVersions,
    viaTitle: reference.via.length ? nodesById.get(reference.via[0])?.title : undefined,
    needsRepair: repairOf(reference),
    tokens,
  });
  const describe = (name: string, slot: string, words: SlotWord[]) =>
    [name, t("agent_slot_" + slot), ...words.map((word) => t(word.key, word.params))].join(" · ");

  /* ---------- pieces ---------- */

  const renderChip = (reference: ExpandedAgentReference) => {
    const name = referenceTitle(reference.source, reference.edge);
    const words = wordsOf(reference);
    return (
      <button key={reference.edge.id} type="button" className="fs-slot-chip" data-slot={reference.slot}
        data-repair={repairOf(reference) ? "" : undefined} title={describe(name, reference.slot, words)}
        {...itemHandlers(reference)}>
        <SlotMark slot={reference.slot} small />
        <span className="fs-slot-name">{name}</span>
        <SlotWords words={words} />
      </button>
    );
  };
  const renderContinuationChip = (item: ContinuationAttachment) => {
    const name = t(item.mode === "session" ? "agent_card_continuation_session" : "agent_card_continuation_conclusion",
      { title: nodesById.get(item.sourceId)?.title ?? item.sourceId });
    return (
      <button key={item.edgeId} type="button" className="fs-slot-chip is-continuation" data-slot="continuation"
        title={`${name} · ${t("agent_card_word_continuation")}`}
        onClick={() => inspectEdge(item.edgeId)} onDoubleClick={() => revealNode(item.sourceId)}
        {...hoverWire(item.edgeId)}>
        <SlotMark slot="continuation" small />
        <span className="fs-slot-name">{name}</span>
        <span className="fs-slot-words"><span>{t("agent_card_word_continuation")}</span></span>
      </button>
    );
  };

  const renderTaskPanel = () => {
    const sentTask = node.lastSubmittedTask;
    const dirty = sentTask !== undefined && !!node.instruction.trim() && node.instruction.trim() !== sentTask.trim();
    const chips = [
      ...attachments.pending.map(renderChip),
      ...attachments.continuation.map(renderContinuationChip),
    ];
    const hidden = chips.length - ATTACHMENT_LIMIT;
    return (
      <section className="fs-agent-task" aria-label={t("agent_card_task")}>
        <header className="fs-agent-task-head">
          <span className="fs-agent-label" title={t("agent_card_task_hint")}>{t("agent_card_task")}</span>
          {dirty && <span className="fs-agent-dirty">{t("agent_card_task_dirty")}</span>}
        </header>
        <textarea
          className="fs-agent-task-input"
          data-agent-task={node.id}
          aria-label={`${node.title} · ${t("agent_card_task")}`}
          placeholder={t("agent_card_task_placeholder")}
          spellCheck={false}
          rows={3}
          value={node.instruction}
          onFocus={() => setEditingNodeId(node.id)}
          onBlur={() => setEditingNodeId(null)}
          onChange={(e) => editNode(node.id, { instruction: e.target.value })}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "@") {
              e.preventDefault();
              setPaletteDialog({ targetNodeId: node.id, query: "", index: 0 });
            } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              runAgent();
            }
          }}
        />
        {(chips.length > 0 || attachments.sent.length > 0) && (
          <div className="fs-agent-attachments">
            {chips.slice(0, ATTACHMENT_LIMIT)}
            {hidden > 0 && (
              <button type="button" className="fs-slot-chip is-more" onClick={() => openInputHub(node.id, "reference")}>
                {t("agent_card_more", { count: hidden })}
              </button>
            )}
            {attachments.sent.length > 0 && (
              <button
                type="button"
                className="fs-agent-sent"
                onClick={(event) => {
                  const anchor = event.currentTarget;
                  openAnchoredMenu(anchor, [
                    { heading: t("agent_card_sent_count", { count: attachments.sent.length }) },
                    ...attachments.sent.map((reference) => ({
                      label: referenceTitle(reference.source, reference.edge),
                      icon: slotIcons[reference.slot],
                      fn: () => peek(reference.originEdgeId, anchor),
                    })),
                  ]);
                }}
              >
                {t("agent_card_sent_count", { count: attachments.sent.length })}
              </button>
            )}
          </div>
        )}
      </section>
    );
  };

  const renderAssembly = () => {
    const ghost = (group: string) => (
      <button type="button" className="fs-agent-item is-ghost" onClick={() => openInputHub(node.id, "reference")}>
        {t(`agent_card_ghost_${group}`)}
      </button>
    );
    return (
      <section className="fs-agent-assembly" aria-label={t("agent_card_assembly")}>
        <header className="fs-agent-section-head">
          <span className="fs-agent-label">{t("agent_card_assembly")}</span>
          {promptTotal > 0 && (
            <span className="fs-agent-num" title={t("agent_prompt_estimate")}>
              {t("agent_card_prompt_total", { count: formatTokenCount(promptTotal) })}
            </span>
          )}
          <button type="button" className="icon-button fs-agent-assembly-open" title={t("agent_slots_title")}
            aria-label={t("agent_slots_title")} onClick={() => openInputHub(node.id, "reference")}>
            <Icon name="gear" />
          </button>
        </header>
        <div className="fs-agent-assembly-grid">
          {agentAssemblyGroups.map((group) => {
            const items = standing.filter((reference) => group.slots.includes(reference.slot));
            return (
              <Fragment key={group.id}>
                <span className="fs-agent-gutter">{t(`agent_card_group_${group.id}`)}</span>
                <div className="fs-agent-items">
                  {items.length ? items.slice(0, GROUP_LIMIT).map((reference) => {
                    const name = referenceTitle(reference.source, reference.edge);
                    const words = wordsOf(reference, tokensOf(reference));
                    return (
                      <button key={reference.edge.id} type="button" className="fs-agent-item" data-slot={reference.slot}
                        data-repair={repairOf(reference) ? "" : undefined} title={describe(name, reference.slot, words)}
                        {...itemHandlers(reference)}>
                        <SlotMark slot={reference.slot} />
                        <span className="fs-agent-item-text">
                          <span className="fs-slot-name">{name}</span>
                          <SlotWords words={words} />
                        </span>
                      </button>
                    );
                  }) : ghost(group.id)}
                  {items.length > GROUP_LIMIT && (
                    <button type="button" className="fs-agent-item is-more" onClick={() => openInputHub(node.id, "reference")}>
                      {t("agent_card_more", { count: items.length - GROUP_LIMIT })}
                    </button>
                  )}
                </div>
              </Fragment>
            );
          })}
          {mounts.length > 0 && (
            <>
              <span className="fs-agent-gutter">{t("agent_card_group_loadout")}</span>
              <div className="fs-agent-items">
                {mounts.map((edge) => {
                  const title = nodesById.get(edge.source)?.title ?? edge.source;
                  return (
                    <button key={edge.id} type="button" className="fs-agent-item" data-slot="loadout" title={title}
                      onClick={(event) => mountMenu(edge, event.currentTarget)}
                      onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); mountMenu(edge, event.currentTarget); }}
                      onDoubleClick={() => revealNode(edge.source)} {...hoverWire(edge.id)}>
                      <SlotMark slot="loadout" />
                      <span className="fs-agent-item-text">
                        <span className="fs-slot-name">{title}</span>
                        {edge.readOnlyOverride && (
                          <span className="fs-slot-words"><span>{t("agent_card_word_read_only")}</span></span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>
        {preview?.warnings.map((warning) => <p key={warning} className="fs-agent-warning" role="status">{warning}</p>)}
        {!references.length && !mounts.length && <p className="fs-agent-hint">{t("agent_card_empty_hint")}</p>}
      </section>
    );
  };

  const conclusionStep = nodeSteps.findLast((step) => step.output?.trim());
  const renderOutcome = () => {
    if (state === "running" || state === "settling") {
      return (
        <section className="fs-agent-outcome is-live">
          <header className="fs-agent-section-head">
            <span className="fs-agent-label">{t("agent_card_activity")}</span>
          </header>
          <p className="fs-agent-activity user-content">{lastLine(live?.output) || t("agent_card_activity_waiting")}</p>
        </section>
      );
    }
    if (!latestOutput.trim()) return null;
    return (
      <section className="fs-agent-outcome">
        <header className="fs-agent-section-head">
          <span className="fs-agent-label">{t("agent_card_latest")}</span>
          {conclusionStep && (
            <span className="fs-agent-num">
              {t("agent_card_round_meta", {
                round: conclusionStep.iteration,
                time: relativeTime(conclusionStep.endedAt ?? conclusionStep.createdAt, Date.now()),
              })}
            </span>
          )}
          <button type="button" className="icon-button fs-agent-quote" title={t("quoteMessage")} aria-label={t("quoteMessage")}
            onClick={() => extractDisplayFrom(node.id, latestOutput, live?.seq, true)}>
            <Icon name="quote" />
          </button>
        </header>
        <p className="fs-agent-conclusion user-content">{latestOutput.trim()}</p>
      </section>
    );
  };

  const workspaceMenu = (anchor: HTMLElement) => {
    const proj = projectStructures.find((p) => p.id === (node.workspaceId || activeWorkspaceId));
    openAnchoredMenu(anchor, [
      {
        label: t("currentWorkspace"),
        icon: "project",
        checked: !node.workspaceId && !node.branch,
        fn: () => editNode(node.id, { workspaceId: undefined, cwd: undefined, branch: undefined, worktreePath: undefined }),
      },
      ...workspaces.map((w) => ({
        label: w.name,
        description: w.path,
        icon: "project",
        checked: node.workspaceId === w.id && !node.branch,
        fn: () => editNode(node.id, { workspaceId: w.id, cwd: w.path, branch: undefined, worktreePath: undefined }),
      })),
      ...(proj?.branches.length
        ? [
            { divider: true },
            { heading: t("showBranches") },
            ...proj.branches.slice(0, 8).map((br) => ({
              label: br.name,
              description: br.worktreePath || t("createWorktree"),
              icon: "branch",
              checked: node.branch === br.name,
              fn: () => editNode(node.id, {
                workspaceId: proj.id,
                branch: br.name,
                worktreePath: br.worktreePath,
                cwd: br.worktreePath || proj.path,
              }),
            })),
          ]
        : []),
    ]);
  };
  const affiliation = node.sessionId ? (
    <span className="fs-agent-affiliation" title={live?.effectiveCwd || node.cwd || affiliationLabel}>
      <Icon name={node.branch ? "branch" : "project"} />
      <span><bdi>{affiliationLabel}</bdi></span>
    </span>
  ) : (
    <button type="button" className="fs-agent-affiliation" title={node.cwd || affiliationLabel}
      onClick={(event) => workspaceMenu(event.currentTarget)}>
      <Icon name={node.branch ? "branch" : "project"} />
      <span><bdi>{affiliationLabel}</bdi></span>
    </button>
  );
  const planToggle = !node.sessionId && (
    <button type="button" className="fs-agent-toggle" aria-pressed={!!node.planMode}
      onClick={() => editNode(node.id, { planMode: !node.planMode })}>
      {t("planMode")}
    </button>
  );
  const lastTelemetry = nodeSteps.findLast((step) => step.telemetry)?.telemetry;
  const lastTokens = lastTelemetry ? (lastTelemetry.inputTokens || 0) + (lastTelemetry.outputTokens || 0) : 0;
  const changedFiles = live?.changesTurns?.at(-1)?.files.length ?? 0;
  const forkSourceTitle = node.sessionOrigin?.fork
    ? (nodesById.get(node.sessionOrigin.fork)?.title ?? node.sessionOrigin.fork)
    : undefined;
  const renderFooter = () => (
    <footer className="fs-agent-foot">
      {affiliation}
      <span className="fs-agent-foot-meta">
        {hasForkInbound && !node.sessionId && (
          <span>{forkSourceTitle ? t("sessionOriginForkFrom", { title: forkSourceTitle }) : t("forkDraftHint")}</span>
        )}
        {node.canvasToolsOnly && <span>{t("agent_card_canvas_tools_only")}</span>}
        {changedFiles > 0 && <span>{t("agent_card_changes", { count: changedFiles })}</span>}
        {rowChildren > 0 && (
          <button type="button" className="fs-agent-toggle" aria-pressed={node.subAgentsExpanded !== false}
            onClick={() => editNode(node.id, { subAgentsExpanded: node.subAgentsExpanded === false })}>
            {t("agent_card_subagents", { count: rowChildren })}
          </button>
        )}
        {lastTokens > 0 && (
          <span className="fs-agent-num" title={t("agent_card_last_tokens", { count: lastTokens })}>
            {t("agent_card_tokens", { count: formatTokenCount(lastTokens) })}
          </span>
        )}
        {planToggle}
      </span>
    </footer>
  );

  /* What the director is looking at (pinned nodes) and how far it may act (trust tier). */
  const renderDirectorContext = () => {
    if (node.canvasRole !== "director") return null;
    const focusIds = (directorFocus?.nodeIds ?? []).filter((id) => nodesById.has(id));
    const tier = node.trustTier ?? "collaborate";
    return (
      <div className="fs-director-context" aria-label={t("ctrl_focus")}>
        <span className="fs-director-context-label" title={t("ctrl_focus_hint")}>
          <Icon name="fit" />
          <span>{t("ctrl_focus")}</span>
        </span>
        <div className="fs-director-focus-capsules">
          {focusIds.map((id) => {
            const target = nodesById.get(id)!;
            return (
              <button
                key={id}
                type="button"
                className="fs-director-focus-capsule"
                title={target.title}
                onClick={() => {
                  const nextIds = directorFocus!.nodeIds.filter((item) => item !== id);
                  void bridge.setDirectorFocus(node.id, {
                    ...directorFocus!,
                    token: crypto.randomUUID(),
                    nodeIds: nextIds,
                  }).catch(reportError);
                }}
              >
                <Icon name={kindIconName(target.kind, target.flowType)} />
                <span>{target.title}</span>
                <Icon name="x" />
              </button>
            );
          })}
          {!focusIds.length && (
            <span className="fs-director-focus-empty" title={t("ctrl_focus_hint")}>
              {t("ctrl_focus_empty")}
            </span>
          )}
        </div>
        <button
          type="button"
          className={`fs-director-tier fs-director-tier-${tier}`}
          title={t("ctrl_trust_tier")}
          aria-label={`${t("ctrl_trust_tier")} · ${t(`ctrl_${tier}`)}`}
          onClick={(ev) =>
            openAnchoredMenu(ev.currentTarget, [
              { heading: t("ctrl_trust_tier") },
              ...(["observe", "collaborate", "autonomous"] as const).map((next) => ({
                label: t(`ctrl_${next}`),
                icon: "shield",
                checked: tier === next,
                fn: () => editNode(node.id, { trustTier: next }),
              })),
            ])
          }
        >
          <Icon name="shield" />
          <span>{t(`ctrl_${tier}`)}</span>
          <Icon name="chevronDown" />
        </button>
      </div>
    );
  };

  /* Conversation starters: the director's empty state, shown until the first native message. */
  const renderDirectorQuickPrompts = () => {
    if (node.canvasRole !== "director" || hasNativeConversation) return null;
    return (
      <section className="fs-director-quick-prompts" aria-label={t("ctrl_starters")}>
        <span className="fs-director-quick-title">{t("ctrl_starters")}</span>
        <div className="fs-director-quick-grid">
          {quickDirectorPrompts.map(({ icon, text }) => (
            <button type="button" key={text} title={text} onClick={() => sendDirectorPrompt(text)}>
              <Icon name={icon} />
              <span>{text}</span>
            </button>
          ))}
        </div>
        <button
          type="button"
          className="fs-director-build-prompt"
          title={directorBuildPrompt}
          onClick={() => sendDirectorPrompt(directorBuildPrompt)}
        >
          <i className="fs-director-build-mark"><Icon name="bolt" /></i>
          <span>
            <small>{t("ctrl_starter_build")}</small>
            <span>{directorBuildPrompt}</span>
          </span>
          <Icon name="chev" />
        </button>
      </section>
    );
  };

  /* ---------- pending strip (agent.md §4.8) ---------- */
  const pendingItems: { key: string; tone: "wait" | "error"; view: ReactNode }[] = [];
  if (breakpointView) pendingItems.push({ key: "debug", tone: "wait", view: breakpointView });
  for (const { run, token } of waitingGates) {
    const pending = findTokenPendingItem(snapshot, run.id, token.id);
    pendingItems.push({
      key: token.id,
      tone: "wait",
      view: (
        <div className="fs-agent-gate">
          <span className="fs-agent-pending-title">
            <b>{t(token.loopCapReached ? "loopCapGate" : "waitingConfirmation")}</b>
            <span className="user-content">· {token.source.title}</span>
          </span>
          {token.source.text && <p className="fs-agent-pending-text user-content">{token.source.text.slice(0, 180)}</p>}
          <div className="fs-agent-pending-actions">
            {pending?.actions.length ? (
              pending.actions.map((action) => (
                <button
                  key={action.id}
                  type="button"
                  data-pending-action={action.id}
                  className={action.primary ? "button button-amber" : "button button-quiet"}
                  onClick={() => void bridge.resolvePending({ itemId: pending.id, actionId: action.id }).catch(reportError)}
                >
                  {action.icon && <Icon name={action.icon} />}
                  <span>{pendingActionLabel(action.label)}</span>
                </button>
              ))
            ) : (
              <>
                <button type="button" className="button button-amber"
                  onClick={() => void bridge.release(run.id, token.id, true).catch(reportError)}>
                  <Icon name="play" />
                  <span>{t("release")}</span>
                </button>
                <button type="button" className="button button-quiet"
                  onClick={() => void bridge.release(run.id, token.id, false).catch(reportError)}>
                  <span>{t("dismiss")}</span>
                </button>
              </>
            )}
          </div>
        </div>
      ),
    });
  }
  for (const step of checkAwaiting) {
    pendingItems.push({
      key: step.id,
      tone: "wait",
      view: (
        <div className="fs-agent-gate fs-agent-check-gate" role="status">
          <span className="fs-agent-pending-title"><b>{t("agent_checks_human_only")}</b></span>
          <p className="fs-agent-pending-text user-content">{step.human!.question}</p>
          <AgentCheckResults step={step} nodes={[...nodesById.values()]} answer={option => answerCheck(step, option)} />
        </div>
      ),
    });
  }
  if (emissionReminder) {
    pendingItems.push({
      key: "emission",
      tone: "wait",
      view: (
        <div className="fs-agent-gate is-inline">
          <span className="fs-agent-pending-title"><b>{t("flow_emit_missing")}</b></span>
          {emissionReminder}
        </div>
      ),
    });
  }
  const renderPending = () => pendingItems.length > 0 && (
    <div className={`fs-agent-pending is-${pendingItems[0].tone}`}>
      {(pendingOpen ? pendingItems : pendingItems.slice(0, 1)).map((item) => (
        <Fragment key={item.key}>{item.view}</Fragment>
      ))}
      {pendingItems.length > 1 && (
        <button type="button" className="fs-agent-pending-more" onClick={() => setPendingOpen((open) => !open)}>
          {pendingOpen ? t("collapse") : t("agent_card_more_pending", { count: pendingItems.length - 1 })}
        </button>
      )}
    </div>
  );

  /* ---------- records (agent.md §4.5) ---------- */
  const triggerText = (round: AgentRound) => round.trigger.kind === "upstream"
    ? t("agent_card_trigger_upstream", {
        title: round.trigger.nodeIds.map((id) => nodesById.get(id)?.title ?? id).join("、"),
      })
    : t(`agent_card_trigger_${round.trigger.kind}`);
  const renderRecords = () => {
    const rounds = agentRounds(nodeSteps, snapshot?.runs ?? [], node.instruction);
    if (!rounds.length) {
      return (
        <div className="node-scroll fs-agent-records">
          <div className="node-empty">
            <Icon name="bolt" />
            <p>{t("agent_card_no_rounds")}</p>
          </div>
        </div>
      );
    }
    return (
      <div className="node-scroll fs-agent-records">
        {rounds.map((round) => {
          const { step } = round;
          const duration = formatStepDuration(step);
          const sent = [
            ...step.sources.map((source, index) => ({
              key: `source-${index}`,
              slot: source.kind === "conclusion" || source.kind === "session" || source.kind === "fork" ? "continuation" : "context",
              name: source.title,
            })),
            ...(step.slotManifest ?? []).filter((entry) => isMessageSlot(entry.slot)).map((entry) => {
              const edge = doc.edges.find((candidate) => candidate.id === entry.edgeId);
              const source = edge && nodesById.get(edge.source);
              return {
                key: entry.edgeId,
                slot: entry.slot as string,
                name: edge && source ? referenceTitle(source, edge) : t("agent_slot_" + entry.slot),
              };
            }),
          ];
          return (
            <article key={step.id} className="fs-agent-round" data-state={step.state}>
              <header className="fs-agent-round-head">
                <i className="fs-agent-round-dot" aria-hidden="true" />
                <b>{t("roundBadge", { round: step.iteration })}</b>
                <span>{triggerText(round)}</span>
                {duration && <span className="fs-agent-num">{duration}</span>}
                {round.tokens !== undefined && (
                  <span className="fs-agent-num">{t("agent_card_tokens", { count: formatTokenCount(round.tokens) })}</span>
                )}
                <span className="fs-agent-round-state">{t(step.state)}</span>
              </header>
              <div className="fs-agent-round-row">
                <span className="fs-agent-gutter">{t("agent_card_sent")}</span>
                <div className="fs-agent-round-body">
                  <p className="fs-agent-round-task user-content">
                    {step.task.trim() || t("agent_card_no_task")}
                    {round.outdatedTask && <span className="fs-agent-outdated">{t("agent_card_outdated")}</span>}
                  </p>
                  {sent.length > 0 && (
                    <div className="fs-agent-attachments">
                      {sent.map((item) => (
                        <span key={item.key} className="fs-slot-chip is-static" data-slot={item.slot} title={item.name}>
                          <SlotMark slot={item.slot} small />
                          <span className="fs-slot-name">{item.name}</span>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
              {(step.output?.trim() || step.error || step.checks?.length) ? (
                <div className="fs-agent-round-row">
                  <span className="fs-agent-gutter">{t("agent_card_returned")}</span>
                  <div className="fs-agent-round-body">
                    {step.output?.trim() && <p className="fs-agent-round-output user-content">{step.output.trim()}</p>}
                    {step.error && <p className="fs-agent-round-error">{step.error}</p>}
                    <AgentCheckResults step={step} nodes={[...nodesById.values()]} answer={option => answerCheck(step, option)} />
                  </div>
                </div>
              ) : null}
              {(step.output?.trim() || node.sessionId) && (
                <footer className="fs-agent-round-actions">
                  {step.output?.trim() && (
                    <button type="button" className="text-button"
                      onClick={() => extractDisplayFrom(node.id, step.output!, step.endSeq, true)}>
                      <Icon name="quote" />
                      <span>{t("quoteMessage")}</span>
                    </button>
                  )}
                  {node.sessionId && (
                    <button type="button" className="text-button" onClick={() => editNode(node.id, { tab: "conversation" })}>
                      <Icon name="chat" />
                      <span>{t("agent_card_locate")}</span>
                    </button>
                  )}
                </footer>
              )}
            </article>
          );
        })}
      </div>
    );
  };

  /* ---------- conversation (agent.md §4.4): DSH's own message list and composer ---------- */
  const renderConversationTab = () => node.sessionId ? (
    <div
      className="agent-embedded-wrap"
      onMouseUp={() => {
        const sel = window.getSelection()?.toString().trim();
        if (sel) setQuoteState({ nodeId: node.id, text: sel });
      }}
    >
      {ui?.quoteText && (
        <div className="quote-selection-bar">
          <span>{t("quoteSelection")}</span>
          <div>
            <button
              type="button"
              className="text-button"
              onClick={() => {
                extractDisplayFrom(node.id, ui.quoteText!, live?.seq, true);
                setQuoteState(null);
              }}
            >
              <Icon name="quote" />
              <span>{t("quoteMessage")}</span>
            </button>
            <button type="button" className="icon-button" onClick={() => setQuoteState(null)}>
              <Icon name="x" />
            </button>
          </div>
        </div>
      )}
      <EmbeddedSession
        node={node}
        bridge={bridge}
        renderConversation={renderConversation}
        onError={reportError}
        onPresenceChange={onPresenceChange}
      />
    </div>
  ) : binding ? (
    <div className="fs-loading">{t("openingConversation")}</div>
  ) : (
    // A fork draft gets its session when the continuation runs; otherwise only a click creates one.
    <div className="fs-agent-unbound">
      {hasForkInbound ? (
        <p>{forkSourceTitle ? t("sessionOriginForkFrom", { title: forkSourceTitle }) : t("forkDraftHint")}</p>
      ) : (
        <button type="button" className="button" onClick={openConversation}>
          <Icon name="chat" />
          <span>{t("agent_card_start_conversation")}</span>
        </button>
      )}
    </div>
  );

  return (
    <div className="agent-body fs-agent-card">
      {placement !== "conversation" && (
        <div className="fs-agent-tabs" role="tablist" aria-label={node.title}>
          {tabs.map((tab) => (
            <button
              key={tab}
              type="button"
              role="tab"
              aria-selected={effectiveTab === tab}
              onClick={() => tab === "conversation" ? openConversation() : editNode(node.id, { tab })}
            >
              <span>
                {t(tab === "task" ? "overviewTab"
                  : tab === "conversation" ? "conversationTab"
                    : tab === "execution" ? "agent_card_tab_records"
                      : "teamCrewTab")}
              </span>
              {tab === "task" && needsRepair && effectiveTab !== "task" && (
                <i className="fs-agent-tab-dot is-danger" title={t("agent_card_repair_hint")} />
              )}
              {tab === "conversation" && unread && <i className="fs-agent-tab-dot" title={t("agent_card_unread")} />}
              {tab === "execution" && nodeSteps.length > 0 && <small>{nodeSteps.length}</small>}
              {tab === "crew" && teamSlots.length > 0 && <small>{teamSlots.length}</small>}
            </button>
          ))}
        </div>
      )}

      {renderPending()}

      {effectiveTab === "crew" ? (
        <CrewFrame
          node={node}
          nodes={crewNodes}
          snapshot={snapshot}
          status={state}
          routes={modelRoutes}
          onEditTeam={(teamConfig) => editNode(node.id, { teamConfig })}
          onOpen={(rowId) => openTeam(node.id, rowId)}
        />
      ) : effectiveTab === "conversation" ? (
        renderConversationTab()
      ) : effectiveTab === "execution" ? (
        renderRecords()
      ) : (
        <>
          <div className="node-scroll fs-agent-overview">
            {state !== "running" && state !== "settling" && (
              <NodeExplainChip nodeId={node.id} snapshot={snapshot} bridge={bridge} onError={reportError} />
            )}
            {renderDirectorContext()}
            {renderDirectorQuickPrompts()}
            {renderTaskPanel()}
            {renderAssembly()}
            {renderOutcome()}
          </div>
          {renderFooter()}
        </>
      )}
    </div>
  );
}
