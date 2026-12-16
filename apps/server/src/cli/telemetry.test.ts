// oxlint-disable effecttsgo/node-builtin-import -- Test fixture manages temp directories and verifies standalone .atel SQLite exports with node:sqlite.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  NodeId,
  ProviderDriverKind,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
} from "@harpia/contracts";
import * as NetService from "@harpia/shared/Net";
import * as NodeSqliteClient from "@harpia/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { Command } from "effect/cli";

import { telemetryCommand } from "./telemetry.ts";
import * as EventStoreV2 from "../orchestration-v2/EventStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";

const makeCliTestLayer = () =>
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    NetService.layer,
    FetchHttpClient.layer,
    ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
  );

const runCliCapture = Effect.fn("telemetry.test.runCliCapture")(function* (
  args: ReadonlyArray<string>,
) {
  const lines: Array<string> = [];
  const baseConsole = yield* Console.Console;
  const capturingConsole: Console.Console = {
    ...baseConsole,
    log: (...callArgs: ReadonlyArray<unknown>) => {
      lines.push(callArgs.map((arg) => String(arg)).join(" "));
    },
  };
  const exit = yield* Command.runWith(telemetryCommand, { version: "0.0.0" })(args).pipe(
    Effect.provide(makeCliTestLayer()),
    Effect.provideService(Console.Console, capturingConsole),
    Effect.exit,
  );
  return { exit, stdout: lines.join("\n") };
});

const withTempDir = <A, E, R>(fn: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "harpia-telemetry-cli-"))),
    (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
  ).pipe(Effect.flatMap(fn), Effect.scoped);

const seedHistoricalEvents = Effect.fn("telemetry.test.seedHistoricalEvents")(function* (
  baseDir: string,
) {
  const stateDir = NodePath.join(baseDir, "userdata");
  yield* Effect.promise(() => NodeFSP.mkdir(stateDir, { recursive: true }));
  const dbPath = NodePath.join(stateDir, "statev2.sqlite");

  const sqliteLayer = NodeSqliteClient.layer({ filename: dbPath });
  const migratedLayer = Layer.effectDiscard(runMigrations()).pipe(Layer.provideMerge(sqliteLayer));
  const eventStoreLayer = EventStoreV2.layer.pipe(Layer.provideMerge(migratedLayer));

  const threadId = ThreadId.make("thread-cli-1");
  const itemId = TurnItemId.make("item-cli-cmd-1");
  const turnId = ProviderTurnId.make("turn-cli-1");
  const utc = (iso: string) => DateTime.makeUnsafe(iso);

  const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
    {
      id: EventId.make("evt-cli-1"),
      threadId,
      driver: ProviderDriverKind.make("codex"),
      occurredAt: utc("2026-12-16T01:00:00.000Z"),
      type: "turn-item.updated",
      payload: {
        id: itemId,
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: turnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: null,
        startedAt: utc("2026-12-16T01:00:00.000Z"),
        completedAt: utc("2026-12-16T01:00:01.250Z"),
        updatedAt: utc("2026-12-16T01:00:01.250Z"),
        type: "command_execution",
        input: "vp test run telemetry-needle-alpha",
        output: "PASS telemetry-needle-alpha",
        exitCode: 0,
      },
    },
    {
      id: EventId.make("evt-cli-2"),
      threadId,
      driver: ProviderDriverKind.make("codex"),
      occurredAt: utc("2026-12-16T01:00:02.000Z"),
      type: "provider-turn.updated",
      payload: {
        id: turnId,
        providerThreadId: ProviderThreadId.make("pthread-cli-1"),
        nodeId: NodeId.make("node-cli-1"),
        runAttemptId: null,
        nativeTurnRef: {
          driver: ProviderDriverKind.make("codex"),
          nativeId: "resp-cli-1",
          strength: "strong",
        },
        ordinal: 1,
        status: "completed",
        startedAt: utc("2026-12-16T01:00:00.000Z"),
        completedAt: utc("2026-12-16T01:00:02.000Z"),
        model: "gpt-5.4",
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 10_000,
          outputTokens: 2_000,
          models: ["gpt-5.4"],
        },
      },
    },
  ];

  yield* Effect.gen(function* () {
    const store = yield* EventStoreV2.EventStoreV2;
    yield* store.append({ events });
  }).pipe(Effect.provide(eventStoreLayer));

  return { threadId, itemId, dbPath };
});

describe("harpia telemetry CLI", () => {
  it.effect("prints help for telemetry and telemetry scope and rejects invalid session flags", () =>
    Effect.gen(function* () {
      const topHelp = yield* runCliCapture(["--help"]);
      assert.isTrue(Exit.isSuccess(topHelp.exit));

      const scopeHelp = yield* runCliCapture(["scope", "--help"]);
      assert.isTrue(Exit.isSuccess(scopeHelp.exit));

      const missingTarget = yield* runCliCapture(["session"]);
      assert.isTrue(Exit.isFailure(missingTarget.exit));

      const bothTargets = yield* runCliCapture(["session", "--thread", "t1", "--action", "a1"]);
      assert.isTrue(Exit.isFailure(bothTargets.exit));
    }),
  );

  it.effect(
    "installs telemetry-analyst skill to a temp target without silent overwrite and supports --force",
    () =>
      withTempDir((tempDir) =>
        Effect.gen(function* () {
          const targetPath = NodePath.join(tempDir, "skills", "telemetry-analyst", "SKILL.md");

          const firstInstall = yield* runCliCapture([
            "install-skill",
            "--target",
            targetPath,
            "--json",
          ]);
          assert.isTrue(Exit.isSuccess(firstInstall.exit));
          const parsedFirst = JSON.parse(firstInstall.stdout) as {
            readonly installed: boolean;
            readonly targetPath: string;
            readonly overwritten: boolean;
          };
          assert.strictEqual(parsedFirst.installed, true);
          assert.strictEqual(parsedFirst.targetPath, targetPath);
          assert.strictEqual(parsedFirst.overwritten, false);

          const installedText = yield* Effect.promise(() => NodeFSP.readFile(targetPath, "utf8"));
          assert.include(installedText, "name: telemetry-analyst");
          assert.include(installedText, "harpia_telemetry_scopes");

          // Modify target file to prove non-overwrite refuses to clobber it.
          yield* Effect.promise(() => NodeFSP.writeFile(targetPath, "custom-content", "utf8"));
          const secondInstall = yield* runCliCapture(["install-skill", "--target", targetPath]);
          assert.isTrue(Exit.isFailure(secondInstall.exit));
          const preservedText = yield* Effect.promise(() => NodeFSP.readFile(targetPath, "utf8"));
          assert.strictEqual(preservedText, "custom-content");

          // With --force, overwrite succeeds and restores the bundled skill.
          const forcedInstall = yield* runCliCapture([
            "install-skill",
            "--target",
            targetPath,
            "--force",
            "--json",
          ]);
          assert.isTrue(Exit.isSuccess(forcedInstall.exit));
          const parsedForced = JSON.parse(forcedInstall.stdout) as {
            readonly overwritten: boolean;
          };
          assert.strictEqual(parsedForced.overwritten, true);
          const restoredText = yield* Effect.promise(() => NodeFSP.readFile(targetPath, "utf8"));
          assert.include(restoredText, "name: telemetry-analyst");
        }),
      ),
  );

  it.effect(
    "runs status, backfill, search, session, cost, scope, and O_EXCL export against an isolated temp DB",
    () =>
      withTempDir((tempDir) =>
        Effect.gen(function* () {
          const { threadId, itemId } = yield* seedHistoricalEvents(tempDir);

          // 1. status before backfill (watermark bootstraps to head=2, actions=0)
          const statusBefore = yield* runCliCapture(["status", "--base-dir", tempDir, "--json"]);
          assert.isTrue(Exit.isSuccess(statusBefore.exit));
          const overviewBefore = JSON.parse(statusBefore.stdout) as {
            readonly projector: { readonly headSequence: number; readonly watermark: number };
            readonly actionCounts: { readonly total: number };
          };
          assert.strictEqual(overviewBefore.projector.headSequence, 2);
          assert.strictEqual(overviewBefore.actionCounts.total, 0);

          // 2. backfill projects pre-existing orchestration_events idempotently
          const backfillRun = yield* runCliCapture([
            "backfill",
            "--base-dir",
            tempDir,
            "--from-sequence",
            "0",
            "--batch-size",
            "50",
            "--json",
          ]);
          assert.isTrue(Exit.isSuccess(backfillRun.exit));
          const backfillJson = JSON.parse(backfillRun.stdout) as {
            readonly processedEvents: number;
            readonly actionsUpserted: number;
            readonly costEntriesUpserted: number;
            readonly watermark: number;
          };
          assert.strictEqual(backfillJson.processedEvents, 2);
          assert.strictEqual(backfillJson.actionsUpserted, 1);
          assert.strictEqual(backfillJson.costEntriesUpserted, 1);
          assert.strictEqual(backfillJson.watermark, 2);

          // 3. search finds projected action
          const searchRun = yield* runCliCapture([
            "search",
            "--base-dir",
            tempDir,
            "--query",
            "telemetry-needle-alpha",
            "--tool",
            "command_execution",
            "--json",
          ]);
          assert.isTrue(Exit.isSuccess(searchRun.exit));
          const searchJson = JSON.parse(searchRun.stdout) as {
            readonly items: ReadonlyArray<{ readonly id: string; readonly threadId: string }>;
          };
          assert.strictEqual(searchJson.items.length, 1);
          assert.strictEqual(searchJson.items[0]?.id, itemId);
          assert.strictEqual(searchJson.items[0]?.threadId, threadId);

          // 4. session timeline and single-action detail
          const sessionRun = yield* runCliCapture([
            "session",
            "--base-dir",
            tempDir,
            "--thread",
            threadId,
            "--json",
          ]);
          assert.isTrue(Exit.isSuccess(sessionRun.exit));
          const sessionJson = JSON.parse(sessionRun.stdout) as {
            readonly threadId: string;
            readonly summary: { readonly actionCount: number };
          };
          assert.strictEqual(sessionJson.threadId, threadId);
          assert.strictEqual(sessionJson.summary.actionCount, 1);

          const actionRun = yield* runCliCapture([
            "session",
            "--base-dir",
            tempDir,
            "--action",
            itemId,
            "--output-limit",
            "1024",
            "--json",
          ]);
          assert.isTrue(Exit.isSuccess(actionRun.exit));
          const actionJson = JSON.parse(actionRun.stdout) as {
            readonly id: string;
            readonly input: { readonly text: string } | null;
            readonly output: { readonly text: string } | null;
          };
          assert.strictEqual(actionJson.id, itemId);
          assert.include(actionJson.input?.text ?? "", "telemetry-needle-alpha");
          assert.include(actionJson.output?.text ?? "", "PASS");

          // 5. cost breakdown
          const costRun = yield* runCliCapture([
            "cost",
            "--base-dir",
            tempDir,
            "--group-by",
            "model",
            "--basis",
            "standard",
            "--json",
          ]);
          assert.isTrue(Exit.isSuccess(costRun.exit));
          const costJson = JSON.parse(costRun.stdout) as {
            readonly totalNanoUsd: string;
            readonly groups: ReadonlyArray<{ readonly key: string }>;
          };
          assert.isTrue(BigInt(costJson.totalNanoUsd) > 0n);
          assert.strictEqual(costJson.groups[0]?.key, "gpt-5.4");

          // 6. scope create, list, show, report
          const scopeCreate = yield* runCliCapture([
            "scope",
            "create",
            "cli-audit-v1",
            "--base-dir",
            tempDir,
            "--description",
            "CLI test scope",
            "--json",
          ]);
          assert.isTrue(Exit.isSuccess(scopeCreate.exit));
          const createdScope = JSON.parse(scopeCreate.stdout) as {
            readonly name: string;
            readonly throughSequence: number;
            readonly sessionIds: ReadonlyArray<string>;
          };
          assert.strictEqual(createdScope.name, "cli-audit-v1");
          assert.strictEqual(createdScope.throughSequence, 2);
          assert.deepStrictEqual(createdScope.sessionIds, [threadId]);

          const scopeList = yield* runCliCapture([
            "scope",
            "list",
            "--base-dir",
            tempDir,
            "--json",
          ]);
          assert.isTrue(Exit.isSuccess(scopeList.exit));
          const listJson = JSON.parse(scopeList.stdout) as {
            readonly scopes: ReadonlyArray<{ readonly name: string }>;
          };
          assert.strictEqual(listJson.scopes.length, 1);
          assert.strictEqual(listJson.scopes[0]?.name, "cli-audit-v1");

          const scopeShow = yield* runCliCapture([
            "scope",
            "show",
            "cli-audit-v1",
            "--base-dir",
            tempDir,
            "--json",
          ]);
          assert.isTrue(Exit.isSuccess(scopeShow.exit));

          const scopeReport = yield* runCliCapture([
            "scope",
            "report",
            "cli-audit-v1",
            "--base-dir",
            tempDir,
            "--json",
          ]);
          assert.isTrue(Exit.isSuccess(scopeReport.exit));
          const reportJson = JSON.parse(scopeReport.stdout) as {
            readonly scope: { readonly name: string };
            readonly report: { readonly cost: { readonly totalNanoUsd: string } };
          };
          assert.strictEqual(reportJson.scope.name, "cli-audit-v1");
          assert.strictEqual(reportJson.report.cost.totalNanoUsd, costJson.totalNanoUsd);

          // 7. export writes isolated .atel SQLite snapshot and refuses to overwrite (O_EXCL)
          const exportPath = NodePath.join(tempDir, "snapshot.atel");
          const exportRun = yield* runCliCapture([
            "export",
            "--base-dir",
            tempDir,
            "--scope",
            "cli-audit-v1",
            "--out",
            exportPath,
            "--json",
          ]);
          assert.isTrue(Exit.isSuccess(exportRun.exit));
          const exportJson = JSON.parse(exportRun.stdout) as {
            readonly outputPath: string;
            readonly counts: { readonly actions: number; readonly costLedger: number };
          };
          assert.strictEqual(exportJson.outputPath, exportPath);
          assert.strictEqual(exportJson.counts.actions, 1);
          assert.strictEqual(exportJson.counts.costLedger, 1);

          const exportedDb = new NodeSqlite.DatabaseSync(exportPath, { readOnly: true });
          try {
            const tables = exportedDb
              .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC")
              .all() as Array<{ readonly name: string }>;
            const tableNames = tables.map((row) => row.name);
            assert.deepStrictEqual(tableNames, [
              "project",
              "telemetry_actions",
              "telemetry_cost_ledger",
              "telemetry_scope_outcomes",
              "telemetry_scopes",
            ]);
          } finally {
            exportedDb.close();
          }

          const exportAgain = yield* runCliCapture([
            "export",
            "--base-dir",
            tempDir,
            "--out",
            exportPath,
          ]);
          assert.isTrue(Exit.isFailure(exportAgain.exit));
        }),
      ),
  );
});
