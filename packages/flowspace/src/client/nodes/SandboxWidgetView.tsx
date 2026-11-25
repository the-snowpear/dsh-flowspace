import { useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { descriptorOf } from "../../core/nodes/registry.ts";
import { localizedText } from "../../core/nodes/portTemplates.ts";
import type { JsonObject, JsonValue } from "../../types.ts";
import { widgetOf, catalogVersion } from "../catalog.ts";
import { getLanguage, t } from "../i18n.ts";
import { Icon } from "../icons.tsx";
import { CanvasWidgetContext } from "./widgetContext.ts";
import { sandboxWidgetDocument, widgetInit, widgetRequest, widgetThemeKeys } from "./widgetProtocol.ts";
import { widgetPool } from "./widgetPool.ts";
import type { NodeViewProps } from "./types.ts";

export function SandboxWidgetView(props: NodeViewProps & { surface?: "card" | "inspector"; applyConfig?: (patch: JsonObject) => Promise<JsonObject> }) {
  const { node, run, bridge, surface = "card" } = props;
  const asset = widgetOf(node.flowType, surface);
  const context = useContext(CanvasWidgetContext);
  const id = useId();
  const host = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const active = useSyncExternalStore(widgetPool.subscribe, () => widgetPool.has(id), () => false);
  const [focused, setFocused] = useState(false);
  const [mount, remount] = useState(0);
  const [height, setHeight] = useState(asset?.defaultHeight ?? 160);
  const [error, setError] = useState("");
  const [actionSummary, setActionSummary] = useState<string>();
  const [data, setData] = useState<JsonValue>();
  const [themeRevision, setThemeRevision] = useState(0);
  const latest = run?.steps.findLast(step => step.nodeId === node.id);
  const serial = useRef(Promise.resolve());
  const ready = useRef(false);
  const current = useRef({ node, asset, apply: props.applyConfig, context, bridge });
  current.current = { node, asset, apply: props.applyConfig, context, bridge };
  useEffect(() => {
    if (asset) setHeight(value => Math.max(asset.minHeight ?? 80, Math.min(asset.maxHeight ?? 480, value)));
  }, [asset?.minHeight, asset?.maxHeight]);
  const document = useMemo(() => asset ? sandboxWidgetDocument(asset.html) : "", [asset?.html, catalogVersion]);
  const theme = () => {
    const root = host.current?.closest(".fs-root");
    if (!root) return {};
    const style = getComputedStyle(root);
    return Object.fromEntries(widgetThemeKeys.map(key => [key, style.getPropertyValue(key).trim()]));
  };
  const init = () => frame.current?.contentWindow?.postMessage({ jsonrpc: "2.0", method: "widget.init",
    params: widgetInit(node.config ?? {}, actionSummary ?? latest?.output ?? "", data, theme()) }, "*");
  const initRef = useRef(init); initRef.current = init;
  useEffect(() => {
    const element = host.current;
    if (!element || !asset) return;
    const observe = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) widgetPool.claim(id);
      else { widgetPool.release(id); setFocused(false); }
    });
    observe.observe(element);
    return () => { observe.disconnect(); widgetPool.release(id); };
  }, [id, !!asset]);
  useEffect(() => {
    const root = host.current?.closest(".fs-root"); if (!root) return;
    const observer = new MutationObserver(() => setThemeRevision(value => value + 1));
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme", "class"] });
    return () => observer.disconnect();
  }, []);
  useEffect(() => { if (ready.current && active) init(); }, [active, node.config, latest?.output, actionSummary, data, themeRevision]);
  useEffect(() => { ready.current = false; setError(""); }, [document, mount, active]);
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow) return;
      const request = widgetRequest(event.data); if (!request) return;
      if (request.method === "widget.ready") { ready.current = true; initRef.current(); return; }
      const reply = (result?: unknown, failure?: unknown) => {
        if (request.id === undefined || event.source !== frame.current?.contentWindow) return;
        frame.current?.contentWindow?.postMessage({ jsonrpc: "2.0", id: request.id, ...(failure ? {
          error: { code: -32000, message: failure instanceof Error ? failure.message : String(failure) },
        } : { result: result ?? null }) }, "*");
      };
      serial.current = serial.current.then(async () => {
        if (event.source !== frame.current?.contentWindow) return;
        const { node, asset, context, apply, bridge } = current.current;
        if (!asset) return;
        const patch = async (changes: JsonObject) => {
          if (context) return context.applyConfig(node.id, changes);
          if (apply) return apply(changes);
          throw new Error(t("widget_read_only"));
        };
        const params = request.params ?? {};
        if (request.method === "config.patch") { const config = await patch(params); reply({ config }); return; }
        if (request.method === "ui.resize") {
          if (typeof params.height !== "number" || !Number.isFinite(params.height)) throw new Error(t("widget_invalid_height"));
          const min = asset.minHeight ?? 80, max = asset.maxHeight ?? 480;
          const next = Math.round(Math.min(max, Math.max(min, params.height))); setHeight(next); reply({ height: next }); return;
        }
        if (request.method === "action.invoke") {
          const action = descriptorOf(node.flowType)?.manifest?.actions?.find(action => action.id === params.actionId);
          if (!action) throw new Error(t("widget_unknown_action"));
          if (action.confirm && !window.confirm(localizedText(action.confirm, getLanguage()))) { reply({ cancelled: true }); return; }
          const result = await bridge.nodeAction({ nodeId: node.id, actionId: action.id, ...(params.payload === undefined ? {} : { payload: params.payload }) });
          if (result.configPatch) await patch(result.configPatch);
          if (result.summary !== undefined) setActionSummary(result.summary);
          if (result.data !== undefined) setData(result.data);
          reply(result);
        }
      }).catch(cause => { setError(cause instanceof Error ? cause.message : String(cause)); reply(undefined, cause); });
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, []);
  useEffect(() => {
    if (!focused) return;
    const leave = (event: Event) => { if (!host.current?.contains(event.target as Node)) setFocused(false); };
    globalThis.document.addEventListener("pointerdown", leave, true);
    globalThis.document.addEventListener("focusin", leave, true);
    return () => { globalThis.document.removeEventListener("pointerdown", leave, true); globalThis.document.removeEventListener("focusin", leave, true); };
  }, [focused]);
  if (!asset) return null;
  const activate = () => { widgetPool.claim(id); setFocused(true); };
  return <div className={"fs-sandbox-widget" + (focused ? " is-focused" : "")} ref={host} data-widget-node={node.id}
    onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); setFocused(false); } }}>
    <div className="fs-widget-toolbar"><span>{t("widget_title")}</span><div>
      {focused && <button className="text-button" type="button" onClick={() => setFocused(false)}>{t("widget_done")}</button>}
      <button className="icon-button" type="button" aria-label={t("widget_reload")} title={t("widget_reload")}
        onClick={() => { widgetPool.claim(id); remount(value => value + 1); }}><Icon name="refresh" /></button>
    </div></div>
    <div className="fs-widget-frame" style={{ height }}>
      {active ? <iframe key={mount} ref={frame} title={node.title + " · " + t("widget_title")}
        sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={document} />
        : <button className="fs-widget-idle" type="button" onClick={activate}><Icon name="card" />{t("widget_activate")}</button>}
      {active && !focused && <button className="fs-widget-cover" type="button" aria-label={t("widget_activate")}
        onClick={event => { event.stopPropagation(); activate(); }}><span>{t("widget_activate")}</span></button>}
    </div>
    {error && <p className="fs-slot-error" role="status">{error}</p>}
  </div>;
}
