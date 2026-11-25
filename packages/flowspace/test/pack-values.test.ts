import assert from "node:assert/strict";
import test from "node:test";
import { registerPackManifest } from "../src/core/nodes/catalog.ts";
import { newFlowNode } from "../src/core/document.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { createPackExecutor } from "../src/host/packs/executor.ts";
import { packNodeOutputs, unpackNodeInputs, type PackValueBoundary } from "../src/host/packs/values.ts";
import type { PackManifest } from "../src/sdk/index.ts";
import type { RunStep } from "../src/types.ts";
const manifest: PackManifest = { protocol:1,id:"values-spec",version:"1.0.0",title:"Values",runtime:"sandbox",permissions:{},contributes:{nodes:[{
  flowType:"values-spec/echo",version:1,title:"Echo",family:"data",icon:"data",faces:["run"],configSchema:{type:"object"},capabilities:{},
  ports:[{kind:"fixed",id:"files",role:"reference",direction:"in",dataType:"file"},
    {kind:"fixed",id:"out",role:"continuation",direction:"out",dataType:"record"},
    {kind:"fixed",id:"ready",role:"continuation",direction:"out",dataType:"signal"}],
}]}};
const boundary: PackValueBoundary = { hydrate: async source=>source, freeze:async source=>source, resolveFile:async path=>"/workspace/"+path };
test("Host values omit disconnected inputs, resolve file arrays and deduplicate actual file arrivals",async t=>{
  t.after(registerPackManifest(manifest));const node=newFlowNode("values-spec/echo",0,0);
  const step:RunStep={id:"step",requestId:"request",nodeId:node.id,task:"",iteration:1,state:"running",sources:[],createdAt:1};
  assert.deepEqual(await unpackNodeInputs(node,step,boundary),{});
  step.sources=[snapshotWithContent(node,{dataType:"file",value:["星.csv","two.csv"]}),snapshotWithContent(node,{dataType:"file",value:"星.csv"})];
  step.sourcePorts=["files","files"];
  assert.deepEqual(await unpackNodeInputs(node,step,boundary),{files:["/workspace/星.csv","/workspace/two.csv"]});
});
test("Host output boundary rejects malformed results and missing record payloads while allowing signal-only routing",async t=>{
  t.after(registerPackManifest(manifest));const node=newFlowNode("values-spec/echo",0,0);
  await assert.rejects(packNodeOutputs(node,{outputs:{out:[]}},boundary),/不一致/);
  await assert.rejects(packNodeOutputs(node,{outputs:{},routes:["out"]},boundary),/未返回/);
  await assert.rejects(packNodeOutputs(node,{outputs:[],summary:42} as never,boundary));
  const result=await packNodeOutputs(node,{outputs:{},routes:["ready"]},boundary);
  assert.deepEqual(result.portOutputs?.ready.content,{dataType:"signal",value:true});
  assert.deepEqual(result.routes,["ready"]);
});


test("cancellation while hydrating input never invokes the package implementation",async t=>{
  t.after(registerPackManifest(manifest));const node=newFlowNode("values-spec/echo",0,0),controller=new AbortController();let calls=0;
  const executor=createPackExecutor(async()=>{calls++;return {outputs:{}};},{...boundary,hydrate:async source=>{controller.abort();return source;}});
  const step:RunStep={id:"step",requestId:"request",nodeId:node.id,task:"",iteration:1,state:"running",createdAt:1,
    sources:[snapshotWithContent(node,{dataType:"file",value:["input.csv"]})],sourcePorts:["files"]};
  await assert.rejects(executor(node,step,controller.signal));assert.equal(calls,0);
});


test("a registered process handle still must match its declared outlet type",async t=>{
 const spec=structuredClone(manifest);spec.runtime="node";spec.contributes.types=[{id:"values-spec/one",title:"One",representation:"handle"},{id:"values-spec/two",title:"Two",representation:"handle"}];
 spec.contributes.nodes![0].ports=[{kind:"fixed",id:"out",role:"continuation",direction:"out",dataType:"values-spec/two"}];t.after(registerPackManifest(spec));const node=newFlowNode("values-spec/echo",0,0);
 await assert.rejects(packNodeOutputs(node,{outputs:{out:{kind:"handle",handleId:"registered",customType:"values-spec/one"}}},{...boundary,validateHandle:()=>{}}),/不一致/);
});
