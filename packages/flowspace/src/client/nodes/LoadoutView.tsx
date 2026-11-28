import { Select } from "../ui/Select.tsx";
import type { FlowspaceDocument, ReferenceEdge } from "../../types.ts";
import type { AgentReferenceSlot } from "../../sdk/index.ts";
import type { EdgePatch } from "../canvas/canvasTypes.ts";
import { Icon } from "../icons.tsx";
import { t } from "../i18n.ts";
import { editableAgentSlots, slotAccepts, slotEdges, slotIcons } from "../canvas/agentSlotLayout.ts";
import { FlowShell } from "./FlowShell.tsx";
import type { NodeViewProps } from "./types.ts";

export function LoadoutCompact({ node, doc }: NodeViewProps) {
  const count = doc.edges.filter(edge => edge.kind === "reference" && edge.target === node.id).length;
  return <span className="compact-overview-detail">{t("loadout_sources", { count })}</span>;
}
export function LoadoutFull(props: NodeViewProps) {
  const { node, doc } = props;
  return <FlowShell {...props} lead={<span>{t("loadout_hint")}</span>}>
    <div className="fs-loadout-summary">{editableAgentSlots.map(slot => {
      const edges = slotEdges(doc, node.id, slot).filter((edge): edge is ReferenceEdge => edge.kind === "reference");
      if (!edges.length) return null;
      return <div key={slot}><span><Icon name={slotIcons[slot]} />{t("agent_slot_" + slot)}</span>
        <small>{edges.map(edge => edge.slotLabel || doc.nodes.find(source => source.id === edge.source)?.title || edge.source).join(" · ")}</small></div>;
    })}</div>
  </FlowShell>;
}
export function LoadoutFields({ nodeId, doc, editEdge, disconnect }: {
  nodeId: string; doc: FlowspaceDocument; editEdge: (id: string, patch: EdgePatch) => void; disconnect: (id: string) => void;
}) {
  const nodes = new Map(doc.nodes.map(node => [node.id, node]));
  const incoming = editableAgentSlots.flatMap(slot => slotEdges(doc, nodeId, slot)
    .filter((edge): edge is ReferenceEdge => edge.kind === "reference")
    .map(edge => ({ edge, slot })));
  return <section className="fs-loadout-fields"><h3 className="field-label">{t("loadout_title")}</h3>
    <p className="inspector-description">{t("loadout_edit_hint")}</p>
    {!incoming.length && <p className="muted">{t("loadout_empty")}</p>}
    {incoming.map(({ edge, slot }) => {
      const source = nodes.get(edge.source); if (!source) return null;
      return <div className="fs-loadout-field" key={edge.id}><strong>{edge.slotLabel || source.title}</strong>
        <button type="button" className="text-button" onClick={() => disconnect(edge.id)}>{t("agent_slot_disconnect")}</button>
        <label><span className="field-label">{t("agent_slots_title")}</span><Select className="text-field select-field" value={slot}
          onChange={event => editEdge(edge.id, { slot: event.target.value as AgentReferenceSlot })}>
          {editableAgentSlots.filter(candidate => slotAccepts(source, candidate, edge.sourcePort)).map(candidate => <option key={candidate} value={candidate}>{t("agent_slot_" + candidate)}</option>)}
        </Select></label>
        <label><span className="field-label">{t("agent_slot_order")}</span><input className="text-field" type="number" step={1} value={edge.slotOrder ?? 0}
          onChange={event => { if (event.target.value && event.target.validity.valid) editEdge(edge.id, { slotOrder: event.target.valueAsNumber }); }} /></label>
      </div>;
    })}
  </section>;
}
