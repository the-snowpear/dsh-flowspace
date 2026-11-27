import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import { emptyDocument, newControlAgentNode, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { AgentSlotService, type AgentSlotDependencies } from "../src/host/agentSlots.ts";
import { OperatorService } from "../src/host/operatorService.ts";
import { createHostState } from "../src/host/state.ts";
import type { FlowspaceRun, RunStep } from "../src/types.ts";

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

test("Step 2 the final allowed check round immediately reaches the cap and never steers an extra model response", async t => {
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

test("Step 2 retry native turns continue the FlowSpace step's persisted round count and gain exactly the authorized extra round", async t => {
  const f = checksFixture(t, { count: 2 });
  const retried = await f.service.checkTurn(f.node, f.agent, { ...f.context, turn: 2, completedRounds: 2, extraRounds: 1 });
  assert.deepEqual(retried.checks.map(check => check.round), [3, 3]);
  assert.equal(retried.limitReached, true); assert.equal(f.messages.length, 0);
  assert.deepEqual(await f.service.checkTurn(f.node, f.agent, { ...f.context, turn: 3, completedRounds: 3, extraRounds: 1 }), { checks: [], limitReached: true });
  assert.deepEqual(f.rounds, [3, 3]);
});

test("Step 2 fresh Host check state can resume persisted rounds and same-turn snapshots cannot reset its counter", async t => {
  const f = checksFixture(t);
  const resumed = await f.service.checkTurn(f.node, f.agent, { ...f.context, turn: 9, completedRounds: 2, extraRounds: 2 });
  assert.equal(resumed.checks[0].round, 3); assert.equal(resumed.limitReached, false); assert.equal(f.messages.length, 1);
  const final = await f.service.checkTurn(f.node, f.agent, { ...f.context, turn: 9, completedRounds: 0, extraRounds: 2 });
  assert.equal(final.checks[0].round, 4); assert.equal(final.limitReached, true); assert.equal(f.messages.length, 1);
  assert.deepEqual(f.rounds, [3, 4]);
});

test("Step 2 extra rounds extend the configured five-round ceiling and a last-round success does not request human handling", async t => {
  const f = checksFixture(t, { maximum: 5, check: async () => ({ ok: true }) });
  const result = await f.service.checkTurn(f.node, f.agent, { ...f.context, completedRounds: 5, extraRounds: 1 });
  assert.equal(result.checks[0].round, 6); assert.equal(result.checks[0].ok, true);
  assert.equal(result.limitReached, false); assert.equal(f.messages.length, 0);
});

test("Step 2 final-round checker errors remain visible and tainted feedback is marked without steering", async t => {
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

for (const flag of ["humanOnly", "checkLimitReached"] as const) test("Step 2 operators cannot answer an Agent check gate marked " + flag, async t => {
  const f = operatorFixture();
  if (flag === "humanOnly") f.step.human!.humanOnly = true; else f.step.checkLimitReached = true;
  let answers = 0;
  const service = new OperatorService({ state: f.state,
    ctx: { tools: { register: () => () => {} }, logger: { warn() {} } } as never,
    scheduler: { answerHuman: async () => { answers++; } } as never, triggers: {} as never, publish() {},
  });
  t.after(() => service.dispose());
  await assert.rejects(() => service.answer({ runId: f.run.id, stepId: f.step.id, option: "proceed", rationale: "Release the workflow" }, f.actor.sessionId!), /用户亲自回答/);
  assert.equal(answers, 0); assert.equal(f.step.state, "awaiting"); assert.equal(f.step.human!.proposal, undefined);
  const pending = await service.pendingList({ kind: "human" }, f.actor.sessionId!) as { items: Array<{ stepId: string; delegatable: boolean; effectivePolicy: string }> };
  assert.deepEqual(pending.items.map(item => [item.stepId, item.delegatable, item.effectivePolicy]), [[f.step.id, false, "human-only"]]);
});

test("Step 2 a human-only check flag added during native approval is enforced before agent answer submission", async t => {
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
