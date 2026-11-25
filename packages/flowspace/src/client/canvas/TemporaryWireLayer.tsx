import { memo, useLayoutEffect, useRef } from "react";
import { staffPath } from "../childTree.ts";
import { routePath } from "../wireRouting.ts";
import type { CanvasWorldProps } from "./canvasWorldTypes.ts";
import { useCanvasInteractionStore } from "./interactionStore.ts";

type Props = Pick<CanvasWorldProps, "connecting" | "prefs" | "routingBoxes" | "staffDrag" | "staffTip" | "staffTarget" | "snapshot" | "nodesById">;

export const TemporaryWireLayer = memo(function TemporaryWireLayer({ connecting, prefs, routingBoxes, staffDrag, staffTip, staffTarget, snapshot, nodesById }: Props) {
  const group = useRef<SVGGElement>(null);
  const store = useCanvasInteractionStore();
  const watches = snapshot?.watches?.filter((watch) => watch.state === "active" || watch.state === "ready_to_wake") ?? [];
  const active = Boolean(connecting || (staffDrag && staffTip) || watches.length);
  useLayoutEffect(() => {
    if (!active) return;
    const apply = () => {
      const view = store.getCamera();
      group.current?.setAttribute("transform", `translate(${view.x},${view.y}) scale(${view.zoom})`);
    };
    apply();
    return store.subscribeCamera(apply);
  }, [store, active]);
  if (!active) return null;
  const target = connecting?.snappedTarget?.point;
  const tip = target ?? connecting?.current;
  const path = connecting && routePath(
    connecting.anchor.direction === "in" ? tip! : connecting.fromPoint,
    connecting.anchor.direction === "in" ? connecting.fromPoint : tip!,
    { kind: connecting.kind, mode: prefs.wireRouting, obstacles: target ? routingBoxes : [], freeEnd: !target,
      waypoints: connecting.snappedTarget?.isOriginalTarget ? connecting.reconnectingEdge?.waypoints : undefined },
  );
  const disconnect = connecting?.reconnectingEdge && !target;
  const pointFor = (nodeId: string) => {
    const node = nodesById.get(nodeId);
    return node ? { x: node.x + node.width / 2, y: node.y + node.height / 2 } : undefined;
  };
  return <svg className="fs-temp-wire-stage" aria-hidden="true"><g ref={group}>
    {watches.map((watch) => {
      const from = pointFor(watch.watcherNodeId);
      const targets = watch.targetRunIds.flatMap((runId) => {
        const run = snapshot?.runs.find((candidate) => candidate.id === runId);
        return run?.roots.map((root) => pointFor(root)).filter((point): point is { x: number; y: number } => Boolean(point)) ?? [];
      });
      return from ? targets.map((to, index) => (
        <path key={`${watch.id}:${index}`} className={`fs-watch-wire ${watch.state === "ready_to_wake" ? "is-ready" : ""}`} d={`M ${from.x} ${from.y} C ${(from.x + to.x) / 2} ${from.y}, ${(from.x + to.x) / 2} ${to.y}, ${to.x} ${to.y}`} />
      )) : null;
    })}
    {connecting && <g className="fs-temp-wire-group">
      <path className={`edge-path temporary-edge-glow edge-${connecting.kind} ${disconnect ? "is-disconnecting" : ""}`} d={path!} />
      <path className={`edge-path temporary-edge edge-${connecting.kind} ${disconnect ? "is-disconnecting" : ""}`} d={path!} />
      <circle cx={connecting.fromPoint.x} cy={connecting.fromPoint.y} r={4} className="fs-wire-origin-dot" />
      {target && <circle cx={tip!.x} cy={tip!.y} r={11} className="fs-wire-snap-halo" />}
      <circle cx={tip!.x} cy={tip!.y} r={target ? 5.5 : 4.6}
        className={`fs-wire-plug-tip ${target ? "is-snapped" : disconnect ? "is-disconnecting" : ""}`} />
    </g>}
    {staffDrag && staffTip && <path className="edge-path fs-staff-line fs-staff-temp" data-snapped={!!staffTarget || undefined}
      d={staffPath(staffDrag.teamId ? staffDrag.anchor : staffTip, staffDrag.teamId ? staffTip : staffDrag.anchor)} />}
  </g></svg>;
});
