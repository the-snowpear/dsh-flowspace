import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { nativePromptSections } from "../src/host/promptPreview.ts";
import { AgentSlotService } from "../src/host/agentSlots.ts";
import { emptyDocument, newNode, newEdge } from "../src/core/document.ts";
import { snapshotWithContent } from "../src/core/nodes/input.ts";

const requireAgent=createRequire(import.meta.resolve("@deepseek-ai/dsh-agent"));
const { default:SystemPrompt,renderPrompt,renderContextSections }=await import(pathToFileURL(requireAgent.resolve("@deepseek-ai/dsh-system-prompt")).href);
const { createScope }=await import(pathToFileURL(requireAgent.resolve("@deepseek-ai/dsh-scope")).href);

test("preview uses native interpolation and exactly the next assembled sections without source reads",async t=>{
  const ctx=new Context();const plugin=ctx.plugin(SystemPrompt,{includeHarnessIdentity:false,personaPrefix:"Native {{who}}"});
  await new Promise(resolve=>setImmediate(resolve));const key={id:"preview-session"};const scope=createScope(ctx,key);const agent=Object.assign(key,{ctx:scope.ctx,model:{current:()=>undefined}}) as Agent;
  const prompt=agent.ctx.get("systemPrompt")!;prompt.variable("who",()=>"Persona");
  const doc=emptyDocument(),node={...newNode("agent",0,0),sessionId:agent.id},identity={...newNode("note",0,0),text:"Keep {{literal}}"},background={...newNode("note",0,0),text:"Context"};
  doc.nodes=[node,identity,background];doc.edges=[{...newEdge(identity.id,node.id,"reference"),slot:"identity"},{...newEdge(background.id,node.id,"reference"),slot:"context"}];
  let reads=0;const slots=new AgentSlotService({document:()=>doc,read:async source=>{reads++;return snapshotWithContent(source,{dataType:"text",value:source.text});},spill:async text=>text});
  t.after(async()=>{slots.dispose();await scope.dispose();await plugin.dispose();});
  await slots.beforeStep(node,agent,{turn:1,step:1});const before=reads;const info=await slots.preview(node,agent);
  const preview=await nativePromptSections(agent,info);const assembly=await prompt.assemble({scope:agent});
  assert.equal(preview.filter(section=>section.slot!=="context").map(section=>section.text).join("\n\n"),renderPrompt(assembly));
  assert.equal(preview.find(section=>section.slot==="context")?.text,renderContextSections(assembly)[0].text);
  assert.equal(reads,before);assert.match(preview[0].text,/Native Persona/);assert.match(preview.map(section=>section.text).join(""),/\{\{literal\}\}/);
});
