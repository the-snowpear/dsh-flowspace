import { expandAgentReferences, isInjectReference } from "./agentSlots.ts";
import { canStartFlowNode } from "./nodes/policy.ts";
import type {
  ContinuationEdge,
  FlowEdge,
  FlowNode,
  FlowspaceDocument,
  FlowspaceRun,
  LaunchPlan,
  StartRequest,
} from "../types.ts";
import { members } from "./document.ts";
import { isExecutable } from "./nodes/registry.ts";

export const DEFAULT_LOOP_MAX_ROUNDS = 3;

export function canAdvanceOnly(run: FlowspaceRun, edge: FlowEdge) {
  if (!run.singleNodeOnly) return true;
  const owner = run.graph.compositeOwners?.[edge.source];
  return !!owner && owner.instanceId === run.graph.compositeOwners?.[edge.target]?.instanceId;
}

export function activeEdges(edges: readonly FlowEdge[]): ContinuationEdge[] {
  return edges.filter((e): e is ContinuationEdge => e.kind === "continuation");
}

/** Stable SCC key: sorted unique node IDs joined by comma. */
export function cycleKeyOf(nodeIds: readonly string[]): string {
  return [...new Set(nodeIds)].sort().join(",");
}

export interface CycleInfo {
  key: string;
  nodeIds: string[];
  edgeIds: string[];
  maxRounds: number;
}

/** Return whether a node is inside the immutable authorization boundary of a run. */
export function isWithinHardBoundary(run: Pick<FlowspaceRun, "hardBoundaryScope">, nodeId: string): boolean {
  return !run.hardBoundaryScope || run.hardBoundaryScope.includes(nodeId);
}

/**
 * Forward reachability for operator recursion checks. Event edges are included
 * because an operator can be re-entered by a status/event delivery even when
 * no continuation edge points back to it.
 */
export function reachableWithEvents(
  roots: string[],
  edges: FlowEdge[],
  nodes?: FlowNode[],
): string[] {
  const offIds = nodes
    ? new Set(nodes.filter((node) => node.runMode === "off").map((node) => node.id))
    : new Set<string>();
  const links = edges.filter(
    (edge) => edge.kind === "continuation" || edge.kind === "event",
  );
  const found = new Set<string>();
  const visit = (id: string): void => {
    if (offIds.has(id) || found.has(id)) return;
    found.add(id);
    for (const edge of links) {
      if (edge.source === id && !offIds.has(edge.target)) visit(edge.target);
    }
  };
  roots.forEach(visit);
  return [...found];
}

/**
 * Forward reachability along active continuation edges.
 * When `nodes` is provided, `off` (disabled) nodes act as execution stops while
 * `bypass` nodes remain transparent pass-through conduits.
 */
export function reachable(
  roots: string[],
  edges: FlowEdge[],
  nodes?: FlowNode[],
): string[] {
  const offIds = nodes
    ? new Set(nodes.filter((n) => n.runMode === "off").map((n) => n.id))
    : new Set<string>();
  const validRoots = roots.filter((id) => !offIds.has(id));
  const found = new Set(validRoots);
  const links = activeEdges(edges);
  const visit = (id: string): void => {
    for (const e of links) {
      if (
        e.source === id &&
        !offIds.has(e.target) &&
        !found.has(e.target)
      ) {
        found.add(e.target);
        visit(e.target);
      }
    }
  };
  validRoots.forEach(visit);
  return [...found];
}

/**
 * Upstream ancestor cone leading into `targets` along active continuation edges,
 * stopping at `off` nodes. Used by `"to-node"` partial DAG execution.
 */
export function ancestorsOf(
  targets: string[],
  edges: FlowEdge[],
  nodes?: FlowNode[],
): string[] {
  const offIds = nodes
    ? new Set(nodes.filter((n) => n.runMode === "off").map((n) => n.id))
    : new Set<string>();
  const validTargets = targets.filter((id) => !offIds.has(id));
  const found = new Set(validTargets);
  const links = activeEdges(edges);
  const visitBack = (id: string): void => {
    for (const e of links) {
      if (
        e.target === id &&
        !offIds.has(e.source) &&
        !found.has(e.source)
      ) {
        found.add(e.source);
        visitBack(e.source);
      }
    }
  };
  validTargets.forEach(visitBack);
  return [...found];
}

/**
 * Resolve direct or bypassed upstream connections (`u -> [bypass...] -> v`).
 */
export function hasEligibleUpstream(
  targetId: string,
  eligibleIds: Set<string>,
  bypassedIds: Set<string>,
  links: FlowEdge[],
): boolean {
  const seen = new Set<string>([targetId]);
  const stack = [targetId];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const e of links) {
      if (e.target !== cur) continue;
      if (eligibleIds.has(e.source) && e.source !== targetId) return true;
      if (bypassedIds.has(e.source) && !seen.has(e.source)) {
        seen.add(e.source);
        stack.push(e.source);
      }
    }
  }
  return false;
}

/** Strongly connected components and stable DFS order distinguish loop feedback. */
export function graphOrder(
  nodes: readonly FlowNode[],
  edges: readonly FlowEdge[],
  roots: readonly string[],
): {
  component: Map<string, number>;
  rank: Map<string, number>;
  cyclic: Set<number>;
} {
  // Layout callers can supply their entire vertex set as ordered roots.
  const ids = new Set([...roots, ...nodes.filter(isExecutable).map((n) => n.id)]);
  const links = activeEdges(edges).filter((edge) => ids.has(edge.source) && ids.has(edge.target));
  const index = new Map<string, number>(),
    low = new Map<string, number>(),
    component = new Map<string, number>(),
    rank = new Map<string, number>(),
    cyclic = new Set<number>();
  const stack: string[] = [],
    onStack = new Set<string>();
  let tick = 0,
    comp = 0;
  const visit = (v: string): void => {
    index.set(v, tick);
    low.set(v, tick++);
    rank.set(v, rank.size);
    stack.push(v);
    onStack.add(v);
    for (const e of links.filter((e) => e.source === v)) {
      if (!index.has(e.target)) {
        visit(e.target);
        low.set(v, Math.min(low.get(v)!, low.get(e.target)!));
      } else if (onStack.has(e.target))
        low.set(v, Math.min(low.get(v)!, index.get(e.target)!));
    }
    if (low.get(v) === index.get(v)) {
      const group: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        component.set(w, comp);
        group.push(w);
      } while (w !== v);
      if (
        group.length > 1 ||
        links.some((e) => e.source === v && e.target === v)
      )
        cyclic.add(comp);
      comp++;
    }
  };
  [...roots, ...ids].forEach((id) => {
    if (ids.has(id) && !index.has(id)) visit(id);
  });
  return { component, rank, cyclic };
}

/** Enumerate all active cyclic SCCs with their stable key, nodes, internal edges, and effective limit. */
export function cyclesOf(
  nodes: readonly FlowNode[],
  edges: readonly FlowEdge[],
  loopLimits?: Readonly<Record<string, number>>,
): CycleInfo[] {
  const links = activeEdges(edges);
  const ids = [...new Set([...nodes.filter(isExecutable).map((n) => n.id), ...links.flatMap((e) => [e.source, e.target])])];
  const { component, cyclic } = graphOrder(nodes, links, ids);
  const nodesByComp = new Map<number, string[]>();
  const edgesByComp = new Map<number, string[]>();
  for (const id of ids) {
    const comp = component.get(id);
    if (comp === undefined || !cyclic.has(comp)) continue;
    const list = nodesByComp.get(comp);
    if (list) list.push(id);
    else nodesByComp.set(comp, [id]);
  }
  for (const edge of links) {
    const sc = component.get(edge.source);
    const tc = component.get(edge.target);
    if (sc === undefined || sc !== tc || !cyclic.has(sc)) continue;
    const list = edgesByComp.get(sc);
    if (list) list.push(edge.id);
    else edgesByComp.set(sc, [edge.id]);
  }
  const result: CycleInfo[] = [];
  for (const [comp, memberIds] of nodesByComp) {
    const edgeIds = edgesByComp.get(comp) ?? [];
    if (!edgeIds.length) continue;
    const sortedNodes = [...new Set(memberIds)].sort();
    const key = sortedNodes.join(",");
    const rawLimit = loopLimits?.[key];
    const maxRounds = typeof rawLimit === "number" && Number.isFinite(rawLimit) && rawLimit >= 1
      ? Math.trunc(rawLimit)
      : DEFAULT_LOOP_MAX_ROUNDS;
    result.push({ key, nodeIds: sortedNodes, edgeIds, maxRounds });
  }
  return result.sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Reconcile document-level loopLimits when topology changes (cycles created, split, merged, or broken).
 * When cycles split or merge, overlapping prior entries contribute their minimum value (A7).
 */
export function reconcileLoopLimits(
  nodes: readonly FlowNode[],
  edges: readonly FlowEdge[],
  previous?: Readonly<Record<string, number>>,
): Record<string, number> | undefined {
  const cycles = cyclesOf(nodes, edges);
  if (!cycles.length) return undefined;
  const priorEntries = Object.entries(previous ?? {})
    .filter(([, limit]) => typeof limit === "number" && Number.isFinite(limit) && limit >= 1)
    .map(([key, limit]) => ({ key, nodes: new Set(key.split(",").filter(Boolean)), limit: Math.trunc(limit) }));

  const next: Record<string, number> = {};
  for (const cycle of cycles) {
    const exact = previous?.[cycle.key];
    if (typeof exact === "number" && Number.isFinite(exact) && exact >= 1) {
      next[cycle.key] = Math.trunc(exact);
      continue;
    }
    const overlapping = priorEntries
      .filter((entry) => cycle.nodeIds.some((id) => entry.nodes.has(id)))
      .map((entry) => entry.limit);
    if (overlapping.length) {
      next[cycle.key] = Math.min(...overlapping);
    }
  }
  return Object.keys(next).length ? next : undefined;
}

/** Active edges inside strongly connected components, optionally limited to one edge's cycle. */
export function cycleEdgesOf(edges: readonly FlowEdge[], edgeId?: string): Set<string> {
  const links = activeEdges(edges);
  const ids = [...new Set(links.flatMap(edge => [edge.source, edge.target]))];
  const { component, cyclic } = graphOrder([], links, ids);
  const selected = edgeId === undefined ? undefined : links.find(edge => edge.id === edgeId);
  const selectedGroup = selected && component.get(selected.source) === component.get(selected.target)
    ? component.get(selected.source) : undefined;
  return new Set(links.filter(edge => {
    const group = component.get(edge.source)!;
    return cyclic.has(group) && group === component.get(edge.target) &&
      (edgeId === undefined || selectedGroup === group);
  }).map(edge => edge.id));
}

/** Find the CycleInfo containing a given edge (or node), if any. */
export function cycleForEdge(
  nodes: readonly FlowNode[],
  edges: readonly FlowEdge[],
  edgeId: string,
  loopLimits?: Readonly<Record<string, number>>,
): CycleInfo | undefined {
  return cyclesOf(nodes, edges, loopLimits).find((cycle) => cycle.edgeIds.includes(edgeId));
}

/** Set the cycle-level round limit on a document/graph by cycle key or representative edge ID. */
export function setCycleMaxRounds(
  graph: Pick<FlowspaceDocument, "nodes" | "edges" | "loopLimits">,
  keyOrEdgeId: string,
  maxRounds: number,
): boolean {
  const cycles = cyclesOf(graph.nodes, graph.edges, graph.loopLimits);
  const target = cycles.find((cycle) => cycle.key === keyOrEdgeId || cycle.edgeIds.includes(keyOrEdgeId));
  if (!target) return false;
  (graph.loopLimits ??= {})[target.key] = Math.max(1, Math.trunc(maxRounds));
  return true;
}

export function isFanoutMaster(graph: Pick<FlowspaceDocument, "nodes">, node: FlowNode): boolean {
  if (node.masterOf) return true;
  if (node.generatedBy || !node.parentId) return false;
  const pair = graph.nodes.find(parent => parent.id === node.parentId)?.fanout;
  return !!pair && node.id !== pair.fanId && node.id !== pair.mergeId;
}

function canStartNode(doc: FlowspaceDocument, node: FlowNode): boolean {
  if (node.generatedBy || isFanoutMaster(doc, node)) return false;
  if (node.kind === "agent") return true;
  if (node.kind !== "flow" || !isExecutable(node)) return false;
  return canStartFlowNode(node, doc.edges.some(edge => edge.kind === "reference" && edge.target === node.id));
}

export function launchPlan(
  doc: FlowspaceDocument,
  request: StartRequest,
  busy: Set<string>,
  waiting: Set<string>,
): LaunchPlan {
  const effectiveKind = request.kind === "from-node" ? "single" : request.kind;
  const expandIds = (rawIds: string[]): string[] =>
    rawIds.flatMap((id) =>
      doc.nodes.find((n) => n.id === id)?.kind === "group"
        ? members(doc, id)
        : [id],
    );

  const explicitTargetIds = new Set(expandIds(request.nodeIds));
  const selected =
    effectiveKind === "global"
      ? doc.nodes.map((n) => n.id)
      : effectiveKind === "to-node"
        ? ancestorsOf([...explicitTargetIds], doc.edges, doc.nodes)
        : expandIds(request.nodeIds);

  const pool = doc.nodes.filter(
    (n) => selected.includes(n.id) && (canStartNode(doc, n) ||
      (explicitTargetIds.has(n.id) && ["single", "only", "to-node"].includes(effectiveKind) &&
        isExecutable(n) && !n.generatedBy && !isFanoutMaster(doc, n))),
  );
  const skipped: LaunchPlan["skipped"] = [];
  const bypassedIds = new Set<string>();
  const forceTargetSet =
    effectiveKind === "single" || effectiveKind === "only"
      ? explicitTargetIds
      : new Set<string>();

  const admitNode = (n: FlowNode, forceSelf: boolean): string => {
    if (busy.has(n.id)) return "正在运行";
    if (waiting.has(n.id)) return "等待确认";
    if (n.runMode === "off") return "已停用";
    if (n.runMode === "bypass") {
      bypassedIds.add(n.id);
      return "已旁路透传";
    }
    if (
      n.kind === "agent" && !n.draft.trim() && !n.instruction.trim()
    ) {
      return "尚未填写指令或消息";
    }
    if (!forceSelf && n.runMode === "confirm") return "需确认后运行";
    if (
      n.kind === "agent" && !forceSelf &&
      !n.draft.trim() &&
      n.lastSubmittedTask === n.instruction &&
      n.rerun !== "always" &&
      !(
        n.rerun === "update" &&
        expandAgentReferences(doc, n.id).some(
          ({ edge: e }) =>
            e.kind === "reference" &&
            e.target === n.id &&
            !!doc.nodes.find(source => source.id === e.source && isInjectReference(source, e)) &&
            (!e.sentVersion ||
              (!!e.currentVersion && e.sentVersion !== e.currentVersion)),
        )
      )
    ) {
      return "没有新输入";
    }
    return "";
  };

  const eligible = pool.filter((n) => {
    const why = admitNode(n, forceTargetSet.has(n.id));
    if (why) skipped.push({ nodeId: n.id, reason: why });
    return !why;
  });

  // For `"to-node"`, if every upstream ancestor was clean/already completed, run the target itself!
  if (effectiveKind === "to-node" && eligible.length === 0) {
    for (const n of pool) {
      if (!explicitTargetIds.has(n.id)) continue;
      const why = admitNode(n, true);
      if (!why) {
        eligible.push(n);
        const idx = skipped.findIndex((s) => s.nodeId === n.id);
        if (idx >= 0) skipped.splice(idx, 1);
      }
    }
  }

  const ids = new Set(eligible.map((n) => n.id)),
    links = activeEdges(doc.edges).filter(
      (e) => selected.includes(e.source) && selected.includes(e.target),
    );
  const blocked = new Set(
    reachable(
      [...busy, ...waiting].filter((id) => selected.includes(id)),
      links,
      doc.nodes,
    ),
  );
  for (const n of eligible) {
    if (blocked.has(n.id)) {
      ids.delete(n.id);
      skipped.push({ nodeId: n.id, reason: "上游仍在运行或等待确认" });
    }
  }

  const traversable = new Set([...bypassedIds, ...doc.nodes
    .filter((n) => (n.kind === "flow" || n.generatedBy || isFanoutMaster(doc, n)) &&
      isExecutable(n) && n.runMode !== "off").map((n) => n.id)]);
  const roots = [...ids].filter(
    (id) =>
      effectiveKind === "single" ||
      effectiveKind === "only" ||
      !hasEligibleUpstream(id, ids, traversable, links),
  );
  let covered = new Set(effectiveKind === "only" ? roots : reachable(roots, links, doc.nodes));
  for (const id of ids) {
    if (!covered.has(id)) {
      roots.push(id);
      covered = new Set(effectiveKind === "only" ? roots : reachable(roots, links, doc.nodes));
    }
  }
  const later = effectiveKind === "only"
    ? []
    : [...covered].filter(
        (id) =>
          !roots.includes(id) &&
          selected.includes(id) &&
          !bypassedIds.has(id),
      );
  const confirmTargets = new Set<string>();
  if (effectiveKind !== "only") {
    for (const e of links) {
      if (!covered.has(e.source) || bypassedIds.has(e.target)) continue;
      const targetNode = doc.nodes.find((n) => n.id === e.target);
      if (e.trigger === "confirm" || targetNode?.runMode === "confirm") {
        confirmTargets.add(e.target);
      }
    }
  }
  return {
    roots,
    later,
    confirmation: [...confirmTargets],
    skipped: skipped.filter((s) => !later.includes(s.nodeId)),
  };
}
