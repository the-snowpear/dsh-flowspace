import type { JsonObject, JsonValue } from "../../types.ts";

export const OUTER_WIDGET_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; frame-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none';";
export const INNER_WIDGET_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; worker-src 'none';";
export const widgetThemeKeys = ["--surface", "--surface-2", "--text", "--text-2", "--text-3", "--border", "--accent", "--accent-soft", "--red", "--green", "--amber", "--font-ui", "--font-mono"] as const;
export interface WidgetInit { config: JsonObject; summary: string; widgetData?: JsonValue; theme: Record<string, string>; }
export function widgetInit(config: JsonObject, summary: string, widgetData?: JsonValue, theme: Record<string, string> = {}): WidgetInit {
  return { config: structuredClone(config), summary, ...(widgetData === undefined ? {} : { widgetData: structuredClone(widgetData) }),
    theme: Object.fromEntries(widgetThemeKeys.flatMap(key => theme[key] === undefined ? [] : [[key, theme[key]]])) };
}
export type WidgetRequest = { jsonrpc: "2.0"; id?: string | number; method: "config.patch" | "action.invoke" | "ui.resize" | "widget.ready"; params?: JsonObject };
export function widgetRequest(data: unknown): WidgetRequest | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  const message = data as Record<string, unknown>;
  if (message.jsonrpc !== "2.0" || !["config.patch", "action.invoke", "ui.resize", "widget.ready"].includes(String(message.method))) return;
  if (message.id !== undefined && typeof message.id !== "number" && typeof message.id !== "string") return;
  if (message.params !== undefined && (!message.params || typeof message.params !== "object" || Array.isArray(message.params))) return;
  return { jsonrpc: "2.0", ...(message.id === undefined ? {} : { id: message.id as string | number }),
    method: message.method as WidgetRequest["method"], ...(message.params === undefined ? {} : { params: message.params as JsonObject }) };
}

/** Both the shell and the widget have opaque origins. Only this shell can relay to the Host. */
function widgetShell(innerDocument: string) {
  const pending = new Set<string | number>();
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.referrerPolicy = "no-referrer";
  frame.title = "Widget content";
  frame.style.cssText = "border:0;width:100%;height:100%;display:block";
  window.addEventListener("message", event => {
    const message = event.data;
    if (!message || typeof message !== "object" || message.jsonrpc !== "2.0") return;
    if (event.source === window.parent) {
      if (message.method === "widget.init" || (message.method === undefined && pending.has(message.id))) {
        if (message.id !== undefined) pending.delete(message.id);
        frame.contentWindow?.postMessage(message, "*");
      }
      return;
    }
    if (event.source !== frame.contentWindow || !["config.patch", "action.invoke", "ui.resize"].includes(message.method)) return;
    if (message.id !== undefined && typeof message.id !== "string" && typeof message.id !== "number") return;
    if (message.id !== undefined) { if (pending.has(message.id)) return; pending.add(message.id); }
    window.parent.postMessage({ jsonrpc: "2.0", ...(message.id === undefined ? {} : { id: message.id }), method: message.method, params: message.params }, "*");
  });
  frame.addEventListener("load", () => window.parent.postMessage({ jsonrpc: "2.0", method: "widget.ready" }, "*"));
  frame.srcdoc = innerDocument;
  document.body.append(frame);
}
function themeReceiver(keys: string[]) {
  window.addEventListener("message", event => {
    if (event.source !== window.parent || event.data?.method !== "widget.init") return;
    const theme = event.data.params?.theme;
    if (!theme || typeof theme !== "object") return;
    for (const key of keys) if (typeof theme[key] === "string") document.documentElement.style.setProperty(key, theme[key]);
  });
}
const inlineJson = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
export function sandboxWidgetDocument(html: string): string {
  const inner = '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + INNER_WIDGET_CSP + '">' +
    '<style>html,body{margin:0;min-height:100%;background:var(--surface,transparent);color:var(--text,inherit);font-family:var(--font-ui,sans-serif)}*{box-sizing:border-box}</style>' +
    '<script>(' + themeReceiver.toString() + ')(' + inlineJson(widgetThemeKeys) + ')</script></head><body>' + html + '</body></html>';
  return '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + OUTER_WIDGET_CSP + '">' +
    '<style>html,body{margin:0;width:100%;height:100%;overflow:hidden}</style></head><body><script>(' + widgetShell.toString() + ')(' + inlineJson(inner) + ')</script></body></html>';
}
