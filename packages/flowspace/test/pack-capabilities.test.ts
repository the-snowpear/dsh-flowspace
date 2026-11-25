import assert from "node:assert/strict";
import test from "node:test";
import { createCapabilityBridge } from "../src/host/packs/capabilityBridge.ts";
import type { JsonValue, PackManifest } from "../src/sdk/index.ts";
const pack=(id:string,permissions:PackManifest["permissions"]={}):PackManifest=>({protocol:1,id,version:"1.0.0",title:id,runtime:"sandbox",permissions,contributes:{}});
const signal=new AbortController().signal;
test("capability state is namespaced by pack and node/run/canvas scope",async()=>{
 const data=new Map<string,JsonValue>();const deps={state:{get:(key:string)=>data.get(key),put:async(key:string,value:JsonValue)=>{data.set(key,value)},delete:async(key:string)=>{data.delete(key)}},log:()=>{}};
 const a=createCapabilityBridge({pack:pack("aa"),nodeId:"node",canvasId:"canvas",runId:"run",callId:"call"},deps);
 const b=createCapabilityBridge({pack:pack("bb"),nodeId:"node",canvasId:"canvas",runId:"run",callId:"call"},deps);
 await a("ctx.state.put",{scope:"node",key:"answer",value:{nested:[null,"星"]}},signal);
 assert.deepEqual(await a("ctx.state.get",{scope:"node",key:"answer"},signal),{nested:[null,"星"]});
 assert.equal(await b("ctx.state.get",{scope:"node",key:"answer"},signal),null);
 assert.equal(await a("ctx.state.get",{scope:"run",key:"answer"},signal),null);
});
test("capabilities deny undeclared variables, models, files and network before calling Host implementations",async()=>{
 let calls=0;const deps={state:{get:()=>undefined,put:async()=>{},delete:async()=>{}},log:()=>{},complete:async()=>{calls++;return{}},readFile:async()=>{calls++;return""},readVariable:async()=>{calls++;return""}};
 const bridge=createCapabilityBridge({pack:pack("aa"),nodeId:"n",canvasId:"c",callId:"x"},deps);
 for(const [method,params]of [["ctx.llm.complete",{userText:"x"}],["ctx.vars.get",{name:"x"}],["ctx.files.read",{locatorOrPath:"x"}],["ctx.http.fetch",{url:"https://example.com"}]] as const)
 await assert.rejects(bridge(method,params,signal));
 assert.equal(calls,0);
 const allowed=createCapabilityBridge({pack:pack("aa",{llm:true,vars:"read"}),nodeId:"n",canvasId:"c",callId:"x"},deps);
 await allowed("ctx.llm.complete",{userText:"x"},signal);await allowed("ctx.vars.get",{name:"x"},signal);assert.equal(calls,2);
 await assert.rejects(allowed("ctx.vars.set",{name:"x",value:1},signal));assert.equal(calls,2);
});
