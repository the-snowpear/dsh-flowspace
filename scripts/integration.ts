import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { copyFixturePack, installPack, requests, smoke, waitRun, type Env, type Host } from "./smoke-host.ts";
import type { RestartData } from "./smoke-initial.ts";

async function preparePacks(env: Env) {
  await copyFixturePack(env, "demo.keyword-router");
  await installPack(env, "event-spec", {
    "pack.json": JSON.stringify({
      protocol: 1,
      id: "event-spec",
      version: "1.0.0",
      title: "Event",
      runtime: "sandbox",
      entry: "./index.js",
      permissions: { webhook: true },
      contributes: {
        nodes: [
          {
            flowType: "event-spec/source",
            version: 1,
            title: "Webhook",
            family: "trigger",
            icon: "bolt",
            faces: ["webhook", "sample"],
            configSchema: { type: "object" },
            ports: [{ kind: "fixed", id: "out", role: "continuation", direction: "out", dataType: "text" }],
            capabilities: { resourceOnly: true, emitsTriggerTokens: true },
          },
        ],
      },
    }),
    "index.js":
      'export default {"event-spec/source":{webhook({request}){return {events:[{id:request.headers["x-event-id"],summary:"event",outputs:{out:"event data"}}]}},sample(){return {id:"sample",summary:"preview",outputs:{out:"sample data"}}}}};',
  });
}

async function restored(host: Host) {
  const svc = host.ctx.flowspace;
  const { fixture: f, message } = JSON.parse(await readFile(join(host.home, "restart.json"), "utf8")) as RestartData;
  const snap = svc.snapshot(),
    node = snap.document.nodes.find((n) => n.id === f.node)!;
  assert.equal(snap.document.id, f.doc);
  assert.equal(node.x, 713);
  assert.equal(node.draft, "Persisted smoke draft");
  assert.deepEqual(snap.runs.map((r) => r.id).sort(), [...f.ids].sort());
  const run = snap.runs.find((r) => r.id === f.run)!;
  assert.equal(run.state, "paused");
  assert.deepEqual(
    run.steps.map((s) => s.requestId),
    f.completed,
  );
  assert.deepEqual(await Promise.all(f.sessions.map((id) => requests(host, id))), f.native);
  const { DshAgentAdapter } = await import("../packages/flowspace/src/host/messages/dshAgentAdapter.ts");
  const adapter = new DshAgentAdapter(host.ctx, () => message.node);
  assert.equal(await adapter.confirm(message.envelope, { sessionId: message.node.sessionId! }), "delivered");
  await svc.command({ runId: f.run, action: "resume" });
  await svc.release({ runId: f.run, tokenId: run.tokens.find((t) => !t.ready)!.id, accept: true });
  const done = await waitRun(svc, f.run, ["completed"]);
  assert.equal(done.steps.length, 3);
  assert.deepEqual(
    done.steps.slice(0, 2).map((s) => s.requestId),
    f.completed,
  );
  const after = await Promise.all(f.sessions.map((id) => requests(host, id)));
  assert.deepEqual(after.slice(0, 2), f.native.slice(0, 2));
  assert.deepEqual(after[2], [...f.native[2], done.steps[2].requestId]);
  console.log("PASS cold document, paused run, native request history and message source");
}
await smoke(
  import.meta.filename,
  {
    initial: async (host) => (await import("./smoke-initial.ts")).initial(host),
    restored,
  },
  preparePacks,
);
