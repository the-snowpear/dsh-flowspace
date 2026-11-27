import { catalogVersion } from "./catalog.ts";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FlowspaceDocument } from "../types.ts";
import { getLanguage, t } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { compatibleCreateEntries, matchesCreateQuery, nodeCreateCatalog, nodeCreateCategories,
  nodeCreateCategoryKeys, wireCreateEntries, type QuickCreateCategory, type QuickCreateSelection, type WireDropContext } from "./nodeCreateCatalog.ts";
export { eventQuickCreateEntries, type QuickCreateCategory, type QuickCreateEntry, type QuickCreateSelection, type WireDropContext } from "./nodeCreateCatalog.ts";

const useClientLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export interface QuickCreateMenuProps {
  open?: boolean;
  anchor: { x: number; y: number };
  doc: FlowspaceDocument;
  wireContext?: WireDropContext | null;
  allowExistingSession?: boolean;
  onSelect: (selection: QuickCreateSelection) => void;
  onClose: () => void;
}

export function QuickCreateMenu({
  open = true,
  anchor,
  doc,
  wireContext = null,
  allowExistingSession = true,
  onSelect,
  onClose,
}: QuickCreateMenuProps) {
  const inputId = useId();
  const listboxId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<QuickCreateCategory>("all");
  const [activeIndex, setActiveIndex] = useState(0);
  const [pos, setPos] = useState<{ left: number; top: number }>({
    left: anchor.x,
    top: anchor.y,
  });

  const locale = getLanguage();
  const entries = useMemo(() => {
    const catalog = nodeCreateCatalog(doc, locale, allowExistingSession, !!wireContext);
    return wireContext ? wireCreateEntries(catalog, wireContext, locale) : catalog;
  }, [doc, wireContext, allowExistingSession, catalogVersion, locale]);
  const compatibleEntries = useMemo(() => compatibleCreateEntries(doc, entries, wireContext, locale),
    [doc, entries, wireContext, locale]);
  const filtered = useMemo(() => compatibleEntries.filter(item =>
    (category === "all" || item.category === category) && matchesCreateQuery(item, query)),
  [compatibleEntries, category, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, category, wireContext, catalogVersion, locale]);

  useEffect(() => {
    if (!open) return;
    returnFocusRef.current = document.activeElement as HTMLElement | null;
    requestAnimationFrame(() => inputRef.current?.focus());
    return () => {
      const prev = returnFocusRef.current;
      if (prev && prev.isConnected) {
        prev.focus();
      }
    };
  }, [open]);

  /* Viewport-aware flip on both block and inline axes so menus never clip */
  useClientLayoutEffect(() => {
    if (!open || !panelRef.current) return;
    const el = panelRef.current;
    const reposition = () => {
      const rect = el.getBoundingClientRect();
      const pad = 12;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      let left = anchor.x;
      let top = anchor.y;
      if (left + rect.width > vw - pad) {
        left = Math.max(pad, anchor.x - rect.width);
      }
      if (top + rect.height > vh - pad) {
        top = Math.max(pad, anchor.y - rect.height);
      }
      setPos({
        left: Math.max(pad, Math.min(left, vw - rect.width - pad)),
        top: Math.max(pad, Math.min(top, vh - rect.height - pad)),
      });
    };
    reposition();
    const ro = new ResizeObserver(reposition);
    ro.observe(el);
    return () => ro.disconnect();
  }, [open, anchor.x, anchor.y, filtered.length]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (
        panelRef.current &&
        !panelRef.current.contains(ev.target as Node | null)
      ) {
        onClose();
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [open, onClose]);

  if (!open) return null;

  const activeItem = filtered[activeIndex];
  const headerTitle = wireContext
    ? wireContext.direction === "out"
      ? t("quickConnectFrom", {
          name: wireContext.sourceNode?.title ?? t("canvas"),
        })
      : t("quickConnectTo", {
          name: wireContext.targetNode?.title ?? t("canvas"),
        })
    : t("quickCreateTitle");

  const availableCategories: QuickCreateCategory[] = ["all"];
  for (const group of nodeCreateCategories) {
    if (compatibleEntries.some(e => e.category === group)) availableCategories.push(group);
  }

  return (
    <div
      ref={panelRef}
      className="fs-menu fs-quick-create"
      style={{
        left: pos.left,
        top: pos.top,
        width: 344,
        maxWidth: "calc(100vw - 24px)",
        maxHeight: "min(440px, calc(100svh - 24px))",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        padding: 8,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "2px 4px 6px",
        }}
      >
        <small
          className="user-content"
          style={{
            margin: 0,
            fontWeight: 600,
            color: "var(--text-2)",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {headerTitle}
        </small>
        <kbd style={{ fontSize: 10, opacity: 0.7 }}>Esc</kbd>
      </div>

      <div style={{ position: "relative", marginBottom: 6 }}>
        <label
          htmlFor={inputId}
          style={{
            position: "absolute",
            width: 1,
            height: 1,
            overflow: "hidden",
            clip: "rect(0 0 0 0)",
          }}
        >
          {headerTitle}
        </label>
        <input
          ref={inputRef}
          id={inputId}
          type="text"
          role="combobox"
          aria-expanded={true}
          aria-autocomplete="list"
          aria-controls={listboxId}
          aria-activedescendant={
            activeItem ? `${listboxId}-${activeItem.id}` : undefined
          }
          className="text-field"
          placeholder={t("quickCreatePlaceholder")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              onClose();
              return;
            }
            if (e.key === "ArrowDown") {
              e.preventDefault();
              if (filtered.length) {
                setActiveIndex((i) => (i + 1) % filtered.length);
              }
              return;
            }
            if (e.key === "ArrowUp") {
              e.preventDefault();
              if (filtered.length) {
                setActiveIndex(
                  (i) => (i - 1 + filtered.length) % filtered.length,
                );
              }
              return;
            }
            if (e.key === "Home") {
              e.preventDefault();
              setActiveIndex(0);
              return;
            }
            if (e.key === "End") {
              e.preventDefault();
              if (filtered.length) setActiveIndex(filtered.length - 1);
              return;
            }
            if (e.key === "Tab" && availableCategories.length > 1) {
              e.preventDefault();
              const cur = availableCategories.indexOf(category);
              const nextIdx = e.shiftKey
                ? (cur - 1 + availableCategories.length) %
                  availableCategories.length
                : (cur + 1) % availableCategories.length;
              setCategory(availableCategories[nextIdx]);
              return;
            }
            if (e.key === "Enter") {
              e.preventDefault();
              if (e.nativeEvent.isComposing || e.keyCode === 229) {
                return;
              }
              const chosen = filtered[activeIndex];
              if (chosen) {
                onSelect(chosen.selection);
                onClose();
              }
            }
          }}
        />
      </div>

      {availableCategories.length > 1 && (
        <div
          className="choice-buttons"
          style={{ marginBottom: 6, flexShrink: 0 }}
        >
          {availableCategories.map((cat) => (
            <button
              key={cat}
              type="button"
              tabIndex={-1}
              className={category === cat ? "selected" : ""}
              onClick={() => {
                setCategory(cat);
                inputRef.current?.focus();
              }}
            >
              {t(nodeCreateCategoryKeys[cat])}
            </button>
          ))}
        </div>
      )}

      <div
        id={listboxId}
        role="listbox"
        aria-label={headerTitle}
        style={{
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
          gap: 2,
        }}
      >
        {filtered.length ? (
          filtered.map((item, idx) => {
            const isSelected = idx === activeIndex;
            return (
              <button
                key={item.id}
                data-create-id={item.id}
                id={`${listboxId}-${item.id}`}
                type="button"
                role="option"
                aria-selected={isSelected}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => {
                  onSelect(item.selection);
                  onClose();
                }}
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 9,
                  width: "100%",
                  padding: "7px 9px",
                  borderRadius: 8,
                  textAlign: "left",
                  background: isSelected ? "var(--accent-soft)" : "transparent",
                }}
              >
                <span className="menu-icon">
                  <Icon name={item.icon} />
                </span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      justifyContent: "space-between",
                    }}
                  >
                    <b className="user-content" style={{ fontWeight: 600 }}>
                      {item.label}
                    </b>
                    {item.badge && (
                      <small
                        style={{
                          margin: 0,
                          padding: "0 6px",
                          borderRadius: 999,
                          background: "var(--surface-2)",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {item.badge}
                      </small>
                    )}
                  </span>
                  {item.description && (
                    <small className="user-content">{item.description}</small>
                  )}
                </span>
              </button>
            );
          })
        ) : (
          <p
            className="muted"
            style={{ textAlign: "center", padding: "18px 8px", margin: 0 }}
          >
            {t("noSearchResults")}
          </p>
        )}
      </div>
    </div>
  );
}
