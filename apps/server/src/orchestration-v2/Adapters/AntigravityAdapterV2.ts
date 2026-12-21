import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderDriverKind,
  ProviderInstanceId,
  type OrchestrationV2ProviderCapabilities,
  type ProviderSetupError,
  type ServerProviderSkill,
} from "@harpia/contracts";
import {
  AGENT_ARTIFACT_OUTPUT_KEY,
  buildAgentArtifactFromInput,
  type AgentArtifactCardData,
} from "@harpia/shared/agentArtifact";
import type { SelfInvocation } from "@harpia/shared/nodeRuntime";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import * as ProviderHost from "@harpia/provider-core/server/ProviderHost";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@harpia/provider-core/server/runtimeInstructions";
import type { AntigravityAuth } from "../../provider/AntigravityAuth.ts";
import type * as AcpSessionRuntime from "@harpia/provider-acp/server/AcpSessionRuntime";
import { sessionUpdateIsReplay } from "@harpia/provider-acp/server/runtimeModel";
import {
  antigravityAppendsSystemPrompt,
  antigravityPermissionDisposition,
  antigravityPermissionMode,
  antigravityRuntimeModeForSessionMode,
  antigravitySteersWithPrompt,
  applyAntigravityAcpModelSelection,
  buildAntigravityPrompt,
  type AntigravityAcpRuntimeInput,
  waitForAntigravityProfileMcpServers,
} from "../../provider/acp/AntigravityAcpSupport.ts";
import {
  ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
  antigravitySubagentLaunches,
  describeAntigravitySubagentLaunches,
  readAntigravityChildrenAtWork,
  readAntigravityDetachedChildrenAtWork,
  readAntigravityExecutedModel,
  readAntigravityPendingReply,
  readAntigravityPromptBackgroundActivity,
  readAntigravitySubagentTranscript,
} from "../../provider/acp/AntigravityChildWork.ts";
import { readAntigravityClientTextFile } from "../../provider/acp/AntigravityClientFiles.ts";
import { watchAntigravityPromptOutcome } from "../../provider/acp/AntigravityTurnOutcome.ts";
import {
  antigravityApprovalOptions,
  antigravityApprovalPresentation,
  antigravitySwarmAddChildSessionId,
  antigravitySwarmAddModel,
  antigravityToolMayChangeOutlivingSubagents,
  antigravityToolOutlivesPrompt,
  antigravityCommandOutlivesPrompt,
  antigravitySubagentOutput,
  classifyAntigravitySubagentToolCall,
  createAntigravityPromptSteerBoundary,
  extractAntigravityElicitationForm,
  extractAntigravityUserInputQuestion,
  makeAntigravityReadRepair,
  makeAntigravityUpdateStepsPlans,
  makeAntigravityUserInputResponse,
  normalizeAntigravityToolCall,
} from "../../provider/acp/AntigravityProtocol.ts";
import { makeAntigravitySwarmEnricher } from "../../provider/acp/AntigravitySwarm.ts";
import {
  buildAntigravityWorkflowSnapshot,
  detectWorkflowLogTerminalState,
  discoverAntigravityWorkflowLogPath,
  extractAntigravityWorkflowRawOutputText,
  extractAntigravityWorkflowStepIndex,
  extractDeclaredWorkflowPhases,
  isAntigravityBackgroundWorkflowText,
  isAntigravityWorkflowUpdate,
  readAntigravityWorkflowLogTail,
  resolveAntigravityWorkflowLogPath,
  startAntigravityWorkflowLogWatcher,
  type AntigravityWorkflowLogWatcherHandle,
  type AntigravityWorkflowSnapshot,
} from "../../provider/acp/AntigravityWorkflow.ts";
import { isAntigravitySignInRequiredError } from "../../provider/antigravityAuthSupport.ts";
import { resolveAntigravitySkillPrompt } from "../../provider/Drivers/AntigravitySkills.ts";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@harpia/provider-acp/server/adapter";

const ANTIGRAVITY_PROVIDER = ProviderDriverKind.make("antigravity");

const AntigravityProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: true,
  },
  tools: {
    ...AcpProviderCapabilitiesV2.tools,
    supportsMcpTools: true,
    supportsBackgroundWait: true,
  },
  subagents: {
    ...AcpProviderCapabilitiesV2.subagents,
    supportsSubagents: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

/** Thread variables reach the driver here; `makeAntigravityAcpRuntime` never reads them. */
const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

export type AntigravityAdapterV2RuntimeInput = Omit<
  AntigravityAcpRuntimeInput,
  "spawn" | "childProcessSpawner"
> & {
  readonly processEnvironment?: NodeJS.ProcessEnv;
  readonly agentCliShimDir?: string;
  readonly profileMcpLogFile?: string;
};

export interface AntigravityAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly selfInvocation: SelfInvocation;
  readonly makeRuntime: (
    input: AntigravityAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError | ProviderSetupError,
    Scope.Scope
  >;
  readonly withProcess: AntigravityAuth["withProcess"];
  readonly defaultModel: Effect.Effect<string | undefined>;
  readonly supportsNativeGoals?: Effect.Effect<boolean>;
  readonly onSessionStarted?: (
    started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    cwd: string,
    session?: { readonly resumed: boolean },
  ) => Effect.Effect<void>;
  readonly onSessionEvent?: AcpAdapterV2Flavor["onSessionEvent"];
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly continuationRequests?: Parameters<typeof makeAcpAdapterV2>[0]["continuationRequests"];
  /** The agent's GEMINI_HOME. Its session logs show turns that ended on an upstream error. */
  readonly profileDirectory?: string;
  readonly resolveSkills?: (
    cwd: string | null,
  ) => Effect.Effect<ReadonlyArray<ServerProviderSkill>>;
}

/**
 * Native subagent tools report no child session ids, so children stay read-only.
 * Only permission prompts carry the launch; NativeChildWorkQuery matches their ids by this text.
 */
const extractAntigravitySubagentUpdate: NonNullable<AcpAdapterV2Flavor["extractSubagentUpdate"]> = (
  toolCall,
) => {
  if (classifyAntigravitySubagentToolCall(toolCall) !== "subagent") {
    return undefined;
  }
  const status =
    toolCall.status === "failed" ? "failed" : toolCall.status === "pending" ? "pending" : "running";
  const launches = antigravitySubagentLaunches(toolCall.data.rawInput);
  const launch = launches === undefined ? undefined : describeAntigravitySubagentLaunches(launches);
  return {
    nativeTaskId: toolCall.toolCallId,
    prompt:
      launch?.prompt ??
      antigravitySubagentOutput(toolCall) ??
      toolCall.detail ??
      toolCall.title ??
      ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
    title: launch?.title ?? ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
    model: antigravitySwarmAddModel(toolCall),
    status,
    childSessionId: antigravitySwarmAddChildSessionId(toolCall),
    result: status === "failed" ? (antigravitySubagentOutput(toolCall) ?? null) : null,
  };
};

const attachArtifactOutput = (
  rawOutput: unknown,
  artifact: AgentArtifactCardData,
): Record<string, unknown> => {
  if (Predicate.isObject(rawOutput) && !Array.isArray(rawOutput)) {
    return { ...(rawOutput as Record<string, unknown>), [AGENT_ARTIFACT_OUTPUT_KEY]: artifact };
  }
  if (typeof rawOutput === "string" && rawOutput.length > 0) {
    return { output: rawOutput, [AGENT_ARTIFACT_OUTPUT_KEY]: artifact };
  }
  return { [AGENT_ARTIFACT_OUTPUT_KEY]: artifact };
};

const isFailedOrCancelledToolStatus = (status: unknown): boolean =>
  status === "failed" || status === "cancelled" || status === "canceled";

const isTerminalToolStatus = (status: unknown): boolean =>
  status === "completed" || isFailedOrCancelledToolStatus(status);

const sessionCallKey = (sessionId: string, toolCallId: string): string =>
  `${sessionId}\u0000${toolCallId}`;

const ARTIFACT_WRITE_TOOL_NAMES = new Set([
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
]);
const ARTIFACT_WRITE_TOOL_TITLES =
  /^(?:Run(?:ning)?\s+)?(?:write_file|edit_file|write_to_file|replace_file_content)\??$/i;

function isMcpToolCallMeta(meta: unknown): boolean {
  return Predicate.isObject(meta) && !Array.isArray(meta) && meta.is_mcp_tool_call === true;
}

function isArtifactWriteOrEditToolUpdate(update: {
  readonly title?: string | null;
  readonly kind?: string | null;
  readonly _meta?: unknown;
}): boolean {
  if (isMcpToolCallMeta(update._meta)) {
    return false;
  }
  if (update.kind === "edit") {
    return true;
  }
  if (Predicate.isObject(update._meta) && !Array.isArray(update._meta)) {
    const meta = update._meta as Record<string, unknown>;
    for (const key of ["toolName", "tool_name", "tool", "name"]) {
      const value = meta[key];
      if (typeof value === "string" && ARTIFACT_WRITE_TOOL_NAMES.has(value.trim().toLowerCase())) {
        return true;
      }
    }
  }
  return typeof update.title === "string" && ARTIFACT_WRITE_TOOL_TITLES.test(update.title.trim());
}

const MAX_ELIGIBLE_ARTIFACT_CALLS = 256;

export function makeAntigravityArtifactEnricher() {
  const trackedArtifacts = new Map<string, Record<string, unknown>>();
  const eligibleWriteCalls = new Set<string>();
  return {
    enrich(notification: EffectAcpSchema.SessionNotification): EffectAcpSchema.SessionNotification {
      const update = notification.update;
      if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
        return notification;
      }
      if (isMcpToolCallMeta(update._meta)) {
        return notification;
      }
      const key = sessionCallKey(notification.sessionId, update.toolCallId);
      const isTerminal = isTerminalToolStatus(update.status);
      const isEligibleNow = isArtifactWriteOrEditToolUpdate(update);
      if (isEligibleNow && !isTerminal) {
        if (
          !eligibleWriteCalls.has(key) &&
          eligibleWriteCalls.size >= MAX_ELIGIBLE_ARTIFACT_CALLS
        ) {
          const oldest = eligibleWriteCalls.values().next().value;
          if (oldest !== undefined) eligibleWriteCalls.delete(oldest);
        }
        eligibleWriteCalls.add(key);
      }
      const incomingInput =
        Predicate.isObject(update.rawInput) && !Array.isArray(update.rawInput)
          ? (update.rawInput as Record<string, unknown>)
          : undefined;
      let effectiveInput = trackedArtifacts.get(key);
      if (effectiveInput === undefined) {
        const isEligible = isEligibleNow || eligibleWriteCalls.has(key);
        if (
          !isEligible ||
          incomingInput === undefined ||
          !Predicate.isObject(incomingInput.ArtifactMetadata)
        ) {
          if (isTerminal) {
            eligibleWriteCalls.delete(key);
          }
          return notification;
        }
        effectiveInput = incomingInput;
        trackedArtifacts.set(key, effectiveInput);
      } else if (incomingInput !== undefined) {
        effectiveInput = { ...effectiveInput, ...incomingInput };
        trackedArtifacts.set(key, effectiveInput);
      }
      const artifact = buildAgentArtifactFromInput({
        id: update.toolCallId,
        toolName: update.title ?? undefined,
        status: update.status ?? "in_progress",
        input: effectiveInput,
        output: update.rawOutput,
      });
      if (isTerminal || artifact === undefined) {
        trackedArtifacts.delete(key);
        eligibleWriteCalls.delete(key);
      }
      if (artifact === undefined) {
        return notification;
      }
      return {
        ...notification,
        update: {
          ...update,
          rawOutput: attachArtifactOutput(update.rawOutput, artifact),
        },
      };
    },
    clear() {
      trackedArtifacts.clear();
      eligibleWriteCalls.clear();
    },
  };
}

interface AntigravityFlavorServices {
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly host: ProviderHost.ProviderHost["Service"];
}

export function makeAntigravityAcpAdapterFlavor(
  options: AntigravityAdapterV2Options & AntigravityFlavorServices,
): AcpAdapterV2Flavor {
  const { profileDirectory } = options;
  const antigravityClientFileRoots = (cwd: string | null, extraRoots: ReadonlyArray<string>) => [
    ...(cwd === null ? [] : [cwd]),
    ...extraRoots,
    options.host.paths.attachmentsDir,
  ];
  const makeRuntime = Effect.fn("AntigravityAdapterV2.makeRuntime")(
    function* (input: AcpAdapterV2RuntimeInput) {
      const scope = yield* Scope.fork(yield* Effect.scope);
      const profileMcpLogFile =
        profileDirectory === undefined
          ? undefined
          : options.path.join(
              profileDirectory,
              "antigravity-acp",
              "log",
              `acp-server-harpia-${yield* options.random.uuidV4()}.log`,
            );
      let profileMcpChecked = false;
      let stopProfileMcpWait: Deferred.Deferred<void> | undefined;
      const runtime = yield* options
        .withProcess(
          Scope.close(scope, Exit.void),
          options.makeRuntime({
            ...input,
            ...(profileMcpLogFile === undefined ? {} : { profileMcpLogFile }),
            clientFileReads: true,
            sessionSystemPromptAppend: PULL_REQUEST_LINKING_INSTRUCTIONS,
          }),
        )
        .pipe(Effect.provideService(Scope.Scope, scope));
      // Repair keeps state across updates, so each runtime must have one session-update handler.
      const reads = makeAntigravityReadRepair();
      const plans = makeAntigravityUpdateStepsPlans();
      // Served reads and workflow log updates take turns with agent updates.
      const updates = yield* Semaphore.make(1);
      let projectUpdate: Parameters<typeof runtime.handleSessionUpdate>[0] | undefined;

      const antigravityDataDir =
        profileDirectory === undefined
          ? undefined
          : options.path.join(profileDirectory, "antigravity-acp");

      interface TrackedWorkflow {
        readonly callId: string;
        readonly sessionId: string;
        readonly startedAt: string;
        readonly startedAtMs: number;
        description: string;
        stepIndex?: number | undefined;
        declaredPhases: Array<string>;
        logPath?: string | undefined;
        lastLogContent?: string | undefined;
        lastRawOutputText?: string | undefined;
        backgrounded?: boolean | undefined;
        watcher?: AntigravityWorkflowLogWatcherHandle | undefined;
      }

      const trackedWorkflows = new Map<string, TrackedWorkflow>();
      const claimedLogPathsForSession = (sessionId: string, excludeKey: string): Set<string> => {
        const claimed = new Set<string>();
        for (const [key, entry] of trackedWorkflows) {
          if (key !== excludeKey && entry.sessionId === sessionId && entry.logPath !== undefined) {
            claimed.add(entry.logPath);
          }
        }
        return claimed;
      };
      const artifacts = makeAntigravityArtifactEnricher();
      let currentSessionId: string | undefined = input.resumeSessionId;
      let loadingSessionId: string | null = null;
      const swarm = makeAntigravitySwarmEnricher({
        dataDir: antigravityDataDir,
        getConversationId: () => currentSessionId,
      });
      const resetSessionEnrichers = Effect.gen(function* () {
        const active = [...trackedWorkflows.values()];
        trackedWorkflows.clear();
        for (const tracked of active) {
          if (tracked.watcher !== undefined) {
            yield* tracked.watcher.stop.pipe(Effect.ignore);
            tracked.watcher = undefined;
          }
        }
        artifacts.clear();
        swarm.clear();
      });
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          trackedWorkflows.clear();
          artifacts.clear();
          swarm.clear();
        }),
      );

      const attachWorkflowSnapshot = (
        rawOutput: unknown,
        snapshot: AntigravityWorkflowSnapshot,
      ): Record<string, unknown> => {
        if (Predicate.isObject(rawOutput) && !Array.isArray(rawOutput)) {
          return { ...(rawOutput as Record<string, unknown>), __harpiaWorkflow: snapshot };
        }
        if (typeof rawOutput === "string" && rawOutput.length > 0) {
          return { output: rawOutput, __harpiaWorkflow: snapshot };
        }
        return { __harpiaWorkflow: snapshot };
      };

      // Per-update enrichment shares the session notification span.
      const enrichWorkflowNotification = Effect.fnUntraced(function* (
        notification: EffectAcpSchema.SessionNotification,
      ): Effect.fn.Return<EffectAcpSchema.SessionNotification> {
        const update = notification.update;
        if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
          return notification;
        }
        const workflowKey = sessionCallKey(notification.sessionId, update.toolCallId);
        let tracked = trackedWorkflows.get(workflowKey);
        if (tracked === undefined) {
          if (!isAntigravityWorkflowUpdate(update)) {
            return notification;
          }
          const rawInput = Predicate.isObject(update.rawInput)
            ? (update.rawInput as Record<string, unknown>)
            : undefined;
          const initialDescription =
            typeof rawInput?.Description === "string" && rawInput.Description.trim().length > 0
              ? rawInput.Description.trim()
              : typeof rawInput?.description === "string" && rawInput.description.trim().length > 0
                ? rawInput.description.trim()
                : "Workflow";
          const startedAtMs = yield* Clock.currentTimeMillis;
          tracked = {
            callId: update.toolCallId,
            sessionId: notification.sessionId,
            startedAt: DateTime.formatIso(DateTime.makeUnsafe(startedAtMs)),
            startedAtMs,
            description: initialDescription,
            declaredPhases: [],
          };
          trackedWorkflows.set(workflowKey, tracked);
        }

        if (update.rawInput !== undefined) {
          const rawInput = Predicate.isObject(update.rawInput)
            ? (update.rawInput as Record<string, unknown>)
            : undefined;
          const desc =
            typeof rawInput?.Description === "string" && rawInput.Description.trim().length > 0
              ? rawInput.Description.trim()
              : typeof rawInput?.description === "string" && rawInput.description.trim().length > 0
                ? rawInput.description.trim()
                : undefined;
          if (desc !== undefined) {
            tracked.description = desc;
          }
          if (tracked.declaredPhases.length === 0) {
            const extracted = yield* extractDeclaredWorkflowPhases(
              update.rawInput,
              input.cwd,
              antigravityDataDir,
              notification.sessionId,
            );
            if (extracted.length > 0) {
              tracked.declaredPhases = extracted;
            }
          }
        }

        const stepIndex =
          tracked.stepIndex ??
          extractAntigravityWorkflowStepIndex(
            update.toolCallId,
            update.rawInput,
            update.rawOutput,
            update._meta,
            update.content,
          );
        if (stepIndex !== undefined) {
          tracked.stepIndex = stepIndex;
        }

        const isFailedOrCancelled = isFailedOrCancelledToolStatus(update.status);
        const isCompletedStatus = update.status === "completed";
        const isTerminal = isCompletedStatus || isFailedOrCancelled;

        let logPath =
          tracked.logPath ??
          resolveAntigravityWorkflowLogPath(
            update.rawOutput,
            antigravityDataDir,
            notification.sessionId,
            tracked.stepIndex,
            update.content,
          );
        if (logPath === undefined && isTerminal && antigravityDataDir !== undefined) {
          logPath = yield* Effect.promise(() =>
            discoverAntigravityWorkflowLogPath({
              dataDir: antigravityDataDir,
              conversationId: notification.sessionId,
              startedAtMs: tracked.startedAtMs,
              description: tracked.description,
              claimedPaths: claimedLogPathsForSession(notification.sessionId, workflowKey),
            }),
          );
        }
        if (logPath !== undefined) {
          tracked.logPath = logPath;
        }

        const rawOutputText = extractAntigravityWorkflowRawOutputText(
          update.rawOutput,
          update.content,
        );
        if (rawOutputText.length > 0) {
          tracked.lastRawOutputText = rawOutputText;
        }

        let logContent: string | undefined;
        if (isTerminal && logPath !== undefined) {
          logContent = yield* readAntigravityWorkflowLogTail(
            logPath,
            antigravityDataDir,
            notification.sessionId,
          );
          if (logContent !== undefined) {
            tracked.lastLogContent = logContent;
          }
        }

        const isBackgroundText =
          rawOutputText.length > 0 && isAntigravityBackgroundWorkflowText(rawOutputText);
        const terminalCheckText = logContent ?? tracked.lastLogContent ?? rawOutputText;
        const terminalFromLog =
          terminalCheckText.length > 0
            ? detectWorkflowLogTerminalState(terminalCheckText)
            : { isCompleted: false, isFailed: false };

        const keepRunningInBackground =
          isCompletedStatus &&
          !terminalFromLog.isCompleted &&
          !terminalFromLog.isFailed &&
          (isBackgroundText || antigravityDataDir !== undefined);
        if (keepRunningInBackground) {
          tracked.backgrounded = true;
        }

        const shouldFinalize = isFailedOrCancelled || (isTerminal && !keepRunningInBackground);

        if (shouldFinalize) {
          if (tracked.watcher !== undefined) {
            yield* tracked.watcher.stop.pipe(Effect.ignore);
            tracked.watcher = undefined;
          }
          trackedWorkflows.delete(workflowKey);
        }

        const effectiveLogContent =
          logContent ?? tracked.lastLogContent ?? tracked.lastRawOutputText;
        const nowMs = yield* Clock.currentTimeMillis;
        const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
        const durationSeconds = shouldFinalize
          ? Math.max(0, (nowMs - Date.parse(tracked.startedAt)) / 1000)
          : undefined;
        const snapshot = buildAntigravityWorkflowSnapshot({
          toolCall: {
            toolCallId: update.toolCallId,
            title: tracked.description,
            ...(isFailedOrCancelled
              ? { status: "failed" as const }
              : shouldFinalize && isCompletedStatus
                ? { status: "completed" as const }
                : { status: "inProgress" as const }),
            data: {
              ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
              ...(update.rawOutput !== undefined ? { rawOutput: update.rawOutput } : {}),
              ...(update.content !== undefined ? { content: update.content } : {}),
              ...(update._meta !== undefined ? { meta: update._meta } : {}),
            },
          },
          conversationId: notification.sessionId,
          ...(tracked.stepIndex !== undefined ? { stepIndex: tracked.stepIndex } : {}),
          ...(effectiveLogContent !== undefined ? { logContent: effectiveLogContent } : {}),
          declaredPhases: tracked.declaredPhases,
          ...(logPath !== undefined ? { logPath } : {}),
          startedAt: tracked.startedAt,
          ...(shouldFinalize ? { settledAt: nowIso } : {}),
          ...(durationSeconds !== undefined && Number.isFinite(durationSeconds)
            ? { durationSeconds }
            : {}),
        });

        if (!shouldFinalize && antigravityDataDir !== undefined && tracked.watcher === undefined) {
          const watched = tracked;
          watched.watcher = yield* startAntigravityWorkflowLogWatcher({
            scope,
            ...(watched.logPath !== undefined ? { logPath: watched.logPath } : {}),
            getLogPath: () => watched.logPath,
            discoverLogPath: () =>
              discoverAntigravityWorkflowLogPath({
                dataDir: antigravityDataDir,
                conversationId: watched.sessionId,
                startedAtMs: watched.startedAtMs,
                description: watched.description,
                claimedPaths: claimedLogPathsForSession(watched.sessionId, workflowKey),
              }),
            onLogPathDiscovered: (discovered) => {
              watched.logPath = discovered;
            },
            dataDir: antigravityDataDir,
            callId: watched.callId,
            conversationId: watched.sessionId,
            ...(watched.stepIndex !== undefined ? { stepIndex: watched.stepIndex } : {}),
            getDescription: () => watched.description,
            getDeclaredPhases: () => watched.declaredPhases,
            startedAt: watched.startedAt,
            onSnapshot: (liveSnapshot, liveLogContent) => {
              if (liveLogContent !== undefined && liveLogContent.length > 0) {
                watched.lastLogContent = liveLogContent;
              }
              const isFinal = liveSnapshot.state === "completed" || liveSnapshot.state === "failed";
              if (projectUpdate === undefined) {
                if (isFinal) {
                  watched.watcher = undefined;
                  trackedWorkflows.delete(workflowKey);
                }
                return Effect.void;
              }
              const emit = projectUpdate;
              return updates
                .withPermit(
                  Effect.suspend(() => {
                    if (!trackedWorkflows.has(workflowKey)) {
                      return Effect.void;
                    }
                    return emit({
                      sessionId: watched.sessionId,
                      update: {
                        sessionUpdate: "tool_call_update",
                        toolCallId: watched.callId,
                        ...(isFinal
                          ? {
                              status:
                                liveSnapshot.state === "failed"
                                  ? ("failed" as const)
                                  : ("completed" as const),
                            }
                          : {}),
                        rawOutput: { __harpiaWorkflow: liveSnapshot },
                      },
                    }).pipe(
                      Effect.ensuring(
                        isFinal
                          ? Effect.sync(() => {
                              watched.watcher = undefined;
                              trackedWorkflows.delete(workflowKey);
                            })
                          : Effect.void,
                      ),
                    );
                  }),
                )
                .pipe(Effect.ignore);
            },
            onTimeout: () => {
              if (projectUpdate === undefined) {
                watched.watcher = undefined;
                trackedWorkflows.delete(workflowKey);
                return Effect.void;
              }
              const emit = projectUpdate;
              return updates
                .withPermit(
                  Effect.gen(function* () {
                    if (!trackedWorkflows.has(workflowKey)) return;
                    const endMs = yield* Clock.currentTimeMillis;
                    const endIso = DateTime.formatIso(DateTime.makeUnsafe(endMs));
                    const elapsedSeconds = Math.max(
                      0,
                      (endMs - Date.parse(watched.startedAt)) / 1000,
                    );
                    const finalSnapshot = buildAntigravityWorkflowSnapshot({
                      toolCall: {
                        toolCallId: watched.callId,
                        title: watched.description,
                        status: "completed",
                        data: { rawInput: { Description: watched.description } },
                      },
                      conversationId: watched.sessionId,
                      ...(watched.stepIndex !== undefined ? { stepIndex: watched.stepIndex } : {}),
                      ...(watched.lastLogContent !== undefined
                        ? { logContent: watched.lastLogContent }
                        : watched.lastRawOutputText !== undefined
                          ? { logContent: watched.lastRawOutputText }
                          : {}),
                      declaredPhases: watched.declaredPhases,
                      ...(watched.logPath !== undefined ? { logPath: watched.logPath } : {}),
                      startedAt: watched.startedAt,
                      settledAt: endIso,
                      ...(Number.isFinite(elapsedSeconds)
                        ? { durationSeconds: elapsedSeconds }
                        : {}),
                    });
                    yield* emit({
                      sessionId: watched.sessionId,
                      update: {
                        sessionUpdate: "tool_call_update",
                        toolCallId: watched.callId,
                        status: "completed",
                        rawOutput: { __harpiaWorkflow: finalSnapshot },
                      },
                    });
                  }).pipe(
                    Effect.ensuring(
                      Effect.sync(() => {
                        watched.watcher = undefined;
                        trackedWorkflows.delete(workflowKey);
                      }),
                    ),
                  ),
                )
                .pipe(Effect.ignore);
            },
          });
        }

        return {
          ...notification,
          update: {
            ...update,
            ...(keepRunningInBackground ? { status: "in_progress" as const } : {}),
            rawOutput: attachWorkflowSnapshot(update.rawOutput, snapshot),
          },
        };
      });
      return {
        ...runtime,
        handleReadTextFile: (handler) =>
          runtime.handleReadTextFile((request, context) =>
            handler(request, context).pipe(
              Effect.onExit((exit) => {
                const served = reads.attempted(request.path, Exit.isSuccess(exit));
                if (served === undefined || projectUpdate === undefined) return Effect.void;
                return updates
                  .withPermit(
                    projectUpdate({
                      sessionId: served.sessionId,
                      update: {
                        sessionUpdate: "tool_call_update",
                        toolCallId: served.toolCallId,
                        status: "completed",
                      },
                    }),
                  )
                  .pipe(Effect.ignore);
              }),
            ),
          ),
        prompt: Effect.fn("AntigravityAdapterV2.prompt")(function* (
          payload: Parameters<typeof runtime.prompt>[0],
          promptOptions?: Parameters<typeof runtime.prompt>[1],
        ) {
          if (
            !profileMcpChecked &&
            profileDirectory !== undefined &&
            profileMcpLogFile !== undefined
          ) {
            const stopped = yield* Deferred.make<void>();
            stopProfileMcpWait = stopped;
            const ready = yield* waitForAntigravityProfileMcpServers(
              profileDirectory,
              profileMcpLogFile,
            ).pipe(
              Effect.provideService(FileSystem.FileSystem, options.fileSystem),
              Effect.provideService(Path.Path, options.path),
              Effect.as(true),
              Effect.raceFirst(Deferred.await(stopped).pipe(Effect.as(false))),
              Effect.ensuring(Effect.sync(() => (stopProfileMcpWait = undefined))),
            );
            if (!ready) {
              // Stop came before the prompt reached agy, so its cancel had nothing to target.
              if (promptOptions?.dispatched) {
                yield* Deferred.succeed(promptOptions.dispatched, undefined);
              }
              return { stopReason: "cancelled" as const };
            }
            profileMcpChecked = true;
          }
          reads.reset();
          return yield* runtime.prompt(payload, promptOptions);
        }),
        cancel: Effect.suspend(() =>
          stopProfileMcpWait === undefined
            ? Effect.void
            : Deferred.succeed(stopProfileMcpWait, undefined),
        ).pipe(Effect.andThen(runtime.cancel)),
        handleSessionUpdate: (handler) => {
          projectUpdate = handler;
          return runtime.handleSessionUpdate((notification) => {
            const update = plans(reads.repair(notification));
            if (update === undefined) return Effect.void;
            if (sessionUpdateIsReplay(notification) || loadingSessionId !== null) {
              return updates.withPermit(handler(update));
            }
            return updates.withPermit(
              enrichWorkflowNotification(artifacts.enrich(update)).pipe(
                Effect.flatMap((enriched) => swarm.enrich(enriched)),
                Effect.flatMap(handler),
              ),
            );
          });
        },
        newSession: (activationOptions) =>
          resetSessionEnrichers.pipe(
            Effect.andThen(runtime.newSession(activationOptions)),
            Effect.tap((started) =>
              Effect.sync(() => {
                currentSessionId = started.sessionId;
              }),
            ),
          ),
        loadSession: (sessionId, activationOptions) =>
          Effect.suspend(() => {
            loadingSessionId = sessionId;
            return resetSessionEnrichers;
          }).pipe(
            Effect.andThen(runtime.loadSession(sessionId, activationOptions)),
            Effect.tap((loaded) =>
              Effect.sync(() => {
                currentSessionId = loaded.sessionId;
              }),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                if (loadingSessionId === sessionId) {
                  loadingSessionId = null;
                }
              }),
            ),
          ),
        resumeSession: (sessionId, activationOptions) =>
          resetSessionEnrichers.pipe(
            Effect.andThen(runtime.resumeSession(sessionId, activationOptions)),
            Effect.tap((resumed) =>
              Effect.sync(() => {
                currentSessionId = resumed.sessionId;
              }),
            ),
          ),
        forkSession: (sessionId, activationOptions, meta) =>
          resetSessionEnrichers.pipe(
            Effect.andThen(runtime.forkSession(sessionId, activationOptions, meta)),
            Effect.tap((forked) =>
              Effect.sync(() => {
                currentSessionId = forked.sessionId;
              }),
            ),
          ),
        start: () =>
          runtime.start().pipe(
            Effect.tap((started) => {
              currentSessionId = started.sessionId;
              return (
                options.onSessionStarted?.(started, input.cwd, {
                  resumed:
                    input.resumeSessionId !== undefined &&
                    started.sessionId === input.resumeSessionId,
                }) ?? Effect.void
              );
            }),
          ),
      } satisfies typeof runtime;
    },
    Effect.provideService(SecureRandom.SecureRandom, options.random),
    Effect.mapError((cause): EffectAcpErrors.AcpError =>
      cause._tag === "ProviderSetupError"
        ? new EffectAcpErrors.AcpTransportError({ detail: cause.detail, cause })
        : cause,
    ),
  );

  return {
    driver: ANTIGRAVITY_PROVIDER,
    runtimeHarness: "Antigravity",
    capabilities: AntigravityProviderCapabilitiesV2,
    supportsNativeGoals: options.supportsNativeGoals ?? Effect.succeed(false),
    // Agents that advertise HTTP MCP skip the stdio bridge process; others keep stdio.
    mcpOverHttp: true,
    // Antigravity freezes its toolbox per turn, so optional Harpia tools run through `tool_call`.
    deferMcpTools: "proxy",
    sessionCarriesPullRequestLinking: antigravityAppendsSystemPrompt,
    ...(options.resolveSkills === undefined
      ? {}
      : {
          rewriteUserText: (text, turnInput) =>
            resolveAntigravitySkillPrompt(
              text,
              () => options.resolveSkills!(turnInput.runtimePolicy.cwd),
              turnInput.inlineContextLength ?? 0,
            ).pipe(Effect.provideService(FileSystem.FileSystem, options.fileSystem)),
        }),
    makeRuntime,
    buildAttachmentPrompt: ({ text, attachments, resolveAttachmentPath, promptCapabilities }) =>
      buildAntigravityPrompt({
        input: text,
        attachments,
        resolveAttachmentPath,
        promptCapabilities,
      }).pipe(
        Effect.map((blocks) => (text.trim() ? blocks.slice(1) : blocks)),
        Effect.provideService(FileSystem.FileSystem, options.fileSystem),
        Effect.provideService(Path.Path, options.path),
      ),
    // Loading history replays tool calls; resume avoids replay.
    preferResumeSession: true,
    // agy auto-resumes interrupted sessions during startup before session/resume attaches Harpia MCP;
    // cancelling before the restart continuation keeps MCP tools bound to the resumed turn.
    cancelResumedSessionBeforeRestartContinuation: true,
    subagentsIdleOnTurnCompletion: true,
    // A finished background command or timer wakes the agent with no prompt open: it streams a
    // reply and asks for permissions, and no prompt response ever ends that reply.
    enablePostSettleContinuation: true,
    backgroundTasksEndWithProcess: true,
    deferFinalizeForBackgroundWork: true,
    wakeOnDetachedRequest: true,
    replyEndsWithUsageUpdate: true,
    toolOutlivesPrompt: antigravityToolOutlivesPrompt,
    // agy sometimes loses the terminal update or wake for a background command, which would
    // hold the turn in Working forever. 30 minutes still leaves long commands room.
    postSettleCommandHold: {
      timeout: "30 minutes",
      isCommand: antigravityCommandOutlivesPrompt,
    },
    // session/cancel ends the agent's running commands, so only Stop sends it once the prompt
    // has ended. A message sent while a command runs leaves the command alone.
    preserveRuntimeOnSettledInterrupt: true,
    // Recycle agy on explicit Stop so an off-by-one/wedged prompt cannot poison later turns.
    restartRuntimeAfterInterrupt: true,
    // If agy rejects a prompt because the running prompt is still waiting for a permission or
    // question answer, recycle the runtime so later turns can resume instead of wedging forever.
    restartRuntimeAfterPromptError: (error) =>
      isAcpRequestError(error) &&
      /waiting for a permission or question answer/i.test(error.errorMessage),
    // `agy acp` reads a prompt sent mid-turn as a steer; cancel-and-restart killed its subagents.
    steersWithPrompt: antigravitySteersWithPrompt,
    promptSteerBoundary: createAntigravityPromptSteerBoundary,
    ...(options.onSessionEvent === undefined ? {} : { onSessionEvent: options.onSessionEvent }),
    applyModelSelection: Effect.fn("AntigravityAdapterV2.applyModelSelection")(function* ({
      runtime,
      modelSelection,
    }) {
      const defaultModel = yield* options.defaultModel;
      return yield* applyAntigravityAcpModelSelection({
        runtime,
        model:
          modelSelection.model === ANTIGRAVITY_DEFAULT_MODEL ? undefined : modelSelection.model,
        defaultModel,
        mapError: (cause) => cause,
      });
    }),
    sessionModeForPolicy: (policy) => antigravityPermissionMode(policy.runtimeMode),
    runtimeModeForSessionMode: antigravityRuntimeModeForSessionMode,
    clientFileSystem: {
      readTextFile: (request, cwd, extraRoots) =>
        readAntigravityClientTextFile({
          fileSystem: options.fileSystem,
          path: options.path,
          cwd,
          allowedRoots: antigravityClientFileRoots(cwd, extraRoots),
          request,
        }),
    },
    permissionDisposition: antigravityPermissionDisposition,
    approvalOptions: antigravityApprovalOptions,
    approvalPresentation: antigravityApprovalPresentation,
    extractPermissionQuestion: (request) => {
      const question = extractAntigravityUserInputQuestion(request);
      if (question === undefined) return undefined;
      return {
        question,
        respond: (answers) => makeAntigravityUserInputResponse(request, answers),
      };
    },
    extractElicitationForm: extractAntigravityElicitationForm,
    normalizeToolCall: normalizeAntigravityToolCall,
    extractSubagentUpdate: extractAntigravitySubagentUpdate,
    supportsImagePrompts: true,
    compactViaAdvertisedCommand: true,
    requiresSignIn: isAntigravitySignInRequiredError,
    checksVersionAtHandshake: true,
    // Antigravity can leave a prompt open without updates; long tools and approvals pause this.
    promptInactivityTimeout: "15 minutes",
    reportsPerTurnPromptUsage: true,
    geminiPromptUsage: true,
    ...(profileDirectory === undefined
      ? {}
      : {
          // Verify silent prompts shortly after usage_update closes a reply instead of waiting 15m.
          unsettledReplyVerifyGrace: "10 seconds",
          watchPromptOutcome: (sessionId, turnStart) =>
            watchAntigravityPromptOutcome(profileDirectory, sessionId, turnStart),
          subagentsOutlivingPrompt: ({ sessionId, nativeTaskIds, childSessionIds }) =>
            readAntigravityChildrenAtWork({
              profileDirectory,
              rootSessionId: sessionId,
              toolCallIds: nativeTaskIds,
              ...(childSessionIds === undefined ? {} : { childSessionIds }),
            }),
          toolMayChangeOutlivingSubagents: antigravityToolMayChangeOutlivingSubagents,
          outlivingSubagentsAtWork: ({ sessionId }) =>
            readAntigravityDetachedChildrenAtWork({ profileDirectory, rootSessionId: sessionId }),
          readSubagentTranscript: ({
            sessionId,
            nativeTaskId,
            childSessionId,
            launch,
            siblings,
            finalize,
          }) =>
            readAntigravitySubagentTranscript({
              profileDirectory,
              rootSessionId: sessionId,
              nativeTaskId,
              childSessionId,
              launch,
              siblings,
              finalize,
            }),
          hasPendingReply: (sessionId: string) =>
            readAntigravityPendingReply({
              profileDirectory,
              sessionId,
            }),
          readPromptBackgroundActivity: (sessionId: string, agentStartedAt: number) =>
            readAntigravityPromptBackgroundActivity({
              profileDirectory,
              rootSessionId: sessionId,
              agentStartedAt,
            }),
          executedModel: (sessionId: string) =>
            readAntigravityExecutedModel({ profileDirectory, sessionId }),
        }),
  };
}

export const makeAntigravityAdapterV2 = Effect.fn("makeAntigravityAdapterV2")(function* (
  options: AntigravityAdapterV2Options,
) {
  const services: AntigravityFlavorServices = {
    random: yield* SecureRandom.SecureRandom,
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    host: yield* ProviderHost.ProviderHost,
  };
  return yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: makeAntigravityAcpAdapterFlavor({ ...options, ...services }),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
  });
});
