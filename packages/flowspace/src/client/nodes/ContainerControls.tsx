import { Select } from "../ui/Select.tsx";
import { useState } from "react";
import { normalizeBoardColumns } from "../../core/board.ts";
import { appendsToTarget, containerPermission, isUserChange } from "../../core/containers.ts";
import { isSourceLine, noteAddition } from "../../core/note.ts";
import type { ContainerChange, ContainerEntry, ContinuationEdge, FlowNode, FlowspaceDocument, FlowspaceSnapshot, ReferenceEdge } from "../../types.ts";
import type { CanvasBridge } from "../bridge.ts";
import { Icon } from "../icons.tsx";
import { t } from "../i18n.ts";
import { formatDate } from "../surfaces/formatters.ts";
import { TeamAvatar } from "../TeamControls.tsx";
import type { EdgePatch } from "../canvas/canvasTypes.ts";

type Edit = (id: string, patch: EdgePatch) => void;

export function PermissionSettings({ edge, source, edit }: { edge: ReferenceEdge; source: FlowNode; edit: Edit }) {
  const permission = containerPermission(source, edge);
  if (edge.snapshotText !== undefined || edge.snapshotContent) return null;
  const permissions = source.kind === "board" ? ["read", "advance", "edit"] as const : ["read", "edit"] as const;
  return <>
    <span className="field-label">{t("flow_permission")}</span>
    <div className="choice-buttons">
      {permissions.map(value => <button key={value} type="button" className={value === permission ? "selected" : ""}
        aria-pressed={value === permission} onClick={() => edit(edge.id, {
          permission: value, ...(value === "read" ? { ask: false } : {}),
        })}>{t(`flow_permission_${value}`)}</button>)}
    </div>
    <label className="switch-row">
      <span>{t("flow_permission_ask")}</span>
      <button type="button" role="switch" aria-checked={!!edge.ask} aria-label={t("flow_permission_ask")} className="switch"
        disabled={permission === "read"} onClick={() => edit(edge.id, { ask: !edge.ask })} />
    </label>
  </>;
}


export function ToolPermissionSettings({ edge, edit, tainted = false }: { edge: ReferenceEdge; edit: Edit; tainted?: boolean }) {
  const mode = edge.ask === undefined ? "default" : edge.ask ? "ask" : "allow";
  return <div className="fs-tool-permission">
    <label className="fs-field"><span className="field-label">{t("flow_tool_approval")}</span>
      <Select className="text-field select-field" value={mode} onChange={event => edit(edge.id, {
        ask: event.target.value === "default" ? undefined : event.target.value === "ask",
      })}>
        <option value="default">{t("flow_tool_approval_default")}</option>
        <option value="ask">{t("flow_permission_ask")}</option>
        <option value="allow">{t("flow_tool_approval_allow")}</option>
      </Select>
    </label>
    <p className={tainted ? "fs-slot-warning" : "inspector-description"} role={tainted ? "status" : undefined}>
      {t(tainted ? "flow_tool_taint_override" : "flow_tool_approval_hint")}
    </p>
  </div>;
}

export function DeliverySettings({ edge, target, edit }: { edge: ContinuationEdge; target: FlowNode; edit: Edit }) {
  if (target.kind === "note") {
    const mode = appendsToTarget(target, edge) ? "append" : "replace";
    const overwrites = mode === "replace" && !!target.text.trim();
    return <>
      <span className="field-label">{t("flow_delivery")}</span>
      <div className="choice-buttons">
        {(["append", "replace"] as const).map(value => <button key={value} type="button" className={value === mode ? "selected" : ""}
          aria-pressed={value === mode} onClick={() => edit(edge.id, { delivery: { mode: value } })}>{t(`note_delivery_${value}`)}</button>)}
      </div>
      <p className={overwrites ? "fs-slot-warning" : "inspector-description"} role={overwrites ? "status" : undefined}>
        {t(`note_delivery_${mode}_hint`)}
      </p>
    </>;
  }
  if (target.kind !== "board") return <p className="inspector-description">{t("flow_delivery_replace")}</p>;
  const delivery = edge.delivery ?? { mode: "lines" as const };
  return <>
    <label className="field-label">
      {t("flow_delivery")}
      <Select className="select-field" value={delivery.mode} onChange={event => edit(edge.id, {
        delivery: { ...delivery, mode: event.target.value as typeof delivery.mode },
      })}>
        {(["lines", "paragraph", "list"] as const).map(mode =>
          <option key={mode} value={mode}>{t(`flow_delivery_${mode}`)}</option>)}
      </Select>
    </label>
    <label className="field-label">
      {t("boardCardColumn")}
      <Select className="select-field" value={delivery.columnId ?? ""} onChange={event => edit(edge.id, {
        delivery: { ...delivery, columnId: event.target.value || undefined },
      })}>
        <option value="">{t("flow_delivery_first_column")}</option>
        {normalizeBoardColumns(target.columns).map(column => <option key={column.id} value={column.id}>{column.name}</option>)}
      </Select>
    </label>
  </>;
}

const summary = (entry: ContainerEntry | null) => !entry ? "∅" : entry.kind === "board"
  ? `${entry.columnId} · ${entry.card.text}` : entry.text;

/** Name of whoever made a change: the Agent card of that session, the source card, or the user. */
export const changeWriter = (nodes: readonly FlowNode[], { sessionId, by }: ContainerChange): string =>
  nodes.find(node => sessionId && node.sessionId === sessionId)?.title ??
  nodes.find(node => node.id === by)?.title ?? (sessionId ? t("nodeKind_agent") : by);

/** A note shows what was written into it; other containers hold one short entry, shown before and after. */
function changeText(change: ContainerChange): string {
  const { before, after } = change;
  if (change.id.startsWith("trust:")) return t("note_history_trusted");
  if (after?.kind !== "note" || before?.kind !== "note") return `${summary(before)} → ${summary(after)}`;
  const [first, ...rest] = (noteAddition(before.text, after.text) ?? after.text).trim().split("\n");
  // The line above the text already says who wrote it and when.
  return (isSourceLine(first) ? rest : [first, ...rest]).join("\n").trim() || summary(null);
}

export function ContainerHistory({ nodeId, doc, snapshot, bridge }: {
  nodeId: string; doc: FlowspaceDocument; snapshot?: FlowspaceSnapshot | null; bridge?: CanvasBridge;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string>();
  const changes = snapshot?.containerChanges?.filter(change => change.nodeId === nodeId).toReversed() ?? [];
  if (!changes.length) return null;
  const isNote = doc.nodes.find(node => node.id === nodeId)?.kind === "note";
  return <details className="fs-var-changes" open={isNote || undefined}>
    <summary>{t("flow_agent_changes")} · {changes.length}</summary>
    <div className="node-scroll">
      {changes.map(change => {
        const writer = changeWriter(doc.nodes, change);
        return <div key={change.id} className="fs-var-change">
          {change.sessionId && <TeamAvatar size="xs" label={writer} seed={change.by} />}
          <span className="fs-var-change-copy" data-kind={isNote ? "note" : undefined} title={`${summary(change.before)} → ${summary(change.after)}`}>
            <small>{formatDate(change.at)} · {writer}</small>
            <span>{changeText(change)}</span>
          </span>
          {change.revertedBy ? <Icon name="check" /> : bridge && !isUserChange(change) &&
            <button type="button" className="text-button" disabled={busy !== undefined} onClick={() => {
              setBusy(change.id);
              setError("");
              void bridge.revertContainerChange(change.id).catch(error => setError(String(error))).finally(() => setBusy(undefined));
            }}>{t("flow_change_revert")}</button>}
        </div>;
      })}
    </div>
    {error && <p role="alert" className="muted">{error}</p>}
  </details>;
}
