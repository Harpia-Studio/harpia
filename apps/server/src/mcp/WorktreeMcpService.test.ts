import { describe, expect, it, vi } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  GitCommandError,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type Project,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  WorktreeMcpHandoffInput,
} from "@harpia/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
} from "../orchestration-v2/Orchestrator.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as WorktreeMcpService from "./WorktreeMcpService.ts";

const environmentId = EnvironmentId.make("environment-worktree-test");
const threadId = ThreadId.make("thread-worktree-test");
const projectId = ProjectId.make("project-worktree-test");
const workspaceRoot = "/repo/project";

const makeScope = (
  capabilities: ReadonlySet<McpInvocationContext.McpCapability>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "provider-session-worktree-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-worktree-test",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  },
  client: undefined,
  capabilities,
  issuedAt: 1,
});

interface ThreadFixture {
  readonly linkOrigin?: OrchestrationV2ThreadProjection["thread"]["linkOrigin"];
  readonly runtimeMode?: OrchestrationV2ThreadProjection["thread"]["runtimeMode"];
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
  readonly archivedAt?: string | null;
  readonly deletedAt?: string | null;
}

const makeProjection = (overrides: ThreadFixture = {}): OrchestrationV2ThreadProjection =>
  ({
    thread: {
      id: threadId,
      projectId,
      title: "Worktree test thread",
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      archivedAt: null,
      deletedAt: null,
      ...overrides,
    },
  }) as OrchestrationV2ThreadProjection;

const project: Project = {
  id: projectId,
  title: "Worktree test project",
  workspaceRoot,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
} as Project;

interface HarnessOptions {
  readonly git?: Partial<GitWorkflowService.GitWorkflowService["Service"]>;
  readonly taskFolders?: Partial<TaskFolders.TaskFolders["Service"]>;
  readonly workspaceFolders?: Partial<WorkspaceFolders.WorkspaceFolders["Service"]>;
  readonly providerSessions?: Partial<ProviderSessionManager.ProviderSessionManagerV2["Service"]>;
  readonly terminalManager?: Partial<TerminalManager.TerminalManager["Service"]>;
  readonly siblingThreads?: ReadonlyArray<Partial<OrchestrationV2ThreadShell>>;
  readonly thread?: ThreadFixture | null;
  readonly threadReadError?: "projection" | "dispatch";
  readonly capabilities?: ReadonlySet<McpInvocationContext.McpCapability>;
  readonly currentBranch?: string | null;
  readonly notARepo?: boolean;
  readonly newWorktreesStartFromOrigin?: boolean;
  readonly projectNewWorktreesStartFromOrigin?: boolean;
  readonly setupScript?: "started" | "no-script" | "fails" | "dies";
  readonly dispatchFails?: boolean;
  readonly dispatchError?: unknown;
  readonly dispatchDies?: boolean;
  readonly dispatchInterrupts?: boolean;
  readonly dispatchGate?: Effect.Effect<void>;
  readonly threadAttachedOnRecheck?: boolean;
  readonly threadArchivedOnRecheck?: boolean;
  readonly threadReadFailsOnRecheck?: boolean;
  readonly projectMissing?: boolean;
  readonly projectReadFails?: boolean;
  readonly existingBranchWorktreePath?: string | null;
  readonly createWorktreeFails?: boolean;
  readonly fetchWorktreeBaseFails?: boolean;
  readonly worktreeBaseMissing?: boolean;
  readonly removeWorktreeFails?: boolean;
  readonly deleteLocalBranchFails?: boolean;
  readonly createWorktreeGate?: Effect.Effect<void>;
  readonly existsFails?: boolean;
  readonly threadLaunches?: Partial<ThreadLaunchService.ThreadLaunchService["Service"]>;
}

const makeHarness = (options: HarnessOptions = {}) => {
  const thread = options.thread === undefined ? {} : options.thread;
  const scope = makeScope(options.capabilities ?? new Set(["preview", "worktree"]));
  const dispatch = vi.fn((_: unknown) =>
    (options.dispatchGate ?? Effect.void).pipe(
      Effect.andThen(
        options.dispatchInterrupts
          ? (Effect.failCause(Cause.interrupt()) as never)
          : options.dispatchDies
            ? Effect.die(new Error("dispatch defect"))
            : options.dispatchError !== undefined
              ? (Effect.fail(options.dispatchError) as never)
              : options.dispatchFails
                ? (Effect.fail("simulated dispatch failure") as never)
                : Effect.succeed({ sequence: 1, storedEvents: [] }),
      ),
    ),
  );
  const listLocalBranchNames = vi.fn((_: string) =>
    Effect.succeed(
      options.existingBranchWorktreePath === undefined
        ? ["dev"]
        : ["dev", "feature/taken", "feature/taken-idle"],
    ),
  );
  const getThreadRecords = vi.fn((id: ThreadId) => {
    if (options.threadReadError === "dispatch") {
      return Effect.fail(
        new OrchestratorDispatchError({
          commandId: CommandId.make("command:test:read"),
          commandType: "thread.metadata.update",
        }),
      ) as never;
    }
    if (options.threadReadFailsOnRecheck === true && getThreadRecords.mock.calls.length > 1) {
      return Effect.fail(
        new OrchestratorDispatchError({
          commandId: CommandId.make("command:test:recheck"),
          commandType: "thread.metadata.update",
        }),
      ) as never;
    }
    if (
      options.threadAttachedOnRecheck === true &&
      getThreadRecords.mock.calls.length > 1 &&
      thread !== null
    ) {
      return Effect.succeed(
        makeProjection({ ...thread, worktreePath: "/worktrees/project/raced" }),
      );
    }
    if (
      options.threadArchivedOnRecheck === true &&
      getThreadRecords.mock.calls.length > 1 &&
      thread !== null
    ) {
      return Effect.succeed(makeProjection({ ...thread, archivedAt: "2026-01-02T00:00:00.000Z" }));
    }
    return id === threadId && thread !== null
      ? Effect.succeed(makeProjection(thread))
      : Effect.fail(new OrchestratorProjectionError({ threadId: id }));
  });
  const getById = vi.fn((id: ProjectId) =>
    options.projectReadFails
      ? (Effect.fail("simulated project read failure") as never)
      : Effect.succeed(
          id === projectId && options.projectMissing !== true
            ? Option.some(project)
            : Option.none(),
        ),
  );
  const removeWorktree = vi.fn((_: unknown) =>
    options.removeWorktreeFails
      ? (Effect.fail("simulated worktree removal failure") as never)
      : Effect.void,
  );
  const deleteLocalBranch = vi.fn((_: unknown) =>
    options.deleteLocalBranchFails
      ? (Effect.fail("simulated local branch deletion failure") as never)
      : Effect.void,
  );
  const fetchWorktreeBaseCommit = vi.fn((_: unknown) =>
    options.fetchWorktreeBaseFails
      ? (Effect.fail("simulated fetch failure") as never)
      : options.worktreeBaseMissing
        ? Effect.succeed(null)
        : Effect.succeed({ commitSha: "abc123", remoteRefName: "origin/dev" }),
  );
  const createWorktree = vi.fn(
    (input: { readonly newRefName?: string | undefined; readonly path: string | null }) =>
      options.createWorktreeFails
        ? (Effect.fail("simulated worktree creation failure") as never)
        : (options.createWorktreeGate ?? Effect.void).pipe(
            Effect.andThen(
              Effect.succeed({
                worktree: {
                  path: input.path ?? `/worktrees/project/${input.newRefName}`,
                  refName: input.newRefName ?? "detached",
                },
              }),
            ),
          ),
  );
  const listRefs = vi.fn((input: { readonly cwd: string; readonly query?: string | undefined }) =>
    Effect.succeed({
      refs:
        options.existingBranchWorktreePath === undefined
          ? []
          : [
              {
                name: input.query ?? "",
                current: false,
                isDefault: false,
                worktreePath: options.existingBranchWorktreePath,
              },
            ],
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: null,
      totalCount: options.existingBranchWorktreePath === undefined ? 0 : 1,
    }),
  );
  const localStatus = vi.fn((_: unknown) =>
    Effect.succeed({
      isRepo: options.notARepo !== true,
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: options.currentBranch === undefined ? "dev" : options.currentBranch,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
    }),
  );
  const refreshStatus = vi.fn((_: string) => Effect.die("refreshStatus stub"));
  const refreshAfterCheckout = vi.fn((_: string) => Effect.void);
  const preflightLand = vi.fn((input: GitWorkflowService.GitWorkflowPreflightLandInput) =>
    Effect.gen(function* () {
      if (input.beforeCheckout !== undefined) {
        yield* input.beforeCheckout;
      }
      return {
        repositoryRoot: input.repositoryRoot,
        worktreePath: input.worktreePath,
        sourceBranch: input.sourceBranch,
        targetBranch: input.targetBranch ?? "main",
        strategy: input.strategy,
        canMerge: true,
        preMergeHeadSha: "sha-pre-merge",
        sourceHeadSha: "sha-source",
      } satisfies GitWorkflowService.GitWorkflowPreflightLandResult;
    }),
  );
  const landBranch = vi.fn((input: GitWorkflowService.GitWorkflowLandBranchInput) =>
    Effect.gen(function* () {
      if (input.beforeCheckout !== undefined) {
        yield* input.beforeCheckout;
      }
      return {
        repositoryRoot: input.repositoryRoot,
        worktreePath: input.worktreePath,
        sourceBranch: input.sourceBranch,
        targetBranch: input.targetBranch ?? "main",
        strategy: input.strategy,
        preMergeHeadSha: "sha-pre-merge",
        mergedHeadSha: "sha-merged",
        sourceHeadSha: "sha-source",
        integratedByAncestor: input.strategy !== "squash",
        integratedBySquash: input.strategy === "squash",
      } satisfies GitWorkflowService.GitWorkflowLandBranchResult;
    }),
  );
  const rollbackLand = vi.fn((_: GitWorkflowService.GitWorkflowRollbackLandInput) => Effect.void);
  const closeOnSettle = vi.fn((_: { readonly threadId: string }) => Effect.void);
  const runForThread = vi.fn((input: { readonly worktreePath: string }) => {
    switch (options.setupScript ?? "started") {
      case "no-script":
        return Effect.succeed({ status: "no-script" } as const);
      case "dies":
        return Effect.die(new Error("setup runner defect"));
      case "fails":
        return Effect.fail(
          new ProjectSetupScriptRunner.ProjectSetupScriptProjectNotFoundError({
            threadId,
            worktreePath: input.worktreePath,
          }),
        );
      default:
        return Effect.succeed({
          status: "started",
          async: false,
          scriptId: "setup",
          scriptName: "Setup",
          scriptCommand: "vp install",
          terminalId: "setup-terminal",
          cwd: input.worktreePath,
        } as const);
    }
  });

  const layer = WorktreeMcpService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch,
          getThreadRecords,
          getShellSnapshot: () =>
            Effect.succeed({
              schemaVersion: 1,
              snapshotSequence: 0,
              threads: (options.siblingThreads ?? []) as ReadonlyArray<OrchestrationV2ThreadShell>,
              archivedThreads: [],
            }),
        } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
        Layer.mock(ProjectService.ProjectService)({
          getById,
          snapshot: Effect.succeed({
            projects: [project],
          }) as never,
        } satisfies Partial<ProjectService.ProjectService["Service"]>),
        ServerSettings.layerTest({
          newWorktreesStartFromOrigin: options.newWorktreesStartFromOrigin ?? false,
          ...(options.projectNewWorktreesStartFromOrigin === undefined
            ? {}
            : {
                projectSettingsOverrides: {
                  [projectId]: {
                    newWorktreesStartFromOrigin: options.projectNewWorktreesStartFromOrigin,
                  },
                },
              }),
        }),
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          repositoryRoot: (cwd) => Effect.succeed(cwd),
          currentBranch: () =>
            Effect.succeed(
              options.currentBranch === undefined ? "feature/work" : options.currentBranch,
            ),
          listRefs,
          listLocalBranchNames,
          localStatus,
          fetchWorktreeBaseCommit,
          createWorktree,
          removeWorktree,
          deleteLocalBranch,
          preflightLand,
          landBranch,
          rollbackLand,
          ...options.git,
        } satisfies Partial<GitWorkflowService.GitWorkflowService["Service"]>),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread,
        } satisfies Partial<ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]>),
        Layer.mock(TaskFolders.TaskFolders)({
          plan: () => Effect.succeed(null),
          find: () => Effect.succeed(null),
          worktreeThreadIds: () => Effect.succeed([]),
          ...options.taskFolders,
        }),
        ...(options.workspaceFolders === undefined
          ? []
          : [Layer.mock(WorkspaceFolders.WorkspaceFolders)(options.workspaceFolders)]),
        ...(options.providerSessions === undefined
          ? []
          : [
              Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)(options.providerSessions),
            ]),
        ...(options.threadLaunches === undefined
          ? []
          : [Layer.mock(ThreadLaunchService.ThreadLaunchService)(options.threadLaunches)]),
        Layer.mock(TerminalManager.TerminalManager)({
          closeOnSettle,
          ...options.terminalManager,
        }),
        Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
          refreshStatus,
          refreshAfterCheckout,
        } satisfies Partial<VcsStatusBroadcaster.VcsStatusBroadcaster["Service"]>),
        NodeServices.layer,
        NodeCrypto.layer,
        options.existsFails
          ? FileSystem.layerNoop({
              exists: (path) =>
                Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "exists",
                    pathOrDescriptor: path,
                  }),
                ),
            })
          : Layer.empty,
      ),
    ),
  );

  return {
    layer,
    scope,
    listRefs,
    dispatch,
    getThreadRecords,
    refreshAfterCheckout,
    fetchWorktreeBaseCommit,
    createWorktree,
    removeWorktree,
    deleteLocalBranch,
    localStatus,
    runForThread,
    refreshStatus,
    preflightLand,
    landBranch,
    rollbackLand,
    closeOnSettle,
  };
};

const expectTypedFailure = (exit: Exit.Exit<unknown, unknown>, expected: object): void => {
  if (!Exit.isFailure(exit)) {
    expect.fail(`Expected a failure exit, got: ${JSON.stringify(exit)}`);
  }
  const reason = exit.cause.reasons[0];
  if (reason?._tag !== "Fail") {
    expect.fail(`Expected a typed Fail cause, got: ${reason?._tag ?? "no reason"}`);
  }
  expect(reason.error).toMatchObject(expected);
};

const runHandoff = (
  harness: ReturnType<typeof makeHarness>,
  input: Parameters<WorktreeMcpService.WorktreeMcpService["Service"]["handoff"]>[1],
) =>
  Effect.gen(function* () {
    const service = yield* WorktreeMcpService.WorktreeMcpService;
    return yield* service.handoff(harness.scope, input);
  }).pipe(Effect.provide(harness.layer));

const decodeHandoffInput = Schema.decodeUnknownEffect(WorktreeMcpHandoffInput);

describe("harpia_worktree_handoff", () => {
  // regression: #22971 a separate send let the detach settle the run before its follow-up existed
  it.effect("commits the continuation with the thread binding", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, {
        branch: "feature/continue",
        continuationPrompt: "Keep going.",
      });
      expect(result.continuation).toEqual({ status: "scheduled", delivery: "queued" });
      expect(harness.dispatch).toHaveBeenCalledTimes(1);
      expect(harness.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "thread.metadata.update",
          worktreePath: "/worktrees/project/feature/continue",
          continuation: expect.objectContaining({ text: "Keep going." }),
        }),
      );
    });
  });

  it.effect("fails when the thread is already attached to a worktree", () => {
    const harness = makeHarness({
      thread: { branch: "feature/existing", worktreePath: "/worktrees/project/existing" },
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/second" }));
      expectTypedFailure(exit, {
        _tag: "WorktreeMcpFailure",
        code: "already_in_worktree",
      });
      expect(harness.createWorktree).not.toHaveBeenCalled();
    });
  });

  it.effect("rejects an existing branch with an actionable error naming its checkout", () => {
    const harness = makeHarness({ existingBranchWorktreePath: "/elsewhere/checkout" });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/taken" }));
      if (!Exit.isFailure(exit)) {
        return expect.fail("expected a failure exit");
      }
      const reason = exit.cause.reasons[0];
      expect(reason?._tag).toBe("Fail");
      const error = (reason as { readonly error: { code: string; message: string } }).error;
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain("feature/taken");
      expect(error.message).toContain("already exists");
      expect(error.message).toContain("/elsewhere/checkout");
      expect(harness.createWorktree).not.toHaveBeenCalled();
      expect(harness.fetchWorktreeBaseCommit).not.toHaveBeenCalled();
    });
  });

  it.effect("propagates an interrupted dispatch without rolling back the worktree", () => {
    const harness = makeHarness({ dispatchInterrupts: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/dispatch-int" }));
      if (!Exit.isFailure(exit)) {
        return expect.fail("expected a failure exit");
      }
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(harness.removeWorktree).not.toHaveBeenCalled();
    });
  });

  it.effect("falls back to the local base when no remote holds it", () => {
    const harness = makeHarness({ worktreeBaseMissing: true });
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, {
        branch: "feature/local-fallback",
        baseRef: "dev",
        startFromOrigin: true,
      });
      expect(harness.createWorktree).toHaveBeenCalledWith(
        expect.objectContaining({ refName: "dev", baseRefName: "dev" }),
        expect.anything(),
      );
      expect(result.startedFromOrigin).toBe(false);
    });
  });

  it.effect("defaults startFromOrigin to the project's override", () => {
    const harness = makeHarness({ projectNewWorktreesStartFromOrigin: true });
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, { branch: "feature/project-origin" });
      expect(harness.fetchWorktreeBaseCommit).toHaveBeenCalled();
      expect(result.startedFromOrigin).toBe(true);
    });
  });

  it.effect("removes the created worktree when the thread update dies with a defect", () => {
    const harness = makeHarness({ dispatchDies: true });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/dispatch-defect" }));
      expectTypedFailure(exit, { _tag: "WorktreeMcpFailure", code: "operation_failed" });
      expect(harness.removeWorktree).toHaveBeenCalledWith({
        cwd: workspaceRoot,
        path: "/worktrees/project/feature/dispatch-defect",
        force: true,
      });
    });
  });

  it.effect("skips the setup script when the handoff lacks project command permission", () => {
    const harness = makeHarness({
      thread: {
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "auto-accept-edits",
        },
      },
    });
    return Effect.gen(function* () {
      const result = yield* runHandoff(harness, { branch: "feature/linked" });
      expect(result.setupScript).toEqual({ status: "skipped" });
      expect(harness.runForThread).not.toHaveBeenCalled();
    });
  });

  it.effect("runs the setup script even when interrupted during the binding dispatch", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const harness = makeHarness({ dispatchGate: Deferred.await(gate) });

      const fiber = yield* Effect.forkChild(
        runHandoff(harness, {
          branch: "feature/interrupted",
          continuationPrompt: "Keep going in the worktree.",
        }),
      );
      yield* Effect.yieldNow;
      const interruption = yield* Effect.forkChild(Fiber.interrupt(fiber));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.await(fiber);
      yield* Fiber.join(interruption);

      expect(harness.dispatch).toHaveBeenCalledTimes(1);
      expect(harness.runForThread).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("creates the worktree in the managed directory even when a call names a path", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const input = yield* decodeHandoffInput({
        branch: "feature/elsewhere",
        path: "/home/user/.ssh/checkout",
      });
      const result = yield* runHandoff(harness, input);
      expect(harness.createWorktree).toHaveBeenCalledWith(
        expect.objectContaining({ path: null }),
        expect.anything(),
      );
      expect(result.worktreePath).toBe("/worktrees/project/feature/elsewhere");
    });
  });
});

describe("harpia_worktree_status", () => {
  // regression: #51676 status returned the recorded branch after the agent switched it in the shell
  it.effect("reports the branch Git has checked out in the thread's worktree", () => {
    const harness = makeHarness({
      thread: { branch: "feature/start", worktreePath: "/worktrees/project/feature/start" },
      currentBranch: "feature/switched",
      git: { currentBranch: () => Effect.succeed("feature/switched") },
    });
    return Effect.gen(function* () {
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      const result = yield* service.status(harness.scope);
      expect(result.branch).toBe("feature/switched");
      expect(harness.refreshAfterCheckout).toHaveBeenCalledWith("/worktrees/project/feature/start");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("reports attached and available repositories for multi-repo workspaces", () => {
    const harness = makeHarness({
      thread: { branch: "feat/multi", worktreePath: "/worktrees/workspace/feat-multi" },
      git: { currentBranch: () => Effect.succeed("feat/multi") },
      taskFolders: {
        find: () =>
          Effect.succeed({
            root: "/worktrees/workspace/feat-multi",
            projectId,
            projectRoot: workspaceRoot,
            anchor: workspaceRoot,
            projectPath: "/worktrees/workspace/feat-multi",
            projectIsWorktree: false,
            repositories: [
              {
                name: "backend",
                repositoryPath: "/repo/project/backend",
                worktreePath: "/worktrees/workspace/feat-multi/backend",
              },
            ],
          }),
        checkUnmergedCommits: () => Effect.succeed({ unmergedCommits: 2, baseRef: "main" }),
      },
      workspaceFolders: {
        list: () =>
          Effect.succeed({
            folders: [
              {
                name: "backend",
                path: "/repo/project/backend",
                state: "git" as const,
                defaultSelected: true,
              },
              {
                name: "frontend",
                path: "/repo/project/frontend",
                state: "git" as const,
              },
              {
                name: "docs",
                path: "/repo/project/docs",
                state: "plain" as const,
              },
            ],
          }),
      },
    });
    return Effect.gen(function* () {
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      const result = yield* service.status(harness.scope);
      expect(result.repositories).toEqual([
        {
          name: "backend",
          repositoryPath: "/repo/project/backend",
          worktreePath: "/worktrees/workspace/feat-multi/backend",
          hasUncommittedChanges: false,
          unmergedCommitCount: 2,
        },
      ]);
      expect(result.availableRepositories).toEqual([
        { name: "backend", repositoryPath: "/repo/project/backend", defaultSelected: true },
        { name: "frontend", repositoryPath: "/repo/project/frontend" },
      ]);
    }).pipe(Effect.provide(harness.layer));
  });
});

describe("harpia_worktree_add_repo and harpia_worktree_remove_repo", () => {
  it.effect("resolves repository names and adds/removes worktrees with Full access checks", () => {
    const addCalls: Array<Parameters<TaskFolders.TaskFolders["Service"]["addRepository"]>[0]> = [];
    const removeCalls: Array<
      Parameters<TaskFolders.TaskFolders["Service"]["removeRepository"]>[0]
    > = [];
    const taskFolder = {
      root: "/worktrees/workspace/feat-multi",
      projectId,
      projectRoot: workspaceRoot,
      anchor: workspaceRoot,
      projectPath: "/worktrees/workspace/feat-multi",
      projectIsWorktree: false,
      repositories: [
        {
          name: "backend",
          repositoryPath: "/repo/project/backend",
          worktreePath: "/worktrees/workspace/feat-multi/backend",
        },
      ],
    };
    const harness = makeHarness({
      thread: {
        branch: "feat/multi",
        worktreePath: "/worktrees/workspace/feat-multi",
        runtimeMode: "approval-required",
      },
      taskFolders: {
        find: () => Effect.succeed(taskFolder),
        addRepository: (input) =>
          Effect.sync(() => {
            addCalls.push(input);
            return {
              ...taskFolder,
              repositories: [
                ...taskFolder.repositories,
                {
                  name: "frontend",
                  repositoryPath: input.repositoryPath,
                  worktreePath: "/worktrees/workspace/feat-multi/frontend",
                },
              ],
            };
          }),
        removeRepository: (input) =>
          Effect.sync(() => {
            removeCalls.push(input);
            return {
              ...taskFolder,
              repositories: [],
            };
          }),
      },
      workspaceFolders: {
        list: () =>
          Effect.succeed({
            folders: [
              { name: "backend", path: "/repo/project/backend", state: "git" as const },
              { name: "frontend", path: "/repo/project/frontend", state: "git" as const },
            ],
          }),
      },
    });
    return Effect.gen(function* () {
      const service = yield* WorktreeMcpService.WorktreeMcpService;
      const added = yield* service.addRepository(harness.scope, {
        repository: "frontend",
        startFromOrigin: false,
      });
      expect(added.worktreePath).toBe("/worktrees/workspace/feat-multi/frontend");
      expect(addCalls).toEqual([
        expect.objectContaining({
          threadId,
          repositoryPath: "/repo/project/frontend",
          startFromOrigin: false,
          runSetupScript: false,
        }),
      ]);

      const removed = yield* service.removeRepository(harness.scope, {
        repository: "backend",
        force: true,
      });
      expect(removed.removedRepositoryPath).toBe("/repo/project/backend");
      expect(removeCalls).toEqual([
        expect.objectContaining({
          threadId,
          repositoryPath: "/repo/project/backend",
          force: true,
          allowForceUnmerged: false,
          runSettleScript: false,
        }),
      ]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "renames branch atomically across a multi-repo task folder via harpia_worktree_rename_branch",
    () => {
      const renameCalls: Array<Parameters<TaskFolders.TaskFolders["Service"]["renameBranch"]>[0]> =
        [];
      const taskFolder = {
        root: "/worktrees/workspace/feat-multi",
        projectId,
        projectRoot: workspaceRoot,
        anchor: workspaceRoot,
        projectPath: "/worktrees/workspace/feat-multi",
        projectIsWorktree: false,
        repositories: [
          {
            name: "backend",
            repositoryPath: "/repo/project/backend",
            worktreePath: "/worktrees/workspace/feat-multi/backend",
          },
        ],
      };
      const harness = makeHarness({
        thread: {
          branch: "feat/old",
          worktreePath: "/worktrees/workspace/feat-multi",
        },
        git: {
          currentBranch: () => Effect.succeed("feat/old"),
        },
        taskFolders: {
          find: () => Effect.succeed(taskFolder),
          renameBranch: (input) =>
            Effect.sync(() => {
              renameCalls.push(input);
              return { branch: input.newBranch };
            }),
        },
      });
      return Effect.gen(function* () {
        const service = yield* WorktreeMcpService.WorktreeMcpService;
        const result = yield* service.renameBranch(harness.scope, {
          newBranch: "feat/renamed",
          exactName: true,
        });
        expect(result.oldBranch).toBe("feat/old");
        expect(result.branch).toBe("feat/renamed");
        expect(renameCalls).toEqual([
          {
            root: "/worktrees/workspace/feat-multi",
            oldBranch: "feat/old",
            newBranch: "feat/renamed",
            exactName: true,
          },
        ]);
        expect(harness.dispatch).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "thread.metadata.update",
            threadId,
            branch: "feat/renamed",
          }),
        );
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("resolves repository names passed to harpia_worktree_handoff", () => {
    const planCalls: Array<Parameters<TaskFolders.TaskFolders["Service"]["plan"]>[0]> = [];
    const harness = makeHarness({
      taskFolders: {
        plan: (input) =>
          Effect.sync(() => {
            planCalls.push(input);
            return null;
          }),
      },
      workspaceFolders: {
        list: () =>
          Effect.succeed({
            folders: [
              { name: "backend", path: "/repo/project/backend", state: "git" as const },
              { name: "frontend", path: "/repo/project/frontend", state: "git" as const },
            ],
          }),
      },
    });
    return Effect.gen(function* () {
      yield* runHandoff(harness, {
        branch: "feature/multi-handoff",
        repositories: ["backend", "frontend"],
      });
      expect(planCalls).toEqual([
        {
          projectId,
          repositories: [{ path: "/repo/project/backend" }, { path: "/repo/project/frontend" }],
        },
      ]);
      const unknownExit = yield* Effect.exit(
        runHandoff(harness, {
          branch: "feature/unknown-repo",
          repositories: ["missing-repo"],
        }),
      );
      expectTypedFailure(unknownExit, { _tag: "WorktreeMcpFailure", code: "invalid_request" });
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("surfaces OrchestratorDispatchError cause details when binding fails", () => {
    const harness = makeHarness({
      dispatchError: new OrchestratorDispatchError({
        commandId: CommandId.make("command:test:handoff-fail"),
        commandType: "thread.metadata.update",
        cause:
          "The current session is still running background agents or commands, and this change would end them.",
      }),
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        runHandoff(harness, {
          branch: "feature/cause-surfaced",
        }),
      );
      expectTypedFailure(exit, {
        _tag: "WorktreeMcpFailure",
        code: "operation_failed",
        message: expect.stringContaining("still running background agents or commands"),
      });
      expect(harness.removeWorktree).toHaveBeenCalledOnce();
    }).pipe(Effect.provide(harness.layer));
  });
});

const runLand = (
  harness: ReturnType<typeof makeHarness>,
  input: Parameters<WorktreeMcpService.WorktreeMcpService["Service"]["land"]>[1] = {},
) =>
  Effect.gen(function* () {
    const service = yield* WorktreeMcpService.WorktreeMcpService;
    return yield* service.land(harness.scope, input);
  }).pipe(Effect.provide(harness.layer));

describe("harpia_worktree_land", () => {
  it.effect("lands merge and ff-only strategies with force: false branch deletion", () =>
    Effect.gen(function* () {
      for (const strategy of ["merge", "ff-only"] as const) {
        const harness = makeHarness({
          thread: { branch: "feat/land-me", worktreePath: "/worktrees/project/feat-land-me" },
          currentBranch: "feat/land-me",
          setupScript: "no-script",
        });
        const result = yield* runLand(harness, { strategy });
        expect(result).toMatchObject({
          landed: true,
          branch: "feat/land-me",
          targetBranch: "main",
          strategy,
          mergedCommitSha: "sha-merged",
          worktreeRemoved: true,
          branchDeleted: true,
        });
        expect(harness.runForThread).toHaveBeenCalledWith(
          expect.objectContaining({
            threadId,
            worktreePath: "/worktrees/project/feat-land-me",
            trigger: "settle",
          }),
        );
        expect(harness.closeOnSettle).toHaveBeenCalledWith({ threadId });
        expect(harness.dispatch).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "thread.worktree.landed",
            threadId,
            expectedWorktreePath: "/worktrees/project/feat-land-me",
            targetBranch: "main",
            clearWorktree: false,
          }),
        );
        expect(harness.dispatch).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "thread.metadata.update",
            threadId,
            expectedWorktreePath: "/worktrees/project/feat-land-me",
            worktreePath: null,
            branch: "main",
          }),
        );
        expect(harness.dispatch).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "message.dispatch",
            threadId,
            createdBy: "agent",
            creationSource: "server",
            dispatchMode: { type: "queue_after_active" },
            text: expect.stringContaining("Worktree landed: merged 'feat/land-me' into 'main'"),
          }),
        );
        expect(harness.removeWorktree).toHaveBeenCalledWith({
          cwd: workspaceRoot,
          path: "/worktrees/project/feat-land-me",
          force: false,
        });
        expect(harness.deleteLocalBranch).toHaveBeenCalledWith({
          cwd: workspaceRoot,
          refName: "feat/land-me",
          force: false,
        });
      }
    }),
  );

  it.effect(
    "deletes squash-merged local branch with force: true only after integration proof",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          thread: { branch: "feat/squash", worktreePath: "/worktrees/project/feat-squash" },
          currentBranch: "feat/squash",
          setupScript: "no-script",
        });
        const result = yield* runLand(harness, { strategy: "squash", targetBranch: "main" });
        expect(result).toMatchObject({
          landed: true,
          branch: "feat/squash",
          targetBranch: "main",
          strategy: "squash",
          worktreeRemoved: true,
          branchDeleted: true,
        });
        expect(harness.deleteLocalBranch).toHaveBeenCalledWith({
          cwd: workspaceRoot,
          refName: "feat/squash",
          force: true,
        });
      }),
  );

  it.effect("refuses not_in_worktree when unattached or on project primary checkout", () =>
    Effect.gen(function* () {
      const unattached = makeHarness({ thread: { worktreePath: null } });
      expectTypedFailure(yield* Effect.exit(runLand(unattached)), {
        _tag: "WorktreeMcpFailure",
        code: "not_in_worktree",
      });

      const primary = makeHarness({ thread: { worktreePath: workspaceRoot } });
      expectTypedFailure(yield* Effect.exit(runLand(primary)), {
        _tag: "WorktreeMcpFailure",
        code: "not_in_worktree",
      });
      expect(primary.preflightLand).not.toHaveBeenCalled();
    }),
  );

  it.effect("refuses dirty_worktree and merge_conflict without mutating", () =>
    Effect.gen(function* () {
      const dirty = makeHarness({
        thread: { branch: "feat/dirty", worktreePath: "/worktrees/project/feat-dirty" },
        currentBranch: "feat/dirty",
        git: {
          preflightLand: () =>
            Effect.fail(
              new GitCommandError({
                operation: "GitWorkflowService.preflightLand",
                command: "git status",
                cwd: "/worktrees/project/feat-dirty",
                detail:
                  "Linked worktree has uncommitted changes. Commit or stash them before landing.",
              }),
            ),
        },
      });
      expectTypedFailure(yield* Effect.exit(runLand(dirty)), {
        _tag: "WorktreeMcpFailure",
        code: "dirty_worktree",
      });
      expect(dirty.landBranch).not.toHaveBeenCalled();

      const conflict = makeHarness({
        thread: { branch: "feat/conflict", worktreePath: "/worktrees/project/feat-conflict" },
        currentBranch: "feat/conflict",
        git: {
          preflightLand: (input) =>
            Effect.succeed({
              repositoryRoot: input.repositoryRoot,
              worktreePath: input.worktreePath,
              sourceBranch: input.sourceBranch,
              targetBranch: "main",
              strategy: input.strategy,
              canMerge: false,
              preMergeHeadSha: "sha-pre",
              sourceHeadSha: "sha-src",
              conflictDetail: "Merge conflict in README.md",
            }),
        },
      });
      expectTypedFailure(yield* Effect.exit(runLand(conflict)), {
        _tag: "WorktreeMcpFailure",
        code: "merge_conflict",
        message: expect.stringContaining("README.md"),
      });
      expect(conflict.landBranch).not.toHaveBeenCalled();
    }),
  );

  it.effect(
    "refuses shared_worktree when another live thread shares the worktree, but ignores completed own subagents",
    () =>
      Effect.gen(function* () {
        const shared = makeHarness({
          thread: { branch: "feat/shared", worktreePath: "/worktrees/project/feat-shared" },
          currentBranch: "feat/shared",
          siblingThreads: [
            {
              id: ThreadId.make("thread-sibling"),
              deletedAt: null,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              activityRunStatus: null,
              lineage: {
                rootThreadId: ThreadId.make("thread-sibling"),
                parentThreadId: null,
                relationshipToParent: null,
              },
            },
          ],
        });
        expectTypedFailure(yield* Effect.exit(runLand(shared)), {
          _tag: "WorktreeMcpFailure",
          code: "shared_worktree",
        });
        expect(shared.preflightLand).not.toHaveBeenCalled();

        const completedSubagent = makeHarness({
          thread: { branch: "feat/subagent-ok", worktreePath: "/worktrees/project/feat-subagent" },
          currentBranch: "feat/subagent-ok",
          setupScript: "no-script",
          siblingThreads: [
            {
              id: ThreadId.make("thread-child-done"),
              deletedAt: null,
              archivedAt: null,
              settledOverride: "settled",
              settledAt: null,
              activityRunStatus: null,
              lineage: {
                rootThreadId: threadId,
                parentThreadId: threadId,
                relationshipToParent: "subagent",
              },
            },
          ],
        });
        const landed = yield* runLand(completedSubagent);
        expect(landed.landed).toBe(true);
      }),
  );

  it.effect("multi-repo preflight rejects before mutating any repository", () => {
    const taskFolder = {
      root: "/worktrees/workspace/feat-multi",
      projectId,
      projectRoot: workspaceRoot,
      anchor: workspaceRoot,
      projectPath: "/worktrees/workspace/feat-multi",
      projectIsWorktree: false,
      repositories: [
        {
          name: "backend",
          repositoryPath: "/repo/project/backend",
          worktreePath: "/worktrees/workspace/feat-multi/backend",
        },
        {
          name: "frontend",
          repositoryPath: "/repo/project/frontend",
          worktreePath: "/worktrees/workspace/feat-multi/frontend",
        },
      ],
    };
    const harness = makeHarness({
      thread: { branch: "feat/multi", worktreePath: "/worktrees/workspace/feat-multi" },
      currentBranch: "feat/multi",
      taskFolders: { find: () => Effect.succeed(taskFolder) },
      git: {
        preflightLand: (input) =>
          Effect.succeed({
            repositoryRoot: input.repositoryRoot,
            worktreePath: input.worktreePath,
            sourceBranch: input.sourceBranch,
            targetBranch: "main",
            strategy: input.strategy,
            canMerge: input.repositoryRoot !== "/repo/project/frontend",
            preMergeHeadSha: `pre-${input.repositoryRoot}`,
            sourceHeadSha: `src-${input.repositoryRoot}`,
            ...(input.repositoryRoot === "/repo/project/frontend"
              ? { conflictDetail: "Conflict in app.tsx" }
              : {}),
          }),
      },
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runLand(harness));
      expectTypedFailure(exit, {
        _tag: "WorktreeMcpFailure",
        code: "merge_conflict",
        message: expect.stringContaining("[frontend]"),
      });
      expect(harness.landBranch).not.toHaveBeenCalled();
      expect(harness.dispatch).not.toHaveBeenCalled();
      expect(harness.removeWorktree).not.toHaveBeenCalled();
    });
  });

  it.effect(
    "multi-repo mid-flight failure rolls back earlier merged repos and deletes zero worktrees or branches",
    () => {
      const taskFolder = {
        root: "/worktrees/workspace/feat-rollback",
        projectId,
        projectRoot: workspaceRoot,
        anchor: workspaceRoot,
        projectPath: "/worktrees/workspace/feat-rollback",
        projectIsWorktree: false,
        repositories: [
          {
            name: "backend",
            repositoryPath: "/repo/project/backend",
            worktreePath: "/worktrees/workspace/feat-rollback/backend",
          },
          {
            name: "frontend",
            repositoryPath: "/repo/project/frontend",
            worktreePath: "/worktrees/workspace/feat-rollback/frontend",
          },
        ],
      };
      const removeTaskFolder = vi.fn(() => Effect.succeed({ removed: [], kept: [] }));
      const harness = makeHarness({
        thread: { branch: "feat/rollback", worktreePath: "/worktrees/workspace/feat-rollback" },
        currentBranch: "feat/rollback",
        taskFolders: {
          find: () => Effect.succeed(taskFolder),
          remove: removeTaskFolder,
        },
        git: {
          landBranch: (input) =>
            input.repositoryRoot === "/repo/project/backend"
              ? Effect.succeed({
                  repositoryRoot: input.repositoryRoot,
                  worktreePath: input.worktreePath,
                  sourceBranch: input.sourceBranch,
                  targetBranch: "main",
                  strategy: input.strategy,
                  preMergeHeadSha: "sha-backend-before",
                  mergedHeadSha: "sha-backend-after",
                  sourceHeadSha: "sha-backend-src",
                  integratedByAncestor: true,
                  integratedBySquash: false,
                })
              : Effect.fail(
                  new GitCommandError({
                    operation: "GitVcsDriver.landBranch.merge",
                    command: "git merge --no-edit",
                    cwd: input.repositoryRoot,
                    detail: "CONFLICT (content): Merge conflict in frontend/index.ts",
                  }),
                ),
        },
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(runLand(harness));
        expectTypedFailure(exit, {
          _tag: "WorktreeMcpFailure",
          code: "merge_conflict",
          message: expect.stringContaining("rolled back"),
        });
        expect(harness.rollbackLand).toHaveBeenCalledWith({
          repositoryRoot: "/repo/project/backend",
          expectedBranch: "main",
          targetSha: "sha-backend-before",
        });
        expect(removeTaskFolder).not.toHaveBeenCalled();
        expect(harness.deleteLocalBranch).not.toHaveBeenCalled();
        expect(harness.dispatch).not.toHaveBeenCalled();
      });
    },
  );

  it.effect(
    "multi-repo rollback failure returns partial_land with pre/post SHAs and deletes nothing",
    () => {
      const taskFolder = {
        root: "/worktrees/workspace/feat-partial",
        projectId,
        projectRoot: workspaceRoot,
        anchor: workspaceRoot,
        projectPath: "/worktrees/workspace/feat-partial",
        projectIsWorktree: false,
        repositories: [
          {
            name: "backend",
            repositoryPath: "/repo/project/backend",
            worktreePath: "/worktrees/workspace/feat-partial/backend",
          },
          {
            name: "frontend",
            repositoryPath: "/repo/project/frontend",
            worktreePath: "/worktrees/workspace/feat-partial/frontend",
          },
        ],
      };
      const harness = makeHarness({
        thread: { branch: "feat/partial", worktreePath: "/worktrees/workspace/feat-partial" },
        currentBranch: "feat/partial",
        taskFolders: { find: () => Effect.succeed(taskFolder) },
        git: {
          landBranch: (input) =>
            input.repositoryRoot === "/repo/project/backend"
              ? Effect.succeed({
                  repositoryRoot: input.repositoryRoot,
                  worktreePath: input.worktreePath,
                  sourceBranch: input.sourceBranch,
                  targetBranch: "main",
                  strategy: input.strategy,
                  preMergeHeadSha: "sha-backend-pre",
                  mergedHeadSha: "sha-backend-post",
                  sourceHeadSha: "sha-backend-src",
                  integratedByAncestor: true,
                  integratedBySquash: false,
                })
              : Effect.fail(
                  new GitCommandError({
                    operation: "GitVcsDriver.landBranch.merge",
                    command: "git merge --no-edit",
                    cwd: input.repositoryRoot,
                    detail: "Unexpected merge error",
                  }),
                ),
          rollbackLand: () =>
            Effect.fail(
              new GitCommandError({
                operation: "GitVcsDriver.resetBranchToCommit",
                command: "git reset --hard",
                cwd: "/repo/project/backend",
                detail: "index.lock exists",
              }),
            ),
        },
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(runLand(harness));
        expectTypedFailure(exit, {
          _tag: "WorktreeMcpFailure",
          code: "partial_land",
          message: expect.stringContaining("sha-backend-pre"),
        });
        expectTypedFailure(exit, {
          message: expect.stringContaining("sha-backend-post"),
        });
        expect(harness.removeWorktree).not.toHaveBeenCalled();
        expect(harness.deleteLocalBranch).not.toHaveBeenCalled();
      });
    },
  );

  it.effect("deterministically awaits provider-session detach before removing the worktree", () =>
    Effect.gen(function* () {
      const detachEntered = yield* Deferred.make<void>();
      const detachRelease = yield* Deferred.make<void>();
      const events: Array<string> = [];
      const harness = makeHarness({
        thread: { branch: "feat/detach", worktreePath: "/worktrees/project/feat-detach" },
        currentBranch: "feat/detach",
        setupScript: "no-script",
        providerSessions: {
          awaitSessionsDetached: (input) =>
            Effect.gen(function* () {
              expect(input.threadId).toBe(threadId);
              expect(input.providerSessionIds).toContain(
                ProviderSessionId.make("provider-session-worktree-test"),
              );
              events.push("await-detach:start");
              yield* Deferred.succeed(detachEntered, undefined);
              yield* Deferred.await(detachRelease);
              events.push("await-detach:done");
            }),
        },
        git: {
          removeWorktree: () =>
            Effect.sync(() => {
              events.push("remove-worktree");
            }),
        },
      });

      yield* Effect.gen(function* () {
        const service = yield* WorktreeMcpService.WorktreeMcpService;
        const fiber = yield* Effect.forkChild(service.land(harness.scope, {}));
        yield* Deferred.await(detachEntered);
        expect(events).toEqual(["await-detach:start"]);

        const concurrentHandoff = yield* Effect.exit(
          service.handoff(harness.scope, { branch: "feat/raced-handoff" }),
        );
        expectTypedFailure(concurrentHandoff, {
          _tag: "WorktreeMcpFailure",
          code: "land_in_progress",
        });

        yield* Deferred.succeed(detachRelease, undefined);
        const result = yield* Fiber.join(fiber);
        expect(result.landed).toBe(true);
        expect(result.worktreeRemoved).toBe(true);
        expect(events).toEqual(["await-detach:start", "await-detach:done", "remove-worktree"]);
      }).pipe(
        Effect.ensuring(Deferred.succeed(detachRelease, undefined)),
        Effect.provide(harness.layer),
      );
    }),
  );

  it.effect(
    "returns landed: true with cleanupWarning when worktree removal fails with an OS lock",
    () => {
      const harness = makeHarness({
        thread: { branch: "feat/locked", worktreePath: "/worktrees/project/feat-locked" },
        currentBranch: "feat/locked",
        setupScript: "no-script",
        git: {
          removeWorktree: () =>
            Effect.fail(
              new GitCommandError({
                operation: "GitVcsDriver.removeWorktree",
                command: "git worktree remove",
                cwd: workspaceRoot,
                detail: "EBUSY: resource busy or locked, rmdir '/worktrees/project/feat-locked'",
              }),
            ),
        },
      });
      return Effect.gen(function* () {
        const result = yield* runLand(harness);
        expect(result).toMatchObject({
          landed: true,
          branch: "feat/locked",
          targetBranch: "main",
          worktreeRemoved: false,
          branchDeleted: false,
          cleanupWarning: expect.stringContaining("EBUSY"),
        });
        expect(harness.rollbackLand).not.toHaveBeenCalled();
        expect(harness.deleteLocalBranch).not.toHaveBeenCalled();
        expect(harness.dispatch).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "thread.worktree.landed",
            threadId,
            expectedWorktreePath: "/worktrees/project/feat-locked",
            targetBranch: "main",
            clearWorktree: false,
          }),
        );
        expect(harness.dispatch).not.toHaveBeenCalledWith(
          expect.objectContaining({
            type: "thread.metadata.update",
            worktreePath: null,
          }),
        );
        expect(harness.dispatch).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "message.dispatch",
            threadId,
            createdBy: "agent",
            creationSource: "server",
            dispatchMode: { type: "queue_after_active" },
            text: expect.stringContaining("EBUSY"),
          }),
        );
      });
    },
  );

  it.effect(
    "atomically swaps to a required worktree via ensureRequiredWorktreeForThread before dispatching continuation",
    () =>
      Effect.gen(function* () {
        const order: Array<string> = [];
        let currentWorktreePath: string | null = "/worktrees/project/feat-custom-cont";
        const ensureRequiredWorktreeForThread = vi.fn(() => {
          order.push("ensure-required-worktree");
          currentWorktreePath = "/worktrees/project/harpia-fresh";
          return Effect.void;
        });
        const harness = makeHarness({
          thread: {
            branch: "feat/custom-cont",
            worktreePath: "/worktrees/project/feat-custom-cont",
          },
          currentBranch: "feat/custom-cont",
          setupScript: "no-script",
          threadLaunches: {
            ensureRequiredWorktreeForThread,
          },
        });
        const originalGetThreadRecords = harness.getThreadRecords.getMockImplementation()!;
        harness.getThreadRecords.mockImplementation(
          (...args: Parameters<typeof originalGetThreadRecords>) =>
            Effect.gen(function* () {
              const record = yield* originalGetThreadRecords(...args);
              return {
                ...record,
                thread: { ...record.thread, worktreePath: currentWorktreePath },
              };
            }).pipe(Effect.orDie),
        );
        const originalDispatch = harness.dispatch.getMockImplementation()!;
        harness.dispatch.mockImplementation((command: unknown) => {
          order.push((command as { readonly type: string }).type);
          return originalDispatch(command as never);
        });
        const result = yield* runLand(harness, {
          targetBranch: "main",
          continuationPrompt: "Run the release checklist on main.",
        });
        expect(result.landed).toBe(true);
        expect(ensureRequiredWorktreeForThread).toHaveBeenCalledWith(
          expect.objectContaining({
            threadId,
            createdBy: "agent",
            replaceWorktreePath: "/worktrees/project/feat-custom-cont",
          }),
        );
        expect(order).toEqual([
          "thread.worktree.landed",
          "ensure-required-worktree",
          "message.dispatch",
        ]);
        expect(harness.dispatch).not.toHaveBeenCalledWith(
          expect.objectContaining({
            type: "thread.metadata.update",
            worktreePath: null,
          }),
        );
        expect(harness.dispatch).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "message.dispatch",
            threadId,
            createdBy: "agent",
            creationSource: "server",
            text: expect.stringContaining("Run the release checklist on main."),
          }),
        );
      }),
  );

  it.effect(
    "skips continuation dispatch when ensureRequiredWorktreeForThread fails on a required-isolation project",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          thread: {
            branch: "feat/restore-fail",
            worktreePath: "/worktrees/project/feat-restore-fail",
          },
          currentBranch: "feat/restore-fail",
          setupScript: "no-script",
          threadLaunches: {
            ensureRequiredWorktreeForThread: () =>
              Effect.fail(
                new ThreadManagementService.ThreadManagementWorktreeRestoreError({
                  threadId,
                  cause: new Error("disk full"),
                }),
              ),
          },
        });
        const result = yield* runLand(harness, { targetBranch: "main" });
        expect(result.landed).toBe(true);
        expect(result.cleanupWarning).toContain("disk full");
        expect(harness.dispatch).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "thread.metadata.update",
            worktreePath: null,
            branch: "main",
          }),
        );
        expect(harness.dispatch).not.toHaveBeenCalledWith(
          expect.objectContaining({
            type: "message.dispatch",
          }),
        );
      }),
  );

  it.effect("skips continuation dispatch when clearing worktree metadata fails after removal", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        thread: {
          branch: "feat/clear-fail",
          worktreePath: "/worktrees/project/feat-clear-fail",
        },
        currentBranch: "feat/clear-fail",
        setupScript: "no-script",
      });
      const originalDispatch = harness.dispatch.getMockImplementation()!;
      harness.dispatch.mockImplementation((command: unknown) => {
        const typed = command as { readonly type: string };
        if (typed.type === "thread.metadata.update") {
          return Effect.fail("metadata update rejected") as never;
        }
        return originalDispatch(command as never);
      });
      const result = yield* runLand(harness, { targetBranch: "main" });
      expect(result.landed).toBe(true);
      expect(result.cleanupWarning).toContain("metadata update rejected");
      expect(harness.dispatch).not.toHaveBeenCalledWith(
        expect.objectContaining({
          type: "message.dispatch",
        }),
      );
    }),
  );
});
