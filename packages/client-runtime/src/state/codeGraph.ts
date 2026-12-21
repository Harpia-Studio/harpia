import { type CodeGraphStatusEvent, type EnvironmentId, WS_METHODS } from "@harpia/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";
import { reuseUnchanged } from "./serverConfigProjection.ts";

export const CODE_GRAPH_STATUS_IDLE_TTL_MS = 5_000;

function repoScopeKey(
  environmentId: EnvironmentId,
  input: { readonly projectId?: string | undefined; readonly repoPath?: string | undefined },
): string {
  return `${environmentId}:${input.projectId ?? ""}:${input.repoPath ?? ""}`;
}

export function createCodeGraphEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const snapshot = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:code-graph:snapshot",
    tag: WS_METHODS.codeGraphGetSnapshot,
    staleTimeMs: 5_000,
  });

  const checkStatus = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:code-graph:check-status",
    tag: WS_METHODS.codeGraphCheckStatus,
    staleTimeMs: 5_000,
  });

  const rawStatusStream = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:code-graph:status-stream",
    tag: WS_METHODS.codeGraphSubscribeStatus,
    idleTtlMs: CODE_GRAPH_STATUS_IDLE_TTL_MS,
    transform: (stream) =>
      stream.pipe(
        Stream.mapAccum(
          () => undefined as CodeGraphStatusEvent | undefined,
          (previous, next) => {
            const shared = previous === undefined ? next : reuseUnchanged(previous, next);
            return [shared, [shared]] as const;
          },
        ),
      ),
  });

  const statusStreamByEnvironment = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const streamAtom = rawStatusStream({ environmentId, input: {} });
      const snapshotAtom = snapshot({ environmentId, input: {} });
      let lastUpdatedAt: string | null = null;
      get.subscribe(streamAtom, (result) => {
        get.setSelf(result);
        if (!AsyncResult.isSuccess(result)) return;
        const updatedAt = result.value.updatedAt;
        if (lastUpdatedAt === null) {
          lastUpdatedAt = updatedAt;
          return;
        }
        if (lastUpdatedAt !== updatedAt) {
          lastUpdatedAt = updatedAt;
          get.refresh(snapshotAtom);
        }
      });
      const initial = get.once(streamAtom);
      if (AsyncResult.isSuccess(initial)) {
        lastUpdatedAt = initial.value.updatedAt;
      }
      return initial;
    }).pipe(Atom.withLabel(`environment-data:code-graph:status-stream-sync:${environmentId}`)),
  );

  const statusStream = ({
    environmentId,
  }: {
    readonly environmentId: EnvironmentId;
    readonly input: Record<string, never>;
  }) => statusStreamByEnvironment(environmentId);

  const refreshSnapshot = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.refresh(snapshot({ environmentId, input: {} }));
    });

  return {
    snapshot,
    checkStatus,
    statusStream,
    refreshSnapshot,
    updateConfig: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:code-graph:update-config",
      tag: WS_METHODS.codeGraphUpdateConfig,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    installBinary: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:code-graph:install-binary",
      tag: WS_METHODS.codeGraphInstallBinary,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    index: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:code-graph:index",
      tag: WS_METHODS.codeGraphIndex,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => repoScopeKey(environmentId, input),
      },
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    sync: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:code-graph:sync",
      tag: WS_METHODS.codeGraphSync,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => repoScopeKey(environmentId, input),
      },
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    cancelQueue: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:code-graph:cancel-queue",
      tag: WS_METHODS.codeGraphCancelQueue,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => `${environmentId}:${input.repoPath ?? "*"}`,
      },
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
    removeIndex: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:code-graph:remove-index",
      tag: WS_METHODS.codeGraphRemoveIndex,
      concurrency: {
        mode: "serial",
        key: ({ environmentId, input }) => repoScopeKey(environmentId, input),
      },
      onSuccess: ({ environmentId }, registry) => refreshSnapshot(registry, environmentId),
    }),
  };
}
