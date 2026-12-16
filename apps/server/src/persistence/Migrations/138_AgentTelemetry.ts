import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Rebuilds the contentless telemetry action FTS5 index from `telemetry_actions`.
 * Runs after VACUUM so index entries remain consistent even if storage is rewritten.
 * No-ops when the FTS5 virtual table is absent (pre-138 databases or SQLite builds
 * without FTS5 trigram support).
 */
export const rebuildTelemetryActionSearch = Effect.fn("AgentTelemetry.rebuildActionSearch")(
  function* (sql: SqlClient.SqlClient) {
    const index = yield* sql`
      SELECT 1 FROM sqlite_master WHERE name = 'telemetry_action_search'
    `;
    if (index.length === 0) return;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          INSERT INTO telemetry_action_search (telemetry_action_search)
          VALUES ('delete-all')
        `;
        yield* sql`
          INSERT INTO telemetry_action_search (rowid, tool_name, scrubbed_input, scrubbed_output)
          SELECT
            seq_id,
            tool_name,
            COALESCE(scrubbed_input, ''),
            COALESCE(scrubbed_output, '')
          FROM telemetry_actions
        `;
      }),
    );
  },
);

export const createTelemetryActionSearchTriggers = Effect.fn("AgentTelemetry.createSearchTriggers")(
  function* (sql: SqlClient.SqlClient) {
    yield* sql`DROP TRIGGER IF EXISTS telemetry_action_search_insert`;
    yield* sql`DROP TRIGGER IF EXISTS telemetry_action_search_update`;
    yield* sql`DROP TRIGGER IF EXISTS telemetry_action_search_delete`;

    yield* sql`
      CREATE TRIGGER telemetry_action_search_insert
      AFTER INSERT ON telemetry_actions
      BEGIN
        INSERT INTO telemetry_action_search (rowid, tool_name, scrubbed_input, scrubbed_output)
        VALUES (
          new.seq_id,
          new.tool_name,
          COALESCE(new.scrubbed_input, ''),
          COALESCE(new.scrubbed_output, '')
        );
      END
    `;

    yield* sql`
      CREATE TRIGGER telemetry_action_search_update
      AFTER UPDATE ON telemetry_actions
      WHEN old.seq_id IS NOT new.seq_id
        OR old.tool_name IS NOT new.tool_name
        OR old.scrubbed_input IS NOT new.scrubbed_input
        OR old.scrubbed_output IS NOT new.scrubbed_output
      BEGIN
        DELETE FROM telemetry_action_search WHERE rowid = old.seq_id;
        INSERT INTO telemetry_action_search (rowid, tool_name, scrubbed_input, scrubbed_output)
        VALUES (
          new.seq_id,
          new.tool_name,
          COALESCE(new.scrubbed_input, ''),
          COALESCE(new.scrubbed_output, '')
        );
      END
    `;

    yield* sql`
      CREATE TRIGGER telemetry_action_search_delete
      AFTER DELETE ON telemetry_actions
      BEGIN
        DELETE FROM telemetry_action_search WHERE rowid = old.seq_id;
      END
    `;
  },
);

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS telemetry_actions (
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
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_telemetry_actions_thread_end_sequence
    ON telemetry_actions(thread_id, end_sequence)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_telemetry_actions_tool_started_at
    ON telemetry_actions(tool_name, started_at DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_telemetry_actions_status_started_at
    ON telemetry_actions(status, started_at DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_telemetry_actions_end_sequence
    ON telemetry_actions(end_sequence)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS telemetry_cost_ledger (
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
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_telemetry_cost_ledger_sequence
    ON telemetry_cost_ledger(sequence)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_telemetry_cost_ledger_thread_sequence
    ON telemetry_cost_ledger(thread_id, sequence)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_telemetry_cost_ledger_provider_model_recorded_at
    ON telemetry_cost_ledger(provider_kind, model_id, recorded_at)
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_telemetry_cost_ledger_response_unique
    ON telemetry_cost_ledger(provider_kind, response_or_turn_key, sequence)
    WHERE scope_kind = 'response'
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS telemetry_scopes (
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
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS telemetry_scope_outcomes (
      scope_id TEXT NOT NULL REFERENCES telemetry_scopes(id) ON DELETE RESTRICT,
      outcome_id TEXT NOT NULL,
      outcome_kind TEXT NOT NULL,
      accepted_status TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      external_ref TEXT,
      PRIMARY KEY (scope_id, outcome_id)
    )
  `;

  // Older system SQLite builds may lack FTS5 trigram or contentless_delete options;
  // search falls back to scanning telemetry_actions when the virtual table is absent.
  // Only SQLITE_ERROR signals unsupported options; disk and I/O errors must still fail.
  const created = yield* sql`
    CREATE VIRTUAL TABLE IF NOT EXISTS telemetry_action_search USING fts5(
      tool_name,
      scrubbed_input,
      scrubbed_output,
      content = '',
      contentless_delete = 1,
      tokenize = 'trigram'
    )
  `.pipe(
    Effect.as(true),
    Effect.catchIf(
      (cause) =>
        Predicate.hasProperty(cause.reason.cause, "errcode") && cause.reason.cause.errcode === 1,
      (cause) =>
        Effect.logWarning(
          "Telemetry action search index unavailable; search will scan telemetry_actions.",
          cause,
        ).pipe(Effect.as(false)),
    ),
  );
  if (!created) return;

  yield* createTelemetryActionSearchTriggers(sql);
});
