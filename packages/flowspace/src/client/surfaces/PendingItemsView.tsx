import { useRef, useState } from "react";
import type { FlowspaceDocument, FlowspaceSnapshot, JsonObject, PendingItem, PendingItemAction } from "../../types.ts";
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

export interface PendingAction {
  id: string;
  label: string;
  icon?: string;
  primary?: boolean;
  mode?: PendingItemAction["mode"];
  invoke: (payload?: JsonObject) => Promise<void> | void;
}

export function pendingActionLabel(label: string): string {
  const translated = t(label);
  return translated === label ? label : translated;
}

/** Actions are strictly Host-issued; client invokes unified resolvePending without branching on item.kind (A11). */
export function pendingActions(item: PendingItem, bridge: CanvasBridge): PendingAction[] {
  return (item.actions ?? []).map((action) => ({
    id: action.id,
    label: action.label,
    icon: action.icon,
    primary: action.primary,
    mode: action.mode,
    invoke: async (payload?: JsonObject) => {
      await bridge.resolvePending({
        itemId: item.id,
        actionId: action.id,
        ...(payload !== undefined ? { payload } : {}),
      });
    },
  }));
}

/** Find a Host-issued pending item matching a specific token gate (used by edge/card/run views). */
export function findTokenPendingItem(
  snapshot: FlowspaceSnapshot | null | undefined,
  runId: string,
  tokenId: string,
): PendingItem | undefined {
  return snapshot?.pendingItems?.find(
    (item) => item.kind === "token" && item.runId === runId && item.tokenId === tokenId,
  );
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
  if (item.kind === "token") return t(item.gate === "loop-cap" ? "loopCapGate" : item.gate === "plan" ? "pending_plan" : "waitingConfirmation");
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
  const actions = bridge ? pendingActions(item, bridge) : [];
  const hasHumanInput = actions.some((a) => a.mode === "human-input") && Boolean(bridge && run && step && node && step.human);
  const hasDebugInput = actions.some((a) => a.mode === "debug-input") && Boolean(bridge && run && step);
  const hasCheckView = item.kind === "check" && Boolean(run && step);
  const directActions = actions.filter((action) => {
    if (hasHumanInput && action.mode === "human-input") return false;
    if (hasDebugInput && action.mode === "debug-input") return false;
    if (hasCheckView && action.mode === "human-input") return false;
    return true;
  });
  const detailInControl = bridge && run && step && ((item.kind === "execution-approval" && step.executionApproval?.reason !== "script") || item.kind === "debug");
  return <article className="fs-pending-item" data-pending-id={item.id} data-pending-kind={item.kind}>
    <header className="fs-pending-heading">
      <Icon name={itemIcon(item)} />
      <div className="fs-pending-title"><span className="eyebrow">{itemLabel(item)}</span><b className="user-content">{item.title}</b></div>
      <time>{formatTime(item.createdAt)}</time>
      <button type="button" className="button-quiet" onClick={() => onRevealNode(run?.graph.compositeOwners?.[item.nodeId]?.instanceId ?? item.nodeId)}><Icon name="chev" />{t("locate")}</button>
    </header>
    {item.kind === "message" && item.reason && <small className="fs-slot-warning">{messageReason(item.reason)}</small>}
    {item.detail && !detailInControl && <p className="fs-pending-detail user-content">{item.detail}</p>}
    {item.kind === "trigger" && <small className="muted">{t("pending_trigger_count", { count: item.queuedCount })}</small>}
    {run && onRevealRun && <button type="button" className="text-button fs-pending-run" onClick={() => onRevealRun(run.id)}>
      <Icon name="bolt" /><span>{t("pending_open_run")}: {run.title}</span>
    </button>}
    {hasHumanInput && bridge && run && step && node && step.human &&
      <HumanApproval key={JSON.stringify([run.id, step.id, item.kind, !!step.human.operation,
        step.human.operation ? step.executionApproval?.hash : undefined, step.human.question,
        step.human.options, step.human.fields?.map(field => [field.name, field.type])])}
        node={node} run={run} step={step} doc={doc} snapshot={snapshot} bridge={bridge}
        onSubmit={async (option, values) => {
          await bridge.resolvePending({ itemId: item.id, actionId: option, payload: values });
        }} />}
    {hasCheckView && run && step && <fieldset className="fs-pending-checks" disabled={busy} aria-busy={busy}>
      <AgentCheckResults step={step} nodes={run.graph.nodes}
        answer={bridge ? option => void act(async () => { await bridge.resolvePending({ itemId: item.id, actionId: option }); }) : undefined} />
    </fieldset>}
    {hasDebugInput && bridge && run && step && <Breakpoint run={run} step={step} bridge={bridge}
      onAction={async (action, task) => {
        await bridge.resolvePending({
          itemId: item.id,
          actionId: action,
          ...(task !== undefined ? { payload: { task } } : {}),
        });
      }} />}
    {bridge && directActions.length > 0 && <div className="button-row fs-pending-actions" aria-busy={busy}>
      {directActions.map(action => <button type="button" key={action.id} data-pending-action={action.id}
        className={action.primary ? "button button-amber" : "button-quiet"} disabled={busy}
        onClick={() => void act(() => action.invoke())}>{action.icon && <Icon name={action.icon} />}{pendingActionLabel(action.label)}</button>)}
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
