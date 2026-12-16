import assert from "node:assert/strict";
import test from "node:test";
import {
  missingVariables, noteHint, noteMerges, noteSections, noteSummary, noteUses, readingText,
} from "../src/client/canvas/noteCardModel.ts";
import { appendsToTarget, deliveryChange, rebaseContainerChanges } from "../src/core/containers.ts";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { applyDocumentPatch } from "../src/core/documentPatch.ts";
import { migrateDocument } from "../src/core/migrate.ts";
import {
  frontMatterField, isSourceLine, noteAddition, noteTextPatch, noteTitle, splitFrontMatter, withFrontMatterField,
} from "../src/core/note.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { ContainerStore } from "../src/host/containers.ts";
import type {
  ContainerChange, ContinuationEdge, DeliveryMode, FlowNode, FlowspaceDocument, FlowspaceRun, FlowToken, RunStep,
} from "../src/types.ts";

/** A writer Agent wired into a note, with the Host store that delivers its results. */
function noteFixture(text: string, mode?: DeliveryMode) {
  const doc = emptyDocument();
  const writer = newNode("agent", 0, 0, "审查"), note = { ...newNode("note", 400, 0), text };
  const edge: ContinuationEdge = { ...newEdge(writer.id, note.id, "continuation"), ...(mode ? { delivery: { mode } } : {}) };
  doc.nodes = [writer, note];
  doc.edges = [edge];
  const rows = new Map<string, ContainerChange>();
  const store = new ContainerStore({} as never, {
    get: (id: string) => rows.get(id), entries: () => rows.entries(),
    put: async (id: string, value: ContainerChange) => { rows.set(id, structuredClone(value)); },
    delete: async (id: string) => { rows.delete(id); },
  } as never, () => doc, async () => {}, () => {}, () => { throw new Error("no file access"); });
  const deliver = async (output: string, { round = 1, id = crypto.randomUUID(), origin = "canvas" as FlowspaceRun["origin"] } = {}) => {
    const step = { id, nodeId: writer.id, iteration: round } as RunStep;
    const run = { id: "run", origin, graph: { nodes: doc.nodes, edges: doc.edges }, steps: [step] } as unknown as FlowspaceRun;
    const source = snapshotWithContent(writer, { dataType: "text", value: output });
    await store.deliver(run, edge, { id, edgeId: edge.id, stepId: id, source } as FlowToken, source);
  };
  return { doc, store, deliver, note: () => doc.nodes.find(node => node.id === note.id)! };
}

/** A Host write as the canvas receives it. */
const noteWrite = (nodeId: string, before: string, after: string) => ({
  id: "write", nodeId, by: "agent", at: 1, revision: 2, beforeVersion: "", afterVersion: "",
  before: { kind: "note", text: before }, after: { kind: "note", text: after },
}) as ContainerChange;

test("an unnamed note is titled by its first line until someone names it", () => {
  const note = newNode("note", 0, 0);
  const write = (text: string) => Object.assign(note, noteTextPatch(note, text));
  write("# 展签**规范**\n\n每条不超过 80 字");
  assert.equal(note.title, "展签规范");
  write("- [ ] 核对年代\n- 压缩第二句");
  assert.equal(note.title, "核对年代", "the title follows the first line and drops its markers");
  write("字".repeat(80));
  assert.equal(note.title, `${"字".repeat(60)}…`);
  write("");
  assert.equal(note.title, "便签");
  Object.assign(note, { title: "规范", customTitle: true });
  write("# 另一个开头");
  assert.equal(note.title, "规范");
  const template = { ...newNode("note", 0, 0, "示例条目"), text: "第一条" };
  assert.deepEqual(noteTextPatch(template, "改过"), { text: "改过" }, "a title that never came from the text is a name too");
});

test("saved notes that still carry the default title are named once when they load", () => {
  const doc = emptyDocument();
  doc.nodes = [
    { ...newNode("note", 0, 0), text: "## 验收标准\n- 80 字以内" },
    { ...newNode("note", 0, 0), text: "随手记", customTitle: true },
    { ...newNode("note", 0, 0, "审查记录"), text: "第一条" },
    newNode("note", 0, 0),
  ];
  migrateDocument(doc);
  assert.deepEqual(doc.nodes.map(node => node.title), ["验收标准", "便签", "审查记录", "便签"]);
});

test("front matter carries a skill's metadata without naming the note", () => {
  const body = "# 展签规范\n第一句说清这是什么";
  const skill = withFrontMatterField(body, "description", " 写展签\n或修改展签时 ");
  assert.equal(skill, `---\ndescription: 写展签 或修改展签时\n---\n${body}`);
  assert.equal(splitFrontMatter(skill).body, body);
  assert.equal(noteTitle(skill), "展签规范");
  assert.equal(withFrontMatterField(skill, "description", ""), body, "an emptied block disappears");

  const folded = "---\nname: labels\ndescription: >-\n  写展签\n  时使用\nowner: 'kept'\n---\n正文";
  assert.equal(frontMatterField(splitFrontMatter(folded).header, "description"), "写展签 时使用");
  assert.equal(frontMatterField(splitFrontMatter(folded).header, "owner"), "kept");
  assert.equal(withFrontMatterField(folded, "description", "改过"), "---\nname: labels\ndescription: 改过\nowner: 'kept'\n---\n正文");
  for (const plain of ["---\n只是一段话\n---\n正文", "---\nhttps://example.com\n---\n正文"])
    assert.deepEqual(splitFrontMatter(plain), { header: "", body: plain }, "text between two rules stays in the body");
});

test("a continuation adds a signed section below what is there, once per delivery", async () => {
  const f = noteFixture("星盘那条的年代已核对。\n", "append");
  await f.deliver("机械星图超长，建议压缩第二句。", { round: 3, id: "third" });
  const [kept, blank, signature, section] = f.note().text.split("\n");
  assert.deepEqual([kept, blank, section], ["星盘那条的年代已核对。", "", "机械星图超长，建议压缩第二句。"]);
  assert.match(signature, /^— 审查 · 第 3 轮 · \d\d-\d\d \d\d:\d\d$/);
  assert.equal(isSourceLine(signature), true);
  assert.equal(noteTitle(f.note().text), "星盘那条的年代已核对。");

  const written = f.note().text;
  await f.deliver("机械星图超长，建议压缩第二句。", { round: 3, id: "third" });
  await f.deliver("  \n");
  assert.equal(f.note().text, written, "a repeated delivery and an empty result add nothing");

  await f.deliver("对话里的补充", { origin: "chat" });
  const spoken = f.note().text.split("\n").findLast(isSourceLine)!;
  assert.doesNotMatch(spoken, /轮/, "every chat turn is a run of its own, so it names no round");
});

test("an empty note takes its name from the first added section, not from its signature", async () => {
  const f = noteFixture("", "append");
  await f.deliver("## 第一轮意见\n压缩第二句");
  assert.equal(f.note().title, "第一轮意见");
  assert.equal(isSourceLine(f.note().text.split("\n")[0]), true);
});

test("a replacing wire, and any wire saved without a mode, still swaps the whole text", async () => {
  for (const mode of ["replace", undefined, "lines"] as const) {
    const f = noteFixture("旧稿", mode);
    await f.deliver("新稿");
    assert.equal(f.note().text, "新稿", String(mode));
  }
});

test("new wires into a note add by default and a moved wire takes its new target's default", () => {
  const doc = emptyDocument();
  const agent = newNode("agent", 0, 0), note = newNode("note", 400, 0), board = newNode("board", 400, 300);
  doc.nodes = [agent, note, board];
  const add = (target: string, extra = {}) => ({ op: "add_edge" as const, clientId: `$${target}`, kind: "continuation" as const, source: agent.id, target, ...extra });
  const wires = applyDocumentPatch(doc, [add(note.id), add(board.id)]).document.edges as ContinuationEdge[];
  assert.deepEqual(wires.map(edge => edge.delivery), [{ mode: "append" }, undefined]);
  const replacing = applyDocumentPatch(doc, [add(note.id, { delivery: { mode: "replace" } })]).document.edges[0];
  assert.equal(appendsToTarget(note, replacing), false, "an explicit choice wins");

  const [toNote, toBoard] = wires;
  assert.deepEqual(deliveryChange(toNote, note, agent), { delivery: undefined }, "an Agent input has no writing mode");
  assert.deepEqual(deliveryChange(toBoard, board, note), { delivery: { mode: "append" } });
  assert.deepEqual(deliveryChange(toNote, note, newNode("note", 0, 0)), {}, "the same kind keeps the choice");
  assert.deepEqual(deliveryChange(newEdge(note.id, agent.id, "reference"), agent, note), {});
});

test("a patch that writes a note renames it unless the patch names it", () => {
  const doc = emptyDocument(), note = newNode("note", 0, 0);
  doc.nodes = [note];
  const titleAfter = (patch: { text: string; title?: string }) =>
    applyDocumentPatch(doc, [{ op: "update_node", nodeId: note.id, patch }]).document.nodes[0].title;
  assert.equal(titleAfter({ text: "# 验收标准" }), "验收标准");
  assert.equal(titleAfter({ text: "# 验收标准", title: "标准" }), "标准");
});

test("an added section joins edits made meanwhile, while a replacement yields to them", () => {
  const note = { ...newNode("note", 0, 0), text: "开头" };
  const local = (text: string): FlowspaceDocument => ({ ...emptyDocument(), nodes: [{ ...note, text }], containerRevision: 1 });
  const added = noteWrite(note.id, "开头", "开头\n\n— 审查 · 12-09 19:20\n一段意见"), rewrite = noteWrite(note.id, "开头", "整篇重写");
  const merge = (text: string, item: ContainerChange, history = false) => rebaseContainerChanges(local(text), [item], history).nodes[0].text;

  assert.equal(merge("开头，我又改了一句", added), "开头，我又改了一句\n\n— 审查 · 12-09 19:20\n一段意见");
  assert.equal(merge("开头，我又改了一句", rewrite), "开头，我又改了一句");
  assert.equal(merge("更早的草稿", added, true), "更早的草稿\n\n— 审查 · 12-09 19:20\n一段意见", "undo keeps what an Agent added since");
  assert.equal(rebaseContainerChanges(local("开头，我又改了一句"), [added]).containerRevision, 2);
  assert.equal(noteAddition("开头", "开头接着写"), undefined, "continuing the last line is a rewrite");

  const told = (text: string, item: ContainerChange) => {
    const before = local(text), after = rebaseContainerChanges(before, [item]);
    return noteHint(after.nodes[0], [], [item], noteMerges(before, after, [item]).get(note.id));
  };
  assert.deepEqual(told("开头，我又改了一句", added), { kind: "written", change: added, added: true, revertible: false });
  assert.deepEqual(told("开头，我又改了一句", rewrite), { kind: "kept", change: rewrite });
  assert.deepEqual(told("开头", rewrite), { kind: "written", change: rewrite, added: false, revertible: true });
});

test("a note shows one hint, the most pressing first, and drops it once the text is edited", async () => {
  const f = noteFixture("开头", "append");
  await f.deliver("一段意见");
  const [change] = f.store.changes();
  const hint = (extra: Partial<FlowNode> = {}, missing: string[] = [], changes = f.store.changes()) => noteHint({ ...f.note(), ...extra }, missing, changes);
  assert.deepEqual(hint(), { kind: "written", change, added: true, revertible: true });
  assert.deepEqual(hint({ taint: "untrusted" }), { kind: "untrusted" }, "a mark from elsewhere is not undone by this write");
  const foreign = { ...change, after: { ...change.after!, taint: "untrusted" } } as ContainerChange;
  assert.deepEqual(hint({ taint: "untrusted" }, [], [foreign]), { kind: "untrusted", change: foreign });
  assert.deepEqual(hint({ taint: "untrusted" }, ["展厅"]), { kind: "missing", names: ["展厅"] });
  assert.equal(hint({ text: `${f.note().text}\n看过了` }), undefined);

  await f.store.revert(change.id);
  assert.equal(f.note().text, "开头");
  assert.equal(hint(), undefined, "the user already knows what they took back");
});

test("a note lists its uses and how far each may change it", () => {
  const doc = emptyDocument(), note = newNode("note", 0, 0), agent = newNode("agent", 400, 0), display = newNode("display", 400, 300);
  const refer = (target: string, extra = {}) => ({ ...newEdge(note.id, target, "reference"), ...extra });
  doc.nodes = [note, agent, display];
  doc.edges = [
    refer(agent.id, { slot: "context", permission: "read" }), refer(agent.id, { slot: "inject", permission: "edit" }),
    refer(agent.id, { slot: "context", permission: "edit", ask: true }), refer(display.id),
    refer("removed"), newEdge(agent.id, note.id, "continuation"),
  ];
  assert.deepEqual(noteUses(doc, note).map(use => [use.target.id, use.slot, use.access]), [
    [agent.id, "context", "read"], [agent.id, "inject", "edit"], [agent.id, "context", "ask"], [display.id, undefined, "read"],
  ]);
});

test("the sheet leaves out an opening line only when the header shows all of it", () => {
  const named = (text: string, title = noteTitle(text)) => ({ text, title });
  const rules = named("---\nname: labels\n---\n\n# 展签**规范**\n\n每条不超过 80 字");
  assert.equal(readingText(rules, true), "每条不超过 80 字");
  assert.equal(readingText(rules, false), "# 展签**规范**\n\n每条不超过 80 字");
  for (const [text, title] of [["- 核对年代\n- 压缩第二句"], ["| 展品 | 字数 |\n| --- | --- |\n| 水钟 | 54 |"], ["# 展签规范\n正文", "写作约束"]])
    assert.equal(readingText(named(text, title), true), text, "a list, a table and a name of its own keep the line");

  const log = named("审查记录\n\n— 审查 · 第 1 轮 · 12-10 09:00\n一条超长\n\n— 审查 · 第 2 轮 · 12-10 09:30\n通过");
  assert.deepEqual(noteSections(readingText(log, true)).map(({ source, text }) => [source, text.trim()]), [
    ["— 审查 · 第 1 轮 · 12-10 09:00", "一条超长"], ["— 审查 · 第 2 轮 · 12-10 09:30", "通过"],
  ]);
  assert.equal(noteSummary(log), "一条超长");
});

test("a quoted variable is missing only when no card on the canvas defines it", () => {
  const doc = emptyDocument(), exhibit = newFlowNode("flowspace/variable", 0, 0);
  exhibit.config = { ...exhibit.config, name: "展品" };
  doc.nodes = [exhibit];
  assert.deepEqual(missingVariables(doc, "正在写 {{var.展品}}，在 {{var.展厅}}。{{var.展厅}}周一闭馆"), ["展厅"]);
  assert.deepEqual(missingVariables(doc, "没有引用变量"), []);
});

test("a note keeps a bounded number of recorded writes", async () => {
  const f = noteFixture("", "append");
  for (let index = 0; index < 45; index++) await f.deliver(`意见 ${index}`);
  const changes = f.store.changes();
  assert.equal(changes.length, 40);
  assert.equal(changes.at(-1)!.after?.kind === "note" && changes.at(-1)!.after?.text, f.note().text, "the latest write stays revertible");
});
