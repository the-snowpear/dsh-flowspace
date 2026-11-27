import { builtinCatalogNodes, listPackManifests } from "../core/nodes/catalog.ts";
import { listDescriptors, subscribeDescriptors } from "../core/nodes/registry.ts";
import { checkGraph } from "./storage.ts";
import type { FlowspaceDocument, GraphDiagnostic } from "../types.ts";
import type { CatalogResponse, PackSummary, WidgetDecl } from "../sdk/index.ts";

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
    const manifests = listPackManifests();
    return structuredClone({
      catalogRevision: this.currentRevision,
      packs: [...this.summaries.values()],
      nodes: [...builtinCatalogNodes(), ...listDescriptors().flatMap(descriptor =>
        !descriptor.flowType.startsWith("flowspace/") && descriptor.manifest ? [descriptor.manifest] : [])],
      types: manifests.flatMap(pack => pack.contributes.types ?? []),
      converters: manifests.flatMap(pack => pack.contributes.converters ?? []),
      widgets: this.widgetEntries,
    });
  }
}
