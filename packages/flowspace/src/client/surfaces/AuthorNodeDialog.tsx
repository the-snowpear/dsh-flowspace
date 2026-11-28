import { Select } from "../ui/Select.tsx";
import { useState } from "react";
import {
  compositeCandidates,
  latestComposite,
  type CompositeParam,
  type CompositePort,
} from "../../core/composites.ts";
import { scaffoldIdValid } from "../../core/nodes/catalog.ts";
import type { FlowspaceDocument, WorkspaceBrief } from "../../types.ts";
import type { CanvasBridge } from "../bridge.ts";
import { CanvasDialog } from "../CanvasDialog.tsx";
import { getLanguage, t } from "../i18n.ts";

export const localized = (zh: string, en: string) => (getLanguage() === "zh" ? zh : en);
type Props = {
  doc: FlowspaceDocument;
  ids: string[];
  workspaces: WorkspaceBrief[];
  bridge: CanvasBridge;
  script?: boolean;
};

export function AuthorNodeButton(props: Props) {
  const [open, setOpen] = useState(false),
    [message, setMessage] = useState("");
  return (
    <>
      <button
        type="button"
        className="button-quiet"
        onClick={() => {
          setMessage("");
          setOpen(true);
        }}
      >
        {t(props.script ? "script_export" : "composite_save")}
      </button>
      {message && (
        <p className="inspector-description" role="status">
          {message}
        </p>
      )}
      {open && <AuthorNodeDialog {...props} close={() => setOpen(false)} done={setMessage} />}
    </>
  );
}

export function AuthorNodeDialog({
  doc,
  ids,
  workspaces,
  bridge,
  script,
  close,
  done,
}: Props & { close(): void; done(message: string): void }) {
  const [data] = useState(() => {
    try {
      return { ...(!script ? compositeCandidates(doc, ids) : { ports: [], params: [] }), reason: "" };
    } catch (e) {
      return { ports: [], params: [], reason: (e as Error).message };
    }
  });
  const [id, setId] = useState(""),
    [title, setTitle] = useState(""),
    [description, setDescription] = useState("");
  const [dest, setDest] = useState(workspaces.length === 1 ? workspaces[0]!.path : "");
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [ports, setPorts] = useState(() =>
    data.ports.map((p, i) => {
      const duplicate = data.ports
        .slice(0, i)
        .some((c) => c.name === p.name && c.role === p.role && c.direction === p.direction);
      return { ...p, name: duplicate ? `${p.name}-${i + 1}` : p.name, enabled: p.role === "continuation" };
    }),
  );
  const [params, setParams] = useState(() => data.params.map((p) => ({ ...p, enabled: false })));
  const version = latestComposite(id)?.version ?? 0;
  const destDir =
    (dest === "@user" ? "<DSH_HOME>/flowspace" : dest + "/.flowspace") +
    (script ? "/packs/" : "/composites/") +
    (id || "…");
  const rows = <T extends CompositePort | CompositeParam>(
    items: (T & { enabled: boolean })[],
    set: (items: (T & { enabled: boolean })[]) => void,
  ) =>
    items.map((p, i) => {
      const field = "field" in p ? p.field : `${p.role} ${p.direction} · ${p.portId}`;
      const label = `${doc.nodes.find((n) => n.id === p.nodeId)?.title} · ${field}`;
      const update = (patch: Partial<{ enabled: boolean; name: string }>) =>
        set(items.map((v, j) => (i === j ? { ...v, ...patch } : v)));
      return (
        <div className="fs-author-mapping" key={i}>
          <label>
            <input type="checkbox" checked={p.enabled} onChange={(e) => update({ enabled: e.target.checked })} />
            <span>{label}</span>
          </label>
          {p.enabled && (
            <input
              className="text-field"
              aria-label={label + " · " + localized("对外名称", "Public name")}
              value={p.name}
              required
              onChange={(e) => update({ name: e.target.value })}
            />
          )}
        </div>
      );
    });
  return (
    <CanvasDialog
      title={t(script ? "script_export" : "composite_save")}
      description={
        script
          ? localized(
              "新包首次使用时需审阅权限，状态从空开始。",
              "Review permissions on first use. The new pack starts with empty state.",
            )
          : localized(
              "从选区保存可复用定义，原画布会保留。",
              "Save a reusable definition and keep the original selection on the canvas.",
            )
      }
      closeLabel={t("close")}
      onClose={close}
      className="fs-create-pack fs-author-dialog"
    >
      <form
        className="fs-pack-form"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError("");
          try {
            if (script)
              await bridge.exportScriptAsPack({
                nodeId: ids[0]!,
                workspace: dest,
                id,
                title: title || id,
                description,
              });
            else
              await bridge.saveComposite({
                nodeIds: ids,
                id,
                title: title || id,
                description,
                workspace: dest === "@user" ? undefined : dest,
                expectedVersion: version,
                ports: ports.filter((p) => p.enabled).map(({ enabled, ...p }) => p),
                params: params.filter((p) => p.enabled).map(({ enabled, ...p }) => p),
              });
            done(
              script
                ? localized("已导出。请在节点包面板审阅并启用。", "Exported. Review and enable it in Node packs.")
                : localized(
                    `已保存 ${title || id} v${version + 1}，可从新建目录放置实例。`,
                    `Saved ${title || id} v${version + 1}. Add an instance from the creation menu.`,
                  ),
            );
            close();
          } catch (failure) {
            setError((failure as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        {data.reason ? (
          <p role="alert" className="fs-author-error">
            {data.reason}
          </p>
        ) : (
          <>
            <div className="fs-pack-names">
              <label className="fs-field">
                ID
                <input
                  className="text-field"
                  required
                  placeholder={script ? "my-script" : "my-node"}
                  value={id}
                  onChange={(e) => setId(e.target.value)}
                />
              </label>
              <label className="fs-field">
                {t("packs_display_name")}
                <input
                  className="text-field"
                  value={title}
                  placeholder={id}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </label>
            </div>
            <label className="fs-field">
              {localized("描述", "Description")}
              <input className="text-field" value={description} onChange={(e) => setDescription(e.target.value)} />
            </label>
            <label className="fs-field">
              {localized("保存位置", "Save location")}
              <Select className="text-field" required value={dest} onChange={(e) => setDest(e.target.value)}>
                <option value="">{t("packs_choose_workspace")}</option>
                {!script && <option value="@user">{localized("用户目录", "User directory")}</option>}
                {workspaces.map((w) => (
                  <option key={w.id} value={w.path}>
                    {w.name} · {w.path}
                  </option>
                ))}
              </Select>
            </label>
            {dest && <code className="fs-author-path">{destDir}</code>}
            {!!ports.length && (
              <fieldset>
                <legend>{localized("对外端口", "Exposed ports")}</legend>
                {rows(ports, setPorts)}
              </fieldset>
            )}
            {!!params.length && (
              <fieldset>
                <legend>{localized("提升参数", "Promoted parameters")}</legend>
                {rows(params, setParams)}
              </fieldset>
            )}
            {error && (
              <p role="alert" className="fs-author-error">
                {error}
              </p>
            )}
            <footer>
              <button type="button" className="button button-quiet" onClick={close}>
                {t("cancel")}
              </button>
              <button type="submit" className="button button-primary" disabled={busy || !dest || !scaffoldIdValid(id)}>
                {script ? t("script_export") : `${t("composite_save")} · v${version + 1}`}
              </button>
            </footer>
          </>
        )}
      </form>
    </CanvasDialog>
  );
}
