import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  type StorageCleanupSettings,
} from "@harpia/contracts";
import * as HostProcess from "@harpia/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as PendingSettleScripts from "../orchestration-v2/PendingSettleScripts.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import * as StorageCleanup from "../storageCleanup.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as ProjectPolicyService from "./ProjectPolicyService.ts";

const STRIPPED_GIT_HOOK_ENV_KEYS = new Set([
  "HARPIA_AGENT_SESSION",
  "HARPIA_THREAD_ID",
  "T3_ALLOW_PROTECTED_COMMIT",
  "T3_ALLOW_PROTECTED_PUSH",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
]);

const makePolicyLayer = (baseDir: string) => {
  const configLayer = ServerConfig.layerTest(baseDir, { prefix: "t3-pyramid-policy-" });
  const secretStoreLayer = ServerSecretStore.layer.pipe(
    Layer.provide(configLayer),
    Layer.provide(NodeCrypto.layerSecureRandom),
  );
  const policyLayer = ProjectPolicyService.layer.pipe(
    Layer.provide(secretStoreLayer),
    Layer.provide(NodeCrypto.layerSecureRandom),
  );
  return Layer.mergeAll(
    configLayer,
    secretStoreLayer,
    policyLayer,
    NodeCrypto.layerSecureRandom,
  ).pipe(Layer.provideMerge(NodeServices.layer));
};

const runRealGit = Effect.fn("worktreeTrustPyramid.runRealGit")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  envOverrides?: Readonly<Record<string, string>>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const baseEnv = yield* HostProcess.Environment;
  const cleanEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (STRIPPED_GIT_HOOK_ENV_KEYS.has(key.toUpperCase())) continue;
    cleanEnv[key] = value;
  }
  const env = envOverrides ? { ...cleanEnv, ...envOverrides } : cleanEnv;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make("git", [...args], {
          cwd,
          env,
          extendEnv: false,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          child.stderr.pipe(Stream.decodeText(), Stream.mkString),
          child.exitCode,
        ],
        { concurrency: 3 },
      );
      return { stdout, stderr, exitCode };
    }),
  );
});

const initRealRepo = Effect.fn("worktreeTrustPyramid.initRealRepo")(function* (repoDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(repoDir, { recursive: true });
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "test@example.com"],
    ["config", "user.name", "Test User"],
  ]) {
    const res = yield* runRealGit(repoDir, args);
    expect(res.exitCode).toBe(0);
  }
  yield* fs.writeFileString(path.join(repoDir, "README.md"), "initial\n");
  expect((yield* runRealGit(repoDir, ["add", "README.md"])).exitCode).toBe(0);
  expect((yield* runRealGit(repoDir, ["commit", "-m", "initial commit"])).exitCode).toBe(0);
});

const findExecutableOnPath = Effect.fn("worktreeTrustPyramid.findExecutableOnPath")(function* (
  name: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const dir of pathValue.split(path.sep === "\\" ? ";" : ":")) {
    if (dir.length === 0) continue;
    const candidate = path.join(dir, name);
    if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
      return candidate;
    }
  }
  return null;
});

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

function makeThreadShell(
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return {
    id: ThreadId.make("thread-pyramid-1"),
    projectId: ProjectId.make("project-1"),
    title: "Trust pyramid thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-pyramid-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "completed",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: at(-30 * DAY_MS),
    updatedAt: at(-10 * DAY_MS),
    archivedAt: null,
    settledOverride: null,
    settledAt: at(-DAY_MS),
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

const LOCAL_MERGE_CLEANUP_SETTINGS: StorageCleanupSettings = {
  ...DEFAULT_SERVER_SETTINGS.storageCleanup,
  worktreeAfterDays: null,
  worktreeSettledAfterDays: null,
  worktreeOnMerge: true,
  worktreeOnDelete: false,
  worktreeUnchanged: false,
};

const makeWorkflowAndCleanupFixture = (prefix: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const workflow = yield* GitWorkflowService.GitWorkflowService;
    const rootDir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }));
    const repo = path.join(rootDir, "my project repo");
    yield* fs.makeDirectory(repo, { recursive: true });
    yield* fs.makeDirectory(config.worktreesDir, { recursive: true });

    for (const args of [
      ["init", "-b", "main"],
      ["config", "user.email", "pyramid@example.test"],
      ["config", "user.name", "Pyramid Test"],
    ]) {
      yield* driver.execute({ operation: "pyramid.init", cwd: repo, args });
    }
    yield* fs.writeFileString(path.join(repo, "tracked.txt"), "base\n");
    yield* driver.execute({ operation: "pyramid.add", cwd: repo, args: ["add", "tracked.txt"] });
    yield* driver.execute({
      operation: "pyramid.commit",
      cwd: repo,
      args: ["commit", "-m", "initial"],
    });

    let threads: OrchestrationV2ThreadShell[] = [];
    const activated = yield* Deferred.make<void>();
    yield* Deferred.succeed(activated, undefined);

    const cleanupContext = yield* Layer.build(StorageCleanup.layer).pipe(
      Effect.provideService(GitVcsDriver.GitVcsDriver, driver),
      Effect.provideService(GitWorkflowService.GitWorkflowService, workflow),
      Effect.provideService(Settings.ServerSettingsService, {
        getSettings: Effect.succeed({
          ...DEFAULT_SERVER_SETTINGS,
          storageCleanup: LOCAL_MERGE_CLEANUP_SETTINGS,
        }),
        subscribeChanges: Effect.succeed(Stream.empty),
      } as unknown as Settings.ServerSettingsService["Service"]),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        list: () => Effect.succeed([{ workspaceRoot: repo }]),
        listShells: () =>
          Effect.succeed([{ id: ProjectId.make("project-1"), workspaceRoot: repo }]),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]),
      Effect.provideService(ProjectionStore.ProjectionStoreV2, {
        getShellSnapshot: (input?: { location?: string }) =>
          Effect.sync(() => ({
            threads: input?.location === "archive" ? [] : threads,
            archivedThreads: [],
          })),
        getThreadWorktreePaths: () =>
          Effect.sync(() =>
            threads.flatMap((thread) =>
              thread.worktreePath !== null
                ? [{ threadId: thread.id, worktreePath: thread.worktreePath }]
                : [],
            ),
          ),
        getThreadShell: (threadId: ThreadId) =>
          Effect.sync(() => threads.find((thread) => thread.id === threadId) ?? null),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        getShellSnapshot: (input?: { threadIds?: ReadonlyArray<ThreadId> }) =>
          Effect.sync(() => ({
            threads: threads.filter((thread) => input?.threadIds?.includes(thread.id) ?? true),
            archivedThreads: [],
          })),
        dispatch: (_command: OrchestrationV2ServerCommand) =>
          Effect.succeed({ sequence: 0, storedEvents: [] }),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      Effect.provideService(ProviderSessionManager.ProviderSessionManagerV2, {
        isLive: () => Effect.succeed(false),
      } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]),
      Effect.provideService(Orchestrator.OrchestratorV2, {
        streamDomainEvents: Stream.empty as Stream.Stream<OrchestrationV2DomainEvent>,
      } as unknown as Orchestrator.OrchestratorV2["Service"]),
      Effect.provideService(SqlClient.SqlClient, ((strings: TemplateStringsArray) =>
        Effect.sync(() => {
          const query = strings.join("");
          if (query.includes("retained_checkpoint_threads")) {
            return [];
          }
          if (query.includes('AS "worktreePath"')) {
            return threads.flatMap((thread) =>
              thread.worktreePath !== null ? [{ worktreePath: thread.worktreePath }] : [],
            );
          }
          return [];
        })) as unknown as SqlClient.SqlClient),
      Effect.provideService(GitManager.GitManager, {
        invalidateStatus: () => Effect.void,
        branchPullRequest: () => Effect.succeed(null),
        commitPullRequest: () => Effect.succeed(null),
      } as unknown as GitManager.GitManager["Service"]),
      Effect.provideService(TerminalManager.TerminalManager, {
        listMetadata: Effect.succeed([]),
      } as unknown as TerminalManager.TerminalManager["Service"]),
      Effect.provideService(PendingSettleScripts.PendingSettleScripts, {
        has: () => false,
        track: () => (effect) => effect,
        unstarted: [],
        enqueue: () => Effect.void,
        settle: () => Effect.void,
      }),
      Effect.provideService(ServerActivation, Deferred.await(activated)),
      Effect.provideService(TaskFolders.TaskFolders, {
        find: () => Effect.succeed(null),
        remove: () => Effect.succeed({ removed: [], kept: [] }),
      } as unknown as TaskFolders.TaskFolders["Service"]),
    );

    const branchExists = (branch: string) =>
      driver
        .execute({
          operation: "pyramid.branchExists",
          cwd: repo,
          args: ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
          allowNonZeroExit: true,
        })
        .pipe(Effect.map((result) => result.exitCode === 0));

    return {
      fs,
      path,
      config,
      driver,
      workflow,
      repo,
      cleanup: Context.get(cleanupContext, StorageCleanup.StorageCleanup),
      setThreads: (next: OrchestrationV2ThreadShell[]) => {
        threads = next;
      },
      branchExists,
    };
  });

const makeWorkflowLayer = (prefix: string) =>
  GitWorkflowService.layerGitOnly.pipe(
    Layer.provide(VcsDriverRegistry.layer),
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix }).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

describe("Worktree Trust Pyramid L3 real-git contract", () => {
  it.live(
    "enforces managed pre-commit rules across primary checkout, human terminals, linked worktrees, and paths with spaces",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pyramid-hooks-" });
          const repoDir = path.join(rootDir, "my project repo");
          const worktreeDir = path.join(rootDir, "my linked worktree");
          yield* initRealRepo(repoDir);

          yield* Effect.gen(function* () {
            const policy = yield* ProjectPolicyService.ProjectPolicyService;
            const status = yield* policy.installGuardHook({ repoPath: repoDir });
            expect(status.managedByT3).toBe(true);
            expect(status.upToDate).toBe(true);

            for (const kind of ["pre-push", "pre-commit", "post-merge"] as const) {
              const hookPath = status.hooks?.[kind]?.hookPath;
              expect(hookPath).toBeTruthy();
              const content = yield* fs.readFileString(hookPath!);
              expect(content.includes("\r\n")).toBe(false);
            }
          }).pipe(Effect.provide(makePolicyLayer(rootDir)));

          // 1. Primary checkout `main` blocks human commit unless T3_ALLOW_PROTECTED_COMMIT=1.
          yield* fs.writeFileString(path.join(repoDir, "README.md"), "blocked main\n");
          expect((yield* runRealGit(repoDir, ["add", "README.md"])).exitCode).toBe(0);
          const blockedMain = yield* runRealGit(repoDir, ["commit", "-m", "blocked on main"]);
          expect(blockedMain.exitCode).not.toBe(0);
          expect(blockedMain.stderr).toContain("harpia_worktree_handoff");
          expect(blockedMain.stderr).toContain("harpia_worktree_land");
          expect(blockedMain.stderr).toContain("T3_ALLOW_PROTECTED_COMMIT=1");

          const overrideMain = yield* runRealGit(repoDir, ["commit", "-m", "override main"], {
            T3_ALLOW_PROTECTED_COMMIT: "1",
          });
          expect(overrideMain.exitCode).toBe(0);

          // 2. Primary checkout feature branch blocks HARPIA_AGENT_SESSION=1, allows human HARPIA_THREAD_ID.
          expect(
            (yield* runRealGit(repoDir, ["checkout", "-b", "feat/primary-feature"])).exitCode,
          ).toBe(0);
          yield* fs.writeFileString(path.join(repoDir, "feature.txt"), "primary feature\n");
          expect((yield* runRealGit(repoDir, ["add", "feature.txt"])).exitCode).toBe(0);

          const blockedAgentPrimary = yield* runRealGit(
            repoDir,
            ["commit", "-m", "agent blocked"],
            { HARPIA_AGENT_SESSION: "1", HARPIA_THREAD_ID: "thread-agent" },
          );
          expect(blockedAgentPrimary.exitCode).not.toBe(0);
          expect(blockedAgentPrimary.stderr).toContain("harpia_worktree_handoff");
          expect(blockedAgentPrimary.stderr).toContain("harpia_worktree_land");

          const allowedHumanTerminal = yield* runRealGit(
            repoDir,
            ["commit", "-m", "human terminal allowed"],
            { HARPIA_THREAD_ID: "thread-1" },
          );
          expect(allowedHumanTerminal.exitCode).toBe(0);

          // 3. Linked worktree allows commits even when HARPIA_AGENT_SESSION=1 is set.
          expect(
            (yield* runRealGit(repoDir, ["worktree", "add", "-b", "feat/agent-wt", worktreeDir]))
              .exitCode,
          ).toBe(0);
          yield* fs.writeFileString(path.join(worktreeDir, "wt.txt"), "isolated commit\n");
          expect((yield* runRealGit(worktreeDir, ["add", "wt.txt"])).exitCode).toBe(0);

          const allowedAgentWorktree = yield* runRealGit(
            worktreeDir,
            ["commit", "-m", "agent commit in linked worktree"],
            { HARPIA_AGENT_SESSION: "1", HARPIA_THREAD_ID: "thread-2" },
          );
          expect(allowedAgentWorktree.exitCode).toBe(0);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "chains existing POSIX shell hooks and enforces guards under relative and absolute core.hooksPath",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pyramid-hookspath-" });

          // Relative core.hooksPath with existing #!/bin/sh pre-commit hook.
          const relRepo = path.join(rootDir, "rel repo spaces");
          yield* initRealRepo(relRepo);
          const relHooksDir = path.join(relRepo, ".githooks");
          const markerFile = path.join(relRepo, ".user-hook-ran");
          yield* fs.makeDirectory(relHooksDir, { recursive: true });
          const relPreCommit = path.join(relHooksDir, "pre-commit");
          yield* fs.writeFileString(
            relPreCommit,
            '#!/bin/sh\necho "user-hook-ok" > "$(git rev-parse --show-toplevel)/.user-hook-ran"\n',
          );
          yield* fs.chmod(relPreCommit, 0o755);
          expect(
            (yield* runRealGit(relRepo, ["config", "core.hooksPath", ".githooks"])).exitCode,
          ).toBe(0);

          // Absolute core.hooksPath with spaces.
          const absRepo = path.join(rootDir, "abs repo spaces");
          const absHooksDir = path.join(rootDir, "shared hooks dir");
          yield* initRealRepo(absRepo);
          expect(
            (yield* runRealGit(absRepo, ["config", "core.hooksPath", absHooksDir])).exitCode,
          ).toBe(0);

          yield* Effect.gen(function* () {
            const policy = yield* ProjectPolicyService.ProjectPolicyService;
            const relStatus = yield* policy.installGuardHook({ repoPath: relRepo, force: false });
            expect(relStatus.hooks?.["pre-commit"]?.hookPath).toBe(relPreCommit);
            expect(relStatus.hooks?.["pre-commit"]?.upToDate).toBe(true);
            const relContent = yield* fs.readFileString(relPreCommit);
            expect(relContent.includes("\r\n")).toBe(false);
            expect(relContent).toContain(".user-hook-ran");

            const absStatus = yield* policy.installGuardHook({ repoPath: absRepo, force: false });
            expect(absStatus.hooks?.["pre-commit"]?.hookPath).toBe(
              path.join(absHooksDir, "pre-commit"),
            );
            expect(absStatus.hooks?.["pre-commit"]?.upToDate).toBe(true);
            const absContent = yield* fs.readFileString(path.join(absHooksDir, "pre-commit"));
            expect(absContent.includes("\r\n")).toBe(false);
          }).pipe(Effect.provide(makePolicyLayer(rootDir)));

          // Relative core.hooksPath: blocked on main BEFORE user hook runs.
          yield* fs.writeFileString(path.join(relRepo, "a.txt"), "blocked\n");
          expect((yield* runRealGit(relRepo, ["add", "a.txt"])).exitCode).toBe(0);
          expect(
            (yield* runRealGit(relRepo, ["commit", "-m", "blocked on main"])).exitCode,
          ).not.toBe(0);
          expect(yield* fs.exists(markerFile)).toBe(false);

          // Relative core.hooksPath: allowed on feature branch and chains user hook.
          expect(
            (yield* runRealGit(relRepo, ["checkout", "-b", "feat/chained-hook"])).exitCode,
          ).toBe(0);
          expect(
            (yield* runRealGit(relRepo, ["commit", "-m", "allowed feature commit"])).exitCode,
          ).toBe(0);
          expect((yield* fs.readFileString(markerFile)).trim()).toBe("user-hook-ok");

          // Absolute core.hooksPath: blocks main unless T3_ALLOW_PROTECTED_COMMIT=1.
          yield* fs.writeFileString(path.join(absRepo, "b.txt"), "abs\n");
          expect((yield* runRealGit(absRepo, ["add", "b.txt"])).exitCode).toBe(0);
          expect((yield* runRealGit(absRepo, ["commit", "-m", "abs blocked"])).exitCode).not.toBe(
            0,
          );
          expect(
            (yield* runRealGit(absRepo, ["commit", "-m", "abs override"], {
              T3_ALLOW_PROTECTED_COMMIT: "1",
            })).exitCode,
          ).toBe(0);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "runs managed post-merge hook cleanly after real git merge when t3/harpia CLI is absent on PATH",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pyramid-postmerge-" });
          const repoDir = path.join(rootDir, "merge repo spaces");
          yield* initRealRepo(repoDir);

          yield* Effect.gen(function* () {
            const policy = yield* ProjectPolicyService.ProjectPolicyService;
            const status = yield* policy.installGuardHook({ repoPath: repoDir });
            expect(status.hooks?.["post-merge"]?.upToDate).toBe(true);
          }).pipe(Effect.provide(makePolicyLayer(rootDir)));

          expect((yield* runRealGit(repoDir, ["checkout", "-b", "feat/post-merge"])).exitCode).toBe(
            0,
          );
          yield* fs.writeFileString(path.join(repoDir, "merged.txt"), "merged payload\n");
          expect((yield* runRealGit(repoDir, ["add", "merged.txt"])).exitCode).toBe(0);
          expect((yield* runRealGit(repoDir, ["commit", "-m", "feat commit"])).exitCode).toBe(0);
          expect((yield* runRealGit(repoDir, ["checkout", "main"])).exitCode).toBe(0);

          // Build a minimal PATH directory containing only git so neither `t3` nor `harpia` is present.
          const gitBin = yield* findExecutableOnPath("git");
          expect(gitBin).not.toBeNull();
          const minimalBinDir = path.join(rootDir, "minimal-bin");
          yield* fs.makeDirectory(minimalBinDir, { recursive: true });
          yield* fs.symlink(gitBin!, path.join(minimalBinDir, "git"));

          const mergeResult = yield* runRealGit(
            repoDir,
            ["merge", "--no-ff", "feat/post-merge", "-m", "merge feat/post-merge"],
            { PATH: minimalBinDir },
          );
          expect(mergeResult.exitCode).toBe(0);
          expect(yield* fs.readFileString(path.join(repoDir, "merged.txt"))).toBe(
            "merged payload\n",
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each(["merge", "squash"] as const)(
    "lands a committed worktree via GitWorkflowService.landBranch (%s) and StorageCleanup removes worktree and settled branch",
    (strategy) =>
      Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* makeWorkflowAndCleanupFixture(`t3-pyramid-land-${strategy}-`);
          const branch = `feat/land-${strategy}`;
          const wtPath = fixture.path.join(fixture.config.worktreesDir, `wt-${strategy}`);
          yield* fixture.workflow.createWorktree({
            cwd: fixture.repo,
            refName: "main",
            baseRefName: "main",
            newRefName: branch,
            path: wtPath,
          });

          const createdFromSha = yield* fixture.workflow.readBranchCreatedFromSha(
            fixture.repo,
            branch,
          );
          expect(createdFromSha).not.toBeNull();

          yield* fixture.fs.writeFileString(
            fixture.path.join(wtPath, "tracked.txt"),
            `${strategy}-1\n`,
          );
          yield* fixture.driver.execute({
            operation: "pyramid.commit1",
            cwd: wtPath,
            args: ["commit", "-am", `${strategy} commit 1`],
          });
          if (strategy === "squash") {
            yield* fixture.fs.writeFileString(fixture.path.join(wtPath, "extra.txt"), "extra\n");
            yield* fixture.driver.execute({
              operation: "pyramid.addExtra",
              cwd: wtPath,
              args: ["add", "extra.txt"],
            });
            yield* fixture.driver.execute({
              operation: "pyramid.commit2",
              cwd: wtPath,
              args: ["commit", "-m", "squash commit 2"],
            });
            // Advance main on a disjoint file so squash merge is strictly non-fast-forward.
            yield* fixture.fs.writeFileString(
              fixture.path.join(fixture.repo, "main-only.txt"),
              "m\n",
            );
            yield* fixture.driver.execute({
              operation: "pyramid.addMain",
              cwd: fixture.repo,
              args: ["add", "main-only.txt"],
            });
            yield* fixture.driver.execute({
              operation: "pyramid.commitMain",
              cwd: fixture.repo,
              args: ["commit", "-m", "advance main"],
            });
          }

          const landed = yield* fixture.workflow.landBranch({
            repositoryRoot: fixture.repo,
            worktreePath: wtPath,
            sourceBranch: branch,
            strategy,
          });
          expect(landed.integratedByAncestor).toBe(strategy === "merge");
          expect(landed.integratedBySquash).toBe(strategy === "squash");

          fixture.setThreads([makeThreadShell({ branch, worktreePath: wtPath })]);
          const report = yield* fixture.cleanup.runNow;
          expect(report.entries[0]).toMatchObject({
            outcome: "removed",
            reason: "Merged into default branch",
          });
          expect(yield* fixture.fs.exists(wtPath)).toBe(false);
          expect(yield* fixture.branchExists(branch)).toBe(false);
        }),
      ).pipe(Effect.provide(makeWorkflowLayer(`t3-pyramid-land-${strategy}-`))),
  );

  it.live(
    "lands a squash branch on main with managed pre-commit hooks installed while preserving chained user pre-commit hooks",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* makeWorkflowAndCleanupFixture("t3-pyramid-land-squash-hooks-");
          const hookMarker = fixture.path.join(fixture.repo, ".git", "chained-pre-commit.marker");
          const preCommitPath = fixture.path.join(fixture.repo, ".git", "hooks", "pre-commit");
          yield* fixture.fs.writeFileString(
            preCommitPath,
            `#!/bin/sh\nprintf 'ran\\n' >> "${hookMarker}"\n`,
          );
          yield* fixture.fs.chmod(preCommitPath, 0o755);

          yield* Effect.gen(function* () {
            const policy = yield* ProjectPolicyService.ProjectPolicyService;
            const status = yield* policy.installGuardHook({ repoPath: fixture.repo });
            expect(status.managedByT3).toBe(true);
            expect(status.upToDate).toBe(true);
          }).pipe(Effect.provide(makePolicyLayer(fixture.path.dirname(fixture.repo))));

          const branch = "feat/land-squash-hooks";
          const wtPath = fixture.path.join(fixture.config.worktreesDir, "wt-squash-hooks");
          yield* fixture.workflow.createWorktree({
            cwd: fixture.repo,
            refName: "main",
            baseRefName: "main",
            newRefName: branch,
            path: wtPath,
          });

          yield* fixture.fs.writeFileString(
            fixture.path.join(wtPath, "tracked.txt"),
            "squash-with-hooks\n",
          );
          yield* fixture.driver.execute({
            operation: "pyramid.squashHooks.commitWt",
            cwd: wtPath,
            args: ["commit", "-am", "worktree change"],
          });

          // Advance main on a disjoint file so squash land must create a commit on main.
          yield* fixture.fs.writeFileString(
            fixture.path.join(fixture.repo, "main-only.txt"),
            "main-change\n",
          );
          yield* fixture.driver.execute({
            operation: "pyramid.squashHooks.addMain",
            cwd: fixture.repo,
            args: ["add", "main-only.txt"],
          });
          yield* fixture.driver.execute({
            operation: "pyramid.squashHooks.commitMain",
            cwd: fixture.repo,
            args: ["commit", "-m", "advance main"],
            env: { T3_ALLOW_PROTECTED_COMMIT: "1" },
          });

          const landed = yield* fixture.workflow
            .landBranch({
              repositoryRoot: fixture.repo,
              worktreePath: wtPath,
              sourceBranch: branch,
              strategy: "squash",
            })
            .pipe(Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "all" }));

          expect(landed.integratedBySquash).toBe(true);
          expect(
            yield* fixture.fs.readFileString(fixture.path.join(fixture.repo, "tracked.txt")),
          ).toBe("squash-with-hooks\n");
          expect(yield* fixture.fs.readFileString(hookMarker)).toContain("ran\n");
        }),
      ).pipe(Effect.provide(makeWorkflowLayer("t3-pyramid-land-squash-hooks-"))),
  );

  it.live(
    "preserves stdin ref tuples for chained user pre-push hooks when managed pre-push guard runs",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const rootDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-pyramid-prepush-stdin-",
          });
          const remoteDir = path.join(rootDir, "remote.git");
          const repoDir = path.join(rootDir, "repo");
          yield* fs.makeDirectory(remoteDir, { recursive: true });
          expect((yield* runRealGit(remoteDir, ["init", "--bare"])).exitCode).toBe(0);
          yield* initRealRepo(repoDir);
          expect(
            (yield* runRealGit(repoDir, ["remote", "add", "origin", remoteDir])).exitCode,
          ).toBe(0);

          const capturedRefs = path.join(rootDir, "captured-pre-push-stdin.txt");
          const prePushPath = path.join(repoDir, ".git", "hooks", "pre-push");
          yield* fs.writeFileString(prePushPath, `#!/bin/sh\ncat > "${capturedRefs}"\n`);
          yield* fs.chmod(prePushPath, 0o755);

          yield* Effect.gen(function* () {
            const policy = yield* ProjectPolicyService.ProjectPolicyService;
            const status = yield* policy.installGuardHook({ repoPath: repoDir });
            expect(status.managedByT3).toBe(true);
            expect(status.upToDate).toBe(true);
          }).pipe(Effect.provide(makePolicyLayer(rootDir)));

          expect(
            (yield* runRealGit(repoDir, ["checkout", "-b", "feat/prepush-stdin"])).exitCode,
          ).toBe(0);
          yield* fs.writeFileString(path.join(repoDir, "feature.txt"), "push me\n");
          expect((yield* runRealGit(repoDir, ["add", "feature.txt"])).exitCode).toBe(0);
          expect((yield* runRealGit(repoDir, ["commit", "-m", "feature commit"])).exitCode).toBe(0);

          const pushResult = yield* runRealGit(repoDir, ["push", "origin", "feat/prepush-stdin"]);
          expect(pushResult.exitCode).toBe(0);
          const stdinContent = yield* fs.readFileString(capturedRefs);
          expect(stdinContent).toContain("refs/heads/feat/prepush-stdin");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each([
    "zero-commit",
    "legacy-missing-sha",
    "dirty-after-land",
    "unmerged-commit",
  ] as const)("StorageCleanup negative control preserves worktree and branch: %s", (scenario) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeWorkflowAndCleanupFixture(`t3-pyramid-neg-${scenario}-`);
        const branch = `feat/neg-${scenario}`;
        const wtPath = fixture.path.join(fixture.config.worktreesDir, `wt-${scenario}`);
        yield* fixture.workflow.createWorktree({
          cwd: fixture.repo,
          refName: "main",
          baseRefName: "main",
          newRefName: branch,
          path: wtPath,
        });

        if (scenario === "legacy-missing-sha") {
          yield* fixture.driver.execute({
            operation: "pyramid.unsetSha",
            cwd: fixture.repo,
            args: ["config", "--unset", `branch.${branch}.t3-created-from-sha`],
          });
          yield* fixture.fs.writeFileString(fixture.path.join(wtPath, "tracked.txt"), "legacy\n");
          yield* fixture.driver.execute({
            operation: "pyramid.commitLegacy",
            cwd: wtPath,
            args: ["commit", "-am", "legacy commit"],
          });
          yield* fixture.workflow.landBranch({
            repositoryRoot: fixture.repo,
            worktreePath: wtPath,
            sourceBranch: branch,
            strategy: "merge",
          });
        } else if (scenario === "dirty-after-land") {
          yield* fixture.fs.writeFileString(fixture.path.join(wtPath, "tracked.txt"), "clean\n");
          yield* fixture.driver.execute({
            operation: "pyramid.commitClean",
            cwd: wtPath,
            args: ["commit", "-am", "clean commit"],
          });
          yield* fixture.workflow.landBranch({
            repositoryRoot: fixture.repo,
            worktreePath: wtPath,
            sourceBranch: branch,
            strategy: "merge",
          });
          yield* fixture.fs.writeFileString(
            fixture.path.join(wtPath, "tracked.txt"),
            "dirty uncommitted edit\n",
          );
        } else if (scenario === "unmerged-commit") {
          yield* fixture.fs.writeFileString(fixture.path.join(wtPath, "tracked.txt"), "wip\n");
          yield* fixture.driver.execute({
            operation: "pyramid.commitWip",
            cwd: wtPath,
            args: ["commit", "-am", "unmerged wip"],
          });
        }

        fixture.setThreads([makeThreadShell({ branch, worktreePath: wtPath })]);
        const report = yield* fixture.cleanup.runNow;
        expect(report.entries[0]?.outcome).toBe("kept");
        expect(yield* fixture.fs.exists(wtPath)).toBe(true);
        expect(yield* fixture.branchExists(branch)).toBe(true);
      }),
    ).pipe(Effect.provide(makeWorkflowLayer(`t3-pyramid-neg-${scenario}-`))),
  );

  it.live(
    "detects multi-root containers, enforces preflight atomicity, and blocks main commits in every child repo",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pyramid-multiroot-" });
          const containerDir = path.join(rootDir, "container");
          const repoA = path.join(containerDir, "repo-a");
          const repoB = path.join(containerDir, "repo-b");
          yield* initRealRepo(repoA);
          yield* initRealRepo(repoB);

          yield* Effect.gen(function* () {
            const policy = yield* ProjectPolicyService.ProjectPolicyService;

            const initial = yield* policy.checkGuardHook({ repoPath: containerDir });
            expect(initial.isGitRepo).toBe(true);
            expect(initial.isMultiRoot).toBe(true);
            expect(initial.repositories?.map((repo) => repo.name)).toEqual(["repo-a", "repo-b"]);

            // Put a python pre-commit hook in repo-b and confirm preflight leaves repo-a untouched.
            const repoBPreCommit = path.join(repoB, ".git", "hooks", "pre-commit");
            yield* fs.writeFileString(repoBPreCommit, "#!/usr/bin/env python3\nprint('keep')\n");
            const conflict = yield* policy
              .installGuardHook({ repoPath: containerDir, force: false })
              .pipe(Effect.flip);
            expect(conflict.code).toBe("hook_conflict");
            expect(conflict.detail).toContain("repo-b");
            for (const kind of ProjectPolicyService.ALL_GUARD_HOOK_KINDS) {
              expect(yield* fs.exists(path.join(repoA, ".git", "hooks", kind))).toBe(false);
            }

            // Force install writes all three hooks in both child repos.
            const installed = yield* policy.installGuardHook({
              repoPath: containerDir,
              force: true,
            });
            expect(installed.isGitRepo).toBe(true);
            expect(installed.isMultiRoot).toBe(true);
            expect(installed.managedByT3).toBe(true);
            expect(installed.upToDate).toBe(true);
            expect(installed.repositories?.map((repo) => repo.name)).toEqual(["repo-a", "repo-b"]);
          }).pipe(Effect.provide(makePolicyLayer(rootDir)));

          // Real `git commit` on `main` is blocked in BOTH child repos.
          for (const repoDir of [repoA, repoB]) {
            yield* fs.writeFileString(path.join(repoDir, "README.md"), "blocked multi-root\n");
            expect((yield* runRealGit(repoDir, ["add", "README.md"])).exitCode).toBe(0);
            const blocked = yield* runRealGit(repoDir, ["commit", "-m", "blocked on main"]);
            expect(blocked.exitCode).not.toBe(0);
            expect(blocked.stderr).toContain("harpia_worktree_handoff");
          }
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
