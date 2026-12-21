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

export const VaultWebCredentialId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VaultWebCredentialId"),
);
export type VaultWebCredentialId = typeof VaultWebCredentialId.Type;

export const VaultPasskeyId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VaultPasskeyId"),
);
export type VaultPasskeyId = typeof VaultPasskeyId.Type;

export const VaultSsoChallengeId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VaultSsoChallengeId"),
);
export type VaultSsoChallengeId = typeof VaultSsoChallengeId.Type;

export const VaultPasskeyRegistrationId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VaultPasskeyRegistrationId"),
);
export type VaultPasskeyRegistrationId = typeof VaultPasskeyRegistrationId.Type;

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

export const VaultCliSsoAuthMode = Schema.Literals(["none", "sso_device_flow"]);
export type VaultCliSsoAuthMode = typeof VaultCliSsoAuthMode.Type;

export const VaultCliSsoIdpAdapter = Schema.Literals(["aws_sso", "github", "google", "generic"]);
export type VaultCliSsoIdpAdapter = typeof VaultCliSsoIdpAdapter.Type;

export const VaultCliSsoConfig = Schema.Struct({
  authMode: VaultCliSsoAuthMode,
  loginArgs: Schema.optionalKey(Schema.Array(Schema.String)),
  allowedAuthOrigins: Schema.Array(TrimmedNonEmptyString),
  idpAdapter: Schema.optionalKey(VaultCliSsoIdpAdapter),
  registrationUrl: Schema.optionalKey(TrimmedNonEmptyString),
});
export type VaultCliSsoConfig = typeof VaultCliSsoConfig.Type;

export const VaultCliProfileMetadata = Schema.Struct({
  id: VaultCliProfileId,
  name: VaultProfileSlug,
  provider: VaultCliProvider,
  binary: TrimmedNonEmptyString,
  envMapping: Schema.Record(Schema.String, Schema.String),
  inlineSecretKeys: Schema.Array(Schema.String),
  allowedSubcommands: Schema.Array(TrimmedNonEmptyString),
  extraArgs: Schema.Array(Schema.String),
  sso: Schema.optionalKey(VaultCliSsoConfig),
  hasWebCredential: Schema.optionalKey(Schema.Boolean),
  passkeyCount: Schema.optionalKey(Schema.Int),
  scope: VaultScope,
  scopeKey: Schema.NullOr(Schema.String),
  description: Schema.optionalKey(Schema.String),
  approvalMode: VaultApprovalMode,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type VaultCliProfileMetadata = typeof VaultCliProfileMetadata.Type;

export const VaultWebCredentialMetadata = Schema.Struct({
  id: VaultWebCredentialId,
  profileId: VaultCliProfileId,
  username: TrimmedNonEmptyString,
  hasPassword: Schema.Boolean,
  hasTotp: Schema.Boolean,
  allowedAuthOrigins: Schema.Array(TrimmedNonEmptyString),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type VaultWebCredentialMetadata = typeof VaultWebCredentialMetadata.Type;

export const VaultPasskeyEnrollmentSource = Schema.Literals(["idp_ceremony", "test_fixture"]);
export type VaultPasskeyEnrollmentSource = typeof VaultPasskeyEnrollmentSource.Type;

export const VaultPasskeyMetadata = Schema.Struct({
  id: VaultPasskeyId,
  profileId: VaultCliProfileId,
  rpId: TrimmedNonEmptyString,
  rpName: Schema.optionalKey(Schema.String),
  credentialIdB64Url: TrimmedNonEmptyString,
  userHandleB64Url: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
  signCounter: Schema.Int,
  enrollmentSource: VaultPasskeyEnrollmentSource,
  createdAt: Schema.String,
  lastUsedAt: Schema.NullOr(Schema.String),
  revokedAt: Schema.NullOr(Schema.String),
});
export type VaultPasskeyMetadata = typeof VaultPasskeyMetadata.Type;

export const VaultPasskeyRegistrationStatus = Schema.Literals([
  "pending",
  "awaiting_ceremony",
  "completed",
  "cancelled",
  "failed",
]);
export type VaultPasskeyRegistrationStatus = typeof VaultPasskeyRegistrationStatus.Type;

export const VaultPasskeyRegistrationSession = Schema.Struct({
  id: VaultPasskeyRegistrationId,
  profileId: VaultCliProfileId,
  registrationUrl: TrimmedNonEmptyString,
  status: VaultPasskeyRegistrationStatus,
  passkey: Schema.optionalKey(VaultPasskeyMetadata),
  errorMessage: Schema.optionalKey(Schema.String),
  createdAt: Schema.String,
  expiresAt: Schema.String,
});
export type VaultPasskeyRegistrationSession = typeof VaultPasskeyRegistrationSession.Type;

export const VaultSsoChallengeStatus = Schema.Literals([
  "pending",
  "authenticating",
  "captcha_fallback",
  "approved",
  "cancelled",
  "expired",
  "failed",
]);
export type VaultSsoChallengeStatus = typeof VaultSsoChallengeStatus.Type;

export const VaultSsoChallenge = Schema.Struct({
  id: VaultSsoChallengeId,
  profileId: VaultCliProfileId,
  profileName: VaultProfileSlug,
  provider: VaultCliProvider,
  scope: VaultScope,
  projectId: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  verificationUrl: Schema.NullOr(Schema.String),
  userCode: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  expiresAt: Schema.String,
  status: VaultSsoChallengeStatus,
  hasAutoLoginCredentials: Schema.Boolean,
  hasPasskey: Schema.Boolean,
  originAllowed: Schema.Boolean,
  errorMessage: Schema.optionalKey(Schema.String),
  captchaDetected: Schema.Boolean,
});
export type VaultSsoChallenge = typeof VaultSsoChallenge.Type;

export const VaultSsoChallengeStreamEvent = Schema.Struct({
  challenges: Schema.Array(VaultSsoChallenge),
});
export type VaultSsoChallengeStreamEvent = typeof VaultSsoChallengeStreamEvent.Type;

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
  webCredentials: Schema.optionalKey(Schema.Array(VaultWebCredentialMetadata)),
  passkeys: Schema.optionalKey(Schema.Array(VaultPasskeyMetadata)),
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
  sso: Schema.optionalKey(VaultCliSsoConfig),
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

export const VaultUpsertWebCredentialInput = Schema.Struct({
  profileId: VaultCliProfileId,
  username: TrimmedNonEmptyString,
  password: Schema.optionalKey(Schema.String),
  totpSecret: Schema.optionalKey(Schema.NullOr(Schema.String)),
  allowedAuthOrigins: Schema.Array(TrimmedNonEmptyString),
});
export type VaultUpsertWebCredentialInput = typeof VaultUpsertWebCredentialInput.Type;

export const VaultDeleteWebCredentialInput = Schema.Struct({
  profileId: VaultCliProfileId,
});
export type VaultDeleteWebCredentialInput = typeof VaultDeleteWebCredentialInput.Type;

export const VaultStartPasskeyRegistrationInput = Schema.Struct({
  profileId: VaultCliProfileId,
  registrationUrl: TrimmedNonEmptyString,
  label: Schema.optionalKey(Schema.String),
  useSealedCredentials: Schema.optionalKey(Schema.Boolean),
});
export type VaultStartPasskeyRegistrationInput = typeof VaultStartPasskeyRegistrationInput.Type;

export const VaultCancelPasskeyRegistrationInput = Schema.Struct({
  id: VaultPasskeyRegistrationId,
});
export type VaultCancelPasskeyRegistrationInput = typeof VaultCancelPasskeyRegistrationInput.Type;

export const VaultRevokePasskeyInput = Schema.Struct({
  id: VaultPasskeyId,
});
export type VaultRevokePasskeyInput = typeof VaultRevokePasskeyInput.Type;

export const VaultDeletePasskeyInput = Schema.Struct({
  id: VaultPasskeyId,
});
export type VaultDeletePasskeyInput = typeof VaultDeletePasskeyInput.Type;

export const VaultSubscribeSsoChallengesInput = Schema.Struct({});
export type VaultSubscribeSsoChallengesInput = typeof VaultSubscribeSsoChallengesInput.Type;

export const VaultRespondSsoChallengeAction = Schema.Literals([
  "approve_auto_login",
  "cancel",
  "mark_manual_opened",
]);
export type VaultRespondSsoChallengeAction = typeof VaultRespondSsoChallengeAction.Type;

export const VaultRespondSsoChallengeInput = Schema.Struct({
  challengeId: VaultSsoChallengeId,
  action: VaultRespondSsoChallengeAction,
});
export type VaultRespondSsoChallengeInput = typeof VaultRespondSsoChallengeInput.Type;

export const VaultStartCliSsoLoginInput = Schema.Struct({
  profileId: VaultCliProfileId,
  projectId: Schema.optionalKey(Schema.String),
  folderPath: Schema.optionalKey(Schema.String),
  threadId: Schema.optionalKey(Schema.String),
});
export type VaultStartCliSsoLoginInput = typeof VaultStartCliSsoLoginInput.Type;

export const VaultLocalCliAuthStatus = Schema.Literals(["logged_in", "configured", "expired"]);
export type VaultLocalCliAuthStatus = typeof VaultLocalCliAuthStatus.Type;

export const VaultDiscoveredLocalCli = Schema.Struct({
  id: TrimmedNonEmptyString,
  provider: VaultCliProvider,
  binary: TrimmedNonEmptyString,
  suggestedName: VaultProfileSlug,
  displayLabel: TrimmedNonEmptyString,
  accountLabel: Schema.optionalKey(Schema.String),
  authStatus: VaultLocalCliAuthStatus,
  alreadyImported: Schema.Boolean,
  extraArgs: Schema.Array(Schema.String),
  sso: Schema.optionalKey(VaultCliSsoConfig),
  description: Schema.optionalKey(Schema.String),
});
export type VaultDiscoveredLocalCli = typeof VaultDiscoveredLocalCli.Type;

export const VaultDiscoverLocalClisInput = Schema.Struct({});
export type VaultDiscoverLocalClisInput = typeof VaultDiscoverLocalClisInput.Type;

export const VaultDiscoverLocalClisResult = Schema.Struct({
  clis: Schema.Array(VaultDiscoveredLocalCli),
  scannedAt: Schema.String,
});
export type VaultDiscoverLocalClisResult = typeof VaultDiscoverLocalClisResult.Type;

export const VaultPreviewTotpCodeInput = Schema.Struct({
  profileId: VaultCliProfileId,
});
export type VaultPreviewTotpCodeInput = typeof VaultPreviewTotpCodeInput.Type;

export const VaultPreviewTotpCodeResult = Schema.Struct({
  code: TrimmedNonEmptyString,
  expiresInSeconds: Schema.Int,
  periodSeconds: Schema.Int,
});
export type VaultPreviewTotpCodeResult = typeof VaultPreviewTotpCodeResult.Type;

export const VaultRunCliInput = Schema.Struct({
  profileName: VaultProfileSlug,
  args: Schema.Array(Schema.String),
  cwd: Schema.optionalKey(Schema.String),
  projectId: Schema.optionalKey(Schema.String),
  folderPath: Schema.optionalKey(Schema.String),
  timeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 500, maximum: 300000 })),
  ),
  waitForSso: Schema.optionalKey(Schema.Boolean),
});
export type VaultRunCliInput = typeof VaultRunCliInput.Type;

export const VaultRunCommandSsoPending = Schema.Struct({
  challengeId: VaultSsoChallengeId,
  verificationUrl: Schema.NullOr(Schema.String),
  userCode: Schema.NullOr(Schema.String),
  expiresAt: Schema.String,
});
export type VaultRunCommandSsoPending = typeof VaultRunCommandSsoPending.Type;

export const VaultRunCommandResult = Schema.Struct({
  exitCode: Schema.Int,
  stdout: Schema.String,
  stderr: Schema.String,
  timedOut: Schema.Boolean,
  redactedCount: Schema.Int,
  ssoPending: Schema.optionalKey(VaultRunCommandSsoPending),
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
  "origin_not_allowed",
  "captcha_required",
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
