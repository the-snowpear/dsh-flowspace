import { messagePortOf, messagePortPoint } from "../../core/messages.ts";
import type { MessageLink } from "../../sdk/index.ts";
import { catalogVersion, flowTitle } from "../catalog.ts";
import { runtimeIndex } from "../sceneModel.ts";
import type { FlowNode, FlowspaceDocument, FlowspaceSnapshot } from "../../types.ts";
import { BoxIndex } from "../boxIndex.ts";
import { groupBox, nodeBox, portY, type Box } from "../geometry.ts";
import { kindIconName } from "../icons.tsx";
import { t } from "../i18n.ts";
import { laneGroupState } from "../nodes/FanoutView.tsx";
import { roleCardModel, roleStateText } from "../roleCard.ts";
import { nodeStatusOf } from "../SurfaceViews.tsx";
import { wirePortIds } from "./canvasGraphOps.ts";
import type { CanvasWorldProps } from "./canvasWorldTypes.ts";
import { displayHeading } from "./cards/DisplayNodeBody.tsx";
import type { OverviewVisual, OverviewPort } from "./OverviewCardAtlas.ts";

export function shouldRenderDomInLod(node: FlowNode, keepExpandedIds: ReadonlySet<string>) {
  return !!node.pinned || !!node.window || keepExpandedIds.has(node.id);
}

export interface OverviewCard {
  id: string;
  box: Box;
  node?: FlowNode;
  visual: OverviewVisual;
  kind: "node" | "structure" | "child";
}

export function overviewPorts(node: FlowNode, box: Box, edges: CanvasWorldProps["edgeIndex"], messages: readonly MessageLink[] = []): OverviewPort[] {
  const ports: OverviewPort[] = [];
  for (const kind of ["continuation", "reference", "event"] as const) {
    for (const direction of ["in", "out"] as const) {
      const status = kind === "event" && !node.flowType?.startsWith("flowspace/composite.");
      if (status && direction === "in") continue;
      const ids = wirePortIds(node, kind, direction);
      for (const id of kind === "reference" ? ids.slice(0, 1) : ids) {
        const linked = (direction === "in" ? edges.incoming : edges.outgoing).get(node.id)?.some(edge =>
          edge.kind === kind && (kind === "reference" || ((direction === "in" ? edge.targetPort : edge.sourcePort) ?? direction) === id)) ?? false;
        ports.push({ kind, direction, id, linked,
          x: status ? box.w / 2 : direction === "in" ? 0 : box.w,
          y: status ? 0 : portY(node, kind, !!box.compact, id, 0, box.h, direction) });
      }
    }
  }
  if (messagePortOf(node)) {
    const point = messagePortPoint(box);
    ports.push({ kind: "message", direction: "out", id: "message", x: point.x - box.x, y: point.y - box.y,
      linked: messages.some(link => link.a.nodeId === node.id || link.b.nodeId === node.id) });
  }
  return ports;
}

export function overviewGroupBox(
  group: FlowNode,
  props: Pick<CanvasWorldProps, "groupPorts" | "membersOf" | "keepExpandedIds"> & {
    doc?: FlowspaceDocument;
    snapshot?: FlowspaceSnapshot | null;
    nodesById?: Map<string, FlowNode>;
  },
  lod: boolean,
) {
  const ports = props.groupPorts.get(group.id) ?? [];
  const rawBox = groupBox(group, Math.max(ports.filter(p => p.direction === "in").length, ports.filter(p => p.direction === "out").length));
  const members = props.membersOf(group.id);
  let box = lod && !group.collapsed && members.length
    ? {
        ...rawBox,
        h: Math.max(180, ...members.map(node => {
          const child = nodeBox(node, true, props.keepExpandedIds.has(node.id));
          return child.y + child.h - rawBox.y + 24;
        })),
      }
    : rawBox;
  if (!group.collapsed && group.fanout && props.doc && props.nodesById) {
    const fan = props.nodesById.get(group.fanout.fanId);
    const laneStats = fan && laneGroupState(props.doc, members, fan, props.snapshot?.runs);
    if (laneStats && laneStats.total === undefined) {
      const bottom = members.reduce(
        (y, n) => Math.max(y, n.y + nodeBox(n, lod, Boolean(n.pinned || props.keepExpandedIds.has(n.id))).h),
        group.y,
      );
      box = { ...box, h: Math.max(box.h, bottom - group.y + 48) };
    }
  }
  return box;
}

export function buildOverviewScene(props: Pick<CanvasWorldProps,
  "sceneNodes" | "cardBoxes" | "snapshot" | "edgeIndex" | "derivedStructure" | "childTree" | "keepExpandedIds"> & Partial<Pick<CanvasWorldProps, "doc">>) {
  const cards = new Map<string, OverviewCard>();
  const index = new BoxIndex<string>();
  const add = (card: OverviewCard) => { cards.set(card.id, card); index.set(card.id, card.box); };
  const latestRun = props.snapshot?.runs.at(-1);
  const written = new Set(props.snapshot?.containerChanges?.filter(change => latestRun && change.runId === latestRun.id && !change.revertedBy)
    .map(change => change.nodeId));
  for (const { n } of props.sceneNodes) {
    if (shouldRenderDomInLod(n, props.keepExpandedIds)) continue;
    const box = nodeBox(n, true);
    const needsRepair = runtimeIndex(props.snapshot).nodeDiagnostics.has(n.id);
    // A role runs through its members: working, or held up because the team cannot start with it.
    const role = n.kind === "role" && props.doc ? roleCardModel(n, props.doc.nodes, props.snapshot, []) : undefined;
    const status = needsRepair ? "repair"
      : role ? (role.state === "working" ? "running" : role.state === "blocked" ? "waiting" : "")
        : nodeStatusOf(props.snapshot, n.id);
    const presentationFocus = props.snapshot?.presentation?.nodeIds.includes(n.id);
    const kindTitle = n.kind === "flow" ? flowTitle(n.flowType) : t(`nodeKind_${n.kind}`);
    // Notes and displays never run; their only mark is that the latest run changed what they show.
    const runless = n.kind === "note" || n.kind === "display";
    const updated = n.kind === "display" ? !!latestRun && (n.sourceAt ?? -1) >= latestRun.createdAt : written.has(n.id);
    add({ id: n.id, node: n, box, kind: "node", visual: {
      title: n.kind === "display" && props.doc ? displayHeading(n, props.doc) : n.title,
      detail: role ? [kindTitle, roleStateText(role) || role.lead?.title].filter(Boolean).join(" · ")
        : runless ? kindTitle : `${kindTitle} · ${t(needsRepair ? "flow_graph_repair" : status || "draft")}`,
      written: updated || undefined,
      icon: kindIconName(n.kind, n.flowType), kind: n.kind, status, runMode: n.runMode,
      accent: presentationFocus || n.canvasRole === "director" ? "violet" : n.canvasRole === "operator" ? "teal" : undefined,
      width: box.w, height: box.h, ports: overviewPorts(n, box, props.edgeIndex, props.doc?.messageLinks),
    } });
  }
  for (const card of props.derivedStructure.cards) {
    add({ id: card.id, box: card.box, kind: "structure", visual: {
      title: card.title, detail: card.subtitle, icon: kindIconName(card.kind), kind: card.kind,
      status: card.runningCount ? "running" : card.waitingCount ? "waiting" : "", width: card.box.w, height: card.box.h, ports: [],
    } });
  }
  for (const card of props.childTree.cards) {
    add({ id: card.id, box: card.box, kind: "child", visual: {
      title: card.title, detail: card.name, icon: "agent", kind: "sub", status: card.running ? "running" : "",
      width: card.box.w, height: card.box.h, ports: [],
    } });
  }
  return { cards, index, catalogVersion };
}

export type OverviewScene = ReturnType<typeof buildOverviewScene>;
