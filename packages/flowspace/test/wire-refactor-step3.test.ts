import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ToolDefinition, ToolRunContext } from "@deepseek-ai/dsh-tools";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { expandAgentReferences } from "../src/core/agentSlots.ts";
import { OperationService, configHash, operationToolSchema } from "../src/host/nodes/operations.ts";
import { PackToolService, packToolName } from "../src/host/packTools.ts";
import { isHighRiskNativeTool, TaintGuard } from "../src/host/taintGuard.ts";
import type { FlowEdge, FlowspaceRun, GitActionRequest, RunStep } from "../src/types.ts";

const requireTools = createRequire(import.meta.resolve("@deepseek-ai/dsh-tools"));
const { default: NativeSystemPrompt } = await import(pathToFileURL(requireTools.resolve("@deepseek-ai/dsh-system-prompt")).href);
const { default: NativeTools } = await import(pathToFileURL(requireTools.resolve("@deepseek-ai/dsh-tools")).href);
const { createScope } = await import(pathToFileURL(requireTools.resolve("@deepseek-ai/dsh-scope")).href);

type Parameters = Array<{ name: string; source: "fixed" | "template" | "upstream" | "model" | "human"; value: string }>;
async function fixture(t: TestContext, options: { kind?: "terminal" | "git"; ask?: boolean; tainted?: boolean; parameters?: Parameters; exitCode?: number } = {}) {
  const ctx = new Context();
  const promptPlugin = ctx.plugin(NativeSystemPrompt, { includeHarnessIdentity: false }), toolsPlugin = ctx.plugin(NativeTools);
  await new Promise<void>(resolve => setImmediate(resolve));
  const key = { id: "operation-session" };
  const scope = createScope(ctx, key);
  const agent = Object.assign(key, { ctx: scope.ctx }) as Agent;
  const target = { ...newNode("agent", 400, 0), sessionId: agent.id };
  const source = newFlowNode("flowspace/exec-" + (options.kind ?? "terminal"), 0, 0);
  source.title = options.kind === "git" ? "Commit the release" : "Run the fixture";
  source.config = { ...source.config, ...(options.kind === "git" ? { action: "commit" } : { program: "fixture" }),
    parameters: options.parameters ?? [{ name: "message", source: "human", value: "" }] };
  const edge: FlowEdge = { ...newEdge(source.id, target.id, "reference"), sourcePort: "out", slot: "tool",
    ...(options.ask === undefined ? {} : { ask: options.ask }) };
  const doc = { ...emptyDocument(), nodes: [source, target], edges: [edge] };
  const argv: Array<{ argv: string[]; cwd: string }> = [], actions: GitActionRequest[] = [], approvals: string[] = [];
  let revision = "revision-1", inspections = 0, tainted = options.tainted ?? false, persists = 0;
  let approve = async (_reason: string) => "allowed-once";
  class ApprovalStub extends Service {
    constructor(pluginContext: Context) { super(pluginContext, "approval"); }
    request(request: { reason: string }) { approvals.push(request.reason); return approve(request.reason); }
  }
  const approvalPlugin = ctx.plugin(ApprovalStub);
  await new Promise<void>(resolve => setImmediate(resolve));
  const step: RunStep = { id: "active-step", nodeId: target.id, requestId: "request", sessionId: agent.id,
    state: "running", iteration: 1, task: "Active task", sources: [snapshotWithContent(target, { dataType: "text", value: "active input" })],
    variables: [{ id: "variable", key: "var", name: "name", scope: "canvas", type: "text", version: 1, value: "active variable" }], createdAt: 1 };
  const run: FlowspaceRun = { id: "active-run", title: "Active", origin: "canvas", state: "running", createdAt: 1,
    scope: null, roots: [target.id], participants: [target.id], graph: { nodes: doc.nodes, edges: doc.edges }, steps: [step], tokens: [], notes: [] };
  const subprocess = { resolveExecutable: async (program: string) => program,
    spawn: (request: { argv: string[]; cwd: string }) => { argv.push(request); return { done: Promise.resolve({ exitCode: options.exitCode ?? 0 }),
      collected: { stdout: { readFrom: () => ({ text: "fixture stdout" }) }, stderr: { readFrom: () => ({ text: options.exitCode ? "fixture stderr" : "" }) } } }; } };
  const git = { inspect: async () => { inspections++; return { revision }; }, act: async (_cwd: string, request: GitActionRequest) => {
    if (request.expectedRevision !== revision) throw new Error("Git 仓库状态已变化");
    actions.push(request); return { commits: [{ oid: "commit-sha" }], branch: "main" };
  } };
  const operations = new OperationService({ get: (name: string) => name === "subprocess" ? subprocess : undefined } as never, git as never,
    () => doc, () => [run], () => "/workspace", () => "/workspace", async () => { persists++; }, () => ({ run, step }));
  const service = new PackToolService({ document: () => doc, isTainted: () => tainted,
    fingerprint: () => { throw new Error("Built-in tools must not resolve a package fingerprint"); },
    prepareOperation: (node, args, exec) => operations.prepareTool(node, args, exec),
    invoke: (node, args, exec, preparation) => operations.executeAsTool(node, args, exec, preparation),
  });
  const registry = agent.ctx.get("tools")!;
  const exec = (name = service.tools(agent.id)[0]?.name): ToolRunContext => ({ agent, name, arguments: {}, callId: "operation-call", rootCallId: "operation-call",
    token: Symbol(), signal: new AbortController().signal, deferContext() {}, concludeTurn() {} }) as ToolRunContext;
  const invoke = (args: unknown = { message: "hello" }) => registry.get(service.tools(agent.id)[0].name, agent)!.execute(args, exec());
  service.attach(target, agent);
  t.after(async () => { service.dispose(); operations.dispose(); await scope.dispose(); await approvalPlugin.dispose(); await toolsPlugin.dispose(); await promptPlugin.dispose(); });
  return { ctx, agent, registry, service, operations, source, target, edge, doc, run, step, argv, actions, approvals, exec, invoke,
    inspections: () => inspections, persists: () => persists, taint: (value: boolean) => { tainted = value; },
    revision: (value: string) => { revision = value; }, approve: (value: typeof approve) => { approve = value; } };
}

test("Step 3 operation schemas describe command, directory and only nonfixed named parameters without mutating the node", () => {
  const node = newFlowNode("flowspace/exec-terminal", 0, 0);
  node.title = "Review release"; node.cwd = "/workspace/release";
  node.config = { ...node.config, program: "node", parameters: [{ name: "script", source: "fixed", value: "review.mjs" },
    { name: "report", source: "upstream", value: "fallback" }, { name: "prompt", source: "model", value: "" }] };
  const before = structuredClone(node), schema = operationToolSchema(node);
  assert.deepEqual(node, before); assert.equal(schema.name, node.flowType);
  assert.match(String(schema.description), /Review release/); assert.match(String(schema.description), /node review\.mjs <report> <prompt>/);
  assert.match(String(schema.description), /\/workspace\/release/);
  assert.deepEqual(Object.keys(schema.parameters.properties as object), ["report", "prompt"]);
  assert.deepEqual(schema.parameters.required, ["report", "prompt"]); assert.equal(schema.parameters.additionalProperties, false);
  const git = newFlowNode("flowspace/exec-git", 0, 0); git.config = { ...git.config, action: "stageAll", parameters: [] };
  assert.match(String(operationToolSchema(git).description), /git stageAll/);
  assert.deepEqual(operationToolSchema(git).parameters.required, []);
});

for (const kind of ["terminal", "git"] as const) test("Step 3 " + kind + " tools use the published Agent-local registry without a package manifest", async t => {
  const f = await fixture(t, { kind });
  const [binding] = f.service.tools(f.agent.id), schema = operationToolSchema(f.source);
  assert.equal(binding.name, packToolName(f.source, f.edge.id, { toolSchema: schema }));
  assert.match(binding.name, /^fs_flowspace_exec_(terminal|git)_[a-f0-9]{10}$/);
  assert.deepEqual(f.registry.get(binding.name, f.agent)!.parameters, schema.parameters);
  assert.equal(f.registry.get(binding.name, { id: "foreign-agent" }), undefined);
  const result = await f.invoke() as { content: string; structured: { exitCode: number } };
  assert.equal(result.structured.exitCode, 0); assert.equal(f.approvals.length, 1);
  assert.equal(result.content, kind === "git" ? "commit-sha" : "fixture stdout");
  assert.equal(kind === "git" ? f.actions.length : f.argv.length, 1);
  assert.match(f.approvals[0], /\/workspace/); assert.match(f.approvals[0], /hello/);
});

test("Step 3 explicit tool fields override template, upstream, model and human sources while fixed arguments stay configured", async t => {
  const f = await fixture(t, { ask: false, parameters: [{ name: "fixed", source: "fixed", value: "locked" },
    ...(["template", "upstream", "model", "human"] as const).map(source => ({ name: source, source, value: "{{var.name}}" }))] });
  const args = { template: "template supplied", upstream: "upstream supplied", model: "model supplied", human: "human supplied" };
  await f.invoke(args);
  assert.deepEqual(f.argv[0].argv, ["fixture", "locked", ...Object.values(args)]);
  assert.equal(f.approvals.length, 0);
  await assert.rejects(() => f.invoke({ ...args, fixed: "injected" }));
  assert.equal(f.argv.length, 1);
});

test("Step 3 missing, wrong-type and blank tool parameters fail before approval or side effects", async t => {
  const f = await fixture(t);
  for (const args of [{}, { message: 7 }, { message: "" }, { message: "   " }, { message: "valid", extra: "unexpected" }])
    await assert.rejects(() => f.invoke(args));
  assert.equal(f.argv.length, 0); assert.equal(f.approvals.length, 0);
});

test("Step 3 terminal tool results retain nonzero exit output and stderr", async t => {
  const f = await fixture(t, { ask: false, exitCode: 7 });
  assert.deepEqual(await f.invoke(), { content: "fixture stdout\nfixture stderr", structured: {
    exitCode: 7, timedOut: false, stdout: "fixture stdout", stderr: "fixture stderr",
  } });
});

test("Step 3 Git preparation freezes the expected revision before the single approval and rejects repository changes", async t => {
  const f = await fixture(t, { kind: "git" });
  f.approve(async reason => { assert.equal(f.inspections(), 1); assert.match(reason, /commit/); f.revision("revision-2"); return "allowed-once"; });
  await assert.rejects(() => f.invoke(), /仓库状态已变化/);
  assert.equal(f.approvals.length, 1); assert.equal(f.actions.length, 0);
});

for (const ask of [false, true]) for (const tainted of [false, true]) test(`Step 3 built-in tools ask exactly once with ask=${ask}, tainted=${tainted}`, async t => {
  const f = await fixture(t, { ask, tainted });
  const records = new Map(tainted ? [[f.agent.id, { sessionId: f.agent.id, rootSessionId: f.agent.id, markedAt: 1, reason: "fixture" }]] : []);
  const table = (values: Map<string, unknown>) => ({ entries: () => values.entries(), put: async () => {}, delete: async () => {} });
  const guard = new TaintGuard({} as never, { families: table(new Map()), tainted: table(records), messageOwners: table(new Map()),
    boundSessionIds: () => [], strictWebToolTaint: () => false } as never);
  t.after(() => guard.dispose());
  const decision = await guard.preExecute(f.exec() as never, async () => ({ kind: "allow" }));
  assert.equal(decision.kind, "allow", "the scoped tool owns its exact prepared call approval");
  await f.invoke();
  assert.equal(f.approvals.length, ask || tainted ? 1 : 0); assert.equal(f.argv.length, 1);
});

test("Step 3 denial prevents execution and does not mark an Agent-authored node approved", async t => {
  const f = await fixture(t); f.source.agentAuthored = true;
  f.approve(async () => "denied");
  await assert.rejects(() => f.invoke(), /未获批准/);
  assert.equal(f.argv.length, 0); assert.equal(f.persists(), 0); assert.equal(f.source.agentAuthoredApproved, undefined);
});

for (const ask of [false, true]) test("Step 3 Agent-authored approval persistence requires a real approval, ask=" + ask, async t => {
  const f = await fixture(t, { ask }); f.source.agentAuthored = true;
  await f.invoke();
  assert.equal(f.source.agentAuthoredApproved, ask ? configHash(f.source.config) : undefined);
  assert.equal(f.persists(), ask ? 1 : 0);
});

for (const change of ["config", "cwd", "title", "disconnect", "rebind"] as const) test("Step 3 " + change + " during approval invalidates the retained operation tool", async t => {
  const f = await fixture(t);
  f.approve(async () => {
    if (change === "config") f.source.config = { ...f.source.config, program: "changed" };
    if (change === "cwd") f.source.cwd = "/new-workspace";
    if (change === "title") f.source.title = "Changed operation";
    if (change === "disconnect") f.doc.edges = [];
    if (change === "rebind") f.target.sessionId = "replacement";
    return "allowed-once";
  });
  await assert.rejects(() => f.invoke(), /配置或包授权已变化/);
  assert.equal(f.argv.length, 0); assert.equal(f.approvals.length, 1);
});

test("Step 3 loadout operation tools deduplicate behind a direct edge and revoke under readonly mounts", async t => {
  const f = await fixture(t, { ask: false }), kit = newFlowNode("flowspace/loadout", 200, 0);
  f.doc.nodes.push(kit); f.edge.target = kit.id;
  const mount = newEdge(kit.id, f.target.id, "reference"), direct: FlowEdge = { ...newEdge(f.source.id, f.target.id, "reference"), slot: "tool", ask: false };
  f.doc.edges.push(mount, direct); f.service.refresh();
  assert.equal(f.service.tools(f.agent.id).length, 1); assert.equal(f.service.tools(f.agent.id)[0].edgeId, direct.id);
  f.doc.edges = f.doc.edges.filter(edge => edge.id !== direct.id); f.service.refresh();
  const [binding] = f.service.tools(f.agent.id), retained = f.registry.get(binding.name, f.agent)!;
  assert.ok(binding.edgeId.startsWith("loadout:"));
  assert.equal(binding.edgeId, expandAgentReferences(f.doc, f.target.id)[0].edge.id);
  await f.invoke(); assert.equal(f.argv.length, 1);
  mount.readOnlyOverride = true;
  await assert.rejects(() => retained.execute({ message: "blocked" }, f.exec(binding.name)), /引用/);
  f.service.refresh(); assert.equal(f.service.tools(f.agent.id).length, 0); assert.equal(f.registry.get(binding.name, f.agent), undefined);
  assert.equal(f.argv.length, 1);
});

test("Step 3 refreshing an operation updates the description and schema while keeping its stable tool name", async t => {
  const f = await fixture(t, { ask: false });
  const [binding] = f.service.tools(f.agent.id);
  f.source.title = "New label"; f.source.config = { ...f.source.config, parameters: [{ name: "newValue", source: "human", value: "" }] };
  f.service.refresh(); const [updated] = f.service.tools(f.agent.id);
  assert.equal(updated.name, binding.name);
  const tool = f.registry.get(updated.name, f.agent)!;
  assert.match(tool.description, /New label/); assert.deepEqual(tool.parameters.required, ["newValue"]);
  await tool.execute({ newValue: "updated" }, f.exec());
  assert.deepEqual(f.argv[0].argv, ["fixture", "updated"]);
});

test("Step 3 generic flow_execute is removed while downstream parameter prefetch stays available", async t => {
  const f = await fixture(t), tools = new Map<string, ToolDefinition>();
  const operations = new OperationService({ tools: { register: (definition: ToolDefinition) => { tools.set(definition.name, definition); } } } as never,
    {} as never, () => f.doc, () => [f.run], () => "/workspace", () => "/workspace");
  t.after(() => operations.dispose());
  f.source.config = { ...f.source.config, parameters: [{ name: "message", source: "upstream", value: "" }] };
  f.run.graph.edges = [newEdge(f.target.id, f.source.id, "continuation")];
  operations.registerTools({ transact: async (action: () => Promise<unknown>) => action(), activeSessionStep: () => ({ run: f.run, step: f.step }) } as never);
  assert.deepEqual([...tools.keys()], ["provide_flow_parameters"]);
  assert.deepEqual(await tools.get("provide_flow_parameters")!.execute({ nodeId: f.source.id, values: { message: "prefetched" } }, f.exec()), { accepted: ["message"] });
  assert.deepEqual(f.step.operationParameters?.[f.source.id], { message: "prefetched" });
  assert.equal(isHighRiskNativeTool("flow_execute", {}), false);
  assert.equal(isHighRiskNativeTool("terminal_write", {}), true);
});
