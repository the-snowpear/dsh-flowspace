import { ConnectionsSurface } from "./ConnectionsSurface.tsx";
import { CreatePackDialog } from "./CreatePackDialog.tsx";
import type { WorkspaceBrief } from "../../types.ts";
import { useCallback, useEffect, useState } from "react";
import type { CatalogResponse, PackSummary } from "../../sdk/index.ts";
import { localizedText } from "../../core/nodes/portTemplates.ts";
import type { CanvasBridge } from "../bridge.ts";
import { CanvasDialog } from "../CanvasDialog.tsx";
import { getLanguage, t, tFor } from "../i18n.ts";
import { unsupportedContributions } from "../../core/nodes/catalog.ts";
import { Icon } from "../icons.tsx";

export function packPermissionRows(pack: PackSummary): Array<{ label: string; value: string }> {
  const permissions = pack.permissions;
  const rows = [{ label: t("packs_runtime"), value: t("packs_runtime_" + pack.runtime) }];
  if (permissions.hosts?.length) rows.push({ label: t("packs_hosts"), value: permissions.hosts.join(", ") });
  if (permissions.connections?.length) rows.push({ label: t("packs_connections"), value: permissions.connections.map(key => {
    const declaration = pack.connections?.[key];
    return key + (declaration?.hosts?.length ? " · " + declaration.hosts.join(", ") : declaration?.allowUserBaseUrl ? " · " + t("packs_bound_account") : "");
  }).join("\n") });
  if (permissions.llm) rows.push({ label: t("packs_models"), value: t("packs_model_access") });
  if (permissions.vars && permissions.vars !== "none") rows.push({ label: t("packs_variables"), value: t("packs_access_" + permissions.vars) });
  if (permissions.files && permissions.files !== "none") rows.push({ label: t("packs_files"), value: t("packs_files_" + permissions.files) });
  if (permissions.webhook) rows.push({ label: t("packs_webhook"), value: t("packs_webhook_access") });
  return rows;
}

export function PackPermissions({ pack }: { pack: PackSummary }) {
  return <div className="fs-pack-permissions">
    <h3>{t("packs_permissions")}</h3>
    <dl>{packPermissionRows(pack).map(row => <div key={row.label}><dt>{row.label}</dt><dd>{row.value}</dd></div>)}</dl>
    {pack.runtime !== "sandbox" && <p className="fs-pack-runtime-note">{t("packs_native_runtime")}</p>}
  </div>;
}


export function ProcessPackControls({ pack, pending, setOutputTrust, reset }: {
  pack: PackSummary; pending: boolean; setOutputTrust: (trusted: boolean) => void; reset: () => void;
}) {
  if (pack.runtime === "sandbox") return null;
  const preparing = pack.runtimeStatus === "preparing";
  const trusted = pack.trustState === "trusted" || pack.trustState === "circuit_open";
  const recoverable = pack.trustState === "circuit_open" || pack.runtimeStatus === "error";
  return <section className="fs-process-pack">
    {pack.runtimeStatus && <div className="fs-process-status" role="status"><span className={"is-" + pack.runtimeStatus}>
      {t(preparing && pack.runtime === "python" ? "packs_python_preparing" : "packs_runtime_status_" + pack.runtimeStatus)}</span>
      {pack.runtimeDetail && <p>{pack.runtimeDetail}</p>}
    </div>}
    {recoverable && <div className="fs-process-recover"><p>{t("packs_process_recover_hint")}</p>
      <button className="button-quiet" type="button" disabled={pending || preparing} onClick={reset}><Icon name="refresh" />{t("packs_process_reset")}</button>
    </div>}
    <label className="switch-row"><span>{t("packs_trust_output")}</span><button type="button" role="switch" className="switch"
      aria-label={t("packs_trust_output")} aria-checked={!!pack.trustedOutput} disabled={pending || !trusted || preparing}
      onClick={() => setOutputTrust(!pack.trustedOutput)} /></label>
    <p className="fs-process-trust-hint">{t("packs_trust_output_hint")}</p>
  </section>;
}

/** An unset review choice follows the Host, including dev-mode changes made while this drawer stays open. */
export function packDevelopmentMode(pack: Pick<PackSummary, "devMode" | "suggestDevMode"> | undefined, reviewChoice?: boolean): boolean {
  return reviewChoice ?? pack?.suggestDevMode ?? pack?.devMode ?? false;
}

export function PacksSurface({ bridge, catalogRevision, workspaces, activePath, onClose }: {
  bridge: CanvasBridge;
  workspaces: WorkspaceBrief[];
  activePath?: string;
  catalogRevision?: number;
  onClose: () => void;
}) {
  const [catalog, setCatalog] = useState<CatalogResponse>();
  const [selected, setSelected] = useState<string>();
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState<string>();
  const [error, setError] = useState("");
  const [devChoice, setDevChoice] = useState<boolean>();
  const [notice, setNotice] = useState("");
  const [connectionsOpen, setConnectionsOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const load = useCallback(async () => {
    const next = await bridge.catalog();
    setCatalog(current => current && current.catalogRevision > next.catalogRevision ? current : next);
    return next;
  }, [bridge]);
  useEffect(() => {
    let active = true;
    void bridge.catalog().then(value => { if (active) setCatalog(value); }, failure => {
      if (active) setError(failure instanceof Error ? failure.message : String(failure));
    });
    return () => { active = false; };
  }, [bridge, catalogRevision]);
  const packs = catalog?.packs ?? [];
  const match = query.trim().toLowerCase();
  const visible = packs.filter(pack => [pack.id, localizedText(pack.title, getLanguage()), pack.description && localizedText(pack.description, getLanguage())]
    .filter(Boolean).join(" ").toLowerCase().includes(match));
  const pack = packs.find(pack => pack.id === selected);
  const choose = (id: string) => {
    setSelected(id); setDevChoice(undefined); setError(""); setNotice("");
  };
  const perform = async (name: string, work: () => Promise<unknown>) => {
    setPending(name); setError(""); setNotice("");
    try { await work(); await load(); setNotice(t("packs_action_done")); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setPending(undefined); }
  };
  const needsTrust = pack && ["untrusted", "modified"].includes(pack.trustState);
  const enabled = pack?.trustState === "trusted";
  const reviewedDevMode = packDevelopmentMode(pack, devChoice);
  const nodes = pack ? catalog?.nodes.filter(node => node.flowType.startsWith(pack.id + "/")) ?? [] : [];
  return <CanvasDialog title={t("packs_title")} description={t("packs_description")} className="fs-packs-drawer" onClose={onClose}>
    <div className="fs-packs-surface">
      <div className="fs-packs-toolbar">
        <label className="fs-pack-search"><Icon name="search" /><input className="text-field" placeholder={t("packs_search")}
          aria-label={t("packs_search")} value={query} onChange={event => setQuery(event.target.value)} /></label>
        <button type="button" className="button button-primary" onClick={() => setCreating(true)}>{t("packs_create")}</button>
        <button type="button" className="button-quiet" disabled={!!pending} onClick={() => void perform("reload", async () => {
          setCatalog(await bridge.reloadPacks());
        })}><Icon name="refresh" />{t(pending === "reload" ? "packs_reloading" : "packs_reload")}</button>
      </div>
      {creating && <CreatePackDialog workspaces={workspaces} activePath={activePath} onClose={() => setCreating(false)} create={async request => {
        await bridge.createPack(request); await load(); setQuery(""); choose(request.id);
      }} />}
      {error && <p className="fs-pack-error" role="alert">{error}</p>}
      {notice && <p className="fs-pack-notice" role="status">{notice}</p>}
      {!catalog ? <p className="fs-packs-empty" role="status">{t("packs_loading")}</p>
        : !packs.length ? <div className="fs-packs-empty"><Icon name="box" /><h3>{t("packs_empty")}</h3><p>{t("packs_empty_hint")}</p></div>
          : <div className="fs-packs-list" aria-label={t("packs_title")}>{visible.map(item => <button type="button" key={item.id}
            className={"fs-pack-row" + (pack?.id === item.id ? " is-selected" : "")} aria-expanded={pack?.id === item.id} onClick={() => choose(item.id)}>
            <span className="fs-pack-symbol"><Icon name={item.runtime === "sandbox" ? "box" : "term"} /></span>
            <span className="fs-pack-row-copy"><strong>{localizedText(item.title, getLanguage())}</strong><small>{item.id} · {item.version}</small></span>
            <span className={"fs-pack-state is-" + item.trustState}><i />{t("packs_state_" + item.trustState)}</span>
            <Icon name="chev" />
          </button>)}</div>}
      {!!packs.length && !visible.length && <p className="fs-packs-empty">{t("noSearchResults")}</p>}
      {pack && <section className="fs-pack-detail" aria-label={localizedText(pack.title, getLanguage())}>
        <header><div><span className="eyebrow">{t(pack.location === "workspace" ? "packs_workspace" : "packs_user")}</span>
          <h2>{localizedText(pack.title, getLanguage())}</h2></div><code>{pack.version}</code></header>
        {pack.description && <p className="fs-pack-description">{localizedText(pack.description, getLanguage())}</p>}
        {pack.directory && <div className="fs-pack-directory"><Icon name="file" /><code>{pack.directory}</code></div>}
        {pack.error && <p className="fs-pack-error" role="status">{pack.error}</p>}
        {!!pack.warnings?.length && <ul className="fs-pack-warnings" aria-label={t("packs_warnings")}>{pack.warnings.map(warning => {
          const key = unsupportedContributions.find(key => warning === tFor("en", "packs_ignored", { field: "contributes." + key }));
          return <li key={warning}>{key ? t("packs_ignored", { field: "contributes." + key }) : warning}</li>;
        })}</ul>}
        {pack.trustState === "modified" && <p className="fs-pack-review-note">{t("packs_review_changed")}</p>}
        <PackPermissions pack={pack} />
        <ProcessPackControls pack={pack} pending={!!pending}
          setOutputTrust={trusted => void perform("output-trust", () => bridge.setPackOutputTrust({ packId: pack.id, trusted }))}
          reset={() => void perform("reset", () => bridge.resetPack({ packId: pack.id }))} />
        {!!Object.keys(pack.connections ?? {}).length && <button className="button-quiet" type="button" onClick={() => setConnectionsOpen(true)}>{t("connection_manage")}</button>}
        {connectionsOpen && pack.connections && <ConnectionsSurface bridge={bridge} packId={pack.id} declarations={pack.connections} onClose={() => setConnectionsOpen(false)} />}
        {!!nodes.length && <div className="fs-pack-nodes"><h3>{t("packs_nodes", { count: nodes.length })}</h3>
          <ul>{nodes.map(node => <li key={node.flowType}><Icon name={node.icon} /><span>{localizedText(node.title, getLanguage())}</span></li>)}</ul></div>}
        <div className="fs-pack-dev">
          <label className="switch-row"><span>{t("packs_dev_mode")}</span><button type="button" role="switch" className="switch"
            aria-label={t("packs_dev_mode")} aria-checked={needsTrust ? reviewedDevMode : pack.devMode} disabled={!!pending || (!enabled && !needsTrust)}
            onClick={() => needsTrust ? setDevChoice(!reviewedDevMode) : void perform("dev", () => bridge.setPackDevMode({ packId: pack.id, devMode: !pack.devMode }))} /></label>
          <p>{t("packs_dev_hint")}</p>
        </div>
        <div className="fs-pack-actions">
          {needsTrust ? <button className="button button-primary" type="button" disabled={!!pending}
            onClick={() => void perform("trust", async () => {
              await bridge.trustPack({ packId: pack.id, devMode: reviewedDevMode });
              setDevChoice(undefined);
            })}>
            <Icon name="check" />{t(pack.trustState === "modified" ? "packs_trust_again" : "packs_trust_enable")}</button>
            : enabled ? <button className="button-quiet" type="button" disabled={!!pending}
                onClick={() => void perform("disable", () => bridge.setPackEnabled({ packId: pack.id, enabled: false }))}>{t("packs_disable")}</button>
              : pack.trustState === "disabled" ? <button className="button button-primary" type="button" disabled={!!pending}
                  onClick={() => void perform("enable", () => bridge.setPackEnabled({ packId: pack.id, enabled: true }))}>{t("packs_enable")}</button> : null}
          <span>{t("packs_state_" + pack.trustState)}</span>
        </div>
      </section>}
      {!pack && !!packs.length && <p className="fs-pack-select-hint">{t("packs_select_hint")}</p>}
    </div>
  </CanvasDialog>;
}
