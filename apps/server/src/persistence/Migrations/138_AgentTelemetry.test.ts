import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@harpia/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@harpia/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectionMaintenance from "../../orchestration-v2/ProjectionMaintenance.ts";
import { runMigrations } from "../Migrations.ts";
import { EVENT_LOG_PRUNE_MARK, EVENT_LOG_PRUNED_THROUGH } from "../OrchestrationEventStore.ts";
import Migration0138, { rebuildTelemetryActionSearch } from "./138_AgentTelemetry.ts";

const makeSqlProxy = (
  base: SqlClient.SqlClient,
  intercept: (template: string) => Effect.Effect<never, SqlError.SqlError> | null,
): SqlClient.SqlClient =>
  new Proxy(base, {
    apply(target, thisArg, argArray) {
      const strings = argArray[0];
      if (Array.isArray(strings)) {
        const joined = strings.join("?");
        const intercepted = intercept(joined);
        if (intercepted !== null) return intercepted;
      }
      return Reflect.apply(target, thisArg, argArray);
    },
  });

const insertAction = (
  sql: SqlClient.SqlClient,
  row: {
    readonly id: string;
    readonly threadId: string;
    readonly toolName: string;
    readonly status?: string;
    readonly scrubbedInput?: string | null;
    readonly scrubbedOutput?: string | null;
    readonly startSequence?: number;
    readonly endSequence?: number;
  },
) => sql`
  INSERT INTO telemetry_actions (
    id, thread_id, run_id, turn_id, provider_kind, tool_name, status,
    input_priority, scrubbed_input, scrubbed_output, exit_code, duration_ms,
    started_at, finished_at, start_sequence, end_sequence, stage_refs_json
  )
  VALUES (
    ${row.id}, ${row.threadId}, NULL, NULL, 'codex', ${row.toolName}, ${row.status ?? "completed"},
    0, ${row.scrubbedInput ?? null}, ${row.scrubbedOutput ?? null}, 0, 120,
    1700000000000, 1700000000120, ${row.startSequence ?? 1}, ${row.endSequence ?? 2}, '[]'
  )
`;

describe("138_AgentTelemetry migration", () => {
  it.effect("creates all telemetry tables, indexes, constraints, and triggers", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();

      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name LIKE 'telemetry_%'
        ORDER BY name
      `;
      const tableNames = tables.map((r) => r.name);
      assert.includeMembers(tableNames, [
        "telemetry_actions",
        "telemetry_action_search",
        "telemetry_cost_ledger",
        "telemetry_scopes",
        "telemetry_scope_outcomes",
      ]);

      const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND name LIKE 'idx_telemetry_%'
        ORDER BY name
      `;
      assert.deepStrictEqual(
        indexes.map((r) => r.name),
        [
          "idx_telemetry_actions_end_sequence",
          "idx_telemetry_actions_status_started_at",
          "idx_telemetry_actions_thread_end_sequence",
          "idx_telemetry_actions_tool_started_at",
          "idx_telemetry_cost_ledger_provider_model_recorded_at",
          "idx_telemetry_cost_ledger_response_unique",
          "idx_telemetry_cost_ledger_sequence",
          "idx_telemetry_cost_ledger_thread_sequence",
        ],
      );

      // Unique partial index enforces uniqueness per (provider_kind, response_or_turn_key, sequence)
      // for scope_kind = 'response', allowing append-only revisions at newer sequences.
      yield* sql`
        INSERT INTO telemetry_cost_ledger (
          id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
          response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
          output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at
        )
        VALUES
          ('cost-1', 'thread-1', NULL, NULL, 'codex', 'gpt-5.4', 'response', 'resp-1', 10, 0, 0, 5, 0, 'final', 0, 1, 1700000000000),
          ('cost-1-rev2', 'thread-1', NULL, NULL, 'codex', 'gpt-5.4', 'response', 'resp-1', 10, 0, 0, 5, 0, 'final', 1, 4, 1700000000003),
          ('cost-2', 'thread-1', NULL, NULL, 'codex', 'gpt-5.4', 'turn', 'turn-1', 10, 0, 0, 5, 0, 'final', 0, 2, 1700000000001),
          ('cost-3', 'thread-1', NULL, NULL, 'codex', 'gpt-5.4', 'turn', 'turn-1', 12, 0, 0, 6, 0, 'final', 0, 3, 1700000000002)
      `;
      const duplicateResponse = yield* Effect.exit(sql`
        INSERT INTO telemetry_cost_ledger (
          id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
          response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
          output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at
        )
        VALUES (
          'cost-dup', 'thread-1', NULL, NULL, 'codex', 'gpt-5.4', 'response', 'resp-1',
          10, 0, 0, 5, 0, 'final', 0, 1, 1700000000004
        )
      `);
      assert.isTrue(Exit.isFailure(duplicateResponse));

      // ON DELETE RESTRICT prevents deleting a scope that still has outcomes.
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* sql`
        INSERT INTO telemetry_scopes (
          id, name, description, session_ids_json, through_sequence, accounting_version,
          pricing_hash, pricing_catalog_json, pricing_at, outcomes_hash, manifest_sha256, created_at
        )
        VALUES (
          'scope-1', 'sprint-1', NULL, '["thread-1"]', 10, 'v1',
          'hash-1', '{}', 1700000000000, NULL, 'sha-1', 1700000000000
        )
      `;
      yield* sql`
        INSERT INTO telemetry_scope_outcomes (
          scope_id, outcome_id, outcome_kind, accepted_status, thread_id, external_ref
        )
        VALUES ('scope-1', 'out-1', 'pr_merged', 'accepted', 'thread-1', NULL)
      `;
      const restrictedDelete = yield* Effect.exit(
        sql`DELETE FROM telemetry_scopes WHERE id = 'scope-1'`,
      );
      assert.isTrue(Exit.isFailure(restrictedDelete));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("indexes actions in FTS5 and purges zero orphaned hits on update and delete", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();

      yield* insertAction(sql, {
        id: "act-1",
        threadId: "thread-purge",
        toolName: "shell_exec",
        scrubbedInput: "vitest run telemetry-probe",
        scrubbedOutput: "alpha-sentinel-token passed",
      });

      const initialHits = yield* sql<{ readonly rowid: number }>`
        SELECT rowid FROM telemetry_action_search
        WHERE telemetry_action_search MATCH '"alpha-sentinel-token"'
      `;
      assert.strictEqual(initialHits.length, 1);

      // AFTER UPDATE trigger removes old terms and indexes new terms.
      yield* sql`
        UPDATE telemetry_actions
        SET scrubbed_output = 'beta-replacement-token passed'
        WHERE id = 'act-1'
      `;
      const staleHits = yield* sql<{ readonly rowid: number }>`
        SELECT rowid FROM telemetry_action_search
        WHERE telemetry_action_search MATCH '"alpha-sentinel-token"'
      `;
      assert.strictEqual(staleHits.length, 0);

      const updatedHits = yield* sql<{ readonly rowid: number }>`
        SELECT rowid FROM telemetry_action_search
        WHERE telemetry_action_search MATCH '"beta-replacement-token"'
      `;
      assert.strictEqual(updatedHits.length, 1);

      // AFTER DELETE trigger purges FTS5 immediately with zero orphaned payloads.
      yield* sql`DELETE FROM telemetry_actions WHERE id = 'act-1'`;
      const afterDeleteHits = yield* sql<{ readonly rowid: number }>`
        SELECT rowid FROM telemetry_action_search
        WHERE telemetry_action_search MATCH '"beta-replacement-token"'
      `;
      assert.strictEqual(afterDeleteHits.length, 0);

      const toolHitsAfterDelete = yield* sql<{ readonly rowid: number }>`
        SELECT rowid FROM telemetry_action_search
        WHERE telemetry_action_search MATCH '"shell_exec"'
      `;
      assert.strictEqual(toolHitsAfterDelete.length, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("purges telemetry_actions on deleted thread while keeping cost ledger and scopes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const threadId = ThreadId.make("thread-deleted-telemetry");
      const nowIso = "2026-12-10T00:00:00.000Z";

      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, deleted_at, payload_json
        )
        VALUES (
          ${threadId}, 'proj-1', 'Sensitive title', 'codex', 'full-access', 'default',
          ${nowIso}, ${nowIso}, ${nowIso},
          ${JSON.stringify({ id: threadId, projectId: "proj-1", title: "Sensitive title", deletedAt: nowIso })}
        )
      `;
      yield* insertAction(sql, {
        id: "act-del-1",
        threadId,
        toolName: "read_file",
        scrubbedInput: "secret-path-marker",
        scrubbedOutput: "secret-content-marker",
      });
      yield* sql`
        INSERT INTO telemetry_cost_ledger (
          id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
          response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
          output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at
        )
        VALUES (
          'cost-keep', ${threadId}, NULL, NULL, 'codex', 'gpt-5.4', 'response', 'resp-keep',
          100, 0, 0, 50, 0, 'final', 0, 1, 1700000000000
        )
      `;
      yield* sql`
        INSERT INTO telemetry_scopes (
          id, name, description, session_ids_json, through_sequence, accounting_version,
          pricing_hash, pricing_catalog_json, pricing_at, outcomes_hash, manifest_sha256, created_at
        )
        VALUES (
          'scope-keep', 'keep-scope', NULL, ${JSON.stringify([threadId])}, 10, 'v1',
          'hash-keep', '{}', 1700000000000, NULL, 'sha-keep', 1700000000000
        )
      `;

      yield* maintenance.purgeDeletedThread(threadId);

      const remainingActions = yield* sql`
        SELECT id FROM telemetry_actions WHERE thread_id = ${threadId}
      `;
      assert.strictEqual(remainingActions.length, 0);

      const remainingFts = yield* sql`
        SELECT rowid FROM telemetry_action_search
        WHERE telemetry_action_search MATCH '"secret-content-marker"'
      `;
      assert.strictEqual(remainingFts.length, 0);

      const remainingCosts = yield* sql`
        SELECT id FROM telemetry_cost_ledger WHERE id = 'cost-keep'
      `;
      assert.strictEqual(remainingCosts.length, 1);

      const remainingScopes = yield* sql`
        SELECT id FROM telemetry_scopes WHERE id = 'scope-keep'
      `;
      assert.strictEqual(remainingScopes.length, 1);
    }).pipe(
      Effect.provide(
        Layer.effectDiscard(runMigrations()).pipe(
          Layer.provideMerge(ProjectionMaintenance.layer),
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
    ),
  );

  it.effect("falls back cleanly when FTS5 creation fails with SQLITE_ERROR (errcode === 1)", () =>
    Effect.gen(function* () {
      const baseSql = yield* SqlClient.SqlClient;
      const proxiedSql = makeSqlProxy(baseSql, (template) =>
        template.includes("CREATE VIRTUAL TABLE IF NOT EXISTS telemetry_action_search")
          ? Effect.fail(
              new SqlError.SqlError({
                reason: new SqlError.UnknownError({
                  cause: Object.assign(new Error("no such tokenizer: trigram"), { errcode: 1 }),
                }),
              }),
            )
          : null,
      );

      yield* Migration0138.pipe(Effect.provideService(SqlClient.SqlClient, proxiedSql));

      const tables = yield* baseSql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name LIKE 'telemetry_%'
        ORDER BY name
      `;
      assert.deepStrictEqual(
        tables.map((r) => r.name),
        [
          "telemetry_actions",
          "telemetry_cost_ledger",
          "telemetry_scope_outcomes",
          "telemetry_scopes",
        ],
      );

      // Post-VACUUM rebuild no-ops cleanly when telemetry_action_search is absent.
      yield* rebuildTelemetryActionSearch(baseSql);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("fails migration when FTS5 creation hits a non-SQLITE_ERROR failure", () =>
    Effect.gen(function* () {
      const baseSql = yield* SqlClient.SqlClient;
      const proxiedSql = makeSqlProxy(baseSql, (template) =>
        template.includes("CREATE VIRTUAL TABLE IF NOT EXISTS telemetry_action_search")
          ? Effect.fail(
              new SqlError.SqlError({
                reason: new SqlError.UnknownError({
                  cause: Object.assign(new Error("disk I/O error"), { errcode: 10 }),
                }),
              }),
            )
          : null,
      );

      const exit = yield* Effect.exit(
        Migration0138.pipe(Effect.provideService(SqlClient.SqlClient, proxiedSql)),
      );
      assert.isTrue(Exit.isFailure(exit));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rebuilds telemetry_action_search after VACUUM on a file-backed database", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-telemetry-vacuum-" });
      const dbPath = path.join(tempDir, "state.sqlite");

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();

        yield* insertAction(sql, {
          id: "act-vac-1",
          threadId: "thread-vac",
          toolName: "apply_patch",
          scrubbedInput: "vacuum-surviving-input",
          scrubbedOutput: "vacuum-surviving-output",
        });

        // Clear the FTS5 index to prove rebuildTelemetryActionSearch repopulates after VACUUM.
        yield* sql`
          INSERT INTO telemetry_action_search (telemetry_action_search)
          VALUES ('delete-all')
        `;
        const clearedHits = yield* sql`
          SELECT rowid FROM telemetry_action_search
          WHERE telemetry_action_search MATCH '"vacuum-surviving-output"'
        `;
        assert.strictEqual(clearedHits.length, 0);

        yield* sql`VACUUM`;
        yield* rebuildTelemetryActionSearch(sql);

        const rebuiltHits = yield* sql<{ readonly rowid: number }>`
          SELECT rowid FROM telemetry_action_search
          WHERE telemetry_action_search MATCH '"vacuum-surviving-output"'
        `;
        assert.strictEqual(rebuiltHits.length, 1);

        const [actionRow] = yield* sql<{ readonly seq_id: number }>`
          SELECT seq_id FROM telemetry_actions WHERE id = 'act-vac-1'
        `;
        assert.strictEqual(rebuiltHits[0]?.rowid, actionRow?.seq_id);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "pruneEventStore falls back to thread-projections during bootstrap and bounds by telemetry-projections when present",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;

        // Seed 10 events on a thread.
        for (let i = 1; i <= 10; i++) {
          yield* sql`
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
              command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
              application_event_version
            )
            VALUES (
              ${`ev-${i}`}, 'thread', 'thread-prune', ${i}, 'message.updated',
              '2026-12-01T00:00:00.000Z', NULL, NULL, NULL, 'provider', '{}', '{}', 2
            )
          `;
        }

        const now = yield* DateTime.now;
        const twoDaysAgo = DateTime.formatIso(DateTime.subtractDuration(now, Duration.days(2)));

        // Case 1: Upgrade bootstrap - telemetry-projections absent, thread-projections at 5.
        yield* sql`
          INSERT OR REPLACE INTO orchestration_v2_projection_metadata (
            projection_name, schema_version, last_sequence, updated_at
          )
          VALUES
            ('thread-projections', 1, 5, ${twoDaysAgo}),
            (${EVENT_LOG_PRUNE_MARK}, 1, 5, ${twoDaysAgo})
        `;

        yield* maintenance.pruneEventStore();

        const [afterBootstrap] = yield* sql<{ readonly last_sequence: number }>`
          SELECT last_sequence FROM orchestration_v2_projection_metadata
          WHERE projection_name = ${EVENT_LOG_PRUNED_THROUGH}
        `;
        assert.strictEqual(afterBootstrap?.last_sequence, 5);

        // Case 2: telemetry-projections present and lagging behind thread-projections.
        yield* TestClock.adjust(Duration.days(2));
        const markTime = DateTime.formatIso(
          DateTime.subtractDuration(yield* DateTime.now, Duration.days(2)),
        );
        yield* sql`
          UPDATE orchestration_v2_projection_metadata
          SET last_sequence = 10, updated_at = ${markTime}
          WHERE projection_name IN ('thread-projections', ${EVENT_LOG_PRUNE_MARK})
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_metadata (
            projection_name, schema_version, last_sequence, updated_at
          )
          VALUES ('telemetry-projections', 1, 7, ${markTime})
        `;

        yield* maintenance.pruneEventStore();

        const [afterBounded] = yield* sql<{ readonly last_sequence: number }>`
          SELECT last_sequence FROM orchestration_v2_projection_metadata
          WHERE projection_name = ${EVENT_LOG_PRUNED_THROUGH}
        `;
        assert.strictEqual(afterBounded?.last_sequence, 7);

        // Case 3: telemetry-projections catches up to 9 -> next due pass advances to 9.
        yield* TestClock.adjust(Duration.days(2));
        const laterMark = DateTime.formatIso(
          DateTime.subtractDuration(yield* DateTime.now, Duration.days(2)),
        );
        yield* sql`
          UPDATE orchestration_v2_projection_metadata
          SET last_sequence = 9, updated_at = ${laterMark}
          WHERE projection_name = 'telemetry-projections'
        `;
        yield* sql`
          UPDATE orchestration_v2_projection_metadata
          SET last_sequence = 10, updated_at = ${laterMark}
          WHERE projection_name = ${EVENT_LOG_PRUNE_MARK}
        `;

        yield* maintenance.pruneEventStore();

        const [afterCatchup] = yield* sql<{ readonly last_sequence: number }>`
          SELECT last_sequence FROM orchestration_v2_projection_metadata
          WHERE projection_name = ${EVENT_LOG_PRUNED_THROUGH}
        `;
        assert.strictEqual(afterCatchup?.last_sequence, 9);
      }).pipe(
        Effect.provide(
          Layer.effectDiscard(runMigrations()).pipe(
            Layer.provideMerge(ProjectionMaintenance.layer),
            Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
          ),
        ),
      ),
  );
});
