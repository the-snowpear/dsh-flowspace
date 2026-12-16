import type {
  FlowContent,
  FlowEdge,
  FlowNode,
  FlowspaceDocument,
  FlowspaceRun,
  ReferenceEdge,
  ReferenceSnapshotMeta,
} from "../types.ts";
import { effectiveReferenceSlot, isMessageSlot } from "./agentSlots.ts";
import { connectionPort } from "./connect.ts";
import { inheritTaint } from "./untrusted.ts";

type Graph = Pick<FlowspaceDocument, "nodes" | "edges">;

/** A reference wire that carries a frozen copy instead of reading its source live. */
export function isSnapshotReference(edge: FlowEdge | undefined): boolean {
  return edge?.kind === "reference" && (edge.snapshotText !== undefined || edge.snapshotContent !== undefined);
}

/** The single reference wire feeding a display card. */
export function displayInputEdge(graph: Pick<FlowspaceDocument, "edges">, displayId: string): ReferenceEdge | undefined {
  return graph.edges.find((edge): edge is ReferenceEdge => edge.kind === "reference" && edge.target === displayId);
}

/** Wire fields that freeze a display at one version. Plain text stays text; structured or untrusted content keeps its shape. */
export function snapshotPatch(text: string, content: FlowContent | undefined, meta: ReferenceSnapshotMeta): Partial<ReferenceEdge> {
  const keep = content && (content.dataType !== "text" || content.taint === "untrusted");
  return { snapshotTitle: undefined, snapshotText: text, snapshotContent: keep ? content : undefined, snapshotMeta: meta };
}

/** Wire fields that return a display to following its source. */
export const LIVE_REFERENCE_PATCH: Readonly<Partial<ReferenceEdge>> = Object.freeze({
  snapshotTitle: undefined,
  snapshotText: undefined,
  snapshotContent: undefined,
  snapshotMeta: undefined,
});

/** The frozen content a snapshot wire delivers. */
export function snapshotContentOf(edge: ReferenceEdge): { text: string; content?: FlowContent } {
  const content = edge.snapshotContent;
  if (!content) return { text: edge.snapshotText ?? "" };
  const text = edge.snapshotText ?? (typeof content.value === "string" ? content.value : JSON.stringify(content.value ?? content.items ?? ""));
  return { text, content };
}

/**
 * Displays no longer freeze themselves. A card saved as fixed keeps its version as a snapshot on its input wire;
 * an empty fixed card follows its source, and a card without an input keeps its text as a detached copy (idempotent).
 */
export function migrateDisplayCards(graph: Graph): void {
  for (const node of graph.nodes) {
    if (node.kind !== "display" || !node.fixed) continue;
    const input = displayInputEdge(graph, node.id);
    if (input && !isSnapshotReference(input) && node.text) {
      input.snapshotText = node.text;
      if (node.taint === "untrusted") input.snapshotContent = { dataType: "text", value: node.text, taint: "untrusted" };
    }
    node.fixed = false;
  }
}

export interface DisplayDelivery {
  target: FlowNode;
  edge: ReferenceEdge;
  /** The receiver gets this card's version instead of the source's own output. */
  replaces: boolean;
}

/** Where a display's content goes, and whether it stands in for its source at that receiver. */
export function displayDeliveries(graph: Graph, displayId: string): DisplayDelivery[] {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const display = nodes.get(displayId);
  if (!display) return [];
  const sourceId = displayInputEdge(graph, displayId)?.source;
  const source = sourceId === undefined ? undefined : nodes.get(sourceId);
  return graph.edges.flatMap(edge => {
    if (edge.kind !== "reference" || edge.source !== displayId) return [];
    const target = nodes.get(edge.target);
    return target ? [{ target, edge, replaces: !!source && standsIn(graph, display, source, edge, target) }] : [];
  });
}

/** Mirrors the scheduler's input assembly: a display replaces its direct source within one message slot or input port. */
function standsIn(graph: Graph, display: FlowNode, source: FlowNode, edge: ReferenceEdge, target: FlowNode): boolean {
  if (target.kind === "agent") {
    const slot = effectiveReferenceSlot(display, edge);
    if (!isMessageSlot(slot)) return false;
    return graph.edges.some(other => other.source === source.id && other.target === target.id &&
      (other.kind === "reference" ? effectiveReferenceSlot(source, other) === slot : other.kind === "continuation" && slot === "inject"));
  }
  const defaultPort = connectionPort(target, "reference", "in")?.id;
  const port = edge.targetPort ?? defaultPort;
  return graph.edges.some(other => other.source === source.id && other.target === target.id &&
    (other.kind === "reference" ? (other.targetPort ?? defaultPort) === port : other.kind === "continuation" && (other.targetPort ?? "in") === port));
}

/** Changes whenever anything a display card shows about its wiring changes. */
export function displayWiringKey(graph: Graph, displayId: string): string {
  const input = displayInputEdge(graph, displayId);
  const titleOf = (id: string | undefined) => id === undefined ? undefined : graph.nodes.find(node => node.id === id)?.title;
  const parts: unknown[] = [input?.id, input?.source, input?.sourcePort, input?.sourceItemKey, titleOf(input?.source),
    input?.snapshotText?.length, input?.snapshotContent ? 1 : 0, input?.snapshotMeta?.at];
  const targets = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.kind !== "reference" || edge.source !== displayId) continue;
    targets.add(edge.target);
    parts.push(edge.id, edge.target, edge.slot, edge.targetPort, titleOf(edge.target));
  }
  if (input) {
    for (const edge of graph.edges) {
      if (edge.source === input.source && targets.has(edge.target))
        parts.push(edge.id, edge.kind, edge.kind === "reference" ? edge.slot : undefined, edge.targetPort);
    }
  }
  return JSON.stringify(parts);
}

/**
 * Turn a display into an editable note in place: it keeps its title, shown text and outgoing wires (each Agent
 * wire keeps the slot it had), and lets go of its source. Untrusted content stays marked on the note.
 */
export function convertDisplayToNote(graph: Graph, displayId: string, text: string, title?: string, untrusted = false): boolean {
  const node = graph.nodes.find(candidate => candidate.id === displayId);
  if (node?.kind !== "display") return false;
  for (const edge of graph.edges) {
    if (edge.kind !== "reference" || edge.source !== displayId || edge.slot !== undefined) continue;
    if (graph.nodes.find(candidate => candidate.id === edge.target)?.kind === "agent") edge.slot = effectiveReferenceSlot(node, edge);
  }
  graph.edges.splice(0, graph.edges.length, ...graph.edges.filter(edge => edge.target !== displayId || edge.kind !== "reference"));
  node.kind = "note";
  node.text = text;
  if (title) {
    node.title = title;
    node.customTitle = true;
  }
  if (untrusted) node.taint = "untrusted";
  delete node.sourceSeq;
  delete node.sourceTurn;
  delete node.sourceAt;
  return true;
}

export interface DisplayRound {
  stepId: string;
  /** Agent turn, when the step ran in a session. */
  turn?: number;
  at: number;
  text: string;
  content?: FlowContent;
}

/** Completed outputs of one source outlet in run records, newest first. An outlet a step did not take has no round. */
export function displayRounds(runs: readonly FlowspaceRun[] | undefined, sourceId: string, sourcePort = "out", limit = 6): DisplayRound[] {
  const rounds: DisplayRound[] = [];
  for (const run of runs ?? []) {
    for (const step of run.steps) {
      if (step.nodeId !== sourceId || step.state !== "completed") continue;
      // Same rule as graph advance (stepRoutes): a step delivers on the routes it took.
      const port = step.portOutputs?.[sourcePort];
      if (!port && !(step.routes ?? [step.route ?? "out"]).includes(sourcePort)) continue;
      const text = port ? port.text : step.output ?? "";
      const structured = port ? port.content : step.outputContent;
      const content = step.taint === "untrusted" || port?.taint === "untrusted"
        ? inheritTaint<FlowContent>(structured ?? { dataType: "text", value: text }, { taint: "untrusted" })
        : structured;
      if (!text.trim() && !content) continue;
      rounds.push({ stepId: step.id, turn: step.turn, at: step.endedAt ?? step.createdAt, text, content });
    }
  }
  return rounds.sort((a, b) => b.at - a.at).slice(0, limit);
}
