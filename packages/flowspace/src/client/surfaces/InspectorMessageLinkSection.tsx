import { Select } from "../ui/Select.tsx";
import { useEffect, useState } from "react";
import { canLinkMessage } from "../../core/messages.ts";
import type { MessageEnvelope, MessageLink } from "../../sdk/index.ts";
import type { FlowspaceDocument, FlowspaceSnapshot } from "../../types.ts";
import type { CanvasBridge } from "../bridge.ts";
import { t } from "../i18n.ts";
import { Icon } from "../icons.tsx";
import { GraphDiagnostics } from "./GraphDiagnostics.tsx";

export function InspectorMessageLinkSection({ doc, snapshot, bridge, link, edit, remove, setPaused }: {
  doc: FlowspaceDocument; snapshot: FlowspaceSnapshot | null; bridge?: CanvasBridge; link: MessageLink;
  edit: (id: string, patch: Partial<MessageLink>) => void; remove: () => void; setPaused: (paused: boolean) => void;
}) {
  const [messages, setMessages] = useState<MessageEnvelope[]>([]);
  const [cursor, setCursor] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const summary = snapshot?.messageSummaries?.find(summary => summary.linkId === link.id);
  const title = (nodeId: string) => doc.nodes.find(node => node.id === nodeId)?.title ?? nodeId;
  const load = async (more = false) => {
    if (!bridge) return;
    setBusy(true); setError("");
    try {
      const result = await bridge.messageHistory({ linkId: link.id, ...(more && cursor ? { cursor } : {}) });
      setMessages(previous => more ? [...previous, ...result.messages.filter(message => !previous.some(old => old.id === message.id))] : result.messages);
      setCursor(result.nextCursor);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  useEffect(() => { setMessages([]); setCursor(undefined); void load(); }, [link.id, bridge]);
  const recentVersion = summary?.recent.map(message => message.id + ":" + message.state + ":" + message.updatedAt).join("|");
  useEffect(() => { if (recentVersion) void load(); }, [recentVersion]);
  const action = async (work: () => Promise<void>) => {
    setBusy(true); setError("");
    try { await work(); await load(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  return <div className="inspector-content fs-message-inspector">
    <span className="eyebrow">{t("message_link")}</span><h2>{title(link.a.nodeId)} <span>↔</span> {title(link.b.nodeId)}</h2>
    <GraphDiagnostics edge diagnostics={snapshot?.diagnostics?.filter(item => item.messageLinkId === link.id)} />
    <label className="fs-field"><span className="field-label">{t("name")}</span><input className="text-field" value={link.title ?? ""}
      onChange={event => edit(link.id, { title: event.target.value || undefined })} /></label>
    <label className="switch-row"><span>{t("message_enabled")}</span><button type="button" role="switch" className="switch" aria-checked={link.enabled}
      aria-label={t("message_enabled")} onClick={() => edit(link.id, { enabled: !link.enabled })} /></label>
    <label className="switch-row"><span>{t("message_pause_all")}</span><button type="button" role="switch" className="switch" aria-checked={!!doc.settings.messagesPaused}
      aria-label={t("message_pause_all")} onClick={() => setPaused(!doc.settings.messagesPaused)} /></label>
    <label className="fs-field"><span className="field-label">{t("message_direction")}</span><Select className="text-field select-field" value={link.direction}
      onChange={event => edit(link.id, { direction: event.target.value as MessageLink["direction"] })}>
      {(["both", "a-to-b", "b-to-a"] as const).map(direction => <option key={direction} value={direction}
        disabled={!canLinkMessage(doc, link.a, link.b, { direction, excludeLinkId: link.id }).ok}>{direction === "both" ? t("message_both")
          : direction === "a-to-b" ? title(link.a.nodeId) + " → " + title(link.b.nodeId) : title(link.b.nodeId) + " → " + title(link.a.nodeId)}</option>)}
    </Select></label>
    {(["a", "b"] as const).map(side => {
      const endpoint = link[side], delivery = link.delivery[side], node = doc.nodes.find(node => node.id === endpoint.nodeId);
      const grant = summary?.grants?.find(grant => grant.nodeId === endpoint.nodeId);
      return <section className="fs-message-endpoint" key={side}><h3>{t("message_receive_at", { name: title(endpoint.nodeId) })}</h3>
        <label className="fs-field"><span className="field-label">{t("message_when_busy")}</span><Select className="text-field select-field" value={delivery.whenBusy}
          onChange={event => edit(link.id, { delivery: { ...link.delivery, [side]: { ...delivery, whenBusy: event.target.value } } })}>
          {(["next-step", "next-turn", "hold"] as const).map(value => <option key={value} value={value}>{t("message_busy_" + value)}</option>)}
        </Select></label>
        <label className="fs-field"><span className="field-label">{t("message_when_idle")}</span><Select className="text-field select-field" value={delivery.whenIdle}
          onChange={event => edit(link.id, { delivery: { ...link.delivery, [side]: { ...delivery, whenIdle: event.target.value } } })}>
          <option value="hold">{t("message_idle_hold")}</option><option value="wake">{t("message_idle_wake")}</option>
        </Select></label>
        {bridge && <>
          <label className="switch-row"><span>{t("message_allow_wake")}</span><button type="button" role="switch" className="switch" disabled={busy}
            aria-checked={!!grant?.allowWake} aria-label={t("message_allow_wake")}
            onClick={() => void action(() => bridge.setMessageGrant({ linkId: link.id, nodeId: endpoint.nodeId, allowWake: !grant?.allowWake }))} /></label>
          {node?.kind === "flow" && <label className="switch-row"><span>{t("message_trust_endpoint")}</span><button type="button" role="switch" className="switch" disabled={busy}
            aria-checked={!!grant?.trusted} aria-label={t("message_trust_endpoint")}
            onClick={() => void action(() => bridge.setMessageGrant({ linkId: link.id, nodeId: endpoint.nodeId, trusted: !grant?.trusted }))} /></label>}
        </>}
      </section>;
    })}
    <section className="fs-message-limits"><h3>{t("message_limits")}</h3>{(["maxHops", "perMinute"] as const).map(key => <label className="fs-field" key={key}>
      <span className="field-label">{t("message_limit_" + key)}</span><input className="text-field" type="number" min={1} step={1} value={link.limits[key]}
        onChange={event => { if (event.target.value && event.target.validity.valid) edit(link.id, { limits: { ...link.limits, [key]: event.target.valueAsNumber } }); }} />
    </label>)}</section>
    <section className="fs-message-history"><header><h3>{t("message_history")}</h3><button className="icon-button" type="button" disabled={busy} aria-label={t("refresh")}
      onClick={() => void load()}><Icon name="refresh" /></button></header>
      {summary && <p className="fs-message-counts">{Object.entries(summary.counts).filter(([, count]) => count > 0).map(([state, count]) => t("message_state_" + state) + " " + count).join(" · ")}</p>}
      {error && <p className="fs-slot-error" role="alert">{error}</p>}
      {!messages.length && !busy && <p className="muted">{t("message_history_empty")}</p>}
      {messages.map(message => <article key={message.id} className="fs-message-entry"><header><strong>{title(message.from.nodeId)} → {title(message.to.nodeId)}</strong><small>{t("message_state_" + message.state)}</small></header>
        <time>{new Date(message.createdAt).toLocaleString()}</time>
        {message.taint && <p className="fs-slot-warning">{t("message_untrusted_warning")}</p>}
        {message.reason && <p className="fs-message-reason">{t("message_reason_" + message.reason) === "message_reason_" + message.reason ? message.reason : t("message_reason_" + message.reason)}</p>}
        <pre>{message.parts.map(part => part.text).join("\n")}</pre>
        {message.state === "held" && bridge && <div className="button-row"><button type="button" className="button-quiet" disabled={busy}
          onClick={() => void action(() => bridge.releaseMessage({ id: message.id }))}>{t("message_release")}</button>
          <button type="button" className="text-button" disabled={busy} onClick={() => void action(() => bridge.discardMessage({ id: message.id }))}>{t("message_discard")}</button></div>}
      </article>)}
      {cursor && <button type="button" className="button-quiet" disabled={busy} onClick={() => void load(true)}>{t("message_more")}</button>}
    </section>
    {!!link.waypoints?.length && <button className="text-button" type="button" onClick={() => edit(link.id, { waypoints: [] })}>{t("clearWaypoints")}</button>}
    <button className="text-button danger" type="button" onClick={remove}><Icon name="trash" />{t("deleteConnection")}</button>
  </div>;
}
