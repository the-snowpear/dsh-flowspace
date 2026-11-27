import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { emptyDocument, newFlowNode } from "../src/core/document.ts";
import { parsePackManifest, registerPackManifest } from "../src/core/nodes/catalog.ts";
import { nodeFaces, triggerKind } from "../src/core/nodes/policy.ts";
import { descriptorOf } from "../src/core/nodes/registry.ts";
import { TriggerCompact, TriggerPolicyFields } from "../src/client/nodes/InteractionViews.tsx";
import { ConfigForm } from "../src/client/nodes/ConfigForm.tsx";
import { FlowShell } from "../src/client/nodes/FlowShell.tsx";
import { setLanguage } from "../src/client/i18n.ts";
import type { FlowspaceRun, FlowspaceSnapshot } from "../src/types.ts";
import type { NodeTriggerPolicy } from "../src/sdk/index.ts";

const feedManifest = parsePackManifest(JSON.parse(await readFile(new URL("./fixtures/packs/demo.feed-trigger/pack.json", import.meta.url), "utf8")));
const routerManifest = parsePackManifest(JSON.parse(await readFile(new URL("./fixtures/packs/demo.keyword-router/pack.json", import.meta.url), "utf8")));
function renderSetup(t: TestContext) {
  const globals = globalThis as typeof globalThis & { React?: typeof React };
  const previous = globals.React;
  globals.React = React;
  setLanguage("en");
  t.after(() => { setLanguage("zh"); if (previous) globals.React = previous; else delete globals.React; });
}
function childrenOf(element: React.ReactNode): React.ReactElement[] {
  if (Array.isArray(element)) return element.flatMap(childrenOf);
  if (!React.isValidElement(element)) return [];
  return [element, ...childrenOf((element.props as { children?: React.ReactNode }).children)];
}

test("trigger summaries use the Host policy even if stale config.enabled disagrees", (t) => {
  renderSetup(t);
  const node = { ...newFlowNode("flowspace/trigger", 0, 0), config: { mode: "interval", enabled: true }, trigger: { enabled: false } };
  const snapshot: FlowspaceSnapshot = { document: { ...emptyDocument(), nodes: [node] }, runs: [], live: [], pendingItems: [],
    triggers: [{ id: node.id, nextAt: Date.now() + 1000 }] as never };
  const props = { node, snapshot, doc: snapshot.document, bridge: {} as never };
  assert.match(renderToStaticMarkup(React.createElement(TriggerCompact, props)), /Disabled/);
  node.trigger.enabled = true;
  assert.match(renderToStaticMarkup(React.createElement(TriggerCompact, props)), /Next /);
  node.config.enabled = false;
  assert.match(renderToStaticMarkup(React.createElement(TriggerCompact, { ...props, snapshot: null })), /Enabled/);
});

test("Host trigger controls change policy without writing config and inherit the global guard defaults", (t) => {
  renderSetup(t);
  const node = { ...newFlowNode("flowspace/trigger", 0, 0), config: { mode: "interval", intervalSec: 7 },
    trigger: { enabled: false, cooldownSec: 4, dailyLimit: 2, busy: "queue" as const } };
  const originalConfig = structuredClone(node.config);
  const changes: NodeTriggerPolicy[] = [];
  const element = TriggerPolicyFields({ node, defaults: { dailyLimit: 9, busy: "skip" }, change: (value) => changes.push(value) });
  const controls = childrenOf(element);
  const toggle = controls.find((item) => item.type === "button" && (item.props as any).role === "switch")!;
  (toggle.props as { onClick: () => void }).onClick();
  assert.deepEqual(changes[0], { enabled: true, cooldownSec: 4, dailyLimit: 2, busy: "queue" });
  const dailyLimit = controls.find((item) => item.type === "input" && (item.props as any).min === 1)!;
  (dailyLimit.props as any).onChange({ target: { value: "", validity: { valid: true } } });
  assert.equal(Object.hasOwn(changes[1], "dailyLimit"), false);
  assert.deepEqual(node.config, originalConfig);
  const markup = renderToStaticMarkup(element);
  assert.match(markup, /Trigger policy/);
  assert.doesNotMatch(markup, /Polling interval/);
  const descriptor = descriptorOf(node.flowType)!;
  const form = renderToStaticMarkup(React.createElement(ConfigForm, { descriptor, value: descriptor.defaultConfig, connectedPorts: [], apply: async () => {} }));
  assert.doesNotMatch(form, /Cooldown in seconds|Daily limit|When the previous run is active/);
});

test("custom polling nodes expose policy intervals and external queue defaults", (t) => {
  renderSetup(t);
  t.after(registerPackManifest(feedManifest));
  const node = newFlowNode("demo.feed-trigger/new-item", 0, 0);
  node.trigger = { enabled: false, intervalSec: 30 };
  assert.equal(triggerKind(node), "external");
  assert.equal(nodeFaces(node).includes("poll"), true);
  const changes: NodeTriggerPolicy[] = [];
  const element = TriggerPolicyFields({ node, change: (value) => changes.push(value) });
  const markup = renderToStaticMarkup(element);
  assert.match(markup, /Polling interval in seconds/);
  assert.match(markup, /min="5" max="86400" step="1" value="30"/);
  const interval = childrenOf(element).find((item) => item.type === "input" && (item.props as any).max === 86400)!;
  (interval.props as any).onChange({ target: { value: "45", valueAsNumber: 45, validity: { valid: true } } });
  assert.deepEqual(changes[0], { enabled: false, intervalSec: 45 });
  (interval.props as any).onChange({ target: { value: "", validity: { valid: true } } });
  assert.deepEqual(changes[1], { enabled: false }, "clearing uses the Host default instead of saving NaN");
  assert.equal(Object.hasOwn(node.config ?? {}, "intervalSec"), false);
});

test("multi-output steps highlight every selected route and preserve prior hit counts", (t) => {
  renderSetup(t);
  t.after(registerPackManifest(routerManifest));
  const node = newFlowNode("demo.keyword-router/route", 0, 0);
  const step = { id: "step", nodeId: node.id, requestId: "req", state: "completed" as const,
    iteration: 1, task: "", sources: [], createdAt: 1 };
  const run: FlowspaceRun = { id: "run", title: "", origin: "canvas", state: "completed", createdAt: 1,
    scope: null, roots: [node.id], participants: [node.id], graph: { nodes: [node], edges: [] }, tokens: [], notes: [],
    steps: [{ ...step, route: "word:urgent" }, { ...step, id: "multi", routes: ["word:urgent", "else"] }] };
  const markup = renderToStaticMarkup(React.createElement(FlowShell, {
    node, run, doc: emptyDocument(), snapshot: null, bridge: {} as never, lead: "Routes", fixedHeight: true,
  }));
  assert.match(markup, /data-branch-id="word:urgent" class="fs-branch-row is-hit is-latest"/);
  assert.match(markup, /data-branch-id="else" class="fs-branch-row is-hit is-latest"/);
  assert.match(markup, /data-branch-id="word:urgent"[^]*?fs-branch-count">2<\/span>/);
  assert.doesNotMatch(markup, /data-branch-id="word:billing" class="fs-branch-row is-hit is-latest"/);
});
