import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { canConnect, connectionOutput, connectionPort, type ConnectionResult } from "../src/core/connect.ts";
import { newFlowNode, newNode } from "../src/core/document.ts";
import { listDescriptors, portsOf } from "../src/core/nodes/registry.ts";
import { hasStatusPort, nodeCapabilities } from "../src/core/nodes/policy.ts";
import { isOperation } from "../src/core/nodes/operations.ts";
import type { PortSpec } from "../src/core/nodes/types.ts";
import type { FlowEdge, FlowNode } from "../src/types.ts";

interface PortCase { flowType: string; config: FlowNode["config"]; ports: PortSpec[] }
interface ConnectionBaseline {
  nodes: Array<Pick<FlowNode, "kind"> & Partial<Pick<FlowNode, "flowType" | "config">>>;
  rows: Array<[number, number, FlowEdge["kind"], string, string, ConnectionResult]>;
}
const portCases: PortCase[] = JSON.parse(await readFile(new URL("./fixtures/builtin-ports-baseline.json", import.meta.url), "utf8"));
const connections: ConnectionBaseline = JSON.parse(await readFile(new URL("./fixtures/builtin-connections-baseline.json", import.meta.url), "utf8"));

// Step 1 permits only these fixed reference input IDs to change from in to ref.
// Named template inputs retain their authored names; custom-package in ports are unaffected.
const renamedReferenceInputs = new Set([
  "flowspace/fanout", "flowspace/assign", "flowspace/exec-git", "flowspace/exec-terminal",
  "flowspace/human-form", "flowspace/human-score", "flowspace/human-review",
  "flowspace/split", "flowspace/join", "flowspace/extract", "flowspace/map", "flowspace/filter",
  "flowspace/sort", "flowspace/dedupe", "flowspace/constant", "flowspace/accumulate", "flowspace/parse",
]);
// Step 2 adds one fixed reference input to Judge helper users, including random.
const addedContainerStatusSources = new Set(["note", "board", "file"]);
const addedJudgeReferenceInputs = new Set([
  "flowspace/condition", "flowspace/code", "flowspace/ai-judge", "flowspace/human-choice", "flowspace/random",
]);

test("built-in ports preserve the 27-node, 41-configuration baseline", () => {
  assert.equal(portCases.length, 41);
  assert.equal(new Set(portCases.map((row) => row.flowType)).size, 27);
  assert.deepEqual(
    listDescriptors().filter((node) => node.flowType.startsWith("flowspace/")).map((node) => node.flowType).sort(),
    [...new Set(portCases.map((row) => row.flowType)), "flowspace/loadout"].sort(),
  );
  for (const { flowType, config, ports } of portCases) {
    const node = { ...newFlowNode(flowType, 0, 0), config };
    const expected = ports.map((port) => {
      if (renamedReferenceInputs.has(flowType) && port.role === "reference" && port.direction === "in" && port.id === "in")
        return { ...port, id: "ref" };
      return isOperation(flowType) && port.role === "reference" && port.direction === "out"
        ? { ...port, purpose: "tool" as const } : port;
    });
    const actual = portsOf(node);
    const identity = (port: PortSpec) => [port.role, port.direction, port.id].join(":");
    const oldIds = new Set(expected.map(identity));
    assert.deepEqual(actual.filter(port => oldIds.has(identity(port))), expected, flowType + " " + JSON.stringify(config));
    for (const added of actual.filter(port => !oldIds.has(identity(port)))) {
      assert.equal(added.role, "reference", "Only reference ports may be added to old built-ins");
      if (addedJudgeReferenceInputs.has(flowType) && added.id === "ref" && added.direction === "in") {
        assert.deepEqual(added, { id: "ref", direction: "in", role: "reference", dataType: "text" });
        continue;
      }
      assert.equal(added.direction, "out");
      assert.ok(added.id === "out" || added.id === "check");
      if (added.id === "check") assert.equal(added.purpose, "check");
    }
    if (addedJudgeReferenceInputs.has(flowType))
      assert.deepEqual(connectionPort(node, "reference", "in"), { id: "ref", direction: "in", role: "reference", dataType: "text" });
  }
});

test("Step 2 display input and Judge reference additions have explicit compatibility boundaries", () => {
  const note = newNode("note", 0, 0), display = newNode("display", 300, 0);
  assert.deepEqual(connectionPort(display, "reference", "in"), { id: "in", direction: "in", role: "reference", dataType: "text" });
  assert.deepEqual(canConnect({ source: note, target: display, kind: "reference" }), { ok: true });
  assert.equal(connectionPort(display, "reference", "in", "ref"), undefined);
  assert.equal(connectionPort(display, "continuation", "in"), undefined);
  for (const flowType of addedJudgeReferenceInputs) {
    const judge = newFlowNode(flowType, 0, 0);
    assert.equal(canConnect({ source: note, target: judge, kind: "reference", targetPort: "ref" }).ok, true, flowType);
    assert.equal(connectionPort(judge, "reference", "in", "in"), undefined, flowType);
    assert.equal(connectionPort(judge, "continuation", "in", "in")?.role, "continuation", flowType);
  }
});

test("built-in connections preserve all 5,417 captured port pairs", () => {
  assert.equal(connections.rows.length, 5417);
  const nodes = connections.nodes.map((spec, index) => ({
    ...(spec.flowType ? newFlowNode(spec.flowType, 0, 0) : newNode(spec.kind, 0, 0)),
    ...spec, id: "baseline-" + index,
  }));
  for (const [from, to, kind, sourcePort, targetPort, expected] of connections.rows) {
    const source = nodes[from], target = nodes[to];
    const migratedTargetPort = kind === "reference" && targetPort === "in" && renamedReferenceInputs.has(target.flowType ?? "")
      ? "ref" : targetPort;
    const containerStatusIncrement = kind === "event" && addedContainerStatusSources.has(source.kind) &&
      !!connectionPort(target, "event", "in", migratedTargetPort) && !!nodeCapabilities(target).acceptsEvents;
    // Explicitly approved Step 4 delta: assignments accept existing status outputs only.
    const assignmentEventIncrement = kind === "event" && target.flowType === "flowspace/assign" &&
      !!connectionPort(source, "event", "out", sourcePort);
    assert.deepEqual(
      canConnect({ source, target, kind, sourcePort, targetPort: migratedTargetPort }),
      containerStatusIncrement || assignmentEventIncrement ? { ok: true } : isOperation(source.flowType) && kind === "reference" && target.kind !== "agent"
        ? { ok: false, reason: "flow_tool_agent_only" } : expected,
      [source.flowType ?? source.kind, sourcePort, kind, target.flowType ?? target.kind, targetPort].join(" "),
    );
  }
});

test("Step 1 fixed reference aliases are isolated and Agent error output stays text", () => {
  for (const flowType of renamedReferenceInputs) {
    const node = newFlowNode(flowType, 0, 0);
    assert.equal(connectionPort(node, "reference", "in")?.id, "ref", flowType);
    assert.equal(connectionPort(node, "reference", "in", "in"), undefined, flowType);
    assert.equal(connectionPort(node, "continuation", "in")?.id, "in", flowType);
  }
  const agent = newNode("agent", 0, 0);
  assert.deepEqual(connectionPort(agent, "continuation", "out", "error"), {
    id: "error", role: "continuation", direction: "out", dataType: "text", fixed: "error", labelKey: "flow_error",
  });
  const listTarget = newFlowNode("flowspace/fanout", 0, 0);
  assert.equal(connectionOutput(agent, listTarget, { kind: "continuation", sourcePort: "out" })?.dataType, "list");
  assert.equal(connectionOutput(agent, listTarget, { kind: "continuation", sourcePort: "error" })?.dataType, "text");
});


test("Step 4 only note, board and file gain status-event source capability", () => {
  for (const kind of ["note", "board", "file"] as const) {
    const source = newNode(kind, 0, 0);
    assert.equal(hasStatusPort(source), true);
    assert.deepEqual(connectionPort(source, "event", "out"), { id: "out", role: "event", direction: "out", dataType: "signal" });
  }
  for (const kind of ["display", "changes", "role", "group"] as const) assert.equal(hasStatusPort(newNode(kind, 0, 0)), false);
  const assign = newFlowNode("flowspace/assign", 0, 0);
  assert.equal(nodeCapabilities(assign).acceptsEvents, true);
  assert.equal(nodeCapabilities(assign).sideEffects, true);
  assert.equal(hasStatusPort(assign), false);
});
