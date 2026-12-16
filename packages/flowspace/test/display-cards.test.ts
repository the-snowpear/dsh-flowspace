import assert from "node:assert/strict";
import test from "node:test";
import { newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import {
  convertDisplayToNote,
  displayDeliveries,
  displayRounds,
  displayWiringKey,
  isSnapshotReference,
  LIVE_REFERENCE_PATCH,
  snapshotContentOf,
  snapshotPatch,
} from "../src/core/display.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import type { FlowEdge, FlowNode, FlowspaceRun, ReferenceEdge, RunStep } from "../src/types.ts";

type Graph = { nodes: FlowNode[]; edges: FlowEdge[] };

const reference = (source: FlowNode, target: FlowNode, extra: Partial<ReferenceEdge> = {}) =>
  ({ ...newEdge(source.id, target.id, "reference"), ...extra }) as ReferenceEdge;

function runOf(sourceId: string, steps: Partial<RunStep>[]): FlowspaceRun {
  return {
    id: "run", title: "Run", origin: "canvas", state: "completed", createdAt: 0, scope: null, roots: [], participants: [],
    graph: { nodes: [], edges: [] }, notes: [], tokens: [],
    steps: steps.map((step, index) => ({ id: `step-${index}`, nodeId: sourceId, requestId: `request-${index}`, state: "completed",
      iteration: 1, task: "", sources: [], createdAt: index, ...step }) as RunStep),
  } as FlowspaceRun;
}

test("a display stands in for its source only where the receiver would read that source in the same slot or port", () => {
  const source = newNode("agent", 0, 0), display = newNode("display", 300, 0);
  const writer = newNode("agent", 600, 0), reviewer = newNode("agent", 600, 300), skilled = newNode("agent", 600, 600);
  const graph: Graph = {
    nodes: [source, display, writer, reviewer, skilled],
    edges: [
      reference(source, display),
      reference(display, writer, { slot: "inject" }),
      newEdge(source.id, writer.id, "continuation"),
      reference(display, reviewer, { slot: "prompt" }),
      reference(source, reviewer, { slot: "inject" }),
      reference(display, skilled, { slot: "skill" }),
      reference(source, skilled, { slot: "skill" }),
    ],
  };
  const replaces = () => Object.fromEntries(displayDeliveries(graph, display.id).map(entry => [entry.target.id, entry.replaces]));
  assert.deepEqual(replaces(), { [writer.id]: true, [reviewer.id]: false, [skilled.id]: false },
    "an injected display replaces the continuation conclusion; other slots and non-message slots stay separate");
  graph.edges.push(reference(source, reviewer, { slot: "prompt" }));
  assert.equal(replaces()[reviewer.id], true, "the same message slot is replaced");
  graph.edges = graph.edges.filter(edge => edge.target !== display.id);
  assert.deepEqual(Object.values(replaces()), [false, false, false], "a display without a source replaces nothing");
});

test("a display feeding a data node replaces its source on the same input port only", () => {
  const source = { ...newNode("note", 0, 0), text: "raw" }, display = newNode("display", 300, 0);
  const template = newFlowNode("flowspace/template", 600, 0);
  template.config = { inputs: ["a", "b"], template: "{{a}} {{b}}" };
  const graph: Graph = {
    nodes: [source, display, template],
    edges: [reference(source, display), reference(display, template, { targetPort: "a" }), reference(source, template, { targetPort: "b" })],
  };
  assert.equal(displayDeliveries(graph, display.id)[0].replaces, false);
  (graph.edges[2] as ReferenceEdge).targetPort = "a";
  assert.equal(displayDeliveries(graph, display.id)[0].replaces, true);
});

test("display snapshots live on the input wire and keep structure or untrusted provenance", () => {
  const source = newNode("note", 0, 0), display = newNode("display", 300, 0);
  const edge = reference(source, display);
  assert.equal(isSnapshotReference(edge), false);
  Object.assign(edge, snapshotPatch("", undefined, { at: 5 }));
  assert.equal(isSnapshotReference(edge), true, "an empty snapshot is still a snapshot");
  assert.deepEqual(snapshotContentOf(edge), { text: "" });

  Object.assign(edge, snapshotPatch("plain", { dataType: "text", value: "plain" }, { at: 6, turn: 2 }));
  assert.equal(edge.snapshotContent, undefined, "trusted plain text stays text");
  assert.deepEqual(edge.snapshotMeta, { at: 6, turn: 2 });

  const record = { dataType: "record" as const, value: { status: "ok" } };
  Object.assign(edge, snapshotPatch('{"status":"ok"}', record, { at: 7 }));
  assert.deepEqual(snapshotContentOf(edge), { text: '{"status":"ok"}', content: record });

  const tainted = { dataType: "text" as const, value: "external", taint: "untrusted" as const };
  Object.assign(edge, snapshotPatch("external", tainted, { at: 8, excerpt: true }));
  assert.deepEqual(edge.snapshotContent, tainted);

  Object.assign(edge, LIVE_REFERENCE_PATCH);
  assert.equal(isSnapshotReference(edge), false);
  assert.deepEqual([edge.snapshotText, edge.snapshotContent, edge.snapshotMeta, edge.snapshotTitle], [undefined, undefined, undefined, undefined]);
});

test("converting a display to a note keeps its words, title and deliveries and lets go of its source", () => {
  const source = newNode("agent", 0, 0), display = { ...newNode("display", 300, 0), sourceSeq: 4, sourceTurn: 2, sourceAt: 9 };
  const agent = newNode("agent", 600, 0), note = newNode("note", 600, 300);
  const toAgent = reference(display, agent), toNote = reference(display, note), prompt = reference(display, agent, { slot: "prompt" });
  const graph: Graph = { nodes: [source, display, agent, note], edges: [reference(source, display), toAgent, toNote, prompt] };
  assert.equal(convertDisplayToNote(graph, source.id, "ignored"), false, "only displays convert");
  assert.equal(convertDisplayToNote(graph, display.id, "## Shown text", "Source · 结论", true), true);
  assert.deepEqual([display.kind, display.text, display.title, display.customTitle, display.taint], ["note", "## Shown text", "Source · 结论", true, "untrusted"]);
  assert.deepEqual([display.sourceSeq, display.sourceTurn, display.sourceAt], [undefined, undefined, undefined]);
  assert.deepEqual(graph.edges.map(edge => edge.id), [toAgent.id, toNote.id, prompt.id], "the input wire is gone, deliveries stay");
  assert.deepEqual([toAgent.slot, toNote.slot, prompt.slot], ["inject", undefined, "prompt"],
    "an Agent wire keeps the slot it had as a display, even though notes default differently");
});

test("display history lists completed rounds of one outlet, newest first, with their provenance", () => {
  const source = newFlowNode("flowspace/template", 0, 0);
  const port = snapshotWithContent(source, { dataType: "text", value: "port text" }, 1);
  const runs = [runOf(source.id, [
    { output: "first", turn: 1, endedAt: 10 },
    { state: "error", output: "failed", endedAt: 15 },
    { output: "  ", endedAt: 16 },
    { output: "second", turn: 2, endedAt: 30, taint: "untrusted" },
    { nodeId: "elsewhere", output: "other node", endedAt: 40 },
    { output: "routed", endedAt: 20, routes: ["yes"], portOutputs: { yes: port } },
    { output: "main only", endedAt: 25, routes: ["no"] },
  ])];
  const main = displayRounds(runs, source.id);
  assert.deepEqual(main.map(round => [round.text, round.turn, round.at]), [["second", 2, 30], ["first", 1, 10]],
    "steps that took another route have no main-outlet round");
  assert.deepEqual(main[0].content, { dataType: "text", value: "second", taint: "untrusted" });
  assert.deepEqual(displayRounds(runs, source.id, "yes").map(round => round.text), ["port text"]);
  assert.deepEqual(displayRounds(runs, source.id, "no").map(round => round.text), ["main only"],
    "a taken route without its own payload falls back to the step output");
  assert.equal(displayRounds(runs, source.id, "out", 1).length, 1);
  assert.deepEqual(displayRounds(undefined, source.id), []);
});

test("the display wiring key changes with what the card says about its wires and nothing else", () => {
  const source = newNode("agent", 0, 0), display = newNode("display", 300, 0), agent = newNode("agent", 600, 0);
  const input = reference(source, display), output = reference(display, agent, { slot: "inject" });
  const graph: Graph = { nodes: [source, display, agent], edges: [input, output] };
  const key = displayWiringKey(graph, display.id);
  source.x += 400;
  display.text = "new content";
  assert.equal(displayWiringKey(graph, display.id), key, "layout and content do not change the wiring");
  const changes: (() => void)[] = [
    () => { agent.title = "Reviewer"; },
    () => { source.title = "Writer"; },
    () => { output.slot = "prompt"; },
    () => { Object.assign(input, snapshotPatch("frozen", undefined, { at: 1 })); },
    () => { graph.edges.push(newEdge(source.id, agent.id, "continuation")); },
  ];
  let previous = key;
  for (const change of changes) {
    change();
    const next = displayWiringKey(graph, display.id);
    assert.notEqual(next, previous);
    previous = next;
  }
});
