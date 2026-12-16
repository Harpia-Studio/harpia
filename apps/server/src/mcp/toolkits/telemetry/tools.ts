import {
  NonNegativeInt,
  OrchestratorMcpFailure,
  TelemetryActionDetailResult,
  TelemetryActionsSearchInput,
  TelemetryActionsSearchResult,
  TelemetryCostBasis,
  TelemetryCostGroupBy,
  TelemetryCostResult,
  TelemetryExportCounts,
  TelemetryOutcomeCreateInput,
  TelemetryOutcomeReport,
  TelemetryOverviewInput,
  TelemetryOverviewResult,
  TelemetryScopeSummary,
  TelemetrySessionTimelineResult,
  TrimmedNonEmptyString,
} from "@harpia/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const readDependencies = [McpInvocationContext.McpInvocationContext];
const writeDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
];

const TelemetrySessionParams = Schema.Struct({
  threadId: Schema.optionalKey(TrimmedNonEmptyString),
  actionId: Schema.optionalKey(TrimmedNonEmptyString),
  throughSequence: Schema.optionalKey(NonNegativeInt),
  afterSequence: Schema.optionalKey(NonNegativeInt),
  limit: Schema.optionalKey(NonNegativeInt),
  includeInput: Schema.optionalKey(Schema.Boolean),
  includeOutput: Schema.optionalKey(Schema.Boolean),
  outputLimitBytes: Schema.optionalKey(NonNegativeInt),
});

const TelemetrySessionResult = Schema.Struct({
  mode: Schema.Literals(["session", "action"]),
  session: Schema.optionalKey(TelemetrySessionTimelineResult),
  action: Schema.optionalKey(TelemetryActionDetailResult),
});

const TelemetryCostParams = Schema.Struct({
  scopeId: Schema.optionalKey(TrimmedNonEmptyString),
  sessionIds: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  throughSequence: Schema.optionalKey(NonNegativeInt),
  groupBy: Schema.optionalKey(TelemetryCostGroupBy),
  basis: Schema.optionalKey(TelemetryCostBasis),
  includeOutcomes: Schema.optionalKey(Schema.Boolean),
});

const TelemetryCostToolResult = Schema.Struct({
  cost: TelemetryCostResult,
  outcomeReport: Schema.optionalKey(TelemetryOutcomeReport),
});

const TelemetryScopeAction = Schema.Literals(["list", "get", "create", "report"]);

const TelemetryScopesParams = Schema.Struct({
  action: TelemetryScopeAction,
  nameOrId: Schema.optionalKey(TrimmedNonEmptyString),
  name: Schema.optionalKey(TrimmedNonEmptyString),
  description: Schema.optionalKey(Schema.String),
  sessionIds: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  throughSequence: Schema.optionalKey(NonNegativeInt),
  afterName: Schema.optionalKey(Schema.String),
  limit: Schema.optionalKey(NonNegativeInt),
  groupBy: Schema.optionalKey(TelemetryCostGroupBy),
  basis: Schema.optionalKey(TelemetryCostBasis),
  outcomes: Schema.optionalKey(Schema.Array(TelemetryOutcomeCreateInput)),
  collectThreadOutcomes: Schema.optionalKey(Schema.Boolean),
});

const TelemetryScopesResult = Schema.Struct({
  action: TelemetryScopeAction,
  scopes: Schema.optionalKey(Schema.Array(TelemetryScopeSummary)),
  nextCursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
  scope: Schema.optionalKey(TelemetryScopeSummary),
  report: Schema.optionalKey(TelemetryOutcomeReport),
});

const TelemetryExportParams = Schema.Struct({
  scopeNameOrId: Schema.optionalKey(TrimmedNonEmptyString),
  sessionIds: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  throughSequence: Schema.optionalKey(NonNegativeInt),
  projectName: Schema.optionalKey(TrimmedNonEmptyString),
  outputPath: Schema.optionalKey(TrimmedNonEmptyString),
});

const TelemetryExportToolResult = Schema.Struct({
  outputPath: Schema.NullOr(Schema.String),
  filename: Schema.String,
  sha256: Schema.String,
  byteLength: NonNegativeInt,
  counts: TelemetryExportCounts,
});

const TelemetryOverviewTool = Tool.make("harpia_telemetry_overview", {
  description:
    "Get telemetry overview: projector lag, action counts, cost totals, and outcome metrics.",
  parameters: TelemetryOverviewInput,
  success: TelemetryOverviewResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: readDependencies,
})
  .annotate(Tool.Title, "Telemetry overview")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const TelemetrySearchActionsTool = Tool.make("harpia_telemetry_search_actions", {
  description:
    "Search scrubbed tool actions via FTS5 or filters (tool, status, thread, sequence window).",
  parameters: TelemetryActionsSearchInput,
  success: TelemetryActionsSearchResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: readDependencies,
})
  .annotate(Tool.Title, "Search telemetry actions")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const TelemetrySessionTool = Tool.make("harpia_telemetry_session", {
  description:
    "Inspect a session timeline by threadId or a single scrubbed action detail by actionId.",
  parameters: TelemetrySessionParams,
  success: TelemetrySessionResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: readDependencies,
})
  .annotate(Tool.Title, "Inspect telemetry session or action")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const TelemetryCostTool = Tool.make("harpia_telemetry_cost", {
  description:
    "Compute deterministic USD cost breakdown by session, provider, or model, with optional outcome report.",
  parameters: TelemetryCostParams,
  success: TelemetryCostToolResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: readDependencies,
})
  .annotate(Tool.Title, "Compute telemetry cost")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const TelemetryScopesTool = Tool.make("harpia_telemetry_scopes", {
  description:
    "List, read, create, or report immutable telemetry scopes (action: list | get | create | report).",
  parameters: TelemetryScopesParams,
  success: TelemetryScopesResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: writeDependencies,
})
  .annotate(Tool.Title, "Manage telemetry scopes")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const TelemetryExportTool = Tool.make("harpia_telemetry_export", {
  description:
    "Build an isolated, re-scrubbed .atel SQLite snapshot to outputPath or return export metadata and sha256.",
  parameters: TelemetryExportParams,
  success: TelemetryExportToolResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: writeDependencies,
})
  .annotate(Tool.Title, "Export telemetry snapshot")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const TelemetryToolkit = Toolkit.make(
  TelemetryOverviewTool,
  TelemetrySearchActionsTool,
  TelemetrySessionTool,
  TelemetryCostTool,
  TelemetryScopesTool,
  TelemetryExportTool,
);
