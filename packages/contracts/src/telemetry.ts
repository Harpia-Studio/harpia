import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const TELEMETRY_DEFAULT_OUTPUT_LIMIT_BYTES = 8192 as const;
export const TELEMETRY_MAX_OUTPUT_LIMIT_BYTES = 1_048_576 as const;
export const TELEMETRY_PREVIEW_MAX_CHARS = 160 as const;

export const TelemetryActionStage = Schema.Literals([
  "proposal",
  "start",
  "update",
  "approval",
  "result",
]);
export type TelemetryActionStage = typeof TelemetryActionStage.Type;

export const TelemetryStageRef = Schema.Struct({
  stage: TelemetryActionStage,
  sequence: NonNegativeInt,
  eventId: Schema.String,
  status: Schema.String,
  occurredAt: Schema.Number,
});
export type TelemetryStageRef = typeof TelemetryStageRef.Type;

export const TelemetryCostGroupBy = Schema.Literals(["session", "provider", "model"]);
export type TelemetryCostGroupBy = typeof TelemetryCostGroupBy.Type;

export const TelemetryCostBasis = Schema.Literals(["standard", "observed"]);
export type TelemetryCostBasis = typeof TelemetryCostBasis.Type;

export const TelemetryOutcomeKind = Schema.Literals(["pull_request", "issue", "custom"]);
export type TelemetryOutcomeKind = typeof TelemetryOutcomeKind.Type;

export const TelemetryOutcomeAcceptedStatus = Schema.Literals(["accepted", "pending", "rejected"]);
export type TelemetryOutcomeAcceptedStatus = typeof TelemetryOutcomeAcceptedStatus.Type;

export const TelemetryOutcomeRecord = Schema.Struct({
  outcomeId: TrimmedNonEmptyString,
  outcomeKind: TelemetryOutcomeKind,
  acceptedStatus: TelemetryOutcomeAcceptedStatus,
  threadId: TrimmedNonEmptyString,
  externalRef: Schema.NullOr(Schema.String),
});
export type TelemetryOutcomeRecord = typeof TelemetryOutcomeRecord.Type;

export const TelemetryOutcomeCreateInput = Schema.Struct({
  outcomeId: TrimmedNonEmptyString,
  outcomeKind: TelemetryOutcomeKind,
  acceptedStatus: TelemetryOutcomeAcceptedStatus,
  threadId: TrimmedNonEmptyString,
  externalRef: Schema.optional(Schema.NullOr(Schema.String)),
});
export type TelemetryOutcomeCreateInput = typeof TelemetryOutcomeCreateInput.Type;

export const TelemetryCostTokenTotals = Schema.Struct({
  inputTokens: NonNegativeInt,
  cachedInputTokens: NonNegativeInt,
  cacheCreationTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  reasoningTokens: NonNegativeInt,
});
export type TelemetryCostTokenTotals = typeof TelemetryCostTokenTotals.Type;

export const TelemetryCostAssumptionCode = Schema.Literals([
  "standard_reference_rates",
  "model_alias_mapped",
  "variant_suffix_stripped",
  "bare_model_fallback",
  "reasoning_priced_at_output_rate",
  "turn_deduplicated_by_response",
]);
export type TelemetryCostAssumptionCode = typeof TelemetryCostAssumptionCode.Type;

export const TelemetryCostAssumption = Schema.Struct({
  code: TelemetryCostAssumptionCode,
  detail: Schema.String,
  count: NonNegativeInt,
});
export type TelemetryCostAssumption = typeof TelemetryCostAssumption.Type;

export const TelemetryCostIssueCode = Schema.Literals([
  "unpriced_model",
  "conflicting_usage",
  "zero_untrusted",
  "missing_usage",
]);
export type TelemetryCostIssueCode = typeof TelemetryCostIssueCode.Type;

export const TelemetryCostIssue = Schema.Struct({
  code: TelemetryCostIssueCode,
  rowId: Schema.String,
  threadId: Schema.String,
  providerKind: Schema.String,
  modelId: Schema.String,
  sequence: NonNegativeInt,
  detail: Schema.String,
});
export type TelemetryCostIssue = typeof TelemetryCostIssue.Type;

export const TelemetryCostCoverage = Schema.Struct({
  totalRows: NonNegativeInt,
  pricedCount: NonNegativeInt,
  assumedCount: NonNegativeInt,
  unpricedCount: NonNegativeInt,
  conflictCount: NonNegativeInt,
  zeroUntrustedCount: NonNegativeInt,
  missingUsageCount: NonNegativeInt,
  deduplicatedCount: NonNegativeInt,
});
export type TelemetryCostCoverage = typeof TelemetryCostCoverage.Type;

export const TelemetryCostGroup = Schema.Struct({
  key: Schema.String,
  totalNanoUsd: Schema.String,
  totalUsd: Schema.String,
  tokens: TelemetryCostTokenTotals,
  pricedCount: NonNegativeInt,
  unpricedCount: NonNegativeInt,
  conflictCount: NonNegativeInt,
});
export type TelemetryCostGroup = typeof TelemetryCostGroup.Type;

export const TelemetryCostInput = Schema.Struct({
  sessionIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  throughSequence: Schema.optional(NonNegativeInt),
  groupBy: Schema.optional(TelemetryCostGroupBy),
  basis: Schema.optional(TelemetryCostBasis),
});
export type TelemetryCostInput = typeof TelemetryCostInput.Type;

export const TelemetryCostResult = Schema.Struct({
  accountingVersion: Schema.String,
  currency: Schema.Literal("USD"),
  basis: TelemetryCostBasis,
  pricingCatalogVersion: Schema.String,
  pricingHash: Schema.String,
  pricingAt: Schema.Number,
  throughSequence: Schema.NullOr(NonNegativeInt),
  totalNanoUsd: Schema.String,
  totalUsd: Schema.String,
  tokens: TelemetryCostTokenTotals,
  groupBy: TelemetryCostGroupBy,
  groups: Schema.Array(TelemetryCostGroup),
  coverage: TelemetryCostCoverage,
  assumptions: Schema.Array(TelemetryCostAssumption),
  issues: Schema.Array(TelemetryCostIssue),
});
export type TelemetryCostResult = typeof TelemetryCostResult.Type;

export const TelemetryOutcomeReport = Schema.Struct({
  scopeId: Schema.NullOr(Schema.String),
  cost: TelemetryCostResult,
  outcomes: Schema.Array(TelemetryOutcomeRecord),
  totalOutcomes: NonNegativeInt,
  acceptedCount: NonNegativeInt,
  pendingCount: NonNegativeInt,
  rejectedCount: NonNegativeInt,
  costPerAcceptedOutcomeNanoUsd: Schema.NullOr(Schema.String),
  costPerAcceptedOutcomeUsd: Schema.NullOr(Schema.String),
});
export type TelemetryOutcomeReport = typeof TelemetryOutcomeReport.Type;

export const TelemetryProjectorStatus = Schema.Struct({
  watermark: NonNegativeInt,
  headSequence: NonNegativeInt,
  lag: NonNegativeInt,
  running: Schema.Boolean,
});
export type TelemetryProjectorStatus = typeof TelemetryProjectorStatus.Type;

export const TelemetryOverviewActionCounts = Schema.Struct({
  total: NonNegativeInt,
  completed: NonNegativeInt,
  failed: NonNegativeInt,
  running: NonNegativeInt,
  distinctSessions: NonNegativeInt,
  distinctTools: NonNegativeInt,
});
export type TelemetryOverviewActionCounts = typeof TelemetryOverviewActionCounts.Type;

export const TelemetryOverviewOutcomeSummary = Schema.Struct({
  totalScopes: NonNegativeInt,
  totalOutcomes: NonNegativeInt,
  acceptedOutcomes: NonNegativeInt,
  pendingOutcomes: NonNegativeInt,
  rejectedOutcomes: NonNegativeInt,
  costPerAcceptedOutcomeNanoUsd: Schema.NullOr(Schema.String),
  costPerAcceptedOutcomeUsd: Schema.NullOr(Schema.String),
});
export type TelemetryOverviewOutcomeSummary = typeof TelemetryOverviewOutcomeSummary.Type;

export const TelemetryOverviewInput = Schema.Struct({
  throughSequence: Schema.optional(NonNegativeInt),
  groupBy: Schema.optional(TelemetryCostGroupBy),
  basis: Schema.optional(TelemetryCostBasis),
});
export type TelemetryOverviewInput = typeof TelemetryOverviewInput.Type;

export const TelemetryOverviewResult = Schema.Struct({
  projector: TelemetryProjectorStatus,
  actionCounts: TelemetryOverviewActionCounts,
  cost: TelemetryCostResult,
  outcomes: TelemetryOverviewOutcomeSummary,
  ftsAvailable: Schema.Boolean,
});
export type TelemetryOverviewResult = typeof TelemetryOverviewResult.Type;

export const TelemetryActionSummary = Schema.Struct({
  seqId: NonNegativeInt,
  id: Schema.String,
  threadId: Schema.String,
  runId: Schema.NullOr(Schema.String),
  turnId: Schema.NullOr(Schema.String),
  providerKind: Schema.String,
  toolName: Schema.String,
  status: Schema.String,
  inputPreview: Schema.NullOr(Schema.String),
  outputPreview: Schema.NullOr(Schema.String),
  exitCode: Schema.NullOr(Schema.Number),
  durationMs: Schema.NullOr(NonNegativeInt),
  startedAt: Schema.NullOr(Schema.Number),
  finishedAt: Schema.NullOr(Schema.Number),
  startSequence: NonNegativeInt,
  endSequence: NonNegativeInt,
  stageCount: NonNegativeInt,
});
export type TelemetryActionSummary = typeof TelemetryActionSummary.Type;

export const TelemetryActionsSearchInput = Schema.Struct({
  query: Schema.optional(Schema.String),
  toolName: Schema.optional(TrimmedNonEmptyString),
  status: Schema.optional(TrimmedNonEmptyString),
  threadId: Schema.optional(TrimmedNonEmptyString),
  throughSequence: Schema.optional(NonNegativeInt),
  afterSequence: Schema.optional(NonNegativeInt),
  limit: Schema.optional(NonNegativeInt),
});
export type TelemetryActionsSearchInput = typeof TelemetryActionsSearchInput.Type;

export const TelemetryActionsSearchResult = Schema.Struct({
  items: Schema.Array(TelemetryActionSummary),
  nextAfterSequence: Schema.NullOr(NonNegativeInt),
  hasMore: Schema.Boolean,
  ftsAvailable: Schema.Boolean,
});
export type TelemetryActionsSearchResult = typeof TelemetryActionsSearchResult.Type;

export const TelemetryScrubbedField = Schema.Struct({
  text: Schema.String,
  redactedCount: NonNegativeInt,
  truncated: Schema.Boolean,
  originalBytes: NonNegativeInt,
  finalBytes: NonNegativeInt,
});
export type TelemetryScrubbedField = typeof TelemetryScrubbedField.Type;

export const TelemetryActionDetailInput = Schema.Struct({
  actionId: TrimmedNonEmptyString,
  includeInput: Schema.optional(Schema.Boolean),
  includeOutput: Schema.optional(Schema.Boolean),
  outputLimitBytes: Schema.optional(NonNegativeInt),
  throughSequence: Schema.optional(NonNegativeInt),
});
export type TelemetryActionDetailInput = typeof TelemetryActionDetailInput.Type;

export const TelemetryActionDetailResult = Schema.Struct({
  seqId: NonNegativeInt,
  id: Schema.String,
  threadId: Schema.String,
  runId: Schema.NullOr(Schema.String),
  turnId: Schema.NullOr(Schema.String),
  providerKind: Schema.String,
  toolName: Schema.String,
  status: Schema.String,
  input: Schema.NullOr(TelemetryScrubbedField),
  output: Schema.NullOr(TelemetryScrubbedField),
  exitCode: Schema.NullOr(Schema.Number),
  durationMs: Schema.NullOr(NonNegativeInt),
  startedAt: Schema.NullOr(Schema.Number),
  finishedAt: Schema.NullOr(Schema.Number),
  startSequence: NonNegativeInt,
  endSequence: NonNegativeInt,
  stages: Schema.Array(TelemetryStageRef),
});
export type TelemetryActionDetailResult = typeof TelemetryActionDetailResult.Type;

export const TelemetrySessionTimelineInput = Schema.Struct({
  threadId: TrimmedNonEmptyString,
  throughSequence: Schema.optional(NonNegativeInt),
  afterSequence: Schema.optional(NonNegativeInt),
  limit: Schema.optional(NonNegativeInt),
});
export type TelemetrySessionTimelineInput = typeof TelemetrySessionTimelineInput.Type;

export const TelemetrySessionSummary = Schema.Struct({
  actionCount: NonNegativeInt,
  failedActionCount: NonNegativeInt,
  totalDurationMs: NonNegativeInt,
  firstSequence: Schema.NullOr(NonNegativeInt),
  lastSequence: Schema.NullOr(NonNegativeInt),
  startedAt: Schema.NullOr(Schema.Number),
  finishedAt: Schema.NullOr(Schema.Number),
  providers: Schema.Array(Schema.String),
  tools: Schema.Array(Schema.String),
});
export type TelemetrySessionSummary = typeof TelemetrySessionSummary.Type;

export const TelemetrySessionTimelineResult = Schema.Struct({
  threadId: Schema.String,
  throughSequence: Schema.NullOr(NonNegativeInt),
  summary: TelemetrySessionSummary,
  actions: Schema.Array(TelemetryActionSummary),
  nextAfterSequence: Schema.NullOr(NonNegativeInt),
  hasMore: Schema.Boolean,
  cost: TelemetryCostResult,
});
export type TelemetrySessionTimelineResult = typeof TelemetrySessionTimelineResult.Type;

export const TelemetryScopeSummary = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  sessionIds: Schema.Array(Schema.String),
  throughSequence: NonNegativeInt,
  accountingVersion: Schema.String,
  pricingHash: Schema.String,
  pricingAt: Schema.Number,
  outcomesHash: Schema.NullOr(Schema.String),
  manifestSha256: Schema.String,
  createdAt: Schema.Number,
  outcomes: Schema.Array(TelemetryOutcomeRecord),
});
export type TelemetryScopeSummary = typeof TelemetryScopeSummary.Type;

export const TelemetryScopeCreateInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  sessionIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  throughSequence: Schema.optional(NonNegativeInt),
  pricingAt: Schema.optional(Schema.Number),
  outcomes: Schema.optional(Schema.Array(TelemetryOutcomeCreateInput)),
  collectThreadOutcomes: Schema.optional(Schema.Boolean),
});
export type TelemetryScopeCreateInput = typeof TelemetryScopeCreateInput.Type;

export const TelemetryScopeListInput = Schema.Struct({
  afterName: Schema.optional(Schema.String),
  limit: Schema.optional(NonNegativeInt),
});
export type TelemetryScopeListInput = typeof TelemetryScopeListInput.Type;

export const TelemetryScopeListResult = Schema.Struct({
  scopes: Schema.Array(TelemetryScopeSummary),
  nextCursor: Schema.NullOr(Schema.String),
});
export type TelemetryScopeListResult = typeof TelemetryScopeListResult.Type;

export const TelemetryScopeGetInput = Schema.Struct({
  nameOrId: TrimmedNonEmptyString,
  groupBy: Schema.optional(TelemetryCostGroupBy),
  basis: Schema.optional(TelemetryCostBasis),
});
export type TelemetryScopeGetInput = typeof TelemetryScopeGetInput.Type;

export const TelemetryScopeReportResult = Schema.Struct({
  scope: TelemetryScopeSummary,
  report: TelemetryOutcomeReport,
});
export type TelemetryScopeReportResult = typeof TelemetryScopeReportResult.Type;

export const TelemetryExportCounts = Schema.Struct({
  actions: NonNegativeInt,
  costLedger: NonNegativeInt,
  scopes: NonNegativeInt,
  scopeOutcomes: NonNegativeInt,
});
export type TelemetryExportCounts = typeof TelemetryExportCounts.Type;

export const TelemetryExportAtelInput = Schema.Struct({
  scopeNameOrId: Schema.optional(TrimmedNonEmptyString),
  sessionIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  throughSequence: Schema.optional(NonNegativeInt),
  projectName: Schema.optional(TrimmedNonEmptyString),
});
export type TelemetryExportAtelInput = typeof TelemetryExportAtelInput.Type;

export const TelemetryExportAtelResult = Schema.Struct({
  relativeUrl: Schema.String,
  expiresAt: Schema.Number,
  filename: Schema.String,
  sha256: Schema.String,
  byteLength: NonNegativeInt,
  counts: TelemetryExportCounts,
});
export type TelemetryExportAtelResult = typeof TelemetryExportAtelResult.Type;

export const TelemetryExportAtelLocalInput = Schema.Struct({
  scopeNameOrId: Schema.optional(TrimmedNonEmptyString),
  sessionIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  throughSequence: Schema.optional(NonNegativeInt),
  projectName: Schema.optional(TrimmedNonEmptyString),
  outputPath: TrimmedNonEmptyString,
});
export type TelemetryExportAtelLocalInput = typeof TelemetryExportAtelLocalInput.Type;

export const TelemetryExportAtelLocalResult = Schema.Struct({
  outputPath: Schema.String,
  filename: Schema.String,
  sha256: Schema.String,
  byteLength: NonNegativeInt,
  counts: TelemetryExportCounts,
});
export type TelemetryExportAtelLocalResult = typeof TelemetryExportAtelLocalResult.Type;

export const TelemetryRpcErrorCode = Schema.Literals([
  "unavailable",
  "not_found",
  "invalid_input",
  "duplicate_name",
  "conflicting_outcome",
  "file_exists",
  "storage_error",
  "export_failed",
]);
export type TelemetryRpcErrorCode = typeof TelemetryRpcErrorCode.Type;

export class TelemetryRpcError extends Schema.TaggedError<TelemetryRpcError>()(
  "TelemetryRpcError",
  {
    code: TelemetryRpcErrorCode,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Telemetry RPC error (${this.code}): ${this.detail}`;
  }
}
