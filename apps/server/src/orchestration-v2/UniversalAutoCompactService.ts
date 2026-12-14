import {
  CommandId,
  MessageId,
  resolveAutoCompactThresholdTokens,
  resolveProjectProviderInstanceEnabled,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurnTokenUsage,
  type ProviderDriverKind,
  type RunId,
  type ServerProvider,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const COMPACT_COMMAND_PATTERN = /^\/(?:compact|compress)(?:\s|$)/i;
const MIN_POST_COMPACTION_GROWTH_TOKENS = 10_000;
const POST_COMPACTION_GROWTH_RATIO = 0.08;

/**
 * Resolves the native slash command used to compact context on a provider:
 * - `/compact` for Antigravity, Codex, Kiro, Pi, OpenCode, Cursor, Muse, and standard ACP agents.
 * - `/compress` for Gemini CLI (ACP), whose documented context compression command is `/compress`.
 * - `null` when the provider advertises neither (never send `/compact` as raw chat text).
 */
export function resolveCompactionCommand(
  slashCommands: ReadonlyArray<Pick<ServerProvider["slashCommands"][number], "name">>,
): "/compact" | "/compress" | null {
  if (slashCommands.some((command) => command.name === "compact")) {
    return "/compact";
  }
  if (slashCommands.some((command) => command.name === "compress")) {
    return "/compress";
  }
  return null;
}

/**
 * Drivers that natively honor the host's universal percentage threshold inside their own runtime
 * (via env vars or session config) and therefore must NOT receive a competing post-turn `/compact`.
 *
 * Claude Code natively consumes `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` and `DISABLE_AUTO_COMPACT`
 * (and coordinates with `IdleCompactionService` and `BackgroundCompactionService`).
 */
export function providerOwnsNativeThresholdAutoCompact(driver: ProviderDriverKind): boolean {
  return driver === "claudeAgent";
}

export function shouldTriggerUniversalAutoCompact(input: {
  readonly driver: ProviderDriverKind;
  readonly settings: Pick<ServerSettings, "autoCompactEnabled" | "autoCompactThresholdPercent">;
  readonly compactionCommand: "/compact" | "/compress" | null;
  readonly isCompactRun: boolean;
  readonly alreadyCompactedInRun: boolean;
  readonly hasPendingWork: boolean;
  readonly latestCompactionAt?: string | null | undefined;
  readonly latestCompactionAfterTokens?: number | null | undefined;
  readonly completedRunsSinceLastCompaction?: number | undefined;
  readonly tokenUsage:
    | Pick<
        OrchestrationV2ProviderTurnTokenUsage,
        "usedTokens" | "maxTokens" | "autoCompactThreshold" | "updatedAt"
      >
    | null
    | undefined;
  readonly providerThreadContextUsage?:
    | Pick<
        NonNullable<OrchestrationV2ProviderThread["contextUsage"]>,
        "usedTokens" | "maxTokens" | "autoCompactThreshold"
      >
    | null
    | undefined;
}): {
  readonly shouldCompact: boolean;
  readonly commandText: "/compact" | "/compress" | null;
  readonly thresholdTokens: number | null;
  readonly usedTokens: number | null;
} {
  if (
    providerOwnsNativeThresholdAutoCompact(input.driver) ||
    !input.settings.autoCompactEnabled ||
    input.settings.autoCompactThresholdPercent === null ||
    input.compactionCommand === null ||
    input.isCompactRun ||
    input.alreadyCompactedInRun ||
    input.hasPendingWork
  ) {
    return { shouldCompact: false, commandText: null, thresholdTokens: null, usedTokens: null };
  }

  if (
    input.latestCompactionAt != null &&
    input.tokenUsage?.updatedAt != null &&
    Date.parse(input.latestCompactionAt) > Date.parse(input.tokenUsage.updatedAt)
  ) {
    return { shouldCompact: false, commandText: null, thresholdTokens: null, usedTokens: null };
  }

  const usedTokens =
    input.tokenUsage?.usedTokens ?? input.providerThreadContextUsage?.usedTokens ?? null;
  const maxTokens =
    input.tokenUsage?.maxTokens ?? input.providerThreadContextUsage?.maxTokens ?? null;
  const providerThreshold =
    input.tokenUsage?.autoCompactThreshold ??
    input.providerThreadContextUsage?.autoCompactThreshold ??
    null;

  if (usedTokens === null || !Number.isFinite(usedTokens) || usedTokens <= 0) {
    return { shouldCompact: false, commandText: null, thresholdTokens: null, usedTokens: null };
  }

  const thresholdTokens = resolveAutoCompactThresholdTokens({
    maxTokens: maxTokens ?? null,
    providerThreshold: providerThreshold ?? null,
    autoCompactEnabled: input.settings.autoCompactEnabled,
    autoCompactThresholdPercent: input.settings.autoCompactThresholdPercent,
  });

  if (thresholdTokens === null || usedTokens < thresholdTokens) {
    return { shouldCompact: false, commandText: null, thresholdTokens, usedTokens };
  }

  // Anti-oscillation cooldown: if a prior compaction left context near/above threshold,
  // wait for meaningful token growth before compacting again (protects Gemini / ACP sessions).
  if (
    input.latestCompactionAfterTokens != null &&
    Number.isFinite(input.latestCompactionAfterTokens) &&
    input.latestCompactionAfterTokens >= 0
  ) {
    const requiredGrowth = Math.max(
      MIN_POST_COMPACTION_GROWTH_TOKENS,
      maxTokens !== null && Number.isFinite(maxTokens) && maxTokens > 0
        ? Math.floor(maxTokens * POST_COMPACTION_GROWTH_RATIO)
        : 0,
    );
    if (usedTokens < input.latestCompactionAfterTokens + requiredGrowth) {
      return { shouldCompact: false, commandText: null, thresholdTokens, usedTokens };
    }
  } else if (
    input.latestCompactionAt != null &&
    input.completedRunsSinceLastCompaction !== undefined &&
    input.completedRunsSinceLastCompaction < 2
  ) {
    // When an ACP agent (e.g. Gemini CLI) omits `afterTokenCount` on compaction items,
    // require at least 2 completed user runs after compaction before triggering again.
    return { shouldCompact: false, commandText: null, thresholdTokens, usedTokens };
  }

  return {
    shouldCompact: true,
    commandText: input.compactionCommand,
    thresholdTokens,
    usedTokens,
  };
}

/**
 * Triggers automatic `/compact` (or `/compress` for Gemini CLI) after a completed run on
 * providers that do not natively apply the host's percentage threshold in-process.
 * Claude Code is explicitly delegated to native `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` /
 * `DISABLE_AUTO_COMPACT` so it never conflicts with native or cache-aware compaction.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettingsModule.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;

  const evaluateCompletedRun = Effect.fn("UniversalAutoCompactService.evaluateCompletedRun")(
    function* (
      threadId: ThreadId,
      completedRun: { readonly id: RunId; readonly userMessageId: MessageId },
    ) {
      const current = yield* settings.getSettings;
      if (!current.autoCompactEnabled || current.autoCompactThresholdPercent === null) {
        return;
      }

      const thread = yield* projections.getThread(threadId);
      if (
        thread.activeProviderThreadId === null ||
        !resolveProjectProviderInstanceEnabled(current, thread.projectId, thread.providerInstanceId)
      ) {
        return;
      }

      const providers = yield* providerRegistry.getProviders;
      const provider = providers.find(
        (candidate) => candidate.instanceId === thread.providerInstanceId,
      );
      if (provider === undefined || providerOwnsNativeThresholdAutoCompact(provider.driver)) {
        return;
      }

      const compactionCommand = resolveCompactionCommand(provider.slashCommands);
      if (compactionCommand === null) {
        return;
      }

      const records = yield* projections.getThreadRecords(
        threadId,
        [
          "runs",
          "messages",
          "providerThreads",
          "providerTurns",
          "runtimeRequests",
          "turnItems",
          "contextTransfers",
        ],
        {
          messageRunIds: [completedRun.id],
          runStatuses: ["preparing", "starting", "running", "completed"],
          includeLatestRun: true,
          providerThreadIds: [thread.activeProviderThreadId],
          providerTurnThreadIds: [thread.activeProviderThreadId],
          latestProviderTurnUsageOnly: true,
          runtimeRequestStatuses: ["pending"],
          contextTransferStatuses: ["pending"],
        },
      );

      const latestRun = records.runs
        .filter((candidate) => candidate.status !== "cancelled" || candidate.startedAt !== null)
        .reduce<(typeof records.runs)[number] | undefined>(
          (latest, candidate) =>
            latest === undefined || candidate.ordinal > latest.ordinal ? candidate : latest,
          undefined,
        );
      if (latestRun?.id !== completedRun.id || latestRun.status !== "completed") {
        return;
      }

      const userMessage = records.messages.find(
        (candidate) => candidate.id === completedRun.userMessageId,
      );
      const isCompactRun =
        userMessage !== undefined && COMPACT_COMMAND_PATTERN.test(userMessage.text.trim());
      const alreadyCompactedInRun = records.turnItems.some(
        (item) =>
          item.runId === completedRun.id &&
          item.type === "compaction" &&
          item.status === "completed",
      );
      const hasPendingWork =
        records.runs.some(
          (candidate) =>
            candidate.status === "preparing" ||
            candidate.status === "starting" ||
            candidate.status === "running",
        ) ||
        records.runtimeRequests.some((request) => request.status === "pending") ||
        records.contextTransfers.some((transfer) => transfer.status === "pending") ||
        (!latestRun.checkpointId && (yield* orchestrator.hasUnsettledCheckpointCapture(threadId)));

      const activeProviderThread = records.providerThreads.find(
        (candidate) => candidate.id === thread.activeProviderThreadId,
      );
      const latestTurnUsage = records.providerTurns.reduce<
        OrchestrationV2ProviderTurnTokenUsage | undefined
      >((latest, turn) => {
        if (turn.tokenUsage === undefined) return latest;
        if (
          latest === undefined ||
          Date.parse(turn.tokenUsage.updatedAt) >= Date.parse(latest.updatedAt)
        ) {
          return turn.tokenUsage;
        }
        return latest;
      }, undefined);

      const latestCompaction = records.turnItems.reduce<{
        readonly at: string;
        readonly afterTokens: number | null;
      } | null>((latest, item) => {
        if (
          item.type !== "compaction" ||
          item.status !== "completed" ||
          (item.providerThreadId !== null &&
            item.providerThreadId !== thread.activeProviderThreadId)
        ) {
          return latest;
        }
        const iso = DateTime.formatIso(item.completedAt ?? item.updatedAt);
        if (latest === null || Date.parse(iso) > Date.parse(latest.at)) {
          return {
            at: iso,
            afterTokens: item.afterTokenCount ?? null,
          };
        }
        return latest;
      }, null);

      const latestCompactionMs = latestCompaction === null ? null : Date.parse(latestCompaction.at);
      const completedRunsSinceLastCompaction =
        latestCompactionMs === null
          ? undefined
          : records.runs.filter(
              (candidate) =>
                candidate.status === "completed" &&
                candidate.providerThreadId === thread.activeProviderThreadId &&
                candidate.completedAt !== null &&
                DateTime.toEpochMillis(candidate.completedAt) > latestCompactionMs,
            ).length;

      const decision = shouldTriggerUniversalAutoCompact({
        driver: provider.driver,
        settings: current,
        compactionCommand,
        isCompactRun,
        alreadyCompactedInRun,
        hasPendingWork,
        latestCompactionAt: latestCompaction?.at ?? null,
        latestCompactionAfterTokens: latestCompaction?.afterTokens ?? null,
        completedRunsSinceLastCompaction,
        tokenUsage: latestTurnUsage,
        providerThreadContextUsage: activeProviderThread?.contextUsage ?? null,
      });
      if (!decision.shouldCompact || decision.commandText === null) {
        return;
      }

      yield* Effect.logInfo("universal auto-compaction triggered", {
        threadId,
        runId: completedRun.id,
        driver: provider.driver,
        providerInstanceId: thread.providerInstanceId,
        commandText: decision.commandText,
        usedTokens: decision.usedTokens,
        thresholdTokens: decision.thresholdTokens,
        thresholdPercent: current.autoCompactThresholdPercent,
      });

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:universal-auto-compact:${threadId}:${completedRun.id}`),
        messageId: MessageId.make(`universal-auto-compact:${threadId}:${completedRun.id}`),
        threadId,
        text: decision.commandText,
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
        dispatchMode: { type: "start_immediately" },
      });
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("universal auto-compaction skipped", { threadId, cause }),
        ),
      ),
  );

  const start = Effect.fn("UniversalAutoCompactService.start")(function* () {
    const evaluations = yield* FiberMap.make<ThreadId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "completed"
          ? FiberMap.run(
              evaluations,
              event.threadId,
              evaluateCompletedRun(event.threadId, event.payload),
            )
          : Effect.void,
      ),
    );
  });

  return { start };
});
