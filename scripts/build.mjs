import { buildAll } from "./compiler.mjs";

await buildAll({ forceTypert: process.argv.includes("--force"), withLicenses: process.argv.includes("--licenses") });
if (import.meta.main) console.log(`build body ${(performance.now() / 1000).toFixed(3)}s`);
