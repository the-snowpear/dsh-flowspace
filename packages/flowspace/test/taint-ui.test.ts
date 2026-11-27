import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { emptyDocument, newEdge, newNode } from "../src/core/document.ts";
import { runtimeIndex } from "../src/client/sceneModel.ts";
import { setLanguage } from "../src/client/i18n.ts";
import { SettingsSurface } from "../src/client/surfaces/SettingsSurface.tsx";
import { ToolPermissionSettings } from "../src/client/nodes/ContainerControls.tsx";
import { UntrustedInputSummary } from "../src/client/nodes/judge/HumanApproval.tsx";
import type { ContextSnapshot, FlowspaceDocument, FlowspaceSnapshot, RunStep } from "../src/types.ts";
function jsx(t: TestContext) {
  const globals = globalThis as typeof globalThis & { React?: typeof React };
  const previous = globals.React; globals.React = React; setLanguage("en");
  t.after(() => { setLanguage("zh"); if (previous) globals.React = previous; else delete globals.React; });
}
function elements(element: React.ReactNode): React.ReactElement[] {
  if (Array.isArray(element)) return element.flatMap(elements);
  if (!React.isValidElement(element)) return [];
  return [element, ...elements((element.props as { children?: React.ReactNode }).children)];
}

test("strict web setting is opt-in and updates only the executing Host setting", (t) => {
  jsx(t);
  const doc = emptyDocument();
  const changes: Array<Partial<FlowspaceDocument["settings"]>> = [];
  const tree = SettingsSurface({ doc, prefs: { theme: "auto", wheel: "zoom", wireRouting: "avoid", snap: true, filter: "all" },
    onUpdatePrefs() {}, onUpdateSettings: (patch) => changes.push(patch), onToggleLanguage() {}, onExportJson() {},
    onTriggerImport() {}, onOpenExistingSessions() {}, onLoadStarter() {},
  });
  const toggle = elements(tree).find(element => (element.props as any)["aria-label"] === "Require approval after web reads")!;
  assert.equal((toggle.props as any)["aria-checked"], false);
  (toggle.props as any).onClick();
  assert.deepEqual(changes, [{ strictWebToolTaint: true }]);
  assert.equal(doc.settings.strictWebToolTaint, undefined);
});

test("session taint and observed web reads remain separate derived snapshot indexes", () => {
  const agent = { ...newNode("agent", 0, 0), sessionId: "bound" };
  const doc = { ...emptyDocument(), nodes: [agent] };
  const observed: FlowspaceSnapshot = { document: doc, runs: [], live: [], pendingItems: [], webFetchedSessionIds: ["bound"] };
  assert.equal(runtimeIndex(observed).webFetchedSessions.has("bound"), true);
  assert.equal(runtimeIndex(observed).taintedSessions.has("bound"), false);
  const tainted = { ...observed, taintedSessionIds: ["bound", "detached-child"] };
  assert.equal(runtimeIndex(tainted).taintedSessions.has("bound"), true);
  assert.equal(runtimeIndex(tainted).taintedSessions.has("detached-child"), true);
  assert.equal(Object.hasOwn(doc, "taintedSessionIds"), false);
});

test("tainted tool hints preserve explicit allow while explaining required approval", (t) => {
  jsx(t);
  const edge = { ...newEdge("tool", "agent", "reference"), ask: false };
  const markup = renderToStaticMarkup(React.createElement(ToolPermissionSettings, { edge, edit() {}, tainted: true }));
  assert.match(markup, /value="allow" selected=""/);
  assert.match(markup, /cannot bypass the required approval/);
  assert.equal(edge.ask, false);
  const clean = renderToStaticMarkup(React.createElement(ToolPermissionSettings, { edge, edit() {} }));
  assert.doesNotMatch(clean, /cannot bypass/);
});

test("approval provenance lists untrusted snapshot or content sources once and escapes their titles", (t) => {
  jsx(t);
  const source: ContextSnapshot = { id: "context", kind: "text", sourceNodeId: "source", title: "<External feed>", text: "payload", capturedAt: 1, taint: "untrusted" };
  const step: RunStep = { id: "step", nodeId: "op", requestId: "request", state: "awaiting", iteration: 1, task: "", createdAt: 1,
    sources: [source, { ...source, id: "repeated" }, { ...source, id: "other", sourceNodeId: "file", title: "Imported CSV", taint: undefined, content: { dataType: "text", value: "x", taint: "untrusted" } },
      { ...source, id: "clean", sourceNodeId: "clean", title: "Trusted note", taint: undefined }] };
  const markup = renderToStaticMarkup(React.createElement(UntrustedInputSummary, { step }));
  assert.match(markup, /&lt;External feed&gt;/);
  assert.equal(markup.match(/&lt;External feed&gt;/g)?.length, 1);
  assert.match(markup, /Imported CSV/);
  assert.doesNotMatch(markup, /Trusted note/);
  assert.equal(renderToStaticMarkup(React.createElement(UntrustedInputSummary, { step: { ...step, sources: [] } })), "");
});
