import { assert, describe, it } from "@effect/vitest";
import { TELEMETRY_PREVIEW_MAX_CHARS } from "@harpia/contracts";
import * as NodeSqliteClient from "@harpia/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventStoreV2 from "../orchestration-v2/EventStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import type { ScrubTarget } from "../vault/VaultScrubber.ts";
import { TelemetryCostEngine } from "./TelemetryCostEngine.ts";
import { TelemetryProjector } from "./TelemetryProjector.ts";
import { TelemetryQueryService } from "./TelemetryQueryService.ts";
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
  return TelemetryQueryService.layer.pipe(Layer.provideMerge(projectorLayer));
};

const insertAction = (
  sql: SqlClient.SqlClient,
  row: {
    readonly id: string;
    readonly threadId: string;
    readonly providerKind?: string;
    readonly toolName: string;
    readonly status: string;
    readonly input: string | null;
    readonly output: string | null;
    readonly exitCode?: number | null;
    readonly durationMs?: number | null;
    readonly startedAt?: number | null;
    readonly finishedAt?: number | null;
    readonly startSequence: number;
    readonly endSequence: number;
    readonly stageRefsJson?: string;
  },
) => sql`
  INSERT INTO telemetry_actions (
    id, thread_id, run_id, turn_id, provider_kind, tool_name, status,
    input_priority, scrubbed_input, scrubbed_output, exit_code, duration_ms,
    started_at, finished_at, start_sequence, end_sequence, stage_refs_json
  )
  VALUES (
    ${row.id}, ${row.threadId}, NULL, NULL, ${row.providerKind ?? "codex"}, ${row.toolName},
    ${row.status}, 40, ${row.input}, ${row.output}, ${row.exitCode ?? 0},
    ${row.durationMs ?? 50}, ${row.startedAt ?? 1000}, ${row.finishedAt ?? 1050},
    ${row.startSequence}, ${row.endSequence}, ${row.stageRefsJson ?? "[]"}
  )
`;

describe("TelemetryQueryService", () => {
  it.effect(
    "searches actions via FTS5 with filters and returns bounded 160-char scrubbed previews",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const queryService = yield* TelemetryQueryService;

        const longOutput = `prefix-${"x".repeat(300)}-sentinel-needle-alpha`;
        yield* insertAction(sql, {
          id: "act-fts-1",
          threadId: "thread-1",
          toolName: "command_execution",
          status: "completed",
          input: "npm run build --filter alpha-widget",
          output: longOutput,
          startSequence: 1,
          endSequence: 2,
        });
        yield* insertAction(sql, {
          id: "act-fts-2",
          threadId: "thread-1",
          toolName: "file_search",
          status: "failed",
          input: "alpha-widget",
          output: "error: not found",
          startSequence: 3,
          endSequence: 4,
        });
        yield* insertAction(sql, {
          id: "act-fts-3",
          threadId: "thread-2",
          toolName: "command_execution",
          status: "completed",
          input: "echo unrelated",
          output: "done",
          startSequence: 5,
          endSequence: 6,
        });

        const result = yield* queryService.searchActions({
          query: "alpha-widget",
          toolName: "command_execution",
          status: "completed",
        });

        assert.strictEqual(result.ftsAvailable, true);
        assert.strictEqual(result.items.length, 1);
        assert.strictEqual(result.items[0]?.id, "act-fts-1");
        assert.isTrue((result.items[0]?.outputPreview?.length ?? 0) <= TELEMETRY_PREVIEW_MAX_CHARS);
        assert.isTrue(result.items[0]?.outputPreview?.endsWith("...") ?? false);
        assert.strictEqual(result.hasMore, false);
        assert.strictEqual(result.nextAfterSequence, null);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("falls back to LIKE scanning when telemetry_action_search FTS5 table is absent", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const queryService = yield* TelemetryQueryService;

      yield* sql`DROP TRIGGER IF EXISTS telemetry_action_search_insert`;
      yield* sql`DROP TRIGGER IF EXISTS telemetry_action_search_update`;
      yield* sql`DROP TRIGGER IF EXISTS telemetry_action_search_delete`;
      yield* sql`DROP TABLE IF EXISTS telemetry_action_search`;

      yield* insertAction(sql, {
        id: "act-like-1",
        threadId: "thread-like",
        toolName: "command_execution",
        status: "completed",
        input: "echo 100%_exact_match",
        output: "ok",
        startSequence: 1,
        endSequence: 2,
      });
      yield* insertAction(sql, {
        id: "act-like-2",
        threadId: "thread-like",
        toolName: "command_execution",
        status: "completed",
        input: "echo 100X_other_match",
        output: "ok",
        startSequence: 3,
        endSequence: 4,
      });

      const result = yield* queryService.searchActions({ query: "100%_exact" });

      assert.strictEqual(result.ftsAvailable, false);
      assert.strictEqual(result.items.length, 1);
      assert.strictEqual(result.items[0]?.id, "act-like-1");
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("paginates actions deterministically using afterSequence cursors", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const queryService = yield* TelemetryQueryService;

      for (let i = 1; i <= 5; i += 1) {
        yield* insertAction(sql, {
          id: `act-page-${i}`,
          threadId: "thread-page",
          toolName: "command_execution",
          status: "completed",
          input: `echo step-${i}`,
          output: `out-${i}`,
          startSequence: i * 10 - 1,
          endSequence: i * 10,
        });
      }

      const page1 = yield* queryService.searchActions({ threadId: "thread-page", limit: 2 });
      assert.deepStrictEqual(
        page1.items.map((item) => item.id),
        ["act-page-1", "act-page-2"],
      );
      assert.strictEqual(page1.hasMore, true);
      assert.strictEqual(page1.nextAfterSequence, 20);

      const page2 = yield* queryService.searchActions({
        threadId: "thread-page",
        afterSequence: page1.nextAfterSequence ?? undefined,
        limit: 2,
      });
      assert.deepStrictEqual(
        page2.items.map((item) => item.id),
        ["act-page-3", "act-page-4"],
      );
      assert.strictEqual(page2.hasMore, true);
      assert.strictEqual(page2.nextAfterSequence, 40);

      const page3 = yield* queryService.searchActions({
        threadId: "thread-page",
        afterSequence: page2.nextAfterSequence ?? undefined,
        limit: 2,
      });
      assert.deepStrictEqual(
        page3.items.map((item) => item.id),
        ["act-page-5"],
      );
      assert.strictEqual(page3.hasMore, false);
      assert.strictEqual(page3.nextAfterSequence, null);
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "re-scrubs newly added vault secrets at read time in search previews and action detail",
    () => {
      const lateSecret = "super-late-vault-secret-987654";
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const queryService = yield* TelemetryQueryService;

        yield* insertAction(sql, {
          id: "act-secret-1",
          threadId: "thread-sec",
          toolName: "command_execution",
          status: "completed",
          input: `curl -H "X-Key: ${lateSecret}" https://api.example.com`,
          output: `response leaked ${lateSecret} in body`,
          startSequence: 1,
          endSequence: 2,
        });

        const searched = yield* queryService.searchActions({ threadId: "thread-sec" });
        assert.strictEqual(searched.items.length, 1);
        assert.isFalse(searched.items[0]?.inputPreview?.includes(lateSecret) ?? true);
        assert.isFalse(searched.items[0]?.outputPreview?.includes(lateSecret) ?? true);
        assert.isTrue(searched.items[0]?.inputPreview?.includes("[REDACTED:") ?? false);

        const detail = yield* queryService.getActionDetail({ actionId: "act-secret-1" });
        assert.isNotNull(detail.input);
        assert.isNotNull(detail.output);
        assert.isFalse(detail.input.text.includes(lateSecret));
        assert.isFalse(detail.output.text.includes(lateSecret));
        assert.isTrue(detail.input.redactedCount >= 1);
        assert.isTrue(detail.output.redactedCount >= 1);
      }).pipe(Effect.provide(makeTestLayer([{ name: "LATE_API_KEY", value: lateSecret }])));
    },
  );

  it.effect("enforces outputLimitBytes truncation metadata and optional field omission", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const queryService = yield* TelemetryQueryService;

      const stageRefs = JSON.stringify([
        { stage: "start", sequence: 10, eventId: "ev-1", status: "running", occurredAt: 1000 },
        { stage: "result", sequence: 11, eventId: "ev-2", status: "completed", occurredAt: 1200 },
      ]);

      yield* insertAction(sql, {
        id: "act-trunc-1",
        threadId: "thread-trunc",
        toolName: "command_execution",
        status: "completed",
        input: "echo hello",
        output: "a".repeat(200),
        exitCode: 0,
        durationMs: 200,
        startSequence: 10,
        endSequence: 11,
        stageRefsJson: stageRefs,
      });

      const truncated = yield* queryService.getActionDetail({
        actionId: "act-trunc-1",
        outputLimitBytes: 32,
      });

      assert.isNotNull(truncated.output);
      assert.strictEqual(truncated.output.truncated, true);
      assert.strictEqual(truncated.output.originalBytes, 200);
      assert.strictEqual(truncated.output.finalBytes, 32);
      assert.strictEqual(truncated.output.text.length, 32);
      assert.strictEqual(truncated.stages.length, 2);

      const omitted = yield* queryService.getActionDetail({
        actionId: "act-trunc-1",
        includeInput: false,
        includeOutput: false,
      });
      assert.strictEqual(omitted.input, null);
      assert.strictEqual(omitted.output, null);
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("returns overview and session timeline with correlated cost breakdown", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const queryService = yield* TelemetryQueryService;

      yield* insertAction(sql, {
        id: "act-tl-1",
        threadId: "thread-tl",
        providerKind: "claude",
        toolName: "command_execution",
        status: "completed",
        input: "pnpm test",
        output: "passed",
        durationMs: 120,
        startedAt: 1000,
        finishedAt: 1120,
        startSequence: 1,
        endSequence: 2,
      });
      yield* insertAction(sql, {
        id: "act-tl-2",
        threadId: "thread-tl",
        providerKind: "claude",
        toolName: "file_change",
        status: "failed",
        input: "src/app.ts",
        output: "conflict",
        durationMs: 80,
        startedAt: 1200,
        finishedAt: 1280,
        startSequence: 3,
        endSequence: 4,
      });

      yield* sql`
        INSERT INTO telemetry_cost_ledger (
          id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
          response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
          output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at
        )
        VALUES (
          'cost-tl-1', 'thread-tl', NULL, NULL, 'claude', 'claude-sonnet-4-6', 'response',
          'resp-tl-1', 1000, 0, 0, 500, 0, 'observed', 0, 2, 1120
        )
      `;

      const overview = yield* queryService.overview();
      assert.strictEqual(overview.actionCounts.total, 2);
      assert.strictEqual(overview.actionCounts.completed, 1);
      assert.strictEqual(overview.actionCounts.failed, 1);
      assert.strictEqual(overview.actionCounts.distinctSessions, 1);
      assert.strictEqual(overview.actionCounts.distinctTools, 2);
      assert.isTrue(BigInt(overview.cost.totalNanoUsd) > 0n);

      const timeline = yield* queryService.getSessionTimeline({ threadId: "thread-tl" });
      assert.strictEqual(timeline.threadId, "thread-tl");
      assert.strictEqual(timeline.summary.actionCount, 2);
      assert.strictEqual(timeline.summary.failedActionCount, 1);
      assert.strictEqual(timeline.summary.totalDurationMs, 200);
      assert.deepStrictEqual(timeline.summary.providers, ["claude"]);
      assert.deepStrictEqual(timeline.summary.tools, ["command_execution", "file_change"]);
      assert.strictEqual(timeline.actions.length, 2);
      assert.strictEqual(timeline.cost.totalNanoUsd, overview.cost.totalNanoUsd);
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "deduplicates overview outcomes using latest scope status instead of lexicographical MAX",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const queryService = yield* TelemetryQueryService;

        yield* sql`
          INSERT INTO telemetry_scopes (
            id, name, description, session_ids_json, through_sequence, accounting_version,
            pricing_hash, pricing_catalog_json, pricing_at, outcomes_hash, manifest_sha256, created_at
          )
          VALUES
            ('scope-old', 'old-scope', NULL, '[]', 10, '1', 'h1', '{}', 1000, NULL, 'm1', 1000),
            ('scope-new', 'new-scope', NULL, '[]', 20, '1', 'h1', '{}', 2000, NULL, 'm2', 2000)
        `;

        yield* sql`
          INSERT INTO telemetry_scope_outcomes (
            scope_id, outcome_id, outcome_kind, accepted_status, thread_id, external_ref
          )
          VALUES
            ('scope-old', 'pr-1', 'pull_request', 'pending', 'thread-1', NULL),
            ('scope-new', 'pr-1', 'pull_request', 'accepted', 'thread-1', NULL),
            ('scope-old', 'pr-2', 'pull_request', 'pending', 'thread-1', NULL),
            ('scope-new', 'pr-2', 'pull_request', 'rejected', 'thread-1', NULL)
        `;

        const overview = yield* queryService.overview();
        assert.strictEqual(overview.outcomes.totalScopes, 2);
        assert.strictEqual(overview.outcomes.totalOutcomes, 2);
        assert.strictEqual(overview.outcomes.acceptedOutcomes, 1);
        assert.strictEqual(overview.outcomes.rejectedOutcomes, 1);
        assert.strictEqual(overview.outcomes.pendingOutcomes, 0);
      }).pipe(Effect.provide(makeTestLayer())),
  );
});
