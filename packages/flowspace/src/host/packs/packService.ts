import { createHash } from "node:crypto";
import type { FlowNode } from "../../types.ts";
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
import { SerialQueue } from "../serialQueue.ts";

export interface PackServiceDependencies {
  trust: PackTrustStore;
  catalog: HostCatalog;
  workspaceRoots(): string[];
  values: PackValueBoundary;
  register(flowType: string, executor: NodeExecutor, codeSha256: string): () => void;
  capability(pack: ScannedPack, nodeId: string, runId: string | undefined, callId: string, options?: ExecutionOptions): SandboxCapabilityBridge;
  tainted?(callId: string): boolean;
  log(error: unknown): void;
}
interface ActivePack { hash: string; controller: AbortController; dispose(): void; }

/** Static discovery and user trust decide admission before any guest module enters a runner. */
export class PackService {
  private readonly scanner: PackScanner;
  private readonly runner = new SandboxRunner();
  private readonly queue = new SerialQueue();
  private packs = new Map<string, ScannedPack>();
  private active = new Map<string, ActivePack>();
  private summaryIds = new Set<string>();
  private disposed = false;
  private readCache = new Map<string, { fingerprint: string; at: number; result: Promise<JsonValue> }>();

  constructor(private readonly deps: PackServiceDependencies) {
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
        if (trustState === "trusted" && !active) {
          try {
            if (pack.manifest.runtime !== "sandbox") throw new Error("此进程运行时尚未启用");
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
                  if (this.deps.tainted?.(step.id) && !("awaiting" in result)) {
                    result.source = inheritTaint(result.source, { taint: "untrusted" });
                    if (result.portOutputs) result.portOutputs = Object.fromEntries(Object.entries(result.portOutputs).map(([key,value]) => [key,inheritTaint(value,{taint:"untrusted"})]));
                  }
                  return result;
                }, pack.codeSha256));
              }
            } catch (failure) { executors.forEach(dispose => dispose()); unregister(); throw failure; }
            this.active.set(id, { hash: pack.codeSha256, controller, dispose: () => { controller.abort(new Error("节点包已停用或需要重新确认")); executors.forEach(dispose => dispose()); unregister(); } });
          } catch (failure) { error = failure instanceof Error ? failure.message : String(failure); }
        }
        const widgets = trustState === "trusted" && !error ? pack.widgets : {};
        this.deps.catalog.updatePack({ id, version: pack.manifest.version, title: pack.manifest.title,
          ...(pack.manifest.description ? { description: pack.manifest.description } : {}), runtime: pack.manifest.runtime,
          location: pack.location, directory: pack.packDir, permissions: pack.manifest.permissions,
          ...(pack.manifest.connections ? { connections: pack.manifest.connections } : {}),
          trustState: error ? "error" : trustState, devMode: this.deps.trust.record(pack)?.devMode ?? false, ...(error ? { error } : {}) }, widgets);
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

  fingerprint(node: FlowNode): string {
    const pack = this.packs.get(node.flowType?.split("/")[0] ?? "");
    return createHash("sha256").update(canonicalJson({ flowType: node.flowType, config: node.config ?? {}, hash: pack?.codeSha256 ?? "" })).digest("hex");
  }

  read(node: FlowNode, signal: AbortSignal): Promise<JsonValue> {
    const id=node.flowType?.split("/")[0]??"",pack=this.requirePack(id);
    if(!this.active.has(id)||this.deps.trust.status(pack)!=="trusted")throw new Error("节点包未获授权");
    const key=this.fingerprint(node),current=this.readCache.get(node.id);
    if(current&&current.fingerprint===key&&Date.now()-current.at<5000)return current.result;
    const callId=crypto.randomUUID();
    const result=this.invokeFace(node,"read",{callId},AbortSignal.any([signal,AbortSignal.timeout(2000)])).then(value=>this.deps.tainted?.(callId)&&value&&typeof value==="object"&&!Array.isArray(value)?{...value,taint:"untrusted"}:value);
    this.readCache.set(node.id,{fingerprint:key,at:Date.now(),result});
    return result;
  }

  async invokeFace(node: FlowNode, face: NodeFace, params: JsonObject, signal: AbortSignal, options?: ExecutionOptions): Promise<JsonValue> {
    const id = node.flowType?.split("/")[0] ?? "";
    const pack = this.requirePack(id), active = this.active.get(id);
    const declaration = pack.manifest.contributes.nodes?.find(declaration => declaration.flowType === node.flowType);
    if (!active || !declaration?.faces.includes(face) || this.deps.trust.status(pack) !== "trusted") throw new Error("节点包未启用或不提供此执行面");
    const current = await scanPackDirectory(pack.packDir, pack.location, pack.workspaceRoot);
    signal = AbortSignal.any([signal, active.controller.signal]); signal.throwIfAborted();
    if (current.codeSha256 !== pack.codeSha256 || this.active.get(id) !== active) throw new Error("节点包代码已变化，请等待重载并重新确认");
    const config = descriptorOf(node.flowType)!.configSchema.parse(node.config ?? {});
    const request: JsonObject = { ...params, config, flowType: node.flowType!, nodeId: node.id };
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
    this.active.clear(); await this.runner.dispose();
  }
}
