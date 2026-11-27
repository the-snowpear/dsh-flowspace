import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { emptyDocument, newNode } from "../src/core/document.ts";
import { Scheduler } from "../src/core/scheduler.ts";
import { DocumentService } from "../src/host/documentService.ts";
import { createHostState, MAX_CONTROL_AUDIT } from "../src/host/state.ts";
import { createDraftPersistence, reconcileCanvasDrafts } from "../src/client/draftPersistence.ts";
import type { CanvasWatchRecord, ControlAuditEntry, DirectorBatch, DraftRequest, DraftResult, FlowspaceDocument } from "../src/types.ts";

function table() {
  const rows = new Map<string, unknown>();
  const calls: { kind: "put" | "delete"; id: string }[] = [];
  let failPut = false, failDelete = false;
  let onPut: (() => Promise<void>) | undefined;
  return { rows, calls, get: (id: string) => rows.get(id), keys: () => rows.keys(), entries: () => rows.entries(),
    put: async (id: string, value: unknown) => {
      calls.push({ kind: "put", id });
      if (failPut) { failPut = false; throw Error("put failed"); }
      await onPut?.(); rows.set(id, structuredClone(value));
    },
    delete: async (id: string) => {
      calls.push({ kind: "delete", id });
      if (failDelete) { failDelete = false; throw Error("delete failed"); }
      rows.delete(id);
    },
    rejectPut: () => { failPut = true; }, rejectDelete: () => { failDelete = true; },
    interceptPut: (callback: (() => Promise<void>) | undefined) => { onPut = callback; },
  };
}
function batch(id: string): DirectorBatch {
  return { id, kind: "apply", at: 1, actorNodeId: "director", actorSessionId: "director-session", turnKey: "turn", baseDocRevision: 0,
    resultDirectorRevision: 1, summary: id, opsCount: 1, createdNodeIds: [], updatedNodeIds: [], deletedNodeIds: [], createdEdgeIds: [],
    updatedEdgeIds: [], deletedEdgeIds: [], beforeNodes: [], beforeEdges: [], afterNodes: [], afterEdges: [], elementStatuses: {} };
}
function audit(id: string): ControlAuditEntry {
  return { id, at: 1, actorNodeId: "actor", actorSessionId: "session", actorRole: "operator", tool: "inspect", targetIds: [], summary: id, ok: true };
}
function watch(id: string): CanvasWatchRecord {
  return { id, watcherRunId: "run", watcherStepId: "step", watcherNodeId: "agent", watcherSessionId: "session", targetRunIds: [],
    mode: "any", terminalEvents: [], edgeEvents: [], cursors: {}, state: "active", createdAt: 1, deadlineAt: 20000, deliveryAttempt: 0 };
}
function fixture(t: TestContext, seeded = false) {
  const state = createHostState();
  const a = { ...newNode("agent", 0, 0, "Agent A"), id: "a", task: "First task", draft: "first" },
    b = { ...newNode("agent", 400, 0, "Agent B"), id: "b", task: "Second task", draft: "second" };
  state.doc = { ...emptyDocument(), docRevision: 3, nodes: [a, b] };
  if (seeded) { state.directorBatches = [batch("batch")]; state.controlAudit = [audit("audit")]; state.watches = [watch("watch")]; }
  const tables = Object.fromEntries(["documents", "templates", "snapshots", "runs", "director_batches", "control_audit", "watches"].map(name => [name, table()]));
  tables.documents.rows.set("main", structuredClone(state.doc));
  for (const [name, rows] of [["director_batches", state.directorBatches], ["control_audit", state.controlAudit], ["watches", state.watches]] as const)
    for (const row of rows) tables[name].rows.set(row.id, structuredClone(row));
  let publishes = 0;
  const scheduler = new Scheduler({} as never, { document: () => state.doc, changed: async () => {}, bound: async () => {}, submitted: async () => {} }, state.runs);
  const service = new DocumentService({ state, domain: { table: (name: string) => tables[name] } as never,
    ctx: { logger: { warn() {} }, sessionController: { rename: async () => {} } } as never,
    arena: { settle: async () => {} } as never, teams: { isLead: () => false, ownsNode: () => true, sync: async () => {} } as never,
    teamAssets: {} as never, runtime: {} as never, workspaceFs: { trackWorktree() {} } as never,
    getScheduler: () => scheduler, getContainers: () => ({ changes: () => [] }) as never,
    getDataFileWatch: () => ({ sync: async () => {} }) as never,
    getReferences: () => ({ syncLiveReferenceVersions() {}, invalidateFileFingerprints() {}, pruneToolRestrictions() {} }) as never,
    getIngestor: () => ({}) as never, publish: () => { publishes++; },
  });
  t.after(async () => { service.dispose(); await scheduler.dispose(); });
  const persisted = () => tables.documents.rows.get("main") as FlowspaceDocument;
  return { state, service, scheduler, tables, a, b, persisted, publishes: () => publishes };
}
const deferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
};

test("Step 5 persist seeds and incrementally writes/deletes only changed director, audit and watch rows", async t => {
  const f = fixture(t, true), names = ["director_batches", "control_audit", "watches"];
  await f.service.persist(); await f.service.persist();
  for (const name of names) assert.deepEqual(f.tables[name].calls, []);
  f.state.directorBatches[0].summary = "Updated director"; await f.service.persist();
  assert.deepEqual(f.tables.director_batches.calls, [{ kind: "put", id: "batch" }]);
  assert.deepEqual(f.tables.control_audit.calls, []); assert.deepEqual(f.tables.watches.calls, []);
  f.state.controlAudit[0].ok = false; f.state.watches[0].deliveryAttempt = 1; await f.service.persist();
  assert.deepEqual(f.tables.control_audit.calls, [{ kind: "put", id: "audit" }]);
  assert.deepEqual(f.tables.watches.calls, [{ kind: "put", id: "watch" }]);
  f.state.directorBatches.push(batch("new-batch")); f.state.controlAudit.push(audit("new-audit")); f.state.watches.push(watch("new-watch"));
  await f.service.persist();
  for (const name of names) assert.equal(f.tables[name].calls.length, 2);
  f.state.directorBatches.shift(); f.state.controlAudit.shift(); f.state.watches.shift(); await f.service.persist();
  for (const [name, id] of [["director_batches", "batch"], ["control_audit", "audit"], ["watches", "watch"]]) {
    assert.deepEqual(f.tables[name].calls.at(-1), { kind: "delete", id }); assert.equal(f.tables[name].rows.has(id), false);
  }
  await f.service.persist(); for (const name of names) assert.equal(f.tables[name].calls.length, 3);
});

test("Step 5 incremental caches retry failed puts/deletes and respect director/audit retention", async t => {
  const f = fixture(t, true);
  for (const [name, change] of [["director_batches", () => { f.state.directorBatches[0].summary += " changed"; }],
    ["control_audit", () => { f.state.controlAudit[0].summary += " changed"; }], ["watches", () => { f.state.watches[0].deliveryAttempt++; }]] as const) {
    change(); f.tables[name].rejectPut(); await assert.rejects(f.service.persist(), /put failed/);
    await f.service.persist(); assert.equal(f.tables[name].calls.filter(call => call.kind === "put").length, 2);
    await f.service.persist(); assert.equal(f.tables[name].calls.filter(call => call.kind === "put").length, 2);
  }
  f.state.watches = []; f.tables.watches.rejectDelete(); await assert.rejects(f.service.persist(), /delete failed/);
  await f.service.persist(); assert.equal(f.tables.watches.rows.size, 0);
  assert.equal(f.tables.watches.calls.filter(call => call.kind === "delete").length, 2);
  f.state.directorBatches = Array.from({ length: 101 }, (_, i) => batch(`b${i}`));
  f.state.controlAudit = Array.from({ length: MAX_CONTROL_AUDIT + 1 }, (_, i) => audit(`a${i}`));
  await f.service.persist(); assert.equal(f.tables.director_batches.rows.size, 100);
  assert.equal(f.tables.control_audit.rows.size, MAX_CONTROL_AUDIT);
  assert.equal(f.tables.director_batches.rows.has("b0"), false); assert.equal(f.tables.control_audit.rows.has("a0"), false);
  const counts = [f.tables.director_batches.calls.length, f.tables.control_audit.calls.length];
  await f.service.persist(); assert.deepEqual([f.tables.director_batches.calls.length, f.tables.control_audit.calls.length], counts);
});

test("Step 5 draft uses node-scoped CAS, advances revisions and keeps old sequential callers working", async t => {
  const f = fixture(t);
  const first = await f.service.draft({ nodeId: "a", draft: "stream one", expectedRevision: 3, expectedDraft: "first" });
  assert.equal(first.draft, "stream one"); assert.ok(first.docRevision > 3); assert.equal(first.draftRevision, first.docRevision);
  assert.equal(f.state.elementRevs.nodes.get("a"), 3); assert.equal(f.state.draftRevs.get("a"), first.draftRevision);
  assert.equal(f.persisted().nodes[0].draft, "stream one");
  await assert.rejects(f.service.draft({ nodeId: "a", draft: "stale", expectedRevision: 3 }), /草稿已由其他操作更新/);
  await assert.rejects(f.service.draft({ nodeId: "a", draft: "stale", expectedDraft: "first" }), /草稿已由其他操作更新/);
  const other = await f.service.draft({ nodeId: "b", draft: "other node", expectedRevision: 3 });
  assert.ok(other.docRevision > first.docRevision);
  const next = await f.service.draft({ nodeId: "a", draft: "stream two", expectedRevision: first.docRevision, expectedDraft: first.draft });
  assert.ok(next.docRevision > other.docRevision);
  const count = f.tables.documents.calls.length;
  const duplicate = await f.service.draft({ nodeId: "a", draft: "stream two", expectedRevision: 0, expectedDraft: "first" });
  assert.equal(duplicate.docRevision, next.docRevision); assert.equal(f.tables.documents.calls.length, count);
  await f.service.draft({ nodeId: "a", draft: "legacy sequential" });
  assert.equal(f.persisted().nodes[0].draft, "legacy sequential");
});

test("Step 5 real Scheduler queue preserves newer drafts against stale canvas saves and legacy queued drafts", async t => {
  const f = fixture(t), stale = structuredClone(f.state.doc);
  stale.nodes[0].x = 96;
  const gate = deferred(), entered = deferred();
  const barrier = f.scheduler.transact(async () => { entered.resolve(); await gate.promise; });
  await entered.promise;
  const write = f.service.draft({ nodeId: "a", draft: "latest native input", expectedDraft: "first" });
  const layout = f.service.save(stale);
  const legacy = f.service.draft({ nodeId: "a", draft: "legacy stale input" });
  const rejected = assert.rejects(legacy, /草稿已由其他操作更新/);
  gate.resolve(); await barrier; await write; const accepted = await layout; await rejected;
  assert.equal(accepted.nodes[0].x, 96); assert.equal(accepted.nodes[0].draft, "latest native input");
  assert.equal(f.persisted().nodes[0].draft, "latest native input");
  const outgoing = structuredClone(f.state.doc); outgoing.nodes[0].draft = "full save change";
  const save = f.service.save(outgoing);
  const oldDraft = f.service.draft({ nodeId: "a", draft: "previous editor state", expectedDraft: "latest native input" });
  const rejects = assert.rejects(oldDraft, /草稿已由其他操作更新/);
  await save; await rejects; assert.equal(f.persisted().nodes[0].draft, "full save change");
});

test("Step 5 draft document-write failure restores document/revision state and retry commits once", async t => {
  const f = fixture(t), before = structuredClone(f.state.doc), revisions = [...f.state.draftRevs];
  f.tables.documents.rejectPut();
  await assert.rejects(f.service.draft({ nodeId: "a", draft: "retry safely", expectedDraft: "first" }), /put failed/);
  assert.deepEqual(f.state.doc, before); assert.deepEqual([...f.state.draftRevs], revisions);
  assert.deepEqual(f.persisted(), before); assert.equal(f.publishes(), 0);
  const saved = await f.service.draft({ nodeId: "a", draft: "retry safely", expectedDraft: "first" });
  assert.equal(saved.docRevision, 4); assert.equal(f.persisted().nodes[0].draft, "retry safely"); assert.equal(f.publishes(), 1);
});

test("Step 5 an auxiliary-table failure never rolls back an already committed draft and retries idempotently", async t => {
  const f = fixture(t, true); f.state.watches[0].deliveryAttempt = 2; f.tables.watches.rejectPut();
  await assert.rejects(f.service.draft({ nodeId: "a", draft: "committed", expectedDraft: "first" }), /put failed/);
  assert.equal(f.state.doc.nodes[0].draft, "committed"); assert.equal(f.persisted().nodes[0].draft, "committed");
  const revision = f.state.doc.docRevision, writes = f.tables.documents.calls.length;
  const accepted = await f.service.draft({ nodeId: "a", draft: "committed", expectedDraft: "first" });
  assert.equal(accepted.docRevision, revision); assert.equal(f.tables.documents.calls.length, writes);
  assert.equal((f.tables.watches.rows.get("watch") as CanvasWatchRecord).deliveryAttempt, 2);
});

test("Step 5 deferred persistence waits for the Scheduler transaction before touching storage", async t => {
  const f = fixture(t), gate = deferred(), entered = deferred();
  const blocker = f.scheduler.transact(async () => { entered.resolve(); await gate.promise; }); await entered.promise;
  f.state.doc.nodes[0].draft = "deferred"; f.service.schedulePersist();
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(f.tables.documents.calls.length, 0);
  gate.resolve(); await blocker; await f.scheduler.transact(async () => {});
  assert.equal(f.tables.documents.calls.length, 1); assert.equal(f.persisted().nodes[0].draft, "deferred");
});

test("Step 5 streaming draft saves serialize against acknowledgements even before any snapshot arrives", async () => {
  const gate = deferred<DraftResult>(), sent: DraftRequest[] = [];
  const persist = createDraftPersistence("a", { draft: "base", docRevision: 3 }, async request => {
    sent.push(request);
    return sent.length === 1 ? gate.promise : { draft: request.draft, docRevision: 5, draftRevision: 5 };
  });
  const first = persist("one"), second = persist("two"), duplicate = persist("two");
  await Promise.resolve(); assert.equal(sent.length, 1);
  gate.resolve({ draft: "one", docRevision: 4, draftRevision: 4 });
  await Promise.all([first, second, duplicate]);
  assert.deepEqual(sent, [{ nodeId: "a", draft: "one", expectedRevision: 3, expectedDraft: "base" },
    { nodeId: "a", draft: "two", expectedRevision: 4, expectedDraft: "one" }]);
});

test("Step 5 failed editor writes retain their expected base and never silently retry as a blind overwrite", async () => {
  const sent: DraftRequest[] = [];
  const persist = createDraftPersistence("a", { draft: "base", docRevision: 3 }, async request => {
    sent.push(request); if (sent.length === 1) throw Error("draft conflict");
    return { draft: request.draft, docRevision: 4, draftRevision: 4 };
  });
  await assert.rejects(persist("new"), /draft conflict/); await persist("new");
  assert.deepEqual(sent[0], sent[1]); assert.equal(sent[1].expectedDraft, "base");
});

test("Step 5 canvas acknowledgement merges current drafts and revision without overwriting newer local edits", () => {
  const base = { ...emptyDocument(), docRevision: 3, nodes: [{ ...newNode("agent", 0, 0, "Agent"), id: "a", draft: "base" }] };
  const host = structuredClone(base); host.docRevision = 4; host.nodes[0].draft = "Host latest";
  const local = structuredClone(base); local.nodes[0].x = 120;
  const accepted = reconcileCanvasDrafts(base, local, host);
  assert.equal(accepted.docRevision, 4); assert.equal(accepted.nodes[0].x, 120); assert.equal(accepted.nodes[0].draft, "Host latest");
  local.nodes[0].draft = "typed after submission";
  const concurrent = reconcileCanvasDrafts(base, local, host);
  assert.equal(concurrent.nodes[0].draft, "typed after submission"); assert.equal(concurrent.docRevision, 3);
  const repeated = reconcileCanvasDrafts(host, concurrent, { ...host, docRevision: 5 });
  assert.equal(repeated.nodes[0].draft, "typed after submission"); assert.equal(repeated.docRevision, 3, "a second snapshot cannot erase the unresolved draft base");
  assert.equal(reconcileCanvasDrafts(host, accepted, base), accepted, "older snapshots cannot move revisions backwards");
  assert.equal(base.nodes[0].draft, "base"); assert.equal(host.nodes[0].x, 0);
});

test("Step 5 rapid native submit/clear/new input keeps the empty acknowledgement before the next draft", async t => {
  const f = fixture(t);
  const persist = createDraftPersistence("a", { draft: "first", docRevision: 3 }, request => f.service.draft(request));
  await persist("submitted prompt");
  await f.scheduler.transact(async () => { f.state.doc.nodes[0].draft = ""; await f.service.persist(); });
  const clear = persist(""), next = persist("next prompt before snapshot"), latest = persist("next prompt complete");
  await Promise.all([clear, next, latest]);
  assert.equal(f.persisted().nodes[0].draft, "next prompt complete");
  assert.equal(f.state.draftRevs.get("a"), f.state.doc.docRevision);
});

test("Step 5 save acknowledgements preserve concurrent local text without granting a conflicting draft a fresh base", () => {
  const base = { ...emptyDocument(), docRevision: 1, nodes: [{ ...newNode("agent", 0, 0, "A"), id: "a", draft: "base" }] };
  const sent = structuredClone(base); sent.nodes[0].x = 50;
  const local = structuredClone(sent); local.nodes[0].draft = "typed in flight";
  const accepted = structuredClone(sent); accepted.docRevision = 2;
  const normal = reconcileCanvasDrafts(sent, local, accepted);
  assert.equal(normal.docRevision, 2); assert.equal(normal.nodes[0].draft, "typed in flight");
  accepted.nodes[0].draft = "another editor";
  const conflict = reconcileCanvasDrafts(sent, local, accepted);
  assert.equal(conflict.docRevision, 1); assert.equal(conflict.nodes[0].draft, "typed in flight");
});
