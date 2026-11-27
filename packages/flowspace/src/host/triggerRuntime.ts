import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { defineDomain, domainTable, type KvTable } from "@deepseek-ai/dsh-storage-domain";
import { z } from "zod";
import type { ContextSnapshot, FlowNode, FlowspaceDocument, FlowspaceRun, InvocationContext, JsonObject, TriggerStatus } from "../types.ts";
import type { JsonValue, NodeFace, NodePollResult, NodeTriggerEvent, NodeWebhookResult, TriggerDurableRecord, WebhookRequest } from "../sdk/index.ts";
import { isBuiltinTrigger, isCustomFlowNode, isTriggerNode, nodeFaces, triggerKind } from "../core/nodes/policy.ts";
import { checkAnswers, triggerConfig } from "../core/nodes/interactions.ts";
import { snapshotWithContent } from "../core/nodes/input.ts";
import { contentList } from "../core/content.ts";
import { triggerNext } from "./nodes/interactions.ts";
import { inheritTaint } from "../core/untrusted.ts";
import { KeyedSerialQueue } from "./serialQueue.ts";
import { flowContentSchema } from "./storage.ts";

export type TriggerInboxItem = TriggerDurableRecord["inbox"][number] & { manualValues?: JsonObject; invocation?: InvocationContext };
export interface TriggerRecord extends Omit<TriggerDurableRecord, "inbox"> {
  inbox: TriggerInboxItem[];
  deletedAt?: number; error?: string; pausedReason?: string;
  observed?: Record<string, string>; legacyMigrated?: boolean; skipped?: number;
}
export interface TriggerBootstrapped { id: string; bootstrappedAt: number; }
export interface WebhookEndpoint { id: string; token: string; createdAt: number; }
type Table<T> = Pick<KvTable<string, T>, "get" | "put" | "update" | "delete" | "entries">;
export interface TriggerTables { records: Table<TriggerRecord>; bootstrapped: Table<TriggerBootstrapped>; endpoints: Table<WebhookEndpoint>; }

const snapshot = z.object({ id: z.string(), kind: z.enum(["conclusion", "session", "fork", "text", "file"]), sourceNodeId: z.string(),
  sourceSessionId: z.string().optional(), seq: z.number().optional(), title: z.string(), text: z.string(), capturedAt: z.number(),
  version: z.string().optional(), taint: z.literal("untrusted").optional(), content: flowContentSchema.optional(),
  textSpill: z.object({locator:z.string(),preview:z.string(),bytes:z.number()}).optional(),
});
export const triggerRecordSchema: z.ZodType<TriggerRecord> = z.object({
  id:z.string(),flowType:z.string(),configHash:z.string(),cursor:z.json().optional(),gap:z.boolean().optional(),checkpointSeq:z.number().int().nonnegative(),
  day:z.string().optional(),hits:z.number().int().nonnegative(),missed:z.number().int().nonnegative(),lastAt:z.number().optional(),nextAt:z.number().optional(),
  inbox:z.array(z.object({eventId:z.string(),runId:z.string(),at:z.number(),summary:z.string(),source:snapshot,portOutputs:z.record(z.string(),snapshot).optional(),
    manualValues:z.record(z.string(),z.json()).optional(), invocation:z.union([z.object({kind:z.literal("human")}),z.object({kind:z.literal("agent"),
      actorNodeId:z.string(),actorSessionId:z.string(),actorRole:z.enum(["director","operator"]),trustTier:z.enum(["observe","collaborate","autonomous"]),
      turn:z.number().optional(),scopeKey:z.string().optional(),rootRunId:z.string().optional(),parentRunId:z.string().optional(),parentStepId:z.string().optional(),depth:z.number().optional(),idempotencyScopeKey:z.string().optional()})]).optional()})),
  dispatched:z.array(z.object({eventId:z.string(),runId:z.string(),dispatchedAt:z.number()})),samplePreview:snapshot.optional(),updatedAt:z.number(),
  deletedAt:z.number().optional(),error:z.string().optional(),pausedReason:z.string().optional(),
  observed:z.record(z.string(),z.string()).optional(),legacyMigrated:z.boolean().optional(),skipped:z.number().int().nonnegative().optional(),
});
export const flowspaceTriggersDomain = defineDomain({ name:"flowspace_triggers",version:1,layout:"per-record",invalidRecords:"backup-and-skip",tables:{
  trigger_records:domainTable(triggerRecordSchema),
  trigger_bootstrapped:domainTable(z.object({id:z.string(),bootstrappedAt:z.number()})),
  webhook_endpoints:domainTable(z.object({id:z.string(),token:z.string().regex(/^[a-f0-9]{64}$/),createdAt:z.number()})),
}});
const eventSchema=z.object({id:z.string().min(1),summary:z.string(),outputs:z.record(z.string(),z.json())});
const pollSchema=z.object({events:z.array(eventSchema),cursor:z.json().optional(),gap:z.boolean().optional()});
const webhookSchema=pollSchema.omit({cursor:true,gap:true}).extend({status:z.number().int().min(100).max(599).optional(),responseBody:z.string().optional()});
const DAY=86400_000, SOFT_LIMIT=200, HARD_LIMIT=300, BODY_LIMIT=1024*1024;
export const triggerRecordKey=(id:string)=>"trigger-"+createHash("sha256").update(id).digest("hex");
const configHash=(node:FlowNode)=>createHash("sha256").update(JSON.stringify([node.flowType,node.config??{}])).digest("hex");
const managed=(node:FlowNode)=>isTriggerNode(node)||isCustomFlowNode(node)&&nodeFaces(node).includes("sample");
export const triggerDay=(node:FlowNode,now:number)=>{
  const timeZone=isBuiltinTrigger(node)?triggerConfig.parse(node.config).timeZone:undefined;
  try{return new Intl.DateTimeFormat("sv-SE",{timeZone,year:"numeric",month:"2-digit",day:"2-digit"}).format(now);}
  catch{return new Intl.DateTimeFormat("sv-SE",{year:"numeric",month:"2-digit",day:"2-digit"}).format(now);}
};

export interface TriggerRuntimeDependencies {
  tables:TriggerTables;
  document():FlowspaceDocument;
  runs():readonly FlowspaceRun[];
  invoke(node:FlowNode,face:NodeFace,params:JsonObject,signal:AbortSignal):Promise<JsonValue>;
  packEvent(node:FlowNode,event:NodeTriggerEvent):Promise<{source:ContextSnapshot;portOutputs?:Record<string,ContextSnapshot>}>;
  /** Freeze over-4-KiB payloads through ContentSpills before this runtime writes the record. */
  freeze(source:ContextSnapshot,nodeId:string):Promise<ContextSnapshot>;
  dispatch(nodeId:string,item:TriggerInboxItem):Promise<FlowspaceRun>;
  cancelRun?(runId:string):Promise<void>;
  legacy?:Pick<Table<TriggerStatus>,"get"|"entries">;
  observe?(node:FlowNode):Promise<Record<string,string>|undefined>;
  changed():void;
  now?():number;
  log?(error:unknown):void;
}
export interface TriggerWebhookServer {
  register(route:{kind:"prefix";path:string;handler(req:IncomingMessage,res:ServerResponse):void|Promise<void>}):()=>void;
  getOrigin():string;
}

/** One durable inbox and timer for built-in and package trigger faces. */
export class TriggerRuntime {
  private readonly serial=new KeyedSerialQueue();
  private readonly controller=new AbortController();
  private readonly now:()=>number;
  private timer?:ReturnType<typeof setInterval>;
  private ticking?:Promise<void>;
  private readonly activeOperations=new Set<Promise<unknown>>();
  private disposed=false;
  private readonly startedAt:number;
  private readonly observedAtBoot=new Set<string>();
  constructor(private readonly deps:TriggerRuntimeDependencies){this.now=deps.now??Date.now;this.startedAt=this.now();}
  private queued<T>(id:string,action:()=>Promise<T>):Promise<T>{
    if(this.disposed)return Promise.reject(new Error("Trigger runtime disposed"));
    const work=this.serial.run(id,action);this.activeOperations.add(work);
    void work.finally(()=>this.activeOperations.delete(work)).catch(()=>{});return work;
  }
  private node(id:string){return this.deps.document().nodes.find(node=>node.id===id&&managed(node));}
  private record(id:string){const record=this.deps.tables.records.get(triggerRecordKey(id));return record&&structuredClone(record); }
  private async save(record:TriggerRecord){const key=triggerRecordKey(record.id);record.updatedAt=this.now();
    if(this.deps.tables.records.get(key))await this.deps.tables.records.update(key,()=>structuredClone(record));
    else await this.deps.tables.records.put(key,structuredClone(record));this.deps.changed();}
  private async ensure(node:FlowNode):Promise<TriggerRecord>{
    let record=this.record(node.id);const hash=configHash(node);
    if(!record){record={id:node.id,flowType:node.flowType!,configHash:hash,checkpointSeq:0,hits:0,missed:0,inbox:[],dispatched:[],updatedAt:this.now(),
      ...(this.deps.tables.bootstrapped.get(triggerRecordKey(node.id))?{gap:true}: {})};await this.save(record);}
    if(record.deletedAt!==undefined){delete record.deletedAt;await this.save(record);}
    if(record.cursor!==undefined)await this.bootstrap(record);
    if(record.configHash!==hash){record.configHash=hash;record.flowType=node.flowType!;delete record.cursor;delete record.observed;
      this.observedAtBoot.delete(node.id);record.nextAt=isBuiltinTrigger(node)?triggerNext(triggerConfig.parse(node.config),this.now()):this.now();await this.save(record);}
    if(!record.legacyMigrated){
      const legacy=this.deps.legacy?.get(node.id);
      if(legacy){
        record.hits+=legacy.hits;record.missed+=legacy.missed;
        record.lastAt=Math.max(record.lastAt??0,legacy.lastAt??0)||undefined;
        record.day??=legacy.day;record.nextAt??=legacy.nextAt;record.observed??=legacy.observed;
        for(const [index,source] of (legacy.queued??[]).entries()){
          const eventId=`legacy:${node.id}:${index}:${source.id}`;
          record.inbox.push({eventId,runId:randomUUID(),at:source.capturedAt,summary:source.text.slice(0,512),source:await this.deps.freeze(source,node.id)});
        }
      }
      record.legacyMigrated=true;await this.save(record);
    }
    return record;
  }
  private async bootstrap(record:TriggerRecord){const key=triggerRecordKey(record.id);if(!this.deps.tables.bootstrapped.get(key))
    await this.deps.tables.bootstrapped.put(key,{id:record.id,bootstrappedAt:this.now()});}
  list():TriggerStatus[]{return this.deps.document().nodes.filter(managed).map(node=>{const r=this.record(node.id);return{
    id:node.id,hits:r?.hits??0,missed:r?.missed??0,skipped:r?.skipped??0,queuedCount:r?.inbox.length??0,...(r?.nextAt!==undefined?{nextAt:r.nextAt}:{}),...(r?.lastAt!==undefined?{lastAt:r.lastAt}:{}),
    ...(r?.day?{day:r.day}:{}),...(r?.gap?{gap:true}:{}),...(r?.samplePreview?{samplePreview:r.samplePreview}:{}),...(r?.error?{error:r.error}:{}),...(r?.pausedReason?{pausedReason:r.pausedReason}:{})};});}
  async sync():Promise<void>{
    const present=new Set(this.deps.document().nodes.map(node=>node.id));
    const snapshots=new Set((this.deps.document().snapshots??[]).flatMap(snapshot=>snapshot.nodes.map(node=>node.id)));
    for(const node of this.deps.document().nodes.filter(managed))await this.queued(node.id,async()=>{await this.ensure(node)});
    for(const [,stored]of this.deps.tables.records.entries())if(!present.has(stored.id))await this.queued(stored.id,async()=>{
      const record=this.record(stored.id);if(!record)return;record.deletedAt??=this.now();
      if(this.now()-record.deletedAt>=7*DAY&&!snapshots.has(record.id)){const key=triggerRecordKey(record.id);await this.deps.tables.records.delete(key);await this.deps.tables.bootstrapped.delete(key);await this.deps.tables.endpoints.delete(key);this.deps.changed();}
      else if(stored.deletedAt===undefined)await this.save(record);
    });
  }
  async start():Promise<void>{await this.sync();await this.tick();this.timer=setInterval(()=>{void this.tick().catch(error=>this.deps.log?.(error))},1000);this.timer.unref();}
  tick():Promise<void>{if(this.disposed)return Promise.resolve();if(this.ticking)return this.ticking;
    this.ticking=this.runTick().finally(()=>{this.ticking=undefined});return this.ticking;}
  private async runTick(){await this.sync();await Promise.all(this.deps.document().nodes.filter(managed).map(node=>this.queued(node.id,async()=>{
    let record=await this.ensure(node);if(nodeFaces(node).includes("poll")&&node.trigger?.enabled&&node.participation!=="paused"&&node.participation!=="bypassed"&&
      record.inbox.length<SOFT_LIMIT&&(record.nextAt??0)<=this.now())record=await this.pollLocked(node,record);
    if(isBuiltinTrigger(node)&&node.trigger?.enabled&&node.participation!=="paused"&&node.participation!=="bypassed")await this.observeLocked(node,record);
    await this.dispatchLocked(node,record,false);
  })));}
  private async prepare(node:FlowNode,event:NodeTriggerEvent):Promise<TriggerInboxItem>{
    const packed=await this.deps.packEvent(node,event),taint={taint:"untrusted" as const};
    const source=await this.deps.freeze(inheritTaint(packed.source,taint),node.id);
    const outputs=packed.portOutputs&&Object.fromEntries(await Promise.all(Object.entries(packed.portOutputs).map(async([id,value])=>[id,await this.deps.freeze(inheritTaint(value,taint),node.id)])));
    return{eventId:event.id,runId:randomUUID(),at:this.now(),summary:event.summary,source,...(outputs?{portOutputs:outputs}:{})};
  }
  private busyPolicy(node:FlowNode){return node.trigger?.busy??this.deps.document().settings.triggerGuards?.busy??(triggerKind(node)==="clock"?"skip":"queue");}
  private resetDay(node:FlowNode,record:TriggerRecord){const day=triggerDay(node,this.now());if(record.day!==day){record.day=day;record.hits=0;}}
  private discard(record:TriggerRecord,items:TriggerInboxItem[]){
    record.missed+=items.length;record.skipped=(record.skipped??0)+items.length;
    record.dispatched.push(...items.map(item=>({eventId:item.eventId,runId:item.runId,dispatchedAt:this.now()})));
    record.dispatched=record.dispatched.filter(item=>this.now()-item.dispatchedAt<7*DAY).slice(-500);
  }
  private async appendItems(node:FlowNode,record:TriggerRecord,items:TriggerInboxItem[]){
    const known=new Set([...record.inbox,...record.dispatched].map(item=>item.eventId));
    const unique=items.filter(item=>{if(known.has(item.eventId))return false;known.add(item.eventId);return true});
    if(this.active(node.id)&&this.busyPolicy(node)==="skip"&&node.trigger?.enabled&&this.deps.document().settings.automaticTriggers)
      this.discard(record,unique);
    else record.inbox.push(...unique);
  }
  private async builtinItem(node:FlowNode,record:TriggerRecord,source:ContextSnapshot,eventId:string):Promise<void>{
    this.resetDay(node,record);
    const guards=this.deps.document().settings.triggerGuards;
    if(triggerKind(node)==="clock"&&(this.now()-(record.lastAt??0)<(node.trigger?.cooldownSec??guards?.cooldownSec??0)*1000||
        record.hits>=(node.trigger?.dailyLimit??guards?.dailyLimit??Infinity))){record.missed++;return;}
    if(record.inbox.length>=HARD_LIMIT)throw new Error("触发器收件箱已满");
    await this.appendItems(node,record,[{eventId,runId:randomUUID(),at:this.now(),summary:source.text.slice(0,512),source:await this.deps.freeze(source,node.id)}]);
    record.checkpointSeq++;
  }
  private async observeLocked(node:FlowNode,record:TriggerRecord):Promise<void>{
    const config=triggerConfig.parse(node.config),now=this.now();
    if(config.mode==="launchpad"||config.mode==="variable")return;
    record.nextAt??=triggerNext(config,now);
    const scheduled=record.nextAt;
    if(scheduled!==undefined&&scheduled<=now){
      let next=scheduled;
      if(config.mode==="interval"){
        const missed=Math.floor((now-scheduled)/(config.intervalSec*1000));record.missed+=missed;next=scheduled+(missed+1)*config.intervalSec*1000;
      }else{let guard=0;for(;;){const occurrence=triggerNext(config,next);if(occurrence===undefined||occurrence<=next||occurrence>now||++guard>10000){next=occurrence&&occurrence>next?occurrence:0;break;}next=occurrence;record.missed++;}}
      record.nextAt=next||undefined;
      if(!this.deps.document().settings.automaticTriggers||scheduled<this.startedAt)record.missed++;
      else await this.builtinItem(node,record,snapshotWithContent(node,{dataType:"text",value:new Date(scheduled).toISOString()}),`clock:${scheduled}`);
    }
    const observed=await this.deps.observe?.(node),baseline=this.observedAtBoot.has(node.id);
    if(observed)this.observedAtBoot.add(node.id);
    if(observed&&JSON.stringify(observed)!==JSON.stringify(record.observed)){
      const before=record.observed;record.observed=observed;
      if(before){const diff=[...new Set([...Object.keys(observed),...Object.keys(before)])].filter(key=>observed[key]!==before[key]);
        const entered=diff.filter(key=>observed[key]!==undefined);
        if(baseline&&this.deps.document().settings.automaticTriggers&&(config.mode!=="container"||entered.length)){
          const source=snapshotWithContent(node,config.mode==="file"?contentList(diff):{dataType:"text",value:JSON.stringify(config.mode==="container"?Object.fromEntries(entered.map(key=>[key,observed[key]])):observed)});
          await this.builtinItem(node,record,source,`observed:${record.checkpointSeq}:${createHash("sha256").update(JSON.stringify(observed)).digest("hex")}`);
        }else if(diff.length)record.missed++;
      }
    }
    await this.save(record);
  }
  /** Out-of-run writes only reach explicitly configured variable triggers. */
  async variableChanged(nodeId:string,source:ContextSnapshot,writeId:string):Promise<void>{
    for(const node of this.deps.document().nodes.filter(node=>isBuiltinTrigger(node)&&(node.config?.mode==="variable" || node.config?.mode==="container"&&node.config.sourceNodeId===nodeId)&&
      (!node.config.sourceNodeId||node.config.sourceNodeId===nodeId))){
      try{await this.queued(node.id,async()=>{
        if(!node.trigger?.enabled||node.participation==="paused"||node.participation==="bypassed")return;
        const record=await this.ensure(node);
        await this.builtinItem(node,record,source,`variable:${nodeId}:${writeId}`);await this.save(record);
        await this.dispatchLocked(node,record,false);
      });}catch(error){this.deps.log?.(error);}
    }
  }
  inbox(nodeId:string):TriggerInboxItem[]{return structuredClone(this.record(nodeId)?.inbox??[]);}
  async launch(nodeId:string,values:JsonObject={},invocation?:InvocationContext):Promise<FlowspaceRun>{
    return this.queued(nodeId,async()=>{
      const node=this.node(nodeId);if(!node||!nodeFaces(node).includes("manual"))throw new Error("此触发器不提供手动启动");
      if(node.participation==="paused"||node.participation==="bypassed")throw new Error("手动触发器已暂停或旁路");
      const record=await this.ensure(node),config=isBuiltinTrigger(node)?triggerConfig.parse(node.config):undefined;
      const answer=config?checkAnswers(config.fields,values):values;
      const source=snapshotWithContent(node,config&&!config.fields.length?{dataType:"text",value:node.title}:{dataType:"record",value:answer});
      const item:TriggerInboxItem={eventId:randomUUID(),runId:randomUUID(),at:this.now(),summary:node.title,
        source:await this.deps.freeze(source,nodeId),...(config?{}:{manualValues:answer}),...(invocation?{invocation}:{})};
      record.inbox.push(item);await this.save(record);
      const run=await this.dispatchLocked(node,record,true,item.eventId);
      if(!run)throw new Error(record.error??record.pausedReason??"触发器当前忙，启动已按策略处理");
      return run;
    });
  }
  private async appendPage(node:FlowNode,record:TriggerRecord,events:NodeTriggerEvent[],cursor?:JsonValue,gap?:boolean):Promise<TriggerRecord>{
    const known=new Set([...record.inbox.map(item=>item.eventId),...record.dispatched.map(item=>item.eventId)]);
    const unique=events.filter(event=>{if(known.has(event.id))return false;known.add(event.id);return true});
    if(record.inbox.length+unique.length>HARD_LIMIT)throw new Error("触发器单页超过300条收件箱硬上限，游标未推进");
    const items=await Promise.all(unique.map(event=>this.prepare(node,event)));
    this.controller.signal.throwIfAborted();
    await this.appendItems(node,record,items);if(cursor!==undefined)record.cursor=cursor;if(gap)record.gap=true;
    record.checkpointSeq++;delete record.error;await this.save(record);if(cursor!==undefined)await this.bootstrap(record);return record;
  }
  private async pollLocked(node:FlowNode,record:TriggerRecord):Promise<TriggerRecord>{
    const startHash=record.configHash;
    const before=structuredClone(record);
    try{const result=pollSchema.parse(await this.deps.invoke(structuredClone(node),"poll",{callId:randomUUID(),config:node.config??{},...(record.cursor!==undefined?{cursor:record.cursor}:{})},this.controller.signal)) as NodePollResult;
      const live=this.node(node.id);if(!live||configHash(live)!==startHash)return record;
      record.nextAt=this.now()+(node.trigger?.intervalSec??60)*1000;
      return await this.appendPage(node,record,result.events,result.cursor,result.gap);
    }catch(error){const failed=this.record(node.id)??before;failed.error=error instanceof Error?error.message:String(error);failed.nextAt=this.now()+(node.trigger?.intervalSec??60)*1000;await this.save(failed);return failed;}
  }
  async poll(nodeId:string):Promise<void>{await this.queued(nodeId,async()=>{const node=this.node(nodeId);if(!node||!nodeFaces(node).includes("poll"))throw new Error("节点不支持轮询");
    const record=await this.ensure(node);if(record.inbox.length>=SOFT_LIMIT)return;await this.pollLocked(node,record);});}
  async sample(nodeId:string):Promise<ContextSnapshot|null>{return this.queued(nodeId,async()=>{
    const node=this.deps.document().nodes.find(node=>node.id===nodeId&&isCustomFlowNode(node));if(!node||!nodeFaces(node).includes("sample"))throw new Error("节点不支持试拉");
    const raw=await this.deps.invoke(structuredClone(node),"sample",{callId:randomUUID(),config:node.config??{}},this.controller.signal);
    if(raw===null)return null;const event=eventSchema.parse(raw) as NodeTriggerEvent;const item=await this.prepare(node,event);
    const record=await this.ensure(node);record.samplePreview=item.source;await this.save(record);return structuredClone(item.source);
  });}
  private active(nodeId:string){return this.deps.runs().findLast(run=>run.triggerId===nodeId&&["running","waiting","paused"].includes(run.state));}
  private async dispatchLocked(node:FlowNode,record:TriggerRecord,force:boolean,onlyEventId?:string):Promise<FlowspaceRun|undefined>{
    let result:FlowspaceRun|undefined;
    while(record.inbox.length){
      const index=onlyEventId?record.inbox.findIndex(item=>item.eventId===onlyEventId):0;
      if(index<0)return result;
      const item=record.inbox[index],existing=this.deps.runs().find(run=>run.id===item.runId);
      if(!existing){
        const live=this.node(node.id);if(!live)return result;node=live;
        this.resetDay(node,record);
        const defaults=this.deps.document().settings.triggerGuards;
        let reason:string|undefined;
        if(!force){
          if(!node.trigger?.enabled||this.deps.document().settings.automaticTriggers!==true)reason="自动触发总闸或节点已关闭，事件保留在收件箱";
          else if(node.participation==="paused"||node.participation==="bypassed")reason="节点已暂停或旁路";
        }
        const active=this.active(node.id),busy=this.busyPolicy(node);
        if(!reason&&active&&busy==="skip"){
          record.inbox.splice(index,1);this.discard(record,[item]);delete record.pausedReason;await this.save(record);
          if(onlyEventId)return;continue;
        }
        if(!reason&&!force){
          if(this.now()-(record.lastAt??0)<(node.trigger?.cooldownSec??defaults?.cooldownSec??0)*1000)reason="等待冷却时间";
          else if(record.hits>=(node.trigger?.dailyLimit??defaults?.dailyLimit??Infinity))reason="已达每日运行上限";
        }
        if(!reason&&active&&busy==="interrupt"&&this.deps.cancelRun)await this.deps.cancelRun(active.id);
        else if(!reason&&active)reason="下游运行忙，事件保留在收件箱";
        if(reason){if(record.pausedReason!==reason){record.pausedReason=reason;await this.save(record);}return result;}
      }
      try{result=await this.deps.dispatch(node.id,structuredClone(item));}
      catch(error){record.error=error instanceof Error?error.message:String(error);await this.save(record);if(onlyEventId)throw error;return result;}
      record.inbox.splice(index,1);record.dispatched.push({eventId:item.eventId,runId:item.runId,dispatchedAt:this.now()});
      record.dispatched=record.dispatched.filter(item=>this.now()-item.dispatchedAt<7*DAY).slice(-500);
      record.hits++;record.lastAt=this.now();delete record.pausedReason;delete record.error;await this.save(record);
      if(!force||onlyEventId)break;
    }
    return result;
  }
  async launchPending(nodeId:string,invocation?:InvocationContext):Promise<FlowspaceRun>{
    return this.queued(nodeId,async()=>{
      const node=this.node(nodeId);if(!node)throw new Error("触发器已移除");
      const record=await this.ensure(node),item=record.inbox[0];if(!item)throw new Error("触发器收件箱为空");
      if(invocation)item.invocation=invocation;
      await this.save(record);
      const run=await this.dispatchLocked(node,record,true,item.eventId);
      if(!run)throw new Error(record.pausedReason??"触发器忙，事件已按策略处理");
      return run;
    });
  }
  async drain(nodeId:string):Promise<void>{await this.queued(nodeId,async()=>{const node=this.node(nodeId);if(!node)throw new Error("触发器已移除");await this.dispatchLocked(node,await this.ensure(node),true);});}
  async skip(nodeId:string):Promise<void>{await this.queued(nodeId,async()=>{const node=this.node(nodeId);if(!node)throw new Error("触发器已移除");const record=await this.ensure(node);
    record.dispatched.push(...record.inbox.map(item=>({eventId:item.eventId,runId:item.runId,dispatchedAt:this.now()})));record.dispatched=record.dispatched.slice(-500);record.missed+=record.inbox.length;record.skipped=(record.skipped??0)+record.inbox.length;record.inbox=[];delete record.pausedReason;await this.save(record);});}
  async ensureWebhook(nodeId:string,origin:string,rotate=false):Promise<{url:string;token:string}>{return this.queued(nodeId,async()=>{
    const node=this.node(nodeId);if(!node||!nodeFaces(node).includes("webhook"))throw new Error("节点不支持Webhook");
    const key=triggerRecordKey(nodeId);let endpoint=this.deps.tables.endpoints.get(key);
    if(!endpoint||rotate){endpoint={id:nodeId,token:randomBytes(32).toString("hex"),createdAt:this.now()};await this.deps.tables.endpoints.put(key,endpoint);}
    return{url:new URL("/api/flowspace/webhooks/"+endpoint.token,origin).href,token:endpoint.token};
  });}
  async webhook(token:string,request:WebhookRequest):Promise<{status:number;headers?:Record<string,string>;body:string}>{
    if(Buffer.byteLength(request.rawBodyBase64,"base64")>BODY_LIMIT)return{status:413,body:"Webhook body too large"};
    const endpoint=[...this.deps.tables.endpoints.entries()].map(([,entry])=>entry).find(entry=>entry.token.length===token.length&&timingSafeEqual(Buffer.from(entry.token),Buffer.from(token)));
    if(!endpoint)return{status:404,body:"Webhook not found"};
    return this.queued(endpoint.id,async()=>{const node=this.node(endpoint.id);if(!node?.trigger?.enabled||!nodeFaces(node).includes("webhook"))return{status:404,body:"Webhook not found"};
      const record=await this.ensure(node);if(record.inbox.length>=SOFT_LIMIT)return{status:503,headers:{"Retry-After":"30"},body:"Trigger inbox full"};
      try{const raw=await this.deps.invoke(structuredClone(node),"webhook",{callId:randomUUID(),config:node.config??{},request:request as unknown as JsonObject},this.controller.signal);
        const result=webhookSchema.parse(raw) as NodeWebhookResult;
        if(result.status&&result.status>=400)return{status:result.status,body:result.responseBody??"Webhook rejected"};
        const live=this.node(node.id);if(!live||!live.trigger?.enabled||configHash(live)!==record.configHash)return{status:409,body:"Trigger configuration changed"};
        await this.appendPage(node,record,result.events);return{status:202,body:result.responseBody??"Accepted"};
      }catch(error){return{status:503,headers:{"Retry-After":"30"},body:error instanceof Error?error.message:String(error)};}
    });
  }
  mountWebhookRoute(server:TriggerWebhookServer):()=>void{return server.register({kind:"prefix",path:"/api/flowspace/webhooks",handler:async(req,res)=>{
    const url=new URL(req.url??"/",server.getOrigin()),token=url.pathname.split("/").at(-1)??"";
    if(!/^[a-f0-9]{64}$/.test(token)){res.statusCode=404;res.end("Webhook not found");return;}
    if(Number(req.headers["content-length"]??0)>BODY_LIMIT){res.statusCode=413;res.end("Webhook body too large");return;}
    const chunks:Buffer[]=[];let bytes=0;
    for await(const chunk of req){const buffer=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);bytes+=buffer.length;if(bytes>BODY_LIMIT){res.statusCode=413;res.end("Webhook body too large");return;}chunks.push(buffer);}
    const headers=Object.fromEntries(Object.entries(req.headers).flatMap(([name,value])=>value===undefined?[]:[[name,Array.isArray(value)?value.join(","):value]]));
    const result=await this.webhook(token,{method:req.method??"POST",headers,query:Object.fromEntries(url.searchParams),rawBodyBase64:Buffer.concat(chunks).toString("base64")});
    res.statusCode=result.status;for(const[name,value]of Object.entries(result.headers??{}))res.setHeader(name,value);res.end(result.body);
  }});}
  async dispose():Promise<void>{this.disposed=true;clearInterval(this.timer);this.controller.abort(new Error("Trigger runtime disposed"));await Promise.allSettled([this.ticking,...this.activeOperations]);}
}
