import { runNode } from "./node-process.mjs";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
export async function typecheck(flags = []) {
  const sides = ["host", "client"].filter((side) => !flags.length || flags.includes(`--${side}`));
  if (!sides.length) throw new Error("Expected --host or --client");
  await mkdir(resolve(root, ".local"), { recursive: true });

  const results = await Promise.all(
    sides.map((side) =>
      runNode(
        [
          tsc,
          "-p",
          `packages/flowspace/tsconfig.${side}.json`,
          "--noEmit",
          "--incremental",
          "--tsBuildInfoFile",
          `.local/tsc-${side}.tsbuildinfo`,
        ],
        root,
      ),
    ),
  );
  return results.find((result) => result.code !== 0)?.code ?? 0;
}

if (import.meta.main) process.exitCode = await typecheck(process.argv.slice(2));
if (import.meta.main) console.log(`typecheck body ${(performance.now() / 1000).toFixed(3)}s`);
