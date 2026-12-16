import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { JsonObject, JsonValue, NodeRuntimeDefinition, HandleToken } from "../../sdk/index.ts";

// Capture the protocol channel before any package module loads; ordinary logging belongs to stderr.
const protocolWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
console.log = console.info = console.debug = console.warn = console.error.bind(console);
let writes: Promise<void> = Promise.resolve();
const send = (frame: unknown): Promise<void> => {
  const data = JSON.stringify(frame) + "\n";
  const next = writes.then(() => new Promise<void>((resolve, reject) => { protocolWrite(data, "utf8", error => error ? reject(error) : resolve()); }));
  writes = next.catch(() => {}); return next;
};
interface RpcFrame { jsonrpc: "2.0"; id?: string | number; method?: string; params?: JsonObject; result?: JsonValue; error?: { message?: string }; }
const replies = new Map<string, { resolve(value: JsonValue): void; reject(error: unknown): void }>();
const calls = new Map<string, AbortController>();
const objects = new Map<string, { value: unknown; token: HandleToken }>();
const sessions = new Map<string, { definition: NodeRuntimeDefinition; params: JsonObject; context: ReturnType<typeof makeContext> }>();
let serial = 0, nodes: Record<string, NodeRuntimeDefinition> = {}, processId = "", packId = "";

function ask(method: string, params: JsonObject): Promise<JsonValue> {
  const id = "child-" + (++serial);
  return new Promise((resolve, reject) => {
    replies.set(id, { resolve, reject });
    void send({ jsonrpc: "2.0", id, method, params }).catch(error => { replies.delete(id); reject(error); });
  });
}
function makeContext(request: JsonObject, signal: AbortSignal, sessionToken?: string) {
  const callId = String(request.callId ?? ""), runId = typeof request.runId === "string" ? request.runId : "";
  const scope: JsonObject = sessionToken ? { sessionToken } : { callId };
  const invoke = (method: string, params: JsonObject = {}) => {
    signal.throwIfAborted();
    if (sessionToken && !sessions.has(sessionToken)) throw new Error("常驻消息会话已失效");
    return ask(method, { ...params, ...scope });
  };
  return {
    signal,
    log(level: string, message: string) { void invoke("ctx.log", { level, message }).catch(() => {}); },
    progress(ratio: number, detail?: string) { void invoke("ctx.progress", { ratio, ...(detail ? { detail } : {}) }).catch(() => {}); },
    state: { get: (scope: string, key: string) => invoke("ctx.state.get", { scope, key }),
      put: (scope: string, key: string, value: JsonValue) => invoke("ctx.state.put", { scope, key, value }),
      delete: (scope: string, key: string) => invoke("ctx.state.delete", { scope, key }) },
    vars: { get: (name: string) => invoke("ctx.vars.get", { name }),
      set: (name: string, value: JsonValue, operation?: string) => invoke("ctx.vars.set", { name, value, ...(operation ? { operation } : {}) }) },
    llm: { complete: (params: JsonObject) => invoke("ctx.llm.complete", params) },
    http: { fetch: (url: string, options: JsonObject = {}) => invoke("ctx.http.fetch", { ...options, url }) },
    connection: { fetch: (connectionKey: string, options: JsonObject) => invoke("ctx.connection.fetch", { ...options, connectionKey, pathOrUrl: options.path ?? options.url }) },
    files: { read: (locatorOrPath: string, options: JsonObject = {}) => invoke("ctx.files.read", { ...options, locatorOrPath }),
      write: (locatorOrPath: string, content: string, options: JsonObject = {}) => invoke("ctx.files.write", { ...options, locatorOrPath, content }),
      openReadPath: (locatorOrPath: string) => invoke("ctx.files.openReadPath", { locatorOrPath }) },
    messages: { peers: () => invoke("ctx.messages.peers"), send: (params: JsonObject) => invoke("ctx.messages.send", params),
      setAvailability: (availability: string) => invoke("ctx.messages.setAvailability", { availability }) },
    handles: {
      async register(customType: string, value: unknown, options: { summary?: string } = {}): Promise<HandleToken> {
        if (!runId) throw new Error("句柄必须属于一个运行");
        const result = await invoke("ctx.handles.register", { runId, customType, ...(options.summary ? { summary: options.summary } : {}) }) as JsonObject;
        if (typeof result.handleId !== "string") throw new Error("Host 未返回句柄标识");
        const token: HandleToken = { kind: "handle", handleId: result.handleId, customType: customType as HandleToken["customType"], ...(options.summary ? { summary: options.summary } : {}) };
        objects.set(token.handleId, { value, token }); return token;
      },
      get<T = unknown>(token: HandleToken): T {
        const entry = objects.get(token.handleId);
        if (!entry || token.kind !== "handle" || entry.token.customType !== token.customType) throw new Error("句柄不属于此进程或已释放");
        return entry.value as T;
      },
    },
  };
}
async function disposeHandle(id: string): Promise<void> {
  const entry = objects.get(id); objects.delete(id);
  if (!entry?.value || typeof entry.value !== "object") return;
  const value = entry.value as { dispose?(): unknown; close?(): unknown; [Symbol.asyncDispose]?(): unknown; [Symbol.dispose]?(): unknown };
  if (value[Symbol.asyncDispose]) await value[Symbol.asyncDispose]!();
  else if (value[Symbol.dispose]) value[Symbol.dispose]!();
  else if (value.dispose) await value.dispose(); else if (value.close) await value.close();
}
function jsonResult(value: unknown, ancestors = new Set<unknown>()): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value)) return value as JsonValue;
  if (!value || typeof value !== "object" || ancestors.has(value)) throw new Error("节点包结果必须是有限、无循环的 JSON 值");
  const next = new Set(ancestors).add(value);
  if (Array.isArray(value)) return value.map(item => jsonResult(item, next));
  if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error("节点包结果必须是普通 JSON 对象");
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => item === undefined ? [] : [[key, jsonResult(item, next)]]));
}
async function dispatch(method: string, params: JsonObject): Promise<JsonValue> {
  if (method === "pack.init") {
    packId = String(params.packId); processId = String(params.processId);
    const root = resolve(String(params.packDir)), entry = resolve(root, String(params.entry)), offset = relative(root, entry);
    if (offset === ".." || offset.startsWith(".." + sep) || isAbsolute(offset)) throw new Error("节点入口超出冻结目录");
    const module = await import(pathToFileURL(entry).href);
    nodes = module.default ?? module.NODES ?? module.nodes;
    if (!nodes || typeof nodes !== "object") throw new Error("节点包必须导出默认节点映射");
    return { ok: true, facesByNode: Object.fromEntries(Object.entries(nodes).map(([key, node]) => [key, Object.keys(node)])), packId, processId };
  }
  if (method === "handle.dispose") { await disposeHandle(String(params.handleId)); return { ok: true }; }
  if (method === "call.cancel") { calls.get(String(params.callId))?.abort(new Error("调用已取消")); return { ok: true }; }
  if (method === "pack.shutdown") {
    for (const controller of calls.values()) controller.abort(new Error("节点包关闭"));
    for (const id of objects.keys()) await disposeHandle(id); sessions.clear();
    return { ok: true };
  }
  if (method === "message.close") {
    const token = String(params.sessionToken), session = sessions.get(token); sessions.delete(token);
    if (session?.definition.messageClose) await session.definition.messageClose({ ...session.params, ...params } as never, session.context as never);
    return { ok: true };
  }
  const node = nodes[String(params.flowType)]; if (!node) throw new Error("节点实现不存在：" + params.flowType);
  if (method === "message.open") {
    const token = String(params.sessionToken), context = makeContext(params, new AbortController().signal, token);
    sessions.set(token, { definition: node, params, context });
    if (node.messageOpen) await node.messageOpen(params as never, context as never);
    return { ok: true };
  }
  const face = method === "node.action" ? "actions" : method.slice("node.".length);
  const handler = node[face as keyof NodeRuntimeDefinition]; if (typeof handler !== "function") throw new Error("节点执行面不存在：" + face);
  const id = String(params.callId), controller = new AbortController(); calls.set(id, controller);
  try {
    const context = makeContext(params, controller.signal);
    // Handle lookup is process-local and never passes through the Host capability bridge.
    if (face === "read") Reflect.deleteProperty(context, "handles");
    const value = await (handler as unknown as (request: JsonObject, context: unknown) => unknown)(params, context);
    if (face === "run" && value && typeof value === "object" && Symbol.asyncIterator in value) {
      const iterator = (value as AsyncIterable<unknown>)[Symbol.asyncIterator]();
      let last: JsonValue = null;
      for (;;) {
        controller.signal.throwIfAborted();
        const part = await iterator.next();
        if (part.done) return part.value === undefined ? last : jsonResult(part.value);
        if (part.value === undefined) continue;
        last = jsonResult(part.value);
        await ask("ctx.yield", { callId: id, result: last });
      }
    }
    controller.signal.throwIfAborted(); return face === "stream" && value === undefined ? null : jsonResult(value);
  } finally { calls.delete(id); controller.abort(new Error("调用已结束")); }
}

const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
reader.on("line", (line: string) => {
  let frame: RpcFrame;
  try { frame = JSON.parse(line) as RpcFrame; if (frame.jsonrpc !== "2.0") throw new Error("JSON-RPC version invalid"); }
  catch (error) { console.error(error); process.exitCode = 1; reader.close(); return; }
  if (!frame.method) {
    const reply = replies.get(String(frame.id)); if (!reply) return;
    replies.delete(String(frame.id)); if (frame.error) reply.reject(new Error(frame.error.message)); else reply.resolve(frame.result ?? null);
    return;
  }
  const method = frame.method;
  void dispatch(method, frame.params ?? {}).then(result => frame.id === undefined ? undefined : send({ jsonrpc: "2.0", id: frame.id, result }),
    error => frame.id === undefined ? undefined : send({ jsonrpc: "2.0", id: frame.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } }))
    .finally(() => { if (method === "pack.shutdown") void writes.finally(() => process.exit(0)); });
});
reader.on("close", () => { for (const controller of calls.values()) controller.abort(); void writes.finally(() => process.exit(process.exitCode ?? 0)); });
