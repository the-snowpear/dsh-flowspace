import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { canConnect, type ConnectionResult } from "../src/core/connect.ts";
import { newFlowNode, newNode } from "../src/core/document.ts";
import { listDescriptors, portsOf } from "../src/core/nodes/registry.ts";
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

test("built-in ports preserve the 27-node, 41-configuration baseline", () => {
  assert.equal(portCases.length, 41);
  assert.equal(new Set(portCases.map((row) => row.flowType)).size, 27);
  assert.deepEqual(
    listDescriptors().filter((node) => node.flowType.startsWith("flowspace/")).map((node) => node.flowType).sort(),
    [...new Set(portCases.map((row) => row.flowType)), "flowspace/loadout"].sort(),
  );
  for (const { flowType, config, ports } of portCases) {
    const node = { ...newFlowNode(flowType, 0, 0), config };
    const expected = ports.map((port) => isOperation(flowType) && port.role === "reference" && port.direction === "out"
      ? { ...port, purpose: "tool" as const } : port);
    const actual = portsOf(node);
    const identity = (port: PortSpec) => [port.role, port.direction, port.id].join(":");
    const oldIds = new Set(expected.map(identity));
    assert.deepEqual(actual.filter(port => oldIds.has(identity(port))), expected, flowType + " " + JSON.stringify(config));
    for (const added of actual.filter(port => !oldIds.has(identity(port)))) {
      assert.equal(added.role, "reference", "Only reference ports may be added to old built-ins");
      assert.equal(added.direction, "out");
      assert.ok(added.id === "out" || added.id === "check");
      if (added.id === "check") assert.equal(added.purpose, "check");
    }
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
    assert.deepEqual(
      canConnect({ source, target, kind, sourcePort, targetPort }),
      isOperation(source.flowType) && kind === "reference" && target.kind !== "agent"
        ? { ok: false, reason: "flow_tool_agent_only" } : expected,
      [source.flowType ?? source.kind, sourcePort, kind, target.flowType ?? target.kind, targetPort].join(" "),
    );
  }
});
