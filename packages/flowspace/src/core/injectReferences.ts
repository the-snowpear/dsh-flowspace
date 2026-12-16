import { displayReplacements, expandAgentReferences, referenceBindingKey } from "./agentSlots.ts";
import { inheritTaint, isUntrusted } from "./untrusted.ts";
import { isAgentToolReference, isVariableNode } from "./nodes/policy.ts";
import { variableNames } from "./nodes/variables.ts";
import type { RuntimeAdapter, VariableAccess } from "./schedulerTypes.ts";
import type { ContextSnapshot, FlowNode, FlowspaceDocument, ReferenceEdge } from "../types.ts";

type Reader = Pick<RuntimeAdapter, "reference" | "capture" | "inlineReferenceBodies">;

export function capturedVersion(snapshot: ContextSnapshot): string {
  return `${snapshot.sourceSessionId ?? snapshot.sourceNodeId}:${snapshot.version ?? snapshot.seq ?? snapshot.text}`;
}

export async function readReferenceInput(doc: FlowspaceDocument, source: FlowNode, edge: ReferenceEdge, target: FlowNode,
  runtime: Reader, variables?: VariableAccess, limit = doc.settings.listLimit): Promise<ContextSnapshot> {
  if (edge.snapshotContent === undefined && edge.snapshotText === undefined) {
    if (source.kind === "agent") return runtime.capture(source, "conclusion");
    if (isVariableNode(source)) {
      const value = variables?.reference(source);
      if (value) return value;
    }
  }
  return runtime.reference(source, edge, target, limit, doc);
}

/** A trusted note may quote canvas variables. External text never pulls their values in. */
function fillNoteVariables(snapshot: ContextSnapshot, variables: VariableAccess | undefined): ContextSnapshot {
  if (!variables || isUntrusted(snapshot) || !variableNames(snapshot.text).length) return snapshot;
  const { text, taint } = variables.expand(snapshot.text);
  return inheritTaint({ ...snapshot, text }, { taint });
}

/** Resolve a message slot without consuming it. Displays replace inputs within the same slot. */
async function collectMessageReferences(slot: "prompt" | "inject", doc: FlowspaceDocument, target: FlowNode, runtime: Reader,
  variables: VariableAccess | undefined, limit: number | undefined, reused: readonly ContextSnapshot[], retryBindings?: Record<string, string>) {
  const refs = expandAgentReferences(doc, target.id).filter(ref => ref.slot === slot && !isAgentToolReference(ref.source, ref.edge));
  const replaced = displayReplacements(doc, refs);
  const entries: { source: FlowNode; edge: ReferenceEdge; snapshot: ContextSnapshot; version: string; slot: typeof slot }[] = [];
  const warnings: string[] = [];
  for (const { source, edge: liveEdge } of refs) {
    if (replaced.has(source.id) || reused.some(saved => saved.sourceNodeId === source.id)) continue;
    const edge = { ...liveEdge };
    const captured = inheritTaint(await readReferenceInput(doc, source, edge, target, runtime, variables, limit), source, edge.snapshotContent);
    if (captured.referenceKind === "board-card" && captured.missing) continue;
    // Receipts track the written text, as the canvas does: a new variable value alone does not send a note again.
    const version = capturedVersion(captured);
    const due = edge.always || edge.sentVersion !== version || retryBindings?.[edge.id] === referenceBindingKey(edge);
    const snapshot = due && source.kind === "note" ? fillNoteVariables(captured, variables) : captured;
    if (slot === "prompt" && isUntrusted(snapshot)) {
      warnings.push(`已跳过不可信的消息指令：${source.title}`);
      continue;
    }
    if (!due || slot === "prompt" && !snapshot.text.trim()) continue;
    entries.push({ source, edge, snapshot, version, slot });
  }
  return { entries, replaced, warnings };
}

export function collectInjectReferences(doc: FlowspaceDocument, target: FlowNode, runtime: Reader,
  variables?: VariableAccess, limit = doc.settings.listLimit, reused: readonly ContextSnapshot[] = []) {
  return collectMessageReferences("inject", doc, target, runtime, variables, limit, reused);
}

export async function collectPromptReferences(doc: FlowspaceDocument, target: FlowNode, runtime: Reader,
  variables?: VariableAccess, limit = doc.settings.listLimit, retryBindings?: Record<string, string>) {
  const result = await collectMessageReferences("prompt", doc, target, runtime, variables, limit, [], retryBindings);
  if (result.entries.length && runtime.inlineReferenceBodies) {
    const bodies = await runtime.inlineReferenceBodies(result.entries.map(entry => entry.snapshot), target.sessionId ?? "flowspace:" + target.id);
    result.entries.forEach((entry, index) => { entry.snapshot = { ...entry.snapshot, text: bodies[index] }; });
  }
  return result;
}

export function formatPromptSlotTexts(entries: readonly { snapshot: ContextSnapshot }[]): string {
  return entries.map(entry => entry.snapshot.text).join("\n\n");
}
