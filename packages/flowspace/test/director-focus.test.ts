import assert from "node:assert/strict";
import test from "node:test";
import { newNode } from "../src/core/document.ts";
import { DirectorService } from "../src/host/directorService.ts";
import { createHostState } from "../src/host/state.ts";

test("director focus is filtered to the actor scope and remains in host memory", () => {
  const state = createHostState();
  const director = newNode("agent", 0, 0, "Director");
  director.canvasRole = "director";
  director.trustTier = "observe";
  const visible = newNode("note", 40, 0, "Visible");
  const hidden = newNode("note", 80, 0, "Hidden");
  state.doc.nodes.push(director, visible, hidden);
  let publishes = 0;
  const ctx = { tools: { register: () => () => undefined } } as never;
  const service = new DirectorService({ ctx, state, publish: () => { publishes++; } });
  service.setFocus(director.id, {
    token: "focus-1",
    nodeIds: [visible.id, "missing"],
    viewport: { x: 0, y: 0, w: 320, h: 240 },
  });
  assert.deepEqual(state.directorFocus.get(director.id)?.nodeIds, [visible.id]);
  assert.equal(publishes, 0);
  service.dispose();
});
