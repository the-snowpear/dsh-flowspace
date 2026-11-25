import type { FlowNode } from "../types.ts";
import type { ManifestNodeDecl, MessageEndpoint, MessageEnvelope, MessageLink, MessagePortDecl, MessageState } from "../sdk/index.ts";
import { manifestNodeOf } from "./nodes/catalog.ts";

export interface MessageGraph {
  nodes: readonly FlowNode[];
  messageLinks?: readonly MessageLink[];
}
export type MessageDescriptor = Pick<ManifestNodeDecl, "messagePort" | "faces">;
export interface MessageLinkOptions {
  direction?: MessageLink["direction"];
  excludeLinkId?: string;
  descriptorOf?: (flowType: string | undefined) => MessageDescriptor | undefined;
}
export type MessageLinkResult = { ok: true } | { ok: false; reason: string };

/** Message ports belong to endpoints, separately from control-flow ports. */
export function messagePortOf(node: FlowNode, descriptor = manifestNodeOf(node.flowType) as MessageDescriptor | null | undefined): MessagePortDecl | undefined {
  if (node.masterOf || node.generatedBy) return undefined;
  if (node.kind === "agent") return { send: true, receive: true, maxLinks: 16 };
  if (node.kind !== "flow" || node.flowType?.startsWith("flowspace/") || !descriptor?.messagePort) return undefined;
  const port = descriptor.messagePort;
  if (port.receive !== false && !descriptor.faces.includes("message")) return undefined;
  return { ...port, send: port.send ?? true, receive: port.receive ?? true, maxLinks: port.maxLinks ?? 16 };
}

export function canLinkMessage(
  doc: MessageGraph, a: MessageEndpoint, b: MessageEndpoint, options: MessageLinkOptions = {},
): MessageLinkResult {
  const source = doc.nodes.find(node => node.id === a.nodeId), target = doc.nodes.find(node => node.id === b.nodeId);
  if (!source || !target) return { ok: false, reason: "flow_message_missing_endpoint" };
  if (a.nodeId === b.nodeId) return { ok: false, reason: "flow_message_self" };
  if (a.portId !== "message" || b.portId !== "message") return { ok: false, reason: "flow_message_invalid_port" };
  const lookup = options.descriptorOf ?? manifestNodeOf;
  const from = messagePortOf(source, lookup(source.flowType) ?? null), to = messagePortOf(target, lookup(target.flowType) ?? null);
  if (!from || !to) return { ok: false, reason: "flow_message_invalid_port" };
  const links = (doc.messageLinks ?? []).filter(link => link.id !== options.excludeLinkId);
  if (links.some(link => link.a.nodeId === a.nodeId && link.b.nodeId === b.nodeId ||
      link.a.nodeId === b.nodeId && link.b.nodeId === a.nodeId))
    return { ok: false, reason: "flow_message_duplicate" };
  const count = (id: string) => links.filter(link => link.a.nodeId === id || link.b.nodeId === id).length;
  if (count(a.nodeId) >= from.maxLinks! || count(b.nodeId) >= to.maxLinks!)
    return { ok: false, reason: "flow_message_link_limit" };
  const direction = options.direction ?? "both";
  if ((direction !== "b-to-a" && (!from.send || !to.receive)) ||
      (direction !== "a-to-b" && (!to.send || !from.receive)))
    return { ok: false, reason: "flow_message_direction" };
  return { ok: true };
}

/** Shared by DOM ports, far-view rendering, wire endpoints and hit testing. */
export function messagePortPoint(box: { x: number; y: number; w: number; h: number }): { x: number; y: number } {
  return { x: box.x + box.w - 44, y: box.y + box.h };
}

export type MessageTransition =
  | { type: "hold"; reason: string }
  | { type: "release" }
  | { type: "accept" }
  | { type: "confirm" }
  | { type: "defer"; reason: string }
  | { type: "discard"; reason?: string }
  | { type: "fail"; reason: string }
  | { type: "expire" }
  | { type: "cancel"; reason?: string };

export function isTerminalMessageState(state: MessageState): boolean {
  return state === "delivered" || state === "failed" || state === "expired" || state === "cancelled";
}

export function canTransitionMessage(state: MessageState, event: MessageTransition | MessageTransition["type"]): boolean {
  if (isTerminalMessageState(state)) return false;
  switch (typeof event === "string" ? event : event.type) {
    case "hold": return state === "pending";
    case "release": return state === "held";
    case "accept": case "defer": return state === "pending";
    case "confirm": case "discard": return state === "accepted";
    case "fail": case "expire": case "cancel": return true;
  }
}

/** State only: a restored/edited message link cannot cause this function to send anything. */
export function transitionMessage(message: MessageEnvelope, event: MessageTransition, now: number): MessageEnvelope {
  if (!canTransitionMessage(message.state, event))
    throw new Error(`Message cannot ${event.type} from ${message.state}`);
  const next = { ...message, updatedAt: now };
  delete next.reason;
  switch (event.type) {
    case "hold": next.state = "held"; next.reason = event.reason; break;
    case "release": next.state = "pending"; break;
    case "accept": next.state = "accepted"; next.attempts++; break;
    case "confirm": next.state = "delivered"; break;
    case "defer":
      next.attempts++;
      next.state = next.attempts >= 5 ? "failed" : "pending";
      next.reason = event.reason;
      break;
    // Only explicit adapter evidence permits an accepted record to become pending again.
    case "discard": next.state = "pending"; if (event.reason) next.reason = event.reason; break;
    case "fail": next.state = "failed"; next.reason = event.reason; break;
    case "expire": next.state = "expired"; break;
    case "cancel": next.state = "cancelled"; if (event.reason) next.reason = event.reason; break;
  }
  return next;
}
