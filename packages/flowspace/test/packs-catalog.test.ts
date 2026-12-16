import { FlowspaceService } from "../src/index.ts";
import { cp } from "node:fs/promises";
import { resolvePackEdit } from "../src/host/packs/editHooks.ts";
import { expandComposites, packExpansion } from "../src/host/expandComposites.ts";
import { canPlugSlot, defaultSlotForSource } from "../src/core/agentSlots.ts";
import { localizedText } from "../src/core/nodes/portTemplates.ts";
import { Scheduler } from "../src/core/scheduler.ts";
import { derivePendingItems } from "../src/host/pendingItems.ts";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { parsePackManifest, registerPackManifest, reconcileResolvedPorts, evalPortTemplates } from "../src/core/nodes/catalog.ts";
import { type PackManifest, type ManifestNodeDecl, type CatalogResponse } from "../src/sdk/index.ts";
import { newFlowNode, emptyDocument, newNode, newEdge } from "../src/core/document.ts";
import { portsOf, descriptorOf } from "../src/core/nodes/registry.ts";
import { HostCatalog, portablePackTemplates } from "../src/host/catalog.ts";
import { readFileSync } from "node:fs";
import { readFile, mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { catalogVersion, ClientCatalog, hydrateCanvasPorts } from "../src/client/catalog.ts";
import { configFieldCount, filterPacks, nodePortLines, packContributions, packFilterCounts, selectedPackId } from "../src/client/surfaces/packsModel.ts";
import { createCapabilityBridge } from "../src/host/packs/capabilityBridge.ts";
import { type ScannedPack, permissionsHash, scanPackDirectory, PackScanner } from "../src/host/packs/packScanner.ts";
import { type TrustedPackRecord, PackTrustStore, trustedPackSchema, permissionsExpanded } from "../src/host/packs/trustStore.ts";
import { packNodeOutputs, parsePackReadResult, type PackValueBoundary } from "../src/host/packs/values.ts";
import { checkDocument, compositeGraphSchema, documentSchema, packStateAccess } from "../src/host/storage.ts";
import { createHostState } from "../src/host/state.ts";
import { loadInitialHostState } from "../src/host/documentService.ts";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { type NodeExecutor } from "../src/core/nodes/types.ts";
import { PackService } from "../src/host/packs/packService.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { type JsonObject, type RunStep } from "../src/types.ts";
import { TYPERT } from "../lib/typert.host.js";
import { type InvocationDescriptor } from "@deepseek-ai/dsh-typert-protocol/types";
import { isTypertRemoteMethod } from "@deepseek-ai/dsh-typert-protocol/remote-info";
import { createHash } from "node:crypto";
import { resolveDshHome } from "../src/host/dshHome.ts";
import { fileURLToPath, pathToFileURL } from "node:url";
import { scaffoldPack, isStockScaffold } from "../src/host/packs/scaffold.ts";
import { setTimeout as delay } from "node:timers/promises";
import { CompositeService } from "../src/host/compositeService.ts";
import { captureComposite, compositeCandidates, latestComposite, upgradeComposite } from "../src/core/composites.ts";
import { nodeCreateCatalog, wireCreateEntries, compatibleCreateEntries } from "../src/client/nodeCreateCatalog.ts";
import { memoryTable, triggerFixture } from "./trigger-fixture.ts";
import { ScriptGrants } from "../src/host/packs/scriptService.ts";
import { executionGate } from "../src/host/executionGate.ts";

test("composite definitions keep portable versions, catalog visibility and reversible parameter and wire edits", async (t) => {
  const workspace = await temporary(t);
  home(t, workspace);
  const archive = memoryTable<string>(),
    errors: unknown[] = [];
  const store = new CompositeService(
    () => [workspace],
    archive,
    (e) => errors.push(e),
  );
  t.after(() => store.dispose());
  const doc = emptyDocument(),
    group = newNode("group", 0, 0),
    text = newFlowNode("flowspace/constant", 0, 0),
    note = newNode("note", 10, 10);
  text.parentId = note.parentId = group.id;
  text.config!.value = "first";
  note.cwd = workspace;
  doc.nodes = [group, text, note];
  doc.edges = [];
  for (const [bad, reason] of [
    [newNode("agent", 0, 0), /Agent/],
    [newNode("role", 0, 0), /Team/],
    [newFlowNode("flowspace/trigger", 0, 0), /Trigger/],
    [newNode("git", 0, 0), /Session-bound/],
  ] as const) {
    bad.parentId = group.id;
    doc.nodes.push(bad);
    assert.throws(() => compositeCandidates(doc, [group.id]), reason);
    doc.nodes.pop();
  }
  const candidates = compositeCandidates(doc, [group.id]);
  const request = {
    id: "test-composite",
    title: "Frozen greeting",
    description: "",
    expectedVersion: 0,
    nodeIds: [group.id],
    ports: [
      {
        ...candidates.ports.find((p) => p.nodeId === text.id && p.role === "continuation" && p.portId === "out")!,
        name: "answer",
      },
    ],
    params: [{ nodeId: text.id, field: "value", name: "greeting" }],
  };
  const before = structuredClone(doc);
  const v1 = await store.save(doc, { ...request, workspace });
  assert.deepEqual(doc, before);
  assert.equal(latestComposite(request.id)?.flowType, v1);
  assert.equal(
    nodeCreateCatalog(doc).some((item) => item.id === v1),
    true,
  );
  assert.equal(store.definitions.get(v1)?.graph.nodes.find((n) => n.id === note.id)?.cwd, undefined);
  const user = await store.save(doc, { ...request, id: "test-user-composite" });
  assert.ok(await readFile(join(workspace, "flowspace", "composites", "test-user-composite", "1.json")));
  assert.ok(store.definitions.has(user));
  await assert.rejects(store.save(doc, { ...request, workspace: join(workspace, "unknown") }), /Unknown workspace/);
  const instance = newFlowNode(v1, 0, 0);
  doc.nodes.push(instance);
  const created = structuredClone(doc);
  assert.equal(created.nodes.length, before.nodes.length + 1);
  instance.config!.greeting = "custom";
  const target = newNode("agent", 0, 300);
  doc.nodes.push(target);
  doc.edges.push({ ...newEdge(instance.id, target.id, "continuation"), sourcePort: "answer" });
  const old = structuredClone(doc);
  const dropline = { portKind: "continuation" as const, direction: "in" as const, targetNode: target, portId: "in" };
  const entries = compatibleCreateEntries(doc, wireCreateEntries(nodeCreateCatalog(doc), dropline), dropline);
  assert.ok(
    entries.some(
      (e) =>
        e.selection.action === "create-node" &&
        e.selection.flowType === v1 &&
        e.selection.edgePatch?.sourcePort === "answer",
    ),
  );
  const v2 = await store.save(doc, { ...request, workspace, expectedVersion: 1, ports: [], params: [] });
  checkDocument(doc, { mode: "load" });
  assert.equal(instance.flowType, v1);
  assert.equal(instance.config!.greeting, "custom");
  assert.ok(portsOf(instance).some((p) => p.id === "answer"));
  assert.equal(
    nodeCreateCatalog(doc).some((item) => item.id === v1),
    false,
  );
  assert.equal(
    nodeCreateCatalog(doc).some((item) => item.id === v2),
    true,
  );
  assert.ok(upgradeComposite(doc, instance.id).includes("greeting"));
  assert.equal(instance.flowType, v2);
  assert.equal(doc.edges.length, 0);
  const upgraded = structuredClone(doc);
  for (const revision of [before, created, old, upgraded, old, created, before, created, old, upgraded]) {
    const restored = documentSchema.parse(revision);
    checkDocument(restored, { mode: "load" });
    assert.deepEqual(
      restored.edges.map((e) => e.id),
      revision.edges.map((e) => e.id),
    );
    assert.deepEqual(
      restored.nodes.find((n) => n.id === instance.id)?.config,
      revision.nodes.find((n) => n.id === instance.id)?.config,
    );
  }
  await assert.rejects(
    store.save(doc, { ...request, workspace, expectedVersion: 2, nodeIds: [instance.id], ports: [], params: [] }),
    /Recursive composite/,
  );
  assert.deepEqual(errors, []);
  const frozenPath = join(workspace, ".flowspace", "composites", request.id, "1.json");
  const disk = JSON.parse(await readFile(frozenPath, "utf8"));
  disk.graph.nodes.find((n: { id: string }) => n.id === text.id).config.value = "replaced";
  await writeFile(frozenPath, JSON.stringify(disk));
  await store.reload();
  assert.match(String(errors.at(-1)), /Immutable composite/);
  assert.equal(store.definitions.get(v1)!.graph.nodes.find((n) => n.id === text.id)!.config!.value, "first");
});

test("composite authoring rejects message-linked selections at preview and Host save boundaries", async t => {
  const pack = parsePackManifest(mutation((_pack, node) => {
    node.faces = ["run", "message"]; node.messagePort = { send: true, receive: true };
  }));
  t.after(registerPackManifest(pack));
  const doc = emptyDocument(), group = newNode("group", 0, 0);
  const a = newFlowNode("spec-packs/relay", 0, 0), b = newFlowNode("spec-packs/relay", 400, 0);
  a.parentId = b.parentId = group.id;
  doc.nodes = [group, a, b];
  doc.messageLinks = [{ id: "channel", a: { nodeId: a.id, portId: "message" }, b: { nodeId: b.id, portId: "message" },
    direction: "both", enabled: false, delivery: { a: { whenBusy: "next-step", whenIdle: "hold" }, b: { whenBusy: "next-step", whenIdle: "hold" } },
    limits: { maxHops: 8, perMinute: 20 } }];
  assert.deepEqual(checkDocument(doc, { mode: "edit" }), []);
  assert.throws(() => compositeGraphSchema.parse(doc), /Composite nodes do not support message links/);
  const request = { id: "linked", title: "Linked", description: "", expectedVersion: 0, nodeIds: [group.id], ports: [], params: [] };
  const before = structuredClone(doc), store = new CompositeService(() => [], memoryTable<string>(), () => {});
  t.after(() => store.dispose());
  for (const ids of [[group.id], [a.id], [a.id, b.id]]) {
    assert.throws(() => compositeCandidates(doc, ids), /Composite nodes do not support message links/);
    assert.throws(() => captureComposite(doc, { ...request, nodeIds: ids }), /Composite nodes do not support message links/);
  }
  await assert.rejects(store.save(doc, request), /Composite nodes do not support message links/);
  assert.deepEqual(doc, before);
  assert.equal(store.definitions.size, 0);
  const unrelated = newFlowNode("flowspace/constant", 800, 0); doc.nodes.push(unrelated);
  assert.doesNotThrow(() => compositeCandidates(doc, [unrelated.id]));
});

test("inline QuickJS scripts enforce reviewed bytes, share sandbox capabilities and export equivalent fresh packs", async (t) => {
  const workspace = await temporary(t);
  home(t, workspace);
  const grants = new ScriptGrants(memoryTable<string>()),
    state = memoryTable<import("../src/sdk/index.ts").JsonValue>();
  const logs: string[] = [],
    tainted = new Set<string>(),
    executors = new Map<string, NodeExecutor>();
  const catalog = new HostCatalog(() => {});
  const service = new PackService({
    trust: packTrustFixture().store,
    catalog,
    workspaceRoots: () => [workspace],
    values: boundary,
    register: (type, exec) => {
      executors.set(type, exec);
      return () => {
        executors.delete(type);
      };
    },
    subprocess: () => undefined,
    log: assert.fail,
    tainted: (id) => tainted.delete(id),
    capability: ({ manifest }, nodeId, runId, callId) =>
      createCapabilityBridge(
        { pack: manifest, nodeId, canvasId: "main", runId, callId },
        {
          state,
          log: (_, s) => {
            logs.push(s);
          },
          progress: (_, s) => {
            logs.push(s!);
          },
          complete: async () => ({ text: "model" }),
          readVariable: async () => "variable",
          fetchHttp: async () => {
            tainted.add(callId);
            return "network";
          },
          readFile: async () => "file",
        },
      ),
  });
  t.after(async () => {
    await service.dispose();
    catalog.dispose();
  });
  const node = newFlowNode("flowspace/script", 0, 0);
  const step: RunStep = {
    id: "inline-call",
    nodeId: node.id,
    requestId: "test",
    iteration: 1,
    state: "running",
    createdAt: 1,
    task: "",
    sources: [],
  };
  const run = (n = node) =>
    (n === node ? service.scriptExecutor(grants) : executors.get(n.flowType!)!)(n, step, signal, { runId: "run" });
  assert.deepEqual(node.config?.permissions, {});
  for (const [call, reason] of [
    ["ctx.llm.complete({userText:'x'})", /模型权限/],
    ["ctx.vars.get('name')", /变量权限/],
    ["ctx.http.fetch('https://example.com')", /网络权限/],
    ["ctx.files.read('a')", /文件访问权限/],
  ] as const) {
    node.config!.code = `export default { async run(req,ctx){ await ${call}; return {outputs:{out:'bad'}} } }`;
    await assert.rejects(run(), reason);
  }
  node.config!.code = "export default async function run(req,ctx){while(true){} }";
  node.config!.timeoutMs = 25;
  await assert.rejects(run(), /timeout|timed out|interrupt/i);
  delete node.config!.timeoutMs;
  node.config!.inputs = [
    { id: "a", dataType: "text" },
    { id: "b", dataType: "text" },
  ];
  node.config!.outputs = [
    { id: "result", dataType: "text" },
    { id: "count", dataType: "text" },
  ];
  node.config!.permissions = { llm: true, hosts: ["example.com"], vars: "read", files: "workspace-read" };
  node.config!.code = `export async function run({inputs},ctx){
    const n=(await ctx.state.get('node','count')??0)+1; await ctx.state.put('node','count',n);
    await ctx.log('info','called'); await ctx.progress(1,'complete');
    const text=[inputs.a,inputs.b,(await ctx.llm.complete({userText:'x'})).text,await ctx.vars.get('x'),await ctx.files.read('a'),await ctx.http.fetch('https://example.com')].join('/');
    return {outputs:{result:text,count:String(n)},summary:text,routes:['result','count']}; }`;
  step.sources = ["one", "two"].map((value) => snapshotWithContent(node, { dataType: "text", value }));
  step.sourcePorts = ["a", "b"];
  assert.ok(grants.gate(node, step)?.awaiting.humanOnly);
  await assert.rejects(run(), /授权/);
  await grants.approve(node, grants.review(node).hash);
  const output = await run();
  assert.ok("output" in output);
  assert.equal(output.output, "one/two/model/variable/file/network");
  assert.deepEqual(output.routes, ["result", "count"]);
  assert.equal(output.portOutputs!.count!.text, "1");
  assert.equal(output.portOutputs!.result!.taint, "untrusted");
  assert.deepEqual(logs, ["called", "complete"]);
  assert.ok(executionGate(node, step, node, { tainted: true })?.awaiting);
  const later = await run();
  assert.ok("output" in later);
  assert.equal(later.portOutputs!.count!.text, "2");
  await service.exportScript(node, { nodeId: node.id, workspace, id: "exported-script", title: "Exported" });
  const scanned = await scanPackDirectory(
    join(workspace, ".flowspace", "packs", "exported-script"),
    "workspace",
    workspace,
  );
  await import(pathToFileURL(join(scanned.packDir, "self.test.mjs")).href);
  assert.deepEqual(scanned.manifest.permissions, node.config!.permissions);
  assert.equal(catalog.snapshot().packs.find((p) => p.id === "exported-script")?.trustState, "untrusted");
  await service.trust("exported-script");
  const packed = await run(newFlowNode("exported-script/script", 0, 0));
  assert.ok("output" in packed);
  assert.equal(packed.output, output.output);
  assert.equal(packed.portOutputs!.count!.text, "1");
  const hash = grants.review(node).hash;
  node.config!.code += "\n";
  await assert.rejects(grants.approve(node, hash), /changed/);
  await assert.rejects(run(), /授权/);
  await grants.approve(node, grants.review(node).hash);
  node.config!.permissions = { vars: "read" };
  await assert.rejects(run(), /授权/);
  node.config!.permissions = {};
  node.config!.code = "export default {run(){return {outputs:{result:'pure'}}}}";
  step.sources[0]!.taint = "untrusted";
  const inherited = await run();
  assert.ok("output" in inherited);
  assert.equal(inherited.source.taint, "untrusted");
});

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

test("live declarations replace stale saved ports while removal retains the fallback", t => {
  const pack = mutation((_pack, node) => {
    (node.configSchema.properties as Record<string, unknown>).names = { type: "array", items: { type: "string" } };
    node.ports.push({ kind: "each", field: "names", role: "continuation", direction: "out", dataType: "text" });
  });
  let dispose = registerPackManifest(pack);
  t.after(dispose);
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
  t.after(dispose);
  assert.deepEqual(portsOf(node).map((port) => port.id), ["replacement"]);
  dispose();
});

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
  assert.equal(snapshot.nodes.filter(node => node.flowType.startsWith("flowspace/")).length, 29);
  assert.equal(snapshot.nodes.filter(node => node.flowType.startsWith(manifest.id + "/")).length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot);
  snapshot.nodes.find(node => node.flowType === manifest.contributes.nodes![0].flowType)!.ports.length = 0;
  assert.ok(catalog.snapshot().nodes.find(node => node.flowType === manifest.contributes.nodes![0].flowType)!.ports.length);
  unregister();
  await Promise.resolve();
  assert.equal(changes, 2);
  assert.equal(catalog.snapshot().nodes.some(node => node.flowType.startsWith(manifest.id + "/")), false);
});

const router = parsePackManifest(JSON.parse(await readFile(new URL("./fixtures/packs/demo.keyword-router/pack.json", import.meta.url), "utf8")));

function catalog(revision: number, packs: PackManifest[] = [router]): CatalogResponse {
  return {
    catalogRevision: revision,
    packs: packs.map((pack) => ({ id: pack.id, version: pack.version, title: pack.title, runtime: pack.runtime,
      location: "user", trustState: "trusted", devMode: false, permissions: pack.permissions })),
    nodes: packs.flatMap((pack) => pack.contributes.nodes ?? []), types: packs.flatMap((pack) => pack.contributes.types ?? []),
    converters: [], widgets: {},
  };
}

test("client catalog coalesces concurrent reads and updates online ports without changing built-ins", async (t) => {
  let reads = 0;
  let reply = catalog(1);
  let release!: (value: CatalogResponse) => void;
  const builtin = descriptorOf("flowspace/condition");
  const version = catalogVersion;
  const client = new ClientCatalog(() => {
    reads++;
    return reads === 1 ? new Promise((resolve) => { release = resolve; }) : Promise.resolve(reply);
  });
  t.after(() => client.dispose());
  const first = client.synchronize(1), duplicate = client.synchronize(1);
  assert.equal(reads, 1);
  release(reply);
  await Promise.all([first, duplicate]);
  await client.synchronize(1);
  assert.equal(reads, 1);
  assert.ok(catalogVersion > version);
  assert.equal(descriptorOf("flowspace/condition"), builtin);
  const node = newFlowNode("demo.keyword-router/route", 0, 0);
  const old = hydrateCanvasPorts({ ...emptyDocument(), nodes: [node] });
  const retained = structuredClone(old.nodes[0].resolvedPorts);
  const nextPack = structuredClone(router);
  nextPack.contributes.nodes![0].ports = nextPack.contributes.nodes![0].ports.filter((port) => !(port.kind === "fixed" && port.id === "else"));
  reply = catalog(2, [nextPack]);
  await client.synchronize(2);
  assert.equal(reads, 2);
  assert.equal(portsOf(old.nodes[0]).some((port) => port.id === "else"), false, "live declarations supersede stored ports");
  const next = hydrateCanvasPorts(old);
  assert.deepEqual(old.nodes[0].resolvedPorts, retained, "catalog updates never mutate an undo snapshot");
  assert.equal(next.nodes[0].resolvedPorts?.some((port) => port.id === "else"), false);
  client.dispose();
  assert.deepEqual(portsOf(next.nodes[0]), next.nodes[0].resolvedPorts, "unloaded packs preserve the last known ports");
});

const packIds = ["demo.keyword-router", "demo.collection-tools", "demo.tracker", "demo.feed-trigger", "py-csv"];

const fixtures: PackManifest[] = await Promise.all(packIds.map(async (id) =>
  parsePackManifest(JSON.parse(await readFile(new URL("./fixtures/packs/" + id + "/pack.json", import.meta.url), "utf8"))),
));

test("all five complete pack fixtures parse and every declared entry is present", async () => {
  assert.deepEqual(fixtures.map((pack) => pack.id), packIds);
  for (const pack of fixtures) {
    const code = await readFile(new URL("./fixtures/packs/" + pack.id + "/" + pack.entry, import.meta.url), "utf8");
    assert.ok(code.length > 0);
    for (const widget of Object.values(pack.contributes.widgets ?? {})) {
      assert.ok((await readFile(new URL("./fixtures/packs/" + pack.id + "/" + widget.entry, import.meta.url), "utf8")).length > 0);
    }
    for (const node of pack.contributes.nodes ?? []) {
      const config = node.flowType === "demo.keyword-router/route" ? { words: ["urgent", "billing"] } : {};
      assert.ok(evalPortTemplates(node.ports, config).length > 0, node.flowType);
    }
  }
  assert.equal(fixtures[4].contributes.types?.[0].id, "py-csv/dataset-handle", "custom package IDs do not require a dot");
});

const pack=(id:string,permissions:PackManifest["permissions"]={}):PackManifest=>({protocol:1,id,version:"1.0.0",title:id,runtime:"sandbox",permissions,contributes:{}});

const signal=new AbortController().signal;

test("capabilities deny undeclared variables, models, files and network before calling Host implementations",async()=>{
 let calls=0;const deps={state:{get:()=>undefined,put:async()=>{},delete:async()=>{}},log:()=>{},complete:async()=>{calls++;return{}},readFile:async()=>{calls++;return""},readVariable:async()=>{calls++;return""}};
 const bridge=createCapabilityBridge({pack:pack("aa"),nodeId:"n",canvasId:"c",callId:"x"},deps);
 for(const [method,params]of [["ctx.llm.complete",{userText:"x"}],["ctx.vars.get",{name:"x"}],["ctx.files.read",{locatorOrPath:"x"}],["ctx.http.fetch",{url:"https://example.com"}]] as const)
 await assert.rejects(bridge(method,params,signal));
 assert.equal(calls,0);
 const allowed=createCapabilityBridge({pack:pack("aa",{llm:true,vars:"read"}),nodeId:"n",canvasId:"c",callId:"x"},deps);
 await allowed("ctx.llm.complete",{userText:"x"},signal);await allowed("ctx.vars.get",{name:"x"},signal);assert.equal(calls,2);
 await assert.rejects(allowed("ctx.vars.set",{name:"x",value:1},signal));assert.equal(calls,2);
});

function packTrustFixture() {
  const manifest: PackManifest = { protocol: 1, id: "trust-spec", version: "1.0.0", title: "Trust", runtime: "sandbox", entry: "index.ts", permissions: {}, contributes: {} };
  const pack: ScannedPack = { manifest, warnings: [], packDir: "/tmp/trust-spec", location: "workspace", codeSha256: "a".repeat(64), permissionsHash: permissionsHash(manifest), files: ["pack.json", "index.ts"], sources: { "index.ts": "" }, widgets: {}, filesContent: {} };
  const records = new Map<string, TrustedPackRecord>();
  const store = new PackTrustStore({ get: id => records.get(id), entries: () => records.entries(),
    put: async (id, record) => { records.set(id, structuredClone(trustedPackSchema.parse(record))); } });
  return { pack, store, records };
}

const changed = (pack: ScannedPack, manifest: PackManifest): ScannedPack => ({ ...pack, manifest, codeSha256: "b".repeat(64), permissionsHash: permissionsHash(manifest) });

test("workspace packages are untrusted until explicit approval and byte changes revoke strict trust", async () => {
  const { pack, store } = packTrustFixture();
  assert.equal(store.status(pack), "untrusted");
  assert.equal(await store.acceptReload(pack), "untrusted");
  await assert.rejects(store.setDevMode(pack, true), /先确认/);
  await store.trust(pack); assert.equal(store.status(pack), "trusted");
  const edit = changed(pack, pack.manifest);
  assert.equal(await store.acceptReload(edit), "modified");
  assert.equal(store.status({ ...pack, packDir: "/tmp/a-different-workspace" }), "untrusted");
  await store.setEnabled(pack, false); assert.equal(await store.acceptReload(edit), "disabled");
  await store.setEnabled(pack, true); assert.equal(store.status(edit), "modified");
});

test("connection scope/domain/client expansion requires review while narrowing is safe", () => {
  const oauth: NonNullable<PackManifest["connections"]>[string] = { type: "oauth2-pkce", title: "OAuth", hosts: ["api.example.com", "cdn.example.com"],
    oauth2: { authorizeUrl: "https://auth.example.com/authorize", tokenUrl: "https://auth.example.com/token", scopes: ["read", "write"], client: "user-provided" } };
  const before = { runtime: "sandbox" as const, permissions: { connections: ["api"], files: "workspace-write" as const }, connections: { api: oauth } };
  assert.equal(permissionsExpanded(before, { ...before, permissions: { connections: ["api"], files: "workspace-read" },
    connections: { api: { ...oauth, hosts: ["api.example.com"], oauth2: { ...oauth.oauth2!, scopes: ["read"] } } } }), false);
  for (const connection of [{ ...oauth, hosts: ["attacker.example.com"] }, { ...oauth, allowUserBaseUrl: true },
    { ...oauth, oauth2: { ...oauth.oauth2!, scopes: ["read", "admin"] } },
    { ...oauth, oauth2: { ...oauth.oauth2!, tokenUrl: "https://other.example.com/token" } },
    { ...oauth, oauth2: { ...oauth.oauth2!, client: { clientId: "new" } } },
    { ...oauth, oauth2: { ...oauth.oauth2!, extraAuthParams: { audience: "other" } } }])
    assert.equal(permissionsExpanded(before, { ...before, connections: { api: connection } }), true);
});

const packValuesManifest: PackManifest = { protocol:1,id:"values-spec",version:"1.0.0",title:"Values",runtime:"sandbox",permissions:{},contributes:{nodes:[{
  flowType:"values-spec/echo",version:1,title:"Echo",family:"data",icon:"data",faces:["run"],configSchema:{type:"object"},capabilities:{},
  ports:[{kind:"fixed",id:"files",role:"reference",direction:"in",dataType:"file"},
    {kind:"fixed",id:"out",role:"continuation",direction:"out",dataType:"record"},
    {kind:"fixed",id:"ready",role:"continuation",direction:"out",dataType:"signal"}],
}]}};

const boundary: PackValueBoundary = { hydrate: async source=>source, freeze:async source=>source, resolveFile:async path=>"/workspace/"+path };

test("Host output boundary rejects malformed results and missing record payloads while allowing signal-only routing",async t=>{
  t.after(registerPackManifest(packValuesManifest));const node=newFlowNode("values-spec/echo",0,0);
  await assert.rejects(packNodeOutputs(node,{outputs:{out:[]}},boundary),/不一致/);
  await assert.rejects(packNodeOutputs(node,{outputs:{},routes:["out"]},boundary),/未返回/);
  await assert.rejects(packNodeOutputs(node,{outputs:[],summary:42} as never,boundary));
  const result=await packNodeOutputs(node,{outputs:{},routes:["ready"]},boundary);
  assert.deepEqual(result.portOutputs?.ready.content,{dataType:"signal",value:true});
  assert.deepEqual(result.routes,["ready"]);
});

test("a registered process handle still must match its declared outlet type",async t=>{
 const spec=structuredClone(packValuesManifest);spec.runtime="node";spec.contributes.types=[{id:"values-spec/one",title:"One",representation:"handle"},{id:"values-spec/two",title:"Two",representation:"handle"}];
 spec.contributes.nodes![0].ports=[{kind:"fixed",id:"out",role:"continuation",direction:"out",dataType:"values-spec/two"}];t.after(registerPackManifest(spec));const node=newFlowNode("values-spec/echo",0,0);
 await assert.rejects(packNodeOutputs(node,{outputs:{out:{kind:"handle",handleId:"registered",customType:"values-spec/one"}}},{...boundary,validateHandle:()=>{}}),/不一致/);
});

const packStoragePackIds = ["demo.keyword-router", "demo.collection-tools", "demo.tracker", "demo.feed-trigger", "py-csv"];

const packStorageFixtures = await Promise.all(packStoragePackIds.map(async id => parsePackManifest(JSON.parse(
  await readFile(new URL(`./fixtures/packs/${id}/pack.json`, import.meta.url), "utf8"),
))));

test("removed ports diagnose after cold load while missing packs preserve resolved ports and wires", t => {
  const pack = structuredClone(packStorageFixtures[0]), doc = emptyDocument();
  let dispose = registerPackManifest(pack);
  t.after(dispose);
  const route = newFlowNode(pack.contributes.nodes![0].flowType, 0, 0), agent = newNode("agent", 400, 0);
  doc.nodes = [route, agent];
  doc.edges = [{ ...newEdge(route.id, agent.id, "continuation"), sourcePort: "else" }];
  assert.deepEqual(checkDocument(doc, { mode: "edit" }), []);
  const stored = JSON.stringify(doc), originalPorts = structuredClone(route.resolvedPorts);
  dispose();
  const missing = documentSchema.parse(JSON.parse(stored));
  const missingProblems = checkDocument(missing, { mode: "load" });
  assert.ok(missingProblems.some(problem => problem.nodeId === route.id && problem.code === "flow_missing_pack"));
  assert.ok(missingProblems.some(problem => problem.edgeId === doc.edges[0].id));
  assert.deepEqual(portsOf(missing.nodes[0]), originalPorts);
  assert.deepEqual(missing.edges, doc.edges);
  pack.contributes.nodes![0].ports = pack.contributes.nodes![0].ports.filter(port => port.kind !== "fixed" || port.id !== "else");
  dispose = registerPackManifest(pack);
  t.after(dispose);
  const changed = documentSchema.parse(JSON.parse(stored));
  assert.ok(checkDocument(changed, { mode: "load" }).some(problem => problem.edgeId === doc.edges[0].id));
  assert.equal(portsOf(changed.nodes[0]).some(port => port.id === "else"), false);
  assert.equal(changed.edges.length, 1);
});

test("initial Host loading retains missing-pack canvas, templates and snapshots", async () => {
  const doc = emptyDocument(), missing = newFlowNode("acme.media/missing", 0, 0);
  missing.config = { preserved: true }; doc.nodes = [missing];
  const template = { id: "tpl", title: "Stored template", description: "", revision: 1, w: 400, h: 300,
    nodes: [structuredClone(missing)], edges: [], ports: [] };
  const snapshot = { id: "snap", title: "Stored snapshot", createdAt: 1,
    nodes: [structuredClone(missing)], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
  const tables = new Map<string, Map<string, unknown>>([
    ["documents", new Map([["main", doc]])], ["templates", new Map([["tpl", template]])], ["snapshots", new Map([["snap", snapshot]])],
  ]);
  const domain = { table(name: string) {
    const values = tables.get(name) ?? new Map(); tables.set(name, values);
    return { get: (id: string) => values.get(id), entries: () => values.entries(), put: async (id: string, value: unknown) => { values.set(id, value); } };
  } };
  const state = createHostState();
  await loadInitialHostState(domain as never, { trackWorktree() {} } as never, state);
  assert.deepEqual(state.doc.nodes[0].config, missing.config);
  assert.equal(state.doc.templates?.[0].nodes[0].flowType, missing.flowType);
  assert.equal(state.doc.snapshots?.[0].nodes[0].flowType, missing.flowType);
});

test("pack admission is inert until trust and disabling aborts an active capability call",async t=>{
 const directory = await mkdtemp(join(tmpdir(), "flowspace-pack-service-"));
 const old = process.env.DSH_HOME;
 process.env.DSH_HOME = directory;
 const folder=join(directory,"flowspace/packs/service-spec");await mkdir(folder,{recursive:true});
 await writeFile(join(folder,"pack.json"),JSON.stringify({protocol:1,id:"service-spec",version:"1.0.0",title:"Service",runtime:"sandbox",entry:"./index.js",permissions:{llm:true},contributes:{nodes:[{flowType:"service-spec/wait",version:1,title:"Wait",family:"data",icon:"data",faces:["run"],configSchema:{type:"object"},capabilities:{},ports:[{kind:"fixed",id:"in",role:"continuation",direction:"in",dataType:"text"},{kind:"fixed",id:"out",role:"continuation",direction:"out",dataType:"text"}]}]}}));
 await writeFile(join(folder,"index.js"),'globalThis.marker="guest"; export default {"service-spec/wait":{async run(req,ctx){await ctx.llm.complete({userText:"wait"});return {outputs:{out:"unsafe late output"}}}}};');
 const records=new Map(),executors=new Map<string,NodeExecutor>();const catalog=new HostCatalog(()=>{});let bridgeStarted!:()=>void;const started=new Promise<void>(resolve=>{bridgeStarted=resolve});let calls=0;
 const service=new PackService({trust:new PackTrustStore({get:key=>records.get(key),put:async(key,value)=>{records.set(key,value)},entries:()=>records.entries()}),catalog,workspaceRoots:()=>[],values:{hydrate:async source=>source,freeze:async source=>source},
 register:(type,executor)=>{executors.set(type,executor);return()=>executors.delete(type)},capability:()=>async(_method,_params,signal)=>{calls++;bridgeStarted();await new Promise<void>((_resolve,reject)=>signal.addEventListener("abort",()=>reject(signal.reason),{once:true}));return null;},log:()=>{}});
 t.after(async () => {
   try { await service.dispose(); } finally {
     catalog.dispose();
     if (old === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = old;
     await rm(directory, { recursive: true, force: true });
   }
 });
 await service.reload();assert.equal(executors.size,0);assert.equal(calls,0);assert.equal(catalog.snapshot().packs[0].trustState,"untrusted");
 await service.trust("service-spec");assert.equal(executors.size,1);
 const node=newFlowNode("service-spec/wait",0,0),source=snapshotWithContent(node,{dataType:"text",value:"in"});const step:RunStep={id:"step",nodeId:node.id,requestId:"req",iteration:1,task:"",sources:[source],sourcePorts:["in"],state:"running",createdAt:1};
 const pending=executors.get(node.flowType!)!(node,step,new AbortController().signal,{runId:"run"});const rejected=assert.rejects(pending);
 await started;await service.setEnabled("service-spec",false);await rejected;assert.equal(executors.size,0);assert.equal(calls,1);assert.equal(catalog.snapshot().packs[0].trustState,"disabled");
});

test("published Typert preserves SDK template literal constraints on the RPC boundary", () => {
  const method = (TYPERT as { invocations: readonly InvocationDescriptor[] }).invocations
    .find(method => method.namespace === "flowspace" && method.method === "save");
  assert.ok(method && isTypertRemoteMethod(method));
  const schema = method.input({ strict: true }).create();
  const document = emptyDocument();
  const node = newFlowNode("demo/typed", 0, 0);
  document.nodes.push(node);
  node.resolvedPorts = [{ id: "out", role: "continuation", direction: "out", dataType: "demo/value", typeGroup: "$T", allowedTypes: ["demo/value"] }];
  assert.deepEqual(schema.parse({ document }), { document });
  for (const invalid of [
    { dataType: "unqualified" }, { typeGroup: "T" }, { allowedTypes: ["unqualified"] },
  ]) {
    assert.throws(() => schema.parse({ document: { ...document, nodes: [{ ...node,
      resolvedPorts: [{ ...node.resolvedPorts![0], ...invalid }],
    }] } }));
  }
});

const packageRoot = dirname(fileURLToPath(import.meta.resolve("dsh-flowspace/package.json")));

const packScannerManifest = (id = "scanner-spec"): PackManifest => ({ protocol: 1, id, version: "1.0.0", title: "Scanner", runtime: "sandbox",
  entry: "./index.ts", permissions: {}, contributes: { nodes: [{ flowType: `${id}/node`, version: 1, family: "data", icon: "braces",
    title: "Node", faces: ["run"], configSchema: { type: "object" }, capabilities: {},
    ports: [{ kind: "fixed", id: "out", role: "continuation", direction: "out", dataType: "text" }] }] } });

async function temporary(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "flowspace-pack-scanner-"));
  const expected = resolve(directory);
  t.after(async () => {
    assert.equal(resolve(directory), expected);
    assert.ok(expected.startsWith(resolve(tmpdir())));
    await rm(expected, { recursive: true, force: true });
  });
  return directory;
}

async function writePack(directory: string, id = "scanner-spec", code = "globalThis.SHOULD_NOT_RUN = true; throw new Error('must stay static');") {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "pack.json"), JSON.stringify(packScannerManifest(id), null, 2));
  await writeFile(join(directory, "index.ts"), code);
}

function home(t: TestContext, directory: string) {
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = directory;
  t.after(() => { if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous; });
}

test("workspace scaffolds scan, run their bundled examples and enter development mode only on review", async t => {
  const workspace = await temporary(t); home(t, workspace);
  const catalog = new HostCatalog(() => {});
  const service = new PackService({ trust: packTrustFixture().store, catalog, workspaceRoots: () => [workspace],
    values: boundary, register: () => () => {}, capability: () => async () => null, subprocess: () => undefined, log: assert.fail });
  t.after(async () => { await service.dispose(); catalog.dispose(); });
  for (const template of ["sandbox-step", "sandbox-poll-trigger", "python-process"] as const) {
    const id = "new-" + template;
    await service.create({ workspace, id, template, title: "My node", description: "Example" });
    const directory = join(workspace, ".flowspace", "packs", id);
    const scanned = await scanPackDirectory(directory, "workspace", workspace);
    assert.equal(parsePackManifest(scanned.manifest).title, "My node");
    assert.equal(await isStockScaffold(scanned), true);
    if (template !== "python-process") await import(pathToFileURL(join(directory, "self.test.mjs")).href);
    const summary = () => catalog.snapshot().packs.find(pack => pack.id === id)!;
    assert.equal(summary().trustState, "untrusted"); assert.equal(summary().suggestDevMode, true);
    assert.equal(descriptorOf(scanned.manifest.contributes.nodes![0].flowType), undefined);
    await service.trust(id);
    assert.equal(summary().trustState, "trusted"); assert.equal(summary().devMode, true);
    if (template !== "python-process") {
      const node = newFlowNode(scanned.manifest.contributes.nodes![0].flowType, 0, 0);
      const result = template === "sandbox-step"
        ? await service.invokeFace(node, "run", { callId: "step", inputs: {} }, signal)
        : await service.invokeFace(node, "poll", { callId: "poll", cursor: 0 }, signal);
      if (template === "sandbox-step") assert.deepEqual(result, { outputs: { out: "Hello, world" } });
      else assert.deepEqual(result, { cursor: 1, events: [await service.invokeFace(node, "sample", { callId: "sample" }, signal)] });
    }
    if (template !== "sandbox-step") continue;
    const manifest = scanned.manifest;
    manifest.permissions.llm = true;
    await writeFile(join(directory, "pack.json"), JSON.stringify(manifest));
    await service.reload(); assert.equal(summary().trustState, "modified");
    assert.equal(descriptorOf(manifest.contributes.nodes![0].flowType), undefined);
  }
});

test("scaffolding rejects invalid destinations, concurrent duplicate creation, and existing manifest IDs", async t => {
  const workspace = await temporary(t); home(t, workspace);
  const request = { workspace, id: "new-pack", title: "New", template: "sandbox-step" as const };
  const create = (id: string) => scaffoldPack({ ...request, id }, [workspace]);
  for (const id of ["../escape", "AA", "a", "flowspace", "node_modules", "con", "trailing."])
    await assert.rejects(create(id), /reserved pack directory ID/);
  await assert.rejects(scaffoldPack({ ...request, workspace: dirname(workspace) }, [workspace]), /Unknown workspace/);
  const racing = await Promise.allSettled([create(request.id), create(request.id)]);
  assert.equal(racing.filter(result => result.status === "fulfilled").length, 1);
  await writePack(join(workspace, ".flowspace/packs/other-directory"), "alias-id");
  await assert.rejects(create("alias-id"), /already exists/);
  const alternate = join(workspace, "other"); await mkdir(alternate);
  await symlink(workspace, join(alternate, ".flowspace"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(scaffoldPack({ ...request, workspace: alternate }, [alternate]), /workspace directory/);
});

test("ignored contributions warn individually in scan and catalog while the pack still activates", async t => {
  const workspace = await temporary(t); home(t, workspace);
  const directory = join(workspace, "flowspace/packs/warning-spec"); await writePack(directory, "warning-spec");
  const file = join(directory, "pack.json"); const manifest = JSON.parse(await readFile(file, "utf8"));
  const catalog = new HostCatalog(() => {});
  const service = new PackService({ trust: packTrustFixture().store, catalog, workspaceRoots: () => [], values: boundary,
    register: () => () => {}, capability: () => async () => null, subprocess: () => undefined, log: assert.fail });
  t.after(async () => { await service.dispose(); catalog.dispose(); });
  assert.deepEqual((await scanPackDirectory(directory)).warnings, []);
  Object.assign(manifest.contributes, { templates: [], commands: [], locales: {}, agentStrategies: [] });
  await writeFile(file, JSON.stringify(manifest)); assert.deepEqual((await scanPackDirectory(directory)).warnings, []);
  Object.assign(manifest.contributes, { templates: [], commands: [], locales: { zh: { hi: "你好" } }, agentStrategies: [1] });
  await writeFile(file, JSON.stringify(manifest)); await service.reload(); await service.trust("warning-spec");
  const scanned = await scanPackDirectory(directory), summary = catalog.snapshot().packs[0];
  assert.deepEqual(scanned.manifest.contributes, manifest.contributes);
  assert.equal(summary.trustState, "trusted"); assert.deepEqual(summary.warnings, scanned.warnings);
  assert.deepEqual(summary.warnings?.map(message => message.split(" ")[0]),
    ["contributes.agentStrategies"]);
});

test("authoring examples pass their bundled offline tests against the shipped entries", async () => {
  for (const id of ["minimal-step", "gmail", "editorial"]) {
    const root = new URL(`../../../examples/packs/${id}/`, import.meta.url);
    assert.equal((await scanPackDirectory(fileURLToPath(root))).manifest.id, id);
    await import(new URL("self.test.mjs", root).href);
  }
});

test("static scanning never executes entry code and hashes deterministic UTF-8 sorted paths and bytes", async t => {
  const directory = await temporary(t); await writePack(directory);
  await mkdir(join(directory, "nested"));
  await writeFile(join(directory, "nested", "中文.txt"), "content");
  const scanned = await scanPackDirectory(directory);
  assert.equal((globalThis as { SHOULD_NOT_RUN?: boolean }).SHOULD_NOT_RUN, undefined);
  const expected = createHash("sha256");
  for (const name of [...scanned.files].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))))
    expected.update(name).update("\0").update(await readFile(join(directory, name))).update("\0");
  assert.equal(scanned.codeSha256, expected.digest("hex"));
  assert.ok(scanned.files.includes("pack.json"));
  assert.equal(scanned.sources["index.ts"], await readFile(join(directory, "index.ts"), "utf8"));
  assert.equal(scanned.sources["nested/中文.txt"], undefined);
  assert.equal(scanned.codeSha256, (await scanPackDirectory(directory)).codeSha256);
  await writeFile(join(directory, "nested", "中文.txt"), "changed");
  assert.notEqual(scanned.codeSha256, (await scanPackDirectory(directory)).codeSha256);
});

test("external junctions and loops are rejected while internal links are hashed at their relative names", async t => {
  const root = await temporary(t), directory = join(root, "pack"), outside = join(root, "outside");
  await writePack(directory); await mkdir(outside); await writeFile(join(outside, "payload.js"), "outside");
  await symlink(outside, join(directory, "escape"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(scanPackDirectory(directory), /链接越过/);
  await rm(join(directory, "escape"));
  await mkdir(join(directory, "inside")); await writeFile(join(directory, "inside", "data.txt"), "inside");
  await symlink(join(directory, "inside"), join(directory, "alias"), process.platform === "win32" ? "junction" : "dir");
  const scanned = await scanPackDirectory(directory);
  assert.ok(scanned.files.includes("alias/data.txt"));
  await symlink(directory, join(directory, "inside", "loop"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(scanPackDirectory(directory), /循环/);
});

test("watching coalesces source edits and closes all watches on disposal", async t => {
  const root = await temporary(t); home(t, join(root, "dsh"));
  const directory = join(resolveDshHome(), "flowspace", "packs", "a"); await writePack(directory);
  const hashes: string[] = [], errors: unknown[] = [];
  const scanner = new PackScanner({ workspaceRoots: () => [], packageRoot, debounceMs: 15, onScan: result => { hashes.push(result.packs[0].codeSha256); }, onError: error => errors.push(error) });
  t.after(() => scanner.dispose()); await scanner.start();
  const first = hashes[0];
  await writeFile(join(directory, "index.ts"), "one"); await writeFile(join(directory, "index.ts"), "two");
  const deadline = Date.now() + 5000;
  while (hashes.length === 1 && Date.now() < deadline) await delay(5);
  assert.equal(hashes.length, 2); assert.notEqual(hashes[1], first); assert.deepEqual(errors, []);
  scanner.dispose(); await writeFile(join(directory, "index.ts"), "three"); await delay(40);
  assert.equal(hashes.length, 2);
});

async function editorialFixture(t: TestContext, runtime: "sandbox" | "python" = "sandbox") {
  const workspace = await temporary(t); home(t, workspace);
  const directory = join(workspace, "flowspace", "packs", "editorial");
  await cp(fileURLToPath(new URL("../../../examples/packs/editorial/", import.meta.url)), directory, { recursive: true });
  const path = join(directory, "pack.json"), manifest = JSON.parse(await readFile(path, "utf8")) as PackManifest;
  if (runtime === "python") {
    manifest.runtime = runtime; manifest.readOnlyEntry = manifest.entry; manifest.entry = "native.py";
    await writeFile(join(directory, "native.py"), 'raise RuntimeError("Native entry must stay unloaded")');
    await writeFile(path, JSON.stringify(manifest));
  }
  const catalog = new HostCatalog(() => {}), handlers = new Map<string, NodeExecutor>();
  const progress: string[] = [], writes: unknown[] = [], success = new Map<string, RunStep>();
  const service = new PackService({ trust: packTrustFixture().store, catalog, workspaceRoots: () => [], values: boundary,
    register: (type, handler) => { handlers.set(type, handler); return () => { handlers.delete(type); }; },
    capability: () => async (method, params) => {
      if (method === "ctx.progress") progress.push(String(params.detail));
      else if (method === "ctx.state.put") writes.push(params.value);
      else assert.fail("Unexpected capability: " + method);
      return null;
    }, previousSuccess: id => success.get(id), subprocess: () => { throw new Error("Unexpected native process"); }, log: assert.fail });
  t.after(async () => { await service.dispose(); catalog.dispose(); });
  await service.reload(); assert.deepEqual(catalog.snapshot().commands, []);
  await service.trust("editorial");
  const execute: NodeExecutor = (node, step, signal, options) => handlers.get(node.flowType!)!(node, step, signal, options);
  return { catalog, service, execute, progress, success, writes, manifest, directory };
}

test("a weather poll refreshes all reference outlets without dispatching a run, preserving state taint and outlet caches", async t => {
  const workspace = await temporary(t); home(t, workspace);
  const dir = join(workspace, "flowspace", "packs", "weather-slots");
  await cp(fileURLToPath(new URL("./fixtures/packs/weather-slots/", import.meta.url)), dir, { recursive: true });
  const catalog = new HostCatalog(() => {}), tainted = new Set<string>();
  const rows = memoryTable<import("../src/sdk/index.ts").JsonValue>();
  let reads = 0, polls = 0;
  const service = new PackService({ trust: packTrustFixture().store, catalog, workspaceRoots: () => [], values: boundary,
    register: () => () => {}, subprocess: () => undefined, log: assert.fail, tainted: id => tainted.delete(id),
    capability: (pack, nodeId, runId, callId) => {
      const state = packStateAccess(rows, () => tainted.has(callId), () => { tainted.add(callId); });
      return createCapabilityBridge({ pack: pack.manifest, nodeId, runId, callId, canvasId: "weather" }, {
        log: () => {}, state: { ...state, get: key => { reads++; return state.get(key); } },
        fetchHttp: async () => { polls++; tainted.add(callId); return { data: { temp: `${20 + polls} °C`, advice: `Forecast ${polls}` } }; },
      });
    },
  });
  t.after(async () => { await service.dispose(); catalog.dispose(); });
  await service.reload(); await service.trust("weather-slots");
  const weather = newFlowNode("weather-slots/current", 0, 0), clock = triggerFixture();
  weather.trigger = { enabled: true, intervalSec: 10 }; clock.doc.nodes = [weather]; clock.doc.settings.automaticTriggers = true;
  clock.deps.invoke = (node, face, params, signal) => service.invokeFace(node, face, params, signal);
  t.after(() => clock.runtime.dispose());
  const read = (port?: string) => service.read(weather, new AbortController().signal, port);
  await clock.runtime.tick();
  const [temp, advice, same] = await Promise.all([read("temp"), read("advice"), read("temp")]);
  assert.deepEqual(temp, { type: "text", value: "21 °C", taint: "untrusted" });
  assert.deepEqual(advice, { type: "text", value: "Forecast 1", taint: "untrusted" });
  assert.deepEqual(same, temp); assert.equal(reads, 2);
  clock.advance(10_000); await clock.runtime.tick();
  assert.deepEqual(await read("advice"), { type: "text", value: "Forecast 2", taint: "untrusted" });
  assert.deepEqual(await read("temp"), { type: "text", value: "22 °C", taint: "untrusted" });
  assert.equal(reads, 4); assert.equal(polls, 2); assert.deepEqual(clock.runs, []); assert.deepEqual(clock.runtime.inbox(weather.id), []);
  assert.throws(() => parsePackReadResult(weather, "temp", { type: "list", value: [] }), /temp.*list.*text/);
  assert.deepEqual(await read(), await read("temp"));
});

test("legacy read faces can ignore the outlet, and named reads cannot invoke side effects", async t => {
  const workspace = await temporary(t); home(t, workspace);
  const dir = join(workspace, "flowspace", "packs", "read-contract"); await mkdir(dir, { recursive: true });
  const manifest = packScannerManifest("read-contract"), declaration = manifest.contributes.nodes![0];
  declaration.faces = ["read", "write"]; declaration.capabilities = { writableContainer: true };
  declaration.ports = ["a", "b"].map(id => ({ kind: "fixed", id, role: "reference", direction: "out", dataType: "text" }));
  declaration.configSchema = { type: "object", properties: { action: { type: "string" } } };
  await writeFile(join(dir, "pack.json"), JSON.stringify(manifest));
  await writeFile(join(dir, "index.ts"), `export default { "read-contract/node": { async read({config}, ctx) {
    const actions = { network: () => ctx.http.fetch('https://weather.example'), model: () => ctx.llm.complete({userText:'x'}),
      state: () => ctx.state.put('node','x',1), file: () => ctx.files.write('x','x'), handle: () => ctx.handles.register('read-contract/object', {}) };
    if (config.action) await actions[config.action](); return { type:'text', value:'shared legacy value' };
  }, write() { return { summary:'Updated' }; } } };`);
  const catalog = new HostCatalog(() => {});
  const service = new PackService({ trust: packTrustFixture().store, catalog, workspaceRoots: () => [], values: boundary,
    register: () => () => {}, capability: () => async method => assert.fail(method), subprocess: () => undefined, log: assert.fail });
  t.after(async () => { await service.dispose(); catalog.dispose(); });
  await service.reload(); await service.trust(manifest.id);
  const node = newFlowNode(declaration.flowType, 0, 0), signal = new AbortController().signal;
  for (const port of [undefined, "a", "b"]) assert.deepEqual(await service.read(node, signal, port), { type: "text", value: "shared legacy value" });
  const peer = { ...node, id: "peer" }, a = service.read(node, signal, "a"), b = service.read(node, signal, "b"), other = service.read(peer, signal, "a");
  await other;
  await service.invokeFace(node, "write", { callId: "write-test" }, signal);
  assert.notEqual(service.read(node, signal, "a"), a); assert.notEqual(service.read(node, signal, "b"), b);
  assert.equal(service.read(peer, signal, "a"), other);
  await Promise.all([service.read(node, signal, "a"), service.read(node, signal, "b")]);
  for (const action of ["network", "model", "state", "file", "handle"]) {
    node.config = { action }; await assert.rejects(service.read(node, signal, "a"), /read 面不允许|Handles require/);
  }
});

test("trusted editorial declarations localize, edit atomically in QuickJS and leave the native entry unloaded", async t => {
  const f = await editorialFixture(t, "python"), catalog = f.catalog.snapshot();
  const draft = newFlowNode("editorial/draft", 0, 0), review = newFlowNode("editorial/review", 330, 0);
  const meta = catalog.nodes.find(n => n.flowType === draft.flowType)!;
  assert.deepEqual([catalog.packs[0].title, meta.title, meta.ui!.title.label, meta.actions![0].label,
    catalog.templates![0].title, catalog.commands![0].title].map(s => [localizedText(s!, "en-GB"), localizedText(s!, "zh-CN")]),
    [["Editorial desk", "编辑台"], ["Editorial draft", "稿件草稿"], ["Working title", "稿件标题"], ["Mark ready", "标为就绪"], ["Review a draft", "稿件审阅流程"], ["Mark ready", "标为就绪"]]);
  assert.equal(defaultSlotForSource(draft), "context");
  for (const slot of ["context", "identity", "skill", "inject"] as const) assert.equal(canPlugSlot(draft, slot).ok, true);
  for (const slot of ["identity", "skill"] as const) assert.equal(canPlugSlot(draft, slot, { taint: "untrusted" }).ok, false);
  const portable = structuredClone(f.manifest);
  portable.contributes.templates![0].nodes[0].sessionId = "nonportable-session";
  assert.equal(portablePackTemplates(portable)[0].nodes[0].sessionId, undefined);
  portable.contributes.templates![0].edges[0].target = "missing-node";
  assert.throws(() => portablePackTemplates(portable));
  const old: import("../src/types.ts").FlowspaceDocument = { ...emptyDocument(), nodes: [draft, review], edges: [] }, next = structuredClone(old);
  next.nodes[0].config = { title: "  Edition  ", extra: true };
  const edge = newEdge(draft.id, review.id, "continuation"); next.edges = [edge];
  await resolvePackEdit(f.service, old, next);
  assert.equal(next.nodes[0].config.title, "Edition"); assert.ok(portsOf(next.nodes[0]).some(p => p.id === "excerpt"));
  assert.equal(next.nodes[0].resolvedUi?.title.help, "1 connections");
  await assert.rejects(resolvePackEdit({ invokeFace: async () => ({ configPatch: { title: 12 } }) }, old, structuredClone(next)));
  await assert.rejects(resolvePackEdit({ invokeFace: async (_n, face) => face === "define" ? { ports: [
    { id: "bad", role: "reference", direction: "out", dataType: "text" }, { id: "bad", role: "reference", direction: "out", dataType: "text" }] } : {} }, old, structuredClone(next)), /Duplicate/);
  const hook = join(f.directory, "index.mjs");
  const original = await readFile(hook, "utf8");
  const note = newNode("note", 0, 0), rejected = { ...structuredClone(next), nodes: [...structuredClone(next.nodes), note], edges: [edge, newEdge(draft.id, note.id, "continuation")] };
  await assert.rejects(resolvePackEdit(f.service, next, rejected), /editorial review first/);
  assert.equal(next.edges.length, 1);
  assert.deepEqual(await f.service.neededPorts(newFlowNode("editorial/first", 0, 0), { sources: [] }, ["primary", "extra"]), ["primary"]);
  const invalid = structuredClone(f.manifest); invalid.contributes.commands![0].actionId = "undeclared";
  assert.throws(() => parsePackManifest(invalid), /Unknown command action/);
  await writeFile(hook, original.replace('fingerprint: ({ config }) => config.title || null', 'fingerprint: async (_req, ctx) => await ctx.state.put("node", "probe", true)'));
  await f.service.reload(); await f.service.trust("editorial");
  await assert.rejects(f.service.invokeFace(draft, "fingerprint", { callId: "readonly", inputs: {} }, AbortSignal.timeout(2000)), /state|put|undefined/);
  delete invalid.readOnlyEntry; assert.throws(() => parsePackManifest({ ...invalid, contributes: { nodes: invalid.contributes.nodes } }), /readOnlyEntry/);
});

test("pack fingerprints reuse frozen tainted results, invalidate on input/config and honor forced reruns", async t => {
  const f = await editorialFixture(t), n = newFlowNode("editorial/draft", 0, 0), signal = new AbortController().signal;
  const step: RunStep = { id: "one", nodeId: n.id, requestId: "r", state: "running", iteration: 1, task: "", sources: [], createdAt: 0 };
  const actions = Object.assign(Object.create(FlowspaceService.prototype), { packs: f.service, taintedPackCalls: new Set<string>(), requireDocumentNode: () => n });
  assert.deepEqual(await actions.nodeAction({ nodeId: n.id, actionId: "publish", payload: "Ready" }), { configPatch: { title: "Ready" }, summary: "Draft marked ready" });
  await assert.rejects(actions.nodeAction({ nodeId: n.id, actionId: "undeclared" }), /未声明/);
  await assert.rejects(actions.nodeAction({ nodeId: n.id, actionId: "publish", payload: 8 }));
  const chunks: string[] = [];
  const run = async (forceRerun = false) => {
    const r = await f.execute(n, step, signal, { runId: "r", forceRerun, emit: async result => { chunks.push(result.output); } });
    assert.ok(!("awaiting" in r)); f.success.set(n.id, { ...step, state: "completed", cacheKey: r.cacheKey, portOutputs: r.portOutputs, output: r.output, routes: r.routes }); return r;
  };
  step.taint = "untrusted"; await run(); delete step.taint;
  assert.equal((await run()).source.taint, "untrusted"); assert.deepEqual(chunks, ["Draft · outline", "Draft · proof"]);
  n.config!.title = "Edited"; await run(); step.sources = [snapshotWithContent(n, { dataType: "text", value: "Input" })];
  assert.equal((await run()).output, "Input"); await run(true);
  assert.equal(f.progress.length, 4); assert.equal(chunks.length, 8);
  const entry = join(f.directory, "index.mjs"), text = await readFile(entry, "utf8");
  await writeFile(entry, text.replace('return output(title);', 'return output(title + " v2");'));
  await f.service.reload(); await f.service.trust("editorial");
  assert.equal((await run()).output, "Input v2"); assert.equal(f.progress.length, 5);
  n.config!.title = ""; await run(); await run(); assert.equal(f.progress.length, 7);
  n.config!.title = "Edited";
  assert.equal((await f.service.read(n, signal) as JsonObject).value, "Edited");
});

test("scheduler streams each yield, writes after approval, releases lazy joins and restores a pack form", async t => {
  const f = await editorialFixture(t), doc = emptyDocument();
  const [draft, reader, archive, review, first] = ["draft", "reader", "archive", "review", "first"].map(type => newFlowNode("editorial/" + type, 0, 0));
  draft.taint = "untrusted";
  doc.nodes = [draft, reader, archive, review, first];
  doc.edges = [{ ...newEdge(draft.id, reader.id, "continuation"), emitMode: "stream" }, newEdge(draft.id, archive.id, "continuation"),
    newEdge(draft.id, review.id, "continuation"), { ...newEdge(draft.id, first.id, "continuation"), targetPort: "primary" },
    { ...newEdge(review.id, first.id, "continuation"), targetPort: "extra" }];
  assert.deepEqual(checkDocument(doc, { mode: "edit" }), []);
  const runtime = { execute: (async (n, step, signal, options) => executionGate(n, step, n, { tainted: step.sources.some(s => s.taint === "untrusted") }) ?? await f.execute(n, step, signal, options)) as NodeExecutor };
  const store = { document: () => doc, changed: async () => {}, neededPorts: f.service.neededPorts.bind(f.service) };
  let scheduler = new Scheduler(runtime as never, store as never);
  t.after(() => scheduler.dispose());
  await scheduler.start({ kind: "single", nodeIds: [draft.id] });
  const run = scheduler.runs[0];
  async function until(predicate: () => boolean) {
    for (let i = 0; i < 400 && !predicate(); i++) await delay(5);
    assert.ok(predicate(), JSON.stringify(scheduler.runs[0].steps.map(s => [s.nodeId, s.state, s.error, s.output])));
  }
  await until(() => run.steps.filter(s => s.nodeId === reader.id && s.state === "completed").length === 3 && run.steps.some(s => s.nodeId === first.id && s.state === "completed"));
  assert.deepEqual(run.steps.filter(s => s.nodeId === reader.id).map(s => s.output), ["0 preview Draft · outline", "1 preview Draft · proof", "2 final Draft"]);
  assert.deepEqual(f.writes, []); const writing = run.steps.find(s => s.nodeId === archive.id)!;
  assert.equal(writing.executionApproval?.reason, "tainted"); await scheduler.answerHuman(run.id, writing.id, "execute");
  await until(() => writing.state === "completed"); assert.deepEqual(f.writes, ["Draft"]);
  await until(() => run.steps.some(s => s.nodeId === review.id && s.state === "awaiting" && !!s.human));
  const stored = structuredClone(run); await scheduler.dispose(); scheduler = new Scheduler(runtime as never, store as never, [stored]); await scheduler.recover();
  const form = derivePendingItems({ document: doc, runs: [stored], messages: [], native: [], triggers: [], triggerStatuses: [] }).find(p => p.kind === "human");
  assert.ok(form?.kind === "human"); assert.equal(form.humanKind, "review");
  const host = Object.assign(Object.create(FlowspaceService.prototype), { scheduler, pendingSources: () => ({ document: doc, runs: [stored], messages: [], native: [], triggers: [], triggerStatuses: [] }) });
  assert.deepEqual(form.actions.map(a => a.id), ["out"]);
  await host.resolvePending({ itemId: form.id, actionId: "out", payload: { text: "Approved" } });
  assert.equal(stored.steps.find(s => s.id === form.stepId)?.output, "Approved"); assert.equal(stored.steps.filter(s => s.nodeId === first.id).length, 1);
});

test("pack expansion validates selection, provenance, recursive ancestry and stable owners", async t => {
  const f = await editorialFixture(t), n = newFlowNode("editorial/outline", 0, 0); n.taint = "untrusted";
  const raw = await f.service.invokeFace(n, "expand", { callId: "expand" }, AbortSignal.timeout(2000)) as JsonObject;
  const run = () => ({ graph: { nodes: [structuredClone(n)], edges: [] }, roots: [n.id], participants: [n.id] }) as unknown as import("../src/types.ts").FlowspaceRun;
  const r = run(); await expandComposites(r, [n.id], new Map(), async instance => packExpansion(instance, raw));
  assert.equal(r.graph.nodes[0].id, n.id + "::title"); assert.equal(r.graph.nodes[0].taint, "untrusted"); assert.equal(r.graph.compositeOwners![r.graph.nodes[0].id].instanceId, n.id);
  assert.equal(n.flowType, "editorial/outline");
  assert.throws(() => packExpansion(n, { ...raw, nodes: [newNode("agent", 0, 0)] }), /Agent/);
  for (const [type, reason] of [["editorial/outline", /Recursive/], ["flowspace/script", /unauthorized/]] as const) {
    const child = { ...newFlowNode(type, 0, 0), id: "title" };
    await assert.rejects(expandComposites(run(), [n.id], new Map(), async inst => packExpansion(inst, { ...raw, nodes: [child] })), reason);
  }
});

test("pack writes retain provenance across cold reads without reinterpreting legacy JSON", async () => {
  const table = memoryTable<import("../src/sdk/index.ts").JsonValue>(), key = JSON.stringify(["pack", "node", "one", "result"]);
  const legacy = { taint: "untrusted", value: "old guest object" };
  await table.put(key, legacy);
  let marked = false;
  const state = () => packStateAccess(table, () => true, () => { marked = true; });
  assert.deepEqual(state().get(key), legacy); assert.equal(marked, false);
  await state().put(key, "archived"); assert.equal(state().get(key), "archived"); assert.equal(marked, true);
  await state().delete(key); assert.equal(state().get(key), undefined);
});

test("pack management page groups contributions by pack and filters by status and node text", () => {
  const summary = (id: string, trustState: CatalogResponse["packs"][number]["trustState"]): CatalogResponse["packs"][number] => ({
    id, version: "1.0.0", title: { zh: id + " 中文", en: id }, runtime: "sandbox", location: "user", trustState, devMode: false, permissions: {},
  });
  const packs = [summary("csv", "trusted"), summary("csv-extra", "modified"), summary("mail", "disabled"), summary("broken", "error")];
  const relay = manifest().contributes!.nodes![0];
  const catalog = {
    nodes: [{ ...relay, flowType: "csv/read" as const, title: { zh: "读取表格", en: "Read sheet" } }, { ...relay, flowType: "csv-extra/join" as const }],
    types: [{ id: "csv/table" as const, title: "Table", representation: "json" as const }, { id: "csv-extra/row" as const, title: "Row", representation: "json" as const }],
    converters: [{ from: "csv/table" as const, to: "list" as const, nodeFlowType: "csv/to-list" as const }],
  };

  const csv = packContributions(catalog, "csv");
  assert.deepEqual(csv.nodes.map(node => node.flowType), ["csv/read"], "a shared id prefix does not leak csv-extra nodes into csv");
  assert.deepEqual(csv.types.map(type => type.id), ["csv/table"]);
  assert.equal(csv.converters.length, 1);
  assert.deepEqual(packContributions(undefined, "csv"), { nodes: [], types: [], converters: [] });

  assert.deepEqual(packFilterCounts(packs), { all: 4, enabled: 1, attention: 2, disabled: 1 });
  assert.deepEqual(filterPacks(packs, catalog, "", "attention", "en").map(pack => pack.id), ["csv-extra", "broken"]);
  assert.deepEqual(filterPacks(packs, catalog, "read sheet", "all", "en").map(pack => pack.id), ["csv"], "node titles are searchable");
  assert.deepEqual(filterPacks(packs, catalog, "读取", "all", "zh").map(pack => pack.id), ["csv"]);
  assert.deepEqual(filterPacks(packs, catalog, "read sheet", "disabled", "en"), []);

  const visible = filterPacks(packs, catalog, "", "enabled", "en");
  assert.equal(selectedPackId(visible, "mail"), "csv", "a hidden selection falls back to the first visible pack");
  assert.equal(selectedPackId(visible, "csv"), "csv");
  assert.equal(selectedPackId([], "csv"), undefined);
});

test("pack management page summarizes fixed, repeated and conditional ports", () => {
  const node = manifest().contributes!.nodes![0];
  const { inputs, outputs } = nodePortLines({ ports: [
    ...node.ports,
    { kind: "each", field: "routes", role: "continuation", direction: "out", dataType: "signal" },
    { kind: "fixed", id: "audit", role: "event", direction: "out", label: { zh: "审计", en: "Audit" }, when: { field: "audit", eq: true } },
  ] }, "en");
  assert.deepEqual(inputs.map(line => [line.id, line.role, line.dataType, line.repeat]), [["item_*", "reference", "any", { kind: "grow", min: 1, max: 3 }]]);
  assert.deepEqual(outputs.map(line => [line.id, line.label, line.conditional, line.repeat?.kind]), [
    ["out", "out", false, undefined], ["routes:*", "routes", false, "each"], ["audit", "Audit", true, undefined],
  ]);
  assert.equal(outputs.find(line => line.id === "audit")?.dataType, "any");
  assert.equal(configFieldCount(node), 1);
  assert.equal(configFieldCount({ configSchema: { type: "object" } }), 0);
});
