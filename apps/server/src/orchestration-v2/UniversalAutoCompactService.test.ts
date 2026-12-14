import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  resolveAutoCompactThresholdTokens,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { makeClaudeQueryOptions } from "./Adapters/ClaudeAdapterV2.ts";
import { codexThreadRuntimeParams } from "./Adapters/CodexAdapterV2.ts";
import { shouldPrepareBackgroundCompaction } from "./BackgroundCompaction.ts";
import {
  providerOwnsNativeThresholdAutoCompact,
  resolveCompactionCommand,
  shouldTriggerUniversalAutoCompact,
} from "./UniversalAutoCompactService.ts";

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
    // Respects provider's tighter threshold (one-directional rule) so UI never overstates capacity.
    expect(
      resolveAutoCompactThresholdTokens({
        maxTokens: 200_000,
        providerThreshold: 137_000,
        autoCompactEnabled: true,
        autoCompactThresholdPercent: 80,
      }),
    ).toBe(137_000);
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

describe("provider-specific native compaction integration", () => {
  const baseClaudeInput = {
    modelSelection: {
      provider: ProviderDriverKind.make("claudeAgent"),
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-4-6",
    },
    nativeThreadId: "native-thread-1",
    resume: false,
    cwd: "/tmp/project",
  };

  it("delegates Claude Code auto-compact natively via CLAUDE_AUTOCOMPACT_PCT_OVERRIDE and DISABLE_AUTO_COMPACT without conflicting", () => {
    // 1. Universal threshold percent -> CLAUDE_AUTOCOMPACT_PCT_OVERRIDE
    const pctOptions = makeClaudeQueryOptions({
      ...baseClaudeInput,
      autoCompact: { enabled: true, thresholdPercent: 75 },
    });
    expect(pctOptions.settings).toMatchObject({
      env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "75" },
    });

    // 2. Auto-compact disabled -> DISABLE_AUTO_COMPACT=1 + autoCompactEnabled=false
    const disabledOptions = makeClaudeQueryOptions({
      ...baseClaudeInput,
      autoCompact: { enabled: false, thresholdPercent: 75 },
    });
    expect(disabledOptions.settings).toMatchObject({
      autoCompactEnabled: false,
      env: { DISABLE_AUTO_COMPACT: "1" },
    });
    expect(
      (disabledOptions.settings as { readonly env?: Record<string, string> })?.env
        ?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE,
    ).toBeUndefined();

    // 3. Per-instance autoCompactWindow takes precedence over universal percent
    const windowOptions = makeClaudeQueryOptions({
      ...baseClaudeInput,
      settings: {
        enabled: true,
        binaryPath: "claude",
        homePath: "",
        customModels: [],
        autoCompactWindow: "300000",
        idleCompaction: "default",
        launchArgs: "",
      },
      autoCompact: { enabled: true, thresholdPercent: 75 },
    });
    expect(windowOptions.settings).toMatchObject({
      autoCompactWindow: 300_000,
      env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "300000" },
    });
    expect(
      (windowOptions.settings as { readonly env?: Record<string, string> })?.env
        ?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE,
    ).toBeUndefined();

    // 4. Explicit user environment variable is never overwritten
    const userEnvOptions = makeClaudeQueryOptions({
      ...baseClaudeInput,
      environment: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "60" },
      autoCompact: { enabled: true, thresholdPercent: 85 },
    });
    expect(
      (userEnvOptions.settings as { readonly env?: Record<string, string> })?.env
        ?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE,
    ).toBeUndefined();

    // 4b. When --settings points to a file path (string sdkSettings), pass env vars on child environment
    const fileSettingsOptions = makeClaudeQueryOptions({
      ...baseClaudeInput,
      sdkSettings: "/etc/claude/settings.json",
      autoCompact: { enabled: true, thresholdPercent: 75 },
    });
    expect(fileSettingsOptions.settings).toBe("/etc/claude/settings.json");
    expect(fileSettingsOptions.env?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe("75");

    const fileDisabledOptions = makeClaudeQueryOptions({
      ...baseClaudeInput,
      sdkSettings: "/etc/claude/settings.json",
      autoCompact: { enabled: false, thresholdPercent: 75 },
    });
    expect(fileDisabledOptions.env?.DISABLE_AUTO_COMPACT).toBe("1");

    // 5. UniversalAutoCompactService explicitly skips claudeAgent
    expect(providerOwnsNativeThresholdAutoCompact(ProviderDriverKind.make("claudeAgent"))).toBe(
      true,
    );
    expect(providerOwnsNativeThresholdAutoCompact(ProviderDriverKind.make("antigravity"))).toBe(
      false,
    );
    expect(providerOwnsNativeThresholdAutoCompact(ProviderDriverKind.make("acpRegistry"))).toBe(
      false,
    );
  });

  it("configures Codex natively with model_auto_compact_token_limit: 0 when auto-compact is disabled", () => {
    const disabled = codexThreadRuntimeParams({
      threadId: ThreadId.make("thread-1"),
      mcpSession: undefined,
      backgroundCompaction: true,
      autoCompactEnabled: false,
    });
    expect(disabled.config.model_auto_compact_token_limit).toBe(0);
    expect(disabled.config["features.async_compaction"]).toBeUndefined();

    const enabled = codexThreadRuntimeParams({
      threadId: ThreadId.make("thread-1"),
      mcpSession: undefined,
      backgroundCompaction: true,
      autoCompactEnabled: true,
    });
    expect(enabled.config.model_auto_compact_token_limit).toBeUndefined();
    expect(enabled.config["features.async_compaction"]).toBe(true);
  });

  it("resolves /compact for Antigravity/Kiro/Pi/OpenCode, /compress for Gemini CLI, and null when unsupported", () => {
    expect(resolveCompactionCommand([{ name: "compact" }, { name: "help" }])).toBe("/compact");
    expect(resolveCompactionCommand([{ name: "compress" }, { name: "clear" }])).toBe("/compress");
    expect(resolveCompactionCommand([{ name: "help" }, { name: "status" }])).toBeNull();
  });
});

describe("shouldTriggerUniversalAutoCompact", () => {
  const baseInput = {
    driver: ProviderDriverKind.make("antigravity"),
    settings: {
      autoCompactEnabled: true,
      autoCompactThresholdPercent: 80,
    },
    compactionCommand: "/compact" as const,
    isCompactRun: false,
    alreadyCompactedInRun: false,
    hasPendingWork: false,
    tokenUsage: {
      usedTokens: 165_000,
      maxTokens: 200_000,
      updatedAt: "2026-12-13T12:00:00.000Z",
    },
  };

  it("triggers /compact on Antigravity and /compress on Gemini CLI (acpRegistry) at threshold", () => {
    expect(shouldTriggerUniversalAutoCompact(baseInput)).toEqual({
      shouldCompact: true,
      commandText: "/compact",
      thresholdTokens: 160_000,
      usedTokens: 165_000,
    });

    expect(
      shouldTriggerUniversalAutoCompact({
        ...baseInput,
        driver: ProviderDriverKind.make("acpRegistry"),
        compactionCommand: "/compress",
      }),
    ).toEqual({
      shouldCompact: true,
      commandText: "/compress",
      thresholdTokens: 160_000,
      usedTokens: 165_000,
    });
  });

  it("never triggers external /compact on Claude Code (avoids double compaction)", () => {
    expect(
      shouldTriggerUniversalAutoCompact({
        ...baseInput,
        driver: ProviderDriverKind.make("claudeAgent"),
      }).shouldCompact,
    ).toBe(false);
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

  it("prevents compaction loops, oscillation after large summaries, stale usage, and unsupported agents", () => {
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
      shouldTriggerUniversalAutoCompact({ ...baseInput, compactionCommand: null }).shouldCompact,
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
    // Anti-oscillation: if prior compaction left 162k tokens on a 200k window, 170k (+8k < 16k 8% growth) waits!
    expect(
      shouldTriggerUniversalAutoCompact({
        ...baseInput,
        latestCompactionAt: "2026-12-13T11:55:00.000Z",
        latestCompactionAfterTokens: 162_000,
        tokenUsage: {
          usedTokens: 170_000,
          maxTokens: 200_000,
          updatedAt: "2026-12-13T12:00:00.000Z",
        },
      }).shouldCompact,
    ).toBe(false);
    // Once context grows meaningfully past prior compaction (+16k on 200k window), it triggers again cleanly!
    expect(
      shouldTriggerUniversalAutoCompact({
        ...baseInput,
        latestCompactionAt: "2026-12-13T11:55:00.000Z",
        latestCompactionAfterTokens: 162_000,
        tokenUsage: {
          usedTokens: 178_000,
          maxTokens: 200_000,
          updatedAt: "2026-12-13T12:00:00.000Z",
        },
      }).shouldCompact,
    ).toBe(true);
    // When an ACP agent (e.g. Gemini CLI) omits afterTokenCount, require >= 2 completed runs before re-triggering.
    expect(
      shouldTriggerUniversalAutoCompact({
        ...baseInput,
        driver: ProviderDriverKind.make("acpRegistry"),
        compactionCommand: "/compress",
        latestCompactionAt: "2026-12-13T11:55:00.000Z",
        latestCompactionAfterTokens: null,
        completedRunsSinceLastCompaction: 1,
      }).shouldCompact,
    ).toBe(false);
    expect(
      shouldTriggerUniversalAutoCompact({
        ...baseInput,
        driver: ProviderDriverKind.make("acpRegistry"),
        compactionCommand: "/compress",
        latestCompactionAt: "2026-12-13T11:55:00.000Z",
        latestCompactionAfterTokens: null,
        completedRunsSinceLastCompaction: 2,
      }).shouldCompact,
    ).toBe(true);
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
    expect(
      shouldPrepareBackgroundCompaction(usage, undefined, {
        autoCompactEnabled: true,
        autoCompactThresholdPercent: null,
      }),
    ).toBe(false);

    expect(
      shouldPrepareBackgroundCompaction(usage, undefined, {
        autoCompactEnabled: true,
        autoCompactThresholdPercent: 80,
      }),
    ).toBe(true);

    expect(
      shouldPrepareBackgroundCompaction(usage, undefined, {
        autoCompactEnabled: false,
        autoCompactThresholdPercent: 80,
      }),
    ).toBe(false);
  });
});
