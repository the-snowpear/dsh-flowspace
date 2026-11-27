import type { EventPolicy, FlowEventKind } from "../types.ts";

export const streamingEventKinds: FlowEventKind[] = ["output", "tool", "usage"];
export const lifecycleEventKinds: FlowEventKind[] = ["running", "waiting", "done", "error", "budget", "container"];
export const isStreamingEvent = (kind: FlowEventKind): boolean => streamingEventKinds.includes(kind);
export const hasStreamingEvents = (policy?: EventPolicy): boolean => !!policy?.kinds.some(isStreamingEvent);

/** Remove the old mode only after preserving its effective subscription. */
export function migrateEventPolicy(policy: EventPolicy): void {
  if (!policy.mode) return;
  policy.kinds = policy.kinds.filter(kind => policy.mode === "end" ? kind === "done" || kind === "error"
    : policy.mode === "continuous" ? isStreamingEvent(kind) : !isStreamingEvent(kind));
  delete policy.mode;
}
