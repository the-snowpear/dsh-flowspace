import type { FlowNode, FlowspaceRun } from "../types.ts";
import { compositeId, type CompositeDefinition } from "../core/composites.ts";
import { descriptorOf, isExecutable } from "../core/nodes/registry.ts";
import { isFanoutMaster, reachableWithEvents, reconcileLoopLimits } from "../core/graph.ts";
import { remapAgentReleasePolicy, remapNodeAgentPolicy } from "../core/nodeFields.ts";
import { compositeGraphSchema } from "./storage.ts";

function allocateIds(parent: string, local: { id: string }[], occupied: Set<string>) {
  const ids = new Map<string, string>();
  for (const item of local) {
    const base = `${parent}::${encodeURIComponent(item.id)}`;
    let id = base,
      suffix = 0;
    while (occupied.has(id)) id = `${base}:${++suffix}`;
    ids.set(item.id, id);
    occupied.add(id);
  }
  return ids;
}
const replace = (ids: string[], from: string, to: string[]) => ids.flatMap((id) => (id === from ? to : [id]));

function entryNodes(graph: CompositeDefinition["graph"]) {
  const executable = graph.nodes.filter(
    (n) => isExecutable(n) && !n.generatedBy && !isFanoutMaster(graph, n) && n.runMode !== "off",
  );
  const ids = new Set(executable.map((n) => n.id));
  const incoming = new Set(graph.edges.filter((e) => e.kind !== "reference" && ids.has(e.source)).map((e) => e.target));
  const roots = executable.filter((n) => !incoming.has(n.id)).map((n) => n.id);
  const covered = new Set(reachableWithEvents(roots, graph.edges, graph.nodes));
  for (const n of executable)
    if (!covered.has(n.id)) {
      roots.push(n.id);
      reachableWithEvents([n.id], graph.edges, graph.nodes).forEach((id) => covered.add(id));
    }
  return roots;
}

/** Mutates the scheduler's private graph before its first step or persistence. */
export function expandComposites(
  run: FlowspaceRun,
  participants: string[],
  definitions: ReadonlyMap<string, CompositeDefinition>,
) {
  const graph = run.graph;
  if (!graph.nodes.some((n) => compositeId(n.flowType))) return;
  const nodeIds = new Set(graph.nodes.map((n) => n.id)),
    edgeIds = new Set(graph.edges.map((e) => e.id));
  const needed = new Set(participants);
  for (const id of needed)
    for (const e of graph.edges) if (e.kind === "reference" && e.target === id) needed.add(e.source);
  const expand = (instance: FlowNode, ancestors: string[]) => {
    const id = compositeId(instance.flowType);
    if (!id) return;
    if (ancestors.includes(id))
      throw new Error("循环组合节点 / Recursive composite: " + [...ancestors, id].join(" → "));
    const def = definitions.get(instance.flowType!);
    if (!def) throw new Error("缺少锁定的组合版本 / Missing frozen composite: " + instance.flowType);
    const inner = structuredClone(def.graph);
    const prefix = ancestors.length ? instance.id : encodeURIComponent(instance.id);
    const ids = allocateIds(prefix, inner.nodes, nodeIds),
      wires = allocateIds(prefix, inner.edges, edgeIds);
    const cfg = descriptorOf(instance.flowType)!.configSchema.parse(instance.config ?? {});
    for (const p of def.params) {
      const target = inner.nodes.find((n) => n.id === p.nodeId)!;
      if (target.kind === "flow") (target.config ??= {})[p.field] = structuredClone(cfg[p.name]);
      else Object.assign(target, { [p.field]: structuredClone(cfg[p.name]) });
    }
    if (def.params.length) compositeGraphSchema.parse(inner);
    const owners = (graph.compositeOwners ??= {});
    const owner = Object.hasOwn(owners, instance.id) ? owners[instance.id]! : { instanceId: instance.id, path: [] };
    const path = [...owner.path, instance.title];
    for (const n of inner.nodes) {
      n.id = ids.get(n.id)!;
      owners[n.id] = { instanceId: owner.instanceId, path };
      for (const key of ["parentId", "masterOf", "masterNodeId", "generatedBy", "sourceNodeId"] as const)
        if (n[key]) n[key] = ids.get(n[key]!);
      if (n.fanout) n.fanout = { fanId: ids.get(n.fanout.fanId)!, mergeId: ids.get(n.fanout.mergeId)! };
      for (const p of n.ports ?? []) p.nodes = p.nodes.map((id) => ids.get(id)!);
      remapNodeAgentPolicy(n, ids);
      if (instance.agentAuthored) n.agentAuthored = true;
      if (instance.taint) n.taint = instance.taint;
      if (instance.runMode === "off" || instance.runMode === "bypass") n.runMode = instance.runMode;
      n.cwd ??= instance.cwd;
      n.worktreePath ??= instance.worktreePath;
    }
    for (const e of inner.edges) {
      e.id = wires.get(e.id)!;
      e.source = ids.get(e.source)!;
      e.target = ids.get(e.target)!;
      if (e.masterEdgeId) e.masterEdgeId = wires.get(e.masterEdgeId);
      if (e.generatedBy) e.generatedBy = ids.get(e.generatedBy);
      remapAgentReleasePolicy(e, ids);
    }
    const roots = entryNodes(inner),
      members = [...ids.values()];
    for (const e of graph.edges)
      for (const direction of ["in", "out"] as const) {
        const end = direction === "in" ? "target" : "source",
          socket = direction === "in" ? "targetPort" : "sourcePort";
        if (e[end] !== instance.id) continue;
        const p = def.ports.find(
          (p) => p.direction === direction && p.role === e.kind && p.name === (e[socket] ?? direction),
        );
        if (!p) throw new Error("未映射的组合端口 / Unmapped composite port: " + (e[socket] ?? direction));
        e[end] = ids.get(p.nodeId)!;
        e[socket] = p.portId;
        if (direction === "in" && e.kind === "continuation" && instance.runMode === "confirm") e.trigger = "confirm";
      }
    for (const n of inner.nodes)
      if (roots.includes(n.id)) {
        if (instance.breakpoint) n.breakpoint = true;
        if (instance.budget) n.budget = { ...instance.budget, ...n.budget };
      }
    const limits: Record<string, number> = {};
    for (const [key, limit] of Object.entries(graph.loopLimits ?? {}))
      limits[replace(key.split(","), instance.id, members).sort().join(",")] = limit;
    for (const [key, limit] of Object.entries(inner.loopLimits ?? {}))
      limits[
        key
          .split(",")
          .map((id) => ids.get(id)!)
          .sort()
          .join(",")
      ] = limit;
    graph.nodes.splice(graph.nodes.indexOf(instance), 1, ...inner.nodes);
    graph.edges.push(...inner.edges);
    graph.loopLimits = reconcileLoopLimits(graph.nodes, graph.edges, limits);
    run.roots = replace(run.roots, instance.id, roots);
    run.participants = replace(run.participants, instance.id, members);
    if (run.scope) run.scope = replace(run.scope, instance.id, members);
    if (run.hardBoundaryScope) run.hardBoundaryScope = replace(run.hardBoundaryScope, instance.id, members);
    for (const n of inner.nodes) if (compositeId(n.flowType)) expand(n, [...ancestors, id]);
  };
  for (const node of [...graph.nodes]) if (needed.has(node.id)) expand(node, []);
}
