import { useSyncExternalStore, type PointerEvent } from "react";
import type { FlowNode } from "../../types.ts";
import { intersects, type Box } from "../boxes.ts";
import { Icon } from "../icons.tsx";
import { t } from "../i18n.ts";
import type { MessageDragState, SelectionState } from "./canvasTypes.ts";
import { groupedMessagePorts, messagePath, type MessageWireLayout } from "./messageLinkScene.ts";
import { useCanvasInteractionStore } from "./interactionStore.ts";
import { MessagePortGlyph } from "./MessagePortButton.tsx";

function MessageDragPreview({ drag }: { drag: MessageDragState }) {
  const d = messagePath(drag.from, drag.current);
  const valid = !!drag.targetNodeId;
  return <svg className={"fs-message-drag" + (valid ? " is-valid" : "")} aria-hidden="true">
    <path className="fs-message-drag-glow" d={d} />
    <path className="fs-message-drag-line" d={d} />
    <path className="fs-message-drag-flow" d={d} />
    <circle className="fs-message-drag-origin" cx={drag.from.x} cy={drag.from.y} r={3} />
    <g className="fs-message-drag-head" transform={`translate(${drag.current.x} ${drag.current.y})`}>
      <circle className="fs-message-drag-ring" r={valid ? 9 : 6} />
      <circle className="fs-message-drag-dot" r={valid ? 3.5 : 3} />
    </g>
  </svg>;
}

export function MessageLinksLayer({ wires, drag, selection, viewport, nodesById, select, start, startWaypoint }: {
  wires: MessageWireLayout[]; drag: MessageDragState | null; selection: SelectionState; viewport: Box;
  nodesById: Map<string, FlowNode>; select: (id: string) => void; start: (event: PointerEvent, nodeId: string) => void;
  startWaypoint: (event: PointerEvent, wire: MessageWireLayout, index: number) => void;
}) {
  const store = useCanvasInteractionStore();
  const hover = useSyncExternalStore(store.subscribeHover, () => store.getHover().portKey);
  const groups = groupedMessagePorts(wires, nodesById);
  return <div className="fs-message-layer">
    {drag && <MessageDragPreview drag={drag} />}
    {[...groups].map(([id, group]) => <button key={id} type="button"
      className={"fs-message-port is-linked fs-message-group-port" + (group.held ? " has-held" : "")}
      data-message-port="message" data-node-id={group.nodeId} style={{ left: group.point.x, top: group.point.y }}
      title={nodesById.get(group.nodeId)?.title}
      aria-label={(nodesById.get(group.nodeId)?.title ?? "") + " · " + t("message_port_summary", { count: group.links, held: group.held })}
      onPointerDown={event => start(event, group.nodeId)}><MessagePortGlyph held={group.held} /></button>)}
    {wires.filter(wire => intersects(wire.extent, viewport)).map(wire => {
      const selected = selection.messageLink === wire.link.id;
      const shown = selected || hover === "message:" + wire.link.id || wire.held > 0 || wire.broken;
      const tone = wire.broken ? " is-broken" : wire.held ? " is-held" : !wire.link.enabled ? " is-disabled" : "";
      return <div key={wire.link.id}>
        {shown && <button type="button" className={"fs-message-tag" + (selected ? " is-selected" : "") + tone + (wire.inflight ? " is-live" : "")}
          data-message-link-id={wire.link.id} style={{ left: wire.label.x, top: wire.label.y }}
          onPointerDown={event => event.stopPropagation()} onClick={() => select(wire.link.id)}>
          <span className="fs-message-tag-chip" aria-hidden="true"><Icon name="chat" /></span>
          <span className="fs-message-tag-label">{wire.link.title || t(wire.broken ? "flow_graph_disconnected" : "message_link")}</span>
          {!!wire.held && <small>{t("message_held_count", { count: wire.held })}</small>}
        </button>}
        {selected && wire.link.waypoints?.map((point, index) => <button key={index} type="button" className="fs-message-waypoint"
          aria-label={t("waypoint")} style={{ left: point.x, top: point.y, animationDelay: index * 40 + "ms" }}
          onPointerDown={event => startWaypoint(event, wire, index)} />)}
      </div>;
    })}
  </div>;
}
