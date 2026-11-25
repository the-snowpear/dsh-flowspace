import { readFile, writeFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { JsonObject, JsonValue, NodeFace } from "../../sdk/index.ts";
import type { ScannedPack } from "./packScanner.ts";
import { preparePackStage } from "./packStage.ts";
import { ProcessSupervisor, runSetupCommand, type PackSubprocess, type ProcessCapabilityBridge, type ProcessLaunchSpec } from "./processSupervisor.ts";

export interface NodeRunnerOptions { subprocess(): PackSubprocess | undefined; supervisor: ProcessSupervisor; }

export async function pnpmInvocation(subprocess: PackSubprocess, signal: AbortSignal): Promise<string[]> {
  const launcher = await subprocess.resolveExecutable(process.platform === "win32" ? "pnpm.cmd" : "pnpm", undefined, signal);
  if (process.platform !== "win32" || !/\.(?:cmd|bat)$/i.test(launcher)) return [launcher];
  const require = createRequire(join(dirname(launcher), "flowspace-pnpm-resolver.cjs"));
  let manifest: string;
  try {
    manifest = await realpath(join(dirname(launcher), "node_modules", "pnpm", "package.json"));
  }
  catch {
    try { manifest = require.resolve("pnpm/package.json"); }
    catch { throw new Error("未找到 pnpm JavaScript 入口；请使用官方 Node.js 版 pnpm 安装"); }
  }
  const metadata = JSON.parse(await readFile(manifest, "utf8"));
  const entry = typeof metadata.bin === "string" ? metadata.bin : metadata.bin?.pnpm;
  if (typeof entry !== "string") throw new Error("pnpm 未声明命令入口");
  return [await subprocess.resolveExecutable(process.execPath, undefined, signal), await realpath(join(dirname(manifest), entry))];
}
export class NodeRunner {
  private readonly prepared = new Map<string, Promise<ProcessLaunchSpec>>();
  constructor(private readonly options: NodeRunnerOptions) {}

  prepare(pack: ScannedPack, signal: AbortSignal): Promise<ProcessLaunchSpec> {
    const key = pack.manifest.id + ":" + pack.codeSha256;
    const existing = this.prepared.get(key); if (existing) return existing;
    const work = (async () => {
      signal.throwIfAborted();
      const subprocess = this.options.subprocess(); if (!subprocess) throw new Error("此 DSH 配置没有子进程服务");
      const { stageDir } = await preparePackStage(pack);
      let dependencies: Record<string, unknown> = {};
      try { const metadata = JSON.parse(await readFile(join(stageDir, "package.json"), "utf8")); dependencies = metadata.dependencies ?? {}; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (Object.keys(dependencies).length) {
        const marker = join(stageDir, ".flowspace-node-deps");
        if (await readFile(marker, "utf8").catch(() => "") !== pack.codeSha256) {
          const pnpm = await pnpmInvocation(subprocess, signal);
          await runSetupCommand(subprocess, [...pnpm, "install", "--ignore-scripts", "--ignore-workspace", "--prod", "--lockfile=false", "--node-linker=hoisted"], stageDir, signal);
          await writeFile(marker, pack.codeSha256);
        }
      }
      const executable = await subprocess.resolveExecutable(process.execPath, undefined, signal);
      const runner = fileURLToPath(new URL("./lib/node-pack-runner.js", import.meta.resolve("dsh-flowspace/package.json")));
      return { packId: pack.manifest.id, codeSha256: pack.codeSha256,
        argv: [executable, "--max-old-space-size=" + (pack.manifest.isolation?.memoryLimitMb ?? 256), runner], cwd: stageDir,
        init: { packDir: stageDir, entry: pack.manifest.entry! }, timeoutMs: pack.manifest.isolation?.timeoutMs ?? 30_000 };
    })().finally(() => this.prepared.delete(key));
    this.prepared.set(key, work); return work;
  }

  async run(pack: ScannedPack, face: NodeFace, request: JsonObject, bridge: ProcessCapabilityBridge, signal: AbortSignal): Promise<JsonValue> {
    return this.options.supervisor.request(await this.prepare(pack, signal), face === "actions" ? "node.action" : "node." + face,
      request, bridge, signal, face === "read" ? 2000 : face === "message" ? 10000 : undefined);
  }
}
