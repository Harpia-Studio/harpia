import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import {
  DEFAULT_TELEMETRY_PRICING_CATALOG,
  computePricingCatalogHash,
  computeTokenCostNanoUsd,
  divideNanoUsdByCount,
  formatCostPerOutcomeUsd,
  formatNanoUsd,
  lookupTelemetryRate,
  mergeLiteLlmDocumentIntoCatalog,
  validatePricingCatalog,
  type TelemetryPricingCatalog,
} from "./TelemetryPricing.ts";

export const TELEMETRY_ACCOUNTING_VERSION = "2" as const;

export type TelemetryCostGroupBy = "session" | "provider" | "model";
export type TelemetryCostBasis = "standard" | "observed";
export type TelemetryOutcomeKind = "pull_request" | "issue" | "custom";
export type TelemetryOutcomeAcceptedStatus = "accepted" | "pending" | "rejected";

export class TelemetryCostError extends Schema.TaggedError<TelemetryCostError>()(
  "TelemetryCostError",
  {
    code: Schema.Literals([
      "invalid_pricing_catalog",
      "conflicting_outcome",
      "scope_not_found",
      "storage_error",
    ]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Telemetry cost error (${this.code}): ${this.detail}`;
  }
}

export interface ComputeTelemetryCostInput {
  readonly sessionIds?: ReadonlyArray<string> | undefined;
  readonly throughSequence?: number | undefined;
  readonly groupBy?: TelemetryCostGroupBy | undefined;
  readonly pricingCatalog?: TelemetryPricingCatalog | undefined;
  readonly pricingAt?: number | undefined;
  readonly basis?: TelemetryCostBasis | undefined;
}

export interface TelemetryCostTokenTotals {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
}

export interface TelemetryCostAssumption {
  readonly code:
    | "standard_reference_rates"
    | "model_alias_mapped"
    | "variant_suffix_stripped"
    | "bare_model_fallback"
    | "reasoning_priced_at_output_rate"
    | "turn_deduplicated_by_response";
  readonly detail: string;
  readonly count: number;
}

export interface TelemetryCostIssue {
  readonly code: "unpriced_model" | "conflicting_usage" | "zero_untrusted" | "missing_usage";
  readonly rowId: string;
  readonly threadId: string;
  readonly providerKind: string;
  readonly modelId: string;
  readonly sequence: number;
  readonly detail: string;
}

export interface TelemetryCostCoverage {
  readonly totalRows: number;
  readonly pricedCount: number;
  readonly assumedCount: number;
  readonly unpricedCount: number;
  readonly conflictCount: number;
  readonly zeroUntrustedCount: number;
  readonly missingUsageCount: number;
  readonly deduplicatedCount: number;
}

export interface TelemetryCostGroup {
  readonly key: string;
  readonly totalNanoUsd: string;
  readonly totalUsd: string;
  readonly tokens: TelemetryCostTokenTotals;
  readonly pricedCount: number;
  readonly unpricedCount: number;
  readonly conflictCount: number;
}

export interface TelemetryCostReport {
  readonly accountingVersion: typeof TELEMETRY_ACCOUNTING_VERSION;
  readonly currency: "USD";
  readonly basis: TelemetryCostBasis;
  readonly pricingCatalogVersion: string;
  readonly pricingHash: string;
  readonly pricingAt: number;
  readonly throughSequence: number | null;
  readonly totalNanoUsd: string;
  readonly totalUsd: string;
  readonly tokens: TelemetryCostTokenTotals;
  readonly groupBy: TelemetryCostGroupBy;
  readonly groups: ReadonlyArray<TelemetryCostGroup>;
  readonly coverage: TelemetryCostCoverage;
  readonly assumptions: ReadonlyArray<TelemetryCostAssumption>;
  readonly issues: ReadonlyArray<TelemetryCostIssue>;
}

export interface TelemetryOutcomeInput {
  readonly outcomeId: string;
  readonly outcomeKind: TelemetryOutcomeKind;
  readonly acceptedStatus: TelemetryOutcomeAcceptedStatus;
  readonly threadId: string;
  readonly externalRef?: string | null | undefined;
}

export interface ComputeTelemetryOutcomeReportInput {
  readonly scopeId?: string | undefined;
  readonly sessionIds?: ReadonlyArray<string> | undefined;
  readonly throughSequence?: number | undefined;
  readonly groupBy?: TelemetryCostGroupBy | undefined;
  readonly outcomes?: ReadonlyArray<TelemetryOutcomeInput> | undefined;
  readonly pricingCatalog?: TelemetryPricingCatalog | undefined;
  readonly pricingAt?: number | undefined;
  readonly basis?: TelemetryCostBasis | undefined;
}

export interface TelemetryOutcomeReport {
  readonly scopeId: string | null;
  readonly cost: TelemetryCostReport;
  readonly outcomes: ReadonlyArray<TelemetryOutcomeInput>;
  readonly totalOutcomes: number;
  readonly acceptedCount: number;
  readonly pendingCount: number;
  readonly rejectedCount: number;
  readonly costPerAcceptedOutcomeNanoUsd: string | null;
  readonly costPerAcceptedOutcomeUsd: string | null;
}

export interface TelemetryCostEngineShape {
  readonly computeCost: (
    input?: ComputeTelemetryCostInput,
  ) => Effect.Effect<TelemetryCostReport, TelemetryCostError>;
  readonly computeOutcomeReport: (
    input?: ComputeTelemetryOutcomeReportInput,
  ) => Effect.Effect<TelemetryOutcomeReport, TelemetryCostError>;
}

interface CostLedgerRow {
  readonly id: string;
  readonly thread_id: string;
  readonly run_id: string | null;
  readonly turn_id: string | null;
  readonly provider_kind: string;
  readonly model_id: string;
  readonly scope_kind: string;
  readonly response_or_turn_key: string;
  readonly input_tokens: number;
  readonly cached_input_tokens: number;
  readonly cache_creation_tokens: number;
  readonly output_tokens: number;
  readonly reasoning_tokens: number;
  readonly usage_status: string;
  readonly conflict_flag: number;
  readonly sequence: number;
  readonly recorded_at: number;
}

interface ScopeLookupRow {
  readonly id: string;
  readonly session_ids_json: string;
  readonly through_sequence: number;
  readonly pricing_catalog_json: string;
  readonly pricing_at: number;
}

interface ScopeOutcomeRow {
  readonly outcome_id: string;
  readonly outcome_kind: string;
  readonly accepted_status: string;
  readonly thread_id: string;
  readonly external_ref: string | null;
}

interface MutableGroupBucket {
  nanoUsd: bigint;
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  pricedCount: number;
  unpricedCount: number;
  conflictCount: number;
}

function emptyTokenTotals(): TelemetryCostTokenTotals {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  };
}

/**
 * Deduplicates identical outcome records by `outcomeId` and rejects conflicting statuses or metadata.
 */
export function normalizeAndValidateOutcomes(
  outcomes: ReadonlyArray<TelemetryOutcomeInput>,
): Effect.Effect<ReadonlyArray<TelemetryOutcomeInput>, TelemetryCostError> {
  return Effect.suspend(() => {
    const byId = new Map<string, TelemetryOutcomeInput>();
    for (const raw of outcomes) {
      const normalized: TelemetryOutcomeInput = {
        outcomeId: raw.outcomeId.trim(),
        outcomeKind: raw.outcomeKind,
        acceptedStatus: raw.acceptedStatus,
        threadId: raw.threadId.trim(),
        externalRef: raw.externalRef ?? null,
      };
      if (normalized.outcomeId.length === 0) {
        return Effect.fail(
          new TelemetryCostError({
            code: "conflicting_outcome",
            detail: "Outcome id must be non-empty.",
          }),
        );
      }
      const existing = byId.get(normalized.outcomeId);
      if (existing !== undefined) {
        if (
          existing.acceptedStatus !== normalized.acceptedStatus ||
          existing.outcomeKind !== normalized.outcomeKind ||
          existing.threadId !== normalized.threadId ||
          (existing.externalRef ?? null) !== (normalized.externalRef ?? null)
        ) {
          return Effect.fail(
            new TelemetryCostError({
              code: "conflicting_outcome",
              detail: `Conflicting outcome definition for "${normalized.outcomeId}" (${existing.acceptedStatus} vs ${normalized.acceptedStatus}).`,
            }),
          );
        }
        continue;
      }
      byId.set(normalized.outcomeId, normalized);
    }
    const sorted = [...byId.values()].toSorted((a, b) =>
      a.outcomeId < b.outcomeId ? -1 : a.outcomeId > b.outcomeId ? 1 : 0,
    );
    return Effect.succeed(sorted);
  });
}

function groupKeyForRow(row: CostLedgerRow, groupBy: TelemetryCostGroupBy): string {
  switch (groupBy) {
    case "session":
      return row.thread_id;
    case "provider":
      return row.provider_kind;
    case "model":
      return row.model_id;
  }
}

function getOrCreateBucket(
  buckets: Map<string, MutableGroupBucket>,
  key: string,
): MutableGroupBucket {
  let bucket = buckets.get(key);
  if (bucket === undefined) {
    bucket = {
      nanoUsd: 0n,
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      pricedCount: 0,
      unpricedCount: 0,
      conflictCount: 0,
    };
    buckets.set(key, bucket);
  }
  return bucket;
}

const decodeStringArrayJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const queryLedgerRows = (
    sessionIds: ReadonlyArray<string> | undefined,
    throughSequence: number | undefined,
  ): Effect.Effect<ReadonlyArray<CostLedgerRow>, TelemetryCostError> => {
    if (sessionIds !== undefined && sessionIds.length === 0) {
      return Effect.succeed([]);
    }
    const normalizedSessions =
      sessionIds === undefined ? undefined : [...new Set(sessionIds.map((id) => id.trim()))];
    if (normalizedSessions !== undefined && normalizedSessions.length === 0) {
      return Effect.succeed([]);
    }

    const queryEffect =
      normalizedSessions === undefined
        ? throughSequence === undefined
          ? sql<CostLedgerRow>`
              SELECT
                id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
                response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
                output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at
              FROM (
                SELECT
                  id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
                  response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
                  output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at,
                  ROW_NUMBER() OVER (
                    PARTITION BY
                      scope_kind,
                      CASE WHEN scope_kind = 'response' THEN provider_kind ELSE thread_id END,
                      response_or_turn_key
                    ORDER BY sequence DESC, id DESC
                  ) AS rn
                FROM telemetry_cost_ledger
              )
              WHERE rn = 1
              ORDER BY sequence ASC, id ASC
            `
          : sql<CostLedgerRow>`
              SELECT
                id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
                response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
                output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at
              FROM (
                SELECT
                  id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
                  response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
                  output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at,
                  ROW_NUMBER() OVER (
                    PARTITION BY
                      scope_kind,
                      CASE WHEN scope_kind = 'response' THEN provider_kind ELSE thread_id END,
                      response_or_turn_key
                    ORDER BY sequence DESC, id DESC
                  ) AS rn
                FROM telemetry_cost_ledger
                WHERE sequence <= ${throughSequence}
              )
              WHERE rn = 1
              ORDER BY sequence ASC, id ASC
            `
        : throughSequence === undefined
          ? sql<CostLedgerRow>`
              SELECT
                id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
                response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
                output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at
              FROM (
                SELECT
                  id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
                  response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
                  output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at,
                  ROW_NUMBER() OVER (
                    PARTITION BY
                      scope_kind,
                      CASE WHEN scope_kind = 'response' THEN provider_kind ELSE thread_id END,
                      response_or_turn_key
                    ORDER BY sequence DESC, id DESC
                  ) AS rn
                FROM telemetry_cost_ledger
                WHERE ${sql.in("thread_id", normalizedSessions)}
              )
              WHERE rn = 1
              ORDER BY sequence ASC, id ASC
            `
          : sql<CostLedgerRow>`
              SELECT
                id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
                response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
                output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at
              FROM (
                SELECT
                  id, thread_id, run_id, turn_id, provider_kind, model_id, scope_kind,
                  response_or_turn_key, input_tokens, cached_input_tokens, cache_creation_tokens,
                  output_tokens, reasoning_tokens, usage_status, conflict_flag, sequence, recorded_at,
                  ROW_NUMBER() OVER (
                    PARTITION BY
                      scope_kind,
                      CASE WHEN scope_kind = 'response' THEN provider_kind ELSE thread_id END,
                      response_or_turn_key
                    ORDER BY sequence DESC, id DESC
                  ) AS rn
                FROM telemetry_cost_ledger
                WHERE ${sql.in("thread_id", normalizedSessions)}
                  AND sequence <= ${throughSequence}
              )
              WHERE rn = 1
              ORDER BY sequence ASC, id ASC
            `;

    return queryEffect.pipe(
      Effect.mapError(
        (cause) =>
          new TelemetryCostError({
            code: "storage_error",
            detail: "Failed to query telemetry_cost_ledger.",
            cause,
          }),
      ),
    );
  };

  const configOption = yield* Effect.serviceOption(ServerConfig);
  const fileSystemOption = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOption = yield* Effect.serviceOption(Path.Path);
  const ratesCachePath =
    Option.isSome(configOption) && Option.isSome(pathOption)
      ? pathOption.value.join(configOption.value.stateDir, "usage-model-rates.json")
      : null;

  let cachedLiveCatalog: {
    readonly mtimeMs: number;
    readonly size: number;
    readonly catalog: TelemetryPricingCatalog;
  } | null = null;

  const resolveDefaultCatalog = Effect.fnUntraced(function* () {
    if (ratesCachePath === null || Option.isNone(fileSystemOption)) {
      return DEFAULT_TELEMETRY_PRICING_CATALOG;
    }
    const fs = fileSystemOption.value;
    const statOpt = yield* fs.stat(ratesCachePath).pipe(Effect.option);
    if (Option.isNone(statOpt)) {
      return DEFAULT_TELEMETRY_PRICING_CATALOG;
    }
    const mtimeMs = Option.isSome(statOpt.value.mtime) ? statOpt.value.mtime.value.getTime() : 0;
    const size = Number(statOpt.value.size);
    if (
      cachedLiveCatalog !== null &&
      cachedLiveCatalog.mtimeMs === mtimeMs &&
      cachedLiveCatalog.size === size
    ) {
      return cachedLiveCatalog.catalog;
    }
    const rawText = yield* fs.readFileString(ratesCachePath).pipe(Effect.option);
    if (Option.isNone(rawText)) {
      return DEFAULT_TELEMETRY_PRICING_CATALOG;
    }
    const parsed = yield* decodeUnknownJson(rawText.value).pipe(Effect.option);
    if (Option.isNone(parsed) || typeof parsed.value !== "object" || parsed.value === null) {
      return DEFAULT_TELEMETRY_PRICING_CATALOG;
    }
    const envelope = parsed.value as Record<string, unknown>;
    const ratesDoc =
      typeof envelope.rates === "object" && envelope.rates !== null
        ? (envelope.rates as Record<string, unknown>)
        : envelope;
    const merged = mergeLiteLlmDocumentIntoCatalog(DEFAULT_TELEMETRY_PRICING_CATALOG, ratesDoc);
    cachedLiveCatalog = { mtimeMs, size, catalog: merged };
    return merged;
  });

  const computeCost: TelemetryCostEngineShape["computeCost"] = Effect.fn(
    "TelemetryCostEngine.computeCost",
  )(function* (input: ComputeTelemetryCostInput = {}) {
    const catalog = input.pricingCatalog ?? (yield* resolveDefaultCatalog());
    const validationErrors = validatePricingCatalog(catalog);
    if (validationErrors.length > 0) {
      return yield* new TelemetryCostError({
        code: "invalid_pricing_catalog",
        detail: validationErrors.join("; "),
      });
    }

    const groupBy: TelemetryCostGroupBy = input.groupBy ?? "model";
    const basis: TelemetryCostBasis = input.basis ?? "standard";
    const pricingAt = input.pricingAt ?? (yield* Clock.currentTimeMillis);
    const pricingHash = computePricingCatalogHash(catalog);
    const throughSequence = input.throughSequence ?? null;

    const rows = yield* queryLedgerRows(input.sessionIds, input.throughSequence);

    // Identify (thread_id, turn_id) keys that already have authoritative response-scoped rows
    // so turn-scoped fallback rows for the same turn are deduplicated and never double-counted.
    const responseTurns = new Set<string>();
    for (const row of rows) {
      if (row.scope_kind === "response" && row.turn_id !== null && row.turn_id.length > 0) {
        responseTurns.add(`${row.thread_id}\u0000${row.turn_id}`);
      }
    }

    let totalNanoUsd = 0n;
    let totalInput = 0;
    let totalCachedInput = 0;
    let totalCacheCreation = 0;
    let totalOutput = 0;
    let totalReasoning = 0;

    let pricedCount = 0;
    let assumedCount = 0;
    let unpricedCount = 0;
    let conflictCount = 0;
    let zeroUntrustedCount = 0;
    let missingUsageCount = 0;
    let deduplicatedCount = 0;

    const buckets = new Map<string, MutableGroupBucket>();
    const issues: Array<TelemetryCostIssue> = [];
    const assumptionCounts = new Map<
      TelemetryCostAssumption["code"],
      { detail: string; count: number }
    >();

    const recordAssumption = (code: TelemetryCostAssumption["code"], detail: string) => {
      const existing = assumptionCounts.get(code);
      if (existing === undefined) {
        assumptionCounts.set(code, { detail, count: 1 });
      } else {
        existing.count += 1;
      }
    };

    for (const row of rows) {
      if (
        row.scope_kind === "turn" &&
        row.turn_id !== null &&
        row.turn_id.length > 0 &&
        responseTurns.has(`${row.thread_id}\u0000${row.turn_id}`)
      ) {
        deduplicatedCount += 1;
        recordAssumption(
          "turn_deduplicated_by_response",
          "Turn-scoped ledger rows overlapped response-scoped rows for the same turn and were deduplicated.",
        );
        continue;
      }

      const bucket = getOrCreateBucket(buckets, groupKeyForRow(row, groupBy));

      if (row.conflict_flag !== 0) {
        conflictCount += 1;
        bucket.conflictCount += 1;
        issues.push({
          code: "conflicting_usage",
          rowId: row.id,
          threadId: row.thread_id,
          providerKind: row.provider_kind,
          modelId: row.model_id,
          sequence: row.sequence,
          detail: `Excluded conflicting duplicate response usage for key "${row.response_or_turn_key}".`,
        });
        continue;
      }

      if (row.usage_status === "zero_untrusted") {
        zeroUntrustedCount += 1;
        issues.push({
          code: "zero_untrusted",
          rowId: row.id,
          threadId: row.thread_id,
          providerKind: row.provider_kind,
          modelId: row.model_id,
          sequence: row.sequence,
          detail: "Provider reported zero tokens without local-command confirmation.",
        });
        continue;
      }

      if (row.usage_status === "missing") {
        missingUsageCount += 1;
        issues.push({
          code: "missing_usage",
          rowId: row.id,
          threadId: row.thread_id,
          providerKind: row.provider_kind,
          modelId: row.model_id,
          sequence: row.sequence,
          detail: "Token usage was unavailable for this turn.",
        });
        continue;
      }

      totalInput += row.input_tokens;
      totalCachedInput += row.cached_input_tokens;
      totalCacheCreation += row.cache_creation_tokens;
      totalOutput += row.output_tokens;
      totalReasoning += row.reasoning_tokens;

      bucket.inputTokens += row.input_tokens;
      bucket.cachedInputTokens += row.cached_input_tokens;
      bucket.cacheCreationTokens += row.cache_creation_tokens;
      bucket.outputTokens += row.output_tokens;
      bucket.reasoningTokens += row.reasoning_tokens;

      const lookupTimestamp = input.pricingAt ?? row.recorded_at;
      const rateHit = lookupTelemetryRate(catalog, row.model_id, lookupTimestamp);
      if (rateHit === null) {
        unpricedCount += 1;
        bucket.unpricedCount += 1;
        issues.push({
          code: "unpriced_model",
          rowId: row.id,
          threadId: row.thread_id,
          providerKind: row.provider_kind,
          modelId: row.model_id,
          sequence: row.sequence,
          detail: `No active pricing rate for model "${row.model_id}" in catalog ${catalog.version}.`,
        });
        continue;
      }

      const cost = computeTokenCostNanoUsd(
        {
          inputTokens: row.input_tokens,
          cachedInputTokens: row.cached_input_tokens,
          cacheCreationTokens: row.cache_creation_tokens,
          outputTokens: row.output_tokens,
          reasoningTokens: row.reasoning_tokens,
        },
        rateHit.entry,
      );

      totalNanoUsd += cost.totalNanoUsd;
      bucket.nanoUsd += cost.totalNanoUsd;
      pricedCount += 1;
      bucket.pricedCount += 1;

      let rowHasAssumption = false;
      if (basis === "standard") {
        rowHasAssumption = true;
        recordAssumption(
          "standard_reference_rates",
          `Valued observed tokens using standard API-equivalent reference catalog ${catalog.version}.`,
        );
      }
      if (rateHit.variantStripped) {
        rowHasAssumption = true;
        recordAssumption(
          "variant_suffix_stripped",
          "Stripped bracketed model context variant suffixes (e.g. [1m]) to match base catalog rates.",
        );
      }
      if (rateHit.resolution === "alias") {
        rowHasAssumption = true;
        recordAssumption(
          "model_alias_mapped",
          "Mapped dated or alternate model aliases to canonical catalog entries.",
        );
      } else if (rateHit.resolution === "bare_name") {
        rowHasAssumption = true;
        recordAssumption(
          "bare_model_fallback",
          "Matched provider-qualified model ids against canonical bare catalog model rates.",
        );
      }
      if (row.reasoning_tokens > 0 && rateHit.entry.reasoningUsdPerMillion === undefined) {
        rowHasAssumption = true;
        recordAssumption(
          "reasoning_priced_at_output_rate",
          "Priced reasoning tokens at the model's output token rate where no separate reasoning rate is published.",
        );
      }
      if (rowHasAssumption) {
        assumedCount += 1;
      }
    }

    const groups: Array<TelemetryCostGroup> = [...buckets.entries()]
      .map(([key, bucket]) => ({
        key,
        totalNanoUsd: bucket.nanoUsd.toString(),
        totalUsd: formatNanoUsd(bucket.nanoUsd, 8),
        tokens: {
          inputTokens: bucket.inputTokens,
          cachedInputTokens: bucket.cachedInputTokens,
          cacheCreationTokens: bucket.cacheCreationTokens,
          outputTokens: bucket.outputTokens,
          reasoningTokens: bucket.reasoningTokens,
        },
        pricedCount: bucket.pricedCount,
        unpricedCount: bucket.unpricedCount,
        conflictCount: bucket.conflictCount,
      }))
      .toSorted((a, b) => {
        const diff = BigInt(b.totalNanoUsd) - BigInt(a.totalNanoUsd);
        if (diff !== 0n) return diff > 0n ? 1 : -1;
        return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
      });

    const assumptions: Array<TelemetryCostAssumption> = [...assumptionCounts.entries()]
      .map(([code, entry]) => ({
        code,
        detail: entry.detail,
        count: entry.count,
      }))
      .toSorted((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));

    return {
      accountingVersion: TELEMETRY_ACCOUNTING_VERSION,
      currency: "USD",
      basis,
      pricingCatalogVersion: catalog.version,
      pricingHash,
      pricingAt,
      throughSequence,
      totalNanoUsd: totalNanoUsd.toString(),
      totalUsd: formatNanoUsd(totalNanoUsd, 8),
      tokens:
        rows.length === 0
          ? emptyTokenTotals()
          : {
              inputTokens: totalInput,
              cachedInputTokens: totalCachedInput,
              cacheCreationTokens: totalCacheCreation,
              outputTokens: totalOutput,
              reasoningTokens: totalReasoning,
            },
      groupBy,
      groups,
      coverage: {
        totalRows: rows.length,
        pricedCount,
        assumedCount,
        unpricedCount,
        conflictCount,
        zeroUntrustedCount,
        missingUsageCount,
        deduplicatedCount,
      },
      assumptions,
      issues,
    } satisfies TelemetryCostReport;
  });

  const computeOutcomeReport: TelemetryCostEngineShape["computeOutcomeReport"] = Effect.fn(
    "TelemetryCostEngine.computeOutcomeReport",
  )(function* (input: ComputeTelemetryOutcomeReportInput = {}) {
    let sessionIds = input.sessionIds;
    let throughSequence = input.throughSequence;
    let pricingCatalog = input.pricingCatalog;
    let pricingAt = input.pricingAt;
    let rawOutcomes = input.outcomes;
    const scopeId = input.scopeId ?? null;

    if (scopeId !== null) {
      const scopeRows = yield* sql<ScopeLookupRow>`
        SELECT id, session_ids_json, through_sequence, pricing_catalog_json, pricing_at
        FROM telemetry_scopes
        WHERE id = ${scopeId} OR name = ${scopeId}
        LIMIT 1
      `.pipe(
        Effect.mapError(
          (cause) =>
            new TelemetryCostError({
              code: "storage_error",
              detail: `Failed to load telemetry scope "${scopeId}".`,
              cause,
            }),
        ),
      );
      const scopeRow = scopeRows[0];
      if (scopeRow === undefined) {
        return yield* new TelemetryCostError({
          code: "scope_not_found",
          detail: `Telemetry scope "${scopeId}" not found.`,
        });
      }
      if (sessionIds === undefined) {
        sessionIds = yield* decodeStringArrayJson(scopeRow.session_ids_json).pipe(
          Effect.mapError(
            (cause) =>
              new TelemetryCostError({
                code: "storage_error",
                detail: `Failed to decode session_ids_json for scope "${scopeRow.id}".`,
                cause,
              }),
          ),
        );
      }
      if (throughSequence === undefined) {
        throughSequence = scopeRow.through_sequence;
      }
      if (pricingCatalog === undefined) {
        pricingCatalog = (yield* decodeUnknownJson(scopeRow.pricing_catalog_json).pipe(
          Effect.mapError(
            (cause) =>
              new TelemetryCostError({
                code: "storage_error",
                detail: `Failed to decode pricing_catalog_json for scope "${scopeRow.id}".`,
                cause,
              }),
          ),
        )) as TelemetryPricingCatalog;
      }
      if (pricingAt === undefined) {
        pricingAt = scopeRow.pricing_at;
      }
      if (rawOutcomes === undefined) {
        const outcomeRows = yield* sql<ScopeOutcomeRow>`
          SELECT outcome_id, outcome_kind, accepted_status, thread_id, external_ref
          FROM telemetry_scope_outcomes
          WHERE scope_id = ${scopeRow.id}
          ORDER BY outcome_id ASC
        `.pipe(
          Effect.mapError(
            (cause) =>
              new TelemetryCostError({
                code: "storage_error",
                detail: `Failed to load outcomes for telemetry scope "${scopeRow.id}".`,
                cause,
              }),
          ),
        );
        rawOutcomes = outcomeRows.map((row) => ({
          outcomeId: row.outcome_id,
          outcomeKind: row.outcome_kind as TelemetryOutcomeKind,
          acceptedStatus: row.accepted_status as TelemetryOutcomeAcceptedStatus,
          threadId: row.thread_id,
          externalRef: row.external_ref,
        }));
      }
    }

    const outcomes = yield* normalizeAndValidateOutcomes(rawOutcomes ?? []);
    const cost = yield* computeCost({
      sessionIds,
      throughSequence,
      groupBy: input.groupBy,
      pricingCatalog,
      pricingAt,
      basis: input.basis,
    });

    let acceptedCount = 0;
    let pendingCount = 0;
    let rejectedCount = 0;
    for (const outcome of outcomes) {
      switch (outcome.acceptedStatus) {
        case "accepted":
          acceptedCount += 1;
          break;
        case "pending":
          pendingCount += 1;
          break;
        case "rejected":
          rejectedCount += 1;
          break;
      }
    }

    const totalNanoUsd = BigInt(cost.totalNanoUsd);
    const perOutcomeNano = divideNanoUsdByCount(totalNanoUsd, acceptedCount);
    const perOutcomeUsd = formatCostPerOutcomeUsd(totalNanoUsd, acceptedCount, 8);

    return {
      scopeId,
      cost,
      outcomes,
      totalOutcomes: outcomes.length,
      acceptedCount,
      pendingCount,
      rejectedCount,
      costPerAcceptedOutcomeNanoUsd: perOutcomeNano === null ? null : perOutcomeNano.toString(),
      costPerAcceptedOutcomeUsd: perOutcomeUsd,
    } satisfies TelemetryOutcomeReport;
  });

  return {
    computeCost,
    computeOutcomeReport,
  } satisfies TelemetryCostEngineShape;
});

export class TelemetryCostEngine extends Context.Service<
  TelemetryCostEngine,
  TelemetryCostEngineShape
>()("harpia/telemetry/TelemetryCostEngine") {
  static readonly layer: Layer.Layer<TelemetryCostEngine, never, SqlClient.SqlClient> =
    Layer.effect(TelemetryCostEngine, make);
}

export const layer = TelemetryCostEngine.layer;
