use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Trust identity of the caller invoking an RPC method.
///
/// Only the desktop Tauri IPC bridge may construct `CallerKind::HumanUi`.
/// External transports (local control socket, CLI, MCP, remote WebSocket)
/// are strictly restricted to non-human caller identities.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum CallerKind {
    HumanUi,
    AgentCli,
    AgentMcp,
    RemotePaired,
}

/// Authenticated caller context attached to every RPC dispatch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CallerContext {
    pub kind: CallerKind,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub agent_name: Option<String>,
    /// Optional single-use approval grant minted after explicit human approval.
    #[serde(default)]
    pub approval_grant_id: Option<String>,
}

impl CallerContext {
    pub fn human_ui() -> Self {
        Self {
            kind: CallerKind::HumanUi,
            session_id: None,
            agent_name: None,
            approval_grant_id: None,
        }
    }

    pub fn agent_cli(agent_name: Option<String>, session_id: Option<String>) -> Self {
        Self {
            kind: CallerKind::AgentCli,
            session_id,
            agent_name,
            approval_grant_id: None,
        }
    }

    pub fn agent_mcp(agent_name: Option<String>, session_id: Option<String>) -> Self {
        Self {
            kind: CallerKind::AgentMcp,
            session_id,
            agent_name,
            approval_grant_id: None,
        }
    }

    pub fn is_human(&self) -> bool {
        self.kind == CallerKind::HumanUi
    }
}

/// Declarative fail-closed policy tier governing agent access to an RPC method.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AgentPolicyTier {
    /// Tier 0: read-only inspection, metadata queries, safe UI navigation.
    AutoAllow,
    /// Tier 1: normal workspace/editor/UI mutations (allowed for local agents).
    WorkspaceScoped,
    /// Tier 2: sensitive actions requiring explicit human approval in the desktop modal.
    RequireHumanApproval,
    /// Tier 2+: high-risk actions (Vault, security policies, pairing) requiring
    /// explicit human approval PLUS a strong 2FA challenge code in the modal.
    #[serde(rename = "require_strong_2fa")]
    RequireStrong2Fa,
    /// Tier 3: structurally forbidden for AI agents even if the user tries to approve
    /// (e.g. reading secret plaintext, disabling guards/scrubber, self-approving modals).
    HardDeny,
}

/// Public policy entry describing how an RPC method is governed for agents.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PolicyRuleEntry {
    pub method: String,
    pub tier: AgentPolicyTier,
    pub reason: String,
}

/// Lifecycle state of a human-in-the-loop approval request.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ApprovalStatus {
    Pending,
    Approved,
    Denied,
    Expired,
}

/// Metadata describing a human-filled secret request where the AI asks the user
/// to type a secret value directly into the protected modal without the AI ever seeing it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SecretFillSpec {
    pub name: String,
    pub scope: String,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub folder_path: Option<String>,
    #[serde(default)]
    pub stage: Option<String>,
    pub reason: String,
}

/// Public record of a pending or resolved human approval request.
///
/// Never includes raw secret values.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ApprovalRequestRecord {
    pub id: String,
    pub method: String,
    pub tier: AgentPolicyTier,
    pub caller_kind: CallerKind,
    #[serde(default)]
    pub caller_agent: Option<String>,
    #[serde(default)]
    pub caller_session_id: Option<String>,
    pub summary: String,
    pub payload_sha256: String,
    pub requires_strong_2fa: bool,
    /// 6-digit challenge code shown ONLY to the HumanUi modal (redacted for agent callers).
    #[serde(default)]
    pub challenge_code: Option<String>,
    #[ts(type = "number")]
    pub created_at_ms: u64,
    #[ts(type = "number")]
    pub expires_at_ms: u64,
    pub status: ApprovalStatus,
    #[serde(default)]
    pub resolution_reason: Option<String>,
    #[serde(default)]
    pub secret_fill_spec: Option<SecretFillSpec>,
}

/// Params for `control.approval.resolve` (strictly `HumanUi` only).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ApprovalResolveParams {
    pub request_id: String,
    pub approve: bool,
    /// Required when `requires_strong_2fa` is true and `approve` is true.
    #[serde(default)]
    pub confirmation_code: Option<String>,
    /// Only accepted for `secret_fill_spec` requests from `HumanUi`. Stored directly
    /// into `HostSecretStore` and zeroized immediately; never returned to any caller.
    #[serde(default)]
    pub secret_value: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
}

/// Result of `control.approval.resolve`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ApprovalResolveResult {
    pub request_id: String,
    pub status: ApprovalStatus,
    #[serde(default)]
    pub grant_id: Option<String>,
    pub secret_stored: bool,
}

/// Params for `control.approval.list`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ApprovalListParams {
    #[serde(default)]
    pub pending_only: bool,
}

/// Params for `control.approval.wait`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ApprovalWaitParams {
    pub request_id: String,
    #[serde(default)]
    #[ts(type = "number | null")]
    pub timeout_ms: Option<u64>,
}

/// Result of `control.approval.wait`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ApprovalWaitResult {
    pub request_id: String,
    pub status: ApprovalStatus,
    #[serde(default)]
    pub grant_id: Option<String>,
    pub timed_out: bool,
}

/// Params for `vault.secret.requestFromUser` (Human-Filled Secret flow).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RequestSecretFromUserParams {
    pub name: String,
    /// "global" | "project" | "folder"
    #[serde(default = "default_global_scope")]
    pub scope: String,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub folder_path: Option<String>,
    /// "build" | "runtime" | "both"
    #[serde(default)]
    pub stage: Option<String>,
    pub reason: String,
}

fn default_global_scope() -> String {
    "global".to_owned()
}

/// Result of `vault.secret.requestFromUser`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RequestSecretFromUserResult {
    pub request_id: String,
    pub status: ApprovalStatus,
    pub name: String,
    pub scope: String,
    #[ts(type = "number")]
    pub expires_at_ms: u64,
}

/// Live UI snapshot reported by the connected Harpia desktop/web UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UiSnapshot {
    pub active_view: String,
    pub active_workbench_tab: String,
    #[serde(default)]
    pub selected_workspace_id: Option<String>,
    pub app_rail_visible: bool,
    pub sidebar_open: bool,
    pub sidebar_width: u32,
    pub settings_open: bool,
    pub settings_tab: String,
    pub command_palette_open: bool,
    pub locale: String,
    pub approval_modal_open: bool,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

/// Closed, strongly typed catalog of UI actions an agent may dispatch to Harpia UI.
///
/// Arbitrary JS execution, DOM selector clicks, and interactions with the
/// Approval Modal are intentionally absent by design.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export)]
pub enum UiCommandAction {
    SetActiveView {
        view: String,
    },
    SetWorkbenchTab {
        tab: String,
    },
    SelectWorkspace {
        workspace_id: Option<String>,
    },
    NavigateBack,
    NavigateForward,
    SetSidebar {
        open: Option<bool>,
        width: Option<u32>,
    },
    SetAppRail {
        visible: bool,
    },
    OpenSettings {
        tab: Option<String>,
    },
    CloseSettings,
    OpenCommandPalette {
        mode: Option<String>,
    },
    CloseCommandPalette,
    SetLocale {
        locale: String,
    },
    ToggleStatusBarWidget {
        key: String,
    },
    Notify {
        title: String,
        message: String,
        level: Option<String>,
    },
}

/// Params for `ui.dispatch`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UiDispatchParams {
    pub action: UiCommandAction,
    #[serde(default)]
    pub wait_for_ack: bool,
    #[serde(default)]
    #[ts(type = "number | null")]
    pub timeout_ms: Option<u64>,
}

/// Result of `ui.dispatch`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UiDispatchResult {
    pub command_id: String,
    pub dispatched: bool,
    pub acknowledged: bool,
    #[serde(default)]
    pub error: Option<String>,
}

/// Params sent by the UI to acknowledge a `ui.command` push event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UiCommandAckParams {
    pub command_id: String,
    pub ok: bool,
    #[serde(default)]
    pub error: Option<String>,
}

/// Push payload emitted on topic `ui.command`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UiCommandEvent {
    pub command_id: String,
    pub action: UiCommandAction,
    pub caller_kind: CallerKind,
    #[serde(default)]
    pub caller_agent: Option<String>,
}

/// Control endpoint discovery file written by Harpia Desktop (`0o600` in instance_dir).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlEndpointFile {
    pub url: String,
    pub token: String,
    pub pid: u32,
    pub channel: String,
    pub started_at_ms: u64,
}

/// Outcome of a governed CLI or MCP agent RPC call recorded in the live audit feed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ControlAuditOutcome {
    Allowed,
    ApprovalRequired,
    ApprovedAndExecuted,
    PolicyDenied,
    Error,
}

/// Live audit record of who used Harpia via CLI or MCP and what happened.
///
/// Structurally never contains raw secret values.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ControlAuditEntry {
    pub id: String,
    #[ts(type = "number")]
    pub timestamp_ms: u64,
    pub caller_kind: CallerKind,
    #[serde(default)]
    pub caller_agent: Option<String>,
    #[serde(default)]
    pub caller_session_id: Option<String>,
    pub method: String,
    pub tier: AgentPolicyTier,
    pub outcome: ControlAuditOutcome,
    #[ts(type = "number")]
    pub duration_ms: u64,
    pub summary: String,
    #[serde(default)]
    pub approval_grant_id: Option<String>,
}

/// Params for `control.audit.list`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ControlAuditListParams {
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub caller_kind: Option<CallerKind>,
    #[serde(default)]
    pub outcome: Option<ControlAuditOutcome>,
}
