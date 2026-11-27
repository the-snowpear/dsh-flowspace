import type { FlowEdge, FlowNode, FlowspaceDocument } from "../types.ts";
import { migrateEventPolicy } from "./eventPolicy.ts";
import { portsOf } from "./nodes/registry.ts";

export interface MigratableGraph {
  nodes: FlowNode[];
  edges: FlowEdge[];
}

/** Upgrade authored graphs in place without changing identities or frozen payloads. */
export function migrateGraph(graph: MigratableGraph, options: { legacyContinuations?: boolean } = {}): void {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  for (const edge of graph.edges) {
    const target = nodes.get(edge.target);
    if (edge.event && options.legacyContinuations !== false) migrateEventPolicy(edge.event);
    if (options.legacyContinuations !== false && edge.kind === "continuation" && edge.trigger === "off") {
      if (edge.mode === "fork" && target?.kind === "agent" && !target.sessionId) {
        edge.trigger = "confirm";
      } else {
        edge.kind = "reference";
        if (target?.kind === "agent" && edge.slot === undefined) edge.slot = "inject";
      }
    }
    if (edge.kind === "reference" && target?.kind === "flow" &&
        (edge.targetPort === undefined || edge.targetPort === "in") &&
        portsOf(target).some(port => port.id === "ref" && port.role === "reference" && port.direction === "in")) {
      edge.targetPort = "ref";
    }
  }
  const referenceTargets = new Set(graph.edges.filter(edge => edge.kind === "reference").map(edge => edge.target));
  const edgeIds = new Set(graph.edges.map(edge => edge.id));
  for (const node of graph.nodes) {
    if (node.kind !== "display" || node.sourceNodeId === undefined) continue;
    // An authored wire wins over the former accessory relation, including after a source change.
    if (!referenceTargets.has(node.id) && nodes.has(node.sourceNodeId) && node.sourceNodeId !== node.id) {
      const base = "display-reference:" + encodeURIComponent(node.id);
      let id = base, suffix = 0;
      while (edgeIds.has(id)) id = base + ":" + ++suffix;
      graph.edges.push({ id, source: node.sourceNodeId, target: node.id, kind: "reference",
        mode: "conclusion", trigger: "off", maxRounds: 3, always: false, waypoints: [] });
      edgeIds.add(id);
      referenceTargets.add(node.id);
    }
    // The text, sequence and fixed/pinned flags remain the card's captured presentation.
    delete node.sourceNodeId;
  }
}

/** Loading/importing a canvas also upgrades all embedded templates and snapshots. */
export function migrateDocument(document: FlowspaceDocument): void {
  for (const graph of [document, ...(document.templates ?? []), ...(document.snapshots ?? [])]) migrateGraph(graph);
}
