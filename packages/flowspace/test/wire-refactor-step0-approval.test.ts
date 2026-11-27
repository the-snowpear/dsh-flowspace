import assert from "node:assert/strict";
import test from "node:test";
import type { ToolExecution } from "@deepseek-ai/dsh-tools";
import type { KvTable } from "@deepseek-ai/dsh-storage-domain";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { canvasEntry } from "../src/core/containers.ts";
import { ContainerStore, registerContainerTools, versionOf } from "../src/host/containers.ts";
import { VariableStore } from "../src/host/variables.ts";
import { TaintGuard, isFlowspaceSideEffectTool, type FamilyMessageOwners, type SessionFamilyRecord, type TaintedSessionRecord } from "../src/host/taintGuard.ts";
import type { ContainerChange, VariableRecord } from "../src/types.ts";

function memoryTable<T>(initial: [string, T][] = []) {
  const records = new Map(initial);
  return {
    entries: () => records.entries(), get: (key: string) => records.get(key),
    put: async (key: string, value: T) => { records.set(key, structuredClone(value)); },
    delete: async (key: string) => { records.delete(key); },
  } as KvTable<string, T>;
}

type WriteTool = "board_write" | "note_write" | "file_write" | "var_set";
function fixture(name: WriteTool, tainted: boolean, ask: boolean) {
  const doc = emptyDocument(), agent = { ...newNode("agent", 300, 0), sessionId: "writer" };
  const source = name === "var_set" ? newFlowNode("flowspace/variable", 0, 0)
    : newNode(name === "board_write" ? "board" : name === "note_write" ? "note" : "file", 0, 0);
  if (name === "var_set") source.config = { name: "value", type: "text", scope: "canvas", initial: "before" };
  if (name === "file_write") source.text = "result.txt";
  const edge = { ...newEdge(source.id, agent.id, "reference"), permission: "edit" as const, ask };
  doc.nodes = [source, agent]; doc.edges = [edge];
  const tools = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<unknown> }>();
  let approvals = 0, outcome = "allowed-once", disk = "before", version = "v1";
  const ctx = {
    get: (key: string) => key === "approval" ? { request: async () => { approvals++; return outcome; } } : undefined,
    tools: { register: (tool: { name: string; execute: (args: unknown, exec: unknown) => Promise<unknown> }) => tools.set(tool.name, tool) },
    fs: {
      resolve: async (path: string) => path, contains: () => true,
      stat: async () => ({ version }), readText: async () => disk,
      writeText: async (_path: unknown, value: string) => { disk = value; version = "v2"; return { version, after: value }; },
    },
  };
  const scheduler = { transact: async <T>(action: () => Promise<T>) => action(), activeSessionStep: () => undefined };
  const containers = new ContainerStore(ctx as never, memoryTable<ContainerChange>(), () => doc, async () => {}, () => {},
    () => ({ base: "C:/workspace", full: "C:/workspace/result.txt", rel: "result.txt" }), () => tainted);
  const variables = new VariableStore(memoryTable<VariableRecord>(), () => doc, () => [], () => {}, () => {}, () => tainted);
  registerContainerTools(ctx as never, containers, scheduler as never);
  variables.registerTools(ctx as never, scheduler as never);
  const family = { sessionId: agent.sessionId, rootSessionId: agent.sessionId, firstBoundAt: 1, createdAt: 1 };
  const guard = new TaintGuard(ctx as never, {
    families: memoryTable<SessionFamilyRecord>([[agent.sessionId, family]]),
    tainted: memoryTable<TaintedSessionRecord>(tainted ? [[agent.sessionId, { ...family, markedAt: 1, reason: "test" }]] : []),
    messageOwners: memoryTable<FamilyMessageOwners>(), boundSessionIds: () => [agent.sessionId], strictWebToolTaint: () => false,
    isSideEffectTool: isFlowspaceSideEffectTool,
    handlesToolApproval: exec => containers.handlesToolApproval(exec) || variables.handlesToolApproval(exec),
  });
  const args = name === "var_set" ? { edgeId: edge.id, value: "after" }
    : name === "board_write" ? { edgeId: edge.id, action: "add", expectedVersion: "absent", text: "after" }
    : { edgeId: edge.id, expectedVersion: name === "file_write" ? "v1" : versionOf(canvasEntry(source)), text: "after" };
  const exec = { agent: { id: agent.sessionId }, name, arguments: args, callId: "write-call", signal: new AbortController().signal } as ToolExecution;
  const written = () => name === "var_set" ? variables.read(source, {}).value
    : name === "file_write" ? disk
    : name === "note_write" ? doc.nodes.find(node => node.id === source.id)?.text
    : doc.nodes.find(node => node.id === source.id)?.columns?.some(column => column.cards.some(card => card.text === "after"));
  return { doc, guard, exec, tools, args, written, approvals: () => approvals, deny: () => { outcome = "rejected"; } };
}

for (const name of ["board_write", "note_write", "file_write", "var_set"] as const) {
  for (const tainted of [false, true]) for (const ask of [false, true]) {
    test(`${name}: tainted=${tainted}, edge.ask=${ask} uses exactly one approval owner`, async () => {
      const f = fixture(name, tainted, ask);
      const decision = await f.guard.preExecute(f.exec, async () => ({ kind: "allow" }));
      assert.equal(decision.kind, "allow", "the authorized implementation owns this call's approval");
      await f.tools.get(name)!.execute(f.args, f.exec);
      assert.equal(f.approvals(), tainted || ask ? 1 : 0);
      assert.equal(f.written(), name === "board_write" ? true : "after");
    });
  }

  test(`${name}: absent, revoked or read-only mounts keep the taint guard fallback`, async () => {
    const f = fixture(name, true, true);
    f.doc.edges[0].permission = "read";
    assert.equal((await f.guard.preExecute(f.exec, async () => ({ kind: "allow" }))).kind, "ask");
    f.doc.edges = [];
    assert.equal((await f.guard.preExecute(f.exec, async () => ({ kind: "allow" }))).kind, "ask");
    await assert.rejects(() => f.tools.get(name)!.execute(f.args, f.exec), /写入授权/);
    assert.equal(f.approvals(), 0);
  });

  test(`${name}: internal rejection prevents the write and never prompts twice`, async () => {
    const f = fixture(name, true, true);
    const before = f.written();
    f.deny();
    assert.equal((await f.guard.preExecute(f.exec, async () => ({ kind: "allow" }))).kind, "allow");
    await assert.rejects(() => f.tools.get(name)!.execute(f.args, f.exec), /未获批准/);
    assert.equal(f.approvals(), 1);
    assert.equal(f.written(), before);
  });
}

test("an earlier guard denial or ask is preserved when internal approval is available", async () => {
  const f = fixture("note_write", true, true);
  const denied = { kind: "deny" as const, reason: "earlier policy" };
  assert.deepEqual(await f.guard.preExecute(f.exec, async () => denied), denied);
  const asked = { kind: "ask" as const, reason: "another policy requires confirmation" };
  assert.deepEqual(await f.guard.preExecute(f.exec, async () => asked), asked);
  assert.equal(f.approvals(), 0);
});

test("a tool with no internal approval owner remains guarded even when its name is usually internal", async () => {
  const f = fixture("note_write", true, true);
  const guard = new TaintGuard({} as never, {
    families: memoryTable<SessionFamilyRecord>(),
    tainted: memoryTable<TaintedSessionRecord>([["writer", { sessionId: "writer", rootSessionId: "writer", markedAt: 1, reason: "test" }]]),
    messageOwners: memoryTable<FamilyMessageOwners>(), boundSessionIds: () => [], strictWebToolTaint: () => false,
    isSideEffectTool: isFlowspaceSideEffectTool,
  });
  assert.equal((await guard.preExecute(f.exec, async () => ({ kind: "allow" }))).kind, "ask");
});

const canvasCalls = [
  ...["canvas_apply_changes", "canvas_start", "canvas_control", "canvas_answer", "canvas_release"].map(name => ({ name, args: {}, sideEffect: true })),
  ...["add", "edit", "delete", "move", "toggle", "comment", "check"].map(action => ({ name: "canvas_board_action", args: { action }, sideEffect: true })),
  { name: "canvas_board_action", args: undefined, sideEffect: true },
  { name: "canvas_board_action", args: { action: "read" }, sideEffect: false },
  { name: "canvas_inspect", args: {}, sideEffect: false },
];
for (const { name, args, sideEffect } of canvasCalls) for (const tainted of [false, true]) {
  test(`${name} ${JSON.stringify(args)}: production side-effect rule with tainted=${tainted}`, async () => {
    const f = fixture("note_write", tainted, false);
    assert.equal(isFlowspaceSideEffectTool(name, args), sideEffect);
    const exec = { ...f.exec, name, arguments: args };
    assert.equal((await f.guard.preExecute(exec, async () => ({ kind: "allow" }))).kind,
      tainted && sideEffect ? "ask" : "allow");
    assert.equal(f.approvals(), 0, "canvas calls never delegate to container approval");
  });
}
