import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { Session, SessionStore, SessionId, SessionSeq, SessionLogOffset, pluginRecordOf } from "@deepseek-ai/dsh-session";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ToolExecution, ToolExecutionResult } from "@deepseek-ai/dsh-tools";
import { TaintGuard, familyMessageKey, type FamilyMessageOwners, type SessionFamilyRecord, type TaintedSessionRecord } from "../src/host/taintGuard.ts";
import { newNode } from "../src/core/document.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";

const requireTools = createRequire(import.meta.resolve("@deepseek-ai/dsh-tools"));
const { default: NativeTools } = await import(pathToFileURL(requireTools.resolve("@deepseek-ai/dsh-tools")).href);
const { default: NativeSystemPrompt } = await import(pathToFileURL(requireTools.resolve("@deepseek-ai/dsh-system-prompt")).href);
const { ToolExecutionPipeline } = await import(pathToFileURL(requireTools.resolve("@deepseek-ai/dsh-tools/pipeline")).href);
const { createScope } = await import(pathToFileURL(requireTools.resolve("@deepseek-ai/dsh-scope")).href);
const approvalPath = requireTools.resolve("@deepseek-ai/dsh-user-approval");
const requireApproval = createRequire(approvalPath);
const { ApprovalService } = await import(pathToFileURL(approvalPath).href);
const { default: SessionProjections } = await import(pathToFileURL(requireApproval.resolve("@deepseek-ai/dsh-session-projection")).href);

function table<T>() {
  const rows = new Map<string, T>();
  return { rows, get: (id: string) => rows.get(id), entries: () => rows.entries(), put: async (id: string, value: T) => { rows.set(id, structuredClone(value)); } };
}
async function fixture(t: TestContext) {
  const ctx = new Context(), sessionsPlugin = ctx.plugin(SessionStore);
  await new Promise<void>(resolve => setImmediate(resolve));
  const families = table<SessionFamilyRecord>(), tainted = table<TaintedSessionRecord>(), messageOwners = table<FamilyMessageOwners>();
  const bound: string[] = [], errors: unknown[] = [];
  let strict = false;
  const deps = { families, tainted, messageOwners, boundSessionIds: () => bound, strictWebToolTaint: () => strict, log: (error: unknown) => errors.push(error) };
  const guard = new TaintGuard(ctx, deps); await guard.start();
  t.after(async () => { guard.dispose(); await sessionsPlugin.dispose(); });
  const make = (id: string, parent?: string) => ctx.sessions.create(SessionId(id), parent ? { meta: { parentSession: SessionId(parent), origin: "subagent" } } : undefined);
  const observe = (session: Session) => guard.observeAgent({ id: session.id, session });
  return { ctx, guard, deps, families, tainted, messageOwners, bound, errors, make, observe, strict: (value: boolean) => { strict = value; } };
}
function userMessage(session: Session, id: string, text = "history") {
  session.append("turn/start", { turn: 1 });
  session.append("user/message", { id, role: "user", source: { kind: "user" }, content: [{ type: "text", text }] } as never, { surfaceOp: "append" });
  session.append("turn/end", { turn: 1, reason: { kind: "completed" } });
}

test("taint persists across descendants, unbinding and guard restart without touching independent chats", async t => {
  const f = await fixture(t), root = f.make("family-root"), independent = f.make("independent");
  f.bound.push(root.id); await f.guard.bindRoot(root.id); await f.guard.mark(root.id, "external-trigger");
  const child = f.make("family-child", root.id); await f.observe(child);
  const grandchild = f.make("family-grandchild", child.id); await f.observe(grandchild);
  await f.observe(independent); f.bound.length = 0;
  assert.deepEqual(new Set(f.guard.listTainted()), new Set([root.id, child.id, grandchild.id]));
  assert.equal(f.guard.hasFamily(independent.id), false);
  assert.throws(() => f.guard.assertCanFork(root.id), /分叉/);
  f.guard.dispose();
  const restored = new TaintGuard(f.ctx, f.deps); t.after(() => restored.dispose()); await restored.start();
  assert.equal(restored.isTainted(child.id), true);
  const late = f.make("late-child", child.id); await restored.observeAgent({ id: late.id, session: late });
  assert.equal(restored.isTainted(late.id), true);
});

test("native fork before the taint marker inherits via persisted original message identity", async t => {
  const f = await fixture(t), root = f.make("fork-source"); userMessage(root, "original-message");
  const originalCut = SessionSeq(1);
  await f.guard.bindRoot(root.id); await f.guard.mark(root.id, "network");
  await new Promise<void>(resolve => queueMicrotask(resolve));
  assert.ok(root.snapshotEvents().some(event => pluginRecordOf(event)?.type === "plugin:dsh-flowspace/family"));
  const fork = f.ctx.sessions.fork(root, originalCut, SessionId("native-fork"));
  assert.equal(fork.header.parentSession, undefined, "published rc.3 ordinary forks do not record a parent");
  await f.observe(fork);
  assert.equal(f.guard.isTainted(fork.id), true);
  assert.equal(f.families.get(fork.id)?.parentSessionId, root.id);
  const unrelated = f.make("same-text-new-id"); userMessage(unrelated, "different-message"); await f.observe(unrelated);
  assert.equal(f.guard.hasFamily(unrelated.id), false);
  assert.equal(f.guard.isTainted(unrelated.id), false);
  const spoofed = f.make("same-id-different-content"); userMessage(spoofed, "original-message", "other content");
  assert.notEqual(familyMessageKey(root.snapshotEvents()[1]), familyMessageKey(spoofed.snapshotEvents()[1]));
});

test("empty native seeds have no provable ancestry and are not globally tainted", async t => {
  const f = await fixture(t);
  const empty = Session.create(SessionId("empty-native-fork"), [], { version: 4, id: SessionId("empty-native-fork"), createdAt: 1, isSeeded: true }, SessionLogOffset(0));
  await f.observe(empty);
  assert.equal(f.guard.hasFamily(empty.id), false);
  assert.equal(f.guard.isTainted(empty.id), false);
});

test("agent messages and settled reports carry taint in both directions", async t => {
  const f = await fixture(t), parent = f.make("message-parent"), child = f.make("message-child", parent.id);
  await f.guard.bindRoot(parent.id); await f.observe(child);
  await f.guard.mark(child.id, "external-input");
  await f.guard.messageReceived(parent.id, { kind: "subagent-settled", senderSessionId: child.id });
  assert.equal(f.guard.isTainted(parent.id), true);
  const peer = f.make("message-peer");
  await f.guard.messageReceived(peer.id, { kind: "agent-message", senderSessionId: parent.id });
  assert.equal(f.guard.isTainted(peer.id), true);
  assert.equal(f.guard.hasFamily(peer.id), true);
});

test("raw snapshots mark the receiving session and native web tools default to a hint", async t => {
  const f = await fixture(t), agent = f.make("web-session"), strictAgent = f.make("strict-web-session");
  await f.guard.bindRoot(agent.id); await f.guard.bindRoot(strictAgent.id);
  const result = { content: [{ type: "text", text: "web" }] } as ToolExecutionResult;
  const exec = (session: Session) => ({ agent: { id: session.id, session }, name: "web_fetch", signal: new AbortController().signal } as ToolExecution);
  await f.guard.recordToolResult(exec(agent), result);
  assert.equal(f.guard.isTainted(agent.id), false); assert.ok(f.guard.listWebFetched().includes(agent.id));
  f.strict(true); await f.guard.recordToolResult(exec(strictAgent), result);
  assert.equal(f.guard.isTainted(strictAgent.id), true);
  const note = newNode("note", 0, 0);
  await f.guard.beforeInput(agent.id, [{ ...snapshotWithContent(note, { dataType: "text", value: "external" }), taint: "untrusted" }]);
  assert.equal(f.guard.isTainted(agent.id), true);
});

test("the native inbox event cannot race a high-risk tool into an untainted decision", async t => {
  const f = await fixture(t), sender = f.make("event-sender"), receiver = f.make("event-receiver");
  await f.guard.bindRoot(sender.id); await f.guard.mark(sender.id, "network");
  const agent = { id: receiver.id, session: receiver } as Agent;
  f.ctx.emit("agent/inbox/inserted", { agent, message: { id: "event-message", role: "user", content: [],
    source: { kind: "agent-message", form: "relay", senderSessionId: sender.id } } as never });
  const decision = await f.guard.preExecute({ agent, name: "bash", arguments: {}, signal: new AbortController().signal } as ToolExecution,
    async () => ({ kind: "allow" }));
  assert.equal(decision.kind, "ask");
  assert.ok(f.tainted.get(receiver.id));
});

test("previous denials stay denied and unrelated read tools remain available", async t => {
  const f = await fixture(t), session = f.make("policy-session"); await f.guard.bindRoot(session.id); await f.guard.mark(session.id, "network");
  const exec = (name: string, args: unknown = {}) => ({ agent: { id: session.id, session }, name, arguments: args, signal: new AbortController().signal } as ToolExecution);
  assert.deepEqual(await f.guard.preExecute(exec("bash"), async () => ({ kind: "deny", reason: "existing denial" })), { kind: "deny", reason: "existing denial" });
  assert.equal((await f.guard.preExecute(exec("read"), async () => ({ kind: "allow" }))).kind, "allow");
  assert.equal((await f.guard.preExecute(exec("str_replace_editor", { command: "view" }), async () => ({ kind: "allow" }))).kind, "allow");
  assert.equal((await f.guard.preExecute(exec("str_replace_editor", { command: "create" }), async () => ({ kind: "allow" }))).kind, "ask");
});

test("taint persistence failure prevents a later tool from executing", async t => {
  const f = await fixture(t), session = f.make("failed-storage"); f.guard.dispose();
  const broken = new TaintGuard(f.ctx, { ...f.deps, tainted: { ...f.tainted, put: async () => { throw Error("disk failure"); } } });
  t.after(() => broken.dispose()); await broken.bindRoot(session.id);
  await assert.rejects(broken.mark(session.id, "network"), /disk failure/);
  assert.equal(broken.isTainted(session.id), true);
  await assert.rejects(broken.preExecute({ agent: { id: session.id, session }, name: "bash", signal: new AbortController().signal } as ToolExecution,
    async () => ({ kind: "allow" })), /disk failure/);
});

test("native tools pipeline rejects tainted full-access calls under native never approval policy", async t => {
  const f = await fixture(t);
  const prompts = f.ctx.plugin(NativeSystemPrompt, { includeHarnessIdentity: false });
  const projections = f.ctx.plugin(SessionProjections);
  const approval = f.ctx.plugin(ApprovalService, { policy: "never" });
  const tools = f.ctx.plugin(NativeTools);
  await new Promise<void>(resolve => setImmediate(resolve));
  t.after(async () => { await tools.dispose(); await approval.dispose(); await projections.dispose(); await prompts.dispose(); });
  const session = f.make("native-denial"); await f.guard.bindRoot(session.id); await f.guard.mark(session.id, "network");
  session.append("turn/start", { turn: 1 });
  const identity = { id: session.id }, scope = createScope(f.ctx, identity);
  t.after(() => scope.dispose());
  const agent = Object.assign(identity, { ctx: scope.ctx, session }) as Agent;
  let executed = 0;
  f.ctx.tools.register({ name: "bash", description: "fixture", parameters: { type: "object" },
    output: { schema: { type: "object" }, render: () => [] }, execute: async () => { executed++; return {}; } });
  const pipeline = new ToolExecutionPipeline(f.ctx);
  const prepared = await pipeline.prepare({ name: "bash", callId: "call", agent, arguments: {}, signal: new AbortController().signal });
  assert.notEqual(prepared.kind, "dispatch");
  const result = await pipeline.complete(prepared.exec, prepared);
  assert.equal(result.isError, true); assert.equal(result.error?.info?.code, "APPROVAL_REJECTED");
  assert.equal(executed, 0);
  assert.ok(session.snapshotEvents().some(event => String(event.type) === "approval/decided" &&
    (event.data as { outcome?: string }).outcome === "rejected"));
});
