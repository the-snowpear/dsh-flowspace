import { canConnect } from "../core/connect.ts";
import { isOperation } from "../core/nodes/operations.ts";
import { isLoadoutNode } from "../core/nodes/loadout.ts";

/** Tool references attach to Agents directly or through a reusable loadout. */
export function canCreateWire(connection: Parameters<typeof canConnect>[0]) {
  if (connection.kind === "reference" && isOperation(connection.source?.flowType) &&
      connection.target && connection.target.kind !== "agent" && !isLoadoutNode(connection.target))
    return { ok: false as const, reason: "flow_invalid_input" };
  return canConnect(connection);
}

