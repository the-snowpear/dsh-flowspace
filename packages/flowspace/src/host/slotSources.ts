import { createStaticResolver } from "../core/nodes/data/preview.ts";
import { dataDescriptors, dataMode } from "../core/nodes/data/index.ts";
import { condition, conditionRoute, code } from "../core/nodes/judge/index.ts";
import { snapshotWithContent } from "../core/nodes/input.ts";
import { DEFAULT_LIST_LIMIT } from "../core/content.ts";
import { inheritTaint } from "../core/untrusted.ts";
import type { NodeCheckResult } from "../sdk/index.ts";
import type { ContextSnapshot, FlowContent, FlowEdge, FlowNode, FlowspaceDocument } from "../types.ts";
import { runCode } from "./nodes/judge/code.ts";

export interface SlotReadRuntime {
  reference(node: FlowNode, edge?: FlowEdge, target?: FlowNode, limit?: number): Promise<ContextSnapshot>;
  hydrateContent(source: ContextSnapshot): Promise<ContextSnapshot>;
  previewFile(source: FlowNode, edge: FlowEdge, target: FlowNode, limit?: number): Promise<ContextSnapshot>;
}

/** Resolve rule-only data dependencies without creating any Run, Step, Session or model request. */
export async function readStaticSlot(
  doc: FlowspaceDocument, source: FlowNode, edge: FlowEdge, target: FlowNode,
  runtime: SlotReadRuntime, signal: AbortSignal = new AbortController().signal,
): Promise<ContextSnapshot> {
  signal.throwIfAborted();
  if (!dataDescriptors.some(descriptor => descriptor.flowType === source.flowType))
    return runtime.hydrateContent(await runtime.reference(source, edge, target, doc.settings.listLimit));
  if (dataMode(source) !== "rule") throw new Error("只有规则模式的数据节点可用于静态引用");
  const overrides = { nodes: new Map<string, FlowContent>(), edges: new Map<string, ContextSnapshot>() };
  const limit = doc.settings.listLimit ?? DEFAULT_LIST_LIMIT;
  for (;;) {
    signal.throwIfAborted();
    const resolver = createStaticResolver(doc, overrides);
    const result = resolver.output(source.id);
    if (result.state === "ready") return { ...inheritTaint(snapshotWithContent(source, result.content), source, result.content), version: resolver.signature(source.id) };
    if (result.state === "needs-file") {
      const dependency = doc.edges.find(candidate => candidate.id === result.edgeId)!;
      const file = doc.nodes.find(candidate => candidate.id === result.sourceId)!;
      const receiver = doc.nodes.find(candidate => candidate.id === result.targetId)!;
      overrides.edges.set(dependency.id, await runtime.previewFile(file, dependency, receiver, limit));
    } else if (result.state === "needs-spill") {
      overrides.edges.set(result.edgeId, await runtime.hydrateContent(result.source));
    } else if (result.state === "error") throw new Error(result.message);
    else if (result.state === "needs-code" || result.state === "needs-ai") throw new Error("静态引用不能执行代码或调用模型");
    else throw new Error("静态引用的上游内容尚未就绪");
  }
}

/** The first declared successful branch is the check's pass contract; every other branch requests revision. */
export async function checkBuiltinSlot(node: FlowNode, output: string | ContextSnapshot, signal: AbortSignal): Promise<NodeCheckResult> {
  signal.throwIfAborted();
  const snapshot = typeof output === "string" ? snapshotWithContent(node, { dataType: "text", value: output }) : output;
  if (node.flowType === condition.flowType) {
    const config = condition.configSchema.parse(node.config ?? condition.defaultConfig);
    const branch = conditionRoute(config, snapshot.text);
    return branch === config.branches[0].id ? { ok: true } : { ok: false,
      feedback: node.title + "：" + (config.branches.find(candidate => candidate.id === branch)?.label ?? "未通过条件检查") };
  }
  if (node.flowType === code.flowType) {
    const config = code.configSchema.parse(node.config ?? code.defaultConfig);
    const result = await runCode(config.source, snapshot, config.timeoutMs, signal);
    if (result === true || result === config.branches[0].id) return { ok: true };
    if (result !== false && result !== "else" && !config.branches.some(branch => branch.id === result))
      throw new Error("检查代码返回了未知分支：" + result);
    return { ok: false, feedback: node.title + "：" +
      (typeof result === "string" ? config.branches.find(branch => branch.id === result)?.label ?? "未通过代码检查" : "未通过代码检查") };
  }
  throw new Error("此节点不支持内置收尾检查");
}
