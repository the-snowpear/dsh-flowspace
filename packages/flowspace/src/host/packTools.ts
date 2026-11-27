import { createHash } from "node:crypto";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ToolDefinition, ToolRunContext } from "@deepseek-ai/dsh-tools";
import { z } from "zod";
import type { FlowEdge, FlowNode, FlowspaceDocument, JsonObject, PreparedOperation } from "../types.ts";
import type { ManifestNodeDecl, NodeToolResult } from "../sdk/index.ts";
import { manifestNodeOf } from "../core/nodes/catalog.ts";
import { expandAgentReferences } from "../core/agentSlots.ts";
import { hasSideEffects, isAgentToolReference, nodeFaces } from "../core/nodes/policy.ts";
import { localizedText } from "../core/nodes/portTemplates.ts";
import { canonicalJson } from "../core/utils.ts";
import { isOperation } from "../core/nodes/operations.ts";
import { operationToolSchema, type PreparedToolOperation } from "./nodes/operations.ts";
import { requestToolApproval } from "./toolPrimitives.ts";

export interface PackToolDependencies {
  document(): FlowspaceDocument;
  invoke(node: FlowNode, args: JsonObject, exec: ToolRunContext, preparation?: PreparedToolOperation): Promise<NodeToolResult>;
  prepareOperation?(node: FlowNode, args: JsonObject, exec: ToolRunContext): Promise<PreparedOperation>;
  fingerprint?(node: FlowNode): string;
  isTainted?(sessionId: string): boolean;
  locale?(): string;
}
export interface PackToolBinding { edgeId: string; nodeId: string; name: string; }
interface Registration extends PackToolBinding {
  signature: string;
  dispose(): void;
}
interface SessionTools {
  targetId: string;
  agent: Agent;
  bound: boolean;
  registrations: Map<string, Registration>;
}
interface ToolReference {
  edge: FlowEdge;
  source: FlowNode;
  descriptor: Pick<ManifestNodeDecl, "toolSchema">;
  signature: string;
}
const toolResultSchema = z.object({ content: z.string(), structured: z.json().optional() });
const toolOutput: ToolDefinition["output"] = {
  schema: { type: "object", properties: { content: { type: "string" }, structured: {} }, required: ["content"], additionalProperties: false },
  render: (_args, value) => [{ type: "text", text: (value as { content: string }).content }],
};

/** Host policy for the tool face. A user waiver never exempts a tainted side-effect call. */
export function packToolNeedsApproval(node: FlowNode, edge: Pick<FlowEdge, "ask">, tainted: boolean): boolean {
  return hasSideEffects(node) ? tainted || edge.ask !== false : edge.ask === true;
}

export function packToolName(source: FlowNode, edgeId: string, manifest: Pick<ManifestNodeDecl, "toolSchema">): string {
  const base = (manifest.toolSchema?.name ?? source.flowType ?? "tool").replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 48);
  const suffix = createHash("sha256").update(edgeId).digest("hex").slice(0, 10);
  return "fs_" + base + "_" + suffix;
}

/** Attach tool faces through each live Agent's native scoped registry. */
export class PackToolService {
  private readonly sessions = new Map<string, SessionTools>();
  constructor(private readonly deps: PackToolDependencies) {}

  private reference(state: SessionTools, edgeId: string): ToolReference | undefined {
    const doc = this.deps.document();
    const target = doc.nodes.find((node) => node.id === state.targetId && node.kind === "agent");
    if (!target || target.sessionId !== undefined && target.sessionId !== state.agent.id || state.bound && !target.sessionId) return;
    const reference = expandAgentReferences(doc, state.targetId).find(reference => reference.edge.id === edgeId && reference.slot === "tool");
    const edge = reference?.edge;
    const source = reference?.source;
    if (!edge || !source || source.participation === "paused" || source.participation === "bypassed" ||
        !isAgentToolReference(source, edge) || edge.readOnlyOverride && hasSideEffects(source)) return;
    const descriptor = isOperation(source.flowType) ? { toolSchema: operationToolSchema(source) } : manifestNodeOf(source.flowType);
    if (!descriptor?.toolSchema || !nodeFaces(source).includes("tool")) return;
    const signature = canonicalJson({ source: source.id, participation: source.participation, flowType: source.flowType, config: source.config ?? {},
      title: source.title, cwd: source.cwd, worktreePath: source.worktreePath,
      port: edge.sourcePort ?? "out", slot: edge.slot ?? "tool", ask: edge.ask, readOnlyOverride: edge.readOnlyOverride, descriptor,
      fingerprint: isOperation(source.flowType) ? "native" : this.deps.fingerprint?.(source) ?? "native" });
    return { edge, source, descriptor, signature };
  }

  private async execute(state: SessionTools, registration: Pick<Registration, "edgeId" | "signature" | "name">, args: unknown, exec: ToolRunContext): Promise<NodeToolResult> {
    exec.signal.throwIfAborted();
    if (exec.agent !== state.agent || this.sessions.get(state.agent.id) !== state) throw new Error("工具不属于当前 Agent 会话");
    const current = this.reference(state, registration.edgeId);
    if (!current || current.signature !== registration.signature) throw new Error("工具引用、节点配置或包授权已变化，请刷新工具列表");
    const parsed = z.fromJSONSchema(current.descriptor.toolSchema!.parameters).parse(args) as JsonObject;
    let operation: PreparedOperation | undefined;
    if (isOperation(current.source.flowType)) {
      if (!this.deps.prepareOperation) throw new Error("内置执行工具缺少参数准备服务");
      operation = await this.deps.prepareOperation(structuredClone(current.source), parsed, exec);
    }
    const tainted = this.deps.isTainted?.(state.agent.id) === true;
    const ask = packToolNeedsApproval(current.source, current.edge, tainted);
    if (ask) await requestToolApproval(state.agent.ctx, exec, registration.name,
      "允许 Agent 调用「" + current.source.title + "」？\n" + (operation?.preview ?? JSON.stringify(parsed, null, 2)), "节点工具执行未获批准");
    exec.signal.throwIfAborted();
    const latest = this.reference(state, registration.edgeId);
    if (!latest || latest.signature !== registration.signature || this.sessions.get(state.agent.id) !== state) throw new Error("工具引用、节点配置或包授权已变化，请重新调用");
    if (!ask && packToolNeedsApproval(latest.source, latest.edge, this.deps.isTainted?.(state.agent.id) === true)) {
      throw new Error("会话权限已变化，需要重新调用并获得批准");
    }
    return toolResultSchema.parse(await this.deps.invoke(structuredClone(latest.source), parsed, exec,
      operation ? { operation, approved: ask } : undefined));
  }

  attach(target: FlowNode, agent: Agent): void {
    for (const [id, owner] of this.sessions) if (owner.targetId === target.id && owner.agent !== agent) this.detach(id);
    let state = this.sessions.get(agent.id);
    if (state && state.targetId !== target.id) { this.detach(agent.id); state = undefined; }
    if (!state) {
      state = { targetId: target.id, agent, bound: target.sessionId === agent.id, registrations: new Map() };
      this.sessions.set(agent.id, state);
    }
    if (target.sessionId === agent.id) state.bound = true;
    const tools = agent.ctx.get("tools");
    if (!tools) return;
    const wanted = new Map<string, ToolReference>();
    for (const { edge } of expandAgentReferences(this.deps.document(), target.id)) {
      const reference = this.reference(state, edge.id);
      if (reference) wanted.set(edge.id, reference);
    }
    for (const [id, registration] of state.registrations) {
      if (wanted.get(id)?.signature === registration.signature) continue;
      registration.dispose();
      state.registrations.delete(id);
    }
    for (const [edgeId, reference] of wanted) {
      if (state.registrations.has(edgeId)) continue;
      const name = packToolName(reference.source, edgeId, reference.descriptor);
      if (tools.get(name, agent)) throw new Error("工具名称与现有工具冲突：" + name);
      const registration = { edgeId, nodeId: reference.source.id, name, signature: reference.signature };
      const owner = state;
      const dispose = tools.register({
        name, description: localizedText(reference.descriptor.toolSchema!.description, this.deps.locale?.() ?? "zh"),
        parameters: structuredClone(reference.descriptor.toolSchema!.parameters), output: toolOutput,
        execute: (args, exec) => this.execute(owner, registration, args, exec),
      });
      state.registrations.set(edgeId, { ...registration, dispose });
    }
  }

  refresh(): void {
    for (const state of [...this.sessions.values()]) {
      const target = this.deps.document().nodes.find((node) => node.id === state.targetId && node.kind === "agent" &&
        (node.sessionId === state.agent.id || !node.sessionId && !state.bound));
      if (target) this.attach(target, state.agent); else this.detach(state.agent.id);
    }
  }
  tools(sessionId: string): PackToolBinding[] {
    return [...this.sessions.get(sessionId)?.registrations.values() ?? []].map(({ edgeId, nodeId, name }) => ({ edgeId, nodeId, name }));
  }
  detach(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    this.sessions.delete(sessionId);
    for (const registration of state.registrations.values()) registration.dispose();
  }
  dispose(): void { for (const id of [...this.sessions.keys()]) this.detach(id); }
}
