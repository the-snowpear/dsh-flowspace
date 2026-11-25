import { z } from "zod";
import type { JsonObject, JsonValue, PackManifest } from "../../sdk/index.ts";
import type { KvTable } from "@deepseek-ai/dsh-storage-domain";

export interface CapabilityCall {
  pack: PackManifest;
  nodeId: string;
  canvasId: string;
  runId?: string;
  callId: string;
}
export interface CapabilityDependencies {
  state: Pick<KvTable<string, JsonValue>, "get" | "put" | "delete">;
  log(level: string, message: string): void;
  progress?(ratio?: number, detail?: string): void;
  readVariable?(name: string): Promise<JsonValue>;
  writeVariable?(name: string, operation: string, value: JsonValue): Promise<JsonValue>;
  complete?(request: { system?: string; userText: string; provider?: string; model?: string }, signal: AbortSignal): Promise<JsonValue>;
  isAuthorizedSpill?(path: string): boolean;
  readFile?(path: string, signal: AbortSignal): Promise<string>;
  messagePeers?(): Promise<JsonValue>;
  sendMessage?(request: {to:string;parts:Array<{type:"text";text:string}>;replyTo?:string;clientMessageId?:string}): Promise<JsonValue>;
  fetchConnection?(request: {connectionKey:string;accountId?:string;pathOrUrl:string;signal:AbortSignal;method?:string;headers?:Record<string,string>;body?:string;json?:JsonValue;allowStatuses?:number[]}):Promise<JsonValue>;
  fetchHttp?(request: { url: string; method?: string; headers?: Record<string,string>; body?: string; json?: JsonValue }, signal: AbortSignal): Promise<JsonValue>;
  writeFile?(path: string, content: string, signal: AbortSignal): Promise<JsonValue>;
}
const scopeSchema = z.enum(["node", "run", "canvas"]);
const keySchema = z.string().min(1);

/** Author permissions are enforced once, at the executing Host capability boundary. */
export function createCapabilityBridge(call: CapabilityCall, deps: CapabilityDependencies) {
  return async (method: string, params: JsonObject, signal: AbortSignal): Promise<JsonValue | undefined> => {
    signal.throwIfAborted();
    const permissions = call.pack.permissions;
    if (method.startsWith("ctx.state.")) {
      const { scope, key } = z.object({ scope: scopeSchema, key: keySchema }).parse(params);
      const owner = scope === "canvas" ? call.canvasId : scope === "node" ? call.nodeId : call.runId;
      if (!owner) throw new Error("运行状态需要有效的运行");
      const id = JSON.stringify([call.pack.id, scope, owner, key]);
      if (method === "ctx.state.get") return deps.state.get(id) ?? null;
      if (method === "ctx.state.put") { await deps.state.put(id, z.json().parse(params.value) as JsonValue); return null; }
      if (method === "ctx.state.delete") { await deps.state.delete(id); return null; }
    }
    if (method === "ctx.log") {
      const { level, message } = z.object({ level: z.enum(["debug","info","warn","error"]).default("info"), message: z.string() }).parse(params);
      deps.log(level, message); return null;
    }
    if (method === "ctx.progress") {
      const { ratio, detail } = z.object({ ratio: z.number().min(0).max(1).optional(), detail: z.string().optional() }).parse(params);
      deps.progress?.(ratio, detail); return null;
    }
    if (method === "ctx.vars.get" || method === "ctx.vars.set") {
      if (!permissions.vars || permissions.vars === "none" || method === "ctx.vars.set" && permissions.vars !== "write")
        throw new Error("节点包未获变量权限");
      const { name } = z.object({ name: keySchema }).parse(params);
      if (method === "ctx.vars.get") {
        if (!deps.readVariable) throw new Error("变量服务不可用");
        return deps.readVariable(name);
      }
      if (!deps.writeVariable) throw new Error("变量服务不可用");
      const { operation, value } = z.object({ operation: z.enum(["set","append","increment","decrement","merge"]).default("set"), value: z.json() }).parse(params);
      return deps.writeVariable(name, operation, value as JsonValue);
    }
    if (method === "ctx.llm.complete") {
      if (!permissions.llm) throw new Error("节点包未获模型权限");
      if (!deps.complete) throw new Error("模型服务不可用");
      const request = z.object({ system: z.string().optional(), userText: z.string(), provider: z.string().optional(), model: z.string().optional() }).parse(params);
      return deps.complete(request, signal);
    }
    if (method === "ctx.files.read" || method === "ctx.files.write") {
      const { locatorOrPath } = z.object({ locatorOrPath: keySchema }).parse(params);
      const spill = deps.isAuthorizedSpill?.(locatorOrPath) === true;
      if (!permissions.files || permissions.files === "none" || permissions.files === "spill-only" && !spill ||
          method === "ctx.files.write" && permissions.files !== "workspace-write") throw new Error("节点包未获此文件访问权限");
      if (method === "ctx.files.read") {
        if (!deps.readFile) throw new Error("文件读取不可用");
        return deps.readFile(locatorOrPath, signal);
      }
      if (!deps.writeFile) throw new Error("文件写入不可用");
      return deps.writeFile(locatorOrPath, z.string().parse(params.content), signal);
    }
    if (method === "ctx.messages.peers") {
      if (!deps.messagePeers) throw new Error("消息端点不可用"); return deps.messagePeers();
    }
    if (method === "ctx.messages.send") {
      if (!deps.sendMessage) throw new Error("消息端点不可用");
      const request=z.object({to:z.string(),parts:z.array(z.object({type:z.literal("text"),text:z.string()})).min(1),replyTo:z.string().optional(),clientMessageId:z.string().optional()}).parse(params);
      return deps.sendMessage(request);
    }
    if (method === "ctx.http.fetch") {
      if (!permissions.hosts?.length || !deps.fetchHttp) throw new Error("节点包未获网络权限");
      const request = z.object({ url: z.string(), method: z.enum(["GET","POST","PUT","PATCH","DELETE","HEAD","OPTIONS"]).optional(),
        headers: z.record(z.string(),z.string()).optional(), body: z.string().optional(), json: z.json().optional() }).parse(params);
      return deps.fetchHttp(request,signal);
    }
    if (method === "ctx.connection.fetch") {
      const request=z.object({connectionKey:z.string(),accountId:z.string().optional(),pathOrUrl:z.string(),method:z.string().optional(),headers:z.record(z.string(),z.string()).optional(),body:z.string().optional(),json:z.json().optional(),allowStatuses:z.array(z.number().int()).optional()}).parse(params);
      if(!permissions.connections?.includes(request.connectionKey)||!deps.fetchConnection)throw new Error("节点包未获此账号连接权限");
      return deps.fetchConnection({...request,signal});
    }
    throw new Error("此节点调用不支持能力：" + method);
  };
}
