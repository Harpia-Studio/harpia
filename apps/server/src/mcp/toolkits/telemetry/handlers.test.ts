// oxlint-disable effecttsgo/node-builtin-import -- Temporary directories and node:sqlite verification for telemetry MCP export tests.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@harpia/contracts";
import * as NodeSqliteClient from "@harpia/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, type Tool } from "effect/ai";

import * as EventStoreV2 from "../../../orchestration-v2/EventStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { runMigrations } from "../../../persistence/Migrations.ts";
import * as TelemetryCostEngine from "../../../telemetry/TelemetryCostEngine.ts";
import * as TelemetryExportService from "../../../telemetry/TelemetryExportService.ts";
import * as TelemetryProjector from "../../../telemetry/TelemetryProjector.ts";
import * as TelemetryQueryService from "../../../telemetry/TelemetryQueryService.ts";
import * as TelemetryScopeService from "../../../telemetry/TelemetryScopeService.ts";
import * as TelemetryScrubber from "../../../telemetry/TelemetryScrubber.ts";
import type { ScrubTarget } from "../../../vault/VaultScrubber.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as TelemetryHandlers from "./handlers.ts";
import { TelemetryToolkit } from "./tools.ts";

const projectId = ProjectId.make("proj:telemetry-mcp");
const threadId = ThreadId.make("thread:telemetry-mcp");

const threadScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:telemetry-mcp"),
  requestNamespace: "provider-session:telemetry-mcp",
  thread: {
    threadId,
    providerSessionId: "provider-session:telemetry-mcp",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

const outsideClientScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:telemetry-mcp"),
  requestNamespace: "client:outside-telemetry-mcp",
  thread: undefined,
  client: {
    sessionId: "outside-session-1",
    label: "External MCP Client",
    access: "full-access",
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

const makeTelemetryTestLayer = (options?: {
  readonly scope?: McpInvocationContext.McpInvocationScope;
  readonly scrubTargets?: Array<ScrubTarget>;
  readonly runtimeMode?: "full-access" | "approval-required";
  readonly interactionMode?: "default" | "plan";
  readonly linked?: boolean;
}) => {
  const scope = options?.scope ?? threadScope;
  const scrubTargets = options?.scrubTargets ?? [];

  const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  const migratedLayer = Layer.effectDiscard(runMigrations()).pipe(Layer.provideMerge(sqliteLayer));
  const eventStoreLayer = EventStoreV2.layer.pipe(Layer.provideMerge(migratedLayer));
  const scrubberLayer = TelemetryScrubber.TelemetryScrubber.layerTest(scrubTargets);
  const costLayer = TelemetryCostEngine.layer.pipe(Layer.provideMerge(migratedLayer));
  const projectorLayer = TelemetryProjector.TelemetryProjector.layerWithOptions({
    autoStart: false,
  }).pipe(Layer.provideMerge(Layer.mergeAll(eventStoreLayer, scrubberLayer, costLayer)));
  const queryLayer = TelemetryQueryService.layer.pipe(Layer.provideMerge(projectorLayer));
  const scopeLayer = TelemetryScopeService.layer.pipe(Layer.provideMerge(projectorLayer));
  const exportLayer = TelemetryExportService.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(migratedLayer, scrubberLayer, scopeLayer)),
  );

  const shell = {
    ...McpToolAccessTestkit.liveThreadShell(threadId, {
      runtimeMode: options?.runtimeMode ?? "full-access",
      interactionMode: options?.interactionMode ?? "default",
    }),
    projectId,
    ...(options?.linked
      ? {
          linkOrigin: {
            sessionId: "linked-peer-session",
            label: "Linked Peer",
          },
        }
      : {}),
  };
  const threadStub = {
    getThreadShell: () => Effect.succeed(shell),
    getThreadRecords: () => Effect.succeed(McpToolAccessTestkit.idleThreadProjection(shell)),
  } as unknown as ThreadManagementService.ThreadManagementService["Service"];

  const deps = Layer.mergeAll(
    migratedLayer,
    queryLayer,
    costLayer,
    scopeLayer,
    exportLayer,
    Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
    Layer.succeed(ThreadManagementService.ThreadManagementService, threadStub),
  );

  return McpToolAccess.HandlersLayer.layer(TelemetryHandlers.layer).pipe(Layer.provideMerge(deps));
};

const seedTelemetryRows = Effect.fn("seedTelemetryRows")(function* (sql: SqlClient.SqlClient) {
  yield* sql`
    INSERT INTO telemetry_actions (
      id, thread_id, run_id, turn_id, provider_kind, tool_name, status,
      input_priority, scrubbed_input, scrubbed_output, exit_code, duration_ms,
      started_at, finished_at, start_sequence, end_sequence, stage_refs_json
    )
    VALUES
      (
        'act-1', ${threadId}, 'run-1', 'turn-1', 'codex', 'command_execution', 'completed',
        40, 'npm run build --filter alpha-widget', 'build ok for alpha-widget', 0, 120,
        1000, 1120, 1, 2, '[]'
      ),
      (
        'act-2', ${threadId}, 'run-1', 'turn-1', 'codex', 'file_search', 'failed',
        40, 'search missing-widget', 'error: file not found', 1, 45,
        1200, 1245, 3, 4, '[]'
      )
  `;

  yield* sql`
    INSERT INTO telemetry_cost_ledger (
      id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
      response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
      output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at
    )
    VALUES (
      'cost-1', ${threadId}, 'run-1', 'turn-1', 'codex', 'claude-sonnet-4-5', 'response',
      'resp-1', 10000, 0, 0, 2000, 0, 'ok', 0, 2, 1120
    )
  `;

  yield* sql`
    INSERT INTO orchestration_v2_projection_metadata (
      projection_name, schema_version, last_sequence, updated_at
    )
    VALUES ('telemetry-projections', 1, 4, '2026-12-16T00:00:00.000Z')
    ON CONFLICT(projection_name) DO UPDATE SET last_sequence = excluded.last_sequence
  `;
});

const collectSuccess = <Name extends keyof typeof TelemetryToolkit.tools, E, R>(
  _name: Name,
  effect: Effect.Effect<
    Stream.Stream<{ readonly isFailure: boolean; readonly result: unknown }, E, R>,
    E,
    R
  >,
): Effect.Effect<Tool.Success<(typeof TelemetryToolkit.tools)[Name]>, E, R> =>
  effect.pipe(
    Stream.unwrap,
    Stream.runCollect,
    Effect.map((items) => {
      const last = items.at(-1)!;
      assert.isFalse(last.isFailure);
      return last.result as Tool.Success<(typeof TelemetryToolkit.tools)[Name]>;
    }),
  );

const collectToolResult = <A, E, R>(
  effect: Effect.Effect<Stream.Stream<A, E, R>, E, R>,
): Effect.Effect<A, E, R> =>
  effect.pipe(
    Stream.unwrap,
    Stream.runCollect,
    Effect.map((items) => items.at(-1)!),
  );

describe("Telemetry MCP toolkit handlers", () => {
  it.effect("executes all 6 telemetry MCP tools cleanly against real telemetry services", () =>
    Effect.acquireUseRelease(
      Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "harpia-telemetry-mcp-")),
      ),
      (tempDir) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* seedTelemetryRows(sql);
          const toolkit = yield* TelemetryToolkit;

          const overview = yield* collectSuccess(
            "harpia_telemetry_overview",
            toolkit.handle("harpia_telemetry_overview", {}),
          );
          assert.strictEqual(overview.actionCounts.total, 2);
          assert.strictEqual(overview.actionCounts.completed, 1);
          assert.strictEqual(overview.actionCounts.failed, 1);
          assert.isTrue(BigInt(overview.cost.totalNanoUsd) > 0n);

          const searched = yield* collectSuccess(
            "harpia_telemetry_search_actions",
            toolkit.handle("harpia_telemetry_search_actions", {
              query: "alpha-widget",
              toolName: "command_execution",
              status: "completed",
              threadId,
            }),
          );
          assert.strictEqual(searched.items.length, 1);
          assert.strictEqual(searched.items[0]?.id, "act-1");

          const sessionRes = yield* collectSuccess(
            "harpia_telemetry_session",
            toolkit.handle("harpia_telemetry_session", { threadId }),
          );
          assert.strictEqual(sessionRes.mode, "session");
          assert.strictEqual(sessionRes.session?.actions.length, 2);

          const actionRes = yield* collectSuccess(
            "harpia_telemetry_session",
            toolkit.handle("harpia_telemetry_session", {
              actionId: "act-1",
              includeInput: true,
              includeOutput: true,
              outputLimitBytes: 128,
            }),
          );
          assert.strictEqual(actionRes.mode, "action");
          assert.strictEqual(actionRes.action?.id, "act-1");
          assert.strictEqual(actionRes.action?.output?.text, "build ok for alpha-widget");

          const costRes = yield* collectSuccess(
            "harpia_telemetry_cost",
            toolkit.handle("harpia_telemetry_cost", { groupBy: "model" }),
          );
          assert.strictEqual(costRes.cost.groups.length, 1);
          assert.strictEqual(costRes.cost.groups[0]?.key, "claude-sonnet-4-5");
          assert.isTrue(BigInt(costRes.cost.totalNanoUsd) > 0n);

          const createdScope = yield* collectSuccess(
            "harpia_telemetry_scopes",
            toolkit.handle("harpia_telemetry_scopes", {
              action: "create",
              name: "sprint-mcp-1",
              description: "MCP test scope",
              sessionIds: [threadId],
              throughSequence: 4,
              outcomes: [
                {
                  outcomeId: "pr:github.com/acme/app#42",
                  outcomeKind: "pull_request",
                  acceptedStatus: "accepted",
                  threadId,
                },
              ],
              collectThreadOutcomes: false,
            }),
          );
          assert.strictEqual(createdScope.action, "create");
          assert.strictEqual(createdScope.scope?.name, "sprint-mcp-1");

          const listedScopes = yield* collectSuccess(
            "harpia_telemetry_scopes",
            toolkit.handle("harpia_telemetry_scopes", {
              action: "list",
            }),
          );
          assert.strictEqual(listedScopes.scopes?.length, 1);

          const gotScope = yield* collectSuccess(
            "harpia_telemetry_scopes",
            toolkit.handle("harpia_telemetry_scopes", {
              action: "get",
              nameOrId: "sprint-mcp-1",
            }),
          );
          assert.strictEqual(gotScope.scope?.name, "sprint-mcp-1");

          const scopeReport = yield* collectSuccess(
            "harpia_telemetry_scopes",
            toolkit.handle("harpia_telemetry_scopes", {
              action: "report",
              nameOrId: "sprint-mcp-1",
              groupBy: "model",
            }),
          );
          assert.strictEqual(scopeReport.report?.acceptedCount, 1);
          assert.isNotNull(scopeReport.report?.costPerAcceptedOutcomeUsd);

          const costWithScope = yield* collectSuccess(
            "harpia_telemetry_cost",
            toolkit.handle("harpia_telemetry_cost", {
              scopeId: "sprint-mcp-1",
            }),
          );
          assert.strictEqual(costWithScope.outcomeReport?.acceptedCount, 1);

          const exportMeta = yield* collectSuccess(
            "harpia_telemetry_export",
            toolkit.handle("harpia_telemetry_export", {
              scopeNameOrId: "sprint-mcp-1",
            }),
          );
          assert.isNull(exportMeta.outputPath);
          assert.strictEqual(exportMeta.sha256.length, 64);
          assert.isTrue(exportMeta.byteLength > 0);
          assert.strictEqual(exportMeta.counts.actions, 2);

          const outputPath = NodePath.join(tempDir, "snapshot.atel");
          const exportFile = yield* collectSuccess(
            "harpia_telemetry_export",
            toolkit.handle("harpia_telemetry_export", {
              scopeNameOrId: "sprint-mcp-1",
              outputPath,
            }),
          );
          assert.strictEqual(exportFile.outputPath, outputPath);
          assert.strictEqual(exportFile.counts.actions, 2);
          const stat = yield* Effect.promise(() => NodeFSP.stat(outputPath));
          assert.strictEqual(stat.size, exportFile.byteLength);
        }).pipe(Effect.provide(makeTelemetryTestLayer())),
      (tempDir) => Effect.promise(() => NodeFSP.rm(tempDir, { recursive: true, force: true })),
    ),
  );

  it.effect(
    "hides all 6 telemetry tools from outside callers via hiddenFromOutsideClients and rejects outside calls",
    () =>
      Effect.gen(function* () {
        const tools = Object.values(TelemetryToolkit.tools);
        assert.strictEqual(tools.length, 6);
        for (const tool of tools) {
          assert.strictEqual(
            Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen),
            McpInvocationContext.hiddenFromOutsideClients,
          );
        }

        const visibleToOutside = yield* Effect.sync(() =>
          McpInvocationContext.hiddenFromOutsideClients(),
        ).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, outsideClientScope),
        );
        assert.strictEqual(visibleToOutside, false);

        const visibleToThread = yield* Effect.sync(() =>
          McpInvocationContext.hiddenFromOutsideClients(),
        ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, threadScope));
        assert.strictEqual(visibleToThread, true);

        const toolkit = yield* TelemetryToolkit;
        const rejected = yield* toolkit
          .handle("harpia_telemetry_overview", {})
          .pipe(collectToolResult);
        assert.isTrue(rejected.isFailure);
      }).pipe(Effect.provide(makeTelemetryTestLayer({ scope: outsideClientScope }))),
  );

  it.effect("refuses local file export for plan/approval-required callers and linked callers", () =>
    Effect.gen(function* () {
      const planRejected = yield* Effect.gen(function* () {
        const toolkit = yield* TelemetryToolkit;
        return yield* toolkit
          .handle("harpia_telemetry_export", {
            outputPath: "/tmp/should-not-write-plan.atel",
          })
          .pipe(collectToolResult);
      }).pipe(Effect.provide(makeTelemetryTestLayer({ interactionMode: "plan" })));
      assert.isTrue(planRejected.isFailure);

      const approvalRejected = yield* Effect.gen(function* () {
        const toolkit = yield* TelemetryToolkit;
        return yield* toolkit
          .handle("harpia_telemetry_export", {
            outputPath: "/tmp/should-not-write-approval.atel",
          })
          .pipe(collectToolResult);
      }).pipe(Effect.provide(makeTelemetryTestLayer({ runtimeMode: "approval-required" })));
      assert.isTrue(approvalRejected.isFailure);

      const linkedExportRejected = yield* Effect.gen(function* () {
        const toolkit = yield* TelemetryToolkit;
        return yield* toolkit
          .handle("harpia_telemetry_export", {
            outputPath: "/tmp/should-not-write-linked.atel",
          })
          .pipe(collectToolResult);
      }).pipe(Effect.provide(makeTelemetryTestLayer({ linked: true })));
      assert.isTrue(linkedExportRejected.isFailure);

      const linkedScopeCreateRejected = yield* Effect.gen(function* () {
        const toolkit = yield* TelemetryToolkit;
        return yield* toolkit
          .handle("harpia_telemetry_scopes", {
            action: "create",
            name: "linked-forbidden-scope",
          })
          .pipe(collectToolResult);
      }).pipe(Effect.provide(makeTelemetryTestLayer({ linked: true })));
      assert.isTrue(linkedScopeCreateRejected.isFailure);
    }),
  );

  it.effect(
    "re-scrubs newly added vault secrets at read time across search, session detail, and export",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "harpia-telemetry-scrub-")),
        ),
        (tempDir) => {
          const dynamicVaultTargets: Array<ScrubTarget> = [];
          const secretValue = "harpia-late-vault-secret-value";

          return Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`
              INSERT INTO telemetry_actions (
                id, thread_id, run_id, turn_id, provider_kind, tool_name, status,
                input_priority, scrubbed_input, scrubbed_output, exit_code, duration_ms,
                started_at, finished_at, start_sequence, end_sequence, stage_refs_json
              )
              VALUES (
                'act-secret', ${threadId}, 'run-s', 'turn-s', 'codex', 'command_execution', 'completed',
                40, ${`curl -H "Cookie: ${secretValue}"`}, ${`echoed ${secretValue}`}, 0, 20,
                2000, 2020, 1, 2, '[]'
              )
            `;

            const toolkit = yield* TelemetryToolkit;

            // Simulate adding a new secret to the Vault AFTER the telemetry row was already persisted.
            dynamicVaultTargets.push({ name: "LATE_VAULT_SECRET", value: secretValue });

            const searched = yield* collectSuccess(
              "harpia_telemetry_search_actions",
              toolkit.handle("harpia_telemetry_search_actions", {
                threadId,
              }),
            );
            const item = searched.items[0];
            assert.isFalse(item?.inputPreview?.includes(secretValue) ?? false);
            assert.isFalse(item?.outputPreview?.includes(secretValue) ?? false);
            assert.isTrue(item?.outputPreview?.includes("[REDACTED:LATE_VAULT_SECRET]") ?? false);

            const detail = yield* collectSuccess(
              "harpia_telemetry_session",
              toolkit.handle("harpia_telemetry_session", {
                actionId: "act-secret",
                includeInput: true,
                includeOutput: true,
              }),
            );
            assert.isFalse(detail.action?.input?.text.includes(secretValue) ?? false);
            assert.isFalse(detail.action?.output?.text.includes(secretValue) ?? false);
            assert.isTrue(
              detail.action?.output?.text.includes("[REDACTED:LATE_VAULT_SECRET]") ?? false,
            );

            const outputPath = NodePath.join(tempDir, "scrubbed.atel");
            yield* collectSuccess(
              "harpia_telemetry_export",
              toolkit.handle("harpia_telemetry_export", { outputPath }),
            );

            const db = new NodeSqlite.DatabaseSync(outputPath, { readOnly: true });
            try {
              const row = db
                .prepare(
                  "SELECT scrubbed_input, scrubbed_output FROM telemetry_actions WHERE id = ?",
                )
                .get("act-secret") as {
                readonly scrubbed_input: string | null;
                readonly scrubbed_output: string | null;
              };
              assert.isFalse(row.scrubbed_input?.includes(secretValue) ?? false);
              assert.isFalse(row.scrubbed_output?.includes(secretValue) ?? false);
              assert.isTrue(row.scrubbed_output?.includes("[REDACTED:LATE_VAULT_SECRET]") ?? false);
            } finally {
              db.close();
            }
          }).pipe(Effect.provide(makeTelemetryTestLayer({ scrubTargets: dynamicVaultTargets })));
        },
        (tempDir) => Effect.promise(() => NodeFSP.rm(tempDir, { recursive: true, force: true })),
      ),
  );
});
