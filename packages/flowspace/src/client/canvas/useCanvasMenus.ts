import { localizedText } from "../../core/nodes/portTemplates.ts";
import { expandAgentReferences, hasPendingPrompt } from "../../core/agentSlots.ts";
import {
  useCallback,
  useMemo,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from "react";
import type {
  FlowEdge,
  FlowNode,
  FlowspaceDocument,
  FlowspaceSnapshot,
  NodeKind,
  SessionBrief,
  StartRequest,
  WorkflowTemplate,
} from "../../types.ts";
import {
  appendMasterStep,
  cleanRetiredLanes,
  resumeMasterSync,
} from "../../core/fanout.ts";
import { isExecutable, descriptorOf } from "../../core/nodes/registry.ts";
import { isTeamNode, staffedIds } from "../../core/team.ts";
import type { CanvasBridge } from "../bridge.ts";
import {
  alignedWireDropPosition,
  canvasItemBox,
  clamp,
  inferGroupPorts,
  isCompactNode,
  nodeBox,
  portY,
  reflowCanvasItem,
  toWorld,
} from "../geometry.ts";
import { getLanguage, t } from "../i18n.ts";
import { kindIconName } from "../icons.tsx";
import type {
  QuickCreateSelection,
  WireDropContext,
} from "../QuickCreateMenu.tsx";
import type { DraftAffiliation } from "../structure.ts";
import { duplicateSubgraph } from "../subgraphs.ts";
import { nodeStatusOf } from "../SurfaceViews.tsx";
import { catalogVersion, packCommands } from "../catalog.ts";
import { filterCreateCatalog, matchesCreateQuery, nodeCreateCatalog, nodeCreateCategoryKeys } from "../nodeCreateCatalog.ts";
import type { MenuItem, MenuState } from "../ui/ContextMenu.tsx";
import type { PromptDialogSpec } from "../ui/PromptDialog.tsx";
import { displayHeading, displayMenuItems } from "./cards/DisplayNodeBody.tsx";
import { noteMenuItems } from "./cards/NoteNodeBody.tsx";
import { roleMenuItems } from "./cards/RoleNodeBody.tsx";
import type { TeamLibraryFocus } from "../TeamLibrary.tsx";
import {
  addWire,
  addNodeMention,
  linkWireDrop,
  removeCanvasNodes,
  type PaletteEntry,
  type PayloadPeekState,
  type QuickCreateState,
  type RouteId,
  type WireEnds,
} from "./canvasGraphOps.ts";
import type {
  AnchorTarget,
  EditDocFn,
  EditNodeFn,
  SelectionState,
} from "./canvasTypes.ts";

export interface UseCanvasMenusOptions {
  doc: FlowspaceDocument;
  docRef: MutableRefObject<FlowspaceDocument>;
  snapshot: FlowspaceSnapshot | null;
  bridge: CanvasBridge;
  viewportRef: RefObject<HTMLDivElement>;
  sessionWireDrop: MutableRefObject<QuickCreateState | null>;
  pendingFocusRef: MutableRefObject<string | null>;
  lod: boolean;
  keepExpandedIds: Set<string>;
  branchScroll: Map<string, number>;
  quickCreate: QuickCreateState | null;
  setQuickCreate: Dispatch<SetStateAction<QuickCreateState | null>>;
  paletteDialog: {
    targetNodeId: string | null;
    query: string;
    index: number;
  } | null;
  workspaceFilesList: string[];
  activeWorkspaceCwd: string | undefined;
  tidyLabel: "tidySelection" | "tidy";
  setMenu: Dispatch<SetStateAction<MenuState | null>>;
  setPayloadPeek: Dispatch<SetStateAction<PayloadPeekState | null>>;
  setTeamPicker: Dispatch<SetStateAction<{ at?: { x: number; y: number } } | null>>;
  setSessionModal: Dispatch<SetStateAction<SessionBrief[] | null>>;
  setFormModal: Dispatch<SetStateAction<PromptDialogSpec | null>>;
  setSelection: Dispatch<SetStateAction<SelectionState>>;
  selection: SelectionState;
  setInspectorOpen: Dispatch<SetStateAction<boolean>>;
  setRouteName: Dispatch<SetStateAction<RouteId>>;
  flush: () => Promise<void>;
  edit: EditDocFn;
  editNode: EditNodeFn;
  selectNode: (id: string, additive?: boolean) => void;
  revealNode: (id: string) => void;
  createCanvasNode: (
    kind: NodeKind,
    worldPoint?: { x: number; y: number },
    explicitAffiliation?: DraftAffiliation,
    usePreClick?: boolean,
    extra?: {
      place?: (node: FlowNode) => { x: number; y: number };
      patch?: Partial<FlowNode>;
      flowType?: string;
      link?: (d: FlowspaceDocument, created: FlowNode) => void;
    },
  ) => FlowNode;
  connectNodes: (
    fromIds: string[],
    toIds: string[],
    kind: FlowEdge["kind"],
    ends?: WireEnds,
  ) => void;
  createBoardCompanion: (
    boardId: string,
    cardId: string,
    kind: "agent" | "note",
  ) => void;
  insertFanout: (
    point?: { x: number; y: number },
    wire?: WireDropContext | null,
    edgeId?: string,
  ) => void;
  handleInstantiateTemplate: (
    tpl: WorkflowTemplate,
    opts?: {
      at?: { x: number; y: number };
      link?: (d: FlowspaceDocument, group: FlowNode) => void;
    },
  ) => void;
  openTeam: (nodeId: string, rowId?: string) => void;
  openTeamLibrary: (focus?: TeamLibraryFocus) => void;
  launchScope: (req: StartRequest) => void;
  runFromHere: (nodeId: string) => void;
  runOnly: (nodeId: string) => void;
  runToHere: (nodeId: string) => void;
  forkHypothesis: (sourceId: string) => void;
  stopNode: (nodeId: string) => void;
  toggleRunMode: (
    mode: "off" | "bypass",
    explicit?: string[],
  ) => boolean;
  openDetailCard: (agentId: string) => void;
  selectPasteResult: (res: {
    createdNodeIds: string[];
    createdGroupIds: string[];
  }) => void;
  copyNodes: (ids: string[]) => boolean;
  trustNote: (id: string) => void;
  toggleNodeForm: (nodeId: string) => void;
  returnWindow: (nodeId: string) => void;
  openWindow: (nodeId: string) => void;
  arrangeTopology: (targetIds?: string[]) => void;
  groupSelected: () => void;
  saveComposite: () => void;
  fitView: (all?: boolean, instant?: boolean) => void;
  handleCaptureSnapshot: () => void;
  handleSaveTemplateDialog: (groupId: string) => void;
  handleOpenSyncTemplate: (groupId: string) => void;
  handleSaveNewTemplateVersion: (groupId: string) => void;
  ungroup: (groupId: string) => void;
  showToast: (msg: unknown, isError?: boolean) => void;
  reportError: (err: unknown) => void;
}

export function useCanvasMenus({
  doc,
  docRef,
  snapshot,
  bridge,
  viewportRef,
  sessionWireDrop,
  pendingFocusRef,
  lod,
  keepExpandedIds,
  branchScroll,
  quickCreate,
  setQuickCreate,
  paletteDialog,
  workspaceFilesList,
  activeWorkspaceCwd,
  tidyLabel,
  setMenu,
  setPayloadPeek,
  setTeamPicker,
  setSessionModal,
  setFormModal,
  setSelection,
  selection,
  setInspectorOpen,
  setRouteName,
  flush,
  edit,
  editNode,
  selectNode,
  revealNode,
  createCanvasNode,
  connectNodes,
  createBoardCompanion,
  insertFanout,
  handleInstantiateTemplate,
  openTeam,
  openTeamLibrary,
  launchScope,
  runFromHere,
  runOnly,
  runToHere,
  forkHypothesis,
  stopNode,
  toggleRunMode,
  openDetailCard,
  selectPasteResult,
  copyNodes,
  trustNote,
  toggleNodeForm,
  returnWindow,
  openWindow,
  arrangeTopology,
  groupSelected,
  saveComposite,
  fitView,
  handleCaptureSnapshot,
  handleSaveTemplateDialog,
  handleOpenSyncTemplate,
  handleSaveNewTemplateVersion,
  ungroup,
  showToast,
  reportError,
}: UseCanvasMenusOptions) {
  const openAnchoredMenu = useCallback(
    (anchor: AnchorTarget, items: MenuItem[], focusFirst = false) => {
      const pos =
        anchor instanceof HTMLElement
          ? {
              x: anchor.getBoundingClientRect().left,
              y: anchor.getBoundingClientRect().bottom + 6,
            }
          : anchor;
      setMenu({
        x: clamp(pos.x, 8, window.innerWidth - 250),
        y: clamp(
          pos.y,
          8,
          window.innerHeight - Math.min(420, items.length * 36 + 24),
        ),
        items,
        returnFocus:
          focusFirst && anchor instanceof HTMLElement ? anchor : undefined,
      });
    },
    [setMenu],
  );

  const openBoardMenu = useCallback(
    (anchor: HTMLElement, items: MenuItem[]) => {
      openAnchoredMenu(anchor, items, true);
    },
    [openAnchoredMenu],
  );

  const openBoardAgentMenu = useCallback(
    (boardId: string, cardId: string, anchor: HTMLElement) => {
      const agents = docRef.current.nodes.filter(
        (node) => node.kind === "agent",
      );
      openBoardMenu(anchor, [
        { heading: t("boardLinkAgent") },
        ...agents.map((agent) => ({
          label: agent.title,
          icon: "agent",
          fn: () => {
            connectNodes([boardId], [agent.id], "reference", {
              sourceItemKey: cardId,
            });
            showToast(t("boardAgentLinked", { name: agent.title }));
          },
        })),
        ...(agents.length
          ? []
          : [{ label: t("boardNoAgents"), disabled: true }]),
        { divider: true },
        {
          label: t("boardDispatch"),
          icon: "sendTask",
          fn: () => createBoardCompanion(boardId, cardId, "agent"),
        },
      ]);
    },
    [openBoardMenu, connectNodes, createBoardCompanion, showToast, docRef],
  );

  const focusDirector = useCallback(
    (nodeIds: string[], worldPoint?: { x: number; y: number }) => {
      const candidates = docRef.current.nodes.filter(
        (node) => node.kind === "agent" && node.canvasRole === "director",
      );
      const recent = candidates.toSorted((a, b) => {
        const at = snapshot?.nativeMessages?.filter((message) => message.toSessionId === a.sessionId || message.fromSessionId === a.sessionId).at(-1)?.time ?? 0;
        const bt = snapshot?.nativeMessages?.filter((message) => message.toSessionId === b.sessionId || message.fromSessionId === b.sessionId).at(-1)?.time ?? 0;
        return bt - at;
      })[0];
      const target = recent ?? createCanvasNode("agent", worldPoint, undefined, false, {
        patch: {
          title: t("control_director"),
          customTitle: false,
          canvasRole: "director",
          trustTier: "collaborate",
          color: "violet",
          runMode: "confirm",
          nativeTrigger: "disabled",
          tab: "conversation",
        },
      });
      const viewport = viewportRef.current;
      const focus = {
        token: crypto.randomUUID(),
        nodeIds: [...new Set(nodeIds)].slice(0, 40),
        viewport: {
          x: -docRef.current.viewport.x / docRef.current.viewport.zoom,
          y: -docRef.current.viewport.y / docRef.current.viewport.zoom,
          w: (viewport?.clientWidth ?? 960) / docRef.current.viewport.zoom,
          h: (viewport?.clientHeight ?? 640) / docRef.current.viewport.zoom,
        },
      };
      const open = async (bound: FlowNode) => {
        await bridge.setDirectorFocus(target.id, focus);
        editNode(bound.id, { sessionId: bound.sessionId, expanded: true, tab: "conversation" });
        selectNode(target.id);
        setInspectorOpen(false);
        setRouteName("conversation");
        pendingFocusRef.current = target.id;
      };
      if (target.sessionId) void open(target).catch(reportError);
      else void flush().then(() => bridge.bind({ nodeId: target.id })).then(open).catch(reportError);
    },
    [bridge, createCanvasNode, docRef, editNode, flush, pendingFocusRef, reportError, selectNode, setInspectorOpen, setRouteName, snapshot, viewportRef],
  );

  const openAddMenu = useCallback(
    (anchor: AnchorTarget, worldPt?: { x: number; y: number }) => {
      const rect = anchor instanceof HTMLElement ? anchor.getBoundingClientRect() : undefined;
      const clientPt = rect ? { x: rect.left, y: rect.bottom + 6 } : anchor as { x: number; y: number };
      const viewport = viewportRef.current?.getBoundingClientRect();
      const world = worldPt ?? (viewport ? toWorld(docRef.current.viewport, viewport,
        viewport.left + viewport.width / 2, viewport.top + viewport.height / 2) : { x: 120, y: 160 });
      setMenu(null);
      setPayloadPeek(null);
      setQuickCreate({ anchor: clientPt, world, wire: null, useDefaultPlacement: worldPt === undefined });
    }, [docRef, viewportRef, setMenu, setPayloadPeek, setQuickCreate],
  );

  const openQuickCreate = useCallback(
    (
      clientPt: { x: number; y: number },
      wire: WireDropContext | null = null,
    ) => {
      const vp = viewportRef.current;
      if (!vp) return;
      const world =
        wire?.worldPoint ??
        toWorld(
          docRef.current.viewport,
          vp.getBoundingClientRect(),
          clientPt.x,
          clientPt.y,
        );
      setMenu(null);
      setPayloadPeek(null);
      setQuickCreate({ anchor: clientPt, world, wire });
    },
    [viewportRef, docRef, setMenu, setPayloadPeek, setQuickCreate],
  );

  const executeCreateSelection = useCallback(
    (sel: QuickCreateSelection, context?: QuickCreateState | null) => {
      const qc = context;
      const world = qc?.useDefaultPlacement ? undefined : qc?.world;
      const wire = qc?.wire;
      if (sel.action === "create-fanout") {
        insertFanout(world, wire);
        return;
      }
      const anchorNode = wire
        ? docRef.current.nodes.find(
            (n) =>
              n.id ===
              (wire.direction === "out"
                ? wire.sourceNode?.id
                : wire.targetNode?.id),
          )
        : undefined;
      const portKind = wire?.portKind;
      const anchorBox = anchorNode
        ? nodeBox(anchorNode, lod, keepExpandedIds.has(anchorNode.id))
        : undefined;
      const placeAligned =
        anchorNode && anchorBox && portKind && world
          ? (n: FlowNode) =>
              alignedWireDropPosition(anchorBox, portKind, world, n.kind, {
                direction: wire!.direction,
                sourceKind: anchorNode.kind,
                sourcePortOffset: portY(
                  anchorNode,
                  portKind,
                  !!anchorBox.compact,
                  wire?.portId,
                  branchScroll.get(anchorNode.id),
                  anchorBox.h,
                  wire?.direction,
                ),
                targetCompact: isCompactNode(n, false, true),
              })
          : undefined;

      if (sel.action === "existing-session") {
        void bridge
          .sessions()
          .then((sessions) => {
            sessionWireDrop.current = qc ?? null;
            setSessionModal(sessions);
          })
          .catch(reportError);
        return;
      }
      if (sel.action === "create-team") {
        setTeamPicker({ at: world });
        return;
      }

      if (sel.action === "instantiate-template") {
        const kind = sel.edgePatch?.kind ?? portKind;
        handleInstantiateTemplate(sel.template, {
          at: world,
          link:
            anchorNode && kind && wire?.direction === "out"
              ? (d, grp) => {
                  const entry = inferGroupPorts(d, grp).find(
                    (p) =>
                      p.direction === "in" && p.kind === kind && !p.hidden,
                  );
                  for (const targetId of entry?.nodes ?? []) {
                    const target = d.nodes.find((n) => n.id === targetId);
                    if (target)
                      linkWireDrop(d, wire, target, {
                        ...sel.edgePatch,
                        kind,
                        targetPort: entry?.portId,
                      });
                  }
                }
              : undefined,
        });
        return;
      }

      if (sel.action === "create-display") {
        // A display drawn from an outlet follows it; its title tracks "source · outlet" until renamed.
        const source = wire?.direction === "out" ? anchorNode : undefined;
        const live = source?.kind === "agent" ? snapshot?.live.find((l) => l.nodeId === source.id) : undefined;
        createCanvasNode("display", world, undefined, false, {
          place: placeAligned,
          patch: source
            ? {
                customTitle: false,
                text: live && !live.running ? live.output : source.kind === "note" ? source.text : "",
                ...(live && !live.running && live.updatedAt ? { sourceAt: live.updatedAt } : {}),
              }
            : {},
          link: source ? (d, created) => addWire(d, source, created, "reference", { sourcePort: wire?.portId }) : undefined,
        });
        return;
      }

      const edgeKind = sel.edgePatch?.kind ?? portKind;
      const created = createCanvasNode(sel.nodeKind, world, undefined, false, {
        place: placeAligned,
        flowType: sel.flowType,
        patch: sel.nodePatch,
        link:
          anchorNode && edgeKind && wire
            ? (d, c) => linkWireDrop(d, wire, c, sel.edgePatch)
            : undefined,
      });
      if (created.kind === "agent" || created.kind === "note") {
        pendingFocusRef.current = created.id;
      }
      if (created.canvasRole === "director") {
        void flush().then(() => bridge.bind({ nodeId: created.id }))
          .then((bound) => {
            editNode(bound.id, { sessionId: bound.sessionId, expanded: true, tab: "conversation" });
            selectNode(created.id);
            setRouteName("conversation");
          })
          .catch(reportError);
      }
    },
    [
      branchScroll,
      insertFanout,
      lod,
      keepExpandedIds,
      bridge,
      reportError,
      handleInstantiateTemplate,
      snapshot,
      createCanvasNode,
      docRef,
      sessionWireDrop,
      setSessionModal,
      setTeamPicker,
      pendingFocusRef,
      setRouteName,
      setSelection,
      flush,
      editNode,
      selectNode,
    ],
  );

  const handleQuickCreateSelect = useCallback((selection: QuickCreateSelection) => {
    if (!quickCreate) return;
    setQuickCreate(null);
    executeCreateSelection(selection, quickCreate);
  }, [quickCreate, setQuickCreate, executeCreateSelection]);

  const openNodeContextMenu = useCallback(
    (node: FlowNode, anchor: AnchorTarget) => {
      const handoffIds = selection.nodes.includes(node.id) || selection.groups.includes(node.id)
        ? [...new Set([...selection.nodes, ...selection.groups])]
        : [node.id];
      selectNode(node.id);
      const items: MenuItem[] = [
        {
          label: t("rename"),
          icon: "note",
          fn: () =>
            setFormModal({
              title: t("rename"),
              initialValue: node.kind === "display" ? displayHeading(node, docRef.current) : node.title,
              onSubmit: (title) => editNode(node.id, { title, customTitle: true }),
            }),
        },
        {
          label: t("ctrl_handoff_director"),
          icon: "lead",
          fn: () => focusDirector(handoffIds),
        },
      ];
      if (
        node.generatedBy &&
        node.itemKey &&
        node.overridden &&
        !node.removed &&
        docRef.current.nodes.find((n) => n.id === node.generatedBy)?.config
          ?.followMaster !== false
      ) {
        items.push({
          label: t("flow_resume_master_sync"),
          icon: "undo",
          fn: () =>
            edit((d) => {
              const used = new Set(
                snapshot?.runs.flatMap((run) =>
                  run.steps.map((step) => step.nodeId),
                ) ?? [],
              );
              resumeMasterSync(d, node.generatedBy!, node.itemKey!, used);
            }),
        });
      }
      if (node.kind === "display") {
        items.push(...displayMenuItems(node, { doc: docRef.current, edit, revealNode, showToast, reportError }));
      }
      if (node.kind === "note") {
        const changed = snapshot?.containerChanges?.some((change) => change.nodeId === node.id);
        items.push(...noteMenuItems(node, {
          openHistory: changed ? () => setInspectorOpen(true) : undefined, trustNote, showToast, reportError,
        }));
      }
      if (node.kind === "role") {
        items.push(...roleMenuItems(node, anchor, {
          doc: docRef.current, snapshot, bridge, edit, editNode, openAnchoredMenu, openTeamLibrary, showToast, reportError,
        }));
      }
      if (node.kind === "agent") {
        if (isTeamNode(node, staffedIds(docRef.current.nodes))) {
          items.push({
            label: t("teamEnter"),
            icon: "team",
            fn: () => openTeam(node.id),
          });
        }
        const canLaunchAgent = Boolean(node.draft.trim() || node.instruction.trim() ||
          hasPendingPrompt(docRef.current, expandAgentReferences(docRef.current, node.id), snapshot?.sourceVersions));
        items.push(
          {
            label: t("runStartSingle"),
            icon: "play",
            disabled: !canLaunchAgent,
            fn: () => runFromHere(node.id),
          },
          {
            label: t("runOnlyThis"),
            icon: "runFrom",
            disabled: !canLaunchAgent,
            fn: () => runOnly(node.id),
          },
          {
            label: t("runToHere"),
            icon: "runTo",
            fn: () => runToHere(node.id),
          },
          {
            label: `⎇ ${t("forkHypothesis")}`,
            description: t("forkHypothesisTip"),
            icon: "fork",
            disabled: !node.sessionId,
            fn: () => forkHypothesis(node.id),
          },
        );
        if (
          ["running", "settling"].includes(nodeStatusOf(snapshot, node.id))
        ) {
          items.push({
            label: t("stopAgent"),
            icon: "stop",
            danger: true,
            fn: () => stopNode(node.id),
          });
        }
        items.push(
          { divider: true },
          {
            label: t("toggleBypass"),
            icon: "bypass",
            checked: node.runMode === "bypass",
            shortcut: "Ctrl B",
            fn: () => toggleRunMode("bypass", [node.id]),
          },
          {
            label: t("toggleMute"),
            icon: "mute",
            checked: node.runMode === "off",
            shortcut: "Ctrl M",
            fn: () => toggleRunMode("off", [node.id]),
          },
          {
            label: t("executionDetail"),
            icon: "card",
            fn: () => openDetailCard(node.id),
          },
        );
        if (node.sessionId) {
          items.push({
            label: t("openNativeChat"),
            icon: "chat",
            fn: () => bridge.openChat(node.sessionId!),
          });
        }
      } else if (isExecutable(node)) {
        items.push(
          {
            label: t("runStartSingle"),
            icon: "play",
            fn: () => runFromHere(node.id),
          },
          {
            label: t("runOnlyThis"),
            icon: "runFrom",
            fn: () => runOnly(node.id),
          },
          {
            label: t("runToHere"),
            icon: "runTo",
            fn: () => runToHere(node.id),
          },
          { divider: true },
          {
            label: t("toggleBypass"),
            icon: "bypass",
            checked: node.runMode === "bypass",
            shortcut: "Ctrl B",
            fn: () => toggleRunMode("bypass", [node.id]),
          },
          {
            label: t("toggleMute"),
            icon: "mute",
            checked: node.runMode === "off",
            shortcut: "Ctrl M",
            fn: () => toggleRunMode("off", [node.id]),
          },
        );
      }
      items.push(
        {
          label: t("duplicateSelection"),
          icon: "duplicate",
          shortcut: "Ctrl D",
          fn: () => {
            let res: ReturnType<typeof duplicateSubgraph> | null = null;
            edit((d) => {
              res = duplicateSubgraph(d, [node.id]);
            });
            if (res) selectPasteResult(res);
          },
        },
        {
          label: t("copySelection"),
          icon: "copy",
          shortcut: "Ctrl C",
          fn: () => copyNodes([node.id]),
        },
      );
      items.push(
        { divider: true },
        {
          label: t(node.expanded ? "collapse" : "expand"),
          icon: "card",
          fn: () => toggleNodeForm(node.id),
        },
        {
          label: t(node.window ? "returnCanvas" : "openWindow"),
          icon: "pop",
          fn: () =>
            node.window ? returnWindow(node.id) : openWindow(node.id),
        },
        {
          label: t(node.pinned ? "unpin" : "pin"),
          icon: "pin",
          checked: !!node.pinned,
          fn: () => editNode(node.id, { pinned: !node.pinned }),
        },
        {
          label: t("inspect"),
          icon: "side",
          fn: () => setInspectorOpen(true),
        },
      );
      if (node.window) {
        items.push(
          { divider: true },
          ...(
            [
              ["left", "snapLeft"],
              ["right", "snapRight"],
              ["max", "maximize"],
            ] as const
          ).map(([snap, labelKey]) => ({
            label: t(labelKey),
            icon: "card",
            fn: () =>
              editNode(node.id, {
                window: { ...node.window!, snap },
              }),
          })),
        );
      }
      items.push(
        { divider: true },
        {
          label: t("deleteNode"),
          icon: "trash",
          danger: true,
          fn: () => {
            edit((d) => {
              removeCanvasNodes(d, [node.id]);
            });
            setSelection({ nodes: [], groups: [], edge: null });
          },
        },
      );
      openAnchoredMenu(anchor, items);
    },
    [
      selectNode,
      editNode,
      launchScope,
      openDetailCard,
      bridge,
      toggleNodeForm,
      returnWindow,
      openWindow,
      edit,
      openAnchoredMenu,
      runFromHere,
      runOnly,
      runToHere,
      openTeam,
      openTeamLibrary,
      forkHypothesis,
      stopNode,
      snapshot,
      toggleRunMode,
      selectPasteResult,
      showToast,
      setFormModal,
      setInspectorOpen,
      setSelection,
      docRef,
      copyNodes,
      trustNote,
      focusDirector,
      selection,
      revealNode,
      reportError,
    ],
  );

  const openGroupContextMenu = useCallback(
    (group: FlowNode, anchor: AnchorTarget) => {
      const handoffIds = selection.nodes.includes(group.id) || selection.groups.includes(group.id)
        ? [...new Set([...selection.nodes, ...selection.groups])]
        : [group.id];
      setSelection({ nodes: [], groups: [group.id], edge: null });
      const items: MenuItem[] = [
        {
          label: t("rename"),
          icon: "note",
          fn: () =>
            setFormModal({
              title: t("rename"),
              initialValue: group.title,
              onSubmit: (title) =>
                editNode(group.id, { title, titleKey: undefined }),
            }),
        },
        {
          label: t("ctrl_handoff_director"),
          icon: "lead",
          fn: () => focusDirector(handoffIds),
        },
        {
          label: t("runGroup"),
          icon: "play",
          fn: () => launchScope({ kind: "group", nodeIds: [group.id] }),
        },
        {
          label: t(group.collapsed ? "expand" : "collapse"),
          icon: "card",
          fn: () => editNode(group.id, { collapsed: !group.collapsed }),
        },
        {
          label: t("tidyGroup"),
          icon: "tidy",
          fn: () => arrangeTopology([group.id]),
        },
        {
          label: t("ports"),
          icon: "side",
          fn: () => setInspectorOpen(true),
        },
        { divider: true },
        {
          label: t("saveTemplate"),
          icon: "box",
          fn: () => handleSaveTemplateDialog(group.id),
        },
      ];
      if (group.templateId) {
        items.push(
          {
            label: t("syncTemplate"),
            icon: "undo",
            fn: () => handleOpenSyncTemplate(group.id),
          },
          {
            label: t("saveNewVersion"),
            icon: "check",
            fn: () => handleSaveNewTemplateVersion(group.id),
          },
          {
            label: t("detachTemplate"),
            icon: "off",
            fn: () =>
              editNode(group.id, {
                templateId: undefined,
                templateRevision: undefined,
              }),
          },
        );
      }
      if (group.fanout) {
        const fanId = group.fanout.fanId;
        items.push({
          label: t("flow_append_master_step"),
          icon: "plus",
          fn: () => {
            let id: string | undefined;
            edit((d) => {
              const previous = canvasItemBox(
                d,
                d.nodes.find((node) => node.id === group.id)!,
              );
              id = appendMasterStep(d, fanId, getLanguage())?.id;
              const frame = d.nodes.find((node) => node.id === group.id)!;
              reflowCanvasItem(d, frame, previous);
            });
            if (id) revealNode(id);
          },
        });
        if (
          docRef.current.nodes.some(
            (node) => node.generatedBy === fanId && node.removed,
          )
        ) {
          items.push({
            label: t("flow_cleanup_lanes"),
            icon: "trash",
            fn: () => edit((d) => cleanRetiredLanes(d, fanId)),
          });
        }
        items.push({
          label: t("deleteNode"),
          icon: "trash",
          danger: true,
          fn: () => {
            edit((d) => removeCanvasNodes(d, [group.id]));
            setSelection({ nodes: [], groups: [], edge: null });
          },
        });
      } else {
        items.push(
          { divider: true },
          {
            label: t("ungroup"),
            icon: "x",
            danger: true,
            fn: () => ungroup(group.id),
          },
        );
      }
      openAnchoredMenu(anchor, items);
    },
    [
      editNode,
      launchScope,
      arrangeTopology,
      handleSaveTemplateDialog,
      handleOpenSyncTemplate,
      handleSaveNewTemplateVersion,
      edit,
      revealNode,
      ungroup,
      openAnchoredMenu,
      setSelection,
      setFormModal,
      setInspectorOpen,
      docRef,
      focusDirector,
      selection,
    ],
  );

  /* Command / @ Mention Palette Items */
  const paletteEntries = useMemo<PaletteEntry[]>(() => {
    if (!paletteDialog) return [];
    const targetId = paletteDialog.targetNodeId;
    const needle = paletteDialog.query.trim().toLowerCase();
    const list: PaletteEntry[] = [];

    if (!targetId) {
      const createEntries = filterCreateCatalog(nodeCreateCatalog(doc, getLanguage()), needle);
      list.push(...createEntries.map(entry => ({
        id: entry.id, label: entry.label, detail: entry.description, keywords: entry.keywords,
        section: t(nodeCreateCategoryKeys[entry.category]), icon: entry.icon,
        fn: () => executeCreateSelection(entry.selection),
      })));
      const singleSelected = selection.nodes.length === 1
        ? doc.nodes.find((n) => n.id === selection.nodes[0])
        : undefined;
      for (const cmd of packCommands) {
        const targets = singleSelected?.flowType === cmd.flowType ? [singleSelected] : cmd.target === "canvas" ? doc.nodes.filter(n => n.flowType === cmd.flowType) : [];
        for (const target of targets) {
          const label = localizedText(cmd.title, getLanguage());
          list.push({ id: `${cmd.id}:${target.id}`, label: targets.length === 1 ? label : `${label} · ${target.title}`, detail: localizedText(cmd.description ?? "", getLanguage()),
            keywords: [cmd.id, target.title], icon: "bolt", section: t("command"), fn: () => {
              const action = descriptorOf(target.flowType)?.manifest?.actions?.find(a => a.id === cmd.actionId);
              if (action?.confirm && !window.confirm(localizedText(action.confirm, getLanguage()))) return;
              void flush().then(() => bridge.nodeAction({ nodeId: target.id, actionId: cmd.actionId, payload: cmd.payload })).then(result => {
                if (result.configPatch) edit(d => {
                  const current = d.nodes.find(n => n.id === target.id && n.flowType === cmd.flowType);
                  if (current) current.config = { ...current.config, ...result.configPatch };
                });
                showToast(result.summary ?? label);
              }).catch(reportError);
            } });
        }
      }
      const cmds: [string, string, () => void][] = [
        ["ctrl_ask_director", "lead", () => focusDirector([...selection.nodes, ...selection.groups])],
        ["runAll", "play", () => launchScope({ kind: "global", nodeIds: [] })],
        ...(singleSelected && isExecutable(singleSelected) ? [
          ["runStartSingle", "play", () => runFromHere(singleSelected.id)] as [string, string, () => void],
          ["runOnlyThis", "runFrom", () => runOnly(singleSelected.id)] as [string, string, () => void],
          ["runToHere", "runTo", () => runToHere(singleSelected.id)] as [string, string, () => void],
        ] : []),
        ["groupSelection", "group", groupSelected],
        ...((selection.nodes.length || selection.groups.length) ? [["composite_save", "box", saveComposite] as [string,string,() => void]] : []),
        [tidyLabel, "tidy", () => arrangeTopology()],
        ["fitView", "fit", () => fitView(false)],
        ["saveSnapshot", "clock", handleCaptureSnapshot],
        ["workflowLibrary", "box", () => setRouteName("workflows")],
        ["activity", "bolt", () => setRouteName("activity")],
        ["settings", "gear", () => setRouteName("settings")],
        ["packs_title", "puzzle", () => setRouteName("packs")],
      ];
      for (const [key, glyph, fn] of cmds) {
        list.push({
          id: `command-${key}`,
          label: t(key),
          keywords: [key],
          section: t("command"),
          icon: glyph,
          fn,
        });
      }
    }

    for (const node of doc.nodes) {
      if (node.kind === "group") continue;
      if (targetId && node.id === targetId) continue;
      list.push({
        id: `node-focus-${node.id}`,
        label: node.title,
        detail: node.kind.toUpperCase(),
        section: t("canvas"),
        icon: kindIconName(node.kind, node.flowType),
        fn: () => {
          if (!targetId) {
            revealNode(node.id);
            return;
          }
          edit(d => {
            const target = d.nodes.find(candidate => candidate.id === targetId);
            const source = d.nodes.find(candidate => candidate.id === node.id);
            if (target && source) addNodeMention(d, source, target);
          });
        },
      });
    }

    if (targetId) {
      for (const filePath of workspaceFilesList) {
        list.push({
          id: `file-mention-${filePath}`,
          label: filePath.split("/").pop() ?? filePath,
          detail: filePath,
          section: t("newFile"),
          icon: "file",
          fn: () => {
            const targetNode = docRef.current.nodes.find(
              (n) => n.id === targetId,
            );
            if (!targetNode) return;
            edit((d) => {
              const existingFileNode = d.nodes.find(
                (n) =>
                  n.kind === "file" &&
                  (n.text === filePath || n.selectedItems?.includes(filePath)),
              );
              if (existingFileNode) {
                addWire(d, existingFileNode, targetNode, "reference");
              }
              const tgt = d.nodes.find((x) => x.id === targetId);
              if (tgt) {
                tgt.draft = `${tgt.draft ? tgt.draft + " " : ""}@${filePath} `;
              }
            });
          },
        });
      }
    }

    return list.filter(item => matchesCreateQuery(item, needle));
  }, [
    paletteDialog,
    catalogVersion,
    getLanguage(),
    executeCreateSelection,
    doc,
    workspaceFilesList,
    createCanvasNode,
    bridge,
    reportError,
    launchScope,
    groupSelected,
    saveComposite,
    arrangeTopology,
    tidyLabel,
    fitView,
    handleCaptureSnapshot,
    handleInstantiateTemplate,
    revealNode,
    edit,
    connectNodes,
    editNode,
    activeWorkspaceCwd,
    setTeamPicker,
    setSessionModal,
    setRouteName,
    docRef,
    focusDirector,
    selection,
  ]);

  return {
    openAnchoredMenu,
    openBoardMenu,
    openBoardAgentMenu,
    openAddMenu,
    openQuickCreate,
    handleQuickCreateSelect,
    executeCreateSelection,
    openNodeContextMenu,
    openGroupContextMenu,
    paletteEntries,
  };
}
