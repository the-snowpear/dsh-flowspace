import { randomUUID, createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile, lstat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDshHome } from "../dshHome.ts";
import { ensureSdkLink, type ScannedPack } from "./packScanner.ts";

export interface PackStage { stageDir: string; entryPath: string; }
const staging = new Map<string, Promise<PackStage>>();
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
function targetFor(root: string, name: string): string {
  const target = resolve(root, name), path = relative(root, target);
  if (isAbsolute(name) || path === ".." || path.startsWith(".." + sep) || isAbsolute(path)) throw new Error("进程包资源路径越界");
  return target;
}
function snapshotHash(pack: ScannedPack): string {
  const hash = createHash("sha256");
  for (const name of Object.keys(pack.filesContent).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))))
    hash.update(name).update("\0").update(Buffer.from(pack.filesContent[name], "base64")).update("\0");
  return hash.digest("hex");
}

/**
 * Directory names keep a short hash prefix so dependency trees stay under Windows MAX_PATH;
 * the full hash in the stage marker still decides whether a cached directory is reused.
 */
export function packCacheKey(codeSha256: string): string { return codeSha256.slice(0, 16); }

/** Materialize exactly the admitted byte snapshot into a hash-addressed cache. */
export function preparePackStage(pack: ScannedPack, packageRoot = dirname(fileURLToPath(import.meta.resolve("dsh-flowspace/package.json")))): Promise<PackStage> {
  const cache = join(resolveDshHome(), "flowspace", "cache"), stageDir = join(cache, packCacheKey(pack.codeSha256));
  const key = stageDir + "\0" + packageRoot;
  const current = staging.get(key); if (current) return current;
  const operation = (async () => {
    if (snapshotHash(pack) !== pack.codeSha256) throw new Error("进程包冻结资源与授权哈希不一致");
    await mkdir(cache, { recursive: true });
    let complete = false;
    try { complete = (await readFile(join(stageDir, ".flowspace-stage"), "utf8")) === pack.codeSha256; } catch (error) { if (!missing(error)) throw error; }
    if (!complete) {
      const temporary = join(cache, ".staging-" + randomUUID()); await mkdir(temporary);
      for (const [name, bytes] of Object.entries(pack.filesContent)) {
        const target = targetFor(temporary, name); await mkdir(dirname(target), { recursive: true }); await writeFile(target, Buffer.from(bytes, "base64"));
      }
      await writeFile(join(temporary, ".flowspace-stage"), pack.codeSha256);
      try { await rename(temporary, stageDir); }
      catch (error) {
        if (!["EEXIST", "ENOTEMPTY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "") ||
          await readFile(join(stageDir, ".flowspace-stage"), "utf8").catch(() => "") !== pack.codeSha256) throw error;
      }
    }
    for (const [name, bytes] of Object.entries(pack.filesContent)) {
      const target = targetFor(stageDir, name), info = await lstat(target);
      if (!info.isFile() || info.isSymbolicLink() || !(await readFile(target)).equals(Buffer.from(bytes, "base64")))
        throw new Error("缓存的进程包资源已变化，请重载或清理此缓存：" + name);
    }
    await ensureSdkLink(stageDir, packageRoot);
    return { stageDir, entryPath: targetFor(stageDir, pack.manifest.entry ?? "index.js") };
  })().finally(() => staging.delete(key));
  staging.set(key, operation); return operation;
}
