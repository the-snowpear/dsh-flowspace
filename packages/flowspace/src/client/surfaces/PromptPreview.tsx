import { useEffect, useState } from "react";
import type { AgentPromptPreview, FlowNode } from "../../types.ts";
import type { CanvasBridge } from "../bridge.ts";
import { CanvasDialog } from "../CanvasDialog.tsx";
import { t } from "../i18n.ts";
import { isMessageSlot } from "../../core/agentSlots.ts";

export function PromptPreview({ node, bridge, onClose }: { node: FlowNode; bridge: CanvasBridge; onClose: () => void }) {
  const [preview, setPreview] = useState<AgentPromptPreview>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void bridge.agentPromptPreview({ nodeId: node.id }).then(value => { if (active) setPreview(value); },
      failure => { if (active) setError(failure instanceof Error ? failure.message : String(failure)); });
    return () => { active = false; };
  }, [bridge, node.id]);
  const groups = preview ? [...new Set(preview.sections.map(section => section.slot ?? "native"))] : [];
  return <CanvasDialog title={t("agent_prompt_preview")} description={node.title} variant="wide" onClose={onClose}>
    <div className="fs-prompt-preview">
      {error && <p role="alert" className="fs-human-error">{error}</p>}
      {!preview && !error && <p className="muted">{t("agent_prompt_loading")}</p>}
      {preview && <>
        <div className="fs-prompt-meta">
          <span>{t(preview.draft ? "agent_prompt_draft" : "agent_prompt_native")}</span>
          <span>{t("agent_slot_tokens", { count: preview.sections.reduce((sum, section) => sum + section.tokens, 0) })}</span>
          <span>{t("agent_slot_updates", { count: preview.contextUpdates })}</span>
        </div>
        {preview.draft && <p className="inspector-description">{t("agent_prompt_draft_hint")}</p>}
        {!!preview.warnings.length && <ul className="fs-prompt-warnings">{preview.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>}
        {groups.map(group => <section key={group} className="fs-prompt-group">
          <h3>{t(group === "native" ? "agent_prompt_native" : "agent_slot_" + group)}</h3>
          {group !== "native" && isMessageSlot(group) && <p className="inspector-description">{t("slot_timing_" + group)}</p>}
          {preview.sections.filter(section => (section.slot ?? "native") === group).map(section => <details key={section.id} open={group !== "native"}>
            <summary><span>{section.title}</span><small>{t("agent_slot_tokens", { count: section.tokens })}</small></summary>
            {section.edgeId && <p className="fs-prompt-source">{t("agent_prompt_from_wire")} <code>{section.edgeId}</code></p>}
            <pre>{section.text}</pre>
          </details>)}
        </section>)}
        {!preview.sections.length && <p className="muted">{t("agent_prompt_empty")}</p>}
        <p className="fs-prompt-footnote">{t("agent_prompt_estimate")}</p>
      </>}
    </div>
  </CanvasDialog>;
}
