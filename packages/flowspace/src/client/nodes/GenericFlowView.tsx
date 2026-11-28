import { SandboxWidgetView } from "./SandboxWidgetView.tsx";
import { portsOf } from "../../core/nodes/registry.ts";
import { flowDescription, flowTitle } from "../catalog.ts";
import { t } from "../i18n.ts";
import { FlowShell } from "./FlowShell.tsx";
import type { NodeViewProps } from "./types.ts";

export function GenericFlowCompact({ node, run }: NodeViewProps) {
  const latest = run?.steps.findLast((step) => step.nodeId === node.id || run.graph.compositeOwners?.[step.nodeId]?.instanceId === node.id);
  return <span className="compact-overview-detail">{latest?.error || latest?.output || flowTitle(node.flowType)}</span>;
}

/** A pack supplies metadata and output; the canvas retains the same card and port geometry. */
export function GenericFlowFull(props: NodeViewProps) {
  const { node, run } = props;
  const latest = run?.steps.findLast((step) => step.nodeId === node.id || run.graph.compositeOwners?.[step.nodeId]?.instanceId === node.id);
  const inputs = portsOf(node).filter((port) => port.direction === "in");
  const description = latest?.error || flowDescription(node.flowType) || flowTitle(node.flowType);
  return <FlowShell {...props} lead={<span className={latest?.error ? "fs-generic-error" : undefined}>{description}</span>}>
    <SandboxWidgetView {...props} />
    <div className="fs-generic-result">
      <div className="fs-generic-meta">
        <span>{t("flow_generic_inputs", { count: inputs.length })}</span>
        {latest && <span>{t(latest.state)}</span>}
      </div>
      {latest?.output ? <pre className="fs-generic-output">{latest.output}</pre>
        : <p className="muted">{t("flow_generic_no_result")}</p>}
    </div>
  </FlowShell>;
}
