import { ProviderDriverKind, type ServerProviderUsageWindow } from "@harpia/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  compactWindowLabel,
  formatCompactReset,
  nextPinnedUsageIds,
  resolvePinnedUsageItems,
  selectDisplayWindows,
  type SidebarUsageProviderItem,
  usageStatusTone,
} from "./SidebarUsageIndicator.logic";

function makeItem(id: string): SidebarUsageProviderItem {
  return {
    id,
    driver: ProviderDriverKind.make("claudeAgent"),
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

    // Duplicate stored IDs should deduplicate cleanly before toggling
    expect(nextPinnedUsageIds(["claude", "claude"], "claude", all)).toEqual(["claude"]);
  });

  it("caps pinned providers at 2 by replacing the oldest when pinning a 3rd", () => {
    const all = ["claude", "codex", "agy"];
    expect(nextPinnedUsageIds(["claude", "codex"], "agy", all)).toEqual(["codex", "agy"]);
  });

  it("normalizes compact window labels across Claude, Codex monthly, Antigravity pools, and Cursor", () => {
    expect(compactWindowLabel({ id: "primary", kind: "session", label: "5-hour session" })).toBe(
      "5h",
    );
    expect(compactWindowLabel({ id: "secondary", kind: "weekly", label: "Weekly limit" })).toBe(
      "7d",
    );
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

    const picked = selectDisplayWindows([
      makeWindow("extra", "Sonnet 7d", undefined, "weekly"),
      makeWindow("primary", "5-hour session", undefined, "session"),
      makeWindow("secondary", "Weekly", undefined, "weekly"),
    ]);
    expect(picked.map((w) => w.id)).toEqual(["primary", "secondary"]);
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
