import assert from "node:assert/strict";
import test from "node:test";
import { classifyDocumentDiff, applyDocumentPatch, mergePendingDirectorBatches, validateDocument } from "../src/core/documentPatch.ts";
import { emptyDocument, newControlAgentNode, newEdge, newNode } from "../src/core/document.ts";
import { remapNodeAgentPolicy } from "../src/core/nodeFields.ts";
import { DocumentService } from "../src/host/documentService.ts";
import { createHostState } from "../src/host/state.ts";
import { DirectorService } from "../src/host/directorService.ts";
import { resolveEffectivePolicy } from "../src/core/controlPolicy.ts";

test("full diff treats active edits as approval risks and discloses continuationPrompt and planMode", () => {
  const before = emptyDocument();
  const director = newControlAgentNode("director", 0, 0);
  const active = newNode("agent", 320, 0, "Active");
  active.task = "run";
  active.continuationPrompt = "continue downstream";
  active.planMode = true;
  before.nodes = [director, active];
  const after = structuredClone(before);
  after.nodes[1].planMode = false;
  const diff = classifyDocumentDiff(before, after, director, new Set([active.id]), "full");
  assert.equal(diff.ok, true);
  assert.ok(diff.approvals.some(item => item.code === "active_run_edit" && /continuationPrompt/.test(item.message)));
  assert.ok(diff.approvals.some(item => item.code === "disable_plan_mode"));
});

test("existing board columns can be added or renamed without replacing cards", () => {
  const doc = emptyDocument();
  const director = newControlAgentNode("director", 0, 0);
  const board = newNode("board", 300, 0, "Board");
  board.columns = [{ id: "todo", name: "Todo", cards: [{ id: "card", text: "Keep", createdAt: 1, updatedAt: 1 }] }];
  doc.nodes = [director, board];
  const result = applyDocumentPatch(doc, [
    { op: "add_board_column", nodeId: board.id, columnId: "done", name: "Done" },
    { op: "rename_board_column", nodeId: board.id, columnId: "todo", name: "Next" },
  ], { actorNodeId: director.id, directorRevision: 1 });
  const next = result.document.nodes.find(node => node.id === board.id)!;
  assert.equal(next.columns?.find(column => column.id === "todo")?.name, "Next");
  assert.equal(next.columns?.find(column => column.id === "todo")?.cards[0].text, "Keep");
  assert.equal(next.authoredByDirectorNodeId, undefined);
  assert.throws(() => applyDocumentPatch(doc, [{ op: "upsert_board_columns", nodeId: board.id, columns: [] }], { actorNodeId: director.id, directorRevision: 2 }), /upsert_board_columns/);
});

test("new elements carry director ownership while updates preserve existing ownership", () => {
  const doc = emptyDocument();
  const director = newControlAgentNode("director", 0, 0);
  const user = newNode("agent", 300, 0, "User");
  doc.nodes = [director, user];
  const created = applyDocumentPatch(doc, [{ op: "add_node", clientId: "$new", kind: "agent", title: "New" }], { actorNodeId: director.id, directorRevision: 1 });
  assert.equal(created.document.nodes.find(node => node.id === created.idMap.$new)?.authoredByDirectorNodeId, director.id);
  const updated = applyDocumentPatch(doc, [{ op: "update_node", nodeId: user.id, patch: { title: "Edited" } }], { actorNodeId: director.id, directorRevision: 2 });
  assert.equal(updated.document.nodes.find(node => node.id === user.id)?.authoredByDirectorNodeId, undefined);
});

test("agent policy IDs remap with copied nodes", () => {
  const node = newNode("flow", 0, 0, "Human");
  node.config = { agentPolicy: { mode: "allow", allowedNodeIds: ["old", "outside"] } };
  remapNodeAgentPolicy(node, new Map([["old", "new"]]));
  assert.deepEqual((node.config?.agentPolicy as { allowedNodeIds: string[] }).allowedNodeIds, ["new", "outside"]);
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

test("director diff approves control-role creation and trust or limit escalation", () => {
  const before = emptyDocument();
  const director = newControlAgentNode("director", 0, 0);
  director.trustTier = "autonomous";
  director.canvasPolicy = { limits: { maxStartsPerTurn: 50 } };
  const target = newControlAgentNode("operator", 320, 0);
  target.trustTier = "observe";
  target.authoredByDirectorNodeId = director.id;
  before.nodes = [director, target];
  const after = structuredClone(before);
  after.nodes.find((node) => node.id === target.id)!.trustTier = "autonomous";
  after.nodes.find((node) => node.id === target.id)!.canvasPolicy = { limits: { maxStartsPerTurn: 20 } };
  const created = newControlAgentNode("operator", 640, 0);
  after.nodes.push(created);
  const diff = classifyDocumentDiff(before, after, director, new Set(), "full");
  assert.equal(diff.ok, true);
  assert.ok(diff.approvals.some((item) => item.code === "control_role_change" && item.path?.includes(target.id)));
  assert.ok(diff.approvals.some((item) => item.code === "weaken_control_policy" && item.path?.includes(target.id)));
  assert.ok(diff.approvals.some((item) => item.code === "control_role_change" && item.path?.includes(created.id)));
});

test("director diff detects gate bypass from a confirm edge target and rejects widened control limits", () => {
  const before = emptyDocument();
  const director = newControlAgentNode("director", 0, 0);
  director.trustTier = "autonomous";
  director.canvasPolicy = { limits: { maxStartsPerTurn: 10 } };
  const manual = newNode("agent", 320, 0, "Manual");
  manual.participation = "manual";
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

test("validateDocument rejects preview upsert_board_columns for an existing board", () => {
  const doc = emptyDocument();
  const board = newNode("board", 0, 0, "Board");
  doc.nodes.push(board);
  const result = validateDocument(doc, { ops: [{ op: "upsert_board_columns", nodeId: board.id, columns: [] }] });
  assert.equal(result.ok, false);
  assert.equal(result.errors.some((item) => item.code === "board_columns_patch_forbidden"), true);
});

test("director save preserves the new revision and authored approval fields", async () => {
  const state = createHostState();
  const director = newControlAgentNode("director", 0, 0);
  const node = newNode("agent", 320, 0, "Authored");
  node.agentAuthored = true;
  node.agentAuthoredApproved = "old-approval";
  node.authoredByDirectorNodeId = director.id;
  node.directorRevision = 1;
  state.doc = { ...emptyDocument(), directorRevision: 1, nodes: [director, node], edges: [] };
  const table = () => ({ keys: () => [][Symbol.iterator](), put: async () => {}, delete: async () => {}, get: () => undefined, entries: () => [][Symbol.iterator]() });
  const service = new DocumentService({
    ctx: { logger: { warn() {} }, sessionController: { rename: async () => {} } } as never,
    domain: { table } as never,
    state,
    arena: { settle: async () => {} } as never,
    teamAssets: {} as never,
    teams: { isLead: () => false, ownsNode: () => true, sync: async () => {} } as never,
    runtime: { ensure: async () => "session" } as never,
    workspaceFs: { trackWorktree() {} } as never,
    getScheduler: () => ({}) as never,
    getContainers: () => ({ changes: () => [] }) as never,
    getDataFileWatch: () => ({ sync: async () => {} }) as never,
    getReferences: () => ({ syncLiveReferenceVersions() {}, invalidateFileFingerprints() {}, pruneToolRestrictions() {} }) as never,
    getIngestor: () => ({}) as never,
    publish: () => {},
  });
  const next = structuredClone(state.doc);
  next.directorRevision = 2;
  next.nodes.find((candidate) => candidate.id === node.id)!.title = "Updated";
  next.nodes.find((candidate) => candidate.id === node.id)!.agentAuthoredApproved = "new-approval";
  next.nodes.find((candidate) => candidate.id === node.id)!.directorRevision = 2;
  const saved = await service.saveDocument(next);
  const savedNode = saved.nodes.find((candidate) => candidate.id === node.id)!;
  assert.equal(savedNode.directorRevision, 2);
  assert.equal(savedNode.authoredByDirectorNodeId, director.id);
  assert.equal(savedNode.agentAuthoredApproved, "new-approval");
  service.dispose();
});

test("omitted trustTier defaults to collaborate and add_only rejects arrange_all", async () => {
  const actor = newControlAgentNode("director", 0, 0);
  delete actor.trustTier;
  assert.equal(resolveEffectivePolicy(actor).allowedActions.includes("edit_add"), true);
  assert.equal(resolveEffectivePolicy(actor).releaseHandling, "confirm");
  actor.sessionId = "director-session";
  actor.canvasPolicy = { allowedActions: ["edit_add"] };
  const state = createHostState();
  state.doc = { ...emptyDocument(), nodes: [actor], edges: [] };
  const service = new DirectorService({
    ctx: { tools: { register: () => () => undefined } } as never,
    state,
    publish: () => {},
    saveDocument: async (document) => structuredClone(document),
    transact: async (task) => task(),
  });
  await assert.rejects(
    () => service.applyChanges({ expectedRevision: 0, summary: "layout", layout: { mode: "arrange_all" }, ops: [] }, actor.sessionId!),
    /阶段 2.*arrange_all/,
  );
  service.dispose();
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
  afterEdgeEdit.edges[0].maxRounds = 5;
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
