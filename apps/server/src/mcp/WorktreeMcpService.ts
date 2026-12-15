import {
  CommandId,
  type GitCommandError,
  type TaskFolder,
  type TaskFolderError,
  MessageId,
  type ProjectId,
  WorktreeMcpFailure,
  type WorktreeMcpAddRepositoryInput,
  type WorktreeMcpAddRepositoryResult,
  type WorktreeMcpAvailableRepositoryInfo,
  type WorktreeMcpContinuationStatus,
  type WorktreeMcpHandoffInput,
  type WorktreeMcpHandoffResult,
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
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import type { McpInvocationScope, McpThreadInvocationScope } from "./McpInvocationContext.ts";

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
  // The administrator's limit, fixed for the server's life as it is where turns start.
  const maxRuntimeMode = serverSettings.managedPolicy?.limits?.maxRuntimeMode;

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

  // Serialize handoffs per thread to avoid creating two worktrees and orphaning one.
  const handoffThreadsInFlight = new Set<string>();

  const requireThreadScope = (scope: McpInvocationScope) =>
    scope.thread === undefined
      ? Effect.fail(
          failure(
            "thread_credential_required",
            "Worktree handoff and status act as the calling T3 thread, so they need an agent running inside Harpia.",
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
