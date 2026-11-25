import { groupDescendants } from "./document.ts";
import type { DirectorFocus, FlowEdge, FlowNode, FlowspaceDocument } from "../types.ts";

const GAP = 48;
const COLUMN_GAP = 96;
const ROW_GAP = 40;

interface Rect { x: number; y: number; w: number; h: number }

function rect(node: Pick<FlowNode, "x" | "y" | "width" | "height">): Rect {
  return { x: node.x, y: node.y, w: node.width, h: node.height };
}

function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

function bounds(nodes: FlowNode[]): Rect {
  if (!nodes.length) return { x: 0, y: 0, w: 0, h: 0 };
  const x = Math.min(...nodes.map((node) => node.x));
  const y = Math.min(...nodes.map((node) => node.y));
  const right = Math.max(...nodes.map((node) => node.x + node.width));
  const bottom = Math.max(...nodes.map((node) => node.y + node.height));
  return { x, y, w: right - x, h: bottom - y };
}

function layerNodes(nodes: FlowNode[], edges: FlowEdge[], includeSatellites = false): FlowNode[][] {
  const executable = nodes.filter((node) => node.kind === "agent" || node.kind === "flow");
  const ids = new Set(executable.map((node) => node.id));
  const forward = edges.filter((edge) => edge.kind === "continuation" && ids.has(edge.source) && ids.has(edge.target));
  const incoming = new Map<string, string[]>();
  for (const node of executable) incoming.set(node.id, []);
  for (const edge of forward) incoming.get(edge.target)!.push(edge.source);
  const depths = new Map<string, number>();
  const visiting = new Set<string>();
  const depth = (id: string): number => {
    const known = depths.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const value = Math.max(-1, ...(incoming.get(id) ?? []).map((source) => depth(source))) + 1;
    visiting.delete(id);
    depths.set(id, value);
    return value;
  };
  for (const node of executable) depth(node.id);
  const max = Math.max(-1, ...depths.values());
  const layers: FlowNode[][] = Array.from({ length: max + 1 }, () => []);
  for (const node of executable) layers[depths.get(node.id) ?? 0].push(node);
  for (const layer of layers) layer.sort((a, b) => a.y - b.y || a.x - b.x);
  if (includeSatellites) {
    const layered = new Set(layers.flat().map((node) => node.id));
    const satellites = nodes.filter((node) => !layered.has(node.id)).toSorted((a, b) => a.y - b.y || a.x - b.x);
    if (satellites.length) layers.push(satellites);
  }
  return layers;
}

/** Layout a group using only document geometry. The function mutates the document like the legacy client helper. */
export function arrangeGroup(doc: FlowspaceDocument, groupId: string, targetIds: string[] = []): boolean {
  const group = doc.nodes.find((node) => node.id === groupId && node.kind === "group");
  if (!group) return false;
  const target = new Set(targetIds);
  const children = doc.nodes.filter((node) => node.parentId === groupId && (!target.size || target.has(node.id)) && !node.pinned);
  if (!children.length) return false;
  const oldGroupSize = { width: group.width, height: group.height };
  const before = new Map(children.map((node) => [node.id, { x: node.x, y: node.y }]));
  const layers = layerNodes(children, doc.edges);
  const satellites = children.filter((node) => !layers.flat().some((item) => item.id === node.id));
  let x = group.x + GAP;
  for (const layer of layers) {
    let y = group.y + 56;
    for (const node of layer) {
      node.x = x;
      node.y = y;
      y += node.height + ROW_GAP;
    }
    x += Math.max(312, ...layer.map((node) => node.width)) + COLUMN_GAP;
  }
  let looseX = group.x + GAP;
  const looseY = group.y + Math.max(120, group.height - 96);
  for (const node of satellites) {
    node.x = looseX;
    node.y = looseY;
    looseX += node.width + GAP;
  }
  const content = bounds(children);
  group.width = Math.max(group.width, content.x + content.w + GAP - group.x);
  group.height = Math.max(group.height, content.y + content.h + GAP - group.y);
  return children.some((node) => before.get(node.id)!.x !== node.x || before.get(node.id)!.y !== node.y) ||
    oldGroupSize.width !== group.width || oldGroupSize.height !== group.height;
}

/** Arrange movable nodes while leaving pinned nodes and nodes outside the optional scope untouched. */
export function arrangeCanvas(doc: FlowspaceDocument, targetIds: string[] = []): boolean {
  const target = new Set(targetIds);
  const movable = doc.nodes.filter((node) => !node.pinned && (!target.size || target.has(node.id)) && node.kind !== "group");
  if (!movable.length) return false;
  const before = new Map(movable.map((node) => [node.id, { x: node.x, y: node.y }]));
  const layers = layerNodes(movable, doc.edges, true);
  let x = Math.min(...movable.map((node) => node.x));
  for (const layer of layers) {
    let y = Math.min(...movable.map((node) => node.y));
    for (const node of layer) {
      const obstacles = doc.nodes.filter((item) => item !== node && (!target.size || !target.has(item.id)));
      while (obstacles.some((item) => overlaps({ x, y, w: node.width, h: node.height }, rect(item)))) y += node.height + ROW_GAP;
      node.x = x;
      node.y = y;
      y += node.height + ROW_GAP;
    }
    x += Math.max(312, ...layer.map((node) => node.width)) + COLUMN_GAP;
  }
  return movable.some((node) => before.get(node.id)!.x !== node.x || before.get(node.id)!.y !== node.y);
}

/** Compute stable DAG positions without reading the DOM or browser globals. */
export function computeAutoLayout(
  nodes: FlowNode[],
  edges: FlowEdge[],
  opts?: { targetIds?: string[]; groupId?: string },
): Map<string, { x: number; y: number }> {
  const scope = opts?.groupId
    ? new Set(groupDescendants({ nodes, edges } as FlowspaceDocument, opts.groupId))
    : opts?.targetIds?.length ? new Set(opts.targetIds) : new Set(nodes.map((node) => node.id));
  const movable = nodes.filter((node) => scope.has(node.id) && node.kind !== "group" && !node.pinned);
  const layers = layerNodes(movable, edges);
  const result = new Map<string, { x: number; y: number }>();
  const anchor = opts?.groupId ? nodes.find((node) => node.id === opts.groupId) : undefined;
  let x = anchor ? anchor.x + GAP : Math.min(0, ...movable.map((node) => node.x));
  const y0 = anchor ? anchor.y + 56 : Math.min(0, ...movable.map((node) => node.y));
  for (const layer of layers) {
    let y = y0;
    let width = 0;
    for (const node of layer) {
      result.set(node.id, { x: Math.round(x / 12) * 12, y: Math.round(y / 12) * 12 });
      y += node.height + ROW_GAP;
      width = Math.max(width, node.width);
    }
    x += width + COLUMN_GAP;
  }
  return result;
}

function candidateFree(candidate: Rect, occupied: Rect[]): boolean {
  return !occupied.some((item) => overlaps(candidate, item));
}

/** Place only newly created nodes near the requested context without moving any pre-existing node. */
export function placeNewSubgraphInFreeSpace(
  beforeDoc: FlowspaceDocument,
  afterDoc: FlowspaceDocument,
  newNodeIds: string[],
  opts: { anchorNodeIds?: string[]; focus?: DirectorFocus } = {},
): FlowspaceDocument {
  const ids = new Set(newNodeIds);
  const fresh = afterDoc.nodes.filter((node) => ids.has(node.id));
  if (!fresh.length) return afterDoc;
  const hasOverlap = fresh.some((node, index) => fresh.slice(index + 1).some((other) => overlaps(rect(node), rect(other))));
  if (hasOverlap) {
    const layers = layerNodes(fresh, afterDoc.edges, true);
    let columnX = Math.min(...fresh.map((node) => node.x));
    const startY = Math.min(...fresh.map((node) => node.y));
    for (const layer of layers) {
      let rowY = startY;
      for (const node of layer) {
        node.x = columnX;
        node.y = rowY;
        rowY += node.height + ROW_GAP;
      }
      columnX += Math.max(312, ...layer.map((node) => node.width)) + COLUMN_GAP;
    }
  }
  const original = bounds(fresh);
  const occupied = beforeDoc.nodes.map(rect);
  const beforeById = new Map(beforeDoc.nodes.map((node) => [node.id, node]));
  const anchors = (opts.anchorNodeIds ?? []).map((id) => beforeById.get(id)).filter((node): node is FlowNode => !!node);
  const focusNodes = (opts.focus?.nodeIds ?? []).map((id) => beforeById.get(id)).filter((node): node is FlowNode => !!node);
  const origins: Array<{ x: number; y: number }> = [];
  for (const node of anchors) origins.push({ x: node.x + node.width + GAP, y: node.y });
  for (const node of focusNodes) origins.push({ x: node.x + node.width + GAP, y: node.y });
  if (opts.focus?.viewport) {
    origins.push({ x: opts.focus.viewport.x + GAP, y: opts.focus.viewport.y + GAP });
  }
  const right = beforeDoc.nodes.reduce((value, node) => Math.max(value, node.x + node.width), 0) + GAP;
  origins.push({ x: right, y: original.y });
  origins.push({ x: right, y: 0 });
  const tryOrigin = (origin: { x: number; y: number }) => {
    const dx = origin.x - original.x;
    const dy = origin.y - original.y;
    const candidate = { x: original.x + dx, y: original.y + dy, w: original.w, h: original.h };
    return candidateFree(candidate, occupied) ? { dx, dy } : undefined;
  };
  let shift = origins.map(tryOrigin).find((value): value is { dx: number; dy: number } => !!value);
  if (!shift) {
    let y = original.y;
    let attempts = 0;
    while (!shift && attempts < 256) {
      const candidate = tryOrigin({ x: right, y });
      if (candidate) shift = candidate;
      y += original.h + GAP;
      attempts += 1;
    }
    if (!shift) {
      const farRight = occupied.reduce((value, item) => Math.max(value, item.x + item.w), right) + GAP;
      shift = { dx: farRight - original.x, dy: 0 };
    }
  }
  for (const node of fresh) {
    node.x += shift.dx;
    node.y += shift.dy;
  }
  return afterDoc;
}
