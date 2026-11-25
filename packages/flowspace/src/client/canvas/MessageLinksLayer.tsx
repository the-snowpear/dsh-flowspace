import { useSyncExternalStore, type PointerEvent } from "react";
import type { FlowNode } from "../../types.ts";
import { intersects, type Box } from "../boxes.ts";
import { Icon } from "../icons.tsx";
import { t } from "../i18n.ts";
import type { SelectionState } from "./canvasTypes.ts";
import { messagePath, type MessageWireLayout } from "./messageLinkScene.ts";
import type { MessageDragState } from "./useMessageLinks.ts";
import { useCanvasInteractionStore } from "./interactionStore.ts";

export function MessageLinksLayer({ wires, drag, selection, viewport, nodesById, select, start, startWaypoint }: {
  wires: MessageWireLayout[]; drag: MessageDragState | null; selection: SelectionState; viewport: Box;
  nodesById: Map<string, FlowNode>; select: (id: string) => void; start: (event: PointerEvent, nodeId: string) => void;
  startWaypoint: (event: PointerEvent, wire: MessageWireLayout, index: number) => void;
}) {
  const store = useCanvasInteractionStore();
  const hover = useSyncExternalStore(store.subscribeHover, () => store.getHover().portKey);
  const groups = new Map<string, { point: { x: number; y: number }; nodeId: string; links: number }>();
  for (const wire of wires) for (const [id, endpoint, nodeId] of [[wire.sourceId, wire.from, wire.link.a.nodeId], [wire.targetId, wire.to, wire.link.b.nodeId]] as const) {
    if (nodesById.get(id)?.kind !== "group") continue;
    const previous = groups.get(id); groups.set(id, { point: endpoint, nodeId, links: (previous?.links ?? 0) + 1 });
  }
  return <div className="fs-message-layer">
    {drag && <svg className="fs-message-drag" aria-hidden="true"><path d={messagePath(drag.from, drag.current)}
      className={drag.targetNodeId ? "is-valid" : ""} /></svg>}
    {[...groups].map(([id, group]) => <button key={id} type="button" className="fs-message-port is-linked fs-message-group-port"
      data-message-port="message" data-node-id={group.nodeId} style={{ left: group.point.x, top: group.point.y }}
      aria-label={t("message_port_summary", { count: group.links, held: 0 })} onPointerDown={event => start(event, group.nodeId)}><Icon name="chat" /></button>)}
    {wires.filter(wire => intersects(wire.extent, viewport)).map(wire => {
      const selected = selection.messageLink === wire.link.id;
      const shown = selected || hover === "message:" + wire.link.id || wire.held > 0 || wire.broken;
      return <div key={wire.link.id}>
        {shown && <button type="button" className={"fs-message-tag" + (selected ? " is-selected" : "") + (wire.broken ? " is-broken" : "")}
          data-message-link-id={wire.link.id} style={{ left: wire.label.x, top: wire.label.y }}
          onPointerDown={event => event.stopPropagation()} onClick={() => select(wire.link.id)}>
          <Icon name="chat" /><span>{wire.link.title || t(wire.broken ? "flow_graph_disconnected" : "message_link")}</span>
          {!!wire.held && <small>{t("message_held_count", { count: wire.held })}</small>}
        </button>}
        {selected && wire.link.waypoints?.map((point, index) => <button key={index} type="button" className="fs-message-waypoint"
          aria-label={t("waypoint")} style={{ left: point.x, top: point.y }} onPointerDown={event => startWaypoint(event, wire, index)} />)}
      </div>;
    })}
  </div>;
}
