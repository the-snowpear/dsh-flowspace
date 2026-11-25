import assert from "node:assert/strict";
import test from "node:test";
import { resolveEffectivePolicy, resolveVisibleNodeIds } from "../src/core/controlPolicy.ts";
import { emptyDocument, newNode } from "../src/core/document.ts";

test("control policy resolves tier defaults and explicit limits", () => {
  const director = newNode("agent", 0, 0);
  director.canvasRole = "director";
  director.trustTier = "observe";
  const policy = resolveEffectivePolicy(director, { limits: { maxStartsPerStep: 4 } });
  assert.deepEqual(policy.scope, { kind: "canvas", canvasId: "main" });
  assert.ok(policy.allowedActions.includes("read_doc"));
  assert.equal(policy.allowedActions.includes("start"), false);
  assert.equal(policy.limits.maxStartsPerStep, 4);
  assert.equal(policy.releaseHandling, "confirm");
});

test("control policy follows role-specific observe and autonomous defaults", () => {
  const operator = newNode("agent", 0, 0);
  operator.canvasRole = "operator";
  operator.trustTier = "observe";
  assert.deepEqual(resolveEffectivePolicy(operator).allowedActions, ["inspect", "board"]);

  const director = newNode("agent", 0, 0);
  director.canvasRole = "director";
  director.trustTier = "observe";
  assert.deepEqual(resolveEffectivePolicy(director).allowedActions, [
    "inspect", "read_doc", "validate", "present", "board",
  ]);

  director.trustTier = "autonomous";
  assert.ok(resolveEffectivePolicy(director).allowedActions.includes("edit_full"));
  assert.equal(resolveEffectivePolicy(director).releaseHandling, "allow");
});

test("groups and node scopes include only their declared canvas region", () => {
  const doc = emptyDocument();
  const outer = newNode("group", 0, 0, "Outer");
  const inner = newNode("group", 10, 10, "Inner");
  inner.parentId = outer.id;
  const child = newNode("agent", 20, 20, "Child");
  child.parentId = inner.id;
  const outside = newNode("note", 300, 0, "Outside");
  doc.nodes.push(outer, inner, child, outside);
  assert.deepEqual([...resolveVisibleNodeIds(doc, { scope: { kind: "groups", ids: [outer.id] } })], [outer.id, inner.id, child.id]);
  assert.deepEqual([...resolveVisibleNodeIds(doc, { scope: { kind: "nodes", ids: [child.id] } })], [child.id]);
});
