import type { CatalogResponse } from "../sdk/index.ts";
import type { FlowspaceDocument } from "../types.ts";
import { reconcileResolvedPorts, registerCatalog } from "../core/nodes/catalog.ts";
import { localizedText } from "../core/nodes/portTemplates.ts";
import { descriptorOf } from "../core/nodes/registry.ts";
import { getLanguage, t } from "./i18n.ts";
import { shareSnapshotValue } from "./sceneModel.ts";

/** Local generation for geometry and raster caches, independent of editable history. */
export let catalogVersion = 0;
export let packCommands: NonNullable<CatalogResponse["commands"]> = [];
export let packTemplates: NonNullable<CatalogResponse["templates"]> = [];
let catalogWidgets: CatalogResponse["widgets"] = {};
export function widgetOf(flowType: string | undefined, surface: "card" | "inspector") {
  const declaration = descriptorOf(flowType)?.manifest?.widget;
  if (!declaration || !flowType) return;
  const packId = flowType.split("/")[0];
  const asset = catalogWidgets[packId + "/" + declaration.id] ?? catalogWidgets[declaration.id];
  return asset?.packId === packId && (asset.surface === "both" || asset.surface === surface) ? { ...asset, ...declaration } : undefined;
}

export class ClientCatalog {
  private revision = -1;
  private generation = 0;
  private pending?: Promise<void>;
  private release?: () => void;
  private disposed = false;
  private readonly read: () => Promise<CatalogResponse>;

  // Plain field assignment: scripts/museum.ts loads this module through Node's strip-only TypeScript loader.
  constructor(read: () => Promise<CatalogResponse>) {
    this.read = read;
  }

  async synchronize(revision: number): Promise<void> {
    if (this.disposed || this.revision >= revision) return;
    if (this.pending) {
      await this.pending;
      return this.synchronize(revision);
    }
    const generation = this.generation;
    const task = this.read().then((catalog) => {
      if (this.disposed || generation !== this.generation) return;
      this.release?.();
      this.release = registerCatalog(catalog);
      packCommands = catalog.commands ?? []; packTemplates = catalog.templates ?? [];
      catalogWidgets = catalog.widgets;
      this.revision = catalog.catalogRevision;
      catalogVersion++;
    });
    this.pending = task;
    try {
      await task;
    } finally {
      if (this.pending === task) this.pending = undefined;
    }
  }

  /** A new Host can restart its revision counter while the client stays mounted. */
  invalidate(): void {
    this.generation++;
    this.revision = -1;
  }

  dispose(): void {
    this.disposed = true;
    this.generation++;
    if (this.release) {
      this.release();
      this.release = undefined;
      packCommands = []; packTemplates = [];
      catalogWidgets = {};
      catalogVersion++;
    }
  }
}

/** Reconciliation mutates flow nodes; clone those objects before touching undo history. */
export function hydrateCanvasPorts(document: FlowspaceDocument): FlowspaceDocument {
  const next = { ...document, nodes: document.nodes.map((node) => node.kind === "flow" ? { ...node } : node) };
  reconcileResolvedPorts(next);
  return shareSnapshotValue(document, next);
}

export function flowTitle(flowType: string | undefined): string {
  const descriptor = descriptorOf(flowType);
  return descriptor?.manifest ? localizedText(descriptor.manifest.title, getLanguage())
    : t(descriptor?.titleKey ?? "flow_view_missing");
}

export function flowDescription(flowType: string | undefined): string {
  const descriptor = descriptorOf(flowType);
  return descriptor?.manifest ? localizedText(descriptor.manifest.description ?? "", getLanguage())
    : descriptor ? t(descriptor.descKey) : t("flow_view_missing");
}
