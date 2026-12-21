import {
  CommandId,
  type GitCommandError,
  type TaskFolder,
  type TaskFolderError,
  MessageId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ProjectId,
  ProviderSessionId,
  WorktreeMcpFailure,
  type WorktreeMcpAddRepositoryInput,
  type WorktreeMcpAddRepositoryResult,
  type WorktreeMcpAvailableRepositoryInfo,
  type WorktreeMcpContinuationStatus,
  type WorktreeMcpHandoffInput,
  type WorktreeMcpHandoffResult,
  type WorktreeMcpLandInput,
  type WorktreeMcpLandRepositoryResult,
  type WorktreeMcpLandResult,
  type WorktreeMcpRemoveRepositoryInput,
  type WorktreeMcpRemoveRepositoryResult,
  type WorktreeMcpRenameBranchInput,
  type WorktreeMcpRenameBranchResult,
  type WorktreeMcpRepositoryInfo,
  type WorktreeMcpSetupScriptStatus,
  type WorktreeMcpStatusResult,
  type VcsListRefsInput,
  type VcsListRefsResult,
} from "@harpia/contracts";
import { resolveProjectSettings } from "@harpia/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { assertCheckoutIdle } from "../git/sharedCheckoutGuard.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { PendingWorktreeClear } from "../orchestration-v2/worktreeIsolation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import { samePath } from "../vcs/worktreeRemoval.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import type { McpInvocationScope, McpThreadInvocationScope } from "./McpInvocationContext.ts";

const DETACH_AWAIT_TIMEOUT = Duration.seconds(15);
const SETTLE_SCRIPT_TIMEOUT = Duration.seconds(60);
const isWorktreeMcpFailure = Schema.is(WorktreeMcpFailure);

export class WorktreeMcpService extends Context.Service<
  WorktreeMcpService,
  {
    readonly handoff: (
      scope: McpInvocationScope,
      input: WorktreeMcpHandoffInput,
    ) => Effect.Effect<WorktreeMcpHandoffResult, WorktreeMcpFailure>;
    readonly status: (
      scope: McpInvocationScope,
    ) => Effect.Effect<WorktreeMcpStatusResult, WorktreeMcpFailure>;
    readonly addRepository: (
      scope: McpInvocationScope,
      input: WorktreeMcpAddRepositoryInput,
    ) => Effect.Effect<WorktreeMcpAddRepositoryResult, WorktreeMcpFailure>;
    readonly removeRepository: (
      scope: McpInvocationScope,
      input: WorktreeMcpRemoveRepositoryInput,
    ) => Effect.Effect<WorktreeMcpRemoveRepositoryResult, WorktreeMcpFailure>;
    readonly renameBranch: (
      scope: McpInvocationScope,
      input: WorktreeMcpRenameBranchInput,
    ) => Effect.Effect<WorktreeMcpRenameBranchResult, WorktreeMcpFailure>;
    readonly land: (
      scope: McpInvocationScope,
      input: WorktreeMcpLandInput,
    ) => Effect.Effect<WorktreeMcpLandResult, WorktreeMcpFailure>;
    readonly listRefs: (
      input: Omit<VcsListRefsInput, "cwd"> & {
        readonly worktreePath: string | null;
        readonly workspaceRoot: string;
      },
    ) => Effect.Effect<VcsListRefsResult, GitCommandError | PlatformError.PlatformError>;
  }
>()("harpia/mcp/WorktreeMcpService") {}

function failure(code: WorktreeMcpFailure["code"], message: string): WorktreeMcpFailure {
  return new WorktreeMcpFailure({ code, message });
}

function errorMessage(error: unknown): string {
  const base =
    error instanceof Error
      ? error.message
      : typeof error === "object" && error !== null && "message" in error
        ? String((error as { message: unknown }).message)
        : String(error);
  if (typeof error === "object" && error !== null && "cause" in error) {
    const cause = (error as { cause?: unknown }).cause;
    if (cause !== undefined && cause !== null && cause !== error) {
      const causeText =
        typeof cause === "string"
          ? cause
          : cause instanceof Error
            ? cause.message
            : typeof cause === "object" && "message" in cause
              ? String((cause as { message: unknown }).message)
              : "";
      if (causeText.length > 0 && !base.includes(causeText)) {
        return `${base}: ${causeText}`;
      }
    }
  }
  return base;
}

const asOperationFailed = (prefix: string) =>
  Effect.mapError((error: unknown) =>
    failure("operation_failed", `${prefix}: ${errorMessage(error)}`),
  );

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const setupScriptRunner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const vcsStatusBroadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const workspaceFolders = yield* Effect.serviceOption(WorkspaceFolders.WorkspaceFolders);
  const providerSessions = yield* Effect.serviceOption(
    ProviderSessionManager.ProviderSessionManagerV2,
  );
  const threadLaunches = yield* Effect.serviceOption(ThreadLaunchService.ThreadLaunchService);
  const terminalManager = yield* Effect.serviceOption(TerminalManager.TerminalManager);
  // The administrator's limit, fixed for the server's life as it is where turns start.
  const maxRuntimeMode = serverSettings.managedPolicy?.limits?.maxRuntimeMode;

  const assertRootCheckoutIdle = (cwd: string): Effect.Effect<void, GitCommandError> =>
    assertCheckoutIdle("WorktreeMcpService.land", cwd).pipe(
      Effect.provideService(GitWorkflowService.GitWorkflowService, gitWorkflow),
      Effect.provideService(ProjectService.ProjectService, projects),
      Effect.provideService(ThreadManagementService.ThreadManagementService, threadManagement),
      Effect.provideService(TaskFolders.TaskFolders, taskFolders),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  const listAvailableRepositories = (
    projectId: ProjectId,
  ): Effect.Effect<ReadonlyArray<WorktreeMcpAvailableRepositoryInfo>> => {
    if (Option.isNone(workspaceFolders)) return Effect.succeed([]);
    return workspaceFolders.value.list({ projectId }).pipe(
      Effect.map((result) =>
        result.folders
          .filter((folder) => folder.state === "git" && folder.hasCommits !== false)
          .map((folder): WorktreeMcpAvailableRepositoryInfo => ({
            name: folder.name,
            repositoryPath: folder.path,
            ...(folder.defaultSelected ? { defaultSelected: true } : {}),
          })),
      ),
      Effect.orElseSucceed((): ReadonlyArray<WorktreeMcpAvailableRepositoryInfo> => []),
    );
  };

  const resolveAvailableRepositoryPath = (
    projectRoot: string,
    available: ReadonlyArray<WorktreeMcpAvailableRepositoryInfo>,
    query: string,
  ): Effect.Effect<string, WorktreeMcpFailure> => {
    const resolvedQuery = path.resolve(projectRoot, query);
    const byPath = available.find((entry) => path.resolve(entry.repositoryPath) === resolvedQuery);
    if (byPath !== undefined) return Effect.succeed(byPath.repositoryPath);
    const byName = available.filter((entry) => entry.name === query);
    if (byName.length === 1) return Effect.succeed(byName[0]!.repositoryPath);
    if (byName.length > 1) {
      return Effect.fail(
        failure(
          "invalid_request",
          `Repository name '${query}' matches multiple repositories (${byName.map((entry) => entry.repositoryPath).join(", ")}). Pass its path instead.`,
        ),
      );
    }
    if (available.length === 0) {
      return Effect.succeed(resolvedQuery);
    }
    return Effect.fail(
      failure(
        "invalid_request",
        `Repository '${query}' was not found in this project. Available repositories: ${available.map((entry) => entry.name).join(", ")}.`,
      ),
    );
  };

  const resolveActiveRepositoryPath = (
    taskFolder: TaskFolder,
    query: string,
  ): Effect.Effect<string, WorktreeMcpFailure> => {
    const fromProject = path.resolve(taskFolder.projectRoot, query);
    const fromWorktree = path.resolve(taskFolder.projectPath, query);
    const byPath = taskFolder.repositories.find((entry) => {
      const repoPath = path.resolve(entry.repositoryPath);
      const wtPath = path.resolve(entry.worktreePath);
      return (
        repoPath === fromProject ||
        repoPath === fromWorktree ||
        wtPath === fromProject ||
        wtPath === fromWorktree
      );
    });
    if (byPath !== undefined) return Effect.succeed(byPath.repositoryPath);
    const byName = taskFolder.repositories.filter((entry) => entry.name === query);
    if (byName.length === 1) return Effect.succeed(byName[0]!.repositoryPath);
    if (byName.length > 1) {
      return Effect.fail(
        failure(
          "invalid_request",
          `Repository name '${query}' matches multiple attached worktrees (${byName.map((entry) => entry.repositoryPath).join(", ")}). Pass its path instead.`,
        ),
      );
    }
    const attached =
      taskFolder.repositories.length === 0
        ? "none"
        : taskFolder.repositories.map((entry) => entry.name).join(", ");
    return Effect.fail(
      failure(
        "invalid_request",
        `Repository '${query}' is not attached to this thread's task folder. Attached repositories: ${attached}.`,
      ),
    );
  };

  const toMcpRepositories = (taskFolder: TaskFolder): ReadonlyArray<WorktreeMcpRepositoryInfo> =>
    taskFolder.repositories.map((repo) => ({
      name: repo.name,
      repositoryPath: repo.repositoryPath,
      worktreePath: repo.worktreePath,
    }));

  // Serialize handoffs and lands per thread to avoid racing workspace mutations.
  const handoffThreadsInFlight = new Set<string>();
  const landThreadsInFlight = new Set<string>();

  const requireThreadScope = (scope: McpInvocationScope) =>
    scope.thread === undefined
      ? Effect.fail(
          failure(
            "thread_credential_required",
            "Worktree handoff and status act as the calling Harpia thread, so they need an agent running inside Harpia.",
          ),
        )
      : Effect.succeed(scope as McpThreadInvocationScope);

  const requireCapability = (scope: McpInvocationScope) =>
    scope.capabilities.has("worktree")
      ? Effect.void
      : Effect.fail(
          failure("capability_denied", "This MCP credential does not grant worktree capabilities."),
        );

  const loadThread = (scope: McpThreadInvocationScope) =>
    threadManagement.getThreadRecords(scope.thread.threadId, []).pipe(
      Effect.mapError((error) =>
        error._tag === "OrchestratorProjectionError"
          ? failure("thread_not_found", `Thread '${scope.thread.threadId}' was not found.`)
          : failure(
              "operation_failed",
              `Unable to read thread ${scope.thread.threadId}: ${errorMessage(error)}`,
            ),
      ),
      Effect.filterOrFail(
        (projection) => projection.thread.deletedAt === null,
        () => failure("thread_not_found", `Thread '${scope.thread.threadId}' was not found.`),
      ),
    );

  const loadProject = (scope: McpThreadInvocationScope, projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      asOperationFailed(`Unable to read project ${projectId}`),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              failure(
                "project_not_found",
                `Project '${projectId}' was not found for thread '${scope.thread.threadId}'.`,
              ),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );

  const readDefaultStartFromOrigin = (projectId: ProjectId) =>
    serverSettings.getSettings.pipe(
      Effect.map(
        (settings) =>
          resolveProjectSettings(settings, projectId).settings.newWorktreesStartFromOrigin,
      ),
      asOperationFailed("Unable to read server settings"),
    );

  const handoffIds = (scope: McpThreadInvocationScope) =>
    random.uuidV4().pipe(
      Effect.map((uuid) => {
        const part = (kind: string, operation: string) =>
          [kind, "mcp", encodeURIComponent(scope.thread.providerSessionId), operation, uuid].join(
            ":",
          );
        return {
          commandId: CommandId.make(part("command", "worktree-handoff")),
          continuationMessageId: MessageId.make(part("message", "worktree-continuation")),
        };
      }),
      Effect.orDie,
    );

  const performHandoff = Effect.fn("WorktreeMcpService.performHandoff")(function* (
    scope: McpThreadInvocationScope,
    input: WorktreeMcpHandoffInput,
  ) {
    const alreadyInWorktree = (worktreePath: string) =>
      failure(
        "already_in_worktree",
        `Thread '${scope.thread.threadId}' is already attached to worktree '${worktreePath}'.`,
      );

    const projection = yield* loadThread(scope);
    if (projection.thread.worktreePath !== null) {
      return yield* alreadyInWorktree(projection.thread.worktreePath);
    }
    if (projection.thread.archivedAt !== null) {
      return yield* failure(
        "invalid_request",
        `Thread '${scope.thread.threadId}' is archived and cannot be handed off to a worktree.`,
      );
    }

    const project = yield* loadProject(scope, projection.thread.projectId);
    const projectCwd = project.workspaceRoot;
    // The agent asks, so its thread's modes decide what of the project's own code runs for it:
    // as they are when each piece is about to run, since the fetch in between can take a while.
    const projectCommandsNow = loadThread(scope).pipe(
      Effect.map(({ thread }) =>
        TaskFolders.projectCommandsForAgent(thread.linkOrigin, thread, maxRuntimeMode),
      ),
      // A thread that cannot be read might be below Full access.
      Effect.orElseSucceed((): TaskFolders.ProjectCommands => "agent-below-full-access"),
    );
    // The repository's hooks are its own code: below Full access, Git starts none of them.
    const withRepositoryHooksNow = Effect.provideServiceEffect(
      GitVcsDriver.RepositoryHooks,
      projectCommandsNow.pipe(
        Effect.map((policy): GitVcsDriver.RepositoryHooksPolicy =>
          policy === "permitted" ? { _tag: "all" } : { _tag: "none" },
        ),
      ),
    );

    // A project that tracks repositories moves into a task folder: its own folder, which need
    // not be a repository, and a worktree of each tracked one.
    let requestedRepositories: ReadonlyArray<{ readonly path: string }> | undefined;
    if (input.repositories !== undefined) {
      const available = yield* listAvailableRepositories(project.id);
      const resolved = yield* Effect.forEach(input.repositories, (query) =>
        resolveAvailableRepositoryPath(projectCwd, available, query),
      );
      requestedRepositories = resolved.map((repoPath) => ({ path: repoPath }));
    }
    const taskPlan = yield* taskFolders
      .plan({
        projectId: project.id,
        ...(requestedRepositories === undefined ? {} : { repositories: requestedRepositories }),
      })
      .pipe(asOperationFailed("Unable to read the project's repositories"));
    yield* TaskFolders.requireSomeRepository(taskPlan).pipe(
      Effect.mapError((error) => failure("invalid_request", error.detail)),
    );
    const projectIsRepository = taskPlan === null || taskPlan.projectIsRepository;
    const localStatus = yield* gitWorkflow
      .localStatus({ cwd: projectCwd })
      .pipe(asOperationFailed("Unable to read git status"));
    if (projectIsRepository && !localStatus.isRepo) {
      return yield* failure(
        "invalid_request",
        `Project workspace '${projectCwd}' is not a git repository.`,
      );
    }

    const localBranchNames = projectIsRepository
      ? yield* gitWorkflow
          .listLocalBranchNames(projectCwd)
          .pipe(asOperationFailed("Unable to list branches"))
      : [];
    if (localBranchNames.includes(input.branch)) {
      const existingRef = yield* gitWorkflow
        .listRefs({ cwd: projectCwd, query: input.branch, refKind: "local" })
        .pipe(
          Effect.map((result) =>
            result.refs.find((ref) => ref.name === input.branch && ref.isRemote !== true),
          ),
          Effect.orElseSucceed(() => undefined),
        );
      const checkoutPath = existingRef?.worktreePath ?? null;
      return yield* failure(
        "invalid_request",
        `Branch '${input.branch}' already exists${
          checkoutPath === null ? "" : ` and is checked out at '${checkoutPath}'`
        }. Choose a different branch name, or delete the existing branch${
          checkoutPath === null ? "" : " and its worktree"
        } first.`,
      );
    }

    let baseRef = input.baseRef;
    if (baseRef === undefined && !projectIsRepository) {
      // Each repository starts from its own default branch.
      baseRef = "HEAD";
    } else if (baseRef === undefined) {
      if (localStatus.refName === null) {
        return yield* failure(
          "invalid_request",
          "Could not determine the current branch of the project workspace (detached HEAD?). Pass baseRef explicitly.",
        );
      }
      baseRef = localStatus.refName;
    }

    const startFromOrigin =
      input.startFromOrigin ?? (yield* readDefaultStartFromOrigin(project.id));

    let worktreeBaseRef = baseRef;
    let baseRefName = baseRef;
    let startedFromOrigin = false;
    // Set when a repository the project only contains could not get its worktree.
    let leftOutDetail: string | undefined;
    if (startFromOrigin && projectIsRepository) {
      const resolvedRemoteBase = yield* gitWorkflow
        .fetchWorktreeBaseCommit({ cwd: projectCwd, refName: baseRef })
        .pipe(
          withRepositoryHooksNow,
          asOperationFailed(`Unable to fetch the remote base of '${baseRef}'`),
        );
      if (resolvedRemoteBase !== null) {
        worktreeBaseRef = resolvedRemoteBase.commitSha;
        baseRefName = `refs/remotes/${resolvedRemoteBase.remoteRefName}`;
        startedFromOrigin = true;
      }
    }

    const ids = yield* handoffIds(scope);

    // Mask interruption after worktree creation through setup; binding can detach and interrupt the caller.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        let claimedWorktreePath: string | null = null;
        let claimedTaskFolderRoot: string | null = null;
        let claimedBranch = input.branch;
        const removeClaimedWorktree = Effect.suspend(
          (): Effect.Effect<unknown, GitCommandError | TaskFolderError> => {
            if (claimedTaskFolderRoot !== null) {
              return taskFolders.remove({
                root: claimedTaskFolderRoot,
                force: true,
                forget: true,
                projectCommands: projectCommandsNow,
                deleteBranch: claimedBranch,
              });
            }
            if (claimedWorktreePath === null) return Effect.void;
            const targetPath = claimedWorktreePath;
            return gitWorkflow
              .removeWorktree({ cwd: projectCwd, path: targetPath, force: true })
              .pipe(
                Effect.andThen(
                  Effect.suspend(() =>
                    gitWorkflow.deleteLocalBranch({
                      cwd: projectCwd,
                      refName: claimedBranch,
                      force: true,
                    }),
                  ),
                ),
              );
          },
        ).pipe(withRepositoryHooksNow, Effect.ignoreCause({ log: true }));

        const worktree = yield* restore(
          Effect.suspend(
            (): Effect.Effect<
              {
                readonly path: string;
                readonly refName: string;
                readonly taskFolder: string | null;
              },
              GitCommandError | TaskFolderError
            > =>
              taskPlan === null
                ? gitWorkflow
                    .createWorktree(
                      {
                        cwd: projectCwd,
                        refName: worktreeBaseRef,
                        newRefName: input.branch,
                        baseRefName,
                        path: null,
                      },
                      {
                        progress: {
                          onWorktreeClaimed: (claimedPath) =>
                            Effect.sync(() => {
                              claimedWorktreePath = claimedPath;
                            }),
                        },
                      },
                    )
                    .pipe(Effect.map((created) => ({ ...created.worktree, taskFolder: null })))
                : taskFolders
                    .create({
                      plan: taskPlan,
                      branch: input.branch,
                      projectStart: { refName: worktreeBaseRef, baseRefName },
                      baseBranch: input.baseRef,
                      startFromOrigin,
                      projectCommands: projectCommandsNow,
                      onClaimed: (taskFolder, branch) =>
                        Effect.sync(() => {
                          claimedTaskFolderRoot = taskFolder.root;
                          claimedBranch = branch;
                        }),
                    })
                    .pipe(
                      Effect.map((created) => {
                        // A layout command is handed the branch name, not the fetched commit.
                        startedFromOrigin =
                          !created.laidOutByProject &&
                          (startedFromOrigin || created.repositoriesStartedFromOrigin);
                        leftOutDetail = TaskFolders.leftOutRepositoriesDetail(
                          created.skippedRepositories,
                        );
                        return {
                          path: created.taskFolder.projectPath,
                          refName: created.branch,
                          taskFolder: created.taskFolder.root,
                        };
                      }),
                    ),
          ).pipe(withRepositoryHooksNow, asOperationFailed("Unable to create the worktree")),
        ).pipe(Effect.onError(() => removeClaimedWorktree));
        const worktreePath = worktree.path;

        const reportFailed = (logMessage: string) =>
          Effect.catchCause((cause: Cause.Cause<unknown>) => {
            const detail = errorMessage(Cause.squash(cause));
            return Effect.logWarning(logMessage, {
              threadId: scope.thread.threadId,
              worktreePath,
              detail,
            }).pipe(Effect.as({ status: "failed", detail } as const));
          });

        const createdTaskFolder = worktree.taskFolder;
        const removeCreatedWorktree = Effect.suspend(
          (): Effect.Effect<unknown, GitCommandError | TaskFolderError> =>
            createdTaskFolder === null
              ? gitWorkflow
                  .removeWorktree({ cwd: projectCwd, path: worktreePath, force: true })
                  .pipe(
                    Effect.andThen(
                      Effect.suspend(() =>
                        gitWorkflow.deleteLocalBranch({
                          cwd: projectCwd,
                          refName: worktree.refName,
                          force: true,
                        }),
                      ),
                    ),
                  )
              : taskFolders.remove({
                  root: createdTaskFolder,
                  force: true,
                  forget: true,
                  projectCommands: projectCommandsNow,
                  deleteBranch: worktree.refName,
                }),
        ).pipe(withRepositoryHooksNow, Effect.ignoreCause({ log: true }));

        const recheckAndBind = Effect.gen(function* () {
          // A concurrent UI binding may have landed during git work; do not orphan a second worktree.
          const recheck = yield* loadThread(scope);
          if (recheck.thread.worktreePath !== null) {
            return yield* alreadyInWorktree(recheck.thread.worktreePath);
          }
          if (recheck.thread.archivedAt !== null) {
            return yield* failure(
              "invalid_request",
              `Thread '${scope.thread.threadId}' was archived while the worktree was being created; the handoff was rolled back.`,
            );
          }
          return yield* threadManagement
            .dispatch({
              type: "thread.metadata.update",
              commandId: ids.commandId,
              threadId: scope.thread.threadId,
              branch: worktree.refName,
              worktreePath,
              expectedWorktreePath: null,
              // Binding detaches the session and ends the caller; a later send could lose the race.
              ...(input.continuationPrompt === undefined
                ? {}
                : {
                    continuation: {
                      messageId: ids.continuationMessageId,
                      text: input.continuationPrompt,
                    },
                  }),
            })
            .pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause as Cause.Cause<never>)
                  : Effect.fail(
                      failure(
                        "operation_failed",
                        `Unable to re-point the thread at the worktree: ${errorMessage(Cause.squash(cause))}`,
                      ),
                    ),
              ),
            );
        }).pipe(
          // Do not remove on interruption alone; the thread binding may already have committed.
          Effect.onError((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.void : removeCreatedWorktree,
          ),
        );

        const bound = yield* recheckAndBind;
        const continuation: WorktreeMcpContinuationStatus =
          input.continuationPrompt === undefined
            ? { status: "skipped" }
            : {
                status: "scheduled",
                delivery: bound.storedEvents.some(
                  ({ event }) => event.type === "run.created" && event.payload.status !== "queued",
                )
                  ? "started"
                  : "queued",
              };

        yield* vcsStatusBroadcaster
          .refreshStatus(worktreePath)
          .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach);

        let setupScript: WorktreeMcpSetupScriptStatus = { status: "skipped" };
        const setupPermission = input.runSetupScript === false ? null : yield* projectCommandsNow;
        if (setupPermission === "permitted") {
          setupScript = yield* setupScriptRunner
            .runForThread({
              threadId: scope.thread.threadId,
              projectId: projection.thread.projectId,
              projectCwd,
              worktreePath,
              canWriteCommand: projectCommandsNow.pipe(
                Effect.map((policy) => policy === "permitted"),
              ),
              project: {
                id: project.id,
                workspaceRoot: project.workspaceRoot,
                scripts: project.scripts,
              },
            })
            .pipe(
              Effect.map((result): WorktreeMcpSetupScriptStatus =>
                result.status === "started"
                  ? {
                      status: "started",
                      scriptName: result.scriptName,
                      terminalId: result.terminalId,
                    }
                  : result.status === "skipped-for-link"
                    ? { status: "skipped" }
                    : { status: "no-script" },
              ),
              reportFailed("worktree handoff setup script failed"),
            );
        }

        const result: WorktreeMcpHandoffResult = {
          worktreePath,
          branch: worktree.refName,
          baseRef,
          startedFromOrigin,
          setupScript,
          continuation,
          note: `${
            continuation.status === "scheduled"
              ? "Handoff recorded. Changing the workspace detaches this provider session, so the current turn ends shortly after this call; the queued continuation prompt then starts the next turn inside the worktree with the conversation preserved. The worktree is not removed automatically when the thread is deleted."
              : "Handoff recorded. Changing the workspace detaches this provider session, so the current turn ends shortly after this call; the conversation continues inside the worktree when the thread receives its next message. Pass continuationPrompt to resume automatically. The worktree is not removed automatically when the thread is deleted."
          }${
            setupPermission === "agent-below-full-access"
              ? " Project setup scripts do not run for a handoff from a thread below Full access."
              : ""
          }${leftOutDetail === undefined ? "" : ` ${leftOutDetail}`}`,
        };
        return result;
      }),
    );
  });

  const handoff: WorktreeMcpService["Service"]["handoff"] = Effect.fn("WorktreeMcpService.handoff")(
    function* (callerScope, input) {
      yield* requireCapability(callerScope);
      const scope = yield* requireThreadScope(callerScope);
      // Acquire and register cleanup atomically so cancellation cannot strand the guard until restart.
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.suspend(() => {
          if (handoffThreadsInFlight.has(scope.thread.threadId)) {
            return Effect.fail(
              failure(
                "handoff_in_progress",
                `A worktree handoff is already in progress for thread '${scope.thread.threadId}'.`,
              ),
            );
          }
          if (landThreadsInFlight.has(scope.thread.threadId)) {
            return Effect.fail(
              failure(
                "land_in_progress",
                `A worktree land is already in progress for thread '${scope.thread.threadId}'.`,
              ),
            );
          }
          handoffThreadsInFlight.add(scope.thread.threadId);
          return restore(performHandoff(scope, input)).pipe(
            Effect.ensuring(
              Effect.sync(() => handoffThreadsInFlight.delete(scope.thread.threadId)),
            ),
          );
        }),
      );
    },
  );

  const status: WorktreeMcpService["Service"]["status"] = Effect.fn("WorktreeMcpService.status")(
    function* (callerScope) {
      yield* requireCapability(callerScope);
      const scope = yield* requireThreadScope(callerScope);
      const projection = yield* loadThread(scope);
      const project = yield* loadProject(scope, projection.thread.projectId);

      const defaultStartFromOrigin = yield* readDefaultStartFromOrigin(project.id);
      const { worktreePath, branch: recordedBranch } = projection.thread;
      const taskFolder =
        worktreePath === null
          ? null
          : yield* taskFolders.find(worktreePath).pipe(Effect.orElseSucceed(() => null));
      const branchCheckCwd =
        worktreePath === null
          ? null
          : taskFolder === null || taskFolder.projectIsWorktree
            ? worktreePath
            : (taskFolder.repositories[0]?.worktreePath ?? null);
      // The record follows HEAD only while a client watches it or at turn end; ask Git instead.
      const checkedOutBranch =
        branchCheckCwd === null
          ? null
          : yield* gitWorkflow.currentBranch(branchCheckCwd).pipe(Effect.orElseSucceed(() => null));
      if (
        branchCheckCwd !== null &&
        checkedOutBranch !== null &&
        checkedOutBranch !== recordedBranch
      ) {
        // Publishing the branch lets WorktreeBranchSync update every thread on this worktree.
        yield* vcsStatusBroadcaster.refreshAfterCheckout(branchCheckCwd);
      }
      const repositories =
        taskFolder === null
          ? undefined
          : yield* Effect.forEach(
              taskFolder.repositories,
              (repo) =>
                Effect.gen(function* () {
                  const [local, unmerged] = yield* Effect.all([
                    gitWorkflow
                      .localStatus({ cwd: repo.worktreePath })
                      .pipe(Effect.orElseSucceed(() => null)),
                    typeof taskFolders.checkUnmergedCommits === "function"
                      ? taskFolders
                          .checkUnmergedCommits({
                            repositoryPath: repo.repositoryPath,
                            worktreePath: repo.worktreePath,
                          })
                          .pipe(Effect.orElseSucceed(() => null))
                      : Effect.succeed(null),
                  ]);
                  return {
                    name: repo.name,
                    repositoryPath: repo.repositoryPath,
                    worktreePath: repo.worktreePath,
                    ...(local === null
                      ? {}
                      : { hasUncommittedChanges: local.hasWorkingTreeChanges }),
                    ...(unmerged === null || unmerged.unmergedCommits === null
                      ? {}
                      : { unmergedCommitCount: unmerged.unmergedCommits }),
                  } satisfies WorktreeMcpRepositoryInfo;
                }),
              { concurrency: 4 },
            );
      const availableRepositories = yield* listAvailableRepositories(project.id);
      const result: WorktreeMcpStatusResult = {
        attached: worktreePath !== null,
        worktreePath,
        branch: checkedOutBranch ?? recordedBranch,
        projectWorkspaceRoot: project.workspaceRoot,
        defaultStartFromOrigin,
        ...(repositories === undefined ? {} : { repositories }),
        ...(availableRepositories.length === 0 ? {} : { availableRepositories }),
      };
      return result;
    },
  );

  const addRepository: WorktreeMcpService["Service"]["addRepository"] = Effect.fn(
    "WorktreeMcpService.addRepository",
  )(function* (callerScope, input) {
    yield* requireCapability(callerScope);
    const scope = yield* requireThreadScope(callerScope);
    const projection = yield* loadThread(scope);
    if (projection.thread.worktreePath === null) {
      return yield* failure(
        "invalid_request",
        "This thread is not attached to a worktree. Call harpia_worktree_handoff first.",
      );
    }
    const project = yield* loadProject(scope, projection.thread.projectId);
    const available = yield* listAvailableRepositories(project.id);
    const repositoryPath = yield* resolveAvailableRepositoryPath(
      project.workspaceRoot,
      available,
      input.repository,
    );
    const policy = TaskFolders.projectCommandsForAgent(
      projection.thread.linkOrigin,
      projection.thread,
      maxRuntimeMode,
    );
    const hooksPolicy: GitVcsDriver.RepositoryHooksPolicy =
      policy === "permitted" ? { _tag: "all" } : { _tag: "none" };
    const canWriteCommand = loadThread(scope).pipe(
      Effect.map(
        (current) =>
          TaskFolders.projectCommandsForAgent(
            current.thread.linkOrigin,
            current.thread,
            maxRuntimeMode,
          ) === "permitted",
      ),
      Effect.orElseSucceed(() => false),
    );
    const updated = yield* taskFolders
      .addRepository({
        threadId: scope.thread.threadId,
        repositoryPath,
        startFromOrigin: input.startFromOrigin,
        runSetupScript: policy === "permitted",
        canWriteCommand,
      })
      .pipe(
        Effect.provideService(GitVcsDriver.RepositoryHooks, hooksPolicy),
        Effect.mapError((error) =>
          failure(
            error.operation === "add-repository" ? "invalid_request" : "operation_failed",
            error.detail,
          ),
        ),
      );
    const added = updated.repositories.find(
      (repo) => path.resolve(repo.repositoryPath) === path.resolve(repositoryPath),
    );
    if (added === undefined) {
      return yield* failure(
        "operation_failed",
        `Repository '${input.repository}' was added but could not be found in the updated task folder.`,
      );
    }
    yield* vcsStatusBroadcaster
      .refreshStatus(added.worktreePath)
      .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach);
    return {
      worktreePath: added.worktreePath,
      repository: {
        name: added.name,
        repositoryPath: added.repositoryPath,
        worktreePath: added.worktreePath,
      },
      repositories: toMcpRepositories(updated),
    };
  });

  const removeRepository: WorktreeMcpService["Service"]["removeRepository"] = Effect.fn(
    "WorktreeMcpService.removeRepository",
  )(function* (callerScope, input) {
    yield* requireCapability(callerScope);
    const scope = yield* requireThreadScope(callerScope);
    const projection = yield* loadThread(scope);
    if (projection.thread.worktreePath === null) {
      return yield* failure("invalid_request", "This thread is not attached to a worktree.");
    }
    const existing = yield* taskFolders
      .find(projection.thread.worktreePath)
      .pipe(asOperationFailed("Unable to read this thread's task folder"));
    if (existing === null) {
      return yield* failure(
        "invalid_request",
        "This thread does not use a multi-repository task folder.",
      );
    }
    const repositoryPath = yield* resolveActiveRepositoryPath(existing, input.repository);
    const policy = TaskFolders.projectCommandsForAgent(
      projection.thread.linkOrigin,
      projection.thread,
      maxRuntimeMode,
    );
    const hooksPolicy: GitVcsDriver.RepositoryHooksPolicy =
      policy === "permitted" ? { _tag: "all" } : { _tag: "none" };
    const canWriteCommand = loadThread(scope).pipe(
      Effect.map(
        (current) =>
          TaskFolders.projectCommandsForAgent(
            current.thread.linkOrigin,
            current.thread,
            maxRuntimeMode,
          ) === "permitted",
      ),
      Effect.orElseSucceed(() => false),
    );
    const updated = yield* taskFolders
      .removeRepository({
        threadId: scope.thread.threadId,
        repositoryPath,
        force: input.force,
        allowForceUnmerged: false,
        runSettleScript: policy === "permitted",
        canWriteCommand,
      })
      .pipe(
        Effect.provideService(GitVcsDriver.RepositoryHooks, hooksPolicy),
        Effect.mapError((error) =>
          failure(
            error.operation === "remove-repository" ? "invalid_request" : "operation_failed",
            error.detail,
          ),
        ),
      );
    return {
      removedRepositoryPath: repositoryPath,
      repositories: toMcpRepositories(updated),
    };
  });

  const renameBranch: WorktreeMcpService["Service"]["renameBranch"] = Effect.fn(
    "WorktreeMcpService.renameBranch",
  )(function* (callerScope, input) {
    yield* requireCapability(callerScope);
    const scope = yield* requireThreadScope(callerScope);
    const projection = yield* loadThread(scope);
    const worktreePath = projection.thread.worktreePath;
    if (worktreePath === null) {
      return yield* failure(
        "invalid_request",
        "This thread is not attached to a worktree. Call harpia_worktree_handoff first.",
      );
    }
    const taskFolder = yield* taskFolders
      .find(worktreePath)
      .pipe(asOperationFailed("Unable to read this thread's task folder"));
    const primaryCheckout =
      taskFolder === null || taskFolder.projectIsWorktree
        ? worktreePath
        : taskFolder.repositories[0]?.worktreePath;
    const oldBranch =
      (primaryCheckout === undefined
        ? null
        : yield* gitWorkflow
            .currentBranch(primaryCheckout)
            .pipe(Effect.orElseSucceed(() => null))) ?? projection.thread.branch;
    if (oldBranch === null) {
      return yield* failure(
        "invalid_request",
        "Could not determine the thread's current branch to rename.",
      );
    }
    const policy = TaskFolders.projectCommandsForAgent(
      projection.thread.linkOrigin,
      projection.thread,
      maxRuntimeMode,
    );
    const hooksPolicy: GitVcsDriver.RepositoryHooksPolicy =
      policy === "permitted" ? { _tag: "all" } : { _tag: "none" };
    const renamed =
      taskFolder === null
        ? yield* gitWorkflow
            .renameBranch({
              cwd: worktreePath,
              oldBranch,
              newBranch: input.newBranch,
              ...(input.exactName === undefined ? {} : { exactName: input.exactName }),
            })
            .pipe(
              Effect.provideService(GitVcsDriver.RepositoryHooks, hooksPolicy),
              Effect.map((result) => ({ branch: result.branch })),
              asOperationFailed("Unable to rename the branch"),
            )
        : yield* taskFolders
            .renameBranch({
              root: taskFolder.root,
              oldBranch,
              newBranch: input.newBranch,
              ...(input.exactName === undefined ? {} : { exactName: input.exactName }),
            })
            .pipe(
              Effect.provideService(GitVcsDriver.RepositoryHooks, hooksPolicy),
              Effect.mapError((error) => failure("operation_failed", error.detail)),
            );
    const uuid = yield* random.uuidV4().pipe(Effect.orDie);
    const baseCommandId = [
      "command",
      "mcp",
      encodeURIComponent(scope.thread.providerSessionId),
      "worktree-rename",
      uuid,
    ].join(":");
    if (renamed.branch !== projection.thread.branch) {
      yield* threadManagement
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(baseCommandId),
          threadId: scope.thread.threadId,
          branch: renamed.branch,
          worktreePath,
          expectedWorktreePath: worktreePath,
        })
        .pipe(Effect.ignoreCause({ log: true }));
    }
    const siblingSnapshot = yield* threadManagement
      .getShellSnapshot({ worktreePath })
      .pipe(Effect.orElseSucceed(() => ({ threads: [], archivedThreads: [] })));
    const siblings = [...siblingSnapshot.threads, ...siblingSnapshot.archivedThreads].filter(
      (candidate) =>
        candidate.id !== scope.thread.threadId &&
        candidate.branch === oldBranch &&
        candidate.branch !== renamed.branch,
    );
    yield* Effect.forEach(
      siblings,
      (sibling) =>
        threadManagement
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make(`${baseCommandId}:sibling:${sibling.id}`),
            threadId: sibling.id,
            branch: renamed.branch,
            worktreePath,
            expectedWorktreePath: worktreePath,
          })
          .pipe(Effect.ignoreCause({ log: true })),
      { discard: true },
    );
    const refreshPaths = [
      worktreePath,
      ...(taskFolder?.repositories.map((repo) => repo.worktreePath) ?? []),
    ];
    yield* Effect.forEach(
      refreshPaths,
      (targetPath) =>
        vcsStatusBroadcaster
          .refreshStatus(targetPath)
          .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach),
      { discard: true },
    );
    return {
      oldBranch,
      branch: renamed.branch,
      ...(taskFolder === null ? {} : { repositories: toMcpRepositories(taskFolder) }),
    };
  });

  const mapLandGitError = (error: GitCommandError, repoLabel?: string): WorktreeMcpFailure => {
    const prefix = repoLabel === undefined ? "" : `[${repoLabel}] `;
    const detail = error.detail;
    const lowered = detail.toLowerCase();
    if (lowered.includes("uncommitted changes")) {
      return failure("dirty_worktree", `${prefix}${detail}`);
    }
    if (
      lowered.includes("conflict") ||
      lowered.includes("fast-forward") ||
      lowered.includes("diverged") ||
      lowered.includes("unrelated histories")
    ) {
      return failure("merge_conflict", `${prefix}${detail}`);
    }
    if (
      lowered.includes("must be on branch") ||
      lowered.includes("must be on target branch") ||
      lowered.includes("matches target branch") ||
      lowered.includes("unable to resolve default target branch")
    ) {
      return failure("invalid_request", `${prefix}${detail}`);
    }
    return failure("operation_failed", `${prefix}${detail}`);
  };

  interface LandRepoTarget {
    readonly name: string;
    readonly repositoryPath: string;
    readonly worktreePath: string;
    readonly sourceBranch: string;
  }

  const performLand = Effect.fn("WorktreeMcpService.performLand")(function* (
    scope: McpThreadInvocationScope,
    input: WorktreeMcpLandInput,
  ) {
    const projection = yield* loadThread(scope);
    if (projection.thread.archivedAt !== null) {
      return yield* failure(
        "invalid_request",
        `Thread '${scope.thread.threadId}' is archived and cannot be landed.`,
      );
    }
    const worktreePath = projection.thread.worktreePath;
    if (worktreePath === null) {
      return yield* failure(
        "not_in_worktree",
        `Thread '${scope.thread.threadId}' is not attached to a linked worktree.`,
      );
    }
    const project = yield* loadProject(scope, projection.thread.projectId);
    const isPrimaryCheckout =
      path.resolve(worktreePath) === path.resolve(project.workspaceRoot) ||
      (yield* samePath(worktreePath, project.workspaceRoot).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      ));
    if (isPrimaryCheckout) {
      return yield* failure(
        "not_in_worktree",
        `Thread '${scope.thread.threadId}' is running in the project's primary checkout, not a linked worktree.`,
      );
    }

    const siblingSnapshot = yield* threadManagement
      .getShellSnapshot({ worktreePath })
      .pipe(asOperationFailed("Unable to check sibling threads sharing this worktree"));
    const blockingSiblings = siblingSnapshot.threads.filter((candidate) => {
      if (candidate.id === scope.thread.threadId) return false;
      if (candidate.deletedAt !== null || candidate.archivedAt !== null) return false;
      const isCompletedOwnSubagent =
        candidate.lineage?.parentThreadId === scope.thread.threadId &&
        candidate.lineage?.relationshipToParent === "subagent" &&
        (candidate.activityRunStatus ?? null) === null &&
        (candidate.settledOverride === "settled" || candidate.settledAt !== null);
      return !isCompletedOwnSubagent;
    });
    if (blockingSiblings.length > 0) {
      return yield* failure(
        "shared_worktree",
        `Cannot land worktree '${worktreePath}' while ${
          blockingSiblings.length === 1
            ? "another live thread shares"
            : `${blockingSiblings.length} other live threads share`
        } it (${blockingSiblings.map((thread) => thread.id).join(", ")}).`,
      );
    }

    const projectCommandsNow = loadThread(scope).pipe(
      Effect.map(({ thread }) =>
        TaskFolders.projectCommandsForAgent(thread.linkOrigin, thread, maxRuntimeMode),
      ),
      Effect.orElseSucceed((): TaskFolders.ProjectCommands => "agent-below-full-access"),
    );
    const withRepositoryHooksNow = Effect.provideServiceEffect(
      GitVcsDriver.RepositoryHooks,
      projectCommandsNow.pipe(
        Effect.map((policy): GitVcsDriver.RepositoryHooksPolicy =>
          policy === "permitted" ? { _tag: "all" } : { _tag: "none" },
        ),
      ),
    );

    const taskFolder = yield* taskFolders
      .find(worktreePath)
      .pipe(asOperationFailed("Unable to read this thread's task folder"));

    const rawTargets: Array<{
      readonly name: string;
      readonly repositoryPath: string;
      readonly worktreePath: string;
    }> = [];
    if (taskFolder === null) {
      rawTargets.push({
        name: path.basename(project.workspaceRoot) || "repository",
        repositoryPath: project.workspaceRoot,
        worktreePath,
      });
    } else {
      if (taskFolder.projectIsWorktree) {
        rawTargets.push({
          name: path.basename(taskFolder.projectRoot) || "project",
          repositoryPath: taskFolder.projectRoot,
          worktreePath: taskFolder.projectPath,
        });
      }
      for (const repo of taskFolder.repositories) {
        if (
          rawTargets.some(
            (existing) => path.resolve(existing.worktreePath) === path.resolve(repo.worktreePath),
          )
        ) {
          continue;
        }
        rawTargets.push({
          name: repo.name,
          repositoryPath: repo.repositoryPath,
          worktreePath: repo.worktreePath,
        });
      }
    }
    if (rawTargets.length === 0) {
      return yield* failure(
        "invalid_request",
        "This task folder has no attached Git repositories to land.",
      );
    }

    const targets: Array<LandRepoTarget> = [];
    for (const raw of rawTargets) {
      const checkedOutBranch = yield* gitWorkflow
        .currentBranch(raw.worktreePath)
        .pipe(Effect.orElseSucceed(() => null));
      const sourceBranch = checkedOutBranch ?? projection.thread.branch;
      if (sourceBranch === null) {
        return yield* failure(
          "invalid_request",
          `Could not determine the checked-out branch for '${raw.name}' (detached HEAD?).`,
        );
      }
      targets.push({ ...raw, sourceBranch });
    }

    const strategy = input.strategy ?? "merge";
    const isMultiRepo = targets.length > 1;
    const preflightPlan: Array<{
      readonly target: LandRepoTarget;
      readonly preflight: GitWorkflowService.GitWorkflowPreflightLandResult;
    }> = [];
    for (const target of targets) {
      const repoLabel = isMultiRepo ? target.name : undefined;
      const preflight = yield* gitWorkflow
        .preflightLand({
          repositoryRoot: target.repositoryPath,
          worktreePath: target.worktreePath,
          sourceBranch: target.sourceBranch,
          ...(input.targetBranch === undefined ? {} : { targetBranch: input.targetBranch }),
          strategy,
          beforeCheckout: assertRootCheckoutIdle(target.repositoryPath),
        })
        .pipe(
          withRepositoryHooksNow,
          Effect.mapError((error) => mapLandGitError(error, repoLabel)),
        );
      if (!preflight.canMerge) {
        const prefix = repoLabel === undefined ? "" : `[${repoLabel}] `;
        return yield* failure(
          "merge_conflict",
          `${prefix}${
            preflight.conflictDetail ??
            `Merging '${target.sourceBranch}' into '${preflight.targetBranch}' with strategy '${strategy}' would conflict.`
          }`,
        );
      }
      preflightPlan.push({ target, preflight });
    }

    // Mask interruption across merge execution, rollback, settlement, and cleanup so detaching
    // the calling provider session cannot abandon post-merge cleanup.
    return yield* Effect.uninterruptibleMask(() =>
      Effect.gen(function* () {
        const mergedRepos: Array<{
          readonly target: LandRepoTarget;
          readonly result: GitWorkflowService.GitWorkflowLandBranchResult;
        }> = [];
        for (const { target, preflight } of preflightPlan) {
          const repoLabel = isMultiRepo ? target.name : undefined;
          const landExit = yield* Effect.exit(
            gitWorkflow
              .landBranch({
                repositoryRoot: target.repositoryPath,
                worktreePath: target.worktreePath,
                sourceBranch: target.sourceBranch,
                targetBranch: preflight.targetBranch,
                strategy,
                beforeCheckout: assertRootCheckoutIdle(target.repositoryPath),
              })
              .pipe(
                withRepositoryHooksNow,
                Effect.mapError((error) => mapLandGitError(error, repoLabel)),
              ),
          );
          if (landExit._tag === "Success") {
            mergedRepos.push({ target, result: landExit.value });
            continue;
          }
          const triggerFailure = Cause.squash(landExit.cause);
          const mappedTrigger = isWorktreeMcpFailure(triggerFailure)
            ? triggerFailure
            : failure(
                "operation_failed",
                `${repoLabel === undefined ? "" : `[${repoLabel}] `}Failed to land '${target.sourceBranch}': ${errorMessage(triggerFailure)}`,
              );
          if (mergedRepos.length === 0) {
            return yield* mappedTrigger;
          }

          const rollbackSummaries: Array<string> = [];
          let rollbackFailedCount = 0;
          for (const merged of [...mergedRepos].reverse()) {
            const rollbackExit = yield* Effect.exit(
              gitWorkflow
                .rollbackLand({
                  repositoryRoot: merged.target.repositoryPath,
                  expectedBranch: merged.result.targetBranch,
                  targetSha: merged.result.preMergeHeadSha,
                })
                .pipe(withRepositoryHooksNow),
            );
            if (rollbackExit._tag === "Success") {
              rollbackSummaries.push(
                `${merged.target.name}: rolled back ${merged.result.mergedHeadSha} -> ${merged.result.preMergeHeadSha}`,
              );
            } else {
              rollbackFailedCount += 1;
              rollbackSummaries.push(
                `${merged.target.name}: ROLLBACK FAILED (pre=${merged.result.preMergeHeadSha}, post=${merged.result.mergedHeadSha}, error=${errorMessage(Cause.squash(rollbackExit.cause))})`,
              );
            }
          }
          if (rollbackFailedCount > 0) {
            return yield* failure(
              "partial_land",
              `Landing '${target.name}' failed (${mappedTrigger.message}) and rollback was incomplete. No worktrees or branches were deleted. Repositories: ${rollbackSummaries.join("; ")}.`,
            );
          }
          return yield* failure(
            mappedTrigger.code,
            `${mappedTrigger.message} Previously merged repositories were rolled back (${rollbackSummaries.join("; ")}), and no worktrees or branches were deleted.`,
          );
        }

        // Detaching the calling provider session drops its /mcp HTTP socket (`ClientAbort`);
        // keep post-merge teardown, worktree removal, metadata clear, and branch deletion atomic.
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const settlePermission = yield* projectCommandsNow;
            if (settlePermission === "permitted") {
              const settleRun = yield* setupScriptRunner
                .runForThread({
                  threadId: scope.thread.threadId,
                  projectId: projection.thread.projectId,
                  projectCwd: project.workspaceRoot,
                  worktreePath,
                  trigger: "settle",
                  observeCompletion: {},
                  canWriteCommand: projectCommandsNow.pipe(
                    Effect.map((policy) => policy === "permitted"),
                  ),
                  project: {
                    id: project.id,
                    workspaceRoot: project.workspaceRoot,
                    scripts: project.scripts,
                  },
                })
                .pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("worktree land settle script failed to start", {
                      threadId: scope.thread.threadId,
                      worktreePath,
                      detail: errorMessage(Cause.squash(cause)),
                    }).pipe(Effect.as(null)),
                  ),
                );
              if (settleRun !== null && settleRun.status === "started" && settleRun.completion) {
                yield* settleRun.completion.pipe(
                  Effect.timeoutOption(SETTLE_SCRIPT_TIMEOUT),
                  Effect.catchCause((cause) =>
                    Effect.logWarning("worktree land settle script failed", {
                      threadId: scope.thread.threadId,
                      worktreePath,
                      detail: errorMessage(Cause.squash(cause)),
                    }),
                  ),
                );
              }
            }

            if (Option.isSome(terminalManager)) {
              yield* terminalManager.value
                .closeOnSettle({ threadId: scope.thread.threadId })
                .pipe(Effect.ignoreCause({ log: true }));
            }

            const primaryMerged = mergedRepos[0]!;
            const uuid = yield* random.uuidV4().pipe(Effect.orDie);
            const landCommandId = CommandId.make(
              [
                "command",
                "mcp",
                encodeURIComponent(scope.thread.providerSessionId),
                "worktree-land",
                uuid,
              ].join(":"),
            );
            const warnings: Array<string> = [];
            const landedDispatch = yield* threadManagement
              .dispatch({
                type: "thread.worktree.landed",
                commandId: landCommandId,
                threadId: scope.thread.threadId,
                expectedWorktreePath: worktreePath,
                targetBranch: primaryMerged.result.targetBranch,
                clearWorktree: false,
              })
              .pipe(
                Effect.catchCause((cause) => {
                  const detail = errorMessage(Cause.squash(cause));
                  warnings.push(
                    `Merge succeeded, but detaching the thread session failed (${detail}); leaving worktree intact for cleanup.`,
                  );
                  return Effect.logWarning("thread.worktree.landed dispatch failed after merge", {
                    threadId: scope.thread.threadId,
                    worktreePath,
                    detail,
                  }).pipe(Effect.as(null));
                }),
              );

            if (landedDispatch !== null && Option.isSome(providerSessions)) {
              const detachedSessionIds = [
                ...new Set([
                  ...landedDispatch.storedEvents.flatMap(({ event }) =>
                    event.type === "provider-session.detached"
                      ? [event.payload.providerSessionId]
                      : [],
                  ),
                  ProviderSessionId.make(scope.thread.providerSessionId),
                ]),
              ];
              yield* providerSessions.value
                .awaitSessionsDetached({
                  threadId: scope.thread.threadId,
                  providerSessionIds: detachedSessionIds,
                })
                .pipe(
                  Effect.timeoutOption(DETACH_AWAIT_TIMEOUT),
                  Effect.ignoreCause({ log: true }),
                );
            }

            let worktreeRemoved = false;
            const keptWorktreePaths = new Set<string>();
            if (landedDispatch !== null) {
              yield* withWorkspaceLease(
                worktreePath,
                taskFolder === null
                  ? gitWorkflow
                      .removeWorktree({
                        cwd: project.workspaceRoot,
                        path: worktreePath,
                        force: false,
                      })
                      .pipe(
                        withRepositoryHooksNow,
                        Effect.tap(() =>
                          Effect.sync(() => {
                            worktreeRemoved = true;
                          }),
                        ),
                        Effect.catchCause((cause) => {
                          const detail = errorMessage(Cause.squash(cause));
                          keptWorktreePaths.add(path.resolve(worktreePath));
                          warnings.push(
                            `Worktree removal failed (${detail}). Storage cleanup will reap '${worktreePath}' once unlocked.`,
                          );
                          return Effect.logWarning(
                            "worktree land could not remove worktree after merge",
                            {
                              threadId: scope.thread.threadId,
                              worktreePath,
                              detail,
                            },
                          );
                        }),
                      )
                  : taskFolders
                      .remove({
                        root: taskFolder.root,
                        force: false,
                        forget: true,
                        projectCommands: projectCommandsNow,
                      })
                      .pipe(
                        withRepositoryHooksNow,
                        Effect.tap((removal) =>
                          Effect.sync(() => {
                            if (removal.kept.length === 0) {
                              worktreeRemoved = true;
                            } else {
                              for (const kept of removal.kept) {
                                keptWorktreePaths.add(path.resolve(kept.path));
                              }
                              warnings.push(
                                `Some worktree paths could not be removed (${removal.kept.map((kept) => `${kept.path}: ${kept.reason}`).join("; ")}). Storage cleanup will reap them once unlocked.`,
                              );
                            }
                          }),
                        ),
                        Effect.catchCause((cause) => {
                          const detail = errorMessage(Cause.squash(cause));
                          keptWorktreePaths.add(path.resolve(worktreePath));
                          for (const merged of mergedRepos) {
                            keptWorktreePaths.add(path.resolve(merged.target.worktreePath));
                          }
                          warnings.push(
                            `Task folder removal failed (${detail}). Storage cleanup will reap '${taskFolder.root}' once unlocked.`,
                          );
                          return Effect.logWarning(
                            "worktree land could not remove task folder after merge",
                            {
                              threadId: scope.thread.threadId,
                              taskFolderRoot: taskFolder.root,
                              detail,
                            },
                          );
                        }),
                      ),
              );
            }

            const repoResults: Array<WorktreeMcpLandRepositoryResult> = [];
            for (const { target, result } of mergedRepos) {
              const repoWorktreeRemoved =
                landedDispatch !== null &&
                (worktreeRemoved || !keptWorktreePaths.has(path.resolve(target.worktreePath)));
              let branchDeleted = false;
              let repoWarning: string | undefined;
              if (repoWorktreeRemoved && target.sourceBranch !== result.targetBranch) {
                const checkedOutElsewhere = yield* gitWorkflow
                  .listRefs({
                    cwd: target.repositoryPath,
                    query: target.sourceBranch,
                    refKind: "local",
                  })
                  .pipe(
                    Effect.map((refs) =>
                      refs.refs.some(
                        (ref) =>
                          ref.name === target.sourceBranch &&
                          ref.isRemote !== true &&
                          ref.worktreePath != null,
                      ),
                    ),
                    Effect.orElseSucceed(() => false),
                  );
                if (checkedOutElsewhere) {
                  repoWarning = `Skipped deleting branch '${target.sourceBranch}' because it is still checked out in another worktree.`;
                  warnings.push(repoWarning);
                } else {
                  const forceDelete =
                    strategy === "squash" &&
                    result.integratedBySquash &&
                    !result.integratedByAncestor;
                  const deleteExit = yield* Effect.exit(
                    gitWorkflow
                      .deleteLocalBranch({
                        cwd: target.repositoryPath,
                        refName: target.sourceBranch,
                        force: forceDelete,
                      })
                      .pipe(withRepositoryHooksNow),
                  );
                  if (deleteExit._tag === "Success") {
                    branchDeleted = true;
                  } else {
                    const detail = errorMessage(Cause.squash(deleteExit.cause));
                    repoWarning = `Failed to delete local branch '${target.sourceBranch}': ${detail}`;
                    warnings.push(repoWarning);
                  }
                }
              }
              repoResults.push({
                name: target.name,
                repositoryPath: target.repositoryPath,
                worktreePath: target.worktreePath,
                branch: target.sourceBranch,
                targetBranch: result.targetBranch,
                strategy,
                preMergeHeadSha: result.preMergeHeadSha,
                mergedCommitSha: result.mergedHeadSha,
                branchDeleted,
                ...(repoWarning === undefined ? {} : { cleanupWarning: repoWarning }),
              });
            }

            const allBranchesDeleted = repoResults.every((repo) => repo.branchDeleted);
            const buildContinuationText = () => {
              const currentWarning = warnings.length === 0 ? undefined : warnings.join(" ");
              const landSummary =
                taskFolder === null || repoResults.length <= 1
                  ? `Worktree landed: merged '${primaryMerged.target.sourceBranch}' into '${primaryMerged.result.targetBranch}' (${strategy}, commit ${primaryMerged.result.mergedHeadSha}). Worktree removed: ${worktreeRemoved ? "yes" : "no"}. Branch deleted: ${allBranchesDeleted ? "yes" : "no"}.`
                  : `Worktree landed (${strategy}): ${repoResults
                      .map(
                        (repo) =>
                          `${repo.name}: '${repo.branch}' -> '${repo.targetBranch}' (${repo.mergedCommitSha}, branchDeleted=${repo.branchDeleted ? "yes" : "no"})`,
                      )
                      .join("; ")}. Worktree removed: ${worktreeRemoved ? "yes" : "no"}.`;
              const full = [
                landSummary,
                ...(currentWarning === undefined ? [] : [`Cleanup warnings: ${currentWarning}`]),
                input.continuationPrompt ??
                  "Report the landing result to the user and finish any remaining steps from their request.",
              ].join("\n\n");
              return full.length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS
                ? full
                : full.slice(0, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
            };

            if (landedDispatch !== null) {
              const continuationCommandId = CommandId.make(`${landCommandId}:continuation`);
              const continuationMessageId = MessageId.make(
                [
                  "message",
                  "mcp",
                  encodeURIComponent(scope.thread.providerSessionId),
                  "worktree-land-continuation",
                  uuid,
                ].join(":"),
              );
              const resolvedWorktreePath = path.resolve(worktreePath);
              const hasKeptInsideWorktree = [...keptWorktreePaths].some((keptPath) => {
                const relative = path.relative(resolvedWorktreePath, keptPath);
                return (
                  relative === "" ||
                  (relative !== ".." &&
                    !relative.startsWith(`..${path.sep}`) &&
                    !path.isAbsolute(relative))
                );
              });
              const rootWorktreeRemoved = worktreeRemoved || !hasKeptInsideWorktree;
              let worktreeRestoreFailed = false;
              // On projects with worktreeIsolation: "required", atomically swap the removed
              // worktree for a fresh linked worktree before clearing metadata so `worktreePath`
              // never transiently becomes `null` (avoiding RuntimePolicyWorktreeRequiredError).
              if (rootWorktreeRemoved && Option.isSome(threadLaunches)) {
                const replacementRepositories =
                  taskFolder !== null && taskFolder.repositories.length > 0
                    ? taskFolder.repositories.map((repo) => ({ path: repo.repositoryPath }))
                    : undefined;
                worktreeRestoreFailed = yield* threadLaunches.value
                  .ensureRequiredWorktreeForThread({
                    threadId: scope.thread.threadId,
                    commandId: continuationCommandId,
                    createdBy: "agent",
                    replaceWorktreePath: worktreePath,
                    ...(replacementRepositories === undefined
                      ? {}
                      : { repositories: replacementRepositories }),
                  })
                  .pipe(
                    Effect.as(false),
                    Effect.catchCause((cause) => {
                      const detail = errorMessage(Cause.squash(cause));
                      warnings.push(
                        `Worktree landed, but preparing a fresh worktree for continuation failed (${detail}).`,
                      );
                      return Effect.logWarning(
                        "worktree land failed to ensure required worktree before continuation",
                        {
                          threadId: scope.thread.threadId,
                          worktreePath,
                          detail,
                        },
                      ).pipe(Effect.as(true));
                    }),
                  );
              }

              let clearWorktreeFailed = false;
              if (rootWorktreeRemoved) {
                const recheckAfterRestore = yield* loadThread(scope).pipe(Effect.option);
                const stillPointingAtOldWorktree =
                  Option.isNone(recheckAfterRestore) ||
                  recheckAfterRestore.value.thread.worktreePath === worktreePath;
                if (stillPointingAtOldWorktree) {
                  clearWorktreeFailed = yield* threadManagement
                    .dispatch({
                      type: "thread.metadata.update",
                      commandId: CommandId.make(`${landCommandId}:clear-worktree`),
                      threadId: scope.thread.threadId,
                      expectedWorktreePath: worktreePath,
                      worktreePath: null,
                      branch: primaryMerged.result.targetBranch,
                    })
                    .pipe(
                      Effect.provideService(PendingWorktreeClear, true),
                      Effect.as(false),
                      Effect.catchCause((cause) => {
                        const detail = errorMessage(Cause.squash(cause));
                        warnings.push(
                          `Worktree removed, but clearing thread worktree metadata failed (${detail}).`,
                        );
                        return Effect.logWarning(
                          "worktree land failed to clear thread worktree metadata after removal",
                          {
                            threadId: scope.thread.threadId,
                            worktreePath,
                            detail,
                          },
                        ).pipe(Effect.as(true));
                      }),
                    );
                }
              }

              if (!worktreeRestoreFailed && !clearWorktreeFailed) {
                yield* threadManagement
                  .dispatch({
                    type: "message.dispatch",
                    commandId: continuationCommandId,
                    threadId: scope.thread.threadId,
                    messageId: continuationMessageId,
                    text: buildContinuationText(),
                    attachments: [],
                    dispatchMode: { type: "queue_after_active" },
                    createdBy: "agent",
                    creationSource: "server",
                  })
                  .pipe(
                    Effect.catchCause((cause) => {
                      const detail = errorMessage(Cause.squash(cause));
                      warnings.push(
                        `Worktree landed, but scheduling the continuation turn failed (${detail}).`,
                      );
                      return Effect.logWarning(
                        "worktree land failed to schedule continuation after detach",
                        {
                          threadId: scope.thread.threadId,
                          worktreePath,
                          detail,
                        },
                      );
                    }),
                  );
              }
            }

            const refreshRoots = [
              ...new Set(mergedRepos.map((entry) => entry.target.repositoryPath)),
            ];
            yield* Effect.forEach(
              refreshRoots,
              (repoRoot) =>
                vcsStatusBroadcaster
                  .refreshStatus(repoRoot)
                  .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach),
              { discard: true },
            );

            const cleanupWarning = warnings.length === 0 ? undefined : warnings.join(" ");
            return {
              landed: true,
              branch: primaryMerged.target.sourceBranch,
              targetBranch: primaryMerged.result.targetBranch,
              strategy,
              mergedCommitSha: primaryMerged.result.mergedHeadSha,
              worktreeRemoved,
              branchDeleted: allBranchesDeleted,
              ...(cleanupWarning === undefined ? {} : { cleanupWarning }),
              ...(taskFolder === null ? {} : { repositories: repoResults }),
              note:
                cleanupWarning === undefined
                  ? `Landed '${primaryMerged.target.sourceBranch}' into '${primaryMerged.result.targetBranch}' using '${strategy}', detached the thread session, removed the linked worktree, deleted the merged local branch, and queued a continuation turn.`
                  : `Landed '${primaryMerged.target.sourceBranch}' into '${primaryMerged.result.targetBranch}' using '${strategy}', with cleanup warnings: ${cleanupWarning}`,
            } satisfies WorktreeMcpLandResult;
          }),
        );
      }),
    );
  });

  const land: WorktreeMcpService["Service"]["land"] = Effect.fn("WorktreeMcpService.land")(
    function* (callerScope, input) {
      yield* requireCapability(callerScope);
      const scope = yield* requireThreadScope(callerScope);
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.suspend(() => {
          if (landThreadsInFlight.has(scope.thread.threadId)) {
            return Effect.fail(
              failure(
                "land_in_progress",
                `A worktree land is already in progress for thread '${scope.thread.threadId}'.`,
              ),
            );
          }
          if (handoffThreadsInFlight.has(scope.thread.threadId)) {
            return Effect.fail(
              failure(
                "handoff_in_progress",
                `A worktree handoff is already in progress for thread '${scope.thread.threadId}'.`,
              ),
            );
          }
          landThreadsInFlight.add(scope.thread.threadId);
          return restore(performLand(scope, input)).pipe(
            Effect.ensuring(Effect.sync(() => landThreadsInFlight.delete(scope.thread.threadId))),
          );
        }),
      );
    },
  );

  const listRefs: WorktreeMcpService["Service"]["listRefs"] = Effect.fn(
    "WorktreeMcpService.listRefs",
  )(function* ({ worktreePath, workspaceRoot, ...refs }) {
    // Storage cleanup removes a worktree but keeps its path on the thread.
    const cwd =
      worktreePath !== null && (yield* fileSystem.exists(worktreePath))
        ? worktreePath
        : workspaceRoot;
    return yield* gitWorkflow.listRefs({ ...refs, cwd });
  });

  return WorktreeMcpService.of({
    handoff,
    status,
    addRepository,
    removeRepository,
    renameBranch,
    land,
    listRefs,
  });
});

export const layer: Layer.Layer<
  WorktreeMcpService,
  never,
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | Path.Path
  | ThreadManagementService.ThreadManagementService
  | ProjectService.ProjectService
  | ServerSettings.ServerSettingsService
  | GitWorkflowService.GitWorkflowService
  | ProjectSetupScriptRunner.ProjectSetupScriptRunner
  | VcsStatusBroadcaster.VcsStatusBroadcaster
  | TaskFolders.TaskFolders
> = Layer.effect(WorktreeMcpService, make);
