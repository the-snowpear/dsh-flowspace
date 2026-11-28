/** Pure view model for the node-pack management page; no React or bridge access. */
import type { CatalogResponse, CustomTypeDecl, ManifestNodeDecl, PackSummary, PortTemplate, TypeConverterDecl } from "../../sdk/index.ts";
import { localizedText } from "../../core/nodes/portTemplates.ts";

export type PackFilter = "all" | "enabled" | "attention" | "disabled";
export const packFilters: readonly PackFilter[] = ["all", "enabled", "attention", "disabled"];

/** Untrusted, changed, failed and tripped packs all need the user before they run again. */
export function packFilterOf(pack: Pick<PackSummary, "trustState">): Exclude<PackFilter, "all"> {
  if (pack.trustState === "trusted") return "enabled";
  if (pack.trustState === "disabled") return "disabled";
  return "attention";
}

export function packFilterCounts(packs: readonly PackSummary[]): Record<PackFilter, number> {
  const counts: Record<PackFilter, number> = { all: packs.length, enabled: 0, attention: 0, disabled: 0 };
  for (const pack of packs) counts[packFilterOf(pack)]++;
  return counts;
}

function belongsTo(id: string, packId: string): boolean {
  return id.startsWith(packId + "/");
}

export interface PackContributions {
  nodes: ManifestNodeDecl[];
  types: CustomTypeDecl[];
  converters: TypeConverterDecl[];
}

export function packContributions(catalog: Pick<CatalogResponse, "nodes" | "types" | "converters"> | undefined, packId: string): PackContributions {
  return {
    nodes: catalog?.nodes.filter(node => belongsTo(node.flowType, packId)) ?? [],
    types: catalog?.types.filter(type => belongsTo(type.id, packId)) ?? [],
    converters: catalog?.converters.filter(converter => belongsTo(converter.nodeFlowType, packId)) ?? [],
  };
}

/** Matches pack identity and text, plus the titles and flow types of the nodes it contributes. */
export function filterPacks(
  packs: readonly PackSummary[],
  catalog: Pick<CatalogResponse, "nodes"> | undefined,
  query: string,
  filter: PackFilter,
  locale: string,
): PackSummary[] {
  const match = query.trim().toLowerCase();
  return packs.filter(pack => {
    if (filter !== "all" && packFilterOf(pack) !== filter) return false;
    if (!match) return true;
    const nodeText = (catalog?.nodes ?? []).filter(node => belongsTo(node.flowType, pack.id))
      .flatMap(node => [node.flowType, localizedText(node.title, locale)]);
    return [pack.id, localizedText(pack.title, locale), pack.description && localizedText(pack.description, locale), ...nodeText]
      .filter(Boolean).join("\n").toLowerCase().includes(match);
  });
}

/** Keeps the current choice while it is visible, otherwise falls back to the first visible pack. */
export function selectedPackId(visible: readonly PackSummary[], selected: string | undefined): string | undefined {
  return visible.some(pack => pack.id === selected) ? selected : visible[0]?.id;
}

export interface PortLine {
  id: string;
  label: string;
  role: PortTemplate["role"];
  dataType: string;
  /** `each` ports repeat per config item, `grow` ports between min and max. */
  repeat?: { kind: "each"; field: string } | { kind: "grow"; min: number; max: number };
  conditional: boolean;
}

function portLine(port: PortTemplate, locale: string): PortLine {
  const conditional = !!port.when;
  if (port.kind === "fixed") {
    const dataType = port.typeCases?.length ? port.defaultDataType ?? port.dataType ?? "any" : port.dataType ?? "any";
    return { id: port.id, label: port.label ? localizedText(port.label, locale) : port.id, role: port.role, dataType, conditional };
  }
  if (port.kind === "each") {
    return { id: (port.idPrefix ?? port.field + ":") + "*", label: port.field, role: port.role, dataType: port.dataType,
      repeat: { kind: "each", field: port.field }, conditional };
  }
  return { id: port.prefix + "*", label: port.prefix, role: port.role, dataType: port.dataType,
    repeat: { kind: "grow", min: port.min, max: port.max }, conditional };
}

export function nodePortLines(node: Pick<ManifestNodeDecl, "ports">, locale: string): { inputs: PortLine[]; outputs: PortLine[] } {
  const lines = node.ports.map(port => ({ direction: port.direction, line: portLine(port, locale) }));
  return {
    inputs: lines.filter(item => item.direction === "in").map(item => item.line),
    outputs: lines.filter(item => item.direction === "out").map(item => item.line),
  };
}

/** Number of user-editable config properties declared by the node's JSON schema. */
export function configFieldCount(node: Pick<ManifestNodeDecl, "configSchema">): number {
  const properties = node.configSchema.properties;
  return properties && typeof properties === "object" && !Array.isArray(properties) ? Object.keys(properties).length : 0;
}
