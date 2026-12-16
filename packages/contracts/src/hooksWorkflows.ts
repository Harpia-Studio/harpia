import * as Schema from "effect/Schema";

export const HookHarness = Schema.Literals(["antigravity", "claude"]);
export type HookHarness = typeof HookHarness.Type;

export const HookOrigin = Schema.Literals(["system", "user"]);
export type HookOrigin = typeof HookOrigin.Type;

export const HookSystemSource = Schema.Literals(["orca", "harpia", "ai-memory"]);
export type HookSystemSource = typeof HookSystemSource.Type;

export const HookEntryFormat = Schema.Literals(["matcher_wrapper", "direct_command"]);
export type HookEntryFormat = typeof HookEntryFormat.Type;

export const HookCommandEntry = Schema.Struct({
  id: Schema.String,
  harness: HookHarness,
  groupName: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  event: Schema.String,
  format: HookEntryFormat,
  matcher: Schema.NullOr(Schema.String),
  command: Schema.String,
  args: Schema.Array(Schema.String),
  timeout: Schema.NullOr(Schema.Number),
  onFailure: Schema.NullOr(Schema.String),
  conditionIf: Schema.NullOr(Schema.String),
  entryIndex: Schema.Number,
  subHookIndex: Schema.NullOr(Schema.Number),
  origin: HookOrigin,
  systemSource: Schema.NullOr(HookSystemSource),
});
export type HookCommandEntry = typeof HookCommandEntry.Type;

export const AntigravityHookGroupSummary = Schema.Struct({
  name: Schema.String,
  enabled: Schema.Boolean,
  origin: HookOrigin,
  systemSource: Schema.NullOr(HookSystemSource),
  eventCount: Schema.Number,
  hookCount: Schema.Number,
  events: Schema.Array(Schema.String),
});
export type AntigravityHookGroupSummary = typeof AntigravityHookGroupSummary.Type;

export const HarnessHooksSummary = Schema.Struct({
  harness: HookHarness,
  path: Schema.String,
  exists: Schema.Boolean,
  revision: Schema.String,
  parseError: Schema.NullOr(Schema.String),
  hookCount: Schema.Number,
});
export type HarnessHooksSummary = typeof HarnessHooksSummary.Type;

export const AgentWorkflowSummary = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  sizeBytes: Schema.Number,
  updatedAt: Schema.String,
  description: Schema.NullOr(Schema.String),
});
export type AgentWorkflowSummary = typeof AgentWorkflowSummary.Type;

export const AgentWorkflowDocument = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  sizeBytes: Schema.Number,
  updatedAt: Schema.String,
  content: Schema.String,
});
export type AgentWorkflowDocument = typeof AgentWorkflowDocument.Type;

export const HooksWorkflowsSnapshot = Schema.Struct({
  antigravity: HarnessHooksSummary,
  claude: HarnessHooksSummary,
  antigravityGroups: Schema.Array(AntigravityHookGroupSummary),
  hooks: Schema.Array(HookCommandEntry),
  workflowsDir: Schema.String,
  workflows: Schema.Array(AgentWorkflowSummary),
});
export type HooksWorkflowsSnapshot = typeof HooksWorkflowsSnapshot.Type;

export const HooksWorkflowsGetSnapshotInput = Schema.Struct({});
export type HooksWorkflowsGetSnapshotInput = typeof HooksWorkflowsGetSnapshotInput.Type;

export const HooksWorkflowsUpsertHookInput = Schema.Struct({
  harness: HookHarness,
  mode: Schema.Literals(["create", "update"]),
  groupName: Schema.optionalKey(Schema.String),
  event: Schema.String,
  format: Schema.optionalKey(HookEntryFormat),
  matcher: Schema.optionalKey(Schema.NullOr(Schema.String)),
  command: Schema.String,
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  timeout: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  onFailure: Schema.optionalKey(Schema.NullOr(Schema.String)),
  conditionIf: Schema.optionalKey(Schema.NullOr(Schema.String)),
  entryIndex: Schema.optionalKey(Schema.Number),
  subHookIndex: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  expectedRevision: Schema.optionalKey(Schema.String),
  confirmSystem: Schema.optionalKey(Schema.Boolean),
});
export type HooksWorkflowsUpsertHookInput = typeof HooksWorkflowsUpsertHookInput.Type;

export const HooksWorkflowsDeleteHookInput = Schema.Struct({
  harness: HookHarness,
  groupName: Schema.optionalKey(Schema.String),
  event: Schema.optionalKey(Schema.String),
  entryIndex: Schema.optionalKey(Schema.Number),
  subHookIndex: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  deleteWholeGroup: Schema.optionalKey(Schema.Boolean),
  expectedRevision: Schema.optionalKey(Schema.String),
  confirmSystem: Schema.optionalKey(Schema.Boolean),
});
export type HooksWorkflowsDeleteHookInput = typeof HooksWorkflowsDeleteHookInput.Type;

export const HooksWorkflowsToggleAntigravityGroupInput = Schema.Struct({
  groupName: Schema.String,
  enabled: Schema.Boolean,
  expectedRevision: Schema.optionalKey(Schema.String),
  confirmSystem: Schema.optionalKey(Schema.Boolean),
});
export type HooksWorkflowsToggleAntigravityGroupInput =
  typeof HooksWorkflowsToggleAntigravityGroupInput.Type;

export const HooksWorkflowsReadWorkflowInput = Schema.Struct({
  name: Schema.String,
});
export type HooksWorkflowsReadWorkflowInput = typeof HooksWorkflowsReadWorkflowInput.Type;

export const HooksWorkflowsSaveWorkflowInput = Schema.Struct({
  name: Schema.String,
  content: Schema.String,
});
export type HooksWorkflowsSaveWorkflowInput = typeof HooksWorkflowsSaveWorkflowInput.Type;

export const HooksWorkflowsDeleteWorkflowInput = Schema.Struct({
  name: Schema.String,
});
export type HooksWorkflowsDeleteWorkflowInput = typeof HooksWorkflowsDeleteWorkflowInput.Type;

export const HooksWorkflowsErrorCode = Schema.Literals([
  "invalid_request",
  "conflict",
  "not_found",
  "system_hook_protected",
  "storage_error",
]);
export type HooksWorkflowsErrorCode = typeof HooksWorkflowsErrorCode.Type;

export class HooksWorkflowsError extends Schema.TaggedError<HooksWorkflowsError>()(
  "HooksWorkflowsError",
  {
    code: HooksWorkflowsErrorCode,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export const isHooksWorkflowsError = Schema.is(HooksWorkflowsError);
