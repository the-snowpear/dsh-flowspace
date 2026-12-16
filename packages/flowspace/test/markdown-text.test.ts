import assert from "node:assert/strict";
import test from "node:test";
import { inlineTokens, parseMarkdownBlocks, plainFirstLine } from "../src/client/MarkdownText.tsx";

const text = (value: string) => ({ kind: "text" as const, text: value });

test("Markdown blocks follow the subset agents write and keep line breaks and blank lines", () => {
  const source = [
    "# Title", "", "First line", "second line", "",
    "- one", "  - nested", "  continued", "- two", "",
    "3. three", "3. four", "   - bullet", "   1. first", "   2. second", "5. five", "",
    "> quoted", "> more", "",
    "| a | b |", "| --- | :---: |", "| 1 | 2 |", "",
    "```ts", "const x = 1;", "", "```",
    "---", "tail",
  ].join("\r\n");
  assert.deepEqual(parseMarkdownBlocks(source), [
    { kind: "heading", level: 1, text: "Title" },
    { kind: "paragraph", text: "First line\nsecond line", spaced: true },
    { kind: "list", ordered: false, spaced: true,
      items: [{ text: "one", depth: 0 }, { text: "nested\ncontinued", depth: 1 }, { text: "two", depth: 0 }] },
    { kind: "list", ordered: true, spaced: true, items: [
      { text: "three", depth: 0, number: 3 }, { text: "four", depth: 0, number: 4 },
      { text: "bullet", depth: 1 }, { text: "first", depth: 1, number: 1 }, { text: "second", depth: 1, number: 2 },
      { text: "five", depth: 0, number: 5 },
    ] },
    { kind: "quote", text: "quoted\nmore", spaced: true },
    { kind: "table", header: ["a", "b"], rows: [["1", "2"]], spaced: true },
    { kind: "code", lang: "ts", text: "const x = 1;\n", spaced: true },
    { kind: "rule" },
    { kind: "paragraph", text: "tail" },
  ]);
  assert.deepEqual(parseMarkdownBlocks("```\nunclosed\n# not a heading"),
    [{ kind: "code", lang: "", text: "unclosed\n# not a heading" }], "an unclosed fence keeps the rest as code");
});

test("inline Markdown links only web and mail addresses and keeps line breaks", () => {
  assert.deepEqual(inlineTokens("**bold** and `code` [safe](https://example.com) [unsafe](javascript:alert(1)) https://flowspace.dev/x."), [
    { kind: "strong", children: [text("bold")] }, text(" and "), { kind: "code", text: "code" }, text(" "),
    { kind: "link", href: "https://example.com", children: [text("safe")] }, text(" "),
    { kind: "link", href: undefined, children: [text("unsafe")] }, text(") "),
    { kind: "link", href: "https://flowspace.dev/x", children: [text("https://flowspace.dev/x")] }, text("."),
  ]);
  assert.deepEqual(inlineTokens("[mail](mailto:team@example.com) ~~old~~"), [
    { kind: "link", href: "mailto:team@example.com", children: [text("mail")] }, text(" "), { kind: "strike", children: [text("old")] },
  ]);
  assert.deepEqual(inlineTokens("line one\nline _two_"), [text("line one"), { kind: "break" }, text("line "), { kind: "em", children: [text("two")] }]);
  assert.deepEqual(inlineTokens("snake_case_name stays"), [text("snake_case_name stays")]);
});

test("the first readable Markdown line drops markers for one-line summaries", () => {
  assert.equal(plainFirstLine("## **Summary** of `work`\nmore"), "Summary of work");
  assert.equal(plainFirstLine("- [x] done item"), "done item");
  assert.equal(plainFirstLine("> quoted *text*"), "quoted text");
  assert.equal(plainFirstLine("| a | b |\n| --- | --- |"), "a · b");
  assert.equal(plainFirstLine("---\n\n[link](https://x.y) end"), "link end");
  assert.equal(plainFirstLine("  \n"), "");
});
