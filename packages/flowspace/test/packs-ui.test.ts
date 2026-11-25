import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PackSummary } from "../src/sdk/index.ts";
import { PackPermissions, packPermissionRows } from "../src/client/surfaces/PacksSurface.tsx";
import { setLanguage } from "../src/client/i18n.ts";

function jsx(t: TestContext) {
  const globals = globalThis as typeof globalThis & { React?: typeof React };
  const previous = globals.React;
  globals.React = React; setLanguage("en");
  t.after(() => { setLanguage("zh"); if (previous) globals.React = previous; else delete globals.React; });
}
function pack(patch: Partial<PackSummary> = {}): PackSummary {
  return { id: "demo.permissions", version: "1.0.0", title: "Permissions", runtime: "sandbox", location: "user",
    trustState: "untrusted", devMode: false, permissions: {}, ...patch };
}

test("pack permission review lists concrete hosts, account scopes and capabilities", (t) => {
  jsx(t);
  const item = pack({ permissions: { hosts: ["api.example.com", "cdn.example.com"], connections: ["tracker", "feed"],
    llm: true, vars: "write", files: "workspace-read", webhook: true },
    connections: {
      tracker: { type: "api-key", title: "Tracker", allowUserBaseUrl: true, apiKey: { in: "header", name: "Authorization" } },
      feed: { type: "api-key", title: "Feed", hosts: ["feed.example.com"], apiKey: { in: "header", name: "X-Key" } },
    } });
  const rows = packPermissionRows(item);
  assert.ok(rows.some(row => row.value === "api.example.com, cdn.example.com"));
  assert.ok(rows.some(row => row.value.includes("tracker · Bound account origin only") && row.value.includes("feed · feed.example.com")));
  for (const expected of ["Can call configured models", "Read and write", "Read workspace files", "Can receive external events"]) {
    assert.ok(rows.some(row => row.value === expected), expected);
  }
  const markup = renderToStaticMarkup(React.createElement(PackPermissions, { pack: item }));
  assert.match(markup, /Declared permissions/);
  assert.doesNotMatch(markup, /runs as a local program/);
  assert.equal(item.trustState, "untrusted", "reviewing metadata never changes trust");
});

test("process packs disclose native execution while empty sandbox packs claim no undeclared capabilities", (t) => {
  jsx(t);
  for (const runtime of ["node", "python"] as const) {
    const markup = renderToStaticMarkup(React.createElement(PackPermissions, { pack: pack({ runtime }) }));
    assert.match(markup, /runs as a local program/);
    assert.match(markup, runtime === "node" ? /Local Node.js process/ : /Local Python process/);
  }
  const sandbox = pack({ permissions: { vars: "none", files: "none" } });
  assert.deepEqual(packPermissionRows(sandbox), [{ label: "Runtime", value: "Isolated QuickJS sandbox" }]);
  setLanguage("zh");
  const chinese = renderToStaticMarkup(React.createElement(PackPermissions, { pack: pack({ runtime: "python", permissions: { files: "workspace-write" } }) }));
  assert.match(chinese, /读取和写入工作区/);
  assert.match(chinese, /本机程序/);
});
