import { type EnvironmentId, WS_METHODS } from "@harpia/contracts";
import * as Effect from "effect/Effect";
import type { Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { isRpcClientError } from "../rpc/client.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

const UNSUPPORTED_METHOD_PATTERN =
  /\bMETHOD_NOT_FOUND\b|method not found|unknown rpc|not implemented|unrecognized method/i;

function extractErrorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null) {
    if ("code" in error && (error as { readonly code?: unknown }).code === "METHOD_NOT_FOUND") {
      return "METHOD_NOT_FOUND";
    }
    if (
      "message" in error &&
      typeof (error as { readonly message?: unknown }).message === "string"
    ) {
      return (error as { readonly message: string }).message;
    }
    if ("reason" in error) {
      return extractErrorText((error as { readonly reason?: unknown }).reason);
    }
    if ("defect" in error) {
      return extractErrorText((error as { readonly defect?: unknown }).defect);
    }
  }
  return "";
}

/**
 * Detects whether an RPC failure indicates an older server that does not expose
 * the `server.telemetry*` RPC methods (`METHOD_NOT_FOUND` / unknown RPC).
 */
export function isTelemetryMethodUnsupportedError(error: unknown): boolean {
  if (isRpcClientError(error)) {
    const reasonText = extractErrorText(error.reason);
    if (UNSUPPORTED_METHOD_PATTERN.test(reasonText)) {
      return true;
    }
    return UNSUPPORTED_METHOD_PATTERN.test(error.message);
  }
  return UNSUPPORTED_METHOD_PATTERN.test(extractErrorText(error));
}

export type TelemetryQueryAvailability<A> =
  | { readonly supported: true; readonly data: A }
  | { readonly supported: false };

/**
 * Converts a telemetry RPC Effect so older servers lacking telemetry endpoints
 * resolve cleanly to `{ supported: false }` instead of surfacing a fatal error.
 */
export function withTelemetryUnsupportedFallback<A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<TelemetryQueryAvailability<A>, E, R> {
  return effect.pipe(
    Effect.map((data): TelemetryQueryAvailability<A> => ({ supported: true, data })),
    Effect.catchIf(isTelemetryMethodUnsupportedError, () =>
      Effect.succeed<TelemetryQueryAvailability<A>>({ supported: false }),
    ),
  );
}

export function createTelemetryEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const overview = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:telemetry:overview",
    tag: WS_METHODS.serverTelemetryOverview,
    staleTimeMs: 5_000,
    idleTtlMs: 2 * 60_000,
  });

  const searchActions = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:telemetry:search-actions",
    tag: WS_METHODS.serverTelemetrySearchActions,
    staleTimeMs: 5_000,
    idleTtlMs: 2 * 60_000,
  });

  const actionDetail = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:telemetry:action-detail",
    tag: WS_METHODS.serverTelemetryActionDetail,
    staleTimeMs: 15_000,
    idleTtlMs: 2 * 60_000,
  });

  const sessionTimeline = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:telemetry:session-timeline",
    tag: WS_METHODS.serverTelemetrySessionTimeline,
    staleTimeMs: 5_000,
    idleTtlMs: 2 * 60_000,
  });

  const cost = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:telemetry:cost",
    tag: WS_METHODS.serverTelemetryCost,
    staleTimeMs: 5_000,
    idleTtlMs: 2 * 60_000,
  });

  const listScopes = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:telemetry:list-scopes",
    tag: WS_METHODS.serverTelemetryListScopes,
    staleTimeMs: 10_000,
    idleTtlMs: 2 * 60_000,
  });

  const scopeReport = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:telemetry:scope-report",
    tag: WS_METHODS.serverTelemetryScopeReport,
    staleTimeMs: 15_000,
    idleTtlMs: 2 * 60_000,
  });

  const refreshOverview = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.refresh(overview({ environmentId, input: {} }));
    });

  const refreshScopes = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.refresh(listScopes({ environmentId, input: {} }));
    });

  return {
    overview,
    searchActions,
    actionDetail,
    sessionTimeline,
    cost,
    listScopes,
    scopeReport,
    refreshOverview,
    refreshScopes,
    createScope: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:telemetry:create-scope",
      tag: WS_METHODS.serverTelemetryCreateScope,
      onSuccess: ({ environmentId }, registry) =>
        Effect.all([
          refreshOverview(registry, environmentId),
          refreshScopes(registry, environmentId),
        ]).pipe(Effect.asVoid),
    }),
    exportAtel: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:telemetry:export-atel",
      tag: WS_METHODS.serverTelemetryExportAtel,
    }),
    exportAtelLocal: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:telemetry:export-atel-local",
      tag: WS_METHODS.serverTelemetryExportAtelLocal,
    }),
  };
}

export type TelemetryEnvironmentAtoms<R = never, E = never> = ReturnType<
  typeof createTelemetryEnvironmentAtoms<R, E>
>;
