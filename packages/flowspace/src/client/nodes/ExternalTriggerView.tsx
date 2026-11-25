import { SandboxWidgetView } from "./SandboxWidgetView.tsx";
import { useState } from "react";
import { nodeFaces } from "../../core/nodes/policy.ts";
import type { ContextSnapshot } from "../../types.ts";
import { t } from "../i18n.ts";
import { Icon } from "../icons.tsx";
import { FlowShell } from "./FlowShell.tsx";
import type { NodeViewProps } from "./types.ts";

export function ExternalTriggerCompact({ node, snapshot }: NodeViewProps) {
  const state = snapshot?.triggers?.find(state => state.id === node.id);
  return <span className="compact-overview-detail">{state?.gap ? t("trigger_gap_short") : state?.queuedCount
    ? t("trigger_queue_count", { count: state.queuedCount }) : t(node.trigger?.enabled ? "flow_trig_enabled" : "flow_trig_disabled")}</span>;
}
export function ExternalTriggerFull(props: NodeViewProps) {
  const { node, snapshot, bridge } = props;
  const faces = nodeFaces(node), status = snapshot?.triggers?.find(status => status.id === node.id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sample, setSample] = useState<ContextSnapshot | null>();
  const [webhook, setWebhook] = useState<string>();
  const work = async (task: () => Promise<unknown>) => {
    setBusy(true); setError("");
    try { await task(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  const queued = status?.queuedCount ?? 0, preview = sample === undefined ? status?.samplePreview : sample;
  return <FlowShell {...props} lead={<span>{t(node.trigger?.enabled ? "flow_trig_enabled" : "flow_trig_disabled")}
    {queued > 0 && " · " + t("trigger_queue_count", { count: queued })}</span>}>
    <SandboxWidgetView {...props} />
    <div className="fs-external-trigger">
      {status?.gap && <p className="fs-slot-warning" role="status">{t("trigger_gap_hint")}</p>}
      {(status?.error || error) && <p className="fs-slot-error" role="alert">{error || status?.error}</p>}
      {status?.pausedReason && <p className="muted">{status.pausedReason}</p>}
      {status?.nextAt && <small>{t("flow_trig_next", { time: new Date(status.nextAt).toLocaleTimeString() })}</small>}
      <div className="button-row">
        {faces.includes("sample") && <button className="button-quiet" type="button" disabled={busy}
          onClick={() => void work(async () => { setSample(await bridge.sampleTrigger({ nodeId: node.id })); })}><Icon name="eye" />{t("trigger_sample")}</button>}
        {faces.includes("manual") && <button className="button button-primary" type="button" disabled={busy}
          onClick={() => void work(() => bridge.launchTrigger(node.id, {}))}><Icon name="play" />{t("flow_trig_launch")}</button>}
      </div>
      {queued > 0 && <div className="fs-trigger-inbox"><strong>{t("trigger_queue_count", { count: queued })}</strong>
        <div className="button-row"><button className="button-quiet" type="button" disabled={busy || !node.trigger?.enabled}
          onClick={() => void work(() => bridge.drainTrigger({ nodeId: node.id }))}>{t("trigger_drain")}</button>
          <button className="text-button" type="button" disabled={busy} onClick={() => void work(() => bridge.skipTriggerInbox({ nodeId: node.id }))}>{t("trigger_skip")}</button></div>
      </div>}
      {preview && <details className="fs-trigger-sample" open><summary>{t("trigger_sample_result")}</summary><pre>{preview.text}</pre></details>}
      {sample === null && <p className="muted">{t("trigger_sample_empty")}</p>}
      {faces.includes("webhook") && <div className="fs-trigger-webhook">
        <button className="button-quiet" type="button" disabled={busy} onClick={() => void work(async () => { setWebhook((await bridge.triggerWebhook({ nodeId: node.id })).url); })}>{t("trigger_webhook_show")}</button>
        {webhook && <><input className="text-field" readOnly value={webhook} aria-label={t("trigger_webhook_url")} onFocus={event => event.currentTarget.select()} />
          <button className="text-button" type="button" disabled={busy} onClick={() => void work(async () => { setWebhook((await bridge.triggerWebhook({ nodeId: node.id, rotate: true })).url); })}>{t("trigger_webhook_rotate")}</button>
          <small>{t("trigger_webhook_private")}</small></>}
      </div>}
    </div>
  </FlowShell>;
}
