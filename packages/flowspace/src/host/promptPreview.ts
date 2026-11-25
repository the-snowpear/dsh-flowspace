import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { AgentPromptPreview } from "../types.ts";
import type { AgentSlotsPreview } from "./agentSlots.ts";

type Assembly = Awaited<ReturnType<Agent["ctx"]["systemPrompt"]["assemble"]>>;
type Renderers = {
  renderPrompt(assembly: Assembly): string;
  renderContextSections(assembly: Assembly): Array<{ name: string; text: string }>;
};
let renderers: Promise<Renderers> | undefined;
function nativeRenderers(): Promise<Renderers> {
  const require = createRequire(import.meta.resolve("@deepseek-ai/dsh-agent/package.json"));
  return renderers ??= import(pathToFileURL(require.resolve("@deepseek-ai/dsh-system-prompt")).href) as Promise<Renderers>;
}
export const estimatedTokens = (text: string): number => Math.ceil([...text].length / 3);

export async function nativePromptSections(agent: Agent, slots: AgentSlotsPreview): Promise<AgentPromptPreview["sections"]> {
  const prompt = agent.ctx.get("systemPrompt");
  if (!prompt) return [];
  const assembly = await prompt.assemble({ scope: agent, agent, modelSelection: agent.model.current() });
  const renderer = await nativeRenderers();
  const sections: AgentPromptPreview["sections"] = [];
  for (const section of assembly.sections) {
    const text = renderer.renderPrompt({ ...assembly, sections: [section] });
    if (!text) continue;
    const source = slots.sections.find(entry => entry.name === section.name);
    sections.push({ id: section.name, title: source?.title ?? section.name, text, tokens: estimatedTokens(text),
      ...(source ? { slot: source.slot, edgeId: source.edgeId } : {}) });
  }
  for (const context of renderer.renderContextSections(assembly)) {
    const source = slots.sections.find(entry => entry.name === context.name);
    sections.push({ id: context.name, title: source?.title ?? context.name, text: context.text, tokens: estimatedTokens(context.text),
      ...(source ? { slot: source.slot, edgeId: source.edgeId } : {}) });
  }
  for(const entry of slots.sections)if((entry.slot==="skill"||entry.slot==="check")&&!sections.some(section=>section.id===entry.id))
    sections.push({id:entry.id,title:entry.title,text:entry.text,slot:entry.slot,edgeId:entry.edgeId,tokens:estimatedTokens(entry.text)});
  return sections;
}
