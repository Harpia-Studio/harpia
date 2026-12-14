import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createAiMemoryEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const snapshot = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:ai-memory:snapshot",
    tag: WS_METHODS.aiMemoryGetSnapshot,
    staleTimeMs: 5_000,
  });

  const projectLink = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:ai-memory:project-link",
    tag: WS_METHODS.aiMemoryResolveProjectLink,
    staleTimeMs: 15_000,
  });

  const recent = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:ai-memory:recent",
    tag: WS_METHODS.aiMemoryRecent,
    staleTimeMs: 10_000,
  });

  const query = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:ai-memory:query",
    tag: WS_METHODS.aiMemoryQuery,
    staleTimeMs: 5_000,
  });

  const page = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:ai-memory:page",
    tag: WS_METHODS.aiMemoryReadPage,
    staleTimeMs: 15_000,
  });

  const refreshSnapshot = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.refresh(snapshot({ environmentId, input: {} }));
    });

  return {
    snapshot,
    projectLink,
    recent,
    query,
    page,
    refreshSnapshot,
    updateConfig: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:ai-memory:update-config",
      tag: WS_METHODS.aiMemoryUpdateConfig,
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    testConnection: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:ai-memory:test-connection",
      tag: WS_METHODS.aiMemoryTestConnection,
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    setProjectLink: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:ai-memory:set-project-link",
      tag: WS_METHODS.aiMemorySetProjectLink,
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
  };
}
