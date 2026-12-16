// oxlint-disable-next-line effecttsgo/node-builtin-import -- Streaming SHA-256 and UUID generation for staged .atel exports.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Isolated SQLite snapshot export uses node:fs/promises for O_EXCL atomic creation and temp cleanup.
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- O_EXCL/O_CREAT/O_WRONLY constants and streaming hash reads for .atel export.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Path joining for temp snapshot file and filename sanitization.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { sha256Hex } from "./TelemetryPricing.ts";
import { TelemetryScopeService, type TelemetryScopeRecord } from "./TelemetryScopeService.ts";
import { TelemetryScrubber } from "./TelemetryScrubber.ts";

export const TELEMETRY_EXPORT_FORMAT_VERSION = "1" as const;
export const TELEMETRY_EXPORT_STAGING_DIR = NodePath.join(
  NodeOS.tmpdir(),
  "harpia-telemetry-exports",
);
const TELEMETRY_EXPORT_STAGED_TTL_MS = 60 * 60 * 1000;
const TELEMETRY_EXPORT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function resolveStagedTelemetryExportPath(exportId: string): string | null {
  if (!TELEMETRY_EXPORT_ID_PATTERN.test(exportId)) return null;
  return NodePath.join(TELEMETRY_EXPORT_STAGING_DIR, `${exportId}.atel`);
}

export class TelemetryExportError extends Schema.TaggedError<TelemetryExportError>()(
  "TelemetryExportError",
  {
    code: Schema.Literals([
      "scope_not_found",
      "file_exists",
      "invalid_output_path",
      "export_failed",
    ]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Telemetry export error (${this.code}): ${this.detail}`;
  }
}

export interface TelemetryExportInput {
  readonly scopeNameOrId?: string | undefined;
  readonly sessionIds?: ReadonlyArray<string> | undefined;
  readonly throughSequence?: number | undefined;
  readonly projectName?: string | undefined;
}

export interface TelemetryExportCounts {
  readonly actions: number;
  readonly costLedger: number;
  readonly scopes: number;
  readonly scopeOutcomes: number;
}

export interface TelemetryExportBufferResult {
  readonly bytes: Uint8Array;
  readonly filename: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly counts: TelemetryExportCounts;
}

export interface TelemetryExportLocalFileInput extends TelemetryExportInput {
  readonly outputPath: string;
}

export interface TelemetryExportLocalFileResult {
  readonly outputPath: string;
  readonly filename: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly counts: TelemetryExportCounts;
}

export interface TelemetryExportStagedFileResult {
  readonly exportId: string;
  readonly filePath: string;
  readonly filename: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly counts: TelemetryExportCounts;
}

export interface TelemetryExportServiceShape {
  readonly exportToBuffer: (
    input?: TelemetryExportInput,
  ) => Effect.Effect<TelemetryExportBufferResult, TelemetryExportError>;
  readonly exportToStagedFile: (
    input?: TelemetryExportInput,
  ) => Effect.Effect<TelemetryExportStagedFileResult, TelemetryExportError>;
  readonly exportToLocalFile: (
    input: TelemetryExportLocalFileInput,
  ) => Effect.Effect<TelemetryExportLocalFileResult, TelemetryExportError>;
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
  readonly input_priority: number;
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

interface CostLedgerRow {
  readonly id: string;
  readonly thread_id: string;
  readonly run_id: string | null;
  readonly turn_id: string | null;
  readonly provider_kind: string;
  readonly model_id: string;
  readonly scope_kind: string;
  readonly response_or_turn_key: string;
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

interface ScopeRow {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly session_ids_json: string;
  readonly through_sequence: number;
  readonly accounting_version: string;
  readonly pricing_hash: string;
  readonly pricing_catalog_json: string;
  readonly pricing_at: number;
  readonly outcomes_hash: string | null;
  readonly manifest_sha256: string;
  readonly created_at: number;
}

interface ScopeOutcomeRow {
  readonly scope_id: string;
  readonly outcome_id: string;
  readonly outcome_kind: string;
  readonly accepted_status: string;
  readonly thread_id: string;
  readonly external_ref: string | null;
}

function sanitizeFilenameSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 64) : "telemetry";
}

function buildExportFilename(scope: TelemetryScopeRecord | null, exportedAt: DateTime.Utc): string {
  const stamp = DateTime.formatIso(exportedAt).replace(/[:.]/g, "-");
  if (scope !== null) {
    return `harpia-${sanitizeFilenameSegment(scope.name)}-${stamp}.atel`;
  }
  return `harpia-telemetry-${stamp}.atel`;
}

function createIsolatedAtelSchema(db: NodeSqlite.DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = DELETE;
    PRAGMA foreign_keys = ON;

    CREATE TABLE project (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      exported_at INTEGER NOT NULL,
      format_version TEXT NOT NULL,
      scope_id TEXT,
      scope_name TEXT,
      through_sequence INTEGER
    );

    CREATE TABLE telemetry_actions (
      seq_id INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      turn_id TEXT,
      provider_kind TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      status TEXT NOT NULL,
      input_priority INTEGER NOT NULL DEFAULT 0,
      scrubbed_input TEXT,
      scrubbed_output TEXT,
      exit_code INTEGER,
      duration_ms INTEGER,
      started_at INTEGER,
      finished_at INTEGER,
      start_sequence INTEGER NOT NULL,
      end_sequence INTEGER NOT NULL,
      stage_refs_json TEXT NOT NULL
    );

    CREATE INDEX idx_telemetry_actions_thread_end_sequence
      ON telemetry_actions(thread_id, end_sequence);
    CREATE INDEX idx_telemetry_actions_tool_started_at
      ON telemetry_actions(tool_name, started_at DESC);

    CREATE TABLE telemetry_cost_ledger (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      turn_id TEXT,
      provider_kind TEXT NOT NULL,
      model_id TEXT NOT NULL,
      scope_kind TEXT NOT NULL,
      response_or_turn_key TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,
      cached_input_tokens INTEGER NOT NULL,
      cache_creation_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      reasoning_tokens INTEGER NOT NULL,
      usage_status TEXT NOT NULL,
      conflict_flag INTEGER NOT NULL DEFAULT 0,
      sequence INTEGER NOT NULL,
      recorded_at INTEGER NOT NULL
    );

    CREATE INDEX idx_telemetry_cost_ledger_sequence
      ON telemetry_cost_ledger(sequence);
    CREATE INDEX idx_telemetry_cost_ledger_thread_sequence
      ON telemetry_cost_ledger(thread_id, sequence);

    CREATE TABLE telemetry_scopes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT,
      session_ids_json TEXT NOT NULL,
      through_sequence INTEGER NOT NULL,
      accounting_version TEXT NOT NULL,
      pricing_hash TEXT NOT NULL,
      pricing_catalog_json TEXT NOT NULL,
      pricing_at INTEGER NOT NULL,
      outcomes_hash TEXT,
      manifest_sha256 TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE telemetry_scope_outcomes (
      scope_id TEXT NOT NULL REFERENCES telemetry_scopes(id) ON DELETE RESTRICT,
      outcome_id TEXT NOT NULL,
      outcome_kind TEXT NOT NULL,
      accepted_status TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      external_ref TEXT,
      PRIMARY KEY (scope_id, outcome_id)
    );
  `);
}

function hashFileStreaming(
  filePath: string,
): Promise<{ readonly sha256: string; readonly byteLength: number }> {
  return new Promise((resolve, reject) => {
    const hash = NodeCrypto.createHash("sha256");
    let byteLength = 0;
    const stream = NodeFS.createReadStream(filePath);
    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      byteLength += buf.byteLength;
      hash.update(buf);
    });
    stream.on("error", reject);
    stream.on("end", () => {
      resolve({ sha256: hash.digest("hex"), byteLength });
    });
  });
}

async function pruneExpiredStagedExports(nowMs: number): Promise<void> {
  const entries = await NodeFSP.readdir(TELEMETRY_EXPORT_STAGING_DIR).catch(() => [] as string[]);
  await Promise.all(
    entries.map(async (entry) => {
      if (!entry.endsWith(".atel")) return;
      const fullPath = NodePath.join(TELEMETRY_EXPORT_STAGING_DIR, entry);
      const stat = await NodeFSP.stat(fullPath).catch(() => null);
      if (stat !== null && nowMs - stat.mtimeMs > TELEMETRY_EXPORT_STAGED_TTL_MS) {
        await NodeFSP.unlink(fullPath).catch(() => undefined);
      }
    }),
  );
}

function writeIsolatedAtelDatabase(
  filePath: string,
  data: {
    readonly projectName: string;
    readonly exportedAt: number;
    readonly resolvedScope: TelemetryScopeRecord | null;
    readonly throughSequence: number | undefined;
    readonly scrubbedActions: ReadonlyArray<ActionRow>;
    readonly costRows: ReadonlyArray<CostLedgerRow>;
    readonly scopes: ReadonlyArray<ScopeRow>;
    readonly outcomes: ReadonlyArray<ScopeOutcomeRow>;
  },
): void {
  const db = new NodeSqlite.DatabaseSync(filePath);
  try {
    createIsolatedAtelSchema(db);
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        `INSERT INTO project (
          id, name, exported_at, format_version, scope_id, scope_name, through_sequence
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "export",
        data.projectName,
        data.exportedAt,
        TELEMETRY_EXPORT_FORMAT_VERSION,
        data.resolvedScope?.id ?? null,
        data.resolvedScope?.name ?? null,
        data.throughSequence ?? null,
      );

      const insertAction = db.prepare(
        `INSERT INTO telemetry_actions (
          seq_id, id, thread_id, run_id, turn_id, provider_kind, tool_name, status,
          input_priority, scrubbed_input, scrubbed_output, exit_code, duration_ms,
          started_at, finished_at, start_sequence, end_sequence, stage_refs_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of data.scrubbedActions) {
        insertAction.run(
          row.seq_id,
          row.id,
          row.thread_id,
          row.run_id,
          row.turn_id,
          row.provider_kind,
          row.tool_name,
          row.status,
          row.input_priority,
          row.scrubbed_input,
          row.scrubbed_output,
          row.exit_code,
          row.duration_ms,
          row.started_at,
          row.finished_at,
          row.start_sequence,
          row.end_sequence,
          row.stage_refs_json,
        );
      }

      const insertCost = db.prepare(
        `INSERT INTO telemetry_cost_ledger (
          id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
          response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
          output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of data.costRows) {
        insertCost.run(
          row.id,
          row.thread_id,
          row.run_id,
          row.turn_id,
          row.provider_kind,
          row.model_id,
          row.scope_kind,
          row.response_or_turn_key,
          row.input_tokens,
          row.cached_input_tokens,
          row.cache_creation_tokens,
          row.output_tokens,
          row.reasoning_tokens,
          row.usage_status,
          row.conflict_flag,
          row.sequence,
          row.recorded_at,
        );
      }

      const insertScope = db.prepare(
        `INSERT INTO telemetry_scopes (
          id, name, description, session_ids_json, through_sequence,
          accounting_version, pricing_hash, pricing_catalog_json, pricing_at,
          outcomes_hash, manifest_sha256, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of data.scopes) {
        insertScope.run(
          row.id,
          row.name,
          row.description,
          row.session_ids_json,
          row.through_sequence,
          row.accounting_version,
          row.pricing_hash,
          row.pricing_catalog_json,
          row.pricing_at,
          row.outcomes_hash,
          row.manifest_sha256,
          row.created_at,
        );
      }

      const insertOutcome = db.prepare(
        `INSERT INTO telemetry_scope_outcomes (
          scope_id, outcome_id, outcome_kind, accepted_status, thread_id, external_ref
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const row of data.outcomes) {
        insertOutcome.run(
          row.scope_id,
          row.outcome_id,
          row.outcome_kind,
          row.accepted_status,
          row.thread_id,
          row.external_ref,
        );
      }

      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

function isErrnoCode(cause: unknown, code: string): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    (cause as { readonly code?: unknown }).code === code
  );
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const scrubber = yield* TelemetryScrubber;
  const scopeService = yield* TelemetryScopeService;

  const queryActions = (
    sessionIds: ReadonlyArray<string> | undefined,
    throughSequence: number | undefined,
  ): Effect.Effect<ReadonlyArray<ActionRow>, TelemetryExportError> => {
    if (sessionIds !== undefined && sessionIds.length === 0) {
      return Effect.succeed([]);
    }
    const query =
      sessionIds === undefined
        ? throughSequence === undefined
          ? sql<ActionRow>`
              SELECT
                seq_id, id, thread_id, run_id, turn_id, provider_kind, tool_name, status,
                input_priority, scrubbed_input, scrubbed_output, exit_code, duration_ms,
                started_at, finished_at, start_sequence, end_sequence, stage_refs_json
              FROM telemetry_actions
              ORDER BY seq_id ASC
            `
          : sql<ActionRow>`
              SELECT
                seq_id, id, thread_id, run_id, turn_id, provider_kind, tool_name, status,
                input_priority, scrubbed_input, scrubbed_output, exit_code, duration_ms,
                started_at, finished_at, start_sequence, end_sequence, stage_refs_json
              FROM telemetry_actions
              WHERE end_sequence <= ${throughSequence}
              ORDER BY seq_id ASC
            `
        : throughSequence === undefined
          ? sql<ActionRow>`
              SELECT
                seq_id, id, thread_id, run_id, turn_id, provider_kind, tool_name, status,
                input_priority, scrubbed_input, scrubbed_output, exit_code, duration_ms,
                started_at, finished_at, start_sequence, end_sequence, stage_refs_json
              FROM telemetry_actions
              WHERE ${sql.in("thread_id", [...sessionIds])}
              ORDER BY seq_id ASC
            `
          : sql<ActionRow>`
              SELECT
                seq_id, id, thread_id, run_id, turn_id, provider_kind, tool_name, status,
                input_priority, scrubbed_input, scrubbed_output, exit_code, duration_ms,
                started_at, finished_at, start_sequence, end_sequence, stage_refs_json
              FROM telemetry_actions
              WHERE ${sql.in("thread_id", [...sessionIds])}
                AND end_sequence <= ${throughSequence}
              ORDER BY seq_id ASC
            `;

    return query.pipe(
      Effect.mapError(
        (cause) =>
          new TelemetryExportError({
            code: "export_failed",
            detail: "Failed to read telemetry_actions for export.",
            cause,
          }),
      ),
    );
  };

  const queryCostLedger = (
    sessionIds: ReadonlyArray<string> | undefined,
    throughSequence: number | undefined,
  ): Effect.Effect<ReadonlyArray<CostLedgerRow>, TelemetryExportError> => {
    if (sessionIds !== undefined && sessionIds.length === 0) {
      return Effect.succeed([]);
    }
    const query =
      sessionIds === undefined
        ? throughSequence === undefined
          ? sql<CostLedgerRow>`
              SELECT
                id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
                response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
                output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at
              FROM (
                SELECT
                  id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
                  response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
                  output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at,
                  ROW_NUMBER() OVER (
                    PARTITION BY
                      scope_kind,
                      CASE WHEN scope_kind = 'response' THEN provider_kind ELSE thread_id END,
                      response_or_turn_key
                    ORDER BY sequence DESC, id DESC
                  ) AS rn
                FROM telemetry_cost_ledger
              )
              WHERE rn = 1
              ORDER BY sequence ASC, id ASC
            `
          : sql<CostLedgerRow>`
              SELECT
                id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
                response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
                output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at
              FROM (
                SELECT
                  id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
                  response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
                  output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at,
                  ROW_NUMBER() OVER (
                    PARTITION BY
                      scope_kind,
                      CASE WHEN scope_kind = 'response' THEN provider_kind ELSE thread_id END,
                      response_or_turn_key
                    ORDER BY sequence DESC, id DESC
                  ) AS rn
                FROM telemetry_cost_ledger
                WHERE sequence <= ${throughSequence}
              )
              WHERE rn = 1
              ORDER BY sequence ASC, id ASC
            `
        : throughSequence === undefined
          ? sql<CostLedgerRow>`
              SELECT
                id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
                response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
                output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at
              FROM (
                SELECT
                  id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
                  response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
                  output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at,
                  ROW_NUMBER() OVER (
                    PARTITION BY
                      scope_kind,
                      CASE WHEN scope_kind = 'response' THEN provider_kind ELSE thread_id END,
                      response_or_turn_key
                    ORDER BY sequence DESC, id DESC
                  ) AS rn
                FROM telemetry_cost_ledger
                WHERE ${sql.in("thread_id", [...sessionIds])}
              )
              WHERE rn = 1
              ORDER BY sequence ASC, id ASC
            `
          : sql<CostLedgerRow>`
              SELECT
                id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
                response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
                output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at
              FROM (
                SELECT
                  id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
                  response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
                  output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at,
                  ROW_NUMBER() OVER (
                    PARTITION BY
                      scope_kind,
                      CASE WHEN scope_kind = 'response' THEN provider_kind ELSE thread_id END,
                      response_or_turn_key
                    ORDER BY sequence DESC, id DESC
                  ) AS rn
                FROM telemetry_cost_ledger
                WHERE ${sql.in("thread_id", [...sessionIds])}
                  AND sequence <= ${throughSequence}
              )
              WHERE rn = 1
              ORDER BY sequence ASC, id ASC
            `;

    return query.pipe(
      Effect.mapError(
        (cause) =>
          new TelemetryExportError({
            code: "export_failed",
            detail: "Failed to read telemetry_cost_ledger for export.",
            cause,
          }),
      ),
    );
  };

  const queryScopesAndOutcomes = Effect.fnUntraced(function* (scopeId: string | null) {
    const scopes = yield* (
      scopeId !== null
        ? sql<ScopeRow>`
            SELECT
              id, name, description, session_ids_json, through_sequence,
              accounting_version, pricing_hash, pricing_catalog_json, pricing_at,
              outcomes_hash, manifest_sha256, created_at
            FROM telemetry_scopes
            WHERE id = ${scopeId}
            ORDER BY name ASC
          `
        : sql<ScopeRow>`
            SELECT
              id, name, description, session_ids_json, through_sequence,
              accounting_version, pricing_hash, pricing_catalog_json, pricing_at,
              outcomes_hash, manifest_sha256, created_at
            FROM telemetry_scopes
            ORDER BY name ASC
          `
    ).pipe(
      Effect.mapError(
        (cause) =>
          new TelemetryExportError({
            code: "export_failed",
            detail: "Failed to read telemetry_scopes for export.",
            cause,
          }),
      ),
    );

    if (scopes.length === 0) {
      return {
        scopes: [] as ReadonlyArray<ScopeRow>,
        outcomes: [] as ReadonlyArray<ScopeOutcomeRow>,
      };
    }

    const scopeIds = scopes.map((s) => s.id);
    const outcomes = yield* sql<ScopeOutcomeRow>`
      SELECT scope_id, outcome_id, outcome_kind, accepted_status, thread_id, external_ref
      FROM telemetry_scope_outcomes
      WHERE ${sql.in("scope_id", scopeIds)}
      ORDER BY scope_id ASC, outcome_id ASC
    `.pipe(
      Effect.mapError(
        (cause) =>
          new TelemetryExportError({
            code: "export_failed",
            detail: "Failed to read telemetry_scope_outcomes for export.",
            cause,
          }),
      ),
    );

    return { scopes, outcomes };
  });

  const prepareExportData = Effect.fnUntraced(function* (input: TelemetryExportInput = {}) {
    let resolvedScope: TelemetryScopeRecord | null = null;
    if (input.scopeNameOrId !== undefined && input.scopeNameOrId.trim().length > 0) {
      resolvedScope = yield* scopeService.getScope(input.scopeNameOrId).pipe(
        Effect.mapError((err) =>
          err.code === "not_found"
            ? new TelemetryExportError({
                code: "scope_not_found",
                detail: err.detail,
                cause: err,
              })
            : new TelemetryExportError({
                code: "export_failed",
                detail: err.detail,
                cause: err,
              }),
        ),
      );
    }

    const sessionIds = resolvedScope !== null ? resolvedScope.sessionIds : input.sessionIds;
    const throughSequence =
      resolvedScope !== null ? resolvedScope.throughSequence : input.throughSequence;

    const rawActions = yield* queryActions(sessionIds, throughSequence);
    const costRows = yield* queryCostLedger(sessionIds, throughSequence);
    const { scopes, outcomes } = yield* queryScopesAndOutcomes(resolvedScope?.id ?? null);

    // Re-scrub every persisted action input and output through TelemetryScrubber.scrubForRead
    // so secrets added to the Vault after initial recording can never leak into .atel exports.
    const scrubbedActions = yield* Effect.forEach(rawActions, (row) =>
      Effect.gen(function* () {
        const scrubbedIn =
          row.scrubbed_input === null
            ? null
            : (yield* scrubber.scrubForRead(row.scrubbed_input)).text;
        const scrubbedOut =
          row.scrubbed_output === null
            ? null
            : (yield* scrubber.scrubForRead(row.scrubbed_output)).text;
        return {
          ...row,
          scrubbed_input: scrubbedIn,
          scrubbed_output: scrubbedOut,
        } satisfies ActionRow;
      }),
    );

    const exportedAtUtc = yield* DateTime.now;
    const exportedAt = DateTime.toEpochMillis(exportedAtUtc);
    const filename = buildExportFilename(resolvedScope, exportedAtUtc);
    const projectName = input.projectName?.trim() || "harpia";

    return {
      resolvedScope,
      throughSequence,
      scrubbedActions,
      costRows,
      scopes,
      outcomes,
      exportedAt,
      filename,
      projectName,
      counts: {
        actions: scrubbedActions.length,
        costLedger: costRows.length,
        scopes: scopes.length,
        scopeOutcomes: outcomes.length,
      } satisfies TelemetryExportCounts,
    };
  });

  const exportToBuffer: TelemetryExportServiceShape["exportToBuffer"] = Effect.fn(
    "TelemetryExportService.exportToBuffer",
  )(function* (input: TelemetryExportInput = {}) {
    const data = yield* prepareExportData(input);

    const bytes = yield* Effect.tryPromise({
      try: async () => {
        const tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "harpia-atel-"));
        const tempDbPath = NodePath.join(tempDir, "export.atel");
        try {
          writeIsolatedAtelDatabase(tempDbPath, data);
          const rawBuffer = await NodeFSP.readFile(tempDbPath);
          return new Uint8Array(rawBuffer.buffer, rawBuffer.byteOffset, rawBuffer.byteLength);
        } finally {
          await NodeFSP.rm(tempDir, { recursive: true, force: true });
        }
      },
      catch: (cause) =>
        new TelemetryExportError({
          code: "export_failed",
          detail: "Failed to build isolated .atel SQLite snapshot.",
          cause,
        }),
    });

    const sha256 = sha256Hex(bytes);
    return {
      bytes,
      filename: data.filename,
      sha256,
      byteLength: bytes.byteLength,
      counts: data.counts,
    } satisfies TelemetryExportBufferResult;
  });

  const exportToStagedFile: TelemetryExportServiceShape["exportToStagedFile"] = Effect.fn(
    "TelemetryExportService.exportToStagedFile",
  )(function* (input: TelemetryExportInput = {}) {
    const data = yield* prepareExportData(input);

    const staged = yield* Effect.tryPromise({
      try: async () => {
        await NodeFSP.mkdir(TELEMETRY_EXPORT_STAGING_DIR, { recursive: true, mode: 0o700 });
        await pruneExpiredStagedExports(data.exportedAt);
        const exportId = NodeCrypto.randomUUID();
        const filePath = NodePath.join(TELEMETRY_EXPORT_STAGING_DIR, `${exportId}.atel`);
        try {
          writeIsolatedAtelDatabase(filePath, data);
          await NodeFSP.chmod(filePath, 0o600);
          const { sha256, byteLength } = await hashFileStreaming(filePath);
          return { exportId, filePath, sha256, byteLength };
        } catch (error) {
          await NodeFSP.unlink(filePath).catch(() => undefined);
          throw error;
        }
      },
      catch: (cause) =>
        new TelemetryExportError({
          code: "export_failed",
          detail: "Failed to stage isolated .atel SQLite snapshot.",
          cause,
        }),
    });

    return {
      exportId: staged.exportId,
      filePath: staged.filePath,
      filename: data.filename,
      sha256: staged.sha256,
      byteLength: staged.byteLength,
      counts: data.counts,
    } satisfies TelemetryExportStagedFileResult;
  });

  const exportToLocalFile: TelemetryExportServiceShape["exportToLocalFile"] = Effect.fn(
    "TelemetryExportService.exportToLocalFile",
  )(function* (input) {
    const outputPath = input.outputPath.trim();
    if (outputPath.length === 0) {
      return yield* new TelemetryExportError({
        code: "invalid_output_path",
        detail: "Output path must be non-empty.",
      });
    }

    const exported = yield* exportToBuffer(input);

    yield* Effect.tryPromise({
      try: async () => {
        const flags =
          NodeFS.constants.O_WRONLY | NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL;
        const handle = await NodeFSP.open(outputPath, flags, 0o600);
        try {
          await handle.writeFile(exported.bytes);
          await handle.sync();
        } catch (writeErr) {
          await handle.close().catch(() => undefined);
          await NodeFSP.unlink(outputPath).catch(() => undefined);
          throw writeErr;
        }
        await handle.close();
      },
      catch: (cause) => {
        if (isErrnoCode(cause, "EEXIST")) {
          return new TelemetryExportError({
            code: "file_exists",
            detail: `Refusing to overwrite existing file at "${outputPath}".`,
            cause,
          });
        }
        return new TelemetryExportError({
          code: "export_failed",
          detail: `Failed to write .atel export to "${outputPath}".`,
          cause,
        });
      },
    });

    return {
      outputPath,
      filename: NodePath.basename(outputPath),
      sha256: exported.sha256,
      byteLength: exported.byteLength,
      counts: exported.counts,
    } satisfies TelemetryExportLocalFileResult;
  });

  return {
    exportToBuffer,
    exportToStagedFile,
    exportToLocalFile,
  } satisfies TelemetryExportServiceShape;
});

export class TelemetryExportService extends Context.Service<
  TelemetryExportService,
  TelemetryExportServiceShape
>()("harpia/telemetry/TelemetryExportService") {
  static readonly layer: Layer.Layer<
    TelemetryExportService,
    never,
    SqlClient.SqlClient | TelemetryScrubber | TelemetryScopeService
  > = Layer.effect(TelemetryExportService, make);
}

export const layer = TelemetryExportService.layer;
