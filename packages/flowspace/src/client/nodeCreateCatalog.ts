import type { FlowEdge, FlowNode, FlowspaceDocument, NodeKind, WorkflowTemplate } from "../types.ts";
import { emptyDocument, newFlowNode, newNode } from "../core/document.ts";
import { isOperation } from "../core/nodes/operations.ts";
import { listDescriptors, descriptorOf } from "../core/nodes/registry.ts";
import { localizedText } from "../core/nodes/portTemplates.ts";
import { getLanguage, tFor, type Locale } from "./i18n.ts";
import { allTemplates } from "./templates.ts";
import { canCreateWire } from "./wireCompatibility.ts";

export type QuickCreateCategory = "all" | "nodes" | "logic" | "data" | "tools" | "blueprints";

export interface WireDropContext {
  portKind: FlowEdge["kind"];
  direction: "out" | "in";
  portId?: string;
  sourceItemKey?: string;
  nodeIds?: string[];
  sourceNode?: FlowNode;
  targetNode?: FlowNode;
  worldPoint?: { x: number; y: number };
}

export type QuickCreateSelection =
  | { action: "create-fanout" }
  | {
      action: "create-node";
      nodeKind: NodeKind;
      flowType?: string;
      nodePatch?: Partial<FlowNode>;
      edgePatch?: Partial<FlowEdge>;
    }
  | {
      action: "create-display";
      fixed: boolean;
    }
  | {
      action: "instantiate-template";
      template: WorkflowTemplate;
      edgePatch?: Partial<FlowEdge>;
    }
  | {
      action: "existing-session";
    }
  | {
      action: "create-team";
    };

export interface QuickCreateEntry {
  id: string;
  label: string;
  description?: string;
  icon: string;
  category: Exclude<QuickCreateCategory, "all">;
  badge?: string;
  keywords: string[];
  selection: QuickCreateSelection;
}

type CatalogEntrySeed = Omit<QuickCreateEntry, "keywords"> & { keywords?: string[] };

export const nodeCreateCategories = ["nodes", "logic", "data", "tools", "blueprints"] as const;
export const nodeCreateCategoryKeys: Record<QuickCreateCategory, string> = {
  all: "catAll", nodes: "catNodes", logic: "flow_qc_logic", data: "flow_qc_data", tools: "catTools", blueprints: "catBlueprints",
};

/** Single ordered source for the toolbar, command palette and contextual canvas creation. */
export function nodeCreateCatalog(doc: FlowspaceDocument, locale: Locale = getLanguage(), allowExistingSession = true, includeWireOnly = false): QuickCreateEntry[] {
  const translate = (key: string, values?: Record<string, string | number>) => tFor(locale, key, values);
  const flowEntries: CatalogEntrySeed[] = listDescriptors().filter(descriptor => descriptor.quickCreate.canvas ||
    (includeWireOnly && (descriptor.quickCreate.afterContinuationOut || descriptor.quickCreate.afterReferenceOut))).map(descriptor => ({
    id: descriptor.flowType,
    label: descriptor.manifest ? localizedText(descriptor.manifest.title, locale) : translate(descriptor.titleKey),
    description: descriptor.manifest ? localizedText(descriptor.manifest.description ?? "", locale) : translate(descriptor.descKey),
    icon: descriptor.icon,
    category: descriptor.family === "logic" || descriptor.family === "data" ? descriptor.family : descriptor.family === "exec" ? "tools" : "nodes",
    keywords: [descriptor.flowType, descriptor.family, descriptor.titleKey, descriptor.descKey],
    selection: descriptor.flowType === "flowspace/fanout" ? { action: "create-fanout" }
      : { action: "create-node", nodeKind: "flow", flowType: descriptor.flowType },
  }));
  const basic = (id: string, nodeKind: NodeKind, label: string, icon: string, description?: string): CatalogEntrySeed => ({
    id, label: translate(label), description: description ? translate(description) : undefined, icon,
    category: id.startsWith("tool-") ? "tools" : "nodes", selection: { action: "create-node", nodeKind },
  });
  const control = (role: "director" | "operator"): CatalogEntrySeed => ({
    id: `node-${role}`, label: translate(`ctrl_new_${role}`), description: translate("ctrl_health"),
    icon: role === "director" ? "lead" : "agent", category: "nodes", badge: translate("ctrl_collaborate"),
    selection: { action: "create-node", nodeKind: "agent", nodePatch: {
      title: translate(`control_${role}`), customTitle: false, canvasRole: role, trustTier: "collaborate",
      ...(role === "director" ? { color: "violet", participation: "manual", nativeTrigger: "disabled", tab: "conversation" }
        : { color: "teal", participation: "global", nativeTrigger: "inherit", canvasToolsOnly: false }),
    } },
  });
  const list: CatalogEntrySeed[] = [
    basic("node-agent", "agent", "newAgent", "agent", "taskPlaceholder"),
    control("director"), control("operator"),
    { id: "node-team", label: translate("newTeam"), icon: "team", category: "nodes", selection: { action: "create-team" } },
    basic("node-role", "role", "newRole", "person", "newRoleDesc"),
    { id: "node-plan-agent", label: `${translate("newAgent")} · ${translate("planMode")}`, description: translate("qcUpstreamPlanAgentDesc"),
      icon: "bolt", category: "nodes", badge: translate("badgePlan"),
      selection: { action: "create-node", nodeKind: "agent", nodePatch: { planMode: true, roleLabel: "implementation" } } },
    ...(allowExistingSession ? [{ id: "node-existing", label: translate("existingSession"), icon: "chat", category: "nodes" as const,
      selection: { action: "existing-session" as const } }] : []),
    basic("node-note", "note", "newNote", "note", "notePlaceholder"),
    basic("node-board", "board", "newBoard", "board"),
    basic("node-file", "file", "newFile", "file", "filesDescription"),
    basic("node-display", "display", "newDisplay", "quote"),
    basic("tool-git", "git", "newGit", "git"),
    basic("tool-changes", "changes", "newChanges", "diff", "noChangesYet"),
    basic("tool-terminal", "terminal", "newTerminal", "term"),
  ];

  list.push(...flowEntries);
  for (const template of allTemplates(doc, locale)) {
    list.push({ id: `tpl-${template.id}`, label: template.builtin ? translate(template.title) : template.title,
      description: template.builtin ? translate(template.description) : template.description, icon: "canvas", category: "blueprints",
      badge: translate("nodesCount", { count: template.nodes.length }), keywords: [template.id, "template", "blueprint", "workflow", "模板", "蓝图"],
      selection: { action: "instantiate-template", template } });
  }
  return list.map(entry => ({ ...entry, keywords: entry.keywords ?? [entry.id,
    ...(entry.selection.action === "create-node" ? [entry.selection.nodeKind, entry.selection.nodePatch?.canvasRole ?? ""] : [entry.selection.action])] }));
}

/** Search uses the same whitespace-token semantics in every entry point. */
export function matchesCreateQuery(entry: { id?: string; label: string; description?: string; detail?: string; section?: string; keywords?: readonly string[]; badge?: string }, query: string): boolean {
  const text = [entry.id, entry.label, entry.description, entry.detail, entry.section, entry.badge, ...entry.keywords ?? []].join(" ").toLowerCase();
  return query.trim().toLowerCase().split(/\s+/).every(token => text.includes(token));
}

/** Context variants retain the base entry metadata and creation contract. */
export function wireCreateEntries(catalog: readonly QuickCreateEntry[], wire: WireDropContext, locale: Locale = getLanguage()): QuickCreateEntry[] {
  const translate = (key: string, values?: Record<string, string | number>) => tFor(locale, key, values);
  const byId = new Map(catalog.map(entry => [entry.id, entry]));
  const nodeVariant = (baseId: string, id: string, edgePatch: Partial<FlowEdge>, options: Partial<Omit<QuickCreateEntry, "selection">> & { nodePatch?: Partial<FlowNode> } = {}): QuickCreateEntry => {
    const base = byId.get(baseId)!;
    if (base.selection.action !== "create-node") throw new Error(`Expected a node creation entry: ${baseId}`);
    const { nodePatch, ...metadata } = options;
    return { ...base, ...metadata, id, selection: { ...base.selection, nodePatch: { ...base.selection.nodePatch, ...nodePatch }, edgePatch } };
  };
  const flowEntries = catalog.filter(entry => entry.id.includes("/") && (wire.portKind === "continuation"
    ? descriptorOf(entry.id)?.quickCreate.afterContinuationOut : descriptorOf(entry.id)?.quickCreate.afterReferenceOut));
  const templates = catalog.filter(entry => entry.selection.action === "instantiate-template").map(entry => ({
    ...entry, id: `${wire.portKind === "continuation" ? "cont" : "ref"}-out-${entry.id}`,
    label: translate("qcChainBlueprint", { name: entry.label }), selection: { ...entry.selection,
      edgePatch: wire.portKind === "continuation" ? { kind: "continuation", mode: "conclusion", trigger: "auto" }
        : { kind: "reference", trigger: "off" } } as QuickCreateSelection,
  }));
  if (wire.portKind === "event") {
    if (wire.direction === "in") return catalog.filter(entry => entry.selection.action === "create-node")
      .map(entry => ({ ...entry, selection: { ...entry.selection, edgePatch: eventEdgePatch() } as QuickCreateSelection }));
    return eventQuickCreateEntries(catalog);
  }
  if (wire.portKind === "continuation" && wire.direction === "out") {
    const items = [
      nodeVariant("node-agent", "cont-out-auto", { kind: "continuation", mode: "conclusion", trigger: "auto" },
        { label: translate("qcAutoAgent"), description: translate("qcAutoAgentDesc"), icon: "bolt", badge: translate("automatic") }),
      nodeVariant("node-agent", "cont-out-confirm", { kind: "continuation", mode: "conclusion", trigger: "confirm" },
        { label: translate("qcConfirmAgent"), description: translate("qcConfirmAgentDesc"), icon: "pause", badge: translate("confirm"), nodePatch: { roleLabel: "review" } }),
      nodeVariant("node-agent", "cont-out-session", { kind: "continuation", mode: "session", trigger: "auto" },
        { label: translate("qcSessionAgent"), description: translate("qcSessionAgentDesc"), icon: "clock", badge: translate("session") }),
      nodeVariant("node-agent", "cont-out-fork", { kind: "continuation", mode: "fork", trigger: "confirm" },
        { label: translate("qcForkAgent"), description: translate("qcForkAgentDesc"), icon: "fork", badge: translate("fork") }),
    ];
    const existing = byId.get("node-existing");
    if (existing) items.push({ ...existing, id: "cont-out-existing" });
    return [...items, ...templates, ...flowEntries];
  }
  if (wire.portKind === "reference" && wire.direction === "out") {
    const display = byId.get("node-display")!;
    return [
      nodeVariant("node-agent", "ref-out-agent", { kind: "reference", mode: "conclusion", trigger: "off" },
        { label: translate("qcRefConsumerAgent"), description: translate("qcRefConsumerAgentDesc") }),
      { ...display, id: "ref-out-follow", label: translate("qcFollowDisplay"), description: translate("qcFollowDisplayDesc"),
        badge: wire.sourceNode?.kind === "agent" ? translate("follow") : undefined, selection: { action: "create-display", fixed: false } },
      { ...display, id: "ref-out-pinned", label: translate("qcPinnedDisplay"), description: translate("qcPinnedDisplayDesc"), icon: "pin",
        badge: translate("fixed"), selection: { action: "create-display", fixed: true } },
      ...templates, ...flowEntries,
    ];
  }
  if (wire.portKind === "continuation") return [
    { ...byId.get("flowspace/fanout")!, id: "fan-in" },
    nodeVariant("node-agent", "cont-in-upstream", { kind: "continuation", mode: "conclusion", trigger: "auto" },
      { label: translate("qcUpstreamAgent"), description: translate("qcUpstreamAgentDesc") }),
    nodeVariant("node-plan-agent", "cont-in-plan", { kind: "continuation", mode: "session", trigger: "auto" },
      { label: translate("qcUpstreamPlanAgent"), description: translate("qcUpstreamPlanAgentDesc") }),
  ];
  return [
    ["node-note", "ref-in-note"], ["node-file", "ref-in-file"], ["node-board", "ref-in-board"],
    ["tool-git", "ref-in-git"], ["tool-changes", "ref-in-changes"], ["tool-terminal", "ref-in-term"],
  ].map(([base, id]) => nodeVariant(base, id, { kind: "reference", trigger: "off" }));
}

function eventEdgePatch(): Partial<FlowEdge> {
  return { kind: "event", trigger: "auto", event: { kinds: ["done"], cooldownMs: 1000, maxTimes: 10 } };
}

export function eventQuickCreateEntries(catalog: readonly QuickCreateEntry[] = nodeCreateCatalog(emptyDocument())): QuickCreateEntry[] {
  return ["flowspace/notice", "flowspace/assign", "flowspace/condition", "node-note", "node-board", "node-agent"].map(id => {
    const entry = catalog.find(candidate => candidate.id === id)!;
    return { ...entry, id: "event-" + (id.startsWith("node-") ? id.slice(5) : id),
      selection: { ...entry.selection, edgePatch: eventEdgePatch() } as QuickCreateSelection };
  });
}

export function compatibleCreateEntries(doc: FlowspaceDocument, entries: readonly QuickCreateEntry[], wire: WireDropContext | null, locale: Locale = getLanguage()): QuickCreateEntry[] {
  if (!wire) return [...entries];
  const { direction, sourceNode, targetNode, portKind, portId } = wire;
  const fixed = direction === "out" ? sourceNode : targetNode;
  const ids = wire.nodeIds ?? (fixed ? [fixed.id] : []);
  const anchors = doc.nodes.filter(node => ids.includes(node.id));
  const accepts = (candidate: FlowNode, patch: Partial<FlowEdge> = {}) => anchors.some(anchor => {
    const ends = direction === "out" ? { source: anchor, target: candidate, sourcePort: portId }
      : { source: candidate, target: anchor, targetPort: portId };
    return canCreateWire({ ...patch, ...ends, kind: patch.kind ?? portKind, edges: doc.edges }).ok;
  });
  return entries.filter(({ selection }) => {
    if (selection.action === "create-display") return anchors.some(anchor => !isOperation(anchor.flowType));
    if (selection.action === "create-fanout") return direction === "out"
      ? accepts(newFlowNode("flowspace/fanout", 0, 0), { targetPort: portKind === "reference" ? "ref" : "in" })
      : accepts(newFlowNode("flowspace/merge-sort", 0, 0), { sourcePort: "out" });
    if (selection.action === "create-node") {
      const candidate = selection.flowType ? newFlowNode(selection.flowType, 0, 0, locale) : newNode(selection.nodeKind, 0, 0);
      return accepts({ ...candidate, ...selection.nodePatch }, selection.edgePatch);
    }
    if (selection.action === "existing-session") return accepts(newNode("agent", 0, 0));
    if (selection.action === "instantiate-template") {
      const template = selection.template;
      const entry = template.ports.find(port => port.direction === "in" && !port.hidden && port.kind === portKind);
      if (entry) return template.nodes.some(node => (entry.nodes.includes(node.id) ||
        (node.templateSlotId && entry.nodes.includes(node.templateSlotId))) && accepts(node, { ...selection.edgePatch, targetPort: entry.portId }));
      return portKind === "continuation" && template.nodes.some(node => node.kind === "agent" && accepts(node, selection.edgePatch));
    }
    return true;
  });
}
