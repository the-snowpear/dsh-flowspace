import { readOnlyContainerSlot, referenceSlotChange } from "./containers.ts";
import type {
  ContinuationEdge,
  EventEdge,
  FlowEdge,
  FlowNode,
  FlowspaceDocument,
  FlowspaceRun,
  ReferenceEdge,
  RunMode,
} from "../types.ts";
import { migrateDisplayCards } from "./display.ts";
import { migrateEventPolicy } from "./eventPolicy.ts";
import { cyclesOf, reconcileLoopLimits } from "./graph.ts";
import { portsOf } from "./nodes/registry.ts";
import { syncUntitledNote } from "./note.ts";

export interface MigratableGraph {
  nodes: FlowNode[];
  edges: FlowEdge[];
  loopLimits?: Record<string, number>;
}

const LEGACY_PARTICIPATION_TO_RUN_MODE: Record<string, RunMode> = {
  global: "auto",
  manual: "confirm",
  bypassed: "bypass",
  paused: "off",
};

const BASE_EDGE_KEYS = new Set([
  "id",
  "source",
  "target",
  "sourcePort",
  "targetPort",
  "generatedBy",
  "masterEdgeId",
  "itemKey",
  "generatedRevision",
  "waypoints",
  "authoredByDirectorNodeId",
  "directorRevision",
]);

const ALLOWED_EDGE_KEYS: Record<FlowEdge["kind"], ReadonlySet<string>> = {
  continuation: new Set([
    ...BASE_EDGE_KEYS,
    "kind",
    "mode",
    "trigger",
    "emitMode",
    "delivery",
    "logic",
    "agentReleasePolicy",
  ]),
  reference: new Set([
    ...BASE_EDGE_KEYS,
    "kind",
    "always",
    "slot",
    "slotOrder",
    "slotLabel",
    "slotPin",
    "permission",
    "ask",
    "readOnlyOverride",
    "loadoutSentVersions",
    "sentVersion",
    "currentVersion",
    "sourceItemKey",
    "snapshotTitle",
    "snapshotText",
    "snapshotContent",
    "snapshotMeta",
    "placedCapsules",
  ]),
  event: new Set([
    ...BASE_EDGE_KEYS,
    "kind",
    "event",
  ]),
};

/** Upgrade a single node in place (idempotent). */
export function migrateNode(node: FlowNode): void {
  const compositeVersion = /^flowspace\/composite\.(\d+)\./.exec(node.flowType ?? "");
  if (compositeVersion && node.configVersion === undefined) node.configVersion = Number(compositeVersion[1]);
  const raw = node as unknown as Record<string, unknown>;
  if (typeof raw.runMode !== "string" || !["auto", "confirm", "bypass", "off"].includes(raw.runMode)) {
    const legacy = typeof raw.participation === "string" ? LEGACY_PARTICIPATION_TO_RUN_MODE[raw.participation] : undefined;
    node.runMode = legacy ?? "auto";
  }
  delete raw.participation;

  if (typeof raw.draft !== "string") node.draft = "";
  if (typeof raw.instruction !== "string") {
    const task = typeof raw.task === "string" ? raw.task : "";
    const hasCont = typeof raw.continuationPrompt === "string" && raw.continuationPrompt.trim().length > 0;
    const cont = hasCont ? (raw.continuationPrompt as string) : undefined;
    node.instruction = cont ?? task;
    if (cont !== undefined && cont !== task && !node.sessionId && task.trim() && !node.draft.trim()) {
      node.draft = task;
    }
  }
  delete raw.task;
  delete raw.continuationPrompt;
  syncUntitledNote(node);
}

/** Strip fields that are meaningless for the edge's kind and normalize required fields (idempotent). */
export function normalizeEdgeShape(edge: FlowEdge): void {
  const raw = edge as unknown as Record<string, unknown>;
  if (edge.kind === "continuation") {
    const cont = edge as ContinuationEdge;
    if (cont.mode !== "conclusion" && cont.mode !== "session") cont.mode = "conclusion";
    if (cont.trigger !== "auto" && cont.trigger !== "confirm") cont.trigger = "auto";
  } else if (edge.kind === "reference") {
    const ref = edge as ReferenceEdge;
    if (typeof ref.always !== "boolean") ref.always = false;
  } else if (edge.kind === "event") {
    const evt = edge as EventEdge;
    if (!evt.event || typeof evt.event !== "object") {
      evt.event = { kinds: ["done"], cooldownMs: 1000, maxTimes: 10 };
    }
  }
  const allowed = ALLOWED_EDGE_KEYS[edge.kind];
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) delete raw[key];
  }
}

/** Upgrade authored graphs in place without changing identities or frozen payloads. */
export function migrateGraph(graph: MigratableGraph, options: { legacyContinuations?: boolean; legacySlotGrants?: boolean } = {}): void {
  for (const node of graph.nodes) migrateNode(node);
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const legacyMaxRounds = new Map<string, number>();

  for (const edge of graph.edges) {
    const raw = edge as unknown as Record<string, unknown>;
    const target = nodes.get(edge.target);
    if (typeof raw.maxRounds === "number" && Number.isFinite(raw.maxRounds) && raw.maxRounds > 0) {
      legacyMaxRounds.set(edge.id, Math.max(1, Math.trunc(raw.maxRounds)));
    }
    if (raw.event && typeof raw.event === "object" && options.legacyContinuations !== false) {
      migrateEventPolicy(raw.event as EventEdge["event"]);
    }
    if (options.legacyContinuations !== false && edge.kind === "continuation" && raw.trigger === "off") {
      if (raw.mode === "fork" && target?.kind === "agent" && !target.sessionId) {
        raw.trigger = "confirm";
      } else {
        raw.kind = "reference";
        if (target?.kind === "agent" && raw.slot === undefined) raw.slot = "inject";
      }
    }
    // A6: migrate edge fork mode / originMode onto target Agent's sessionOrigin.
    if (raw.mode === "fork") {
      raw.mode = "conclusion";
      if (target?.kind === "agent" && !target.sessionOrigin && edge.source !== target.id) {
        target.sessionOrigin = { fork: edge.source };
      }
    }
    if (raw.originMode === "fork") {
      if (target?.kind === "agent" && !target.sessionOrigin && edge.source !== target.id) {
        target.sessionOrigin = { fork: edge.source };
      }
      delete raw.originMode;
    }
    if (edge.kind === "reference" && target?.kind === "flow" &&
        (edge.targetPort === undefined || edge.targetPort === "in") &&
        portsOf(target).some(port => port.id === "ref" && port.role === "reference" && port.direction === "in")) {
      edge.targetPort = "ref";
    }
  }

  // A7: extract per-SCC minimum maxRounds from legacy edges into document-level loopLimits.
  if (legacyMaxRounds.size > 0) {
    const cycles = cyclesOf(graph.nodes, graph.edges, graph.loopLimits);
    for (const cycle of cycles) {
      if (graph.loopLimits?.[cycle.key] !== undefined) continue;
      const edgeLimits = cycle.edgeIds
        .map(id => legacyMaxRounds.get(id))
        .filter((value): value is number => value !== undefined);
      if (edgeLimits.length) {
        (graph.loopLimits ??= {})[cycle.key] = Math.min(...edgeLimits);
      }
    }
  }

  // Legacy persona slots may carry a container write grant from before slot-scoped permissions.
  for (const edge of graph.edges) {
    normalizeEdgeShape(edge);
    if (options.legacySlotGrants !== false && edge.kind === "reference" && readOnlyContainerSlot(edge.slot)) Object.assign(edge, referenceSlotChange(edge, edge.slot));
  }

  // Reconcile loopLimits against active cycles so stale/non-cycle entries are discarded.
  const reconciled = reconcileLoopLimits(graph.nodes, graph.edges, graph.loopLimits);
  if (reconciled) graph.loopLimits = reconciled;
  else delete graph.loopLimits;

  const referenceTargets = new Set(graph.edges.filter(edge => edge.kind === "reference").map(edge => edge.target));
  const edgeIds = new Set(graph.edges.map(edge => edge.id));
  for (const node of graph.nodes) {
    if (node.kind !== "display" || node.sourceNodeId === undefined) continue;
    // An authored wire wins over the former accessory relation, including after a source change.
    if (!referenceTargets.has(node.id) && nodes.has(node.sourceNodeId) && node.sourceNodeId !== node.id) {
      const base = "display-reference:" + encodeURIComponent(node.id);
      let id = base, suffix = 0;
      while (edgeIds.has(id)) id = base + ":" + ++suffix;
      const refEdge: ReferenceEdge = {
        id,
        source: node.sourceNodeId,
        target: node.id,
        kind: "reference",
        always: false,
        waypoints: [],
      };
      graph.edges.push(refEdge);
      edgeIds.add(id);
      referenceTargets.add(node.id);
    }
    // The text and sequence remain the card's captured presentation.
    delete node.sourceNodeId;
  }
  migrateDisplayCards(graph);
}

/** Upgrade a persisted run in place: migrate run.graph and cleanly settle legacy boundary-parked tokens (A5). */
export function migrateRun(run: FlowspaceRun): void {
  migrateGraph(run.graph);
  const nodes = new Map(run.graph.nodes.map(node => [node.id, node]));
  const edges = new Map(run.graph.edges.map(edge => [edge.id, edge]));
  let settledBoundary = false;
  const now = Date.now();
  for (const token of run.tokens) {
    token.createdAt ??= token.source.capturedAt;
    if (!token.boundary || token.consumed || token.dismissed) continue;
    const edge = edges.get(token.edgeId);
    const target = edge ? nodes.get(edge.target) : undefined;
    const label = target?.title ?? edge?.target ?? token.edgeId;
    token.boundary = false;
    delete token.needsRelease;
    token.ready = false;
    token.dismissed = true;
    token.consumed = true;
    token.consumedAt ??= now;
    const note = `在 ${label} 处到达范围边界，可从这里继续`;
    if (!run.notes.includes(note)) run.notes.push(note);
    settledBoundary = true;
  }
  if (settledBoundary && run.state === "waiting") {
    const hasActiveOrAwaiting = run.steps.some(
      (s) => s.state === "queued" || s.state === "running" || s.state === "settling" || s.state === "awaiting",
    );
    const hasPendingTokens = run.tokens.some((t) => !t.skip && !t.consumed && !t.dismissed);
    const hasOtherWaits =
      !!run.pendingEvents?.length ||
      !!run.fanouts?.some((batch) => batch.lanes.some((lane) => lane.state === "queued" || lane.state === "running"));
    if (!hasActiveOrAwaiting && !hasPendingTokens && !hasOtherWaits) {
      run.state = "completed";
    }
  }
}

/** Loading/importing a canvas also upgrades all embedded templates and snapshots. */
export function migrateDocument(document: FlowspaceDocument): void {
  for (const graph of [document, ...(document.templates ?? []), ...(document.snapshots ?? [])]) migrateGraph(graph);
}
