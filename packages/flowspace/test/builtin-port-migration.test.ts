import assert from "node:assert/strict";
import test from "node:test";
import { builtinCatalogNodes, configDefaults, evalPortTemplates, reconcileResolvedPorts, registerCatalog, registerPackManifest } from "../src/core/nodes/catalog.ts";
import { descriptorOf, listDescriptors, portsOf, subscribeDescriptors } from "../src/core/nodes/registry.ts";
import { emptyDocument, newFlowNode } from "../src/core/document.ts";
import type { CatalogResponse, PackManifest, PortTemplate } from "../src/sdk/index.ts";

function pack(): PackManifest {
  return { protocol: 1, id: "migration-spec", version: "1.0.0", runtime: "sandbox", title: "Spec", permissions: {}, contributes: { nodes: [{
    flowType: "migration-spec/dynamic", version: 1, family: "data", icon: "data", title: { zh: "动态", en: "Dynamic" }, faces: ["run"], capabilities: {},
    configSchema: { type: "object", properties: { names: { type: "array", items: { type: "string" }, default: ["first"] } } },
    ports: [
      { kind: "fixed", id: "in", role: "continuation", direction: "in", dataType: "text" },
      { kind: "each", field: "names", role: "continuation", direction: "out", dataType: "text" },
    ],
  }] } };
}

test("all 27 original built-ins plus loadout have template-backed ports and defined empty-config behavior", () => {
  const builtins = listDescriptors().filter((descriptor) => descriptor.flowType.startsWith("flowspace/"));
  assert.equal(builtins.length, 28);
  for (const descriptor of builtins) {
    assert.ok(descriptor.portTemplates?.length, descriptor.flowType);
    const parsed = descriptor.configSchema.safeParse({});
    const defaults = parsed.success ? parsed.data : descriptor.defaultConfig;
    assert.deepEqual(portsOf({ ...newFlowNode(descriptor.flowType, 0, 0), config: {} }), descriptor.ports(defaults), descriptor.flowType);
    assert.deepEqual(descriptor.ports(defaults), evalPortTemplates(descriptor.portTemplates!, defaults), descriptor.flowType);
  }
  const merge = newFlowNode("flowspace/merge-sort", 0, 0);
  merge.config = {};
  assert.equal(portsOf(merge).find((port) => port.id === "out")?.dataType, "list");
});

test("built-in catalog serializes schemas, defaults, field metadata and Unicode pattern semantics", () => {
  const nodes = builtinCatalogNodes();
  assert.equal(nodes.length, 28);
  assert.deepEqual(JSON.parse(JSON.stringify(nodes)), nodes);
  for (const node of nodes) {
    const descriptor = descriptorOf(node.flowType)!;
    assert.deepEqual(configDefaults(node.configSchema), descriptor.defaultConfig, node.flowType);
    assert.deepEqual(evalPortTemplates(node.ports, configDefaults(node.configSchema)), descriptor.ports(descriptor.defaultConfig), node.flowType);
    assert.ok(node.ui);
  }
  const variable = nodes.find((node) => node.flowType === "flowspace/variable")!;
  const name = (variable.configSchema.properties as Record<string, Record<string, unknown>>).name;
  assert.equal(name["x-patternFlags"], "u");
  assert.ok(new RegExp(String(name.pattern), String(name["x-patternFlags"])).test("中文变量"));
  const operation = nodes.find((node) => node.flowType === "flowspace/exec-terminal")!;
  assert.ok(operation.faces.includes("tool"));
  assert.equal(operation.ports.find((port) => port.kind === "fixed" && port.role === "reference" && port.direction === "out")?.kind, "fixed");
});

test("adjacent each declarations keep item-wise socket order when one role is hidden", () => {
  const templates: PortTemplate[] = [
    { kind: "each", field: "inputs", idPrefix: "", role: "continuation", direction: "in", dataType: "text" },
    { kind: "each", field: "inputs", idPrefix: "", role: "reference", direction: "in", dataType: "text", when: { field: "references", eq: true } },
  ];
  assert.deepEqual(evalPortTemplates(templates, { inputs: ["a", "b"], references: true }).map((port) => [port.role, port.id, port.label]),
    [["continuation", "a", "a"], ["reference", "a", "a"], ["continuation", "b", "b"], ["reference", "b", "b"]]);
  assert.deepEqual(evalPortTemplates(templates, { inputs: ["a", "b"], references: false }).map((port) => [port.role, port.id]),
    [["continuation", "a"], ["continuation", "b"]]);
});

test("invalid custom configurations keep saved ports while current fixed ports remain renderable", () => {
  const manifest = pack();
  let dispose = registerPackManifest(manifest);
  const node = newFlowNode("migration-spec/dynamic", 0, 0);
  const doc = { ...emptyDocument(), nodes: [node] };
  reconcileResolvedPorts(doc);
  const saved = structuredClone(node.resolvedPorts);
  node.config = { names: "old config format" };
  const before = structuredClone(doc);
  assert.doesNotThrow(() => reconcileResolvedPorts(doc));
  assert.deepEqual(doc, before);
  assert.deepEqual(portsOf(node).map((port) => port.id), ["in", "names:first"]);
  dispose();
  manifest.contributes.nodes![0].ports[0] = { kind: "fixed", id: "launch", role: "continuation", direction: "in", dataType: "signal" };
  dispose = registerPackManifest(manifest);
  assert.deepEqual(portsOf(node).map((port) => port.id), ["launch", "names:first"]);
  assert.deepEqual(node.resolvedPorts, saved);
  dispose();
  assert.deepEqual(portsOf(node), saved);
});

test("catalog transport installs metadata without replacing built-in Zod validators", () => {
  const manifest = pack();
  const condition = descriptorOf("flowspace/condition")!;
  let changes = 0;
  const unsubscribe = subscribeDescriptors(() => { changes++; });
  const response: CatalogResponse = { catalogRevision: 5, packs: [], nodes: [...builtinCatalogNodes(), ...manifest.contributes.nodes!], types: [], converters: [], widgets: {} };
  const dispose = registerCatalog(response);
  assert.equal(descriptorOf("flowspace/condition"), condition);
  assert.equal(newFlowNode("migration-spec/dynamic", 0, 0, "en").title, "Dynamic");
  assert.equal(condition.configSchema.safeParse({ branches: [{ id: "pass", label: "A", match: "all", rules: [{ field: "text", op: "regex", value: "[" }] }] }).success, false);
  assert.equal(changes, 1);
  dispose();
  assert.equal(changes, 2);
  assert.equal(descriptorOf("migration-spec/dynamic"), undefined);
  unsubscribe();
});
