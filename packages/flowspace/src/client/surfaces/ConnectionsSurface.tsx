import { Select } from "../ui/Select.tsx";
import { useEffect, useState } from "react";
import type { ConnectionAccountRecord, ConnectionDeclaration } from "../../sdk/index.ts";
import { localizedText } from "../../core/nodes/portTemplates.ts";
import type { CanvasBridge } from "../bridge.ts";
import { CanvasDialog } from "../CanvasDialog.tsx";
import { getLanguage, t } from "../i18n.ts";
import { Icon } from "../icons.tsx";

export function ConnectionCredentials({ declaration, clientId, clientSecret, apiKey, username, password, change }: {
  declaration: ConnectionDeclaration; clientId: string; clientSecret: string; apiKey: string; username: string; password: string;
  change: (field: "clientId" | "clientSecret" | "apiKey" | "username" | "password", value: string) => void;
}) {
  const field = (key: "clientId" | "clientSecret" | "apiKey" | "username" | "password", secret: boolean, required = true) =>
    <label className="fs-field" key={key}><span className="field-label">{t("connection_" + key)}</span>
      <input className="text-field" type={secret ? "password" : "text"} autoComplete={secret ? "new-password" : "off"}
        required={required} value={{ clientId, clientSecret, apiKey, username, password }[key]}
        onChange={event => change(key, event.target.value)} /></label>;
  return <>
    {declaration.type === "api-key" && field("apiKey", true)}
    {declaration.type === "basic" && <>{field("username", false)}{field("password", true)}</>}
    {declaration.type === "oauth2-pkce" && <>
      {declaration.oauth2?.client === "user-provided" && field("clientId", false)}
      {declaration.oauth2?.allowClientSecret && field("clientSecret", true, false)}
    </>}
  </>;
}

export function ConnectionsSurface({ bridge, packId, declarations, connectionKey, onClose, onChanged }: {
  bridge: CanvasBridge; packId: string; declarations: Record<string, ConnectionDeclaration>; connectionKey?: string;
  onClose: () => void; onChanged?: (account: ConnectionAccountRecord) => void;
}) {
  const [key, setKey] = useState(connectionKey ?? Object.keys(declarations)[0] ?? "");
  const [accounts, setAccounts] = useState<ConnectionAccountRecord[]>([]);
  const [label, setLabel] = useState("");
  const [boundOrigin, setBoundOrigin] = useState("");
  const [credentials, setCredentials] = useState({ clientId: "", clientSecret: "", apiKey: "", username: "", password: "" });
  const [pending, setPending] = useState<Awaited<ReturnType<CanvasBridge["beginConnectionOAuth"]>>>();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const declaration = declarations[key];
  const reload = async () => setAccounts(await bridge.listConnectionAccounts({ packId }));
  useEffect(() => { let active = true; void bridge.listConnectionAccounts({ packId }).then(value => { if (active) setAccounts(value); },
    cause => { if (active) setError(cause instanceof Error ? cause.message : String(cause)); }); return () => { active = false; }; }, [bridge, packId]);
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => {
      if (Date.now() >= pending.expiresAt) { clearInterval(timer); return; }
      void reload().catch(() => {});
    }, 2000);
    return () => clearInterval(timer);
  }, [pending?.pendingId]);
  const clearSecrets = () => setCredentials(current => ({ ...current, clientSecret: "", apiKey: "", password: "" }));
  const submit = async () => {
    if (!declaration) return;
    setBusy(true); setError("");
    try {
      const shared = { packId, connectionKey: key, label: label || localizedText(declaration.title, getLanguage()),
        ...(boundOrigin.trim() ? { boundOrigin: boundOrigin.trim() } : {}) };
      if (declaration.type === "oauth2-pkce") {
        const next = await bridge.beginConnectionOAuth({ ...shared,
          ...(credentials.clientId ? { clientId: credentials.clientId } : {}),
          ...(credentials.clientSecret ? { clientSecret: credentials.clientSecret } : {}) });
        setPending(next);
      } else {
        const account = await bridge.saveConnectionAccount({ ...shared, ...(declaration.type === "api-key" ? { apiKey: credentials.apiKey }
          : { username: credentials.username, password: credentials.password }) });
        await reload(); onChanged?.(account);
      }
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { clearSecrets(); setBusy(false); }
  };
  const complete = async () => {
    if (!pending) return;
    setBusy(true); setError("");
    try { const account = await bridge.completeConnectionOAuth({ pendingId: pending.pendingId, code });
      setPending(undefined); setCode(""); await reload(); onChanged?.(account);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); setCode(""); }
  };
  return <CanvasDialog title={t("connections_title")} description={packId} className="fs-connections-dialog" onClose={onClose}>
    <div className="fs-connections-surface">
      <section className="fs-connection-accounts"><header><h3>{t("connections_accounts")}</h3><button className="icon-button" type="button" aria-label={t("refresh")} disabled={busy}
        onClick={() => void reload().catch(cause => setError(String(cause)))}><Icon name="refresh" /></button></header>
        {!accounts.length && <p className="muted">{t("connections_empty")}</p>}
        {accounts.map(account => <div className="fs-connection-account" key={account.id}><div><strong>{account.label}</strong>
          <small>{account.connectionKey} · {t("connection_status_" + account.status)}</small>{account.boundOrigin && <code>{account.boundOrigin}</code>}
          {account.lastError && <p className="fs-slot-error">{account.lastError}</p>}</div>
          {onChanged && account.status === "active" && <button className="button-quiet" type="button" onClick={() => onChanged(account)}>{t("connection_use")}</button>}
          {account.status !== "revoked" && <button className="text-button" type="button" disabled={busy} onClick={() => {
            setBusy(true); void bridge.revokeConnectionAccount({ id: account.id }).then(reload).catch(cause => setError(String(cause))).finally(() => setBusy(false));
          }}>{t("connection_revoke")}</button>}</div>)}
      </section>
      <form className="fs-connection-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
        <h3>{t("connection_add")}</h3>
        <label className="fs-field"><span className="field-label">{t("connection_service")}</span><Select className="text-field select-field" value={key}
          onChange={event => { setKey(event.target.value); setPending(undefined); setBoundOrigin(""); setLabel(""); setCredentials({ clientId: "", clientSecret: "", apiKey: "", username: "", password: "" }); }}>
          {Object.entries(declarations).map(([id, declaration]) => <option key={id} value={id}>{localizedText(declaration.title, getLanguage())}</option>)}
        </Select></label>
        {declaration && <>
          <label className="fs-field"><span className="field-label">{t("connection_label")}</span><input className="text-field" value={label}
            placeholder={localizedText(declaration.title, getLanguage())} onChange={event => setLabel(event.target.value)} /></label>
          {declaration.allowUserBaseUrl && <label className="fs-field"><span className="field-label">{t("connection_origin")}</span>
            <input className="text-field" type="url" required value={boundOrigin} placeholder="https://tracker.example.com" onChange={event => setBoundOrigin(event.target.value)} /></label>}
          {!!declaration.hosts?.length && <p className="fs-connection-hosts">{declaration.hosts.join(" · ")}</p>}
          <ConnectionCredentials declaration={declaration} {...credentials} change={(field, value) => setCredentials(current => ({ ...current, [field]: value }))} />
          <button className="button button-primary" type="submit" disabled={busy}>{t(declaration.type === "oauth2-pkce" ? "connection_begin_oauth" : "connection_save")}</button>
        </>}
      </form>
      {pending && <section className="fs-connection-oauth"><h3>{t("connection_authorize")}</h3>
        <p>{t("connection_authorize_hint")}</p><small>{t("connection_authorization_expires", { time: new Date(pending.expiresAt).toLocaleTimeString() })}</small><a className="button button-primary" href={pending.authorizationUrl} target="_blank" rel="noopener noreferrer">{t("connection_open_authorization")}</a>
        <label className="fs-field"><span className="field-label">{t("connection_callback")}</span><input className="text-field" readOnly value={pending.redirectUri} /></label>
        <form onSubmit={event => { event.preventDefault(); void complete(); }}><label className="fs-field"><span className="field-label">{t("connection_code")}</span>
          <input className="text-field" type="password" autoComplete="off" required value={code} onChange={event => setCode(event.target.value)} /></label>
          <button className="button-quiet" type="submit" disabled={busy}>{t("connection_finish_oauth")}</button></form>
      </section>}
      {error && <p className="fs-slot-error" role="alert">{error}</p>}
    </div>
  </CanvasDialog>;
}
