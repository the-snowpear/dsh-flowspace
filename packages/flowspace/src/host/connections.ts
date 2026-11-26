import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import type { CredentialKey, CredentialRecord } from "@deepseek-ai/dsh-credentials/types";
import type { CredentialProvider } from "@deepseek-ai/dsh-credentials";
import type { AuthorizationService } from "@deepseek-ai/dsh-authorization";
import type { KvTable } from "@deepseek-ai/dsh-storage-domain";
import { z } from "zod";
import type { ConnectionAccountRecord, ConnectionDeclaration, HttpRequestOptions, JsonValue } from "../sdk/index.ts";
import { httpRequestOnce, type HttpOnceResult, type HttpRequestOptions as TransportOptions } from "./packs/http.ts";
import type { SaveConnectionAccountRequest, BeginConnectionOAuthRequest, CompleteConnectionOAuthRequest, ConnectionOAuthPending } from "../types.ts";
export type { SaveConnectionAccountRequest, BeginConnectionOAuthRequest, CompleteConnectionOAuthRequest } from "../types.ts";

export const OAUTH_CALLBACK_PATH = "/api/flowspace/oauth/callback";
export const connectionAccountSchema: z.ZodType<ConnectionAccountRecord> = z.object({
  id: z.string().regex(/^[a-z0-9]{16}$/), packId: z.string(), connectionKey: z.string(), label: z.string(),
  boundOrigin: z.string().optional(), oauthClientId: z.string().optional(),
  credentialKey: z.templateLiteral(["dsh-flowspace/conn-", z.string()]),
  status: z.enum(["active", "reauth_required", "revoked"]), lastError: z.string().optional(), createdAt: z.number(), updatedAt: z.number(),
});
export type ConnectionOAuthStart = ConnectionOAuthPending;
export type ConnectionFetchRequest = HttpRequestOptions & { accountId?: string; pathOrUrl?: string; path?: string; url?: string };
export interface ConnectionResponse extends HttpOnceResult { taint: "untrusted"; }
export interface ConnectionDependencies {
  accounts: Pick<KvTable<string, ConnectionAccountRecord>, "get" | "put" | "entries">;
  credentials(): Pick<CredentialProvider, "readRecord" | "modifyRecord" | "deleteRecord"> | undefined;
  authorization?(): Pick<AuthorizationService, "registerFlow" | "begin"> | undefined;
  connection(packId: string, key: string): ConnectionDeclaration | undefined;
  callbackOrigin?(): string | undefined;
  requestOnce?(options: TransportOptions, hosts: readonly string[], signal: AbortSignal): Promise<HttpOnceResult>;
  wait?(milliseconds: number, signal: AbortSignal): Promise<void>;
  onChanged?(): void;
  now?(): number;
}
interface SecretPayload {
  connectionType: ConnectionDeclaration["type"];
  apiKey?: string; username?: string; password?: string;
  accessToken?: string; refreshToken?: string; tokenType?: string; expiresAt?: number;
  clientId?: string; clientSecret?: string;
}
interface PendingOAuth {
  id: string; state: string; verifier: string; account: ConnectionAccountRecord; declaration: ConnectionDeclaration;
  clientId: string; clientSecret?: string; redirectUri: string; expiresAt: number; timer: ReturnType<typeof setTimeout>;
  server?: Server;
}
const requestSchema = z.object({ packId: z.string().min(1), connectionKey: z.string().min(1), label: z.string().trim().min(1), boundOrigin: z.string().optional() });
const tokenSchema = z.object({ access_token: z.string().min(1), refresh_token: z.string().optional(), token_type: z.string().optional(), expires_in: z.number().optional() });
const secretSchema = z.object({ connectionType: z.enum(["api-key", "basic", "oauth2-pkce"]), apiKey: z.string().optional(), username: z.string().optional(), password: z.string().optional(),
  accessToken: z.string().optional(), refreshToken: z.string().optional(), tokenType: z.string().optional(), expiresAt: z.number().optional(), clientId: z.string().optional(), clientSecret: z.string().optional() });
const b64url = (bytes: Buffer) => bytes.toString("base64url");

/** Check before URL parsing normalizes encoded path segments. */
/** Ports browsers and fetch refuse to open (WHATWG Fetch "bad port"); a loopback callback must avoid them. */
const BLOCKED_PORTS = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113,
  115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556,
  563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667,
  6668, 6669, 6679, 6697, 10080,
]);
export function isBrowserBlockedPort(port: number): boolean { return BLOCKED_PORTS.has(port); }

/** Binds an OS-assigned loopback port that a browser is allowed to open. */
export async function listenLoopback(server: Server, attempts = 8): Promise<number> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); }); });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("OAuth 回调端口不可用");
    if (!isBrowserBlockedPort(address.port)) return address.port;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  throw new Error("OAuth 回调端口不可用");
}

export function rejectTraversal(raw: string): void {
  let decoded = raw;
  for (let round = 0; round < 8; round++) {
    const path = decoded.split(/[?#]/, 1)[0].replaceAll("\\", "/");
    if (path.split("/").includes("..")) throw new Error("连接请求不允许 .. 路径穿越");
    let next: string;
    try { next = decodeURIComponent(decoded); } catch { throw new Error("连接地址含无效编码"); }
    if (next === decoded) return;
    decoded = next;
  }
  throw new Error("连接地址编码层级过深");
}
function origin(raw: string): string {
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== "/")
    throw new Error("账号实例地址必须是无路径、查询和凭据的 HTTP(S) origin");
  return url.origin;
}
function hosts(declaration: ConnectionDeclaration, account: ConnectionAccountRecord): string[] {
  return account.boundOrigin ? [new URL(account.boundOrigin).hostname.replace(/^\[|\]$/g, "")] : declaration.hosts ?? [];
}
function allowedUrl(raw: string, declaration: ConnectionDeclaration, account: ConnectionAccountRecord, base?: string): URL {
  rejectTraversal(raw);
  const defaultBase = account.boundOrigin ?? (declaration.hosts?.[0] ? "https://" + declaration.hosts[0] : undefined);
  const url = new URL(raw, base ?? defaultBase);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) throw new Error("连接请求地址无效");
  if (account.boundOrigin) {
    if (url.origin !== account.boundOrigin) throw new Error("连接请求超出账号绑定的 origin");
  } else if (!declaration.hosts?.some(host => url.origin === new URL("https://" + host).origin)) {
    throw new Error("连接请求超出声明的 HTTPS origin");
  }
  url.hash = ""; return url;
}
function readSecret(record: CredentialRecord | undefined): SecretPayload {
  if (record?.kind !== "grant") throw new Error("连接凭据不可用，请重新授权");
  return secretSchema.parse(record.payload);
}
function withoutHeaders(headers: Record<string, string>, names: readonly string[]): Record<string, string> {
  const denied = new Set(names.map(name => name.toLowerCase()));
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !denied.has(name.toLowerCase())));
}

/** Credentials remain in native DSH records; the canvas sees only account metadata and handles. */
export class Connections {
  private readonly controller = new AbortController();
  private readonly pending = new Map<string, PendingOAuth>();
  private readonly refreshes = new Map<string, Promise<SecretPayload>>();
  private readonly now: () => number;
  private readonly transport: NonNullable<ConnectionDependencies["requestOnce"]>;
  private disposed = false;
  constructor(private readonly deps: ConnectionDependencies) { this.now = deps.now ?? Date.now; this.transport = deps.requestOnce ?? httpRequestOnce; }

  list(filter: { packId?: string; connectionKey?: string } = {}): ConnectionAccountRecord[] {
    return [...this.deps.accounts.entries()].map(([, record]) => structuredClone(record))
      .filter(record => (!filter.packId || record.packId === filter.packId) && (!filter.connectionKey || record.connectionKey === filter.connectionKey));
  }
  private credentials() {
    const credentials = this.deps.credentials(); if (!credentials) throw new Error("此 DSH 配置没有凭据服务"); return credentials;
  }
  private declaration(packId: string, key: string): ConnectionDeclaration {
    const declaration = this.deps.connection(packId, key); if (!declaration) throw new Error("节点包未声明此连接"); return declaration;
  }
  private account(input: { packId: string; connectionKey: string; label: string; boundOrigin?: string }, declaration: ConnectionDeclaration): ConnectionAccountRecord {
    const id = randomBytes(8).toString("hex"), now = this.now();
    if (declaration.allowUserBaseUrl && !input.boundOrigin) throw new Error("请输入账号绑定的实例地址");
    if (!declaration.allowUserBaseUrl && input.boundOrigin) throw new Error("此连接不允许自定义实例地址");
    return { id, packId: input.packId, connectionKey: input.connectionKey, label: input.label,
      ...(input.boundOrigin ? { boundOrigin: origin(input.boundOrigin) } : {}), credentialKey: `dsh-flowspace/conn-${id}`,
      status: "active", createdAt: now, updatedAt: now };
  }
  async save(input: SaveConnectionAccountRequest): Promise<ConnectionAccountRecord> {
    this.controller.signal.throwIfAborted();
    const parsed = requestSchema.extend({ apiKey: z.string().optional(), username: z.string().optional(), password: z.string().optional() }).parse(input);
    const declaration = this.declaration(parsed.packId, parsed.connectionKey), account = this.account(parsed, declaration);
    let payload: SecretPayload;
    if (declaration.type === "api-key") {
      if (!parsed.apiKey) throw new Error("请输入 API Key"); payload = { connectionType: "api-key", apiKey: parsed.apiKey };
    } else if (declaration.type === "basic") {
      if (!parsed.username || !parsed.password) throw new Error("请输入用户名和密码"); payload = { connectionType: "basic", username: parsed.username, password: parsed.password };
    } else throw new Error("OAuth 连接需要开始授权流程");
    await this.credentials().modifyRecord(account.credentialKey as CredentialKey, async () => ({ kind: "grant", payload }));
    await this.deps.accounts.put(account.id, account); this.deps.onChanged?.(); return account;
  }
  async revoke(id: string): Promise<void> {
    const account = this.deps.accounts.get(id); if (!account) throw new Error("连接账号不存在");
    await this.deps.accounts.put(id, { ...account, status: "revoked", updatedAt: this.now() }); this.deps.onChanged?.();
    await this.credentials().deleteRecord(account.credentialKey as CredentialKey);
  }

  async beginOAuth(input: BeginConnectionOAuthRequest): Promise<ConnectionOAuthStart> {
    if (this.disposed) throw new Error("连接服务已关闭");
    this.credentials();
    const parsed = requestSchema.extend({ clientId: z.string().optional(), clientSecret: z.string().optional() }).parse(input);
    const declaration = this.declaration(parsed.packId, parsed.connectionKey), oauth = declaration.oauth2;
    if (declaration.type !== "oauth2-pkce" || !oauth) throw new Error("此连接不支持 OAuth2 PKCE");
    const clientId = oauth.client === "user-provided" ? parsed.clientId?.trim() : oauth.client.clientId;
    if (!clientId) throw new Error("请输入 OAuth Client ID");
    if (parsed.clientSecret && !oauth.allowClientSecret) throw new Error("此连接不接受 Client Secret");
    const account = this.account(parsed, declaration); account.oauthClientId = clientId;
    const id = b64url(randomBytes(18)), state = b64url(randomBytes(32)), verifier = b64url(randomBytes(32));
    let server: Server | undefined;
    const callbackOrigin = this.deps.callbackOrigin?.();
    let redirectUri: string;
    if (callbackOrigin) redirectUri = origin(callbackOrigin) + OAUTH_CALLBACK_PATH;
    else {
      server = createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        if (url.pathname !== OAUTH_CALLBACK_PATH) { response.writeHead(404); response.end(); return; }
        void this.handleCallback({ state: url.searchParams.get("state") ?? "", code: url.searchParams.get("code") ?? undefined,
          error: url.searchParams.get("error") ?? undefined }).then(() => { response.writeHead(200, { "content-type": "text/plain; charset=utf-8" }); response.end("授权完成，可以关闭此页面。"); }, () => { response.writeHead(400); response.end("授权未完成，请返回应用重试。"); });
      });
      const port = await listenLoopback(server);
      server.unref();
      redirectUri = "http://127.0.0.1:" + port + OAUTH_CALLBACK_PATH;
    }
    const expiresAt = this.now() + 5 * 60_000;
    const timer = setTimeout(() => this.removePending(id), 5 * 60_000); timer.unref();
    this.pending.set(id, { id, state, verifier, account, declaration, clientId,
      ...(parsed.clientSecret ? { clientSecret: parsed.clientSecret } : {}), redirectUri, expiresAt, timer, server });
    const authorization = new URL(oauth.authorizeUrl);
    for (const [key, value] of Object.entries(oauth.extraAuthParams ?? {})) authorization.searchParams.set(key, value);
    authorization.searchParams.set("response_type", "code"); authorization.searchParams.set("client_id", clientId);
    authorization.searchParams.set("redirect_uri", redirectUri); authorization.searchParams.set("scope", oauth.scopes.join(" "));
    authorization.searchParams.set("state", state); authorization.searchParams.set("code_challenge_method", "S256");
    authorization.searchParams.set("code_challenge", createHash("sha256").update(verifier).digest("base64url"));
    return { pendingId: id, authorizationUrl: authorization.href, redirectUri, expiresAt };
  }
  private removePending(id: string): PendingOAuth | undefined {
    const pending = this.pending.get(id); if (!pending) return undefined;
    this.pending.delete(id); clearTimeout(pending.timer); pending.server?.close(); return pending;
  }
  async handleCallback(input: { state: string; code?: string; error?: string }): Promise<ConnectionAccountRecord> {
    const pending = [...this.pending.values()].find(pending => pending.state === input.state);
    if (!pending) throw new Error("OAuth state 无效或已使用");
    if (input.error) { this.removePending(pending.id); throw new Error("OAuth 授权被拒绝：" + input.error); }
    return this.completeOAuth({ pendingId: pending.id, code: input.code ?? "" });
  }
  async completeOAuth(input: CompleteConnectionOAuthRequest): Promise<ConnectionAccountRecord> {
    const pending = this.removePending(input.pendingId);
    if (!pending || pending.expiresAt <= this.now()) throw new Error("OAuth 请求已过期或已完成");
    if (!input.code.trim()) throw new Error("缺少 OAuth 授权码");
    const current = this.declaration(pending.account.packId, pending.account.connectionKey);
    if (JSON.stringify(current) !== JSON.stringify(pending.declaration)) throw new Error("授权期间连接声明已变化，请重新开始");
    const form = new URLSearchParams({ grant_type: "authorization_code", code: input.code.trim(), client_id: pending.clientId,
      redirect_uri: pending.redirectUri, code_verifier: pending.verifier });
    if (pending.clientSecret) form.set("client_secret", pending.clientSecret);
    const token = await this.exchange(current, form, AbortSignal.any([this.controller.signal, AbortSignal.timeout(30_000)]));
    const payload: SecretPayload = { connectionType: "oauth2-pkce", accessToken: token.access_token, ...(token.refresh_token ? { refreshToken: token.refresh_token } : {}),
      tokenType: token.token_type ?? "Bearer", ...(token.expires_in === undefined ? {} : { expiresAt: this.now() + token.expires_in * 1000 }),
      clientId: pending.clientId, ...(pending.clientSecret ? { clientSecret: pending.clientSecret } : {}) };
    await this.commitGrant(pending.account, payload);
    await this.deps.accounts.put(pending.account.id, pending.account); this.deps.onChanged?.(); return pending.account;
  }
  private async commitGrant(account: ConnectionAccountRecord, payload: SecretPayload): Promise<void> {
    this.controller.signal.throwIfAborted();
    const record: CredentialRecord = { kind: "grant", payload }, key = account.credentialKey as CredentialKey;
    const authorization = this.deps.authorization?.();
    if (!authorization) { await this.credentials().modifyRecord(key, async () => record); return; }
    const unregister = authorization.registerFlow({ key, label: account.label, methods: [{ id: "oauth2-pkce", label: "OAuth2 PKCE" }],
      run: async session => { session.signal.throwIfAborted(); await session.commit(record); } });
    try {
      const outcome = await authorization.begin({ key, method: "oauth2-pkce", signal: this.controller.signal, interaction: {
        notify() {}, prompt: async () => { throw new Error("此 OAuth 授权已由连接界面完成"); },
      } });
      if (outcome.status !== "authorized") throw new Error("OAuth 凭据提交已取消");
    } finally { unregister(); }
  }
  private async exchange(declaration: ConnectionDeclaration, form: URLSearchParams, signal: AbortSignal) {
    const endpoint = new URL(declaration.oauth2!.tokenUrl);
    const result = await this.transport({ url: endpoint.href, method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form.toString() }, [endpoint.hostname], signal);
    if (result.status < 200 || result.status >= 300) throw new Error("OAuth 令牌交换失败（HTTP " + result.status + "）");
    return tokenSchema.parse(result.data);
  }
  private refresh(account: ConnectionAccountRecord, declaration: ConnectionDeclaration, stale: SecretPayload, signal: AbortSignal): Promise<SecretPayload> {
    const ongoing = this.refreshes.get(account.id); if (ongoing) return ongoing;
    const work = this.credentials().modifyRecord(account.credentialKey as CredentialKey, async current => {
      const secret = readSecret(current);
      if (secret.accessToken !== stale.accessToken) return undefined;
      if (!secret.refreshToken || !secret.clientId) throw new Error("OAuth 连接需要重新授权");
      const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: secret.refreshToken, client_id: secret.clientId });
      if (secret.clientSecret) form.set("client_secret", secret.clientSecret);
      const token = await this.exchange(declaration, form, signal);
      const payload: SecretPayload = { ...secret, accessToken: token.access_token, refreshToken: token.refresh_token ?? secret.refreshToken,
        tokenType: token.token_type ?? secret.tokenType ?? "Bearer" };
      if (token.expires_in === undefined) delete payload.expiresAt; else payload.expiresAt = this.now() + token.expires_in * 1000;
      return { kind: "grant" as const, payload };
    }).then(readSecret).catch(async error => {
      const current = this.deps.accounts.get(account.id);
      if (!signal.aborted && current?.status === "active") {
        await this.deps.accounts.put(account.id, { ...current, status: "reauth_required", lastError: "OAuth 凭据刷新失败，请重新授权", updatedAt: this.now() });
        this.deps.onChanged?.();
      }
      throw error;
    }).finally(() => { this.refreshes.delete(account.id); });
    this.refreshes.set(account.id, work); return work;
  }

  async fetch(packId: string, connectionKey: string, input: ConnectionFetchRequest, signal: AbortSignal): Promise<ConnectionResponse> {
    signal = AbortSignal.any([signal, this.controller.signal]); signal.throwIfAborted();
    const declaration = this.declaration(packId, connectionKey);
    const candidates = this.list({ packId, connectionKey }).filter(account => account.status === "active");
    const account = input.accountId ? candidates.find(account => account.id === input.accountId) : candidates.length === 1 ? candidates[0] : undefined;
    if (!account) throw new Error("请选择已授权的连接账号");
    const raw = input.pathOrUrl ?? input.path ?? input.url; if (!raw) throw new Error("连接请求缺少路径");
    let secret = readSecret(await this.credentials().readRecord(account.credentialKey as CredentialKey));
    if (secret.connectionType !== declaration.type) throw new Error("连接类型已变化，请重新授权");
    let refreshed = false;
    for (let retry = 0; retry < 4; retry++) {
      if (this.deps.accounts.get(account.id)?.status !== "active") throw new Error("连接账号已撤销或需要重新授权");
      const result = await this.authenticatedRequest(account, declaration, secret, raw, input, signal);
      if (result.status === 401 && declaration.type === "oauth2-pkce" && !refreshed) {
        secret = await this.refresh(account, declaration, secret, signal); refreshed = true; retry--; continue;
      }
      if (result.status === 429 && retry < 3) {
        const header = result.headers["retry-after"];
        const seconds = header && Number(header);
        const milliseconds = seconds && Number.isFinite(seconds) ? seconds * 1000 : header && Number.isFinite(Date.parse(header)) ? Date.parse(header) - this.now() : 500 * 2 ** retry;
        const wait = Math.max(100, Math.min(30_000, milliseconds));
        if (this.deps.wait) await this.deps.wait(wait, signal); else await delay(wait, undefined, { signal });
        continue;
      }
      if (result.status === 401) {
        const current = this.deps.accounts.get(account.id);
        if (current?.status === "active") {
          await this.deps.accounts.put(account.id, { ...current, status: "reauth_required", lastError: "服务拒绝了凭据，请重新授权", updatedAt: this.now() }); this.deps.onChanged?.();
        }
      }
      if (result.status >= 400 && !input.allowStatuses?.includes(result.status)) throw new Error("连接请求失败（HTTP " + result.status + "）");
      return { ...result, taint: "untrusted" };
    }
    throw new Error("连接请求重试次数过多");
  }

  private async authenticatedRequest(account: ConnectionAccountRecord, declaration: ConnectionDeclaration, secret: SecretPayload,
    raw: string, input: ConnectionFetchRequest, signal: AbortSignal): Promise<HttpOnceResult> {
    let url = allowedUrl(raw, declaration, account), method = input.method ?? (input.json === undefined ? "GET" : "POST");
    let body = input.json === undefined ? input.body : JSON.stringify(input.json);
    let headers = withoutHeaders(input.headers ?? {}, ["authorization", "cookie", "proxy-authorization", "host", ...(declaration.apiKey?.in === "header" ? [declaration.apiKey.name] : [])]);
    if (input.json !== undefined) headers["content-type"] = "application/json";
    let queryKey: string | undefined;
    if (declaration.type === "api-key") {
      const api = declaration.apiKey!; const value = (api.prefix ?? "") + secret.apiKey;
      if (api.in === "header") headers[api.name] = value; else { queryKey = api.name; url.searchParams.set(api.name, value); }
    } else if (declaration.type === "basic") headers.authorization = "Basic " + Buffer.from(secret.username + ":" + secret.password).toString("base64");
    else headers.authorization = (secret.tokenType ?? "Bearer") + " " + secret.accessToken;
    for (let redirect = 0; redirect <= 5; redirect++) {
      signal.throwIfAborted();
      if (this.deps.accounts.get(account.id)?.status !== "active") throw new Error("连接账号已撤销或需要重新授权");
      const result = await this.transport({ url: url.href, method, body, headers }, hosts(declaration, account), signal);
      if (result.status >= 300 && result.status < 400 && result.headers.location) {
        const next = allowedUrl(result.headers.location, declaration, account, url.href);
        if (next.origin !== url.origin) {
          headers = withoutHeaders(headers, ["authorization", "cookie", "proxy-authorization", ...(declaration.apiKey?.in === "header" ? [declaration.apiKey.name] : [])]);
          if (queryKey) next.searchParams.delete(queryKey);
          next.searchParams.delete("access_token"); next.searchParams.delete("token");
        }
        if (result.status === 303 || [301, 302].includes(result.status) && method.toUpperCase() === "POST") {
          method = "GET"; body = undefined; headers = withoutHeaders(headers, ["content-type", "content-length"]);
        }
        url = next; continue;
      }
      return result;
    }
    throw new Error("连接重定向次数过多");
  }
  dispose(): void { this.disposed = true; this.controller.abort(new Error("连接服务已关闭")); for (const id of [...this.pending.keys()]) this.removePending(id); }
}
