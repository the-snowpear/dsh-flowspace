import type { ReactNode } from "react";
import { Icon } from "../icons.tsx";

/** Title block shared by the full-page surfaces (workflow library, run records). */
export function PageHeader({
  title,
  description,
  actions,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="fs-page-head">
      <div className="fs-page-title">
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {actions && <div className="fs-page-actions">{actions}</div>}
    </header>
  );
}

export interface PageTab<T extends string> {
  id: T;
  label: ReactNode;
  count?: number;
}

export function PageTabs<T extends string>({
  tabs,
  value,
  onChange,
  label,
}: {
  tabs: PageTab<T>[];
  value: T;
  onChange: (next: T) => void;
  label?: string;
}) {
  return (
    <div className="fs-page-tabs" role="tablist" aria-label={label}>
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          aria-selected={tab.id === value}
          onClick={() => onChange(tab.id)}
        >
          {tab.label}
          {tab.count !== undefined && <span className="fs-page-tab-count">{tab.count}</span>}
        </button>
      ))}
    </div>
  );
}

/** Compact single-choice filter; replaces a dropdown when every option fits on one line. */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  label,
}: {
  options: { value: T; label: ReactNode }[];
  value: T;
  onChange: (next: T) => void;
  label?: string;
}) {
  return (
    <div className="fs-seg" role="radiogroup" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function PageEmpty({
  icon,
  title,
  description,
  action,
  art,
}: {
  icon: string;
  title: ReactNode;
  description?: ReactNode;
  action?: { label: ReactNode; icon?: string; onClick: () => void };
  /** Optional illustration rendered instead of the icon tile. */
  art?: ReactNode;
}) {
  return (
    <div className="fs-page-empty">
      {art ?? (
        <span className="fs-page-empty-icon">
          <Icon name={icon} />
        </span>
      )}
      <h3>{title}</h3>
      {description && <p>{description}</p>}
      {action && (
        <button type="button" className="button" onClick={action.onClick}>
          {action.icon && <Icon name={action.icon} />}
          <span>{action.label}</span>
        </button>
      )}
    </div>
  );
}
