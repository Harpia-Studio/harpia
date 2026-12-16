import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@harpia/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import { TELEMETRY_ACCOUNTING_VERSION, TelemetryCostEngine } from "./TelemetryCostEngine.ts";

const makeTestLayer = () => {
  const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const migratedLayer = Layer.effectDiscard(runMigrations()).pipe(Layer.provideMerge(sqliteLayer));
  return TelemetryCostEngine.layer.pipe(Layer.provideMerge(migratedLayer));
};

const insertCostRow = (row: {
  readonly id: string;
  readonly threadId: string;
  readonly turnId?: string | null;
  readonly providerKind: string;
  readonly modelId: string;
  readonly scopeKind: "response" | "turn";
  readonly key: string;
  readonly inputTokens: number;
  readonly cachedInputTokens?: number;
  readonly cacheCreationTokens?: number;
  readonly outputTokens: number;
  readonly reasoningTokens?: number;
  readonly usageStatus?: "observed" | "zero_untrusted" | "missing";
  readonly conflictFlag?: number;
  readonly sequence: number;
  readonly recordedAt?: number;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO telemetry_cost_ledger (
        id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
        response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
        output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at
      )
      VALUES (
        ${row.id}, ${row.threadId}, NULL, ${row.turnId ?? null}, ${row.providerKind},
        ${row.modelId}, ${row.scopeKind}, ${row.key}, ${row.inputTokens},
        ${row.cachedInputTokens ?? 0}, ${row.cacheCreationTokens ?? 0},
        ${row.outputTokens}, ${row.reasoningTokens ?? 0},
        ${row.usageStatus ?? "observed"}, ${row.conflictFlag ?? 0},
        ${row.sequence}, ${row.recordedAt ?? 1_700_000_000_000}
      )
    `;
  });

describe("TelemetryCostEngine", () => {
  it.effect(
    "enforces throughSequence isolation, deduplicates response vs turn rows, and separates assumptions from issues",
    () =>
      Effect.gen(function* () {
        const engine = yield* TelemetryCostEngine;

        // 1. Authoritative response row (seq 10): claude-sonnet-4-6[1m]
        //    1M input ($3.00) + 1M output ($15.00) + 0.5M reasoning ($7.50) = $25.50
        yield* insertCostRow({
          id: "cost-1",
          threadId: "thread-a",
          turnId: "turn-1",
          providerKind: "claude",
          modelId: "claude-sonnet-4-6[1m]",
          scopeKind: "response",
          key: "resp-1",
          inputTokens: 1_000_000,
          outputTokens: 1_000_000,
          reasoningTokens: 500_000,
          sequence: 10,
        });

        // 2. Overlapping turn-scoped fallback for the same turn-1 (seq 11) -> must be deduplicated
        yield* insertCostRow({
          id: "cost-1-turn-dup",
          threadId: "thread-a",
          turnId: "turn-1",
          providerKind: "claude",
          modelId: "claude-sonnet-4-6",
          scopeKind: "turn",
          key: "turn-1",
          inputTokens: 1_000_000,
          outputTokens: 1_000_000,
          sequence: 11,
        });

        // 3. Conflicting response row (seq 12) -> excluded from priced totals, reported in issues
        yield* insertCostRow({
          id: "cost-conflict",
          threadId: "thread-a",
          turnId: "turn-2",
          providerKind: "claude",
          modelId: "claude-sonnet-4-6",
          scopeKind: "response",
          key: "resp-conflict",
          inputTokens: 2_000_000,
          outputTokens: 500_000,
          conflictFlag: 1,
          sequence: 12,
        });

        // 4. Unpriced model row (seq 13) -> never coerced to $0.00, counted in unpricedCount + issues
        yield* insertCostRow({
          id: "cost-unpriced",
          threadId: "thread-a",
          turnId: "turn-3",
          providerKind: "custom",
          modelId: "mystery-model-9000",
          scopeKind: "turn",
          key: "turn-3",
          inputTokens: 500_000,
          outputTokens: 100_000,
          sequence: 13,
        });

        // 5. Zero untrusted row (seq 14) -> flagged in coverage.zeroUntrustedCount + issues
        yield* insertCostRow({
          id: "cost-zero-untrusted",
          threadId: "thread-a",
          turnId: "turn-4",
          providerKind: "codex",
          modelId: "gpt-5.4",
          scopeKind: "turn",
          key: "turn-4",
          inputTokens: 0,
          outputTokens: 0,
          usageStatus: "zero_untrusted",
          sequence: 14,
        });

        // 6. Post-watermark row (seq 25) -> MUST be excluded when throughSequence = 15
        yield* insertCostRow({
          id: "cost-post-watermark",
          threadId: "thread-a",
          turnId: "turn-5",
          providerKind: "codex",
          modelId: "gpt-5.4",
          scopeKind: "response",
          key: "resp-5",
          inputTokens: 10_000_000,
          outputTokens: 1_000_000,
          sequence: 25,
        });

        const bounded = yield* engine.computeCost({
          sessionIds: ["thread-a"],
          throughSequence: 15,
          groupBy: "model",
        });

        assert.strictEqual(bounded.accountingVersion, TELEMETRY_ACCOUNTING_VERSION);
        assert.strictEqual(bounded.currency, "USD");
        assert.strictEqual(bounded.totalNanoUsd, "25500000000");
        assert.strictEqual(bounded.totalUsd, "25.50000000");
        assert.strictEqual(bounded.coverage.totalRows, 5);
        assert.strictEqual(bounded.coverage.pricedCount, 1);
        assert.strictEqual(bounded.coverage.assumedCount, 1);
        assert.strictEqual(bounded.coverage.unpricedCount, 1);
        assert.strictEqual(bounded.coverage.conflictCount, 1);
        assert.strictEqual(bounded.coverage.zeroUntrustedCount, 1);
        assert.strictEqual(bounded.coverage.deduplicatedCount, 1);

        const issueCodes = bounded.issues.map((i) => i.code);
        assert.include(issueCodes, "conflicting_usage");
        assert.include(issueCodes, "unpriced_model");
        assert.include(issueCodes, "zero_untrusted");

        const assumptionCodes = bounded.assumptions.map((a) => a.code);
        assert.include(assumptionCodes, "standard_reference_rates");
        assert.include(assumptionCodes, "variant_suffix_stripped");
        assert.include(assumptionCodes, "reasoning_priced_at_output_rate");
        assert.include(assumptionCodes, "turn_deduplicated_by_response");

        // Unbounded query includes seq 25 ($25 input + $15 output = +$40.00 -> $65.50)
        const unbounded = yield* engine.computeCost({
          sessionIds: ["thread-a"],
          groupBy: "provider",
        });
        assert.strictEqual(unbounded.totalUsd, "65.50000000");
        assert.strictEqual(unbounded.groups.length, 3);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "computes exact cost per accepted outcome, returns null for zero outcomes, deduplicates identical IDs, and rejects conflicting statuses",
    () =>
      Effect.gen(function* () {
        const engine = yield* TelemetryCostEngine;

        // $10.00 total: 1M output on gpt-5 ($10.00)
        yield* insertCostRow({
          id: "cost-out-1",
          threadId: "thread-o",
          providerKind: "codex",
          modelId: "gpt-5",
          scopeKind: "response",
          key: "resp-o-1",
          inputTokens: 0,
          outputTokens: 1_000_000,
          sequence: 1,
        });

        // Zero accepted outcomes -> costPerAcceptedOutcomeUsd MUST be null, never "$0.00"
        const zeroReport = yield* engine.computeOutcomeReport({
          sessionIds: ["thread-o"],
          outcomes: [
            {
              outcomeId: "pr:1",
              outcomeKind: "pull_request",
              acceptedStatus: "pending",
              threadId: "thread-o",
            },
          ],
        });
        assert.strictEqual(zeroReport.acceptedCount, 0);
        assert.strictEqual(zeroReport.pendingCount, 1);
        assert.isNull(zeroReport.costPerAcceptedOutcomeUsd);
        assert.isNull(zeroReport.costPerAcceptedOutcomeNanoUsd);

        // 3 accepted outcomes (with one exact duplicate ID that must deduplicate) -> $10 / 3 = 3.33333333
        const acceptedReport = yield* engine.computeOutcomeReport({
          sessionIds: ["thread-o"],
          outcomes: [
            {
              outcomeId: "pr:1",
              outcomeKind: "pull_request",
              acceptedStatus: "accepted",
              threadId: "thread-o",
              externalRef: "https://github.com/org/repo/pull/1",
            },
            {
              outcomeId: "pr:1",
              outcomeKind: "pull_request",
              acceptedStatus: "accepted",
              threadId: "thread-o",
              externalRef: "https://github.com/org/repo/pull/1",
            },
            {
              outcomeId: "pr:2",
              outcomeKind: "pull_request",
              acceptedStatus: "accepted",
              threadId: "thread-o",
            },
            {
              outcomeId: "pr:3",
              outcomeKind: "pull_request",
              acceptedStatus: "accepted",
              threadId: "thread-o",
            },
            {
              outcomeId: "pr:4",
              outcomeKind: "pull_request",
              acceptedStatus: "rejected",
              threadId: "thread-o",
            },
          ],
        });
        assert.strictEqual(acceptedReport.totalOutcomes, 4);
        assert.strictEqual(acceptedReport.acceptedCount, 3);
        assert.strictEqual(acceptedReport.rejectedCount, 1);
        assert.strictEqual(acceptedReport.costPerAcceptedOutcomeUsd, "3.33333333");

        // Conflicting status for same outcomeId must fail
        const conflictExit = yield* engine
          .computeOutcomeReport({
            sessionIds: ["thread-o"],
            outcomes: [
              {
                outcomeId: "pr:1",
                outcomeKind: "pull_request",
                acceptedStatus: "accepted",
                threadId: "thread-o",
              },
              {
                outcomeId: "pr:1",
                outcomeKind: "pull_request",
                acceptedStatus: "rejected",
                threadId: "thread-o",
              },
            ],
          })
          .pipe(Effect.flip);
        assert.strictEqual(conflictExit.code, "conflicting_outcome");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "selects the latest append-only ledger revision at or before throughSequence without mutating frozen snapshots",
    () =>
      Effect.gen(function* () {
        const engine = yield* TelemetryCostEngine;

        // Initial response revision at seq 10: missing usage
        yield* insertCostRow({
          id: "cost:response:codex:resp-rev@10",
          threadId: "thread-rev",
          turnId: "turn-1",
          providerKind: "codex",
          modelId: "gpt-5",
          scopeKind: "response",
          key: "resp-rev",
          inputTokens: 0,
          outputTokens: 0,
          usageStatus: "missing",
          sequence: 10,
        });

        // Initial turn revision at seq 12: 1M output ($10.00)
        yield* insertCostRow({
          id: "cost:turn:thread-rev:turn-2@12",
          threadId: "thread-rev",
          turnId: "turn-2",
          providerKind: "codex",
          modelId: "gpt-5",
          scopeKind: "turn",
          key: "turn-2",
          inputTokens: 0,
          outputTokens: 1_000_000,
          usageStatus: "observed",
          sequence: 12,
        });

        // Later revisions after scope freeze at seq 15:
        // seq 20 upgrades resp-rev to observed (1M output = $10.00)
        yield* insertCostRow({
          id: "cost:response:codex:resp-rev@20",
          threadId: "thread-rev",
          turnId: "turn-1",
          providerKind: "codex",
          modelId: "gpt-5",
          scopeKind: "response",
          key: "resp-rev",
          inputTokens: 0,
          outputTokens: 1_000_000,
          usageStatus: "observed",
          sequence: 20,
        });
        // seq 22 updates turn-2 to 2M output ($20.00)
        yield* insertCostRow({
          id: "cost:turn:thread-rev:turn-2@22",
          threadId: "thread-rev",
          turnId: "turn-2",
          providerKind: "codex",
          modelId: "gpt-5",
          scopeKind: "turn",
          key: "turn-2",
          inputTokens: 0,
          outputTokens: 2_000_000,
          usageStatus: "observed",
          sequence: 22,
        });

        // Frozen query at throughSequence = 15 sees seq 10 (missing) + seq 12 ($10.00)
        const frozen = yield* engine.computeCost({
          sessionIds: ["thread-rev"],
          throughSequence: 15,
        });
        assert.strictEqual(frozen.totalUsd, "10.00000000");
        assert.strictEqual(frozen.coverage.totalRows, 2);
        assert.strictEqual(frozen.coverage.missingUsageCount, 1);
        assert.strictEqual(frozen.coverage.pricedCount, 1);

        // Unbounded query sees only the latest revisions: seq 20 ($10.00) + seq 22 ($20.00) = $30.00
        const latest = yield* engine.computeCost({
          sessionIds: ["thread-rev"],
        });
        assert.strictEqual(latest.totalUsd, "30.00000000");
        assert.strictEqual(latest.coverage.totalRows, 2);
        assert.strictEqual(latest.coverage.missingUsageCount, 0);
        assert.strictEqual(latest.coverage.pricedCount, 2);
      }).pipe(Effect.provide(makeTestLayer())),
  );
});
