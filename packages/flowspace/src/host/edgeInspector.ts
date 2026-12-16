import { sameWireEndpoints } from "../core/connect.ts";
import { statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session";
import { effectiveReferenceSlot, expandAgentReferences, isMessageSlot } from "../core/agentSlots.ts";
import { containerPermission } from "../core/containers.ts";
import { textOfContent } from "../core/content.ts";
import { referenceTitle } from "../core/document.ts";
import { manifestNodeOf, localizedText } from "../core/nodes/catalog.ts";
import { isLoadoutNode } from "../core/nodes/loadout.ts";
import { isOperation } from "../core/nodes/operations.ts";
import { hasSideEffects, isVariableNode, nodeFaces } from "../core/nodes/policy.ts";
import { descriptorOf } from "../core/nodes/registry.ts";
import { extractFileNodePaths } from "../core/utils.ts";
import { stepRoutes } from "../core/schedulerTokens.ts";
import type { ContextSnapshot, EdgePayloadPreview, FlowEdge, FlowNode, InspectEdgeRequest, ReferenceEdge } from "../types.ts";
import { MAX_INLINE_CONTEXT_BYTES } from "./content.ts";
import { operationToolSchema } from "./nodes/operations.ts";
import { packToolName, packToolNeedsApproval } from "./packTools.ts";
import type { ReferenceService } from "./referenceService.ts";
import type { DshRuntime } from "./runtime.ts";
import { readStaticSlot } from "./slotSources.ts";
import type { FlowspaceHostState } from "./state.ts";
import type { VariableStore } from "./variables.ts";
import type { WorkspaceFs } from "./workspaceFs.ts";

export interface EdgeInspectorDeps {
  ctx: Context;
  state: FlowspaceHostState;
  runtime: DshRuntime;
  references: ReferenceService;
  workspaceFs: WorkspaceFs;
  variables: Pick<VariableStore, "reference">;
  readPack(source: FlowNode, portId?: string): Promise<ContextSnapshot>;
}

function containerGrant(source: FlowNode, edge: FlowEdge, target: FlowNode): string {
  if (edge.kind !== "reference" || target.kind !== "agent" && !isLoadoutNode(target)) return "";
  const permission = containerPermission(source, edge);
  if (permission === "read") return "";
  if (source.kind === "file" && extractFileNodePaths(source).length !== 1)
    return `权限：${permission}；文件写入工具需要恰好一个文件路径，当前未授予。`;
  const tools = isVariableNode(source) ? "var_get / var_set" : `${source.kind}_read / ${source.kind}_write`;
  return `权限：${permission}；工具：${tools}；${edge.ask ? "写入前审批" : "按授权写入"}（受污染会话写入必须审批）。`;
}

function checkDescription(source: FlowNode): string {
  const config = source.config ?? descriptorOf(source.flowType)?.defaultConfig ?? {};
  const branches = config.branches as Array<{ id: string; label?: string }> | undefined;
  const pass = branches?.[0];
  const criterion = descriptorOf(source.flowType)?.checkStyle === "branch"
    ? `按顺序匹配分支；首个分支 ${pass?.id ?? ""}（${pass?.label ?? ""}）通过，其余结果要求修正。`
    : descriptorOf(source.flowType)?.checkStyle === "code"
      ? `返回 true 或首个分支 ${pass?.id ?? ""} 通过；false、else 或其他分支要求修正。`
      : '节点包 check 面返回 {"ok":true} 通过；返回 {"ok":false,"feedback":"…"} 要求修正。';
  return `收尾检查：${source.title}\n类型：${source.flowType ?? source.kind}\n通过条件：${criterion}\n规则与配置：\n${JSON.stringify(config, null, 2)}`;
}

function toolDescription(source: FlowNode, edge: ReferenceEdge): string {
  const schema = isOperation(source.flowType) ? operationToolSchema(source) : manifestNodeOf(source.flowType)?.toolSchema;
  if (!schema) return `工具：${source.title}\n未声明参数 Schema，当前不能注册为具名工具。`;
  const disabled = edge.readOnlyOverride && hasSideEffects(source);
  const approval = packToolNeedsApproval(source, edge, false) ? "每次调用前审批" : "按当前授权调用";
  return `工具：${packToolName(source, edge.id, { toolSchema: schema })}\n${localizedText(schema.description)}\n` +
    `状态：${disabled ? "仅只读降权，已禁用副作用工具" : source.runMode === "off" || source.runMode === "bypass" ? "节点已停用或透传跳过，当前不注册" : "挂载后可用"}\n` +
    `审批：${approval}${hasSideEffects(source) ? "；受污染会话始终需要审批" : ""}\n参数 Schema：\n${JSON.stringify(schema.parameters, null, 2)}`;
}

/** Read-only Glass-Box X-Ray wire & capsule payload inspector (zero mutation to `sentVersion`). */
export async function inspectEdgePayload(
  deps: EdgeInspectorDeps,
  request: InspectEdgeRequest,
): Promise<EdgePayloadPreview> {
  const { ctx, state, runtime, references, workspaceFs } = deps;
  const currentEdge = state.doc.edges.find(edge => edge.id === request.edgeId);
  const run = request.runId ? state.runs.find(run => run.id === request.runId) : state.runs.findLast(run =>
    currentEdge && run.graph.edges.some(edge => edge.id === currentEdge.id && sameWireEndpoints(edge, currentEdge)) &&
    run.tokens.some(token => token.edgeId === currentEdge.id && !token.skip));
  const graph = request.runId ? run?.graph : state.doc;
  const edge = graph?.edges.find(edge => edge.id === request.edgeId);
  if (!edge) throw new Error("连线不存在");
  const source = graph!.nodes.find(node => node.id === edge.source);
  const target = graph!.nodes.find(node => node.id === edge.target);
  if (!source || !target) throw new Error("连线端点不存在");

  const slot = edge.kind === "reference" && !isLoadoutNode(source) && (target.kind === "agent" || isLoadoutNode(target))
    ? effectiveReferenceSlot(source, edge) : undefined;
  let freshness: EdgePayloadPreview["freshness"] = "live";
  if (isMessageSlot(slot) && edge.kind === "reference") {
    references.invalidateFileFingerprints();
    const sourceVersions = references.computeSourceVersions();
    if (edge.always) {
      freshness = "always";
    } else if (!edge.sentVersion) {
      freshness = "pending";
    } else {
      const currentVer = references.referenceVersion(edge, source, sourceVersions);
      freshness =
        currentVer && currentVer !== edge.sentVersion ? "updated" : "sent";
    }
  }

  const runToken = run?.tokens.findLast(
    (token) =>
      token.edgeId === edge.id && (edge.kind !== "event" || !token.skip) &&
      (request.runId !== undefined ||
        (!token.skip && token.source.content !== undefined)),
  );

  const completedFlow = source.kind === "flow" && edge.kind === "continuation"
    ? (request.runId ? run?.steps ?? [] : state.runs.flatMap((entry) => entry.steps))
      .filter((step) => step.nodeId === source.id && step.state === "completed")
      .sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt))[0]
    : undefined;
  const outputPort = edge.sourcePort ?? "out";
  const portOutput = completedFlow && stepRoutes(completedFlow).includes(outputPort)
    ? completedFlow.portOutputs?.[outputPort] : undefined;
  let content = "";
  let structured = runToken?.source.content ?? (edge.kind === "reference" ? edge.snapshotContent : undefined);
  let sessionId: string | undefined;
  let seq: number | undefined;
  let totalDiskBytes = 0;
  let scopeSummary = "";

  if (edge.kind === "event") freshness = runToken && !runToken.skip ? "event_delivered_payload" : "event_waiting_payload";
  if (edge.kind === "event" && (!runToken || runToken.skip)) {
    content = "";
  } else if (runToken) {
    content = runToken.source.text;
    sessionId = runToken.source.sourceSessionId;
    seq = runToken.source.seq;
  } else if (portOutput) {
    content = portOutput.text;
    structured = portOutput.content;
    sessionId = portOutput.sourceSessionId;
    seq = portOutput.seq;
  } else if (edge.kind === "reference" && (edge.snapshotContent !== undefined || edge.snapshotText !== undefined)) {
    content = edge.snapshotText ?? textOfContent(edge.snapshotContent!);
  } else if (edge.kind === "reference" && isLoadoutNode(source)) {
    const prefix = "loadout:" + JSON.stringify([edge.id]).slice(0, -1);
    const entries = expandAgentReferences(graph!, target.id).filter(entry => entry.edge.id.startsWith(prefix));
    content = `装备包：${source.title}\n生效装配：${entries.length} 项${edge.readOnlyOverride ? " · 仅只读降权" : ""}\n` +
      (entries.length ? entries.map(entry => {
        const grant = containerGrant(entry.source, entry.edge, target);
        const restricted = entry.edge.readOnlyOverride
          ? hasSideEffects(entry.source) && entry.slot === "tool" ? " · 副作用工具已禁用" : " · 仅只读降权" : "";
        return `- [${entry.slot}] ${entry.edge.slotLabel ?? entry.source.title}${restricted}` +
          (entry.slot === "tool" ? ` · ${toolDescription(entry.source, entry.edge).split("\n")[0]}` : "") +
          (grant ? `\n  ${grant}` : "");
      }).join("\n") : "（装备包为空，或装配已由直连引用覆盖）");
  } else if (slot === "tool" && edge.kind === "reference") {
    content = toolDescription(source, edge);
  } else if (slot === "check") {
    content = checkDescription(source);
  } else if (isVariableNode(source)) {
    const contextRun = run ?? state.runs.filter(candidate => candidate.steps.some(step => step.nodeId === target.id))
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    const contextStep = contextRun?.steps.filter(step => step.nodeId === target.id).sort((a, b) => b.createdAt - a.createdAt)[0];
    const cap = deps.variables.reference(source, contextRun, contextStep);
    structured = cap.content;
    content = cap.text;
    scopeSummary = `变量 ${String(source.config?.name ?? source.title)} · ${String(source.config?.scope ?? "run")}` +
      (contextRun && source.config?.scope !== "canvas" ? ` · ${contextRun.id}` : "") + ` · v${cap.version ?? "0"}`;
  } else if (source.kind === "flow" && nodeFaces(source).includes("read") && !source.flowType?.startsWith("flowspace/")) {
    const cap = await runtime.hydrateContent(await deps.readPack(source, edge.sourcePort));
    structured = cap.content;
    content = cap.text;
    seq = cap.seq;
    sessionId = cap.sourceSessionId;
  } else if (source.kind === "agent") {
    sessionId = source.sessionId;
    if (source.sessionId) {
      if (edge.kind === "continuation" && target.kind === "agent" && target.sessionOrigin?.fork === source.id) {
        try {
          using obs = await ctx.sessionQuery.observeSession(
            source.sessionId as SessionId,
            { projectionMode: "none" },
          );
          const completedTurns = obs.events.filter(
            (e) =>
              e.type === "turn/end" && e.data.reason.kind === "completed",
          );
          const lastEnd = completedTurns.at(-1);
          seq = lastEnd?.seq ?? obs.cursor;
          const latestSnap = await runtime
            .capture(source, "conclusion", seq)
            .catch(() => null);
          content =
            `[Fork 完整历史分支 · ${completedTurns.length} 个已完成回合 · 截至事件 #${seq}]\n\n` +
            (latestSnap?.text || "(暂无助手文本输出)");
        } catch {
          content = "(会话历史暂不可读)";
        }
      } else {
        try {
          const cap = await runtime.capture(source, edge.kind === "continuation" ? edge.mode : "conclusion");
          content = cap.text;
          seq = cap.seq;
        } catch {
          content = source.draft || source.instruction || "(会话暂无输出)";
        }
      }
    } else {
      content =
        source.draft.trim() ||
        source.instruction.trim() ||
        "(尚未启动草稿 — 启动运行后将在此传递输出)";
    }
  } else if (
    source.kind === "file" &&
    (edge.kind !== "reference" || (edge.snapshotText === undefined && edge.snapshotContent === undefined))
  ) {
    const cap = await readStaticSlot(state.doc, source, edge, target, runtime);
    structured = cap.content;
    const paths = extractFileNodePaths(source);
    const baseCwd = workspaceFs.resolveWorkspaceRoot(
      source.worktreePath ?? source.cwd,
    );
    const previews: string[] = [cap.text];
    for (const p of paths.slice(0, 4)) {
      try {
        const full = resolve(baseCwd, p);
        const rel = relative(baseCwd, full);
        if (rel.startsWith("..") || isAbsolute(rel)) continue;
        const st = statSync(full);
        if (st.isFile()) {
          totalDiskBytes += st.size;
          const preview = await workspaceFs.readBoundedText({
            path: p,
            cwd: baseCwd,
          });
          previews.push(
            `\n--- ${preview.path} (${st.size} bytes) ---\n${preview.content.slice(0, 4000)}${preview.truncated || preview.content.length > 4000 ? "\n…[预览已截断]" : ""}`,
          );
        }
      } catch {
        /* Missing file already reported in `cap.text` */
      }
    }
    content = previews.join("\n");
  } else {
    const cap = await readStaticSlot(state.doc, source, edge, target, runtime);
    structured = cap.content;
    content = cap.text;
    sessionId = cap.sourceSessionId;
    seq = cap.seq;
  }

  const byteLength = Math.max(
    totalDiskBytes,
    Buffer.byteLength(content, "utf8"),
  );
  const firstLine =
    content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) ?? "";
  const grant = containerGrant(source, edge, target);
  const contentSummary =
    firstLine.length > 100
      ? `${firstLine.slice(0, 100)}…`
      : firstLine || `${source.title} → ${target.title}`;
  const summary = [slot ? `[${slot}]` : "", scopeSummary || contentSummary, grant].filter(Boolean).join(" · ");
  const itemCount =
    structured?.items?.length ??
    (structured?.dataType === "file" && Array.isArray(structured.value)
      ? structured.value.length
      : undefined);

  return {
    edgeId: edge.id,
    kind: edge.kind,
    mode: edge.kind === "reference" ? source.kind : edge.kind === "continuation" ? edge.mode : "event",
    sourceTitle:
      source.kind === "board"
        ? (runToken?.source.title ?? referenceTitle(source, edge))
        : source.title,
    targetTitle: target.title,
    ...(sessionId ? { sessionId } : {}),
    ...(seq !== undefined ? { seq } : {}),
    byteLength,
    ...(itemCount !== undefined
      ? { itemCount, originalCount: structured?.originalCount }
      : {}),
    willSpill: byteLength > MAX_INLINE_CONTEXT_BYTES,
    freshness,
    summary,
    content,
  };
}
