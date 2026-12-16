import { effectiveReferenceSlot, isMessageSlot } from "../../core/agentSlots.ts";
import { containerPermission, isContainer } from "../../core/containers.ts";
import { capsuleStateOf, type CapsuleState } from "../../core/geometry.ts";
import { isLoadoutNode } from "../../core/nodes/loadout.ts";
import type { FlowEdge, FlowNode } from "../../types.ts";
import type { runtimeIndex } from "../sceneModel.ts";

export type EdgeVisualState = CapsuleState | "loadout" | "writable" | "slot-identity" | "slot-context" | "slot-skill" | "slot-tool" | "slot-check"
  | "broken" | "skipped" | "bypassed" | "boundary" | "waiting" | "queued" | "active" | "done" | "idle" | "error-idle" | "error-active";
export interface EdgeVisualContext {
  nodesById: ReadonlyMap<string, FlowNode>;
  sourceVersions?: Record<string, string>;
  runtime: Pick<ReturnType<typeof runtimeIndex>, "edgeDiagnostics" | "latestToken" | "tokens" | "statuses" | "runningConsumed" | "consumed">;
}

/** Visual projection only; source slots never borrow a workflow's execution state. */
export function edgeVisualState(edge: FlowEdge, { nodesById, sourceVersions, runtime }: EdgeVisualContext): EdgeVisualState {
  if (runtime.edgeDiagnostics.has(edge.id)) return "broken";
  if (edge.kind === "reference") {
    const source = nodesById.get(edge.source);
    if (isLoadoutNode(source)) return "loadout";
    const slot = source ? effectiveReferenceSlot(source, edge) : edge.slot ?? "inject";
    if (containerPermission(source, edge) !== "read") return "writable";
    return isMessageSlot(slot) ? capsuleStateOf(edge, sourceVersions) : `slot-${slot}`;
  }
  if (runtime.latestToken.get(edge.id)?.skip) return "skipped";
  if (nodesById.get(edge.target)?.runMode === "bypass") return "bypassed";
  const tokens = runtime.tokens.get(edge.id) ?? [];
  if (tokens.some(token => !token.ready && !token.consumed && !token.dismissed)) return "waiting";
  if (tokens.some(token => token.ready && !token.consumed)) return "queued";
  const error = edge.kind === "continuation" && edge.sourcePort === "error";
  if (runtime.statuses.get(edge.target) === "running" && runtime.runningConsumed.has(edge.id)) return error ? "error-active" : "active";
  if (runtime.consumed.has(edge.id)) return "done";
  return error ? "error-idle" : "idle";
}

export interface ReferenceWireBadge { icon: string; labelKey: string; }
/** Required equipment and write grants stay legible even when ordinary wire labels are reduced. */
export function referenceWireBadge(edge: FlowEdge, source: FlowNode | undefined, target: FlowNode | undefined): ReferenceWireBadge | undefined {
  if (edge.kind !== "reference" || !source) return;
  if (isLoadoutNode(source)) return { icon: "box", labelKey: "loadout_title" };
  if (target?.kind === "agent" || isLoadoutNode(target)) {
    const slot = effectiveReferenceSlot(source, edge);
    if (slot === "tool" || slot === "check") return { icon: slot === "tool" ? "bolt" : "check", labelKey: "agent_slot_" + slot };
  }
  const permission = containerPermission(source, edge);
  if (isContainer(source) && permission !== "read") return { icon: "edit", labelKey: "flow_permission_" + permission };
  if (edge.snapshotText !== undefined || edge.snapshotContent) return { icon: "pin", labelKey: "reference_snapshot" };
}
