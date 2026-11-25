import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { widgetAttackNames, widgetAttack, bridgeFixture, loopFixture } from "../packages/flowspace/test/fixtures/widgets/security-attacks.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
// Exercise the same minified ES2022 serialization shape as the production client bundle.
const compiled = await build({ entryPoints: [join(root, "packages/flowspace/src/client/nodes/widgetProtocol.ts")],
  bundle: true, format: "esm", platform: "browser", target: "es2022", minify: true, write: false, logLevel: "silent" });
const { sandboxWidgetDocument, widgetInit } = await import("data:text/javascript;base64," + Buffer.from(compiled.outputFiles[0].text).toString("base64"));
const output = resolve(process.env.FLOWSPACE_WIDGET_REPORT_DIR || join(root, "output/playwright", "widget-security-" + Date.now()));
const modulePath = process.env.FLOWSPACE_PLAYWRIGHT;
const { chromium } = await import(modulePath && /^[a-zA-Z]:[\\/]/.test(modulePath) ? pathToFileURL(modulePath).href : modulePath || "playwright");
const windowsChrome = join(process.env.ProgramFiles || "C:/Program Files", "Google/Chrome/Application/chrome.exe");
const executablePath = process.env.FLOWSPACE_BROWSER || (existsSync(windowsChrome) ? windowsChrome : undefined);
const requests = [];
const server = createServer((request, response) => {
  requests.push(request.url || "/");
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  if (request.url?.startsWith("/parent/")) response.end('<!doctype html><html><body><button id="zoom">Zoom canvas</button><main id="canvas"></main><script>window.heartbeat=0;window.zoom=1;setInterval(()=>window.heartbeat++,20);document.querySelector("#zoom").onclick=()=>{window.zoom+=.1;document.querySelector("#canvas").style.transform="scale("+window.zoom+")"}</script></body></html>');
  else response.end("Unexpected widget request reached the HTTP sink");
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;
const browser = await chromium.launch({ executablePath, headless: process.env.FLOWSPACE_HEADED !== "1" });
const report = { browser: browser.version(), shell: "sandboxWidgetDocument", vectors: {}, bridge: {}, responsiveness: {}, networkRequests: [] };
await mkdir(output, { recursive: true });

async function openFixture(name, html) {
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
  const violations = [];
  page.on("console", message => { if (/Content Security Policy|Blocked opening|Unsafe attempt/i.test(message.text())) violations.push(message.text()); });
  page.on("popup", popup => { report.unexpectedPopups = (report.unexpectedPopups || 0) + 1; void popup.close(); });
  await page.goto(origin + "/parent/" + name, { waitUntil: "domcontentloaded" });
  const initial = widgetInit({ threshold: 0.7, ownNodeField: "visible" }, "Only this node's summary", { count: 2 }, {
    "--surface": "#eef2f8", "--text": "#172033", "--secret": "must-not-pass",
  });
  // The Host must identify the shell WindowProxy. Inner direct messages never get bridge privileges.
  await page.evaluate(({ shell, initial }) => {
    window.widgetHarness = { events: [], accepted: [], rejectedDirect: [], ready: 0 };
    const frame = window.widgetFrame = document.createElement("iframe");
    frame.sandbox = "allow-scripts";
    frame.referrerPolicy = "no-referrer";
    frame.title = "Security widget";
    frame.style.cssText = "width:700px;height:400px;border:1px solid #a0a8ba";
    addEventListener("message", event => {
      const message = event.data;
      if (message?.harness === "flowspace-widget-security") window.widgetHarness.events.push(message);
      if (!message || message.jsonrpc !== "2.0") return;
      if (event.source !== frame.contentWindow) { window.widgetHarness.rejectedDirect.push(message); return; }
      if (message.method === "widget.ready") {
        window.widgetHarness.ready++;
        frame.contentWindow.postMessage({ jsonrpc: "2.0", method: "widget.init", params: initial }, "*");
      } else if (["config.patch", "action.invoke", "ui.resize"].includes(message.method)) {
        window.widgetHarness.accepted.push(message);
        if (message.id !== undefined) frame.contentWindow.postMessage({ jsonrpc: "2.0", id: message.id, result: { ok: true } }, "*");
      }
    });
    frame.srcdoc = shell;
    document.querySelector("#canvas").append(frame);
  }, { shell: sandboxWidgetDocument(html), initial });
  return { page, violations, initial };
}

try {
  for (const name of widgetAttackNames) {
    const { page, violations } = await openFixture(name, widgetAttack(name, origin));
    try {
      await page.waitForFunction(name => window.widgetHarness.events.some(event => event.event === "attempted" && event.vector === name), name, { timeout: 5000 });
      if (name === "grandchild") await page.waitForFunction(() => window.widgetHarness.events.some(event => event.event === "grandchild-ready"), null, { timeout: 5000 });
      await page.waitForTimeout(350);
      assert.equal(page.url(), origin + "/parent/" + name, name + " changed the Host navigation");
      assert.equal(requests.some(path => path.startsWith("/leak/")), false, name + " reached the external HTTP sink");
      assert.equal(report.unexpectedPopups || 0, 0, "widget opened a popup");
      report.vectors[name] = { attempted: true, blocked: true, violations: violations.length };
    } finally { await page.close(); }
  }

  const bridge = await openFixture("bridge", bridgeFixture());
  try {
    await bridge.page.waitForFunction(() => window.widgetHarness.events.some(event => event.event === "init") && window.widgetHarness.accepted.length === 3);
    const state = await bridge.page.evaluate(() => window.widgetHarness);
    const received = state.events.find(event => event.event === "init").params;
    assert.deepEqual(Object.keys(received).sort(), ["config", "summary", "theme", "widgetData"]);
    assert.deepEqual(received, bridge.initial);
    assert.equal("--secret" in received.theme, false);
    assert.deepEqual(state.accepted.map(message => message.method).sort(), ["action.invoke", "config.patch", "ui.resize"]);
    assert.equal(state.accepted.some(message => message.id === "forbidden" || message.id === "forged-top"), false);
    assert.ok(state.rejectedDirect.some(message => message.id === "forged-top"));
    await bridge.page.waitForFunction(() => window.widgetHarness.events.some(event => event.event === "data-image-loaded"));
    report.bridge = { ownNodeOnly: true, themeAllowlist: true, permittedMethods: 3, forgedInnerIgnored: true, dataImagesWork: true };
    await bridge.page.screenshot({ path: join(output, "widget-bridge.png") });
  } finally { await bridge.page.close(); }

  const loop = await openFixture("loop", loopFixture());
  try {
    await loop.page.waitForFunction(() => window.widgetHarness.events.some(event => event.event === "loop-armed"));
    await loop.page.waitForTimeout(600);
    const inner = loop.page.frames().at(-1);
    const guest = await Promise.race([
      inner.evaluate(() => true).then(() => "responsive").catch(() => "closed"),
      new Promise(resolve => setTimeout(() => resolve("blocked"), 800)),
    ]);
    assert.equal(guest, "blocked", "The infinite-loop fixture did not reach its loop");
    const heartbeat = await loop.page.evaluate(() => window.heartbeat);
    await loop.page.getByRole("button", { name: "Zoom canvas" }).click({ timeout: 1500 });
    await loop.page.waitForTimeout(80);
    const host = await Promise.race([
      loop.page.evaluate(() => ({ heartbeat: window.heartbeat, zoom: window.zoom })).catch(() => null),
      new Promise(resolve => setTimeout(() => resolve(null), 1500)),
    ]);
    assert.ok(host && host.heartbeat > heartbeat && host.zoom > 1, "A looping widget froze the parent canvas");
    await loop.page.evaluate(() => window.widgetFrame.remove());
    await loop.page.getByRole("button", { name: "Zoom canvas" }).click({ timeout: 1500 });
    report.responsiveness = { guestLoopConfirmed: true, hostHeartbeat: true, zoomClickable: true, removableFromHost: true };
  } finally { await loop.page.close({ runBeforeUnload: false }); }

  report.networkRequests = requests;
  assert.equal(requests.some(path => path.startsWith("/leak/")), false);
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ok: true, report: join(output, "report.json"), ...report }, null, 2));
} catch (error) {
  await writeFile(join(output, "report.json"), JSON.stringify({ ...report, networkRequests: requests, error: String(error) }, null, 2));
  throw error;
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
