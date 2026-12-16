// packages/flowspace/src/host/packs/node-pack-runner.ts
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { isAbsolute, relative, resolve, sep } from "node:path";
var protocolWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);
console.log = console.info = console.debug = console.warn = console.error.bind(console);
var writes = Promise.resolve();
var send = (frame) => {
  const data = JSON.stringify(frame) + "\n";
  const next = writes.then(() => new Promise((resolve2, reject) => {
    protocolWrite(data, "utf8", (error) => error ? reject(error) : resolve2());
  }));
  writes = next.catch(() => {
  });
  return next;
};
var replies = /* @__PURE__ */ new Map();
var calls = /* @__PURE__ */ new Map();
var objects = /* @__PURE__ */ new Map();
var sessions = /* @__PURE__ */ new Map();
var serial = 0;
var nodes = {};
var processId = "";
var packId = "";
function ask(method, params) {
  const id = "child-" + ++serial;
  return new Promise((resolve2, reject) => {
    replies.set(id, { resolve: resolve2, reject });
    void send({ jsonrpc: "2.0", id, method, params }).catch((error) => {
      replies.delete(id);
      reject(error);
    });
  });
}
function makeContext(request, signal, sessionToken) {
  const callId = String(request.callId ?? ""), runId = typeof request.runId === "string" ? request.runId : "";
  const scope = sessionToken ? { sessionToken } : { callId };
  const invoke = (method, params = {}) => {
    signal.throwIfAborted();
    if (sessionToken && !sessions.has(sessionToken)) throw new Error("\u5E38\u9A7B\u6D88\u606F\u4F1A\u8BDD\u5DF2\u5931\u6548");
    return ask(method, { ...params, ...scope });
  };
  return {
    signal,
    log(level, message) {
      void invoke("ctx.log", { level, message }).catch(() => {
      });
    },
    progress(ratio, detail) {
      void invoke("ctx.progress", { ratio, ...detail ? { detail } : {} }).catch(() => {
      });
    },
    state: {
      get: (scope2, key) => invoke("ctx.state.get", { scope: scope2, key }),
      put: (scope2, key, value) => invoke("ctx.state.put", { scope: scope2, key, value }),
      delete: (scope2, key) => invoke("ctx.state.delete", { scope: scope2, key })
    },
    vars: {
      get: (name) => invoke("ctx.vars.get", { name }),
      set: (name, value, operation) => invoke("ctx.vars.set", { name, value, ...operation ? { operation } : {} })
    },
    llm: { complete: (params) => invoke("ctx.llm.complete", params) },
    http: { fetch: (url, options = {}) => invoke("ctx.http.fetch", { ...options, url }) },
    connection: { fetch: (connectionKey, options) => invoke("ctx.connection.fetch", { ...options, connectionKey, pathOrUrl: options.path ?? options.url }) },
    files: {
      read: (locatorOrPath, options = {}) => invoke("ctx.files.read", { ...options, locatorOrPath }),
      write: (locatorOrPath, content, options = {}) => invoke("ctx.files.write", { ...options, locatorOrPath, content }),
      openReadPath: (locatorOrPath) => invoke("ctx.files.openReadPath", { locatorOrPath })
    },
    messages: {
      peers: () => invoke("ctx.messages.peers"),
      send: (params) => invoke("ctx.messages.send", params),
      setAvailability: (availability) => invoke("ctx.messages.setAvailability", { availability })
    },
    handles: {
      async register(customType, value, options = {}) {
        if (!runId) throw new Error("\u53E5\u67C4\u5FC5\u987B\u5C5E\u4E8E\u4E00\u4E2A\u8FD0\u884C");
        const result = await invoke("ctx.handles.register", { runId, customType, ...options.summary ? { summary: options.summary } : {} });
        if (typeof result.handleId !== "string") throw new Error("Host \u672A\u8FD4\u56DE\u53E5\u67C4\u6807\u8BC6");
        const token = { kind: "handle", handleId: result.handleId, customType, ...options.summary ? { summary: options.summary } : {} };
        objects.set(token.handleId, { value, token });
        return token;
      },
      get(token) {
        const entry = objects.get(token.handleId);
        if (!entry || token.kind !== "handle" || entry.token.customType !== token.customType) throw new Error("\u53E5\u67C4\u4E0D\u5C5E\u4E8E\u6B64\u8FDB\u7A0B\u6216\u5DF2\u91CA\u653E");
        return entry.value;
      }
    }
  };
}
async function disposeHandle(id) {
  const entry = objects.get(id);
  objects.delete(id);
  if (!entry?.value || typeof entry.value !== "object") return;
  const value = entry.value;
  if (value[Symbol.asyncDispose]) await value[Symbol.asyncDispose]();
  else if (value[Symbol.dispose]) value[Symbol.dispose]();
  else if (value.dispose) await value.dispose();
  else if (value.close) await value.close();
}
function jsonResult(value, ancestors = /* @__PURE__ */ new Set()) {
  if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value)) return value;
  if (!value || typeof value !== "object" || ancestors.has(value)) throw new Error("\u8282\u70B9\u5305\u7ED3\u679C\u5FC5\u987B\u662F\u6709\u9650\u3001\u65E0\u5FAA\u73AF\u7684 JSON \u503C");
  const next = new Set(ancestors).add(value);
  if (Array.isArray(value)) return value.map((item) => jsonResult(item, next));
  if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error("\u8282\u70B9\u5305\u7ED3\u679C\u5FC5\u987B\u662F\u666E\u901A JSON \u5BF9\u8C61");
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => item === void 0 ? [] : [[key, jsonResult(item, next)]]));
}
async function dispatch(method, params) {
  if (method === "pack.init") {
    packId = String(params.packId);
    processId = String(params.processId);
    const root = resolve(String(params.packDir)), entry = resolve(root, String(params.entry)), offset = relative(root, entry);
    if (offset === ".." || offset.startsWith(".." + sep) || isAbsolute(offset)) throw new Error("\u8282\u70B9\u5165\u53E3\u8D85\u51FA\u51BB\u7ED3\u76EE\u5F55");
    const module = await import(pathToFileURL(entry).href);
    nodes = module.default ?? module.NODES ?? module.nodes;
    if (!nodes || typeof nodes !== "object") throw new Error("\u8282\u70B9\u5305\u5FC5\u987B\u5BFC\u51FA\u9ED8\u8BA4\u8282\u70B9\u6620\u5C04");
    return { ok: true, facesByNode: Object.fromEntries(Object.entries(nodes).map(([key, node2]) => [key, Object.keys(node2)])), packId, processId };
  }
  if (method === "handle.dispose") {
    await disposeHandle(String(params.handleId));
    return { ok: true };
  }
  if (method === "call.cancel") {
    calls.get(String(params.callId))?.abort(new Error("\u8C03\u7528\u5DF2\u53D6\u6D88"));
    return { ok: true };
  }
  if (method === "pack.shutdown") {
    for (const controller2 of calls.values()) controller2.abort(new Error("\u8282\u70B9\u5305\u5173\u95ED"));
    for (const id2 of objects.keys()) await disposeHandle(id2);
    sessions.clear();
    return { ok: true };
  }
  if (method === "message.close") {
    const token = String(params.sessionToken), session = sessions.get(token);
    sessions.delete(token);
    if (session?.definition.messageClose) await session.definition.messageClose({ ...session.params, ...params }, session.context);
    return { ok: true };
  }
  const node = nodes[String(params.flowType)];
  if (!node) throw new Error("\u8282\u70B9\u5B9E\u73B0\u4E0D\u5B58\u5728\uFF1A" + params.flowType);
  if (method === "message.open") {
    const token = String(params.sessionToken), context = makeContext(params, new AbortController().signal, token);
    sessions.set(token, { definition: node, params, context });
    if (node.messageOpen) await node.messageOpen(params, context);
    return { ok: true };
  }
  const face = method === "node.action" ? "actions" : method.slice("node.".length);
  const handler = node[face];
  if (typeof handler !== "function") throw new Error("\u8282\u70B9\u6267\u884C\u9762\u4E0D\u5B58\u5728\uFF1A" + face);
  const id = String(params.callId), controller = new AbortController();
  calls.set(id, controller);
  try {
    const context = makeContext(params, controller.signal);
    if (face === "read") Reflect.deleteProperty(context, "handles");
    const value = await handler(params, context);
    if (face === "run" && value && typeof value === "object" && Symbol.asyncIterator in value) {
      const iterator = value[Symbol.asyncIterator]();
      let last = null;
      for (; ; ) {
        controller.signal.throwIfAborted();
        const part = await iterator.next();
        if (part.done) return part.value === void 0 ? last : jsonResult(part.value);
        if (part.value === void 0) continue;
        last = jsonResult(part.value);
        await ask("ctx.yield", { callId: id, result: last });
      }
    }
    controller.signal.throwIfAborted();
    return face === "stream" && value === void 0 ? null : jsonResult(value);
  } finally {
    calls.delete(id);
    controller.abort(new Error("\u8C03\u7528\u5DF2\u7ED3\u675F"));
  }
}
var reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
reader.on("line", (line) => {
  let frame;
  try {
    frame = JSON.parse(line);
    if (frame.jsonrpc !== "2.0") throw new Error("JSON-RPC version invalid");
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
    reader.close();
    return;
  }
  if (!frame.method) {
    const reply = replies.get(String(frame.id));
    if (!reply) return;
    replies.delete(String(frame.id));
    if (frame.error) reply.reject(new Error(frame.error.message));
    else reply.resolve(frame.result ?? null);
    return;
  }
  const method = frame.method;
  void dispatch(method, frame.params ?? {}).then(
    (result) => frame.id === void 0 ? void 0 : send({ jsonrpc: "2.0", id: frame.id, result }),
    (error) => frame.id === void 0 ? void 0 : send({ jsonrpc: "2.0", id: frame.id, error: { code: -32e3, message: error instanceof Error ? error.message : String(error) } })
  ).finally(() => {
    if (method === "pack.shutdown") void writes.finally(() => process.exit(0));
  });
});
reader.on("close", () => {
  for (const controller of calls.values()) controller.abort();
  void writes.finally(() => process.exit(process.exitCode ?? 0));
});
