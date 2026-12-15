import type { ProviderDriverKind, ServerProviderUsageWindow } from "@harpia/contracts";
import { normalizeProviderAccentColor } from "@harpia/client-runtime/state/provider-instance-display";
import {
  collectLimitAccounts,
  type LimitAccount,
  type LimitPresentations,
  paceRemainingPercent,
  remainingPercent,
  resetCountdown,
} from "@harpia/shared/usageLimits";
import { limitsNotice } from "@harpia/shared/usageLimitsCopy";
import type { MessageResolver } from "../../i18n/messages";
import { providerClients } from "../settings/providerDriverMeta";
import { barColor } from "../usage/UsageLimits";

export interface SidebarUsageWindowItem {
  readonly id: string;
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

export function compactWindowLabel(
  window: Pick<ServerProviderUsageWindow, "id" | "label">,
): string {
  const raw = window.label.trim();
  const lower = raw.toLowerCase();
  if (/5\s*-?\s*h|five\s*hour|session/.test(lower) || window.id === "primary") {
    if (/week|7\s*-?\s*d/.test(lower)) return "7d";
    return "5h";
  }
  if (/week|7\s*-?\s*d/.test(lower) || window.id === "secondary") {
    return "7d";
  }
  if (/day|24\s*-?\s*h|daily/.test(lower)) return "24h";
  if (/month|30\s*-?\s*d/.test(lower)) return "30d";
  if (raw.length <= 6) return raw;
  return raw.split(/\s+/)[0]?.slice(0, 6) ?? raw.slice(0, 6);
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
  if (trimmed.length > 0 && trimmed.length <= 8) return trimmed;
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
      return (trimmed || providerClients.get(driver)?.label || String(driver))
        .split(/\s+/)[0]!
        .slice(0, 8);
  }
}

export function selectDisplayWindows(
  windows: readonly ServerProviderUsageWindow[],
): readonly ServerProviderUsageWindow[] {
  if (windows.length <= 2) return windows;
  const primary =
    windows.find((w) => w.id === "primary") ??
    windows.find((w) => w.kind === "session" || /5\s*-?\s*h|session/i.test(w.label)) ??
    windows[0];
  const secondary =
    windows.find((w) => w !== primary && w.id === "secondary") ??
    windows.find(
      (w) => w !== primary && (w.kind === "weekly" || /week|7\s*-?\s*d/i.test(w.label)),
    ) ??
    windows.find((w) => w !== primary);
  return [primary, secondary].filter((w): w is ServerProviderUsageWindow => w !== undefined);
}

function buildSidebarUsageItemsFromAccounts(
  accounts: readonly LimitAccount[],
  now: number,
  nowLabel: string,
): readonly SidebarUsageProviderItem[] {
  const items: SidebarUsageProviderItem[] = [];

  for (const account of accounts) {
    if (limitsNotice(account.limits) !== null) continue;
    const rawWindows = account.limits.windows;
    if (rawWindows.length === 0) continue;

    const selectedWindows = selectDisplayWindows(rawWindows);
    const displayName =
      account.displayName?.trim() ||
      providerClients.get(account.driver)?.label ||
      String(account.driver);

    items.push({
      id: account.key,
      driver: account.driver,
      displayName,
      shortName: shortProviderName(account.driver, displayName),
      color: normalizeProviderAccentColor(account.accentColor) ?? barColor(account.driver),
      accentColor: account.accentColor ?? undefined,
      windows: selectedWindows.map((window) => ({
        id: window.id,
        label: window.label,
        shortLabel: compactWindowLabel(window),
        remaining: remainingPercent(window),
        timeLeft: paceRemainingPercent(window, now),
        compactReset: formatCompactReset(window, now, nowLabel),
      })),
    });
  }

  return items;
}

export function buildSidebarUsageItems(
  presentations: LimitPresentations,
  now: number,
  nowLabel: string,
): readonly SidebarUsageProviderItem[] {
  return buildSidebarUsageItemsFromAccounts(collectLimitAccounts(presentations), now, nowLabel);
}

export function buildSidebarUnavailableUsageProviders(
  presentations: LimitPresentations,
  activeItems: readonly SidebarUsageProviderItem[],
  resolve?: MessageResolver,
): readonly SidebarUnavailableUsageProvider[] {
  const activeIds = new Set(activeItems.map((item) => item.id));
  const seen = new Set<string>();
  const unavailable: SidebarUnavailableUsageProvider[] = [];

  for (const [environmentId, presentation] of presentations) {
    for (const provider of presentation.serverConfig?.providers ?? []) {
      if (!provider.enabled || !provider.installed) continue;
      if (!provider.usageLimits && !DRIVERS_WITH_USAGE_LIMITS.has(String(provider.driver))) {
        continue;
      }
      const key = `${environmentId}:${provider.instanceId}`;
      if (activeIds.has(key) || seen.has(key)) continue;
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
  const validCurrent = currentPinnedIds.filter((id) => availableIds.includes(id)).slice(0, 2);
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
