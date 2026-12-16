import { useState } from "react";
import { Select } from "../ui/Select.tsx";
import { descriptorOf } from "../../core/nodes/registry.ts";
import { isAgentToolReference } from "../../core/nodes/policy.ts";
import { isLoadoutNode } from "../../core/nodes/loadout.ts";
import { effectiveReferenceSlot, expandAgentReferences, isMessageSlot } from "../../core/agentSlots.ts";
import { editableAgentSlots, hasSlotPanel, slotAccepts } from "../canvas/agentSlotLayout.ts";
import { referenceEndLabel } from "../nodes/edgeLabels.ts";
import type { AgentReferenceSlot } from "../../sdk/index.ts";
import { wirePortIds } from "../canvas/canvasGraphOps.ts";
import { GraphDiagnostics } from "./GraphDiagnostics.tsx";
import { runtimeIndex } from "../sceneModel.ts";
import type {
  FlowEdge,
  FlowspaceDocument,
  FlowspaceRun,
  FlowspaceSnapshot,
  FlowToken,
} from "../../types.ts";
import { canConnect, canStreamTo, singleValueInput, structuredInput, supportsEmission } from "../../core/connect.ts";
import { deliveryChange, isContainer, readOnlyContainerSlot } from "../../core/containers.ts";
import { cycleForEdge } from "../../core/graph.ts";
import { canInsertFanout } from "../../core/fanout.ts";
import type { CanvasBridge } from "../bridge.ts";
import type { EdgePatch } from "../canvas/canvasTypes.ts";
import { capsuleStateOf } from "../geometry.ts";
import { t } from "../i18n.ts";
import { Icon, kindIconName } from "../icons.tsx";
import { EdgeLogicForm } from "../nodes/ConfigForm.tsx";
import { DeliverySettings, PermissionSettings, ToolPermissionSettings } from "../nodes/ContainerControls.tsx";
import { EventSettings } from "../nodes/InteractionViews.tsx";
import { PayloadPeekCard } from "../PayloadPeekPopover.tsx";
import { needsManualRelease } from "./formatters.ts";
import { findTokenPendingItem, pendingActionLabel } from "./PendingItemsView.tsx";

export interface InspectorEdgeSectionProps {
  doc: FlowspaceDocument;
  snapshot: FlowspaceSnapshot | null;
  bridge?: CanvasBridge;
  selectedEdge: FlowEdge;
  titleOf: (id: string) => string;
  triggerExtendLoop: (runId: string, edgeId: string, nodeId?: string) => void;
  onEditEdge: (id: string, changes: EdgePatch) => void;
  onSetCycleMaxRounds?: (cycleKey: string, maxRounds: number) => void;
  onDeleteSelection: () => void;
  onInsertFanout?: (edgeId: string) => void;
  onReleaseToken: (runId: string, tokenId: string, accept: boolean) => void;
}

function ReferenceSnapshotControls({ edge, bridge, edit, canFreeze }: {
  edge: Extract<FlowEdge, { kind: "reference" }>; bridge?: CanvasBridge;
  edit: InspectorEdgeSectionProps["onEditEdge"]; canFreeze: boolean;
}) {
  const frozen = edge.snapshotText !== undefined || edge.snapshotContent !== undefined;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const capture = async () => {
    if (!bridge) return;
    setBusy(true);
    setError("");
    try {
      const { title, text, content } = await bridge.readReferenceSnapshot({ edgeId: edge.id });
      edit(edge.id, { snapshotTitle: title, snapshotText: text, snapshotContent: content, snapshotMeta: { at: Date.now() },
        permission: undefined, ask: undefined });
    } catch (cause) { setError(String(cause)); }
    finally { setBusy(false); }
  };
  return <section className="fs-reference-mode">
    <strong className="field-label">{t(frozen ? "reference_snapshot" : "reference_live")}</strong>
    <div className="button-row">
      {(frozen || canFreeze) && <button type="button" className="text-button" disabled={!bridge || busy} onClick={capture}>
        <Icon name={frozen ? "refresh" : "pin"} />{t(frozen ? "refreshSnapshot" : "reference_freeze")}</button>}
      {frozen && <button type="button" className="text-button" disabled={busy} onClick={() => edit(edge.id,
        { snapshotTitle: undefined, snapshotText: undefined, snapshotContent: undefined, snapshotMeta: undefined })}>{t("reference_unfreeze")}</button>}
    </div>
    {!frozen && canFreeze && edge.permission && edge.permission !== "read" && <p className="inspector-description">{t("reference_freeze_grant_hint")}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}

export function InspectorEdgeSection({
  doc,
  snapshot,
  bridge,
  selectedEdge,
  titleOf,
  triggerExtendLoop,
  onEditEdge,
  onSetCycleMaxRounds,
  onDeleteSelection,
  onInsertFanout,
  onReleaseToken,
}: InspectorEdgeSectionProps) {
      const sourceNode = doc.nodes.find((n) => n.id === selectedEdge.source);
      const targetNode = doc.nodes.find((n) => n.id === selectedEdge.target);
      const containerTarget = isContainer(targetNode);
      const refEdge = selectedEdge.kind === "reference" ? selectedEdge : undefined;
      const loadoutMount = Boolean(refEdge && isLoadoutNode(sourceNode) && hasSlotPanel(targetNode));
      const loadoutEntries = loadoutMount && targetNode ? expandAgentReferences(doc, targetNode.id)
        .filter(reference => reference.via[0] === sourceNode!.id) : [];
      const cycle = selectedEdge.kind === "continuation"
        ? cycleForEdge(doc.nodes, doc.edges, selectedEdge.id, doc.loopLimits)
        : undefined;
      const mergedCount = runtimeIndex(snapshot).latestToken.get(selectedEdge.id)?.source.meta?.mergedCount ?? 0;
      const toolReference = Boolean(refEdge && sourceNode && hasSlotPanel(targetNode) && isAgentToolReference(sourceNode, refEdge));
      const messageReference = !!(!loadoutMount && refEdge && sourceNode && isMessageSlot(effectiveReferenceSlot(sourceNode, refEdge)));
      const referenceSlot = !loadoutMount && refEdge && sourceNode && hasSlotPanel(targetNode)
        ? effectiveReferenceSlot(sourceNode, refEdge) : undefined;
      const diagnostics = runtimeIndex(snapshot).edgeDiagnostics.get(selectedEdge.id);
      const reconnect = (direction: "in" | "out") => doc.nodes.flatMap((candidate) =>
        wirePortIds(candidate, selectedEdge.kind, direction).flatMap((portId) => {
          const change = direction === "in"
            ? { target: candidate, targetPort: portId, ...deliveryChange(selectedEdge, targetNode, candidate) } : { source: candidate, sourcePort: portId };
          return canConnect({ ...selectedEdge, source: sourceNode, target: targetNode, ...change, edges: doc.edges, edgeId: selectedEdge.id }).ok
            ? [{ value: JSON.stringify([candidate.id, portId]), title: candidate.title + " · " + portId }] : [];
        }));
      const hasStructuredOutput = selectedEdge.kind === "continuation" &&
        sourceNode && targetNode && supportsEmission(sourceNode, targetNode, selectedEdge.targetPort);
      const waitingTokens: { run: FlowspaceRun; token: FlowToken }[] =
        snapshot?.runs
          .filter((r) => ["running", "waiting", "paused"].includes(r.state))
          .flatMap((run) =>
            run.tokens
              .filter(
                (tk) =>
                  tk.edgeId === selectedEdge.id &&
                  needsManualRelease(tk),
              )
              .map((token) => ({ run, token })),
          ) ?? [];

      return (
        <div className="inspector-content">
          <span className="eyebrow">{t(selectedEdge.kind === "event" ? "flow_evt_wire" : selectedEdge.kind)}</span>
          <h2 className="user-content">
            {[titleOf(selectedEdge.source), referenceEndLabel(selectedEdge, sourceNode, "out")].filter(Boolean).join(" · ")}
            <span>→</span>
            {[titleOf(selectedEdge.target), referenceEndLabel(selectedEdge, targetNode, "in")].filter(Boolean).join(" · ")}
          </h2>
          {targetNode && singleValueInput(targetNode, selectedEdge.kind, selectedEdge.targetPort) && <p className="inspector-description">{t("single_value_input_hint")}</p>}
          {mergedCount > 1 && <p className="inspector-description" role="status">{t("flow_merged_inputs", { count: mergedCount })}</p>}

          <GraphDiagnostics edge diagnostics={diagnostics}>
            <button type="button" className="text-button" onClick={onDeleteSelection}>{t("flow_graph_delete_wire")}</button>
          </GraphDiagnostics>
          {!!diagnostics?.length && <div className="fs-reconnect-fields">{(["out", "in"] as const).map((direction) => {
            const options = reconnect(direction);
            return <label className="fs-field" key={direction}><span className="field-label">{t(direction === "out" ? "flow_graph_reconnect_source" : "flow_graph_reconnect_target")}</span>
              <Select className="text-field select-field" value="" disabled={!options.length} onChange={(event) => {
                const [id, port] = JSON.parse(event.target.value) as [string, string];
                onEditEdge(selectedEdge.id, direction === "out" ? { source: id, sourcePort: port } : { target: id, targetPort: port });
              }}>
                <option value="">{t(options.length ? "flow_graph_choose_port" : "flow_graph_no_port")}</option>
                {options.map((option) => <option key={option.value} value={option.value}>{option.title}</option>)}
              </Select>
            </label>;
          })}</div>}
          {loadoutMount && refEdge && <section className="fs-edge-slot-settings fs-loadout-preview">
            <div className="switch-row"><span>{t("loadout_read_only")}</span>
              <button type="button" role="switch" className="switch" aria-label={t("loadout_read_only")}
                aria-checked={!!refEdge.readOnlyOverride} onClick={() => onEditEdge(refEdge.id, { readOnlyOverride: !refEdge.readOnlyOverride })} />
            </div>
            <p className="inspector-description">{t("loadout_read_only_hint")}</p>
            <span className="field-label">{t("loadout_sources", { count: loadoutEntries.length })}</span>
            <div className="reference-list">{loadoutEntries.map(reference => <div key={reference.edge.id} data-reference-edge={reference.edge.id}>
              <Icon name={kindIconName(reference.source.kind, reference.source.flowType)} /><span className="user-content">{reference.edge.slotLabel ?? reference.source.title}</span>
              <small>{t("agent_slot_" + reference.slot)}</small>
              {reference.edge.readOnlyOverride && <small>{t("loadout_read_only")}</small>}
            </div>)}</div>
          </section>}
          {refEdge && sourceNode && !loadoutMount && !toolReference && referenceSlot !== "check" && <ReferenceSnapshotControls
            key={refEdge.id} edge={refEdge} bridge={bridge} edit={onEditEdge}
            canFreeze={referenceSlot === "prompt" || ["git", "changes", "terminal", "note", "display"].includes(sourceNode.kind)} />}
          {referenceSlot && refEdge && sourceNode && <section className="fs-edge-slot-settings">
            <label className="fs-field"><span className="field-label">{t("agent_slots_title")}</span>
              <Select className="text-field select-field" value={referenceSlot} onChange={event => onEditEdge(refEdge.id, { slot: event.target.value as AgentReferenceSlot })}>
                {!editableAgentSlots.includes(referenceSlot) && <option value={referenceSlot}>{t("agent_slot_" + referenceSlot)}</option>}
                {editableAgentSlots.filter(slot => slotAccepts(sourceNode, slot, refEdge.sourcePort)).map(slot => <option key={slot} value={slot}>{t("agent_slot_" + slot)}</option>)}
              </Select>
            </label>
            <label className="fs-field"><span className="field-label">{t("agent_slot_label")}</span>
              <input className="text-field" value={refEdge.slotLabel ?? ""} placeholder={sourceNode.title}
                onChange={event => onEditEdge(refEdge.id, { slotLabel: event.target.value || undefined })} />
            </label>
            <label className="fs-field"><span className="field-label">{t("agent_slot_order")}</span>
              <input className="text-field" type="number" step={1} value={refEdge.slotOrder ?? 0}
                onChange={event => { if (event.target.value && event.target.validity.valid) onEditEdge(refEdge.id, { slotOrder: event.target.valueAsNumber }); }} />
            </label>
            {referenceSlot === "context" && <label className="fs-field"><span className="field-label">{t("agent_slot_refresh")}</span>
              <Select className="text-field select-field" value={refEdge.slotPin ?? "live"}
                onChange={event => onEditEdge(refEdge.id, { slotPin: event.target.value as "live" | "turn" })}>
                <option value="live">{t("agent_slot_live")}</option><option value="turn">{t("agent_slot_turn")}</option>
              </Select>
            </label>}
            {referenceSlot === "check" && descriptorOf(sourceNode.flowType)?.checkStyle &&
              <p className="inspector-description">{t("agent_checks_branch_hint")}</p>}
            {referenceSlot === "identity" && sourceNode.kind === "agent" && <p className="fs-slot-warning">{t("agent_slot_agent_identity")}</p>}
          </section>}
          {selectedEdge.kind === "event" ? <EventSettings edge={selectedEdge} edit={onEditEdge} /> : selectedEdge.kind === "continuation" ? (
            <>
              {targetNode && isContainer(targetNode)
                ? <DeliverySettings edge={selectedEdge} target={targetNode} edit={onEditEdge} />
                : sourceNode?.kind === "agent" && targetNode && !structuredInput(targetNode, selectedEdge.targetPort) && <>
              <label className="field-label">{t("mode")}</label>
              <div className="mode-options">
                {(
                  [
                    ["conclusion", "turn"],
                    ["session", "clock"],
                  ] as const
                ).map(([mode, glyph]) => {
                  const eligibility = canConnect({ ...selectedEdge, mode, source: sourceNode, target: targetNode,
                    edges: doc.edges, edgeId: selectedEdge.id });
                  return (
                    <button
                      key={mode}
                      type="button"
                      className={selectedEdge.mode === mode ? "selected" : ""}
                      disabled={!eligibility.ok}
                      title={eligibility.ok ? undefined : t(eligibility.reason)}
                      onClick={() => onEditEdge(selectedEdge.id, { mode })}
                    >
                      <Icon name={glyph} />
                      <span>
                        <b>{t(mode)}</b>
                        <small>{t(`${mode}Description`)}</small>
                      </span>
                    </button>
                  );
                })}
              </div>
                </>}

              <label className="field-label">{t("trigger")}</label>
              <div className="choice-buttons">
                {(
                  [
                    ["auto", "automatic"],
                    ["confirm", "confirm"],
                  ] as const
                ).map(([value, labelKey]) => (
                  <button
                    key={value}
                    type="button"
                    className={selectedEdge.trigger === value ? "selected" : ""}
                    onClick={() =>
                      onEditEdge(selectedEdge.id, { trigger: value })
                    }
                  >
                    {t(labelKey)}
                  </button>
                ))}
              </div>

              {selectedEdge.trigger === "confirm" && <details className="fs-control-advanced">
                <summary>{t("ctrl_release_policy")}</summary>
                <label className="field-label">{t("ctrl_policy_mode")}
                  <Select className="select-field" value={selectedEdge.agentReleasePolicy?.mode ?? "confirm"}
                    onChange={event => onEditEdge(selectedEdge.id, { agentReleasePolicy: {
                      ...selectedEdge.agentReleasePolicy,
                      mode: event.target.value as "allow" | "confirm" | "human-only",
                    } })}>
                    {(["allow", "confirm", "human-only"] as const).map(value => <option key={value} value={value}>{value}</option>)}
                  </Select>
                </label>
                <label className="field-label">{t("ctrl_policy_allowed_nodes")}
                  <Select multiple className="select-field" value={selectedEdge.agentReleasePolicy?.allowedNodeIds ?? []}
                    onChange={event => onEditEdge(selectedEdge.id, { agentReleasePolicy: {
                      mode: selectedEdge.agentReleasePolicy?.mode ?? "confirm",
                      allowedNodeIds: Array.from(event.target.selectedOptions, option => option.value),
                    } })}>
                    {doc.nodes.filter(node => node.kind === "agent").map(node => <option key={node.id} value={node.id}>{node.title}</option>)}
                  </Select>
                </label>
              </details>}

              {hasStructuredOutput && (
                <>
                  <span className="field-label" id="fs-edge-emit-mode">{t("flow_emit_mode")}</span>
                  <div className="choice-buttons" role="group" aria-labelledby="fs-edge-emit-mode">
                    {(["end", "stream"] as const).map(mode => {
                      const selected = (selectedEdge.emitMode ?? "end") === mode;
                      const enabled = mode === "end" || canStreamTo(targetNode, selectedEdge.targetPort);
                      return <button key={mode} type="button" className={selected ? "selected" : ""}
                        aria-pressed={selected} disabled={!enabled} title={enabled ? undefined : t("flow_emit_stream_targets")}
                        onClick={() => onEditEdge(selectedEdge.id, { emitMode: mode })}>
                        {t(mode === "end" ? "flow_emit_end" : "flow_emit_stream")}
                      </button>;
                    })}
                  </div>
                </>
              )}
              {!containerTarget && cycle && <><label className="field-label" htmlFor="fs-edge-rounds">
                {t("cycleMaxRounds")}
              </label>
              <div className="rounds-field">
                <input
                  id="fs-edge-rounds"
                  type="number"
                  min={1}
                  max={99}
                  value={cycle.maxRounds}
                  onChange={(e) => {
                    const next = Math.max(1, Math.min(99, Math.trunc(Number(e.target.value) || 3)));
                    onSetCycleMaxRounds?.(cycle.key, next);
                  }}
                />
                <span>{t("rounds", { count: cycle.maxRounds })}</span>
              </div>
              <p className="inspector-description">{t("cycleMaxRoundsHint")}</p></>}

              {!containerTarget && <details className="fs-control-advanced">
                <summary>{t("flow_edge_advanced")}</summary>
                <EdgeLogicForm edge={selectedEdge} apply={logic => onEditEdge(selectedEdge.id, { logic })} />
              </details>}
            </>
          ) : (
            <>
              {sourceNode && hasSlotPanel(targetNode) && isContainer(sourceNode) &&
                (readOnlyContainerSlot(referenceSlot) ? <p className="inspector-description">{t("slot_read_only")}</p>
                  : <PermissionSettings edge={selectedEdge} source={sourceNode} edit={onEditEdge} />)}
              {toolReference && <ToolPermissionSettings edge={selectedEdge} edit={onEditEdge}
                tainted={!!targetNode?.sessionId && runtimeIndex(snapshot).taintedSessions.has(targetNode.sessionId)} />}
              {messageReference && <>
              <p className="inspector-description">
                {t(selectedEdge.always ? "alwaysTip" : "pendingTip")}
              </p>
              <div className="switch-row">
                <span>{t("always")}</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={selectedEdge.always}
                  className="switch"
                  onClick={() =>
                    onEditEdge(selectedEdge.id, {
                      always: !selectedEdge.always,
                    })
                  }
                />
              </div>
              <div className="reference-list">
                <div>
                  <Icon
                    name={kindIconName(
                      doc.nodes.find((n) => n.id === selectedEdge.source)
                        ?.kind ?? "file",
                    )}
                  />
                  <span className="user-content">
                    {titleOf(selectedEdge.source)}
                  </span>
                  <small>
                    {t(capsuleStateOf(selectedEdge, snapshot?.sourceVersions))}
                  </small>
                </div>
              </div>
              {selectedEdge.sentVersion && !selectedEdge.always && (
                <button
                  type="button"
                  className="text-button"
                  onClick={() =>
                    onEditEdge(selectedEdge.id, { sentVersion: "" })
                  }
                >
                  <Icon name="refresh" />
                  <span>{t("rearmCapsule")}</span>
                </button>
              )}
              </>}
            </>
          )}

          {/* Glass-Box Wire Payload X-Ray Card */}
          {onInsertFanout && canInsertFanout(doc, selectedEdge) &&
            <button type="button" className="text-button" onClick={() => onInsertFanout(selectedEdge.id)}>
              <Icon name="fanout" /><span>{t("flow_insert_fanout")}</span>
            </button>}
          <PayloadPeekCard
            edge={selectedEdge}
            doc={doc}
            snapshot={snapshot}
            bridge={bridge}
          />

          {waitingTokens.map(({ run, token }) => {
            const pending = findTokenPendingItem(snapshot, run.id, token.id);
            return (
              <div className="approval-box" key={token.id}>
                <span className="approval-heading">
                  <Icon name={token.loopCapReached ? "loopPlus" : "pause"} />
                  <b>
                    {t(
                      token.loopCapReached
                        ? "loopCapGate"
                        : "waitingConfirmation",
                    )}
                  </b>
                </span>
                <div className="approval-snippet user-content">
                  {token.source.text.slice(0, 320) || token.source.title}
                </div>
                <div className="button-row">
                  {pending && bridge ? (
                    pending.actions.map((action) => (
                      <button
                        key={action.id}
                        type="button"
                        data-pending-action={action.id}
                        className={action.primary ? "button button-amber" : "button button-quiet"}
                        onClick={() =>
                          void bridge.resolvePending({ itemId: pending.id, actionId: action.id })
                        }
                      >
                        {action.icon && <Icon name={action.icon} />}
                        <span>{pendingActionLabel(action.label)}</span>
                      </button>
                    ))
                  ) : (
                    <>
                      {token.loopCapReached ? (
                        <button
                          type="button"
                          className="button button-amber"
                          onClick={() =>
                            triggerExtendLoop(
                              run.id,
                              selectedEdge.id,
                              selectedEdge.target,
                            )
                          }
                        >
                          <Icon name="loopPlus" />
                          <span>{t("extendLoopOne")}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="button button-amber"
                          onClick={() => onReleaseToken(run.id, token.id, true)}
                        >
                          <Icon name="play" />
                          <span>{t("release")}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="button button-quiet"
                        onClick={() => onReleaseToken(run.id, token.id, false)}
                      >
                        <span>{t("dismiss")}</span>
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}

          {(selectedEdge.waypoints?.length ?? 0) > 0 && (
            <button
              type="button"
              className="text-button"
              onClick={() => onEditEdge(selectedEdge.id, { waypoints: [] })}
            >
              <Icon name="x" />
              <span>{t("clearWaypoints")}</span>
            </button>
          )}

          <div className="inspector-divider" />
          <button
            type="button"
            className="text-button danger"
            onClick={onDeleteSelection}
          >
            <Icon name="trash" />
            <span>{t("deleteConnection")}</span>
          </button>
        </div>
      );
}
