import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import { parsePackManifest } from "../src/core/nodes/catalog.ts";
import { ClientCatalog, widgetOf } from "../src/client/catalog.ts";
import { sandboxWidgetDocument, INNER_WIDGET_CSP, OUTER_WIDGET_CSP, widgetInit, widgetRequest } from "../src/client/nodes/widgetProtocol.ts";
import { WidgetPool } from "../src/client/nodes/widgetPool.ts";
import type { CatalogResponse } from "../src/sdk/index.ts";

test("widget document uses two opaque script-only frames and embeds author HTML without closing the shell script", () => {
  const html = '<h1>Widget</h1><script>parent.postMessage({method:"bad"},"*");</script><img src="https://bad.example/x">';
  const shell = sandboxWidgetDocument(html);
  assert.equal((shell.match(/<script>/g) ?? []).length, 1);
  assert.equal((shell.match(/<\/script>/g) ?? []).length, 1);
  assert.match(shell, /setAttribute\("sandbox",\s*"allow-scripts"\)/);
  assert.doesNotMatch(shell, /allow-same-origin|allow-popups|allow-top-navigation/);
  assert.match(OUTER_WIDGET_CSP, /frame-src 'none'/);
  assert.match(OUTER_WIDGET_CSP, /img-src data: blob:/);
  assert.match(INNER_WIDGET_CSP, /connect-src 'none'/);
  assert.match(INNER_WIDGET_CSP, /worker-src 'none'/);
  assert.doesNotMatch(INNER_WIDGET_CSP, /script-src[^;]*blob:/);
  assert.match(shell, /\\u003cscript>/);
});

test("the actual shell relay accepts only its parent and direct inner window with approved method names", () => {
  const listeners = new Map<string, (event: any) => void>(), childListeners = new Map<string, () => void>();
  const parentMessages: unknown[] = [], childMessages: unknown[] = [];
  const parent = { postMessage: (message: unknown) => parentMessages.push(message) };
  const child = { postMessage: (message: unknown) => childMessages.push(message) };
  const frame = { setAttribute() {}, style: { cssText: "" }, contentWindow: child, addEventListener: (name: string, fn: () => void) => childListeners.set(name, fn), srcdoc: "" };
  const window = { parent, addEventListener: (name: string, fn: (event: any) => void) => listeners.set(name, fn) };
  const document = { createElement: () => frame, body: { append() {} } };
  const shell = sandboxWidgetDocument('<div id="test">Author content</div>');
  const script = shell.match(/<script>([\s\S]*)<\/script>/)![1];
  vm.runInNewContext(script, { window, document });
  assert.match(frame.srcdoc, /Author content/);
  assert.ok(frame.srcdoc.indexOf("Content-Security-Policy") < frame.srcdoc.indexOf("Author content"));
  childListeners.get("load")!();
  assert.equal((parentMessages[0] as any).method, "widget.ready");
  const receive = listeners.get("message")!;
  receive({ source: {}, data: { jsonrpc: "2.0", id: 1, method: "config.patch", params: { threshold: .5 } } });
  receive({ source: child, data: { jsonrpc: "2.0", id: 2, method: "credentials.read" } });
  assert.equal(parentMessages.length, 1);
  receive({ source: child, data: { jsonrpc: "2.0", id: 3, method: "config.patch", params: { threshold: .5 }, nodeId: "forged" } });
  assert.equal(parentMessages.length, 2);
  assert.equal(Object.hasOwn(parentMessages[1] as object, "nodeId"), false);
  receive({ source: parent, data: { jsonrpc: "2.0", method: "widget.init", params: { config: {} } } });
  receive({ source: parent, data: { jsonrpc: "2.0", id: 3, result: { ok: true } } });
  receive({ source: parent, data: { jsonrpc: "2.0", id: 77, result: "unknown response" } });
  assert.equal(childMessages.length, 2);
});

test("widget init contains only node data and an explicit theme allowlist", () => {
  const config = { threshold: .8 }, data = { count: 2 };
  const init = widgetInit(config, "Two rows", data, { "--surface": "white", "--secret": "not allowed" });
  assert.deepEqual(Object.keys(init).sort(), ["config", "summary", "theme", "widgetData"]);
  assert.deepEqual(init.theme, { "--surface": "white" });
  config.threshold = 0;
  data.count = 3;
  assert.equal(init.config.threshold, .8);
  assert.deepEqual(init.widgetData, { count: 2 });
  assert.equal(widgetRequest({ jsonrpc: "2.0", method: "node.start" }), undefined);
  assert.equal(widgetRequest({ jsonrpc: "2.0", method: "config.patch", params: [] }), undefined);
  assert.deepEqual(widgetRequest({ jsonrpc: "2.0", method: "ui.resize", id: 1, params: { height: 200 }, secret: "drop" }),
    { jsonrpc: "2.0", method: "ui.resize", id: 1, params: { height: 200 } });
});

test("widget pool has fourteen active shells, evicts least-recently-used and releases on unmount", () => {
  const pool = new WidgetPool(14);
  for (let id = 0; id < 14; id++) pool.claim(String(id));
  assert.equal(pool.size, 14);
  pool.claim("0"); pool.claim("14");
  assert.equal(pool.size, 14);
  assert.equal(pool.has("0"), true);
  assert.equal(pool.has("1"), false);
  pool.release("14");
  assert.equal(pool.size, 13);
  pool.claim("1");
  assert.equal(pool.has("1"), true);
});

test("catalog widgets match their pack and requested surface and are cleared on unload", async () => {
  const manifest = parsePackManifest(JSON.parse(await readFile(new URL("./fixtures/packs/py-csv/pack.json", import.meta.url), "utf8")));
  const response: CatalogResponse = { catalogRevision: 1, packs: [], nodes: manifest.contributes.nodes!, types: manifest.contributes.types!, converters: [],
    widgets: { "py-csv/histogram": { packId: "py-csv", html: "<p>Histogram</p>", surface: "card" } } };
  const client = new ClientCatalog(async () => response);
  try {
    await client.synchronize(1);
    assert.equal(widgetOf("py-csv/filter", "card")?.html, "<p>Histogram</p>");
    assert.equal(widgetOf("py-csv/filter", "inspector"), undefined);
    assert.equal(widgetOf("other/filter", "card"), undefined);
  } finally { client.dispose(); }
  assert.equal(widgetOf("py-csv/filter", "card"), undefined);
});
