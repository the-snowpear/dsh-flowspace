import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../packages/flowspace/src/core/document.ts";
import { createFanoutPair } from "../packages/flowspace/src/core/fanout.ts";
import { findBoardCard } from "../packages/flowspace/src/core/board.ts";
import { DshAgentAdapter } from "../packages/flowspace/src/host/messages/dshAgentAdapter.ts";
import type { FlowNode } from "../packages/flowspace/src/types.ts";
import { liveAgent, messageLink, requests, toolCall, until, waitRun, type Host } from "./smoke-host.ts";

const { z } = createRequire(new URL("../packages/flowspace/package.json", import.meta.url))("zod");

async function webhook(host: Host) {
  const svc = host.ctx.flowspace,
    before = svc.snapshot().runs.length;
  const id = "demo.keyword-router",
    flowType = "demo.keyword-router/route";
  const pack = () => svc.catalog().packs.find((item) => item.id === id);
  assert.equal(pack()?.trustState, "untrusted");
  assert.equal(
    svc.catalog().nodes.some((node) => node.flowType === flowType),
    false,
  );
  await svc.trustPack({ packId: id });
  assert.equal(pack()?.trustState, "trusted");
  assert.ok(svc.catalog().nodes.some((node) => node.flowType === flowType));
  await svc.trustPack({ packId: "event-spec" });
  const doc = emptyDocument();
  const trigger = {
    ...newNode("flow", 0, 0),
    flowType: "event-spec/source",
    config: {},
    configVersion: 1,
    trigger: { enabled: true },
  };
  const agent = { ...newNode("agent", 400, 0), instruction: "Summarize event", draft: "Summarize event" };
  const router = { ...newNode("flow", 800, 0), flowType, configVersion: 1, config: { words: ["event"] } };
  doc.nodes = [trigger, agent, router];
  doc.edges = [newEdge(trigger.id, agent.id, "continuation"), newEdge(agent.id, router.id, "continuation")];
  doc.settings.automaticTriggers = false;
  await svc.save(doc);
  const hook = await svc.triggerWebhook({ nodeId: trigger.id });
  assert.ok(hook.url.includes("/api/flowspace/webhooks/"));
  assert.ok(!JSON.stringify(svc.snapshot()).includes(hook.url.split("/").at(-1)!), "token stays out of snapshots");

  const post = () => fetch(hook.url, { method: "POST", headers: { "x-event-id": "first" }, body: "{}" });
  assert.equal((await post()).status, 202);
  assert.equal((await post()).status, 202);
  const queued = () => svc.snapshot().triggers.find((item) => item.id === trigger.id)?.queuedCount;
  assert.equal(svc.snapshot().runs.length, before);
  assert.equal(queued(), 1, "duplicate event IDs queue once");
  assert.equal((await svc.sampleTrigger({ nodeId: trigger.id }))?.text, "sample data");
  assert.equal(svc.snapshot().runs.length, before);

  const next = svc.snapshot().document;
  next.settings.automaticTriggers = true;
  await svc.save(next);
  const run = await until(
    () => svc.snapshot().runs.find((row) => row.triggerId === trigger.id),
    (value) => value?.state === "completed",
    20_000,
  );
  assert.equal(run?.state, "completed");
  assert.equal(svc.snapshot().runs.length, before + 1);
  assert.equal(queued(), 0);
  assert.equal(run.steps[1].sources[0].taint, "untrusted");
  const step = run.steps.find((s) => s.nodeId === router.id)!;
  assert.equal(step.state, "completed");
  assert.ok(step.portOutputs && step.routes?.length);
  const packDir = join(host.home, "flowspace/packs", id);
  const entry = join(packDir, "index.ts");
  await writeFile(entry, (await readFile(entry, "utf8")) + "\n// changed fixture\n");
  await svc.reloadPacks();
  assert.equal(pack()?.trustState, "modified");
  assert.ok(!svc.catalog().nodes.some((node) => node.flowType === flowType));
}

function installSlots(doc: ReturnType<typeof emptyDocument>, agent: FlowNode) {
  const skill = {
    ...newNode("note", 0, 0, "Careful research"),
    text: "---\nname: careful-research\ndescription: Check sources before replying\n---\nUse reliable evidence.",
  };
  const identity = { ...newNode("note", 0, 200), text: "LOADOUT_NATIVE_IDENTITY" };
  const loadout = newFlowNode("flowspace/loadout", 300, 0),
    check = newFlowNode("flowspace/condition", 300, 300);
  const context = { ...newNode("note", 0, 400), text: "NATIVE_CONTEXT_SECTION" };
  doc.nodes.push(skill, identity, context, loadout, check);
  doc.edges.push(
    { ...newEdge(skill.id, loadout.id, "reference"), slot: "skill" },
    { ...newEdge(identity.id, loadout.id, "reference"), slot: "identity" },
    newEdge(loadout.id, agent.id, "reference"),
    { ...newEdge(context.id, agent.id, "reference"), slot: "context" },
    { ...newEdge(check.id, agent.id, "reference"), sourcePort: "check", slot: "check" },
  );
  return { identityText: identity.text, contextText: context.text, checkId: check.id };
}
async function previewSlots(host: Host, agent: FlowNode, identityText: string) {
  const svc = host.ctx.flowspace;
  const { sessionId } = await svc.bind({ nodeId: agent.id });
  const live = await liveAgent(host, sessionId!);
  const skills = live.ctx.get("skills");
  assert.ok(skills);
  assert.ok((await skills.list({ scope: live })).some((item) => item.description === "Check sources before replying"));
  const eventCount = async () => {
    using log = await host.ctx.sessionQuery.observeSession(sessionId!);
    return log.events.length;
  };
  const before = await eventCount();
  assert.ok(
    (await svc.agentPromptPreview({ nodeId: agent.id })).sections.some((section) => section.text.includes(identityText)),
  );

  assert.equal(await eventCount(), before);
  return live;
}
async function releaseCheck(
  host: Host,
  runId: string,
  nodeId: string,
  live: Awaited<ReturnType<typeof liveAgent>>,
  identityText: string,
  contextText: string,
) {
  const svc = host.ctx.flowspace,
    sessionId = live.id;
  const read = () =>
    svc
      .snapshot()
      .runs.find((r) => r.id === runId)
      ?.steps.find((step) => step.nodeId === nodeId);
  const step = await until(read, (step) => step?.state === "awaiting" && step.human?.humanOnly === true);
  assert.equal(step.state, "awaiting");
  assert.equal(step.human?.humanOnly, true);
  assert.deepEqual(step.human?.options, ["proceed", "retry-check"]);
  assert.equal(step.checkLimitReached, true);
  assert.deepEqual(
    step.checks?.map((check) => check.round),
    [1, 2],
  );
  await live.whenIdle();
  await svc.answerHuman({ runId, stepId: step.id, option: "retry-check" });
  const retried = await until(
    () => read(),
    (s) => s?.state === "awaiting" && s.checkRetries === 1 && s.checks?.length === 3,
  );
  assert.equal(retried.id, step.id);
  assert.equal(retried.state, "awaiting");
  assert.equal(retried.human?.humanOnly, true);
  assert.equal(retried.checkRetries, 1);
  assert.deepEqual(
    retried.checks?.map((check) => check.round),
    [1, 2, 3],
  );
  await live.whenIdle();
  using observed = await host.ctx.sessionQuery.observeSession(sessionId!);
  assert.equal(observed.events.filter((event) => event.type === "turn/start").length, 2);
  assert.ok(observed.events.some((e) => e.type === "system/message" && JSON.stringify(e.data).includes(identityText)));
  assert.ok(observed.events.some((e) => e.type === "user/message" && JSON.stringify(e.data).includes(contextText)));
  assert.equal(
    observed.events.filter((event) => event.type === "user/message" && event.data.source.kind === "flowspace-check").length,
    2,
  );
  await svc.answerHuman({ runId, stepId: step.id, option: "proceed" });
}

async function taint(host: Host) {
  const svc = host.ctx.flowspace,
    doc = emptyDocument();
  const source = { ...newNode("note", 0, 0, "外部输入"), text: "untrusted result", taint: "untrusted" as const };
  const agent = { ...newNode("agent", 400, 0), instruction: "Read external context", draft: "Read external context" };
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
  const run = await waitRun(
    svc,
    (await svc.start({ kind: "single", nodeIds: [terminal.id] })).id,
    ["waiting", "error"],
    10_000,
  );
  assert.equal(run.steps[0].state, "awaiting");
  assert.equal(run.steps[0].executionApproval?.reason, "tainted");
  assert.ok(svc.snapshot().taintedSessionIds.includes(sessionId!), "unbinding keeps the taint");
}

async function messages(host: Host) {
  const svc = host.ctx.flowspace,
    doc = emptyDocument();
  const a = newNode("agent", 0, 0, "Sender"),
    b = newNode("agent", 500, 0, "Receiver");
  const before = svc.snapshot().runs.length;
  const link = messageLink(a, b, "wake");
  doc.nodes = [a, b];
  doc.settings.automaticTriggers = true;
  doc.messageLinks = [link];
  await svc.save(doc);
  const boundA = await svc.bind({ nodeId: a.id }),
    boundB = await svc.bind({ nodeId: b.id });
  await svc.setMessageGrant({ linkId: link.id, nodeId: b.id, allowWake: true });
  const sender = await liveAgent(host, boundA.sessionId!);
  const tool = host.ctx.tools.get("message_send", sender);
  assert.ok(tool);
  const request = { to: b.id, text: "Independent message fixture" },
    callId = crypto.randomUUID();
  const sent = (await tool.execute(request, toolCall(sender, callId))) as { id: string };
  assert.ok(sent.id);
  assert.equal(
    ((await tool.execute(request, toolCall(sender, callId))) as { id: string }).id,
    sent.id,
    "same call ID is idempotent",
  );

  const history = await until(
    () => svc.messageHistory({ linkId: link.id }),
    (value) => value.messages[0]?.state === "delivered",
    20_000,
  );
  assert.equal(history.messages.length, 1);
  assert.equal(history.messages[0].state, "delivered");
  assert.equal(svc.snapshot().runs.length, before, "message turns are not workflow runs");
  await (await liveAgent(host, boundB.sessionId!)).whenIdle();
  using observed = await host.ctx.sessionQuery.observeSession(boundB.sessionId!);
  assert.equal(
    observed.events.filter(
      (event) =>
        event.type === "user/message" &&
        event.data.source.kind === "flowspace-message" &&
        (event.data.source as { messageId?: string }).messageId === sent.id,
    ).length,
    1,
  );
  const node = boundB,
    envelope = history.messages[0];
  const adapter = new DshAgentAdapter(host.ctx, () => node);
  const agent = await liveAgent(host, node.sessionId!);
  let discarded = false;
  const off = host.ctx.on("agent/inbox/discarded", ({ message }) => {
    if (message.id === "withdraw-probe") discarded = true;
  });
  agent.inject({
    id: "withdraw-probe",
    role: "user",
    content: [{ type: "text", text: "held probe" }],
    source: {
      kind: "flowspace-message",
      form: "relay",
      messageId: "withdraw-probe",
      linkId: "link",
      fromNodeId: "sender",
      hop: 0,
    },
  } as never);
  assert.equal(
    await adapter.withdraw({ ...(envelope as object), id: "withdraw-probe" } as never, { sessionId: node.sessionId! }),
    true,
  );
  assert.equal(discarded, true);
  off();
  return { node, envelope };
}

async function nativeTools(host: Host) {
  const { ctx, workspace } = host,
    svc = ctx.flowspace,
    doc = emptyDocument();
  const agent = { ...newNode("agent", 500, 0), cwd: workspace };
  const kit = newFlowNode("flowspace/loadout", 200, 0);
  const terminal = newFlowNode("flowspace/exec-terminal", 0, 0),
    git = newFlowNode("flowspace/exec-git", 0, 200);
  terminal.config = {
    ...terminal.config,
    cwd: workspace,
    program: process.execPath,
    parameters: [
      { name: "option", source: "fixed", value: "-p" },
      { name: "expression", source: "upstream", value: "" },
    ],
  };
  git.config = { ...git.config, cwd: workspace, action: "init", parameters: [] };
  const board = {
    ...newNode("board", 0, 400),
    columns: [
      {
        id: "todo",
        name: "Todo",
        cards: [
          { id: "one", text: "One" },
          { id: "two", text: "Two" },
        ],
      },
      { id: "review", name: "Review", cards: [] },
    ],
  };
  const grant = {
    ...newEdge(board.id, agent.id, "reference"),
    permission: "advance" as const,
    sourceItemKey: "one",
    ask: true,
  };
  const counter = newFlowNode("flowspace/variable", 0, 600),
    increment = newFlowNode("flowspace/assign", 200, 600);
  counter.config = { name: "counter", type: "number", scope: "canvas", initial: "2" };
  increment.config = { name: "counter", operation: "increment", value: "3", inputValue: false };
  const flowType = "fixture/smoke-emission",
    sink = { ...newNode("flow", 800, 0), flowType, configVersion: 1, config: {} };
  const unregister = svc.registerNodeKind(
    {
      flowType,
      version: 1,
      family: "data",
      titleKey: "flow_node",
      descKey: "flow_node",
      icon: "braces",
      configSchema: z.object({}),
      defaultConfig: {},
      size: { compact: [256, 96], full: [312, 200] },
      capabilities: { acceptsStream: true },
      quickCreate: { canvas: false },
      experimental: true,
      ports: () => [{ id: "in", role: "continuation", direction: "in", dataType: "list" }],
    },
    async (_node, step) => ({ route: "out", output: step.sources[0].text, source: step.sources[0] }),
  );
  const mount = newEdge(kit.id, agent.id, "reference");
  doc.nodes = [agent, kit, terminal, git, board, counter, increment, sink];
  doc.edges = [
    grant,
    mount,
    newEdge(counter.id, agent.id, "reference"),
    newEdge(increment.id, agent.id, "continuation"),
    newEdge(agent.id, sink.id, "continuation"),
    ...[terminal, git].map((n) => ({ ...newEdge(n.id, kit.id, "reference"), targetPort: "ref", slot: "tool" as const })),
  ];
  const team = await installTeamBranches(host, doc);
  const approvals: string[] = [];
  const stop = ctx.on(
    "approval/request",
    (request, next) => {
      if (request.toolName !== "board_write" && !request.toolName?.startsWith("fs_")) return next();
      approvals.push(request.toolName);
      return Promise.resolve("allowed-once" as const);
    },
    { prepend: true },
  );
  try {
    await svc.save(doc);
    const id = (await svc.bind({ nodeId: agent.id })).sessionId!,
      live = await liveAgent(host, id);
    const bindings = svc.packTools.tools(id);
    const terminalName = bindings.find((b) => b.nodeId === terminal.id)!.name,
      gitName = bindings.find((b) => b.nodeId === git.id)!.name;
    const term = ctx.tools.get(terminalName, live)!,
      read = ctx.tools.get("board_read", live)!,
      write = ctx.tools.get("board_write", live)!;
    assert.deepEqual(Object.keys(term.parameters.properties), ["expression"]);
    const { entries } = await read.execute({ edgeId: grant.id }, toolCall(live));
    assert.deepEqual(
      entries.map((row) => row.id),
      ["one"],
    );
    const move = {
      edgeId: grant.id,
      expectedVersion: entries[0].version,
      action: "move",
      itemId: "one",
      columnId: "review",
    };
    await assert.rejects(write.execute({ ...move, itemId: "two" }, toolCall(live)));
    const actions = [
      { name: terminalName, args: { expression: "6 * 7" } },
      { name: gitName, args: {} },
      { name: "board_write", args: move },
      { name: "flow_emit", args: { items: ["first", { nested: [null, 2] }] } },
    ];
    const next = svc.snapshot().document;
    next.nodes.find((n) => n.id === agent.id)!.instruction =
      "FLOWSPACE_SMOKE_TOOLS " + JSON.stringify(actions) + "\ncounter={{var.counter}}";
    await svc.save(next);
    const run = await waitRun(
      svc,
      (await svc.start({ kind: "single", nodeIds: [increment.id, ...team.roots] })).id,
      ["completed", "error"],
      45_000,
    );
    assert.equal(run.state, "completed", JSON.stringify(run.steps.map((s) => s.error)));
    await team.verify(run);
    const step = run.steps.find((s) => s.nodeId === agent.id)!;
    assert.match(step.task, /counter=5/);
    assert.equal(step.variables?.[0].version, 1);
    await svc.writeVariable({ id: counter.id, expectedVersion: 1, value: 21 });
    await assert.rejects(svc.writeVariable({ id: counter.id, expectedVersion: 1, value: 22 }), /版本冲突/);
    assert.equal(
      svc
        .snapshot()
        .runs.find((r) => r.id === run.id)!
        .steps.find((s) => s.id === step.id)!.variables?.[0].value,
      5,
    );
    using log = await ctx.sessionQuery.observeSession(id);
    const names = actions.map((a) => a.name),
      calls = log.events.filter((e) => e.type === "tool/call" && names.includes(e.data.name));
    assert.deepEqual(
      calls.map((e) => e.data.name),
      names,
    );
    const results = log.events.filter(
      (e) => e.type === "tool/result" && calls.some((c) => c.data.callId === e.data.message.source.callId),
    );
    assert.equal(results.length, 4);
    assert.match(JSON.stringify(results[0].data.message.content), /42/);
    assert.doesNotMatch(JSON.stringify(results.map((e) => e.data.message.content)), /Error:|执行失败|exit code [1-9]/);
    assert.deepEqual(approvals, [terminalName, gitName, "board_write"]);
    assert.deepEqual(
      run.steps.find((s) => s.nodeId === sink.id)!.sources[0].content?.items?.map((i) => i.value),
      ["first", { nested: [null, 2] }],
    );
    const current = () => svc.snapshot().document.nodes.find((n) => n.id === board.id)!;
    assert.equal(findBoardCard(current().columns!, "one")?.column.id, "review");
    await svc.revertContainerChange(svc.snapshot().containerChanges!.find((c) => c.nodeId === board.id)!.id);
    assert.equal(findBoardCard(current().columns!, "one")?.column.id, "todo");
    const lowered = svc.snapshot().document;
    lowered.edges.find((e) => e.id === mount.id)!.readOnlyOverride = true;
    await svc.save(lowered);
    assert.ok(!svc.packTools.tools(id).some((b) => b.nodeId === terminal.id || b.nodeId === git.id));
    await assert.rejects(term.execute({ expression: "1" }, toolCall(live)), /引用|变化/);
  } finally {
    stop();
    unregister();
  }
}

async function installTeamBranches(host: Host, doc: ReturnType<typeof emptyDocument>) {
  const svc = host.ctx.flowspace;
  const model = { provider: "flowspace-test", model: "deterministic" };
  const role = await svc.saveRole({
    id: "smoke-reviewer",
    title: "Reviewer",
    persona: "Review this sample",
    description: "",
    model: { ...model, model: "deterministic-worker" },
    revision: 0,
  });
  const blueprint = await svc.saveTeam({
    id: "smoke-team",
    title: "Review team",
    lead: { persona: "Coordinate reviews", model },
    slots: [{ slotId: "reviewer", roleId: role.id, label: "Reviewer" }],
    norms: "",
    revision: 0,
  });
  const lead = {
    ...newNode("agent", 0, 0),
    instruction: "FLOWSPACE_TEST_DELEGATE_AND_REPORT",
    cwd: host.workspace,
    teamRef: { teamId: blueprint.id, revision: blueprint.revision },
  };
  const sink = newFlowNode("flowspace/notice", 400, 0);
  const board = newNode("board", 0, 0),
    cards = ["A", "B"].map((id) => ({ id, text: id }));
  board.columns = [{ id: "items", name: "Items", cards }];
  doc.nodes.push(board);
  const pair = createFanoutPair(doc, 600, 0, {
    title: "Review",
    task: "Review the item",
    cwd: host.workspace,
    sourceId: board.id,
    sourceKind: "reference",
  });
  doc.nodes.push(lead, sink);
  doc.edges.push(newEdge(lead.id, sink.id, "continuation"));
  return {
    roots: [lead.id, pair.fan.id],
    async verify(run: Awaited<ReturnType<typeof waitRun>>) {
      const lanes = run.graph.nodes.filter((n) => n.generatedBy === pair.fan.id && n.kind === "agent");
      const leadStep = run.steps.find((s) => s.nodeId === lead.id)!;
      assert.equal(leadStep.output, "TEAM_FINAL_REVIEW");
      assert.equal(run.steps.find((s) => s.nodeId === sink.id)!.sources[0].text, "TEAM_FINAL_REVIEW");
      const member = svc.snapshot().teams[leadStep.sessionId!].members.find((member) => member.slotId === "reviewer")!;
      using log = await host.ctx.sessionQuery.observeSession(member.sessionId);
      assert.ok(log.events.some((e) => e.type === "tool/call" && e.data.name === "send_message"));
      assert.ok(
        svc
          .snapshot()
          .nativeMessages?.some(
            (m) =>
              m.fromSessionId === member.sessionId &&
              m.toSessionId === leadStep.sessionId &&
              m.text.includes("REVIEWER_RESULT_42"),
          ),
      );
      const steps = run.steps.filter((s) => lanes.some((n) => n.id === s.nodeId));
      assert.equal(run.state, "completed");
      assert.equal(steps.length, 2);
      assert.ok(steps.every((s) => s.sessionId && s.state === "completed"));
      assert.equal(new Set(steps.map((s) => s.sessionId)).size, 2);
      assert.deepEqual(
        run.steps.find((s) => s.nodeId === pair.merge.id)?.sources[0].content?.items?.map((item) => item.key),
        ["A", "B"],
      );
    },
  };
}

async function human(host: Host) {
  const svc = host.ctx.flowspace,
    doc = emptyDocument();
  doc.settings.agentControl = { ...doc.settings.agentControl, proposalDelaySec: 10 };
  const gate = newFlowNode("flowspace/human-choice", 0, 0),
    operator = { ...newNode("agent", 0, 300), canvasRole: "operator" as const, trustTier: "autonomous" as const };
  const recipient = newFlowNode("flowspace/notice", 400, 0);
  doc.nodes = [gate, recipient, operator];
  doc.edges = [{ ...newEdge(gate.id, recipient.id, "continuation"), sourcePort: "pass" }];
  await svc.save(doc);
  const live = await liveAgent(host, (await svc.bind({ nodeId: operator.id })).sessionId!);
  const run = await waitRun(svc, (await svc.start({ kind: "single", nodeIds: [gate.id] })).id, ["waiting"]);
  const answer = { runId: run.id, stepId: run.steps[0].id };
  await assert.rejects(svc.answerHuman({ ...answer, option: "missing" }));
  const proposal = await host.ctx.tools
    .get("canvas_answer", live)!
    .execute({ ...answer, option: "pass", rationale: "smoke proposal" }, toolCall(live));
  assert.equal(proposal.state, "proposed");
  await svc.holdHuman({ ...answer, hold: true });
  const step = () => svc.snapshot().runs.find((r) => r.id === run.id)!.steps[0];
  assert.equal(step().human?.heldByUser, true);
  await svc.interceptHumanProposal(answer);
  assert.equal(step().human?.interceptedByUser, true);
  await svc.answerHuman({ ...answer, option: "pass" });
  const done = await waitRun(svc, run.id, ["completed"]);
  assert.equal(done.steps[0].route, "pass");
  assert.equal(done.steps[1].nodeId, recipient.id);
}

async function recoveryFixture(host: Host) {
  const svc = host.ctx.flowspace,
    doc = emptyDocument();
  const [a, b, c] = ["Analyze", "Review", "Summarize"].map((title, i) => ({
    ...newNode("agent", 420 * i, 0, title),
    cwd: host.workspace,
    instruction: `Reply briefly to ${title}`,
  }));
  b.sessionOrigin = { fork: a.id };
  const criteria = { ...newNode("note", 0, 300), text: "NATIVE_CRITERIA_42" };
  const material = { ...newNode("note", 400, 300), text: "LONG_REFERENCE_".repeat(6000) };
  doc.nodes = [a, b, c, criteria, material];
  doc.edges = [
    newEdge(a.id, b.id, "continuation"),
    { ...newEdge(b.id, c.id, "continuation"), trigger: "confirm" },
    { ...newEdge(criteria.id, a.id, "reference"), always: true },
    { ...newEdge(material.id, b.id, "reference"), always: true },
  ];
  const kit = installSlots(doc, c);
  await svc.save(doc);
  const checked = await previewSlots(host, c, kit.identityText);
  const first = await waitRun(svc, (await svc.start({ kind: "single", nodeIds: [a.id] })).id, ["waiting", "error"]);
  assert.deepEqual(
    first.steps.map((s) => s.state),
    ["completed", "completed"],
  );
  const sessions = first.steps.map((s) => s.sessionId!);
  assert.notEqual(sessions[0], sessions[1]);
  using fork = await host.ctx.sessionQuery.observeSession(sessions[1]);
  assert.ok(fork.inheritedEventCount > 0);
  const sources = first.steps[1].sources;
  const spilled = sources.find((s) => s.sourceNodeId === material.id)!.textSpill!;
  assert.ok(spilled?.locator);
  assert.equal(await svc.runtime.readAuthorizedSpill(spilled.locator, sources), material.text);
  await svc.release({ runId: first.id, tokenId: first.tokens.find((t) => !t.ready)!.id, accept: true });
  await releaseCheck(host, first.id, c.id, checked, kit.identityText, kit.contextText);
  const completed = await waitRun(svc, first.id, ["completed"]);
  assert.equal(completed.steps.filter((s) => s.nodeId === c.id && s.state === "completed").length, 1);
  sessions.push(completed.steps[2].sessionId!);
  const chatDoc = svc.snapshot().document;
  chatDoc.edges = chatDoc.edges.filter((edge) => edge.source !== material.id && edge.source !== kit.checkId);
  await svc.save(chatDoc);
  const before = svc.snapshot().runs.length;
  async function prompt(text: string) {
    const requestId = crypto.randomUUID();
    await host.ctx.sessionController.prompt(
      { sessionId: sessions[0], requestId, mode: "queue", content: [{ type: "text", text }] },
      new AbortController().signal,
    );
    await (await liveAgent(host, sessions[0])).whenIdle();
    return requestId;
  }
  const follow = await prompt("Native chat follow-up");
  using log = await host.ctx.sessionQuery.observeSession(sessions[0]);
  const msg = log.events.find((e) => e.type === "user/message" && e.data.source.rpcId === follow);
  assert.match(JSON.stringify(msg), /canvas-reference/);
  assert.match(JSON.stringify(msg), /NATIVE_CRITERIA_42/);
  const pending = await until(
    () => svc.snapshot().runs.at(-1)!,
    (r) => r.id !== first.id && r.state === "waiting",
  );
  assert.equal(svc.snapshot().runs.length, before + 1);
  const changed = svc.snapshot().document,
    source = changed.nodes.find((n) => n.id === a.id)!;
  source.nativeTrigger = "disabled";
  source.x = 713;
  source.draft = "Persisted smoke draft";
  await svc.save(changed);
  await prompt("Native chat without continuation");
  assert.equal(svc.snapshot().runs.length, before + 1);
  await svc.command({ runId: pending.id, action: "pause" });
  return {
    doc: changed.id,
    node: a.id,
    run: pending.id,
    ids: svc.snapshot().runs.map((r) => r.id),
    sessions,
    completed: pending.steps.map((s) => s.requestId),
  };
}

export async function initial(host: Host) {
  for (const check of [nativeTools, webhook, human, taint]) {
    const start = performance.now();
    await check(host);
    console.log(`PASS ${check.name} ${((performance.now() - start) / 1000).toFixed(2)}s`);
  }
  const start = performance.now();
  const message = await messages(host);
  console.log("PASS message delivery, idempotency and withdrawal");
  const serial = await recoveryFixture(host);
  console.log(
    `PASS serial sessions, confirm, fork, spill and native chat ${((performance.now() - start) / 1000).toFixed(2)}s`,
  );
  const fixture = { ...serial, native: await Promise.all(serial.sessions.map((id) => requests(host, id))) };
  await writeFile(join(host.home, "restart.json"), JSON.stringify({ message, fixture }));
}
export type RestartData = {
  fixture: Awaited<ReturnType<typeof recoveryFixture>> & { native: Awaited<ReturnType<typeof requests>>[] };
  message: Awaited<ReturnType<typeof messages>>;
};
