import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type {
  DisplayRefresh,
  FlowContent,
  FlowNode,
  FlowspaceDocument,
  FlowspaceSnapshot,
  JsonValue,
  LiveNodeState,
  ReferenceEdge,
} from "../../../types.ts";
import { connectionPort } from "../../../core/connect.ts";
import {
  convertDisplayToNote,
  displayDeliveries,
  displayInputEdge,
  displayRounds,
  isSnapshotReference,
  LIVE_REFERENCE_PATCH,
  snapshotContentOf,
  snapshotPatch,
  type DisplayRound,
} from "../../../core/display.ts";
import { descriptorOf } from "../../../core/nodes/registry.ts";
import { inheritTaint, isUntrusted } from "../../../core/untrusted.ts";
import type { CanvasBridge } from "../../bridge.ts";
import { flowTitle } from "../../catalog.ts";
import { getLanguage, t } from "../../i18n.ts";
import { Icon } from "../../icons.tsx";
import { MarkdownText, plainFirstLine } from "../../MarkdownText.tsx";
import { labelOf } from "../../nodes/FlowShell.tsx";
import { runtimeIndex } from "../../sceneModel.ts";
import { formatDate, nodeStatusOf } from "../../surfaces/formatters.ts";
import { relativeTime } from "../../teamCrew.ts";
import type { MenuItem } from "../../ui/ContextMenu.tsx";
import { canCreateWire } from "../../wireCompatibility.ts";
import { addWire } from "../canvasGraphOps.ts";
import type { CardActionHandlers, EditDocFn } from "../canvasTypes.ts";

/* Display card (docs/node-cards/display.md): a standing window onto one reference wire. It follows the source's
   latest completed value or shows the snapshot frozen on its input wire; the card itself is read-only. */

type Graph = Pick<FlowspaceDocument, "nodes" | "edges">;
type DisplayState = "unconnected" | "detached" | "follow" | "snapshot";

/** Canvas cards render at most this much text; the window shows everything. */
export const CANVAS_TEXT_LIMIT = 40_000;
const REFRESH_DELAY_MS = 180;

interface FetchEntry {
  key: string;
  data?: DisplayRefresh;
  error?: string;
}

/* Module-level so virtualized cards that unmount and remount keep what they already read. */
const fetchedContent = new Map<string, FetchEntry>();
const shownContent = new Map<string, { text: string; heading: string; untrusted: boolean }>();
const rawIds = new Set<string>();
const rawListeners = new Set<() => void>();

function subscribeRaw(listener: () => void) {
  rawListeners.add(listener);
  return () => rawListeners.delete(listener);
}

export function toggleDisplayRaw(nodeId: string): void {
  if (rawIds.has(nodeId)) rawIds.delete(nodeId);
  else rawIds.add(nodeId);
  for (const listener of rawListeners) listener();
}

function useDisplayRaw(nodeId: string): boolean {
  return useSyncExternalStore(subscribeRaw, () => rawIds.has(nodeId), () => false);
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
export const joinNames = (names: string[]) => {
  const separator = getLanguage() === "en" ? ", " : "、";
  return names.length > 3 ? `${names.slice(0, 3).join(separator)}${separator}… (${names.length})` : names.join(separator);
};

export function formatSize(text: string): string {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Relative time for recent content, a date for older snapshots. */
export function whenText(at: number, now = Date.now()): string {
  return now - at < 12 * 3600_000 ? relativeTime(at, now) : formatDate(at);
}

export function displayOutlet(source: FlowNode | undefined, input: ReferenceEdge | undefined): string {
  if (source?.kind === "agent") return t("display_outlet_conclusion");
  if (source && input?.sourcePort && input.sourcePort !== "out") {
    const port = connectionPort(source, "reference", "out", input.sourcePort);
    if (port) return labelOf(port);
  }
  return t("display_outlet_content");
}

/** An untitled display is named after what it shows: "source · outlet". */
export function displayHeading(node: FlowNode, graph: Graph): string {
  if (node.customTitle) return node.title;
  const input = displayInputEdge(graph, node.id);
  const source = input && graph.nodes.find(candidate => candidate.id === input.source);
  return source ? `${source.title} · ${displayOutlet(source, input)}` : node.title;
}

/** The one-line summary used at semantic zoom and on compact cards. */
export function displaySummary(node: FlowNode): string {
  return plainFirstLine(shownContent.get(node.id)?.text ?? node.text);
}

function followKey(source: FlowNode, input: ReferenceEdge, snapshot: FlowspaceSnapshot | null, graph: Graph,
  live: LiveNodeState | undefined): string {
  // The Host reads its own copy of the document; re-read once it has caught up with this wire.
  const hostEdge = snapshot?.document.edges.find(edge => edge.id === input.id);
  const host = !hostEdge ? "-" : isSnapshotReference(hostEdge) ? "s" : "l";
  if (source.kind === "agent") return [host, source.sessionId, live?.running ? "running" : live?.seq].join("|");
  const last = runtimeIndex(snapshot).steps.get(source.id)?.at(-1);
  const upstream = source.kind === "flow"
    ? graph.edges.filter(edge => edge.target === source.id).map(edge => snapshot?.sourceVersions?.[edge.source] ?? edge.source).join(",")
    : "";
  return [host, input.sourcePort, input.sourceItemKey, snapshot?.sourceVersions?.[source.id], last?.id, last?.state, last?.endedAt,
    source.kind === "flow" ? JSON.stringify(source.config ?? null) : "", upstream].join("|");
}

export interface DisplayModel {
  state: DisplayState;
  input?: ReferenceEdge;
  source?: FlowNode;
  heading: string;
  outlet: string;
  text: string;
  content?: FlowContent;
  at?: number;
  turn?: number;
  excerpt: boolean;
  running: boolean;
  failed: boolean;
  newer: boolean;
  untrusted: boolean;
  /** Reading this source runs pack code, so the card reads only on request. */
  manualRead: boolean;
  error?: string;
  readNow: () => void;
}

export function useDisplayModel(node: FlowNode, graph: Graph, snapshot: FlowspaceSnapshot | null, bridge: CanvasBridge): DisplayModel {
  const input = displayInputEdge(graph, node.id);
  const source = input && graph.nodes.find(candidate => candidate.id === input.source);
  const state: DisplayState = !input || !source ? (node.text ? "detached" : "unconnected") : isSnapshotReference(input) ? "snapshot" : "follow";
  const live = source?.kind === "agent" ? snapshot?.live.find(entry => entry.nodeId === source.id) : undefined;
  const status = source && (source.kind === "agent" || source.kind === "flow") ? nodeStatusOf(snapshot, source.id) : "";
  const running = !!live?.running || status === "running" || status === "settling" || (source?.kind === "flow" && status === "queued");
  const manualRead = state === "follow" && !!descriptorOf(source?.flowType)?.manifest?.faces.includes("read");
  const key = state === "follow" && source && input ? followKey(source, input, snapshot, graph, live) : "";
  const wantsRead = state === "follow" && !manualRead && !(source?.kind === "agent" && (running || !source.sessionId));
  const [entry, setEntry] = useState(() => fetchedContent.get(node.id));

  useEffect(() => {
    if (!wantsRead) return;
    const cached = fetchedContent.get(node.id);
    if (cached?.key === key) {
      setEntry(cached);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      void bridge.refreshDisplay({ nodeId: node.id })
        .then((data): FetchEntry => ({ key, data }), (error: unknown): FetchEntry => ({ key, error: errorText(error) }))
        .then(next => {
          fetchedContent.set(node.id, next);
          if (alive) setEntry(next);
        });
    }, REFRESH_DELAY_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [bridge, node.id, key, wantsRead]);

  const readNow = () => {
    void bridge.refreshDisplay({ nodeId: node.id, read: true })
      .then((data): FetchEntry => ({ key, data }), (error: unknown): FetchEntry => ({ key, error: errorText(error) }))
      .then(next => {
        fetchedContent.set(node.id, next);
        setEntry(next);
      });
  };

  let text = node.text;
  let content: FlowContent | undefined;
  let at = node.sourceAt;
  let turn = node.sourceTurn;
  let excerpt = false;
  let error: string | undefined;
  if (state === "snapshot" && input) {
    ({ text, content } = snapshotContentOf(input));
    at = input.snapshotMeta?.at;
    turn = input.snapshotMeta?.turn;
    excerpt = !!input.snapshotMeta?.excerpt;
  } else if (state === "follow" && source) {
    const data = entry?.data;
    if (source.kind === "agent") {
      // The Host writes each completed conclusion into the card; a fresh read only fills an empty card.
      text = node.text || data?.text || "";
    } else if (data) {
      text = data.text;
      content = data.content;
      at = data.at ?? at;
    } else if (source.kind === "note") {
      text = source.text;
    }
    if (entry?.error && entry.key === key) error = entry.error;
  }

  let newer = false;
  if (state === "snapshot" && source && at !== undefined) {
    if (source.kind === "agent") {
      newer = !!live && !live.running && !!live.output.trim() && live.output !== text && (live.updatedAt ?? 0) > at;
    } else {
      const done = runtimeIndex(snapshot).steps.get(source.id)?.filter(step => step.state === "completed").at(-1);
      newer = !!done && (done.endedAt ?? done.createdAt) > at;
    }
  }
  const taintedSession = !!source?.sessionId && !!snapshot?.taintedSessionIds?.includes(source.sessionId);
  const untrusted = isUntrusted(content) || node.taint === "untrusted" ||
    (state === "snapshot" ? isUntrusted(input?.snapshotContent) : state === "follow" && (taintedSession || source?.taint === "untrusted"));
  const failed = state === "follow" && (status === "error" || status === "aborted");
  return {
    state, input, source, heading: displayHeading(node, graph), outlet: displayOutlet(source, input), text, content, at, turn,
    excerpt, running, failed, newer, untrusted, manualRead, error, readNow,
  };
}

/* ---------- Content ---------- */

const cellText = (value: JsonValue | undefined): string =>
  value === undefined || value === null ? "" : typeof value === "string" ? value : JSON.stringify(value);

function isUnifiedDiff(text: string): boolean {
  const sample = text.slice(0, 1600);
  return sample.startsWith("@@ ") || sample.startsWith("diff --git ") || sample.includes("\n@@ ") || sample.includes("\ndiff --git ");
}

function DiffLines({ text }: { text: string }) {
  return <pre className="fs-display-diff">{text.split("\n").map((line, index) => {
    const kind = line.startsWith("diff --git") || line.startsWith("+++") || line.startsWith("---") ? "file"
      : line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : undefined;
    return <span key={index} data-line={kind}>{line}{"\n"}</span>;
  })}</pre>;
}

function ListContent({ content }: { content: FlowContent }) {
  const items = content.items ?? [];
  const records = items.length > 0 && items.every(item => item.value && typeof item.value === "object" && !Array.isArray(item.value));
  const columns = records
    ? [...new Set(items.flatMap(item => Object.keys(item.value as Record<string, JsonValue>)))].slice(0, 4)
    : [];
  const total = content.originalCount ?? items.length;
  // The footer already gives the count; the body only says when it shows part of the list.
  return <>
    {total > items.length && <p className="fs-display-count">{t("display_items_truncated", { shown: items.length, total })}</p>}
    {records ? (
      <div className="md-table"><table>
        <thead><tr>{columns.map(column => <th key={column}>{column}</th>)}</tr></thead>
        <tbody>{items.map(item => <tr key={item.key}>{columns.map(column =>
          <td key={column}>{cellText((item.value as Record<string, JsonValue>)[column])}</td>)}</tr>)}</tbody>
      </table></div>
    ) : (
      <ol className="fs-display-items">{items.map(item =>
        <li key={item.key}>{item.spill ? item.spill.preview : cellText(item.value)}</li>)}</ol>
    )}
  </>;
}

function RecordContent({ value }: { value: JsonValue | undefined }) {
  const entries = value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : [];
  return <dl className="fs-display-record">{entries.map(([key, entry]) => <div key={key}>
    <dt>{key}</dt>
    <dd title={typeof entry === "object" && entry !== null ? JSON.stringify(entry, null, 2) : undefined}>{cellText(entry)}</dd>
  </div>)}</dl>;
}

function FileContent({ value }: { value: JsonValue | undefined }) {
  const paths = Array.isArray(value) ? value.map(entry => typeof entry === "string" ? entry : cellText(entry)) : [cellText(value)];
  return <ul className="fs-display-files">{paths.map(path => <li key={path}><Icon name="file" /><span title={path}>{path}</span></li>)}</ul>;
}

function DisplayContent({ text, content, raw }: { text: string; content?: FlowContent; raw: boolean }) {
  if (raw) return <pre className="fs-display-raw">{content && content.dataType !== "text" && !text ? JSON.stringify(content.value ?? content.items, null, 2) : text}</pre>;
  if (content?.dataType === "list" && content.items) return <ListContent content={content} />;
  if (content?.dataType === "record") return <RecordContent value={content.value} />;
  if (content?.dataType === "file") return <FileContent value={content.value} />;
  if (isUnifiedDiff(text)) return <DiffLines text={text} />;
  return <MarkdownText text={text} className="fs-display-md" />;
}

/* ---------- Menus ---------- */

function roundLabel(round: DisplayRound): string {
  const when = whenText(round.at);
  return round.turn !== undefined ? `${t("roundBadge", { round: round.turn })} · ${when}` : when;
}

function modeMenu(model: DisplayModel, snapshot: FlowspaceSnapshot | null, bridge: CanvasBridge,
  actions: Pick<CardActionHandlers, "editEdge">, reportError: (error: unknown) => void): MenuItem[] {
  const { input, source } = model;
  if (!input || !source) return [];
  // A frozen copy of untrusted content stays marked, so downstream Agents still treat it as external data.
  const freeze = (text: string, content: FlowContent | undefined, at: number, turn?: number) =>
    actions.editEdge(input.id, snapshotPatch(text,
      model.untrusted && !isUntrusted(content) ? inheritTaint(content ?? { dataType: "text" as const, value: text }, { taint: "untrusted" }) : content,
      { at, ...(turn !== undefined ? { turn } : {}) }));
  const items: MenuItem[] = [
    { label: t("display_mode_follow"), icon: "refresh", checked: model.state === "follow",
      fn: () => model.state !== "follow" && actions.editEdge(input.id, { ...LIVE_REFERENCE_PATCH }) },
    model.state === "snapshot"
      ? { label: t("display_update_snapshot"), icon: "pin", disabled: source.kind === "agent" && model.running,
          description: source.kind === "agent" && model.running ? t("running") : undefined,
          fn: () => void bridge.readReferenceSnapshot({ edgeId: input.id })
            .then(latest => freeze(latest.text, latest.content, Date.now())).catch(reportError) }
      : { label: t("display_save_snapshot"), icon: "pin", disabled: !model.text.trim() && !model.content,
          fn: () => freeze(model.text, model.content, model.at ?? Date.now(), model.turn) },
  ];
  const rounds = displayRounds(snapshot?.runs, source.id, input.sourcePort);
  if (rounds.length) {
    items.push({ divider: true }, { heading: t("display_history") }, ...rounds.map((round): MenuItem => ({
      label: roundLabel(round),
      checked: model.state === "snapshot" && input.snapshotMeta?.at === round.at && input.snapshotText === round.text,
      fn: () => freeze(round.text, round.content, round.at, round.turn),
    })));
  }
  return items;
}

function kindLabel(node: FlowNode): string {
  return node.kind === "flow" ? flowTitle(node.flowType) : t(`nodeKind_${node.kind}`);
}

function sourceChoices(node: FlowNode, graph: Graph, edit: EditDocFn): MenuItem[] {
  const centre = (candidate: FlowNode) => Math.hypot(candidate.x + candidate.width / 2 - node.x - node.width / 2,
    candidate.y + candidate.height / 2 - node.y - node.height / 2);
  const candidates = graph.nodes.filter(candidate => candidate.id !== node.id && candidate.kind !== "group" &&
      !!connectionPort(candidate, "reference", "out") &&
      canCreateWire({ source: candidate, target: node, kind: "reference", edges: graph.edges }).ok)
    .sort((a, b) => centre(a) - centre(b)).slice(0, 10);
  if (!candidates.length) return [{ label: t("display_no_candidates"), disabled: true }];
  return candidates.map(candidate => ({
    label: candidate.title,
    description: kindLabel(candidate),
    fn: () => edit(doc => {
      const from = doc.nodes.find(entry => entry.id === candidate.id);
      const to = doc.nodes.find(entry => entry.id === node.id);
      if (from && to && !displayInputEdge(doc, to.id)) addWire(doc, from, to, "reference");
    }),
  }));
}

/** Display entries for the card's ⋯ menu; they act on what the card currently shows. */
export function displayMenuItems(node: FlowNode, deps: {
  doc: FlowspaceDocument;
  edit: EditDocFn;
  revealNode: (id: string) => void;
  showToast: (message: unknown, isError?: boolean) => void;
  reportError: (error: unknown) => void;
}): MenuItem[] {
  const shown = shownContent.get(node.id) ?? { text: node.text, heading: displayHeading(node, deps.doc), untrusted: node.taint === "untrusted" };
  const input = displayInputEdge(deps.doc, node.id);
  return [
    {
      label: t("copy"), icon: "copy",
      fn: () => shown.text
        ? void navigator.clipboard.writeText(shown.text).then(() => deps.showToast(t("copied"))).catch(deps.reportError)
        : deps.showToast(t("display_empty")),
    },
    { label: t(rawIds.has(node.id) ? "display_show_rendered" : "display_show_source"), icon: "eye", fn: () => toggleDisplayRaw(node.id) },
    {
      label: t("display_to_note"), icon: "note",
      fn: () => {
        deps.edit(doc => { convertDisplayToNote(doc, node.id, shown.text, shown.heading, shown.untrusted); });
        deps.showToast(t("display_to_note_done"));
      },
    },
    {
      label: t("viewSource"), icon: "chev",
      fn: () => input ? deps.revealNode(input.source) : deps.showToast(t("display_no_source")),
    },
    { divider: true },
  ];
}

/* ---------- Views ---------- */

function Provenance({ model, onReveal, onFollow }: { model: DisplayModel; onReveal: () => void; onFollow: () => void }) {
  const { state, source } = model;
  if (state === "unconnected") return <span className="fs-display-prov">{t("display_no_source")}</span>;
  if (state === "detached" || !source) return <span className="fs-display-prov">{t("display_detached")}</span>;
  const parts: ReactNode[] = [];
  // Say each thing once: an auto title already names the source and outlet.
  if (!model.heading.includes(source.title)) {
    parts.push(<button key="source" type="button" className="fs-display-source" onClick={onReveal} title={t("viewSource")}>{source.title}</button>);
  }
  const outlet = model.excerpt ? t("display_excerpt") : model.outlet;
  if (!model.heading.includes(outlet)) parts.push(outlet);
  if (state === "follow" && model.running) {
    parts.push(<span key="running" className="fs-display-running"><i aria-hidden="true" />{t("running")}</span>);
  } else if (state === "follow" && model.failed) {
    parts.push(t("display_failed"));
  } else if (state === "follow" && !model.text.trim() && !model.content) {
    parts.push(t("display_no_output_yet"));
  } else {
    if (model.turn !== undefined) parts.push(t("roundBadge", { round: model.turn }));
    if (model.at !== undefined) parts.push(<time key="at" dateTime={new Date(model.at).toISOString()} title={new Date(model.at).toLocaleString()}>{whenText(model.at)}</time>);
  }
  if (model.newer) parts.push(<button key="newer" type="button" className="fs-display-hint" onClick={onFollow}>{t("display_source_newer")}</button>);
  if (model.untrusted) parts.push(<span key="untrusted" className="fs-display-warn">{t("display_untrusted")}</span>);
  if (model.error) parts.push(<span key="error" className="fs-display-warn" title={model.error}>{model.error}</span>);
  return <span className="fs-display-prov">{parts.flatMap((part, index) => index ? [<span key={`d${index}`} className="fs-display-dot" aria-hidden="true">·</span>, part] : [part])}</span>;
}

export interface DisplayNodeBodyProps {
  node: FlowNode;
  placement: "canvas" | "window" | "conversation";
  doc: FlowspaceDocument;
  snapshot: FlowspaceSnapshot | null;
  bridge: CanvasBridge;
  cardActions: CardActionHandlers;
  reportError: (error: unknown) => void;
}

export function DisplayNodeBody({ node, placement, doc, snapshot, bridge, cardActions, reportError }: DisplayNodeBodyProps) {
  const model = useDisplayModel(node, doc, snapshot, bridge);
  const raw = useDisplayRaw(node.id);
  const body = useRef<HTMLDivElement>(null);
  const previous = useRef(model.text);
  const [fresh, setFresh] = useState(false);
  const { editEdge, edit, revealNode, openAnchoredMenu, openWindow } = cardActions;

  useEffect(() => {
    shownContent.set(node.id, { text: model.text, heading: model.heading, untrusted: model.untrusted });
    if (previous.current === model.text) return;
    previous.current = model.text;
    if (body.current) body.current.scrollTop = 0;
    setFresh(true);
    const timer = setTimeout(() => setFresh(false), 900);
    return () => clearTimeout(timer);
  }, [node.id, model.text, model.heading, model.untrusted]);

  const follow = () => model.input && editEdge(model.input.id, { ...LIVE_REFERENCE_PATCH });
  const reveal = () => model.source && revealNode(model.source.id);
  const clipped = placement === "canvas" && model.text.length > CANVAS_TEXT_LIMIT;
  const text = clipped ? model.text.slice(0, CANVAS_TEXT_LIMIT) : model.text;
  const hasContent = !!model.text.trim() || !!model.content;

  let empty: ReactNode = null;
  if (model.state === "unconnected") {
    empty = <div className="fs-display-empty">
      <p>{t("display_unconnected")}</p>
      <button type="button" className="fs-display-link"
        onClick={event => openAnchoredMenu(event.currentTarget, sourceChoices(node, doc, edit))}>{t("display_pick_source")}</button>
    </div>;
  } else if (!hasContent && model.manualRead) {
    empty = <div className="fs-display-empty">
      <p>{t("display_read_hint")}</p>
      <button type="button" className="fs-display-link" onClick={model.readNow}>{t("display_read_now")}</button>
    </div>;
  } else if (!hasContent) {
    const name = model.source?.title ?? "";
    empty = <div className="fs-display-empty"><p>{model.state === "snapshot" ? t("display_empty")
      : t(model.source?.kind === "agent" ? "display_waiting_agent" : "display_waiting", { source: name })}</p></div>;
  }

  const deliveries = displayDeliveries(doc, node.id);
  const replaced = deliveries.filter(delivery => delivery.replaces).map(delivery => delivery.target.title);
  const plain = deliveries.filter(delivery => !delivery.replaces).map(delivery => delivery.target.title);
  const size = model.content?.dataType === "list" && model.content.items
    ? t("display_items", { count: model.content.originalCount ?? model.content.items.length })
    : model.text ? formatSize(model.text) : "";

  return (
    <div className={`fs-display is-${model.state}`}>
      <div className="fs-display-meta">
        <Provenance model={model} onReveal={reveal} onFollow={follow} />
        {model.input && model.source && (
          <button type="button" className="fs-display-mode" aria-haspopup="menu"
            onClick={event => openAnchoredMenu(event.currentTarget, modeMenu(model, snapshot, bridge, cardActions, reportError))}>
            {model.state === "snapshot" && <Icon name="pin" />}
            {t(model.state === "snapshot" ? "display_mode_snapshot" : "display_mode_follow")}
            <Icon name="chevronDown" />
          </button>
        )}
      </div>
      <div ref={body} className={`fs-display-body node-scroll user-content${fresh ? " is-fresh" : ""}`}>
        {empty ?? <DisplayContent text={text} content={model.content} raw={raw} />}
      </div>
      {(deliveries.length > 0 || size) && (
        <footer className="fs-display-foot">
          <span className="fs-display-sends">
            {replaced.length > 0 && (
              <span title={t("display_replaces_tip", { targets: joinNames(replaced), source: model.source?.title ?? "" })}>
                {t(model.source?.kind === "agent" ? "display_replaces_conclusion" : "display_replaces_content", { targets: joinNames(replaced) })}
              </span>
            )}
            {plain.length > 0 && <span>{t("display_sends_to", { targets: joinNames(plain) })}</span>}
          </span>
          {clipped ? (
            <button type="button" className="fs-display-link" onClick={() => openWindow(node.id)}>
              {t("display_too_large", { size })}
            </button>
          ) : size && <span className="fs-display-size">{size}</span>}
        </footer>
      )}
    </div>
  );
}

export function DisplayCompactBody({ node, doc, snapshot, bridge }: {
  node: FlowNode;
  doc: FlowspaceDocument;
  snapshot: FlowspaceSnapshot | null;
  bridge: CanvasBridge;
}) {
  const model = useDisplayModel(node, doc, snapshot, bridge);
  useEffect(() => {
    shownContent.set(node.id, { text: model.text, heading: model.heading, untrusted: model.untrusted });
  }, [node.id, model.text, model.heading, model.untrusted]);
  const items = model.content?.dataType === "list" ? model.content.items ?? [] : undefined;
  const summary = items
    ? `${t("display_items", { count: model.content?.originalCount ?? items.length })}${items[0] ? `：${plainFirstLine(cellText(items[0].value))}` : ""}`
    : plainFirstLine(model.text);
  const placeholder = model.state === "unconnected" ? t("display_no_source")
    : model.state === "follow" ? t("display_no_output_yet") : t("display_empty");
  const meta = [
    model.state === "snapshot" ? t("display_mode_snapshot") : model.state === "follow" ? t("display_compact_follow") : t("display_detached"),
    model.source && !model.heading.includes(model.source.title) ? model.source.title : undefined,
    model.state === "follow" && model.running ? t("running") : model.at !== undefined ? whenText(model.at) : undefined,
  ].filter(Boolean).join(" · ");
  return (
    <>
      <p className="compact-summary user-content">{summary || placeholder}</p>
      {model.state !== "unconnected" && <span className="fs-display-compact-meta">{meta}</span>}
    </>
  );
}
