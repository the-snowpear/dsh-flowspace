import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type PointerEvent, type RefObject, type SetStateAction } from "react";
import { canLinkMessage, messagePortOf, messagePortPoint } from "../../core/messages.ts";
import { uid } from "../../core/document.ts";
import type { MessageLink } from "../../sdk/index.ts";
import type { FlowNode, FlowspaceDocument, FlowspaceSnapshot } from "../../types.ts";
import { toWorld } from "../geometry.ts";
import { buildMessageWires, messageEndpointBox, type MessageWireLayout } from "./messageLinkScene.ts";
import type { CanvasInteractionStore } from "./interactionStore.ts";
import type { EditDocFn, SelectionState } from "./canvasTypes.ts";

export interface MessageDragState { fromNodeId: string; from: { x: number; y: number }; current: { x: number; y: number }; targetNodeId?: string; direction?: MessageLink["direction"]; }
export function newMessageLink(a: string, b: string, direction: MessageLink["direction"] = "both"): MessageLink {
  return { id: uid(), a: { nodeId: a, portId: "message" }, b: { nodeId: b, portId: "message" }, direction, enabled: true,
    delivery: { a: { whenBusy: "next-step", whenIdle: "hold" }, b: { whenBusy: "next-step", whenIdle: "hold" } }, limits: { maxHops: 8, perMinute: 20 } };
}
export function messageDirection(doc: FlowspaceDocument, a: string, b: string): MessageLink["direction"] | undefined {
  return (["both", "a-to-b", "b-to-a"] as const).find(direction => canLinkMessage(doc,
    { nodeId: a, portId: "message" }, { nodeId: b, portId: "message" }, { direction }).ok);
}
export function useMessageLinks({ doc, docRef, snapshot, lod, expanded, visible, previewHeights, viewportRef, store, edit, setSelection, setInspectorOpen }: {
  doc: FlowspaceDocument; docRef: MutableRefObject<FlowspaceDocument>; snapshot: FlowspaceSnapshot | null; lod: boolean;
  expanded: Set<string>; visible: (node: FlowNode | undefined, allowCollapsed?: boolean) => boolean; previewHeights: Map<string, number>;
  viewportRef: RefObject<HTMLDivElement>; store: CanvasInteractionStore; edit: EditDocFn;
  setSelection: Dispatch<SetStateAction<SelectionState>>; setInspectorOpen: Dispatch<SetStateAction<boolean>>;
}) {
  const [drag, setDrag] = useState<MessageDragState | null>(null);
  const stop = useRef<() => void>();
  const [waypoint, setWaypoint] = useState<{ id: string; index: number; x: number; y: number }>();
  useEffect(() => () => stop.current?.(), []);
  const renderedDoc = useMemo(() => waypoint ? { ...doc, messageLinks: doc.messageLinks?.map(link => link.id === waypoint.id
    ? { ...link, waypoints: link.waypoints?.map((point, index) => index === waypoint.index ? { ...point, x: waypoint.x, y: waypoint.y } : point) } : link) } : doc, [doc, waypoint]);
  const wires = useMemo(() => buildMessageWires(renderedDoc, snapshot, lod, expanded, visible, previewHeights),
    [renderedDoc, snapshot, lod, expanded, visible, previewHeights]);
  const select = useCallback((id: string) => { setSelection({ nodes: [], groups: [], edge: null, messageLink: id }); setInspectorOpen(true); }, [setSelection, setInspectorOpen]);
  const update = useCallback((id: string, patch: Partial<MessageLink>) => edit(document => {
    const link = document.messageLinks?.find(link => link.id === id); if (link) Object.assign(link, patch);
  }), [edit]);
  const track = useCallback((event: PointerEvent, move: (event: globalThis.PointerEvent) => void, end: (event: globalThis.PointerEvent, cancel: boolean) => void) => {
    stop.current?.();
    const pointerId = event.pointerId;
    const moving = (event: globalThis.PointerEvent) => { if (event.pointerId === pointerId) move(event); };
    const finishing = (event: globalThis.PointerEvent) => { if (event.pointerId === pointerId) { cleanup(); end(event, event.type === "pointercancel"); } };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); cleanup(); setDrag(null); setWaypoint(undefined); } };
    const cleanup = () => { window.removeEventListener("keydown", escape, true); window.removeEventListener("pointermove", moving, true); window.removeEventListener("pointerup", finishing, true); window.removeEventListener("pointercancel", finishing, true); stop.current = undefined; };
    window.addEventListener("keydown", escape, true); window.addEventListener("pointermove", moving, true); window.addEventListener("pointerup", finishing, true); window.addEventListener("pointercancel", finishing, true); stop.current = cleanup;
  }, []);
  const start = useCallback((event: PointerEvent, nodeId: string) => {
    event.stopPropagation(); event.preventDefault(); if (event.button !== 0 || !viewportRef.current) return;
    const node = docRef.current.nodes.find(node => node.id === nodeId); if (!node || !messagePortOf(node)) return;
    const rect = viewportRef.current.getBoundingClientRect();
    const from = messagePortPoint(messageEndpointBox(docRef.current, node, lod, expanded, previewHeights).box);
    const initial = { fromNodeId: nodeId, from, current: from };
    setDrag(initial);
    const resolve = (event: globalThis.PointerEvent): MessageDragState => {
      const document = docRef.current, current = toWorld(store.getCamera(), rect, event.clientX, event.clientY);
      const candidates = document.nodes.filter(candidate => candidate.id !== nodeId && visible(candidate, true) && messagePortOf(candidate)).toReversed();
      for (const candidate of candidates) {
        const box = messageEndpointBox(document, candidate, lod, expanded, previewHeights).box, port = messagePortPoint(box);
        const near = Math.hypot(current.x - port.x, current.y - port.y) < 18 / store.getCamera().zoom;
        if (!near && (current.x < box.x || current.x > box.x + box.w || current.y < box.y || current.y > box.y + box.h)) continue;
        const direction = messageDirection(document, nodeId, candidate.id);
        if (direction) return { ...initial, current: port, targetNodeId: candidate.id, direction };
      }
      return { ...initial, current };
    };
    track(event, event => setDrag(resolve(event)), (event, cancelled) => {
      const end = resolve(event); setDrag(null); if (cancelled || !end.targetNodeId) return;
      let id = "";
      edit(document => { if (!messageDirection(document, nodeId, end.targetNodeId!)) return;
        const link = newMessageLink(nodeId, end.targetNodeId!, end.direction); id = link.id; (document.messageLinks ??= []).push(link); });
      if (id) select(id);
    });
  }, [docRef, viewportRef, lod, expanded, previewHeights, visible, store, edit, select, track]);
  const startWaypoint = useCallback((event: PointerEvent, wire: MessageWireLayout, index: number) => {
    event.stopPropagation(); event.preventDefault(); if (event.button !== 0 || !viewportRef.current) return;
    const rect = viewportRef.current.getBoundingClientRect();
    track(event, next => { const point = toWorld(store.getCamera(), rect, next.clientX, next.clientY); setWaypoint({ id: wire.link.id, index, ...point }); }, (last, cancel) => {
      setWaypoint(undefined); if (cancel) return; const point = toWorld(store.getCamera(), rect, last.clientX, last.clientY);
      update(wire.link.id, { waypoints: wire.link.waypoints!.map((old, i) => i === index ? { ...old, x: point.x, y: point.y } : old) });
    });
  }, [viewportRef, store, track, update]);
  return { wires, drag, start, select, update, startWaypoint };
}
