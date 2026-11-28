import { Select } from "../ui/Select.tsx";
import { useEffect, useState } from "react";
import type { ConnectionAccountRecord, ConnectionDeclaration } from "../../sdk/index.ts";
import type { JsonObject } from "../../types.ts";
import type { CanvasBridge } from "../bridge.ts";
import { t } from "../i18n.ts";
import { Icon } from "../icons.tsx";
import { ConnectionsSurface } from "../surfaces/ConnectionsSurface.tsx";

export function ConnectionField({ id, packId, connectionKey, value, bridge, change }: {
  id: string; packId: string; connectionKey: string; value?: string; bridge: CanvasBridge; change: (value: string) => void;
}) {
  const [accounts, setAccounts] = useState<ConnectionAccountRecord[]>([]);
  const [declarations, setDeclarations] = useState<Record<string, ConnectionDeclaration>>({});
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void Promise.all([bridge.listConnectionAccounts({ packId, connectionKey }), bridge.catalog()]).then(([accounts, catalog]) => {
      if (!active) return; setAccounts(accounts); setDeclarations(catalog.packs.find(pack => pack.id === packId)?.connections ?? {}); setError("");
    }, cause => { if (active) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { active = false; };
  }, [bridge, packId, connectionKey, open]);
  return <div className="fs-connected-field"><Select className="text-field select-field" id={id} value={value ?? ""} onChange={event => change(event.target.value)}>
    <option value="">{t("connection_select")}</option>
    {value && !accounts.some(account => account.id === value) && <option value={value}>{t("connection_missing")}</option>}
    {accounts.map(account => <option key={account.id} value={account.id} disabled={account.status !== "active"}>{account.label}
      {account.status !== "active" ? " · " + t("connection_status_" + account.status) : ""}</option>)}
  </Select><button className="button-quiet" type="button" onClick={() => setOpen(true)} disabled={!declarations[connectionKey]}>{t("connection_manage")}</button>
    {error && <p className="fs-slot-error" role="status">{error}</p>}
    {open && <ConnectionsSurface bridge={bridge} packId={packId} declarations={declarations} connectionKey={connectionKey}
      onClose={() => setOpen(false)} onChanged={account => { if (account.connectionKey === connectionKey) { change(account.id); setOpen(false); } }} />}
  </div>;
}

export function DynamicOptionsField({ id, nodeId, field, config, value, bridge, change }: {
  id: string; nodeId: string; field: string; config: JsonObject; value?: string; bridge: CanvasBridge; change: (value: string) => void;
}) {
  const [options, setOptions] = useState<Array<{ label: string; value: string }>>([]);
  const [revision, refresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const configKey = JSON.stringify(config);
  useEffect(() => {
    let active = true;
    setLoading(true); setError("");
    const timer = setTimeout(() => { void bridge.nodeOptions({ nodeId, field, config }).then(options => {
      if (active) setOptions(options);
    }, cause => { if (active) setError(cause instanceof Error ? cause.message : String(cause)); }).finally(() => { if (active) setLoading(false); }); }, 150);
    return () => { active = false; clearTimeout(timer); };
  }, [bridge, nodeId, field, configKey, revision]);
  return <div className="fs-connected-field"><Select className="text-field select-field" id={id} value={value ?? ""} disabled={loading}
    onChange={event => change(event.target.value)}>
    <option value="">{t(loading ? "connection_options_loading" : "connection_option_select")}</option>
    {value && !options.some(option => option.value === value) && <option value={value}>{value}</option>}
    {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
  </Select><button type="button" className="icon-button" disabled={loading} aria-label={t("refresh")} onClick={() => refresh(value => value + 1)}><Icon name="refresh" /></button>
    {error && <p className="fs-slot-error" role="status">{error}</p>}
  </div>;
}
