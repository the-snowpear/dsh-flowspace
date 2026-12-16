/**
 * Pure view model for the note card (docs/node-cards/note.md §4): who uses the note, which part of its text
 * the sheet still has to show, and the one thing worth telling the user. Rendering stays in NoteNodeBody.
 */
import type { AgentReferenceSlot } from "../../sdk/index.ts";
import type { ContainerChange, FlowNode, FlowspaceDocument } from "../../types.ts";
import { effectiveReferenceSlot } from "../../core/agentSlots.ts";
import { containerPermission, isUserChange } from "../../core/containers.ts";
import { plainFirstLine } from "../../core/markdown.ts";
import { isSourceLine, noteAddition, splitFrontMatter } from "../../core/note.ts";
import { isVariableNode } from "../../core/nodes/policy.ts";
import { variableNames, variableNode } from "../../core/nodes/variables.ts";
import { parseMarkdownBlocks } from "../MarkdownText.tsx";
import { hasSlotPanel } from "./agentSlotLayout.ts";

type Graph = Pick<FlowspaceDocument, "nodes" | "edges">;

const LEADING_BLANK_LINES = /^(?:[ \t]*\r?\n)+/;
const WIDE_GLYPH = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹯＀-｠￠-￦\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u;

/** Rough advance width of one line, erring on the wide side; CJK and emoji take a full em. */
export function textWidth(text: string, fontSize: number): number {
  let ems = 0;
  for (const glyph of text) ems += WIDE_GLYPH.test(glyph) ? 1 : 0.56;
  return ems * fontSize;
}

/* ---------- Who uses it ---------- */

export interface NoteUse {
  edgeId: string;
  target: FlowNode;
  /** What an Agent or a loadout uses the note as; other cards only read it. */
  slot?: AgentReferenceSlot;
  access: "read" | "edit" | "ask";
}

export function noteUses(graph: Graph, note: FlowNode): NoteUse[] {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  return graph.edges.flatMap((edge): NoteUse[] => {
    const target = nodes.get(edge.target);
    if (edge.kind !== "reference" || edge.source !== note.id || !target) return [];
    const writable = containerPermission(note, edge) !== "read";
    return [{
      edgeId: edge.id, target,
      ...(hasSlotPanel(target) ? { slot: effectiveReferenceSlot(note, edge) } : {}),
      access: !writable ? "read" : edge.ask ? "ask" : "edit",
    }];
  });
}

/* ---------- What the sheet shows ---------- */

/** The text below the title. An opening line the header already shows in full is not repeated. */
export function readingText(note: Pick<FlowNode, "text" | "title">, titleFits: boolean): string {
  const body = splitFrontMatter(note.text).body.replace(LEADING_BLANK_LINES, "");
  const [first, second = ""] = body.split(/\r?\n/, 2);
  if (!titleFits || plainFirstLine(first) !== note.title) return body;
  const opening = parseMarkdownBlocks(`${first}\n${second}`)[0]?.kind;
  return opening === "heading" || opening === "paragraph"
    ? body.slice(first.length).replace(/^\r?\n/, "").replace(LEADING_BLANK_LINES, "") : body;
}

/** First line of content after the title, for the compact card and semantic zoom. */
export const noteSummary = (note: Pick<FlowNode, "text" | "title">): string =>
  plainFirstLine(readingText(note, true).split(/\r?\n/).filter(line => !isSourceLine(line)).join("\n"));

export interface NoteSection {
  /** The line that says who added this section and when. */
  source?: string;
  text: string;
}

export function noteSections(text: string): NoteSection[] {
  const sections: NoteSection[] = [{ text: "" }];
  for (const line of text.split(/\r?\n/)) {
    if (isSourceLine(line)) sections.push({ source: line.trim(), text: "" });
    else sections[sections.length - 1].text += `${line}\n`;
  }
  return sections.filter(section => section.source || section.text.trim());
}

/* ---------- Variables ---------- */

export const canvasVariables = (graph: Pick<Graph, "nodes">): string[] => [...new Set(
  graph.nodes.filter(isVariableNode).map(node => String((node.config ?? variableNode.defaultConfig).name)))];

/** Quoted names no variable card defines; a turn that reads them fails. */
export function missingVariables(graph: Pick<Graph, "nodes">, text: string): string[] {
  const names = variableNames(text);
  if (!names.length) return names;
  const known = new Set(canvasVariables(graph));
  return names.filter(name => !known.has(name));
}

/* ---------- What to tell the user ---------- */

/** What a Host write became once it met the edits on this canvas. */
export interface NoteMerge {
  changeId: string;
  text: string;
  /** The write did not fit in, so the user's text stayed. */
  kept: boolean;
}

/** Latest write of each note between two revisions of the canvas document. */
export function noteMerges(
  before: FlowspaceDocument, after: FlowspaceDocument, changes: readonly ContainerChange[],
): Map<string, NoteMerge> {
  const merges = new Map<string, NoteMerge>();
  for (const change of changes) {
    if (change.pending || change.revision <= (before.containerRevision ?? 0) || change.after?.kind !== "note") continue;
    const text = after.nodes.find(node => node.id === change.nodeId)?.text;
    if (text === undefined) continue;
    const added = change.before?.kind === "note" ? noteAddition(change.before.text, change.after.text) : undefined;
    const landed = text === change.after.text || (added !== undefined && text.includes(added.trim()));
    merges.set(change.nodeId, { changeId: change.id, text, kept: !landed && !isUserChange(change) });
  }
  return merges;
}

export type NoteHint =
  | { kind: "missing"; names: string[] }
  /** `change` brought the mark in and can still be taken back. */
  | { kind: "untrusted"; change?: ContainerChange }
  | { kind: "kept"; change: ContainerChange }
  | { kind: "written"; change: ContainerChange; added: boolean; revertible: boolean };

/** At most one hint, the most pressing first (note.md §4.4). */
export function noteHint(
  note: FlowNode, missing: string[], changes: readonly ContainerChange[], merge?: NoteMerge,
): NoteHint | undefined {
  if (missing.length) return { kind: "missing", names: missing };
  const last = changes.findLast(change => change.nodeId === note.id && !change.pending);
  const change = last && !last.revertedBy && !isUserChange(last) ? last : undefined;
  const { before, after } = change ?? {};
  // The Host only takes a write back while the note still reads exactly as it was written.
  const revertible = after?.kind === "note" && note.text === after.text;
  if (note.taint === "untrusted")
    return { kind: "untrusted", ...(revertible && after.taint && !before?.taint ? { change } : {}) };
  if (!change || after?.kind !== "note") return undefined;
  const merged = merge?.changeId === change.id ? merge : undefined;
  if (merged?.kept) return { kind: "kept", change };
  // Any edit since means the user has seen it.
  if (note.text !== (merged?.text ?? after.text)) return undefined;
  return { kind: "written", change, added: before?.kind === "note" && !!noteAddition(before.text, after.text), revertible };
}
