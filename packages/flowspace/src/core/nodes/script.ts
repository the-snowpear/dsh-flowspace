import { packPermissions } from "./permissions.ts";
import { z } from "zod";
import type { NodeDescriptor, PortSpec } from "./types.ts";
import { judgeBase } from "./judge/common.ts";

export const scriptType = "flowspace/script";
export const scriptDataTypes = ["text", "list", "record", "signal", "file", "any"] as const;
const port = z.strictObject({
  id: z.string().regex(/^[a-zA-Z][\w.-]*$/),
  label: z.string().optional(),
  dataType: z.enum(scriptDataTypes),
});
export const scriptPermissions = packPermissions.pick({ llm: true, hosts: true, vars: true, files: true });
const defaultCode =
  'export async function run({ inputs }, ctx) {\n  return { outputs: { out: inputs.in ?? "Hello" } };\n}\n';
export const scriptSchema = z.strictObject({
  code: z.string().default(defaultCode),
  inputs: z.array(port).default([{ id: "in", dataType: "text" }]),
  outputs: z.array(port).default([{ id: "out", dataType: "text" }]),
  permissions: scriptPermissions.default({}),
  timeoutMs: z.number().int().min(1).max(30000).optional(),
});
export type ScriptConfig = z.infer<typeof scriptSchema>;
export function scriptPorts(config: ScriptConfig): PortSpec[] {
  const ports = (["in", "out"] as const).flatMap((direction) =>
    (direction === "in" ? config.inputs : config.outputs).map((p) => ({
      ...p,
      direction,
      role: "continuation" as const,
    })),
  );
  if (new Set(ports.map((p) => p.id)).size !== ports.length)
    throw new Error("脚本端口 ID 必须唯一 / Script port IDs must be unique");
  return ports;
}
export const scriptNode: NodeDescriptor<ScriptConfig> = {
  ...judgeBase,
  flowType: scriptType, rootWithoutInput: () => true,
  family: "exec",
  icon: "code",
  titleKey: "script_node",
  descKey: "script_description",
  configSchema: scriptSchema,
  defaultConfig: scriptSchema.parse({}),
  faces: ["run"],
  capabilities: { runsCode: true, emitsStatusEvents: true, acceptsEvents: true },
  ports: (config) => scriptPorts(scriptSchema.parse(config)),
};
