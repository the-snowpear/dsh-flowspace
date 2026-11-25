import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { HostCatalog } from "../src/host/catalog.ts";
import { registerPackManifest } from "../src/core/nodes/catalog.ts";
import { emptyDocument, newFlowNode } from "../src/core/document.ts";
import type { PackManifest } from "../src/sdk/index.ts";

const fixture = (): PackManifest => JSON.parse(readFileSync(new URL("./fixtures/packs/demo.keyword-router/pack.json", import.meta.url), "utf8"));

test("Host catalog coalesces multi-node registration and exports isolated serializable metadata", async t => {
  let changes = 0;
  const catalog = new HostCatalog(() => changes++);
  t.after(() => catalog.dispose());
  const initial = catalog.revision;
  const manifest = fixture();
  manifest.contributes.nodes!.push({ ...structuredClone(manifest.contributes.nodes![0]), flowType: "demo.keyword-router/other" });
  const unregister = registerPackManifest(manifest);
  t.after(unregister);
  await Promise.resolve();
  assert.equal(changes, 1);
  assert.ok(catalog.revision > initial);
  const snapshot = catalog.snapshot();
  assert.equal(snapshot.nodes.filter(node => node.flowType.startsWith("flowspace/")).length, 28);
  assert.equal(snapshot.nodes.filter(node => node.flowType.startsWith(manifest.id + "/")).length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot);
  snapshot.nodes.find(node => node.flowType === manifest.contributes.nodes![0].flowType)!.ports.length = 0;
  assert.ok(catalog.snapshot().nodes.find(node => node.flowType === manifest.contributes.nodes![0].flowType)!.ports.length);
  unregister();
  await Promise.resolve();
  assert.equal(changes, 2);
  assert.equal(catalog.snapshot().nodes.some(node => node.flowType.startsWith(manifest.id + "/")), false);
});

test("Host catalog refreshes derived diagnostics after document and descriptor changes", async t => {
  const catalog = new HostCatalog(() => {});
  t.after(() => catalog.dispose());
  const doc = emptyDocument();
  const node = newFlowNode("demo.keyword-router/route", 0, 0);
  node.config = { words: ["urgent"] };
  doc.nodes = [node];
  assert.ok(catalog.diagnostics(doc).some(diagnostic => diagnostic.nodeId === node.id));
  const unregister = registerPackManifest(fixture());
  t.after(unregister);
  assert.deepEqual(catalog.diagnostics(doc), []);
  node.config = { words: 42 };
  doc.docRevision = 1;
  assert.ok(catalog.diagnostics(doc).some(diagnostic => diagnostic.nodeId === node.id));
  assert.deepEqual(node.config, { words: 42 });
  assert.equal("diagnostics" in doc, false);
});
