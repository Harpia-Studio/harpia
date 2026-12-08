import React, { useState } from "react";
import { ChevronDown, ChevronRight, Loader2 } from "lucide-react";

// --- Switch ---

export interface SwitchProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  label?: string;
  id?: string;
}

export function Switch({ checked, onCheckedChange, disabled, label, id }: SwitchProps) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
        checked
          ? "border-[var(--color-harpia-accent)] bg-[var(--color-harpia-accent)]"
          : "border-[var(--border)] bg-[var(--muted)]"
      }`}
    >
      <span
        className={`pointer-events-none block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform ${
          checked ? "translate-x-4" : "translate-x-0.5"
        }`}
      />
    </button>
  );
}

// --- Checkbox ---

export interface CheckboxProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label?: React.ReactNode;
  disabled?: boolean;
}

export function Checkbox({ checked, onCheckedChange, label, disabled }: CheckboxProps) {
  return (
    <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--foreground)] select-none">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onCheckedChange(e.target.checked)}
        className="h-3.5 w-3.5 rounded border border-[var(--border)] accent-[var(--color-harpia-accent)]"
      />
      {label && <span>{label}</span>}
    </label>
  );
}

// --- Select ---

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps {
  value: string;
  onValueChange: (value: string) => void;
  options: SelectOption[];
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
}

export function Select({
  value,
  onValueChange,
  options,
  disabled,
  className = "",
  ariaLabel,
}: SelectProps) {
  return (
    <select
      aria-label={ariaLabel}
      value={value}
      disabled={disabled}
      onChange={(e) => onValueChange(e.target.value)}
      className={`rounded-md border border-[var(--border)] bg-[var(--input-surface)] px-2.5 py-1.5 text-xs text-[var(--foreground)] focus:border-[var(--color-harpia-accent)] focus:outline-none disabled:opacity-50 ${className}`}
    >
      {options.map((opt) => (
        <option key={opt.value} value={opt.value} disabled={opt.disabled}>
          {opt.label}
        </option>
      ))}
    </select>
  );
}

// --- Textarea ---

export function Textarea({
  className = "",
  ...rest
}: React.ComponentPropsWithRef<"textarea">) {
  return (
    <textarea
      className={`w-full rounded-md border border-[var(--border)] bg-[var(--input-surface)] px-2.5 py-1.5 text-xs text-[var(--foreground)] placeholder:text-[var(--muted-foreground)] focus:border-[var(--color-harpia-accent)] focus:outline-none disabled:opacity-50 ${className}`}
      {...rest}
    />
  );
}

// --- RadioGroup ---

export interface RadioGroupProps {
  value: string;
  onValueChange: (value: string) => void;
  options: { value: string; label: string; description?: string }[];
  name: string;
}

export function RadioGroup({ value, onValueChange, options, name }: RadioGroupProps) {
  return (
    <div role="radiogroup" className="flex flex-col gap-1.5">
      {options.map((opt) => (
        <label
          key={opt.value}
          className={`flex cursor-pointer items-start gap-2 rounded-md border px-2.5 py-2 text-xs ${
            value === opt.value
              ? "border-[var(--color-harpia-accent)] bg-[var(--color-harpia-accent)]/10"
              : "border-[var(--border)] bg-[var(--card)] hover:bg-[var(--muted)]"
          }`}
        >
          <input
            type="radio"
            name={name}
            value={opt.value}
            checked={value === opt.value}
            onChange={() => onValueChange(opt.value)}
            className="mt-0.5 accent-[var(--color-harpia-accent)]"
          />
          <div>
            <div className="font-medium text-[var(--foreground)]">{opt.label}</div>
            {opt.description && (
              <div className="text-[11px] text-[var(--muted-foreground)]">{opt.description}</div>
            )}
          </div>
        </label>
      ))}
    </div>
  );
}

// --- Slider ---

export interface SliderProps {
  value: number;
  min: number;
  max: number;
  step?: number;
  onValueChange: (value: number) => void;
  ariaLabel?: string;
}

export function Slider({ value, min, max, step = 1, onValueChange, ariaLabel }: SliderProps) {
  return (
    <input
      type="range"
      aria-label={ariaLabel}
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(e) => onValueChange(Number(e.target.value))}
      className="h-1.5 w-full cursor-pointer appearance-none rounded-lg bg-[var(--muted)] accent-[var(--color-harpia-accent)]"
    />
  );
}

// --- Tabs ---

export interface TabsProps {
  value: string;
  onValueChange: (value: string) => void;
  items: { value: string; label: React.ReactNode; badge?: number }[];
  className?: string;
}

export function Tabs({ value, onValueChange, items, className = "" }: TabsProps) {
  return (
    <div
      role="tablist"
      className={`inline-flex items-center gap-0.5 rounded-lg border border-[var(--border)] bg-[var(--tab-bar)] p-0.5 ${className}`}
    >
      {items.map((item) => {
        const active = item.value === value;
        return (
          <button
            key={item.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onValueChange(item.value)}
            className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium ${
              active
                ? "bg-[var(--tab-active)] text-[var(--foreground)] shadow-sm"
                : "text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
            }`}
          >
            {item.label}
            {item.badge !== undefined && item.badge > 0 && (
              <span className="harpia-tabular rounded-full bg-[var(--color-harpia-accent)]/20 px-1.5 text-[10px] text-[var(--color-harpia-accent)]">
                {item.badge}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

// --- ToggleGroup ---

export function ToggleGroup({
  value,
  onValueChange,
  options,
}: {
  value: string;
  onValueChange: (value: string) => void;
  options: { value: string; label: React.ReactNode }[];
}) {
  return (
    <div className="inline-flex rounded-md border border-[var(--border)] bg-[var(--card)] p-0.5">
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          onClick={() => onValueChange(opt.value)}
          className={`rounded px-2 py-1 text-[11px] font-medium ${
            opt.value === value
              ? "bg-[var(--color-harpia-accent)] text-white"
              : "text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
          }`}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

// --- Collapsible & Accordion ---

export function Collapsible({
  title,
  defaultOpen = false,
  badge,
  children,
}: {
  title: React.ReactNode;
  defaultOpen?: boolean;
  badge?: React.ReactNode;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="rounded-lg border border-[var(--border)] bg-[var(--card)]">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-[var(--foreground)] hover:bg-[var(--muted)]"
      >
        <span className="flex items-center gap-1.5">
          {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          {title}
        </span>
        {badge}
      </button>
      {open && <div className="border-t border-[var(--border)] px-3 py-2.5">{children}</div>}
    </div>
  );
}

// --- Separator & Progress & LoadingSpinner ---

export function Separator({ orientation = "horizontal" }: { orientation?: "horizontal" | "vertical" }) {
  return orientation === "vertical" ? (
    <div role="separator" aria-orientation="vertical" className="h-4 w-px bg-[var(--border)]" />
  ) : (
    <div role="separator" aria-orientation="horizontal" className="my-2 h-px w-full bg-[var(--border)]" />
  );
}

export function Progress({ value, max = 100 }: { value: number; max?: number }) {
  const pct = Math.max(0, Math.min(100, max > 0 ? (value / max) * 100 : 0));
  return (
    <div
      role="progressbar"
      aria-valuenow={Math.round(pct)}
      aria-valuemin={0}
      aria-valuemax={100}
      className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--muted)]"
    >
      <div
        style={{ width: `${pct}%` }}
        className="h-full rounded-full bg-[var(--color-harpia-accent)] transition-[width] duration-150"
      />
    </div>
  );
}

export function LoadingSpinner({ label }: { label?: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-[var(--muted-foreground)]">
      <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--color-harpia-accent)]" />
      {label && <span>{label}</span>}
    </span>
  );
}

// --- ShortcutKeyCombo & TruncatedSidebarLabel ---

export function ShortcutKeyCombo({ keys }: { keys: string[] }) {
  return (
    <span className="inline-flex items-center gap-0.5">
      {keys.map((k, idx) => (
        <kbd
          key={`${k}-${idx}`}
          className="rounded border border-[var(--border)] bg-[var(--muted)] px-1 py-0.5 font-mono text-[10px] text-[var(--muted-foreground)]"
        >
          {k}
        </kbd>
      ))}
    </span>
  );
}

export function TruncatedSidebarLabel({
  text,
  className = "",
}: {
  text: string;
  className?: string;
}) {
  return (
    <span title={text} className={`block min-w-0 truncate ${className}`}>
      {text}
    </span>
  );
}

// --- ConnectorAvatar & IconStack ---

export function ConnectorAvatar({
  name,
  src,
  size = 24,
}: {
  name: string;
  src?: string | null;
  size?: number;
}) {
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? "")
    .join("");
  if (src) {
    return (
      <img
        src={src}
        alt={name}
        width={size}
        height={size}
        className="rounded-full border border-[var(--border)] object-cover"
        style={{ width: size, height: size }}
      />
    );
  }
  return (
    <span
      style={{ width: size, height: size }}
      className="inline-flex shrink-0 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--muted)] text-[10px] font-semibold text-[var(--foreground)]"
      title={name}
    >
      {initials || "?"}
    </span>
  );
}

export function IconStack({
  items,
  max = 4,
}: {
  items: { id: string; label: string; icon: React.ReactNode }[];
  max?: number;
}) {
  const visible = items.slice(0, max);
  const overflow = items.length - visible.length;
  return (
    <span className="inline-flex items-center -space-x-1.5">
      {visible.map((item) => (
        <span
          key={item.id}
          title={item.label}
          className="inline-flex h-5 w-5 items-center justify-center rounded-full border border-[var(--background)] bg-[var(--muted)] text-[10px]"
        >
          {item.icon}
        </span>
      ))}
      {overflow > 0 && (
        <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full border border-[var(--background)] bg-[var(--card)] px-1 text-[9px] text-[var(--muted-foreground)]">
          +{overflow}
        </span>
      )}
    </span>
  );
}

// --- ColorPicker ---

const DEFAULT_SWATCHES = [
  "#d9531e",
  "#3b82f6",
  "#10b981",
  "#a855f7",
  "#eab308",
  "#ec4899",
  "#06b6d4",
  "#64748b",
];

export function ColorPicker({
  value,
  onChange,
  swatches = DEFAULT_SWATCHES,
}: {
  value: string;
  onChange: (hex: string) => void;
  swatches?: string[];
}) {
  return (
    <div className="inline-flex flex-wrap items-center gap-1.5">
      {swatches.map((hex) => (
        <button
          key={hex}
          type="button"
          aria-label={`Select color ${hex}`}
          onClick={() => onChange(hex)}
          style={{ backgroundColor: hex }}
          className={`h-5 w-5 rounded-full border-2 ${
            value.toLowerCase() === hex.toLowerCase()
              ? "border-white ring-1 ring-[var(--color-harpia-accent)]"
              : "border-transparent"
          }`}
        />
      ))}
    </div>
  );
}

// --- VirtualizedList (fixed-height windowing) ---

export function VirtualizedList<T>({
  items,
  itemHeight,
  height,
  overscan = 6,
  renderItem,
  keyExtractor,
  className = "",
}: {
  items: T[];
  itemHeight: number;
  height: number;
  overscan?: number;
  renderItem: (item: T, index: number) => React.ReactNode;
  keyExtractor: (item: T, index: number) => string;
  className?: string;
}) {
  const [scrollTop, setScrollTop] = useState(0);
  const totalHeight = items.length * itemHeight;
  const startIndex = Math.max(0, Math.floor(scrollTop / itemHeight) - overscan);
  const visibleCount = Math.ceil(height / itemHeight) + overscan * 2;
  const endIndex = Math.min(items.length, startIndex + visibleCount);
  const slice = items.slice(startIndex, endIndex);

  return (
    <div
      style={{ height }}
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
      className={`overflow-y-auto ${className}`}
    >
      <div style={{ height: totalHeight, position: "relative" }}>
        {slice.map((item, offset) => {
          const idx = startIndex + offset;
          return (
            <div
              key={keyExtractor(item, idx)}
              style={{
                position: "absolute",
                top: idx * itemHeight,
                left: 0,
                right: 0,
                height: itemHeight,
              }}
            >
              {renderItem(item, idx)}
            </div>
          );
        })}
      </div>
    </div>
  );
}
