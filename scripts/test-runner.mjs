import { runNode } from "./node-process.mjs";
import { readdir, stat } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { basename, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const testDir = resolve(root, "packages/flowspace/test");
async function discover(heavy, selected) {
  if (selected.length) return selected.filter((file) => file.endsWith(".heavy.test.ts") === heavy);
  const dir = heavy ? resolve(testDir, "heavy") : testDir;
  const suffix = heavy ? ".heavy.test.ts" : ".test.ts";
  return (await readdir(dir))
    .filter((file) => file.endsWith(suffix))
    .sort()
    .map((file) => resolve(dir, file));
}

async function runShard(files, label) {
  const started = performance.now();
  const { code, signal, stdout, stderr } = await runNode(
    ["--import", "tsx", "--test", "--test-isolation=none", "--test-reporter=tap", ...files],
    root,
    true,
  );
  const stats = Object.fromEntries(
    [...stdout.matchAll(/^# (tests|pass|fail|skipped) (\d+)\s*$/gm)].map(([, name, count]) => [name, Number(count)]),
  );
  const ok = code === 0 && stats.tests > 0;
  if (!ok) {
    process.stdout.write(stdout);
    process.stderr.write(stderr);
  }
  console.log(
    `${label}: ${ok ? "PASS" : `FAIL (${signal ?? code})`}, ${files.length} files, ${stats.pass ?? 0} pass, ${stats.fail ?? 0} fail, ${stats.skipped ?? 0} skipped (${((performance.now() - started) / 1000).toFixed(2)}s)`,
  );
  return ok;
}

async function run(heavy, selected, parallelism, override) {
  const start = performance.now();
  const files = await discover(heavy, selected);
  if (!files.length) throw new Error(`No ${heavy ? "heavy" : "fast"} test files`);
  let ok = true;
  if (heavy) {
    // Keep the Git inspection and process crash/restart suites on separate workers.
    const first = new Set(["git-service.heavy.test.ts", "pack-process.heavy.test.ts"]);
    const queue = files.toSorted((a, b) => Number(first.has(basename(b))) - Number(first.has(basename(a))));
    async function worker() {
      while (queue.length) {
        const file = queue.shift();
        if (!(await runShard([file], basename(file)))) ok = false;
      }
    }
    await Promise.all(Array.from({ length: Math.min(2, parallelism, files.length) }, worker));
  } else {
    const count = files.length <= 6 && override === undefined ? 1 : Math.min(files.length, parallelism);
    const shards = Array.from({ length: count }, () => []);
    const weights = shards.map(() => 0);
    const sizes = await Promise.all(files.map(async (file) => ({ file, bytes: (await stat(file)).size })));
    for (const { file, bytes } of sizes.sort((a, b) => b.bytes - a.bytes)) {
      const i = weights.indexOf(Math.min(...weights));
      shards[i].push(file);
      weights[i] += bytes;
    }
    ok = (await Promise.all(shards.map((shard, i) => runShard(shard, `fast ${i + 1}/${count}`)))).every(Boolean);
  }
  console.log(`${heavy ? "Heavy" : "Fast"}: ${files.length} files in ${((performance.now() - start) / 1000).toFixed(2)}s`);
  return ok ? 0 : 1;
}

export async function runTests(args = []) {
  const selected = args.filter((arg) => !arg.startsWith("--")).map((file) => resolve(file));
  const override = args.find((arg) => arg.startsWith("--shards="))?.slice(9);
  const parallelism = override === undefined ? Math.min(4, Math.max(1, availableParallelism() - 1)) : Number(override);
  if (!Number.isSafeInteger(parallelism) || parallelism < 1) throw new Error("--shards requires a positive integer");
  const modes = selected.length
    ? [...new Set(selected.map((file) => file.endsWith(".heavy.test.ts")))].sort()
    : args.includes("--all")
      ? [false, true]
      : [args.includes("--heavy")];
  let status = 0;
  for (const heavy of modes) status |= await run(heavy, selected, parallelism, override);
  return status;
}

if (import.meta.main) process.exitCode = await runTests(process.argv.slice(2));
