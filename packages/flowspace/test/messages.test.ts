import test, { type TestContext } from "node:test";
import { newNode, newFlowNode, emptyDocument, newEdge, newControlAgentNode } from "../src/core/document.ts";
import assert from "node:assert/strict";
import { canLinkMessage, type MessageDescriptor, messagePortOf } from "../src/core/messages.ts";
import { type MessageEndpoint, type MessageLink, type MessageEnvelope, type MessagePart, type MessageEndpointAdapter } from "../src/sdk/index.ts";
import { type MessageLink as messageDocumentMessageLink, type FlowspaceDocument, type FlowNode } from "../src/types.ts";
import { documentSchema, checkDocument, messageLinkSchema } from "../src/host/storage.ts";
import { reachable, launchPlan, graphOrder } from "../src/core/graph.ts";
import { buildSnapshot, captureTemplate, instantiateTemplate, synchronizeTemplate } from "../src/core/templates.ts";
import { createHostState } from "../src/host/state.ts";
import { DirectorService } from "../src/host/directorService.ts";
import { DshAgentAdapter } from "../src/host/messages/dshAgentAdapter.ts";
import { DomainFacility, type Domain } from "@deepseek-ai/dsh-storage-domain";
import { flowspaceMessagesDomain, MessageStore } from "../src/host/messages/messageStore.ts";
import { MessageAdapterRegistry } from "../src/host/messages/adapterRegistry.ts";
import { MessageService } from "../src/host/messages/messageService.ts";
import { MESSAGE_FLOW, MESSAGE_FLOW_BOTH, messageLinkInk } from "../src/client/canvas/wireCanvasPalette.ts";

const endpoint = (nodeId: string): MessageEndpoint => ({ nodeId, portId: "message" });

const delivery = () => ({ whenBusy: "next-step" as const, whenIdle: "hold" as const });

const link = (a: string, b: string, id = "link"): MessageLink => ({
  id, a: endpoint(a), b: endpoint(b), direction: "both", enabled: true,
  delivery: { a: delivery(), b: delivery() }, limits: { maxHops: 8, perMinute: 20 },
});

const descriptor: MessageDescriptor = { faces: ["message"], messagePort: {} };

const lookup = (flowType: string | undefined) => flowType?.startsWith("demo/") ? descriptor : undefined;

test("message links connect all Agent/custom combinations without control-flow edges", () => {
  const agent = newNode("agent", 0, 0), other = newNode("agent", 0, 0);
  const custom = newFlowNode("demo/chat", 0, 0), customOther = newFlowNode("demo/other", 0, 0);
  const doc = { nodes: [agent, other, custom, customOther] };
  const before = structuredClone(doc);
  for (const [a, b] of [[agent, other], [agent, custom], [custom, customOther]])
    assert.deepEqual(canLinkMessage(doc, endpoint(a.id), endpoint(b.id), { descriptorOf: lookup }), { ok: true });
  assert.deepEqual(doc, before);
  assert.deepEqual(messagePortOf(agent), { send: true, receive: true, maxLinks: 16 });
});

test("message directions respect send/receive and maxLinks counts disabled links", () => {
  const agent = newNode("agent", 0, 0), other = newNode("agent", 0, 0), custom = newFlowNode("demo/send-only", 0, 0);
  const doc = { nodes: [agent, other, custom], messageLinks: [] as MessageLink[] };
  const options = { descriptorOf: (): MessageDescriptor => ({ faces: [], messagePort: { send: true, receive: false, maxLinks: 1 } }) };
  assert.equal(canLinkMessage(doc, endpoint(custom.id), endpoint(agent.id), options).ok, false);
  assert.equal(canLinkMessage(doc, endpoint(custom.id), endpoint(agent.id), { ...options, direction: "a-to-b" }).ok, true);
  assert.equal(canLinkMessage(doc, endpoint(custom.id), endpoint(agent.id), { ...options, direction: "b-to-a" }).ok, false);
  doc.messageLinks.push({ ...link(custom.id, other.id), enabled: false });
  assert.deepEqual(canLinkMessage(doc, endpoint(custom.id), endpoint(agent.id), { ...options, direction: "a-to-b" }),
    { ok: false, reason: "flow_message_link_limit" });
});

function fixture() {
  const doc=emptyDocument();
  const a={...newNode("agent",0,0,"A"),task:"A"},b={...newNode("agent",400,0,"B"),task:"B"};
  doc.nodes=[a,b];doc.edges=[newEdge(a.id,b.id,"continuation")];
  const link:messageDocumentMessageLink={id:"message-1",a:{nodeId:a.id,portId:"message"},b:{nodeId:b.id,portId:"message"},direction:"both",enabled:true,
    delivery:{a:{whenBusy:"next-step",whenIdle:"wake"},b:{whenBusy:"next-turn",whenIdle:"wake"}},limits:{maxHops:8,perMinute:20},waypoints:[{x:120,y:250}]};
  doc.messageLinks=[link];
  return {doc,a,b,link};
}

test("message links roundtrip in v1 documents and snapshots without changing flow graph behavior",()=>{
  const {doc,a,link}=fixture();
  const old={...structuredClone(doc),messageLinks:undefined};
  const loaded=documentSchema.parse(doc);checkDocument(loaded,{mode:"load"});
  assert.deepEqual(loaded.messageLinks,[link]);
  assert.deepEqual(reachable([a.id],loaded.edges,loaded.nodes),reachable([a.id],old.edges,old.nodes));
  assert.deepEqual(launchPlan(loaded,{kind:"global",nodeIds:[]},new Set(),new Set()),launchPlan(old,{kind:"global",nodeIds:[]},new Set(),new Set()));
  assert.deepEqual(graphOrder(loaded.nodes,loaded.edges,[a.id]),graphOrder(old.nodes,old.edges,[a.id]));
  const snapshot=buildSnapshot(loaded,null,"Message snapshot");
  assert.deepEqual(snapshot.messageLinks,[link]);
  const missing=documentSchema.parse({...doc,messageLinks:undefined});
  assert.equal(missing.messageLinks,undefined);
  assert.deepEqual(messageLinkSchema.parse({id:"defaults",a:link.a,b:link.b}).limits,{maxHops:8,perMinute:20});
});

test("a director approval cannot overwrite a message link edited while the approval was pending",async()=>{
  const {doc,link}=fixture();link.enabled=false;link.delivery.a.whenIdle=link.delivery.b.whenIdle="hold";
  const actor=newControlAgentNode("director",800,0);actor.trustTier="autonomous";actor.sessionId="director";doc.nodes.push(actor);
  const state=createHostState();state.doc=doc;
  const approval=Promise.withResolvers<boolean>();
  const service=new DirectorService({state,ctx:{tools:{register:()=>()=>{}}},publish(){},requestApproval:()=>approval.promise,saveDocument:async(next:FlowspaceDocument)=>next,transact:async(work:()=>Promise<unknown>)=>work()} as never);
  const pending=service.applyChanges({expectedRevision:0,summary:"Enable messages",ops:[{op:"update_message_link",messageLinkId:link.id,patch:{enabled:true}}]},actor.sessionId);
  await new Promise<void>(resolve=>setImmediate(resolve));
  state.doc.messageLinks![0].title="User edit during approval";
  approval.resolve(true);
  await assert.rejects(pending,/消息线已被修改/);
  assert.equal(state.doc.messageLinks![0].enabled,false);
  service.dispose();
});

const envelope:MessageEnvelope={id:"m",linkId:"l",seq:1,from:{nodeId:"a",portId:"message"},to:{nodeId:"b",portId:"message"},parts:[{type:"text",text:"x"}],hop:0,state:"accepted",attempts:1,createdAt:1,updatedAt:1};

test("message confirmation waits through claimed pre-step and cold durable-inbox windows",async()=>{
 const node={...newNode("agent",0,0),id:"b",sessionId:"s"};let agent:any={id:"s",status:"running",inbox:{nextTurn:[],nextStep:[]}};let events:any[]=[];
 const adapter=new DshAgentAdapter({agents:{get:()=>agent},sessionQuery:{observeSession:async()=>({events,[Symbol.dispose]:()=>{}})}} as never,()=>node);
 assert.equal(await adapter.confirm(envelope,{sessionId:"s"}),"waiting");
 agent=undefined;events=[{type:"agent/inbox/spliced",data:{target:"next-turn",start:0,inserted:[{id:"m"}]}}];assert.equal(await adapter.confirm(envelope,{sessionId:"s"}),"waiting");
 events.push({type:"user/message",data:{source:{kind:"flowspace-message",messageId:"m"}}});assert.equal(await adapter.confirm(envelope,{sessionId:"s"}),"delivered");
});

const messageServiceEndpoint = (nodeId: string) => ({ nodeId, portId: "message" as const });

const messageServiceDelivery = () => ({ whenBusy: "next-step" as const, whenIdle: "hold" as const });

function messageServiceLink(a: FlowNode, b: FlowNode): MessageLink {
  return { id: "link", a: messageServiceEndpoint(a.id), b: messageServiceEndpoint(b.id), direction: "both", enabled: true,
    delivery: { a: messageServiceDelivery(), b: messageServiceDelivery() }, limits: { maxHops: 8, perMinute: 20 } };
}

async function nativeStore(t: TestContext) {
  const saved: Record<string, Record<string, unknown>> = {}, backedUp: string[] = [];
  const facility = new DomainFacility({ storage: { backend: { get: () => ({ kv: { open: async (descriptor: { layout: string }) => {
    assert.equal(descriptor.layout, "per-record");
    return { loadAll: async () => ({ global: null, tables: structuredClone(saved) }),
      putRecord: async (table: string, key: string, value: unknown) => { (saved[table] ??= {})[key] = structuredClone(value); },
      deleteRecord: async (table: string, key: string) => { delete saved[table]?.[key]; },
      deleteRecords: async (table: string, keys: string[]) => { keys.forEach(key => { delete saved[table]?.[key]; }); },
      backupRecord: async (table: string, key: string) => { backedUp.push(table + "/" + key); delete saved[table]?.[key]; return "backup"; },
      close: async () => {} };
  } } }) } }, emit() {}, logger: { error() {}, warn() {} } } as never, { backend: "memory" });
  let domain: Domain<typeof flowspaceMessagesDomain> = await facility.open(flowspaceMessagesDomain);
  t.after(async () => { await domain.close(); });
  const spills = new Map<string, MessagePart[]>();
  const makeStore = () => new MessageStore({ records: domain.table("message_records"), grants: domain.table("message_link_grants"), endpoints: domain.table("message_endpoint_state") }, {
    spillParts: async (parts, owner) => { const locator = "private:" + owner.messageId; spills.set(locator, structuredClone(parts));
      return { locator, preview: "preview", bytes: Buffer.byteLength(JSON.stringify(parts)) }; },
    hydrateParts: async spill => structuredClone(spills.get(spill.locator)!),
  });
  return { saved, backedUp, makeStore, reopen: async () => { await domain.close(); domain = await facility.open(flowspaceMessagesDomain); return makeStore(); } };
}

async function messageServiceFixture(t: TestContext) {
  const native = await nativeStore(t), store = native.makeStore(), adapters = new MessageAdapterRegistry();
  const doc = emptyDocument(), a = newNode("agent", 0, 0), b = newNode("agent", 400, 0);
  a.sessionId = "session-a"; b.sessionId = "session-b"; doc.nodes = [a, b]; doc.settings.automaticTriggers = true; doc.messageLinks = [messageServiceLink(a, b)];
  const received: MessageEnvelope[] = [], confirmations = new Set<string>(), withdrawn: string[] = [], tainted = new Set<string>();
  const availability = new Map<string, "ready" | "busy" | "offline">();
  let clock = 1000, fingerprint = "hash-one";
  let handler: MessageEndpointAdapter<FlowNode>["deliver"] = async envelope => { received.push(envelope); confirmations.add(envelope.id); return { status: "accepted", receipt: { id: envelope.id } }; };
  const adapter: MessageEndpointAdapter<FlowNode> = { kind: "fixture", supports: () => true,
    status: async node => ({ availability: availability.get(node.id) ?? "busy", sessionId: node.sessionId }),
    deliver: (message, context) => handler(message, context),
    confirm: async envelope => confirmations.has(envelope.id) ? "delivered" : "waiting",
    withdraw: async envelope => { withdrawn.push(envelope.id); return true; },
  };
  adapters.register(adapter);
  const dependencies = { store, adapters, document: () => doc, fingerprint: () => fingerprint,
    isSessionTainted: (id: string) => tainted.has(id), markSession: async (id: string) => { tainted.add(id); }, now: () => clock };
  const service = new MessageService(dependencies); t.after(() => service.dispose());
  return { native, store, adapters, adapter, doc, a, b, service, dependencies, received, confirmations, withdrawn, tainted, availability,
    handler: (value: typeof handler) => { handler = value; }, advance: (milliseconds: number) => { clock += milliseconds; },
    fingerprint: (value: string) => { fingerprint = value; },
    send: (text: string, key?: string) => service.send(messageServiceEndpoint(a.id), { to: b.id, parts: [{ type: "text", text }], clientMessageId: key }) };
}

test("durable sends deduplicate by client ID and preserve per-line sequence without modifying the canvas graph", async t => {
  const f = await messageServiceFixture(t), before = structuredClone(f.doc);
  const [first, duplicate] = await Promise.all([f.send("first", "same"), f.send("first", "same")]);
  assert.equal(first.id, duplicate.id);
  const second = await f.send("second", "second");
  await f.service.tick(); await f.service.tick();
  assert.deepEqual(f.received.map(message => [message.seq, message.parts[0].text]), [[1, "first"], [2, "second"]]);
  assert.equal(f.store.get(first.id)?.envelope.state, "delivered");
  assert.equal(f.store.get(second.id)?.envelope.state, "delivered");
  assert.deepEqual(f.doc, before);
  const summary = f.service.summaries()[0]; assert.equal(summary.counts.delivered, 2);
  assert.equal("parts" in summary.recent[0], false);
  assert.deepEqual((await f.service.history("link")).messages.map(message => message.seq), [2, 1]);
});

test("template synchronization preserves live channels, grants and pending history across restart", async t => {
  const f = await messageServiceFixture(t), sourceGroup = newNode("group", 0, 0);
  f.a.parentId = f.b.parentId = sourceGroup.id; f.doc.nodes.push(sourceGroup);
  const template = captureTemplate(f.doc, sourceGroup.id, "Messaging", "");
  f.doc.nodes = []; f.doc.messageLinks = [];
  const group = instantiateTemplate(f.doc, template, 100, 100, "Messaging");
  const channel = f.doc.messageLinks![0];
  const a = f.doc.nodes.find(n => n.id === channel.a.nodeId)!, b = f.doc.nodes.find(n => n.id === channel.b.nodeId)!;
  a.sessionId = "session-a"; b.sessionId = "session-b";
  channel.enabled = true; channel.delivery.b.whenIdle = "wake"; channel.title = "Local channel";
  await f.service.setGrant(channel.id, b.id, { allowWake: true });
  f.doc.settings.automaticTriggers = false;
  const sent = await f.service.send(channel.a, { to: b.id, parts: [{ type: "text", text: "keep me" }], clientMessageId: "pending" });
  await f.service.tick();
  const before = structuredClone(channel), grants = structuredClone(f.store.grants());
  for (const keepTasks of [true, false]) {
    synchronizeTemplate(f.doc, group.id, template, keepTasks);
    await f.service.syncLinks();
    assert.deepEqual(f.doc.messageLinks, [before]);
    assert.deepEqual(f.store.grants(), grants);
    assert.equal(f.store.get(sent.id)?.envelope.state, "held");
    assert.equal((await f.service.history(channel.id)).messages[0].id, sent.id);
  }
  await f.service.dispose();
  const store = await f.native.reopen(), restored = new MessageService({ ...f.dependencies, store });
  t.after(() => restored.dispose());
  await restored.start();
  assert.equal(store.get(sent.id)?.envelope.state, "held");
  assert.deepEqual(store.grants(), grants);
  await restored.release(sent.id); await restored.tick();
  assert.equal(store.get(sent.id)?.envelope.state, "delivered");
  assert.equal(f.received.length, 1);
});

test("template channel additions start disabled while removal cancels only the removed channel", async t => {
  const f = await messageServiceFixture(t), group = newNode("group", 0, 0);
  f.a.parentId = f.b.parentId = group.id; f.doc.nodes.push(group);
  f.a.templateSlotId = f.a.id; f.b.templateSlotId = f.b.id;
  const template = captureTemplate(f.doc, group.id, "Messaging", "");
  const oldId = f.doc.messageLinks![0].id;
  f.doc.settings.automaticTriggers = false;
  const sent = await f.send("removed channel", "removed"); await f.service.tick();
  const third = structuredClone(template.nodes[1]); third.id = third.templateSlotId = "third";
  template.nodes.push(third);
  template.messageLinks![0].b.nodeId = third.id;
  synchronizeTemplate(f.doc, group.id, template, true);
  await f.service.syncLinks();
  const added = f.doc.messageLinks![0];
  assert.notEqual(added.id, oldId);
  assert.equal(added.enabled, false);
  assert.equal(added.delivery.b.whenIdle, "hold");
  assert.equal(f.store.get(sent.id)?.envelope.state, "cancelled");
});

test("startup never wakes pending idle endpoints while explicit release wakes only that message", async t => {
  const f = await messageServiceFixture(t); f.availability.set(f.b.id, "ready");
  const message = await f.send("wait", "wait"); await f.service.tick(); assert.equal(f.received.length, 0);
  await f.service.release(message.id); await f.service.tick(); assert.equal(f.received.length, 1);
  const held = await f.send("requires automatic wake grant", "held"); await f.service.tick();
  assert.equal(f.store.get(held.id)?.envelope.state, "held"); assert.equal(f.received.length, 1);
  f.doc.messageLinks![0].delivery.b.whenIdle = "wake";
  await f.service.setGrant("link", f.b.id, { allowWake: true }); await f.service.tick();
  assert.equal(f.received.length, 2);
  f.doc.settings.automaticTriggers = false; const later = await f.send("restart", "restart"); await f.service.tick();
  await f.service.dispose(); f.doc.settings.automaticTriggers = true;
  const restoredStore = await f.native.reopen(), restored = new MessageService({ ...f.dependencies, store: restoredStore }); t.after(() => restored.dispose());
  await restored.start(); assert.equal(f.received.length, 2);
  assert.equal(restoredStore.get(later.id)?.envelope.state, "held");
  f.availability.set(f.b.id, "busy"); await restored.tick(); assert.equal(f.received.length, 3);
});

test("accepted crash outcomes are confirmed on restart and never blindly redelivered", async t => {
  const f = await messageServiceFixture(t);
  f.handler(async envelope => { f.received.push(envelope); f.confirmations.add(envelope.id); throw Error("crash after recipient accepted"); });
  const message = await f.send("once", "once"); await f.service.tick();
  assert.equal(f.store.get(message.id)?.envelope.state, "accepted");
  await f.service.dispose(); const store = await f.native.reopen();
  const restored = new MessageService({ ...f.dependencies, store }); t.after(() => restored.dispose());
  await restored.start(); assert.equal(store.get(message.id)?.envelope.state, "delivered");
  assert.equal(f.received.length, 1);
});

test("grants bind both endpoints and fingerprints and cannot wash away forced taint", async t => {
  const f = await messageServiceFixture(t);
  await f.service.setGrant("link", f.a.id, { trusted: true });
  f.tainted.add(f.a.sessionId!); const sent = await f.send("tainted", "tainted"); await f.service.tick();
  assert.equal(f.store.get(sent.id)?.envelope.taint, "untrusted"); assert.equal(f.received.length, 0);
  await f.service.release(sent.id); await f.service.tick();
  assert.equal(f.received.length, 1); assert.ok(f.tainted.has(f.b.sessionId!));
  f.fingerprint("changed"); await f.service.syncLinks();
  assert.equal(f.service.summaries()[0].grants?.find(grant => grant.nodeId === f.a.id)?.trusted, false);
});

test("five deferred attempts stop, rate limits persist, and hop release resets only that message", async t => {
  const f = await messageServiceFixture(t); f.doc.messageLinks![0].limits.perMinute = 1;
  f.handler(async envelope => { f.received.push(envelope); return { status: "deferred", reason: "busy", retryAfterMs: 100 }; });
  const sent = await f.send("retry", "retry"); await f.service.tick();
  f.advance(1000); await f.service.tick(); assert.equal(f.received.length, 1, "retry counts against per-minute quota");
  for (let attempt = 2; attempt <= 5; attempt++) { f.advance(60_000); await f.service.tick(); }
  assert.equal(f.received.length, 5); assert.equal(f.store.get(sent.id)?.envelope.state, "failed");
  f.advance(60_000); f.handler(async envelope => { f.received.push(envelope); f.confirmations.add(envelope.id); return { status: "accepted" }; });
  const held = await f.service.send(messageServiceEndpoint(f.a.id), { to: f.b.id, parts: [{ type: "text", text: "hop" }], clientMessageId: "hop" }, { hop: 9 });
  await f.service.tick(); assert.equal(f.store.get(held.id)?.envelope.state, "held");
  await f.service.release(held.id); await f.service.tick(); assert.equal(f.store.get(held.id)?.envelope.hop, 0);
});

test("backpressure rejects the 201st unfinished message and seven-day TTL expires held records", async t => {
  const f = await messageServiceFixture(t); f.doc.settings.automaticTriggers = false;
  for (let index = 0; index < 200; index++) await f.send("queued", String(index));
  await assert.rejects(f.send("overflow", "201"), /200/); await f.service.tick();
  f.advance(7 * 86400_000); await f.service.tick();
  assert.equal(f.store.records().filter(record => record.envelope.state === "expired").length, 200);
});

test("a link removed during transport is cancelled durably and the accepted message is withdrawn", async t => {
  const f = await messageServiceFixture(t); let finish!: () => void;
  const barrier = new Promise<void>(resolve => { finish = resolve; });
  let signal: AbortSignal | undefined;
  f.handler(async (envelope, context) => { signal = context.signal; f.received.push(envelope); await barrier; return { status: "accepted", receipt: { received: true } }; });
  const sent = await f.send("cancel", "cancel");
  for (let i = 0; i < 20 && !f.received.length; i++) await new Promise<void>(resolve => setImmediate(resolve));
  f.doc.messageLinks = []; await f.service.syncLinks(); finish(); await f.service.tick();
  assert.equal(f.store.get(sent.id)?.envelope.state, "cancelled");
  assert.equal(signal?.aborted, true);
  assert.ok(f.withdrawn.includes(sent.id));
});

test("message wires animate only while carrying traffic, with selection remaining a static highlight", () => {
  const base = { broken: false, held: 0, enabled: true, selected: false };
  assert.equal(messageLinkInk(base).animation, undefined);
  assert.equal(messageLinkInk({ ...base, inflight: 2, direction: "a-to-b" }).animation, MESSAGE_FLOW);
  assert.equal(messageLinkInk({ ...base, selected: true, direction: "both" }).animation, undefined);
  assert.equal(messageLinkInk({ ...base, inflight: 1, direction: "both" }).animation, MESSAGE_FLOW_BOTH);
  assert.equal(messageLinkInk({ ...base, selected: true, enabled: false }).animation, undefined);
  assert.equal(messageLinkInk({ ...base, inflight: 1, broken: true }).animation, undefined);
  assert.equal(messageLinkInk({ ...base, held: 1 }).color, "amber");
  assert.equal(messageLinkInk({ ...base, enabled: false }).glow, 0);
});

test("template sync claims matching message ports once, including reversed endpoints", () => {
  const { doc, a, b } = fixture(), group = newNode("group", 0, 0);
  a.parentId = b.parentId = group.id; doc.nodes.push(group);
  const template = captureTemplate(doc, group.id, "Ports", "");
  doc.nodes = []; doc.edges = []; doc.messageLinks = [];
  const instance = instantiateTemplate(doc, template, 0, 0, "Ports");
  const original = doc.messageLinks[0]; original.enabled = true;
  const link = template.messageLinks![0];
  template.messageLinks = [{ ...link, a: link.b, b: link.a }, { ...link, id: "same-endpoints" }];
  synchronizeTemplate(doc, instance.id, template, true);
  assert.deepEqual(doc.messageLinks[0], original);
  assert.deepEqual(doc.messageLinks.map(link => link.enabled), [true, false]);
  assert.equal(new Set(doc.messageLinks.map(link => link.id)).size, 2);
  // A stale port from an incompatible definition must not transfer its local grant or history.
  Object.assign(original.a, { portId: "retired" });
  doc.messageLinks = [original];
  template.messageLinks = [link];
  synchronizeTemplate(doc, instance.id, template, true);
  assert.notEqual(doc.messageLinks[0].id, original.id);
  assert.equal(doc.messageLinks[0].enabled, false);
});
