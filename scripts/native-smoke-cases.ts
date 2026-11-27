import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { boot, prepare, root } from "./environment.mjs";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../packages/flowspace/src/core/document.ts";
import { DshAgentAdapter } from "../packages/flowspace/src/host/messages/dshAgentAdapter.ts";
import type { FlowNode, MessageLink, Run } from "../packages/flowspace/src/types.ts";

type Host = Awaited<ReturnType<typeof boot>>;
type Env = Awaited<ReturnType<typeof prepare>>;
type Flowspace = Host["ctx"]["flowspace"];

export interface SmokeContext { name: string; port: number }
export interface SmokeCase {
  /** Runs inside its own process because rc.3 owns process exit during profile disposal. */
  run(context: SmokeContext): Promise<string>;
  /** Later stages reuse the environment of the first stage, e.g. for a cold Host restart. */
  stages?: number;
}
export class SmokeSkip extends Error {}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(read: () => T | Promise<T>, done: (value: T) => boolean, timeoutMs: number): Promise<T> {
  const end = Date.now() + timeoutMs;
  let value = await read();
  while (!done(value) && Date.now() < end) {
    await sleep(50);
    value = await read();
  }
  return value;
}

function waitRun(svc: Flowspace, runId: string, states: Run["state"][], timeoutMs = 20_000): Promise<Run> {
  return until(() => svc.snapshot().runs.find((run) => run.id === runId)!, (run) => states.includes(run.state), timeoutMs);
}

async function liveAgent(host: Host, sessionId: string) {
  const { agent, error } = await host.ctx.sessionController.resolveAgent(sessionId);
  if (error) throw error;
  return agent;
}

const toolCall = (agent: unknown, callId: string = crypto.randomUUID()) =>
  ({ agent, signal: new AbortController().signal, callId }) as never;

export const RESULT_PREFIX = "NATIVE_SMOKE_RESULT ";
export function printResult(status: "passed" | "skipped", summary: string): void {
  console.log(RESULT_PREFIX + JSON.stringify({ status, summary }));
}

/** rc.3 exits the process while disposing the profile, so the outcome is printed before shutdown. */
async function withHost(context: SmokeContext, body: (host: Host) => Promise<string>, setup?: (env: Env) => Promise<void>): Promise<string> {
  if (setup) await setup(await prepare(context.name, true));
  const host = await boot({ name: context.name, mock: true, port: context.port });
  let code = 1;
  try {
    const summary = await body(host);
    printResult("passed", summary);
    code = 0;
    return summary;
  } catch (error) {
    console.error(error);
    throw error;
  } finally {
    await host.shutdown.shutdown(code);
  }
}

async function installPack(env: Env, id: string, files: Record<string, string>): Promise<void> {
  const dir = join(env.home, "flowspace/packs", id);
  await mkdir(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text);
}

async function copyFixturePack(env: Env, id: string): Promise<string> {
  const dir = join(env.home, "flowspace/packs", id);
  await mkdir(dir, { recursive: true });
  await cp(join(root, "packages/flowspace/test/fixtures/packs", id), dir, { recursive: true });
  return dir;
}

function messageLink(a: FlowNode, b: FlowNode, whenIdleB: "hold" | "wake"): MessageLink {
  return {
    id: crypto.randomUUID(), a: { nodeId: a.id, portId: "message" }, b: { nodeId: b.id, portId: "message" },
    direction: "both", enabled: true,
    delivery: { a: { whenBusy: "next-step", whenIdle: "hold" }, b: { whenBusy: "next-step", whenIdle: whenIdleB } },
    limits: { maxHops: 8, perMinute: 20 },
  } as MessageLink;
}

export const cases: Record<string, SmokeCase> = {
  "agent-slots": {
    run: (context) => withHost(context, async (host) => {
      const svc = host.ctx.flowspace, doc = emptyDocument();
      const agent = { ...newNode("agent", 400, 0), task: "Read slot fixture", draft: "Read slot fixture" };
      const identity = { ...newNode("note", 0, 0, "Identity"), text: "SLOT_NATIVE_IDENTITY {{literal}}" };
      const context = { ...newNode("note", 0, 200, "Context"), text: "SLOT_NATIVE_CONTEXT" };
      const inject = { ...newNode("note", 0, 400, "Inject"), text: "SLOT_NATIVE_INJECT" };
      doc.nodes = [identity, context, inject, agent];
      doc.edges = [
        { ...newEdge(identity.id, agent.id, "reference"), slot: "identity" },
        { ...newEdge(context.id, agent.id, "reference"), slot: "context" },
        { ...newEdge(inject.id, agent.id, "reference"), slot: "inject", always: true },
      ];
      await svc.save(doc);
      const { sessionId } = await svc.bind({ nodeId: agent.id });
      const eventCount = async () => { using observed = await host.ctx.sessionQuery.observeSession(sessionId!); return observed.events.length; };
      const before = await eventCount();
      const preview = await svc.agentPromptPreview({ nodeId: agent.id });
      assert.equal(preview.draft, false);
      for (const [slot, text] of [["identity", identity.text], ["context", context.text], ["inject", inject.text]])
        assert.ok(preview.sections.some((section) => section.slot === slot && section.text.includes(text)), slot);
      assert.equal(await eventCount(), before, "preview must not append session events");

      const run = await waitRun(svc, (await svc.start({ kind: "single", nodeIds: [agent.id] })).id, ["completed", "error"]);
      assert.equal(run.state, "completed", JSON.stringify(run));
      assert.deepEqual(run.steps[0].sources.map((source) => source.text), [inject.text]);
      assert.equal(run.steps[0].slotManifest?.length, 2);
      using observed = await host.ctx.sessionQuery.observeSession(sessionId!);
      const system = observed.events.filter((event) => event.type === "system/message").map((event) => JSON.stringify(event.data)).join("\n");
      assert.match(system, /SLOT_NATIVE_IDENTITY/);
      assert.doesNotMatch(system, /SLOT_NATIVE_CONTEXT/);
      assert.ok(observed.events.some((event) => event.type === "user/message" && JSON.stringify(event.data).includes(context.text)));
      return "native first request contains identity/context once, inject remains one source, preview appends no session events";
    }),
  },

  "sandbox-pack": {
    run: (context) => {
      let packDir = "";
      return withHost(context, async (host) => {
        const svc = host.ctx.flowspace, id = "demo.keyword-router", flowType = "demo.keyword-router/route";
        const pack = () => svc.catalog().packs.find((item) => item.id === id);
        assert.equal(pack()?.trustState, "untrusted");
        assert.equal(svc.catalog().nodes.some((node) => node.flowType === flowType), false);
        await svc.trustPack({ packId: id });
        assert.equal(pack()?.trustState, "trusted");
        assert.ok(svc.catalog().nodes.some((node) => node.flowType === flowType));

        const doc = emptyDocument();
        const router = { ...newNode("flow", 400, 0, "Router"), flowType, config: { words: ["urgent", "billing"] }, configVersion: 1 };
        const origin = { ...newNode("agent", 0, 300, "Origin"), task: "urgent item", draft: "urgent item" };
        doc.nodes = [origin, router];
        doc.edges = [newEdge(origin.id, router.id, "continuation")];
        await svc.save(doc);
        const run = await waitRun(svc, (await svc.start({ kind: "global", nodeIds: [] })).id, ["completed", "error"]);
        assert.equal(run.state, "completed", JSON.stringify(run));
        const step = run.steps.find((item) => item.nodeId === router.id)!;
        assert.equal(step.state, "completed");
        assert.ok(step.portOutputs);
        assert.ok(step.routes?.length);

        const revision = svc.catalog().catalogRevision;
        const touch = async (marker: string) => writeFile(join(packDir, "index.ts"), (await readFile(join(packDir, "index.ts"), "utf8")) + "\n// " + marker + "\n");
        await touch("changed");
        await svc.reloadPacks();
        assert.equal(pack()?.trustState, "modified");
        assert.ok(svc.catalog().catalogRevision > revision);
        await svc.trustPack({ packId: id, devMode: true });
        await touch("dev changed");
        await svc.reloadPacks();
        assert.equal(pack()?.trustState, "trusted");
        return "pack discovery is inert, explicit trust enables sandbox execution, changed code revokes trust, dev mode reloads";
      }, async (env) => { packDir = await copyFixturePack(env, "demo.keyword-router"); });
    },
  },

  "pack-tool": {
    run: (context) => withHost(context, async (host) => {
      const svc = host.ctx.flowspace;
      await svc.trustPack({ packId: "tool-spec" });
      const doc = emptyDocument();
      const tool = { ...newNode("flow", 0, 0), flowType: "tool-spec/echo", config: {}, configVersion: 1 };
      const agent = newNode("agent", 400, 0), other = newNode("agent", 800, 0);
      const edge = { ...newEdge(tool.id, agent.id, "reference"), sourcePort: "tool", slot: "tool" as const };
      doc.nodes = [tool, agent, other];
      doc.edges = [edge];
      await svc.save(doc);
      const live = await liveAgent(host, (await svc.bind({ nodeId: agent.id })).sessionId!);
      const otherLive = await liveAgent(host, (await svc.bind({ nodeId: other.id })).sessionId!);
      const toolName = "fs_echo_" + createHash("sha256").update(edge.id).digest("hex").slice(0, 10);
      const registered = host.ctx.tools.get(toolName, live);
      assert.ok(registered);
      assert.equal(host.ctx.tools.get(toolName, otherLive), undefined, "tool must be scoped to the wired Agent");
      assert.equal((await registered.execute({ text: "中文" }, toolCall(live))).content, "echo:中文");

      const unlinked = svc.snapshot().document;
      unlinked.edges = [];
      await svc.save(unlinked);
      await assert.rejects(registered.execute({ text: "denied" }, toolCall(live)));

      const operations = svc.snapshot().document;
      const loadout = newFlowNode("flowspace/loadout", 0, 300);
      const terminal = newFlowNode("flowspace/exec-terminal", 0, 600);
      terminal.config = { ...terminal.config, cwd: host.workspace, program: process.execPath, parameters: [
        { name: "option", source: "fixed", value: "-p" },
        { name: "expression", source: "upstream", value: "" },
      ] };
      const git = newFlowNode("flowspace/exec-git", 0, 900);
      git.config = { ...git.config, cwd: host.workspace, action: "init", parameters: [] };
      const mount = newEdge(loadout.id, agent.id, "reference");
      operations.nodes.push(loadout, terminal, git);
      operations.edges = [mount, ...[terminal, git].map(source => ({
        ...newEdge(source.id, loadout.id, "reference"), targetPort: "ref", slot: "tool" as const,
      }))];
      const executed: Array<{ name: string; isError: boolean; value?: unknown }> = [];
      const stopResults = host.ctx.on("tools/result", (exec, result) => {
        if (exec.name.startsWith("fs_")) executed.push({ name: exec.name, isError: result.isError, value: result.value });
      });
      let approvals = 0;
      const stop = host.ctx.on("approval/request", (request, next) => {
        if (!request.toolName?.startsWith("fs_")) return next();
        approvals++;
        return Promise.resolve("allowed-once" as const);
      }, { prepend: true });
      try {
        await svc.save(operations);
        const service = svc as unknown as { packTools: { tools(id: string): Array<{ name: string; nodeId: string }> } };
        const bindingFor = async (source: FlowNode) => {
          const binding = service.packTools.tools(live.id).find(binding => binding.nodeId === source.id);
          assert.ok(binding);
          assert.match(binding.name, /^fs_[a-zA-Z0-9_]+_[a-f0-9]{10}$/);
          const inspection = await svc.inspectEdgePayload({ edgeId: mount.id });
          assert.equal(inspection.freshness, "live");
          assert.ok(inspection.content.includes(binding.name), "X-Ray uses the registered virtual tool name");
          const definition = host.ctx.tools.get(binding.name, live);
          assert.ok(definition);
          assert.equal(host.ctx.tools.get(binding.name, otherLive), undefined);
          return { binding, definition };
        };
        const result = await bindingFor(terminal), gitTool = await bindingFor(git);
        assert.deepEqual(Object.keys(result.definition.parameters.properties), ["expression"]);
        const next = svc.snapshot().document;
        next.nodes.find(node => node.id === agent.id)!.task = "FLOWSPACE_NAMED_TOOLS " + JSON.stringify([
          { name: result.binding.name, args: { expression: "6 * 7" } }, { name: gitTool.binding.name, args: {} },
        ]);
        await svc.save(next);
        const run = await waitRun(svc, (await svc.start({ kind: "single", nodeIds: [agent.id] })).id, ["completed", "error"], 30_000);
        assert.equal(run.state, "completed", JSON.stringify(run.steps));
        using observed = await host.ctx.sessionQuery.observeSession(live.id);
        const calls = observed.events.filter(event => event.type === "tool/call" && [result.binding.name, gitTool.binding.name].includes(event.data.name));
        assert.deepEqual(calls.map(event => event.data.name), [result.binding.name, gitTool.binding.name]);
        const results = observed.events.filter(event => event.type === "tool/result" && calls.some(call => call.data.callId === event.data.message.source.callId));
        assert.equal(results.length, 2);
        const text = results.map(event => event.data.message.content.filter(block => block.type === "text").map(block => block.text).join(" "));
        assert.match(text[0], /42/);
        assert.doesNotMatch(text.join(" "), /Error:|执行失败|exit code [1-9]/);
        assert.equal(approvals, 2, "each named operation asks once inside its native turn");
        assert.equal(host.ctx.tools.get("flow_execute", live), undefined);
        const readonly = svc.snapshot().document;
        readonly.edges.find(edge => edge.id === mount.id)!.readOnlyOverride = true;
        await svc.save(readonly);
        assert.equal(service.packTools.tools(live.id).some(binding => binding.nodeId === terminal.id || binding.nodeId === git.id), false);
        await assert.rejects(result.definition.execute({ expression: "1" }, toolCall(live)), /引用|变化/);
      } finally { stop(); stopResults(); }
      return "scoped pack and builtin terminal/Git tools share loadout registration, named parameters and one approval; unlink/read-only revokes retained definitions";
    }, (env) => installPack(env, "tool-spec", {
      "pack.json": JSON.stringify({
        protocol: 1, id: "tool-spec", version: "1.0.0", title: "Tool", runtime: "sandbox", entry: "./index.js", permissions: {},
        contributes: { nodes: [{
          flowType: "tool-spec/echo", version: 1, title: "Echo", family: "data", icon: "braces", faces: ["tool"], configSchema: { type: "object" },
          toolSchema: { name: "echo", description: "Echo input", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false } },
          ports: [{ kind: "fixed", id: "tool", role: "reference", direction: "out", dataType: "signal", purpose: "tool" }],
          capabilities: { exposesAgentTool: true, resourceOnly: true },
        }] },
      }),
      "index.js": 'export default {"tool-spec/echo":{tool({args}){return {content:"echo:"+args.text,structured:{ok:true}}}}};',
    })),
  },

  "taint": {
    run: (context) => withHost(context, async (host) => {
      const svc = host.ctx.flowspace, doc = emptyDocument();
      const source = { ...newNode("note", 0, 0, "外部输入"), text: "untrusted result", taint: "untrusted" as const };
      const agent = { ...newNode("agent", 400, 0), task: "Read external context", draft: "Read external context" };
      doc.nodes = [source, agent];
      doc.edges = [{ ...newEdge(source.id, agent.id, "reference"), slot: "context" }];
      await svc.save(doc);
      const { sessionId } = await svc.bind({ nodeId: agent.id });
      await svc.agentPromptPreview({ nodeId: agent.id });
      assert.ok(svc.snapshot().taintedSessionIds.includes(sessionId!));
      const runtime = (svc as unknown as { runtime: { ensure(node: FlowNode, options: object): Promise<unknown> } }).runtime;
      await assert.rejects(runtime.ensure(newNode("agent", 800, 0), { sourceSessionId: sessionId }), /不能通过分叉/);

      const terminal = newFlowNode("flowspace/exec-terminal", 400, 300);
      terminal.config = { ...terminal.config, program: "must-not-execute", parameters: [] };
      const next = svc.snapshot().document;
      next.nodes = [source, terminal];
      next.edges = [newEdge(source.id, terminal.id, "reference")];
      await svc.save(next);
      const run = await waitRun(svc, (await svc.start({ kind: "single", nodeIds: [terminal.id] })).id, ["waiting", "error"], 10_000);
      assert.equal(run.steps[0].state, "awaiting");
      assert.equal(run.steps[0].executionApproval?.reason, "tainted");
      assert.ok(svc.snapshot().taintedSessionIds.includes(sessionId!), "unbinding keeps the taint");
      return "tainted context marks the native session, controlled fork rejects, direct terminal awaits confirmation";
    }),
  },

  "message-tool": {
    run: (context) => withHost(context, async (host) => {
      const svc = host.ctx.flowspace, doc = emptyDocument();
      const a = newNode("agent", 0, 0, "Sender"), b = newNode("agent", 500, 0, "Receiver");
      const link = messageLink(a, b, "wake");
      doc.nodes = [a, b];
      doc.settings.automaticTriggers = true;
      doc.messageLinks = [link];
      await svc.save(doc);
      const boundA = await svc.bind({ nodeId: a.id }), boundB = await svc.bind({ nodeId: b.id });
      await svc.setMessageGrant({ linkId: link.id, nodeId: b.id, allowWake: true });
      const sender = await liveAgent(host, boundA.sessionId!);
      const tool = host.ctx.tools.get("message_send", sender);
      assert.ok(tool);
      const request = { to: b.id, text: "Independent message fixture" }, callId = crypto.randomUUID();
      const sent = await tool.execute(request, toolCall(sender, callId)) as { id: string };
      assert.ok(sent.id);
      assert.equal((await tool.execute(request, toolCall(sender, callId)) as { id: string }).id, sent.id, "same call ID is idempotent");

      const history = await until(() => svc.messageHistory({ linkId: link.id }), (value) => value.messages[0]?.state === "delivered", 20_000);
      assert.equal(history.messages.length, 1);
      assert.equal(history.messages[0].state, "delivered");
      assert.equal(svc.snapshot().runs.length, 0, "message turns are not workflow runs");
      await (await liveAgent(host, boundB.sessionId!)).whenIdle();
      using observed = await host.ctx.sessionQuery.observeSession(boundB.sessionId!);
      assert.equal(observed.events.filter((event) => event.type === "user/message" && event.data.source.kind === "flowspace-message" &&
        (event.data.source as { messageId?: string }).messageId === sent.id).length, 1);
      return "message tool delivers once, a duplicate call returns the same record, the message turn creates no run";
    }),
  },

  "message-adapter": {
    stages: 2,
    run: async (context) => {
      const restored = process.env.FLOWSPACE_SMOKE_STAGE === "1";
      return withHost(context, async (host) => {
        const svc = host.ctx.flowspace, fixture = join(host.home, "message-fixture.json");
        if (restored) {
          const saved = JSON.parse(await readFile(fixture, "utf8"));
          const adapter = new DshAgentAdapter(host.ctx, () => saved.node);
          assert.equal(await adapter.confirm(saved.envelope, { sessionId: saved.node.sessionId }), "delivered");
          return "custom message source stays readable after a cold Host restart";
        }
        const doc = emptyDocument();
        doc.nodes = [newNode("agent", 0, 0, "Message endpoint")];
        await svc.save(doc);
        const node = await svc.bind({ nodeId: doc.nodes[0].id });
        const envelope = {
          id: "message-" + crypto.randomUUID(), linkId: "link", seq: 1, from: { nodeId: "sender", portId: "message" }, to: { nodeId: node.id, portId: "message" },
          parts: [{ type: "text", text: "Adapter fixture" }], hop: 0, state: "pending", attempts: 0, createdAt: Date.now(), updatedAt: Date.now(),
        } as never;
        const adapter = new DshAgentAdapter(host.ctx, (id) => svc.snapshot().document.nodes.find((item) => item.id === id));
        const result = await adapter.deliver(envelope, { node, delivery: { whenBusy: "next-step", whenIdle: "wake" }, allowWake: true,
          rendered: "Adapter fixture", signal: new AbortController().signal } as never);
        assert.equal(result.status, "accepted");
        const agent = await liveAgent(host, node.sessionId!);
        await agent.whenIdle();
        assert.equal(await adapter.confirm(envelope, { sessionId: node.sessionId! }), "delivered");

        let discarded = false;
        const off = host.ctx.on("agent/inbox/discarded", ({ message }) => { if (message.id === "withdraw-probe") discarded = true; });
        agent.inject({ id: "withdraw-probe", role: "user", content: [{ type: "text", text: "held probe" }],
          source: { kind: "flowspace-message", form: "relay", messageId: "withdraw-probe", linkId: "link", fromNodeId: "sender", hop: 0 } } as never);
        assert.equal(await adapter.withdraw({ ...(envelope as object), id: "withdraw-probe" } as never, { sessionId: node.sessionId! }), true);
        assert.equal(discarded, true);
        off();
        await writeFile(fixture, JSON.stringify({ node, envelope }));
        return "custom source logs messageId, confirmation observes consumption, withdraw discards the held message";
      });
    },
  },

  "loadout": {
    run: (context) => withHost(context, async (host) => {
      const svc = host.ctx.flowspace, doc = emptyDocument();
      const agent = { ...newNode("agent", 600, 0), task: "Reply to loadout fixture", draft: "Reply to loadout fixture" };
      const skill = { ...newNode("note", 0, 0, "Careful research"), text: "---\nname: careful-research\ndescription: Check sources before replying\n---\nUse reliable evidence." };
      const identity = { ...newNode("note", 0, 200), text: "LOADOUT_NATIVE_IDENTITY" };
      const loadout = newFlowNode("flowspace/loadout", 300, 0), check = newFlowNode("flowspace/code", 300, 300);
      check.config = { ...check.config, source: "()=>false" };
      doc.nodes = [agent, skill, identity, loadout, check];
      doc.edges = [
        { ...newEdge(skill.id, loadout.id, "reference"), slot: "skill" },
        { ...newEdge(identity.id, loadout.id, "reference"), slot: "identity" },
        newEdge(loadout.id, agent.id, "reference"),
        { ...newEdge(check.id, agent.id, "reference"), sourcePort: "check", slot: "check" },
      ];
      await svc.save(doc);
      const { sessionId } = await svc.bind({ nodeId: agent.id });
      const live = await liveAgent(host, sessionId!);
      const skills = live.ctx.get("skills");
      assert.ok(skills);
      assert.ok((await skills.list({ scope: live })).some((item) => item.description === "Check sources before replying"));
      assert.ok((await svc.agentPromptPreview({ nodeId: agent.id })).sections.some((section) => section.text.includes(identity.text)));

      const runId = (await svc.start({ kind: "single", nodeIds: [agent.id] })).id;
      const waiting = await waitRun(svc, runId, ["waiting", "completed", "error"], 30_000);
      assert.equal(waiting.state, "waiting", JSON.stringify(waiting));
      assert.equal(waiting.steps.length, 1);
      const step = waiting.steps[0];
      assert.equal(step.state, "awaiting");
      assert.equal(step.human?.humanOnly, true);
      assert.deepEqual(step.human?.options, ["proceed", "retry-check"]);
      assert.equal(step.checkLimitReached, true);
      assert.deepEqual(step.checks?.map(check => check.round), [1, 2]);
      await live.whenIdle();
      await svc.answerHuman({ runId, stepId: step.id, option: "retry-check" });
      const retried = await waitRun(svc, runId, ["waiting", "completed", "error"], 30_000);
      assert.equal(retried.state, "waiting", JSON.stringify(retried));
      assert.equal(retried.steps.length, 1);
      assert.equal(retried.steps[0].id, step.id);
      assert.equal(retried.steps[0].state, "awaiting");
      assert.equal(retried.steps[0].human?.humanOnly, true);
      assert.equal(retried.steps[0].checkRetries, 1);
      assert.deepEqual(retried.steps[0].checks?.map(check => check.round), [1, 2, 3]);
      await live.whenIdle();
      using observed = await host.ctx.sessionQuery.observeSession(sessionId!);
      assert.equal(observed.events.filter((event) => event.type === "turn/start").length, 2);
      assert.equal(observed.events.filter((event) => event.type === "user/message" && event.data.source.kind === "flowspace-check").length, 2);
      await svc.answerHuman({ runId, stepId: step.id, option: "proceed" });
      const completed = await waitRun(svc, runId, ["completed", "error"]);
      assert.equal(completed.state, "completed", JSON.stringify(completed));
      assert.equal(completed.steps.length, 1);
      assert.equal(completed.steps[0].id, step.id);
      assert.equal(completed.steps[0].state, "completed");
      assert.equal(svc.snapshot().runs.length, 1);
      return "loadout scoped skill/identity; failed checks await a human at two rounds, retry-check steers one idle turn in the same step, and proceed completes";
    }),
  },

  "webhook-trigger": {
    run: (context) => withHost(context, async (host) => {
      const svc = host.ctx.flowspace;
      await svc.trustPack({ packId: "event-spec" });
      const doc = emptyDocument();
      const trigger = { ...newNode("flow", 0, 0), flowType: "event-spec/source", config: {}, configVersion: 1, trigger: { enabled: true } };
      const agent = { ...newNode("agent", 400, 0), task: "Summarize event", draft: "Summarize event" };
      doc.nodes = [trigger, agent];
      doc.edges = [newEdge(trigger.id, agent.id, "continuation")];
      doc.settings.automaticTriggers = false;
      await svc.save(doc);
      const hook = await svc.triggerWebhook({ nodeId: trigger.id });
      assert.ok(hook.url.includes("/api/flowspace/webhooks/"));
      assert.ok(!JSON.stringify(svc.snapshot()).includes(hook.url.split("/").at(-1)!), "token stays out of snapshots");

      const post = () => fetch(hook.url, { method: "POST", headers: { "x-event-id": "first" }, body: "{}" });
      assert.equal((await post()).status, 202);
      assert.equal((await post()).status, 202);
      const queued = () => svc.snapshot().triggers.find((item) => item.id === trigger.id)?.queuedCount;
      assert.equal(svc.snapshot().runs.length, 0);
      assert.equal(queued(), 1, "duplicate event IDs queue once");
      assert.equal((await svc.sampleTrigger({ nodeId: trigger.id }))?.text, "sample data");
      assert.equal(svc.snapshot().runs.length, 0);

      const next = svc.snapshot().document;
      next.settings.automaticTriggers = true;
      await svc.save(next);
      const run = await until(() => svc.snapshot().runs[0], (value) => value?.state === "completed", 20_000);
      assert.equal(run?.state, "completed");
      assert.equal(svc.snapshot().runs.length, 1);
      assert.equal(queued(), 0);
      assert.equal(run.steps[1].sources[0].taint, "untrusted");
      return "private webhook persists once while automatic triggers are off, drains once when enabled, propagates taint";
    }, (env) => installPack(env, "event-spec", {
      "pack.json": JSON.stringify({
        protocol: 1, id: "event-spec", version: "1.0.0", title: "Event", runtime: "sandbox", entry: "./index.js", permissions: { webhook: true },
        contributes: { nodes: [{
          flowType: "event-spec/source", version: 1, title: "Webhook", family: "trigger", icon: "bolt", faces: ["webhook", "sample"], configSchema: { type: "object" },
          ports: [{ kind: "fixed", id: "out", role: "continuation", direction: "out", dataType: "text" }],
          capabilities: { resourceOnly: true, emitsTriggerTokens: true },
        }] },
      }),
      "index.js": 'export default {"event-spec/source":{webhook({request}){return {events:[{id:request.headers["x-event-id"],summary:"event",outputs:{out:"event data"}}]}},sample(){return {id:"sample",summary:"preview",outputs:{out:"sample data"}}}}};',
    })),
  },

  "python-pack": {
    run: (context) => {
      const python = spawnSync("python", ["-c", "import sys; print(sys.version_info >= (3, 10))"], { encoding: "utf8", windowsHide: true });
      if (python.status !== 0 || python.stdout.trim() !== "True") throw new SmokeSkip("Python 3.10+ is not on PATH");
      let workspace = "";
      return withHost(context, async (host) => {
        const svc = host.ctx.flowspace;
        await svc.trustPack({ packId: "py-csv" });
        const doc = emptyDocument();
        const start = newFlowNode("flowspace/trigger", 0, 0);
        const file = { ...newNode("file", 0, 260), cwd: workspace, selectedItems: ["中文数据.csv"] };
        const filter = { ...newNode("flow", 450, 0, "CSV过滤"), flowType: "py-csv/filter", configVersion: 1, config: { threshold: 0.8 }, cwd: workspace };
        doc.nodes = [start, file, filter];
        doc.edges = [newEdge(start.id, filter.id, "continuation"), { ...newEdge(file.id, filter.id, "reference"), targetPort: "csv_file" }];
        await svc.save(doc);
        const run = await waitRun(svc, (await svc.launchTrigger({ nodeId: start.id })).id, ["completed", "error"], 90_000);
        assert.equal(run.state, "completed", JSON.stringify(run));
        const step = run.steps.find((item) => item.nodeId === filter.id)!;
        assert.equal(step.state, "completed", step.error);
        const outputs = step.portOutputs as Record<string, { taint?: string; content: { items?: { value: unknown }[]; value?: { kind?: string } } }>;
        assert.deepEqual(outputs.out.content.items?.map((item) => item.value), ["one", "two"]);
        assert.equal(outputs.handle.content.value?.kind, "handle");
        assert.equal(outputs.out.taint, "untrusted", "process output is untrusted by default");
        return "Python pack runs sample 5 with a real Chinese CSV, emits typed outputs and a handle, untrusted by default";
      }, async (env) => {
        workspace = env.workspace;
        await copyFixturePack(env, "py-csv");
        await writeFile(join(env.workspace, "中文数据.csv"), "one\n\ntwo\n");
      });
    },
  },

  "process-messages": {
    run: (context) => withHost(context, async (host) => {
      const svc = host.ctx.flowspace;
      await svc.trustPack({ packId: "resident-spec" });
      const doc = emptyDocument();
      const peer = { ...newNode("flow", 0, 0), flowType: "resident-spec/peer", config: {}, configVersion: 1 };
      const agent = newNode("agent", 500, 0);
      const link = messageLink(peer, agent, "hold");
      doc.nodes = [peer, agent];
      doc.settings.automaticTriggers = true;
      doc.messageLinks = [link];
      await svc.save(doc);
      await svc.bind({ nodeId: agent.id });
      const history = await until(() => svc.messageHistory({ linkId: link.id }), (value) => value.messages.length > 0, 15_000);
      assert.equal(history.messages.length, 1);
      assert.equal(history.messages[0].parts[0].text, "resident 主动消息");
      assert.equal(history.messages[0].taint, "untrusted");

      const next = svc.snapshot().document;
      next.messageLinks = [];
      await svc.save(next);
      const after = await until(() => svc.messageHistory({ linkId: link.id }), (value) => value.messages[0]?.state === "cancelled", 5_000);
      assert.equal(after.messages[0].state, "cancelled");
      return "trusted Node process opens a resident message session, sends on its own, unlink cancels pending delivery";
    }, (env) => installPack(env, "resident-spec", {
      "pack.json": JSON.stringify({
        protocol: 1, id: "resident-spec", version: "1.0.0", title: "Resident", runtime: "node", entry: "./index.js", permissions: {},
        contributes: { nodes: [{
          flowType: "resident-spec/peer", version: 1, title: "Process peer", family: "data", icon: "chat", faces: ["message"],
          configSchema: { type: "object" }, ports: [], messagePort: { send: true, receive: true }, capabilities: { resourceOnly: true },
        }] },
      }),
      "index.js": 'export default {"resident-spec/peer":{message(){return {status:"accepted"}},async messageOpen(req,ctx){await ctx.messages.send({to:req.peers[0].nodeId,parts:[{type:"text",text:"resident 主动消息"}],clientMessageId:"once"})},messageClose(){}}};',
    })),
  },
};
