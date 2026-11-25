import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, mkdir, writeFile, rm, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { SandboxRunner, type SandboxCall, type SandboxCapabilityBridge } from "../src/host/packs/sandboxRunner.ts";
import type { JsonObject, NodeFace } from "../src/sdk/index.ts";

const noBridge: SandboxCapabilityBridge = async (method) => { throw new Error("Capability unavailable: " + method); };
async function fixture(t: TestContext, source: string, options?: ConstructorParameters<typeof SandboxRunner>[0]) {
  const root = await mkdtemp(join(tmpdir(), "flowspace-sandbox-"));
  await writeFile(join(root, "index.ts"), source);
  const runner = new SandboxRunner(options);
  t.after(async () => { await runner.dispose(); await rm(root, { recursive: true, force: true }); });
  const readSources = async (directory = root): Promise<Record<string, string>> => {
    const sources: Record<string, string> = {};
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) Object.assign(sources, await readSources(path));
      else if (/\.(?:[cm]?js|[cm]?ts)$/.test(entry.name)) sources[relative(root, path).replaceAll("\\", "/")] = await readFile(path, "utf8");
    }
    return sources;
  };
  const call = async (face: NodeFace = "run", request: JsonObject = {}, isolation?: SandboxCall["isolation"], bridge: SandboxCapabilityBridge = noBridge, signal = new AbortController().signal) =>
    runner.run({ packId: "sandbox-spec", packDir: root, entry: "./index.ts", sources: await readSources(), flowType: "sandbox-spec/node", face,
      request: { callId: "host-call", flowType: "sandbox-spec/node", config: {}, inputs: {}, ...request }, isolation }, bridge, signal);
  return { root, runner, call, readSources };
}

test("worker loads erasable TypeScript and SDK helpers with a fresh runtime for every call", async (t) => {
  const f = await fixture(t, `import { definePack, defineNode } from "dsh-flowspace/sdk";
    let count:number = 0;
    export default definePack({ "sandbox-spec/node": defineNode({ run() {
      count++; (globalThis as any).secret = ((globalThis as any).secret ?? 0) + 1;
      return {outputs:{out:{count,secret:(globalThis as any).secret,process:typeof process,require:typeof require}}};
    } }) });`, { maxConcurrent: 1, maxNormal: 1 });
  for (let index = 0; index < 3; index++) assert.deepEqual(await f.call(), { outputs: { out: { count: 1, secret: 1, process: "undefined", require: "undefined" } } });
});

test("relative modules and async capability values preserve Unicode and Host call identity", async (t) => {
  const f = await fixture(t, `import { suffix } from "./nested/helpers.ts";
    export default {"sandbox-spec/node": {async run(req,ctx) {
      req.callId = "forged";
      const value = await ctx.state.get("node", "中文");
      await ctx.state.put("run", "result", value + suffix);
      const answer = await ctx.llm.complete({userText:value});
      return {outputs:{out:answer.text+suffix}};
    }}};`);
  await mkdir(join(f.root, "nested"));
  await writeFile(join(f.root, "nested/helpers.ts"), 'export const suffix:string="✓";');
  const calls: Array<{ method: string; params: JsonObject }> = [];
  const result = await f.call("run", {}, undefined, async (method, params) => {
    calls.push({ method, params });
    if (method === "ctx.state.get") return "中文";
    if (method === "ctx.llm.complete") return { text: "回复" };
    return undefined;
  });
  assert.deepEqual(result, { outputs: { out: "回复✓" } });
  assert.ok(calls.every((call) => call.params.callId === "host-call"));
  assert.equal(calls[1].params.value, "中文✓");
});

test("four pending model steps never starve options or polls and queue time is excluded", async (t) => {
  const f = await fixture(t, `export default {"sandbox-spec/node":{
    async run(req,ctx){await ctx.llm.complete({userText:"wait"});return {outputs:{out:"done"}}},
    options(){return [{label:"Ready",value:"ready"}]},poll(){return {events:[],cursor:"ok"}}
  }};`);
  const releases: Array<() => void> = [];
  let started = 0;
  const waitBridge: SandboxCapabilityBridge = async () => {
    started++;
    await new Promise<void>((resolve) => { releases.push(resolve); });
    return { text: "ready" };
  };
  const calls = Array.from({ length: 4 }, () => f.call("run", {}, { timeoutMs: 300 }, waitBridge));
  for (let i = 0; started < 4 && i < 200; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(started, 4);
  const queued = f.call("run", {}, { timeoutMs: 300 }, waitBridge);
  assert.deepEqual(await f.call("options"), [{ label: "Ready", value: "ready" }]);
  assert.deepEqual(await f.call("poll"), { events: [], cursor: "ok" });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(started, 4);
  releases.splice(0).forEach((release) => release());
  await Promise.all(calls);
  for (let i = 0; started < 5 && i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(started, 5);
  releases.splice(0).forEach((release) => release());
  assert.deepEqual(await queued, { outputs: { out: "done" } });
});

test("a failed callback reaches guest catch without leaking a host object", async (t) => {
  const f = await fixture(t, `export default {"sandbox-spec/node":{async run(req,ctx){try{await ctx.http.fetch("https://example.com")}catch(error){return {outputs:{out:error.message}}}}}};`);
  assert.deepEqual(await f.call(), { outputs: { out: "Capability unavailable: ctx.http.fetch" } });
});

test("CPU loops and memory exhaustion fail one call while a subsequent fresh call succeeds", async (t) => {
  const f = await fixture(t, `export default {"sandbox-spec/node":{run(req){if(req.mode==="loop")while(true){};if(req.mode==="memory"){const a=[];while(true)a.push(new Array(10000).fill("x"))}return {outputs:{out:"ok"}}}}};`, { maxConcurrent: 1, maxNormal: 1 });
  await assert.rejects(() => f.call("run", { mode: "loop" }, { cpuSliceMs: 30, timeoutMs: 1000 }), /CPU|timeout|timed out/);
  assert.deepEqual(await f.call(), { outputs: { out: "ok" } });
  await assert.rejects(() => f.call("run", { mode: "memory" }, { memoryLimitMb: 4, timeoutMs: 1000 }), /memory|alloc|out of|Worker|worker|aborted/i);
  assert.deepEqual(await f.call(), { outputs: { out: "ok" } });
});

test("non-LLM capability waits count toward the deadline and cancellation releases the pool", async (t) => {
  const f = await fixture(t, `export default {"sandbox-spec/node":{async run(req,ctx){if(req.wait)await ctx.state.get("node","wait");return {outputs:{out:"ok"}}}}};`, { maxConcurrent: 1, maxNormal: 1 });
  let cancelled = false;
  const bridge: SandboxCapabilityBridge = async (_method, _params, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => { cancelled = true; reject(signal.reason); }, { once: true });
  });
  await assert.rejects(() => f.call("run", { wait: true }, { timeoutMs: 80 }, bridge), /timed out/);
  assert.equal(cancelled, true);
  assert.deepEqual(await f.call(), { outputs: { out: "ok" } });
  const controller = new AbortController();
  const pending = f.call("run", { wait: true }, undefined, bridge, controller.signal);
  controller.abort(new Error("stop"));
  await assert.rejects(pending, /stop/);
  assert.deepEqual(await f.call(), { outputs: { out: "ok" } });
});

test("pack imports cannot access Node modules or escape their root and TypeScript errors report a source line", async (t) => {
  const f = await fixture(t, 'import fs from "node:fs"; export default {}');
  await assert.rejects(() => f.call(), /pack-relative|node:fs|frozen pack sources/);
  await writeFile(join(f.root, "index.ts"), 'import x from "../outside.ts";export default {}');
  await assert.rejects(() => f.call(), /escapes|ENOENT|pack-relative|frozen pack sources/);
  await writeFile(join(f.root, "index.ts"), '\nexport enum Status { Ready }\nexport default {}');
  await assert.rejects(() => f.call(), /index\.ts:2|enum|erasable/);
});

test("starting an LLM request cannot exempt a subsequent CPU loop from the interrupt budget", async (t) => {
  const f = await fixture(t, `export default {"sandbox-spec/node":{run(req,ctx){ctx.llm.complete({userText:"pending"});while(true){}}}};`);
  let aborted = false;
  await assert.rejects(() => f.call("run", {}, { cpuSliceMs: 25, timeoutMs: 1000 }, async (_method, _params, signal) =>
    new Promise((_resolve, reject) => signal.addEventListener("abort", () => { aborted = true; reject(signal.reason); }, {once:true}))), /CPU|timeout|timed out/);
  assert.equal(aborted, true);
});

test("queued cancellation never dispatches code and a synchronous Host bridge error becomes a guest rejection", async (t) => {
  const f = await fixture(t, `export default {"sandbox-spec/node":{async run(req,ctx){const r=await ctx.llm.complete({userText:"wait"});return {outputs:{out:r.text}}}}};`, { maxConcurrent: 1, maxNormal: 1 });
  let release: (() => void) | undefined;
  const first = f.call("run", {}, undefined, async () => { await new Promise<void>(resolve => {release=resolve}); return {text:"first"}; });
  for (let i = 0; !release && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10));
  const controller = new AbortController();
  const queued = f.call("run", {}, {timeoutMs:20}, noBridge, controller.signal);
  controller.abort(new Error("queued cancelled"));
  await assert.rejects(queued, /queued cancelled/);
  release!();
  assert.deepEqual(await first, {outputs:{out:"first"}});
  await assert.rejects(() => f.call("run", {}, undefined, () => {throw new Error("sync denied")}), /sync denied/);
});

test("undefined optional fields are omitted but non-JSON values cannot be silently converted", async (t) => {
  const f = await fixture(t, `export default {"sandbox-spec/node":{run(req){return req.bad?{outputs:{out:NaN}}:{route:undefined,outputs:{out:"ok",unused:undefined}}}}};`);
  assert.deepEqual(await f.call(), { outputs: { out: "ok" } });
  await assert.rejects(() => f.call("run", {bad:true}), /JSON value/);
});

test("guest JSON hooks invoked by a Host response remain inside the synchronous CPU slice", async (t) => {
  const f = await fixture(t, `export default {"sandbox-spec/node":{async run(req,ctx){JSON.parse=()=>{while(true){}};return await ctx.llm.complete({userText:"reply"})}}};`);
  await assert.rejects(() => f.call("run", {}, {cpuSliceMs:30,timeoutMs:1000}, async()=>({text:"reply"})), /CPU|timeout|interrupted/);
});

test("a queued call executes the authorized source snapshot even if its files change before dispatch", async (t) => {
  const f = await fixture(t, `export default {"sandbox-spec/node":{async run(req,ctx){if(req.hold)await ctx.llm.complete({userText:"hold"});return {outputs:{out:"authorized"}}}}};`, { maxConcurrent: 1, maxNormal: 1 });
  let release: (() => void) | undefined;
  const first = f.call("run", {hold:true}, undefined, async () => { await new Promise<void>(resolve => {release=resolve});return {text:"ready"}; });
  for (let i = 0; !release && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10));
  const sources = await f.readSources();
  const queued = f.runner.run({ packId:"sandbox-spec",packDir:f.root,entry:"./index.ts",flowType:"sandbox-spec/node",face:"run",request:{},sources },noBridge,new AbortController().signal);
  sources["index.ts"] = 'throw new Error("mutated caller map")';
  await writeFile(join(f.root,"index.ts"),'throw new Error("unauthorized disk bytes")');
  release!();
  await first;
  assert.deepEqual(await queued,{outputs:{out:"authorized"}});
});
