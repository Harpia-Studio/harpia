import type { ComponentPropsWithRef, ReactNode } from "react";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

export interface ButtonProps extends ComponentPropsWithRef<"button"> {
  variant?: ButtonVariant;
  size?: "sm" | "md";
}

export function Button({
  variant = "secondary",
  size = "sm",
  className = "",
  type = "button",
  ...rest
}: ButtonProps) {
  const variantClasses: Record<ButtonVariant, string> = {
    primary: "bg-harpia-accent text-white font-semibold hover:bg-harpia-accent-hover",
    secondary:
      "border border-harpia-border bg-harpia-elevated text-harpia-text hover:border-harpia-accent/60",
    ghost: "text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text",
    danger: "border border-red-500/40 bg-red-500/10 text-red-200 hover:bg-red-500/20",
  };
  const sizeClasses = size === "md" ? "px-3.5 py-2 text-xs" : "px-2.5 py-1.5 text-xs";
  return (
    <button
      type={type}
      className={`inline-flex items-center justify-center gap-1.5 rounded-md disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 ${variantClasses[variant]} ${sizeClasses} ${className}`}
      {...rest}
    />
  );
}

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger";

export function Badge({
  tone = "neutral",
  children,
  className = "",
}: {
  tone?: BadgeTone;
  children: ReactNode;
  className?: string;
}) {
  const toneClasses: Record<BadgeTone, string> = {
    neutral: "bg-harpia-elevated text-harpia-muted border-harpia-border",
    accent: "bg-harpia-accent/15 text-[#ff8a5b] border-harpia-accent/40",
    success: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
    warning: "bg-amber-500/15 text-amber-300 border-amber-500/30",
    danger: "bg-red-500/15 text-red-300 border-red-500/30",
  };
  return (
    <span
      className={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium ${toneClasses[tone]} ${className}`}
    >
      {children}
    </span>
  );
}

export function Input({ className = "", ...rest }: ComponentPropsWithRef<"input">) {
  return (
    <input
      className={`w-full rounded-md border border-harpia-border bg-harpia-bg px-3 py-1.5 text-xs text-harpia-text placeholder:text-harpia-muted disabled:cursor-not-allowed disabled:opacity-50 ${className}`}
      {...rest}
    />
  );
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="rounded-xl border border-dashed border-harpia-border bg-harpia-surface p-6 text-center">
      <p className="text-xs font-semibold text-harpia-text">{title}</p>
      <p className="mt-1 text-xs text-harpia-muted">{description}</p>
      {action ? <div className="mt-3 flex justify-center">{action}</div> : null}
    </div>
  );
}
