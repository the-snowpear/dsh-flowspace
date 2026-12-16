import { FlowspaceService } from "../src/index.ts";
import { containerPermission, referenceSlotChange } from "../src/core/containers.ts";
import { applyDocumentPatch, classifyDocumentDiff, parseDocumentPatchOps } from "../src/core/documentPatch.ts";
import { collectInjectReferences, collectPromptReferences, formatPromptSlotTexts } from "../src/core/injectReferences.ts";
import test, { type TestContext } from "node:test";
import { newNode, newEdge, newFlowNode, emptyDocument, newControlAgentNode } from "../src/core/document.ts";
import assert from "node:assert/strict";
import { defaultSlotForSource, effectiveReferenceSlot, canPlugSlot, expandAgentReferences, validateLoadouts, markAgentReferenceSent, reconcileLoadoutReceipts, type ExpandedAgentReference } from "../src/core/agentSlots.ts";
import { agentRounds, agentTaskLaunch, formatTokenCount, slotItemWords, taskAttachments, type SlotWord } from "../src/client/canvas/agentCardModel.ts";
import { type AgentReferenceSlot, type PackManifest } from "../src/sdk/index.ts";
import { Context } from "@deepseek-ai/cordis";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { type SessionId } from "@deepseek-ai/dsh-session";
import { type Agent } from "@deepseek-ai/dsh-agent";
import { AgentSlotService, type AgentSlotDependencies } from "../src/host/agentSlots.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { type ContextSnapshot, type FlowNode, type RunStep, type FlowEdge, type ContainerChange, type VariableRecord, type FlowspaceRun, type FlowspaceDocument, type ReferenceEdge } from "../src/types.ts";
import { createHostState } from "../src/host/state.ts";
import { ReferenceService } from "../src/host/referenceService.ts";
import { isExecutable, portsOf } from "../src/core/nodes/registry.ts";
import { checkDocument, documentSchema } from "../src/host/storage.ts";
import { canConnect } from "../src/core/connect.ts";
import { readFile } from "node:fs/promises";
import { nativePromptSections } from "../src/host/promptPreview.ts";
import { type RuntimeAdapter, type SchedulerStore, Scheduler } from "../src/core/scheduler.ts";
import { ContainerStore } from "../src/host/containers.ts";
import { VariableStore } from "../src/host/variables.ts";
import { type ToolDefinition, type ToolRunContext } from "@deepseek-ai/dsh-tools";
import { registerPackManifest } from "../src/core/nodes/catalog.ts";
import { PackToolService } from "../src/host/packTools.ts";
import { OperatorService } from "../src/host/operatorService.ts";
import { DshRuntime } from "../src/host/runtime.ts";
import { type ContentSpillTable } from "../src/host/content.ts";
import { shortHash } from "../src/host/dshServices.ts";
import { type UserMessage } from "@deepseek-ai/dsh-llm";
import { SessionIngestor } from "../src/host/sessionIngestor.ts";

test("new reference wires choose natural slots while old wires retain injection", () => {
  const agent = newNode("agent", 0, 0);
  for (const kind of ["note", "board", "git"] as const) {
    const source = newNode(kind, 0, 0);
    assert.equal(defaultSlotForSource(source), "context");
    assert.equal(effectiveReferenceSlot(source, newEdge(source.id, agent.id, "reference")), "inject");
  }
  for (const kind of ["file", "changes", "terminal", "display", "agent"] as const)
    assert.equal(defaultSlotForSource(newNode(kind, 0, 0)), "inject");
  for (const type of ["variable", "constant"])
    assert.equal(defaultSlotForSource(newFlowNode(`flowspace/${type}`, 0, 0)), "context");
  for (const type of ["exec-terminal", "exec-git"]) {
    const source = newFlowNode(`flowspace/${type}`, 0, 0);
    assert.equal(defaultSlotForSource(source), "tool");
    assert.equal(effectiveReferenceSlot(source, newEdge(source.id, agent.id, "reference")), "tool");
    assert.equal(effectiveReferenceSlot(source, { ...newEdge(source.id, agent.id, "reference"), slot: "inject" }), "inject");
  }
});

test("a mixed provider keeps both background outlets in prompt preview alongside its tool and check", async t => {
  const manifest: PackManifest = JSON.parse(await readFile(new URL("./fixtures/packs/weather-slots/pack.json", import.meta.url), "utf8"));
  t.after(registerPackManifest(manifest));
  const f = await fixture(t), weather = newFlowNode("weather-slots/current", 0, 0);
  f.doc.nodes.push(weather);
  f.doc.edges = ([['temp', 'context'], ['advice', 'context'], ['tool', 'tool'], ['check', 'check']] as const).map(([sourcePort, slot]) => ({
    ...newEdge(weather.id, f.node.id, "reference"), sourcePort, slot,
  }));
  for (const edge of f.doc.edges) assert.ok(canConnect({ ...edge, source: weather, target: f.node }).ok);
  assert.ok(canConnect({ source: weather, target: f.node, kind: "reference", sourcePort: "temp", slot: "prompt" }).ok);
  for (const [sourcePort, slot] of [["check", "context"], ["tool", "check"], ["tool", "prompt"], ["check", "prompt"]] as const)
    assert.equal(canConnect({ source: weather, target: f.node, kind: "reference", sourcePort, slot }).ok, false);
  const slots = new AgentSlotService({ document: () => f.doc, read: async (source, edge) => snapshotWithContent(source, {
    dataType: "text", value: edge.sourcePort === "temp" ? "21 °C" : "Light jacket",
  }), spill: async text => text, check: async () => ({ ok: true }) });
  t.after(() => slots.dispose());
  const draft = await slots.preview(f.node);
  assert.deepEqual(draft.sections.filter(s => s.slot === "context").map(s => s.edgeId), f.doc.edges.slice(0, 2).map(e => e.id));
  assert.match(draft.sections[0].text, /21 °C/); assert.match(draft.sections[1].text, /Light jacket/);
  await slots.attach(f.node, f.agent);
  const bound = await slots.preview(f.node, f.agent); assert.deepEqual(bound.sections.map(s => s.text), draft.sections.map(s => s.text));
  const checked = await slots.checkTurn(f.node, f.agent, { turn: 1, output: snapshotWithContent(f.node, { dataType: "text", value: "Forecast" }), signal: new AbortController().signal });
  assert.deepEqual(checked.checks.map(c => [c.edgeId, c.ok]), [[f.doc.edges[3].id, true]]);
  const tools = new PackToolService({ document: () => f.doc, invoke: async () => ({ content: "forecast" }) }); t.after(() => tools.dispose());
  const registry = { get: () => undefined, register: () => () => {} };
  tools.attach(f.node, { id: f.agent.id, ctx: { get: () => registry } } as unknown as Agent);
  assert.deepEqual(tools.tools(f.agent.id).map(tool => tool.edgeId), [f.doc.edges[2].id]);
});

test("slot source restrictions distinguish skills, checks, tools and text", () => {
  const note = newNode("note", 0, 0);
  for (const slot of ["identity", "context", "prompt", "inject", "skill"] as AgentReferenceSlot[])
    assert.equal(canPlugSlot(note, slot).ok, true);
  for (const slot of ["tool", "check", "task"] as AgentReferenceSlot[])
    assert.equal(canPlugSlot(note, slot).ok, false);
  const file = newNode("file", 0, 0);
  assert.deepEqual(canPlugSlot({ ...note, taint: "untrusted" }, "prompt"), { ok: false, reason: "flow_slot_untrusted" });
  assert.deepEqual(canPlugSlot(note, "prompt", { taint: "untrusted" }), { ok: false, reason: "flow_slot_untrusted" });
  assert.equal(canPlugSlot({ ...file, selectedItems: ["skill.md", "RULES.MD"] }, "skill").ok, true);
  assert.equal(canPlugSlot({ ...file, selectedItems: ["skill.md", "data.csv"] }, "skill").ok, false);
  assert.equal(canPlugSlot(file, "skill").ok, false);
  for (const type of ["condition", "code"])
    assert.equal(canPlugSlot(newFlowNode(`flowspace/${type}`, 0, 0), "check").ok, true);
  for (const type of ["exec-terminal", "exec-git"])
    assert.equal(canPlugSlot(newFlowNode(`flowspace/${type}`, 0, 0), "tool").ok, true);
  for (const kind of ["role", "group", "detail"] as const)
    for (const slot of ["identity", "context", "prompt", "inject", "skill", "tool", "check"] as AgentReferenceSlot[])
      assert.equal(canPlugSlot(newNode(kind, 0, 0), slot).ok, false);
});

const requireAgent = createRequire(import.meta.resolve("@deepseek-ai/dsh-agent"));

const { default: NativeSystemPrompt, renderPrompt, renderContextSnapshot } = await import(pathToFileURL(requireAgent.resolve("@deepseek-ai/dsh-system-prompt")).href);

const { default: NativeSkillRegistry } = await import(pathToFileURL(requireAgent.resolve("@deepseek-ai/dsh-skill")).href);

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
  const service = new AgentSlotService({ attachTimeoutMs: 30, document: () => f.doc,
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

test("native skills are scoped, loadable on demand, re-registered on change and removed on disconnect", async (t) => {
  const f = await fixture(t);
  const plugin = f.ctx.plugin(NativeSkillRegistry);
  await new Promise<void>(resolve=>setImmediate(resolve));
  t.after(()=>plugin.dispose());
  f.doc.edges=[{...f.contextEdge,slot:"skill"}];
  f.context.text='---\nname: review-code\ndescription: Review source changes\n---\nRead every changed function.';
  await f.service.attach(f.node,f.agent);
  const registry=f.agent.ctx.get("skills")!;
  const listed=await registry.list({scope:f.agent});
  assert.equal(listed.length,1);
  assert.match(listed[0].name,/^canvas-review-code-/);
  assert.equal(listed[0].description,"Review source changes");
  assert.equal((await registry.get(listed[0].name,{scope:f.agent}))?.content,"Read every changed function.");
  assert.deepEqual(await registry.list({scope:{id:"another"}}),[]);
  f.context.text='---\nname: review-code\ndescription: Updated route\n---\nCheck the tests too.';
  await f.service.refresh();
  assert.equal((await registry.get(listed[0].name,{scope:f.agent}))?.content,"Check the tests too.");
  f.doc.edges=[];await f.service.refresh();
  assert.deepEqual(await registry.list({scope:f.agent}),[]);
});

test("checks steer failures and errors into the same turn and stop at the configured round cap",async t=>{
  const f=await fixture(t);const checker={...newNode("flow",0,0,"Check"),flowType:"flowspace/condition"};
  f.doc.nodes.push(checker);f.doc.edges=[{...newEdge(checker.id,f.node.id,"reference"),sourcePort:"check",slot:"check"}];
  const messages:unknown[]=[];const agent=f.agent as Agent & {steer(message:unknown):void};agent.steer=message=>{messages.push(message)};
  let calls=0;let fail=true;
  const service=new AgentSlotService({document:()=>f.doc,read:async source=>snapshotWithContent(source,{dataType:"text",value:source.text}),spill:async text=>text,
    check:async()=>{calls++;if(fail)return {ok:false,feedback:"Fix the result"};throw new Error("check unavailable")}});
  t.after(()=>service.dispose());const output=snapshotWithContent(f.node,{dataType:"text",value:"draft"});const signal=new AbortController().signal;
  const first=await service.checkTurn(f.node,agent,{turn:1,output,signal});assert.equal(first.checks[0].ok,false);assert.equal(messages.length,1);
  const last=await service.checkTurn(f.node,agent,{turn:1,output,signal});assert.equal(last.limitReached,true);assert.equal(messages.length,1);
  const capped=await service.checkTurn(f.node,agent,{turn:1,output,signal});assert.equal(capped.limitReached,true);assert.equal(calls,2);assert.equal(messages.length,1);
  fail=false;const error=await service.checkTurn(f.node,agent,{turn:2,output,signal});assert.match(error.checks[0].error??"",/unavailable/);assert.equal(messages.length,2);
  const controller=new AbortController();controller.abort();await service.checkTurn(f.node,agent,{turn:3,output,signal:controller.signal});assert.equal(calls,3);
});

function referenceFixture() {
  const state = createHostState(), agent = { ...newNode("agent", 400, 0), sessionId: "session", instruction: "Task", draft: "Task" };
  const sources = ["legacy", "context", "identity", "inject"].map(text => ({ ...newNode("note", 0, 0), text }));
  state.doc.nodes = [...sources, agent];
  state.doc.edges = sources.map((source, index) => ({ ...newEdge(source.id, agent.id, "reference"),
    ...(index > 0 ? { slot: sources[index].text as "context" | "identity" | "inject" } : {}) }));
  return { state, agent, sources };
}

test("a queued native message does not inject references that were moved or deleted before consumption", async t => {
  for (const change of ["slot", "delete"] as const) {
    const { state, agent } = referenceFixture();
    state.doc.edges = state.doc.edges.slice(0, 1);
    const original = state.doc.edges[0];
    const service = new ReferenceService({ state,
      runtime: { reference: async (node: FlowNode) => snapshotWithContent(node, { dataType: "text", value: node.text }),
        contextText: async () => { throw Error("A moved/deleted reference must not be injected"); } },
      ctx: { logger: { warn() {} } }, variables: {}, operations: {}, teams: { isLead: () => false },
      scheduler: { sessionStep: () => undefined, native: async () => {} }, resolveWorkspaceRoot: () => ".", persist: async () => {}, publish() {},
    } as never);
    t.after(() => service.dispose());
    const message = { id: "native-message", source: { kind: "user" }, content: [{ type: "text" as const, text: "Prompt" }] };
    const pending: Promise<unknown>[] = [];
    service.onInboxInserted(agent.sessionId, message, promise => pending.push(promise));
    await Promise.all(pending);
    if (change === "slot") original.slot = "context";
    else state.doc.edges = [];
    const decision = await service.onPreStep({ id: agent.sessionId, ctx: { tools: { restrict: () => () => {} } } }, { kind: "enter", messages: [message] });
    assert.deepEqual(decision.messages[0].content, message.content);
    assert.equal(original.sentVersion, undefined);
  }
});

test("loadouts collect ordered slots before direct wires and deduplicate source/slot pairs", () => {
  const doc = emptyDocument(), kit = newFlowNode("flowspace/loadout", 0, 0), inner = newFlowNode("flowspace/loadout", 0, 200), agent = newNode("agent", 500, 0);
  const note = newNode("note", 0, 300), other = newNode("note", 0, 400);
  doc.nodes = [kit, inner, note, other, agent];
  doc.edges = [
    { ...newEdge(note.id, agent.id, "reference"), slot: "identity", slotLabel: "direct duplicate" },
    newEdge(kit.id, agent.id, "reference"), newEdge(inner.id, kit.id, "reference"),
    { ...newEdge(note.id, inner.id, "reference"), slot: "identity", slotLabel: "kit identity", slotOrder: 2 },
    { ...newEdge(other.id, kit.id, "reference"), slot: "context", slotOrder: -1 },
    { ...newEdge(note.id, agent.id, "reference"), slot: "inject" },
  ];
  assert.equal(isExecutable(kit), false); assert.ok(portsOf(kit).every(port => port.role === "reference"));
  const references = expandAgentReferences(doc, agent.id);
  assert.deepEqual(references.map(ref => [ref.source.id, ref.slot]), [[other.id, "context"], [note.id, "identity"], [note.id, "inject"]]);
  assert.equal(references[1].edge.slotLabel, "direct duplicate"); assert.equal(references[1].edge.target, agent.id);
  assert.equal(references[1].originEdgeId, doc.edges[0].id); assert.equal(references[1].via.length, 0);
  assert.deepEqual(checkDocument(doc, { mode: "edit" }), []);
  const operation = newFlowNode("flowspace/exec-terminal", 0, 0);
  assert.equal(canConnect({ source: operation, target: kit, kind: "reference", slot: "tool" }).ok, true);
});

test("loadout cycles and more than three layers reject before execution", () => {
  const doc = emptyDocument(), agent = newNode("agent", 500, 0), kits = Array.from({ length: 4 }, () => newFlowNode("flowspace/loadout", 0, 0));
  doc.nodes = [agent, ...kits]; doc.edges = [newEdge(kits[0].id, agent.id, "reference"),
    ...kits.slice(1).map((kit, index) => newEdge(kit.id, kits[index].id, "reference"))];
  assert.throws(() => expandAgentReferences(doc, agent.id), /三层/);
  doc.edges.pop(); assert.doesNotThrow(() => validateLoadouts(doc));
  doc.edges.push(newEdge(kits[0].id, kits[2].id, "reference"));
  assert.throws(() => checkDocument(doc), /循环/);
});

test("equipment taint survives expansion and cannot enter identity or skills", () => {
  const doc = emptyDocument(), kit = newFlowNode("flowspace/loadout", 0, 0), agent = newNode("agent", 400, 0), note = newNode("note", 0, 100);
  kit.taint = "untrusted"; doc.nodes = [kit, agent, note];
  doc.edges = [newEdge(kit.id, agent.id, "reference"), { ...newEdge(note.id, kit.id, "reference"), slot: "identity" }];
  const ref = expandAgentReferences(doc, agent.id)[0];
  assert.equal(ref.source.taint, "untrusted"); assert.equal(note.taint, undefined);
  assert.equal(canPlugSlot(ref.source, "identity", { taint: ref.source.taint }).ok, false);
  assert.equal(canPlugSlot(ref.source, "skill", { taint: ref.source.taint }).ok, false);
});

const promptPreviewRequireAgent=createRequire(import.meta.resolve("@deepseek-ai/dsh-agent"));

const { default:SystemPrompt,renderPrompt: promptPreviewRenderPrompt,renderContextSections }=await import(pathToFileURL(promptPreviewRequireAgent.resolve("@deepseek-ai/dsh-system-prompt")).href);

const { createScope: promptPreviewCreateScope }=await import(pathToFileURL(promptPreviewRequireAgent.resolve("@deepseek-ai/dsh-scope")).href);

test("preview uses native interpolation and exactly the next assembled sections without source reads",async t=>{
  const ctx=new Context();const plugin=ctx.plugin(SystemPrompt,{includeHarnessIdentity:false,personaPrefix:"Native {{who}}"});
  await new Promise(resolve=>setImmediate(resolve));const key={id:"preview-session"};const scope=promptPreviewCreateScope(ctx,key);const agent=Object.assign(key,{ctx:scope.ctx,model:{current:()=>undefined}}) as Agent;
  const prompt=agent.ctx.get("systemPrompt")!;prompt.variable("who",()=>"Persona");
  const doc=emptyDocument(),node={...newNode("agent",0,0),sessionId:agent.id},identity={...newNode("note",0,0),text:"Keep {{literal}}"},background={...newNode("note",0,0),text:"Context"};
  doc.nodes=[node,identity,background];doc.edges=[{...newEdge(identity.id,node.id,"reference"),slot:"identity"},{...newEdge(background.id,node.id,"reference"),slot:"context"}];
  let reads=0;const slots=new AgentSlotService({document:()=>doc,read:async source=>{reads++;return snapshotWithContent(source,{dataType:"text",value:source.text});},spill:async text=>text});
  t.after(async()=>{slots.dispose();await scope.dispose();await plugin.dispose();});
  await slots.beforeStep(node,agent,{turn:1,step:1});const before=reads;const info=await slots.preview(node,agent);
  const preview=await nativePromptSections(agent,info);const assembly=await prompt.assemble({scope:agent});
  assert.equal(preview.filter(section=>section.slot!=="context").map(section=>section.text).join("\n\n"),promptPreviewRenderPrompt(assembly));
  assert.equal(preview.find(section=>section.slot==="context")?.text,renderContextSections(assembly)[0].text);
  assert.equal(reads,before);assert.match(preview[0].text,/Native Persona/);assert.match(preview.map(section=>section.text).join(""),/\{\{literal\}\}/);
});

function checks(t: TestContext, check: NonNullable<ConstructorParameters<typeof AgentSlotService>[0]["check"]>) {
  const doc = emptyDocument();
  const node = { ...newNode("agent", 400, 0), sessionId: "checking-session" };
  const checker = newFlowNode("flowspace/condition", 0, 0);
  doc.nodes = [node, checker];
  doc.edges = [{ ...newEdge(checker.id, node.id, "reference"), sourcePort: "check", slot: "check" }];
  const messages: unknown[] = [];
  const agent = { id: node.sessionId, steer: (message: unknown) => messages.push(message) } as unknown as Agent;
  const service = new AgentSlotService({ document: () => doc, check,
    read: async source => snapshotWithContent(source, { dataType: "text", value: source.text }),
    spill: async text => text });
  t.after(() => service.dispose());
  return { node, agent, service, messages, output: snapshotWithContent(node, { dataType: "text", value: "draft" }) };
}

test("a check exception is recorded and steers correction instead of silently accepting", async t => {
  const f = checks(t, async () => { throw new Error("checker unavailable"); });
  const result = await f.service.checkTurn(f.node, f.agent, { turn: 1, output: f.output, signal: new AbortController().signal });
  assert.equal(result.checks[0].ok, false);
  assert.equal(result.checks[0].error, "checker unavailable");
  assert.equal(f.messages.length, 1);
  assert.match(JSON.stringify(f.messages[0]), /checker unavailable/);
});

test("a timed-out check aborts its work, records failure and steers the current turn", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let checkSignal: AbortSignal | undefined;
  const f = checks(t, (_source, _output, _round, signal) => {
    checkSignal = signal;
    return new Promise(() => {});
  });
  const pending = f.service.checkTurn(f.node, f.agent, { turn: 1, output: f.output, signal: new AbortController().signal });
  t.mock.timers.tick(30_000);
  const result = await pending;
  assert.equal(checkSignal?.aborted, true);
  assert.match(result.checks[0].error ?? "", /超时/);
  assert.equal(f.messages.length, 1);
  assert.match(JSON.stringify(f.messages[0]), /超时/);
});

function wireFixture(count = 3) {
  const doc = emptyDocument();
  doc.nodes = Array.from({ length: count }, (_, i) => ({
    ...newNode("agent", i * 400, 0, `Agent ${i}`), instruction: `task ${i}`, draft: `task ${i}`,
  }));
  const sent: RunStep[] = [], retries: RunStep[] = [];
  const runtime: RuntimeAdapter = {
    ensure: async node => node.sessionId ?? `session-${node.id}`,
    send: async step => { sent.push(structuredClone(step)); },
    retryCheck: async step => { retries.push(structuredClone(step)); },
    cancel: async () => {},
    capture: async (node, mode, seq, output = "") => ({ id: `${node.id}:${seq}`, kind: mode,
      sourceNodeId: node.id, sourceSessionId: node.sessionId, title: node.title, text: output, seq, capturedAt: 1 }),
    reference: async node => ({ id: node.id, kind: "text", sourceNodeId: node.id,
      title: node.title, text: node.text, capturedAt: 1 }),
  };
  const store: SchedulerStore = {
    document: () => doc, changed: async () => {}, submitted: async () => {},
    bound: async (id, sessionId) => { doc.nodes.find(node => node.id === id)!.sessionId = sessionId; },
  };
  const scheduler = new Scheduler(runtime, store);
  const edge = (from: number, to: number, patch: Partial<FlowEdge> = {}) => {
    const value = { ...newEdge(doc.nodes[from].id, doc.nodes[to].id, "continuation"), ...patch };
    doc.edges.push(value); return value;
  };
  const finish = async (index: number) => {
    const step = sent[index];
    await scheduler.claim(step.requestId, index + 1);
    await scheduler.finish(step.sessionId!, index + 1, "completed", index * 10 + 10, `result ${index}`);
  };
  const hitLimit = async () => {
    const step = sent[0];
    await scheduler.claim(step.requestId, 1);
    await scheduler.recordAgentChecks(step.sessionId!, [
      { nodeId: "check", edgeId: "check-ref", at: 1, round: 1, ok: false, feedback: "first failure" },
      { nodeId: "check", edgeId: "check-ref", at: 2, round: 2, ok: false, feedback: "fix the final result" },
    ], true);
    await scheduler.finish(step.sessionId!, 1, "completed", 10, "unchecked result");
    return scheduler.runs[0];
  };
  return { doc, sent, retries, runtime, store, scheduler, edge, finish, hitLimit };
}

test("later Agents use hot-added and edited references, while run topology and earlier snapshots stay frozen", async t => {
  const f = wireFixture(); t.after(() => f.scheduler.dispose());
  const ab = f.edge(0, 1); f.edge(1, 2);
  const old = { ...newNode("note", 0, 400, "old material"), text: "before start" };
  f.doc.nodes.push(old);
  const oldRef = { ...newEdge(old.id, f.doc.nodes[1].id, "reference"), slot: "inject" as const };
  f.doc.edges.push(oldRef);
  await f.scheduler.start({ kind: "single", nodeIds: [f.doc.nodes[0].id] });
  const run = f.scheduler.runs[0], frozen = structuredClone(run.graph);
  const hot = { ...newNode("note", 0, 600, "hot material"), text: "new first version" };
  const extra = { ...newNode("agent", 1200, 0, "new successor"), instruction: "must not run" };
  f.doc.nodes.push(hot, extra);
  f.doc.edges = f.doc.edges.filter(edge => edge.id !== oldRef.id && edge.id !== ab.id);
  f.doc.edges.push({ ...newEdge(hot.id, f.doc.nodes[1].id, "reference"), slot: "inject" });
  f.doc.edges.push(newEdge(f.doc.nodes[0].id, extra.id, "continuation"));
  await f.finish(0);
  assert.equal(f.sent[1].nodeId, f.doc.nodes[1].id, "the frozen continuation still executes");
  assert.deepEqual(f.sent[1].sources.map(source => source.text), ["result 0", "new first version"]);
  const admitted = structuredClone(run.steps[1].sources);
  hot.text = "second version";
  f.doc.edges = f.doc.edges.filter(edge => edge.source !== hot.id);
  f.doc.edges.push({ ...newEdge(hot.id, f.doc.nodes[2].id, "reference"), slot: "inject" });
  await f.finish(1);
  assert.deepEqual(f.sent[2].sources.map(source => source.text), ["result 1", "second version"]);
  assert.deepEqual(run.steps[1].sources, admitted, "editing live material never changes an admitted snapshot");
  assert.deepEqual(run.graph.edges, frozen.edges, "reference metadata and hot topology do not rewrite the historical graph");
  assert.equal(run.graph.nodes.find(node => node.id === old.id)?.text, "before start");
  assert.equal(f.sent.some(step => step.nodeId === extra.id), false);
});

test("failed checks park in human-only awaiting without continuation tokens, then proceed once", async t => {
  const f = wireFixture(2); t.after(() => f.scheduler.dispose()); f.edge(0, 1);
  await f.scheduler.start({ kind: "single", nodeIds: [f.doc.nodes[0].id] });
  const run = await f.hitLimit(), step = run.steps[0];
  assert.equal(run.state, "waiting"); assert.equal(step.state, "awaiting");
  assert.equal(step.human?.humanOnly, true);
  assert.deepEqual(step.human?.options, ["proceed", "retry-check"]);
  assert.match(step.human!.question, /fix the final result/);
  assert.doesNotMatch(step.human!.question, /first failure/);
  assert.equal(step.endedAt, undefined); assert.equal(run.tokens.length, 0); assert.equal(f.sent.length, 1);
  await assert.rejects(f.scheduler.answerHuman(run.id, step.id, "proceed", undefined, "agent"), /真人/);
  assert.equal(step.state, "awaiting");
  await f.scheduler.answerHuman(run.id, step.id, "proceed");
  assert.equal(step.state, "completed"); assert.equal(step.checkLimitReached, false);
  assert.equal(f.sent.length, 2); assert.equal(f.sent[1].sources[0].text, "unchecked result");
  await assert.rejects(f.scheduler.answerHuman(run.id, step.id, "proceed"), /没有等待/);
  await f.finish(1); assert.equal(run.state, "completed");
});

test("retry-check steers the same step and Run, binds the new native turn, and retains cumulative checks", async t => {
  const f = wireFixture(2); t.after(() => f.scheduler.dispose()); f.edge(0, 1);
  await f.scheduler.start({ kind: "single", nodeIds: [f.doc.nodes[0].id] });
  const run = await f.hitLimit(), step = run.steps[0], originalRequest = step.requestId;
  await f.scheduler.answerHuman(run.id, step.id, "retry-check");
  assert.equal(f.scheduler.runs.length, 1); assert.equal(run.steps.length, 1);
  assert.equal(f.sent.length, 1, "retry does not replay the original task");
  assert.equal(f.retries.length, 1); assert.equal(f.retries[0].id, step.id);
  assert.equal(step.checkRetries, 1); assert.notEqual(step.requestId, originalRequest);
  assert.deepEqual(step.requestHistory, [originalRequest]);
  assert.equal(step.state, "running"); assert.equal(run.state, "running");
  await f.scheduler.onTurnStart(step.sessionId!, 2, "native-steer-source");
  assert.equal(f.scheduler.activeSessionStep(step.sessionId!)?.step, step);
  await f.scheduler.recordAgentChecks(step.sessionId!, [{ nodeId: "check", edgeId: "check-ref", at: 3, round: 3, ok: false, feedback: "third failure" }], true);
  await f.scheduler.finish(step.sessionId!, 2, "completed", 20, "corrected result");
  assert.equal(step.state, "awaiting"); assert.equal(step.checks?.length, 3);
  assert.match(step.human!.question, /third failure/); assert.equal(run.tokens.length, 0);
  await f.scheduler.answerHuman(run.id, step.id, "proceed");
  assert.equal(f.sent[1].sources[0].text, "corrected result");
});

test("the human error action uses the Agent error branch and skips normal successors", async t => {
  const f = wireFixture(); t.after(() => f.scheduler.dispose());
  const ordinary = f.edge(0, 1); const error = f.edge(0, 2, { sourcePort: "error" });
  await f.scheduler.start({ kind: "single", nodeIds: [f.doc.nodes[0].id] });
  const run = await f.hitLimit(), step = run.steps[0];
  assert.deepEqual(step.human?.options, ["proceed", "retry-check", "error"]);
  await f.scheduler.answerHuman(run.id, step.id, "error");
  assert.equal(step.state, "error"); assert.equal(step.route, "error");
  assert.equal(run.state, "running"); assert.equal(run.tokens.find(token => token.edgeId === ordinary.id)?.skip, true);
  assert.equal(run.tokens.find(token => token.edgeId === error.id)?.skip, undefined);
  assert.equal(f.sent[1].nodeId, f.doc.nodes[2].id);
  assert.match(f.sent[1].sources[0].meta?.error ?? "", /fix the final result/);
  await f.finish(1); assert.equal(run.state, "completed");
});

test("cold recovery keeps check decisions awaiting and never submits another prompt", async t => {
  const f = wireFixture(2); t.after(() => f.scheduler.dispose()); f.edge(0, 1);
  await f.scheduler.start({ kind: "single", nodeIds: [f.doc.nodes[0].id] });
  const original = await f.hitLimit();
  const next = new Scheduler(f.runtime, f.store, structuredClone(f.scheduler.runs));
  t.after(() => next.dispose()); await next.recover();
  const run = next.runs[0];
  assert.equal(run.state, "waiting"); assert.deepEqual(run.steps[0].human, original.steps[0].human);
  assert.equal(run.steps[0].state, "awaiting"); assert.equal(f.sent.length, 1); assert.equal(f.retries.length, 0);
  await assert.rejects(next.answerHuman(run.id, run.steps[0].id, "retry-check", undefined, "agent"), /真人/);
  await next.answerHuman(run.id, run.steps[0].id, "proceed");
  assert.equal(f.sent.length, 2);
});

function memoryTable<T>() {
  const records = new Map<string, T>();
  return { get: (id: string) => records.get(id), entries: () => records.entries(),
    put: async (id: string, value: T) => { records.set(id, value); }, delete: async (id: string) => { records.delete(id); } };
}

test("only loadout mounts accept readOnlyOverride and container grants can target loadouts", () => {
  const note = newNode("note", 0, 0), kit = newFlowNode("flowspace/loadout", 200, 0);
  const inner = newFlowNode("flowspace/loadout", 200, 200), agent = newNode("agent", 500, 0), display = newNode("display", 500, 200);
  for (const target of [agent, kit]) {
    assert.equal(canConnect({ source: inner, target, kind: "reference", readOnlyOverride: true }).ok, true);
    assert.equal(canConnect({ source: inner, target, kind: "reference", readOnlyOverride: false }).ok, true);
  }
  for (const source of [note, agent]) for (const readOnlyOverride of [true, false])
    assert.deepEqual(canConnect({ source, target: agent, kind: "reference", readOnlyOverride }), { ok: false, reason: "flow_invalid_permission" });
  assert.equal(canConnect({ source: kit, target: display, kind: "reference", readOnlyOverride: true }).ok, false);
  assert.deepEqual(canConnect({ source: note, target: kit, kind: "reference", permission: "edit", ask: true }), { ok: true });
  assert.equal(canConnect({ source: note, target: kit, kind: "reference", permission: "edit", snapshotText: "frozen" }).ok, false);
  const doc = { ...emptyDocument(), nodes: [note, kit, agent], edges: [
    { ...newEdge(note.id, kit.id, "reference"), permission: "edit" as const, ask: true },
    { ...newEdge(kit.id, agent.id, "reference"), readOnlyOverride: true },
  ] };
  const parsed = documentSchema.parse(doc);
  assert.equal(parsed.edges[1].readOnlyOverride, true);
  assert.deepEqual(checkDocument(parsed), []);
  const invalid = structuredClone(doc); invalid.edges[0].readOnlyOverride = true;
  assert.throws(() => checkDocument(documentSchema.parse(invalid)), /授权/);
});

test("direct grants win deduplication while nested readonly mounts lower every inherited virtual edge", () => {
  const doc = emptyDocument(), agent = newNode("agent", 700, 0), kit = newFlowNode("flowspace/loadout", 300, 0);
  const inner = newFlowNode("flowspace/loadout", 100, 0), note = newNode("note", 0, 100), other = newNode("note", 0, 200);
  const check = newFlowNode("flowspace/condition", 0, 300);
  doc.nodes = [agent, kit, inner, note, other, check];
  const direct: FlowEdge = { ...newEdge(note.id, agent.id, "reference"), slot: "context", permission: "edit", ask: true, slotLabel: "Direct" };
  const mount = newEdge(kit.id, agent.id, "reference"), nested = newEdge(inner.id, kit.id, "reference");
  doc.edges = [mount, nested,
    { ...newEdge(note.id, inner.id, "reference"), slot: "context", permission: "read", slotLabel: "Equipment" },
    { ...newEdge(other.id, inner.id, "reference"), slot: "context", permission: "edit", ask: true },
    { ...newEdge(note.id, inner.id, "reference"), slot: "skill" },
    { ...newEdge(check.id, inner.id, "reference"), slot: "check", sourcePort: "check" }, direct];
  let refs = expandAgentReferences(doc, agent.id);
  assert.deepEqual(refs.map(ref => [ref.source.id, ref.slot]), [[other.id, "context"], [note.id, "skill"], [check.id, "check"], [note.id, "context"]]);
  assert.equal(refs.at(-1)!.edge, direct);
  assert.equal(refs[0].edge.permission, "edit"); assert.equal(refs[0].edge.ask, true);
  const virtualIds = refs.filter(ref => ref.via.length).map(ref => ref.edge.id);
  for (const overridden of [mount, nested]) {
    overridden.readOnlyOverride = true;
    refs = expandAgentReferences(doc, agent.id);
    assert.deepEqual(refs.filter(ref => ref.via.length).map(ref => ref.edge.id), virtualIds);
    for (const ref of refs.filter(ref => ref.via.length)) {
      assert.equal(ref.edge.permission, "read"); assert.equal(ref.edge.ask, false); assert.equal(ref.edge.readOnlyOverride, true);
      assert.deepEqual(ref.via, [kit.id, inner.id]);
    }
    assert.equal(refs.at(-1)!.edge.permission, "edit"); assert.equal(refs.at(-1)!.edge.ask, true);
    delete overridden.readOnlyOverride;
  }
  const attachment: FlowEdge = { ...newEdge(other.id, inner.id, "reference"), slot: "inject", always: false };
  doc.edges.push(attachment);
  const virtual = expandAgentReferences(doc, agent.id).find(ref => ref.originEdgeId === attachment.id)!;
  markAgentReferenceSent(doc, agent.id, virtual.edge.id, "v1");
  assert.equal(expandAgentReferences(doc, agent.id).find(ref => ref.originEdgeId === attachment.id)!.edge.sentVersion, "v1");
  assert.equal(attachment.sentVersion, undefined);
});

test("writable container and variable tools resolve loadout virtual grants and revoke them live", async () => {
  const doc = emptyDocument(), agent = { ...newNode("agent", 700, 0), sessionId: "slot-session" };
  const kit = newFlowNode("flowspace/loadout", 300, 0), inner = newFlowNode("flowspace/loadout", 100, 0);
  const note = { ...newNode("note", 0, 100), text: "before" }, board = newNode("board", 0, 200);
  const file = { ...newNode("file", 0, 300), selectedItems: ["notes.txt"] }, variable = newFlowNode("flowspace/variable", 0, 400);
  variable.config = { name: "answer", type: "text", scope: "canvas", initial: "before" };
  const mount = newEdge(kit.id, agent.id, "reference"), nested = newEdge(inner.id, kit.id, "reference");
  doc.nodes = [agent, kit, inner, note, board, file, variable];
  doc.edges = [mount, nested, ...[note, board, file, variable].map(source => ({ ...newEdge(source.id, inner.id, "reference"),
    slot: "context" as const, permission: "edit" as const, ask: false }))];
  const containers = new ContainerStore({} as never, memoryTable<ContainerChange>() as never, () => doc, async () => {}, () => {}, () => ({ base: ".", full: "notes.txt", rel: "notes.txt" }));
  for (const kind of ["note", "board", "file"] as const) {
    const [granted] = containers.mounts(agent.sessionId, kind);
    assert.ok(granted.edge.id.startsWith("loadout:")); assert.equal(granted.permission, "edit");
  }
  const noteMount = containers.mounts(agent.sessionId, "note")[0];
  const read = await containers.read(noteMount);
  await containers.write(noteMount, { edgeId: noteMount.edge.id, expectedVersion: read.version!, text: "after" }, { by: agent.sessionId }, "note-write", new AbortController().signal);
  assert.equal(doc.nodes.find(node => node.id === note.id)?.text, "after");
  const variables = new VariableStore(memoryTable<VariableRecord>() as never, () => doc, () => [], () => {}, () => {});
  const tools = new Map<string, ToolDefinition>(), whens = new Map<string, (exec: { agent: { id: string } }) => boolean>();
  const ctx = { tools: { register: (definition: ToolDefinition, options: { when: (exec: { agent: { id: string } }) => boolean }) => {
    tools.set(definition.name, definition); whens.set(definition.name, options.when);
  } } } as unknown as Context;
  variables.registerTools(ctx, { activeSessionStep: () => undefined, transact: (fn: () => unknown) => fn() } as never);
  const variableEdge = expandAgentReferences(doc, agent.id).find(ref => ref.source.id === variable.id)!.edge;
  const exec = { agent: { id: agent.sessionId }, signal: new AbortController().signal, callId: "var-write" } as ToolRunContext;
  assert.equal(whens.get("var_set")!({ agent: { id: agent.sessionId } }), true);
  assert.deepEqual(await tools.get("var_set")!.execute({ edgeId: variableEdge.id, value: "after", expectedVersion: 0 }, exec), { value: "after", version: 1 });
  assert.equal(variables.read(variable, {}).value, "after");
  nested.readOnlyOverride = true;
  for (const kind of ["note", "board", "file"] as const) assert.equal(containers.mounts(agent.sessionId, kind).length, 0);
  assert.throws(() => containers.mount(agent.sessionId, "note", noteMount.edge.id), /授权/);
  assert.equal(whens.get("var_set")!({ agent: { id: agent.sessionId } }), false);
  await assert.rejects(async () => tools.get("var_set")!.execute({ edgeId: variableEdge.id, value: "forbidden" }, exec), /授权/);
  assert.equal(variables.read(variable, {}).value, "after");
  doc.edges.push({ ...newEdge(variable.id, agent.id, "reference"), slot: "context", permission: "edit", ask: false });
  assert.equal(whens.get("var_set")!({ agent: { id: agent.sessionId } }), true);
});

test("readonly loadout mounts keep pure tool faces and revoke side-effect registrations and retained definitions", async t => {
  const manifest: PackManifest = { protocol: 1, id: "step2-slots", version: "1.0.0", title: "Step 2 tools", runtime: "sandbox", permissions: {},
    contributes: { nodes: [false, true].map(sideEffects => ({ flowType: "step2-slots/" + (sideEffects ? "write" : "read"),
      version: 1, family: "data", title: "Tool", icon: "data", faces: ["tool"], capabilities: { sideEffects },
      configSchema: { type: "object", properties: {} }, toolSchema: { parameters: { type: "object", properties: {} }, description: "Run a tool" },
      ports: [{ kind: "fixed", id: "tool", direction: "out", role: "reference", dataType: "text", purpose: "tool" }] })) } };
  t.after(registerPackManifest(manifest));
  const doc = emptyDocument(), target = { ...newNode("agent", 700, 0), sessionId: "tool-session" };
  const kit = newFlowNode("flowspace/loadout", 300, 0), pure = newFlowNode("step2-slots/read", 0, 0), effect = newFlowNode("step2-slots/write", 0, 200);
  const mount = newEdge(kit.id, target.id, "reference");
  doc.nodes = [target, kit, pure, effect]; doc.edges = [mount, ...[pure, effect].map(source => ({ ...newEdge(source.id, kit.id, "reference"),
    sourcePort: "tool", slot: "tool" as const, ask: false }))];
  const definitions = new Map<string, ToolDefinition>();
  const registry = { get: (name: string) => definitions.get(name), register: (definition: ToolDefinition) => {
    definitions.set(definition.name, definition); return () => { definitions.delete(definition.name); };
  } };
  const agent = { id: target.sessionId, ctx: { get: () => registry } } as unknown as Agent;
  let invocations = 0;
  const service = new PackToolService({ document: () => doc, invoke: async () => { invocations++; return { content: "ok" }; } });
  t.after(() => service.dispose()); service.attach(target, agent);
  assert.equal(service.tools(agent.id).length, 2);
  const effectBinding = service.tools(agent.id).find(binding => binding.nodeId === effect.id)!;
  const retained = definitions.get(effectBinding.name)!;
  const exec = { agent, signal: new AbortController().signal } as ToolRunContext;
  mount.readOnlyOverride = true;
  await assert.rejects(async () => retained.execute({}, exec), /引用/);
  service.refresh();
  assert.deepEqual(service.tools(agent.id).map(binding => binding.nodeId), [pure.id]);
  assert.equal(definitions.has(effectBinding.name), false);
  assert.deepEqual(await definitions.get(service.tools(agent.id)[0].name)!.execute({}, exec), { content: "ok" });
  assert.equal(invocations, 1);
  doc.edges.push({ ...newEdge(effect.id, target.id, "reference"), sourcePort: "tool", slot: "tool", ask: false });
  service.refresh();
  assert.equal(service.tools(agent.id).length, 2);
  assert.equal(service.tools(agent.id).find(binding => binding.nodeId === effect.id)!.edgeId.startsWith("loadout:"), false);
});

function checksFixture(t: TestContext, options: { maximum?: number; count?: number; check?: AgentSlotDependencies["check"] } = {}) {
  const doc = emptyDocument(), node = { ...newNode("agent", 400, 0), sessionId: "checked-session", maxCheckRounds: options.maximum ?? 2 };
  const checks = Array.from({ length: options.count ?? 1 }, () => newFlowNode("flowspace/code", 0, 0));
  doc.nodes = [node, ...checks]; doc.edges = checks.map(check => ({ ...newEdge(check.id, node.id, "reference"), sourcePort: "check", slot: "check" }));
  const messages: unknown[] = [], rounds: number[] = [];
  const agent = { id: node.sessionId, steer: (message: unknown) => { messages.push(message); } } as Agent;
  let marked = 0;
  const service = new AgentSlotService({ document: () => doc,
    read: async source => snapshotWithContent(source, { dataType: "text", value: source.text }), spill: async text => text,
    markUntrusted: async () => { marked++; },
    check: async (...args) => { rounds.push(args[2]); return options.check ? options.check(...args) : { ok: false, feedback: "Needs revision" }; },
  });
  t.after(() => service.dispose());
  const context = { turn: 1, output: snapshotWithContent(node, { dataType: "text", value: "draft" }), signal: new AbortController().signal };
  return { service, doc, node, agent, checks, messages, rounds, context, marked: () => marked };
}

test("the final allowed check round immediately reaches the cap and never steers an extra model response", async t => {
  const f = checksFixture(t, { count: 2 });
  const first = await f.service.checkTurn(f.node, f.agent, f.context);
  assert.deepEqual(first.checks.map(check => check.round), [1, 1]);
  assert.equal(first.limitReached, false); assert.equal(f.messages.length, 1);
  const last = await f.service.checkTurn(f.node, f.agent, { ...f.context, completedRounds: 1 });
  assert.deepEqual(last.checks.map(check => check.round), [2, 2]);
  assert.equal(last.limitReached, true); assert.equal(f.messages.length, 1);
  assert.deepEqual(await f.service.checkTurn(f.node, f.agent, { ...f.context, completedRounds: 2 }), { checks: [], limitReached: true });
  assert.deepEqual(f.rounds, [1, 1, 2, 2]);
});

test("final-round checker errors remain visible and tainted feedback is marked without steering", async t => {
  const f = checksFixture(t, { maximum: 1, check: async () => { throw new Error("Checker unavailable"); } });
  f.context.output.taint = "untrusted";
  const result = await f.service.checkTurn(f.node, f.agent, f.context);
  assert.equal(result.limitReached, true); assert.equal(result.checks[0].ok, false);
  assert.match(result.checks[0].error!, /Checker unavailable/);
  assert.equal(f.marked(), 1); assert.equal(f.messages.length, 0);
});

function operatorFixture() {
  const state = createHostState(), actor = newControlAgentNode("operator", 0, 0);
  actor.sessionId = "operator-session"; actor.trustTier = "autonomous";
  const target = newNode("agent", 400, 0);
  const step: RunStep = { id: "checked-step", nodeId: target.id, requestId: "checked-request", state: "awaiting", iteration: 1,
    task: "Original task", sources: [], createdAt: 1, human: { question: "Check limit reached", options: ["proceed", "retry-check"] } };
  const run: FlowspaceRun = { id: "checked-run", title: "Checks", origin: "canvas", state: "waiting", createdAt: 1,
    scope: null, roots: [target.id], participants: [target.id], graph: { nodes: [target], edges: [] }, steps: [step], tokens: [], notes: [] };
  state.doc = { ...emptyDocument(), nodes: [actor, target] }; state.doc.settings.agentControl = { proposalDelaySec: 0 };
  state.runs.push(run);
  return { state, actor, target, run, step };
}

test("a human-only check flag added during native approval is enforced before agent answer submission", async t => {
  const f = operatorFixture();
  f.target.kind = "flow"; f.target.flowType = "flowspace/human-choice";
  f.target.config = { agentPolicy: { mode: "confirm" } };
  let answers = 0, requests = 0;
  const service = new OperatorService({ state: f.state,
    ctx: { tools: { register: () => () => {} }, logger: { warn() {} }, get: (name: string) => name === "approval" ? {
      request: async () => { requests++; f.step.human!.humanOnly = true; return "allowed-once"; },
    } : undefined } as never,
    scheduler: { transact: async (action: () => Promise<unknown>) => action(), answerHumanInTransaction: async () => { answers++; } } as never,
    triggers: {} as never, publish() {},
  });
  t.after(() => service.dispose());
  const exec = { agent: { id: f.actor.sessionId }, callId: "answer-call", signal: new AbortController().signal } as ToolRunContext;
  await assert.rejects(() => service.answer({ runId: f.run.id, stepId: f.step.id, option: "proceed", rationale: "Approved answer" }, f.actor.sessionId!, exec), /用户亲自回答/);
  assert.equal(requests, 1); assert.equal(answers, 0); assert.equal(f.step.state, "awaiting");
});

function runtimeFixture(doc: FlowspaceDocument, ctx: object = {}, options: {
  gate?: NonNullable<ConstructorParameters<typeof DshRuntime>[7]>;
  readFile?: ConstructorParameters<typeof DshRuntime>[6];
} = {}) {
  const records = new Map<string, NonNullable<ReturnType<ContentSpillTable["get"]>>>();
  const table: ContentSpillTable = { get: id => records.get(id), entries: () => records.entries(),
    put: async (id, value) => { records.set(id, value); } };
  return new DshRuntime(ctx as never, id => doc.nodes.find(node => node.id === id), {} as never,
    new Map(), table, () => doc.settings.listLimit, options.readFile, { document: () => doc, ...options.gate });
}

test("Runtime reads current reference material for Agent and Flow targets while preserving frozen graphs", async () => {
  for (const kind of ["note", "board", "git", "changes", "terminal", "display"] as const) {
    const doc = emptyDocument(), source = { ...newNode(kind, 0, 0), text: "original material", sourceSeq: 3 };
    if (kind === "board") source.columns = [{ id: "todo", name: "Todo", role: "todo", cards: [{ id: "a", text: "original material" }] }];
    const agent = newNode("agent", 800, 0), flow = newFlowNode("flowspace/split", 800, 300);
    doc.nodes = [source, agent, flow];
    doc.edges = [agent, flow].map(target => newEdge(source.id, target.id, "reference"));
    const frozen = structuredClone({ nodes: doc.nodes, edges: doc.edges }), before = structuredClone(frozen);
    const runtime = runtimeFixture(doc);
    doc.nodes[0] = { ...source, title: "Latest title", text: "latest material", taint: "untrusted", sourceSeq: 8,
      ...(kind === "board" ? { columns: [{ id: "done", name: "Done", role: "done" as const,
        cards: [{ id: "a", text: "latest material", done: true }] }] } : {}) };
    for (const target of frozen.nodes.slice(1)) {
      const edge = frozen.edges.find(edge => edge.target === target.id)!;
      const captured = await runtime.reference(frozen.nodes[0], edge, target);
      assert.match(captured.text, /latest material/);
      assert.doesNotMatch(captured.text, /original material/);
      assert.equal(captured.title, "Latest title");
      assert.equal(captured.taint, "untrusted");
      if (kind === "board") assert.equal(captured.content?.items?.[0].value &&
        (captured.content.items[0].value as { text: string }).text, "latest material");
      else assert.equal(captured.seq, kind === "changes" || kind === "terminal" ? undefined : 8);
    }
    assert.deepEqual(frozen, before);
  }
});

test("Runtime keeps explicit snapshots, including empty text, ahead of current boards, agents and rule data", async () => {
  const doc = emptyDocument(), agent = { ...newNode("agent", 0, 0), sessionId: "must-not-read" };
  const board = newNode("board", 0, 300), constant = newFlowNode("flowspace/constant", 0, 600);
  constant.config = { mode: "text", value: "live material" };
  const target = newFlowNode("flowspace/split", 800, 0);
  doc.nodes = [agent, board, constant, target];
  const runtime = runtimeFixture(doc);
  for (const source of [agent, board, constant]) {
    const edge = { ...newEdge(source.id, target.id, "reference"), snapshotText: "",
      ...(source.kind === "board" ? { sourceItemKey: board.columns![0].cards[0].id } : {}) };
    const empty = await runtime.reference(structuredClone(source), edge, target);
    assert.equal(empty.text, "");
    assert.equal(empty.version, shortHash(""));
    const record = { dataType: "record" as const, value: { frozen: [null, "exact"] }, taint: "untrusted" as const };
    const structured = await runtime.reference(source, { ...edge, snapshotContent: record, snapshotText: "frozen preview" }, target);
    assert.deepEqual(structured.content, record);
    assert.equal(structured.text, "frozen preview");
    assert.equal(structured.taint, "untrusted");
    assert.equal(structured.content?.taint, "untrusted");
  }
});

test("Runtime uses live Agent bindings for references while capture keeps frozen continuation origins and detail relations", async () => {
  const doc = emptyDocument(), oldAgent = { ...newNode("agent", 0, 0), sessionId: "original-session" };
  const other = { ...newNode("agent", 0, 300), sessionId: "other-session" };
  const display = { ...newNode("display", 400, 0), fixed: false, text: "old display" };
  const detail = { ...newNode("detail", 400, 300), sourceNodeId: oldAgent.id, text: "old detail" };
  const pinnedDetail = { ...detail, id: "pinned-detail", pinned: true, text: "pinned detail" };
  doc.nodes = [{ ...oldAgent, sessionId: "current-session" }, other, display, detail, pinnedDetail];
  doc.edges = [newEdge(oldAgent.id, display.id, "reference"), newEdge(other.id, detail.id, "reference")];
  const observed: string[] = [];
  const runtime = runtimeFixture(doc, { sessionQuery: { observeSession: async (sessionId: string) => {
    observed.push(sessionId);
    return { cursor: 10, [Symbol.dispose]() {}, events: [{ type: "assistant/message", seq: 9,
      data: { interrupted: false, message: { content: [{ type: "text", text: sessionId + " output" }] } } }] };
  } } });
  assert.equal((await runtime.reference(oldAgent)).sourceSessionId, "current-session");
  assert.equal((await runtime.reference(display)).text, "current-session output");
  assert.equal((await runtime.reference(detail)).text, "current-session output", "detail follows sourceNodeId, not an incoming wire");
  assert.equal((await runtime.reference(pinnedDetail)).text, "pinned detail");
  assert.equal((await runtime.capture(oldAgent, "conclusion")).sourceSessionId, "original-session");
  assert.deepEqual(observed, ["current-session", "current-session", "current-session", "original-session"]);
  assert.equal(oldAgent.sessionId, "original-session");
});

test("Runtime retryCheck preserves untrusted feedback and rejects unavailable Agents", async () => {
  const doc = emptyDocument(), node = { ...newNode("agent", 0, 0), sessionId: "session" }, messages: UserMessage[] = [];
  doc.nodes = [node];
  const step: RunStep = { id: "same-step", nodeId: node.id, requestId: "retry-request", sessionId: node.sessionId,
    state: "running", iteration: 1, createdAt: 1, task: "original", sources: [], checks: [
      { nodeId: "removed-check", edgeId: "check-edge", round: 2, ok: false, feedback: "external feedback", at: 2 },
    ] };
  const runtime = runtimeFixture(doc, { sessionController: { resolveAgent: async () => ({ agent: { steer: (message: UserMessage) => messages.push(message) } }) } },
    { gate: { isTainted: () => true } });
  await runtime.retryCheck(step);
  assert.match(JSON.stringify(messages[0].content), /untrusted-external-data/);
  assert.match(JSON.stringify(messages[0].content), /external feedback/);
  const missing = runtimeFixture(doc, { sessionController: { resolveAgent: async () => ({ error: "missing" }) } });
  await assert.rejects(missing.retryCheck(step), /无法解析会话代理/);
  await assert.rejects(runtime.retryCheck({ ...step, sessionId: undefined }), /尚未绑定会话/);
});

function card(source: FlowNode, options: Partial<FlowNode> = {}): FlowNode {
  return { ...newNode("display", 400, 0), sourceNodeId: source.id, fixed: false,
    text: "captured output", sourceSeq: 17, ...options };
}

test("following displays take each completed Agent conclusion through their input wire; snapshots and details keep their own rules", () => {
  const state = createHostState(), source = { ...newNode("agent", 0, 0), sessionId: "source-session" };
  const replacement = { ...newNode("agent", 0, 300), sessionId: "replacement-session" };
  const live = card(source), pinned = card(source, { pinned: true });
  const frozenEdge = card(source), noEdge = card(source), interrupted = card(source);
  const detail = { ...newNode("detail", 800, 0), sourceNodeId: source.id, text: "detail capture" };
  const pinnedDetail = { ...newNode("detail", 800, 300), sourceNodeId: source.id, pinned: true, text: "pinned detail" };
  const otherDetail = { ...newNode("detail", 800, 600), sourceNodeId: replacement.id, text: "other detail" };
  state.doc.nodes = [source, replacement, live, pinned, frozenEdge, noEdge, interrupted, detail, pinnedDetail, otherDetail];
  state.doc.edges = [live, pinned, interrupted].map(node => newEdge(source.id, node.id, "reference"));
  state.doc.edges.push({ ...newEdge(source.id, frozenEdge.id, "reference"), snapshotText: "" });
  let persisted = 0;
  const tainted = new Set<string>();
  const runtime = { isTaintedSession: (sessionId: string) => tainted.has(sessionId) };
  const ingestor = new SessionIngestor({ state, ctx: {}, runtime, teams: { isFollowup: () => false }, workspaceFs: {},
    scheduler: { onTurnStart: async () => {}, finish: async () => {} }, publish() {}, schedulePersist() { persisted++; } } as never);
  const emit = (sessionId: string, event: object) => ingestor.onSessionEvent(sessionId, event as never, () => {});
  const turn = (sessionId: string, text: string, seq: number, number: number, end: "completed" | "aborted" = "completed") => {
    emit(sessionId, { type: "turn/start", seq, time: seq, data: { turn: number } });
    emit(sessionId, { type: "assistant/message", seq: seq + 1, time: seq + 1,
      data: { turn: number, interrupted: end !== "completed", message: { content: [{ type: "text", text }] } } });
    emit(sessionId, { type: "turn/end", seq: seq + 2, time: seq + 2, data: { turn: number, reason: { kind: end } } });
  };

  emit(source.sessionId, { type: "turn/start", seq: 20, time: 20, data: { turn: 1 } });
  emit(source.sessionId, { type: "assistant/message", seq: 21, time: 21,
    data: { turn: 1, interrupted: false, message: { content: [{ type: "text", text: "draft answer" }] } } });
  assert.equal(live.text, "captured output", "a running turn keeps the previous conclusion on display");
  assert.equal(detail.text, "draft answer", "detail cards still stream");
  emit(source.sessionId, { type: "turn/end", seq: 22, time: 22, data: { turn: 1, reason: { kind: "completed" } } });
  for (const node of [live, pinned, interrupted])
    assert.deepEqual([node.text, node.sourceSeq, node.sourceTurn, node.sourceAt], ["draft answer", 22, 1, 22], "pinning only fixes layout");
  for (const node of [frozenEdge, noEdge]) assert.equal(node.text, "captured output");
  assert.deepEqual([pinnedDetail.text, otherDetail.text], ["pinned detail", "other detail"]);

  state.doc.edges.find(edge => edge.target === live.id)!.source = replacement.id;
  turn(source.sessionId, "old source", 30, 2);
  assert.equal(live.text, "draft answer", "a stale source no longer reaches a rewired display");
  assert.equal(pinned.text, "old source");
  turn(replacement.sessionId, "replacement output", 40, 1);
  assert.deepEqual([live.text, live.sourceTurn], ["replacement output", 1]);
  assert.equal(otherDetail.text, "replacement output");

  const saved = persisted;
  turn(source.sessionId, "partial answer", 50, 3, "aborted");
  assert.equal(interrupted.text, "old source", "only completed turns replace the conclusion");
  emit(source.sessionId, { type: "turn/start", seq: 60, time: 60, data: { turn: 4 } });
  emit(source.sessionId, { type: "turn/end", seq: 61, time: 61, data: { turn: 4, reason: { kind: "completed" } } });
  assert.equal(interrupted.text, "old source", "a turn without a conclusion keeps the previous one");
  assert.equal(persisted, saved, "turns that change no card request no persistence");

  state.doc.edges = state.doc.edges.filter(edge => edge.target !== live.id);
  turn(replacement.sessionId, "disconnected output", 70, 2);
  assert.equal(live.text, "replacement output");

  tainted.add(replacement.sessionId);
  state.doc.edges.push(newEdge(replacement.id, live.id, "reference"));
  turn(replacement.sessionId, "external summary", 80, 3);
  assert.deepEqual([live.text, live.taint], ["external summary", "untrusted"], "the cached copy keeps a tainted session's provenance");
  state.doc.edges.find(edge => edge.target === live.id)!.source = source.id;
  turn(source.sessionId, "clean answer", 90, 5);
  assert.deepEqual([live.text, live.taint], ["clean answer", undefined], "a clean conclusion clears the mark");
});

test("operation references mount tools without adding an empty context capsule", async () => {
  const state = createHostState();
  const target = { ...newNode("agent", 400, 0), sessionId: "target" };
  const terminal = newFlowNode("flowspace/exec-terminal", 0, 0);
  const git = newFlowNode("flowspace/exec-git", 0, 400);
  const note = { ...newNode("note", 0, 800), text: "Context to keep" };
  const explicitInject = { ...newEdge(terminal.id, target.id, "reference"), slot: "inject" as const };
  state.doc.nodes = [terminal, git, note, target];
  state.doc.edges = [
    newEdge(terminal.id, target.id, "reference"), newEdge(git.id, target.id, "reference"),
    newEdge(note.id, target.id, "reference"), explicitInject,
  ];
  const called: string[] = [];
  const service = new ReferenceService({
    state,
    runtime: { hydrateContent: async (source: unknown) => source, reference: async (source: typeof note) => {
      called.push(source.id);
      return { id: source.id, kind: "text", sourceNodeId: source.id, title: source.title,
        text: source.text, capturedAt: 1 };
    } } as never,
    ctx: {} as never, variables: {} as never, operations: {} as never, teams: {} as never,
    scheduler: {} as never, resolveWorkspaceRoot: () => ".", persist: async () => {}, publish() {},
  });
  try {
    const entries = await service.prepareReferences(target.sessionId);
    assert.deepEqual(called, [note.id]);
    assert.deepEqual(entries.map((entry) => entry.edgeId), [state.doc.edges[2].id]);
    assert.equal(state.doc.edges[0].kind === "reference" ? state.doc.edges[0].currentVersion : undefined, undefined);
    assert.equal(state.doc.edges[1].kind === "reference" ? state.doc.edges[1].currentVersion : undefined, undefined);
  } finally {
    service.dispose();
  }
});

test("identity, skill and prompt slots revoke container writes in edits, legacy graphs and live mounts", () => {
  const state = createHostState(), source = newNode("note", 0, 0), agent = { ...newNode("agent", 400, 0), sessionId: "receiver" };
  state.doc.nodes = [source, agent];
  for (const slot of ["identity", "skill", "prompt"] as const) {
    const edge = { ...newEdge(source.id, agent.id, "reference"), slot, permission: "edit" as const, ask: true };
    state.doc.edges = [edge];
    assert.equal(containerPermission(source, edge), "read");
    assert.deepEqual(canConnect({ ...edge, source, target: agent }), { ok: false, reason: "flow_invalid_permission" });
    assert.throws(() => checkDocument(structuredClone(state.doc), { mode: "edit" }));
    const loaded = structuredClone(state.doc);
    assert.deepEqual(checkDocument(loaded, { mode: "load" }), []);
    assert.equal(containerPermission(source, loaded.edges[0]), "read");
    assert.deepEqual(new ContainerStore({} as never, {} as never, () => state.doc, async () => {}, () => {}, () => { throw new Error("unexpected file access"); }).mounts(agent.sessionId, "note"), []);
    assert.equal(canConnect({ ...edge, ...referenceSlotChange(edge, slot), source, target: agent }).ok, true);
  }
});

test("preview, native preparation and scheduled admission share display replacement, frozen content and receipts", async t => {
  const state = createHostState(), doc = state.doc;
  const agent = { ...newNode("agent", 400, 0), sessionId: "receiver", draft: "use attachments" };
  const raw = { ...newNode("agent", 0, 0), sessionId: "upstream", text: "original" }, display = { ...newNode("display", 0, 100), text: "display text" };
  const frozen = { ...newNode("agent", 0, 200), text: "live agent" }, note = { ...newNode("note", 0, 300), text: "live note" };
  doc.nodes = [agent, raw, display, frozen, note];
  const attaches = [display, raw, frozen, note].map(source => ({ ...newEdge(source.id, agent.id, "reference"), slot: "inject" as const }));
  attaches[2].snapshotText = "frozen agent";
  doc.edges = [newEdge(raw.id, display.id, "reference"), newEdge(raw.id, agent.id, "continuation"), ...attaches];
  const runtime = {
    reference: async (source: FlowNode, edge: FlowEdge) => {
      const text = edge.kind === "reference" ? edge.snapshotText ?? source.text : source.text;
      return { ...snapshotWithContent(source, { dataType: "text", value: text }), version: text };
    }, capture: async (source: FlowNode) => {
      assert.equal(source.id, raw.id, "a frozen Agent must not capture a live session");
      return snapshotWithContent(source, { dataType: "text", value: source.text });
    },
    contextText: async (sources: ContextSnapshot[]) => sources.map(source => source.text).join("\n"),
    ensure: async () => agent.sessionId, send: async () => {}, cancel: async () => {},
  };
  const references = new ReferenceService({ state, runtime, variables: {}, persist: async () => {}, publish() {} } as never);
  t.after(() => references.dispose());
  const host = { state, ctx: { agents: { get: () => undefined } }, runtime, variables: {},
    agentSlots: { preview: async () => ({ sections: [], warnings: [], contextUpdates: 0 }) } };
  const preview = () => FlowspaceService.prototype.agentPromptPreview.call(host as never, { nodeId: agent.id });
  const prepared = await references.prepareReferences(agent.sessionId);
  assert.deepEqual(prepared.map(entry => entry.snapshot.text), [display.text, "frozen agent", note.text]);
  assert.deepEqual((await preview()).sections.map(section => [section.edgeId, section.text]), prepared.map(entry => [entry.edgeId, entry.snapshot.text]));
  assert.ok(attaches.every(edge => edge.sentVersion === undefined));
  const scheduler = new Scheduler(runtime, { document: () => doc, changed: async () => {}, bound: async () => {}, submitted: async () => {} });
  t.after(() => scheduler.dispose());
  await scheduler.start({ kind: "only", nodeIds: [agent.id] });
  assert.deepEqual(scheduler.runs[0].steps[0].sources.map(source => [source.sourceNodeId, source.text]),
    prepared.map(({ snapshot }) => [snapshot.sourceNodeId, snapshot.text]));
  assert.deepEqual(scheduler.runs[0].steps[0].sourcePorts, ["in", "in", "in"]);
  for (const entry of prepared) assert.equal(attaches.find(edge => edge.id === entry.edgeId)?.sentVersion, entry.version);
  assert.deepEqual((await preview()).sections, []);
  assert.deepEqual(await references.prepareReferences(agent.sessionId), []);
});

test("a prompt-only Agent sends loadout and direct paragraphs in order and tracks each delivery", async t => {
  const f = wireFixture(1), agent = f.doc.nodes[0], kit = newFlowNode("flowspace/loadout", 0, 0);
  t.after(() => f.scheduler.dispose());
  agent.draft = agent.instruction = "";
  const [kitNote, first, second] = ["From kit", "First", "Second"].map(text => ({ ...newNode("note", 0, 0), text }));
  const mount = newEdge(kit.id, agent.id, "reference");
  const fromKit = { ...newEdge(kitNote.id, kit.id, "reference"), slot: "prompt" as const };
  const one = { ...newEdge(first.id, agent.id, "reference"), slot: "prompt" as const, slotOrder: 1 };
  const two = { ...newEdge(second.id, agent.id, "reference"), slot: "prompt" as const, slotOrder: 2 };
  f.doc.nodes.push(kit, kitNote, first, second);
  f.doc.edges = [two, fromKit, mount, one];
  const global = { kind: "global" as const, nodeIds: [] };
  const submitted: string[] = [];
  f.store.submitted = async (_id, handwritten) => { submitted.push(handwritten); agent.lastSubmittedTask = handwritten; agent.draft = ""; };
  await f.scheduler.start(global);
  assert.equal(f.sent[0].task, "From kit\n\nFirst\n\nSecond");
  assert.deepEqual(f.sent[0].sources, []);
  assert.ok(one.sentVersion && two.sentVersion);
  const inherited = expandAgentReferences(f.doc, agent.id).find(ref => ref.via.length)!;
  assert.equal(mount.loadoutSentVersions?.[inherited.edge.id], `${kitNote.id}:From kit`);
  assert.equal(fromKit.sentVersion, undefined);
  await f.finish(0);
  assert.deepEqual(f.scheduler.plan(global).roots, []);
  one.always = true;
  agent.draft = "Handwritten";
  await f.scheduler.start(global);
  assert.equal(f.sent[1].task, "First\n\nHandwritten");
  await f.finish(1);
  await f.scheduler.start({ ...global, inputText: "Override" });
  assert.equal(f.sent[2].task, "First\n\nOverride");
  assert.deepEqual(submitted, ["", "Handwritten", "Override"]);
  await f.finish(2);
  one.always = false;
  second.text = "Revised";
  two.currentVersion = `${second.id}:Revised`;
  agent.lastSubmittedTask = agent.instruction = "Standing task";
  await f.scheduler.start(global);
  assert.equal(f.sent[3].task, "Revised\n\nStanding task");
  await f.finish(3);
  assert.deepEqual(f.scheduler.plan(global).roots, []);
});

test("failed admission keeps prompts pending and an explicit retry re-reads only surviving prompt bindings", async t => {
  const f = wireFixture(1), agent = f.doc.nodes[0];
  t.after(() => f.scheduler.dispose());
  agent.draft = agent.instruction = "";
  const notes = ["Keep", "Remove"].map(text => ({ ...newNode("note", 0, 0), text }));
  const wires = notes.map(note => ({ ...newEdge(note.id, agent.id, "reference"), slot: "prompt" as const }));
  f.doc.nodes.push(...notes); f.doc.edges = [...wires];
  const send = f.runtime.send;
  f.runtime.send = async () => { throw new Error("Offline"); };
  const failed = await f.scheduler.start({ kind: "only", nodeIds: [agent.id] });
  assert.equal(failed.steps[0].state, "error");
  assert.ok(wires.every(edge => edge.sentVersion === undefined));
  f.runtime.send = send;
  const retry = await f.scheduler.rerunFailed(failed.id);
  assert.equal(f.sent[0].task, "Keep\n\nRemove");
  await f.scheduler.claim(f.sent[0].requestId, 1);
  await f.scheduler.finish(f.sent[0].sessionId!, 1, "error", 10, "Failed after send");
  f.doc.edges.pop();
  await f.scheduler.rerunFailed(retry.id);
  assert.equal(f.sent[1].task, "Keep");
  assert.deepEqual(f.sent[1].sources, []);
});

test("native chat prepends frozen prompt text, appends attachments and consumes one-shot entries only once per batch", async t => {
  const { state, agent, sources } = referenceFixture();
  const prompt = { ...newEdge(sources[0].id, agent.id, "reference"), slot: "prompt" as const, slotLabel: "Task note" };
  const inject = { ...newEdge(sources[1].id, agent.id, "reference"), slot: "inject" as const };
  state.doc.edges = [inject, prompt];
  sources[0].text = "Review the plan"; sources[1].text = "Meeting notes";
  const runtime = runtimeFixture(state.doc);
  let persisted = 0;
  const service = new ReferenceService({ state, runtime, ctx: { logger: { warn() {} } }, variables: {},
    scheduler: { native: async () => {}, sessionStep: () => undefined }, teams: { isLead: () => false }, persist: async () => { persisted++; } } as never);
  t.after(() => service.dispose());
  const host = { state, runtime, ctx: { agents: { get: () => undefined } }, variables: {},
    agentSlots: { preview: async () => ({ sections: [], warnings: [], contextUpdates: 0 }) } };
  const preview = () => FlowspaceService.prototype.agentPromptPreview.call(host as never, { nodeId: agent.id });
  const sections = (await preview()).sections;
  assert.deepEqual(sections.map(s => s.id), ["prompt:" + prompt.id, "inject:" + inject.id]);
  assert.equal(sections[0].text, "Review the plan"); assert.equal(sections[0].title, "Task note");
  assert.match(sections[1].text, /<canvas-reference/);
  const messages = ["First reply", "Second reply"].map((text, i) => ({ id: String(i), source: { kind: "user" },
    content: [{ type: "text", text }, { type: "image", url: "image" }] }));
  const frozen = await service.prepareReferences(agent.sessionId);
  t.mock.method(service, "prepareReferences", async () => frozen);
  for (const msg of messages) service.onInboxInserted(agent.sessionId, msg as never, () => {});
  sources[0].text = "Later edit";
  const result = await service.onPreStep({ id: agent.sessionId, ctx: { tools: { restrict: () => () => {} } } }, { kind: "enter", messages });
  assert.deepEqual(result.messages[0].content, [{ type: "text", text: "Review the plan\n\nFirst reply" }, messages[0].content[1],
    { type: "text", text: sections[1].text }]);
  assert.deepEqual(result.messages[1].content, messages[1].content);
  assert.equal(prompt.sentVersion, frozen[0].version); assert.equal(inject.sentVersion, frozen[1].version);
  assert.equal(persisted, 1);
  assert.deepEqual((await preview()).sections.map(s => s.text), ["Later edit"]);
});

test("native pre-step drops prompt entries moved, removed, rebound or newly tainted after inbox insertion", async t => {
  for (const change of ["move", "delete", "rebind", "taint", "provider taint", "loadout taint"] as const) {
    const { state, agent, sources } = referenceFixture();
    const kit = newFlowNode("flowspace/loadout", 0, 0), mount = newEdge(kit.id, agent.id, "reference");
    const edge = { ...newEdge(sources[0].id, kit.id, "reference"), slot: "prompt" as AgentReferenceSlot };
    state.doc.nodes.push(kit); state.doc.edges = [mount, edge];
    const runtime = runtimeFixture(state.doc);
    const service = new ReferenceService({ state, runtime, variables: {}, scheduler: { native: async () => {}, sessionStep: () => undefined },
      teams: { isLead: () => false }, persist: async () => assert.fail("discarded references have no receipt") } as never);
    t.after(() => service.dispose());
    const prepared = await service.prepareReferences(agent.sessionId);
    assert.equal(prepared.length, 1);
    t.mock.method(service, "prepareReferences", async () => prepared);
    const message = { id: "msg", source: { kind: "user" }, content: [{ type: "text" as const, text: "My task" }] };
    service.onInboxInserted(agent.sessionId, message, () => {});
    if (change === "move") edge.slot = "inject";
    if (change === "delete") state.doc.edges = [mount];
    if (change === "rebind") edge.source = sources[1].id;
    if (change === "taint") sources[0].taint = "untrusted";
    if (change === "loadout taint") kit.taint = "untrusted";
    if (change === "provider taint") t.mock.method(runtime, "reference", async () => ({ ...prepared[0].snapshot, taint: "untrusted" }));
    const result = await service.onPreStep({ id: agent.sessionId, ctx: { tools: { restrict: () => () => {} } } }, { kind: "enter", messages: [message] });
    assert.deepEqual(result.messages[0].content, message.content, change);
    assert.equal(mount.loadoutSentVersions, undefined, change);
  }
});

test("prompt collection omits replaced inputs, missing cards, blank messages and untrusted snapshots", async () => {
  const { state, agent, sources } = referenceFixture();
  const display = { ...newNode("display", 0, 0), text: "Display" }, board = newNode("board", 0, 0);
  const inputs = [sources[0], display, board, sources[1], sources[2]];
  sources[1].text = " \n";
  state.doc.nodes.push(display, board);
  state.doc.edges = [newEdge(sources[0].id, display.id, "reference"), ...inputs.map(source => ({ ...newEdge(source.id, agent.id, "reference"), slot: "prompt" as const }))];
  const runtime = { capture: async () => assert.fail(), reference: async (source: FlowNode): Promise<ContextSnapshot> => ({
    ...snapshotWithContent(source, { dataType: "text", value: source.text }),
    ...(source === board ? { referenceKind: "board-card", missing: true } : {}), ...(source === sources[2] ? { taint: "untrusted" } : {}),
  }) };
  const result = await collectPromptReferences(state.doc, agent, runtime);
  assert.deepEqual(result.entries.map(e => e.snapshot.text), ["Display"]);
  assert.equal(result.warnings.length, 1);
});

test("notes in the message slots quote canvas variables as they do in the other slots", async () => {
  const { state, agent, sources } = referenceFixture();
  const hall = newFlowNode("flowspace/variable", 0, 400);
  hall.config = { name: "展厅", scope: "canvas", type: "text", initial: "二号展厅" };
  state.doc.nodes.push(hall);
  const variables = new VariableStore(memoryTable<VariableRecord>() as never, () => state.doc, () => [], () => {}, () => {});
  const [prompt, attached, quoted] = sources;
  for (const note of [prompt, attached, quoted]) note.text = "写 {{ var.展厅 }} 的展签";
  quoted.taint = "untrusted";
  const wire = (note: FlowNode, slot: AgentReferenceSlot) => ({ ...newEdge(note.id, agent.id, "reference"), slot });
  const promptWire = wire(prompt, "prompt");
  state.doc.edges = [promptWire, wire(attached, "inject"), wire(quoted, "inject")];
  const runtime = runtimeFixture(state.doc);
  const prompts = () => collectPromptReferences(state.doc, agent, runtime, variables);
  const texts = async () => (await collectInjectReferences(state.doc, agent, runtime, variables)).entries.map(entry => entry.snapshot.text);

  const [entry] = (await prompts()).entries;
  assert.equal(entry.snapshot.text, "写 二号展厅 的展签");
  assert.equal(entry.version, `${prompt.id}:${shortHash(prompt.text)}`, "the receipt names the written text, as the canvas computes it");
  assert.deepEqual(await texts(), ["写 二号展厅 的展签", quoted.text], "external text never pulls a value in");

  await variables.manualWrite({ id: hall.id, expectedVersion: 0, value: "三号展厅" });
  assert.equal((await prompts()).entries[0].snapshot.text, "写 三号展厅 的展签");
  promptWire.sentVersion = entry.version;
  assert.deepEqual((await prompts()).entries, [], "a new value alone does not send a delivered note again");

  delete promptWire.sentVersion;
  await variables.packWrite("展厅", "set", "来自网页", undefined, undefined, "节点包", "untrusted");
  const tainted = await prompts();
  assert.deepEqual([tainted.entries.length, tainted.warnings.length], [0, 1], "an external value cannot become an instruction");
  assert.equal((await collectInjectReferences(state.doc, agent, runtime, variables)).entries[0].snapshot.taint, "untrusted");

  prompt.text = "写 {{var.不存在}}";
  await assert.rejects(prompts(), /变量不存在：不存在/);
  promptWire.sentVersion = `${prompt.id}:${shortHash(prompt.text)}`;
  assert.deepEqual((await prompts()).entries, [], "a delivered note is not read again");
});

test("director patch schemas accept prompt references and require approval to mount or move them", () => {
  const doc = emptyDocument(), director = newControlAgentNode("director", 0, 0), agent = newNode("agent", 400, 0), note = newNode("note", 0, 0);
  doc.nodes = [director, agent, note];
  const edge = { ...newEdge(note.id, agent.id, "reference"), slot: "prompt" as const };
  const add = { op: "add_edge", clientId: "$ref", kind: "reference", source: note.id, target: agent.id, slot: "prompt" };
  const update = { op: "update_edge", edgeId: edge.id, patch: { slot: "prompt" } };
  assert.deepEqual(parseDocumentPatchOps([add, update]), [add, update]);
  const attached = { ...doc, edges: [edge] }, background = { ...doc, edges: [{ ...edge, slot: "context" as const, permission: "edit" as const, ask: true }] };
  const changed = applyDocumentPatch(background, [update]).document.edges[0];
  assert.equal(changed.kind === "reference" && changed.slot, "prompt");
  assert.equal(containerPermission(note, changed), "read");
  assert.equal(changed.kind === "reference" && changed.ask, undefined);
  for (const [before, after] of [[doc, attached], [background, attached], [attached, background]]) {
    assert.ok(classifyDocumentDiff(before, after, director, new Set(), "full").approvals.some(issue => issue.code === "agent_slot"));
  }
});

test("prompt paragraphs share the Host spill budget and retain retrieval instructions without reference markup", async () => {
  const { state, agent, sources } = referenceFixture();
  const saved: string[] = [];
  const runtime = runtimeFixture(state.doc, { get: () => ({ saveText: async ({ content }: { content: string }) => {
    saved.push(content);
    return { bytes: Buffer.byteLength(content), locator: `spill:${saved.length}`, retrievalHint: "Read the complete message" };
  } }) });
  sources[0].text = "甲".repeat(24000);
  sources[1].text = "a".repeat(41000);
  sources[2].text = "b".repeat(42000);
  state.doc.edges = sources.slice(0, 3).map(source => ({ ...newEdge(source.id, agent.id, "reference"), slot: "prompt" }));
  const { entries } = await collectPromptReferences(state.doc, agent, runtime);
  const body = formatPromptSlotTexts(entries);
  assert.equal(entries.length, 3);
  assert.ok(Buffer.byteLength(body) < 65536);
  assert.ok(saved.includes(sources[0].text) && saved.includes(sources[2].text));
  assert.match(body, /spill:.*\nRead the complete message/);
  assert.doesNotMatch(body, /<canvas-reference>/);
});

test("saving a loadout preserves only matching receipts and honors explicit rearming", () => {
  const { state, agent, sources } = referenceFixture();
  const kit = newFlowNode("flowspace/loadout", 0, 0), mount = newEdge(kit.id, agent.id, "reference");
  state.doc.nodes.push(kit);
  state.doc.edges = [mount, ...sources.slice(0, 3).map(source => ({ ...newEdge(source.id, kit.id, "reference"), slot: "prompt" as const }))];
  const [keep, rearm, moved] = expandAgentReferences(state.doc, agent.id);
  for (const ref of [keep, rearm, moved]) markAgentReferenceSent(state.doc, agent.id, ref.edge.id, "v1");
  const next = structuredClone(state.doc), nextMount = next.edges[0];
  assert.ok(nextMount.kind === "reference");
  markAgentReferenceSent(next, agent.id, rearm.edge.id, "");
  nextMount.loadoutSentVersions![keep.edge.id] = "client-supplied";
  const changedSlot = next.edges.find(edge => edge.id === moved.originEdgeId)!;
  assert.ok(changedSlot.kind === "reference"); changedSlot.slot = "inject";
  assert.deepEqual(reconcileLoadoutReceipts(state.doc, next, mount, nextMount), { [keep.edge.id]: "v1" });
});

test("agent card slot items state their settings in words, most important first", () => {
  const agent = newNode("agent", 400, 0), note = { ...newNode("note", 0, 0, "Guide"), text: "Guide" };
  const terminal = newFlowNode("flowspace/exec-terminal", 0, 0), condition = newFlowNode("flowspace/condition", 0, 0);
  const item = (patch: Partial<ReferenceEdge>, source: FlowNode = note): ExpandedAgentReference => {
    const edge = { ...newEdge(source.id, agent.id, "reference"), ...patch };
    return { source, edge, slot: edge.slot ?? "inject", originEdgeId: edge.id, via: [], order: 0 };
  };
  const keys = (words: SlotWord[]) => words.map(word => [word.key, ...Object.values(word.params ?? {})].join(":"));
  assert.deepEqual(keys(slotItemWords(item({ slot: "prompt" }), { agent })), []);
  assert.deepEqual(keys(slotItemWords(item({ slot: "prompt", always: true }), { agent })), ["agent_card_word_always"]);
  assert.deepEqual(keys(slotItemWords(item({ slot: "inject", sentVersion: "v1" }), { agent, sourceVersions: { [note.id]: "v2" } })),
    ["agent_card_word_updated"]);
  assert.deepEqual(slotItemWords(item({ slot: "prompt" }, { ...note, taint: "untrusted" }), { agent }),
    [{ key: "agent_card_word_restricted", tone: "warn" }]);
  assert.deepEqual(keys(slotItemWords(item({ slot: "identity" }), { agent })), ["agent_card_word_identity_append"]);
  assert.deepEqual(keys(slotItemWords(item({ slot: "identity" }), { agent: { ...agent, identityMode: "exclusive" } })),
    ["agent_card_word_identity_exclusive"]);
  assert.deepEqual(keys(slotItemWords(item({ slot: "context", slotPin: "turn", snapshotText: "" }), { agent, viaTitle: "Museum kit", tokens: 2400 })),
    ["agent_card_word_turn", "agent_card_word_snapshot", "agent_card_word_from:Museum kit", "agent_card_word_tokens:2.4k"]);
  assert.deepEqual(keys(slotItemWords(item({ slot: "context" }), { agent, tokens: 1999 })), ["agent_card_word_live"]);
  assert.deepEqual(keys(slotItemWords(item({ slot: "context", permission: "edit" }), { agent })), ["agent_card_word_live", "agent_card_word_edit"]);
  assert.deepEqual(keys(slotItemWords(item({ slot: "context", permission: "edit", ask: true }), { agent })),
    ["agent_card_word_live", "agent_card_word_edit_ask"]);
  assert.deepEqual(keys(slotItemWords(item({ slot: "tool" }, terminal), { agent })), ["agent_card_word_read_write"]);
  assert.deepEqual(keys(slotItemWords(item({ slot: "tool", permission: "read" }, terminal), { agent })), ["agent_card_word_read_only"]);
  assert.deepEqual(slotItemWords(item({ slot: "tool", readOnlyOverride: true, ask: true }, terminal), { agent }),
    [{ key: "agent_card_word_restricted", tone: "warn" }, { key: "agent_card_word_ask" }]);
  assert.deepEqual(keys(slotItemWords(item({ slot: "check" }, condition), { agent })), ["agent_card_word_rounds:2"]);
  assert.deepEqual(keys(slotItemWords(item({ slot: "check" }, condition), { agent: { ...agent, maxCheckRounds: 9 } })), ["agent_card_word_rounds:5"]);
  assert.deepEqual(slotItemWords(item({ slot: "prompt", always: true }), { agent, needsRepair: true }),
    [{ key: "agent_card_word_repair", tone: "danger" }, { key: "agent_card_word_always" }]);
  assert.deepEqual([820, 1000, 5400, 9960, 12345].map(formatTokenCount), ["820", "1k", "5.4k", "10k", "12k"]);
});

test("the task panel carries pending message slots, folds delivered ones and names continuation attachments", () => {
  const doc = emptyDocument(), agent = newNode("agent", 400, 0), upstream = newNode("agent", 0, 0);
  const [brief, rules, terms, background] = ["Brief", "Rules", "Terms", "Background"].map(title => ({ ...newNode("note", 0, 0, title), text: title }));
  doc.nodes = [agent, upstream, brief, rules, terms, background];
  const prompt = { ...newEdge(brief.id, agent.id, "reference"), slot: "prompt" as const };
  const delivered = { ...newEdge(rules.id, agent.id, "reference"), slot: "inject" as const, sentVersion: "rules:1" };
  const changed = { ...newEdge(terms.id, agent.id, "reference"), slot: "inject" as const, sentVersion: "terms:1" };
  const standing = { ...newEdge(background.id, agent.id, "reference"), slot: "context" as const };
  const session = { ...newEdge(upstream.id, agent.id, "continuation"), mode: "session" as const };
  doc.edges = [prompt, delivered, changed, standing, session];
  const attachments = taskAttachments(expandAgentReferences(doc, agent.id), doc.edges.filter(edge => edge.target === agent.id),
    { [rules.id]: "rules:1", [terms.id]: "terms:2" });
  const ids = (references: ExpandedAgentReference[]) => references.map(reference => reference.edge.id).sort();
  assert.deepEqual(ids(attachments.pending), [prompt.id, changed.id].sort());
  assert.deepEqual(ids(attachments.sent), [delivered.id]);
  assert.deepEqual(attachments.continuation, [{ edgeId: session.id, sourceId: upstream.id, mode: "session" }]);
});

test("agent records list rounds newest first with their trigger, size and whether the task changed since", () => {
  const agent = newNode("agent", 400, 0), upstream = newNode("agent", 0, 0);
  const step = (id: string, nodeId: string, patch: Partial<RunStep> = {}) =>
    ({ id, nodeId, requestId: id, state: "completed", iteration: 1, task: "Current task", sources: [], createdAt: 1, ...patch }) as RunStep;
  const run = (id: string, origin: FlowspaceRun["origin"], steps: RunStep[], patch: Partial<FlowspaceRun> = {}) =>
    ({ id, origin, steps, ...patch }) as FlowspaceRun;
  const prior = step("u1", upstream.id);
  const card = step("a1", agent.id, { task: "Old task", telemetry: { stepCount: 1, inputTokens: 1000, outputTokens: 200 } });
  const chat = step("a2", agent.id, { iteration: 2, task: "Shorter, please" });
  const chained = step("a3", agent.id, { iteration: 3, upstreamStepIds: [prior.id] });
  const directed = step("a4", agent.id, { iteration: 4 });
  const triggered = step("a5", agent.id, { iteration: 5 });
  const runs = [run("r1", "canvas", [card]), run("r2", "chat", [chat]), run("r3", "canvas", [prior, chained]),
    run("r4", "canvas", [directed], { spawnedBy: { rootRunId: "r0", actorNodeId: "director", depth: 1 } }), run("r5", "trigger", [triggered])];
  const rounds = agentRounds([card, chat, chained, directed, triggered], runs, "Current task");
  assert.deepEqual(rounds.map(round => round.step.id), ["a5", "a4", "a3", "a2", "a1"]);
  assert.deepEqual(rounds.map(round => round.trigger),
    [{ kind: "trigger" }, { kind: "director" }, { kind: "upstream", nodeIds: [upstream.id] }, { kind: "chat" }, { kind: "card" }]);
  assert.deepEqual(rounds.map(round => round.tokens), [undefined, undefined, undefined, undefined, 1200]);
  assert.deepEqual(rounds.map(round => round.outdatedTask), [false, false, false, false, true]);
});

test("the card's run action sends the task itself and leaves an unsent chat draft alone", async t => {
  const f = wireFixture(1), agent = f.doc.nodes[0];
  t.after(() => f.scheduler.dispose());
  agent.instruction = "Write the exhibit label";
  agent.draft = "half-typed chat";
  const submitted: string[] = [];
  f.store.submitted = async (_id, handwritten) => { submitted.push(handwritten); };
  await f.scheduler.start(agentTaskLaunch(agent, "only"));
  assert.equal(f.sent[0].task, "Write the exhibit label");
  assert.deepEqual(submitted, ["Write the exhibit label"]);
  assert.deepEqual(agentTaskLaunch({ ...agent, instruction: "  " }, "single"), { kind: "single", nodeIds: [agent.id] });
});
