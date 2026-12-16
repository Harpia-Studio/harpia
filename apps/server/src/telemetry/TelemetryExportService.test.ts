// oxlint-disable-next-line effecttsgo/node-builtin-import -- Test inspects standalone .atel SQLite snapshot files directly.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Path joining for temp .atel export test files.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@harpia/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventStoreV2 from "../orchestration-v2/EventStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import type { ScrubTarget } from "../vault/VaultScrubber.ts";
import { TelemetryCostEngine } from "./TelemetryCostEngine.ts";
import {
  TelemetryExportService,
  resolveStagedTelemetryExportPath,
} from "./TelemetryExportService.ts";
import { TelemetryProjector } from "./TelemetryProjector.ts";
import { TelemetryScopeService } from "./TelemetryScopeService.ts";
import { TelemetryScrubber } from "./TelemetryScrubber.ts";

const makeTestLayer = (scrubTargets: ReadonlyArray<ScrubTarget> = []) => {
  const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const migratedLayer = Layer.effectDiscard(runMigrations()).pipe(Layer.provideMerge(sqliteLayer));
  const eventStoreLayer = EventStoreV2.layer.pipe(Layer.provideMerge(migratedLayer));
  const scrubberLayer = TelemetryScrubber.layerTest(scrubTargets);
  const costLayer = TelemetryCostEngine.layer.pipe(Layer.provideMerge(migratedLayer));
  const baseLayer = Layer.mergeAll(eventStoreLayer, scrubberLayer, costLayer);
  const projectorLayer = TelemetryProjector.layerWithOptions({ autoStart: false }).pipe(
    Layer.provideMerge(baseLayer),
  );
  const scopeLayer = TelemetryScopeService.layer.pipe(Layer.provideMerge(projectorLayer));
  return TelemetryExportService.layer.pipe(Layer.provideMerge(scopeLayer));
};

describe("TelemetryExportService", () => {
  it.effect(
    "builds an isolated .atel SQLite snapshot with zero orchestration/auth tables and re-scrubs newly added vault secrets",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const scopeService = yield* TelemetryScopeService;
        const exportService = yield* TelemetryExportService;

        // Simulate a secret that was added to the Vault AFTER telemetry_actions was originally persisted
        const lateAddedSecret = "late-vault-secret-xyz987654";

        yield* sql`
          INSERT INTO telemetry_actions (
            id, thread_id, run_id, turn_id, provider_kind, tool_name, status,
            input_priority, scrubbed_input, scrubbed_output, exit_code, duration_ms,
            started_at, finished_at, start_sequence, end_sequence, stage_refs_json
          )
          VALUES (
            'act-1', 'thread-exp-1', NULL, NULL, 'codex', 'command_execution', 'completed',
            40, ${`curl https://internal.local?token=${lateAddedSecret}`},
            ${`ok leaked=${lateAddedSecret}`}, 0, 120, 1000, 1120, 1, 2, '[]'
          )
        `;

        yield* sql`
          INSERT INTO telemetry_actions (
            id, thread_id, run_id, turn_id, provider_kind, tool_name, status,
            input_priority, scrubbed_input, scrubbed_output, exit_code, duration_ms,
            started_at, finished_at, start_sequence, end_sequence, stage_refs_json
          )
          VALUES (
            'act-post', 'thread-exp-1', NULL, NULL, 'codex', 'command_execution', 'completed',
            40, 'echo post-watermark', 'post', 0, 10, 2000, 2010, 9, 10, '[]'
          )
        `;

        yield* sql`
          INSERT INTO telemetry_cost_ledger (
            id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
            response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
            output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at
          )
          VALUES (
            'cost-exp-1', 'thread-exp-1', NULL, NULL, 'codex', 'gpt-5.4', 'response',
            'resp-exp-1', 1000, 0, 0, 500, 0, 'observed', 0, 2, 1120
          )
        `;

        yield* sql`
          INSERT INTO orchestration_v2_projection_metadata (
            projection_name, schema_version, last_sequence, updated_at
          )
          VALUES ('telemetry-projections', 1, 10, '2026-12-16T00:00:00.000Z')
          ON CONFLICT(projection_name) DO UPDATE SET last_sequence = excluded.last_sequence
        `;

        const scope = yield* scopeService.createScope({
          name: "export-scope-1",
          sessionIds: ["thread-exp-1"],
          throughSequence: 5,
          outcomes: [
            {
              outcomeId: "pr:org/repo#7",
              outcomeKind: "pull_request",
              acceptedStatus: "accepted",
              threadId: "thread-exp-1",
              externalRef: "https://github.com/org/repo/pull/7",
            },
          ],
        });

        const exported = yield* exportService.exportToBuffer({
          scopeNameOrId: scope.name,
          projectName: "harpia-test",
        });

        assert.strictEqual(exported.counts.actions, 1);
        assert.strictEqual(exported.counts.costLedger, 1);
        assert.strictEqual(exported.counts.scopes, 1);
        assert.strictEqual(exported.counts.scopeOutcomes, 1);
        assert.isTrue(exported.filename.endsWith(".atel"));
        assert.match(exported.sha256, /^[0-9a-f]{64}$/);

        // Write buffer to temp file and inspect exported SQLite tables and rows
        const inspectDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "harpia-atel-inspect-")),
        );
        const inspectPath = NodePath.join(inspectDir, "inspected.atel");
        try {
          yield* Effect.promise(() => NodeFSP.writeFile(inspectPath, exported.bytes));
          const db = new NodeSqlite.DatabaseSync(inspectPath);
          try {
            const tables = (
              db
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC")
                .all() as Array<{ readonly name: string }>
            ).map((row) => row.name);

            assert.deepStrictEqual(tables, [
              "project",
              "telemetry_actions",
              "telemetry_cost_ledger",
              "telemetry_scope_outcomes",
              "telemetry_scopes",
            ]);

            // Zero orchestration or auth tables exist
            assert.isFalse(tables.some((t) => t.startsWith("orchestration_")));
            assert.isFalse(tables.some((t) => t.startsWith("auth_")));
            assert.isFalse(tables.some((t) => t.startsWith("projection_")));

            const exportedActions = db
              .prepare("SELECT id, scrubbed_input, scrubbed_output FROM telemetry_actions")
              .all() as Array<{
              readonly id: string;
              readonly scrubbed_input: string | null;
              readonly scrubbed_output: string | null;
            }>;

            assert.strictEqual(exportedActions.length, 1);
            assert.strictEqual(exportedActions[0]?.id, "act-1");
            assert.isFalse(exportedActions[0]!.scrubbed_input!.includes(lateAddedSecret));
            assert.isFalse(exportedActions[0]!.scrubbed_output!.includes(lateAddedSecret));
            assert.isTrue(exportedActions[0]!.scrubbed_input!.includes("[REDACTED:LATE_SECRET]"));
            assert.isTrue(exportedActions[0]!.scrubbed_output!.includes("[REDACTED:LATE_SECRET]"));
          } finally {
            db.close();
          }
        } finally {
          yield* Effect.promise(() => NodeFSP.rm(inspectDir, { recursive: true, force: true }));
        }
      }).pipe(
        Effect.provide(
          makeTestLayer([{ name: "LATE_SECRET", value: "late-vault-secret-xyz987654" }]),
        ),
      ),
  );

  it.effect("exportToLocalFile writes atomically with O_EXCL and refuses to overwrite", () =>
    Effect.gen(function* () {
      const exportService = yield* TelemetryExportService;
      const tempDir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "harpia-atel-local-")),
      );
      const outputPath = NodePath.join(tempDir, "snapshot.atel");

      try {
        const first = yield* exportService.exportToLocalFile({ outputPath });
        assert.strictEqual(first.outputPath, outputPath);
        assert.strictEqual(first.filename, "snapshot.atel");
        assert.isAbove(first.byteLength, 0);

        // Second export to same path MUST fail with file_exists (O_EXCL)
        const secondErr = yield* exportService.exportToLocalFile({ outputPath }).pipe(Effect.flip);
        assert.strictEqual(secondErr.code, "file_exists");
      } finally {
        yield* Effect.promise(() => NodeFSP.rm(tempDir, { recursive: true, force: true }));
      }
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "exportToStagedFile writes an isolated .atel file with streaming sha256 and safe exportId resolution",
    () =>
      Effect.gen(function* () {
        const exportService = yield* TelemetryExportService;
        const staged = yield* exportService.exportToStagedFile();
        try {
          assert.strictEqual(resolveStagedTelemetryExportPath(staged.exportId), staged.filePath);
          assert.isNull(resolveStagedTelemetryExportPath("../escape"));
          assert.isAbove(staged.byteLength, 0);
          assert.strictEqual(staged.sha256.length, 64);
          const stat = yield* Effect.promise(() => NodeFSP.stat(staged.filePath));
          assert.strictEqual(stat.size, staged.byteLength);
        } finally {
          yield* Effect.promise(() => NodeFSP.unlink(staged.filePath).catch(() => undefined));
        }
      }).pipe(Effect.provide(makeTestLayer())),
  );
});
