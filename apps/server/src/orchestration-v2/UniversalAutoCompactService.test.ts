import { DEFAULT_SERVER_SETTINGS, resolveAutoCompactThresholdTokens } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { shouldPrepareBackgroundCompaction } from "./BackgroundCompaction.ts";
import { shouldTriggerUniversalAutoCompact } from "./UniversalAutoCompactService.ts";

describe("resolveAutoCompactThresholdTokens", () => {
  it("computes percentage threshold universally when configured and enabled", () => {
    expect(
      resolveAutoCompactThresholdTokens({
        maxTokens: 200_000,
        providerThreshold: 190_000,
        autoCompactEnabled: true,
        autoCompactThresholdPercent: 80,
      }),
    ).toBe(160_000);
  });

  it("falls back to provider threshold when universal percent is null", () => {
    expect(
      resolveAutoCompactThresholdTokens({
        maxTokens: 200_000,
        providerThreshold: 175_000,
        autoCompactEnabled: true,
        autoCompactThresholdPercent: null,
      }),
    ).toBe(175_000);
  });

  it("returns null when auto-compact is disabled", () => {
    expect(
      resolveAutoCompactThresholdTokens({
        maxTokens: 200_000,
        providerThreshold: 175_000,
        autoCompactEnabled: false,
        autoCompactThresholdPercent: 80,
      }),
    ).toBeNull();
  });

  it("clamps out-of-range percentages safely", () => {
    expect(
      resolveAutoCompactThresholdTokens({
        maxTokens: 100_000,
        providerThreshold: null,
        autoCompactEnabled: true,
        autoCompactThresholdPercent: 20,
      }),
    ).toBe(50_000);
    expect(
      resolveAutoCompactThresholdTokens({
        maxTokens: 100_000,
        providerThreshold: null,
        autoCompactEnabled: true,
        autoCompactThresholdPercent: 120,
      }),
    ).toBe(98_000);
  });
});

describe("shouldTriggerUniversalAutoCompact", () => {
  const baseInput = {
    settings: {
      autoCompactEnabled: true,
      autoCompactThresholdPercent: 80,
    },
    providerSupportsCompact: true,
    isCompactRun: false,
    alreadyCompactedInRun: false,
    hasPendingWork: false,
    tokenUsage: {
      usedTokens: 165_000,
      maxTokens: 200_000,
      updatedAt: "2026-12-13T12:00:00.000Z",
    },
  };

  it("triggers when usage meets or exceeds the configured universal percentage", () => {
    const decision = shouldTriggerUniversalAutoCompact(baseInput);
    expect(decision).toEqual({
      shouldCompact: true,
      thresholdTokens: 160_000,
      usedTokens: 165_000,
    });
  });

  it("does not trigger when using provider default (null percent) or disabled", () => {
    expect(
      shouldTriggerUniversalAutoCompact({
        ...baseInput,
        settings: {
          autoCompactEnabled: DEFAULT_SERVER_SETTINGS.autoCompactEnabled,
          autoCompactThresholdPercent: DEFAULT_SERVER_SETTINGS.autoCompactThresholdPercent,
        },
      }).shouldCompact,
    ).toBe(false);

    expect(
      shouldTriggerUniversalAutoCompact({
        ...baseInput,
        settings: { autoCompactEnabled: false, autoCompactThresholdPercent: 80 },
      }).shouldCompact,
    ).toBe(false);
  });

  it("prevents compaction loops and respects pending work or unsupported providers", () => {
    expect(
      shouldTriggerUniversalAutoCompact({ ...baseInput, isCompactRun: true }).shouldCompact,
    ).toBe(false);
    expect(
      shouldTriggerUniversalAutoCompact({ ...baseInput, alreadyCompactedInRun: true })
        .shouldCompact,
    ).toBe(false);
    expect(
      shouldTriggerUniversalAutoCompact({ ...baseInput, hasPendingWork: true }).shouldCompact,
    ).toBe(false);
    expect(
      shouldTriggerUniversalAutoCompact({ ...baseInput, providerSupportsCompact: false })
        .shouldCompact,
    ).toBe(false);
    expect(
      shouldTriggerUniversalAutoCompact({
        ...baseInput,
        tokenUsage: {
          usedTokens: 159_999,
          maxTokens: 200_000,
          updatedAt: "2026-12-13T12:00:00.000Z",
        },
      }).shouldCompact,
    ).toBe(false);
    // Stale pre-compaction usage must never re-trigger auto-compact.
    expect(
      shouldTriggerUniversalAutoCompact({
        ...baseInput,
        latestCompactionAt: "2026-12-13T12:05:00.000Z",
      }).shouldCompact,
    ).toBe(false);
  });
});

describe("shouldPrepareBackgroundCompaction with universal settings", () => {
  const usage = {
    usedTokens: 105_000,
    maxTokens: 200_000,
    autoCompactThreshold: 190_000,
    updatedAt: "2026-12-13T00:00:00.000Z",
  };

  it("uses universal threshold percent when set and disables when autoCompactEnabled is false", () => {
    // At 190k threshold, 65% is 123.5k -> does not prepare.
    expect(
      shouldPrepareBackgroundCompaction(usage, undefined, {
        autoCompactEnabled: true,
        autoCompactThresholdPercent: null,
      }),
    ).toBe(false);

    // At 80% of 200k (= 160k), 65% is 104k -> prepares at 105k!
    expect(
      shouldPrepareBackgroundCompaction(usage, undefined, {
        autoCompactEnabled: true,
        autoCompactThresholdPercent: 80,
      }),
    ).toBe(true);

    // When disabled, never prepares.
    expect(
      shouldPrepareBackgroundCompaction(usage, undefined, {
        autoCompactEnabled: false,
        autoCompactThresholdPercent: 80,
      }),
    ).toBe(false);
  });
});
