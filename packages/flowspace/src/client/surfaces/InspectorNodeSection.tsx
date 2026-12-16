import { Select } from "../ui/Select.tsx";
import { terminalExec } from "../../core/nodes/operations.ts";
import { scriptType } from "../../core/nodes/script.ts";
import { SandboxWidgetView } from "../nodes/SandboxWidgetView.tsx";
import { isLoadoutNode } from "../../core/nodes/loadout.ts";
import { LoadoutFields } from "../nodes/LoadoutView.tsx";
import { AgentCheckResults } from "../nodes/AgentCheckResults.tsx";
import { useState } from "react";
import { PromptPreview } from "./PromptPreview.tsx";
import { isTriggerNode, nodeCapabilities } from "../../core/nodes/policy.ts";
import { TriggerPolicyFields } from "../nodes/InteractionViews.tsx";
import { catalogVersion, flowTitle } from "../catalog.ts";
import { GraphDiagnostics } from "./GraphDiagnostics.tsx";
import type {
  AgentHumanPolicy,
  CanvasControlAction,
  CanvasTrustTier,
  FlowNode,
  FlowspaceDocument,
  FlowspaceSnapshot,
  RunMode,
  StartRequest,
  WorkspaceBrief,
} from "../../types.ts";
import { isContainer } from "../../core/containers.ts";
import { descriptorOf, isExecutable } from "../../core/nodes/registry.ts";
import { subtypeGroupOf, switchNodeSubtype } from "../../core/nodes/subtypeSwitch.ts";
import type { CanvasBridge } from "../bridge.ts";
import type { EdgePatch } from "../canvas/canvasTypes.ts";
import { InspectorExplainSection } from "../components/NodeExplainChip.tsx";
import { RoleInspectorFields } from "../canvas/cards/RoleNodeBody.tsx";
import { getLanguage, t } from "../i18n.ts";
import { Icon } from "../icons.tsx";
import { ConfigForm } from "../nodes/ConfigForm.tsx";
import { ScriptEditor } from "../nodes/ScriptView.tsx";
import { AuthorNodeButton, localized } from "./AuthorNodeDialog.tsx";
import { compositeId, latestComposite } from "../../core/composites.ts";
import { ContainerHistory } from "../nodes/ContainerControls.tsx";
import { DataCallDetails } from "../nodes/DataCallDetails.tsx";
import { BudgetFields } from "../nodes/PlayViews.tsx";
import { runtimeIndex } from "../sceneModel.ts";
import { nodeStatusOf } from "./formatters.ts";

export interface InspectorNodeSectionProps {
  onUpgradeComposite?(id: string): void;
  doc: FlowspaceDocument;
  snapshot: FlowspaceSnapshot | null;
  workspaces: WorkspaceBrief[];
  bridge?: CanvasBridge;
  selectedNode: FlowNode;
  onEditNode: (id: string, changes: Partial<FlowNode>) => void;
  onEditEdge: (id: string, changes: EdgePatch) => void;
  onDisconnectEdge: (id: string) => void;
  onApplyConfig: (id: string, config: NonNullable<FlowNode["config"]>, version: number) => Promise<void>;
  onDeleteSelection: () => void;
  onOpenNativeChat: (sessionId: string) => void;
  onOpenDetail: (nodeId: string) => void;
  onOpenWindow: (nodeId: string) => void;
  onRunFromHere?: (nodeId: string) => void;
  onRunOnly?: (nodeId: string) => void;
  onRunToHere?: (nodeId: string) => void;
  onForkHypothesis?: (nodeId: string) => void;
  onStopNode?: (nodeId: string) => void;
  onShowToast?: (msg: string) => void;
}

export function InspectorNodeSection({
  doc,
  snapshot,
  workspaces,
  bridge,
  selectedNode,
  onEditNode,
  onEditEdge,
  onDisconnectEdge,
  onApplyConfig,
  onDeleteSelection,
  onOpenNativeChat,
  onOpenDetail,
  onOpenWindow,
  onRunFromHere,
  onRunOnly,
  onRunToHere,
  onForkHypothesis,
  onStopNode,
  onShowToast,
  onUpgradeComposite,
}: InspectorNodeSectionProps) {
      const [previewOpen, setPreviewOpen] = useState(false);
      const [droppedNotice, setDroppedNotice] = useState("");
      const controlPolicy = selectedNode.canvasPolicy ?? {};
      const updateControlPolicy = (patch: Partial<NonNullable<FlowNode["canvasPolicy"]>>) => onEditNode(selectedNode.id, {
        canvasPolicy: { ...controlPolicy, ...patch },
      });
      const controlActions: CanvasControlAction[] = ["inspect", "read_doc", "validate", "present", "edit_add", "edit_full", "start", "control", "watch", "answer", "release", "board"];
      const limitKeys = ["maxSpawnDepth", "maxStartsPerTurn", "maxTreeRuns", "maxWakeupsPerStep", "maxWatchRegistrationsPerStep", "maxWatchDurationSec"] as const;
      const state = nodeStatusOf(snapshot, selectedNode.id);
      const tainted = !!selectedNode.sessionId && runtimeIndex(snapshot).taintedSessions.has(selectedNode.sessionId);
      const webFetched = !!selectedNode.sessionId && runtimeIndex(snapshot).webFetchedSessions.has(selectedNode.sessionId);
      const descriptor = selectedNode.kind === "flow" ? descriptorOf(selectedNode.flowType) : undefined;
      const executable = isExecutable(selectedNode);
      const composite = compositeId(selectedNode.flowType);
      const newer = composite && latestComposite(composite);
      const subtypeGroup = selectedNode.kind === "flow" ? subtypeGroupOf(selectedNode.flowType) : undefined;
      const forkCandidates = selectedNode.kind === "agent"
        ? doc.nodes.filter((n) => n.kind === "agent" && n.id !== selectedNode.id)
        : [];
      const canRunPartial = Boolean(
        onRunFromHere || onRunOnly || onRunToHere || bridge,
      );

      return (
        <div className="inspector-content">
          <span className="eyebrow">{descriptor ? flowTitle(selectedNode.flowType) : selectedNode.kind}</span>
          <h2 className="user-content">{selectedNode.title}</h2>
          <GraphDiagnostics diagnostics={runtimeIndex(snapshot).nodeDiagnostics.get(selectedNode.id)}>
            <button type="button" className="text-button" onClick={onDeleteSelection}>{t("delete")}</button>
          </GraphDiagnostics>
          {executable && (
            <span className={`status status-${state}`}>
              <i />
              {t(state)}
            </span>
          )}

          {executable && bridge && (
            <InspectorExplainSection
              key={`explain-${selectedNode.id}`}
              nodeId={selectedNode.id}
              snapshot={snapshot}
              bridge={bridge}
            />
          )}

          {selectedNode.kind === "agent" && (tainted || webFetched) && <p className={tainted ? "fs-slot-warning" : "inspector-description"} role="status">
            {t(tainted ? "flow_taint_session_hint" : "flow_taint_web_observed")}
          </p>}
          {selectedNode.kind === "agent" && <section className="fs-agent-identity-settings">
            <label className="fs-field"><span className="field-label">{t("agent_identity_mode")}</span>
              <Select className="text-field select-field" value={selectedNode.identityMode ?? "append"}
                onChange={event => onEditNode(selectedNode.id, { identityMode: event.target.value as FlowNode["identityMode"] })}>
                {(["append", "persona", "exclusive"] as const).map(mode => <option key={mode} value={mode}>{t("agent_identity_" + mode)}</option>)}
              </Select>
            </label>
            <label className="fs-field"><span className="field-label">{t("agent_checks_max_rounds")}</span>
              <input className="text-field" type="number" min={1} max={5} step={1} value={selectedNode.maxCheckRounds ?? 2}
                onChange={event => { if (event.target.value && event.target.validity.valid) onEditNode(selectedNode.id, { maxCheckRounds: event.target.valueAsNumber }); }} />
            </label>
            <AgentCheckResults step={runtimeIndex(snapshot).steps.get(selectedNode.id)?.findLast(step => !!step.checks?.length)} nodes={doc.nodes} />
            {selectedNode.identityMode === "exclusive" && <p className="fs-slot-warning" role="status">{t("agent_identity_exclusive_warning")}</p>}
            {bridge && <button type="button" className="button-quiet" onClick={() => setPreviewOpen(true)}><Icon name="eye" />{t("agent_prompt_preview")}</button>}
            {previewOpen && bridge && <PromptPreview node={selectedNode} bridge={bridge} onClose={() => setPreviewOpen(false)} />}
          </section>}
          {selectedNode.kind === "role" && <RoleInspectorFields node={selectedNode} snapshot={snapshot} bridge={bridge}
            onEdit={(patch) => onEditNode(selectedNode.id, patch)} />}

          {selectedNode.kind === "agent" && selectedNode.canvasRole && (
            <section className={`fs-control-inspector fs-control-${selectedNode.canvasRole}`}>
              <div className="fs-control-inspector-title">
                <span>{selectedNode.canvasRole === "director" ? t("control_director") : t("control_operator")}</span>
                <span className="fs-director-badge">{t(`ctrl_${selectedNode.trustTier ?? "collaborate"}`)}</span>
              </div>
              <div className="fs-control-tier-switch" role="radiogroup" aria-label={t("ctrl_focus")}>
                {(["observe", "collaborate", "autonomous"] as const).map((tier: CanvasTrustTier) => (
                  <button
                    key={tier}
                    type="button"
                    className={(selectedNode.trustTier ?? "collaborate") === tier ? "selected" : ""}
                    aria-pressed={(selectedNode.trustTier ?? "collaborate") === tier}
                    onClick={() => onEditNode(selectedNode.id, { trustTier: tier })}
                  >
                    {t(`ctrl_${tier}`)}
                  </button>
                ))}
              </div>
              <details className="fs-control-advanced">
                <summary>{t("ctrl_advanced")}</summary>
                <label className="field-label">{t("ctrl_scope")}
                  <Select
                    className="select-field"
                    value={selectedNode.canvasPolicy?.scope?.kind ?? "canvas"}
                    onChange={(event) => onEditNode(selectedNode.id, {
                      canvasPolicy: {
                        ...selectedNode.canvasPolicy,
                        scope: {
                          kind: event.target.value as "canvas" | "groups" | "nodes",
                          ...(selectedNode.canvasPolicy?.scope?.ids ? { ids: selectedNode.canvasPolicy.scope.ids } : {}),
                        },
                      },
                    })}
                  >
                    <option value="canvas">canvas</option>
                    <option value="groups">groups</option>
                    <option value="nodes">nodes</option>
                  </Select>
                </label>
                {controlPolicy.scope?.kind !== "canvas" && <label className="field-label">{t("ctrl_scope_targets")}
                  <Select multiple className="select-field" value={controlPolicy.scope?.ids ?? []}
                    onChange={event => updateControlPolicy({ scope: { kind: controlPolicy.scope?.kind ?? "nodes", ids: Array.from(event.target.selectedOptions, option => option.value) } })}>
                    {doc.nodes.map(node => <option key={node.id} value={node.id}>{node.title}</option>)}
                  </Select>
                </label>}
                <label className="field-label">{t("ctrl_human_handling")}
                  <Select className="select-field" value={controlPolicy.humanHandling ?? "allow"}
                    onChange={event => updateControlPolicy({ humanHandling: event.target.value as AgentHumanPolicy })}>
                    {(["allow", "confirm", "human-only"] as const).map(value => <option key={value} value={value}>{value}</option>)}
                  </Select>
                </label>
                <label className="field-label">{t("ctrl_release_handling")}
                  <Select className="select-field" value={controlPolicy.releaseHandling ?? "confirm"}
                    onChange={event => updateControlPolicy({ releaseHandling: event.target.value as AgentHumanPolicy })}>
                    {(["allow", "confirm", "human-only"] as const).map(value => <option key={value} value={value}>{value}</option>)}
                  </Select>
                </label>
                <div className="fs-control-action-grid">
                  {controlActions.map(action => <label className="switch-row" key={action}><span>{action}</span>
                    <input type="checkbox" checked={controlPolicy.allowedActions?.includes(action) ?? false}
                      onChange={event => updateControlPolicy({ allowedActions: event.target.checked
                        ? [...new Set([...(controlPolicy.allowedActions ?? []), action])]
                        : (controlPolicy.allowedActions ?? []).filter(value => value !== action) })} />
                  </label>)}
                </div>
                <div className="fs-control-limits">
                  {limitKeys.map(key => <label className="field-label" key={key}>{key}
                    <input type="number" className="text-field" min={0}
                      value={controlPolicy.limits?.[key] ?? ""}
                      onChange={event => updateControlPolicy({ limits: { ...controlPolicy.limits, [key]: event.target.value === "" ? undefined : Number(event.target.value) } })} />
                  </label>)}
                </div>
              </details>
            </section>
          )}
          {selectedNode.canvasRole === "director" && <details className="fs-control-history">
            <summary>{t("ctrl_history")}</summary>
            <div className="fs-control-history-list">
              {(snapshot?.directorBatches ?? []).filter(batch => batch.actorNodeId === selectedNode.id).toReversed().map(batch => <div className="fs-control-history-row" key={batch.id}>
                <div><b>{batch.summary}</b><small>{new Date(batch.at).toLocaleString()}</small></div>
                <span className={`fs-control-status fs-control-status-${batch.kind === "revert" ? "reverted" : "applied"}`}>{t(batch.kind === "revert" ? "ctrl_reverted" : "ctrl_applied")}</span>
                {batch.kind === "apply" && bridge && <button type="button" className="button-quiet" onClick={() => void bridge.revertDirectorBatch(batch.id)}>{t("ctrl_revert_batch")}</button>}
              </div>)}
            </div>
          </details>}

          <label className="field-label">{t("name")}</label>
          <input
            className="text-field"
            value={selectedNode.title}
            onChange={(e) =>
              onEditNode(selectedNode.id, {
                title: e.target.value,
                customTitle: true,
              })
            }
          />

          {subtypeGroup && (
            <section className="fs-subtype-switcher">
              <label className="fs-field">
                <span className="field-label">{t("subtypeSwitchLabel")}</span>
                <Select
                  className="text-field select-field"
                  value={selectedNode.flowType ?? subtypeGroup.defaultFlowType}
                  onChange={(event) => {
                    const nextType = event.target.value;
                    if (nextType === selectedNode.flowType) return;
                    const { patch, droppedFields } = switchNodeSubtype(selectedNode, nextType, getLanguage());
                    onEditNode(selectedNode.id, patch);
                    if (droppedFields.length) {
                      const notice = t("subtypeSwitchDropped", { fields: droppedFields.join(", ") });
                      setDroppedNotice(notice);
                      onShowToast?.(notice);
                    } else {
                      setDroppedNotice("");
                    }
                  }}
                >
                  {subtypeGroup.subtypes.map((sub) => (
                    <option key={sub} value={sub}>
                      {flowTitle(sub)}
                    </option>
                  ))}
                </Select>
              </label>
              {droppedNotice && <p className="fs-slot-warning" role="status">{droppedNotice}</p>}
            </section>
          )}

          {executable && (
            <section className="fs-run-mode-section">
              <label className="field-label">{t("runMode")}</label>
              <div className="choice-buttons vertical">
                {(["auto", "confirm", "bypass", "off"] as const).map((val: RunMode) => (
                  <button
                    key={val}
                    type="button"
                    className={selectedNode.runMode === val ? "selected" : ""}
                    onClick={() => onEditNode(selectedNode.id, { runMode: val })}
                  >
                    {t(`runMode_${val}`)}
                  </button>
                ))}
              </div>
              <p className="inspector-description">
                {t(`runMode_${selectedNode.runMode}_hint`)}
              </p>
            </section>
          )}

          {selectedNode.kind === "flow" && bridge && <SandboxWidgetView key={selectedNode.id} node={selectedNode} doc={doc} snapshot={snapshot}
            bridge={bridge} surface="inspector" run={runtimeIndex(snapshot).latestRun.get(selectedNode.id)}
            applyConfig={async patch => { const config = { ...selectedNode.config, ...patch }; await onApplyConfig(selectedNode.id, config, descriptor?.version ?? selectedNode.configVersion ?? 1); return config; }} />}
          {isLoadoutNode(selectedNode) && <LoadoutFields nodeId={selectedNode.id} doc={doc} editEdge={onEditEdge} disconnect={onDisconnectEdge} />}
          {composite && <section className="fs-author-version"><b>{localized("组合定义", "Composite")} · v{selectedNode.configVersion}</b>{newer && newer.version > (selectedNode.configVersion ?? 1) && <button className="button-primary" onClick={() => onUpgradeComposite?.(selectedNode.id)}>{localized("升级到新版本", "Upgrade to latest")} · v{newer.version}</button>}</section>}
          {selectedNode.flowType === scriptType && bridge && <><ScriptEditor key={selectedNode.id} node={selectedNode} bridge={bridge} inspector/><AuthorNodeButton doc={doc} ids={[selectedNode.id]} workspaces={workspaces} bridge={bridge} script /></>}
          {descriptor && selectedNode.flowType !== scriptType && !isLoadoutNode(selectedNode) && <ConfigForm resolvedUi={selectedNode.resolvedUi} key={JSON.stringify([selectedNode.id, selectedNode.flowType, selectedNode.config, catalogVersion])}
            nodeId={selectedNode.id} descriptor={descriptor} value={selectedNode.config ?? descriptor.defaultConfig} bridge={bridge} resolvedPorts={selectedNode.resolvedPorts}
            connectedPorts={doc.edges.flatMap(edge => [
              ...(edge.source === selectedNode.id ? [{ id: edge.sourcePort ?? "out", direction: "out" as const }] : []),
              ...(edge.target === selectedNode.id ? [{ id: edge.targetPort ?? "in", direction: "in" as const }] : []),
            ])}
            apply={config => onApplyConfig(selectedNode.id, config, descriptor.version)} />}
          {isTriggerNode(selectedNode) && <TriggerPolicyFields node={selectedNode} defaults={doc.settings.triggerGuards}
            change={trigger => onEditNode(selectedNode.id, { trigger })} />}
          {nodeCapabilities(selectedNode).needsHuman && <details className="fs-control-advanced">
            <summary>{t("ctrl_agent_policy")}</summary>
            <label className="field-label">{t("ctrl_policy_mode")}
              <Select className="select-field" value={String((selectedNode.config?.agentPolicy as { mode?: string } | undefined)?.mode ?? "allow")}
                onChange={event => onApplyConfig(selectedNode.id, {
                  ...(selectedNode.config ?? {}),
                  agentPolicy: { ...((selectedNode.config?.agentPolicy as object | undefined) ?? {}), mode: event.target.value },
                }, descriptor?.version ?? selectedNode.configVersion ?? 1)}>
                {(["allow", "confirm", "human-only"] as const).map(value => <option key={value} value={value}>{value}</option>)}
              </Select>
            </label>
            <label className="field-label">{t("ctrl_policy_allowed_nodes")}
              <Select multiple className="select-field"
                value={((selectedNode.config?.agentPolicy as { allowedNodeIds?: string[] } | undefined)?.allowedNodeIds ?? [])}
                onChange={event => onApplyConfig(selectedNode.id, {
                  ...(selectedNode.config ?? {}),
                  agentPolicy: {
                    ...((selectedNode.config?.agentPolicy as object | undefined) ?? {}),
                    mode: (selectedNode.config?.agentPolicy as { mode?: string } | undefined)?.mode ?? "allow",
                    allowedNodeIds: Array.from(event.target.selectedOptions, option => option.value),
                  },
                }, descriptor?.version ?? selectedNode.configVersion ?? 1)}>
                {doc.nodes.filter(node => node.kind === "agent").map(node => <option key={node.id} value={node.id}>{node.title}</option>)}
              </Select>
            </label>
          </details>}
          {selectedNode.flowType === terminalExec.flowType && selectedNode.config?.mode === "interactive" &&
            <label className="field-label">{t("flow_exec_terminal_owner")}
              <Select className="select-field" value={selectedNode.terminalSessionId ?? ""}
                onChange={event => onEditNode(selectedNode.id, { terminalSessionId: event.target.value || undefined })}>
                <option value="">{t("flow_exec_terminal_upstream")}</option>
                {doc.nodes.filter(node => node.kind === "agent" && node.sessionId).map(node =>
                  <option key={node.id} value={node.sessionId}>{node.title}</option>)}
              </Select>
            </label>}
          {descriptor?.family === "data" &&
            <DataCallDetails key={selectedNode.id} steps={runtimeIndex(snapshot).steps.get(selectedNode.id)} />}
          {isContainer(selectedNode) && <ContainerHistory
            key={selectedNode.id} nodeId={selectedNode.id} doc={doc} snapshot={snapshot} bridge={bridge} />}
          {selectedNode.kind === "agent" && (
            <>
              <label className="switch-row">
                {t("flow_bp_title")}
                <button type="button" role="switch" aria-checked={!!selectedNode.breakpoint} className="switch"
                  onClick={() => onEditNode(selectedNode.id, { breakpoint: !selectedNode.breakpoint })} />
              </label>
              <label className="switch-row">
                {t("flow_exec_canvas_tools")}
                <button type="button" role="switch" aria-checked={!!selectedNode.canvasToolsOnly} className="switch"
                  onClick={() => onEditNode(selectedNode.id, { canvasToolsOnly: !selectedNode.canvasToolsOnly })} />
              </label>
              <details><summary>{t("flow_budget_title")}</summary>
                <BudgetFields value={selectedNode.budget} update={budget => onEditNode(selectedNode.id, { budget })} />
              </details>
              {selectedNode.masterOf && <details><summary>{t("flow_lane_bindings")}</summary>
                {(["provider", "model", "persona", "cwd"] as const).map(key => <label key={key} className="field-label">
                  {t(`flow_lane_bind_${key}`)}
                  <input className="text-field fs-var-mono" value={selectedNode.laneBindings?.[key] ?? ""}
                    onChange={event => onEditNode(selectedNode.id, { laneBindings: { ...selectedNode.laneBindings,
                      [key]: event.target.value || undefined } })} />
                </label>)}
              </details>}
              <label className="field-label">{t("workspace")}</label>
              <Select
                className="text-field"
                disabled={!!selectedNode.sessionId}
                value={selectedNode.workspaceId ?? ""}
                onChange={(e) => {
                  const ws = workspaces.find((w) => w.id === e.target.value);
                  onEditNode(selectedNode.id, {
                    workspaceId: e.target.value || undefined,
                    cwd: ws?.path,
                  });
                }}
              >
                <option value="">{t("currentWorkspace")}</option>
                {workspaces.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </Select>

              {(selectedNode.branch || selectedNode.worktreePath) && (
                <p className="muted user-content">
                  {t("affiliation")}:{" "}
                  {[
                    selectedNode.branch,
                    selectedNode.worktreePath?.split(/[\\/]/).pop(),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              )}

              <label className="field-label">{t("sessionOrigin")}</label>
              <div className="choice-buttons">
                <button
                  type="button"
                  disabled={!!selectedNode.sessionId}
                  className={!selectedNode.sessionOrigin ? "selected" : ""}
                  onClick={() => onEditNode(selectedNode.id, { sessionOrigin: undefined })}
                >
                  {t("sessionOriginNew")}
                </button>
                <button
                  type="button"
                  disabled={!!selectedNode.sessionId || !forkCandidates.length}
                  className={selectedNode.sessionOrigin?.fork ? "selected" : ""}
                  onClick={() => {
                    const fallback = selectedNode.sessionOrigin?.fork ?? forkCandidates[0]?.id;
                    if (fallback) onEditNode(selectedNode.id, { sessionOrigin: { fork: fallback } });
                  }}
                >
                  {t("sessionOriginFork")}
                </button>
              </div>
              {selectedNode.sessionOrigin?.fork && (
                <Select
                  className="text-field select-field"
                  disabled={!!selectedNode.sessionId}
                  value={selectedNode.sessionOrigin.fork}
                  onChange={(e) =>
                    onEditNode(selectedNode.id, {
                      sessionOrigin: e.target.value ? { fork: e.target.value } : undefined,
                    })
                  }
                >
                  <option value="">{t("sessionOriginSelect")}</option>
                  {forkCandidates.map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>
                      {candidate.title}
                    </option>
                  ))}
                </Select>
              )}
              {selectedNode.sessionId && (
                <p className="inspector-description">{t("sessionOriginLocked")}</p>
              )}

              <label className="field-label">{t("nodeInstruction")}</label>
              <textarea
                className="text-field"
                rows={3}
                value={selectedNode.instruction}
                placeholder={t("nodeInstructionPlaceholder")}
                onChange={(e) =>
                  onEditNode(selectedNode.id, { instruction: e.target.value })
                }
              />

              <label className="field-label">{t("nodeDraft")}</label>
              <textarea
                className="text-field"
                rows={2}
                value={selectedNode.draft}
                placeholder={t("nodeDraftPlaceholder")}
                onChange={(e) =>
                  onEditNode(selectedNode.id, { draft: e.target.value })
                }
              />

              {selectedNode.lastSubmittedTask && (
                <>
                  <label className="field-label">{t("lastSubmittedHistory")}</label>
                  <pre className="file-preview user-content">{selectedNode.lastSubmittedTask}</pre>
                </>
              )}

              <details className="fs-control-advanced">
                <summary>{t("advancedSettings")}</summary>
                <div className="switch-row">
                  <span>{t("planMode")}</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={!!selectedNode.planMode}
                    className="switch"
                    onClick={() =>
                      onEditNode(selectedNode.id, {
                        planMode: !selectedNode.planMode,
                      })
                    }
                  />
                </div>
                <p className="inspector-description">{t("planModeHint")}</p>

                <label className="field-label">{t("nativeTriggerLabel")}</label>
                <div className="choice-buttons">
                  {(
                    [
                      [
                        "inherit",
                        t("inheritGlobal", {
                          state: doc.settings.nativeChatTriggers
                            ? t("enabled")
                            : t("disabled"),
                        }),
                      ],
                      ["enabled", t("enabled")],
                      ["disabled", t("disabled")],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={
                        selectedNode.nativeTrigger === val ? "selected" : ""
                      }
                      onClick={() =>
                        onEditNode(selectedNode.id, { nativeTrigger: val })
                      }
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <p className="inspector-description">{t("nativeTriggerHint")}</p>

                <label className="field-label">{t("rerunRule")}</label>
                <Select
                  className="text-field"
                  value={selectedNode.rerun ?? "change"}
                  onChange={(e) =>
                    onEditNode(selectedNode.id, {
                      rerun: e.target.value as FlowNode["rerun"],
                    })
                  }
                >
                  <option value="change">{t("onInput")}</option>
                  <option value="update">{t("onUpdate")}</option>
                  <option value="always">{t("everyRun")}</option>
                </Select>
                <p className="inspector-description">{t("rerunHint")}</p>
              </details>

              <div className="inspector-divider" />
              {state === "running" && (onStopNode || bridge) && (
                <button
                  type="button"
                  className="button danger"
                  onClick={() => {
                    if (onStopNode) {
                      onStopNode(selectedNode.id);
                    } else {
                      void bridge?.stopNode(selectedNode.id);
                    }
                  }}
                >
                  <Icon name="stop" />
                  <span>{t("stopAgent")}</span>
                </button>
              )}

              {canRunPartial && (
                <>
                  <button
                    type="button"
                    className="button"
                    onClick={() => {
                      if (onRunFromHere) {
                        onRunFromHere(selectedNode.id);
                      } else {
                        void bridge?.start({
                          kind: "single" as StartRequest["kind"],
                          nodeIds: [selectedNode.id],
                        });
                      }
                    }}
                  >
                    <Icon name="play" />
                    <span>{t("runStartSingle")}</span>
                  </button>
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => {
                      if (onRunOnly) {
                        onRunOnly(selectedNode.id);
                      } else {
                        void bridge?.start({
                          kind: "only" as StartRequest["kind"],
                          nodeIds: [selectedNode.id],
                        });
                      }
                    }}
                  >
                    <Icon name="runFrom" />
                    <span>{t("runOnlyThis")}</span>
                  </button>
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => {
                      if (onRunToHere) {
                        onRunToHere(selectedNode.id);
                      } else {
                        void bridge?.start({
                          kind: "to-node" as StartRequest["kind"],
                          nodeIds: [selectedNode.id],
                        });
                      }
                    }}
                  >
                    <Icon name="runTo" />
                    <span>{t("runToHere")}</span>
                  </button>
                </>
              )}

              {onForkHypothesis && selectedNode.sessionId && (
                <button
                  type="button"
                  className="text-button"
                  title={t("forkHypothesisTip")}
                  onClick={() => onForkHypothesis(selectedNode.id)}
                >
                  <Icon name="fork" />
                  <span>{t("forkHypothesis")}</span>
                </button>
              )}

              <button
                type="button"
                className="button"
                onClick={() => onOpenDetail(selectedNode.id)}
              >
                <Icon name="card" />
                <span>{t("executionDetail")}</span>
              </button>
              <button
                type="button"
                className="text-button"
                onClick={() => onOpenWindow(selectedNode.id)}
              >
                <Icon name="pop" />
                <span>{t("openWindow")}</span>
              </button>
              {selectedNode.sessionId && (
                <button
                  type="button"
                  className="text-button"
                  onClick={() => onOpenNativeChat(selectedNode.sessionId!)}
                >
                  <Icon name="chat" />
                  <span>{t("openNativeChat")}</span>
                </button>
              )}
            </>
          )}

          {selectedNode.kind === "flow" && executable && canRunPartial && (
            <>
              <div className="inspector-divider" />
              <button
                type="button"
                className="button"
                onClick={() => {
                  if (onRunFromHere) onRunFromHere(selectedNode.id);
                  else void bridge?.start({ kind: "single", nodeIds: [selectedNode.id] });
                }}
              >
                <Icon name="play" />
                <span>{t("runStartSingle")}</span>
              </button>
              <button
                type="button"
                className="text-button"
                onClick={() => {
                  if (onRunOnly) onRunOnly(selectedNode.id);
                  else void bridge?.start({ kind: "only", nodeIds: [selectedNode.id] });
                }}
              >
                <Icon name="runFrom" />
                <span>{t("runOnlyThis")}</span>
              </button>
              <button
                type="button"
                className="text-button"
                onClick={() => {
                  if (onRunToHere) onRunToHere(selectedNode.id);
                  else void bridge?.start({ kind: "to-node", nodeIds: [selectedNode.id] });
                }}
              >
                <Icon name="runTo" />
                <span>{t("runToHere")}</span>
              </button>
            </>
          )}

          <div className="switch-row">
            <span>{t("pin")}</span>
            <button
              type="button"
              role="switch"
              aria-checked={!!selectedNode.pinned}
              className="switch"
              onClick={() =>
                onEditNode(selectedNode.id, { pinned: !selectedNode.pinned })
              }
            />
          </div>

          <div className="inspector-divider" />
          <button
            type="button"
            className="text-button danger"
            onClick={onDeleteSelection}
          >
            <Icon name="trash" />
            <span>{t("deleteNode")}</span>
          </button>
          {selectedNode.kind === "agent" && (
            <small className="muted">{t("removeKeepSession")}</small>
          )}
        </div>
      );
}
