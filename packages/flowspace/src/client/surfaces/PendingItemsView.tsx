import { useRef, useState } from "react";
import type { FlowspaceDocument, FlowspaceSnapshot, PendingItem } from "../../types.ts";
import type { CanvasBridge } from "../bridge.ts";
import { t } from "../i18n.ts";
import { Icon } from "../icons.tsx";
import { AgentCheckResults } from "../nodes/AgentCheckResults.tsx";
import { HumanApproval } from "../nodes/judge/HumanApproval.tsx";
import { Breakpoint } from "../nodes/PlayViews.tsx";
import { formatTime } from "./formatters.ts";

export interface PendingItemsViewProps {
  doc: FlowspaceDocument;
  snapshot: FlowspaceSnapshot | null;
  bridge?: CanvasBridge;
  onRevealNode: (nodeId: string) => void;
  onRevealRun?: (runId: string) => void;
}

interface PendingAction {
  id: string;
  label: string;
  icon?: string;
  primary?: boolean;
  invoke: () => Promise<void> | void;
}

/** Actions use the Host-issued item identity; no client reconstruction of the queue. */
export function pendingActions(item: PendingItem, bridge: CanvasBridge): PendingAction[] {
  switch (item.kind) {
    case "token": return [
      item.gate === "loop-cap"
        ? { id: "extend", label: "extendLoopOne", icon: "loopPlus", primary: true,
          invoke: () => bridge.extendLoop({ runId: item.runId, edgeId: item.edgeId, nodeId: item.nodeId, extraRounds: 1 }) }
        : { id: "release", label: "release", icon: "play", primary: true,
          invoke: () => bridge.release(item.runId, item.tokenId, true) },
      { id: "dismiss", label: "dismiss", invoke: () => bridge.release(item.runId, item.tokenId, false) },
    ];
    case "native-approval": return [{ id: "native", label: "openApprovalTab", icon: "chat", primary: true,
      invoke: () => bridge.openChat(item.sessionId) }];
    case "watch": return [{ id: "resume", label: "ctrl_resume_watch", icon: "refresh", primary: true,
      invoke: () => bridge.resumeWatchedStep(item.runId, item.stepId) }];
    case "emission": return [{ id: "remind", label: "flow_emit_remind", icon: "refresh", primary: true,
      invoke: () => bridge.remindEmission(item.runId, item.stepId) }];
    case "budget": return [{ id: "resume", label: "resume", icon: "play", primary: true,
      invoke: () => bridge.command(item.runId, "resume") }];
    case "message": return [
      { id: "release", label: "message_release", icon: "play", primary: true,
        invoke: () => bridge.releaseMessage({ id: item.messageId }) },
      { id: "discard", label: "message_discard", invoke: () => bridge.discardMessage({ id: item.messageId }) },
    ];
    case "trigger": return [
      { id: "drain", label: "trigger_drain", icon: "play", primary: true,
        invoke: () => bridge.drainTrigger({ nodeId: item.nodeId }) },
      { id: "skip", label: "trigger_skip", invoke: () => bridge.skipTriggerInbox({ nodeId: item.nodeId }) },
    ];
    default: return [];
  }
}

function itemIcon(item: PendingItem): string {
  switch (item.kind) {
    case "token": return item.gate === "loop-cap" ? "loopPlus" : "pause";
    case "message": return "chat";
    case "trigger": return "bolt";
    case "watch": return "refresh";
    case "emission": return "braces";
    case "check": return "checklist";
    case "budget": return "gauge";
    case "debug": return "pause";
    case "execution-approval": case "native-approval": return "shield";
    case "human": return "person";
  }
}

function itemLabel(item: PendingItem): string {
  if (item.kind === "emission") return t("flow_emit_missing");
  if (item.kind === "token") return t(item.gate === "loop-cap" ? "loopCapGate" : item.gate === "boundary" ? "scopeBoundary" : item.gate === "plan" ? "pending_plan" : "waitingConfirmation");
  if (item.kind === "human") return t("pending_human_" + item.humanKind);
  return t("pending_" + item.kind);
}

function messageReason(reason: string): string {
  const key = "message_reason_" + reason;
  const label = t(key);
  return label === key ? reason : label;
}

export function PendingItemRow({ item, doc, snapshot, bridge, onRevealNode, onRevealRun }: PendingItemsViewProps & { item: PendingItem }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const run = "runId" in item ? snapshot?.runs.find(run => run.id === item.runId) : undefined;
  const step = "stepId" in item ? run?.steps.find(step => step.id === item.stepId) : undefined;
  const node = run?.graph.nodes.find(node => node.id === item.nodeId) ?? doc.nodes.find(node => node.id === item.nodeId);
  const act = async (action: () => Promise<void> | void) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try { await action(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { inFlight.current = false; setBusy(false); }
  };
  const hasAnswer = item.kind === "human" || item.kind === "execution-approval";
  const detailInControl = bridge && run && step && (item.kind === "execution-approval" || item.kind === "debug");
  return <article className="fs-pending-item" data-pending-id={item.id} data-pending-kind={item.kind}>
    <header className="fs-pending-heading">
      <Icon name={itemIcon(item)} />
      <div className="fs-pending-title"><span className="eyebrow">{itemLabel(item)}</span><b className="user-content">{item.title}</b></div>
      <time>{formatTime(item.createdAt)}</time>
      <button type="button" className="button-quiet" onClick={() => onRevealNode(item.nodeId)}><Icon name="chev" />{t("locate")}</button>
    </header>
    {item.kind === "message" && item.reason && <small className="fs-slot-warning">{messageReason(item.reason)}</small>}
    {item.detail && !detailInControl && <p className="fs-pending-detail user-content">{item.detail}</p>}
    {item.kind === "trigger" && <small className="muted">{t("pending_trigger_count", { count: item.queuedCount })}</small>}
    {run && onRevealRun && <button type="button" className="text-button fs-pending-run" onClick={() => onRevealRun(run.id)}>
      <Icon name="bolt" /><span>{t("pending_open_run")}: {run.title}</span>
    </button>}
    {bridge && run && step && node && hasAnswer && step.human &&
      <HumanApproval key={JSON.stringify([run.id, step.id, item.kind, !!step.human.operation,
        step.human.operation ? step.executionApproval?.hash : undefined, step.human.question,
        step.human.options, step.human.fields?.map(field => [field.name, field.type])])}
        node={node} run={run} step={step} doc={doc} snapshot={snapshot} bridge={bridge} />}
    {item.kind === "check" && run && step && <fieldset className="fs-pending-checks" disabled={busy} aria-busy={busy}>
      <AgentCheckResults step={step} nodes={run.graph.nodes}
        answer={bridge ? option => void act(() => bridge.answerHuman(run.id, step.id, option)) : undefined} />
    </fieldset>}
    {item.kind === "debug" && bridge && run && step && <Breakpoint run={run} step={step} bridge={bridge} />}
    {bridge && <div className="button-row fs-pending-actions" aria-busy={busy}>
      {pendingActions(item, bridge).map(action => <button type="button" key={action.id} data-pending-action={action.id}
        className={action.primary ? "button button-amber" : "button-quiet"} disabled={busy}
        onClick={() => void act(action.invoke)}>{action.icon && <Icon name={action.icon} />}{t(action.label)}</button>)}
    </div>}
    {error && <p className="fs-slot-error" role="alert">{error}</p>}
  </article>;
}

/** Both the dock and full Activity page render this exact Host-derived queue. */
export function PendingItemsView(props: PendingItemsViewProps) {
  const items = props.snapshot?.pendingItems ?? [];
  if (!items.length) return <div className="surface-empty fs-pending-empty"><Icon name="check" /><h3>{t("noWaiting")}</h3><p>{t("noActivityDescription")}</p></div>;
  return <div className="fs-pending-list">{items.map(item => <PendingItemRow key={item.id} {...props} item={item} />)}</div>;
}
