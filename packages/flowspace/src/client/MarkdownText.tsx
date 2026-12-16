import { useMemo, type ReactNode } from "react";
import { FENCE, RULE, TABLE_RULE } from "../core/markdown.ts";

export { plainFirstLine } from "../core/markdown.ts";

/* A small, safe Markdown renderer for read-only card content. It builds React elements only (no HTML injection),
   follows the common GitHub-flavoured subset agents write, and keeps single line breaks as written. */

export type MarkdownBlock = {
  /** A blank line stands above it in the text. */
  spaced?: boolean;
} & (
  | { kind: "heading"; level: number; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "code"; lang: string; text: string }
  | { kind: "quote"; text: string }
  /** Numbered items carry their number; the others are bullets. */
  | { kind: "list"; ordered: boolean; items: { text: string; depth: number; number?: number }[] }
  | { kind: "table"; header: string[]; rows: string[][] }
  | { kind: "rule" }
);

const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const QUOTE = /^\s{0,3}>/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;

const tableCells = (line: string) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(cell => cell.trim());
const isTable = (lines: string[], i: number) => lines[i].includes("|") && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1]);
const startsBlock = (lines: string[], i: number) =>
  FENCE.test(lines[i]) || HEADING.test(lines[i]) || RULE.test(lines[i]) || QUOTE.test(lines[i]) || ITEM.test(lines[i]) || isTable(lines, i);

export function parseMarkdownBlocks(source: string): MarkdownBlock[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let spaced = false;
  const add = (block: MarkdownBlock) => {
    blocks.push(spaced ? { ...block, spaced } : block);
    spaced = false;
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; spaced = true; continue; }
    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith(fence[1])) body.push(lines[i++]);
      i++;
      add({ kind: "code", lang: fence[2], text: body.join("\n") });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      add({ kind: "heading", level: heading[1].length, text: heading[2] });
      i++;
      continue;
    }
    if (RULE.test(line)) { add({ kind: "rule" }); i++; continue; }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i])) body.push(lines[i++].replace(/^\s{0,3}>\s?/, ""));
      add({ kind: "quote", text: body.join("\n") });
      continue;
    }
    if (isTable(lines, i)) {
      const header = tableCells(lines[i]);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(tableCells(lines[i++]));
      add({ kind: "table", header, rows });
      continue;
    }
    const first = ITEM.exec(line);
    if (first) {
      const ordered = /\d/.test(first[2]);
      const base = first[1].length;
      const items: { text: string; depth: number; number?: number }[] = [];
      const counted: (number | undefined)[] = [];
      while (i < lines.length) {
        const item = ITEM.exec(lines[i]);
        const indent = item ? item[1].length - base : 0;
        const numbered = !!item && /\d/.test(item[2]);
        if (item && (indent > 0 || numbered === ordered)) {
          const depth = Math.max(0, Math.min(3, Math.floor(indent / 2)));
          const number = numbered ? (counted[depth] ?? Number.parseInt(item[2], 10) - 1) + 1 : undefined;
          counted.length = depth;
          counted[depth] = number;
          items.push({ text: item[3], depth, ...(numbered && { number }) });
          i++;
        } else if (items.length && lines[i].trim() && /^\s{2,}/.test(lines[i]) && !startsBlock(lines, i)) {
          items[items.length - 1].text += "\n" + lines[i++].trim();
        } else break;
      }
      add({ kind: "list", ordered, items });
      continue;
    }
    const body = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !startsBlock(lines, i)) body.push(lines[i++]);
    add({ kind: "paragraph", text: body.join("\n") });
  }
  return blocks;
}

const INLINE =
  /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|\*\*(\S(?:[\s\S]*?\S)?)\*\*|__(\S(?:[\s\S]*?\S)?)__|~~(\S(?:[\s\S]*?\S)?)~~|\*(\S(?:[^*]*?\S)?)\*|(?<![\w])_(\S(?:[^_]*?\S)?)_(?![\w])|\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"）。，])/g;

const safeHref = (href: string) => /^(https?:|mailto:)/i.test(href) ? href : undefined;

export type InlineToken =
  | { kind: "text"; text: string }
  | { kind: "break" }
  | { kind: "code"; text: string }
  | { kind: "strong" | "em" | "strike"; children: InlineToken[] }
  /** A link without a safe (web or mail) address renders as plain text. */
  | { kind: "link"; href: string | undefined; children: InlineToken[] };

/** Inline Markdown as plain data; single line breaks are kept. */
export function inlineTokens(text: string): InlineToken[] {
  const out: InlineToken[] = [];
  const pushText = (part: string) => part.split("\n").forEach((line, index) => {
    if (index) out.push({ kind: "break" });
    if (line) out.push({ kind: "text", text: line });
  });
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const at = match.index ?? 0;
    if (at > last) pushText(text.slice(last, at));
    const [, ticks, code, bold, bold2, strike, em, em2, label, href, url] = match;
    if (ticks) out.push({ kind: "code", text: code.trim() ? code.replace(/^ (.*) $/, "$1") : code });
    else if (bold ?? bold2) out.push({ kind: "strong", children: inlineTokens(bold ?? bold2) });
    else if (strike) out.push({ kind: "strike", children: inlineTokens(strike) });
    else if (em ?? em2) out.push({ kind: "em", children: inlineTokens(em ?? em2) });
    else if (label) out.push({ kind: "link", href: safeHref(href), children: inlineTokens(label) });
    else if (url) out.push({ kind: "link", href: url, children: [{ kind: "text", text: url }] });
    last = at + match[0].length;
  }
  if (last < text.length) pushText(text.slice(last));
  return out;
}

/** Draws a run of text, in prose and in code alike; a card can mark up its own syntax here. */
export type TextRenderer = (text: string, key: string) => ReactNode;

const asWritten: TextRenderer = text => text;

function renderTokens(tokens: readonly InlineToken[], key: string, draw: TextRenderer): ReactNode[] {
  return tokens.map((token, index) => {
    const id = `${key}-${index}`;
    switch (token.kind) {
      case "text": return draw(token.text, id);
      case "break": return <br key={id} />;
      case "code": return <code key={id}>{draw(token.text, id)}</code>;
      case "strong": return <strong key={id}>{renderTokens(token.children, id, draw)}</strong>;
      case "em": return <em key={id}>{renderTokens(token.children, id, draw)}</em>;
      case "strike": return <s key={id}>{renderTokens(token.children, id, draw)}</s>;
      case "link": return token.href
        ? <a key={id} href={token.href} target="_blank" rel="noreferrer noopener">{renderTokens(token.children, id, draw)}</a>
        : <span key={id}>{renderTokens(token.children, id, draw)}</span>;
    }
  });
}

export function renderInline(text: string, key = "i", draw: TextRenderer = asWritten): ReactNode[] {
  return renderTokens(inlineTokens(text), key, draw);
}

function renderBlock(block: MarkdownBlock, index: number, draw: TextRenderer): ReactNode {
  const key = `b${index}`;
  const spacing = { "data-spaced": block.spaced };
  switch (block.kind) {
    case "heading":
      return <div key={key} {...spacing} className={`md-h md-h${Math.min(block.level, 4)}`} role="heading" aria-level={block.level}>
        {renderInline(block.text, key, draw)}
      </div>;
    case "paragraph":
      return <p key={key} {...spacing}>{renderInline(block.text, key, draw)}</p>;
    case "code":
      return <pre key={key} {...spacing} className="md-code" data-lang={block.lang || undefined}><code>{draw(block.text, key)}</code></pre>;
    case "quote":
      return <blockquote key={key} {...spacing}>{parseMarkdownBlocks(block.text).map((inner, i) => renderBlock(inner, i, draw))}</blockquote>;
    case "rule":
      return <hr key={key} {...spacing} />;
    case "table":
      return <div key={key} {...spacing} className="md-table"><table>
        <thead><tr>{block.header.map((cell, c) => <th key={c}>{renderInline(cell, `${key}h${c}`, draw)}</th>)}</tr></thead>
        <tbody>{block.rows.map((row, r) => <tr key={r}>{block.header.map((_, c) =>
          <td key={c}>{renderInline(row[c] ?? "", `${key}r${r}c${c}`, draw)}</td>)}</tr>)}</tbody>
      </table></div>;
    case "list": {
      const items = block.items.map((item, i) =>
        <li key={i} value={item.number} data-depth={item.depth || undefined}>{renderInline(item.text, `${key}l${i}`, draw)}</li>);
      return block.ordered ? <ol key={key} {...spacing}>{items}</ol> : <ul key={key} {...spacing}>{items}</ul>;
    }
  }
}

export function MarkdownText({ text, className, renderText = asWritten }: { text: string; className?: string; renderText?: TextRenderer }) {
  const blocks = useMemo(() => parseMarkdownBlocks(text), [text]);
  return <div className={className ? `md ${className}` : "md"}>{blocks.map((block, index) => renderBlock(block, index, renderText))}</div>;
}
