import type { FlowNode, RunStep } from "../../types.ts";
import { t } from "../i18n.ts";

export function AgentCheckResults({ step, nodes = [] }: { step?: RunStep; nodes?: readonly FlowNode[] }) {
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
  </details>;
}
