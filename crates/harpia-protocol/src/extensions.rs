use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

// ---------------------------------------------------------------------------
// Phase 8.1: Global Agent Rules & AI Memory
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum GlobalRulesAgentTarget {
    Claude,
    Codex,
    Gemini,
    Opencode,
    Copilot,
    QwenCode,
    Droid,
    Amp,
    Pi,
    Goose,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum RulesConflictPolicy {
    Refuse,
    BackupAndReplace,
    ImportAndReplace,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RulesSyncTargetStatus {
    pub target: GlobalRulesAgentTarget,
    pub path: String,
    pub status: String,
    pub sha256: Option<String>,
    pub backup_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SyncGlobalRulesParams {
    pub content: String,
    pub targets: Option<Vec<GlobalRulesAgentTarget>>,
    pub conflict_policy: Option<RulesConflictPolicy>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GlobalRulesSyncResult {
    pub canonical_path: String,
    pub canonical_sha256: String,
    pub targets: Vec<RulesSyncTargetStatus>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct MemoryPageRecord {
    pub slug: String,
    pub title: String,
    pub project_id: Option<String>,
    pub tags: Vec<String>,
    pub content_md: String,
    pub sha256: String,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct WriteMemoryPageParams {
    pub slug: String,
    pub title: String,
    pub project_id: Option<String>,
    pub tags: Option<Vec<String>>,
    pub content_md: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SearchMemoryParams {
    pub query: String,
    pub project_id: Option<String>,
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct MemorySearchHit {
    pub slug: String,
    pub title: String,
    pub snippet: String,
    pub score: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct MemoryLintReport {
    pub total_pages: u32,
    pub empty_pages: Vec<String>,
    pub duplicate_titles: Vec<String>,
}

// ---------------------------------------------------------------------------
// Phase 8.2: Skills & MCP Servers
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum SkillRootKind {
    User,
    Workspace,
    Plugin,
    Bundled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SkillManifest {
    pub name: String,
    pub description: String,
    pub root_kind: SkillRootKind,
    pub path: String,
    pub tree_sha256: String,
    pub file_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct InstallSkillParams {
    pub name: String,
    pub files: BTreeMap<String, String>,
    pub expected_tree_sha256: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum McpTransportKind {
    Http,
    Stdio,
    SharedStdio,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum McpAgentTarget {
    Claude,
    Codex,
    Gemini,
    Opencode,
    Copilot,
    QwenCode,
    Droid,
    Amp,
    Pi,
    Goose,
    Cursor,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct McpServerRecord {
    pub id: String,
    pub name: String,
    pub transport: McpTransportKind,
    pub url: Option<String>,
    pub command: Option<String>,
    pub args: Vec<String>,
    /// Vault secret names (never raw tokens) mapped to env var names
    pub env_secret_refs: BTreeMap<String, String>,
    pub enabled: bool,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AddMcpServerParams {
    pub name: String,
    pub transport: McpTransportKind,
    pub url: Option<String>,
    pub command: Option<String>,
    pub args: Option<Vec<String>>,
    pub env_secret_refs: Option<BTreeMap<String, String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct McpSyncReport {
    pub synced_targets: Vec<McpAgentTarget>,
    pub server_count: u32,
}

// ---------------------------------------------------------------------------
// Phase 8.3: Plugin System (Verification, Capability Consent & Kill-List)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum PluginSourceKind {
    Local,
    Git,
    Dev,
    Community,
    PrivateGit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum PluginCapability {
    ReadWorkspace,
    WriteWorkspace,
    RunTerminal,
    Network,
    Secrets,
    UiPanel,
    McpBridge,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum PluginContributionKind {
    LanguagePack,
    Theme,
    IconTheme,
    Grammar,
    VmRecipe,
    ArtifactPack,
    NewFileTemplate,
    CustomCommand,
    WorkspaceHook,
    StatusBarItem,
    CustomEditor,
    McpSync,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PluginRecord {
    pub id: String,
    pub name: String,
    pub version: String,
    pub source: PluginSourceKind,
    pub content_sha256: String,
    pub requested_capabilities: Vec<PluginCapability>,
    pub granted_capabilities: Vec<PluginCapability>,
    pub contributions: Vec<PluginContributionKind>,
    pub enabled: bool,
    pub revoked: bool,
    #[ts(type = "number")]
    pub installed_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct InstallPluginParams {
    pub id: String,
    pub name: String,
    pub version: String,
    pub source: PluginSourceKind,
    pub content_sha256: String,
    pub expected_sha256: Option<String>,
    pub requested_capabilities: Vec<PluginCapability>,
    pub contributions: Vec<PluginContributionKind>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PluginConsentParams {
    pub plugin_id: String,
    pub capability: PluginCapability,
    pub granted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PluginAuditEvent {
    pub id: String,
    pub plugin_id: String,
    pub action: String,
    pub detail: String,
    #[ts(type = "number")]
    pub timestamp_ms: u64,
}

// ---------------------------------------------------------------------------
// Plugin Sources / Marketplaces & Complete MCP CRUD
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DiscoveredSkillInfo {
    pub name: String,
    pub description: Option<String>,
    pub relative_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DiscoveredPluginInfo {
    pub id: String,
    pub name: String,
    pub display_name: Option<String>,
    pub version: String,
    pub description: Option<String>,
    pub category: Option<String>,
    pub source_id: String,
    pub source_name: String,
    pub relative_path: String,
    pub skills: Vec<DiscoveredSkillInfo>,
    #[ts(type = "number")]
    pub hooks_count: usize,
    pub installed: bool,
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PluginSourceRecord {
    pub id: String,
    pub name: String,
    pub kind: PluginSourceKind,
    pub location: String,
    pub local_path: String,
    pub description: Option<String>,
    pub commit_sha: Option<String>,
    pub plugins: Vec<DiscoveredPluginInfo>,
    #[ts(type = "number")]
    pub last_synced_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AddPluginSourceParams {
    pub location: String,
    pub name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SyncPluginSourceParams {
    pub source_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RemovePluginSourceParams {
    pub source_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct InstallPluginFromSourceParams {
    pub source_id: String,
    pub plugin_name: String,
    pub sync_to_agents: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TogglePluginParams {
    pub plugin_id: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UninstallPluginParams {
    pub plugin_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ToggleMcpServerParams {
    pub id: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RemoveMcpServerParams {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GlobalDiscoveredMcpServer {
    pub name: String,
    pub transport: McpTransportKind,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub url: Option<String>,
    /// Environment variable names only; secret values are never read or returned.
    pub env_keys: Vec<String>,
    pub detected_in: Vec<String>,
    pub managed_by_harpia: bool,
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GlobalDiscoveredSource {
    pub name: String,
    pub local_path: String,
    pub detected_via: String,
    pub managed_by_harpia: bool,
    pub plugins: Vec<DiscoveredPluginInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GlobalDiscoveredSkill {
    pub name: String,
    pub description: Option<String>,
    pub path: String,
    pub root_label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GlobalDiscoverySnapshot {
    pub sources: Vec<GlobalDiscoveredSource>,
    pub standalone_skills: Vec<GlobalDiscoveredSkill>,
    pub mcp_servers: Vec<GlobalDiscoveredMcpServer>,
}
