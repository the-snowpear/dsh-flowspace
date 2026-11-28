import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { KvTable } from "@deepseek-ai/dsh-storage-domain";
import { scriptType, scriptPorts, scriptSchema, type ScriptConfig } from "../../core/nodes/script.ts";
import { parsePackManifest, scaffoldIdValid } from "../../core/nodes/catalog.ts";
import { canonicalJson } from "../../core/utils.ts";
import type { FlowNode, RunStep } from "../../types.ts";
import type { ExecResult } from "../../core/nodes/types.ts";
import type { PackManifest } from "../../sdk/index.ts";

export const exportRequest = z.strictObject({
  nodeId: z.string(),
  workspace: z.string().min(1),
  id: z.string().refine(scaffoldIdValid),
  title: z.string().trim().min(1),
  description: z.string().optional(),
});
export type ExportScriptRequest = z.infer<typeof exportRequest>;
export function readScript(node: FlowNode) {
  if (node.flowType !== scriptType) throw new Error("请选择脚本节点 / Select a script node");
  const config = scriptSchema.parse(node.config);
  scriptPorts(config);
  return config;
}
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
export function scriptFingerprint(config: ScriptConfig) {
  return sha(canonicalJson([sha(config.code), config.permissions]));
}

export class ScriptGrants {
  constructor(private table: Pick<KvTable<string, string>, "get" | "put" | "delete">) {}
  review(node: FlowNode) {
    const config = readScript(node),
      hash = scriptFingerprint(config);
    const required = Object.keys(config.permissions).length > 0;
    return { hash, required, approved: !required || this.table.get(node.id) === hash };
  }
  async approve(node: FlowNode, expected: string) {
    const { hash } = this.review(node);
    if (hash !== expected) throw new Error("脚本已修改，请重新审阅 / Script changed. Review again.");
    await this.table.put(node.id, hash);
  }
  gate(node: FlowNode, step: RunStep): Extract<ExecResult, { awaiting: unknown }> | undefined {
    const review = this.review(node);
    if (review.approved) return;
    step.executionApproval = { reason: "script", hash: review.hash, approved: false };
    const { code, permissions } = readScript(node);
    return {
      awaiting: {
        humanOnly: true,
        operation: true,
        options: ["execute", "reject"],
        question: `${node.title} · 确认脚本权限 / Review script permissions\n\n${JSON.stringify(permissions, null, 2)}\n\n${code}`,
      },
    };
  }
}

export function scriptManifest(config: ScriptConfig, id: string, title: string, description?: string): PackManifest {
  return parsePackManifest({
    protocol: 1,
    id,
    title,
    description,
    version: "1.0.0",
    runtime: "sandbox",
    entry: "./index.mjs",
    permissions: config.permissions,
    isolation: { timeoutMs: config.timeoutMs ?? 30000 },
    contributes: {
      nodes: [
        {
          flowType: `${id}/script`,
          version: 1,
          family: "exec",
          icon: "code",
          title,
          faces: ["run"],
          configSchema: { type: "object", properties: {}, additionalProperties: false },
          ports: scriptPorts(config).map((p) => ({ kind: "fixed", ...p })),
          capabilities: {
            runsCode: true,
            acceptsEvents: true,
            emitsStatusEvents: true,
            sideEffects: !!(
              config.permissions.llm ||
              config.permissions.vars === "write" ||
              config.permissions.hosts?.length ||
              config.permissions.files === "workspace-write"
            ),
          },
        },
      ],
    },
  });
}

/** The same two frozen modules run before and after export. Only the registry key changes. */
export function scriptSources(config: ScriptConfig, flowType: string) {
  const entry = `import * as script from "./script.mjs";\nconst run = script.run ?? script.default?.run ?? script.default;\nif (typeof run !== "function") throw new Error("Export a run function");\nexport default { [${JSON.stringify(flowType)}]: { run(request, ctx) {\n  return run({ ...request, flowType: ${JSON.stringify(scriptType)}, config: ${JSON.stringify(config)} }, ctx);\n} } };\n`;
  return { "script.mjs": config.code, "index.mjs": entry };
}

export async function scriptPackFiles(config: ScriptConfig, request: ExportScriptRequest) {
  const manifest = scriptManifest(config, request.id, request.title, request.description);
  const sources = scriptSources(config, `${request.id}/script`);
  const template = new URL(
    "./scaffolds/script-export/self.test.mjs",
    import.meta.resolve("dsh-flowspace/package.json"),
  );
  const selfTest = (await readFile(template, "utf8")).replaceAll("\r\n", "\n");
  return { ...sources, "pack.json": JSON.stringify(manifest, null, 2) + "\n", "self.test.mjs": selfTest };
}
