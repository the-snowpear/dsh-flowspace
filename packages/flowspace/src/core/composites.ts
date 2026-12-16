import { terminalExec } from "./nodes/operations.ts";
import { z } from "zod";
import type { FlowNode, FlowEdge, JsonObject, JsonValue, MessageLink } from "../types.ts";
import type { ManifestNodeDecl, PortSpec } from "../sdk/index.ts";
import { allNodePorts, connectionPort, canConnect } from "./connect.ts";
import { descriptorOf, isExecutable, listDescriptors, portsOf } from "./nodes/registry.ts";
import { hasStatusPort, isTriggerNode, nodeCapabilities } from "./nodes/policy.ts";
import { stripEdgeForPortableTemplate, stripForPortableTemplate } from "./nodeFields.ts";
import { reconcileLoopLimits } from "./graph.ts";

export interface CompositeGraph {
  nodes: FlowNode[];
  edges: FlowEdge[];
  loopLimits?: Record<string, number>;
}
/** Selection input may contain channels that the stored composite cannot represent. */
export type CompositeSelectionGraph = CompositeGraph & { messageLinks?: MessageLink[] };
import type { CompositePort, CompositeParam, SaveCompositeRequest } from "../types.ts";
export type { CompositePort, CompositeParam, SaveCompositeRequest };
export interface CompositeDefinition {
  id: string;
  version: number;
  title: string;
  description: string;
  graph: CompositeGraph;
  ports: CompositePort[];
  params: CompositeParam[];
}
export const compositeType = (id: string, version: number) => `flowspace/composite.${version}.${id}` as const;
export const compositeId = (type?: string) => /^flowspace\/composite\.\d+\.(.+)$/.exec(type ?? "")?.[1];
export function latestComposite(id: string) {
  return listDescriptors()
    .filter((d) => compositeId(d.flowType) === id)
    .sort((a, b) => b.version - a.version)[0];
}

export function selectedCompositeNodes(graph: CompositeSelectionGraph, ids: string[]): FlowNode[] {
  const selected = new Set(ids),
    nodes = new Map(graph.nodes.map((n) => [n.id, n]));
  for (const id of selected) {
    const node = nodes.get(id);
    if (!node) throw new Error("选区节点已移除 / Selection no longer exists");
    if (node.kind === "group") for (const child of graph.nodes) if (child.parentId === id) selected.add(child.id);
  }
  const result = graph.nodes.filter((n) => selected.has(n.id));
  if (!result.length) throw new Error("请选择节点 / Select nodes first");
  if (graph.messageLinks?.some(link => selected.has(link.a.nodeId) || selected.has(link.b.nodeId)))
    throw new Error("组合节点暂不支持消息线，请先移除选区相关的消息线 / Composite nodes do not support message links yet; remove links touching the selection first");
  const reasons: string[] = [];
  for (const n of result) {
    const pair = n.fanout ?? nodes.get(n.parentId ?? "")?.fanout;
    let reason: string | undefined;
    if (n.kind === "role" || n.teamRef || n.teamConfig || n.staffOf) reason = "团队节点 / Team node";
    else if (n.kind === "agent") reason = "Agent 节点 / Agent node";
    else if (isTriggerNode(n)) reason = "触发器 / Trigger";
    else if (n.kind === "flow" && !descriptorOf(n.flowType)) reason = "缺少节点定义 / Missing node definition";
    else if (
      !["flow", "group", "note", "board", "file", "display", "detail"].includes(n.kind) ||
      n.sessionId ||
      n.changesSessionId ||
      n.terminalSessionId ||
      (n.flowType === terminalExec.flowType && n.config?.terminalId)
    )
      reason = "依赖外部会话 / Session-bound card";
    else if (
      (["flowspace/fanout", "flowspace/merge-sort"].includes(n.flowType ?? "") && !pair) ||
      (pair && !(selected.has(pair.fanId) && selected.has(pair.mergeId) && (n.fanout || selected.has(n.parentId!)))) ||
      [n.generatedBy, n.masterOf, n.masterNodeId, n.sourceNodeId].some((id) => id && !selected.has(id))
    )
      reason = "依赖选区外的节点 / Incomplete node relationship";
    if (reason) reasons.push(`${n.title || n.id} · ${reason}`);
  }
  if (reasons.length) throw new Error(reasons.join("\n"));
  return result;
}

export function compositeCandidates(graph: CompositeSelectionGraph, ids: string[], includeConnected = false) {
  const nodes = selectedCompositeNodes(graph, ids),
    selected = new Set(nodes.map((n) => n.id));
  const ports: CompositePort[] = [],
    params: CompositeParam[] = [];
  for (const n of nodes) {
    const specs = [...allNodePorts(n)];
    if (hasStatusPort(n) && !specs.some((p) => p.role === "event" && p.direction === "out"))
      specs.push({ id: "out", role: "event", direction: "out", dataType: "signal" });
    if (nodeCapabilities(n).acceptsEvents)
      for (const p of specs.filter((p) => p.role === "continuation" && p.direction === "in"))
        specs.push({ ...p, role: "event", dataType: "signal" });
    for (const p of specs) {
      const wires = graph.edges.filter(
        (e) =>
          e.kind === p.role &&
          (p.direction === "in"
            ? e.target === n.id && (e.targetPort ?? connectionPort(n, e.kind, "in")?.id) === p.id
            : e.source === n.id && (e.sourcePort ?? "out") === p.id),
      );
      if (!includeConnected && wires.length && wires.every((e) => selected.has(e.source) && selected.has(e.target)))
        continue;
      ports.push({ nodeId: n.id, portId: p.id, role: p.role, direction: p.direction, name: p.id });
    }
    const portable = stripForPortableTemplate(structuredClone(n));
    const fields =
      n.kind === "flow"
        ? Object.keys(portable.config ?? {}).filter(
            (key) => key !== "approved" && descriptorOf(n.flowType)?.manifest?.ui?.[key]?.widget !== "connection",
          )
        : n.kind === "board"
          ? ["columns"]
          : n.kind === "file"
            ? ["items"]
            : ["note", "display", "detail"].includes(n.kind)
              ? ["text"]
              : [];
    for (const field of fields) params.push({ nodeId: n.id, field, name: field });
  }
  return { ports, params };
}

export function captureComposite(
  graph: CompositeSelectionGraph,
  request: SaveCompositeRequest,
  fromDisk = false,
): CompositeDefinition {
  const nodes = selectedCompositeNodes(graph, request.nodeIds);
  const ids = new Set(nodes.map((n) => n.id));
  const candidates = compositeCandidates(graph, request.nodeIds, fromDisk);
  const names = new Set<string>();
  const accept = (key: string, name: string, found: boolean) => {
    if (
      !found ||
      !/^[\p{L}\p{N}_][\p{L}\p{N}_.:-]*$/u.test(name) ||
      ["__proto__", "constructor", "prototype"].includes(name) ||
      names.has(key)
    )
      throw new Error("映射无效或名称重复 / Invalid or duplicate mapping: " + name);
    names.add(key);
  };
  for (const p of request.ports)
    accept(
      `${p.role}:${p.direction}:${p.name}`,
      p.name,
      candidates.ports.some(
        (c) => c.nodeId === p.nodeId && c.portId === p.portId && c.role === p.role && c.direction === p.direction,
      ),
    );
  for (const p of request.params)
    accept(
      `param:${p.name}`,
      p.name,
      candidates.params.some((c) => c.nodeId === p.nodeId && c.field === p.field),
    );
  const snapshot = nodes.map((n) => {
    const copy = stripForPortableTemplate(structuredClone(n));
    delete copy.sourceSeq;
    delete copy.sourceTurn;
    delete copy.sourceAt;
    if (!ids.has(copy.parentId ?? "")) delete copy.parentId;
    if (n.agentAuthored) copy.agentAuthored = true;
    if (n.taint) copy.taint = n.taint;
    return copy;
  });
  const edges = graph.edges
    .filter((e) => ids.has(e.source) && ids.has(e.target))
    .map((e) => stripEdgeForPortableTemplate(structuredClone(e)));
  return {
    id: request.id,
    version: request.expectedVersion + 1,
    title: request.title,
    description: request.description,
    graph: { nodes: snapshot, edges, loopLimits: reconcileLoopLimits(snapshot, edges, graph.loopLimits) },
    ports: structuredClone(request.ports),
    params: structuredClone(request.params),
  };
}

export function compositeDeclaration(d: CompositeDefinition, latest: boolean): ManifestNodeDecl {
  const nodes = new Map(d.graph.nodes.map((n) => [n.id, n]));
  const properties: JsonObject = {};
  for (const p of d.params) {
    const n = nodes.get(p.nodeId)!;
    const desc = descriptorOf(n.flowType);
    const schema = desc?.manifest?.configSchema ?? (desc ? z.toJSONSchema(desc.configSchema) : {});
    const field = (schema.properties as Record<string, JsonObject> | undefined)?.[p.field];
    const value = n.kind === "flow" ? n.config?.[p.field] : (n[p.field as keyof FlowNode] as JsonValue);
    if (value === undefined) throw new Error("Missing promoted parameter: " + p.field);
    properties[p.name] = { ...(field ?? { type: Array.isArray(value) ? "array" : typeof value }), default: value };
  }
  const ports = d.ports.map((p) => {
    const spec = connectionPort(nodes.get(p.nodeId)!, p.role, p.direction, p.portId);
    if (!spec) throw new Error("内部端口已失效 / Missing internal port: " + p.portId);
    return { ...spec, kind: "fixed" as const, id: p.name, label: p.name, role: p.role };
  });
  const executable = d.graph.nodes.some(isExecutable);
  return {
    flowType: compositeType(d.id, d.version),
    version: d.version,
    family: "logic",
    icon: "group",
    title: d.title,
    description: d.description,
    faces: executable ? ["run"] : [],
    capabilities: {
      resourceOnly: !executable,
      acceptsEvents: ports.some((p) => p.role === "event" && p.direction === "in"),
    },
    ports,
    configSchema: { type: "object", properties, required: Object.keys(properties), additionalProperties: false },
    ui: Object.fromEntries(d.params.map((p) => [p.name, { label: p.name }])),
    quickCreate: { canvas: latest, afterContinuationOut: latest, afterReferenceOut: latest },
  };
}

export function upgradeComposite(graph: CompositeGraph, nodeId: string) {
  const node = graph.nodes.find((n) => n.id === nodeId)!;
  const latest = latestComposite(compositeId(node.flowType)!);
  if (!latest || latest.version <= (node.configVersion ?? 1)) return [];
  const removed: string[] = [],
    next = structuredClone(latest.defaultConfig);
  const previousPorts = portsOf(node);
  const properties = latest.manifest!.configSchema.properties as Record<string, JsonObject>;
  for (const [name, value] of Object.entries(node.config ?? {})) {
    if (Object.hasOwn(properties, name) && z.fromJSONSchema(properties[name]!).safeParse(value).success)
      next[name] = value;
    else removed.push(name);
  }
  Object.assign(node, {
    flowType: latest.flowType,
    configVersion: latest.version,
    config: next,
    title: latest.titleKey,
  });
  delete node.resolvedPorts;
  const newPorts = portsOf(node);
  for (const old of previousPorts)
    if (
      !newPorts.some(
        (p) => p.id === old.id && p.role === old.role && p.direction === old.direction && p.dataType === old.dataType,
      )
    ) {
      removed.push(`${old.role} ${old.direction} · ${old.id}`);
    }
  graph.edges = graph.edges.filter((edge) => {
    if (edge.source !== node.id && edge.target !== node.id) return true;
    const source = graph.nodes.find((n) => n.id === edge.source)!,
      target = graph.nodes.find((n) => n.id === edge.target)!;
    if (canConnect({ ...edge, source, target, edges: graph.edges, edgeId: edge.id }).ok) return true;
    removed.push(`${source.title}.${edge.sourcePort ?? "out"} → ${target.title}.${edge.targetPort ?? "in"}`);
    return false;
  });
  return removed;
}
