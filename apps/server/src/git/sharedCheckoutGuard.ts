import {
  GitCommandError,
  type OrchestrationV2ThreadShell,
  type ProjectId,
} from "@harpia/contracts";
import { isNetworkPath, isWslSharePath, workspaceRelativeFilePath } from "@harpia/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import { projectFolders } from "../workspace/WorkspaceFolders.ts";

type CheckoutThread = Pick<
  OrchestrationV2ThreadShell,
  "id" | "title" | "projectId" | "worktreePath" | "activityRunStatus"
>;

const samePath = (left: string, right: string) => workspaceRelativeFilePath(left, right) === ".";

const isStrictlyInside = (candidate: string, parent: string) => {
  const relative = workspaceRelativeFilePath(candidate, parent);
  return relative !== null && relative !== ".";
};

/** Threads with an active run whose working directory is one of `checkoutPaths`. */
export function busyThreadsInCheckout<T extends CheckoutThread>(input: {
  readonly checkoutPaths: ReadonlyArray<string>;
  readonly projectIds: ReadonlySet<ProjectId>;
  readonly threads: ReadonlyArray<T>;
}): ReadonlyArray<T> {
  return input.threads.filter((thread) => {
    if ((thread.activityRunStatus ?? null) === null) return false;
    const { worktreePath } = thread;
    return worktreePath === null
      ? input.projectIds.has(thread.projectId)
      : input.checkoutPaths.some((checkoutPath) => samePath(worktreePath, checkoutPath));
  });
}

function describeBusyCheckout(titles: ReadonlyArray<string>): string {
  const quoted = titles.map((title) => `'${title}'`);
  const names =
    quoted.length <= 2
      ? quoted.join(" and ")
      : `${quoted.slice(0, 2).join(", ")} and ${quoted.length - 2} more`;
  return `${names} ${quoted.length === 1 ? "is" : "are"} still working in this checkout. Wait for ${quoted.length === 1 ? "it" : "them"} to finish, or use a worktree for a separate branch.`;
}

/** Switching a shared checkout's ref moves every thread working in it, mid-turn included. */
export const assertCheckoutIdle = Effect.fn("sharedCheckoutGuard.assertCheckoutIdle")(function* (
  operation: string,
  cwd: string,
) {
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const projectService = yield* ProjectService.ProjectService;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const expandWithRealPath = (value: string) =>
    fileSystem._tag === "None" || isWslSharePath(value) || isNetworkPath(value)
      ? Effect.succeed([value])
      : fileSystem.value.realPath(value).pipe(
          Effect.map((real) => (samePath(real, value) ? [value] : [value, real])),
          Effect.orElseSucceed(() => [value]),
        );
  // `git checkout` from a subdirectory moves the whole checkout; records may hold either spelling.
  const root = yield* gitWorkflow.repositoryRoot(cwd).pipe(Effect.orElseSucceed(() => null));
  const rawCheckoutPaths = [...new Set([cwd, ...(root === null ? [] : [root])])];
  const checkoutPaths = [
    ...new Set((yield* Effect.forEach(rawCheckoutPaths, expandWithRealPath)).flat()),
  ];
  // A thread in a task folder records its project folder, which sits beside or above each checkout.
  const taskProjectPaths = yield* Effect.forEach(
    checkoutPaths,
    (checkoutPath) =>
      taskFolders.find(checkoutPath).pipe(
        Effect.map((taskFolder) => (taskFolder === null ? [] : [taskFolder.projectPath])),
        Effect.orElseSucceed(() => []),
      ),
    { concurrency: "unbounded" },
  );
  const threadPaths = [
    ...new Set(
      (yield* Effect.forEach(
        [...new Set([...checkoutPaths, ...taskProjectPaths.flat()])],
        expandWithRealPath,
      )).flat(),
    ),
  ];
  const matchesCheckout = (folderPath: string) =>
    checkoutPaths.some((checkoutPath) => samePath(folderPath, checkoutPath));
  const projects = yield* projectService.snapshot.pipe(
    Effect.map((snapshot) => snapshot.projects),
    Effect.orElseSucceed(() => []),
  );
  const expandedRoots = root === null ? [] : yield* expandWithRealPath(root);
  const matchedProjectIds = yield* Effect.forEach(
    projects,
    // Untraced: runs once per project inside assertCheckoutIdle's span.
    Effect.fnUntraced(function* ({ id, workspaceRoot, trackedFolders = [] }) {
      const rawPaths = [workspaceRoot, ...trackedFolders.map(({ path }) => path)];
      const paths = [...new Set((yield* Effect.forEach(rawPaths, expandWithRealPath)).flat())];
      if (paths.some(matchesCheckout)) return [id];
      if (expandedRoots.length === 0) return [];
      const expandedWorkspaceRoots = yield* expandWithRealPath(workspaceRoot);
      if (
        expandedWorkspaceRoots.some((wsRoot) =>
          expandedRoots.some((expandedRoot) => isStrictlyInside(expandedRoot, wsRoot)),
        )
      ) {
        // Snapshot trackedFolders sync asynchronously; check disk for freshly cloned child repos.
        const liveFolders = yield* projectFolders({ workspaceRoot, trackedFolders });
        const livePaths = (yield* Effect.forEach(
          liveFolders.map(({ path }) => path),
          expandWithRealPath,
        )).flat();
        if (livePaths.some(matchesCheckout)) return [id];
      }
      // A project folder inside the checkout shares it unless it is its own nested repository.
      for (const folderPath of paths) {
        if (!expandedRoots.some((expandedRoot) => isStrictlyInside(folderPath, expandedRoot)))
          continue;
        const projectRoot = yield* gitWorkflow
          .repositoryRoot(folderPath)
          .pipe(Effect.orElseSucceed(() => null));
        if (projectRoot === null) continue;
        const expandedProjectRoots = yield* expandWithRealPath(projectRoot);
        if (
          expandedProjectRoots.some((expandedProjectRoot) =>
            expandedRoots.some((expandedRoot) => samePath(expandedProjectRoot, expandedRoot)),
          )
        ) {
          return [id];
        }
      }
      return [];
    }),
    { concurrency: "unbounded" },
  );
  const projectIds = new Set(matchedProjectIds.flat());
  // Also resolve symlinked worktree bindings via TaskFolders.worktreeThreadIds when available.
  const worktreeMatchedThreadIds =
    typeof taskFolders.worktreeThreadIds === "function"
      ? [
          ...new Set(
            (yield* Effect.forEach(
              threadPaths,
              (worktreePath) =>
                taskFolders.worktreeThreadIds(worktreePath).pipe(Effect.orElseSucceed(() => [])),
              { concurrency: "unbounded" },
            )).flat(),
          ),
        ]
      : [];
  // Archiving does not stop a run, so archived threads can still be working. Each lookup fails
  // open on its own, so one failure keeps what the others found.
  const snapshots = yield* Effect.forEach(
    [
      ...threadPaths.map((worktreePath) => threadManagement.getShellSnapshot({ worktreePath })),
      ...[...projectIds].map((projectId) => threadManagement.getShellSnapshot({ projectId })),
      ...(worktreeMatchedThreadIds.length > 0
        ? [threadManagement.getShellSnapshot({ threadIds: worktreeMatchedThreadIds })]
        : []),
    ],
    (snapshot) => snapshot.pipe(Effect.orElseSucceed(() => ({ threads: [], archivedThreads: [] }))),
    { concurrency: "unbounded" },
  );
  const rawThreads = snapshots.flatMap((snapshot) => [
    ...snapshot.threads,
    ...snapshot.archivedThreads,
  ]);
  const resolvedWorktreePaths = new Map<string, ReadonlyArray<string>>();
  for (const thread of rawThreads) {
    if (
      thread.worktreePath !== null &&
      (thread.activityRunStatus ?? null) !== null &&
      !resolvedWorktreePaths.has(thread.worktreePath)
    ) {
      resolvedWorktreePaths.set(
        thread.worktreePath,
        yield* expandWithRealPath(thread.worktreePath),
      );
    }
  }
  const busy = rawThreads.filter((thread) => {
    if ((thread.activityRunStatus ?? null) === null) return false;
    const { worktreePath } = thread;
    if (worktreePath === null) return projectIds.has(thread.projectId);
    const spellings = resolvedWorktreePaths.get(worktreePath) ?? [worktreePath];
    return spellings.some((spelling) =>
      threadPaths.some((checkoutPath) => samePath(spelling, checkoutPath)),
    );
  });
  const titles = [...new Map(busy.map((thread) => [thread.id, thread.title])).values()];
  if (titles.length === 0) return;
  return yield* new GitCommandError({
    operation,
    command: "git checkout",
    cwd,
    reason: "checkout_busy",
    detail: describeBusyCheckout(titles),
  });
});
