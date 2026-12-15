import { CommandId } from "@harpia/contracts";
import { randomUuidV4 } from "@harpia/provider-core/server/randomUuid";
import * as KeyedLock from "@harpia/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { forkParked } from "../serverActivation.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export const makeReconcile = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const git = yield* GitWorkflowService.GitWorkflowService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const fs = yield* FileSystem.FileSystem;
  const taskFolders = yield* Effect.serviceOption(TaskFolders.TaskFolders);
  return Effect.fn("WorktreeBranchSync.reconcile")(function* (input: {
    readonly cwd: string;
    readonly refName: string | null;
  }) {
    if (input.refName === null) return;
    const targetCwds = new Set<string>([input.cwd]);
    if (taskFolders._tag === "Some") {
      const taskFolder = yield* taskFolders.value
        .find(input.cwd)
        .pipe(Effect.orElseSucceed(() => null));
      if (taskFolder !== null && !taskFolder.projectIsWorktree) {
        const primaryRepoPath = taskFolder.repositories[0]?.worktreePath;
        if (primaryRepoPath !== undefined) {
          const primaryRealPath =
            primaryRepoPath === input.cwd
              ? primaryRepoPath
              : yield* fs.realPath(primaryRepoPath).pipe(Effect.orElseSucceed(() => null));
          if (primaryRealPath === input.cwd) {
            targetCwds.add(taskFolder.projectPath);
            const projectRealPath = yield* fs
              .realPath(taskFolder.projectPath)
              .pipe(Effect.orElseSucceed(() => null));
            if (projectRealPath !== null) targetCwds.add(projectRealPath);
          }
        }
      }
    }
    const paths = yield* projections.getThreadWorktreePaths({ includeArchived: true });
    const matchingPaths = new Set<string>();
    for (const worktreePath of new Set(paths.map((thread) => thread.worktreePath))) {
      if (targetCwds.has(worktreePath)) {
        matchingPaths.add(worktreePath);
        continue;
      }
      const realPath = yield* fs.realPath(worktreePath).pipe(Effect.orElseSucceed(() => null));
      if (realPath !== null && targetCwds.has(realPath)) matchingPaths.add(worktreePath);
    }
    const matchingThreads = new Map(
      paths
        .filter((thread) => matchingPaths.has(thread.worktreePath))
        .map((thread) => [thread.threadId, thread.worktreePath]),
    );
    if (matchingThreads.size === 0) return;
    const snapshot = yield* threads.getShellSnapshot({ threadIds: [...matchingThreads.keys()] });
    const sharing = [...snapshot.threads, ...snapshot.archivedThreads].filter(
      (thread) =>
        thread.worktreePath === matchingThreads.get(thread.id) && thread.branch !== input.refName,
    );
    if (sharing.length === 0) return;
    // Status events may queue behind a generated rename or another checkout.
    if ((yield* git.currentBranch(input.cwd)) !== input.refName) return;
    for (const thread of sharing) {
      yield* threads
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(yield* randomUuidV4),
          threadId: thread.id,
          branch: input.refName,
          expectedBranch: thread.branch,
          expectedWorktreePath: thread.worktreePath,
        })
        .pipe(
          Effect.catchTags({
            OrchestratorDispatchError: (cause) =>
              Effect.logWarning("Worktree branch update was rejected", {
                threadId: thread.id,
                cause,
              }),
          }),
        );
    }
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const reconcile = yield* makeReconcile;
    // Each update waits on its thread's lock, so a busy thread delays only its own worktree.
    const worktrees = yield* KeyedLock.makeRunner<string>();
    yield* forkParked(
      Stream.runForEach(broadcaster.streamBranchChanges, (input) =>
        worktrees.run(
          input.cwd,
          reconcile(input).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to reconcile worktree branch", { cwd: input.cwd, cause }),
            ),
          ),
        ),
      ),
    );
  }),
);
