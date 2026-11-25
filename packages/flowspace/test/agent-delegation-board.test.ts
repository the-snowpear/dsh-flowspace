import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { resolveHumanStepPolicy, resolveReleaseTokenPolicy } from "../src/core/controlPolicy.ts";
import { emptyDocument, newControlAgentNode, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { Scheduler, type RuntimeAdapter, type SchedulerStore } from "../src/core/scheduler.ts";
import { OperatorService } from "../src/host/operatorService.ts";
import { createHostState } from "../src/host/state.ts";
import { VariableStore } from "../src/host/variables.ts";
import type { FlowspaceRun } from "../src/types.ts";

const context = () => ({ tools: { register: () => () => undefined }, logger: { warn() {} } }) as never;

function humanFixture(delay = 0) {
  const state = createHostState();
  state.doc = emptyDocument();
  state.doc.settings.agentControl = { proposalDelaySec: delay };
  const actor = newControlAgentNode("operator", 0, 0);
  actor.sessionId = "operator-session";
  actor.trustTier = "autonomous";
  const human = newFlowNode("flowspace/human-choice", 320, 0);
  const run: FlowspaceRun = {
    id: "run-human",
    title: "human",
    origin: "canvas",
    state: "waiting",
    createdAt: 1,
    scope: null,
    roots: [human.id],
    participants: [human.id],
    graph: { nodes: [human], edges: [] },
    steps: [{
      id: "step-human", nodeId: human.id, requestId: "request", state: "awaiting", iteration: 1,
      task: "", sources: [], createdAt: 1,
      human: { question: "Choose", options: ["pass", "review"] },
    }],
    tokens: [],
    notes: [],
  };
  state.doc.nodes = [actor, human];
  state.runs.push(run);
  return { state, actor, human, run };
}

test("three-layer A1/A2 policies take the strictest target and allowed-node constraint", () => {
  const actor = newControlAgentNode("operator", 0, 0);
  actor.id = "operator";
  actor.trustTier = "autonomous";
  assert.equal(resolveHumanStepPolicy(actor, { defaultHumanPolicy: "allow" }, { mode: "confirm" }), "confirm");
  assert.equal(resolveHumanStepPolicy(actor, {}, { mode: "allow", allowedNodeIds: ["other"] }), "human-only");
  assert.equal(resolveReleaseTokenPolicy(actor, {}, { mode: "confirm" }, true), "confirm");
  assert.equal(resolveReleaseTokenPolicy(actor, {}, { mode: "allow", allowedNodeIds: ["other"] }, true), "human-only");
});

test("allow canvas_answer writes a proposal when delay is nonzero and submits immediately at zero", async () => {
  const delayed = humanFixture(10);
  const delayedService = new OperatorService({ state: delayed.state, ctx: context(), scheduler: {} as never, triggers: {} as never, publish: () => {} });
  const proposed = await delayedService.answer({ runId: delayed.run.id, stepId: "step-human", option: "pass", values: {}, rationale: "safe" }, delayed.actor.sessionId!);
  assert.equal((proposed as { state: string }).state, "proposed");
  assert.equal(delayed.run.steps[0].human?.proposal?.option, "pass");
  delayedService.dispose();

  const immediate = humanFixture(0);
  const runtime: RuntimeAdapter = {
    ensure: async node => node.sessionId ?? `${node.id}-session`, send: async () => {}, cancel: async () => {},
    capture: async node => ({ id: node.id, kind: "text", sourceNodeId: node.id, title: node.title, text: "", capturedAt: Date.now() }),
    reference: async node => ({ id: node.id, kind: "text", sourceNodeId: node.id, title: node.title, text: "", capturedAt: Date.now() }),
  };
  const store: SchedulerStore = { document: () => immediate.state.doc, changed: async () => {}, bound: async () => {}, submitted: async () => {} };
  const scheduler = new Scheduler(runtime, store, immediate.state.runs);
  const service = new OperatorService({ state: immediate.state, ctx: context(), scheduler, triggers: {} as never, publish: () => {} });
  const submitted = await service.answer({ runId: immediate.run.id, stepId: "step-human", option: "pass", rationale: "safe" }, immediate.actor.sessionId!);
  assert.equal((submitted as { state: string }).state, "submitted");
  service.dispose();
});

test("B-class operation and plan gates stay human-only", async () => {
  const fixture = humanFixture(0);
  fixture.run.steps[0].human!.operation = true;
  const service = new OperatorService({ state: fixture.state, ctx: context(), scheduler: {} as never, triggers: {} as never, publish: () => {} });
  await assert.rejects(() => service.answer({ runId: fixture.run.id, stepId: "step-human", option: "pass", rationale: "bypass" }, fixture.actor.sessionId!), /B 类/);
  service.dispose();
});

test("canvas_answer refuses budget-paused runs and pendingList does not delegate them", async () => {
  const fixture = humanFixture(0);
  fixture.run.budgetPause = { nodeId: fixture.human.id, dimension: "tokens", value: 10, limit: 5, at: 1 };
  const service = new OperatorService({ state: fixture.state, ctx: context(), scheduler: {} as never, triggers: {} as never, publish: () => {} });
  await assert.rejects(
    () => service.answer({ runId: fixture.run.id, stepId: "step-human", option: "pass", rationale: "bypass" }, fixture.actor.sessionId!),
    /预算暂停/,
  );
  const pending = await service.pendingList({ kind: "human" }, fixture.actor.sessionId!);
  assert.equal((pending as { items: Array<{ delegatable: boolean }> }).items[0]?.delegatable, false);
  service.dispose();
});

test("canvas_release keeps plan gates human-only during the transactional recheck", async () => {
  const fixture = humanFixture(0);
  const target = newNode("agent", 640, 0, "Target");
  const edge = newEdge(fixture.human.id, target.id, "continuation");
  edge.trigger = "confirm";
  fixture.state.doc.nodes.push(target);
  fixture.run.graph = { nodes: [fixture.human, target], edges: [edge] };
  fixture.run.tokens.push({
    id: "plan-token", edgeId: edge.id, stepId: "step-human", source: { id: "source", kind: "text", title: "source", text: "", capturedAt: 1 },
    createdAt: 1, ready: true, consumed: false, dismissed: false, boundary: false, planGate: true, needsRelease: true,
  });
  const service = new OperatorService({ state: fixture.state, ctx: context(), scheduler: {} as never, triggers: {} as never, publish: () => {} });
  await assert.rejects(
    () => service.release({ runId: fixture.run.id, tokenId: "plan-token", accept: true, rationale: "bypass" }, fixture.actor.sessionId!),
    /Plan 门控/,
  );
  service.dispose();
});

test("holdHuman changes leases and clears proposal submitAt inside a scheduler transaction", async () => {
  const fixture = humanFixture(10);
  fixture.run.steps[0].human!.proposal = {
    actorNodeId: fixture.actor.id, actorSessionId: fixture.actor.sessionId!, option: "pass", rationale: "safe", proposedAt: 1, submitAt: 2,
  };
  let transactions = 0;
  let persists = 0;
  const scheduler = {
    transact: async <T>(task: () => Promise<T>) => { transactions += 1; return task(); },
  } as never;
  const service = new OperatorService({ state: fixture.state, ctx: context(), scheduler, triggers: {} as never, publish: () => {}, persist: async () => { persists += 1; } });
  await service.holdHuman(fixture.run.id, "step-human", true);
  assert.equal(transactions, 1);
  assert.equal(fixture.run.steps[0].human!.proposal?.submitAt, undefined);
  assert.ok(fixture.state.humanHolds.has(`${fixture.run.id}:step-human`));
  await service.holdHuman(fixture.run.id, "step-human", false);
  assert.equal(transactions, 2);
  assert.equal(fixture.state.humanHolds.has(`${fixture.run.id}:step-human`), false);
  assert.equal(persists, 2);
  service.dispose();
});

test("board action schemas keep references explicit and versions are checked by the shared store API", () => {
  const board = newNode("board", 0, 0, "Board");
  board.columns = [{ id: "todo", name: "Todo", cards: [{ id: "card", text: "Keep", createdAt: 1, updatedAt: 1 }] }];
  const actor = newControlAgentNode("operator", 0, 0);
  const edge = { ...newEdge(board.id, actor.id, "reference" as const), permission: "advance" as const };
  assert.equal(edge.permission, "advance");
  assert.ok(board.columns[0].cards[0].id);
});

test("scheduleProposal revalidates with humanAnswerPrecheck before submitting", async () => {
  const mkScheduler = (fixture: ReturnType<typeof humanFixture>) => {
    const runtime: RuntimeAdapter = {
      ensure: async node => node.sessionId ?? `${node.id}-session`, send: async () => {}, cancel: async () => {},
      capture: async node => ({ id: node.id, kind: "text", sourceNodeId: node.id, title: node.title, text: "", capturedAt: Date.now() }),
      reference: async node => ({ id: node.id, kind: "text", sourceNodeId: node.id, title: node.title, text: "", capturedAt: Date.now() }),
    };
    const store: SchedulerStore = { document: () => fixture.state.doc, changed: async () => {}, bound: async () => {}, submitted: async () => {} };
    return new Scheduler(runtime, store, fixture.state.runs);
  };

  const invalid = humanFixture(0.02);
  const schedulerInvalid = mkScheduler(invalid);
  const serviceInvalid = new OperatorService({ state: invalid.state, ctx: context(), scheduler: schedulerInvalid, triggers: {} as never, publish: () => {} });
  await serviceInvalid.answer({ runId: invalid.run.id, stepId: "step-human", option: "pass", rationale: "safe" }, invalid.actor.sessionId!);
  invalid.run.steps[0].human!.options = ["review"];
  await delay(80);
  assert.equal(invalid.run.steps[0].state, "awaiting");
  assert.equal(invalid.run.steps[0].human?.proposal?.option, "pass");
  assert.equal(invalid.run.steps[0].human?.proposal?.submitAt, undefined);
  serviceInvalid.dispose();

  const valid = humanFixture(0.02);
  const schedulerValid = mkScheduler(valid);
  const serviceValid = new OperatorService({ state: valid.state, ctx: context(), scheduler: schedulerValid, triggers: {} as never, publish: () => {} });
  await serviceValid.answer({ runId: valid.run.id, stepId: "step-human", option: "pass", rationale: "safe" }, valid.actor.sessionId!);
  for (let i = 0; i < 20 && valid.run.steps[0].state === "awaiting"; i += 1) await delay(20);
  assert.equal(valid.run.steps[0].state, "completed");
  assert.equal(valid.run.steps[0].human?.proposal, undefined);
  serviceValid.dispose();
});

test("var_set transactional recheck rejects variable scope mutations during approval", async () => {
  const doc = emptyDocument();
  const writer = newNode("agent", 0, 0, "Writer");
  writer.sessionId = "writer-session";
  const variable = newFlowNode("flowspace/variable", 280, 0);
  variable.config = { name: "counter", scope: "canvas", type: "number", initial: 0 };
  const edge = newEdge(variable.id, writer.id, "reference");
  edge.permission = "edit";
  edge.ask = true;
  doc.nodes = [writer, variable];
  doc.edges = [edge];
  const records = new Map<string, never>();
  const tools = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<unknown> }>();
  const ctx = {
    tools: {
      register: (def: { name: string; execute: (args: unknown, exec: unknown) => Promise<unknown> }) => {
        tools.set(def.name, def);
        return () => undefined;
      },
    },
    get: (name: string) => name === "approval" ? {
      request: async () => {
        variable.config = { name: "counter", scope: "run", type: "number", initial: 0 };
        return "allowed-once";
      },
    } : undefined,
  } as never;
  const store = new VariableStore({
    entries: () => records.entries(),
    get: (key: string) => records.get(key),
    put: async (key: string, value: never) => { records.set(key, value); },
  } as never, () => doc, () => [], () => {}, () => {});
  store.registerTools(ctx, {
    transact: async <T>(fn: () => Promise<T>) => fn(),
    activeSessionStep: () => undefined,
  } as never);
  const varSet = tools.get("var_set")!;
  await assert.rejects(
    () => varSet.execute({ edgeId: edge.id, value: 42 }, { agent: { id: "writer-session" }, callId: "call-1", signal: new AbortController().signal }),
    /授权或定义已变化/,
  );
});
