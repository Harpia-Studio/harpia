import { useAtomValue } from "@effect/atom-react";
import type { AtomCommandResult } from "@harpia/client-runtime/state/runtime";
import { isTelemetryMethodUnsupportedError } from "@harpia/client-runtime/state/server";
import type {
  EnvironmentId,
  TelemetryActionDetailInput,
  TelemetryActionDetailResult,
  TelemetryActionsSearchInput,
  TelemetryActionsSearchResult,
  TelemetryExportAtelInput,
  TelemetryExportAtelResult,
  TelemetryOverviewInput,
  TelemetryOverviewResult,
  TelemetryScopeCreateInput,
  TelemetryScopeGetInput,
  TelemetryScopeListInput,
  TelemetryScopeListResult,
  TelemetryScopeReportResult,
  TelemetryScopeSummary,
  TelemetrySessionTimelineInput,
  TelemetrySessionTimelineResult,
} from "@harpia/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { createContext, useContext } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "./server";
import { useAtomCommand } from "./use-atom-command";

export type TelemetryQueryStatus = "idle" | "loading" | "ready" | "unsupported" | "error";

export interface TelemetryQueryState<A> {
  readonly status: TelemetryQueryStatus;
  readonly data: A | null;
  readonly error: string | null;
  readonly isPending: boolean;
}

export interface TelemetryOverrides {
  readonly overview?: TelemetryQueryState<TelemetryOverviewResult>;
  readonly searchActions?: TelemetryQueryState<TelemetryActionsSearchResult>;
  readonly actionDetail?: TelemetryQueryState<TelemetryActionDetailResult>;
  readonly sessionTimeline?: TelemetryQueryState<TelemetrySessionTimelineResult>;
  readonly listScopes?: TelemetryQueryState<TelemetryScopeListResult>;
  readonly scopeReport?: TelemetryQueryState<TelemetryScopeReportResult>;
  readonly createScope?: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: TelemetryScopeCreateInput;
  }) => Promise<AtomCommandResult<TelemetryScopeSummary, unknown>>;
  readonly exportAtel?: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: TelemetryExportAtelInput;
  }) => Promise<AtomCommandResult<TelemetryExportAtelResult, unknown>>;
  readonly launchHarnessAnalyst?: (args: {
    readonly environmentId: EnvironmentId;
    readonly scope: TelemetryScopeSummary;
    readonly prompt: string;
  }) => Promise<void>;
}

const TelemetryOverridesContext = createContext<TelemetryOverrides | null>(null);
export const TelemetryOverridesProvider = TelemetryOverridesContext.Provider;

export function useTelemetryOverrides(): TelemetryOverrides | null {
  return useContext(TelemetryOverridesContext);
}

const IDLE_QUERY_ATOM = Atom.make(AsyncResult.initial<never, unknown>(false)).pipe(
  Atom.withLabel("web-telemetry:idle"),
);

export function resolveTelemetryQueryResult<A>(
  result: AsyncResult.AsyncResult<A, unknown>,
  enabled: boolean,
): TelemetryQueryState<A> {
  if (!enabled) {
    return {
      status: "idle",
      data: null,
      error: null,
      isPending: false,
    };
  }
  if (result._tag === "Success") {
    return {
      status: "ready",
      data: result.value,
      error: null,
      isPending: result.waiting,
    };
  }
  if (result._tag === "Failure") {
    const squashed = Cause.squash(result.cause);
    if (isTelemetryMethodUnsupportedError(squashed)) {
      return {
        status: "unsupported",
        data: null,
        error: null,
        isPending: false,
      };
    }
    const message =
      squashed instanceof Error
        ? squashed.message
        : typeof squashed === "string"
          ? squashed
          : "Telemetry query failed.";
    return {
      status: "error",
      data: null,
      error: message,
      isPending: result.waiting,
    };
  }
  return {
    status: "loading",
    data: null,
    error: null,
    isPending: true,
  };
}

const EMPTY_OVERVIEW_INPUT: TelemetryOverviewInput = {};
const EMPTY_SCOPE_LIST_INPUT: TelemetryScopeListInput = {};

export function useTelemetryOverview(
  environmentId: EnvironmentId | null,
  input: TelemetryOverviewInput = EMPTY_OVERVIEW_INPUT,
): TelemetryQueryState<TelemetryOverviewResult> & { readonly refresh: () => void } {
  const overrides = useContext(TelemetryOverridesContext);
  const atom =
    !overrides?.overview && environmentId !== null
      ? serverEnvironment.telemetry.overview({ environmentId, input })
      : (IDLE_QUERY_ATOM as unknown as Atom.Atom<
          AsyncResult.AsyncResult<TelemetryOverviewResult, unknown>
        >);
  const result = useAtomValue(atom);
  const state = overrides?.overview ?? resolveTelemetryQueryResult(result, environmentId !== null);
  const refresh = () => {
    if (environmentId !== null) {
      appAtomRegistry.refresh(serverEnvironment.telemetry.overview({ environmentId, input }));
    }
  };
  return { ...state, refresh };
}

export function useTelemetrySearchActions(
  environmentId: EnvironmentId | null,
  input: TelemetryActionsSearchInput,
): TelemetryQueryState<TelemetryActionsSearchResult> & { readonly refresh: () => void } {
  const overrides = useContext(TelemetryOverridesContext);
  const atom =
    !overrides?.searchActions && environmentId !== null
      ? serverEnvironment.telemetry.searchActions({ environmentId, input })
      : (IDLE_QUERY_ATOM as unknown as Atom.Atom<
          AsyncResult.AsyncResult<TelemetryActionsSearchResult, unknown>
        >);
  const result = useAtomValue(atom);
  const state =
    overrides?.searchActions ?? resolveTelemetryQueryResult(result, environmentId !== null);
  const refresh = () => {
    if (environmentId !== null) {
      appAtomRegistry.refresh(serverEnvironment.telemetry.searchActions({ environmentId, input }));
    }
  };
  return { ...state, refresh };
}

export function useTelemetryActionDetail(
  environmentId: EnvironmentId | null,
  input: TelemetryActionDetailInput | null,
): TelemetryQueryState<TelemetryActionDetailResult> {
  const overrides = useContext(TelemetryOverridesContext);
  const enabled = environmentId !== null && input !== null;
  const atom =
    !overrides?.actionDetail && enabled
      ? serverEnvironment.telemetry.actionDetail({ environmentId, input })
      : (IDLE_QUERY_ATOM as unknown as Atom.Atom<
          AsyncResult.AsyncResult<TelemetryActionDetailResult, unknown>
        >);
  const result = useAtomValue(atom);
  return overrides?.actionDetail ?? resolveTelemetryQueryResult(result, enabled);
}

export function useTelemetrySessionTimeline(
  environmentId: EnvironmentId | null,
  input: TelemetrySessionTimelineInput | null,
): TelemetryQueryState<TelemetrySessionTimelineResult> & { readonly refresh: () => void } {
  const overrides = useContext(TelemetryOverridesContext);
  const enabled = environmentId !== null && input !== null;
  const atom =
    !overrides?.sessionTimeline && enabled
      ? serverEnvironment.telemetry.sessionTimeline({ environmentId, input })
      : (IDLE_QUERY_ATOM as unknown as Atom.Atom<
          AsyncResult.AsyncResult<TelemetrySessionTimelineResult, unknown>
        >);
  const result = useAtomValue(atom);
  const state = overrides?.sessionTimeline ?? resolveTelemetryQueryResult(result, enabled);
  const refresh = () => {
    if (enabled) {
      appAtomRegistry.refresh(
        serverEnvironment.telemetry.sessionTimeline({ environmentId, input }),
      );
    }
  };
  return { ...state, refresh };
}

export function useTelemetryListScopes(
  environmentId: EnvironmentId | null,
  input: TelemetryScopeListInput = EMPTY_SCOPE_LIST_INPUT,
): TelemetryQueryState<TelemetryScopeListResult> & { readonly refresh: () => void } {
  const overrides = useContext(TelemetryOverridesContext);
  const atom =
    !overrides?.listScopes && environmentId !== null
      ? serverEnvironment.telemetry.listScopes({ environmentId, input })
      : (IDLE_QUERY_ATOM as unknown as Atom.Atom<
          AsyncResult.AsyncResult<TelemetryScopeListResult, unknown>
        >);
  const result = useAtomValue(atom);
  const state =
    overrides?.listScopes ?? resolveTelemetryQueryResult(result, environmentId !== null);
  const refresh = () => {
    if (environmentId !== null) {
      appAtomRegistry.refresh(serverEnvironment.telemetry.listScopes({ environmentId, input }));
    }
  };
  return { ...state, refresh };
}

export function useTelemetryScopeReport(
  environmentId: EnvironmentId | null,
  input: TelemetryScopeGetInput | null,
): TelemetryQueryState<TelemetryScopeReportResult> & { readonly refresh: () => void } {
  const overrides = useContext(TelemetryOverridesContext);
  const enabled = environmentId !== null && input !== null;
  const atom =
    !overrides?.scopeReport && enabled
      ? serverEnvironment.telemetry.scopeReport({ environmentId, input })
      : (IDLE_QUERY_ATOM as unknown as Atom.Atom<
          AsyncResult.AsyncResult<TelemetryScopeReportResult, unknown>
        >);
  const result = useAtomValue(atom);
  const state = overrides?.scopeReport ?? resolveTelemetryQueryResult(result, enabled);
  const refresh = () => {
    if (enabled) {
      appAtomRegistry.refresh(serverEnvironment.telemetry.scopeReport({ environmentId, input }));
    }
  };
  return { ...state, refresh };
}

export function useCreateTelemetryScope() {
  const overrides = useContext(TelemetryOverridesContext);
  const command = useAtomCommand(serverEnvironment.telemetry.createScope, {
    reportFailure: false,
  });
  return overrides?.createScope ?? command;
}

export function useExportTelemetryAtel() {
  const overrides = useContext(TelemetryOverridesContext);
  const command = useAtomCommand(serverEnvironment.telemetry.exportAtel, {
    reportFailure: false,
  });
  return overrides?.exportAtel ?? command;
}

export function formatTelemetryDuration(durationMs: number | null): string {
  if (durationMs === null || !Number.isFinite(durationMs)) return "-";
  if (durationMs < 1_000) return `${Math.round(durationMs)}ms`;
  const seconds = durationMs / 1_000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const remSeconds = Math.round(seconds % 60);
  return `${minutes}m ${remSeconds}s`;
}

export function formatTelemetryUsd(usd: string | null | undefined): string {
  if (!usd) return "-";
  const numeric = Number(usd);
  if (!Number.isFinite(numeric)) return `$${usd}`;
  if (numeric === 0) return "$0.00";
  if (numeric < 0.01) return `$${numeric.toFixed(4)}`;
  return `$${numeric.toFixed(2)}`;
}

export function downloadSignedAtelUrl(url: string, filename: string): void {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
}

export function buildHarnessAnalystPrompt(scope: {
  readonly id: string;
  readonly name: string;
  readonly throughSequence: number;
  readonly sessionIds: readonly string[];
}): string {
  const sessionNote =
    scope.sessionIds.length > 0
      ? `Sessions included (${scope.sessionIds.length}): ${scope.sessionIds.join(", ")}`
      : "Sessions included: all sessions up to the frozen watermark";

  return [
    `Analyze frozen telemetry scope "${scope.name}" (Scope ID: ${scope.id}, watermark sequence: ${scope.throughSequence}).`,
    sessionNote,
    "",
    "Use the Harpia telemetry tools to produce a grounded Harness Analyst report:",
    `1. Call harpia_telemetry_scopes with action "report" and nameOrId "${scope.id}" to inspect total cost, cost-per-accepted-outcome, coverage assumptions, and pricing issues (or harpia_telemetry_cost with scopeId "${scope.id}" for alternative groupings/bases).`,
    `2. Call harpia_telemetry_search_actions with throughSequence ${scope.throughSequence} to identify failed actions, slow tool calls, retry loops, and highest-frequency tools.`,
    "3. Call harpia_telemetry_session with actionId (and a bounded outputLimitBytes) on representative failed or slow actions to diagnose root causes.",
    `4. Call harpia_telemetry_session with threadId and throughSequence ${scope.throughSequence} on the highest-cost or lowest-efficiency sessions to spot wasted turns or harness bottlenecks.`,
    "",
    "Summarize: (a) Cost-per-outcome efficiency, (b) top 3 harness or tool failure patterns with action IDs, (c) concrete recommendations to reduce wasted tokens and latency.",
  ].join("\n");
}
