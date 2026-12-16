import { useContext, useLayoutEffect, useRef, type ReactNode } from "react";
import { descriptorOf } from "../../core/nodes/registry.ts";
import type { PortSpec } from "../../core/nodes/types.ts";
import type { RunStep } from "../../types.ts";
import { flowBranchTop, flowOutletLayout, flowRowHeight, flowBottomPadding } from "../../core/geometry.ts";
import { Icon } from "../icons.tsx";
import { getLanguage, t } from "../i18n.ts";
import { localizedText } from "../../core/nodes/portTemplates.ts";
import { CanvasPreviewContext } from "./previewContext.ts";
import type { NodeViewProps } from "./types.ts";
import { HumanApproval } from "./judge/HumanApproval.tsx";

export const labelOf = (port: PortSpec) => port.label === undefined
  ? (port.labelKey ? t(port.labelKey) : port.id)
  : localizedText(port.label, getLanguage());

export function MissingView({ node }: NodeViewProps) {
  return <div className="node-empty">{t("flow_view_missing")} · {node.flowType}</div>;
}

export interface FlowShellProps extends NodeViewProps {
  /** Replaces the descriptor summary in the fixed band above the outlet rows. */
  lead?: ReactNode;
  /** Work area below the outlet rows; the card grows to fit it unless `fixedHeight` is set. */
  children?: ReactNode;
  /** Data cards size themselves from their preview; everything else is measured. */
  fixedHeight?: boolean;
  /** The view already renders its operation approval in its own work area. */
  handlesOperationApproval?: boolean;
  /** When set, outlets listed here become answer buttons (human choice). */
  choose?: { options: readonly string[]; pick: (portId: string) => void; busy: boolean };
}

/**
 * Every flow card body uses this skeleton so outlet sockets always line up with a labelled row:
 *   48px summary band → 32px outlet rows → work area.
 * `geometry.portY` places each outlet at `flowBranchTop + (index + .5) * 32`.
 */
export function FlowShell(props: FlowShellProps) {
  const { node, run, lead, children, fixedHeight, choose, handlesOperationApproval } = props;
  const awaiting = awaitingStep(props);
  const approval = !handlesOperationApproval && run && awaiting?.human?.operation && awaiting.executionApproval
    ? <HumanApproval {...props} run={run} step={awaiting} /> : null;
  const steps = run?.steps.filter(step => step.nodeId === node.id) ?? [];
  const hits = new Map<string, number>();
  const routes = (step: RunStep) => step.routes ?? (step.route ? [step.route] : []);
  for (const step of steps) for (const route of routes(step)) hits.set(route, (hits.get(route) ?? 0) + 1);
  const latestStep = steps.findLast(step => routes(step).length > 0);
  const latest = new Set(latestStep ? routes(latestStep) : []);
  const { rows: outlets, inputs, rowCount } = flowOutletLayout(node);
  const extra = useRef<HTMLDivElement>(null);
  const resize = useContext(CanvasPreviewContext)?.size;
  const measured = !fixedHeight && (!!approval || (children !== undefined && children !== null && children !== false));
  useLayoutEffect(() => {
    const element = extra.current;
    if (!measured || !element || !resize) return;
    const base = flowBranchTop(node) + rowCount * flowRowHeight;
    const apply = () => {
      if (!element.isConnected || element.offsetParent === null) return;
      resize(node.id, Math.ceil(base + 8 + element.offsetHeight + flowBottomPadding));
    };
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(element);
    return () => observer.disconnect();
  }, [measured, resize, node.id, node.flowType, rowCount]);
  return <div className={fixedHeight ? "fs-branch-body fs-data-body" : "fs-branch-body"} style={{ paddingBottom: flowBottomPadding }}>
    <div className="fs-branch-description">{lead ?? <span>{t(descriptorOf(node.flowType)!.descKey)}</span>}</div>
    {rowCount > 0 && <div className={`fs-branch-list node-scroll${choose ? " is-choosing" : ""}`} tabIndex={choose ? -1 : 0}
      aria-label={t("flow_view_branches")}>{Array.from({length: rowCount}, (_, index) => {
        const input = inputs.length > 1 && inputs[index], port = outlets[index];
        const inlet = input && <div className="fs-branch-row fs-inlet-row" title={labelOf(input)}><span className="fs-branch-lead" /><span className="fs-branch-label">{labelOf(input)}</span></div>;
        if (!port) return <div className="fs-branch-pair" key={`in:${input && input.id}`}>{inlet}</div>;
        const pickable = !!choose && !port.fixed && choose.options.includes(port.id);
        // Routes name continuation outlets; a reference outlet with the same id is never "taken".
        const routed = port.role === "continuation";
        const count = routed ? hits.get(port.id) ?? 0 : 0;
        const className = ["fs-branch-row", routed ? "is-route" : "is-reference", count > 0 && "is-hit",
          routed && latest.has(port.id) && "is-latest", port.fixed === "error" && "is-error", pickable && "is-pickable"]
          .filter(Boolean).join(" ");
        // Right-aligned against the outlet socket: hit count (only once the route was taken) → label → stub into the socket.
        const body = pickable ? <>
          <span className="fs-branch-label">{labelOf(port)}</span>
          <span className="fs-branch-pick"><Icon name="chev" /></span>
        </> : <>
          {count > 0 && <span className="fs-branch-count" title={String(count)}>{count > 99 ? "99+" : count}</span>}
          <span className="fs-branch-label">{labelOf(port)}</span>
          <span className="fs-branch-lead" aria-hidden="true" />
        </>;
        const outlet = pickable
          ? <button key={port.role + ":" + port.id} type="button" data-branch-id={port.id} className={className}
            disabled={choose!.busy} onClick={event => { event.stopPropagation(); choose!.pick(port.id); }}>{body}</button>
          : <div key={port.role + ":" + port.id} data-branch-id={port.id} className={className}>{body}</div>;
        return inlet ? <div className="fs-branch-pair" key={port.role + ":" + port.id}>{inlet}{outlet}</div> : outlet;
      })}</div>}
    {fixedHeight ? <>{approval}{children}</> : measured && <div className="fs-flow-extra node-scroll">
      <div className="fs-flow-extra-inner" ref={extra}>{approval}{children}</div>
    </div>}
  </div>;
}

/** The latest step a human still has to answer on this node, if any. */
export function awaitingStep(props: NodeViewProps): RunStep | undefined {
  return props.run?.steps.find(step => step.nodeId === props.node.id && step.state === "awaiting" && step.human);
}
