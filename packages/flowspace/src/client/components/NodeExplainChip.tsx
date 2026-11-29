import { useState, useSyncExternalStore } from "react";
import type { FlowspaceSnapshot, NodeExplanation, PendingItem } from "../../types.ts";
import type { CanvasBridge } from "../bridge.ts";
import { explanationText, getLanguage, subscribeLanguage, t } from "../i18n.ts";
import { Icon } from "../icons.tsx";

function translateOrRaw(key: string): string {
  const translated = t(key);
  return translated === key ? key : translated;
}

export function NodeExplainChip({
  nodeId,
  snapshot,
  bridge,
  compact = false,
  onError,
}: {
  nodeId: string;
  snapshot: FlowspaceSnapshot | null;
  bridge: CanvasBridge;
  compact?: boolean;
  onError?: (err: unknown) => void;
}) {
  useSyncExternalStore(subscribeLanguage, getLanguage);
  const summary = snapshot?.nodeExplanations?.[nodeId];
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [detail, setDetail] = useState<NodeExplanation | null>(null);

  if (!summary) return null;

  const toggle = (ev: React.MouseEvent) => {
    ev.stopPropagation();
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    setLoading(true);
    void bridge
      .explainNode(nodeId)
      .then((res) => setDetail(res))
      .catch((err) => onError?.(err))
      .finally(() => setLoading(false));
  };

  const pendingById = new Map<string, PendingItem>(
    (snapshot?.pendingItems ?? []).map((item) => [item.id, item]),
  );

  return (
    <div
      className={`fs-explain-wrap${compact ? " is-compact" : ""}`}
      data-explain-node={nodeId}
      onPointerDown={(ev) => ev.stopPropagation()}
    >
      <button
        type="button"
        className={`fs-explain-chip severity-${summary.severity}`}
        title={t("explainAllReasons")}
        aria-expanded={open}
        onClick={toggle}
      >
        <Icon name={summary.severity === "blocked" ? "priorityUrgent" : summary.severity === "waiting" ? "pause" : "eye"} />
        <span className="fs-explain-headline user-content">{explanationText(summary)}</span>
        {summary.count > 1 && <small>+{summary.count - 1}</small>}
      </button>
      {open && (
        <div className="fs-explain-popover" role="region" aria-label={t("explainWhyNotRun")}>
          <header className="fs-explain-popover-head">
            <strong>{t("explainWhyNotRun")}</strong>
            <button type="button" className="icon-button" aria-label={t("close")} onClick={(ev) => { ev.stopPropagation(); setOpen(false); }}>
              <Icon name="x" />
            </button>
          </header>
          {loading && !detail ? (
            <p className="muted">…</p>
          ) : detail?.reasons.length ? (
            <ul className="fs-explain-reasons">
              {detail.reasons.map((reason, idx) => {
                const pending = reason.pendingItemId ? pendingById.get(reason.pendingItemId) : undefined;
                const directActions = pending?.actions.filter((a) => a.mode !== "human-input" && a.mode !== "debug-input") ?? [];
                return (
                  <li key={`${reason.code}-${idx}`} className={`severity-${reason.severity}`}>
                    <div className="fs-explain-reason-title user-content">{explanationText(reason)}</div>
                    {reason.detail && <small className="muted user-content">{reason.detail}</small>}
                    {pending && directActions.length > 0 && (
                      <div className="button-row fs-explain-actions">
                        {directActions.map((action) => (
                          <button
                            key={action.id}
                            type="button"
                            className={action.primary ? "button button-amber" : "button-quiet"}
                            onClick={(ev) => {
                              ev.stopPropagation();
                              void bridge.resolvePending({ itemId: pending.id, actionId: action.id }).catch((err) => onError?.(err));
                            }}
                          >
                            {action.icon && <Icon name={action.icon} />}
                            <span>{translateOrRaw(action.label)}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="muted">{t("explainNoIssues")}</p>
          )}
        </div>
      )}
    </div>
  );
}

export function InspectorExplainSection({
  nodeId,
  snapshot,
  bridge,
}: {
  nodeId: string;
  snapshot: FlowspaceSnapshot | null;
  bridge: CanvasBridge;
}) {
  useSyncExternalStore(subscribeLanguage, getLanguage);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [detail, setDetail] = useState<NodeExplanation | null>(null);
  const [error, setError] = useState("");
  const summary = snapshot?.nodeExplanations?.[nodeId];
  const pendingById = new Map<string, PendingItem>(
    (snapshot?.pendingItems ?? []).map((item) => [item.id, item]),
  );

  const inspect = () => {
    const next = !open;
    setOpen(next);
    if (!next) return;
    setLoading(true);
    setError("");
    void bridge
      .explainNode(nodeId)
      .then((res) => setDetail(res))
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoading(false));
  };

  return (
    <section className="fs-inspector-explain">
      <button
        type="button"
        className={`button-quiet fs-explain-trigger${summary ? ` severity-${summary.severity}` : ""}`}
        aria-expanded={open}
        onClick={inspect}
      >
        <Icon name={summary?.severity === "blocked" ? "priorityUrgent" : summary?.severity === "waiting" ? "pause" : "eye"} />
        <span>{summary ? explanationText(summary) : t("explainWhyNotRun")}</span>
      </button>
      {open && (
        <div className="fs-explain-panel">
          {loading && !detail ? (
            <p className="muted">…</p>
          ) : error ? (
            <p className="fs-slot-error" role="alert">{error}</p>
          ) : detail?.reasons.length ? (
            <ul className="fs-explain-reasons">
              {detail.reasons.map((reason, idx) => {
                const pending = reason.pendingItemId ? pendingById.get(reason.pendingItemId) : undefined;
                const directActions = pending?.actions.filter((a) => a.mode !== "human-input" && a.mode !== "debug-input") ?? [];
                return (
                  <li key={`${reason.code}-${idx}`} className={`severity-${reason.severity}`}>
                    <div className="fs-explain-reason-title user-content">{explanationText(reason)}</div>
                    {reason.detail && <small className="muted user-content">{reason.detail}</small>}
                    {pending && directActions.length > 0 && (
                      <div className="button-row fs-explain-actions">
                        {directActions.map((action) => (
                          <button
                            key={action.id}
                            type="button"
                            className={action.primary ? "button button-amber" : "button-quiet"}
                            onClick={() =>
                              void bridge.resolvePending({ itemId: pending.id, actionId: action.id }).catch((err) =>
                                setError(err instanceof Error ? err.message : String(err)),
                              )
                            }
                          >
                            {action.icon && <Icon name={action.icon} />}
                            <span>{translateOrRaw(action.label)}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="muted">{t("explainNoIssues")}</p>
          )}
        </div>
      )}
    </section>
  );
}
