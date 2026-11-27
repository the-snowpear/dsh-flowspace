import assert from "node:assert/strict";
import test from "node:test";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import type { ContentSpillTable } from "../src/host/content.ts";
import { shortHash } from "../src/host/dshServices.ts";
import { ReferenceService } from "../src/host/referenceService.ts";
import { DocumentService } from "../src/host/documentService.ts";
import { createFanoutPair } from "../src/core/fanout.ts";
import { previewDataNode } from "../src/host/dataPreview.ts";
import { DshRuntime } from "../src/host/runtime.ts";
import { createHostState } from "../src/host/state.ts";
import type { FlowNode, FlowspaceDocument, RunStep } from "../src/types.ts";

function runtimeFixture(doc: FlowspaceDocument, ctx: object = {}, options: {
  gate?: NonNullable<ConstructorParameters<typeof DshRuntime>[7]>;
  readFile?: ConstructorParameters<typeof DshRuntime>[6];
} = {}) {
  const records = new Map<string, NonNullable<ReturnType<ContentSpillTable["get"]>>>();
  const table: ContentSpillTable = { get: id => records.get(id), entries: () => records.entries(),
    put: async (id, value) => { records.set(id, value); } };
  return new DshRuntime(ctx as never, id => doc.nodes.find(node => node.id === id), {} as never,
    new Map(), table, () => doc.settings.listLimit, options.readFile, { document: () => doc, ...options.gate });
}

for (const kind of ["note", "board", "git", "changes", "terminal", "display"] as const) {
  test("Step 2 Runtime reads the latest " + kind + " for both Agent and Flow targets without mutating frozen graphs", async () => {
    const doc = emptyDocument(), source = { ...newNode(kind, 0, 0), text: "original material", sourceSeq: 3 };
    if (kind === "board") source.columns = [{ id: "todo", name: "Todo", role: "todo", cards: [{ id: "a", text: "original material" }] }];
    const agent = newNode("agent", 800, 0), flow = newFlowNode("flowspace/split", 800, 300);
    doc.nodes = [source, agent, flow];
    doc.edges = [agent, flow].map(target => newEdge(source.id, target.id, "reference"));
    const frozen = structuredClone({ nodes: doc.nodes, edges: doc.edges }), before = structuredClone(frozen);
    const runtime = runtimeFixture(doc);
    doc.nodes[0] = { ...source, title: "Latest title", text: "latest material", taint: "untrusted", sourceSeq: 8,
      ...(kind === "board" ? { columns: [{ id: "done", name: "Done", role: "done" as const,
        cards: [{ id: "a", text: "latest material", done: true }] }] } : {}) };
    for (const target of frozen.nodes.slice(1)) {
      const edge = frozen.edges.find(edge => edge.target === target.id)!;
      const captured = await runtime.reference(frozen.nodes[0], edge, target);
      assert.match(captured.text, /latest material/);
      assert.doesNotMatch(captured.text, /original material/);
      assert.equal(captured.title, "Latest title");
      assert.equal(captured.taint, "untrusted");
      if (kind === "board") assert.equal(captured.content?.items?.[0].value &&
        (captured.content.items[0].value as { text: string }).text, "latest material");
      else assert.equal(captured.seq, kind === "changes" || kind === "terminal" ? undefined : 8);
    }
    assert.deepEqual(frozen, before);
  });
}

test("Step 2 Runtime resolves current constant and rule-data configuration and upstream materials", async () => {
  const doc = emptyDocument(), note = { ...newNode("note", 0, 0), text: "old\nlines" };
  const split = newFlowNode("flowspace/split", 400, 0), constant = newFlowNode("flowspace/constant", 0, 300);
  constant.config = { mode: "text", value: "old constant" };
  const agent = newNode("agent", 800, 0), flow = newFlowNode("flowspace/join", 800, 300);
  doc.nodes = [note, split, constant, agent, flow];
  doc.edges = [{ ...newEdge(note.id, split.id, "reference"), targetPort: "ref" },
    newEdge(split.id, agent.id, "reference"), newEdge(split.id, flow.id, "reference"),
    newEdge(constant.id, agent.id, "reference"), newEdge(constant.id, flow.id, "reference")];
  const frozen = structuredClone({ nodes: doc.nodes, edges: doc.edges }), before = structuredClone(frozen);
  doc.nodes[0] = { ...note, text: "new|material", taint: "untrusted" };
  doc.nodes[1] = { ...split, config: { ...split.config, mode: "delimiter", delimiter: "|" } };
  doc.nodes[2] = { ...constant, config: { mode: "text", value: "latest constant" } };
  const runtime = runtimeFixture(doc);
  for (const target of frozen.nodes.slice(3)) {
    const splitEdge = frozen.edges.find(edge => edge.source === split.id && edge.target === target.id)!;
    const captured = await runtime.reference(frozen.nodes[1], splitEdge, target);
    assert.deepEqual(captured.content?.items?.map(item => item.value), ["new", "material"]);
    assert.equal(captured.taint, "untrusted");
    const constantEdge = frozen.edges.find(edge => edge.source === constant.id && edge.target === target.id)!;
    assert.equal((await runtime.reference(frozen.nodes[2], constantEdge, target)).text, "latest constant");
  }
  assert.deepEqual(frozen, before);
});

test("Step 2 Runtime reads live file references while preview preserves the caller's candidate selection", async () => {
  const doc = emptyDocument(), file = { ...newNode("file", 0, 0), selectedItems: ["old.md"], cwd: "/workspace" };
  const split = newFlowNode("flowspace/split", 400, 0), join = newFlowNode("flowspace/join", 400, 300);
  doc.nodes = [file, split, join];
  const textEdge = newEdge(file.id, split.id, "reference"), listEdge = newEdge(file.id, join.id, "reference");
  doc.edges = [textEdge, listEdge];
  const frozenFile = structuredClone(file), reads: Array<[string, string | undefined]> = [];
  doc.nodes[0] = { ...file, selectedItems: ["new.md", "appendix.md"], cwd: "/current", taint: "untrusted" };
  const runtime = runtimeFixture(doc, {}, { readFile: async (path, cwd) => {
    reads.push([path, cwd]); return path === "new.md" ? "current file body" : "appendix body";
  } });
  const text = await runtime.reference(frozenFile, textEdge, structuredClone(split));
  assert.equal(text.text, "current file body\nappendix body");
  assert.equal(text.taint, "untrusted");
  assert.deepEqual(reads, [["new.md", "/current"], ["appendix.md", "/current"]]);
  const list = await runtime.reference(frozenFile, listEdge, structuredClone(join));
  assert.deepEqual(list.content?.items?.map(item => item.value), ["new.md", "appendix.md"]);
  reads.length = 0;
  const preview = await runtime.previewFile(frozenFile, textEdge, structuredClone(split), 1);
  assert.equal(preview.text, "appendix body");
  assert.equal(preview.taint, undefined);
  assert.deepEqual(reads, [["old.md", "/workspace"]]);
  assert.deepEqual(frozenFile.selectedItems, ["old.md"]);
});

test("Step 2 candidate file previews use new source and target configuration without consulting the live document", async () => {
  const doc = emptyDocument(), file = { ...newNode("file", 0, 0), selectedItems: ["old.txt"], cwd: "/old" };
  const oldTarget = newFlowNode("flowspace/join", 400, 0);
  doc.nodes = [file, oldTarget];
  const candidateTarget = { ...newFlowNode("flowspace/split", 400, 0), id: oldTarget.id };
  const candidateFile = { ...file, selectedItems: ["next.txt"], cwd: "/next", taint: "untrusted" as const };
  const edge = { ...newEdge(file.id, oldTarget.id, "reference"), targetPort: "ref" };
  const reads: string[] = [];
  const runtime = runtimeFixture(doc, {}, { readFile: async (path, cwd) => {
    reads.push(cwd + "/" + path); return "compass\nsundial";
  } });
  const changed = await runtime.previewFile(candidateFile, edge, candidateTarget, 100);
  assert.equal(changed.text, "compass\nsundial");
  assert.equal(changed.taint, "untrusted");
  const addedFile = { ...candidateFile, id: "new-unsaved-file" };
  assert.equal((await runtime.previewFile(addedFile, { ...edge, source: addedFile.id }, candidateTarget, 100)).text, changed.text);
  assert.deepEqual(reads, ["/next/next.txt", "/next/next.txt"]);
  await assert.rejects(runtime.reference(addedFile, { ...edge, source: addedFile.id }, candidateTarget), /引用来源节点已删除/);
  const candidate = { ...doc, nodes: [candidateFile, candidateTarget], edges: [edge] };
  const preview = await previewDataNode({} as never, runtime, candidate, [], { nodeId: candidateTarget.id }, new AbortController().signal);
  assert.equal(preview.state, "ready");
  assert.equal(preview.count, 2);
  assert.deepEqual(doc.nodes[0].selectedItems, ["old.txt"]);
  const display = { ...newNode("display", 0, 0), fixed: false, text: "candidate capture" };
  doc.nodes.push(display, { ...newNode("note", 0, 0), id: "old-source", text: "stale document material" });
  doc.edges = [newEdge("old-source", display.id, "reference")];
  assert.equal((await runtime.previewFile(display, newEdge(display.id, candidateTarget.id, "reference"), candidateTarget, 100)).text, "candidate capture");
});

test("Step 2 saveDocument reconciles new and changed file fanout drafts before committing the candidate document", async t => {
  const state = createHostState(), tables = new Map<string, Map<string, unknown>>();
  const domain = { table(name: string) {
    const values = tables.get(name) ?? new Map(); tables.set(name, values);
    return { get: (id: string) => values.get(id), keys: () => values.keys(), entries: () => values.entries(),
      put: async (id: string, value: unknown) => { values.set(id, value); }, delete: async (id: string) => { values.delete(id); } };
  } };
  const reads: string[] = [];
  const runtime = new DshRuntime({} as never, id => state.doc.nodes.find(node => node.id === id), {} as never,
    new Map(), { get: () => undefined, entries: () => new Map().entries(), put: async () => {} }, () => 100, async (path, cwd) => {
      reads.push(cwd + "/" + path);
      return path === "new.txt" ? "compass\nsundial" : "sextant\nastrolabe\nmap";
    }, { document: () => state.doc });
  const service = new DocumentService({ state, domain, ctx: {}, arena: {}, runtime, teams: { isLead: () => false },
    teamAssets: { addImported: async () => {} }, workspaceFs: { trackWorktree() {} }, publish() {},
    getScheduler: () => ({ transact: async <T>(fn: () => Promise<T>) => fn() }),
    getContainers: () => ({ changes: () => [] }), getDataFileWatch: () => ({ sync: async () => {} }),
    getReferences: () => ({ invalidateFileFingerprints() {}, pruneToolRestrictions() {}, syncLiveReferenceVersions() {} }),
  } as never);
  t.after(() => service.dispose());
  const next = structuredClone(state.doc), file = { ...newNode("file", 0, 0), selectedItems: ["new.txt"], cwd: "/draft" };
  const split = newFlowNode("flowspace/split", 400, 0);
  next.nodes.push(file, split);
  next.edges.push({ ...newEdge(file.id, split.id, "reference"), targetPort: "ref" });
  const { fan } = createFanoutPair(next, 800, 0, { sourceId: split.id, sourceKind: "reference" });
  await service.saveDocument(next);
  const lanes = () => state.doc.nodes.filter(node => node.generatedBy === fan.id).map(node => node.itemTitle);
  assert.deepEqual(lanes(), ["compass", "sundial"]);
  assert.deepEqual(reads, ["/draft/new.txt"]);
  const changed = structuredClone(state.doc);
  Object.assign(changed.nodes.find(node => node.id === file.id)!, { selectedItems: ["changed.txt"], cwd: "/changed" });
  await service.saveDocument(changed);
  assert.deepEqual(lanes(), ["sextant", "astrolabe", "map"]);
  assert.deepEqual(reads, ["/draft/new.txt", "/changed/changed.txt"]);
  assert.deepEqual(next.nodes.find(node => node.id === file.id)!.selectedItems, ["new.txt"]);
});

test("Step 2 Runtime keeps explicit snapshots, including empty text, ahead of current boards, agents and rule data", async () => {
  const doc = emptyDocument(), agent = { ...newNode("agent", 0, 0), sessionId: "must-not-read" };
  const board = newNode("board", 0, 300), constant = newFlowNode("flowspace/constant", 0, 600);
  constant.config = { mode: "text", value: "live material" };
  const target = newFlowNode("flowspace/split", 800, 0);
  doc.nodes = [agent, board, constant, target];
  const runtime = runtimeFixture(doc);
  for (const source of [agent, board, constant]) {
    const edge = { ...newEdge(source.id, target.id, "reference"), snapshotText: "",
      ...(source.kind === "board" ? { sourceItemKey: board.columns![0].cards[0].id } : {}) };
    const empty = await runtime.reference(structuredClone(source), edge, target);
    assert.equal(empty.text, "");
    assert.equal(empty.version, shortHash(""));
    const record = { dataType: "record" as const, value: { frozen: [null, "exact"] }, taint: "untrusted" as const };
    const structured = await runtime.reference(source, { ...edge, snapshotContent: record, snapshotText: "frozen preview" }, target);
    assert.deepEqual(structured.content, record);
    assert.equal(structured.text, "frozen preview");
    assert.equal(structured.taint, "untrusted");
    assert.equal(structured.content?.taint, "untrusted");
  }
});

test("Step 2 Runtime rejects deleted live materials while explicit frozen references remain readable", async () => {
  const doc = emptyDocument(), source = { ...newNode("note", 0, 0), text: "deleted private material" };
  const display = { ...newNode("display", 400, 0), fixed: false, text: "previous display capture" };
  const target = newFlowNode("flowspace/split", 800, 0);
  doc.nodes = [source, display, target];
  const input = newEdge(source.id, display.id, "reference"), consumer = newEdge(source.id, target.id, "reference");
  doc.edges = [input, consumer];
  const runtime = runtimeFixture(doc), original = structuredClone(source);
  doc.nodes = doc.nodes.filter(node => node.id !== source.id);
  await assert.rejects(runtime.reference(original, consumer, target), /引用来源节点已删除/);
  await assert.rejects(runtime.reference(display), /引用来源节点已删除/);
  assert.equal((await runtime.reference(original, { ...consumer, snapshotText: "" }, target)).text, "");
  input.snapshotText = "captured display source";
  assert.equal((await runtime.reference(display)).text, "captured display source");
  doc.edges = doc.edges.filter(edge => edge.id !== input.id);
  assert.equal((await runtime.reference(display)).text, "previous display capture", "a disconnected card retains its presentation");
  assert.equal(original.text, "deleted private material");
});

test("Step 2 Runtime follows real display inputs through material and source changes, disconnects and nested displays", async () => {
  const doc = emptyDocument(), first = { ...newNode("note", 0, 0), text: "first live material" };
  const next = { ...newNode("note", 0, 300), text: "replacement material", taint: "untrusted" as const };
  const display = { ...newNode("display", 400, 0), fixed: false, text: "local capture", sourceSeq: 5 };
  const nested = { ...newNode("display", 800, 0), fixed: false, text: "nested local" };
  doc.nodes = [first, next, display, nested];
  const input = newEdge(first.id, display.id, "reference");
  doc.edges = [input, newEdge(display.id, nested.id, "reference")];
  const runtime = runtimeFixture(doc), frozen = structuredClone(display);
  const initial = await runtime.reference(frozen);
  assert.equal(initial.text, "first live material");
  assert.deepEqual([initial.sourceNodeId, initial.title, initial.referenceKind], [display.id, display.title, "display"]);
  input.source = next.id;
  const replacement = await runtime.reference(frozen);
  assert.equal(replacement.text, "replacement material");
  assert.equal(replacement.taint, "untrusted");
  assert.equal((await runtime.reference(nested)).text, "replacement material");
  doc.edges = doc.edges.filter(edge => edge.id !== input.id);
  const disconnected = await runtime.reference(frozen);
  assert.equal(disconnected.text, "local capture");
  assert.equal(disconnected.seq, 5);
  assert.equal(frozen.sourceNodeId, undefined);
});

test("Step 2 fixed and pinned displays retain their own captures, while live display inputs honor structured and empty snapshots", async () => {
  const doc = emptyDocument(), source = { ...newNode("agent", 0, 0), sessionId: "must-not-capture" };
  const fixed = { ...newNode("display", 400, 0), text: "fixed capture", sourceSeq: 7 };
  const pinned = { ...newNode("display", 400, 300), fixed: false, pinned: true, text: "pinned capture", sourceSeq: 8 };
  const live = { ...newNode("display", 400, 600), fixed: false, text: "stale capture" };
  const structured = { ...newNode("display", 400, 900), fixed: false, text: "stale structured" };
  const record = { dataType: "record" as const, value: { accepted: [null, "fixed"] }, taint: "untrusted" as const };
  doc.nodes = [source, fixed, pinned, live, structured];
  doc.edges = [fixed, pinned, live].map(target => ({ ...newEdge(source.id, target.id, "reference"), snapshotText: "" }));
  doc.edges.push({ ...newEdge(source.id, structured.id, "reference"), snapshotContent: record } as typeof doc.edges[number]);
  const runtime = runtimeFixture(doc);
  assert.deepEqual([(await runtime.reference(fixed)).text, (await runtime.reference(fixed)).seq], ["fixed capture", 7]);
  assert.deepEqual([(await runtime.reference(pinned)).text, (await runtime.reference(pinned)).seq], ["pinned capture", 8]);
  assert.equal((await runtime.reference(live)).text, "");
  assert.deepEqual((await runtime.reference(structured)).content, record);
  const outer = await runtime.reference(fixed, { ...newEdge(fixed.id, "consumer", "reference"), snapshotText: "consumer snapshot" });
  assert.equal(outer.text, "consumer snapshot", "the consumer's own frozen wire stays authoritative");
});

test("Step 2 Runtime uses live Agent bindings for references while capture keeps frozen continuation origins and detail relations", async () => {
  const doc = emptyDocument(), oldAgent = { ...newNode("agent", 0, 0), sessionId: "original-session" };
  const other = { ...newNode("agent", 0, 300), sessionId: "other-session" };
  const display = { ...newNode("display", 400, 0), fixed: false, text: "old display" };
  const detail = { ...newNode("detail", 400, 300), sourceNodeId: oldAgent.id, text: "old detail" };
  const pinnedDetail = { ...detail, id: "pinned-detail", pinned: true, text: "pinned detail" };
  doc.nodes = [{ ...oldAgent, sessionId: "current-session" }, other, display, detail, pinnedDetail];
  doc.edges = [newEdge(oldAgent.id, display.id, "reference"), newEdge(other.id, detail.id, "reference")];
  const observed: string[] = [];
  const runtime = runtimeFixture(doc, { sessionQuery: { observeSession: async (sessionId: string) => {
    observed.push(sessionId);
    return { cursor: 10, [Symbol.dispose]() {}, events: [{ type: "assistant/message", seq: 9,
      data: { interrupted: false, message: { content: [{ type: "text", text: sessionId + " output" }] } } }] };
  } } });
  assert.equal((await runtime.reference(oldAgent)).sourceSessionId, "current-session");
  assert.equal((await runtime.reference(display)).text, "current-session output");
  assert.equal((await runtime.reference(detail)).text, "current-session output", "detail follows sourceNodeId, not an incoming wire");
  assert.equal((await runtime.reference(pinnedDetail)).text, "pinned detail");
  assert.equal((await runtime.capture(oldAgent, "conclusion")).sourceSessionId, "original-session");
  assert.deepEqual(observed, ["current-session", "current-session", "current-session", "original-session"]);
  assert.equal(oldAgent.sessionId, "original-session");
});

test("Step 2 Runtime detects a display reference cycle at the executing reference boundary", async () => {
  const doc = emptyDocument(), first = { ...newNode("display", 0, 0), fixed: false };
  const second = { ...newNode("display", 400, 0), fixed: false };
  doc.nodes = [first, second];
  doc.edges = [newEdge(first.id, second.id, "reference"), newEdge(second.id, first.id, "reference")];
  await assert.rejects(runtimeFixture(doc).reference(first), /展示引用不能构成循环/);
});

test("Step 2 ReferenceService versions and prepares empty frozen snapshots without reading live sources", async () => {
  const state = createHostState(), target = { ...newNode("agent", 800, 0), sessionId: "target-session" };
  const note = { ...newNode("note", 0, 0), text: "live note" }, board = newNode("board", 0, 300);
  const agent = { ...newNode("agent", 0, 600), sessionId: "must-not-read" };
  const constant = newFlowNode("flowspace/constant", 0, 900), variable = newFlowNode("flowspace/variable", 0, 1200);
  constant.config = { mode: "text", value: "must-not-transform" };
  const sources = [note, board, agent, constant, variable];
  state.doc.nodes = [...sources, target];
  state.doc.edges = sources.map(source => ({ ...newEdge(source.id, target.id, "reference"), slot: "inject" as const,
    snapshotText: "", ...(source.kind === "board" ? { sourceItemKey: board.columns![0].cards[0].id } : {}) }));
  const runtime = runtimeFixture(state.doc), targets: Array<FlowNode | undefined> = [];
  const reference = runtime.reference.bind(runtime);
  runtime.reference = async (node, edge, targetNode, limit) => {
    targets.push(targetNode); return reference(node, edge, targetNode, limit);
  };
  const service = new ReferenceService({ state, runtime, variables: { reference() { throw new Error("frozen variable was read live"); } } } as never);
  const versions = Object.fromEntries(sources.map(source => [source.id, source.id + ":live"]));
  for (const edge of state.doc.edges) {
    assert.equal(service.referenceVersion(edge, sources.find(source => source.id === edge.source), versions), edge.source + ":" + shortHash(""));
  }
  const prepared = await service.prepareReferences(target.sessionId);
  assert.equal(prepared.length, sources.length);
  assert.ok(prepared.every(entry => entry.snapshot.text === ""));
  assert.ok(prepared.every(entry => entry.version === entry.snapshot.sourceNodeId + ":" + shortHash("")));
  assert.deepEqual(targets, sources.map(() => target));
  for (const edge of state.doc.edges) assert.equal(edge.currentVersion, edge.source + ":" + shortHash(""));
});

test("Step 2 ReferenceService passes the live receiving node when preparing ordinary runtime materials", async () => {
  const state = createHostState(), target = { ...newNode("agent", 400, 0), sessionId: "receiver" };
  const note = { ...newNode("note", 0, 0), text: "live attached note" };
  state.doc.nodes = [note, target];
  state.doc.edges = [{ ...newEdge(note.id, target.id, "reference"), slot: "inject" }];
  const runtime = runtimeFixture(state.doc), original = runtime.reference.bind(runtime), targets: Array<FlowNode | undefined> = [];
  runtime.reference = async (source, edge, receiver, limit) => { targets.push(receiver); return original(source, edge, receiver, limit); };
  const service = new ReferenceService({ state, runtime } as never);
  const prepared = await service.prepareReferences(target.sessionId);
  assert.deepEqual(prepared.map(entry => entry.snapshot.text), ["live attached note"]);
  assert.deepEqual(targets, [target]);
});

for (const status of ["idle", "running"] as const) {
  test("Step 2 Runtime retryCheck steers only the final failed feedback to an " + status + " native Agent", async () => {
    const doc = emptyDocument(), node = { ...newNode("agent", 0, 0), sessionId: "bound-session" };
    const check = newFlowNode("flowspace/condition", 400, 0), other = newFlowNode("flowspace/code", 400, 300);
    check.title = "Current acceptance"; other.title = "Current code check";
    doc.nodes = [node, check, other];
    const messages: UserMessage[] = [], order: string[] = [];
    const agent = { id: node.sessionId, status, steer(message: UserMessage) { order.push("steer"); messages.push(message); } };
    const runtime = runtimeFixture(doc, { sessionController: {
      resolveAgent: async (id: string) => { assert.equal(id, node.sessionId); return { agent }; },
      prompt: async () => { throw new Error("retry replayed the original prompt"); },
    } }, { gate: { beforeInput: async (id, sources) => {
      assert.equal(id, node.sessionId); assert.deepEqual(sources, []); order.push("beforeInput");
    } } });
    const step: RunStep = { id: "same-step", nodeId: node.id, requestId: "new-retry-request", sessionId: node.sessionId,
      state: "running", iteration: 1, createdAt: 1, task: "ORIGINAL TASK MUST NOT REPLAY", sources: [], checkRetries: 1,
      checks: [
        { nodeId: check.id, edgeId: "first", round: 1, ok: false, feedback: "STALE FAILURE", at: 1 },
        { nodeId: check.id, edgeId: "first", round: 2, ok: false, feedback: "repair current answer", at: 2 },
        { nodeId: other.id, edgeId: "second", round: 2, ok: false, error: "latest checker failed", at: 3 },
        { nodeId: other.id, edgeId: "passed", round: 2, ok: true, feedback: "PASSED FEEDBACK", at: 4 },
      ] };
    const before = structuredClone(step);
    await runtime.retryCheck(step);
    assert.equal(messages.length, 1);
    assert.deepEqual(order, ["beforeInput", "steer"]);
    const message = messages[0];
    assert.equal(message.id, step.requestId);
    assert.deepEqual(message.source, { kind: "flowspace-check", form: "instructions", nodeId: node.id,
      requestId: step.requestId, round: 3 });
    const body = message.content[0];
    assert.equal(body.type, "text");
    if (body.type !== "text") throw new Error("expected feedback text");
    assert.match(body.text, /Current acceptance: repair current answer/);
    assert.match(body.text, /Current code check: latest checker failed/);
    assert.doesNotMatch(body.text, /STALE FAILURE|PASSED FEEDBACK|ORIGINAL TASK MUST NOT REPLAY/);
    assert.deepEqual(step, before, "steering retains the same RunStep and does not edit frozen sources or task");
  });
}

test("Step 2 Runtime retryCheck preserves untrusted feedback and rejects unavailable Agents", async () => {
  const doc = emptyDocument(), node = { ...newNode("agent", 0, 0), sessionId: "session" }, messages: UserMessage[] = [];
  doc.nodes = [node];
  const step: RunStep = { id: "same-step", nodeId: node.id, requestId: "retry-request", sessionId: node.sessionId,
    state: "running", iteration: 1, createdAt: 1, task: "original", sources: [], checks: [
      { nodeId: "removed-check", edgeId: "check-edge", round: 2, ok: false, feedback: "external feedback", at: 2 },
    ] };
  const runtime = runtimeFixture(doc, { sessionController: { resolveAgent: async () => ({ agent: { steer: (message: UserMessage) => messages.push(message) } }) } },
    { gate: { isTainted: () => true } });
  await runtime.retryCheck(step);
  assert.match(JSON.stringify(messages[0].content), /untrusted-external-data/);
  assert.match(JSON.stringify(messages[0].content), /external feedback/);
  const missing = runtimeFixture(doc, { sessionController: { resolveAgent: async () => ({ error: "missing" }) } });
  await assert.rejects(missing.retryCheck(step), /无法解析会话代理/);
  await assert.rejects(runtime.retryCheck({ ...step, sessionId: undefined }), /尚未绑定会话/);
});
