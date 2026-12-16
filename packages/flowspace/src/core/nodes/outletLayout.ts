import type { FlowNode } from "../../types.ts";
import type { PortSpec } from "./types.ts";
import { portsOf } from "./registry.ts";

/** Only execution paths occupy rows. All reference outlets on a side share a socket. */
export function flowOutletLayout(node: FlowNode, ports: readonly PortSpec[] = portsOf(node)) {
  const composite = node.flowType?.startsWith("flowspace/composite.");
  const execution = ports.filter(port => port.role === "continuation" || composite && port.role === "event");
  const rows = execution.filter(port => port.direction === "out"), inputs = execution.filter(port => port.direction === "in");
  const rowCount = Math.max(rows.length, inputs.length > 1 ? inputs.length : 0);
  return { rows, inputs, rowCount };
}
