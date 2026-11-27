import { readFile } from "node:fs/promises";
import type { Context } from "@deepseek-ai/cordis";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import { z } from "zod";
import { contentList, DEFAULT_LIST_LIMIT } from "../../core/content.ts";
import { mergePrimaryInputs, snapshotWithContent, withSnapshotMeta } from "../../core/nodes/input.ts";
import { inheritTaint } from "../../core/untrusted.ts";
import { gitExec, gitOperation, isOperation, terminalOperation, type GitOperation, type TerminalOperation } from "../../core/nodes/operations.ts";
import { variableTemplate } from "../../core/nodes/variables.ts";
import type { ExecutionOptions, NodeExecutor } from "../../core/nodes/types.ts";
import type { Scheduler } from "../../core/scheduler.ts";
import type { ContextSnapshot, FlowNode, FlowspaceDocument, FlowspaceRun, GitActionRequest, JsonObject, PreparedOperation, RunStep } from "../../types.ts";
import type { ManifestNodeDecl, NodeToolResult } from "../../sdk/index.ts";
import {
  getSandboxPolicy, getShell, getSubprocess, getTerminalController, resolveAgentOptional,
  type NativeTerminal, type ProcessOutput,
} from "../dshServices.ts";
import { sameFsPath, type HostGitService } from "../git.ts";
import { streamLlmText } from "../llm.ts";
import { KeyedSerialQueue } from "../serialQueue.ts";
import { jsonToolOutput, zodToolSchema } from "../toolPrimitives.ts";

declare module "@deepseek-ai/dsh-llm/types" {
  interface LlmRequestPurposeMap { "flowspace-parameters": true }
}

type OperationConfig = TerminalOperation | GitOperation;
const stringValues = z.record(z.string(), z.string());
const operationRequest = z.strictObject({ nodeId: z.string(), values: stringValues.default({}) });
const softActions = new Set(["discard", "push", "removeWorktree"]);
const requiredFields: Partial<Record<GitActionRequest["action"], string[]>> = {
  commit: ["message"], stage: ["paths"], unstage: ["paths"], discard: ["paths"], createBranch: ["branch"],
  checkoutBranch: ["branch"], createWorktree: ["branch"], removeWorktree: ["worktreePath"],
};
const shellQuote = (value: string, windows: boolean) => "'" + value.replaceAll("'", windows ? "''" : "'\\''") + "'";
const stdio = { maxBytes: 65_536, spill: { maxBytes: 16 * 1024 * 1024 } };

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
}

export function configHash(config: unknown): string {
  let hash = 2166136261;
  for (const char of JSON.stringify(canonical(config))) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function configOf(node: FlowNode): OperationConfig {
  return node.flowType === gitExec.flowType ? gitOperation.parse(node.config) : terminalOperation.parse(node.config);
}

/** A tool call supplies named values; the configured command and fixed arguments stay authored. */
export function operationToolSchema(node: FlowNode): NonNullable<ManifestNodeDecl["toolSchema"]> {
  const config = configOf(node);
  const parameters = config.parameters.filter(parameter => parameter.source !== "fixed");
  const command = "program" in config
    ? [config.program, ...config.parameters.map(parameter => parameter.source === "fixed" ? parameter.value : `<${parameter.name}>`)].join(" ")
    : "git " + config.action;
  const directory = config.cwd || node.worktreePath || node.cwd || "the calling Agent's workspace";
  return { name: node.flowType, description: `${node.title}\nOperation: ${command}\nWorking directory: ${directory}\nSupply the named parameters; fixed arguments cannot be changed.`,
    parameters: { type: "object", additionalProperties: false, properties: Object.fromEntries(parameters.map(parameter => [parameter.name, {
      type: "string", minLength: 1, description: `Value for ${parameter.name} (${parameter.source}).${parameter.value ? " Configured value: " + parameter.value : ""}`,
    }])), required: parameters.map(parameter => parameter.name) } };
}

export interface PreparedToolOperation { operation: PreparedOperation; approved: boolean; }
type ActiveOperationStep = (sessionId: string) => { run: FlowspaceRun; step: RunStep } | undefined;

function directSource(run: FlowspaceRun | undefined, step: RunStep) {
  const matches = run?.steps.filter(entry => step.upstreamStepIds?.includes(entry.id)) ?? [];
  return matches.length === 1 ? matches[0].sessionId : undefined;
}

function interpolate(text: string, input: ContextSnapshot, step: RunStep) {
  const expand = (value: string) => value.replace(variableTemplate, (_match, name: string) => {
    const variable = step.variables?.find(item => item.name === name);
    if (!variable) throw new Error(`变量不存在：${name}`);
    return typeof variable.value === "string" ? variable.value : JSON.stringify(variable.value);
  });
  return expand(text).replace(/\{\{\s*(input|task)\s*\}\}/g, (_match, key: string) =>
    key === "task" ? step.task : input.text);
}

type ShellResult = { exitCode: number | null; timedOut: boolean; stdout: string; stderr: string };
const fullOutput = (output: ProcessOutput) => output.spillPath ? readFile(output.spillPath, "utf8") : Promise.resolve(output.text);

export class OperationService {
  private readonly terminals = new Map<string, NativeTerminal>();
  private readonly terminalQueue = new KeyedSerialQueue();
  constructor(
    private readonly ctx: Context,
    private readonly git: HostGitService,
    private readonly document: () => FlowspaceDocument,
    private readonly runs: () => FlowspaceRun[],
    private readonly workdir: (directory?: string) => string,
    private readonly sessionDirectory: (id: string) => string | undefined,
    private readonly persist?: () => Promise<void>,
    private readonly activeSessionStep?: ActiveOperationStep,
  ) {}

  dispose(): void {
    this.terminals.clear();
    this.terminalQueue.clear();
  }

  private agent(sessionId?: string) {
    return resolveAgentOptional(this.ctx, sessionId);
  }

  private async fullAccess(id?: string) {
    const agent = await this.agent(id);
    const policy = getSandboxPolicy(this.ctx);
    return !!agent && policy?.resolve({ session: agent.session }).mode === "danger-full-access";
  }

  private async generate(config: OperationConfig, node: FlowNode, step: RunStep, name: string, signal: AbortSignal,
    record?: ExecutionOptions["recordCall"]) {
    if (!config.provider || !config.model) return undefined;
    const { text } = await streamLlmText(this.ctx.llm, {
      provider: config.provider,
      model: config.model,
      purpose: "flowspace-parameters",
      system: 'Give the requested operation parameter as a JSON object {"value":"..."}.',
      userText: JSON.stringify({ operation: node.title, parameter: name, sources: step.sources.map(source => source.text) }),
      signal,
      trace: { operation: "execution parameter", inputSummary: name, record },
    });
    try { return z.object({ value: z.string().min(1) }).parse(JSON.parse(text)).value; }
    catch { return undefined; }
  }

  private preview(config: OperationConfig, values: Record<string, string>, cwd: string) {
    return "program" in config
      ? `${cwd}\n${JSON.stringify([config.program, ...config.parameters.map(parameter => values[parameter.name] ?? "…")])}`
      : `${cwd}\n${JSON.stringify({ action: config.action, ...values }, null, 2)}`;
  }

  private async prepare(node: FlowNode, config: OperationConfig, step: RunStep, run: FlowspaceRun | undefined,
    signal: AbortSignal, sessionId = directSource(run, step), supplied: Record<string, string> = {},
    record?: ExecutionOptions["recordCall"]): Promise<PreparedOperation> {
    const directory = config.cwd || node.worktreePath || node.cwd || (sessionId ? this.sessionDirectory(sessionId) : undefined);
    const cwd = this.workdir(directory);
    if (directory && !sameFsPath(directory, cwd)) throw new Error("执行目录不在可用的工作区内");
    const values: Record<string, string> = {};
    const parent = run?.steps.findLast(entry => step.upstreamStepIds?.includes(entry.id) && entry.sessionId === sessionId);
    const prefetched = parent?.operationParameters?.[node.id] ?? {};
    const input = await mergePrimaryInputs(node, step);
    const missing: string[] = [];
    for (const parameter of config.parameters) {
      const { name, source, value } = parameter;
      if (source !== "fixed" && supplied[name] !== undefined) {
        if (supplied[name].trim()) values[name] = supplied[name]; else missing.push(name);
        continue;
      }
      let resolved = source === "fixed" ? value : source === "template" ? interpolate(value, input, step) : undefined;
      if (source === "upstream") {
        const valueInput = input.content?.value;
        const entry = valueInput && typeof valueInput === "object" && !Array.isArray(valueInput) ? valueInput[name] : undefined;
        resolved = supplied[name] ?? prefetched[name] ?? (typeof entry === "string" ? entry : undefined)
          ?? (value === "" ? undefined : interpolate(value, input, step))
          ?? await this.generate(config, node, step, name, signal, record);
      }
      if (source === "model") resolved = await this.generate(config, node, step, name, signal, record);
      if (source === "human") resolved = supplied[name];
      if (resolved === undefined || (source !== "fixed" && !resolved.trim())) missing.push(name);
      else values[name] = resolved;
    }
    if ("action" in config) {
      const required = requiredFields[config.action] ?? [];
      for (const field of required) if (!values[field]?.trim() && !missing.includes(field)) missing.push(field);
    }
    const revision = "action" in config ? (await this.git.inspect(cwd)).revision : undefined;
    return { cwd, sessionId, values, missing, preview: this.preview(config, values, cwd), revision };
  }

  private async requiresApproval(node: FlowNode, config: OperationConfig, operation: PreparedOperation) {
    const live = this.document().nodes.find((item) => item.id === node.id) ?? node;
    if (live.agentAuthored && live.agentAuthoredApproved !== configHash(config)) return true;
    if (await this.fullAccess(operation.sessionId)) return false;
    if ("action" in config && (softActions.has(config.action) || config.action === "checkoutBranch" &&
        this.document().nodes.filter(node => node.sessionId && sameFsPath(
          this.sessionDirectory(node.sessionId) ?? node.worktreePath ?? node.cwd, operation.cwd)).length > 1)) return true;
    if (config.approved.includes(operation.preview)) return false;
    return config.parameters.some(parameter => parameter.source === "model" || parameter.source === "upstream");
  }

  async prepareGate(node: FlowNode, step: RunStep, signal: AbortSignal, options?: Parameters<NodeExecutor>[3]) {
    return this.prepare(node, configOf(node), step, this.runs().find(run => run.id === options?.runId), signal, undefined, {}, options?.recordCall);
  }

  /** Resolve the exact preview and Git revision before the shared native tool approval. */
  async prepareTool(node: FlowNode, args: JsonObject, exec: ToolRunContext): Promise<PreparedOperation> {
    const sessionId = exec.agent?.id;
    if (!sessionId) throw new Error("执行工具需要画布 Agent 会话");
    const owner = this.activeSessionStep?.(sessionId);
    const step: RunStep = owner?.step ?? { id: exec.callId, nodeId: node.id, requestId: exec.callId,
      state: "running", iteration: 0, sources: [], task: "", createdAt: Date.now() };
    const operation = await this.prepare(node, configOf(node), step, owner?.run, exec.signal, sessionId, args as Record<string, string>);
    if (operation.missing.length) throw new Error(`需要补齐参数：${operation.missing.join(", ")}`);
    return operation;
  }

  /** The scoped tool registry owns approval; execution reuses the same prepared boundary as workflow nodes. */
  async executeAsTool(node: FlowNode, args: JsonObject, exec: ToolRunContext, preparation?: PreparedToolOperation): Promise<NodeToolResult> {
    const config = configOf(node);
    const operation = preparation?.operation ?? await this.prepareTool(node, args, exec);
    exec.signal.throwIfAborted();
    if (preparation?.approved) {
      const live = this.document().nodes.find(item => item.id === node.id);
      if (live?.agentAuthored) {
        live.agentAuthoredApproved = configHash(config);
        await this.persist?.();
      }
    }
    const result = await this.perform(node, config, operation, exec.signal);
    const content = [result.stdout, result.stderr].filter(Boolean).join("\n") ||
      (result.timedOut ? "执行超时" : result.exitCode !== 0 ? `执行失败（退出码 ${result.exitCode ?? "未知"}）` : "");
    return { content, structured: { ...result } };
  }

  execute: NodeExecutor = async (node, step, signal, options) => {
    const config = configOf(node);
    const run = this.runs().find(run => run.id === options?.runId);
    const operation = step.operation ?? await this.prepare(node, config, step, run, signal, undefined, {}, options?.recordCall);
    operation.preview = this.preview(config, operation.values, operation.cwd);
    if (operation.approved) {
      const live = this.document().nodes.find((item) => item.id === node.id);
      if (live?.agentAuthored) {
        live.agentAuthoredApproved = configHash(config);
        await this.persist?.();
      }
    }
    const followup = config.retryUpstream && operation.sessionId && operation.missing.length &&
      !run?.steps.some(entry => entry.parameterRetryFor === step.id) &&
      config.parameters.some(parameter => parameter.source === "upstream" && operation.missing.includes(parameter.name));
    if (operation.missing.length || (!operation.approved && (operation.review || await this.requiresApproval(node, config, operation)))) {
      return { operation, awaiting: {
        question: operation.preview, options: ["execute", "skip", ...(followup ? ["retry"] : [])], operation: true,
        fields: operation.missing.map(name => ({ name, label: name, type: "text", required: true })),
      } };
    }
    const result = await this.perform(node, config, operation, signal);
    const failed = result.exitCode !== 0 || result.timedOut;
    const output = [result.stdout, result.stderr].filter(Boolean).join("\n") ||
      (result.timedOut ? "执行超时" : failed ? `执行失败（退出码 ${result.exitCode ?? "未知"}）` : "");
    const content = "outputMode" in config && config.outputMode === "lines" && result.exitCode === 0
      ? contentList(output.split(/\r?\n/).filter(Boolean), options?.listLimit ?? DEFAULT_LIST_LIMIT)
      : { dataType: "text" as const, value: output };
    const input = await mergePrimaryInputs(node, step);
    const route = failed ? "error" : "out";
    const error = result.timedOut ? "执行超时" : `执行失败（退出码 ${result.exitCode ?? "未知"}）`;
    const source = withSnapshotMeta(inheritTaint(snapshotWithContent(node, content), step, input), {
      ...input.meta, route, ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
      ...(failed ? { error } : {}),
    });
    return { operation, operationResult: { ...result, stdout: result.stdout.slice(0, 4096), stderr: result.stderr.slice(0, 4096) },
      route, output, source };
  };

  private async perform(node: FlowNode, config: OperationConfig, operation: PreparedOperation, signal: AbortSignal): Promise<ShellResult> {
    signal.throwIfAborted();
    if ("action" in config) {
      const fields = operation.values;
      const request: GitActionRequest = { action: config.action, expectedRevision: operation.revision,
        paths: fields.paths?.split(/\r?\n/).filter(Boolean), branch: fields.branch, message: fields.message,
        baseRef: fields.baseRef, worktreePath: fields.worktreePath };
      const result = await this.git.act(operation.cwd, request);
      return { exitCode: 0, timedOut: false, stdout: result.commits[0]?.oid ?? result.branch ?? config.action, stderr: "" };
    }
    if (!config.program.trim()) throw new Error("请先指定可执行程序");
    const subprocess = getSubprocess(this.ctx);
    if (!subprocess) throw new Error("此 DSH 配置没有子进程服务");
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), Math.round(config.timeoutSec * 1000));
    timer.unref();
    const timeout = deadline.signal;
    const combined = AbortSignal.any([signal, timeout]);
    const args = config.parameters.map(parameter => operation.values[parameter.name]);
    try {
      if (config.mode === "interactive") return await this.interactive(node, config, operation, args, combined);
      if (config.sandbox) {
        const shell = getShell(this.ctx);
        if (!shell?.sandboxMode || shell.sandboxMode === "danger-full-access") throw new Error("此 DSH 配置没有启用受限 Shell 执行器");
        const pwsh = /pwsh/i.test(shell.constructor.name);
        const command = (pwsh ? "& " : "") + [config.program, ...args].map(arg => shellQuote(arg, pwsh)).join(" ");
        const result = await shell.execute(shell.resolve({ command, workdir: operation.cwd, signal: combined,
          timeoutMs: Math.round(config.timeoutSec * 1000) })).result();
        const [stdout, stderr] = await Promise.all([fullOutput(result.stdout), fullOutput(result.stderr)]);
        return { exitCode: result.exitCode, timedOut: result.timedOut || timeout.aborted, stdout, stderr };
      }
      const exe = await subprocess.resolveExecutable(config.program, undefined, combined);
      const handle = subprocess.spawn({ argv: [exe, ...args], cwd: operation.cwd,
        stdio: { stdin: "ignore", stdout: stdio, stderr: stdio }, graceMs: 500, signal: combined });
      const { exitCode } = await handle.done;
      const [stdout, stderr] = await Promise.all([fullOutput(handle.collected.stdout.readFrom(0)), fullOutput(handle.collected.stderr.readFrom(0))]);
      return { exitCode, timedOut: timeout.aborted, stdout, stderr };
    } finally { clearTimeout(timer); }
  }

  private async interactive(node: FlowNode, config: TerminalOperation, operation: PreparedOperation, args: string[], signal: AbortSignal): Promise<ShellResult> {
    const controller = getTerminalController(this.ctx);
    const sessionId = operation.sessionId ?? node.terminalSessionId;
    const owner = await this.agent(sessionId);
    if (!controller || !owner) throw new Error("交互执行需要绑定带原生终端服务的会话");
    const key = JSON.stringify([sessionId, node.id, operation.cwd]);
    const execute = async () => {
      signal.throwIfAborted();
      let terminal = this.terminals.get(key);
      if (config.terminalId && config.terminalId !== terminal?.id) throw new Error("该终端不属于此执行节点");
      if (terminal?.info.control === "user") throw new Error("此终端已由用户接管");
      if (!terminal || terminal.info.state !== "running") {
        const policy = getSandboxPolicy(this.ctx);
        terminal = await controller.openForAgent(owner, { title: node.title, cwd: operation.cwd, cols: 100, rows: 28,
          preferredShells: process.platform === "win32" ? ["pwsh.exe", "powershell.exe"] : ["bash", "sh"],
          policy: policy?.resolve({ session: owner.session }) ?? { mode: "danger-full-access", workspaceRoot: operation.cwd },
        }, signal);
        this.terminals.set(key, terminal);
      }
      const windows = /(?:^|[\\/])(?:powershell|pwsh)(?:\.exe)?$/i.test(terminal.info.shell.path);
      const marker = `FLOWSPACE_${crypto.randomUUID().replaceAll("-", "")}`;
      const invocation = [config.program, ...args].map(arg => shellQuote(arg, windows)).join(" ");
      const begin = `${marker}=start`;
      const wrapped = windows
        ? `[Console]::WriteLine('${begin}'); & ${invocation}; if ($?) { [Console]::WriteLine('${marker}=0') } else { [Console]::WriteLine("${marker}=$LASTEXITCODE") }`
        : `printf '\\n%s\\n' '${begin}'; ${invocation}; printf '\\n${marker}=%s\\n' "$?"`;
      const ready = config.readyPattern ? new RegExp(config.readyPattern, "u") : undefined;
      const completion = new RegExp(`${marker}=(-?\\d+)[ \\t\\r]*$`, "m");
      await terminal.drain();
      const mark = terminal.mark();
      let output = "";
      try {
        await terminal.write(wrapped + "\r");
        for (;;) {
          const revision = terminal.revision;
          const lines = mark.lines().lines;
          const start = lines.findIndex(line => line.trimEnd().endsWith(begin));
          output = start < 0 ? "" : lines.slice(start + 1).join("\n");
          const end = completion.exec(output);
          if (end || ready?.test(output) || terminal.info.state !== "running")
            return { exitCode: end ? Number(end[1]) : ready?.test(output) ? 0 : null,
              timedOut: false, stdout: output.replace(completion, "").trim(), stderr: "" };
          await terminal.changed(revision, signal);
        }
      } catch (error) {
        if (!signal.aborted) throw error;
        return { exitCode: null, timedOut: true, stdout: output, stderr: "" };
      } finally { mark.dispose(); }
    };
    return this.terminalQueue.run(key, execute);
  }

  prefetch(run: FlowspaceRun, step: RunStep) {
    if (step.parameterRetryFor) {
      const target = run.steps.find(entry => entry.id === step.parameterRetryFor);
      const node = run.graph.nodes.find(node => node.id === target?.nodeId);
      return target?.operation && node ? [{ id: node.id, title: node.title, fields: target.operation.missing
        .filter(name => configOf(node).parameters.some(parameter => parameter.name === name && parameter.source === "upstream")) }] : [];
    }
    return run.graph.edges.flatMap(edge => {
      if (edge.kind !== "continuation" || edge.trigger === "off" || edge.source !== step.nodeId) return [];
      const node = run.graph.nodes.find(node => node.id === edge.target);
      if (!node || !isOperation(node.flowType)) return [];
      const fields = configOf(node).parameters.filter(parameter => parameter.source === "upstream").map(parameter => parameter.name);
      return fields.length ? [{ id: node.id, title: node.title, fields }] : [];
    });
  }

  registerTools(scheduler: Scheduler) {
    const schema = zodToolSchema(operationRequest);
    this.ctx.tools.register({
      name: "provide_flow_parameters", description: "Supply parameters to a downstream FlowSpace operation before ending this turn.",
      parameters: schema, output: jsonToolOutput,
      execute: async (input, exec) => scheduler.transact(async () => {
        const { nodeId, values } = operationRequest.parse(input);
        exec.signal.throwIfAborted();
        const owner = exec.agent && scheduler.activeSessionStep(exec.agent.id);
        const downstream = owner && this.prefetch(owner.run, owner.step).find(node => node.id === nodeId);
        if (!owner || !downstream || Object.keys(values).some(field => !downstream.fields.includes(field)))
          throw new Error("当前步骤未请求这些参数");
        (owner.step.operationParameters ??= {})[nodeId] = values;
        return { accepted: Object.keys(values) };
      }),
    }, { when: ({ agent }) => scheduler.transact(async () => {
      const owner = scheduler.activeSessionStep(agent.id);
      return !!owner && this.prefetch(owner.run, owner.step).length > 0;
    }) });
  }
}
