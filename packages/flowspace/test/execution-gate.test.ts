import assert from "node:assert/strict";
import test from "node:test";
import { emptyDocument, newFlowNode } from "../src/core/document.ts";
import { registerPackManifest } from "../src/core/nodes/catalog.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";
import { Scheduler } from "../src/core/scheduler.ts";
import { DshRuntime } from "../src/host/runtime.ts";
import { OperationService } from "../src/host/nodes/operations.ts";
import { executionGate, executionHash } from "../src/host/executionGate.ts";
import type { PackManifest } from "../src/sdk/index.ts";
import type { FlowNode, RunStep } from "../src/types.ts";

const manifest: PackManifest = { protocol: 1, id: "gate-spec", version: "1.0.0", title: "Gate", runtime: "node", permissions: {}, contributes: { nodes: [{
  flowType: "gate-spec/write", version: 1, title: "Write", family: "exec", icon: "bolt", faces: ["run"],
  configSchema: { type: "object", properties: { target: { type: "string" } } }, capabilities: {},
  ports: [{ kind: "fixed", id: "out", role: "continuation", direction: "out", dataType: "text" },
    { kind: "fixed", id: "error", role: "continuation", direction: "out", dataType: "text" }],
}] } };
const stepFor = (node: FlowNode): RunStep => ({ id: "step", requestId: "request", nodeId: node.id,
  task: "", sources: [], state: "running", iteration: 1, createdAt: 1 });
async function drain(scheduler: Scheduler) {
  for (let i = 0; i < 4; i++) { await new Promise(resolve => setImmediate(resolve)); await scheduler.transact(async () => {}); }
}

test("Host gates an agent-authored process node, persists approval and gates again when code changes", async t => {
  t.after(registerPackManifest(manifest));
  const doc = emptyDocument();
  const node = newFlowNode("gate-spec/write", 0, 0);
  node.agentAuthored = true; node.config = { target: "one" }; doc.nodes = [node];
  let executions = 0, hash = "code-one", persists = 0;
  const records = new Map();
  const runtime = new DshRuntime({} as never, id => doc.nodes.find(node => node.id === id), {} as never,
    new Map([[node.flowType!, async (executing: FlowNode) => {
      executions++; return { route: "out", output: "done", source: snapshotWithContent(executing, { dataType: "text", value: "done" }) };
    }]]), { entries: () => records.entries(), get: (id: string) => records.get(id) } as never, () => 1000, undefined,
    { codeSha256: () => hash, persist: async () => { persists++; } });
  const scheduler = new Scheduler(runtime, { document: () => doc, changed: async () => {}, bound: async () => {}, submitted: async () => {} });
  t.after(() => scheduler.dispose());
  await scheduler.start({ kind: "single", nodeIds: [node.id] });
  const run = scheduler.runs[0];
  await drain(scheduler);
  assert.equal(run.steps[0].state, "awaiting"); assert.equal(executions, 0);
  assert.equal(run.steps[0].human?.operation, true);
  await scheduler.answerHuman(run.id, run.steps[0].id, "execute");
  await drain(scheduler);
  assert.equal(executions, 1); assert.equal(run.state, "completed");
  assert.equal(node.agentAuthoredApproved, executionHash(node, hash)); assert.ok(persists);
  await scheduler.start({ kind: "single", nodeIds: [node.id] }); await drain(scheduler);
  const next = scheduler.runs.at(-1)!;
  assert.equal(next.state, "completed"); assert.equal(executions, 2);
  hash = "code-two";
  await scheduler.start({ kind: "single", nodeIds: [node.id] }); await drain(scheduler);
  const updated = scheduler.runs.at(-1)!;
  assert.equal(updated.steps[0].state, "awaiting"); assert.equal(executions, 2);
  await scheduler.answerHuman(updated.id, updated.steps[0].id, "reject"); await drain(scheduler);
  assert.equal(executions, 2); assert.equal(updated.steps[0].route, "error");
});

test("a stale per-step approval cannot approve different code or configuration", t => {
  t.after(registerPackManifest(manifest));
  const node = { ...newFlowNode("gate-spec/write", 0, 0), agentAuthored: true };
  const step = stepFor(node);
  assert.ok(executionGate(node, step, node, { codeSha256: "one" }));
  step.executionApproval!.approved = true;
  assert.equal(executionGate(node, step, node, { codeSha256: "one" }), undefined);
  assert.ok(executionGate(node, step, node, { codeSha256: "two" }));
  assert.equal(step.executionApproval!.approved, false);
});


test("first approval for an authored terminal validates and retains human parameters before executing", async t => {
  const doc=emptyDocument(); const node=newFlowNode("flowspace/exec-terminal",0,0); node.agentAuthored=true;
  node.config={...node.config,program:"fixture",parameters:[{name:"message",source:"human",value:""}]};doc.nodes=[node];
  let calls=0;const records=new Map(); const ctx={ get:(key:string)=>key==="subprocess"?{
    resolveExecutable:async()=>"fixture",spawn:({argv}: {argv:string[]})=>{calls++;assert.deepEqual(argv,["fixture","approved value"]);return{
      done:Promise.resolve({exitCode:0}),collected:{stdout:{readFrom:()=>({text:"ok"})},stderr:{readFrom:()=>({text:""})}},
    };},
  }:undefined,sessionController:{resolveAgent:async()=>{throw new Error("unbound");}} };
  let scheduler:Scheduler;
  const operations=new OperationService(ctx as never,{} as never,()=>doc,()=>scheduler.runs,()=>"/workspace");
  const runtime=new DshRuntime(ctx as never,id=>doc.nodes.find(node=>node.id===id),{} as never,new Map([[node.flowType!,operations.execute]]),
    {entries:()=>records.entries(),get:(id:string)=>records.get(id)} as never,()=>1000,undefined,
    {prepareOperation:(node,step,signal,options)=>operations.prepareGate(node,step,signal,options),persist:async()=>{}});
  scheduler=new Scheduler(runtime,{document:()=>doc,changed:async()=>{},bound:async()=>{},submitted:async()=>{}});
  t.after(()=>scheduler.dispose());await scheduler.start({kind:"single",nodeIds:[node.id]});await drain(scheduler);
  const run=scheduler.runs[0],step=run.steps[0];
  assert.equal(step.state,"awaiting");assert.equal(calls,0);assert.equal(step.human?.fields?.[0].name,"message");
  await assert.rejects(scheduler.answerHuman(run.id,step.id,"execute",{}),/请填写/);
  assert.equal(calls,0);assert.equal(step.executionApproval?.approved,false);
  await scheduler.answerHuman(run.id,step.id,"execute",{message:"approved value"});await drain(scheduler);
  assert.equal(calls,1);assert.equal(step.state,"completed");assert.deepEqual(step.operation?.missing,[]);
});


test("manual side effects enter a durable execution step and await first approval before calling code",async t=>{
  const declaration=structuredClone(manifest);declaration.contributes.nodes![0].faces=["manual"];
  declaration.contributes.nodes![0].capabilities={resourceOnly:true,emitsTriggerTokens:true};
  t.after(registerPackManifest(declaration));const doc=emptyDocument(),node=newFlowNode("gate-spec/write",0,0);
  node.agentAuthored=true;doc.nodes=[node];let calls=0;const records=new Map();
  const runtime=new DshRuntime({} as never,id=>doc.nodes.find(node=>node.id===id),{} as never,new Map([[node.flowType!,async(executing:FlowNode,step:RunStep)=>{
    calls++;assert.deepEqual(step.triggerValues,{channel:"manual"});return {route:"out",output:"ok",source:snapshotWithContent(executing,{dataType:"text",value:"ok"})};
  }]]),{entries:()=>records.entries(),get:(id:string)=>records.get(id)} as never,()=>1000,undefined,{codeSha256:()=>"manual-v1",persist:async()=>{}});
  const scheduler=new Scheduler(runtime,{document:()=>doc,changed:async()=>{},bound:async()=>{},submitted:async()=>{}});t.after(()=>scheduler.dispose());
  await scheduler.startManualTrigger(node.id,{channel:"manual"});await drain(scheduler);
  const run=scheduler.runs[0],step=run.steps[0];assert.equal(calls,0);assert.equal(step.state,"awaiting");
  assert.deepEqual(JSON.parse(JSON.stringify(step)).triggerValues,{channel:"manual"});
  await scheduler.answerHuman(run.id,step.id,"execute");await drain(scheduler);assert.equal(calls,1);assert.equal(run.state,"completed");
});


test("tainted inputs require a fresh step approval even for preapproved side effects",async t=>{
 t.after(registerPackManifest(manifest));const node=newFlowNode("gate-spec/write",0,0);node.agentAuthoredApproved=executionHash(node,"v1");
 let executions=0;const records=new Map();const runtime=new DshRuntime({} as never,()=>node,{} as never,new Map([[node.flowType!,async executing=>{executions++;return{route:"out",output:"done",source:snapshotWithContent(executing,{dataType:"text",value:"done"})};}]]),{entries:()=>records.entries(),get:()=>undefined} as never,()=>1000,undefined,{codeSha256:()=>"v1"});
 const step=stepFor(node);step.sources=[{...snapshotWithContent(node,{dataType:"text",value:"external"}),taint:"untrusted"}];
 const waiting=await runtime.execute(node,step,new AbortController().signal);assert.ok("awaiting"in waiting);assert.equal(executions,0);assert.equal(step.executionApproval?.reason,"tainted");
 step.executionApproval!.approved=true;const output=await runtime.execute(node,step,new AbortController().signal);assert.ok(!("awaiting"in output));if("awaiting"in output)throw new Error("still waiting");assert.equal(output.source.taint,"untrusted");assert.equal(executions,1);
 const rerun={...step,id:"again",executionApproval:undefined};assert.ok("awaiting"in await runtime.execute(node,rerun,new AbortController().signal));assert.equal(executions,1);
});
