import test from "node:test";
import { normalizeBoardColumns, moveBoardCard, boardProgress, removeBoardColumn, updateBoardColumn, addBoardCard, setBoardColumnRole, findBoardCard, clearCompletedBoardCards, updateBoardCard, removeBoardCard, resolveBoardReference } from "../src/core/board.ts";
import { newNode, newEdge, emptyDocument, referenceTitle } from "../src/core/document.ts";
import { type BoardColumn } from "../src/types.ts";
import assert from "node:assert/strict";
import { DshRuntime } from "../src/host/runtime.ts";
import { buildLocalEdgePayloadFallback } from "../src/client/PayloadPeekPopover.tsx";
import { checkDocument } from "../src/host/storage.ts";

function legacyBoard() {
  return {
    ...newNode("board", 80, 80),
    columns: [
      { id: "todo", name: "待办", cards: [{ id: "a", text: "Acceptance criteria" }, { id: "b", text: "Review UI" }] },
      { id: "doing", name: "进行中", cards: [] },
      { id: "done", name: "完成", cards: [{ id: "done-card", text: "Collect inputs" }] },
    ] satisfies BoardColumn[],
  };
}

test("reordering and moving preserve card identity and complete or reopen across Done", () => {
  const columns = normalizeBoardColumns(legacyBoard().columns);
  assert.equal(moveBoardCard(columns, "a", "todo", "b"), columns);
  let next = moveBoardCard(columns, "b", "todo", "a", 1);
  assert.deepEqual(next[0].cards.map((card) => card.id), ["b", "a"]);
  assert.equal(next[0].cards[0].updatedAt, 1);
  next = moveBoardCard(next, "b", "doing");
  assert.equal(next[1].cards[0].id, "b");
  assert.equal(boardProgress(next).doing, 1);
  next = moveBoardCard(next, "b", "done", "done-card");
  assert.equal(next[2].cards[0].id, "b");
  assert.equal(next[2].cards[0].done, true);
  assert.equal(next[2].cards[0].previousColumnId, "doing");
  next = moveBoardCard(next, "b", "todo");
  assert.equal(next[0].cards[1].done, false);
  assert.equal(next[0].cards[1].previousColumnId, undefined);
  assert.deepEqual(columns[0].cards.map((card) => card.id), ["a", "b"]);
});

test("column changes protect tasks and preserve completion through migration", () => {
  const columns = normalizeBoardColumns(legacyBoard().columns);
  assert.equal(removeBoardColumn(columns, "todo"), columns);
  assert.equal(removeBoardColumn(columns, "todo", "todo"), columns);
  let next = updateBoardColumn(columns, "doing", (column) => ({ ...column, name: "Review", color: "teal", wipLimit: 1, collapsed: true }));
  next = addBoardCard(next, "doing", { id: "new", text: "New task", priority: "urgent" });
  assert.equal(boardProgress(next).next?.id, "new");
  next = setBoardColumnRole(next, "doing", "done");
  assert.equal(findBoardCard(next, "done-card")?.card.done, true);
  assert.equal(next.filter((column) => column.role === "done").length, 1);
  next = removeBoardColumn(next, "done", "todo");
  assert.equal(findBoardCard(next, "done-card")?.card.done, true);
  assert.equal(findBoardCard(next, "done-card")?.column.id, "todo");
  next = clearCompletedBoardCards(next, "todo");
  assert.equal(findBoardCard(next, "done-card"), undefined);
  assert.equal(findBoardCard(next, "a")?.column.id, "todo");
});

test("single-card references resolve current columns, titles and content by stable ID", async () => {
  const board = legacyBoard();
  const agent = newNode("agent", 680, 100);
  const edge = { ...newEdge(board.id, agent.id, "reference"), sourceItemKey: "a" };
  const whole = newEdge(board.id, agent.id, "reference");
  const doc = { ...emptyDocument(), nodes: [board, agent], edges: [edge, whole] };
  board.selectedItems = ["b"];
  const records = new Map();
  const runtime = new DshRuntime({} as never, (id) => doc.nodes.find((node) => node.id === id), {} as never,
    new Map(), { get: key => records.get(key), entries: () => records.entries(), put: async (key, value) => { records.set(key, value); } });
  const captured = await runtime.reference(board, edge);
  assert.equal(captured.referenceKind, "board-card");
  assert.doesNotMatch(captured.text, /Review UI/);
  assert.match((await runtime.reference(board, whole)).text, /Review UI/);
  const moved = moveBoardCard(normalizeBoardColumns(board.columns), "a", "doing");
  doc.nodes[0] = { ...board, columns: updateBoardCard(moved, "a", (card) => ({
    ...card, text: "Updated Acceptance", checklist: [{ id: "sub", text: "Latest checklist", done: false }],
  })) };
  const updated = await runtime.reference(board, edge);
  const preview = buildLocalEdgePayloadFallback(doc, null, edge);
  assert.equal(preview.content, updated.text);
  assert.equal(preview.sourceTitle, "Updated Acceptance");
  assert.equal(referenceTitle(doc.nodes[0], edge), updated.title);
  assert.match(updated.text, /进行中[\s\S]+Latest checklist/);
  assert.notEqual(updated.version, captured.version);
  doc.nodes[0].selectedItems = ["a", "b"];
  doc.nodes[0].columns = removeBoardCard(doc.nodes[0].columns!, "a");
  const missing = await runtime.reference(board, edge);
  assert.equal(missing.missing, true);
  assert.doesNotMatch(missing.text, /Review UI/);
  checkDocument(doc);
  assert.deepEqual(doc.edges, [whole]);
  assert.deepEqual(doc.nodes[0].selectedItems, ["b"]);
  assert.equal(resolveBoardReference(doc.nodes[0]).text, "## [待办]\n- [ ] Review UI");
});
