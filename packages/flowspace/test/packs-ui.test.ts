import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PackSummary } from "../src/sdk/index.ts";
import { PackPermissions, packPermissionRows, ProcessPackControls, packDevelopmentMode } from "../src/client/surfaces/PacksSurface.tsx";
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


function children(element: React.ReactNode): React.ReactElement[] {
  if (Array.isArray(element)) return element.flatMap(children);
  if (!React.isValidElement(element)) return [];
  return [element, ...children((element.props as { children?: React.ReactNode }).children)];
}

test("process output trust starts off, is explicit and cannot be changed while Python is preparing", (t) => {
  jsx(t);
  const item = pack({ runtime: "python", trustState: "trusted", runtimeStatus: "idle" });
  const changed: boolean[] = [];
  const tree = ProcessPackControls({ pack: item, pending: false, setOutputTrust: value => changed.push(value), reset() {} });
  const toggle = children(tree).find(element => (element.props as any).role === "switch")!;
  assert.equal((toggle.props as any)["aria-checked"], false);
  (toggle.props as any).onClick();
  assert.deepEqual(changed, [true]);
  assert.equal(item.trustedOutput, undefined, "UI request does not preempt Host trust state");
  const preparing = renderToStaticMarkup(React.createElement(ProcessPackControls, {
    pack: { ...item, runtimeStatus: "preparing" }, pending: false, setOutputTrust() {}, reset() {},
  }));
  assert.match(preparing, /Preparing the Python environment/);
  assert.match(preparing, /aria-checked="false" disabled=""/);
  assert.match(preparing, /expires when it changes/);
});

test("circuit-open packs offer only an explicit recovery action and sandbox packs omit process controls", (t) => {
  jsx(t);
  let resets = 0;
  const tree = ProcessPackControls({ pack: pack({ runtime: "node", trustState: "circuit_open", runtimeStatus: "error", runtimeDetail: "Exited three times" }),
    pending: false, setOutputTrust() {}, reset: () => { resets++; } });
  const reset = children(tree).find(element => element.type === "button" && (element.props as any).role !== "switch")!;
  assert.equal(resets, 0);
  (reset.props as any).onClick();
  assert.equal(resets, 1);
  const markup = renderToStaticMarkup(tree);
  assert.match(markup, /Reset and retry/);
  assert.match(markup, /Exited three times/);
  assert.equal(ProcessPackControls({ pack: pack(), pending: false, setOutputTrust() {}, reset() {} }), null);
});


test("permission review follows a live dev-mode change without overwriting an explicit review choice", () => {
  const selected = pack({ trustState: "trusted", devMode: false, trustedOutput: true });
  let reviewChoice: boolean | undefined;
  assert.equal(packDevelopmentMode(selected, reviewChoice), false);
  const enabled = { ...selected, devMode: true };
  const changed = { ...enabled, trustState: "modified" as const, trustedOutput: false };
  assert.equal(packDevelopmentMode(changed, reviewChoice), true,
    "reconfirming expanded permissions preserves the newly enabled development mode");
  reviewChoice = false;
  assert.equal(packDevelopmentMode(changed, reviewChoice), false,
    "an explicit decision to disable development mode takes precedence over Host state");
  const confirmed = { ...changed, trustState: "trusted" as const, devMode: false };
  reviewChoice = undefined;
  assert.equal(packDevelopmentMode({ ...confirmed, devMode: true, trustState: "modified" }, reviewChoice), true,
    "after saving, the next review follows Host state again");
  assert.equal(selected.trustedOutput, true);
  assert.equal(changed.trustedOutput, false);
});
