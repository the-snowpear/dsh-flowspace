import type { FlowNode, JsonObject, JsonValue } from "../../types.ts";
import { tFor, type Locale } from "../i18n.ts";
import { deepEqual } from "../utils.ts";
import { descriptorOf } from "./registry.ts";

export interface SubtypeGroupDef {
  id: "judge" | "human" | "list-source" | "list-transform";
  labelKey: string;
  descKey: string;
  icon: string;
  category: "logic" | "nodes" | "data";
  defaultFlowType: string;
  subtypes: readonly string[];
}

export const SUBTYPE_GROUPS: readonly SubtypeGroupDef[] = [
  {
    id: "judge",
    labelKey: "createGroup_judge",
    descKey: "createGroup_judge_desc",
    icon: "branch",
    category: "logic",
    defaultFlowType: "flowspace/condition",
    subtypes: ["flowspace/condition", "flowspace/code", "flowspace/ai-judge", "flowspace/random"],
  },
  {
    id: "human",
    labelKey: "createGroup_human",
    descKey: "createGroup_human_desc",
    icon: "person",
    category: "nodes",
    defaultFlowType: "flowspace/human-choice",
    subtypes: ["flowspace/human-choice", "flowspace/human-form", "flowspace/human-score", "flowspace/human-review"],
  },
  {
    id: "list-source",
    labelKey: "createGroup_list_source",
    descKey: "createGroup_list_source_desc",
    icon: "split",
    category: "data",
    defaultFlowType: "flowspace/split",
    subtypes: ["flowspace/split", "flowspace/extract", "flowspace/parse"],
  },
  {
    id: "list-transform",
    labelKey: "createGroup_list_transform",
    descKey: "createGroup_list_transform_desc",
    icon: "filter",
    category: "data",
    defaultFlowType: "flowspace/map",
    subtypes: ["flowspace/map", "flowspace/filter", "flowspace/sort", "flowspace/dedupe"],
  },
];

export function subtypeGroupOf(flowType: string | undefined): SubtypeGroupDef | undefined {
  if (!flowType) return undefined;
  return SUBTYPE_GROUPS.find((group) => group.subtypes.includes(flowType));
}

export interface SubtypeSwitchResult {
  patch: Partial<FlowNode>;
  droppedFields: string[];
}

function asObject(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function asBranchArray(value: unknown): Array<{ id: string; label: string; [k: string]: JsonValue }> {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is { id: string; label: string; [k: string]: JsonValue } =>
      Boolean(item && typeof item === "object" && !Array.isArray(item) && typeof (item as JsonObject).id === "string" && typeof (item as JsonObject).label === "string"),
  );
}

function recordNonDefault(
  source: JsonObject,
  sourceDefaults: JsonObject,
  preserved: Set<string>,
): string[] {
  const dropped: string[] = [];
  for (const [key, val] of Object.entries(source)) {
    if (preserved.has(key)) continue;
    if (val === undefined) continue;
    if (!deepEqual(val, sourceDefaults[key])) dropped.push(key);
  }
  return dropped;
}

/**
 * Migrate compatible config fields when switching a Flow node between subtypes in the same group.
 * Returns the validated target patch and any non-default fields that could not be carried over.
 */
export function switchNodeSubtype(
  node: FlowNode,
  targetFlowType: string,
  locale: Locale = "zh",
): SubtypeSwitchResult {
  const targetDesc = descriptorOf(targetFlowType);
  if (!targetDesc) throw new Error(`未知节点子类型：${targetFlowType}`);
  const sourceDesc = descriptorOf(node.flowType);
  const group = subtypeGroupOf(node.flowType);
  if (!group || !group.subtypes.includes(targetFlowType)) {
    throw new Error(`节点 ${node.flowType ?? node.kind} 不能切换到 ${targetFlowType}`);
  }
  if (node.flowType === targetFlowType) return { patch: {}, droppedFields: [] };

  const source = structuredClone(asObject(node.config ?? sourceDesc?.defaultConfig));
  const sourceDefaults = asObject(sourceDesc?.defaultConfig);
  const next = structuredClone(asObject(targetDesc.defaultConfig));
  const preserved = new Set<string>();

  const copyIfValid = (key: string, candidate: JsonValue | undefined = source[key]) => {
    if (candidate === undefined) return false;
    const trial = { ...next, [key]: structuredClone(candidate) };
    const parsed = targetDesc.configSchema.safeParse(trial);
    if (parsed.success && Object.hasOwn(parsed.data as Record<string, unknown>, key)) {
      next[key] = structuredClone(candidate);
      preserved.add(key);
      return true;
    }
    return false;
  };

  if (group.id === "judge") {
    // Carry over branch IDs and labels across condition / code / ai-judge / random.
    const branches = asBranchArray(source.branches);
    if (branches.length) {
      let mapped: JsonValue | undefined;
      if (targetFlowType === "flowspace/condition") {
        const defaultBranch = asBranchArray(next.branches)[0];
        mapped = branches.map((b) => ({
          id: b.id,
          label: b.label,
          match: (b.match === "any" ? "any" : "all") as JsonValue,
          rules: Array.isArray(b.rules) && b.rules.length
            ? structuredClone(b.rules)
            : structuredClone((defaultBranch?.rules as JsonValue) ?? [{ field: "text", op: "contains", value: b.label || "PASS" }]),
        }));
      } else if (targetFlowType === "flowspace/code") {
        mapped = branches.map((b) => ({ id: b.id, label: b.label }));
      } else if (targetFlowType === "flowspace/ai-judge") {
        mapped = branches.map((b) => ({
          id: b.id,
          label: b.label,
          description: typeof b.description === "string" ? b.description : b.label,
        }));
      } else if (targetFlowType === "flowspace/random") {
        mapped = branches.map((b) => ({
          id: b.id,
          label: b.label,
          value: typeof b.value === "string" ? b.value : b.label,
        }));
      }
      if (mapped !== undefined) copyIfValid("branches", mapped);
    }
  } else if (group.id === "human") {
    copyIfValid("question");
    copyIfValid("agentPolicy");
    copyIfValid("timeoutSec");
    // Ensure timeoutAction compatibility (human-choice requires timeoutSec for non-wait).
    if (source.timeoutAction !== undefined) {
      if (source.timeoutAction === "default" && targetFlowType === "flowspace/human-choice") {
        // defaultOption may not match target options; fall back cleanly and mark dropped if needed.
        if (!copyIfValid("timeoutAction")) {
          // leave default
        }
      } else {
        copyIfValid("timeoutAction");
      }
    }
    // Between form / score / review, share fields, aiPrefill, rating, provider, model, defaultAnswer.
    if (node.flowType !== "flowspace/human-choice" && targetFlowType !== "flowspace/human-choice") {
      for (const shared of ["fields", "defaultAnswer", "aiPrefill", "rating", "provider", "model"]) {
        copyIfValid(shared);
      }
    }
  } else if (group.id === "list-source") {
    // split / extract / parse
    if (source.mode === "code-blocks") {
      if (targetFlowType === "flowspace/parse") {
        if (copyIfValid("kind", "code-blocks")) preserved.add("mode");
      } else {
        copyIfValid("mode", "code-blocks");
      }
    } else if (node.flowType === "flowspace/parse" && source.kind === "code-blocks") {
      if (copyIfValid("mode", "code-blocks")) preserved.add("kind");
    } else {
      copyIfValid("mode");
    }
    copyIfValid("pattern");
    copyIfValid("delimiter");
    copyIfValid("path");
    copyIfValid("code");
    copyIfValid("ai");
  } else if (group.id === "list-transform") {
    // map / filter / sort / dedupe
    copyIfValid("mode");
    copyIfValid("ai");
    copyIfValid("code");
    copyIfValid("condition");
    copyIfValid("template");
    copyIfValid("path");
    copyIfValid("order");
  }

  const parsed = targetDesc.configSchema.safeParse(next);
  const finalConfig = parsed.success ? parsed.data : structuredClone(targetDesc.defaultConfig);
  const droppedFields = recordNonDefault(source, sourceDefaults, preserved);

  const patch: Partial<FlowNode> = {
    flowType: targetFlowType,
    config: finalConfig,
    configVersion: targetDesc.version,
    titleKey: targetDesc.titleKey,
    resolvedPorts: undefined,
    ...(!node.customTitle ? { title: tFor(locale, targetDesc.titleKey) } : {}),
  };

  return { patch, droppedFields };
}
