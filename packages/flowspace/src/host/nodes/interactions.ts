import type { Context } from "@deepseek-ai/cordis";
import { Cron, RRule } from "@deepseek-ai/dsh-util-time";
import { checkAnswers, humanConfig, noticeConfig, triggerConfig, triggerNode } from "../../core/nodes/interactions.ts";
import { mergePrimaryInputs, snapshotWithContent } from "../../core/nodes/input.ts";
import { isBuiltinTrigger } from "../../core/nodes/policy.ts";
import type { NodeExecutor } from "../../core/nodes/types.ts";
import type { ContextSnapshot, FlowNode, FlowNotice, FlowspaceDocument, FlowspaceRun, HumanField, InvocationContext, JsonObject, TriggerStatus } from "../../types.ts";
import { streamLlmText } from "../llm.ts";

declare module "@deepseek-ai/dsh-llm/types" {
  interface LlmRequestPurposeMap { "flowspace-form-prefill": true }
}

export const humanExecutor = (ctx: Context): NodeExecutor => async (node, step, signal) => {
  const config = humanConfig.parse(node.config);
  const source = await mergePrimaryInputs(node, step);
  const fields: HumanField[] = node.flowType === "flowspace/human-score" ? [
    { name: "score", label: "flow_human_rating", type: config.rating === "like" ? "like" : "score", required: true },
    { name: "comment", label: "flow_human_comment", type: "text" },
  ] : node.flowType === "flowspace/human-review" ? [
    { name: "text", label: "flow_human_review", type: "review", required: true },
  ] : config.fields;
  let initial: JsonObject = node.flowType === "flowspace/human-review" ? { text: source?.text ?? "" } : {};
  if (config.timeoutAction === "default") initial = checkAnswers(fields, JSON.parse(config.defaultAnswer));
  if (config.aiPrefill && config.provider && config.model) {
    try {
      const res = await streamLlmText(ctx.llm, {
        provider: config.provider,
        model: config.model,
        signal,
        purpose: "flowspace-form-prefill",
        system: "Suggest form answers in a single JSON object keyed by field name.",
        userText: JSON.stringify({ question: config.question, fields, source: source?.text }),
      });
      initial = checkAnswers(fields, JSON.parse(res.text));
    } catch { signal.throwIfAborted(); }
  }
  return { awaiting: {
    question: config.question, fields, initial, options: ["out", "skip"],
    timeoutAction: config.timeoutAction, defaultOption: "out",
    ...(config.timeoutSec && config.timeoutAction !== "wait" ? { deadline: Date.now() + config.timeoutSec * 1000 } : {}),
  } };
};

export const noticeExecutor = (notify: (notice: FlowNotice) => void): NodeExecutor => async (node, step) => {
  const config = noticeConfig.parse(node.config);
  const source = await mergePrimaryInputs(node, step);
  const value = source?.content?.value;
  const summary = value && typeof value === "object" && !Array.isArray(value) && typeof value.summary === "string"
    ? value.summary : undefined;
  const text = config.message || summary || source?.text.slice(0, 1000) || node.title;
  notify({ id: step.id, at: Date.now(), title: config.title || node.title, text, system: config.system, sound: config.sound });
  return { route: "out", output: text, source };
};

type TriggerConfig = ReturnType<typeof triggerConfig.parse>;
export function triggerNext(config: TriggerConfig, after: number): number | undefined {
  if (config.mode === "interval") return after + config.intervalSec * 1000;
  if (config.mode !== "cron" && config.mode !== "rrule") return undefined;
  const result = config.mode === "cron" ? Cron.parse(config.schedule, config.timeZone) : RRule.parse(config.schedule);
  if (result.kind === "rejected") throw new Error(result.detail);
  const next = result.rule.next(after);
  return next === undefined ? undefined : Date.parse(next);
}

export function validateTriggers(document: FlowspaceDocument) {
  for (const node of document.nodes) {
    if (!isBuiltinTrigger(node)) continue;
    const config = triggerConfig.parse(node.config);
    if (node.trigger?.enabled) triggerNext(config, Date.now());
    if (config.match && config.mode === "terminal") new RegExp(config.match, "u");
  }
}
