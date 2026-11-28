import type { z } from "zod";
import type { ManifestNodeDecl, NodeCapabilities, PortSpec as ProtocolPortSpec, PortTemplate } from "../../sdk/index.ts";
import type { ContextSnapshot, DataCallTrace, FlowContent, FlowDataType, FlowNode, JsonObject, RunStep, StepTelemetry } from "../../types.ts";

export type PortRole = "continuation" | "reference" | "event";
export type DataType = FlowDataType;

export type ExecResult = (
  | { route?: string; routes?: string[]; output: string; source: ContextSnapshot;
      writeResult?: RunStep["writeResult"];
      cacheKey?: string;
      portOutputs?: Record<string, ContextSnapshot>;
      verdict?: RunStep["verdict"]; telemetry?: StepTelemetry; dataCalls?: DataCallTrace[] }
  | { awaiting: NonNullable<RunStep["human"]> }) & Pick<RunStep, "operation" | "operationResult">;

export interface ExecutionOptions {
  listLimit?: number;
  runId?: string;
  previous?: FlowContent;
  forceRerun?: boolean;
  yieldResult?(result: import("../../sdk/index.ts").JsonValue): Promise<void>;
  emit?(result: Exclude<ExecResult, { awaiting: unknown }>): Promise<void>;
  recordCall?(trace: DataCallTrace): Promise<void>;
}
export type NodeExecutor = (node: FlowNode, step: RunStep, signal: AbortSignal, options?: ExecutionOptions) => Promise<ExecResult>;

export interface PortSpec extends ProtocolPortSpec {}

export interface NodeDescriptor<C extends JsonObject = JsonObject> {
  flowType: string;
  version: number;
  family: "logic" | "data" | "trigger" | "human" | "exec" | "container";
  icon: string;
  titleKey: string;
  descKey: string;
  configSchema: z.ZodType<C>;
  defaultConfig: C;
  migrate?(old: unknown, fromVersion: number): C;
  ports(config: C): PortSpec[];
  size: { compact: [number, number]; full: [number, number] };
  capabilities: NodeCapabilities;
  rootWithoutInput?(config: C): boolean;
  checkStyle?: "branch" | "code";
  referenceValue?: "constant" | "variable";
  operationKind?: "git" | "terminal";
  faces?: import("../../sdk/index.ts").NodeFace[];
  portTemplates?: PortTemplate[];
  manifest?: ManifestNodeDecl;
  quickCreate: { canvas: boolean; afterContinuationOut?: boolean; afterReferenceOut?: boolean };
  experimental: true;
}
