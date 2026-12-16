import { edgeAtInputPort } from "../../core/geometry.ts";
import { Select } from "../ui/Select.tsx";
import { terminalExec, gitExec } from "../../core/nodes/operations.ts";
import { agentAssembly, hasSlotPanel } from "./agentSlotLayout.ts";
import { referencePortId } from "./nodeReferenceSlots.ts";
import type { PortSpec } from "../../core/nodes/types.ts";
import { MessagePortButton } from "./MessagePortButton.tsx";
import { messagePortOf } from "../../core/messages.ts";
import type { MessageDragState } from "./canvasTypes.ts";
import { labelOf } from "../nodes/FlowShell.tsx";
import {
  useCallback,
  type Dispatch,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import type { SessionReference } from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  FlowEdge,
  FlowNode,
  FlowspaceDocument,
  FlowspaceSnapshot,
  TeamModelRoute,
  WorkspaceBrief,
  WorkspaceFilePreview,
  WorkspaceStructureBrief,
} from "../../types.ts";
import { connectionPort, occupiedGrowPort } from "../../core/connect.ts";
import { isContainer } from "../../core/containers.ts";
import { hasStatusPort, isTriggerNode, triggerKind } from "../../core/nodes/policy.ts";
import { descriptorOf, isExecutable, portsOf } from "../../core/nodes/registry.ts";
import { subtypeGroupOf, switchNodeSubtype } from "../../core/nodes/subtypeSwitch.ts";
import { isTeamNode } from "../../core/team.ts";
import type { CanvasBridge } from "../bridge.ts";
import { flowTitle } from "../catalog.ts";
import { NodeExplainChip } from "../components/NodeExplainChip.tsx";
import { portY, type Box } from "../geometry.ts";
import { getLanguage, t } from "../i18n.ts";
import { Icon, PortMark, kindIconName } from "../icons.tsx";
import { hasUnusedResult, LaneBadges } from "../nodes/FanoutView.tsx";
import { FlowCountdown } from "../nodes/index.ts";
import { Breakpoint } from "../nodes/PlayViews.tsx";
import { runtimeIndex } from "../sceneModel.ts";
import { nodeStatusOf } from "../SurfaceViews.tsx";
import { rowChildren } from "../childTree.ts";
import { roleCardModel, roleProblem, roleStateText, type RoleState } from "../roleCard.ts";
import { staffHover } from "../TeamCanvas.tsx";
import { AvatarStack, hueStyle, ModelChip, TeamAvatar, type SigilTone } from "../TeamControls.tsx";
import { draftSlots } from "../teamCrew.ts";
import type { PromptDialogSpec } from "../ui/PromptDialog.tsx";
import {
  checkDraggedWire,
  dictRoleLabel,
  wirePortIds,
  type PayloadPeekState,
} from "./canvasGraphOps.ts";
import type {
  CardActionHandlers,
  ConnectingState,
  ConnectSession,
} from "./canvasTypes.ts";
import { AgentElapsed, AgentNodeBody } from "./cards/AgentNodeBody.tsx";
import { displayHeading } from "./cards/DisplayNodeBody.tsx";
import { displayInputEdge } from "../../core/display.ts";
import { agentTaskLaunch } from "./agentCardModel.ts";
import { referenceTitle } from "../../core/document.ts";
import { hasPendingPrompt } from "../../core/agentSlots.ts";
import {
  renderBasicNodeFullBody,
  renderNodeCompactBody,
} from "./cards/BasicNodeBodies.tsx";
import { CardBody, type CardRenderer, type CardUiState } from "./ViewportCard.tsx";
import type { CanvasInteractionStore } from "./interactionStore.ts";

const directorAnimationSeen = new Set<string>();

const ROLE_TONE: Record<RoleState, SigilTone> = {
  working: "running", blocked: "failed", loose: "idle", ready: "ready", vacant: "ready", idle: "ready",
};

export interface UseNodeCardRendererOptions {
  doc: FlowspaceDocument;
  docRef: MutableRefObject<FlowspaceDocument>;
  areaRef: RefObject<HTMLDivElement>;
  vpSizeRef: MutableRefObject<{ width: number; height: number }>;
  connectingRef: MutableRefObject<ConnectingState | null>;
  isDraggingRef: MutableRefObject<boolean>;
  interactionStore: CanvasInteractionStore;
  contentIndex: {
    nodesById: Map<string, FlowNode>;
    referenceSources: Set<string>;
  };
  edgeIndex: {
    incoming: Map<string, FlowEdge[]>;
    outgoing: Map<string, FlowEdge[]>;
  };
  crewNodes: FlowNode[];
  staffed: Set<string>;
  cardActions: CardActionHandlers;
  workspaces: WorkspaceBrief[];
  projectStructures: WorkspaceStructureBrief[];
  activeWorkspaceId: string;
  workspaceFilesList: string[];
  activeWorkspaceCwd: string | undefined;
  bridge: CanvasBridge;
  reportError: (err: unknown) => void;
  renderConversation: (node: FlowNode | undefined, reference: SessionReference) => ReactNode;
  onPresenceChange: (sessionId: string, mounted: boolean) => void;
  passesNodeFilter: (node: FlowNode | undefined) => boolean;
  connectSession: ConnectSession | null;
  messageDrag: MessageDragState | null;
  staffDragSession: { roleId?: string; teamId?: string } | null;
  modelRoutes: TeamModelRoute[];
  languageRevision: number;
  openTeam: (nodeId: string, rowId?: string) => void;
  setHoveredEdgeId: Dispatch<SetStateAction<string | null>>;
  setEditingNodeId: Dispatch<SetStateAction<string | null>>;
  setPaletteDialog: Dispatch<
    SetStateAction<{ targetNodeId: string | null; query: string; index: number } | null>
  >;
  setPayloadPeek: Dispatch<SetStateAction<PayloadPeekState | null>>;
  setQuoteState: Dispatch<SetStateAction<{ nodeId: string; text: string } | null>>;
  setFormModal: Dispatch<SetStateAction<PromptDialogSpec | null>>;
  setFileInputDrafts: Dispatch<SetStateAction<Record<string, string>>>;
  setFileModal: Dispatch<SetStateAction<WorkspaceFilePreview | null>>;
}

export function useNodeCardRenderer({
  doc,
  docRef,
  areaRef,
  vpSizeRef,
  connectingRef,
  isDraggingRef,
  interactionStore,
  contentIndex,
  edgeIndex,
  crewNodes,
  staffed,
  cardActions,
  workspaces,
  projectStructures,
  activeWorkspaceId,
  workspaceFilesList,
  activeWorkspaceCwd,
  bridge,
  reportError,
  renderConversation,
  onPresenceChange,
  passesNodeFilter,
  connectSession,
  messageDrag,
  staffDragSession,
  modelRoutes,
  languageRevision,
  openTeam,
  setHoveredEdgeId,
  setEditingNodeId,
  setPaletteDialog,
  setPayloadPeek,
  setQuoteState,
  setFormModal,
  setFileInputDrafts,
  setFileModal,
}: UseNodeCardRendererOptions): CardRenderer {
  return useCallback(
    (
      node: FlowNode,
      placement: "canvas" | "window" | "conversation",
      snapshot: FlowspaceSnapshot | null,
      box: Box,
      semantic?: boolean,
      prewarmFull?: boolean,
      contentVersion?: object,
      branchOffset = 0,
      ui?: CardUiState,
    ) => {
      const nodesById = contentIndex.nodesById;
      const runtime = runtimeIndex(snapshot);
      const {
        editNode,
        selectNode,
        showToast,
        openNodeContextMenu,
        startNodeMove,
        startResize,
        startPortDrag,
        startInputEdgeDrag,
        openAnchoredMenu,
        extractDisplayFrom,
        toggleNodeForm,
        stopNode,
        returnWindow,
        openWindow,
        openInputHub,
        scheduleCloseInputHub,
        startStaffDrag,
        startMessageDrag,
        launchScope,
      } = cardActions;

      const diagnostics = runtime.nodeDiagnostics.get(node.id);
      const awaiting = runtime.awaiting.get(node.id);
      const flowRun =
        node.kind === "flow"
          ? awaiting?.run ?? runtime.latestRun.get(node.id)
          : undefined;
      const breakpoint = runtime.breakpoints.get(node.id);
      const waitingHuman = awaiting?.step.human;
      const waitingWatch = awaiting?.step.watching;
      const state =
        waitingHuman || waitingWatch || breakpoint
          ? "waiting"
          : node.kind === "agent" || node.kind === "flow"
            ? nodeStatusOf(snapshot, node.id)
            : "";
      const waitingGates =
        node.kind === "agent" ? runtime.waiting.get(node.id) ?? [] : [];
      const live = runtime.live.get(node.id);
      const isSelected = Boolean(ui?.selected);
      const presentationFocus = Boolean(snapshot?.presentation?.nodeIds.includes(node.id));
      const directorAnimated = Boolean(
        node.authoredByDirectorNodeId &&
        node.directorRevision !== undefined &&
        !doc.settings.reducedMotion &&
        !directorAnimationSeen.has(`${node.id}:${node.directorRevision}`),
      );
      if (directorAnimated) directorAnimationSeen.add(`${node.id}:${node.directorRevision}`);
      const directorLayerMemo = new Map<string, number>();
      const directorLayerOf = (id: string, seen = new Set<string>()): number => {
        const cached = directorLayerMemo.get(id);
        if (cached !== undefined) return cached;
        if (seen.has(id)) return 0;
        seen.add(id);
        const depth = Math.max(-1, ...(edgeIndex.incoming.get(id) ?? [])
          .filter((edge) => edge.kind === "continuation")
          .map((edge) => directorLayerOf(edge.source, seen))) + 1;
        seen.delete(id);
        directorLayerMemo.set(id, Math.max(0, depth));
        return Math.max(0, depth);
      };
      const directorLayer = node.authoredByDirectorNodeId ? directorLayerOf(node.id) : 0;
      const compact = placement === "canvas" && Boolean(box.compact);
      const masterHead =
        !!node.masterOf &&
        !!edgeIndex.incoming
          .get(node.id)
          ?.some(
            (edge) =>
              !edge.generatedBy &&
              edge.kind === "continuation" &&
              edge.source === node.masterOf,
          );
      const laneItem =
        node.generatedBy && node.laneIndex !== undefined && node.itemTitle
          ? t("flow_lane_item_name", {
              n: node.laneIndex + 1,
              item: node.itemTitle,
            })
          : undefined;
      const heading =
        node.kind === "board" &&
        !node.customTitle &&
        (node.title === "任务看板" || node.title === "Task board")
          ? t("newBoard")
          : node.kind === "display"
            ? displayHeading(node, docRef.current)
            : node.title;

      const roleCard = node.kind === "role" ? roleCardModel(node, crewNodes, snapshot, modelRoutes) : undefined;

      let style: React.CSSProperties | undefined;
      if (placement === "window" && node.window) {
        const aw = areaRef.current?.clientWidth || vpSizeRef.current.width;
        const ah = areaRef.current?.clientHeight || vpSizeRef.current.height;
        const win = node.window;
        const rect =
          win.snap === "left"
            ? { x: 0, y: 0, w: aw / 2, h: ah }
            : win.snap === "right"
              ? { x: aw / 2, y: 0, w: aw / 2, h: ah }
              : win.snap === "max"
                ? { x: 0, y: 0, w: aw, h: ah }
                : win;
        style = {
          left: rect.x,
          top: rect.y,
          width: rect.w,
          height: rect.h,
          zIndex: win.z ?? 12,
        };
      } else if (placement === "canvas") {
        style = {
          left: box.x,
          top: box.y,
          width: box.w,
          height: box.h,
        };
      }
      if (roleCard) style = { ...style, ...hueStyle(roleCard.model) };
      if (directorAnimated && !doc.settings.reducedMotion) {
        style = { ...style, "--director-layer-delay": `${Math.min(directorLayer, 24) * 70}ms` } as React.CSSProperties;
      }

      const dragDirection =
        connectSession?.anchor.direction === "in" ? "out" : "in";
      const available = (kind: FlowEdge["kind"], portId: string) =>
        connectSession?.kind === kind &&
        !connectSession.fromIds.includes(node.id) &&
        connectSession.fromIds.some((id) => {
          const fixed = nodesById.get(id);
          return (
            fixed &&
            checkDraggedWire(
              fixed,
              node,
              kind,
              connectSession.anchor,
              portId,
              docRef.current.edges,
            ).ok
          );
        });

      const renderPort = (
        kind: FlowEdge["kind"],
        direction: "in" | "out",
        portId: string = direction,
        label?: string,
        slots?: PortSpec[],
      ) => {
        const center = portY(
          node,
          kind,
          compact,
          portId,
          branchOffset,
          undefined,
          direction,
        );
        const socketY = portY(
          node,
          kind,
          compact,
          portId,
          branchOffset,
          box.h,
          direction,
        );
        if (kind !== "reference" && socketY !== center) return null;
        const input = direction === "in";
        const errorPort = node.kind === "agent" && kind === "continuation" && !input && portId === "error";
        const writePort = input && kind === "continuation" && isContainer(node);
        const edges =
          (input ? edgeIndex.incoming : edgeIndex.outgoing).get(node.id) ?? [];
        const atPort = edges.filter((edge) =>
          input
            ? (kind === "reference" && slots
                ? edge.kind === "reference"
                : kind === "reference"
                  ? edge.kind === "reference" && referencePortId(edge, node, "in") === portId
                  : edgeAtInputPort(node, edge, kind, portId))
            : edge.kind === kind &&
              (slots || (kind === "reference" ? referencePortId(edge, node, "out") : edge.sourcePort ?? direction) === portId),
        );
        const incoming = input
          ? atPort.filter((edge) =>
              passesNodeFilter(nodesById.get(edge.source)),
            )
          : [];
        const lastEdge = incoming.at(-1);
        const multi = incoming.length > 1;
        const slotPanel = !!slots || hasSlotPanel(node) && input && kind === "reference" && placement === "canvas";
        const panelOpen = slotPanel && ui?.hubKind === kind && ui.hubDirection === direction;
        const linked =
          atPort.length > 0 ||
          (kind === "reference" &&
            (input
              ? node.kind === "display" && !!edgeIndex.incoming.get(node.id)?.some(edge => edge.kind === "reference")
              : contentIndex.referenceSources.has(node.id)));
        const fromHere = connectSession?.fromIds.includes(node.id);
        const target =
          connectSession &&
          direction === dragDirection &&
          ((slots ? slots.some(port => available(kind, port.id)) : available(kind, portId)) ||
            (input && kind === "continuation" && available("event", portId)));
        const name =
          (writePort ? t("flow_write_input") : label) ??
          (kind === "reference"
            ? t(input ? "refInput" : "refOutput")
            : t(input ? "contInput" : "contOutput"));
        const type = !slots && connectionPort(node, kind, direction, portId)?.dataType;
        const portName = type ? `${name} · ${t("flow_data_" + type)}` : name;
        const title = lastEdge
          ? `${portName} (${incoming.length}) · ${t("dragInputTip")}`
          : portName;
        return (
          <button
            type="button"
            key={`${kind}-${direction}-${portId}`}
            data-node-id={node.id}
            data-port-id={portId}
            data-ref-hub={slots ? "" : undefined}
            data-port-kind={kind}
            data-port-direction={direction}
            data-edge-id={!multi && lastEdge ? lastEdge.id : undefined}
            className={[
              "port",
              `port-${kind}`,
              `port-${direction}`,
              errorPort && "fs-agent-error-port",
              writePort && "fs-container-write-port",
              linked && "is-linked",
              lastEdge && !connectSession && "is-draggable-in",
              multi && "is-multi",
              (panelOpen || multi && !slotPanel && ui?.hubKind === kind && ui.hubPortId === portId) && "is-hub-open",
              slotPanel && "is-slot-port",
              fromHere &&
                connectSession?.kind === kind &&
                direction === (connectSession.anchor.direction ?? "out") &&
                portId ===
                  ((input
                    ? connectSession.anchor.targetPort
                    : connectSession.anchor.sourcePort) ?? direction) &&
                "is-dragging-origin",
              target && "port-target",
              target && (slots ? slots.some(port => port.id === ui?.snapPortId) : ui?.snapPortId === portId) && "is-snap-locked",
            ]
              .filter(Boolean)
              .join(" ")}
            style={{ "--port-y": `${socketY}px` } as React.CSSProperties}
            title={title}
            aria-label={title}
            aria-expanded={slotPanel ? panelOpen : undefined}
            onFocus={() => { if (slotPanel) openInputHub(node.id, kind, direction, portId); }}
            onBlur={event => {
              if (slotPanel && !(event.relatedTarget instanceof Element && event.relatedTarget.closest(`[data-agent-slot-panel="${node.id}"]`))) scheduleCloseInputHub();
            }}
            onKeyDown={(event) => {
              if (!slotPanel) return;
              if (event.key === "Escape") { event.stopPropagation(); scheduleCloseInputHub(0); }
              if (event.key === "ArrowRight" || event.key === "Enter" || event.key === " ") {
                event.preventDefault(); event.stopPropagation(); openInputHub(node.id, kind, direction, portId);
                requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-agent-slot-panel="${CSS.escape(node.id)}"] :is([tabindex="0"],button)`)?.focus());
              }
            }}
            onPointerEnter={() => {
              if (slotPanel && !connectingRef.current) { openInputHub(node.id, kind, direction, portId); return; }
              if (connectingRef.current || isDraggingRef.current ||
                interactionStore.getDrag() || interactionStore.getMarquee() || !lastEdge)
                return;
              if (multi && kind !== "reference") openInputHub(node.id, kind, "in", portId);
              else setHoveredEdgeId(lastEdge.id);
            }}
            onPointerLeave={event => {
              if (slotPanel && event.relatedTarget instanceof Element && event.relatedTarget.closest(
                `[data-agent-slot-panel="${node.id}"], [data-agent-slot-corridor="${node.id}"]`,
              )) return;
              if (slotPanel || multi) scheduleCloseInputHub();
              else if (lastEdge)
                setHoveredEdgeId((prev) => (prev === lastEdge.id ? null : prev));
            }}
            onPointerDown={(ev) => {
              if (input && lastEdge && !slots) startInputEdgeDrag(ev, lastEdge);
              else if (connectionPort(node, kind, direction, portId)) {
                startPortDrag(
                  ev,
                  [node.id],
                  kind,
                  undefined,
                  undefined,
                  portId,
                  direction,
                );
              }
            }}
          >
            {errorPort ? <svg className="fs-agent-error-mark" viewBox="0 0 20 20" aria-hidden="true">
              <circle cx="10" cy="10" r="3" />
              <path d="M10 6v5 M10 13h.01" />
            </svg> : slots ? <><PortMark kind={kind} />{atPort.length > 0 && <small className="fs-ref-port-count">{atPort.length}</small>}</> : writePort ? <Icon name="edit" /> : multi ? (
              <span className="port-multi-count">{incoming.length}</span>
            ) : (
              <PortMark kind={kind} />
            )}
          </button>
        );
      };

      const nodeSteps = runtime.steps.get(node.id) ?? [];
      const missingEmission = runtime.missingEmissions.get(node.id);
      const emissionReminder = (compactView: boolean) =>
        missingEmission && (
          <button
            type="button"
            className={
              compactView
                ? "text-button compact-overview-detail"
                : "button button-quiet"
            }
            title={t("flow_emit_missing")}
            onClick={(event) => {
              event.stopPropagation();
              void bridge
                .remindEmission(missingEmission.runId, missingEmission.step.id)
                .catch(reportError);
            }}
          >
            {t("flow_emit_remind")}
          </button>
        );
      const latestOutput =
        live?.output || nodeSteps.filter((s) => s.output).at(-1)?.output || "";
      const recentOperatorActivity = snapshot?.controlAudit?.filter(
        (entry) =>
          entry.actorRole === "operator" &&
          entry.at >= Date.now() - 8000 &&
          (entry.targetIds.includes(node.id) || entry.actorNodeId === node.id),
      ).at(-1);
      const incoming = edgeIndex.incoming.get(node.id) ?? [];
      const incomingRefs = incoming.filter(
        (e) => e.kind === "reference" && e.target === node.id && !!nodesById.get(e.source),
      );
      const hasForkInbound = Boolean(node.sessionOrigin?.fork);
      const executable = isExecutable(node);
      const subtypeGroup = node.kind === "flow" ? subtypeGroupOf(node.flowType) : undefined;

      const roleText = node.roleLabel
        ? dictRoleLabel(node.roleLabel)
        : undefined;
      // Full Agent header (agent.md §4.2): line one carries title, status and the main action; line two says who it is.
      // Port offsets in portY are fixed: line one centres on the continuation ports, line two on the error port.
      const agentFull = node.kind === "agent" && !compact;
      const agentReferences = node.kind === "agent" && incomingRefs.length ? agentAssembly(doc, node.id).references : [];
      const identityRef = agentReferences.find((reference) => reference.slot === "identity");
      const identityName = identityRef ? referenceTitle(identityRef.source, identityRef.edge).trim() : "";
      const controlRoleLabel = node.canvasRole
        ? t(node.canvasRole === "operator" ? "control_operator" : "control_director")
        : "";
      const agentSubtitle = [identityName, roleText, controlRoleLabel !== heading ? controlRoleLabel : ""]
        .filter(Boolean)
        .join(" · ");
      const headerState = waitingGates.length ? "waiting" : state;
      const activeStep = nodeSteps.findLast((step) => step.state === "running" || step.state === "settling");
      const runningSince = state === "running" || state === "settling"
        ? activeStep?.startedAt ?? activeStep?.createdAt
        : undefined;
      const queuedCount = node.kind === "agent" ? nodeSteps.filter((step) => step.state === "queued").length : 0;
      // ▶ sends the task; with neither a task nor a pending prompt message it points at the task box instead.
      const runAgent = () => {
        const current = docRef.current.nodes.find((item) => item.id === node.id) ?? node;
        const pendingPrompt = hasPendingPrompt(docRef.current, agentAssembly(docRef.current, node.id).references, snapshot?.sourceVersions);
        if (!current.instruction.trim() && !pendingPrompt) {
          editNode(node.id, { tab: "task" });
          showToast(t("agent_card_need_task"));
          requestAnimationFrame(() => requestAnimationFrame(() =>
            document.querySelector<HTMLElement>(`[data-agent-task="${CSS.escape(node.id)}"]`)?.focus()));
          return;
        }
        editNode(node.id, { tab: "conversation" });
        launchScope(agentTaskLaunch(current, "single"));
      };
      const isTeam = isTeamNode(node, staffed);
      const team = node.sessionId
        ? snapshot?.teams?.[node.sessionId]
        : undefined;
      const blueprint = node.teamRef
        ? snapshot?.teamBlueprints?.find(
            (item) => item.id === node.teamRef?.teamId,
          )
        : undefined;
      const teamModel =
        team?.leadModel ?? blueprint?.lead.model ?? node.teamConfig?.model;
      const completedTasks =
        team?.tasks.filter((task) => task.status === "completed").length ?? 0;
      const teamSlots = isTeam
        ? team?.slots ?? draftSlots(node, crewNodes, snapshot)
        : [];
      const teamSlotCount = t("teamSlotCount", { count: teamSlots.length });
      const teamStack = teamSlots.map((slot) => {
        const staff = slot.nodeId ? nodesById.get(slot.nodeId) : undefined;
        return {
          key: slot.slotId,
          label: slot.label,
          model: slot.model.model ? slot.model : undefined,
          warn: !!staff && !!roleProblem(staff, snapshot, modelRoutes),
        };
      });
      const openRoleMember = (sessionId?: string) => {
        if (node.staffOf) openTeam(node.staffOf, sessionId);
      };
      const roleWorking = roleCard?.state === "working";
      // Native children that hang in this agent's own row; members in a slot show on their role card or Crew tab.
      const childCount =
        node.kind === "agent" && node.sessionId
          ? rowChildren(node.sessionId, snapshot?.subagents ?? [], team).length
          : 0;

      const renderCompactBody = () =>
        renderNodeCompactBody({
          node,
          semantic,
          doc: docRef.current,
          snapshot,
          bridge,
          flowRun,
          state,
          waitingGates,
          latestOutput,
          workspaces,
          isTeam,
          team,
          completedTasks,
          roleCard,
          emissionReminder: emissionReminder(true),
          reportError,
        });

      const renderFullBody = () => {
        if (node.kind === "agent") {
          return (
            <AgentNodeBody
              node={node}
              placement={placement}
              doc={doc}
              snapshot={snapshot}
              nodesById={nodesById}
              crewNodes={crewNodes}
              workspaces={workspaces}
              projectStructures={projectStructures}
              activeWorkspaceId={activeWorkspaceId}
              bridge={bridge}
              cardActions={cardActions}
              state={state}
              live={live}
              nodeSteps={nodeSteps}
              waitingGates={waitingGates}
              incomingRefs={incomingRefs}
              references={agentReferences}
              incomingEdges={incoming}
              diagnostics={diagnostics}
              edgeDiagnostics={runtime.edgeDiagnostics}
              runAgent={runAgent}
              breakpointView={breakpoint ? <Breakpoint run={breakpoint.run} step={breakpoint.step} bridge={bridge} /> : null}
              setHoveredEdgeId={setHoveredEdgeId}
              hasForkInbound={hasForkInbound}
              latestOutput={latestOutput}
              isTeam={isTeam}
              staffed={staffed}
              teamSlots={teamSlots}
              rowChildren={childCount}
              modelRoutes={modelRoutes}
              ui={ui}
              emissionReminder={emissionReminder(false)}
              openTeam={openTeam}
              reportError={reportError}
              renderConversation={renderConversation}
              onPresenceChange={onPresenceChange}
              setEditingNodeId={setEditingNodeId}
              setPaletteDialog={setPaletteDialog}
              setPayloadPeek={setPayloadPeek}
              setQuoteState={setQuoteState}
            />
          );
        }
        return renderBasicNodeFullBody({
          node,
          placement,
          box,
          doc,
          liveDoc: docRef.current,
          snapshot,
          nodesById,
          outgoingEdges: edgeIndex.outgoing.get(node.id) ?? [],
          flowRun,
          bridge,
          cardActions,
          roleCard,
          openRoleMember,
          modelRoutes,
          workspaceFilesList,
          activeWorkspaceCwd,
          ui,
          reportError,
          setFormModal,
          setFileInputDrafts,
          setFileModal,
        });
      };

      const renderStaffPort = () => (
        <button
          type="button"
          className="fs-staff-port"
          data-staff-team={node.id}
          title={t("teamStaffPort")}
          aria-label={t("teamStaffPort")}
          onPointerDown={(ev) => startStaffDrag(ev, { teamId: node.id })}
        >
          <Icon name="person" />
          {teamSlots.length > 0 && <small>{teamSlots.length}</small>}
        </button>
      );
      const renderStaffSocket = () => (
        <button
          type="button"
          className="fs-staff-socket"
          data-staff-role={node.id}
          data-staffed={roleCard?.lead ? "" : undefined}
          data-staff-id={node.id}
          title={t("teamStaffSocket")}
          aria-label={t("teamStaffSocket")}
          onPointerDown={(ev) => startStaffDrag(ev, { roleId: node.id })}
        >
          <i />
        </button>
      );

      return (
        <section
          key={`${placement}-${node.id}`}
          data-node-card={node.id}
          data-fs-semantic={semantic || undefined}
          data-staff-id={node.kind === "role" ? node.id : undefined}
          data-staff-target={
            staffDragSession &&
            node.id !== (staffDragSession.roleId ?? staffDragSession.teamId) &&
            node.kind === (staffDragSession.roleId ? "agent" : "role")
              ? ""
              : undefined
          }
          data-staff-snap={ui?.staffSnapped ? "" : undefined}
          data-children={
            childCount > 0 && node.subAgentsExpanded !== false
              ? ""
              : undefined
          }
          {...(node.kind === "role" ? staffHover(node.id) : {})}
          tabIndex={0}
          aria-label={heading}
          style={style}
          className={[
            "node",
            `node-${node.kind}`,
            node.kind === "flow" && "fsx-motion",
            isTeam ? "node-team" : "",
            roleWorking ? "is-role-running" : "",
            compact ? "compact" : "full",
            placement === "window" ? "floating-window" : "",
            placement === "conversation" ? "conversation-agent" : "",
            isSelected ? "selected" : "",
            node.canvasRole ? `canvas-${node.canvasRole}` : "",
            directorAnimated ? "fs-director-build-in" : "",
            presentationFocus ? "director-presentation-focus" : "",
            connectSession?.fromIds.includes(node.id)
              ? "is-dragging-source"
              : connectSession &&
                  !wirePortIds(node, connectSession.kind, dragDirection).some(
                    (id) => available(connectSession.kind, id),
                  )
                ? "is-invalid-target"
                : "",
            state ? `status-${state}` : "",
            diagnostics?.length ? "fs-needs-repair" : "",
            node.removed ? "fs-lane-removed" : "",
            node.pinned ? "is-pinned" : "",
            waitingGates.length || waitingHuman ? "needs-confirmation" : "",
            executable && node.runMode && node.runMode !== "auto"
              ? `run-mode-${node.runMode}`
              : "",
            executable && node.runMode === "bypass" ? "is-bypassed" : "",
            executable && node.runMode === "off" ? "is-muted" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          data-flow-family={
            node.kind === "flow"
              ? descriptorOf(node.flowType)?.family
              : undefined
          }
          data-flow-operation={
            node.flowType === terminalExec.flowType
              ? "terminal"
              : node.flowType === gitExec.flowType
                ? "git"
                : undefined
          }
          data-run-mode={executable ? node.runMode : undefined}
          onFocusCapture={(ev) => {
            if (
              (ev.target as HTMLElement).closest(
                "input,textarea,select,[contenteditable=true]",
              )
            ) {
              setEditingNodeId(node.id);
            }
          }}
          onBlurCapture={(ev) => {
            if (!ev.currentTarget.contains(ev.relatedTarget as Node | null)) {
              setEditingNodeId((current) =>
                current === node.id ? null : current,
              );
            }
          }}
          onPointerDown={(ev) => {
            if (
              !(ev.target as HTMLElement).closest(
                "button, input, textarea, select, a, .fs-embedded",
              )
            ) {
              selectNode(node.id, ev.shiftKey);
            }
          }}
          onContextMenu={(ev) => {
            if ((ev.target as HTMLElement).closest(".fs-embedded")) return;
            ev.preventDefault();
            ev.stopPropagation();
            const selText = window.getSelection()?.toString().trim();
            if (selText && (node.kind === "agent" || node.kind === "display")) {
              // A selection quoted from a display is still an excerpt of the display's own source.
              const quoteSource = node.kind === "display"
                ? displayInputEdge(docRef.current, node.id)?.source ?? node.id : node.id;
              openAnchoredMenu({ x: ev.clientX, y: ev.clientY }, [
                {
                  label: t("quoteSelection"),
                  icon: "quote",
                  fn: () =>
                    extractDisplayFrom(quoteSource, selText, node.kind === "agent" ? live?.seq : undefined, true),
                },
              ]);
              return;
            }
            openNodeContextMenu(node, { x: ev.clientX, y: ev.clientY });
          }}
        >
          {(state === "running" || state === "settling") && (
            /* A comet of light travelling the rounded border at constant speed:
               a long faint tail plus a bright head, both dash-offset animated. */
            <svg className="node-aura" aria-hidden="true">
              <rect className="aura-tail" pathLength={1000} />
              <rect className="aura-head" pathLength={1000} />
            </svg>
          )}
          <header
            className="node-header"
            onPointerDown={(ev) => {
              if ((ev.target as HTMLElement).closest("button, input")) return;
              ev.stopPropagation();
              startNodeMove(ev, node.id);
            }}
            onDoubleClick={(ev) => {
              if ((ev.target as HTMLElement).closest("input")) return;
              if (isTeam) openTeam(node.id);
              else toggleNodeForm(node.id);
            }}
          >
            {isTeam ? (
              <button
                type="button"
                className="node-avatar fs-team-avatar"
                title={t("teamEnter")}
                aria-label={t("teamEnter")}
                style={hueStyle(teamModel)}
                onClick={() => openTeam(node.id)}
              >
                <Icon name="team" />
              </button>
            ) : roleCard ? (
              <span className="node-avatar fs-role-avatar">
                <TeamAvatar
                  label={node.title}
                  seed={node.slotId ?? node.title}
                  model={roleCard.model}
                  size="sm"
                  tone={ROLE_TONE[roleCard.state]}
                  active={roleWorking}
                />
              </span>
            ) : (
              <span
                className={`node-avatar ${node.kind === "agent" ? "agent-avatar" : ""}`}
                data-identity={identityName ? "" : undefined}
                title={identityName || undefined}
              >
                {identityName ? (
                  <b className="fs-agent-initial" aria-hidden="true">{Array.from(identityName)[0]}</b>
                ) : (
                  <Icon name={node.canvasRole === "director" ? "lead" : kindIconName(node.kind, node.flowType)} />
                )}
              </span>
            )}
            <div className="node-heading">
              {node.kind === "role" && !compact ? (
                <input
                  className="fs-role-title"
                  value={node.title}
                  aria-label={t("teamRoleName")}
                  placeholder={t("teamRoleUntitled")}
                  spellCheck={false}
                  onFocus={() => setEditingNodeId(node.id)}
                  onBlur={() => setEditingNodeId(null)}
                  onChange={(ev) =>
                    editNode(node.id, {
                      title: ev.target.value,
                      customTitle: true,
                    })
                  }
                />
              ) : (
                <strong
                  title={laneItem ? heading + " · " + laneItem : heading}
                >
                  {compact && laneItem ? laneItem : heading}
                </strong>
              )}
              {agentFull ? (
                <span className="fs-agent-subtitle">
                  {isTeam ? (
                    <small className="fs-team-node-summary">
                      <span title={teamSlotCount}>
                        {teamStack.length > 0 && <AvatarStack items={teamStack} max={4} />}
                        {teamSlotCount}
                      </span>
                      {teamModel && <span><ModelChip model={teamModel} quiet /></span>}
                    </small>
                  ) : (
                    <span className="fs-agent-subtitle-text" title={agentSubtitle || undefined}>
                      {agentSubtitle || t("agent_card_identity_none")}
                    </span>
                  )}
                  {laneItem && <span className="fs-agent-flag" title={laneItem}>{laneItem}</span>}
                  {waitingWatch && (
                    <span className="fs-watch-waiting-capsule" title={waitingWatch.summary}>
                      {t("ctrl_watch_wait_targets", { count: waitingWatch.targetRunIds.length })}
                      {waitingWatch.resumeRequired && awaiting && (
                        <button
                          type="button"
                          className="fs-watch-resume-button"
                          onClick={() => bridge.resumeWatchedStep(awaiting.run.id, awaiting.step.id).catch(reportError)}
                        >
                          {t("ctrl_resume_watch")}
                        </button>
                      )}
                    </span>
                  )}
                  {node.sessionId && runtime.taintedSessions.has(node.sessionId) && (
                    <span className="fs-agent-flag is-warn" title={t("flow_taint_session_hint")}>{t("flow_taint_badge")}</span>
                  )}
                  {!!diagnostics?.length && (
                    <span className="fs-agent-flag is-danger" title={diagnostics.map((item) => item.message).join("\n")}>
                      {t("flow_graph_repair")}
                    </span>
                  )}
                  {(node.runMode === "bypass" || node.runMode === "off") && (
                    <span className="fs-agent-flag" title={t(`runMode_${node.runMode}_hint`)}>{t(`runMode_${node.runMode}`)}</span>
                  )}
                </span>
              ) : waitingWatch ? (
                <span className="fs-watch-waiting-capsule" title={waitingWatch.summary}>
                  {t("ctrl_watch_wait_targets", { count: waitingWatch.targetRunIds.length })}
                  {waitingWatch.resumeRequired && awaiting && (
                    <button
                      type="button"
                      className="fs-watch-resume-button"
                      onClick={() => bridge.resumeWatchedStep(awaiting.run.id, awaiting.step.id).catch(reportError)}
                    >
                      {t("ctrl_resume_watch")}
                    </button>
                  )}
                </span>
              ) : laneItem && !compact ? (
                <small title={laneItem}>{laneItem}</small>
              ) : waitingHuman?.deadline !== undefined ? (
                <FlowCountdown deadline={waitingHuman.deadline} />
              ) : node.kind === "role" ? null : isTeam ? (
                !(team && compact) && (
                  <small className="fs-team-node-summary">
                    <span title={teamSlotCount}>
                      {teamStack.length > 0 && (
                        <AvatarStack items={teamStack} max={4} />
                      )}
                      {teamSlotCount}
                    </span>
                    {teamModel && (
                      <span>
                        <ModelChip model={teamModel} quiet />
                      </span>
                    )}
                  </small>
                )
              ) : (
                !compact && roleText && <small>{roleText}</small>
              )}
              {node.canvasRole && !compact && !agentFull &&
                heading !== t(node.canvasRole === "operator" ? "control_operator" : "control_director") && (
                <small className={`fs-control-role-badge fs-control-role-${node.canvasRole}`}>
                  {t(node.canvasRole === "operator" ? "control_operator" : "control_director")}
                </small>
              )}
            </div>
            {roleCard && roleStateText(roleCard) && (
              <span className="fs-role-state" data-state={roleCard.state}>{roleStateText(roleCard)}</span>
            )}
            {compact && node.kind === "agent" && (
              <span className={`fs-agent-state status status-${headerState}`}>
                <i />
                <span>{t(headerState)}</span>
              </span>
            )}
            {!agentFull && node.kind === "agent" && node.sessionId && runtime.taintedSessions.has(node.sessionId) &&
              <span className="fs-taint-badge" title={t("flow_taint_session_hint")}>{t("flow_taint_badge")}</span>}
            {!agentFull && !!diagnostics?.length && <span className="fs-repair-badge" title={diagnostics.map(item => item.message).join("\n")}>
              {t("flow_graph_repair")}
            </span>}
            {recentOperatorActivity && (
              <span
                className="fs-operator-cursor"
                title={`${recentOperatorActivity.tool} · ${recentOperatorActivity.summary}`}
                aria-label={`${recentOperatorActivity.tool} · ${recentOperatorActivity.summary}`}
              >
                <i />
                {recentOperatorActivity.summary}
              </span>
            )}
            {(masterHead || node.generatedBy) && (
              <LaneBadges
                node={node}
                master={masterHead}
                unused={hasUnusedResult(snapshot?.runs, node)}
              />
            )}
            {node.kind === "flow" && state === "skipped" && (
              <span className="status status-skipped">
                <i />
                {t("flow_skipped")}
              </span>
            )}
            {executable && !agentFull &&
              (node.runMode === "bypass" || node.runMode === "off") && (
                <span
                  className={`node-run-mode-badge ${node.runMode === "bypass" ? "is-bypassed" : "is-off"}`}
                  title={t(`runMode_${node.runMode}_hint`)}
                >
                  {t(`runMode_${node.runMode}`)}
                </span>
              )}
            <div className="node-actions">
              {agentFull && (
                <span
                  className={`fs-agent-state status status-${headerState}`}
                  title={queuedCount ? t("agent_card_queue", { count: queuedCount }) : undefined}
                >
                  <i />
                  <span>{t(headerState)}</span>
                  {runningSince !== undefined && <AgentElapsed since={runningSince} />}
                  {queuedCount > 0 && <small className="fs-agent-queue">+{queuedCount}</small>}
                </span>
              )}
              {node.kind === "agent" &&
                (state === "running" || state === "settling") ? (
                  <button
                    type="button"
                    className="icon-button node-stop-button"
                    title={t("stopAgent")}
                    aria-label={t("stopAgent")}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      stopNode(node.id);
                    }}
                  >
                    <Icon name="stop" />
                  </button>
                ) : agentFull && placement !== "conversation" ? (
                  <button
                    type="button"
                    className="icon-button fs-agent-run"
                    title={t("agent_card_run")}
                    aria-label={t("agent_card_run")}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      runAgent();
                    }}
                  >
                    <Icon name="play" />
                  </button>
                ) : null}
              {placement === "window" ? (
                <>
                  <button
                    type="button"
                    className="icon-button"
                    title={t("returnCanvas")}
                    onClick={() => returnWindow(node.id)}
                  >
                    <Icon name="pop" />
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    title={
                      node.window?.snap === "max"
                        ? t("restoreWindow")
                        : t("maximize")
                    }
                    onClick={() =>
                      editNode(node.id, {
                        window: {
                          ...node.window!,
                          snap:
                            node.window?.snap === "max" ? undefined : "max",
                        },
                      })
                    }
                  >
                    <Icon name="fit" />
                  </button>
                </>
              ) : agentFull || (node.kind === "note" && !compact) ? null : (
                <>
                  <button
                    type="button"
                    className="icon-button"
                    title={t(compact ? "expand" : "collapse")}
                    onClick={() => {
                      if (compact) {
                        selectNode(node.id);
                        if (!node.expanded) toggleNodeForm(node.id);
                      } else toggleNodeForm(node.id);
                    }}
                  >
                    <Icon name={compact ? "card" : "off"} />
                  </button>
                  {!compact && (
                    <button
                      type="button"
                      className="icon-button"
                      title={t("openWindow")}
                      onClick={() => openWindow(node.id)}
                    >
                      <Icon name="pop" />
                    </button>
                  )}
                </>
              )}
              <button
                type="button"
                className="icon-button"
                title={t("inspector")}
                onClick={(ev) => openNodeContextMenu(node, ev.currentTarget)}
              >
                <Icon name="more" />
              </button>
            </div>
          </header>

          {node.breakpoint && (
            <span title={t("flow_bp_title")} className="fs-bp-marker" />
          )}
          {!compact && subtypeGroup && (
            <div className="fs-card-subtype-bar" onPointerDown={(ev) => ev.stopPropagation()}>
              <Select
                className="fs-card-subtype-select"
                aria-label={t("subtypeSwitchLabel")}
                value={node.flowType ?? subtypeGroup.defaultFlowType}
                onChange={(ev) => {
                  const nextType = ev.target.value;
                  if (nextType === node.flowType) return;
                  const { patch, droppedFields } = switchNodeSubtype(node, nextType, getLanguage());
                  editNode(node.id, patch);
                  if (droppedFields.length) {
                    showToast(t("subtypeSwitchDropped", { fields: droppedFields.join(", ") }));
                  }
                }}
              >
                {subtypeGroup.subtypes.map((sub) => (
                  <option key={sub} value={sub}>
                    {flowTitle(sub)}
                  </option>
                ))}
              </Select>
            </div>
          )}
          {!compact && node.kind === "flow" && executable && state !== "running" && state !== "settling" && (
            <NodeExplainChip
              nodeId={node.id}
              snapshot={snapshot}
              bridge={bridge}
              onError={reportError}
            />
          )}
          {breakpoint && !compact && node.kind !== "agent" && (
            <Breakpoint
              run={breakpoint.run}
              step={breakpoint.step}
              bridge={bridge}
            />
          )}
          <CardBody
            compact={compact}
            preserve={placement === "canvas" && node.expanded && !node.pinned && ui?.preserveBody !== false}
            prewarmFull={prewarmFull}
            contentVersion={contentVersion}
            full={renderFullBody}
            summary={renderCompactBody}
          />
          {isTriggerNode(node) &&
            triggerKind(node) !== "manual" && (
              <button
                className="switch fs-trig-enable"
                type="button"
                role="switch"
                aria-label={t("flow_trig_enabled")}
                aria-checked={!!node.trigger?.enabled}
                onClick={() =>
                  editNode(node.id, {
                    trigger: { ...node.trigger, enabled: !node.trigger?.enabled },
                  })
                }
              />
            )}

          {placement === "canvas" &&
            node.kind !== "detail" &&
            node.kind !== "role" && (
              <>
                {node.kind === "flow" && (["in", "out"] as const).map(side => {
                  const ports = portsOf(node).filter(port => port.direction === side);
                  const refs = ports.filter(port => port.role === "reference");
                  const first = refs.find(port => !occupiedGrowPort(node, port, { edges: docRef.current.edges })) ?? refs[0];
                  return [ports.filter(port => port.role === "continuation" || port.role === "event" && node.flowType?.startsWith("flowspace/composite."))
                    .map(port => renderPort(port.role, side, port.id, labelOf(port))), first && renderPort("reference", side, first.id,
                      refs.length === 1 ? labelOf(first) : undefined, refs.length > 1 ? refs : undefined)];
                })}
                {node.kind !== "flow" &&
                  connectionPort(node, "continuation", "in") &&
                  renderPort("continuation", "in")}
                {node.kind === "agent" && renderPort("continuation", "out")}
                {node.kind === "agent" && renderPort("continuation", "out", "error", t("flow_error"))}
                {(node.kind === "agent" || node.kind === "display") &&
                  renderPort("reference", "in")}
                {node.kind !== "flow" && renderPort("reference", "out")}
                {hasStatusPort(node) && (
                  <button
                    type="button"
                    className={`port fs-evt-port ${edgeIndex.outgoing.get(node.id)?.some((edge) => edge.kind === "event") ? "is-linked" : ""}`}
                    data-node-id={node.id}
                    data-port-id="out"
                    data-port-kind="event"
                    data-port-direction="out"
                    title={t("flow_evt_port")}
                    aria-label={t("flow_evt_port")}
                    onPointerDown={(event) =>
                      startPortDrag(event, [node.id], "event")
                    }
                  />
                )}
              </>
            )}
          {placement === "canvas" && messagePortOf(node) && <MessagePortButton node={node} box={box} doc={doc}
            snapshot={snapshot} drag={messageDrag} start={startMessageDrag} />}
          {placement === "canvas" && node.kind === "agent" && renderStaffPort()}
          {placement === "canvas" && node.kind === "role" && renderStaffSocket()}

          {!compact && placement === "canvas" && (
            <button
              type="button"
              className="node-resizer"
              aria-label={t("expand")}
              onPointerDown={(ev) => startResize(ev, node.id, "node")}
            />
          )}
          {placement === "window" && (
            <button
              type="button"
              className="window-resizer"
              aria-label={t("expand")}
              onPointerDown={(ev) => startResize(ev, node.id, "window")}
            />
          )}
        </section>
      );
    },
    [
      doc.settings,
      crewNodes,
      contentIndex,
      cardActions,
      edgeIndex,
      interactionStore,
      workspaces,
      bridge,
      reportError,
      renderConversation,
      onPresenceChange,
      projectStructures,
      activeWorkspaceId,
      workspaceFilesList,
      activeWorkspaceCwd,
      passesNodeFilter,
      connectSession,
      messageDrag,
      doc.messageLinks,
      languageRevision,
      openTeam,
      staffDragSession,
      modelRoutes,
      staffed,
    ],
  );
}
