import { Select } from "../ui/Select.tsx";
import { isLoadoutNode } from "../../core/nodes/loadout.ts";
import { useEffect, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { AgentPromptPreview, FlowEdge, FlowspaceDocument, FlowspaceSnapshot } from "../../types.ts";
import type { AgentReferenceSlot } from "../../sdk/index.ts";
import type { CanvasBridge } from "../bridge.ts";
import { Icon } from "../icons.tsx";
import { t } from "../i18n.ts";
import { PromptPreview } from "../surfaces/PromptPreview.tsx";
import { agentAssembly, agentSlotPreviewKey, agentSlots, editableAgentSlots, reorderSlotEdges, slotAccepts, slotEdges, slotIcons,
  slotReferenceReady, slotReferenceRestricted, type AgentSlotLayout } from "./agentSlotLayout.ts";
import type { ConnectingState, EditDocFn } from "./canvasTypes.ts";

export function AgentSlotPanel({ layout, doc, snapshot, bridge, connecting, edit, open, close, inspect, pull }: {
  layout: AgentSlotLayout;
  doc: FlowspaceDocument;
  snapshot: FlowspaceSnapshot | null;
  bridge: CanvasBridge;
  connecting: ConnectingState | null;
  edit: EditDocFn;
  open: () => void;
  close: (delay?: number) => void;
  inspect: (edgeId: string) => void;
  /** Starts a wire drag for a plugged edge, exactly like pulling a wire off an input port. */
  pull: (event: ReactPointerEvent, edge: FlowEdge) => void;
}) {
  const node = doc.nodes.find(node => node.id === layout.nodeId)!;
  const loadout = isLoadoutNode(node);
  const [preview, setPreview] = useState<AgentPromptPreview>();
  const [showPreview, setShowPreview] = useState(false);
  const [error, setError] = useState("");
  const nodes = new Map(doc.nodes.map(node => [node.id, node]));
  const assembly = agentAssembly(doc, node.id);
  const previewKey = agentSlotPreviewKey(doc, node.id, snapshot);
  useEffect(() => {
    if (loadout) return;
    let active = true;
    void bridge.agentPromptPreview({ nodeId: node.id }).then(value => {
      if (active) { setPreview(value); setError(""); }
    }, cause => { if (active) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { active = false; };
  }, [bridge, node.id, previewKey, loadout]);
  const keepOpenTarget = (target: EventTarget | null) => target instanceof Element && Boolean(target.closest(
    `[data-agent-slot-panel="${node.id}"], [data-agent-slot-corridor="${node.id}"], [data-node-id="${node.id}"][data-port-kind="reference"][data-port-direction="in"]`,
  ));
  const sourceIds = connecting?.kind === "reference" && connecting.anchor.direction !== "in" ? connecting.fromIds : [];
  const reorder = (slot: AgentReferenceSlot, edgeId: string, beforeId?: string) => edit(document => {
    reorderSlotEdges(document, node.id, slot, edgeId, beforeId);
  });
  const pulled = connecting?.reconnectingEdge?.id;
  // Pressing anywhere on a row except its tools picks the wire up; a press without movement still opens it in the inspector.
  const pullFrom = (edge: FlowEdge) => (event: ReactPointerEvent) => {
    if ((event.target as Element).closest(".fs-slot-actions, input, label, select")) return;
    pull(event, edge);
  };
  const disconnect = (edgeId: string) => edit(document => { document.edges = document.edges.filter(item => item.id !== edgeId); });
  const slotRows = (loadout ? editableAgentSlots : agentSlots).map(slot => {
    const edges = slotEdges(doc, node.id, slot);
    const tokens = edges.reduce((sum, edge) => sum + (preview?.sections.find(section => section.edgeId === edge.id)?.tokens
      ?? Math.ceil(((edge.kind === "reference" ? edge.snapshotText : undefined) ?? nodes.get(edge.source)?.text ?? "").length / 4)), 0);
    return { slot, edges, tokens };
  });
  // Identity text lands in the native system prompt; this mode decides whether it is appended, replaces the persona, or replaces it all.
  const identityMode = node.identityMode ?? "append";
  const totalTokens = slotRows.reduce((sum, row) => sum + row.tokens, 0);
  // The panel grows out of the port it belongs to.
  const eased = 1 - (1 - layout.progress) ** 3;
  const opensLeft = layout.panelBox.x < layout.portPoint.x;
  const originY = Math.max(0, Math.min(layout.panelBox.h, layout.portPoint.y - layout.panelBox.y));
  // A short cable joins the panel's bus to the agent's reference port, so the panel reads as wired into it.
  const cable = opensLeft ? {
    x: layout.panelBox.x + layout.panelBox.w, y: Math.max(layout.panelBox.y + 16, layout.portPoint.y),
    w: Math.max(0, layout.portPoint.x - 8 - layout.panelBox.x - layout.panelBox.w),
  } : null;
  const socket = <span className="fs-slot-socket" aria-hidden="true"><i /></span>;
  return <>
    <div className="fs-hub-corridor fs-agent-slot-corridor" data-agent-slot-corridor={node.id} style={{ left: layout.corridorBox.x, top: layout.corridorBox.y,
      width: layout.corridorBox.w, height: layout.corridorBox.h }} onPointerEnter={open} onPointerMove={open}
      onPointerLeave={event => { if (!keepOpenTarget(event.relatedTarget)) close(); }} />
    {cable && cable.w > 0 && <svg className="fs-agent-slot-cable" aria-hidden="true" width={cable.w} height={12} viewBox={`0 0 ${cable.w} 12`}
      style={{ left: cable.x, top: cable.y - 6, opacity: Math.min(1, layout.progress * 1.4), transform: `scaleX(${eased})` }}>
      <path className="fs-slot-cable-line" d={`M0 6H${cable.w}`} />
      <path className="fs-slot-cable-flow" d={`M0 6H${cable.w}`} />
      <circle className="fs-slot-cable-joint" cx={0} cy={6} r={3} />
    </svg>}
    <aside className="fs-agent-slots" aria-label={t("agent_slots_title")} data-agent-slot-panel={node.id} data-preview-open={showPreview || undefined}
      data-side={opensLeft ? "left" : "right"} data-wiring={sourceIds.length ? "" : undefined}
      style={{ left: layout.panelBox.x, top: layout.panelBox.y, width: layout.panelBox.w, maxHeight: layout.panelBox.h,
        opacity: Math.min(1, layout.progress * 1.6),
        transform: `translateX(${(1 - eased) * (opensLeft ? 6 : -6)}px) scale(${0.96 + 0.04 * eased})`,
        transformOrigin: `${opensLeft ? "100%" : "0%"} ${originY}px` }}
      onPointerEnter={open} onPointerMove={open} onPointerLeave={event => {
        if (!showPreview && !keepOpenTarget(event.relatedTarget) && !event.currentTarget.contains(document.activeElement)) close();
      }}
      onFocusCapture={open} onBlurCapture={event => {
        if (!showPreview && !keepOpenTarget(event.relatedTarget) && !event.currentTarget.matches(":hover")) close();
      }}
      onPointerDown={event => { event.stopPropagation(); open(); }} onWheel={event => event.stopPropagation()}
      onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); close(0); } }}>
      <header className="fs-slots-head">
        <strong className="fs-slots-title" title={node.title}>{t(loadout ? "loadout_title" : "agent_slots_title")}</strong>
        {!loadout && totalTokens > 0 && <span className="fs-slots-total">{t("agent_slot_tokens", { count: totalTokens })}</span>}
        {!loadout && <button className="fs-slots-btn" type="button" title={t("agent_prompt_preview")} aria-label={t("agent_prompt_preview")}
          onClick={() => { open(); setShowPreview(true); }}><Icon name="eye" /></button>}
      </header>
      <div className="fs-agent-slot-list">
        {!!assembly.mounts.length && <section className="fs-agent-slot slot-loadout is-filled fs-loadout-mounts" aria-label={t("loadout_mounted")}>
          <div className="fs-agent-slot-heading">{socket}<Icon name="box" /><strong>{t("loadout_mounted")}</strong>
            <small>{assembly.mounts.length}</small></div>
          <ul className="fs-slot-sources">
            {assembly.mounts.map(edge => edge.kind === "reference" && <li className={"fs-agent-slot-source fs-loadout-mount is-pullable" + (pulled === edge.id ? " is-dragging" : "")}
              data-loadout-mount={edge.id} key={edge.id} onPointerDown={pullFrom(edge)}>
              <button type="button" className="fs-slot-source-title" onClick={() => inspect(edge.id)}>{nodes.get(edge.source)?.title}</button>
              <label className="fs-loadout-readonly" title={t("loadout_read_only_hint")}>
                <input type="checkbox" checked={!!edge.readOnlyOverride} onChange={event => edit(document => {
                  const target = document.edges.find(item => item.id === edge.id);
                  if (target?.kind === "reference") target.readOnlyOverride = event.target.checked;
                })} /><span>{t("loadout_read_only")}</span>
              </label>
              <span className="fs-slot-actions">
                <button type="button" className="fs-slots-btn is-danger" aria-label={t("agent_slot_disconnect")} title={t("agent_slot_disconnect")}
                  onClick={() => disconnect(edge.id)}><Icon name="x" /></button>
              </span>
            </li>)}
          </ul>
        </section>}
        {slotRows.map(({ slot, edges, tokens }) => {
          const editable = editableAgentSlots.includes(slot);
          const accepting = editable && (!sourceIds.length || sourceIds.some(id => {
            const source = nodes.get(id); return source && slotAccepts(source, slot, connecting?.anchor.sourcePort);
          }));
          const dropping = sourceIds.length > 0;
          const meta = edges.length ? (slot === "task" ? "" : t("agent_slot_tokens", { count: tokens }))
            : dropping && accepting ? t("agent_slot_empty") : !editable ? t(slot === "task" ? "agent_slot_task_hint" : "agent_slot_later") : "";
          const directEdges = edges.filter(edge => doc.edges.includes(edge));
          return <section key={slot} className={["fs-agent-slot", "slot-" + slot, edges.length ? "is-filled" : "is-empty", !editable && "is-readonly",
            dropping && (accepting ? "is-available" : "is-unavailable"), connecting?.snappedTarget?.slot === slot && "is-drop-target"].filter(Boolean).join(" ")}
            data-node-id={node.id} data-agent-slot={editable ? slot : undefined}
            data-port-direction={editable ? "in" : undefined} data-port-kind={editable ? "reference" : undefined} data-port-id={editable ? "in" : undefined}>
            <div className="fs-agent-slot-heading">
              {socket}
              <Icon name={slotIcons[slot]} />
              <strong>{t("agent_slot_" + slot)}</strong>
              {edges.length > 1 && <span className="fs-slot-count">{edges.length}</span>}
              {meta && <small>{meta}</small>}
            </div>
            {!!edges.length && <ul className="fs-slot-sources">{edges.map(edge => {
              const source = nodes.get(edge.source);
              if (!source) return null;
              const reference = assembly.references.find(reference => reference.edge.id === edge.id);
              const inherited = !!reference?.via.length;
              const refEdge = edge.kind === "reference" ? edge : undefined;
              const editableEdge = editable && !inherited && !!refEdge;
              const pullable = !inherited && (editable || slot === "task");
              const directIndex = directEdges.findIndex(item => item.id === edge.id);
              const warning = slot === "identity" && source.kind === "agent";
              const diagnostic = snapshot?.diagnostics?.find(item => item.edgeId === edge.id || item.edgeId === reference?.originEdgeId);
              const ready = loadout || !!reference && slotReferenceReady(reference, preview, snapshot);
              const restricted = !!reference && slotReferenceRestricted(reference);
              const state = diagnostic ? "error" : restricted ? "restricted" : ready ? "ready" : "pending";
              const stateLabel = t(diagnostic ? "flow_graph_repair" : restricted ? "loadout_read_only" : ready ? "agent_slot_ready" : "agent_slot_pending");
              const pinned = slot === "context" && refEdge?.slotPin === "turn";
              return <li className={["fs-agent-slot-source", warning && "is-warning", inherited && "is-inherited", pullable && "is-pullable", pulled === edge.id && "is-dragging"].filter(Boolean).join(" ")}
                key={edge.id} data-reference-edge={edge.id} data-reference-slot={slot} onPointerDown={pullable ? pullFrom(edge) : undefined}>
                {slot === "task" ? <i className="fs-slot-state is-link" aria-hidden="true" />
                  : <i className={"fs-slot-state is-" + state} role="img" aria-label={stateLabel} title={diagnostic?.message || (restricted ? t("loadout_read_only_hint") : stateLabel)} />}
                <button type="button" className="fs-slot-source-title" title={warning ? t("agent_slot_agent_identity") : source.title}
                  onClick={() => inspect(reference?.originEdgeId ?? edge.id)}>{refEdge?.slotLabel || source.title}</button>
                {inherited && <span className="fs-slot-origin" title={reference!.via.map(id => nodes.get(id)?.title).join(" → ")}>
                  {t("agent_slot_from", { title: nodes.get(reference!.via[0])?.title ?? "" })}</span>}
                {pinned && <Icon name="pin" className="ic fs-slot-pinned" />}
                {!inherited && <span className="fs-slot-actions">
                  {editableEdge && slot === "context" && <button type="button" className="fs-slots-btn" title={t(pinned ? "agent_slot_turn" : "agent_slot_live")}
                    aria-label={t(pinned ? "agent_slot_turn" : "agent_slot_live")} aria-pressed={pinned}
                    onClick={() => edit(document => { const wire = document.edges.find(item => item.id === edge.id); if (wire?.kind === "reference") wire.slotPin = pinned ? "live" : "turn"; })}><Icon name="pin" /></button>}
                  {editableEdge && directEdges.length > 1 && <>
                    <button type="button" className="fs-slots-btn" aria-label={t("flow_form_up")} title={t("flow_form_up")} disabled={!directIndex}
                      onClick={() => reorder(slot, edge.id, directEdges[directIndex - 1]?.id)}><Icon name="arrowUp" /></button>
                    <button type="button" className="fs-slots-btn" aria-label={t("flow_form_down")} title={t("flow_form_down")} disabled={directIndex === directEdges.length - 1}
                      onClick={() => reorder(slot, edge.id, directEdges[directIndex + 2]?.id)}><Icon name="arrowDown" /></button>
                  </>}
                  {editableEdge && <Select bare className="fs-slots-btn fs-slot-move" title={t("agent_slot_move")} aria-label={t("agent_slot_move")}
                    value={slot} trigger={<Icon name="sort" />}
                    onChange={event => edit(document => { const wire = document.edges.find(item => item.id === edge.id); if (wire?.kind === "reference") { wire.slot = event.target.value as AgentReferenceSlot; wire.slotOrder = 0; } })}>
                    {editableAgentSlots.filter(next => slotAccepts(source, next, edge.sourcePort)).map(next => <option key={next} value={next}>{t("agent_slot_" + next)}</option>)}
                  </Select>}
                  <button type="button" className="fs-slots-btn is-danger" aria-label={t("agent_slot_disconnect")} title={t("agent_slot_disconnect")}
                    onClick={() => disconnect(edge.id)}><Icon name="x" /></button>
                </span>}
              </li>;
            })}</ul>}
            {slot === "identity" && !loadout && <>
              <label className="fs-slot-mode" title={t("agent_identity_mode")}>
                <span>{t("agent_identity_mode_short")}</span>
                <Select bare className={"fs-slot-mode-chip is-" + identityMode} aria-label={t("agent_identity_mode")} value={identityMode}
                  trigger={<>{t("agent_identity_short_" + identityMode)}<Icon name="chevronDown" className="ic fs-select-chev" /></>}
                  onChange={event => edit(document => {
                    document.nodes.find(item => item.id === node.id)!.identityMode = event.target.value as typeof identityMode;
                  })}>
                  {(["append", "persona", "exclusive"] as const).map(mode => <option key={mode} value={mode}>{t("agent_identity_" + mode)}</option>)}
                </Select>
              </label>
              {identityMode === "exclusive" && <p className="fs-slot-mode-warning" role="status">{t("agent_identity_exclusive_warning")}</p>}
            </>}
          </section>;
        })}
      </div>
      {(loadout || !!preview?.contextUpdates) && <footer className="fs-slots-foot">
        {loadout ? t("loadout_hint") : t("agent_slot_updates", { count: preview!.contextUpdates })}</footer>}
      {error && <p className="fs-slot-error" role="status">{error}</p>}
    </aside>
    {showPreview && <PromptPreview node={node} bridge={bridge} onClose={() => { setShowPreview(false); open(); }} />}
  </>;
}
