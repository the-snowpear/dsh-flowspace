import { localizedManifest, portablePackTemplates } from "../catalog.ts";
import { readOnlyFaces } from "../../sdk/index.ts";
import { z } from "zod";
import { snapshotWithContent } from "../../core/nodes/input.ts";
import { isUntrusted } from "../../core/untrusted.ts";
import { jsonRequest, resolvePackEdit } from "./editHooks.ts";
import { ProcessSupervisor, type ProcessCapabilityBridge } from "./processSupervisor.ts";
import { NodeRunner } from "./nodeRunner.ts";
import { PythonRunner } from "./pythonRunner.ts";
import { HostHandleStore } from "./handleStore.ts";
import type { PackSubprocess } from "./processSupervisor.ts";
import { createHash } from "node:crypto";
import type { FlowNode, FlowspaceDocument, RunStep } from "../../types.ts";
import { inheritTaint } from "../../core/untrusted.ts";
import { canonicalJson } from "../../core/utils.ts";
import type { CustomTypeId, JsonObject, JsonValue, MessagePeer, NodeFace, PackSummary } from "../../sdk/index.ts";
import type { ExecResult, ExecutionOptions, NodeExecutor } from "../../core/nodes/types.ts";
import { descriptorOf, portsOf } from "../../core/nodes/registry.ts";
import { registerPackManifest, customTypeOf } from "../../core/nodes/catalog.ts";
import { createPackExecutor, packRunResult } from "./executor.ts";
import { packNodeOutputs, unpackNodeInputs, type PackValueBoundary } from "./values.ts";
import { PackScanner, scanPackDirectory, type PackScanResult, type ScannedPack } from "./packScanner.ts";
import { PackTrustStore } from "./trustStore.ts";
import { scaffoldPack, isStockScaffold, writeWorkspacePack } from "./scaffold.ts";
import { exportRequest, readScript, scriptManifest, scriptSources, scriptPackFiles, type ScriptGrants, type ExportScriptRequest } from "./scriptService.ts";
import type { NodeRunResult } from "../../sdk/index.ts";
import type { CreatePackRequest } from "../../sdk/index.ts";
import { SandboxRunner, type SandboxCapabilityBridge } from "./sandboxRunner.ts";
import type { HostCatalog } from "../catalog.ts";
import { SerialQueue, KeyedSerialQueue } from "../serialQueue.ts";

export interface PackServiceDependencies {
  trust: PackTrustStore;
  catalog: HostCatalog;
  workspaceRoots(): string[];
  values: PackValueBoundary;
  register(flowType: string, executor: NodeExecutor, codeSha256: string): () => void;
  capability(pack: Pick<ScannedPack, "manifest">, nodeId: string, runId: string | undefined, callId: string, options?: ExecutionOptions): SandboxCapabilityBridge;
  subprocess(): PackSubprocess | undefined;
  isCallTainted?(id: string): boolean;
  previousSuccess?(nodeId: string): RunStep | undefined;
  tainted?(callId: string): boolean;
  log(error: unknown): void;
}
interface ActivePack { hash: string; controller: AbortController; dispose(): Promise<void>; }
type Availability = "ready" | "busy" | "offline";
type RuntimeState = { status: NonNullable<PackSummary["runtimeStatus"]>; detail?: string };
interface MessageSession { packId: string; token: string; fingerprint: string; controller: AbortController; }

/** `read` faces feed prompts, so they may not call models, the network or write anything. */
const READ_FORBIDDEN = new Set(["ctx.llm.complete", "ctx.http.fetch", "ctx.connection.fetch", "ctx.vars.set", "ctx.files.write", "ctx.state.put", "ctx.state.delete", "ctx.messages.send", "ctx.handles.register"]);
const RESIDENT_MESSAGE_METHODS = new Set(["ctx.messages.peers", "ctx.messages.send", "ctx.log"]);
const packIdOf = (node: FlowNode): string => node.flowType?.split("/")[0] ?? "";

/** Static discovery and user trust decide admission before any guest module enters a runner. */
export class PackService {
  private readonly scanner: PackScanner;
  private readonly runner = new SandboxRunner();
  private readonly supervisor: ProcessSupervisor;
  private readonly nodeRunner: NodeRunner;
  private readonly pythonRunner: PythonRunner;
  private readonly handles: HostHandleStore;
  private readonly runtimeStates = new Map<string, RuntimeState>();
  private definitionHashes = new Map<string, string>();
  private readonly deliveryQueue = new KeyedSerialQueue();
  private readonly messageQueue = new KeyedSerialQueue();
  private readonly processGenerations = new Map<string, number>();
  private readonly availability = new Map<string, Availability>();
  private readonly messageSessions = new Map<string, MessageSession>();
  private readonly queue = new SerialQueue();
  private packs = new Map<string, ScannedPack>();
  private active = new Map<string, ActivePack>();
  private summaryIds = new Set<string>();
  private disposed = false;
  private readCache = new Map<string, Map<string | undefined, { fingerprint: string; at: number; result: Promise<JsonValue> }>>();

  constructor(private readonly deps: PackServiceDependencies) {
    this.handles = new HostHandleStore({
      dispose: async (processId, handleId) => { await this.supervisor.requestForProcess(processId, "handle.dispose", { handleId }); },
    });
    this.supervisor = new ProcessSupervisor({
      subprocess: deps.subprocess,
      hasHandles: (id) => this.handles.hasProcess(id),
      onExit: async (packId, id) => {
        await this.handles.releaseProcess(id);
        this.updateRuntime(packId, { status: "idle" });
        // A new process generation changes read fingerprints, so cached reads from the old process expire.
        this.processGenerations.set(packId, (this.processGenerations.get(packId) ?? 0) + 1);
        for (const [nodeId, session] of this.messageSessions) {
          if (session.packId !== packId) continue;
          session.controller.abort();
          this.messageSessions.delete(nodeId);
        }
      },
      onCircuit: (id, open) => {
        this.updateRuntime(id, { status: open ? "error" : "idle" });
      },
      log: (id, message) => deps.log(id + ": " + message),
    });
    this.nodeRunner = new NodeRunner({ subprocess: deps.subprocess, supervisor: this.supervisor });
    this.pythonRunner = new PythonRunner({ subprocess: deps.subprocess });
    this.scanner = new PackScanner({ workspaceRoots: deps.workspaceRoots, onScan: (result) => this.apply(result), onError: deps.log });
  }
  start(): Promise<void> { return this.scanner.start(); }
  async reload(): Promise<void> { await this.scanner.scan(); }

  async create(request: CreatePackRequest): Promise<void> {
    await this.queue.run(() => scaffoldPack(request, this.deps.workspaceRoots()));
    await this.reload();
  }

  async exportScript(node: FlowNode, input: ExportScriptRequest) {
    const request = exportRequest.parse(input);
    const files = await scriptPackFiles(readScript(node), request);
    await this.queue.run(() => writeWorkspacePack(request, this.deps.workspaceRoots(), files));
    await this.reload();
  }

  scriptExecutor(grants: ScriptGrants): NodeExecutor {
    return async (node, step, signal, options) => {
      const config = readScript(node);
      const manifest = scriptManifest(config, "inline-script", node.title || "Script");
      const check = () => {
        if (!grants.review(node).approved) throw new Error("脚本需要重新授权 / Review script permissions");
      };
      check();
      const sources = scriptSources(config, node.flowType!);
      const bridge = this.deps.capability(
        { manifest: { ...manifest, id: "@inline/" + node.id } },
        node.id,
        options?.runId,
        step.id,
        options,
      );
      try {
        const execute = createPackExecutor(async (request) => {
          check();
          return (await this.runner.run(
            {
              packId: manifest.id,
              packDir: ".",
              sources,
              entry: manifest.entry!,
              isolation: manifest.isolation,
              face: "run",
              flowType: node.flowType!,
              request: JSON.parse(JSON.stringify({ ...request, nodeId: node.id })) as JsonObject,
            },
            async (method, params, sig) => {
              check();
              if (method === "ctx.yield") {
                const part = await packNodeOutputs(node, params.result as unknown as NodeRunResult, this.deps.values, options?.listLimit);
                const taint = this.deps.isCallTainted?.(step.id) ? { taint: "untrusted" } : undefined;
                for (const [id, value] of Object.entries(part.portOutputs ?? {})) part.portOutputs![id] = inheritTaint(value, taint, step, step.sources);
                await options?.emit?.(part); return null;
              }
              return bridge(method, params, sig);
            },
            signal,
          )) as unknown as NodeRunResult;
        }, this.deps.values);
        const result = await execute(node, step, signal, options);
        if (
          !("awaiting" in result) &&
          (this.deps.tainted?.(step.id) || step.taint || step.sources.some((s) => s.taint))
        ) {
          result.source = inheritTaint(result.source, { taint: "untrusted" });
          for (const [id, value] of Object.entries(result.portOutputs ?? {}))
            result.portOutputs![id] = inheritTaint(value, { taint: "untrusted" });
        }
        return result;
      } finally {
        this.deps.tainted?.(step.id);
      }
    };
  }

  private updateRuntime(id: string, state: RuntimeState): void {
    if (this.disposed) return;
    const circuit = this.supervisor.isCircuitOpen(id);
    const next: RuntimeState = circuit ? { status: "error", detail: "连续三次异常退出，点击重试恢复" } : state;
    this.runtimeStates.set(id, next);
    this.deps.catalog.updatePackRuntime(id, next.status, next.detail, circuit);
  }

  private apply(result: PackScanResult): Promise<void> {
    return this.queue.run(async () => {
      if (this.disposed) return;
      this.readCache.clear();
      this.packs = new Map(result.packs.map((pack) => [pack.manifest.id, pack]));
      for (const [id, active] of this.active) if (!this.packs.has(id)) { await active.dispose(); this.active.delete(id); }
      const nextIds = new Set<string>();
      for (const pack of result.packs) {
        const id = pack.manifest.id;
        nextIds.add(id);
        const trustState = await this.deps.trust.acceptReload(pack);
        if (this.disposed) return;
        let active = this.active.get(id);
        if (active && (active.hash !== pack.codeSha256 || trustState !== "trusted")) {
          await active.dispose(); this.active.delete(id); active = undefined;
        }
        let error: string | undefined;
        if (trustState === "trusted" && !active && !this.supervisor.isCircuitOpen(id)) {
          try { this.activate(pack); }
          catch (failure) { error = failure instanceof Error ? failure.message : String(failure); }
        }
        const display = localizedManifest(pack.manifest);
        const widgets = trustState === "trusted" && !error ? pack.widgets : {};
        const runtime = this.runtimeStates.get(id);
        this.deps.catalog.updatePack({
          id, version: pack.manifest.version, title: display.title,
          ...(display.description ? { description: display.description } : {}), runtime: pack.manifest.runtime,
          location: pack.location, directory: pack.packDir, permissions: pack.manifest.permissions,
          ...(pack.warnings.length ? { warnings: pack.warnings } : {}),
          ...(trustState === "untrusted" && await isStockScaffold(pack) ? { suggestDevMode: true } : {}),
          ...(pack.manifest.connections ? { connections: pack.manifest.connections } : {}),
          trustState: this.supervisor.isCircuitOpen(id) ? "circuit_open" : error ? "error" : trustState,
          runtimeStatus: runtime?.status ?? "idle", runtimeDetail: runtime?.detail,
          trustedOutput: this.deps.trust.trustedOutput(pack), devMode: this.deps.trust.record(pack)?.devMode ?? false,
          ...(error ? { error } : {}),
        }, widgets);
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

  /** Registers every node executor of a trusted pack; any failure rolls the whole pack back. */
  private activate(pack: ScannedPack): void {
    const id = pack.manifest.id;
    const controller = new AbortController();
    const unregister = registerPackManifest(localizedManifest(pack.manifest), m => { m.contributes.templates = portablePackTemplates(m); });
    const executors: Array<() => void> = [];
    try {
      for (const node of pack.manifest.contributes.nodes ?? []) {
        executors.push(this.deps.register(node.flowType, async (flow, step, signal, options) => {
          const execute = () => this.executePack(pack, flow, step, signal, options);
          return step.deliveryFace ? this.deliveryQueue.run(flow.id, execute) : execute();
        }, pack.codeSha256));
      }
    } catch (failure) {
      executors.forEach((dispose) => dispose());
      unregister();
      throw failure;
    }
    let closing: Promise<void> | undefined;
    this.active.set(id, {
      hash: pack.codeSha256, controller,
      dispose: () => {
        if (closing) return closing;
        controller.abort(new Error("节点包已停用或需要重新确认"));
        executors.forEach((dispose) => dispose());
        unregister();
        return closing = this.supervisor.closePack(id).catch(this.deps.log);
      },
    });
  }

  async neededPorts(node: FlowNode, arrivals: Pick<RunStep, "sources" | "sourcePorts">, connectedPorts: string[]) {
    const inputs = await unpackNodeInputs(node, arrivals, this.deps.values);
    const requested = await this.invokeFace(node, "needs", { callId: crypto.randomUUID(), inputs, availablePorts: Object.keys(inputs), connectedPorts }, AbortSignal.timeout(2000));
    const ports = z.array(z.string()).parse(requested);
    const declared = portsOf(node).filter(p => p.direction === "in").map(p => p.id);
    if (ports.some(p => !declared.includes(p))) throw new Error("needs requested an undeclared input");
    return ports;
  }

  private async executePack(pack: ScannedPack, node: FlowNode, step: RunStep, signal: AbortSignal, options?: ExecutionOptions): Promise<ExecResult> {
    const descriptor = descriptorOf(node.flowType)!;
    const params = { callId: step.id, stepId: step.id, runId: options?.runId ?? "" };
    const invoke = (face: NodeFace, extra: object = {}) => this.invokeFace(node, face, jsonRequest({ ...params, ...extra }), signal, options);
    let tainted = isUntrusted([node, step, step.sources]) || this.processOutputUntrusted(node);
    const mark = (r: ExecResult) => {
      if ((this.deps.isCallTainted ?? this.deps.tainted)?.(step.id)) tainted = true;
      if (!tainted) return r;
      if (!("awaiting" in r)) {
        r.source = inheritTaint(r.source, { taint: "untrusted" });
        if (r.portOutputs) r.portOutputs = Object.fromEntries(Object.entries(r.portOutputs).map(([key, value]) => [key, inheritTaint(value, { taint: "untrusted" })]));
      }
      return r;
    };
    try {
      if (step.triggerValues !== undefined) {
        const event = await invoke("manual", { values: step.triggerValues });
        return mark(await packNodeOutputs(node, event === null ? { outputs: {}, routes: [] } : event as never, this.deps.values, options?.listLimit));
      }
      const inputs = await unpackNodeInputs(node, step, this.deps.values);
      if (step.deliveryFace) {
        const delivery = step.deliveryFace, source = step.sources[0];
        if (delivery.face === "write") {
          const result = z.strictObject({ version: z.union([z.string(), z.number()]).optional(), summary: z.string().optional(), data: z.json().optional() }).parse(await invoke("write", {
            operation: delivery.operation, source: source.sourceNodeId, content: source.content ?? { dataType: "text", value: source.text } }));
          return mark({ routes: [], source, writeResult: result, output: result.summary ?? JSON.stringify(result.data ?? result.version ?? "") });
        }
        const fragment = await invoke("stream", { chunk: inputs[step.sourcePorts?.[0] ?? "in"] ?? null, index: delivery.index, done: delivery.done });
        const result = fragment === null ? { outputs: {}, routes: [] } : typeof fragment === "object" && !Array.isArray(fragment) && !("outputs" in fragment)
          ? { ...z.strictObject({ summary: z.string() }).parse(fragment), outputs: {}, routes: [] } : fragment;
        return mark(await packNodeOutputs(node, result as unknown as NodeRunResult, this.deps.values, options?.listLimit));
      }
      let cacheKey: string | undefined;
      if (descriptor.faces?.includes("fingerprint")) {
        const fingerprint = z.string().nullable().parse(await invoke("fingerprint", { inputs }));
        if (fingerprint !== null) {
          cacheKey = createHash("sha256").update(canonicalJson({ instance: node.id, type: node.flowType, config: node.config, inputs, workspace: node.workspaceId, cwd: node.worktreePath ?? node.cwd,
            resolvedPorts: node.resolvedPorts, fingerprint, code: pack.codeSha256, permissions: pack.permissionsHash, limit: options?.listLimit,
            outputTrust: !this.processOutputUntrusted(node), generation: this.processGenerations.get(pack.manifest.id) })).digest("hex");
          const prior = this.deps.previousSuccess?.(node.id);
          if (!options?.forceRerun && prior?.cacheKey === cacheKey && prior.portOutputs && !Object.values(prior.portOutputs).some(s => s.content && customTypeOf(s.content.dataType)?.representation === "handle")) {
            const portOutputs = structuredClone(prior.portOutputs), routes = [...prior.routes ?? []];
            const source = portOutputs[routes[0]] ?? snapshotWithContent(node, { dataType: "text", value: prior.output ?? "" });
            return mark({ cacheKey, portOutputs, routes, source: inheritTaint(source, prior), output: prior.output ?? source.text });
          }
        }
      }
      const emit = async (raw: JsonValue) => {
        const result = await packNodeOutputs(node, raw as unknown as NodeRunResult, this.deps.values, options?.listLimit);
        mark(result);
        await options?.emit?.(result);
      };
      const raw = await this.invokeFace(node, "run", { ...params, inputs }, signal, { ...options, yieldResult: emit });
      const result = mark(await packRunResult(node, raw as never, this.deps.values, options?.listLimit));
      if (!("awaiting" in result) && cacheKey) result.cacheKey = cacheKey;
      return result;
    } finally { this.deps.tainted?.(step.id); }
  }

  validateHandle(value: JsonValue, node: FlowNode): void {
    const packId = packIdOf(node), processId = this.supervisor.processId(packId);
    if (!processId) throw new Error("句柄所属进程已结束");
    this.handles.validate(value, { packId, processId });
  }
  releaseRun(runId: string): Promise<void> { return this.handles.releaseRun(runId); }
  async setOutputTrust(id: string, trusted: boolean): Promise<void> {
    await this.deps.trust.setOutputTrust(this.requirePack(id), trusted);
    this.readCache.clear();
    await this.reload();
  }
  async reset(id: string): Promise<void> {
    await this.supervisor.closePack(id);
    this.supervisor.resetCircuit(id);
    await this.reload();
  }
  messageAvailability(node: FlowNode): Availability { return this.availability.get(node.id) ?? "ready"; }
  syncMessageSession(node: FlowNode, peers: MessagePeer[]): Promise<void> {
    return this.messageQueue.run(node.id, () => this.syncMessageSessionLocked(node, peers));
  }

  private async closeMessageSession(nodeId: string, session: MessageSession): Promise<void> {
    this.messageSessions.delete(nodeId);
    this.availability.delete(nodeId);
    session.controller.abort();
    await this.supervisor.closeSession(session.packId, session.token);
  }

  /** Keeps at most one resident message session per process node, reopened when config, peers or the process change. */
  private async syncMessageSessionLocked(node: FlowNode, peers: MessagePeer[]): Promise<void> {
    const id = packIdOf(node), pack = this.packs.get(id), existing = this.messageSessions.get(node.id);
    const trusted = () => !!pack && this.deps.trust.status(pack) === "trusted";
    const fingerprint = this.fingerprint(node) + JSON.stringify(peers);
    if (existing && (existing.fingerprint !== fingerprint || !this.supervisor.processId(existing.packId) || !peers.length || !trusted()))
      await this.closeMessageSession(node.id, existing);
    if (!pack || pack.manifest.runtime === "sandbox" || !peers.length || this.messageSessions.has(node.id) || !trusted()) return;
    const current = await scanPackDirectory(pack.packDir, pack.location, pack.workspaceRoot);
    if (current.codeSha256 !== pack.codeSha256) return;
    const active = this.active.get(id);
    if (!active) return;
    const controller = new AbortController(), token = crypto.randomUUID();
    const signal = AbortSignal.any([controller.signal, active.controller.signal]);
    const spec = pack.manifest.runtime === "node" ? await this.nodeRunner.prepare(current, signal) : await this.pythonRunner.prepare(current, signal);
    signal.throwIfAborted();
    if (this.active.get(id) !== active || !trusted()) throw new Error("节点包在准备期间已停用");
    this.messageSessions.set(node.id, { packId: id, token, fingerprint, controller });
    const bridge: ProcessCapabilityBridge = async (method, params, context) => {
      const session = this.messageSessions.get(node.id);
      if (!session || session.token !== token || controller.signal.aborted) throw new Error("消息会话令牌已失效");
      if (method === "ctx.messages.setAvailability") {
        if (!["ready", "busy", "offline"].includes(String(params.availability))) throw new Error("无效消息端点状态");
        this.availability.set(node.id, params.availability as Availability);
        this.deps.catalog.invalidate();
        return null;
      }
      if (!RESIDENT_MESSAGE_METHODS.has(method)) throw new Error("常驻消息会话不允许此能力");
      return this.deps.capability(pack, node.id, undefined, token)(method, params, context.signal);
    };
    try {
      await this.supervisor.openSession(spec, token, node.id, node.config ?? {}, peers, bridge, signal, node.flowType);
    } catch (error) {
      this.messageSessions.delete(node.id);
      controller.abort();
      throw error;
    }
  }

  async syncRemovedMessageSessions(liveIds: ReadonlySet<string>): Promise<void> {
    for (const [nodeId, session] of this.messageSessions) {
      if (liveIds.has(nodeId)) continue;
      await this.messageQueue.run(nodeId, async () => {
        if (this.messageSessions.get(nodeId) === session) await this.closeMessageSession(nodeId, session);
      });
    }
  }

  processOutputUntrusted(node: FlowNode): boolean {
    const pack = this.packs.get(packIdOf(node));
    return !!pack && pack.manifest.runtime !== "sandbox" && !this.deps.trust.trustedOutput(pack);
  }

  /** Upgrades stored configs (canvas, templates and snapshots) through each trusted pack's `migrate` face. */
  async migrateDocument(document: FlowspaceDocument): Promise<void> {
    const nodes = [
      ...document.nodes,
      ...(document.templates ?? []).flatMap((template) => template.nodes),
      ...(document.snapshots ?? []).flatMap((snapshot) => snapshot.nodes),
    ];
    for (const node of nodes) {
      const descriptor = descriptorOf(node.flowType), version = node.configVersion ?? 1;
      if (!descriptor?.manifest?.faces.includes("migrate") || version >= descriptor.version || !this.active.has(packIdOf(node))) continue;
      const callId = crypto.randomUUID();
      try {
        const result = await this.invokeFace(node, "migrate", { callId, oldConfig: node.config ?? {}, fromVersion: version }, AbortSignal.timeout(30_000));
        if (!result || typeof result !== "object" || Array.isArray(result) || !result.config) throw new Error("迁移面没有返回配置");
        node.config = descriptor.configSchema.parse(result.config);
        node.configVersion = descriptor.version;
      } catch (error) { this.deps.log(error); }
      finally { this.deps.tainted?.(callId); }
    }
  }

  /** Refresh code-defined sockets from newly admitted bytes, including after a cold load. */
  async refreshDefinitions(doc: FlowspaceDocument): Promise<void> {
    const hashes = new Map(doc.nodes.filter(n => descriptorOf(n.flowType)?.manifest?.faces.includes("define"))
      .map(n => [n.id, this.fingerprint(n)]));
    const changed = new Set([...hashes].filter(([id, hash]) => this.definitionHashes.get(id) !== hash).map(([id]) => id));
    if (changed.size) {
      const next = structuredClone(doc);
      await resolvePackEdit(this, doc, next, changed);
      for (const node of doc.nodes) if (changed.has(node.id)) {
        const resolved = next.nodes.find(n => n.id === node.id)!;
        node.resolvedPorts = resolved.resolvedPorts; node.resolvedUi = resolved.resolvedUi;
      }
    }
    this.definitionHashes = hashes;
  }

  fingerprint(node: FlowNode): string {
    const pack = this.packs.get(packIdOf(node));
    return createHash("sha256").update(canonicalJson({
      flowType: node.flowType, config: node.config ?? {}, hash: pack?.codeSha256 ?? "",
      generation: this.processGenerations.get(pack?.manifest.id ?? "") ?? 0,
    })).digest("hex");
  }

  /** Concurrent reads of one reference outlet share its five-second cache entry. */
  read(node: FlowNode, signal: AbortSignal, portId?: string): Promise<JsonValue> {
    const id = packIdOf(node), pack = this.requirePack(id);
    if (!this.active.has(id) || this.deps.trust.status(pack) !== "trusted") throw new Error("节点包未获授权");
    let outlets = this.readCache.get(node.id);
    if (!outlets) this.readCache.set(node.id, outlets = new Map());
    const key = this.fingerprint(node), current = outlets.get(portId);
    if (current && current.fingerprint === key && Date.now() - current.at < 5000) return current.result;
    const callId = crypto.randomUUID();
    const result = this.invokeFace(node, "read", { callId, ...(portId === undefined ? {} : { portId }) }, AbortSignal.any([signal, AbortSignal.timeout(2000)])).then((value) => {
      const untrusted = this.deps.tainted?.(callId) || this.processOutputUntrusted(node);
      return untrusted && value && typeof value === "object" && !Array.isArray(value) ? { ...value, taint: "untrusted" } : value;
    }).catch((error) => {
      if (outlets.get(portId)?.result === result) outlets.delete(portId);
      throw error;
    }).finally(() => { this.deps.tainted?.(callId); });
    outlets.set(portId, { fingerprint: key, at: Date.now(), result });
    return result;
  }

  async invokeFace(node: FlowNode, face: NodeFace, params: JsonObject, signal: AbortSignal, options?: ExecutionOptions): Promise<JsonValue> {
    try {
      const id = packIdOf(node);
      const pack = this.requirePack(id), active = this.active.get(id);
      const declaration = pack.manifest.contributes.nodes?.find((declaration) => declaration.flowType === node.flowType);
      if (!active || !declaration?.faces.includes(face) || this.deps.trust.status(pack) !== "trusted" || this.supervisor.isCircuitOpen(id)) throw new Error("节点包未启用或不提供此执行面");
      const current = await scanPackDirectory(pack.packDir, pack.location, pack.workspaceRoot);
      signal = AbortSignal.any([signal, active.controller.signal]); signal.throwIfAborted();
      if (current.codeSha256 !== pack.codeSha256 || this.active.get(id) !== active) throw new Error("节点包代码已变化，请等待重载并重新确认");
      const readOnly = readOnlyFaces.some(f => f === face);
      const config = face === "migrate" ? node.config ?? {} : descriptorOf(node.flowType)!.configSchema.parse(node.config ?? {});
      const request: JsonObject = { ...params, config, flowType: node.flowType!, nodeId: node.id };
      const runId = typeof request.runId === "string" ? request.runId : undefined;
      const capability = async (method: string, capabilityParams: JsonObject, capabilitySignal: AbortSignal) => {
        if (face === "run" && method === "ctx.yield" && options?.yieldResult) return options.yieldResult(capabilityParams.result).then(() => null);
        if (readOnly || face === "expand") throw new Error(face + " is read-only");
        if (face === "read" && READ_FORBIDDEN.has(method)) throw new Error("read 面不允许模型、网络或写入调用");
        const value = await this.deps.capability(pack, node.id, runId, String(request.callId), options)(method, capabilityParams, capabilitySignal);
        if (capabilityParams.scope === "node" && (method === "ctx.state.put" || method === "ctx.state.delete")) this.readCache.delete(node.id);
        return value;
      };
      if (readOnly || pack.manifest.runtime === "sandbox") {
        const isolation = readOnly ? { timeoutMs: 2000, cpuSliceMs: 100, memoryLimitMb: 16 } : pack.manifest.isolation;
        const entry = readOnly && pack.manifest.runtime !== "sandbox" ? pack.manifest.readOnlyEntry! : pack.manifest.entry!;
        return await this.runner.run({ packId: id, packDir: pack.packDir, entry, sources: current.sources,
          flowType: node.flowType!, face, request, isolation }, capability, signal);
      }

      this.updateRuntime(id, { status: "preparing" });
      try {
        const spec = pack.manifest.runtime === "node" ? await this.nodeRunner.prepare(current, signal) : await this.pythonRunner.prepare(current, signal);
        signal.throwIfAborted();
        if (this.active.get(id) !== active || this.deps.trust.status(pack) !== "trusted") throw new Error("节点包在准备期间已停用");
        this.updateRuntime(id, { status: "running" });
        const bridge: ProcessCapabilityBridge = async (method, bridgeParams, context) => {
          if (face === "expand" || face === "read" && READ_FORBIDDEN.has(method)) throw new Error(face + " forbids " + method);
          if (method === "ctx.handles.register") {
            const token = this.handles.register({ packId: id, processId: context.processId, runId: context.runId ?? "",
              customType: String(bridgeParams.customType) as CustomTypeId,
              ...(typeof bridgeParams.summary === "string" ? { summary: bridgeParams.summary } : {}) });
            return { handleId: token.handleId };
          }
          if (method === "ctx.files.openReadPath") {
            if (!["workspace-read", "workspace-write"].includes(pack.manifest.permissions.files ?? "")) throw new Error("节点包未获工作区读取权限");
            if (!this.deps.values.resolveFile) throw new Error("文件解析不可用");
            return this.deps.values.resolveFile(String(bridgeParams.locatorOrPath), node);
          }
          return capability(method, bridgeParams, context.signal);
        };
        const method = face === "actions" ? "node.action" : "node." + face;
        const timeoutMs = face === "read" ? 2000 : face === "message" ? 10_000 : pack.manifest.isolation?.timeoutMs;
        return await this.supervisor.request(spec, method, request, bridge, signal, timeoutMs);
      } catch (error) {
        this.updateRuntime(id, { status: "error", detail: error instanceof Error ? error.message : String(error) });
        throw error;
      }
    } catch (error) {
      // Successful callers still need to consume the taint when they handle the output.
      this.deps.tainted?.(String(params.callId));
      throw error;
    } finally {
      if (face === "write") this.readCache.delete(node.id);
    }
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
    const firstReview = !this.deps.trust.record(current);
    await this.deps.trust.trust(current, { devMode: devMode ?? (firstReview ? await isStockScaffold(current) : undefined) });
    await this.reload();
  }
  async setEnabled(id: string, enabled: boolean): Promise<void> { await this.deps.trust.setEnabled(this.requirePack(id), enabled); await this.reload(); }
  async setDevMode(id: string, devMode: boolean): Promise<void> { await this.deps.trust.setDevMode(this.requirePack(id), devMode); await this.reload(); }
  async dispose(): Promise<void> {
    this.disposed = true;
    this.scanner.dispose();
    await this.queue.run(async () => {});
    await Promise.all([...this.active.values()].map(active => active.dispose()));
    this.active.clear();
    for (const session of this.messageSessions.values()) session.controller.abort();
    this.messageSessions.clear();
    await this.handles.dispose().catch(this.deps.log);
    await this.supervisor.dispose();
    await this.runner.dispose();
  }
}
