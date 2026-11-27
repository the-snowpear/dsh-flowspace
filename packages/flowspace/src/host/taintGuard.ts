import { createHash } from "node:crypto";
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { appendPluginRecord, pluginRecordOf, type Session, type SessionEvent, type SessionId } from "@deepseek-ai/dsh-session";
import type { KvTable } from "@deepseek-ai/dsh-storage-domain";
import type { PreToolDecision, ToolExecution, ToolExecutionResult } from "@deepseek-ai/dsh-tools";
import type {} from "@deepseek-ai/dsh-subagent";
import { z } from "zod";
import { canonicalJson } from "../core/utils.ts";
import { isUntrusted } from "../core/untrusted.ts";
import type { ContextSnapshot } from "../types.ts";
import { SerialQueue } from "./serialQueue.ts";

export interface SessionFamilyRecord {
  sessionId: string;
  rootSessionId: string;
  parentSessionId?: string;
  firstBoundAt: number;
  createdAt: number;
  webFetched?: boolean;
}
export interface TaintedSessionRecord {
  sessionId: string;
  rootSessionId: string;
  reason: string;
  sourceSessionId?: string;
  markedAt: number;
}
export interface FamilyMessageOwners { id: string; sessionIds: string[]; }
export const sessionFamilySchema: z.ZodType<SessionFamilyRecord> = z.object({
  sessionId: z.string(), rootSessionId: z.string(), parentSessionId: z.string().optional(),
  firstBoundAt: z.number(), createdAt: z.number(), webFetched: z.boolean().optional(),
});
export const taintedSessionSchema: z.ZodType<TaintedSessionRecord> = z.object({
  sessionId: z.string(), rootSessionId: z.string(), reason: z.string(), sourceSessionId: z.string().optional(), markedAt: z.number(),
});
export const familyMessageOwnersSchema: z.ZodType<FamilyMessageOwners> = z.object({ id: z.string(), sessionIds: z.array(z.string()) });

declare module "@deepseek-ai/dsh-session" {
  interface PluginRecordMap {
    "plugin:dsh-flowspace/family": { sessionId: string; rootSessionId: string };
    "plugin:dsh-flowspace/taint": { sessionId: string; rootSessionId: string; reason: string; sourceSessionId?: string };
  }
}

type Table<T> = Pick<KvTable<string, T>, "get" | "put" | "entries">;
export interface TaintGuardDependencies {
  families: Table<SessionFamilyRecord>;
  tainted: Table<TaintedSessionRecord>;
  messageOwners: Table<FamilyMessageOwners>;
  boundSessionIds(): readonly string[];
  strictWebToolTaint(): boolean;
  isSideEffectTool?(name: string, args: unknown): boolean;
  handlesToolApproval?(exec: ToolExecution): boolean;
  onWebFetched?(sessionId: string): void;
  onChanged?(): void;
  log?(error: unknown): void;
}

const WEB_TOOLS = new Set(["web_fetch", "web_search"]);
const FLOWSPACE_WRITE_TOOLS = new Set([
  "file_write", "note_write", "board_write", "var_set",
  "canvas_apply_changes", "canvas_trigger_skip", "canvas_start", "canvas_control", "canvas_answer", "canvas_release",
]);
export function isFlowspaceSideEffectTool(name: string, args: unknown): boolean {
  return FLOWSPACE_WRITE_TOOLS.has(name) ||
    name === "canvas_board_action" && (args as { action?: unknown } | undefined)?.action !== "read";
}

export function isHighRiskNativeTool(name: string, args: unknown): boolean {
  if (name === "str_replace_editor") return !args || typeof args !== "object" || (args as { command?: unknown }).command !== "view";
  return name === "bash" || name === "pwsh" || name.startsWith("terminal_") ||
    ["write", "edit", "apply_patch", "write_file", "edit_file", "delete_file", "move_file"].includes(name);
}

/** Match inherited history by immutable message identity plus payload, never by coincidentally equal text. */
export function familyMessageKey(event: SessionEvent): string | undefined {
  const message = event.type === "user/message" ? event.data : event.type === "assistant/message" ? event.data.message : undefined;
  if (!message || typeof message.id !== "string") return undefined;
  return createHash("sha256").update(canonicalJson({ type: event.type, id: message.id, message })).digest("hex");
}

function markerSession(event: SessionEvent, type: "plugin:dsh-flowspace/family" | "plugin:dsh-flowspace/taint"): string | undefined {
  const record = pluginRecordOf(event);
  if (record?.type !== type || !record.data || typeof record.data !== "object" || Array.isArray(record.data)) return undefined;
  const data = record.data as { sessionId?: unknown };
  return typeof data.sessionId === "string" ? data.sessionId : undefined;
}

/** Session taint is monotonic. Unbinding a card or disposing an Agent never removes its record. */
export class TaintGuard {
  private readonly families = new Map<string, SessionFamilyRecord>();
  private readonly tainted = new Map<string, TaintedSessionRecord>();
  private readonly owners = new Map<string, Set<string>>();
  private readonly parents = new Map<string, string>();
  private readonly queue = new SerialQueue();
  private readonly disposers: Array<() => unknown> = [];
  private readonly markerQueued = new Set<string>();
  private readonly indexedSessions = new Set<string>();
  private persistenceError?: unknown;
  private disposed = false;

  constructor(private readonly ctx: Context, private readonly deps: TaintGuardDependencies) {
    for (const [, record] of deps.families.entries()) {
      this.families.set(record.sessionId, record);
      if (record.parentSessionId) this.parents.set(record.sessionId, record.parentSessionId);
    }
    for (const [, record] of deps.tainted.entries()) this.tainted.set(record.sessionId, record);
    for (const [, record] of deps.messageOwners.entries()) this.owners.set(record.id, new Set(record.sessionIds));
  }

  isTainted(sessionId: string): boolean { return this.tainted.has(sessionId); }
  hasFamily(sessionId: string): boolean { return this.families.has(sessionId); }
  listTainted(): string[] { return [...this.tainted.keys()]; }
  listWebFetched(): string[] { return [...this.families.values()].filter(record => record.webFetched).map(record => record.sessionId); }
  assertCanFork(sessionId: string): void {
    if (this.isTainted(sessionId)) throw new Error("此会话已接收不可信内容，不能通过分叉或分享移除保护；请新建干净会话");
  }

  private write(action: () => Promise<unknown>): Promise<void> {
    return this.queue.run(async () => {
      try { await action(); }
      catch (error) { this.persistenceError = error; throw error; }
    });
  }
  async flush(): Promise<void> {
    await this.queue.run(async () => {});
    if (this.persistenceError) throw this.persistenceError;
  }
  private report(work: Promise<unknown>): void { void work.catch(error => this.deps.log?.(error)); }

  private async readSession(sessionId: string): Promise<{ events: readonly SessionEvent[]; header: { createdAt?: number; parentSession?: string; isSeeded?: boolean } } | undefined> {
    const live = this.ctx.sessions?.get(sessionId as SessionId);
    if (live) return { events: live.snapshotEvents(), header: live.header };
    const query = this.ctx.get?.("sessionQuery");
    if (!query) return undefined;
    try {
      const saved = await query.readSession(sessionId as SessionId);
      return { events: saved.events, header: saved.session };
    } catch (error) {
      if ((error as { code?: string }).code === "SESSION_QUERY_SESSION_NOT_FOUND") return undefined;
      throw error;
    }
  }

  async bindRoot(sessionId: string): Promise<void> {
    if (this.families.has(sessionId) && this.indexedSessions.has(sessionId)) return;
    if (!this.families.has(sessionId)) {
      const now = Date.now();
      const record: SessionFamilyRecord = { sessionId, rootSessionId: sessionId, firstBoundAt: now, createdAt: now };
      this.families.set(sessionId, record);
      await this.write(() => this.deps.families.put(sessionId, record));
    }
    const session = await this.readSession(sessionId);
    if (session) await this.indexMessages(sessionId, session.events);
    this.indexedSessions.add(sessionId);
    await this.adoptKnownChildren(sessionId);
    this.queueMarker(sessionId);
  }

  async recordChild(childSessionId: string, parentSessionId: string): Promise<void> {
    if (childSessionId === parentSessionId) return;
    this.parents.set(childSessionId, parentSessionId);
    const parent = this.families.get(parentSessionId);
    if (!parent) return;
    if (!this.families.has(childSessionId)) {
      const record: SessionFamilyRecord = { sessionId: childSessionId, rootSessionId: parent.rootSessionId,
        parentSessionId, firstBoundAt: parent.firstBoundAt, createdAt: Date.now() };
      this.families.set(childSessionId, record);
      await this.write(() => this.deps.families.put(childSessionId, record));
    }
    if (this.isTainted(parentSessionId)) await this.mark(childSessionId, "inherited-session", parentSessionId);
    this.queueMarker(childSessionId);
    await this.adoptKnownChildren(childSessionId);
  }

  private async adoptKnownChildren(parentSessionId: string): Promise<void> {
    for (const [child, parent] of this.parents) if (parent === parentSessionId && !this.families.has(child))
      await this.recordChild(child, parent);
  }

  async mark(sessionId: string, reason: string, sourceSessionId?: string): Promise<void> {
    if (!this.families.has(sessionId)) await this.bindRoot(sessionId);
    if (!this.tainted.has(sessionId)) {
      const record: TaintedSessionRecord = { sessionId, rootSessionId: this.families.get(sessionId)!.rootSessionId,
        reason, ...(sourceSessionId ? { sourceSessionId } : {}), markedAt: Date.now() };
      this.tainted.set(sessionId, record);
      await this.write(() => this.deps.tainted.put(sessionId, record));
      this.deps.onChanged?.();
    }
    this.queueMarker(sessionId);
  }

  async beforeInput(sessionId: string, sources: readonly ContextSnapshot[]): Promise<void> {
    await this.bindRoot(sessionId);
    const untrusted = sources.find(source => isUntrusted(source) || !!source.sourceSessionId && this.isTainted(source.sourceSessionId));
    if (untrusted) await this.mark(sessionId, "external-input", untrusted.sourceSessionId);
    await this.flush();
  }

  private async indexMessages(sessionId: string, events: readonly SessionEvent[]): Promise<void> {
    if (!this.families.has(sessionId)) return;
    for (const event of events) {
      const id = familyMessageKey(event);
      if (!id) continue;
      const owners = this.owners.get(id) ?? new Set<string>();
      if (owners.has(sessionId)) continue;
      owners.add(sessionId); this.owners.set(id, owners);
      const record = { id, sessionIds: [...owners] };
      await this.write(() => this.deps.messageOwners.put(id, record));
    }
  }

  /** Native ordinary forks omit parent IDs; inherited message identities prove lineage without touching unrelated chats. */
  async observeAgent(agent: Pick<Agent, "id" | "session">): Promise<void> {
    const id = agent.id, session = agent.session, events = session.snapshotEvents();
    if (this.deps.boundSessionIds().includes(id)) await this.bindRoot(id);
    const parent = session.header.parentSession;
    if (parent) await this.recordChild(id, parent);
    if (session.header.isSeeded) {
      const inherited = events.slice(0, session.inheritedEventCount);
      const ancestors = new Set<string>();
      for (const event of inherited) {
        const family = markerSession(event, "plugin:dsh-flowspace/family");
        const taint = markerSession(event, "plugin:dsh-flowspace/taint");
        if (family && this.families.has(family)) ancestors.add(family);
        if (taint && this.families.has(taint)) ancestors.add(taint);
        const key = familyMessageKey(event);
        if (key) for (const owner of this.owners.get(key) ?? []) ancestors.add(owner);
      }
      const ancestor = [...ancestors].find(owner => owner !== id && this.families.has(owner));
      if (ancestor) await this.recordChild(id, ancestor);
      const taintedAncestor = [...ancestors].find(owner => this.isTainted(owner));
      if (taintedAncestor) await this.mark(id, "inherited-history", taintedAncestor);
    }
    if (this.hasFamily(id)) {
      await this.indexMessages(id, events);
      this.indexedSessions.add(id);
      for (const event of events) if (event.type === "user/message") await this.messageReceived(id, event.data.source);
      this.queueMarker(id);
    }
    await this.flush();
  }

  async messageReceived(recipientId: string, source: unknown): Promise<void> {
    if (!source || typeof source !== "object") return;
    const value = source as { kind?: unknown; senderSessionId?: unknown; senderId?: unknown };
    const sender = value.senderSessionId ?? value.senderId;
    if (!["agent-message", "subagent-settled", "team-message"].includes(String(value.kind)) || typeof sender !== "string" || !this.isTainted(sender)) return;
    if (!this.hasFamily(recipientId)) await this.recordChild(recipientId, sender);
    await this.mark(recipientId, "agent-message", sender);
  }

  private queueMarker(sessionId: string): void {
    if (this.disposed || this.markerQueued.has(sessionId)) return;
    this.markerQueued.add(sessionId);
    queueMicrotask(() => {
      this.markerQueued.delete(sessionId);
      if (this.disposed) return;
      const session = this.ctx.sessions?.get(sessionId as SessionId), family = this.families.get(sessionId);
      if (!session || !family) return;
      try {
        const events = session.snapshotEvents();
        if (!events.some(event => markerSession(event, "plugin:dsh-flowspace/family") === sessionId))
          appendPluginRecord(session, "plugin:dsh-flowspace/family", { sessionId, rootSessionId: family.rootSessionId });
        const taint = this.tainted.get(sessionId);
        if (taint && !events.some(event => markerSession(event, "plugin:dsh-flowspace/taint") === sessionId))
          appendPluginRecord(session, "plugin:dsh-flowspace/taint", { sessionId, rootSessionId: family.rootSessionId,
            reason: taint.reason, ...(taint.sourceSessionId ? { sourceSessionId: taint.sourceSessionId } : {}) });
      } catch (error) { this.deps.log?.(error); }
    });
  }

  async preExecute(exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision> {
    await this.flush();
    const decision = await next();
    await this.flush();
    if (decision.kind === "deny" || decision.kind === "cancel" || !exec.agent || !this.isTainted(exec.agent.id)) return decision;
    if (!isHighRiskNativeTool(exec.name, exec.arguments) && !this.deps.isSideEffectTool?.(exec.name, exec.arguments)) return decision;
    // Granted container/variable tools request their own approval after resolving the exact live mount.
    // Calls without such a mount stay behind this guard, even if their tool name is normally delegated.
    if (this.deps.handlesToolApproval?.(exec)) return decision;
    return { kind: "ask", reason: "This session has consumed untrusted external data. Confirm this side-effect operation.",
      displayReason: { en: "Untrusted data reached this session; this operation needs your approval.", zh: "此会话已接收不可信外部数据，每次执行此类操作都需要你确认。" } };
  }

  async recordToolResult(exec: ToolExecution, result: Readonly<ToolExecutionResult>): Promise<void> {
    if (!exec.agent || result.isError || !WEB_TOOLS.has(exec.name) || !this.hasFamily(exec.agent.id)) return;
    const previous = this.families.get(exec.agent.id)!;
    if (!previous.webFetched) {
      const record = { ...previous, webFetched: true };
      this.families.set(record.sessionId, record);
      await this.write(() => this.deps.families.put(record.sessionId, record));
    }
    this.deps.onWebFetched?.(exec.agent.id);
    if (this.deps.strictWebToolTaint()) await this.mark(exec.agent.id, "native-web-tool");
    this.deps.onChanged?.();
  }

  async start(): Promise<void> {
    this.disposers.push(this.ctx.on("agent/created", async ({ agent }) => { await this.observeAgent(agent); }));
    this.disposers.push(this.ctx.on("subagent/start", info => { this.report(this.recordChild(info.id, info.parentSessionId)); }));
    this.disposers.push(this.ctx.on("agent/inbox/inserted", ({ agent, message }) => { this.report(this.messageReceived(agent.id, message.source)); }));
    this.disposers.push(this.ctx.on("session/event", (session, event) => {
      if (!this.hasFamily(session.id)) return;
      this.report(this.indexMessages(session.id, [event]));
      if (event.type === "user/message") this.report(this.messageReceived(session.id, event.data.source));
    }));
    this.disposers.push(this.ctx.on("tools/pre-execute", (exec, next) => this.preExecute(exec, next), { prepend: true }));
    this.disposers.push(this.ctx.on("tools/post-execute", async (exec, result, next) => {
      const decision = await next();
      if (decision.kind !== "block") await this.recordToolResult(exec, result);
      return decision;
    }));
    for (const id of this.deps.boundSessionIds()) await this.bindRoot(id);
    const query = this.ctx.get?.("sessionQuery");
    if (query) {
      for (const record of await query.listSessions()) if (record.header.parentSession) this.parents.set(record.header.id, record.header.parentSession);
      for (const id of this.families.keys()) await this.adoptKnownChildren(id);
      for (const id of this.families.keys()) if (!this.indexedSessions.has(id)) await this.bindRoot(id);
    }
    for (const agent of this.ctx.agents?.list() ?? []) await this.observeAgent(agent);
    await this.flush();
  }

  dispose(): void {
    this.disposed = true;
    for (const dispose of this.disposers.splice(0)) dispose();
  }
}
