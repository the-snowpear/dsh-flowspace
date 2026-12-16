import { NodeReferenceSlotPanel } from "../NodeReferenceSlotPanel.tsx";
import { AgentSlotPanel } from "../AgentSlotPanel.tsx";
import { effectiveReferenceSlot } from "../../../core/agentSlots.ts";
import { cyclesOf, setCycleMaxRounds } from "../../../core/graph.ts";
import { isLoadoutNode } from "../../../core/nodes/loadout.ts";
import { referenceWireBadge } from "../edgeVisualState.ts";
import { slotIcons } from "../agentSlotLayout.ts";
import { memo, useMemo, useState, useSyncExternalStore } from "react";
import { previewDragWire } from "./dragWires.tsx";
import type { WireLayout } from "../ViewportCard.tsx";
import type { CanvasWorldProps } from "../canvasWorldTypes.ts";
import { appendsToTarget, containerPermission, isContainer } from "../../../core/containers.ts";
import { referenceTitle } from "../../../core/document.ts";
import { collapsedAncestor, exchangeRoute, groupBox, hubFilamentPath, nodeBox } from "../../geometry.ts";
import { getLanguage, subscribeLanguage, t } from "../../i18n.ts";
import { Icon, kindIconName } from "../../icons.tsx";
import { WireListLabel } from "../../nodes/DataPreview.tsx";
import { edgeLabels, referenceEndLabel } from "../../nodes/edgeLabels.ts";
import { isRemovedLaneWire } from "../../nodes/FanoutView.tsx";
import { intersects, runtimeIndex } from "../../sceneModel.ts";
import { findTokenPendingItem, pendingActionLabel } from "../../surfaces/PendingItemsView.tsx";
import { useCanvasInteractionStore, useHoveredEdge } from "../interactionStore.ts";

type EdgeTagsLayerProps = Pick<CanvasWorldProps,
  | "doc"
  | "bridge"
  | "lod"
  | "rasterScene"
  | "wireViewport"
  | "selection"
  | "setSelection"
  | "setHoveredEdgeId"
  | "connecting"
  | "nodesById"
  | "keepExpandedIds"
  | "wireLayouts"
  | "exchanges"
  | "activeHubLayout"
  | "activeAgentSlotLayout"
  | "activeReferenceLayout"
  | "startPortDrag"
  | "edit"
  | "edgeVisualState"
  | "editEdge"
  | "startInputEdgeDrag"
  | "startWaypointDrag"
  | "openAnchoredMenu"
  | "openInputHub"
  | "scheduleCloseInputHub"
  | "revealNode"
  | "reportError"
  | "setInspectorOpen"
  | "setPayloadPeek"
  | "setExchangeModal"
  | "snapshot"
>;

export const EdgeTagsLayer = memo(function EdgeTagsLayer(props: EdgeTagsLayerProps) {
  useSyncExternalStore(subscribeLanguage, getLanguage);
  const {
    doc,
    bridge,
    lod,
    rasterScene,
    wireViewport,
    selection,
    setSelection,
    setHoveredEdgeId,
    connecting,
    nodesById,
    keepExpandedIds,
    wireLayouts,
    exchanges,
    activeHubLayout,
    activeAgentSlotLayout, activeReferenceLayout, startPortDrag,
    edit,
    edgeVisualState,
    editEdge,
    startInputEdgeDrag,
    startWaypointDrag,
    openAnchoredMenu,
    openInputHub,
    scheduleCloseInputHub,
    revealNode,
    reportError,
    setInspectorOpen,
    setPayloadPeek,
    setExchangeModal,
    snapshot,
  } = props;
  const runtime = runtimeIndex(snapshot);
  const hoveredEdgeId = useHoveredEdge();
  const language = useSyncExternalStore(subscribeLanguage, getLanguage, getLanguage);
  const namedReferences = useMemo(() => {
    const names = new Map<string, { label: string; dy: number }>();
    const bundles = new Map<string, string[]>();
    for (const { edge, geom } of wireLayouts) {
      const label = [referenceEndLabel(edge, nodesById.get(edge.source), "out"), referenceEndLabel(edge, nodesById.get(edge.target), "in")].filter(Boolean).join(" → ");
      if (!label) continue;
      names.set(edge.id, { label, dy: 0 });
      const key = `${geom.label.x},${geom.label.y}`;
      const bundle = bundles.get(key);
      if (bundle) bundle.push(edge.id); else bundles.set(key, [edge.id]);
    }
    for (const bundle of bundles.values()) bundle.forEach((id, i) => { names.get(id)!.dy = (i - (bundle.length - 1) / 2) * 28; });
    return names;
  }, [wireLayouts, nodesById, language]);
  const [editingCycle, setEditingCycle] = useState<{ key: string; value: string } | null>(null);
  const cycleBadges = useMemo(() => {
    if (lod) return [];
    const cycles = cyclesOf(doc.nodes, doc.edges, doc.loopLimits);
    if (!cycles.length) return [];
    const wireByEdge = new Map(wireLayouts.map((w) => [w.edge.id, w]));
    const latestRun = snapshot?.runs.findLast((r) => ["running", "waiting", "paused"].includes(r.state)) ?? snapshot?.runs.at(-1);
    return cycles.flatMap((cycle) => {
      const cycleWires = cycle.edgeIds
        .map((eid) => wireByEdge.get(eid))
        .filter((w): w is WireLayout => Boolean(w));
      if (!cycleWires.length) return [];
      const anchor = cycleWires.reduce((best, cur) => (cur.geom.label.y > best.geom.label.y ? cur : best), cycleWires[0]);
      const pos = { x: anchor.geom.label.x, y: anchor.geom.label.y + 24 };
      const box = { x: pos.x - 60, y: pos.y - 16, w: 120, h: 32 };
      if (!intersects(box, wireViewport)) return [];
      const nodeSet = new Set(cycle.nodeIds);
      const current = latestRun
        ? Math.max(0, ...latestRun.steps.filter((s) => nodeSet.has(s.nodeId)).map((s) => s.iteration))
        : 0;
      return [{ cycle, current, pos }];
    });
  }, [doc.nodes, doc.edges, doc.loopLimits, wireLayouts, wireViewport, lod, snapshot?.runs]);
  const visible = useMemo(() => wireLayouts.filter(wire =>
    intersects(wire.extent, wireViewport) &&
    ((!rasterScene && !lod) || ["waiting", "skipped", "broken"].includes(wire.evState) ||
      wire.edge.id === selection.edge || wire.edge.id === hoveredEdgeId ||
      (!lod && (namedReferences.has(wire.edge.id) || !!referenceWireBadge(wire.edge, nodesById.get(wire.edge.source), nodesById.get(wire.edge.target)))) ||
      (!rasterScene && !!wire.edge.waypoints?.length))),
  [wireLayouts, wireViewport, rasterScene, lod, selection.edge, hoveredEdgeId, nodesById, namedReferences]);
  const renderWire = ({ edge, geom, evState }: WireLayout) => {
    if (connecting?.reconnectingEdge?.id === edge.id) {
      return null;
    }
    const waitingTok = runtime.waitingByEdge.get(edge.id);
    const isSpotlight = hoveredEdgeId === edge.id;
    const badge = referenceWireBadge(edge, nodesById.get(edge.source), nodesById.get(edge.target));
    const named = namedReferences.get(edge.id);
    const showTag =
      (!rasterScene && !lod) || !!waitingTok || evState === "skipped" || evState === "broken" ||
      selection.edge === edge.id || isSpotlight || !lod && (!!badge || !!named);
    const waypoints = edge.waypoints ?? [];
    if (!showTag && !waypoints.length) return null;

    const renderTag = () => {
      const edgeSource = nodesById.get(edge.source);
      const edgeTarget = nodesById.get(edge.target);
      const labels = edgeLabels(
        edge,
        edgeSource,
        edgeTarget,
        runtime.latestToken.get(edge.id),
      );
      const loadout = edge.kind === "reference" && isLoadoutNode(edgeSource);
      const referenceSlot = !loadout && edge.kind === "reference" && edgeSource && (edgeTarget?.kind === "agent" || isLoadoutNode(edgeTarget))
        ? effectiveReferenceSlot(edgeSource, edge) : undefined;
      const permission = containerPermission(edgeSource, edge);
      const modeLabel =
        evState === "broken" ? t("flow_graph_disconnected") : edge.kind === "event"
          ? `${t("flow_evt_port")} · ${edge.event?.kinds.length ?? 1}`
          : evState === "skipped"
            ? t("flow_skipped")
            : edge.kind === "continuation"
              ? t(
                  edgeTarget?.kind === "note"
                    ? appendsToTarget(edgeTarget, edge) ? "note_delivery_append" : "note_delivery_replace"
                    : isContainer(edgeTarget)
                    ? "flow_delivery"
                    : edge.sourcePort === "error" ? "flow_error" : edge.mode,
                )
              : badge ? t(badge.labelKey) : loadout ? t("loadout_title") : referenceSlot && referenceSlot !== "inject" ? t("agent_slot_" + referenceSlot) : t(edge.always ? "always" : evState);
      const tagTitle =
        evState === "broken" ? (runtime.edgeDiagnostics.get(edge.id)?.map(item => item.message).join("\n") ?? modeLabel) : edge.kind === "continuation"
          ? `${modeLabel} · ${t(edge.trigger === "auto" ? "automatic" : edge.trigger)}`
          : referenceSlot === "prompt" ? `${t("agent_slot_prompt")} · ${t(evState)}${badge ? " · " + t(badge.labelKey) : ""}` : modeLabel;
      const dimmed = hoveredEdgeId
        ? !isSpotlight
        : selection.edge
          ? selection.edge !== edge.id
          : selection.nodes.length > 0 &&
            !selection.nodes.includes(edge.source) &&
            !selection.nodes.includes(edge.target);

      return (
        <div
          data-edge-id={edge.id}
          data-error-exit={edge.kind === "continuation" && edge.sourcePort === "error" || undefined}
          data-wire-badge={badge?.labelKey}
          className={[
            "edge-tag",
            edge.kind,
            `edge-state-${evState}`,
            badge && "fs-wire-badge",
            badge && rasterScene && !isSpotlight && selection.edge !== edge.id && "is-compact-badge",
            dimmed ? "edge-dim" : "",
            geom.tight ? "tight-tag" : "",
            geom.portLabel && "near-ports",
            geom.portLabel?.fit === "snug" && "snug-tag",
            geom.portLabel &&
              (geom.portLabel.fit === "above" || waitingTok) &&
              "above-ports",
            selection.edge === edge.id ? "selected" : "",
            isSpotlight ? "edge-spotlight" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          style={
            {
              left: 0,
              top: 0,
              transform: `translate3d(${geom.label.x}px, ${geom.label.y + (named?.dy ?? 0)}px, 0)`,
              "--tag-lift":
                geom.portLabel && `${geom.portLabel.lift}px`,
              "--tag-idle-width":
                geom.portLabel &&
                `${geom.portLabel.idleWidth}px`,
            } as React.CSSProperties
          }
        >
          <button
            type="button"
            title={named ? `${named.label} · ${tagTitle}` : tagTitle}
            aria-label={named ? `${named.label} · ${tagTitle}` : tagTitle}
            onClick={(ev) => {
              ev.stopPropagation();
              setSelection({
                nodes: [],
                groups: [],
                edge: edge.id,
              });
              setInspectorOpen(true);
            }}
          >
            <Icon
              name={
                badge ? badge.icon : edge.kind === "continuation"
                  && edge.sourcePort === "error" ? "priorityUrgent" : edge.kind === "continuation"
                  ? {
                      conclusion: "at",
                      session: "clock",
                    }[edge.mode]
                  : referenceSlot ? slotIcons[referenceSlot] : "at"
              }
            />
            <span className="fs-branch-edge-type">
              {labels.list && nodesById.get(edge.source) ? (
                <WireListLabel
                  edge={edge}
                  source={nodesById.get(edge.source)!}
                  fallback={labels.type}
                />
              ) : (
                labels.type
              )}
            </span>
            <span className={"fs-wire-mode-label" + (evState === "skipped" ? " fs-branch-skipped-label" : "")}>
              {named?.label ?? (badge ? t(badge.labelKey) : modeLabel)}
            </span>
            {labels.conversion && (
              <span className="fs-branch-edge-convert">
                {labels.conversion}
              </span>
            )}
            {labels.flags && (
              <span className="fs-branch-edge-logic">
                · {labels.flags}
              </span>
            )}
            {permission !== "read" && badge?.labelKey !== "flow_permission_" + permission && (
              <small>
                {t(`flow_permission_${permission}`)}
                {edge.kind === "reference" && edge.ask ? " ?" : ""}
              </small>
            )}
            {edge.kind === "continuation" && (
              <i className="trigger-indicator">
                <Icon
                  name={
                    edge.trigger === "auto"
                      ? "bolt"
                      : "pause"
                  }
                />
              </i>
            )}
          </button>
          <button
            type="button"
            className="edge-xray"
            title={t("inspectPayload")}
            aria-label={t("inspectPayload")}
            onClick={(ev) => {
              ev.stopPropagation();
              const r =
                ev.currentTarget.getBoundingClientRect();
              setPayloadPeek({
                edgeId: edge.id,
                anchor: { x: r.left, y: r.bottom },
              });
            }}
          >
            <Icon name="xray" />
          </button>
          {waitingTok && (() => {
            const pending = findTokenPendingItem(snapshot, waitingTok.run.id, waitingTok.token.id);
            const primaryAction = pending?.actions.find((a) => a.primary) ?? pending?.actions[0];
            return (
              <button
                type="button"
                className="edge-release"
                title={primaryAction ? pendingActionLabel(primaryAction.label) : t("release")}
                aria-label={primaryAction ? pendingActionLabel(primaryAction.label) : t("release")}
                onClick={(ev) => {
                  ev.stopPropagation();
                  if (pending && primaryAction) {
                    void bridge
                      .resolvePending({ itemId: pending.id, actionId: primaryAction.id })
                      .catch(reportError);
                  } else {
                    void bridge
                      .release(waitingTok.run.id, waitingTok.token.id, true)
                      .catch(reportError);
                  }
                }}
              >
                <Icon name={primaryAction?.icon ?? "play"} />
                <span>{primaryAction ? pendingActionLabel(primaryAction.label) : t("release")}</span>
              </button>
            );
          })()}
        </div>
      );
    };

    return (
      <div
        key={edge.id}
        className={[
          isRemovedLaneWire(edge, nodesById) ? "fs-lane-removed" : "",
          edge.authoredByDirectorNodeId ? "fs-director-edge-build" : "",
        ].filter(Boolean).join(" ") || undefined}
      >
        {showTag && renderTag()}
        {waypoints.map((wp, idx) => (
          <button
            key={`${edge.id}-wp-${idx}`}
            type="button"
            className="waypoint"
            data-edge-id={edge.id}
            aria-label={t("waypoint")}
            style={{ left: wp.x, top: wp.y }}
            onPointerDown={(ev) =>
              startWaypointDrag(ev, edge.id, idx)
            }
            onContextMenu={(ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              openAnchoredMenu(
                { x: ev.clientX, y: ev.clientY },
                [
                  {
                    label: t("removeWaypoint"),
                    icon: "x",
                    danger: true,
                    fn: () =>
                      editEdge(edge.id, {
                        waypoints: waypoints.filter((_, i) => i !== idx),
                      }),
                  },
                ],
              );
            }}
          />
        ))}
      </div>
    );
  };
  return (
    <>
      <WireTags wires={visible} renderWire={renderWire} semantic={lod} />
      <div
        className="fs-tags-layer"
        data-fs-semantic={lod || undefined}
      >
        {/* Cycle-level round limit badges (A7) */}
        {cycleBadges.map(({ cycle, current, pos }) => {
          const isEditing = editingCycle?.key === cycle.key;
          const commit = () => {
            if (!editingCycle) return;
            const parsed = Math.max(1, Math.min(99, Math.trunc(Number(editingCycle.value) || cycle.maxRounds)));
            edit((d) => { setCycleMaxRounds(d, cycle.key, parsed); });
            setEditingCycle(null);
          };
          return (
            <div
              key={`cycle-${cycle.key}`}
              className="fs-cycle-badge"
              data-cycle-key={cycle.key}
              style={{ left: pos.x, top: pos.y }}
              onPointerDown={(ev) => ev.stopPropagation()}
            >
              {isEditing ? (
                <form
                  className="fs-cycle-badge-form"
                  onSubmit={(ev) => {
                    ev.preventDefault();
                    commit();
                  }}
                >
                  <Icon name="loopPlus" />
                  <input
                    type="number"
                    min={1}
                    max={99}
                    autoFocus
                    aria-label={t("cycleMaxRounds")}
                    value={editingCycle.value}
                    onChange={(ev) => setEditingCycle({ key: cycle.key, value: ev.target.value })}
                    onBlur={commit}
                    onKeyDown={(ev) => {
                      if (ev.key === "Escape") {
                        ev.stopPropagation();
                        setEditingCycle(null);
                      }
                    }}
                  />
                </form>
              ) : (
                <button
                  type="button"
                  title={t("cycleMaxRoundsHint")}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    setEditingCycle({ key: cycle.key, value: String(cycle.maxRounds) });
                  }}
                >
                  <Icon name="loopPlus" />
                  <span>{t("cycleRoundsBadge", { current, max: cycle.maxRounds })}</span>
                </button>
              )}
            </div>
          );
        })}

        {/* Exchange Count Pill Tags */}
        {!lod &&
          exchanges.map((ex) => {
            const fg = collapsedAncestor(doc, ex.from);
            const tg = collapsedAncestor(doc, ex.to);
            if (fg && fg.id === tg?.id) return null;
            const boxA = fg
              ? groupBox(fg)
              : nodeBox(
                  doc.nodes.find((n) => n.id === ex.from)!,
                  lod,
                  keepExpandedIds.has(ex.from),
                );
            const boxB = tg
              ? groupBox(tg)
              : nodeBox(
                  doc.nodes.find((n) => n.id === ex.to)!,
                  lod,
                  keepExpandedIds.has(ex.to),
                );
            const geom = exchangeRoute(boxA, boxB);
            const sent = ex.items.filter(
              (m) => m.fromId === ex.from,
            ).length;
            const back = ex.items.length - sent;
            const latest = ex.items[ex.items.length - 1];
            return (
              <div
                key={`ex-tag-${ex.id}`}
                className={`exchange-tag ${geom.side ? "side" : ""}`}
                style={{ left: geom.label.x, top: geom.label.y }}
              >
                <button
                  type="button"
                  onClick={() => setExchangeModal(ex)}
                >
                  <Icon name="chat" />
                  {sent > 0 && <i className="mc f">↓{sent}</i>}
                  {back > 0 && <i className="mc b">↑{back}</i>}
                  <em>
                    {latest.text.slice(0, 20)}
                    {latest.text.length > 20 ? "…" : ""}
                  </em>
                </button>
              </div>
            );
          })}

        {activeReferenceLayout && <NodeReferenceSlotPanel layout={activeReferenceLayout} doc={doc} connecting={connecting} edit={edit}
          startPortDrag={startPortDrag} startInputEdgeDrag={startInputEdgeDrag} close={scheduleCloseInputHub}
          open={() => openInputHub(activeReferenceLayout.nodeId, "reference", activeReferenceLayout.direction)}
          inspect={edge => { setSelection({ nodes: [], groups: [], edge }); setInspectorOpen(true); }} />}
        {activeAgentSlotLayout && activeAgentSlotLayout.progress > 0.01 && <AgentSlotPanel editEdge={editEdge}
          layout={activeAgentSlotLayout} doc={doc} snapshot={snapshot} bridge={bridge} connecting={connecting} edit={edit}
          open={() => openInputHub(activeAgentSlotLayout.nodeId, "reference")} close={scheduleCloseInputHub}
          pull={(event, edge) => startInputEdgeDrag(event, edge, { keepHub: true })}
          inspect={(edgeId) => { setSelection({ nodes: [], groups: [], edge: edgeId }); setInspectorOpen(true); }} />}

        {/* Multi-Input Hover Fan-Out Satellites ("一输入一节点" ComfyUI Deck) */}
        {activeHubLayout && activeHubLayout.progress > 0.01 && (
          <>
            <div
              className="fs-hub-corridor"
              style={{
                left: activeHubLayout.corridorBox.x,
                top: activeHubLayout.corridorBox.y,
                width: Math.max(
                  24,
                  activeHubLayout.portPoint.x -
                    10 -
                    activeHubLayout.corridorBox.x,
                ),
                height: activeHubLayout.corridorBox.h,
              }}
              onPointerEnter={() =>
                openInputHub(
                  activeHubLayout.nodeId,
                  activeHubLayout.kind,
                  "in",
                  activeHubLayout.portId,
                )
              }
              onPointerLeave={() => scheduleCloseInputHub()}
            />
            <svg
              className="fs-hub-overlay-svg"
              style={{
                left: activeHubLayout.corridorBox.x,
                top: activeHubLayout.corridorBox.y,
                width: activeHubLayout.corridorBox.w,
                height: activeHubLayout.corridorBox.h,
              }}
              viewBox={`${activeHubLayout.corridorBox.x} ${activeHubLayout.corridorBox.y} ${activeHubLayout.corridorBox.w} ${activeHubLayout.corridorBox.h}`}
              aria-hidden="true"
            >
              <circle
                cx={activeHubLayout.portPoint.x}
                cy={activeHubLayout.portPoint.y}
                r={8 + 4 * activeHubLayout.progress}
                className={`fs-hub-port-aura kind-${activeHubLayout.kind}`}
                style={{ opacity: activeHubLayout.progress * 0.85 }}
              />
              {activeHubLayout.satellites.map((sat) => {
                const fPath = hubFilamentPath(
                  sat.wireOut,
                  activeHubLayout.portPoint,
                );
                const isHot = hoveredEdgeId === sat.edge.id;
                const isDim = Boolean(hoveredEdgeId) && !isHot;
                return (
                  <g
                    key={`fil-${sat.edge.id}`}
                    style={{ opacity: sat.opacity }}
                  >
                    <path
                      d={fPath}
                      className={[
                        "fs-hub-filament",
                        `kind-${sat.edge.kind}`,
                        isHot ? "is-hot" : "",
                        isDim ? "is-dim" : "",
                      ]
                        .filter(Boolean)
                        .join(" ")}
                    />
                    <path
                      d={fPath}
                      className={[
                        "fs-hub-filament-pulse",
                        `kind-${sat.edge.kind}`,
                        isHot ? "is-hot" : "",
                      ]
                        .filter(Boolean)
                        .join(" ")}
                    />
                  </g>
                );
              })}
            </svg>
            {activeHubLayout.satellites.map((sat) => {
              const evState = edgeVisualState(sat.edge);
              const isHot = hoveredEdgeId === sat.edge.id;
              const label = referenceTitle(sat.sourceNode, sat.edge);
              const modeGlyph =
                sat.edge.kind === "continuation"
                  ? sat.edge.mode === "session"
                    ? "⏱"
                    : "→"
                  : sat.edge.kind === "event" ? "ϟ" : "@";
              return (
                <button
                  key={`sat-${sat.edge.id}`}
                  type="button"
                  data-edge-id={sat.edge.id}
                  className={[
                    "fs-input-satellite",
                    `kind-${sat.edge.kind}`,
                    `state-${evState}`,
                    isHot ? "is-hot" : "",
                    selection.edge === sat.edge.id
                      ? "is-selected"
                      : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  style={{
                    left: sat.cx,
                    top: sat.cy,
                    width: sat.w,
                    height: sat.h,
                    opacity: sat.opacity,
                    transform: `translate(-50%, -50%) scale(${sat.scale})`,
                  }}
                  title={`${label} · ${t(sat.edge.kind === "event" ? "flow_evt_wire" : sat.edge.kind)} · ${t("dragInputTip")}`}
                  onPointerEnter={() => {
                    openInputHub(
                      activeHubLayout.nodeId,
                      activeHubLayout.kind,
                      "in",
                      activeHubLayout.portId,
                    );
                    setHoveredEdgeId(sat.edge.id);
                  }}
                  onPointerLeave={() => {
                    setHoveredEdgeId((prev) =>
                      prev === sat.edge.id ? null : prev,
                    );
                    scheduleCloseInputHub();
                  }}
                  onPointerDown={(ev) =>
                    startInputEdgeDrag(ev, sat.edge)
                  }
                  onDoubleClick={(ev) => {
                    ev.stopPropagation();
                    revealNode(sat.sourceNode.id);
                  }}
                >
                  <i className="fs-sat-pin fs-sat-pin-in" />
                  <span className="fs-sat-icon">
                    <Icon
                      name={kindIconName(
                        sat.sourceNode.kind,
                        sat.sourceNode.flowType,
                      )}
                    />
                  </span>
                  <span className="fs-sat-title user-content">
                    {label}
                  </span>
                  <kbd className="fs-sat-mode">{modeGlyph}</kbd>
                  <Icon name="grip" className="ic fs-sat-grip" />
                  <i className="fs-sat-pin fs-sat-pin-out" />
                </button>
              );
            })}
          </>
        )}

        {/* Floating ComfyUI Wire Action HUD */}
        {connecting &&
          (connecting.reason ||
            connecting.reconnectingEdge ||
            connecting.snappedTarget) && (
            <div
              className={[
                "fs-wire-hud",
                connecting.snappedTarget
                  ? connecting.snappedTarget.isOriginalTarget
                    ? "hud-neutral"
                    : "hud-snap"
                  : "hud-disconnect",
              ].join(" ")}
              style={{
                left: connecting.current.x,
                top: connecting.current.y - 24,
              }}
            >
              <Icon
                name={connecting.snappedTarget ? "bolt" : "unplug"}
              />
              <span>
                {connecting.reason
                  ? t(connecting.reason)
                  : connecting.reconnectingEdge
                    ? connecting.snappedTarget
                      ? connecting.snappedTarget.isOriginalTarget
                        ? t("keepConnected")
                        : t("reconnectTo", {
                            name: connecting.snappedTarget.label,
                          })
                      : t("dropToDisconnect")
                    : t("connectTo", {
                        name: connecting.snappedTarget?.label ?? "",
                      })}
              </span>
            </div>
          )}
      </div>
    </>
  );
});

const noopSubscribe = () => () => {};
const nullSnapshot = () => null;

const WireTags = memo(function WireTags({ wires, renderWire, semantic }: {
  wires: WireLayout[];
  renderWire: (wire: WireLayout) => React.ReactNode;
  semantic: boolean;
}) {
  const store = useCanvasInteractionStore();
  // A scene without visible capsules has no per-frame React subscription.
  const drag = useSyncExternalStore(wires.length ? store.subscribeDrag : noopSubscribe,
    wires.length ? store.getDrag : nullSnapshot);
  const resolved = useSyncExternalStore(wires.length ? store.subscribeDragRoutes : noopSubscribe,
    wires.length ? store.getDragRoutes : nullSnapshot);
  return <div className={drag ? "fs-tags-layer fs-wire-labels fs-live-edge-tags" : "fs-tags-layer fs-wire-labels"}
    data-fs-semantic={semantic || undefined}>
    {wires.map(wire => {
      if (!drag?.affectedEdgeIds.has(wire.edge.id)) return renderWire(wire);
      const current = previewDragWire(wire, drag);
      const routed = resolved?.drag === drag && resolved.routes.get(wire.edge.id);
      return renderWire(routed ? { ...current, geom: routed.geom, extent: routed.extent } : current);
    })}
  </div>;
});
