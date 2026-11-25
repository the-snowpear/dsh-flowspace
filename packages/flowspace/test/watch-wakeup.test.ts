import assert from "node:assert/strict";
import test from "node:test";
import { emptyDocument, newControlAgentNode, newNode } from "../src/core/document.ts";
import { resolveEffectivePolicy } from "../src/core/controlPolicy.ts";
import { Scheduler, type RuntimeAdapter, type SchedulerStore } from "../src/core/scheduler.ts";
import { hasDurableWait } from "../src/core/schedulerTokens.ts";
import { WatchService } from "../src/host/watchService.ts";
import { createHostState } from "../src/host/state.ts";
import type { FlowspaceRun, RunStep } from "../src/types.ts";

function fixture() {
  const state = createHostState();
  const actor = newControlAgentNode("operator", 0, 0);
  actor.sessionId = "actor-session";
  actor.trustTier = "autonomous";
  const targetNode = newNode("agent", 280, 0, "target");
  targetNode.sessionId = "target-session";
  state.doc = { ...emptyDocument(), nodes: [actor, targetNode], edges: [] };
  const sent: RunStep[] = [];
  let persistCount = 0;
  const runtime: RuntimeAdapter = {
    ensure: async (node) => node.sessionId ?? `${node.id}-session`,
    send: async (step) => sent.push(structuredClone(step)),
    cancel: async () => {},
    capture: async (node, mode, seq = 1, output = "output") => ({ id: `${node.id}:${seq}`, kind: mode, sourceNodeId: node.id, sourceSessionId: node.sessionId, seq, title: node.title, text: output, capturedAt: Date.now() }),
    reference: async (node) => ({ id: node.id, kind: "text", sourceNodeId: node.id, title: node.title, text: node.text, capturedAt: Date.now() }),
  };
  const store: SchedulerStore = {
    document: () => state.doc,
    changed: async () => {},
    bound: async (id, sessionId) => { state.doc.nodes.find((node) => node.id === id)!.sessionId = sessionId; },
    submitted: async () => {},
  };
  const scheduler = new Scheduler(runtime, store, state.runs);
  const ctx = { logger: { warn: () => {} } } as never;
  const watches = new WatchService({ state, scheduler, runtime, ctx, publish: () => {}, persist: async () => { persistCount += 1; } });
  const policy = resolveEffectivePolicy(actor, state.doc.settings.agentControl);
  return { state, actor, targetNode, scheduler, watches, policy, sent, runtime, persistCount: () => persistCount };
}

function run(id: string, nodeId: string, state: FlowspaceRun["state"] = "waiting"): FlowspaceRun {
  return {
    id,
    title: id,
    origin: "canvas",
    state,
    stateSeq: 0,
    createdAt: Date.now(),
    scope: null,
    roots: [nodeId],
    participants: [nodeId],
    graph: { nodes: [], edges: [] },
    steps: [],
    tokens: [],
    notes: [],
  };
}

test("terminal watch uses level matching and does not park an already finished target", async () => {
  const f = fixture();
  f.state.runs.push(run("target-run", f.targetNode.id, "completed"));
  const result = await f.watches.register({ runIds: ["target-run"], idempotencyKey: "done" }, f.actor, f.policy, new Set(f.state.doc.nodes.map((node) => node.id)));
  assert.equal((result as { alreadyMatched?: boolean }).alreadyMatched, true);
  assert.equal(f.state.runs.find((item) => item.watchOnly)?.steps.some((step) => step.state === "awaiting"), false);
});

test("failed watch registration validates before creating a watch-only run", async () => {
  const f = fixture();
  await assert.rejects(
    () => f.watches.register({ runIds: ["missing-run"] }, f.actor, f.policy, new Set(f.state.doc.nodes.map((node) => node.id))),
    /目标运行不存在/,
  );
  assert.equal(f.state.runs.some((run) => run.watchOnly), false);
});

test("edge watch ignores current pending work and wakes once when a new pending key arrives", async () => {
  const f = fixture();
  const target = run("target-run", f.targetNode.id);
  target.steps.push({ id: "human-1", nodeId: f.targetNode.id, requestId: "r1", state: "awaiting", iteration: 1, task: "", sources: [], createdAt: Date.now(), human: { question: "?", options: [] } });
  target.stateSeq = 1;
  f.state.runs.push(target);
  const first = await f.watches.register({ runIds: [target.id], edgeEvents: ["human_waiting"] }, f.actor, f.policy, new Set(f.state.doc.nodes.map((node) => node.id)));
  assert.equal((first as { alreadyMatched?: boolean }).alreadyMatched, undefined);
  const watchId = (first as { watchId: string }).watchId;
  target.steps.push({ id: "human-2", nodeId: f.targetNode.id, requestId: "r2", state: "awaiting", iteration: 1, task: "", sources: [], createdAt: Date.now(), output: "<unsafe>", human: { question: "?", options: [] } });
  target.stateSeq = 2;
  f.watches.onRunsChanged();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(f.state.watches.find((watch) => watch.id === watchId)?.state, "triggered");
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].requestId, /^watch:/);
});

test("awaiting watch is busy and repeated start is rejected", async () => {
  const f = fixture();
  f.state.runs.push(run("target-run", f.targetNode.id));
  await f.watches.register({ runIds: ["target-run"] }, f.actor, f.policy, new Set(f.state.doc.nodes.map((node) => node.id)));
  const holder = f.state.runs.find((item) => item.watchOnly)!;
  assert.equal(f.scheduler.busy().has(f.actor.id), true);
  await assert.rejects(() => f.scheduler.start({ kind: "single", nodeIds: [f.actor.id] }));
  assert.equal(holder.state, "waiting");
});

test("wakeup allocation clears the prior turn and records request history", async () => {
  const f = fixture();
  const target = run("target-run", f.targetNode.id);
  f.state.runs.push(target);
  const holder = await f.scheduler.createWatchOnly(f.actor.sessionId!, f.actor.id, 1);
  const watchResult = await f.watches.register({ runIds: ["target-run"], edgeEvents: ["human_waiting"] }, f.actor, f.policy, new Set(f.state.doc.nodes.map((node) => node.id)));
  const watch = f.state.watches.find((item) => item.id === (watchResult as { watchId: string }).watchId)!;
  holder.step.state = "awaiting";
  holder.step.turn = 1;
  target.steps.push({ id: "human", nodeId: f.targetNode.id, requestId: "human", state: "awaiting", iteration: 1, task: "", sources: [], createdAt: Date.now(), human: { question: "?", options: [] } });
  target.stateSeq = 1;
  f.watches.onRunsChanged();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(holder.step.turn, undefined);
  assert.equal(holder.step.requestHistory?.length, 1);
  assert.match(holder.step.requestId, /^watch:/);
});

test("wakeup context escapes XML and caps each snapshot summary at 2000 characters", async () => {
  const f = fixture();
  const target = run("target-run", f.targetNode.id);
  target.steps.push({ id: "human-1", nodeId: f.targetNode.id, requestId: "r1", state: "awaiting", iteration: 1, task: "", sources: [], createdAt: Date.now(), output: `${"x".repeat(2500)}<unsafe>`, human: { question: "?", options: [] } });
  target.stateSeq = 1;
  f.state.runs.push(target);
  const registered = await f.watches.register({ runIds: [target.id], edgeEvents: ["human_waiting"] }, f.actor, f.policy, new Set(f.state.doc.nodes.map((node) => node.id)));
  target.steps.push({ id: "human-2", nodeId: f.targetNode.id, requestId: "r2", state: "awaiting", iteration: 1, task: "", sources: [], createdAt: Date.now(), output: "<unsafe>", human: { question: "?", options: [] } });
  target.stateSeq = 2;
  f.watches.onRunsChanged();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const task = f.sent[0]?.task ?? "";
  assert.match(task, /<canvas-watch-wakeup watchId="watch:/);
  assert.match(task, /&lt;unsafe&gt;/);
  assert.doesNotMatch(task, /x{2000}/);
  assert.match(task, /attempt="1"/);
  assert.equal(f.state.watches.find((watch) => watch.id === (registered as { watchId: string }).watchId)?.deliveryAttempt, 1);
});

test("failed native delivery keeps the pending wakeup durable for retry", async () => {
  const f = fixture();
  f.runtime.send = async () => { throw new Error("native send failed"); };
  const target = run("target-run", f.targetNode.id);
  f.state.runs.push(target);
  const registered = await f.watches.register({ runIds: [target.id], edgeEvents: ["human_waiting"] }, f.actor, f.policy, new Set(f.state.doc.nodes.map((node) => node.id)));
  const holder = f.state.runs.find((item) => item.watchOnly)!;
  target.steps.push({ id: "human", nodeId: f.targetNode.id, requestId: "human", state: "awaiting", iteration: 1, task: "", sources: [], createdAt: Date.now(), human: { question: "?", options: [] } });
  target.stateSeq = 1;
  f.watches.onRunsChanged();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const watch = f.state.watches.find((item) => item.id === (registered as { watchId: string }).watchId)!;
  const step = holder.steps[0];
  assert.equal(step.watching?.pendingWakeup?.watchId, watch.id);
  assert.equal(watch.deliveryAttempt, 1);
  assert.ok(f.persistCount() > 0);
});

test("turn/start confirmation clears only the matching pending wakeup", async () => {
  const f = fixture();
  const target = run("target-run", f.targetNode.id);
  f.state.runs.push(target);
  const holder = await f.scheduler.createWatchOnly(f.actor.sessionId!, f.actor.id, 1);
  const registered = await f.watches.register({ runIds: [target.id], edgeEvents: ["human_waiting"] }, f.actor, f.policy, new Set(f.state.doc.nodes.map((node) => node.id)));
  target.steps.push({ id: "human", nodeId: f.targetNode.id, requestId: "human", state: "awaiting", iteration: 1, task: "", sources: [], createdAt: Date.now(), human: { question: "?", options: [] } });
  target.stateSeq = 1;
  f.watches.onRunsChanged();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const step = holder.step;
  const requestId = step.requestId;
  assert.ok(step.watching?.pendingWakeup);
  await f.scheduler.onTurnStart(f.actor.sessionId!, 2, requestId);
  assert.equal(step.watching?.pendingWakeup, undefined);
  assert.equal(step.watching?.resumeRequired, false);
  assert.equal(step.turnStartedRequestId, requestId);
  assert.equal(f.state.watches.find((watch) => watch.id === (registered as { watchId: string }).watchId)?.deliveryAttempt, 1);
});

test("recovery parks a queued pending wakeup and exposes manual resume", async () => {
  const f = fixture();
  const target = run("target-run", f.targetNode.id);
  f.state.runs.push(target);
  const holder = await f.scheduler.createWatchOnly(f.actor.sessionId!, f.actor.id);
  const registered = await f.watches.register({ runIds: [target.id] }, f.actor, f.policy, new Set(f.state.doc.nodes.map((node) => node.id)));
  const watch = f.state.watches.find((item) => item.id === (registered as { watchId: string }).watchId)!;
  watch.state = "triggered";
  holder.run.state = "running";
  holder.step.state = "queued";
  holder.step.requestId = "watch:crash:a1";
  holder.step.watching!.pendingWakeup = { watchId: watch.id, reason: "matched", payload: JSON.stringify({ snapshot: [] }) };
  await f.scheduler.recover();
  assert.equal(holder.step.state, "awaiting");
  assert.equal(holder.run.state, "waiting");
  assert.equal(holder.step.watching?.resumeRequired, true);
});

test("paused runs retain pending wakeups without requesting automatic resume", async () => {
  const f = fixture();
  const target = run("target-run", f.targetNode.id);
  f.state.runs.push(target);
  await f.watches.register({ runIds: [target.id], edgeEvents: ["human_waiting"] }, f.actor, f.policy, new Set(f.state.doc.nodes.map((node) => node.id)));
  const holder = f.state.runs.find((item) => item.watchOnly)!;
  holder.state = "paused";
  target.steps.push({ id: "human", nodeId: f.targetNode.id, requestId: "human", state: "awaiting", iteration: 1, task: "", sources: [], createdAt: Date.now(), human: { question: "?", options: [] } });
  target.stateSeq = 1;
  f.watches.onRunsChanged();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(holder.steps[0].watching?.pendingWakeup);
  assert.equal(holder.steps[0].watching?.resumeRequired, undefined);
  assert.equal(f.sent.length, 0);
});

test("all-mode watches accept a mixed terminal and edge completion", async () => {
  const f = fixture();
  const first = run("first", f.targetNode.id, "completed");
  const second = run("second", f.targetNode.id);
  second.steps.push({ id: "old", nodeId: f.targetNode.id, requestId: "old", state: "awaiting", iteration: 1, task: "", sources: [], createdAt: Date.now(), human: { question: "?", options: [] } });
  second.stateSeq = 1;
  f.state.runs.push(first, second);
  const registered = await f.watches.register({ runIds: [first.id, second.id], mode: "all", edgeEvents: ["human_waiting"] }, f.actor, f.policy, new Set(f.state.doc.nodes.map((node) => node.id)));
  second.steps.push({ id: "new", nodeId: f.targetNode.id, requestId: "new", state: "awaiting", iteration: 1, task: "", sources: [], createdAt: Date.now(), human: { question: "?", options: [] } });
  second.stateSeq = 2;
  f.watches.onRunsChanged();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(f.state.watches.find((watch) => watch.id === (registered as { watchId: string }).watchId)?.state, "triggered");
});

test("max wakeups expire all related watches and fail the watching step", async () => {
  const f = fixture();
  const target = run("target-run", f.targetNode.id);
  f.state.runs.push(target);
  const holder = await f.scheduler.createWatchOnly(f.actor.sessionId!, f.actor.id);
  const registered = await f.watches.register({ runIds: [target.id] }, f.actor, f.policy, new Set(f.state.doc.nodes.map((node) => node.id)));
  const watch = f.state.watches.find((item) => item.id === (registered as { watchId: string }).watchId)!;
  holder.step.watching!.wakeups = holder.step.watching!.maxWakeups;
  await f.scheduler.transact(() => (f.watches as unknown as { triggerWakeup: (watch: unknown, reason: string, payload: string) => Promise<void> }).triggerWakeup(watch, "matched", "{}"));
  assert.equal(watch.state, "expired");
  assert.equal(holder.step.state, "error");
  assert.match(holder.step.error ?? "", /达到单步最大唤醒次数上限/);
});

test("cancel clears pending wakeup and leaves a side-turn step for Scheduler.finish", async () => {
  const f = fixture();
  const target = run("target-run", f.targetNode.id);
  f.state.runs.push(target);
  const holder = await f.scheduler.createWatchOnly(f.actor.sessionId!, f.actor.id);
  await f.watches.register({ runIds: [target.id] }, f.actor, f.policy, new Set(f.state.doc.nodes.map((node) => node.id)));
  const watch = f.state.watches[0];
  holder.step.sideTurns = [9];
  holder.step.watching!.pendingWakeup = { watchId: watch.id, reason: "matched", payload: "{}" };
  holder.step.watching!.resumeRequired = true;
  watch.state = "triggered";
  await f.watches.cancel({ watchId: watch.id }, f.actor, f.policy, new Set(f.state.doc.nodes.map((node) => node.id)));
  assert.equal(holder.step.state, "awaiting");
  assert.equal(holder.step.watching?.pendingWakeup, undefined);
  assert.equal(holder.step.watching?.resumeRequired, undefined);
});

test("resumePending skips a wakeup that requires explicit manual recovery", async () => {
  const f = fixture();
  const target = run("target-run", f.targetNode.id);
  f.state.runs.push(target);
  const holder = await f.scheduler.createWatchOnly(f.actor.sessionId!, f.actor.id);
  const registered = await f.watches.register({ runIds: [target.id] }, f.actor, f.policy, new Set(f.state.doc.nodes.map((node) => node.id)));
  const watch = f.state.watches.find((item) => item.id === (registered as { watchId: string }).watchId)!;
  watch.state = "triggered";
  holder.step.state = "awaiting";
  holder.step.watching!.pendingWakeup = { watchId: watch.id, reason: "matched", payload: "{}" };
  holder.step.watching!.resumeRequired = true;
  await f.watches.resumePending(holder.run);
  assert.equal(f.sent.length, 0);
  assert.ok(holder.step.watching?.pendingWakeup);
});

test("manual resume clears resumeRequired only after durable allocation", async () => {
  const f = fixture();
  const target = run("target-run", f.targetNode.id);
  f.state.runs.push(target);
  const holder = await f.scheduler.createWatchOnly(f.actor.sessionId!, f.actor.id);
  const registered = await f.watches.register({ runIds: [target.id] }, f.actor, f.policy, new Set(f.state.doc.nodes.map((node) => node.id)));
  const watch = f.state.watches.find((item) => item.id === (registered as { watchId: string }).watchId)!;
  watch.state = "triggered";
  holder.step.watching!.pendingWakeup = { watchId: watch.id, reason: "matched", payload: "{}" };
  holder.step.watching!.resumeRequired = true;
  await f.watches.resumeWatchedStep(holder.run.id, holder.step.id);
  assert.equal(holder.step.watching?.resumeRequired, false);
  assert.equal(watch.deliveryAttempt, 1);
  assert.equal(f.sent.length, 1);
});

test("deadlock traversal includes a triggered watch with pending delivery", async () => {
  const f = fixture();
  const watcher = await f.scheduler.createWatchOnly(f.actor.sessionId!, f.actor.id);
  const target = run("target-run", f.targetNode.id);
  f.state.runs.push(target);
  const existing = { id: "triggered-watch", watcherRunId: target.id, watcherStepId: "target-step", watcherNodeId: f.targetNode.id, watcherSessionId: "target-session", targetRunIds: [watcher.run.id], mode: "any" as const, terminalEvents: [], edgeEvents: [], cursors: {}, state: "triggered" as const, createdAt: 1, deadlineAt: Date.now() + 1000, deliveryAttempt: 1 };
  target.steps.push({ id: "target-step", nodeId: f.targetNode.id, requestId: "request", state: "awaiting", iteration: 1, task: "", sources: [], createdAt: 1, watching: { watchIds: [], targetRunIds: [watcher.run.id], summary: "", wakeups: 0, maxWakeups: 1, pendingWakeup: { watchId: existing.id, reason: "matched", payload: "{}" } } });
  f.state.watches.push(existing);
  assert.equal((f.watches as unknown as { deadlock: (id: string, ids: string[]) => boolean }).deadlock(watcher.run.id, [target.id]), true);
});

test("pending watch wakeups count as durable waits", async () => {
  const f = fixture();
  const holder = await f.scheduler.createWatchOnly(f.actor.sessionId!, f.actor.id);
  holder.step.watching!.pendingWakeup = { watchId: "watch:pending", reason: "matched", payload: "{}" };
  assert.equal(hasDurableWait(holder.run), true);
});

test("cancelling the last awaiting watch completes a step without side turns", async () => {
  const f = fixture();
  const target = run("target-run", f.targetNode.id);
  f.state.runs.push(target);
  const holder = await f.scheduler.createWatchOnly(f.actor.sessionId!, f.actor.id);
  const registered = await f.watches.register({ runIds: [target.id] }, f.actor, f.policy, new Set(f.state.doc.nodes.map((node) => node.id)));
  const watch = f.state.watches.find((item) => item.id === (registered as { watchId: string }).watchId)!;
  await f.watches.cancel({ watchId: watch.id }, f.actor, f.policy, new Set(f.state.doc.nodes.map((node) => node.id)));
  assert.equal(holder.step.state, "completed");
  assert.ok(holder.step.endedAt);
});

test("cleanupStep cancels active, ready_to_wake, triggered and timed-out watches and clears pending wakeups", async () => {
  const f = fixture();
  const holder = await f.scheduler.createWatchOnly(f.actor.sessionId!, f.actor.id);
  const base = { watcherRunId: holder.run.id, watcherStepId: holder.step.id, watcherNodeId: f.actor.id, watcherSessionId: f.actor.sessionId!, targetRunIds: [], mode: "any" as const, terminalEvents: [], edgeEvents: [], cursors: {}, createdAt: 1, deadlineAt: Date.now() + 60_000, deliveryAttempt: 1 };
  const active = { ...base, id: "watch:active", state: "active" as const };
  const readyToWake = { ...base, id: "watch:ready", state: "ready_to_wake" as const };
  const triggered = { ...base, id: "watch:triggered", state: "triggered" as const };
  const timeout = { ...base, id: "watch:timeout", state: "timeout" as const };
  f.state.watches.push(active, readyToWake, triggered, timeout);
  (f.watches as unknown as { schedule: (watch: typeof active) => void }).schedule(active);
  holder.step.watching!.watchIds = [active.id, readyToWake.id, triggered.id, timeout.id];
  holder.step.watching!.pendingWakeup = { watchId: triggered.id, reason: "matched", payload: "{}" };
  holder.step.watching!.resumeRequired = true;
  await f.watches.cleanupStep(holder.run, holder.step);
  assert.equal(active.state, "cancelled");
  assert.equal(readyToWake.state, "cancelled");
  assert.equal(triggered.state, "cancelled");
  assert.equal(timeout.state, "cancelled");
  assert.equal((f.watches as unknown as { timers: Map<string, unknown> }).timers.size, 0);
  assert.deepEqual(holder.step.watching?.watchIds, []);
  assert.equal(holder.step.watching?.pendingWakeup, undefined);
  assert.equal(holder.step.watching?.resumeRequired, undefined);
});

test("register leaves a running watcher step for finishStep to park", async () => {
  const f = fixture();
  const target = run("target-run", f.targetNode.id);
  f.state.runs.push(target);
  const holder = await f.scheduler.createWatchOnly(f.actor.sessionId!, f.actor.id);
  holder.step.state = "running";
  holder.run.state = "running";
  await f.watches.register({ runIds: [target.id] }, f.actor, f.policy, new Set(f.state.doc.nodes.map((node) => node.id)));
  assert.equal(holder.step.state, "running");
});

test("recovery rebuilds timeout payloads from the current target snapshot", async () => {
  const f = fixture();
  const target = run("target-run", f.targetNode.id);
  target.steps.push({ id: "output", nodeId: f.targetNode.id, requestId: "output", state: "completed", iteration: 1, task: "", sources: [], createdAt: 1, output: "x".repeat(2500), endedAt: 2 });
  f.state.runs.push(target);
  const registered = await f.watches.register({ runIds: [target.id], timeoutSec: 1 }, f.actor, f.policy, new Set(f.state.doc.nodes.map((node) => node.id)));
  const watch = f.state.watches.find((item) => item.id === (registered as { watchId: string }).watchId)!;
  watch.deadlineAt = Date.now() - 1;
  await f.watches.recover();
  assert.equal(watch.state, "timeout");
  assert.ok((watch.triggerPayload ?? "").includes("snapshot"));
  assert.doesNotMatch(watch.triggerPayload ?? "", /x{2000}/);
});
