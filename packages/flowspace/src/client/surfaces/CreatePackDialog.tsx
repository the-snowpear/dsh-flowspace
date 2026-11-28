import { Select } from "../ui/Select.tsx";
import { useState } from "react";
import { scaffoldIdValid, scaffoldTemplates } from "../../core/nodes/catalog.ts";
import type { CreatePackRequest } from "../../sdk/index.ts";
import type { WorkspaceBrief } from "../../types.ts";
import { CanvasDialog } from "../CanvasDialog.tsx";
import { t } from "../i18n.ts";

export function CreatePackDialog({ workspaces, activePath, create, onClose }: {
  workspaces: WorkspaceBrief[]; activePath?: string; create(request: CreatePackRequest): Promise<void>; onClose(): void;
}) {
  const [workspace, setWorkspace] = useState(activePath ?? (workspaces.length === 1 ? workspaces[0].path : ""));
  const [template, setTemplate] = useState<CreatePackRequest["template"]>("sandbox-step");
  const [id, setId] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const valid = scaffoldIdValid(id);
  return <CanvasDialog title={t("packs_create")} description={t("packs_create_hint")} closeLabel={t("close")} onClose={onClose} className="fs-create-pack">
    <form className="fs-pack-form" onSubmit={async event => {
      event.preventDefault();
      setBusy(true); setError("");
      try { await create({ workspace, id, title: title.trim() || id, description: description.trim() || undefined, template }); onClose(); }
      catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
      finally { setBusy(false); }
    }}>
      <label className="fs-field"><span className="field-label">{t("workspace")}</span>
        <Select className="text-field" required value={workspace} onChange={event => setWorkspace(event.target.value)}>
          {!workspace && <option value="">{t("packs_choose_workspace")}</option>}
          {workspaces.map(item => <option key={item.id} value={item.path}>{item.name} · {item.path}</option>)}
        </Select></label>
      {!workspaces.length && <p role="status">{t("packs_workspace_needed")}</p>}
      <fieldset><legend className="field-label">{t("packs_template")}</legend>
        {scaffoldTemplates.map(value => <label key={value} className={template === value ? "is-selected" : ""}>
          <input type="radio" name="template" checked={template === value} onChange={() => setTemplate(value)} />
          <span>{t("packs_template_" + value)}</span><code>{value}</code></label>)}
      </fieldset>
      <div className="fs-pack-names"><label className="fs-field"><span className="field-label">{t("packs_id")}</span>
        <input className="text-field" required placeholder="my-pack" value={id} spellCheck={false} aria-invalid={!!id && !valid}
          onChange={event => setId(event.target.value)} aria-describedby="fs-pack-id-hint" /></label>
        <label className="fs-field"><span className="field-label">{t("packs_display_name")}</span>
          <input className="text-field" value={title} placeholder={id || t("packs_display_name")} onChange={event => setTitle(event.target.value)} /></label></div>
      <small id="fs-pack-id-hint" className={id && !valid ? "fs-pack-error" : ""}>{t("packs_id_hint")}</small>
      <label className="fs-field"><span className="field-label">{t("packs_optional_description")}</span>
        <textarea className="text-field" rows={2} value={description} onChange={event => setDescription(event.target.value)} /></label>
      {error && <p className="fs-pack-error" role="alert">{error}</p>}
      <footer><code>.flowspace/packs/{valid ? id : "…"}/</code>
        <button className="button button-primary" disabled={!workspace || !valid || busy}>{t("packs_create")}</button></footer>
    </form>
  </CanvasDialog>;
}
