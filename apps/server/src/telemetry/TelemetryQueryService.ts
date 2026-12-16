import {
  TELEMETRY_DEFAULT_OUTPUT_LIMIT_BYTES,
  TELEMETRY_MAX_OUTPUT_LIMIT_BYTES,
  TELEMETRY_PREVIEW_MAX_CHARS,
  type TelemetryActionDetailInput,
  type TelemetryActionDetailResult,
  type TelemetryActionSummary,
  type TelemetryActionsSearchInput,
  type TelemetryActionsSearchResult,
  type TelemetryOverviewInput,
  type TelemetryOverviewResult,
  type TelemetryScrubbedField,
  type TelemetrySessionTimelineInput,
  type TelemetrySessionTimelineResult,
  type TelemetryStageRef,
} from "@harpia/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { TelemetryCostEngine } from "./TelemetryCostEngine.ts";
import { divideNanoUsdByCount, formatCostPerOutcomeUsd } from "./TelemetryPricing.ts";
import { TelemetryProjector } from "./TelemetryProjector.ts";
import { TelemetryScrubber } from "./TelemetryScrubber.ts";

const DEFAULT_SEARCH_LIMIT = 50;
const MAX_SEARCH_LIMIT = 200;

export class TelemetryQueryError extends Schema.TaggedError<TelemetryQueryError>()(
  "TelemetryQueryError",
  {
    code: Schema.Literals(["not_found", "invalid_input", "storage_error"]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Telemetry query error (${this.code}): ${this.detail}`;
  }
}

export interface TelemetryQueryServiceShape {
  readonly overview: (
    input?: TelemetryOverviewInput,
  ) => Effect.Effect<TelemetryOverviewResult, TelemetryQueryError>;
  readonly searchActions: (
    input?: TelemetryActionsSearchInput,
  ) => Effect.Effect<TelemetryActionsSearchResult, TelemetryQueryError>;
  readonly getActionDetail: (
    input: TelemetryActionDetailInput,
  ) => Effect.Effect<TelemetryActionDetailResult, TelemetryQueryError>;
  readonly getSessionTimeline: (
    input: TelemetrySessionTimelineInput,
  ) => Effect.Effect<TelemetrySessionTimelineResult, TelemetryQueryError>;
}

interface ActionRow {
  readonly seq_id: number;
  readonly id: string;
  readonly thread_id: string;
  readonly run_id: string | null;
  readonly turn_id: string | null;
  readonly provider_kind: string;
  readonly tool_name: string;
  readonly status: string;
  readonly scrubbed_input: string | null;
  readonly scrubbed_output: string | null;
  readonly exit_code: number | null;
  readonly duration_ms: number | null;
  readonly started_at: number | null;
  readonly finished_at: number | null;
  readonly start_sequence: number;
  readonly end_sequence: number;
  readonly stage_refs_json: string;
}

interface ActionCountsRow {
  readonly total: number;
  readonly completed: number;
  readonly failed: number;
  readonly running: number;
  readonly distinct_sessions: number;
  readonly distinct_tools: number;
}

interface OutcomeCountsRow {
  readonly total_outcomes: number;
  readonly accepted_outcomes: number;
  readonly pending_outcomes: number;
  readonly rejected_outcomes: number;
}

interface SessionSummaryRow {
  readonly action_count: number;
  readonly failed_action_count: number;
  readonly total_duration_ms: number;
  readonly first_sequence: number | null;
  readonly last_sequence: number | null;
  readonly started_at: number | null;
  readonly finished_at: number | null;
}

function escapeLikePattern(raw: string): string {
  return raw.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function toFtsTrigramMatch(query: string): string {
  return `"${query.replaceAll('"', '""')}"`;
}

function clampSearchLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return DEFAULT_SEARCH_LIMIT;
  }
  return Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.floor(limit)));
}

function clampOutputLimitBytes(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return TELEMETRY_DEFAULT_OUTPUT_LIMIT_BYTES;
  }
  return Math.max(0, Math.min(TELEMETRY_MAX_OUTPUT_LIMIT_BYTES, Math.floor(limit)));
}

function parseStageRefs(json: string): Array<TelemetryStageRef> {
  try {
    const parsed = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    const refs: Array<TelemetryStageRef> = [];
    for (const entry of parsed) {
      if (
        entry !== null &&
        typeof entry === "object" &&
        typeof entry.stage === "string" &&
        typeof entry.sequence === "number" &&
        typeof entry.eventId === "string" &&
        typeof entry.status === "string" &&
        typeof entry.occurredAt === "number"
      ) {
        refs.push({
          stage: entry.stage as TelemetryStageRef["stage"],
          sequence: Math.max(0, Math.floor(entry.sequence)),
          eventId: entry.eventId,
          status: entry.status,
          occurredAt: entry.occurredAt,
        });
      }
    }
    return refs;
  } catch {
    return [];
  }
}

function buildPreview(scrubbed: string | null): string | null {
  if (scrubbed === null) return null;
  const collapsed = scrubbed.replace(/\s+/g, " ").trim();
  if (collapsed.length <= TELEMETRY_PREVIEW_MAX_CHARS) {
    return collapsed;
  }
  return `${collapsed.slice(0, TELEMETRY_PREVIEW_MAX_CHARS - 3)}...`;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const scrubber = yield* TelemetryScrubber;
  const projector = yield* TelemetryProjector;
  const costEngine = yield* TelemetryCostEngine;

  const isFtsAvailable = (): Effect.Effect<boolean, TelemetryQueryError> =>
    sql<{ readonly name: string }>`
      SELECT name
      FROM sqlite_master
      WHERE type = 'table' AND name = 'telemetry_action_search'
      LIMIT 1
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(
        (cause) =>
          new TelemetryQueryError({
            code: "storage_error",
            detail: "Failed to check telemetry_action_search availability.",
            cause,
          }),
      ),
    );

  const toActionSummary = Effect.fnUntraced(function* (
    row: ActionRow,
  ): Effect.fn.Return<TelemetryActionSummary> {
    const scrubbedInput =
      row.scrubbed_input === null ? null : (yield* scrubber.scrubForRead(row.scrubbed_input)).text;
    const scrubbedOutput =
      row.scrubbed_output === null
        ? null
        : (yield* scrubber.scrubForRead(row.scrubbed_output)).text;
    const stages = parseStageRefs(row.stage_refs_json);

    return {
      seqId: row.seq_id,
      id: row.id,
      threadId: row.thread_id,
      runId: row.run_id,
      turnId: row.turn_id,
      providerKind: row.provider_kind,
      toolName: row.tool_name,
      status: row.status,
      inputPreview: buildPreview(scrubbedInput),
      outputPreview: buildPreview(scrubbedOutput),
      exitCode: row.exit_code,
      durationMs: row.duration_ms !== null && row.duration_ms >= 0 ? row.duration_ms : null,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      startSequence: row.start_sequence,
      endSequence: row.end_sequence,
      stageCount: stages.length,
    } satisfies TelemetryActionSummary;
  });

  const overview: TelemetryQueryServiceShape["overview"] = Effect.fn(
    "TelemetryQueryService.overview",
  )(function* (input: TelemetryOverviewInput = {}) {
    const projectorStatus = yield* projector.status().pipe(
      Effect.mapError(
        (cause) =>
          new TelemetryQueryError({
            code: "storage_error",
            detail: "Failed to read telemetry projector status.",
            cause,
          }),
      ),
    );

    const actionCountsRows = yield* (
      input.throughSequence !== undefined
        ? sql<ActionCountsRow>`
            SELECT
              COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN status IN ('completed', 'succeeded', 'ok') THEN 1 ELSE 0 END), 0) AS completed,
              COALESCE(SUM(CASE WHEN status IN ('failed', 'error', 'errored', 'rejected') THEN 1 ELSE 0 END), 0) AS failed,
              COALESCE(SUM(CASE WHEN status IN ('running', 'pending', 'waiting', 'idle') THEN 1 ELSE 0 END), 0) AS running,
              COUNT(DISTINCT thread_id) AS distinct_sessions,
              COUNT(DISTINCT tool_name) AS distinct_tools
            FROM telemetry_actions
            WHERE end_sequence <= ${input.throughSequence}
          `
        : sql<ActionCountsRow>`
            SELECT
              COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN status IN ('completed', 'succeeded', 'ok') THEN 1 ELSE 0 END), 0) AS completed,
              COALESCE(SUM(CASE WHEN status IN ('failed', 'error', 'errored', 'rejected') THEN 1 ELSE 0 END), 0) AS failed,
              COALESCE(SUM(CASE WHEN status IN ('running', 'pending', 'waiting', 'idle') THEN 1 ELSE 0 END), 0) AS running,
              COUNT(DISTINCT thread_id) AS distinct_sessions,
              COUNT(DISTINCT tool_name) AS distinct_tools
            FROM telemetry_actions
          `
    ).pipe(
      Effect.mapError(
        (cause) =>
          new TelemetryQueryError({
            code: "storage_error",
            detail: "Failed to compute telemetry action counts.",
            cause,
          }),
      ),
    );

    const cost = yield* costEngine
      .computeCost({
        throughSequence: input.throughSequence,
        groupBy: input.groupBy ?? "model",
        basis: input.basis ?? "standard",
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new TelemetryQueryError({
              code: "storage_error",
              detail: cause.detail,
              cause,
            }),
        ),
      );

    const scopeCountRows = yield* sql<{ readonly total_scopes: number }>`
      SELECT COUNT(*) AS total_scopes FROM telemetry_scopes
    `.pipe(
      Effect.mapError(
        (cause) =>
          new TelemetryQueryError({
            code: "storage_error",
            detail: "Failed to count telemetry scopes.",
            cause,
          }),
      ),
    );

    const outcomeCountRows = yield* sql<OutcomeCountsRow>`
      SELECT
        COUNT(*) AS total_outcomes,
        COALESCE(SUM(CASE WHEN accepted_status = 'accepted' THEN 1 ELSE 0 END), 0) AS accepted_outcomes,
        COALESCE(SUM(CASE WHEN accepted_status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_outcomes,
        COALESCE(SUM(CASE WHEN accepted_status = 'rejected' THEN 1 ELSE 0 END), 0) AS rejected_outcomes
      FROM (
        SELECT
          o.outcome_id,
          o.accepted_status,
          ROW_NUMBER() OVER (
            PARTITION BY o.outcome_id
            ORDER BY
              COALESCE(s.through_sequence, -1) DESC,
              COALESCE(s.created_at, -1) DESC,
              CASE o.accepted_status
                WHEN 'accepted' THEN 3
                WHEN 'rejected' THEN 2
                ELSE 1
              END DESC,
              o.scope_id DESC
          ) AS rn
        FROM telemetry_scope_outcomes o
        LEFT JOIN telemetry_scopes s ON s.id = o.scope_id
      )
      WHERE rn = 1
    `.pipe(
      Effect.mapError(
        (cause) =>
          new TelemetryQueryError({
            code: "storage_error",
            detail: "Failed to count telemetry outcomes.",
            cause,
          }),
      ),
    );

    const ftsAvailable = yield* isFtsAvailable();
    const counts = actionCountsRows[0];
    const outcomeCounts = outcomeCountRows[0];
    const acceptedOutcomes = outcomeCounts?.accepted_outcomes ?? 0;
    const totalNanoUsd = BigInt(cost.totalNanoUsd);
    const perAcceptedNano = divideNanoUsdByCount(totalNanoUsd, acceptedOutcomes);
    const perAcceptedUsd = formatCostPerOutcomeUsd(totalNanoUsd, acceptedOutcomes, 8);

    return {
      projector: projectorStatus,
      actionCounts: {
        total: counts?.total ?? 0,
        completed: counts?.completed ?? 0,
        failed: counts?.failed ?? 0,
        running: counts?.running ?? 0,
        distinctSessions: counts?.distinct_sessions ?? 0,
        distinctTools: counts?.distinct_tools ?? 0,
      },
      cost,
      outcomes: {
        totalScopes: scopeCountRows[0]?.total_scopes ?? 0,
        totalOutcomes: outcomeCounts?.total_outcomes ?? 0,
        acceptedOutcomes,
        pendingOutcomes: outcomeCounts?.pending_outcomes ?? 0,
        rejectedOutcomes: outcomeCounts?.rejected_outcomes ?? 0,
        costPerAcceptedOutcomeNanoUsd: perAcceptedNano === null ? null : perAcceptedNano.toString(),
        costPerAcceptedOutcomeUsd: perAcceptedUsd,
      },
      ftsAvailable,
    } satisfies TelemetryOverviewResult;
  });

  const searchActions: TelemetryQueryServiceShape["searchActions"] = Effect.fn(
    "TelemetryQueryService.searchActions",
  )(function* (input: TelemetryActionsSearchInput = {}) {
    const limit = clampSearchLimit(input.limit);
    const fetchLimit = limit + 1;
    const trimmedQuery = input.query?.trim() ?? "";
    const ftsAvailable = yield* isFtsAvailable();

    const conditions: Array<Statement.Fragment> = [];
    if (input.toolName !== undefined) {
      conditions.push(sql`a.tool_name = ${input.toolName}`);
    }
    if (input.status !== undefined) {
      conditions.push(sql`a.status = ${input.status}`);
    }
    if (input.threadId !== undefined) {
      conditions.push(sql`a.thread_id = ${input.threadId}`);
    }
    if (input.throughSequence !== undefined) {
      conditions.push(sql`a.end_sequence <= ${input.throughSequence}`);
    }
    if (input.afterSequence !== undefined) {
      conditions.push(sql`a.end_sequence > ${input.afterSequence}`);
    }

    const useFts = ftsAvailable && trimmedQuery.length >= 3;
    let rows: ReadonlyArray<ActionRow>;

    if (useFts) {
      const ftsMatch = toFtsTrigramMatch(trimmedQuery);
      conditions.push(sql`telemetry_action_search MATCH ${ftsMatch}`);
      rows = yield* sql<ActionRow>`
        SELECT
          a.seq_id, a.id, a.thread_id, a.run_id, a.turn_id, a.provider_kind,
          a.tool_name, a.status, a.scrubbed_input, a.scrubbed_output,
          a.exit_code, a.duration_ms, a.started_at, a.finished_at,
          a.start_sequence, a.end_sequence, a.stage_refs_json
        FROM telemetry_actions a
        INNER JOIN telemetry_action_search s ON s.rowid = a.seq_id
        WHERE ${sql.and(conditions)}
        ORDER BY a.end_sequence ASC, a.seq_id ASC
        LIMIT ${fetchLimit}
      `.pipe(
        Effect.mapError(
          (cause) =>
            new TelemetryQueryError({
              code: "storage_error",
              detail: "Failed to search telemetry actions via FTS5.",
              cause,
            }),
        ),
      );
    } else {
      if (trimmedQuery.length > 0) {
        const likePattern = `%${escapeLikePattern(trimmedQuery)}%`;
        conditions.push(
          sql`(
            a.tool_name LIKE ${likePattern} ESCAPE '\\'
            OR COALESCE(a.scrubbed_input, '') LIKE ${likePattern} ESCAPE '\\'
            OR COALESCE(a.scrubbed_output, '') LIKE ${likePattern} ESCAPE '\\'
          )`,
        );
      }

      const whereClause = conditions.length > 0 ? sql`WHERE ${sql.and(conditions)}` : sql``;
      rows = yield* sql<ActionRow>`
        SELECT
          a.seq_id, a.id, a.thread_id, a.run_id, a.turn_id, a.provider_kind,
          a.tool_name, a.status, a.scrubbed_input, a.scrubbed_output,
          a.exit_code, a.duration_ms, a.started_at, a.finished_at,
          a.start_sequence, a.end_sequence, a.stage_refs_json
        FROM telemetry_actions a
        ${whereClause}
        ORDER BY a.end_sequence ASC, a.seq_id ASC
        LIMIT ${fetchLimit}
      `.pipe(
        Effect.mapError(
          (cause) =>
            new TelemetryQueryError({
              code: "storage_error",
              detail: "Failed to search telemetry actions.",
              cause,
            }),
        ),
      );
    }

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const items = yield* Effect.forEach(pageRows, toActionSummary);
    const nextAfterSequence = hasMore ? (items[items.length - 1]?.endSequence ?? null) : null;

    return {
      items,
      nextAfterSequence,
      hasMore,
      ftsAvailable,
    } satisfies TelemetryActionsSearchResult;
  });

  const getActionDetail: TelemetryQueryServiceShape["getActionDetail"] = Effect.fn(
    "TelemetryQueryService.getActionDetail",
  )(function* (input) {
    const rows = yield* (
      input.throughSequence !== undefined
        ? sql<ActionRow>`
            SELECT
              seq_id, id, thread_id, run_id, turn_id, provider_kind,
              tool_name, status, scrubbed_input, scrubbed_output,
              exit_code, duration_ms, started_at, finished_at,
              start_sequence, end_sequence, stage_refs_json
            FROM telemetry_actions
            WHERE id = ${input.actionId}
              AND end_sequence <= ${input.throughSequence}
            LIMIT 1
          `
        : sql<ActionRow>`
            SELECT
              seq_id, id, thread_id, run_id, turn_id, provider_kind,
              tool_name, status, scrubbed_input, scrubbed_output,
              exit_code, duration_ms, started_at, finished_at,
              start_sequence, end_sequence, stage_refs_json
            FROM telemetry_actions
            WHERE id = ${input.actionId}
            LIMIT 1
          `
    ).pipe(
      Effect.mapError(
        (cause) =>
          new TelemetryQueryError({
            code: "storage_error",
            detail: `Failed to fetch telemetry action "${input.actionId}".`,
            cause,
          }),
      ),
    );

    const row = rows[0];
    if (row === undefined) {
      return yield* new TelemetryQueryError({
        code: "not_found",
        detail: `Telemetry action "${input.actionId}" not found.`,
      });
    }

    const includeInput = input.includeInput ?? true;
    const includeOutput = input.includeOutput ?? true;
    const maxBytes = clampOutputLimitBytes(input.outputLimitBytes);

    let inputField: TelemetryScrubbedField | null = null;
    if (includeInput && row.scrubbed_input !== null) {
      inputField = yield* scrubber.scrubForRead(row.scrubbed_input, { maxBytes });
    }

    let outputField: TelemetryScrubbedField | null = null;
    if (includeOutput && row.scrubbed_output !== null) {
      outputField = yield* scrubber.scrubForRead(row.scrubbed_output, { maxBytes });
    }

    return {
      seqId: row.seq_id,
      id: row.id,
      threadId: row.thread_id,
      runId: row.run_id,
      turnId: row.turn_id,
      providerKind: row.provider_kind,
      toolName: row.tool_name,
      status: row.status,
      input: inputField,
      output: outputField,
      exitCode: row.exit_code,
      durationMs: row.duration_ms !== null && row.duration_ms >= 0 ? row.duration_ms : null,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      startSequence: row.start_sequence,
      endSequence: row.end_sequence,
      stages: parseStageRefs(row.stage_refs_json),
    } satisfies TelemetryActionDetailResult;
  });

  const getSessionTimeline: TelemetryQueryServiceShape["getSessionTimeline"] = Effect.fn(
    "TelemetryQueryService.getSessionTimeline",
  )(function* (input) {
    const limit = clampSearchLimit(input.limit);
    const fetchLimit = limit + 1;

    const summaryConditions: Array<Statement.Fragment> = [sql`thread_id = ${input.threadId}`];
    if (input.throughSequence !== undefined) {
      summaryConditions.push(sql`end_sequence <= ${input.throughSequence}`);
    }

    const summaryRows = yield* sql<SessionSummaryRow>`
      SELECT
        COUNT(*) AS action_count,
        COALESCE(SUM(CASE WHEN status IN ('failed', 'error', 'errored', 'rejected') THEN 1 ELSE 0 END), 0) AS failed_action_count,
        COALESCE(SUM(CASE WHEN duration_ms IS NOT NULL AND duration_ms > 0 THEN duration_ms ELSE 0 END), 0) AS total_duration_ms,
        MIN(start_sequence) AS first_sequence,
        MAX(end_sequence) AS last_sequence,
        MIN(started_at) AS started_at,
        MAX(finished_at) AS finished_at
      FROM telemetry_actions
      WHERE ${sql.and(summaryConditions)}
    `.pipe(
      Effect.mapError(
        (cause) =>
          new TelemetryQueryError({
            code: "storage_error",
            detail: `Failed to summarize telemetry session "${input.threadId}".`,
            cause,
          }),
      ),
    );

    const providerRows = yield* sql<{ readonly provider_kind: string }>`
      SELECT DISTINCT provider_kind
      FROM telemetry_actions
      WHERE ${sql.and(summaryConditions)}
      ORDER BY provider_kind ASC
    `.pipe(
      Effect.mapError(
        (cause) =>
          new TelemetryQueryError({
            code: "storage_error",
            detail: `Failed to query providers for telemetry session "${input.threadId}".`,
            cause,
          }),
      ),
    );

    const toolRows = yield* sql<{ readonly tool_name: string }>`
      SELECT DISTINCT tool_name
      FROM telemetry_actions
      WHERE ${sql.and(summaryConditions)}
      ORDER BY tool_name ASC
    `.pipe(
      Effect.mapError(
        (cause) =>
          new TelemetryQueryError({
            code: "storage_error",
            detail: `Failed to query tools for telemetry session "${input.threadId}".`,
            cause,
          }),
      ),
    );

    const actionConditions: Array<Statement.Fragment> = [...summaryConditions];
    if (input.afterSequence !== undefined) {
      actionConditions.push(sql`end_sequence > ${input.afterSequence}`);
    }

    const actionRows = yield* sql<ActionRow>`
      SELECT
        seq_id, id, thread_id, run_id, turn_id, provider_kind,
        tool_name, status, scrubbed_input, scrubbed_output,
        exit_code, duration_ms, started_at, finished_at,
        start_sequence, end_sequence, stage_refs_json
      FROM telemetry_actions
      WHERE ${sql.and(actionConditions)}
      ORDER BY end_sequence ASC, seq_id ASC
      LIMIT ${fetchLimit}
    `.pipe(
      Effect.mapError(
        (cause) =>
          new TelemetryQueryError({
            code: "storage_error",
            detail: `Failed to query actions for telemetry session "${input.threadId}".`,
            cause,
          }),
      ),
    );

    const hasMore = actionRows.length > limit;
    const pageRows = hasMore ? actionRows.slice(0, limit) : actionRows;
    const actions = yield* Effect.forEach(pageRows, toActionSummary);
    const nextAfterSequence = hasMore ? (actions[actions.length - 1]?.endSequence ?? null) : null;

    const cost = yield* costEngine
      .computeCost({
        sessionIds: [input.threadId],
        throughSequence: input.throughSequence,
        groupBy: "model",
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new TelemetryQueryError({
              code: "storage_error",
              detail: cause.detail,
              cause,
            }),
        ),
      );

    const summary = summaryRows[0];
    return {
      threadId: input.threadId,
      throughSequence: input.throughSequence ?? null,
      summary: {
        actionCount: summary?.action_count ?? 0,
        failedActionCount: summary?.failed_action_count ?? 0,
        totalDurationMs: summary?.total_duration_ms ?? 0,
        firstSequence: summary?.first_sequence ?? null,
        lastSequence: summary?.last_sequence ?? null,
        startedAt: summary?.started_at ?? null,
        finishedAt: summary?.finished_at ?? null,
        providers: providerRows.map((r) => r.provider_kind),
        tools: toolRows.map((r) => r.tool_name),
      },
      actions,
      nextAfterSequence,
      hasMore,
      cost,
    } satisfies TelemetrySessionTimelineResult;
  });

  return {
    overview,
    searchActions,
    getActionDetail,
    getSessionTimeline,
  } satisfies TelemetryQueryServiceShape;
});

export class TelemetryQueryService extends Context.Service<
  TelemetryQueryService,
  TelemetryQueryServiceShape
>()("harpia/telemetry/TelemetryQueryService") {
  static readonly layer: Layer.Layer<
    TelemetryQueryService,
    never,
    SqlClient.SqlClient | TelemetryScrubber | TelemetryProjector | TelemetryCostEngine
  > = Layer.effect(TelemetryQueryService, make);
}

export const layer = TelemetryQueryService.layer;
