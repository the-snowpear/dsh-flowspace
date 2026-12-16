import { descriptorOf } from "../../core/nodes/registry.ts";
import { messageWireProjection } from "./messageLinkScene.ts";
import { useEffect, useMemo, useRef, useState } from "react";
import { staffPath } from "../childTree.ts";
import { collapsedAncestor, exchangeRoute, expandedGroupBox, nodeBox, type Box } from "../geometry.ts";
import { pathExtent, sampleWirePath, type CachedPath, type GuideRoute } from "../sceneWires.ts";
import { WireWorker } from "../wireWorker.ts";
import type { CanvasWorldProps } from "./canvasWorldTypes.ts";
import { messageLinkInk, messageLinkMarkers, nativeExchangeInk, type WireInk } from "./wireCanvasPalette.ts";
import { useCanvasInteractionStore } from "./interactionStore.ts";

export interface StageGuide {
  id: string;
  entry: { path: string; extent: Box; path2d?: Path2D };
  ink: WireInk;
  sourceId?: string;
  targetId?: string;
  from?: { x: number; y: number; box?: Box };
  to?: { x: number; y: number; box?: Box };
  shape?: "guide" | "staff" | "line" | "message";
  messageId?: string;
  messageWaypoints?: { x: number; y: number }[];
  messageObstacles?: Box[];
  /** A comet runs along `pulsePath` (else the guide's own path) for `PULSE_MS` from this time. */
  pulseAt?: number;
  pulsePath?: string;
  pulseColor?: WireInk["color"];
  exchange?: { a: Box; b: Box; direction: "out" | "back" };
  arrow?: boolean;
  startArrow?: boolean;
  dots?: boolean;
  staffId?: string;
  clip?: Box[];
}

export type StageSceneProps = Pick<CanvasWorldProps,
  "doc" | "snapshot" | "lod" | "nodesById" | "keepExpandedIds" | "derivedStructure" | "childTree" | "wireScene" |
  "accessoryWires" | "exchanges" | "staffWires" | "staffPulses" | "prefs" | "messageWires" | "selection"
>;

/** How long a message comet runs along its wire. */
export const PULSE_MS = 1600;

export function useStageGuides(props: StageSceneProps) {
  const { doc, snapshot, lod, nodesById, keepExpandedIds, derivedStructure, childTree,
    wireScene: { cache }, accessoryWires, exchanges, staffWires, staffPulses, prefs, messageWires, selection } = props;
  const worker = useMemo(() => new WireWorker(), []);
  const interaction = useCanvasInteractionStore();
  const [revision, refresh] = useState(0);
  const [workerEnabled, setWorkerEnabled] = useState(() => typeof Worker !== "undefined");
  const pendingRef = useRef<{ sig: string; tasks: GuideRoute[] }>({ sig: "", tasks: [] });
  const obstacleRef = useRef<{ cache: typeof cache; rev: number; boxes: Box[] }>({ cache, rev: -1, boxes: [] });
  useEffect(() => () => worker.dispose(), [worker]);
  // Rebuild once the last running comet ends, so a staffing wire drops its pulse colour.
  useEffect(() => {
    const now = Date.now();
    const next = [...messageWires.map(wire => wire.pulseAt), ...[...staffPulses.values()].map(pulse => pulse.at)]
      .flatMap(at => at && now - at < PULSE_MS ? [at + PULSE_MS - now] : []);
    if (!next.length) return;
    const timer = setTimeout(() => refresh(value => value + 1), Math.max(...next) + 5);
    return () => clearTimeout(timer);
  }, [messageWires, staffPulses]);
  const obstacleRevision = cache.obstacleRevision;
  const guides = useMemo(() => {
    const pending: GuideRoute[] = [];
    const items: StageGuide[] = [];
    for (const link of derivedStructure.links) {
      const { fromBox, toBox } = link;
      const from = { x: fromBox.x + fromBox.w, y: fromBox.y + fromBox.h / 2, box: fromBox };
      const to = { x: toBox.x, y: toBox.y + toBox.h / 2, box: toBox };
      const task = cache.guide(link.id, from, to, prefs.wireRouting);
      const existing = cache.lookupGuide(task);
      let entry: CachedPath;
      if (!existing.current && prefs.wireRouting === "avoid" && workerEnabled) {
        pending.push(task);
        entry = existing.path ?? cache.getPath(link.id, from, to, "overlap");
      } else entry = cache.getPath(link.id, from, to, prefs.wireRouting);
      items.push({ id: link.id, entry, from, to, shape: "guide",
        targetId: link.targetNodeId,
        ink: { color: link.active ? "running" : "structure", width: 1, alpha: link.active ? 0.7 : 0.4,
          dash: [0.01, 5], animation: link.active ? 2 : undefined } });
    }
    for (const wire of accessoryWires) {
      const target = nodesById.get(wire.id);
      if (!target) continue;
      const source = target.sourceNodeId ? nodesById.get(target.sourceNodeId) : undefined;
      const points = sampleWirePath(wire.path);
      const fromPt = points[0]?.point, toPt = points.at(-1)?.point;
      items.push({ id: `source:${wire.id}`, entry: wire, sourceId: target.sourceNodeId, targetId: wire.id,
        from: fromPt ? { ...fromPt, box: source && nodeBox(source, lod, keepExpandedIds.has(source.id)) } : undefined,
        to: toPt ? { ...toPt, box: nodeBox(target, lod, keepExpandedIds.has(target.id)) } : undefined,
        shape: "guide",
        ink: { color: "display", width: 1.2, alpha: 0.55, dash: [0.01, 5] } });
    }
    if (!lod) {
      for (const ex of exchanges) {
        const fg = collapsedAncestor(doc, ex.from), tg = collapsedAncestor(doc, ex.to);
        if (fg && fg.id === tg?.id) continue;
        const fromNode = nodesById.get(ex.from), toNode = nodesById.get(ex.to);
        if ((!fg && !fromNode) || (!tg && !toNode)) continue;
        const boxA = fg ? expandedGroupBox(doc, fg) : nodeBox(fromNode!, lod, keepExpandedIds.has(ex.from));
        const boxB = tg ? expandedGroupBox(doc, tg) : nodeBox(toNode!, lod, keepExpandedIds.has(ex.to));
        const geom = exchangeRoute(boxA, boxB);
        for (const [direction, id] of [["out", ex.from], ["back", ex.to]] as const) {
          if (!ex.items.some(item => item.fromId === id)) continue;
          const path = geom[direction];
          items.push({ id: `${ex.id}:${direction}`, entry: { path, extent: pathExtent(path) },
            sourceId: fg?.id ?? ex.from, targetId: tg?.id ?? ex.to, exchange: { a: boxA, b: boxB, direction },
            ink: nativeExchangeInk(), arrow: true, clip: [boxA, boxB] });
        }
      }
      for (const operation of snapshot?.nativeOperations ?? []) {
        const source = nodesById.get(operation.nodeId);
        if (!source) continue;
        for (const node of doc.nodes) {
          if ((node.kind !== operation.kind && descriptorOf(node.flowType)?.operationKind !== operation.kind) ||
              !(operation.kind === "terminal" ? node.terminalSessionId === source.sessionId :
                operation.cwd && (node.worktreePath ?? node.cwd ?? node.config?.cwd) === operation.cwd)) continue;
          const a = nodeBox(source), b = nodeBox(node);
          const from = { x: a.x + a.w / 2, y: a.y + a.h / 2 }, to = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
          const path = `M ${from.x} ${from.y} L ${to.x} ${to.y}`;
          items.push({ id: `${operation.nodeId}:${node.id}:${operation.kind}`, entry: { path, extent: pathExtent(path) },
            from, to, sourceId: source.id, targetId: node.id, shape: "line",
            ink: { color: "structure", width: 1, alpha: 0.5, dash: [0.01, 4] } });
        }
      }
    }
    for (const wire of messageWires) {
      const { path, ...projection } = messageWireProjection(wire);
      items.push({ id: "message:" + wire.link.id, messageId: wire.link.id, shape: "message", ...projection,
        messageObstacles: prefs.wireRouting === "avoid" ? cache.obstacles.all() : undefined,
        entry: { path, extent: wire.extent }, ...messageLinkMarkers(wire.link.direction),
        pulseAt: wire.pulseAt,
        ink: messageLinkInk({ broken: wire.broken, held: wire.held, enabled: wire.link.enabled, inflight: wire.inflight,
          direction: wire.link.direction, selected: selection.messageLink === wire.link.id }) });
    }
    for (const link of childTree.links) {
      const path = staffPath(link.from, link.to);
      items.push({ id: link.id, entry: { path, extent: pathExtent(path) }, from: link.from, to: link.to, shape: "staff", dots: true,
        sourceId: link.sourceNodeId,
        ink: { color: link.active ? "team" : "child", width: 1.4, alpha: link.active ? 1 : 0.5, dash: [],
          animation: link.active ? 0 : undefined } });
    }
    const now = Date.now();
    for (const wire of staffWires) {
      const path = staffPath(wire.from, wire.to);
      // A message between the lead and a member runs along the wire: down hands out work, up reports back.
      // While it runs the wire shows solid, which is all that is left of it under reduced motion.
      const pulse = staffPulses.get(wire.id);
      const pulsing = !!pulse && now - pulse.at < PULSE_MS;
      const lit = wire.active || pulsing;
      items.push({ id: `staff:${wire.id}`, entry: { path, extent: pathExtent(path) }, from: wire.from, to: wire.to, staffId: wire.id,
        sourceId: nodesById.get(wire.id)?.staffOf, targetId: wire.id, shape: "staff", dots: true,
        ...(pulsing ? { pulseAt: pulse.at, pulseColor: "team" as const, ...(pulse.up ? { pulsePath: staffPath(wire.from, wire.to, true) } : {}) } : {}),
        ink: { color: "team", width: 1.6, alpha: lit ? 1 : 0.55, dash: lit ? [] : [2, 5],
          animation: wire.active ? 0 : undefined } });
    }
    const sig = pending.map(task => `${task.id}=${task.key}`).join("|");
    const stablePending = sig === pendingRef.current.sig ? pendingRef.current.tasks : pending;
    pendingRef.current = { sig, tasks: stablePending };
    return { items, pending: stablePending };
  }, [doc, snapshot?.nativeOperations, lod, nodesById, keepExpandedIds, derivedStructure, childTree, cache, obstacleRevision,
    accessoryWires, exchanges, staffWires, staffPulses, messageWires, selection.messageLink, prefs.wireRouting, revision, workerEnabled]);
  useEffect(() => {
    if (!guides.pending.length) return;
    worker.start(() => setWorkerEnabled(false));
    if (!worker.available) { setWorkerEnabled(false); return; }
    const tasks = new Map(guides.pending.map(task => [task.id, task]));
    let changed = false;
    let unsubscribe: (() => void) | undefined;
    const publish = () => {
      if (interaction.getDrag()) return;
      unsubscribe?.();
      refresh(value => value + 1);
    };
    if (obstacleRef.current.cache !== cache || obstacleRef.current.rev !== obstacleRevision) {
      obstacleRef.current = { cache, rev: obstacleRevision, boxes: cache.obstacles.all() };
    }
    worker.request({ boxes: obstacleRef.current.boxes,
      tasks: guides.pending.map(({ kind, ...task }) => ({ ...task, kind: "guide", edgeKind: kind })),
      receive(results, done) {
        for (const result of results) {
          if (result.kind !== "guide") continue;
          const task = tasks.get(result.id);
          if (task && cache.acceptGuide(task, result.entry, obstacleRevision)) changed = true;
        }
        if (done && changed) {
          if (interaction.getDrag()) unsubscribe = interaction.subscribeDrag(publish);
          else publish();
        }
      } });
    return () => {
      unsubscribe?.();
      worker.discard();
    };
  }, [guides.pending, cache, obstacleRevision, worker, interaction]);
  return guides.items;
}
