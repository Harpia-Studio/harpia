import {
  isProviderAvailable,
  type ProviderDriverKind,
  type ServerProviderUsageWindow,
} from "@harpia/contracts";
import { normalizeProviderAccentColor } from "@harpia/client-runtime/state/provider-instance-display";
import {
  type LimitAccount,
  type LimitPresentations,
  paceRemainingPercent,
  remainingPercent,
  resetCountdown,
} from "@harpia/shared/usageLimits";
import { limitsNotice } from "@harpia/shared/usageLimitsCopy";
import { msg } from "gt-react";
import { m, type MessageResolver } from "../../i18n/messages";
import { providerClients } from "../settings/providerDriverMeta";
import { barColor } from "../usage/UsageLimits";

export interface SidebarUsageWindowItem {
  readonly id: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly label: string;
  readonly shortLabel: string;
  readonly remaining: number;
  readonly timeLeft: number | null;
  readonly compactReset: string | null;
}

export interface SidebarUsageProviderItem {
  readonly id: string;
  readonly driver: ProviderDriverKind;
  readonly displayName: string;
  readonly shortName: string;
  readonly color: string;
  readonly accentColor?: string | undefined;
  readonly windows: readonly SidebarUsageWindowItem[];
}

export interface SidebarUnavailableUsageProvider {
  readonly id: string;
  readonly driver: ProviderDriverKind;
  readonly displayName: string;
  readonly accentColor?: string | undefined;
  readonly needsUsageAccess: boolean;
  readonly notice: string | null;
}

const DRIVERS_WITH_USAGE_LIMITS = new Set<string>([
  "claudeAgent",
  "codex",
  "antigravity",
  "cursor",
  "opencode",
]);

export type UsageStatusTone = "normal" | "warn" | "crit";

export function usageStatusTone(remaining: number): UsageStatusTone {
  if (remaining <= 10) return "crit";
  if (remaining <= 20) return "warn";
  return "normal";
}

function poolPrefix(window: Pick<ServerProviderUsageWindow, "id" | "label">): string {
  const idLower = window.id.toLowerCase();
  const labelLower = window.label.toLowerCase();
  if (idLower.startsWith("3p-") || labelLower.includes("claude and gpt")) return "3P ";
  if (idLower.startsWith("gemini-")) return "G ";
  return "";
}

export function compactWindowLabel(
  window: Pick<ServerProviderUsageWindow, "id" | "label" | "kind">,
  resolve: MessageResolver = m,
): string {
  const raw = window.label.trim();
  const lower = raw.toLowerCase();
  const prefix = poolPrefix(window);

  // Cursor-specific window IDs
  if (window.id === "totalPercentUsed") {
    return resolve(msg({ context: "usage limit covering the whole plan" })`Total`);
  }
  if (window.id === "autoPercentUsed") {
    return resolve(msg({ context: "cursor auto model usage limit" })`Auto`);
  }
  if (window.id === "apiPercentUsed") return "API";

  // Model-scoped Claude weekly buckets (e.g. seven_day_sonnet -> "Sonnet")
  if (window.id.startsWith("seven_day_") && raw.length > 0 && !/^(?:week|7\s*-?\s*d)/i.test(raw)) {
    return raw.length <= 7 ? raw : (raw.split(/\s+/)[0]?.slice(0, 7) ?? raw.slice(0, 7));
  }

  // Check explicit duration / kind BEFORE falling back to primary/secondary IDs
  if (window.kind === "monthly" || /month|30\s*-?\s*d/.test(lower)) return `${prefix}30d`;
  if (window.kind === "weekly" || /week|7\s*-?\s*d/.test(lower)) return `${prefix}7d`;
  if (/24\s*-?\s*h|\b1\s*-?\s*d(?:ay)?\b|\bdaily\b/.test(lower)) return `${prefix}24h`;
  if (window.kind === "session" || /5\s*-?\s*h|five\s*hour|session/.test(lower)) {
    return `${prefix}5h`;
  }
  if (window.id === "primary") return `${prefix}5h`;
  if (window.id === "secondary") return `${prefix}7d`;

  if (raw.length <= 7) return raw;
  return raw.split(/\s+/)[0]?.slice(0, 7) ?? raw.slice(0, 7);
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export function formatCompactReset(
  window: ServerProviderUsageWindow,
  now: number,
  nowLabel: string,
): string | null {
  const countdown = resetCountdown(window, now);
  if (!countdown) return null;
  if (countdown.kind === "now") return nowLabel;
  if (countdown.kind === "momentarily") return "<1m";
  if (countdown.ms >= DAY_MS) {
    return `${Math.floor(countdown.ms / DAY_MS)}d`;
  }
  if (countdown.ms >= HOUR_MS) {
    return `${Math.floor(countdown.ms / HOUR_MS)}h`;
  }
  return `${Math.max(1, Math.floor(countdown.ms / MINUTE_MS))}m`;
}

function shortProviderName(driver: ProviderDriverKind, displayName: string): string {
  const trimmed = displayName.trim();
  const defaultLabel = providerClients.get(driver)?.label;
  const isDefaultName =
    trimmed.length === 0 ||
    trimmed.toLowerCase() === String(driver).toLowerCase() ||
    (defaultLabel !== undefined && trimmed.toLowerCase() === defaultLabel.toLowerCase());

  if (!isDefaultName) {
    const atIndex = trimmed.indexOf("@");
    if (atIndex > 0) return trimmed.slice(0, atIndex);
    return trimmed;
  }

  switch (driver) {
    case "claudeAgent":
      return "Claude";
    case "codex":
      return "Codex";
    case "antigravity":
      return "AGY";
    case "opencode":
      return "OpenCode";
    case "cursor":
      return "Cursor";
    case "grok":
      return "Grok";
    case "pi":
      return "Pi";
    default:
      return (defaultLabel || String(driver)).split(/\s+/)[0]!.slice(0, 8);
  }
}

function filterRedundantWindows(
  driver: ProviderDriverKind,
  windows: readonly ServerProviderUsageWindow[],
): readonly ServerProviderUsageWindow[] {
  if (driver === "cursor") {
    const hasAuto = windows.some((w) => w.id === "autoPercentUsed");
    const hasApi = windows.some((w) => w.id === "apiPercentUsed");
    if (hasAuto && hasApi) {
      return windows.filter((w) => w.id !== "totalPercentUsed");
    }
  }
  return windows;
}

export function selectDisplayWindows<
  T extends Pick<ServerProviderUsageWindow, "id" | "kind" | "label"> & {
    readonly remaining?: number;
  },
>(windows: readonly T[]): readonly T[] {
  if (windows.length <= 2) return windows;
  const primary =
    windows.find((w) => w.id === "primary" || w.id === "five_hour") ??
    windows.find((w) => w.kind === "session" || /5\s*-?\s*h|session/i.test(w.label)) ??
    windows[0];
  const secondary =
    windows.find((w) => w !== primary && (w.id === "secondary" || w.id === "seven_day")) ??
    windows.find(
      (w) => w !== primary && (w.kind === "weekly" || /week|7\s*-?\s*d/i.test(w.label)),
    ) ??
    windows.find((w) => w !== primary);
  return [primary, secondary].filter((w): w is T => w !== undefined);
}

export function buildSidebarUsageItemsFromAccounts(
  accounts: readonly LimitAccount[],
  now: number,
  nowLabel: string,
  resolve?: MessageResolver,
): readonly SidebarUsageProviderItem[] {
  const items: SidebarUsageProviderItem[] = [];

  for (const account of accounts) {
    if (limitsNotice(account.limits) !== null) continue;
    const rawWindows = filterRedundantWindows(account.driver, account.limits.windows);
    if (rawWindows.length === 0) continue;

    const displayName =
      account.displayName?.trim() ||
      account.email?.trim() ||
      providerClients.get(account.driver)?.label ||
      String(account.driver);

    items.push({
      id: account.key,
      driver: account.driver,
      displayName,
      shortName: shortProviderName(account.driver, displayName),
      color: normalizeProviderAccentColor(account.accentColor) ?? barColor(account.driver),
      accentColor: account.accentColor ?? undefined,
      windows: rawWindows.map((window) => ({
        id: window.id,
        kind: window.kind,
        label: window.label,
        shortLabel: compactWindowLabel(window, resolve),
        remaining: remainingPercent(window),
        timeLeft: paceRemainingPercent(window, now),
        compactReset: formatCompactReset(window, now, nowLabel),
      })),
    });
  }

  return items;
}

export function buildSidebarUnavailableUsageProviders(
  presentations: LimitPresentations,
  activeItems: readonly Pick<SidebarUsageProviderItem, "id" | "driver">[],
  resolve?: MessageResolver,
): readonly SidebarUnavailableUsageProvider[] {
  const activeIds = new Set(activeItems.map((item) => item.id));
  const activeDrivers = new Set(activeItems.map((item) => item.driver));
  const seen = new Set<string>();
  const unavailable: SidebarUnavailableUsageProvider[] = [];

  for (const [environmentId, presentation] of presentations) {
    for (const provider of presentation.serverConfig?.providers ?? []) {
      if (!provider.enabled || !provider.installed || !isProviderAvailable(provider)) continue;
      if (!provider.usageLimits && !DRIVERS_WITH_USAGE_LIMITS.has(String(provider.driver))) {
        continue;
      }
      if (
        provider.auth.status === "unauthenticated" &&
        provider.usageLimits?.needsUsageAccess !== true
      ) {
        continue;
      }
      // Already represented with live windows (directly, merged across envs, or via hub)
      if (provider.usageLimits && limitsNotice(provider.usageLimits) === null) continue;
      const key = `${environmentId}:${provider.instanceId}`;
      if (activeIds.has(key) || seen.has(key)) continue;
      // Skip bare unsupported accounts without an actionable message (e.g. API-key-only)
      if (
        provider.usageLimits?.unavailable?.reason === "unsupported" &&
        !provider.usageLimits.unavailable.message
      ) {
        continue;
      }
      // If another environment or hub already provides live limits for this driver, avoid duplicate noise
      if (
        (!provider.usageLimits || provider.usageLimits.unavailable?.reason === "probeFailed") &&
        activeDrivers.has(provider.driver)
      ) {
        continue;
      }
      seen.add(key);

      const displayName =
        provider.displayName?.trim() ||
        providerClients.get(provider.driver)?.label ||
        String(provider.driver);
      const notice = provider.usageLimits ? limitsNotice(provider.usageLimits, resolve) : null;

      unavailable.push({
        id: key,
        driver: provider.driver,
        displayName,
        accentColor: provider.accentColor,
        needsUsageAccess: provider.usageLimits?.needsUsageAccess === true,
        notice,
      });
    }
  }

  return unavailable;
}

export function resolvePinnedUsageItems(
  items: readonly SidebarUsageProviderItem[],
  pinnedIds: readonly string[],
): readonly SidebarUsageProviderItem[] {
  if (items.length === 0) return [];
  const byId = new Map(items.map((item) => [item.id, item] as const));
  const validPinned: SidebarUsageProviderItem[] = [];
  for (const id of pinnedIds) {
    const match = byId.get(id);
    if (match && !validPinned.some((entry) => entry.id === match.id)) {
      validPinned.push(match);
    }
    if (validPinned.length >= 2) break;
  }
  if (validPinned.length > 0) return validPinned;
  return items.slice(0, Math.min(2, items.length));
}

export function nextPinnedUsageIds(
  currentPinnedIds: readonly string[],
  targetId: string,
  availableIds: readonly string[],
): readonly string[] {
  const validCurrent = [
    ...new Set(currentPinnedIds.filter((id) => availableIds.includes(id))),
  ].slice(0, 2);
  const effective = validCurrent.length > 0 ? validCurrent : availableIds.slice(0, 2);
  const existingIndex = effective.indexOf(targetId);

  if (existingIndex !== -1) {
    if (effective.length <= 1) return effective;
    return effective.filter((id) => id !== targetId);
  }
  if (effective.length < 2) {
    return [...effective, targetId];
  }
  return [effective[1]!, targetId];
}
