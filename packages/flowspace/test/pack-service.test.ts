import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp,mkdir,cp,writeFile,readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PackService } from "../src/host/packs/packService.ts";
import { PackTrustStore } from "../src/host/packs/trustStore.ts";
import { HostCatalog } from "../src/host/catalog.ts";
import { newFlowNode } from "../src/core/document.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import type { NodeExecutor } from "../src/core/nodes/types.ts";
import type { RunStep } from "../src/types.ts";

test("pack admission is inert until trust and disabling aborts an active capability call",async t=>{
 const directory=await mkdtemp(join(tmpdir(),"flowspace-pack-service-"));const old=process.env.DSH_HOME;process.env.DSH_HOME=directory;t.after(()=>{if(old===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=old;});
 const folder=join(directory,"flowspace/packs/service-spec");await mkdir(folder,{recursive:true});
 await writeFile(join(folder,"pack.json"),JSON.stringify({protocol:1,id:"service-spec",version:"1.0.0",title:"Service",runtime:"sandbox",entry:"./index.js",permissions:{llm:true},contributes:{nodes:[{flowType:"service-spec/wait",version:1,title:"Wait",family:"data",icon:"data",faces:["run"],configSchema:{type:"object"},capabilities:{},ports:[{kind:"fixed",id:"in",role:"continuation",direction:"in",dataType:"text"},{kind:"fixed",id:"out",role:"continuation",direction:"out",dataType:"text"}]}]}}));
 await writeFile(join(folder,"index.js"),'globalThis.marker="guest"; export default {"service-spec/wait":{async run(req,ctx){await ctx.llm.complete({userText:"wait"});return {outputs:{out:"unsafe late output"}}}}};');
 const records=new Map(),executors=new Map<string,NodeExecutor>();const catalog=new HostCatalog(()=>{});let bridgeStarted!:()=>void;const started=new Promise<void>(resolve=>{bridgeStarted=resolve});let calls=0;
 const service=new PackService({trust:new PackTrustStore({get:key=>records.get(key),put:async(key,value)=>{records.set(key,value)},entries:()=>records.entries()}),catalog,workspaceRoots:()=>[],values:{hydrate:async source=>source,freeze:async source=>source},
 register:(type,executor)=>{executors.set(type,executor);return()=>executors.delete(type)},capability:()=>async(_method,_params,signal)=>{calls++;bridgeStarted();await new Promise<void>((_resolve,reject)=>signal.addEventListener("abort",()=>reject(signal.reason),{once:true}));return null;},log:()=>{}});
 t.after(async()=>{await service.dispose();catalog.dispose()});await service.start();assert.equal(executors.size,0);assert.equal(calls,0);assert.equal(catalog.snapshot().packs[0].trustState,"untrusted");
 await service.trust("service-spec");assert.equal(executors.size,1);
 const node=newFlowNode("service-spec/wait",0,0),source=snapshotWithContent(node,{dataType:"text",value:"in"});const step:RunStep={id:"step",nodeId:node.id,requestId:"req",iteration:1,task:"",sources:[source],sourcePorts:["in"],state:"running",createdAt:1};
 const pending=executors.get(node.flowType!)!(node,step,new AbortController().signal,{runId:"run"});const rejected=assert.rejects(pending);
 await started;await service.setEnabled("service-spec",false);await rejected;assert.equal(executors.size,0);assert.equal(calls,1);assert.equal(catalog.snapshot().packs[0].trustState,"disabled");
});
