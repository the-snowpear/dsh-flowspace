import { useEffect, useMemo, useRef, useState } from "react";
import type { FlowNode, FlowspaceDocument, FlowspaceSnapshot } from "../../types.ts";
import type { Box } from "../geometry.ts";
import type { WireWorker } from "../wireWorker.ts";
import { pathExtent, sampleWirePath, type GuideRouteTask } from "../sceneWires.ts";
import { buildMessageWires, type MessageWireLayout } from "./messageLinkScene.ts";
import type { MessageWaypointEdit } from "./canvasTypes.ts";

export function applyMessageRoutes(wires: MessageWireLayout[], routeKey: string,
  routed: { key: string; paths: ReadonlyMap<string, string> } | undefined): MessageWireLayout[] {
  return wires.map(wire => {
    const path = routed?.key === routeKey && !wire.link.waypoints?.length ? routed.paths.get(wire.link.id) : undefined;
    if (!path) return wire;
    const samples = sampleWirePath(path);
    return { ...wire, path, extent: pathExtent(path), label: samples[Math.floor(samples.length / 2)]?.point ?? wire.from };
  });
}

/** Geometry and worker lifecycle only; all interaction ownership stays in useCanvasGestures. */
export function useMessageWireScene({ doc, snapshot, lod, expanded, visible, previewHeights, routingBoxes, waypoint }: {
  doc: FlowspaceDocument; snapshot: FlowspaceSnapshot | null; lod: boolean; expanded: Set<string>;
  visible: (node: FlowNode | undefined, allowCollapsed?: boolean) => boolean; previewHeights: Map<string, number>;
  routingBoxes: Box[]; waypoint: MessageWaypointEdit | null;
}) {
  const renderedDoc = useMemo(() => waypoint ? { ...doc, messageLinks: doc.messageLinks?.map(link => link.id === waypoint.linkId
    ? { ...link, waypoints: waypoint.waypoints } : link) } : doc, [doc, waypoint]);
  const worker = useRef<WireWorker>();
  const [workerReady, setWorkerReady] = useState(false);
  const [routed, setRouted] = useState<{ key: string; paths: Map<string, string> }>();
  useEffect(() => {
    let disposed = false;
    void import("../wireWorker.ts").then(({ WireWorker }) => {
      if (disposed) return;
      const instance = worker.current = new WireWorker();
      instance.start(() => setWorkerReady(false));
      setWorkerReady(instance.available);
    });
    return () => { disposed = true; worker.current?.dispose(); };
  }, []);
  const deferred = workerReady && (renderedDoc.messageLinks?.length ?? 0) >= 40;
  const mode = doc.prefs?.wireRouting ?? "overlap";
  const baseWires = useMemo(() => buildMessageWires(renderedDoc, snapshot, lod, expanded, visible, previewHeights,
    { mode: deferred ? "overlap" : mode, boxes: routingBoxes }),
  [renderedDoc, snapshot, lod, expanded, visible, previewHeights, deferred, mode, routingBoxes]);
  const routeKey = JSON.stringify([mode, routingBoxes, baseWires.map(wire => [wire.link.id, wire.from, wire.to, wire.link.waypoints])]);
  useEffect(() => {
    if (!deferred || mode !== "avoid") { worker.current?.discard(); return; }
    const paths = new Map<string, string>();
    const tasks: GuideRouteTask[] = baseWires.filter(wire => !wire.link.waypoints?.length).map(wire => ({
      kind: "guide", id: wire.link.id, key: routeKey, from: wire.from, to: wire.to, mode: "avoid", edgeKind: "reference", message: true,
    }));
    worker.current?.request({ boxes: routingBoxes, tasks, receive(results) {
      for (const result of results) if (result.kind === "guide") paths.set(result.id, result.entry.path);
      setRouted({ key: routeKey, paths: new Map(paths) });
    } });
    return () => worker.current?.discard();
  }, [routeKey, deferred, mode]);
  return useMemo(() => applyMessageRoutes(baseWires, routeKey, routed), [baseWires, routeKey, routed]);
}
