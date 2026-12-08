use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum AgentSurface {
    Tui,
    Structured,
    Acp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum PromptInjectionMode {
    Argv,
    FlagPrompt,
    FlagPromptInteractive,
    FlagInteractive,
    StdinAfterStart,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum ForkCapability {
    Checkpoint,
    Tip,
    Portable,
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AgentCapabilities {
    pub fork: ForkCapability,
    pub copy_conversation: bool,
    pub compact: bool,
    pub rewind: bool,
    pub steering: bool,
    pub supports_multi_account: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AgentDefinition {
    pub id: String,
    pub name: String,
    pub surface: AgentSurface,
    pub detect_cmd: String,
    pub detect_cmd_aliases: Vec<String>,
    pub launch_cmd: Vec<String>,
    pub prompt_injection_mode: PromptInjectionMode,
    pub draft_prompt_flag: Option<String>,
    pub draft_prompt_env_var: Option<String>,
    pub account_home_env_var: Option<String>,
    pub preflight_trust: bool,
    pub suppress_osc_color_query_replies: bool,
    pub capabilities: AgentCapabilities,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DetectedAgentInfo {
    pub definition: AgentDefinition,
    pub installed: bool,
    pub resolved_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LaunchAgentParams {
    pub workspace_id: String,
    pub agent_id: String,
    pub account_id: Option<String>,
    pub prompt: Option<String>,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LaunchAgentResult {
    pub terminal_id: String,
    pub channel_id: u32,
    pub agent_id: String,
    pub account_id: Option<String>,
    pub command: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AgentAccountRecord {
    pub id: String,
    pub provider: String,
    pub label: String,
    pub home_dir: String,
    pub priority: i32,
    pub paused: bool,
    pub is_system_default: bool,
    #[ts(type = "number | null")]
    pub cooldown_until_ms: Option<u64>,
    #[ts(type = "number")]
    pub created_at_ms: u64,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AddAccountParams {
    pub provider: String,
    pub label: String,
    pub home_dir: Option<String>,
    pub is_system_default: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ListAccountsParams {
    pub provider: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PauseAccountParams {
    pub id: String,
    pub paused: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ReorderAccountsParams {
    pub provider: String,
    pub ordered_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AccountSwitchParams {
    pub provider: String,
    pub current_account_id: String,
    pub cut_id: String,
    #[ts(type = "number | null")]
    pub cooldown_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AccountSwitchResult {
    pub switched: bool,
    pub next_account: Option<AgentAccountRecord>,
    pub reason: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum ChatSessionStatus {
    Idle,
    Streaming,
    WaitingApproval,
    Sleeping,
    Archived,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum ChatRole {
    User,
    Assistant,
    System,
    Tool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ChatSessionRecord {
    pub id: String,
    pub workspace_id: String,
    pub agent_id: String,
    pub account_id: Option<String>,
    pub title: String,
    pub status: ChatSessionStatus,
    #[ts(type = "number")]
    pub runtime_fence: u64,
    pub context_epoch: u32,
    #[ts(type = "number")]
    pub token_estimate: u64,
    #[ts(type = "number")]
    pub created_at_ms: u64,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CreateChatSessionParams {
    pub workspace_id: String,
    pub agent_id: String,
    pub account_id: Option<String>,
    pub title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ListChatSessionsParams {
    pub workspace_id: Option<String>,
    pub include_archived: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ChatMessageRecord {
    pub id: String,
    pub session_id: String,
    #[ts(type = "number")]
    pub seq: u64,
    pub epoch: u32,
    pub role: ChatRole,
    pub content: String,
    pub tool_name: Option<String>,
    #[ts(type = "number")]
    pub created_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SendChatMessageParams {
    pub session_id: String,
    pub role: Option<ChatRole>,
    pub content: String,
    pub tool_name: Option<String>,
    pub create_checkpoint: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ChatSessionIdParams {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SetChatStatusParams {
    pub session_id: String,
    pub status: ChatSessionStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ChatQueueItem {
    pub id: String,
    pub session_id: String,
    pub content: String,
    pub position: i32,
    pub paused: bool,
    #[ts(type = "number")]
    pub created_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct EnqueueChatMessageParams {
    pub session_id: String,
    pub content: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum ForkChatMode {
    Checkpoint,
    Tip,
    Portable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ForkChatParams {
    pub session_id: String,
    pub mode: ForkChatMode,
    #[ts(type = "number | null")]
    pub up_to_seq: Option<u64>,
    pub title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ChatSearchParams {
    pub query: String,
    pub workspace_id: Option<String>,
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RewindCheckpointRecord {
    pub id: String,
    pub session_id: String,
    pub workspace_id: String,
    #[ts(type = "number")]
    pub message_seq: u64,
    pub head_commit: Option<String>,
    pub label: String,
    #[ts(type = "number")]
    pub diff_bytes: u64,
    #[ts(type = "number")]
    pub created_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CreateCheckpointParams {
    pub session_id: String,
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RestoreCheckpointParams {
    pub checkpoint_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum ArtifactKind {
    Html,
    Markdown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ArtifactRecord {
    pub id: String,
    pub workspace_id: String,
    pub session_id: Option<String>,
    pub title: String,
    pub kind: ArtifactKind,
    pub content: String,
    pub sha256: String,
    pub published_slug: Option<String>,
    #[ts(type = "number | null")]
    pub expires_at_ms: Option<u64>,
    #[ts(type = "number")]
    pub created_at_ms: u64,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CreateArtifactParams {
    pub workspace_id: String,
    pub session_id: Option<String>,
    pub title: String,
    pub kind: ArtifactKind,
    pub content: String,
    #[ts(type = "number | null")]
    pub expires_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UpdateArtifactParams {
    pub id: String,
    pub title: Option<String>,
    pub content: String,
    pub expected_sha256: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ListArtifactsParams {
    pub workspace_id: Option<String>,
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ArtifactIdParams {
    pub id: String,
}
