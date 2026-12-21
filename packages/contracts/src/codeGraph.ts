import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const CodeGraphWorktreeMode = Schema.Literals(["base_repo", "isolated"]);
export type CodeGraphWorktreeMode = typeof CodeGraphWorktreeMode.Type;

export const CodeGraphMaxConcurrentIndexJobs = Schema.Union([Schema.Literal(1), Schema.Literal(2)]);
export type CodeGraphMaxConcurrentIndexJobs = typeof CodeGraphMaxConcurrentIndexJobs.Type;

export const CodeGraphConfig = Schema.Struct({
  enabled: Schema.Boolean,
  binaryPath: Schema.NullOr(Schema.String),
  parseWorkers: PositiveInt,
  noParallelResolve: Schema.Boolean,
  maxConcurrentIndexJobs: CodeGraphMaxConcurrentIndexJobs,
  worktreeMode: CodeGraphWorktreeMode,
});
export type CodeGraphConfig = typeof CodeGraphConfig.Type;

export const CodeGraphBinarySource = Schema.Literals(["managed", "custom", "path", "missing"]);
export type CodeGraphBinarySource = typeof CodeGraphBinarySource.Type;

export const CodeGraphBinaryStatus = Schema.Struct({
  installed: Schema.Boolean,
  version: Schema.NullOr(Schema.String),
  resolvedPath: Schema.NullOr(Schema.String),
  managedPath: Schema.String,
  source: CodeGraphBinarySource,
  error: Schema.NullOr(Schema.String),
  platformSupported: Schema.optionalKey(Schema.Boolean),
  platformUnsupportedReason: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type CodeGraphBinaryStatus = typeof CodeGraphBinaryStatus.Type;

export const CodeGraphRepoIndexState = Schema.Literals([
  "unindexed",
  "queued",
  "indexing",
  "ready",
  "error",
  "skipped_non_git",
]);
export type CodeGraphRepoIndexState = typeof CodeGraphRepoIndexState.Type;

export const CodeGraphRepoIndexEntry = Schema.Struct({
  canonicalPath: Schema.String,
  relativeLabel: Schema.String,
  state: CodeGraphRepoIndexState,
  dbBytes: NonNegativeInt,
  nodeCount: Schema.NullOr(NonNegativeInt),
  edgeCount: Schema.NullOr(NonNegativeInt),
  lastIndexedAt: Schema.NullOr(IsoDateTime),
  lastError: Schema.NullOr(Schema.String),
  isWorktree: Schema.Boolean,
  baseRepoPath: Schema.NullOr(Schema.String),
});
export type CodeGraphRepoIndexEntry = typeof CodeGraphRepoIndexEntry.Type;

export const CodeGraphProjectSummary = Schema.Struct({
  projectId: Schema.String,
  projectName: Schema.String,
  workspaceRoot: Schema.String,
  isMultiRoot: Schema.Boolean,
  repos: Schema.Array(CodeGraphRepoIndexEntry),
  indexedCount: NonNegativeInt,
  totalGitRepoCount: NonNegativeInt,
  skippedNonGitCount: NonNegativeInt,
  totalDbBytes: NonNegativeInt,
});
export type CodeGraphProjectSummary = typeof CodeGraphProjectSummary.Type;

export const CodeGraphStatusPhase = Schema.Literals([
  "idle",
  "installing",
  "indexing",
  "syncing",
  "error",
]);
export type CodeGraphStatusPhase = typeof CodeGraphStatusPhase.Type;

export const CodeGraphStatusEvent = Schema.Struct({
  phase: CodeGraphStatusPhase,
  activeRepoPath: Schema.NullOr(Schema.String),
  queueLength: NonNegativeInt,
  queuedRepoPaths: Schema.Array(Schema.String),
  indexedRepoCount: NonNegativeInt,
  lastError: Schema.NullOr(Schema.String),
  updatedAt: IsoDateTime,
});
export type CodeGraphStatusEvent = typeof CodeGraphStatusEvent.Type;

export const CodeGraphSnapshot = Schema.Struct({
  config: CodeGraphConfig,
  binary: CodeGraphBinaryStatus,
  status: CodeGraphStatusEvent,
  projects: Schema.Array(CodeGraphProjectSummary),
});
export type CodeGraphSnapshot = typeof CodeGraphSnapshot.Type;

export const CodeGraphExploreMetadata = Schema.Struct({
  resolvedFromBaseRepo: Schema.Boolean,
  baseRepoHeadSha: Schema.NullOr(Schema.String),
  worktreeHeadSha: Schema.NullOr(Schema.String),
  headShaMismatch: Schema.Boolean,
});
export type CodeGraphExploreMetadata = typeof CodeGraphExploreMetadata.Type;

export const CodeGraphGetSnapshotInput = Schema.Struct({});
export type CodeGraphGetSnapshotInput = typeof CodeGraphGetSnapshotInput.Type;

export const CodeGraphUpdateConfigInput = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
  parseWorkers: Schema.optionalKey(PositiveInt),
  noParallelResolve: Schema.optionalKey(Schema.Boolean),
  maxConcurrentIndexJobs: Schema.optionalKey(CodeGraphMaxConcurrentIndexJobs),
  worktreeMode: Schema.optionalKey(CodeGraphWorktreeMode),
});
export type CodeGraphUpdateConfigInput = typeof CodeGraphUpdateConfigInput.Type;

export const CodeGraphCheckStatusInput = Schema.Struct({
  projectId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type CodeGraphCheckStatusInput = typeof CodeGraphCheckStatusInput.Type;

export const CodeGraphInstallBinaryInput = Schema.Struct({
  force: Schema.optionalKey(Schema.Boolean),
});
export type CodeGraphInstallBinaryInput = typeof CodeGraphInstallBinaryInput.Type;

export const CodeGraphIndexInput = Schema.Struct({
  projectId: Schema.optionalKey(TrimmedNonEmptyString),
  repoPath: Schema.optionalKey(TrimmedNonEmptyString),
  force: Schema.optionalKey(Schema.Boolean),
});
export type CodeGraphIndexInput = typeof CodeGraphIndexInput.Type;

export const CodeGraphSyncInput = Schema.Struct({
  projectId: Schema.optionalKey(TrimmedNonEmptyString),
  repoPath: Schema.optionalKey(TrimmedNonEmptyString),
});
export type CodeGraphSyncInput = typeof CodeGraphSyncInput.Type;

export const CodeGraphActionResult = Schema.Struct({
  queuedRepoPaths: Schema.Array(Schema.String),
  skippedRepoPaths: Schema.Array(Schema.String),
  snapshot: CodeGraphSnapshot,
});
export type CodeGraphActionResult = typeof CodeGraphActionResult.Type;

export const CodeGraphCancelQueueInput = Schema.Struct({
  repoPath: Schema.optionalKey(TrimmedNonEmptyString),
});
export type CodeGraphCancelQueueInput = typeof CodeGraphCancelQueueInput.Type;

export const CodeGraphCancelQueueResult = Schema.Struct({
  cancelledCount: NonNegativeInt,
  snapshot: CodeGraphSnapshot,
});
export type CodeGraphCancelQueueResult = typeof CodeGraphCancelQueueResult.Type;

export const CodeGraphRemoveIndexInput = Schema.Struct({
  projectId: Schema.optionalKey(TrimmedNonEmptyString),
  repoPath: Schema.optionalKey(TrimmedNonEmptyString),
});
export type CodeGraphRemoveIndexInput = typeof CodeGraphRemoveIndexInput.Type;

export const CodeGraphRemoveIndexResult = Schema.Struct({
  removedRepoPaths: Schema.Array(Schema.String),
  snapshot: CodeGraphSnapshot,
});
export type CodeGraphRemoveIndexResult = typeof CodeGraphRemoveIndexResult.Type;

export const CodeGraphSubscribeStatusInput = Schema.Struct({});
export type CodeGraphSubscribeStatusInput = typeof CodeGraphSubscribeStatusInput.Type;

export const CodeGraphErrorCode = Schema.Literals([
  "disabled",
  "invalid_request",
  "binary_missing",
  "not_indexed",
  "timeout",
  "output_truncated",
  "process_failed",
  "path_outside_workspace",
  "install_failed",
  "cancelled",
  "storage_error",
]);
export type CodeGraphErrorCode = typeof CodeGraphErrorCode.Type;

export class CodeGraphError extends Schema.TaggedError<CodeGraphError>()("CodeGraphError", {
  code: CodeGraphErrorCode,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}
