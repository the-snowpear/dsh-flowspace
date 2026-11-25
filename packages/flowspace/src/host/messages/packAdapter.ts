import type { MessageEndpointAdapter, MessageEnvelope, JsonObject, JsonValue } from "../../sdk/index.ts";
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
 constructor(private readonly packs:PackService,private readonly received?:(node:FlowNode,envelope:MessageEnvelope)=>void,private readonly finished?:(envelope:MessageEnvelope)=>void){}
 supports(node:FlowNode){return node.kind==='flow'&&nodeFaces(node).includes('message');}
 async status(_node:FlowNode){return{availability:'ready' as const};}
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
