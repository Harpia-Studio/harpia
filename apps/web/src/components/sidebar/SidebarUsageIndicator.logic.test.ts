import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@harpia/contracts";
import type { LimitAccount, LimitPresentations } from "@harpia/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import {
  buildSidebarUnavailableUsageProviders,
  buildSidebarUsageItemsFromAccounts,
  compactWindowLabel,
  formatCompactReset,
  nextPinnedUsageIds,
  resolvePinnedUsageItems,
  selectDisplayWindows,
  type SidebarUsageProviderItem,
  usageStatusTone,
} from "./SidebarUsageIndicator.logic";

function makeItem(
  id: string,
  driver: ProviderDriverKind = ProviderDriverKind.make("claudeAgent"),
): SidebarUsageProviderItem {
  return {
    id,
    driver,
    displayName: id,
    shortName: id,
    color: "#d97757",
    windows: [],
  };
}

function makeWindow(
  id: string,
  label: string,
  resetsAt?: string,
  kind: ServerProviderUsageWindow["kind"] = "session",
): ServerProviderUsageWindow {
  return {
    id,
    kind,
    label,
    usedPercent: 32,
    ...(resetsAt ? { resetsAt } : {}),
  };
}

function makeServerProvider(
  overrides: Omit<Partial<ServerProvider>, "instanceId"> & {
    readonly instanceId: string;
    readonly driver: ProviderDriverKind;
  },
): ServerProvider {
  return {
    enabled: true,
    installed: true,
    status: "ready",
    checkedAt: "2026-12-15T12:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    auth: { status: "authenticated" },
    ...overrides,
    instanceId: ProviderInstanceId.make(overrides.instanceId),
  } as ServerProvider;
}

describe("SidebarUsageIndicator.logic", () => {
  it("defaults to the first 2 items when no pinned ids are saved", () => {
    const items = [makeItem("claude"), makeItem("codex"), makeItem("agy")];
    expect(resolvePinnedUsageItems(items, []).map((item) => item.id)).toEqual(["claude", "codex"]);
  });

  it("supports pinning down to 1 provider, deduplicates stored pins, and never unpins the last", () => {
    const all = ["claude", "codex", "agy"];
    const afterUnpin = nextPinnedUsageIds(["claude", "codex"], "codex", all);
    expect(afterUnpin).toEqual(["claude"]);

    const cannotUnpinLast = nextPinnedUsageIds(afterUnpin, "claude", all);
    expect(cannotUnpinLast).toEqual(["claude"]);

    expect(nextPinnedUsageIds(["claude", "claude"], "claude", all)).toEqual(["claude"]);
  });

  it("caps pinned providers at 2 by replacing the oldest when pinning a 3rd", () => {
    const all = ["claude", "codex", "agy"];
    expect(nextPinnedUsageIds(["claude", "codex"], "agy", all)).toEqual(["codex", "agy"]);
  });

  it("normalizes compact window labels across Claude, 7-day, daily, Codex monthly, Antigravity pools, and Cursor", () => {
    expect(compactWindowLabel({ id: "primary", kind: "session", label: "5-hour session" })).toBe(
      "5h",
    );
    expect(compactWindowLabel({ id: "secondary", kind: "weekly", label: "Weekly limit" })).toBe(
      "7d",
    );
    expect(compactWindowLabel({ id: "secondary", kind: "weekly", label: "7-day" })).toBe("7d");
    expect(compactWindowLabel({ id: "secondary", kind: "other", label: "7 day limit" })).toBe("7d");
    expect(compactWindowLabel({ id: "daily", kind: "other", label: "Daily" })).toBe("24h");
    expect(compactWindowLabel({ id: "daily", kind: "other", label: "24h" })).toBe("24h");
    expect(compactWindowLabel({ id: "primary", kind: "monthly", label: "Monthly" })).toBe("30d");
    expect(compactWindowLabel({ id: "gemini-5h", kind: "session", label: "Session" })).toBe("G 5h");
    expect(
      compactWindowLabel({ id: "3p-5h", kind: "session", label: "Claude and GPT session" }),
    ).toBe("3P 5h");
    expect(compactWindowLabel({ id: "totalPercentUsed", kind: "monthly", label: "Overall" })).toBe(
      "Total",
    );
    expect(
      compactWindowLabel({ id: "autoPercentUsed", kind: "monthly", label: "Cursor Models" }),
    ).toBe("Auto");
    expect(
      compactWindowLabel({ id: "apiPercentUsed", kind: "monthly", label: "Other Models" }),
    ).toBe("API");

    expect(compactWindowLabel({ id: "seven_day_sonnet", kind: "weekly", label: "Sonnet" })).toBe(
      "Sonnet",
    );
    expect(compactWindowLabel({ id: "seven_day", kind: "weekly", label: "Weekly" })).toBe("7d");

    const claudePicked = selectDisplayWindows([
      makeWindow("seven_day_sonnet", "Sonnet", undefined, "weekly"),
      makeWindow("five_hour", "5h session", undefined, "session"),
      makeWindow("seven_day", "Weekly", undefined, "weekly"),
    ]);
    expect(claudePicked.map((w) => w.id)).toEqual(["five_hour", "seven_day"]);

    const picked = selectDisplayWindows([
      makeWindow("extra", "Sonnet 7d", undefined, "weekly"),
      makeWindow("primary", "5-hour session", undefined, "session"),
      makeWindow("secondary", "Weekly", undefined, "weekly"),
    ]);
    expect(picked.map((w) => w.id)).toEqual(["primary", "secondary"]);
  });

  it("filters Cursor redundant totalPercentUsed and skips accounts requiring usage access", () => {
    const now = Date.parse("2026-12-15T12:00:00.000Z");
    const accounts: readonly LimitAccount[] = [
      {
        key: "env-1:cursor",
        driver: ProviderDriverKind.make("cursor"),
        displayName: "Cursor",
        email: undefined,
        plan: undefined,
        accentColor: undefined,
        environments: [],
        sourceLabel: null,
        redeem: null,
        limits: {
          checkedAt: "2026-12-15T12:00:00.000Z",
          windows: [
            makeWindow("totalPercentUsed", "Overall", undefined, "monthly"),
            makeWindow("autoPercentUsed", "Cursor Models", undefined, "monthly"),
            makeWindow("apiPercentUsed", "Other Models", undefined, "monthly"),
          ],
        },
      },
      {
        key: "env-1:antigravity",
        driver: ProviderDriverKind.make("antigravity"),
        displayName: "Antigravity",
        email: undefined,
        plan: undefined,
        accentColor: undefined,
        environments: [],
        sourceLabel: null,
        redeem: null,
        limits: {
          checkedAt: "2026-12-15T12:00:00.000Z",
          needsUsageAccess: true,
          windows: [makeWindow("gemini-5h", "Session", undefined, "session")],
        },
      },
    ];

    const items = buildSidebarUsageItemsFromAccounts(accounts, now, "now");
    expect(items).toHaveLength(1);
    expect(items[0]?.id).toBe("env-1:cursor");
    expect(items[0]?.windows.map((w) => w.id)).toEqual(["autoPercentUsed", "apiPercentUsed"]);

    // Hub accounts with displayName: null fall back to email so multiple accounts stay distinguishable
    const hubItems = buildSidebarUsageItemsFromAccounts(
      [
        {
          key: "env-1:hub:acc-1",
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: null,
          email: "work@example.com",
          plan: "Max",
          accentColor: undefined,
          environments: [],
          sourceLabel: "CLI Proxy",
          redeem: null,
          limits: {
            checkedAt: "2026-12-15T12:00:00.000Z",
            windows: [makeWindow("five_hour", "Session", undefined, "session")],
          },
        },
        {
          key: "env-1:custom-claude",
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "Claude Personal",
          email: undefined,
          plan: "Max",
          accentColor: undefined,
          environments: [],
          sourceLabel: null,
          redeem: null,
          limits: {
            checkedAt: "2026-12-15T12:00:00.000Z",
            windows: [makeWindow("five_hour", "Session", undefined, "session")],
          },
        },
      ],
      now,
      "now",
    );
    expect(hubItems[0]?.displayName).toBe("work@example.com");
    expect(hubItems[0]?.shortName).toBe("work");
    expect(hubItems[1]?.shortName).toBe("Claude Personal");
  });

  it("lists actionable unavailable providers while skipping unauthenticated, bare unsupported, and duplicate active drivers", () => {
    const env1 = EnvironmentId.make("env-1");
    const env2 = EnvironmentId.make("env-2");
    const presentations: LimitPresentations = new Map([
      [
        env1,
        {
          entry: { target: { label: "Local" } },
          serverConfig: {
            providers: [
              // Antigravity with needsUsageAccess + cached windows: must surface in unavailableItems
              makeServerProvider({
                instanceId: "antigravity",
                driver: ProviderDriverKind.make("antigravity"),
                displayName: "Antigravity",
                usageLimits: {
                  checkedAt: "2026-12-15T12:00:00.000Z",
                  needsUsageAccess: true,
                  windows: [makeWindow("gemini-5h", "Session")],
                },
              }),
              // Unauthenticated CLI with no usageLimits: must be skipped
              makeServerProvider({
                instanceId: "opencode",
                driver: ProviderDriverKind.make("opencode"),
                auth: { status: "unauthenticated" },
              }),
              // Bare unsupported (API-key only, no message): must be skipped
              makeServerProvider({
                instanceId: "codex",
                driver: ProviderDriverKind.make("codex"),
                usageLimits: {
                  checkedAt: "2026-12-15T12:00:00.000Z",
                  windows: [],
                  unavailable: { reason: "unsupported" },
                },
              }),
            ],
          },
        },
      ],
      [
        env2,
        {
          entry: { target: { label: "Remote" } },
          serverConfig: {
            providers: [
              // Already active driver on another env/hub with no local usageLimits: must be skipped
              makeServerProvider({
                instanceId: "claude-remote",
                driver: ProviderDriverKind.make("claudeAgent"),
              }),
            ],
          },
        },
      ],
    ]);

    const activeItems = [makeItem("env-1:claude", ProviderDriverKind.make("claudeAgent"))];
    const unavailable = buildSidebarUnavailableUsageProviders(presentations, activeItems);

    expect(unavailable).toHaveLength(1);
    expect(unavailable[0]?.id).toBe("env-1:antigravity");
    expect(unavailable[0]?.needsUsageAccess).toBe(true);
  });

  it("formats locale-safe compact reset countdowns for now, momentarily, minutes, hours, and days", () => {
    const now = Date.parse("2026-12-15T12:00:00.000Z");
    expect(formatCompactReset(makeWindow("w", "5h", "2026-12-15T12:00:00.000Z"), now, "now")).toBe(
      "now",
    );
    expect(formatCompactReset(makeWindow("w", "5h", "2026-12-15T12:00:30.000Z"), now, "now")).toBe(
      "<1m",
    );
    expect(formatCompactReset(makeWindow("w", "5h", "2026-12-15T12:42:00.000Z"), now, "now")).toBe(
      "42m",
    );
    expect(formatCompactReset(makeWindow("w", "5h", "2026-12-15T15:08:00.000Z"), now, "now")).toBe(
      "3h",
    );
    expect(formatCompactReset(makeWindow("w", "7d", "2026-12-18T12:00:00.000Z"), now, "now")).toBe(
      "3d",
    );
  });

  it("maps remaining percentage to normal, warn, and crit tones", () => {
    expect(usageStatusTone(68)).toBe("normal");
    expect(usageStatusTone(20)).toBe("warn");
    expect(usageStatusTone(10)).toBe("crit");
  });
});
