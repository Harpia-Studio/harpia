import {
  CommandId,
  MessageId,
  resolveAutoCompactThresholdTokens,
  resolveProjectProviderInstanceEnabled,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurnTokenUsage,
  type RunId,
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

const COMPACT_COMMAND_PATTERN = /^\/compact(?:\s|$)/i;
const UNIVERSAL_AUTO_COMPACT_TEXT = "/compact";

export function shouldTriggerUniversalAutoCompact(input: {
  readonly settings: Pick<ServerSettings, "autoCompactEnabled" | "autoCompactThresholdPercent">;
  readonly providerSupportsCompact: boolean;
  readonly isCompactRun: boolean;
  readonly alreadyCompactedInRun: boolean;
  readonly hasPendingWork: boolean;
  readonly latestCompactionAt?: string | null | undefined;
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
  readonly thresholdTokens: number | null;
  readonly usedTokens: number | null;
} {
  if (
    !input.settings.autoCompactEnabled ||
    input.settings.autoCompactThresholdPercent === null ||
    !input.providerSupportsCompact ||
    input.isCompactRun ||
    input.alreadyCompactedInRun ||
    input.hasPendingWork
  ) {
    return { shouldCompact: false, thresholdTokens: null, usedTokens: null };
  }

  if (
    input.latestCompactionAt != null &&
    input.tokenUsage?.updatedAt != null &&
    Date.parse(input.latestCompactionAt) > Date.parse(input.tokenUsage.updatedAt)
  ) {
    return { shouldCompact: false, thresholdTokens: null, usedTokens: null };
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
    return { shouldCompact: false, thresholdTokens: null, usedTokens: null };
  }

  const thresholdTokens = resolveAutoCompactThresholdTokens({
    maxTokens: maxTokens ?? null,
    providerThreshold: providerThreshold ?? null,
    autoCompactEnabled: input.settings.autoCompactEnabled,
    autoCompactThresholdPercent: input.settings.autoCompactThresholdPercent,
  });

  if (thresholdTokens === null || usedTokens < thresholdTokens) {
    return { shouldCompact: false, thresholdTokens, usedTokens };
  }

  return { shouldCompact: true, thresholdTokens, usedTokens };
}

/**
 * Triggers automatic `/compact` after a completed run on any `/compact`-capable provider
 * when the host's universal `autoCompactThresholdPercent` is reached.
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
      const providerSupportsCompact =
        provider?.slashCommands.some((command) => command.name === "compact") ?? false;
      if (!providerSupportsCompact) {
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
          runStatuses: ["preparing", "starting", "running"],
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

      const latestCompactionAt = records.turnItems.reduce<string | null>((latest, item) => {
        if (item.type !== "compaction" || item.status !== "completed") return latest;
        const iso = DateTime.formatIso(item.completedAt ?? item.updatedAt);
        if (latest === null || Date.parse(iso) > Date.parse(latest)) {
          return iso;
        }
        return latest;
      }, null);

      const decision = shouldTriggerUniversalAutoCompact({
        settings: current,
        providerSupportsCompact,
        isCompactRun,
        alreadyCompactedInRun,
        hasPendingWork,
        latestCompactionAt,
        tokenUsage: latestTurnUsage,
        providerThreadContextUsage: activeProviderThread?.contextUsage ?? null,
      });
      if (!decision.shouldCompact) {
        return;
      }

      yield* Effect.logInfo("universal auto-compaction triggered", {
        threadId,
        runId: completedRun.id,
        providerInstanceId: thread.providerInstanceId,
        usedTokens: decision.usedTokens,
        thresholdTokens: decision.thresholdTokens,
        thresholdPercent: current.autoCompactThresholdPercent,
      });

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:universal-auto-compact:${threadId}:${completedRun.id}`),
        messageId: MessageId.make(`universal-auto-compact:${threadId}:${completedRun.id}`),
        threadId,
        text: UNIVERSAL_AUTO_COMPACT_TEXT,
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
