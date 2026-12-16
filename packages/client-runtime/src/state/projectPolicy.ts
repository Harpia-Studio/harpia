import { type EnvironmentId, WS_METHODS } from "@harpia/contracts";
import * as Effect from "effect/Effect";
import type { Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createProjectPolicyEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const snapshot = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:project-policy:snapshot",
    tag: WS_METHODS.policyGetSnapshot,
    staleTimeMs: 5_000,
  });

  const guardHookStatus = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:project-policy:guard-hook-status",
    tag: WS_METHODS.policyCheckGuardHook,
    staleTimeMs: 10_000,
  });

  const refreshSnapshot = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.refresh(snapshot({ environmentId, input: {} }));
    });

  return {
    snapshot,
    guardHookStatus,
    refreshSnapshot,
    upsertRule: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:project-policy:upsert-rule",
      tag: WS_METHODS.policyUpsertRule,
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    deleteRule: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:project-policy:delete-rule",
      tag: WS_METHODS.policyDeleteRule,
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    updatePeerGuard: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:project-policy:update-peer-guard",
      tag: WS_METHODS.policyUpdatePeerGuard,
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    evaluateAction: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:project-policy:evaluate-action",
      tag: WS_METHODS.policyEvaluateAction,
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    decideApproval: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:project-policy:decide-approval",
      tag: WS_METHODS.policyDecideApproval,
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    installGuardHook: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:project-policy:install-guard-hook",
      tag: WS_METHODS.policyInstallGuardHook,
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          registry.refresh(
            guardHookStatus({
              environmentId,
              input: {
                repoPath: input.repoPath,
                ...(input.repoPaths !== undefined ? { repoPaths: input.repoPaths } : {}),
              },
            }),
          );
          if (input.repoPaths !== undefined) {
            registry.refresh(
              guardHookStatus({
                environmentId,
                input: { repoPath: input.repoPath },
              }),
            );
          }
          if (input.hooks !== undefined) {
            registry.refresh(
              guardHookStatus({
                environmentId,
                input: {
                  repoPath: input.repoPath,
                  ...(input.repoPaths !== undefined ? { repoPaths: input.repoPaths } : {}),
                  hooks: input.hooks,
                },
              }),
            );
          }
        }),
    }),
    uninstallGuardHook: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:project-policy:uninstall-guard-hook",
      tag: WS_METHODS.policyUninstallGuardHook,
      onSuccess: ({ environmentId, input }, registry) =>
        Effect.sync(() => {
          registry.refresh(
            guardHookStatus({
              environmentId,
              input: {
                repoPath: input.repoPath,
                ...(input.repoPaths !== undefined ? { repoPaths: input.repoPaths } : {}),
              },
            }),
          );
          if (input.repoPaths !== undefined) {
            registry.refresh(
              guardHookStatus({
                environmentId,
                input: { repoPath: input.repoPath },
              }),
            );
          }
          if (input.hooks !== undefined) {
            registry.refresh(
              guardHookStatus({
                environmentId,
                input: {
                  repoPath: input.repoPath,
                  ...(input.repoPaths !== undefined ? { repoPaths: input.repoPaths } : {}),
                  hooks: input.hooks,
                },
              }),
            );
          }
        }),
    }),
  };
}
