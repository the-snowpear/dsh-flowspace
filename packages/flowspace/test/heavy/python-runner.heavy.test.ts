import { spawnSync } from "node:child_process";
import test, { type TestContext } from "node:test";
import { mkdtemp, mkdir, open, writeFile, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Context } from "@deepseek-ai/cordis";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import {
  type PackSubprocess,
  ProcessSupervisor,
  type ProcessCapabilityBridge,
} from "../../src/host/packs/processSupervisor.ts";
import { HostHandleStore } from "../../src/host/packs/handleStore.ts";
import { type HandleToken, type JsonObject } from "../../src/sdk/index.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { type ScannedPack } from "../../src/host/packs/packScanner.ts";
import { PythonRunner, pythonDependencyArgs } from "../../src/host/packs/pythonRunner.ts";

const dshRequire = createRequire(
  await realpath(fileURLToPath(new URL("../../../../node_modules/@deepseek-ai/dsh/package.json", import.meta.url))),
);

const { default: LocalSubprocess } = await import(
  pathToFileURL(dshRequire.resolve("@deepseek-ai/dsh-subprocess-local")).href
);

const probe = spawnSync("python", ["-I", "-c", "import sys; print(sys.executable); sys.exit(sys.version_info < (3, 10))"], {
  encoding: "utf8",
  windowsHide: true,
});
const python = probe.status === 0 ? probe.stdout.trim() : undefined;
const pythonTest = { skip: python ? false : "Python 3.10 or newer is required" };

const code = `import os
import threading

class Data:
    def __init__(self): self.value = "对象内容"
    def close(self): print("disposed-data")

class Node:
    def message_open(self, req, ctx):
        self.context = ctx
        threading.Thread(target=lambda: ctx.messages.send({"to":"peer", "parts":[{"type":"text", "text":"主动消息✓"}]}), daemon=True).start()

    def message_close(self, req, ctx): print("session closed")

    def run(self, req, ctx):
        inputs = req["inputs"]
        if inputs.get("stream"):
            async def chunks():
                yield {"outputs": {"out": "first"}}
                yield {"outputs": {"out": "last"}}
            return chunks()
        if "file" in inputs:
            print("中文日志")
            os.write(1, "原生库stdout日志\\n".encode("utf-8"))
            path = ctx.files.open_read_path(inputs["file"][0])
            with open(path, encoding="utf-8") as file: return {"outputs":{"out":ctx.state.get("node",file.read())}}
        if "handle" in inputs: return {"outputs":{"out":ctx.handles.get(inputs["handle"]).value}}
        if inputs.get("create"): return {"outputs":{"handle":ctx.handles.register("py-spec/data",Data(),summary="本进程对象")}}
        if inputs.get("peers"): return {"outputs":{"out":self.context.messages.peers()}}
        if inputs.get("allocate"):
            try: data = bytearray(400 * 1024 * 1024)
            except MemoryError: return {"outputs":{"out":"bounded"}}
            return {"outputs":{"out":"unbounded"}}
        return {"outputs":{"out":"授权字节"}}

NODES = {"py-spec/node": Node()}
`;

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "flowspace-中文-python-"));
  await writeFile(join(dir, "nodes.py"), "raise RuntimeError('unapproved source')");
  const ctx = new Context(),
    plugin = ctx.plugin(LocalSubprocess);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const subprocess = ctx.get("subprocess") as PackSubprocess;

  let supervisor: ProcessSupervisor;
  const handles = new HostHandleStore({
    dispose: async (processId, handleId) => {
      await supervisor.requestForProcess(processId, "handle.dispose", { handleId });
    },
  });
  const logs: string[] = [];
  supervisor = new ProcessSupervisor({
    subprocess: () => subprocess,
    hasHandles: (id) => handles.hasProcess(id),
    onExit: async (_pack, id) => handles.releaseProcess(id),
    log: (_pack, message) => logs.push(message),
  });
  t.after(async () => {
    await handles.dispose();
    await supervisor.dispose();
    await plugin.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  // PythonRunner verifies the staged bytes, interpreter version and dependency signature on reuse.
  const cache = fileURLToPath(new URL("../../../../.local/build-tools/python-test/", import.meta.url));
  await mkdir(cache, {recursive:true});
  const lockPath = join(cache,"in-use");
  const lock = await open(lockPath,"wx").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
    return undefined;
  });
  const originalHome = process.env.DSH_HOME;
  process.env.DSH_HOME = lock ? cache : join(dir, "dsh-home");
  t.after(async () => {
    if (originalHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = originalHome;
    if (lock) { await lock.close(); await rm(lockPath); }
  });
  const manifest = {
    protocol: 1 as const,
    id: "py-spec",
    version: "1.0.0",
    title: "Python",
    runtime: "python" as const,
    entry: "./nodes.py",
    python: { requires: ">=3.10,<4", dependencies: [] },
    isolation: { memoryLimitMb: 128 },
    permissions: {},
    contributes: { nodes: [] },
  };
  const bytes = { "nodes.py": Buffer.from(code), "pack.json": Buffer.from(JSON.stringify(manifest)) };
  const hash = createHash("sha256");
  for (const name of Object.keys(bytes).sort()) {
    hash
      .update(name)
      .update("\0")
      .update(bytes[name as keyof typeof bytes])
      .update("\0");
  }
  const pack: ScannedPack = {
    manifest,
    warnings: [],
    packDir: dir,
    location: "user",
    codeSha256: hash.digest("hex"),
    permissionsHash: "permissions",
    files: Object.keys(bytes),
    filesContent: Object.fromEntries(Object.entries(bytes).map(([name, value]) => [name, value.toString("base64")])),
    sources: {},
    widgets: {},
  };
  const runner = new PythonRunner({ subprocess: () => subprocess, supervisor, python });
  const spec = await runner.prepare(pack, new AbortController().signal);
  const bridge: ProcessCapabilityBridge = async (method, params, context) => {
    if (method === "ctx.handles.register")
      return handles.register({
        packId: context.packId,
        processId: context.processId,
        runId: String(params.runId),
        customType: params.customType as HandleToken["customType"],
        summary: params.summary as string | undefined,
      }) as unknown as JsonObject;
    if (method === "ctx.files.openReadPath") return String(params.locatorOrPath);
    if (method === "ctx.state.get") return "宿主回复:" + params.key;
    if (method === "ctx.log") return null;
    throw new Error("unexpected capability " + method);
  };
  const call = (method: string, params: JsonObject = {}) =>
    supervisor.request(
      spec,
      method,
      { callId: crypto.randomUUID(), flowType: "py-spec/node", config: {}, inputs: {}, runId: "run-1", ...params },
      bridge,
      new AbortController().signal,
    );
  return { dir, ctx, subprocess, spec, supervisor, handles, logs, bridge, call };
}

test("isolated Python pack lifecycle", pythonTest, async (t) => {
  const f = await fixture(t);
  await t.test("async generator yields arrive in order and the last chunk is the step result", async () => {
    const chunks: unknown[] = [];
    const result = await f.supervisor.request(f.spec, "node.run", { callId: "generator", flowType: "py-spec/node", nodeId: "node", runId: "run", config: {}, inputs: { stream: true } },
      async (method, params) => { assert.equal(method, "ctx.yield"); chunks.push(params.result); return null; }, new AbortController().signal);
    assert.deepEqual(chunks, [{ outputs: { out: "first" } }, { outputs: { out: "last" } }]); assert.deepEqual(result, chunks[1]);
  });
  await t.test("launches approved bytes in an isolated UTF-8 environment", async () => {
    assert.ok(f.spec.argv.includes("-I") && f.spec.argv.includes("-u") && f.spec.argv.includes("utf8"));
    assert.match(f.spec.argv[0], /flowspace[\\/]python/);
    assert.deepEqual(await f.call("node.run"), { outputs: { out: "授权字节" } });
  });
  await t.test("native stdout and Chinese paths preserve JSON-RPC framing", async () => {
    const path = join(f.dir, "中文数据.txt");
    await writeFile(path, "内容✓");
    assert.deepEqual(await f.call("node.run", { inputs: { file: [path] } }), { outputs: { out: "宿主回复:内容✓" } });
  });
  await t.test("registered handles pin one process and release their Python objects", async () => {
    const made = (await f.call("node.run", { inputs: { create: true } })) as unknown as { outputs: { handle: HandleToken } };
    const processId = f.supervisor.processId("py-spec")!;
    f.handles.validate(made.outputs.handle, { packId: "py-spec", processId, runId: "run-1" });
    assert.throws(() => f.handles.validate(made.outputs.handle, { packId: "other", processId }), /同一节点包/);
    assert.throws(
      () => f.handles.validate(made.outputs.handle, { packId: "py-spec", processId: "different" }),
      /同一节点包/,
    );
    assert.deepEqual(await f.call("node.run", { inputs: { handle: made.outputs.handle as unknown as JsonObject } }), {
      outputs: { out: "对象内容" },
    });
    await f.handles.releaseRun("run-1");
    assert.equal(f.handles.size, 0);
    await assert.rejects(
      () => f.call("node.run", { inputs: { handle: made.outputs.handle as unknown as JsonObject } }),
      /unknown|released/,
    );
  });
  await t.test("resident message context sends from its thread and closes", async () => {
    const messages: JsonObject[] = [];
    const bridge: ProcessCapabilityBridge = async (method, params, context) => {
      assert.equal(context.sessionToken, "resident-token");
      if (method === "ctx.messages.send") {
        messages.push(params);
        return { id: "message", state: "pending" };
      }
      if (method === "ctx.messages.peers") return [];
      return f.bridge(method, params, context);
    };
    await f.supervisor.openSession(
      f.spec,
      "resident-token",
      "node",
      {},
      [],
      bridge,
      new AbortController().signal,
      "py-spec/node",
    );
    for (let i = 0; !messages.length && i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(messages.length, 1);
    assert.deepEqual(messages[0].parts, [{ type: "text", text: "主动消息✓" }]);
    await f.supervisor.closeSession("py-spec", "resident-token");
    await assert.rejects(() => f.call("node.run", { inputs: { peers: true } }), /closed|cancelled/i);
  });
  await t.test("the native process job enforces the manifest memory ceiling", async () => {
    assert.deepEqual(await f.call("node.run", { inputs: { allocate: true } }), { outputs: { out: "bounded" } });
  });
});

test("Python dependencies use wheels only and cannot inject pip options or source archives", () => {
  const argv = pythonDependencyArgs("python", ["numpy==2.1.0", "https://example.com/packages/demo-1.0-py3-none-any.whl"]);
  assert.ok(argv.includes("--only-binary=:all:"));
  assert.ok(argv.includes("--"));
  assert.ok(argv.includes("-I"));
  for (const value of [
    "--no-binary=:all:",
    "git+https://example.com/code",
    "file:../local",
    "https://example.com/source.tar.gz",
  ])
    assert.throws(() => pythonDependencyArgs("python", [value]), /wheel/);
});
