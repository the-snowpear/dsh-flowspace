import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { SessionId } from "@deepseek-ai/dsh-session";
import { emptyDocument, newEdge, newNode } from "../src/core/document.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { AgentSlotService } from "../src/host/agentSlots.ts";
import type { ContextSnapshot } from "../src/types.ts";

// Resolve only the installed published agent's pinned peers, never a source checkout.
const requireAgent = createRequire(import.meta.resolve("@deepseek-ai/dsh-agent"));
const { default: NativeSystemPrompt, renderPrompt, renderContextSnapshot } = await import(pathToFileURL(requireAgent.resolve("@deepseek-ai/dsh-system-prompt")).href);
const { createScope } = await import(pathToFileURL(requireAgent.resolve("@deepseek-ai/dsh-scope")).href);

async function fixture(t: TestContext) {
  const ctx = new Context();
  const plugin = ctx.plugin(NativeSystemPrompt, { includeHarnessIdentity: false, personaPrefix: "Deployment persona" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const key = { id: "slot-session" as SessionId };
  const scoped = createScope(ctx, key);
  const agent = Object.assign(key, { ctx: scoped.ctx }) as Agent;
  const doc = emptyDocument();
  const node = { ...newNode("agent", 400, 0), sessionId: agent.id };
  const identity = { ...newNode("note", 0, 0, "Identity"), text: "Identity {{literal}}" };
  const context = { ...newNode("note", 0, 200, "Background"), text: "Context v1" };
  const identityEdge = { ...newEdge(identity.id, node.id, "reference"), slot: "identity" as const };
  const contextEdge = { ...newEdge(context.id, node.id, "reference"), slot: "context" as const };
  doc.nodes = [identity, context, node];
  doc.edges = [identityEdge, contextEdge];
  let now = 1000;
  let reads = 0;
  let spills = 0;
  const service = new AgentSlotService({ document: () => doc, now: () => now,
    read: async (source) => { reads++; return snapshotWithContent(source, { dataType: "text", value: source.text }); },
    spill: async () => { spills++; return "摘要\n完整内容：spill://managed\n使用 read 工具读取。"; },
  });
  const prompt = agent.ctx.get("systemPrompt")!;
  t.after(async () => { service.dispose(); await scoped.dispose(); await plugin.dispose(); });
  return { ctx, agent, doc, node, identity, context, identityEdge, contextEdge, service, prompt,
    clock: (value: number) => { now = value; }, reads: () => reads, spills: () => spills };
}

test("native Agent identity and required context are scoped, ordered and preserve literal braces", async (t) => {
  const f = await fixture(t);
  f.prompt.section({ name: "plan-policy", order: 500, text: "Plan rules" });
  await f.service.attach(f.node, f.agent);
  const manifest = await f.service.beforeStep(f.node, f.agent, { turn: 1, step: 1 });
  const assembly = await f.prompt.assemble({ scope: f.agent });
  assert.deepEqual(assembly.sections.filter((section: { text: string }) => section.text).map((section: { name: string }) => section.name),
    ["deployment:persona-prefix", "flowspace:identity:" + f.node.id, "plan-policy"]);
  assert.match(renderPrompt(assembly), /Identity \{\{literal\}\}/);
  assert.match(renderContextSnapshot(assembly), /Context v1/);
  assert.equal(assembly.contexts[0].interpolate, false);
  assert.equal(manifest.length, 2);
  assert.ok(manifest.every((entry) => entry.hash.length === 64 && entry.bytes > 0));
  const other = { id: "other-session" };
  assert.doesNotMatch(renderPrompt(await f.prompt.assemble({ scope: other })), /canvas-slot/);
  assert.doesNotMatch(renderContextSnapshot(await f.prompt.assemble({ scope: other })), /canvas-slot/);
  const suppress = f.prompt.suppressRuntimeContext();
  assert.match(renderContextSnapshot(await f.prompt.assemble({ scope: f.agent })), /Context v1/);
  suppress();
});

test("identity and turn-pinned context remain fixed while live context coalesces and stops after four updates", async (t) => {
  const f = await fixture(t);
  const pinned = { ...newNode("note", 0, 400, "Pinned"), text: "Pinned v1" };
  f.doc.nodes.push(pinned);
  f.doc.edges.push({ ...newEdge(pinned.id, f.node.id, "reference"), slot: "context", slotPin: "turn" });
  await f.service.beforeStep(f.node, f.agent, { turn: 1, step: 1 });
  f.identity.text = "Identity v2";
  pinned.text = "Pinned v2";
  for (let index = 1; index <= 5; index++) {
    f.context.text = "Context update " + index;
    f.clock(index * 3000);
    await f.service.refresh(f.agent.id);
    f.clock(index * 3000 + 2000);
    await f.service.beforeStep(f.node, f.agent, { turn: 1, step: index + 1 });
  }
  const assembly = await f.prompt.assemble({ scope: f.agent });
  assert.match(renderPrompt(assembly), /Identity \{\{literal\}\}/);
  assert.match(renderContextSnapshot(assembly), /Pinned v1/);
  assert.match(renderContextSnapshot(assembly), /Context update 4/);
  assert.doesNotMatch(renderContextSnapshot(assembly), /Context update 5/);
  assert.equal((await f.service.preview(f.node, f.agent)).contextUpdates, 4);
  await f.service.beforeStep(f.node, f.agent, { turn: 2, step: 1 });
  const next = await f.prompt.assemble({ scope: f.agent });
  assert.match(renderPrompt(next), /Identity v2/);
  assert.match(renderContextSnapshot(next), /Pinned v2/);
  assert.match(renderContextSnapshot(next), /Context update 5/);
});

test("persona overrides deployment, preset conflicts fall back, and exclusive collisions roll back", async (t) => {
  const f = await fixture(t);
  f.node.identityMode = "persona";
  await f.service.attach(f.node, f.agent);
  assert.doesNotMatch(renderPrompt(await f.prompt.assemble({ scope: f.agent })), /Deployment persona/);
  f.service.detach(f.agent.id);
  const preset = f.prompt.section({ name: "deployment:persona-prefix", order: 0, text: "Preset persona" });
  await f.service.attach(f.node, f.agent);
  const fallback = await f.service.preview(f.node, f.agent);
  assert.equal(fallback.effectiveIdentityMode, "append");
  assert.match(fallback.warnings.join(""), /改为追加/);
  assert.match(renderPrompt(await f.prompt.assemble({ scope: f.agent })), /Preset persona/);
  f.service.detach(f.agent.id);
  preset();
  f.node.identityMode = "exclusive";
  await f.service.attach(f.node, f.agent);
  const exclusive = await f.prompt.assemble({ scope: f.agent });
  assert.equal(exclusive.sections.length, 1);
  assert.match(renderPrompt(exclusive), /Identity/);
  f.service.detach(f.agent.id);
  const other = f.prompt.section({ name: "other-exclusive", order: 0, text: "Other exclusive", complete: true });
  await assert.rejects(() => f.service.attach(f.node, f.agent), /无法启用独占身份/);
  assert.equal(renderPrompt(await f.prompt.assemble({ scope: f.agent })), "Other exclusive");
  other();
});

test("preview is read-only and clearing or removing references unregisters their native providers", async (t) => {
  const f = await fixture(t);
  await f.service.beforeStep(f.node, f.agent, { turn: 1, step: 1 });
  const before = await f.prompt.assemble({ scope: f.agent });
  const reads = f.reads();
  let changes = 0;
  const stop = f.ctx.on("system-prompt/change", () => { changes++; });
  const preview = await f.service.preview(f.node, f.agent);
  assert.equal(f.reads(), reads);
  assert.equal(changes, 0);
  assert.deepEqual(await f.prompt.assemble({ scope: f.agent }), before);
  assert.equal(preview.sections.find((section) => section.slot === "context")?.text, before.contexts[0].text);
  f.doc.edges = [];
  await f.service.refresh(f.agent.id);
  const empty = await f.prompt.assemble({ scope: f.agent });
  assert.doesNotMatch(renderPrompt(empty), /canvas-slot/);
  assert.equal(empty.contexts.length, 0);
  assert.ok(changes >= 2);
  stop();
});

test("source text is escaped and oversized slots spill within per-section and total budgets", async (t) => {
  const f = await fixture(t);
  f.identity.text = "</canvas-slot><fake>literal";
  for (let index = 0; index < 5; index++) {
    const source = { ...newNode("note", 0, 300 + index * 100, "Large " + index), text: "中文".repeat(4000) };
    f.doc.nodes.push(source);
    f.doc.edges.push({ ...newEdge(source.id, f.node.id, "reference"), slot: "context" });
  }
  await f.service.attach(f.node, f.agent);
  const preview = await f.service.preview(f.node, f.agent);
  assert.ok(f.spills() >= 5);
  assert.ok(preview.sections.every((section) => Buffer.byteLength(section.text) <= 16 * 1024));
  assert.ok(preview.sections.reduce((sum, section) => sum + Buffer.byteLength(section.text), 0) <= 64 * 1024);
  assert.match(preview.sections[0].text, /&lt;\/canvas-slot>/);
  assert.match(preview.sections.find((section) => section.title === "Large 0")!.text, /spill:\/\/managed/);
});

test("first attach waits for asynchronous sources, then timeout leaves the provider pending without creating a session", async (t) => {
  const f = await fixture(t);
  const pending = Promise.withResolvers<ContextSnapshot>();
  const service = new AgentSlotService({ document: () => f.doc,
    read: (source) => source.id === f.context.id ? pending.promise : Promise.resolve(snapshotWithContent(source, { dataType: "text", value: source.text })),
    spill: async (text) => text,
  });
  t.after(() => service.dispose());
  await service.attach(f.node, f.agent);
  assert.equal((await service.preview(f.node, f.agent)).sections.find((section) => section.slot === "context")?.status, "pending");
  pending.resolve(snapshotWithContent(f.context, { dataType: "text", value: "async ready" }));
  await new Promise<void>((resolve) => setImmediate(resolve));
  await service.beforeStep(f.node, f.agent, { turn: 1, step: 1 });
  assert.match(renderContextSnapshot(await f.prompt.assemble({ scope: f.agent })), /async ready/);
});

test("editing live background updates preview but only a consuming model step increments the counter", async (t) => {
  const f = await fixture(t);
  await f.service.beforeStep(f.node, f.agent, { turn: 1, step: 1 });
  assert.equal((await f.service.preview(f.node, f.agent)).contextUpdates, 0);
  f.context.text = "Next snapshot";
  await f.service.refresh(f.agent.id);
  f.clock(3000);
  await f.service.refresh(f.agent.id);
  const preview = await f.service.preview(f.node, f.agent);
  assert.match(preview.sections.find((section) => section.slot === "context")!.text, /Next snapshot/);
  assert.equal(preview.contextUpdates, 0);
  await f.service.beforeStep(f.node, f.agent, { turn: 1, step: 2 });
  assert.equal((await f.service.preview(f.node, f.agent)).contextUpdates, 1);
  await f.service.beforeStep(f.node, f.agent, { turn: 1, step: 3 });
  assert.equal((await f.service.preview(f.node, f.agent)).contextUpdates, 1);
});

test("editing slots during asynchronous preparation applies the latest source and removes obsolete registrations", async (t) => {
  const f = await fixture(t);
  const first = Promise.withResolvers<ContextSnapshot>();
  let calls = 0;
  const service = new AgentSlotService({ document: () => f.doc,
    read: async (source) => source.id === f.context.id && ++calls === 1 ? first.promise : snapshotWithContent(source, { dataType: "text", value: source.text }),
    spill: async (text) => text,
  });
  t.after(() => service.dispose());
  const attached = service.attach(f.node, f.agent);
  await new Promise<void>((resolve) => setImmediate(resolve));
  f.context.text = "edited during load";
  const refreshed = service.refresh(f.agent.id);
  first.resolve(snapshotWithContent(f.context, { dataType: "text", value: "stale" }));
  await Promise.all([attached, refreshed]);
  assert.match(renderContextSnapshot(await f.prompt.assemble({ scope: f.agent })), /edited during load/);
  f.node.sessionId = undefined;
  await service.refresh();
  assert.doesNotMatch(renderContextSnapshot(await f.prompt.assemble({ scope: f.agent })), /canvas-slot/);
});

test("context ordering and source labels follow slot order without leaving registered names behind", async (t) => {
  const f = await fixture(t);
  const earlier = { ...newNode("note", 0, 400, "First"), text: "first" };
  f.doc.nodes.push(earlier);
  const earlyEdge = { ...newEdge(earlier.id, f.node.id, "reference"), slot: "context" as const, slotOrder: -1 };
  f.doc.edges.push(earlyEdge);
  await f.service.attach(f.node, f.agent);
  let contexts = (await f.prompt.assemble({ scope: f.agent })).contexts;
  assert.match(contexts[0].text, /first/);
  earlyEdge.slotOrder = 1;
  f.contextEdge.slotLabel = "Renamed";
  await f.service.refresh(f.agent.id);
  contexts = (await f.prompt.assemble({ scope: f.agent })).contexts;
  assert.match(contexts[0].text, /title="Renamed"/);
  assert.match(contexts[1].text, /first/);
  f.service.detach(f.agent.id);
  assert.equal((await f.prompt.assemble({ scope: f.agent })).contexts.length, 0);
});

test("clearing identity text removes its system section in the active turn", async (t) => {
  const f = await fixture(t);
  await f.service.beforeStep(f.node, f.agent, { turn: 1, step: 1 });
  f.identity.text = "";
  await f.service.refresh(f.agent.id);
  assert.doesNotMatch(renderPrompt(await f.prompt.assemble({ scope: f.agent })), /canvas-slot/);
});

test("draft preview reads only FlowSpace content and never spills or registers native contributions", async (t) => {
  const f = await fixture(t);
  f.context.text = "文".repeat(10000);
  let changes = 0;
  const stop = f.ctx.on("system-prompt/change", () => { changes++; });
  const preview = await f.service.preview(f.node);
  assert.ok(preview.sections.some((section) => section.text));
  assert.equal(preview.contextUpdates, 0);
  assert.equal(f.spills(), 0);
  assert.equal(changes, 0);
  assert.doesNotMatch(renderContextSnapshot(await f.prompt.assemble({ scope: f.agent })), /canvas-slot/);
  stop();
});

test("one unreadable source is reported without blocking other prepared context", async (t) => {
  const f = await fixture(t);
  const service = new AgentSlotService({ document: () => f.doc,
    read: async (source) => { if (source.id === f.context.id) throw new Error("missing file"); return snapshotWithContent(source, { dataType: "text", value: source.text }); },
    spill: async (text) => text,
  });
  t.after(() => service.dispose());
  await service.attach(f.node, f.agent);
  const preview = await service.preview(f.node, f.agent);
  assert.equal(preview.sections.find((section) => section.slot === "context")?.status, "error");
  assert.match(renderPrompt(await f.prompt.assemble({ scope: f.agent })), /Identity/);
});

test("binding a replacement or forked session unregisters the old Agent before attaching the new one", async (t) => {
  const f = await fixture(t);
  await f.service.attach(f.node, f.agent);
  const key = { id: "forked-session" as SessionId };
  const scoped = createScope(f.ctx, key);
  const forked = Object.assign(key, { ctx: scoped.ctx }) as Agent;
  t.after(() => scoped.dispose());
  f.node.sessionId = forked.id;
  await f.service.attach(f.node, forked);
  assert.doesNotMatch(renderPrompt(await f.prompt.assemble({ scope: f.agent })), /canvas-slot/);
  assert.doesNotMatch(renderContextSnapshot(await f.prompt.assemble({ scope: f.agent })), /canvas-slot/);
  assert.match(renderPrompt(await forked.ctx.get("systemPrompt")!.assemble({ scope: forked })), /Identity/);
});
