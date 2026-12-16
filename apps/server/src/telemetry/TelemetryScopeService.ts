// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous UUID generation for scope ids.
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  TELEMETRY_ACCOUNTING_VERSION,
  TelemetryCostEngine,
  normalizeAndValidateOutcomes,
  type TelemetryCostBasis,
  type TelemetryCostGroupBy,
  type TelemetryOutcomeAcceptedStatus,
  type TelemetryOutcomeInput,
  type TelemetryOutcomeKind,
  type TelemetryOutcomeReport,
} from "./TelemetryCostEngine.ts";
import {
  DEFAULT_TELEMETRY_PRICING_CATALOG,
  canonicalJsonStringify,
  computePricingCatalogHash,
  sha256Hex,
  validatePricingCatalog,
  type TelemetryPricingCatalog,
} from "./TelemetryPricing.ts";
import { TelemetryProjector } from "./TelemetryProjector.ts";

export const TELEMETRY_SCOPE_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export class TelemetryScopeError extends Schema.TaggedError<TelemetryScopeError>()(
  "TelemetryScopeError",
  {
    code: Schema.Literals([
      "invalid_name",
      "duplicate_name",
      "not_found",
      "invalid_pricing_catalog",
      "conflicting_outcome",
      "projector_error",
      "storage_error",
    ]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Telemetry scope error (${this.code}): ${this.detail}`;
  }
}

export interface CreateTelemetryScopeInput {
  readonly name: string;
  readonly description?: string | null | undefined;
  readonly sessionIds?: ReadonlyArray<string> | undefined;
  readonly throughSequence?: number | undefined;
  readonly pricingCatalog?: TelemetryPricingCatalog | undefined;
  readonly pricingAt?: number | undefined;
  readonly outcomes?: ReadonlyArray<TelemetryOutcomeInput> | undefined;
  /**
   * When true (default when `outcomes` is omitted), auto-collects linked pullRequests
   * and issues from `orchestration_v2_projection_threads` for the scoped sessions.
   */
  readonly collectThreadOutcomes?: boolean | undefined;
}

export interface TelemetryScopeRecord {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly sessionIds: ReadonlyArray<string>;
  readonly throughSequence: number;
  readonly accountingVersion: string;
  readonly pricingHash: string;
  readonly pricingCatalog: TelemetryPricingCatalog;
  readonly pricingAt: number;
  readonly outcomesHash: string | null;
  readonly manifestSha256: string;
  readonly createdAt: number;
  readonly outcomes: ReadonlyArray<TelemetryOutcomeInput>;
}

export interface ListTelemetryScopesInput {
  readonly afterName?: string | undefined;
  readonly limit?: number | undefined;
}

export interface ListTelemetryScopesResult {
  readonly scopes: ReadonlyArray<TelemetryScopeRecord>;
  readonly nextCursor: string | null;
}

export interface GetScopeReportOptions {
  readonly groupBy?: TelemetryCostGroupBy | undefined;
  readonly basis?: TelemetryCostBasis | undefined;
}

export interface TelemetryScopeReport {
  readonly scope: TelemetryScopeRecord;
  readonly report: TelemetryOutcomeReport;
}

export interface TelemetryScopeServiceShape {
  readonly createScope: (
    input: CreateTelemetryScopeInput,
  ) => Effect.Effect<TelemetryScopeRecord, TelemetryScopeError>;
  readonly listScopes: (
    input?: ListTelemetryScopesInput,
  ) => Effect.Effect<ListTelemetryScopesResult, TelemetryScopeError>;
  readonly getScope: (nameOrId: string) => Effect.Effect<TelemetryScopeRecord, TelemetryScopeError>;
  readonly getScopeReport: (
    nameOrId: string,
    options?: GetScopeReportOptions,
  ) => Effect.Effect<TelemetryScopeReport, TelemetryScopeError>;
}

interface ScopeRow {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly session_ids_json: string;
  readonly through_sequence: number;
  readonly accounting_version: string;
  readonly pricing_hash: string;
  readonly pricing_catalog_json: string;
  readonly pricing_at: number;
  readonly outcomes_hash: string | null;
  readonly manifest_sha256: string;
  readonly created_at: number;
}

interface ScopeOutcomeRow {
  readonly scope_id: string;
  readonly outcome_id: string;
  readonly outcome_kind: string;
  readonly accepted_status: string;
  readonly thread_id: string;
  readonly external_ref: string | null;
}

interface ThreadPayloadPullRequest {
  readonly host?: string;
  readonly repository?: string;
  readonly number?: number;
  readonly url?: string;
  readonly source?: string;
  readonly snapshot?: { readonly state?: string } | null;
}

interface ThreadPayloadIssue {
  readonly tracker?: string;
  readonly host?: string;
  readonly scope?: string;
  readonly key?: string;
  readonly url?: string;
}

interface ThreadPayloadJson {
  readonly pullRequests?: ReadonlyArray<ThreadPayloadPullRequest>;
  readonly issues?: ReadonlyArray<ThreadPayloadIssue>;
}

function mapPullRequestStateToOutcomeStatus(
  state: string | undefined,
): TelemetryOutcomeAcceptedStatus {
  switch (state) {
    case "merged":
      return "accepted";
    case "closed":
      return "rejected";
    default:
      return "pending";
  }
}

function extractOutcomesFromThreadPayload(
  threadId: string,
  payloadJson: string,
): Array<TelemetryOutcomeInput> {
  let parsed: ThreadPayloadJson;
  try {
    parsed = JSON.parse(payloadJson) as ThreadPayloadJson;
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== "object") return [];

  const extracted: Array<TelemetryOutcomeInput> = [];
  for (const pr of parsed.pullRequests ?? []) {
    if (pr.source === "stack-dismissed") continue;
    if (
      typeof pr.host !== "string" ||
      typeof pr.repository !== "string" ||
      typeof pr.number !== "number"
    ) {
      continue;
    }
    extracted.push({
      outcomeId: `pr:${pr.host.toLowerCase()}/${pr.repository.toLowerCase()}#${pr.number}`,
      outcomeKind: "pull_request",
      acceptedStatus: mapPullRequestStateToOutcomeStatus(pr.snapshot?.state),
      threadId,
      externalRef: typeof pr.url === "string" ? pr.url : null,
    });
  }

  for (const issue of parsed.issues ?? []) {
    if (
      typeof issue.tracker !== "string" ||
      typeof issue.scope !== "string" ||
      typeof issue.key !== "string"
    ) {
      continue;
    }
    extracted.push({
      outcomeId: `issue:${issue.tracker.toLowerCase()}:${issue.scope.toLowerCase()}#${issue.key}`,
      outcomeKind: "issue",
      acceptedStatus: "pending",
      threadId,
      externalRef: typeof issue.url === "string" ? issue.url : null,
    });
  }

  return extracted;
}

function decodeScopeRow(
  row: ScopeRow,
  outcomeRows: ReadonlyArray<ScopeOutcomeRow>,
): TelemetryScopeRecord {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    sessionIds: JSON.parse(row.session_ids_json) as ReadonlyArray<string>,
    throughSequence: row.through_sequence,
    accountingVersion: row.accounting_version,
    pricingHash: row.pricing_hash,
    pricingCatalog: JSON.parse(row.pricing_catalog_json) as TelemetryPricingCatalog,
    pricingAt: row.pricing_at,
    outcomesHash: row.outcomes_hash,
    manifestSha256: row.manifest_sha256,
    createdAt: row.created_at,
    outcomes: outcomeRows.map((o) => ({
      outcomeId: o.outcome_id,
      outcomeKind: o.outcome_kind as TelemetryOutcomeKind,
      acceptedStatus: o.accepted_status as TelemetryOutcomeAcceptedStatus,
      threadId: o.thread_id,
      externalRef: o.external_ref,
    })),
  };
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projector = yield* TelemetryProjector;
  const costEngine = yield* TelemetryCostEngine;

  const collectSessionsUpTo = (
    throughSequence: number,
  ): Effect.Effect<ReadonlyArray<string>, TelemetryScopeError> =>
    sql<{ readonly thread_id: string }>`
      SELECT DISTINCT thread_id FROM telemetry_cost_ledger WHERE sequence <= ${throughSequence}
      UNION
      SELECT DISTINCT thread_id FROM telemetry_actions WHERE end_sequence <= ${throughSequence}
      ORDER BY thread_id ASC
    `.pipe(
      Effect.map((rows) => rows.map((row) => row.thread_id)),
      Effect.mapError(
        (cause) =>
          new TelemetryScopeError({
            code: "storage_error",
            detail: "Failed to collect session ids for telemetry scope.",
            cause,
          }),
      ),
    );

  const collectOutcomesFromThreads = Effect.fnUntraced(function* (
    sessionIds: ReadonlyArray<string>,
  ) {
    if (sessionIds.length === 0) return [] as ReadonlyArray<TelemetryOutcomeInput>;
    const tableCheck = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name = 'orchestration_v2_projection_threads'
    `.pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly name: string }>));
    if (tableCheck.length === 0) return [] as ReadonlyArray<TelemetryOutcomeInput>;

    const rows = yield* sql<{ readonly thread_id: string; readonly payload_json: string }>`
      SELECT thread_id, payload_json
      FROM orchestration_v2_projection_threads
      WHERE ${sql.in("thread_id", [...sessionIds])}
      ORDER BY thread_id ASC
    `.pipe(
      Effect.orElseSucceed(
        () => [] as ReadonlyArray<{ readonly thread_id: string; readonly payload_json: string }>,
      ),
    );

    const collected: Array<TelemetryOutcomeInput> = [];
    for (const row of rows) {
      collected.push(...extractOutcomesFromThreadPayload(row.thread_id, row.payload_json));
    }
    return collected as ReadonlyArray<TelemetryOutcomeInput>;
  });

  const loadOutcomesForScopes = Effect.fnUntraced(function* (scopeIds: ReadonlyArray<string>) {
    const byScope = new Map<string, Array<ScopeOutcomeRow>>();
    if (scopeIds.length === 0) return byScope;
    const rows = yield* sql<ScopeOutcomeRow>`
      SELECT scope_id, outcome_id, outcome_kind, accepted_status, thread_id, external_ref
      FROM telemetry_scope_outcomes
      WHERE ${sql.in("scope_id", [...scopeIds])}
      ORDER BY scope_id ASC, outcome_id ASC
    `.pipe(
      Effect.mapError(
        (cause) =>
          new TelemetryScopeError({
            code: "storage_error",
            detail: "Failed to query telemetry_scope_outcomes.",
            cause,
          }),
      ),
    );
    for (const row of rows) {
      let list = byScope.get(row.scope_id);
      if (list === undefined) {
        list = [];
        byScope.set(row.scope_id, list);
      }
      list.push(row);
    }
    return byScope;
  });

  const createScope: TelemetryScopeServiceShape["createScope"] = Effect.fn(
    "TelemetryScopeService.createScope",
  )(function* (input) {
    const name = input.name.trim();
    if (!TELEMETRY_SCOPE_NAME_PATTERN.test(name)) {
      return yield* new TelemetryScopeError({
        code: "invalid_name",
        detail: `Scope name "${input.name}" must match ${TELEMETRY_SCOPE_NAME_PATTERN.source}.`,
      });
    }

    const existing = yield* sql<{ readonly id: string }>`
      SELECT id FROM telemetry_scopes WHERE name = ${name} LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) =>
          new TelemetryScopeError({
            code: "storage_error",
            detail: "Failed to check existing telemetry scope name.",
            cause,
          }),
      ),
    );
    if (existing.length > 0) {
      return yield* new TelemetryScopeError({
        code: "duplicate_name",
        detail: `Telemetry scope "${name}" already exists and scopes are immutable.`,
      });
    }

    const pricingCatalog = input.pricingCatalog ?? DEFAULT_TELEMETRY_PRICING_CATALOG;
    const catalogErrors = validatePricingCatalog(pricingCatalog);
    if (catalogErrors.length > 0) {
      return yield* new TelemetryScopeError({
        code: "invalid_pricing_catalog",
        detail: catalogErrors.join("; "),
      });
    }

    // Drain the async TelemetryProjector BEFORE locking throughSequence so all events
    // through the cutoff are materialized in telemetry_actions and telemetry_cost_ledger.
    const drainedSequence = yield* projector.drain(input.throughSequence).pipe(
      Effect.mapError(
        (cause) =>
          new TelemetryScopeError({
            code: "projector_error",
            detail: "Failed to drain telemetry projector before freezing scope.",
            cause,
          }),
      ),
    );
    const throughSequence =
      input.throughSequence !== undefined
        ? Math.min(Math.max(0, Math.floor(input.throughSequence)), drainedSequence)
        : drainedSequence;

    const sessionIds =
      input.sessionIds !== undefined
        ? [
            ...new Set(input.sessionIds.map((id) => id.trim()).filter((id) => id.length > 0)),
          ].toSorted()
        : yield* collectSessionsUpTo(throughSequence);

    const shouldCollectThreadOutcomes = input.collectThreadOutcomes ?? input.outcomes === undefined;
    const threadOutcomes = shouldCollectThreadOutcomes
      ? yield* collectOutcomesFromThreads(sessionIds)
      : [];

    // Caller-supplied outcomes take precedence over auto-collected ones for the same outcomeId;
    // conflicting duplicates within caller-supplied outcomes are still rejected.
    const validatedCallerOutcomes = yield* normalizeAndValidateOutcomes(input.outcomes ?? []).pipe(
      Effect.mapError(
        (err) =>
          new TelemetryScopeError({
            code: "conflicting_outcome",
            detail: err.detail,
            cause: err,
          }),
      ),
    );
    const callerIds = new Set(validatedCallerOutcomes.map((o) => o.outcomeId));
    const mergedRawOutcomes: Array<TelemetryOutcomeInput> = [
      ...validatedCallerOutcomes,
      ...threadOutcomes.filter((o) => !callerIds.has(o.outcomeId)),
    ];
    const outcomes = yield* normalizeAndValidateOutcomes(mergedRawOutcomes).pipe(
      Effect.mapError(
        (err) =>
          new TelemetryScopeError({
            code: "conflicting_outcome",
            detail: err.detail,
            cause: err,
          }),
      ),
    );

    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const pricingAt = input.pricingAt ?? nowMs;
    const description = input.description?.trim() ? input.description.trim() : null;
    const accountingVersion = TELEMETRY_ACCOUNTING_VERSION;
    const pricingHash = computePricingCatalogHash(pricingCatalog);
    const pricingCatalogJson = canonicalJsonStringify(pricingCatalog);
    const sessionIdsJson = canonicalJsonStringify(sessionIds);
    const outcomesHash = outcomes.length > 0 ? sha256Hex(canonicalJsonStringify(outcomes)) : null;
    const manifestSha256 = sha256Hex(
      canonicalJsonStringify({
        accountingVersion,
        description,
        name,
        outcomesHash,
        pricingAt,
        pricingHash,
        sessionIds,
        throughSequence,
      }),
    );

    const id = `scope_${NodeCrypto.randomUUID()}`;

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO telemetry_scopes (
              id, name, description, session_ids_json, through_sequence,
              accounting_version, pricing_hash, pricing_catalog_json, pricing_at,
              outcomes_hash, manifest_sha256, created_at
            )
            VALUES (
              ${id}, ${name}, ${description}, ${sessionIdsJson}, ${throughSequence},
              ${accountingVersion}, ${pricingHash}, ${pricingCatalogJson}, ${pricingAt},
              ${outcomesHash}, ${manifestSha256}, ${nowMs}
            )
          `;

          for (const outcome of outcomes) {
            yield* sql`
              INSERT INTO telemetry_scope_outcomes (
                scope_id, outcome_id, outcome_kind, accepted_status, thread_id, external_ref
              )
              VALUES (
                ${id}, ${outcome.outcomeId}, ${outcome.outcomeKind},
                ${outcome.acceptedStatus}, ${outcome.threadId}, ${outcome.externalRef ?? null}
              )
            `;
          }
        }),
      )
      .pipe(
        Effect.mapError((cause) => {
          const message = String(cause);
          if (message.includes("UNIQUE") && message.includes("telemetry_scopes.name")) {
            return new TelemetryScopeError({
              code: "duplicate_name",
              detail: `Telemetry scope "${name}" already exists and scopes are immutable.`,
              cause,
            });
          }
          return new TelemetryScopeError({
            code: "storage_error",
            detail: `Failed to persist telemetry scope "${name}".`,
            cause,
          });
        }),
      );

    return {
      id,
      name,
      description,
      sessionIds,
      throughSequence,
      accountingVersion,
      pricingHash,
      pricingCatalog,
      pricingAt,
      outcomesHash,
      manifestSha256,
      createdAt: nowMs,
      outcomes,
    } satisfies TelemetryScopeRecord;
  });

  const listScopes: TelemetryScopeServiceShape["listScopes"] = Effect.fn(
    "TelemetryScopeService.listScopes",
  )(function* (input: ListTelemetryScopesInput = {}) {
    const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 50)));
    const fetchLimit = limit + 1;
    const afterName = input.afterName?.trim();

    const rows = yield* (
      afterName !== undefined && afterName.length > 0
        ? sql<ScopeRow>`
            SELECT
              id, name, description, session_ids_json, through_sequence,
              accounting_version, pricing_hash, pricing_catalog_json, pricing_at,
              outcomes_hash, manifest_sha256, created_at
            FROM telemetry_scopes
            WHERE name > ${afterName}
            ORDER BY name ASC
            LIMIT ${fetchLimit}
          `
        : sql<ScopeRow>`
            SELECT
              id, name, description, session_ids_json, through_sequence,
              accounting_version, pricing_hash, pricing_catalog_json, pricing_at,
              outcomes_hash, manifest_sha256, created_at
            FROM telemetry_scopes
            ORDER BY name ASC
            LIMIT ${fetchLimit}
          `
    ).pipe(
      Effect.mapError(
        (cause) =>
          new TelemetryScopeError({
            code: "storage_error",
            detail: "Failed to list telemetry_scopes.",
            cause,
          }),
      ),
    );

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const outcomesByScope = yield* loadOutcomesForScopes(pageRows.map((row) => row.id));
    const scopes = pageRows.map((row) => decodeScopeRow(row, outcomesByScope.get(row.id) ?? []));
    const nextCursor = hasMore ? (pageRows[pageRows.length - 1]?.name ?? null) : null;

    return { scopes, nextCursor } satisfies ListTelemetryScopesResult;
  });

  const getScope: TelemetryScopeServiceShape["getScope"] = Effect.fn(
    "TelemetryScopeService.getScope",
  )(function* (nameOrId) {
    const key = nameOrId.trim();
    const rows = yield* sql<ScopeRow>`
      SELECT
        id, name, description, session_ids_json, through_sequence,
        accounting_version, pricing_hash, pricing_catalog_json, pricing_at,
        outcomes_hash, manifest_sha256, created_at
      FROM telemetry_scopes
      WHERE id = ${key} OR name = ${key}
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) =>
          new TelemetryScopeError({
            code: "storage_error",
            detail: `Failed to fetch telemetry scope "${key}".`,
            cause,
          }),
      ),
    );

    const row = rows[0];
    if (row === undefined) {
      return yield* new TelemetryScopeError({
        code: "not_found",
        detail: `Telemetry scope "${key}" not found.`,
      });
    }

    const outcomesByScope = yield* loadOutcomesForScopes([row.id]);
    return decodeScopeRow(row, outcomesByScope.get(row.id) ?? []);
  });

  const getScopeReport: TelemetryScopeServiceShape["getScopeReport"] = Effect.fn(
    "TelemetryScopeService.getScopeReport",
  )(function* (nameOrId, options = {}) {
    const scope = yield* getScope(nameOrId);

    // Strictly evaluate using ONLY the frozen scope catalog, throughSequence, sessionIds,
    // pricingAt, and outcomes, never the live catalog or post-watermark events.
    const report = yield* costEngine
      .computeOutcomeReport({
        scopeId: scope.id,
        sessionIds: scope.sessionIds,
        throughSequence: scope.throughSequence,
        pricingCatalog: scope.pricingCatalog,
        pricingAt: scope.pricingAt,
        outcomes: scope.outcomes,
        groupBy: options.groupBy,
        basis: options.basis,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new TelemetryScopeError({
              code: "storage_error",
              detail: `Failed to compute report for telemetry scope "${scope.name}".`,
              cause,
            }),
        ),
      );

    return { scope, report } satisfies TelemetryScopeReport;
  });

  return {
    createScope,
    listScopes,
    getScope,
    getScopeReport,
  } satisfies TelemetryScopeServiceShape;
});

export class TelemetryScopeService extends Context.Service<
  TelemetryScopeService,
  TelemetryScopeServiceShape
>()("harpia/telemetry/TelemetryScopeService") {
  static readonly layer: Layer.Layer<
    TelemetryScopeService,
    never,
    SqlClient.SqlClient | TelemetryProjector | TelemetryCostEngine
  > = Layer.effect(TelemetryScopeService, make);
}

export const layer = TelemetryScopeService.layer;
