import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session";
import type { UserQuestionProjectionView } from "@deepseek-ai/dsh-user-questions/types";
import type {} from "@deepseek-ai/dsh-user-approval";
import type { FlowNode } from "../types.ts";
import type { NativePendingInteraction } from "./pendingItems.ts";

interface NativeRequest {
  agent?: { id: string };
  signal?: AbortSignal;
  toolName?: string;
  reason?: string;
  wait?: { callId: string };
  questions?: readonly { question: string; intent?: { kind: string } }[];
}
type QuestionsView = Pick<UserQuestionProjectionView, "active">;

/** Observe native request lifetimes without answering, replaying or replacing the DSH UI. */
export class NativePendingTracker {
  private readonly active = new Map<string, NativePendingInteraction>();
  private readonly questions = new Map<string, QuestionsView>();
  private sequence = 0;
  constructor(private readonly changed: () => void, private readonly now = Date.now) {}

  async track<T>(kind: "approval" | "question", request: NativeRequest, next: () => Promise<T>): Promise<T> {
    if (!request.agent || request.signal?.aborted) return next();
    const sessionId = request.agent.id;
    const id = request.wait?.callId ?? `${kind}:${++this.sequence}`;
    const key = `${sessionId}:${id}`;
    const item = { id, sessionId, kind: request.questions?.[0]?.intent?.kind ?? kind,
      detail: request.questions?.map(question => question.question).join("\n") ??
        [request.toolName, request.reason].filter(Boolean).join("\n"), createdAt: this.now() };
    this.active.set(key, item);
    this.changed();
    const remove = () => { if (this.active.get(key) === item) { this.active.delete(key); this.changed(); } };
    request.signal?.addEventListener("abort", remove, { once: true });
    try { return await next(); }
    finally { request.signal?.removeEventListener("abort", remove); remove(); }
  }

  project(sessionId: string, value: QuestionsView | undefined): void {
    if (value) this.questions.set(sessionId, value);
    else this.questions.delete(sessionId);
  }

  clearSession(sessionId: string): void {
    let removed = this.questions.delete(sessionId);
    for (const [key, item] of this.active) if (item.sessionId === sessionId) {
      this.active.delete(key);
      removed = true;
    }
    if (removed) this.changed();
  }

  list(sessionIds: readonly string[]): NativePendingInteraction[] {
    const allowed = new Set(sessionIds);
    const items = [...this.active.values()].filter(item => allowed.has(item.sessionId));
    for (const sessionId of sessionIds) for (const question of this.questions.get(sessionId)?.active ?? []) {
      if (items.some(item => item.sessionId === sessionId && item.id === question.callId)) continue;
      items.push({ id: question.callId, sessionId, kind: "question", createdAt: 0,
        detail: question.questions.map(item => item.question).join("\n") });
    }
    return items;
  }
}

/** rc.3 publishes both the request waterfalls and the read-only userQuestions projection. */
export function installNativePending(ctx: Context, nodes: () => readonly FlowNode[], changed: () => void) {
  const tracker = new NativePendingTracker(changed);
  ctx.on("approval/request", (request, next) => tracker.track("approval", request, next), { prepend: true });
  ctx.on("user-questions/request", (request, next) => tracker.track("question", request, next), { prepend: true });
  ctx.on("agent/disposed", ({ agent }) => tracker.clearSession(agent.id));
  ctx.sessionProjections.onChanged((session, key, value) => {
    if (key !== "userQuestions") return;
    tracker.project(session.id, value as QuestionsView);
    changed();
  });
  return {
    async hydrate(): Promise<void> {
      for (const node of nodes()) {
        if (!node.sessionId) continue;
        try {
          using observed = await ctx.sessionQuery.observeSession(node.sessionId as SessionId);
          tracker.project(node.sessionId, observed.projections?.values.userQuestions);
        } catch { /* The bound native session may have been removed. */ }
      }
    },
    list(): NativePendingInteraction[] {
      const ids = [...new Set(nodes().flatMap(node => node.sessionId ? [node.sessionId] : []))];
      for (const id of ids) {
        const session = ctx.sessions.get(id as SessionId);
        if (session) tracker.project(id, ctx.sessionProjections.snapshot(session, ["userQuestions"]).values.userQuestions);
      }
      return tracker.list(ids);
    },
  };
}
