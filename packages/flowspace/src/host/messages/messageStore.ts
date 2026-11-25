import { createHash } from "node:crypto";
import { defineDomain, domainTable, type KvTable } from "@deepseek-ai/dsh-storage-domain";
import { z } from "zod";
import type { FlowSpill, JsonValue, MessageEndpoint, MessageEnvelope, MessagePart, MessageState } from "../../sdk/index.ts";
import { isTerminalMessageState } from "../../core/messages.ts";
import { KeyedSerialQueue } from "../serialQueue.ts";

export interface StoredMessage {
  envelope: MessageEnvelope;
  preview: string;
  partsSpill?: FlowSpill;
  receipt?: JsonValue;
  adapterKind?: string;
  recipientSessionId?: string;
  nextAttemptAt?: number;
  releaseFingerprint?: string;
  dispatchAt?: number;
}
export interface MessageGrantRecord {
  id: string;
  linkId: string;
  nodeId: string;
  fingerprint: string;
  trusted: boolean;
  allowWake: boolean;
  updatedAt: number;
}
export interface MessageEndpointState {
  id: string;
  nodeId?: string;
  taint?: "untrusted";
  sequence?: number;
  deliveries?: number[];
  updatedAt: number;
}

export const messageEndpointSchema = z.object({ nodeId: z.string().min(1), portId: z.literal("message") });
export const messagePartsSchema = z.array(z.strictObject({ type: z.literal("text"), text: z.string() })).min(1);
export const messageEnvelopeSchema: z.ZodType<MessageEnvelope> = z.object({
  id: z.string(), linkId: z.string(), seq: z.number().int().positive(), from: messageEndpointSchema, to: messageEndpointSchema,
  parts: z.array(z.strictObject({ type: z.literal("text"), text: z.string() })), replyTo: z.string().optional(), hop: z.number().int().nonnegative(),
  taint: z.literal("untrusted").optional(), state: z.enum(["pending", "held", "accepted", "delivered", "failed", "expired", "cancelled"]),
  reason: z.string().optional(), attempts: z.number().int().nonnegative(), createdAt: z.number(), updatedAt: z.number(),
});
const spillSchema = z.object({ locator: z.string(), preview: z.string(), bytes: z.number().nonnegative() });
export const storedMessageSchema: z.ZodType<StoredMessage> = z.object({
  envelope: messageEnvelopeSchema, preview: z.string(), partsSpill: spillSchema.optional(), receipt: z.json().optional(),
  adapterKind: z.string().optional(), recipientSessionId: z.string().optional(), nextAttemptAt: z.number().optional(),
  releaseFingerprint: z.string().optional(), dispatchAt: z.number().optional(),
});
export const messageGrantSchema: z.ZodType<MessageGrantRecord> = z.object({
  id: z.string(), linkId: z.string(), nodeId: z.string(), fingerprint: z.string(), trusted: z.boolean(), allowWake: z.boolean(), updatedAt: z.number(),
});
export const messageEndpointStateSchema: z.ZodType<MessageEndpointState> = z.object({
  id: z.string(), nodeId: z.string().optional(), taint: z.literal("untrusted").optional(),
  sequence: z.number().int().nonnegative().optional(), deliveries: z.array(z.number()).optional(), updatedAt: z.number(),
});

/** Message bodies and grants are private runtime state, absent from every editable canvas document. */
export const flowspaceMessagesDomain = defineDomain({
  // Published rc.3 domain identifiers accept underscores, not hyphens.
  name: "flowspace_messages", version: 1, layout: "per-record", invalidRecords: "backup-and-skip",
  tables: {
    message_records: domainTable(storedMessageSchema),
    message_link_grants: domainTable(messageGrantSchema),
    message_endpoint_state: domainTable(messageEndpointStateSchema),
  },
});

type Table<T> = Pick<KvTable<string, T>, "get" | "put" | "delete" | "entries" | "update">;
export interface MessageTables {
  records: Table<StoredMessage>;
  grants: Table<MessageGrantRecord>;
  endpoints: Table<MessageEndpointState>;
}
export interface MessageSpills {
  spillParts(parts: MessagePart[], owner: { nodeId: string; messageId: string }): Promise<FlowSpill>;
  hydrateParts(spill: FlowSpill): Promise<MessagePart[]>;
}
export const MESSAGE_STATES: MessageState[] = ["pending", "held", "accepted", "delivered", "failed", "expired", "cancelled"];

export function messageIdentity(linkId: string, from: MessageEndpoint, clientMessageId: string): string {
  return createHash("sha256").update(JSON.stringify([linkId, from.nodeId, from.portId, clientMessageId])).digest("hex");
}

/** rc.3 JSON per-record storage uses keys as filenames and accepts only letters, digits, '_' and '-'. */
export function messageStateKey(kind: "node" | "link", id: string): string {
  return kind + "-" + createHash("sha256").update(id).digest("hex");
}

export class MessageStore {
  private readonly serial = new KeyedSerialQueue();
  constructor(private readonly tables: MessageTables, private readonly spills?: MessageSpills) {}

  records(): StoredMessage[] { return [...this.tables.records.entries()].map(([, record]) => structuredClone(record)); }
  get(id: string): StoredMessage | undefined {
    const record = this.tables.records.get(id); return record && structuredClone(record);
  }
  async put(record: StoredMessage): Promise<void> {
    const value = structuredClone(record);
    if (this.tables.records.get(record.envelope.id)) await this.tables.records.update(record.envelope.id,
      current => isTerminalMessageState(current.envelope.state) ? current : value);
    else await this.tables.records.put(record.envelope.id, value);
  }
  async delete(id: string): Promise<void> { await this.tables.records.delete(id); }
  grants(): MessageGrantRecord[] { return [...this.tables.grants.entries()].map(([, record]) => structuredClone(record)); }
  async putGrant(record: MessageGrantRecord): Promise<void> { await this.tables.grants.put(record.id, structuredClone(record)); }
  async deleteGrant(id: string): Promise<void> { await this.tables.grants.delete(id); }
  endpoint(nodeId: string): MessageEndpointState | undefined { return this.tables.endpoints.get(messageStateKey("node", nodeId)); }

  async markEndpoint(nodeId: string, now: number): Promise<void> {
    await this.serial.run("node:" + nodeId, async () => {
      const id = messageStateKey("node", nodeId), current = this.tables.endpoints.get(id);
      if (current) await this.tables.endpoints.update(id, previous => ({ ...previous, nodeId, taint: "untrusted", updatedAt: now }));
      else await this.tables.endpoints.put(id, { id, nodeId, taint: "untrusted", updatedAt: now });
    });
  }

  async nextSequence(linkId: string, now: number): Promise<number> {
    return this.serial.run("link:" + linkId, async () => {
      const id = messageStateKey("link", linkId), current = this.tables.endpoints.get(id);
      // Recover the high-water mark even if one endpoint state record was skipped as corrupt.
      const sequence = Math.max(current?.sequence ?? 0, ...this.records().filter(record => record.envelope.linkId === linkId).map(record => record.envelope.seq)) + 1;
      if (current) await this.tables.endpoints.update(id, previous => ({ ...previous, sequence, updatedAt: now }));
      else await this.tables.endpoints.put(id, { id, sequence, updatedAt: now });
      return sequence;
    });
  }

  async reserveDelivery(linkId: string, nodeId: string, perMinute: number, now: number): Promise<number | undefined> {
    return this.serial.run("delivery-limits", async () => {
      const keys = [{ id: messageStateKey("link", linkId), limit: perMinute }, { id: messageStateKey("node", nodeId), limit: 60 }];
      const rows = keys.map(key => ({ ...key, current: this.tables.endpoints.get(key.id),
        times: (this.tables.endpoints.get(key.id)?.deliveries ?? []).filter(time => time > now - 60_000) }));
      const blocked = rows.filter(row => row.times.length >= row.limit);
      if (blocked.length) return Math.max(...blocked.map(row => row.times[0] + 60_000));
      for (const row of rows) {
        const deliveries = [...row.times, now];
        if (row.current) await this.tables.endpoints.update(row.id, previous => ({ ...previous, deliveries, updatedAt: now }));
        else await this.tables.endpoints.put(row.id, { id: row.id, deliveries, updatedAt: now });
      }
      return undefined;
    });
  }

  async create(envelope: MessageEnvelope): Promise<StoredMessage> {
    const existing = this.get(envelope.id); if (existing) return existing;
    const parts = messagePartsSchema.parse(envelope.parts);
    const bytes = Buffer.byteLength(JSON.stringify(parts));
    if (bytes > 64 * 1024) throw new Error("单条消息不能超过 64 KiB");
    const preview = parts.map(part => part.text).join("\n").slice(0, 160);
    const record: StoredMessage = { envelope: structuredClone(envelope), preview };
    if (bytes > 4096) {
      if (!this.spills) throw new Error("长消息需要受管内容存储");
      record.partsSpill = await this.spills.spillParts(parts, { nodeId: envelope.from.nodeId, messageId: envelope.id });
      record.envelope.parts = [];
    }
    await this.put(record);
    return record;
  }

  /** The adapter transaction persists its intent before awaiting transport, without resurrecting a cancelled message. */
  async acceptIntent(id: string, expected: { state: MessageState; updatedAt: number },
    intent: { adapterKind: string; recipientSessionId?: string; at: number }): Promise<StoredMessage | undefined> {
    let accepted = false;
    const result = await this.tables.records.update(id, current => {
      if (current.envelope.state !== expected.state || current.envelope.updatedAt !== expected.updatedAt || isTerminalMessageState(current.envelope.state)) return current;
      accepted = true;
      const next = structuredClone(current);
      next.envelope.state = "accepted"; next.envelope.attempts++; next.envelope.updatedAt = intent.at;
      delete next.envelope.reason; delete next.nextAttemptAt;
      next.adapterKind = intent.adapterKind; next.dispatchAt = intent.at;
      if (intent.recipientSessionId) next.recipientSessionId = intent.recipientSessionId; else delete next.recipientSessionId;
      return next;
    });
    return accepted ? structuredClone(result) : undefined;
  }

  async envelope(record: StoredMessage): Promise<MessageEnvelope> {
    const envelope = structuredClone(record.envelope);
    if (record.partsSpill) {
      if (!this.spills) throw new Error("消息正文存储不可用");
      envelope.parts = messagePartsSchema.parse(await this.spills.hydrateParts(record.partsSpill));
    }
    return envelope;
  }

  async history(linkId: string, cursor?: string, pageSize = 50): Promise<{ messages: MessageEnvelope[]; nextCursor?: string }> {
    const before = cursor === undefined ? Infinity : Number(cursor);
    if (!(before > 0)) throw new Error("无效的消息历史游标");
    const records = this.records().filter(record => record.envelope.linkId === linkId && record.envelope.seq < before)
      .sort((a, b) => b.envelope.seq - a.envelope.seq);
    const page = records.slice(0, pageSize);
    return { messages: await Promise.all(page.map(record => this.envelope(record))),
      ...(records.length > pageSize ? { nextCursor: String(page.at(-1)!.envelope.seq) } : {}) };
  }

  async prune(now: number): Promise<void> {
    const records = this.records();
    const byLink = new Map<string, StoredMessage[]>();
    for (const record of records) if (isTerminalMessageState(record.envelope.state)) {
      const list = byLink.get(record.envelope.linkId) ?? []; list.push(record); byLink.set(record.envelope.linkId, list);
    }
    for (const list of byLink.values()) {
      list.sort((a, b) => b.envelope.updatedAt - a.envelope.updatedAt || b.envelope.seq - a.envelope.seq);
      for (const [index, record] of list.entries()) if (index >= 500 || now - record.envelope.updatedAt >= 30 * 86400_000)
        await this.delete(record.envelope.id);
    }
  }
}
