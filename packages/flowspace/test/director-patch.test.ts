import assert from "node:assert/strict";
import test from "node:test";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import {
  applyDocumentPatch,
  classifyDocumentDiff,
  parseDocumentPatchOps,
} from "../src/core/documentPatch.ts";
import { placeNewSubgraphInFreeSpace } from "../src/core/layout.ts";

function directorDocument() {
  const doc = emptyDocument();
  const director = newNode("agent", 0, 0, "导演");
  director.canvasRole = "director";
  director.trustTier = "collaborate";
  doc.nodes.push(director);
  return { doc, director };
}

test("strict director patches resolve client IDs and board columns without losing cards", () => {
  const { doc, director } = directorDocument();
  const board = newNode("board", 120, 0, "看板");
  board.columns![0].cards.push({ id: "card-1", text: "保留" });
  doc.nodes.push(board);
  assert.throws(() => parseDocumentPatchOps([{ op: "add_node", clientId: "$x", kind: "note", title: "x", unknown: true }]));
  const result = applyDocumentPatch(doc, [
    { op: "add_node", clientId: "$a", kind: "agent", title: "研究", task: "收集资料" },
    { op: "add_node", clientId: "$b", kind: "agent", title: "撰写", task: "整理报告" },
    { op: "add_edge", clientId: "$wire", source: "$a", target: "$b", kind: "continuation" },
    { op: "add_board_column", nodeId: board.id, columnId: "review", name: "审核", role: "doing" },
    { op: "rename_board_column", nodeId: board.id, columnId: "review", name: "人工审核" },
  ], { actorNodeId: director.id, directorRevision: 1 });
  assert.equal(result.validation.ok, true);
  assert.equal(result.idMap.$a.length > 0, true);
  assert.equal(result.idMap.$wire.length > 0, true);
  const savedBoard = result.document.nodes.find((node) => node.id === board.id)!;
  assert.equal(savedBoard.columns!.find((column) => column.id === "review")!.name, "人工审核");
  assert.equal(savedBoard.columns!.some((column) => column.cards.some((card) => card.text === "保留")), true);
});

test("stage two diff rejects links into existing non-director nodes and finds nearby free space", () => {
  const { doc, director } = directorDocument();
  const existing = newNode("agent", 420, 0, "已有");
  doc.nodes.push(existing);
  const result = applyDocumentPatch(doc, [
    { op: "add_node", clientId: "$new", kind: "agent", title: "新增" },
    { op: "add_edge", clientId: "$wire", source: "$new", target: existing.id, kind: "continuation" },
  ], { actorNodeId: director.id, directorRevision: 1 });
  const diff = classifyDocumentDiff(doc, result.document, director, new Set(), "add_only");
  assert.equal(diff.ok, false);
  assert.ok(diff.hardErrors.some((error) => error.code === "existing_edge_target_forbidden"));
  placeNewSubgraphInFreeSpace(doc, result.document, result.createdNodeIds, { anchorNodeIds: [director.id] });
  const created = result.document.nodes.find((node) => node.id === result.idMap.$new)!;
  assert.ok(created.x >= director.x + director.width || created.y >= director.y + director.height);
  assert.equal(result.document.nodes.find((node) => node.id === existing.id)!.x, existing.x);
});

test("template expansion strips control identity and disables triggers", () => {
  const { doc, director } = directorDocument();
  const template = {
    id: "tpl",
    title: "模板",
    description: "",
    revision: 1,
    w: 600,
    h: 320,
    ports: [],
    nodes: [
      { ...newNode("agent", 0, 0, "控制"), id: "agent", canvasRole: "director" as const, canvasPolicy: { allowedActions: ["edit_full"] as const } },
      { ...newNode("flow", 320, 0, "触发"), id: "trigger", flowType: "flowspace/trigger", config: { mode: "launchpad", enabled: true } },
    ],
    edges: [newEdge("agent", "trigger", "continuation")],
  };
  doc.templates = [template];
  const result = applyDocumentPatch(doc, [{ op: "instantiate_template", templateId: "tpl", groupClientId: "$group" }], { actorNodeId: director.id, directorRevision: 1 });
  const created = result.document.nodes.filter((node) => result.createdNodeIds.includes(node.id));
  assert.equal(created.some((node) => node.canvasRole), false);
  assert.equal(created.find((node) => node.flowType === "flowspace/trigger")?.trigger?.enabled, false);
});

test("director edits keep the user's trigger switch and review only definition changes", () => {
  const { doc, director } = directorDocument();
  director.trustTier = "autonomous";
  const trigger = newFlowNode("flowspace/trigger", 400, 0);
  trigger.trigger = { enabled: true };
  const terminal = newFlowNode("flowspace/exec-terminal", 400, 300);
  terminal.config = { ...terminal.config, approved: ["reviewed"] };
  doc.nodes.push(trigger, terminal);
  const diff = (after: typeof doc) => classifyDocumentDiff(doc, after, director, new Set(), "full").approvals.map((item) => item.code);

  const renamed = applyDocumentPatch(doc, [
    { op: "update_node", nodeId: trigger.id, patch: { title: "每日汇总" } },
    { op: "group_nodes", groupClientId: "$group", nodeIds: [trigger.id, terminal.id], title: "分组" },
  ], { actorNodeId: director.id, directorRevision: 1 });
  const keptTrigger = renamed.document.nodes.find((node) => node.id === trigger.id)!;
  const keptTerminal = renamed.document.nodes.find((node) => node.id === terminal.id)!;
  assert.equal(keptTrigger.trigger?.enabled, true);
  assert.equal(keptTrigger.agentAuthored, undefined);
  assert.deepEqual(keptTerminal.config?.approved, ["reviewed"]);
  assert.equal(diff(renamed.document).includes("enable_trigger"), false);

  const rescheduled = applyDocumentPatch(doc, [
    { op: "update_node", nodeId: trigger.id, patch: { config: { ...trigger.config, intervalSec: 5 } } },
  ], { actorNodeId: director.id, directorRevision: 2 });
  assert.equal(rescheduled.document.nodes.find((node) => node.id === trigger.id)!.trigger?.enabled, true);
  assert.ok(diff(rescheduled.document).includes("enable_trigger"));

  trigger.trigger = { enabled: false };
  const enabled = applyDocumentPatch(doc, [
    { op: "update_node", nodeId: trigger.id, patch: { trigger: { enabled: true } } },
  ], { actorNodeId: director.id, directorRevision: 3 });
  assert.equal(enabled.document.nodes.find((node) => node.id === trigger.id)!.trigger?.enabled, true);
  assert.ok(diff(enabled.document).includes("enable_trigger"));
});
