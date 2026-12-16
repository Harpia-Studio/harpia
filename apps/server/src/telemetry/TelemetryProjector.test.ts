import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  NodeId,
  ProviderDriverKind,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
} from "@harpia/contracts";
import * as NodeSqliteClient from "@harpia/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventStoreV2 from "../orchestration-v2/EventStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import {
  STAGE_INPUT_PRIORITY,
  TELEMETRY_PROJECTION_NAME,
  TelemetryProjector,
  type TelemetryProjectorOptions,
  type TelemetryStageRef,
} from "./TelemetryProjector.ts";
import { TelemetryScrubber } from "./TelemetryScrubber.ts";
import type { ScrubTarget } from "../vault/VaultScrubber.ts";

let eventCounter = 0;
const nextEventId = () => EventId.make(`evt-tp-${++eventCounter}`);
const utc = (iso: string) => DateTime.makeUnsafe(iso);

const makeCommandEvent = (input: {
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly status: "pending" | "running" | "waiting" | "completed" | "failed";
  readonly command: string;
  readonly output?: string;
  readonly exitCode?: number;
  readonly startedAt?: string | null;
  readonly completedAt?: string | null;
  readonly occurredAt: string;
  readonly runId?: RunId;
  readonly turnId?: ProviderTurnId;
}): OrchestrationV2DomainEvent => ({
  id: nextEventId(),
  threadId: input.threadId,
  ...(input.runId === undefined ? {} : { runId: input.runId }),
  driver: ProviderDriverKind.make("codex"),
  occurredAt: utc(input.occurredAt),
  type: "turn-item.updated",
  payload: {
    id: input.itemId,
    threadId: input.threadId,
    runId: input.runId ?? null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: input.turnId ?? null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: input.status,
    title: null,
    startedAt: input.startedAt ? utc(input.startedAt) : null,
    completedAt: input.completedAt ? utc(input.completedAt) : null,
    updatedAt: utc(input.occurredAt),
    type: "command_execution",
    input: input.command,
    ...(input.output === undefined ? {} : { output: input.output }),
    ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
  },
});

const makeApprovalEvent = (input: {
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly parentItemId: TurnItemId;
  readonly occurredAt: string;
}): OrchestrationV2DomainEvent => ({
  id: nextEventId(),
  threadId: input.threadId,
  driver: ProviderDriverKind.make("codex"),
  occurredAt: utc(input.occurredAt),
  type: "turn-item.updated",
  payload: {
    id: input.itemId,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: input.parentItemId,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: utc(input.occurredAt),
    completedAt: utc(input.occurredAt),
    updatedAt: utc(input.occurredAt),
    type: "approval_request",
    requestId: RuntimeRequestId.make("req-approval-1"),
    requestKind: "command",
  },
});

const makeProviderTurnEvent = (input: {
  readonly threadId: ThreadId;
  readonly turnId: ProviderTurnId;
  readonly nativeTurnId?: string | null;
  readonly driver?: "codex" | "claude";
  readonly model?: string;
  readonly status?: "running" | "completed" | "failed";
  readonly occurredAt: string;
  readonly turnTokenUsage?: {
    readonly usageStatus: "complete" | "partial" | "unavailable";
    readonly inputTokens?: number;
    readonly cachedInputTokens?: number;
    readonly cacheCreationTokens?: number;
    readonly outputTokens?: number;
    readonly reasoningTokens?: number;
    readonly models?: ReadonlyArray<string>;
    readonly localCommand?: boolean;
  };
}): OrchestrationV2DomainEvent => ({
  id: nextEventId(),
  threadId: input.threadId,
  driver: ProviderDriverKind.make(input.driver ?? "codex"),
  occurredAt: utc(input.occurredAt),
  type: "provider-turn.updated",
  payload: {
    id: input.turnId,
    providerThreadId: ProviderThreadId.make("pthread-1"),
    nodeId: NodeId.make("node-1"),
    runAttemptId: null,
    nativeTurnRef:
      input.nativeTurnId === undefined || input.nativeTurnId === null
        ? null
        : {
            driver: ProviderDriverKind.make(input.driver ?? "codex"),
            nativeId: input.nativeTurnId,
            strength: "strong",
          },
    ordinal: 1,
    status: input.status ?? "completed",
    startedAt: utc(input.occurredAt),
    completedAt: input.status === "running" ? null : utc(input.occurredAt),
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.turnTokenUsage === undefined
      ? {}
      : {
          turnTokenUsage:
            input.turnTokenUsage.usageStatus === "complete"
              ? {
                  usageScope: "main_agent" as const,
                  usageStatus: "complete" as const,
                  inputTokens: input.turnTokenUsage.inputTokens ?? 0,
                  outputTokens: input.turnTokenUsage.outputTokens ?? 0,
                  ...(input.turnTokenUsage.cachedInputTokens === undefined
                    ? {}
                    : { cachedInputTokens: input.turnTokenUsage.cachedInputTokens }),
                  ...(input.turnTokenUsage.cacheCreationTokens === undefined
                    ? {}
                    : { cacheCreationTokens: input.turnTokenUsage.cacheCreationTokens }),
                  ...(input.turnTokenUsage.reasoningTokens === undefined
                    ? {}
                    : { reasoningTokens: input.turnTokenUsage.reasoningTokens }),
                  ...(input.turnTokenUsage.models === undefined
                    ? {}
                    : { models: [...input.turnTokenUsage.models] }),
                  ...(input.turnTokenUsage.localCommand === undefined
                    ? {}
                    : { localCommand: input.turnTokenUsage.localCommand }),
                  hasSubagents: false,
                }
              : {
                  usageScope: "main_agent" as const,
                  usageStatus: input.turnTokenUsage.usageStatus,
                  ...(input.turnTokenUsage.inputTokens === undefined
                    ? {}
                    : { inputTokens: input.turnTokenUsage.inputTokens }),
                  ...(input.turnTokenUsage.outputTokens === undefined
                    ? {}
                    : { outputTokens: input.turnTokenUsage.outputTokens }),
                  ...(input.turnTokenUsage.cachedInputTokens === undefined
                    ? {}
                    : { cachedInputTokens: input.turnTokenUsage.cachedInputTokens }),
                  ...(input.turnTokenUsage.cacheCreationTokens === undefined
                    ? {}
                    : { cacheCreationTokens: input.turnTokenUsage.cacheCreationTokens }),
                  ...(input.turnTokenUsage.reasoningTokens === undefined
                    ? {}
                    : { reasoningTokens: input.turnTokenUsage.reasoningTokens }),
                  ...(input.turnTokenUsage.models === undefined
                    ? {}
                    : { models: [...input.turnTokenUsage.models] }),
                  ...(input.turnTokenUsage.localCommand === undefined
                    ? {}
                    : { localCommand: input.turnTokenUsage.localCommand }),
                  hasSubagents: false,
                },
        }),
  },
});

const makeBaseLayer = (scrubTargets: ReadonlyArray<ScrubTarget> = []) => {
  const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const migratedLayer = Layer.effectDiscard(runMigrations()).pipe(Layer.provideMerge(sqliteLayer));
  const eventStoreLayer = EventStoreV2.layer.pipe(Layer.provideMerge(migratedLayer));
  return Layer.merge(eventStoreLayer, TelemetryScrubber.layerTest(scrubTargets));
};

const withProjector = <A, E, R>(
  effect: Effect.Effect<A, E, R | TelemetryProjector>,
  options: TelemetryProjectorOptions = { autoStart: false },
) => effect.pipe(Effect.provide(TelemetryProjector.layerWithOptions(options)));

describe("TelemetryProjector", () => {
  it.effect(
    "initializes watermark to MAX(sequence) on first boot without projecting pre-boot history",
    () =>
      Effect.gen(function* () {
        const eventStore = yield* EventStoreV2.EventStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread-boot");

        const appended = yield* eventStore.append({
          events: [
            makeCommandEvent({
              threadId,
              itemId: TurnItemId.make("item-pre-1"),
              status: "completed",
              command: "echo pre-boot-1",
              occurredAt: "2026-12-16T00:00:01.000Z",
            }),
            makeCommandEvent({
              threadId,
              itemId: TurnItemId.make("item-pre-2"),
              status: "completed",
              command: "echo pre-boot-2",
              occurredAt: "2026-12-16T00:00:02.000Z",
            }),
          ],
        });
        const maxSeq = appended[appended.length - 1]!.sequence;

        yield* withProjector(
          Effect.gen(function* () {
            const projector = yield* TelemetryProjector;
            const wm = yield* projector.watermark();
            const st = yield* projector.status();

            assert.strictEqual(wm, maxSeq);
            assert.strictEqual(st.watermark, maxSeq);
            assert.strictEqual(st.headSequence, maxSeq);
            assert.strictEqual(st.lag, 0);
            assert.isFalse(st.running);

            const metaRows = yield* sql<{ readonly last_sequence: number }>`
              SELECT last_sequence FROM orchestration_v2_projection_metadata
              WHERE projection_name = ${TELEMETRY_PROJECTION_NAME}
            `;
            assert.strictEqual(metaRows[0]?.last_sequence, maxSeq);

            const actionRows = yield* sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count FROM telemetry_actions
            `;
            assert.strictEqual(actionRows[0]?.count, 0);
          }),
        );
      }).pipe(Effect.provide(makeBaseLayer())),
  );

  it.effect(
    "correlates proposal -> start -> update -> approval -> result stages with canonical input priority and preserves null exit_code/duration_ms",
    () =>
      Effect.gen(function* () {
        const eventStore = yield* EventStoreV2.EventStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread-stages");
        const itemId = TurnItemId.make("item-cmd-1");
        const unknownExitItemId = TurnItemId.make("item-cmd-unknown");

        yield* withProjector(
          Effect.gen(function* () {
            const projector = yield* TelemetryProjector;

            yield* eventStore.append({
              events: [
                makeCommandEvent({
                  threadId,
                  itemId,
                  status: "pending",
                  command: "proposed-command --draft",
                  occurredAt: "2026-12-16T01:00:00.000Z",
                }),
                makeCommandEvent({
                  threadId,
                  itemId,
                  status: "running",
                  command: "canonical-start-command --real",
                  startedAt: "2026-12-16T01:00:01.000Z",
                  occurredAt: "2026-12-16T01:00:01.000Z",
                }),
                makeCommandEvent({
                  threadId,
                  itemId,
                  status: "running",
                  command: "update-command-lower-priority",
                  output: "partial stdout",
                  startedAt: "2026-12-16T01:00:01.000Z",
                  occurredAt: "2026-12-16T01:00:02.000Z",
                }),
                makeApprovalEvent({
                  threadId,
                  itemId: TurnItemId.make("item-approval-1"),
                  parentItemId: itemId,
                  occurredAt: "2026-12-16T01:00:02.500Z",
                }),
                makeCommandEvent({
                  threadId,
                  itemId,
                  status: "completed",
                  command: "result-echo-lower-priority",
                  output: "final stdout ok",
                  exitCode: 0,
                  startedAt: "2026-12-16T01:00:01.000Z",
                  completedAt: "2026-12-16T01:00:03.250Z",
                  occurredAt: "2026-12-16T01:00:03.250Z",
                }),
                // Second command with unknown exitCode and missing startedAt -> must remain NULL
                makeCommandEvent({
                  threadId,
                  itemId: unknownExitItemId,
                  status: "completed",
                  command: "unknown-exit-and-duration",
                  output: "done without exit code",
                  startedAt: null,
                  completedAt: "2026-12-16T01:00:04.000Z",
                  occurredAt: "2026-12-16T01:00:04.000Z",
                }),
              ],
            });

            yield* projector.drain();

            const [correlated] = yield* sql<{
              readonly id: string;
              readonly tool_name: string;
              readonly status: string;
              readonly input_priority: number;
              readonly scrubbed_input: string | null;
              readonly scrubbed_output: string | null;
              readonly exit_code: number | null;
              readonly duration_ms: number | null;
              readonly stage_refs_json: string;
            }>`
              SELECT
                id, tool_name, status, input_priority, scrubbed_input, scrubbed_output,
                exit_code, duration_ms, stage_refs_json
              FROM telemetry_actions
              WHERE id = ${itemId}
            `;

            assert.isDefined(correlated);
            assert.strictEqual(correlated?.tool_name, "command_execution");
            assert.strictEqual(correlated?.status, "completed");
            assert.strictEqual(correlated?.input_priority, STAGE_INPUT_PRIORITY.start);
            assert.strictEqual(correlated?.scrubbed_input, "canonical-start-command --real");
            assert.strictEqual(correlated?.scrubbed_output, "final stdout ok");
            assert.strictEqual(correlated?.exit_code, 0);
            assert.strictEqual(correlated?.duration_ms, 2250);

            const stageRefs = JSON.parse(correlated!.stage_refs_json) as Array<TelemetryStageRef>;
            assert.deepStrictEqual(
              stageRefs.map((ref) => ref.stage),
              ["proposal", "start", "update", "approval", "result"],
            );

            const [unknownRow] = yield* sql<{
              readonly exit_code: number | null;
              readonly duration_ms: number | null;
              readonly input_priority: number;
            }>`
              SELECT exit_code, duration_ms, input_priority
              FROM telemetry_actions
              WHERE id = ${unknownExitItemId}
            `;
            assert.isDefined(unknownRow);
            assert.isNull(unknownRow?.exit_code);
            assert.isNull(unknownRow?.duration_ms);
            assert.strictEqual(unknownRow?.input_priority, STAGE_INPUT_PRIORITY.result);
          }),
        );
      }).pipe(Effect.provide(makeBaseLayer())),
  );

  it.effect(
    "scrubs vault secrets and tokens on write so neither telemetry_actions nor FTS5 stores them",
    () =>
      Effect.gen(function* () {
        const eventStore = yield* EventStoreV2.EventStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread-scrub");
        const vaultSecret = "super-vault-secret-98765";
        const bearerSecret = "opaqueBearerSecretToken12345";

        yield* withProjector(
          Effect.gen(function* () {
            const projector = yield* TelemetryProjector;

            yield* eventStore.append({
              events: [
                makeCommandEvent({
                  threadId,
                  itemId: TurnItemId.make("item-secret-1"),
                  status: "completed",
                  command: `curl -H "Authorization: Bearer ${bearerSecret}" https://api.example.com?k=${vaultSecret}`,
                  output: `response leaked ${vaultSecret} and sk_live_112233445566778899`,
                  occurredAt: "2026-12-16T02:00:00.000Z",
                }),
              ],
            });

            yield* projector.drain();

            const [row] = yield* sql<{
              readonly scrubbed_input: string | null;
              readonly scrubbed_output: string | null;
            }>`
              SELECT scrubbed_input, scrubbed_output
              FROM telemetry_actions
              WHERE id = 'item-secret-1'
            `;
            assert.isDefined(row);
            assert.isFalse(row!.scrubbed_input!.includes(vaultSecret));
            assert.isFalse(row!.scrubbed_input!.includes(bearerSecret));
            assert.isTrue(row!.scrubbed_input!.includes("[REDACTED:API_KEY]"));
            assert.isTrue(row!.scrubbed_input!.includes("[REDACTED:bearer]"));

            assert.isFalse(row!.scrubbed_output!.includes(vaultSecret));
            assert.isFalse(row!.scrubbed_output!.includes("sk_live_112233445566778899"));
            assert.isTrue(row!.scrubbed_output!.includes("[REDACTED:API_KEY]"));
            assert.isTrue(row!.scrubbed_output!.includes("[REDACTED:token]"));

            // Verify FTS5 index matches safe text but never matches the secret.
            const ftsTable = yield* sql<{ readonly name: string }>`
              SELECT name FROM sqlite_master WHERE name = 'telemetry_action_search'
            `;
            if (ftsTable.length > 0) {
              const secretHits = yield* sql<{ readonly rowid: number }>`
                SELECT rowid FROM telemetry_action_search
                WHERE telemetry_action_search MATCH ${`"${vaultSecret}"`}
              `;
              assert.strictEqual(secretHits.length, 0);

              const safeHits = yield* sql<{ readonly rowid: number }>`
                SELECT rowid FROM telemetry_action_search
                WHERE telemetry_action_search MATCH '"api.example.com"'
              `;
              assert.strictEqual(safeHits.length, 1);
            }
          }),
        );
      }).pipe(
        Effect.provide(makeBaseLayer([{ name: "API_KEY", value: "super-vault-secret-98765" }])),
      ),
  );

  it.effect(
    "projects provider-turn.updated disjoint token usage and flags conflicting duplicate response keys",
    () =>
      Effect.gen(function* () {
        const eventStore = yield* EventStoreV2.EventStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread-cost");

        yield* withProjector(
          Effect.gen(function* () {
            const projector = yield* TelemetryProjector;

            yield* eventStore.append({
              events: [
                // 1. Response-scoped turn with cache + reasoning subsets
                makeProviderTurnEvent({
                  threadId,
                  turnId: ProviderTurnId.make("turn-resp-1"),
                  nativeTurnId: "resp-abc-1",
                  driver: "claude",
                  model: "claude-sonnet-4-6",
                  occurredAt: "2026-12-16T03:00:00.000Z",
                  turnTokenUsage: {
                    usageStatus: "complete",
                    inputTokens: 1000,
                    cachedInputTokens: 300,
                    cacheCreationTokens: 100,
                    outputTokens: 500,
                    reasoningTokens: 200,
                    models: ["claude-sonnet-4-6"],
                  },
                }),
                // 2. Duplicate response key with conflicting token counts -> sets conflict_flag = 1
                makeProviderTurnEvent({
                  threadId,
                  turnId: ProviderTurnId.make("turn-resp-1-dup"),
                  nativeTurnId: "resp-abc-1",
                  driver: "claude",
                  model: "claude-sonnet-4-6",
                  occurredAt: "2026-12-16T03:00:01.000Z",
                  turnTokenUsage: {
                    usageStatus: "complete",
                    inputTokens: 1500,
                    cachedInputTokens: 300,
                    cacheCreationTokens: 100,
                    outputTokens: 500,
                    reasoningTokens: 200,
                    models: ["claude-sonnet-4-6"],
                  },
                }),
                // 3. Turn-scoped zero_untrusted turn
                makeProviderTurnEvent({
                  threadId,
                  turnId: ProviderTurnId.make("turn-zero-1"),
                  nativeTurnId: null,
                  driver: "codex",
                  model: "gpt-5.4",
                  occurredAt: "2026-12-16T03:00:02.000Z",
                  turnTokenUsage: {
                    usageStatus: "complete",
                    inputTokens: 0,
                    outputTokens: 0,
                  },
                }),
                // 4. Turn-scoped unavailable -> missing
                makeProviderTurnEvent({
                  threadId,
                  turnId: ProviderTurnId.make("turn-missing-1"),
                  nativeTurnId: null,
                  driver: "codex",
                  model: "gpt-5.4",
                  occurredAt: "2026-12-16T03:00:03.000Z",
                  turnTokenUsage: {
                    usageStatus: "unavailable",
                  },
                }),
              ],
            });

            yield* projector.drain();

            const rows = yield* sql<{
              readonly scope_kind: string;
              readonly response_or_turn_key: string;
              readonly input_tokens: number;
              readonly cached_input_tokens: number;
              readonly cache_creation_tokens: number;
              readonly output_tokens: number;
              readonly reasoning_tokens: number;
              readonly usage_status: string;
              readonly conflict_flag: number;
            }>`
              SELECT
                scope_kind, response_or_turn_key, input_tokens, cached_input_tokens,
                cache_creation_tokens, output_tokens, reasoning_tokens, usage_status, conflict_flag
              FROM telemetry_cost_ledger
              ORDER BY sequence ASC
            `;

            assert.strictEqual(rows.length, 4);

            const respRows = rows.filter((r) => r.response_or_turn_key === "resp-abc-1");
            assert.strictEqual(respRows.length, 2);
            const initialRespRow = respRows[0];
            const latestRespRow = respRows[1];
            assert.strictEqual(initialRespRow?.conflict_flag, 0);
            assert.strictEqual(latestRespRow?.scope_kind, "response");
            assert.strictEqual(latestRespRow?.input_tokens, 600);
            assert.strictEqual(latestRespRow?.cached_input_tokens, 300);
            assert.strictEqual(latestRespRow?.cache_creation_tokens, 100);
            assert.strictEqual(latestRespRow?.output_tokens, 300);
            assert.strictEqual(latestRespRow?.reasoning_tokens, 200);
            assert.strictEqual(latestRespRow?.usage_status, "observed");
            assert.strictEqual(latestRespRow?.conflict_flag, 1);

            const zeroRow = rows.find((r) => r.response_or_turn_key === "turn-zero-1");
            assert.strictEqual(zeroRow?.scope_kind, "turn");
            assert.strictEqual(zeroRow?.usage_status, "zero_untrusted");

            const missingRow = rows.find((r) => r.response_or_turn_key === "turn-missing-1");
            assert.strictEqual(missingRow?.scope_kind, "turn");
            assert.strictEqual(missingRow?.usage_status, "missing");
          }),
        );
      }).pipe(Effect.provide(makeBaseLayer())),
  );

  it.effect("drain() catches up monotonically to targetSequence and head", () =>
    Effect.gen(function* () {
      const eventStore = yield* EventStoreV2.EventStoreV2;
      const threadId = ThreadId.make("thread-drain");

      yield* withProjector(
        Effect.gen(function* () {
          const projector = yield* TelemetryProjector;

          const appended = yield* eventStore.append({
            events: [
              makeCommandEvent({
                threadId,
                itemId: TurnItemId.make("item-drain-1"),
                status: "completed",
                command: "echo 1",
                occurredAt: "2026-12-16T04:00:01.000Z",
              }),
              makeCommandEvent({
                threadId,
                itemId: TurnItemId.make("item-drain-2"),
                status: "completed",
                command: "echo 2",
                occurredAt: "2026-12-16T04:00:02.000Z",
              }),
              makeCommandEvent({
                threadId,
                itemId: TurnItemId.make("item-drain-3"),
                status: "completed",
                command: "echo 3",
                occurredAt: "2026-12-16T04:00:03.000Z",
              }),
            ],
          });

          const firstSeq = appended[0]!.sequence;
          const lastSeq = appended[appended.length - 1]!.sequence;

          const beforeStatus = yield* projector.status();
          assert.strictEqual(beforeStatus.watermark, 0);
          assert.strictEqual(beforeStatus.headSequence, lastSeq);
          assert.strictEqual(beforeStatus.lag, lastSeq);

          const partialWm = yield* projector.drain(firstSeq);
          assert.strictEqual(partialWm, firstSeq);

          const fullWm = yield* projector.drain();
          assert.strictEqual(fullWm, lastSeq);

          const afterStatus = yield* projector.status();
          assert.strictEqual(afterStatus.watermark, lastSeq);
          assert.strictEqual(afterStatus.lag, 0);
        }),
        { autoStart: false, batchSize: 2 },
      );
    }).pipe(Effect.provide(makeBaseLayer())),
  );

  it.effect("backfill() idempotently projects pre-watermark history without duplicating rows", () =>
    Effect.gen(function* () {
      const eventStore = yield* EventStoreV2.EventStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-backfill");
      const itemId = TurnItemId.make("item-hist-1");

      // Insert events BEFORE projector boots so first-boot watermark skips them.
      const preEvents = yield* eventStore.append({
        events: [
          makeCommandEvent({
            threadId,
            itemId,
            status: "pending",
            command: "hist-proposal",
            occurredAt: "2026-12-16T05:00:00.000Z",
          }),
          makeCommandEvent({
            threadId,
            itemId,
            status: "running",
            command: "hist-start",
            startedAt: "2026-12-16T05:00:01.000Z",
            occurredAt: "2026-12-16T05:00:01.000Z",
          }),
          makeCommandEvent({
            threadId,
            itemId,
            status: "completed",
            command: "hist-result",
            output: "hist-output",
            exitCode: 0,
            startedAt: "2026-12-16T05:00:01.000Z",
            completedAt: "2026-12-16T05:00:02.000Z",
            occurredAt: "2026-12-16T05:00:02.000Z",
          }),
          makeProviderTurnEvent({
            threadId,
            turnId: ProviderTurnId.make("turn-hist-1"),
            nativeTurnId: "resp-hist-1",
            driver: "codex",
            model: "gpt-5.4",
            occurredAt: "2026-12-16T05:00:03.000Z",
            turnTokenUsage: {
              usageStatus: "complete",
              inputTokens: 400,
              outputTokens: 100,
            },
          }),
        ],
      });
      const headSeq = preEvents[preEvents.length - 1]!.sequence;

      yield* withProjector(
        Effect.gen(function* () {
          const projector = yield* TelemetryProjector;

          // Watermark initialized at head; tables are still empty.
          assert.strictEqual(yield* projector.watermark(), headSeq);

          const firstPass = yield* projector.backfill({ batchSize: 2 });
          assert.strictEqual(firstPass.processedEvents, 4);
          assert.strictEqual(firstPass.watermark, headSeq);

          // Second backfill pass must be completely idempotent.
          const secondPass = yield* projector.backfill({ batchSize: 2 });
          assert.strictEqual(secondPass.processedEvents, 4);
          assert.strictEqual(secondPass.watermark, headSeq);

          const actions = yield* sql<{
            readonly id: string;
            readonly scrubbed_input: string | null;
            readonly status: string;
            readonly stage_refs_json: string;
          }>`
            SELECT id, scrubbed_input, status, stage_refs_json
            FROM telemetry_actions
          `;
          assert.strictEqual(actions.length, 1);
          assert.strictEqual(actions[0]?.scrubbed_input, "hist-start");
          assert.strictEqual(actions[0]?.status, "completed");
          const refs = JSON.parse(actions[0]!.stage_refs_json) as Array<TelemetryStageRef>;
          assert.strictEqual(refs.length, 3);

          const costs = yield* sql<{
            readonly response_or_turn_key: string;
            readonly conflict_flag: number;
          }>`
            SELECT response_or_turn_key, conflict_flag
            FROM telemetry_cost_ledger
          `;
          assert.strictEqual(costs.length, 1);
          assert.strictEqual(costs[0]?.response_or_turn_key, "resp-hist-1");
          assert.strictEqual(costs[0]?.conflict_flag, 0);
        }),
      );
    }).pipe(Effect.provide(makeBaseLayer())),
  );

  it.effect(
    "stores cost ledger revisions append-only so frozen throughSequence snapshots remain immutable and backfill cannot overwrite newer state",
    () =>
      Effect.gen(function* () {
        const eventStore = yield* EventStoreV2.EventStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread-seq-preserve");

        yield* withProjector(
          Effect.gen(function* () {
            const projector = yield* TelemetryProjector;

            const initial = yield* eventStore.append({
              events: [
                makeProviderTurnEvent({
                  threadId,
                  turnId: ProviderTurnId.make("turn-resp-upgrade"),
                  nativeTurnId: "resp-upgrade-1",
                  driver: "codex",
                  model: "gpt-5.4",
                  occurredAt: "2026-12-16T05:00:00.000Z",
                  turnTokenUsage: {
                    usageStatus: "unavailable",
                  },
                }),
                makeProviderTurnEvent({
                  threadId,
                  turnId: ProviderTurnId.make("turn-fallback-update"),
                  nativeTurnId: null,
                  driver: "codex",
                  model: "gpt-5.4",
                  occurredAt: "2026-12-16T05:00:01.000Z",
                  turnTokenUsage: {
                    usageStatus: "complete",
                    inputTokens: 100,
                    outputTokens: 50,
                  },
                }),
              ],
            });
            const respSeq = initial[0]!.sequence;
            const turnSeq = initial[1]!.sequence;

            yield* projector.drain();

            // Later events append new revisions at higher sequences without mutating earlier rows.
            const later = yield* eventStore.append({
              events: [
                makeProviderTurnEvent({
                  threadId,
                  turnId: ProviderTurnId.make("turn-resp-upgrade"),
                  nativeTurnId: "resp-upgrade-1",
                  driver: "codex",
                  model: "gpt-5.4",
                  occurredAt: "2026-12-16T05:00:05.000Z",
                  turnTokenUsage: {
                    usageStatus: "complete",
                    inputTokens: 250,
                    outputTokens: 75,
                  },
                }),
                makeProviderTurnEvent({
                  threadId,
                  turnId: ProviderTurnId.make("turn-fallback-update"),
                  nativeTurnId: null,
                  driver: "codex",
                  model: "gpt-5.4",
                  occurredAt: "2026-12-16T05:00:06.000Z",
                  turnTokenUsage: {
                    usageStatus: "complete",
                    inputTokens: 400,
                    outputTokens: 120,
                  },
                }),
              ],
            });
            const respUpgradeSeq = later[0]!.sequence;
            const turnUpdateSeq = later[1]!.sequence;

            yield* projector.drain();
            // Re-running backfill must remain completely idempotent and preserve every revision.
            yield* projector.backfill();

            const rowsAtFreeze = yield* sql<{
              readonly response_or_turn_key: string;
              readonly sequence: number;
              readonly input_tokens: number;
              readonly usage_status: string;
            }>`
              SELECT response_or_turn_key, sequence, input_tokens, usage_status
              FROM telemetry_cost_ledger
              WHERE thread_id = ${threadId} AND sequence <= ${turnSeq}
              ORDER BY sequence ASC
            `;

            assert.strictEqual(rowsAtFreeze.length, 2);
            assert.strictEqual(rowsAtFreeze[0]?.response_or_turn_key, "resp-upgrade-1");
            assert.strictEqual(rowsAtFreeze[0]?.sequence, respSeq);
            assert.strictEqual(rowsAtFreeze[0]?.usage_status, "missing");
            assert.strictEqual(rowsAtFreeze[1]?.response_or_turn_key, "turn-fallback-update");
            assert.strictEqual(rowsAtFreeze[1]?.sequence, turnSeq);
            assert.strictEqual(rowsAtFreeze[1]?.input_tokens, 100);

            const allRows = yield* sql<{
              readonly response_or_turn_key: string;
              readonly sequence: number;
              readonly input_tokens: number;
              readonly usage_status: string;
            }>`
              SELECT response_or_turn_key, sequence, input_tokens, usage_status
              FROM telemetry_cost_ledger
              WHERE thread_id = ${threadId}
              ORDER BY sequence ASC
            `;

            assert.strictEqual(allRows.length, 4);
            assert.strictEqual(allRows[2]?.response_or_turn_key, "resp-upgrade-1");
            assert.strictEqual(allRows[2]?.sequence, respUpgradeSeq);
            assert.strictEqual(allRows[2]?.usage_status, "observed");
            assert.strictEqual(allRows[2]?.input_tokens, 250);
            assert.strictEqual(allRows[3]?.response_or_turn_key, "turn-fallback-update");
            assert.strictEqual(allRows[3]?.sequence, turnUpdateSeq);
            assert.strictEqual(allRows[3]?.input_tokens, 400);
          }),
        );
      }).pipe(Effect.provide(makeBaseLayer())),
  );
});
