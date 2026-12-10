use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum PolicyAction {
    Allow,
    Ask,
    Deny,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum PolicyOperation {
    Read,
    Create,
    Edit,
    Write,
    Delete,
    Exec,
    Tool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum PolicyRuleKind {
    PathWrite,
    ShellVerb,
    ShellRegex,
    ToolName,
    TextPattern,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PolicyRule {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub critical: bool,
    pub action: PolicyAction,
    pub kind: PolicyRuleKind,
    #[serde(default)]
    pub ops: Vec<PolicyOperation>,
    #[serde(default)]
    pub paths: Vec<String>,
    #[serde(default)]
    pub exempt_paths: Vec<String>,
    #[serde(default)]
    pub verbs: Vec<String>,
    #[serde(default)]
    pub pattern: Option<String>,
    #[serde(default)]
    pub exempt_if: Vec<String>,
    #[serde(default)]
    pub tool_names: Vec<String>,
    #[serde(default)]
    pub message: String,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GlobalAgentPolicy {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_approval_timeout")]
    pub approval_timeout_secs: u32,
    #[serde(default = "default_true")]
    pub self_protection_enabled: bool,
    #[serde(default = "default_true")]
    pub secret_shield_enabled: bool,
    #[serde(default = "default_true")]
    pub auto_inject_hooks: bool,
    #[serde(default)]
    pub os_sandbox_enforce_deny_paths: bool,
    #[serde(default = "default_true")]
    pub post_write_monitor_enabled: bool,
    #[serde(default)]
    pub allowed_temp_plan_paths: Vec<String>,
    #[serde(default)]
    pub default_allowed_markdown_paths: Vec<String>,
    #[serde(default)]
    pub builtin_rules: Vec<PolicyRule>,
    #[serde(default)]
    pub custom_rules: Vec<PolicyRule>,
    #[ts(type = "number")]
    #[serde(default)]
    pub updated_at_ms: u64,
}

fn default_approval_timeout() -> u32 {
    180
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProjectProtectedPathRule {
    pub id: String,
    pub pattern: String,
    pub action: PolicyAction,
    #[serde(default)]
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProjectAgentPolicy {
    pub project_id: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub inherit_global: bool,
    #[serde(default)]
    pub allowed_markdown_paths: Vec<String>,
    #[serde(default)]
    pub extra_temp_plan_paths: Vec<String>,
    #[serde(default)]
    pub protected_paths: Vec<ProjectProtectedPathRule>,
    #[serde(default)]
    pub disabled_global_rule_ids: Vec<String>,
    #[serde(default)]
    pub custom_rules: Vec<PolicyRule>,
    #[serde(default)]
    pub trusted_repo_policy_sha256: Option<String>,
    #[serde(default)]
    pub repo_policy_path: Option<String>,
    #[ts(type = "number")]
    #[serde(default)]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum PolicyDecisionKind {
    Allow,
    Ask,
    Deny,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PolicyEvalRequest {
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub agent_id: Option<String>,
    pub tool_name: String,
    pub op: PolicyOperation,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub shell_command: Option<String>,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub wait_for_approval: bool,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PolicyEvalDecision {
    pub decision: PolicyDecisionKind,
    pub allowed: bool,
    pub rule_id: Option<String>,
    pub rule_name: Option<String>,
    pub message: String,
    pub matched_target: Option<String>,
    pub approval_id: Option<String>,
    pub grant_id: Option<String>,
    pub remediation: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PendingPolicyApproval {
    pub id: String,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub workspace_id: Option<String>,
    pub session_id: Option<String>,
    pub agent_id: String,
    pub tool_name: String,
    pub op: PolicyOperation,
    pub target: String,
    pub rule_id: String,
    pub rule_name: String,
    pub rule_message: String,
    pub agent_reason: Option<String>,
    pub content_preview: Option<String>,
    pub can_allow_permanently_in_project: bool,
    #[serde(default)]
    pub can_allow_permanently_globally: bool,
    #[ts(type = "number")]
    pub created_at_ms: u64,
    #[ts(type = "number")]
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum PolicyApprovalResolution {
    Once,
    Session,
    ProjectPermanent,
    GlobalPermanent,
    Deny,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ResolvePolicyApprovalParams {
    pub approval_id: String,
    pub resolution: PolicyApprovalResolution,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PolicyGrantRecord {
    pub id: String,
    pub scope: String,
    pub project_id: Option<String>,
    pub session_id: Option<String>,
    pub rule_id: String,
    pub target: String,
    pub op: PolicyOperation,
    pub single_use: bool,
    #[ts(type = "number")]
    pub created_at_ms: u64,
    #[ts(type = "number")]
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PolicyAuditEntry {
    pub id: String,
    pub project_id: Option<String>,
    pub workspace_id: Option<String>,
    pub session_id: Option<String>,
    pub agent_id: String,
    pub tool_name: String,
    pub op: PolicyOperation,
    pub target: String,
    pub decision: PolicyDecisionKind,
    pub rule_id: Option<String>,
    pub message: String,
    pub resolution: Option<String>,
    #[ts(type = "number")]
    pub timestamp_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RepoTrustGateSummary {
    pub config_file: String,
    pub adapter: String,
    pub baseline_file: Option<String>,
    pub enabled_rule_count: u32,
    pub frozen_violation_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RepoTrustStatus {
    pub project_id: String,
    pub repo_root: String,
    pub kit_dir: Option<String>,
    pub kit_version: Option<String>,
    pub hooks_path: Option<String>,
    pub hooks_wired: bool,
    pub has_trust_rules_doc: bool,
    pub gates: Vec<RepoTrustGateSummary>,
    pub total_enabled_rules: u32,
    pub total_frozen_violations: u32,
    pub repo_policy_file: Option<String>,
    pub repo_policy_sha256: Option<String>,
    pub repo_policy_trusted: bool,
    pub repo_policy_rule_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AgentPolicyBrokerInfo {
    pub running: bool,
    pub url: Option<String>,
    pub supported_agents: Vec<String>,
    pub sandbox_available: bool,
    pub sandbox_engine: String,
    pub auto_inject_supported_agents: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PolicyHookSnippet {
    pub agent_id: String,
    pub config_path_hint: String,
    pub snippet: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PolicyHookInstallResult {
    pub agent_id: String,
    pub target_path: String,
    pub backup_path: Option<String>,
    pub already_installed: bool,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PolicyViolationAlert {
    pub id: String,
    pub project_id: String,
    pub workspace_id: String,
    pub path: String,
    pub rule_id: String,
    pub rule_name: String,
    pub action: PolicyAction,
    pub message: String,
    #[ts(type = "number")]
    pub timestamp_ms: u64,
}
