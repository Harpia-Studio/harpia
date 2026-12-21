import {
  SecretReference,
  WakaTimeAuthMode,
  type WakaTimeConfig,
  WakaTimeError,
  type WakaTimeFlushResult,
  type WakaTimeHeartbeatDeliveryStatus,
  WakaTimeHeartbeatSource,
  type WakaTimeRecentHeartbeat,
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
import { readLocalWakaTimeConfig } from "./WakaTimeProjectResolver.ts";
import {
  DEFAULT_WAKATIME_API_URL,
  type WakaTimeActiveProjectContext,
  encodeUtf8Base64,
  evaluateActivePriority,
  formatCodingDuration,
  normalizePriorityProjects,
  normalizeWakaTimeApiUrl,
  resolvePriorityTier,
  selectRelayProject,
} from "./WakaTimeRelay.ts";

const STORE_KEY = "wakatime-v1";
const HTTP_TIMEOUT = Duration.seconds(12);
const MAX_QUEUED_HEARTBEATS = 1_000;
const MAX_RECENT_HEARTBEATS = 100;
const FLUSH_BATCH_SIZE = 25;
const TODAY_CACHE_TTL_MS = 2 * 60_000;
const WRITE_BURST_MS = 15_000;
const DEFAULT_HEARTBEAT_INTERVAL_SECONDS = 120;
const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 15 * 60_000;
const MAX_HEARTBEAT_AGE_MS = 7 * 24 * 60 * 60_000;
const USER_AGENT = "harpia/0.1.16 harpia-wakatime/2.0";

const QueuedHeartbeat = Schema.Struct({
  entity: Schema.String,
  type: Schema.Literal("file"),
  time: Schema.Number,
  project: Schema.NullOr(Schema.String),
  project_root_count: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  branch: Schema.NullOr(Schema.String),
  language: Schema.NullOr(Schema.String),
  category: Schema.String,
  is_write: Schema.Boolean,
  plugin: Schema.String,
  source: Schema.optionalKey(WakaTimeHeartbeatSource),
});
type QueuedHeartbeat = typeof QueuedHeartbeat.Type;

const PersistedWakaTimeState = Schema.Struct({
  version: Schema.Literal(1),
  enabled: Schema.Boolean,
  apiUrl: Schema.String,
  authMode: WakaTimeAuthMode,
  credential: Schema.NullOr(Schema.String),
  oauthToken: Schema.optionalKey(Schema.NullOr(Schema.String)),
  credentialSecretRef: Schema.NullOr(Schema.String),
  trackAgentActivity: Schema.Boolean,
  trackOpenChats: Schema.optionalKey(Schema.Boolean),
  showInDetailsPanel: Schema.optionalKey(Schema.Boolean),
  heartbeatIntervalSeconds: Schema.Int,
  relayEnabled: Schema.Boolean,
  relayProjects: Schema.Array(WakaTimeRelayProject),
  relayRotationMinutes: Schema.Int,
  priorityProjects: Schema.optionalKey(Schema.Array(Schema.String)),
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
  oauthToken: null,
  credentialSecretRef: null,
  trackAgentActivity: true,
  trackOpenChats: true,
  showInDetailsPanel: true,
  heartbeatIntervalSeconds: DEFAULT_HEARTBEAT_INTERVAL_SECONDS,
  relayEnabled: false,
  relayProjects: [],
  relayRotationMinutes: 30,
  priorityProjects: [],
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
  const rawText = asString(grandTotal?.text);
  const text =
    rawText && rawText.trim().length > 0
      ? rawText.trim()
      : totalSeconds !== null
        ? formatCodingDuration(totalSeconds)
        : null;
  return { todaySeconds: totalSeconds, todayText: text };
}

function toWireHeartbeat(entry: QueuedHeartbeat): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    entity: entry.entity,
    type: entry.type,
    time: entry.time,
    category: entry.category,
    is_write: entry.is_write,
    plugin: entry.plugin,
  };
  if (entry.project !== null && entry.project.length > 0) {
    payload.project = entry.project;
  }
  if (
    entry.project_root_count !== undefined &&
    entry.project_root_count !== null &&
    entry.project_root_count > 0
  ) {
    payload.project_root_count = entry.project_root_count;
  }
  if (entry.branch !== null && entry.branch.length > 0) {
    payload.branch = entry.branch;
  }
  if (entry.language !== null && entry.language.length > 0) {
    payload.language = entry.language;
  }
  return payload;
}

function extractBulkItemReason(item: unknown): string | null {
  if (!Array.isArray(item)) return null;
  const itemBody = asRecord(item[0]);
  const fromBody = asString(itemBody?.error) ?? asString(itemBody?.message);
  if (fromBody && fromBody.trim().length > 0) {
    return fromBody.trim();
  }
  const fromString = asString(item[0]);
  return fromString && fromString.trim().length > 0 ? fromString.trim() : null;
}

function parseRetryAfterMs(headerValue: string | undefined, nowMs: number): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(MAX_BACKOFF_MS, Math.round(seconds * 1000));
  }
  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    return Math.min(MAX_BACKOFF_MS, Math.max(0, parsedDateMs - nowMs));
  }
  return null;
}

/**
 * Removes expired heartbeats and collapses redundant entries for the same entity/project/branch/category
 * within the configured dedup window so retries never flood `heartbeats.bulk` with duplicates.
 */
function coalesceQueuedHeartbeats(
  queue: ReadonlyArray<QueuedHeartbeat>,
  intervalSeconds: number,
  nowMs: number,
): ReadonlyArray<QueuedHeartbeat> {
  if (queue.length <= 1) {
    const cutoffSec = (nowMs - MAX_HEARTBEAT_AGE_MS) / 1000;
    return queue.filter((entry) => entry.time >= cutoffSec);
  }
  const cutoffSec = (nowMs - MAX_HEARTBEAT_AGE_MS) / 1000;
  const intervalSec = Math.max(15, intervalSeconds);
  const writeGapSec = WRITE_BURST_MS / 1000;
  const lastKeptTimeByKey = new Map<string, number>();
  const result: Array<QueuedHeartbeat> = [];

  for (const entry of queue) {
    if (entry.time < cutoffSec) continue;
    const key = `${entry.entity}\0${entry.project ?? ""}\0${entry.branch ?? ""}\0${entry.category}\0${entry.is_write ? "w" : "r"}`;
    const minGapSec = entry.is_write ? writeGapSec : intervalSec;
    const prevTime = lastKeptTimeByKey.get(key);
    if (prevTime !== undefined && Math.abs(entry.time - prevTime) < minGapSec) {
      continue;
    }
    lastKeptTimeByKey.set(key, entry.time);
    result.push(entry);
  }
  return result;
}

/**
 * Inspects WakaTime's `/users/current/heartbeats.bulk` response payload (`{ responses: [[body, code], ...] }`)
 * so individual 4xx invalid items are isolated while 429/5xx entries stay queued for retry with real error detail.
 */
function partitionBulkResponses(
  batch: ReadonlyArray<QueuedHeartbeat>,
  rawResponse: unknown,
): {
  readonly accepted: ReadonlyArray<QueuedHeartbeat>;
  readonly retryable: ReadonlyArray<QueuedHeartbeat>;
  readonly dropped: ReadonlyArray<QueuedHeartbeat>;
  readonly rateLimited: boolean;
  readonly errorDetail: string | null;
} {
  const root = asRecord(rawResponse);
  const responses = Array.isArray(root?.responses) ? root.responses : null;
  if (!responses || responses.length !== batch.length) {
    return { accepted: batch, retryable: [], dropped: [], rateLimited: false, errorDetail: null };
  }

  const accepted: QueuedHeartbeat[] = [];
  const retryable: QueuedHeartbeat[] = [];
  const dropped: QueuedHeartbeat[] = [];
  let rateLimited = false;
  let errorDetail: string | null = null;

  for (let idx = 0; idx < batch.length; idx += 1) {
    const entry = batch[idx]!;
    const item = responses[idx];
    const statusCode = Array.isArray(item) ? asNumber(item[1]) : null;
    if (statusCode === null || (statusCode >= 200 && statusCode < 300)) {
      accepted.push(entry);
    } else if (statusCode === 429 || statusCode >= 500) {
      if (statusCode === 429) {
        rateLimited = true;
      }
      retryable.push(entry);
      const reason = extractBulkItemReason(item);
      errorDetail ??= reason
        ? `WakaTime returned HTTP ${statusCode}: ${reason.slice(0, 160)} (queued for retry).`
        : `WakaTime returned HTTP ${statusCode} for a heartbeat (queued for retry).`;
    } else {
      dropped.push(entry);
      const reason = extractBulkItemReason(item) ?? `HTTP ${statusCode}`;
      errorDetail ??= `WakaTime rejected a heartbeat (${reason.slice(0, 160)}).`;
    }
  }

  return { accepted, retryable, dropped, rateLimited, errorDetail };
}

const toPublicConfig = (state: PersistedWakaTimeState): WakaTimeConfig => ({
  enabled: state.enabled,
  apiUrl: state.apiUrl,
  authMode: state.authMode,
  hasCredential:
    (state.credential !== null && state.credential.trim().length > 0) ||
    (state.credentialSecretRef !== null && state.credentialSecretRef.trim().length > 0),
  hasOAuthToken:
    (state.oauthToken !== undefined &&
      state.oauthToken !== null &&
      state.oauthToken.trim().length > 0) ||
    Boolean(process.env.WAKATIME_OAUTH_TOKEN?.trim()),
  credentialSecretRef: state.credentialSecretRef,
  trackAgentActivity: state.trackAgentActivity,
  trackOpenChats: state.trackOpenChats ?? true,
  showInDetailsPanel: state.showInDetailsPanel ?? true,
  heartbeatIntervalSeconds: Math.min(300, Math.max(15, state.heartbeatIntervalSeconds)),
  relayEnabled: state.relayEnabled,
  relayProjects: state.relayProjects,
  relayRotationMinutes: state.relayRotationMinutes,
  priorityProjects: normalizePriorityProjects(state.priorityProjects ?? []),
});

export interface WakaTimeServiceShape {
  readonly getSnapshot: () => Effect.Effect<WakaTimeSnapshot, WakaTimeError>;
  readonly updateConfig: (
    input: WakaTimeUpdateConfigInput,
  ) => Effect.Effect<WakaTimeSnapshot, WakaTimeError>;
  readonly testConnection: () => Effect.Effect<WakaTimeTestConnectionResult, WakaTimeError>;
  readonly recordHeartbeat: (
    input: WakaTimeRecordHeartbeatInput,
    options?: { readonly flush?: boolean },
  ) => Effect.Effect<WakaTimeStatus, WakaTimeError>;
  readonly flushQueue: (options?: {
    readonly force?: boolean;
  }) => Effect.Effect<WakaTimeFlushResult, WakaTimeError>;
  readonly refreshToday: (
    input?: WakaTimeRefreshTodayInput,
  ) => Effect.Effect<WakaTimeStatus, WakaTimeError>;
  readonly setActiveProjects: (
    projects: ReadonlyArray<string | WakaTimeActiveProjectContext>,
  ) => Effect.Effect<void>;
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
  let sentCountSession = 0;
  let backoffAttempts = 0;
  let backoffUntilMs: number | null = null;
  let lastRetryAfterMs: number | null = null;
  let activeContexts: ReadonlyArray<WakaTimeActiveProjectContext> = [];
  let recentHeartbeats: Array<WakaTimeRecentHeartbeat> = [];
  const lastDedupByKey = new Map<string, number>();

  const resetBackoff = (): void => {
    backoffAttempts = 0;
    backoffUntilMs = null;
    lastRetryAfterMs = null;
  };

  const scheduleBackoff = (nowMs: number, retryAfterMs?: number | null): number => {
    backoffAttempts = Math.min(backoffAttempts + 1, 10);
    const expDelayMs = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (backoffAttempts - 1));
    const delayMs =
      retryAfterMs !== undefined && retryAfterMs !== null
        ? Math.min(MAX_BACKOFF_MS, Math.max(expDelayMs, retryAfterMs))
        : expDelayMs;
    backoffUntilMs = nowMs + delayMs;
    return delayMs;
  };

  const pushRecentHeartbeat = (
    entry: QueuedHeartbeat,
    status: WakaTimeHeartbeatDeliveryStatus,
  ): void => {
    const timeIso = DateTime.formatIso(DateTime.makeUnsafe(Math.round(entry.time * 1000)));
    const record: WakaTimeRecentHeartbeat = {
      time: timeIso,
      project: entry.project,
      entity: entry.entity,
      branch: entry.branch,
      language: entry.language,
      category: entry.category,
      isWrite: entry.is_write,
      source: entry.source ?? "manual",
      status,
    };
    recentHeartbeats = [record, ...recentHeartbeats].slice(0, MAX_RECENT_HEARTBEATS);
  };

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
    const priorityRules = normalizePriorityProjects(state.priorityProjects ?? []);
    const priorityEval = evaluateActivePriority(priorityRules, activeContexts);
    return {
      enabled: state.enabled,
      connected,
      pendingQueueCount: state.queue.length,
      sentCountSession,
      lastHeartbeatAt: state.lastHeartbeatAt,
      lastFlushAt: state.lastFlushAt,
      lastError,
      todaySeconds,
      todayText,
      activeRelayProject: activeRelay?.name ?? null,
      activePriorityRule: priorityEval.activePriorityRule,
      activeProjects: [...priorityEval.activeProjects],
      suppressedProjects: [...priorityEval.suppressedProjects],
      recentHeartbeats: [...recentHeartbeats],
    };
  };

  const resolveOAuthToken = (state: PersistedWakaTimeState): string | null => {
    const stored = state.oauthToken?.trim();
    if (stored && stored.length > 0) return stored;
    const envToken = process.env.WAKATIME_OAUTH_TOKEN?.trim();
    return envToken && envToken.length > 0 ? envToken : null;
  };

  const resolveAuthHeader = Effect.fn("WakaTimeService.resolveAuthHeader")(function* (
    state: PersistedWakaTimeState,
    purpose: "write" | "read",
  ) {
    const oauthToken = resolveOAuthToken(state);
    const apiCredential = yield* resolveCredential(state);

    if (purpose === "read") {
      if (oauthToken !== null) {
        return { header: `Bearer ${oauthToken}`, usedOAuth: true };
      }
      if (apiCredential !== null) {
        return {
          header: authHeaderFor(state.authMode, apiCredential),
          usedOAuth: state.authMode === "oauth_bearer",
        };
      }
      return null;
    }

    if (apiCredential !== null) {
      return {
        header: authHeaderFor(state.authMode, apiCredential),
        usedOAuth: state.authMode === "oauth_bearer",
      };
    }
    if (oauthToken !== null) {
      return { header: `Bearer ${oauthToken}`, usedOAuth: true };
    }
    return null;
  });

  const executeWakaTimeRequest = Effect.fn("WakaTimeService.executeWakaTimeRequest")(function* (
    state: PersistedWakaTimeState,
    request: HttpClientRequest.HttpClientRequest,
    purpose: "write" | "read",
  ) {
    const resolvedAuth = yield* resolveAuthHeader(state, purpose);
    if (resolvedAuth === null) {
      return yield* new WakaTimeError({
        code: "auth_error",
        detail:
          purpose === "read"
            ? "Add a Personal OAuth token from wakatime.com/oauth to read today's hours."
            : "WakaTime API key is not configured.",
      });
    }

    const authed = request.pipe(
      HttpClientRequest.setHeader("authorization", resolvedAuth.header),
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
    const nowMs = yield* Clock.currentTimeMillis;
    const retryAfterHeader = response.headers["retry-after"];
    lastRetryAfterMs =
      response.status === 429 || response.status === 503
        ? parseRetryAfterMs(retryAfterHeader, nowMs)
        : null;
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
        detail: `WakaTime rejected credentials (HTTP ${response.status}). Check your API key or OAuth token.`,
      });
    }
    if (response.status < 200 || response.status >= 300) {
      const parsedErrorBody =
        rawText.trim().length > 0
          ? yield* decodeUnknownJson(rawText.trim()).pipe(Effect.orElseSucceed(() => null))
          : null;
      const errorRecord = asRecord(parsedErrorBody);
      const extractedDetail =
        asString(errorRecord?.error) ??
        asString(errorRecord?.message) ??
        (rawText.trim().length > 0 ? rawText.trim() : null);
      return yield* new WakaTimeError({
        code: "network_error",
        detail: `WakaTime API returned HTTP ${response.status}${extractedDetail ? `: ${extractedDetail.slice(0, 160)}` : ""}`,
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
    options?: { readonly force?: boolean },
  ) {
    if (!initialState.enabled || initialState.queue.length === 0) {
      return {
        state: initialState,
        sentCount: 0,
      };
    }

    const nowMs = yield* Clock.currentTimeMillis;
    if (options?.force !== true && backoffUntilMs !== null && nowMs < backoffUntilMs) {
      return {
        state: initialState,
        sentCount: 0,
      };
    }

    const coalescedQueue = coalesceQueuedHeartbeats(
      initialState.queue,
      initialState.heartbeatIntervalSeconds,
      nowMs,
    );
    let remaining = [...coalescedQueue];
    let retryBuffer: Array<QueuedHeartbeat> = [];
    let sentCount = 0;
    let queueChanged = coalescedQueue.length !== initialState.queue.length;
    let hitRetryableError = false;

    while (remaining.length > 0) {
      const batch = remaining.slice(0, FLUSH_BATCH_SIZE);
      const wireBatch = batch.map(toWireHeartbeat);
      const bodyJson = yield* encodeUnknownJson(wireBatch).pipe(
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

      const outcome = yield* executeWakaTimeRequest(initialState, request, "write").pipe(
        Effect.result,
      );
      if (outcome._tag === "Failure") {
        connected = false;
        lastError = outcome.failure.detail;
        hitRetryableError = true;
        scheduleBackoff(yield* Clock.currentTimeMillis, lastRetryAfterMs);
        for (const entry of batch) {
          pushRecentHeartbeat(entry, "queued");
        }
        break;
      }

      const partitioned = partitionBulkResponses(batch, outcome.success);
      connected = true;
      lastError = partitioned.errorDetail;
      sentCount += partitioned.accepted.length;
      sentCountSession += partitioned.accepted.length;

      for (const entry of partitioned.accepted) {
        pushRecentHeartbeat(entry, "sent");
      }
      for (const entry of partitioned.retryable) {
        pushRecentHeartbeat(entry, "queued");
      }
      for (const entry of partitioned.dropped) {
        pushRecentHeartbeat(entry, "error");
      }

      retryBuffer.push(...partitioned.retryable);
      remaining = remaining.slice(batch.length);
      if (partitioned.accepted.length > 0 || partitioned.dropped.length > 0) {
        queueChanged = true;
      }
      if (partitioned.retryable.length > 0) {
        hitRetryableError = true;
        scheduleBackoff(yield* Clock.currentTimeMillis, lastRetryAfterMs);
        break;
      }
    }

    if (!hitRetryableError) {
      resetBackoff();
    }

    const finalQueue = [...retryBuffer, ...remaining];
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const nextState: PersistedWakaTimeState = {
      ...initialState,
      queue: finalQueue,
      lastFlushAt: sentCount > 0 ? nowIso : initialState.lastFlushAt,
    };
    if (queueChanged) {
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
        const localConfig = readLocalWakaTimeConfig().publicInfo;
        return {
          config: toPublicConfig(state),
          status: buildStatus(state, nowMs),
          localConfig,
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
        const local = readLocalWakaTimeConfig();

        let importedApiKey: string | undefined;
        let importedApiUrl: string | undefined;
        if (input.importFromLocalConfig === true) {
          if (!local.publicInfo.found || !local.apiKey) {
            return yield* new WakaTimeError({
              code: "invalid_request",
              detail: `No api_key found in ${local.publicInfo.path}.`,
            });
          }
          importedApiKey = local.apiKey;
          if (local.publicInfo.apiUrl) {
            importedApiUrl = local.publicInfo.apiUrl;
          }
        }

        let nextApiUrl = importedApiUrl ?? state.apiUrl;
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

        let nextSecretRef = importedApiKey !== undefined ? null : state.credentialSecretRef;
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

        const nextCredential =
          importedApiKey !== undefined
            ? importedApiKey
            : input.credential === undefined
              ? state.credential
              : input.credential;

        const nextAuthMode =
          importedApiKey !== undefined ? "api_key" : (input.authMode ?? state.authMode);

        const nextOAuthToken =
          input.oauthToken === undefined ? (state.oauthToken ?? null) : input.oauthToken;

        const connectionChanged =
          nextApiUrl !== state.apiUrl ||
          nextAuthMode !== state.authMode ||
          nextCredential !== state.credential ||
          nextOAuthToken !== (state.oauthToken ?? null) ||
          nextSecretRef !== state.credentialSecretRef;

        const nextState: PersistedWakaTimeState = {
          ...state,
          enabled:
            input.enabled !== undefined
              ? input.enabled
              : importedApiKey !== undefined
                ? true
                : state.enabled,
          apiUrl: nextApiUrl,
          authMode: nextAuthMode,
          credential: nextCredential,
          oauthToken: nextOAuthToken,
          credentialSecretRef: nextSecretRef,
          trackAgentActivity: input.trackAgentActivity ?? state.trackAgentActivity,
          trackOpenChats: input.trackOpenChats ?? state.trackOpenChats ?? true,
          showInDetailsPanel: input.showInDetailsPanel ?? state.showInDetailsPanel ?? true,
          heartbeatIntervalSeconds:
            input.heartbeatIntervalSeconds ?? state.heartbeatIntervalSeconds,
          relayEnabled: input.relayEnabled ?? state.relayEnabled,
          relayProjects: input.relayProjects ?? state.relayProjects,
          relayRotationMinutes: input.relayRotationMinutes ?? state.relayRotationMinutes,
          priorityProjects:
            input.priorityProjects !== undefined
              ? [...normalizePriorityProjects(input.priorityProjects)]
              : (state.priorityProjects ?? []),
        };
        yield* writeState(nextState);
        if (connectionChanged) {
          connected = false;
          lastError = null;
          todaySeconds = null;
          todayText = null;
          todayFetchedAtMs = null;
          resetBackoff();
        }
        const nowMs = yield* Clock.currentTimeMillis;
        return {
          config: toPublicConfig(nextState),
          status: buildStatus(nextState, nowMs),
          localConfig: local.publicInfo,
        } satisfies WakaTimeSnapshot;
      }),
    );
  });

  const testConnection = Effect.fn("WakaTimeService.testConnection")(function* () {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* readState();
        const request = HttpClientRequest.get(`${state.apiUrl}/users/current/status_bar/today`);
        const outcome = yield* executeWakaTimeRequest(state, request, "read").pipe(Effect.result);
        if (outcome._tag === "Failure") {
          const hasApiKey = (yield* resolveCredential(state)) !== null;
          const hasOAuth = resolveOAuthToken(state) !== null;
          if (outcome.failure.code === "auth_error" && hasApiKey && !hasOAuth) {
            return {
              ok: false,
              message:
                "WakaTime API keys are write-only on some accounts. Add a Personal OAuth token from wakatime.com/oauth to read today's hours, or click Send test heartbeat to verify your API key.",
              todaySeconds: null,
              todayText: null,
            } satisfies WakaTimeTestConnectionResult;
          }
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
    options?: { readonly flush?: boolean },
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
        const effectiveProject = activeRelay?.name ?? (input.project?.trim() || null);
        const priorityRules = normalizePriorityProjects(state.priorityProjects ?? []);
        if (input.source !== "manual" && priorityRules.length > 0) {
          const priorityEval = evaluateActivePriority(priorityRules, activeContexts);
          if (priorityEval.winningTier !== null) {
            const incomingTier = resolvePriorityTier(priorityRules, [
              effectiveProject,
              input.workspaceProject,
            ]);
            if (incomingTier === null || incomingTier.tier > priorityEval.winningTier) {
              return buildStatus(state, nowMs);
            }
          }
        }
        const branch = input.branch?.trim() || null;
        const dedupKey = `${input.entity}\0${effectiveProject ?? ""}\0${branch ?? ""}`;
        const lastSentMs = lastDedupByKey.get(dedupKey);
        const intervalMs = Math.max(15, state.heartbeatIntervalSeconds) * 1000;
        const minGapMs = input.isWrite === true ? WRITE_BURST_MS : intervalMs;
        if (
          input.source !== "manual" &&
          lastSentMs !== undefined &&
          nowMs - lastSentMs < minGapMs
        ) {
          return buildStatus(state, nowMs);
        }

        lastDedupByKey.set(dedupKey, nowMs);
        if (lastDedupByKey.size > 512) {
          const oldestKey = lastDedupByKey.keys().next().value;
          if (oldestKey !== undefined) lastDedupByKey.delete(oldestKey);
        }

        const entry: QueuedHeartbeat = {
          entity: input.entity,
          type: "file",
          time: nowMs / 1000,
          project: effectiveProject,
          ...(input.projectRootCount !== undefined
            ? { project_root_count: input.projectRootCount }
            : {}),
          branch,
          language: input.language?.trim() || null,
          category: input.category ?? "coding",
          is_write: input.isWrite === true,
          plugin: USER_AGENT,
          source: input.source ?? "manual",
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

        if (options?.flush === false) {
          return buildStatus(queuedState, nowMs);
        }

        const flushed = yield* flushUnlocked(queuedState, { force: input.source === "manual" });
        return buildStatus(flushed.state, nowMs);
      }),
    );
  });

  const flushQueue = Effect.fn("WakaTimeService.flushQueue")(function* (options?: {
    readonly force?: boolean;
  }) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* readState();
        const flushed = yield* flushUnlocked(state, { force: options?.force ?? true });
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
        if (input?.force !== true && backoffUntilMs !== null && nowMs < backoffUntilMs) {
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
        const outcome = yield* executeWakaTimeRequest(state, request, "read").pipe(Effect.result);
        if (outcome._tag === "Failure") {
          const hasApiKey = (yield* resolveCredential(state)) !== null;
          const hasOAuth = resolveOAuthToken(state) !== null;
          // Do not mark write-only API key heartbeats as broken when OAuth token is simply absent.
          if (!(outcome.failure.code === "auth_error" && hasApiKey && !hasOAuth)) {
            connected = false;
            lastError = outcome.failure.detail;
          }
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

  const setActiveProjects = Effect.fn("WakaTimeService.setActiveProjects")(function* (
    projects: ReadonlyArray<string | WakaTimeActiveProjectContext>,
  ) {
    yield* Effect.sync(() => {
      const normalized: Array<WakaTimeActiveProjectContext> = [];
      const seen = new Set<string>();
      for (const item of projects) {
        const ctx: WakaTimeActiveProjectContext =
          typeof item === "string" ? { project: item } : item;
        const project = ctx.project.trim();
        if (project.length === 0) continue;
        const workspaceProject = ctx.workspaceProject?.trim() || null;
        const key = `${project}\0${workspaceProject ?? ""}`;
        if (seen.has(key)) continue;
        seen.add(key);
        normalized.push({ project, workspaceProject });
      }
      activeContexts = normalized;
    });
  });

  return WakaTimeService.of({
    getSnapshot,
    updateConfig,
    testConnection,
    recordHeartbeat,
    flushQueue,
    refreshToday,
    setActiveProjects,
  });
});

export const layer = Layer.effect(WakaTimeService, make);
