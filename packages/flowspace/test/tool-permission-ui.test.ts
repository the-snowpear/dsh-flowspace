import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFile } from "node:fs/promises";
import { canConnect } from "../src/core/connect.ts";
import { emptyDocument, newEdge, newFlowNode, newNode } from "../src/core/document.ts";
import { parsePackManifest, registerPackManifest } from "../src/core/nodes/catalog.ts";
import { ToolPermissionSettings } from "../src/client/nodes/ContainerControls.tsx";
import { InspectorEdgeSection } from "../src/client/surfaces/InspectorEdgeSection.tsx";
import { setLanguage } from "../src/client/i18n.ts";
import type { FlowEdge } from "../src/types.ts";

function jsx(t: TestContext) {
  const globals = globalThis as typeof globalThis & { React?: typeof React };
  const previous = globals.React; globals.React = React; setLanguage("en");
  t.after(() => { setLanguage("zh"); if (previous) globals.React = previous; else delete globals.React; });
}
function children(element: React.ReactNode): React.ReactElement[] {
  if (Array.isArray(element)) return element.flatMap(children);
  if (!React.isValidElement(element)) return [];
  return [element, ...children((element.props as { children?: React.ReactNode }).children)];
}

test("tool and container references accept explicit ask choices while other links reject both booleans", async (t) => {
  const manifest = parsePackManifest(JSON.parse(await readFile(new URL("./fixtures/packs/demo.tracker/pack.json", import.meta.url), "utf8")));
  t.after(registerPackManifest(manifest));
  const target = newNode("agent", 500, 0);
  const operation = newFlowNode("flowspace/exec-terminal", 0, 0);
  const custom = newFlowNode("demo.tracker/create-ticket", 0, 0);
  const note = newNode("note", 0, 0);
  const display = newNode("display", 0, 0);
  for (const ask of [true, false]) {
    assert.equal(canConnect({ source: operation, target, kind: "reference", ask }).ok, true);
    assert.equal(canConnect({ source: custom, target, kind: "reference", sourcePort: "tool", slot: "tool", ask }).ok, true);
    assert.equal(canConnect({ source: note, target, kind: "reference", ask }).ok, true);
    assert.equal(canConnect({ source: display, target, kind: "reference", ask }).ok, false);
    assert.equal(canConnect({ source: note, target, kind: "continuation", ask }).ok, false);
    assert.equal(canConnect({ source: target, target: operation, kind: "event", ask }).ok, false);
    assert.equal(canConnect({ source: note, target, kind: "reference", ask, snapshotText: "frozen" }).ok, false);
  }
  assert.equal(canConnect({ source: operation, target, kind: "reference", permission: "edit" }).ok, false);
  assert.equal(canConnect({ source: note, target, kind: "reference", permission: "edit" }).ok, true);
});

test("tool approval selector preserves default, always-ask and explicit allow as distinct values", (t) => {
  jsx(t);
  const edge = newEdge("tool", "agent", "reference");
  const edits: Array<Partial<FlowEdge>> = [];
  const control = ToolPermissionSettings({ edge, edit: (_id, patch) => edits.push(patch) });
  const select = children(control).find(element => element.type === "select")!;
  const props = select.props as { value: string; onChange(event: unknown): void };
  assert.equal(props.value, "default");
  props.onChange({ target: { value: "ask" } });
  props.onChange({ target: { value: "allow" } });
  props.onChange({ target: { value: "default" } });
  assert.deepEqual(edits, [{ ask: true }, { ask: false }, { ask: undefined }]);
  const markup = renderToStaticMarkup(control);
  assert.match(markup, /Use default/);
  assert.match(markup, /Ask each time/);
  assert.match(markup, /Allow without asking/);
});

test("tool inspector shows approval settings without conversation capsule controls", (t) => {
  jsx(t);
  const source = newFlowNode("flowspace/exec-terminal", 0, 0), target = newNode("agent", 500, 0);
  const edge = { ...newEdge(source.id, target.id, "reference"), slot: "tool" as const };
  const doc = { ...emptyDocument(), nodes: [source, target], edges: [edge] };
  const markup = renderToStaticMarkup(React.createElement(InspectorEdgeSection, {
    doc, snapshot: null, selectedEdge: edge, titleOf: (id) => doc.nodes.find(node => node.id === id)!.title,
    triggerExtendLoop() {}, onEditEdge() {}, onDeleteSelection() {}, onReleaseToken() {},
  }));
  assert.match(markup, /Tool approval/);
  assert.doesNotMatch(markup, /Re-arm|Always include|Sent version/);
});
