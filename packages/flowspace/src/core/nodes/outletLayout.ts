import type { FlowNode } from "../../types.ts";
import type { PortSpec } from "./types.ts";
import { descriptorOf, portsOf } from "./registry.ts";

/** Newly added reusable references live in the summary band, keeping existing execution rows fixed. */
export function flowOutletLayout(node: FlowNode, ports: readonly PortSpec[] = portsOf(node)): { rows: PortSpec[]; auxiliary: PortSpec[] } {
  const rows: PortSpec[] = [], auxiliary: PortSpec[] = [];
  const builtIn = node.flowType?.startsWith("flowspace/");
  const data = descriptorOf(node.flowType)?.family === "data";
  for (const port of ports) {
    if (port.direction !== "out") continue;
    const reusable = builtIn && port.role === "reference" && (port.purpose === "check" ||
      data && port.labelKey === "flow_data_result" && ports.some(other => other.direction === "out" &&
        other.role === "continuation" && other.id === port.id));
    (reusable ? auxiliary : rows).push(port);
  }
  return { rows, auxiliary };
}
