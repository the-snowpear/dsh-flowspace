import type { DirectorBatch, DirectorBatchSummary, MessageLink, FlowEdge, FlowNode, FlowspaceDocument } from "../types.ts";
import { mergePendingDirectorBatches } from "../core/documentPatch.ts";
import { shareSnapshotValue } from "./sceneModel.ts";

function revisionOf(element: FlowNode | FlowEdge | MessageLink): number {
  return element.directorRevision ?? 0;
}

/** Fold unseen director turns into a local canvas document and return one undo baseline per turn. */
export function receiveDirectorBatches(
  local: FlowspaceDocument,
  host: FlowspaceDocument,
  batches: DirectorBatchSummary[] = [],
  options: { preserveLocal?: boolean; base?: FlowspaceDocument } = {},
) {
  const history: FlowspaceDocument[] = [];
  const seen = local.directorRevision ?? 0;
  const revision = host.directorRevision ?? 0;
  if (revision <= seen) return { document: local, history };
  const unseen = batches
    .filter((batch) => batch.resultDirectorRevision > seen && batch.resultDirectorRevision <= revision)
    .sort((a, b) => a.resultDirectorRevision - b.resultDirectorRevision);
  const turns = new Map<string, DirectorBatchSummary[]>();
  for (const batch of unseen) (turns.get(batch.turnKey) ?? turns.set(batch.turnKey, []).get(batch.turnKey)!).push(batch);
  let document = local;
  for (const [turnKey, turnBatches] of turns) {
    const through = turnBatches.at(-1)!.resultDirectorRevision;
    history.push(document);
    const throughHost = {
      ...host,
      nodes: host.nodes.filter((node) => revisionOf(node) <= through || !node.directorRevision),
      edges: host.edges.filter((edge) => revisionOf(edge) <= through || !edge.directorRevision),
      ...(host.messageLinks ? { messageLinks: host.messageLinks.filter(link => revisionOf(link) <= through || !link.directorRevision) } : {}),
      directorRevision: through,
    };
    const mergeBatches = turnBatches.map((batch) => (batch as DirectorBatch).beforeNodes
      ? batch
      : { ...batch, beforeNodes: options.base?.nodes ?? [], beforeEdges: options.base?.edges ?? [], beforeMessageLinks: options.base?.messageLinks ?? [] });
    document = mergePendingDirectorBatches(document, throughHost, mergeBatches);
    // Keep the variable referenced so grouping remains explicit for callers debugging a mixed turn.
    void turnKey;
  }
  if (document.directorRevision !== revision) {
    if (!unseen.length) history.push(document);
    document = shareSnapshotValue(document, {
      ...document,
      nodes: options.preserveLocal ? document.nodes : host.nodes,
      edges: options.preserveLocal ? document.edges : host.edges,
      ...(document.messageLinks || host.messageLinks ? { messageLinks: options.preserveLocal ? document.messageLinks : host.messageLinks } : {}),
      directorRevision: revision,
    });
  }
  return { document, history };
}
