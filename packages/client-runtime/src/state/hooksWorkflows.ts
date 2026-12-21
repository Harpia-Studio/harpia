import { type EnvironmentId, WS_METHODS } from "@harpia/contracts";
import * as Effect from "effect/Effect";
import type { Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createHooksWorkflowsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const snapshot = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:hooks-workflows:snapshot",
    tag: WS_METHODS.hooksWorkflowsGetSnapshot,
    staleTimeMs: 5_000,
  });

  const refreshSnapshot = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.refresh(snapshot({ environmentId, input: {} }));
    });

  return {
    snapshot,
    refreshSnapshot,
    readWorkflow: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:hooks-workflows:read-workflow",
      tag: WS_METHODS.hooksWorkflowsReadWorkflow,
    }),
    upsertHook: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:hooks-workflows:upsert-hook",
      tag: WS_METHODS.hooksWorkflowsUpsertHook,
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    deleteHook: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:hooks-workflows:delete-hook",
      tag: WS_METHODS.hooksWorkflowsDeleteHook,
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    toggleAntigravityGroup: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:hooks-workflows:toggle-antigravity-group",
      tag: WS_METHODS.hooksWorkflowsToggleAntigravityGroup,
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    saveWorkflow: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:hooks-workflows:save-workflow",
      tag: WS_METHODS.hooksWorkflowsSaveWorkflow,
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    deleteWorkflow: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:hooks-workflows:delete-workflow",
      tag: WS_METHODS.hooksWorkflowsDeleteWorkflow,
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    syncBuiltinGuards: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:hooks-workflows:sync-builtin-guards",
      tag: WS_METHODS.hooksWorkflowsSyncBuiltinGuards,
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
  };
}
