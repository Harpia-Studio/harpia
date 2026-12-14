import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createWakaTimeEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const snapshot = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:wakatime:snapshot",
    tag: WS_METHODS.wakatimeGetSnapshot,
    staleTimeMs: 30_000,
  });

  const refreshSnapshot = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.refresh(snapshot({ environmentId, input: {} }));
    });

  return {
    snapshot,
    updateConfig: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:wakatime:update-config",
      tag: WS_METHODS.wakatimeUpdateConfig,
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    testConnection: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:wakatime:test-connection",
      tag: WS_METHODS.wakatimeTestConnection,
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    recordHeartbeat: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:wakatime:record-heartbeat",
      tag: WS_METHODS.wakatimeRecordHeartbeat,
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    flushQueue: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:wakatime:flush-queue",
      tag: WS_METHODS.wakatimeFlushQueue,
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    refreshToday: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:wakatime:refresh-today",
      tag: WS_METHODS.wakatimeRefreshToday,
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
  };
}
