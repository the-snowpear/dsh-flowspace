import type {
  ContextSnapshot,
  FlowNode,
  FlowspaceRun,
  JsonObject,
  RunStep,
} from "../types.ts";
import { uid } from "./document.ts";
import { mergePrimaryInputs, snapshotWithContent, withSnapshotMeta } from "./nodes/input.ts";
import { checkAnswers } from "./nodes/interactions.ts";
import { nodeCapabilities } from "./nodes/policy.ts";
import { clearSnapshotTaint, inheritTaint } from "./untrusted.ts";
import type { ExecResult } from "./nodes/types.ts";
import type { RuntimeAdapter, SchedulerStore } from "./schedulerTypes.ts";

export interface HumanGateHost {
  runtime: RuntimeAdapter;
  store: SchedulerStore;
  isDisposed: () => boolean;
  schedule: (id: string, deadline: number, action: () => Promise<void>) => void;
  clearTimer: (id: string) => void;
  execute: (run: FlowspaceRun, step: RunStep, node: FlowNode) => void;
  answerCheckLimit?: (run: FlowspaceRun, step: RunStep, option: string) => Promise<void>;
  finishExecStep: (
    run: FlowspaceRun,
    step: RunStep,
    result: Exclude<ExecResult, { awaiting: unknown }>,
    skipped?: boolean,
  ) => Promise<void>;
}

/**
 * Handles human approval choices, forms, operation approvals/parameter retries,
 * and human deadline timers.
 */
export class HumanGateController {
  constructor(private readonly host: HumanGateHost) {}

  armHuman(run: FlowspaceRun, step: RunStep): void {
    const human = step.human;
    if (
      human?.deadline === undefined ||
      !human.timeoutAction ||
      human.timeoutAction === "wait"
    ) {
      return;
    }
    this.host.schedule(step.id, human.deadline, async () => {
      if (
        this.host.isDisposed() ||
        step.state !== "awaiting" ||
        ["cancelled", "interrupted"].includes(run.state)
      ) {
        return;
      }
      const route =
        human.timeoutAction === "default"
          ? human.defaultOption!
          : human.timeoutAction === "skip"
            ? "skip"
            : "timeout";
      await this.resolveHuman(run, step, route, human.timeoutAction === "skip");
    });
  }

  async humanSource(
    node: FlowNode,
    step: RunStep,
    values: JsonObject,
  ): Promise<ContextSnapshot> {
    const input = await mergePrimaryInputs(node, step, this.host.runtime.contextText?.bind(this.host.runtime));
    if ((step.human?.humanKind ?? nodeCapabilities(node).humanKind) === "score") {
      values = {
        ...values,
        reviewed: input.content?.dataType === "list" && input.content.items?.every(item => !item.spill)
          ? input.content.items.map(item => item.value ?? null) : input.content?.value ?? input.text,
      };
    }
    const source = snapshotWithContent(
      node,
      (step.human?.humanKind ?? nodeCapabilities(node).humanKind) === "review"
        ? { dataType: "text", value: String(values.text ?? "") }
        : { dataType: "record", value: values },
    );
    return input.meta?.mergedCount ? withSnapshotMeta(source, { mergedCount: input.meta.mergedCount }) : source;
  }

  async resolveHuman(
    run: FlowspaceRun,
    step: RunStep,
    route: string,
    skip = false,
    reviewed = false,
    caller: "human" | "agent" = "human",
  ): Promise<void> {
    this.host.clearTimer(step.id);
    const node = run.graph.nodes.find((n) => n.id === step.nodeId)!;
    const source =
      route === "out" && step.human?.fields && step.human.initial
        ? await this.humanSource(node, step, step.human.initial)
        : await mergePrimaryInputs(
            node,
            step,
            this.host.runtime.contextText?.bind(this.host.runtime),
          );
    await this.host.finishExecStep(
      run,
      step,
      { route, source: withSnapshotMeta(caller === "human" && reviewed && nodeCapabilities(node).needsHuman ? clearSnapshotTaint(source) : inheritTaint(source, step, step.sources), { route }),
        output: route, verdict: { branch: route } },
      skip,
    );
  }

  async answer(
    run: FlowspaceRun,
    stepId: string,
    option: string,
    values?: JsonObject,
    caller: "human" | "agent" = "human",
  ): Promise<void> {
    const step = run.steps.find((s) => s.id === stepId);
    if (step?.state !== "awaiting" || !step.human) {
      throw new Error("该步骤没有等待回答的问题");
    }
    if (!step.human.options.includes(option)) {
      throw new Error("无效的人工选项");
    }
    if ((step.human.humanOnly || step.checkLimitReached) && caller !== "human") throw new Error("该检查超限门禁仅允许真人回答");
    if (step.checkLimitReached && this.host.answerCheckLimit) {
      await this.host.answerCheckLimit(run, step, option);
      return;
    }
    if (step.human.operation && option === "execute" && step.operation) {
      for (const key of step.operation.missing) {
        if (typeof values?.[key] !== "string" || !(values[key] as string).trim()) {
          throw new Error(`请填写 ${key}`);
        }
      }
      for (const key of step.operation.missing) {
        step.operation.values[key] = values![key] as string;
      }
      step.operation.missing = [];
    }
    if (step.human.operation && step.executionApproval) {
      if (option === "reject") {
        const node = run.graph.nodes.find(node => node.id === step.nodeId)!;
        const source = withSnapshotMeta(await mergePrimaryInputs(node, step, this.host.runtime.contextText?.bind(this.host.runtime)), { route: "error", error: "用户拒绝执行" });
        await this.host.finishExecStep(run, step, { route: "error", source, output: "用户拒绝执行" });
        return;
      }
      if (option === "execute") {
        if (step.executionApproval.reason === "script") {
          const node = run.graph.nodes.find(node => node.id === step.nodeId)!;
          if (!this.host.runtime.approveScript || caller !== "human") throw new Error("需要真人审批脚本权限");
          await this.host.runtime.approveScript(node, step.executionApproval.hash);
        }
        step.executionApproval.approved = true;
        if (step.operation) step.operation.approved = true;
        delete step.human;
        step.state = "running";
        run.state = "running";
        await this.host.store.changed();
        this.host.execute(run, step, run.graph.nodes.find(node => node.id === step.nodeId)!);
        return;
      }
    }
    if (step.human.operation && option === "execute" && step.operation) {
      step.operation.approved = true;
      delete step.human;
      step.state = "running";
      run.state = "running";
      await this.host.store.changed();
      this.host.execute(
        run,
        step,
        run.graph.nodes.find((node) => node.id === step.nodeId)!,
      );
      return;
    }
    if (step.human.operation && option === "skip") {
      await this.resolveHuman(run, step, "skip", true);
      return;
    }
    if (step.human.operation && option === "retry" && step.operation?.sessionId) {
      if (run.steps.some((entry) => entry.parameterRetryFor === step.id)) {
        throw new Error("已经向上游追问");
      }
      const prior = run.steps.find(
        (entry) =>
          step.upstreamStepIds?.includes(entry.id) &&
          entry.sessionId === step.operation?.sessionId,
      );
      if (!prior) throw new Error("无法找到上游会话");
      const retry: RunStep = {
        id: uid(),
        requestId: uid(),
        nodeId: prior.nodeId,
        sessionId: prior.sessionId,
        task: "请调用 provide_flow_parameters 补齐上一轮未提供的参数。操作将由 FlowSpace 执行。",
        parameterRetryFor: step.id,
        state: "queued",
        iteration: prior.iteration,
        sources: step.sources,
        createdAt: Date.now(),
        startedAt: Date.now(),
      };
      step.human.options = step.human.options.filter((opt) => opt !== "retry");
      run.steps.push(retry);
      await this.host.store.changed();
      await this.host.runtime.send(retry);
      return;
    }
    if (step.human.fields && option === "skip") {
      await this.resolveHuman(run, step, "skip", true);
      return;
    }
    if (step.human.fields && option === "out") {
      this.host.clearTimer(step.id);
      const node = run.graph.nodes.find((n) => n.id === step.nodeId)!;
      const answer = checkAnswers(step.human.fields, values ?? {});
      const answered = await this.humanSource(node, step, answer);
      const source = caller === "human"
        ? clearSnapshotTaint(answered)
        : inheritTaint(answered, step, step.sources);
      step.human.initial = answer;
      await this.host.finishExecStep(run, step, {
        route: "out",
        source,
        output: source.text,
      });
      return;
    }
    await this.resolveHuman(run, step, option, false, !step.human.operation, caller);
  }
}
