import assert from "node:assert/strict";
import test,{type TestContext} from "node:test";
import {Context} from "@deepseek-ai/cordis";
import {mkdtemp,writeFile,rm,realpath} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";
import {createRequire} from "node:module";
import {ProcessSupervisor,type PackSubprocess,type ProcessLaunchSpec,type ProcessCapabilityBridge} from "../src/host/packs/processSupervisor.ts";
import {PythonRunner,pythonDependencyArgs} from "../src/host/packs/pythonRunner.ts";
import {createHash} from "node:crypto";
import type {ScannedPack} from "../src/host/packs/packScanner.ts";
import {HostHandleStore} from "../src/host/packs/handleStore.ts";
import type {HandleToken,JsonObject} from "../src/sdk/index.ts";

const dshRequire=createRequire(await realpath(fileURLToPath(new URL("../../../node_modules/@deepseek-ai/dsh/package.json",import.meta.url))));
const {default:LocalSubprocess}=await import(pathToFileURL(dshRequire.resolve("@deepseek-ai/dsh-subprocess-local")).href);
const runner=fileURLToPath(new URL("../python/py_runner.py",import.meta.url));
async function fixture(t:TestContext,code:string){
 const dir=await mkdtemp(join(tmpdir(),"flowspace-中文-python-"));await writeFile(join(dir,"nodes.py"),code);
 const ctx=new Context(),plugin=ctx.plugin(LocalSubprocess);await new Promise<void>(resolve=>setImmediate(resolve));
 const subprocess=ctx.get("subprocess") as PackSubprocess;
 const python=await subprocess.resolveExecutable("python");
 let supervisor:ProcessSupervisor;
 const handles=new HostHandleStore({dispose:async(processId,handleId)=>{await supervisor.requestForProcess(processId,"handle.dispose",{handleId})}});
 const logs:string[]=[];
 supervisor=new ProcessSupervisor({subprocess:()=>subprocess,hasHandles:id=>handles.hasProcess(id),onExit:async(_pack,id)=>handles.releaseProcess(id),log:(_pack,message)=>logs.push(message)});
 const spec:ProcessLaunchSpec={packId:"py-spec",codeSha256:"hash",argv:[python,"-X","utf8","-I","-u",runner],cwd:dir,init:{packDir:dir,entry:"./nodes.py"}};
 const bridge:ProcessCapabilityBridge=async(method,params,context)=>{
  if(method==="ctx.handles.register")return handles.register({packId:context.packId,processId:context.processId,runId:String(params.runId),customType:params.customType as HandleToken["customType"],summary:params.summary as string|undefined}) as unknown as JsonObject;
  if(method==="ctx.files.openReadPath")return String(params.locatorOrPath);
  if(method==="ctx.state.get")return "宿主回复:"+params.key;
  if(method==="ctx.log")return null;
  throw new Error("unexpected capability "+method);
 };
 const call=(method:string,params:JsonObject={})=>supervisor.request(spec,method,{callId:crypto.randomUUID(),flowType:"py-spec/node",config:{},runId:"run-1",...params},bridge,new AbortController().signal);
 t.after(async()=>{await handles.dispose();await supervisor.dispose();await plugin.dispose();await rm(dir,{recursive:true,force:true})});
 return {dir,ctx,subprocess,spec,supervisor,handles,logs,bridge,call};
}

test("Python sync capability callbacks preserve Chinese paths and print cannot corrupt JSON-RPC",async t=>{
 const f=await fixture(t,`class Node:
    def run(self, req, ctx):
        print("中文日志")
        import os
        os.write(1, "原生库stdout日志\\n".encode("utf-8"))
        path = ctx.files.open_read_path(req["inputs"]["file"][0])
        with open(path, encoding="utf-8") as file:
            text = file.read()
        reply = ctx.state.get("node", text)
        return {"outputs": {"out": reply}}
NODES = {"py-spec/node": Node()}
`);
 const path=join(f.dir,"中文数据.txt");await writeFile(path,"内容✓");
 assert.deepEqual(await f.call("node.run",{inputs:{file:[path]}}),{outputs:{out:"宿主回复:内容✓"}});
});

test("Python concurrent calls can await Host responses without stdin/stdout deadlock",async t=>{
 const f=await fixture(t,`import time
class Node:
    def run(self, req, ctx):
        time.sleep(0.02)
        return {"outputs": {"out": ctx.state.get("node", req["inputs"]["value"])}}
NODES = {"py-spec/node": Node()}
`);
 const values=await Promise.all(Array.from({length:6},(_,index)=>f.call("node.run",{inputs:{value:String(index)}})));
 assert.deepEqual(values.map(value=>(value as {outputs:{out:string}}).outputs.out),Array.from({length:6},(_,index)=>"宿主回复:"+index));
});

test("Python handles retain objects in one process and releaseRun calls their close method",async t=>{
 const f=await fixture(t,`class Data:
    def __init__(self): self.value = "对象内容"
    def close(self): print("disposed-data")
class Node:
    def run(self, req, ctx):
        if "handle" in req["inputs"]:
            return {"outputs": {"out": ctx.handles.get(req["inputs"]["handle"]).value}}
        return {"outputs": {"handle": ctx.handles.register("py-spec/data", Data(), summary="本进程对象")}}
NODES = {"py-spec/node": Node()}
`);
 const made=await f.call("node.run",{inputs:{}}) as unknown as {outputs:{handle:HandleToken}};
 const processId=f.supervisor.processId("py-spec")!;
 f.handles.validate(made.outputs.handle,{packId:"py-spec",processId,runId:"run-1"});
 assert.throws(()=>f.handles.validate(made.outputs.handle,{packId:"other",processId}),/同一节点包/);
 assert.throws(()=>f.handles.validate(made.outputs.handle,{packId:"py-spec",processId:"different"}),/同一节点包/);
 assert.deepEqual(await f.call("node.run",{inputs:{handle:made.outputs.handle as unknown as JsonObject}}),{outputs:{out:"对象内容"}});
 await f.handles.releaseRun("run-1");assert.equal(f.handles.size,0);
 await assert.rejects(()=>f.call("node.run",{inputs:{handle:made.outputs.handle as unknown as JsonObject}}),/unknown|released/);
});

test("PythonRunner creates an isolated UTF-8 environment and launches the authorized frozen entry",async t=>{
 const f=await fixture(t,"NODES = {}\n");
 const originalHome=process.env.DSH_HOME;process.env.DSH_HOME=join(f.dir,"dsh-home");t.after(()=>{if(originalHome===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=originalHome});
 const code="class Node:\n    def run(self, req, ctx): return {'outputs': {'out': '授权字节'}}\nNODES = {'py-spec/node': Node()}\n";
 const manifest={protocol:1 as const,id:"py-spec",version:"1.0.0",title:"Python",runtime:"python" as const,entry:"./nodes.py",python:{requires:">=3.10,<4",dependencies:[]},permissions:{},contributes:{nodes:[]}};
 const bytes={"nodes.py":Buffer.from(code),"pack.json":Buffer.from(JSON.stringify(manifest))};const hash=createHash("sha256");
 for(const name of Object.keys(bytes).sort()){hash.update(name).update("\0").update(bytes[name as keyof typeof bytes]).update("\0")}
 const pack:ScannedPack={manifest,packDir:f.dir,location:"user",codeSha256:hash.digest("hex"),permissionsHash:"permissions",files:Object.keys(bytes),filesContent:Object.fromEntries(Object.entries(bytes).map(([name,value])=>[name,value.toString("base64")])),sources:{},widgets:{}};
 const runner=new PythonRunner({subprocess:()=>f.subprocess,supervisor:f.supervisor});
 const spec=await runner.prepare(pack,new AbortController().signal);
 assert.ok(spec.argv.includes("-I")&&spec.argv.includes("-u")&&spec.argv.includes("utf8"));
 assert.match(spec.argv[0],/flowspace[\\/]python/);
 const result=await f.supervisor.request(spec,"node.run",{callId:"prepared",flowType:"py-spec/node",runId:"run-1",config:{},inputs:{}},f.bridge,new AbortController().signal);
 assert.deepEqual(result,{outputs:{out:"授权字节"}});
});

test("Python resident message sessions can send actively and their context is invalid after close",async t=>{
 const f=await fixture(t,`import threading
import time
class Node:
    def message_open(self, req, ctx):
        self.context = ctx
        threading.Thread(target=lambda: ctx.messages.send({"to": "peer", "parts": [{"type": "text", "text": "主动消息✓"}]}), daemon=True).start()
    def message_close(self, req, ctx):
        print("session closed")
    def run(self, req, ctx):
        return {"outputs": {"out": self.context.messages.peers()}}
NODES = {"py-spec/node": Node()}
`);
 const messages:JsonObject[]=[];
 const bridge:ProcessCapabilityBridge=async(method,params,context)=>{
  assert.equal(context.sessionToken,"resident-token");
  if(method==="ctx.messages.send"){messages.push(params);return {id:"message",state:"pending"}}
  if(method==="ctx.messages.peers")return [];
  return f.bridge(method,params,context);
 };
 await f.supervisor.openSession(f.spec,"resident-token","node",{},[],bridge,new AbortController().signal,"py-spec/node");
 for(let i=0;!messages.length&&i<100;i++)await new Promise(resolve=>setTimeout(resolve,10));
 assert.equal(messages.length,1);assert.deepEqual(messages[0].parts,[{type:"text",text:"主动消息✓"}]);
 await f.supervisor.closeSession("py-spec","resident-token");
 await assert.rejects(()=>f.call("node.run",{inputs:{}}),/closed|cancelled/i);
});

test("handle registration rejects foreign types and releaseProcess invalidates every remaining token",async()=>{
 const disposed:string[]=[];const store=new HostHandleStore({dispose:async(_process,id)=>{disposed.push(id)}});
 assert.throws(()=>store.register({packId:"one",processId:"p",runId:"r",customType:"two/type"}),/当前节点包/);
 const token=store.register({packId:"one",processId:"p",runId:"r",customType:"one/type"});
 assert.throws(()=>store.validate(token,{packId:"one",processId:"p",runId:"another"}),/跨运行/);
 await store.releaseProcess("p");assert.equal(store.hasProcess("p"),false);assert.throws(()=>store.validate(token,{packId:"one",processId:"p"}),/已释放/);assert.deepEqual(disposed,[]);
});

test("Python dependencies use wheels only and cannot inject pip options or source archives",()=>{
 const argv=pythonDependencyArgs("python",["numpy==2.1.0","https://example.com/packages/demo-1.0-py3-none-any.whl"]);
 assert.ok(argv.includes("--only-binary=:all:"));assert.ok(argv.includes("--"));assert.ok(argv.includes("-I"));
 for(const value of ["--no-binary=:all:","git+https://example.com/code","file:../local","https://example.com/source.tar.gz"])
  assert.throws(()=>pythonDependencyArgs("python",[value]),/wheel/);
});

test("Python manifest memory ceiling applies inside the native Windows process job",async t=>{
 const f=await fixture(t,`class Node:
    def run(self, req, ctx):
        try:
            data = bytearray(400 * 1024 * 1024)
        except MemoryError:
            return {"outputs": {"out": "bounded"}}
        return {"outputs": {"out": "unbounded"}}
NODES = {"py-spec/node": Node()}
`);
 f.spec.init.memoryLimitMb=128;
 assert.deepEqual(await f.call("node.run",{inputs:{}}),{outputs:{out:"bounded"}});
});
