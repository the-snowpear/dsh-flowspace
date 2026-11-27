import assert from "node:assert/strict";
import test from "node:test";
import { newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { registerPackManifest } from "../src/core/nodes/catalog.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { inspectEdgePayload } from "../src/host/edgeInspector.ts";
import { createHostState } from "../src/host/state.ts";
import { DshRuntime } from "../src/host/runtime.ts";
import { VariableStore } from "../src/host/variables.ts";
import { operationToolSchema } from "../src/host/nodes/operations.ts";
import { packToolName } from "../src/host/packTools.ts";
import type { FlowNode, VariableRecord } from "../src/types.ts";

function fixture(source: FlowNode, slot: "identity" | "context" | "inject" | "skill" | "tool" | "check" = "context") {
  const state = createHostState(), target = newNode("agent", 800, 0);
  state.doc.nodes = [source, target];
  const edge = { ...newEdge(source.id, target.id, "reference"), slot };
  state.doc.edges = [edge];
  const values = new Map<string, VariableRecord>();
  const variables = new VariableStore({ get: key => values.get(key), entries: () => values.entries(), put: async (key, value) => { values.set(key, value); } } as never,
    () => state.doc, () => state.runs, () => {}, () => {});
  const runtime = new DshRuntime({} as never, id => state.doc.nodes.find(node => node.id === id), {} as never, new Map(),
    { get: () => undefined, entries: () => new Map().entries(), put: async () => {} }, () => 100, async () => "compass\nsundial", { document: () => state.doc });
  let invalidated = 0;
  const deps = { state, ctx: {} as never, runtime, variables,
    references: { invalidateFileFingerprints() { invalidated++; }, computeSourceVersions: () => ({}), referenceVersion: () => "current" } as never,
    workspaceFs: { resolveWorkspaceRoot: () => "/workspace", readBoundedText: async () => { throw new Error("unneeded disk preview"); } } as never,
    readPack: async (node: FlowNode) => snapshotWithContent(node, { dataType: "text", value: "package read: 42" }) };
  return { state, source, target, edge, deps, variables, inspect: () => inspectEdgePayload(deps, { edgeId: edge.id }), invalidated: () => invalidated };
}

for (const slot of ["identity", "context", "inject", "skill"] as const) {
  test(`Step 3 X-Ray ${slot} returns the concrete material and the correct freshness`, async () => {
    const f = fixture({ ...newNode("note", 0, 0), text: `${slot} navigation compass` }, slot);
    const before = structuredClone(f.state.doc);
    const value = await f.inspect();
    assert.equal(value.content, `${slot} navigation compass`);
    assert.equal(value.freshness, slot === "inject" ? "pending" : "live");
    assert.match(value.summary, new RegExp("\[" + slot + "\]"));
    assert.equal(f.invalidated(), slot === "inject" ? 1 : 0);
    assert.deepEqual(f.state.doc, before, "inspection never mutates sent versions");
  });
}

test("Step 3 X-Ray tool reports stable name, named parameters, fixed argument and approval policy", async () => {
  const source = newFlowNode("flowspace/exec-terminal", 0, 0);
  source.config = { ...source.config, program: "node", cwd: "/project", parameters: [
    { name: "option", source: "fixed", value: "-p" }, { name: "expression", source: "human", value: "" }] };
  const f = fixture(source, "tool");
  const value = await f.inspect();
  assert.match(value.content, new RegExp(packToolName(source, f.edge.id, { toolSchema: operationToolSchema(source) })));
  assert.match(value.content, /node -p <expression>/); assert.match(value.content, /\/project/);
  assert.deepEqual(JSON.parse(value.content.split("参数 Schema：\n")[1]).required, ["expression"]);
  assert.match(value.content, /每次调用前审批/); assert.equal(value.freshness, "live");
  f.edge.ask = false; assert.match((await f.inspect()).content, /按当前授权调用.*受污染会话始终需要审批/);
});

test("Step 3 X-Ray check spells out successful branch and concrete rules without executing", async () => {
  const source = newFlowNode("flowspace/condition", 0, 0);
  source.config = { ...source.config, branches: [{ id: "north", label: "North accepted", rule: { op: "contains", value: "compass" } }] };
  const f = fixture(source, "check"), value = await f.inspect();
  assert.match(value.content, /flowspace\/condition/); assert.match(value.content, /首个分支 north（North accepted）通过/);
  assert.match(value.content, /compass/); assert.equal(value.freshness, "live"); assert.equal(f.state.runs.length, 0);
});

test("Step 3 X-Ray reads actual variable value, scope, version and granted tools", async () => {
  const source = newFlowNode("flowspace/variable", 0, 0);
  source.config = { name: "bearing", scope: "canvas", type: "number", initial: "4" };
  const f = fixture(source); f.edge.permission = "edit"; f.edge.ask = true;
  await f.variables.manualWrite({ id: source.id, expectedVersion: 0, value: 42 });
  const value = await f.inspect();
  assert.equal(value.content, "42"); assert.match(value.summary, /bearing · canvas · v1/);
  assert.match(value.summary, /var_get \/ var_set/); assert.match(value.summary, /写入前审批/);
});

test("Step 3 X-Ray expands Loadout with effective names and read-only revocation", async () => {
  const source = newFlowNode("flowspace/loadout", 0, 0), f = fixture(source);
  const note = { ...newNode("note", 0, 200), title: "Course notebook", text: "north" };
  const operation = newFlowNode("flowspace/exec-git", 0, 400); operation.title = "Course commit";
  f.state.doc.nodes.push(note, operation);
  f.state.doc.edges.push({ ...newEdge(note.id, source.id, "reference"), slot: "context", permission: "edit" },
    { ...newEdge(operation.id, source.id, "reference"), slot: "tool" });
  let value = await f.inspect();
  assert.match(value.content, /生效装配：2 项/); assert.match(value.content, /\[context\] Course notebook/);
  assert.match(value.content, /note_read \/ note_write/); assert.match(value.content, /fs_flowspace_exec_git_[a-f0-9]{10}/);
  assert.equal(value.freshness, "live");
  f.edge.readOnlyOverride = true; value = await f.inspect();
  assert.match(value.content, /仅只读降权/); assert.match(value.content, /副作用工具已禁用/);
  assert.doesNotMatch(value.content, /note_write/);
});

test("Step 3 X-Ray file-to-list and rule-data resolve actual target without creating a Run", async () => {
  const file = { ...newNode("file", 0, 0), selectedItems: ["north.txt", "south.txt"] }, f = fixture(file, "inject");
  const join = newFlowNode("flowspace/join", 800, 0); f.state.doc.nodes[1] = join; f.edge.target = join.id;
  const list = await f.inspect(); assert.equal(list.itemCount, 2); assert.match(list.content, /north\.txt/); assert.match(list.content, /south\.txt/);
  const split = newFlowNode("flowspace/split", 400, 0); f.state.doc.nodes.push(split);
  f.state.doc.edges.push({ ...newEdge(file.id, split.id, "reference"), targetPort: "ref" });
  file.selectedItems = ["north.txt"];
  f.edge.source = split.id;
  const rule = await f.inspect(); assert.equal(rule.itemCount, 2); assert.match(rule.content, /compass/); assert.match(rule.content, /sundial/);
  assert.equal(f.state.runs.length, 0);
});

test("Step 3 X-Ray custom read face and explicit empty frozen text", async (t) => {
  t.after(registerPackManifest({ protocol: 1, id: "xray-spec", version: "1.0.0", runtime: "sandbox", title: "Xray", permissions: {}, contributes: { nodes: [{
    flowType: "xray-spec/material", version: 1, family: "data", icon: "file", title: "Material", faces: ["read"], capabilities: { resourceOnly: true },
    configSchema: { type: "object" }, ports: [{ kind: "fixed", id: "out", direction: "out", role: "reference", dataType: "text" }],
  }] } }));
  const f = fixture(newFlowNode("xray-spec/material", 0, 0));
  assert.equal((await f.inspect()).content, "package read: 42");
  f.edge.snapshotText = ""; assert.equal((await f.inspect()).content, "");
});
