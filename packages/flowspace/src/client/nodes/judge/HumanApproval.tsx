import { useEffect, useMemo, useRef, useState } from "react";
import type { FlowspaceRun, JsonObject, RunStep } from "../../../types.ts";
import { portsOf } from "../../../core/nodes/registry.ts";
import { PayloadPeekCard } from "../../PayloadPeekPopover.tsx";
import { Icon } from "../../icons.tsx";
import { getLanguage, t } from "../../i18n.ts";
import { localizedText } from "../../../core/nodes/portTemplates.ts";
import { AnswerFields } from "../AnswerFields.tsx";
import { FlowCountdown } from "../FlowCountdown.tsx";
import type { NodeViewProps } from "../types.ts";

export { FlowCountdown };

const quote = (part: string) => /^[\w@%+=:,./\\-]+$/.test(part) ? part : `"${part.replace(/"/g, '\\"')}"`;

/** Split the Host's operation preview (`cwd\n<argv JSON | action JSON>`) into a readable command. */
export function operationCommand(preview: string): { cwd?: string; command: string } {
  const newline = preview.indexOf("\n");
  if (newline < 0) return { command: preview };
  const cwd = preview.slice(0, newline);
  const rest = preview.slice(newline + 1);
  try {
    const parsed: unknown = JSON.parse(rest);
    if (Array.isArray(parsed)) return { cwd, command: parsed.map(part => quote(String(part))).join(" ") };
    if (parsed && typeof parsed === "object") {
      const { action, ...values } = parsed as Record<string, unknown>;
      const args = Object.entries(values).map(([key, value]) => `${key}=${quote(String(value))}`);
      return { cwd, command: ["git", String(action ?? ""), ...args].filter(Boolean).join(" ") };
    }
  } catch { /* Show the Host text unchanged. */ }
  return { cwd, command: rest };
}

/** The exact command a person approves: working directory above, the full command line below. */
export function OperationCommand({ preview }: { preview: string }) {
  const { cwd, command } = operationCommand(preview);
  return <div className="fs-exec-cmd">
    {cwd && <small className="fs-exec-cwd" title={cwd}><Icon name="file" /><span>{cwd}</span></small>}
    <pre className="file-preview fs-exec-value"><span className="fs-exec-prompt" aria-hidden="true">$ </span>{command}</pre>
  </div>;
}

/** Upstream content stays one click away so the answer controls stay above the fold. */
export function UpstreamPeek({ node, run, step, doc, snapshot }: NodeViewProps & { run: FlowspaceRun; step: RunStep }) {
  if (!step.sources.length) return null;
  return <details className="fs-human-peek">
    <summary><Icon name="eye" /><span>{t("flow_human_upstream")}</span><small>{step.sources.length}</small></summary>
    <div className="fs-human-peek-body">{step.sources.map(source => {
      const edge = run.graph.edges.find(edge => edge.source === source.sourceNodeId && edge.target === node.id);
      return edge ? <PayloadPeekCard key={source.id} edge={edge} capturedSource={source} doc={doc} snapshot={snapshot} runId={run.id} />
        : <pre key={source.id} className="file-preview">{source.text}</pre>;
    })}</div>
  </details>;
}


export function UntrustedInputSummary({ step }: { step: RunStep }) {
  const sources = step.sources.filter(source => source.taint === "untrusted" || source.content?.taint === "untrusted");
  if (!sources.length) return null;
  const unique = [...new Map(sources.map(source => [source.sourceNodeId, source])).values()];
  return <section className="fs-untrusted-inputs" role="status">
    <strong>{t("flow_taint_inputs")}</strong>
    <p>{t("flow_taint_inputs_hint")}</p>
    <ul>{unique.map(source => <li key={source.sourceNodeId} title={source.sourceNodeId}>
      <Icon name="file" /><span>{source.title || source.sourceNodeId}</span>
    </li>)}</ul>
  </section>;
}

export function HumanApproval(props: NodeViewProps & {
  run: FlowspaceRun;
  step: RunStep;
  showQuestion?: boolean;
  onSubmit?: (option: string, values: JsonObject) => Promise<void>;
}) {
  const { node, run, step, bridge, showQuestion, onSubmit } = props;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [values, setValues] = useState<JsonObject>(() => step.human?.initial ?? {});
  const human = step.human!;
  const holdTimer = useRef<ReturnType<typeof setInterval>>();
  const heldRef = useRef(false);
  const initialValues = useMemo(() => JSON.stringify(step.human?.initial ?? {}), [step.id, step.human?.initial]);
  const [held, setHeld] = useState(false);
  const proposal = human.proposal;
  const proposalNode = proposal && run.graph.nodes.find(entry => entry.id === proposal.actorNodeId);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (proposal?.submitAt === undefined) return;
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [proposal?.submitAt]);
  const setHold = (next: boolean) => {
    if (next === held || !bridge) return;
    setHeld(next);
    heldRef.current = next;
    void bridge.holdHuman(run.id, step.id, next).catch(() => setHeld(false));
    clearInterval(holdTimer.current);
    if (next) {
      holdTimer.current = setInterval(() => {
        void bridge.holdHuman(run.id, step.id, true).catch(() => undefined);
      }, 25_000);
    } else holdTimer.current = undefined;
  };
  useEffect(() => () => {
    clearInterval(holdTimer.current);
    if (heldRef.current) void bridge?.holdHuman(run.id, step.id, false).catch(() => undefined);
  }, [bridge, run.id, step.id]);
  const labels = portsOf(run.graph.nodes.find(entry => entry.id === node.id) ?? node);
  async function answer(option: string, submittedValues = values) {
    setPending(true);
    setError("");
    try {
      if (onSubmit) await onSubmit(option, submittedValues);
      else await bridge.answerHuman(run.id, step.id, option, submittedValues);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setPending(false);
    }
  }
  const labelOf = (id: string) => human.operation
    ? t(id === "execute" ? "flow_exec_now" : id === "retry" ? "flow_exec_retry" : id === "reject" ? "flow_exec_reject" : "flow_exec_skip")
    : human.fields ? t(id === "out" ? "flow_human_submit" : "flow_exec_skip")
      : localizedText(labels.find(port => port.id === id)?.label ?? id, getLanguage());
  const primary = human.operation ? "execute" : human.fields ? "out" : undefined;
  const ordered = primary && human.options.includes(primary)
    ? [primary, ...human.options.filter(id => id !== primary)] : human.options;
  const proposalValues = proposal?.values ? JSON.stringify(proposal.values, null, 2) : "";
  const proposalSeconds = proposal?.submitAt === undefined ? undefined : Math.max(0, Math.ceil((proposal.submitAt - now) / 1000));
  return <div className="fs-human-approval approval-box">
    {proposal && <div className="fs-human-proposal" role="status">
      <div className="fs-human-proposal-heading"><Icon name="bolt" /><b>{t("ctrl_proposal_title")}</b><span>{proposalNode?.title ?? proposal.actorNodeId}</span></div>
      <p>{t("ctrl_proposal_choice", { option: proposal.option })}</p>
      {proposalValues && <pre className="file-preview fs-human-proposal-values">{proposalValues}</pre>}
      <p className="fs-human-proposal-rationale">{proposal.rationale}</p>
      <small>{proposalSeconds === undefined ? t("ctrl_proposal_pending") : t("ctrl_proposal_countdown", { seconds: proposalSeconds })}</small>
      <div className="button-row">
        <button type="button" className="button button-primary" disabled={pending} onClick={() => void answer(proposal.option, proposal.values ?? values)}>{t("ctrl_proposal_adopt")}</button>
        {!!human.fields?.length && <button type="button" className="button-quiet" disabled={pending} onClick={() => {
          setValues(proposal.values ?? {});
          setHold(true);
        }}>{t("ctrl_proposal_edit")}</button>}
        <button type="button" className="button-quiet" disabled={pending} onClick={() => void bridge.interceptHumanProposal(run.id, step.id)}>{t("ctrl_proposal_intercept")}</button>
      </div>
    </div>}
    <UntrustedInputSummary step={step} />
    {human.operation ? <OperationCommand preview={human.question} />
      : showQuestion && human.question && <p className="fs-human-q">{human.question}</p>}
    <UpstreamPeek {...props} />
    {!!human.fields?.length && <div className="fs-human-fields" onFocus={() => setHold(true)} onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null) && JSON.stringify(values) === initialValues) setHold(false);
    }}>
      <AnswerFields fields={human.fields} values={values}
        change={(name, value) => {
          setValues(current => ({ ...current, [name]: value }));
          setHold(true);
        }} />
    </div>}
    {primary ? <div className="button-row fs-human-actions">{ordered.map(id =>
      <button key={id} type="button" disabled={pending} className={id === primary ? "button button-primary" : "button-quiet"}
        onClick={() => void answer(id)}>{id === primary && <Icon name={human.operation ? "play" : "check"} />}{labelOf(id)}</button>)}
    </div> : <div className="choice-buttons">{ordered.map(id =>
      <button key={id} type="button" disabled={pending} onFocus={() => setHold(true)} onBlur={() => {
        if (JSON.stringify(values) === initialValues) setHold(false);
      }} onClick={() => void answer(id)}>{labelOf(id)}</button>)}
    </div>}
    {error && <small role="alert" className="fs-human-error">{error}</small>}
  </div>;
}
