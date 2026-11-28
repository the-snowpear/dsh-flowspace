import { z } from "zod";
import type { FlowEdge, FlowNode, FlowspaceDocument, JsonObject } from "../../types.ts";
import type { PortTemplate, ReadOnlyFace } from "../../sdk/index.ts";
import { connectionPort } from "../../core/connect.ts";
import { fieldUi, portTemplateSchema, validatePortTemplates, reconcileResolvedPorts, mergeFieldUi } from "../../core/nodes/catalog.ts";
import { descriptorOf } from "../../core/nodes/registry.ts";
import { canonicalJson } from "../../core/utils.ts";
import { resolvedPortSchema } from "../storage.ts";
import type { PackService } from "./packService.ts";

const ui = z.record(z.string(), fieldUi);
const patchSchema = z.strictObject({ configPatch: z.record(z.string(), z.json()).optional(), uiPatch: ui.optional() });
const defineSchema = z.strictObject({ ports: z.array(z.union([portTemplateSchema, resolvedPortSchema.strict()])).max(256), ui: ui.optional() });
const connectionDecision = z.discriminatedUnion("ok", [z.strictObject({ ok: z.literal(true) }), z.strictObject({ ok: z.literal(false), reason: z.string().trim().min(1) })]);
const wire = (e: FlowEdge) => ({ id: e.id, source: e.source, target: e.target, kind: e.kind, sourcePort: e.sourcePort, targetPort: e.targetPort });
const incident = (edges: FlowEdge[], id: string) => edges.filter(e => e.target === id || e.source === id).map(wire);
export const jsonRequest = (value: object): JsonObject => JSON.parse(JSON.stringify(value)) as JsonObject;

export async function resolvePackEdit(service: Pick<PackService, "invokeFace">, previous: FlowspaceDocument, next: FlowspaceDocument, refresh?: ReadonlySet<string>) {
  const oldNodes = new Map(previous.nodes.map(n => [n.id, n]));
  const nodes = new Map(next.nodes.map(n => [n.id, n]));
  const definitions = new Map<string, PortTemplate[]>();
  const call = (n: FlowNode, face: ReadOnlyFace, params: object) => service.invokeFace(n, face, { callId: crypto.randomUUID(), ...jsonRequest(params) }, AbortSignal.timeout(2000));
  for (const n of next.nodes) {
    const d = descriptorOf(n.flowType), faces = d?.manifest?.faces;
    if (!d || !faces) continue;
    const old = oldNodes.get(n.id), prior = old?.flowType === n.flowType ? old : undefined;
    const config = n.config ?? {}, before = prior?.config ?? {};
    const fields = Object.keys({ ...before, ...config }).filter(k => canonicalJson(config[k]) !== canonicalJson(before[k]));
    if (prior?.configUiPatch) n.configUiPatch = structuredClone(prior.configUiPatch); else delete n.configUiPatch;
    if (prior?.resolvedUi) n.resolvedUi = structuredClone(prior.resolvedUi); else delete n.resolvedUi;
    if (faces.includes("onConfigChange") && prior && fields.length) {
      const patch = patchSchema.parse(await call(n, "onConfigChange", { oldConfig: before, newConfig: config, changedFields: fields }));
      if (patch.configPatch) n.config = d.configSchema.parse({ ...config, ...patch.configPatch });
      if (patch.uiPatch) {
        n.configUiPatch = mergeFieldUi(n.configUiPatch, patch.uiPatch);
        n.resolvedUi = mergeFieldUi(n.resolvedUi, n.configUiPatch);
      }
    }
    if (!faces.includes("define")) continue;
    const edges = incident(next.edges, n.id);
    if (!refresh?.has(n.id) && prior?.resolvedPorts && !fields.length && canonicalJson(edges) === canonicalJson(incident(previous.edges, n.id))) {
      n.resolvedPorts = structuredClone(prior.resolvedPorts);
      continue;
    }
    const defined = defineSchema.parse(await call(n, "define", { edges }));
    const templates = defined.ports.map(p => "kind" in p ? p : { ...p, kind: "fixed" as const }) as PortTemplate[];
    if (templates.some(p => p.kind === "grow" && p.max > 256)) throw new Error("Dynamic port limit is 256");
    validatePortTemplates(templates, faces);
    definitions.set(n.id, templates);
    n.resolvedUi = mergeFieldUi(defined.ui, n.configUiPatch);
  }
  reconcileResolvedPorts(next, definitions);
  for (const id of definitions.keys()) {
    const ports = nodes.get(id)!.resolvedPorts ?? [];
    if (ports.length > 256 || new Set(ports.map(p => p.id)).size !== ports.length) throw new Error("Invalid dynamic port count or duplicate ID");
  }
  const oldEdges = new Map(previous.edges.map(e => [e.id, canonicalJson(wire(e))]));
  for (const edge of next.edges) {
    if (oldEdges.get(edge.id) === canonicalJson(wire(edge)) && [edge.source, edge.target].every(id =>
        oldNodes.get(id)?.flowType === nodes.get(id)?.flowType && oldNodes.get(id)?.kind === nodes.get(id)?.kind)) continue;
    for (const direction of ["out", "in"] as const) {
      const out = direction === "out", n = nodes.get(out ? edge.source : edge.target), peer = nodes.get(out ? edge.target : edge.source);
      if (!n || !peer || !descriptorOf(n.flowType)?.manifest?.faces.includes("onConnect")) continue;
      const peerPort = connectionPort(peer, edge.kind, out ? "in" : "out", out ? edge.targetPort : edge.sourcePort);
      const port = connectionPort(n, edge.kind, direction, out ? edge.sourcePort : edge.targetPort);
      const decision = connectionDecision.parse(await call(n, "onConnect", { direction, role: edge.kind, portId: port?.id ?? direction,
        peer: { kind: peer.kind, flowType: peer.flowType, portId: peerPort?.id ?? (out ? "in" : "out"), dataType: peerPort?.dataType },
        existingEdges: incident(next.edges.filter(e => e.id !== edge.id), n.id) }));
      if (!decision.ok) throw new Error(`[onConnect:${encodeURIComponent(edge.id)}] ${decision.reason}`);
    }
  }
}
