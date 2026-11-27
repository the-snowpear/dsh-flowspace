import assert from "node:assert/strict";
import test from "node:test";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { migrateDocument } from "../src/core/migrate.ts";
import { canConnect } from "../src/core/connect.ts";
import { EventRouter, isNativeEventSubscribed } from "../src/core/eventRouter.ts";
import { Scheduler } from "../src/core/scheduler.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { documentSchema, checkDocument } from "../src/host/storage.ts";
import { ContainerStore } from "../src/host/containers.ts";
import { triggerConfig } from "../src/core/nodes/interactions.ts";
import { registerPackManifest } from "../src/core/nodes/catalog.ts";
import { TriggerRuntime, triggerRecordKey, triggerRecordSchema, triggerDay } from "../src/host/triggerRuntime.ts";
import { triggerFixture, memoryTable } from "./trigger-fixture.ts";
import type { ContainerChange, FlowNode, FlowspaceRun, RunStep } from "../src/types.ts";

function runOf(nodes: FlowNode[]): FlowspaceRun {
  return { id: "same-run", title: "Run", origin: "canvas", state: "running", createdAt: 1, scope: null,
    roots: [nodes[0].id], participants: nodes.map(node => node.id), graph: { nodes, edges: [] }, tokens: [], notes: [], steps: [] };
}
function stepOf(node: FlowNode): RunStep {
  return { id: "source-step", nodeId: node.id, requestId: "request", state: "running", iteration: 1, createdAt: 1, task: "", sources: [] };
}

test("Step 4 out-of-run and missing-run variable events never create a Run, even with automatic triggers enabled", async () => {
  const source = newFlowNode("flowspace/variable", 0, 0), target = newFlowNode("flowspace/notice", 400, 0);
  const edge = { ...newEdge(source.id, target.id, "event"), event: { kinds: ["container" as const] } };
  const doc = { ...emptyDocument(), nodes: [source, target], edges: [edge] }; doc.settings.automaticTriggers = true;
  const scheduler = new Scheduler({} as never, { document: () => doc, changed: async () => {} } as never);
  await scheduler.variableChanged(source.id, "42"); await scheduler.variableChanged(source.id, "43", "removed-run");
  assert.deepEqual(scheduler.runs, []);
});

test("Step 4 variable events use only frozen event topology and remain in their owning Run", async () => {
  const source = newFlowNode("flowspace/variable", 0, 0), target = newNode("note", 400, 0);
  const edge = { ...newEdge(source.id, target.id, "event"), event: { kinds: ["container" as const] } };
  const run = runOf([source, target]); run.graph.edges = [edge];
  const doc = { ...emptyDocument(), nodes: [source, target], edges: [] };
  const scheduler = new Scheduler({} as never, { document: () => doc, changed: async () => {} } as never, [run]);
  await scheduler.variableChanged(source.id, "{\"value\":42}", run.id);
  assert.equal(scheduler.runs.length, 1); assert.equal(run.events?.[0].nodeId, source.id);
  assert.equal(run.events?.[0].summary, '{"value":42}'); assert.equal(run.tokens[0].edgeId, edge.id);
});

test("Step 4 old mode migrates effective kinds idempotently through document/template/snapshot graphs", () => {
  const a = newNode("agent", 0, 0), b = newNode("note", 300, 0), kinds = ["done", "error", "running", "container", "output", "tool", "usage"] as const;
  const edges = (["end", "change", "continuous"] as const).map(mode => ({ ...newEdge(a.id, b.id, "event"), event: { mode, kinds: [...kinds] } }));
  const doc = { ...emptyDocument(), nodes: [a, b], edges, templates: [{ id: "tpl", nodes: [a, b], edges: structuredClone(edges) }], snapshots: [{ id: "snap", nodes: [a, b], edges: structuredClone(edges) }] } as any;
  migrateDocument(doc); const once = structuredClone(doc); migrateDocument(doc); assert.deepEqual(doc, once);
  for (const graph of [doc, ...doc.templates, ...doc.snapshots]) {
    assert.deepEqual(graph.edges.map((edge: any) => edge.event.kinds), [["done", "error"], ["done", "error", "running", "container"], ["output", "tool", "usage"]]);
    assert.ok(graph.edges.every((edge: any) => !Object.hasOwn(edge.event, "mode")));
  }
});

test("Step 4 mode-free mixed subscriptions validate, with streaming restricted to non-model targets and cooldown", () => {
  const source = newNode("agent", 0, 0), target = newNode("note", 400, 0);
  const edge = { ...newEdge(source.id, target.id, "event"), event: { kinds: ["done", "output"] as ("done" | "output")[], cooldownMs: 1000 } };
  const doc = { ...emptyDocument(), nodes: [source, target], edges: [edge] };
  assert.equal(documentSchema.safeParse(doc).success, true); assert.deepEqual(checkDocument(doc), []);
  assert.deepEqual(canConnect({ ...edge, source, target: newNode("agent", 0, 0) }), { ok: false, reason: "flow_evt_model" });
  edge.event.cooldownMs = 0;
  assert.throws(() => checkDocument(doc), /冷却/);
});

test("Step 4 EventRouter batches streaming kinds without mode and bypasses Flow targets at send and delivery", async () => {
  const source = newNode("agent", 0, 0), target = newFlowNode("flowspace/notice", 400, 0), run = runOf([source, target]), step = stepOf(source);
  run.steps = [step]; const edge = { ...newEdge(source.id, target.id, "event"), event: { kinds: ["output" as const], cooldownMs: 1000 } }; run.graph.edges = [edge];
  const delivered: string[] = []; const router = new EventRouter({ runtime: {}, store: { changed: async () => {} }, schedule() {}, armDelay() {}, advance: async () => {}, settle() {}, enqueueEventTarget: async (_run, id) => { delivered.push(id); } } as never);
  assert.equal(isNativeEventSubscribed({ run, step }, "output"), true);
  await router.recordStatus(run, step, "output", "first"); await router.recordStatus(run, step, "output", "second");
  assert.equal(run.tokens.length, 1); assert.equal(run.pendingEvents?.[0].content, "second");
  assert.equal((run.tokens[0].source.content?.value as any).content, "first");
  target.participation = "bypassed"; await router.deliverEvents(run);
  assert.deepEqual(delivered, []); assert.equal(run.tokens[0].dismissed, true);
  await router.sendEvent(run, edge, run.events![0], "blocked"); assert.equal(run.tokens.length, 1);
});

for (const kind of ["note", "board", "file"] as const) test(`Step 4 ${kind} delivery reports one committed container change with Run ownership`, async () => {
  const source = newNode("agent", 0, 0), target = newNode(kind, 400, 0), doc = { ...emptyDocument(), nodes: [source, target] };
  if (kind === "file") Object.assign(target, { selectedItems: ["result.txt"], cwd: "workspace" });
  const changes: ContainerChange[] = [], table = memoryTable<ContainerChange>();
  const store = new ContainerStore({ fs: { resolve: async (path: string) => path, contains: () => true, stat: async () => undefined,
    writeText: async (_path: string, text: string) => ({ version: "v1", after: text }) } } as never, table as never, () => doc, async () => {}, () => {},
    request => ({ base: "workspace", full: request.path, rel: request.path }), () => false, change => changes.push(change));
  const run = runOf([source, target]), step = stepOf(source); run.steps = [step];
  const edge = newEdge(source.id, target.id, "continuation"), snapshot = snapshotWithContent(source, { dataType: "text", value: "saved" });
  const token = { id: "token", stepId: step.id, edgeId: edge.id, source: snapshot, createdAt: 1, ready: true, consumed: false };
  await store.deliver(run, edge, token, snapshot); await store.deliver(run, edge, token, snapshot);
  assert.equal(changes.length, 1); assert.equal(changes[0].runId, run.id); assert.equal(changes[0].pending, undefined);
  assert.equal(changes[0].nodeId, target.id); assert.equal(changes[0].stepId, step.id);
});

test("Step 4 legacy trigger counts, observation, schedule and frozen queue migrate once across restart", async t => {
  const node = newFlowNode("flowspace/trigger", 0, 0); node.config = { mode: "file", path: "a.txt" };
  const doc = { ...emptyDocument(), nodes: [node] }, f = triggerFixture(doc); t.after(() => f.runtime.dispose());
  const source = snapshotWithContent(node, { dataType: "text", value: "queued" });
  await f.legacy.put(node.id, { id: node.id, hits: 4, missed: 3, day: triggerDay(node, f.now()), lastAt: 40, nextAt: f.now() + 10000, observed: { "a.txt": "v1" }, queued: [source] });
  await f.runtime.sync(); const first = structuredClone(f.records.get(triggerRecordKey(node.id))!);
  const restart = new TriggerRuntime(f.deps); t.after(() => restart.dispose()); await restart.sync(); await restart.sync();
  assert.deepEqual(f.records.get(triggerRecordKey(node.id)), first); assert.equal(first.hits, 4); assert.equal(first.missed, 3);
  assert.deepEqual(first.observed, { "a.txt": "v1" }); assert.equal(first.inbox.length, 1); assert.equal(first.inbox[0].source.text, "queued");
  assert.equal(triggerRecordSchema.parse(first).inbox[0].runId, first.inbox[0].runId);
  await restart.drain(node.id); assert.equal(f.runs[0].id, first.inbox[0].runId); assert.equal(restart.inbox(node.id).length, 0);
});

test("Step 4 busy skip discards external events, counts them and cannot replay the same IDs later", async t => {
  t.after(registerPackManifest({ protocol: 1, id: "step4", version: "1.0.0", title: "Feed", runtime: "sandbox", permissions: {}, contributes: { nodes: [{
    flowType: "step4/feed", version: 1, title: "Feed", family: "trigger", icon: "bolt", faces: ["poll", "manual"], capabilities: { resourceOnly: true, emitsTriggerTokens: true }, configSchema: { type: "object" }, ports: [],
  }] } }));
  const node = newFlowNode("step4/feed", 0, 0); node.trigger = { enabled: true, busy: "skip" };
  const f = triggerFixture({ ...emptyDocument(), nodes: [node] }); t.after(() => f.runtime.dispose()); f.doc.settings.automaticTriggers = true;
  const active = runOf([node]); active.triggerId = node.id; f.runs.push(active);
  f.deps.invoke = async () => ({ events: [{ id: "event", summary: "value", outputs: { out: "42" } }], cursor: "next" });
  await f.runtime.poll(node.id); assert.equal(f.runtime.inbox(node.id).length, 0); assert.equal(f.runtime.list()[0].missed, 1); assert.equal(f.runtime.list()[0].skipped, 1);
  active.state = "completed"; await f.runtime.poll(node.id); await f.runtime.tick(); assert.equal(f.runs.length, 1);
  assert.equal(f.records.get(triggerRecordKey(node.id))!.cursor, "next");
  assert.equal(f.runtime.list().filter(status => status.id === node.id).length, 1);
});

test("Step 4 variable triggers persist outside-run changes while paused globally and dispatch once when enabled", async t => {
  const variable = newFlowNode("flowspace/variable", 0, 0), trigger = newFlowNode("flowspace/trigger", 300, 0);
  trigger.config = { mode: "variable", sourceNodeId: variable.id }; trigger.trigger = { enabled: true };
  const f = triggerFixture({ ...emptyDocument(), nodes: [variable, trigger] }); t.after(() => f.runtime.dispose());
  const source = { ...snapshotWithContent(variable, { dataType: "number", value: 42 }), taint: "untrusted" as const };
  await f.runtime.variableChanged(variable.id, source, "write-1"); await f.runtime.variableChanged(variable.id, source, "write-1");
  assert.equal(f.runs.length, 0); assert.equal(f.runtime.inbox(trigger.id).length, 1);
  assert.equal(f.runtime.inbox(trigger.id)[0].source.content?.value, 42); assert.equal(f.runtime.inbox(trigger.id)[0].source.taint, "untrusted");
  f.doc.settings.automaticTriggers = true; await f.runtime.tick(); await f.runtime.tick(); assert.equal(f.runs.length, 1);
});

test("Step 4 daily limits reset at configured local midnight instead of UTC midnight", async t => {
  const node = newFlowNode("flowspace/trigger", 0, 0); node.config = { mode: "variable", timeZone: "Asia/Shanghai" }; node.trigger = { enabled: true, dailyLimit: 1 };
  const f = triggerFixture({ ...emptyDocument(), nodes: [node] }, Date.UTC(2026, 10, 26, 15, 59, 59)); t.after(() => f.runtime.dispose()); f.doc.settings.automaticTriggers = true;
  const source = snapshotWithContent(node, { dataType: "text", value: "change" });
  await f.runtime.variableChanged("variable", source, "1"); await f.runtime.variableChanged("variable", source, "2"); assert.equal(f.runs.length, 1);
  f.advance(2000); await f.runtime.tick(); assert.equal(f.runs.length, 2); assert.equal(f.runtime.list()[0].day, "2026-11-27");
  assert.equal(f.runtime.list()[0].hits, 1); assert.equal(triggerConfig.parse({}).timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
});

for (const mode of ["file", "git", "terminal", "container"] as const) test(`Step 4 ${mode} observations bootstrap on restart then enqueue only new changes`, async t => {
  const node = newFlowNode("flowspace/trigger", 0, 0); node.config = { mode }; node.trigger = { enabled: true };
  const f = triggerFixture({ ...emptyDocument(), nodes: [node] }); t.after(() => f.runtime.dispose()); f.doc.settings.automaticTriggers = true;
  let observed = { item: "v1" }; f.deps.observe = async () => observed;
  await f.runtime.tick(); assert.equal(f.runs.length, 0);
  observed = { item: "v2" }; await f.runtime.tick(); assert.equal(f.runs.length, 1);
  const restart = new TriggerRuntime(f.deps); t.after(() => restart.dispose()); observed = { item: "v3" }; await restart.tick(); assert.equal(f.runs.length, 1);
  observed = { item: "v4" }; await restart.tick(); assert.equal(f.runs.length, 2);
});

test("Step 4 interval trigger coalesces missed clock ticks and never backfills downtime", async t => {
  const node = newFlowNode("flowspace/trigger", 0, 0); node.config = { mode: "interval", intervalSec: 1 }; node.trigger = { enabled: true };
  const f = triggerFixture({ ...emptyDocument(), nodes: [node] }); t.after(() => f.runtime.dispose()); f.doc.settings.automaticTriggers = true;
  await f.runtime.tick(); f.advance(3500); await f.runtime.tick(); assert.equal(f.runs.length, 1); assert.equal(f.runtime.list()[0].missed, 2);
  f.advance(10000); const restart = new TriggerRuntime(f.deps); t.after(() => restart.dispose()); await restart.tick();
  assert.equal(f.runs.length, 1); assert.equal(restart.inbox(node.id).length, 0); assert.equal(restart.list()[0].missed, 12);
});
