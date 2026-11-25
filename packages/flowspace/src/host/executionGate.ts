import { createHash } from "node:crypto";
import type { ContextSnapshot, FlowNode, RunStep } from "../types.ts";
import type { ExecResult } from "../core/nodes/types.ts";
import { hasSideEffects } from "../core/nodes/policy.ts";
import { isOperation } from "../core/nodes/operations.ts";
import { canonicalJson } from "../core/utils.ts";
import { configHash } from "./nodes/operations.ts";

export interface ExecutionGateContext {
  codeSha256?: string;
  tainted?: boolean;
  preview?: string;
}

export function executionHash(node: FlowNode, codeSha256?: string): string {
  if (isOperation(node.flowType)) return configHash(node.config ?? {});
  return createHash("sha256").update(canonicalJson({ flowType: node.flowType, config: node.config ?? {}, codeSha256: codeSha256 ?? "native" })).digest("hex");
}

/** All side-effect execution enters here, including retries and restored steps. */
export function executionGate(
  node: FlowNode, step: RunStep, live: FlowNode, context: ExecutionGateContext = {},
): Extract<ExecResult, { awaiting: unknown }> | undefined {
  if (!hasSideEffects(node)) return;
  const hash = executionHash(node, context.codeSha256);
  const reason = context.tainted ? "tainted" : live.agentAuthored && live.agentAuthoredApproved !== hash ? "agent-authored" : undefined;
  if (!reason) return;
  if (step.executionApproval?.approved && step.executionApproval.hash === hash && step.executionApproval.reason === reason) return;
  step.executionApproval = { hash, approved: false, reason };
  const sources = step.sources.map(source => source.title).filter(Boolean).join("、");
  const preview = context.preview ?? JSON.stringify(node.config ?? {}, null, 2);
  return { ...(step.operation ? { operation: step.operation } : {}), awaiting: {
    operation: true, options: ["execute", "reject"],
    ...(step.operation?.missing.length ? { fields: step.operation.missing.map(name => ({ name, label: name, type: "text" as const, required: true })) } : {}),
    question: [reason === "tainted" ? "不可信输入将进入有副作用的节点，请确认本次执行。" : "此节点由 Agent 创建，请确认首次执行。",
      node.title, preview, sources ? "数据来源：" + sources : ""].filter(Boolean).join("\n\n"),
  } };
}
