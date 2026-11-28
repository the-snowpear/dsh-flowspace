import {
  Children,
  Fragment,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { createPortal } from "react-dom";
import { t } from "../i18n.ts";
import { Icon } from "../icons.tsx";

/** The slice of a native change event that call sites read. */
export interface SelectChangeEvent {
  target: { value: string; selectedOptions: { value: string }[] };
}

interface Choice {
  value: string;
  label: ReactNode;
  text: string;
  disabled: boolean;
  group?: string;
}

type SelectProps = {
  /** `<option>` and `<optgroup>` elements, exactly as for a native `<select>`. */
  children?: ReactNode;
  className?: string;
  id?: string;
  title?: string;
  style?: CSSProperties;
  disabled?: boolean;
  required?: boolean;
  "aria-label"?: string;
  onChange?: (event: SelectChangeEvent) => void;
  /** Shown when nothing is selected. */
  placeholder?: string;
  /** Replaces the trigger's value and chevron, for chips and icon buttons. */
  trigger?: ReactNode;
  /** Drops the field chrome so the trigger can be styled by `className` alone. */
  bare?: boolean;
  /** Adds a filter box; defaults to on for long lists. */
  searchable?: boolean;
} & (
  | { multiple?: false; value?: string | number }
  | { multiple: true; value: readonly string[] }
);

const supportsPopover = typeof HTMLElement !== "undefined" && "showPopover" in HTMLElement.prototype;
const SEARCH_THRESHOLD = 9;

function textOf(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement(node)) return textOf((node.props as { children?: ReactNode }).children);
  return "";
}

function collect(children: ReactNode, out: Choice[], group?: string) {
  Children.forEach(children, (child) => {
    if (!isValidElement(child)) return;
    const props = child.props as { children?: ReactNode; value?: string | number; disabled?: boolean; label?: string };
    if (child.type === Fragment) collect(props.children, out, group);
    else if (child.type === "optgroup") collect(props.children, out, String(props.label ?? ""));
    else if (child.type === "option") {
      const text = textOf(props.children).replace(/\s+/g, " ").trim();
      out.push({ value: String(props.value ?? text), label: props.children ?? text, text, disabled: !!props.disabled, group });
    }
  });
}

const stop = (event: SyntheticEvent) => event.stopPropagation();

/**
 * Drop-in replacement for `<select>`: same `<option>` children and `onChange`
 * shape, rendered as a themed, keyboard-accessible listbox in the top layer.
 */
export function Select(props: SelectProps) {
  const {
    children, className, id, title, style, disabled, required, onChange, placeholder, trigger, bare, searchable,
  } = props;
  const label = props["aria-label"];
  const listId = useId();
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const dismissedByPress = useRef(false);
  const typeahead = useRef({ text: "", at: 0 });
  const [open, setOpen] = useState(false);
  const [host, setHost] = useState<Element | null>(null);
  const [active, setActive] = useState(-1);
  const [query, setQuery] = useState("");

  const choices = useMemo(() => {
    const out: Choice[] = [];
    collect(children, out);
    return out;
  }, [children]);
  const selected = useMemo(
    () => new Set(props.multiple ? props.value.map(String) : [String(props.value ?? "")]),
    [props.multiple, props.value],
  );
  const filterable = searchable ?? choices.length >= SEARCH_THRESHOLD;
  const needle = query.trim().toLowerCase();
  const visible = useMemo(
    () => (needle ? choices.filter((choice) => choice.text.toLowerCase().includes(needle)) : choices),
    [choices, needle],
  );

  // Like a native select, an unmatched single value displays the first usable option.
  const matched = choices.filter((choice) => selected.has(choice.value));
  const fallback = choices.find((choice) => !choice.disabled) ?? choices[0];
  const picked = props.multiple || matched.length || !fallback ? matched : [fallback];
  const empty = props.multiple ? picked.length === 0 : !picked.length || picked[0]!.value === "";
  const shown: ReactNode = props.multiple
    ? picked.length
      ? `${picked[0]!.text}${picked.length > 1 ? ` +${picked.length - 1}` : ""}`
      : placeholder ?? t("selectNone")
    : picked[0]?.label ?? placeholder ?? "";

  const place = useCallback(() => {
    const anchor = button.current;
    const popover = list.current;
    if (!anchor || !popover) return;
    const box = anchor.getBoundingClientRect();
    const margin = 8;
    const minWidth = Math.max(box.width, 168);
    popover.style.minWidth = `${minWidth}px`;
    popover.style.maxWidth = `${Math.max(minWidth, Math.min(420, window.innerWidth - margin * 2))}px`;
    const width = popover.offsetWidth;
    const height = Math.min(popover.scrollHeight, 340);
    const below = window.innerHeight - box.bottom - margin;
    const up = below < Math.min(height, 240) && box.top > below;
    popover.style.left = `${Math.max(margin, Math.min(box.left, window.innerWidth - width - margin))}px`;
    popover.style.top = up ? "" : `${box.bottom + 6}px`;
    popover.style.bottom = up ? `${window.innerHeight - box.top + 6}px` : "";
    popover.style.maxHeight = `${Math.max(120, Math.min(340, (up ? box.top : below) - 10))}px`;
    popover.dataset.side = up ? "top" : "bottom";
  }, []);

  const close = useCallback((focusTrigger = true) => {
    const popover = list.current;
    if (supportsPopover && popover?.matches(":popover-open")) popover.hidePopover();
    setOpen(false);
    if (focusTrigger) button.current?.focus({ preventScroll: true });
  }, []);

  const show = () => {
    if (disabled || !button.current) return;
    setHost(button.current.closest("[popover], dialog, .fs-root") ?? document.body);
    const current = choices.findIndex((choice) => selected.has(choice.value) && !choice.disabled);
    setActive(current >= 0 ? current : choices.findIndex((choice) => !choice.disabled));
    setOpen(true);
  };

  const scrollTo = (index: number) =>
    list.current?.querySelector(`[data-index="${index}"]`)?.scrollIntoView({ block: "nearest" });

  // Open: lift into the top layer, place, and keep following the trigger while
  // the canvas pans or zooms underneath it.
  useLayoutEffect(() => {
    const popover = list.current;
    if (!open || !popover) return;
    if (supportsPopover && !popover.matches(":popover-open")) popover.showPopover();
    place();
    (search.current ?? popover).focus({ preventScroll: true });
    scrollTo(active);
    let frame = 0;
    let last = "";
    const follow = () => {
      const anchor = button.current;
      if (!anchor?.isConnected) return close(false);
      const box = anchor.getBoundingClientRect();
      const key = `${box.left}|${box.top}|${box.width}|${box.height}|${window.innerWidth}|${window.innerHeight}`;
      if (key !== last) {
        last = key;
        if (box.bottom < 0 || box.top > window.innerHeight || box.right < 0 || box.left > window.innerWidth) return close(false);
        place();
      }
      frame = requestAnimationFrame(follow);
    };
    frame = requestAnimationFrame(follow);
    const toggled = (event: Event) => {
      if ((event as ToggleEvent).newState === "closed") setOpen(false);
    };
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!popover.contains(target) && !button.current?.contains(target)) close(false);
    };
    popover.addEventListener("toggle", toggled);
    if (!supportsPopover) document.addEventListener("pointerdown", outside, true);
    return () => {
      cancelAnimationFrame(frame);
      popover.removeEventListener("toggle", toggled);
      document.removeEventListener("pointerdown", outside, true);
    };
    // `active` only seeds the first scroll; re-running on it would steal focus.
  }, [open, place, close]);

  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  // Filtering reshapes the list: keep the highlight on a visible, enabled row.
  useEffect(() => {
    if (!open) return;
    setActive(visible.findIndex((choice) => !choice.disabled));
    requestAnimationFrame(place);
  }, [needle]);

  const emit = (values: string[]) => {
    const value = values[0] ?? "";
    onChange?.({ target: { value, selectedOptions: values.map((item) => ({ value: item })) } });
  };

  const choose = (index: number) => {
    const choice = visible[index];
    if (!choice || choice.disabled) return;
    if (props.multiple) {
      const next = new Set(selected);
      if (next.has(choice.value)) next.delete(choice.value);
      else next.add(choice.value);
      emit(choices.filter((item) => next.has(item.value)).map((item) => item.value));
      setActive(index);
      return;
    }
    close();
    if (!selected.has(choice.value)) emit([choice.value]);
  };

  const step = (from: number, direction: 1 | -1) => {
    for (let offset = 1; offset <= visible.length; offset += 1) {
      const index = (from + direction * offset + visible.length * 2) % visible.length;
      if (!visible[index]!.disabled) return index;
    }
    return from;
  };
  const edge = (direction: 1 | -1) => {
    const order = visible.map((_, index) => index);
    if (direction < 0) order.reverse();
    return order.find((index) => !visible[index]!.disabled) ?? -1;
  };
  const move = (index: number) => {
    setActive(index);
    scrollTo(index);
  };

  const onListKey = (event: KeyboardEvent) => {
    event.stopPropagation();
    const inSearch = event.target === search.current;
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        if (visible.length) move(step(active, 1));
        return;
      case "ArrowUp":
        event.preventDefault();
        if (visible.length) move(step(active < 0 ? 0 : active, -1));
        return;
      case "Home":
      case "End":
        if (inSearch) return;
        event.preventDefault();
        move(edge(event.key === "Home" ? 1 : -1));
        return;
      case "Enter":
        event.preventDefault();
        choose(active);
        return;
      case " ":
        if (inSearch) return;
        event.preventDefault();
        choose(active);
        return;
      case "Escape":
        event.preventDefault();
        close();
        return;
      case "Tab":
        close();
        return;
    }
    if (inSearch || event.key.length !== 1 || event.ctrlKey || event.metaKey || event.altKey) return;
    const now = performance.now();
    const memory = typeahead.current;
    memory.text = now - memory.at > 600 ? event.key.toLowerCase() : memory.text + event.key.toLowerCase();
    memory.at = now;
    const start = memory.text.length === 1 ? active + 1 : Math.max(active, 0);
    for (let offset = 0; offset < visible.length; offset += 1) {
      const index = (start + offset) % visible.length;
      const choice = visible[index]!;
      if (!choice.disabled && choice.text.toLowerCase().startsWith(memory.text)) return move(index);
    }
  };

  let lastGroup: string | undefined;
  const popover = open && host
    ? createPortal(
        <div
          ref={list}
          id={listId}
          className="fs-select-list"
          role="listbox"
          tabIndex={-1}
          aria-label={label}
          aria-multiselectable={props.multiple || undefined}
          aria-activedescendant={!filterable && active >= 0 ? `${listId}-${active}` : undefined}
          data-fallback={!supportsPopover || undefined}
          {...(supportsPopover ? { popover: "auto" } : {})}
          onKeyDown={onListKey}
          onPointerDown={stop}
          onMouseDown={stop}
          onClick={stop}
          onDoubleClick={stop}
          onContextMenu={stop}
          onWheel={stop}
        >
          {filterable && (
            <div className="fs-select-search">
              <Icon name="search" />
              <input
                ref={search}
                type="text"
                value={query}
                placeholder={t("selectFilter")}
                aria-label={t("selectFilter")}
                aria-controls={`${listId}-options`}
                aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
          )}
          <div className="fs-select-options" id={`${listId}-options`} role="presentation">
            {visible.length === 0 && <p className="fs-select-empty">{t("selectNoMatch")}</p>}
            {visible.map((choice, index) => {
              const header = choice.group !== lastGroup ? choice.group : undefined;
              lastGroup = choice.group;
              const isSelected = selected.has(choice.value);
              return (
                <Fragment key={`${choice.group ?? ""}\u0000${choice.value}\u0000${index}`}>
                  {header && <div className="fs-select-group" role="presentation">{header}</div>}
                  <div
                    id={`${listId}-${index}`}
                    role="option"
                    className="fs-select-option"
                    data-index={index}
                    data-active={index === active || undefined}
                    data-empty={choice.value === "" || undefined}
                    aria-selected={isSelected}
                    aria-disabled={choice.disabled || undefined}
                    title={choice.text}
                    onPointerMove={() => !choice.disabled && index !== active && setActive(index)}
                    onClick={() => choose(index)}
                  >
                    {props.multiple && <span className="fs-select-box" aria-hidden="true"><Icon name="check" /></span>}
                    <span className="fs-select-label">{choice.label}</span>
                    {!props.multiple && <Icon name="check" className="ic fs-select-tick" />}
                  </div>
                </Fragment>
              );
            })}
          </div>
        </div>,
        host,
      )
    : null;

  return (
    <>
      <button
        ref={button}
        type="button"
        id={id}
        title={title}
        style={style}
        disabled={disabled}
        className={["fs-select", className].filter(Boolean).join(" ")}
        data-bare={bare || undefined}
        data-empty={empty || undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={label}
        aria-required={required || undefined}
        onPointerDown={() => {
          dismissedByPress.current = open && supportsPopover;
        }}
        onClick={() => {
          if (dismissedByPress.current) {
            dismissedByPress.current = false;
            return;
          }
          if (open) close();
          else show();
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            show();
          }
        }}
      >
        {trigger ?? (
          <>
            <span className="fs-select-value">{shown}</span>
            <Icon name="chevronDown" className="ic fs-select-chev" />
          </>
        )}
      </button>
      {required && (
        <input
          className="fs-select-proxy"
          tabIndex={-1}
          aria-hidden="true"
          required
          value={props.multiple ? props.value.join(",") : String(props.value ?? "")}
          onChange={() => undefined}
          onFocus={() => button.current?.focus()}
        />
      )}
      {popover}
    </>
  );
}
