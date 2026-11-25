import assert from "node:assert/strict";
import test from "node:test";
import { emptyDocument, newNode } from "../src/core/document.ts";
import { classifyDocumentDiff, mergePendingDirectorBatches, parseDocumentPatchOps } from "../src/core/documentPatch.ts";
import { placeNewSubgraphInFreeSpace, arrangeCanvas } from "../src/core/layout.ts";
import { stripForFreshInstance, stripForPortableTemplate } from "../src/core/nodeFields.ts";
import { DirectorService } from "../src/host/directorService.ts";
import { createHostState } from "../src/host/state.ts";

test("director patch IDs are dollar-prefixed, unique, and required for edges", () => {
  assert.throws(() => parseDocumentPatchOps([{ op: "add_node", clientId: "node", kind: "note", title: "x" }]));
  assert.throws(() => parseDocumentPatchOps([{ op: "add_edge", source: "a", target: "b", kind: "reference" }]));
  assert.throws(() => parseDocumentPatchOps([
    { op: "add_node", clientId: "$same", kind: "note", title: "a" },
    { op: "add_edge", clientId: "$same", source: "$same", target: "$same", kind: "reference" },
  ]));
});

test("unseen director merge records created baselines and propagates deletes", () => {
  const base = emptyDocument();
  const existing = newNode("agent", 0, 0, "existing");
  base.nodes.push(existing);
  const local = structuredClone(base);
  const host = structuredClone(base);
  host.directorRevision = 2;
  const added = newNode("note", 300, 0, "added");
  added.directorRevision = 1;
  host.nodes.push(added);
  const batch1 = {
    id: "b1", at: 1, actorNodeId: "d", actorSessionId: "s", kind: "apply" as const,
    turnKey: "t", baseDocRevision: 0, resultDirectorRevision: 1, summary: "add", opsCount: 1,
    createdNodeIds: [added.id], updatedNodeIds: [], deletedNodeIds: [], createdEdgeIds: [], updatedEdgeIds: [], deletedEdgeIds: [],
    beforeNodes: [existing], beforeEdges: [], afterNodes: host.nodes, afterEdges: [], elementStatuses: { [added.id]: "applied" as const },
  };
  const host2 = structuredClone(host);
  host2.directorRevision = 2;
  host2.nodes = host2.nodes.filter((node) => node.id !== existing.id);
  const batch2 = {
    ...batch1, id: "b2", resultDirectorRevision: 2, createdNodeIds: [], deletedNodeIds: [existing.id],
    beforeNodes: host.nodes, afterNodes: host2.nodes, elementStatuses: { [existing.id]: "applied" as const },
  };
  const merged = mergePendingDirectorBatches(local, host2, [batch2, batch1]);
  assert.equal(merged.nodes.some((node) => node.id === added.id), true);
  assert.equal(merged.nodes.some((node) => node.id === existing.id), false);
});

test("layout includes satellite nodes and separates overlapping fresh subgraphs", () => {
  const doc = emptyDocument();
  const agent = newNode("agent", 0, 0, "agent");
  const display = newNode("display", 0, 0, "display");
  const board = newNode("board", 0, 0, "board");
  doc.nodes.push(agent, display, board);
  arrangeCanvas(doc);
  assert.equal(new Set(doc.nodes.map((node) => `${node.x}:${node.y}`)).size, 3);
  const after = structuredClone(doc);
  const fresh = [newNode("note", 0, 0, "a"), newNode("note", 0, 0, "b")];
  after.nodes.push(...fresh);
  placeNewSubgraphInFreeSpace(doc, after, fresh.map((node) => node.id));
  assert.equal(fresh[0].x === fresh[1].x && fresh[0].y === fresh[1].y, false);
});

test("portable and fresh instances strip control identity and disable triggers", () => {
  const node = newNode("flow", 0, 0, "trigger");
  node.flowType = "flowspace/trigger";
  node.canvasRole = "director";
  node.trustTier = "autonomous";
  node.canvasPolicy = { allowedActions: ["edit_full"] };
  node.agentAuthored = true;
  node.agentAuthoredApproved = "hash";
  node.authoredByDirectorNodeId = "director";
  node.directorRevision = 4;
  node.config = { enabled: true };
  stripForPortableTemplate(node);
  assert.equal(node.canvasRole, undefined);
  assert.equal(node.agentAuthored, undefined);
  assert.equal(node.trigger?.enabled, false);
  assert.equal(node.config?.enabled, undefined);
  const fresh = structuredClone(node);
  fresh.canvasRole = "operator";
  fresh.agentAuthored = true;
  stripForFreshInstance(fresh);
  assert.equal(fresh.canvasRole, undefined);
  assert.equal(fresh.agentAuthored, undefined);
});

test("protected completed run nodes are hard-blocked by director diff", () => {
  const before = emptyDocument();
  const director = newNode("agent", 0, 0, "director");
  director.canvasRole = "director";
  const target = newNode("agent", 320, 0, "target");
  target.authoredByDirectorNodeId = director.id;
  before.nodes.push(director, target);
  const after = structuredClone(before);
  after.nodes = after.nodes.filter((node) => node.id !== target.id);
  const diff = classifyDocumentDiff(before, after, director, new Set([target.id]), "add_only");
  assert.equal(diff.ok, false);
  assert.equal(diff.hardErrors.some((error) => error.code === "active_node_delete_forbidden"), true);
});

test("director revert batches carry complete element deltas and skip user-modified nodes", async () => {
  const state = createHostState();
  const director = newNode("agent", 0, 0, "director");
  director.canvasRole = "director";
  const created = newNode("note", 320, 0, "created");
  created.directorRevision = 1;
  state.doc.nodes.push(director, created);
  state.doc.directorRevision = 1;
  const before = structuredClone(state.doc);
  const batch = {
    id: "apply-1", at: 1, actorNodeId: director.id, actorSessionId: "session", kind: "apply" as const,
    turnKey: "turn-1", baseDocRevision: 0, resultDirectorRevision: 1, summary: "add", opsCount: 1,
    createdNodeIds: [created.id], updatedNodeIds: [], deletedNodeIds: [], createdEdgeIds: [], updatedEdgeIds: [], deletedEdgeIds: [],
    beforeNodes: [director], beforeEdges: [], afterNodes: before.nodes, afterEdges: [], elementStatuses: { [created.id]: "applied" as const },
  };
  state.directorBatches.push(batch);
  const service = new DirectorService({
    ctx: { tools: { register: () => () => undefined } } as never,
    state,
    publish: () => {},
    saveDocument: async (document) => structuredClone(document),
    transact: async (task) => task(),
  });
  const result = await service.revertDirectorBatch(batch.id);
  assert.deepEqual(result.revertedIds, [created.id]);
  const revert = state.directorBatches.at(-1)!;
  assert.deepEqual(revert.deletedNodeIds, [created.id]);
  assert.equal(revert.beforeNodes.some((node) => node.id === created.id), true);
  assert.equal(revert.afterNodes.some((node) => node.id === created.id), false);
  service.dispose();
});
