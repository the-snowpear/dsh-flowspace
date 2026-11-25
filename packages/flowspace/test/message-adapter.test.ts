import assert from "node:assert/strict";
import test from "node:test";
import { DshAgentAdapter } from "../src/host/messages/dshAgentAdapter.ts";
import { SessionIngestor } from "../src/host/sessionIngestor.ts";
import { createHostState } from "../src/host/state.ts";
import { newNode } from "../src/core/document.ts";
import type { MessageEnvelope } from "../src/sdk/index.ts";
const envelope:MessageEnvelope={id:"m",linkId:"l",seq:1,from:{nodeId:"a",portId:"message"},to:{nodeId:"b",portId:"message"},parts:[{type:"text",text:"x"}],hop:0,state:"accepted",attempts:1,createdAt:1,updatedAt:1};
test("message confirmation waits through claimed pre-step and cold durable-inbox windows",async()=>{
 const node={...newNode("agent",0,0),id:"b",sessionId:"s"};let agent:any={id:"s",status:"running",inbox:{nextTurn:[],nextStep:[]}};let events:any[]=[];
 const adapter=new DshAgentAdapter({agents:{get:()=>agent},sessionQuery:{observeSession:async()=>({events,[Symbol.dispose]:()=>{}})}} as never,()=>node);
 assert.equal(await adapter.confirm(envelope,{sessionId:"s"}),"waiting");
 agent=undefined;events=[{type:"agent/inbox/spliced",data:{target:"next-turn",start:0,inserted:[{id:"m"}]}}];assert.equal(await adapter.confirm(envelope,{sessionId:"s"}),"waiting");
 events.push({type:"user/message",data:{source:{kind:"flowspace-message",messageId:"m"}}});assert.equal(await adapter.confirm(envelope,{sessionId:"s"}),"delivered");
});
test("message-only step and usage events cannot mutate a waiting workflow's telemetry",async()=>{
 const state=createHostState();state.doc.nodes=[{...newNode("agent",0,0),sessionId:"s"}];let calls=0;
 const ingestor=new SessionIngestor({ctx:{} as never,state,workspaceFs:{} as never,teams:{} as never,runtime:{} as never,
 scheduler:{recordTelemetry:async()=>{calls++;return false},nativeStatus:async()=>{calls++},deliverable:async()=>{calls++},onTurnStart:async()=>{calls++},finish:async()=>{calls++}} as never,
 publish:()=>{},schedulePersist:()=>{},isMessageTurn:()=>true});
 const pending:Promise<unknown>[]=[];const report=(p:Promise<unknown>)=>{pending.push(p)};
 ingestor.onSessionEvent("s",{type:"step/start",seq:1,time:1,data:{turn:3,step:1}} as never,report);
 ingestor.onSessionEvent("s",{type:"assistant/message",seq:2,time:2,data:{turn:3,message:{content:[{type:"text",text:"reply"}]},usage:{inputTokens:3,outputTokens:2}}} as never,report);
 ingestor.onSessionEvent("s",{type:"deliverables/presented",seq:3,time:3,data:{turn:3,files:[{path:"result.txt"}]}} as never,report);
 await Promise.all(pending);assert.equal(calls,0);
});
