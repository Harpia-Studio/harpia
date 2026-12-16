import { describe, expect, it } from "vite-plus/test";

import { resolveInitialUsageTab } from "./usagePagePreferences";

describe("resolveInitialUsageTab", () => {
  it("prefers searchTab over persisted preferences", () => {
    expect(
      resolveInitialUsageTab({ metric: "limits", windowDays: 30, tab: "actions" }, "sessions"),
    ).toBe("sessions");
  });

  it("preserves persisted telemetry tab even when metric is limits", () => {
    expect(resolveInitialUsageTab({ metric: "limits", windowDays: 30, tab: "actions" })).toBe(
      "actions",
    );
    expect(resolveInitialUsageTab({ metric: "limits", windowDays: 30, tab: "sessions" })).toBe(
      "sessions",
    );
    expect(resolveInitialUsageTab({ metric: "limits", windowDays: 30, tab: "scopes" })).toBe(
      "scopes",
    );
  });

  it("falls back to metric when tab is not persisted", () => {
    expect(resolveInitialUsageTab({ metric: "limits", windowDays: 30 })).toBe("limits");
    expect(resolveInitialUsageTab({ metric: "cost", windowDays: 30 })).toBe("overview");
    expect(resolveInitialUsageTab({ metric: "tokens", windowDays: 30 })).toBe("overview");
  });
});
