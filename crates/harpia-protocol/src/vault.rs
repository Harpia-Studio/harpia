use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum SealingPosture {
    OsKeychain,
    HostKey,
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct VaultStatusInfo {
    pub posture: SealingPosture,
    pub encryption_available: bool,
    pub protection_gap: Option<String>,
    pub secret_count: u32,
    pub cli_profile_count: u32,
    pub api_key_count: u32,
    pub sandbox_available: bool,
    pub sandbox_engine: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum SecretScopeKind {
    Global,
    Project,
    Folder,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum SecretStage {
    Build,
    Runtime,
    Both,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum SecretExposure {
    Direct,
    Sealed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum SecretBindingKind {
    HostVault,
    HostEnv,
    AwsSecretsManager,
    OnePassword,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ScopedSecretMeta {
    pub id: String,
    pub name: String,
    pub scope: SecretScopeKind,
    pub project_id: Option<String>,
    pub folder_scope: Option<String>,
    pub stage: SecretStage,
    pub exposure: SecretExposure,
    pub binding: SecretBindingKind,
    pub external_ref: Option<String>,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SetScopedSecretParams {
    pub name: String,
    pub value: Option<String>,
    pub scope: SecretScopeKind,
    pub project_id: Option<String>,
    pub folder_scope: Option<String>,
    pub stage: Option<SecretStage>,
    pub exposure: Option<SecretExposure>,
    pub binding: Option<SecretBindingKind>,
    pub external_ref: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ListScopedSecretsParams {
    pub project_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DeleteScopedSecretParams {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ResolveScopedSecretsParams {
    pub project_id: Option<String>,
    pub folder_path: Option<String>,
    pub stage: Option<SecretStage>,
    pub for_agent: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ResolvedSecretSummary {
    pub visible_keys: Vec<String>,
    pub sealed_keys: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum CliProvider {
    Aws,
    Gh,
    Gcloud,
    Sentry,
    Twilio,
    Stripe,
    Eas,
    Vercel,
    Fly,
    Supabase,
    Kubectl,
    Docker,
    Custom,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum CliAccessPolicy {
    Never,
    Ask,
    AllowReadonly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum CliCommandClass {
    Readonly,
    Mutating,
    Denied,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CliProfileMeta {
    pub id: String,
    pub name: String,
    pub provider: CliProvider,
    pub executable: String,
    pub policy: CliAccessPolicy,
    pub daily_limit: u32,
    pub file_count: u32,
    pub env_keys: Vec<String>,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AddCliProfileParams {
    pub name: String,
    pub provider: CliProvider,
    pub executable: Option<String>,
    pub policy: Option<CliAccessPolicy>,
    pub daily_limit: Option<u32>,
    pub env_secrets: Option<BTreeMap<String, String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CliClassifyParams {
    pub provider: CliProvider,
    pub executable: Option<String>,
    pub args: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CliClassifyResult {
    pub class: CliCommandClass,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CliRunParams {
    pub profile: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    /// Single-use, server-minted approval grant bound to `(profile, args, cwd)`.
    pub approval_grant: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CliRunResult {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub class: CliCommandClass,
    pub scrubbed_count: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum ApiKeyAttachMode {
    Header,
    Query,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ApiKeyMeta {
    pub id: String,
    pub name: String,
    pub env_var: String,
    pub allowed_hosts: Vec<String>,
    pub allowed_methods: Vec<String>,
    pub attach_mode: ApiKeyAttachMode,
    pub attach_name: String,
    pub attach_prefix: Option<String>,
    pub daily_limit: u32,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AddApiKeyParams {
    pub name: String,
    pub env_var: String,
    pub secret_value: String,
    pub allowed_hosts: Vec<String>,
    pub allowed_methods: Option<Vec<String>>,
    pub attach_mode: Option<ApiKeyAttachMode>,
    pub attach_name: Option<String>,
    pub attach_prefix: Option<String>,
    pub daily_limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DeleteApiKeyParams {
    pub id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum FileProtectionMode {
    Allow,
    Hard,
    SoftScrub,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FileGuardCheckParams {
    pub tool_name: String,
    pub path: Option<String>,
    pub shell_command: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FileGuardDecision {
    pub allowed: bool,
    pub mode: FileProtectionMode,
    pub matched_rule: Option<String>,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AuditEntryRecord {
    pub use_id: String,
    pub kind: String,
    pub subject: String,
    pub action: String,
    pub status: String,
    pub detail: Option<String>,
    #[ts(type = "number")]
    pub timestamp_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ListAuditParams {
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum SudoCommandClass {
    PreAuthorized,
    RequireApproval,
    Denied,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SudoRule {
    pub id: String,
    pub label: String,
    pub executable: String,
    pub args_prefix: Vec<String>,
    pub allow_extra_args: bool,
    pub enabled: bool,
    #[ts(type = "number")]
    pub created_at_ms: u64,
    #[ts(type = "number | null")]
    pub last_used_at_ms: Option<u64>,
    pub use_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SudoAddRuleParams {
    pub label: String,
    pub executable: String,
    #[serde(default)]
    pub args_prefix: Vec<String>,
    #[serde(default)]
    pub allow_extra_args: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SudoDeleteRuleParams {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SudoToggleRuleParams {
    pub id: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SudoClassifyParams {
    pub executable: String,
    #[serde(default)]
    pub args: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SudoClassifyResult {
    pub class: SudoCommandClass,
    pub matched_rule_id: Option<String>,
    pub matched_rule_label: Option<String>,
    pub can_save_rule: bool,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SudoSessionStatus {
    pub enabled: bool,
    pub unlocked: bool,
    #[ts(type = "number | null")]
    pub expires_at_ms: Option<u64>,
    #[ts(type = "number")]
    pub default_ttl_seconds: u64,
    pub rule_count: u32,
    pub pending_count: u32,
    pub os_sudo_cached_warning: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SudoSetEnabledParams {
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SudoUnlockParams {
    pub password: String,
    #[ts(type = "number | null")]
    pub ttl_seconds: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SudoRunParams {
    pub executable: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub requester: Option<String>,
    pub workspace_id: Option<String>,
    pub approval_grant: Option<String>,
    #[ts(type = "number | null")]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SudoRunResult {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub rule_id: Option<String>,
    pub was_pre_authorized: bool,
    pub scrubbed_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SudoApprovalRequest {
    pub id: String,
    pub executable: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub requester: String,
    pub workspace_id: Option<String>,
    pub risk_reason: String,
    pub can_save_rule: bool,
    pub session_unlocked: bool,
    #[ts(type = "number")]
    pub created_at_ms: u64,
    #[ts(type = "number")]
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SudoApprovalDecisionParams {
    pub id: String,
    pub approved: bool,
    pub password: Option<String>,
    #[ts(type = "number | null")]
    pub unlock_ttl_seconds: Option<u64>,
    #[serde(default)]
    pub save_as_rule: bool,
    pub rule_label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SudoApprovalDecisionResult {
    pub id: String,
    pub resolved: bool,
    pub approved: bool,
    pub saved_rule: Option<SudoRule>,
}
