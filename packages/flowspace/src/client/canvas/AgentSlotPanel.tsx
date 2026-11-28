import { isLoadoutNode } from "../../core/nodes/loadout.ts";
import { useEffect, useState } from "react";
import type { AgentPromptPreview, FlowspaceDocument, FlowspaceSnapshot } from "../../types.ts";
import type { AgentReferenceSlot } from "../../sdk/index.ts";
import type { CanvasBridge } from "../bridge.ts";
import { Icon } from "../icons.tsx";
import { t } from "../i18n.ts";
import { PromptPreview } from "../surfaces/PromptPreview.tsx";
import { agentAssembly, agentSlotPreviewKey, agentSlots, editableAgentSlots, reorderSlotEdges, slotAccepts, slotEdges, slotIcons,
  slotReferenceReady, slotReferenceRestricted, type AgentSlotLayout } from "./agentSlotLayout.ts";
import type { ConnectingState, EditDocFn } from "./canvasTypes.ts";

export function AgentSlotPanel({ layout, doc, snapshot, bridge, connecting, edit, open, close, inspect }: {
  layout: AgentSlotLayout;
  doc: FlowspaceDocument;
  snapshot: FlowspaceSnapshot | null;
  bridge: CanvasBridge;
  connecting: ConnectingState | null;
  edit: EditDocFn;
  open: () => void;
  close: (delay?: number) => void;
  inspect: (edgeId: string) => void;
}) {
  const node = doc.nodes.find(node => node.id === layout.nodeId)!;
  const loadout = isLoadoutNode(node);
  const [preview, setPreview] = useState<AgentPromptPreview>();
  const [showPreview, setShowPreview] = useState(false);
  const [error, setError] = useState("");
  const [dragged, setDragged] = useState<string>();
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
  return <>
    <div className="fs-hub-corridor fs-agent-slot-corridor" data-agent-slot-corridor={node.id} style={{ left: layout.corridorBox.x, top: layout.corridorBox.y,
      width: layout.corridorBox.w, height: layout.corridorBox.h }} onPointerEnter={open} onPointerMove={open}
      onPointerLeave={event => { if (!keepOpenTarget(event.relatedTarget)) close(); }} />
    <aside className="fs-agent-slots" aria-label={t("agent_slots_title")} data-agent-slot-panel={node.id} data-preview-open={showPreview || undefined}
      style={{ left: layout.panelBox.x, top: layout.panelBox.y, width: layout.panelBox.w, maxHeight: layout.panelBox.h,
        opacity: layout.progress, transform: "translateY(" + (1 - layout.progress) * 6 + "px)" }}
      onPointerEnter={open} onPointerMove={open} onPointerLeave={event => {
        if (!showPreview && !keepOpenTarget(event.relatedTarget) && !event.currentTarget.contains(document.activeElement)) close();
      }}
      onFocusCapture={open} onBlurCapture={event => {
        if (!showPreview && !keepOpenTarget(event.relatedTarget) && !event.currentTarget.matches(":hover")) close();
      }}
      onPointerDown={event => { event.stopPropagation(); open(); }} onWheel={event => event.stopPropagation()}
      onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); close(0); } }}>
      <header><div><strong>{t(loadout ? "loadout_title" : "agent_slots_title")}</strong><small>{node.title}</small></div>
        {!loadout && <button className="icon-button" type="button" title={t("agent_prompt_preview")} aria-label={t("agent_prompt_preview")}
          onClick={() => { open(); setShowPreview(true); }}><Icon name="eye" /></button>}</header>
      <div className="fs-agent-slot-meta">{loadout ? t("loadout_hint") : t("agent_slot_updates", { count: preview?.contextUpdates ?? 0 })}</div>
      <div className="fs-agent-slot-list">
      {!!assembly.mounts.length && <section className="fs-loadout-mounts" aria-label={t("loadout_mounted")}>
        <div className="fs-agent-slot-heading"><Icon name="box" /><strong>{t("loadout_mounted")}</strong><small>{assembly.mounts.length}</small></div>
        {assembly.mounts.map(edge => {
          if (edge.kind !== "reference") return null;
          return <div className="fs-loadout-mount" data-loadout-mount={edge.id} key={edge.id}>
          <button type="button" className="fs-slot-source-title" onClick={() => inspect(edge.id)}>{nodes.get(edge.source)?.title}</button>
          <label className="fs-loadout-readonly" title={t("loadout_read_only_hint")}>
            <input type="checkbox" checked={!!edge.readOnlyOverride} onChange={event => edit(document => {
              const target = document.edges.find(item => item.id === edge.id);
              if (target?.kind === "reference") target.readOnlyOverride = event.target.checked;
            })} /><span>{t("loadout_read_only")}</span>
          </label>
          <button type="button" className="icon-button" aria-label={t("agent_slot_disconnect")} title={t("agent_slot_disconnect")}
            onClick={() => edit(document => { document.edges = document.edges.filter(item => item.id !== edge.id); })}><Icon name="x" /></button>
        </div>;
        })}
      </section>}
      {(loadout ? editableAgentSlots : agentSlots).map(slot => {
        const edges = slotEdges(doc, node.id, slot);
        const editable = editableAgentSlots.includes(slot);
        const accepting = editable && (!sourceIds.length || sourceIds.some(id => {
          const source = nodes.get(id); return source && slotAccepts(source, slot, connecting?.anchor.sourcePort);
        }));
        const tokens = edges.reduce((sum, edge) => sum + (preview?.sections.find(section => section.edgeId === edge.id)?.tokens
          ?? Math.ceil(((edge.kind === "reference" ? edge.snapshotText : undefined) ?? nodes.get(edge.source)?.text ?? "").length / 4)), 0);
        return <section key={slot} className={["fs-agent-slot", !editable && "is-readonly", sourceIds.length && (accepting ? "is-available" : "is-unavailable"),
          connecting?.snappedTarget?.slot === slot && "is-drop-target"].filter(Boolean).join(" ")}
          data-node-id={node.id} data-agent-slot={editable ? slot : undefined}
          data-port-direction={editable ? "in" : undefined} data-port-kind={editable ? "reference" : undefined} data-port-id={editable ? "in" : undefined}
          onDragOver={event => { if (dragged && edges.some(edge => edge.id === dragged)) event.preventDefault(); }}
          onDrop={event => { event.preventDefault(); event.stopPropagation(); if (dragged) reorder(slot, dragged); setDragged(undefined); }}>
          <div className="fs-agent-slot-heading"><Icon name={slotIcons[slot]} /><strong>{t("agent_slot_" + slot)}</strong>
            <small>{edges.length ? t("agent_slot_tokens", { count: tokens }) : editable ? t("agent_slot_empty") : t(slot === "task" ? "agent_slot_task_hint" : "agent_slot_later")}</small></div>
          {edges.map((edge) => {
            const source = nodes.get(edge.source);
            if (!source) return null;
            const refEdge = edge.kind === "reference" ? edge : undefined;
            const reference = assembly.references.find(reference => reference.edge.id === edge.id);
            const inherited = !!reference?.via.length;
            const editableEdge = editable && !inherited && !!refEdge;
            const directEdges = edges.filter(edge => doc.edges.includes(edge));
            const directIndex = directEdges.findIndex(item => item.id === edge.id);
            const warning = slot === "identity" && source.kind === "agent";
            const diagnostic = snapshot?.diagnostics?.find(item => item.edgeId === edge.id || item.edgeId === reference?.originEdgeId);
            const ready = loadout || !!reference && slotReferenceReady(reference, preview, snapshot);
            const restricted = !!reference && slotReferenceRestricted(reference);
            return <div className={"fs-agent-slot-source" + (warning ? " is-warning" : "") + (inherited ? " is-inherited" : "")} key={edge.id}
              data-reference-edge={edge.id} data-reference-slot={slot}
              draggable={editableEdge} onDragStart={event => { event.stopPropagation(); setDragged(edge.id); event.dataTransfer.setData("application/x-flowspace-slot-edge", edge.id); }}
              onDragEnd={() => setDragged(undefined)} onDragOver={event => { if (dragged) event.preventDefault(); }}
              onDrop={event => { event.preventDefault(); event.stopPropagation(); if (dragged) reorder(slot, dragged, edge.id); setDragged(undefined); }}>
              <button type="button" className="fs-slot-source-title" title={warning ? t("agent_slot_agent_identity") : source.title}
                onClick={() => inspect(reference?.originEdgeId ?? edge.id)}>{refEdge?.slotLabel || source.title}</button>
              {inherited && <span className="fs-slot-origin" title={reference!.via.map(id => nodes.get(id)?.title).join(" → ")}>
                {t("agent_slot_from", { title: nodes.get(reference!.via[0])?.title ?? "" })}</span>}
              {slot !== "task" && <span className="fs-slot-source-state" title={diagnostic?.message || (restricted ? t("loadout_read_only_hint") : undefined)}>
                {t(diagnostic ? "flow_graph_repair" : restricted ? "loadout_read_only" : ready ? "agent_slot_ready" : "agent_slot_pending")}</span>}
              {editableEdge && refEdge && slot === "context" && <button type="button" className="icon-button" title={t(refEdge.slotPin === "turn" ? "agent_slot_turn" : "agent_slot_live")}
                aria-label={t(refEdge.slotPin === "turn" ? "agent_slot_turn" : "agent_slot_live")} aria-pressed={refEdge.slotPin === "turn"}
                onClick={() => edit(document => { const w = document.edges.find(item => item.id === edge.id); if (w?.kind === "reference") w.slotPin = refEdge.slotPin === "turn" ? "live" : "turn"; })}><Icon name="pin" /></button>}
              {editableEdge && <select className="fs-slot-select" aria-label={t("agent_slot_move")} value={slot}
                onChange={event => edit(document => { const wire = document.edges.find(item => item.id === edge.id); if (wire?.kind === "reference") { wire.slot = event.target.value as AgentReferenceSlot; wire.slotOrder = 0; } })}>
                {editableAgentSlots.filter(next => slotAccepts(source, next, edge.sourcePort)).map(next => <option key={next} value={next}>{t("agent_slot_" + next)}</option>)}
              </select>}
              {editableEdge && directEdges.length > 1 && <div className="fs-slot-sort">
                <button type="button" className="icon-button" aria-label={t("flow_form_up")} disabled={!directIndex}
                  onClick={() => reorder(slot, edge.id, directEdges[directIndex - 1]?.id)}><span aria-hidden="true">↑</span></button>
                <button type="button" className="icon-button" aria-label={t("flow_form_down")} disabled={directIndex === directEdges.length - 1}
                  onClick={() => reorder(slot, edge.id, directEdges[directIndex + 2]?.id)}><span aria-hidden="true">↓</span></button>
              </div>}
              {!inherited && <button type="button" className="icon-button" aria-label={t("agent_slot_disconnect")} title={t("agent_slot_disconnect")}
                onClick={() => edit(document => { document.edges = document.edges.filter(item => item.id !== edge.id); })}><Icon name="x" /></button>}
            </div>;
          })}
        </section>;
      })}</div>
      {error && <p className="fs-slot-error" role="status">{error}</p>}
    </aside>
    {showPreview && <PromptPreview node={node} bridge={bridge} onClose={() => { setShowPreview(false); open(); }} />}
  </>;
}
