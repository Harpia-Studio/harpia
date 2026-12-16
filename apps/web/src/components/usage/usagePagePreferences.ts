import { UsageProviderKind } from "@harpia/contracts";
import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "../../hooks/useLocalStorage";

const USAGE_TABS = ["overview", "limits", "actions", "sessions", "scopes"] as const;
export type UsageTab = (typeof USAGE_TABS)[number];

export function isUsageTab(value: unknown): value is UsageTab {
  return typeof value === "string" && (USAGE_TABS as readonly string[]).includes(value);
}

const STORAGE_KEY = "harpia:usage-page-preferences:v1";
const UsagePagePreferencesSchema = Schema.Struct({
  metric: Schema.Literals(["cost", "tokens", "limits"]),
  windowDays: Schema.Literals([1, 7, 30, 90]),
  hiddenProviders: Schema.optional(Schema.Array(UsageProviderKind)),
  tab: Schema.optional(Schema.Literals(["overview", "limits", "actions", "sessions", "scopes"])),
});
export type UsagePagePreferences = typeof UsagePagePreferencesSchema.Type;

const DEFAULT_PREFERENCES: UsagePagePreferences = {
  metric: "limits",
  windowDays: 30,
  tab: "limits",
};

export function resolveInitialUsageTab(
  preferences: UsagePagePreferences,
  searchTab?: UsageTab,
): UsageTab {
  if (searchTab !== undefined) return searchTab;
  if (preferences.tab !== undefined) return preferences.tab;
  return preferences.metric === "limits" ? "limits" : "overview";
}

export function readUsagePagePreferences(): UsagePagePreferences {
  try {
    return getLocalStorageItem(STORAGE_KEY, UsagePagePreferencesSchema) ?? DEFAULT_PREFERENCES;
  } catch (error) {
    console.error("Could not read Usage page preferences.", error);
    return DEFAULT_PREFERENCES;
  }
}

export function saveUsagePagePreferences(preferences: UsagePagePreferences): void {
  try {
    setLocalStorageItem(STORAGE_KEY, preferences, UsagePagePreferencesSchema);
  } catch (error) {
    console.error("Could not save Usage page preferences.", error);
  }
}
