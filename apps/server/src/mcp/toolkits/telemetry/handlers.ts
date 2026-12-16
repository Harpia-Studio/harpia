import {
  OrchestratorMcpFailure,
  type TelemetryOutcomeReport as ContractTelemetryOutcomeReport,
  type TelemetryScopeSummary,
} from "@harpia/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as TelemetryCostEngine from "../../../telemetry/TelemetryCostEngine.ts";
import * as TelemetryExportService from "../../../telemetry/TelemetryExportService.ts";
import * as TelemetryQueryService from "../../../telemetry/TelemetryQueryService.ts";
import * as TelemetryScopeService from "../../../telemetry/TelemetryScopeService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { TelemetryToolkit } from "./tools.ts";

const requireQueryService = Effect.fn("TelemetryMcpHandlers.requireQueryService")(function* () {
  const service = yield* Effect.serviceOption(TelemetryQueryService.TelemetryQueryService);
  if (Option.isNone(service)) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Telemetry query service is not available on this server.",
    });
  }
  return service.value;
});

const requireCostEngine = Effect.fn("TelemetryMcpHandlers.requireCostEngine")(function* () {
  const service = yield* Effect.serviceOption(TelemetryCostEngine.TelemetryCostEngine);
  if (Option.isNone(service)) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Telemetry cost engine is not available on this server.",
    });
  }
  return service.value;
});

const requireScopeService = Effect.fn("TelemetryMcpHandlers.requireScopeService")(function* () {
  const service = yield* Effect.serviceOption(TelemetryScopeService.TelemetryScopeService);
  if (Option.isNone(service)) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Telemetry scope service is not available on this server.",
    });
  }
  return service.value;
});

const requireExportService = Effect.fn("TelemetryMcpHandlers.requireExportService")(function* () {
  const service = yield* Effect.serviceOption(TelemetryExportService.TelemetryExportService);
  if (Option.isNone(service)) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "Telemetry export service is not available on this server.",
    });
  }
  return service.value;
});

const mapQueryError = (error: TelemetryQueryService.TelemetryQueryError) =>
  new OrchestratorMcpFailure({
    code:
      error.code === "invalid_input" || error.code === "not_found"
        ? "invalid_request"
        : "orchestration_error",
    message: error.detail,
  });

const mapCostError = (error: TelemetryCostEngine.TelemetryCostError) =>
  new OrchestratorMcpFailure({
    code:
      error.code === "invalid_pricing_catalog" ||
      error.code === "conflicting_outcome" ||
      error.code === "scope_not_found"
        ? "invalid_request"
        : "orchestration_error",
    message: error.detail,
  });

const mapScopeError = (error: TelemetryScopeService.TelemetryScopeError) =>
  new OrchestratorMcpFailure({
    code:
      error.code === "invalid_name" ||
      error.code === "duplicate_name" ||
      error.code === "not_found" ||
      error.code === "invalid_pricing_catalog" ||
      error.code === "conflicting_outcome"
        ? "invalid_request"
        : "orchestration_error",
    message: error.detail,
  });

const mapExportError = (error: TelemetryExportService.TelemetryExportError) =>
  new OrchestratorMcpFailure({
    code:
      error.code === "scope_not_found" ||
      error.code === "file_exists" ||
      error.code === "invalid_output_path"
        ? "invalid_request"
        : "orchestration_error",
    message: error.detail,
  });

const toContractOutcomeReport = (
  report: TelemetryCostEngine.TelemetryOutcomeReport,
): ContractTelemetryOutcomeReport => ({
  ...report,
  outcomes: report.outcomes.map((outcome) => ({
    outcomeId: outcome.outcomeId,
    outcomeKind: outcome.outcomeKind,
    acceptedStatus: outcome.acceptedStatus,
    threadId: outcome.threadId,
    externalRef: outcome.externalRef ?? null,
  })),
});

const toScopeSummary = (
  record: TelemetryScopeService.TelemetryScopeRecord,
): TelemetryScopeSummary => ({
  id: record.id,
  name: record.name,
  description: record.description,
  sessionIds: record.sessionIds,
  throughSequence: record.throughSequence,
  accountingVersion: record.accountingVersion,
  pricingHash: record.pricingHash,
  pricingAt: record.pricingAt,
  outcomesHash: record.outcomesHash,
  manifestSha256: record.manifestSha256,
  createdAt: record.createdAt,
  outcomes: record.outcomes.map((outcome) => ({
    outcomeId: outcome.outcomeId,
    outcomeKind: outcome.outcomeKind,
    acceptedStatus: outcome.acceptedStatus,
    threadId: outcome.threadId,
    externalRef: outcome.externalRef ?? null,
  })),
});

const handleScopeRead = Effect.fn("TelemetryMcpHandlers.handleScopeRead")(function* (
  input: (typeof TelemetryToolkit.tools.harpia_telemetry_scopes.parametersSchema)["Type"],
) {
  const scopeService = yield* requireScopeService();
  switch (input.action) {
    case "list": {
      const result = yield* scopeService
        .listScopes({
          afterName: input.afterName,
          limit: input.limit,
        })
        .pipe(Effect.mapError(mapScopeError));
      return {
        action: "list" as const,
        scopes: result.scopes.map(toScopeSummary),
        nextCursor: result.nextCursor,
      };
    }
    case "get": {
      const key = input.nameOrId ?? input.name;
      if (key === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "nameOrId is required when action is 'get'.",
        });
      }
      const scope = yield* scopeService.getScope(key).pipe(Effect.mapError(mapScopeError));
      return {
        action: "get" as const,
        scope: toScopeSummary(scope),
      };
    }
    case "report": {
      const key = input.nameOrId ?? input.name;
      if (key === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "nameOrId is required when action is 'report'.",
        });
      }
      const result = yield* scopeService
        .getScopeReport(key, {
          groupBy: input.groupBy,
          basis: input.basis,
        })
        .pipe(Effect.mapError(mapScopeError));
      return {
        action: "report" as const,
        scope: toScopeSummary(result.scope),
        report: toContractOutcomeReport(result.report),
      };
    }
    case "create":
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Use create action via write handler.",
      });
  }
});

const handleScopeCreate = Effect.fn("TelemetryMcpHandlers.handleScopeCreate")(function* (
  input: (typeof TelemetryToolkit.tools.harpia_telemetry_scopes.parametersSchema)["Type"],
) {
  const scopeService = yield* requireScopeService();
  const name = input.name ?? input.nameOrId;
  if (name === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "name is required when action is 'create'.",
    });
  }
  const created = yield* scopeService
    .createScope({
      name,
      description: input.description,
      sessionIds: input.sessionIds,
      throughSequence: input.throughSequence,
      outcomes: input.outcomes,
      collectThreadOutcomes: input.collectThreadOutcomes,
    })
    .pipe(Effect.mapError(mapScopeError));
  return {
    action: "create" as const,
    scope: toScopeSummary(created),
  };
});

const handlers = {
  harpia_telemetry_overview: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const queryService = yield* requireQueryService();
      return yield* queryService.overview(input).pipe(Effect.mapError(mapQueryError));
    }),
  ),

  harpia_telemetry_search_actions: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const queryService = yield* requireQueryService();
      return yield* queryService.searchActions(input).pipe(Effect.mapError(mapQueryError));
    }),
  ),

  harpia_telemetry_session: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const queryService = yield* requireQueryService();
      if (input.actionId !== undefined) {
        const action = yield* queryService
          .getActionDetail({
            actionId: input.actionId,
            includeInput: input.includeInput,
            includeOutput: input.includeOutput,
            outputLimitBytes: input.outputLimitBytes,
            throughSequence: input.throughSequence,
          })
          .pipe(Effect.mapError(mapQueryError));
        return { mode: "action" as const, action };
      }
      if (input.threadId !== undefined) {
        const session = yield* queryService
          .getSessionTimeline({
            threadId: input.threadId,
            throughSequence: input.throughSequence,
            afterSequence: input.afterSequence,
            limit: input.limit,
          })
          .pipe(Effect.mapError(mapQueryError));
        return { mode: "session" as const, session };
      }
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Provide either threadId or actionId.",
      });
    }),
  ),

  harpia_telemetry_cost: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const costEngine = yield* requireCostEngine();
      if (input.scopeId !== undefined || input.includeOutcomes === true) {
        const report = yield* costEngine
          .computeOutcomeReport({
            scopeId: input.scopeId,
            sessionIds: input.sessionIds,
            throughSequence: input.throughSequence,
            groupBy: input.groupBy,
            basis: input.basis,
          })
          .pipe(Effect.mapError(mapCostError));
        const contractReport = toContractOutcomeReport(report);
        return { cost: contractReport.cost, outcomeReport: contractReport };
      }
      const cost = yield* costEngine
        .computeCost({
          sessionIds: input.sessionIds,
          throughSequence: input.throughSequence,
          groupBy: input.groupBy,
          basis: input.basis,
        })
        .pipe(Effect.mapError(mapCostError));
      return { cost };
    }),
  ),

  harpia_telemetry_scopes: McpToolAccess.either(
    (input) => input.action !== "create",
    McpToolAccess.readsAsCaller(handleScopeRead),
    McpToolAccess.writes(handleScopeCreate),
  ),

  harpia_telemetry_export: McpToolAccess.either(
    (input) => input.outputPath === undefined,
    McpToolAccess.readsAsCaller((input) =>
      Effect.gen(function* () {
        const exportService = yield* requireExportService();
        const result = yield* exportService
          .exportToBuffer({
            scopeNameOrId: input.scopeNameOrId,
            sessionIds: input.sessionIds,
            throughSequence: input.throughSequence,
            projectName: input.projectName,
          })
          .pipe(Effect.mapError(mapExportError));
        return {
          outputPath: null,
          filename: result.filename,
          sha256: result.sha256,
          byteLength: result.byteLength,
          counts: result.counts,
        };
      }),
    ),
    McpToolAccess.writesOwnerWork("export telemetry snapshots to the host filesystem", (input) =>
      Effect.gen(function* () {
        const exportService = yield* requireExportService();
        const outputPath = input.outputPath;
        if (outputPath === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "outputPath is required for local file export.",
          });
        }
        const result = yield* exportService
          .exportToLocalFile({
            scopeNameOrId: input.scopeNameOrId,
            sessionIds: input.sessionIds,
            throughSequence: input.throughSequence,
            projectName: input.projectName,
            outputPath,
          })
          .pipe(Effect.mapError(mapExportError));
        return {
          outputPath: result.outputPath,
          filename: result.filename,
          sha256: result.sha256,
          byteLength: result.byteLength,
          counts: result.counts,
        };
      }),
    ),
  ),
} satisfies McpToolAccess.Handlers<typeof TelemetryToolkit.tools>;

export const layer = McpToolAccess.toLayer(TelemetryToolkit, handlers);
