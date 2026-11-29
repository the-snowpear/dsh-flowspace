import { useEffect, useState, useSyncExternalStore, type PointerEvent } from "react";
import type { FlowNode, FlowspaceDocument, FlowspaceSnapshot } from "../../types.ts";
import { messagePortPoint } from "../../core/messages.ts";
import { Icon } from "../icons.tsx";
import { t } from "../i18n.ts";
import type { Box } from "../geometry.ts";
import { messageDirection } from "./messageLinkScene.ts";
import type { MessageDragState } from "./canvasTypes.ts";
import { useCanvasInteractionStore } from "./interactionStore.ts";

/** Shared socket body for node and collapsed-group message ports. */
export function MessagePortGlyph({ held = 0 }: { held?: number }) {
  return <>
    <span className="fs-message-port-halo" aria-hidden="true" />
    <span className="fs-message-port-body" aria-hidden="true"><Icon name="chat" /></span>
    {!!held && <span className="fs-message-port-count" key={held}>{held}</span>}
  </>;
}

export function MessagePortButton({ node, box, doc, snapshot, drag, start }: {
  node: FlowNode; box: Box; doc: FlowspaceDocument; snapshot: FlowspaceSnapshot | null;
  drag: MessageDragState | null; start: (event: PointerEvent, nodeId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const store = useCanvasInteractionStore();
  const pointerSession = useSyncExternalStore(store.subscribePointerSession, store.getPointerSession, () => null);
  useEffect(() => store.subscribePointerSession(() => setOpen(false)), [store]);
  const links = doc.messageLinks?.filter(link => link.a.nodeId === node.id || link.b.nodeId === node.id) ?? [];
  const summaries = new Map(snapshot?.messageSummaries?.map(item => [item.linkId, item]));
  const point = messagePortPoint(box);
  const origin = drag?.fromNodeId === node.id;
  const allowed = drag && !origin && !!messageDirection(doc, drag.fromNodeId, node.id);
  const held = links.reduce((sum, link) => sum + (summaries.get(link.id)?.counts.held ?? 0), 0);
  const unread = links.reduce((sum, link) => { const counts = summaries.get(link.id)?.counts;
    return sum + (counts?.pending ?? 0) + (counts?.held ?? 0) + (counts?.accepted ?? 0); }, 0);
  return <button type="button" className={["fs-message-port", links.length && "is-linked", unread && "has-traffic", held && "has-held",
    drag && "is-wiring", origin && "is-origin", allowed && "is-available", drag?.targetNodeId === node.id && "is-target"].filter(Boolean).join(" ")}
    data-node-id={node.id} data-message-port="message" style={{ left: point.x - box.x, top: point.y - box.y }}
    aria-label={t("message_port_summary", { count: links.length, held })}
    onPointerEnter={() => setOpen(true)} onPointerLeave={() => setOpen(false)} onFocus={() => setOpen(true)} onBlur={() => setOpen(false)}
    onPointerDown={event => { setOpen(false); start(event, node.id); }}>
    <MessagePortGlyph held={held} />
    {open && !pointerSession && !drag && <span className="fs-message-port-tip" role="tooltip">
      <span className="fs-message-port-tip-head">
        <span className="fs-message-port-tip-icon"><Icon name="chat" /></span>
        <strong>{t("message_port")}</strong>
        {!!links.length && <em>{links.length}</em>}
      </span>
      {!!links.length && <span className="fs-message-port-tip-peers">
        {links.map(link => { const id = link.a.nodeId === node.id ? link.b.nodeId : link.a.nodeId;
          const counts = summaries.get(link.id)?.counts;
          return <span key={link.id} className={counts?.held ? "is-held" : counts?.pending || counts?.accepted ? "is-busy" : ""}>
            <i aria-hidden="true" />{doc.nodes.find(peer => peer.id === id)?.title ?? id}
          </span>; })}
      </span>}
      <small>{links.length ? t("message_port_pending", { unread, held }) : t("message_port_drag_hint")}</small>
    </span>}
  </button>;
}
