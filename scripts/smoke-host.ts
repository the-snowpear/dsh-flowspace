import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { boot, canBindPort, prepare, root } from "./environment.mjs";
import type { FlowNode, FlowspaceRun, MessageLink } from "../packages/flowspace/src/types.ts";

export type Host = Awaited<ReturnType<typeof boot>>;
export type Env = Awaited<ReturnType<typeof prepare>>;
export async function until<T>(read: () => T | Promise<T>, done: (value: T) => boolean, timeoutMs = 20_000): Promise<T> {
  const end = performance.now() + timeoutMs;
  let value = await read();
  while (!done(value)) {
    if (performance.now() >= end) throw new Error(`Timed out waiting for ${done}`);
    await delay(40);
    value = await read();
  }
  return value;
}
export async function waitRun(
  svc: Host["ctx"]["flowspace"],
  id: string,
  states: FlowspaceRun["state"][],
  timeoutMs = 30_000,
): Promise<FlowspaceRun> {
  const signal = AbortSignal.timeout(timeoutMs);
  for await (const snapshot of svc.follow(signal)) {
    const run = snapshot.runs.find((run) => run.id === id);
    if (run && states.includes(run.state)) return run;
    if (run?.state === "error") throw Error(JSON.stringify(run.steps.map((step) => step.error)));
  }
  throw Error(`Run ${id} did not reach ${states.join(" or ")}`);
}
export async function requests(host: Host, session: string) {
  using log = await host.ctx.sessionQuery.observeSession(session);
  return log.events
    .filter((e) => e.type === "user/message")
    .map((e) => e.data.source.rpcId)
    .filter(Boolean);
}

export async function liveAgent(host: Host, sessionId: string) {
  const result = await host.ctx.sessionController.resolveAgent(sessionId);
  if (result.error) throw result.error;
  return result.agent;
}
export const toolCall = (agent: unknown, callId: string = crypto.randomUUID()) =>
  ({ agent, signal: new AbortController().signal, callId }) as never;
export async function installPack(env: Env, id: string, files: Record<string, string>) {
  const dir = join(env.home, "flowspace/packs", id);
  await mkdir(dir, { recursive: true });
  for (const [file, text] of Object.entries(files)) await writeFile(join(dir, file), text);
}
export async function copyFixturePack(env: Env, id: string) {
  const dir = join(env.home, "flowspace/packs", id);
  await cp(join(root, "packages/flowspace/test/fixtures/packs", id), dir, { recursive: true });
}
export function messageLink(a: FlowNode, b: FlowNode, whenIdle: "hold" | "wake"): MessageLink {
  return {
    id: crypto.randomUUID(),
    a: { nodeId: a.id, portId: "message" },
    b: { nodeId: b.id, portId: "message" },
    direction: "both",
    enabled: true,
    delivery: { a: { whenBusy: "next-step", whenIdle: "hold" }, b: { whenBusy: "next-step", whenIdle } },
    limits: { maxHops: 8, perMinute: 20 },
  };
}

// rc.3 owns process exit during profile disposal. Require proof that the child reached its last assertion.
export async function smoke(
  entry: string,
  phases: Record<string, (host: Host) => Promise<void>>,
  setup: (env: Env) => Promise<void>,
) {
  const [phase, name, port] = process.argv.slice(2);
  if (phase) {
    assert.ok(Object.hasOwn(phases, phase));
    const bootStart = performance.now();
    const host = await boot({ name, port: Number(port), mock: true });
    console.log(`PASS boot ${phase} ${((performance.now() - bootStart) / 1000).toFixed(2)}s`);
    let code = 1;
    try {
      await phases[phase](host);
      console.log(`PASS Host ${phase}`);
      code = 0;
    } catch (error) {
      console.error(error);
    } finally {
      await host.shutdown.shutdown(code);
    }
    return;
  }
  await mkdir(join(root, ".local"), { recursive: true });
  const home = await mkdtemp(join(root, ".local/smoke-"));
  try {
    const env = await prepare(basename(home), true);
    // A deterministic model owns these turns. Avoid fetching the live model catalog on either boot.
    await writeFile(join(env.profile, "cordis.patch.yml"), "- id: llm-deepseek\n  disabled: true\n");
    await setup(env);
    for (const phase of Object.keys(phases)) {
      const address = await canBindPort(0);
      assert.ok(address.ok && address.port);
      const child = spawnSync(
        process.execPath,
        ["--experimental-transform-types", entry, phase, basename(home), String(address.port)],
        {
          env: {
            ...process.env,
            NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE ?? join(root, ".local/build-tools/node-compile-cache"),
            FLOWSPACE_SMOKE_MODEL: "1",
          },
          encoding: "utf8",
          windowsHide: true,
          timeout: 240_000,
          maxBuffer: 8 * 1024 * 1024,
        },
      );
      const lines = (child.stdout ?? "").split(/\r?\n/);
      for (const line of lines.filter((line) => /^(PASS |SKIP )/.test(line))) console.log(line);
      if (child.error || child.status !== 0 || !lines.includes(`PASS Host ${phase}`)) {
        process.stderr.write(child.stderr ?? "");
        throw child.error ?? Error(`${phase} did not complete its assertions (exit ${child.status})`);
      }
    }
  } catch (error) {
    console.error(`Smoke sandbox retained at ${home}`);
    throw error;
  }
  await rm(home, { recursive: true, force: true });
  console.log(`smoke body ${(performance.now() / 1000).toFixed(3)}s`);
}
