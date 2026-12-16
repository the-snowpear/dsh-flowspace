import {
  useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent, type MouseEvent, type MutableRefObject, type PointerEvent, type ReactNode,
} from "react";
import type { FlowNode, FlowspaceDocument, FlowspaceSnapshot } from "../../../types.ts";
import { writerRound } from "../../../core/containers.ts";
import { frontMatterField, noteTextPatch, splitFrontMatter, withFrontMatterField } from "../../../core/note.ts";
import { variableTemplate } from "../../../core/nodes/variables.ts";
import { useNow } from "../../hooks/useNow.ts";
import { t } from "../../i18n.ts";
import { Icon } from "../../icons.tsx";
import { MarkdownText, type TextRenderer } from "../../MarkdownText.tsx";
import { changeWriter } from "../../nodes/ContainerControls.tsx";
import type { MenuItem } from "../../ui/ContextMenu.tsx";
import { estimateTokens, formatTokenCount, HEAVY_SLOT_TOKENS } from "../agentCardModel.ts";
import { slotIcons } from "../agentSlotLayout.ts";
import type { CardActionHandlers } from "../canvasTypes.ts";
import {
  canvasVariables, missingVariables, noteHint, noteSections, noteSummary, noteUses, readingText, textWidth,
  type NoteHint, type NoteUse,
} from "../noteCardModel.ts";
import { editNote, forgetNoteMerge, isEditingNote, useNoteEditing, useNoteMerge } from "../noteState.ts";
import { SlotMark } from "./AgentNodeBody.tsx";
import { CANVAS_TEXT_LIMIT, formatSize, joinNames, whenText } from "./DisplayNodeBody.tsx";

/* Note card (docs/node-cards/note.md): a sheet of ruled paper. Reading shows formatted text, writing shows the same
   sheet as raw text; both keep to one line grid (styles/note.css), so the words stay put in between. */

/** Line pitch of the sheet and the space above its first line, as in the stylesheet. */
const LINE = 24;
const SHEET_TOP = 4;
const TITLE_SIZE = 15;
const USE_SIZE = 12;
/** What shares a row with the title, and with the uses in the footer. */
const HEADER_CHROME = { canvas: 110, window: 170 };
const FOOTER_CHROME = 80;
const USE_CHROME = 38;
const FRESH_MS = 8_000;
const RECENT_WRITE_MS = 10 * 60_000;
const VARIABLE_CHOICES = 8;
/** A variable being typed right before the caret. */
const VARIABLE_QUERY = /\{\{\s*(?:var\.)?([^\s{}]*)$/u;

/** Scroll offset in raw-text pixels, and where a double-click put the caret: its raw offset and the line it was seen on. */
interface SheetPosition {
  scroll: number;
  caret?: { offset: number; line: number };
}

const lineAt = (y: number) => Math.floor((y - SHEET_TOP) / LINE);

/** Hands the keyboard back to the card, which also finishes whatever field was open. */
const focusCard = (field: HTMLElement) => field.closest<HTMLElement>("[data-node-card]")?.focus({ preventScroll: true });

function useText({ target, slot, access }: NoteUse): string {
  const use = slot ? `${target.title} · ${t(`agent_slot_${slot}`)}` : target.title;
  return access === "read" ? use : t(access === "ask" ? "note_use_ask" : "note_use_edit", { use });
}

function useNoteHint(node: FlowNode, snapshot: FlowspaceSnapshot | null, uses: readonly NoteUse[], missing: string[]) {
  const merge = useNoteMerge(node.id);
  // Only a turn that reads the note fails on a wrong name.
  return noteHint(node, uses.some(use => use.slot) ? missing : [], snapshot?.containerChanges ?? [], merge);
}

/* ---------- Hint row ---------- */

function HintRow({ node, hint, doc, snapshot, actions }: {
  node: FlowNode;
  hint: NoteHint;
  doc: FlowspaceDocument;
  snapshot: FlowspaceSnapshot | null;
  actions: CardActionHandlers;
}) {
  const now = useNow(60_000, hint.kind === "written");
  let text: ReactNode;
  let action: { label: string; run: (anchor: HTMLElement) => void } | undefined;
  switch (hint.kind) {
    case "missing":
      text = t("note_hint_missing", { names: joinNames(hint.names) });
      break;
    case "untrusted": {
      const { change } = hint;
      text = t("note_hint_untrusted");
      action = {
        label: t("note_hint_resolve"),
        run: anchor => actions.openAnchoredMenu(anchor, [
          ...(change ? [{
            label: t("note_revert_write", { name: changeWriter(doc.nodes, change) }), icon: "undo",
            fn: () => actions.revertChange(change.id),
          }] : []),
          { label: t("note_trust"), icon: "check", fn: () => actions.trustNote(node.id) },
        ]),
      };
      break;
    }
    case "kept":
      text = t("note_hint_kept", { name: changeWriter(doc.nodes, hint.change) });
      action = { label: t("note_hint_view"), run: () => { forgetNoteMerge(node.id); actions.inspectNode(node.id); } };
      break;
    case "written": {
      const { change, added, revertible } = hint;
      const round = writerRound(snapshot?.runs.find(run => run.id === change.runId), change.stepId);
      text = <>
        {t(`note_hint_${added ? "added" : "changed"}${round ? "_round" : ""}`, { name: changeWriter(doc.nodes, change), round: round ?? 0 })}
        {" · "}<time dateTime={new Date(change.at).toISOString()} title={new Date(change.at).toLocaleString()}>{whenText(change.at, now)}</time>
      </>;
      action = revertible
        ? { label: t("flow_change_revert"), run: () => actions.revertChange(change.id) }
        : { label: t("note_view_change"), run: () => actions.inspectNode(node.id) };
    }
  }
  return (
    <div className="fs-note-hint" data-kind={hint.kind} role="status">
      <span className="user-content">{text}</span>
      {action && <button type="button" className="fs-note-link" onClick={event => action.run(event.currentTarget)}>{action.label}</button>}
    </div>
  );
}

/** A skill is only picked up when its description says what it is for (note.md §4.6). */
function WhenRow({ text, onCommit }: { text: string; onCommit: (text: string) => void }) {
  const saved = frontMatterField(splitFrontMatter(text).header, "description") ?? "";
  const [draft, setDraft] = useState<string>();
  const commit = () => {
    if (draft !== undefined && draft.trim() !== saved) onCommit(withFrontMatterField(text, "description", draft));
    setDraft(undefined);
  };
  return (
    <label className="fs-note-when">
      <span>{t("note_when")}</span>
      <input
        value={draft ?? saved}
        placeholder={t("note_when_empty")}
        title={saved}
        spellCheck={false}
        onChange={event => setDraft(event.currentTarget.value)}
        onBlur={commit}
        onKeyDown={event => {
          if ((event.key === "Enter" || event.key === "Escape") && !event.nativeEvent.isComposing) {
            event.stopPropagation();
            focusCard(event.currentTarget);
          }
        }}
      />
    </label>
  );
}

/* ---------- Reading ---------- */

function caretAt(x: number, y: number): { node: Node; offset: number } | undefined {
  const position = document.caretPositionFromPoint?.(x, y);
  if (position) return { node: position.offsetNode, offset: position.offset };
  const range = document.caretRangeFromPoint?.(x, y);
  return range ? { node: range.startContainer, offset: range.startOffset } : undefined;
}

/** Whether a point is on the words themselves rather than on blank paper beside or below them. */
function isOnWords(x: number, y: number): boolean {
  const caret = caretAt(x, y);
  if (caret?.node.nodeType !== Node.TEXT_NODE) return false;
  const line = document.createRange();
  line.selectNodeContents(caret.node);
  return Array.from(line.getClientRects()).some(rect => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom);
}

/** Raw-text offset of a point on the formatted sheet. Its pieces keep the raw order, so each is looked up after the last. */
function rawOffsetAt(sheet: HTMLElement, raw: string, from: number, x: number, y: number): number | undefined {
  const caret = caretAt(x, y);
  const pieces = document.createTreeWalker(sheet, NodeFilter.SHOW_TEXT);
  let end = from;
  while (pieces.nextNode()) {
    const piece = pieces.currentNode.textContent ?? "";
    const start = raw.indexOf(piece, end);
    if (pieces.currentNode === caret?.node) return start < 0 ? end : start + caret.offset;
    if (start >= 0) end = start + piece.length;
  }
  return undefined;
}

function VariableChip({ name, missing, snapshot }: { name: string; missing: boolean; snapshot: FlowspaceSnapshot | null }) {
  const value = snapshot?.variables?.findLast(variable => variable.name === name)?.value;
  const title = missing ? t("note_variable_missing")
    : value === undefined ? undefined
    : t("note_variable_value", { value: typeof value === "string" ? value : JSON.stringify(value) });
  return <span className="fs-note-var" data-missing={missing || undefined} title={title}>{name}</span>;
}

function NoteReader({ node, width, windowed, missing, fresh, snapshot, position, actions }: {
  node: FlowNode;
  width: number;
  windowed: boolean;
  missing: readonly string[];
  /** Marks the section an Agent has just added. */
  fresh: boolean;
  snapshot: FlowspaceSnapshot | null;
  position: MutableRefObject<SheetPosition>;
  actions: CardActionHandlers;
}) {
  const sheet = useRef<HTMLDivElement>(null);
  const titleFits = textWidth(node.title, TITLE_SIZE) <= width - (windowed ? HEADER_CHROME.window : HEADER_CHROME.canvas);
  const text = readingText(node, titleFits);
  const clipped = !windowed && text.length > CANVAS_TEXT_LIMIT;
  const sections = useMemo(() => noteSections(clipped ? text.slice(0, CANVAS_TEXT_LIMIT) : text), [text, clipped]);
  // Front matter and the opening line in the header are part of the raw text only.
  const lead = node.text.length - text.length;
  const leadHeight = LINE * (node.text.slice(0, lead).split("\n").length - 1);

  useLayoutEffect(() => {
    sheet.current!.scrollTop = position.current.scroll - leadHeight;
  }, []);
  // What an Agent has just added comes into view, whole lines first, unless the user is reading here.
  useLayoutEffect(() => {
    const page = sheet.current!;
    const added = page.querySelector<HTMLElement>("[data-fresh]");
    if (!added || page.matches(":hover")) return;
    const top = Math.min(added.offsetTop - page.offsetTop, page.scrollHeight - page.clientHeight);
    page.scrollTop = LINE * Math.floor(top / LINE);
  }, [fresh, node.text]);

  const drawText: TextRenderer = (run, key) => {
    const parts = run.split(variableTemplate);
    return parts.length === 1 ? run : parts.map((part, index) => index % 2
      ? <VariableChip key={`${key}v${index}`} name={part} missing={missing.includes(part)} snapshot={snapshot} />
      : part);
  };

  // Blank paper is held like the header; a press on the words selects them.
  const hold = (event: PointerEvent<HTMLDivElement>) => {
    const { target, currentTarget, nativeEvent } = event;
    const onScrollbar = target === currentTarget && nativeEvent.offsetX >= currentTarget.clientWidth;
    if (windowed || event.button !== 0 || onScrollbar || (target as Element).closest("a, button")) return;
    if (!event.shiftKey && !event.altKey && isOnWords(event.clientX, event.clientY)) return;
    event.stopPropagation();
    actions.startNodeMove(event, node.id);
  };
  const open = (event: MouseEvent<HTMLDivElement>) => {
    if ((event.target as Element).closest("a, button")) return;
    event.stopPropagation();
    const { currentTarget: page, clientX, clientY } = event;
    const offset = rawOffsetAt(page, node.text, lead, clientX, clientY);
    const box = page.getBoundingClientRect();
    // The canvas scales the sheet; its lines are counted in unscaled pixels.
    const y = (clientY - box.top) * page.offsetHeight / box.height;
    position.current.caret = offset === undefined ? undefined : { offset, line: lineAt(page.scrollTop + leadHeight + y) };
    actions.openNoteEditor(node.id);
  };

  return (
    <div
      ref={sheet}
      className="fs-note-page fs-note-read node-scroll user-content"
      onPointerDown={hold}
      onDoubleClick={open}
      onScroll={event => {
        const top = event.currentTarget.scrollTop;
        position.current.scroll = top && top + leadHeight;
      }}
    >
      {sections.map(({ source, text }, index) => (
        <section key={index} data-fresh={(fresh && source && index === sections.length - 1) || undefined}>
          {source && <small className="fs-note-source">{source.replace(/^—\s*/, "")}</small>}
          <MarkdownText text={text} renderText={drawText} />
        </section>
      ))}
      {!node.text.trim() && <p className="fs-note-empty">{t("note_empty")}</p>}
      {clipped && (
        <button type="button" className="fs-note-link" onClick={() => actions.openWindow(node.id)}>
          {t("display_too_large", { size: formatSize(node.text) })}
        </button>
      )}
    </div>
  );
}

/* ---------- Writing ---------- */

/** The line an offset is on, counted the way the field wraps its text. */
function wrappedLine(field: HTMLTextAreaElement, offset: number): number {
  const probe = field.cloneNode() as HTMLTextAreaElement;
  probe.value = field.value.slice(0, offset);
  probe.style.cssText = "flex: none; height: 0";
  field.after(probe);
  const line = lineAt(probe.scrollHeight - LINE);
  probe.remove();
  return line;
}

function NoteEditor({ node, doc, position, onChange }: {
  node: FlowNode;
  doc: FlowspaceDocument;
  position: MutableRefObject<SheetPosition>;
  /** `first` marks the change that opens an undo step for the whole sitting. */
  onChange: (text: string, first: boolean) => void;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  const changed = useRef(false);
  const [[start, end], setSelection] = useState<[start: number, end: number]>(() => {
    const at = position.current.caret?.offset ?? node.text.length;
    return [at, at];
  });
  const query = start === end ? VARIABLE_QUERY.exec(node.text.slice(0, start)) : null;
  const variables = query ? canvasVariables(doc) : [];
  const matches = query ? variables.filter(name => name.includes(query[1])).slice(0, VARIABLE_CHOICES) : [];

  useLayoutEffect(() => {
    const area = field.current!;
    const { caret, scroll } = position.current;
    area.focus({ preventScroll: true });
    area.setSelectionRange(start, end);
    // Fences, table rules and link addresses take extra lines as raw text; the clicked line stays where it was.
    area.scrollTop = caret ? scroll + LINE * (wrappedLine(area, caret.offset) - caret.line) : area.scrollHeight;
    position.current.caret = undefined;
  }, []);
  // Text an Agent adds meanwhile moves the field's caret to the end; typing leaves both in step already.
  useLayoutEffect(() => {
    const area = field.current!;
    if (area.selectionStart !== start || area.selectionEnd !== end) area.setSelectionRange(start, end);
  }, [node.text]);

  const follow = (area: HTMLTextAreaElement) => setSelection([area.selectionStart, area.selectionEnd]);
  const insertVariable = (name: string) => {
    field.current!.setSelectionRange(query!.index, start + (node.text.startsWith("}}", start) ? 2 : 0));
    // The one way to write into a field that keeps the browser's own undo.
    document.execCommand("insertText", false, `{{var.${name}}}`);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.stopPropagation();
      focusCard(event.currentTarget);
    } else if (event.key === "Tab" && matches.length) {
      event.preventDefault();
      insertVariable(matches[0]);
    }
  };

  return <>
    <textarea
      ref={field}
      className="fs-note-page fs-note-editor user-content"
      aria-label={node.title}
      placeholder={t("note_empty")}
      spellCheck={false}
      value={node.text}
      onChange={event => {
        follow(event.currentTarget);
        onChange(event.currentTarget.value, !changed.current);
        changed.current = true;
      }}
      onSelect={event => follow(event.currentTarget)}
      onScroll={event => { position.current.scroll = event.currentTarget.scrollTop; }}
      onKeyDown={onKeyDown}
      // Switching to another window is not leaving the note.
      onBlur={() => { if (document.hasFocus() && isEditingNote(node.id)) editNote(); }}
      // The browser's own menu has paste and spelling.
      onContextMenu={event => event.stopPropagation()}
    />
    {query && (matches.length > 0 || !variables.length) && (
      <div className="fs-note-vars" onMouseDown={event => event.preventDefault()}>
        {matches.map(name => (
          <button key={name} type="button" className="fs-note-var" onClick={() => insertVariable(name)}>{name}</button>
        ))}
        {!variables.length && t("note_variables_none")}
      </div>
    )}
  </>;
}

/* ---------- Footer ---------- */

function NoteFooter({ node, uses, width, actions }: {
  node: FlowNode;
  uses: readonly NoteUse[];
  width: number;
  actions: CardActionHandlers;
}) {
  const tokens = estimateTokens(node.text);
  const listed = uses.length === 1 ||
    uses.reduce((sum, use) => sum + USE_CHROME + textWidth(useText(use), USE_SIZE), FOOTER_CHROME) <= width;
  return (
    <footer className="fs-note-foot">
      {listed ? uses.map(use => (
        <button key={use.edgeId} type="button" className="fs-note-use" title={useText(use)} onClick={() => actions.revealNode(use.target.id)}>
          {use.slot && <SlotMark slot={use.slot} small />}
          <span>{useText(use)}</span>
        </button>
      )) : (
        <button type="button" className="fs-note-use" aria-haspopup="menu"
          onClick={event => actions.openAnchoredMenu(event.currentTarget, uses.map((use): MenuItem => ({
            label: useText(use), icon: use.slot ? slotIcons[use.slot] : "link", fn: () => actions.revealNode(use.target.id),
          })))}>
          <span>{t("note_uses", { count: uses.length })}</span>
          <Icon name="chevronDown" />
        </button>
      )}
      <span className="fs-note-size" data-heavy={tokens >= HEAVY_SLOT_TOKENS || undefined} title={t("agent_slot_tokens", { count: tokens })}>
        {formatTokenCount(tokens)}
      </span>
    </footer>
  );
}

/* ---------- Card ---------- */

export function NoteNodeBody({ node, placement, width, doc, snapshot, cardActions }: {
  node: FlowNode;
  placement: "canvas" | "window" | "conversation";
  width: number;
  doc: FlowspaceDocument;
  snapshot: FlowspaceSnapshot | null;
  cardActions: CardActionHandlers;
}) {
  const editing = useNoteEditing(node.id);
  const position = useRef<SheetPosition>({ scroll: 0 });
  const uses = noteUses(doc, node);
  const missing = missingVariables(doc, node.text);
  const hint = useNoteHint(node, snapshot, uses, missing);
  const write = (text: string, remember: boolean) =>
    cardActions.editNode(node.id, noteTextPatch(node, text, t("nodeKind_note")), { remember });
  return (
    <div className="fs-note">
      {hint && <HintRow node={node} hint={hint} doc={doc} snapshot={snapshot} actions={cardActions} />}
      {editing ? <NoteEditor node={node} doc={doc} position={position} onChange={write} /> : <>
        {uses.some(use => use.slot === "skill") && <WhenRow text={node.text} onCommit={text => write(text, true)} />}
        <NoteReader
          node={node}
          width={width}
          windowed={placement !== "canvas"}
          missing={missing}
          fresh={hint?.kind === "written" && hint.added && Date.now() - hint.change.at < FRESH_MS}
          snapshot={snapshot}
          position={position}
          actions={cardActions}
        />
      </>}
      {uses.length > 0 && <NoteFooter node={node} uses={uses} width={width} actions={cardActions} />}
    </div>
  );
}

export function NoteCompactBody({ node, doc, snapshot }: { node: FlowNode; doc: FlowspaceDocument; snapshot: FlowspaceSnapshot | null }) {
  const uses = noteUses(doc, node);
  const hint = useNoteHint(node, snapshot, uses, []);
  const now = useNow(60_000, hint?.kind === "written");
  const write = hint?.kind === "written" && now - hint.change.at < RECENT_WRITE_MS ? hint : undefined;
  const meta = write
    ? `${t(write.added ? "note_compact_added" : "note_compact_changed", { name: changeWriter(doc.nodes, write.change) })} · ${whenText(write.change.at, now)}`
    : uses.length === 1 ? useText(uses[0]) : uses.length ? t("note_uses", { count: uses.length }) : "";
  const untrusted = node.taint === "untrusted";
  return <>
    <p className="compact-summary user-content">{node.text.trim() ? noteSummary(node) : t("display_empty")}</p>
    {(meta || untrusted) && (
      <div className="compact-meta">
        <span className="compact-meta-text">
          {untrusted && <span className="fs-note-warn">{t("note_untrusted_mark")}</span>}
          {untrusted && meta && " · "}{meta}
        </span>
        {uses.length > 0 && <span className="compact-meta-num">{formatTokenCount(estimateTokens(node.text))}</span>}
      </div>
    )}
  </>;
}

/** Note entries for the card's ⋯ menu. */
export function noteMenuItems(node: FlowNode, deps: {
  /** Opens the change list; absent while nothing has been written into the note. */
  openHistory?: () => void;
  trustNote: (id: string) => void;
  showToast: (message: unknown, isError?: boolean) => void;
  reportError: (error: unknown) => void;
}): MenuItem[] {
  return [
    {
      label: t("copy"), icon: "copy", disabled: !node.text.trim(),
      fn: () => void navigator.clipboard.writeText(node.text).then(() => deps.showToast(t("copied"))).catch(deps.reportError),
    },
    { label: t("note_history"), icon: "clock", disabled: !deps.openHistory, fn: deps.openHistory },
    ...(node.taint === "untrusted" ? [{ label: t("note_trust"), icon: "check", fn: () => deps.trustNote(node.id) }] : []),
    { divider: true },
  ];
}
