import assert from "node:assert/strict";
import test from "node:test";
import { validateDocument } from "../src/core/documentPatch.ts";
import { emptyDocument, newEdge, newNode } from "../src/core/document.ts";

test("document validation keeps display reference output legal and reports empty agents", () => {
  const doc = emptyDocument();
  const display = newNode("display", 0, 0, "Result");
  const agent = newNode("agent", 380, 0, "Reader");
  agent.task = "read";
  agent.draft = "read";
  doc.nodes.push(display, agent);
  doc.edges.push(newEdge(display.id, agent.id, "reference"));
  const result = validateDocument(doc);
  assert.equal(result.errors.length, 0);
  assert.equal(result.ok, true);
});

test("document validation collects endpoint errors and warnings in one pass", () => {
  const doc = emptyDocument();
  const agent = newNode("agent", 0, 0, "Empty");
  doc.nodes.push(agent);
  doc.edges.push({ ...newEdge(agent.id, "missing", "continuation"), id: "bad-edge" });
  const result = validateDocument(doc);
  assert.ok(result.errors.some((item) => item.code === "missing_endpoint"));
  assert.ok(result.warnings.some((item) => item.code === "empty_agent_task"));
  assert.ok(result.healthScore < 100);
});
