import type {
  CanvasSnapshot,
  FlowspaceDocument,
  FlowspaceSnapshot,
  WorkflowTemplate,
} from "../../types.ts";
import type { CanvasBridge } from "../bridge.ts";
import { getLanguage, t } from "../i18n.ts";
import { Icon } from "../icons.tsx";
import { TeamLibrary, type TeamLibraryFocus } from "../TeamLibrary.tsx";
import { allTemplates, teamRevisionDifferences } from "../templates.ts";
import { formatDate, templateCapabilityBadges } from "./formatters.ts";
import { MiniGraph } from "./MiniGraph.tsx";
import { PageEmpty, PageHeader, PageTabs } from "./PageFrame.tsx";

type LibraryTab = "patterns" | "mine" | "snapshots" | "teams";
type Trait = { key: string; label: string; tone?: "warn" | "bad" };

function Traits({ items }: { items: Trait[] }) {
  if (!items.length) return null;
  return (
    <ul className="fs-wf-traits">
      {items.map((item) => (
        <li key={item.key} className={item.tone ? `is-${item.tone}` : undefined}>{item.label}</li>
      ))}
    </ul>
  );
}

export function WorkflowsSurface({
  tab,
  onTabChange,
  libraryFocus,
  bridge,
  doc,
  snapshot,
  onInstantiate,
  onPreviewTemplate,
  onExportTemplate,
  onImport,
  onDeleteTemplate,
  onRestoreSnapshot,
  onDeleteSnapshot,
  onReturnCanvas,
}: {
  tab: LibraryTab;
  onTabChange: (next: LibraryTab) => void;
  /** The role or blueprint the team library should open. */
  libraryFocus?: TeamLibraryFocus;
  bridge: CanvasBridge;
  doc: FlowspaceDocument;
  snapshot: FlowspaceSnapshot | null;
  onInstantiate: (template: WorkflowTemplate) => void;
  onPreviewTemplate: (template: WorkflowTemplate) => void;
  onExportTemplate: (template: WorkflowTemplate) => void;
  onImport: () => void;
  onDeleteTemplate: (templateId: string) => void;
  onRestoreSnapshot: (snap: CanvasSnapshot) => void;
  onDeleteSnapshot: (snapId: string) => void;
  onReturnCanvas: () => void;
}) {
  const templates = allTemplates(doc, getLanguage());
  const shownTemplates = templates.filter((tpl) => (tab === "patterns" ? tpl.builtin : !tpl.builtin));
  const snapshots = doc.snapshots ?? [];
  const teams = tab === "teams";
  const wireRouting = doc.prefs?.wireRouting;

  const templateCard = (tpl: WorkflowTemplate, idx: number) => {
    const title = tpl.builtin ? t(tpl.title) : tpl.title;
    const description = tpl.builtin ? t(tpl.description) : tpl.description;
    const continuations = tpl.edges.filter((e) => e.kind === "continuation").length;
    const traits: Trait[] = [
      ...templateCapabilityBadges(tpl).map((badge, i) => ({
        key: `b${i}`,
        label: badge.label,
        tone: badge.warn ? ("warn" as const) : undefined,
      })),
      ...teamRevisionDifferences(tpl, snapshot?.teamBlueprints).map((change) => ({
        key: change.id,
        label: t("teamRevisionDifference", change),
        tone: "warn" as const,
      })),
    ];
    return (
      <article key={tpl.id} className="fs-wf-card" style={{ ["--i" as string]: Math.min(idx, 8) }}>
        <button
          type="button"
          className="fs-wf-preview"
          title={t("previewTemplate")}
          aria-label={`${t("previewTemplate")} · ${title}`}
          onClick={() => onPreviewTemplate(tpl)}
        >
          <MiniGraph nodes={tpl.nodes} edges={tpl.edges} messageLinks={tpl.messageLinks} wireRouting={wireRouting} />
          <span className="fs-wf-peek" aria-hidden="true">
            <Icon name="eye" />
            {t("previewTemplate")}
          </span>
        </button>
        <div className="fs-wf-body">
          <h3 className={tpl.builtin ? undefined : "user-content"}>{title}</h3>
          {description && <p className={tpl.builtin ? undefined : "user-content"}>{description}</p>}
          <Traits items={traits} />
        </div>
        <footer className="fs-wf-foot">
          <span className="fs-wf-stats">
            {t("nodesCount", { count: tpl.nodes.length })}
            <i aria-hidden="true" />
            {t("continuation")} {continuations}
            <i aria-hidden="true" />v{tpl.revision}
          </span>
          {!tpl.builtin && (
            <>
              <button type="button" className="icon-button" title={t("workflowExport")}
                aria-label={t("workflowExport")} onClick={() => onExportTemplate(tpl)}>
                <Icon name="download" />
              </button>
              <button type="button" className="icon-button fs-danger-hover" title={t("delete")}
                aria-label={t("delete")} onClick={() => onDeleteTemplate(tpl.id)}>
                <Icon name="trash" />
              </button>
            </>
          )}
          <button type="button" className="button fs-wf-use" onClick={() => onInstantiate(tpl)}>
            <Icon name="plus" />
            <span>{t("useTemplate")}</span>
          </button>
        </footer>
      </article>
    );
  };

  const snapshotCard = (snap: CanvasSnapshot, idx: number) => {
    const summary = snap.summary;
    const traits: Trait[] = [];
    if (summary?.drafts) traits.push({ key: "drafts", label: t("snapDrafts", { count: summary.drafts }) });
    if (summary?.stopping) traits.push({ key: "stop", label: t("snapInterrupted", { count: summary.stopping }), tone: "bad" });
    if (summary?.awaiting) traits.push({ key: "await", label: t("snapWaiting", { count: summary.awaiting }), tone: "warn" });
    if (summary?.queued) traits.push({ key: "queue", label: t("snapQueued", { count: summary.queued }), tone: "warn" });
    return (
      <article key={snap.id} className="fs-wf-card is-snapshot" style={{ ["--i" as string]: Math.min(idx, 8) }}>
        <div className="fs-wf-preview">
          <MiniGraph nodes={snap.nodes} edges={snap.edges} messageLinks={snap.messageLinks}
            snapshot={snapshot} wireRouting={wireRouting} />
        </div>
        <div className="fs-wf-body">
          <h3 className="user-content">{snap.title}</h3>
          <time className="fs-wf-date">{formatDate(snap.createdAt)}</time>
          <Traits items={traits} />
          {!!summary?.recentOutputs?.length && (
            <ul className="fs-wf-recent">
              {summary.recentOutputs.map((out, i) => (
                <li key={i}>
                  <b className="user-content">{out.title}</b>
                  <span className="user-content">{out.snippet}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
        <footer className="fs-wf-foot">
          <span className="fs-wf-stats">
            {t("nodesCount", { count: snap.nodes.filter((n) => n.kind !== "group").length })}
          </span>
          <button type="button" className="icon-button fs-danger-hover" title={t("delete")}
            aria-label={t("delete")} onClick={() => onDeleteSnapshot(snap.id)}>
            <Icon name="trash" />
          </button>
          <button type="button" className="button fs-wf-use" onClick={() => onRestoreSnapshot(snap)}>
            <Icon name="undo" />
            <span>{t("restoreSnapshot")}</span>
          </button>
        </footer>
      </article>
    );
  };

  const returnAction = { label: t("returnCanvas"), icon: "canvas", onClick: onReturnCanvas };

  return (
    <div className={`fs-surface fs-page-surface${teams ? " fs-team-shelf" : ""}`}>
      <div className="fs-page">
        <PageHeader
          title={t(teams ? "teamLibraryTitle" : "workflowLibrary")}
          description={t(teams ? "teamLibraryDescription" : "libraryDescription")}
          actions={!teams && (
            <button type="button" className="button" onClick={onImport}>
              <Icon name="upload" />
              <span>{t("workflowImport")}</span>
            </button>
          )}
        />

        <PageTabs<LibraryTab>
          value={tab}
          onChange={onTabChange}
          tabs={[
            { id: "patterns", label: t("builtIn"), count: templates.filter((x) => x.builtin).length },
            { id: "mine", label: t("mine"), count: (doc.templates ?? []).length },
            { id: "snapshots", label: t("snapshots"), count: snapshots.length },
            { id: "teams", label: t("teamLibrary") },
          ]}
        />

        {teams ? (
          <TeamLibrary bridge={bridge} snapshot={snapshot} focus={libraryFocus} />
        ) : tab !== "snapshots" ? (
          shownTemplates.length ? (
            <div className="fs-wf-grid">{shownTemplates.map(templateCard)}</div>
          ) : (
            <PageEmpty icon="box" title={t("noTemplates")} description={t("noTemplatesDescription")} action={returnAction} />
          )
        ) : snapshots.length ? (
          <div className="fs-wf-grid">{snapshots.toReversed().map(snapshotCard)}</div>
        ) : (
          <PageEmpty icon="clock" title={t("noSnapshots")} description={t("noSnapshotsDescription")} action={returnAction} />
        )}
      </div>
    </div>
  );
}
