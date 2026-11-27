import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Context, Service } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { registerPackManifest } from "../src/core/nodes/catalog.ts";
import { PackToolService, packToolName } from "../src/host/packTools.ts";
import type { PackManifest } from "../src/sdk/index.ts";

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

test("pure tools ask only when requested",async t=>{
  const pure=await fixture(t);
  pure.service.attach(pure.target,pure.agent);
  pure.edge.ask=true;
  pure.service.refresh();
  await pure.invoke();
  assert.deepEqual(pure.counts(),{requests:1,invocations:1});
});

for(const runtime of ["node","python"] as const) test(runtime+" tools require approval even without a sideEffects declaration",async t=>{
  const f=await fixture(t,{runtime});
  f.service.attach(f.target,f.agent);
  await f.invoke();
  assert.equal(f.counts().requests,1);
  f.edge.ask=false;
  f.service.refresh();
  await f.invoke();
  assert.equal(f.counts().requests,1);
  f.taint(true);
  await f.invoke();
  assert.equal(f.counts().requests,2);
});

test("tainted side-effect tools cannot bypass approval with ask false and denial never invokes the pack",async t=>{
  const f=await fixture(t,{sideEffects:true});
  f.edge.ask=false;
  f.taint(true);
  f.service.attach(f.target,f.agent);
  f.approve(async()=>"denied");
  await assert.rejects(()=>f.invoke(),/未获批准/);
  assert.deepEqual(f.counts(),{requests:1,invocations:0});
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

test("binding names never silently shadow a native global tool",async t=>{
  const f=await fixture(t);
  const name=packToolName(f.source,f.edge.id,f.manifest.contributes.nodes![0]);
  const global=f.ctx.get("tools")!;
  const dispose=global.register({name,description:"native",parameters:{type:"object"},output:{schema:{type:"null"},render:()=>[]},execute:async()=>null});
  await assert.rejects(async()=>f.service.attach(f.target,f.agent),/冲突/);
  assert.equal(f.registry.get(name,f.agent)?.description,"native");
  dispose();
});

test("refresh is idempotent and rebinding a tool-enabled node removes the old Agent's registrations",async t=>{
  const f=await fixture(t);
  f.service.attach(f.target,f.agent);
  const name=f.service.tools(f.agent.id)[0].name;
  const original=f.registry.get(name,f.agent);
  f.service.refresh();
  assert.equal(f.registry.get(name,f.agent),original);
  const key={id:"replacement-session"};
  const scope=createScope(f.ctx,key);
  const replacement=Object.assign(key,{ctx:scope.ctx}) as Agent;
  t.after(()=>scope.dispose());
  f.target.sessionId=replacement.id;
  f.service.attach(f.target,replacement);
  assert.equal(f.registry.get(name,f.agent),undefined);
  assert.ok(replacement.ctx.get("tools")!.get(name,replacement));
  f.target.sessionId=undefined;
  f.service.refresh();
  assert.equal(replacement.ctx.get("tools")!.get(name,replacement),undefined);
});

test("paused and bypassed sources do not remain callable through an older tool definition",async t=>{
  const f=await fixture(t);
  f.service.attach(f.target,f.agent);
  const name=f.service.tools(f.agent.id)[0].name;
  const definition=f.registry.get(name,f.agent)!;
  f.source.participation="paused";
  await assert.rejects(()=>definition.execute({value:"hi"},f.exec()),/引用/);
  f.service.refresh();
  assert.equal(f.registry.get(name,f.agent),undefined);
  f.source.participation="bypassed";
  f.service.refresh();
  assert.equal(f.service.tools(f.agent.id).length,0);
  assert.equal(f.counts().invocations,0);
});

test("loadout tools are mounted through stable virtual edges, deduplicated and revoked when equipment disconnects",async t=>{
  const f=await fixture(t);
  const loadout=newFlowNode("flowspace/loadout",200,0);
  f.doc.nodes.push(loadout);
  f.edge.target=loadout.id;
  const mount={...newEdge(loadout.id,f.target.id,"reference"),slot:"context" as const};
  const direct={...newEdge(f.source.id,f.target.id,"reference"),sourcePort:"tool",slot:"tool" as const};
  f.doc.edges.push(mount,direct);
  f.service.attach(f.target,f.agent);
  const [binding]=f.service.tools(f.agent.id);
  assert.equal(f.service.tools(f.agent.id).length,1);
  assert.equal(binding.edgeId,direct.id);
  assert.deepEqual(await f.invoke(),{content:"p:hi",structured:{ok:true}});
  f.doc.edges=f.doc.edges.filter(edge=>edge.id!==direct.id);
  f.service.refresh();
  const [equipment]=f.service.tools(f.agent.id);
  assert.equal(f.service.tools(f.agent.id).length,1);
  assert.ok(equipment.edgeId.startsWith("loadout:"));
  assert.deepEqual(await f.invoke(),{content:"p:hi",structured:{ok:true}});
  const definition=f.registry.get(equipment.name,f.agent)!;
  f.doc.edges=f.doc.edges.filter(edge=>edge.id!==mount.id);
  f.service.refresh();
  assert.equal(f.registry.get(equipment.name,f.agent),undefined);
  assert.equal(f.service.tools(f.agent.id).length,0);
  f.doc.edges.push(direct);
  f.service.refresh();
  assert.equal(f.service.tools(f.agent.id).length,1);
  await assert.rejects(()=>definition.execute({value:"hi"},f.exec()),/引用/);
});
