import { resolve } from "node:path";
import type { KvTable } from "@deepseek-ai/dsh-storage-domain";
import { z } from "zod";
import type { ConnectionDeclaration, PackManifest, PackSummary } from "../../sdk/index.ts";
import { canonicalJson } from "../../core/utils.ts";
import type { ScannedPack } from "./packScanner.ts";

export interface TrustedPackRecord {
  id: string;
  packId: string;
  version: string;
  packDir: string;
  codeSha256: string;
  permissionsHash: string;
  runtime: PackManifest["runtime"];
  permissions: PackManifest["permissions"];
  connections?: PackManifest["connections"];
  devMode: boolean;
  devSuspended?: boolean;
  enabled: boolean;
  trustedOutputHash?: string;
  approvedAt: number;
  updatedAt: number;
}

export const trustedPackSchema: z.ZodType<TrustedPackRecord> = z.object({
  id: z.string(), packId: z.string(), version: z.string(), packDir: z.string(),
  codeSha256: z.string().regex(/^[a-f0-9]{64}$/), permissionsHash: z.string().regex(/^[a-f0-9]{64}$/),
  runtime: z.enum(["sandbox", "node", "python"]),
  permissions: z.object({ hosts: z.array(z.string()).optional(), connections: z.array(z.string()).optional(),
    llm: z.boolean().optional(), vars: z.enum(["none", "read", "write"]).optional(),
    files: z.enum(["none", "spill-only", "workspace-read", "workspace-write"]).optional(), webhook: z.boolean().optional() }),
  connections: z.record(z.string(), z.custom<ConnectionDeclaration>(value => !!value && typeof value === "object")).optional(),
  devMode: z.boolean(), devSuspended: z.boolean().optional(), enabled: z.boolean(), trustedOutputHash: z.string().optional(), approvedAt: z.number(), updatedAt: z.number(),
});

export function packTrustKey(pack: Pick<ScannedPack, "packDir" | "manifest">): string {
  let directory = resolve(pack.packDir);
  if (process.platform === "win32") directory = directory.toLowerCase();
  return JSON.stringify([pack.manifest.id, directory]);
}

const contains = (allowed: readonly string[] | undefined, requested: readonly string[] | undefined) =>
  (requested ?? []).every(value => allowed?.includes(value));
const rank = (value: string | undefined, modes: readonly string[]) => modes.indexOf(value ?? "none");

/** Narrowing grants is safe in dev mode. New endpoints, auth routes and scope choices require review. */
export function permissionsExpanded(
  before: Pick<TrustedPackRecord, "permissions" | "connections" | "runtime">,
  after: Pick<PackManifest, "permissions" | "connections" | "runtime">,
): boolean {
  if (before.runtime !== after.runtime) return true;
  const old = before.permissions, next = after.permissions;
  if (!contains(old.hosts, next.hosts) || !contains(old.connections, next.connections) ||
      next.llm === true && old.llm !== true || next.webhook === true && old.webhook !== true ||
      rank(next.vars, ["none", "read", "write"]) > rank(old.vars, ["none", "read", "write"]) ||
      rank(next.files, ["none", "spill-only", "workspace-read", "workspace-write"]) > rank(old.files, ["none", "spill-only", "workspace-read", "workspace-write"])) return true;
  for (const [key, connection] of Object.entries(after.connections ?? {})) {
    const prior = before.connections?.[key];
    if (!prior || prior.type !== connection.type || !contains(prior.hosts, connection.hosts) ||
        connection.allowUserBaseUrl === true && prior.allowUserBaseUrl !== true) return true;
    if (canonicalJson(prior.apiKey ?? null) !== canonicalJson(connection.apiKey ?? null)) return true;
    if (connection.oauth2) {
      if (!prior.oauth2 || prior.oauth2.authorizeUrl !== connection.oauth2.authorizeUrl || prior.oauth2.tokenUrl !== connection.oauth2.tokenUrl ||
          !contains(prior.oauth2.scopes, connection.oauth2.scopes) ||
          connection.oauth2.allowClientSecret === true && prior.oauth2.allowClientSecret !== true ||
          canonicalJson(prior.oauth2.client) !== canonicalJson(connection.oauth2.client) ||
          canonicalJson(prior.oauth2.extraAuthParams ?? {}) !== canonicalJson(connection.oauth2.extraAuthParams ?? {})) return true;
    }
  }
  return false;
}

type TrustTable = Pick<KvTable<string, TrustedPackRecord>, "get" | "put" | "entries">;

export class PackTrustStore {
  constructor(private readonly table: TrustTable) {}

  record(pack: ScannedPack): TrustedPackRecord | undefined { return this.table.get(packTrustKey(pack)); }

  status(pack: ScannedPack): PackSummary["trustState"] {
    const record = this.record(pack);
    if (!record) return "untrusted";
    if (!record.enabled) return "disabled";
    if (record.devSuspended) return "modified";
    return record.version === pack.manifest.version && record.codeSha256 === pack.codeSha256 &&
      record.permissionsHash === pack.permissionsHash && record.runtime === pack.manifest.runtime ? "trusted" : "modified";
  }

  async trust(pack: ScannedPack, options: { devMode?: boolean } = {}): Promise<TrustedPackRecord> {
    const now = Date.now();
    const record: TrustedPackRecord = {
      id: packTrustKey(pack), packId: pack.manifest.id, version: pack.manifest.version, packDir: pack.packDir,
      codeSha256: pack.codeSha256, permissionsHash: pack.permissionsHash, runtime: pack.manifest.runtime,
      permissions: structuredClone(pack.manifest.permissions),
      ...(pack.manifest.connections ? { connections: structuredClone(pack.manifest.connections) } : {}),
      devMode: options.devMode ?? this.record(pack)?.devMode ?? false, enabled: true, approvedAt: now, updatedAt: now,
    };
    await this.table.put(record.id, record);
    return record;
  }

  trustedOutput(pack: ScannedPack): boolean { return this.record(pack)?.trustedOutputHash === pack.codeSha256; }
  /** Output trust is pinned to the exact code hash, so any code change makes process output untrusted again. */
  async setOutputTrust(pack: ScannedPack, trusted: boolean): Promise<void> {
    const record = this.record(pack);
    if (!record || this.status(pack) !== "trusted") throw new Error("请先信任启用当前包");
    const next = { ...record, updatedAt: Date.now() };
    if (trusted) next.trustedOutputHash = pack.codeSha256;
    else delete next.trustedOutputHash;
    await this.table.put(next.id, next);
  }

  async setEnabled(pack: ScannedPack, enabled: boolean): Promise<void> {
    const record = this.record(pack);
    if (!record) throw new Error("请先审阅权限并信任启用此包");
    await this.table.put(record.id, { ...record, enabled, updatedAt: Date.now() });
  }

  async setDevMode(pack: ScannedPack, devMode: boolean): Promise<void> {
    const record = this.record(pack);
    if (!record || devMode && this.status(pack) !== "trusted") throw new Error("启用开发模式前请先确认当前包的代码与权限");
    await this.table.put(record.id, { ...record, devMode, updatedAt: Date.now() });
  }

  /** Called after each static rescan; it never promotes an untrusted/disabled pack. */
  async acceptReload(pack: ScannedPack): Promise<PackSummary["trustState"]> {
    const record = this.record(pack), state = this.status(pack);
    if (state !== "modified" || !record?.devMode || record.devSuspended) return state;
    if (permissionsExpanded(record, pack.manifest)) {
      await this.table.put(record.id, { ...record, devSuspended: true, updatedAt: Date.now() });
      return "modified";
    }
    const next: TrustedPackRecord = { ...record, version: pack.manifest.version, codeSha256: pack.codeSha256,
      permissionsHash: pack.permissionsHash, permissions: structuredClone(pack.manifest.permissions),
      ...(pack.manifest.connections ? { connections: structuredClone(pack.manifest.connections) } : { connections: undefined }),
      updatedAt: Date.now() };
    await this.table.put(next.id, next);
    return "trusted";
  }
}
