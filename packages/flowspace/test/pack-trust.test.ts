import assert from "node:assert/strict";
import test from "node:test";
import { permissionsHash, type ScannedPack } from "../src/host/packs/packScanner.ts";
import { PackTrustStore, permissionsExpanded, trustedPackSchema, type TrustedPackRecord } from "../src/host/packs/trustStore.ts";
import type { PackManifest } from "../src/sdk/index.ts";

function fixture() {
  const manifest: PackManifest = { protocol: 1, id: "trust-spec", version: "1.0.0", title: "Trust", runtime: "sandbox", entry: "index.ts", permissions: {}, contributes: {} };
  const pack: ScannedPack = { manifest, packDir: "/tmp/trust-spec", location: "workspace", codeSha256: "a".repeat(64), permissionsHash: permissionsHash(manifest), files: ["pack.json", "index.ts"], sources: { "index.ts": "" }, widgets: {}, filesContent: {} };
  const records = new Map<string, TrustedPackRecord>();
  const store = new PackTrustStore({ get: id => records.get(id), entries: () => records.entries(),
    put: async (id, record) => { records.set(id, structuredClone(trustedPackSchema.parse(record))); } });
  return { pack, store, records };
}
const changed = (pack: ScannedPack, manifest: PackManifest): ScannedPack => ({ ...pack, manifest, codeSha256: "b".repeat(64), permissionsHash: permissionsHash(manifest) });

test("workspace packages are untrusted until explicit approval and byte changes revoke strict trust", async () => {
  const { pack, store } = fixture();
  assert.equal(store.status(pack), "untrusted");
  assert.equal(await store.acceptReload(pack), "untrusted");
  await assert.rejects(store.setDevMode(pack, true), /先确认/);
  await store.trust(pack); assert.equal(store.status(pack), "trusted");
  const edit = changed(pack, pack.manifest);
  assert.equal(await store.acceptReload(edit), "modified");
  assert.equal(store.status({ ...pack, packDir: "/tmp/a-different-workspace" }), "untrusted");
  await store.setEnabled(pack, false); assert.equal(await store.acceptReload(edit), "disabled");
  await store.setEnabled(pack, true); assert.equal(store.status(edit), "modified");
});

test("explicit per-directory dev mode reloads code and schema while never accepting expanded grants", async () => {
  const { pack, store } = fixture(); await store.trust(pack); await store.setDevMode(pack, true);
  const edit = changed(pack, { ...pack.manifest, title: "New title", version: "1.0.1" });
  assert.equal(await store.acceptReload(edit), "trusted"); assert.equal(store.record(edit)?.devMode, true);
  for (const patch of [{ runtime: "node" }, { permissions: { llm: true } }, { permissions: { files: "workspace-read" } },
    { permissions: { hosts: ["api.example.com"] } }, { permissions: { vars: "read" } }, { permissions: { webhook: true } }] as Partial<PackManifest>[]) {
    const expansion = changed(edit, { ...edit.manifest, ...patch });
    assert.equal(await store.acceptReload(expansion), "modified", JSON.stringify(patch));
    assert.equal(store.record(expansion)?.runtime, "sandbox");
    assert.deepEqual(store.record(expansion)?.permissions, {});
  }
  assert.equal(await store.acceptReload(edit), "modified", "observed expansion stays suspended even if reverted");
  await store.trust(edit);
  assert.equal(store.status(edit), "trusted");
  assert.equal(store.record(edit)?.devSuspended, undefined);
});

test("connection scope/domain/client expansion requires review while narrowing is safe", () => {
  const oauth: NonNullable<PackManifest["connections"]>[string] = { type: "oauth2-pkce", title: "OAuth", hosts: ["api.example.com", "cdn.example.com"],
    oauth2: { authorizeUrl: "https://auth.example.com/authorize", tokenUrl: "https://auth.example.com/token", scopes: ["read", "write"], client: "user-provided" } };
  const before = { runtime: "sandbox" as const, permissions: { connections: ["api"], files: "workspace-write" as const }, connections: { api: oauth } };
  assert.equal(permissionsExpanded(before, { ...before, permissions: { connections: ["api"], files: "workspace-read" },
    connections: { api: { ...oauth, hosts: ["api.example.com"], oauth2: { ...oauth.oauth2!, scopes: ["read"] } } } }), false);
  for (const connection of [{ ...oauth, hosts: ["attacker.example.com"] }, { ...oauth, allowUserBaseUrl: true },
    { ...oauth, oauth2: { ...oauth.oauth2!, scopes: ["read", "admin"] } },
    { ...oauth, oauth2: { ...oauth.oauth2!, tokenUrl: "https://other.example.com/token" } },
    { ...oauth, oauth2: { ...oauth.oauth2!, client: { clientId: "new" } } },
    { ...oauth, oauth2: { ...oauth.oauth2!, extraAuthParams: { audience: "other" } } }])
    assert.equal(permissionsExpanded(before, { ...before, connections: { api: connection } }), true);
});

test("trust records round-trip independently of editable canvas and dev narrowing drops old authority", async () => {
  const { pack, store, records } = fixture();
  pack.manifest.permissions = { hosts: ["api.example.com"], vars: "write" }; pack.permissionsHash = permissionsHash(pack.manifest);
  await store.trust(pack, { devMode: true });
  const narrow = changed(pack, { ...pack.manifest, permissions: { vars: "read" } });
  assert.equal(await store.acceptReload(narrow), "trusted");
  const restored = new PackTrustStore({ get: id => records.get(id), entries: () => records.entries(), put: async (id, value) => { records.set(id, value); } });
  assert.equal(restored.status(narrow), "trusted");
  assert.equal(await restored.acceptReload(pack), "modified");
  assert.equal(restored.record(narrow)?.approvedAt, store.record(narrow)?.approvedAt);
});
