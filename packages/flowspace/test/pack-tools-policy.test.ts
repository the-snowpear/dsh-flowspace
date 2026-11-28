import test, { type TestContext } from "node:test";
import { type PackManifest, type ManifestNodeDecl, type ConnectionDeclaration, type ConnectionAccountRecord, type JsonValue } from "../src/sdk/index.ts";
import { registerPackManifest } from "../src/core/nodes/catalog.ts";
import { Context, Service } from "@deepseek-ai/cordis";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { type Agent } from "@deepseek-ai/dsh-agent";
import { newNode, newFlowNode, newEdge, emptyDocument, newControlAgentNode } from "../src/core/document.ts";
import { PackToolService } from "../src/host/packTools.ts";
import { type ToolRunContext } from "@deepseek-ai/dsh-tools";
import assert from "node:assert/strict";
import { hasSideEffects } from "../src/core/nodes/policy.ts";
import { stripForPortableTemplate, stripForFreshInstance } from "../src/core/nodeFields.ts";
import { captureTemplate, instantiateTemplate } from "../src/core/templates.ts";
import { serializeSubgraphClipboard, pasteSubgraphClipboard } from "../src/client/subgraphs.ts";
import { applyDocumentPatch, classifyDocumentDiff } from "../src/core/documentPatch.ts";
import { type IncomingMessage, createServer, request as httpRequest } from "node:http";
import { type CredentialRecord, type CredentialKey } from "@deepseek-ai/dsh-credentials/types";
import { KeyedSerialQueue } from "../src/host/serialQueue.ts";
import { Connections, connectionAccountSchema, OAUTH_CALLBACK_PATH } from "../src/host/connections.ts";
import { type HttpOnceResult } from "../src/host/packs/http.ts";
import { createHash } from "node:crypto";
import { operationToolSchema, OperationService } from "../src/host/nodes/operations.ts";
import { type FlowEdge, type GitActionRequest, type RunStep, type FlowspaceRun } from "../src/types.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { TaintGuard } from "../src/host/taintGuard.ts";
import { expandAgentReferences } from "../src/core/agentSlots.ts";
import { scanPackDirectory } from "../src/host/packs/packScanner.ts";
import { SandboxRunner } from "../src/host/packs/sandboxRunner.ts";
import { createCapabilityBridge } from "../src/host/packs/capabilityBridge.ts";
import { packTriggerOutputs } from "../src/host/packs/values.ts";
import { triggerRecordKey } from "../src/host/triggerRuntime.ts";
import { triggerFixture } from "./trigger-fixture.ts";
import { fileURLToPath } from "node:url";
import recording from "../../../examples/packs/gmail/recordings.json" with { type: "json" };

const requireTools = createRequire(import.meta.resolve("@deepseek-ai/dsh-tools"));

const { default: NativeSystemPrompt } = await import(pathToFileURL(requireTools.resolve("@deepseek-ai/dsh-system-prompt")).href);

const { default: NativeTools } = await import(pathToFileURL(requireTools.resolve("@deepseek-ai/dsh-tools")).href);

const { createScope } = await import(pathToFileURL(requireTools.resolve("@deepseek-ai/dsh-scope")).href);

function pack(runtime: PackManifest["runtime"] = "sandbox", sideEffects = false): PackManifest {
  return { protocol: 1, id: "tool-spec", version: "1.0.0", title: "Tools", runtime, permissions: {}, contributes: { nodes: [{
    flowType: "tool-spec/node", version: 1, family: "data", title: "工具", icon: "data", faces: ["tool"], capabilities: { sideEffects },
    configSchema: { type: "object", properties: { prefix: { type: "string", default: "p" } } },
    toolSchema: { name: "same_name", description: { zh: "节点工具", en: "Node tool" },
      parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false } },
    ports: [{kind:"fixed",id:"tool",role:"reference",direction:"out",dataType:"text",purpose:"tool"}],
  }] } };
}

async function fixture(t: TestContext, options: { runtime?: PackManifest["runtime"]; sideEffects?: boolean } = {}) {
  const manifest = pack(options.runtime, options.sideEffects);
  const unregister = registerPackManifest(manifest);
  const ctx = new Context();
  const promptPlugin = ctx.plugin(NativeSystemPrompt, { includeHarnessIdentity: false });
  const toolsPlugin = ctx.plugin(NativeTools);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const key = { id: "tool-session" };
  const scope = createScope(ctx, key);
  const agent = Object.assign(key, {ctx:scope.ctx}) as Agent;
  const registry = agent.ctx.get("tools")!;
  const target = { ...newNode("agent", 400, 0), sessionId: agent.id };
  const source = newFlowNode("tool-spec/node", 0, 0);
  const edge = { ...newEdge(source.id,target.id,"reference"),sourcePort:"tool",slot:"tool" as const };
  const doc = {...emptyDocument(),nodes:[source,target],edges:[edge]};
  let tainted = false;
  let fingerprint = "hash-1";
  let requests = 0;
  let invocations = 0;
  let approve: () => Promise<string> = async () => "allowed-once";
  const approval = {request:async()=>{requests++;return approve();}};
  class ApprovalStub extends Service {
    constructor(pluginContext: Context) { super(pluginContext, "approval"); }
    request() { return approval.request(); }
  }
  const approvalPlugin = ctx.plugin(ApprovalStub);
  await new Promise<void>(resolve => setImmediate(resolve));
  const service = new PackToolService({document:()=>doc,isTainted:()=>tainted,fingerprint:()=>fingerprint,locale:()=>"en",
    invoke:async(node,args)=>{invocations++;return {content:node.config?.prefix+":"+args.value,structured:{ok:true}}},
  });
  const exec = (): ToolRunContext => ({ agent,callId:"call-1",rootCallId:"call-1",token:Symbol(),name:"unused",arguments:{},
    signal:new AbortController().signal,deferContext(){},concludeTurn(){} } as ToolRunContext);
  const invoke = async (value: unknown = {value:"hi"}) => {
    const registration = service.tools(agent.id)[0];
    return registry.get(registration.name,agent)!.execute(value,exec());
  };
  t.after(async()=>{service.dispose();unregister();await scope.dispose();await approvalPlugin.dispose();await toolsPlugin.dispose();await promptPlugin.dispose();});
  return {ctx,agent,registry,target,source,edge,doc,manifest,service,exec,invoke,
    taint:(value:boolean)=>{tainted=value},fingerprint:(value:string)=>{fingerprint=value},approve:(value:()=>Promise<string>)=>{approve=value},
    counts:()=>({requests,invocations})};
}

test("native tool registration is Agent-local, namespaced and projects the declared tool schema",async t=>{
  const f=await fixture(t);
  f.service.attach(f.target,f.agent);
  const registration=f.service.tools(f.agent.id)[0];
  assert.match(registration.name,/^fs_same_name_[a-f0-9]{10}$/);
  const tool=f.registry.get(registration.name,f.agent)!;
  assert.equal(tool.description,"Node tool");
  assert.deepEqual(tool.parameters,f.manifest.contributes.nodes![0].toolSchema!.parameters);
  assert.equal(f.registry.get(registration.name,{id:"another"}),undefined);
  assert.deepEqual(await f.invoke(),{content:"p:hi",structured:{ok:true}});
  assert.deepEqual(f.counts(),{requests:0,invocations:1});
  await assert.rejects(()=>f.invoke({value:1}));
  assert.equal(f.counts().invocations,1);
  const other=newFlowNode("tool-spec/node",0,200);
  f.doc.nodes.push(other);
  f.doc.edges.push({...newEdge(other.id,f.target.id,"reference"),sourcePort:"tool",slot:"tool"});
  f.service.refresh();
  assert.equal(new Set(f.service.tools(f.agent.id).map(tool=>tool.name)).size,2);
});

test("approval waits recheck the live edge, configuration and code fingerprint before invoking",async t=>{
  const f=await fixture(t,{sideEffects:true});
  f.service.attach(f.target,f.agent);
  let release!:()=>void;
  f.approve(async()=>{await new Promise<void>(resolve=>{release=resolve});return "allowed-once"});
  const pending=f.invoke();
  await new Promise<void>(resolve=>setImmediate(resolve));
  f.source.config={prefix:"changed"};
  release();
  await assert.rejects(pending,/配置或包授权已变化/);
  assert.equal(f.counts().invocations,0);
  f.service.refresh();
  const next=f.invoke();
  await new Promise<void>(resolve=>setImmediate(resolve));
  f.fingerprint("hash-2");
  release();
  await assert.rejects(next,/配置或包授权已变化/);
  assert.equal(f.counts().invocations,0);
});

test("removed, rebound and impersonated tool references cannot execute retained definitions",async t=>{
  const f=await fixture(t);
  f.service.attach(f.target,f.agent);
  const registration=f.service.tools(f.agent.id)[0];
  const tool=f.registry.get(registration.name,f.agent)!;
  await assert.rejects(()=>tool.execute({value:"hi"},{...f.exec(),agent:{...f.agent,id:"foreign"} as Agent}),/不属于/);
  f.doc.edges=[];
  await assert.rejects(()=>tool.execute({value:"hi"},f.exec()),/引用/);
  f.service.refresh();
  assert.equal(f.registry.get(registration.name,f.agent),undefined);
  assert.deepEqual(f.counts(),{requests:0,invocations:0});
});

const declaration = (name = "step"): ManifestNodeDecl => ({ flowType: `policy.test/${name}`, version: 1, family: "exec",
  icon: "bolt", title: name, faces: ["run"], configSchema: { type: "object", properties: { account: { type: "string" } } },
  ui: { account: { widget: "connection", connectionKey: "api" } }, capabilities: {}, ports: [
    { kind: "fixed", id: "in", role: "continuation", direction: "in", dataType: "text" },
    { kind: "fixed", id: "out", role: "continuation", direction: "out", dataType: "text" },
  ] });

const packPolicyPack = (node = declaration()): PackManifest => ({ protocol: 1, id: "policy.test", version: "1.0.0", title: "Policy",
  runtime: "sandbox", permissions: {}, connections: { api: { type: "api-key", title: "API", hosts: ["api.example.com"], apiKey: { in: "header", name: "Authorization" } } },
  contributes: { nodes: [node] } });

test("side effects derive from runtime and requested capabilities, not only author flags", t => {
  const variants: Array<Partial<PackManifest>> = [
    { runtime: "node" }, { runtime: "python" }, { permissions: { hosts: ["api.example.com"] } },
    { permissions: { connections: ["api"] } }, { permissions: { files: "workspace-write" } },
  ];
  for (const variant of variants) {
    const manifest = { ...packPolicyPack(), ...variant }, dispose = registerPackManifest(manifest);
    t.after(dispose);
    assert.equal(hasSideEffects(newFlowNode("policy.test/step", 0, 0)), true, JSON.stringify(variant));
    dispose();
  }
  const dispose = registerPackManifest(packPolicyPack());
  t.after(dispose);
  assert.equal(hasSideEffects(newFlowNode("policy.test/step", 0, 0)), false);
  assert.equal(hasSideEffects(newFlowNode("flowspace/exec-terminal", 0, 0)), true);
});

test("portable templates and copied instances disable custom triggers and strip credentials and trust", t => {
  const decl = declaration("trigger"); decl.faces = ["manual", "poll"]; decl.capabilities = { resourceOnly: true, emitsTriggerTokens: true };
  t.after(registerPackManifest(packPolicyPack(decl)));
  const doc = emptyDocument(), group = newNode("group", 0, 0), source = newFlowNode(decl.flowType, 100, 100);
  source.parentId = group.id; source.trigger = { enabled: true, intervalSec: 30 }; source.config = { account: "secret-account-id" };
  source.agentAuthoredApproved = "trusted"; source.taint = "untrusted"; doc.nodes = [group, source];
  for (const cleanup of [stripForPortableTemplate, stripForFreshInstance]) {
    const clean = cleanup(structuredClone(source));
    assert.equal(clean.trigger?.enabled, false); assert.equal(clean.config?.account, "");
    assert.equal(clean.agentAuthoredApproved, undefined); assert.equal(clean.taint, undefined);
  }
  const template = captureTemplate(doc, group.id, "Trigger", "");
  assert.equal(template.nodes[0].trigger?.enabled, false);
  assert.equal(template.nodes[0].config?.account, "");
  const instantiated = emptyDocument(); instantiateTemplate(instantiated, template, 0, 0, "Copy");
  assert.equal(instantiated.nodes.find(node => node.flowType === decl.flowType)?.trigger?.enabled, false);
  const clipboard = serializeSubgraphClipboard(doc, [source.id]);
  const pasted = pasteSubgraphClipboard(emptyDocument(), clipboard);
  assert.equal(pasted.nodes[0].trigger?.enabled, false); assert.equal(pasted.nodes[0].config?.account, "");
  assert.equal(source.trigger.enabled, true); assert.equal(source.config.account, "secret-account-id");
});

test("director-created custom side effects and triggers require review and never self-enable", t => {
  const trigger = declaration("trigger"); trigger.faces = ["manual"]; trigger.capabilities = { resourceOnly: true, emitsTriggerTokens: true };
  const manifest = packPolicyPack(); manifest.runtime = "node"; manifest.contributes.nodes!.push(trigger);
  t.after(registerPackManifest(manifest));
  const doc = emptyDocument(), actor = newControlAgentNode("director", 0, 0);
  actor.trustTier = "autonomous"; doc.nodes = [actor];
  const added = applyDocumentPatch(doc, [
    { op: "add_node", clientId: "$effect", kind: "flow", flowType: "policy.test/step", title: "Effect" },
    { op: "add_node", clientId: "$trigger", kind: "flow", flowType: trigger.flowType, title: "Trigger" },
  ], { actorNodeId: actor.id, directorRevision: 1 });
  for (const node of added.document.nodes.filter(node => node.id !== actor.id)) {
    assert.equal(node.agentAuthored, true); assert.equal(node.agentAuthoredApproved, undefined);
  }
  const createdTrigger = added.document.nodes.find(node => node.flowType === trigger.flowType)!;
  assert.equal(createdTrigger.trigger?.enabled, false);
  const enabled = structuredClone(added.document); enabled.nodes.find(node => node.id === createdTrigger.id)!.trigger!.enabled = true;
  assert.ok(classifyDocumentDiff(added.document, enabled, actor, new Set(), "full").approvals.some(item => item.code === "enable_trigger"));
});

type StubRequest = { url: URL; headers: IncomingMessage["headers"]; body: string; method: string };

type StubReply = { status?: number; headers?: Record<string, string>; body?: unknown };

async function connectionsFixture(t: TestContext, declarations: Record<string, ConnectionDeclaration>, handler: (request: StubRequest) => StubReply | Promise<StubReply>, owner = "connections-spec") {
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
    credentials: () => credentials, connection: (packId, key) => packId === owner ? declarations[key] : undefined,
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

test("Gmail inbox runs recorded exchanges through QuickJS, Connections and the durable trigger inbox", async t => {
  const pack = await scanPackDirectory(fileURLToPath(new URL("../../../examples/packs/gmail/", import.meta.url)));
  t.after(registerPackManifest(pack.manifest));
  let profile = recording.profile, history: (url: URL) => StubReply = () => ({ body: recording.firstPage });
  let profileStatus: number | undefined;
  const f = await connectionsFixture(t, pack.manifest.connections!, req => {
    if (req.url.hostname === "oauth2.googleapis.com") {
      const refresh = new URLSearchParams(req.body).get("grant_type") === "refresh_token";
      return { body: { access_token: refresh ? "fixture-renewed" : "fixture-original", refresh_token: "fixture-refresh" } };
    }
    if (req.url.pathname.endsWith("/history")) return history(req.url);
    if (req.url.pathname.endsWith("/profile")) {
      if (profileStatus) { const status = profileStatus; profileStatus = undefined; return { status }; }
      return { body: profile };
    }
    if (req.url.pathname.endsWith("/messages")) return { body: recording.list };
    if (req.url.pathname.endsWith("/messages/m1")) return { body: recording.message };
    if (req.url.pathname.endsWith("/messages/send")) return { body: { id: "reply", threadId: "t1" } };
    return { status: 500 };
  }, "gmail");
  const pending = await f.service.beginOAuth({ packId: "gmail", connectionKey: "gmail", label: "Recording", clientId: "fixture-client" });
  const account = await f.service.completeOAuth({ pendingId: pending.pendingId, code: "fixture-code" });
  const node = newFlowNode("gmail/inbox", 0, 0); node.config = { account: account.id }; node.trigger = { enabled: true };
  const env = triggerFixture({ ...emptyDocument(), nodes: [node] });
  const runner = new SandboxRunner(); t.after(async () => { await env.runtime.dispose(); await runner.dispose(); });
  const bridge = createCapabilityBridge({ pack: pack.manifest, nodeId: node.id, canvasId: env.doc.id, callId: "fixture" }, {
    state: { get: () => undefined, put: assert.fail, delete: assert.fail }, log() {},
    fetchConnection: async request => await f.service.fetch("gmail", request.connectionKey, request, request.signal) as unknown as JsonValue,
  });
  const invoke = (flowType: string, face: "poll" | "sample" | "tool", args: import("../src/sdk/index.ts").JsonObject, signal = new AbortController().signal) =>
    runner.run({ packId: "gmail", packDir: pack.packDir, entry: pack.manifest.entry!, sources: pack.sources,
      flowType, face, request: { flowType, config: node.config!, ...args } }, bridge, signal);
  env.deps.invoke = (source, face, params, signal) => invoke(source.flowType!, face as "poll" | "sample", params, signal);
  env.deps.packEvent = (source, event) => packTriggerOutputs(source, event, { freeze: async value => value, hydrate: async value => value });
  const poll = () => env.runtime.poll(node.id);
  const record = () => env.records.get(triggerRecordKey(node.id))!;

  await t.test("first poll establishes the mailbox baseline without enumerating old mail", async () => {
    await poll(); assert.deepEqual(record().cursor, { historyId: "100" }); assert.deepEqual(record().inbox, []);
    assert.deepEqual(f.seen.filter(r => r.url.hostname === "gmail.googleapis.com").map(r => r.url.pathname), ["/gmail/v1/users/me/profile"]);
  });
  await t.test("each history page commits its events with the continuation token, then advances the watermark", async () => {
    await poll(); assert.deepEqual(record().cursor, { historyId: "100", pageToken: "p+/2" });
    assert.deepEqual(record().inbox.map(item => item.eventId), ["m1"]);
    history = () => ({ body: recording.lastPage });
    const update = env.records.update;
    env.records.update = async (...args) => { env.records.update = update; throw Error("recording storage unavailable"); };
    await poll(); assert.match(record().error!, /storage unavailable/);
    assert.deepEqual(record().cursor, { historyId: "100", pageToken: "p+/2" });
    assert.deepEqual(record().inbox.map(item => item.eventId), ["m1"]);
    await poll();
    assert.equal(f.seen.at(-1)!.url.searchParams.get("pageToken"), "p+/2");
    assert.equal(f.seen.at(-1)!.url.searchParams.get("startHistoryId"), "100");
    assert.deepEqual(record().cursor, { historyId: "199" }); assert.deepEqual(record().inbox.map(item => item.eventId), ["m1", "m2"]);
  });
  await t.test("redelivery of the same message ID creates no second run", async () => {
    await env.runtime.drain(node.id); assert.equal(env.runs.length, 2);
    await poll(); await env.runtime.drain(node.id); assert.equal(env.runs.length, 2); assert.deepEqual(record().inbox, []);
  });
  await t.test("persistent 429 backs off, records failure and keeps the checkpoint for retry", async () => {
    const before = record(); history = () => ({ status: 429, headers: { "retry-after": "2" } }); await poll();
    assert.deepEqual(f.waits, [2000, 2000, 2000]); assert.match(record().error!, /429/);
    assert.equal(record().checkpointSeq, before.checkpointSeq); assert.deepEqual(record().cursor, before.cursor);
    history = () => ({ body: { historyId: "200" } }); await poll();
    assert.equal(record().error, undefined); assert.deepEqual(record().cursor, { historyId: "200" });
  });
  await t.test("expired history marks a gap and re-establishes the baseline without replay", async () => {
    profile = { ...profile, historyId: "300" }; history = () => ({ status: 404 }); await poll();
    assert.equal(record().gap, true); assert.deepEqual(record().cursor, { historyId: "300" }); assert.deepEqual(record().inbox, []);
  });
  await t.test("401 refreshes the grant at the connection layer and retries the original request", async () => {
    profileStatus = 401; const before = f.seen.length; await poll();
    assert.deepEqual(f.seen.slice(before).map(r => r.url.pathname.split("/").at(-1)), ["history", "profile", "token", "profile"]);
    assert.equal(f.seen.at(-1)!.headers.authorization, "Bearer fixture-renewed"); assert.equal(record().error, undefined);
  });
  await t.test("an undeclared redirect is denied before credentials or requests leave the Gmail origin", async () => {
    history = () => ({ status: 302, headers: { location: "https://undeclared.example.invalid/mail" } }); await poll();
    assert.match(record().error!, /HTTPS origin/); assert.deepEqual(record().cursor, { historyId: "300" });
    assert.ok(!f.transport.some(attempt => new URL(attempt.url).hostname === "undeclared.example.invalid"));
  });
  await t.test("sampling leaves inbox and cursor intact, and both tools work inside QuickJS", async () => {
    const preview = await env.runtime.sample(node.id); assert.equal(preview?.taint, "untrusted");
    assert.deepEqual(record().cursor, { historyId: "300" }); assert.deepEqual(record().inbox, []);
    const found = await invoke("gmail/search", "tool", { args: { query: "from:team" } });
    assert.ok(JSON.stringify(found).includes("Agenda"));
    const result = await invoke("gmail/reply", "tool", { args: { messageId: "m1", body: "收到" } });
    assert.deepEqual(result, { content: "Sent reply reply", structured: { id: "reply", threadId: "t1" } });
    assert.equal(JSON.parse(f.seen.at(-1)!.body).threadId, "t1");
  });
});

const oauth: ConnectionDeclaration = { type: "oauth2-pkce", title: "OAuth", hosts: ["api.example.com"], oauth2: {
  authorizeUrl: "https://auth.example.com/authorize", tokenUrl: "https://auth.example.com/token", scopes: ["read"],
  client: "user-provided", allowClientSecret: true, extraAuthParams: { access_type: "offline", state: "attacker", redirect_uri: "https://evil.example" },
} };

test("API keys and basic secrets remain native credential grants while metadata stays secret-free", async t => {
  const f = await connectionsFixture(t, { api, basic: { type: "basic", title: "Basic", hosts: ["api.example.com"] } }, request => ({ body: { auth: request.headers.authorization, key: request.headers["x-api-key"] } }));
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

test("cross-origin redirects strip custom auth headers and query keys before the next allowed request", async t => {
  const query: ConnectionDeclaration = { ...api, apiKey: { in: "query", name: "api_key" } };
  const f = await connectionsFixture(t, { api, query }, request => request.url.hostname === "api.example.com"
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
  const f = await connectionsFixture(t, { oauth }, request => ({ body: { access_token: "access", refresh_token: "refresh", expires_in: 3600 } }));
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

test("concurrent 401 responses rotate one refresh token and retry with the new credential", async t => {
  let refreshes = 0;
  const f = await connectionsFixture(t, { oauth }, request => {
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

const wireRequireTools = createRequire(import.meta.resolve("@deepseek-ai/dsh-tools"));

const { default: wireNativeSystemPrompt } = await import(pathToFileURL(wireRequireTools.resolve("@deepseek-ai/dsh-system-prompt")).href);

const { default: wireNativeTools } = await import(pathToFileURL(wireRequireTools.resolve("@deepseek-ai/dsh-tools")).href);

const { createScope: wireCreateScope } = await import(pathToFileURL(wireRequireTools.resolve("@deepseek-ai/dsh-scope")).href);

type Parameters = Array<{ name: string; source: "fixed" | "template" | "upstream" | "model" | "human"; value: string }>;

async function wireFixture(t: TestContext, options: { kind?: "terminal" | "git"; ask?: boolean; tainted?: boolean; parameters?: Parameters; exitCode?: number } = {}) {
  const ctx = new Context();
  const promptPlugin = ctx.plugin(wireNativeSystemPrompt, { includeHarnessIdentity: false }), toolsPlugin = ctx.plugin(wireNativeTools);
  await new Promise<void>(resolve => setImmediate(resolve));
  const key = { id: "operation-session" };
  const scope = wireCreateScope(ctx, key);
  const agent = Object.assign(key, { ctx: scope.ctx }) as Agent;
  const target = { ...newNode("agent", 400, 0), sessionId: agent.id };
  const source = newFlowNode("flowspace/exec-" + (options.kind ?? "terminal"), 0, 0);
  source.title = options.kind === "git" ? "Commit the release" : "Run the fixture";
  source.config = { ...source.config, ...(options.kind === "git" ? { action: "commit" } : { program: "fixture" }),
    parameters: options.parameters ?? [{ name: "message", source: "human", value: "" }] };
  const edge: FlowEdge = { ...newEdge(source.id, target.id, "reference"), sourcePort: "out", slot: "tool",
    ...(options.ask === undefined ? {} : { ask: options.ask }) };
  const doc = { ...emptyDocument(), nodes: [source, target], edges: [edge] };
  const argv: Array<{ argv: string[]; cwd: string }> = [], actions: GitActionRequest[] = [], approvals: string[] = [];
  let revision = "revision-1", inspections = 0, tainted = options.tainted ?? false, persists = 0;
  let approve = async (_reason: string) => "allowed-once";
  class ApprovalStub extends Service {
    constructor(pluginContext: Context) { super(pluginContext, "approval"); }
    request(request: { reason: string }) { approvals.push(request.reason); return approve(request.reason); }
  }
  const approvalPlugin = ctx.plugin(ApprovalStub);
  await new Promise<void>(resolve => setImmediate(resolve));
  const step: RunStep = { id: "active-step", nodeId: target.id, requestId: "request", sessionId: agent.id,
    state: "running", iteration: 1, task: "Active task", sources: [snapshotWithContent(target, { dataType: "text", value: "active input" })],
    variables: [{ id: "variable", key: "var", name: "name", scope: "canvas", type: "text", version: 1, value: "active variable" }], createdAt: 1 };
  const run: FlowspaceRun = { id: "active-run", title: "Active", origin: "canvas", state: "running", createdAt: 1,
    scope: null, roots: [target.id], participants: [target.id], graph: { nodes: doc.nodes, edges: doc.edges }, steps: [step], tokens: [], notes: [] };
  const subprocess = { resolveExecutable: async (program: string) => program,
    spawn: (request: { argv: string[]; cwd: string }) => { argv.push(request); return { done: Promise.resolve({ exitCode: options.exitCode ?? 0 }),
      collected: { stdout: { readFrom: () => ({ text: "fixture stdout" }) }, stderr: { readFrom: () => ({ text: options.exitCode ? "fixture stderr" : "" }) } } }; } };
  const git = { inspect: async () => { inspections++; return { revision }; }, act: async (_cwd: string, request: GitActionRequest) => {
    if (request.expectedRevision !== revision) throw new Error("Git 仓库状态已变化");
    actions.push(request); return { commits: [{ oid: "commit-sha" }], branch: "main" };
  } };
  const operations = new OperationService({ get: (name: string) => name === "subprocess" ? subprocess : undefined } as never, git as never,
    () => doc, () => [run], () => "/workspace", () => "/workspace", async () => { persists++; }, () => ({ run, step }));
  const service = new PackToolService({ document: () => doc, isTainted: () => tainted,
    fingerprint: () => { throw new Error("Built-in tools must not resolve a package fingerprint"); },
    prepareOperation: (node, args, exec) => operations.prepareTool(node, args, exec),
    invoke: (node, args, exec, preparation) => operations.executeAsTool(node, args, exec, preparation),
  });
  const registry = agent.ctx.get("tools")!;
  const exec = (name = service.tools(agent.id)[0]?.name): ToolRunContext => ({ agent, name, arguments: {}, callId: "operation-call", rootCallId: "operation-call",
    token: Symbol(), signal: new AbortController().signal, deferContext() {}, concludeTurn() {} }) as ToolRunContext;
  const invoke = (args: unknown = { message: "hello" }) => registry.get(service.tools(agent.id)[0].name, agent)!.execute(args, exec());
  service.attach(target, agent);
  t.after(async () => { service.dispose(); operations.dispose(); await scope.dispose(); await approvalPlugin.dispose(); await toolsPlugin.dispose(); await promptPlugin.dispose(); });
  return { ctx, agent, registry, service, operations, source, target, edge, doc, run, step, argv, actions, approvals, exec, invoke,
    inspections: () => inspections, persists: () => persists, taint: (value: boolean) => { tainted = value; },
    revision: (value: string) => { revision = value; }, approve: (value: typeof approve) => { approve = value; } };
}

test("operation schemas describe command, directory and only nonfixed named parameters without mutating the node", () => {
  const node = newFlowNode("flowspace/exec-terminal", 0, 0);
  node.title = "Review release"; node.cwd = "/workspace/release";
  node.config = { ...node.config, program: "node", parameters: [{ name: "script", source: "fixed", value: "review.mjs" },
    { name: "report", source: "upstream", value: "fallback" }, { name: "prompt", source: "model", value: "" }] };
  const before = structuredClone(node), schema = operationToolSchema(node);
  assert.deepEqual(node, before); assert.equal(schema.name, node.flowType);
  assert.match(String(schema.description), /Review release/); assert.match(String(schema.description), /node review\.mjs <report> <prompt>/);
  assert.match(String(schema.description), /\/workspace\/release/);
  assert.deepEqual(Object.keys(schema.parameters.properties as object), ["report", "prompt"]);
  assert.deepEqual(schema.parameters.required, ["report", "prompt"]); assert.equal(schema.parameters.additionalProperties, false);
  const git = newFlowNode("flowspace/exec-git", 0, 0); git.config = { ...git.config, action: "stageAll", parameters: [] };
  assert.match(String(operationToolSchema(git).description), /git stageAll/);
  assert.deepEqual(operationToolSchema(git).parameters.required, []);
});

test("explicit tool fields override template, upstream, model and human sources while fixed arguments stay configured", async t => {
  const f = await wireFixture(t, { ask: false, parameters: [{ name: "fixed", source: "fixed", value: "locked" },
    ...(["template", "upstream", "model", "human"] as const).map(source => ({ name: source, source, value: "{{var.name}}" }))] });
  const args = { template: "template supplied", upstream: "upstream supplied", model: "model supplied", human: "human supplied" };
  await f.invoke(args);
  assert.deepEqual(f.argv[0].argv, ["fixture", "locked", ...Object.values(args)]);
  assert.equal(f.approvals.length, 0);
  await assert.rejects(() => f.invoke({ ...args, fixed: "injected" }));
  assert.equal(f.argv.length, 1);
});

test("Git preparation freezes the expected revision before the single approval and rejects repository changes", async t => {
  const f = await wireFixture(t, { kind: "git" });
  f.approve(async reason => { assert.equal(f.inspections(), 1); assert.match(reason, /commit/); f.revision("revision-2"); return "allowed-once"; });
  await assert.rejects(() => f.invoke(), /仓库状态已变化/);
  assert.equal(f.approvals.length, 1); assert.equal(f.actions.length, 0);
});

for (const ask of [false, true]) for (const tainted of [false, true]) test(`built-in tools ask exactly once with ask=${ask}, tainted=${tainted}`, async t => {
  const f = await wireFixture(t, { ask, tainted });
  const records = new Map(tainted ? [[f.agent.id, { sessionId: f.agent.id, rootSessionId: f.agent.id, markedAt: 1, reason: "fixture" }]] : []);
  const table = (values: Map<string, unknown>) => ({ entries: () => values.entries(), put: async () => {}, delete: async () => {} });
  const guard = new TaintGuard({} as never, { families: table(new Map()), tainted: table(records), messageOwners: table(new Map()),
    boundSessionIds: () => [], strictWebToolTaint: () => false } as never);
  t.after(() => guard.dispose());
  const decision = await guard.preExecute(f.exec() as never, async () => ({ kind: "allow" }));
  assert.equal(decision.kind, "allow", "the scoped tool owns its exact prepared call approval");
  await f.invoke();
  assert.equal(f.approvals.length, ask || tainted ? 1 : 0); assert.equal(f.argv.length, 1);
});

test("denial prevents execution and does not mark an Agent-authored node approved", async t => {
  const f = await wireFixture(t); f.source.agentAuthored = true;
  f.approve(async () => "denied");
  await assert.rejects(() => f.invoke(), /未获批准/);
  assert.equal(f.argv.length, 0); assert.equal(f.persists(), 0); assert.equal(f.source.agentAuthoredApproved, undefined);
});

test("loadout operation tools deduplicate behind a direct edge and revoke under readonly mounts", async t => {
  const f = await wireFixture(t, { ask: false }), kit = newFlowNode("flowspace/loadout", 200, 0);
  f.doc.nodes.push(kit); f.edge.target = kit.id;
  const mount = newEdge(kit.id, f.target.id, "reference"), direct: FlowEdge = { ...newEdge(f.source.id, f.target.id, "reference"), slot: "tool", ask: false };
  f.doc.edges.push(mount, direct); f.service.refresh();
  assert.equal(f.service.tools(f.agent.id).length, 1); assert.equal(f.service.tools(f.agent.id)[0].edgeId, direct.id);
  f.doc.edges = f.doc.edges.filter(edge => edge.id !== direct.id); f.service.refresh();
  const [binding] = f.service.tools(f.agent.id), retained = f.registry.get(binding.name, f.agent)!;
  assert.ok(binding.edgeId.startsWith("loadout:"));
  assert.equal(binding.edgeId, expandAgentReferences(f.doc, f.target.id)[0].edge.id);
  await f.invoke(); assert.equal(f.argv.length, 1);
  mount.readOnlyOverride = true;
  await assert.rejects(() => retained.execute({ message: "blocked" }, f.exec(binding.name)), /引用/);
  f.service.refresh(); assert.equal(f.service.tools(f.agent.id).length, 0); assert.equal(f.registry.get(binding.name, f.agent), undefined);
  assert.equal(f.argv.length, 1);
});
