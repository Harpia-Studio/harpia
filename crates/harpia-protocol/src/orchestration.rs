use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

// ---------------------------------------------------------------------------
// Phase 7.1: Multi-Agent Orchestration, DAG & Peer Guards
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum RunPhase {
    Decomposing,
    Dispatching,
    Monitoring,
    Merging,
    Done,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum TaskStatus {
    Pending,
    Ready,
    Dispatched,
    Completed,
    Failed,
    Blocked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum DispatchState {
    Starting,
    Ready,
    Succeeded,
    Failed,
    Stopping,
    Stopped,
    Abandoned,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum MessageType {
    Status,
    Dispatch,
    WorkerDone,
    MergeReady,
    Escalation,
    Handoff,
    DecisionGate,
    Question,
    Heartbeat,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum MessagePriority {
    Normal,
    High,
    Urgent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum PermissionRank {
    Plan = 0,
    Ask = 1,
    AcceptEdits = 2,
    Auto = 3,
    FullAccess = 4,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum PeerGuardDecision {
    Allow,
    RequireApproval,
    Block,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PeerGuardResult {
    pub decision: PeerGuardDecision,
    pub reason: String,
    pub rule_id: String,
    pub envelope_body: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct OrchestrationRun {
    pub id: String,
    pub objective: String,
    pub workspace_id: String,
    pub coordinator_handle: String,
    pub phase: RunPhase,
    pub concurrency_cap: u32,
    #[ts(type = "number")]
    pub consumer_generation: u64,
    #[ts(type = "number")]
    pub created_at_ms: u64,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct OrchestrationTask {
    pub id: String,
    pub run_id: String,
    pub title: String,
    pub spec: String,
    pub status: TaskStatus,
    pub deps: Vec<String>,
    pub failure_count: u32,
    pub depth: u32,
    pub assignee_handle: Option<String>,
    pub result: Option<String>,
    #[ts(type = "number")]
    pub created_at_ms: u64,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct WorkerDispatch {
    pub dispatch_id: String,
    pub run_id: String,
    pub task_id: String,
    pub workspace_id: String,
    pub assignee_handle: String,
    pub state: DispatchState,
    pub depth: u32,
    #[ts(type = "number")]
    pub created_at_ms: u64,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct MailboxMessage {
    pub id: String,
    #[ts(type = "number")]
    pub sequence: u64,
    pub run_id: String,
    pub from_handle: String,
    pub to_handle: String,
    pub msg_type: MessageType,
    pub priority: MessagePriority,
    pub subject: String,
    pub body: String,
    pub sanitized: bool,
    pub read: bool,
    #[ts(type = "number")]
    pub created_at_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum GateStatus {
    Pending,
    Resolved,
    Timeout,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DecisionGate {
    pub id: String,
    pub run_id: String,
    pub task_id: Option<String>,
    pub question: String,
    pub options: Vec<String>,
    pub status: GateStatus,
    pub resolution: Option<String>,
    #[ts(type = "number")]
    pub created_at_ms: u64,
    #[ts(type = "number | null")]
    pub resolved_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CreateRunParams {
    pub objective: String,
    pub workspace_id: String,
    pub coordinator_handle: Option<String>,
    pub concurrency_cap: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CreateTaskParams {
    pub run_id: String,
    pub title: String,
    pub spec: String,
    pub deps: Option<Vec<String>>,
    pub depth: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DispatchTaskParams {
    pub run_id: String,
    pub task_id: String,
    pub workspace_id: String,
    pub assignee_handle: String,
    pub base_drift_commits: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct WorkerDoneParams {
    pub run_id: String,
    pub task_id: String,
    pub dispatch_id: String,
    pub assignee_handle: String,
    pub succeeded: bool,
    pub subject: String,
    pub body: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SendMailParams {
    pub run_id: String,
    pub from_handle: String,
    pub to_handle: String,
    pub from_workspace_id: String,
    pub to_workspace_id: String,
    pub sender_rank: PermissionRank,
    pub target_rank: PermissionRank,
    pub msg_type: MessageType,
    pub priority: Option<MessagePriority>,
    pub subject: String,
    pub body: String,
    /// Single-use, server-minted, payload-bound approval grant (never a client boolean)
    pub approval_grant: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ResolveGateParams {
    pub gate_id: String,
    pub resolution: String,
}

// ---------------------------------------------------------------------------
// Phase 7.2: Autonomous Bots, Memory Tidy-Up, Items & Groups
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BotProfile {
    pub id: String,
    pub name: String,
    pub folder: String,
    pub home_path: String,
    pub persona: String,
    pub default_agent_id: String,
    #[ts(type = "number")]
    pub created_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CreateBotParams {
    pub name: String,
    pub folder: Option<String>,
    pub persona: Option<String>,
    pub default_agent_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct MemorySnapshotLine {
    pub line_no: u32,
    pub anchor: String,
    pub text: String,
    pub protected: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case", tag = "op")]
#[ts(export)]
pub enum MemoryTidyOp {
    Merge {
        anchors: Vec<String>,
        replacement: String,
    },
    Retire {
        anchor: String,
    },
    Demote {
        anchor: String,
        topic: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ApplyMemoryTidyParams {
    pub bot_id: String,
    pub ops: Vec<MemoryTidyOp>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct MemoryTidyResult {
    pub history_id: String,
    pub applied_ops: u32,
    pub lines_before: u32,
    pub lines_after: u32,
    pub archived_lines: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum BotItemStatus {
    Planned,
    Working,
    Waiting,
    NeedsYou,
    Done,
    Canceled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BotItem {
    pub id: String,
    pub bot_id: String,
    pub title: String,
    pub status: BotItemStatus,
    pub version: u32,
    pub ask_prompt: Option<String>,
    pub ask_options: Vec<String>,
    pub linked_ref: Option<String>,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CreateBotItemParams {
    pub bot_id: String,
    pub title: String,
    pub ask_prompt: Option<String>,
    pub ask_options: Option<Vec<String>>,
    pub linked_ref: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UpdateBotItemParams {
    pub id: String,
    pub expected_version: u32,
    pub status: Option<BotItemStatus>,
    pub ask_prompt: Option<String>,
    pub linked_ref: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BotGroup {
    pub id: String,
    pub name: String,
    pub member_bot_ids: Vec<String>,
    #[ts(type = "number")]
    pub stopped_through_sequence: u64,
    #[ts(type = "number")]
    pub created_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BotGroupMessage {
    pub id: String,
    pub group_id: String,
    #[ts(type = "number")]
    pub sequence: u64,
    pub root_request_id: String,
    pub sender: String,
    pub body: String,
    pub mentioned_bots: Vec<String>,
    #[ts(type = "number")]
    pub created_at_ms: u64,
}

// ---------------------------------------------------------------------------
// Phase 7.3: Automations & Event Triggers
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum AutomationScheduleKind {
    Cron,
    Interval,
    Once,
    Event,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum AutomationEventKind {
    SlackMentioned,
    SlackMessage,
    SlackReaction,
    GithubPrOpened,
    GithubCiFailed,
    GithubReviewRequested,
    GithubWorkflowFinished,
    GithubSecurityAlert,
    LinearAssigned,
    LinearMentioned,
    LinearIssueCreated,
    LinearIssueMoved,
    WebhookCall,
    GmailNewEmail,
    CalendarStartingSoon,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum AutomationRunStatus {
    Queued,
    Dispatching,
    Completed,
    Failed,
    SkippedUnavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AutomationSpec {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub schedule_kind: AutomationScheduleKind,
    pub cron_expr: Option<String>,
    #[ts(type = "number | null")]
    pub interval_secs: Option<u64>,
    #[ts(type = "number | null")]
    pub once_deadline_ms: Option<u64>,
    pub event_kind: Option<AutomationEventKind>,
    pub filter_text_contains: Option<String>,
    pub filter_from_owner_only: bool,
    pub target_workspace_id: Option<String>,
    pub target_bot_id: Option<String>,
    pub prompt: String,
    #[ts(type = "number | null")]
    pub last_run_at_ms: Option<u64>,
    #[ts(type = "number")]
    pub created_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CreateAutomationParams {
    pub name: String,
    pub schedule_kind: AutomationScheduleKind,
    pub cron_expr: Option<String>,
    #[ts(type = "number | null")]
    pub interval_secs: Option<u64>,
    #[ts(type = "number | null")]
    pub once_deadline_ms: Option<u64>,
    pub event_kind: Option<AutomationEventKind>,
    pub filter_text_contains: Option<String>,
    pub filter_from_owner_only: Option<bool>,
    pub target_workspace_id: Option<String>,
    pub target_bot_id: Option<String>,
    pub prompt: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AutomationRunRecord {
    pub id: String,
    pub automation_id: String,
    pub status: AutomationRunStatus,
    pub trigger_summary: String,
    #[ts(type = "number")]
    pub started_at_ms: u64,
    #[ts(type = "number | null")]
    pub finished_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TriggerAutomationEventParams {
    pub event_kind: AutomationEventKind,
    pub text: String,
    pub from_owner: bool,
}

// ---------------------------------------------------------------------------
// Phase 7.4: Issue Trackers (Linear/Jira) & WakaTime Relay
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum TrackerProvider {
    Linear,
    Jira,
    Slack,
    Google,
    Composio,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TrackerWorkspaceConfig {
    pub id: String,
    pub provider: TrackerProvider,
    pub label: String,
    pub base_url: Option<String>,
    /// Name of the Vault secret holding the token (never stores raw secret here)
    pub vault_secret_name: String,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TrackerIssue {
    pub id: String,
    pub workspace_config_id: String,
    pub provider: TrackerProvider,
    pub key: String,
    pub title: String,
    pub description_md: String,
    pub state: String,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum WakaTimeRelayMode {
    Open,
    Selected,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct WakaTimeRelayConfig {
    pub enabled: bool,
    pub mode: WakaTimeRelayMode,
    pub min_interval_secs: u32,
    pub max_interval_secs: u32,
    pub selected_projects: Vec<String>,
    pub primary_projects: Vec<String>,
    pub remote_owned_hosts: Vec<String>,
    pub extra_settings: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct WakaTimeHeartbeat {
    pub id: String,
    pub project: String,
    pub entity: String,
    pub source: String,
    #[ts(type = "number")]
    pub timestamp_ms: u64,
}
