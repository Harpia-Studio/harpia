import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { PolicyIntegrityStatus } from "./security.ts";

export const PolicyRuleId = TrimmedNonEmptyString.pipe(Schema.brand("PolicyRuleId"));
export type PolicyRuleId = typeof PolicyRuleId.Type;

export const PolicyApprovalId = TrimmedNonEmptyString.pipe(Schema.brand("PolicyApprovalId"));
export type PolicyApprovalId = typeof PolicyApprovalId.Type;

export const PolicyAuditId = TrimmedNonEmptyString.pipe(Schema.brand("PolicyAuditId"));
export type PolicyAuditId = typeof PolicyAuditId.Type;

export const PolicyScope = Schema.Literals(["global", "project"]);
export type PolicyScope = typeof PolicyScope.Type;

export const PolicyActionKind = Schema.Literals([
  "file_write",
  "shell_exec",
  "git_mutation",
  "network_access",
  "peer_delegation",
  "peer_message",
  "critical_setting",
]);
export type PolicyActionKind = typeof PolicyActionKind.Type;

export const PolicyDecision = Schema.Literals(["allow", "ask", "deny"]);
export type PolicyDecision = typeof PolicyDecision.Type;

export const PolicyActor = Schema.Literals(["user", "agent", "mcp", "cli", "peer"]);
export type PolicyActor = typeof PolicyActor.Type;

export const PolicyRule = Schema.Struct({
  id: PolicyRuleId,
  name: TrimmedNonEmptyString,
  scope: PolicyScope,
  scopeKey: Schema.NullOr(Schema.String),
  actionKind: PolicyActionKind,
  pattern: TrimmedNonEmptyString,
  decision: PolicyDecision,
  enabled: Schema.Boolean,
  priority: Schema.Int,
  reason: Schema.optionalKey(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type PolicyRule = typeof PolicyRule.Type;

export const PeerGuardConfig = Schema.Struct({
  enabled: Schema.Boolean,
  blockPrivilegeEscalation: Schema.Boolean,
  blockDestructiveGitDelegation: Schema.Boolean,
  requireApprovalForRemotePeer: Schema.Boolean,
  protectedSettingPrefixes: Schema.Array(TrimmedNonEmptyString),
});
export type PeerGuardConfig = typeof PeerGuardConfig.Type;

export const PolicyApprovalStatus = Schema.Literals(["pending", "approved", "denied", "expired"]);
export type PolicyApprovalStatus = typeof PolicyApprovalStatus.Type;

export const PolicyApprovalRequest = Schema.Struct({
  id: PolicyApprovalId,
  actionKind: PolicyActionKind,
  target: TrimmedNonEmptyString,
  detail: Schema.optionalKey(Schema.String),
  projectId: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  actor: PolicyActor,
  status: PolicyApprovalStatus,
  singleUse: Schema.Boolean,
  createdAt: Schema.String,
  expiresAt: Schema.String,
  decidedAt: Schema.NullOr(Schema.String),
  decidedBy: Schema.NullOr(Schema.String),
});
export type PolicyApprovalRequest = typeof PolicyApprovalRequest.Type;

export const PolicyAuditEntry = Schema.Struct({
  id: PolicyAuditId,
  timestamp: Schema.String,
  actor: PolicyActor,
  actionKind: PolicyActionKind,
  target: Schema.String,
  projectId: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  decision: PolicyDecision,
  matchedRuleName: Schema.NullOr(Schema.String),
  reason: Schema.String,
});
export type PolicyAuditEntry = typeof PolicyAuditEntry.Type;

export const PolicySnapshot = Schema.Struct({
  rules: Schema.Array(PolicyRule),
  peerGuard: PeerGuardConfig,
  pendingApprovals: Schema.Array(PolicyApprovalRequest),
  recentApprovals: Schema.Array(PolicyApprovalRequest),
  recentAudit: Schema.Array(PolicyAuditEntry),
  integrity: Schema.optionalKey(PolicyIntegrityStatus),
});
export type PolicySnapshot = typeof PolicySnapshot.Type;

export const PolicyUpsertRuleInput = Schema.Struct({
  id: Schema.optionalKey(PolicyRuleId),
  name: TrimmedNonEmptyString,
  scope: PolicyScope,
  scopeKey: Schema.optionalKey(Schema.NullOr(Schema.String)),
  actionKind: PolicyActionKind,
  pattern: TrimmedNonEmptyString,
  decision: PolicyDecision,
  enabled: Schema.optionalKey(Schema.Boolean),
  priority: Schema.optionalKey(Schema.Int),
  reason: Schema.optionalKey(Schema.String),
});
export type PolicyUpsertRuleInput = typeof PolicyUpsertRuleInput.Type;

export const PolicyDeleteRuleInput = Schema.Struct({
  id: PolicyRuleId,
});
export type PolicyDeleteRuleInput = typeof PolicyDeleteRuleInput.Type;

export const PolicyUpdatePeerGuardInput = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  blockPrivilegeEscalation: Schema.optionalKey(Schema.Boolean),
  blockDestructiveGitDelegation: Schema.optionalKey(Schema.Boolean),
  requireApprovalForRemotePeer: Schema.optionalKey(Schema.Boolean),
  protectedSettingPrefixes: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type PolicyUpdatePeerGuardInput = typeof PolicyUpdatePeerGuardInput.Type;

export const PolicyEvaluateActionInput = Schema.Struct({
  actionKind: PolicyActionKind,
  target: TrimmedNonEmptyString,
  detail: Schema.optionalKey(Schema.String),
  projectId: Schema.optionalKey(Schema.String),
  threadId: Schema.optionalKey(Schema.String),
  actor: Schema.optionalKey(PolicyActor),
  callerRuntimeMode: Schema.optionalKey(Schema.String),
  requestedRuntimeMode: Schema.optionalKey(Schema.String),
  isRemotePeer: Schema.optionalKey(Schema.Boolean),
  isPrimaryCheckout: Schema.optionalKey(Schema.Boolean),
  currentBranch: Schema.optionalKey(Schema.NullOr(Schema.String)),
  queueApprovalOnAsk: Schema.optionalKey(Schema.Boolean),
});
export type PolicyEvaluateActionInput = typeof PolicyEvaluateActionInput.Type;

export const PolicyEvaluationResult = Schema.Struct({
  decision: PolicyDecision,
  matchedRuleId: Schema.NullOr(Schema.String),
  matchedRuleName: Schema.NullOr(Schema.String),
  reason: Schema.String,
  approvalId: Schema.NullOr(PolicyApprovalId),
  approvedByGrant: Schema.Boolean,
});
export type PolicyEvaluationResult = typeof PolicyEvaluationResult.Type;

export const PolicyDecideApprovalInput = Schema.Struct({
  id: PolicyApprovalId,
  decision: Schema.Literals(["approved", "denied"]),
});
export type PolicyDecideApprovalInput = typeof PolicyDecideApprovalInput.Type;

export const PolicyGuardHookKind = Schema.Literals(["pre-push", "pre-commit", "post-merge"]);
export type PolicyGuardHookKind = typeof PolicyGuardHookKind.Type;

export const PolicyGuardHookEntry = Schema.Struct({
  hookPath: Schema.NullOr(Schema.String),
  installed: Schema.Boolean,
  managedByHarpia: Schema.Boolean,
  upToDate: Schema.Boolean,
});
export type PolicyGuardHookEntry = typeof PolicyGuardHookEntry.Type;

export const PolicyGuardHookRepoStatus = Schema.Struct({
  name: Schema.String,
  repoPath: Schema.String,
  hookPath: Schema.NullOr(Schema.String),
  installed: Schema.Boolean,
  managedByHarpia: Schema.Boolean,
  upToDate: Schema.Boolean,
  hooks: Schema.Record(PolicyGuardHookKind, PolicyGuardHookEntry),
});
export type PolicyGuardHookRepoStatus = typeof PolicyGuardHookRepoStatus.Type;

export const PolicyGuardHookInput = Schema.Struct({
  repoPath: TrimmedNonEmptyString,
  repoPaths: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  force: Schema.optionalKey(Schema.Boolean),
  hooks: Schema.optionalKey(Schema.Array(PolicyGuardHookKind)),
});
export type PolicyGuardHookInput = typeof PolicyGuardHookInput.Type;

export const PolicyGuardHookStatus = Schema.Struct({
  repoPath: Schema.String,
  isGitRepo: Schema.Boolean,
  isMultiRoot: Schema.optionalKey(Schema.Boolean),
  hookPath: Schema.NullOr(Schema.String),
  installed: Schema.Boolean,
  managedByHarpia: Schema.Boolean,
  upToDate: Schema.Boolean,
  hooks: Schema.optionalKey(Schema.Record(PolicyGuardHookKind, PolicyGuardHookEntry)),
  repositories: Schema.optionalKey(Schema.Array(PolicyGuardHookRepoStatus)),
});
export type PolicyGuardHookStatus = typeof PolicyGuardHookStatus.Type;

export const ProjectPolicyErrorCode = Schema.Literals([
  "invalid_request",
  "not_found",
  "storage_error",
  "hook_conflict",
  "policy_denied",
  "integrity_error",
]);
export type ProjectPolicyErrorCode = typeof ProjectPolicyErrorCode.Type;

export class ProjectPolicyError extends Schema.TaggedError<ProjectPolicyError>()(
  "ProjectPolicyError",
  {
    code: ProjectPolicyErrorCode,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}
