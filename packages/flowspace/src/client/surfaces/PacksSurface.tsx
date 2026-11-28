import { ConnectionsSurface } from "./ConnectionsSurface.tsx";
import { CreatePackDialog } from "./CreatePackDialog.tsx";
import type { WorkspaceBrief } from "../../types.ts";
import { useCallback, useEffect, useState } from "react";
import type { CatalogResponse, ManifestNodeDecl, PackSummary } from "../../sdk/index.ts";
import { localizedText } from "../../core/nodes/portTemplates.ts";
import type { CanvasBridge } from "../bridge.ts";
import { getLanguage, t, tFor } from "../i18n.ts";
import { unsupportedContributions } from "../../core/nodes/catalog.ts";
import { Icon } from "../icons.tsx";
import {
  configFieldCount,
  filterPacks,
  nodePortLines,
  packContributions,
  packFilterCounts,
  packFilters,
  selectedPackId,
  type PackFilter,
  type PortLine,
} from "./packsModel.ts";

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

/** An unset review choice follows the Host, including dev-mode changes made while this page stays open. */
export function packDevelopmentMode(pack: Pick<PackSummary, "devMode" | "suggestDevMode"> | undefined, reviewChoice?: boolean): boolean {
  return reviewChoice ?? pack?.suggestDevMode ?? pack?.devMode ?? false;
}

function PortChip({ line }: { line: PortLine }) {
  const repeat = line.repeat?.kind === "each" ? t("packs_port_each", { field: line.repeat.field })
    : line.repeat ? t("packs_port_grow", { min: line.repeat.min, max: line.repeat.max }) : "";
  const hint = [t("packs_role_" + line.role), line.dataType, repeat, line.conditional ? t("packs_port_conditional") : ""].filter(Boolean).join(" · ");
  return <li className={"fs-pack-port is-" + line.role} title={line.id + " · " + hint}>
    <span className="user-content">{line.label}</span><code>{line.dataType}</code>
    {line.repeat && <small>{repeat}</small>}
    {line.conditional && <small>{t("packs_port_conditional")}</small>}
  </li>;
}

function PackNodeCard({ node, canAdd, onAdd }: { node: ManifestNodeDecl; canAdd: boolean; onAdd: () => void }) {
  const locale = getLanguage();
  const { inputs, outputs } = nodePortLines(node, locale);
  const fields = configFieldCount(node);
  return <li className="fs-pack-node">
    <header>
      <span className="fs-pack-node-icon"><Icon name={node.icon} /></span>
      <div>
        <strong className="user-content">{localizedText(node.title, locale)}</strong>
        <code>{node.flowType}</code>
      </div>
      <span className="fs-pack-node-family">{t("packs_family_" + node.family)}</span>
      <button type="button" className="button-quiet" disabled={!canAdd} title={canAdd ? undefined : t("packs_add_needs_trust")} onClick={onAdd}>
        <Icon name="plus" />{t("packs_add_to_canvas")}
      </button>
    </header>
    {node.description && <p className="user-content">{localizedText(node.description, locale)}</p>}
    <div className="fs-pack-node-ports">
      <div><span>{t("packs_node_inputs")}</span>{inputs.length ? <ul>{inputs.map(line => <PortChip key={line.id} line={line} />)}</ul> : <em>{t("packs_node_no_ports")}</em>}</div>
      <div><span>{t("packs_node_outputs")}</span>{outputs.length ? <ul>{outputs.map(line => <PortChip key={line.id} line={line} />)}</ul> : <em>{t("packs_node_no_ports")}</em>}</div>
    </div>
    {fields > 0 && <small className="fs-pack-node-meta">{t("packs_config_fields", { count: fields })}</small>}
  </li>;
}

export function PacksSurface({ bridge, catalogRevision, workspaces, activePath, onReturnCanvas, onAddNode }: {
  bridge: CanvasBridge;
  workspaces: WorkspaceBrief[];
  activePath?: string;
  catalogRevision?: number;
  onReturnCanvas: () => void;
  onAddNode: (flowType: string) => void;
}) {
  const [catalog, setCatalog] = useState<CatalogResponse>();
  const [selected, setSelected] = useState<string>();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<PackFilter>("all");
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
  const locale = getLanguage();
  const packs = catalog?.packs ?? [];
  const counts = packFilterCounts(packs);
  const visible = filterPacks(packs, catalog, query, filter, locale);
  const pack = packs.find(item => item.id === selectedPackId(visible, selected));
  const choose = (id: string) => {
    setSelected(id); setDevChoice(undefined); setError(""); setNotice(""); setConnectionsOpen(false);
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
  const contributions = pack ? packContributions(catalog, pack.id) : undefined;
  const nodeTotal = catalog?.nodes.filter(node => packs.some(item => node.flowType.startsWith(item.id + "/"))).length ?? 0;

  const actions = pack && <div className="fs-pack-actions">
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
  </div>;

  return <div className="fs-surface">
    <div className="surface-page fs-packs-page">
      <header className="surface-page-header fs-packs-header">
        <div>
          <span className="eyebrow">FLOWSPACE · EXTENSIONS</span>
          <h1>{t("packs_title")}</h1>
          <p>{t("packs_description")}</p>
        </div>
        <div className="fs-packs-header-actions">
          <button type="button" className="button" onClick={onReturnCanvas}><Icon name="canvas" />{t("packs_back_canvas")}</button>
          <button type="button" className="button" disabled={!!pending} onClick={() => void perform("reload", async () => {
            setCatalog(await bridge.reloadPacks());
          })}><Icon name="refresh" />{t(pending === "reload" ? "packs_reloading" : "packs_reload")}</button>
          <button type="button" className="button button-primary" onClick={() => setCreating(true)}><Icon name="plus" />{t("packs_create")}</button>
        </div>
      </header>
      {creating && <CreatePackDialog workspaces={workspaces} activePath={activePath} onClose={() => setCreating(false)} create={async request => {
        await bridge.createPack(request); await load(); setQuery(""); setFilter("all"); choose(request.id);
      }} />}

      {catalog && !!packs.length && <div className="fs-packs-toolbar">
        <div className="surface-tabs" role="tablist" aria-label={t("packs_filter")}>
          {packFilters.map(key => <button key={key} type="button" role="tab" aria-selected={filter === key}
            className={filter === key ? "selected" : ""} onClick={() => setFilter(key)}>
            {t("packs_filter_" + key)}<span>{counts[key]}</span>
          </button>)}
        </div>
        <label className="fs-pack-search"><Icon name="search" /><input className="text-field" placeholder={t("packs_search")}
          aria-label={t("packs_search")} value={query} onChange={event => setQuery(event.target.value)} /></label>
        <span className="fs-packs-summary">{t("packs_summary", { packs: packs.length, nodes: nodeTotal })}</span>
      </div>}
      {error && <p className="fs-pack-error" role="alert">{error}</p>}
      {notice && <p className="fs-pack-notice" role="status">{notice}</p>}

      {!catalog ? <p className="fs-packs-empty" role="status">{t("packs_loading")}</p>
        : !packs.length ? <div className="fs-packs-empty"><Icon name="puzzle" /><h3>{t("packs_empty")}</h3><p>{t("packs_empty_hint")}</p></div>
          : <div className="fs-packs-layout">
            <nav className="fs-packs-list" aria-label={t("packs_title")}>
              {visible.map(item => <button type="button" key={item.id}
                className={"fs-pack-row" + (pack?.id === item.id ? " is-selected" : "")} aria-current={pack?.id === item.id} onClick={() => choose(item.id)}>
                <span className="fs-pack-symbol"><Icon name={item.runtime === "sandbox" ? "box" : "term"} /></span>
                <span className="fs-pack-row-copy"><strong>{localizedText(item.title, locale)}</strong>
                  <small>{item.id} · {item.version} · {t("packs_nodes", { count: packContributions(catalog, item.id).nodes.length })}</small></span>
                <span className={"fs-pack-state is-" + item.trustState}><i />{t("packs_state_" + item.trustState)}</span>
              </button>)}
              {!visible.length && <p className="fs-packs-empty">{t("packs_no_match")}</p>}
            </nav>

            {pack && contributions ? <section className="fs-pack-detail" key={pack.id} aria-label={localizedText(pack.title, locale)}>
              <header>
                <div>
                  <span className="eyebrow">{t(pack.location === "workspace" ? "packs_workspace" : "packs_user")}</span>
                  <h2>{localizedText(pack.title, locale)}</h2>
                  <div className="fs-pack-meta">
                    <code>{pack.id}</code><code>{pack.version}</code><span>{t("packs_runtime_" + pack.runtime)}</span>
                    <span className={"fs-pack-state is-" + pack.trustState}><i />{t("packs_state_" + pack.trustState)}</span>
                  </div>
                </div>
                {actions}
              </header>
              {pack.description && <p className="fs-pack-description">{localizedText(pack.description, locale)}</p>}
              {pack.directory && <div className="fs-pack-directory"><Icon name="file" /><code>{pack.directory}</code></div>}
              {pack.error && <p className="fs-pack-error" role="status">{pack.error}</p>}
              {!!pack.warnings?.length && <ul className="fs-pack-warnings" aria-label={t("packs_warnings")}>{pack.warnings.map(warning => {
                const key = unsupportedContributions.find(key => warning === tFor("en", "packs_ignored", { field: "contributes." + key }));
                return <li key={warning}>{key ? t("packs_ignored", { field: "contributes." + key }) : warning}</li>;
              })}</ul>}
              {pack.trustState === "modified" && <p className="fs-pack-review-note">{t("packs_review_changed")}</p>}

              <div className="fs-pack-nodes">
                <h3>{t("packs_nodes", { count: contributions.nodes.length })}</h3>
                {contributions.nodes.length
                  ? <ul>{contributions.nodes.map(node => <PackNodeCard key={node.flowType} node={node} canAdd={enabled}
                      onAdd={() => onAddNode(node.flowType)} />)}</ul>
                  : <p className="fs-pack-muted">{t("packs_no_nodes")}</p>}
              </div>

              {(!!contributions.types.length || !!contributions.converters.length) && <div className="fs-pack-types">
                <h3>{t("packs_types", { count: contributions.types.length })}</h3>
                {!!contributions.types.length && <dl>{contributions.types.map(type => <div key={type.id}>
                  <dt><i style={type.color ? { background: type.color } : undefined} /><span className="user-content">{localizedText(type.title, locale)}</span></dt>
                  <dd><code>{type.id}</code> · {t("packs_repr_" + type.representation)}</dd>
                </div>)}</dl>}
                {!!contributions.converters.length && <ul className="fs-pack-converters">{contributions.converters.map(converter =>
                  <li key={converter.nodeFlowType + converter.from + converter.to}>
                    <code>{converter.from}</code><Icon name="chev" /><code>{converter.to}</code>
                    {converter.lossy && <small>{t("packs_converter_lossy")}</small>}
                  </li>)}</ul>}
              </div>}

              <PackPermissions pack={pack} />
              <ProcessPackControls pack={pack} pending={!!pending}
                setOutputTrust={trusted => void perform("output-trust", () => bridge.setPackOutputTrust({ packId: pack.id, trusted }))}
                reset={() => void perform("reset", () => bridge.resetPack({ packId: pack.id }))} />
              {!!Object.keys(pack.connections ?? {}).length && <div className="fs-pack-connections">
                <button className="button-quiet" type="button" onClick={() => setConnectionsOpen(true)}><Icon name="link" />{t("connection_manage")}</button>
              </div>}
              {connectionsOpen && pack.connections && <ConnectionsSurface bridge={bridge} packId={pack.id} declarations={pack.connections} onClose={() => setConnectionsOpen(false)} />}
              <div className="fs-pack-dev">
                <label className="switch-row"><span>{t("packs_dev_mode")}</span><button type="button" role="switch" className="switch"
                  aria-label={t("packs_dev_mode")} aria-checked={needsTrust ? reviewedDevMode : pack.devMode} disabled={!!pending || (!enabled && !needsTrust)}
                  onClick={() => needsTrust ? setDevChoice(!reviewedDevMode) : void perform("dev", () => bridge.setPackDevMode({ packId: pack.id, devMode: !pack.devMode }))} /></label>
                <p>{t("packs_dev_hint")}</p>
              </div>
            </section> : <p className="fs-pack-select-hint">{t("packs_select_hint")}</p>}
          </div>}
    </div>
  </div>;
}
