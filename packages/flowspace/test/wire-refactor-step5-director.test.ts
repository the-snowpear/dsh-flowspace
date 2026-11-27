import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { emptyDocument, newEdge, newNode } from "../src/core/document.ts";
import { DirectorService } from "../src/host/directorService.ts";
import { createHostState } from "../src/host/state.ts";
import { checkDocument } from "../src/host/storage.ts";
import type { DirectorBatch, FlowspaceDocument, MessageLink } from "../src/types.ts";

function documents() {
  const before = emptyDocument();
  before.nodes = ["a", "b", "c"].map((id, index) => ({ ...newNode("agent", index * 500, 0, id), id }));
  return before;
}
function batchBetween(before: FlowspaceDocument, after: FlowspaceDocument, id = "batch", revision = 1): DirectorBatch {
  const delta = <T extends { id: string }>(before: T[], after: T[]) => ({
    created: after.filter(item => !before.some(old => old.id === item.id)).map(item => item.id),
    updated: after.filter(item => before.some(old => old.id === item.id && JSON.stringify(old) !== JSON.stringify(item))).map(item => item.id),
    deleted: before.filter(item => !after.some(next => next.id === item.id)).map(item => item.id),
  });
  const nodes = delta(before.nodes, after.nodes), edges = delta(before.edges, after.edges), links = delta(before.messageLinks ?? [], after.messageLinks ?? []);
  const all = [...nodes.created, ...nodes.updated, ...nodes.deleted, ...edges.created, ...edges.updated, ...edges.deleted, ...links.created, ...links.updated, ...links.deleted];
  return { id, at: revision, actorNodeId: "a", actorSessionId: "director", kind: "apply", turnKey: "turn", baseDocRevision: 0,
    resultDirectorRevision: revision, summary: id, opsCount: all.length,
    createdNodeIds: nodes.created, updatedNodeIds: nodes.updated, deletedNodeIds: nodes.deleted,
    createdEdgeIds: edges.created, updatedEdgeIds: edges.updated, deletedEdgeIds: edges.deleted,
    createdMessageLinkIds: links.created, updatedMessageLinkIds: links.updated, deletedMessageLinkIds: links.deleted,
    beforeNodes: structuredClone(before.nodes), afterNodes: structuredClone(after.nodes),
    beforeEdges: structuredClone(before.edges), afterEdges: structuredClone(after.edges),
    beforeMessageLinks: structuredClone(before.messageLinks ?? []), afterMessageLinks: structuredClone(after.messageLinks ?? []),
    elementStatuses: Object.fromEntries(all.map(id => [id, "applied"])) };
}
function fixture(t: TestContext, before: FlowspaceDocument, after: FlowspaceDocument) {
  const state = createHostState(), batch = batchBetween(before, after);
  state.doc = structuredClone(after); state.doc.directorRevision = 1; state.directorBatches.push(batch);
  let fail = false, saves = 0;
  const service = new DirectorService({ state, ctx: { tools: { register: () => () => {} } } as never, publish() {},
    transact: async work => work(), saveDocument: async document => {
      if (fail) throw new Error("persist failed");
      const ids = new Set(document.nodes.map(node => node.id));
      assert.ok(document.edges.every(edge => ids.has(edge.source) && ids.has(edge.target)), "revert never creates dangling normal edges");
      assert.ok(document.messageLinks?.every(link => ids.has(link.a.nodeId) && ids.has(link.b.nodeId)) ?? true, "revert never creates dangling message links");
      saves++; return structuredClone(document);
    } });
  t.after(() => service.dispose());
  return { state, batch, service, saves: () => saves, fail: () => { fail = true; } };
}
const fresh = () => ({ ...newNode("agent", 1500, 0, "fresh"), id: "fresh" });
const edge = (id: string, source = "a", target = "b") => ({ ...newEdge(source, target, "reference"), id });
const message = (id: string, a: string, b: string): MessageLink => ({ id, a: { nodeId: a, portId: "message" }, b: { nodeId: b, portId: "message" },
  direction: "both", enabled: true, delivery: { a: { whenBusy: "hold", whenIdle: "hold" }, b: { whenBusy: "hold", whenIdle: "hold" } }, limits: { maxHops: 8, perMinute: 20 } });

test("Step 5.4 reverting an isolated created node never deletes the batch's later modified or superseded edges", async t => {
  for (const status of ["applied", "user_modified", "superseded"] as const) {
    const before = documents(), after = structuredClone(before); after.nodes.push(fresh()); after.edges = [edge("owned")];
    const f = fixture(t, before, after); f.batch.elementStatuses.owned = status;
    f.state.doc.edges[0].mode = "session";
    const retained = structuredClone(f.state.doc.edges[0]);
    const result = await f.service.revertDirectorBatch(f.batch.id);
    assert.deepEqual(result.revertedIds, ["fresh"]); assert.deepEqual(result.skippedIds, ["owned"]);
    assert.deepEqual(f.state.doc.edges, [retained]); assert.equal(f.batch.elementStatuses.owned, status);
    assert.deepEqual(f.state.directorBatches.at(-1)?.deletedEdgeIds, []);
  }
});

test("Step 5.4 later ordinary and independent message links retain their reused created endpoint", async t => {
  for (const kind of ["normal", "message"] as const) {
    const before = documents(), after = structuredClone(before); after.nodes.push(fresh()); after.edges = [edge("owned", "a", "fresh")];
    const f = fixture(t, before, after);
    if (kind === "normal") f.state.doc.edges.push(edge("innocent", "fresh", "b"));
    else f.state.doc.messageLinks = [message("innocent", "fresh", "b")];
    const result = await f.service.revertDirectorBatch(f.batch.id);
    assert.deepEqual(result.revertedIds, ["owned"]); assert.deepEqual(result.skippedIds, ["fresh"]);
    assert.ok(f.state.doc.nodes.some(node => node.id === "fresh"));
    assert.equal(kind === "normal" ? f.state.doc.edges[0].id : f.state.doc.messageLinks![0].id, "innocent");
    assert.equal(f.batch.elementStatuses.fresh, "applied");
  }
});

test("Step 5.4 unchanged batch edges and endpoints revert once while unrelated edges survive", async t => {
  const before = documents(); before.edges = [edge("unrelated")];
  const after = structuredClone(before); after.nodes.push(fresh()); after.edges.push(edge("owned", "b", "fresh"));
  after.messageLinks = [message("owned-message", "c", "fresh")];
  const f = fixture(t, before, after);
  const first = await f.service.revertDirectorBatch(f.batch.id);
  assert.deepEqual(first.revertedIds.toSorted(), ["fresh", "owned", "owned-message"].sort());
  assert.deepEqual(f.state.doc.edges, before.edges); assert.deepEqual(f.state.doc.messageLinks, []);
  const second = await f.service.revertDirectorBatch(f.batch.id);
  assert.deepEqual(second.revertedIds, []); assert.equal(f.saves(), 1);
  assert.ok(Object.values(f.batch.elementStatuses).every(status => status === "reverted"));
});

test("Step 5.4 retargeted created edges preserve exact user edits and the endpoint they now use", async t => {
  const before = documents(), after = structuredClone(before); after.nodes.push(fresh()); after.edges.push(edge("owned", "a", "fresh"));
  const f = fixture(t, before, after); f.state.doc.edges[0].source = "b";
  const current = structuredClone(f.state.doc);
  const result = await f.service.revertDirectorBatch(f.batch.id);
  assert.deepEqual(result.revertedIds, []); assert.deepEqual(result.skippedIds.toSorted(), ["fresh", "owned"]);
  assert.deepEqual(f.state.doc, current); assert.equal(f.saves(), 0);
});

test("Step 5.4 restoring deleted or updated edges skips missing old endpoints without deleting current connections", async t => {
  const before = documents(); before.edges = [edge("changed"), edge("deleted", "b", "c")];
  const after = structuredClone(before); after.edges = [{ ...before.edges[0], source: "c" }];
  const f = fixture(t, before, after);
  f.state.doc.nodes = f.state.doc.nodes.filter(node => node.id !== "a" && node.id !== "b");
  f.state.doc.edges[0].target = "c"; // A user retarget also makes this element ineligible.
  const current = structuredClone(f.state.doc.edges);
  const result = await f.service.revertDirectorBatch(f.batch.id);
  assert.deepEqual(result.revertedIds, []); assert.deepEqual(result.skippedIds.toSorted(), ["changed", "deleted"]);
  assert.deepEqual(f.state.doc.edges, current); assert.equal(f.saves(), 0);
  // The unmodified after-value also cannot restore an old endpoint that is gone.
  f.state.doc.nodes.push(structuredClone(before.nodes.find(node => node.id === "b")!));
  f.state.doc.edges[0].target = "b";
  await f.service.revertDirectorBatch(f.batch.id);
  assert.equal(f.state.doc.edges.find(item => item.id === "changed")?.source, "c");
  assert.ok(f.state.doc.edges.some(item => item.id === "deleted"));
});

test("Step 5.4 deleted nodes restore before their normal and independent message connections", async t => {
  const before = documents(); before.nodes.push(fresh()); before.edges = [edge("deleted", "a", "fresh")];
  before.messageLinks = [message("deleted-message", "fresh", "b")];
  const after = structuredClone(before); after.nodes = after.nodes.filter(node => node.id !== "fresh"); after.edges = []; after.messageLinks = [];
  const f = fixture(t, before, after), result = await f.service.revertDirectorBatch(f.batch.id);
  assert.deepEqual(result.revertedIds.toSorted(), ["deleted", "deleted-message", "fresh"]);
  assert.ok(f.state.doc.nodes.some(node => node.id === "fresh"));
  assert.equal(f.state.doc.edges[0].target, "fresh"); assert.equal(f.state.doc.messageLinks![0].a.nodeId, "fresh");
});

test("Step 5.4 revert requires a real creation delta even when batch metadata misclassifies an existing edge", async t => {
  const before = documents(); before.edges.push(edge("existing"));
  const after = structuredClone(before); after.nodes.push(fresh());
  const f = fixture(t, before, after); f.batch.createdEdgeIds.push("existing"); f.batch.elementStatuses.existing = "applied";
  const result = await f.service.revertDirectorBatch(f.batch.id);
  assert.deepEqual(result.revertedIds, ["fresh"]); assert.deepEqual(result.skippedIds, ["existing"]);
  assert.deepEqual(f.state.doc.edges, before.edges);
});

test("Step 5.4 same-turn reversal restores edge updates before removing their original creation", async t => {
  const before = documents(), first = structuredClone(before); first.nodes.push(fresh()); first.edges.push(edge("owned", "a", "fresh"));
  const f = fixture(t, before, first), second = structuredClone(first); second.edges[0].mode = "session";
  f.state.directorBatches.push(batchBetween(first, second, "second", 2)); f.state.doc = structuredClone(second); f.state.doc.directorRevision = 2;
  const result = await f.service.revertDirectorTurn("turn");
  assert.deepEqual(result.revertedIds.toSorted(), ["fresh", "owned"]);
  assert.deepEqual(result.skippedIds, []); assert.equal(f.state.doc.nodes.some(node => node.id === "fresh"), false);
  assert.deepEqual(f.state.doc.edges, []); assert.equal(f.saves(), 1);
});

test("Step 5.4 failed batch and turn reverts restore document, element statuses and audit without losing innocent links", async t => {
  for (const wholeTurn of [false, true]) {
    const before = documents(); before.messageLinks = [message("innocent", "a", "b")];
    const after = structuredClone(before); after.nodes.push(fresh()); after.edges.push(edge("owned", "a", "fresh"));
    const f = fixture(t, before, after), current = structuredClone(f.state.doc), statuses = { ...f.batch.elementStatuses };
    f.fail();
    await assert.rejects(wholeTurn ? f.service.revertDirectorTurn("turn") : f.service.revertDirectorBatch(f.batch.id), /persist failed/);
    assert.deepEqual(f.state.doc, current); assert.deepEqual(f.batch.elementStatuses, statuses);
    assert.equal(f.state.directorBatches.length, 1); assert.deepEqual(f.state.controlAudit, []);
  }
});

test("Step 5.4 created nested groups revert in batch order while a reused child retains its ancestors", async t => {
  for (const reuse of [false, true]) {
    const before = documents(), after = structuredClone(before);
    const outer = { ...newNode("group", 0, 0), id: "outer" };
    const inner = { ...newNode("group", 0, 0), id: "inner", parentId: outer.id };
    const child = { ...fresh(), parentId: inner.id };
    after.nodes.push(outer, inner, child);
    const f = fixture(t, before, after);
    if (reuse) f.state.doc.edges.push(edge("later", "a", "fresh"));
    const result = await f.service.revertDirectorBatch(f.batch.id);
    assert.deepEqual(result.revertedIds.toSorted(), reuse ? [] : ["fresh", "inner", "outer"]);
    assert.deepEqual(result.skippedIds.toSorted(), reuse ? ["fresh", "inner", "outer"] : []);
    assert.equal(f.state.doc.nodes.length, reuse ? 6 : 3);
  }
});

test("Step 5.4 missing old groups skip node restoration while safe edges still revert", async t => {
  for (const removed of [false, true]) {
    const before = documents();
    before.nodes.push({ ...newNode("group", 0, 0), id: "old-group" }, { ...newNode("group", 1000, 0), id: "new-group" },
      { ...fresh(), parentId: "old-group" });
    const after = structuredClone(before);
    if (removed) after.nodes = after.nodes.filter(node => node.id !== "fresh");
    else after.nodes.find(node => node.id === "fresh")!.parentId = "new-group";
    after.edges = [edge("safe-owned")];
    const f = fixture(t, before, after);
    f.state.doc.nodes = f.state.doc.nodes.filter(node => node.id !== "old-group");
    const result = await f.service.revertDirectorBatch(f.batch.id);
    assert.deepEqual(result.revertedIds, ["safe-owned"]); assert.deepEqual(result.skippedIds, ["fresh"]);
    assert.equal(f.state.doc.nodes.find(node => node.id === "fresh")?.parentId, removed ? undefined : "new-group");
    assert.doesNotThrow(() => checkDocument(f.state.doc));
  }
});

test("Step 5.4 deleted child and group restore together even when child precedes its group", async t => {
  const before = documents(); before.nodes.push({ ...fresh(), parentId: "restore-group" }, { ...newNode("group", 0, 0), id: "restore-group" });
  before.edges = [edge("restore-edge", "a", "fresh")];
  const after = structuredClone(before); after.nodes = after.nodes.slice(0, 3); after.edges = [];
  const f = fixture(t, before, after), result = await f.service.revertDirectorBatch(f.batch.id);
  assert.deepEqual(result.revertedIds.toSorted(), ["fresh", "restore-edge", "restore-group"]);
  assert.doesNotThrow(() => checkDocument(f.state.doc));
});
