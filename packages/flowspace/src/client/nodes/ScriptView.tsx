import { Select } from "../ui/Select.tsx";
import { useContext, useEffect, useState } from "react";
import { scriptDataTypes, scriptSchema, type ScriptConfig } from "../../core/nodes/script.ts";
import { CanvasWidgetContext } from "./widgetContext.ts";
import { FlowShell } from "./FlowShell.tsx";
import { localized } from "../surfaces/AuthorNodeDialog.tsx";
import type { NodeViewProps } from "./types.ts";
import { canonicalJson } from "../../core/utils.ts";

export function ScriptEditor({
  node,
  bridge,
  inspector = false,
}: Pick<NodeViewProps, "node" | "bridge"> & { inspector?: boolean }) {
  const editor = useContext(CanvasWidgetContext);
  const [config, setConfig] = useState(() => scriptSchema.parse(node.config)),
    [error, setError] = useState("");
  const review = bridge.useValue((s) => {
    const saved = s?.document.nodes.find((n) => n.id === node.id);
    return saved?.config?.code === node.config?.code &&
      canonicalJson(saved?.config?.permissions) === canonicalJson(node.config?.permissions)
      ? s?.scriptReviews?.[node.id]
      : undefined;
  });
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    setConfig(scriptSchema.parse(node.config));
  }, [bridge, node.id, node.config]);
  const changed = JSON.stringify(config) !== JSON.stringify(scriptSchema.parse(node.config));
  const update = (patch: Partial<ScriptConfig>) => setConfig((c) => ({ ...c, ...patch }));
  const permit = (key: keyof ScriptConfig["permissions"], value: string | string[] | boolean | undefined) => {
    const p = { ...config.permissions, [key]: value };
    if (!value || value === "none" || (Array.isArray(value) && !value.length)) delete p[key];
    update({ permissions: p });
  };
  const permissions = Object.keys(config.permissions);
  return (
    <section className="fs-script-editor" onPointerDown={(e) => e.stopPropagation()}>
      <label className="fs-field">
        <span className="field-label">JavaScript</span>
        <textarea
          className="text-field fs-script-code node-scroll"
          spellCheck={false}
          rows={inspector ? 9 : 5}
          value={config.code}
          onChange={(e) => update({ code: e.target.value })}
        />
      </label>
      {inspector && (
        <>
          {(["inputs", "outputs"] as const).map((key) => (
            <fieldset key={key}>
              <legend>{key === "inputs" ? localized("输入端口", "Inputs") : localized("输出端口", "Outputs")}</legend>
              {config[key].map((p, i) => {
                const patch = (v: Partial<typeof p>) =>
                  update({ [key]: config[key].map((old, j) => (i === j ? { ...old, ...v } : old)) });
                return (
                  <div className="fs-script-port" key={i}>
                    <input
                      className="text-field"
                      aria-label={`${key} ID ${i + 1}`}
                      value={p.id}
                      onChange={(e) => patch({ id: e.target.value })}
                    />
                    <input
                      className="text-field"
                      aria-label={`${key} label ${i + 1}`}
                      placeholder={localized("标签", "Label")}
                      value={p.label ?? ""}
                      onChange={(e) => patch({ label: e.target.value })}
                    />
                    <Select
                      className="text-field"
                      aria-label={`${key} type ${i + 1}`}
                      value={p.dataType}
                      onChange={(e) => patch({ dataType: e.target.value as typeof p.dataType })}
                    >
                      {scriptDataTypes.map((v) => (
                        <option key={v}>{v}</option>
                      ))}
                    </Select>
                    <button
                      className="text-button"
                      aria-label={localized("移除", "Remove") + " " + p.id}
                      onClick={() => update({ [key]: config[key].filter((_, j) => j !== i) })}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
              <button
                className="button-quiet"
                onClick={() =>
                  update({
                    [key]: [
                      ...config[key],
                      { id: `${key === "inputs" ? "in" : "out"}${config[key].length + 1}`, dataType: "text" },
                    ],
                  })
                }
              >
                + {localized("端口", "Port")}
              </button>
            </fieldset>
          ))}
          <fieldset>
            <legend>{localized("请求权限", "Requested permissions")}</legend>
            <label>
              <input
                type="checkbox"
                checked={!!config.permissions.llm}
                onChange={(e) => permit("llm", e.target.checked)}
              />{" "}
              {localized("调用模型", "Model calls")} · llm
            </label>
            <label className="fs-field">
              {localized("HTTP 域名（每行一个）", "HTTP hosts (one per line)")}
              <textarea
                className="text-field"
                rows={2}
                defaultValue={config.permissions.hosts?.join("\n")}
                onChange={(e) => permit("hosts", e.target.value.split(/\s+/).filter(Boolean))}
              />
            </label>
            {(["vars", "files"] as const).map((key) => (
              <label className="fs-field" key={key}>
                {key}
                <Select
                  className="text-field"
                  value={config.permissions[key] ?? "none"}
                  onChange={(e) => permit(key, e.target.value)}
                >
                  {(key === "vars"
                    ? ["none", "read", "write"]
                    : ["none", "spill-only", "workspace-read", "workspace-write"]
                  ).map((v) => (
                    <option key={v}>{v}</option>
                  ))}
                </Select>
              </label>
            ))}
            <label className="fs-field">
              {localized("超时（毫秒）", "Timeout (ms)")}
              <input
                className="text-field"
                type="number"
                min={1}
                max={30000}
                value={config.timeoutMs ?? ""}
                placeholder="30000"
                onChange={(e) => update({ timeoutMs: e.target.value ? e.target.valueAsNumber : undefined })}
              />
            </label>
          </fieldset>
        </>
      )}
      <p className="fs-script-permissions" role="status">
        {permissions.length
          ? `${permissions.join(" · ")} · ${review?.approved && !changed ? localized("已确认", "Approved") : localized("待确认", "Review required")}`
          : localized("零权限", "No permissions")}
      </p>
      {error && (
        <p className="fs-author-error" role="alert">
          {error}
        </p>
      )}
      {changed && (
        <button
          className="button-quiet"
          disabled={!editor || saving}
          onClick={async () => {
            setSaving(true);
            setError("");
            try {
              await editor!.applyConfig(node.id, scriptSchema.parse(config));
            } catch (e) {
              setError(String(e));
            } finally {
              setSaving(false);
            }
          }}
        >
          {localized("保存脚本", "Save script")}
        </button>
      )}
      {inspector && !changed && review?.required && !review.approved && (
        <button
          className="button-primary"
          onClick={async () => {
            try {
              await bridge.approveScript({ nodeId: node.id, hash: review.hash });
            } catch (e) {
              setError(String(e));
            }
          }}
        >
          {localized("确认权限并启用", "Approve permissions")}
        </button>
      )}
    </section>
  );
}
export function ScriptFull(props: NodeViewProps) {
  return (
    <FlowShell {...props}>
      <ScriptEditor {...props} />
    </FlowShell>
  );
}
