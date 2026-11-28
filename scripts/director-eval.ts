import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { boot, findAvailablePort, root } from "./environment.mjs";
import {
  checkDocument,
  workflowTemplateSchema,
} from "../packages/flowspace/src/host/storage.ts";
import { validateTriggers } from "../packages/flowspace/src/host/nodes/interactions.ts";
import {
  emptyDocument,
  newEdge,
  newFlowNode,
  newNode,
} from "../packages/flowspace/src/core/document.ts";
import {
  instantiateTemplate,
} from "../packages/flowspace/src/core/templates.ts";
import {
  descriptorOf,
  listDescriptors,
  portsOf,
} from "../packages/flowspace/src/core/nodes/registry.ts";
import { tFor } from "../packages/flowspace/src/core/i18n.ts";
import {
  canConnect,
  canStreamTo,
  connectionPort,
  structuredInput,
} from "../packages/flowspace/src/core/connect.ts";
import { cycleKeyOf, cyclesOf, setCycleMaxRounds } from "../packages/flowspace/src/core/graph.ts";
import { arrangeCanvas } from "../packages/flowspace/src/client/canvasLayout.ts";
import type {
  ContinuationEdge,
  FlowEdge,
  FlowNode,
  FlowspaceDocument,
  JsonObject,
  WorkflowTemplate,
} from "../packages/flowspace/src/types.ts";
import { streamLlmText } from "../packages/flowspace/src/host/llm.ts";

declare module "@deepseek-ai/dsh-llm/types" {
  interface LlmRequestPurposeMap {
    "flowspace-director-eval": true;
  }
}

type Category = "linear" | "branch" | "fanout_board" | "loop_trigger" | "augment";

interface EvalCase {
  id: string;
  category: Category;
  title: string;
  requirement: string;
  output: "template" | "ops";
  target?: string;
  baseDoc?: FlowspaceDocument;
}

interface CallResult {
  raw: string;
  inputTokens: number;
  outputTokens: number;
  finished: boolean;
  elapsedMs: number;
}

interface ValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  parsed: unknown | null;
  summary: unknown | null;
}

interface EvaluatedCase {
  id: string;
  category: Category;
  title: string;
  requirement: string;
  a: {
    first: CallResult;
    validation: ValidationResult;
  };
  b: {
    selector: CallResult & { selectedFlowTypes: string[]; parseError?: string };
    first: CallResult;
    firstValidation: ValidationResult;
    repair: (CallResult & { validation: ValidationResult }) | null;
    afterRepairRaw: string;
    afterRepair: ValidationResult;
  };
}

interface ModelSelection {
  provider: string;
  model: string;
}

interface Args {
  run: boolean;
  provider?: string;
  model?: string;
}

const CASE_FILE = resolve(root, "scripts/director-eval-cases.json");
const RESULTS_FILE = resolve(root, "artifacts/director-eval-results.json");
const REPORT_FILE = resolve(root, "artifacts/director-eval-report.md");

function parseArgs(argv: string[]): Args {
  let run = false;
  let provider: string | undefined;
  let model: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--run") {
      run = true;
    } else if (arg === "--dry-run") {
      run = false;
    } else if (arg === "--provider" || arg === "--model") {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} requires a value`);
      if (arg === "--provider") provider = value;
      else model = value;
    } else if (arg.startsWith("--provider=")) {
      provider = arg.slice("--provider=".length);
    } else if (arg.startsWith("--model=")) {
      model = arg.slice("--model=".length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { run, provider, model };
}

async function loadCases(): Promise<EvalCase[]> {
  const parsed: unknown = JSON.parse(await readFile(CASE_FILE, "utf8"));
  assert(Array.isArray(parsed), "director-eval-cases.json must be an array");
  return parsed as EvalCase[];
}

function jsonSchemaOf(value: unknown): Record<string, unknown> {
  const candidate = value as { toJSONSchema?: () => Record<string, unknown> };
  if (typeof candidate.toJSONSchema === "function") return candidate.toJSONSchema();
  return {};
}

function fullNodeCatalog() {
  return listDescriptors().map((descriptor) => ({
    flowType: descriptor.flowType,
    family: descriptor.family,
    icon: descriptor.icon,
    titleKey: descriptor.titleKey,
    descKey: descriptor.descKey,
    version: descriptor.version,
    defaultConfig: descriptor.defaultConfig,
    configSchema: jsonSchemaOf(descriptor.configSchema),
    ports: descriptor.ports(descriptor.defaultConfig),
    capabilities: descriptor.capabilities,
    quickCreate: descriptor.quickCreate,
    experimental: descriptor.experimental,
  }));
}

function compactNodeCatalog() {
  const builtinKinds = [
    {
      kind: "agent",
      ports: [
        "in:in:continuation:text",
        "in:in:reference:text",
        "out:out:continuation:text",
        "out:out:event:signal",
      ],
      rules: [
        "continuation/reference 输入使用 id=in，continuation 输出使用 id=out",
        "Agent 写入 board/note/file 使用 kind=continuation",
        "Agent 发事件时必须使用 event 策略，并给出 cooldownMs/maxTimes",
      ],
    },
    {
      kind: "note",
      ports: ["in:in:continuation:text", "out:out:reference:text"],
      rules: ["作为上下文容器时用 kind=reference 连接到 Agent 或 flow 节点"],
    },
    {
      kind: "file",
      ports: ["in:in:continuation:text", "out:out:reference:file"],
      rules: ["file 连向 Agent/flow 使用 kind=reference，目标端口按 dataType 选择"],
    },
    {
      kind: "board",
      ports: ["in:in:continuation:text", "out:out:reference:list"],
      rules: ["board 连向 Agent/flow 使用 kind=reference，单卡引用可用 sourceItemKey"],
    },
    {
      kind: "display",
      ports: [],
      rules: ["没有输入/输出端口，不得建立边，只用 sourceNodeId 绑定上游节点"],
    },
    {
      kind: "group",
      ports: [],
      rules: [
        "普通 group 不建立边",
        "扇出 group 必须带 fanout:{fanId,mergeId}，内部 fanout 与 merge-sort 属于该 group",
        "扇出组内至少保留一个 masterOf: fanId 的泳道母版",
      ],
    },
  ];
  const flowNodes = listDescriptors().map((descriptor) => {
    const pitfalls: string[] = [];
    if (["flowspace/condition", "flowspace/ai-judge", "flowspace/human-choice"].includes(descriptor.flowType)) {
      pitfalls.push("branches/options 的 id 不得与 in/out/else/error/timeout/skip 等固定端口重名");
    }
    if (descriptor.flowType === "flowspace/trigger") {
      pitfalls.push("没有入端口，event 边不能指向 trigger；循环使用有界 continuation 回边");
    }
    if (descriptor.flowType === "flowspace/fanout") {
      pitfalls.push("必须与 merge-sort 成套放在带 fanout:{fanId,mergeId} 的 group 内");
    }
    if (descriptor.flowType === "flowspace/merge-sort") {
      pitfalls.push("连向 list 输入时 config.output 必须为 list；sortMode 非 off 时输出端口使用 pass，不使用 out");
      pitfalls.push("优先使用 split -> map -> dedupe/sort -> join 完成纯列表变换");
    }
    return {
      flowType: descriptor.flowType,
      family: descriptor.family,
      purpose: `${tFor("zh", descriptor.titleKey)}：${tFor("zh", descriptor.descKey)}`,
      ports: descriptor.ports(descriptor.defaultConfig).map((port) =>
        `${port.direction}:${port.id}:${port.role}:${port.dataType}`,
      ),
      coreFields: Object.keys(descriptor.defaultConfig),
      keyPitfalls: pitfalls,
      capabilities: descriptor.capabilities,
    };
  });
  return { builtinKinds, flowNodes };
}

function descriptorSpecs(flowTypes: string[]) {
  const wanted = new Set(flowTypes);
  return fullNodeCatalog().filter((descriptor) => wanted.has(descriptor.flowType));
}

function extractJson(raw: string): unknown {
  const trimmed = raw.trim();
  const candidates = [
    trimmed,
    trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""),
  ];
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // Try the bounded JSON object below.
    }
  }
  const starts = [trimmed.indexOf("{"), trimmed.indexOf("[")].filter((n) => n >= 0);
  const start = starts.length ? Math.min(...starts) : -1;
  const end = Math.max(trimmed.lastIndexOf("}"), trimmed.lastIndexOf("]"));
  if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
  throw new Error("模型输出中没有可解析的 JSON");
}

function issueText(error: unknown): string {
  if (error && typeof error === "object" && "issues" in error && Array.isArray(error.issues)) {
    return error.issues
      .map((issue: { path?: (string | number)[]; message?: string }) =>
        `${issue.path?.join(".") || "$"}: ${issue.message || "invalid"}`,
      )
      .join("; ");
  }
  return error instanceof Error ? error.message : String(error);
}

function nodeSummary(doc: FlowspaceDocument) {
  return {
    nodes: doc.nodes.map((node) => ({
      id: node.id,
      title: node.title,
      kind: node.kind,
      flowType: node.flowType,
      instruction: node.instruction,
      runMode: node.runMode,
      parentId: node.parentId,
    })),
    edges: doc.edges.map((edge) => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      kind: edge.kind,
      sourcePort: edge.sourcePort,
      targetPort: edge.targetPort,
      ...(edge.kind === "continuation" ? { mode: edge.mode, trigger: edge.trigger } : {}),
      ...(edge.kind === "event" ? { event: edge.event } : {}),
    })),
    loopLimits: doc.loopLimits,
  };
}

function freshValidation(): ValidationResult {
  return { ok: false, errors: [], warnings: [], parsed: null, summary: null };
}

function uniqueErrors(errors: string[]): string[] {
  return [...new Set(errors.filter((error) => error.trim()))];
}

function nodeLabel(node: FlowNode | undefined, fallback = "?"): string {
  return node ? `${node.id}(${node.title})` : fallback;
}

function portSpecs(node: FlowNode, role: FlowEdge["kind"], direction: "in" | "out") {
  if (node.kind === "flow") {
    try {
      return portsOf(node).filter((port) => port.role === role && port.direction === direction);
    } catch {
      return [];
    }
  }
  const candidates = ["in", "out", "pass", "else", "timeout", "skip", "error"];
  return candidates.flatMap((id) => {
    const port = connectionPort(node, role, direction, id);
    return port ? [port] : [];
  });
}

function formatPortSpecs(node: FlowNode | undefined, role: FlowEdge["kind"], direction: "in" | "out"): string {
  if (!node) return "none";
  const ports = portSpecs(node, role, direction);
  return ports.length
    ? ports.map((port) => `${port.id}[${port.dataType}]`).join(", ")
    : "none";
}

function edgeLabel(edge: FlowEdge, source: FlowNode | undefined, target: FlowNode | undefined): string {
  return `${edge.id}: ${nodeLabel(source, edge.source)}[${edge.sourcePort ?? "out"}] --${edge.kind}--> ${nodeLabel(target, edge.target)}[${edge.targetPort ?? "in"}]`;
}


/**
 * Collect every known graph/configuration issue before the throwing validators
 * run. The final Host validators still decide whether the document is valid.
 */
export function collectOfflineDiagnostics(doc: FlowspaceDocument): string[] {
  const diagnostics: string[] = [];
  const nodes = new Map<string, FlowNode>();
  const duplicateIds = new Set<string>();
  for (const node of doc.nodes) {
    if (nodes.has(node.id)) duplicateIds.add(node.id);
    nodes.set(node.id, node);
  }
  for (const id of duplicateIds) diagnostics.push(`node ${id}: 节点身份重复`);

  for (const node of doc.nodes) {
    const label = nodeLabel(node);
    if (node.kind === "flow") {
      const descriptor = descriptorOf(node.flowType);
      if (!descriptor) {
        diagnostics.push(`${label}: 未安装或未知 flowType ${node.flowType ?? "<missing>"}`);
        continue;
      }
      const config = node.config ?? descriptor.defaultConfig;
      const parsed = descriptor.configSchema.safeParse(config);
      if (!parsed.success) {
        diagnostics.push(`${label} config: ${issueText(parsed.error)}`);
      }
      try {
        const ports = portsOf({ ...node, config: parsed.success ? parsed.data : descriptor.defaultConfig });
        if (!ports.length && node.flowType !== "flowspace/trigger") {
          diagnostics.push(`${label}: 没有可用端口`);
        }
      } catch (error) {
        diagnostics.push(`${label} ports: ${issueText(error)}`);
      }

      const branchValues = node.flowType === "flowspace/human-choice"
        ? (parsed.success && Array.isArray((parsed.data as Record<string, unknown>).options)
          ? (parsed.data as Record<string, unknown>).options : [])
        : (parsed.success && Array.isArray((parsed.data as Record<string, unknown>).branches)
          ? (parsed.data as Record<string, unknown>).branches : []);
      const fixed = new Set(["in", "out", "else", "error", "timeout", "skip"]);
      for (const branch of branchValues) {
        const id = branch && typeof branch === "object" ? (branch as Record<string, unknown>).id : undefined;
        if (typeof id === "string" && fixed.has(id)) {
          diagnostics.push(`${label} branch ${id}: 分支 ID 与固定端口重名`);
        }
      }
    }
    if (node.kind === "display" && node.sourceNodeId && !nodes.has(node.sourceNodeId)) {
      diagnostics.push(`${label}: sourceNodeId=${node.sourceNodeId} 不存在`);
    }
    if (node.kind === "display" && node.sourceNodeId === node.id) {
      diagnostics.push(`${label}: display.sourceNodeId 不能指向自身`);
    }
  }

  const checkedFanoutGroups = new Set<string>();
  for (const node of doc.nodes) {
    if (!node.fanout) continue;
    const fan = nodes.get(node.fanout.fanId);
    const merge = nodes.get(node.fanout.mergeId);
    const label = nodeLabel(node);
    if (node.kind !== "group") {
      diagnostics.push(`${label}: fanout 只能挂在 group 节点上`);
      continue;
    }
    if (fan?.flowType !== "flowspace/fanout" || merge?.flowType !== "flowspace/merge-sort") {
      diagnostics.push(`${label}: fanout 必须引用 flowspace/fanout 与 flowspace/merge-sort`);
    }
    if (fan && fan.parentId !== node.id) diagnostics.push(`${label}: fanout ${node.fanout.fanId} 必须位于该 group 内`);
    if (merge && merge.parentId !== node.id) diagnostics.push(`${label}: merge-sort ${node.fanout.mergeId} 必须位于该 group 内`);
    if (!doc.nodes.some((candidate) => candidate.masterOf === node.fanout!.fanId)) {
      diagnostics.push(`${label}: 缺少 masterOf=${node.fanout.fanId} 的泳道母版`);
    }
    checkedFanoutGroups.add(node.id);
  }
  for (const node of doc.nodes) {
    if (node.flowType === "flowspace/fanout" && node.parentId) {
      const parent = nodes.get(node.parentId);
      if (parent?.kind === "group" && !checkedFanoutGroups.has(parent.id)) {
        diagnostics.push(`${nodeLabel(node)}: 所在 group 未声明 fanout:{fanId,mergeId}`);
      }
    }
  }

  for (const edge of doc.edges) {
    const source = nodes.get(edge.source);
    const target = nodes.get(edge.target);
    const label = edgeLabel(edge, source, target);
    if (!source || !target) {
      diagnostics.push(`${label}: source/target 节点不存在`);
      continue;
    }
    if (source.kind === "display" || target.kind === "display") {
      diagnostics.push(`${label}: display 没有输入/输出端口，只能通过 sourceNodeId 绑定上游`);
    }
    const sourcePort = connectionPort(source, edge.kind, "out", edge.sourcePort);
    const targetPort = connectionPort(target, edge.kind, "in", edge.targetPort);
    const result = canConnect({ ...edge, source, target, edges: doc.edges, edgeId: edge.id });
    if (!result.ok) {
      diagnostics.push(`${label}: ${result.reason}；source 可用端口 ${formatPortSpecs(source, edge.kind, "out")}；target 可用端口 ${formatPortSpecs(target, edge.kind, "in")}；期望 dataType ${targetPort?.dataType ?? "none"}，实际 ${sourcePort?.dataType ?? "none"}`);
    }

    if (edge.kind === "event") {
      const seen = new Set([edge.target]);
      const pending = [edge.target];
      while (pending.length) {
        const current = pending.pop()!;
        for (const link of doc.edges) {
          if (link.source !== current || link.kind === "reference" || seen.has(link.target)) continue;
          seen.add(link.target);
          pending.push(link.target);
        }
      }
      if ((target.kind === "agent" || seen.has(edge.source)) && !edge.event?.cooldownMs) {
        diagnostics.push(`${label}: 发往 Agent 或构成环路的事件线需要 event.cooldownMs`);
      }
      if (seen.has(edge.source) && !edge.event?.maxTimes) {
        diagnostics.push(`${label}: 事件环路需要 event.maxTimes`);
      }
    }
    if (edge.kind === "continuation" && edge.emitMode && (source.kind !== "agent" ||
        !structuredInput(target, edge.targetPort))) {
      diagnostics.push(`${label}: emitMode 需要 Agent continuation 连接到 list/record 输入`);
    }
    if (edge.kind === "continuation" && edge.emitMode === "stream" && !canStreamTo(target, edge.targetPort)) {
      diagnostics.push(`${label}: emitMode=stream 只允许扇出、合并分拣或数据节点`);
    }
    if (target.flowType === "flowspace/merge-sort" && targetPort?.dataType === "list" &&
        target.config?.output !== "list") {
      diagnostics.push(`${label}: merge-sort 连接 list 输入时 config.output 必须为 list`);
    }
    if (source.flowType === "flowspace/merge-sort" && source.config?.sortMode && source.config.sortMode !== "off" &&
        edge.sourcePort !== "pass") {
      diagnostics.push(`${label}: merge-sort sortMode 非 off 时必须从 pass 端口输出`);
    }
    if (source.flowType === "flowspace/merge-sort" && (!source.config?.sortMode || source.config.sortMode === "off") &&
        edge.sourcePort === "pass") {
      diagnostics.push(`${label}: merge-sort sortMode 为 off 时输出端口应为 out`);
    }
  }
  for (const cycle of cyclesOf(doc.nodes, doc.edges, doc.loopLimits)) {
    if (doc.loopLimits?.[cycle.key] === undefined) {
      // Report the ids the model authored (template ids survive as templateSlotId after instantiation).
      const authored = cycleKeyOf(cycle.nodeIds.map((id) => nodes.get(id)?.templateSlotId ?? id));
      diagnostics.push(`cycle [${authored}]: continuation 环需要设置循环上限（模板 loopLimits["${authored}"]，增补用 set_loop_limit）`);
    }
  }
  return uniqueErrors(diagnostics);
}

function validateTemplateOutput(raw: unknown): ValidationResult {
  const result = freshValidation();
  let parsed: unknown;
  try {
    parsed = typeof raw === "string" ? extractJson(raw) : raw;
  } catch (error) {
    result.errors.push(`json: ${issueText(error)}`);
    return result;
  }
  const checked = workflowTemplateSchema.safeParse(parsed);
  if (!checked.success) {
    result.errors.push(`workflowTemplateSchema: ${issueText(checked.error)}`);
    result.parsed = parsed;
    return result;
  }
  result.parsed = checked.data;
  const doc = emptyDocument();
  try {
    const group = instantiateTemplate(doc, checked.data, 80, 80, checked.data.title);
    const diagnostics = collectOfflineDiagnostics(doc);
    result.errors.push(...diagnostics.map((diagnostic) => `offline: ${diagnostic}`));
    try {
      checkDocument(doc);
      validateTriggers(doc);
      arrangeCanvas(doc, [group.id, ...doc.nodes.filter((node) => node.parentId === group.id).map((node) => node.id)]);
      result.ok = diagnostics.length === 0;
    } catch (error) {
      result.errors.push(`offline: ${issueText(error)}`);
    }
    result.summary = nodeSummary(doc);
  } catch (error) {
    result.errors.push(`offline: ${issueText(error)}`);
    result.summary = nodeSummary(doc);
  }
  return result;
}

function resolveRef(ref: unknown, idMap: Map<string, string>, doc: FlowspaceDocument): string {
  if (typeof ref !== "string" || !ref.trim()) throw new Error("empty reference");
  const resolved = idMap.get(ref) ?? ref;
  if (!doc.nodes.some((node) => node.id === resolved)) throw new Error(`unknown_ref:${ref}`);
  return resolved;
}

function assignNodeFields(node: FlowNode, value: Record<string, unknown>, idMap: Map<string, string>, doc: FlowspaceDocument) {
  const scalarFields = [
    "x", "y", "width", "height", "instruction", "draft", "text", "color",
    "runMode", "planMode", "rerun", "roleLabel", "canvasRole", "trustTier",
    "canvasPolicy", "roleRef", "slotId", "teamModel", "cwd", "workspaceId",
  ] as const;
  for (const field of scalarFields) {
    if (value[field] !== undefined) (node as unknown as Record<string, unknown>)[field] = value[field];
  }
  for (const field of ["parentId", "staffOf"] as const) {
    if (value[field] !== undefined) {
      (node as unknown as Record<string, unknown>)[field] = resolveRef(value[field], idMap, doc);
    }
  }
  if (value.config !== undefined) node.config = value.config as JsonObject;
  if (value.columns !== undefined) node.columns = value.columns as FlowNode["columns"];
}

function applyAugmentOps(baseDoc: FlowspaceDocument, value: unknown): { doc: FlowspaceDocument; createdIds: string[] } {
  const rootValue = value && typeof value === "object" ? value as Record<string, unknown> : {};
  if (!Array.isArray(rootValue.ops)) throw new Error("ops must be an array");
  if (rootValue.ops.length > 60) throw new Error("ops exceeds 60 operations");
  const doc = structuredClone(baseDoc);
  const idMap = new Map<string, string>();
  const createdIds: string[] = [];
  for (const [index, rawOp] of rootValue.ops.entries()) {
    if (!rawOp || typeof rawOp !== "object") throw new Error(`ops[${index}] must be an object`);
    const op = rawOp as Record<string, unknown>;
    if (op.op === "add_node") {
      const clientId = typeof op.clientId === "string" ? op.clientId : "";
      if (!/^\$.+/.test(clientId) || idMap.has(clientId) || doc.nodes.some((node) => node.id === clientId) || doc.edges.some((edge) => edge.id === clientId))
        throw new Error(`ops[${index}].clientId is missing or duplicated`);
      const kind = op.kind as FlowNode["kind"];
      const x = typeof op.x === "number" ? op.x : 80;
      const y = typeof op.y === "number" ? op.y : 80;
      const title = typeof op.title === "string" ? op.title : "新增节点";
      const node = kind === "flow"
        ? newFlowNode(typeof op.flowType === "string" ? op.flowType : "", x, y)
        : newNode(kind, x, y, title);
      if (kind === "flow" && !descriptorOf(node.flowType)) throw new Error(`ops[${index}].flowType is unknown`);
      node.title = title;
      assignNodeFields(node, op, idMap, doc);
      idMap.set(clientId, node.id);
      doc.nodes.push(node);
      createdIds.push(node.id);
    } else if (op.op === "add_edge") {
      const clientId = typeof op.clientId === "string" ? op.clientId : "";
      if (!/^\$.+/.test(clientId) || idMap.has(clientId) || doc.nodes.some((node) => node.id === clientId) || doc.edges.some((edge) => edge.id === clientId))
        throw new Error(`ops[${index}].clientId is missing, invalid, or duplicated`);
      const kind = op.kind as FlowEdge["kind"];
      if (!kind || !["continuation", "reference", "event"].includes(kind))
        throw new Error(`ops[${index}].kind is invalid`);
      const source = resolveRef(op.source, idMap, doc);
      const target = resolveRef(op.target, idMap, doc);
      const edge = newEdge(source, target, kind);
      // Copy every supplied field; the strict per-kind edge schema in checkDocument rejects fields that do not belong to this kind.
      const edgeFields = [
        "sourcePort", "targetPort", "mode", "trigger", "emitMode", "delivery", "logic", "agentReleasePolicy",
        "always", "slot", "permission", "ask", "event",
      ] as const;
      for (const field of edgeFields) {
        if (op[field] !== undefined) (edge as unknown as Record<string, unknown>)[field] = op[field];
      }
      idMap.set(clientId, edge.id);
      doc.edges.push(edge);
    } else if (op.op === "set_loop_limit") {
      if (!Array.isArray(op.nodeIds) || !op.nodeIds.length) throw new Error(`ops[${index}].nodeIds must be a non-empty array`);
      if (typeof op.maxRounds !== "number" || !Number.isInteger(op.maxRounds) || op.maxRounds < 1)
        throw new Error(`ops[${index}].maxRounds must be a positive integer`);
      const ids = op.nodeIds.map((ref) => resolveRef(ref, idMap, doc));
      if (!setCycleMaxRounds(doc, cycleKeyOf(ids), op.maxRounds))
        throw new Error(`ops[${index}].nodeIds is not exactly the node set of a continuation cycle`);
    } else {
      throw new Error(`ops[${index}] only supports add_node, add_edge and set_loop_limit`);
    }
  }
  return { doc, createdIds };
}

function validateOpsOutput(raw: unknown, baseDoc: FlowspaceDocument | undefined): ValidationResult {
  const result = freshValidation();
  let parsed: unknown;
  try {
    parsed = typeof raw === "string" ? extractJson(raw) : raw;
  } catch (error) {
    result.errors.push(`json: ${issueText(error)}`);
    return result;
  }
  result.parsed = parsed;
  if (!baseDoc) {
    result.errors.push("baseDoc: case has no baseDoc skeleton");
    return result;
  }
  let base: FlowspaceDocument;
  try {
    base = structuredClone(baseDoc);
    const baseDiagnostics = collectOfflineDiagnostics(base);
    result.errors.push(...baseDiagnostics.map((diagnostic) => `offline: baseDoc ${diagnostic}`));
    checkDocument(base);
    validateTriggers(base);
  } catch (error) {
    result.errors.push(`offline: baseDoc ${issueText(error)}`);
    return result;
  }
  try {
    const applied = applyAugmentOps(base, parsed);
    const diagnostics = collectOfflineDiagnostics(applied.doc);
    result.errors.push(...diagnostics.map((diagnostic) => `offline: ${diagnostic}`));
    try {
      checkDocument(applied.doc);
      validateTriggers(applied.doc);
      arrangeCanvas(applied.doc, applied.createdIds);
      result.ok = diagnostics.length === 0;
    } catch (error) {
      result.errors.push(`offline: ${issueText(error)}`);
    }
    result.summary = {
      ...nodeSummary(applied.doc),
      createdNodeIds: applied.createdIds,
    };
  } catch (error) {
    result.errors.push(`offline: ${issueText(error)}`);
    try {
      const snapshot = structuredClone(baseDoc);
      result.summary = nodeSummary(snapshot);
    } catch {
      result.summary = null;
    }
  }
  return result;
}

function validateOutput(raw: unknown, item: EvalCase): ValidationResult {
  return item.output === "ops"
    ? validateOpsOutput(raw, item.baseDoc)
    : validateTemplateOutput(raw);
}

function agent(title: string, instruction: string, x: number, y: number): FlowNode {
  const node = newNode("agent", x, y, title);
  node.instruction = instruction;
  return node;
}

function link(source: FlowNode, target: FlowNode, patch: Partial<ContinuationEdge> = {}): FlowEdge {
  return { ...newEdge(source.id, target.id, "continuation"), ...patch };
}

function fixtureTemplate(item: EvalCase): WorkflowTemplate {
  const nodes: FlowNode[] = [];
  const edges: FlowEdge[] = [];
  const first = agent("输入准备", "整理输入并准备给下游使用", 40, 80);
  const last = agent("结果交付", "根据上游结果形成可交付的中文结果", 900, 80);
  nodes.push(first);
  if (item.category === "linear") {
    const reference = newNode("file", 40, 520, "资料文件");
    reference.text = "参考资料.txt";
    const writer = agent("线性处理", item.requirement, 470, 80);
    const display = newNode("display", 1350, 80, "展示结果");
    nodes.push(reference, writer, last, display);
    edges.push(link(first, writer), link(writer, last), newEdge(reference.id, writer.id, "reference"));
  } else if (item.category === "branch") {
    const judge = newFlowNode("flowspace/condition", 470, 80);
    const pass = agent("通过分支", "处理通过分支并形成结果", 900, 20);
    const review = agent("复核分支", "处理未通过分支并形成修订建议", 900, 440);
    nodes.push(judge, pass, review, last);
    edges.push(link(first, judge), link(judge, pass, { sourcePort: "pass" }), link(judge, review, { sourcePort: "else" }));
  } else if (item.category === "fanout_board") {
    const split = newFlowNode("flowspace/split", 430, 80);
    const map = newFlowNode("flowspace/map", 780, 80);
    const merge = newFlowNode("flowspace/join", 1130, 80);
    const board = newNode("board", 1500, 80, "结果看板");
    nodes.push(split, map, merge, board, last);
    edges.push(link(first, split), link(split, map), link(map, merge), link(merge, last), link(last, board, { delivery: { mode: "list" } }));
  } else if (item.category === "loop_trigger") {
    const trigger = newFlowNode("flowspace/trigger", 40, 80);
    trigger.config = { ...trigger.config, mode: "interval", enabled: false, intervalSec: 60 };
    const revise = agent("反馈修订", "依据反馈修订结果", 470, 80);
    const judge = newFlowNode("flowspace/condition", 900, 80);
    const done = agent("循环终点", "输出成功或达到上限的结果", 1300, 80);
    nodes.push(trigger, revise, judge, done);
    edges.push(link(trigger, revise), link(revise, judge), link(judge, done, { sourcePort: "pass" }));
    edges.push({
      ...newEdge(judge.id, revise.id, "event"),
      event: { mode: "end", kinds: ["done"], cooldownMs: 100, maxTimes: 3 },
    });
  } else {
    throw new Error(`fixtureTemplate does not support ${item.category}`);
  }
  return {
    id: `fixture-${item.id}`,
    title: item.title,
    description: item.requirement,
    revision: 1,
    color: "blue",
    w: 1900,
    h: 900,
    nodes,
    edges,
    ports: [],
  };
}

function offlineSelfCheck(cases: EvalCase[]) {
  const categoryCounts = new Map<Category, number>();
  let valid = 0;
  for (const item of cases) {
    categoryCounts.set(item.category, (categoryCounts.get(item.category) ?? 0) + 1);
    if (item.output === "ops") {
      if (!item.baseDoc) throw new Error(`${item.id} is missing baseDoc`);
      const base = structuredClone(item.baseDoc);
      checkDocument(base);
      validateTriggers(base);
      arrangeCanvas(base);
      valid += 1;
    } else {
      const validation = validateTemplateOutput(fixtureTemplate(item));
      if (!validation.ok) throw new Error(`${item.id} fixture failed: ${validation.errors.join(" | ")}`);
      valid += 1;
    }
  }
  const expected: Category[] = ["linear", "branch", "fanout_board", "loop_trigger", "augment"];
  assert.equal(cases.length, 20, "expected exactly 20 cases");
  for (const category of expected) assert.equal(categoryCounts.get(category), 4, `${category} must contain 4 cases`);
  return { valid, categoryCounts: Object.fromEntries(categoryCounts) };
}

const fallbackFlowTypes: Record<Category, string[]> = {
  linear: ["flowspace/constant", "flowspace/split", "flowspace/join", "flowspace/notice"],
  branch: ["flowspace/condition", "flowspace/ai-judge", "flowspace/human-choice"],
  fanout_board: ["flowspace/fanout", "flowspace/merge-sort", "flowspace/split", "flowspace/map", "flowspace/join"],
  loop_trigger: ["flowspace/trigger", "flowspace/condition", "flowspace/notice"],
  augment: ["flowspace/condition", "flowspace/human-form", "flowspace/notice", "flowspace/split"],
};

function aSystemPrompt(): string {
  return [
    "你是 FlowSpace 工作流导演评测中的 A 组模型。只输出 JSON，不要 Markdown 围栏，不要解释。",
    "新建类需求必须输出一个 WorkflowTemplate。增补类需求必须输出 {\"ops\":[...]}，只允许 add_node、add_edge 与 set_loop_limit。",
    "所有 id 必须唯一。边的 source/target 必须引用同一份模板节点 id 或增补批次中的 clientId。使用已有 flowType 和精确 config，遵守端口 dataType、各 kind 专属字段、循环 loopLimits、event cooldownMs/maxTimes 约束。",
    `WorkflowTemplate 完整 JSON Schema：${JSON.stringify(jsonSchemaOf(workflowTemplateSchema))}`,
    `全量节点目录（每个 flowType 含完整 configSchema 与端口）：${JSON.stringify(fullNodeCatalog())}`,
  ].join("\n\n");
}

function bSelectorPrompt(item: EvalCase): string {
  return [
    "从精简节点目录中选择完成需求真正需要的 flowType。只输出 JSON：{\"flowTypes\":[\"flowspace/...\"]}。",
    `需求：${item.requirement}`,
    `精简目录：${JSON.stringify(compactNodeCatalog())}`,
  ].join("\n\n");
}

function workflowTemplateSkeleton(): Record<string, unknown> {
  const node = (id: string, title: string, instruction: string, x: number) => ({
    id,
    kind: "agent",
    title,
    x,
    y: 120,
    width: 312,
    height: 392,
    expanded: true,
    instruction,
    draft: "",
    nativeTrigger: "inherit",
    runMode: "auto",
    text: "",
    fixed: true,
    collapsed: false,
  });
  return {
    id: "template-id",
    title: "模板标题",
    description: "模板用途",
    revision: 1,
    color: "blue",
    w: 1200,
    h: 700,
    nodes: [
      node("node-a", "输入处理", "处理输入", 80),
      node("node-b", "结果交付", "交付结果", 520),
    ],
    edges: [{
      id: "edge-a-b",
      source: "node-a",
      target: "node-b",
      kind: "continuation",
      mode: "conclusion",
      trigger: "auto",
      waypoints: [],
    }],
    ports: [],
  };
}

const generationRules = [
  "所有节点和边的 id 必须唯一；source/target 只能引用同一输出中的节点 id，增补边还可引用 baseDoc id 或此前 add_node 的 clientId。",
  "节点必填 instruction（被上游触发时使用的常驻指令）、draft（本次手动发送的消息，模板里留空）与 runMode（auto/confirm/bypass/off）；不存在 task、continuationPrompt、participation 字段。",
  "每种边只写自己的字段：continuation 写 mode(conclusion/session)、trigger(auto/confirm)，可选 emitMode/delivery/logic；reference 写 always，可选 slot/permission/ask；event 写 event:{kinds,cooldownMs,maxTimes}。边上不存在 maxRounds，也不存在 trigger=off。",
  "file/note/board 连向 Agent 或 flow 使用 kind=reference；Agent 写入 board/note/file 使用 kind=continuation。同一对节点同向不能同时存在 continuation 与 event 线。",
  "display 没有输入/输出端口，不得建立边，只设置 sourceNodeId；flowspace/trigger 没有入端口，event 边不得指向它。",
  "condition/ai-judge/human-choice 的 branches/options id 不得使用 in/out/else/error/timeout/skip 等固定端口名。",
  "有界循环使用 continuation 回边，并为整个环设置一个上限：模板写顶层 loopLimits，键为环内全部节点 id 升序后用英文逗号拼接（如 {\"node-a,node-b\":3}）；增补用 {\"op\":\"set_loop_limit\",\"nodeIds\":[环内全部节点 id 或 clientId],\"maxRounds\":3}。event 环路同时设置 event.cooldownMs 与 event.maxTimes。",
  "merge-sort 连向 list 输入时 config.output=\"list\"；sortMode 非 off 从 pass 端口输出，否则从 out 输出。fanout 与 merge-sort 必须成套放入带 fanout:{fanId,mergeId} 的 group，并保留 masterOf:fanId 泳道母版。",
].join("\n");

function bGenerationPrompt(item: EvalCase, flowTypes: string[]): string {
  const outputRules = item.output === "ops"
    ? "输出 {\"ops\":[...]}。每个 add_node 和 add_edge 都必须含以 $ 开头且批内唯一的 clientId、kind、title/source/target，flow 节点必须含 flowType；每个 add_edge 还必须含该 kind 的必填字段（continuation：mode、trigger；reference：always；event：event）。新增环时追加 set_loop_limit。严格只能使用 op=\"add_node\"、op=\"add_edge\" 与 op=\"set_loop_limit\"，禁止 update_node、delete_node、update_edge 或任何 node/edge 包裹层。只能引用 baseDoc 既有 id 或之前 add_node 的 clientId，最多 60 个操作。"
    : `输出完整 WorkflowTemplate JSON，不要输出额外字段或说明文字。必须遵循这个最小合法骨架：${JSON.stringify(workflowTemplateSkeleton())}。每个节点必须填齐 id、kind、title、x、y、width、height、expanded、instruction、draft、nativeTrigger、runMode、text、fixed、collapsed；每条边必须填齐 id、source、target、kind、waypoints 以及该 kind 的必填字段；顶层必须保留 id、title、description、revision:1、color、w、h、nodes、edges、ports:[]，有环时加 loopLimits。`;
  return [
    "你是 FlowSpace 工作流导演评测中的 B 组模型。先使用精简目录，再使用以下按需下发的精确节点规格。只输出 JSON。",
    `需求：${item.requirement}`,
    `输出规范：${outputRules}`,
    `领域连接规则：${generationRules}`,
    `按需节点精确规格：${JSON.stringify(descriptorSpecs(flowTypes))}`,
    item.output === "ops" ? `已有画布 baseDoc：${JSON.stringify(item.baseDoc)}` : "",
  ].filter(Boolean).join("\n\n");
}

function repairPrompt(item: EvalCase, firstRaw: string, errors: string[], flowTypes: string[]): string {
  const outputRules = item.output === "ops"
    ? "修正后仍只能输出 {\"ops\":[...]}，每个 add_node/add_edge 都要有以 $ 开头且批内唯一的 clientId，且操作类型严格只有 add_node 与 add_edge，禁止 update_node、delete_node、update_edge 或 node/edge 包裹层。"
    : `修正后仍必须输出完整 WorkflowTemplate，遵循最小合法骨架：${JSON.stringify(workflowTemplateSkeleton())}。顶层必须有 id/title/description/revision:1/color/w/h/nodes/edges/ports:[]，节点和边字段必须完整。`;
  return [
    "这是一次且仅一次的自修。根据精确错误列表修正上一轮 JSON，只输出完整的新 JSON，不要解释。保留需求意图，不要删除合法节点。",
    `需求：${item.requirement}`,
    `上一轮 JSON：${firstRaw}`,
    `精确校验错误（已去重）：${JSON.stringify(uniqueErrors(errors))}`,
    `修正输出规范：${outputRules}`,
    `领域连接规则：${generationRules}`,
    `按需节点精确规格：${JSON.stringify(descriptorSpecs(flowTypes))}`,
    item.output === "ops" ? `已有画布 baseDoc：${JSON.stringify(item.baseDoc)}` : `WorkflowTemplate Schema：${JSON.stringify(jsonSchemaOf(workflowTemplateSchema))}`,
  ].join("\n\n");
}

async function callModel(
  llm: Parameters<typeof streamLlmText>[0],
  selection: ModelSelection,
  system: string,
  userText: string,
): Promise<CallResult> {
  const startedAt = Date.now();
  const response = await streamLlmText(llm, {
    provider: selection.provider,
    model: selection.model,
    purpose: "flowspace-director-eval",
    system,
    userText,
    requireFinish: true,
  });
  return {
    raw: response.text,
    inputTokens: response.inputTokens,
    outputTokens: response.outputTokens,
    finished: response.finished,
    elapsedMs: Date.now() - startedAt,
  };
}

function selectorTypes(raw: string, category: Category): { selectedFlowTypes: string[]; parseError?: string } {
  try {
    const parsed = extractJson(raw);
    const values = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>).flowTypes : undefined;
    const available = new Set(listDescriptors().map((descriptor) => descriptor.flowType));
    if (!Array.isArray(values)) throw new Error("flowTypes must be an array");
    const selectedFlowTypes = [...new Set(values.filter((value): value is string => typeof value === "string" && available.has(value)))];
    if (!selectedFlowTypes.length) throw new Error("flowTypes contains no installed descriptor");
    return { selectedFlowTypes };
  } catch (error) {
    return { selectedFlowTypes: fallbackFlowTypes[category].filter((flowType) => descriptorOf(flowType)), parseError: issueText(error) };
  }
}

async function evaluateCase(
  item: EvalCase,
  llm: Parameters<typeof streamLlmText>[0],
  selection: ModelSelection,
  fullSystem: string,
): Promise<EvaluatedCase> {
  const aCall = await callModel(llm, selection, fullSystem, `${item.title}\n\n${item.requirement}`);
  const aValidation = validateOutput(aCall.raw, item);

  const selectorCall = await callModel(llm, selection, "你是节点目录检索器，只输出 JSON。", bSelectorPrompt(item));
  const selector = selectorTypes(selectorCall.raw, item.category);
  const selectorWithTypes = { ...selectorCall, ...selector };
  const bCall = await callModel(
    llm,
    selection,
    "你是 FlowSpace 工作流导演评测中的 B 组生成器。严格遵守输出规范，只输出 JSON。",
    bGenerationPrompt(item, selector.selectedFlowTypes),
  );
  const bFirstValidation = validateOutput(bCall.raw, item);
  let repair: (CallResult & { validation: ValidationResult }) | null = null;
  let afterRepair = bFirstValidation;
  if (!bFirstValidation.ok) {
    const repairCall = await callModel(
      llm,
      selection,
      "你是 FlowSpace 工作流导演评测中的 B 组自修器。严格输出修正后的 JSON。",
      repairPrompt(item, bCall.raw, bFirstValidation.errors, selector.selectedFlowTypes),
    );
    const repairValidation = validateOutput(repairCall.raw, item);
    repair = { ...repairCall, validation: repairValidation };
    afterRepair = repairValidation;
  }
  return {
    id: item.id,
    category: item.category,
    title: item.title,
    requirement: item.requirement,
    a: { first: aCall, validation: aValidation },
    b: {
      selector: selectorWithTypes,
      first: bCall,
      firstValidation: bFirstValidation,
      repair,
      afterRepairRaw: repair?.raw ?? bCall.raw,
      afterRepair,
    },
  };
}

function callTotals(call: CallResult | null | undefined) {
  return {
    inputTokens: call?.inputTokens ?? 0,
    outputTokens: call?.outputTokens ?? 0,
    elapsedMs: call?.elapsedMs ?? 0,
  };
}

function errorKey(error: string): string {
  const separator = error.indexOf(": ");
  if (separator < 0) return error;
  const family = error.slice(0, separator);
  const detail = error.slice(separator + 2);
  if (family === "workflowTemplateSchema") {
    const path = detail.split(";")[0]?.split(":")[0] ?? "unknown";
    return `schema:${path.replace(/\.\d+/g, ".#")}`;
  }
  if (family === "json") return "json:parse";
  if (family === "offline") {
    const reason = detail.match(/flow_[a-z_]+/)?.[0];
    if (reason) return `offline:${reason}`;
    if (/配置无效| config[: ]/u.test(detail)) return "offline:config";
    if (/冷却时间|cooldownMs/u.test(detail)) return "offline:event-cooldown";
    if (/次数上限|maxTimes/u.test(detail)) return "offline:event-maxTimes";
    if (/emitMode/u.test(detail)) return "offline:emitMode";
    if (/merge-sort/u.test(detail)) return "offline:merge-sort";
    if (/display/u.test(detail)) return "offline:display-edge";
    return `offline:${detail.replace(/[A-Za-z0-9_-]+\([^)]*\)/gu, "<node>").slice(0, 100)}`;
  }
  return family;
}

function aggregate(items: EvaluatedCase[], category?: Category) {
  const selected = category ? items.filter((item) => item.category === category) : items;
  const total = selected.length || 1;
  const topErrors = new Map<string, number>();
  for (const item of selected) {
    for (const error of [...item.a.validation.errors, ...item.b.firstValidation.errors, ...item.b.afterRepair.errors]) {
      const key = errorKey(error);
      topErrors.set(key, (topErrors.get(key) ?? 0) + 1);
    }
  }
  const aInput = selected.reduce((sum, item) => sum + item.a.first.inputTokens, 0);
  const aOutput = selected.reduce((sum, item) => sum + item.a.first.outputTokens, 0);
  const aTime = selected.reduce((sum, item) => sum + item.a.first.elapsedMs, 0);
  const bFirstCalls = selected.map((item) => [item.b.selector, item.b.first]);
  const bInput = bFirstCalls.reduce((sum, calls) => sum + calls.reduce((n, call) => n + call.inputTokens, 0), 0);
  const bOutput = bFirstCalls.reduce((sum, calls) => sum + calls.reduce((n, call) => n + call.outputTokens, 0), 0);
  const bTime = bFirstCalls.reduce((sum, calls) => sum + calls.reduce((n, call) => n + call.elapsedMs, 0), 0);
  const bTotalInput = selected.reduce((sum, item) => sum + item.b.selector.inputTokens + item.b.first.inputTokens + (item.b.repair?.inputTokens ?? 0), 0);
  const bTotalOutput = selected.reduce((sum, item) => sum + item.b.selector.outputTokens + item.b.first.outputTokens + (item.b.repair?.outputTokens ?? 0), 0);
  const bTotalTime = selected.reduce((sum, item) => sum + item.b.selector.elapsedMs + item.b.first.elapsedMs + (item.b.repair?.elapsedMs ?? 0), 0);
  return {
    count: selected.length,
    aFirstValid: selected.filter((item) => item.a.validation.ok).length,
    bFirstValid: selected.filter((item) => item.b.firstValidation.ok).length,
    bAfterRepairValid: selected.filter((item) => item.b.afterRepair.ok).length,
    aFirstValidRate: selected.filter((item) => item.a.validation.ok).length / total,
    bFirstValidRate: selected.filter((item) => item.b.firstValidation.ok).length / total,
    bAfterRepairValidRate: selected.filter((item) => item.b.afterRepair.ok).length / total,
    averageA: { inputTokens: aInput / total, outputTokens: aOutput / total, elapsedMs: aTime / total },
    averageBFirst: { inputTokens: bInput / total, outputTokens: bOutput / total, elapsedMs: bTime / total },
    averageBTotal: { inputTokens: bTotalInput / total, outputTokens: bTotalOutput / total, elapsedMs: bTotalTime / total },
    topErrors: [...topErrors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([error, count]) => ({ error, count })),
  };
}

function pct(value: number) {
  return `${(value * 100).toFixed(1)}%`;
}

const BASELINE_METRICS = {
  label: "首轮基线",
  aFirstValidRate: 0.2,
  bFirstValidRate: 0.1,
  bAfterRepairValidRate: 0.5,
  note: "deepseek-official/deepseek-flash，首轮目录与错误收集未调优",
};

function reportMarkdown(
  items: EvaluatedCase[],
  selection: ModelSelection,
  selfCheck: { valid: number; categoryCounts: Record<string, unknown> },
) {
  const sections = [
    ["前 16 条新建类", aggregate(items.filter((item) => item.category !== "augment"))],
    ["后 4 条增补类", aggregate(items.filter((item) => item.category === "augment"))],
    ["20 条总计", aggregate(items)],
  ] as const;
  const errorMap = new Map<string, number>();
  for (const item of items) {
    for (const error of [...item.a.validation.errors, ...item.b.firstValidation.errors, ...item.b.afterRepair.errors]) {
      const key = errorKey(error);
      errorMap.set(key, (errorMap.get(key) ?? 0) + 1);
    }
  }
  const topErrors = [...errorMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const lines = [
    "# FlowSpace 阶段 0 真实模型造图基准报告",
    "",
    `生成时间：${new Date().toISOString()}`,
    `模型：\`${selection.provider}/${selection.model}\``,
    `用例自检：${selfCheck.valid}/20 条通过离线校验与布局流水线`,
    "",
    "## 首轮基线 vs 第 1 次调优",
    "",
    "| 指标 | 首轮基线 | 第 1 次调优 |",
    "| --- | ---: | ---: |",
    `| A 首轮合法率 | ${pct(BASELINE_METRICS.aFirstValidRate)} | ${pct(aggregate(items).aFirstValidRate)} |`,
    `| B 首轮合法率 | ${pct(BASELINE_METRICS.bFirstValidRate)} | ${pct(aggregate(items).bFirstValidRate)} |`,
    `| B 自修后合法率 | ${pct(BASELINE_METRICS.bAfterRepairValidRate)} | ${pct(aggregate(items).bAfterRepairValidRate)} |`,
    `| 基线模型 | ${BASELINE_METRICS.note} | ${selection.provider}/${selection.model} |`,
    "",
    "## 定量对比",
    "",
    "| 范围 | 用例数 | A 首轮合法率 | B 首轮合法率 | B 自修后合法率 | A 平均输入/输出 Token | A 平均耗时 | B 首轮平均输入/输出 Token | B 首轮平均耗时 | B 含自修平均输入/输出 Token | B 含自修平均耗时 |\n| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const [name, stats] of sections) {
    lines.push(`| ${name} | ${stats.count} | ${pct(stats.aFirstValidRate)} | ${pct(stats.bFirstValidRate)} | ${pct(stats.bAfterRepairValidRate)} | ${Math.round(stats.averageA.inputTokens)} / ${Math.round(stats.averageA.outputTokens)} | ${Math.round(stats.averageA.elapsedMs)} ms | ${Math.round(stats.averageBFirst.inputTokens)} / ${Math.round(stats.averageBFirst.outputTokens)} | ${Math.round(stats.averageBFirst.elapsedMs)} ms | ${Math.round(stats.averageBTotal.inputTokens)} / ${Math.round(stats.averageBTotal.outputTokens)} | ${Math.round(stats.averageBTotal.elapsedMs)} ms |`);
  }
  lines.push(
    "",
    "A 组为完整 Schema 与全量目录单轮生成。B 首轮口径包含目录检索与生成调用，B 含自修口径包含最多一次自修。输入/输出 Token 均含缓存读写计费后的 stream usage。",
    "",
    "## Top 5 建模错因",
    "",
    ...(topErrors.length ? topErrors.map(([error, count], index) => `${index + 1}. \`${error}\`，${count} 次`) : ["暂无校验错误。"]),
    "",
    "## 阶段 1–2 的 node_catalog 精简格式建议",
    "",
    "```json",
    JSON.stringify({
      builtinKinds: compactNodeCatalog().builtinKinds,
      flowNodes: compactNodeCatalog().flowNodes,
      onDemand: "生成前按 flowType 注入 configSchema、defaultConfig 与完整端口约束",
    }, null, 2),
    "```",
    "",
    "建议保留 `flowType`、节点家族、一句话用途、方向/端口/数据类型和核心字段提示。模型选型后只下发选中节点的 `configSchema`、默认值与完整端口，避免每轮重复发送不相关描述符。",
    "",
    "## 提示词防错规则",
    "",
    "- 明确区分新建类 `WorkflowTemplate` 与增补类 `{ops}`，禁止把两种格式混写。",
    "- 要求所有节点填齐持久化必填字段（`instruction/draft/runMode` 等），所有边只填本 kind 的字段（continuation 的 `mode/trigger`、reference 的 `always`、event 的 `event`）。",
    "- 循环上限按整个环设置在 `loopLimits`（增补用 `set_loop_limit`），不写在边上。",
    "- 在生成前强调端口的 `role`、`direction`、`dataType`，分支输出必须用 `sourcePort`。",
    "- 事件边必须同时给出 `cooldownMs` 与 `maxTimes`，反馈循环必须有有界出口。",
    "- 增补操作先声明唯一 `clientId`，后续边只能引用已有节点 ID 或已声明的 `clientId`，不得移动或删除 baseDoc 节点。",
    "- 校验失败只回传精确路径与错误，最多自修一轮，避免模型在错误上下文中无限改写。",
    "",
    "## B 组逐条人工盲评表（总指挥填写）",
    "",
    "| 用例 | B 首轮合法 | B 自修后合法 | 任务可用度 0–2 | 拓扑可用度 0–2 | 备注 |",
    "| --- | --- | --- | ---: | ---: | --- |",
    ...items.map(({ id }) => `| ${id} |  |  |  |  |  |`),
    "",
  );
  return lines.join("\n");
}

async function writeArtifacts(payload: unknown, report: string) {
  await mkdir(resolve(root, "artifacts"), { recursive: true });
  await writeFile(RESULTS_FILE, `${JSON.stringify(payload, null, 2)}\n`);
  await writeFile(REPORT_FILE, `${report}\n`);
}

function blockedReport(
  cases: EvalCase[],
  model: ModelSelection | undefined,
  selfCheck: { valid: number; categoryCounts: Record<string, unknown> },
  error: string,
): string {
  const modelName = model ? `${model.provider}/${model.model}` : "未取得模型目录";
  return [
    "# FlowSpace 阶段 0 真实模型造图基准报告",
    "",
    `生成时间：${new Date().toISOString()}`,
    `模型：\`${modelName}\``,
    `用例自检：${selfCheck.valid}/20 条通过离线校验与布局流水线`,
    "",
    "## 首轮基线 vs 第 1 次调优",
    "",
    "| 指标 | 首轮基线 | 第 1 次调优 |",
    "| --- | ---: | ---: |",
    `| A 首轮合法率 | ${pct(BASELINE_METRICS.aFirstValidRate)} | 未完成 |`,
    `| B 首轮合法率 | ${pct(BASELINE_METRICS.bFirstValidRate)} | 未完成 |`,
    `| B 自修后合法率 | ${pct(BASELINE_METRICS.bAfterRepairValidRate)} | 未完成 |`,
    `| 基线模型 | ${BASELINE_METRICS.note} | ${modelName} |`,
    "",
    "本次真实模型评测未完成，未生成伪造指标。",
    `阻塞原因：\`${error.replaceAll("`", "\\`")}\``,
    "",
    "## 阶段 1–2 的 node_catalog 精简格式建议",
    "",
    "```json",
    JSON.stringify({
      builtinKinds: compactNodeCatalog().builtinKinds,
      flowNodes: compactNodeCatalog().flowNodes,
      onDemand: "生成前按 flowType 注入 configSchema、defaultConfig 与完整端口约束",
    }, null, 2),
    "```",
    "",
    "## B 组逐条人工盲评表（总指挥填写）",
    "",
    "| 用例 | B 首轮合法 | B 自修后合法 | 任务可用度 0–2 | 拓扑可用度 0–2 | 备注 |",
    "| --- | --- | --- | ---: | ---: | --- |",
    ...cases.map((item) => `| ${item.id} |  |  |  |  |  |`),
    "",
  ].join("\n");
}

function chooseModel(catalog: any, args: Args): ModelSelection {
  const groups = Array.isArray(catalog?.groups) ? catalog.groups : [];
  const requestedGroup = args.provider ? groups.find((group: any) => group.id === args.provider) : undefined;
  const group = requestedGroup ?? groups.find((candidate: any) => candidate.id === "deepseek-official") ??
    groups.find((candidate: any) => /deepseek/i.test(candidate.id) && candidate.models?.some((model: any) => /chat/i.test(model.id))) ?? groups[0];
  if (!group) throw new Error("No configured model is available");
  const preferredModel = !args.model && group.id === "deepseek-official" ? "deepseek-flash" : undefined;
  const model = args.model
    ? group.models?.find((candidate: any) => candidate.id === args.model)
    : preferredModel
      ? group.models?.find((candidate: any) => candidate.id === preferredModel)
    : group.models?.find((candidate: any) => /chat/i.test(candidate.id)) ?? group.models?.[0];
  if (!model) throw new Error(`No configured model is available for provider ${group.id}`);
  return { provider: group.id, model: model.id };
}

async function runEvaluation(cases: EvalCase[], args: Args, selfCheck: { valid: number; categoryCounts: Record<string, unknown> }) {
  const port = await findAvailablePort(3195);
  let runtime: Awaited<ReturnType<typeof boot>> | undefined;
  let selection: ModelSelection | undefined;
  const startedAt = Date.now();
  try {
    runtime = await boot({
      name: `director-eval-${Date.now()}`,
      port,
      syncCredentials: true,
      mock: false,
    });
    const catalog = await runtime.ctx.sessionController.modelCatalog();
    const chosenSelection = chooseModel(catalog, args);
    selection = chosenSelection;
    await runtime.ctx.agentDefaultModel.saveSelection(chosenSelection);
    console.log(`真实模型评测：${chosenSelection.provider}/${chosenSelection.model}，端口 ${port}`);
    console.log("预计 LLM 调用：A 组 20 次，B 组至少 40 次，按需自修最多 20 次，总计最多 80 次。");
    const fullSystem = aSystemPrompt();
    const items: EvaluatedCase[] = [];
    for (const [index, item] of cases.entries()) {
      console.log(`[${index + 1}/20] ${item.id} ${item.title}`);
      items.push(await evaluateCase(item, runtime.ctx.llm, chosenSelection, fullSystem));
    }
    const metrics = {
      newBuild: aggregate(items.filter((item) => item.category !== "augment")),
      augment: aggregate(items.filter((item) => item.category === "augment")),
      total: aggregate(items),
    };
    const payload = {
      version: 1,
      status: "completed",
      generatedAt: new Date().toISOString(),
      elapsedMs: Date.now() - startedAt,
      model: chosenSelection,
      callPlan: { aFirst: 20, bSelector: 20, bFirst: 20, bRepairMaximum: 20, maximum: 80 },
      baseline: BASELINE_METRICS,
      selfCheck,
      metrics,
      nodeCatalog: compactNodeCatalog(),
      blindReview: items.map((item) => ({
        id: item.id,
        bFirstValid: null,
        bAfterRepairValid: null,
        taskUsefulness: null,
        topologyUsefulness: null,
        notes: "",
      })),
      cases: items,
    };
    await writeArtifacts(payload, reportMarkdown(items, chosenSelection, selfCheck));
    console.log(`A 首轮合法率：${pct(metrics.total.aFirstValidRate)}`);
    console.log(`B 首轮合法率：${pct(metrics.total.bFirstValidRate)}`);
    console.log(`B 自修后合法率：${pct(metrics.total.bAfterRepairValidRate)}`);
    console.log(`报告：${REPORT_FILE}`);
  } catch (error) {
    const message = issueText(error);
    await mkdir(resolve(root, "artifacts"), { recursive: true });
    await writeFile(RESULTS_FILE, `${JSON.stringify({
      version: 1,
      status: "blocked",
      generatedAt: new Date().toISOString(),
      model: selection,
      baseline: BASELINE_METRICS,
      selfCheck,
      nodeCatalog: compactNodeCatalog(),
      error: message,
    }, null, 2)}\n`);
    await writeFile(REPORT_FILE, `${blockedReport(cases, selection, selfCheck, message)}\n`);
    throw error;
  } finally {
    if (runtime) await runtime.shutdown.shutdown(0);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cases = await loadCases();
  const selfCheck = offlineSelfCheck(cases);
  console.log(`用例数：${cases.length}`);
  console.log("模式：" + (args.run ? "真实模型 A/B 对比" : "dry-run（不调用 LLM）"));
  const modelHint = args.provider || args.model
    ? `${args.provider ?? "catalog"}/${args.model ?? "catalog 首个 chat 模型"}`
    : "自动沿用 real-smoke 的 ctx.sessionController.modelCatalog()（dry-run 不启动沙盒）";
  console.log(`模型选择：${modelHint}`);
  console.log("模拟说明：A 组完整 Schema + 全量目录单轮，B 组精简目录检索 + 按需规格 + 最多一次自修。");
  console.log(`离线校验与布局自检：${selfCheck.valid}/20`);
  console.log("预计调用：dry-run 为 0，--run 为 A 20 + B 至少 40 + 自修最多 20 = 最多 80 次");
  if (!args.run) return;
  await runEvaluation(cases, args, selfCheck);
}

main().catch((error) => {
  console.error(`director-eval failed: ${issueText(error)}`);
  process.exitCode = 1;
});
