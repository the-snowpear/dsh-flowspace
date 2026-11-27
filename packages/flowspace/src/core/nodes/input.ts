import type { ContextSnapshot, FlowContent, FlowItem, FlowNode, RunStep } from "../../types.ts";
import { contentOf, textOfContent } from "../content.ts";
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

export function withSnapshotMeta(source: ContextSnapshot, meta: NonNullable<ContextSnapshot["meta"]>): ContextSnapshot {
  return { ...source, meta: { ...source.meta, ...meta } };
}

/** Preserve native keys unless another route already supplied the same key. */
function mergedItems(parts: FlowItem[][], sources: ContextSnapshot[]): FlowItem[] {
  const original = new Set(parts.flat().map(item => item.key)), seen = new Set<string>();
  return parts.flatMap((items, index) => items.map(item => {
    if (!seen.has(item.key)) {
      seen.add(item.key);
      return item;
    }
    let occurrence = 0, key: string;
    do { key = "merge:" + JSON.stringify([sources[index].sourceNodeId, index, item.key, ++occurrence]); }
    while (original.has(key) || seen.has(key));
    seen.add(key);
    return { ...item, key };
  }));
}

/** Merge only the main continuation inputs. References have their own isolated ref ports. */
export async function mergePrimaryInputs(node: FlowNode, step: Pick<RunStep, "sources" | "sourcePorts" | "createdAt" | "taint">,
  contextText?: (sources: ContextSnapshot[]) => Promise<string>): Promise<ContextSnapshot> {
  const inputs = new Set(node.kind === "agent" ? ["in"] : portsOf(node)
    .filter(port => port.role === "continuation" && port.direction === "in")
    .map(port => port.id));
  // Old saved steps did not record source ports; retain all their captured inputs.
  const sources = step.sourcePorts
    ? step.sources.filter((_source, index) => inputs.has(step.sourcePorts![index]))
    : step.sources;
  if (sources.length === 1) return sources[0];
  const contents = sources.map(contentOf);
  let content: FlowContent;
  if (sources.length && contents.every(entry => entry.dataType === "list")) {
    const items = mergedItems(contents.map(entry => entry.items ?? []), sources);
    const count = contents.reduce((total, entry) => total + (entry.originalCount ?? entry.items?.length ?? 0), 0);
    content = { dataType: "list", items, ...(count > items.length ? { originalCount: count } : {}) };
  } else if (contents.some(entry => entry.dataType === "record")) {
    const items = mergedItems(contents.map((entry, index) => entry.items ?? [{
      key: sources[index].id,
      ...(entry.spill ? { spill: entry.spill } : { value: entry.value === undefined ? sources[index].text : entry.value }),
    }]), sources);
    const count = contents.reduce((total, entry) => total + (entry.originalCount ?? entry.items?.length ?? 1), 0);
    content = { dataType: "list", items, ...(count > items.length ? { originalCount: count } : {}) };
  } else {
    const text = contextText && sources.length ? await contextText(sources) : sources.map(source => source.text).join("\n\n");
    content = { dataType: "text", value: text };
  }
  const source = inheritTaint(snapshotWithContent(node, content, step.createdAt), step, sources);
  return sources.length > 1 ? withSnapshotMeta(source, { mergedCount: sources.length }) : source;
}

/** Continuation sources precede appended references, including ports sharing the same ID. */
export function primaryInput(node: FlowNode, step: RunStep): ContextSnapshot | undefined {
  const inputs = new Set(portsOf(node)
    .filter(port => port.role === "continuation" && port.direction === "in")
    .map(port => port.id));
  const index = step.sourcePorts?.findIndex(port => inputs.has(port)) ?? -1;
  return index >= 0 ? step.sources[index] : step.sources.at(-1);
}
