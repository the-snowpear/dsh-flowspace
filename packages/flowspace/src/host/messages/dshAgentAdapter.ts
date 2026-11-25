import type { Context } from "@deepseek-ai/cordis";
import type { ContextFormed, UserMessage } from "@deepseek-ai/dsh-llm";
import type { SessionId } from "@deepseek-ai/dsh-session";
import type { MessageEndpointAdapter, MessageEnvelope, JsonValue } from "../../sdk/index.ts";
import type { FlowNode } from "../../types.ts";

declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap {
    "flowspace-message": { kind: "flowspace-message"; form: "relay"; messageId: string; linkId: string; fromNodeId: string; hop: number };
  }
}
function sessionOf(receipt?: JsonValue): string | undefined {
  return receipt && typeof receipt==='object'&&!Array.isArray(receipt)&&typeof receipt.sessionId==='string'?receipt.sessionId:undefined;
}

/** DSH is only an endpoint adapter: durable retries, grants and taint stay in MessageService. */
export class DshAgentAdapter implements MessageEndpointAdapter<FlowNode> {
  readonly kind="dsh-agent";
  constructor(private readonly ctx:Context,private readonly findNode:(id:string)=>FlowNode|undefined){}
  supports(node:FlowNode):boolean{return node.kind==='agent'}
  async status(node:FlowNode){const agent=node.sessionId?this.ctx.agents.get(node.sessionId as SessionId):undefined;return{
    availability: !agent?'offline' as const:agent.status==='running'?'busy' as const:'ready' as const,
    ...(node.sessionId?{sessionId:node.sessionId}:{}),
  };}
  async deliver(envelope:MessageEnvelope,context:Parameters<MessageEndpointAdapter<FlowNode>["deliver"]>[1]){
    context.signal.throwIfAborted();const node=this.findNode(context.node.id);const agent=node?.sessionId?this.ctx.agents.get(node.sessionId as SessionId):undefined;
    if(node?.sessionId!==context.node.sessionId)return{status:"deferred" as const,reason:"接收会话绑定已变化",retryAfterMs:1000};
    if(!agent)return{status:'deferred' as const,reason:'接收会话尚未绑定或未加载',retryAfterMs:1000};
    const receipt={sessionId:agent.id};const prior=await this.confirm(envelope,receipt);if(prior==='delivered')return{status:'accepted' as const,receipt};
    if(this.findNode(context.node.id)?.sessionId!==agent.id)return{status:"deferred" as const,reason:"接收会话绑定已变化",retryAfterMs:1000};
    if(this.queued(agent,envelope.id))return{status:'accepted' as const,receipt};
    const message:UserMessage={id:envelope.id as UserMessage["id"],role:'user',content:[{type:'text',text:context.rendered}],
      source:{kind:'flowspace-message',form:'relay',messageId:envelope.id,linkId:envelope.linkId,fromNodeId:envelope.from.nodeId,hop:envelope.hop}};
    if(agent.status==='running'){
      if(context.delivery.whenBusy==='hold')return{status:'deferred' as const,reason:'接收端设置忙时留存',retryAfterMs:1000};
      if(context.delivery.whenBusy==='next-turn')agent.followup(message);else agent.steer(message);
    }else if(context.delivery.whenIdle==='wake'&&context.allowWake)agent.followup(message);
    else return{status:'deferred' as const,reason:'接收端空闲，消息留存',retryAfterMs:1000};
    return{status:'accepted' as const,receipt};
  }
  private queued(agent:ReturnType<Context['agents']['get']>&{},id:string){return [...agent.inbox.nextTurn,...agent.inbox.nextStep].some(message=>message.id===id);}
  async confirm(envelope:MessageEnvelope,receipt?:JsonValue):Promise<'delivered'|'waiting'|'lost'>{
    const id=sessionOf(receipt)??this.findNode(envelope.to.nodeId)?.sessionId;if(!id)return'lost';
    const agent=this.ctx.agents.get(id as SessionId);if(agent&&this.queued(agent,envelope.id))return'waiting';
    try {
      using observed=await this.ctx.sessionQuery.observeSession(id as SessionId);
      if(observed.events.some(event=>event.type==='user/message'&&event.data.source.kind==='flowspace-message'&&event.data.source.messageId===envelope.id))return'delivered';
      const inbox:{'next-turn':Array<{id:string}>;'next-step':Array<{id:string}>}={'next-turn':[],'next-step':[]};
      for(const event of observed.events)if(event.type==='agent/inbox/spliced'){
        const splice=event.data;inbox[splice.target].splice(splice.start,splice.removedCount??0,...splice.inserted);
      }
      if([...inbox['next-turn'],...inbox['next-step']].some(message=>message.id===envelope.id))return'waiting';
      // A live loop can have claimed its inbox while awaiting prompt assembly; absence is not loss.
      return agent?.status==='running'?'waiting':'lost';
    }catch{return'waiting';}
  }
  async withdraw(envelope:MessageEnvelope,receipt?:JsonValue):Promise<boolean>{
    const id=sessionOf(receipt)??this.findNode(envelope.to.nodeId)?.sessionId;const agent=id?this.ctx.agents.get(id as SessionId):undefined;
    if(!agent)return false;return agent.inbox.remove(envelope.id as UserMessage["id"]);
  }
}
