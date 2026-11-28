import test, { type TestContext } from "node:test";
import { mkdtemp, mkdir, writeFile, realpath, rm, readdir, readFile } from "node:fs/promises";
import { join, resolve, sep, relative } from "node:path";
import { tmpdir } from "node:os";
import { type PackManifest, type PackSummary, type JsonObject, type NodeFace } from "../../src/sdk/index.ts";
import { Context } from "@deepseek-ai/cordis";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { type PackSubprocess } from "../../src/host/packs/processSupervisor.ts";
import { type TrustedPackRecord, PackTrustStore } from "../../src/host/packs/trustStore.ts";
import { type NodeExecutor } from "../../src/core/nodes/types.ts";
import { HostCatalog } from "../../src/host/catalog.ts";
import { PackService } from "../../src/host/packs/packService.ts";
import assert from "node:assert/strict";
import { newFlowNode } from "../../src/core/document.ts";
import nativeFs from "node:fs";
import { PackScanner } from "../../src/host/packs/packScanner.ts";
import { type RunStep } from "../../src/types.ts";
import { SandboxRunner, type SandboxCall, type SandboxCapabilityBridge } from "../../src/host/packs/sandboxRunner.ts";

const dshRequire = createRequire(
  await realpath(fileURLToPath(new URL("../../../../node_modules/@deepseek-ai/dsh/package.json", import.meta.url))),
);

const { default: LocalSubprocess } = await import(
  pathToFileURL(dshRequire.resolve("@deepseek-ai/dsh-subprocess-local")).href
);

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
  const manifest: PackManifest = {
    protocol: 1,
    id: packId,
    version: "1.0.0",
    title: "Step 5 runtime",
    runtime,
    entry: "./index.js",
    permissions: {},
    contributes: {
      widgets: { panel: { entry: "./widget.html", surface: "card" } },
      nodes: [
        {
          flowType: `${packId}/node`,
          version: 1,
          family: "data",
          icon: "braces",
          title: "Runtime node",
          faces: ["run", "tool", "read"],
          configSchema: { type: "object" },
          capabilities: {},
          ports: [{ kind: "fixed", id: "out", role: "continuation", direction: "out", dataType: "text" }],
        },
      ],
    },
  };
  await writeFile(join(folder, "pack.json"), JSON.stringify(manifest));
  await writeFile(join(folder, "index.js"), code());
  await writeFile(join(folder, "widget.html"), "<strong>Retained widget</strong>");
  const ctx = new Context(),
    plugin = ctx.plugin(LocalSubprocess);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const subprocess = ctx.get("subprocess") as PackSubprocess;
  const records = new Map<string, TrustedPackRecord>(),
    executors = new Map<string, NodeExecutor>(),
    taints = new Set<string>();
  const trust = new PackTrustStore({
    get: (key) => records.get(key),
    put: async (key, value) => {
      records.set(key, value);
    },
    entries: () => records.entries(),
  });
  const states: Array<PackSummary["runtimeStatus"]> = [],
    errors: unknown[] = [];
  const catalog = new HostCatalog(() => {
    const summary = catalog.snapshot().packs.find((pack) => pack.id === packId);
    if (summary) states.push(summary.runtimeStatus);
  });
  const service = new PackService({
    trust,
    catalog,
    workspaceRoots: () => [],
    subprocess: () => subprocess,
    values: { hydrate: async (source) => source, freeze: async (source) => source },
    register: (flowType, executor) => {
      executors.set(flowType, executor);
      return () => {
        executors.delete(flowType);
      };
    },
    tainted: (callId) => taints.delete(callId),
    capability: (_pack, _node, _run, callId) => async (method, params) => {
      assert.equal(method, "ctx.state.get");
      if (params.key === "taint") taints.add(callId);
      return "tainted source";
    },
    log: (error) => errors.push(error),
  });
  t.after(async () => {
    await service.dispose();
    catalog.dispose();
    await plugin.dispose();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    const target = resolve(home);
    assert.ok(target.startsWith(resolve(tmpdir()) + sep));
    await rm(target, { recursive: true, force: true });
  });
  await service.reload();
  await service.trust(packId);
  const node = newFlowNode(`${packId}/node`, 0, 0);
  const summary = () => catalog.snapshot().packs.find((pack) => pack.id === packId)!;
  const invoke = (args: JsonObject = {}, callId = crypto.randomUUID()) =>
    service.invokeFace(node, "tool", { callId, args }, signal());
  return {
    home,
    folder,
    manifest,
    subprocess,
    service,
    trust,
    catalog,
    records,
    executors,
    taints,
    states,
    errors,
    node,
    summary,
    invoke,
  };
}

function scanCounts(t: TestContext, folder: string, trust: PackTrustStore) {
  const readDirectory = nativeFs.promises.readdir;
  const paths: string[] = [];
  const fsSpy = t.mock.method(nativeFs.promises, "readdir", ((
    path: Parameters<typeof readDirectory>[0],
    ...args: unknown[]
  ) => {
    paths.push(resolve(String(path)));
    return Reflect.apply(readDirectory, nativeFs.promises, [path, ...args]);
  }) as typeof readDirectory);
  syncBuiltinESMExports();
  const scan = t.mock.method(PackScanner.prototype, "scan"),
    accept = t.mock.method(trust, "acceptReload");
  t.after(() => {
    fsSpy.mock.restore();
    syncBuiltinESMExports();
  });
  return { scan, accept, paths, source: () => paths.filter((path) => path === resolve(folder)).length };
}

test("admission, crash recovery and concurrent shutdown preserve the pack catalog and approval boundaries", async (t) => {
  const f = await fixture(t);
  await f.service.setOutputTrust(packId, true);
  const before = f.catalog.snapshot(),
    counts = scanCounts(t, f.folder, f.trust);
  assert.deepEqual(await f.invoke(), { content: "compass" });
  assert.deepEqual(await f.invoke(), { content: "compass" });
  assert.equal(counts.source(), 2);
  assert.equal(counts.scan.mock.callCount(), 0);
  assert.equal(counts.accept.mock.callCount(), 0);
  assert.equal(counts.paths.includes(resolve(join(f.home, "flowspace", "packs"))), false);
  assert.ok(f.states.includes("preparing"));
  assert.ok(f.states.includes("running"));
  assert.equal(f.summary().trustState, "trusted");
  assert.equal(f.summary().trustedOutput, true);
  assert.deepEqual(f.catalog.snapshot().widgets, before.widgets);
  assert.deepEqual(f.catalog.snapshot().nodes, before.nodes);
  const admittedScans = counts.source();
  for (let attempt = 0; attempt < 3; attempt++) await assert.rejects(f.invoke({ crash: true }), /退出/);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(counts.source() - admittedScans, 3);
  assert.equal(counts.scan.mock.callCount(), 0);
  assert.equal(counts.accept.mock.callCount(), 0);
  assert.equal(f.summary().trustState, "circuit_open");
  assert.equal(f.summary().runtimeStatus, "error");
  assert.match(f.summary().runtimeDetail!, /连续三次异常退出/);
  assert.deepEqual(f.catalog.snapshot().widgets, before.widgets);
  await assert.rejects(f.invoke(), /未启用/);
  await f.service.reset(packId);
  assert.equal(counts.scan.mock.callCount(), 1);
  assert.equal(counts.accept.mock.callCount(), 1);
  assert.equal(f.summary().trustState, "trusted");
  assert.equal(f.summary().runtimeStatus, "idle");
  assert.deepEqual(await f.invoke(), { content: "compass" });
  await Promise.all([f.service.dispose(), f.service.dispose()]);
  assert.equal(f.executors.size, 0);
  assert.deepEqual(f.errors, []);
});

test("success leaves call taint for its consumer, while failures and executor/read consumers clean it", async (t) => {
  for (const runtime of ["node", "sandbox"] as const)
    await t.test(runtime, async (t) => {
      const f = await fixture(t, runtime);
      assert.deepEqual(await f.invoke({ taint: true }, "successful-call"), { content: "compass" });
      assert.equal(f.taints.has("successful-call"), true, "invokeFace must not consume output taint before its caller");
      f.taints.delete("successful-call");
      await assert.rejects(f.invoke({ taint: true, fail: true }, "failed-call"), /fixture failure/);
      assert.equal(f.taints.has("failed-call"), false);
      const step: RunStep = {
        id: "step-taint",
        nodeId: f.node.id,
        requestId: "request",
        state: "running",
        iteration: 1,
        createdAt: 1,
        task: "",
        sources: [],
      };
      const result = await f.executors.get(f.node.flowType!)!(f.node, step, signal(), { runId: "run" });
      assert.ok("source" in result);
      if (!("source" in result)) throw new Error("Expected output");
      assert.equal(result.source.taint, "untrusted");
      assert.equal(f.taints.size, 0);
      const read = (await f.service.read(f.node, signal())) as JsonObject;
      assert.equal(read.text, "compass");
      assert.equal(read.taint, "untrusted");
      assert.equal(f.taints.size, 0);
    });
});

test("byte changes reject before execution; explicit dev reload revokes output trust and freezes expanded permissions", async (t) => {
  const f = await fixture(t);
  await f.service.setDevMode(packId, true);
  await f.service.setOutputTrust(packId, true);
  assert.equal(f.service.processOutputUntrusted(f.node), false);
  const counts = scanCounts(t, f.folder, f.trust);
  await writeFile(join(f.folder, "index.js"), code("sundial"));
  await assert.rejects(f.invoke(), /代码已变化/);
  assert.equal(counts.source(), 1);
  assert.equal(counts.scan.mock.callCount(), 0);
  await f.service.reload();
  assert.equal(counts.scan.mock.callCount(), 1);
  assert.equal(counts.accept.mock.callCount(), 1);
  assert.equal(f.summary().trustState, "trusted");
  assert.equal(f.summary().trustedOutput, false);
  assert.equal(f.service.processOutputUntrusted(f.node), true);
  assert.deepEqual(await f.invoke(), { content: "sundial" });
  f.manifest.permissions = { files: "workspace-write" };
  await writeFile(join(f.folder, "pack.json"), JSON.stringify(f.manifest));
  await f.service.reload();
  assert.equal(f.summary().trustState, "modified");
  assert.equal(f.executors.size, 0);
  assert.equal([...f.records.values()][0].devSuspended, true);
  await assert.rejects(f.invoke(), /未启用/);
  f.manifest.permissions = {};
  await writeFile(join(f.folder, "pack.json"), JSON.stringify(f.manifest));
  await f.service.reload();
  assert.equal(f.summary().trustState, "modified", "observed permission expansion stays frozen even if reverted");
});

const noBridge: SandboxCapabilityBridge = async (method) => {
  throw new Error("Capability unavailable: " + method);
};

async function sandboxRunnerFixture(
  t: TestContext,
  source: string,
  options?: ConstructorParameters<typeof SandboxRunner>[0],
) {
  const root = await mkdtemp(join(tmpdir(), "flowspace-sandbox-"));
  await writeFile(join(root, "index.ts"), source);
  const runner = new SandboxRunner(options);
  t.after(async () => {
    await runner.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const readSources = async (directory = root): Promise<Record<string, string>> => {
    const sources: Record<string, string> = {};
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) Object.assign(sources, await readSources(path));
      else if (/\.(?:[cm]?js|[cm]?ts)$/.test(entry.name))
        sources[relative(root, path).replaceAll("\\", "/")] = await readFile(path, "utf8");
    }
    return sources;
  };
  const call = async (
    face: NodeFace = "run",
    request: JsonObject = {},
    isolation?: SandboxCall["isolation"],
    bridge: SandboxCapabilityBridge = noBridge,
    signal = new AbortController().signal,
  ) =>
    runner.run(
      {
        packId: "sandbox-spec",
        packDir: root,
        entry: "./index.ts",
        sources: await readSources(),
        flowType: "sandbox-spec/node",
        face,
        request: { callId: "host-call", flowType: "sandbox-spec/node", config: {}, inputs: {}, ...request },
        isolation,
      },
      bridge,
      signal,
    );
  return { root, runner, call, readSources };
}

test("CPU loops and memory exhaustion fail one call while a subsequent fresh call succeeds", async (t) => {
  const f = await sandboxRunnerFixture(
    t,
    `export default {"sandbox-spec/node":{run(req){if(req.mode==="loop")while(true){};if(req.mode==="memory"){return {outputs:{out:new ArrayBuffer(8 * 1024 * 1024).byteLength}}}return {outputs:{out:"ok"}}}}};`,
    { maxConcurrent: 1, maxNormal: 1 },
  );
  await assert.rejects(() => f.call("run", { mode: "loop" }, { cpuSliceMs: 30, timeoutMs: 1000 }), /CPU|timeout|timed out/);
  assert.deepEqual(await f.call(), { outputs: { out: "ok" } });
  await assert.rejects(
    () => f.call("run", { mode: "memory" }, { memoryLimitMb: 4, timeoutMs: 5000 }),
    /memory|alloc|out of|Worker|worker|aborted/i,
  );
  assert.deepEqual(await f.call(), { outputs: { out: "ok" } });
});
