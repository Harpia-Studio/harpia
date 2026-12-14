import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { SecurityCryptoStatus, SecurityCryptoSuite } from "./security.ts";

export const VaultSecretId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VaultSecretId"),
);
export type VaultSecretId = typeof VaultSecretId.Type;

export const VaultApiKeyId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VaultApiKeyId"),
);
export type VaultApiKeyId = typeof VaultApiKeyId.Type;

export const VaultCliProfileId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VaultCliProfileId"),
);
export type VaultCliProfileId = typeof VaultCliProfileId.Type;

export const VaultGrantId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VaultGrantId"),
);
export type VaultGrantId = typeof VaultGrantId.Type;

export const VaultAuditEntryId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VaultAuditEntryId"),
);
export type VaultAuditEntryId = typeof VaultAuditEntryId.Type;

export const VaultScope = Schema.Literals(["global", "project", "folder"]);
export type VaultScope = typeof VaultScope.Type;

export const VaultSecretKind = Schema.Literals(["env", "api_key", "cli_credential", "sudo"]);
export type VaultSecretKind = typeof VaultSecretKind.Type;

export const VaultApprovalMode = Schema.Literals(["auto", "ask"]);
export type VaultApprovalMode = typeof VaultApprovalMode.Type;

export const VaultApiKeyAuthType = Schema.Literals(["bearer", "header", "basic", "query"]);
export type VaultApiKeyAuthType = typeof VaultApiKeyAuthType.Type;

export const VaultCliProvider = Schema.Literals([
  "aws",
  "gh",
  "gcloud",
  "sentry",
  "twilio",
  "stripe",
  "eas",
  "vercel",
  "supabase",
  "kubectl",
  "docker",
  "custom",
]);
export type VaultCliProvider = typeof VaultCliProvider.Type;

export const VaultShieldMode = Schema.Literals(["off", "soft_scrub", "strict"]);
export type VaultShieldMode = typeof VaultShieldMode.Type;

export const EnvSanitizationTier = Schema.Literals(["off", "standard", "strict"]);
export type EnvSanitizationTier = typeof EnvSanitizationTier.Type;

export const VaultSudoCommandClass = Schema.Literals([
  "safe_readonly",
  "package_install",
  "service_control",
  "system_modify",
  "destructive",
]);
export type VaultSudoCommandClass = typeof VaultSudoCommandClass.Type;

export const VaultAuditActor = Schema.Literals(["user", "agent", "cli", "mcp"]);
export type VaultAuditActor = typeof VaultAuditActor.Type;

export const VaultAuditOutcome = Schema.Literals(["allowed", "denied", "approved", "error"]);
export type VaultAuditOutcome = typeof VaultAuditOutcome.Type;

export const VaultMasterKeyBackend = Schema.Literals(["os_keychain", "env_key", "file_key"]);
export type VaultMasterKeyBackend = typeof VaultMasterKeyBackend.Type;

export const VaultGrantTargetType = Schema.Literals([
  "secret",
  "api_key",
  "cli_profile",
  "sudo",
  "shield_path",
]);
export type VaultGrantTargetType = typeof VaultGrantTargetType.Type;

export const VaultSecretName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_.-]*$/),
);
export type VaultSecretName = typeof VaultSecretName.Type;

export const VaultProfileSlug = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
);
export type VaultProfileSlug = typeof VaultProfileSlug.Type;

export const VaultSecretMetadata = Schema.Struct({
  id: VaultSecretId,
  name: VaultSecretName,
  scope: VaultScope,
  scopeKey: Schema.NullOr(Schema.String),
  kind: VaultSecretKind,
  description: Schema.optionalKey(Schema.String),
  maskedPreview: Schema.String,
  approvalMode: VaultApprovalMode,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type VaultSecretMetadata = typeof VaultSecretMetadata.Type;

export const VaultApiKeyMetadata = Schema.Struct({
  id: VaultApiKeyId,
  name: VaultProfileSlug,
  baseUrl: TrimmedNonEmptyString,
  allowedHosts: Schema.Array(TrimmedNonEmptyString),
  authType: VaultApiKeyAuthType,
  headerName: Schema.optionalKey(TrimmedNonEmptyString),
  headerPrefix: Schema.optionalKey(Schema.String),
  queryParam: Schema.optionalKey(TrimmedNonEmptyString),
  username: Schema.optionalKey(Schema.String),
  scope: VaultScope,
  scopeKey: Schema.NullOr(Schema.String),
  description: Schema.optionalKey(Schema.String),
  maskedPreview: Schema.String,
  approvalMode: VaultApprovalMode,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type VaultApiKeyMetadata = typeof VaultApiKeyMetadata.Type;

export const VaultCliProfileMetadata = Schema.Struct({
  id: VaultCliProfileId,
  name: VaultProfileSlug,
  provider: VaultCliProvider,
  binary: TrimmedNonEmptyString,
  envMapping: Schema.Record(Schema.String, Schema.String),
  inlineSecretKeys: Schema.Array(Schema.String),
  allowedSubcommands: Schema.Array(TrimmedNonEmptyString),
  extraArgs: Schema.Array(Schema.String),
  scope: VaultScope,
  scopeKey: Schema.NullOr(Schema.String),
  description: Schema.optionalKey(Schema.String),
  approvalMode: VaultApprovalMode,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type VaultCliProfileMetadata = typeof VaultCliProfileMetadata.Type;

export const VaultShieldConfig = Schema.Struct({
  mode: VaultShieldMode,
  envSanitizationTier: EnvSanitizationTier,
  blockDotEnvReads: Schema.Boolean,
  blockSshKeyReads: Schema.Boolean,
  protectedPatterns: Schema.Array(TrimmedNonEmptyString),
});
export type VaultShieldConfig = typeof VaultShieldConfig.Type;

export const VaultSudoConfig = Schema.Struct({
  enabled: Schema.Boolean,
  sessionTtlSeconds: Schema.Int.check(Schema.isBetween({ minimum: 30, maximum: 86400 })),
  allowedCommands: Schema.Array(TrimmedNonEmptyString),
  requireApprovalForHighRisk: Schema.Boolean,
  hasActiveSession: Schema.Boolean,
  sessionExpiresAt: Schema.NullOr(Schema.String),
});
export type VaultSudoConfig = typeof VaultSudoConfig.Type;

export const VaultGrant = Schema.Struct({
  id: VaultGrantId,
  threadId: Schema.optionalKey(Schema.String),
  targetType: VaultGrantTargetType,
  targetKey: TrimmedNonEmptyString,
  action: TrimmedNonEmptyString,
  singleUse: Schema.Boolean,
  createdAt: Schema.String,
  expiresAt: Schema.String,
  consumedAt: Schema.NullOr(Schema.String),
});
export type VaultGrant = typeof VaultGrant.Type;

export const VaultAuditEntry = Schema.Struct({
  id: VaultAuditEntryId,
  timestamp: Schema.String,
  actor: VaultAuditActor,
  threadId: Schema.optionalKey(Schema.String),
  action: Schema.String,
  targetType: Schema.String,
  targetName: Schema.String,
  scope: Schema.String,
  outcome: VaultAuditOutcome,
  detail: Schema.optionalKey(Schema.String),
  prevHash: Schema.String,
  entryHash: Schema.String,
});
export type VaultAuditEntry = typeof VaultAuditEntry.Type;

export const VaultAuditSummary = Schema.Struct({
  totalEntries: Schema.Int,
  chainValid: Schema.Boolean,
  latestEntries: Schema.Array(VaultAuditEntry),
});
export type VaultAuditSummary = typeof VaultAuditSummary.Type;

export const VaultSnapshot = Schema.Struct({
  keyBackend: VaultMasterKeyBackend,
  crypto: Schema.optionalKey(SecurityCryptoStatus),
  secrets: Schema.Array(VaultSecretMetadata),
  apiKeys: Schema.Array(VaultApiKeyMetadata),
  cliProfiles: Schema.Array(VaultCliProfileMetadata),
  shield: VaultShieldConfig,
  sudo: VaultSudoConfig,
  grants: Schema.Array(VaultGrant),
  audit: VaultAuditSummary,
});
export type VaultSnapshot = typeof VaultSnapshot.Type;

export const VaultRotateKeyInput = Schema.Struct({});
export type VaultRotateKeyInput = typeof VaultRotateKeyInput.Type;

export const VaultRotateKeyResult = Schema.Struct({
  previousKeyId: Schema.String,
  newKeyId: Schema.String,
  reencryptedCount: Schema.Int,
  suite: SecurityCryptoSuite,
  rotatedAt: Schema.String,
});
export type VaultRotateKeyResult = typeof VaultRotateKeyResult.Type;

export const VaultGetSnapshotInput = Schema.Struct({});
export type VaultGetSnapshotInput = typeof VaultGetSnapshotInput.Type;

export const VaultUpsertSecretInput = Schema.Struct({
  id: Schema.optionalKey(VaultSecretId),
  name: VaultSecretName,
  value: Schema.optionalKey(Schema.String),
  scope: VaultScope,
  scopeKey: Schema.optionalKey(Schema.NullOr(Schema.String)),
  kind: Schema.optionalKey(VaultSecretKind),
  description: Schema.optionalKey(Schema.String),
  approvalMode: Schema.optionalKey(VaultApprovalMode),
});
export type VaultUpsertSecretInput = typeof VaultUpsertSecretInput.Type;

export const VaultDeleteSecretInput = Schema.Struct({
  id: VaultSecretId,
});
export type VaultDeleteSecretInput = typeof VaultDeleteSecretInput.Type;

export const VaultRevealSecretInput = Schema.Struct({
  id: VaultSecretId,
});
export type VaultRevealSecretInput = typeof VaultRevealSecretInput.Type;

export const VaultRevealSecretResult = Schema.Struct({
  id: VaultSecretId,
  name: VaultSecretName,
  value: Schema.String,
});
export type VaultRevealSecretResult = typeof VaultRevealSecretResult.Type;

export const VaultImportDotEnvInput = Schema.Struct({
  scope: VaultScope,
  scopeKey: Schema.optionalKey(Schema.NullOr(Schema.String)),
  content: Schema.String.check(Schema.isMaxLength(512 * 1024)),
  overwrite: Schema.optionalKey(Schema.Boolean),
  approvalMode: Schema.optionalKey(VaultApprovalMode),
});
export type VaultImportDotEnvInput = typeof VaultImportDotEnvInput.Type;

export const VaultImportDotEnvResult = Schema.Struct({
  imported: Schema.Int,
  updated: Schema.Int,
  skipped: Schema.Int,
  warnings: Schema.Array(Schema.String),
});
export type VaultImportDotEnvResult = typeof VaultImportDotEnvResult.Type;

export const VaultUpsertApiKeyInput = Schema.Struct({
  id: Schema.optionalKey(VaultApiKeyId),
  name: VaultProfileSlug,
  baseUrl: TrimmedNonEmptyString,
  allowedHosts: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  authType: VaultApiKeyAuthType,
  secretValue: Schema.optionalKey(Schema.String),
  headerName: Schema.optionalKey(TrimmedNonEmptyString),
  headerPrefix: Schema.optionalKey(Schema.String),
  queryParam: Schema.optionalKey(TrimmedNonEmptyString),
  username: Schema.optionalKey(Schema.String),
  scope: VaultScope,
  scopeKey: Schema.optionalKey(Schema.NullOr(Schema.String)),
  description: Schema.optionalKey(Schema.String),
  approvalMode: Schema.optionalKey(VaultApprovalMode),
});
export type VaultUpsertApiKeyInput = typeof VaultUpsertApiKeyInput.Type;

export const VaultDeleteApiKeyInput = Schema.Struct({
  id: VaultApiKeyId,
});
export type VaultDeleteApiKeyInput = typeof VaultDeleteApiKeyInput.Type;

export const VaultExecuteHttpInput = Schema.Struct({
  apiKeyName: VaultProfileSlug,
  method: Schema.Literals(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]),
  path: Schema.String.check(Schema.isMaxLength(4096)),
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  body: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1024 * 1024))),
  projectId: Schema.optionalKey(Schema.String),
  folderPath: Schema.optionalKey(Schema.String),
  timeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 500, maximum: 60000 })),
  ),
});
export type VaultExecuteHttpInput = typeof VaultExecuteHttpInput.Type;

export const VaultExecuteHttpResult = Schema.Struct({
  status: Schema.Int,
  statusText: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
  body: Schema.String,
  truncated: Schema.Boolean,
  redactedCount: Schema.Int,
});
export type VaultExecuteHttpResult = typeof VaultExecuteHttpResult.Type;

export const VaultUpsertCliProfileInput = Schema.Struct({
  id: Schema.optionalKey(VaultCliProfileId),
  name: VaultProfileSlug,
  provider: VaultCliProvider,
  binary: TrimmedNonEmptyString,
  envMapping: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  inlineSecrets: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  removeInlineSecretKeys: Schema.optionalKey(Schema.Array(Schema.String)),
  allowedSubcommands: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  extraArgs: Schema.optionalKey(Schema.Array(Schema.String)),
  scope: VaultScope,
  scopeKey: Schema.optionalKey(Schema.NullOr(Schema.String)),
  description: Schema.optionalKey(Schema.String),
  approvalMode: Schema.optionalKey(VaultApprovalMode),
});
export type VaultUpsertCliProfileInput = typeof VaultUpsertCliProfileInput.Type;

export const VaultDeleteCliProfileInput = Schema.Struct({
  id: VaultCliProfileId,
});
export type VaultDeleteCliProfileInput = typeof VaultDeleteCliProfileInput.Type;

export const VaultRunCliInput = Schema.Struct({
  profileName: VaultProfileSlug,
  args: Schema.Array(Schema.String),
  cwd: Schema.optionalKey(Schema.String),
  projectId: Schema.optionalKey(Schema.String),
  folderPath: Schema.optionalKey(Schema.String),
  timeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 500, maximum: 300000 })),
  ),
});
export type VaultRunCliInput = typeof VaultRunCliInput.Type;

export const VaultRunCommandResult = Schema.Struct({
  exitCode: Schema.Int,
  stdout: Schema.String,
  stderr: Schema.String,
  timedOut: Schema.Boolean,
  redactedCount: Schema.Int,
});
export type VaultRunCommandResult = typeof VaultRunCommandResult.Type;

export const VaultRunWithSecretsInput = Schema.Struct({
  command: TrimmedNonEmptyString,
  args: Schema.Array(Schema.String),
  cwd: Schema.optionalKey(Schema.String),
  projectId: Schema.optionalKey(Schema.String),
  folderPath: Schema.optionalKey(Schema.String),
  secretNames: Schema.optionalKey(Schema.Array(VaultSecretName)),
  timeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 500, maximum: 300000 })),
  ),
});
export type VaultRunWithSecretsInput = typeof VaultRunWithSecretsInput.Type;

export const VaultUpdateShieldConfigInput = Schema.Struct({
  mode: Schema.optionalKey(VaultShieldMode),
  envSanitizationTier: Schema.optionalKey(EnvSanitizationTier),
  blockDotEnvReads: Schema.optionalKey(Schema.Boolean),
  blockSshKeyReads: Schema.optionalKey(Schema.Boolean),
  protectedPatterns: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type VaultUpdateShieldConfigInput = typeof VaultUpdateShieldConfigInput.Type;

export const VaultCheckShieldPathInput = Schema.Struct({
  targetPath: TrimmedNonEmptyString,
  operation: Schema.Literals(["read", "write", "copy", "move", "delete"]),
  threadId: Schema.optionalKey(Schema.String),
});
export type VaultCheckShieldPathInput = typeof VaultCheckShieldPathInput.Type;

export const VaultCheckShieldPathResult = Schema.Struct({
  allowed: Schema.Boolean,
  matchedRule: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
  mode: VaultShieldMode,
});
export type VaultCheckShieldPathResult = typeof VaultCheckShieldPathResult.Type;

export const VaultUpdateSudoConfigInput = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  sessionTtlSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 30, maximum: 86400 })),
  ),
  allowedCommands: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  requireApprovalForHighRisk: Schema.optionalKey(Schema.Boolean),
});
export type VaultUpdateSudoConfigInput = typeof VaultUpdateSudoConfigInput.Type;

export const VaultSetSudoPasswordInput = Schema.Struct({
  password: Schema.NullOr(Schema.String),
  ttlSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 30, maximum: 86400 })),
  ),
});
export type VaultSetSudoPasswordInput = typeof VaultSetSudoPasswordInput.Type;

export const VaultExecuteSudoInput = Schema.Struct({
  command: TrimmedNonEmptyString,
  args: Schema.Array(Schema.String),
  cwd: Schema.optionalKey(Schema.String),
  timeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 500, maximum: 300000 })),
  ),
});
export type VaultExecuteSudoInput = typeof VaultExecuteSudoInput.Type;

export const VaultExecuteSudoResult = Schema.Struct({
  exitCode: Schema.Int,
  stdout: Schema.String,
  stderr: Schema.String,
  timedOut: Schema.Boolean,
  commandClass: VaultSudoCommandClass,
  redactedCount: Schema.Int,
});
export type VaultExecuteSudoResult = typeof VaultExecuteSudoResult.Type;

export const VaultCreateGrantInput = Schema.Struct({
  threadId: Schema.optionalKey(Schema.String),
  targetType: VaultGrantTargetType,
  targetKey: TrimmedNonEmptyString,
  action: TrimmedNonEmptyString,
  singleUse: Schema.optionalKey(Schema.Boolean),
  ttlSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 86400 })),
  ),
});
export type VaultCreateGrantInput = typeof VaultCreateGrantInput.Type;

export const VaultRevokeGrantInput = Schema.Struct({
  id: VaultGrantId,
});
export type VaultRevokeGrantInput = typeof VaultRevokeGrantInput.Type;

export const VaultListAuditInput = Schema.Struct({
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
});
export type VaultListAuditInput = typeof VaultListAuditInput.Type;

export const VaultListAuditResult = Schema.Struct({
  totalEntries: Schema.Int,
  chainValid: Schema.Boolean,
  entries: Schema.Array(VaultAuditEntry),
});
export type VaultListAuditResult = typeof VaultListAuditResult.Type;

export const VaultErrorCode = Schema.Literals([
  "not_found",
  "invalid_request",
  "approval_required",
  "shield_blocked",
  "host_denied",
  "sudo_locked",
  "sudo_blocked",
  "crypto_error",
  "execution_failed",
]);
export type VaultErrorCode = typeof VaultErrorCode.Type;

export class VaultOperationError extends Schema.TaggedError<VaultOperationError>()(
  "VaultOperationError",
  {
    code: VaultErrorCode,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export const VaultMcpStatusResult = Schema.Struct({
  keyBackend: VaultMasterKeyBackend,
  shieldMode: VaultShieldMode,
  envSanitizationTier: EnvSanitizationTier,
  sudoEnabled: Schema.Boolean,
  sudoSessionActive: Schema.Boolean,
  envSecrets: Schema.Array(
    Schema.Struct({
      name: VaultSecretName,
      scope: VaultScope,
      scopeKey: Schema.NullOr(Schema.String),
      maskedPreview: Schema.String,
      approvalMode: VaultApprovalMode,
      description: Schema.optionalKey(Schema.String),
    }),
  ),
  apiKeys: Schema.Array(
    Schema.Struct({
      name: VaultProfileSlug,
      baseUrl: Schema.String,
      allowedHosts: Schema.Array(Schema.String),
      authType: VaultApiKeyAuthType,
      scope: VaultScope,
      approvalMode: VaultApprovalMode,
      description: Schema.optionalKey(Schema.String),
    }),
  ),
  cliProfiles: Schema.Array(
    Schema.Struct({
      name: VaultProfileSlug,
      provider: VaultCliProvider,
      binary: Schema.String,
      allowedSubcommands: Schema.Array(Schema.String),
      scope: VaultScope,
      approvalMode: VaultApprovalMode,
      description: Schema.optionalKey(Schema.String),
    }),
  ),
});
export type VaultMcpStatusResult = typeof VaultMcpStatusResult.Type;
