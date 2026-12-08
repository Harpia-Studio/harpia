import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { X } from "lucide-react";

// --- Dialog ---

export interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: React.ReactNode;
  description?: React.ReactNode;
  children: React.ReactNode;
  maxWidthClass?: string;
  footer?: React.ReactNode;
  hideCloseButton?: boolean;
}

export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  maxWidthClass = "max-w-lg",
  footer,
  hideCloseButton = false,
}: DialogProps) {
  const titleId = useId();
  const descId = useId();

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onOpenChange(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onOpenChange]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onOpenChange(false);
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        aria-describedby={description ? descId : undefined}
        className={`harpia-modal-surface flex w-full ${maxWidthClass} max-h-[88vh] flex-col overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--dialog-surface)] text-[var(--foreground)] shadow-2xl`}
      >
        {(title || !hideCloseButton) && (
          <div className="flex items-start justify-between gap-3 border-b border-[var(--border)] px-5 py-3.5">
            <div className="min-w-0">
              {title && (
                <h2 id={titleId} className="text-sm font-semibold text-[var(--foreground)]">
                  {title}
                </h2>
              )}
              {description && (
                <p id={descId} className="mt-0.5 text-xs text-[var(--muted-foreground)]">
                  {description}
                </p>
              )}
            </div>
            {!hideCloseButton && (
              <button
                type="button"
                aria-label="Close dialog"
                onClick={() => onOpenChange(false)}
                className="rounded-md p-1 text-[var(--muted-foreground)] hover:bg-[var(--muted)] hover:text-[var(--foreground)]"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer && (
          <div className="flex items-center justify-end gap-2 border-t border-[var(--border)] px-5 py-3">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}

// --- Sheet (Edge Drawer) ---

export interface SheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side?: "left" | "right";
  widthClass?: string;
  title?: React.ReactNode;
  modal?: boolean;
  children: React.ReactNode;
}

export function Sheet({
  open,
  onOpenChange,
  side = "right",
  widthClass = "w-[420px] max-w-[90vw]",
  title,
  modal = true,
  children,
}: SheetProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onOpenChange(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onOpenChange]);

  if (!open) return null;

  const sidePosition = side === "left" ? "left-0 border-r" : "right-0 border-l";

  return (
    <div
      className={`fixed inset-0 z-40 ${modal ? "bg-black/45" : "pointer-events-none"}`}
      onMouseDown={(e) => {
        if (modal && e.target === e.currentTarget) onOpenChange(false);
      }}
    >
      <aside
        role="dialog"
        aria-modal={modal}
        className={`pointer-events-auto fixed top-0 bottom-0 ${sidePosition} ${widthClass} flex flex-col border-[var(--border)] bg-[var(--dialog-surface)] text-[var(--foreground)] shadow-2xl`}
      >
        {title && (
          <div className="flex items-center justify-between border-b border-[var(--border)] px-4 py-3">
            <div className="text-sm font-semibold">{title}</div>
            <button
              type="button"
              aria-label="Close drawer"
              onClick={() => onOpenChange(false)}
              className="rounded p-1 text-[var(--muted-foreground)] hover:bg-[var(--muted)] hover:text-[var(--foreground)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
      </aside>
    </div>
  );
}

// --- Popover ---

export interface PopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: React.ReactNode;
  align?: "start" | "end";
  side?: "top" | "bottom";
  className?: string;
  children: React.ReactNode;
}

export function Popover({
  open,
  onOpenChange,
  trigger,
  align = "start",
  side = "bottom",
  className = "",
  children,
}: PopoverProps) {
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        onOpenChange(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onOpenChange(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onOpenChange]);

  const alignClass = align === "end" ? "right-0" : "left-0";
  const sideClass = side === "top" ? "bottom-full mb-1.5" : "top-full mt-1.5";

  return (
    <div ref={rootRef} className="relative inline-flex">
      {trigger}
      {open && (
        <div
          className={`absolute z-50 ${alignClass} ${sideClass} min-w-[180px] rounded-lg border border-[var(--border)] bg-[var(--popover)] p-2 text-[var(--popover-foreground)] shadow-xl ${className}`}
        >
          {children}
        </div>
      )}
    </div>
  );
}

// --- DropdownMenu & ContextMenu ---

export interface MenuItemSpec {
  id: string;
  label: string;
  shortcut?: string;
  icon?: React.ReactNode;
  danger?: boolean;
  disabled?: boolean;
  separatorBefore?: boolean;
  onSelect: () => void;
}

export interface DropdownMenuProps {
  trigger: React.ReactNode;
  items: MenuItemSpec[];
  align?: "start" | "end";
  side?: "top" | "bottom";
}

export function DropdownMenu({
  trigger,
  items,
  align = "end",
  side = "bottom",
}: DropdownMenuProps) {
  const [open, setOpen] = useState(false);

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align={align}
      side={side}
      className="min-w-[200px] p-1"
      trigger={
        <span onClick={() => setOpen((v) => !v)} className="inline-flex">
          {trigger}
        </span>
      }
    >
      <div role="menu" className="flex flex-col gap-0.5">
        {items.map((item) => (
          <React.Fragment key={item.id}>
            {item.separatorBefore && (
              <div className="my-1 h-px bg-[var(--border)]" role="separator" />
            )}
            <button
              type="button"
              role="menuitem"
              disabled={item.disabled}
              onClick={() => {
                setOpen(false);
                item.onSelect();
              }}
              className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs disabled:opacity-40 ${
                item.danger
                  ? "text-red-400 hover:bg-red-500/15"
                  : "text-[var(--popover-foreground)] hover:bg-[var(--muted)]"
              }`}
            >
              <span className="flex items-center gap-2 truncate">
                {item.icon}
                <span className="truncate">{item.label}</span>
              </span>
              {item.shortcut && (
                <kbd className="font-mono text-[10px] text-[var(--muted-foreground)]">
                  {item.shortcut}
                </kbd>
              )}
            </button>
          </React.Fragment>
        ))}
      </div>
    </Popover>
  );
}

export interface ContextMenuProps {
  items: MenuItemSpec[];
  children: React.ReactNode;
  className?: string;
}

export function ContextMenu({ items, children, className = "" }: ContextMenuProps) {
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!pos) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setPos(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPos(null);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [pos]);

  return (
    <div
      className={className}
      onContextMenu={(e) => {
        if (items.length === 0) return;
        e.preventDefault();
        setPos({ x: e.clientX, y: e.clientY });
      }}
    >
      {children}
      {pos && (
        <div
          ref={menuRef}
          role="menu"
          style={{ left: pos.x, top: pos.y }}
          className="fixed z-[70] min-w-[190px] rounded-lg border border-[var(--border)] bg-[var(--popover)] p-1 text-[var(--popover-foreground)] shadow-2xl"
        >
          {items.map((item) => (
            <React.Fragment key={item.id}>
              {item.separatorBefore && (
                <div className="my-1 h-px bg-[var(--border)]" role="separator" />
              )}
              <button
                type="button"
                role="menuitem"
                disabled={item.disabled}
                onClick={() => {
                  setPos(null);
                  item.onSelect();
                }}
                className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs disabled:opacity-40 ${
                  item.danger
                    ? "text-red-400 hover:bg-red-500/15"
                    : "text-[var(--popover-foreground)] hover:bg-[var(--muted)]"
                }`}
              >
                <span className="flex items-center gap-2 truncate">
                  {item.icon}
                  <span className="truncate">{item.label}</span>
                </span>
                {item.shortcut && (
                  <kbd className="font-mono text-[10px] text-[var(--muted-foreground)]">
                    {item.shortcut}
                  </kbd>
                )}
              </button>
            </React.Fragment>
          ))}
        </div>
      )}
    </div>
  );
}

// --- Tooltip ---

export interface TooltipProps {
  content: React.ReactNode;
  children: React.ReactNode;
  side?: "top" | "bottom" | "right";
}

export function Tooltip({ content, children, side = "top" }: TooltipProps) {
  const [visible, setVisible] = useState(false);
  const posClass =
    side === "bottom"
      ? "top-full left-1/2 -translate-x-1/2 mt-1.5"
      : side === "right"
        ? "left-full top-1/2 -translate-y-1/2 ml-2"
        : "bottom-full left-1/2 -translate-x-1/2 mb-1.5";

  return (
    <span
      className="relative inline-flex"
      onMouseEnter={() => setVisible(true)}
      onMouseLeave={() => setVisible(false)}
      onFocus={() => setVisible(true)}
      onBlur={() => setVisible(false)}
    >
      {children}
      {visible && (
        <span
          role="tooltip"
          className={`pointer-events-none absolute z-[80] whitespace-nowrap rounded-md border border-[var(--border)] bg-[var(--popover)] px-2 py-1 text-[11px] text-[var(--popover-foreground)] shadow-lg ${posClass}`}
        >
          {content}
        </span>
      )}
    </span>
  );
}

// --- Toast / Sonner-compatible notification system ---

export type ToastTone = "info" | "success" | "warning" | "error";

export interface ToastItem {
  id: string;
  title: string;
  description?: string;
  tone: ToastTone;
  durationMs: number;
}

type ToastListener = (items: ToastItem[]) => void;

const toastListeners = new Set<ToastListener>();
let toastList: ToastItem[] = [];
let toastSeq = 0;

function emitToasts(): void {
  const snapshot = [...toastList];
  for (const fn of toastListeners) fn(snapshot);
}

export function dismissToast(id: string): void {
  toastList = toastList.filter((t) => t.id !== id);
  emitToasts();
}

export function pushToast(
  title: string,
  options: { description?: string; tone?: ToastTone; durationMs?: number } = {}
): string {
  toastSeq += 1;
  const id = `toast-${toastSeq}`;
  const durationMs = options.durationMs ?? 4200;
  toastList = [
    ...toastList.slice(-4),
    {
      id,
      title,
      description: options.description,
      tone: options.tone ?? "info",
      durationMs,
    },
  ];
  emitToasts();
  if (durationMs > 0) {
    setTimeout(() => dismissToast(id), durationMs);
  }
  return id;
}

export const toast = {
  info: (title: string, description?: string) => pushToast(title, { description, tone: "info" }),
  success: (title: string, description?: string) =>
    pushToast(title, { description, tone: "success" }),
  warning: (title: string, description?: string) =>
    pushToast(title, { description, tone: "warning" }),
  error: (title: string, description?: string) => pushToast(title, { description, tone: "error" }),
  dismiss: dismissToast,
};

export function Toaster() {
  const [items, setItems] = useState<ToastItem[]>(toastList);

  useEffect(() => {
    toastListeners.add(setItems);
    return () => {
      toastListeners.delete(setItems);
    };
  }, []);

  if (items.length === 0) return null;

  const toneStyle: Record<ToastTone, string> = {
    info: "border-[var(--border)]",
    success: "border-emerald-500/40",
    warning: "border-amber-500/40",
    error: "border-red-500/50",
  };

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed right-4 bottom-9 z-[90] flex w-80 flex-col gap-2"
    >
      {items.map((item) => (
        <div
          key={item.id}
          className={`pointer-events-auto flex items-start justify-between gap-2 rounded-lg border bg-[var(--popover)] px-3 py-2.5 text-xs text-[var(--popover-foreground)] shadow-xl ${toneStyle[item.tone]}`}
        >
          <div className="min-w-0">
            <div className="font-medium">{item.title}</div>
            {item.description && (
              <div className="mt-0.5 text-[11px] text-[var(--muted-foreground)]">
                {item.description}
              </div>
            )}
          </div>
          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={() => dismissToast(item.id)}
            className="rounded p-0.5 text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
}

// --- Confirmation Dialog Provider ---

export interface ConfirmOptions {
  title: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

type ConfirmFn = (options: ConfirmOptions) => Promise<boolean>;

const ConfirmContext = createContext<ConfirmFn | null>(null);

export function ConfirmationDialogProvider({ children }: { children: React.ReactNode }) {
  const [pending, setPending] = useState<{
    options: ConfirmOptions;
    resolve: (ok: boolean) => void;
  } | null>(null);

  const confirm = useCallback<ConfirmFn>((options) => {
    return new Promise<boolean>((resolve) => {
      setPending({ options, resolve });
    });
  }, []);

  const settle = (ok: boolean) => {
    if (!pending) return;
    const { resolve } = pending;
    setPending(null);
    resolve(ok);
  };

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      <Dialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) settle(false);
        }}
        title={pending?.options.title}
        description={pending?.options.description}
        maxWidthClass="max-w-md"
        footer={
          <>
            <button
              type="button"
              onClick={() => settle(false)}
              className="rounded-md border border-[var(--border)] px-3 py-1.5 text-xs text-[var(--foreground)] hover:bg-[var(--muted)]"
            >
              {pending?.options.cancelLabel ?? "Cancel"}
            </button>
            <button
              type="button"
              onClick={() => settle(true)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium text-white ${
                pending?.options.danger
                  ? "bg-red-600 hover:bg-red-500"
                  : "bg-[var(--color-harpia-accent)] hover:bg-[var(--color-harpia-accent-hover)]"
              }`}
            >
              {pending?.options.confirmLabel ?? "Confirm"}
            </button>
          </>
        }
      >
        <div className="text-xs text-[var(--muted-foreground)]">
          {pending?.options.description ?? "Are you sure you want to continue?"}
        </div>
      </Dialog>
    </ConfirmContext.Provider>
  );
}

export function useConfirm(): ConfirmFn {
  const fn = useContext(ConfirmContext);
  if (!fn) {
    return async () => true;
  }
  return fn;
}
