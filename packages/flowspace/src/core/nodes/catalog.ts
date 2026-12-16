import { readOnlyFaces } from "../../sdk/index.ts";
import { concreteHost, packPermissions } from "./permissions.ts";
import { z } from "zod";
import type {
  CatalogResponse, CustomTypeDecl, FieldUiMeta, JsonObject, LocalizedText, ManifestNodeDecl, PackManifest,
  PortCondition, PortSpec, PortTemplate, ValueDataType,
} from "../../sdk/index.ts";
import type { FlowEdge, FlowNode, FlowspaceDocument } from "../../types.ts";
import { descriptorOf, listDescriptors, portsOf, registerDescriptor, DEFAULT_FLOW_SIZE } from "./registry.ts";
import { evalPortTemplates, localizedText, matchesPortCondition, templateGroupTypes } from "./portTemplates.ts";
import { tFor } from "../i18n.ts";
import type { NodeDescriptor } from "./types.ts";
export { evalPortTemplates, localizedText, matchesPortCondition } from "./portTemplates.ts";

export const packId = /^(?!flowspace$)[a-z0-9][a-z0-9._-]{1,62}$/;
export const scaffoldTemplates = ["sandbox-step", "sandbox-poll-trigger", "python-process"] as const;
export const unsupportedContributions = ["agentStrategies"] as const;

export function scaffoldIdValid(id: string): boolean {
  return packId.test(id) && !id.endsWith(".") && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/.test(id) &&
    id !== "node_modules" && id !== "venv";
}
const namespacedId = /^(?!flowspace\/)[a-z0-9][a-z0-9._-]{1,62}\/[a-z0-9][a-z0-9._-]{0,62}$/;
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;
const localized = z.union([z.string(), z.object({ zh: z.string(), en: z.string() }).catchall(z.string())]);
const jsonObject = z.record(z.string(), z.json());
const valueType = z.union([z.enum(["text", "list", "record", "signal", "file"]), z.string().regex(namespacedId)]);
const portType = z.union([valueType, z.literal("any")]);
const relativePath = z.string().min(1).refine((path) =>
  !/^(?:[a-zA-Z]:|[/\\])/.test(path) && !path.split(/[/\\]/).includes("..") && !path.includes("\0"),
"Entry must be a relative path within the pack");
const condition: z.ZodType<PortCondition> = z.lazy(() => z.strictObject({
  field: z.string().min(1).optional(), eq: z.json().optional(), neq: z.json().optional(),
  in: z.array(z.json()).optional(), notEmpty: z.boolean().optional(),
  and: z.array(condition).optional(), or: z.array(condition).optional(), not: condition.optional(),
}).refine((entry) => entry.field !== undefined ||
  !["eq", "neq", "in", "notEmpty"].some((key) => Object.hasOwn(entry, key)), "Value conditions require a field"));
const genericFields = {
  typeGroup: z.string().regex(/^\$[a-zA-Z][a-zA-Z0-9_]*$/).optional(),
  allowedTypes: z.array(valueType).min(1).optional(), when: condition.optional(),
};
const direction = z.enum(["in", "out"]);
export const portTemplateSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("fixed"), id: z.string().refine((id) => id.trim().length > 0, "Port ID must not be empty"),
    role: z.enum(["continuation", "reference", "event"]), direction, dataType: portType.optional(),
    purpose: z.enum(["tool", "check"]).optional(),
    typeCases: z.array(z.strictObject({ when: condition, dataType: portType })).optional(),
    defaultDataType: portType.optional(), label: localized.optional(), labelKey: z.string().optional(),
    fixed: z.literal("error").optional(), ...genericFields }),
  z.strictObject({ kind: z.literal("each"), field: z.string().min(1), idPrefix: z.string().optional(),
    itemIdField: z.string().min(1).optional(), itemLabelField: z.string().min(1).optional(),
    role: z.enum(["continuation", "reference"]), direction, dataType: portType, ...genericFields }),
  z.strictObject({ kind: z.literal("grow"), prefix: z.string().min(1), min: z.number().int().nonnegative(),
    max: z.number().int().positive(), role: z.enum(["continuation", "reference"]), direction,
    dataType: portType, ...genericFields }),
]);
const capabilities = z.strictObject({
  humanKind: z.enum(["approval", "select", "form", "score", "review"]).optional(),
  staticReadable: z.boolean().optional(), defaultReferenceSlot: z.enum(["context", "prompt", "inject", "tool", "check"]).optional(),
  resourceOnly: z.boolean().optional(), callsModel: z.boolean().optional(), runsCode: z.boolean().optional(),
  sideEffects: z.boolean().optional(), needsHuman: z.boolean().optional(), emitsTriggerTokens: z.boolean().optional(),
  exposesAgentTool: z.boolean().optional(), acceptsEvents: z.boolean().optional(), emitsStatusEvents: z.boolean().optional(),
  acceptsStream: z.boolean().optional(), writableContainer: z.boolean().optional(),
});
export const fieldUi = z.strictObject({
  label: localized.optional(), placeholder: localized.optional(), help: localized.optional(),
  widget: z.enum(["text", "textarea", "code", "number", "slider", "select", "dynamic-select", "connection", "model", "file"]).optional(),
  connectionKey: z.string().optional(), mono: z.boolean().optional(), rows: z.number().int().positive().optional(),
  order: z.number().optional(), visibleWhen: condition.optional(),
});
const nodeDecl = z.strictObject({
  flowType: z.string().regex(namespacedId), version: z.number().int().positive(),
  family: z.enum(["logic", "data", "trigger", "human", "exec", "container"]), icon: z.string().min(1),
  title: localized, description: localized.optional(),
  faces: z.array(z.enum(["run", "tool", "poll", "webhook", "manual", "sample", "options", "actions", "message", "read", "check", "migrate", ...readOnlyFaces, "expand", "write", "stream"])),
  configSchema: jsonObject, ui: z.record(z.string(), fieldUi).optional(),
  toolSchema: z.strictObject({ name: z.string().optional(), description: localized, parameters: jsonObject }).optional(),
  ports: z.array(portTemplateSchema),
  messagePort: z.strictObject({ label: localized.optional(), send: z.boolean().optional(), receive: z.boolean().optional(), maxLinks: z.number().int().positive().optional() }).optional(),
  widget: z.strictObject({ id: z.string().min(1), defaultHeight: z.number().positive().optional(), minHeight: z.number().positive().optional(), maxHeight: z.number().positive().optional() }).optional(),
  actions: z.array(z.strictObject({ id: z.string().min(1), label: localized, confirm: localized.optional() })).optional(),
  size: z.strictObject({ compact: z.tuple([z.number().positive(), z.number().positive()]), full: z.tuple([z.number().positive(), z.number().positive()]) }).optional(),
  capabilities, quickCreate: z.strictObject({ canvas: z.boolean(), afterContinuationOut: z.boolean().optional(), afterReferenceOut: z.boolean().optional() }).optional(),
});
const connectionDecl = z.strictObject({
  type: z.enum(["oauth2-pkce", "api-key", "basic"]), title: localized, description: localized.optional(),
  hosts: z.array(concreteHost).optional(), allowUserBaseUrl: z.boolean().optional(),
  oauth2: z.strictObject({ authorizeUrl: z.url(), tokenUrl: z.url(), scopes: z.array(z.string()),
    client: z.union([z.literal("user-provided"), z.strictObject({ clientId: z.string().min(1) })]),
    allowClientSecret: z.boolean().optional(), extraAuthParams: z.record(z.string(), z.string()).optional() }).optional(),
  apiKey: z.strictObject({ in: z.enum(["header", "query"]), name: z.string().min(1), prefix: z.string().optional() }).optional(),
});
const manifestSchema = z.strictObject({
  protocol: z.literal(1), id: z.string().regex(packId), version: z.string().regex(semver),
  title: localized, description: localized.optional(), author: z.string().optional(),
  runtime: z.enum(["sandbox", "node", "python"]), entry: relativePath.optional(), readOnlyEntry: relativePath.regex(/\.(?:[cm]?[jt]s)$/i).optional(),
  isolation: z.strictObject({ dedicatedProcess: z.boolean().optional(), memoryLimitMb: z.number().positive().optional(), cpuSliceMs: z.number().positive().optional(), timeoutMs: z.number().positive().optional() }).optional(),
  python: z.strictObject({ requires: z.string().optional(), wheelsOnly: z.literal(true).optional(), dependencies: z.array(z.string()).optional() }).optional(),
  permissions: packPermissions,
  connections: z.record(z.string(), connectionDecl).optional(),
  contributes: z.strictObject({ nodes: z.array(nodeDecl).optional(),
    types: z.array(z.strictObject({ id: z.string().regex(namespacedId), title: localized, color: z.string().optional(),
      representation: z.enum(["json", "spill", "handle"]), schema: jsonObject.optional(), serializableToText: z.boolean().optional() })).optional(),
    converters: z.array(z.strictObject({ from: valueType, to: valueType, nodeFlowType: z.string().regex(namespacedId), lossy: z.boolean().optional() })).optional(),
    widgets: z.record(z.string(), z.strictObject({ entry: relativePath, surface: z.enum(["card", "inspector", "both"]) })).optional(),
    templates: z.array(z.strictObject({ id: z.string().regex(namespacedId), title: localized, description: localized,
      nodes: z.array(z.object({ id: z.string().min(1), kind: z.enum(["flow", "agent", "role", "file", "board", "note", "display", "detail", "group", "git", "changes", "terminal"]),
        title: z.string(), x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() }).catchall(z.json())).min(1),
      edges: z.array(z.object({ id: z.string().min(1), source: z.string().min(1), target: z.string().min(1), kind: z.enum(["continuation", "reference", "event"]) }).catchall(z.json())), loopLimits: z.record(z.string(), z.number().int().positive()).optional() })).optional(),
    commands: z.array(z.strictObject({ id: z.string().regex(namespacedId), title: localized, description: localized.optional(),
      flowType: z.string().regex(namespacedId), actionId: z.string().min(1), payload: z.json().optional(), target: z.enum(["selected", "canvas"]).optional() })).optional(),
    locales: z.record(z.string(), z.record(z.string(), z.string())).optional(), agentStrategies: z.array(z.json()).optional(),
  }),
});

function unique(ids: string[], label: string): void {
  if (new Set(ids).size !== ids.length) throw new Error("Duplicate " + label);
}

export function mergeFieldUi(...layers: Array<Record<string, FieldUiMeta> | undefined>): Record<string, FieldUiMeta> {
  const fields = new Map<string, FieldUiMeta>();
  for (const layer of layers) for (const [key, value] of Object.entries(layer ?? {})) fields.set(key, { ...fields.get(key), ...value });
  return Object.fromEntries(fields);
}

export function configDefaults(schema: Record<string, unknown>): JsonObject {
  const defaults: JsonObject = {};
  const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
  for (const [key, property] of Object.entries(properties ?? {})) {
    if (property && Object.hasOwn(property, "default")) defaults[key] = structuredClone(property.default) as JsonObject[string];
    else if (property?.type === "object") {
      const nested = configDefaults(property);
      if (Object.keys(nested).length) defaults[key] = nested;
    }
  }
  return defaults;
}

export function validatePortTemplates(ports: ManifestNodeDecl["ports"], faces: ManifestNodeDecl["faces"]) {
    const groups = templateGroupTypes(ports);
    for (const port of ports) {
      if (port.allowedTypes && !port.typeGroup) throw new Error("allowedTypes requires typeGroup");
      if (port.typeGroup && !groups.get(port.typeGroup)?.length) throw new Error("Generic type group requires compatible allowedTypes: " + port.typeGroup);
      if (port.typeGroup) {
        const types = port.kind === "fixed"
          ? [port.dataType, port.defaultDataType, ...(port.typeCases?.map((entry) => entry.dataType) ?? [])]
          : [port.dataType];
        if (types.some((type) => type !== undefined && type !== "any" && !groups.get(port.typeGroup!)!.includes(type))) {
          throw new Error("Port type is outside generic allowedTypes: " + port.typeGroup);
        }
      }
      if (port.kind === "fixed") {
        if (port.dataType === undefined && port.defaultDataType === undefined) throw new Error("Fixed ports require a dataType or defaultDataType");
        if (port.purpose && (port.role !== "reference" || port.direction !== "out")) throw new Error("Tool/check purpose requires a reference output");
        if (port.purpose && !faces.includes(port.purpose)) throw new Error("Port purpose requires its node face: " + port.purpose);
      }
      if (port.kind === "grow" && port.max < port.min) throw new Error("Grow maximum must be at least its minimum");
      if (port.kind === "each" && port.idPrefix === "") throw new Error("Custom each ports require a nonempty prefix");
    }
}

/** Parse static JSON only. Registering declarations never imports a pack entry. */
export function parsePackManifest(input: unknown): PackManifest {
  const manifest = manifestSchema.parse(input) as PackManifest;
  const nodes = manifest.contributes.nodes ?? [];
  const types = manifest.contributes.types ?? [];
  unique(nodes.map((node) => node.flowType), "node flowType");
  unique(types.map((type) => type.id), "custom type ID");
  const templates = manifest.contributes.templates ?? [], commands = manifest.contributes.commands ?? [];
  unique(templates.map(t => t.id), "template ID"); unique(commands.map(c => c.id), "command ID");
  for (const cmd of commands) {
    const target = nodes.find(n => n.flowType === cmd.flowType);
    if (!target?.faces.includes("actions") || !target.actions?.some(a => a.id === cmd.actionId)) throw new Error("Unknown command action: " + cmd.actionId);
  }
  for (const id of [...templates.map(t => t.id), ...commands.map(c => c.id), ...nodes.map((node) => node.flowType), ...types.map((type) => type.id)]) {
    if (!id.startsWith(manifest.id + "/")) throw new Error("Contribution ID must belong to pack " + manifest.id + ": " + id);
  }
  if (manifest.runtime !== "python" && manifest.python) throw new Error("Python settings require the python runtime");
  if (manifest.runtime === "sandbox" && manifest.isolation?.dedicatedProcess) throw new Error("Dedicated processes require node or python runtime");
  for (const key of manifest.permissions.connections ?? []) {
    if (!manifest.connections?.[key]) throw new Error("Unknown permitted connection: " + key);
  }
  for (const [key, connection] of Object.entries(manifest.connections ?? {})) {
    if (connection.type === "oauth2-pkce" && !connection.oauth2) throw new Error("Missing OAuth2 settings: " + key);
    if (connection.type === "api-key" && !connection.apiKey) throw new Error("Missing API key settings: " + key);
    if (!connection.allowUserBaseUrl && !connection.hosts?.length) throw new Error("Connection requires hosts or a user-bound base URL: " + key);
  }
  for (const type of types) {
    if (type.representation === "handle" && manifest.runtime === "sandbox") throw new Error("Handle types require a process runtime");
    if (type.representation === "handle" && type.serializableToText) throw new Error("Handles cannot be implicitly serialized to text");
  }
  for (const converter of manifest.contributes.converters ?? []) {
    if (!nodes.some((node) => node.flowType === converter.nodeFlowType)) throw new Error("Unknown converter node: " + converter.nodeFlowType);
  }
  for (const node of nodes) {
    unique(node.faces, "node face");
    unique((node.actions ?? []).map(a => a.id), "action ID");
    if (manifest.runtime !== "sandbox" && node.faces.some(f => readOnlyFaces.some(r => r === f)) && !manifest.readOnlyEntry)
      throw new Error("Native packs with read-only faces require readOnlyEntry");
    if (node.capabilities.needsHuman && !node.faces.includes("run")) throw new Error("needsHuman requires run");
    if (node.capabilities.humanKind && !node.capabilities.needsHuman) throw new Error("humanKind requires needsHuman");
    if (node.capabilities.staticReadable && !node.faces.includes("read")) throw new Error("staticReadable requires read");
    if (node.configSchema.type !== "object") throw new Error("Node configSchema must describe an object: " + node.flowType);
    if (node.messagePort && node.messagePort.receive !== false && !node.faces.includes("message")) throw new Error("Receiving message ports require the message face");
    if (node.widget && !manifest.contributes.widgets?.[node.widget.id]) throw new Error("Unknown widget: " + node.widget.id);
    validatePortTemplates(node.ports, node.faces);
    z.fromJSONSchema(node.configSchema);
    evalPortTemplates(node.ports, configDefaults(node.configSchema));
  }
  return manifest;
}

const manifests = new Map<string, PackManifest>();
const customTypes = new Map<string, CustomTypeDecl>();
export function manifestNodeOf(flowType: string | undefined): ManifestNodeDecl | undefined {
  return descriptorOf(flowType)?.manifest;
}
export function customTypeOf(id: string): CustomTypeDecl | undefined { return customTypes.get(id); }
export function listPackManifests(): PackManifest[] { return [...manifests.values()]; }

export function installDeclarations(nodes: ManifestNodeDecl[], types: CustomTypeDecl[]): () => void {
  for (const node of nodes) if (descriptorOf(node.flowType)) throw new Error("Node type already registered: " + node.flowType);
  for (const type of types) if (customTypes.has(type.id)) throw new Error("Custom type already registered: " + type.id);
  const descriptors = nodes.map((node): NodeDescriptor => ({
    flowType: node.flowType, version: node.version, family: node.family, icon: node.icon,
    titleKey: localizedText(node.title), descKey: node.description ? localizedText(node.description) : "",
    configSchema: z.fromJSONSchema(node.configSchema) as z.ZodType<JsonObject>, defaultConfig: configDefaults(node.configSchema),
    ports: (config) => evalPortTemplates(node.ports, config), portTemplates: node.ports, manifest: node,
    size: node.size ?? DEFAULT_FLOW_SIZE, faces: node.faces, capabilities: { resourceOnly: !node.faces.some(f => ["run", "expand", "write", "stream"].includes(f)), ...node.capabilities, ...(node.capabilities.writableContainer && !node.faces.includes("write") ? { writableContainer: false } : {}) },
    quickCreate: node.quickCreate ?? { canvas: true }, experimental: true,
  }));
  for (const type of types) customTypes.set(type.id, type);
  const disposers = descriptors.map((descriptor) => registerDescriptor(descriptor));
  let registered = true;
  return () => {
    if (!registered) return;
    registered = false;
    for (const type of types) customTypes.delete(type.id);
    disposers.forEach((dispose) => dispose());
  };
}

export function registerPackManifest(input: PackManifest, prepare?: (admitted: PackManifest) => void): () => void {
  const manifest = parsePackManifest(input);
  if (manifests.has(manifest.id)) throw new Error("Pack already registered: " + manifest.id);
  manifests.set(manifest.id, manifest);
  let dispose: () => void;
  try { dispose = installDeclarations(manifest.contributes.nodes ?? [], manifest.contributes.types ?? []); }
  catch (error) { manifests.delete(manifest.id); throw error; }
  try { prepare?.(manifest); } catch (error) { manifests.delete(manifest.id); dispose(); throw error; }
  return () => { manifests.delete(manifest.id); dispose(); };
}

/** Install Host-validated RPC metadata. Built-in descriptors retain their original Zod validators. */
export function registerCatalog(response: CatalogResponse): () => void {
  return installDeclarations(
    response.nodes.filter((node) => !node.flowType.startsWith("flowspace/") || node.flowType.startsWith("flowspace/composite.")),
    response.types,
  );
}

function builtinSchema(descriptor: NodeDescriptor): JsonObject {
  const schema = z.toJSONSchema(descriptor.configSchema) as JsonObject;
  const annotate = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) { value.forEach(annotate); return; }
    const object = value as Record<string, unknown>;
    // JSON Schema pattern uses Unicode-aware ECMA-262 semantics; retain this for form adapters.
    if (typeof object.pattern === "string") object["x-patternFlags"] = "u";
    Object.values(object).forEach(annotate);
  };
  annotate(schema);
  const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
  for (const [key, value] of Object.entries(descriptor.defaultConfig)) {
    if (properties?.[key] && properties[key].default === undefined) properties[key].default = structuredClone(value);
  }
  return schema;
}

function builtinUi(descriptor: NodeDescriptor, schema: Record<string, unknown>): Record<string, FieldUiMeta> {
  const fields = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  return Object.fromEntries(Object.entries(fields).map(([name, field], order) => {
    const dataKey = "flow_data_field_" + name;
    const formKey = "flow_form_" + name;
    const key = descriptor.family === "data" && tFor("zh", dataKey) !== dataKey ? dataKey : formKey;
    const label: LocalizedText = { zh: tFor("zh", key) === key ? name : tFor("zh", key),
      en: tFor("en", key) === key ? name : tFor("en", key) };
    const widget: FieldUiMeta["widget"] = name === "source" ? "code" : field.enum ? "select" :
      field.type === "number" || field.type === "integer" ? "number" : name === "model" ? "model" :
      ["instruction", "template", "message", "question", "value", "initial"].includes(name) ? "textarea" :
      field.type === "string" ? "text" : undefined;
    return [name, { label, order, ...(widget ? { widget } : {}),
      ...(["source", "path", "pattern", "template", "inputs"].includes(name) ? { mono: true } : {}) }];
  }));
}

/** Serializable built-in declarations; execution continues to use each descriptor's original Zod schema. */
export function builtinCatalogNodes(): ManifestNodeDecl[] {
  return listDescriptors().filter((descriptor) => descriptor.flowType.startsWith("flowspace/")).map((descriptor) => {
    if (descriptor.manifest) return structuredClone(descriptor.manifest);
    const configSchema = builtinSchema(descriptor);
    const operation = descriptor.portTemplates?.some((port) => port.kind === "fixed" && port.purpose === "tool");
    return {
      flowType: descriptor.flowType as ManifestNodeDecl["flowType"], version: descriptor.version, family: descriptor.family, icon: descriptor.icon,
      title: { zh: tFor("zh", descriptor.titleKey), en: tFor("en", descriptor.titleKey) },
      description: { zh: tFor("zh", descriptor.descKey), en: tFor("en", descriptor.descKey) },
      faces: descriptor.faces ??
        [...(descriptor.capabilities.resourceOnly ? [] : ["run" as const]), ...(operation ? ["tool" as const] : [])],
      configSchema, ui: builtinUi(descriptor, configSchema), ports: structuredClone(descriptor.portTemplates ?? descriptor.ports(descriptor.defaultConfig).map(port => ({ kind: "fixed" as const, ...port }))),
      capabilities: { ...descriptor.capabilities }, size: descriptor.size, quickCreate: descriptor.quickCreate,
    };
  });
}

function endpointPort(node: FlowNode, edge: FlowEdge, direction: "in" | "out", resolved: Map<string, PortSpec[]>): PortSpec | undefined {
  const id = (direction === "out" ? edge.sourcePort : edge.targetPort) ?? direction;
  if (node.kind === "flow") return (resolved.get(node.id) ?? portsOf(node))
    .find((port) => port.role === edge.kind && port.direction === direction && port.id === id);
  if (id !== direction) return undefined;
  return { id, direction, role: edge.kind, dataType: edge.kind === "event" ? "signal" :
    node.kind === "file" && direction === "out" ? "file" :
    node.kind === "board" && direction === "out" ? (edge.kind === "reference" && edge.sourceItemKey ? "record" : "list") : "text" };
}

/** Recompute ports alongside an edit, resetting disconnected generics and reclaiming unused grow slots. */
export function reconcileResolvedPorts(doc: Pick<FlowspaceDocument, "nodes" | "edges">, definitions = new Map<string, ManifestNodeDecl["ports"]>()): void {
  const dynamic = doc.nodes.filter((node) => {
    const descriptor = descriptorOf(node.flowType);
    return !!descriptor?.portTemplates && (!descriptor.faces?.includes("define") || definitions.has(node.id)) && (node.flowType?.startsWith("flowspace/") ||
      descriptor.configSchema.safeParse(node.config ?? descriptor.defaultConfig).success);
  });
  const nodes = new Map(doc.nodes.map((node) => [node.id, node]));
  const expanded = new Map<string, PortSpec[]>();
  for (const node of dynamic) {
    const descriptor = descriptorOf(node.flowType)!;
    const growth: PortSpec[] = [];
    for (const template of (definitions.get(node.id) ?? descriptor.portTemplates!)) {
      if (template.kind !== "grow") continue;
      let last = template.min - 2;
      for (const edge of doc.edges) {
        if (edge.kind !== template.role || (template.direction === "in" ? edge.target : edge.source) !== node.id) continue;
        const id = (template.direction === "in" ? edge.targetPort : edge.sourcePort) ?? template.direction;
        const suffix = id.startsWith(template.prefix) ? id.slice(template.prefix.length) : "";
        if (/^(0|[1-9][0-9]*)$/.test(suffix)) last = Math.max(last, Number(suffix));
      }
      const count = Math.min(template.max, Math.max(template.min, last + 2));
      for (let index = 0; index < count; index++) growth.push({
        id: template.prefix + index, role: template.role, direction: template.direction, dataType: "any",
      });
    }
    const config = node.flowType?.startsWith("flowspace/") ? { ...descriptor.defaultConfig, ...node.config } : node.config ?? descriptor.defaultConfig;
    try {
      expanded.set(node.id, evalPortTemplates((definitions.get(node.id) ?? descriptor.portTemplates!), config, { resolvedPorts: growth, maxPorts: definitions.has(node.id) ? 256 : undefined }));
    } catch (error) {
      if (definitions.has(node.id) || node.flowType?.startsWith("flowspace/")) throw error;
      // A declared dynamic field can become invalid after a pack update; diagnostics belong to the Host.
    }
  }
  for (let round = 0; round <= doc.nodes.length; round++) {
    let changed = false;
    for (const node of dynamic) {
      const ports = expanded.get(node.id);
      if (!ports) continue;
      const bindings: Record<string, ValueDataType> = {};
      for (const port of ports) {
        if (!port.typeGroup) continue;
        if (port.dataType !== "any") bindings[port.typeGroup] = port.dataType;
        for (const edge of doc.edges) {
          const isTarget = port.direction === "in";
          if (edge.kind !== port.role || (isTarget ? edge.target : edge.source) !== node.id ||
              ((isTarget ? edge.targetPort : edge.sourcePort) ?? port.direction) !== port.id) continue;
          const peer = nodes.get(isTarget ? edge.source : edge.target);
          if (!peer) continue;
          const peerPort = endpointPort(peer, edge, isTarget ? "out" : "in", expanded);
          let type = isTarget && edge.kind === "reference" && edge.snapshotContent ? edge.snapshotContent.dataType : peerPort?.dataType;
          if (isTarget && peer.kind === "agent" && edge.kind === "continuation" &&
              (port.dataType === "list" || port.dataType === "record")) type = port.dataType;
          if (type && type !== "any" && port.allowedTypes?.includes(type)) bindings[port.typeGroup] ??= type;
        }
      }
      const descriptor = descriptorOf(node.flowType)!;
      const config = node.flowType?.startsWith("flowspace/") ? { ...descriptor.defaultConfig, ...node.config } : node.config ?? descriptor.defaultConfig;
      const next = evalPortTemplates((definitions.get(node.id) ?? descriptor.portTemplates!), config,
        { resolvedPorts: ports, groupTypes: bindings });
      if (JSON.stringify(next) !== JSON.stringify(ports)) { expanded.set(node.id, next); changed = true; }
    }
    if (!changed) break;
  }
  for (const node of dynamic) {
    const ports = expanded.get(node.id);
    if (ports) node.resolvedPorts = ports;
  }
}
