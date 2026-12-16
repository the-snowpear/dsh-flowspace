import { customTypeOf, localizedText } from "../../core/nodes/catalog.ts";
import type { FlowEdge, FlowNode, FlowToken } from "../../types.ts";
import { connectionOutput, connectionPort } from "../../core/connect.ts";
import { isContainer } from "../../core/containers.ts";
import { getLanguage, t } from "../i18n.ts";
import { referencePorts, referencePortId, type PortSide } from "../canvas/nodeReferenceSlots.ts";
import { labelOf } from "./FlowShell.tsx";

export function referenceEndLabel(edge: FlowEdge, node: FlowNode | undefined, side: PortSide): string {
  if (edge.kind !== "reference" || node?.kind !== "flow") return "";
  const ports = referencePorts(node, side);
  const id = referencePortId(edge, node, side);
  const port = ports.length > 1 && ports.find(port => port.id === id);
  return port ? labelOf(port) : "";
}

export function edgeLabels(edge: FlowEdge, source?: FlowNode, target?: FlowNode, token?: FlowToken) {
  const output = source && target && connectionOutput(source, target, edge);
  const input = target && connectionPort(target, edge.kind, "in", edge.targetPort);
  const customType = output && customTypeOf(output.dataType);
  let type = customType ? localizedText(customType.title, getLanguage()) : output ? t("flow_data_" + output.dataType) : "";
  if (edge.kind === "continuation" && isContainer(target)) {
    // A wire into a note says how it writes in its own label.
    type = target?.kind === "note" ? "" : t(target?.kind === "board" ? `flow_delivery_${edge.delivery?.mode ?? "lines"}` : "flow_delivery_overwrite");
  } else if (edge.kind === "continuation" && source?.kind === "agent" &&
      (input?.dataType === "list" || input?.dataType === "record")) {
    type = t(input.dataType === "list" ? "flow_emit_list_label" : "flow_emit_record_label") +
      (edge.emitMode === "stream" ? ` · ${t("flow_emit_stream_label")}` : "");
  }
  if (output?.dataType === "list" && token && !token.skip) {
    if (token.source.content?.items) {
      type += `·${token.source.content.items.length}`;
    } else if (!token.source.content) {
      try {
        const items: unknown = JSON.parse(token.source.text);
        if (Array.isArray(items)) type += `·${items.length}`;
      } catch { /* Older text snapshots may not contain a list. */ }
    }
  }
  const flags: string[] = [];
  const logic = edge.kind === "continuation" ? edge.logic : undefined;
  if (edge.kind === "continuation" && logic) {
    if (logic.negate) flags.push(t("flow_edge_not"));
    if (logic.fromRound !== undefined) flags.push(t("flow_edge_round", { n: logic.fromRound }));
    if (logic.maxTimes !== undefined) flags.push(t("flow_edge_limit", { n: logic.maxTimes }));
    if (logic.delayMs) flags.push(t("flow_edge_delay", { seconds: logic.delayMs / 1000 }));
  }
  return { type, list: output?.dataType === "list" && !token?.skip && !isContainer(target) &&
      !(edge.kind === "continuation" && source?.kind === "agent"),
    conversion: edge.kind === "reference" && output && input && output.dataType !== input.dataType
    ? "→ " + t("flow_data_text") : "", flags: flags.join(" · ") };
}
