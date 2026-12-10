use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use zeroize::Zeroize;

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

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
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

impl fmt::Debug for SetScopedSecretParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SetScopedSecretParams")
            .field("name", &self.name)
            .field("value", &self.value.as_ref().map(|_| "[REDACTED]"))
            .field("scope", &self.scope)
            .field("project_id", &self.project_id)
            .field("folder_scope", &self.folder_scope)
            .field("stage", &self.stage)
            .field("exposure", &self.exposure)
            .field("binding", &self.binding)
            .field("external_ref", &self.external_ref)
            .finish()
    }
}

impl Drop for SetScopedSecretParams {
    fn drop(&mut self) {
        if let Some(ref mut v) = self.value {
            v.zeroize();
        }
    }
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

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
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

impl fmt::Debug for AddCliProfileParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let redacted_keys: Option<Vec<&str>> = self
            .env_secrets
            .as_ref()
            .map(|m| m.keys().map(String::as_str).collect());
        f.debug_struct("AddCliProfileParams")
            .field("name", &self.name)
            .field("provider", &self.provider)
            .field("executable", &self.executable)
            .field("policy", &self.policy)
            .field("daily_limit", &self.daily_limit)
            .field("env_secret_keys", &redacted_keys)
            .finish()
    }
}

impl Drop for AddCliProfileParams {
    fn drop(&mut self) {
        if let Some(ref mut map) = self.env_secrets {
            for v in map.values_mut() {
                v.zeroize();
            }
        }
    }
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

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CliRunParams {
    pub profile: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    /// Single-use, server-minted approval grant bound to `(profile, args, cwd)`.
    pub approval_grant: Option<String>,
}

impl fmt::Debug for CliRunParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CliRunParams")
            .field("profile", &self.profile)
            .field("args", &self.args)
            .field("cwd", &self.cwd)
            .field(
                "approval_grant",
                &self.approval_grant.as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

impl Drop for CliRunParams {
    fn drop(&mut self) {
        if let Some(ref mut grant) = self.approval_grant {
            grant.zeroize();
        }
    }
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

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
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

impl fmt::Debug for AddApiKeyParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AddApiKeyParams")
            .field("name", &self.name)
            .field("env_var", &self.env_var)
            .field("secret_value", &"[REDACTED]")
            .field("allowed_hosts", &self.allowed_hosts)
            .field("allowed_methods", &self.allowed_methods)
            .field("attach_mode", &self.attach_mode)
            .field("attach_name", &self.attach_name)
            .field("attach_prefix", &self.attach_prefix)
            .field("daily_limit", &self.daily_limit)
            .finish()
    }
}

impl Drop for AddApiKeyParams {
    fn drop(&mut self) {
        self.secret_value.zeroize();
    }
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

/// Cryptographic agility suite identifiers for post-quantum hybrid transport and vault sealing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum PqcSuite {
    /// Hybrid X25519 + ML-KEM-768 (X-Wing / FIPS 203) + Ed25519 + ML-DSA-65 (FIPS 204) + XChaCha20-Poly1305 + HKDF-SHA384.
    HybridXWingMlDsa65V3,
}

/// Public metadata for the host's persisted post-quantum hybrid identity.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PqcHostIdentityMeta {
    pub suite: PqcSuite,
    /// Compact 32-byte SHA3-256 hex fingerprint binding Ed25519 + ML-DSA-65 + X-Wing public keys (safe for QR codes).
    pub fingerprint_hex: String,
    /// Base64-encoded X-Wing (X25519 + ML-KEM-768) encapsulation key.
    pub kem_encapsulation_key_b64: String,
    /// Base64-encoded Ed25519 verifying key (32 bytes).
    pub ed25519_verifying_key_b64: String,
    /// Base64-encoded ML-DSA-65 verifying key (1952 bytes).
    pub ml_dsa_65_verifying_key_b64: String,
    #[ts(type = "number")]
    pub created_at_ms: u64,
}

/// Post-quantum cryptographic posture summary exposed to desktop/web/CLI diagnostics.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PqcStatusInfo {
    pub suite: PqcSuite,
    pub envelope_version: u8,
    pub default_aead: String,
    pub kdf: String,
    pub kem_algorithm: String,
    pub signature_algorithm: String,
    pub audit_mac_algorithm: String,
    pub identity_fingerprint_hex: String,
    pub v1_compat_enabled: bool,
}

/// Result of verifying the tamper-evident hash chain and hybrid-signed anchor of `SealedAuditLog`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AuditIntegrityReport {
    pub valid: bool,
    #[ts(type = "number")]
    pub verified_entries: u64,
    #[ts(type = "number")]
    pub head_seq: u64,
    pub anchor_signature_verified: bool,
    pub detail: String,
}

/// Caller provenance used to distinguish desktop owner IDE actions from autonomous agents
/// or remote paired clients when enforcing file guards and sensitive RPCs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum CallerProvenance {
    DesktopOwner,
    LocalAuthenticatedRpc,
    RemotePairedClient,
    AgentTool,
}
