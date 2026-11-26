import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ScannedPack } from "./packScanner.ts";
import type { JsonObject, JsonValue, NodeFace } from "../../sdk/index.ts";
import { packCacheKey, preparePackStage } from "./packStage.ts";
import { runSetupCommand, type PackSubprocess, type ProcessLaunchSpec, type ProcessCapabilityBridge, type ProcessSupervisor } from "./processSupervisor.ts";
import { resolveDshHome } from "../dshHome.ts";

export interface PythonRunnerOptions {
  subprocess(): PackSubprocess | undefined;
  python?: string;
  packageRoot?: string;
  supervisor?: ProcessSupervisor;
}
const runnerPath = fileURLToPath(new URL("./python/py_runner.py", import.meta.resolve("dsh-flowspace/package.json")));

function versionMatches(version: string, requirement: string): boolean {
  const installed = version.split(".").map(Number);
  return requirement.split(",").every(clause => {
    const rule = /^\s*(>=|>|<=|<|==|~=)?\s*(\d+(?:\.\d+){0,2})\s*$/.exec(clause);
    if (!rule) throw new Error("Python requires 目前支持逗号分隔的数字版本比较，例如 >=3.10,<4");
    const expected = rule[2].split(".").map(Number);
    const compare = (a: number[], b: number[]) => {
      for (let index = 0; index < 3; index++) { const diff = (a[index] ?? 0) - (b[index] ?? 0); if (diff) return Math.sign(diff); }
      return 0;
    };
    const diff = compare(installed, expected);
    switch (rule[1] ?? "==") {
      case ">=": return diff >= 0;
      case ">": return diff > 0;
      case "<=": return diff <= 0;
      case "<": return diff < 0;
      case "~=": return diff >= 0 && installed[0] === expected[0] && (expected.length < 3 || installed[1] === expected[1]);
      default: return diff === 0;
    }
  });
}


export function pythonDependencyArgs(executable: string, dependencies: readonly string[]): string[] {
  if (dependencies.some(value => value.startsWith("-") || /(?:git\+|file:|\.tar\.gz(?:#|$)|\.zip(?:#|$))/i.test(value)))
    throw new Error("Python 依赖必须为可获取的 wheel 需求，不支持源码包、路径或 pip 参数");
  return [executable, "-X", "utf8", "-I", "-m", "pip", "install", "--disable-pip-version-check", "--only-binary=:all:", "--", ...dependencies];
}

/** Prepare one admitted Python pack without executing author code or permitting source-built dependencies. */
export class PythonRunner {
  private readonly preparing = new Map<string, Promise<ProcessLaunchSpec>>();
  constructor(private readonly options: PythonRunnerOptions) {}
  prepare(pack: ScannedPack, signal: AbortSignal): Promise<ProcessLaunchSpec> {
    signal.throwIfAborted();
    const key = pack.manifest.id + ":" + pack.codeSha256;
    const current = this.preparing.get(key);
    if (current) return current;
    const work = this.preparePack(pack, signal).finally(() => this.preparing.delete(key));
    this.preparing.set(key, work);
    return work;
  }
  private async preparePack(pack: ScannedPack, signal: AbortSignal): Promise<ProcessLaunchSpec> {
    if (pack.manifest.runtime !== "python") throw new Error("PythonRunner requires a python pack");
    const subprocess = this.options.subprocess();
    if (!subprocess) throw new Error("此 DSH 配置没有子进程服务");
    const python = await subprocess.resolveExecutable(this.options.python ?? "python", undefined, signal);
    const { stageDir } = await preparePackStage(pack, this.options.packageRoot);
    const version = await runSetupCommand(subprocess, [python, "-X", "utf8", "-I", "-c",
      "import sys; print('.'.join(map(str,sys.version_info[:3])))"], stageDir, signal);
    const installed = version.stdout.trim();
    if (!/^\d+\.\d+\.\d+$/.test(installed) || !versionMatches(installed, pack.manifest.python?.requires ?? ">=3.10"))
      throw new Error("Python 版本不符合节点包要求：" + installed + " / " + (pack.manifest.python?.requires ?? ">=3.10"));
    const venv = resolve(resolveDshHome(), "flowspace", "python", pack.manifest.id, packCacheKey(pack.codeSha256));
    const executable = join(venv, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
    const marker = join(venv, ".flowspace-ready.json");
    const dependencies = pack.manifest.python?.dependencies ?? [];
    const signature = JSON.stringify({ python, installed, dependencies });
    const ready = await readFile(marker, "utf8").catch(() => "");
    if (ready !== signature) {
      await mkdir(venv, { recursive: true });
      await runSetupCommand(subprocess, [python, "-X", "utf8", "-I", "-m", "venv", venv], stageDir, signal);
      if (dependencies.length) {
        await runSetupCommand(subprocess, pythonDependencyArgs(executable, dependencies), stageDir, signal);
      }
      signal.throwIfAborted();
      await writeFile(marker, signature);
    }
    return {
      packId: pack.manifest.id, codeSha256: pack.codeSha256, cwd: stageDir,
      argv: [executable, "-X", "utf8", "-I", "-u", this.options.packageRoot ? join(this.options.packageRoot, "python/py_runner.py") : runnerPath],
      init: { packDir: stageDir, entry: pack.manifest.entry ?? "./nodes.py", memoryLimitMb: pack.manifest.isolation?.memoryLimitMb ?? 256 },
      timeoutMs: pack.manifest.isolation?.timeoutMs ?? 30000,
    };
  }
  async run(pack: ScannedPack, face: NodeFace, request: JsonObject, bridge: ProcessCapabilityBridge, signal: AbortSignal): Promise<JsonValue> {
    if (!this.options.supervisor) throw new Error("Python runner requires a process supervisor");
    return this.options.supervisor.request(await this.prepare(pack, signal), face === "actions" ? "node.action" : "node." + face,
      request, bridge, signal, face === "read" ? 2000 : face === "message" ? 10000 : undefined);
  }

}
