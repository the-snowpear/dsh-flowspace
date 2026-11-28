import type {
  ContextMode,
  ContextSnapshot,
  FlowEdge,
  FlowNode,
  FlowspaceDocument,
  FlowspaceRun,
  FlowToken,
  RunStep,
  TeamReference,
} from "../types.ts";
import type { NodeExecutor } from "./nodes/types.ts";

export interface RuntimeAdapter {
  approveScript?(node: FlowNode, hash: string): Promise<void>;
  execute?: NodeExecutor;
  freezeContent?(source: ContextSnapshot, limit?: number, ownerSessionId?: string): Promise<ContextSnapshot>;
  hydrateContent?(source: ContextSnapshot): Promise<ContextSnapshot>;
  contextText?(sources: ContextSnapshot[], sessionId?: string): Promise<string>;
  ensure(node: FlowNode, fork?: ContextSnapshot, sessionTitle?: string): Promise<string>;
  send(step: RunStep): Promise<void>;
  retryCheck?(step: RunStep): Promise<void>;
  observeRequest?(sessionId: string, requestId: string): Promise<{ queued: boolean; started: boolean }>;
  cancel(step: RunStep): Promise<void>;
  capture(
    node: FlowNode,
    mode: ContextMode | "fork",
    seq?: number,
    output?: string,
  ): Promise<ContextSnapshot>;
  reference(node: FlowNode, edge?: FlowEdge, target?: FlowNode, limit?: number, document?: FlowspaceDocument): Promise<ContextSnapshot>;
  reconcile?(step: RunStep): Promise<Partial<RunStep>>;
  running?(): string[];
  isPlanModeActive?(sessionId: string): boolean | Promise<boolean>;
  teamReference?(sessionId: string): TeamReference | undefined;
  waitForTeam?(sessionId: string): Promise<void>;
}

export interface SchedulerStore {
  expandRun?(run: FlowspaceRun, participants: string[]): void | Promise<void>;
  neededPorts?(node: FlowNode, input: Pick<RunStep, "sources" | "sourcePorts">, connected: string[]): Promise<string[]>;
  document(): FlowspaceDocument;
  validateRun?(graph: Pick<FlowspaceDocument, "nodes" | "edges">, participantIds: readonly string[]): void;
  changed(): Promise<void>;
  deliver?(run: FlowspaceRun, edge: FlowEdge, token: FlowToken, scheduleWrite?: (source: ContextSnapshot) => Promise<void>): Promise<void>;
  variableReference?(run: FlowspaceRun, step: RunStep, node: FlowNode): ContextSnapshot;
  prepareStep?(run: FlowspaceRun, step: RunStep, node: FlowNode): Promise<void> | void;
  recordAccumulator?(run: FlowspaceRun, step: RunStep, node: FlowNode, source: ContextSnapshot): Promise<void>;
  toolsFor?(run: FlowspaceRun, step: RunStep): string[];
  bound(
    nodeId: string,
    sessionId: string,
    fork?: ContextSnapshot,
  ): Promise<void>;
  submitted(
    nodeId: string,
    task: string,
    isContinuation?: boolean,
  ): Promise<void>;
}

export interface SchedulerWatchHooks {
  onStepFinished?(run: FlowspaceRun, step: RunStep, ending: string): Promise<void> | void;
  onStepCancelled?(run: FlowspaceRun, step: RunStep): Promise<void> | void;
  onRunResumed?(run: FlowspaceRun): Promise<void> | void;
}

/** Host hooks used to withdraw agent approvals when a person handles a gate. */
export interface SchedulerControlHooks {
  onHumanAnswered?(run: FlowspaceRun, step: RunStep): void;
  onTokenHandled?(run: FlowspaceRun, token: FlowToken): void;
  onRunControl?(run: FlowspaceRun, action: "pause" | "resume" | "cancel"): void;
}

export const isActiveStep = (step: RunStep): boolean =>
  step.state === "queued" || step.state === "running" || step.state === "settling";

export const isPendingToken = (token: FlowToken): boolean =>
  !token.consumed && !token.dismissed;
