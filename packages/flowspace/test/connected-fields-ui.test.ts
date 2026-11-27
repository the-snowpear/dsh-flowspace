import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { newFlowNode, emptyDocument } from "../src/core/document.ts";
import { parsePackManifest, registerPackManifest } from "../src/core/nodes/catalog.ts";
import { descriptorOf } from "../src/core/nodes/registry.ts";
import { ConnectionCredentials } from "../src/client/surfaces/ConnectionsSurface.tsx";
import { ConfigForm } from "../src/client/nodes/ConfigForm.tsx";
import { ExternalTriggerCompact, ExternalTriggerFull } from "../src/client/nodes/ExternalTriggerView.tsx";
import { viewOf } from "../src/client/nodes/index.ts";
import { setLanguage } from "../src/client/i18n.ts";
import type { ConnectionDeclaration } from "../src/sdk/index.ts";
import type { FlowspaceSnapshot } from "../src/types.ts";
function jsx(t: TestContext) {
  const globals = globalThis as typeof globalThis & { React?: typeof React };
  const previous = globals.React; globals.React = React; setLanguage("en");
  t.after(() => { setLanguage("zh"); if (previous) globals.React = previous; else delete globals.React; });
}
function inputMarkup(declaration: ConnectionDeclaration) {
  return renderToStaticMarkup(React.createElement(ConnectionCredentials, {
    declaration, clientId: "", clientSecret: "", apiKey: "", username: "", password: "", change() {},
  }));
}

test("account credential forms use password controls only for secrets and follow the manifest", (t) => {
  jsx(t);
  const key = inputMarkup({ type: "api-key", title: "API", hosts: ["api.example.com"], apiKey: { in: "header", name: "X-Key" } });
  assert.equal(key.match(/type="password"/g)?.length, 1);
  assert.doesNotMatch(key, /Username|Client ID/);
  const basic = inputMarkup({ type: "basic", title: "Basic", hosts: ["api.example.com"] });
  assert.match(basic, /Username/); assert.match(basic, /Password/);
  assert.equal(basic.match(/type="password"/g)?.length, 1);
  const oauth = inputMarkup({ type: "oauth2-pkce", title: "OAuth", hosts: ["api.example.com"], oauth2: {
    authorizeUrl: "https://auth.example.com/authorize", tokenUrl: "https://auth.example.com/token", scopes: [], client: "user-provided", allowClientSecret: true,
  } });
  assert.match(oauth, /Client ID/); assert.match(oauth, /Client secret \(optional\)/);
  assert.equal(oauth.match(/type="password"/g)?.length, 1);
  assert.doesNotMatch(oauth, /API key/);
});

test("manifest account and options fields render managed selectors instead of arbitrary credential text", async (t) => {
  jsx(t);
  const manifest = parsePackManifest(JSON.parse(await readFile(new URL("./fixtures/packs/demo.feed-trigger/pack.json", import.meta.url), "utf8")));
  t.after(registerPackManifest(manifest));
  const node = newFlowNode("demo.feed-trigger/new-item", 0, 0);
  node.config = { account: "account-only-id", channelId: "existing-channel" };
  const markup = renderToStaticMarkup(React.createElement(ConfigForm, {
    nodeId: node.id, descriptor: descriptorOf(node.flowType)!, value: node.config, bridge: {} as never, connectedPorts: [], apply: async () => {},
  }));
  assert.match(markup, /Select account/);
  assert.match(markup, /Manage accounts/);
  assert.match(markup, /Loading options/);
  assert.match(markup, /existing-channel/);
  assert.doesNotMatch(markup, /type="password"/);
  assert.deepEqual(node.config, { account: "account-only-id", channelId: "existing-channel" });
});

test("external trigger cards show durable backlog, gap and sample controls without private webhook data", async (t) => {
  jsx(t);
  const manifest = parsePackManifest(JSON.parse(await readFile(new URL("./fixtures/packs/demo.feed-trigger/pack.json", import.meta.url), "utf8")));
  t.after(registerPackManifest(manifest));
  const node = newFlowNode("demo.feed-trigger/new-item", 0, 0); node.trigger = { enabled: true };
  const snapshot: FlowspaceSnapshot = { document: { ...emptyDocument(), nodes: [node] }, runs: [], live: [], pendingItems: [], triggers: [
    { id: node.id, hits: 1, missed: 0, queuedCount: 3, gap: true, pausedReason: "cooldown", samplePreview: {
      id: "sample", sourceNodeId: node.id, title: "Sample", kind: "text", text: "Example item", capturedAt: 1,
    } },
  ] };
  assert.equal(viewOf(node.flowType).Full, ExternalTriggerFull);
  const props = { node, snapshot, doc: snapshot.document, bridge: {} as never };
  assert.match(renderToStaticMarkup(React.createElement(ExternalTriggerCompact, props)), /Possible gap/);
  const markup = renderToStaticMarkup(React.createElement(ExternalTriggerFull, props));
  assert.match(markup, /3 queued/);
  assert.match(markup, /Fetch sample/);
  assert.match(markup, /Drain and start/);
  assert.match(markup, /Skip all/);
  assert.match(markup, /Example item/);
  assert.doesNotMatch(markup, /webhooks\//);
});
