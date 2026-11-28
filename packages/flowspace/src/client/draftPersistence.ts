import { deepEqual } from "../core/utils.ts";
import type { DraftRequest, DraftResult, FlowEdge, FlowspaceDocument } from "../types.ts";

/** Serialize one editor's saves against its last acknowledgement, independent of snapshot latency. */
export function createDraftPersistence(nodeId: string, initial: { draft: string; docRevision: number } | undefined,
  write: (request: DraftRequest) => Promise<DraftResult>) {
  let accepted = initial;
  let tail: Promise<void> = Promise.resolve();
  return (draft: string): Promise<void> => {
    const task = tail.then(async () => {
      if (draft === accepted?.draft) return;
      const result = await write({ nodeId, draft, ...(accepted ? {
        expectedDraft: accepted.draft, expectedRevision: accepted.docRevision,
      } : {}) });
      accepted = { draft: result.draft, docRevision: result.docRevision };
    });
    tail = task.catch(() => {});
    return task;
  };
}

/** Accept Host draft changes unless the canvas edited that same field since its submitted base. */
export function reconcileCanvasDrafts(base: FlowspaceDocument, local: FlowspaceDocument, host: FlowspaceDocument): FlowspaceDocument {
  if ((host.docRevision ?? 0) < (local.docRevision ?? 0)) return local;
  const before = new Map(base.nodes.map(node => [node.id, node])), incoming = new Map(host.nodes.map(node => [node.id, node]));
  let conflictingDraft = false;
  let changed = local.docRevision !== host.docRevision;
  const nodes = local.nodes.map(node => {
    const old = before.get(node.id), next = incoming.get(node.id);
    if (!old || !next) return node;
    if (node.flowType && node.flowType === next.flowType && old.flowType === next.flowType && deepEqual(old.config, node.config) &&
        (next.resolvedUi || old.resolvedUi || !deepEqual(old.config, next.config)) &&
        (!deepEqual(node.config, next.config) || !deepEqual(node.resolvedPorts, next.resolvedPorts) || !deepEqual(node.resolvedUi, next.resolvedUi))) {
      node = { ...node, config: next.config, resolvedPorts: next.resolvedPorts, resolvedUi: next.resolvedUi };
      changed = true;
    }
    if (node.draft === next.draft) return node;
    if (node.draft !== old.draft && (next.draft !== old.draft || (base.docRevision ?? 0) > (local.docRevision ?? 0))) {
      conflictingDraft = true;
      return node;
    }
    if (node.draft !== old.draft) return node;
    changed = true;
    return { ...node, draft: next.draft };
  });
  const docRevision = conflictingDraft ? local.docRevision : host.docRevision;
  return changed ? { ...local, docRevision, nodes } : local;
}

/** A rejected connection may have been rewired again while the Host was evaluating it. */
export function rollbackConnection(doc: FlowspaceDocument, rejected: FlowEdge, prior?: FlowEdge): FlowspaceDocument {
  const current = doc.edges.find(e => e.id === rejected.id);
  if (!current || current.source !== rejected.source || current.target !== rejected.target || current.kind !== rejected.kind ||
      current.sourcePort !== rejected.sourcePort || current.targetPort !== rejected.targetPort) return doc;
  return { ...doc, edges: doc.edges.flatMap(e => e.id !== rejected.id ? [e] : prior ? [prior] : []) };
}
