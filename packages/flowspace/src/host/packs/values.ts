import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import type { NodeRunResult, NodeTriggerEvent, PortSpec, ValueDataType } from "../../sdk/index.ts";
import type { ContextSnapshot, FlowContent, FlowNode, JsonObject, JsonValue, RunStep } from "../../types.ts";
import type { ExecResult } from "../../core/nodes/types.ts";
import { portsOf } from "../../core/nodes/registry.ts";
import { connectionPort } from "../../core/connect.ts";
import { customTypeOf } from "../../core/nodes/catalog.ts";
import { contentList, DEFAULT_LIST_LIMIT, textOfContent } from "../../core/content.ts";
import { snapshotWithContent } from "../../core/nodes/input.ts";

const runResultSchema = z.object({
  route: z.string().min(1).optional(), routes: z.array(z.string().min(1)).optional(),
  outputs: z.record(z.string(), z.union([z.json(), z.undefined()])), summary: z.string().optional(),
});

const readResultSchema = z.object({ type: z.string(), value: z.json(), version: z.string().optional(),
  name: z.string().optional(), description: z.string().optional(), taint: z.literal("untrusted").optional() });

export function parsePackReadResult(node: FlowNode, portId: string | undefined, raw: JsonValue) {
  const read = readResultSchema.parse(raw);
  const port = portId && connectionPort(node, "reference", "out", portId);
  if (port && port.dataType !== "any" && port.dataType !== read.type)
    throw new Error(`${node.flowType}.${port.id}: read returned ${read.type}, expected ${port.dataType}`);
  return read;
}

export interface PackValueBoundary {
  hydrate(source: ContextSnapshot): Promise<ContextSnapshot>;
  freeze(source: ContextSnapshot, limit?: number): Promise<ContextSnapshot>;
  resolveFile?(path: string, node: FlowNode): Promise<string>;
  validateHandle?(value: JsonValue, node: FlowNode): void;
}

function validate(value: unknown, type: ValueDataType, portId: string, boundary: PackValueBoundary, node: FlowNode): JsonValue {
  const error = () => new Error("端口 " + portId + " 的值与类型 " + type + " 不一致");
  if (type === "signal") {
    if (value !== true && value !== null && value !== undefined) throw error();
    return true;
  }
  const json = z.json().parse(value) as JsonValue;
  if (type === "text") { if (typeof json !== "string") throw error(); }
  else if (type === "list") { if (!Array.isArray(json)) throw error(); }
  else if (type === "record") { if (!json || typeof json !== "object" || Array.isArray(json)) throw error(); }
  else if (type === "file") {
    if (typeof json !== "string" && (!Array.isArray(json) || !json.every(path => typeof path === "string"))) throw error();
  } else {
    const declaration = customTypeOf(type);
    if (!declaration) throw new Error("未注册的数据类型：" + type);
    if (declaration.schema) z.fromJSONSchema(declaration.schema).parse(json);
    if (declaration.representation === "handle") {
      if(!json||typeof json!=="object"||Array.isArray(json)||json.customType!==type)throw error();
      if (!boundary.validateHandle) throw new Error("句柄只能在同一受管进程包内使用");
      boundary.validateHandle(json, node);
    }
  }
  return json;
}

function inferredType(value: unknown): ValueDataType {
  if (typeof value === "string") return "text";
  if (Array.isArray(value)) return "list";
  if (value && typeof value === "object") return "record";
  if (value === true || value === null || value === undefined) return "signal";
  throw new Error("未收敛端口无法推导数字或布尔值的类型");
}

async function filePaths(value: JsonValue, node: FlowNode, boundary: PackValueBoundary): Promise<string[]> {
  const paths = (typeof value === "string" ? [value] : value) as string[];
  const resolved = await Promise.all(paths.map(path => boundary.resolveFile
    ? boundary.resolveFile(path, node)
    : isAbsolute(path) ? path : resolve(node.worktreePath ?? node.cwd ?? process.cwd(), path)));
  return [...new Set(resolved)];
}

/** Inputs are hydrated once at the executing Host boundary, then grouped by actual arrivals. */
export async function unpackNodeInputs(node: FlowNode, step: Pick<RunStep, "sources" | "sourcePorts">, boundary: PackValueBoundary): Promise<JsonObject> {
  const inputs = portsOf(node).filter(port => port.direction === "in");
  const fallback = inputs.find(port => port.role === "continuation") ?? inputs[0];
  const grouped = new Map<string, Array<{ value: JsonValue; type: ValueDataType }>>();
  for (let index = 0; index < step.sources.length; index++) {
    const id = step.sourcePorts?.[index] ?? fallback?.id;
    const port = inputs.find(port => port.id === id);
    if (!port) throw new Error("节点输入端口不存在：" + id);
    const source = await boundary.hydrate(step.sources[index]);
    const type = port.dataType === "any" ? source.content?.dataType ?? "text" : port.dataType;
    let value: unknown;
    if (type === "signal") value = true;
    else if (type === "text") value = source.content ? textOfContent(source.content) : source.text;
    else if (type === "list") value = source.content?.items?.map(item => item.value ?? null) ?? source.content?.value;
    else if (type === "file") value = source.content?.items?.map(item => item.value) ?? source.content?.value ??
      (source.kind === "file" ? source.text.split(/\r?\n/).filter(Boolean) : undefined);
    else value = source.content?.value;
    let parsed = validate(value, type, port.id, boundary, node);
    if (type === "file") parsed = await filePaths(parsed, node, boundary);
    const arrivals = grouped.get(port.id) ?? [];
    arrivals.push({ value: parsed, type });
    grouped.set(port.id, arrivals);
  }
  const result: JsonObject = {};
  for (const [id, arrivals] of grouped) {
    const type = arrivals[0].type;
    if (arrivals.some(arrival => arrival.type !== type)) throw new Error("端口 " + id + " 同时收到不同类型的数据");
    if (type === "signal") result[id] = true;
    else if (type === "text") result[id] = arrivals.map(arrival => arrival.value).join("\n");
    else if (type === "list") result[id] = arrivals.flatMap(arrival => arrival.value as JsonValue[]);
    else if (type === "file") result[id] = [...new Set(arrivals.flatMap(arrival => arrival.value as string[]))];
    else {
      if (arrivals.length !== 1) throw new Error("端口 " + id + " 同时收到多份数据，请使用 grow 端口");
      result[id] = arrivals[0].value;
    }
  }
  return result;
}

export async function packNodeOutputs(
  node: FlowNode, result: NodeRunResult, boundary: PackValueBoundary, limit = DEFAULT_LIST_LIMIT,
): Promise<Exclude<ExecResult, { awaiting: unknown }>> {
  result = runResultSchema.parse(result) as NodeRunResult;
  const ports = portsOf(node).filter(port => port.direction === "out" && port.role === "continuation");
  const portOutputs: Record<string, ContextSnapshot> = {};
  for (const [id, raw] of Object.entries(result.outputs ?? {})) {
    if (raw === undefined) continue;
    const port = ports.find(port => port.id === id);
    if (!port) throw new Error("节点返回了未声明的出口：" + id);
    const type = port.dataType === "any" ? inferredType(raw) : port.dataType;
    let value = validate(raw, type, id, boundary, node);
    if (type === "file") value = await filePaths(value, node, boundary);
    const content: FlowContent = type === "list" ? contentList(value as JsonValue[], limit) : { dataType: type, value };
    portOutputs[id] = await boundary.freeze(snapshotWithContent(node, content), limit);
  }
  const routes = result.routes ?? (result.route ? [result.route] : Object.keys(portOutputs));
  if (!routes.length && !result.routes && !result.route && ports.some(port => port.id === "out")) routes.push("out");
  for (const route of routes) {
    const port = ports.find(port => port.id === route);
    if (!port) throw new Error("节点返回了未声明的出口：" + route);
    if (!portOutputs[route]) {
      if (port.dataType === "signal") portOutputs[route] = await boundary.freeze(snapshotWithContent(node, { dataType: "signal", value: true }), limit);
      else if (port.dataType === "text") portOutputs[route] = await boundary.freeze(snapshotWithContent(node, { dataType: "text", value: result.summary ?? "" }), limit);
      else throw new Error("节点未返回已激活出口的数据：" + route);
    }
  }
  const source = portOutputs[routes[0]] ?? await boundary.freeze(snapshotWithContent(node, { dataType: "text", value: result.summary ?? "" }), limit);
  return { routes: [...new Set(routes)], portOutputs, source, output: result.summary ?? source.text };
}

export async function packTriggerOutputs(node: FlowNode, event: NodeTriggerEvent, boundary: PackValueBoundary, limit = DEFAULT_LIST_LIMIT) {
  const result = await packNodeOutputs(node, { outputs: event.outputs, summary: event.summary }, boundary, limit);
  return { source: result.source, portOutputs: result.portOutputs };
}
