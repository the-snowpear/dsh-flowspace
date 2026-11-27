import assert from "node:assert/strict";
import test from "node:test";
import { canConnect, connectionPort } from "../src/core/connect.ts";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { migrateDocument, migrateGraph } from "../src/core/migrate.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { portsOf } from "../src/core/nodes/registry.ts";
import { isUntrusted, wrapUntrustedData } from "../src/core/untrusted.ts";
import { DocumentService, loadInitialHostState } from "../src/host/documentService.ts";
import { aiJudge } from "../src/host/nodes/judge/ai.ts";
import { judgeExecutors } from "../src/host/nodes/judge/index.ts";
import type { LlmStreamRequest } from "../src/host/llm.ts";
import { SessionIngestor } from "../src/host/sessionIngestor.ts";
import { createHostState } from "../src/host/state.ts";
import { checkDocument, checkGraph } from "../src/host/storage.ts";
import type { ContextSnapshot, FlowNode, FlowspaceRun, RunStep } from "../src/types.ts";

function memoryDomain(initial: Array<[string, Array<[string, unknown]>]> = []) {
  const tables = new Map(initial.map(([name, rows]) => [name, new Map(rows)]));
  return { table(name: string) {
    const values = tables.get(name) ?? new Map<string, unknown>();
    tables.set(name, values);
    return { get: (id: string) => values.get(id), keys: () => values.keys(), entries: () => values.entries(),
      put: async (id: string, value: unknown) => { values.set(id, value); },
      delete: async (id: string) => { values.delete(id); } };
  } };
}

function card(source: FlowNode, options: Partial<FlowNode> = {}): FlowNode {
  return { ...newNode("display", 400, 0), sourceNodeId: source.id, fixed: false,
    text: "captured output", sourceSeq: 17, ...options };
}

test("Step 2 display migration is deterministic and idempotent while preserving fixed and pinned captures", () => {
  const source = { ...newNode("agent", 0, 0), sessionId: "source-session" };
  const displays = [card(source), card(source, { fixed: true }), card(source, { pinned: true })];
  const detail = { ...newNode("detail", 400, 300), sourceNodeId: source.id, sourceSeq: 9, text: "detail capture" };
  const original = { nodes: [source, ...displays, detail], edges: [] };
  const first = structuredClone(original), second = structuredClone(original);
  migrateGraph(first);
  migrateGraph(second);
  assert.deepEqual(first, second, "loading the same legacy graph produces the same wire identities");
  assert.equal(first.edges.length, displays.length);
  for (const display of displays) {
    const migrated = first.nodes.find(node => node.id === display.id)!;
    const { sourceNodeId: _legacySource, ...presentation } = display;
    assert.deepEqual(migrated, presentation);
    assert.equal(first.edges.filter(edge => edge.target === display.id).length, 1);
    const edge = first.edges.find(edge => edge.target === display.id)!;
    assert.deepEqual([edge.kind, edge.source, edge.target], ["reference", source.id, display.id]);
  }
  assert.deepEqual(first.nodes.find(node => node.id === detail.id), detail, "details retain their accessory relationship");
  const migrated = structuredClone(first);
  migrateGraph(first);
  assert.deepEqual(first, migrated);
  assert.doesNotThrow(() => checkGraph(first, { mode: "load" }));
});

test("Step 2 existing display input wins over legacy state and disconnected cards stay disconnected", () => {
  const previous = newNode("agent", 0, 0), current = newNode("agent", 0, 300), display = card(previous);
  const edge = newEdge(current.id, display.id, "reference");
  const graph = { nodes: [previous, current, display], edges: [edge] };
  migrateGraph(graph);
  assert.deepEqual(graph.edges, [edge]);
  assert.equal(display.sourceNodeId, undefined);
  graph.edges = [];
  migrateGraph(graph);
  assert.equal(graph.edges.length, 0, "removed wires cannot return through a stale accessory field");
});

test("Step 2 missing display sources stay as captures and deterministic wire IDs avoid collisions", () => {
  const source = newNode("note", 0, 0), target = newNode("agent", 800, 0);
  const display = card(source), orphan = card(source, { sourceNodeId: "deleted-source", fixed: true });
  const existing = { ...newEdge(source.id, target.id, "reference"), id: "display-reference:" + encodeURIComponent(display.id) };
  const graph = { nodes: [source, target, display, orphan], edges: [existing] };
  migrateGraph(graph);
  assert.equal(graph.edges[0], existing);
  assert.equal(graph.edges[1].id, existing.id + ":1");
  assert.equal(graph.edges.some(edge => edge.target === orphan.id), false);
  assert.equal(orphan.sourceNodeId, undefined);
  assert.equal(orphan.text, "captured output");
  const first = structuredClone(graph);
  migrateGraph(graph);
  assert.deepEqual(graph, first);
});

test("Step 2 cold loading migrates display wires in document, templates, snapshots and run graphs without rewriting history", async () => {
  const doc = emptyDocument(), source = { ...newNode("agent", 0, 0), sessionId: "stored-session" };
  const display = card(source, { fixed: true });
  doc.nodes = [source, display];
  doc.templates = [{ id: "legacy-template", title: "Template", description: "", revision: 1, w: 800, h: 400,
    ports: [], nodes: structuredClone(doc.nodes), edges: [] }];
  doc.snapshots = [{ id: "legacy-snapshot", title: "Snapshot", createdAt: 1, viewport: { x: 0, y: 0, zoom: 1 },
    nodes: structuredClone(doc.nodes), edges: [] }];
  const captured = snapshotWithContent(source, { dataType: "record", value: { exact: [null, "stored"] }, taint: "untrusted" }, 1);
  const run: FlowspaceRun = { id: "stored-run", title: "Stored", origin: "canvas", state: "completed", createdAt: 1, scope: null,
    roots: [source.id], participants: [source.id], graph: { nodes: structuredClone(doc.nodes), edges: [] }, notes: [], tokens: [],
    steps: [{ id: "stored-step", requestId: "stored-request", nodeId: source.id, sessionId: source.sessionId,
      task: "original task", state: "completed", iteration: 1, createdAt: 1, endedAt: 2, sources: [captured], sourcePorts: ["in"],
      output: "stored output", outputContent: captured.content, portOutputs: { out: captured } }] };
  const originalDoc = structuredClone(doc), originalRun = structuredClone(run);
  const domain = memoryDomain([["documents", [["main", doc]]], ["runs", [[run.id, run]]]]);
  const state = createHostState();
  await loadInitialHostState(domain as never, { trackWorktree() {} } as never, state);
  for (const graph of [state.doc, ...state.doc.templates!, ...state.doc.snapshots!, state.runs[0].graph]) {
    assert.equal(graph.edges.length, 1);
    assert.equal(graph.edges[0].id, state.doc.edges[0].id);
    assert.deepEqual([graph.edges[0].source, graph.edges[0].target, graph.edges[0].kind], [source.id, display.id, "reference"]);
    assert.equal(graph.nodes.find(node => node.id === display.id)?.sourceNodeId, undefined);
    assert.equal(graph.nodes.find(node => node.id === display.id)?.sourceSeq, 17);
  }
  assert.deepEqual(state.runs[0].steps, originalRun.steps);
  assert.deepEqual(state.runs[0].tokens, originalRun.tokens);
  assert.deepEqual(doc, originalDoc);
  assert.deepEqual(run, originalRun);
  const migrated = structuredClone(state.doc);
  migrateDocument(state.doc);
  assert.deepEqual(state.doc, migrated);
});

test("Step 2 display reference input is a real single-source connection while detail stays accessory-only", () => {
  const source = newNode("agent", 0, 0), replacement = newNode("note", 0, 300);
  const display = card(source), detail = newNode("detail", 400, 300);
  assert.deepEqual(connectionPort(display, "reference", "in"), { id: "in", role: "reference", direction: "in", dataType: "text" });
  assert.equal(connectionPort(detail, "reference", "in"), undefined);
  const edge = newEdge(source.id, display.id, "reference");
  assert.equal(canConnect({ ...edge, source, target: display, edges: [] }).ok, true);
  assert.equal(canConnect({ ...newEdge(replacement.id, display.id, "reference"), source: replacement, target: display, edges: [edge] }).ok, false);
  assert.equal(canConnect({ ...edge, source: replacement, target: display, edges: [edge], edgeId: edge.id }).ok, true);
});

for (const scenario of ["fixed text", "live agent", "material"] as const) {
  test("Step 2 Host display extraction writes a real wire for " + scenario, async t => {
    const state = createHostState(), source = newNode(scenario === "material" ? "note" : "agent", 0, 0);
    state.doc.nodes = [source];
    const captured = { ...snapshotWithContent(source, { dataType: "text", value: "runtime capture" }), seq: 22 };
    const calls: unknown[][] = [];
    const service = new DocumentService({ state, domain: memoryDomain(), ctx: {}, arena: {}, runtime: {
      capture: async (...args: unknown[]) => { calls.push(["capture", ...args]); return captured; },
      reference: async (...args: unknown[]) => { calls.push(["reference", ...args]); return captured; },
    }, publish() {}, getScheduler: () => ({ transact: async <T>(work: () => Promise<T>) => work() }),
      getReferences: () => ({ syncLiveReferenceVersions() {} }),
    } as never);
    t.after(() => service.dispose());
    const node = await service.display({ nodeId: source.id, fixed: scenario !== "live agent",
      ...(scenario === "fixed text" ? { text: "selected answer", seq: 11 } : { seq: 22 }) });
    assert.equal(node.sourceNodeId, undefined);
    assert.equal(node.text, scenario === "fixed text" ? "selected answer" : "runtime capture");
    assert.equal(node.sourceSeq, scenario === "fixed text" ? 11 : 22);
    assert.equal(node.fixed, scenario !== "live agent");
    assert.equal(state.doc.edges.length, 1);
    assert.deepEqual([state.doc.edges[0].kind, state.doc.edges[0].source, state.doc.edges[0].target], ["reference", source.id, node.id]);
    assert.deepEqual(calls.map(call => call[0]), scenario === "fixed text" ? [] : [scenario === "live agent" ? "capture" : "reference"]);
    assert.doesNotThrow(() => checkDocument(state.doc, { mode: "edit" }));
  });
}

test("Step 2 session events follow display reference edges through source changes and leave fixed, pinned and detail captures intact", () => {
  const state = createHostState(), source = { ...newNode("agent", 0, 0), sessionId: "source-session" };
  const replacement = { ...newNode("agent", 0, 300), sessionId: "replacement-session" };
  const live = card(source), fixed = card(source, { fixed: true }), pinned = card(source, { pinned: true });
  const frozenEdge = card(source), noEdge = card(source), interrupted = card(source);
  const detail = { ...newNode("detail", 800, 0), sourceNodeId: source.id, text: "detail capture" };
  const pinnedDetail = { ...newNode("detail", 800, 300), sourceNodeId: source.id, pinned: true, text: "pinned detail" };
  const otherDetail = { ...newNode("detail", 800, 600), sourceNodeId: replacement.id, text: "other detail" };
  state.doc.nodes = [source, replacement, live, fixed, pinned, frozenEdge, noEdge, interrupted, detail, pinnedDetail, otherDetail];
  state.doc.edges = [live, fixed, pinned, interrupted].map(node => newEdge(source.id, node.id, "reference"));
  state.doc.edges.push({ ...newEdge(source.id, frozenEdge.id, "reference"), snapshotText: "" });
  let persisted = 0;
  const ingestor = new SessionIngestor({ state, ctx: {}, runtime: {}, teams: {}, workspaceFs: {}, scheduler: {},
    publish() {}, schedulePersist() { persisted++; } } as never);
  const send = (sessionId: string, text: string, seq: number, wasInterrupted = false) => ingestor.onSessionEvent(sessionId, {
    type: "assistant/message", seq, time: seq, data: { turn: 1, interrupted: wasInterrupted, message: { content: [{ type: "text", text }] } },
  } as never, () => {});
  send(source.sessionId, "fresh output", 24);
  assert.deepEqual([live.text, live.sourceSeq], ["fresh output", 24]);
  assert.equal(detail.text, "fresh output");
  for (const node of [fixed, pinned, frozenEdge, noEdge]) assert.equal(node.text, "captured output");
  assert.equal(pinnedDetail.text, "pinned detail");
  assert.equal(otherDetail.text, "other detail");
  state.doc.edges.find(edge => edge.target === live.id)!.source = replacement.id;
  send(source.sessionId, "old source", 25);
  assert.equal(live.text, "fresh output", "stale sourceNodeId does not override a replacement wire");
  send(replacement.sessionId, "replacement output", 26);
  assert.deepEqual([live.text, live.sourceSeq], ["replacement output", 26]);
  assert.equal(otherDetail.text, "replacement output");
  const before = interrupted.text;
  send(source.sessionId, "partial answer", 27, true);
  assert.equal(interrupted.text, before);
  state.doc.edges = state.doc.edges.filter(edge => edge.target !== live.id);
  send(replacement.sessionId, "disconnected output", 28);
  assert.equal(live.text, "replacement output");
  assert.equal(persisted, 4, "only events changing a following card request persistence");
});

test("Step 2 every Judge and its shared random helper expose ref and migrate old reference in aliases", () => {
  const source = newNode("note", 0, 0);
  for (const name of ["condition", "code", "ai-judge", "human-choice", "random"]) {
    const node = newFlowNode("flowspace/" + name, 400, 0);
    const ref = portsOf(node).find(port => port.id === "ref");
    assert.deepEqual(ref, { id: "ref", direction: "in", role: "reference", dataType: "text" });
    const edge = { ...newEdge(source.id, node.id, "reference"), targetPort: "in" };
    const graph = { nodes: [source, node], edges: [edge] };
    checkGraph(graph, { mode: "load" });
    assert.equal(edge.targetPort, "ref");
    assert.equal(canConnect({ ...edge, source, target: node }).ok, true);
    assert.equal(connectionPort(node, "continuation", "in")?.id, "in");
  }
});

for (const taintAt of ["none", "reference", "content", "item", "step"] as const) {
  test("Step 2 AI Judge isolates all ref materials, preserves the primary record and propagates " + taintAt + " taint", async () => {
    const node = newFlowNode("flowspace/ai-judge", 400, 0), inputNode = newNode("agent", 0, 0);
    node.config = { ...node.config, provider: "fixture", model: "judge", instruction: "Use the rubric" };
    const primary = { ...snapshotWithContent(inputNode, { dataType: "record", value: { nested: [null, "main"] } }, 1),
      meta: { mergedCount: 2, reason: "previous reason" } };
    const first = snapshotWithContent(newNode("note", 0, 300, "Scoring note"), { dataType: "text", value: "rubric-one" }, 2);
    const second = snapshotWithContent(newNode("note", 0, 600, "Reference examples"), {
      dataType: "list", items: [{ key: "criterion", value: "rubric-two", ...(taintAt === "item" ? { taint: "untrusted" as const } : {}) }],
      ...(taintAt === "content" ? { taint: "untrusted" as const } : {}),
    }, 3);
    if (taintAt === "reference") second.taint = "untrusted";
    const originals = structuredClone([primary, first, second]);
    const step: RunStep = { id: "judge-step", requestId: "judge-request", nodeId: node.id, state: "running", iteration: 1,
      task: "", createdAt: 4, sources: [first, primary, second], sourcePorts: ["ref", "in", "ref"],
      ...(taintAt === "step" ? { taint: "untrusted" } : {}) };
    const requests: LlmStreamRequest[] = [], formatted: ContextSnapshot[][] = [];
    const execute = judgeExecutors({ llm: { async *stream(request: LlmStreamRequest) {
      requests.push(request);
      yield { type: "text-delta", index: 0, text: '{"branch":"pass","reason":"matches both references","confidence":0.95}' };
    } } } as never, async sources => {
      formatted.push(sources);
      return sources.map(source => isUntrusted(source) ? wrapUntrustedData(source.text, source.title) : source.text).join("\n\n");
    })["flowspace/ai-judge"];
    const result = await execute(node, step, new AbortController().signal);
    assert.ok("source" in result);
    assert.deepEqual(formatted, [[first, second]], "all references are formatted in order, apart from primary inputs");
    const prompt = requests[0].messages[0].content[0];
    assert.equal(prompt.type, "text");
    if (prompt.type !== "text") throw new Error("expected text prompt");
    assert.equal(prompt.text, "【主输入】\n" + primary.text + "\n\n【评分标准与参考资料】\n" +
      [first, second].map(source => isUntrusted(source) ? wrapUntrustedData(source.text, source.title) : source.text).join("\n\n"));
    assert.equal(requests[0].system?.includes("rubric-one"), false, "reference contents do not become system instructions");
    assert.deepEqual(result.source.content?.value, primary.content?.value);
    assert.equal(result.source.content?.dataType, "record");
    assert.equal(result.source.meta?.mergedCount, 2);
    assert.equal(result.source.meta?.reason, "matches both references");
    assert.equal(result.source.meta?.confidence, 0.95);
    assert.equal(result.source.taint, taintAt === "none" ? undefined : "untrusted");
    assert.equal(result.source.content?.taint, taintAt === "none" ? undefined : "untrusted");
    assert.deepEqual([primary, first, second], originals, "judging cannot mutate upstream snapshots");
    assert.equal(result.verdict?.inputSummary, primary.text.slice(0, 240));
  });
}

test("Step 2 AI Judge keeps the reference section across retries and records only the primary input summary", async () => {
  const node = newFlowNode("flowspace/ai-judge", 0, 0), requests: LlmStreamRequest[] = [];
  const config = { ...node.config!, provider: "fixture", model: "judge", branches: [
    { id: "pass", label: "Pass", description: "passes" },
  ], instruction: "Score" };
  const result = await aiJudge({ async *stream(request) {
    requests.push(request);
    yield { type: "text-delta", index: 0, text: requests.length === 1 ? "invalid" : '{"branch":"pass","reason":"ok","confidence":1}' };
  } }, config, "primary", new AbortController().signal, "rubric");
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].messages, requests[1].messages);
  assert.equal(result.verdict.inputSummary, "primary");
  assert.deepEqual(result.verdict.rawOutputs, ["invalid", '{"branch":"pass","reason":"ok","confidence":1}']);
});
