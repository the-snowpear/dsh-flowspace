import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import nativeFs from "node:fs";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { resolveDshHome as officialResolve } from "@deepseek-ai/dsh-home-paths";
import { resolveDshHome } from "../src/host/dshHome.ts";
import { ensureSdkLink, hashPackDirectory, PackScanner, scanPackDirectory, scanPackRoots } from "../src/host/packs/packScanner.ts";
import type { PackManifest } from "../src/sdk/index.ts";

const packageRoot = dirname(fileURLToPath(import.meta.resolve("dsh-flowspace/package.json")));
const manifest = (id = "scanner-spec"): PackManifest => ({ protocol: 1, id, version: "1.0.0", title: "Scanner", runtime: "sandbox",
  entry: "./index.ts", permissions: {}, contributes: { nodes: [{ flowType: `${id}/node`, version: 1, family: "data", icon: "braces",
    title: "Node", faces: ["run"], configSchema: { type: "object" }, capabilities: {},
    ports: [{ kind: "fixed", id: "out", role: "continuation", direction: "out", dataType: "text" }] }] } });

async function temporary(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "flowspace-pack-scanner-"));
  const expected = resolve(directory);
  t.after(async () => {
    assert.equal(resolve(directory), expected);
    assert.ok(expected.startsWith(resolve(tmpdir())));
    await rm(expected, { recursive: true, force: true });
  });
  return directory;
}
async function writePack(directory: string, id = "scanner-spec", code = "globalThis.SHOULD_NOT_RUN = true; throw new Error('must stay static');") {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "pack.json"), JSON.stringify(manifest(id), null, 2));
  await writeFile(join(directory, "index.ts"), code);
}
function home(t: TestContext, directory: string) {
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = directory;
  t.after(() => { if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous; });
}

test("dynamic DSH home resolution matches published rc.3 for blank, relative, tilde and spaced overrides", t => {
  const previous = process.env.DSH_HOME;
  t.after(() => { if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous; });
  for (const value of [undefined, "", "   ", "relative-dsh", "~", "~/dsh-fixture", "~\\dsh-fixture", " path with spaces "]) {
    if (value === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = value;
    assert.equal(resolveDshHome(), officialResolve(), String(value));
  }
});

test("static scanning never executes entry code and hashes deterministic UTF-8 sorted paths and bytes", async t => {
  const directory = await temporary(t); await writePack(directory);
  await mkdir(join(directory, "nested"));
  await writeFile(join(directory, "nested", "中文.txt"), "content");
  const scanned = await scanPackDirectory(directory);
  assert.equal((globalThis as { SHOULD_NOT_RUN?: boolean }).SHOULD_NOT_RUN, undefined);
  const expected = createHash("sha256");
  for (const name of [...scanned.files].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))))
    expected.update(name).update("\0").update(await readFile(join(directory, name))).update("\0");
  assert.equal(scanned.codeSha256, expected.digest("hex"));
  assert.ok(scanned.files.includes("pack.json"));
  assert.equal(scanned.sources["index.ts"], await readFile(join(directory, "index.ts"), "utf8"));
  assert.equal(scanned.sources["nested/中文.txt"], undefined);
  assert.equal(scanned.codeSha256, (await scanPackDirectory(directory)).codeSha256);
  await writeFile(join(directory, "nested", "中文.txt"), "changed");
  assert.notEqual(scanned.codeSha256, (await scanPackDirectory(directory)).codeSha256);
});

test("execution sources remain the exact scanned modules when files change before execution", async t => {
  const directory = await temporary(t); await writePack(directory, "scanner-spec", "export default 'approved';");
  await mkdir(join(directory, "nested"));
  await writeFile(join(directory, "nested", "helper.mts"), "export const value = 'approved helper';");
  const scanned = await scanPackDirectory(directory);
  await writeFile(join(directory, "index.ts"), "export default 'changed';");
  await writeFile(join(directory, "nested", "helper.mts"), "export const value = 'changed helper';");
  const current = await scanPackDirectory(directory);
  assert.equal(scanned.sources["index.ts"], "export default 'approved';");
  assert.equal(scanned.sources["nested/helper.mts"], "export const value = 'approved helper';");
  assert.notEqual(current.codeSha256, scanned.codeSha256);
  assert.notDeepEqual(current.sources, scanned.sources);
});

test("widget HTML stays bound to the approved scan even when the entry changes before publication", async t => {
  const directory = await temporary(t); await writePack(directory);
  const declaration = manifest(); declaration.contributes.widgets = { view: { entry: "./widget.html", surface: "both" } };
  await writeFile(join(directory, "pack.json"), JSON.stringify(declaration));
  await writeFile(join(directory, "widget.html"), "<p>approved widget</p>");
  const approved = await scanPackDirectory(directory);
  await writeFile(join(directory, "widget.html"), "<script>changed()</script>");
  const changed = await scanPackDirectory(directory);
  assert.deepEqual(approved.widgets, { view: { html: "<p>approved widget</p>", surface: "both" } });
  assert.notEqual(approved.codeSha256, changed.codeSha256);
  assert.equal(changed.widgets.view.html, "<script>changed()</script>");
});

test("all specified caches and temporary files are excluded without hiding source changes", async t => {
  const directory = await temporary(t); await writePack(directory);
  const before = await hashPackDirectory(directory);
  for (const name of [".git", "node_modules", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache"]) {
    await mkdir(join(directory, name)); await writeFile(join(directory, name, "ignored.js"), "ignored");
  }
  for (const name of ["cache.pyc", "scratch.tmp", ".DS_Store", "Thumbs.db"]) await writeFile(join(directory, name), "ignored");
  assert.deepEqual(await hashPackDirectory(directory), before);
  await writeFile(join(directory, "important.py"), "not ignored");
  assert.notEqual((await hashPackDirectory(directory)).codeSha256, before.codeSha256);
});

test("external junctions and loops are rejected while internal links are hashed at their relative names", async t => {
  const root = await temporary(t), directory = join(root, "pack"), outside = join(root, "outside");
  await writePack(directory); await mkdir(outside); await writeFile(join(outside, "payload.js"), "outside");
  await symlink(outside, join(directory, "escape"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(scanPackDirectory(directory), /链接越过/);
  await rm(join(directory, "escape"));
  await mkdir(join(directory, "inside")); await writeFile(join(directory, "inside", "data.txt"), "inside");
  await symlink(join(directory, "inside"), join(directory, "alias"), process.platform === "win32" ? "junction" : "dir");
  const scanned = await scanPackDirectory(directory);
  assert.ok(scanned.files.includes("alias/data.txt"));
  await symlink(directory, join(directory, "inside", "loop"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(scanPackDirectory(directory), /循环/);
});

test("dual roots create editor SDK links only for existing workspace pack roots and preserve gitignore", async t => {
  const root = await temporary(t), dsh = join(root, "dsh"), workspace = join(root, "workspace"), empty = join(root, "empty");
  home(t, dsh); await mkdir(workspace); await mkdir(empty);
  await writePack(join(dsh, "flowspace", "packs", "user"), "user-pack");
  await writePack(join(workspace, ".flowspace", "packs", "project"), "workspace-pack");
  await writeFile(join(workspace, ".flowspace", ".gitignore"), "# authored ignore\ncache/\n");
  const result = await scanPackRoots({ workspaceRoots: [workspace, empty], packageRoot });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.packs.map(pack => pack.location).sort(), ["user", "workspace"]);
  assert.equal(await realpath(join(dsh, "flowspace", "packs", "node_modules", "dsh-flowspace")), await realpath(packageRoot));
  assert.equal(await realpath(join(workspace, ".flowspace", "node_modules", "dsh-flowspace")), await realpath(packageRoot));
  assert.equal(await readFile(join(workspace, ".flowspace", ".gitignore"), "utf8"), "# authored ignore\ncache/\nnode_modules/\n");
  await assert.rejects(readFile(join(empty, ".flowspace", ".gitignore")), { code: "ENOENT" });
  await scanPackRoots({ workspaceRoots: [workspace], packageRoot });
  assert.equal((await readFile(join(workspace, ".flowspace", ".gitignore"), "utf8")).match(/node_modules\//g)?.length, 1);
});

test("duplicate pack IDs fail both candidates and SDK setup refuses to overwrite a real directory", async t => {
  const root = await temporary(t); home(t, join(root, "dsh"));
  await writePack(join(resolveDshHome(), "flowspace", "packs", "a"));
  await writePack(join(resolveDshHome(), "flowspace", "packs", "b"));
  const result = await scanPackRoots({ workspaceRoots: [], packageRoot });
  assert.equal(result.packs.length, 0); assert.equal(result.errors.length, 2);
  assert.ok(result.errors.every(error => error.packId === "scanner-spec"));
  const parent = join(root, "occupied"); await mkdir(join(parent, "node_modules", "dsh-flowspace"), { recursive: true });
  await writeFile(join(parent, "node_modules", "dsh-flowspace", "preserve"), "data");
  await assert.rejects(ensureSdkLink(parent, packageRoot), /普通文件或目录/);
  assert.equal(await readFile(join(parent, "node_modules", "dsh-flowspace", "preserve"), "utf8"), "data");
});

test("watching coalesces source edits and closes all watches on disposal", async t => {
  const root = await temporary(t); home(t, join(root, "dsh"));
  const directory = join(resolveDshHome(), "flowspace", "packs", "a"); await writePack(directory);
  const hashes: string[] = [], errors: unknown[] = [];
  const scanner = new PackScanner({ workspaceRoots: () => [], packageRoot, onScan: result => { hashes.push(result.packs[0].codeSha256); }, onError: error => errors.push(error) });
  t.after(() => scanner.dispose()); await scanner.start();
  const first = hashes[0];
  await writeFile(join(directory, "index.ts"), "one"); await writeFile(join(directory, "index.ts"), "two");
  const deadline = Date.now() + 5000;
  while (hashes.length === 1 && Date.now() < deadline) await delay(50);
  assert.equal(hashes.length, 2); assert.notEqual(hashes[1], first); assert.deepEqual(errors, []);
  scanner.dispose(); await writeFile(join(directory, "index.ts"), "three"); await delay(400);
  assert.equal(hashes.length, 2);
});

test("watching discovers a workspace pack directory created after startup", async t => {
  const root = await temporary(t); home(t, join(root, "dsh"));
  const workspace = join(root, "workspace"); await mkdir(workspace);
  const found: string[][] = [], errors: unknown[] = [];
  const scanner = new PackScanner({ workspaceRoots: () => [workspace], packageRoot,
    onScan: result => { found.push(result.packs.map(pack => pack.manifest.id)); }, onError: error => errors.push(error) });
  t.after(() => scanner.dispose()); await scanner.start();
  assert.equal(found.length, 1); assert.equal(found[0].length, 0);
  await writePack(join(workspace, ".flowspace", "packs", "new"), "late-workspace-pack");
  const deadline = Date.now() + 5000;
  while (!found.some(ids => ids.includes("late-workspace-pack")) && Date.now() < deadline) await delay(50);
  assert.ok(found.some(ids => ids.includes("late-workspace-pack")));
  assert.deepEqual(errors, []);
});

test("unavailable recursive watching falls back to root and pack-level native watches", async t => {
  const root = await temporary(t); home(t, join(root, "dsh"));
  const directory = join(resolveDshHome(), "flowspace", "packs", "a"); await writePack(directory);
  const watched: string[] = []; let closed = 0;
  const mock = t.mock.method(nativeFs, "watch", ((path: string, options: unknown) => {
    if (typeof options === "object" && options && "recursive" in options)
      throw Object.assign(new Error("recursive unavailable"), { code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM" });
    watched.push(resolve(path));
    return Object.assign(new EventEmitter(), { close() { closed++; } });
  }) as typeof nativeFs.watch);
  syncBuiltinESMExports();
  const scanner = new PackScanner({ workspaceRoots: () => [], packageRoot, onScan() {} });
  try {
    await scanner.start();
    assert.deepEqual(watched, [resolve(dirname(directory)), resolve(directory)]);
  } finally {
    scanner.dispose(); mock.mock.restore(); syncBuiltinESMExports();
  }
  assert.equal(closed, 2);
});
