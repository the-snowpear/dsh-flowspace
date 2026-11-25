import assert from "node:assert/strict";
import test from "node:test";
import { canConnect } from "../src/core/connect.ts";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { evalPortTemplates, manifestNodeOf, parsePackManifest, reconcileResolvedPorts, registerPackManifest } from "../src/core/nodes/catalog.ts";
import { descriptorOf, portsOf } from "../src/core/nodes/registry.ts";
import { localizedText, matchesPortCondition } from "../src/core/nodes/portTemplates.ts";
import type { ManifestNodeDecl, PackManifest, PortSpec } from "../src/sdk/index.ts";

function manifest(): PackManifest {
  return {
    protocol: 1, id: "spec-packs", version: "1.0.0-rc.3+build.1", title: { zh: "协议", en: "Protocol" },
    runtime: "sandbox", entry: "./does-not-exist.ts", permissions: {}, contributes: { nodes: [{
      flowType: "spec-packs/relay", version: 1, family: "data", icon: "data", faces: ["run"], title: "Relay",
      configSchema: { type: "object", properties: { count: { type: "integer", minimum: 1, default: 2 } }, additionalProperties: false },
      ports: [
        { kind: "grow", prefix: "item_", min: 1, max: 3, role: "reference", direction: "in", dataType: "any", typeGroup: "$T", allowedTypes: ["list", "text"] },
        { kind: "fixed", id: "out", role: "reference", direction: "out", dataType: "any", typeGroup: "$T" },
      ], capabilities: {},
    }] },
  };
}

function mutation(change: (pack: PackManifest, node: ManifestNodeDecl) => void) {
  const pack = manifest();
  change(pack, pack.contributes.nodes![0]);
  return pack;
}

test("catalog registration is static and preserves the executable config schema", () => {
  const dispose = registerPackManifest(manifest());
  assert.equal(manifestNodeOf("spec-packs/relay")?.title, "Relay");
  const descriptor = descriptorOf("spec-packs/relay")!;
  assert.deepEqual(descriptor.defaultConfig, { count: 2 });
  assert.equal(descriptor.configSchema.safeParse({ count: 0 }).success, false);
  assert.equal(descriptor.configSchema.safeParse({ count: 4 }).success, true);
  dispose();
  dispose();
  assert.equal(manifestNodeOf("spec-packs/relay"), undefined);
  assert.equal(descriptorOf("spec-packs/relay"), undefined);
});

test("manifest boundary rejects traversal, widened hosts, foreign IDs and contradictory generic declarations", () => {
  for (const entry of ["../secret.ts", "C:/secret.ts", "\\\\server\\secret.ts", "./x/../secret.ts"]) {
    assert.throws(() => parsePackManifest(mutation((pack) => { pack.entry = entry; })));
  }
  for (const host of ["*", "*.example.com", "localhost", "127.0.0.1", "127.1", "0177.0.0.1", "10.1.2.3", "192.168.1.3"]) {
    assert.throws(() => parsePackManifest(mutation((pack) => { pack.permissions.hosts = [host]; })));
  }
  assert.doesNotThrow(() => parsePackManifest(mutation((pack) => { pack.permissions.hosts = ["api.example.com", "8.8.8.8"]; })));
  assert.throws(() => parsePackManifest(mutation((_pack, node) => { node.flowType = "other-pack/relay"; })));
  assert.throws(() => parsePackManifest(mutation((_pack, node) => { node.messagePort = {}; })), /message face/);
  assert.throws(() => parsePackManifest(mutation((_pack, node) => { node.ports[1].dataType = "record"; })), /allowedTypes/);
  assert.throws(() => parsePackManifest(mutation((_pack, node) => { delete node.ports[0].allowedTypes; })), /allowedTypes/);
  assert.throws(() => parsePackManifest({ ...manifest(), execute: () => {} }));
});

test("compound conditions compare structured JSON independent of property ordering", () => {
  assert.equal(matchesPortCondition({ field: "nested.value", eq: { a: 1, b: 2 } }, { nested: { value: { b: 2, a: 1 } } }), true);
  assert.equal(matchesPortCondition({ field: "items", notEmpty: false }, { items: [] }), true);
  assert.equal(matchesPortCondition({ and: [{ field: "enabled", eq: true }, { not: { field: "name", in: ["hidden"] } }] }, { enabled: true, name: "visible" }), true);
  assert.equal(localizedText({ zh: "输入", en: "Input" }, "en-US"), "Input");
});

test("live declarations replace stale saved ports while removal retains the fallback", () => {
  const pack = mutation((_pack, node) => {
    (node.configSchema.properties as Record<string, unknown>).names = { type: "array", items: { type: "string" } };
    node.ports.push({ kind: "each", field: "names", role: "continuation", direction: "out", dataType: "text" });
  });
  let dispose = registerPackManifest(pack);
  const node = newFlowNode("spec-packs/relay", 0, 0);
  node.config = { names: ["old"] };
  const doc = { ...emptyDocument(), nodes: [node] };
  reconcileResolvedPorts(doc);
  const saved = structuredClone(node.resolvedPorts!);
  node.config.names = ["new"];
  assert.ok(portsOf(node).some((port) => port.id === "names:new"));
  assert.ok(!portsOf(node).some((port) => port.id === "names:old"));
  dispose();
  assert.deepEqual(portsOf(node), saved);
  pack.contributes.nodes![0].ports = [{ kind: "fixed", id: "replacement", role: "continuation", direction: "out", dataType: "record" }];
  dispose = registerPackManifest(pack);
  assert.deepEqual(portsOf(node).map((port) => port.id), ["replacement"]);
  dispose();
});

test("bounded reconciliation propagates generic types through reverse-ordered chains and resets disconnected state", () => {
  const dispose = registerPackManifest(manifest());
  const source = newNode("board", 0, 0);
  const chain = Array.from({ length: 6 }, () => newFlowNode("spec-packs/relay", 0, 0));
  const doc = { ...emptyDocument(), nodes: [source, ...chain.toReversed()], edges: chain.map((node, index) => ({
    ...newEdge(index ? chain[index - 1].id : source.id, node.id, "reference"), targetPort: "item_0",
  })) };
  reconcileResolvedPorts(doc);
  for (const node of chain) {
    assert.ok(portsOf(node).every((port) => port.dataType === "list"));
    assert.deepEqual(portsOf(node).filter((port) => port.direction === "in").map((port) => port.id), ["item_0", "item_1"]);
  }
  doc.edges.shift();
  reconcileResolvedPorts(doc);
  for (const node of chain) assert.ok(portsOf(node).every((port) => port.dataType === "any"));
  dispose();
});

test("grow slots reject duplicate connections and stop expanding at the declared maximum", () => {
  const dispose = registerPackManifest(manifest());
  const source = newNode("note", 0, 0);
  const target = newFlowNode("spec-packs/relay", 0, 0);
  const doc = { ...emptyDocument(), nodes: [source, target], edges: [0, 1, 2].map((index) => ({
    ...newEdge(source.id, target.id, "reference"), targetPort: "item_" + index,
  })) };
  reconcileResolvedPorts(doc);
  assert.equal(portsOf(target).filter((port) => port.direction === "in").length, 3);
  assert.deepEqual(canConnect({ source, target, kind: "reference", targetPort: "item_0", edges: doc.edges }), { ok: false, reason: "flow_port_occupied" });
  assert.equal(canConnect({ source, target, kind: "reference", targetPort: "item_0", edges: doc.edges, edgeId: doc.edges[0].id }).ok, true);
  dispose();
});

test("local hydration discards obsolete bindings and propagates allowedTypes across the group", () => {
  const node = manifest().contributes.nodes![0];
  const saved: PortSpec[] = [{ id: "item_2", role: "reference", direction: "in", dataType: "record", typeGroup: "$T" }];
  const evaluated = evalPortTemplates(node.ports, {}, { resolvedPorts: saved });
  assert.equal(evaluated.length, 4);
  assert.ok(evaluated.every((port) => port.dataType === "any"));
  assert.ok(evaluated.every((port) => JSON.stringify(port.allowedTypes) === JSON.stringify(["list", "text"])));
});
