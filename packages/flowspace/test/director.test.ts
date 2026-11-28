import test, { type TestContext } from "node:test";
import { emptyDocument, newNode, newControlAgentNode, newEdge } from "../src/core/document.ts";
import assert from "node:assert/strict";
import { parseDocumentPatchOps, applyDocumentPatch, mergePendingDirectorBatches, classifyDocumentDiff, validateDocument } from "../src/core/documentPatch.ts";
import { receiveDirectorBatches } from "../src/client/directorHistory.ts";
import { configHash } from "../src/host/nodes/operations.ts";
import { createHostState } from "../src/host/state.ts";
import { DirectorService } from "../src/host/directorService.ts";
import { type FlowspaceDocument, type DirectorBatch, type MessageLink } from "../src/types.ts";
import { checkDocument } from "../src/host/storage.ts";

function directorDocument() {
  const doc = emptyDocument();
  const director = newNode("agent", 0, 0, "导演");
  director.canvasRole = "director";
  director.trustTier = "collaborate";
  doc.nodes.push(director);
  return { doc, director };
}

test("strict director patches resolve client IDs and board columns without losing cards", () => {
  const { doc, director } = directorDocument();
  const board = newNode("board", 120, 0, "看板");
  board.columns![0].cards.push({ id: "card-1", text: "保留" });
  doc.nodes.push(board);
  assert.throws(() => parseDocumentPatchOps([{ op: "add_node", clientId: "$x", kind: "note", title: "x", unknown: true }]));
  const result = applyDocumentPatch(doc, [
    { op: "add_node", clientId: "$a", kind: "agent", title: "研究", instruction: "收集资料" },
    { op: "add_node", clientId: "$b", kind: "agent", title: "撰写", instruction: "整理报告" },
    { op: "add_edge", clientId: "$wire", source: "$a", target: "$b", kind: "continuation" },
    { op: "add_board_column", nodeId: board.id, columnId: "review", name: "审核", role: "doing" },
    { op: "rename_board_column", nodeId: board.id, columnId: "review", name: "人工审核" },
  ], { actorNodeId: director.id, directorRevision: 1 });
  assert.equal(result.validation.ok, true);
  assert.equal(result.idMap.$a.length > 0, true);
  assert.equal(result.idMap.$wire.length > 0, true);
  const savedBoard = result.document.nodes.find((node) => node.id === board.id)!;
  assert.equal(savedBoard.columns!.find((column) => column.id === "review")!.name, "人工审核");
  assert.equal(savedBoard.columns!.some((column) => column.cards.some((card) => card.text === "保留")), true);
});

test("three-way merge marks only the conflicting element superseded", () => {
  const local = emptyDocument();
  const host = emptyDocument();
  host.directorRevision = 1;
  const a = newNode("note", 0, 0, "A");
  const b = newNode("note", 100, 0, "B");
  local.nodes = [{ ...a, text: "local" }, b];
  host.nodes = [{ ...a, text: "host" }, b];
  const batch = { id: "batch", resultDirectorRevision: 1, createdNodeIds: [], updatedNodeIds: [a.id, b.id], deletedNodeIds: [], createdEdgeIds: [], updatedEdgeIds: [], deletedEdgeIds: [], beforeNodes: [a, b], beforeEdges: [], elementStatuses: { [a.id]: "applied" as const, [b.id]: "applied" as const }, afterNodes: [{ ...a, text: "director" }, b], afterEdges: [] };
  const merged = mergePendingDirectorBatches(local, host, [batch]);
  assert.equal(merged.nodes.find(node => node.id === a.id)?.text, "local");
  assert.equal(batch.elementStatuses[a.id], "superseded");
  assert.equal(batch.elementStatuses[b.id], "applied");
});

test("director diff detects gate bypass from a confirm edge target and rejects widened control limits", () => {
  const before = emptyDocument();
  const director = newControlAgentNode("director", 0, 0);
  director.trustTier = "autonomous";
  director.canvasPolicy = { limits: { maxStartsPerTurn: 10 } };
  const manual = newNode("agent", 320, 0, "Manual");
  manual.runMode = "confirm";
  const gated = newNode("agent", 640, 0, "Gated");
  const source = newNode("agent", 320, 260, "Source");
  const gate = newEdge(manual.id, gated.id, "continuation");
  gate.trigger = "confirm";
  before.nodes = [director, manual, gated, source];
  before.edges = [gate];
  const after = structuredClone(before);
  const bypass = newEdge(source.id, gated.id, "continuation");
  after.edges.push(bypass);
  const controlled = structuredClone(source);
  controlled.canvasRole = "operator";
  controlled.canvasPolicy = { limits: { maxStartsPerTurn: 20 } };
  after.nodes = after.nodes.map((node) => node.id === source.id ? controlled : node);
  const diff = classifyDocumentDiff(before, after, director, new Set(), "full");
  assert.ok(diff.approvals.some((item) => item.code === "gate_bypass" && item.path?.includes(bypass.id)));
  assert.equal(diff.hardErrors.some((item) => item.code === "control_role_escalation"), true);
});

test("group-scoped director allows in-group edge edits but rejects nodes created or moved outside group", () => {
  const before = emptyDocument();
  const group = newNode("group", 0, 0, "Group");
  const director = newControlAgentNode("director", 0, 0);
  director.trustTier = "autonomous";
  director.parentId = group.id;
  director.canvasPolicy = { scope: { kind: "groups", ids: [group.id] } };
  const a = newNode("agent", 40, 40, "A");
  a.parentId = group.id;
  const b = newNode("agent", 280, 40, "B");
  b.parentId = group.id;
  const edge = newEdge(a.id, b.id, "continuation");
  before.nodes = [group, director, a, b];
  before.edges = [edge];

  const afterEdgeEdit = structuredClone(before);
  if (afterEdgeEdit.edges[0].kind === "continuation") afterEdgeEdit.edges[0].trigger = "confirm";
  assert.equal(classifyDocumentDiff(before, afterEdgeEdit, director, new Set(), "full").ok, true);

  const afterLooseCreate = applyDocumentPatch(before, [{ op: "add_node", clientId: "$loose", kind: "note", title: "Outside" }], { actorNodeId: director.id, directorRevision: 1 }).document;
  const looseDiff = classifyDocumentDiff(before, afterLooseCreate, director, new Set(), "full");
  assert.equal(looseDiff.ok, false);
  assert.equal(looseDiff.hardErrors.some((item) => item.code === "scope_exceeded"), true);

  const afterMovedOut = structuredClone(before);
  delete afterMovedOut.nodes.find((node) => node.id === b.id)!.parentId;
  const movedDiff = classifyDocumentDiff(before, afterMovedOut, director, new Set(), "full");
  assert.equal(movedDiff.ok, false);
  assert.equal(movedDiff.hardErrors.some((item) => item.code === "scope_exceeded"), true);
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

test("three-way director merge keeps user fields while adopting unseen additions", () => {
  const base = emptyDocument();
  const baseNode = newNode("agent", 0, 0, "本地");
  base.nodes.push(baseNode);
  const local = structuredClone(base);
  const localNode = local.nodes[0];
  localNode.instruction = "用户正在编辑";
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
  assert.equal(merged.nodes.find((node) => node.id === localNode.id)!.instruction, "用户正在编辑");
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

test("director focus is filtered to the actor scope and remains in host memory", () => {
  const state = createHostState();
  const director = newNode("agent", 0, 0, "Director");
  director.canvasRole = "director";
  director.trustTier = "observe";
  const visible = newNode("note", 40, 0, "Visible");
  const hidden = newNode("note", 80, 0, "Hidden");
  state.doc.nodes.push(director, visible, hidden);
  let publishes = 0;
  const ctx = { tools: { register: () => () => undefined } } as never;
  const service = new DirectorService({ ctx, state, publish: () => { publishes++; } });
  service.setFocus(director.id, {
    token: "focus-1",
    nodeIds: [visible.id, "missing"],
    viewport: { x: 0, y: 0, w: 320, h: 240 },
  });
  assert.deepEqual(state.directorFocus.get(director.id)?.nodeIds, [visible.id]);
  assert.equal(publishes, 0);
  service.dispose();
});

test("document validation collects endpoint errors and warnings in one pass", () => {
  const doc = emptyDocument();
  const agent = newNode("agent", 0, 0, "Empty");
  doc.nodes.push(agent);
  doc.edges.push({ ...newEdge(agent.id, "missing", "continuation"), id: "bad-edge" });
  const result = validateDocument(doc);
  assert.ok(result.errors.some((item) => item.code === "missing_endpoint"));
  assert.ok(result.warnings.some((item) => item.code === "empty_agent_task"));
  assert.ok(result.healthScore < 100);
});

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

test("reverting an isolated created node never deletes the batch's later modified or superseded edges", async t => {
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

test("later ordinary and independent message links retain their reused created endpoint", async t => {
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

test("unchanged batch edges and endpoints revert once while unrelated edges survive", async t => {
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

test("retargeted created edges preserve exact user edits and the endpoint they now use", async t => {
  const before = documents(), after = structuredClone(before); after.nodes.push(fresh()); after.edges.push(edge("owned", "a", "fresh"));
  const f = fixture(t, before, after); f.state.doc.edges[0].source = "b";
  const current = structuredClone(f.state.doc);
  const result = await f.service.revertDirectorBatch(f.batch.id);
  assert.deepEqual(result.revertedIds, []); assert.deepEqual(result.skippedIds.toSorted(), ["fresh", "owned"]);
  assert.deepEqual(f.state.doc, current); assert.equal(f.saves(), 0);
});

test("restoring deleted or updated edges skips missing old endpoints without deleting current connections", async t => {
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

test("deleted nodes restore before their normal and independent message connections", async t => {
  const before = documents(); before.nodes.push(fresh()); before.edges = [edge("deleted", "a", "fresh")];
  before.messageLinks = [message("deleted-message", "fresh", "b")];
  const after = structuredClone(before); after.nodes = after.nodes.filter(node => node.id !== "fresh"); after.edges = []; after.messageLinks = [];
  const f = fixture(t, before, after), result = await f.service.revertDirectorBatch(f.batch.id);
  assert.deepEqual(result.revertedIds.toSorted(), ["deleted", "deleted-message", "fresh"]);
  assert.ok(f.state.doc.nodes.some(node => node.id === "fresh"));
  assert.equal(f.state.doc.edges[0].target, "fresh"); assert.equal(f.state.doc.messageLinks![0].a.nodeId, "fresh");
});

test("revert requires a real creation delta even when batch metadata misclassifies an existing edge", async t => {
  const before = documents(); before.edges.push(edge("existing"));
  const after = structuredClone(before); after.nodes.push(fresh());
  const f = fixture(t, before, after); f.batch.createdEdgeIds.push("existing"); f.batch.elementStatuses.existing = "applied";
  const result = await f.service.revertDirectorBatch(f.batch.id);
  assert.deepEqual(result.revertedIds, ["fresh"]); assert.deepEqual(result.skippedIds, ["existing"]);
  assert.deepEqual(f.state.doc.edges, before.edges);
});

test("same-turn reversal restores edge updates before removing their original creation", async t => {
  const before = documents(), first = structuredClone(before); first.nodes.push(fresh()); first.edges.push(edge("owned", "a", "fresh"));
  const f = fixture(t, before, first), second = structuredClone(first); second.edges[0].mode = "session";
  f.state.directorBatches.push(batchBetween(first, second, "second", 2)); f.state.doc = structuredClone(second); f.state.doc.directorRevision = 2;
  const result = await f.service.revertDirectorTurn("turn");
  assert.deepEqual(result.revertedIds.toSorted(), ["fresh", "owned"]);
  assert.deepEqual(result.skippedIds, []); assert.equal(f.state.doc.nodes.some(node => node.id === "fresh"), false);
  assert.deepEqual(f.state.doc.edges, []); assert.equal(f.saves(), 1);
});

test("failed batch and turn reverts restore document, element statuses and audit without losing innocent links", async t => {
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

test("created nested groups revert in batch order while a reused child retains its ancestors", async t => {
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

test("missing old groups skip node restoration while safe edges still revert", async t => {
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

test("deleted child and group restore together even when child precedes its group", async t => {
  const before = documents(); before.nodes.push({ ...fresh(), parentId: "restore-group" }, { ...newNode("group", 0, 0), id: "restore-group" });
  before.edges = [edge("restore-edge", "a", "fresh")];
  const after = structuredClone(before); after.nodes = after.nodes.slice(0, 3); after.edges = [];
  const f = fixture(t, before, after), result = await f.service.revertDirectorBatch(f.batch.id);
  assert.deepEqual(result.revertedIds.toSorted(), ["fresh", "restore-edge", "restore-group"]);
  assert.doesNotThrow(() => checkDocument(f.state.doc));
});
