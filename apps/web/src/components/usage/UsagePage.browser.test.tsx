import {
  EnvironmentId,
  type TelemetryActionsSearchResult,
  type TelemetryOverviewResult,
  type TelemetryScopeListResult,
  type TelemetryScopeReportResult,
  type TelemetrySessionTimelineResult,
} from "@harpia/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { TelemetryOverridesProvider, type TelemetryOverrides } from "../../state/telemetry";
import { UsagePage } from "./UsagePage";

const environmentId = EnvironmentId.make("env-primary");

const sampleOverview: TelemetryOverviewResult = {
  projector: { watermark: 42, headSequence: 42, lag: 0, running: true },
  actionCounts: {
    total: 18,
    completed: 16,
    failed: 2,
    running: 0,
    distinctSessions: 3,
    distinctTools: 5,
  },
  cost: {
    accountingVersion: "1",
    currency: "USD",
    basis: "standard",
    pricingCatalogVersion: "2026-12",
    pricingHash: "abc123",
    pricingAt: 1700000000000,
    throughSequence: 42,
    totalNanoUsd: "4500000000",
    totalUsd: "4.50",
    tokens: {
      inputTokens: 50_000,
      cachedInputTokens: 10_000,
      cacheCreationTokens: 0,
      outputTokens: 12_000,
      reasoningTokens: 0,
    },
    groupBy: "session",
    groups: [],
    coverage: {
      totalRows: 10,
      pricedCount: 10,
      assumedCount: 1,
      unpricedCount: 0,
      conflictCount: 0,
      zeroUntrustedCount: 0,
      missingUsageCount: 0,
      deduplicatedCount: 0,
    },
    assumptions: [
      { code: "standard_reference_rates", detail: "Used standard reference pricing.", count: 1 },
    ],
    issues: [],
  },
  outcomes: {
    totalScopes: 1,
    totalOutcomes: 2,
    acceptedOutcomes: 2,
    pendingOutcomes: 0,
    rejectedOutcomes: 0,
    costPerAcceptedOutcomeNanoUsd: "2250000000",
    costPerAcceptedOutcomeUsd: "2.25",
  },
  ftsAvailable: true,
};

const sampleActions: TelemetryActionsSearchResult = {
  items: [
    {
      seqId: 10,
      id: "act-1",
      threadId: "thread-alpha",
      runId: "run-1",
      turnId: "turn-1",
      providerKind: "claudeAgent",
      toolName: "shell.exec",
      status: "completed",
      inputPreview: "git status",
      outputPreview: "clean",
      exitCode: 0,
      durationMs: 240,
      startedAt: 1700000000000,
      finishedAt: 1700000000240,
      startSequence: 10,
      endSequence: 11,
      stageCount: 2,
    },
  ],
  nextAfterSequence: null,
  hasMore: false,
  ftsAvailable: true,
};

const sampleTimeline: TelemetrySessionTimelineResult = {
  threadId: "thread-alpha",
  throughSequence: 42,
  summary: {
    actionCount: 1,
    failedActionCount: 0,
    totalDurationMs: 240,
    firstSequence: 10,
    lastSequence: 11,
    startedAt: 1700000000000,
    finishedAt: 1700000000240,
    providers: ["claudeAgent"],
    tools: ["shell.exec"],
  },
  actions: sampleActions.items,
  nextAfterSequence: null,
  hasMore: false,
  cost: sampleOverview.cost,
};

const sampleScopes: TelemetryScopeListResult = {
  scopes: [
    {
      id: "scope-baseline-1",
      name: "sprint-baseline",
      description: "Weekly frozen telemetry baseline",
      sessionIds: ["thread-alpha"],
      throughSequence: 42,
      accountingVersion: "1",
      pricingHash: "abc123",
      pricingAt: 1700000000000,
      outcomesHash: null,
      manifestSha256: "deadbeef1234567890abcdef",
      createdAt: 1700000000000,
      outcomes: [
        {
          outcomeId: "out-1",
          outcomeKind: "pull_request",
          acceptedStatus: "accepted",
          threadId: "thread-alpha",
          externalRef: "PR #42",
        },
      ],
    },
  ],
  nextCursor: null,
};

const sampleScopeReport: TelemetryScopeReportResult = {
  scope: sampleScopes.scopes[0]!,
  report: {
    scopeId: "scope-baseline-1",
    cost: sampleOverview.cost,
    outcomes: sampleScopes.scopes[0]!.outcomes,
    totalOutcomes: 1,
    acceptedCount: 1,
    pendingCount: 0,
    rejectedCount: 0,
    costPerAcceptedOutcomeNanoUsd: "4500000000",
    costPerAcceptedOutcomeUsd: "4.50",
  },
};

function createReadyOverrides(patch: Partial<TelemetryOverrides> = {}): TelemetryOverrides {
  return {
    overview: { status: "ready", data: sampleOverview, error: null, isPending: false },
    searchActions: { status: "ready", data: sampleActions, error: null, isPending: false },
    actionDetail: { status: "idle", data: null, error: null, isPending: false },
    sessionTimeline: { status: "ready", data: sampleTimeline, error: null, isPending: false },
    listScopes: { status: "ready", data: sampleScopes, error: null, isPending: false },
    scopeReport: { status: "ready", data: sampleScopeReport, error: null, isPending: false },
    createScope: vi.fn().mockResolvedValue(AsyncResult.success(sampleScopes.scopes[0]!)),
    exportAtel: vi.fn().mockResolvedValue(
      AsyncResult.success({
        relativeUrl: "/api/assets/signed-token/sprint-baseline.atel",
        expiresAt: 1_800_000_000_000,
        filename: "sprint-baseline.atel",
        sha256: "abcdef1234567890",
        byteLength: 15,
        counts: { actions: 1, costLedger: 1, scopes: 1, scopeOutcomes: 1 },
      }),
    ),
    launchHarnessAnalyst: vi.fn().mockResolvedValue(undefined),
    ...patch,
  };
}

describe("UsagePage", () => {
  it("navigates across Overview, Limits, Actions, Sessions, and Scopes tabs", async () => {
    localStorage.clear();
    const onSearchChange = vi.fn();
    await using _screen = await render(
      <TelemetryOverridesProvider value={createReadyOverrides()}>
        <UsagePage
          search={{ tab: "overview", env: environmentId }}
          onSearchChange={onSearchChange}
        />
      </TelemetryOverridesProvider>,
      { router: "/usage" },
    );

    await expect
      .element(page.getByRole("tab", { name: "Overview" }))
      .toHaveAttribute("aria-selected", "true");

    await page.getByRole("tab", { name: "Limits" }).click();
    await expect
      .element(page.getByRole("tab", { name: "Limits" }))
      .toHaveAttribute("aria-selected", "true");

    await page.getByRole("tab", { name: "Actions" }).click();
    await expect.element(page.getByText("shell.exec")).toBeVisible();

    await page.getByRole("tab", { name: "Sessions" }).click();
    await expect.element(page.getByLabelText("Session ID")).toBeVisible();

    await page.getByRole("tab", { name: "Scopes" }).click();
    await expect.element(page.getByText("Immutable telemetry scopes")).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "sprint-baseline" })).toBeVisible();
  });

  it("opens the Limits tab directly from tab=limits deep link", async () => {
    localStorage.clear();
    await using _screen = await render(
      <TelemetryOverridesProvider value={createReadyOverrides()}>
        <UsagePage search={{ tab: "limits", env: environmentId }} />
      </TelemetryOverridesProvider>,
      { router: "/usage?tab=limits" },
    );

    await expect
      .element(page.getByRole("tab", { name: "Limits" }))
      .toHaveAttribute("aria-selected", "true");
  });

  it("renders graceful METHOD_NOT_FOUND fallback on Actions tab for older servers", async () => {
    localStorage.clear();
    const overrides = createReadyOverrides({
      searchActions: { status: "unsupported", data: null, error: null, isPending: false },
    });

    await using _screen = await render(
      <TelemetryOverridesProvider value={overrides}>
        <UsagePage search={{ tab: "actions", env: environmentId }} />
      </TelemetryOverridesProvider>,
      { router: "/usage?tab=actions" },
    );

    await expect
      .element(page.getByText("Agent telemetry is not available on this server"))
      .toBeVisible();
  });

  it("renders scope list, Export .atel button, and launches 1-click Harness Analyst", async () => {
    localStorage.clear();
    const launchHarnessAnalyst = vi.fn().mockResolvedValue(undefined);
    const overrides = createReadyOverrides({ launchHarnessAnalyst });

    await using _screen = await render(
      <TelemetryOverridesProvider value={overrides}>
        <UsagePage search={{ tab: "scopes", env: environmentId }} />
      </TelemetryOverridesProvider>,
      { router: "/usage?tab=scopes" },
    );

    await expect.element(page.getByRole("heading", { name: "sprint-baseline" })).toBeVisible();
    await expect.element(page.getByText("PR #42")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Export .atel" })).toBeVisible();

    const analystButton = page.getByRole("button", { name: "Harness Analyst" });
    await expect.element(analystButton).toBeVisible();
    await analystButton.click();

    await vi.waitFor(() => expect(launchHarnessAnalyst).toHaveBeenCalledTimes(1));
    const [call] = launchHarnessAnalyst.mock.calls[0]!;
    expect(call.scope.id).toBe("scope-baseline-1");
    expect(call.prompt).toContain("scope-baseline-1");
    expect(call.prompt).toContain("harpia_telemetry_scopes");
    expect(call.prompt).toContain("harpia_telemetry_search_actions");
    expect(call.prompt).toContain("harpia_telemetry_session");
    expect(call.prompt).toContain("harpia_telemetry_cost");
  });
});
