import type { FlowEdge, FlowspaceDocument } from "../../types.ts";
import { customTypeOf, localizedText } from "../../core/nodes/catalog.ts";
import { getLanguage, t } from "../i18n.ts";
import { Icon } from "../icons.tsx";
import { labelOf } from "../nodes/FlowShell.tsx";
import { referenceEndLabel } from "../nodes/edgeLabels.ts";
import { checkDraggedWire } from "./canvasGraphOps.ts";
import type { CanvasWorldProps } from "./canvasWorldTypes.ts";
import { referencePortId, type NodeReferenceLayout } from "./nodeReferenceSlots.ts";

type Props = Pick<CanvasWorldProps, "connecting" | "edit" | "startPortDrag" | "startInputEdgeDrag"> & {
  doc: FlowspaceDocument;
  layout: NodeReferenceLayout;
  open(): void;
  close(delay?: number): void;
  inspect(id: string): void;
};

export function NodeReferenceSlotPanel({ doc, layout, connecting, open, close, inspect, edit, startPortDrag, startInputEdgeDrag }: Props) {
  const { nodeId, direction, portPoint, panelBox, corridorBox, progress, scale } = layout;
  const nodes = new Map(doc.nodes.map(node => [node.id, node]));
  const node = nodes.get(nodeId)!;
  const input = direction === "in";
  const wiring = connecting?.kind === "reference" && (connecting.anchor.direction === "in") !== input && !connecting.fromIds.includes(nodeId);
  const edges = doc.edges.filter(edge => edge.kind === "reference" && (input ? edge.target : edge.source) === nodeId);
  const left = panelBox.x < portPoint.x;
  const bus = left ? panelBox.x + panelBox.w : panelBox.x;
  const cableWidth = Math.abs(portPoint.x - bus);
  const disconnect = (id: string) => edit(d => { d.edges = d.edges.filter(edge => edge.id !== id); });
  const title = t(input ? "refInput" : "refOutput");
  const renderEdge = (edge: FlowEdge) => {
    const peer = nodes.get(input ? edge.source : edge.target);
    const label = [peer?.title, referenceEndLabel(edge, peer, input ? "out" : "in")].filter(Boolean).join(" · ");
    return <li key={edge.id} data-reference-edge={edge.id} className={"fs-agent-slot-source" + (input ? " is-pullable" : "")}
      onPointerDown={input ? e => { if (!(e.target as Element).closest(".fs-slot-actions")) startInputEdgeDrag(e, edge, { keepHub: true }); } : undefined}>
      <button type="button" className="fs-slot-source-title" title={label} onClick={() => inspect(edge.id)}>{label}</button>
      <span className="fs-slot-actions"><button type="button" className="fs-slots-btn is-danger" aria-label={t("agent_slot_disconnect")}
        title={t("agent_slot_disconnect")} onClick={() => disconnect(edge.id)}><Icon name="x" /></button></span>
    </li>;
  };
  return <>
    <div className="fs-hub-corridor fs-agent-slot-corridor" data-agent-slot-corridor={nodeId}
      style={{ left: corridorBox.x, top: corridorBox.y, width: corridorBox.w, height: corridorBox.h }}
      onPointerEnter={open} onPointerMove={open} onPointerLeave={() => close()} />
    <svg className="fs-agent-slot-cable" aria-hidden="true" width={cableWidth} height={12}
      style={{ left: Math.min(bus, portPoint.x), top: portPoint.y - 6, opacity: progress }}>
      <path className="fs-slot-cable-line" d={`M0 6H${cableWidth}`} /><path className="fs-slot-cable-flow" d={`M0 6H${cableWidth}`} />
      <circle className="fs-slot-cable-joint" cx={left ? 0 : cableWidth} cy="6" r="3" />
    </svg>
    <aside className="fs-agent-slots fs-node-ref-slots" aria-label={title} data-agent-slot-panel={nodeId} data-side={left ? "left" : "right"}
      data-ref-direction={direction} data-wiring={wiring || undefined}
      style={{ left: panelBox.x, top: panelBox.y, width: panelBox.w / scale, maxHeight: panelBox.h / scale, opacity: progress,
        transform: `scale(${scale * (0.96 + 0.04 * progress)})`, transformOrigin: "top left" }}
      onPointerEnter={open} onPointerMove={open} onPointerLeave={() => close()} onFocusCapture={open} onBlurCapture={() => close()}
      onPointerDown={e => e.stopPropagation()} onWheel={e => e.stopPropagation()}
      onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); document.querySelector<HTMLElement>(`.port[data-node-id="${CSS.escape(nodeId)}"][data-port-kind="reference"][data-port-direction="${direction}"]`)?.focus(); close(0); } }}>
      <header className="fs-slots-head"><strong className="fs-slots-title">{title}</strong><span className="fs-slots-total">{layout.ports.length}</span></header>
      <div className="fs-agent-slot-list">{layout.ports.map(port => {
        const wires = edges.filter(edge => referencePortId(edge, node, direction) === port.id);
        const accepts = wiring && connecting.fromIds.some(id => checkDraggedWire(nodes.get(id)!, node, "reference", connecting.anchor, port.id, doc.edges).ok);
        const snapped = connecting?.snappedTarget;
        const active = wiring && snapped?.portId === port.id && snapped.nodeIds.includes(nodeId);
        const name = labelOf(port), custom = customTypeOf(port.dataType);
        const type = custom ? localizedText(custom.title, getLanguage()) : t("flow_data_" + port.dataType);
        return <section key={port.id} data-node-ref-slot={port.id} data-node-id={nodeId} data-port-id={port.id} data-port-kind="reference" data-port-direction={direction}
          title={name} className={["fs-agent-slot", `slot-${port.purpose ?? "context"}`, wires.length ? "is-filled" : "is-empty",
            wiring && (accepts ? "is-available" : "is-unavailable"), active && "is-drop-target"].filter(Boolean).join(" ")}>
          <div className="fs-agent-slot-heading" tabIndex={0} aria-label={`${name} · ${type}`}
            onPointerDown={e => startPortDrag(e, [nodeId], "reference", undefined, undefined, port.id, direction)}>
            <span className="fs-slot-socket" aria-hidden="true"><i /></span><Icon name={port.purpose === "tool" ? "bolt" : port.purpose === "check" ? "check" : "file"} />
            <strong>{name}</strong><small>{type}</small>
          </div>
          {wires.length > 0 && <ul className="fs-slot-sources">{wires.map(renderEdge)}</ul>}
        </section>;
      })}</div>
    </aside>
  </>;
}
