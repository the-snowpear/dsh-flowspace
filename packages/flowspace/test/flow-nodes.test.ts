import test from "node:test";
import { condition, conditionRoute, ai } from "../src/core/nodes/judge/index.ts";
import assert from "node:assert/strict";
import { aiJudge } from "../src/host/nodes/judge/ai.ts";
import { emptyDocument, newNode, newEdge, sanitizeDocumentForWire, newFlowNode } from "../src/core/document.ts";
import { contentList } from "../src/core/content.ts";
import { TYPERT } from "../lib/typert.host.js";
import { type InvocationDescriptor } from "@deepseek-ai/dsh-typert-protocol/types";
import { isTypertRemoteMethod } from "@deepseek-ai/dsh-typert-protocol/remote-info";
import { documentSchema, checkDocument, flowContentSchema } from "../src/host/storage.ts";
import { runCode } from "../src/host/nodes/judge/code.ts";
import { type ContextSnapshot, type RunStep, type FlowNode, type FlowspaceDocument, type FlowspaceRun, type VariableRecord } from "../src/types.ts";
import { judgeExecutors } from "../src/host/nodes/judge/index.ts";
import { type Context } from "@deepseek-ai/cordis";
import { builtinTemplates, instantiateTemplate, computeSyncPlan, synchronizeTemplate } from "../src/client/templates.ts";
import { tFor } from "../src/client/i18n.ts";
import { snapshotWithContent, mergePrimaryInputs } from "../src/core/nodes/input.ts";
import { type ExecResult } from "../src/core/nodes/types.ts";
import { HumanGateController } from "../src/core/humanGate.ts";
import { createHostState } from "../src/host/state.ts";
import { VariableStore } from "../src/host/variables.ts";
import { DshRuntime } from "../src/host/runtime.ts";
import { inspectEdgePayload } from "../src/host/edgeInspector.ts";
import { packToolName } from "../src/host/packTools.ts";
import { operationToolSchema } from "../src/host/nodes/operations.ts";
import { switchNodeSubtype, SUBTYPE_GROUPS } from "../src/core/nodes/subtypeSwitch.ts";

test("conditions validate operands and evaluate ordered JSON and text rules", () => {
  const config = condition.configSchema.parse({ branches: [
    { id: "a", label: "A", match: "all", rules: [
      { field: "json", path: "$.items[0].score", op: "gt", value: "1" },
      { field: "json", path: "missing", op: "empty" },
    ] },
    { id: "b", label: "B", match: "any", rules: [
      { field: "text", op: "equals", value: "ok" }, { field: "text", op: "contains", value: "items" },
    ] },
  ] });
  assert.equal(conditionRoute(config, '{"items":[{"score":2}]}'), "a");
  assert.equal(conditionRoute(config, '{"items":[]}'), "b");
  assert.equal(conditionRoute(config, "ok"), "b");
  assert.equal(conditionRoute(config, ""), "else");
  for (const operand of [{ op: "regex", value: "[" }, { op: "lt", value: "" }, { op: "equals" }]) {
    assert.equal(condition.configSchema.safeParse({ branches: [{ ...config.branches[0], rules: [{ field: "text", ...operand }] }] }).success, false);
  }
});

test("AI judge retries malformed output once, records both responses and routes low confidence", async () => {
  const config = { ...ai.defaultConfig, provider: "fixture", model: "judge", lowConfidence: { threshold: .8, branch: "review" } };
  const input = "x".repeat(300);
  for (const last of ['{"branch":"pass","reason":"uncertain","confidence":0.6}', '{"branch":"missing","reason":"unknown","confidence":1}']) {
    const outputs = ["invalid", last];
    let attempts = 0;
    const result = await aiJudge({ async *stream(request) {
      assert.equal(request.purpose, "flowspace-judge");
      const text = outputs[attempts++];
      yield { type: "text-delta", index: 0, text };
      yield { type: "usage", usage: { inputTokens: 2, cacheReadTokens: 1, outputTokens: 4 } };
    } }, config, input, new AbortController().signal);
    assert.equal(attempts, 2);
    assert.equal(result.route, last.includes("missing") ? "error" : "review");
    assert.equal(result.verdict.model, config.model);
    assert.equal(result.verdict.inputSummary, input.slice(0, 240));
    assert.deepEqual(result.verdict.rawOutputs, outputs);
    assert.deepEqual(result.telemetry, { stepCount: 2, inputTokens: 6, outputTokens: 8 });
  }
});

test("frozen structured input preserves list order and JSON nulls through strict RPC and import storage", () => {
  const doc = emptyDocument();
  doc.settings.listLimit = 3;
  const source = newNode("note", 0, 0), target = newNode("agent", 400, 0);
  doc.nodes = [source, target];
  const content = contentList([null, { nested: [1, null, ["星图", null]] }, false, "truncated"], 3);
  doc.edges = [{ ...newEdge(source.id, target.id, "reference"), snapshotContent: content }];
  const methods = (TYPERT as { invocations: readonly InvocationDescriptor[] }).invocations;
  const save = methods.find(method => method.namespace === "flowspace" && method.method === "save")!;
  assert.ok(isTypertRemoteMethod(save));
  const wire = sanitizeDocumentForWire(doc);
  assert.notEqual(wire.edges[0].snapshotContent?.items?.[1]?.value, content.items?.[1]?.value);
  const input = JSON.parse(JSON.stringify({ document: wire }));
  const parsed = save.input({ strict: true }).create().parse(input) as { document: typeof doc };
  const restored = documentSchema.parse(save.result.create().parse(parsed.document));
  checkDocument(restored);
  assert.deepEqual(restored.edges[0].snapshotContent, content);
  assert.equal(restored.settings.listLimit, 3);
});

const signal = new AbortController().signal;

const snapshot: ContextSnapshot = {
  id: "input", kind: "conclusion", sourceNodeId: "node-1", sourceSessionId: "session-1",
  title: "Review", text: '雪\n"\\;\u0000🧭\ud800x\udfff', capturedAt: 8123, seq: 0,
};

test("QuickJS receives an independent JSON snapshot preserving optional fields and Unicode", async () => {
  assert.deepEqual(JSON.parse(String(await runCode("input => JSON.stringify(input)", snapshot, 100, signal))), snapshot);
  assert.equal(await runCode("input => input.text", snapshot, 100, signal), snapshot.text);
  assert.equal(await runCode("input => { input.text = 'changed'; return input.seq === 0; }", snapshot, 100, signal), true);
  assert.notEqual(snapshot.text, "changed");
  assert.equal(await runCode("() => false", snapshot, 1000, signal), false);
});

test("the executor reports an unknown branch and preserves the original snapshot fields with route metadata on success", async () => {
  const node = newFlowNode("flowspace/code", 0, 0);
  const input: ContextSnapshot = { ...snapshot, content: { dataType: "record", value: { nested: [null, "雪"] } },
    meta: { reason: "upstream reason" }, taint: "untrusted" };
  const before = structuredClone(input);
  const step: RunStep = { id: "s", requestId: "r", nodeId: node.id, state: "running", iteration: 1,
    task: "", sources: [input], createdAt: 1 };
  const execute = judgeExecutors({} as Context, async () => "")["flowspace/code"];
  const result = await execute(node, step, signal);
  assert.ok("route" in result);
  assert.equal(result.route, "pass");
  assert.deepEqual(result.source, { ...input, meta: { reason: "upstream reason", route: "pass" } });
  assert.notEqual(result.source, input, "verdict metadata is attached to a new envelope");
  assert.equal(result.source.content, input.content, "the original structured payload remains intact");
  assert.deepEqual(input, before, "adding verdict metadata must not mutate the upstream snapshot");
  node.config = { ...node.config, source: "() => 'unknown'" };
  await assert.rejects(execute(node, step, signal), /未知分支/);
});

const gateSlot = "slot-tdd-gate";

const verifierSlot = "slot-tdd-verifier";

const tdd = (locale: "zh" | "en") => builtinTemplates(locale).find(template => template.id === "builtin-tdd-loop")!;

test("revision one instances sync the decision gate while preserving existing sessions, ports, external wires and authored prompts", () => {
  const next = tdd("en");
  const previous = structuredClone(next);
  previous.revision = 1;
  previous.w = 1060;
  previous.nodes = previous.nodes.filter(n => n.id !== gateSlot);
  previous.nodes.find(n => n.id === "slot-tdd-summary")!.x = 744;
  const verifier = previous.nodes.find(n => n.id === verifierSlot)!;
  verifier.instruction =
    "Audit the turn diff and run typecheck + tests independently: cite exact file/line failures for repair, or sign off when clean.";
  verifier.draft = "";
  previous.edges = previous.edges.filter(edge => edge.target !== gateSlot);
  for (const edge of previous.edges.filter(edge => edge.source === gateSlot)) {
    edge.source = verifierSlot;
    delete edge.sourcePort;
  }
  for (const keepTasks of [true, false]) {
    const doc = emptyDocument();
    const group = instantiateTemplate(doc, previous, 82, 37, "TDD");
    const slots = new Map(doc.nodes.filter(n => n.templateSlotId).map(n => [n.templateSlotId, n.id]));
    const live = doc.nodes.find(n => n.id === slots.get(verifierSlot))!;
    live.sessionId = "session-fixture";
    live.draft = "Unsent draft.";
    live.instruction = "Reproduce the Windows failure.";
    const client = newNode("agent", 1500, 700);
    const external = newEdge(live.id, client.id, "continuation");
    doc.nodes.push(client);
    doc.edges.push(external);
    const ports = structuredClone(group.ports);
    checkDocument(doc);
    const plan = computeSyncPlan(doc, group, next);
    assert.deepEqual(plan.added.map(n => n.id), [gateSlot]);
    assert.deepEqual(plan.locked.map(n => n.id), [live.id]);
    synchronizeTemplate(doc, group.id, next, keepTasks);
    checkDocument(doc);
    for (const [slot, id] of slots) assert.equal(doc.nodes.find(n => n.templateSlotId === slot)?.id, id);
    assert.equal(doc.edges.find(e => e.id === external.id), external);
    assert.deepEqual(group.ports, ports);
    assert.equal(live.sessionId, "session-fixture");
    assert.equal(live.draft, "Unsent draft.");
    assert.equal(live.instruction, "Reproduce the Windows failure.\n\n" + tFor("en", "flow_tdd_marker"));
    const gate = doc.nodes.find(n => n.templateSlotId === gateSlot)!;
    assert.ok(doc.edges.some(e => e.source === live.id && e.target === gate.id && e.targetPort === "in"));
    assert.deepEqual(doc.edges.filter(e => e.source === gate.id).map(e => e.sourcePort), ["else", "pass"]);
    const prompt = live.instruction;
    synchronizeTemplate(doc, group.id, next, keepTasks);
    assert.equal(live.instruction, prompt);
    assert.equal(doc.nodes.filter(n => n.templateSlotId === gateSlot).length, 1);
  }
});

const payloadSignal = () => new AbortController().signal;

const sourceNode = newNode("note", 0, 0, "Input");

const text = (value: string) => snapshotWithContent(sourceNode, { dataType: "text", value });

const record = (value = { message: "hello", nested: [null] }) => snapshotWithContent(sourceNode, { dataType: "record", value });

function step(node: FlowNode, sources: ContextSnapshot[], sourcePorts?: string[]): RunStep {
  return { id: "step", requestId: "request", nodeId: node.id, state: "running", iteration: 1, task: "Task", sources, sourcePorts, createdAt: 10 };
}

function execution(doc: FlowspaceDocument, current: RunStep): FlowspaceRun {
  return { id: "run", title: "Run", origin: "canvas", state: "running", createdAt: 1, scope: null,
    roots: [current.nodeId], participants: doc.nodes.map(node => node.id), graph: { nodes: doc.nodes, edges: doc.edges }, steps: [current], tokens: [], notes: [] };
}

function completed(result: ExecResult) {
  assert.ok(!("awaiting" in result));
  if ("awaiting" in result) throw new Error("Unexpected human gate");
  return result;
}

test("all lists concatenate in order with item identity, spill counts and taint", async () => {
  const node = newFlowNode("flowspace/notice", 0, 0);
  const first = snapshotWithContent(sourceNode, contentList(["one", null], 1, ["native-one"]));
  const second = snapshotWithContent(sourceNode, { dataType: "list", items: [
    { key: "large", spill: { locator: "spill://two", preview: "two", bytes: 70_000 }, taint: "untrusted" },
  ] });
  const result = await mergePrimaryInputs(node, step(node, [first, text("ref"), second], ["in", "ref", "in"]));
  assert.deepEqual(result.content?.items, [...first.content!.items!, ...second.content!.items!]);
  assert.equal(result.content?.originalCount, 3);
  assert.equal(result.meta?.mergedCount, 2);
  assert.equal(result.taint, "untrusted");
  assert.equal(result.content?.taint, "untrusted");
  assert.equal(first.meta, undefined);
});

test("colliding list keys receive stable route keys and remain valid persisted content", async () => {
  const node = newFlowNode("flowspace/notice", 0, 0);
  const first = snapshotWithContent(sourceNode, contentList(["same", "first"]));
  const second = snapshotWithContent(sourceNode, contentList(["same", "second"]));
  second.content!.items![0].taint = "untrusted";
  const key = first.content!.items![0].key;
  const inputs = [first, second, { ...second, content: { dataType: "list" as const, items: [{ key, spill: { locator: "spill://item", preview: "same", bytes: 10 } }] } }];
  const merged = await mergePrimaryInputs(node, step(node, inputs));
  const replayed = await mergePrimaryInputs(node, step(node, inputs));
  assert.equal(merged.content?.items?.[0].key, key);
  assert.equal(merged.content?.items?.[1].key, first.content!.items![1].key);
  assert.equal(merged.content?.items?.[3].key, second.content!.items![1].key);
  assert.equal(new Set(merged.content?.items?.map(item => item.key)).size, 5);
  assert.deepEqual(merged.content?.items?.map(item => item.value), ["same", "first", "same", "second", undefined]);
  assert.equal(merged.content?.items?.[2].taint, "untrusted");
  assert.equal(merged.content?.items?.[4].spill?.locator, "spill://item");
  assert.deepEqual(merged.content, replayed.content);
  assert.deepEqual(flowContentSchema.parse(JSON.parse(JSON.stringify(merged.content))), merged.content);
});

test("condition, code and AI judges forward typed payloads with route and verdict metadata", async () => {
  const input = snapshotWithContent(sourceNode, contentList([{ value: null }, "second"]));
  const ctx = { llm: { async *stream() {
    yield { type: "text-delta", index: 0, text: '{"branch":"pass","reason":"matched criteria","confidence":0.9}' };
  } } };
  const executors = judgeExecutors(ctx as never, async sources => sources.map(source => source.text).join("\n\n"));
  for (const type of ["condition", "code", "ai-judge"] as const) {
    const node = newFlowNode("flowspace/" + type, 0, 0);
    if (type === "condition") node.config = { ...node.config, branches: [{ id: "pass", label: "Passed", match: "all", rules: [{ field: "text", op: "contains", value: "second" }] }] };
    if (type === "code") node.config = { ...node.config, source: "input => input.content.dataType === 'list'" };
    if (type === "ai-judge") node.config = { ...node.config, provider: "fixture", model: "judge" };
    const result = completed(await executors[node.flowType!](node, step(node, [input]), payloadSignal()));
    assert.equal(result.route, "pass", type);
    assert.equal(result.source.content, input.content, type);
    assert.equal(result.source.meta?.route, "pass", type);
    assert.equal(input.meta, undefined);
    if (type === "ai-judge") {
      assert.equal(result.source.meta?.reason, "matched criteria");
      assert.equal(result.source.meta?.confidence, 0.9);
    }
  }
});

test("human choice retains a record, and human scoring reviews all merged inputs", async () => {
  const results: Array<Exclude<ExecResult, { awaiting: unknown }>> = [];
  const gate = new HumanGateController({ runtime: {} as never, store: { changed: async () => {} } as never,
    isDisposed: () => false, schedule() {}, clearTimer() {}, execute() {}, finishExecStep: async (_run, _step, result) => { results.push(result); } });
  const choice = newFlowNode("flowspace/human-choice", 0, 0), input = record();
  const current = step(choice, [text("reference"), input], ["ref", "in"]);
  current.state = "awaiting"; current.human = { question: "Select", options: ["pass"] };
  await gate.answer(execution({ ...emptyDocument(), nodes: [choice] }, current), current.id, "pass");
  assert.deepEqual(results[0].source.content, input.content);
  assert.equal(results[0].source.meta?.route, "pass");
  const score = newFlowNode("flowspace/human-score", 0, 0);
  const source = await gate.humanSource(score, step(score, [snapshotWithContent(sourceNode, contentList(["one"])), snapshotWithContent(sourceNode, contentList(["two"]))], ["in", "in"]), { score: 5 });
  assert.deepEqual(source.content?.value, { score: 5, reviewed: ["one", "two"] });
  assert.equal(source.meta?.mergedCount, 2);
});

function fixture(source: FlowNode, slot: "identity" | "context" | "inject" | "skill" | "tool" | "check" = "context") {
  const state = createHostState(), target = newNode("agent", 800, 0);
  state.doc.nodes = [source, target];
  const edge = { ...newEdge(source.id, target.id, "reference"), slot };
  state.doc.edges = [edge];
  const values = new Map<string, VariableRecord>();
  const variables = new VariableStore({ get: key => values.get(key), entries: () => values.entries(), put: async (key, value) => { values.set(key, value); } } as never,
    () => state.doc, () => state.runs, () => {}, () => {});
  const runtime = new DshRuntime({} as never, id => state.doc.nodes.find(node => node.id === id), {} as never, new Map(),
    { get: () => undefined, entries: () => new Map().entries(), put: async () => {} }, () => 100, async () => "compass\nsundial", { document: () => state.doc });
  let invalidated = 0;
  const deps = { state, ctx: {} as never, runtime, variables,
    references: { invalidateFileFingerprints() { invalidated++; }, computeSourceVersions: () => ({}), referenceVersion: () => "current" } as never,
    workspaceFs: { resolveWorkspaceRoot: () => "/workspace", readBoundedText: async () => { throw new Error("unneeded disk preview"); } } as never,
    readPack: async (node: FlowNode) => snapshotWithContent(node, { dataType: "text", value: "package read: 42" }) };
  return { state, source, target, edge, deps, variables, inspect: () => inspectEdgePayload(deps, { edgeId: edge.id }), invalidated: () => invalidated };
}

test("X-Ray reads each material slot and reports its freshness", async () => {
  for (const slot of ["identity", "context", "inject", "skill"] as const) {
    const f = fixture({ ...newNode("note", 0, 0), text: `${slot} navigation compass` }, slot);
    const before = structuredClone(f.state.doc);
    const value = await f.inspect();
    assert.equal(value.content, `${slot} navigation compass`);
    assert.equal(value.freshness, slot === "inject" ? "pending" : "live");
    assert.match(value.summary, new RegExp("\[" + slot + "\]"));
    assert.equal(f.invalidated(), slot === "inject" ? 1 : 0);
    assert.deepEqual(f.state.doc, before, "inspection never mutates sent versions");
  }
});

test("X-Ray tool reports stable name, named parameters, fixed argument and approval policy", async () => {
  const source = newFlowNode("flowspace/exec-terminal", 0, 0);
  source.config = { ...source.config, program: "node", cwd: "/project", parameters: [
    { name: "option", source: "fixed", value: "-p" }, { name: "expression", source: "human", value: "" }] };
  const f = fixture(source, "tool");
  const value = await f.inspect();
  assert.match(value.content, new RegExp(packToolName(source, f.edge.id, { toolSchema: operationToolSchema(source) })));
  assert.match(value.content, /node -p <expression>/); assert.match(value.content, /\/project/);
  assert.deepEqual(JSON.parse(value.content.split("参数 Schema：\n")[1]).required, ["expression"]);
  assert.match(value.content, /每次调用前审批/); assert.equal(value.freshness, "live");
  f.edge.ask = false; assert.match((await f.inspect()).content, /按当前授权调用.*受污染会话始终需要审批/);
});

test("X-Ray expands Loadout with effective names and read-only revocation", async () => {
  const source = newFlowNode("flowspace/loadout", 0, 0), f = fixture(source);
  const note = { ...newNode("note", 0, 200), title: "Course notebook", text: "north" };
  const operation = newFlowNode("flowspace/exec-git", 0, 400); operation.title = "Course commit";
  f.state.doc.nodes.push(note, operation);
  f.state.doc.edges.push({ ...newEdge(note.id, source.id, "reference"), slot: "context", permission: "edit" },
    { ...newEdge(operation.id, source.id, "reference"), slot: "tool" });
  let value = await f.inspect();
  assert.match(value.content, /生效装配：2 项/); assert.match(value.content, /\[context\] Course notebook/);
  assert.match(value.content, /note_read \/ note_write/); assert.match(value.content, /fs_flowspace_exec_git_[a-f0-9]{10}/);
  assert.equal(value.freshness, "live");
  f.edge.readOnlyOverride = true; value = await f.inspect();
  assert.match(value.content, /仅只读降权/); assert.match(value.content, /副作用工具已禁用/);
  assert.doesNotMatch(value.content, /note_write/);
});

test("switchNodeSubtype migrates compatible fields within each family and reports dropped non-default fields", () => {
  assert.deepEqual(SUBTYPE_GROUPS.map((g) => g.id), ["judge", "human", "list-source", "list-transform"]);

  // 1. Judge group: condition -> ai-judge preserves branch IDs/labels and rejects cross-group switch
  const cond = newFlowNode("flowspace/condition", 0, 0, "zh");
  cond.config = {
    branches: [
      { id: "pass", label: "通过", match: "all", rules: [{ field: "text", op: "contains", value: "OK" }] },
      { id: "fix", label: "返工", match: "any", rules: [{ field: "text", op: "contains", value: "ERR" }] },
    ],
  };
  const toAi = switchNodeSubtype(cond, "flowspace/ai-judge", "zh");
  assert.equal(toAi.patch.flowType, "flowspace/ai-judge");
  assert.deepEqual(
    ((toAi.patch.config as { branches: Array<{ id: string; label: string }> }).branches).map((b) => [b.id, b.label]),
    [["pass", "通过"], ["fix", "返工"]],
  );

  // 2. Human group: human-form -> human-review preserves question/fields/timeoutSec; -> human-choice drops non-default fields
  const form = newFlowNode("flowspace/human-form", 0, 0, "zh");
  form.config = {
    ...form.config,
    question: "请复核结论",
    timeoutSec: 120,
    fields: [{ name: "notes", label: "备注", type: "text", required: true }],
  };
  const toReview = switchNodeSubtype(form, "flowspace/human-review", "zh");
  assert.equal((toReview.patch.config as Record<string, unknown>).question, "请复核结论");
  assert.equal((toReview.patch.config as Record<string, unknown>).timeoutSec, 120);
  const toChoice = switchNodeSubtype(form, "flowspace/human-choice", "zh");
  assert.equal((toChoice.patch.config as Record<string, unknown>).question, "请复核结论");
  assert.ok(toChoice.droppedFields.includes("fields"), `expected fields in droppedFields, got ${JSON.stringify(toChoice.droppedFields)}`);

  // 3. List-source group: split(code-blocks) -> parse preserves code-blocks as kind
  const split = newFlowNode("flowspace/split", 0, 0, "zh");
  split.config = { ...split.config, mode: "code-blocks", delimiter: "---" };
  const toParse = switchNodeSubtype(split, "flowspace/parse", "zh");
  assert.equal((toParse.patch.config as Record<string, unknown>).kind, "code-blocks");
  assert.ok(toParse.droppedFields.includes("delimiter"));

  // 4. List-transform group: map -> filter preserves schema-valid mode/code
  const mapNode = newFlowNode("flowspace/map", 0, 0, "zh");
  mapNode.config = { ...mapNode.config, mode: "code", code: { source: "(input) => Boolean(input.item)", timeoutMs: 2500 } };
  const toFilter = switchNodeSubtype(mapNode, "flowspace/filter", "zh");
  assert.equal(toFilter.patch.flowType, "flowspace/filter");
  assert.deepEqual((toFilter.patch.config as Record<string, unknown>).code, { source: "(input) => Boolean(input.item)", timeoutMs: 2500 });

  // Cross-group switch must reject
  assert.throws(() => switchNodeSubtype(cond, "flowspace/human-choice", "zh"), /不能切换/);
});

test("event inspection distinguishes pending records and frozen run endpoints after reconnection", async () => {
  const f = fixture({ ...newNode("agent", 0, 0), draft: "private draft" });
  const edge = newEdge(f.source.id, f.target.id, "event"); f.state.doc.edges = [edge];
  const inspect = (runId?: string) => inspectEdgePayload(f.deps, { edgeId: edge.id, runId });
  assert.equal((await inspect()).content, "");
  const graph = structuredClone(f.state.doc);
  const record = snapshotWithContent(f.source, { dataType: "record", value: { kind: "done" } });
  f.state.runs.push({ id: "history", graph, steps: [], tokens: [{ edgeId: edge.id, source: record }] } as unknown as FlowspaceRun);
  const newTarget = newNode("agent", 200, 0, "different receiver");
  f.state.doc.nodes.push(newTarget); edge.target = newTarget.id;
  assert.equal((await inspect()).freshness, "event_waiting_payload");
  const sent = await inspect("history");
  assert.equal(sent.freshness, "event_delivered_payload");
  assert.equal(sent.targetTitle, f.target.title); assert.equal(sent.content, record.text);
});
