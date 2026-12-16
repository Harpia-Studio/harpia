import { msg } from "gt-react";
import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@harpia/contracts";
import type { UsageChartMetric } from "./UsageProviderChart";
import { resolveShortcutCommand, type ShortcutEventLike } from "../../keybindings";

export type UsageMetric = UsageChartMetric | "limits";
export type UsageTelemetryTab = "actions" | "sessions" | "scopes";
export type UsageTab = "overview" | "limits" | UsageTelemetryTab;

export const METRIC_OPTIONS = [
  { value: "cost", label: msg("Cost"), command: "usage.cost" },
  { value: "tokens", label: msg("Tokens"), command: "usage.tokens" },
  { value: "limits", label: msg("Limits"), command: "usage.limits" },
] as const satisfies readonly { value: UsageMetric; label: string; command: KeybindingCommand }[];

export const TELEMETRY_TAB_OPTIONS = [
  { value: "actions", label: msg("Actions"), command: "usage.actions" },
  { value: "sessions", label: msg("Sessions"), command: "usage.sessions" },
  { value: "scopes", label: msg("Scopes"), command: "usage.scopes" },
] as const satisfies readonly {
  value: UsageTelemetryTab;
  label: string;
  command: KeybindingCommand;
}[];

export const USAGE_TAB_COMMAND_TARGETS = {
  "usage.cost": "overview",
  "usage.tokens": "overview",
  "usage.limits": "limits",
  "usage.actions": "actions",
  "usage.sessions": "sessions",
  "usage.scopes": "scopes",
  "usage.analyst": "scopes",
} as const satisfies Partial<Record<KeybindingCommand, UsageTab>>;

export type UsageTabCommand = keyof typeof USAGE_TAB_COMMAND_TARGETS;

export function resolveUsageTabForCommand(
  command: KeybindingCommand | null | undefined,
): UsageTab | null {
  if (!command) return null;
  return USAGE_TAB_COMMAND_TARGETS[command as UsageTabCommand] ?? null;
}

export const WINDOW_OPTIONS = [
  { days: 1, label: msg("Past 24h"), command: "usage.period.day" },
  { days: 7, label: msg("7 days"), command: "usage.period.week" },
  { days: 30, label: msg("30 days"), command: "usage.period.month" },
  { days: 90, label: msg("90 days"), command: "usage.period.quarter" },
] as const;

export function isUsageShortcutBlockedTarget(target: EventTarget | null): boolean {
  return (
    typeof HTMLElement !== "undefined" &&
    target instanceof HTMLElement &&
    (target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.tagName === "SELECT" ||
      target.isContentEditable ||
      target.closest(
        '[role="dialog"]:not([data-app-modal]), [aria-modal="true"]:not([data-app-modal]), [data-slot$="popup"]:not([data-app-modal])',
      ) !== null)
  );
}

export function resolveUsageShortcut(
  event: ShortcutEventLike & { target: EventTarget | null },
  keybindings: ResolvedKeybindingsConfig,
  options?: { readonly platform?: string },
) {
  if (isUsageShortcutBlockedTarget(event.target)) {
    return null;
  }

  return resolveShortcutCommand(event, keybindings, {
    ...options,
    context: { usagePageOpen: true },
  });
}
