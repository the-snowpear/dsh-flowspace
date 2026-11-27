import assert from "node:assert/strict";
import test from "node:test";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { edgeVisualState, referenceWireBadge } from "../src/client/canvas/edgeVisualState.ts";
import { messageLinkInk, messageLinkMarkers, nativeExchangeInk, wireInk, wireStrokeColors, type WirePalette } from "../src/client/canvas/wireCanvasPalette.ts";
import { runtimeIndex } from "../src/client/sceneModel.ts";
import { buildLocalEdgePayloadFallback } from "../src/client/PayloadPeekPopover.tsx";

for (const [slot, color] of [["identity", "violet"], ["context", "context"], ["skill", "violet"], ["tool", "amber"], ["check", "green"]] as const) {
  test(`Step 3 ${slot} keeps a static slot color regardless of capsule versions`, () => {
    const source = newNode("note", 0, 0), target = newNode("agent", 600, 0);
    for (const capsule of [{}, { always: true }, { sentVersion: "older" }]) {
      const edge = { ...newEdge(source.id, target.id, "reference"), slot, ...capsule };
      const state = edgeVisualState(edge, { nodesById: new Map([[source.id, source], [target.id, target]]), sourceVersions: { [source.id]: "current" }, runtime: runtimeIndex(null) });
      assert.equal(state, "slot-" + slot);
      const ink = wireInk({ edge, evState: state });
      assert.deepEqual([ink.color, ink.width, ink.dash, ink.animation], [color, 1.3, [5, 4], undefined]);
      assert.equal(buildLocalEdgePayloadFallback({ ...emptyDocument(), nodes: [source, target] }, null, edge).freshness, "live");
    }
  });
}

test("Step 3 only attachments retain pending/sent/updated/always and Loadout uses its static bus", () => {
  const source = newNode("file", 0, 0), target = newNode("agent", 600, 0);
  const context = { nodesById: new Map([[source.id, source], [target.id, target]]), sourceVersions: { [source.id]: "current" }, runtime: runtimeIndex(null) };
  const edge = { ...newEdge(source.id, target.id, "reference"), slot: "inject" as const };
  assert.equal(edgeVisualState(edge, context), "pending");
  assert.equal(edgeVisualState({ ...edge, sentVersion: "current" }, context), "sent");
  assert.equal(edgeVisualState({ ...edge, sentVersion: "older" }, context), "updated");
  assert.equal(edgeVisualState({ ...edge, always: true }, context), "always");
  const loadout = newFlowNode("flowspace/loadout", 0, 0); context.nodesById.set(source.id, { ...loadout, id: source.id });
  const state = edgeVisualState(edge, context);
  assert.equal(state, "loadout");
  assert.deepEqual(wireInk({ edge, evState: state }), { color: "accent", width: 1.8, alpha: .8, dash: [8, 3, 2, 3], animation: undefined });
});

test("Step 3 error exits retain dark/bright red through both renderer stroke projections", () => {
  const edge = { ...newEdge("source", "target", "continuation"), sourcePort: "error" };
  const context = { nodesById: new Map(), runtime: runtimeIndex(null) };
  assert.equal(edgeVisualState(edge, context), "error-idle");
  context.runtime.statuses.set("target", "running"); context.runtime.runningConsumed.add(edge.id);
  const state = edgeVisualState(edge, context); assert.equal(state, "error-active");
  const ink = wireInk({ edge, evState: state });
  assert.equal(ink.color, "errorActive"); assert.deepEqual(ink.dash, []);
  const palette = { errorActive: "#ff4444", running: "#0000ff", runningBright: "#aaaaff" } as WirePalette;
  assert.deepEqual(wireStrokeColors(ink, palette), { base: "#ff4444", light: "#ff4444" });
  assert.deepEqual(wireInk({ edge: { ...edge, sourcePort: "out", trigger: "confirm" }, evState: "idle" }).dash, [8, 5]);
  assert.equal(wireInk({ edge: { ...edge, kind: "event" }, evState: "idle" }).width, 1.2);
});

test("Step 3 write grants, tools, checks and Loadout have compact semantic badges", () => {
  const note = newNode("note", 0, 0), agent = newNode("agent", 600, 0), loadout = newFlowNode("flowspace/loadout", 0, 300);
  const edge = { ...newEdge(note.id, agent.id, "reference"), permission: "edit" as const };
  assert.deepEqual(referenceWireBadge(edge, note, agent), { icon: "edit", labelKey: "flow_permission_edit" });
  assert.equal(referenceWireBadge({ ...edge, slot: "tool" }, note, agent)?.labelKey, "agent_slot_tool");
  assert.equal(referenceWireBadge({ ...edge, slot: "check" }, note, agent)?.labelKey, "agent_slot_check");
  assert.equal(referenceWireBadge(edge, loadout, agent)?.labelKey, "loadout_title");
});

test("Step 3 independent message links use cyan and directional arrows while native exchanges use purple", () => {
  assert.equal(messageLinkInk({ broken: false, held: 0, enabled: true, selected: false }).color, "message");
  assert.equal(nativeExchangeInk().color, "team");
  assert.deepEqual(messageLinkMarkers("both"), { arrow: true, startArrow: true });
  assert.deepEqual(messageLinkMarkers("forward"), { arrow: true, startArrow: false });
});

test("Step 3 local preview preserves an explicit empty frozen text", () => {
  const source = { ...newNode("note", 0, 0), text: "new live content" }, target = newNode("agent", 600, 0);
  const edge = { ...newEdge(source.id, target.id, "reference"), snapshotText: "" };
  assert.equal(buildLocalEdgePayloadFallback({ ...emptyDocument(), nodes: [source, target] }, null, edge).content, "");
});
