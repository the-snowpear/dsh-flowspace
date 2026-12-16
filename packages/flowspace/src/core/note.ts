/**
 * Text rules of a note (docs/node-cards/note.md): the title that follows its first line, sections
 * added by Agents, and the front matter that makes it a skill. Pure, so the card and the Host agree.
 */
import type { FlowNode } from "../types.ts";
import { plainFirstLine } from "./markdown.ts";

const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const FIELD = /^[A-Za-z][\w-]*:(?!\/\/)/m;

/** Front matter needs at least one `key: value`; text between two plain rules stays in the body. */
export function splitFrontMatter(text: string): { header: string; body: string } {
  const match = FRONT_MATTER.exec(text);
  return match && FIELD.test(match[1]) ? { header: match[1], body: text.slice(match[0].length) } : { header: "", body: text };
}

/** Line range of one field, including the indented lines of a folded value; empty when it is absent. */
function fieldRange(lines: readonly string[], key: string): [start: number, end: number] {
  const start = lines.findIndex(line => line.startsWith(key + ":"));
  if (start < 0) return [lines.length, lines.length];
  let end = start + 1;
  while (end < lines.length && /^\s+\S/.test(lines[end])) end++;
  return [start, end];
}

export function frontMatterField(header: string, key: string): string | undefined {
  const lines = header.split(/\r?\n/);
  const [start, end] = fieldRange(lines, key);
  if (start === end) return undefined;
  const first = lines[start].slice(key.length + 1).trim().replace(/^[|>][+-]?$/, "");
  const value = [first, ...lines.slice(start + 1, end).map(line => line.trim())].filter(Boolean).join(" ");
  return value.replace(/^(["'])(.*)\1$/, "$2");
}

/** Writes one field as a single line; an empty value drops the field, and the block once nothing is left in it. */
export function withFrontMatterField(text: string, key: string, value: string): string {
  const { header, body } = splitFrontMatter(text);
  const lines = header ? header.split(/\r?\n/) : [];
  const [start, end] = fieldRange(lines, key);
  const line = value.replace(/\s+/g, " ").trim();
  lines.splice(start, end - start, ...(line ? [`${key}: ${line}`] : []));
  return lines.some(item => item.trim()) ? `---\n${lines.join("\n")}\n---\n${body}` : body;
}

export interface NoteSource {
  by: string;
  /** Run round of the writer; absent when it wrote from the native chat. */
  round?: number;
  at: number;
}

const SOURCE_LINE = /^— .+ · \d{2}-\d{2} \d{2}:\d{2}$/;

/** True for the line that opens an added section, such as "— 审查 · 第 3 轮 · 12-09 19:20". */
export const isSourceLine = (line: string) => SOURCE_LINE.test(line.trim());

export function sourceLine({ by, round, at }: NoteSource): string {
  const date = new Date(at);
  const two = (value: number) => String(value).padStart(2, "0");
  const time = `${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
  return `— ${[by.replace(/\s+/g, " ").trim(), ...(round ? [`第 ${round} 轮`] : []), time].join(" · ")}`;
}

/** Keeps `text` untouched and starts `section` in a paragraph of its own. */
export function joinNote(text: string, section: string): string {
  const added = section.replace(/^(?:[ \t]*\r?\n)+/, "");
  if (!added) return text;
  if (!text.trim()) return added;
  return text + (text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n") + added;
}

export function appendNote(text: string, section: string, source: NoteSource): string {
  return joinNote(text, `${sourceLine(source)}\n${section.trim()}`);
}

/** What `after` adds below `before`; undefined when it changes anything already written. */
export function noteAddition(before: string, after: string): string | undefined {
  if (!after.startsWith(before)) return undefined;
  const added = after.slice(before.length);
  return !added || !before || before.endsWith("\n") || /^\r?\n/.test(added) ? added : undefined;
}

const TITLE_LIMIT = 60;
const DEFAULT_NOTE_TITLES = new Set(["便签", "Note", ""]);

/** The first readable line without its markers. Front matter and source lines do not name a note. */
export function noteTitle(text: string): string {
  const body = splitFrontMatter(text).body.split(/\r?\n/).filter(line => !isSourceLine(line)).join("\n");
  const line = [...plainFirstLine(body)];
  return line.length > TITLE_LIMIT ? line.slice(0, TITLE_LIMIT).join("") + "…" : line.join("");
}

/** New text for a note. Its title follows the first line until the user names the card. */
export function noteTextPatch(
  node: Pick<FlowNode, "title" | "text" | "customTitle">, text: string, emptyTitle = "便签",
): Pick<FlowNode, "text"> & Partial<Pick<FlowNode, "title">> {
  const follows = !node.customTitle && (DEFAULT_NOTE_TITLES.has(node.title.trim()) || node.title === noteTitle(node.text));
  return follows ? { text, title: noteTitle(text) || emptyTitle } : { text };
}

/** Names a note that still carries the default title, such as one saved before titles followed the text. */
export function syncUntitledNote(node: FlowNode): void {
  if (node.kind === "note" && !node.customTitle && DEFAULT_NOTE_TITLES.has(node.title.trim()))
    node.title = noteTitle(node.text) || node.title;
}
