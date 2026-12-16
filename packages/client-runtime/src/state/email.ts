import { type EnvironmentId, WS_METHODS } from "@harpia/contracts";
import * as Effect from "effect/Effect";
import type * as Atom from "effect/reactivity/Atom";
import type { AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createEmailEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const status = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:email:status",
    tag: WS_METHODS.emailStatus,
    staleTimeMs: 15_000,
  });

  const refreshStatus = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.refresh(status({ environmentId, input: {} }));
    });

  return {
    status,
    configure: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:email:configure",
      tag: WS_METHODS.emailConfigure,
      onSuccess: ({ environmentId }, registry) => refreshStatus(registry, environmentId),
    }),
    test: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:email:test",
      tag: WS_METHODS.emailTest,
    }),
    disconnect: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:email:disconnect",
      tag: WS_METHODS.emailDisconnect,
      onSuccess: ({ environmentId }, registry) => refreshStatus(registry, environmentId),
    }),
    setDefault: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:email:set-default",
      tag: WS_METHODS.emailSetDefault,
      onSuccess: ({ environmentId }, registry) => refreshStatus(registry, environmentId),
    }),
  };
}
