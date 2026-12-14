import {
  SecretReference,
  WakaTimeAuthMode,
  type WakaTimeConfig,
  WakaTimeError,
  type WakaTimeFlushResult,
  type WakaTimeRecordHeartbeatInput,
  type WakaTimeRefreshTodayInput,
  WakaTimeRelayProject,
  type WakaTimeSnapshot,
  type WakaTimeStatus,
  type WakaTimeTestConnectionResult,
  type WakaTimeUpdateConfigInput,
} from "@harpia/contracts";
import * as SecretResolver from "@harpia/secret-provider-core/server/SecretResolver";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  DEFAULT_WAKATIME_API_URL,
  encodeUtf8Base64,
  formatCodingDuration,
  normalizeWakaTimeApiUrl,
  selectRelayProject,
} from "./WakaTimeRelay.ts";

const STORE_KEY = "wakatime-v1";
const HTTP_TIMEOUT = Duration.seconds(12);
const MAX_QUEUED_HEARTBEATS = 500;
const FLUSH_BATCH_SIZE = 25;
const TODAY_CACHE_TTL_MS = 5 * 60_000;
const USER_AGENT = "harpia-wakatime/1.0";

const QueuedHeartbeat = Schema.Struct({
  entity: Schema.String,
  type: Schema.Literal("file"),
  time: Schema.Number,
  project: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  language: Schema.NullOr(Schema.String),
  category: Schema.String,
  is_write: Schema.Boolean,
  plugin: Schema.String,
});
type QueuedHeartbeat = typeof QueuedHeartbeat.Type;

const PersistedWakaTimeState = Schema.Struct({
  version: Schema.Literal(1),
  enabled: Schema.Boolean,
  apiUrl: Schema.String,
  authMode: WakaTimeAuthMode,
  credential: Schema.NullOr(Schema.String),
  credentialSecretRef: Schema.NullOr(Schema.String),
  trackAgentActivity: Schema.Boolean,
  heartbeatIntervalSeconds: Schema.Int,
  relayEnabled: Schema.Boolean,
  relayProjects: Schema.Array(WakaTimeRelayProject),
  relayRotationMinutes: Schema.Int,
  queue: Schema.Array(QueuedHeartbeat),
  lastHeartbeatAt: Schema.NullOr(Schema.String),
  lastFlushAt: Schema.NullOr(Schema.String),
});
type PersistedWakaTimeState = typeof PersistedWakaTimeState.Type;

const decodePersistedState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PersistedWakaTimeState),
);
const encodePersistedState = Schema.encodeEffect(Schema.fromJsonString(PersistedWakaTimeState));
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeSecretRef = Schema.decodeUnknownOption(SecretReference);

const EMPTY_STATE: PersistedWakaTimeState = {
  version: 1,
  enabled: false,
  apiUrl: DEFAULT_WAKATIME_API_URL,
  authMode: "api_key",
  credential: null,
  credentialSecretRef: null,
  trackAgentActivity: true,
  heartbeatIntervalSeconds: 120,
  relayEnabled: false,
  relayProjects: [],
  relayRotationMinutes: 30,
  queue: [],
  lastHeartbeatAt: null,
  lastFlushAt: null,
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function extractTodaySummary(raw: unknown): {
  readonly todaySeconds: number | null;
  readonly todayText: string | null;
} {
  const root = asRecord(raw);
  const data = asRecord(root?.data) ?? root;
  const grandTotal = asRecord(data?.grand_total) ?? data;
  const totalSeconds =
    asNumber(grandTotal?.total_seconds) ?? asNumber(grandTotal?.totalSeconds) ?? null;
  const text =
    asString(grandTotal?.text) ??
    (totalSeconds !== null ? formatCodingDuration(totalSeconds) : null);
  return { todaySeconds: totalSeconds, todayText: text };
}

const toPublicConfig = (state: PersistedWakaTimeState): WakaTimeConfig => ({
  enabled: state.enabled,
  apiUrl: state.apiUrl,
  authMode: state.authMode,
  hasCredential:
    (state.credential !== null && state.credential.trim().length > 0) ||
    (state.credentialSecretRef !== null && state.credentialSecretRef.trim().length > 0),
  credentialSecretRef: state.credentialSecretRef,
  trackAgentActivity: state.trackAgentActivity,
  heartbeatIntervalSeconds: state.heartbeatIntervalSeconds,
  relayEnabled: state.relayEnabled,
  relayProjects: state.relayProjects,
  relayRotationMinutes: state.relayRotationMinutes,
});

export interface WakaTimeServiceShape {
  readonly getSnapshot: () => Effect.Effect<WakaTimeSnapshot, WakaTimeError>;
  readonly updateConfig: (
    input: WakaTimeUpdateConfigInput,
  ) => Effect.Effect<WakaTimeSnapshot, WakaTimeError>;
  readonly testConnection: () => Effect.Effect<WakaTimeTestConnectionResult, WakaTimeError>;
  readonly recordHeartbeat: (
    input: WakaTimeRecordHeartbeatInput,
  ) => Effect.Effect<WakaTimeStatus, WakaTimeError>;
  readonly flushQueue: () => Effect.Effect<WakaTimeFlushResult, WakaTimeError>;
  readonly refreshToday: (
    input?: WakaTimeRefreshTodayInput,
  ) => Effect.Effect<WakaTimeStatus, WakaTimeError>;
}

export class WakaTimeService extends Context.Service<WakaTimeService, WakaTimeServiceShape>()(
  "harpia/wakatime/WakaTimeService",
) {}

const make = Effect.gen(function* () {
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const httpClient = yield* HttpClient.HttpClient;
  const secretResolverOption = yield* Effect.serviceOption(SecretResolver.SecretResolver);
  const lock = Semaphore.makeUnsafe(1);

  let connected = false;
  let lastError: string | null = null;
  let todaySeconds: number | null = null;
  let todayText: string | null = null;
  let todayFetchedAtMs: number | null = null;
  const lastDedupByKey = new Map<string, number>();

  const readState = Effect.fn("WakaTimeService.readState")(function* () {
    const raw = yield* secretStore.get(STORE_KEY).pipe(
      Effect.mapError(
        (cause) =>
          new WakaTimeError({
            code: "storage_error",
            detail: `Unable to read WakaTime state: ${cause.message}`,
          }),
      ),
    );
    if (Option.isNone(raw)) {
      return EMPTY_STATE;
    }
    const text = new TextDecoder().decode(raw.value);
    return yield* decodePersistedState(text).pipe(
      Effect.tapError((cause) => Effect.logWarning("Corrupted WakaTime state", { cause })),
      Effect.mapError(
        (cause) =>
          new WakaTimeError({
            code: "storage_error",
            detail: `Stored WakaTime configuration is corrupted: ${String(cause)}`,
          }),
      ),
    );
  });

  const writeState = Effect.fn("WakaTimeService.writeState")(function* (
    state: PersistedWakaTimeState,
  ) {
    const serialized = yield* encodePersistedState(state).pipe(
      Effect.tapError((cause) => Effect.logWarning("Unable to encode WakaTime state", { cause })),
      Effect.mapError(
        (cause) =>
          new WakaTimeError({
            code: "storage_error",
            detail: `Unable to serialize WakaTime state: ${String(cause)}`,
          }),
      ),
    );
    yield* secretStore.set(STORE_KEY, new TextEncoder().encode(serialized)).pipe(
      Effect.mapError(
        (cause) =>
          new WakaTimeError({
            code: "storage_error",
            detail: `Unable to persist WakaTime state: ${cause.message}`,
          }),
      ),
    );
  });

  const resolveCredential = Effect.fn("WakaTimeService.resolveCredential")(function* (
    state: PersistedWakaTimeState,
  ) {
    if (state.credentialSecretRef !== null && state.credentialSecretRef.trim().length > 0) {
      if (Option.isSome(secretResolverOption)) {
        const parsedRef = decodeSecretRef(state.credentialSecretRef.trim());
        if (Option.isSome(parsedRef)) {
          const [resolved] = yield* secretResolverOption.value.read([parsedRef.value]);
          if (resolved !== undefined && resolved.trim().length > 0) {
            return resolved.trim();
          }
        }
      }
    }
    return state.credential !== null && state.credential.trim().length > 0
      ? state.credential.trim()
      : null;
  });

  const authHeaderFor = (authMode: WakaTimeAuthMode, credential: string): string =>
    authMode === "oauth_bearer" ? `Bearer ${credential}` : `Basic ${encodeUtf8Base64(credential)}`;

  const buildStatus = (state: PersistedWakaTimeState, nowMs: number): WakaTimeStatus => {
    const activeRelay = state.relayEnabled
      ? selectRelayProject(state.relayProjects, state.relayRotationMinutes, nowMs)
      : null;
    return {
      enabled: state.enabled,
      connected,
      pendingQueueCount: state.queue.length,
      lastHeartbeatAt: state.lastHeartbeatAt,
      lastFlushAt: state.lastFlushAt,
      lastError,
      todaySeconds,
      todayText,
      activeRelayProject: activeRelay?.name ?? null,
    };
  };

  const executeWakaTimeRequest = Effect.fn("WakaTimeService.executeWakaTimeRequest")(function* (
    state: PersistedWakaTimeState,
    request: HttpClientRequest.HttpClientRequest,
  ) {
    const credential = yield* resolveCredential(state);
    if (credential === null) {
      return yield* new WakaTimeError({
        code: "auth_error",
        detail: "WakaTime API key or OAuth token is not configured.",
      });
    }

    const authed = request.pipe(
      HttpClientRequest.setHeader("authorization", authHeaderFor(state.authMode, credential)),
      HttpClientRequest.setHeader("accept", "application/json"),
      HttpClientRequest.setHeader("user-agent", USER_AGENT),
    );

    const responseOption = yield* httpClient.execute(authed).pipe(
      Effect.timeoutOption(HTTP_TIMEOUT),
      Effect.tapError((cause) => Effect.logDebug("WakaTime HTTP request failed", { cause })),
      Effect.mapError(
        (cause) =>
          new WakaTimeError({
            code: "network_error",
            detail: `Unable to reach WakaTime API: ${cause.message}`,
          }),
      ),
    );
    if (Option.isNone(responseOption)) {
      return yield* new WakaTimeError({
        code: "network_error",
        detail: "WakaTime API request timed out after 12 seconds.",
      });
    }
    const response = responseOption.value;
    if (response.status >= 300 && response.status < 400) {
      return yield* new WakaTimeError({
        code: "network_error",
        detail: `WakaTime API returned an unexpected redirect (${response.status}).`,
      });
    }
    const rawText = yield* response.text.pipe(
      Effect.tapError((cause) => Effect.logDebug("Failed to read WakaTime response", { cause })),
      Effect.mapError(
        (cause) =>
          new WakaTimeError({
            code: "network_error",
            detail: `Failed to read WakaTime response: ${cause.message}`,
          }),
      ),
    );
    if (response.status === 401 || response.status === 403) {
      return yield* new WakaTimeError({
        code: "auth_error",
        detail: `WakaTime rejected credentials (HTTP ${response.status}).`,
      });
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* new WakaTimeError({
        code: "network_error",
        detail: `WakaTime API returned HTTP ${response.status}${rawText ? `: ${rawText.slice(0, 160)}` : ""}`,
      });
    }
    if (rawText.trim().length === 0) {
      return {} as unknown;
    }
    return yield* decodeUnknownJson(rawText.trim()).pipe(
      Effect.orElseSucceed(() => rawText as unknown),
    );
  });

  const flushUnlocked = Effect.fn("WakaTimeService.flushUnlocked")(function* (
    initialState: PersistedWakaTimeState,
  ) {
    if (!initialState.enabled || initialState.queue.length === 0) {
      return {
        state: initialState,
        sentCount: 0,
      };
    }

    let remaining = [...initialState.queue];
    let sentCount = 0;

    while (remaining.length > 0) {
      const batch = remaining.slice(0, FLUSH_BATCH_SIZE);
      const bodyJson = yield* encodeUnknownJson(batch).pipe(
        Effect.tapError((cause) => Effect.logDebug("Failed to encode WakaTime batch", { cause })),
        Effect.mapError(
          (cause) =>
            new WakaTimeError({
              code: "invalid_request",
              detail: `Unable to serialize WakaTime heartbeats: ${String(cause)}`,
            }),
        ),
      );
      const request = HttpClientRequest.post(
        `${initialState.apiUrl}/users/current/heartbeats.bulk`,
      ).pipe(HttpClientRequest.bodyText(bodyJson, "application/json"));

      const outcome = yield* executeWakaTimeRequest(initialState, request).pipe(Effect.result);
      if (outcome._tag === "Failure") {
        connected = false;
        lastError = outcome.failure.detail;
        break;
      }

      connected = true;
      lastError = null;
      sentCount += batch.length;
      remaining = remaining.slice(batch.length);
    }

    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const nextState: PersistedWakaTimeState = {
      ...initialState,
      queue: remaining,
      lastFlushAt: sentCount > 0 ? nowIso : initialState.lastFlushAt,
    };
    if (sentCount > 0) {
      yield* writeState(nextState);
    }
    return {
      state: nextState,
      sentCount,
    };
  });

  const getSnapshot = Effect.fn("WakaTimeService.getSnapshot")(function* () {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* readState();
        const nowMs = yield* Clock.currentTimeMillis;
        return {
          config: toPublicConfig(state),
          status: buildStatus(state, nowMs),
        } satisfies WakaTimeSnapshot;
      }),
    );
  });

  const updateConfig = Effect.fn("WakaTimeService.updateConfig")(function* (
    input: WakaTimeUpdateConfigInput,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* readState();

        let nextApiUrl = state.apiUrl;
        if (input.apiUrl !== undefined) {
          const normalized = normalizeWakaTimeApiUrl(input.apiUrl);
          if (normalized === null) {
            return yield* new WakaTimeError({
              code: "invalid_request",
              detail:
                "WakaTime API URL must be a valid http:// or https:// URL without credentials.",
            });
          }
          nextApiUrl = normalized;
        }

        let nextSecretRef = state.credentialSecretRef;
        if (input.credentialSecretRef !== undefined) {
          if (input.credentialSecretRef === null || input.credentialSecretRef.trim().length === 0) {
            nextSecretRef = null;
          } else {
            const trimmed = input.credentialSecretRef.trim();
            if (Option.isNone(decodeSecretRef(trimmed))) {
              return yield* new WakaTimeError({
                code: "invalid_request",
                detail: "Secret reference must be a valid vault:// or op:// reference.",
              });
            }
            nextSecretRef = trimmed;
          }
        }

        const connectionChanged =
          nextApiUrl !== state.apiUrl ||
          (input.authMode !== undefined && input.authMode !== state.authMode) ||
          input.credential !== undefined ||
          nextSecretRef !== state.credentialSecretRef;

        const nextState: PersistedWakaTimeState = {
          ...state,
          enabled: input.enabled ?? state.enabled,
          apiUrl: nextApiUrl,
          authMode: input.authMode ?? state.authMode,
          credential: input.credential === undefined ? state.credential : input.credential,
          credentialSecretRef: nextSecretRef,
          trackAgentActivity: input.trackAgentActivity ?? state.trackAgentActivity,
          heartbeatIntervalSeconds:
            input.heartbeatIntervalSeconds ?? state.heartbeatIntervalSeconds,
          relayEnabled: input.relayEnabled ?? state.relayEnabled,
          relayProjects: input.relayProjects ?? state.relayProjects,
          relayRotationMinutes: input.relayRotationMinutes ?? state.relayRotationMinutes,
        };
        yield* writeState(nextState);
        if (connectionChanged) {
          connected = false;
          lastError = null;
          todaySeconds = null;
          todayText = null;
          todayFetchedAtMs = null;
        }
        const nowMs = yield* Clock.currentTimeMillis;
        return {
          config: toPublicConfig(nextState),
          status: buildStatus(nextState, nowMs),
        } satisfies WakaTimeSnapshot;
      }),
    );
  });

  const testConnection = Effect.fn("WakaTimeService.testConnection")(function* () {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* readState();
        const request = HttpClientRequest.get(`${state.apiUrl}/users/current/status_bar/today`);
        const outcome = yield* executeWakaTimeRequest(state, request).pipe(Effect.result);
        if (outcome._tag === "Failure") {
          connected = false;
          lastError = outcome.failure.detail;
          return {
            ok: false,
            message: outcome.failure.detail,
            todaySeconds: null,
            todayText: null,
          } satisfies WakaTimeTestConnectionResult;
        }

        const summary = extractTodaySummary(outcome.success);
        connected = true;
        lastError = null;
        todaySeconds = summary.todaySeconds;
        todayText = summary.todayText;
        todayFetchedAtMs = yield* Clock.currentTimeMillis;
        return {
          ok: true,
          message:
            summary.todayText !== null
              ? `Connected to WakaTime (today: ${summary.todayText}).`
              : "Connected to WakaTime.",
          todaySeconds: summary.todaySeconds,
          todayText: summary.todayText,
        } satisfies WakaTimeTestConnectionResult;
      }),
    );
  });

  const recordHeartbeat = Effect.fn("WakaTimeService.recordHeartbeat")(function* (
    input: WakaTimeRecordHeartbeatInput,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* readState();
        const nowMs = yield* Clock.currentTimeMillis;
        if (!state.enabled) {
          return buildStatus(state, nowMs);
        }

        const activeRelay = state.relayEnabled
          ? selectRelayProject(state.relayProjects, state.relayRotationMinutes, nowMs)
          : null;
        const effectiveProject = activeRelay?.name ?? input.project?.trim() ?? null;
        const branch = input.branch?.trim() || null;
        const dedupKey = `${input.entity}\0${effectiveProject ?? ""}\0${branch ?? ""}`;
        const lastSentMs = lastDedupByKey.get(dedupKey);
        const intervalMs = state.heartbeatIntervalSeconds * 1000;
        if (input.isWrite !== true && lastSentMs !== undefined && nowMs - lastSentMs < intervalMs) {
          return buildStatus(state, nowMs);
        }

        lastDedupByKey.set(dedupKey, nowMs);
        if (lastDedupByKey.size > 256) {
          const oldestKey = lastDedupByKey.keys().next().value;
          if (oldestKey !== undefined) lastDedupByKey.delete(oldestKey);
        }

        const entry: QueuedHeartbeat = {
          entity: input.entity,
          type: "file",
          time: nowMs / 1000,
          project: effectiveProject,
          branch,
          language: input.language?.trim() || null,
          category: input.category ?? "coding",
          is_write: input.isWrite === true,
          plugin: USER_AGENT,
        };

        const nextQueue = [...state.queue, entry];
        const boundedQueue =
          nextQueue.length > MAX_QUEUED_HEARTBEATS
            ? nextQueue.slice(nextQueue.length - MAX_QUEUED_HEARTBEATS)
            : nextQueue;

        const queuedState: PersistedWakaTimeState = {
          ...state,
          queue: boundedQueue,
          lastHeartbeatAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
        };
        yield* writeState(queuedState);

        const flushed = yield* flushUnlocked(queuedState);
        return buildStatus(flushed.state, nowMs);
      }),
    );
  });

  const flushQueue = Effect.fn("WakaTimeService.flushQueue")(function* () {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* readState();
        const flushed = yield* flushUnlocked(state);
        return {
          sentCount: flushed.sentCount,
          remainingQueueCount: flushed.state.queue.length,
          lastError,
        } satisfies WakaTimeFlushResult;
      }),
    );
  });

  const refreshToday = Effect.fn("WakaTimeService.refreshToday")(function* (
    input?: WakaTimeRefreshTodayInput,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* readState();
        const nowMs = yield* Clock.currentTimeMillis;
        if (!state.enabled) {
          return buildStatus(state, nowMs);
        }
        if (
          input?.force !== true &&
          todayFetchedAtMs !== null &&
          nowMs - todayFetchedAtMs < TODAY_CACHE_TTL_MS
        ) {
          return buildStatus(state, nowMs);
        }

        const request = HttpClientRequest.get(`${state.apiUrl}/users/current/status_bar/today`);
        const outcome = yield* executeWakaTimeRequest(state, request).pipe(Effect.result);
        if (outcome._tag === "Failure") {
          connected = false;
          lastError = outcome.failure.detail;
          return buildStatus(state, nowMs);
        }

        const summary = extractTodaySummary(outcome.success);
        connected = true;
        lastError = null;
        todaySeconds = summary.todaySeconds;
        todayText = summary.todayText;
        todayFetchedAtMs = nowMs;
        return buildStatus(state, nowMs);
      }),
    );
  });

  return WakaTimeService.of({
    getSnapshot,
    updateConfig,
    testConnection,
    recordHeartbeat,
    flushQueue,
    refreshToday,
  });
});

export const layer = Layer.effect(WakaTimeService, make);
