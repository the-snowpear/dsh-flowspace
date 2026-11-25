import assert from "node:assert/strict";
import test from "node:test";
import { newFlowNode, newNode } from "../src/core/document.ts";
import { canLinkMessage, canTransitionMessage, isTerminalMessageState, messagePortOf, messagePortPoint, transitionMessage } from "../src/core/messages.ts";
import type { MessageDescriptor, MessageTransition } from "../src/core/messages.ts";
import type { MessageEndpoint, MessageEnvelope, MessageLink, MessageState } from "../src/sdk/index.ts";

const endpoint = (nodeId: string): MessageEndpoint => ({ nodeId, portId: "message" });
const delivery = () => ({ whenBusy: "next-step" as const, whenIdle: "hold" as const });
const link = (a: string, b: string, id = "link"): MessageLink => ({
  id, a: endpoint(a), b: endpoint(b), direction: "both", enabled: true,
  delivery: { a: delivery(), b: delivery() }, limits: { maxHops: 8, perMinute: 20 },
});
const descriptor: MessageDescriptor = { faces: ["message"], messagePort: {} };
const lookup = (flowType: string | undefined) => flowType?.startsWith("demo/") ? descriptor : undefined;

test("message links connect all Agent/custom combinations without control-flow edges", () => {
  const agent = newNode("agent", 0, 0), other = newNode("agent", 0, 0);
  const custom = newFlowNode("demo/chat", 0, 0), customOther = newFlowNode("demo/other", 0, 0);
  const doc = { nodes: [agent, other, custom, customOther] };
  const before = structuredClone(doc);
  for (const [a, b] of [[agent, other], [agent, custom], [custom, customOther]])
    assert.deepEqual(canLinkMessage(doc, endpoint(a.id), endpoint(b.id), { descriptorOf: lookup }), { ok: true });
  assert.deepEqual(doc, before);
  assert.deepEqual(messagePortOf(agent), { send: true, receive: true, maxLinks: 16 });
});

test("message link identity, endpoint eligibility and undirected duplicates are enforced", () => {
  const agent = newNode("agent", 0, 0), other = newNode("agent", 0, 0);
  const role = newNode("role", 0, 0), note = newNode("note", 0, 0);
  const mother = { ...newNode("agent", 0, 0), masterOf: "fan" };
  const lane = { ...newNode("agent", 0, 0), generatedBy: "fan" };
  const custom = newFlowNode("demo/chat", 0, 0), builtin = newFlowNode("flowspace/notice", 0, 0);
  const doc = { nodes: [agent, other, role, note, mother, lane, custom, builtin], messageLinks: [link(agent.id, other.id)] };
  assert.equal(canLinkMessage(doc, endpoint(agent.id), endpoint(agent.id)).ok, false);
  assert.equal(canLinkMessage(doc, endpoint(agent.id), endpoint("missing")).ok, false);
  assert.equal(canLinkMessage(doc, endpoint(other.id), endpoint(agent.id)).ok, false);
  assert.equal(canLinkMessage(doc, endpoint(agent.id), endpoint(other.id), { excludeLinkId: "link" }).ok, true);
  for (const target of [role, note, mother, lane, custom, builtin])
    assert.equal(canLinkMessage(doc, endpoint(agent.id), endpoint(target.id)).ok, false);
  assert.equal(messagePortOf(custom, { faces: [], messagePort: {} }), undefined);
  assert.ok(messagePortOf({ ...agent, teamConfig: { persona: "Lead", norms: "" } }));
});

test("message directions respect send/receive and maxLinks counts disabled links", () => {
  const agent = newNode("agent", 0, 0), other = newNode("agent", 0, 0), custom = newFlowNode("demo/send-only", 0, 0);
  const doc = { nodes: [agent, other, custom], messageLinks: [] as MessageLink[] };
  const options = { descriptorOf: (): MessageDescriptor => ({ faces: [], messagePort: { send: true, receive: false, maxLinks: 1 } }) };
  assert.equal(canLinkMessage(doc, endpoint(custom.id), endpoint(agent.id), options).ok, false);
  assert.equal(canLinkMessage(doc, endpoint(custom.id), endpoint(agent.id), { ...options, direction: "a-to-b" }).ok, true);
  assert.equal(canLinkMessage(doc, endpoint(custom.id), endpoint(agent.id), { ...options, direction: "b-to-a" }).ok, false);
  doc.messageLinks.push({ ...link(custom.id, other.id), enabled: false });
  assert.deepEqual(canLinkMessage(doc, endpoint(custom.id), endpoint(agent.id), { ...options, direction: "a-to-b" }),
    { ok: false, reason: "flow_message_link_limit" });
});

test("message geometry uses the same bottom-edge point for expanded and compact cards", () => {
  assert.deepEqual(messagePortPoint({ x: 25, y: 50, w: 312, h: 260 }), { x: 293, y: 310 });
  assert.deepEqual(messagePortPoint({ x: -10, y: -20, w: 256, h: 96 }), { x: 202, y: 76 });
});

function envelope(): MessageEnvelope {
  return { id: "message", linkId: "link", seq: 3, from: endpoint("a"), to: endpoint("b"),
    parts: [{ type: "text", text: "Hello" }], hop: 1, state: "pending", attempts: 0, createdAt: 10, updatedAt: 10 };
}

test("message acceptance stays unconfirmed across restoration until adapter confirmation", () => {
  const original = envelope();
  const accepted = transitionMessage(original, { type: "accept" }, 20);
  assert.equal(accepted.state, "accepted");
  assert.equal(accepted.attempts, 1);
  const restored = JSON.parse(JSON.stringify(accepted)) as MessageEnvelope;
  assert.equal(canTransitionMessage(restored.state, "accept"), false);
  const delivered = transitionMessage(restored, { type: "confirm" }, 30);
  assert.equal(delivered.state, "delivered");
  assert.equal(delivered.id, original.id);
  assert.equal(delivered.seq, original.seq);
  assert.equal(original.state, "pending");
  assert.equal(original.updatedAt, 10);
});

test("held and discarded messages resume only through their explicit transitions", () => {
  const held = transitionMessage(envelope(), { type: "hold", reason: "Awaiting user release" }, 20);
  assert.equal(held.state, "held");
  assert.equal(held.attempts, 0);
  assert.throws(() => transitionMessage(held, { type: "accept" }, 30), /cannot accept/);
  const released = transitionMessage(held, { type: "release" }, 30);
  assert.equal(released.reason, undefined);
  const accepted = transitionMessage(released, { type: "accept" }, 40);
  const discarded = transitionMessage(accepted, { type: "discard", reason: "inbox discarded" }, 50);
  assert.equal(discarded.state, "pending");
  assert.equal(discarded.attempts, 1);
  assert.equal(discarded.id, envelope().id);
  assert.equal(canTransitionMessage("pending", "discard"), false);
});

test("deferred messages stop after five attempts and terminal records cannot be revived", () => {
  let message = envelope();
  for (let attempt = 1; attempt <= 5; attempt++) {
    message = transitionMessage(message, { type: "defer", reason: "offline" }, 10 + attempt);
    assert.equal(message.state, attempt < 5 ? "pending" : "failed");
    assert.equal(message.attempts, attempt);
  }
  const events: MessageTransition["type"][] = ["hold", "release", "accept", "confirm", "defer", "discard", "fail", "expire", "cancel"];
  for (const state of ["delivered", "failed", "expired", "cancelled"] as MessageState[]) {
    assert.equal(isTerminalMessageState(state), true);
    for (const event of events) assert.equal(canTransitionMessage(state, event), false);
  }
  assert.equal(transitionMessage(envelope(), { type: "cancel", reason: "link removed" }, 20).state, "cancelled");
  assert.equal(transitionMessage(envelope(), { type: "expire" }, 20).state, "expired");
});
