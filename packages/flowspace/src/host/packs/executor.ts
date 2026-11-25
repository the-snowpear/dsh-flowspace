import type { NodeRunRequest, NodeRunResult } from "../../sdk/index.ts";
import type { ExecutionOptions, NodeExecutor } from "../../core/nodes/types.ts";
import { descriptorOf } from "../../core/nodes/registry.ts";
import { packNodeOutputs, unpackNodeInputs, type PackValueBoundary } from "./values.ts";

export type PackRunHandler = (request: NodeRunRequest, signal: AbortSignal, options?: ExecutionOptions) => Promise<NodeRunResult>;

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
    return packNodeOutputs(node, result, boundary, options?.listLimit);
  };
}
