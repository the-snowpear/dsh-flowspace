import type { ContextSnapshot, FlowContent, FlowNode, RunStep } from "../../types.ts";
import { textOfContent } from "../content.ts";
import { inheritTaint } from "../untrusted.ts";
import { portsOf } from "./registry.ts";

export function snapshotWithContent(
  node: Pick<FlowNode, "id" | "title"> & Partial<Pick<FlowNode, "taint">>, content: FlowContent, capturedAt = Date.now(),
): ContextSnapshot {
  return inheritTaint({
    id: crypto.randomUUID(), kind: content.dataType === "file" ? "file" : "text",
    sourceNodeId: node.id, title: node.title, text: textOfContent(content), content, capturedAt,
  } as ContextSnapshot, node, content);
}

export async function forwardInput(node: FlowNode, step: RunStep,
  contextText?: (sources: ContextSnapshot[]) => Promise<string>): Promise<ContextSnapshot> {
  if (step.sources.length === 1) return step.sources[0];
  const text = contextText ? await contextText(step.sources) : step.sources.map(source => source.text).join("\n\n");
  return inheritTaint(snapshotWithContent(node, { dataType: "text", value: text }, step.createdAt), step, step.sources);
}

/** Continuation sources precede appended references, including ports sharing the same ID. */
export function primaryInput(node: FlowNode, step: RunStep): ContextSnapshot | undefined {
  const inputs = new Set(portsOf(node)
    .filter(port => port.role === "continuation" && port.direction === "in")
    .map(port => port.id));
  const index = step.sourcePorts?.findIndex(port => inputs.has(port)) ?? -1;
  return index >= 0 ? step.sources[index] : step.sources.at(-1);
}
