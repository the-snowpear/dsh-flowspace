import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import type { NodeExecutor } from "../src/core/nodes/types.ts";
import { AgentSlotService } from "../src/host/agentSlots.ts";
import { HostCatalog } from "../src/host/catalog.ts";
import { PackService } from "../src/host/packs/packService.ts";
import { PackTrustStore } from "../src/host/packs/trustStore.ts";
import type { RunStep } from "../src/types.ts";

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

test("Step 0: a check exception is recorded and steers correction instead of silently accepting", async t => {
  const f = checks(t, async () => { throw new Error("checker unavailable"); });
  const result = await f.service.checkTurn(f.node, f.agent, { turn: 1, output: f.output, signal: new AbortController().signal });
  assert.equal(result.checks[0].ok, false);
  assert.equal(result.checks[0].error, "checker unavailable");
  assert.equal(f.messages.length, 1);
  assert.match(JSON.stringify(f.messages[0]), /checker unavailable/);
});

test("Step 0: a timed-out check aborts its work, records failure and steers the current turn", async t => {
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

test("Step 0: failed pack execution consumes its per-call taint record", async t => {
  const directory = await mkdtemp(join(tmpdir(), "flowspace-wire-step0-"));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = directory;
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    await rm(directory, { recursive: true, force: true });
  });
  const folder = join(directory, "flowspace/packs/step0-cleanup");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "pack.json"), JSON.stringify({ protocol: 1, id: "step0-cleanup", version: "1.0.0", title: "Cleanup",
    runtime: "sandbox", entry: "./index.js", permissions: { llm: true }, contributes: { nodes: [{ flowType: "step0-cleanup/run",
      version: 1, title: "Run", family: "data", icon: "data", faces: ["run"], configSchema: { type: "object" }, capabilities: {},
      ports: [{ kind: "fixed", id: "out", role: "continuation", direction: "out", dataType: "text" }] }] } }));
  await writeFile(join(folder, "index.js"), 'export default {"step0-cleanup/run":{async run(_req,ctx){await ctx.llm.complete({userText:"fail"});return {outputs:{out:"unreachable"}}}}};');
  const records = new Map(), executors = new Map<string, NodeExecutor>(), tainted = new Set<string>();
  const catalog = new HostCatalog(() => {});
  const service = new PackService({ trust: new PackTrustStore({ get: key => records.get(key), put: async (key, value) => { records.set(key, value); }, entries: () => records.entries() }),
    catalog, workspaceRoots: () => [], subprocess: () => undefined,
    values: { hydrate: async source => source, freeze: async source => source },
    register: (type, executor) => { executors.set(type, executor); return () => executors.delete(type); },
    capability: (_pack, _nodeId, _runId, callId) => async () => { tainted.add(callId); throw new Error("tainted capability failed"); },
    tainted: callId => tainted.delete(callId), log: () => {} });
  t.after(async () => { await service.dispose(); catalog.dispose(); });
  await service.start();
  await service.trust("step0-cleanup");
  const node = newFlowNode("step0-cleanup/run", 0, 0);
  const step: RunStep = { id: "tainted-call", nodeId: node.id, requestId: "request", iteration: 1, task: "", sources: [], state: "running", createdAt: 1 };
  await assert.rejects(executors.get(node.flowType!)!(node, step, new AbortController().signal), /tainted capability failed/);
  assert.equal(tainted.size, 0);
});
