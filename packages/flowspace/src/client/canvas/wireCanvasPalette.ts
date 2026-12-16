import type { WireLayout } from "./ViewportCard.tsx";
import type { MessageLink } from "../../types.ts";

export interface WirePalette {
  flow: string;
  running: string;
  runningBright: string;
  accent: string;
  amber: string;
  green: string;
  violet: string;
  context: string;
  errorIdle: string;
  errorActive: string;
  capPending: string;
  capSent: string;
  capUpdated: string;
  capAlways: string;
  display: string;
  structure: string;
  message: string;
  messageBright: string;
  msgOut: string;
  msgBack: string;
  text: string;
  team: string;
  child: string;
  surface: string;
  eventError: string;
  eventWaiting: string;
  eventDone: string;
}

/** Read theme tokens once per theme change, outside the paint and animation loops. */
export function readWirePalette(root: Element): WirePalette {
  const style = getComputedStyle(root);
  const color = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  const running = color("--running", "#3b82f6");
  const accent = color("--accent", "#3b82f6");
  const structure = color("--text-3", "#8b93a6");
  const red = color("--red", "#ef4444");
  return {
    flow: color("--wire-flow", "#64748b"), running,
    runningBright: `color-mix(in oklab, ${running} 60%, white)`,
    accent, amber: color("--amber", "#f59e0b"), green: color("--green", "#22c55e"), violet: color("--violet", "#8b5cf6"),
    context: color("--wire-context", "#38bdf8"), errorIdle: color("--wire-error-idle", red), errorActive: color("--wire-error-active", red),
    capPending: color("--cap-pending", "#94a3b8"), capSent: color("--glyph", "#64748b"), capUpdated: color("--cap-updated", "#f59e0b"),
    capAlways: color("--cap-always", accent), display: color("--k-display", "#06b6d4"), structure,
    message: color("--teal", "#14b8a6"),
    // Light themes dim --glow; a paler core would vanish against the bright canvas there.
    messageBright: `color-mix(in oklab, ${color("--teal", "#14b8a6")} ${(Number.parseFloat(color("--glow", "1")) || 1) < 1 ? 80 : 52}%, white)`,
    msgOut: color("--m-f", accent), msgBack: color("--m-b", "#22c55e"), text: color("--text", "#f5f7fa"),
    team: color("--team-ink", "#8b5cf6"), child: color("--k-sub", "#06b6d4"), surface: color("--surface", "#1c1f26"),
    eventError: color("--evt-error", "#ef4444"), eventWaiting: color("--evt-wait", "#f59e0b"), eventDone: color("--evt-done", "#22c55e"),
  };
}

export interface WireInk {
  color: keyof WirePalette;
  width: number;
  alpha: number;
  dash: number[];
  /**
   * Animation kinds: 0 active flow, 1/2 beads, 3 breathing, 4/5 pulses,
   * 6 message delivery comet, 7 message flow, 8 two-way message flow.
   */
  animation?: number;
  /** Soft luminous underlay painted beneath the stroke, as a multiple of the base halo. */
  glow?: number;
}

/** Message animation kinds share the brighter message palette and a stronger halo. */
export const MESSAGE_COMET = 6, MESSAGE_FLOW = 7, MESSAGE_FLOW_BOTH = 8;
export function isMessageAnimation(kind: number | undefined) {
  return kind !== undefined && kind >= MESSAGE_COMET && kind <= MESSAGE_FLOW_BOTH;
}

export function wireInk({ edge, evState }: Pick<WireLayout, "edge" | "evState">): WireInk {
  if (evState === "broken") return { color: "amber", width: 1.6, alpha: 0.8, dash: [4, 5] };
  if (evState === "bypassed") return { color: "violet", width: 1.6, alpha: 0.55, dash: [5, 5] };
  if (edge.kind === "event") {
    const kind = edge.event?.kinds.length === 1 ? edge.event.kinds[0] : "mixed";
    const colors: Record<string, keyof WirePalette> = { error: "eventError", waiting: "eventWaiting", done: "eventDone" };
    const color = colors[kind] ?? "structure";
    return { color, width: 1.2, alpha: 1, dash: [2, 4] };
  }
  if (edge.kind === "reference") {
    const colors: Record<string, keyof WirePalette> = { sent: "capSent", updated: "capUpdated", always: "capAlways",
      "slot-identity": "violet", "slot-skill": "violet", "slot-context": "context", "slot-tool": "amber", "slot-check": "green", loadout: "accent", writable: "amber" };
    const color = colors[evState] ?? (edge.slot === "prompt" && evState === "pending" ? "accent" : "capPending");
    const active = ["loadout", "writable", "slot-tool", "slot-check"].includes(evState);
    return { color, width: active ? 2.2 : 1.25, alpha: active ? 0.92 : 0.62,
      dash: active ? [8, 3, 2, 3] : [4, 5], animation: evState === "updated" ? 2 : undefined };
  }
  const ink: WireInk = { color: "flow", width: 1.8, alpha: 1,
    dash: edge.trigger === "confirm" ? [8, 5] : [] };
  if (edge.sourcePort === "error") {
    const active = evState === "error-active" || evState === "active";
    return { ...ink, color: active ? "errorActive" : "errorIdle", dash: [], alpha: active ? 0.75 : 1,
      animation: active ? 0 : undefined };
  }
  if (evState === "active") return { ...ink, color: "running", alpha: 0.45, dash: [], animation: 0 };
  if (evState === "queued" || evState === "ready") return { ...ink, color: "accent", alpha: 0.7, animation: 1 };
  if (evState === "waiting") return { ...ink, color: "amber", alpha: 0.75, animation: 3 };
  if (evState === "done") return { ...ink, color: "green", alpha: 0.62 };
  if (evState === "skipped") return { ...ink, color: "structure", alpha: 0.35, dash: [4, 5] };
  return ink;
}

/** Both renderers use this projection so active error/team wires retain their own hue. */
export function wireStrokeColors(ink: WireInk, palette: WirePalette, hovered = false): { base: string; light: string } {
  const base = hovered ? palette.accent : palette[ink.color];
  if (!hovered && ink.color === "message" && isMessageAnimation(ink.animation)) return { base, light: palette.messageBright };
  return { base, light: !hovered && ink.color === "running" ? palette.runningBright : base };
}

export function nativeExchangeInk(): WireInk {
  return { color: "team", width: 1.6, alpha: 0.85, dash: [0.01, 5.5], animation: 2 };
}
/**
 * Message links read as a luminous channel: a soft glow track under rounded dashes.
 * Only in-flight links carry a slow light flow; selection highlights the track.
 */
export function messageLinkInk({ broken, held, enabled, selected, inflight = 0, direction = "both" }: {
  broken: boolean; held: number; enabled: boolean; selected: boolean; inflight?: number; direction?: MessageLink["direction"];
}): WireInk {
  const flowing = enabled && !broken && inflight > 0;
  return { color: broken || held ? "amber" : "message", width: selected ? 2.2 : 1.5,
    alpha: enabled ? selected ? 1 : .82 : .32,
    dash: broken ? [2.5, 5] : enabled ? [7, 5] : [1.5, 6],
    glow: !enabled ? 0 : selected ? 1.6 : broken ? .5 : 1,
    animation: flowing ? direction === "both" ? MESSAGE_FLOW_BOTH : MESSAGE_FLOW : undefined };
}
export function messageLinkMarkers(direction: MessageLink["direction"]): { arrow: boolean; startArrow: boolean } {
  return { arrow: true, startArrow: direction === "both" };
}
