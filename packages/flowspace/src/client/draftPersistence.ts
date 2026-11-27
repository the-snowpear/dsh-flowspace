import type { DraftRequest, DraftResult, FlowspaceDocument } from "../types.ts";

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
    if (!old || !next || node.draft === next.draft) return node;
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
