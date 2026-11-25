import assert from "node:assert/strict";
import test, {type TestContext} from "node:test";
import {createServer} from "node:http";
import {emptyDocument,newFlowNode,newNode,newEdge} from "../src/core/document.ts";
import {registerPackManifest} from "../src/core/nodes/catalog.ts";
import {snapshotWithContent} from "../src/core/nodes/input.ts";
import {Scheduler} from "../src/core/scheduler.ts";
import {TriggerRuntime,triggerRecordKey,type TriggerRecord,type TriggerTables,type TriggerRuntimeDependencies} from "../src/host/triggerRuntime.ts";
import type {FlowspaceRun,JsonObject,ContextSnapshot} from "../src/types.ts";
import type {NodePollResult,NodeTriggerEvent,PackManifest} from "../src/sdk/index.ts";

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

test("cooldown and daily limits retain external events without incrementing missed",async t=>{
 const f=await fixture(t);f.node.trigger={enabled:true,intervalSec:5,cooldownSec:30,dailyLimit:1};f.doc.settings.automaticTriggers=true;
 f.result({events:[f.event("a"),f.event("b")],cursor:"next"});await f.runtime.tick();assert.equal(f.runs.length,1);
 await f.runtime.tick();assert.equal(f.records.get(triggerRecordKey(f.node.id))!.inbox.length,1);
 f.advance(31_000);f.result({events:[],cursor:"next2"});await f.runtime.tick();assert.equal(f.runs.length,1);
 assert.equal(f.records.get(triggerRecordKey(f.node.id))!.missed,0);
 f.advance(86400_000);await f.runtime.tick();assert.equal(f.runs.length,2);
});

test("poll backpressure stops at 200, accepts one page through 300 and never advances an oversized cursor",async t=>{
 const f=await fixture(t);f.result({events:Array.from({length:300},(_,i)=>f.event("event-"+i)),cursor:"full"});await f.runtime.poll(f.node.id);
 assert.equal(f.records.get(triggerRecordKey(f.node.id))!.inbox.length,300);const calls=f.counts().polls;await f.runtime.poll(f.node.id);assert.equal(f.counts().polls,calls);
 await f.runtime.skip(f.node.id);f.result({events:Array.from({length:301},(_,i)=>f.event("large-"+i)),cursor:"must-not-commit"});await f.runtime.poll(f.node.id);
 const record=f.records.get(triggerRecordKey(f.node.id))!;assert.equal(record.cursor,"full");assert.equal(record.inbox.length,0);assert.match(record.error??"",/300/);
});

test("corrupted records are marked as gaps only for previously bootstrapped node identities",async t=>{
 const f=await fixture(t);await f.runtime.poll(f.node.id);await f.records.delete(triggerRecordKey(f.node.id));await f.runtime.sync();
 assert.equal(f.records.get(triggerRecordKey(f.node.id))!.gap,true);
 const copy={...structuredClone(f.node),id:"copied:node/id"};f.doc.nodes.push(copy);await f.runtime.sync();assert.equal(f.records.get(triggerRecordKey(copy.id))!.gap,undefined);
});

test("dispatch crash after creating a run recovers the preallocated ID without replaying the event",async t=>{
 const f=await fixture(t);f.result({events:[f.event("event")],cursor:"cursor"});await f.runtime.poll(f.node.id);
 const item=f.records.get(triggerRecordKey(f.node.id))!.inbox[0];f.records.failNext();f.doc.settings.automaticTriggers=true;
 await assert.rejects(()=>f.runtime.tick(),/disk fault/);assert.equal(f.runs.length,1);assert.equal(f.runs[0].id,item.runId);
 await f.runtime.tick();assert.equal(f.runs.length,1);assert.equal(f.counts().dispatches,1);assert.equal(f.records.get(triggerRecordKey(f.node.id))!.dispatched[0].runId,item.runId);
});

test("deleted endpoints remain undoable for seven days and snapshots postpone record cleanup",async t=>{
 const f=await fixture(t);await f.runtime.poll(f.node.id);const saved=structuredClone(f.node);f.doc.nodes=[];await f.runtime.sync();f.advance(6*86400_000);await f.runtime.sync();assert.equal(f.records.rows.size,1);
 f.doc.snapshots=[{id:"snapshot",title:"saved",createdAt:1,nodes:[saved],edges:[],viewport:{x:0,y:0,zoom:1}}];f.advance(2*86400_000);await f.runtime.sync();assert.equal(f.records.rows.size,1);
 f.doc.snapshots=[];await f.runtime.sync();assert.equal(f.records.rows.size,0);assert.equal(f.bootstrapped.rows.size,0);
});

test("sample preview never starts or enqueues a run",async t=>{
 const f=await fixture(t);const preview=await f.runtime.sample(f.node.id);assert.equal(preview?.text,"sample");assert.equal(preview?.taint,"untrusted");assert.equal(f.records.get(triggerRecordKey(f.node.id))!.inbox.length,0);assert.equal(f.runs.length,0);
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

test("Scheduler reuses a persisted trigger run ID rather than creating duplicate runtime state",async()=>{
 const doc=emptyDocument(),node=newFlowNode("flowspace/trigger",0,0);doc.nodes=[node];
 const scheduler=new Scheduler({} as never,{document:()=>doc,changed:async()=>{}} as never);
 const source=snapshotWithContent(node,{dataType:"text",value:"event"});
 const first=await scheduler.startTriggered(node.id,source,undefined,undefined,{runId:"allocated-run"});
 const second=await scheduler.startTriggered(node.id,source,undefined,undefined,{runId:"allocated-run"});
 assert.equal(first.id,"allocated-run");assert.equal(second.id,first.id);assert.equal(scheduler.runs.length,1);
});

test("a failed poll-page write does not leak an advanced cursor or uncommitted events into later updates",async t=>{
 const f=await fixture(t);await f.runtime.poll(f.node.id);f.result({events:[f.event("new")],cursor:"new-cursor"});f.records.failNext();await f.runtime.poll(f.node.id);
 const record=f.records.get(triggerRecordKey(f.node.id))!;assert.equal(record.cursor,"baseline");assert.equal(record.inbox.length,0);assert.match(record.error??"",/disk fault/);
});

test("global pause never interrupts an active run even when the node busy policy is interrupt",async t=>{
 const f=await fixture(t);f.node.trigger={enabled:true,busy:"interrupt",intervalSec:5};f.result({events:[f.event("new")],cursor:"cursor"});await f.runtime.poll(f.node.id);
 f.runs.push({id:"active",title:"active",triggerId:f.node.id,origin:"trigger",state:"running",createdAt:1,scope:null,roots:[f.node.id],participants:[f.node.id],graph:{nodes:f.doc.nodes,edges:[]},steps:[],tokens:[],notes:[]});
 let cancellations=0;f.deps.cancelRun=async()=>{cancellations++};await f.runtime.tick();assert.equal(cancellations,0);assert.equal(f.records.get(triggerRecordKey(f.node.id))!.inbox.length,1);
});

test("preallocated Scheduler dispatch retries freeze and persistence failures before sending any downstream request",async()=>{
 const doc=emptyDocument(),trigger=newFlowNode("flowspace/trigger",0,0),agent={...newNode("agent",300,0),task:"run"};doc.nodes=[trigger,agent];doc.edges=[newEdge(trigger.id,agent.id,"continuation")];
 let freezeFails=true,persistFails=false,sent=0;
 const scheduler=new Scheduler({freezeContent:async(source:ContextSnapshot)=>{if(freezeFails)throw Error("freeze failed");return source},ensure:async()=>"session",send:async()=>{sent++},reference:async()=>{throw Error("no reference")}} as never,
 {document:()=>doc,changed:async()=>{if(persistFails){persistFails=false;throw Error("persist failed")}},bound:async()=>{},submitted:async()=>{}} as never);
 const source=snapshotWithContent(trigger,{dataType:"text",value:"event"});
 await assert.rejects(()=>scheduler.startTriggered(trigger.id,source,undefined,undefined,{runId:"durable"}),/freeze failed/);assert.equal(scheduler.runs.length,0);assert.equal(sent,0);
 freezeFails=false;persistFails=true;
 await assert.rejects(()=>scheduler.startTriggered(trigger.id,source,undefined,undefined,{runId:"durable"}),/persist failed/);assert.equal(scheduler.runs.length,1);assert.equal(sent,0);
 await scheduler.startTriggered(trigger.id,source,undefined,undefined,{runId:"durable"});assert.equal(scheduler.runs.length,1);assert.equal(sent,1);
 await scheduler.startTriggered(trigger.id,source,undefined,undefined,{runId:"durable"});assert.equal(sent,1);
});
