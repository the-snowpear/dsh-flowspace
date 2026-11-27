import type { Context } from "@deepseek-ai/cordis";
import type { FlowNode, FlowspaceDocument, FlowspaceRun } from "../types.ts";
import type { HostGitService } from "./git.ts";
import { triggerConfig } from "../core/nodes/interactions.ts";

type TriggerConfig = ReturnType<typeof triggerConfig.parse>;
export interface BuiltinTriggerDependencies {
  ctx: Context;
  git: HostGitService;
  document(): FlowspaceDocument;
  runs(): readonly FlowspaceRun[];
  path(request: { cwd?: string; path: string }): { base: string; full: string; rel: string };
  changes(): { nodeId: string; columnId?: string; at: number; key: string }[];
}
export async function observeBuiltinTrigger(deps: BuiltinTriggerDependencies, node: FlowNode, config: TriggerConfig): Promise<Record<string, string> | undefined> {
    if (config.mode === "file" && config.path.trim()) {
      const { base, full, rel } = deps.path({ path: config.path, cwd: config.cwd || node.worktreePath || node.cwd });
      const root = await deps.ctx.fs.resolve(base);
      const target = await deps.ctx.fs.resolve(full);
      if (!deps.ctx.fs.contains(root, target)) throw new Error("触发路径超出工作区");
      const info = await deps.ctx.fs.stat(target);
      if (info?.type === "directory") {
        const files = (await deps.ctx.fs.listDir(target)).filter(entry => entry.type === "file");
        return Object.fromEntries(await Promise.all(files.map(async entry => [
          rel === "." || !rel ? entry.name : `${rel.replaceAll("\\", "/")}/${entry.name}`,
          entry.version ?? (await deps.ctx.fs.stat(entry.target))?.version ?? "",
        ])));
      }
      return info ? { [rel]: info.version } : {};
    }
    if (config.mode === "git") {
      const directory = deps.path({ path: ".", cwd: config.cwd || node.worktreePath || node.cwd }).base;
      const status = await deps.git.inspect(directory);
      if (config.match === "commit") return { commit: status.commits[0]?.oid ?? "" };
      if (config.match === "branch") return { branch: status.branch };
      return { git: status.revision };
    }
    if (config.mode === "terminal") {
      const all = deps.runs().flatMap(run => run.steps.filter(step => step.operationResult &&
        (!config.sourceNodeId || step.nodeId === config.sourceNodeId)));
      const found = all.findLast(step => config.match ? new RegExp(config.match, "u").test(step.output ?? "") : step.operationResult!.exitCode !== 0);
      return found ? { terminal: found.id, output: found.output?.slice(0, 512) ?? "" } : {};
    }
    if (config.mode === "container") {
      const board = deps.document().nodes.find(node => node.id === config.sourceNodeId && node.kind === "board");
      if (board) return Object.fromEntries((board.columns ?? [])
        .filter(column => !config.match || config.match === column.id)
        .flatMap(column => column.cards.map(card => [card.id, column.id])));
      const found = deps.changes().findLast(change => (!config.sourceNodeId || change.nodeId === config.sourceNodeId) &&
        (!config.match || change.columnId === config.match));
      return found ? { container: found.key, at: String(found.at) } : {};
    }
  }
