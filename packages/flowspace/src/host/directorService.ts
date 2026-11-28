import type { Context } from "@deepseek-ai/cordis";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import type {} from "@deepseek-ai/dsh-tools";
import { z } from "zod";
import { resolveEffectivePolicy, resolveVisibleNodeIds, type EffectiveCanvasControlPolicy } from "../core/controlPolicy.ts";
import {
  applyDocumentPatch,
  classifyDocumentDiff,
  validateDocument,
  type DocumentPatchOp,
} from "../core/documentPatch.ts";
import { arrangeCanvas, arrangeGroup, placeNewSubgraphInFreeSpace } from "../core/layout.ts";
import { listDescriptors, portsOf } from "../core/nodes/registry.ts";
import { tFor } from "../core/i18n.ts";
import type {
  CanvasControlAction,
  ControlAuditEntry,
  DirectorFocus,
  DirectorPresentation,
  FlowEdge,
  FlowNode,
  FlowspaceDocument,
} from "../types.ts";
import { appendControlAudit, type FlowspaceHostState } from "./state.ts";
import { requestToolApproval } from "./toolPrimitives.ts";

export interface DirectorServiceDeps {
  ctx: Context;
  state: FlowspaceHostState;
  publish: () => void;
  saveDocument?: (document: FlowspaceDocument) => Promise<FlowspaceDocument>;
  transact?: <T>(task: () => Promise<T> | T) => Promise<T>;
  requestApproval?: (sessionId: string, summary: string, reason?: string) => Promise<boolean>;
  persist?: () => Promise<void>;
}

interface ReadDocumentArgs {
  section?: "overview" | "nodes" | "edges" | "templates" | "node_catalog" | "all";
  groupId?: string;
  nodeIds?: string[];
  flowTypes?: string[];
}

const readArgs = z.object({
  section: z.enum(["overview", "nodes", "edges", "templates", "node_catalog", "all"]).optional(),
  groupId: z.string().optional(),
  nodeIds: z.array(z.string()).optional(),
  flowTypes: z.array(z.string()).optional(),
});
const validateArgs = z.object({ ops: z.array(z.unknown()).optional() });
const presentArgs = z.object({
  batchId: z.string().optional(),
  nodeIds: z.array(z.string()).optional(),
  groupIds: z.array(z.string()).optional(),
  title: z.string().min(1),
  summary: z.string(),
  usageHint: z.string().optional(),
  steps: z.array(z.object({ title: z.string(), detail: z.string(), nodeIds: z.array(z.string()) })).optional(),
  canTryRun: z.boolean().optional(),
  expandGroups: z.boolean().optional(),
});
const applyArgs = z.object({
  expectedRevision: z.number().int().nonnegative(),
  summary: z.string().min(1),
  reason: z.string().optional(),
  turnKey: z.string().optional(),
  layout: z.object({ mode: z.enum(["none", "auto_new", "arrange_group", "arrange_all"]), groupId: z.string().optional(), anchorNodeIds: z.array(z.string()).optional() }).optional(),
  ops: z.array(z.unknown()).max(60),
});

const controlToolParameters = {
  type: "object",
  additionalProperties: false,
  properties: {
    section: { type: "string", enum: ["overview", "nodes", "edges", "templates", "node_catalog", "all"] },
    groupId: { type: "string" },
    nodeIds: { type: "array", items: { type: "string" } },
    flowTypes: { type: "array", items: { type: "string" } },
  },
} as const;

function jsonSchema(schema: unknown): unknown {
  try {
    return z.toJSONSchema(schema as never);
  } catch {
    return undefined;
  }
}

function truncate(value: string | undefined, max = 2000): string | undefined {
  if (value === undefined) return undefined;
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function nodeSummary(node: FlowNode, detailed = false) {
  const summary = {
    id: node.id,
    title: node.title,
    kind: node.kind,
    flowType: node.flowType,
    parentId: node.parentId,
    x: node.x,
    y: node.y,
    width: node.width,
    height: node.height,
    canvasRole: node.canvasRole,
    trustTier: node.trustTier,
  };
  if (!detailed) return summary;
  return {
    ...summary,
    instruction: truncate(node.instruction),
    draft: truncate(node.draft),
    sessionOrigin: node.sessionOrigin,
    text: truncate(node.text),
    config: node.config,
    runMode: node.runMode,
    planMode: node.planMode,
    nativeTrigger: node.nativeTrigger,
    ...(node.kind === "board"
      ? { columns: (node.columns ?? []).map((column) => ({ id: column.id, name: column.name, cardCount: column.cards.length, role: column.role, color: column.color })) }
      : {}),
  };
}

function compactCatalog(flowTypes?: string[]) {
  const builtinKinds = [
    { kind: "agent", ports: ["in:in:continuation:text", "out:out:continuation:text", "out:out:reference:text", "out:out:event:signal"], rules: ["Agent 的 continuation 出口用于推进流程，reference 出口用于提供上下文。"] },
    { kind: "note", ports: ["in:in:continuation:text", "out:out:reference:text"], rules: ["作为上下文容器时用 reference 连接到 Agent 或 flow 节点。"] },
    { kind: "file", ports: ["in:in:continuation:text", "out:out:reference:file"], rules: ["file 的 reference 出口保留 file 数据类型。"] },
    { kind: "board", ports: ["in:in:continuation:text", "out:out:reference:list"], rules: ["board 的 reference 出口提供列表，单卡引用可设置 sourceItemKey。"] },
    { kind: "display", ports: ["out:out:reference:text"], rules: ["display 没有入端口、没有 continuation/event 出口，使用 sourceNodeId 绑定上游，reference 出口可连接到 Agent。"] },
    { kind: "group", ports: [], rules: ["普通 group 不建立边。扇出 group 必须带 fanout:{fanId,mergeId}。"] },
  ];
  const wanted = flowTypes?.length ? new Set(flowTypes) : undefined;
  const flowNodes = listDescriptors()
    .filter((descriptor) => !wanted || wanted.has(descriptor.flowType))
    .map((descriptor) => ({
      flowType: descriptor.flowType,
      family: descriptor.family,
      purpose: `${tFor("zh", descriptor.titleKey)}：${tFor("zh", descriptor.descKey)}`,
      ports: (() => {
        const seen = new Set<string>();
        return descriptor.ports(descriptor.defaultConfig).flatMap((port) => {
          const key = `${port.direction}:${port.id}`;
          if (seen.has(key)) return [];
          seen.add(key);
          return [flowTypes?.includes(descriptor.flowType)
            ? port
            : `${port.direction}:${port.id}:${port.role}:${port.dataType}`];
        });
      })(),
      coreFields: Object.keys(descriptor.defaultConfig),
      keyPitfalls: descriptor.capabilities.emitsTriggerTokens
        ? ["没有入端口，使用有界 continuation 回边，不要把 event 边接到 trigger。"]
        : descriptor.flowType === "flowspace/fanout"
          ? ["必须与 merge-sort 成套放在带 fanout:{fanId,mergeId} 的 group 内。"]
          : descriptor.family === "logic" && descriptor.capabilities.emitsStatusEvents
            ? ["每个固定分支出口只能连接一条 continuation 线，避免重复占用。"]
            : descriptor.flowType === "flowspace/merge-sort"
              ? ["output 端口输出 list，pass 端口继续传递通过项。"]
          : [],
      capabilities: descriptor.capabilities,
      messagePort: descriptor.manifest?.messagePort,
      ...(flowTypes?.includes(descriptor.flowType)
        ? {
            configSchema: jsonSchema(descriptor.configSchema),
            defaultConfig: descriptor.defaultConfig,
          }
        : {}),
    }));
  return { builtinKinds, flowNodes,
    messagePort: { id: "message", position: "bottom", rule: "Agent 与声明 messagePort 的包节点提供独立持久消息端口。" },
    messageLinks: { collection: "messageLinks", operations: ["add_message_link", "update_message_link", "remove_message_link"],
      rule: "独立于 edges；不启动 Run。message_send 仅用于显式连接的画布管道，send_message 仅用于原生团队内部协作。" },
  };
}

function resolveActor(state: FlowspaceHostState, sessionId: string): FlowNode | undefined {
  return state.doc.nodes.find((node) => node.kind === "agent" && node.sessionId === sessionId);
}

export class DirectorService {
  private readonly disposers: (() => void)[] = [];
  private readonly activeTurnKeys = new Map<string, string>();

  constructor(private readonly deps: DirectorServiceDeps) {
    this.registerTools();
    this.registerTurnLifecycle();
  }

  private recordAudit(entry: ControlAuditEntry): void {
    appendControlAudit(this.deps.state, entry);
    void this.deps.persist?.().catch(() => undefined);
    this.deps.publish();
  }

  private recordFailure(sessionId: string, tool: string, error: unknown): void {
    const actor = resolveActor(this.deps.state, sessionId);
    if (!actor) return;
    this.recordAudit({ id: crypto.randomUUID(), at: Date.now(), actorNodeId: actor.id, actorSessionId: sessionId, actorRole: "director", tool, targetIds: [], summary: `${tool} 被拒绝或失败`, ok: false, error: String(error) });
  }

  private registerTurnLifecycle(): void {
    const rawCtx = this.deps.ctx as unknown as {
      on?: (event: string, listener: (...args: unknown[]) => unknown, options?: unknown) => (() => void);
    };
    if (!rawCtx.on) return;
    const sessionOf = (payload: unknown): string | undefined => {
      if (!payload || typeof payload !== "object") return;
      const value = payload as Record<string, unknown>;
      const agent = value.agent;
      if (agent && typeof agent === "object" && typeof (agent as Record<string, unknown>).id === "string") {
        return (agent as Record<string, unknown>).id as string;
      }
      if (typeof value.sessionId === "string") return value.sessionId;
      return undefined;
    };
    const start = (payload: unknown) => {
      const sessionId = sessionOf(payload);
      const turn = (payload as { turn?: unknown } | undefined)?.turn;
      if (!sessionId || typeof turn !== "number" || !resolveActor(this.deps.state, sessionId)) return;
      this.activeTurnKeys.set(sessionId, `${sessionId}:turn:${turn}`);
    };
    this.disposers.push(rawCtx.on("agent/pre-step", (payload, next) => {
      start(payload);
      return typeof next === "function" ? next() : undefined;
    }));
    this.disposers.push(rawCtx.on("agent/inbox/claimed", (payload) => { start(payload); return undefined; }));
  }

  private turnKeyFor(sessionId: string, explicit: string | undefined, exec?: ToolRunContext): string {
    if (explicit) {
      this.activeTurnKeys.set(sessionId, explicit);
      return explicit;
    }
    const active = this.activeTurnKeys.get(sessionId);
    if (active) return active;
    const rootCallId = (exec as unknown as { rootCallId?: string } | undefined)?.rootCallId;
    return `${sessionId}:${rootCallId ?? Date.now()}`;
  }

  private collectTouchedNodeIds(rawOps: unknown[], preview: { updatedNodeIds: string[]; deletedNodeIds: string[]; createdNodeIds: string[] }): Set<string> {
    const ids = new Set([...preview.updatedNodeIds, ...preview.deletedNodeIds]);
    for (const raw of rawOps) {
      if (!raw || typeof raw !== "object") continue;
      const op = raw as Record<string, unknown>;
      const add = (value: unknown) => {
        if (typeof value === "string" && !value.startsWith("$")) ids.add(value);
      };
      add(op.nodeId);
      add(op.parentId);
      add(op.groupId);
      if (Array.isArray(op.nodeIds)) for (const id of op.nodeIds) add(id);
      if (op.op === "add_edge") { add(op.source); add(op.target); }
      if (op.op === "add_node") add(op.staffOf);
      if (op.op === "update_node" && op.patch && typeof op.patch === "object") {
        const patch = op.patch as Record<string, unknown>;
        add(patch.parentId);
        add(patch.staffOf);
      }
      if (op.op === "group_nodes") add(op.parentId);
    }
    return ids;
  }

  private collectTouchedEdgeIds(rawOps: unknown[], preview: { updatedEdgeIds: string[]; deletedEdgeIds: string[] }): Set<string> {
    const ids = new Set([...preview.updatedEdgeIds, ...preview.deletedEdgeIds]);
    for (const raw of rawOps) {
      if (!raw || typeof raw !== "object") continue;
      const edgeId = (raw as Record<string, unknown>).edgeId;
      if (typeof edgeId === "string" && !edgeId.startsWith("$")) ids.add(edgeId);
    }
    return ids;
  }

  private actorPolicy(sessionId: string, action: CanvasControlAction) {
    const actor = resolveActor(this.deps.state, sessionId);
    if (!actor || actor.canvasRole !== "director") return undefined;
    const policy = resolveEffectivePolicy(actor, this.deps.state.doc.settings.agentControl);
    return policy.allowedActions.includes(action) ? { actor, policy } : undefined;
  }

  private editAccess(sessionId: string) {
    const full = this.actorPolicy(sessionId, "edit_full");
    const additive = this.actorPolicy(sessionId, "edit_add");
    if (!full && !additive) return undefined;
    const actor = (full ?? additive!).actor;
    const tier = actor.trustTier ?? "collaborate";
    const explicitActions = actor.canvasPolicy?.allowedActions;
    const explicitAddOnly = explicitActions !== undefined && !explicitActions.includes("edit_full") && explicitActions.includes("edit_add");
    const phase = explicitAddOnly ? "add_only" as const : full ? "full" as const : tier === "collaborate" ? "collaborate" as const : "add_only" as const;
    return { ...(full ?? additive!), phase };
  }

  private registerTools(): void {
    const { ctx } = this.deps;
    this.disposers.push(ctx.tools.register({
      name: "canvas_read_document",
      description: "Read a scope-filtered FlowSpace document slice and the compact node catalog.",
      parameters: controlToolParameters,
      output: { schema: { type: "object", additionalProperties: true, properties: {} }, render: (_args, result) => [{ type: "text", text: JSON.stringify(result) }] },
      execute: async (args, exec) => {
        const sessionId = exec.agent?.id ?? "";
        try { return this.readDocument(readArgs.parse(args), sessionId); }
        catch (error) { this.recordFailure(sessionId, "canvas_read_document", error); throw error; }
      },
    }, { when: ({ agent }) => Boolean(this.actorPolicy(agent.id, "read_doc")) }));
    this.disposers.push(ctx.tools.register({
      name: "canvas_validate",
      description: "Run the complete static FlowSpace document health check, collecting all errors and warnings.",
      parameters: { type: "object", additionalProperties: false, properties: { ops: { type: "array", items: {} } } },
      output: { schema: { type: "object", additionalProperties: true, properties: {} }, render: (_args, result) => [{ type: "text", text: JSON.stringify(result) }] },
      execute: async (args, exec) => {
        const sessionId = exec.agent?.id ?? "";
        try { return this.validate(validateArgs.parse(args), sessionId); }
        catch (error) { this.recordFailure(sessionId, "canvas_validate", error); throw error; }
      },
    }, { when: ({ agent }) => Boolean(this.actorPolicy(agent.id, "validate")) }));
    this.disposers.push(ctx.tools.register({
      name: "canvas_present",
      description: "Present a read-only multi-step explanation on the FlowSpace canvas.",
      parameters: { type: "object", additionalProperties: false, properties: { title: { type: "string" }, summary: { type: "string" }, nodeIds: { type: "array", items: { type: "string" } }, groupIds: { type: "array", items: { type: "string" } }, usageHint: { type: "string" }, steps: { type: "array", items: { type: "object" } }, canTryRun: { type: "boolean" }, expandGroups: { type: "boolean" }, batchId: { type: "string" } }, required: ["title", "summary"] },
      output: { schema: { type: "object", additionalProperties: false, properties: { presentationId: { type: "string" }, shown: { type: "boolean" } }, required: ["presentationId", "shown"] }, render: (_args, result) => [{ type: "text", text: JSON.stringify(result) }] },
      execute: async (args, exec) => {
        const sessionId = exec.agent?.id ?? "";
        try { return this.present(presentArgs.parse(args), sessionId); }
        catch (error) { this.recordFailure(sessionId, "canvas_present", error); throw error; }
      },
    }, { when: ({ agent }) => Boolean(this.actorPolicy(agent.id, "present")) }));
    this.disposers.push(ctx.tools.register({
      name: "canvas_apply_changes",
      description: "Apply a validated additive director patch to the FlowSpace canvas.",
      parameters: { type: "object", additionalProperties: true, properties: { expectedRevision: { type: "integer" }, summary: { type: "string" }, reason: { type: "string" }, turnKey: { type: "string" }, layout: { type: "object" }, ops: { type: "array", items: {} } }, required: ["expectedRevision", "summary", "ops"] },
      output: { schema: { type: "object", additionalProperties: true, properties: {} }, render: (_args, result) => [{ type: "text", text: JSON.stringify(result) }] },
      execute: async (args, exec) => {
        const sessionId = exec.agent?.id ?? "";
        try { return await this.applyChanges(applyArgs.parse(args), sessionId, exec.signal, exec); }
        catch (error) { this.recordFailure(sessionId, "canvas_apply_changes", error); throw error; }
      },
    }, { when: ({ agent }) => Boolean(this.actorPolicy(agent.id, "edit_add") || this.actorPolicy(agent.id, "edit_full")) }));
  }

  readDocument(args: ReadDocumentArgs, sessionId: string) {
    const access = this.actorPolicy(sessionId, "read_doc");
    if (!access) throw new Error("只有允许画布读取的导演会话可以调用 canvas_read_document");
    const { actor, policy } = access;
    const doc = this.deps.state.doc;
    const visible = resolveVisibleNodeIds(doc, policy, actor.id);
    const requested = args.nodeIds?.length ? new Set(args.nodeIds) : undefined;
    const nodes = doc.nodes.filter((node) => visible.has(node.id) && (!requested || requested.has(node.id)) && (!args.groupId || node.parentId === args.groupId || node.id === args.groupId) && (!args.flowTypes?.length || (node.kind === "flow" && args.flowTypes.includes(node.flowType ?? ""))));
    const edges = doc.edges.filter((edge) => visible.has(edge.source) && visible.has(edge.target) && nodes.some((node) => node.id === edge.source) && nodes.some((node) => node.id === edge.target));
    const section = args.section ?? "all";
    const result = {
      docRevision: doc.docRevision ?? 0,
      directorRevision: doc.directorRevision ?? 0,
      settings: structuredClone(doc.settings),
      ...(section === "overview" || section === "all" ? { groups: nodes.filter((node) => node.kind === "group").map((node) => nodeSummary(node)) } : {}),
      ...(section === "nodes" || section === "all" ? { nodes: nodes.map((node) => nodeSummary(node, true)) } : {}),
      ...(section === "overview" ? { nodes: nodes.map((node) => nodeSummary(node)) } : {}),
      ...(section === "edges" || section === "all" ? { edges: edges.map((edge) => structuredClone(edge)),
        ...(doc.loopLimits ? { loopLimits: structuredClone(doc.loopLimits) } : {}),
        messageLinks: (doc.messageLinks ?? []).filter(link => nodes.some(node => node.id === link.a.nodeId) && nodes.some(node => node.id === link.b.nodeId)).map(link => structuredClone(link)) } : {}),
      ...(section === "templates" || section === "all" ? { templates: structuredClone(doc.templates ?? []) } : {}),
      ...(section === "node_catalog" || section === "all" ? { catalog: compactCatalog(args.flowTypes) } : {}),
    };
    this.recordAudit({ id: crypto.randomUUID(), at: Date.now(), actorNodeId: actor.id, actorSessionId: sessionId, actorRole: "director", tool: "canvas_read_document", targetIds: nodes.map((node) => node.id), summary: `读取画布 ${section}`, ok: true });
    return result;
  }

  validate(args: { ops?: unknown[] }, sessionId: string) {
    const access = this.actorPolicy(sessionId, "validate");
    if (!access) throw new Error("只有允许画布校验的导演会话可以调用 canvas_validate");
    const result = validateDocument(this.deps.state.doc, {
      ops: args.ops as DocumentPatchOp[] | undefined,
    });
    this.recordAudit({ id: crypto.randomUUID(), at: Date.now(), actorNodeId: access.actor.id, actorSessionId: sessionId, actorRole: "director", tool: "canvas_validate", targetIds: [], summary: "校验画布", ok: true });
    return result;
  }

  present(args: z.infer<typeof presentArgs>, sessionId: string) {
    const access = this.actorPolicy(sessionId, "present");
    if (!access) throw new Error("只有允许画布导览的导演会话可以调用 canvas_present");
    const { policy } = access;
    const doc = this.deps.state.doc;
    const visible = resolveVisibleNodeIds(doc, policy);
    const nodeIds = (args.nodeIds ?? []).filter((id) => visible.has(id));
    const groupIds = (args.groupIds ?? []).filter((id) => visible.has(id) && doc.nodes.find((node) => node.id === id)?.kind === "group");
    const steps = args.steps?.map((step) => ({ ...step, nodeIds: step.nodeIds.filter((id) => visible.has(id)) }));
    const presentation: DirectorPresentation = {
      id: crypto.randomUUID(),
      ...(args.batchId ? { batchId: args.batchId } : {}),
      nodeIds,
      groupIds,
      title: args.title,
      summary: args.summary,
      ...(args.usageHint ? { usageHint: args.usageHint } : {}),
      ...(steps?.length ? { steps } : {}),
      ...(args.canTryRun !== undefined ? { canTryRun: args.canTryRun } : {}),
      ...(args.expandGroups !== undefined ? { expandGroups: args.expandGroups } : {}),
      createdAt: Date.now(),
    };
    this.deps.state.presentation = presentation;
    this.deps.publish();
    this.recordAudit({ id: crypto.randomUUID(), at: Date.now(), actorNodeId: access.actor.id, actorSessionId: sessionId, actorRole: "director", tool: "canvas_present", targetIds: [...nodeIds, ...groupIds], summary: args.summary, ok: true });
    return { presentationId: presentation.id, shown: true };
  }

  setFocus(nodeId: string, focus: DirectorFocus): void {
    const actor = this.deps.state.doc.nodes.find((node) => node.id === nodeId && node.kind === "agent" && node.canvasRole === "director");
    if (!actor) throw new Error("导演节点不存在");
    const policy = resolveEffectivePolicy(actor, this.deps.state.doc.settings.agentControl);
    const visible = resolveVisibleNodeIds(this.deps.state.doc, policy, actor.id);
    this.deps.state.directorFocus.set(nodeId, {
      ...structuredClone(focus),
      nodeIds: focus.nodeIds.filter((id) => visible.has(id)).slice(0, 40),
    });
  }

  dismissPresentation(): void {
    if (!this.deps.state.presentation) return;
    this.deps.state.presentation = null;
    this.deps.publish();
  }

  dispose(): void {
    for (const dispose of this.disposers.splice(0)) dispose();
    this.activeTurnKeys.clear();
  }

  private activeRunNodeIds(): Set<string> {
    const active = new Set<string>();
    for (const run of this.deps.state.runs) {
      if (!["running", "waiting", "paused"].includes(run.state)) continue;
      const pending = new Set(run.steps
        .filter(step => ["queued", "running", "settling", "awaiting"].includes(step.state))
        .map(step => step.nodeId));
      for (const id of pending) active.add(id);
      for (const [id, live] of this.deps.state.live) if (live.running) active.add(id);
      const queue = [...pending];
      while (queue.length) {
        const source = queue.shift()!;
        for (const edge of run.graph.edges) {
          if (edge.source !== source || edge.kind === "reference" || active.has(edge.target)) continue;
          active.add(edge.target);
          queue.push(edge.target);
        }
      }
    }
    return active;
  }

  private applyLayout(
    before: FlowspaceDocument,
    after: FlowspaceDocument,
    layout: z.infer<typeof applyArgs>["layout"],
    actor: FlowNode,
    policy: EffectiveCanvasControlPolicy,
  ): void {
    if (!layout || layout.mode === "none") return;
    if (layout.mode === "auto_new") {
      placeNewSubgraphInFreeSpace(before, after, after.nodes.filter(node => !before.nodes.some(prior => prior.id === node.id)).map(node => node.id), {
        anchorNodeIds: layout.anchorNodeIds,
        focus: this.deps.state.directorFocus.get(actor.id),
      });
      return;
    }
    if (layout.mode === "arrange_group") {
      if (!layout.groupId || !resolveVisibleNodeIds(before, policy, actor.id).has(layout.groupId)) throw new Error("排版分组超出导演作用域");
      if (!arrangeGroup(after, layout.groupId)) return;
      return;
    }
    if (policy.scope.kind !== "canvas") throw new Error("arrange_all 仅允许画布作用域");
    arrangeCanvas(after);
  }

  async applyChanges(args: z.infer<typeof applyArgs>, sessionId: string, signal?: AbortSignal, exec?: ToolRunContext) {
    const access = this.editAccess(sessionId);
    if (!access) throw new Error("只有允许增补画布的导演会话可以调用 canvas_apply_changes");
    const { actor, policy, phase } = access;
    signal?.throwIfAborted();
    const expected = args.expectedRevision;
    const before = structuredClone(this.deps.state.doc);
    if (expected > (before.docRevision ?? 0)) throw new Error("导演修订号无效，请先重新读取画布");
    const allocatedIds: string[] = [];
    const allocation = () => {
      let index = 0;
      return () => {
        const id = allocatedIds[index] ?? crypto.randomUUID();
        allocatedIds[index++] = id;
        return id;
      };
    };
    const nextDirectorRevision = (before.directorRevision ?? 0) + 1;
    const preview = applyDocumentPatch(before, args.ops, { actorNodeId: actor.id, directorRevision: nextDirectorRevision, allocateId: allocation() });
    if (phase !== "add_only" || !["arrange_group", "arrange_all"].includes(args.layout?.mode ?? "none")) {
      this.applyLayout(before, preview.document, args.layout, actor, policy);
    }
    if (args.layout?.mode === "arrange_group" || args.layout?.mode === "arrange_all") {
      const changed = preview.document.nodes.filter(node => {
        const prior = before.nodes.find(item => item.id === node.id);
        return prior && (prior.x !== node.x || prior.y !== node.y || prior.width !== node.width || prior.height !== node.height);
      }).map(node => node.id);
      preview.updatedNodeIds = [...new Set([...preview.updatedNodeIds, ...changed])];
    }
    const protectedNodeIds = new Set([
      ...before.nodes.filter((node) => node.sessionId).map((node) => node.id),
      ...this.deps.state.live.keys(),
      ...this.deps.state.runs.flatMap((run) => run.steps.map((step) => step.nodeId)),
    ]);
    const diff = classifyDocumentDiff(before, preview.document, actor, this.activeRunNodeIds(), phase);
    if (phase === "add_only" && (args.layout?.mode === "arrange_group" || args.layout?.mode === "arrange_all")) {
      diff.hardErrors.push({ severity: "error", code: "layout_scope_forbidden", message: "阶段 2 不能使用 arrange_group 或 arrange_all", path: "layout" });
      diff.errors = diff.hardErrors;
      diff.ok = false;
    }
    if (phase === "collaborate" && (args.layout?.mode === "arrange_group" || args.layout?.mode === "arrange_all")) {
      diff.approvals.push({ code: "collaborate_layout", message: "协作档重新排版已有画布需要确认", path: "layout" });
    }
    if (!diff.ok) throw new Error(diff.hardErrors.map((item) => item.message).join("；"));
    if (!preview.validation.ok) throw new Error(preview.validation.errors.map((item) => item.message).join("；"));
    if (diff.approvals.length) {
      const approvalReason = diff.approvals.map((item) => item.message).join("\n");
      if (this.deps.requestApproval) {
        const approved = await this.deps.requestApproval(sessionId, approvalReason, args.reason);
        if (!approved) throw new Error("导演增补未获用户批准");
      } else if (exec) {
        await requestToolApproval(this.deps.ctx, exec, "canvas_apply_changes", approvalReason, "导演增补未获用户批准");
      } else {
        throw new Error("导演增补需要用户批准");
      }
    }
    const approvalCodes = new Set(diff.approvals.map((approval) => `${approval.code}:${approval.path ?? ""}`));
    const approvalTargets = new Set(diff.approvals.map((approval) => approval.path ?? ""));
    const touchedNodeIds = this.collectTouchedNodeIds(args.ops, preview);
    const touchedEdgeIds = this.collectTouchedEdgeIds(args.ops, preview);
    const touchedMessageLinkIds = new Set([...preview.updatedMessageLinkIds, ...preview.deletedMessageLinkIds]);
    const messageBase = new Map(preview.beforeMessageLinks.map(link => [link.id, structuredClone(link)]));
    const layoutRevs = new Set<string>();
    const draftRevs = new Set<string>();
    for (const op of args.ops as Array<Record<string, unknown>>) {
      if (op.op !== "update_node" || typeof op.nodeId !== "string" || !op.patch || typeof op.patch !== "object") continue;
      const patch = op.patch as Record<string, unknown>;
      if (["x", "y", "width", "height"].some((key) => key in patch)) layoutRevs.add(op.nodeId);
      if ("instruction" in patch || "draft" in patch) draftRevs.add(op.nodeId);
    }
    if (args.layout?.mode === "arrange_group" || args.layout?.mode === "arrange_all") {
      for (const id of preview.updatedNodeIds) layoutRevs.add(id);
    }
    const auditId = crypto.randomUUID();
    const commit = async () => {
      signal?.throwIfAborted();
      const currentAccess = this.editAccess(sessionId);
      if (!currentAccess) throw new Error("导演权限已变更，请重新发起增补");
      const current = this.deps.state.doc;
      const currentRevision = current.docRevision ?? 0;
      if (expected > currentRevision) throw new Error("导演修订号已过期，请先重新读取画布");
      for (const id of touchedNodeIds) if ((this.deps.state.elementRevs.nodes.get(id) ?? 0) > expected) throw new Error(`节点 ${id} 已被修改，请先重新读取画布`);
      for (const id of touchedMessageLinkIds) if ((this.deps.state.elementRevs.edges.get("message:" + id) ?? 0) > expected || !this.sameValue(messageBase.get(id), this.deps.state.doc.messageLinks?.find(link => link.id === id))) throw new Error("消息线已被修改，请先重新读取画布");
      for (const id of touchedEdgeIds) if ((this.deps.state.elementRevs.edges.get(id) ?? 0) > expected) throw new Error(`连线 ${id} 已被修改，请先重新读取画布`);
      for (const id of layoutRevs) if ((this.deps.state.layoutRevs.get(id) ?? 0) > expected) throw new Error(`节点 ${id} 的布局已被修改，请先重新读取画布`);
      for (const id of draftRevs) if ((this.deps.state.draftRevs.get(id) ?? 0) > expected) throw new Error(`节点 ${id} 的草稿已被修改，请先重新读取画布`);

      const resultRevision = (current.directorRevision ?? 0) + 1;
      const freshPreview = applyDocumentPatch(current, args.ops, { actorNodeId: currentAccess.actor.id, directorRevision: resultRevision, allocateId: allocation() });
       if (currentAccess.phase !== "add_only" || !["arrange_group", "arrange_all"].includes(args.layout?.mode ?? "none")) {
         this.applyLayout(current, freshPreview.document, args.layout, currentAccess.actor, currentAccess.policy);
       }
      if (args.layout?.mode === "arrange_group" || args.layout?.mode === "arrange_all") {
        const changed = freshPreview.document.nodes.filter(node => {
          const prior = current.nodes.find(item => item.id === node.id);
          return prior && (prior.x !== node.x || prior.y !== node.y || prior.width !== node.width || prior.height !== node.height);
        }).map(node => node.id);
        freshPreview.updatedNodeIds = [...new Set([...freshPreview.updatedNodeIds, ...changed])];
      }
      const freshProtectedNodeIds = new Set([
        ...current.nodes.filter((node) => node.sessionId).map((node) => node.id),
        ...this.deps.state.live.keys(),
        ...this.deps.state.runs.flatMap((run) => run.steps.map((step) => step.nodeId)),
      ]);
      const recheckDiff = classifyDocumentDiff(current, freshPreview.document, currentAccess.actor, this.activeRunNodeIds(), currentAccess.phase);
       if (currentAccess.phase === "add_only" && (args.layout?.mode === "arrange_group" || args.layout?.mode === "arrange_all")) {
         recheckDiff.hardErrors.push({ severity: "error", code: "layout_scope_forbidden", message: "阶段 2 不能使用 arrange_group 或 arrange_all", path: "layout" });
         recheckDiff.errors = recheckDiff.hardErrors;
         recheckDiff.ok = false;
       }
      if (currentAccess.phase === "collaborate" && (args.layout?.mode === "arrange_group" || args.layout?.mode === "arrange_all")) {
        recheckDiff.approvals.push({ code: "collaborate_layout", message: "协作档重新排版已有画布需要确认", path: "layout" });
      }
      if (!recheckDiff.ok || !freshPreview.validation.ok) throw new Error([...recheckDiff.hardErrors.map((item) => item.message), ...freshPreview.validation.errors.map((item) => item.message)].join("；"));
      const freshApprovalCodes = new Set(recheckDiff.approvals.map((approval) => `${approval.code}:${approval.path ?? ""}`));
      const freshApprovalTargets = new Set(recheckDiff.approvals.map((approval) => approval.path ?? ""));
      for (const approval of freshApprovalCodes) if (!approvalCodes.has(approval)) throw new Error("审批等待期间文档安全边界发生变化，已拒绝提交");
      for (const target of freshApprovalTargets) if (target && !approvalTargets.has(target)) throw new Error("审批等待期间出现未覆盖的新审批目标，已拒绝提交");

      const result = structuredClone(freshPreview.document);
      result.nodes = result.nodes.map((node) => (
        freshPreview.createdNodeIds.includes(node.id) || freshPreview.updatedNodeIds.includes(node.id)
          ? { ...node, directorRevision: resultRevision }
          : node
      ));
      result.edges = result.edges.map((edge) => (
        freshPreview.createdEdgeIds.includes(edge.id) || freshPreview.updatedEdgeIds.includes(edge.id)
          ? { ...edge, directorRevision: resultRevision }
          : edge
      ));
      if (result.messageLinks) result.messageLinks = result.messageLinks.map(link =>
        freshPreview.createdMessageLinkIds.includes(link.id) || freshPreview.updatedMessageLinkIds.includes(link.id) ? { ...link, directorRevision: resultRevision } : link);
      result.directorRevision = resultRevision;
      const batchId = crypto.randomUUID();
      const turnKey = this.turnKeyFor(sessionId, args.turnKey, exec);
      const batch = {
        id: batchId, at: Date.now(), actorNodeId: actor.id, actorSessionId: sessionId,
        kind: "apply" as const, turnKey, baseDocRevision: current.docRevision ?? 0,
        resultDirectorRevision: resultRevision, summary: args.summary, reason: args.reason,
        opsCount: args.ops.length, createdNodeIds: freshPreview.createdNodeIds, updatedNodeIds: freshPreview.updatedNodeIds,
        deletedNodeIds: freshPreview.deletedNodeIds, createdEdgeIds: freshPreview.createdEdgeIds, updatedEdgeIds: freshPreview.updatedEdgeIds,
        createdMessageLinkIds: freshPreview.createdMessageLinkIds, updatedMessageLinkIds: freshPreview.updatedMessageLinkIds, deletedMessageLinkIds: freshPreview.deletedMessageLinkIds,
        beforeMessageLinks: structuredClone(current.messageLinks ?? []), afterMessageLinks: structuredClone(result.messageLinks ?? []),
        deletedEdgeIds: freshPreview.deletedEdgeIds, beforeNodes: structuredClone(current.nodes), beforeEdges: structuredClone(current.edges),
        afterNodes: structuredClone(result.nodes), afterEdges: structuredClone(result.edges),
        elementStatuses: Object.fromEntries([...freshPreview.createdNodeIds, ...freshPreview.updatedNodeIds, ...freshPreview.deletedNodeIds, ...freshPreview.createdEdgeIds, ...freshPreview.updatedEdgeIds, ...freshPreview.deletedEdgeIds, ...freshPreview.createdMessageLinkIds, ...freshPreview.updatedMessageLinkIds, ...freshPreview.deletedMessageLinkIds].map((id) => [id, "applied" as const])),
      };
      const audit = {
        id: auditId, at: Date.now(), actorNodeId: actor.id, actorSessionId: sessionId,
        actorRole: "director" as const, tool: "canvas_apply_changes", targetIds: [...freshPreview.createdNodeIds, ...freshPreview.updatedNodeIds, ...freshPreview.createdEdgeIds, ...freshPreview.updatedEdgeIds, ...freshPreview.deletedNodeIds, ...freshPreview.deletedEdgeIds, ...freshPreview.createdMessageLinkIds, ...freshPreview.updatedMessageLinkIds, ...freshPreview.deletedMessageLinkIds],
        summary: args.summary, approved: recheckDiff.approvals.length ? true : undefined, ok: true,
      };
      this.deps.state.directorBatches.push(batch);
      appendControlAudit(this.deps.state, audit);
      let saved: FlowspaceDocument;
      try {
        saved = this.deps.saveDocument ? await this.deps.saveDocument(result) : structuredClone(result);
      } catch (error) {
        this.deps.state.doc = current;
        this.deps.state.directorBatches = this.deps.state.directorBatches.filter((item) => item.id !== batchId);
        this.deps.state.controlAudit = this.deps.state.controlAudit.filter((entry) => entry.id !== auditId);
        throw error;
      }
      this.deps.state.doc = saved;
      this.deps.publish();
      return { batchId, turnKey, baseDocRevision: current.docRevision ?? 0, resultDocRevision: saved.docRevision ?? 0, resultDirectorRevision: saved.directorRevision ?? resultRevision, idMap: freshPreview.idMap, createdNodeIds: freshPreview.createdNodeIds, updatedNodeIds: freshPreview.updatedNodeIds, deletedNodeIds: freshPreview.deletedNodeIds, createdEdgeIds: freshPreview.createdEdgeIds, deletedEdgeIds: freshPreview.deletedEdgeIds, createdMessageLinkIds: freshPreview.createdMessageLinkIds, updatedMessageLinkIds: freshPreview.updatedMessageLinkIds, deletedMessageLinkIds: freshPreview.deletedMessageLinkIds, validation: freshPreview.validation };
    };
    return this.deps.transact ? this.deps.transact(commit) : commit();
  }

  private hasRunStep(nodeId: string): boolean {
    return this.deps.state.runs.some((run) => run.steps.some((step) => step.nodeId === nodeId));
  }

  private sameValue(a: unknown, b: unknown): boolean {
    return JSON.stringify(a) === JSON.stringify(b);
  }

  private applyRevertToDocument(
    batch: import("../types.ts").DirectorBatch,
    next: FlowspaceDocument,
    skipped: Set<string>,
  ): Set<string> {
    const changed = new Set<string>();
    const afterNodeById = new Map(batch.afterNodes.map((node) => [node.id, node]));
    const beforeNodeById = new Map(batch.beforeNodes.map((node) => [node.id, node]));
    const afterEdgeById = new Map(batch.afterEdges.map((edge) => [edge.id, edge]));
    const beforeEdgeById = new Map(batch.beforeEdges.map((edge) => [edge.id, edge]));
    const nodeById = (id: string) => next.nodes.find((node) => node.id === id);
    const edgeById = (id: string) => next.edges.find((edge) => edge.id === id);
    const skip = (id: string) => { skipped.add(id); };
    const beforeLinks = new Map((batch.beforeMessageLinks ?? []).map(link => [link.id, link]));
    const afterLinks = new Map((batch.afterMessageLinks ?? []).map(link => [link.id, link]));

    // Restore nodes before their old connections. Created nodes stay until every
    // owned connection has been considered, so a user's later reuse can retain them.
    const restoreNodes = new Map<string, FlowNode>();
    for (const id of batch.updatedNodeIds) {
      if (batch.elementStatuses[id] !== "applied") { if (batch.elementStatuses[id]) skip(id); continue; }
      const current = nodeById(id);
      const before = beforeNodeById.get(id);
      const after = afterNodeById.get(id);
      if (!current || !before || !after || !this.sameValue(current, after) || current.sessionId || this.hasRunStep(id) || this.deps.state.live.has(id)) { skip(id); continue; }
      restoreNodes.set(id, before);
    }
    for (const id of batch.deletedNodeIds) {
      if (batch.elementStatuses[id] !== "applied") { if (batch.elementStatuses[id]) skip(id); continue; }
      const before = beforeNodeById.get(id);
      if (!before || afterNodeById.has(id)) { skip(id); continue; }
      if (nodeById(id)) { skip(id); continue; }
      if (before.sessionId || this.hasRunStep(id) || this.deps.state.live.has(id)) { skip(id); continue; }
      restoreNodes.set(id, before);
    }
    let unresolvedParent = true;
    while (unresolvedParent) {
      unresolvedParent = false;
      for (const [id, before] of restoreNodes) if (before.parentId &&
        (restoreNodes.get(before.parentId) ?? nodeById(before.parentId))?.kind !== "group") {
        restoreNodes.delete(id); skip(id); unresolvedParent = true;
      }
    }
    for (const [id, before] of restoreNodes) {
      if (nodeById(id)) next.nodes = next.nodes.map(node => node.id === id ? structuredClone(before) : node);
      else next.nodes.push(structuredClone(before));
      changed.add(id);
    }
    for (const id of batch.createdEdgeIds) {
      if (batch.elementStatuses[id] !== "applied") { if (batch.elementStatuses[id]) skip(id); continue; }
      const current = edgeById(id);
      const after = afterEdgeById.get(id);
      if (!current) continue;
      if (beforeEdgeById.has(id) || !after || !this.sameValue(current, after)) { skip(id); continue; }
      next.edges = next.edges.filter((edge) => edge.id !== id);
      changed.add(id);
    }
    for (const id of batch.updatedEdgeIds) {
      if (batch.elementStatuses[id] !== "applied") { if (batch.elementStatuses[id]) skip(id); continue; }
      const current = edgeById(id);
      const before = beforeEdgeById.get(id);
      const after = afterEdgeById.get(id);
      if (!current || !before || !after || !this.sameValue(current, after) || !nodeById(before.source) || !nodeById(before.target)) { skip(id); continue; }
      next.edges = next.edges.map((edge) => edge.id === id ? structuredClone(before) : edge);
      changed.add(id);
    }
    for (const id of batch.deletedEdgeIds) {
      if (batch.elementStatuses[id] !== "applied") { if (batch.elementStatuses[id]) skip(id); continue; }
      const before = beforeEdgeById.get(id);
      if (!before || afterEdgeById.has(id) || !nodeById(before.source) || !nodeById(before.target)) { skip(id); continue; }
      if (edgeById(id)) { skip(id); continue; }
      next.edges.push(structuredClone(before));
      changed.add(id);
    }
    const createdLinks = new Set(batch.createdMessageLinkIds ?? []);
    const updatedLinks = new Set(batch.updatedMessageLinkIds ?? []);
    for (const id of [...createdLinks, ...updatedLinks, ...batch.deletedMessageLinkIds ?? []]) {
      if (batch.elementStatuses[id] !== "applied") { if (batch.elementStatuses[id]) skip(id); continue; }
      const current = next.messageLinks?.find(link => link.id === id), before = beforeLinks.get(id), after = afterLinks.get(id);
      const validDelta = createdLinks.has(id) ? !before && !!after
        : updatedLinks.has(id) ? !!before && !!after : !!before && !after;
      if (!validDelta || !this.sameValue(current, after) || before && (!nodeById(before.a.nodeId) || !nodeById(before.b.nodeId))) { skip(id); continue; }
      next.messageLinks = (next.messageLinks ?? []).filter(link => link.id !== id);
      if (before) next.messageLinks.push(structuredClone(before));
      changed.add(id);
    }
    const removableNodes = new Set<string>();
    for (const id of batch.createdNodeIds) {
      if (batch.elementStatuses[id] !== "applied") { if (batch.elementStatuses[id]) skip(id); continue; }
      const current = nodeById(id), after = afterNodeById.get(id);
      if (!current) continue;
      if (beforeNodeById.has(id) || !after || !this.sameValue(current, after) || current.sessionId || this.hasRunStep(id) || this.deps.state.live.has(id)) { skip(id); continue; }
      const reused = next.edges.some(edge => edge.source === id || edge.target === id) ||
        next.messageLinks?.some(link => link.a.nodeId === id || link.b.nodeId === id);
      if (reused) { skip(id); continue; }
      removableNodes.add(id);
    }
    // A group is retained if any retained child still needs it. Propagate through
    // nested groups before removing the eligible set, independent of batch order.
    let retainedParent = true;
    while (retainedParent) {
      retainedParent = false;
      for (const node of next.nodes) if (node.parentId && removableNodes.has(node.parentId) && !removableNodes.has(node.id)) {
        removableNodes.delete(node.parentId); skip(node.parentId); retainedParent = true;
      }
    }
    next.nodes = next.nodes.filter(node => !removableNodes.has(node.id));
    for (const id of removableNodes) changed.add(id);
    return changed;
  }

  private buildRevertBatch(
    source: import("../types.ts").DirectorBatch,
    before: FlowspaceDocument,
    after: FlowspaceDocument,
    revision: number,
    summary: string,
  ) {
    const beforeNodes = new Map(before.nodes.map((node) => [node.id, node]));
    const afterNodes = new Map(after.nodes.map((node) => [node.id, node]));
    const beforeEdges = new Map(before.edges.map((edge) => [edge.id, edge]));
    const afterEdges = new Map(after.edges.map((edge) => [edge.id, edge]));
    const createdNodeIds = [...afterNodes.keys()].filter((id) => !beforeNodes.has(id));
    const updatedNodeIds = [...afterNodes.keys()].filter((id) => beforeNodes.has(id) && !this.sameValue(beforeNodes.get(id), afterNodes.get(id)));
    const deletedNodeIds = [...beforeNodes.keys()].filter((id) => !afterNodes.has(id));
    const createdEdgeIds = [...afterEdges.keys()].filter((id) => !beforeEdges.has(id));
    const updatedEdgeIds = [...afterEdges.keys()].filter((id) => beforeEdges.has(id) && !this.sameValue(beforeEdges.get(id), afterEdges.get(id)));
    const deletedEdgeIds = [...beforeEdges.keys()].filter((id) => !afterEdges.has(id));
    const beforeLinks = new Map((before.messageLinks ?? []).map(link => [link.id, link]));
    const afterLinks = new Map((after.messageLinks ?? []).map(link => [link.id, link]));
    const createdMessageLinkIds = [...afterLinks.keys()].filter(id => !beforeLinks.has(id));
    const updatedMessageLinkIds = [...afterLinks.keys()].filter(id => beforeLinks.has(id) && !this.sameValue(beforeLinks.get(id), afterLinks.get(id)));
    const deletedMessageLinkIds = [...beforeLinks.keys()].filter(id => !afterLinks.has(id));
    const ids = [...createdNodeIds, ...updatedNodeIds, ...deletedNodeIds, ...createdEdgeIds, ...updatedEdgeIds, ...deletedEdgeIds, ...createdMessageLinkIds, ...updatedMessageLinkIds, ...deletedMessageLinkIds];
    return {
      id: crypto.randomUUID(), at: Date.now(), actorNodeId: source.actorNodeId, actorSessionId: source.actorSessionId,
      kind: "revert" as const, revertOf: source.id, turnKey: source.turnKey, baseDocRevision: before.docRevision ?? 0,
      resultDirectorRevision: revision, summary, opsCount: ids.length,
      revertedAt: Date.now(), revertedBy: source.actorNodeId,
      createdNodeIds, updatedNodeIds, deletedNodeIds, createdEdgeIds, updatedEdgeIds, deletedEdgeIds,
      createdMessageLinkIds, updatedMessageLinkIds, deletedMessageLinkIds, beforeMessageLinks: before.messageLinks, afterMessageLinks: after.messageLinks,
      beforeNodes: before.nodes, beforeEdges: before.edges, afterNodes: after.nodes, afterEdges: after.edges,
      elementStatuses: Object.fromEntries(ids.map((id) => [id, "applied" as const])),
    };
  }

  private async revertBatchInternal(batchId: string) {
    const batch = this.deps.state.directorBatches.find((item) => item.id === batchId && item.kind === "apply");
    if (!batch) throw new Error("导演批次不存在");
    const before = structuredClone(this.deps.state.doc);
    const next = structuredClone(before);
    const skipped = new Set<string>();
    const changed = this.applyRevertToDocument(batch, next, skipped);
    if (!changed.size) return { batchId, revertedIds: [], skippedIds: [...skipped] };
    const revision = (before.directorRevision ?? 0) + 1;
    for (const node of next.nodes) if (changed.has(node.id)) node.directorRevision = revision;
    for (const edge of next.edges) if (changed.has(edge.id)) edge.directorRevision = revision;
    for (const link of next.messageLinks ?? []) if (changed.has(link.id)) link.directorRevision = revision;
    next.directorRevision = revision;
    const revertBatch = this.buildRevertBatch(batch, before, next, revision, `撤回 ${batch.summary}`);
    const statusBefore = { ...batch.elementStatuses };
    for (const id of changed) if (batch.elementStatuses[id] === "applied") batch.elementStatuses[id] = "reverted";
    const auditId = crypto.randomUUID();
    this.deps.state.directorBatches.push(revertBatch);
    appendControlAudit(this.deps.state, { id: auditId, at: Date.now(), actorNodeId: batch.actorNodeId, actorSessionId: batch.actorSessionId, actorRole: "director", tool: "revertDirectorBatch", targetIds: [...changed], summary: revertBatch.summary, ok: true });
    try {
      const saved = this.deps.saveDocument ? await this.deps.saveDocument(next) : structuredClone(next);
      this.deps.state.doc = saved;
      this.deps.publish();
      return { batchId, revertedIds: [...changed], skippedIds: [...skipped] };
    } catch (error) {
      this.deps.state.doc = before;
      batch.elementStatuses = statusBefore;
      this.deps.state.directorBatches = this.deps.state.directorBatches.filter((item) => item.id !== revertBatch.id);
      this.deps.state.controlAudit = this.deps.state.controlAudit.filter((entry) => entry.id !== auditId);
      throw error;
    }
  }

  async revertDirectorBatch(batchId: string) {
    const task = () => this.revertBatchInternal(batchId);
    return this.deps.transact ? this.deps.transact(task) : task();
  }

  private async revertTurnInternal(turnKey: string) {
    const batches = this.deps.state.directorBatches
      .filter((batch) => batch.kind === "apply" && batch.turnKey === turnKey && Object.values(batch.elementStatuses).some((status) => status === "applied"))
      .toReversed();
    if (!batches.length) return { turnKey, revertedIds: [], skippedIds: [] };
    const before = structuredClone(this.deps.state.doc);
    const next = structuredClone(before);
    const skipped = new Set<string>();
    const changed = new Set<string>();
    const statusBefore = new Map(batches.map((batch) => [batch.id, { ...batch.elementStatuses }]));
    for (const batch of batches) for (const id of this.applyRevertToDocument(batch, next, skipped)) {
      changed.add(id);
      if (batch.elementStatuses[id] === "applied") batch.elementStatuses[id] = "reverted";
    }
    if (!changed.size) return { turnKey, revertedIds: [], skippedIds: [...skipped] };
    const revision = (before.directorRevision ?? 0) + 1;
    for (const node of next.nodes) if (changed.has(node.id)) node.directorRevision = revision;
    for (const edge of next.edges) if (changed.has(edge.id)) edge.directorRevision = revision;
    for (const link of next.messageLinks ?? []) if (changed.has(link.id)) link.directorRevision = revision;
    next.directorRevision = revision;
    const source = batches[0];
    const revertBatch = this.buildRevertBatch(source, before, next, revision, `撤回本轮：${source.summary}`);
    const auditId = crypto.randomUUID();
    this.deps.state.directorBatches.push(revertBatch);
    appendControlAudit(this.deps.state, { id: auditId, at: Date.now(), actorNodeId: source.actorNodeId, actorSessionId: source.actorSessionId, actorRole: "director", tool: "revertDirectorTurn", targetIds: [...changed], summary: revertBatch.summary, ok: true });
    try {
      const saved = this.deps.saveDocument ? await this.deps.saveDocument(next) : structuredClone(next);
      this.deps.state.doc = saved;
      this.deps.publish();
      return { turnKey, revertedIds: [...changed], skippedIds: [...skipped] };
    } catch (error) {
      this.deps.state.doc = before;
      for (const batch of batches) batch.elementStatuses = statusBefore.get(batch.id)!;
      this.deps.state.directorBatches = this.deps.state.directorBatches.filter((item) => item.id !== revertBatch.id);
      this.deps.state.controlAudit = this.deps.state.controlAudit.filter((entry) => entry.id !== auditId);
      throw error;
    }
  }

  async revertDirectorTurn(turnKey: string) {
    const task = () => this.revertTurnInternal(turnKey);
    return this.deps.transact ? this.deps.transact(task) : task();
  }
}
