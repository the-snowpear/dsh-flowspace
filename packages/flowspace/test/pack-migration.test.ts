import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { emptyDocument, newNode } from "../src/core/document.ts";
import { HostCatalog } from "../src/host/catalog.ts";
import { PackService } from "../src/host/packs/packService.ts";
import { PackTrustStore } from "../src/host/packs/trustStore.ts";

test("a trusted migrate face upgrades old node config through frozen sandbox code", async (t) => {
  const previousHome = process.env.DSH_HOME;
  const home = await mkdtemp(join(tmpdir(), "flowspace-migration-"));
  process.env.DSH_HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });
  const dir = join(home, "flowspace/packs/migration-spec");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "pack.json"), JSON.stringify({
    protocol: 1, id: "migration-spec", version: "2.0.0", title: "Migration", runtime: "sandbox", entry: "./index.js", permissions: {},
    contributes: { nodes: [{
      flowType: "migration-spec/node", version: 2, title: "Node", family: "data", icon: "data", faces: ["migrate"],
      configSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, ports: [], capabilities: { resourceOnly: true },
    }] },
  }));
  await writeFile(join(dir, "index.js"), 'export default {"migration-spec/node":{migrate({oldConfig}){return {config:{text:oldConfig.legacy}}}}};');

  const records = new Map<string, unknown>();
  const catalog = new HostCatalog(() => {});
  const service = new PackService({
    trust: new PackTrustStore({ get: (key) => records.get(key), put: async (key, value) => { records.set(key, value); }, entries: () => records.entries() } as never),
    catalog, workspaceRoots: () => [], subprocess: () => undefined,
    values: { hydrate: async (value: unknown) => value, freeze: async (value: unknown) => value },
    register: () => () => {}, capability: () => async () => null, log: (error: unknown) => { throw error; },
  } as never);
  t.after(async () => { await service.dispose(); catalog.dispose(); });

  await service.start();
  await service.trust("migration-spec");
  const doc = emptyDocument();
  doc.nodes = [{ ...newNode("flow", 0, 0), flowType: "migration-spec/node", configVersion: 1, config: { legacy: "preserved" } }];
  await service.migrateDocument(doc);
  assert.deepEqual(doc.nodes[0].config, { text: "preserved" });
  assert.equal(doc.nodes[0].configVersion, 2);
});
