import { z } from "zod";
import type { NodeDescriptor } from "../types.ts";
import type { PortCondition, PortTemplate } from "../../../sdk/index.ts";

const reservedPorts = new Set(["in", "ref", "out", "else", "error", "timeout", "skip"]);

export const branchSchema = z.object({
  id: z.string().trim().min(1).refine(id => !reservedPorts.has(id), "分支 ID 与固定端口重名"),
  label: z.string().trim().min(1),
});

export function uniqueIds(branches: { id: string }[]): boolean {
  return new Set(branches.map(branch => branch.id)).size === branches.length;
}

export const judgeBase = {
  version: 1,
  family: "logic",
  icon: "logic-branch",
  size: { compact: [256, 96], full: [312, 200] },
  quickCreate: { canvas: true, afterContinuationOut: true },
  experimental: true,
} satisfies Pick<NodeDescriptor, "version" | "family" | "icon" | "size" | "quickCreate" | "experimental">;

export function judgePortTemplates(field: string, extra?: "else" | "timeout", when?: PortCondition): PortTemplate[] {
  return [
    { kind: "fixed", id: "in", direction: "in", role: "continuation", dataType: "text" },
    { kind: "fixed", id: "ref", direction: "in", role: "reference", dataType: "text" },
    { kind: "each", field, idPrefix: "", direction: "out", role: "continuation", dataType: "text" },
    ...(extra ? [{ kind: "fixed" as const, id: extra, direction: "out" as const, role: "continuation" as const,
      dataType: "text" as const, labelKey: "flow_" + extra, ...(when ? { when } : {}) }] : []),
    { kind: "fixed", id: "error", direction: "out", role: "continuation", dataType: "text", labelKey: "flow_error", fixed: "error" },
  ];
}
