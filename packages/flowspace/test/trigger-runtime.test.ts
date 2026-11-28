import { triggerConfig } from "../src/core/nodes/interactions.ts";
import { triggerNext } from "../src/host/nodes/interactions.ts";
import test, { type TestContext } from "node:test";
import { type PackManifest, type NodePollResult, type NodeTriggerEvent } from "../src/sdk/index.ts";
import { registerPackManifest } from "../src/core/nodes/catalog.ts";
import { emptyDocument, newFlowNode } from "../src/core/document.ts";
import { type TriggerRecord, type TriggerRuntimeDependencies, type TriggerTables, TriggerRuntime, triggerRecordKey, triggerDay, triggerRecordSchema } from "../src/host/triggerRuntime.ts";
import { type FlowspaceRun, type JsonObject, type FlowNode } from "../src/types.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { triggerFixture } from "./trigger-fixture.ts";
import { triggerConfig } from "../src/core/nodes/interactions.ts";

function table<T>(){const rows=new Map<string,T>();let writes=0;let fail=0;return{rows,get:(id:string)=>rows.get(id),entries:()=>rows.entries(),put:async(id:string,value:T)=>{rows.set(id,structuredClone(value));writes++},update:async(id:string,change:(value:T)=>T)=>{if(fail){fail--;throw Error("disk fault")}rows.set(id,structuredClone(change(structuredClone(rows.get(id)!))));writes++},delete:async(id:string)=>{rows.delete(id)},failNext:()=>{fail++},writes:()=>writes};}

async function fixture(t:TestContext){
 const manifest:PackManifest={protocol:1,id:"trigger-spec",version:"1.0.0",title:"Triggers",runtime:"sandbox",permissions:{webhook:true},contributes:{nodes:[{
  flowType:"trigger-spec/events",version:1,title:"Events",family:"trigger",icon:"bolt",faces:["poll","webhook","sample"],capabilities:{resourceOnly:true,emitsTriggerTokens:true},configSchema:{type:"object"},
  ports:[{kind:"fixed",id:"out",role:"continuation",direction:"out",dataType:"text"}],
 }]}};t.after(registerPackManifest(manifest));
 const doc=emptyDocument(),node=newFlowNode("trigger-spec/events",0,0);node.trigger={enabled:true,intervalSec:5};doc.nodes=[node];doc.settings.automaticTriggers=false;
 const records=table<TriggerRecord>(),bootstrapped=table<{id:string;bootstrappedAt:number}>(),endpoints=table<{id:string;token:string;createdAt:number}>();
 const runs:FlowspaceRun[]=[];let now=Date.UTC(2026,0,1,12);let polls=0,freezeCalls=0,dispatches=0;let result:NodePollResult={events:[],cursor:"baseline"};
 const event=(id:string):NodeTriggerEvent=>({id,summary:id,outputs:{out:id}});
 const deps:TriggerRuntimeDependencies={tables:{records,bootstrapped,endpoints} as TriggerTables,document:()=>doc,runs:()=>runs,now:()=>now,changed(){},
  invoke:async(_node,face,params)=>{if(face==="poll"){polls++;return result as unknown as JsonObject}if(face==="sample")return event("sample") as unknown as JsonObject;return {events:[event("webhook")]}},
  packEvent:async(source,input)=>({source:snapshotWithContent(source,{dataType:"text",value:input.outputs.out})}),
  freeze:async(source)=>{freezeCalls++;return structuredClone(source)},
  dispatch:async(nodeId,item)=>{const existing=runs.find(run=>run.id===item.runId);if(existing)return existing;dispatches++;const run:FlowspaceRun={id:item.runId,title:"triggered",origin:"trigger",triggerId:nodeId,state:"completed",createdAt:now,scope:null,roots:[nodeId],participants:[nodeId],graph:{nodes:doc.nodes,edges:[]},steps:[],tokens:[],notes:[]};runs.push(run);return run},
 };
 const runtime=new TriggerRuntime(deps);t.after(()=>runtime.dispose());
 return {doc,node,runs,records,bootstrapped,endpoints,runtime,deps,event,result:(value:NodePollResult)=>{result=value},advance:(value:number)=>{now+=value},counts:()=>({polls,freezeCalls,dispatches})};
}

test("poll pages persist cursor and tainted events atomically while disabled global dispatch retains every event",async t=>{
 const f=await fixture(t);f.result({events:[f.event("a"),f.event("b")],cursor:"next"});await f.runtime.tick();
 const record=f.records.get(triggerRecordKey(f.node.id))!;assert.equal(record.cursor,"next");assert.equal(record.inbox.length,2);assert.equal(record.inbox[0].source.taint,"untrusted");assert.equal(f.runs.length,0);
 assert.equal(f.bootstrapped.rows.size,1);f.doc.settings.automaticTriggers=true;await f.runtime.tick();assert.equal(f.runs.length,1);
 await f.runtime.tick();assert.equal(f.runs.length,2);assert.equal(f.records.get(triggerRecordKey(f.node.id))!.inbox.length,0);
});

test("poll backpressure stops at 200, accepts one page through 300 and never advances an oversized cursor",async t=>{
 const f=await fixture(t);f.result({events:Array.from({length:300},(_,i)=>f.event("event-"+i)),cursor:"full"});await f.runtime.poll(f.node.id);
 assert.equal(f.records.get(triggerRecordKey(f.node.id))!.inbox.length,300);const calls=f.counts().polls;await f.runtime.poll(f.node.id);assert.equal(f.counts().polls,calls);
 await f.runtime.skip(f.node.id);f.result({events:Array.from({length:301},(_,i)=>f.event("large-"+i)),cursor:"must-not-commit"});await f.runtime.poll(f.node.id);
 const record=f.records.get(triggerRecordKey(f.node.id))!;assert.equal(record.cursor,"full");assert.equal(record.inbox.length,0);assert.match(record.error??"",/300/);
});

test("dispatch crash after creating a run recovers the preallocated ID without replaying the event",async t=>{
 const f=await fixture(t);f.result({events:[f.event("event")],cursor:"cursor"});await f.runtime.poll(f.node.id);
 const item=f.records.get(triggerRecordKey(f.node.id))!.inbox[0];f.records.failNext();f.doc.settings.automaticTriggers=true;
 await assert.rejects(()=>f.runtime.tick(),/disk fault/);assert.equal(f.runs.length,1);assert.equal(f.runs[0].id,item.runId);
 await f.runtime.tick();assert.equal(f.runs.length,1);assert.equal(f.counts().dispatches,1);assert.equal(f.records.get(triggerRecordKey(f.node.id))!.dispatched[0].runId,item.runId);
});

test("private webhook route persists before 202, rejects invalid tokens and applies size and inbox backpressure",async t=>{
 const f=await fixture(t);let route:Parameters<Parameters<TriggerRuntime["mountWebhookRoute"]>[0]["register"]>[0]|undefined;
 const server=createServer((req,res)=>{void route!.handler(req,res)});await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
 const address=server.address() as {port:number};const origin="http://127.0.0.1:"+address.port;
 f.runtime.mountWebhookRoute({register:value=>{route=value;return()=>{}},getOrigin:()=>origin});
 const endpoint=await f.runtime.ensureWebhook(f.node.id,origin);assert.match(endpoint.token,/^[a-f0-9]{64}$/);
 assert.equal((await fetch(endpoint.url,{method:"POST",body:"hello"})).status,202);assert.equal(f.records.get(triggerRecordKey(f.node.id))!.inbox.length,1);
 assert.equal((await fetch(endpoint.url+"x",{method:"POST",body:"hello"})).status,404);
 assert.equal((await fetch(endpoint.url,{method:"POST",body:"x".repeat(1024*1024+1)})).status,413);
 const record=f.records.get(triggerRecordKey(f.node.id))!;record.inbox=Array.from({length:200},(_,i)=>({...record.inbox[0],eventId:"e"+i,runId:"r"+i}));await f.records.put(triggerRecordKey(f.node.id),record);
 const response=await fetch(endpoint.url,{method:"POST",body:"full"});assert.equal(response.status,503);assert.equal(response.headers.get("retry-after"),"30");
});

test("a failed poll-page write does not leak an advanced cursor or uncommitted events into later updates",async t=>{
 const f=await fixture(t);await f.runtime.poll(f.node.id);f.result({events:[f.event("new")],cursor:"new-cursor"});f.records.failNext();await f.runtime.poll(f.node.id);
 const record=f.records.get(triggerRecordKey(f.node.id))!;assert.equal(record.cursor,"baseline");assert.equal(record.inbox.length,0);assert.match(record.error??"",/disk fault/);
});

function runOf(nodes: FlowNode[]): FlowspaceRun {
  return { id: "same-run", title: "Run", origin: "canvas", state: "running", createdAt: 1, scope: null,
    roots: [nodes[0].id], participants: nodes.map(node => node.id), graph: { nodes, edges: [] }, tokens: [], notes: [], steps: [] };
}

test("legacy trigger counts, observation, schedule and frozen queue migrate once across restart", async t => {
  const node = newFlowNode("flowspace/trigger", 0, 0); node.config = { mode: "file", path: "a.txt" };
  const doc = { ...emptyDocument(), nodes: [node] }, f = triggerFixture(doc); t.after(() => f.runtime.dispose());
  const source = snapshotWithContent(node, { dataType: "text", value: "queued" });
  await f.legacy.put(node.id, { id: node.id, hits: 4, missed: 3, day: triggerDay(node, f.now()), lastAt: 40, nextAt: f.now() + 10000, observed: { "a.txt": "v1" }, queued: [source] });
  await f.runtime.sync(); const first = structuredClone(f.records.get(triggerRecordKey(node.id))!);
  const restart = new TriggerRuntime(f.deps); t.after(() => restart.dispose()); await restart.sync(); await restart.sync();
  assert.deepEqual(f.records.get(triggerRecordKey(node.id)), first); assert.equal(first.hits, 4); assert.equal(first.missed, 3);
  assert.deepEqual(first.observed, { "a.txt": "v1" }); assert.equal(first.inbox.length, 1); assert.equal(first.inbox[0].source.text, "queued");
  assert.equal(triggerRecordSchema.parse(first).inbox[0].runId, first.inbox[0].runId);
  await restart.drain(node.id); assert.equal(f.runs[0].id, first.inbox[0].runId); assert.equal(restart.inbox(node.id).length, 0);
});

test("busy skip discards external events, counts them and cannot replay the same IDs later", async t => {
  t.after(registerPackManifest({ protocol: 1, id: "step4", version: "1.0.0", title: "Feed", runtime: "sandbox", permissions: {}, contributes: { nodes: [{
    flowType: "step4/feed", version: 1, title: "Feed", family: "trigger", icon: "bolt", faces: ["poll", "manual"], capabilities: { resourceOnly: true, emitsTriggerTokens: true }, configSchema: { type: "object" }, ports: [],
  }] } }));
  const node = newFlowNode("step4/feed", 0, 0); node.trigger = { enabled: true, busy: "skip" };
  const f = triggerFixture({ ...emptyDocument(), nodes: [node] }); t.after(() => f.runtime.dispose()); f.doc.settings.automaticTriggers = true;
  const active = runOf([node]); active.triggerId = node.id; f.runs.push(active);
  f.deps.invoke = async () => ({ events: [{ id: "event", summary: "value", outputs: { out: "42" } }], cursor: "next" });
  await f.runtime.poll(node.id); assert.equal(f.runtime.inbox(node.id).length, 0); assert.equal(f.runtime.list()[0].missed, 1); assert.equal(f.runtime.list()[0].skipped, 1);
  active.state = "completed"; await f.runtime.poll(node.id); await f.runtime.tick(); assert.equal(f.runs.length, 1);
  assert.equal(f.records.get(triggerRecordKey(node.id))!.cursor, "next");
  assert.equal(f.runtime.list().filter(status => status.id === node.id).length, 1);
});

test("variable triggers persist outside-run changes while paused globally and dispatch once when enabled", async t => {
  const variable = newFlowNode("flowspace/variable", 0, 0), trigger = newFlowNode("flowspace/trigger", 300, 0);
  trigger.config = { mode: "variable", sourceNodeId: variable.id }; trigger.trigger = { enabled: true };
  const f = triggerFixture({ ...emptyDocument(), nodes: [variable, trigger] }); t.after(() => f.runtime.dispose());
  const source = { ...snapshotWithContent(variable, { dataType: "number", value: 42 }), taint: "untrusted" as const };
  await f.runtime.variableChanged(variable.id, source, "write-1"); await f.runtime.variableChanged(variable.id, source, "write-1");
  assert.equal(f.runs.length, 0); assert.equal(f.runtime.inbox(trigger.id).length, 1);
  assert.equal(f.runtime.inbox(trigger.id)[0].source.content?.value, 42); assert.equal(f.runtime.inbox(trigger.id)[0].source.taint, "untrusted");
  f.doc.settings.automaticTriggers = true; await f.runtime.tick(); await f.runtime.tick(); assert.equal(f.runs.length, 1);
});

test("daily limits reset at configured local midnight instead of UTC midnight", async t => {
  const node = newFlowNode("flowspace/trigger", 0, 0); node.config = { mode: "variable", timeZone: "Asia/Shanghai" }; node.trigger = { enabled: true, dailyLimit: 1 };
  const f = triggerFixture({ ...emptyDocument(), nodes: [node] }, Date.UTC(2026, 10, 26, 15, 59, 59)); t.after(() => f.runtime.dispose()); f.doc.settings.automaticTriggers = true;
  const source = snapshotWithContent(node, { dataType: "text", value: "change" });
  await f.runtime.variableChanged("variable", source, "1"); await f.runtime.variableChanged("variable", source, "2"); assert.equal(f.runs.length, 1);
  f.advance(2000); await f.runtime.tick(); assert.equal(f.runs.length, 2); assert.equal(f.runtime.list()[0].day, "2026-11-27");
  assert.equal(f.runtime.list()[0].hits, 1); assert.equal(triggerConfig.parse({}).timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
});

test("interval trigger coalesces missed clock ticks and never backfills downtime", async t => {
  const node = newFlowNode("flowspace/trigger", 0, 0); node.config = { mode: "interval", intervalSec: 1 }; node.trigger = { enabled: true };
  const f = triggerFixture({ ...emptyDocument(), nodes: [node] }); t.after(() => f.runtime.dispose()); f.doc.settings.automaticTriggers = true;
  await f.runtime.tick(); f.advance(3500); await f.runtime.tick(); assert.equal(f.runs.length, 1); assert.equal(f.runtime.list()[0].missed, 2);
  f.advance(10000); const restart = new TriggerRuntime(f.deps); t.after(() => restart.dispose()); await restart.tick();
  assert.equal(f.runs.length, 1); assert.equal(restart.inbox(node.id).length, 0); assert.equal(restart.list()[0].missed, 12);
});

test("cron and recurrence rules agree across a timezone boundary", () => {
  const now = Date.parse("2026-11-21T00:00:00Z"), expected = Date.parse("2026-11-21T01:00:00Z");
  assert.equal(triggerNext(triggerConfig.parse({ mode: "cron", timeZone: "Asia/Shanghai", schedule: "0 9 * * *" }), now), expected);
  assert.equal(triggerNext(triggerConfig.parse({ mode: "rrule", schedule: "DTSTART:20261121T010000Z\nRRULE:FREQ=DAILY;COUNT=2" }), now), expected);
});

test("a bad timezone falls back to the local day and one failed subscription leaves its peer deliverable", async t => {
  const bad = newFlowNode("flowspace/trigger", 0, 0), good = newFlowNode("flowspace/trigger", 300, 0);
  for (const node of [bad, good]) { node.config = { mode: "variable" }; node.trigger = { enabled: true }; }
  bad.config.timeZone = "Invalid/Zone";
  const f = triggerFixture({ ...emptyDocument(), nodes: [bad, good] });
  t.after(() => f.runtime.dispose());
  assert.equal(triggerDay(bad, f.now()), triggerDay(good, f.now()));
  const errors: unknown[] = [];
  f.deps.log = error => errors.push(error);
  f.deps.freeze = async (source, nodeId) => { if (nodeId === bad.id) throw Error("unavailable material"); return source; };
  await f.runtime.variableChanged("variable", snapshotWithContent(good, { dataType: "text", value: "changed" }), "write");
  assert.equal(errors.length, 1);
  assert.equal(f.runtime.inbox(bad.id).length, 0);
  assert.equal(f.runtime.inbox(good.id).length, 1);
});
