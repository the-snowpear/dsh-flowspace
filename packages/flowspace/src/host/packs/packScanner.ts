import { createHash } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { appendFile, copyFile, lstat, mkdir, readFile, readdir, readlink, realpath, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parsePackManifest, unsupportedContributions } from "../../core/nodes/catalog.ts";
import { tFor } from "../../core/i18n.ts";
import { canonicalJson } from "../../core/utils.ts";
import type { PackManifest } from "../../sdk/index.ts";
import { resolveDshHome } from "../dshHome.ts";
import { SerialQueue } from "../serialQueue.ts";

export interface ScannedPack {
  warnings: string[];
  manifest: PackManifest;
  packDir: string;
  location: "user" | "workspace";
  workspaceRoot?: string;
  codeSha256: string;
  permissionsHash: string;
  files: string[];
  /** Frozen UTF-8 modules from the exact byte set used by codeSha256. Workers never reread disk. */
  sources: Record<string, string>;
  /** Widget HTML is frozen from the same controlled bytes as the approved pack hash. */
  widgets: Record<string, { html: string; surface: "card" | "inspector" | "both" }>;
  /** Complete controlled bytes for immutable process staging; base64 preserves binary resources. */
  filesContent: Record<string, string>;
}
export interface PackScanError {
  packDir: string;
  location: ScannedPack["location"];
  message: string;
  packId?: string;
}
export interface PackScanResult { packs: ScannedPack[]; errors: PackScanError[]; }
export interface PackScanOptions { workspaceRoots: readonly string[]; packageRoot?: string; readOnly?: boolean; }

const ignoredDirectories = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache"]);
const ignoredFiles = new Set([".DS_Store", "Thumbs.db"]);
const ignoreFile = (name: string) => ignoredFiles.has(name) || name.endsWith(".pyc") || name.endsWith(".tmp");
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const inside = (root: string, path: string) => {
  const offset = relative(root, path);
  return offset === "" || offset !== ".." && !offset.startsWith(".." + sep) && !isAbsolute(offset);
};
const utf8Order = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

export function permissionsHash(manifest: Pick<PackManifest, "permissions" | "connections">): string {
  return createHash("sha256").update(canonicalJson({ permissions: manifest.permissions, connections: manifest.connections ?? {} })).digest("hex");
}

/** Collect bytes without evaluating the entry or importing any package module. */
async function controlledFiles(packDir: string): Promise<Map<string, Buffer>> {
  const root = await realpath(packDir);
  const files = new Map<string, Buffer>();
  const visit = async (directory: string, prefix: string, ancestors: ReadonlySet<string>): Promise<void> => {
    const canonical = await realpath(directory);
    if (!inside(root, canonical)) throw new Error("包内链接越过包目录：" + (prefix || "."));
    if (ancestors.has(canonical)) throw new Error("包内目录链接形成循环：" + (prefix || "."));
    const nextAncestors = new Set(ancestors).add(canonical);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name), name = prefix ? prefix + "/" + entry.name : entry.name;
      let info = await lstat(full);
      if (info.isSymbolicLink()) {
        const target = await realpath(full);
        if (!inside(root, target)) throw new Error("包内链接越过包目录：" + name);
        info = await lstat(target);
      }
      if (info.isDirectory()) {
        if (!ignoredDirectories.has(entry.name)) await visit(full, name, nextAncestors);
      } else if (info.isFile()) {
        if (!ignoreFile(entry.name)) files.set(name, await readFile(full));
      }
    }
  };
  await visit(packDir, "", new Set());
  return files;
}

export async function hashPackDirectory(packDir: string): Promise<{ codeSha256: string; files: string[] }> {
  const bytes = await controlledFiles(packDir);
  return hashFiles(bytes);
}

function hashFiles(bytes: Map<string, Buffer>) {
  const files = [...bytes.keys()].sort(utf8Order), hash = createHash("sha256");
  for (const name of files) hash.update(name).update("\0").update(bytes.get(name)!).update("\0");
  return { codeSha256: hash.digest("hex"), files };
}

export async function scanPackDirectory(
  directory: string, location: ScannedPack["location"] = "user", workspaceRoot?: string,
): Promise<ScannedPack> {
  const packDir = await realpath(directory), bytes = await controlledFiles(packDir);
  const manifestBytes = bytes.get("pack.json");
  if (!manifestBytes) throw new Error("节点包缺少 pack.json");
  const manifest = parsePackManifest(JSON.parse(manifestBytes.toString("utf8")));
  const requireEntry = (entry: string, label: string) => {
    const path = resolve(packDir, entry);
    if (!inside(packDir, path)) throw new Error(label + " 越过包目录");
    const name = relative(packDir, path).split(sep).join("/");
    if (!bytes.has(name)) throw new Error(label + " 不存在或被排除：" + entry);
  };
  if (manifest.entry) requireEntry(manifest.entry, "节点入口");
  else if (manifest.contributes.nodes?.length) throw new Error("含节点贡献的包必须声明 entry");
  if (manifest.readOnlyEntry) requireEntry(manifest.readOnlyEntry, "QuickJS readOnlyEntry");
  for (const widget of Object.values(manifest.contributes.widgets ?? {})) requireEntry(widget.entry, "微件入口");
  const moduleExtensions = new Set([".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"]);
  const sources = Object.fromEntries([...bytes].filter(([name]) => moduleExtensions.has(extname(name)))
    .map(([name, content]) => [name, content.toString("utf8")]));
  const widgets = Object.fromEntries(Object.entries(manifest.contributes.widgets ?? {}).map(([id, widget]) => {
    const name = relative(packDir, resolve(packDir, widget.entry)).split(sep).join("/");
    return [id, { html: bytes.get(name)!.toString("utf8"), surface: widget.surface }];
  }));
  const filesContent = Object.fromEntries([...bytes].map(([name, content]) => [name, content.toString("base64")]));
  const warnings = unsupportedContributions.filter(key => Object.keys(manifest.contributes[key] ?? {}).length > 0)
    .map(key => tFor("en", "packs_ignored", { field: "contributes." + key }));
  return { manifest, packDir, location, warnings, ...(workspaceRoot ? { workspaceRoot: resolve(workspaceRoot) } : {}),
    ...hashFiles(bytes), sources, widgets, filesContent, permissionsHash: permissionsHash(manifest) };
}

async function directoryExists(path: string): Promise<boolean> {
  try { return (await lstat(path)).isDirectory(); }
  catch (error) { if (absent(error)) return false; throw error; }
}

/**
 * Some Windows volumes fail `realpath` on a valid junction with UNKNOWN. An unresolvable link
 * falls back to its stored target, read without following it; any other mismatch means stale.
 */
async function sdkLinkCurrent(destination: string, packageRoot: string): Promise<boolean> {
  const wanted = await realpath(packageRoot);
  try { return await realpath(destination) === wanted; }
  catch {
    try { return resolve(dirname(destination), await readlink(destination)) === wanted; }
    catch { return false; }
  }
}

/** Replace only our SDK link, never an existing real package directory or file. */
export async function ensureSdkLink(parent: string, packageRoot: string): Promise<void> {
  const modules = resolve(parent, "node_modules"), destination = resolve(modules, "dsh-flowspace");
  await mkdir(modules, { recursive: true });
  let info;
  try { info = await lstat(destination); } catch (error) { if (!absent(error)) throw error; }
  if (info) {
    if (!info.isSymbolicLink()) throw new Error("SDK 路径已被普通文件或目录占用：" + destination);
    if (await sdkLinkCurrent(destination, packageRoot)) return;
    if (!inside(modules, destination)) throw new Error("SDK 链接路径越界");
    // Windows junctions are removed as links; neither operation traverses the target.
    try { await unlink(destination); }
    catch (error) {
      if (process.platform !== "win32" || !["EPERM", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      await rmdir(destination);
    }
  }
  await symlink(await realpath(packageRoot), destination, process.platform === "win32" ? "junction" : "dir");
}

async function ensureWorkspaceIgnore(workspaceRoot: string): Promise<void> {
  const ignore = join(workspaceRoot, ".flowspace", ".gitignore");
  let previous = "";
  try { previous = await readFile(ignore, "utf8"); } catch (error) { if (!absent(error)) throw error; }
  if (previous.split(/\r?\n/).some(line => line.trim() === "node_modules/")) return;
  if (previous) {
    const backups = join(workspaceRoot, ".flowspace", ".backups");
    await mkdir(backups, { recursive: true });
    await copyFile(ignore, join(backups, "gitignore-" + new Date().toISOString().replace(/[:.]/g, "-")));
    await appendFile(ignore, (previous.endsWith("\n") ? "" : "\n") + "node_modules/\n");
  }
  else await writeFile(ignore, "node_modules/\n");
}

function defaultPackageRoot(): string {
  return dirname(fileURLToPath(import.meta.resolve("dsh-flowspace/package.json")));
}

export async function scanPackRoots(options: PackScanOptions): Promise<PackScanResult> {
  const packageRoot = options.packageRoot ?? defaultPackageRoot();
  const userRoot = join(resolveDshHome(), "flowspace", "packs");
  if (!options.readOnly) {
    await mkdir(userRoot, { recursive: true });
    await ensureSdkLink(userRoot, packageRoot);
  }
  const roots: Array<{ directory: string; location: ScannedPack["location"]; workspaceRoot?: string }> = [];
  if (await directoryExists(userRoot)) roots.push({ directory: userRoot, location: "user" });
  for (const workspaceRoot of [...new Set(options.workspaceRoots.map(root => resolve(root)))]) {
    const directory = join(workspaceRoot, ".flowspace", "packs");
    if (!await directoryExists(directory)) continue;
    if (!options.readOnly) {
      await ensureSdkLink(join(workspaceRoot, ".flowspace"), packageRoot);
      await ensureWorkspaceIgnore(workspaceRoot);
    }
    roots.push({ directory, location: "workspace", workspaceRoot });
  }
  const result: PackScanResult = { packs: [], errors: [] };
  for (const root of roots) {
    for (const entry of await readdir(root.directory, { withFileTypes: true })) {
      if (ignoredDirectories.has(entry.name) || entry.name.startsWith(".")) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const packDir = join(root.directory, entry.name);
      try { result.packs.push(await scanPackDirectory(packDir, root.location, root.workspaceRoot)); }
      catch (error) { result.errors.push({ packDir, location: root.location, message: error instanceof Error ? error.message : String(error) }); }
    }
  }
  result.packs.sort((a, b) => utf8Order(a.packDir, b.packDir));
  const duplicateIds = new Set(result.packs.filter((pack, index, all) => all.some((other, otherIndex) => otherIndex !== index && other.manifest.id === pack.manifest.id)).map(pack => pack.manifest.id));
  for (const pack of result.packs.filter(pack => duplicateIds.has(pack.manifest.id)))
    result.errors.push({ packDir: pack.packDir, packId: pack.manifest.id, location: pack.location, message: "包 ID 在多个目录中重复：" + pack.manifest.id });
  result.packs = result.packs.filter(pack => !duplicateIds.has(pack.manifest.id));
  return result;
}

export async function watchDefinitionRoots(
  roots: string[],
  children: string[],
  schedule: () => void,
  onError?: (error: unknown) => void,
): Promise<FSWatcher[]> {
  const next: FSWatcher[] = [];
  for (const directory of roots) {
    if (!(await directoryExists(directory))) {
      let ancestor = dirname(directory);
      while (!(await directoryExists(ancestor)) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor);
      const watchedAncestor = ancestor;
      next.push(
        watch(watchedAncestor, (_event, filename) => {
          if (!filename || inside(resolve(watchedAncestor, filename.toString()), resolve(directory))) schedule();
        }),
      );
      continue;
    }
    try {
      next.push(watch(directory, { recursive: true }, schedule));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM" && code !== "ENOSYS" && code !== "EINVAL") throw error;
      next.push(watch(directory, schedule));
      for (const child of children.filter((child) => inside(resolve(directory), child)))
        next.push(watch(child, schedule));
    }
  }
  for (const watcher of next) watcher.on("error", (error) => onError?.(error));
  return next;
}

export interface PackScannerOptions {
  workspaceRoots: () => readonly string[];
  onScan: (result: PackScanResult) => void | Promise<void>;
  packageRoot?: string;
  debounceMs?: number;
  onError?: (error: unknown) => void;
}

export class PackScanner {
  private readonly queue = new SerialQueue();
  private watchers: FSWatcher[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private watching = false;
  constructor(private readonly options: PackScannerOptions) {}

  scan(): Promise<PackScanResult> {
    return this.queue.run(async () => {
      if (this.disposed) throw new Error("包扫描器已关闭");
      const result = await scanPackRoots({ workspaceRoots: this.options.workspaceRoots(), packageRoot: this.options.packageRoot });
      if (!this.disposed) {
        if (this.watching) await this.watchRoots(result);
        await this.options.onScan(result);
      }
      return result;
    });
  }

  async start(): Promise<void> { this.watching = true; await this.scan(); }

  private schedule = () => {
    if (this.disposed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.scan().catch(error => this.options.onError?.(error)); }, this.options.debounceMs ?? 250);
    this.timer.unref();
  };

  private async watchRoots(result: PackScanResult): Promise<void> {
    const userRoot = join(resolveDshHome(), "flowspace", "packs");
    const roots = [userRoot, ...this.options.workspaceRoots().map(root => join(root, ".flowspace", "packs"))];
    const next = await watchDefinitionRoots(roots,result.packs.map(pack => pack.packDir),this.schedule,this.options.onError);
    for (const watcher of this.watchers) watcher.close();
    this.watchers = next;
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    for (const watcher of this.watchers) watcher.close();
    this.watchers = [];
  }
}
