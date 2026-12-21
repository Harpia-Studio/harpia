import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthTerminalOperateScope,
  EnvironmentId,
  WS_METHODS,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type CodeGraphActionResult,
  type CodeGraphSnapshot,
  type CodeGraphStatusEvent,
} from "@harpia/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import * as RpcHttp from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import { CODE_GRAPH_STATUS_IDLE_TTL_MS, createCodeGraphEnvironmentAtoms } from "./codeGraph.ts";
import { runAtomCommand } from "./runtime.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";

const ENV_A = EnvironmentId.make("code-graph-env-a");
const ENV_B = EnvironmentId.make("code-graph-env-b");
const UPDATED_AT = "2026-12-21T19:00:00.000Z";

const sessionWithScopes = (scopes: readonly AuthEnvironmentScope[]): AuthSessionState => ({
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes,
  permissions: scopes,
});

function makeStatusEvent(overrides: Partial<CodeGraphStatusEvent> = {}): CodeGraphStatusEvent {
  return {
    phase: "idle",
    activeRepoPath: null,
    queueLength: 0,
    queuedRepoPaths: [],
    indexedRepoCount: 0,
    lastError: null,
    updatedAt: UPDATED_AT,
    ...overrides,
  };
}

function makeSnapshot(
  environmentLabel: string,
  overrides: Partial<CodeGraphSnapshot> = {},
): CodeGraphSnapshot {
  return {
    config: {
      enabled: true,
      binaryPath: null,
      parseWorkers: 2,
      noParallelResolve: true,
      maxConcurrentIndexJobs: 1,
      worktreeMode: "base_repo",
    },
    binary: {
      installed: true,
      version: "1.6.7",
      resolvedPath: `/tools/${environmentLabel}/codegraph`,
      managedPath: `/tools/${environmentLabel}/codegraph`,
      source: "managed",
      error: null,
    },
    status: makeStatusEvent(),
    projects: [],
    ...overrides,
  };
}

interface EnvFixture {
  readonly supervisor: EnvironmentSupervisor["Service"];
  readonly statusQueue: Queue.Queue<CodeGraphStatusEvent>;
  readonly subscriptionStarts: () => number;
  readonly stoppedStreams: Array<Deferred.Deferred<void>>;
  readonly rpcCalls: Array<{ readonly method: string; readonly input: unknown }>;
  readonly setSession: (next: AuthSessionState) => void;
  readonly getSession: () => AuthSessionState;
}

const makeEnvFixture = Effect.fn("CodeGraphTest.makeEnvFixture")(function* (
  environmentId: EnvironmentId,
  label: string,
  initialSnapshot: CodeGraphSnapshot,
) {
  let currentSnapshot = initialSnapshot;
  let currentSession = sessionWithScopes([]);
  let starts = 0;
  const statusQueue = yield* Queue.unbounded<CodeGraphStatusEvent>();
  const stoppedStreams: Array<Deferred.Deferred<void>> = [];
  const rpcCalls: Array<{ readonly method: string; readonly input: unknown }> = [];

  const client = {
    [WS_METHODS.codeGraphGetSnapshot]: (input: unknown) =>
      Effect.sync(() => {
        rpcCalls.push({ method: WS_METHODS.codeGraphGetSnapshot, input });
        return currentSnapshot;
      }),
    [WS_METHODS.codeGraphCheckStatus]: (input: unknown) =>
      Effect.sync(() => {
        rpcCalls.push({ method: WS_METHODS.codeGraphCheckStatus, input });
        return currentSnapshot;
      }),
    [WS_METHODS.codeGraphUpdateConfig]: (input: { readonly binaryPath?: string | null }) =>
      Effect.sync(() => {
        rpcCalls.push({ method: WS_METHODS.codeGraphUpdateConfig, input });
        currentSnapshot = {
          ...currentSnapshot,
          config: {
            ...currentSnapshot.config,
            ...(input.binaryPath !== undefined ? { binaryPath: input.binaryPath } : {}),
          },
        };
        return currentSnapshot;
      }),
    [WS_METHODS.codeGraphInstallBinary]: (input: unknown) =>
      Effect.sync(() => {
        rpcCalls.push({ method: WS_METHODS.codeGraphInstallBinary, input });
        return currentSnapshot;
      }),
    [WS_METHODS.codeGraphIndex]: (input: unknown) =>
      Effect.sync((): CodeGraphActionResult => {
        rpcCalls.push({ method: WS_METHODS.codeGraphIndex, input });
        return {
          queuedRepoPaths: ["/repo"],
          skippedRepoPaths: [],
          snapshot: currentSnapshot,
        };
      }),
    [WS_METHODS.codeGraphSync]: (input: unknown) =>
      Effect.sync((): CodeGraphActionResult => {
        rpcCalls.push({ method: WS_METHODS.codeGraphSync, input });
        return {
          queuedRepoPaths: ["/repo"],
          skippedRepoPaths: [],
          snapshot: currentSnapshot,
        };
      }),
    [WS_METHODS.codeGraphCancelQueue]: (input: unknown) =>
      Effect.sync(() => {
        rpcCalls.push({ method: WS_METHODS.codeGraphCancelQueue, input });
        return { cancelledCount: 1, snapshot: currentSnapshot };
      }),
    [WS_METHODS.codeGraphRemoveIndex]: (input: unknown) =>
      Effect.sync(() => {
        rpcCalls.push({ method: WS_METHODS.codeGraphRemoveIndex, input });
        return { removedRepoPaths: ["/repo"], snapshot: currentSnapshot };
      }),
    [WS_METHODS.codeGraphSubscribeStatus]: () =>
      Stream.unwrap(
        Effect.gen(function* () {
          starts += 1;
          const stopped = yield* Deferred.make<void>();
          stoppedStreams.push(stopped);
          yield* Effect.addFinalizer(() => Deferred.succeed(stopped, undefined));
          return Stream.fromQueue(statusQueue);
        }),
      ),
  } as unknown as RpcSession["client"];

  const target = new PrimaryConnectionTarget({
    environmentId,
    label,
    httpBaseUrl: `https://${label}.example.test`,
    wsBaseUrl: `wss://${label}.example.test`,
  });
  const preparedConnection: PreparedConnection = {
    environmentId,
    label,
    httpBaseUrl: target.httpBaseUrl,
    socketUrl: target.wsBaseUrl,
    httpAuthorization: null,
    target,
  };
  const supervisorState = yield* SubscriptionRef.make<SupervisorConnectionState>({
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    network: "online",
    phase: "connected",
    attempt: 1,
    generation: 1,
  });
  const supervisorSession = yield* SubscriptionRef.make(
    Option.some({ client } as unknown as RpcSession),
  );

  const supervisor = EnvironmentSupervisor.of({
    target,
    state: supervisorState,
    session: supervisorSession,
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
      Option.some(preparedConnection),
    ),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });

  return {
    supervisor,
    statusQueue,
    subscriptionStarts: () => starts,
    stoppedStreams,
    rpcCalls,
    setSession: (next: AuthSessionState) => {
      currentSession = next;
    },
    getSession: () => currentSession,
  } satisfies EnvFixture;
});

const makeHarness = Effect.fn("CodeGraphTest.makeHarness")(function* (
  registryOptions?: Parameters<typeof AtomRegistry.make>[0],
) {
  const envA = yield* makeEnvFixture(
    ENV_A,
    "env-a",
    makeSnapshot("env-a", {
      status: makeStatusEvent({ indexedRepoCount: 3 }),
    }),
  );
  const envB = yield* makeEnvFixture(
    ENV_B,
    "env-b",
    makeSnapshot("env-b", {
      config: {
        enabled: false,
        binaryPath: null,
        parseWorkers: 1,
        noParallelResolve: true,
        maxConcurrentIndexJobs: 1,
        worktreeMode: "isolated",
      },
      status: makeStatusEvent({ indexedRepoCount: 0 }),
    }),
  );

  const supervisors = new Map<EnvironmentId, EnvironmentSupervisor["Service"]>([
    [ENV_A, envA.supervisor],
    [ENV_B, envB.supervisor],
  ]);

  const run: EnvironmentRegistry["Service"]["run"] = (environmentId, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor, supervisors.get(environmentId)!);
  const followStream: EnvironmentRegistry["Service"]["followStream"] = (environmentId, stream) =>
    Stream.provideService(stream, EnvironmentSupervisor, supervisors.get(environmentId)!);

  const environmentRegistry = EnvironmentRegistry.of({
    run,
    followStream,
  } as unknown as EnvironmentRegistry["Service"]);

  const fetchFn: typeof fetch = async (request) => {
    const url = String(request);
    const session = url.startsWith("https://env-b.example.test")
      ? envB.getSession()
      : envA.getSession();
    return Response.json(session);
  };

  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry, environmentRegistry),
      RpcHttp.layerRemoteHttpClient(fetchFn),
    ),
  );
  const atoms = createCodeGraphEnvironmentAtoms(runtime);
  const sessionAtoms = createEnvironmentSessionAtoms(runtime);
  const registry = AtomRegistry.make(registryOptions);
  const sessionAtomA = sessionAtoms.sessionStateAtom(ENV_A);
  const sessionAtomB = sessionAtoms.sessionStateAtom(ENV_B);
  const unmountSessionA = registry.mount(sessionAtomA);
  const unmountSessionB = registry.mount(sessionAtomB);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unmountSessionA();
      unmountSessionB();
      registry.dispose();
    }),
  );

  const setEnvAScopes = Effect.fn("CodeGraphTest.setEnvAScopes")(function* (
    scopes: readonly AuthEnvironmentScope[],
  ) {
    envA.setSession(sessionWithScopes(scopes));
    registry.refresh(sessionAtomA);
    yield* AtomRegistry.getResult(registry, sessionAtomA, { suspendOnWaiting: true });
    yield* Effect.yieldNow;
  });

  return { atoms, registry, envA, envB, setEnvAScopes };
});

describe("codeGraph environment atoms", () => {
  it.effect(
    "isolates snapshot and statusStream state by environmentId and reuses unchanged events",
    () =>
      Effect.gen(function* () {
        const { atoms, registry, envA, envB } = yield* makeHarness();

        const snapA = yield* AtomRegistry.getResult(
          registry,
          atoms.snapshot({ environmentId: ENV_A, input: {} }),
          { suspendOnWaiting: true },
        );
        const snapB = yield* AtomRegistry.getResult(
          registry,
          atoms.snapshot({ environmentId: ENV_B, input: {} }),
          { suspendOnWaiting: true },
        );

        expect(snapA.binary.resolvedPath).toBe("/tools/env-a/codegraph");
        expect(snapA.status.indexedRepoCount).toBe(3);
        expect(snapB.binary.resolvedPath).toBe("/tools/env-b/codegraph");
        expect(snapB.config.enabled).toBe(false);
        expect(snapB.config.worktreeMode).toBe("isolated");

        const eventsA: Array<CodeGraphStatusEvent> = [];
        const eventsB: Array<CodeGraphStatusEvent> = [];

        const unsubA = registry.subscribe(
          atoms.statusStream({ environmentId: ENV_A, input: {} }),
          (result) => {
            if (AsyncResult.isSuccess(result)) eventsA.push(result.value);
          },
          { immediate: true },
        );
        const unsubB = registry.subscribe(
          atoms.statusStream({ environmentId: ENV_B, input: {} }),
          (result) => {
            if (AsyncResult.isSuccess(result)) eventsB.push(result.value);
          },
          { immediate: true },
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            unsubA();
            unsubB();
          }),
        );

        yield* Effect.yieldNow;

        const eventA1 = makeStatusEvent({
          phase: "indexing",
          activeRepoPath: "/env-a/repo-1",
          queueLength: 2,
          queuedRepoPaths: ["/env-a/repo-2"],
          indexedRepoCount: 3,
        });
        const eventA2Duplicate = makeStatusEvent({
          phase: "indexing",
          activeRepoPath: "/env-a/repo-1",
          queueLength: 2,
          queuedRepoPaths: ["/env-a/repo-2"],
          indexedRepoCount: 3,
        });
        const eventB1 = makeStatusEvent({
          phase: "syncing",
          activeRepoPath: "/env-b/repo-9",
          queueLength: 1,
          indexedRepoCount: 1,
        });

        yield* Queue.offer(envA.statusQueue, eventA1);
        yield* Queue.offer(envB.statusQueue, eventB1);
        yield* Effect.yieldNow;

        yield* Queue.offer(envA.statusQueue, eventA2Duplicate);
        yield* Effect.yieldNow;

        expect(eventsA).toHaveLength(2);
        expect(eventsA[0]?.activeRepoPath).toBe("/env-a/repo-1");
        expect(eventsA[1]).toBe(eventsA[0]);

        expect(eventsB).toHaveLength(1);
        expect(eventsB[0]?.activeRepoPath).toBe("/env-b/repo-9");
      }),
  );

  it.effect(
    "gates mutating commands with permissionAtom including AuthTerminalOperateScope for custom binaryPath",
    () =>
      Effect.gen(function* () {
        const { atoms, registry, envA, setEnvAScopes } = yield* makeHarness();
        const snapshotAtom = atoms.snapshot({ environmentId: ENV_A, input: {} });
        const unmountSnap = registry.mount(snapshotAtom);
        yield* Effect.addFinalizer(() => Effect.sync(() => unmountSnap()));
        yield* AtomRegistry.getResult(registry, snapshotAtom, { suspendOnWaiting: true });
        envA.rpcCalls.length = 0;

        yield* setEnvAScopes([]);

        expect(registry.get(atoms.updateConfig.permissionAtom(ENV_A))).toBe(false);
        expect(
          registry.get(
            atoms.updateConfig.permissionAtom(ENV_A, { binaryPath: "/custom/codegraph" }),
          ),
        ).toBe(false);
        expect(registry.get(atoms.installBinary.permissionAtom(ENV_A))).toBe(false);
        expect(registry.get(atoms.index.permissionAtom(ENV_A))).toBe(false);
        expect(registry.get(atoms.sync.permissionAtom(ENV_A))).toBe(false);
        expect(registry.get(atoms.cancelQueue.permissionAtom(ENV_A))).toBe(false);
        expect(registry.get(atoms.removeIndex.permissionAtom(ENV_A))).toBe(false);

        const deniedInstall = yield* Effect.promise(() =>
          runAtomCommand(
            registry,
            atoms.installBinary,
            { environmentId: ENV_A, input: {} },
            { reportFailure: false },
          ),
        );
        expect(deniedInstall._tag).toBe("Failure");
        expect(envA.rpcCalls).toHaveLength(0);

        yield* setEnvAScopes([AuthSettingsWriteScope, AuthProvidersManageScope]);

        expect(registry.get(atoms.updateConfig.permissionAtom(ENV_A))).toBe(true);
        expect(registry.get(atoms.updateConfig.permissionAtom(ENV_A, { enabled: false }))).toBe(
          true,
        );
        expect(registry.get(atoms.updateConfig.permissionAtom(ENV_A, { binaryPath: null }))).toBe(
          true,
        );
        expect(
          registry.get(
            atoms.updateConfig.permissionAtom(ENV_A, { binaryPath: "/custom/codegraph" }),
          ),
        ).toBe(false);
        expect(registry.get(atoms.installBinary.permissionAtom(ENV_A))).toBe(true);
        expect(registry.get(atoms.index.permissionAtom(ENV_A))).toBe(false);
        expect(registry.get(atoms.sync.permissionAtom(ENV_A))).toBe(false);
        expect(registry.get(atoms.cancelQueue.permissionAtom(ENV_A))).toBe(false);
        expect(registry.get(atoms.removeIndex.permissionAtom(ENV_A))).toBe(false);

        const deniedCustomPath = yield* Effect.promise(() =>
          runAtomCommand(
            registry,
            atoms.updateConfig,
            {
              environmentId: ENV_A,
              input: { binaryPath: "/custom/codegraph" },
            },
            { reportFailure: false },
          ),
        );
        expect(deniedCustomPath._tag).toBe("Failure");
        expect(envA.rpcCalls).toHaveLength(0);

        yield* setEnvAScopes([
          AuthSettingsWriteScope,
          AuthProvidersManageScope,
          AuthTerminalOperateScope,
        ]);

        expect(
          registry.get(
            atoms.updateConfig.permissionAtom(ENV_A, { binaryPath: "/custom/codegraph" }),
          ),
        ).toBe(true);

        const updated = yield* Effect.promise(() =>
          runAtomCommand(registry, atoms.updateConfig, {
            environmentId: ENV_A,
            input: { binaryPath: "/custom/codegraph" },
          }),
        );
        expect(updated._tag).toBe("Success");
        yield* Effect.yieldNow;
        expect(envA.rpcCalls.map((call) => call.method)).toEqual([
          WS_METHODS.codeGraphUpdateConfig,
          WS_METHODS.codeGraphGetSnapshot,
        ]);

        yield* setEnvAScopes([AuthOrchestrationOperateScope]);

        expect(registry.get(atoms.index.permissionAtom(ENV_A))).toBe(true);
        expect(registry.get(atoms.sync.permissionAtom(ENV_A))).toBe(true);
        expect(registry.get(atoms.cancelQueue.permissionAtom(ENV_A))).toBe(true);
        expect(registry.get(atoms.removeIndex.permissionAtom(ENV_A))).toBe(true);

        const indexed = yield* Effect.promise(() =>
          runAtomCommand(registry, atoms.index, {
            environmentId: ENV_A,
            input: { repoPath: "/repo" },
          }),
        );
        expect(indexed._tag).toBe("Success");
        yield* Effect.yieldNow;
        expect(envA.rpcCalls.some((call) => call.method === WS_METHODS.codeGraphIndex)).toBe(true);
      }),
  );

  it.effect("unsubscribes statusStream cleanly after idleTtlMs", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));

      const { atoms, registry, envA } = yield* makeHarness({
        scheduleTask: (task) => {
          let cancelled = false;
          queueMicrotask(() => {
            if (!cancelled) task();
          });
          return () => {
            cancelled = true;
          };
        },
      });
      const firstValue = yield* Deferred.make<void>();

      const unsubscribe = registry.subscribe(
        atoms.statusStream({ environmentId: ENV_A, input: {} }),
        (result) => {
          if (AsyncResult.isSuccess(result)) {
            Deferred.doneUnsafe(firstValue, Effect.exit(Effect.void));
          }
        },
        { immediate: true },
      );
      yield* Effect.yieldNow;

      yield* Queue.offer(envA.statusQueue, makeStatusEvent({ phase: "indexing", queueLength: 1 }));
      yield* Deferred.await(firstValue);

      expect(envA.subscriptionStarts()).toBe(1);
      expect(envA.stoppedStreams).toHaveLength(1);
      const stopped = envA.stoppedStreams[0]!;
      expect(yield* Deferred.isDone(stopped)).toBe(false);

      unsubscribe();
      yield* Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));

      vi.advanceTimersByTime(CODE_GRAPH_STATUS_IDLE_TTL_MS - 1);
      yield* Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));
      yield* Effect.yieldNow;
      expect(yield* Deferred.isDone(stopped)).toBe(false);

      // AtomRegistry buckets idle TTL sweeps, so advance slightly past idleTtlMs after confirming it stays live before idleTtlMs.
      vi.advanceTimersByTime(1_001);
      yield* Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));
      yield* Effect.yieldNow;
      expect(yield* Deferred.isDone(stopped)).toBe(true);
    }),
  );

  it.effect(
    "refreshes snapshot when statusStream emits a new updatedAt after initial emission",
    () =>
      Effect.gen(function* () {
        const { atoms, registry, envA } = yield* makeHarness();
        const snapshotAtom = atoms.snapshot({ environmentId: ENV_A, input: {} });
        const statusAtom = atoms.statusStream({ environmentId: ENV_A, input: {} });
        const received = yield* Queue.unbounded<CodeGraphStatusEvent>();
        const unmountSnap = registry.mount(snapshotAtom);
        const unsubscribeStream = registry.subscribe(
          statusAtom,
          (result) => {
            if (AsyncResult.isSuccess(result)) {
              Queue.offerUnsafe(received, result.value);
            }
          },
          { immediate: true },
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            unsubscribeStream();
            unmountSnap();
          }),
        );

        yield* AtomRegistry.getResult(registry, snapshotAtom, { suspendOnWaiting: true });
        envA.rpcCalls.length = 0;

        // Initial stream emission should not trigger a redundant snapshot refresh.
        yield* Queue.offer(
          envA.statusQueue,
          makeStatusEvent({
            phase: "indexing",
            queueLength: 1,
            updatedAt: "2026-04-20T12:00:01.000Z",
          }),
        );
        expect((yield* Queue.take(received)).updatedAt).toBe("2026-04-20T12:00:01.000Z");
        yield* Effect.yieldNow;
        expect(
          envA.rpcCalls.filter((call) => call.method === WS_METHODS.codeGraphGetSnapshot),
        ).toHaveLength(0);

        // Duplicate updatedAt should not refresh snapshot.
        yield* Queue.offer(
          envA.statusQueue,
          makeStatusEvent({
            phase: "indexing",
            queueLength: 1,
            updatedAt: "2026-04-20T12:00:01.000Z",
          }),
        );
        expect((yield* Queue.take(received)).updatedAt).toBe("2026-04-20T12:00:01.000Z");
        yield* Effect.yieldNow;
        expect(
          envA.rpcCalls.filter((call) => call.method === WS_METHODS.codeGraphGetSnapshot),
        ).toHaveLength(0);

        // New updatedAt after initial emission should refresh snapshot.
        yield* Queue.offer(
          envA.statusQueue,
          makeStatusEvent({
            phase: "idle",
            queueLength: 0,
            updatedAt: "2026-04-20T12:00:05.000Z",
          }),
        );
        expect((yield* Queue.take(received)).updatedAt).toBe("2026-04-20T12:00:05.000Z");
        yield* AtomRegistry.getResult(registry, snapshotAtom, { suspendOnWaiting: true });
        yield* Effect.yieldNow;
        expect(
          envA.rpcCalls.filter((call) => call.method === WS_METHODS.codeGraphGetSnapshot),
        ).toHaveLength(1);
      }),
  );
});
