import test, { type TestContext } from "node:test";
import { mkdtemp, writeFile, realpath, rm, readFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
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
import { setTimeout as delay } from "node:timers/promises";
import { scanPackDirectory } from "../../src/host/packs/packScanner.ts";
import { NodeRunner, pnpmInvocation } from "../../src/host/packs/nodeRunner.ts";
import { preparePackStage } from "../../src/host/packs/packStage.ts";

const dshRequire = createRequire(
  await realpath(fileURLToPath(new URL("../../../../node_modules/@deepseek-ai/dsh/package.json", import.meta.url))),
);

const { default: LocalSubprocess } = await import(
  pathToFileURL(dshRequire.resolve("@deepseek-ai/dsh-subprocess-local")).href
);

const code = `import dependency from 'local-fixture';
import {definePack} from 'dsh-flowspace/sdk';
let resident;
export default definePack({'node-spec/node': {
  async run(req,ctx) {
    const input=req.inputs;
    if(input.stream) return (async function*(){yield {outputs:{out:'first'}};yield {outputs:{out:'second'}};return {outputs:{out:'done'}}})();
    if(input.create) return {outputs:{handle:await ctx.handles.register('node-spec/data',{value:'内存对象',dispose(){console.log('disposed')}},{summary:'对象'})}};
    if(input.handle) return {outputs:{out:ctx.handles.get(input.handle).value}};
    if(input.saved){try{await resident.messages.send({to:'peer',parts:[{type:'text',text:'late'}]});return {outputs:{out:'sent'}}}catch{return {outputs:{out:'closed'}}}}
    if(input.llm) return {outputs:{out:(await ctx.llm.complete({userText:'slow'})).text}};
    if(input.force){await ctx.state.get('node','entered');while(true){}}
    if(input.wait) await new Promise((resolve,reject)=>{const timer=setTimeout(resolve,1000);ctx.signal.addEventListener('abort',()=>{clearTimeout(timer);reject(Error('cancelled'))},{once:true})});
    return {outputs:{out:'授权字节',dependency}};
  },
  async messageOpen(req,ctx){resident=ctx;await ctx.messages.send({to:'peer',parts:[{type:'text',text:'hello'}]})},
  messageClose(){console.log('session closed')}
}});`;

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "flowspace-中文-node-"));
  const ctx = new Context(),
    plugin = ctx.plugin(LocalSubprocess);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const subprocess = ctx.get("subprocess") as PackSubprocess;
  let clock = 0;
  const circuits: boolean[] = [],
    logs: string[] = [];
  let supervisor: ProcessSupervisor;
  const handles = new HostHandleStore({
    dispose: async (processId, handleId) => {
      await supervisor.requestForProcess(processId, "handle.dispose", { handleId });
    },
  });
  supervisor = new ProcessSupervisor({
    subprocess: () => subprocess,
    hasHandles: (id) => handles.hasProcess(id),
    now: () => clock,
    onExit: async (_pack, id) => handles.releaseProcess(id),
    onCircuit: (_pack, open) => circuits.push(open),
    log: (_pack, message) => logs.push(message),
  });
  t.after(async () => {
    await handles.dispose();
    await supervisor.dispose();
    await plugin.dispose();
    const target = resolve(directory);
    assert.ok(target.startsWith(resolve(tmpdir())));
    await rm(target, { recursive: true, force: true });
  });
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = join(directory, "home");
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
  });
  await mkdir(join(directory, "vendor"));
  await writeFile(
    join(directory, "vendor", "package.json"),
    JSON.stringify({
      name: "local-fixture",
      version: "1.0.0",
      type: "module",
      main: "index.js",
      scripts: { postinstall: "node -e \"require('fs').writeFileSync('SCRIPT_RAN','bad')\"" },
    }),
  );
  await writeFile(join(directory, "vendor", "index.js"), "export default 'dependency';");
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify({
      name: "node-dependencies",
      version: "1.0.0",
      type: "module",
      dependencies: { "local-fixture": "file:./vendor" },
    }),
  );
  await writeFile(
    join(directory, "pack.json"),
    JSON.stringify({
      protocol: 1,
      id: "node-spec",
      version: "1.0.0",
      title: "Node",
      runtime: "node",
      entry: "./entry.mjs",
      permissions: {},
      contributes: { nodes: [] },
    }),
  );
  await writeFile(join(directory, "entry.mjs"), code);
  await writeFile(join(directory, "binary.dat"), Buffer.from([0, 255, 3]));
  const pack = await scanPackDirectory(directory);
  await writeFile(join(directory, "entry.mjs"), "throw Error('unapproved source')");
  const invocation = await pnpmInvocation(subprocess, new AbortController().signal);
  if (process.platform === "win32") {
    assert.equal(invocation[0].toLowerCase(), process.execPath.toLowerCase());
    assert.match(invocation[1], /pnpm\.(?:mjs|cjs|js)$/);
  }
  const spec = await new NodeRunner({ subprocess: () => subprocess, supervisor }).prepare(
    pack,
    new AbortController().signal,
  );
  const bridge: ProcessCapabilityBridge = async (method, params, context) => {
    if (method === "ctx.state.get") return "宿主:" + params.key;
    if (method === "ctx.log") return null;
    if (method === "ctx.handles.register")
      return handles.register({
        packId: context.packId,
        processId: context.processId,
        runId: context.runId!,
        customType: params.customType as HandleToken["customType"],
        summary: params.summary as string,
      }) as unknown as JsonObject;
    throw new Error("unexpected capability: " + method);
  };
  const call = (params: JsonObject = {}, signal = new AbortController().signal, capability = bridge, timeoutMs?: number) =>
    supervisor.request(
      spec,
      "node.run",
      {
        callId: crypto.randomUUID(),
        flowType: "node-spec/node",
        nodeId: "node",
        config: {},
        runId: "run",
        inputs: {},
        ...params,
      },
      capability,
      signal,
      timeoutMs,
    );
  return {
    directory,
    pack,
    ctx,
    subprocess,
    spec,
    supervisor,
    handles,
    circuits,
    logs,
    bridge,
    call,
    clock: (value: number) => {
      clock = value;
    },
  };
}

test("approved Node pack process lifecycle", async (t) => {
  const f = await fixture(t);
  await t.test("async generator yields are acknowledged in order before the terminal result", async () => {
    const chunks: unknown[] = [];
    const result = await f.call({ inputs: { stream: true } }, new AbortController().signal, async (method, params) => {
      assert.equal(method, "ctx.yield"); chunks.push(params.result); return null;
    });
    assert.deepEqual(chunks, [{ outputs: { out: "first" } }, { outputs: { out: "second" } }]);
    assert.deepEqual(result, { outputs: { out: "done" } });
  });
  await t.test("authorized source, binary assets and dependency install policy survive staging", async () => {
    assert.deepEqual(await f.call(), { outputs: { out: "授权字节", dependency: "dependency" } });
    assert.deepEqual(await readFile(join(f.spec.cwd, "binary.dat")), Buffer.from([0, 255, 3]));
    await assert.rejects(readFile(join(f.spec.cwd, "node_modules", "local-fixture", "SCRIPT_RAN")), { code: "ENOENT" });
  });
  await t.test("run-scoped handles pin the process until release", async () => {
    const result = (await f.call({ inputs: { create: true } })) as unknown as { outputs: { handle: HandleToken } },
      token = result.outputs.handle;
    assert.deepEqual(await f.call({ inputs: { handle: token as unknown as JsonObject } }), { outputs: { out: "内存对象" } });
    f.clock(300_001);
    await f.supervisor.reapIdle();
    assert.ok(f.supervisor.processId("node-spec"), "live handles pin the process");
    await f.handles.releaseRun("run");
    await assert.rejects(f.call({ inputs: { handle: token as unknown as JsonObject } }), /句柄/);
  });
  await t.test("idle recycling and resident session lifetimes", async () => {
    await f.call();
    const first = f.supervisor.processId("node-spec")!;
    f.clock(600_000);
    await f.supervisor.reapIdle();
    assert.equal(f.supervisor.processId("node-spec"), first);
    f.clock(600_002);
    await f.supervisor.reapIdle();
    assert.equal(f.supervisor.processId("node-spec"), undefined);
    const sends: string[] = [];
    const bridge: ProcessCapabilityBridge = async (method, _params, context) => {
      assert.equal(method, "ctx.messages.send");
      sends.push(context.sessionToken!);
      return { id: "m", state: "pending" };
    };
    await f.supervisor.openSession(
      f.spec,
      "resident-token",
      "node",
      {},
      [],
      bridge,
      new AbortController().signal,
      "node-spec/node",
    );
    f.clock(1_200_005);
    await f.supervisor.reapIdle();
    assert.ok(f.supervisor.processId("node-spec"));
    assert.deepEqual(sends, ["resident-token"]);
    await f.supervisor.closeSession("node-spec", "resident-token");
    assert.deepEqual(await f.call({ inputs: { saved: true } }), { outputs: { out: "closed" } });
  });
  await t.test("cooperative and forced cancellations leave the circuit closed", async () => {
    const result = await f.call(
      { inputs: { llm: true } },
      new AbortController().signal,
      async () => {
        await delay(150);
        return { text: "model" };
      },
      80,
    );
    assert.deepEqual(result, { outputs: { out: "model" } });
    const signal = new AbortController();
    const pending = f.call({ inputs: { wait: true } }, signal.signal);
    const rejected = assert.rejects(pending);
    await delay(20);
    signal.abort(new Error("user cancelled"));
    await rejected;
    assert.equal(f.supervisor.isCircuitOpen("node-spec"), false);
    for (let index = 0; index < 3; index++) {
      const cancellation = new AbortController();
      let started!: () => void;
      const entering = new Promise<void>((resolve) => {
        started = resolve;
      });
      const pending = f.call({ inputs: { force: true } }, cancellation.signal, async () => {
        started();
        return true;
      });
      const rejected = assert.rejects(pending);
      await entering;
      cancellation.abort(new Error("user cancelled"));
      await rejected;
    }
    assert.equal(f.supervisor.isCircuitOpen("node-spec"), false);
    assert.deepEqual(f.circuits, []);
  });
  await writeFile(join(f.spec.cwd, "entry.mjs"), "modified cache");
  await assert.rejects(preparePackStage(f.pack), /缓存.*变化/);
});
