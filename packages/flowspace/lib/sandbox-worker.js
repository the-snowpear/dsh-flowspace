var __knownSymbol = (name, symbol) => (symbol = Symbol[name]) ? symbol : Symbol.for("Symbol." + name);
var __typeError = (msg) => {
  throw TypeError(msg);
};
var __using = (stack, value, async) => {
  if (value != null) {
    if (typeof value !== "object" && typeof value !== "function") __typeError("Object expected");
    var dispose, inner;
    if (async) dispose = value[__knownSymbol("asyncDispose")];
    if (dispose === void 0) {
      dispose = value[__knownSymbol("dispose")];
      if (async) inner = dispose;
    }
    if (typeof dispose !== "function") __typeError("Object not disposable");
    if (inner) dispose = function() {
      try {
        inner.call(this);
      } catch (e) {
        return Promise.reject(e);
      }
    };
    stack.push([async, dispose, value]);
  } else if (async) {
    stack.push([async]);
  }
  return value;
};
var __callDispose = (stack, error, hasError) => {
  var E = typeof SuppressedError === "function" ? SuppressedError : function(e, s, m, _) {
    return _ = Error(m), _.name = "SuppressedError", _.error = e, _.suppressed = s, _;
  };
  var fail = (e) => error = hasError ? new E(e, error, "An error was suppressed during disposal") : (hasError = true, e);
  var next = (it) => {
    while (it = stack.pop()) {
      try {
        var result = it[1] && it[1].call(it[2]);
        if (it[0]) return Promise.resolve(result).then(next, (e) => (fail(e), next()));
      } catch (e) {
        fail(e);
      }
    }
    if (hasError) throw error;
  };
  return next();
};

// packages/flowspace/src/sdk/index.ts
var readOnlyFaces = ["fingerprint", "needs", "onConnect", "onConfigChange", "define"];

// packages/flowspace/src/host/packs/sandbox-worker.ts
import { parentPort } from "node:worker_threads";
import { posix, resolve } from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import singlefile from "@jitl/quickjs-singlefile-cjs-release-sync";
var port = parentPort;
var post = (message) => port.postMessage(message);
var variant = singlefile.default ?? singlefile;
var engine = await newQuickJSWASMModuleFromVariant(variant);
function describeError(error) {
  if (!(error instanceof Error)) return String(error);
  const nested = error;
  return [
    error.message,
    nested.error === void 0 ? "" : describeError(nested.error),
    nested.suppressed === void 0 ? "" : describeError(nested.suppressed)
  ].filter(Boolean).join("\n");
}
var sdkSource = `export const defineNode = node => node; export const definePack = pack => pack; export const readOnlyFaces = ${JSON.stringify(readOnlyFaces)};`;
var current;
function jsonHandle(context, value) {
  if (value === void 0) return context.undefined.dup();
  const encoded = context.newString(JSON.stringify(value));
  const json = context.getProp(context.global, "JSON");
  const parse = context.getProp(json, "parse");
  try {
    return context.unwrapResult(context.callFunction(parse, json, encoded));
  } finally {
    encoded.dispose();
    parse.dispose();
    json.dispose();
  }
}
var contextSource = String.raw`(() => {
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
var encodeJsonSource = String.raw`(() => {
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
async function execute(id, call) {
  var _stack2 = [];
  try {
    const memory = call.isolation?.memoryLimitMb ?? 32;
    const runtime = __using(_stack2, engine.newRuntime({ memoryLimitBytes: memory * 1024 * 1024, maxStackSizeBytes: 256 * 1024 }));
    const context = __using(_stack2, runtime.newContext());
    const timeoutMs = call.isolation?.timeoutMs ?? (call.face === "read" ? 2e3 : 3e4);
    const cpuSliceMs = call.isolation?.cpuSliceMs ?? 500;
    const started = performance.now();
    let pausedAt;
    let pausedTotal = 0;
    let sliceDeadline = Infinity;
    let serial = 0;
    let live = true;
    let wake;
    const pending = /* @__PURE__ */ new Map();
    const elapsed = () => (pausedAt ?? performance.now()) - started - pausedTotal;
    const resume = () => {
      if (pausedAt === void 0) return;
      pausedTotal += performance.now() - pausedAt;
      pausedAt = void 0;
      post({ type: "llm.wait", id, waiting: false });
    };
    const pauseForLlm = () => {
      if (pausedAt !== void 0 || !pending.size || [...pending.values()].some((entry2) => !entry2.llm)) return;
      pausedAt = performance.now();
      post({ type: "llm.wait", id, waiting: true });
    };
    const slice = (action) => {
      resume();
      sliceDeadline = performance.now() + cpuSliceMs;
      try {
        return action();
      } finally {
        sliceDeadline = Infinity;
      }
    };
    runtime.setInterruptHandler(() => performance.now() >= sliceDeadline || elapsed() >= timeoutMs);
    const failResult = (value) => {
      const detail = value && typeof value === "object" ? value : void 0;
      const message = detail?.message ?? String(value);
      return new Error(message === "interrupted" ? "Sandbox CPU slice or execution timeout exceeded" : message + (detail?.stack ? "\n" + detail.stack : ""));
    };
    const guestResult = (result) => {
      if (result.error) {
        const error = failResult(context.dump(result.error));
        result.error.dispose();
        throw error;
      }
      return result.value;
    };
    const awaitGuest = async (handle) => {
      for (; ; ) {
        const state = context.getPromiseState(handle);
        if (state.type === "fulfilled") return state.notAPromise ? state.value.dup() : state.value;
        if (state.type === "rejected") {
          const error = failResult(context.dump(state.error));
          state.error.dispose();
          throw error;
        }
        if (elapsed() >= timeoutMs) throw new Error("Sandbox execution timed out");
        if (runtime.hasPendingJob()) {
          const result = slice(() => runtime.executePendingJobs(1));
          if (result.error) {
            const error = failResult(context.dump(result.error));
            result.error.dispose();
            throw error;
          }
          continue;
        }
        pauseForLlm();
        await new Promise((resolveWait) => {
          let timer;
          wake = () => {
            if (timer) clearTimeout(timer);
            wake = void 0;
            resolveWait();
          };
          if (pausedAt === void 0) timer = setTimeout(wake, Math.max(1, timeoutMs - elapsed()));
        });
      }
    };
    const moduleName = (name) => {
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
      try {
        return stripTypeScriptTypes(code, { mode: "strip", sourceUrl: resolve(call.packDir, path) });
      } catch (error) {
        const source = error instanceof Error ? error : new Error(String(error));
        throw new SyntaxError((source.stack?.split("\n").slice(0, 4).join("\n") ?? path) + "\n" + source.message + "\nOnly erasable TypeScript is supported: enum, value namespaces and constructor parameter properties are not available.");
      }
    }, (base, requested) => {
      if (requested === "dsh-flowspace/sdk") return requested;
      if (requested === "__flowspace_entry__") return entry;
      if (!requested.startsWith("./") && !requested.startsWith("../")) throw new Error("Sandbox imports must be pack-relative or dsh-flowspace/sdk: " + requested);
      return moduleName(posix.join(posix.dirname(base), requested));
    });
    current = { id, reply(message) {
      const entry2 = pending.get(message.rpcId);
      if (!entry2 || !live) return;
      resume();
      pending.delete(message.rpcId);
      try {
        slice(() => {
          if (message.error !== void 0) {
            const error = context.newError(message.error);
            entry2.promise.reject(error);
            error.dispose();
          } else {
            const result = jsonHandle(context, message.result);
            entry2.promise.resolve(result);
            result.dispose();
          }
        });
      } catch (error) {
        const failure = context.newError(describeError(error));
        entry2.promise.reject(failure);
        failure.dispose();
      } finally {
        entry2.promise.dispose();
        wake?.();
      }
    } };
    try {
      var _stack = [];
      try {
        post({ type: "started", id });
        const invoke = __using(_stack, context.newFunction("__flowspaceInvoke", (methodHandle, paramsHandle) => {
          const method2 = context.getString(methodHandle);
          const params = JSON.parse(context.getString(paramsHandle));
          const deferred = context.newPromise();
          const rpcId = ++serial;
          pending.set(rpcId, { promise: deferred, llm: method2 === "ctx.llm.complete" });
          post({ type: "capability", id, rpcId, method: method2, params });
          return deferred.handle.dup();
        }));
        context.setProp(context.global, "__flowspaceInvoke", invoke);
        const encode = __using(_stack, guestResult(slice(() => context.evalCode(encodeJsonSource, "flowspace-json.js", { type: "global" }))));
        const request = __using(_stack, jsonHandle(context, call.request));
        context.setProp(context.global, "__flowspaceRequest", request);
        const capabilities = __using(_stack, guestResult(slice(() => context.evalCode(readOnlyFaces.some((face) => face === call.face) ? "Object.freeze({signal:Object.freeze({aborted:false,throwIfAborted(){}})})" : contextSource, "flowspace-context.js", { type: "global" }))));
        context.setProp(context.global, "__flowspaceContext", capabilities);
        const method = call.face === "actions" ? "actions" : call.face;
        const bootstrap = 'import * as module from "__flowspace_entry__";\nconst definitions = module.default ?? module.NODES;\nconst definition = definitions?.[' + JSON.stringify(call.flowType) + "];\nconst handler = definition?.[" + JSON.stringify(method) + '];\nif (typeof handler !== "function") throw new Error("Pack node face is not implemented: " + ' + JSON.stringify(call.flowType + "/" + method) + ");\nglobalThis.__flowspaceResult = Promise.resolve().then(async () => {const result = await handler.call(definition, globalThis.__flowspaceRequest, globalThis.__flowspaceContext);" + (call.face === "run" ? 'if (result?.[Symbol.asyncIterator]) { let last; const iterator = result[Symbol.asyncIterator](); for (;;) { const part = await iterator.next(); if (part.done) return part.value ?? last; if (part.value !== undefined) { last = part.value; await globalThis.__flowspaceInvoke("ctx.yield", JSON.stringify({result:last})); } } }' : "") + "return result; });";
        const evaluated = __using(_stack, guestResult(slice(() => context.evalCode(bootstrap, "__flowspace_bootstrap__.mjs", { type: "module" }))));
        const moduleResult = __using(_stack, await awaitGuest(evaluated));
        const resultPromise = __using(_stack, slice(() => context.getProp(context.global, "__flowspaceResult")));
        const result = __using(_stack, await awaitGuest(resultPromise));
        if ((call.face === "fingerprint" || call.face === "stream") && context.typeof(result) === "undefined") return null;
        const encoded = __using(_stack, guestResult(slice(() => context.callFunction(encode, context.undefined, result))));
        if (context.typeof(encoded) !== "string") throw new Error("Pack node must return a JSON value");
        return JSON.parse(context.getString(encoded));
      } catch (_) {
        var _error = _, _hasError = true;
      } finally {
        __callDispose(_stack, _error, _hasError);
      }
    } finally {
      live = false;
      resume();
      for (const entry2 of pending.values()) entry2.promise.dispose();
      pending.clear();
      current = void 0;
    }
  } catch (_2) {
    var _error2 = _2, _hasError2 = true;
  } finally {
    __callDispose(_stack2, _error2, _hasError2);
  }
}
port.on("message", (message) => {
  if (message.type === "capability.result") {
    if (current?.id === message.id) current.reply(message);
    return;
  }
  if (current) {
    post({ type: "error", id: message.id, message: "Sandbox worker is already executing" });
    return;
  }
  void execute(message.id, message.call).then(
    (result) => post({ type: "result", id: message.id, result }),
    (error) => post({ type: "error", id: message.id, message: describeError(error) })
  );
});
post({ type: "ready" });
