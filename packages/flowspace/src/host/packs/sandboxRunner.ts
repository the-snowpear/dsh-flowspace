import { readOnlyFaces } from "../../sdk/index.ts";
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import type { JsonObject, JsonValue, NodeFace, PackManifest } from "../../sdk/index.ts";

export interface SandboxCall {
  packId: string;
  packDir: string;
  entry: string;
  /** UTF-8 modules read from the same bytes used to authorize the pack hash. */
  sources: Record<string, string>;
  flowType: string;
  face: NodeFace;
  request: JsonObject;
  isolation?: PackManifest["isolation"];
}
export type SandboxCapabilityBridge = (method: string, params: JsonObject, signal: AbortSignal) => Promise<JsonValue | undefined>;
export type WorkerInput =
  | { type: "call"; id: string; call: SandboxCall }
  | { type: "capability.result"; id: string; rpcId: number; result?: JsonValue; error?: string };
export type WorkerOutput =
  | { type: "ready" }
  | { type: "started"; id: string }
  | { type: "llm.wait"; id: string; waiting: boolean }
  | { type: "capability"; id: string; rpcId: number; method: string; params: JsonObject }
  | { type: "result"; id: string; result: JsonValue }
  | { type: "error"; id: string; message: string };

interface Job {
  id: string;
  call: SandboxCall;
  bridge: SandboxCapabilityBridge;
  signal: AbortSignal;
  controller: AbortController;
  resolve(value: JsonValue): void;
  reject(error: unknown): void;
  abort(): void;
  normal: boolean;
}
interface Slot {
  worker: Worker;
  ready: boolean;
  job?: Job;
  timer?: ReturnType<typeof setTimeout>;
  remaining: number;
  clockStarted?: number;
  startupTimer?: ReturnType<typeof setTimeout>;
  removed?: boolean;
}
const FAST_FACES = new Set<NodeFace>([...readOnlyFaces, "options", "sample", "poll", "webhook", "actions"]);
const packageRoot = import.meta.resolve("dsh-flowspace/package.json");
const defaultWorkerUrl = new URL("./lib/sandbox-worker.js", packageRoot);

/** Six worker slots; ordinary code never occupies the two reserved short-call slots. */
export class SandboxRunner {
  private readonly slots = new Set<Slot>();
  private readonly queue: Job[] = [];
  private disposed = false;
  private readonly maxConcurrent: number;
  private readonly maxNormal: number;
  private readonly workerUrl: URL;

  constructor(options: { maxConcurrent?: number; maxNormal?: number; workerUrl?: URL } = {}) {
    this.maxConcurrent = options.maxConcurrent ?? 6;
    this.maxNormal = options.maxNormal ?? 4;
    this.workerUrl = options.workerUrl ?? defaultWorkerUrl;
  }

  run(call: SandboxCall, bridge: SandboxCapabilityBridge, signal: AbortSignal): Promise<JsonValue> {
    signal.throwIfAborted();
    if (this.disposed) return Promise.reject(new Error("Sandbox runner has been disposed"));
    // Omit optional undefined fields at the one Host-to-guest JSON boundary.
    const frozen = JSON.parse(JSON.stringify(call)) as SandboxCall;
    return new Promise((resolve, reject) => {
      const job: Job = { id: randomUUID(), call: frozen, bridge, signal, controller: new AbortController(), resolve, reject,
        normal: !FAST_FACES.has(call.face), abort: () => {
          const queued = this.queue.indexOf(job);
          if (queued >= 0) { this.queue.splice(queued, 1); this.finishQueued(job, signal.reason); return; }
          const slot = [...this.slots].find((candidate) => candidate.job === job);
          if (slot) this.fail(slot, signal.reason);
        } };
      signal.addEventListener("abort", job.abort, { once: true });
      this.queue.push(job);
      this.pump();
    });
  }

  private finishQueued(job: Job, error: unknown): void {
    job.signal.removeEventListener("abort", job.abort);
    job.controller.abort(error);
    job.reject(error);
  }

  private spawn(): Slot {
    const worker = new Worker(this.workerUrl, { execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 } });
    const slot: Slot = { worker, ready: false, remaining: 0 };
    this.slots.add(slot);
    worker.unref();
    slot.startupTimer = setTimeout(() => this.fail(slot, new Error("Sandbox worker initialization timed out")), 15000);
    worker.on("message", (message: WorkerOutput) => this.message(slot, message));
    worker.on("error", (error) => this.fail(slot, error));
    worker.on("exit", (code) => { if (!slot.removed) this.fail(slot, new Error("Sandbox worker exited before completion (" + code + ")")); });
    return slot;
  }

  private pump(): void {
    if (this.disposed) return;
    for (;;) {
      const ordinary = [...this.slots].filter((slot) => slot.job?.normal).length;
      const index = this.queue.findIndex((job) => !job.normal || ordinary < this.maxNormal);
      if (index < 0) return;
      let slot = [...this.slots].find((candidate) => !candidate.job);
      if (!slot) {
        if (this.slots.size >= this.maxConcurrent) return;
        slot = this.spawn();
      }
      const job = this.queue.splice(index, 1)[0];
      slot.job = job;
      slot.remaining = job.call.isolation?.timeoutMs ?? (job.call.face === "read" ? 2000 : 30000);
      slot.worker.ref();
      if (slot.ready) slot.worker.postMessage({ type: "call", id: job.id, call: job.call } satisfies WorkerInput);
    }
  }

  private armClock(slot: Slot): void {
    if (slot.clockStarted !== undefined) return;
    slot.clockStarted = performance.now();
    slot.timer = setTimeout(() => this.fail(slot, new Error("Sandbox execution timed out")), Math.max(1, slot.remaining));
  }
  private pauseClock(slot: Slot): void {
    if (slot.clockStarted === undefined) return;
    slot.remaining -= performance.now() - slot.clockStarted;
    delete slot.clockStarted;
    clearTimeout(slot.timer);
    delete slot.timer;
  }

  private message(slot: Slot, message: WorkerOutput): void {
    if (slot.removed) return;
    if (message.type === "ready") {
      clearTimeout(slot.startupTimer);
      delete slot.startupTimer;
      slot.ready = true;
      if (slot.job) slot.worker.postMessage({ type: "call", id: slot.job.id, call: slot.job.call } satisfies WorkerInput);
      return;
    }
    const job = slot.job;
    if (!job || message.id !== job.id) return;
    if (message.type === "started") { this.armClock(slot); return; }
    if (message.type === "llm.wait") {
      if (message.waiting) this.pauseClock(slot); else this.armClock(slot);
      return;
    }
    if (message.type === "capability") {
      // callId is Host-owned even if pack code mutates its request object.
      const params = { ...message.params, callId: typeof job.call.request.callId === "string" ? job.call.request.callId : job.id };
      void Promise.resolve().then(() => job.bridge(message.method, params, job.controller.signal)).then((result) => {
        if (slot.job !== job || slot.removed) return;
        slot.worker.postMessage({ type: "capability.result", id: job.id, rpcId: message.rpcId,
          ...(result === undefined ? {} : { result: JSON.parse(JSON.stringify(result)) as JsonValue }) } satisfies WorkerInput);
      }).catch((error) => {
        if (slot.job !== job || slot.removed) return;
        slot.worker.postMessage({ type: "capability.result", id: job.id, rpcId: message.rpcId,
          error: error instanceof Error ? error.message : String(error) } satisfies WorkerInput);
      });
      return;
    }
    if (message.type === "error") { this.fail(slot, new Error(message.message)); return; }
    this.pauseClock(slot);
    delete slot.job;
    job.signal.removeEventListener("abort", job.abort);
    job.controller.abort(new Error("Sandbox call completed"));
    slot.worker.unref();
    job.resolve(message.result);
    this.pump();
  }

  private fail(slot: Slot, error: unknown): void {
    if (slot.removed) return;
    slot.removed = true;
    this.pauseClock(slot);
    clearTimeout(slot.startupTimer);
    this.slots.delete(slot);
    const job = slot.job;
    delete slot.job;
    if (job) this.finishQueued(job, error);
    void slot.worker.terminate();
    this.pump();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const error = new Error("Sandbox runner disposed");
    for (const job of this.queue.splice(0)) this.finishQueued(job, error);
    const workers = [...this.slots].map((slot) => { this.fail(slot, error); return slot.worker.terminate(); });
    await Promise.all(workers);
  }
}
