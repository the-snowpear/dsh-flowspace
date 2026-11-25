import { canConnect } from "../core/connect.ts";
import { isOperation } from "../core/nodes/operations.ts";

/** New tool references attach to Agents; legacy documents stay loadable. */
export function canCreateWire(connection: Parameters<typeof canConnect>[0]) {
  if (connection.kind === "reference" && isOperation(connection.source?.flowType) &&
      connection.target && connection.target.kind !== "agent")
    return { ok: false as const, reason: "flow_invalid_input" };
  return canConnect(connection);
}

