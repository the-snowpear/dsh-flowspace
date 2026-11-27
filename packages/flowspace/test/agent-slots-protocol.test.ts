import assert from "node:assert/strict";
import test from "node:test";
import { newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { canPlugSlot, defaultSlotForSource, effectiveReferenceSlot } from "../src/core/agentSlots.ts";
import { defineNode, definePack } from "../src/sdk/index.ts";
import type { AgentReferenceSlot, HostToRunnerRequest, NodeRunRequest, PortSpec, RunnerToHostRequest } from "../src/sdk/index.ts";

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
    assert.equal(effectiveReferenceSlot(source, { ...newEdge(source.id, agent.id, "continuation"), trigger: "off" }), "inject");
  }
});

test("slot source restrictions distinguish skills, checks, tools and text", () => {
  const note = newNode("note", 0, 0);
  for (const slot of ["identity", "context", "inject", "skill"] as AgentReferenceSlot[])
    assert.equal(canPlugSlot(note, slot).ok, true);
  for (const slot of ["tool", "check", "task"] as AgentReferenceSlot[])
    assert.equal(canPlugSlot(note, slot).ok, false);
  const file = newNode("file", 0, 0);
  assert.equal(canPlugSlot({ ...file, selectedItems: ["skill.md", "RULES.MD"] }, "skill").ok, true);
  assert.equal(canPlugSlot({ ...file, selectedItems: ["skill.md", "data.csv"] }, "skill").ok, false);
  assert.equal(canPlugSlot(file, "skill").ok, false);
  for (const type of ["condition", "code"])
    assert.equal(canPlugSlot(newFlowNode(`flowspace/${type}`, 0, 0), "check").ok, true);
  for (const type of ["exec-terminal", "exec-git"])
    assert.equal(canPlugSlot(newFlowNode(`flowspace/${type}`, 0, 0), "tool").ok, true);
  for (const kind of ["role", "group", "detail"] as const)
    for (const slot of ["identity", "context", "inject", "skill", "tool", "check"] as AgentReferenceSlot[])
      assert.equal(canPlugSlot(newNode(kind, 0, 0), slot).ok, false);
});

test("read/check/tool faces and purpose ports declare custom slot capabilities", () => {
  const source = newFlowNode("demo/resource", 0, 0);
  for (const slot of ["identity", "context", "skill"] as AgentReferenceSlot[])
    assert.equal(canPlugSlot(source, slot, { descriptor: { faces: ["read"] } }).ok, true);
  assert.equal(canPlugSlot(source, "context", { descriptor: { faces: ["message"] } }).ok, false);
  assert.equal(canPlugSlot(source, "check", { descriptor: { faces: ["check"] } }).ok, true);
  assert.equal(canPlugSlot(source, "tool", { descriptor: { faces: ["tool"] } }).ok, true);
  for (const purpose of ["tool", "check"] as const) {
    const port: PortSpec = { id: purpose, role: "reference", direction: "out", dataType: "signal", purpose };
    assert.equal(canPlugSlot(source, purpose, { port }).ok, true);
    assert.equal(canPlugSlot(source, "context", { port }).ok, false);
    assert.equal(defaultSlotForSource(source, { port }), purpose);
    assert.equal(effectiveReferenceSlot(source, newEdge(source.id, "agent", "reference"), { port }), purpose);
  }
});

test("rule data can provide context while code/AI values and taint cannot become identity or skills", () => {
  for (const type of ["filter", "sort", "dedupe", "template"]) {
    const source = newFlowNode(`flowspace/${type}`, 0, 0);
    assert.equal(canPlugSlot(source, "context").ok, true);
    if (type !== "template") assert.equal(canPlugSlot({ ...source, config: { ...source.config, mode: "ai" } }, "context").ok, false);
  }
  const note = newNode("note", 0, 0);
  for (const slot of ["identity", "skill"] as AgentReferenceSlot[])
    assert.deepEqual(canPlugSlot(note, slot, { taint: "untrusted" }), { ok: false, reason: "flow_slot_untrusted" });
  for (const slot of ["context", "inject"] as AgentReferenceSlot[])
    assert.equal(canPlugSlot(note, slot, { taint: "untrusted" }).ok, true);
  assert.equal(effectiveReferenceSlot(note, { ...newEdge(note.id, "agent", "reference"), slot: "identity" }), "identity");
});

test("author helpers preserve callable definitions without executing pack code", async () => {
  let calls = 0;
  const node = defineNode({
    run(request: NodeRunRequest<{ prefix: string }, { in: string }>) {
      calls++;
      return { outputs: { out: request.config.prefix + request.inputs.in } };
    },
  });
  const pack = definePack({ "demo/echo": node });
  assert.equal(calls, 0);
  assert.equal(pack["demo/echo"], node);
  const request: HostToRunnerRequest = {
    jsonrpc: "2.0", id: "call", method: "node.run", params: {
      callId: "call", flowType: "demo/echo", config: { prefix: "Hello " }, inputs: { in: "world" }, runId: "run", stepId: "step",
    },
  };
  const callback: RunnerToHostRequest = {
    jsonrpc: "2.0", id: "message-call", method: "ctx.messages.send",
    params: { sessionToken: "session", to: "other", parts: [{ type: "text", text: "Hello" }] },
  };
  assert.equal(callback.params.sessionToken, "session");
  const result = await pack["demo/echo"].run(request.params as NodeRunRequest<{ prefix: string }, { in: string }>);
  assert.deepEqual(result.outputs, { out: "Hello world" });
  assert.equal(calls, 1);
});
