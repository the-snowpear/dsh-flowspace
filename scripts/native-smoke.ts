import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { canBindPort } from "./environment.mjs";
import { cases, printResult, RESULT_PREFIX, SmokeSkip } from "./native-smoke-cases.ts";

// Pack, slot and message features against a real rc.3 Host with the deterministic model.
// rc.3 owns process exit during profile disposal, so every case (and restart stage) gets its own process.
const [caseName, environmentName, port] = process.argv.slice(2);
if (caseName) {
  const smoke = cases[caseName];
  assert.ok(smoke, "Unknown native smoke case: " + caseName);
  try {
    await smoke.run({ name: environmentName, port: Number(port) });
  } catch (error) {
    if (!(error instanceof SmokeSkip)) throw error;
    printResult("skipped", error.message);
  }
} else {
  const only = process.env.FLOWSPACE_SMOKE_ONLY?.split(",").filter(Boolean);
  const report: { name: string; status: string; summary: string }[] = [];
  for (const [name, smoke] of Object.entries(cases)) {
    if (only && !only.includes(name)) continue;
    const environment = `smoke-${name}-${Date.now()}`;
    for (let stage = 0; stage < (smoke.stages ?? 1); stage++) {
      const address = await canBindPort(0);
      assert.ok(address.ok && address.port, "The smoke Host needs a local port");
      const child = spawnSync(process.execPath, ["--import", "tsx", import.meta.filename, name, environment, String(address.port)], {
        encoding: "utf8", windowsHide: true, timeout: 300_000, killSignal: "SIGKILL",
        env: { ...process.env, FLOWSPACE_SMOKE_STAGE: String(stage) },
      });
      const line = child.stdout?.split(/\r?\n/).find((text) => text.startsWith(RESULT_PREFIX));
      const result = line ? JSON.parse(line.slice(RESULT_PREFIX.length)) as { status: string; summary: string } : undefined;
      const label = name + (stage ? ` (stage ${stage + 1})` : "");
      if (child.status !== 0 || !result) {
        process.stdout.write(child.stdout ?? "");
        process.stderr.write(child.stderr ?? "");
        throw new Error(`${label} failed with ${child.error?.message ?? child.signal ?? child.status}`);
      }
      report.push({ name: label, ...result });
      console.log(`${result.status === "passed" ? "PASS" : "SKIP"} ${label}: ${result.summary}`);
    }
  }
  assert.ok(report.length, "No native smoke case ran");
  console.log(JSON.stringify({ model: "deterministic fixture; real DSH runtime", report }, null, 2));
}
