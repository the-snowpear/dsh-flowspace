import { stripForPortableTemplate, stripEdgeForPortableTemplate } from "../core/nodeFields.ts";
import { dictionaryText } from "../core/nodes/portTemplates.ts";
import { builtinCatalogNodes, listPackManifests } from "../core/nodes/catalog.ts";
import { listDescriptors, subscribeDescriptors } from "../core/nodes/registry.ts";
import { checkGraph, portableGraphSchema } from "./storage.ts";
import type { FlowspaceDocument, GraphDiagnostic } from "../types.ts";
import type { CatalogResponse, PackManifest, LocalizedText, PackSummary, WidgetDecl } from "../sdk/index.ts";

/** Resolve only declared display fields. Code, config defaults, payloads and IDs remain data. */
export function localizedManifest(pack: PackManifest): PackManifest {
  const m = structuredClone(pack), c = m.contributes;
  const text = (value: LocalizedText) => dictionaryText(value, c.locales);
  const describe = (item: { title: LocalizedText; description?: LocalizedText }) => {
    item.title = text(item.title); if (item.description) item.description = text(item.description);
  };
  describe(m);
  for (const item of [...c.nodes ?? [], ...c.types ?? [], ...c.templates ?? [], ...c.commands ?? [], ...Object.values(m.connections ?? {})]) describe(item);
  for (const n of c.nodes ?? []) {
    for (const meta of Object.values(n.ui ?? {})) for (const key of ["label", "placeholder", "help"] as const) if (meta[key]) meta[key] = text(meta[key]!);
    for (const a of n.actions ?? []) { a.label = text(a.label); if (a.confirm) a.confirm = text(a.confirm); }
    for (const p of n.ports) if (p.kind === "fixed" && p.label) p.label = text(p.label);
    if (n.messagePort?.label) n.messagePort.label = text(n.messagePort.label);
    if (n.toolSchema) n.toolSchema.description = text(n.toolSchema.description);
  }
  return m;
}

export function portablePackTemplates(pack: PackManifest) {
  return (pack.contributes.templates ?? []).map(t => {
    const graph = portableGraphSchema.parse({ nodes: t.nodes, edges: t.edges, loopLimits: t.loopLimits });
    graph.nodes.forEach(stripForPortableTemplate); graph.edges.forEach(stripEdgeForPortableTemplate);
    checkGraph(graph, { mode: "edit" });
    return { ...t, nodes: graph.nodes, edges: graph.edges } as unknown as typeof t;
  });
}

/** Host-owned serializable catalog. Scanning/trust controls install implementations separately. */
export class HostCatalog {
  private currentRevision = Date.now();
  private queued = false;
  private disposed = false;
  private unsubscribe: () => void;
  private diagnosticCache?: { id: string; revision: number; diagnostics: GraphDiagnostic[] };
  private summaries = new Map<string, PackSummary>();
  private widgetEntries: CatalogResponse["widgets"] = {};

  constructor(private readonly changed: () => void) {
    this.unsubscribe = subscribeDescriptors(() => this.invalidate());
  }

  get revision(): number { return this.currentRevision; }

  invalidate(): void {
    this.currentRevision++;
    this.diagnosticCache = undefined;
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      if (!this.disposed) this.changed();
    });
  }

  updatePack(summary: PackSummary, widgets: Record<string, { html: string; surface: WidgetDecl["surface"] }> = {}): void {
    const currentWidgets = Object.fromEntries(Object.entries(this.widgetEntries).filter(([, widget]) => widget.packId === summary.id)
      .map(([key, { packId: _, ...widget }]) => [key.slice(summary.id.length + 1), widget]));
    if (JSON.stringify(this.summaries.get(summary.id)) === JSON.stringify(summary) && JSON.stringify(currentWidgets) === JSON.stringify(widgets)) return;
    this.summaries.set(summary.id, structuredClone(summary));
    this.removeWidgets(summary.id);
    for (const [id, widget] of Object.entries(widgets))
      this.widgetEntries[summary.id + "/" + id] = { packId: summary.id, ...widget };
    this.invalidate();
  }

  /** Process telemetry changes neither discovered declarations nor admitted widget bytes. */
  updatePackRuntime(id: string, runtimeStatus: NonNullable<PackSummary["runtimeStatus"]>, runtimeDetail?: string, circuitOpen = false): void {
    const current = this.summaries.get(id);
    if (!current) return;
    const trustState = circuitOpen ? "circuit_open" : current.trustState;
    if (current.runtimeStatus === runtimeStatus && current.runtimeDetail === runtimeDetail && current.trustState === trustState) return;
    this.summaries.set(id, { ...current, runtimeStatus, runtimeDetail, trustState });
    this.invalidate();
  }

  removePack(id: string): void {
    if (!this.summaries.delete(id)) return;
    this.removeWidgets(id);
    this.invalidate();
  }

  private removeWidgets(packId: string): void {
    for (const [key, widget] of Object.entries(this.widgetEntries))
      if (widget.packId === packId) delete this.widgetEntries[key];
  }

  diagnostics(document: FlowspaceDocument): GraphDiagnostic[] {
    const revision = document.docRevision ?? 0;
    if (!this.diagnosticCache || this.diagnosticCache.id !== document.id || this.diagnosticCache.revision !== revision) {
      this.diagnosticCache = { id: document.id, revision, diagnostics: checkGraph(document, { mode: "load" }) };
    }
    return structuredClone(this.diagnosticCache.diagnostics);
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
  }

  snapshot(): CatalogResponse {
    const manifests = listPackManifests().filter(pack => !this.summaries.has(pack.id) || this.summaries.get(pack.id)?.trustState === "trusted");
    return structuredClone({
      catalogRevision: this.currentRevision,
      packs: [...this.summaries.values()],
      nodes: [...builtinCatalogNodes(), ...listDescriptors().flatMap(descriptor =>
        !descriptor.flowType.startsWith("flowspace/") && descriptor.manifest ? [descriptor.manifest] : [])],
      types: manifests.flatMap(pack => pack.contributes.types ?? []),
      converters: manifests.flatMap(pack => pack.contributes.converters ?? []),
      widgets: this.widgetEntries,
      locales: Object.fromEntries(manifests.filter(p => p.contributes.locales).map(p => [p.id, p.contributes.locales!])),
      templates: manifests.flatMap(p => p.contributes.templates ?? []), commands: manifests.flatMap(p => p.contributes.commands ?? []),
    });
  }
}
