import { scriptType } from "../core/nodes/script.ts";
import type { Context } from "@deepseek-ai/cordis";
import type { KvTable } from "@deepseek-ai/dsh-storage-domain";
import type { ToolExecution } from "@deepseek-ai/dsh-tools";
import { z } from "zod";
import { containerPermission } from "../core/containers.ts";
import { expandAgentReferences } from "../core/agentSlots.ts";
import { DEFAULT_LIST_LIMIT } from "../core/content.ts";
import { inheritTaint, isUntrusted } from "../core/untrusted.ts";
import { isAgentToolNode } from "../core/nodes/policy.ts";
import { isOperation } from "../core/nodes/operations.ts";
import { mergePrimaryInputs, snapshotWithContent, withSnapshotMeta } from "../core/nodes/input.ts";
import {
  VARIABLE_OPERATIONS, assignmentConfig, variableContent,
  variableNode, variableTemplate, variableValue, type VariableDefinition, type VariableOperation,
} from "../core/nodes/variables.ts";
import type { NodeExecutor } from "../core/nodes/types.ts";
import type { Scheduler } from "../core/scheduler.ts";
import type { VariableAccess } from "../core/schedulerTypes.ts";
import type { ContextSnapshot, FlowNode, FlowspaceDocument, FlowspaceRun, JsonObject, JsonValue, RunStep, VariableRecord } from "../types.ts";
import { variableRecordSchema } from "./storage.ts";
import { approveWrite, jsonToolOutput, zodToolSchema } from "./toolPrimitives.ts";

export { variableRecordSchema };
const humanWrite = z.strictObject({ id: z.string(), runId: z.string().optional(), lane: z.string().optional(),
  expectedVersion: z.number().int().nonnegative(), value: z.json().optional() });
type VariableOwner = { runId?: string; lane?: string; stepId?: string; writer: string; writeId?: string; taint?: "untrusted" };
type ScopeContext = { runId?: string; lane?: string };
const laneKey = (step?: RunStep) => step?.fanoutId && step.itemKey ? JSON.stringify([step.fanoutId, step.itemKey]) : undefined;

function applyOperation(current: VariableRecord, operation: VariableOperation, input: JsonValue): JsonValue {
  if (operation === "set") return variableValue(current.type, input);
  if (operation === "append" && current.type === "list") {
    const addition = Array.isArray(input) ? input : [input];
    return [...current.value as JsonValue[], ...addition];
  }
  if ((operation === "increment" || operation === "decrement") && current.type === "number") {
    const delta = variableValue("number", input) as number;
    return variableValue("number", (current.value as number) + delta * (operation === "increment" ? 1 : -1));
  }
  if (operation === "merge" && current.type === "record")
    return { ...current.value as JsonObject, ...variableValue("record", input) as JsonObject };
  throw new Error("此操作与变量类型不匹配");
}

export class VariableStore {
  constructor(
    private readonly table: KvTable<string, VariableRecord>,
    private readonly document: () => FlowspaceDocument,
    private readonly runs: () => FlowspaceRun[],
    private readonly publish: () => void,
    private readonly onWrite: (value: VariableRecord) => void,
    private readonly isTaintedSession: (sessionId: string) => boolean = () => false,
  ) {}

  private definitions(runId?: string) {
    return (runId ? this.runs().find(run => run.id === runId)?.graph.nodes ?? [] : this.document().nodes)
      .filter(node => node.flowType === variableNode.flowType);
  }

  private definition(node: FlowNode) {
    return (node.config ?? variableNode.defaultConfig) as VariableDefinition;
  }

  private mounts(sessionId: string) {
    const doc = this.document();
    const target = doc.nodes.find(node => node.kind === "agent" && node.sessionId === sessionId);
    if (!target) return [];
    return expandAgentReferences(doc, target.id).flatMap(({ source: node, edge }) =>
      node.flowType === variableNode.flowType && containerPermission(node, edge) === "edit" ? [{ node, edge }] : []);
  }

  handlesToolApproval(exec: ToolExecution): boolean {
    if (exec.name !== "var_set" || !exec.agent || !exec.arguments || typeof exec.arguments !== "object") return false;
    const edgeId = (exec.arguments as { edgeId?: unknown }).edgeId;
    return typeof edgeId === "string" && this.mounts(exec.agent.id).some(mount => mount.edge.id === edgeId);
  }

  private named(name: string, runId?: string) {
    const node = this.definitions(runId).find(node => this.definition(node).name === name);
    if (!node) throw new Error(`变量不存在：${name}`);
    return node;
  }

  private resolve(node: FlowNode, context: ScopeContext, strict: boolean): VariableRecord {
    const { name, scope, type, initial } = this.definition(node);
    const runId = scope !== "canvas" ? context.runId : undefined;
    const lane = scope === "lane" ? context.lane : undefined;
    if (strict && scope !== "canvas" && (!runId || (scope === "lane" && !lane)))
      throw new Error(`请选择「${name}」的运行或泳道`);
    const key = JSON.stringify([this.document().id, node.id, type, scope, runId, lane]);
    return inheritTaint({ id: node.id, key, scope, type, version: 0, value: variableValue(type, initial), history: [],
      ...this.table.get(key), name, ...(runId ? { runId } : {}), ...(lane ? { lane } : {}) }, node);
  }

  list() {
    const records = [...this.table.entries()].map(([, value]) => value);
    const defined = this.definitions();
    return [
      ...defined.map(node => this.resolve(node, {}, false)),
      ...records.filter(record => record.runId),
    ];
  }

  read(node: FlowNode, context: ScopeContext) {
    return this.resolve(node, context, false);
  }

  private async write(node: FlowNode, operation: VariableOperation, value: JsonValue, owner: VariableOwner, expectedVersion?: number) {
    const current = this.resolve(node, owner, true);
    if (owner.writeId && current.history.some(write => write.id === owner.writeId)) return current;
    if (expectedVersion !== undefined && expectedVersion !== current.version)
      throw new Error(`变量版本冲突。当前版本 v${current.version}。`);
    let next = applyOperation(current, operation, value);
    if (Array.isArray(next)) next = next.slice(0, this.document().settings.listLimit ?? DEFAULT_LIST_LIMIT);
    const version = current.version + 1;
    const taint = isUntrusted(current) || isUntrusted(owner) || this.isTaintedSession(owner.writer) ? "untrusted" as const : undefined;
    const history = current.history.concat({
      id: owner.writeId ?? crypto.randomUUID(), at: Date.now(), writer: owner.writer,
      from: current.value, to: next, version, runId: owner.runId, stepId: owner.stepId,
      ...(current.taint ? { fromTaint: current.taint } : {}), ...(taint ? { taint, toTaint: taint } : {}),
    });
    const result = { ...current, value: next, version, history, ...(taint ? { taint } : {}) };
    await this.table.put(result.key, result);
    this.publish();
    this.onWrite(result);
    return result;
  }

  packRead(name: string, runId?: string, lane?: string): JsonValue {
    return this.resolve(this.named(name, runId), { runId, lane }, false).value;
  }

  packReadWithTaint(name: string, runId?: string, lane?: string): { value: JsonValue; taint?: "untrusted" } {
    const record = this.resolve(this.named(name, runId), { runId, lane }, false);
    return { value: record.value, ...(record.taint ? { taint: record.taint } : {}) };
  }

  async packWrite(name: string, operation: VariableOperation, value: JsonValue, runId?: string, lane?: string, writer = "节点包", taint?: "untrusted"): Promise<JsonValue> {
    return (await this.write(this.named(name, runId), operation, value, { runId, lane, writer, taint })).value;
  }

  async manualWrite(input: unknown) {
    const { id, runId, lane, value, expectedVersion } = humanWrite.parse(input);
    const node = this.definitions(runId).find(node => node.id === id);
    if (!node) throw new Error("变量已移除");
    await this.write(node, "set", value === undefined ? this.definition(node).initial : value,
      { runId, lane, writer: "用户" }, expectedVersion);
  }

  reference(node: FlowNode, run?: FlowspaceRun, step?: RunStep): ContextSnapshot {
    const result = this.resolve(node, { runId: run?.id, lane: laneKey(step) }, false);
    return {
      ...inheritTaint(snapshotWithContent(node, variableContent(result.type, result.value, run?.listLimit ?? DEFAULT_LIST_LIMIT)), result),
      referenceKind: "variable", version: String(result.version), title: `${result.name} · v${result.version}`,
    };
  }

  /** Fills in the variables a text quotes, as one step sees them, and keeps the records it read. */
  private template(run?: FlowspaceRun, step?: RunStep) {
    const values = new Map<string, VariableRecord>();
    const fill = (text: string, onRead?: (record: VariableRecord) => void) => text.replace(variableTemplate, (_whole, name: string) => {
      const record = values.get(name) ?? this.resolve(this.named(name, run?.id), { runId: run?.id, lane: laneKey(step) }, false);
      values.set(name, record);
      onRead?.(record);
      return typeof record.value === "string" ? record.value : JSON.stringify(record.value);
    });
    return { values, fill };
  }

  expand(text: string, run?: FlowspaceRun, step?: RunStep): { text: string; taint?: "untrusted" } {
    const { values, fill } = this.template(run, step);
    const filled = fill(text);
    return { text: filled, ...(isUntrusted([...values.values()]) ? { taint: "untrusted" as const } : {}) };
  }

  /** The variables one step of a run sees. */
  scoped(run: FlowspaceRun, step: RunStep): VariableAccess {
    return { reference: node => this.reference(node, run, step), expand: text => this.expand(text, run, step) };
  }

  prepare(node: FlowNode, task: string, run?: FlowspaceRun, step?: RunStep) {
    const { values, fill } = this.template(run, step);
    let taint: "untrusted" | undefined;
    const replace = (text: string, field?: string) => fill(text, record => {
      if (!isUntrusted(record)) return;
      if (isOperation(node.flowType) && (field === "program" || field === "action"))
        throw new Error("不可信变量不得决定程序名或 Git 操作类型");
      taint = "untrusted";
    });
    const visit = (value: JsonValue, field?: string): JsonValue => {
      if (typeof value === "string") return field === "source" ? value : replace(value, field);
      if (Array.isArray(value)) return value.map(entry => visit(entry));
      if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, item]) =>
        [name, visit(item!, name)]));
      return value;
    };
    const resolvedTask = replace(task);
    const expanded = node.flowType === scriptType ? node.config : node.config ? visit(node.config) as JsonObject : undefined;
    const config = isAgentToolNode(node) ? node.config : expanded;
    if (node.breakpoint || run?.singleStep || run?.budget || node.budget) {
      for (const definition of this.definitions(run?.id)) {
        const record = this.resolve(definition, { runId: run?.id, lane: laneKey(step) }, false);
        if (!values.has(record.name)) values.set(record.name, record);
      }
    }
    const variables = [...values.values()].map(({ history, ...record }) => record);
    if (taint && step) step.taint = taint;
    return { resolvedTask, config, variables, ...(taint ? { taint } : {}) };
  }

  assign: NodeExecutor = async (node, step, signal, options) => {
    const config = assignmentConfig.parse(node.config);
    const variable = this.named(config.name, options?.runId);
    const input = await mergePrimaryInputs(node, step);
    const hasInput = step.sources.some((_source, index) => !step.sourcePorts || step.sourcePorts[index] === "in");
    let value = config.inputValue && hasInput ? input.content?.value ?? input.text : config.value;
    if (config.inputValue && hasInput && input.content?.dataType === "list") value = input.content.items!.map(item => item.value ?? null);
    signal.throwIfAborted();
    const result = await this.write(variable, config.operation, value,
      { runId: options?.runId, lane: laneKey(step), stepId: step.id, writer: node.title, writeId: step.id,
        ...(isUntrusted(step) || isUntrusted(input) ? { taint: "untrusted" as const } : {}) });
    const source = inheritTaint(snapshotWithContent(node, variableContent(result.type, result.value, options?.listLimit ?? DEFAULT_LIST_LIMIT)), result);
    return { route: "out", output: source.text, source: { ...withSnapshotMeta(source, {
      ...(input.meta?.mergedCount ? { mergedCount: input.meta.mergedCount } : {}), route: "out",
    }), version: String(result.version) } };
  };

  deliver(node: FlowNode, run: FlowspaceRun, step: RunStep | undefined, edgeId: string, tokenId: string, source: ContextSnapshot) {
    const value = source.content?.dataType === "list" ? source.content.items!.map(item => item.value ?? null) : source.content?.value ?? source.text;
    return this.write(node, "set", value, { runId: run.id, lane: laneKey(step), stepId: step?.id,
      writer: step?.sessionId ?? source.title, writeId: JSON.stringify([run.id, step?.id, edgeId, tokenId]),
      ...(isUntrusted(source) ? { taint: "untrusted" as const } : {}) });
  }

  recordAccumulator(run: FlowspaceRun, step: RunStep, node: FlowNode, source: ContextSnapshot) {
    const value = source.content?.items?.map(item => item.value ?? item.spill?.preview ?? null) ?? [];
    const variable = { ...node, config: { name: node.title, scope: "run", type: "list", initial: "[]" } };
    return this.write(variable, "set", value, { runId: run.id, stepId: step.id, writer: node.title, writeId: step.id,
      ...(isUntrusted(source) ? { taint: "untrusted" as const } : {}) });
  }

  registerTools(ctx: Context, scheduler: Scheduler) {
    const mounts = (sessionId: string) => this.mounts(sessionId);
    const select = (sessionId: string, edgeId: string) => {
      const found = mounts(sessionId).find(item => item.edge.id === edgeId);
      if (!found) throw new Error("会话没有此变量的写入授权");
      return found;
    };
    const when = ({ agent }: { agent: { id: string } }) => mounts(agent.id).length > 0;
    const get = z.strictObject({ edgeId: z.string().optional() });
    const set = z.strictObject({ edgeId: z.string(), expectedVersion: z.number().int().nonnegative().optional(),
      operation: z.enum(VARIABLE_OPERATIONS).default("set"), value: z.json() });
    ctx.tools.register({
      name: "var_get", description: "List writable variables or get a variable's current value and version by its reference edge ID.",
      parameters: zodToolSchema(get), output: jsonToolOutput,
      execute: async (raw, exec) => {
        const args = get.parse(raw);
        const id = exec.agent!.id;
        const owner = scheduler.activeSessionStep(id);
        if (!args.edgeId) return { references: mounts(id).map(({ node, edge }) => ({ id: edge.id, name: this.definition(node).name })) };
        const result = this.read(select(id, args.edgeId).node, { runId: owner?.run.id, lane: laneKey(owner?.step) });
        return { value: result.value, version: result.version, ...(result.taint ? { taint: result.taint } : {}) };
      },
    }, { when });
    ctx.tools.register({
      name: "var_set", description: "Set, append, increment, decrement or merge a mounted variable. Use var_get for its current version.",
      parameters: { type: "object", additionalProperties: false, required: ["edgeId", "value"], properties: {
        edgeId: { type: "string" }, expectedVersion: { type: "integer", minimum: 0 },
        operation: { type: "string", enum: [...VARIABLE_OPERATIONS] }, value: {},
      } }, output: jsonToolOutput,
      execute: async (raw, exec) => {
        const args = set.parse(raw);
        const id = exec.agent!.id;
        const before = select(id, args.edgeId);
        const beforeDef = structuredClone(this.definition(before.node));
        if (this.isTaintedSession(id) || before.edge.ask) await approveWrite(ctx, exec, "var_set", before.node.title, "变量修改未获批准");
        return scheduler.transact(async () => {
          exec.signal.throwIfAborted();
          const current = select(id, args.edgeId);
          const currentDef = this.definition(current.node);
          if (current.node.id !== before.node.id ||
              Boolean(current.edge.ask) !== Boolean(before.edge.ask) ||
              current.edge.permission !== before.edge.permission ||
              currentDef.name !== beforeDef.name ||
              currentDef.scope !== beforeDef.scope ||
              currentDef.type !== beforeDef.type)
            throw new Error("变量的授权或定义已变化");
          const owner = scheduler.activeSessionStep(id);
          const result = await this.write(current.node, args.operation, args.value, {
            runId: owner?.run.id, lane: laneKey(owner?.step), stepId: owner?.step.id,
            writer: id, writeId: JSON.stringify([id, owner?.step.id, exec.callId]),
          }, args.expectedVersion);
          return { value: result.value, version: result.version };
        });
      },
    }, { when });
  }
}
