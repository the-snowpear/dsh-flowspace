import type { Context } from "@deepseek-ai/cordis";
import { z } from "zod";
import type { FlowspaceDocument } from "../../types.ts";
import type { MessageService } from "./messageService.ts";
import { jsonToolOutput, requestToolApproval, zodToolSchema } from "../toolPrimitives.ts";

export function registerMessageTools(ctx:Context,deps:{document():FlowspaceDocument;service:MessageService;isTainted(sessionId:string):boolean;hop(sessionId:string):number}):void{
 const endpoint=(sessionId:string)=>deps.document().nodes.find(node=>node.kind==='agent'&&node.sessionId===sessionId);
 const when=({agent}: {agent:{id:string}})=>{const node=endpoint(agent.id);return !!node&&!!deps.document().messageLinks?.some(link=>link.enabled&&(link.a.nodeId===node.id||link.b.nodeId===node.id));};
 ctx.tools.register({name:'message_peers',description:'List the connected message endpoints on this canvas.',parameters:zodToolSchema(z.strictObject({})),output:jsonToolOutput,
 execute:async(_args,exec)=>{const node=exec.agent&&endpoint(exec.agent.id);if(!node)throw new Error('当前会话未绑定画布消息端点');return await deps.service.peers(node.id) as never;}},{when});
 const schema=z.strictObject({to:z.string().min(1),text:z.string().min(1),replyTo:z.string().optional()});
 ctx.tools.register({name:'message_send',description:'Send through an explicitly connected persistent canvas messageLink across Agents. This is separate from native send_message, which is only for internal team collaboration. Returns delivery state immediately without waiting for a reply.',parameters:zodToolSchema(schema),output:jsonToolOutput,
 execute:async(input,exec)=>{const args=schema.parse(input),node=exec.agent&&endpoint(exec.agent.id);if(!node||!exec.agent)throw new Error('当前会话未绑定画布消息端点');
 const target=deps.document().nodes.find(node=>node.id===args.to);if(deps.isTainted(exec.agent.id)&&target?.kind!=='agent')await requestToolApproval(ctx,exec,'message_send','此会话含外部内容，允许向节点发送消息？');
 return await deps.service.send({nodeId:node.id,portId:'message'},{to:args.to,parts:[{type:'text',text:args.text}],...(args.replyTo?{replyTo:args.replyTo}:{}),clientMessageId:exec.callId},
 {hop:deps.hop(exec.agent.id),sourceSessionId:exec.agent.id}) as never;
 }},{when});
}
