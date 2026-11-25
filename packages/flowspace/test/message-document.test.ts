import assert from "node:assert/strict";
import test from "node:test";
import { applyDocumentPatch, classifyDocumentDiff, mergePendingDirectorBatches, validateDocument } from "../src/core/documentPatch.ts";
import { emptyDocument, newControlAgentNode, newEdge, newNode } from "../src/core/document.ts";
import { graphOrder, launchPlan, reachable } from "../src/core/graph.ts";
import { buildSnapshot, captureTemplate, instantiateTemplate, synchronizeTemplate } from "../src/core/templates.ts";
import { serializeSubgraphClipboard, pasteSubgraphClipboard } from "../src/client/subgraphs.ts";
import { receiveDirectorBatches } from "../src/client/directorHistory.ts";
import { assertGraphRunnable, checkDocument, documentSchema, messageLinkSchema } from "../src/host/storage.ts";
import { DocumentService } from "../src/host/documentService.ts";
import { DirectorService } from "../src/host/directorService.ts";
import { createHostState } from "../src/host/state.ts";
import type { DirectorBatch, FlowspaceDocument, MessageLink } from "../src/types.ts";

function fixture() {
  const doc=emptyDocument();
  const a={...newNode("agent",0,0,"A"),task:"A"},b={...newNode("agent",400,0,"B"),task:"B"};
  doc.nodes=[a,b];doc.edges=[newEdge(a.id,b.id,"continuation")];
  const link:MessageLink={id:"message-1",a:{nodeId:a.id,portId:"message"},b:{nodeId:b.id,portId:"message"},direction:"both",enabled:true,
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

test("invalid message ports load disconnected without blocking a workflow and nonexistent endpoints are pruned",()=>{
  const {doc,a,b,link}=fixture();
  b.kind="note";
  const loaded=documentSchema.parse(doc);
  loaded.edges=[];
  const diagnostics=checkDocument(loaded,{mode:"load"});
  assert.ok(diagnostics.some(item=>item.messageLinkId===link.id));
  assert.doesNotThrow(()=>assertGraphRunnable(loaded,[a.id]));
  const next=structuredClone(loaded);next.title="unrelated";
  assert.doesNotThrow(()=>checkDocument(next,{mode:"edit",previous:loaded}));
  next.messageLinks![0].direction="a-to-b";
  assert.throws(()=>checkDocument(next,{mode:"edit",previous:loaded}),/消息线无效/);
  loaded.nodes=loaded.nodes.filter(node=>node.id!==b.id);
  checkDocument(loaded,{mode:"load"});assert.deepEqual(loaded.messageLinks,[]);
});

test("copy and paste retain only internal message links with new identities and no auto wake",()=>{
  const {doc,a,b,link}=fixture();
  const outside=newNode("agent",800,0,"Outside");doc.nodes.push(outside);
  doc.messageLinks!.push({...structuredClone(link),id:"external",b:{nodeId:outside.id,portId:"message"}});
  const clip=serializeSubgraphClipboard(doc,[a.id,b.id])!;
  assert.equal(clip.messageLinks?.length,1);
  const pasted=pasteSubgraphClipboard(doc,clip,{x:1000,y:1000});
  const copy=doc.messageLinks!.find(item=>pasted.createdMessageLinkIds?.includes(item.id))!;
  assert.notEqual(copy.id,link.id);assert.equal(copy.enabled,false);
  assert.equal(copy.delivery.a.whenIdle,"hold");assert.equal(copy.delivery.b.whenIdle,"hold");
  assert.ok(pasted.createdNodeIds.includes(copy.a.nodeId));assert.ok(pasted.createdNodeIds.includes(copy.b.nodeId));
  assert.equal(doc.edges.some(edge=>edge.kind as string==="message"),false);
});

test("template capture, instantiate and sync preserve portable message lines and snapshots preserve author choices",()=>{
  const {doc,a,b,link}=fixture();
  const group=newNode("group",-100,-100,"Group");a.parentId=b.parentId=group.id;doc.nodes.push(group);
  const template=captureTemplate(doc,group.id,"Template","Messages");
  assert.equal(template.messageLinks?.length,1);assert.equal(template.messageLinks![0].enabled,false);
  const instance=instantiateTemplate(doc,template,1000,1000,"Instance");
  const instances=doc.messageLinks!.filter(item=>item.id!==link.id);
  assert.equal(instances.length,1);assert.equal(instances[0].delivery.a.whenIdle,"hold");
  synchronizeTemplate(doc,instance.id,template,false);
  assert.equal(doc.messageLinks!.length,2);
  assert.deepEqual(buildSnapshot(doc,null,"Snapshot").messageLinks,doc.messageLinks);
});

test("director message operations preserve IDs through a batch and require approval without granting wake",()=>{
  const {doc,a,b}=fixture();doc.messageLinks=[];
  const director=newControlAgentNode("director",800,0);director.trustTier="autonomous";doc.nodes.push(director);
  const created=applyDocumentPatch(doc,[{op:"add_message_link",clientId:"$message",a:{nodeId:a.id,portId:"message"},b:{nodeId:b.id,portId:"message"},enabled:true}],{actorNodeId:director.id,directorRevision:1});
  assert.equal(created.createdMessageLinkIds.length,1);assert.equal(created.document.messageLinks![0].id,created.idMap.$message);
  assert.equal(created.document.messageLinks![0].authoredByDirectorNodeId,director.id);
  assert.equal(created.validation.ok,true);
  assert.ok(classifyDocumentDiff(doc,created.document,director,new Set(),"full").approvals.some(item=>item.code==="message_link"));
  const wake=structuredClone(created.document);wake.messageLinks![0].delivery.a.whenIdle="wake";
  assert.ok(classifyDocumentDiff(created.document,wake,director,new Set(),"full").hardErrors.some(item=>item.code==="message_wake_forbidden"));
  const modified=applyDocumentPatch(created.document,[{op:"update_message_link",messageLinkId:created.idMap.$message,patch:{title:"Renamed"}}]);
  assert.deepEqual(modified.updatedMessageLinkIds,[created.idMap.$message]);
  const removed=applyDocumentPatch(modified.document,[{op:"remove_message_link",messageLinkId:created.idMap.$message}]);
  assert.deepEqual(removed.deletedMessageLinkIds,[created.idMap.$message]);
  assert.equal(validateDocument(doc,{ops:[{op:"add_message_link",clientId:"$m",a:{nodeId:a.id,portId:"message"},b:{nodeId:b.id,portId:"message"}}]}).ok,true);
});

test("director three-way merge and undo preserve unrelated local message edits",()=>{
  const {doc,link}=fixture();doc.directorRevision=0;
  const host=structuredClone(doc);host.directorRevision=1;host.messageLinks![0].limits.maxHops=5;host.messageLinks![0].directorRevision=1;
  const local=structuredClone(doc);local.messageLinks![0].title="Local title";
  const batch:DirectorBatch={id:"batch",at:1,actorNodeId:"director",actorSessionId:"director",kind:"apply",turnKey:"turn",baseDocRevision:0,resultDirectorRevision:1,summary:"change",opsCount:1,
    createdNodeIds:[],updatedNodeIds:[],deletedNodeIds:[],createdEdgeIds:[],updatedEdgeIds:[],deletedEdgeIds:[],createdMessageLinkIds:[],updatedMessageLinkIds:[link.id],deletedMessageLinkIds:[],
    beforeNodes:doc.nodes,beforeEdges:doc.edges,afterNodes:host.nodes,afterEdges:host.edges,beforeMessageLinks:doc.messageLinks,afterMessageLinks:host.messageLinks,elementStatuses:{[link.id]:"applied"}};
  const merged=mergePendingDirectorBatches(local,host,[batch]);assert.equal(merged.messageLinks![0].title,"Local title");assert.equal(merged.messageLinks![0].limits.maxHops,5);
  const received=receiveDirectorBatches(local,host,[batch]);assert.equal(received.history.length,1);assert.equal(received.history[0].messageLinks![0].limits.maxHops,8);
  assert.equal(received.document.messageLinks![0].limits.maxHops,5);
});

function documentServiceFixture(doc:FlowspaceDocument) {
  const state=createHostState();state.doc=doc;
  const tables=new Map<string,Map<string,unknown>>();
  const domain={table(name:string){const values=tables.get(name)??new Map();tables.set(name,values);return {get:(id:string)=>values.get(id),entries:()=>values.entries(),keys:()=>values.keys(),put:async(id:string,value:unknown)=>{values.set(id,structuredClone(value))},delete:async(id:string)=>{values.delete(id)}}}};
  const service=new DocumentService({state,domain,ctx:{},arena:{},runtime:{},teams:{isLead:()=>false},teamAssets:{addImported:async()=>{},prepareImport:async()=>({missing:[],roleIds:new Map(),teamIds:new Map(),additions:{}})},workspaceFs:{trackWorktree(){}},publish(){},getScheduler:()=>({transact:async<T>(work:()=>Promise<T>)=>work(),interruptAllActive:async()=>{}}),getContainers:()=>({changes:()=>[]}),getDataFileWatch:()=>({sync:async()=>{}}),getReferences:()=>({invalidateFileFingerprints(){},pruneToolRestrictions(){},syncLiveReferenceVersions(){}})} as never);
  return {state,service,tables};
}

test("Host save, import and snapshot restore retain links while imports disable and replace identities",async t=>{
  const {doc,link}=fixture();doc.snapshots=[buildSnapshot(doc,null,"Saved")];
  const f=documentServiceFixture(doc);t.after(()=>f.service.dispose());
  const saved=await f.service.saveDocument(structuredClone(doc));assert.deepEqual(saved.messageLinks,[link]);
  const initialRevision=saved.docRevision??0;
  const changed=structuredClone(saved);changed.messageLinks![0].title="New title";
  const next=await f.service.saveDocument(changed);assert.ok((next.docRevision??0)>initialRevision);
  const restored=await f.service.restoreSnapshot({snapshotId:doc.snapshots[0].id});
  assert.deepEqual(restored.messageLinks,[link]);
  const imported=await f.service.importWorkflow({document:structuredClone(restored)});
  assert.equal(imported.kind,"imported");
  if(imported.kind==="imported"){
    assert.notEqual(imported.document.messageLinks![0].id,link.id);
    assert.equal(imported.document.messageLinks![0].enabled,false);
    assert.equal(imported.document.messageLinks![0].delivery.a.whenIdle,"hold");
  }
});

test("Host director revert removes only its message links and records an independent reversible batch",async()=>{
  const {doc,a,b}=fixture();doc.messageLinks=[];
  const actor=newControlAgentNode("director",800,0);doc.nodes.push(actor);
  const applied=applyDocumentPatch(doc,[{op:"add_message_link",clientId:"$m",a:{nodeId:a.id,portId:"message"},b:{nodeId:b.id,portId:"message"}}],{actorNodeId:actor.id,directorRevision:1});
  const state=createHostState();state.doc=applied.document;state.doc.directorRevision=1;
  const link=state.doc.messageLinks![0];
  const batch:DirectorBatch={id:"batch",at:1,actorNodeId:actor.id,actorSessionId:"session",kind:"apply",turnKey:"turn",baseDocRevision:0,resultDirectorRevision:1,summary:"Link",opsCount:1,
    createdNodeIds:[],updatedNodeIds:[],deletedNodeIds:[],createdEdgeIds:[],updatedEdgeIds:[],deletedEdgeIds:[],createdMessageLinkIds:[link.id],updatedMessageLinkIds:[],deletedMessageLinkIds:[],beforeNodes:doc.nodes,beforeEdges:doc.edges,afterNodes:state.doc.nodes,afterEdges:state.doc.edges,beforeMessageLinks:[],afterMessageLinks:[link],elementStatuses:{[link.id]:"applied"}};
  state.directorBatches.push(batch);
  const service=new DirectorService({state,ctx:{tools:{register:()=>()=>{}}},publish(){},saveDocument:async(next:FlowspaceDocument)=>next} as never);
  const result=await service.revertDirectorBatch("batch");
  assert.deepEqual(result.revertedIds,[link.id]);assert.deepEqual(state.doc.messageLinks,[]);
  assert.deepEqual(state.directorBatches.at(-1)?.deletedMessageLinkIds,[link.id]);
  service.dispose();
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
