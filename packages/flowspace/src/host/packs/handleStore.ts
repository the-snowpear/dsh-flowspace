import { randomUUID } from "node:crypto";
import type { CustomTypeId, HandleToken } from "../../sdk/index.ts";

export interface HandleOwner { packId: string; processId: string; runId: string; customType: CustomTypeId; summary?: string; }
interface RegisteredHandle extends HandleOwner { token: HandleToken; }
export interface HandleStoreDependencies { dispose(processId: string, handleId: string): Promise<void>; }

/** Values stay in one managed process. Only its Host-issued capability token crosses graph edges. */
export class HostHandleStore {
  private readonly handles = new Map<string, RegisteredHandle>();
  constructor(private readonly deps: HandleStoreDependencies) {}

  register(owner: HandleOwner): HandleToken {
    if (!owner.runId || !owner.processId || !owner.packId) throw new Error("句柄必须属于一个正在执行的运行与受管进程");
    if (!owner.customType.startsWith(owner.packId + "/")) throw new Error("句柄类型必须属于当前节点包");
    const token: HandleToken = { kind: "handle", handleId: randomUUID(), customType: owner.customType,
      ...(owner.summary ? { summary: owner.summary } : {}) };
    this.handles.set(token.handleId, { ...owner, token });
    return { ...token };
  }

  validate(value: unknown, owner: { packId: string; processId: string; runId?: string }): void {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("无效的句柄令牌");
    const token = value as Partial<HandleToken>;
    const registered = typeof token.handleId === "string" ? this.handles.get(token.handleId) : undefined;
    if (token.kind !== "handle" || !registered || token.customType !== registered.customType) throw new Error("句柄不存在、已释放或类型不匹配");
    if (registered.packId !== owner.packId || registered.processId !== owner.processId) throw new Error("句柄只能在同一节点包的同一受管进程内使用");
    if (owner.runId !== undefined && registered.runId !== owner.runId) throw new Error("句柄不能跨运行传递");
  }

  hasProcess(processId: string): boolean { return [...this.handles.values()].some(handle => handle.processId === processId); }
  get size(): number { return this.handles.size; }

  async releaseRun(runId: string): Promise<void> {
    const selected = [...this.handles.entries()].filter(([, handle]) => handle.runId === runId);
    for (const [id] of selected) this.handles.delete(id);
    const results = await Promise.allSettled(selected.map(([id, handle]) => this.deps.dispose(handle.processId, id)));
    const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failed) throw failed.reason;
  }
  async releaseProcess(processId: string): Promise<void> {
    for (const [id, handle] of this.handles) if (handle.processId === processId) this.handles.delete(id);
  }
  async dispose(): Promise<void> {
    for (const runId of new Set([...this.handles.values()].map(handle => handle.runId))) await this.releaseRun(runId);
  }
}
