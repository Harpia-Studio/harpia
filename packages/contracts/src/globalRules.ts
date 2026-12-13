import * as Schema from "effect/Schema";

export const GlobalRulesTargetId = Schema.Literals([
  "claude",
  "codex",
  "cursor",
  "antigravity",
  "opencode",
  "kiro",
  "pi",
]);
export type GlobalRulesTargetId = typeof GlobalRulesTargetId.Type;

export const GlobalRulesTargetStatus = Schema.Literals([
  "synced",
  "out_of_sync",
  "conflict",
  "symlink",
  "foreign_symlink",
  "missing",
]);
export type GlobalRulesTargetStatus = typeof GlobalRulesTargetStatus.Type;

export const GlobalRulesTargetState = Schema.Struct({
  id: GlobalRulesTargetId,
  label: Schema.String,
  path: Schema.String,
  enabled: Schema.Boolean,
  status: GlobalRulesTargetStatus,
  hasBackup: Schema.Boolean,
  lastSyncedAt: Schema.NullOr(Schema.String),
  lastSyncedHash: Schema.NullOr(Schema.String),
  currentHash: Schema.NullOr(Schema.String),
});
export type GlobalRulesTargetState = typeof GlobalRulesTargetState.Type;

export const GlobalRulesSnapshot = Schema.Struct({
  sourcePath: Schema.String,
  sourceExists: Schema.Boolean,
  content: Schema.String,
  sourceHash: Schema.String,
  autoSyncOnSave: Schema.Boolean,
  targets: Schema.Array(GlobalRulesTargetState),
});
export type GlobalRulesSnapshot = typeof GlobalRulesSnapshot.Type;

export const GlobalRulesSaveContentInput = Schema.Struct({
  content: Schema.String,
  syncTargets: Schema.optionalKey(Schema.Boolean),
  force: Schema.optionalKey(Schema.Boolean),
});
export type GlobalRulesSaveContentInput = typeof GlobalRulesSaveContentInput.Type;

export const GlobalRulesSyncTargetsInput = Schema.Struct({
  targetIds: Schema.optionalKey(Schema.Array(GlobalRulesTargetId)),
  force: Schema.optionalKey(Schema.Boolean),
});
export type GlobalRulesSyncTargetsInput = typeof GlobalRulesSyncTargetsInput.Type;

export const GlobalRulesUpdatePreferencesInput = Schema.Struct({
  autoSyncOnSave: Schema.optionalKey(Schema.Boolean),
  targetId: Schema.optionalKey(GlobalRulesTargetId),
  enabled: Schema.optionalKey(Schema.Boolean),
});
export type GlobalRulesUpdatePreferencesInput = typeof GlobalRulesUpdatePreferencesInput.Type;

export const GlobalRulesRestoreBackupInput = Schema.Struct({
  targetId: GlobalRulesTargetId,
});
export type GlobalRulesRestoreBackupInput = typeof GlobalRulesRestoreBackupInput.Type;

export const GlobalRulesErrorCode = Schema.Literals([
  "invalid_request",
  "conflict",
  "not_found",
  "storage_error",
]);
export type GlobalRulesErrorCode = typeof GlobalRulesErrorCode.Type;

export class GlobalRulesError extends Schema.TaggedError<GlobalRulesError>()("GlobalRulesError", {
  code: GlobalRulesErrorCode,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}
