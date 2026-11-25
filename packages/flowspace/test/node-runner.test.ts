import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { ProcessSupervisor, type PackSubprocess, type ProcessCapabilityBridge, type ProcessLaunchSpec } from "../src/host/packs/processSupervisor.ts";
import { NodeRunner, pnpmInvocation } from "../src/host/packs/nodeRunner.ts";
import { scanPackDirectory } from "../src/host/packs/packScanner.ts";
import { preparePackStage } from "../src/host/packs/packStage.ts";
import { HostHandleStore } from "../src/host/packs/handleStore.ts";
import type { HandleToken, JsonObject, PackManifest } from "../src/sdk/index.ts";

const dshRequire = createRequire(await realpath(fileURLToPath(new URL("../../../node_modules/@deepseek-ai/dsh/package.json", import.meta.url))));
const { default: LocalSubprocess } = await import(pathToFileURL(dshRequire.resolve("@deepseek-ai/dsh-subprocess-local")).href);
const runnerPath = fileURLToPath(new URL("../lib/node-pack-runner.js", import.meta.url));
async function fixture(t: TestContext, code: string) {
  const directory = await mkdtemp(join(tmpdir(), "flowspace-中文-node-")); await writeFile(join(directory, "index.mjs"), code);
  const ctx = new Context(), plugin = ctx.plugin(LocalSubprocess); await new Promise<void>(resolve => setImmediate(resolve));
  const subprocess = ctx.get("subprocess") as PackSubprocess;
  let clock = 0; const circuits: boolean[] = [], logs: string[] = [];
  let supervisor: ProcessSupervisor;
  const handles = new HostHandleStore({ dispose: async (processId, handleId) => { await supervisor.requestForProcess(processId, "handle.dispose", { handleId }); } });
  supervisor = new ProcessSupervisor({ subprocess: () => subprocess, hasHandles: id => handles.hasProcess(id), now: () => clock,
    onExit: async (_pack, id) => handles.releaseProcess(id), onCircuit: (_pack, open) => circuits.push(open), log: (_pack, message) => logs.push(message) });
  const spec: ProcessLaunchSpec = { packId: "node-spec", codeSha256: "hash", argv: [process.execPath, runnerPath], cwd: directory,
    init: { packDir: directory, entry: "./index.mjs" } };
  const bridge: ProcessCapabilityBridge = async (method, params, context) => {
    if (method === "ctx.state.get") return "宿主:" + params.key;
    if (method === "ctx.log") return null;
    if (method === "ctx.handles.register") return handles.register({ packId: context.packId, processId: context.processId,
      runId: context.runId!, customType: params.customType as HandleToken["customType"], summary: params.summary as string }) as unknown as JsonObject;
    throw new Error("unexpected capability: " + method);
  };
  const call = (params: JsonObject = {}, signal = new AbortController().signal, capability = bridge, timeoutMs?: number) =>
    supervisor.request(spec, "node.run", { callId: crypto.randomUUID(), flowType: "node-spec/node", nodeId: "node", config: {}, runId: "run", inputs: {}, ...params }, capability, signal, timeoutMs);
  t.after(async () => { await handles.dispose(); await supervisor.dispose(); await plugin.dispose();
    const target = resolve(directory); assert.ok(target.startsWith(resolve(tmpdir()))); await rm(target, { recursive: true, force: true }); });
  return { directory, ctx, subprocess, spec, supervisor, handles, circuits, logs, bridge, call, clock: (value: number) => { clock = value; } };
}

test("Node UTF-8 pipe calls preserve Chinese output and redirect package stdout away from RPC", async t => {
  const f = await fixture(t, `console.log('模块中文日志'); export default {'node-spec/node': {async run(req,ctx) {
    process.stdout.write('调用日志\\n'); console.log('more'); return {outputs:{out:await ctx.state.get('node',req.inputs.value)}};
  }}};`);
  const results = await Promise.all(Array.from({ length: 6 }, (_, index) => f.call({ inputs: { value: "中文" + index } })));
  assert.deepEqual(results.map(result => (result as { outputs: { out: string } }).outputs.out), Array.from({ length: 6 }, (_, index) => "宿主:中文" + index));
  await f.supervisor.closePack("node-spec"); assert.ok(f.logs.join("\n").includes("模块中文日志"));
});

test("Node objects stay in their process and releaseRun invokes dispose before tokens become invalid", async t => {
  const f = await fixture(t, `export default {'node-spec/node': {async run(req,ctx) {
    if(req.inputs.handle)return {outputs:{out:ctx.handles.get(req.inputs.handle).value}};
    const handle=await ctx.handles.register('node-spec/data',{value:'内存对象',dispose(){console.log('disposed');}},{summary:'对象'});
    return {outputs:{handle}};
  }}};`);
  const result = await f.call() as unknown as { outputs: { handle: HandleToken } }, token = result.outputs.handle;
  assert.deepEqual(await f.call({ inputs: { handle: token as unknown as JsonObject } }), { outputs: { out: "内存对象" } });
  f.clock(300_001); await f.supervisor.reapIdle(); assert.ok(f.supervisor.processId("node-spec"), "live handles pin the process");
  await f.handles.releaseRun("run"); await assert.rejects(f.call({ inputs: { handle: token as unknown as JsonObject } }), /句柄/);
});

test("five minutes idle recycles a process, while a resident message session pins it and close invalidates the token", async t => {
  const f = await fixture(t, `let saved;export default {'node-spec/node': {
    async run(req,ctx){if(req.inputs.saved){try{await saved.messages.send({to:'peer',parts:[{type:'text',text:'late'}]});return {outputs:{out:'sent'}}}catch{return {outputs:{out:'closed'}}}}
      return {outputs:{out:'ready'}};},
    async messageOpen(req,ctx){saved=ctx;await ctx.messages.send({to:'peer',parts:[{type:'text',text:'hello'}]});},
    async messageClose(){console.log('session closed')}
  }};`);
  await f.call(); const first = f.supervisor.processId("node-spec")!;
  f.clock(299_999); await f.supervisor.reapIdle(); assert.equal(f.supervisor.processId("node-spec"), first);
  f.clock(300_001); await f.supervisor.reapIdle(); assert.equal(f.supervisor.processId("node-spec"), undefined);
  const sends: string[] = [];
  const bridge: ProcessCapabilityBridge = async (method, _params, context) => { assert.equal(method, "ctx.messages.send"); sends.push(context.sessionToken!); return { id: "m", state: "pending" }; };
  await f.supervisor.openSession(f.spec, "resident-token", "node", {}, [], bridge, new AbortController().signal, "node-spec/node");
  f.clock(900_005); await f.supervisor.reapIdle(); assert.ok(f.supervisor.processId("node-spec"));
  assert.deepEqual(sends, ["resident-token"]);
  await f.supervisor.closeSession("node-spec", "resident-token");
  assert.deepEqual(await f.call({ inputs: { saved: true } }), { outputs: { out: "closed" } });
});

test("three abnormal exits open the circuit until explicit reset", async t => {
  const f = await fixture(t, `export default {'node-spec/node': {run(){process.exit(17)}}};`);
  for (let index = 0; index < 3; index++) await assert.rejects(f.call(), /退出/);
  assert.equal(f.supervisor.isCircuitOpen("node-spec"), true); assert.deepEqual(f.circuits, [true]);
  await assert.rejects(f.call(), /熔断/);
  f.supervisor.resetCircuit("node-spec"); assert.equal(f.supervisor.isCircuitOpen("node-spec"), false);
});

test("cooperative cancellation rejects without corrupting the process and LLM waits exclude execution time", async t => {
  const f = await fixture(t, `export default {'node-spec/node': {async run(req,ctx) {
    if(req.inputs.llm)return {outputs:{out:(await ctx.llm.complete({userText:'slow'})).text}};
    await new Promise((resolve,reject)=>{const timer=setTimeout(resolve,1000);ctx.signal.addEventListener('abort',()=>{clearTimeout(timer);reject(new Error('cancelled'));},{once:true});});return {outputs:{out:'late'}};
  }}};`);
  const result = await f.call({ inputs: { llm: true } }, new AbortController().signal, async () => { await delay(150); return { text: "model" }; }, 80);
  assert.deepEqual(result, { outputs: { out: "model" } });
  const signal = new AbortController(); const pending = f.call({}, signal.signal); const rejected = assert.rejects(pending);
  await delay(20); signal.abort(new Error("user cancelled")); await rejected;
  assert.equal(f.supervisor.isCircuitOpen("node-spec"), false);
});

test("frozen Node stage carries all bytes, uses package-root SDK and rejects modified cache", async t => {
  const f = await fixture(t, "export default {};");
  const previousHome = process.env.DSH_HOME; process.env.DSH_HOME = join(f.directory, "home");
  t.after(() => { if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome; });
  const manifest: PackManifest = { protocol: 1, id: "node-spec", version: "1.0.0", title: "Node", runtime: "node", entry: "./entry.ts", permissions: {}, contributes: { nodes: [] } };
  await writeFile(join(f.directory, "pack.json"), JSON.stringify(manifest));
  await writeFile(join(f.directory, "entry.ts"), `import {definePack} from 'dsh-flowspace/sdk'; export default definePack({'node-spec/node':{run(){return {outputs:{out:'授权字节'}}}}});`);
  await writeFile(join(f.directory, "binary.dat"), Buffer.from([0, 255, 3]));
  const pack = await scanPackDirectory(f.directory);
  await writeFile(join(f.directory, "entry.ts"), "throw new Error('unapproved');");
  const nodeRunner = new NodeRunner({ subprocess: () => f.subprocess, supervisor: f.supervisor });
  const spec = await nodeRunner.prepare(pack, new AbortController().signal);
  const result = await f.supervisor.request(spec, "node.run", { callId: "frozen", flowType: "node-spec/node", runId: "run", config: {}, inputs: {} }, f.bridge, new AbortController().signal);
  assert.deepEqual(result, { outputs: { out: "授权字节" } });
  assert.deepEqual(await readFile(join(spec.cwd, "binary.dat")), Buffer.from([0, 255, 3]));
  await writeFile(join(spec.cwd, "entry.ts"), "modified cache");
  await assert.rejects(preparePackStage(pack), /缓存.*变化/);
});

test("a synchronous Host capability failure becomes an RPC error without killing the process", async t => {
  const f = await fixture(t, `export default {'node-spec/node': {async run(req,ctx){try{return {outputs:{out:await ctx.state.get('node','x')}}}catch(error){return {outputs:{out:error.message}}}}}};`);
  const result = await f.call({}, new AbortController().signal, (() => { throw new Error("Host failure"); }) as ProcessCapabilityBridge);
  assert.deepEqual(result, { outputs: { out: "Host failure" } });
  const processId = f.supervisor.processId("node-spec");
  assert.deepEqual(await f.call(), { outputs: { out: "宿主:x" } });
  assert.equal(f.supervisor.processId("node-spec"), processId);
});

test("forced user cancellation recycles an uncooperative process without opening the crash circuit", async t => {
  const f = await fixture(t, `export default {'node-spec/node': {async run(req,ctx){await ctx.state.get('node','entered');while(true){}}}};`);
  for (let index = 0; index < 3; index++) {
    const cancellation = new AbortController();
    let started!: () => void; const entering = new Promise<void>(resolve => { started = resolve; });
    const pending = f.call({}, cancellation.signal, async () => { started(); return true; }); const rejected = assert.rejects(pending);
    await entering; cancellation.abort(new Error("user cancelled")); await rejected;
  }
  assert.equal(f.supervisor.isCircuitOpen("node-spec"), false);
  assert.deepEqual(f.circuits, []);
});

test("Node dependency setup uses a JavaScript pnpm entry and disables local package install scripts", async t => {
  const f = await fixture(t, "export default {};");
  const previousHome = process.env.DSH_HOME; process.env.DSH_HOME = join(f.directory, "home");
  t.after(() => { if (previousHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previousHome; });
  await mkdir(join(f.directory, "vendor"));
  await writeFile(join(f.directory, "vendor", "package.json"), JSON.stringify({ name: "local-fixture", version: "1.0.0", type: "module", main: "index.js",
    scripts: { postinstall: "node -e \"require('fs').writeFileSync('SCRIPT_RAN','bad')\"" } }));
  await writeFile(join(f.directory, "vendor", "index.js"), "export default 'dependency';");
  await writeFile(join(f.directory, "package.json"), JSON.stringify({ name: "node-dependencies", version: "1.0.0", type: "module", dependencies: { "local-fixture": "file:./vendor" } }));
  await writeFile(join(f.directory, "pack.json"), JSON.stringify({ protocol: 1, id: "node-spec", version: "1.0.0", title: "Node", runtime: "node", entry: "./entry.mjs", permissions: {}, contributes: { nodes: [] } }));
  await writeFile(join(f.directory, "entry.mjs"), "import value from 'local-fixture';export default {'node-spec/node':{run(){return {outputs:{out:value}}}}};");
  const invocation = await pnpmInvocation(f.subprocess, new AbortController().signal);
  if (process.platform === "win32") { assert.equal(invocation[0].toLowerCase(), process.execPath.toLowerCase()); assert.match(invocation[1], /pnpm\.(?:mjs|cjs|js)$/); }
  const pack = await scanPackDirectory(f.directory), nodeRunner = new NodeRunner({ subprocess: () => f.subprocess, supervisor: f.supervisor });
  const spec = await nodeRunner.prepare(pack, new AbortController().signal);
  const result = await f.supervisor.request(spec, "node.run", { callId: "deps", flowType: "node-spec/node", config: {}, inputs: {} }, f.bridge, new AbortController().signal);
  assert.deepEqual(result, { outputs: { out: "dependency" } });
  await assert.rejects(readFile(join(spec.cwd, "node_modules", "local-fixture", "SCRIPT_RAN")), { code: "ENOENT" });
});
