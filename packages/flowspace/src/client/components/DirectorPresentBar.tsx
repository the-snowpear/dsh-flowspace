import { useEffect, useMemo, useState } from "react";
import type { DirectorPresentation, FlowspaceSnapshot, StartRequest } from "../../types.ts";
import type { CanvasBridge } from "../bridge.ts";
import { t } from "../i18n.ts";
import { Icon } from "../icons.tsx";

export interface DirectorPresentBarProps {
  presentation: DirectorPresentation;
  snapshot: FlowspaceSnapshot | null;
  bridge: CanvasBridge;
  onFocusNode: (nodeId: string) => void;
  flush: () => Promise<void>;
  launchScope: (request: StartRequest) => void;
  onContinueEditing?: (nodeIds: string[]) => void;
  onSaveTemplate?: (groupId: string) => void;
  onToast?: (message: string) => void;
  onDismiss: () => void;
}

export function DirectorPresentBar({
  presentation,
  snapshot,
  bridge,
  onFocusNode,
  flush,
  launchScope,
  onContinueEditing,
  onSaveTemplate,
  onToast,
  onDismiss,
}: DirectorPresentBarProps) {
  const [stepIndex, setStepIndex] = useState(0);
  const [follow, setFollow] = useState(true);
  const steps = presentation.steps ?? [];
  const currentStep = steps[stepIndex];
  const focusIds = useMemo(
    () => currentStep?.nodeIds.length ? currentStep.nodeIds : presentation.nodeIds,
    [currentStep?.nodeIds, presentation.nodeIds],
  );
  const batch = presentation.batchId
    ? snapshot?.directorBatches?.find((item) => item.id === presentation.batchId)
    : undefined;
  const turnKey = batch?.turnKey;
  const createdIds = batch ? [...batch.createdNodeIds] : presentation.nodeIds;
  const groupId = createdIds
    .map((id) => snapshot?.document.nodes.find((node) => node.id === id))
    .find((node) => node?.kind === "group")?.id;

  useEffect(() => {
    setStepIndex(0);
    setFollow(true);
  }, [presentation.id]);

  useEffect(() => {
    const stopFollow = (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest(".fs-director-present-bar")) return;
      if (target?.closest(".fs-canvas-area")) setFollow(false);
    };
    window.addEventListener("pointerdown", stopFollow, true);
    window.addEventListener("wheel", stopFollow, { capture: true, passive: true });
    return () => {
      window.removeEventListener("pointerdown", stopFollow, true);
      window.removeEventListener("wheel", stopFollow, true);
    };
  }, []);

  useEffect(() => {
    if (!follow || !focusIds.length) return;
    onFocusNode(focusIds[0]);
  }, [follow, focusIds, onFocusNode]);

  return (
    <aside className="fs-director-present-bar" aria-label={presentation.title}>
      <div className="fs-director-present-mark"><Icon name="lead" /></div>
      <div className="fs-director-present-copy">
        <div className="fs-director-present-kicker">{t("control_director")}</div>
        <strong>{presentation.title}</strong>
        <p>{presentation.summary}</p>
        {presentation.usageHint && <small>{presentation.usageHint}</small>}
        {currentStep && (
          <div className="fs-director-present-step">
            <span>{currentStep.title}</span>
            <small>{currentStep.detail}</small>
          </div>
        )}
      </div>
      <div className="fs-director-present-actions">
        {steps.length > 0 && (
          <div className="fs-director-step-actions">
            <button type="button" disabled={stepIndex <= 0} onClick={() => setStepIndex((index) => Math.max(0, index - 1))}>{t("ctrl_present_previous")}</button>
            <button type="button" disabled={stepIndex >= steps.length - 1} onClick={() => setStepIndex((index) => Math.min(steps.length - 1, index + 1))}>{t("ctrl_present_next")}</button>
            <button type="button" onClick={() => setStepIndex(steps.length - 1)}>{t("ctrl_present_skip")}</button>
          </div>
        )}
        <label className="fs-director-follow-toggle">
          <input type="checkbox" checked={follow} onChange={(event) => setFollow(event.target.checked)} />
          {t("ctrl_follow_camera")}
        </label>
        <div className="fs-director-present-nodes">
          {focusIds.slice(0, 8).map((id) => {
            const node = snapshot?.document.nodes.find((item) => item.id === id);
            if (!node) return null;
            return <button key={id} type="button" onClick={() => { setFollow(false); onFocusNode(id); }}>{node.title}</button>;
          })}
        </div>
        <div className="fs-director-step-actions">
          {presentation.canTryRun && createdIds.length > 0 && (
            <button type="button" onClick={() => { void flush().then(() => launchScope({ kind: groupId ? "group" : "selection", nodeIds: groupId ? [groupId] : createdIds })); }}>{t("ctrl_try_run")}</button>
          )}
          <button type="button" onClick={() => onContinueEditing?.(createdIds)}>{t("ctrl_continue_edit")}</button>
          {turnKey && (
            <button type="button" onClick={() => { void bridge.revertDirectorTurn(turnKey).then((result) => onToast?.(t("ctrl_reverted_nodes", { count: result.revertedIds.length }))); }}>{t("ctrl_revert_turn")}</button>
          )}
          <button type="button" onClick={() => groupId ? onSaveTemplate?.(groupId) : onToast?.(t("ctrl_template_group_required"))}>{t("ctrl_save_template")}</button>
        </div>
        <button type="button" className="fs-director-present-close" title={t("ctrl_present_close")} aria-label={t("ctrl_present_close")} onClick={() => { void bridge.dismissPresentation(); onDismiss(); }}><Icon name="x" /></button>
      </div>
    </aside>
  );
}
