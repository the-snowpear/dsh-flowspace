import type { FlowNode, RunStep } from "../../types.ts";
import { t } from "../i18n.ts";

export function AgentCheckResults({ step, nodes = [], answer }: {
  step?: RunStep;
  nodes?: readonly FlowNode[];
  answer?: (option: string) => void;
}) {
  if (!step?.checks?.length) return null;
  return <details className="fs-agent-check-results" open={step.checkLimitReached || step.checks.some(check => check.error)}>
    <summary>{t("agent_checks_title")} · {step.checks.length}</summary>
    {step.checkLimitReached && <p className="fs-slot-warning">{t("agent_checks_limit_reached")}</p>}
    {step.checks.map((check, index) => <div key={check.edgeId + ":" + check.round + ":" + index} className="fs-agent-check-result">
      <header><strong>{nodes.find(node => node.id === check.nodeId)?.title ?? check.nodeId}</strong>
        <span className={check.error || !check.ok ? "is-warning" : "is-passed"}>{t(check.error ? "agent_checks_error" : check.ok ? "agent_checks_passed" : "agent_checks_retry")}</span></header>
      <small>{t("roundBadge", { round: check.round })}</small>
      {(check.feedback || check.error) && <p>{check.error || check.feedback}</p>}
    </div>)}
    {step.state === "awaiting" && step.checkLimitReached && step.human?.humanOnly && answer &&
      <div className="fs-agent-check-actions button-row" aria-label={t("agent_checks_human_only")}>
        {step.human.options.map(option => <button key={option} type="button"
          className={"button " + (option === "proceed" ? "button-amber" : "button-quiet")} onClick={() => answer(option)}>
          {t(option === "proceed" ? "agent_checks_proceed" : option === "retry-check" ? "agent_checks_retry_action" : "agent_checks_error_action")}
        </button>)}
      </div>}
  </details>;
}
