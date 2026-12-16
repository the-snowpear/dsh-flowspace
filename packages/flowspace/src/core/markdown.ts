/** Line-level Markdown shared by the card renderer and the Host; nothing here builds markup. */

export const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/;
export const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
export const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/;

export const plainInline = (line: string) => line
  .replace(/!?\[([^\]\n]+)\]\([^)\s]+(?:\s+"[^"]*")?\)/g, "$1")
  .replace(/(\*\*|__|~~|`+)/g, "")
  .replace(/(^|[^\w*])[*_](\S(?:[^*_]*?\S)?)[*_](?=[^\w*]|$)/g, "$1$2")
  .trim();

/** The first readable line of Markdown, without its markers: for titles, one-line summaries and chips. */
export function plainFirstLine(text: string): string {
  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!line || FENCE.test(line) || TABLE_RULE.test(line) || RULE.test(line)) continue;
    const stripped = plainInline(line
      .replace(/^#{1,6}\s+/, "")
      .replace(/^(>\s?)+/, "")
      .replace(/^([-*+]|\d{1,9}[.)])\s+(\[[ xX]\]\s+)?/, "")
      .replace(/^\|(.*)\|$/, "$1")
      .replace(/\s*\|\s*/g, " · "));
    if (stripped) return stripped;
  }
  return "";
}
