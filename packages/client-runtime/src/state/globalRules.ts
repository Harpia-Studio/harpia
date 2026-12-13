import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createGlobalRulesEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const snapshot = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:global-rules:snapshot",
    tag: WS_METHODS.globalRulesGetSnapshot,
    staleTimeMs: 5_000,
  });

  const refreshSnapshot = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.refresh(snapshot({ environmentId, input: {} }));
    });

  return {
    snapshot,
    refreshSnapshot,
    saveContent: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:global-rules:save-content",
      tag: WS_METHODS.globalRulesSaveContent,
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    syncTargets: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:global-rules:sync-targets",
      tag: WS_METHODS.globalRulesSyncTargets,
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    updatePreferences: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:global-rules:update-preferences",
      tag: WS_METHODS.globalRulesUpdatePreferences,
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    restoreBackup: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:global-rules:restore-backup",
      tag: WS_METHODS.globalRulesRestoreBackup,
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
  };
}
