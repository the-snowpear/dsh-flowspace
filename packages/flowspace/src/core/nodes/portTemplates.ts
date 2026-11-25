import type { JsonObject, JsonValue, LocalizedText, PortCondition, PortSpec, PortTemplate, ValueDataType } from "../../sdk/index.ts";
import { canonicalJson } from "../utils.ts";

export function localizedText(text: LocalizedText, locale = "zh"): string {
  return typeof text === "string" ? text : text[locale] ?? text[locale.split("-")[0]] ?? text.en ?? text.zh;
}

function fieldValue(value: unknown, field: string): unknown {
  for (const key of field.split(".")) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

export function matchesPortCondition(condition: PortCondition | undefined, config: JsonObject): boolean {
  if (!condition) return true;
  const value = condition.field === undefined ? undefined : fieldValue(config, condition.field);
  if (Object.hasOwn(condition, "eq") && canonicalJson(value) !== canonicalJson(condition.eq)) return false;
  if (Object.hasOwn(condition, "neq") && canonicalJson(value) === canonicalJson(condition.neq)) return false;
  if (condition.in && !condition.in.some((candidate) => canonicalJson(value) === canonicalJson(candidate))) return false;
  if (condition.notEmpty !== undefined) {
    const present = value !== undefined && value !== null && value !== "" &&
      (!Array.isArray(value) || value.length > 0) &&
      (typeof value !== "object" || value === null || Object.keys(value).length > 0);
    if (present !== condition.notEmpty) return false;
  }
  if (condition.and && !condition.and.every((entry) => matchesPortCondition(entry, config))) return false;
  if (condition.or && !condition.or.some((entry) => matchesPortCondition(entry, config))) return false;
  return !condition.not || !matchesPortCondition(condition.not, config);
}

export interface PortEvaluationOptions {
  resolvedPorts?: readonly PortSpec[];
  groupTypes?: Record<string, ValueDataType>;
}

export function templateGroupTypes(templates: readonly PortTemplate[]): Map<string, ValueDataType[]> {
  const groups = new Map<string, ValueDataType[]>();
  for (const template of templates) {
    if (!template.typeGroup || !template.allowedTypes) continue;
    const current = groups.get(template.typeGroup);
    groups.set(template.typeGroup, current
      ? current.filter((type) => template.allowedTypes!.includes(type))
      : [...new Set(template.allowedTypes)]);
  }
  return groups;
}

/** Evaluate current declarations; only growth and generic bindings hydrate from saved ports. */
export function evalPortTemplates(
  templates: readonly PortTemplate[], config: JsonObject,
  options: PortEvaluationOptions = {},
): PortSpec[] {
  const groups = templateGroupTypes(templates);
  const resolved = options.resolvedPorts ?? [];
  const groupTypes = { ...options.groupTypes };
  for (const [group, allowed] of groups) {
    if (groupTypes[group] !== undefined) continue;
    const prior = resolved.find((port) => port.typeGroup === group && port.dataType !== "any" && allowed.includes(port.dataType));
    if (prior && prior.dataType !== "any") groupTypes[group] = prior.dataType;
  }
  const ports: PortSpec[] = [];
  const add = (template: PortTemplate, id: string, label?: LocalizedText) => {
    if (!id.trim()) throw new Error("Port ID must not be empty");
    if (ports.some((port) => port.id === id && port.role === template.role && port.direction === template.direction)) {
      throw new Error("Duplicate port: " + template.role + "/" + template.direction + "/" + id);
    }
    let dataType = template.kind === "fixed"
      ? template.typeCases?.find((entry) => matchesPortCondition(entry.when, config))?.dataType ?? template.defaultDataType ?? template.dataType ?? "text"
      : template.dataType;
    const allowedTypes = template.typeGroup ? groups.get(template.typeGroup) : undefined;
    const binding = template.typeGroup ? groupTypes[template.typeGroup] : undefined;
    if (binding && allowedTypes?.includes(binding)) dataType = binding;
    ports.push({ id, role: template.role, direction: template.direction, dataType,
      ...(template.typeGroup ? { typeGroup: template.typeGroup } : {}),
      ...(allowedTypes ? { allowedTypes: [...allowedTypes] } : {}),
      ...(label === undefined ? {} : { label }),
      ...(template.kind === "fixed" ? {
        ...(template.purpose ? { purpose: template.purpose } : {}),
        ...(template.labelKey ? { labelKey: template.labelKey } : {}),
        ...(template.fixed ? { fixed: template.fixed } : {}),
      } : {}),
    });
  };
  for (const template of templates) {
    if (!matchesPortCondition(template.when, config)) continue;
    if (template.kind === "fixed") add(template, template.id, template.label);
    else if (template.kind === "each") {
      const items = fieldValue(config, template.field);
      if (items === undefined) continue;
      if (!Array.isArray(items)) throw new Error("Port field must be an array: " + template.field);
      for (const item of items as JsonValue[]) {
        const object = item !== null && typeof item === "object" && !Array.isArray(item) ? item : undefined;
        const rawId = object ? fieldValue(object, template.itemIdField ?? "id") : item;
        if ((typeof rawId !== "string" && typeof rawId !== "number") || !String(rawId).trim()) {
          throw new Error("Port item ID must not be empty: " + template.field);
        }
        const label = object ? fieldValue(object, template.itemLabelField ?? "label") : undefined;
        add(template, (template.idPrefix ?? template.field + ":") + rawId,
          typeof label === "string" || label && typeof label === "object" && !Array.isArray(label)
            ? label as LocalizedText : undefined);
      }
    } else {
      if (!Number.isInteger(template.min) || !Number.isInteger(template.max) || template.min < 0 || template.max < template.min) {
        throw new Error("Invalid grow port range");
      }
      let count = template.min;
      for (const port of resolved) {
        if (port.role !== template.role || port.direction !== template.direction || !port.id.startsWith(template.prefix)) continue;
        const suffix = port.id.slice(template.prefix.length);
        if (/^(0|[1-9][0-9]*)$/.test(suffix)) count = Math.max(count, Number(suffix) + 1);
      }
      for (let index = 0; index < Math.min(count, template.max); index++) add(template, template.prefix + index);
    }
  }
  return ports;
}
