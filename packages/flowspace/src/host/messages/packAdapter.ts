import type { MessageEndpointAdapter, MessageEnvelope, JsonObject, JsonValue, MessageLink, MessagePeer } from "../../sdk/index.ts";
import type { FlowNode } from "../../types.ts";
import type { PackService } from "../packs/packService.ts";
import { nodeFaces } from "../../core/nodes/policy.ts";
import { z } from "zod";
const response=z.discriminatedUnion("status",[
 z.object({status:z.literal("accepted")}),
 z.object({status:z.literal("deferred"),reason:z.string(),retryAfterMs:z.number().optional()}),
 z.object({status:z.literal("rejected"),reason:z.string()}),
]);
export class PackMessageAdapter implements MessageEndpointAdapter<FlowNode>{
 readonly kind="pack";
 constructor(private readonly packs:PackService,private readonly received?:(node:FlowNode,envelope:MessageEnvelope)=>void,private readonly finished?:(envelope:MessageEnvelope)=>void,private readonly peers?:(nodeId:string)=>Promise<MessagePeer[]>,private readonly log?:(error:unknown)=>void){}
 supports(node:FlowNode){return node.kind==='flow'&&nodeFaces(node).includes('message');}
 linksChanged(node:FlowNode,links:MessageLink[]):void{void (async()=>{await this.packs.syncMessageSession(node,links.length&&this.peers?await this.peers(node.id):[]);})().catch(error=>this.log?.(error));}
 async status(node:FlowNode){return{availability:this.packs.messageAvailability(node)};}
 async deliver(envelope:MessageEnvelope,context:Parameters<MessageEndpointAdapter<FlowNode>["deliver"]>[1]){
   this.received?.(context.node,envelope);
   try {
   const result=await this.packs.invokeFace(context.node,'message',JSON.parse(JSON.stringify({callId:envelope.id,envelope,nodeId:context.node.id})) as JsonObject,context.signal);
   const parsed=response.parse(result);
   return parsed.status==="accepted"?{...parsed,receipt:{processed:true}}:parsed;
   } finally { this.finished?.(envelope); }
 }
 // A stateless invocation cannot prove a crash-window acknowledgement. Keep it waiting for review.
 async confirm(_message:MessageEnvelope,receipt?:JsonValue):Promise<"delivered"|"waiting">{return receipt&&typeof receipt==="object"&&!Array.isArray(receipt)&&receipt.processed===true?"delivered":"waiting";}
}
