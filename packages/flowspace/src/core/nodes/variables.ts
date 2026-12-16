import { z } from "zod";
import type { FlowContent, FlowDataType, JsonValue, VariableType } from "../../types.ts";
import type { NodeDescriptor } from "./types.ts";
import type { PortTemplate } from "../../sdk/index.ts";
import { withPortTemplates } from "./portTemplates.ts";
import { judgeBase } from "./judge/common.ts";
import { contentList } from "../content.ts";

export const VARIABLE_TYPES = ["text", "number", "boolean", "list", "record"] as const;
export const VARIABLE_SCOPES = ["run", "canvas", "lane"] as const;
export const VARIABLE_OPERATIONS = ["set", "append", "increment", "decrement", "merge"] as const;
export const variableName = /^[\p{L}_][\p{L}\p{N}_]*$/u;
export const variableTemplate = /\{\{\s*var\.([\p{L}_][\p{L}\p{N}_]*)\s*\}\}/gu;

/** The variables a text quotes, each once, in order of appearance. */
export const variableNames = (text: string): string[] => [...new Set(Array.from(text.matchAll(variableTemplate), match => match[1]))];

export function variableValue(type: VariableType, input: JsonValue): JsonValue {
  let value = input;
  if (type === "text") return typeof value === "string" ? value : JSON.stringify(value);
  if (typeof value === "string") {
    if (value.trim()) value = JSON.parse(value) as JsonValue;
    else value = type === "number" ? 0 : type === "boolean" ? false : type === "list" ? [] : {};
  }
  if (type === "number" && typeof value === "number" && Number.isFinite(value) ||
      type === "boolean" && typeof value === "boolean" ||
      type === "list" && Array.isArray(value) ||
      type === "record" && typeof value === "object" && value !== null && !Array.isArray(value)) return value;
  throw new Error("变量值与定义的类型不一致");
}

const definition = z.object({
  name: z.string().regex(variableName).default("variable"),
  type: z.enum(VARIABLE_TYPES).default("text"),
  scope: z.enum(VARIABLE_SCOPES).default("run"),
  initial: z.string().default(""),
}).superRefine(({ type, initial }, ctx) => {
  try { variableValue(type, initial); }
  catch { ctx.addIssue({ code: "custom", path: ["initial"], message: "初始值与变量类型不一致" }); }
});
export type VariableDefinition = z.infer<typeof definition>;

export const assignmentConfig = z.object({
  name: z.string().regex(variableName).default("variable"),
  operation: z.enum(VARIABLE_OPERATIONS).default("set"),
  value: z.string().default(""),
  inputValue: z.boolean().default(true),
});
export type AssignmentConfig = z.infer<typeof assignmentConfig>;
export type VariableOperation = AssignmentConfig["operation"];

const inputPorts: PortTemplate[] = [
  { kind: "fixed", id: "in", direction: "in", role: "continuation", dataType: "text" },
  { kind: "fixed", id: "ref", direction: "in", role: "reference", dataType: "text" },
];

export const variableNode: NodeDescriptor<VariableDefinition> = withPortTemplates({
  ...judgeBase, flowType: "flowspace/variable", referenceValue: "variable", family: "data", icon: "braces",
  titleKey: "flow_variable", descKey: "flow_variable_desc", configSchema: definition, defaultConfig: definition.parse({}),
  capabilities: { resourceOnly: true, staticReadable: true, defaultReferenceSlot: "context", sideEffects: true, acceptsStream: true, writableContainer: true, emitsStatusEvents: true, acceptsEvents: true },
  quickCreate: { canvas: true, afterContinuationOut: true },
  portTemplates: [inputPorts[0], { kind: "fixed", id: "out", direction: "out", role: "reference",
    typeCases: [{ when: { field: "type", eq: "list" }, dataType: "list" }, { when: { field: "type", eq: "record" }, dataType: "record" }],
    defaultDataType: "text", labelKey: "flow_variable_ref" }],
});
export const assignmentNode: NodeDescriptor<AssignmentConfig> = withPortTemplates({
  ...judgeBase, flowType: "flowspace/assign", family: "data", icon: "braces",
  titleKey: "flow_assign", descKey: "flow_assign_desc",
  rootWithoutInput: config => config.inputValue === false, configSchema: assignmentConfig, defaultConfig: assignmentConfig.parse({}), capabilities: { sideEffects: true, acceptsStream: true, acceptsEvents: true },
  quickCreate: { canvas: true, afterContinuationOut: true, afterReferenceOut: true },
  portTemplates: [...inputPorts,
    { kind: "fixed", id: "out", direction: "out", role: "continuation", dataType: "text", labelKey: "flow_data_result" },
    { kind: "fixed", id: "error", direction: "out", role: "continuation", dataType: "text", labelKey: "flow_error", fixed: "error" }],
});

export function variableContent(type: VariableType, value: JsonValue, limit: number): FlowContent {
  if (type === "list") return contentList(value as JsonValue[], limit);
  if (type === "record") return { dataType: "record", value };
  return { dataType: "text", value: typeof value === "string" ? value : JSON.stringify(value) };
}
