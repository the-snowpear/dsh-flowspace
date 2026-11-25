import type { ReactNode } from "react";
import type { GraphDiagnostic } from "../../sdk/index.ts";
import { t } from "../i18n.ts";

export function GraphDiagnostics({ diagnostics, edge = false, children }: {
  diagnostics?: readonly GraphDiagnostic[];
  edge?: boolean;
  children?: ReactNode;
}) {
  if (!diagnostics?.length) return null;
  return <section className="fs-graph-diagnostics" role="status">
    <strong>{t(edge ? "flow_graph_disconnected" : "flow_graph_repair")}</strong>
    <ul>{diagnostics.map((diagnostic, index) => <li key={diagnostic.code + ":" + index}>{diagnostic.message}</li>)}</ul>
    <p>{t(edge ? "flow_graph_reconnect_hint" : "flow_graph_config_hint")}</p>
    {children && <div className="fs-graph-diagnostic-actions">{children}</div>}
  </section>;
}
