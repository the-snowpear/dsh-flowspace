import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { Context } from "@deepseek-ai/cordis";
import { createServer, request as httpRequest, type IncomingMessage } from "node:http";
import test, { type TestContext } from "node:test";
import type { CredentialKey, CredentialRecord } from "@deepseek-ai/dsh-credentials/types";
import { Connections, connectionAccountSchema, isBrowserBlockedPort, listenLoopback, OAUTH_CALLBACK_PATH, rejectTraversal } from "../src/host/connections.ts";
import { checkedHttpUrl, httpRequestOnce, type HttpOnceResult } from "../src/host/packs/http.ts";
import { KeyedSerialQueue } from "../src/host/serialQueue.ts";
import type { ConnectionAccountRecord, ConnectionDeclaration, JsonValue } from "../src/sdk/index.ts";

const requireDsh = createRequire(import.meta.resolve("@deepseek-ai/dsh/package.json"));
const { LocalCredentialProvider } = await import(pathToFileURL(requireDsh.resolve("@deepseek-ai/dsh-credentials-local")).href);

type StubRequest = { url: URL; headers: IncomingMessage["headers"]; body: string; method: string };
type StubReply = { status?: number; headers?: Record<string, string>; body?: unknown };
async function fixture(t: TestContext, declarations: Record<string, ConnectionDeclaration>, handler: (request: StubRequest) => StubReply | Promise<StubReply>) {
  const seen: StubRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []; request.on("data", chunk => chunks.push(chunk));
    request.on("end", () => {
      const entry = { url: new URL(request.url!, "https://" + request.headers.host), headers: request.headers,
        body: Buffer.concat(chunks).toString(), method: request.method! }; seen.push(entry);
      void Promise.resolve(handler(entry)).then(reply => {
        response.writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers });
        response.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? {}));
      }, error => { response.writeHead(500); response.end(String(error)); });
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const records = new Map<string, CredentialRecord>(), accounts = new Map<string, ConnectionAccountRecord>(), serial = new KeyedSerialQueue();
  const credentials = { readRecord: async (key: CredentialKey) => structuredClone(records.get(key)),
    modifyRecord: (key: CredentialKey, mutate: (old: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>) => serial.run(key, async () => {
      const next = await mutate(structuredClone(records.get(key))); if (next !== undefined) records.set(key, structuredClone(next)); return structuredClone(records.get(key));
    }), deleteRecord: (key: CredentialKey) => serial.run(key, async () => { records.delete(key); }) };
  let now = 1000; const waits: number[] = [], nativeCommits: string[] = [];
  const transport: Parameters<NonNullable<ConstructorParameters<typeof Connections>[0]["requestOnce"]>>[0][] = [];
  const service = new Connections({ accounts: { get: id => accounts.get(id), entries: () => accounts.entries(), put: async (id, account) => { accounts.set(id, connectionAccountSchema.parse(account)); } },
    credentials: () => credentials, connection: (packId, key) => packId === "connections-spec" ? declarations[key] : undefined,
    callbackOrigin: () => "http://127.0.0.1:3191", now: () => now,
    requestOnce: async (options, allowed, signal) => {
      const logical = new URL(options.url); assert.ok(allowed.includes(logical.hostname)); transport.push(structuredClone(options));
      return new Promise<HttpOnceResult>((resolve, reject) => {
        const req = httpRequest({ hostname: "127.0.0.1", port: address.port, path: logical.pathname + logical.search, method: options.method,
          headers: { ...options.headers, host: logical.host }, signal }, response => {
          const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk)); response.on("end", () => {
            const text = Buffer.concat(chunks).toString(); let data: JsonValue = text; try { data = JSON.parse(text); } catch {}
            resolve({ status: response.statusCode!, headers: Object.fromEntries(Object.entries(response.headers).flatMap(([key, value]) => value === undefined ? [] : [[key, String(value)]])), text, data });
          }); response.on("error", reject);
        }); req.on("error", reject); if (options.body !== undefined) req.write(options.body); req.end();
      });
    }, wait: async milliseconds => { waits.push(milliseconds); },
    authorization: () => { let flow: { key: CredentialKey; run(session: unknown): Promise<void> } | undefined; return {
      registerFlow(value) { flow = value as typeof flow; return () => { flow = undefined; }; },
      async begin() { assert.ok(flow); nativeCommits.push(flow.key); await flow.run({ signal: new AbortController().signal,
        commit: async (record: CredentialRecord) => { await credentials.modifyRecord(flow!.key, async () => record); } }); return { status: "authorized" as const }; },
    }; },
  });
  t.after(() => service.dispose());
  return { service, seen, transport, records, accounts, credentials, waits, nativeCommits, now: (value: number) => { now = value; } };
}
const api: ConnectionDeclaration = { type: "api-key", title: "API", hosts: ["api.example.com", "cdn.example.com"], apiKey: { in: "header", name: "X-Api-Key", prefix: "Key " } };
const oauth: ConnectionDeclaration = { type: "oauth2-pkce", title: "OAuth", hosts: ["api.example.com"], oauth2: {
  authorizeUrl: "https://auth.example.com/authorize", tokenUrl: "https://auth.example.com/token", scopes: ["read"],
  client: "user-provided", allowClientSecret: true, extraAuthParams: { access_type: "offline", state: "attacker", redirect_uri: "https://evil.example" },
} };

test("API keys and basic secrets remain native credential grants while metadata stays secret-free", async t => {
  const f = await fixture(t, { api, basic: { type: "basic", title: "Basic", hosts: ["api.example.com"] } }, request => ({ body: { auth: request.headers.authorization, key: request.headers["x-api-key"] } }));
  const key = await f.service.save({ packId: "connections-spec", connectionKey: "api", label: "Key", apiKey: "super-secret" });
  assert.match(key.id, /^[a-z0-9]{16}$/); assert.equal(key.credentialKey, "dsh-flowspace/conn-" + key.id);
  assert.doesNotMatch(JSON.stringify(f.service.list()), /super-secret/);
  const response = await f.service.fetch("connections-spec", "api", { accountId: key.id, path: "/data", headers: { "X-Api-Key": "forged" } }, new AbortController().signal);
  assert.equal((response.data as { key: string }).key, "Key super-secret"); assert.equal(response.taint, "untrusted");
  const basic = await f.service.save({ packId: "connections-spec", connectionKey: "basic", label: "Basic", username: "用户名", password: "password" });
  await f.service.fetch("connections-spec", "basic", { accountId: basic.id, path: "/data" }, new AbortController().signal);
  assert.equal(f.seen.at(-1)!.headers.authorization, "Basic " + Buffer.from("用户名:password").toString("base64"));
  await f.service.revoke(key.id); assert.equal(f.records.has(key.credentialKey), false);
  await assert.rejects(f.service.fetch("connections-spec", "api", { accountId: key.id, path: "/data" }, new AbortController().signal), /已授权/);
});

test("origin binding and encoded traversal reject before credentialed HTTP dispatch", async t => {
  const f = await fixture(t, { self: { ...api, hosts: undefined, allowUserBaseUrl: true } }, () => ({}));
  const account = await f.service.save({ packId: "connections-spec", connectionKey: "self", label: "Self", boundOrigin: "https://tenant.example.com:8443", apiKey: "secret" });
  for (const path of ["../secret", "/a/%2e%2e/secret", "/a/%252e%252e/secret", "/a/..\\secret", "https://tenant.example.com:8443/a/../secret"])
    await assert.rejects(f.service.fetch("connections-spec", "self", { accountId: account.id, path }, new AbortController().signal), /路径穿越/);
  for (const url of ["https://tenant.example.com/data", "https://other.example.com:8443/data", "http://tenant.example.com:8443/data"])
    await assert.rejects(f.service.fetch("connections-spec", "self", { accountId: account.id, url }, new AbortController().signal), /origin/);
  assert.equal(f.seen.length, 0);
  await f.service.fetch("connections-spec", "self", { accountId: account.id, path: "/ok" }, new AbortController().signal);
  assert.equal(f.seen.length, 1);
  await assert.rejects(checkedHttpUrl("http://127.0.0.1/path", ["127.0.0.1"]), /私网/);
  await assert.rejects(httpRequestOnce({ url: "http://localhost/" }, ["localhost"], new AbortController().signal), /私网/);
});

test("cross-origin redirects strip custom auth headers and query keys before the next allowed request", async t => {
  const query: ConnectionDeclaration = { ...api, apiKey: { in: "query", name: "api_key" } };
  const f = await fixture(t, { api, query }, request => request.url.hostname === "api.example.com"
    ? { status: 302, headers: { location: "https://cdn.example.com/result?api_key=secret&access_token=secret&keep=1" } } : { body: { ok: true } });
  const a = await f.service.save({ packId: "connections-spec", connectionKey: "api", label: "header", apiKey: "secret" });
  await f.service.fetch("connections-spec", "api", { accountId: a.id, path: "/redirect" }, new AbortController().signal);
  assert.equal(f.seen[0].headers["x-api-key"], "Key secret"); assert.equal(f.seen[1].headers["x-api-key"], undefined);
  assert.equal(f.seen[1].headers.authorization, undefined);
  const b = await f.service.save({ packId: "connections-spec", connectionKey: "query", label: "query", apiKey: "secret" });
  await f.service.fetch("connections-spec", "query", { accountId: b.id, path: "/redirect" }, new AbortController().signal);
  assert.equal(f.seen[2].url.searchParams.get("api_key"), "secret");
  assert.equal(f.seen[3].url.searchParams.get("api_key"), null); assert.equal(f.seen[3].url.searchParams.get("access_token"), null);
  assert.equal(f.seen[3].url.searchParams.get("keep"), "1");
});

test("OAuth PKCE binds state, code verifier, fixed callback and native commit without exposing secrets", async t => {
  const f = await fixture(t, { oauth }, request => ({ body: { access_token: "access", refresh_token: "refresh", expires_in: 3600 } }));
  const pending = await f.service.beginOAuth({ packId: "connections-spec", connectionKey: "oauth", label: "OAuth", clientId: "public-client", clientSecret: "client-secret" });
  const auth = new URL(pending.authorizationUrl);
  assert.equal(pending.redirectUri, "http://127.0.0.1:3191" + OAUTH_CALLBACK_PATH);
  assert.equal(auth.searchParams.get("redirect_uri"), pending.redirectUri); assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
  assert.notEqual(auth.searchParams.get("state"), "attacker"); assert.equal(Buffer.from(auth.searchParams.get("state")!, "base64url").length, 32);
  await assert.rejects(f.service.handleCallback({ state: "wrong", code: "code" }), /state/);
  const account = await f.service.handleCallback({ state: auth.searchParams.get("state")!, code: "auth-code" });
  const form = new URLSearchParams(f.seen[0].body);
  assert.equal(form.get("client_id"), "public-client"); assert.equal(form.get("client_secret"), "client-secret");
  assert.equal(createHash("sha256").update(form.get("code_verifier")!).digest("base64url"), auth.searchParams.get("code_challenge"));
  assert.equal(f.nativeCommits.length, 1); assert.equal(account.oauthClientId, "public-client");
  assert.doesNotMatch(JSON.stringify(f.service.list()), /client-secret|access_token|refresh_token/);
  await assert.rejects(f.service.handleCallback({ state: auth.searchParams.get("state")!, code: "auth-code" }), /state/);
});

test("expired authorization and 401 refresh failures require fresh consent", async t => {
  const f = await fixture(t, { oauth }, request => request.url.pathname === "/token"
    ? { body: { access_token: "old" } } : { status: 401 });
  const pending = await f.service.beginOAuth({ packId: "connections-spec", connectionKey: "oauth", label: "Expired", clientId: "client" });
  f.now(pending.expiresAt + 1); await assert.rejects(f.service.completeOAuth({ pendingId: pending.pendingId, code: "code" }), /过期/);
  f.now(1000);
  const valid = await f.service.beginOAuth({ packId: "connections-spec", connectionKey: "oauth", label: "No refresh", clientId: "client" });
  const account = await f.service.completeOAuth({ pendingId: valid.pendingId, code: "code" });
  await assert.rejects(f.service.fetch("connections-spec", "oauth", { accountId: account.id, path: "/data" }, new AbortController().signal), /重新授权/);
  assert.equal(f.accounts.get(account.id)?.status, "reauth_required");
});

test("concurrent 401 responses rotate one refresh token and retry with the new credential", async t => {
  let refreshes = 0;
  const f = await fixture(t, { oauth }, request => {
    if (request.url.pathname === "/token") {
      if (new URLSearchParams(request.body).get("grant_type") === "refresh_token") { refreshes++; return { body: { access_token: "new", refresh_token: "rotated" } }; }
      return { body: { access_token: "old", refresh_token: "refresh" } };
    }
    return request.headers.authorization === "Bearer new" ? { body: { ok: true } } : { status: 401 };
  });
  const start = await f.service.beginOAuth({ packId: "connections-spec", connectionKey: "oauth", label: "OAuth", clientId: "client" });
  const account = await f.service.completeOAuth({ pendingId: start.pendingId, code: "code" });
  const responses = await Promise.all(Array.from({ length: 4 }, () => f.service.fetch("connections-spec", "oauth", { accountId: account.id, path: "/data" }, new AbortController().signal)));
  assert.equal(refreshes, 1); assert.ok(responses.every(response => response.status === 200));
  assert.equal((f.records.get(account.credentialKey) as { payload: { refreshToken: string } }).payload.refreshToken, "rotated");
});

test("429 uses bounded Retry-After backoff and optional services do not block construction", async t => {
  let count = 0;
  const f = await fixture(t, { api }, () => ++count < 3 ? { status: 429, headers: { "retry-after": "2" } } : { body: { ok: true } });
  const account = await f.service.save({ packId: "connections-spec", connectionKey: "api", label: "Rate", apiKey: "secret" });
  await f.service.fetch("connections-spec", "api", { accountId: account.id, path: "/data" }, new AbortController().signal);
  assert.deepEqual(f.waits, [2000, 2000]);
  const noCredentials = new Connections({ accounts: { get: () => undefined, entries: () => new Map<string, ConnectionAccountRecord>().entries(), put: async () => {} }, credentials: () => undefined, connection: () => api });
  await assert.rejects(noCredentials.save({ packId: "p", connectionKey: "api", label: "x", apiKey: "secret" }), /凭据服务/); noCredentials.dispose();
});

test("revoking an account during token refresh cannot resurrect its credential or metadata", async t => {
  let refreshStarted!: () => void, releaseRefresh!: () => void;
  const started = new Promise<void>(resolve => { refreshStarted = resolve; });
  const release = new Promise<void>(resolve => { releaseRefresh = resolve; });
  const f = await fixture(t, { oauth }, async request => {
    if (request.url.pathname === "/token") {
      if (new URLSearchParams(request.body).get("grant_type") === "refresh_token") {
        refreshStarted(); await release; return { body: { access_token: "new", refresh_token: "new-refresh" } };
      }
      return { body: { access_token: "old", refresh_token: "old-refresh" } };
    }
    return { status: 401, body: { detail: "access-secret-must-not-leak" } };
  });
  const pending = await f.service.beginOAuth({ packId: "connections-spec", connectionKey: "oauth", label: "Revoke", clientId: "client" });
  const account = await f.service.completeOAuth({ pendingId: pending.pendingId, code: "code" });
  const fetch = f.service.fetch("connections-spec", "oauth", { accountId: account.id, path: "/data" }, new AbortController().signal);
  const rejected = assert.rejects(fetch, /撤销|重新授权/);
  await started;
  const revoke = f.service.revoke(account.id);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.accounts.get(account.id)?.status, "revoked");
  releaseRefresh(); await revoke; await rejected;
  assert.equal(f.records.has(account.credentialKey), false);
  assert.equal(f.accounts.get(account.id)?.status, "revoked");
  assert.equal(f.seen.filter(request => request.url.pathname === "/data").length, 1);
});

test("service shutdown aborts in-flight credentialed requests and errors do not include response secrets", async t => {
  let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
  const f = await fixture(t, { api }, async request => {
    if (request.url.pathname === "/failure") return { status: 403, body: { token: "server-secret" } };
    entered(); await new Promise<void>(resolve => setTimeout(resolve, 80)); return { body: {} };
  });
  const account = await f.service.save({ packId: "connections-spec", connectionKey: "api", label: "Abort", apiKey: "caller-secret" });
  await assert.rejects(f.service.fetch("connections-spec", "api", { accountId: account.id, path: "/failure" }, new AbortController().signal), error => {
    assert.doesNotMatch(String(error), /server-secret|caller-secret/); return true;
  });
  const pending = f.service.fetch("connections-spec", "api", { accountId: account.id, path: "/slow" }, new AbortController().signal);
  const rejected = assert.rejects(pending);
  await started; f.service.dispose(); await rejected;
});

test("OAuth fallback binds a real loopback callback and accepts a code once", async t => {
  const accounts = new Map<string, ConnectionAccountRecord>(), records = new Map<string, CredentialRecord>();
  const service = new Connections({ accounts: { get: id => accounts.get(id), entries: () => accounts.entries(), put: async (id, value) => { accounts.set(id, value); } },
    credentials: () => ({ readRecord: async key => records.get(key), modifyRecord: async (key, mutate) => { const value = await mutate(records.get(key)); if (value) records.set(key, value); return value; }, deleteRecord: async key => { records.delete(key); } }),
    connection: () => oauth, requestOnce: async () => ({ status: 200, headers: {}, text: "{}", data: { access_token: "access" } }),
  }); t.after(() => service.dispose());
  const pending = await service.beginOAuth({ packId: "p", connectionKey: "oauth", label: "Fallback", clientId: "client" });
  const url = new URL(pending.redirectUri); assert.equal(url.hostname, "127.0.0.1"); assert.ok(Number(url.port) > 0);
  url.searchParams.set("state", new URL(pending.authorizationUrl).searchParams.get("state")!); url.searchParams.set("code", "code");
  const response = await fetch(url); assert.equal(response.status, 200); assert.equal(accounts.size, 1);
});

test("OAuth grants without optional refresh/expiry fields survive the real native credential document", async t => {
  const root = await mkdtemp(join(tmpdir(), "flowspace-credentials-")), path = join(root, "credentials.yaml");
  const ctx = new Context(); const plugin = ctx.plugin(LocalCredentialProvider, { path, watch: false });
  await new Promise<void>(resolve => setImmediate(resolve));
  t.after(async () => { await plugin.dispose(); const destination = resolve(root); assert.ok(destination.startsWith(resolve(tmpdir()))); await rm(destination, { recursive: true, force: true }); });
  const accounts = new Map<string, ConnectionAccountRecord>();
  const service = new Connections({ accounts: { get: id => accounts.get(id), entries: () => accounts.entries(), put: async (id, account) => { accounts.set(id, account); } },
    credentials: () => ctx.credentials, connection: () => oauth, callbackOrigin: () => "http://127.0.0.1:3191",
    requestOnce: async () => ({ status: 200, headers: {}, text: "{}", data: { access_token: "access-only" } }),
  }); t.after(() => service.dispose());
  const pending = await service.beginOAuth({ packId: "p", connectionKey: "oauth", label: "Native", clientId: "client" });
  const account = await service.completeOAuth({ pendingId: pending.pendingId, code: "code" });
  const stored = await ctx.credentials.readRecord(account.credentialKey as CredentialKey);
  assert.equal(stored?.kind, "grant");
  assert.deepEqual((stored as { payload: unknown }).payload, { connectionType: "oauth2-pkce", accessToken: "access-only", tokenType: "Bearer", clientId: "client" });
  assert.match(await readFile(path, "utf8"), /access-only/);
  await service.revoke(account.id); assert.equal(await ctx.credentials.readRecord(account.credentialKey as CredentialKey), undefined);
});

test("OAuth loopback fallback skips ports that browsers refuse to open", async () => {
  const ports = [6000, 10080, 51234];
  const closed: number[] = [];
  let current = 0;
  const server = {
    once() { return server; }, off() { return server; },
    listen(_port: number, _host: string, done: () => void) { current = ports.shift()!; done(); return server; },
    address() { return { address: "127.0.0.1", family: "IPv4", port: current }; },
    close(done: () => void) { closed.push(current); done(); return server; },
  };
  assert.equal(await listenLoopback(server as never), 51234);
  assert.deepEqual(closed, [6000, 10080]);
  assert.equal(isBrowserBlockedPort(6667), true);
  assert.equal(isBrowserBlockedPort(51234), false);
});
