import { ProcessSupervisor, type ProcessCapabilityBridge } from "./processSupervisor.ts";
import { NodeRunner } from "./nodeRunner.ts";
import { PythonRunner } from "./pythonRunner.ts";
import { HostHandleStore } from "./handleStore.ts";
import type { PackSubprocess } from "./processSupervisor.ts";
import { createHash } from "node:crypto";
import type { FlowNode, FlowspaceDocument } from "../../types.ts";
import { inheritTaint } from "../../core/untrusted.ts";
import { canonicalJson } from "../../core/utils.ts";
import type { JsonObject, JsonValue, NodeFace, PackSummary } from "../../sdk/index.ts";
import type { ExecResult, ExecutionOptions, NodeExecutor } from "../../core/nodes/types.ts";
import { descriptorOf } from "../../core/nodes/registry.ts";
import { registerPackManifest } from "../../core/nodes/catalog.ts";
import { createPackExecutor } from "./executor.ts";
import { packNodeOutputs, type PackValueBoundary } from "./values.ts";
import { PackScanner, scanPackDirectory, type PackScanResult, type ScannedPack } from "./packScanner.ts";
import { PackTrustStore } from "./trustStore.ts";
import { SandboxRunner, type SandboxCapabilityBridge } from "./sandboxRunner.ts";
import type { HostCatalog } from "../catalog.ts";
import { SerialQueue, KeyedSerialQueue } from "../serialQueue.ts";

export interface PackServiceDependencies {
  trust: PackTrustStore;
  catalog: HostCatalog;
  workspaceRoots(): string[];
  values: PackValueBoundary;
  register(flowType: string, executor: NodeExecutor, codeSha256: string): () => void;
  capability(pack: ScannedPack, nodeId: string, runId: string | undefined, callId: string, options?: ExecutionOptions): SandboxCapabilityBridge;
  subprocess(): PackSubprocess | undefined;
  tainted?(callId: string): boolean;
  log(error: unknown): void;
}
interface ActivePack { hash: string; controller: AbortController; dispose(): void; }

/** Static discovery and user trust decide admission before any guest module enters a runner. */
export class PackService {
  private readonly scanner: PackScanner;
  private readonly runner = new SandboxRunner();
  private readonly supervisor: ProcessSupervisor;
  private readonly nodeRunner: NodeRunner;
  private readonly pythonRunner: PythonRunner;
  private readonly handles: HostHandleStore;
  private readonly runtimeStates = new Map<string,{status:"idle"|"preparing"|"running"|"error";detail?:string}>();
  private readonly messageQueue = new KeyedSerialQueue();
  private readonly processGenerations = new Map<string,number>();
  private readonly availability = new Map<string,"ready"|"busy"|"offline">();
  private readonly messageSessions = new Map<string,{packId:string;token:string;fingerprint:string;controller:AbortController}>();
  private readonly queue = new SerialQueue();
  private packs = new Map<string, ScannedPack>();
  private active = new Map<string, ActivePack>();
  private summaryIds = new Set<string>();
  private disposed = false;
  private readCache = new Map<string, { fingerprint: string; at: number; result: Promise<JsonValue> }>();

  constructor(private readonly deps: PackServiceDependencies) {
    this.handles=new HostHandleStore({dispose:async(processId,handleId)=>{await this.supervisor.requestForProcess(processId,"handle.dispose",{handleId});}});
    this.supervisor=new ProcessSupervisor({subprocess:deps.subprocess,hasHandles:id=>this.handles.hasProcess(id),onExit:async(packId,id)=>{await this.handles.releaseProcess(id);this.runtimeStates.set(packId,{status:"idle"});this.processGenerations.set(packId,(this.processGenerations.get(packId)??0)+1);for(const[nodeId,session]of this.messageSessions)if(session.packId===packId){session.controller.abort();this.messageSessions.delete(nodeId);}void this.reload().catch(deps.log);},
      onCircuit:(id,open)=>{this.runtimeStates.set(id,{status:open?"error":"idle",...(open?{detail:"连续三次异常退出，点击重试恢复"}:{})});void this.reload().catch(deps.log);},log:(id,message)=>deps.log(id+": "+message)});
    this.nodeRunner=new NodeRunner({subprocess:deps.subprocess,supervisor:this.supervisor});
    this.pythonRunner=new PythonRunner({subprocess:deps.subprocess});
    this.scanner = new PackScanner({ workspaceRoots: deps.workspaceRoots, onScan: result => this.apply(result), onError: deps.log });
  }
  start(): Promise<void> { return this.scanner.start(); }
  async reload(): Promise<void> { await this.scanner.scan(); }

  private apply(result: PackScanResult): Promise<void> {
    return this.queue.run(async () => {
      if (this.disposed) return;
      this.packs = new Map(result.packs.map(pack => [pack.manifest.id, pack]));
      for (const [id, active] of this.active) if (!this.packs.has(id)) { active.dispose(); this.active.delete(id); }
      const nextIds = new Set<string>();
      for (const pack of result.packs) {
        const id = pack.manifest.id;
        nextIds.add(id);
        const trustState = await this.deps.trust.acceptReload(pack);
        if (this.disposed) return;
        let active = this.active.get(id);
        if (active && (active.hash !== pack.codeSha256 || trustState !== "trusted")) {
          active.dispose(); this.active.delete(id); active = undefined;
        }
        let error: string | undefined;
        if (trustState === "trusted" && !active && !this.supervisor.isCircuitOpen(id)) {
          try {
            const controller = new AbortController();
            const unregister = registerPackManifest(pack.manifest);
            const executors: Array<() => void> = [];
            try {
              for (const node of pack.manifest.contributes.nodes ?? []) {

                executors.push(this.deps.register(node.flowType, async (flow, step, signal, options) => {
                  const config = descriptorOf(flow.flowType)!.configSchema.parse(flow.config ?? {});
                  let result: ExecResult;
                  if (step.triggerValues !== undefined) {
                    const event = await this.invokeFace(flow, "manual", { callId: step.id, nodeId: flow.id, runId: options?.runId ?? "", config,
                      flowType: node.flowType, values: step.triggerValues }, signal, options);
                    result = await packNodeOutputs(flow, event === null ? { outputs: {}, routes: [] } : event as never, this.deps.values, options?.listLimit);
                  } else result = await createPackExecutor(async (request, signal, options) => this.invokeFace(flow, "run", JSON.parse(JSON.stringify({ ...request, nodeId: flow.id })) as JsonObject, signal, options) as never, this.deps.values)(flow,step,signal,options);
                  if ((this.deps.tainted?.(step.id) || pack.manifest.runtime !== "sandbox" && !this.deps.trust.trustedOutput(pack)) && !("awaiting" in result)) {
                    result.source = inheritTaint(result.source, { taint: "untrusted" });
                    if (result.portOutputs) result.portOutputs = Object.fromEntries(Object.entries(result.portOutputs).map(([key,value]) => [key,inheritTaint(value,{taint:"untrusted"})]));
                  }
                  return result;
                }, pack.codeSha256));
              }
            } catch (failure) { executors.forEach(dispose => dispose()); unregister(); throw failure; }
            this.active.set(id, { hash: pack.codeSha256, controller, dispose: () => { controller.abort(new Error("节点包已停用或需要重新确认")); void this.supervisor.closePack(id).catch(this.deps.log); executors.forEach(dispose => dispose()); unregister(); } });
          } catch (failure) { error = failure instanceof Error ? failure.message : String(failure); }
        }
        const widgets = trustState === "trusted" && !error ? pack.widgets : {};
        this.deps.catalog.updatePack({ id, version: pack.manifest.version, title: pack.manifest.title,
          ...(pack.manifest.description ? { description: pack.manifest.description } : {}), runtime: pack.manifest.runtime,
          location: pack.location, directory: pack.packDir, permissions: pack.manifest.permissions,
          ...(pack.manifest.connections ? { connections: pack.manifest.connections } : {}),
          trustState: this.supervisor.isCircuitOpen(id) ? "circuit_open" : error ? "error" : trustState,
          runtimeStatus:this.runtimeStates.get(id)?.status??"idle",runtimeDetail:this.runtimeStates.get(id)?.detail, trustedOutput:this.deps.trust.trustedOutput(pack), devMode: this.deps.trust.record(pack)?.devMode ?? false, ...(error ? { error } : {}) }, widgets);
      }
      for (const failure of result.errors) {
        const id = failure.packDir;
        nextIds.add(id);
        this.deps.catalog.updatePack({ id, version: "", title: failure.packId ?? failure.packDir, runtime: "sandbox",
          location: failure.location, directory: failure.packDir, permissions: {}, trustState: "error", devMode: false, error: failure.message });
      }
      for (const id of this.summaryIds) if (!nextIds.has(id)) this.deps.catalog.removePack(id);
      this.summaryIds = nextIds;
    });
  }

  validateHandle(value: JsonValue, node: FlowNode): void {
    const packId=node.flowType?.split("/")[0]??"",processId=this.supervisor.processId(packId);
    if(!processId)throw new Error("句柄所属进程已结束");this.handles.validate(value,{packId,processId});
  }
  releaseRun(runId:string):Promise<void>{return this.handles.releaseRun(runId);}
  async setOutputTrust(id:string,trusted:boolean):Promise<void>{await this.deps.trust.setOutputTrust(this.requirePack(id),trusted);this.readCache.clear();await this.reload();}
  async reset(id:string):Promise<void>{await this.supervisor.closePack(id);this.supervisor.resetCircuit(id);await this.reload();}
  messageAvailability(node:FlowNode):"ready"|"busy"|"offline"{return this.availability.get(node.id)??"ready";}
  syncMessageSession(node:FlowNode,peers:import("../../sdk/index.ts").MessagePeer[]):Promise<void>{return this.messageQueue.run(node.id,()=>this.syncMessageSessionLocked(node,peers));}
  private async syncMessageSessionLocked(node: FlowNode, peers: import("../../sdk/index.ts").MessagePeer[]): Promise<void> {
    const id=node.flowType?.split("/")[0]??"",pack=this.packs.get(id),existing=this.messageSessions.get(node.id);
    const fingerprint=this.fingerprint(node)+JSON.stringify(peers);
    if(existing&&(existing.fingerprint!==fingerprint||!this.supervisor.processId(existing.packId)||!peers.length||!pack||this.deps.trust.status(pack)!=="trusted")){
      this.messageSessions.delete(node.id);this.availability.delete(node.id);existing.controller.abort();await this.supervisor.closeSession(existing.packId,existing.token);
    }
    if(!pack||pack.manifest.runtime==="sandbox"||!peers.length||this.messageSessions.has(node.id)||this.deps.trust.status(pack)!=="trusted")return;
    const current=await scanPackDirectory(pack.packDir,pack.location,pack.workspaceRoot);if(current.codeSha256!==pack.codeSha256)return;
    const active=this.active.get(id);if(!active)return;
    const controller=new AbortController(),token=crypto.randomUUID(),signal=AbortSignal.any([controller.signal,active.controller.signal]);
    const spec=pack.manifest.runtime==="node"?await this.nodeRunner.prepare(current,signal):await this.pythonRunner.prepare(current,signal);
    signal.throwIfAborted();
    if(this.active.get(id)!==active||this.deps.trust.status(pack)!=="trusted")throw new Error("节点包在准备期间已停用");
    this.messageSessions.set(node.id,{packId:id,token,fingerprint,controller});
    const bridge:ProcessCapabilityBridge=async(method,params,context)=>{
      const session=this.messageSessions.get(node.id);if(!session||session.token!==token||controller.signal.aborted)throw new Error("消息会话令牌已失效");
      if(method==="ctx.messages.setAvailability"){
        if(!["ready","busy","offline"].includes(String(params.availability)))throw new Error("无效消息端点状态");
        this.availability.set(node.id,params.availability as "ready"|"busy"|"offline");this.deps.catalog.invalidate();return null;
      }
      if(!["ctx.messages.peers","ctx.messages.send","ctx.log"].includes(method))throw new Error("常驻消息会话不允许此能力");
      return this.deps.capability(pack,node.id,undefined,token)(method,params,context.signal);
    };
    try{await this.supervisor.openSession(spec,token,node.id,node.config??{},peers,bridge,signal,node.flowType);}
    catch(error){this.messageSessions.delete(node.id);controller.abort();throw error;}
  }

  async syncRemovedMessageSessions(liveIds:ReadonlySet<string>):Promise<void>{
    for(const [nodeId,session]of this.messageSessions)if(!liveIds.has(nodeId))await this.messageQueue.run(nodeId,async()=>{
      if(this.messageSessions.get(nodeId)!==session)return;this.messageSessions.delete(nodeId);this.availability.delete(nodeId);session.controller.abort();await this.supervisor.closeSession(session.packId,session.token);
    });
  }

  processOutputUntrusted(node:FlowNode):boolean{const p=this.packs.get(node.flowType?.split("/")[0]??"");return !!p&&p.manifest.runtime!=="sandbox"&&!this.deps.trust.trustedOutput(p);}

  async migrateDocument(document:FlowspaceDocument):Promise<void>{
    const nodes=[...document.nodes,...(document.templates??[]).flatMap(template=>template.nodes),...(document.snapshots??[]).flatMap(snapshot=>snapshot.nodes)];
    for(const node of nodes){
      const descriptor=descriptorOf(node.flowType),version=node.configVersion??1;
      if(!descriptor?.manifest?.faces.includes("migrate")||version>=descriptor.version||!this.active.has(node.flowType!.split("/")[0]))continue;
      try{
        const result=await this.invokeFace(node,"migrate",{callId:crypto.randomUUID(),oldConfig:node.config??{},fromVersion:version},AbortSignal.timeout(30000));
        if(!result||typeof result!=="object"||Array.isArray(result)||!result.config)throw new Error("迁移面没有返回配置");
        const config=descriptor.configSchema.parse(result.config);
        node.config=config;node.configVersion=descriptor.version;
      }catch(error){this.deps.log(error);}
    }
  }

  fingerprint(node: FlowNode): string {
    const pack = this.packs.get(node.flowType?.split("/")[0] ?? "");
    return createHash("sha256").update(canonicalJson({ flowType: node.flowType, config: node.config ?? {}, hash: pack?.codeSha256 ?? "", generation:this.processGenerations.get(pack?.manifest.id??"")??0 })).digest("hex");
  }

  read(node: FlowNode, signal: AbortSignal): Promise<JsonValue> {
    const id=node.flowType?.split("/")[0]??"",pack=this.requirePack(id);
    if(!this.active.has(id)||this.deps.trust.status(pack)!=="trusted")throw new Error("节点包未获授权");
    const key=this.fingerprint(node),current=this.readCache.get(node.id);
    if(current&&current.fingerprint===key&&Date.now()-current.at<5000)return current.result;
    const callId=crypto.randomUUID();
    const result=this.invokeFace(node,"read",{callId},AbortSignal.any([signal,AbortSignal.timeout(2000)])).then(value=>(this.deps.tainted?.(callId)||this.processOutputUntrusted(node))&&value&&typeof value==="object"&&!Array.isArray(value)?{...value,taint:"untrusted"}:value);
    this.readCache.set(node.id,{fingerprint:key,at:Date.now(),result});
    return result;
  }

  async invokeFace(node: FlowNode, face: NodeFace, params: JsonObject, signal: AbortSignal, options?: ExecutionOptions): Promise<JsonValue> {
    const id = node.flowType?.split("/")[0] ?? "";
    const pack = this.requirePack(id), active = this.active.get(id);
    const declaration = pack.manifest.contributes.nodes?.find(declaration => declaration.flowType === node.flowType);
    if (!active || !declaration?.faces.includes(face) || this.deps.trust.status(pack) !== "trusted" || this.supervisor.isCircuitOpen(id)) throw new Error("节点包未启用或不提供此执行面");
    const current = await scanPackDirectory(pack.packDir, pack.location, pack.workspaceRoot);
    signal = AbortSignal.any([signal, active.controller.signal]); signal.throwIfAborted();
    if (current.codeSha256 !== pack.codeSha256 || this.active.get(id) !== active) throw new Error("节点包代码已变化，请等待重载并重新确认");
    const config = face==="migrate" ? node.config??{} : descriptorOf(node.flowType)!.configSchema.parse(node.config ?? {});
    const request: JsonObject = { ...params, config, flowType: node.flowType!, nodeId: node.id };
    if(pack.manifest.runtime!=="sandbox"){
      this.runtimeStates.set(id,{status:"preparing"});await this.reload();
      try{
        const spec=pack.manifest.runtime==="node"?await this.nodeRunner.prepare(current,signal):await this.pythonRunner.prepare(current,signal);
        this.runtimeStates.set(id,{status:"running"});await this.reload();
        const bridge:ProcessCapabilityBridge=async(method,params,context)=>{
          if(method==="ctx.handles.register"){
            const customType=String(params.customType) as import("../../sdk/index.ts").CustomTypeId;
            const token=this.handles.register({packId:id,processId:context.processId,runId:context.runId??"",customType,...(typeof params.summary==="string"?{summary:params.summary}:{})});
            return {handleId:token.handleId};
          }
          if(method==="ctx.files.openReadPath"){
            if(!["workspace-read","workspace-write"].includes(pack.manifest.permissions.files??""))throw new Error("节点包未获工作区读取权限");
            if(!this.deps.values.resolveFile)throw new Error("文件解析不可用");return this.deps.values.resolveFile(String(params.locatorOrPath),node);
          }
          if(face==="read"&&["ctx.llm.complete","ctx.http.fetch","ctx.connection.fetch","ctx.vars.set","ctx.files.write"].includes(method))throw new Error("read 面禁止此能力");
          return this.deps.capability(pack,node.id,typeof request.runId==="string"?request.runId:undefined,String(request.callId),options)(method,params,context.signal);
        };
        return await this.supervisor.request(spec,face==="actions"?"node.action":"node."+face,request,bridge,signal,face==="read"?2000:face==="message"?10000:pack.manifest.isolation?.timeoutMs);
      }catch(error){this.runtimeStates.set(id,{status:"error",detail:error instanceof Error?error.message:String(error)});await this.reload();throw error;}
    }
    return this.runner.run({ packId:id,packDir:pack.packDir,entry:pack.manifest.entry!,sources:current.sources,
      flowType:node.flowType!,face,request,isolation:pack.manifest.isolation },
      async (method, params, capabilitySignal) => {
        if (face === "read" && ["ctx.llm.complete", "ctx.http.fetch", "ctx.connection.fetch", "ctx.vars.set", "ctx.files.write"].includes(method)) throw new Error("read 面不允许模型或网络调用");
        return this.deps.capability(pack,node.id,typeof request.runId === "string"?request.runId:undefined,String(request.callId),options)(method,params,capabilitySignal);
      },signal);
  }

  private requirePack(id: string): ScannedPack {
    const pack = this.packs.get(id);
    if (!pack) throw new Error("节点包未找到，请重新扫描");
    return pack;
  }
  async trust(id: string, devMode?: boolean): Promise<void> {
    const pack = this.requirePack(id);
    const current = await scanPackDirectory(pack.packDir, pack.location, pack.workspaceRoot);
    if (current.codeSha256 !== pack.codeSha256) throw new Error("节点包已变化，请重新扫描并审阅");
    await this.deps.trust.trust(current, { devMode }); await this.reload();
  }
  async setEnabled(id: string, enabled: boolean): Promise<void> { await this.deps.trust.setEnabled(this.requirePack(id), enabled); await this.reload(); }
  async setDevMode(id: string, devMode: boolean): Promise<void> { await this.deps.trust.setDevMode(this.requirePack(id), devMode); await this.reload(); }
  async dispose(): Promise<void> {
    this.disposed = true; this.scanner.dispose();
    await this.queue.run(async () => {});
    for (const active of this.active.values()) active.dispose();
    this.active.clear(); for(const session of this.messageSessions.values())session.controller.abort();this.messageSessions.clear();await this.handles.dispose().catch(this.deps.log); await this.supervisor.dispose(); await this.runner.dispose();
  }
}
