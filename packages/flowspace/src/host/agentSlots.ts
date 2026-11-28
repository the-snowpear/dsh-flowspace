import { createHash } from "node:crypto";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type {} from "@deepseek-ai/dsh-skill";
import type { AgentCheckRecord, ContextSnapshot, FlowEdge, FlowNode, FlowspaceDocument, ReferenceEdge } from "../types.ts";
import type { SlotManifestEntry } from "../sdk/index.ts";
import { expandAgentReferences } from "../core/agentSlots.ts";
import { isUntrusted, wrapUntrustedData } from "../core/untrusted.ts";
import type { UserMessage } from "@deepseek-ai/dsh-llm";

const SECTION_LIMIT = 16 * 1024;
const TOTAL_LIMIT = 64 * 1024;
const INITIAL_WAIT_MS = 2000;
const CHANGE_WINDOW_MS = 2000;
const MAX_TURN_UPDATES = 4;
const PERSONA_SECTION = "deployment:persona-prefix";

type IdentityMode = "append" | "persona" | "exclusive";
type PromptService = Agent["ctx"]["systemPrompt"];
type Slot = "identity" | "context" | "skill" | "check";

export interface AgentSlotPreviewSection {
  id: string;
  name: string;
  slot: Slot;
  edgeId: string;
  title: string;
  text: string;
  estimatedTokens: number;
  status: "ready" | "pending" | "error";
  warning?: string;
}
export interface AgentSlotsPreview {
  sections: AgentSlotPreviewSection[];
  contextUpdates: number;
  warnings: string[];
  effectiveIdentityMode: IdentityMode;
}
export interface AgentSlotDependencies {
  attachTimeoutMs?: number;
  document(): FlowspaceDocument;
  read(source: FlowNode, edge: FlowEdge, target: FlowNode, sessionId?: string): Promise<ContextSnapshot>;
  spill(text: string, source: ContextSnapshot, sessionId: string): Promise<string>;
  expand?(text: string, target: FlowNode, sessionId?: string): string;
  now?(): number;
  markUntrusted?(sessionId: string): Promise<void>;
  readSkill?(source: FlowNode, edge: FlowEdge, target: FlowNode, sessionId?: string): Promise<{ name?: string; description?: string; content: string; taint?: "untrusted" }>;
  check?(source: FlowNode, output: ContextSnapshot, round: number, signal: AbortSignal, sessionId: string): Promise<{ ok: boolean; feedback?: string; taint?: "untrusted" }>;
}

interface PreparedSlot {
  text: string;
  version: string;
  hash: string;
  bytes: number;
  warning?: string;
  skill?: { name: string; description: string; content: string };
}
interface SlotEntry {
  edge: ReferenceEdge;
  source: FlowNode;
  slot: Slot;
  order: number;
  signature: string;
  latest?: PreparedSlot;
  visible?: PreparedSlot;
  error?: string;
  registeredOrder?: number;
  registeredSkillHash?: string;
  dispose?: () => void;
}
interface SessionSlots {
  node: FlowNode;
  agent: Agent;
  prompt: PromptService;
  entries: Map<string, SlotEntry>;
  revision: number;
  bound: boolean;
  loading?: Promise<void>;
  turn?: number;
  contextUpdates: number;
  turnUpdates: number;
  consumedContextHash?: string;
  dirtyAt?: number;
  timer?: ReturnType<typeof setTimeout>;
  identity?: { name: string; mode: IdentityMode; requestedMode: IdentityMode; validated?: boolean; dispose: () => void };
  warnings: string[];
}

declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap {
    "flowspace-check": { kind: "flowspace-check"; form: "instructions"; nodeId: string; round: number; requestId?: string };
  }
}

function skillMetadata(text: string): { name?: string; description?: string; content: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return { content: text };
  const fields: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^(name|description):\s*(.*?)\s*$/.exec(line);
    if (field) fields[field[1]] = field[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return { ...fields, content: text.slice(match[0].length) };
}

function xmlAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
function wrap(entry: SlotEntry, body: string): string {
  const title = entry.edge.slotLabel ?? entry.source.title;
  return '<canvas-slot slot="' + entry.slot + '" title="' + xmlAttribute(title) + '" from="' + xmlAttribute(entry.source.id) + '">\n' +
    body.replace(/<\/canvas-slot/gi, "&lt;/canvas-slot") + "\n</canvas-slot>";
}
function truncateUtf8(value: string, bytes: number): string {
  const buffer = Buffer.from(value);
  if (buffer.length <= bytes) return value;
  let end = Math.max(0, bytes);
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString("utf8");
}
function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function nameOf(nodeId: string, entry: SlotEntry): string { return "flowspace:context:" + nodeId + ":" + entry.edge.id; }
function sameValue(left: PreparedSlot | undefined, right: PreparedSlot | undefined): boolean { return left?.hash === right?.hash; }

/** Agent-local prompt providers read only bounded prepared caches; source I/O stays outside assembly. */
export class AgentSlotService {
  private readonly sessions = new Map<string, SessionSlots>();
  private readonly now: () => number;
  private readonly checkRounds = new Map<string, { turn: number; rounds: number }>();

  constructor(private readonly deps: AgentSlotDependencies) { this.now = deps.now ?? Date.now; }

  private definitions(node: FlowNode): SlotEntry[] {
    return expandAgentReferences(this.deps.document(), node.id).flatMap(({ source, edge, slot, order }): SlotEntry[] => {
      if (!["identity", "context", "skill", "check"].includes(slot)) return [];
      return [{ edge: structuredClone(edge), source, slot: slot as Slot, order, signature: JSON.stringify([edge, source]) }];
    });
  }

  private sync(state: SessionSlots, node: FlowNode): void {
    state.node = node;
    if (node.sessionId === state.agent.id) state.bound = true;
    const next = new Map<string, SlotEntry>();
    for (const definition of this.definitions(node)) {
      const previous = state.entries.get(definition.edge.id);
      if (previous && previous.slot === definition.slot && previous.source.id === definition.source.id) {
        const changed = previous.signature !== definition.signature || previous.order !== definition.order;
        if (changed) { previous.dispose?.(); delete previous.dispose; delete previous.registeredOrder; delete previous.registeredSkillHash; state.revision++; }
        Object.assign(previous, { edge: definition.edge, source: definition.source, order: definition.order, signature: definition.signature });
        next.set(definition.edge.id, previous);
      } else {
        previous?.dispose?.();
        next.set(definition.edge.id, definition);
        state.revision++;
      }
    }
    for (const [id, entry] of state.entries) if (!next.has(id)) { entry.dispose?.(); state.revision++; }
    state.entries = next;
    this.registerContexts(state);
    if (!this.identityText(state)) { state.identity?.dispose(); delete state.identity; }
  }

  private registerContexts(state: SessionSlots): void {
    let index = 0;
    for (const entry of state.entries.values()) {
      if (entry.slot !== "context") continue;
      if (entry.dispose && entry.registeredOrder !== index) { entry.dispose(); delete entry.dispose; }
      if (!entry.dispose) {
        entry.registeredOrder = index;
        entry.dispose = state.prompt.context({
        name: nameOf(state.node.id, entry), order: 1000 + index, interpolate: false, required: true,
        text: (context) => context.scope === state.agent ? entry.visible?.text ?? "" : "",
        });
      }
      index++;
    }
  }

  private identityText(state: SessionSlots): string {
    return [...state.entries.values()].filter((entry) => entry.slot === "identity")
      .map((entry) => entry.visible?.text ?? "").filter(Boolean).join("\n\n");
  }

  private async registerIdentity(state: SessionSlots): Promise<void> {
    const text = this.identityText(state);
    const mode = state.node.identityMode ?? "append";
    if (!text) { state.identity?.dispose(); delete state.identity; return; }
    if (state.identity?.requestedMode === mode) return;
    state.identity?.dispose();
    delete state.identity;
    const appendName = "flowspace:identity:" + state.node.id;
    const section = (name: string, selected: IdentityMode) => state.prompt.section({
      name, order: selected === "persona" ? state.prompt.getSectionOrder("DEPLOYMENT_PERSONA_PREFIX") :
        (state.prompt.getSectionOrder("DEPLOYMENT_PERSONA_PREFIX") + state.prompt.getSectionOrder("PLAN_POLICY")) / 2,
      interpolate: false, ...(selected === "exclusive" ? { complete: true } : {}),
      text: (context) => context.scope === state.agent ? this.identityText(state) : "",
    });
    let effective = mode;
    let name = mode === "persona" ? PERSONA_SECTION : appendName;
    let dispose: () => void;
    try { dispose = section(name, mode); }
    catch (error) {
      if (mode !== "persona") throw error;
      effective = "append";
      name = appendName;
      const warning = "所选 Agent 预设已占用部署人设，画布身份已改为追加。";
      if (!state.warnings.includes(warning)) state.warnings.push(warning);
      dispose = section(name, effective);
    }
    state.identity = { name, mode: effective, requestedMode: mode, dispose };
  }

  private async prepared(entries: SlotEntry[], target: FlowNode, sessionId?: string, preview = false): Promise<Array<{ entry: SlotEntry; value?: PreparedSlot; error?: string }>> {
    const reads = await Promise.all(entries.filter(entry => entry.slot !== "skill" && entry.slot !== "check").map(async (entry) => {
      try {
        const source = await this.deps.read(entry.source, entry.edge, target, sessionId);
        let text = this.deps.expand?.(source.text, target, sessionId) ?? source.text;
        if (isUntrusted(source)) {
          if (entry.slot === "identity") return { entry, source, text: "", bytes: 0, warning: "不可信内容不能用于身份插槽。" };
          text = wrapUntrustedData(text, source.title);
          if (sessionId && !preview) await this.deps.markUntrusted?.(sessionId);
        }
        return { entry, source, text, bytes: Buffer.byteLength(wrap(entry, text)) };
      } catch (error) { return { entry, error: error instanceof Error ? error.message : String(error) }; }
    }));
    const allocations = new Map<SlotEntry, number>();
    const sized = reads.filter((item) => "bytes" in item).sort((a, b) => a.bytes! - b.bytes!);
    let remaining = TOTAL_LIMIT;
    for (const [index, item] of sized.entries()) {
      const budget = Math.min(SECTION_LIMIT, item.bytes!, Math.floor(remaining / (sized.length - index)));
      allocations.set(item.entry, budget);
      remaining -= budget;
    }
    const prepared = await Promise.all(reads.map(async (item) => {
      if (!("source" in item) || !item.source) return { entry: item.entry, error: item.error };
      const budget = allocations.get(item.entry)!;
      let body = item.text!;
      let warning: string | undefined = "warning" in item ? item.warning : undefined;
      if (item.bytes! > budget) {
        warning = "内容超过提示词预算，已保留摘要与完整内容取回说明。";
        if (!preview) {
          try { body = await this.deps.spill(body, item.source, sessionId ?? "flowspace:" + target.id); }
          catch (error) { return { entry: item.entry, error: error instanceof Error ? error.message : String(error) }; }
        }
        else warning = "内容超过提示词预算；会话运行时将保存完整内容并提供取回说明。";
        const overhead = Buffer.byteLength(wrap(item.entry, ""));
        body = truncateUtf8(body, Math.max(0, budget - overhead));
      }
      const text = body.trim() ? wrap(item.entry, body) : "";
      return { entry: item.entry, value: { text, version: item.source.version ?? String(item.source.seq ?? hash(item.text!)),
        hash: hash(text), bytes: Buffer.byteLength(text), ...(warning ? { warning } : {}) } };
    }));
    const skills = await Promise.all(entries.filter(entry => entry.slot === "skill").map(entry => this.prepareSkill(entry, target, sessionId)));
    return [...prepared, ...skills];
  }

  private async prepareSkill(entry: SlotEntry, target: FlowNode, sessionId?: string): Promise<{ entry: SlotEntry; value?: PreparedSlot; error?: string }> {
    try {
      const raw = this.deps.readSkill ? await this.deps.readSkill(entry.source, entry.edge, target, sessionId) :
        await this.deps.read(entry.source, entry.edge, target, sessionId).then(source => ({ content: source.text, taint: source.taint ?? source.content?.taint }));
      if (isUntrusted(raw) || isUntrusted(entry.source)) return { entry, value: {
        text: "", version: hash(raw.content), hash: hash(""), bytes: 0, warning: "不可信内容不能用于技能插槽。",
      } };
      const metadata = skillMetadata(raw.content);
      const title = ("name" in raw ? raw.name : undefined) || metadata.name || entry.source.title;
      const description = ("description" in raw ? raw.description : undefined) || metadata.description || entry.source.title;
      const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "skill";
      const name = "canvas-" + slug + "-" + hash(entry.edge.id).slice(0, 10);
      const content = this.deps.expand?.(metadata.content, target, sessionId) ?? metadata.content;
      const skill = { name, description, content };
      const text = description + "\n\n" + content;
      return { entry, value: { text, version: hash(raw.content), hash: hash(JSON.stringify(skill)), bytes: Buffer.byteLength(content), skill } };
    } catch (error) { return { entry, error: error instanceof Error ? error.message : String(error) }; }
  }

  private registerSkills(state: SessionSlots): void {
    const skills = state.agent.ctx.get("skills");
    for (const entry of state.entries.values()) {
      if (entry.slot !== "skill") continue;
      entry.visible = entry.latest;
      const prepared = entry.latest;
      if (entry.error || !prepared?.skill || !skills) {
        entry.dispose?.(); delete entry.dispose; delete entry.registeredSkillHash;
        if (!skills && prepared?.skill) entry.error = "当前 Agent 未安装原生技能服务。";
        continue;
      }
      if (entry.registeredSkillHash === prepared.hash) continue;
      entry.dispose?.();
      entry.dispose = skills.register({ ...prepared.skill, source: "runtime",
        resourceBase: { kind: "opaque", description: "FlowSpace node " + entry.source.id } });
      entry.registeredSkillHash = prepared.hash;
    }
  }

  /** Inspect one stop boundary and steer failing checks into the same native turn. */
  async checkTurn(node: FlowNode, agent: Agent, context: {
    turn: number; output: ContextSnapshot; signal: AbortSignal; completedRounds?: number; extraRounds?: number;
  }): Promise<{ checks: AgentCheckRecord[]; limitReached: boolean }> {
    if (context.signal.aborted || !this.deps.check || node.sessionId !== agent.id) return { checks: [], limitReached: false };
    const definitions = this.definitions(node).filter(entry => entry.slot === "check" && entry.source.runMode !== "off" && entry.source.runMode !== "bypass");
    if (!definitions.length) return { checks: [], limitReached: false };
    let state = this.checkRounds.get(agent.id);
    if (!state || state.turn !== context.turn) {
      state = { turn: context.turn, rounds: context.completedRounds ?? 0 }; this.checkRounds.set(agent.id, state);
    } else state.rounds = Math.max(state.rounds, context.completedRounds ?? 0);
    const maximum = Math.max(1, Math.min(5, node.maxCheckRounds ?? 2)) + (context.extraRounds ?? 0);
    if (state.rounds >= maximum) return { checks: [], limitReached: true };
    const round = ++state.rounds;
    const checks: AgentCheckRecord[] = [];
    const failures: string[] = [];
    let untrusted = isUntrusted(context.output);
    for (const entry of definitions) {
      if (context.signal.aborted) return { checks, limitReached: false };
      const controller = new AbortController();
      const signal = AbortSignal.any([context.signal, controller.signal]);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let abort: (() => void) | undefined;
      try {
        const result = await Promise.race([
          this.deps.check(entry.source, context.output, round, signal, agent.id),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => { controller.abort(new Error("收尾检查超时")); reject(controller.signal.reason); }, 30_000);
            abort = () => reject(context.signal.reason);
            context.signal.addEventListener("abort", abort, { once: true });
          }),
        ]);
        untrusted ||= result.taint === "untrusted" || isUntrusted(entry.source);
        checks.push({ nodeId: entry.source.id, edgeId: entry.edge.id, round, ok: result.ok,
          ...(result.feedback ? { feedback: result.feedback } : {}), at: this.now() });
        if (!result.ok) failures.push((entry.edge.slotLabel ?? entry.source.title) + ": " + (result.feedback || "检查未通过，请修正后重试。"));
      } catch (error) {
        if (context.signal.aborted) return { checks, limitReached: false };
        const message = error instanceof Error ? error.message : String(error);
        checks.push({ nodeId: entry.source.id, edgeId: entry.edge.id, round, ok: false,
          error: message, at: this.now() });
        failures.push((entry.edge.slotLabel ?? entry.source.title) + ": " + message);
      } finally { if (timer) clearTimeout(timer); if (abort) context.signal.removeEventListener("abort", abort); }
    }
    if (!failures.length || context.signal.aborted) return { checks, limitReached: false };
    const current = this.deps.document().nodes.find(candidate => candidate.id === node.id);
    if (!current || current.sessionId !== agent.id) return { checks, limitReached: false };
    const currentChecks = this.definitions(current).filter(entry => entry.slot === "check");
    if (definitions.some(entry => !currentChecks.some(candidate => candidate.edge.id === entry.edge.id && candidate.signature === entry.signature)))
      return { checks, limitReached: false };
    const body = failures.join("\n\n");
    if (untrusted) await this.deps.markUntrusted?.(agent.id);
    if (round >= maximum) return { checks, limitReached: true };
    agent.steer({ id: crypto.randomUUID() as UserMessage["id"], role: "user", source: { kind: "flowspace-check", form: "instructions", nodeId: node.id, round },
      content: [{ type: "text", text: "画布收尾检查未通过，请在本回合修正后再给出完整结论。\n" + (untrusted ? wrapUntrustedData(body, node.title) : body) }] });
    return { checks, limitReached: false };
  }

  private read(state: SessionSlots): Promise<void> {
    if (state.loading) return state.loading;
    const revision = state.revision;
    const entries = [...state.entries.values()];
    const task = this.prepared(entries, state.node, state.agent.id).then(async (results) => {
      if (this.sessions.get(state.agent.id) !== state) return;
      if (revision !== state.revision) {
        delete state.loading;
        await this.read(state);
        return;
      }
      for (const result of results) {
        result.entry.error = result.error;
        if (result.value) result.entry.latest = result.value;
        else if (result.entry.slot === "skill") { delete result.entry.latest; delete result.entry.visible; }
      }
      this.registerSkills(state);
      if (state.turn === undefined) {
        for (const entry of state.entries.values()) entry.visible = entry.latest;
        await this.registerIdentity(state);
      } else {
        for (const entry of state.entries.values()) if (entry.slot === "identity" && entry.latest?.text === "") entry.visible = entry.latest;
        if (!this.identityText(state)) { state.identity?.dispose(); delete state.identity; }
        this.scheduleContext(state);
      }
    }).finally(() => { if (state.loading === task) delete state.loading; });
    state.loading = task;
    return task;
  }

  private async waitInitial(task: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([task, new Promise<void>((resolve) => { timer = setTimeout(resolve, this.deps.attachTimeoutMs ?? INITIAL_WAIT_MS); })]);
    } finally { if (timer) clearTimeout(timer); }
  }

  async attach(node: FlowNode, agent: Agent): Promise<void> {
    let state = this.sessions.get(agent.id);
    if (state && (state.agent !== agent || state.node.id !== node.id)) { this.detach(agent.id); state = undefined; }
    if (!state) {
      for (const [sessionId, owner] of this.sessions) if (owner.node.id === node.id) this.detach(sessionId);
      const prompt = agent.ctx.get("systemPrompt");
      if (!prompt) throw new Error("Agent 缺少 systemPrompt 服务");
      state = { node, agent, prompt, entries: new Map(), revision: 0, bound: node.sessionId === agent.id, contextUpdates: 0, turnUpdates: 0, warnings: [] };
      this.sessions.set(agent.id, state);
    }
    this.sync(state, node);
    await this.waitInitial(this.read(state));
    if (state.identity?.mode === "exclusive" && !state.identity.validated) {
      try {
        await state.prompt.assemble({ scope: agent });
        state.identity.validated = true;
      }
      catch (error) {
        state.identity.dispose();
        delete state.identity;
        throw new Error("无法启用独占身份：" + String(error));
      }
    }
  }

  private scheduleContext(state: SessionSlots): void {
    const changed = [...state.entries.values()].some((entry) => entry.slot === "context" && entry.edge.slotPin !== "turn" && !sameValue(entry.visible, entry.latest));
    if (!changed || state.turnUpdates >= MAX_TURN_UPDATES) return;
    state.dirtyAt ??= this.now();
    if (this.now() - state.dirtyAt >= CHANGE_WINDOW_MS) { this.flushContext(state); return; }
    if (state.timer) return;
    state.timer = setTimeout(() => { delete state.timer; this.flushContext(state); }, CHANGE_WINDOW_MS - (this.now() - state.dirtyAt));
    state.timer.unref();
  }

  private flushContext(state: SessionSlots): void {
    if (this.sessions.get(state.agent.id) !== state || state.turnUpdates >= MAX_TURN_UPDATES ||
        state.dirtyAt === undefined || this.now() - state.dirtyAt < CHANGE_WINDOW_MS) return;
    for (const entry of state.entries.values()) {
      if (entry.slot !== "context" || entry.edge.slotPin === "turn" || sameValue(entry.visible, entry.latest)) continue;
      entry.visible = entry.latest;
    }
    delete state.dirtyAt;
  }

  async refresh(sessionId?: string): Promise<void> {
    const states = sessionId ? [this.sessions.get(sessionId)].filter((state): state is SessionSlots => !!state) : [...this.sessions.values()];
    await Promise.all(states.map(async (state) => {
      const node = this.deps.document().nodes.find((candidate) => candidate.id === state.node.id &&
        (candidate.sessionId === state.agent.id || !candidate.sessionId && !state.bound));
      if (!node) { this.detach(state.agent.id); return; }
      this.sync(state, node);
      await this.read(state);
    }));
  }

  async beforeStep(node: FlowNode, agent: Agent, step: { turn: number; step: number; signal?: AbortSignal }): Promise<SlotManifestEntry[]> {
    step.signal?.throwIfAborted();
    await this.attach(node, agent);
    const state = this.sessions.get(agent.id)!;
    const newTurn = state.turn !== step.turn;
    if (newTurn) {
      state.turn = step.turn;
      state.turnUpdates = 0;
      delete state.dirtyAt;
      if (state.timer) clearTimeout(state.timer);
      delete state.timer;
      for (const entry of state.entries.values()) entry.visible = entry.latest;
      await this.registerIdentity(state);
    } else this.flushContext(state);
    const contextHash = hash([...state.entries.values()].filter((entry) => entry.slot === "context")
      .map((entry) => entry.visible?.text ?? "").join("\n\n"));
    // The initial snapshot is the baseline; count later consumed snapshots, never mere editor changes.
    if (state.consumedContextHash !== undefined && state.consumedContextHash !== contextHash) {
      state.contextUpdates++;
      if (!newTurn) state.turnUpdates++;
    }
    state.consumedContextHash = contextHash;
    step.signal?.throwIfAborted();
    return [...state.entries.values()].flatMap((entry): SlotManifestEntry[] => entry.visible?.text ? [{
      edgeId: entry.edge.id, slot: entry.slot, version: entry.visible.version,
      hash: entry.visible.hash, bytes: entry.visible.bytes,
    }] : []);
  }

  async preview(node: FlowNode, agent?: Agent): Promise<AgentSlotsPreview> {
    const state = agent && this.sessions.get(agent.id);
    if (state) return this.describe(state);
    if (agent) return { sections: this.definitions(node).map((entry) => ({
      id: entry.slot === "identity" ? "flowspace:identity:" + node.id : nameOf(node.id, entry),
      name: entry.slot === "identity" ? "flowspace:identity:" + node.id : nameOf(node.id, entry),
      slot: entry.slot, edgeId: entry.edge.id, title: entry.edge.slotLabel ?? entry.source.title, text: "", estimatedTokens: 0, status: "pending" as const,
    })), contextUpdates: 0, warnings: ["本会话的画布插槽尚未准备就绪。"], effectiveIdentityMode: node.identityMode ?? "append" };
    const entries = this.definitions(node);
    const results = await this.prepared(entries, node, undefined, true);
    for (const result of results) { result.entry.visible = result.value; result.entry.error = result.error; }
    return this.describe({ node, entries: new Map(entries.map((entry) => [entry.edge.id, entry])), contextUpdates: 0,
      warnings: [], identity: undefined } as Pick<SessionSlots, "node" | "entries" | "contextUpdates" | "warnings" | "identity">);
  }

  private describe(state: Pick<SessionSlots, "node" | "entries" | "contextUpdates" | "warnings" | "identity">): AgentSlotsPreview {
    const sections = [...state.entries.values()].map((entry): AgentSlotPreviewSection => ({
      id: entry.slot === "identity" ? (state.identity?.name ?? "flowspace:identity:" + state.node.id) : entry.slot === "skill" ? "flowspace:skill:" + (entry.visible?.skill?.name ?? entry.edge.id) : entry.slot === "check" ? "flowspace:check:" + entry.edge.id : nameOf(state.node.id, entry),
      name: entry.slot === "identity" ? (state.identity?.name ?? "flowspace:identity:" + state.node.id) : entry.slot === "skill" ? entry.visible?.skill?.name ?? "" : entry.slot === "check" ? "flowspace:check:" + entry.edge.id : nameOf(state.node.id, entry),
      slot: entry.slot, edgeId: entry.edge.id, title: entry.edge.slotLabel ?? entry.source.title,
      text: entry.visible?.text ?? "", estimatedTokens: Math.ceil((entry.visible?.text.length ?? 0) / 4),
      status: entry.error ? "error" : entry.visible || entry.slot === "check" ? "ready" : "pending",
      ...(entry.error || entry.visible?.warning ? { warning: entry.error ?? entry.visible?.warning } : {}),
    }));
    return { sections, contextUpdates: state.contextUpdates, warnings: [...state.warnings],
      effectiveIdentityMode: state.identity?.mode ?? state.node.identityMode ?? "append" };
  }

  detach(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    this.sessions.delete(sessionId);
    this.checkRounds.delete(sessionId);
    if (state.timer) clearTimeout(state.timer);
    state.identity?.dispose();
    for (const entry of state.entries.values()) entry.dispose?.();
  }
  dispose(): void { for (const id of [...this.sessions.keys()]) this.detach(id); }
}
