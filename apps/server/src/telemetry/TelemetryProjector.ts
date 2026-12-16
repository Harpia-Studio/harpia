import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderTurn,
  OrchestrationV2StoredEvent,
  OrchestrationV2TurnItem,
} from "@harpia/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventStoreV2 from "../orchestration-v2/EventStore.ts";
import { ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION } from "../orchestration-v2/ProjectionStore.ts";
import { TelemetryScrubber } from "./TelemetryScrubber.ts";

export const TELEMETRY_PROJECTION_NAME = "telemetry-projections";
export const TELEMETRY_SCRUB_MAX_BYTES = 64 * 1024;
const DEFAULT_BATCH_SIZE = 200;
const DEFAULT_POLL_INTERVAL = Duration.millis(500);

export type TelemetryActionStage = "proposal" | "start" | "update" | "approval" | "result";

export const STAGE_INPUT_PRIORITY: Readonly<Record<TelemetryActionStage, number>> = {
  start: 40,
  update: 30,
  result: 20,
  proposal: 10,
  approval: 0,
};

export interface TelemetryStageRef {
  readonly stage: TelemetryActionStage;
  readonly sequence: number;
  readonly eventId: string;
  readonly status: string;
  readonly occurredAt: number;
}

const TelemetryStageRefSchema = Schema.Struct({
  stage: Schema.Literals(["proposal", "start", "update", "approval", "result"]),
  sequence: Schema.Number,
  eventId: Schema.String,
  status: Schema.String,
  occurredAt: Schema.Number,
});

const encodeStageRefsJson = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(TelemetryStageRefSchema)),
);

export class TelemetryProjectorError extends Schema.TaggedError<TelemetryProjectorError>()(
  "TelemetryProjectorError",
  {
    operation: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Telemetry projector failed during ${this.operation}.`;
  }
}

export interface TelemetryBackfillOptions {
  readonly fromSequence?: number | undefined;
  readonly batchSize?: number | undefined;
}

export interface TelemetryBackfillResult {
  readonly processedEvents: number;
  readonly actionsUpserted: number;
  readonly costEntriesUpserted: number;
  readonly watermark: number;
}

export interface TelemetryProjectorStatus {
  readonly watermark: number;
  readonly headSequence: number;
  readonly lag: number;
  readonly running: boolean;
}

export interface TelemetryProjectorOptions {
  readonly batchSize?: number | undefined;
  readonly pollInterval?: Duration.Input | undefined;
  readonly autoStart?: boolean | undefined;
}

export interface TelemetryProjectorShape {
  /** Catch up `telemetry-projections` monotonically to at least `targetSequence ?? head`. */
  readonly drain: (targetSequence?: number) => Effect.Effect<number, TelemetryProjectorError>;
  /** Idempotently project historical events from `fromSequence` (default 0) through head. */
  readonly backfill: (
    options?: TelemetryBackfillOptions,
  ) => Effect.Effect<TelemetryBackfillResult, TelemetryProjectorError>;
  /** Current projected sequence stored in `orchestration_v2_projection_metadata`. */
  readonly watermark: () => Effect.Effect<number, TelemetryProjectorError>;
  /** Live projector lag and background fiber status. */
  readonly status: () => Effect.Effect<TelemetryProjectorStatus, TelemetryProjectorError>;
}

interface ExistingActionRow {
  readonly id: string;
  readonly tool_name: string;
  readonly status: string;
  readonly input_priority: number;
  readonly scrubbed_input: string | null;
  readonly scrubbed_output: string | null;
  readonly exit_code: number | null;
  readonly started_at: number | null;
  readonly finished_at: number | null;
  readonly start_sequence: number;
  readonly end_sequence: number;
  readonly stage_refs_json: string;
}

interface ExistingCostRow {
  readonly id: string;
  readonly run_id: string | null;
  readonly turn_id: string | null;
  readonly model_id: string;
  readonly input_tokens: number;
  readonly cached_input_tokens: number;
  readonly cache_creation_tokens: number;
  readonly output_tokens: number;
  readonly reasoning_tokens: number;
  readonly usage_status: string;
  readonly conflict_flag: number;
  readonly sequence: number;
  readonly recorded_at: number;
}

interface ExtractedActionEvent {
  readonly kind: "action";
  readonly id: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly turnId: string | null;
  readonly providerKind: string;
  readonly toolName: string;
  readonly status: string;
  readonly rawInput: string | null;
  readonly rawOutput: string | null;
  readonly exitCode: number | null;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
  readonly sequence: number;
  readonly eventId: string;
  readonly occurredAt: number;
}

interface ExtractedApprovalEvent {
  readonly kind: "approval";
  readonly parentActionId: string;
  readonly status: string;
  readonly sequence: number;
  readonly eventId: string;
  readonly occurredAt: number;
}

interface ExtractedCostEvent {
  readonly kind: "cost";
  readonly threadId: string;
  readonly runId: string | null;
  readonly turnId: string | null;
  readonly providerKind: string;
  readonly modelId: string;
  readonly scopeKind: "response" | "turn";
  readonly responseOrTurnKey: string;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly usageStatus: "observed" | "zero_untrusted" | "missing";
  readonly sequence: number;
  readonly recordedAt: number;
}

type PreparedOperation =
  | (Omit<ExtractedActionEvent, "rawInput" | "rawOutput"> & {
      readonly scrubbedInput: string | null;
      readonly scrubbedOutput: string | null;
    })
  | ExtractedApprovalEvent
  | ExtractedCostEvent;

function stringifyUnknown(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function resolveProviderKind(event: OrchestrationV2DomainEvent, refDriver?: string | null): string {
  return event.driver ?? refDriver ?? "unknown";
}

function extractTurnItemEvent(
  stored: OrchestrationV2StoredEvent,
  item: OrchestrationV2TurnItem,
): ExtractedActionEvent | ExtractedApprovalEvent | null {
  const { event, sequence } = stored;
  const occurredAt = DateTime.toEpochMillis(event.occurredAt);

  if (item.type === "approval_request") {
    if (item.parentItemId === null) return null;
    return {
      kind: "approval",
      parentActionId: item.parentItemId,
      status: item.status,
      sequence,
      eventId: event.id,
      occurredAt,
    };
  }

  let toolName: string;
  let rawInput: string | null = null;
  let rawOutput: string | null = null;
  let exitCode: number | null = null;

  switch (item.type) {
    case "command_execution":
      toolName = "command_execution";
      rawInput = item.input;
      rawOutput = item.output ?? null;
      exitCode = item.exitCode ?? null;
      break;
    case "dynamic_tool":
      toolName = item.toolName ?? item.title ?? "dynamic_tool";
      rawInput = stringifyUnknown(item.input);
      rawOutput = stringifyUnknown(item.output);
      break;
    case "file_change":
      toolName = "file_change";
      rawInput =
        item.changes !== undefined && item.changes.length > 0
          ? stringifyUnknown({ fileName: item.fileName, changes: item.changes })
          : item.fileName;
      rawOutput = item.diffStr ?? null;
      break;
    case "file_search":
      toolName = "file_search";
      rawInput = item.pattern ?? null;
      rawOutput = item.results !== undefined ? stringifyUnknown(item.results) : null;
      break;
    case "web_search":
      toolName = "web_search";
      rawInput = item.patterns !== undefined ? stringifyUnknown(item.patterns) : null;
      rawOutput = item.results !== undefined ? stringifyUnknown(item.results) : null;
      break;
    default:
      return null;
  }

  return {
    kind: "action",
    id: item.id,
    threadId: item.threadId,
    runId: item.runId ?? event.runId ?? null,
    turnId: item.providerTurnId ?? null,
    providerKind: resolveProviderKind(event, item.nativeItemRef?.driver),
    toolName,
    status: item.status,
    rawInput,
    rawOutput,
    exitCode,
    startedAt: item.startedAt !== null ? DateTime.toEpochMillis(item.startedAt) : null,
    finishedAt: item.completedAt !== null ? DateTime.toEpochMillis(item.completedAt) : null,
    sequence,
    eventId: event.id,
    occurredAt,
  };
}

const TERMINAL_TURN_STATUSES = new Set(["completed", "failed", "interrupted", "cancelled"]);

function extractProviderTurnCostEvent(
  stored: OrchestrationV2StoredEvent,
  turn: OrchestrationV2ProviderTurn,
): ExtractedCostEvent | null {
  const { event, sequence } = stored;
  const recordedAt = DateTime.toEpochMillis(event.occurredAt);
  const providerKind = resolveProviderKind(
    event,
    turn.nativeTurnRef?.driver ?? turn.nativeThreadRef?.driver,
  );
  const nativeId = turn.nativeTurnRef?.nativeId ?? null;
  const scopeKind: "response" | "turn" =
    nativeId !== null && nativeId.length > 0 ? "response" : "turn";
  const responseOrTurnKey = scopeKind === "response" && nativeId !== null ? nativeId : turn.id;

  const turnUsage = turn.turnTokenUsage;
  const legacyUsage = turn.tokenUsage;

  if (turnUsage !== undefined) {
    const modelId = turnUsage.models?.[0] ?? turn.model ?? "unknown";
    if (turnUsage.usageStatus === "unavailable") {
      return {
        kind: "cost",
        threadId: event.threadId,
        runId: event.runId ?? null,
        turnId: turn.id,
        providerKind,
        modelId,
        scopeKind,
        responseOrTurnKey,
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        usageStatus: "missing",
        sequence,
        recordedAt,
      };
    }

    const cachedInputTokens = Math.max(0, turnUsage.cachedInputTokens ?? 0);
    const cacheCreationTokens = Math.max(0, turnUsage.cacheCreationTokens ?? 0);
    const rawInput = Math.max(0, turnUsage.inputTokens ?? 0);
    const inputTokens = Math.max(0, rawInput - cachedInputTokens - cacheCreationTokens);
    const reasoningTokens = Math.max(0, turnUsage.reasoningTokens ?? 0);
    const rawOutput = Math.max(0, turnUsage.outputTokens ?? 0);
    const outputTokens = Math.max(0, rawOutput - reasoningTokens);

    const total =
      inputTokens + cachedInputTokens + cacheCreationTokens + outputTokens + reasoningTokens;
    const usageStatus: "observed" | "zero_untrusted" | "missing" =
      turnUsage.inputTokens === undefined && turnUsage.outputTokens === undefined
        ? "missing"
        : total === 0 && turnUsage.localCommand !== true
          ? "zero_untrusted"
          : "observed";

    return {
      kind: "cost",
      threadId: event.threadId,
      runId: event.runId ?? null,
      turnId: turn.id,
      providerKind,
      modelId,
      scopeKind,
      responseOrTurnKey,
      inputTokens,
      cachedInputTokens,
      cacheCreationTokens,
      outputTokens,
      reasoningTokens,
      usageStatus,
      sequence,
      recordedAt,
    };
  }

  if (legacyUsage !== undefined) {
    const modelId = turn.model ?? "unknown";
    const cachedInputTokens = Math.max(0, legacyUsage.cachedInputTokens ?? 0);
    const cacheCreationTokens = 0;
    const rawInput = Math.max(0, legacyUsage.inputTokens ?? 0);
    const inputTokens = Math.max(0, rawInput - cachedInputTokens);
    const reasoningTokens = Math.max(0, legacyUsage.reasoningOutputTokens ?? 0);
    const rawOutput = Math.max(0, legacyUsage.outputTokens ?? 0);
    const outputTokens = Math.max(0, rawOutput - reasoningTokens);

    const total =
      inputTokens + cachedInputTokens + cacheCreationTokens + outputTokens + reasoningTokens;
    const usageStatus: "observed" | "zero_untrusted" | "missing" =
      legacyUsage.inputTokens === undefined && legacyUsage.outputTokens === undefined
        ? "missing"
        : total === 0
          ? "zero_untrusted"
          : "observed";

    return {
      kind: "cost",
      threadId: event.threadId,
      runId: event.runId ?? null,
      turnId: turn.id,
      providerKind,
      modelId,
      scopeKind,
      responseOrTurnKey,
      inputTokens,
      cachedInputTokens,
      cacheCreationTokens,
      outputTokens,
      reasoningTokens,
      usageStatus,
      sequence,
      recordedAt,
    };
  }

  if (!TERMINAL_TURN_STATUSES.has(turn.status)) {
    return null;
  }

  return {
    kind: "cost",
    threadId: event.threadId,
    runId: event.runId ?? null,
    turnId: turn.id,
    providerKind,
    modelId: turn.model ?? "unknown",
    scopeKind,
    responseOrTurnKey,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    usageStatus: "missing",
    sequence,
    recordedAt,
  };
}

function parseStageRefs(json: string): Array<TelemetryStageRef> {
  try {
    const parsed = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed as Array<TelemetryStageRef>;
  } catch {
    return [];
  }
}

function mergeStageRefs(
  existing: ReadonlyArray<TelemetryStageRef>,
  incoming: TelemetryStageRef,
): Array<TelemetryStageRef> {
  if (existing.some((ref) => ref.sequence === incoming.sequence)) {
    return [...existing];
  }
  return [...existing, incoming].toSorted((a, b) => a.sequence - b.sequence);
}

function classifyActionStage(
  status: string,
  existingRefs: ReadonlyArray<TelemetryStageRef>,
  sequence: number,
): TelemetryActionStage {
  switch (status) {
    case "idle":
    case "pending":
      return "proposal";
    case "waiting":
      return "approval";
    case "running": {
      const hasEarlierStart = existingRefs.some(
        (ref) => ref.stage === "start" && ref.sequence < sequence,
      );
      return hasEarlierStart ? "update" : "start";
    }
    default:
      return "result";
  }
}

function computeDurationMs(startedAt: number | null, finishedAt: number | null): number | null {
  if (startedAt === null || finishedAt === null) return null;
  const delta = finishedAt - startedAt;
  return delta >= 0 ? delta : null;
}

const make = Effect.fn("TelemetryProjector.make")(function* (
  options: TelemetryProjectorOptions = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const eventStore = yield* EventStoreV2.EventStoreV2;
  const scrubber = yield* TelemetryScrubber;

  const batchSize = Math.max(1, Math.floor(options.batchSize ?? DEFAULT_BATCH_SIZE));
  const pollInterval = Duration.fromInputUnsafe(options.pollInterval ?? DEFAULT_POLL_INTERVAL);
  const autoStart = options.autoStart ?? true;

  const lock = yield* Semaphore.make(1);
  const runningRef = yield* Ref.make(false);

  const readHeadSequence = () =>
    sql<{ readonly sequence: number }>`
        SELECT COALESCE((SELECT MAX(sequence) FROM orchestration_events), 0) AS sequence
      `.pipe(Effect.map((rows) => rows[0]?.sequence ?? 0));

  const readWatermarkRow = () =>
    sql<{ readonly last_sequence: number }>`
        SELECT last_sequence
        FROM orchestration_v2_projection_metadata
        WHERE projection_name = ${TELEMETRY_PROJECTION_NAME}
      `.pipe(Effect.map((rows) => rows[0]?.last_sequence));

  const writeWatermarkMonotonic = Effect.fnUntraced(function* (sequence: number) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
          INSERT INTO orchestration_v2_projection_metadata (
            projection_name, schema_version, last_sequence, updated_at
          )
          VALUES (
            ${TELEMETRY_PROJECTION_NAME},
            ${ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
            ${sequence},
            ${now}
          )
          ON CONFLICT(projection_name) DO UPDATE SET
            last_sequence = MAX(orchestration_v2_projection_metadata.last_sequence, excluded.last_sequence),
            updated_at = excluded.updated_at
        `;
  });

  // On first startup when 'telemetry-projections' is absent, initialize it to MAX(sequence)
  // so live tailing starts at head without stalling pruneEventStore or blocking on old history.
  const ensureInitialized = Effect.gen(function* () {
    const existing = yield* readWatermarkRow();
    if (existing !== undefined) return existing;
    const head = yield* readHeadSequence();
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        )
        VALUES (
          ${TELEMETRY_PROJECTION_NAME},
          ${ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
          ${head},
          ${now}
        )
        ON CONFLICT(projection_name) DO NOTHING
      `;
    const after = yield* readWatermarkRow();
    return after ?? head;
  });

  yield* ensureInitialized.pipe(
    Effect.mapError(
      (cause) => new TelemetryProjectorError({ operation: "initialize watermark", cause }),
    ),
  );

  const prepareBatchOperations = (events: ReadonlyArray<OrchestrationV2StoredEvent>) =>
    Effect.forEach(events, (stored): Effect.Effect<PreparedOperation | null> => {
      if (stored.event.type === "turn-item.updated") {
        const extracted = extractTurnItemEvent(stored, stored.event.payload);
        if (extracted === null) return Effect.succeed(null);
        if (extracted.kind === "approval") return Effect.succeed(extracted);
        return Effect.gen(function* () {
          const scrubbedIn = yield* scrubber.scrubOptional(extracted.rawInput, {
            maxBytes: TELEMETRY_SCRUB_MAX_BYTES,
          });
          const scrubbedOut = yield* scrubber.scrubOptional(extracted.rawOutput, {
            maxBytes: TELEMETRY_SCRUB_MAX_BYTES,
          });
          return {
            kind: "action",
            id: extracted.id,
            threadId: extracted.threadId,
            runId: extracted.runId,
            turnId: extracted.turnId,
            providerKind: extracted.providerKind,
            toolName: extracted.toolName,
            status: extracted.status,
            scrubbedInput: scrubbedIn?.text ?? null,
            scrubbedOutput: scrubbedOut?.text ?? null,
            exitCode: extracted.exitCode,
            startedAt: extracted.startedAt,
            finishedAt: extracted.finishedAt,
            sequence: extracted.sequence,
            eventId: extracted.eventId,
            occurredAt: extracted.occurredAt,
          };
        });
      }
      if (stored.event.type === "provider-turn.updated") {
        return Effect.succeed(extractProviderTurnCostEvent(stored, stored.event.payload));
      }
      return Effect.succeed(null);
    }).pipe(Effect.map((ops) => ops.filter((op): op is PreparedOperation => op !== null)));

  const applyActionOp = Effect.fnUntraced(function* (
    op: Extract<PreparedOperation, { readonly kind: "action" }>,
  ) {
    const rows = yield* sql<ExistingActionRow>`
          SELECT
            id, tool_name, status, input_priority, scrubbed_input, scrubbed_output,
            exit_code, started_at, finished_at, start_sequence, end_sequence, stage_refs_json
          FROM telemetry_actions
          WHERE id = ${op.id}
        `;
    const existing = rows[0];

    if (existing === undefined) {
      const stage = classifyActionStage(op.status, [], op.sequence);
      const hasInput = op.scrubbedInput !== null && op.scrubbedInput.length > 0;
      const inputPriority = hasInput ? STAGE_INPUT_PRIORITY[stage] : 0;
      const stageRefs: Array<TelemetryStageRef> = [
        {
          stage,
          sequence: op.sequence,
          eventId: op.eventId,
          status: op.status,
          occurredAt: op.occurredAt,
        },
      ];
      const durationMs = computeDurationMs(op.startedAt, op.finishedAt);

      yield* sql`
            INSERT INTO telemetry_actions (
              id, thread_id, run_id, turn_id, provider_kind, tool_name, status,
              input_priority, scrubbed_input, scrubbed_output, exit_code, duration_ms,
              started_at, finished_at, start_sequence, end_sequence, stage_refs_json
            )
            VALUES (
              ${op.id}, ${op.threadId}, ${op.runId}, ${op.turnId}, ${op.providerKind},
              ${op.toolName}, ${op.status}, ${inputPriority}, ${op.scrubbedInput},
              ${op.scrubbedOutput}, ${op.exitCode}, ${durationMs}, ${op.startedAt},
              ${op.finishedAt}, ${op.sequence}, ${op.sequence}, ${encodeStageRefsJson(stageRefs)}
            )
          `;
      return true;
    }

    const existingRefs = parseStageRefs(existing.stage_refs_json);
    const stage = classifyActionStage(op.status, existingRefs, op.sequence);
    const incomingPriority = STAGE_INPUT_PRIORITY[stage];
    const hasIncomingInput = op.scrubbedInput !== null && op.scrubbedInput.length > 0;
    const shouldReplaceInput =
      hasIncomingInput &&
      (existing.scrubbed_input === null ||
        existing.scrubbed_input.length === 0 ||
        incomingPriority > existing.input_priority ||
        (incomingPriority === existing.input_priority && op.sequence >= existing.end_sequence));

    const nextInput = shouldReplaceInput ? op.scrubbedInput : existing.scrubbed_input;
    const nextInputPriority = shouldReplaceInput ? incomingPriority : existing.input_priority;

    const nextOutput =
      op.scrubbedOutput !== null &&
      (op.sequence >= existing.end_sequence || existing.scrubbed_output === null)
        ? op.scrubbedOutput
        : existing.scrubbed_output;

    const nextStatus = op.sequence >= existing.end_sequence ? op.status : existing.status;

    const nextExitCode =
      op.exitCode !== null && (op.sequence >= existing.end_sequence || existing.exit_code === null)
        ? op.exitCode
        : existing.exit_code;

    const nextStartedAt =
      existing.started_at === null
        ? op.startedAt
        : op.startedAt !== null && op.startedAt < existing.started_at
          ? op.startedAt
          : existing.started_at;

    const nextFinishedAt =
      op.finishedAt !== null &&
      (existing.finished_at === null || op.sequence >= existing.end_sequence)
        ? op.finishedAt
        : existing.finished_at;

    const nextDurationMs = computeDurationMs(nextStartedAt, nextFinishedAt);
    const nextStartSeq = Math.min(existing.start_sequence, op.sequence);
    const nextEndSeq = Math.max(existing.end_sequence, op.sequence);
    const nextStageRefs = mergeStageRefs(existingRefs, {
      stage,
      sequence: op.sequence,
      eventId: op.eventId,
      status: op.status,
      occurredAt: op.occurredAt,
    });

    yield* sql`
          UPDATE telemetry_actions
          SET
            run_id = COALESCE(run_id, ${op.runId}),
            turn_id = COALESCE(turn_id, ${op.turnId}),
            tool_name = ${op.toolName},
            status = ${nextStatus},
            input_priority = ${nextInputPriority},
            scrubbed_input = ${nextInput},
            scrubbed_output = ${nextOutput},
            exit_code = ${nextExitCode},
            duration_ms = ${nextDurationMs},
            started_at = ${nextStartedAt},
            finished_at = ${nextFinishedAt},
            start_sequence = ${nextStartSeq},
            end_sequence = ${nextEndSeq},
            stage_refs_json = ${encodeStageRefsJson(nextStageRefs)}
          WHERE id = ${op.id}
        `;
    return true;
  });

  const applyApprovalOp = Effect.fnUntraced(function* (op: ExtractedApprovalEvent) {
    const rows = yield* sql<{
      readonly id: string;
      readonly start_sequence: number;
      readonly end_sequence: number;
      readonly stage_refs_json: string;
    }>`
          SELECT id, start_sequence, end_sequence, stage_refs_json
          FROM telemetry_actions
          WHERE id = ${op.parentActionId}
        `;
    const existing = rows[0];
    if (existing === undefined) return false;

    const nextStageRefs = mergeStageRefs(parseStageRefs(existing.stage_refs_json), {
      stage: "approval",
      sequence: op.sequence,
      eventId: op.eventId,
      status: op.status,
      occurredAt: op.occurredAt,
    });
    const nextStartSeq = Math.min(existing.start_sequence, op.sequence);
    const nextEndSeq = Math.max(existing.end_sequence, op.sequence);

    yield* sql`
          UPDATE telemetry_actions
          SET
            start_sequence = ${nextStartSeq},
            end_sequence = ${nextEndSeq},
            stage_refs_json = ${encodeStageRefsJson(nextStageRefs)}
          WHERE id = ${op.parentActionId}
        `;
    return true;
  });

  const applyCostOp = Effect.fnUntraced(function* (op: ExtractedCostEvent) {
    if (op.scopeKind === "response") {
      const id = `cost:response:${op.providerKind}:${op.responseOrTurnKey}@${op.sequence}`;
      const rows = yield* sql<ExistingCostRow>`
            SELECT
              id, run_id, turn_id, model_id, input_tokens, cached_input_tokens,
              cache_creation_tokens, output_tokens, reasoning_tokens, usage_status,
              conflict_flag, sequence, recorded_at
            FROM telemetry_cost_ledger
            WHERE scope_kind = 'response'
              AND provider_kind = ${op.providerKind}
              AND response_or_turn_key = ${op.responseOrTurnKey}
              AND sequence <= ${op.sequence}
            ORDER BY sequence DESC, id DESC
            LIMIT 1
          `;
      const existing = rows[0];
      if (existing === undefined) {
        yield* sql`
              INSERT INTO telemetry_cost_ledger (
                id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
                response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
                output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at
              )
              VALUES (
                ${id}, ${op.threadId}, ${op.runId}, ${op.turnId}, ${op.providerKind},
                ${op.modelId}, 'response', ${op.responseOrTurnKey},
                ${op.inputTokens}, ${op.cachedInputTokens}, ${op.cacheCreationTokens},
                ${op.outputTokens}, ${op.reasoningTokens}, ${op.usageStatus}, 0,
                ${op.sequence}, ${op.recordedAt}
              )
            `;
        return true;
      }

      if (existing.sequence === op.sequence) {
        return false;
      }

      if (existing.usage_status !== "observed" && op.usageStatus === "observed") {
        yield* sql`
              INSERT INTO telemetry_cost_ledger (
                id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
                response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
                output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at
              )
              VALUES (
                ${id}, ${op.threadId}, ${op.runId ?? existing.run_id}, ${op.turnId ?? existing.turn_id},
                ${op.providerKind}, ${op.modelId}, 'response', ${op.responseOrTurnKey},
                ${op.inputTokens}, ${op.cachedInputTokens}, ${op.cacheCreationTokens},
                ${op.outputTokens}, ${op.reasoningTokens}, 'observed', ${existing.conflict_flag},
                ${op.sequence}, ${Math.max(existing.recorded_at, op.recordedAt)}
              )
            `;
        return true;
      }

      const countsDiffer =
        existing.input_tokens !== op.inputTokens ||
        existing.cached_input_tokens !== op.cachedInputTokens ||
        existing.cache_creation_tokens !== op.cacheCreationTokens ||
        existing.output_tokens !== op.outputTokens ||
        existing.reasoning_tokens !== op.reasoningTokens;

      if (existing.usage_status === "observed" && op.usageStatus === "observed" && countsDiffer) {
        if (existing.conflict_flag === 0) {
          yield* sql`
                INSERT INTO telemetry_cost_ledger (
                  id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
                  response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
                  output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at
                )
                VALUES (
                  ${id}, ${op.threadId}, ${existing.run_id}, ${existing.turn_id},
                  ${op.providerKind}, ${existing.model_id}, 'response', ${op.responseOrTurnKey},
                  ${existing.input_tokens}, ${existing.cached_input_tokens},
                  ${existing.cache_creation_tokens}, ${existing.output_tokens},
                  ${existing.reasoning_tokens}, ${existing.usage_status}, 1,
                  ${op.sequence}, ${Math.max(existing.recorded_at, op.recordedAt)}
                )
              `;
          return true;
        }
      }
      return false;
    }

    const id = `cost:turn:${op.threadId}:${op.responseOrTurnKey}@${op.sequence}`;
    const rows = yield* sql<ExistingCostRow>`
          SELECT
            id, run_id, turn_id, model_id, input_tokens, cached_input_tokens,
            cache_creation_tokens, output_tokens, reasoning_tokens, usage_status,
            conflict_flag, sequence, recorded_at
          FROM telemetry_cost_ledger
          WHERE scope_kind = 'turn'
            AND thread_id = ${op.threadId}
            AND response_or_turn_key = ${op.responseOrTurnKey}
            AND sequence <= ${op.sequence}
          ORDER BY sequence DESC, id DESC
          LIMIT 1
        `;
    const existing = rows[0];
    if (existing === undefined) {
      yield* sql`
            INSERT INTO telemetry_cost_ledger (
              id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
              response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
              output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at
            )
            VALUES (
              ${id}, ${op.threadId}, ${op.runId}, ${op.turnId}, ${op.providerKind},
              ${op.modelId}, 'turn', ${op.responseOrTurnKey},
              ${op.inputTokens}, ${op.cachedInputTokens}, ${op.cacheCreationTokens},
              ${op.outputTokens}, ${op.reasoningTokens}, ${op.usageStatus}, 0,
              ${op.sequence}, ${op.recordedAt}
            )
          `;
      return true;
    }

    if (existing.sequence === op.sequence) {
      return false;
    }

    yield* sql`
          INSERT INTO telemetry_cost_ledger (
            id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
            response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
            output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at
          )
          VALUES (
            ${id}, ${op.threadId}, ${op.runId ?? existing.run_id}, ${op.turnId ?? existing.turn_id},
            ${op.providerKind}, ${op.modelId}, 'turn', ${op.responseOrTurnKey},
            ${op.inputTokens}, ${op.cachedInputTokens}, ${op.cacheCreationTokens},
            ${op.outputTokens}, ${op.reasoningTokens}, ${op.usageStatus}, ${existing.conflict_flag},
            ${op.sequence}, ${Math.max(existing.recorded_at, op.recordedAt)}
          )
        `;
    return true;
  });

  const projectRangeUnlocked = Effect.fnUntraced(function* (input: {
    readonly afterSequence: number;
    readonly throughSequence: number;
    readonly limit: number;
    readonly advanceWatermark: boolean;
  }) {
    let cursor = input.afterSequence;
    let processedEvents = 0;
    let actionsUpserted = 0;
    let costEntriesUpserted = 0;

    while (cursor < input.throughSequence) {
      const batch = yield* eventStore
        .read({
          afterSequence: cursor,
          throughSequence: input.throughSequence,
          limit: input.limit,
        })
        .pipe(Stream.runCollect);

      const nextCursor =
        batch.length < input.limit
          ? input.throughSequence
          : (batch[batch.length - 1]?.sequence ?? input.throughSequence);

      const prepared = yield* prepareBatchOperations(batch);

      const counts = yield* sql.withTransaction(
        Effect.gen(function* () {
          let actions = 0;
          let costs = 0;
          for (const op of prepared) {
            if (op.kind === "action") {
              if (yield* applyActionOp(op)) actions += 1;
            } else if (op.kind === "approval") {
              if (yield* applyApprovalOp(op)) actions += 1;
            } else {
              if (yield* applyCostOp(op)) costs += 1;
            }
          }
          if (input.advanceWatermark) {
            yield* writeWatermarkMonotonic(nextCursor);
          }
          return { actions, costs };
        }),
      );

      processedEvents += batch.length;
      actionsUpserted += counts.actions;
      costEntriesUpserted += counts.costs;
      cursor = nextCursor;

      if (batch.length < input.limit) {
        break;
      }
    }

    const watermark = (yield* readWatermarkRow()) ?? 0;
    return {
      processedEvents,
      actionsUpserted,
      costEntriesUpserted,
      watermark,
    };
  });

  const drainUnlocked = Effect.fnUntraced(function* (targetSequence?: number) {
    const head = yield* readHeadSequence();
    const current = (yield* readWatermarkRow()) ?? 0;
    const effectiveTarget =
      targetSequence === undefined ? head : Math.min(Math.max(targetSequence, 0), head);

    if (current >= effectiveTarget) {
      return current;
    }

    const result = yield* projectRangeUnlocked({
      afterSequence: current,
      throughSequence: effectiveTarget,
      limit: batchSize,
      advanceWatermark: true,
    });
    return result.watermark;
  });

  const drain: TelemetryProjectorShape["drain"] = (targetSequence) =>
    lock
      .withPermits(1)(drainUnlocked(targetSequence))
      .pipe(
        Effect.withSpan("TelemetryProjector.drain"),
        Effect.mapError((cause) => new TelemetryProjectorError({ operation: "drain", cause })),
      );

  const backfill: TelemetryProjectorShape["backfill"] = (backfillOptions) =>
    lock
      .withPermits(1)(
        Effect.gen(function* () {
          const head = yield* readHeadSequence();
          const fromSequence = Math.max(0, Math.floor(backfillOptions?.fromSequence ?? 0));
          const effectiveBatchSize = Math.max(
            1,
            Math.floor(backfillOptions?.batchSize ?? batchSize),
          );
          if (fromSequence >= head) {
            const currentWatermark = (yield* readWatermarkRow()) ?? 0;
            return {
              processedEvents: 0,
              actionsUpserted: 0,
              costEntriesUpserted: 0,
              watermark: currentWatermark,
            };
          }
          return yield* projectRangeUnlocked({
            afterSequence: fromSequence,
            throughSequence: head,
            limit: effectiveBatchSize,
            advanceWatermark: true,
          });
        }),
      )
      .pipe(
        Effect.withSpan("TelemetryProjector.backfill"),
        Effect.mapError((cause) => new TelemetryProjectorError({ operation: "backfill", cause })),
      );

  const watermark: TelemetryProjectorShape["watermark"] = () =>
    readWatermarkRow().pipe(
      Effect.map((value) => value ?? 0),
      Effect.mapError((cause) => new TelemetryProjectorError({ operation: "watermark", cause })),
    );

  const status: TelemetryProjectorShape["status"] = Effect.fn("TelemetryProjector.status")(
    function* () {
      const currentWatermark = (yield* readWatermarkRow()) ?? 0;
      const headSequence = yield* readHeadSequence();
      const running = yield* Ref.get(runningRef);
      return {
        watermark: currentWatermark,
        headSequence,
        lag: Math.max(0, headSequence - currentWatermark),
        running,
      };
    },
    Effect.mapError((cause) => new TelemetryProjectorError({ operation: "status", cause })),
  );

  if (autoStart) {
    yield* Ref.set(runningRef, true);
    yield* Effect.forever(
      lock
        .withPermits(1)(drainUnlocked())
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("TelemetryProjector background poll failed", cause),
          ),
          Effect.andThen(Effect.sleep(pollInterval)),
        ),
    ).pipe(Effect.ensuring(Ref.set(runningRef, false)), Effect.forkScoped);
  }

  return TelemetryProjector.of({
    drain,
    backfill,
    watermark,
    status,
  });
});

export class TelemetryProjector extends Context.Service<
  TelemetryProjector,
  TelemetryProjectorShape
>()("harpia/telemetry/TelemetryProjector") {
  static readonly layer: Layer.Layer<
    TelemetryProjector,
    TelemetryProjectorError,
    SqlClient.SqlClient | EventStoreV2.EventStoreV2 | TelemetryScrubber
  > = Layer.effect(TelemetryProjector, make());

  static readonly layerWithOptions = (
    options?: TelemetryProjectorOptions,
  ): Layer.Layer<
    TelemetryProjector,
    TelemetryProjectorError,
    SqlClient.SqlClient | EventStoreV2.EventStoreV2 | TelemetryScrubber
  > => Layer.effect(TelemetryProjector, make(options));
}

export const layer = TelemetryProjector.layer;
export const layerWithOptions = TelemetryProjector.layerWithOptions;
