import {
  NonNegativeInt,
  PositiveInt,
  TELEMETRY_DEFAULT_OUTPUT_LIMIT_BYTES,
  TelemetryCostBasis,
  TelemetryCostGroupBy,
  type TelemetryActionDetailResult,
  type TelemetryActionsSearchResult,
  type TelemetryCostResult,
  type TelemetryExportAtelLocalResult,
  type TelemetryOverviewResult,
  type TelemetrySessionTimelineResult,
} from "@harpia/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import { expandHomePath } from "../os-jank.ts";
import type { TelemetryCostEngine } from "../telemetry/TelemetryCostEngine.ts";
import type { TelemetryExportService } from "../telemetry/TelemetryExportService.ts";
import type { TelemetryProjector } from "../telemetry/TelemetryProjector.ts";
import type { TelemetryQueryService } from "../telemetry/TelemetryQueryService.ts";
import type {
  TelemetryScopeRecord,
  TelemetryScopeReport,
  TelemetryScopeService,
} from "../telemetry/TelemetryScopeService.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";

const DEFAULT_SKILL_TARGET_PATH = "~/.agents/skills/telemetry-analyst/SKILL.md";
const SKILL_RELATIVE_PATH = "skills/telemetry-analyst/SKILL.md";

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDefault(false),
  Flag.withDescription("Print machine-readable JSON output."),
);

const throughFlag = Flag.Int("through").pipe(
  Flag.withSchema(NonNegativeInt),
  Flag.withDescription("Upper sequence bound (inclusive)."),
  Flag.optional,
);

const afterFlag = Flag.Int("after").pipe(
  Flag.withSchema(NonNegativeInt),
  Flag.withDescription("Pagination cursor: return entries with sequence > this value."),
  Flag.optional,
);

const limitFlag = Flag.Int("limit").pipe(
  Flag.withSchema(PositiveInt),
  Flag.withDescription("Maximum items to return (1-200)."),
  Flag.withDefault(50),
);

const sessionFilterFlag = Flag.String("session").pipe(
  Flag.withDescription("Filter to one or more session/thread ids (comma-separated)."),
  Flag.optional,
);

const groupByFlag = Flag.Literals("group-by", TelemetryCostGroupBy.literals).pipe(
  Flag.withDefault("model"),
  Flag.withDescription("Group cost rows by session, provider, or model."),
);

const basisFlag = Flag.Literals("basis", TelemetryCostBasis.literals).pipe(
  Flag.withDefault("standard"),
  Flag.withDescription("Cost valuation basis: standard or observed."),
);

export class TelemetrySkillInstallError extends Schema.TaggedError<TelemetrySkillInstallError>()(
  "TelemetrySkillInstallError",
  {
    code: Schema.Literals(["source_not_found", "already_exists"]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

interface TelemetryCliServices {
  readonly projector: TelemetryProjector["Service"];
  readonly costEngine: TelemetryCostEngine["Service"];
  readonly scopeService: TelemetryScopeService["Service"];
  readonly queryService: TelemetryQueryService["Service"];
  readonly exportService: TelemetryExportService["Service"];
}

function parseSessionIds(raw: Option.Option<string>): ReadonlyArray<string> | undefined {
  if (Option.isNone(raw)) return undefined;
  const parsed = raw.value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return parsed.length > 0 ? parsed : undefined;
}

const printJson = (value: unknown) => Console.log(JSON.stringify(value, null, 2));

const withTelemetryServices = Effect.fn("cli.telemetry.withTelemetryServices")(function* <A, E>(
  flags: { readonly baseDir: Option.Option<string> },
  quietLogs: boolean,
  run: (services: TelemetryCliServices) => Effect.Effect<A, E>,
) {
  const [
    ServerConfig,
    SqlitePersistence,
    ServerSecretStore,
    VaultService,
    EventStoreV2,
    TelemetryScrubber,
    TelemetryProjectorModule,
    TelemetryCostEngineModule,
    TelemetryScopeServiceModule,
    TelemetryQueryServiceModule,
    TelemetryExportServiceModule,
  ] = yield* Effect.promise(() =>
    Promise.all([
      import("../config.ts"),
      import("../persistence/Sqlite.ts"),
      import("../auth/ServerSecretStore.ts"),
      import("../vault/VaultService.ts"),
      import("../orchestration-v2/EventStore.ts"),
      import("../telemetry/TelemetryScrubber.ts"),
      import("../telemetry/TelemetryProjector.ts"),
      import("../telemetry/TelemetryCostEngine.ts"),
      import("../telemetry/TelemetryScopeService.ts"),
      import("../telemetry/TelemetryQueryService.ts"),
      import("../telemetry/TelemetryExportService.ts"),
    ]),
  );

  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs });
  const configLayer = Layer.succeed(ServerConfig.ServerConfig, config);
  const sqliteLayer = SqlitePersistence.layerCliConfig.pipe(Layer.provide(configLayer));
  const vaultLayer = VaultService.layer.pipe(
    Layer.provide(ServerSecretStore.layer.pipe(Layer.provide(configLayer))),
  );
  const telemetryLayer = TelemetryExportServiceModule.layer.pipe(
    Layer.provideMerge(TelemetryQueryServiceModule.layer),
    Layer.provideMerge(TelemetryScopeServiceModule.layer),
    Layer.provideMerge(TelemetryProjectorModule.layerWithOptions({ autoStart: false })),
    Layer.provideMerge(TelemetryCostEngineModule.layer),
    Layer.provideMerge(EventStoreV2.layer),
    Layer.provideMerge(TelemetryScrubber.layer),
    Layer.provide(vaultLayer),
    Layer.provide(sqliteLayer),
  );

  return yield* Effect.gen(function* () {
    const projector = yield* TelemetryProjectorModule.TelemetryProjector;
    const costEngine = yield* TelemetryCostEngineModule.TelemetryCostEngine;
    const scopeService = yield* TelemetryScopeServiceModule.TelemetryScopeService;
    const queryService = yield* TelemetryQueryServiceModule.TelemetryQueryService;
    const exportService = yield* TelemetryExportServiceModule.TelemetryExportService;
    return yield* run({
      projector,
      costEngine,
      scopeService,
      queryService,
      exportService,
    });
  }).pipe(Effect.provide(telemetryLayer));
});

function formatOverview(overview: TelemetryOverviewResult): string {
  const lines = [
    `Projector:  watermark=${overview.projector.watermark} head=${overview.projector.headSequence} lag=${overview.projector.lag} running=${overview.projector.running}`,
    `Actions:    total=${overview.actionCounts.total} completed=${overview.actionCounts.completed} failed=${overview.actionCounts.failed} running=${overview.actionCounts.running} sessions=${overview.actionCounts.distinctSessions} tools=${overview.actionCounts.distinctTools}`,
    `Scopes:     total=${overview.outcomes.totalScopes} outcomes=${overview.outcomes.totalOutcomes} accepted=${overview.outcomes.acceptedOutcomes} pending=${overview.outcomes.pendingOutcomes} rejected=${overview.outcomes.rejectedOutcomes}`,
    `Cost:       $${overview.cost.totalUsd} (${overview.cost.basis}, catalog=${overview.cost.pricingCatalogVersion}, priced=${overview.cost.coverage.pricedCount}/${overview.cost.coverage.totalRows})`,
    `FTS5:       ${overview.ftsAvailable ? "available" : "unavailable (LIKE fallback)"}`,
  ];
  if (overview.outcomes.costPerAcceptedOutcomeUsd !== null) {
    lines.push(`Cost/OK:    $${overview.outcomes.costPerAcceptedOutcomeUsd}`);
  }
  return lines.join("\n");
}

function formatSearchResult(result: TelemetryActionsSearchResult): string {
  if (result.items.length === 0) {
    return "No telemetry actions matched.";
  }
  const lines = result.items.map((item) => {
    const exitPart = item.exitCode === null ? "" : ` exit=${item.exitCode}`;
    const durationPart = item.durationMs === null ? "" : ` ${item.durationMs}ms`;
    const preview = item.inputPreview ?? item.outputPreview ?? "";
    const previewPart = preview.length > 0 ? `  ${preview}` : "";
    return `${item.endSequence}\t${item.id}\t${item.threadId}\t${item.toolName}\t[${item.status}${exitPart}${durationPart}]${previewPart}`;
  });
  if (result.hasMore && result.nextAfterSequence !== null) {
    lines.push(
      `More results available. Pass --after ${result.nextAfterSequence} for the next page.`,
    );
  }
  return lines.join("\n");
}

function formatSessionTimeline(result: TelemetrySessionTimelineResult): string {
  const lines = [
    `Session:    ${result.threadId}`,
    `Actions:    total=${result.summary.actionCount} failed=${result.summary.failedActionCount} duration=${result.summary.totalDurationMs}ms`,
    `Providers:  ${result.summary.providers.length > 0 ? result.summary.providers.join(", ") : "-"}`,
    `Tools:      ${result.summary.tools.length > 0 ? result.summary.tools.join(", ") : "-"}`,
    `Cost:       $${result.cost.totalUsd} (${result.cost.basis}, priced=${result.cost.coverage.pricedCount}/${result.cost.coverage.totalRows})`,
  ];
  if (result.actions.length > 0) {
    lines.push("");
    for (const action of result.actions) {
      const exitPart = action.exitCode === null ? "" : ` exit=${action.exitCode}`;
      const durationPart = action.durationMs === null ? "" : ` ${action.durationMs}ms`;
      const preview = action.inputPreview ? `  ${action.inputPreview}` : "";
      lines.push(
        `  ${action.endSequence}\t${action.id}\t${action.toolName}\t[${action.status}${exitPart}${durationPart}]${preview}`,
      );
    }
  }
  if (result.hasMore && result.nextAfterSequence !== null) {
    lines.push(
      `More actions available. Pass --after ${result.nextAfterSequence} for the next page.`,
    );
  }
  return lines.join("\n");
}

function formatActionDetail(detail: TelemetryActionDetailResult): string {
  const lines = [
    `Action:     ${detail.id} (seq ${detail.startSequence}..${detail.endSequence})`,
    `Session:    ${detail.threadId}`,
    `Tool:       ${detail.toolName} (${detail.providerKind})`,
    `Status:     ${detail.status}${detail.exitCode === null ? "" : ` exit=${detail.exitCode}`}${detail.durationMs === null ? "" : ` duration=${detail.durationMs}ms`}`,
    `Stages:     ${detail.stages.map((s) => `${s.stage}@${s.sequence}`).join(", ") || "-"}`,
  ];
  if (detail.input !== null) {
    lines.push(
      `Input (${detail.input.finalBytes}/${detail.input.originalBytes}B, redacted=${detail.input.redactedCount}${detail.input.truncated ? ", truncated" : ""}):`,
    );
    lines.push(detail.input.text);
  }
  if (detail.output !== null) {
    lines.push(
      `Output (${detail.output.finalBytes}/${detail.output.originalBytes}B, redacted=${detail.output.redactedCount}${detail.output.truncated ? ", truncated" : ""}):`,
    );
    lines.push(detail.output.text);
  }
  return lines.join("\n");
}

function formatCostReport(cost: TelemetryCostResult): string {
  const lines = [
    `Total:      $${cost.totalUsd} (${cost.totalNanoUsd} nano-USD, basis=${cost.basis})`,
    `Catalog:    ${cost.pricingCatalogVersion} (hash=${cost.pricingHash.slice(0, 12)})`,
    `Tokens:     in=${cost.tokens.inputTokens} cached=${cost.tokens.cachedInputTokens} cache_create=${cost.tokens.cacheCreationTokens} out=${cost.tokens.outputTokens} reasoning=${cost.tokens.reasoningTokens}`,
    `Coverage:   priced=${cost.coverage.pricedCount}/${cost.coverage.totalRows} unpriced=${cost.coverage.unpricedCount} conflicts=${cost.coverage.conflictCount} missing=${cost.coverage.missingUsageCount}`,
  ];
  if (cost.groups.length > 0) {
    lines.push("");
    lines.push(`Groups (by ${cost.groupBy}):`);
    for (const group of cost.groups) {
      lines.push(
        `  ${group.key}\t$${group.totalUsd}\tpriced=${group.pricedCount}\tunpriced=${group.unpricedCount}\tconflicts=${group.conflictCount}`,
      );
    }
  }
  if (cost.assumptions.length > 0) {
    lines.push("");
    lines.push("Assumptions:");
    for (const assumption of cost.assumptions) {
      lines.push(`  [${assumption.code}] (${assumption.count}) ${assumption.detail}`);
    }
  }
  if (cost.issues.length > 0) {
    lines.push("");
    lines.push(`Issues (${cost.issues.length}):`);
    for (const issue of cost.issues.slice(0, 10)) {
      lines.push(`  [${issue.code}] seq=${issue.sequence} ${issue.modelId}: ${issue.detail}`);
    }
    if (cost.issues.length > 10) {
      lines.push(`  ...and ${cost.issues.length - 10} more issues (use --json for full list).`);
    }
  }
  return lines.join("\n");
}

function toScopeSummaryJson(scope: TelemetryScopeRecord) {
  return {
    id: scope.id,
    name: scope.name,
    description: scope.description,
    sessionIds: scope.sessionIds,
    throughSequence: scope.throughSequence,
    accountingVersion: scope.accountingVersion,
    pricingHash: scope.pricingHash,
    pricingAt: scope.pricingAt,
    outcomesHash: scope.outcomesHash,
    manifestSha256: scope.manifestSha256,
    createdAt: scope.createdAt,
    outcomes: scope.outcomes,
  };
}

function formatScopeSummary(scope: TelemetryScopeRecord): string {
  const lines = [
    `Scope:      ${scope.name} (${scope.id})`,
    `Through:    sequence ${scope.throughSequence}`,
    `Sessions:   ${scope.sessionIds.length}`,
    `Pricing:    hash=${scope.pricingHash.slice(0, 12)} at=${scope.pricingAt} accounting=v${scope.accountingVersion}`,
    `Manifest:   ${scope.manifestSha256.slice(0, 16)}`,
    `Outcomes:   ${scope.outcomes.length}`,
  ];
  if (scope.description !== null) {
    lines.push(`Desc:       ${scope.description}`);
  }
  return lines.join("\n");
}

function formatScopeReport(result: TelemetryScopeReport): string {
  const lines = [
    formatScopeSummary(result.scope),
    `Outcomes:   total=${result.report.totalOutcomes} accepted=${result.report.acceptedCount} pending=${result.report.pendingCount} rejected=${result.report.rejectedCount}`,
    `Cost/OK:    ${result.report.costPerAcceptedOutcomeUsd === null ? "n/a (0 accepted outcomes)" : `$${result.report.costPerAcceptedOutcomeUsd}`}`,
    "",
    formatCostReport(result.report.cost),
  ];
  return lines.join("\n");
}

function formatExportResult(result: TelemetryExportAtelLocalResult): string {
  return [
    `Exported:   ${result.outputPath}`,
    `Size:       ${result.byteLength} bytes`,
    `SHA-256:    ${result.sha256}`,
    `Counts:     actions=${result.counts.actions} cost=${result.counts.costLedger} scopes=${result.counts.scopes} outcomes=${result.counts.scopeOutcomes}`,
  ].join("\n");
}

const resolveBundledSkillPath = Effect.fn("cli.telemetry.resolveBundledSkillPath")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const candidates = [
    path.resolve(path.join(import.meta.dirname, "../../../../", SKILL_RELATIVE_PATH)),
    path.resolve(path.join(import.meta.dirname, "../../../", SKILL_RELATIVE_PATH)),
    path.resolve(path.join(import.meta.dirname, "../", SKILL_RELATIVE_PATH)),
    path.resolve(path.join(import.meta.dirname, SKILL_RELATIVE_PATH)),
  ];
  for (const candidate of candidates) {
    const exists = yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false));
    if (exists) {
      return candidate;
    }
  }
  return yield* new TelemetrySkillInstallError({
    code: "source_not_found",
    detail: `Could not locate bundled ${SKILL_RELATIVE_PATH} relative to ${import.meta.dirname}.`,
  });
});

const telemetryStatusCommand = Command.make("status", {
  ...projectLocationFlags,
  through: throughFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Show telemetry projector status, action/scope counts, and total cost."),
  Command.withHandler(
    Effect.fn("cli.telemetry.status")(function* (flags) {
      const overview = yield* withTelemetryServices(flags, flags.json, ({ queryService }) =>
        queryService.overview({
          throughSequence: Option.getOrUndefined(flags.through),
        }),
      );
      if (flags.json) {
        yield* printJson(overview);
        return;
      }
      yield* Console.log(formatOverview(overview));
    }),
  ),
);

const telemetrySearchCommand = Command.make("search", {
  ...projectLocationFlags,
  query: Flag.String("query").pipe(
    Flag.withDescription("Substring or FTS5 trigram query across tool name, input, and output."),
    Flag.optional,
  ),
  tool: Flag.String("tool").pipe(Flag.withDescription("Filter by exact tool name."), Flag.optional),
  status: Flag.String("status").pipe(
    Flag.withDescription("Filter by action status (for example completed, failed, running)."),
    Flag.optional,
  ),
  thread: Flag.String("thread").pipe(
    Flag.withDescription("Filter by thread/session id."),
    Flag.optional,
  ),
  through: throughFlag,
  after: afterFlag,
  limit: limitFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Search scrubbed telemetry actions using FTS5 or LIKE fallback."),
  Command.withHandler(
    Effect.fn("cli.telemetry.search")(function* (flags) {
      const result = yield* withTelemetryServices(flags, flags.json, ({ queryService }) =>
        queryService.searchActions({
          query: Option.getOrUndefined(flags.query),
          toolName: Option.getOrUndefined(flags.tool),
          status: Option.getOrUndefined(flags.status),
          threadId: Option.getOrUndefined(flags.thread),
          throughSequence: Option.getOrUndefined(flags.through),
          afterSequence: Option.getOrUndefined(flags.after),
          limit: flags.limit,
        }),
      );
      if (flags.json) {
        yield* printJson(result);
        return;
      }
      yield* Console.log(formatSearchResult(result));
    }),
  ),
);

const telemetrySessionCommand = Command.make("session", {
  ...projectLocationFlags,
  thread: Flag.String("thread").pipe(
    Flag.withDescription("Inspect a session timeline by thread id."),
    Flag.optional,
  ),
  action: Flag.String("action").pipe(
    Flag.withDescription("Inspect a single telemetry action by action id."),
    Flag.optional,
  ),
  input: Flag.Boolean("input").pipe(
    Flag.withDefault(true),
    Flag.withDescription("Include scrubbed action input when using --action."),
  ),
  output: Flag.Boolean("output").pipe(
    Flag.withDefault(true),
    Flag.withDescription("Include scrubbed action output when using --action."),
  ),
  outputLimit: Flag.Int("output-limit").pipe(
    Flag.withSchema(NonNegativeInt),
    Flag.withDescription(
      "Maximum UTF-8 bytes per scrubbed input/output field when using --action.",
    ),
    Flag.withDefault(TELEMETRY_DEFAULT_OUTPUT_LIMIT_BYTES),
  ),
  through: throughFlag,
  after: afterFlag,
  limit: limitFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Inspect a session timeline (--thread) or a single action (--action)."),
  Command.withHandler(
    Effect.fn("cli.telemetry.session")(function* (flags) {
      const hasThread = Option.isSome(flags.thread);
      const hasAction = Option.isSome(flags.action);
      if (hasThread === hasAction) {
        return yield* new CliError.UserError({
          cause: "Pass exactly one of --thread <id> or --action <id>.",
        });
      }

      if (Option.isSome(flags.action)) {
        const actionId = flags.action.value;
        const detail = yield* withTelemetryServices(flags, flags.json, ({ queryService }) =>
          queryService.getActionDetail({
            actionId,
            includeInput: flags.input,
            includeOutput: flags.output,
            outputLimitBytes: flags.outputLimit,
            throughSequence: Option.getOrUndefined(flags.through),
          }),
        );
        if (flags.json) {
          yield* printJson(detail);
          return;
        }
        yield* Console.log(formatActionDetail(detail));
        return;
      }

      if (Option.isNone(flags.thread)) {
        return yield* new CliError.UserError({
          cause: "Pass exactly one of --thread <id> or --action <id>.",
        });
      }

      const threadId = flags.thread.value;
      const timeline = yield* withTelemetryServices(flags, flags.json, ({ queryService }) =>
        queryService.getSessionTimeline({
          threadId,
          throughSequence: Option.getOrUndefined(flags.through),
          afterSequence: Option.getOrUndefined(flags.after),
          limit: flags.limit,
        }),
      );
      if (flags.json) {
        yield* printJson(timeline);
        return;
      }
      yield* Console.log(formatSessionTimeline(timeline));
    }),
  ),
);

const telemetryCostCommand = Command.make("cost", {
  ...projectLocationFlags,
  session: sessionFilterFlag,
  groupBy: groupByFlag,
  basis: basisFlag,
  through: throughFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Compute exact BigInt nano-USD cost breakdown from telemetry_cost_ledger.",
  ),
  Command.withHandler(
    Effect.fn("cli.telemetry.cost")(function* (flags) {
      const result = yield* withTelemetryServices(flags, flags.json, ({ costEngine }) =>
        costEngine.computeCost({
          sessionIds: parseSessionIds(flags.session),
          groupBy: flags.groupBy,
          basis: flags.basis,
          throughSequence: Option.getOrUndefined(flags.through),
        }),
      );
      if (flags.json) {
        yield* printJson(result);
        return;
      }
      yield* Console.log(formatCostReport(result));
    }),
  ),
);

const scopeCreateCommand = Command.make("create", {
  ...projectLocationFlags,
  name: Argument.String("name").pipe(Argument.withDescription("Unique immutable scope name.")),
  description: Flag.String("description").pipe(
    Flag.withDescription("Optional description for the scope."),
    Flag.optional,
  ),
  session: sessionFilterFlag,
  through: throughFlag,
  noCollectOutcomes: Flag.Boolean("no-collect-outcomes").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Do not auto-collect linked pull requests and issues from threads."),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Drain the telemetry projector and freeze an immutable scope."),
  Command.withHandler(
    Effect.fn("cli.telemetry.scope.create")(function* (flags) {
      const scope = yield* withTelemetryServices(flags, flags.json, ({ scopeService }) =>
        scopeService.createScope({
          name: flags.name,
          description: Option.getOrUndefined(flags.description),
          sessionIds: parseSessionIds(flags.session),
          throughSequence: Option.getOrUndefined(flags.through),
          collectThreadOutcomes: !flags.noCollectOutcomes,
        }),
      );
      if (flags.json) {
        yield* printJson(toScopeSummaryJson(scope));
        return;
      }
      yield* Console.log(formatScopeSummary(scope));
    }),
  ),
);

const scopeListCommand = Command.make("list", {
  ...projectLocationFlags,
  after: Flag.String("after").pipe(
    Flag.withDescription("Pagination cursor: return scopes after this scope name."),
    Flag.optional,
  ),
  limit: limitFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("List frozen telemetry scopes."),
  Command.withHandler(
    Effect.fn("cli.telemetry.scope.list")(function* (flags) {
      const result = yield* withTelemetryServices(flags, flags.json, ({ scopeService }) =>
        scopeService.listScopes({
          afterName: Option.getOrUndefined(flags.after),
          limit: flags.limit,
        }),
      );
      if (flags.json) {
        yield* printJson({
          scopes: result.scopes.map(toScopeSummaryJson),
          nextCursor: result.nextCursor,
        });
        return;
      }
      if (result.scopes.length === 0) {
        yield* Console.log("No telemetry scopes found.");
        return;
      }
      for (const scope of result.scopes) {
        yield* Console.log(
          `${scope.name}\t${scope.id}\tthrough=${scope.throughSequence}\tsessions=${scope.sessionIds.length}\toutcomes=${scope.outcomes.length}`,
        );
      }
      if (result.nextCursor !== null) {
        yield* Console.log(
          `More scopes available. Pass --after ${result.nextCursor} for the next page.`,
        );
      }
    }),
  ),
);

const scopeShowCommand = Command.make("show", {
  ...projectLocationFlags,
  scope: Argument.String("scope").pipe(Argument.withDescription("Scope name or id.")),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Show metadata for a frozen telemetry scope."),
  Command.withHandler(
    Effect.fn("cli.telemetry.scope.show")(function* (flags) {
      const scope = yield* withTelemetryServices(flags, flags.json, ({ scopeService }) =>
        scopeService.getScope(flags.scope),
      );
      if (flags.json) {
        yield* printJson(toScopeSummaryJson(scope));
        return;
      }
      yield* Console.log(formatScopeSummary(scope));
    }),
  ),
);

const scopeReportCommand = Command.make("report", {
  ...projectLocationFlags,
  scope: Argument.String("scope").pipe(Argument.withDescription("Scope name or id.")),
  groupBy: groupByFlag,
  basis: basisFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Compute cost and cost-per-outcome report for a frozen telemetry scope."),
  Command.withHandler(
    Effect.fn("cli.telemetry.scope.report")(function* (flags) {
      const report = yield* withTelemetryServices(flags, flags.json, ({ scopeService }) =>
        scopeService.getScopeReport(flags.scope, {
          groupBy: flags.groupBy,
          basis: flags.basis,
        }),
      );
      if (flags.json) {
        yield* printJson({
          scope: toScopeSummaryJson(report.scope),
          report: report.report,
        });
        return;
      }
      yield* Console.log(formatScopeReport(report));
    }),
  ),
);

const telemetryScopeCommand = Command.make("scope").pipe(
  Command.withDescription("Create, list, inspect, and report on immutable telemetry scopes."),
  Command.withSubcommands([
    scopeCreateCommand,
    scopeListCommand,
    scopeShowCommand,
    scopeReportCommand,
  ]),
);

const telemetryExportCommand = Command.make("export", {
  ...projectLocationFlags,
  out: Flag.String("out").pipe(
    Flag.withDescription("Destination path for the isolated scrubbed .atel SQLite snapshot."),
  ),
  scope: Flag.String("scope").pipe(
    Flag.withDescription("Optional frozen scope name or id to export."),
    Flag.optional,
  ),
  session: sessionFilterFlag,
  through: throughFlag,
  projectName: Flag.String("project-name").pipe(
    Flag.withDescription("Optional project label stored in the export metadata."),
    Flag.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Export a standalone scrubbed .atel SQLite snapshot (refuses to overwrite existing files).",
  ),
  Command.withHandler(
    Effect.fn("cli.telemetry.export")(function* (flags) {
      const path = yield* Path.Path;
      const expandedOut = yield* expandHomePath(flags.out);
      const outputPath = path.resolve(expandedOut);
      const result = yield* withTelemetryServices(flags, flags.json, ({ exportService }) =>
        exportService.exportToLocalFile({
          outputPath,
          scopeNameOrId: Option.getOrUndefined(flags.scope),
          sessionIds: parseSessionIds(flags.session),
          throughSequence: Option.getOrUndefined(flags.through),
          projectName: Option.getOrUndefined(flags.projectName),
        }),
      );
      if (flags.json) {
        yield* printJson(result);
        return;
      }
      yield* Console.log(formatExportResult(result));
    }),
  ),
);

const telemetryBackfillCommand = Command.make("backfill", {
  ...projectLocationFlags,
  fromSequence: Flag.Int("from-sequence").pipe(
    Flag.withSchema(NonNegativeInt),
    Flag.withDescription("Start sequence (exclusive; default 0)."),
    Flag.withDefault(0),
  ),
  batchSize: Flag.Int("batch-size").pipe(
    Flag.withSchema(PositiveInt),
    Flag.withDescription("Events processed per transaction batch."),
    Flag.withDefault(200),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Idempotently project historical orchestration_events into telemetry tables.",
  ),
  Command.withHandler(
    Effect.fn("cli.telemetry.backfill")(function* (flags) {
      const result = yield* withTelemetryServices(flags, flags.json, ({ projector }) =>
        projector.backfill({
          fromSequence: flags.fromSequence,
          batchSize: flags.batchSize,
        }),
      );
      if (flags.json) {
        yield* printJson(result);
        return;
      }
      yield* Console.log(
        `Backfill complete: processed=${result.processedEvents} actions=${result.actionsUpserted} cost_entries=${result.costEntriesUpserted} watermark=${result.watermark}`,
      );
    }),
  ),
);

const telemetryInstallSkillCommand = Command.make("install-skill", {
  target: Flag.String("target").pipe(
    Flag.withDescription(
      `Destination file path for the skill (default: ${DEFAULT_SKILL_TARGET_PATH}).`,
    ),
    Flag.optional,
  ),
  force: Flag.Boolean("force").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Overwrite an existing skill file at the target path."),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Install the telemetry-analyst skill into ~/.agents/skills/telemetry-analyst/SKILL.md.",
  ),
  Command.withHandler(
    Effect.fn("cli.telemetry.installSkill")(function* (flags) {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourcePath = yield* resolveBundledSkillPath();
      const rawTarget = Option.getOrElse(flags.target, () => DEFAULT_SKILL_TARGET_PATH);
      const targetPath = path.resolve(yield* expandHomePath(rawTarget));

      const exists = yield* fs.exists(targetPath);
      if (exists && !flags.force) {
        return yield* new TelemetrySkillInstallError({
          code: "already_exists",
          detail: `Skill file already exists at ${targetPath}. Pass --force to overwrite.`,
        });
      }

      const content = yield* fs.readFileString(sourcePath);
      yield* fs.makeDirectory(path.dirname(targetPath), { recursive: true });
      yield* fs.writeFileString(targetPath, content);

      if (flags.json) {
        yield* printJson({
          installed: true,
          sourcePath,
          targetPath,
          overwritten: exists,
        });
        return;
      }
      yield* Console.log(
        `${exists ? "Updated" : "Installed"} telemetry-analyst skill at ${targetPath}.`,
      );
    }),
  ),
);

export const telemetryCommand = Command.make("telemetry").pipe(
  Command.withDescription(
    "Inspect agent telemetry actions, costs, immutable scopes, exports, and backfill.",
  ),
  Command.withSubcommands([
    telemetryStatusCommand,
    telemetrySearchCommand,
    telemetrySessionCommand,
    telemetryCostCommand,
    telemetryScopeCommand,
    telemetryExportCommand,
    telemetryBackfillCommand,
    telemetryInstallSkillCommand,
  ]),
);
