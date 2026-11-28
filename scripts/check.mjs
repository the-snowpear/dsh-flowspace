import { buildAll } from "./compiler.mjs";
import { typecheck } from "./typecheck.mjs";
import { runTests } from "./test-runner.mjs";

const full = process.argv.includes("--full");
await buildAll({ forceTypert: full, withLicenses: full });
const [types, tests] = await Promise.all([typecheck(), runTests(full ? ["--all"] : ["--fast"])]);
process.exitCode = types || tests;
if (import.meta.main) console.log(`check body ${(performance.now() / 1000).toFixed(3)}s`);
