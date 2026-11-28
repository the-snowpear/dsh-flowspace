import { readOnlyFaces } from "../../sdk/index.ts";
import { parentPort } from "node:worker_threads";
import { posix, resolve } from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { newQuickJSWASMModuleFromVariant, type QuickJSContext, type QuickJSDeferredPromise, type QuickJSHandle } from "quickjs-emscripten-core";
import singlefile from "@jitl/quickjs-singlefile-cjs-release-sync";
import type { JsonObject, JsonValue } from "../../sdk/index.ts";
import type { SandboxCall, WorkerInput, WorkerOutput } from "./sandboxRunner.ts";

const port = parentPort!;
const post = (message: WorkerOutput) => port.postMessage(message);
// The only shared runtime state is compiled WASM. Every call owns a new Runtime and Context.
// This published CommonJS variant wraps its declared default once in Node ESM.
const variant = (singlefile as typeof singlefile & { default?: typeof singlefile }).default ?? singlefile;
const engine = await newQuickJSWASMModuleFromVariant(variant);
function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const nested = error as Error & { error?: unknown; suppressed?: unknown };
  return [error.message, nested.error === undefined ? "" : describeError(nested.error),
    nested.suppressed === undefined ? "" : describeError(nested.suppressed)].filter(Boolean).join("\n");
}
const sdkSource = `export const defineNode = node => node; export const definePack = pack => pack; export const readOnlyFaces = ${JSON.stringify(readOnlyFaces)};`;
let current: { id: string; reply(message: Extract<WorkerInput, { type: "capability.result" }>): void } | undefined;

function jsonHandle(context: QuickJSContext, value: JsonValue | undefined): QuickJSHandle {
  if (value === undefined) return context.undefined.dup();
  const encoded = context.newString(JSON.stringify(value));
  const json = context.getProp(context.global, "JSON");
  const parse = context.getProp(json, "parse");
  try { return context.unwrapResult(context.callFunction(parse, json, encoded)); }
  finally { encoded.dispose(); parse.dispose(); json.dispose(); }
}

const contextSource = String.raw`(() => {
  const invoke = globalThis.__flowspaceInvoke;
  const call = (method, params = {}) => invoke(method, JSON.stringify(params));
  const signal = Object.freeze({ aborted: false, reason: undefined, throwIfAborted() {}, addEventListener() {}, removeEventListener() {} });
  return Object.freeze({
    signal,
    log(level, message) { void call("ctx.log", { level, message }).catch(() => {}); },
    progress(ratio, detail) { void call("ctx.progress", { ratio, detail }).catch(() => {}); },
    state: Object.freeze({ get: (scope, key) => call("ctx.state.get", {scope,key}),
      put: (scope,key,value) => call("ctx.state.put",{scope,key,value}), delete: (scope,key) => call("ctx.state.delete",{scope,key}) }),
    vars: Object.freeze({ get: name => call("ctx.vars.get",{name}), set: (name,value,operation) => call("ctx.vars.set",{name,value,operation}) }),
    http: Object.freeze({ fetch: (url,options={}) => call("ctx.http.fetch",{...options,url}) }),
    connection: Object.freeze({ fetch: (connectionKey,options) => call("ctx.connection.fetch",{...options,connectionKey,pathOrUrl:options.path??options.url}) }),
    llm: Object.freeze({ complete: request => call("ctx.llm.complete",request) }),
    messages: Object.freeze({ peers: () => call("ctx.messages.peers"), send: request => call("ctx.messages.send",request) }),
    files: Object.freeze({ read: (locatorOrPath,options={}) => call("ctx.files.read",{...options,locatorOrPath}),
      write: (locatorOrPath,content,options={}) => call("ctx.files.write",{...options,locatorOrPath,content}),
      openReadPath() { throw new Error("openReadPath is only available to process packs"); } }),
    handles: Object.freeze({ register() { throw new Error("Handles require a process pack"); }, get() { throw new Error("Handles require a process pack"); } }),
  });
})()`;

const encodeJsonSource = String.raw`(() => {
  const stringify = JSON.stringify, finite = Number.isFinite, array = Array.isArray;
  const prototype = Object.getPrototypeOf, plain = Object.prototype, names = Object.getOwnPropertyNames;
  const symbols = Object.getOwnPropertySymbols, keys = Object.keys;
  return value => stringify(value, function(key, encoded) {
    const raw = this[key], type = typeof raw;
    if (raw === undefined && !array(this) && key !== "") return undefined;
    if (raw !== encoded || !["object","boolean","string","number"].includes(type) ||
        type === "number" && !finite(raw) || raw && type === "object" &&
        (symbols(raw).length || (array(raw) ? names(raw).length !== raw.length + 1 || keys(raw).length !== raw.length :
          prototype(raw) !== plain && prototype(raw) !== null || names(raw).length !== keys(raw).length)))
      throw new TypeError("Pack node must return a JSON value; undefined object fields may be omitted");
    return encoded;
  });
})()`;

async function execute(id: string, call: SandboxCall): Promise<JsonValue> {
  const memory = call.isolation?.memoryLimitMb ?? 32;
  using runtime = engine.newRuntime({ memoryLimitBytes: memory * 1024 * 1024, maxStackSizeBytes: 256 * 1024 });
  using context = runtime.newContext();
  const timeoutMs = call.isolation?.timeoutMs ?? (call.face === "read" ? 2000 : 30000);
  const cpuSliceMs = call.isolation?.cpuSliceMs ?? 500;
  const started = performance.now();
  let pausedAt: number | undefined;
  let pausedTotal = 0;
  let sliceDeadline = Infinity;
  let serial = 0;
  let live = true;
  let wake: (() => void) | undefined;
  const pending = new Map<number, { promise: QuickJSDeferredPromise; llm: boolean }>();
  const elapsed = () => (pausedAt ?? performance.now()) - started - pausedTotal;
  const resume = () => {
    if (pausedAt === undefined) return;
    pausedTotal += performance.now() - pausedAt;
    pausedAt = undefined;
    post({ type: "llm.wait", id, waiting: false });
  };
  const pauseForLlm = () => {
    if (pausedAt !== undefined || !pending.size || [...pending.values()].some((entry) => !entry.llm)) return;
    pausedAt = performance.now();
    post({ type: "llm.wait", id, waiting: true });
  };
  const slice = <T>(action: () => T): T => {
    resume();
    sliceDeadline = performance.now() + cpuSliceMs;
    try { return action(); } finally { sliceDeadline = Infinity; }
  };
  runtime.setInterruptHandler(() => performance.now() >= sliceDeadline || elapsed() >= timeoutMs);
  const failResult = (value: unknown): Error => {
    const detail = value && typeof value === "object" ? value as { message?: string; stack?: string } : undefined;
    const message = detail?.message ?? String(value);
    return new Error(message === "interrupted" ? "Sandbox CPU slice or execution timeout exceeded" : message + (detail?.stack ? "\n" + detail.stack : ""));
  };
  const guestResult = (result: ReturnType<QuickJSContext["evalCode"]>): QuickJSHandle => {
    if (result.error) {
      const error = failResult(context.dump(result.error)); result.error.dispose(); throw error;
    }
    return result.value;
  };
  const awaitGuest = async (handle: QuickJSHandle): Promise<QuickJSHandle> => {
    for (;;) {
      const state = context.getPromiseState(handle);
      if (state.type === "fulfilled") return state.notAPromise ? state.value.dup() : state.value;
      if (state.type === "rejected") { const error = failResult(context.dump(state.error)); state.error.dispose(); throw error; }
      if (elapsed() >= timeoutMs) throw new Error("Sandbox execution timed out");
      if (runtime.hasPendingJob()) {
        const result = slice(() => runtime.executePendingJobs(1));
        if (result.error) { const error = failResult(context.dump(result.error)); result.error.dispose(); throw error; }
        continue;
      }
      pauseForLlm();
      await new Promise<void>((resolveWait) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        wake = () => { if (timer) clearTimeout(timer); wake = undefined; resolveWait(); };
        if (pausedAt === undefined) timer = setTimeout(wake, Math.max(1, timeoutMs - elapsed()));
      });
    }
  };
  const moduleName = (name: string): string => {
    if (name.includes("\\") || name.startsWith("/") || /^[a-zA-Z]:/.test(name)) throw new Error("Module escapes the frozen pack sources");
    const normalized = posix.normalize(name);
    if (normalized === ".." || normalized.startsWith("../")) throw new Error("Module escapes the frozen pack sources");
    if (!Object.hasOwn(call.sources, normalized)) throw new Error("Module is not included in the frozen pack sources: " + normalized);
    return normalized;
  };
  const entry = moduleName(call.entry);
  runtime.setModuleLoader((name) => {
    if (name === "dsh-flowspace/sdk") return sdkSource;
    const path = moduleName(name);
    const code = call.sources[path];
    if (![".ts", ".mts", ".cts"].includes(posix.extname(path))) return code;
    try { return stripTypeScriptTypes(code, { mode: "strip", sourceUrl: resolve(call.packDir, path) }); }
    catch (error) {
      const source = error instanceof Error ? error : new Error(String(error));
      throw new SyntaxError((source.stack?.split("\n").slice(0, 4).join("\n") ?? path) + "\n" + source.message +
        "\nOnly erasable TypeScript is supported: enum, value namespaces and constructor parameter properties are not available.");
    }
  }, (base, requested) => {
    if (requested === "dsh-flowspace/sdk") return requested;
    if (requested === "__flowspace_entry__") return entry;
    if (!requested.startsWith("./") && !requested.startsWith("../")) throw new Error("Sandbox imports must be pack-relative or dsh-flowspace/sdk: " + requested);
    return moduleName(posix.join(posix.dirname(base), requested));
  });
  current = { id, reply(message) {
    const entry = pending.get(message.rpcId);
    if (!entry || !live) return;
    resume();
    pending.delete(message.rpcId);
    try {
      slice(() => {
        if (message.error !== undefined) {
          const error = context.newError(message.error);
          entry.promise.reject(error); error.dispose();
        } else {
          const result = jsonHandle(context, message.result);
          entry.promise.resolve(result); result.dispose();
        }
      });
    } catch (error) {
      const failure = context.newError(describeError(error));
      entry.promise.reject(failure); failure.dispose();
    } finally { entry.promise.dispose(); wake?.(); }
  } };
  try {
    post({ type: "started", id });
    using invoke = context.newFunction("__flowspaceInvoke", (methodHandle, paramsHandle) => {
      const method = context.getString(methodHandle);
      const params = JSON.parse(context.getString(paramsHandle)) as JsonObject;
      const deferred = context.newPromise();
      const rpcId = ++serial;
      pending.set(rpcId, { promise: deferred, llm: method === "ctx.llm.complete" });
      post({ type: "capability", id, rpcId, method, params });
      return deferred.handle.dup();
    });
    context.setProp(context.global, "__flowspaceInvoke", invoke);
    using encode = guestResult(slice(() => context.evalCode(encodeJsonSource, "flowspace-json.js", { type: "global" })));
    using request = jsonHandle(context, call.request);
    context.setProp(context.global, "__flowspaceRequest", request);
    using capabilities = guestResult(slice(() => context.evalCode(readOnlyFaces.some(face => face === call.face) ? "Object.freeze({signal:Object.freeze({aborted:false,throwIfAborted(){}})})" : contextSource, "flowspace-context.js", { type: "global" })));
    context.setProp(context.global, "__flowspaceContext", capabilities);
    const method = call.face === "actions" ? "actions" : call.face;
    const bootstrap = 'import * as module from "__flowspace_entry__";\n' +
      'const definitions = module.default ?? module.NODES;\n' +
      'const definition = definitions?.[' + JSON.stringify(call.flowType) + '];\n' +
      'const handler = definition?.[' + JSON.stringify(method) + '];\n' +
      'if (typeof handler !== "function") throw new Error("Pack node face is not implemented: " + ' + JSON.stringify(call.flowType + "/" + method) + ');\n' +
      'globalThis.__flowspaceResult = Promise.resolve().then(async () => {' +
      'const result = await handler.call(definition, globalThis.__flowspaceRequest, globalThis.__flowspaceContext);' +
      (call.face === "run" ? 'if (result?.[Symbol.asyncIterator]) { let last; const iterator = result[Symbol.asyncIterator](); for (;;) { const part = await iterator.next(); if (part.done) return part.value ?? last; if (part.value !== undefined) { last = part.value; await globalThis.__flowspaceInvoke("ctx.yield", JSON.stringify({result:last})); } } }' : '') +
      'return result; });';
    using evaluated = guestResult(slice(() => context.evalCode(bootstrap, "__flowspace_bootstrap__.mjs", { type: "module" })));
    using moduleResult = await awaitGuest(evaluated);
    using resultPromise = slice(() => context.getProp(context.global, "__flowspaceResult"));
    using result = await awaitGuest(resultPromise);
    if ((call.face === "fingerprint" || call.face === "stream") && context.typeof(result) === "undefined") return null;
    using encoded = guestResult(slice(() => context.callFunction(encode, context.undefined, result)));
    if (context.typeof(encoded) !== "string") throw new Error("Pack node must return a JSON value");
    return JSON.parse(context.getString(encoded)) as JsonValue;
  } finally {
    live = false;
    resume();
    for (const entry of pending.values()) entry.promise.dispose();
    pending.clear();
    current = undefined;
  }
}

port.on("message", (message: WorkerInput) => {
  if (message.type === "capability.result") { if (current?.id === message.id) current.reply(message); return; }
  if (current) { post({ type: "error", id: message.id, message: "Sandbox worker is already executing" }); return; }
  void execute(message.id, message.call).then(
    (result) => post({ type: "result", id: message.id, result }),
    (error) => post({ type: "error", id: message.id, message: describeError(error) }),
  );
});
post({ type: "ready" });
