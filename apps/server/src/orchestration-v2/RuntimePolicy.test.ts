import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type ManagedPolicySummary,
  type ModelSelection,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
  ThreadId,
} from "@harpia/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import type { ProviderInstance } from "@harpia/provider-core/server/driver";
import * as HarpiaProjectFileLoader from "../project/HarpiaProjectFileLoader.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

const projectId = ProjectId.make("project:runtime-policy");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.5",
} satisfies ModelSelection;

function makeThread(input: {
  readonly now: DateTime.Utc;
  readonly worktreePath: string | null;
  readonly runtimeMode?: RuntimeMode;
}): OrchestrationV2AppThread {
  const threadId = ThreadId.make("thread:runtime-policy");
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Runtime policy",
    providerInstanceId,
    modelSelection,
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: input.worktreePath,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

const grokInstanceId = ProviderInstanceId.make("grok");
const antigravityInstanceId = ProviderInstanceId.make("antigravity");
const supportedRuntimeModesByInstance = new Map<ProviderInstanceId, ReadonlyArray<RuntimeMode>>([
  [grokInstanceId, ["approval-required", "auto", "full-access"]],
  [antigravityInstanceId, ["approval-required", "auto-accept-edits", "full-access"]],
]);
const providerInstanceFor = (instanceId: ProviderInstanceId) =>
  ({
    snapshot: {
      getSnapshot: Effect.succeed({
        supportedRuntimeModes: supportedRuntimeModesByInstance.get(instanceId),
      } as ServerProvider),
    },
  }) as ProviderInstance;

const noWorkspace = { folders: [], extraRoots: [] };
const trackedWorkspace = {
  folders: [
    { name: "api", path: "/project-root/api", isGitRepository: true },
    { name: "docs", path: "/elsewhere/docs", isGitRepository: false },
  ],
  extraRoots: ["/elsewhere/docs"],
};

const layerWorkspaceFoldersTest = Layer.mock(WorkspaceFolders.WorkspaceFolders)({
  forThread: (input) =>
    Effect.succeed(input.worktreePath === null ? trackedWorkspace : noWorkspace),
});

const layerWithPolicy = (
  policy?: ManagedPolicySummary,
  layerWorkspaceFolders: Layer.Layer<WorkspaceFolders.WorkspaceFolders> = layerWorkspaceFoldersTest,
) =>
  RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(ServerSettings.layerTest({ worktreeIsolation: "optional" }, policy)),
    Layer.provide(layerWorkspaceFolders),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (instanceId) => Effect.succeed(providerInstanceFor(instanceId)),
        listInstances: Effect.succeed([]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectStore.ProjectStoreV2)({
        get: () =>
          Effect.succeedSome({
            projectId,
            title: "Project",
            workspaceRoot: "/project-root",
            defaultModelSelection: null,
            defaultThreadEnvMode: null,
            hasCustomTitle: false,
            autoPull: false,
            faviconPath: null,
            projectIcon: null,
            scripts: [],
            trackedFolders: [],
            pinnedAt: null,
            pinOrderKey: null,
            archivedAt: null,
            createdAt: "2026-06-21T00:00:00.000Z",
            updatedAt: "2026-06-21T00:00:00.000Z",
            deletedAt: null,
          }),
      }),
    ),
  );

const layerTest = layerWithPolicy();

// The real folder resolution over a recorded task folder, for a project that tracks `/tracked/api`.
const layerTaskFolderStore = TaskFolderStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(NodeServices.layer),
);
const layerTaskFolderPolicy = layerWithPolicy(
  undefined,
  WorkspaceFolders.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerTaskFolderStore,
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              projectId,
              workspaceRoot: "/project-root",
              trackedFolders: [{ name: "api", path: "/tracked/api" }],
            } as never),
        }),
      ),
    ),
    Layer.provide(NodeServices.layer),
    Layer.orDie,
  ),
).pipe(Layer.provideMerge(layerTaskFolderStore));

it.layer(layerTest)("RuntimePolicyV2", (it) => {
  it.effect("runs a mode the provider does not offer in Supervised", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const modeFor = (instanceId: ProviderInstanceId, runtimeMode: RuntimeMode) =>
        policy
          .resolve({
            thread: makeThread({ now, worktreePath: null, runtimeMode }),
            modelSelection: { instanceId, model: "test-model" },
          })
          .pipe(Effect.map((resolved) => resolved.runtimeMode));

      assert.equal(yield* modeFor(grokInstanceId, "auto-accept-edits"), "approval-required");
      assert.equal(yield* modeFor(grokInstanceId, "auto"), "auto");
      assert.equal(yield* modeFor(grokInstanceId, "full-access"), "full-access");
      assert.equal(yield* modeFor(providerInstanceId, "auto-accept-edits"), "auto-accept-edits");
    }),
  );
});

it.layer(layerTaskFolderPolicy)("RuntimePolicyV2 in a task folder", (it) => {
  it.effect("reaches the task folder's worktrees, never the checkouts they were made from", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const taskFolders = yield* TaskFolderStore.TaskFolderStore;
      const worktreePath = "/worktrees/task/project-root";
      yield* taskFolders.put({
        root: "/worktrees/task",
        projectId,
        projectRoot: "/project-root",
        anchor: "/",
        projectPath: worktreePath,
        projectIsWorktree: true,
        repositories: [
          {
            repositoryPath: "/tracked/api",
            worktreePath: "/worktrees/task/tracked/api",
            name: "api",
          },
        ],
      });

      const { workspace } = yield* policy.resolve({
        thread: makeThread({ now: yield* DateTime.now, worktreePath }),
        modelSelection,
      });

      assert.deepEqual(
        { folders: workspace?.folders.map((folder) => folder.path), roots: workspace?.extraRoots },
        { folders: ["/worktrees/task/tracked/api"], roots: ["/worktrees/task/tracked/api"] },
      );
    }),
  );
});

it.layer(
  layerWithPolicy({
    organization: "Example Corp",
    lockedSettings: [],
    limits: { maxRuntimeMode: "auto-accept-edits" },
  }),
)("RuntimePolicyV2 under a runtime mode ceiling", (it) => {
  it.effect("refuses to start a turn above the ceiling, such as one resumed after a restart", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolve = (runtimeMode: RuntimeMode) =>
        policy.resolve({
          thread: makeThread({ now, worktreePath: "/work", runtimeMode }),
          modelSelection,
        });

      const refused = yield* resolve("full-access").pipe(Effect.flip);
      assert.equal(refused._tag, "RuntimePolicyAboveCeilingError");
      assert.equal(
        refused.message,
        "Example Corp limits threads to Auto-accept edits. Switch this thread's mode to continue.",
      );
      const allowed = yield* resolve("auto-accept-edits");
      assert.equal(allowed.runtimeMode, "auto-accept-edits");
      assert.equal(allowed.maxRuntimeMode, "auto-accept-edits");
    }),
  );
});

it.layer(NodeServices.layer)("RuntimePolicyV2 worktree isolation", (it) => {
  const makeIsolationLayer = (options: {
    readonly workspaceRoot: string;
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
    readonly isGitRepo?: boolean;
    readonly isScratch?: boolean;
  }) =>
    RuntimePolicy.layerFromProjectStore.pipe(
      Layer.provide(ServerSettings.layerTest(options.settings ?? {})),
      Layer.provide(layerWorkspaceFoldersTest),
      Layer.provide(
        Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
          getInstance: (instanceId) => Effect.succeed(providerInstanceFor(instanceId)),
          listInstances: Effect.succeed([]),
          listUnavailable: Effect.succeed([]),
          streamChanges: Stream.empty,
          subscribeChanges: Effect.never,
        }),
      ),
      Layer.provide(
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              projectId,
              title: "Project",
              workspaceRoot: options.workspaceRoot,
              defaultModelSelection: null,
              defaultThreadEnvMode: null,
              hasCustomTitle: false,
              autoPull: false,
              faviconPath: null,
              projectIcon: null,
              scripts: [],
              trackedFolders: [],
              pinnedAt: null,
              pinOrderKey: null,
              archivedAt: null,
              createdAt: "2026-06-21T00:00:00.000Z",
              updatedAt: "2026-06-21T00:00:00.000Z",
              deletedAt: null,
            }),
        }),
      ),
      Layer.provide(HarpiaProjectFileLoader.layer),
      Layer.provide(
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          execute: () =>
            Effect.succeed({
              exitCode: (options.isGitRepo ?? true) ? 0 : 128,
              stdout: (options.isGitRepo ?? true) ? "true\n" : "",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            } as never),
        }),
      ),
      Layer.provide(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(options.isScratch ?? false),
        }),
      ),
    );

  it.effect(
    "fails closed with RuntimePolicyWorktreeRequiredError on primary checkout and allows linked worktrees",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-runtime-policy-iso-" });
        const repo = path.join(tmp, "repo");
        const linked = path.join(tmp, "worktree-1");
        const repoLink = path.join(tmp, "repo-symlink");
        yield* fs.makeDirectory(repo);
        yield* fs.makeDirectory(linked);
        yield* fs.symlink(repo, repoLink);

        const now = yield* DateTime.now;
        yield* Effect.gen(function* () {
          const policy = yield* RuntimePolicy.RuntimePolicyV2;

          const rootRefused = yield* policy
            .resolve({ thread: makeThread({ now, worktreePath: null }), modelSelection })
            .pipe(Effect.flip);
          assert.equal(rootRefused._tag, "RuntimePolicyWorktreeRequiredError");
          assert.include(rootRefused.message, "harpia_worktree_handoff");

          const symlinkRefused = yield* policy
            .resolve({ thread: makeThread({ now, worktreePath: repoLink }), modelSelection })
            .pipe(Effect.flip);
          assert.equal(symlinkRefused._tag, "RuntimePolicyWorktreeRequiredError");
          assert.include(symlinkRefused.message, "harpia_worktree_handoff");

          const allowed = yield* policy.resolve({
            thread: makeThread({ now, worktreePath: linked }),
            modelSelection,
          });
          assert.equal(allowed.cwd, linked);
        }).pipe(
          Effect.provide(
            makeIsolationLayer({
              workspaceRoot: repo,
              settings: { worktreeIsolation: "required" },
              isGitRepo: true,
            }),
          ),
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "enforces worktreeIsolation from harpia.json and exempts non-git or Scratch projects",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repo = yield* fs.makeTempDirectoryScoped({ prefix: "harpia-runtime-policy-file-" });
        yield* fs.writeFileString(
          path.join(repo, "harpia.json"),
          JSON.stringify({ worktreeIsolation: "required" }),
        );
        const now = yield* DateTime.now;

        const refused = yield* Effect.flatMap(RuntimePolicy.RuntimePolicyV2, (policy) =>
          policy.resolve({ thread: makeThread({ now, worktreePath: null }), modelSelection }),
        ).pipe(
          Effect.flip,
          Effect.provide(makeIsolationLayer({ workspaceRoot: repo, isGitRepo: true })),
        );
        assert.equal(refused._tag, "RuntimePolicyWorktreeRequiredError");

        const nonGitAllowed = yield* Effect.flatMap(RuntimePolicy.RuntimePolicyV2, (policy) =>
          policy.resolve({ thread: makeThread({ now, worktreePath: null }), modelSelection }),
        ).pipe(Effect.provide(makeIsolationLayer({ workspaceRoot: repo, isGitRepo: false })));
        assert.equal(nonGitAllowed.cwd, repo);

        const scratchAllowed = yield* Effect.flatMap(RuntimePolicy.RuntimePolicyV2, (policy) =>
          policy.resolve({ thread: makeThread({ now, worktreePath: null }), modelSelection }),
        ).pipe(
          Effect.provide(
            makeIsolationLayer({
              workspaceRoot: repo,
              settings: { worktreeIsolation: "required" },
              isGitRepo: true,
              isScratch: true,
            }),
          ),
        );
        assert.equal(scratchAllowed.cwd, repo);
      }).pipe(Effect.scoped),
  );
});
