import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  NodeId,
  ProviderDriverKind,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@harpia/contracts";
import * as NodeSqliteClient from "@harpia/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventStoreV2 from "../orchestration-v2/EventStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { TelemetryCostEngine } from "./TelemetryCostEngine.ts";
import type { TelemetryPricingCatalog } from "./TelemetryPricing.ts";
import { TelemetryProjector } from "./TelemetryProjector.ts";
import { TelemetryScopeService } from "./TelemetryScopeService.ts";
import { TelemetryScrubber } from "./TelemetryScrubber.ts";

let eventCounter = 0;
const nextEventId = () => EventId.make(`evt-scope-${++eventCounter}`);
const utc = (iso: string) => DateTime.makeUnsafe(iso);

const makeTurnUsageEvent = (input: {
  readonly threadId: ThreadId;
  readonly turnId: ProviderTurnId;
  readonly nativeTurnId: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly occurredAt: string;
}): OrchestrationV2DomainEvent => ({
  id: nextEventId(),
  threadId: input.threadId,
  driver: ProviderDriverKind.make("codex"),
  occurredAt: utc(input.occurredAt),
  type: "provider-turn.updated",
  payload: {
    id: input.turnId,
    providerThreadId: ProviderThreadId.make("pthread-scope"),
    nodeId: NodeId.make("node-scope"),
    runAttemptId: null,
    nativeTurnRef: {
      driver: ProviderDriverKind.make("codex"),
      nativeId: input.nativeTurnId,
      strength: "strong",
    },
    ordinal: 1,
    status: "completed",
    startedAt: utc(input.occurredAt),
    completedAt: utc(input.occurredAt),
    model: input.model,
    turnTokenUsage: {
      usageScope: "main_agent",
      usageStatus: "complete",
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      models: [input.model],
      hasSubagents: false,
    },
  },
});

const makeTestLayer = () => {
  const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const migratedLayer = Layer.effectDiscard(runMigrations()).pipe(Layer.provideMerge(sqliteLayer));
  const eventStoreLayer = EventStoreV2.layer.pipe(Layer.provideMerge(migratedLayer));
  const baseLayer = Layer.mergeAll(
    eventStoreLayer,
    TelemetryScrubber.layerNoop,
    TelemetryCostEngine.layer.pipe(Layer.provideMerge(migratedLayer)),
  );
  const projectorLayer = TelemetryProjector.layerWithOptions({ autoStart: false }).pipe(
    Layer.provideMerge(baseLayer),
  );
  return TelemetryScopeService.layer.pipe(Layer.provideMerge(projectorLayer));
};

describe("TelemetryScopeService", () => {
  it.effect(
    "drains TelemetryProjector before freezing throughSequence, isolates post-watermark events, and locks frozen pricing catalog",
    () =>
      Effect.gen(function* () {
        const eventStore = yield* EventStoreV2.EventStoreV2;
        const projector = yield* TelemetryProjector;
        const scopeService = yield* TelemetryScopeService;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread-freeze-1");

        // Seed thread shell with a merged PR outcome
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode,
            interaction_mode, active_provider_thread_id, created_at, updated_at,
            archived_at, deleted_at, payload_json
          )
          VALUES (
            ${threadId}, 'proj-1', 'Freeze Test', 'codex', 'full-access',
            'default', NULL, '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z',
            NULL, NULL,
            ${JSON.stringify({
              pullRequests: [
                {
                  host: "github.com",
                  repository: "harpia/harpia",
                  number: 42,
                  url: "https://github.com/harpia/harpia/pull/42",
                  source: "created",
                  snapshot: { state: "merged" },
                },
              ],
            })}
          )
        `;

        // Append turn event WITHOUT calling projector.drain() manually
        const beforeEvents = yield* eventStore.append({
          events: [
            makeTurnUsageEvent({
              threadId,
              turnId: ProviderTurnId.make("turn-pre"),
              nativeTurnId: "resp-pre",
              model: "gpt-5.4",
              inputTokens: 1_000_000,
              outputTokens: 0,
              occurredAt: "2026-12-16T01:00:00.000Z",
            }),
          ],
        });
        const expectedWatermark = beforeEvents[0]!.sequence;

        // Projector has lag before createScope
        assert.strictEqual((yield* projector.status()).lag, expectedWatermark);

        // Custom frozen catalog with $10/1M input for gpt-5.4 (live catalog is $2.50/1M)
        const frozenCatalog: TelemetryPricingCatalog = {
          version: "custom-frozen-1",
          currency: "USD",
          entries: [
            {
              model: "gpt-5.4",
              provider: "openai",
              effectiveFrom: 0,
              effectiveTo: null,
              inputUsdPerMillion: "10.00",
              outputUsdPerMillion: "20.00",
              cacheReadUsdPerMillion: "1.00",
              cacheWriteUsdPerMillion: "10.00",
            },
          ],
        };

        const scope = yield* scopeService.createScope({
          name: "sprint-42.baseline",
          description: "Baseline before refactor",
          pricingCatalog: frozenCatalog,
        });

        // Projector must now be caught up to expectedWatermark
        assert.strictEqual(yield* projector.watermark(), expectedWatermark);
        assert.strictEqual(scope.throughSequence, expectedWatermark);
        assert.deepStrictEqual(scope.sessionIds, [threadId]);
        assert.strictEqual(scope.outcomes.length, 1);
        assert.strictEqual(scope.outcomes[0]?.outcomeId, "pr:github.com/harpia/harpia#42");
        assert.strictEqual(scope.outcomes[0]?.acceptedStatus, "accepted");
        assert.isNotNull(scope.outcomesHash);
        assert.match(scope.manifestSha256, /^[0-9a-f]{64}$/);

        const initialReport = yield* scopeService.getScopeReport(scope.name);
        assert.strictEqual(initialReport.report.cost.totalUsd, "10.00000000");
        assert.strictEqual(initialReport.report.costPerAcceptedOutcomeUsd, "10.00000000");

        // Append a post-watermark event and drain it into telemetry_cost_ledger
        yield* eventStore.append({
          events: [
            makeTurnUsageEvent({
              threadId,
              turnId: ProviderTurnId.make("turn-post"),
              nativeTurnId: "resp-post",
              model: "gpt-5.4",
              inputTokens: 5_000_000,
              outputTokens: 1_000_000,
              occurredAt: "2026-12-16T02:00:00.000Z",
            }),
          ],
        });
        yield* projector.drain();

        // Frozen scope report MUST remain byte-for-byte identical ($10.00, not $70.00)
        const afterPostEventReport = yield* scopeService.getScopeReport(scope.id);
        assert.strictEqual(afterPostEventReport.report.cost.totalUsd, "10.00000000");
        assert.strictEqual(
          afterPostEventReport.report.cost.pricingCatalogVersion,
          "custom-frozen-1",
        );
        assert.strictEqual(afterPostEventReport.report.costPerAcceptedOutcomeUsd, "10.00000000");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("validates scope names, rejects duplicates, and supports cursor pagination", () =>
    Effect.gen(function* () {
      const scopeService = yield* TelemetryScopeService;

      const invalidErr = yield* scopeService
        .createScope({ name: "bad name with spaces!" })
        .pipe(Effect.flip);
      assert.strictEqual(invalidErr.code, "invalid_name");

      yield* scopeService.createScope({ name: "scope-alpha", sessionIds: ["t-1"] });
      yield* scopeService.createScope({ name: "scope-beta", sessionIds: ["t-2"] });
      yield* scopeService.createScope({ name: "scope-gamma", sessionIds: ["t-3"] });

      const dupErr = yield* scopeService
        .createScope({ name: "scope-alpha", sessionIds: ["t-1"] })
        .pipe(Effect.flip);
      assert.strictEqual(dupErr.code, "duplicate_name");

      const page1 = yield* scopeService.listScopes({ limit: 2 });
      assert.deepStrictEqual(
        page1.scopes.map((s) => s.name),
        ["scope-alpha", "scope-beta"],
      );
      assert.strictEqual(page1.nextCursor, "scope-beta");

      const page2 = yield* scopeService.listScopes({ afterName: page1.nextCursor!, limit: 2 });
      assert.deepStrictEqual(
        page2.scopes.map((s) => s.name),
        ["scope-gamma"],
      );
      assert.isNull(page2.nextCursor);
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "clamps caller-supplied throughSequence to drainedSequence so future events cannot alter frozen scope",
    () =>
      Effect.gen(function* () {
        const eventStore = yield* EventStoreV2.EventStoreV2;
        const projector = yield* TelemetryProjector;
        const scopeService = yield* TelemetryScopeService;
        const threadId = ThreadId.make("thread-clamp-1");

        const first = yield* eventStore.append({
          events: [
            makeTurnUsageEvent({
              threadId,
              turnId: ProviderTurnId.make("turn-clamp-pre"),
              nativeTurnId: "resp-clamp-pre",
              model: "gpt-5.4",
              inputTokens: 1_000_000,
              outputTokens: 0,
              occurredAt: "2026-12-16T01:00:00.000Z",
            }),
          ],
        });
        const headAtFreeze = first[0]!.sequence;

        const scope = yield* scopeService.createScope({
          name: "clamped-scope",
          sessionIds: [threadId],
          throughSequence: headAtFreeze + 500,
          collectThreadOutcomes: false,
        });

        assert.strictEqual(scope.throughSequence, headAtFreeze);

        const beforeReport = yield* scopeService.getScopeReport(scope.id);

        yield* eventStore.append({
          events: [
            makeTurnUsageEvent({
              threadId,
              turnId: ProviderTurnId.make("turn-clamp-post"),
              nativeTurnId: "resp-clamp-post",
              model: "gpt-5.4",
              inputTokens: 9_000_000,
              outputTokens: 0,
              occurredAt: "2026-12-16T02:00:00.000Z",
            }),
          ],
        });
        yield* projector.drain();

        const afterReport = yield* scopeService.getScopeReport(scope.id);
        assert.strictEqual(
          afterReport.report.cost.totalNanoUsd,
          beforeReport.report.cost.totalNanoUsd,
        );
      }).pipe(Effect.provide(makeTestLayer())),
  );
});
