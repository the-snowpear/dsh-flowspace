import assert from "node:assert/strict";
import test from "node:test";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { Scheduler } from "../src/core/scheduler.ts";
import { DshRuntime } from "../src/host/runtime.ts";
import { VariableStore } from "../src/host/variables.ts";
import { memoryTable } from "./trigger-fixture.ts";
import type { FlowspaceRun, RunStep, VariableRecord } from "../src/types.ts";

async function drain(scheduler: Scheduler) {
  for (let index = 0; index < 5; index++) {
    await new Promise<void>(resolve => setImmediate(resolve));
    await scheduler.transact(async () => {});
  }
}

for (const approval of ["clean", "execute", "reject", "container"] as const) test(`Step 4 status → assign updates only its owning Run; tainted event approval=${approval}`, async t => {
  const doc = emptyDocument(), origin = { ...newNode("agent", 0, 0), sessionId: "event-agent" },
    assign = newFlowNode("flowspace/assign", 400, 0), variable = newFlowNode("flowspace/variable", 800, 0);
  assign.config = { name: "observation", operation: "set", inputValue: true };
  variable.config = { name: "observation", type: "record", scope: "run", initial: "{}" };
  doc.nodes = [origin, assign, variable]; doc.settings.automaticTriggers = true;
  doc.edges = [{ ...newEdge(origin.id, assign.id, "event"), event: { kinds: ["output"], cooldownMs: 1000 } }];
  const input = snapshotWithContent(origin, { dataType: "text", value: "external input" });
  if (approval !== "clean" && approval !== "container") input.taint = "untrusted";
  const sourceStep: RunStep = { id: "source-step", requestId: "request", nodeId: origin.id, sessionId: origin.sessionId,
    task: "Observe", state: "running", sources: [input], turn: 1, iteration: 1, createdAt: 1 };
  const run: FlowspaceRun = { id: "owning-run", title: "Run", state: "running", origin: "canvas", scope: null, createdAt: 1,
    roots: [origin.id], participants: [origin.id], graph: { nodes: structuredClone(doc.nodes), edges: structuredClone(doc.edges) },
    steps: [sourceStep], tokens: [], notes: [] };
  const runs = [run];
  const table = memoryTable<VariableRecord>();
  const variables = new VariableStore(table as never, () => doc, () => runs, () => {}, () => {});
  const runtime = new DshRuntime({} as never, id => doc.nodes.find(node => node.id === id), {} as never,
    new Map([[assign.flowType!, variables.assign]]), memoryTable() as never, () => 1000);
  const scheduler = new Scheduler(runtime, { document: () => doc, changed: async () => {}, bound: async () => {}, submitted: async () => {} }, runs);
  t.after(() => scheduler.dispose());
  // All three cases traverse the real EventRouter → Scheduler → DshRuntime → VariableStore path.
  if (approval === "container") {
    run.graph.edges[0].source = variable.id;
    run.graph.edges[0].event = { kinds: ["container"] };
    // Container/variable callbacks retain provenance even when their owner step was clean.
    await scheduler.variableChanged(variable.id, "bearing=42", run.id, sourceStep.id, "untrusted");
  } else await scheduler.nativeStatus(origin.sessionId, "output", "bearing=42", 7);
  await drain(scheduler);
  assert.equal(scheduler.runs.length, 1);
  const assigned = run.steps.find(step => step.nodeId === assign.id)!; assert.ok(assigned);
  if (approval !== "clean") {
    assert.equal(assigned.state, "awaiting"); assert.equal(assigned.executionApproval?.reason, "tainted");
    assert.equal(assigned.executionApproval?.approved, false); assert.deepEqual(variables.read(variable, { runId: run.id }).value, {});
    assert.equal(table.rows.size, 0, "no variable write before human approval");
    assert.equal(run.tokens[0].source.taint, "untrusted");
    await scheduler.answerHuman(run.id, assigned.id, approval === "container" ? "execute" : approval); await drain(scheduler);
  }
  const record = variables.read(variable, { runId: run.id });
  if (approval === "reject") { assert.deepEqual(record.value, {}); assert.equal(table.rows.size, 0); assert.equal(assigned.route, "error"); }
  else {
    assert.equal(assigned.state, "completed"); assert.equal(record.version, 1);
    assert.equal((record.value as Record<string, unknown>).kind, approval === "container" ? "container" : "output");
    assert.equal((record.value as Record<string, unknown>).summary, "bearing=42");
    assert.equal((record.value as Record<string, unknown>).seq, approval === "container" ? undefined : 7);
    assert.equal(record.history[0].runId, run.id); assert.equal(record.history[0].stepId, assigned.id);
    assert.equal(record.taint, approval === "clean" ? undefined : "untrusted");
  }
  assert.equal(scheduler.runs.length, 1); assert.deepEqual(variables.read(variable, { runId: "another-run" }).value, {});
});
