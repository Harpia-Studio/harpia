// oxlint-disable effecttsgo/node-builtin-import -- Streaming SSO CLI execution requires spawn(shell:false) with incremental stdout/stderr pipes and explicit signal cleanup.
import * as NodeChildProcess from "node:child_process";
import {
  CommandId,
  ThreadId,
  type VaultAuditActor,
  type VaultAuditOutcome,
  type VaultCliProfileMetadata,
  VaultOperationError,
  type VaultRespondSsoChallengeInput,
  type VaultRunCliInput,
  type VaultRunCommandResult,
  type VaultSsoChallenge,
  VaultSsoChallengeId,
  type VaultSsoChallengeStatus,
  type VaultSsoChallengeStreamEvent,
  type VaultStartCliSsoLoginInput,
} from "@harpia/contracts";
import * as IdAllocator from "@harpia/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { scrubText, type ScrubTarget } from "./VaultScrubber.ts";
import { VaultService, type VaultActorContext } from "./VaultService.ts";
import {
  buildSsoCliArgs,
  createSsoParseState,
  expandTrustedAuthOrigins,
  feedSsoOutputChunk,
  type IncrementalSsoParseState,
  isUrlAllowedByOrigins,
} from "./VaultSsoParsers.ts";

const MAX_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_SSO_TIMEOUT_MS = 600_000;
const DEFAULT_HANDOFF_WAIT_MS = 8_000;
const START_LOGIN_WAIT_MS = 5_000;
const HANDOFF_CODE_GRACE_MS = 150;
const KILL_ESCALATION_MS = 2_000;
const TERMINAL_RETENTION_MS = 30_000;

export type VaultSsoAutoLoginOutcome =
  | { readonly status: "approved" }
  | { readonly status: "captcha_fallback"; readonly detail: string }
  | { readonly status: "failed"; readonly detail: string };

export interface VaultSsoAutoLoginExecutor {
  readonly execute: (input: {
    readonly challenge: VaultSsoChallenge;
    readonly allowedAuthOrigins: ReadonlyArray<string>;
  }) => Effect.Effect<VaultSsoAutoLoginOutcome, VaultOperationError>;
}

export class VaultSsoAutoLoginService extends Context.Service<
  VaultSsoAutoLoginService,
  VaultSsoAutoLoginExecutor
>()("harpia/vault/VaultSsoBroker/VaultSsoAutoLoginService") {}

export interface VaultSsoProfileResolution {
  readonly profile: VaultCliProfileMetadata;
  readonly childEnv: Record<string, string>;
  readonly scrubTargets: ReadonlyArray<ScrubTarget>;
  readonly hasWebCredential: boolean;
  readonly hasActivePasskey: boolean;
  readonly allowedAuthOrigins: ReadonlyArray<string>;
}

export interface VaultSsoAuditEntryInput {
  readonly actor: VaultAuditActor;
  readonly threadId?: string | undefined;
  readonly action: string;
  readonly targetName: string;
  readonly scope: string;
  readonly outcome: VaultAuditOutcome;
  readonly detail?: string | undefined;
}

export type VaultRunSsoCliInput = VaultRunCliInput & {
  readonly waitMode?: "blocking" | "async_handoff" | undefined;
  readonly handoffWaitMs?: number | undefined;
  readonly challengeTimeoutMs?: number | undefined;
};

export interface VaultSsoChallengeFilter {
  readonly allowedProjectIds?: ReadonlySet<string> | null | undefined;
  readonly includeGlobal?: boolean | undefined;
}

export class VaultSsoBroker extends Context.Service<
  VaultSsoBroker,
  {
    readonly runSsoCli: (
      input: VaultRunSsoCliInput,
      actorCtx?: VaultActorContext,
    ) => Effect.Effect<VaultRunCommandResult, VaultOperationError>;
    readonly startCliSsoLogin: (
      input: VaultStartCliSsoLoginInput,
      actorCtx?: VaultActorContext,
    ) => Effect.Effect<VaultSsoChallenge, VaultOperationError>;
    readonly respondSsoChallenge: (
      input: VaultRespondSsoChallengeInput,
      actorCtx?: VaultActorContext,
    ) => Effect.Effect<VaultSsoChallenge, VaultOperationError>;
    readonly subscribeChallenges: (
      filter?: VaultSsoChallengeFilter,
    ) => Stream.Stream<VaultSsoChallengeStreamEvent>;
    readonly getActiveChallenges: () => Effect.Effect<ReadonlyArray<VaultSsoChallenge>>;
  }
>()("harpia/vault/VaultSsoBroker") {}

interface PublishedSnapshot {
  readonly seq: number;
  readonly challenges: ReadonlyArray<VaultSsoChallenge>;
}

interface ActiveChallengeEntry {
  challenge: VaultSsoChallenge;
  readonly allowedAuthOrigins: ReadonlyArray<string>;
  readonly scrubTargets: ReadonlyArray<ScrubTarget>;
  readonly child: NodeChildProcess.ChildProcess;
  readonly completionDeferred: Deferred.Deferred<VaultRunCommandResult, VaultOperationError>;
  readonly handoffDeferred: Deferred.Deferred<VaultRunCommandResult, VaultOperationError>;
  parseState: IncrementalSsoParseState;
  readonly stdoutChunks: Array<Buffer>;
  readonly stderrChunks: Array<Buffer>;
  stdoutBytes: number;
  stderrBytes: number;
  timedOut: boolean;
  settled: boolean;
  childExited: boolean;
  handoffResolved: boolean;
  expiryFiber: Fiber.Fiber<void, never> | null;
  killFiber: Fiber.Fiber<void, never> | null;
  graceFiber: Fiber.Fiber<void, never> | null;
  evictFiber: Fiber.Fiber<void, never> | null;
}

const isVaultOperationError = Schema.is(VaultOperationError);

function vaultError(code: VaultOperationError["code"], detail: string): VaultOperationError {
  return new VaultOperationError({ code, detail });
}

function isTerminalStatus(status: VaultSsoChallengeStatus): boolean {
  return (
    status === "approved" || status === "cancelled" || status === "expired" || status === "failed"
  );
}

function isActiveStatus(status: VaultSsoChallengeStatus): boolean {
  return !isTerminalStatus(status);
}

function filterChallenges(
  challenges: ReadonlyArray<VaultSsoChallenge>,
  filter?: VaultSsoChallengeFilter,
): ReadonlyArray<VaultSsoChallenge> {
  const allowed = filter?.allowedProjectIds;
  if (allowed === undefined || allowed === null) {
    const includeGlobal = filter?.includeGlobal ?? true;
    return includeGlobal
      ? challenges
      : challenges.filter((challenge) => challenge.scope !== "global");
  }
  const includeGlobal = filter?.includeGlobal ?? false;
  return challenges.filter(
    (challenge) =>
      (includeGlobal && challenge.scope === "global") ||
      (challenge.projectId !== null && allowed.has(challenge.projectId)),
  );
}

function defaultLoginArgsForProfile(profile: VaultCliProfileMetadata): ReadonlyArray<string> {
  if (profile.sso?.loginArgs !== undefined && profile.sso.loginArgs.length > 0) {
    return profile.sso.loginArgs;
  }
  switch (profile.provider) {
    case "aws":
      return ["sso", "login", "--no-browser"];
    case "gh":
      return ["auth", "login"];
    case "gcloud":
      return ["auth", "login", "--no-launch-browser"];
    default:
      return ["login"];
  }
}

function buildNoticeMessage(challenge: VaultSsoChallenge): string {
  switch (challenge.status) {
    case "approved":
      return `CLI SSO sign-in approved for ${challenge.profileName}.`;
    case "cancelled":
      return `CLI SSO sign-in cancelled for ${challenge.profileName}.`;
    case "expired":
      return `CLI SSO sign-in expired for ${challenge.profileName}.`;
    case "failed":
      return challenge.errorMessage !== undefined
        ? `CLI SSO sign-in failed for ${challenge.profileName}: ${challenge.errorMessage}`
        : `CLI SSO sign-in failed for ${challenge.profileName}.`;
    case "captcha_fallback":
      return challenge.errorMessage !== undefined
        ? `Manual verification required for ${challenge.profileName}: ${challenge.errorMessage}`
        : `CAPTCHA or manual verification required for ${challenge.profileName}. Open the verification link in your browser to continue.`;
    case "authenticating":
      return `Completing CLI SSO sign-in for ${challenge.profileName}...`;
    default: {
      const codePart = challenge.userCode !== null ? ` Code: ${challenge.userCode}.` : "";
      const urlPart =
        challenge.verificationUrl !== null ? ` Open ${challenge.verificationUrl}.` : "";
      return `CLI SSO sign-in required for ${challenge.profileName}.${codePart}${urlPart}`;
    }
  }
}

const make = Effect.gen(function* () {
  const vault = yield* VaultService;
  const random = yield* SecureRandom.SecureRandom;
  const autoLoginOption = yield* Effect.serviceOption(VaultSsoAutoLoginService);
  const eventSinkOption = yield* Effect.serviceOption(EventSink.EventSinkV2);
  const projectionsOption = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const idsOption = yield* Effect.serviceOption(IdAllocator.IdAllocatorV2);
  const runFork = Effect.runForkWith(yield* Effect.context<never>());

  const defaultAutoLogin: VaultSsoAutoLoginExecutor = {
    execute: () =>
      Effect.fail(vaultError("execution_failed", "Layer 2 auto-login runner is not configured.")),
  };
  const autoLoginExecutor = Option.getOrElse(autoLoginOption, () => defaultAutoLogin);

  const entries = new Map<VaultSsoChallengeId, ActiveChallengeEntry>();
  const changesPubSub = yield* PubSub.unbounded<PublishedSnapshot>();
  let snapshotSeq = 0;

  const snapshotAll = (): ReadonlyArray<VaultSsoChallenge> =>
    Array.from(entries.values(), (entry) => entry.challenge);

  const publishSnapshot = (): void => {
    snapshotSeq += 1;
    PubSub.publishUnsafe(changesPubSub, {
      seq: snapshotSeq,
      challenges: snapshotAll(),
    });
  };

  const recordAudit = (entry: VaultSsoAuditEntryInput): Effect.Effect<void, never> =>
    vault.recordSsoAuditInternal(entry);

  const emitThreadNotice = Effect.fn("VaultSsoBroker.emitThreadNotice")(
    function* (challenge: VaultSsoChallenge) {
      if (challenge.threadId === null) return;
      if (
        Option.isNone(eventSinkOption) ||
        Option.isNone(projectionsOption) ||
        Option.isNone(idsOption)
      ) {
        return;
      }
      const threadId = ThreadId.make(challenge.threadId);
      const records = yield* projectionsOption.value.getThreadRecords(threadId, ["runs"]);
      const run = records.runs.findLast(
        (candidate) =>
          (candidate.status === "running" || candidate.status === "waiting") &&
          candidate.providerThreadId !== null,
      );
      if (run === undefined) return;
      const now = yield* DateTime.now;
      const terminal = isTerminalStatus(challenge.status);
      const commandId = CommandId.make(
        `command:vault-sso:${challenge.id}:${challenge.status}:${snapshotSeq}`,
      );
      yield* eventSinkOption.value.write({
        events: [
          {
            id: yield* idsOption.value.allocate.event({ threadId, commandId }),
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              id: idsOption.value.derive.runSignalTurnItem({
                runId: run.id,
                signal: `vault-sso:${challenge.id}`,
              }),
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId: run.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: terminal ? "completed" : "running",
              title: `CLI SSO sign-in (${challenge.profileName})`,
              startedAt: now,
              completedAt: terminal ? now : null,
              updatedAt: now,
              type: "system_notice",
              message: buildNoticeMessage(challenge),
              vaultSsoChallenge: {
                challengeId: challenge.id,
                profileId: challenge.profileId,
                profileName: challenge.profileName,
                provider: challenge.provider,
                verificationUrl: challenge.verificationUrl,
                userCode: challenge.userCode,
                expiresAt: challenge.expiresAt,
                status: challenge.status,
              },
            },
          },
        ],
      });
    },
    (effect, challenge: VaultSsoChallenge) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("vault-sso.thread-notice-failed", {
            challengeId: challenge.id,
            threadId: challenge.threadId,
            cause: Predicate.hasProperty(cause, "_tag") ? cause._tag : "unknown",
          }),
        ),
      ),
  );

  const scheduleNoticeFork = (challenge: VaultSsoChallenge): void => {
    if (challenge.threadId === null) return;
    if (
      Option.isNone(eventSinkOption) ||
      Option.isNone(projectionsOption) ||
      Option.isNone(idsOption)
    ) {
      return;
    }
    runFork(emitThreadNotice(challenge));
  };

  const interruptFiberSlot = (fiber: Fiber.Fiber<void, never> | null): null => {
    if (fiber !== null) {
      runFork(Fiber.interrupt(fiber));
    }
    return null;
  };

  const clearEntryTimers = (entry: ActiveChallengeEntry): void => {
    entry.expiryFiber = interruptFiberSlot(entry.expiryFiber);
    entry.graceFiber = interruptFiberSlot(entry.graceFiber);
  };

  const scheduleEviction = (entry: ActiveChallengeEntry): void => {
    if (entry.evictFiber !== null) return;
    entry.evictFiber = runFork(
      Effect.sleep(Duration.millis(TERMINAL_RETENTION_MS)).pipe(
        Effect.andThen(
          Effect.sync(() => {
            entry.evictFiber = null;
            if (entries.get(entry.challenge.id) === entry) {
              entries.delete(entry.challenge.id);
              publishSnapshot();
            }
          }),
        ),
      ),
    );
  };

  const killChildProcess = (entry: ActiveChallengeEntry): void => {
    if (entry.childExited) return;
    try {
      entry.child.kill("SIGTERM");
    } catch {
      // Process may already have exited.
    }
    if (entry.killFiber === null) {
      entry.killFiber = runFork(
        Effect.sleep(Duration.millis(KILL_ESCALATION_MS)).pipe(
          Effect.andThen(
            Effect.sync(() => {
              entry.killFiber = null;
              if (entry.childExited) return;
              try {
                entry.child.kill("SIGKILL");
              } catch {
                // Process already exited.
              }
            }),
          ),
        ),
      );
    }
  };

  const buildScrubbedOutput = (
    entry: ActiveChallengeEntry,
  ): { readonly stdout: string; readonly stderr: string; readonly redactedCount: number } => {
    const rawStdout = Buffer.concat(entry.stdoutChunks).toString("utf8");
    const rawStderr = Buffer.concat(entry.stderrChunks).toString("utf8");
    const scrubbedStdout = scrubText(rawStdout, entry.scrubTargets);
    const scrubbedStderr = scrubText(rawStderr, entry.scrubTargets);
    return {
      stdout: scrubbedStdout.text,
      stderr: scrubbedStderr.text,
      redactedCount: scrubbedStdout.redactedCount + scrubbedStderr.redactedCount,
    };
  };

  const resolveHandoffPending = (entry: ActiveChallengeEntry): void => {
    if (entry.handoffResolved) return;
    entry.handoffResolved = true;
    entry.graceFiber = interruptFiberSlot(entry.graceFiber);
    const output = buildScrubbedOutput(entry);
    Deferred.doneUnsafe(
      entry.handoffDeferred,
      Effect.succeed({
        exitCode: 0,
        stdout: output.stdout,
        stderr: output.stderr,
        timedOut: false,
        redactedCount: output.redactedCount,
        ssoPending: {
          challengeId: entry.challenge.id,
          verificationUrl: entry.challenge.verificationUrl,
          userCode: entry.challenge.userCode,
          expiresAt: entry.challenge.expiresAt,
        },
      }),
    );
  };

  const settleEntry = (
    entry: ActiveChallengeEntry,
    outcome:
      | { readonly ok: true; readonly exitCode: number }
      | { readonly ok: false; readonly error: VaultOperationError },
  ): void => {
    if (entry.settled) return;
    entry.settled = true;
    clearEntryTimers(entry);

    if (!outcome.ok) {
      if (!isTerminalStatus(entry.challenge.status)) {
        entry.challenge = {
          ...entry.challenge,
          status: "failed",
          errorMessage: outcome.error.detail,
        };
      }
      publishSnapshot();
      scheduleNoticeFork(entry.challenge);
      scheduleEviction(entry);
      Deferred.doneUnsafe(entry.completionDeferred, Effect.fail(outcome.error));
      if (!entry.handoffResolved) {
        entry.handoffResolved = true;
        Deferred.doneUnsafe(entry.handoffDeferred, Effect.fail(outcome.error));
      }
      return;
    }

    const output = buildScrubbedOutput(entry);
    if (!isTerminalStatus(entry.challenge.status)) {
      const nextStatus: VaultSsoChallengeStatus = entry.timedOut
        ? "expired"
        : outcome.exitCode === 0
          ? "approved"
          : "failed";
      entry.challenge = {
        ...entry.challenge,
        status: nextStatus,
        ...(nextStatus === "failed" && output.stderr.trim().length > 0
          ? { errorMessage: output.stderr.trim().slice(0, 500) }
          : {}),
      };
    }

    publishSnapshot();
    scheduleNoticeFork(entry.challenge);
    scheduleEviction(entry);

    const finalResult: VaultRunCommandResult = {
      exitCode: outcome.exitCode,
      stdout: output.stdout,
      stderr: output.stderr,
      timedOut: entry.timedOut,
      redactedCount: output.redactedCount,
    };
    Deferred.doneUnsafe(entry.completionDeferred, Effect.succeed(finalResult));
    if (!entry.handoffResolved) {
      entry.handoffResolved = true;
      Deferred.doneUnsafe(entry.handoffDeferred, Effect.succeed(finalResult));
    }
  };

  const spawnSsoSession = Effect.fn("VaultSsoBroker.spawnSsoSession")(function* (input: {
    readonly resolution: VaultSsoProfileResolution;
    readonly rawArgs: ReadonlyArray<string>;
    readonly cwd?: string | undefined;
    readonly projectId?: string | undefined;
    readonly threadId?: string | undefined;
    readonly actor: VaultAuditActor;
    readonly timeoutMs: number;
  }) {
    const { profile } = input.resolution;
    const challengeId = VaultSsoChallengeId.make(
      `sso_${Buffer.from(yield* random.randomBytes(12)).toString("hex")}`,
    );
    const now = yield* DateTime.now;
    const createdAt = DateTime.formatIso(now);
    const expiresAt = DateTime.formatIso(
      DateTime.addDuration(now, Duration.millis(input.timeoutMs)),
    );
    const projectId = profile.scope === "project" ? profile.scopeKey : (input.projectId ?? null);

    const initialChallenge: VaultSsoChallenge = {
      id: challengeId,
      profileId: profile.id,
      profileName: profile.name,
      provider: profile.provider,
      scope: profile.scope,
      projectId,
      threadId: input.threadId ?? null,
      verificationUrl: null,
      userCode: null,
      createdAt,
      expiresAt,
      status: "pending",
      hasAutoLoginCredentials: input.resolution.hasWebCredential,
      hasPasskey: input.resolution.hasActivePasskey,
      originAllowed: false,
      captchaDetected: false,
    };

    const spawnArgs = [...profile.extraArgs, ...buildSsoCliArgs(profile, input.rawArgs)];

    yield* recordAudit({
      actor: input.actor,
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
      action: "sso.challenge_start",
      targetName: profile.name,
      scope: profile.scope,
      outcome: "allowed",
      detail: `Started SSO challenge ${challengeId} (${profile.provider})`,
    });

    const completionDeferred = yield* Deferred.make<VaultRunCommandResult, VaultOperationError>();
    const handoffDeferred = yield* Deferred.make<VaultRunCommandResult, VaultOperationError>();

    const child = NodeChildProcess.spawn(profile.binary, spawnArgs, {
      cwd: input.cwd,
      env: input.resolution.childEnv,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const entry: ActiveChallengeEntry = {
      challenge: initialChallenge,
      allowedAuthOrigins: expandTrustedAuthOrigins(
        input.resolution.allowedAuthOrigins,
        profile.sso?.idpAdapter,
      ),
      scrubTargets: input.resolution.scrubTargets,
      child,
      completionDeferred,
      handoffDeferred,
      parseState: createSsoParseState(),
      stdoutChunks: [],
      stderrChunks: [],
      stdoutBytes: 0,
      stderrBytes: 0,
      timedOut: false,
      settled: false,
      childExited: false,
      handoffResolved: false,
      expiryFiber: null,
      killFiber: null,
      graceFiber: null,
      evictFiber: null,
    };

    entries.set(challengeId, entry);
    publishSnapshot();
    yield* emitThreadNotice(initialChallenge);

    const handleChunk = (chunk: Buffer, stream: "stdout" | "stderr"): void => {
      if (stream === "stdout") {
        if (entry.stdoutBytes < MAX_OUTPUT_BYTES) {
          const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - entry.stdoutBytes);
          entry.stdoutChunks.push(slice);
          entry.stdoutBytes += slice.byteLength;
        }
      } else if (entry.stderrBytes < MAX_OUTPUT_BYTES) {
        const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - entry.stderrBytes);
        entry.stderrChunks.push(slice);
        entry.stderrBytes += slice.byteLength;
      }

      if (entry.settled) return;

      const fed = feedSsoOutputChunk(
        entry.parseState,
        chunk.toString("utf8"),
        profile.provider,
        profile.sso?.idpAdapter,
      );
      entry.parseState = fed.state;

      if (!fed.changed) return;

      const nextUrl = fed.state.verificationUrl ?? entry.challenge.verificationUrl;
      const nextCode = fed.state.userCode ?? entry.challenge.userCode;
      const originAllowed =
        nextUrl !== null && isUrlAllowedByOrigins(nextUrl, entry.allowedAuthOrigins);

      entry.challenge = {
        ...entry.challenge,
        verificationUrl: nextUrl,
        userCode: nextCode,
        originAllowed,
      };
      publishSnapshot();
      scheduleNoticeFork(entry.challenge);

      if (!entry.handoffResolved && nextUrl !== null) {
        if (nextCode !== null) {
          resolveHandoffPending(entry);
        } else if (entry.graceFiber === null) {
          entry.graceFiber = runFork(
            Effect.sleep(Duration.millis(HANDOFF_CODE_GRACE_MS)).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  entry.graceFiber = null;
                  if (!entry.settled && !entry.handoffResolved) {
                    resolveHandoffPending(entry);
                  }
                }),
              ),
            ),
          );
        }
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      handleChunk(chunk, "stdout");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      handleChunk(chunk, "stderr");
    });
    child.stdin.on("error", () => {
      // Child may exit before consuming stdin (EPIPE).
    });
    child.stdin.end();

    child.on("error", (err) => {
      entry.childExited = true;
      entry.killFiber = interruptFiberSlot(entry.killFiber);
      settleEntry(entry, {
        ok: false,
        error: vaultError(
          "execution_failed",
          `Failed to start '${profile.binary}': ${err.message}`,
        ),
      });
    });

    child.on("close", (code) => {
      entry.childExited = true;
      entry.killFiber = interruptFiberSlot(entry.killFiber);
      settleEntry(entry, {
        ok: true,
        exitCode: code ?? (entry.timedOut ? 124 : 1),
      });
    });

    entry.expiryFiber = runFork(
      Effect.sleep(Duration.millis(input.timeoutMs)).pipe(
        Effect.andThen(
          Effect.sync(() => {
            entry.expiryFiber = null;
            if (entry.settled) return;
            entry.timedOut = true;
            entry.challenge = {
              ...entry.challenge,
              status: "expired",
              errorMessage: "SSO device-flow challenge timed out before completion.",
            };
            publishSnapshot();
            scheduleNoticeFork(entry.challenge);
            killChildProcess(entry);
          }),
        ),
      ),
    );

    return entry;
  });

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const entry of entries.values()) {
        clearEntryTimers(entry);
        entry.killFiber = interruptFiberSlot(entry.killFiber);
        entry.evictFiber = interruptFiberSlot(entry.evictFiber);
        if (!entry.childExited) {
          try {
            entry.child.kill("SIGKILL");
          } catch {
            // Ignore already-exited child.
          }
        }
      }
      entries.clear();
    }),
  );

  const runSsoCli = Effect.fn("VaultSsoBroker.runSsoCli")(function* (
    input: VaultRunSsoCliInput,
    actorCtx?: VaultActorContext,
  ) {
    const resolution = yield* vault.resolveCliProfileForSso(
      {
        profileName: input.profileName,
        projectId: input.projectId,
        folderPath: input.folderPath,
        cwd: input.cwd,
        args: input.args,
      },
      actorCtx,
    );

    const timeoutMs =
      input.challengeTimeoutMs ?? Math.max(input.timeoutMs ?? 0, DEFAULT_SSO_TIMEOUT_MS);
    const entry = yield* spawnSsoSession({
      resolution,
      rawArgs: input.args,
      cwd: input.cwd,
      projectId: input.projectId,
      threadId: actorCtx?.threadId,
      actor: actorCtx?.actor ?? "agent",
      timeoutMs,
    });

    if (input.waitMode === "async_handoff") {
      const waitMs = input.handoffWaitMs ?? DEFAULT_HANDOFF_WAIT_MS;
      const handedOff = yield* Deferred.await(entry.handoffDeferred).pipe(
        Effect.timeoutOption(Duration.millis(waitMs)),
      );
      if (Option.isSome(handedOff)) {
        return handedOff.value;
      }
      resolveHandoffPending(entry);
      return yield* Deferred.await(entry.handoffDeferred);
    }

    return yield* Deferred.await(entry.completionDeferred);
  });

  const startCliSsoLogin = Effect.fn("VaultSsoBroker.startCliSsoLogin")(function* (
    input: VaultStartCliSsoLoginInput,
    actorCtx?: VaultActorContext,
  ) {
    const resolution = yield* vault.resolveCliProfileForSso(
      {
        profileId: input.profileId,
        projectId: input.projectId,
        folderPath: input.folderPath,
      },
      actorCtx,
    );

    const loginArgs = defaultLoginArgsForProfile(resolution.profile);
    const entry = yield* spawnSsoSession({
      resolution,
      rawArgs: loginArgs,
      projectId: input.projectId,
      threadId: input.threadId ?? actorCtx?.threadId,
      actor: actorCtx?.actor ?? "user",
      timeoutMs: DEFAULT_SSO_TIMEOUT_MS,
    });

    yield* Deferred.await(entry.handoffDeferred).pipe(
      Effect.timeoutOption(Duration.millis(START_LOGIN_WAIT_MS)),
      Effect.catch(() => Effect.succeedNone),
    );
    return entry.challenge;
  });

  const respondSsoChallenge = Effect.fn("VaultSsoBroker.respondSsoChallenge")(function* (
    input: VaultRespondSsoChallengeInput,
    actorCtx?: VaultActorContext,
  ) {
    const entry = entries.get(input.challengeId);
    if (entry === undefined) {
      return yield* vaultError("not_found", `SSO challenge '${input.challengeId}' was not found.`);
    }

    const actor = actorCtx?.actor ?? "user";
    const threadId = actorCtx?.threadId ?? entry.challenge.threadId ?? undefined;

    if (input.action === "mark_manual_opened") {
      yield* recordAudit({
        actor,
        ...(threadId !== undefined ? { threadId } : {}),
        action: "sso.manual_opened",
        targetName: entry.challenge.profileName,
        scope: entry.challenge.scope,
        outcome: "allowed",
        detail: `User opened SSO verification URL manually for challenge ${entry.challenge.id}`,
      });
      return entry.challenge;
    }

    if (input.action === "cancel") {
      if (!isTerminalStatus(entry.challenge.status)) {
        entry.challenge = {
          ...entry.challenge,
          status: "cancelled",
        };
        publishSnapshot();
        yield* emitThreadNotice(entry.challenge);
        killChildProcess(entry);
        settleEntry(entry, { ok: true, exitCode: 130 });
      }
      yield* recordAudit({
        actor,
        ...(threadId !== undefined ? { threadId } : {}),
        action: "sso.cancel",
        targetName: entry.challenge.profileName,
        scope: entry.challenge.scope,
        outcome: "allowed",
        detail: `Cancelled SSO challenge ${entry.challenge.id}`,
      });
      return entry.challenge;
    }

    // approve_auto_login
    if (actorCtx?.actor !== "user") {
      return yield* vaultError(
        "approval_required",
        "Auto-login approval requires an explicit authenticated user action.",
      );
    }

    if (entry.challenge.status !== "pending" && entry.challenge.status !== "captcha_fallback") {
      return yield* vaultError(
        "invalid_request",
        `SSO challenge '${entry.challenge.id}' cannot be approved in status '${entry.challenge.status}'.`,
      );
    }

    if (entry.challenge.verificationUrl === null || !entry.challenge.originAllowed) {
      yield* recordAudit({
        actor: "user",
        ...(threadId !== undefined ? { threadId } : {}),
        action: "sso.origin_blocked",
        targetName: entry.challenge.profileName,
        scope: entry.challenge.scope,
        outcome: "denied",
        detail: `Blocked auto-login for challenge ${entry.challenge.id}: verification URL is not on an allowlisted HTTPS origin.`,
      });
      return yield* vaultError(
        "origin_not_allowed",
        "Verification URL is not on an allowlisted HTTPS origin.",
      );
    }

    if (!entry.challenge.hasAutoLoginCredentials && !entry.challenge.hasPasskey) {
      return yield* vaultError(
        "invalid_request",
        "No sealed web credentials or passkeys are configured for this CLI profile.",
      );
    }

    entry.challenge = {
      ...entry.challenge,
      status: "authenticating",
    };
    publishSnapshot();
    yield* emitThreadNotice(entry.challenge);

    yield* recordAudit({
      actor: "user",
      ...(threadId !== undefined ? { threadId } : {}),
      action: "sso.auto_login_approve",
      targetName: entry.challenge.profileName,
      scope: entry.challenge.scope,
      outcome: "approved",
      detail: `Approved headless auto-login for challenge ${entry.challenge.id}`,
    });

    const outcome = yield* autoLoginExecutor
      .execute({
        challenge: entry.challenge,
        allowedAuthOrigins: entry.allowedAuthOrigins,
      })
      .pipe(
        Effect.catch((err) => {
          const opErr = isVaultOperationError(err)
            ? err
            : vaultError("execution_failed", String(err));
          if (opErr.code === "captcha_required") {
            return Effect.succeed<VaultSsoAutoLoginOutcome>({
              status: "captcha_fallback",
              detail: opErr.detail,
            });
          }
          if (entry.settled || isTerminalStatus(entry.challenge.status)) {
            return Effect.fail(opErr);
          }
          if (opErr.code === "origin_not_allowed") {
            entry.challenge = {
              ...entry.challenge,
              status: "failed",
              errorMessage: opErr.detail,
            };
            killChildProcess(entry);
            settleEntry(entry, { ok: false, error: opErr });
            return recordAudit({
              actor: "user",
              ...(threadId !== undefined ? { threadId } : {}),
              action: "sso.origin_blocked",
              targetName: entry.challenge.profileName,
              scope: entry.challenge.scope,
              outcome: "denied",
              detail: opErr.detail,
            }).pipe(Effect.andThen(Effect.fail(opErr)));
          }
          // Non-security auto-login failures fall back to manual browser completion while keeping
          // the CLI process (and any localhost OAuth callback server) alive.
          return Effect.succeed<VaultSsoAutoLoginOutcome>({
            status: "failed",
            detail: opErr.detail,
          });
        }),
      );

    if (entry.settled || isTerminalStatus(entry.challenge.status)) {
      return entry.challenge;
    }

    if (outcome.status === "captcha_fallback") {
      entry.challenge = {
        ...entry.challenge,
        status: "captcha_fallback",
        captchaDetected: true,
        errorMessage: outcome.detail,
      };
      publishSnapshot();
      yield* emitThreadNotice(entry.challenge);
      yield* recordAudit({
        actor: "user",
        ...(threadId !== undefined ? { threadId } : {}),
        action: "sso.captcha_fallback",
        targetName: entry.challenge.profileName,
        scope: entry.challenge.scope,
        outcome: "denied",
        detail: outcome.detail,
      });
      return entry.challenge;
    }

    if (outcome.status === "failed") {
      entry.challenge = {
        ...entry.challenge,
        status: "captcha_fallback",
        captchaDetected: false,
        errorMessage: outcome.detail,
      };
      publishSnapshot();
      yield* emitThreadNotice(entry.challenge);
      return entry.challenge;
    }

    entry.challenge = {
      ...entry.challenge,
      status: "approved",
      captchaDetected: false,
    };
    publishSnapshot();
    yield* emitThreadNotice(entry.challenge);
    return entry.challenge;
  });

  const subscribeChallenges = (
    filter?: VaultSsoChallengeFilter,
  ): Stream.Stream<VaultSsoChallengeStreamEvent> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changesPubSub);
        const initialSeq = snapshotSeq;
        const initial: VaultSsoChallengeStreamEvent = {
          challenges: filterChallenges(snapshotAll(), filter),
        };
        return Stream.concat(
          Stream.make(initial),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((update) => update.seq > initialSeq),
            Stream.map((update): VaultSsoChallengeStreamEvent => ({
              challenges: filterChallenges(update.challenges, filter),
            })),
          ),
        );
      }),
    );

  const getActiveChallenges = () =>
    Effect.sync(() => snapshotAll().filter((challenge) => isActiveStatus(challenge.status)));

  return VaultSsoBroker.of({
    runSsoCli,
    startCliSsoLogin,
    respondSsoChallenge,
    subscribeChallenges,
    getActiveChallenges,
  });
});

export const layer = Layer.effect(VaultSsoBroker, make);
