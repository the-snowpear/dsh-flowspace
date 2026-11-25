import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { SubprocessRuntime, SubprocessHandle } from "@deepseek-ai/dsh-subprocess";
import type { JsonObject, JsonValue, MessagePeer } from "../../sdk/index.ts";

export type PackSubprocess = Pick<SubprocessRuntime, "spawn" | "resolveExecutable">;
export interface ProcessLaunchSpec {
  packId: string;
  codeSha256: string;
  argv: string[];
  cwd: string;
  init: JsonObject;
  timeoutMs?: number;
}
export interface ProcessCapabilityContext {
  packId: string;
  processId: string;
  callId?: string;
  runId?: string;
  nodeId?: string;
  sessionToken?: string;
  signal: AbortSignal;
}
export type ProcessCapabilityBridge = (method: string, params: JsonObject, context: ProcessCapabilityContext) => Promise<JsonValue | undefined>;
export interface ProcessSupervisorOptions {
  subprocess(): PackSubprocess | undefined;
  hasHandles?(processId: string): boolean;
  onExit?(packId: string, processId: string): void | Promise<void>;
  onCircuit?(packId: string, open: boolean): void;
  log?(packId: string, message: string): void;
  idleMs?: number;
  now?(): number;
}
interface PendingCall {
  resolve(value: JsonValue): void;
  reject(error: unknown): void;
  bridge?: ProcessCapabilityBridge;
  callId?: string;
  method: string;
  runId?: string;
  nodeId?: string;
  controller: AbortController;
  signal?: AbortSignal;
  abort?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  deadline?: number;
  remaining: number;
  llmWaits: number;
  settled?: boolean;
}
interface ProcessState {
  spec: ProcessLaunchSpec;
  id: string;
  handle: SubprocessHandle;
  controller: AbortController;
  ready: Promise<void>;
  pending: Map<string, PendingCall>;
  sessions: Map<string, { nodeId: string; bridge: ProcessCapabilityBridge }>;
  writeTail: Promise<void>;
  lastActiveAt: number;
  stopping: boolean;
  closed: boolean;
  successful: boolean;
}

/** Run setup commands through the same native subprocess provider, with no shell or control pipe. */
export async function runSetupCommand(subprocess: PackSubprocess, argv: readonly string[], cwd: string, signal: AbortSignal): Promise<{ stdout: string; stderr: string }> {
  signal.throwIfAborted();
  const process = subprocess.spawn({ argv, cwd, stdio: { stdin: "ignore", stdout: { maxBytes: 65536 }, stderr: { maxBytes: 65536 } }, graceMs: 1000, signal });
  const result = await process.done;
  const stdout = process.collected.stdout?.readFrom(0).text ?? "", stderr = process.collected.stderr?.readFrom(0).text ?? "";
  signal.throwIfAborted();
  if (result.exitCode !== 0) throw new Error("进程准备失败（" + result.exitCode + "）：" + (stderr || stdout).slice(-4000));
  return { stdout, stderr };
}

/** One managed process per admitted pack, shared by Node and Python launchers. */
export class ProcessSupervisor {
  private readonly processes = new Map<string, ProcessState>();
  private readonly starts = new Map<string, Promise<ProcessState>>();
  private readonly crashes = new Map<string, number>();
  private readonly circuits = new Set<string>();
  private readonly now: () => number;
  private readonly idleMs: number;
  private readonly timer: ReturnType<typeof setInterval>;
  private disposed = false;
  constructor(private readonly options: ProcessSupervisorOptions) {
    this.now = options.now ?? Date.now; this.idleMs = options.idleMs ?? 300_000;
    this.timer = setInterval(() => { void this.reapIdle(); }, Math.min(this.idleMs, 30_000)); this.timer.unref();
  }
  processId(packId: string): string | undefined { return this.processes.get(packId)?.id; }
  isCircuitOpen(packId: string): boolean { return this.circuits.has(packId); }
  resetCircuit(packId: string): void { this.crashes.delete(packId); this.circuits.delete(packId); this.options.onCircuit?.(packId, false); }

  private async ensure(spec: ProcessLaunchSpec): Promise<ProcessState> {
    if (this.disposed) throw new Error("进程监管器已关闭");
    if (this.circuits.has(spec.packId)) throw new Error("节点包连续崩溃，已熔断，请手动重载");
    const current = this.processes.get(spec.packId);
    if (current && !current.closed && current.spec.codeSha256 === spec.codeSha256) { await current.ready; return current; }
    const starting = this.starts.get(spec.packId); if (starting) { const state = await starting; if (state.spec.codeSha256 === spec.codeSha256) return state; return this.ensure(spec); }
    const work = (async () => {
      if (current) await this.closePack(spec.packId);
      const subprocess = this.options.subprocess(); if (!subprocess) throw new Error("此 DSH 配置没有子进程服务");
      const controller = new AbortController();
      let handle: SubprocessHandle;
      try { handle = subprocess.spawn({ argv: spec.argv, cwd: spec.cwd, stdio: { stdin: "pipe", stdout: "pipe", stderr: { maxBytes: 65536 } }, graceMs: 1000, signal: controller.signal }); }
      catch (error) { this.crashed(spec.packId); throw error; }
      const state: ProcessState = { spec, id: randomUUID(), handle, controller, ready: Promise.resolve(), pending: new Map(), sessions: new Map(),
        writeTail: Promise.resolve(), lastActiveAt: this.now(), stopping: false, closed: false, successful: false };
      this.processes.set(spec.packId, state);
      void handle.done.then(result => this.exited(state, result.exitCode, result.signal), error => this.exited(state, null, null, error));
      if (!handle.stdin || !handle.stdout) { handle.terminate(); await handle.done.catch(() => {}); throw new Error("原生子进程未提供 stdin/stdout 管道"); }
      this.read(state);
      state.ready = this.rpc(state, "pack.init", { ...spec.init, packId: spec.packId, processId: state.id }, undefined, undefined, 30_000).then(() => {});
      try { await state.ready; } catch (error) { if (!state.closed) { state.handle.terminate(); await state.handle.done.catch(() => {}); } throw error; }
      return state;
    })().finally(() => this.starts.delete(spec.packId));
    this.starts.set(spec.packId, work); return work;
  }

  private crashed(packId: string): void {
    const count = (this.crashes.get(packId) ?? 0) + 1; this.crashes.set(packId, count);
    if (count >= 3) { this.circuits.add(packId); this.options.onCircuit?.(packId, true); }
  }
  private async exited(state: ProcessState, exitCode: number | null, signal: string | null, error?: unknown): Promise<void> {
    if (state.closed) return; state.closed = true;
    if (this.processes.get(state.spec.packId) === state) this.processes.delete(state.spec.packId);
    const failure = error ?? new Error("节点包进程退出（" + exitCode + (signal ? ", " + signal : "") + "）");
    for (const [id, pending] of state.pending) { this.cleanup(pending); pending.reject(failure); state.pending.delete(id); }
    state.sessions.clear();
    if (!state.stopping) this.crashed(state.spec.packId);
    const stderr = state.handle.collected.stderr?.readFrom(0).text; if (stderr) this.options.log?.(state.spec.packId, stderr);
    await this.options.onExit?.(state.spec.packId, state.id);
  }

  private send(state: ProcessState, value: unknown): Promise<void> {
    const data = JSON.stringify(value) + "\n";
    const work = state.writeTail.then(() => new Promise<void>((resolve, reject) => {
      if (state.closed || !state.handle.stdin) { reject(new Error("节点包进程已关闭")); return; }
      state.handle.stdin.write(data, "utf8", error => error ? reject(error) : resolve());
    }));
    state.writeTail = work.catch(() => {}); return work;
  }
  private read(state: ProcessState): void {
    const decoder = new StringDecoder("utf8"); let buffered = "";
    state.handle.stdout!.on("data", (chunk: Buffer) => {
      buffered += decoder.write(chunk);
      if (Buffer.byteLength(buffered) > 16 * 1024 * 1024) { state.handle.terminate(); return; }
      for (;;) {
        const end = buffered.indexOf("\n"); if (end < 0) break;
        const line = buffered.slice(0, end); buffered = buffered.slice(end + 1); if (!line.trim()) continue;
        try { this.message(state, JSON.parse(line)); } catch (error) { this.options.log?.(state.spec.packId, String(error)); state.handle.terminate(); }
      }
    });
    state.handle.stdout!.on("error", () => state.handle.terminate());
  }
  private message(state: ProcessState, message: { jsonrpc?: string; id?: string | number; method?: string; params?: JsonObject; result?: JsonValue; error?: { message?: string } }): void {
    if (message.jsonrpc !== "2.0") throw new Error("节点包返回了无效 JSON-RPC 帧");
    if (message.method) {
      const params = message.params ?? {}, callId = typeof params.callId === "string" ? params.callId : undefined;
      const token = typeof params.sessionToken === "string" ? params.sessionToken : undefined;
      const pending = [...state.pending.values()].find(pending => pending.callId === callId && callId !== undefined);
      const session = token ? state.sessions.get(token) : undefined;
      const bridge = pending?.bridge ?? session?.bridge;
      const context: ProcessCapabilityContext = { packId: state.spec.packId, processId: state.id, callId: pending?.callId,
        ...(pending?.runId ? { runId: pending.runId } : {}), nodeId: pending?.nodeId ?? session?.nodeId,
        ...(session ? { sessionToken: token } : {}), signal: pending?.controller.signal ?? state.controller.signal };
      if (!bridge) { void this.send(state, { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "调用或常驻消息会话已失效" } }).catch(() => {}); return; }
      if (message.method === "ctx.llm.complete" && pending) { pending.llmWaits++; this.pauseTimer(pending); }
      const admitted = { ...params, ...(pending ? { callId: pending.callId, runId: pending.runId, nodeId: pending.nodeId } : {}),
        ...(session ? { sessionToken: token, nodeId: session.nodeId } : {}) } as JsonObject;
      void Promise.resolve().then(() => bridge(message.method!, admitted, context)).then(result => this.send(state, { jsonrpc: "2.0", id: message.id, result: result ?? null }),
        error => this.send(state, { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } }))
        .catch(() => {}).finally(() => { if (message.method === "ctx.llm.complete" && pending && --pending.llmWaits === 0) this.armTimer(state, pending); });
      return;
    }
    const id = String(message.id), pending = state.pending.get(id); if (!pending) return;
    state.pending.delete(id); this.cleanup(pending); state.lastActiveAt = this.now();
    if (pending.signal?.aborted) pending.reject(pending.signal.reason);
    else if (message.error) pending.reject(new Error(message.error.message ?? "节点包执行失败"));
    else { state.successful = true; if (pending.method !== "pack.init") this.crashes.set(state.spec.packId, 0); pending.resolve(message.result ?? null); }
  }
  private cleanup(pending: PendingCall): void {
    pending.settled = true;
    clearTimeout(pending.timer); if (pending.abort) pending.signal?.removeEventListener("abort", pending.abort);
    pending.controller.abort(new Error("进程调用已结束"));
  }
  private pauseTimer(pending: PendingCall): void {
    if (pending.deadline !== undefined) pending.remaining = Math.max(1, pending.deadline - this.now());
    clearTimeout(pending.timer); delete pending.timer; delete pending.deadline;
  }
  private armTimer(state: ProcessState, pending: PendingCall): void {
    if (pending.settled || pending.controller.signal.aborted || pending.llmWaits > 0) return;
    pending.deadline = this.now() + pending.remaining;
    pending.timer = setTimeout(() => { state.handle.terminate(); }, pending.remaining); pending.timer.unref();
  }
  private rpc(state: ProcessState, method: string, params: JsonObject, bridge?: ProcessCapabilityBridge, signal?: AbortSignal, timeoutMs = 30_000): Promise<JsonValue> {
    signal?.throwIfAborted();
    const id = "host-" + randomUUID();
    return new Promise((resolve, reject) => {
      const pending: PendingCall = { resolve, reject, bridge, method, callId: typeof params.callId === "string" ? params.callId : undefined,
        runId: typeof params.runId === "string" ? params.runId : undefined, nodeId: typeof params.nodeId === "string" ? params.nodeId : undefined,
        controller: new AbortController(), signal, remaining: timeoutMs, llmWaits: 0 };
      pending.abort = () => {
        clearTimeout(pending.timer);
        pending.controller.abort(signal?.reason);
        void this.send(state, { jsonrpc: "2.0", method: "call.cancel", params: { callId: pending.callId } }).catch(() => {});
        // A process may ignore cooperative cancellation; terminate its managed range after the grace period.
        pending.timer = setTimeout(() => { state.stopping = true; state.handle.terminate(); }, 500); pending.timer.unref();
      };
      state.pending.set(id, pending); signal?.addEventListener("abort", pending.abort, { once: true });
      this.armTimer(state, pending);
      void this.send(state, { jsonrpc: "2.0", id, method, params }).catch(error => {
        if (state.pending.delete(id)) { this.cleanup(pending); reject(error); }
      });
    });
  }

  async request(spec: ProcessLaunchSpec, method: string, params: JsonObject, bridge: ProcessCapabilityBridge, signal: AbortSignal, timeoutMs?: number): Promise<JsonValue> {
    signal.throwIfAborted(); const state = await this.ensure(spec); signal.throwIfAborted();
    return this.rpc(state, method, params, bridge, signal, timeoutMs ?? spec.timeoutMs ?? 30_000);
  }
  async requestForProcess(processId: string, method: string, params: JsonObject): Promise<JsonValue> {
    const state = [...this.processes.values()].find(state => state.id === processId); if (!state) throw new Error("句柄所属进程已退出");
    await state.ready; return this.rpc(state, method, params, undefined, undefined, 5000);
  }
  async openSession(spec: ProcessLaunchSpec, token: string, nodeId: string, config: JsonObject, peers: MessagePeer[], bridge: ProcessCapabilityBridge, signal: AbortSignal, flowType?: string): Promise<JsonValue> {
    const state = await this.ensure(spec); state.sessions.set(token, { nodeId, bridge });
    try { return await this.rpc(state, "message.open", { sessionToken: token, nodeId, config, peers: JSON.parse(JSON.stringify(peers)), ...(flowType ? { flowType } : {}) }, bridge, signal); }
    catch (error) { state.sessions.delete(token); throw error; }
  }
  async closeSession(packId: string, token: string): Promise<void> {
    const state = this.processes.get(packId); if (!state) return;
    const session = state.sessions.get(token); state.sessions.delete(token);
    if (session) await this.rpc(state, "message.close", { sessionToken: token, nodeId: session.nodeId }, undefined, undefined, 5000);
    state.lastActiveAt = this.now();
  }
  async reapIdle(): Promise<void> {
    for (const [packId, state] of this.processes) if (!state.pending.size && !state.sessions.size && !this.options.hasHandles?.(state.id) &&
      this.now() - state.lastActiveAt >= this.idleMs) await this.closePack(packId);
  }
  async closePack(packId: string): Promise<void> {
    const state = this.processes.get(packId); if (!state || state.closed) return;
    state.stopping = true; state.sessions.clear();
    try { await this.rpc(state, "pack.shutdown", {}, undefined, undefined, 1000); } catch {}
    state.controller.abort(new Error("节点包进程关闭")); state.handle.terminate();
    await state.handle.done.catch(() => {}); await this.exited(state, 0, null);
  }
  stop(packId: string): Promise<void> { return this.closePack(packId); }
  async dispose(): Promise<void> {
    this.disposed = true; clearInterval(this.timer);
    await Promise.allSettled([...this.starts.values()]);
    await Promise.all([...this.processes.keys()].map(id => this.closePack(id)));
  }
}
