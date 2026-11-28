import { humanFieldSchema } from "../../core/nodes/interactions.ts";
import { z } from "zod";
import type { NodeAwaitingResult, NodeRunRequest, NodeRunResult } from "../../sdk/index.ts";
import type { ExecutionOptions, NodeExecutor } from "../../core/nodes/types.ts";
import { descriptorOf, portsOf } from "../../core/nodes/registry.ts";
import { packNodeOutputs, unpackNodeInputs, type PackValueBoundary } from "./values.ts";

export type PackRunHandler = (request: NodeRunRequest, signal: AbortSignal, options?: ExecutionOptions) => Promise<NodeRunResult | NodeAwaitingResult>;

const humanWait = z.strictObject({
  question: z.string().trim().min(1), options: z.array(z.string().min(1)).min(1).optional(),
  fields: z.array(humanFieldSchema).optional(), initial: z.record(z.string(), z.json()).optional(),
  humanKind: z.enum(["approval", "select", "form", "score", "review"]).optional(),
});

export function packRunResult(node: Parameters<NodeExecutor>[0], result: NodeRunResult | NodeAwaitingResult, boundary: PackValueBoundary, listLimit?: number) {
  const descriptor = descriptorOf(node.flowType)!;
  if (result && "awaiting" in result) {
    if (!descriptor.capabilities.needsHuman) throw new Error("Awaiting requires needsHuman");
    const wait = humanWait.parse(result.awaiting);
    const options = wait.options ?? ["out"];
    const outputs = portsOf(node).filter(p => p.role === "continuation" && p.direction === "out");
    if (options.some(id => !outputs.some(p => p.id === id))) throw new Error("Unknown human answer outlet");
    return { awaiting: { ...wait, options } };
  }
  return packNodeOutputs(node, result, boundary, listLimit);
}

export function createPackExecutor(handler: PackRunHandler, boundary: PackValueBoundary): NodeExecutor {
  return async (node, step, signal, options) => {
    signal.throwIfAborted();
    const descriptor = descriptorOf(node.flowType)!;
    const config = descriptor.configSchema.parse(node.config ?? descriptor.defaultConfig);
    const inputs = await unpackNodeInputs(node, step, boundary);
    signal.throwIfAborted();
    const result = await handler({ callId: step.id, flowType: node.flowType!, config, inputs,
      runId: options?.runId ?? "", stepId: step.id }, signal, options);
    signal.throwIfAborted();
    return packRunResult(node, result, boundary, options?.listLimit);
  };
}
