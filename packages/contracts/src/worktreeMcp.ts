import * as Schema from "effect/Schema";

import { GitRefName, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Uses the managed worktree folder; handoff detaches the provider, ending this turn and resuming there next run. */
export const WorktreeMcpHandoffInput = Schema.Struct({
  branch: GitRefName,
  baseRef: Schema.optional(
    GitRefName.annotate({
      description: "Default: checked-out branch.",
    }),
  ),
  startFromOrigin: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "True: fetch, start from the remote ref; check `startedFromOrigin`. Default: server setting.",
    }),
  ),
  runSetupScript: Schema.optional(
    Schema.Boolean.annotate({
      description: "Default true.",
    }),
  ),
  repositories: Schema.optional(
    Schema.Array(TrimmedNonEmptyString).annotate({
      description:
        "For multi-repository projects, repository names or paths to check out on this branch. Pass [] to start an empty multi-repo folder and add repos later. Omitted: project defaults.",
    }),
  ),
  continuationPrompt: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(120_000)).annotate({
      description: "Work to resume in the worktree next turn. Omitted: thread waits.",
    }),
  ),
});
export type WorktreeMcpHandoffInput = typeof WorktreeMcpHandoffInput.Type;

export const WorktreeMcpSetupScriptStatus = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("started"),
    scriptName: TrimmedNonEmptyString,
    terminalId: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    status: Schema.Literal("no-script"),
  }),
  Schema.Struct({
    status: Schema.Literal("skipped"),
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    detail: Schema.String,
  }),
]);
export type WorktreeMcpSetupScriptStatus = typeof WorktreeMcpSetupScriptStatus.Type;

export const WorktreeMcpContinuationStatus = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("scheduled"),
    delivery: Schema.Literals(["started", "queued", "steered", "restarted"]),
  }),
  Schema.Struct({
    status: Schema.Literal("skipped"),
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    detail: Schema.String,
  }),
]);
export type WorktreeMcpContinuationStatus = typeof WorktreeMcpContinuationStatus.Type;

export const WorktreeMcpHandoffResult = Schema.Struct({
  worktreePath: TrimmedNonEmptyString,
  branch: GitRefName,
  baseRef: GitRefName,
  startedFromOrigin: Schema.Boolean,
  setupScript: WorktreeMcpSetupScriptStatus,
  continuation: WorktreeMcpContinuationStatus,
  note: Schema.String,
});
export type WorktreeMcpHandoffResult = typeof WorktreeMcpHandoffResult.Type;

export const WorktreeMcpRepositoryInfo = Schema.Struct({
  name: TrimmedNonEmptyString,
  repositoryPath: TrimmedNonEmptyString,
  worktreePath: TrimmedNonEmptyString,
  hasUncommittedChanges: Schema.optional(Schema.Boolean),
  unmergedCommitCount: Schema.optional(Schema.Number),
});
export type WorktreeMcpRepositoryInfo = typeof WorktreeMcpRepositoryInfo.Type;

export const WorktreeMcpAvailableRepositoryInfo = Schema.Struct({
  name: TrimmedNonEmptyString,
  repositoryPath: TrimmedNonEmptyString,
  defaultSelected: Schema.optional(Schema.Boolean),
});
export type WorktreeMcpAvailableRepositoryInfo = typeof WorktreeMcpAvailableRepositoryInfo.Type;

export const WorktreeMcpStatusResult = Schema.Struct({
  attached: Schema.Boolean,
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  branch: Schema.NullOr(GitRefName),
  projectWorkspaceRoot: TrimmedNonEmptyString,
  defaultStartFromOrigin: Schema.Boolean.annotate({
    description: "`startFromOrigin` default for `harpia_worktree_handoff`.",
  }),
  repositories: Schema.optional(
    Schema.Array(WorktreeMcpRepositoryInfo).annotate({
      description: "Active repository worktrees attached to this thread's task folder.",
    }),
  ),
  availableRepositories: Schema.optional(
    Schema.Array(WorktreeMcpAvailableRepositoryInfo).annotate({
      description:
        "Tracked Git repositories in this project that can be passed to `harpia_worktree_handoff` or `harpia_worktree_add_repo`.",
    }),
  ),
});
export type WorktreeMcpStatusResult = typeof WorktreeMcpStatusResult.Type;

export const WorktreeMcpAddRepositoryInput = Schema.Struct({
  repository: TrimmedNonEmptyString.annotate({
    description:
      "Repository name, relative path, or absolute path from the project's tracked repos.",
  }),
  startFromOrigin: Schema.optional(
    Schema.Boolean.annotate({
      description: "Default: project setting.",
    }),
  ),
});
export type WorktreeMcpAddRepositoryInput = typeof WorktreeMcpAddRepositoryInput.Type;

export const WorktreeMcpAddRepositoryResult = Schema.Struct({
  worktreePath: TrimmedNonEmptyString,
  repository: WorktreeMcpRepositoryInfo,
  repositories: Schema.Array(WorktreeMcpRepositoryInfo),
});
export type WorktreeMcpAddRepositoryResult = typeof WorktreeMcpAddRepositoryResult.Type;

export const WorktreeMcpRemoveRepositoryInput = Schema.Struct({
  repository: TrimmedNonEmptyString.annotate({
    description:
      "Repository name, repository path, or worktree path currently in this thread's task folder.",
  }),
  force: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Discard uncommitted working-tree edits when there are no unmerged commits. Commits not merged into the default branch are always protected and cannot be removed by agents. Default false.",
    }),
  ),
});
export type WorktreeMcpRemoveRepositoryInput = typeof WorktreeMcpRemoveRepositoryInput.Type;

export const WorktreeMcpRemoveRepositoryResult = Schema.Struct({
  removedRepositoryPath: TrimmedNonEmptyString,
  repositories: Schema.Array(WorktreeMcpRepositoryInfo),
});
export type WorktreeMcpRemoveRepositoryResult = typeof WorktreeMcpRemoveRepositoryResult.Type;

export const WorktreeMcpRenameBranchInput = Schema.Struct({
  newBranch: GitRefName.annotate({
    description: "New branch name to apply atomically across the thread's worktree(s).",
  }),
  exactName: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Fail instead of appending a numeric suffix when a repository already has `newBranch`. Default false.",
    }),
  ),
});
export type WorktreeMcpRenameBranchInput = typeof WorktreeMcpRenameBranchInput.Type;

export const WorktreeMcpRenameBranchResult = Schema.Struct({
  oldBranch: GitRefName,
  branch: GitRefName,
  repositories: Schema.optional(Schema.Array(WorktreeMcpRepositoryInfo)),
});
export type WorktreeMcpRenameBranchResult = typeof WorktreeMcpRenameBranchResult.Type;

export const WorktreeMcpLandStrategy = Schema.Literals(["ff-only", "merge", "squash"]);
export type WorktreeMcpLandStrategy = typeof WorktreeMcpLandStrategy.Type;

export const WorktreeMcpLandInput = Schema.Struct({
  strategy: Schema.optional(
    WorktreeMcpLandStrategy.annotate({
      description:
        "Merge strategy into the target branch: 'merge' (default), 'ff-only', or 'squash'.",
    }),
  ),
  targetBranch: Schema.optional(
    GitRefName.annotate({
      description:
        "Target branch checked out in the primary repository root. Default: repository default branch.",
    }),
  ),
  continuationPrompt: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(120_000)).annotate({
      description:
        "Optional follow-up instruction to run right after landing. When omitted, Harpia still resumes the thread with the landing result so the agent can reply to the user.",
    }),
  ),
});
export type WorktreeMcpLandInput = typeof WorktreeMcpLandInput.Type;

export const WorktreeMcpLandRepositoryResult = Schema.Struct({
  name: TrimmedNonEmptyString,
  repositoryPath: TrimmedNonEmptyString,
  worktreePath: TrimmedNonEmptyString,
  branch: GitRefName,
  targetBranch: GitRefName,
  strategy: WorktreeMcpLandStrategy,
  preMergeHeadSha: TrimmedNonEmptyString,
  mergedCommitSha: TrimmedNonEmptyString,
  branchDeleted: Schema.Boolean,
  cleanupWarning: Schema.optional(Schema.String),
});
export type WorktreeMcpLandRepositoryResult = typeof WorktreeMcpLandRepositoryResult.Type;

export const WorktreeMcpLandResult = Schema.Struct({
  landed: Schema.Boolean,
  branch: GitRefName,
  targetBranch: GitRefName,
  strategy: WorktreeMcpLandStrategy,
  mergedCommitSha: TrimmedNonEmptyString,
  worktreeRemoved: Schema.Boolean,
  branchDeleted: Schema.Boolean,
  cleanupWarning: Schema.optional(Schema.String),
  repositories: Schema.optional(Schema.Array(WorktreeMcpLandRepositoryResult)),
  note: Schema.String,
});
export type WorktreeMcpLandResult = typeof WorktreeMcpLandResult.Type;

export const WorktreeMcpFailureCode = Schema.Literals([
  "capability_denied",
  "thread_not_found",
  "project_not_found",
  "already_in_worktree",
  "not_in_worktree",
  "handoff_in_progress",
  "land_in_progress",
  "dirty_worktree",
  "shared_worktree",
  "merge_conflict",
  "partial_land",
  "invalid_request",
  "operation_failed",
  "thread_credential_required",
]);
export type WorktreeMcpFailureCode = typeof WorktreeMcpFailureCode.Type;

export class WorktreeMcpFailure extends Schema.TaggedError<WorktreeMcpFailure>()(
  "WorktreeMcpFailure",
  {
    code: WorktreeMcpFailureCode,
    message: Schema.String,
  },
) {}
