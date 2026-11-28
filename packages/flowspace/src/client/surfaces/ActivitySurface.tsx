import { AgentCheckResults } from "../nodes/AgentCheckResults.tsx";
import { useState } from "react";
import type {
  FlowspaceDocument,
  FlowspaceRun,
  FlowspaceSnapshot,
} from "../../types.ts";
import type { CanvasBridge } from "../bridge.ts";
import { t } from "../i18n.ts";
import { Icon } from "../icons.tsx";
import {
  formatDate,
  formatStepTelemetrySummary,
  formatTime,
} from "./formatters.ts";
import { summarizeRunSteps } from "./RunWidgets.tsx";
import { findTokenPendingItem, pendingActionLabel, PendingItemsView } from "./PendingItemsView.tsx";
import { PageEmpty, PageHeader, PageTabs, Segmented } from "./PageFrame.tsx";

type ActivityTab = "runs" | "outputs" | "waiting" | "audit";
type Tone = "run" | "wait" | "ok" | "bad" | "off" | "idle";

/** One colour family per state, shared by run badges, progress segments, steps and timeline dots. */
function toneOf(state: string): Tone {
  switch (state) {
    case "running":
    case "queued":
    case "settling":
      return "run";
    case "waiting":
    case "awaiting":
    case "input":
    case "paused":
    case "interrupted":
      return "wait";
    case "completed":
    case "done":
      return "ok";
    case "error":
    case "aborted":
    case "stopped":
      return "bad";
    case "cancelled":
    case "skipped":
    case "bypassed":
      return "off";
    default:
      return "idle";
  }
}

function formatSpan(ms: number): string {
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${Math.max(sec, 1)}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  return `${Math.floor(min / 60)}h ${min % 60}m`;
}

function runUsage(run: FlowspaceRun): string[] {
  let tokens = 0;
  let end = 0;
  for (const step of run.steps) {
    tokens += (step.telemetry?.inputTokens ?? 0) + (step.telemetry?.outputTokens ?? 0);
    end = Math.max(end, step.endedAt ?? 0);
  }
  const parts: string[] = [];
  const settled = !["running", "waiting", "paused"].includes(run.state);
  if (settled && end > run.createdAt) parts.push(formatSpan(end - run.createdAt));
  if (tokens > 0) parts.push(tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k tok` : `${tokens} tok`);
  return parts;
}

/** Short preview of a step output: blank-line runs collapse so the clamp shows text, not gaps. */
function excerpt(text: string, max: number): string {
  const compact = text.replace(/\n\s*\n+/g, "\n").trim();
  return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

function RunsEmptyArt() {
  return (
    <span className="fs-runs-empty-art" aria-hidden="true">
      <i className="tone-ok" /><i className="tone-ok" /><i className="tone-run" /><i /><i />
    </span>
  );
}

export function ActivitySurface({
  tab,
  onTabChange,
  doc,
  snapshot,
  bridge,
  onRevealNode,
  onRevealRun,
  focusedRunId,
  onClearRunFocus,
  onRunCommand,
  onRerunFailed,
  onReleaseToken,
  onExtendLoop,
  onExtractStep,
  onPinDeliverable,
  onReturnCanvas,
  onReplay,
  onReport,
  onArena,
  onBatchHuman,
}: {
  tab: ActivityTab;
  onTabChange: (next: ActivityTab) => void;
  doc: FlowspaceDocument;
  snapshot: FlowspaceSnapshot | null;
  bridge?: CanvasBridge;
  onRevealNode: (nodeId: string) => void;
  onRevealRun?: (runId: string) => void;
  focusedRunId?: string;
  onClearRunFocus?: () => void;
  onRunCommand: (runId: string, action: "pause" | "resume" | "cancel") => void;
  onRerunFailed: (runId: string) => void;
  onReleaseToken: (runId: string, tokenId: string, accept: boolean) => void;
  onExtendLoop?: (runId: string, edgeId: string, nodeId?: string) => void;
  onExtractStep: (nodeId: string, text: string, seq?: number) => void;
  onPinDeliverable: (path: string, nodeId: string) => void;
  onReturnCanvas: () => void;
  onReplay?: (run: FlowspaceRun) => void;
  onReport?: (run: FlowspaceRun) => void;
  onArena?: () => void;
  onBatchHuman?: (runId: string) => void;
}) {
  const [origin, setOrigin] = useState<"all" | FlowspaceRun["origin"]>("all");
  const [auditRole, setAuditRole] = useState<"all" | "director" | "operator">("all");
  const [auditStatus, setAuditStatus] = useState<"all" | "ok" | "failed">("all");
  const allRuns = snapshot?.runs ?? [];
  const runs = allRuns
    .filter((run) => (focusedRunId ? run.id === focusedRunId : origin === "all" || run.origin === origin))
    .toReversed();

  const handleLoopExtend = (runId: string, edgeId: string, nodeId?: string) => {
    if (onExtendLoop) {
      onExtendLoop(runId, edgeId, nodeId);
      return;
    }
    const ext = bridge?.extendLoop;
    if (ext) {
      void ext.call(bridge, { runId, edgeId, nodeId, extraRounds: 1 });
    }
  };

  const completedOutputs = runs.flatMap((run) =>
    run.steps
      .filter((s) => s.state === "completed" && s.output?.trim())
      .map((step) => ({
        run,
        step,
        nodeTitle: run.graph.nodes.find((n) => n.id === step.nodeId)?.title ?? step.nodeId,
      })),
  );
  const auditEntries = (snapshot?.controlAudit ?? []).filter(entry =>
    (auditRole === "all" || entry.actorRole === auditRole) &&
    (auditStatus === "all" || (auditStatus === "ok" ? entry.ok : !entry.ok)),
  ).toReversed();

  const runCard = (run: FlowspaceRun, idx: number) => {
    const { stepItems, done, blocker, active } = summarizeRunSteps(run, snapshot);
    const originLabel =
      run.origin === "trigger" ? t("flow_origin_trigger") : run.origin === "chat"
        ? t("runTypeChat")
        : run.scope
          ? t("runTypeGroup")
          : t("runTypeGlobal");
    const tone = toneOf(run.state);
    const meta = [originLabel, formatDate(run.createdAt), t("stepsDone", { done, total: stepItems.length }), ...runUsage(run)];
    const hasFailed = run.steps.some((s) => ["error", "aborted", "interrupted"].includes(s.state));
    const canBatch = onBatchHuman && run.steps.some(step => step.itemKey && step.state === "awaiting" && step.human && !step.human.operation);
    const settled = ["completed", "error", "cancelled", "interrupted"].includes(run.state);

    const blockerRow = blocker && (() => {
      const pending = blocker.gate ? findTokenPendingItem(snapshot, run.id, blocker.gate.id) : undefined;
      const primaryAction = pending?.actions.find((a) => a.primary) ?? pending?.actions[0];
      const loopCap = blocker.gate?.loopCapReached;
      let action;
      if (pending && primaryAction && bridge) {
        action = (
          <button type="button" className="button button-amber"
            onClick={() => void bridge.resolvePending({ itemId: pending.id, actionId: primaryAction.id })}>
            {primaryAction.icon && <Icon name={primaryAction.icon} />}
            <span>{pendingActionLabel(primaryAction.label)}</span>
          </button>
        );
      } else if (blocker.gate && loopCap && blocker.gateEdge) {
        action = (
          <button type="button" className="button button-amber"
            onClick={() => handleLoopExtend(run.id, blocker.gateEdge!.id, blocker.node.id)}>
            <Icon name="loopPlus" />
            <span>{t("extendLoopOne")}</span>
          </button>
        );
      } else if (blocker.gate) {
        action = (
          <button type="button" className="button button-amber"
            onClick={() => onReleaseToken(run.id, blocker.gate!.id, true)}>
            <Icon name="play" />
            <span>{t("release")}</span>
          </button>
        );
      } else {
        action = (
          <button type="button" className="button" onClick={() => onRevealNode(blocker.node.id)}>
            <span>{t("locate")}</span>
            <Icon name="chev" />
          </button>
        );
      }
      return (
        <div className="fs-run-callout">
          <Icon name={loopCap ? "loopPlus" : "hand"} />
          <span>{t("runBlockedBy", { name: blocker.title, reason: t(blocker.reason || "waiting") })}</span>
          {action}
        </div>
      );
    })();

    return (
      <article key={run.id} className={`fs-run tone-${tone}`} style={{ ["--i" as string]: Math.min(idx, 6) }}>
        <header className="fs-run-head">
          <div className="fs-run-title">
            <div className="fs-run-title-row">
              <h3 className="user-content">{run.title}</h3>
              <span className={`fs-run-badge tone-${tone}`}><i />{t(run.state)}</span>
            </div>
            <p className="fs-run-meta">
              {meta.map((part, i) => <span key={i}>{part}</span>)}
            </p>
          </div>
          <div className="fs-run-actions">
            {["paused", "interrupted"].includes(run.state) && (
              <button type="button" className="button" onClick={() => onRunCommand(run.id, "resume")}>
                <Icon name="play" />
                <span>{t("resume")}</span>
              </button>
            )}
            {hasFailed && (
              <button type="button" className="button" onClick={() => onRerunFailed(run.id)}>
                <Icon name="refresh" />
                <span>{t("rerunFailed")}</span>
              </button>
            )}
            {canBatch && (
              <button type="button" className="button" onClick={() => onBatchHuman!(run.id)}>{t("flow_human_batch")}</button>
            )}
            {onReport && settled && (
              <button type="button" className="button-quiet" onClick={() => onReport(run)}>{t("flow_report_title")}</button>
            )}
            {onReplay && (
              <button type="button" className="icon-button" title={t("flow_replay_play")}
                aria-label={t("flow_replay_play")} onClick={() => onReplay(run)}>
                <Icon name="replay" />
              </button>
            )}
            {["running", "waiting"].includes(run.state) && (
              <button type="button" className="icon-button" title={t("pause")}
                aria-label={t("pause")} onClick={() => onRunCommand(run.id, "pause")}>
                <Icon name="pause" />
              </button>
            )}
            {!["completed", "cancelled"].includes(run.state) && (
              <button type="button" className="icon-button fs-danger-hover" title={t("cancelRun")}
                aria-label={t("cancelRun")} onClick={() => onRunCommand(run.id, "cancel")}>
                <Icon name="stop" />
              </button>
            )}
          </div>
        </header>

        {stepItems.length > 0 && (
          <div className="fs-run-bar" aria-hidden="true">
            {stepItems.map((item) => <i key={item.node.id} className={`tone-${toneOf(item.state)}`} />)}
          </div>
        )}

        <ol className="fs-run-steps">
          {stepItems.map((item, i) => (
            <li key={item.node.id}>
              <button
                type="button"
                className={`fs-run-step tone-${toneOf(item.state)}`}
                title={t("locate")}
                onClick={() => onRevealNode(run.graph.compositeOwners?.[item.node.id]?.instanceId ?? item.node.id)}
              >
                <span className="fs-run-step-index">{i + 1}</span>
                <span className="fs-run-step-text">
                  <b className="user-content">{item.title}</b>
                  <small>
                    {t(item.reason || (item.state === "pending" ? "stepPending" : item.state))}
                    {item.telemetryLabel ? ` · ${item.telemetryLabel}` : ""}
                  </small>
                </span>
              </button>
            </li>
          ))}
        </ol>

        {blockerRow || (
          <p className="fs-run-note">
            {run.notes.at(-1)
              ? run.notes.at(-1)
              : run.state === "completed"
                ? t("runAllDone")
                : active
                  ? t("runNextStep", { name: active.title })
                  : t(run.state)}
          </p>
        )}

        {!!run.deliverables?.length && (
          <div className="fs-run-files">
            <span className="fs-run-label">{t("deliverablesTitle")} · {run.deliverables.length}</span>
            <div>
              {run.deliverables.map((deliv) => (
                <button key={deliv.id} type="button" className="fs-run-file"
                  title={deliv.description || deliv.path} onClick={() => onPinDeliverable(deliv.path, deliv.nodeId)}>
                  <Icon name="file" />
                  <span className="user-content">{deliv.path.split(/[\\/]/).pop() ?? deliv.path}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        <details className="fs-run-timeline" open={["waiting", "error", "interrupted"].includes(run.state)}>
          <summary>
            <Icon name="chev" />
            {t("runTimeline", { count: run.steps.length })}
          </summary>
          <ol className="fs-tl">
            {run.steps.toReversed().map((step) => {
              const owner = run.graph.compositeOwners?.[step.nodeId];
              const stepTitle = [...(owner?.path ?? []), run.graph.nodes.find(n => n.id === step.nodeId)?.title ?? step.nodeId].join(" › ");
              const telem = formatStepTelemetrySummary(step);
              return (
                <li key={step.id} className={`fs-tl-row tone-${toneOf(step.state)}`}>
                  <i className="fs-tl-dot" />
                  <div className="fs-tl-main">
                    <div className="fs-tl-line">
                      <b>{t(step.state)}</b>
                      <button type="button" className="fs-tl-node user-content"
                        onClick={() => onRevealNode(owner?.instanceId ?? step.nodeId)}>
                        {stepTitle}
                      </button>
                      <span className="fs-tl-telem">
                        {t("roundBadge", { round: step.iteration })}
                        {telem ? ` · ${telem}` : ""}
                      </span>
                    </div>
                    <AgentCheckResults step={step} nodes={run.graph.nodes} />
                    {step.error && <p className="fs-tl-error">{step.error}</p>}
                    {step.output && (
                      <div className="fs-tl-output"><p className="user-content">{excerpt(step.output, 280)}</p></div>
                    )}
                  </div>
                  <div className="fs-tl-side">
                    <time>{formatTime(step.createdAt)}</time>
                    {step.output && doc.nodes.some((n) => n.id === step.nodeId) && (
                      <button type="button" className="icon-button" title={t("quoteMessage")}
                        aria-label={t("quoteMessage")}
                        onClick={() => onExtractStep(step.nodeId, step.output!, step.endSeq)}>
                        <Icon name="quote" />
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
          {run.notes.length > 0 && (
            <div className="fs-tl-notes">
              {run.notes.map((note, i) => <p key={i}>{note}</p>)}
            </div>
          )}
        </details>
      </article>
    );
  };

  const auditAll = t("ctrl_audit_all");

  return (
    <div className="fs-surface fs-page-surface">
      <div className="fs-page">
        <PageHeader title={t("activity")} description={t("activityDescription")} />

        <PageTabs<ActivityTab>
          value={tab}
          onChange={onTabChange}
          tabs={[
            { id: "runs", label: t("allRuns"), count: allRuns.length },
            { id: "outputs", label: t("outputsTab"), count: completedOutputs.length },
            { id: "waiting", label: t("waitingTab"), count: snapshot?.pendingItems?.length ?? 0 },
            { id: "audit", label: t("ctrl_audit"), count: snapshot?.controlAudit?.length ?? 0 },
          ]}
        />

        {tab === "runs" && (allRuns.length > 0 || focusedRunId) && (
          <div className="fs-page-toolbar">
            {focusedRunId ? (
              <button type="button" className="button-quiet" onClick={onClearRunFocus}>
                <Icon name="chevronLeft" />{t("allRuns")}
              </button>
            ) : (
              <Segmented
                label={t("flow_run_origin")}
                value={origin}
                onChange={(next) => { setOrigin(next); onClearRunFocus?.(); }}
                options={(["all", "canvas", "chat", "trigger"] as const).map((value) => ({
                  value,
                  label: t(value === "all" ? "runOriginAll" : `flow_origin_${value}`),
                }))}
              />
            )}
            {onArena && (
              <button className="button-quiet fs-page-toolbar-end" type="button" onClick={onArena}>
                <Icon name="trophy" />{t("flow_arena_table")}
              </button>
            )}
          </div>
        )}

        {tab === "audit" ? (
          <div className="fs-control-audit">
            {(!!snapshot?.controlAudit?.length || !!snapshot?.directorBatches?.length) && <div className="fs-page-toolbar">
              <Segmented label={t("ctrl_audit_role")} value={auditRole} onChange={setAuditRole}
                options={[
                  { value: "all", label: auditAll },
                  { value: "director", label: t("control_director") },
                  { value: "operator", label: t("control_operator") },
                ]} />
              <Segmented label={t("ctrl_audit_status")} value={auditStatus} onChange={setAuditStatus}
                options={[
                  { value: "all", label: auditAll },
                  { value: "ok", label: t("ctrl_audit_ok") },
                  { value: "failed", label: t("ctrl_audit_failed") },
                ]} />
            </div>}
            {!snapshot?.controlAudit?.length && !snapshot?.directorBatches?.length ? (
              <PageEmpty icon="shield" title={t("ctrl_audit_empty")} description={t("ctrl_audit_empty_hint")} />
            ) : <>
            {!!snapshot?.directorBatches?.length && <details className="fs-control-history" open>
              <summary>{t("ctrl_history")}</summary>
              <div className="fs-control-history-list">{(snapshot?.directorBatches ?? []).toReversed().map(batch => <div className="fs-control-history-row" key={batch.id}>
                <div><b>{batch.summary}</b><small>{new Date(batch.at).toLocaleString()}</small></div>
                <span className={`fs-control-status fs-control-status-${batch.kind === "revert" ? "reverted" : "applied"}`}>{t(batch.kind === "revert" ? "ctrl_reverted" : "ctrl_applied")}</span>
                {bridge && batch.kind === "apply" && <button type="button" className="button-quiet" onClick={() => void bridge.revertDirectorBatch(batch.id)}>{t("ctrl_revert_batch")}</button>}
              </div>)}</div>
            </details>}
            <div className="fs-control-audit-list">{auditEntries.map(entry => <article key={entry.id} className={`fs-control-audit-row ${entry.ok ? "is-ok" : "is-failed"}`}>
              <div><b>{entry.tool}</b><small>{new Date(entry.at).toLocaleString()} · {entry.actorRole}</small><p>{entry.summary}</p>{entry.error && <p className="danger">{entry.error}</p>}</div>
              <span className={`fs-control-status fs-control-status-${entry.ok ? "applied" : "superseded"}`}>{entry.ok ? t("ctrl_audit_ok") : t("ctrl_audit_failed")}</span>
              {entry.targetIds[0] && <button type="button" className="button-quiet" onClick={() => onRevealNode(entry.targetIds[0])}>{t("locate")}</button>}
            </article>)}</div>
            </>}
          </div>
        ) : tab === "runs" ? (
          runs.length ? (
            <div className="fs-run-list">{runs.map(runCard)}</div>
          ) : (
            <PageEmpty
              icon="bolt"
              art={<RunsEmptyArt />}
              title={t("noActivity")}
              description={t("noActivityDescription")}
              action={{ label: t("returnCanvas"), icon: "canvas", onClick: onReturnCanvas }}
            />
          )
        ) : tab === "outputs" ? (
          completedOutputs.length ? (
            <div className="fs-out-list">
              {completedOutputs.map(({ step, nodeTitle }) => (
                <article key={step.id} className="fs-out-row">
                  <div className="fs-out-text">
                    <b className="user-content">{nodeTitle}</b>
                    <span className="fs-out-round">{t("roundBadge", { round: step.iteration })} · {formatTime(step.createdAt)}</span>
                    <p className="user-content">{excerpt(step.output!, 240)}</p>
                  </div>
                  <div className="fs-out-actions">
                    {doc.nodes.some((n) => n.id === step.nodeId) && (
                      <button type="button" className="button"
                        onClick={() => onExtractStep(step.nodeId, step.output!, step.endSeq)}>
                        <Icon name="quote" />
                        <span>{t("quoteMessage")}</span>
                      </button>
                    )}
                    <button type="button" className="icon-button" title={t("locate")}
                      aria-label={t("locate")} onClick={() => onRevealNode(step.nodeId)}>
                      <Icon name="pointer" />
                    </button>
                  </div>
                </article>
              ))}
            </div>
          ) : (
            <PageEmpty icon="quote" title={t("noOutputs")} description={t("noActivityDescription")} />
          )
        ) : (
          <PendingItemsView doc={doc} snapshot={snapshot} bridge={bridge}
            onRevealNode={onRevealNode} onRevealRun={onRevealRun} />
        )}
      </div>
    </div>
  );
}
