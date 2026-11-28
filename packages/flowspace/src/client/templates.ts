import { localizedText } from "../core/nodes/portTemplates.ts";
import { packTemplates } from "./catalog.ts";
import type { FlowspaceDocument, TeamBlueprint, WorkflowTemplate } from "../types.ts";
import {
  allTemplates as coreAllTemplates,
  builtinTemplates as coreBuiltinTemplates,
  captureTemplate as coreCaptureTemplate,
  localizedStarterDocument as coreLocalizedStarterDocument,
} from "../core/templates.ts";
import { getLanguage, type Locale } from "./i18n.ts";

export {
  buildSnapshot,
  computeSyncPlan,
  contentFlowTemplateId,
  instantiateTemplate,
  synchronizeTemplate,
  teamDependenciesFor,
  teamRevisionDifferences,
  type SyncPlan,
} from "../core/templates.ts";

export function builtinTemplates(locale: Locale = getLanguage()): WorkflowTemplate[] {
  return coreBuiltinTemplates(locale);
}

export function localizedStarterDocument(
  locale: Locale = getLanguage(),
  workspaceCwd?: string,
  workspaceId?: string,
  baseDoc?: FlowspaceDocument,
): FlowspaceDocument {
  return coreLocalizedStarterDocument(locale, workspaceCwd, workspaceId, baseDoc);
}

export function allTemplates(
  doc: FlowspaceDocument,
  locale: Locale = getLanguage(),
): WorkflowTemplate[] {
  return [...coreAllTemplates(doc, locale), ...packTemplates.map(t => {
    const nodes = t.nodes as unknown as WorkflowTemplate["nodes"];
    return { ...t, nodes, edges: t.edges as unknown as WorkflowTemplate["edges"], title: localizedText(t.title, locale), description: localizedText(t.description, locale),
      w: Math.max(240, ...nodes.map(n => n.x + n.width + 32)), h: Math.max(160, ...nodes.map(n => n.y + n.height + 32)), revision: 1, ports: [] };
  })];
}

export function captureTemplate(
  doc: FlowspaceDocument,
  groupId: string,
  title: string,
  description: string,
  teams: TeamBlueprint[] = [],
  locale: Locale = getLanguage(),
): WorkflowTemplate {
  return coreCaptureTemplate(doc, groupId, title, description, teams, locale);
}
