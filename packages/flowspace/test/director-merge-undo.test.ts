import assert from "node:assert/strict";
import test from "node:test";
import { emptyDocument, newNode } from "../src/core/document.ts";
import { mergePendingDirectorBatches } from "../src/core/documentPatch.ts";
import { receiveDirectorBatches } from "../src/client/directorHistory.ts";
import { configHash } from "../src/host/nodes/operations.ts";

test("three-way director merge keeps user fields while adopting unseen additions", () => {
  const base = emptyDocument();
  const baseNode = newNode("agent", 0, 0, "本地");
  base.nodes.push(baseNode);
  const local = structuredClone(base);
  const localNode = local.nodes[0];
  localNode.task = "用户正在编辑";
  localNode.title = "用户标题";
  const host = structuredClone(base);
  host.directorRevision = 1;
  host.docRevision = 2;
  const added = newNode("note", 320, 0, "导演新增");
  added.directorRevision = 1;
  host.nodes.push(added);
  const hostEdited = host.nodes.find((node) => node.id === localNode.id)!;
  hostEdited.title = "导演标题";
  const batch = {
    id: "batch-1",
    at: 1,
    actorNodeId: "director",
    actorSessionId: "session",
    kind: "apply" as const,
    turnKey: "turn-1",
    baseDocRevision: 0,
    resultDirectorRevision: 1,
    summary: "增补",
    opsCount: 1,
    createdNodeIds: [added.id],
    updatedNodeIds: [localNode.id],
    deletedNodeIds: [],
    createdEdgeIds: [],
    updatedEdgeIds: [],
    deletedEdgeIds: [],
    beforeNodes: [baseNode],
    beforeEdges: [],
    afterNodes: host.nodes,
    afterEdges: [],
    elementStatuses: { [added.id]: "applied" as const, [localNode.id]: "applied" as const },
  };
  const merged = mergePendingDirectorBatches(local, host, [batch], [batch]);
  assert.equal(merged.nodes.some((node) => node.id === added.id), true);
  assert.equal(merged.nodes.find((node) => node.id === localNode.id)!.task, "用户正在编辑");
  assert.equal(batch.elementStatuses[localNode.id], "superseded");
});

test("director history records one undo baseline per turn and hashes configs deterministically", () => {
  const local = emptyDocument();
  const host = emptyDocument();
  const node = newNode("note", 0, 0, "新增");
  node.directorRevision = 1;
  host.nodes.push(node);
  host.directorRevision = 1;
  const batch = {
    id: "batch-1", at: 1, actorNodeId: "director", actorSessionId: "session", kind: "apply" as const,
    turnKey: "turn-1", baseDocRevision: 0, resultDirectorRevision: 1, summary: "新增", opsCount: 1,
    createdNodeIds: [node.id], updatedNodeIds: [], deletedNodeIds: [], createdEdgeIds: [], updatedEdgeIds: [], deletedEdgeIds: [],
    elementStatuses: { [node.id]: "applied" as const },
  };
  const received = receiveDirectorBatches(local, host, [batch]);
  assert.equal(received.history.length, 1);
  assert.equal(received.document.nodes[0].id, node.id);
  assert.equal(configHash({ b: 2, a: 1 }), configHash({ a: 1, b: 2 }));
});
