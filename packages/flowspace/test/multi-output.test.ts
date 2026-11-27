import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { readFile } from "node:fs/promises";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { collectCompletedUpstreamSources } from "../src/core/graphAdvance.ts";
import { reconcileResolvedPorts, registerPackManifest } from "../src/core/nodes/catalog.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import type { ExecResult, NodeExecutor } from "../src/core/nodes/types.ts";
import { Scheduler, type RuntimeAdapter, type SchedulerStore } from "../src/core/scheduler.ts";
import { inspectEdgePayload } from "../src/host/edgeInspector.ts";
import { executionGate } from "../src/host/executionGate.ts";
import { createHostState } from "../src/host/state.ts";
import { packNodeOutputs, unpackNodeInputs, type PackValueBoundary } from "../src/host/packs/values.ts";
import { contentList } from "../src/core/content.ts";
import keywordRouter from "./fixtures/packs/demo.keyword-router/index.ts";
import collectionTools from "./fixtures/packs/demo.collection-tools/index.ts";
import type { ManifestNodeDecl, PackManifest } from "../src/sdk/index.ts";
import type { FlowEdge, FlowspaceRun, RunStep } from "../src/types.ts";

function install(t: TestContext) {
  const base = { version: 1, family: "data" as const, icon: "data", title: "Source", configSchema: { type: "object" as const }, capabilities: {} };
  const outputs: ManifestNodeDecl["ports"] = ["left", "right", "out", "error"].map((id) => ({
    kind: "fixed", id, role: "continuation", direction: "out", dataType: "text",
  }));
  const manifest: PackManifest = { protocol: 1, id: "multi-spec", version: "1.0.0", runtime: "sandbox", title: "Spec", permissions: {}, contributes: { nodes: [
    { ...base, flowType: "multi-spec/source", faces: ["run"], ports: outputs },
    { ...base, flowType: "multi-spec/join", faces: ["run"], ports: [
      { kind: "fixed", id: "in", role: "continuation", direction: "in", dataType: "text" }, ...outputs,
    ] },
    { ...base, flowType: "multi-spec/trigger", faces: ["manual"], capabilities: { resourceOnly: true, emitsTriggerTokens: true }, ports: outputs },
  ] } };
  t.after(registerPackManifest(manifest));
}

function fixture(execute: NodeExecutor, runs: FlowspaceRun[] = []) {
  const doc = emptyDocument();
  const source = newFlowNode("multi-spec/source", 0, 0);
  const left = { ...newNode("agent", 400, 0), task: "left" };
  const right = { ...newNode("agent", 400, 300), task: "right" };
  doc.nodes = [source, left, right];
  const sent: RunStep[] = [];
  const executions: RunStep[] = [];
  const runtime: RuntimeAdapter = {
    execute: async (node, step, signal, options) => { executions.push(structuredClone(step)); return execute(node, step, signal, options); },
    ensure: async (node) => node.sessionId ?? "session-" + node.id,
    send: async (step) => { sent.push(structuredClone(step)); }, cancel: async () => {},
    capture: async (node, _mode, _seq, output = "") => snapshotWithContent(node, { dataType: "text", value: output }),
    reference: async (node) => snapshotWithContent(node, { dataType: "text", value: node.text }),
  };
  const store: SchedulerStore = { document: () => doc, changed: async () => {},
    bound: async (id, sessionId) => { doc.nodes.find((node) => node.id === id)!.sessionId = sessionId; }, submitted: async () => {},
  };
  const scheduler = new Scheduler(runtime, store, runs);
  const edge = (from: number, to: number, options: Partial<FlowEdge> = {}) => {
    const edge = { ...newEdge(doc.nodes[from].id, doc.nodes[to].id, "continuation"), ...options };
    doc.edges.push(edge);
    return edge;
  };
  return { doc, source, left, right, runtime, store, scheduler, executions, sent, edge };
}

async function settled(scheduler: Scheduler) {
  for (let i = 0; i < 3; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await scheduler.transact(async () => {});
  }
}

const output = (node: Parameters<NodeExecutor>[0], value: string) => snapshotWithContent(node, { dataType: "text", value });
const both = (node: Parameters<NodeExecutor>[0]): ExecResult => ({ output: "both", source: output(node, "summary"),
  portOutputs: { left: output(node, "L"), right: output(node, "R") } });

test("scheduler derives every active outlet from portOutputs and delivers distinct frozen values", async (t) => {
  install(t);
  const f = fixture(async (node) => both(node));
  f.edge(0, 1, { sourcePort: "left" });
  f.edge(0, 2, { sourcePort: "right" });
  await f.scheduler.start({ kind: "single", nodeIds: [f.source.id] });
  await settled(f.scheduler);
  const run = f.scheduler.runs[0];
  assert.deepEqual(run.steps[0].routes, ["left", "right"]);
  assert.equal(run.steps[0].route, undefined);
  assert.deepEqual(f.sent.map((step) => step.sources[0].text), ["L", "R"]);
  assert.deepEqual(run.steps[0].portOutputs?.left.content, { dataType: "text", value: "L" });
});

test("explicit routes keep skipped branches joinable and never leak another port value", async (t) => {
  install(t);
  const f = fixture(async (node) => ({ ...both(node), routes: ["right"] }));
  f.doc.nodes[1] = newFlowNode("multi-spec/join", 400, 0);
  f.doc.nodes.splice(2, 1);
  f.edge(0, 1, { sourcePort: "left" });
  f.edge(0, 1, { sourcePort: "right" });
  f.runtime.execute = async (node, step) => {
    if (node.id === f.source.id) return { ...both(node), routes: ["right"] };
    f.executions.push(structuredClone(step));
    return { source: output(node, "done"), output: "done", routes: [] };
  };
  await f.scheduler.start({ kind: "single", nodeIds: [f.source.id] });
  await settled(f.scheduler);
  assert.deepEqual(f.executions[0].sources.map((source) => source.text), ["R"]);
  assert.deepEqual(f.executions[0].sourcePorts, ["in"]);
  assert.equal(f.scheduler.runs[0].tokens.filter((token) => token.skip).length, 1);
  assert.equal(f.scheduler.runs[0].state, "completed");
});

test("two active outlets can join the same input and empty outputs use the declared out fallback", async (t) => {
  install(t);
  const f = fixture(async (node) => both(node));
  f.doc.nodes[1] = newFlowNode("multi-spec/join", 400, 0);
  f.edge(0, 1, { sourcePort: "left" });
  f.edge(0, 1, { sourcePort: "right" });
  f.edge(1, 2);
  f.runtime.execute = async (node, step) => {
    if (node.id === f.source.id) return both(node);
    f.executions.push(structuredClone(step));
    return { source: output(node, "joined"), output: "joined", portOutputs: {} };
  };
  await f.scheduler.start({ kind: "single", nodeIds: [f.source.id] });
  await settled(f.scheduler);
  assert.deepEqual(f.executions[0].sources.map((source) => source.text), ["L", "R"]);
  assert.deepEqual(f.executions[0].sourcePorts, ["in", "in"]);
  assert.equal(f.sent[0].sources[0].text, "joined");
});

test("confirmation recovery preserves port-specific outputs without executing the producer again", async (t) => {
  install(t);
  const f = fixture(async (node) => both(node));
  f.edge(0, 1, { sourcePort: "left", trigger: "confirm" });
  f.edge(0, 2, { sourcePort: "right", trigger: "confirm" });
  await f.scheduler.start({ kind: "single", nodeIds: [f.source.id] });
  await settled(f.scheduler);
  const persisted = JSON.parse(JSON.stringify(f.scheduler.runs)) as FlowspaceRun[];
  const recovered = new Scheduler({ ...f.runtime, execute: async () => { throw new Error("producer must not replay"); } }, f.store, persisted);
  await recovered.recover();
  await recovered.command(persisted[0].id, "resume");
  for (const token of persisted[0].tokens) await recovered.release(persisted[0].id, token.id, true);
  assert.deepEqual(f.sent.map((step) => step.sources[0].text), ["L", "R"]);
  assert.deepEqual(persisted[0].steps[0].routes, ["left", "right"]);
  assert.equal(f.executions.length, 1);
});

test("historical input capture keeps multiple output ports from the same completed node", async (t) => {
  install(t);
  const f = fixture(async (node) => both(node));
  f.edge(0, 1, { sourcePort: "left" });
  f.edge(0, 1, { sourcePort: "right" });
  await f.scheduler.start({ kind: "single", nodeIds: [f.source.id] });
  await settled(f.scheduler);
  const run = structuredClone(f.scheduler.runs[0]);
  run.roots = [f.left.id];
  const sources = await collectCompletedUpstreamSources(f.runtime, run, f.left.id);
  assert.deepEqual(sources.map((source) => source.text), ["L", "R"]);
});

test("custom trigger starts infer and preserve distinct outlet payloads", async (t) => {
  install(t);
  const f = fixture(async () => { throw new Error("trigger must not execute run"); });
  f.doc.nodes[0] = newFlowNode("multi-spec/trigger", 0, 0);
  f.edge(0, 1, { sourcePort: "left" });
  f.edge(0, 2, { sourcePort: "right" });
  const source = f.doc.nodes[0];
  const started = await f.scheduler.startTriggered(source.id, output(source, "summary"), undefined,
    { left: output(source, "trigger L"), right: output(source, "trigger R") });
  assert.deepEqual(started.steps[0].routes, ["left", "right"]);
  assert.deepEqual(f.sent.map((step) => step.sources[0].text), ["trigger L", "trigger R"]);
});

test("edge inspection uses the requested completed outlet before a wire has a delivery token", async (t) => {
  install(t);
  const f = fixture(async (node) => both(node));
  await f.scheduler.start({ kind: "single", nodeIds: [f.source.id] });
  await settled(f.scheduler);
  const edge = f.edge(0, 1, { sourcePort: "right" });
  const state = createHostState();
  state.doc = f.doc;
  state.runs = f.scheduler.runs;
  const preview = await inspectEdgePayload({
    state, ctx: {} as never, runtime: { reference: () => { throw new Error("no current source read"); } } as never,
    variables: { reference() { throw new Error("no variable read"); } }, readPack: async () => { throw new Error("no pack read"); },
    references: { invalidateFileFingerprints() {}, computeSourceVersions: () => new Map() } as never, workspaceFs: {} as never,
  }, { edgeId: edge.id });
  assert.equal(preview.content, "R");
});

const boundary: PackValueBoundary = { hydrate: async (source) => source, freeze: async (source) => structuredClone(source) };

async function sample(t: TestContext, id: string) {
  t.after(registerPackManifest(JSON.parse(await readFile(new URL("./fixtures/packs/" + id + "/pack.json", import.meta.url), "utf8"))));
}

test("sample 1 runs through actual scheduler and Host values while activating only its matching branch", async (t) => {
  await sample(t, "demo.keyword-router");
  const f = fixture(async (node, step) => {
    const inputs = await unpackNodeInputs(node, step, boundary);
    const result = await keywordRouter["demo.keyword-router/route"].run({ inputs: inputs as { in: string }, config: node.config as { words: string[] } });
    return packNodeOutputs(node, result, boundary);
  });
  const producer = { ...newNode("agent", 0, 0), task: "produce" };
  const router = newFlowNode("demo.keyword-router/route", 300, 0);
  router.config = { words: ["urgent"] };
  f.doc.nodes = [producer, router, f.left, f.right];
  f.edge(0, 1);
  f.edge(1, 2, { sourcePort: "word:urgent" });
  f.edge(1, 3, { sourcePort: "else" });
  await f.scheduler.start({ kind: "single", nodeIds: [producer.id] });
  await f.scheduler.claim(f.sent[0].requestId, 1);
  await f.scheduler.finish(f.sent[0].sessionId!, 1, "completed", 10, "urgent ticket");
  await settled(f.scheduler);
  assert.deepEqual(f.sent.map((step) => step.nodeId), [producer.id, f.left.id]);
  assert.equal(f.sent[1].sources[0].text, "urgent ticket");
  assert.equal(f.scheduler.runs[0].steps.find((step) => step.nodeId === f.right.id)?.state, "skipped");
});

test("sample 2 hydrates generic grow inputs, merges two signal arrivals and derives out from result.outputs", async (t) => {
  await sample(t, "demo.collection-tools");
  const seen: unknown[] = [];
  const f = fixture(async (node, step) => {
    const inputs = await unpackNodeInputs(node, step, boundary);
    seen.push(inputs);
    const result = await collectionTools["demo.collection-tools/concat"].run({ inputs, config: node.config as { separator: string } });
    return packNodeOutputs(node, result, boundary);
  });
  const triggerA = { ...newNode("agent", 0, 0), task: "trigger A" };
  const triggerB = { ...newNode("agent", 0, 250), task: "trigger B" };
  const concat = newFlowNode("demo.collection-tools/concat", 400, 0);
  const listA = newFlowNode("flowspace/constant", 0, 500);
  listA.config = { mode: "list", value: "a\nb" };
  const listB = newFlowNode("flowspace/constant", 0, 700);
  listB.config = { mode: "list", value: "c" };
  f.doc.nodes = [triggerA, triggerB, concat, listA, listB, f.right];
  f.edge(0, 2);
  f.edge(1, 2);
  f.edge(3, 2, { kind: "reference", targetPort: "item_0" });
  f.edge(4, 2, { kind: "reference", targetPort: "item_1" });
  f.edge(2, 5);
  reconcileResolvedPorts(f.doc);
  f.runtime.reference = async (node) => snapshotWithContent(node, contentList(node.id === listA.id ? ["a", "b"] : ["c"], 100));
  await f.scheduler.start({ kind: "selection", nodeIds: [triggerA.id, triggerB.id, concat.id, f.right.id] });
  for (const [index, step] of f.sent.slice().entries()) {
    await f.scheduler.claim(step.requestId, index + 1);
    await f.scheduler.finish(step.sessionId!, index + 1, "completed", index + 1, "signal");
  }
  await settled(f.scheduler);
  assert.deepEqual(seen, [{ in: true, item_0: ["a", "b"], item_1: ["c"] }]);
  const result = f.sent.find((step) => step.nodeId === f.right.id)!;
  assert.deepEqual(result.sources[0].content?.items?.map((item) => item.value), ["a", "b", "c"]);
});

test("record input accepts one live exclusive branch and rejects two simultaneous records at the Host boundary", async (t) => {
  install(t);
  const dispose = registerPackManifest({ protocol: 1, id: "record-spec", version: "1.0.0", title: "Record", runtime: "sandbox", permissions: {}, contributes: { nodes: [{
    flowType: "record-spec/join", version: 1, title: "Record Join", family: "data", icon: "data", faces: ["run"], capabilities: {}, configSchema: { type: "object" },
    ports: [{ kind: "fixed", id: "in", role: "continuation", direction: "in", dataType: "record" },
      { kind: "fixed", id: "out", role: "continuation", direction: "out", dataType: "record" },
      { kind: "fixed", id: "error", role: "continuation", direction: "out", dataType: "text" }],
  }] } });
  t.after(dispose);
  for (const routes of [["right"], ["left", "right"]]) {
    let received: unknown;
    const f = fixture(async (node, step) => {
      if (node.flowType === "multi-spec/source") return { output: "records", source: output(node, ""), routes,
        portOutputs: { left: snapshotWithContent(node, { dataType: "record", value: { branch: "left" } }),
          right: snapshotWithContent(node, { dataType: "record", value: { branch: "right" } }) } };
      received = await unpackNodeInputs(node, step, boundary);
      return { output: "done", source: output(node, ""), routes: [] };
    });
    f.doc.nodes[1] = newFlowNode("record-spec/join", 400, 0);
    f.doc.nodes.splice(2, 1);
    f.edge(0, 1, { sourcePort: "left" });
    f.edge(0, 1, { sourcePort: "right" });
    await f.scheduler.start({ kind: "single", nodeIds: [f.source.id] });
    await settled(f.scheduler);
    if (routes.length === 1) {
      assert.deepEqual(received, { in: { branch: "right" } });
      assert.equal(f.scheduler.runs[0].state, "completed");
    } else {
      assert.equal(received, undefined);
      assert.match(f.scheduler.runs[0].steps.find((step) => step.nodeId === f.doc.nodes[1].id)?.error ?? "", /同时收到多份数据/);
      assert.equal(f.scheduler.runs[0].state, "error");
    }
  }
});

test("from-node restores distinct target port IDs for multiple historical outputs of one source", async (t) => {
  install(t);
  t.after(registerPackManifest({ protocol: 1, id: "inputs-spec", version: "1.0.0", runtime: "sandbox", title: "Inputs", permissions: {}, contributes: { nodes: [{
    flowType: "inputs-spec/join", version: 1, family: "data", icon: "data", title: "Join", faces: ["run"], configSchema: { type: "object" }, capabilities: {},
    ports: ["first", "second"].map((id) => ({ kind: "fixed", id, role: "continuation", direction: "in", dataType: "text" })),
  }] } }));
  let inputs: unknown;
  const f = fixture(async (node, step) => {
    if (node.flowType === "multi-spec/source") return both(node);
    inputs = await unpackNodeInputs(node, step, boundary);
    return { output: "done", source: output(node, "done"), routes: [] };
  });
  await f.scheduler.start({ kind: "single", nodeIds: [f.source.id] });
  await settled(f.scheduler);
  const target = newFlowNode("inputs-spec/join", 400, 0);
  f.doc.nodes[1] = target;
  f.edge(0, 1, { sourcePort: "left", targetPort: "first" });
  f.edge(0, 1, { sourcePort: "right", targetPort: "second" });
  await f.scheduler.start({ kind: "from-node", nodeIds: [target.id] });
  await settled(f.scheduler);
  assert.deepEqual(inputs, { first: "L", second: "R" });
});

test("manual trigger code runs only after graph validation and the ordinary execution gate", async (t) => {
  install(t);
  const sideEffectPack: PackManifest = { protocol: 1, id: "manual-gate", version: "1.0.0", runtime: "sandbox", title: "Manual", permissions: { hosts: ["api.example.com"] }, contributes: { nodes: [{
    flowType: "manual-gate/start", version: 1, family: "trigger", icon: "play", title: "Start", faces: ["manual"], configSchema: { type: "object" }, capabilities: { resourceOnly: true, emitsTriggerTokens: true },
    ports: [{ kind: "fixed", id: "out", role: "continuation", direction: "out", dataType: "text" },
      { kind: "fixed", id: "error", role: "continuation", direction: "out", dataType: "text" }],
  }] } };
  t.after(registerPackManifest(sideEffectPack));
  let invoked = 0;
  const f = fixture(async (node, step) => {
    const gate = executionGate(node, step, f.doc.nodes[0]);
    if (gate) return gate;
    invoked++;
    assert.deepEqual(step.triggerValues, { channel: "中文" });
    return { output: "manual result", source: output(node, "manual result"), portOutputs: { out: output(node, "manual result") } };
  });
  f.doc.nodes[0] = { ...newFlowNode("manual-gate/start", 0, 0), agentAuthored: true };
  f.edge(0, 1);
  f.store.validateRun = () => { throw new Error("invalid graph"); };
  await assert.rejects(() => f.scheduler.startManualTrigger(f.doc.nodes[0].id, { channel: "中文" }), /invalid graph/);
  assert.equal(invoked, 0);
  assert.equal(f.scheduler.runs.length, 0);
  f.store.validateRun = () => {};
  await f.scheduler.startManualTrigger(f.doc.nodes[0].id, { channel: "中文" });
  await settled(f.scheduler);
  const run = f.scheduler.runs[0];
  assert.equal(run.origin, "trigger");
  assert.equal(run.triggerId, f.doc.nodes[0].id);
  assert.equal(run.steps[0].state, "awaiting");
  assert.equal(invoked, 0);
  await f.scheduler.answerHuman(run.id, run.steps[0].id, "execute");
  await settled(f.scheduler);
  assert.equal(invoked, 1);
  assert.equal(f.sent[0].sources[0].text, "manual result");
});

test("failed manual trigger retries retain the captured manual values and face", async (t) => {
  install(t);
  let calls = 0;
  const f = fixture(async (node, step) => {
    assert.deepEqual(step.triggerValues, { value: "original" });
    if (++calls === 1) throw new Error("manual failure");
    return { source: output(node, "retried"), output: "retried", routes: [] };
  });
  f.doc.nodes[0] = newFlowNode("multi-spec/trigger", 0, 0);
  await f.scheduler.startManualTrigger(f.doc.nodes[0].id, { value: "original" });
  await settled(f.scheduler);
  const first = f.scheduler.runs[0];
  assert.equal(first.state, "error");
  const retry = await f.scheduler.rerunFailed(first.id);
  await settled(f.scheduler);
  assert.equal(calls, 2);
  assert.deepEqual(f.scheduler.runs.find((entry) => entry.id === retry.id)?.steps[0].triggerValues, { value: "original" });
});
