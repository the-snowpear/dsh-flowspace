import assert from "node:assert/strict";
import { on } from "node:events";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Worker } from "node:worker_threads";

const read = (name) => readFile(new URL(name, import.meta.url), "utf8");

await test("the exported script loads and forwards the run contract in QuickJS", { timeout: 15000 }, async (t) => {
  const manifest = JSON.parse(await read("./pack.json"));
  const { flowType, faces } = manifest.contributes.nodes[0];
  assert.deepEqual(faces, ["run"]);
  const sources = { "index.mjs": await read("./index.mjs"), "script.mjs": await read("./script.mjs") };
  const worker = new Worker(new URL("./lib/sandbox-worker.js", import.meta.resolve("dsh-flowspace/package.json")), {
    execArgv: [],
  });
  t.after(() => worker.terminate());
  const messages = on(worker, "message", { signal: t.signal });
  try {
    const [ready] = (await messages.next()).value;
    assert.equal(ready.type, "ready");
    const run = async (entry, modules) => {
      const id = "self-test";
      worker.postMessage({
        type: "call",
        id,
        call: {
          packId: manifest.id,
          packDir: fileURLToPath(new URL(".", import.meta.url)),
          entry,
          sources: modules,
          flowType,
          face: "run",
          isolation: { timeoutMs: 2000 },
          request: { callId: id, stepId: id, runId: "offline", flowType, config: {}, inputs: { fixture: "offline" } },
        },
      });
      for (;;) {
        const [message] = (await messages.next()).value;
        if (message.type === "error") throw Error(message.message);
        if (message.type === "result") return message.result;
        if (message.type === "capability")
          worker.postMessage({ type: "capability.result", id, rpcId: message.rpcId, error: "Offline fixture" });
      }
    };
    // Link the author's real module in QuickJS without performing its application-side effects.
    const probe = `import pack from "./index.mjs"; export default { [${JSON.stringify(flowType)}]: {
      run() { return typeof pack[${JSON.stringify(flowType)}].run; } } };`;
    assert.equal(await run("./probe.mjs", { ...sources, "probe.mjs": probe }), "function");
    // Exercise the real exported entry with a deterministic guest implementation.
    const fixture = `export async function run(request, ctx) { return { value: request.inputs.fixture,
      type: request.flowType, permissions: request.config.permissions, log: typeof ctx.log }; }`;
    assert.deepEqual(await run(manifest.entry, { ...sources, "script.mjs": fixture }), {
      value: "offline",
      type: "flowspace/script",
      permissions: manifest.permissions,
      log: "function",
    });
  } finally {
    await messages.return();
  }
});
