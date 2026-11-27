import assert from "node:assert/strict";
import { Context } from "@deepseek-ai/cordis";
import nativeFs from "node:fs";
import { mkdtemp, mkdir, writeFile, realpath, rm } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { newFlowNode } from "../src/core/document.ts";
import { HostCatalog } from "../src/host/catalog.ts";
import { PackService } from "../src/host/packs/packService.ts";
import { PackScanner, scanPackDirectory } from "../src/host/packs/packScanner.ts";
import { PackTrustStore, type TrustedPackRecord } from "../src/host/packs/trustStore.ts";
import { NodeRunner } from "../src/host/packs/nodeRunner.ts";
import type { PackSubprocess } from "../src/host/packs/processSupervisor.ts";
import type { NodeExecutor } from "../src/core/nodes/types.ts";
import type { JsonObject, PackManifest, PackSummary } from "../src/sdk/index.ts";
import type { RunStep } from "../src/types.ts";

const dshRequire = createRequire(await realpath(fileURLToPath(new URL("../../../node_modules/@deepseek-ai/dsh/package.json", import.meta.url))));
const { default: LocalSubprocess } = await import(pathToFileURL(dshRequire.resolve("@deepseek-ai/dsh-subprocess-local")).href);
const signal = () => new AbortController().signal;
const packId = "step5-runtime";
const code = (text = "compass") => `export default {"${packId}/node": {
  async tool(req, ctx) {
    if(req.args && req.args.crash) process.exit(17);
    if(req.args && req.args.taint) await ctx.state.get('node', 'taint');
    if(req.args && req.args.fail) throw new Error('fixture failure');
    return {content:'${text}'};
  },
  async run(req, ctx) { await ctx.state.get('node', 'taint'); return {outputs:{out:'${text}'}}; },
  async read(req, ctx) { await ctx.state.get('node', 'taint'); return {text:'${text}'}; }
}};`;

async function fixture(t: TestContext, runtime: "node" | "sandbox" = "node") {
  const previousHome = process.env.DSH_HOME;
  const home = await mkdtemp(join(tmpdir(), "flowspace-step5-packs-"));
  process.env.DSH_HOME = home;
  const folder = join(home, "flowspace", "packs", packId);
  await mkdir(folder, { recursive: true });
  const manifest: PackManifest = { protocol: 1, id: packId, version: "1.0.0", title: "Step 5 runtime", runtime,
    entry: "./index.js", permissions: {}, contributes: { widgets: { panel: { entry: "./widget.html", surface: "card" } },
      nodes: [{ flowType: `${packId}/node`, version: 1, family: "data", icon: "braces", title: "Runtime node",
        faces: ["run", "tool", "read"], configSchema: { type: "object" }, capabilities: {},
        ports: [{ kind: "fixed", id: "out", role: "continuation", direction: "out", dataType: "text" }] }] } };
  await writeFile(join(folder, "pack.json"), JSON.stringify(manifest));
  await writeFile(join(folder, "index.js"), code());
  await writeFile(join(folder, "widget.html"), "<strong>Retained widget</strong>");
  const ctx = new Context(), plugin = ctx.plugin(LocalSubprocess);
  await new Promise<void>(resolve => setImmediate(resolve));
  const subprocess = ctx.get("subprocess") as PackSubprocess;
  const records = new Map<string, TrustedPackRecord>(), executors = new Map<string, NodeExecutor>(), taints = new Set<string>();
  const trust = new PackTrustStore({ get: key => records.get(key), put: async (key, value) => { records.set(key, value); }, entries: () => records.entries() });
  const states: Array<PackSummary["runtimeStatus"]> = [], errors: unknown[] = [];
  const catalog = new HostCatalog(() => { const summary = catalog.snapshot().packs.find(pack => pack.id === packId); if (summary) states.push(summary.runtimeStatus); });
  const service = new PackService({ trust, catalog, workspaceRoots: () => [], subprocess: () => subprocess,
    values: { hydrate: async source => source, freeze: async source => source },
    register: (flowType, executor) => { executors.set(flowType, executor); return () => { executors.delete(flowType); }; },
    tainted: callId => taints.delete(callId),
    capability: (_pack, _node, _run, callId) => async (method, params) => {
      assert.equal(method, "ctx.state.get");
      if (params.key === "taint") taints.add(callId);
      return "tainted source";
    }, log: error => errors.push(error),
  });
  t.after(async () => {
    await service.dispose(); catalog.dispose(); await plugin.dispose();
    if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome;
    const target = resolve(home);
    assert.ok(target.startsWith(resolve(tmpdir()) + sep));
    await rm(target, { recursive: true, force: true });
  });
  await service.reload();
  await service.trust(packId);
  const node = newFlowNode(`${packId}/node`, 0, 0);
  const summary = () => catalog.snapshot().packs.find(pack => pack.id === packId)!;
  const invoke = (args: JsonObject = {}, callId = crypto.randomUUID()) => service.invokeFace(node, "tool", { callId, args }, signal());
  return { home, folder, manifest, subprocess, service, trust, catalog, records, executors, taints, states, errors, node, summary, invoke };
}

function scanCounts(t: TestContext, folder: string, trust: PackTrustStore) {
  const readDirectory = nativeFs.promises.readdir;
  const paths: string[] = [];
  const fsSpy = t.mock.method(nativeFs.promises, "readdir", ((path: Parameters<typeof readDirectory>[0], ...args: unknown[]) => {
    paths.push(resolve(String(path)));
    return Reflect.apply(readDirectory, nativeFs.promises, [path, ...args]);
  }) as typeof readDirectory);
  syncBuiltinESMExports();
  const scan = t.mock.method(PackScanner.prototype, "scan"), accept = t.mock.method(trust, "acceptReload");
  t.after(() => { fsSpy.mock.restore(); syncBuiltinESMExports(); });
  return { scan, accept, paths, source: () => paths.filter(path => path === resolve(folder)).length };
}

test("Step 5.4 process calls scan approved source exactly once without discovery reloads and preserve catalog widgets", async t => {
  const f = await fixture(t);
  await f.service.setOutputTrust(packId, true);
  const before = f.catalog.snapshot(), counts = scanCounts(t, f.folder, f.trust);
  assert.deepEqual(await f.invoke(), { content: "compass" });
  assert.deepEqual(await f.invoke(), { content: "compass" });
  assert.equal(counts.source(), 2);
  assert.equal(counts.scan.mock.callCount(), 0);
  assert.equal(counts.accept.mock.callCount(), 0);
  assert.equal(counts.paths.includes(resolve(join(f.home, "flowspace", "packs"))), false);
  assert.ok(f.states.includes("preparing")); assert.ok(f.states.includes("running"));
  assert.equal(f.summary().trustState, "trusted"); assert.equal(f.summary().trustedOutput, true);
  assert.deepEqual(f.catalog.snapshot().widgets, before.widgets);
  assert.deepEqual(f.catalog.snapshot().nodes, before.nodes);
});

test("Step 5.4 process failure publishes error without a rescan and keeps widgets and trust", async t => {
  const f = await fixture(t), before = f.catalog.snapshot().widgets, counts = scanCounts(t, f.folder, f.trust);
  await assert.rejects(f.invoke({ fail: true, taint: true }, "failed-call"), /fixture failure/);
  assert.equal(f.taints.has("failed-call"), false);
  assert.equal(counts.source(), 1); assert.equal(counts.scan.mock.callCount(), 0); assert.equal(counts.accept.mock.callCount(), 0);
  assert.equal(f.summary().runtimeStatus, "error"); assert.match(f.summary().runtimeDetail!, /fixture failure/);
  assert.equal(f.summary().trustState, "trusted"); assert.deepEqual(f.catalog.snapshot().widgets, before);
  assert.deepEqual(await f.invoke(), { content: "compass" });
  assert.equal(f.summary().runtimeStatus, "running"); assert.equal(f.summary().runtimeDetail, undefined);
});

test("Step 5.4 success leaves call taint for its consumer, while failures and executor/read consumers clean it", async t => {
  for (const runtime of ["node", "sandbox"] as const) await t.test(runtime, async t => {
    const f = await fixture(t, runtime);
    assert.deepEqual(await f.invoke({ taint: true }, "successful-call"), { content: "compass" });
    assert.equal(f.taints.has("successful-call"), true, "invokeFace must not consume output taint before its caller");
    f.taints.delete("successful-call");
    await assert.rejects(f.invoke({ taint: true, fail: true }, "failed-call"), /fixture failure/);
    assert.equal(f.taints.has("failed-call"), false);
    const step: RunStep = { id: "step-taint", nodeId: f.node.id, requestId: "request", state: "running", iteration: 1, createdAt: 1, task: "", sources: [] };
    const result = await f.executors.get(f.node.flowType!)!(f.node, step, signal(), { runId: "run" });
    assert.ok("source" in result); if (!("source" in result)) throw new Error("Expected output");
    assert.equal(result.source.taint, "untrusted"); assert.equal(f.taints.size, 0);
    const read = await f.service.read(f.node, signal()) as JsonObject;
    assert.equal(read.text, "compass"); assert.equal(read.taint, "untrusted"); assert.equal(f.taints.size, 0);
  });
});

test("Step 5.4 byte changes reject before execution; explicit dev reload revokes output trust and freezes expanded permissions", async t => {
  const f = await fixture(t);
  await f.service.setDevMode(packId, true); await f.service.setOutputTrust(packId, true);
  assert.equal(f.service.processOutputUntrusted(f.node), false);
  const counts = scanCounts(t, f.folder, f.trust);
  await writeFile(join(f.folder, "index.js"), code("sundial"));
  await assert.rejects(f.invoke(), /代码已变化/);
  assert.equal(counts.source(), 1); assert.equal(counts.scan.mock.callCount(), 0);
  await f.service.reload();
  assert.equal(counts.scan.mock.callCount(), 1); assert.equal(counts.accept.mock.callCount(), 1);
  assert.equal(f.summary().trustState, "trusted"); assert.equal(f.summary().trustedOutput, false);
  assert.equal(f.service.processOutputUntrusted(f.node), true);
  assert.deepEqual(await f.invoke(), { content: "sundial" });
  f.manifest.permissions = { files: "workspace-write" };
  await writeFile(join(f.folder, "pack.json"), JSON.stringify(f.manifest));
  await f.service.reload();
  assert.equal(f.summary().trustState, "modified"); assert.equal(f.executors.size, 0);
  assert.equal([...f.records.values()][0].devSuspended, true);
  await assert.rejects(f.invoke(), /未启用/);
  f.manifest.permissions = {};
  await writeFile(join(f.folder, "pack.json"), JSON.stringify(f.manifest));
  await f.service.reload();
  assert.equal(f.summary().trustState, "modified", "observed permission expansion stays frozen even if reverted");
});

test("Step 5.4 file watching still performs dev discovery and reloads changed code", async t => {
  const f = await fixture(t);
  await f.service.setDevMode(packId, true);
  await f.service.start();
  const scan = t.mock.method(PackScanner.prototype, "scan");
  await writeFile(join(f.folder, "index.js"), code("watched-sundial"));
  const expected = await scanPackDirectory(f.folder), deadline = Date.now() + 5000;
  while (![...f.records.values()].some(record => record.codeSha256 === expected.codeSha256) && Date.now() < deadline) await delay(25);
  assert.equal([...f.records.values()][0].codeSha256, expected.codeSha256);
  assert.ok(scan.mock.callCount() >= 1);
  assert.deepEqual(await f.invoke(), { content: "watched-sundial" });
});

test("Step 5.4 disabled or cancelled preparation never dispatches a process call", async t => {
  for (const mode of ["disable", "abort"] as const) await t.test(mode, async t => {
    const f = await fixture(t);
    const prepare = NodeRunner.prototype.prepare;
    let entered!: () => void, release!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    const prepareSpy = t.mock.method(NodeRunner.prototype, "prepare", async function (this: NodeRunner, ...args: Parameters<NodeRunner["prepare"]>) {
      const spec = await Reflect.apply(prepare, this, args);
      entered(); await gate; return spec;
    });
    const spawnSpy = t.mock.method(f.subprocess, "spawn");
    const controller = new AbortController();
    const call = f.service.invokeFace(f.node, "tool", { callId: "preparing" }, controller.signal);
    const rejected = assert.rejects(call, /停用|cancelled/);
    await ready;
    if (mode === "disable") await f.service.setEnabled(packId, false);
    else controller.abort(new Error("user cancelled"));
    release(); await rejected;
    assert.equal(prepareSpy.mock.callCount(), 1); assert.equal(spawnSpy.mock.callCount(), 0);
    assert.equal(f.summary().trustState, mode === "disable" ? "disabled" : "trusted");
    assert.equal(f.taints.size, 0);
  });
});

test("Step 5.4 exits and circuit transitions never rescan; explicit reset does exactly one discovery scan", async t => {
  const f = await fixture(t), widgets = f.catalog.snapshot().widgets, counts = scanCounts(t, f.folder, f.trust);
  for (let attempt = 0; attempt < 3; attempt++) await assert.rejects(f.invoke({ crash: true }), /退出/);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(counts.source(), 3); assert.equal(counts.scan.mock.callCount(), 0); assert.equal(counts.accept.mock.callCount(), 0);
  assert.equal(f.summary().trustState, "circuit_open"); assert.equal(f.summary().runtimeStatus, "error");
  assert.match(f.summary().runtimeDetail!, /连续三次异常退出/);
  assert.deepEqual(f.catalog.snapshot().widgets, widgets);
  await assert.rejects(f.invoke(), /未启用/);
  await f.service.reset(packId);
  assert.equal(counts.scan.mock.callCount(), 1); assert.equal(counts.accept.mock.callCount(), 1);
  assert.equal(f.summary().trustState, "trusted"); assert.equal(f.summary().runtimeStatus, "idle");
  assert.deepEqual(await f.invoke(), { content: "compass" });
});

test("Step 5.4 runtime-only catalog updates are idempotent and never restore removed packs or mutate widgets", () => {
  const catalog = new HostCatalog(() => {});
  try {
    const summary: PackSummary = { id: "fixture", version: "1", title: "Fixture", runtime: "node", location: "user", directory: "fixture",
      permissions: { files: "workspace-read" }, trustState: "disabled", devMode: true, trustedOutput: true, runtimeStatus: "idle" };
    catalog.updatePack(summary, { panel: { html: "<p>preserved</p>", surface: "card" } });
    const widgets = catalog.snapshot().widgets, revision = catalog.revision;
    catalog.updatePackRuntime("fixture", "preparing");
    assert.equal(catalog.revision, revision + 1); assert.equal(catalog.snapshot().packs[0].trustState, "disabled");
    assert.equal(catalog.snapshot().packs[0].trustedOutput, true); assert.deepEqual(catalog.snapshot().widgets, widgets);
    catalog.updatePackRuntime("fixture", "preparing"); assert.equal(catalog.revision, revision + 1);
    catalog.removePack("fixture"); const removed = catalog.revision;
    catalog.updatePackRuntime("fixture", "error", "Late process exit");
    assert.equal(catalog.revision, removed); assert.deepEqual(catalog.snapshot().packs, []);
  } finally { catalog.dispose(); }
});

test("Step 5.4 concurrent disposal closes an admitted live process once without duplicate shutdown writes", async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.invoke(), { content: "compass" });
  await Promise.all([f.service.dispose(), f.service.dispose()]);
  assert.equal(f.executors.size, 0);
  assert.deepEqual(f.errors, []);
});
