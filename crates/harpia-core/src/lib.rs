pub mod agent_control;
pub mod agent_runner;
pub mod agent_runtime;
pub mod agents_catalog;
pub mod agents_store;
pub mod ai_vault_search;
pub mod automations;
pub mod bots;
pub mod collab;
pub mod connectors;
pub mod db_diagram;
pub mod diagnostics;
pub mod extensions;
pub mod files;
pub mod forges;
pub mod fs_guard;
pub mod git;
pub mod git_scheduler;
pub mod git_workflows;
pub mod hub_manager;
pub mod orchestration;
pub mod os_bridges;
pub mod policy;
pub mod policy_gate;
pub mod profiles;
pub mod remote;
pub mod runtime_loops;
pub mod search;
pub mod ssh_wsl;
pub mod stats;
pub mod storage;
pub mod telemetry;
pub mod ui_icons;
pub mod ui_source_fidelity;
pub mod ui_studio;
pub mod updater;
pub mod watcher;
pub mod workspaces;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

use harpia_cdp::AutomationUiManager;
use harpia_protocol::{
    AccountSwitchParams, AddAccountParams, AddApiKeyParams, AddCliProfileParams, AddProjectParams,
    AgentPolicyTier, AnswerCollabDecisionParams, AppChannel, ApprovalListParams,
    ApprovalResolveParams, ApprovalWaitParams, ApprovalWaitResult, ArtifactIdParams, BinaryError,
    BinaryFrame, CallerContext, CancelCollabDecisionParams, ChatSearchParams, ChatSessionIdParams,
    CleanupRunParams, CliClassifyParams, CliRunParams, CollabDecisionAnsweredEvent,
    CollabFeedbackBundleParams, CollabTopicIdParams, ControlAuditListParams, ControlAuditOutcome,
    CreateArtifactParams, CreateChatSessionParams, CreateCheckpointParams,
    CreateCollabAnnotationParams, CreateCollabTopicParams, CreateMultiWorkspaceParams,
    CreateTerminalParams, CreateWorkspaceParams, DeleteApiKeyParams, DeleteCollabAnnotationParams,
    DeleteScopedSecretParams, DeleteTeamMemberParams, DetachMemberParams, EditorDirtyStateParams,
    EnqueueChatMessageParams, FileGuardCheckParams, ForkChatParams, GitBlameParams,
    GitCommitLogParams, GitCommitParams, GitDiffMode, GitDiffParams, GitStageParams, HostTarget,
    HubConnectionProfile, HubHostStartParams, HubHostUpdatePublicUrlParams, HubPqConnectParams,
    ImportTerminalThemeParams, LaunchAgentParams, LaunchAgentResult, ListAccountsParams,
    ListArtifactsParams, ListAuditParams, ListChatSessionsParams, ListCollabAnnotationsParams,
    ListCollabDecisionsParams, ListCollabMessagesParams, ListCollabTopicsParams, ListDirParams,
    ListScopedSecretsParams, MarkDecisionResumedParams, PROTOCOL_VERSION, PauseAccountParams,
    PingParams, PingResult, PushEvent, ReadTerminalParams, ReadWorkspaceFileParams,
    ReorderAccountsParams, RequestSecretFromUserParams, RequestSecretFromUserResult,
    ResizeTerminalParams, ResolveScopedSecretsParams, RestoreCheckpointParams, RpcErrorCode,
    RpcRequest, RpcResponse, SearchParams, SecretBindingKind, SecretExposure, SecretFillSpec,
    SecretScopeKind, SecretStage, SendChatMessageParams, SendCollabMessageParams,
    SetChatStatusParams, SetScopedSecretParams, SettingsGetParams, SettingsMapResult,
    SettingsSetParams, SettingsSetResult, SubsystemStatus, SudoAddRuleParams,
    SudoApprovalDecisionParams, SudoClassifyParams, SudoDeleteRuleParams, SudoRunParams,
    SudoSetEnabledParams, SudoToggleRuleParams, SudoUnlockParams, SystemInfo, TerminalIdParams,
    UiCommandAckParams, UiCommandEvent, UiDispatchParams, UiDispatchResult, UiSnapshot,
    UiStateGetParams, UiStateGetResult, UiStateSaveParams, UiStateSaveResult, UpdateArtifactParams,
    UpdateCollabAnnotationParams, UpdateCollabTopicParams, UpdateProjectParams,
    UpdateWorkspaceParams, UpsertTeamMemberParams, WaitTerminalParams, WorkspaceIdParams,
    WorkspaceMemberParams, WorkspaceSleepParams, WriteTerminalParams, WriteWorkspaceFileParams,
};
use harpia_pty::{LocalhostWorktreeLabelProxy, PtyError, PtyManager, import_terminal_theme};
use harpia_vault::VaultManager;
use harpia_vault::cli_vault::classify_cli_command;
use harpia_vault::managed_sudo::SudoLifecycleEvent;
use harpia_vault::shield::{
    SandboxPolicyConfig, detect_sandbox_engine, evaluate_file_guard, wrap_command_with_sandbox,
};

use crate::agents_catalog::{
    build_launch_spec, builtin_agent_catalog_ref, detect_installed_agents, find_agent_definition,
};
use crate::agents_store::{AgentJournalStore, AgentStoreError};
use crate::automations::AutomationStore;
use crate::bots::BotStore;
use crate::collab::{AnswerDecisionOutcome, CollabStore, CollabStoreError};
use crate::connectors::{ConnectorStore, jira_adf_to_markdown, markdown_to_jira_adf};
use crate::diagnostics::DiagnosticsEngine;
use crate::extensions::ExtensionsStore;
use crate::files::{
    UnsavedEditorHoldRegistry, list_workspace_dir, read_workspace_file, write_workspace_file,
};
use crate::forges::detect_hosted_review_for_worktree;
use crate::hub_manager::{
    HubHostManager, HubPqClient, clear_hub_connection, load_hub_connection,
    load_or_create_device_pq_identity, save_hub_connection,
};
use crate::orchestration::{ActiveOrchestrationHoldProvider, OrchestrationStore};
use crate::policy::LoadedPolicy;
use crate::policy_gate::{
    AgentPolicyGate, build_policy_hook_snippet, ensure_claude_runtime_settings_file,
    inspect_repo_trust_status, install_agent_hook, resolve_harpia_hook_bin,
    resolve_policy_readonly_paths,
};
use crate::profiles::ProfileRegistry;
use crate::remote::{
    RemoteStore, can_boot_wsl_distro, evaluate_network_source, is_rpc_allowed_for_role,
    linux_path_to_wsl_unc, wsl_unc_to_linux_path,
};
use crate::storage::ProfileStorage;
use crate::workspaces::{SafetyHoldProvider, WorkspaceManager};

type CachedActiveProfileDir = Option<(Option<SystemTime>, PathBuf)>;
type CachedWorkspaceManager = Option<(PathBuf, Arc<WorkspaceManager>)>;
type CachedAgentJournal = Option<(PathBuf, Arc<AgentJournalStore>)>;
type CachedVaultManager = Option<(PathBuf, Arc<VaultManager>)>;
type CachedOrchestrationStore = Option<(PathBuf, Arc<OrchestrationStore>)>;
type CachedBotStore = Option<(PathBuf, Arc<BotStore>)>;
type CachedAutomationStore = Option<(PathBuf, Arc<AutomationStore>)>;
type CachedConnectorStore = Option<(PathBuf, Arc<ConnectorStore>)>;
type CachedExtensionsStore = Option<(PathBuf, Arc<ExtensionsStore>)>;
type CachedRemoteStore = Option<(PathBuf, Arc<RemoteStore>)>;
type CachedPolicyGate = Option<(PathBuf, Arc<AgentPolicyGate>)>;
type CachedCollabStore = Option<(PathBuf, Arc<CollabStore>)>;

struct TerminalSafetyHold {
    pty: Arc<PtyManager>,
}

impl SafetyHoldProvider for TerminalSafetyHold {
    fn hold_reason(&self, workspace_id: &str) -> Result<Option<String>, String> {
        let active = self
            .pty
            .has_active_terminals_for_workspace(workspace_id)
            .map_err(|err| err.to_string())?;
        if active {
            Ok(Some("workspace has active terminal sessions".to_owned()))
        } else {
            Ok(None)
        }
    }
}

pub struct AgentPolicyLaunchContext<'a> {
    pub project_id: &'a str,
    pub workspace_id: &'a str,
    pub ws_path: &'a str,
    pub agent_id: &'a str,
    pub is_pty: bool,
}

struct CachedProjectRootEntry {
    project_id: String,
    project_name: String,
    raw_root: PathBuf,
    canon_root: PathBuf,
}

struct CachedWorkspaceRootEntry {
    workspace_id: String,
    project_id: String,
    project_name: Option<String>,
    raw_path: PathBuf,
    canon_path: PathBuf,
}

struct CachedProjectContextIndex {
    profile_dir: PathBuf,
    refreshed_at: std::time::Instant,
    workspaces: Vec<CachedWorkspaceRootEntry>,
    projects: Vec<CachedProjectRootEntry>,
}

struct LazyAgentJournalHold {
    cache: Arc<Mutex<CachedAgentJournal>>,
    dir: PathBuf,
}

impl SafetyHoldProvider for LazyAgentJournalHold {
    fn hold_reason(&self, workspace_id: &str) -> Result<Option<String>, String> {
        let store = {
            let mut guard = self
                .cache
                .lock()
                .map_err(|_| "agent journal lock poisoned".to_owned())?;
            if let Some((cached_dir, existing)) = guard.as_ref()
                && *cached_dir == self.dir
            {
                Arc::clone(existing)
            } else {
                let opened =
                    Arc::new(AgentJournalStore::open(&self.dir).map_err(|e| e.to_string())?);
                *guard = Some((self.dir.clone(), Arc::clone(&opened)));
                opened
            }
        };
        store.hold_reason(workspace_id)
    }
}

struct LazyOrchestrationHold {
    cache: Arc<Mutex<CachedOrchestrationStore>>,
    dir: PathBuf,
}

impl SafetyHoldProvider for LazyOrchestrationHold {
    fn hold_reason(&self, workspace_id: &str) -> Result<Option<String>, String> {
        let store = {
            let mut guard = self
                .cache
                .lock()
                .map_err(|_| "orchestration store lock poisoned".to_owned())?;
            if let Some((cached_dir, existing)) = guard.as_ref()
                && *cached_dir == self.dir
            {
                Arc::clone(existing)
            } else {
                let opened = Arc::new(
                    OrchestrationStore::open(self.dir.join("orchestration.db"))
                        .map_err(|e| e.to_string())?,
                );
                *guard = Some((self.dir.clone(), Arc::clone(&opened)));
                opened
            }
        };
        ActiveOrchestrationHoldProvider::new(store).hold_reason(workspace_id)
    }
}

type StagedPreviewEntry = (String, [u8; 32], Arc<str>);

#[derive(Clone)]
pub struct HarpiaRuntime {
    channel: AppChannel,
    instance_dir: PathBuf,
    cached_active_profile_dir: Arc<RwLock<CachedActiveProfileDir>>,
    move_intents_recovered: Arc<AtomicBool>,
    workspaces: Arc<Mutex<CachedWorkspaceManager>>,
    agent_journal: Arc<Mutex<CachedAgentJournal>>,
    vault: Arc<Mutex<CachedVaultManager>>,
    orchestration: Arc<Mutex<CachedOrchestrationStore>>,
    bots: Arc<Mutex<CachedBotStore>>,
    automations: Arc<Mutex<CachedAutomationStore>>,
    connectors: Arc<Mutex<CachedConnectorStore>>,
    extensions: Arc<Mutex<CachedExtensionsStore>>,
    remote: Arc<Mutex<CachedRemoteStore>>,
    policy_gate: Arc<Mutex<CachedPolicyGate>>,
    policy_broker_token: String,
    policy_broker_url: Arc<Mutex<Option<String>>>,
    policy_watchers: Arc<Mutex<std::collections::HashSet<String>>>,
    project_context_cache: Arc<std::sync::RwLock<Option<Arc<CachedProjectContextIndex>>>>,
    collab: Arc<Mutex<CachedCollabStore>>,
    automation_ui: Arc<AutomationUiManager>,
    diagnostics: Arc<DiagnosticsEngine>,
    telemetry: Arc<crate::telemetry::TelemetryEngine>,
    pty: Arc<PtyManager>,
    label_proxy: Arc<LocalhostWorktreeLabelProxy>,
    gateway_leases: Arc<harpia_vault::advanced::ApiKeyGatewayLeaseManager>,
    unsaved_editors: Arc<UnsavedEditorHoldRegistry>,
    stats: Arc<crate::stats::StatsCollector>,
    agent_supervisor: Arc<crate::agent_runner::AgentProcessSupervisor>,
    hub_host: Arc<HubHostManager>,
    hub_pq: Arc<Mutex<Option<Arc<HubPqClient>>>>,
    agent_control: Arc<crate::agent_control::AgentControlEngine>,
    preview_server_base_url: Arc<RwLock<Option<String>>>,
    staged_previews: Arc<Mutex<std::collections::VecDeque<StagedPreviewEntry>>>,
    studio_drafts: Arc<Mutex<Option<Vec<harpia_protocol::StudioDraftRecord>>>>,
    event_tx: tokio::sync::broadcast::Sender<PushEvent>,
    event_seq: Arc<AtomicU64>,
}

impl std::fmt::Debug for HarpiaRuntime {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HarpiaRuntime")
            .field("channel", &self.channel)
            .field("instance_dir", &self.instance_dir)
            .finish()
    }
}

impl HarpiaRuntime {
    pub fn from_env() -> Self {
        let channel = AppChannel::from_env();
        let instance_dir = resolve_instance_dir(channel);
        Self::new(channel, instance_dir)
    }

    pub fn new(channel: AppChannel, instance_dir: PathBuf) -> Self {
        let pty = Arc::new(PtyManager::new(instance_dir.clone()));
        let stats = Arc::new(crate::stats::StatsCollector::open(&instance_dir));
        let telemetry = Arc::new(crate::telemetry::TelemetryEngine::new(
            instance_dir.join("telemetry"),
        ));
        crate::telemetry::register_global_telemetry(&telemetry);
        let (event_tx, _) = tokio::sync::broadcast::channel(512);
        Self {
            channel,
            instance_dir,
            cached_active_profile_dir: Arc::new(RwLock::new(None)),
            move_intents_recovered: Arc::new(AtomicBool::new(false)),
            workspaces: Arc::new(Mutex::new(None)),
            agent_journal: Arc::new(Mutex::new(None)),
            vault: Arc::new(Mutex::new(None)),
            orchestration: Arc::new(Mutex::new(None)),
            bots: Arc::new(Mutex::new(None)),
            automations: Arc::new(Mutex::new(None)),
            connectors: Arc::new(Mutex::new(None)),
            extensions: Arc::new(Mutex::new(None)),
            remote: Arc::new(Mutex::new(None)),
            policy_gate: Arc::new(Mutex::new(None)),
            policy_broker_token: format!(
                "{}{}",
                uuid::Uuid::new_v4().simple(),
                uuid::Uuid::new_v4().simple()
            ),
            policy_broker_url: Arc::new(Mutex::new(None)),
            policy_watchers: Arc::new(Mutex::new(std::collections::HashSet::new())),
            project_context_cache: Arc::new(std::sync::RwLock::new(None)),
            collab: Arc::new(Mutex::new(None)),
            automation_ui: Arc::new(AutomationUiManager::new()),
            diagnostics: Arc::new(DiagnosticsEngine::new()),
            telemetry,
            pty,
            label_proxy: Arc::new(LocalhostWorktreeLabelProxy::new()),
            gateway_leases: Arc::new(harpia_vault::advanced::ApiKeyGatewayLeaseManager::new()),
            unsaved_editors: Arc::new(UnsavedEditorHoldRegistry::new()),
            stats,
            agent_supervisor: Arc::new(crate::agent_runner::AgentProcessSupervisor::new()),
            hub_host: Arc::new(HubHostManager::new()),
            hub_pq: Arc::new(Mutex::new(None)),
            agent_control: Arc::new(crate::agent_control::AgentControlEngine::new()),
            preview_server_base_url: Arc::new(RwLock::new(None)),
            staged_previews: Arc::new(Mutex::new(std::collections::VecDeque::new())),
            studio_drafts: Arc::new(Mutex::new(None)),
            event_tx,
            event_seq: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn set_preview_server_base_url(&self, base_url: String) {
        if let Ok(mut guard) = self.preview_server_base_url.write() {
            *guard = Some(base_url.trim_end_matches('/').to_owned());
        }
    }

    pub fn stage_preview_html(&self, html: String) -> (String, Option<String>) {
        use sha2::{Digest, Sha256};

        let mut hasher = Sha256::new();
        hasher.update(html.as_bytes());
        let digest_bytes = hasher.finalize();
        let mut content_hash = [0u8; 32];
        content_hash.copy_from_slice(&digest_bytes);

        let token = if let Ok(mut guard) = self.staged_previews.lock() {
            if let Some(pos) = guard.iter().position(|(_, h, _)| *h == content_hash) {
                if let Some(entry) = guard.remove(pos) {
                    let existing_token = entry.0.clone();
                    guard.push_back(entry);
                    existing_token
                } else {
                    format!(
                        "{}{}",
                        uuid::Uuid::new_v4().simple(),
                        uuid::Uuid::new_v4().simple()
                    )
                }
            } else {
                // 256-bit unguessable token (two UUID v4s = 64 hex chars).
                let tok = format!(
                    "{}{}",
                    uuid::Uuid::new_v4().simple(),
                    uuid::Uuid::new_v4().simple()
                );
                let arc_html: Arc<str> = Arc::from(html);
                guard.push_back((tok.clone(), content_hash, arc_html));
                while guard.len() > 32 {
                    guard.pop_front();
                }
                tok
            }
        } else {
            format!(
                "{}{}",
                uuid::Uuid::new_v4().simple(),
                uuid::Uuid::new_v4().simple()
            )
        };
        let url = self
            .preview_server_base_url
            .read()
            .ok()
            .and_then(|g| g.clone())
            .map(|base| format!("{base}/studio/preview/{token}"));
        (token, url)
    }

    pub fn get_staged_preview_html(&self, token: &str) -> Option<Arc<str>> {
        if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let guard = self.staged_previews.lock().ok()?;
        guard
            .iter()
            .rev()
            .find(|(k, _, _)| {
                crate::agent_control::constant_time_eq(k.as_bytes(), token.as_bytes())
            })
            .map(|(_, _, html)| Arc::clone(html))
    }

    pub fn emit_event(&self, topic: impl Into<String>, payload: serde_json::Value) {
        let seq = self.event_seq.fetch_add(1, Ordering::Relaxed) + 1;
        let evt = PushEvent {
            topic: topic.into(),
            seq,
            timestamp_ms: crate::storage::now_ms(),
            payload,
        };
        let _ = self.event_tx.send(evt);
    }

    pub fn subscribe_events(&self) -> tokio::sync::broadcast::Receiver<PushEvent> {
        self.event_tx.subscribe()
    }

    pub fn pty(&self) -> &Arc<PtyManager> {
        &self.pty
    }

    pub fn telemetry(&self) -> Arc<crate::telemetry::TelemetryEngine> {
        Arc::clone(&self.telemetry)
    }

    pub fn channel(&self) -> AppChannel {
        self.channel
    }

    pub fn instance_dir(&self) -> &PathBuf {
        &self.instance_dir
    }

    pub fn policy_broker_token(&self) -> &str {
        &self.policy_broker_token
    }

    pub fn set_policy_broker_url(&self, url: String) {
        if let Ok(mut guard) = self.policy_broker_url.lock() {
            *guard = Some(url);
        }
    }

    pub fn policy_broker_url(&self) -> Option<String> {
        self.policy_broker_url.lock().ok().and_then(|g| g.clone())
    }

    pub fn policy_gate(&self) -> Result<Arc<AgentPolicyGate>, String> {
        let active_dir = self.active_profile_dir()?;
        let mut guard = self
            .policy_gate
            .lock()
            .map_err(|_| "policy gate lock poisoned".to_owned())?;
        if let Some((cached_dir, existing)) = guard.as_ref()
            && *cached_dir == active_dir
        {
            return Ok(Arc::clone(existing));
        }
        let gate = Arc::new(AgentPolicyGate::open(&active_dir).map_err(|e| e.to_string())?);
        let rt = self.clone();
        gate.set_event_sink(Arc::new(move |topic, payload| {
            rt.emit_event(topic, payload);
        }));
        *guard = Some((active_dir, Arc::clone(&gate)));
        Ok(gate)
    }

    pub fn policy_env_for_workspace(
        &self,
        project_id: &str,
        workspace_id: &str,
        ws_path: &str,
        session_id: &str,
        agent_id: &str,
    ) -> std::collections::BTreeMap<String, String> {
        let mut env = std::collections::BTreeMap::new();
        if let Some(url) = self.policy_broker_url() {
            env.insert("HARPIA_POLICY_URL".to_owned(), url);
            env.insert(
                "HARPIA_POLICY_TOKEN".to_owned(),
                self.policy_broker_token.clone(),
            );
        }
        env.insert("HARPIA_POLICY_PROJECT_ID".to_owned(), project_id.to_owned());
        env.insert(
            "HARPIA_POLICY_WORKSPACE_ID".to_owned(),
            workspace_id.to_owned(),
        );
        env.insert("HARPIA_POLICY_SESSION_ID".to_owned(), session_id.to_owned());
        env.insert("HARPIA_POLICY_AGENT_ID".to_owned(), agent_id.to_owned());
        let tmp_dir = std::path::Path::new(ws_path).join(".harpia").join("tmp");
        env.insert("HARPIA_AGENT_TMP".to_owned(), tmp_dir.display().to_string());
        env
    }

    pub fn evaluate_agent_policy(
        &self,
        req: &harpia_protocol::PolicyEvalRequest,
    ) -> Result<harpia_protocol::PolicyEvalDecision, String> {
        let gate = self.policy_gate()?;
        let (resolved_project_id, repo_root, project_name) = self.resolve_project_context(
            req.project_id.as_deref(),
            req.workspace_id.as_deref(),
            req.cwd.as_deref(),
        );
        let effective_req = if resolved_project_id.is_some()
            && req.project_id.as_deref() != resolved_project_id.as_deref()
        {
            let mut cloned = req.clone();
            cloned.project_id = resolved_project_id;
            cloned
        } else {
            req.clone()
        };
        gate.evaluate(
            &effective_req,
            repo_root.as_deref(),
            project_name.as_deref(),
        )
        .map_err(|e| e.to_string())
    }

    fn invalidate_project_context_cache(&self) {
        if let Ok(mut guard) = self.project_context_cache.write() {
            *guard = None;
        }
    }

    fn load_project_context_index(&self) -> Option<Arc<CachedProjectContextIndex>> {
        const CONTEXT_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(2);
        let active_dir = self.active_profile_dir().ok()?;
        if let Ok(guard) = self.project_context_cache.read()
            && let Some(ref idx) = *guard
            && idx.profile_dir == active_dir
            && idx.refreshed_at.elapsed() < CONTEXT_CACHE_TTL
        {
            return Some(Arc::clone(idx));
        }
        let wm = self.workspaces().ok()?;
        let raw_projects = wm.storage().list_projects().unwrap_or_default();
        let raw_workspaces = wm.storage().list_workspaces(false).unwrap_or_default();

        let mut projects: Vec<CachedProjectRootEntry> = raw_projects
            .iter()
            .map(|p| {
                let raw_root = PathBuf::from(&p.root_path);
                let canon_root =
                    std::fs::canonicalize(&raw_root).unwrap_or_else(|_| raw_root.clone());
                CachedProjectRootEntry {
                    project_id: p.id.clone(),
                    project_name: p.name.clone(),
                    raw_root,
                    canon_root,
                }
            })
            .collect();
        // Sort deepest path first so the first prefix match is always the most specific root.
        projects.sort_by(|a, b| {
            b.canon_root
                .as_os_str()
                .len()
                .cmp(&a.canon_root.as_os_str().len())
        });

        let mut workspaces: Vec<CachedWorkspaceRootEntry> = raw_workspaces
            .into_iter()
            .map(|ws| {
                let raw_path = PathBuf::from(&ws.path);
                let canon_path =
                    std::fs::canonicalize(&raw_path).unwrap_or_else(|_| raw_path.clone());
                let project_name = raw_projects
                    .iter()
                    .find(|p| p.id == ws.project_id)
                    .map(|p| p.name.clone());
                CachedWorkspaceRootEntry {
                    workspace_id: ws.id,
                    project_id: ws.project_id,
                    project_name,
                    raw_path,
                    canon_path,
                }
            })
            .collect();
        workspaces.sort_by(|a, b| {
            b.canon_path
                .as_os_str()
                .len()
                .cmp(&a.canon_path.as_os_str().len())
        });

        let idx = Arc::new(CachedProjectContextIndex {
            profile_dir: active_dir,
            refreshed_at: std::time::Instant::now(),
            workspaces,
            projects,
        });
        if let Ok(mut guard) = self.project_context_cache.write() {
            *guard = Some(Arc::clone(&idx));
        }
        Some(idx)
    }

    /// Resolves `(project_id, repo_root, project_name)` with anti-spoofing reverse `cwd` lookup.
    /// Uses an in-memory canonical root index (2s TTL + mutation invalidation) to avoid per-call
    /// SQLite queries and `O(N)` `fs::canonicalize()` syscalls.
    fn resolve_project_context(
        &self,
        project_id: Option<&str>,
        workspace_id: Option<&str>,
        cwd: Option<&str>,
    ) -> (Option<String>, Option<PathBuf>, Option<String>) {
        let Some(index) = self.load_project_context_index() else {
            return (
                project_id.map(ToOwned::to_owned),
                cwd.map(PathBuf::from),
                None,
            );
        };

        // 1. Reverse-match canonical `cwd` against cached workspaces (sorted deepest-first)
        //    and projects so an agent cannot bypass project policy by unsetting/spoofing env vars.
        if let Some(raw_cwd) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
            let cwd_path = PathBuf::from(raw_cwd);
            let canon_cwd = std::fs::canonicalize(&cwd_path).unwrap_or(cwd_path);

            for ws in &index.workspaces {
                if canon_cwd.starts_with(&ws.canon_path) {
                    return (
                        Some(ws.project_id.clone()),
                        Some(ws.raw_path.clone()),
                        ws.project_name.clone(),
                    );
                }
            }
            for proj in &index.projects {
                if canon_cwd.starts_with(&proj.canon_root) {
                    return (
                        Some(proj.project_id.clone()),
                        Some(proj.raw_root.clone()),
                        Some(proj.project_name.clone()),
                    );
                }
            }
        }

        // 2. Fall back to explicit workspace_id or project_id from the cached index.
        if let Some(ws_id) = workspace_id.map(str::trim).filter(|s| !s.is_empty())
            && let Some(ws) = index.workspaces.iter().find(|w| w.workspace_id == ws_id)
        {
            return (
                Some(ws.project_id.clone()),
                Some(ws.raw_path.clone()),
                ws.project_name.clone(),
            );
        }
        if let Some(pid) = project_id.map(str::trim).filter(|s| !s.is_empty())
            && let Some(proj) = index.projects.iter().find(|p| p.project_id == pid)
        {
            return (
                Some(proj.project_id.clone()),
                Some(proj.raw_root.clone()),
                Some(proj.project_name.clone()),
            );
        }
        (
            project_id.map(ToOwned::to_owned),
            cwd.map(PathBuf::from),
            None,
        )
    }

    fn resolve_project_root_and_name(
        &self,
        project_id: Option<&str>,
        workspace_id: Option<&str>,
        cwd: Option<&str>,
    ) -> (Option<PathBuf>, Option<String>) {
        let (_, root, name) = self.resolve_project_context(project_id, workspace_id, cwd);
        (root, name)
    }

    /// Computes the OS sandbox configuration for a project workspace (self-protection paths +
    /// Harpia's policy store/hooks + project `Deny` protected paths).
    pub fn build_sandbox_policy_for_workspace(
        &self,
        project_id: Option<&str>,
        repo_root: Option<&std::path::Path>,
        is_pty: bool,
        force: bool,
    ) -> Option<SandboxPolicyConfig> {
        let gate = self.policy_gate().ok()?;
        let global = gate.get_global_policy().ok()?;
        if !force && (!global.enabled || !global.os_sandbox_enforce_deny_paths) {
            return None;
        }
        let project = project_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(|pid| gate.get_project_policy(pid).ok());
        let profile_dir = self.active_profile_dir().ok();
        let readonly_paths = resolve_policy_readonly_paths(
            repo_root,
            profile_dir.as_deref(),
            &global,
            project.as_ref(),
        );
        if readonly_paths.is_empty() {
            return None;
        }
        Some(SandboxPolicyConfig {
            hidden_dirs: Vec::new(),
            hidden_files: Vec::new(),
            readonly_paths,
            unshare_pid: false,
            unshare_net: false,
            new_session: !is_pty,
        })
    }

    pub fn wrap_command_for_policy_sandbox(
        &self,
        project_id: Option<&str>,
        repo_root: Option<&std::path::Path>,
        is_pty: bool,
        program: &str,
        args: &[String],
    ) -> (String, Vec<String>) {
        if let Some(cfg) =
            self.build_sandbox_policy_for_workspace(project_id, repo_root, is_pty, true)
            && let Some(wrapped) = wrap_command_with_sandbox(&cfg, program, args)
        {
            return wrapped;
        }
        (program.to_owned(), args.to_vec())
    }

    /// Applies Harpia's automatic policy enforcement before launching an AI agent:
    /// 1. Auto-injects runtime hook config (e.g. Claude Code `--settings`) when enabled.
    /// 2. Wraps the command inside the OS sandbox (`bwrap` / `sandbox-exec`) for read-only
    ///    enforcement of self-protection and project `Deny` paths when available.
    /// 3. Starts the background workspace FileWatcher post-write monitor for unhooked agents.
    pub fn prepare_agent_policy_launch(
        &self,
        ctx: &AgentPolicyLaunchContext<'_>,
        program: String,
        mut args: Vec<String>,
    ) -> (String, Vec<String>) {
        let Ok(gate) = self.policy_gate() else {
            return (program, args);
        };
        let Ok(global) = gate.get_global_policy() else {
            return (program, args);
        };
        if !global.enabled {
            return (program, args);
        }

        // 1. Auto-inject PreToolUse hook for agents supporting runtime settings flags.
        if global.auto_inject_hooks
            && ctx.agent_id.eq_ignore_ascii_case("claude")
            && !args.iter().any(|a| a == "--settings")
            && let Ok(profile_dir) = self.active_profile_dir()
        {
            let harpia_bin = resolve_harpia_hook_bin();
            if let Ok(settings_path) =
                ensure_claude_runtime_settings_file(&profile_dir, &harpia_bin)
            {
                args.push("--settings".to_owned());
                args.push(settings_path.display().to_string());
            }
        }

        // 2. Start post-write FileWatcher monitor for unhooked agents.
        if global.post_write_monitor_enabled {
            self.ensure_workspace_policy_watcher(ctx.project_id, ctx.workspace_id, ctx.ws_path);
        }

        // 3. Enforce OS sandbox read-only mounts for self-protection & Deny protected paths.
        if global.os_sandbox_enforce_deny_paths
            && let Some(sandbox_cfg) = self.build_sandbox_policy_for_workspace(
                Some(ctx.project_id),
                Some(std::path::Path::new(ctx.ws_path)),
                ctx.is_pty,
                false,
            )
            && let Some((wrapped_prog, wrapped_args)) =
                wrap_command_with_sandbox(&sandbox_cfg, &program, &args)
        {
            return (wrapped_prog, wrapped_args);
        }

        (program, args)
    }

    pub fn ensure_workspace_policy_watcher(
        &self,
        project_id: &str,
        workspace_id: &str,
        ws_path: &str,
    ) {
        let root = PathBuf::from(ws_path);
        if !root.is_dir() {
            return;
        }
        let Ok(mut watched) = self.policy_watchers.lock() else {
            return;
        };
        if !watched.insert(workspace_id.to_owned()) {
            return;
        }
        drop(watched);

        let rt = self.clone();
        let pid = project_id.to_owned();
        let wid = workspace_id.to_owned();
        std::thread::spawn(move || {
            let Ok((mut watcher, mut rx)) = crate::watcher::NativeFileWatcher::start() else {
                if let Ok(mut w) = rt.policy_watchers.lock() {
                    w.remove(&wid);
                }
                return;
            };
            if watcher.watch_root(&root).is_err() {
                if let Ok(mut w) = rt.policy_watchers.lock() {
                    w.remove(&wid);
                }
                return;
            }
            // Keep `watcher` alive on this dedicated OS thread until the channel closes.
            let _keep_alive = watcher;
            while let Some(batch) = rx.blocking_recv() {
                if let crate::watcher::WatchBatch::Changed(paths) = batch
                    && let Ok(gate) = rt.policy_gate()
                {
                    let _ = gate.evaluate_post_write_paths(&pid, &wid, &root, &paths);
                }
            }
            if let Ok(mut w) = rt.policy_watchers.lock() {
                w.remove(&wid);
            }
        });
    }

    fn peek_active_profile_dir_readonly(&self) -> Option<PathBuf> {
        let index_path = self.instance_dir.join("profiles.json");
        if !index_path.is_file() {
            return None;
        }
        let raw = std::fs::read_to_string(&index_path).ok()?;
        let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
        let active_id = val.get("activeProfileId").and_then(|v| v.as_str())?;
        ProfileRegistry::new(self.instance_dir.clone())
            .profile_data_dir(active_id)
            .ok()
    }

    pub fn workspaces(&self) -> Result<Arc<WorkspaceManager>, String> {
        if self
            .move_intents_recovered
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            let registry = ProfileRegistry::new(self.instance_dir.clone());
            if let Err(err) = registry.recover_pending_move_intents() {
                self.move_intents_recovered.store(false, Ordering::Release);
                return Err(err.to_string());
            }
        }
        let active_dir = self.active_profile_dir()?;

        let mut guard = self
            .workspaces
            .lock()
            .map_err(|_| "runtime workspace lock poisoned".to_owned())?;
        if let Some((cached_dir, existing)) = guard.as_ref()
            && *cached_dir == active_dir
        {
            return Ok(Arc::clone(existing));
        }
        let policy = LoadedPolicy::load_default().map_err(|err| err.to_string())?;
        let store = ProfileStorage::open(&active_dir).map_err(|err| err.to_string())?;
        let wm = Arc::new(WorkspaceManager::with_policy(
            Arc::new(store),
            active_dir.clone(),
            policy,
        ));
        wm.register_safety_hold_provider(Arc::new(TerminalSafetyHold {
            pty: Arc::clone(&self.pty),
        }));
        wm.register_safety_hold_provider(
            Arc::clone(&self.unsaved_editors) as Arc<dyn SafetyHoldProvider>
        );
        wm.register_safety_hold_provider(Arc::new(LazyAgentJournalHold {
            cache: Arc::clone(&self.agent_journal),
            dir: active_dir.clone(),
        }) as Arc<dyn SafetyHoldProvider>);
        wm.register_safety_hold_provider(Arc::new(LazyOrchestrationHold {
            cache: Arc::clone(&self.orchestration),
            dir: active_dir.clone(),
        }) as Arc<dyn SafetyHoldProvider>);
        *guard = Some((active_dir, Arc::clone(&wm)));
        Ok(wm)
    }

    fn profiles_index_mtime(&self) -> Option<SystemTime> {
        std::fs::metadata(self.instance_dir.join("profiles.json"))
            .ok()
            .and_then(|meta| meta.modified().ok())
    }

    fn invalidate_active_profile_cache(&self) {
        if let Ok(mut guard) = self.cached_active_profile_dir.write() {
            *guard = None;
        }
    }

    fn active_profile_dir(&self) -> Result<PathBuf, String> {
        let current_mtime = self.profiles_index_mtime();
        if current_mtime.is_some()
            && let Ok(guard) = self.cached_active_profile_dir.read()
            && let Some((cached_mtime, cached_dir)) = guard.as_ref()
            && *cached_mtime == current_mtime
        {
            return Ok(cached_dir.clone());
        }
        let mtime_before = self.profiles_index_mtime();
        let _ = std::fs::create_dir_all(&self.instance_dir);
        let _ = harpia_vault::sealing::set_dir_mode_0700(&self.instance_dir);
        let registry = ProfileRegistry::new(self.instance_dir.clone());
        let index = registry.load_index().map_err(|err| err.to_string())?;
        let active_dir = registry
            .profile_data_dir(&index.active_profile_id)
            .map_err(|err| err.to_string())?;
        let _ = std::fs::create_dir_all(&active_dir);
        let _ = harpia_vault::sealing::set_dir_mode_0700(&active_dir);
        let mtime_after = self.profiles_index_mtime();
        // Only cache if profiles.json did not change mid-read (avoids pinning old dir to new mtime).
        if mtime_after.is_some()
            && mtime_after == mtime_before
            && let Ok(mut guard) = self.cached_active_profile_dir.write()
        {
            *guard = Some((mtime_after, active_dir.clone()));
        }
        Ok(active_dir)
    }

    fn orchestration_for_dir(
        &self,
        active_dir: &PathBuf,
    ) -> Result<Arc<OrchestrationStore>, String> {
        let mut guard = self
            .orchestration
            .lock()
            .map_err(|_| "orchestration lock poisoned".to_owned())?;
        if let Some((cached_dir, existing)) = guard.as_ref()
            && cached_dir == active_dir
        {
            return Ok(Arc::clone(existing));
        }
        let store = Arc::new(
            OrchestrationStore::open(active_dir.join("orchestration.db"))
                .map_err(|e| e.to_string())?,
        );
        *guard = Some((active_dir.clone(), Arc::clone(&store)));
        Ok(store)
    }

    pub fn orchestration(&self) -> Result<Arc<OrchestrationStore>, String> {
        let active_dir = self.active_profile_dir()?;
        self.orchestration_for_dir(&active_dir)
    }

    pub fn bots(&self) -> Result<Arc<BotStore>, String> {
        let active_dir = self.active_profile_dir()?;
        let mut guard = self
            .bots
            .lock()
            .map_err(|_| "bots lock poisoned".to_owned())?;
        if let Some((cached_dir, existing)) = guard.as_ref()
            && *cached_dir == active_dir
        {
            return Ok(Arc::clone(existing));
        }
        let store = Arc::new(BotStore::open(&active_dir).map_err(|e| e.to_string())?);
        *guard = Some((active_dir, Arc::clone(&store)));
        Ok(store)
    }

    pub fn automations(&self) -> Result<Arc<AutomationStore>, String> {
        let active_dir = self.active_profile_dir()?;
        let mut guard = self
            .automations
            .lock()
            .map_err(|_| "automations lock poisoned".to_owned())?;
        if let Some((cached_dir, existing)) = guard.as_ref()
            && *cached_dir == active_dir
        {
            return Ok(Arc::clone(existing));
        }
        let store = Arc::new(
            AutomationStore::open(active_dir.join("automations.db")).map_err(|e| e.to_string())?,
        );
        *guard = Some((active_dir, Arc::clone(&store)));
        Ok(store)
    }

    pub fn connectors(&self) -> Result<Arc<ConnectorStore>, String> {
        let active_dir = self.active_profile_dir()?;
        let mut guard = self
            .connectors
            .lock()
            .map_err(|_| "connectors lock poisoned".to_owned())?;
        if let Some((cached_dir, existing)) = guard.as_ref()
            && *cached_dir == active_dir
        {
            return Ok(Arc::clone(existing));
        }
        let store = Arc::new(
            ConnectorStore::open(active_dir.join("connectors.db")).map_err(|e| e.to_string())?,
        );
        *guard = Some((active_dir, Arc::clone(&store)));
        Ok(store)
    }

    pub fn extensions(&self) -> Result<Arc<ExtensionsStore>, String> {
        let active_dir = self.active_profile_dir()?;
        let mut guard = self
            .extensions
            .lock()
            .map_err(|_| "extensions lock poisoned".to_owned())?;
        if let Some((cached_dir, existing)) = guard.as_ref()
            && *cached_dir == active_dir
        {
            return Ok(Arc::clone(existing));
        }
        let store = Arc::new(ExtensionsStore::open(&active_dir).map_err(|e| e.to_string())?);
        *guard = Some((active_dir, Arc::clone(&store)));
        Ok(store)
    }

    pub fn remote(&self) -> Result<Arc<RemoteStore>, String> {
        let active_dir = self.active_profile_dir()?;
        let mut guard = self
            .remote
            .lock()
            .map_err(|_| "remote lock poisoned".to_owned())?;
        if let Some((cached_dir, existing)) = guard.as_ref()
            && *cached_dir == active_dir
        {
            return Ok(Arc::clone(existing));
        }
        let store =
            Arc::new(RemoteStore::open(active_dir.join("remote.db")).map_err(|e| e.to_string())?);
        *guard = Some((active_dir, Arc::clone(&store)));
        Ok(store)
    }

    pub fn collab(&self) -> Result<Arc<CollabStore>, String> {
        let active_dir = self.active_profile_dir()?;
        let mut guard = self
            .collab
            .lock()
            .map_err(|_| "collab lock poisoned".to_owned())?;
        if let Some((cached_dir, existing)) = guard.as_ref()
            && *cached_dir == active_dir
        {
            return Ok(Arc::clone(existing));
        }
        let store = Arc::new(CollabStore::open(&active_dir).map_err(|e| e.to_string())?);
        *guard = Some((active_dir, Arc::clone(&store)));
        Ok(store)
    }

    /// Resolves a collaboration decision and emits live push events (used by RPC and HTTP review routes).
    pub fn answer_collab_decision(
        &self,
        params: AnswerCollabDecisionParams,
    ) -> Result<AnswerDecisionOutcome, CollabStoreError> {
        let store = self.collab().map_err(CollabStoreError::InvalidArg)?;
        let outcome = store.answer_decision(params)?;

        if let Ok(val) = serde_json::to_value(&outcome.reply_message) {
            self.emit_event("collab.message.created", val);
        }
        if let Ok(val) = serde_json::to_value(&outcome.topic) {
            self.emit_event("collab.topic.changed", val);
        }
        if let Ok(val) = serde_json::to_value(&outcome.event) {
            self.emit_event("collab.decision.answered", val);
        }

        // If the linked AI session exists in the SQLite journal and auto-resume is enabled,
        // also record the teammate's decision in the session journal for durable history.
        if outcome.event.auto_resume_agent
            && let Some(ref session_id) = outcome.event.linked_session_id
            && let Ok(journal) = self.agent_journal()
            && let Ok(Some(_)) = journal.get_session(session_id)
        {
            let _ = journal.send_message(SendChatMessageParams {
                session_id: session_id.clone(),
                role: Some(harpia_protocol::ChatRole::User),
                content: outcome.event.resume_prompt.clone(),
                tool_name: None,
                create_checkpoint: Some(false),
            });
        }

        Ok(outcome)
    }

    fn agent_journal_for_dir(
        &self,
        active_dir: &PathBuf,
    ) -> Result<Arc<AgentJournalStore>, String> {
        let mut guard = self
            .agent_journal
            .lock()
            .map_err(|_| "agent journal lock poisoned".to_owned())?;
        if let Some((cached_dir, existing)) = guard.as_ref()
            && cached_dir == active_dir
        {
            return Ok(Arc::clone(existing));
        }
        let store = Arc::new(AgentJournalStore::open(active_dir).map_err(|e| e.to_string())?);
        *guard = Some((active_dir.clone(), Arc::clone(&store)));
        Ok(store)
    }

    pub fn agent_journal(&self) -> Result<Arc<AgentJournalStore>, String> {
        let active_dir = self.active_profile_dir()?;
        self.agent_journal_for_dir(&active_dir)
    }

    pub fn vault(&self) -> Result<Arc<VaultManager>, String> {
        let active_dir = self.active_profile_dir()?;
        let mut guard = self
            .vault
            .lock()
            .map_err(|_| "vault lock poisoned".to_owned())?;
        if let Some((cached_dir, existing)) = guard.as_ref()
            && *cached_dir == active_dir
        {
            return Ok(Arc::clone(existing));
        }
        let vm = Arc::new(VaultManager::open(&active_dir).map_err(|e| e.to_string())?);
        let tx = self.event_tx.clone();
        let seq_counter = Arc::clone(&self.event_seq);
        vm.managed_sudo.set_event_hook(Arc::new(move |evt| {
            let (topic, payload) = match evt {
                SudoLifecycleEvent::ApprovalRequested(req) => {
                    ("vault.sudo.approval_requested", serde_json::json!(req))
                }
                SudoLifecycleEvent::ApprovalResolved { id, approved } => (
                    "vault.sudo.approval_resolved",
                    serde_json::json!({ "id": id, "approved": approved }),
                ),
                SudoLifecycleEvent::SessionChanged {
                    enabled,
                    unlocked,
                    expires_at_ms,
                } => (
                    "vault.sudo.session_changed",
                    serde_json::json!({ "enabled": enabled, "unlocked": unlocked, "expiresAtMs": expires_at_ms }),
                ),
            };
            let seq = seq_counter.fetch_add(1, Ordering::Relaxed) + 1;
            let _ = tx.send(PushEvent {
                topic: topic.to_owned(),
                seq,
                timestamp_ms: crate::storage::now_ms(),
                payload,
            });
        }));
        *guard = Some((active_dir, Arc::clone(&vm)));
        Ok(vm)
    }

    pub fn reload_workspaces(&self) {
        self.invalidate_active_profile_cache();
        self.move_intents_recovered.store(false, Ordering::Release);
        if let Ok(mut guard) = self.workspaces.lock() {
            *guard = None;
        }
        if let Ok(mut guard) = self.agent_journal.lock() {
            *guard = None;
        }
        if let Ok(mut guard) = self.vault.lock() {
            *guard = None;
        }
        if let Ok(mut guard) = self.collab.lock() {
            *guard = None;
        }
        if let Ok(mut guard) = self.orchestration.lock() {
            *guard = None;
        }
        if let Ok(mut guard) = self.bots.lock() {
            *guard = None;
        }
        if let Ok(mut guard) = self.automations.lock() {
            *guard = None;
        }
        if let Ok(mut guard) = self.connectors.lock() {
            *guard = None;
        }
        if let Ok(mut guard) = self.extensions.lock() {
            *guard = None;
        }
        if let Ok(mut guard) = self.remote.lock() {
            *guard = None;
        }
    }

    pub fn system_info(&self) -> SystemInfo {
        let id = self.channel.identity();
        SystemInfo {
            app_name: id.product_name,
            app_version: env!("CARGO_PKG_VERSION").to_owned(),
            channel: self.channel,
            identifier: id.identifier,
            protocol_version: PROTOCOL_VERSION,
            instance_dir: self.instance_dir.display().to_string(),
            os: std::env::consts::OS.to_owned(),
            arch: std::env::consts::ARCH.to_owned(),
            pid: std::process::id(),
            subsystems: vec![
                SubsystemStatus {
                    name: "harpia-core".to_owned(),
                    ready: true,
                    detail:
                        "SQLite WAL, Git worktree engine, file watcher & workspace lifecycle active"
                            .to_owned(),
                },
                harpia_pty::subsystem_status(),
                harpia_vault::subsystem_status(),
                harpia_cdp::subsystem_status(),
            ],
        }
    }

    /// Pure O(1) in-memory RPCs that never touch disk, SQLite, or subprocesses and can run inline
    /// on the Tokio worker without `spawn_blocking` thread-pool scheduling overhead.
    pub fn is_fast_inline_rpc(method: &str) -> bool {
        matches!(
            method,
            "system.ping"
                | "system.info"
                | "agent.catalog"
                | "control.policy.list"
                | "control.audit.list"
                | "control.approval.list"
                | "agent.acp.dialects"
                | "studio.preview.stage"
                | "studio.playbook.list"
                | "studio.playbook.get"
                | "studio.ui.breakFixtures"
                | "studio.ui.captureScript"
                | "hub.host.status"
                | "hub.pq.status"
        )
    }

    pub fn handle_rpc(&self, req: RpcRequest) -> RpcResponse {
        self.handle_rpc_with_caller(req, CallerContext::human_ui())
    }

    pub fn agent_control(&self) -> &Arc<crate::agent_control::AgentControlEngine> {
        &self.agent_control
    }

    pub fn handle_rpc_with_caller(&self, req: RpcRequest, caller: CallerContext) -> RpcResponse {
        let method = req.method.clone();
        let track_telemetry =
            !method.starts_with("telemetry.") && !method.starts_with("diagnostics.");
        let started_at = std::time::Instant::now();
        let resp = self.handle_rpc_with_caller_inner(req, caller);

        if track_telemetry {
            let duration_ms = started_at.elapsed().as_secs_f64() * 1000.0;
            let ok = resp.error.is_none();
            let message = match &resp.error {
                Some(err) => format!("RPC {method} failed: {}", err.message),
                None => format!("RPC {method} completed in {duration_ms:.2}ms"),
            };
            let attrs = match &resp.error {
                Some(err) => serde_json::json!({
                    "method": method,
                    "errorCode": err.code,
                }),
                None => serde_json::json!({
                    "method": method,
                }),
            };
            let _ = self.telemetry.record_duration(
                harpia_protocol::TelemetrySource::Backend,
                harpia_protocol::TelemetryDomain::Rpc,
                method,
                duration_ms,
                ok,
                message,
                attrs,
            );
        }

        resp
    }

    fn handle_rpc_with_caller_inner(&self, req: RpcRequest, caller: CallerContext) -> RpcResponse {
        let needs_audit = !caller.is_human() || req.method == "vault.secret.requestFromUser";
        let started = needs_audit.then(std::time::Instant::now);
        let method_name = if needs_audit {
            req.method.clone()
        } else {
            String::new()
        };
        let decision = if needs_audit {
            Some(crate::agent_control::classify_rpc_policy(
                &req.method,
                &req.params,
            ))
        } else {
            None
        };
        let supplied_grant = if !caller.is_human() {
            req.approval_grant_id
                .clone()
                .or_else(|| caller.approval_grant_id.clone())
        } else {
            None
        };
        let summary_text = if needs_audit {
            crate::agent_control::summarize_rpc_request(&req.method, &req.params)
        } else {
            String::new()
        };

        let record_and_emit = |outcome: ControlAuditOutcome, grant: Option<String>| {
            if needs_audit && let Some(ref dec) = decision {
                let dur = started
                    .map(|s| u64::try_from(s.elapsed().as_millis()).unwrap_or(u64::MAX))
                    .unwrap_or(0);
                let entry = self.agent_control.record_audit_entry(
                    &caller,
                    &method_name,
                    dec.tier,
                    outcome,
                    dur,
                    summary_text.clone(),
                    grant,
                );
                self.emit_event(
                    "control.audit.entry",
                    serde_json::to_value(&entry).unwrap_or_default(),
                );
            }
        };
        if let Some(HostTarget::Remote { id }) = &req.target {
            record_and_emit(ControlAuditOutcome::Error, None);
            return RpcResponse::failure(
                req.id,
                RpcErrorCode::HostUnavailable,
                format!("remote host '{id}' is not connected"),
            );
        }

        // Enforce central fail-closed Agent Control Policy for all non-human callers.
        let mut used_approval_grant: Option<String> = None;
        if !caller.is_human()
            && let Some(ref decision) = decision
        {
            match decision.tier {
                AgentPolicyTier::AutoAllow | AgentPolicyTier::WorkspaceScoped => {}
                AgentPolicyTier::HardDeny => {
                    record_and_emit(ControlAuditOutcome::PolicyDenied, None);
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::PolicyDenied,
                        format!("policy denied for '{}': {}", req.method, decision.reason),
                    );
                }
                AgentPolicyTier::RequireHumanApproval | AgentPolicyTier::RequireStrong2Fa => {
                    let payload_sha256 =
                        crate::agent_control::compute_payload_sha256(&req.method, &req.params);
                    if let Some(ref grant_id) = supplied_grant {
                        if let Err(err) = self.agent_control.consume_approval_grant(
                            grant_id,
                            &req.method,
                            &payload_sha256,
                        ) {
                            record_and_emit(
                                ControlAuditOutcome::PolicyDenied,
                                Some(grant_id.clone()),
                            );
                            return RpcResponse::failure(
                                req.id,
                                RpcErrorCode::PolicyDenied,
                                format!("invalid approval grant: {err}"),
                            );
                        }
                        used_approval_grant = Some(grant_id.clone());
                    } else {
                        let (full_rec, redacted_rec) = self.agent_control.create_approval_request(
                            &req.method,
                            decision.tier,
                            &caller,
                            summary_text.clone(),
                            payload_sha256,
                            None,
                        );
                        self.emit_event(
                            "approval.requested",
                            serde_json::to_value(&full_rec).unwrap_or_default(),
                        );
                        record_and_emit(ControlAuditOutcome::ApprovalRequired, None);
                        let detail = serde_json::to_string(&redacted_rec)
                            .unwrap_or_else(|_| "human approval required".to_owned());
                        return RpcResponse::failure(
                            req.id,
                            RpcErrorCode::ApprovalRequired,
                            detail,
                        );
                    }
                }
            }
        }

        let response = self.dispatch_rpc_inner(req, &caller);
        let outcome = if !response.ok {
            ControlAuditOutcome::Error
        } else if used_approval_grant.is_some() {
            ControlAuditOutcome::ApprovedAndExecuted
        } else {
            ControlAuditOutcome::Allowed
        };
        record_and_emit(outcome, used_approval_grant);
        response
    }

    fn dispatch_rpc_inner(&self, req: RpcRequest, caller: &CallerContext) -> RpcResponse {
        match req.method.as_str() {
            "system.ping" => self.handle_ping(req),
            "system.info" => serialize_ok(req.id, &self.system_info()),
            "project.list" => self.with_wm(req.id, |wm| wm.list_projects()),
            "project.add" => {
                let res =
                    self.with_wm_params::<AddProjectParams, _>(req, |wm, p| wm.add_project(p));
                self.invalidate_project_context_cache();
                res
            }
            "project.update" => {
                self.with_wm_params::<UpdateProjectParams, _>(req, |wm, p| wm.update_project(p))
            }
            "project.upgradeToGit" => self.with_wm_params::<WorkspaceIdParams, _>(req, |wm, p| {
                wm.upgrade_folder_project_to_git(&p.id)
            }),
            "project.remove" => self.with_wm_params::<WorkspaceIdParams, _>(req, |wm, p| {
                let ws_ids: Vec<String> = wm
                    .list_workspaces(true)
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|w| w.project_id == p.id)
                    .map(|w| w.id)
                    .collect();
                let removed = wm.remove_project(&p.id)?;
                if removed {
                    self.invalidate_project_context_cache();
                    let journal = self.agent_journal().ok();
                    for ws_id in ws_ids {
                        let _ = self.pty.kill_terminals_for_workspace(&ws_id);
                        let _ = self.unsaved_editors.set_dirty_paths(&ws_id, Vec::new());
                        if let Some(ref j) = journal {
                            let _ = j.delete_workspace_data(&ws_id);
                        }
                    }
                }
                Ok(removed)
            }),
            "workspace.list" => self.with_wm(req.id, |wm| wm.list_workspaces(false)),
            "workspace.listDeleted" => self.with_wm(req.id, |wm| wm.list_deleted_workspaces()),
            "workspace.create" => {
                let res = self.with_wm_params::<CreateWorkspaceParams, _>(req, |wm, p| {
                    wm.create_workspace(p)
                });
                self.invalidate_project_context_cache();
                res
            }
            "workspace.createMulti" => {
                let res = self.with_wm_params::<CreateMultiWorkspaceParams, _>(req, |wm, p| {
                    wm.create_multi_workspace(p)
                });
                self.invalidate_project_context_cache();
                res
            }
            "workspace.members" => self.with_wm_params::<WorkspaceIdParams, _>(req, |wm, p| {
                wm.list_workspace_members(&p.id)
            }),
            "workspace.attachMember" => self
                .with_wm_params::<WorkspaceMemberParams, _>(req, |wm, p| {
                    wm.attach_workspace_member(p)
                }),
            "workspace.detachMember" => self
                .with_wm_params::<DetachMemberParams, _>(req, |wm, p| {
                    wm.detach_workspace_member(p)
                }),
            "workspace.update" => {
                self.with_wm_params::<UpdateWorkspaceParams, _>(req, |wm, p| wm.update_workspace(p))
            }
            "workspace.sleep" => self.handle_workspace_sleep(req),
            "workspace.archive" => {
                let res = self.with_wm_params::<WorkspaceIdParams, _>(req, |wm, p| {
                    wm.archive_workspace(&p.id)
                });
                self.invalidate_project_context_cache();
                res
            }
            "workspace.restore" => {
                let res = self.with_wm_params::<WorkspaceIdParams, _>(req, |wm, p| {
                    wm.restore_workspace(&p.id)
                });
                self.invalidate_project_context_cache();
                res
            }
            "workspace.deletePermanent" => {
                let res = self.handle_workspace_delete_permanent(req);
                self.invalidate_project_context_cache();
                res
            }
            "workspace.gitStatus" => self.with_wm_params::<WorkspaceIdParams, _>(req, |wm, p| {
                wm.workspace_git_status(&p.id)
            }),
            "workspace.spaceAnalysis" => self.with_wm(req.id, |wm| wm.space_analysis()),
            "workspace.search" => {
                self.with_wm_params::<SearchParams, _>(req, |wm, p| wm.search_workspace(p))
            }
            "workspace.cleanup" => self.with_wm_params::<CleanupRunParams, _>(req, |wm, p| {
                let report = wm.run_cleanup(p)?;
                if !report.dry_run && !report.removed_ids.is_empty() {
                    let journal = self.agent_journal().ok();
                    for ws_id in &report.removed_ids {
                        let _ = self.unsaved_editors.set_dirty_paths(ws_id, Vec::new());
                        if let Some(ref j) = journal {
                            let _ = j.delete_workspace_data(ws_id);
                        }
                    }
                }
                Ok(report)
            }),
            "profile.list" => {
                let reg = ProfileRegistry::new(self.instance_dir.clone());
                match reg.load_index() {
                    Ok(idx) => serialize_ok(req.id, &idx),
                    Err(err) => {
                        RpcResponse::failure(req.id, RpcErrorCode::InternalError, err.to_string())
                    }
                }
            }
            "profile.create" => {
                #[derive(serde::Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct CreateProfileReq {
                    id: String,
                    name: Option<String>,
                }
                match serde_json::from_value::<CreateProfileReq>(req.params) {
                    Ok(p) => {
                        let reg = ProfileRegistry::new(self.instance_dir.clone());
                        let display = p.name.unwrap_or_else(|| p.id.clone());
                        match reg.create_profile(&p.id, &display) {
                            Ok(entry) => serialize_ok(req.id, &entry),
                            Err(err) => RpcResponse::failure(
                                req.id,
                                RpcErrorCode::InvalidParams,
                                err.to_string(),
                            ),
                        }
                    }
                    Err(err) => {
                        RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err.to_string())
                    }
                }
            }
            "profile.switch" => {
                #[derive(serde::Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct SwitchProfileReq {
                    id: String,
                }
                match serde_json::from_value::<SwitchProfileReq>(req.params) {
                    Ok(p) => {
                        let reg = ProfileRegistry::new(self.instance_dir.clone());
                        match reg.switch_profile(&p.id) {
                            Ok(idx) => {
                                self.invalidate_active_profile_cache();
                                serialize_ok(req.id, &idx)
                            }
                            Err(err) => RpcResponse::failure(
                                req.id,
                                RpcErrorCode::InvalidParams,
                                err.to_string(),
                            ),
                        }
                    }
                    Err(err) => {
                        RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err.to_string())
                    }
                }
            }
            "terminal.list" => match self.pty.list() {
                Ok(list) => serialize_ok(req.id, &list),
                Err(err) => pty_err_response(req.id, err),
            },
            "terminal.create" => {
                let mut params: CreateTerminalParams = match serde_json::from_value(req.params) {
                    Ok(p) => p,
                    Err(err) => {
                        return RpcResponse::failure(
                            req.id,
                            RpcErrorCode::InvalidParams,
                            format!("invalid params for terminal.create: {err}"),
                        );
                    }
                };
                let mut ws_policy_env = std::collections::BTreeMap::new();
                if let Some(ref ws_id) = params.workspace_id {
                    let wm = match self.workspaces() {
                        Ok(wm) => wm,
                        Err(err) => {
                            return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err);
                        }
                    };
                    match wm.storage().get_workspace(ws_id) {
                        Ok(Some(ws)) => {
                            if ws.is_archived || ws.is_sleeping {
                                return RpcResponse::failure(
                                    req.id,
                                    RpcErrorCode::InvalidParams,
                                    format!(
                                        "cannot spawn terminal in sleeping or archived workspace '{ws_id}'"
                                    ),
                                );
                            }
                            let cwd_empty = params
                                .cwd
                                .as_deref()
                                .map(str::trim)
                                .is_none_or(str::is_empty);
                            if cwd_empty {
                                params.cwd = Some(ws.path.clone());
                            }
                            ws_policy_env = self.policy_env_for_workspace(
                                &ws.project_id,
                                &ws.id,
                                &ws.path,
                                &format!("term-{}", uuid::Uuid::new_v4().simple()),
                                "terminal",
                            );
                        }
                        Ok(None) => {
                            return RpcResponse::failure(
                                req.id,
                                RpcErrorCode::InvalidParams,
                                format!("workspace '{ws_id}' not found"),
                            );
                        }
                        Err(err) => {
                            return RpcResponse::failure(
                                req.id,
                                RpcErrorCode::InternalError,
                                err.to_string(),
                            );
                        }
                    }
                }
                let spawn_res = if ws_policy_env.is_empty() {
                    self.pty.spawn(params)
                } else {
                    self.pty.spawn_with_env(params, &ws_policy_env)
                };
                match spawn_res {
                    Ok(info) => serialize_ok(req.id, &info),
                    Err(err) => pty_err_response(req.id, err),
                }
            }
            "terminal.write" => {
                let params: WriteTerminalParams = match serde_json::from_value(req.params) {
                    Ok(p) => p,
                    Err(err) => {
                        return RpcResponse::failure(
                            req.id,
                            RpcErrorCode::InvalidParams,
                            format!("invalid params for terminal.write: {err}"),
                        );
                    }
                };
                match self
                    .pty
                    .write(&params.id, params.data.as_bytes(), params.expected_fg_pgid)
                {
                    Ok(()) => serialize_ok(req.id, &true),
                    Err(err) => pty_err_response(req.id, err),
                }
            }
            "terminal.resize" => {
                let params: ResizeTerminalParams = match serde_json::from_value(req.params) {
                    Ok(p) => p,
                    Err(err) => {
                        return RpcResponse::failure(
                            req.id,
                            RpcErrorCode::InvalidParams,
                            format!("invalid params for terminal.resize: {err}"),
                        );
                    }
                };
                match self.pty.resize(&params.id, params.cols, params.rows) {
                    Ok(()) => serialize_ok(req.id, &true),
                    Err(err) => pty_err_response(req.id, err),
                }
            }
            "terminal.read" => {
                let params: ReadTerminalParams = match serde_json::from_value(req.params) {
                    Ok(p) => p,
                    Err(err) => {
                        return RpcResponse::failure(
                            req.id,
                            RpcErrorCode::InvalidParams,
                            format!("invalid params for terminal.read: {err}"),
                        );
                    }
                };
                let max_bytes = params
                    .max_bytes
                    .map_or(65_536, |v| usize::try_from(v).unwrap_or(65_536));
                match self.pty.read(
                    &params.id,
                    params.offset_bytes,
                    max_bytes,
                    params.strip_ansi.unwrap_or(false),
                ) {
                    Ok(res) => serialize_ok(req.id, &res),
                    Err(err) => pty_err_response(req.id, err),
                }
            }
            "terminal.wait" => {
                let params: WaitTerminalParams = match serde_json::from_value(req.params) {
                    Ok(p) => p,
                    Err(err) => {
                        return RpcResponse::failure(
                            req.id,
                            RpcErrorCode::InvalidParams,
                            format!("invalid params for terminal.wait: {err}"),
                        );
                    }
                };
                let timeout = std::time::Duration::from_millis(params.timeout_ms.unwrap_or(10_000));
                match self.pty.wait(
                    &params.id,
                    params.pattern.as_deref(),
                    params.wait_for_exit.unwrap_or(false),
                    timeout,
                ) {
                    Ok(res) => serialize_ok(req.id, &res),
                    Err(err) => pty_err_response(req.id, err),
                }
            }
            "terminal.kill" => {
                let params: TerminalIdParams = match serde_json::from_value(req.params) {
                    Ok(p) => p,
                    Err(err) => {
                        return RpcResponse::failure(
                            req.id,
                            RpcErrorCode::InvalidParams,
                            format!("invalid params for terminal.kill: {err}"),
                        );
                    }
                };
                match self.pty.kill(&params.id) {
                    Ok(killed) => serialize_ok(req.id, &killed),
                    Err(err) => pty_err_response(req.id, err),
                }
            }
            "terminal.ports" => match self.pty.discover_ports() {
                Ok(ports) => serialize_ok(req.id, &ports),
                Err(err) => pty_err_response(req.id, err),
            },
            "terminal.importTheme" => {
                let params: ImportTerminalThemeParams = match serde_json::from_value(req.params) {
                    Ok(p) => p,
                    Err(err) => {
                        return RpcResponse::failure(
                            req.id,
                            RpcErrorCode::InvalidParams,
                            format!("invalid params for terminal.importTheme: {err}"),
                        );
                    }
                };
                match import_terminal_theme(&params.source, std::path::Path::new(&params.path)) {
                    Ok(theme) => serialize_ok(req.id, &theme),
                    Err(err) => {
                        RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err.to_string())
                    }
                }
            }
            "file.browseHostDir" => {
                let raw_path = req
                    .params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                let home_dir = std::env::var("HOME")
                    .or_else(|_| std::env::var("USERPROFILE"))
                    .unwrap_or_else(|_| "/".to_owned());
                let expanded = if raw_path.is_empty() || raw_path == "~" {
                    std::path::PathBuf::from(&home_dir)
                } else if let Some(rest) = raw_path.strip_prefix("~/") {
                    std::path::PathBuf::from(&home_dir).join(rest)
                } else {
                    std::path::PathBuf::from(raw_path)
                };
                let target = std::fs::canonicalize(&expanded).unwrap_or(expanded);
                match std::fs::read_dir(&target) {
                    Ok(read_dir) => {
                        let mut entries = Vec::new();
                        for entry in read_dir.flatten() {
                            let name = entry.file_name().to_string_lossy().to_string();
                            let sym_meta = std::fs::symlink_metadata(entry.path()).ok();
                            let is_symlink = sym_meta
                                .as_ref()
                                .map(|m| m.file_type().is_symlink())
                                .unwrap_or(false);
                            let is_directory = if is_symlink {
                                std::fs::metadata(entry.path())
                                    .map(|m| m.is_dir())
                                    .unwrap_or(false)
                            } else {
                                sym_meta.map(|m| m.is_dir()).unwrap_or(false)
                            };
                            entries.push(serde_json::json!({
                                "name": name,
                                "isDirectory": is_directory,
                                "isSymlink": is_symlink,
                            }));
                        }
                        entries.sort_by(|a, b| {
                            let ad = a["isDirectory"].as_bool().unwrap_or(false);
                            let bd = b["isDirectory"].as_bool().unwrap_or(false);
                            bd.cmp(&ad).then_with(|| {
                                let an = a["name"].as_str().unwrap_or("").to_lowercase();
                                let bn = b["name"].as_str().unwrap_or("").to_lowercase();
                                an.cmp(&bn)
                            })
                        });
                        let path_flavor = if cfg!(windows) { "win32" } else { "posix" };
                        RpcResponse::success(
                            req.id,
                            serde_json::json!({
                                "resolvedPath": target.to_string_lossy().to_string(),
                                "entries": entries,
                                "pathFlavor": path_flavor,
                            }),
                        )
                    }
                    Err(err) => RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InternalError,
                        format!("Failed to browse {}: {err}", target.display()),
                    ),
                }
            }
            "file.listDir" => self.with_wm_params::<ListDirParams, _>(req, |wm, p| {
                let ws = wm
                    .storage()
                    .get_workspace(&p.workspace_id)?
                    .ok_or_else(|| {
                        crate::workspaces::WorkspaceError::WorkspaceNotFound(p.workspace_id)
                    })?;
                if ws.is_archived {
                    return Err(crate::workspaces::WorkspaceError::ArchivedWorkspace(ws.id));
                }
                Ok(list_workspace_dir(
                    std::path::Path::new(&ws.path),
                    p.relative_path.as_deref(),
                )?)
            }),
            "file.read" => self.with_wm_params::<ReadWorkspaceFileParams, _>(req, |wm, p| {
                let ws = wm
                    .storage()
                    .get_workspace(&p.workspace_id)?
                    .ok_or_else(|| {
                        crate::workspaces::WorkspaceError::WorkspaceNotFound(p.workspace_id)
                    })?;
                if ws.is_archived {
                    return Err(crate::workspaces::WorkspaceError::ArchivedWorkspace(ws.id));
                }
                let max = p.max_bytes.and_then(|v| usize::try_from(v).ok());
                Ok(read_workspace_file(
                    std::path::Path::new(&ws.path),
                    &p.relative_path,
                    max,
                )?)
            }),
            "file.write" => self.with_wm_params::<WriteWorkspaceFileParams, _>(req, |wm, p| {
                let ws = wm
                    .storage()
                    .get_workspace(&p.workspace_id)?
                    .ok_or_else(|| {
                        crate::workspaces::WorkspaceError::WorkspaceNotFound(p.workspace_id)
                    })?;
                if ws.is_archived {
                    return Err(crate::workspaces::WorkspaceError::ArchivedWorkspace(ws.id));
                }
                Ok(write_workspace_file(
                    std::path::Path::new(&ws.path),
                    &p.relative_path,
                    &p.content,
                    p.expected_sha256.as_deref(),
                )?)
            }),
            "editor.setDirty" => {
                let params: EditorDirtyStateParams = match serde_json::from_value(req.params) {
                    Ok(p) => p,
                    Err(err) => {
                        return RpcResponse::failure(
                            req.id,
                            RpcErrorCode::InvalidParams,
                            format!("invalid params for editor.setDirty: {err}"),
                        );
                    }
                };
                match self
                    .unsaved_editors
                    .set_dirty_paths(&params.workspace_id, params.dirty_paths)
                {
                    Ok(()) => serialize_ok(req.id, &true),
                    Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
                }
            }
            "git.changedFiles" => self.with_wm_params::<WorkspaceIdParams, _>(req, |wm, p| {
                let ws = require_active_git_workspace(wm, &p.id)?;
                Ok(wm.git().changed_files(std::path::Path::new(&ws.path))?)
            }),
            "git.diff" => self.with_wm_params::<GitDiffParams, _>(req, |wm, p| {
                let ws = require_active_git_workspace(wm, &p.workspace_id)?;
                let default_base = ws.base_ref.as_deref().filter(|s| !s.trim().is_empty());
                Ok(wm.git().diff(
                    std::path::Path::new(&ws.path),
                    p.relative_path.as_deref(),
                    p.mode.unwrap_or(GitDiffMode::Uncommitted),
                    p.base_ref.as_deref().or(default_base),
                )?)
            }),
            "git.readBlob" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let workspace_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let relative_path = p
                    .get("relativePath")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing relativePath".to_owned())?;
                let rev = p.get("rev").and_then(|v| v.as_str()).unwrap_or("HEAD");
                let wm = rt.workspaces()?;
                let ws = require_active_git_workspace(&wm, workspace_id)
                    .map_err(|e| e.to_string())?;
                let (content, is_binary, exists) = wm
                    .git()
                    .read_blob_at_ref(std::path::Path::new(&ws.path), rev, relative_path)
                    .map_err(|e| e.to_string())?;
                Ok(serde_json::json!({
                    "content": content,
                    "isBinary": is_binary,
                    "exists": exists
                }))
            }),
            "git.stage" => self.with_wm_params::<GitStageParams, _>(req, |wm, p| {
                let ws = require_active_git_workspace(wm, &p.workspace_id)?;
                wm.git().stage_files(
                    std::path::Path::new(&ws.path),
                    &p.paths,
                    p.unstage.unwrap_or(false),
                )?;
                Ok(true)
            }),
            "git.commit" => self.with_wm_params::<GitCommitParams, _>(req, |wm, p| {
                let ws = require_active_git_workspace(wm, &p.workspace_id)?;
                Ok(wm.git().commit(
                    std::path::Path::new(&ws.path),
                    &p.message,
                    p.amend.unwrap_or(false),
                )?)
            }),
            "git.log" => self.with_wm_params::<GitCommitLogParams, _>(req, |wm, p| {
                let ws = require_active_git_workspace(wm, &p.workspace_id)?;
                Ok(wm
                    .git()
                    .commit_log(std::path::Path::new(&ws.path), p.limit.unwrap_or(40))?)
            }),
            "git.blame" => self.with_wm_params::<GitBlameParams, _>(req, |wm, p| {
                let ws = require_active_git_workspace(wm, &p.workspace_id)?;
                Ok(wm
                    .git()
                    .blame_line(std::path::Path::new(&ws.path), &p.relative_path, p.line)?)
            }),
            "git.hostedReview" => self.with_wm_params::<WorkspaceIdParams, _>(req, |wm, p| {
                let ws = require_active_git_workspace(wm, &p.id)?;
                let branch = wm
                    .git()
                    .current_branch(std::path::Path::new(&ws.path))
                    .ok()
                    .flatten();
                Ok(detect_hosted_review_for_worktree(
                    wm.git(),
                    std::path::Path::new(&ws.path),
                    branch.as_deref(),
                ))
            }),
            "agent.catalog" => serialize_ok(req.id, builtin_agent_catalog_ref()),
            "agent.installed" => serialize_ok(req.id, &detect_installed_agents()),
            "agent.launch" => self.handle_agent_launch(req),
            "account.list" => {
                self.with_journal_params::<ListAccountsParams, _>(req, |j, p| j.list_accounts(p))
            }
            "account.add" => {
                self.with_journal_params::<AddAccountParams, _>(req, |j, p| j.add_account(p))
            }
            "account.pause" => {
                self.with_journal_params::<PauseAccountParams, _>(req, |j, p| j.pause_account(p))
            }
            "account.reorder" => self
                .with_journal_params::<ReorderAccountsParams, _>(req, |j, p| j.reorder_accounts(p)),
            "account.remove" => {
                self.with_journal_params::<ArtifactIdParams, _>(req, |j, p| j.remove_account(&p.id))
            }
            "account.switchAfterLimit" => self
                .with_journal_params::<AccountSwitchParams, _>(req, |j, p| {
                    j.switch_account_after_limit(p)
                }),
            "chat.create" => self.handle_chat_create(req),
            "chat.list" => self
                .with_journal_params::<ListChatSessionsParams, _>(req, |j, p| j.list_sessions(p)),
            "chat.messages" => self.with_journal_params::<ChatSessionIdParams, _>(req, |j, p| {
                j.list_messages(&p.session_id)
            }),
            "chat.send" => self.handle_chat_send(req),
            "chat.setStatus" => self.handle_chat_set_status(req),
            "chat.enqueue" => self.handle_chat_enqueue(req),
            "chat.queueList" => self.with_journal_params::<ChatSessionIdParams, _>(req, |j, p| {
                j.list_queue(&p.session_id)
            }),
            "chat.fork" => self.handle_chat_fork(req),
            "chat.search" => {
                self.with_journal_params::<ChatSearchParams, _>(req, |j, p| j.search_messages(p))
            }
            "chat.checkpointCreate" => self.handle_checkpoint_create(req),
            "chat.checkpointList" => self
                .with_journal_params::<ChatSessionIdParams, _>(req, |j, p| {
                    j.list_checkpoints(&p.session_id)
                }),
            "chat.checkpointRestore" => self.handle_checkpoint_restore(req),
            "artifact.create" => self.handle_artifact_create(req),
            "artifact.update" => self.handle_artifact_update(req),
            "artifact.list" => {
                self.with_journal_params::<ListArtifactsParams, _>(req, |j, p| j.list_artifacts(p))
            }
            "artifact.delete" => self.handle_artifact_delete(req),
            "collab.member.list"
            | "collab.topic.list"
            | "collab.topic.create"
            | "collab.topic.update"
            | "collab.topic.markRead"
            | "collab.topic.delete"
            | "collab.message.list"
            | "collab.message.send"
            | "collab.decision.answer"
            | "collab.decision.cancel"
            | "collab.decision.list"
            | "collab.decision.markResumed"
            | "collab.annotation.list"
            | "collab.annotation.create"
            | "collab.annotation.update"
            | "collab.annotation.delete"
            | "collab.feedback.bundle"
                if self.has_active_hub_pq_channel() =>
            {
                self.forward_collab_via_hub_pq(req)
            }
            "collab.member.list" => self.handle_collab_member_list(req),
            "collab.member.upsert" => self.handle_collab_member_upsert(req),
            "collab.member.delete" => self.handle_collab_member_delete(req),
            "collab.topic.list" => self.handle_collab_topic_list(req),
            "collab.topic.create" => self.handle_collab_topic_create(req),
            "collab.topic.update" => self.handle_collab_topic_update(req),
            "collab.topic.markRead" => self.handle_collab_topic_mark_read(req),
            "collab.topic.delete" => self.handle_collab_topic_delete(req),
            "collab.message.list" => self.handle_collab_message_list(req),
            "collab.message.send" => self.handle_collab_message_send(req),
            "collab.decision.answer" => self.handle_collab_decision_answer(req),
            "collab.decision.cancel" => self.handle_collab_decision_cancel(req),
            "collab.decision.list" => self.handle_collab_decision_list(req),
            "collab.decision.markResumed" => self.handle_collab_decision_mark_resumed(req),
            "collab.annotation.list" => self.handle_collab_annotation_list(req),
            "collab.annotation.create" => self.handle_collab_annotation_create(req),
            "collab.annotation.update" => self.handle_collab_annotation_update(req),
            "collab.annotation.delete" => self.handle_collab_annotation_delete(req),
            "collab.feedback.bundle" => self.handle_collab_feedback_bundle(req),
            "hub.host.status" => self.handle_hub_host_status(req),
            "hub.host.start" => self.handle_hub_host_start(req),
            "hub.host.stop" => self.handle_hub_host_stop(req),
            "hub.host.updatePublicUrl" => self.handle_hub_host_update_public_url(req),
            "hub.host.detectTunnels" => self.handle_hub_host_detect_tunnels(req),
            "hub.connection.get" => self.handle_hub_connection_get(req),
            "hub.connection.save" => self.handle_hub_connection_save(req),
            "hub.connection.clear" => self.handle_hub_connection_clear(req),
            "hub.pq.status" => self.handle_hub_pq_status(req),
            "hub.pq.connect" => self.handle_hub_pq_connect(req),
            "hub.pq.disconnect" => self.handle_hub_pq_disconnect(req),
            "hub.pq.rpc" => self.handle_hub_pq_rpc(req),
            "hub.pq.verifyDecision" => self.handle_hub_pq_verify_decision(req),
            "studio.playbook.list" => serialize_ok(req.id, &ui_studio::list_playbooks()),
            "studio.playbook.get" => self.handle_studio_playbook_get(req),
            "studio.skills.sync" => self.handle_studio_skills_sync(req),
            "studio.ui.lint" => self.handle_studio_ui_lint(req),
            "studio.ui.inspect" => self.handle_studio_ui_inspect(req),
            "studio.ui.renderSource" => self.handle_studio_ui_render_source(req),
            "studio.ui.captureScript" => {
                serialize_ok(req.id, &ui_source_fidelity::live_dom_capture_script())
            }
            "studio.ui.captureUrl" => self.handle_studio_ui_capture_url(req),
            "studio.ui.verifyExplore" => self.handle_studio_ui_verify_explore(req),
            "studio.ui.wiring.snapshot" => self.handle_studio_ui_wiring_snapshot(req),
            "studio.ui.wiring.compare" => self.handle_studio_ui_wiring_compare(req),
            "studio.ui.breakFixtures" => serialize_ok(req.id, &ui_studio::break_ui_fixtures()),
            "studio.ui.buildShow" => self.handle_studio_ui_build_show(req),
            "studio.ui.buildExplore" => self.handle_studio_ui_build_explore(req),
            "studio.db.introspect" => self.handle_studio_db_introspect(req),
            "studio.db.diff" => self.handle_studio_db_diff(req),
            "studio.db.renderDiagram" => self.handle_studio_db_render_diagram(req),
            "studio.preview.stage" => self.handle_studio_preview_stage(req),
            "studio.draft.list" => self.handle_studio_draft_list(req),
            "studio.draft.create" => self.handle_studio_draft_create(req),
            "studio.draft.updateAnnotations" => self.handle_studio_draft_update_annotations(req),
            "studio.draft.markShared" => self.handle_studio_draft_mark_shared(req),
            "studio.draft.delete" => self.handle_studio_draft_delete(req),
            "vault.status" => match self.vault() {
                Ok(v) => serialize_ok(req.id, &v.status()),
                Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
            },
            "vault.pqc.status" => match self.vault() {
                Ok(v) => serialize_ok(req.id, &v.pqc_status()),
                Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
            },
            "vault.pqc.identity" => match self.vault() {
                Ok(v) => serialize_ok(req.id, &v.pqc_identity.public_meta()),
                Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
            },
            "vault.audit.verify" => match self.vault() {
                Ok(v) => match v.audit.verify_integrity() {
                    Ok(report) => serialize_ok(req.id, &report),
                    Err(err) => {
                        RpcResponse::failure(req.id, RpcErrorCode::InternalError, err.to_string())
                    }
                },
                Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
            },
            "vault.secret.set" => self.handle_vault_rpc::<SetScopedSecretParams, _>(req, |v, p| {
                let name = p.name.clone();
                let res = v.secrets.set_secret(p).map_err(|e| e.to_string())?;
                let _ = v.audit.record_event("secret", &name, "set", "succeeded", None);
                Ok(res)
            }),
            "vault.secret.list" => {
                self.handle_vault_rpc::<ListScopedSecretsParams, _>(req, |v, p| {
                    v.secrets
                        .list_secrets(p.project_id.as_deref())
                        .map_err(|e| e.to_string())
                })
            }
            "vault.secret.delete" => self
                .handle_vault_rpc::<DeleteScopedSecretParams, _>(req, |v, p| {
                    let id = p.id.clone();
                    let res = v.secrets.delete_secret(&id).map_err(|e| e.to_string())?;
                    let _ = v.audit.record_event("secret", &id, "delete", "succeeded", None);
                    Ok(res)
                }),
            "vault.secret.resolve" => self
                .handle_vault_rpc::<ResolveScopedSecretsParams, _>(req, |v, p| {
                    v.secrets.resolve_summary(&p).map_err(|e| e.to_string())
                }),
            "vault.cli.list" => match self.vault() {
                Ok(v) => match v.cli_vault.list_profiles() {
                    Ok(list) => serialize_ok(req.id, &list),
                    Err(err) => {
                        RpcResponse::failure(req.id, RpcErrorCode::InternalError, err.to_string())
                    }
                },
                Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
            },
            "vault.cli.add" => self.handle_vault_rpc::<AddCliProfileParams, _>(req, |v, p| {
                v.cli_vault.add_profile(p).map_err(|e| e.to_string())
            }),
            "vault.cli.classify" => match serde_json::from_value::<CliClassifyParams>(req.params) {
                Ok(p) => serialize_ok(
                    req.id,
                    &classify_cli_command(p.provider, p.executable.as_deref(), &p.args),
                ),
                Err(err) => RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for vault.cli.classify: {err}"),
                ),
            },
            "vault.cli.run" => self.handle_vault_rpc::<CliRunParams, _>(req, |v, p| {
                if let Some(ref cwd) = p.cwd {
                    let wm = self.workspaces()?;
                    let allowed_roots: Vec<PathBuf> = wm
                        .list_workspaces(false)
                        .map_err(|e| e.to_string())?
                        .into_iter()
                        .map(|w| PathBuf::from(w.path))
                        .collect();
                    crate::fs_guard::resolve_authorized_path(
                        &allowed_roots,
                        std::path::Path::new(cwd),
                    )
                    .map_err(|e| format!("unauthorized cli cwd '{cwd}': {e}"))?;
                }
                v.cli_vault.run_profile(p).map_err(|e| e.to_string())
            }),
            "vault.apikey.list" => match self.vault() {
                Ok(v) => match v.api_keys.list_keys() {
                    Ok(list) => serialize_ok(req.id, &list),
                    Err(err) => {
                        RpcResponse::failure(req.id, RpcErrorCode::InternalError, err.to_string())
                    }
                },
                Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
            },
            "vault.apikey.add" => self.handle_vault_rpc::<AddApiKeyParams, _>(req, |v, p| {
                let name = p.name.clone();
                let res = v.api_keys.add_key(p).map_err(|e| e.to_string())?;
                let _ = v.audit.record_event("api-key", &name, "add", "succeeded", None);
                Ok(res)
            }),
            "vault.apikey.delete" => self.handle_vault_rpc::<DeleteApiKeyParams, _>(req, |v, p| {
                let id = p.id.clone();
                let res = v.api_keys.delete_key(&id).map_err(|e| e.to_string())?;
                let _ = v.audit.record_event("api-key", &id, "delete", "succeeded", None);
                Ok(res)
            }),
            "vault.sandbox.status" => {
                let backend = if cfg!(target_os = "macos") {
                    "seatbelt"
                } else if cfg!(target_os = "linux") {
                    "bubblewrap"
                } else {
                    "appcontainer"
                };
                RpcResponse::success(
                    req.id,
                    serde_json::json!({
                        "enabled": true,
                        "available": true,
                        "platform": std::env::consts::OS,
                        "backend": backend,
                    }),
                )
            }
            "vault.shield.check" => {
                match serde_json::from_value::<FileGuardCheckParams>(req.params) {
                    Ok(p) => serialize_ok(req.id, &evaluate_file_guard(&p)),
                    Err(err) => RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("invalid params for vault.shield.check: {err}"),
                    ),
                }
            }
            "vault.audit.list" => self.handle_vault_rpc::<ListAuditParams, _>(req, |v, p| {
                v.audit
                    .list_recent(usize::try_from(p.limit.unwrap_or(50)).unwrap_or(50))
                    .map_err(|e| e.to_string())
            }),
            // Agent Policy Gate (Trust Pyramid)
            "policy.global.get" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                rt.policy_gate()?
                    .get_global_policy()
                    .map_err(|e| e.to_string())
            }),
            "policy.global.set" => {
                self.handle_m7_rpc::<harpia_protocol::GlobalAgentPolicy, _>(req, |rt, p| {
                    rt.policy_gate()?
                        .set_global_policy(p)
                        .map_err(|e| e.to_string())
                })
            }
            "policy.project.get" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let project_id = p
                    .get("projectId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing projectId".to_owned())?;
                rt.policy_gate()?
                    .get_project_policy(project_id)
                    .map_err(|e| e.to_string())
            }),
            "policy.project.set" => {
                self.handle_m7_rpc::<harpia_protocol::ProjectAgentPolicy, _>(req, |rt, p| {
                    rt.policy_gate()?
                        .set_project_policy(p)
                        .map_err(|e| e.to_string())
                })
            }
            "policy.evaluate" => {
                self.handle_m7_rpc::<harpia_protocol::PolicyEvalRequest, _>(req, |rt, p| {
                    rt.evaluate_agent_policy(&p)
                })
            }
            "policy.request" => {
                self.handle_m7_rpc::<harpia_protocol::PolicyEvalRequest, _>(req, |rt, mut p| {
                    p.wait_for_approval = true;
                    p.tool_name = "harpia_policy_request".to_owned();
                    rt.evaluate_agent_policy(&p)
                })
            }
            "policy.approval.list" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                rt.policy_gate()?
                    .list_pending_approvals()
                    .map_err(|e| e.to_string())
            }),
            "policy.approval.resolve" => {
                self.handle_m7_rpc::<harpia_protocol::ResolvePolicyApprovalParams, _>(
                    req,
                    |rt, p| {
                        let resolved = rt
                            .policy_gate()?
                            .resolve_approval(&p)
                            .map_err(|e| e.to_string())?;
                        Ok(serde_json::json!({ "resolved": resolved }))
                    },
                )
            }
            "policy.grant.list" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let session_id = p.get("sessionId").and_then(|v| v.as_str());
                rt.policy_gate()?
                    .list_grants(session_id)
                    .map_err(|e| e.to_string())
            }),
            "policy.grant.revoke" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let grant_id = p
                    .get("grantId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing grantId".to_owned())?;
                let revoked = rt
                    .policy_gate()?
                    .revoke_grant(grant_id)
                    .map_err(|e| e.to_string())?;
                Ok(serde_json::json!({ "revoked": revoked }))
            }),
            "policy.audit.list" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let project_id = p.get("projectId").and_then(|v| v.as_str());
                let limit = p
                    .get("limit")
                    .and_then(|v| v.as_u64())
                    .and_then(|v| usize::try_from(v).ok())
                    .unwrap_or(100);
                rt.policy_gate()?
                    .list_audit(project_id, limit)
                    .map_err(|e| e.to_string())
            }),
            "policy.repo.inspect" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let project_id = p
                    .get("projectId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing projectId".to_owned())?;
                let (root_opt, _) = rt.resolve_project_root_and_name(Some(project_id), None, None);
                let repo_root = root_opt
                    .ok_or_else(|| format!("project '{project_id}' not found"))?;
                let proj_policy = rt
                    .policy_gate()?
                    .get_project_policy(project_id)
                    .map_err(|e| e.to_string())?;
                Ok(inspect_repo_trust_status(
                    project_id,
                    &repo_root,
                    proj_policy.trusted_repo_policy_sha256.as_deref(),
                ))
            }),
            "policy.repo.import" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let project_id = p
                    .get("projectId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing projectId".to_owned())?;
                let (root_opt, _) = rt.resolve_project_root_and_name(Some(project_id), None, None);
                let repo_root = root_opt
                    .ok_or_else(|| format!("project '{project_id}' not found"))?;
                rt.policy_gate()?
                    .import_repo_policy(project_id, &repo_root)
                    .map_err(|e| e.to_string())
            }),
            "policy.broker.info" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                let url = rt.policy_broker_url();
                let (sandbox_available, sandbox_engine) = detect_sandbox_engine();
                Ok(harpia_protocol::AgentPolicyBrokerInfo {
                    running: url.is_some(),
                    url,
                    supported_agents: vec![
                        "claude".to_owned(),
                        "codex".to_owned(),
                        "gemini".to_owned(),
                        "cursor".to_owned(),
                        "opencode".to_owned(),
                        "antigravity".to_owned(),
                        "copilot".to_owned(),
                        "pi".to_owned(),
                    ],
                    sandbox_available,
                    sandbox_engine,
                    auto_inject_supported_agents: vec!["claude".to_owned()],
                })
            }),
            "policy.hook.snippet" => self.handle_m7_rpc::<serde_json::Value, _>(req, |_, p| {
                let agent_id = p
                    .get("agentId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("claude");
                Ok(build_policy_hook_snippet(agent_id))
            }),
            "policy.hook.install" => self.handle_m7_rpc::<serde_json::Value, _>(req, |_, p| {
                let agent_id = p
                    .get("agentId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing agentId".to_owned())?;
                let bin = resolve_harpia_hook_bin();
                install_agent_hook(agent_id, &bin).map_err(|e| e.to_string())
            }),
            "policy.workspace.scan" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let wm = rt.workspaces()?;
                let ws = wm.get_workspace(ws_id).map_err(|e| e.to_string())?;
                let root = PathBuf::from(&ws.path);
                let changed_paths: Vec<PathBuf> = wm
                    .git()
                    .changed_files(&root)
                    .map(|files| files.into_iter().map(|f| root.join(f.relative_path)).collect())
                    .unwrap_or_default();
                let alerts = rt
                    .policy_gate()?
                    .evaluate_post_write_paths(&ws.project_id, &ws.id, &root, &changed_paths)
                    .map_err(|e| e.to_string())?;
                Ok(alerts)
            }),
            "vault.sudo.status" => match self.vault() {
                Ok(v) => match v.managed_sudo.status() {
                    Ok(st) => serialize_ok(req.id, &st),
                    Err(err) => {
                        RpcResponse::failure(req.id, RpcErrorCode::InternalError, err.to_string())
                    }
                },
                Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
            },
            "vault.sudo.set_enabled" => {
                self.handle_vault_rpc::<SudoSetEnabledParams, _>(req, |v, p| {
                    v.managed_sudo
                        .set_enabled(p.enabled)
                        .map_err(|e| e.to_string())
                })
            }
            "vault.sudo.unlock" => self.handle_vault_rpc::<SudoUnlockParams, _>(req, |v, p| {
                v.managed_sudo
                    .unlock(p.password, p.ttl_seconds)
                    .map_err(|e| e.to_string())
            }),
            "vault.sudo.lock" => match self.vault() {
                Ok(v) => match v.managed_sudo.lock() {
                    Ok(st) => serialize_ok(req.id, &st),
                    Err(err) => {
                        RpcResponse::failure(req.id, RpcErrorCode::InternalError, err.to_string())
                    }
                },
                Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
            },
            "vault.sudo.rules.list" => match self.vault() {
                Ok(v) => match v.managed_sudo.list_rules() {
                    Ok(rules) => serialize_ok(req.id, &rules),
                    Err(err) => {
                        RpcResponse::failure(req.id, RpcErrorCode::InternalError, err.to_string())
                    }
                },
                Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
            },
            "vault.sudo.rules.add" => self.handle_vault_rpc::<SudoAddRuleParams, _>(req, |v, p| {
                v.managed_sudo.add_rule(p).map_err(|e| e.to_string())
            }),
            "vault.sudo.rules.delete" => {
                self.handle_vault_rpc::<SudoDeleteRuleParams, _>(req, |v, p| {
                    v.managed_sudo.delete_rule(&p.id).map_err(|e| e.to_string())
                })
            }
            "vault.sudo.rules.toggle" => {
                self.handle_vault_rpc::<SudoToggleRuleParams, _>(req, |v, p| {
                    v.managed_sudo
                        .toggle_rule(&p.id, p.enabled)
                        .map_err(|e| e.to_string())
                })
            }
            "vault.sudo.classify" => {
                self.handle_vault_rpc::<SudoClassifyParams, _>(req, |v, p| {
                    v.managed_sudo
                        .classify(&p.executable, &p.args)
                        .map_err(|e| e.to_string())
                })
            }
            "vault.sudo.pending.list" => match self.vault() {
                Ok(v) => serialize_ok(req.id, &v.managed_sudo.list_pending_approvals()),
                Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
            },
            "vault.sudo.pending.respond" => {
                self.handle_vault_rpc::<SudoApprovalDecisionParams, _>(req, |v, p| {
                    v.managed_sudo
                        .respond_approval(p)
                        .map_err(|e| e.to_string())
                })
            }
            "vault.sudo.run" => self.handle_vault_rpc::<SudoRunParams, _>(req, |v, p| {
                v.managed_sudo.run(p).map_err(|e| e.to_string())
            }),
            // Milestone 7: Orchestration, Bots, Automations & External Connectors
            "orchestration.run.create" => self
                .handle_m7_rpc::<harpia_protocol::CreateRunParams, _>(req, |rt, p| {
                    rt.orchestration()?.create_run(p).map_err(|e| e.to_string())
                }),
            "orchestration.run.list" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                rt.orchestration()?.list_runs().map_err(|e| e.to_string())
            }),
            "orchestration.task.create" => self
                .handle_m7_rpc::<harpia_protocol::CreateTaskParams, _>(req, |rt, p| {
                    rt.orchestration()?
                        .create_task(p)
                        .map_err(|e| e.to_string())
                }),
            "orchestration.task.list" => {
                self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                    let run_id = p
                        .get("runId")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "missing runId".to_owned())?;
                    rt.orchestration()?
                        .list_tasks(run_id)
                        .map_err(|e| e.to_string())
                })
            }
            "orchestration.task.dispatch" => self
                .handle_m7_rpc::<harpia_protocol::DispatchTaskParams, _>(req, |rt, p| {
                    rt.orchestration()?
                        .dispatch_task(p)
                        .map_err(|e| e.to_string())
                }),
            "orchestration.worker.done" => self
                .handle_m7_rpc::<harpia_protocol::WorkerDoneParams, _>(req, |rt, p| {
                    rt.orchestration()?
                        .report_worker_done(p)
                        .map_err(|e| e.to_string())
                }),
            "orchestration.mail.send" => {
                self.handle_m7_rpc::<harpia_protocol::SendMailParams, _>(req, |rt, p| {
                    rt.orchestration()?
                        .send_peer_mail(p)
                        .map_err(|e| e.to_string())
                })
            }
            "orchestration.mail.list" => {
                self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                    let run_id = p
                        .get("runId")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "missing runId".to_owned())?;
                    let to = p.get("toHandle").and_then(|v| v.as_str());
                    rt.orchestration()?
                        .list_messages(run_id, to)
                        .map_err(|e| e.to_string())
                })
            }
            "orchestration.gate.list" => {
                self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                    let run_id = p
                        .get("runId")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "missing runId".to_owned())?;
                    rt.orchestration()?
                        .list_gates(run_id)
                        .map_err(|e| e.to_string())
                })
            }
            "orchestration.gate.resolve" => self
                .handle_m7_rpc::<harpia_protocol::ResolveGateParams, _>(req, |rt, p| {
                    rt.orchestration()?
                        .resolve_gate(p)
                        .map_err(|e| e.to_string())
                }),
            "bot.create" => self
                .handle_m7_rpc::<harpia_protocol::CreateBotParams, _>(req, |rt, p| {
                    rt.bots()?.create_bot(p).map_err(|e| e.to_string())
                }),
            "bot.list" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                rt.bots()?.list_bots().map_err(|e| e.to_string())
            }),
            "bot.memory.snapshot" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let bot_id = p
                    .get("botId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing botId".to_owned())?;
                rt.bots()?
                    .snapshot_memory(bot_id)
                    .map_err(|e| e.to_string())
            }),
            "bot.memory.tidy" => self
                .handle_m7_rpc::<harpia_protocol::ApplyMemoryTidyParams, _>(req, |rt, p| {
                    rt.bots()?.apply_memory_tidy(p).map_err(|e| e.to_string())
                }),
            "bot.memory.undo" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let bot_id = p
                    .get("botId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing botId".to_owned())?;
                let history_id = p
                    .get("historyId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing historyId".to_owned())?;
                rt.bots()?
                    .undo_memory_tidy(bot_id, history_id)
                    .map_err(|e| e.to_string())?;
                Ok(true)
            }),
            "bot.item.create" => self
                .handle_m7_rpc::<harpia_protocol::CreateBotItemParams, _>(req, |rt, p| {
                    rt.bots()?.create_item(p).map_err(|e| e.to_string())
                }),
            "bot.item.update" => self
                .handle_m7_rpc::<harpia_protocol::UpdateBotItemParams, _>(req, |rt, p| {
                    rt.bots()?.update_item(p).map_err(|e| e.to_string())
                }),
            "bot.item.list" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let bot_id = p
                    .get("botId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing botId".to_owned())?;
                rt.bots()?.list_items(bot_id).map_err(|e| e.to_string())
            }),
            "bot.group.create" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let name = p
                    .get("name")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing name".to_owned())?;
                let members: Vec<String> = match p.get("memberBotIds") {
                    None | Some(serde_json::Value::Null) => Vec::new(),
                    Some(v) => serde_json::from_value(v.clone())
                        .map_err(|e| format!("invalid memberBotIds: {e}"))?,
                };
                rt.bots()?
                    .create_group(name, members)
                    .map_err(|e| e.to_string())
            }),
            "bot.group.halt" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let group_id = p
                    .get("groupId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing groupId".to_owned())?;
                let seq = p
                    .get("throughSequence")
                    .and_then(|v| v.as_u64())
                    .ok_or_else(|| "missing throughSequence".to_owned())?;
                rt.bots()?
                    .halt_group_chain(group_id, seq)
                    .map_err(|e| e.to_string())?;
                Ok(true)
            }),
            "bot.group.post" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let group_id = p
                    .get("groupId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing groupId".to_owned())?;
                let root_id = p
                    .get("rootRequestId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing rootRequestId".to_owned())?;
                let sender = p
                    .get("sender")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing sender".to_owned())?;
                let body = p
                    .get("body")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing body".to_owned())?;
                rt.bots()?
                    .post_group_message(group_id, root_id, sender, body)
                    .map_err(|e| e.to_string())
            }),
            "automation.create" => self
                .handle_m7_rpc::<harpia_protocol::CreateAutomationParams, _>(req, |rt, p| {
                    rt.automations()?.create(p).map_err(|e| e.to_string())
                }),
            "automation.list" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                rt.automations()?.list().map_err(|e| e.to_string())
            }),
            "automation.tick" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let at_ms = p
                    .get("atMs")
                    .and_then(|v| v.as_u64())
                    .unwrap_or_else(crate::storage::now_ms);
                rt.automations()?
                    .evaluate_due_runs(at_ms)
                    .map_err(|e| e.to_string())
            }),
            "automation.triggerEvent" => self
                .handle_m7_rpc::<harpia_protocol::TriggerAutomationEventParams, _>(req, |rt, p| {
                    rt.automations()?
                        .trigger_event(p)
                        .map_err(|e| e.to_string())
                }),
            "automation.runs" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let id = p
                    .get("automationId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing automationId".to_owned())?;
                rt.automations()?.list_runs(id).map_err(|e| e.to_string())
            }),
            "automation.run.complete" => {
                self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                    let run_id = p
                        .get("runId")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "missing runId".to_owned())?;
                    let succeeded = p.get("succeeded").and_then(|v| v.as_bool()).unwrap_or(true);
                    rt.automations()?
                        .complete_run(run_id, succeeded)
                        .map_err(|e| e.to_string())
                })
            }
            "connector.config.add" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let provider: harpia_protocol::TrackerProvider = p
                    .get("provider")
                    .ok_or_else(|| "missing provider".to_owned())
                    .and_then(|v| serde_json::from_value(v.clone()).map_err(|e| e.to_string()))?;
                let label = p
                    .get("label")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing label".to_owned())?;
                let base_url = p
                    .get("baseUrl")
                    .and_then(|v| v.as_str())
                    .map(ToOwned::to_owned);
                let secret = p
                    .get("vaultSecretName")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing vaultSecretName".to_owned())?;
                rt.connectors()?
                    .add_tracker_config(provider, label, base_url, secret)
                    .map_err(|e| e.to_string())
            }),
            "connector.config.list" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                rt.connectors()?
                    .list_tracker_configs()
                    .map_err(|e| e.to_string())
            }),
            "connector.issue.upsert" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let cfg_id = p
                    .get("workspaceConfigId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceConfigId".to_owned())?;
                let provider: harpia_protocol::TrackerProvider = p
                    .get("provider")
                    .ok_or_else(|| "missing provider".to_owned())
                    .and_then(|v| serde_json::from_value(v.clone()).map_err(|e| e.to_string()))?;
                let key = p
                    .get("key")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing key".to_owned())?;
                let title = p
                    .get("title")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing title".to_owned())?;
                let desc = p
                    .get("descriptionMd")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let state = p.get("state").and_then(|v| v.as_str()).unwrap_or("Todo");
                rt.connectors()?
                    .upsert_issue(cfg_id, provider, key, title, desc, state)
                    .map_err(|e| e.to_string())
            }),
            "connector.issue.list" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let cfg_id = p.get("workspaceConfigId").and_then(|v| v.as_str());
                rt.connectors()?
                    .list_issues(cfg_id)
                    .map_err(|e| e.to_string())
            }),
            "connector.jira.mdToAdf" => self.handle_m7_rpc::<serde_json::Value, _>(req, |_, p| {
                let md = p
                    .get("markdown")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing markdown".to_owned())?;
                Ok(markdown_to_jira_adf(md))
            }),
            "connector.jira.adfToMd" => self.handle_m7_rpc::<serde_json::Value, _>(req, |_, p| {
                let adf = p.get("adf").ok_or_else(|| "missing adf".to_owned())?;
                Ok(serde_json::json!({ "markdown": jira_adf_to_markdown(adf) }))
            }),
            "wakatime.heartbeat.record" => {
                self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                    let project = p
                        .get("project")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "missing project".to_owned())?;
                    let entity = p
                        .get("entity")
                        .and_then(|v| v.as_str())
                        .unwrap_or("session");
                    let source = p.get("source").and_then(|v| v.as_str()).unwrap_or("relay");
                    rt.connectors()?
                        .record_wakatime_heartbeat(project, entity, source)
                        .map_err(|e| e.to_string())
                })
            }
            "wakatime.heartbeat.list" => {
                self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                    let limit = p
                        .get("limit")
                        .and_then(|v| v.as_u64())
                        .and_then(|v| u32::try_from(v).ok())
                        .unwrap_or(50);
                    rt.connectors()?
                        .list_wakatime_heartbeats(limit)
                        .map_err(|e| e.to_string())
                })
            }
            // Milestone 8: Global Rules, AI Memory, Skills, MCP Servers & Plugins
            "extensions.discoverGlobal" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                rt.extensions()?
                    .discover_global()
                    .map_err(|e| e.to_string())
            }),
            "rules.read" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                rt.extensions()?
                    .read_global_rules()
                    .map_err(|e| e.to_string())
            }),
            "rules.sync" => {
                self.handle_m7_rpc::<harpia_protocol::SyncGlobalRulesParams, _>(req, |rt, p| {
                    rt.extensions()?
                        .sync_global_rules(p)
                        .map_err(|e| e.to_string())
                })
            }
            "memory.write" => {
                self.handle_m7_rpc::<harpia_protocol::WriteMemoryPageParams, _>(req, |rt, p| {
                    rt.extensions()?
                        .write_memory_page(p)
                        .map_err(|e| e.to_string())
                })
            }
            "memory.read" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let slug = p
                    .get("slug")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing slug".to_owned())?;
                rt.extensions()?
                    .read_memory_page(slug)
                    .map_err(|e| e.to_string())
            }),
            "memory.search" => self
                .handle_m7_rpc::<harpia_protocol::SearchMemoryParams, _>(req, |rt, p| {
                    rt.extensions()?.search_memory(p).map_err(|e| e.to_string())
                }),
            "memory.lint" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                rt.extensions()?.lint_memory().map_err(|e| e.to_string())
            }),
            "skills.install" => self
                .handle_m7_rpc::<harpia_protocol::InstallSkillParams, _>(req, |rt, p| {
                    rt.extensions()?.install_skill(p).map_err(|e| e.to_string())
                }),
            "skills.list" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                let active_dir = rt.active_profile_dir()?;
                // Fast path: if extensions.db is not open yet and no skills/ directory exists,
                // avoid opening/validating extensions.db just to return an empty list.
                if !active_dir.join("skills").exists() {
                    let has_cached_ext = rt
                        .extensions
                        .lock()
                        .ok()
                        .and_then(|g| g.as_ref().map(|(d, _)| *d == active_dir))
                        .unwrap_or(false);
                    if !has_cached_ext {
                        return Ok(Vec::new());
                    }
                }
                rt.extensions()?.list_skills().map_err(|e| e.to_string())
            }),
            "mcp.server.add" => {
                self.handle_m7_rpc::<harpia_protocol::AddMcpServerParams, _>(req, |rt, p| {
                    rt.extensions()?
                        .add_mcp_server(p)
                        .map_err(|e| e.to_string())
                })
            }
            "mcp.server.list" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                rt.extensions()?
                    .list_mcp_servers()
                    .map_err(|e| e.to_string())
            }),
            "mcp.server.toggle" => {
                self.handle_m7_rpc::<harpia_protocol::ToggleMcpServerParams, _>(req, |rt, p| {
                    rt.extensions()?
                        .toggle_mcp_server(p)
                        .map_err(|e| e.to_string())
                })
            }
            "mcp.server.remove" => {
                self.handle_m7_rpc::<harpia_protocol::RemoveMcpServerParams, _>(req, |rt, p| {
                    rt.extensions()?
                        .remove_mcp_server(p)
                        .map_err(|e| e.to_string())
                })
            }
            "mcp.sync" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let targets: Option<Vec<harpia_protocol::McpAgentTarget>> = match p.get("targets") {
                    None | Some(serde_json::Value::Null) => None,
                    Some(v) => Some(
                        serde_json::from_value(v.clone())
                            .map_err(|e| format!("invalid targets: {e}"))?,
                    ),
                };
                rt.extensions()?
                    .sync_mcp_configs(targets)
                    .map_err(|e| e.to_string())
            }),
            "plugin.install" => {
                self.handle_m7_rpc::<harpia_protocol::InstallPluginParams, _>(req, |rt, p| {
                    rt.extensions()?
                        .install_plugin(p)
                        .map_err(|e| e.to_string())
                })
            }
            "plugin.list" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                rt.extensions()?.list_plugins().map_err(|e| e.to_string())
            }),
            "plugin.consent" => {
                self.handle_m7_rpc::<harpia_protocol::PluginConsentParams, _>(req, |rt, p| {
                    rt.extensions()?
                        .set_plugin_consent(p)
                        .map_err(|e| e.to_string())
                })
            }
            "plugin.revoke" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let id = p
                    .get("pluginId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing pluginId".to_owned())?;
                let reason = p
                    .get("reason")
                    .and_then(|v| v.as_str())
                    .unwrap_or("revoked");
                rt.extensions()?
                    .revoke_plugin(id, reason)
                    .map_err(|e| e.to_string())?;
                Ok(true)
            }),
            "plugin.audit" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let limit = p
                    .get("limit")
                    .and_then(|v| v.as_u64())
                    .and_then(|v| u32::try_from(v).ok())
                    .unwrap_or(50);
                rt.extensions()?
                    .list_plugin_audit(limit)
                    .map_err(|e| e.to_string())
            }),
            "plugin.source.list" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                rt.extensions()?
                    .list_plugin_sources()
                    .map_err(|e| e.to_string())
            }),
            "plugin.source.add" => {
                self.handle_m7_rpc::<harpia_protocol::AddPluginSourceParams, _>(req, |rt, p| {
                    rt.extensions()?
                        .add_plugin_source(p)
                        .map_err(|e| e.to_string())
                })
            }
            "plugin.source.sync" => {
                self.handle_m7_rpc::<harpia_protocol::SyncPluginSourceParams, _>(req, |rt, p| {
                    rt.extensions()?
                        .sync_plugin_source(p)
                        .map_err(|e| e.to_string())
                })
            }
            "plugin.source.remove" => {
                self.handle_m7_rpc::<harpia_protocol::RemovePluginSourceParams, _>(req, |rt, p| {
                    rt.extensions()?
                        .remove_plugin_source(p)
                        .map_err(|e| e.to_string())
                })
            }
            "plugin.installFromSource" => {
                self.handle_m7_rpc::<harpia_protocol::InstallPluginFromSourceParams, _>(
                    req,
                    |rt, p| {
                        rt.extensions()?
                            .install_plugin_from_source(p)
                            .map_err(|e| e.to_string())
                    },
                )
            }
            "plugin.toggle" => {
                self.handle_m7_rpc::<harpia_protocol::TogglePluginParams, _>(req, |rt, p| {
                    rt.extensions()?
                        .toggle_plugin(p)
                        .map_err(|e| e.to_string())
                })
            }
            "plugin.uninstall" => {
                self.handle_m7_rpc::<harpia_protocol::UninstallPluginParams, _>(req, |rt, p| {
                    rt.extensions()?
                        .uninstall_plugin(p)
                        .map_err(|e| e.to_string())
                })
            }
            // Milestone 9: Remote Execution, SSH, Paired Servers, WSL & Ephemeral VMs
            "remote.ssh.add" => self
                .handle_m7_rpc::<harpia_protocol::AddSshHostParams, _>(req, |rt, p| {
                    let loaded = crate::policy::LoadedPolicy::load_default()
                        .map_err(|e| e.to_string())?;
                    if !loaded.policy.allow_remote_hosts {
                        return Err("remote hosts are disabled by managed policy".to_owned());
                    }
                    rt.remote()?.add_ssh_host(p).map_err(|e| e.to_string())
                }),
            "remote.ssh.list" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                rt.remote()?.list_ssh_hosts().map_err(|e| e.to_string())
            }),
            "remote.ssh.verifyHostKey" => {
                self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                    let host_id = p
                        .get("hostId")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "missing hostId".to_owned())?;
                    let fp = p
                        .get("fingerprint")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "missing fingerprint".to_owned())?;
                    let tofu = p
                        .get("allowTofu")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    rt.remote()?
                        .verify_or_pin_host_key(host_id, fp, tofu)
                        .map_err(|e| e.to_string())?;
                    Ok(true)
                })
            }
            "remote.ssh.forwardCreate" => self
                .handle_m7_rpc::<harpia_protocol::CreatePortForwardParams, _>(req, |rt, p| {
                    rt.remote()?
                        .create_port_forward(p)
                        .map_err(|e| e.to_string())
                }),
            "remote.network.check" => self.handle_m7_rpc::<serde_json::Value, _>(req, |_, p| {
                let ip: std::net::IpAddr = p
                    .get("ip")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing ip".to_owned())?
                    .parse()
                    .map_err(|e| format!("invalid ip: {e}"))?;
                let policy: harpia_protocol::NetworkSourcePolicy = p
                    .get("policy")
                    .ok_or_else(|| "missing policy".to_owned())
                    .and_then(|v| serde_json::from_value(v.clone()).map_err(|e| e.to_string()))?;
                Ok(evaluate_network_source(ip, policy))
            }),
            "remote.pair.createInvite" => {
                self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                    let loaded = crate::policy::LoadedPolicy::load_default()
                        .map_err(|e| e.to_string())?;
                    if !loaded.policy.allow_remote_hosts {
                        return Err("remote pairing is disabled by managed policy".to_owned());
                    }
                    let role: harpia_protocol::PairedServerRole = p
                        .get("role")
                        .ok_or_else(|| "missing role".to_owned())
                        .and_then(|v| {
                            serde_json::from_value(v.clone()).map_err(|e| e.to_string())
                        })?;
                    let host_pub = p
                        .get("hostPubkeyB64")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "missing hostPubkeyB64".to_owned())?;
                    rt.remote()?
                        .create_pair_invite(role, host_pub)
                        .map_err(|e| e.to_string())
                })
            }
            "remote.pair.accept" => self
                .handle_m7_rpc::<harpia_protocol::AcceptPairInviteParams, _>(req, |rt, p| {
                    rt.remote()?
                        .accept_pair_invite(p)
                        .map_err(|e| e.to_string())
                }),
            "remote.pair.list" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                rt.remote()?
                    .list_paired_servers()
                    .map_err(|e| e.to_string())
            }),
            "remote.pair.revoke" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let id = p
                    .get("peerId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing peerId".to_owned())?;
                rt.remote()?
                    .revoke_paired_server(id)
                    .map_err(|e| e.to_string())?;
                Ok(true)
            }),
            "remote.pair.checkAllowlist" => {
                self.handle_m7_rpc::<serde_json::Value, _>(req, |_, p| {
                    let role: harpia_protocol::PairedServerRole = p
                        .get("role")
                        .ok_or_else(|| "missing role".to_owned())
                        .and_then(|v| {
                            serde_json::from_value(v.clone()).map_err(|e| e.to_string())
                        })?;
                    let method = p
                        .get("method")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "missing method".to_owned())?;
                    Ok(serde_json::json!({ "allowed": is_rpc_allowed_for_role(role, method) }))
                })
            }
            "remote.wsl.canBoot" => self.handle_m7_rpc::<serde_json::Value, _>(req, |_, p| {
                let state: harpia_protocol::WslDistroState = p
                    .get("state")
                    .ok_or_else(|| "missing state".to_owned())
                    .and_then(|v| serde_json::from_value(v.clone()).map_err(|e| e.to_string()))?;
                let reason: harpia_protocol::WslBootReason = p
                    .get("reason")
                    .ok_or_else(|| "missing reason".to_owned())
                    .and_then(|v| serde_json::from_value(v.clone()).map_err(|e| e.to_string()))?;
                Ok(serde_json::json!({ "allowed": can_boot_wsl_distro(state, reason) }))
            }),
            "remote.wsl.mapPath" => self.handle_m7_rpc::<serde_json::Value, _>(req, |_, p| {
                if let Some(unc) = p.get("uncPath").and_then(|v| v.as_str()) {
                    let (distro, linux) = wsl_unc_to_linux_path(unc).map_err(|e| e.to_string())?;
                    Ok(serde_json::json!({ "distro": distro, "linuxPath": linux }))
                } else {
                    let distro = p
                        .get("distro")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "missing distro".to_owned())?;
                    let linux = p
                        .get("linuxPath")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "missing linuxPath".to_owned())?;
                    let unc = linux_path_to_wsl_unc(distro, linux).map_err(|e| e.to_string())?;
                    Ok(serde_json::json!({ "uncPath": unc }))
                }
            }),
            "remote.vm.recipeCreate" => self
                .handle_m7_rpc::<harpia_protocol::CreateVmRecipeParams, _>(req, |rt, p| {
                    rt.remote()?.create_vm_recipe(p).map_err(|e| e.to_string())
                }),
            "remote.vm.recipeList" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                rt.remote()?.list_vm_recipes().map_err(|e| e.to_string())
            }),
            "remote.vm.provision" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let recipe_id = p
                    .get("recipeId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing recipeId".to_owned())?;
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let digest = p
                    .get("rootDigest")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing rootDigest".to_owned())?;
                rt.remote()?
                    .provision_vm(recipe_id, ws_id, digest)
                    .map_err(|e| e.to_string())
            }),
            "remote.vm.transition" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let id = p
                    .get("instanceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing instanceId".to_owned())?;
                let target: harpia_protocol::VmLifecycleState = p
                    .get("targetState")
                    .ok_or_else(|| "missing targetState".to_owned())
                    .and_then(|v| serde_json::from_value(v.clone()).map_err(|e| e.to_string()))?;
                let digest = p.get("expectedRootDigest").and_then(|v| v.as_str());
                rt.remote()?
                    .transition_vm(id, target, digest)
                    .map_err(|e| e.to_string())
            }),
            // Milestone 10: Browser CDP, Mobile Emulators & Computer Use
            "browser.binaries" => {
                serialize_ok(req.id, &harpia_cdp::browser::detect_chromium_binaries())
            }
            "browser.session.create" => self
                .handle_m7_rpc::<harpia_protocol::CreateBrowserSessionParams, _>(req, |rt, p| {
                    rt.automation_ui
                        .browser
                        .create_session(p)
                        .map_err(|e| e.to_string())
                }),
            "browser.session.list" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                rt.automation_ui
                    .browser
                    .list_sessions()
                    .map_err(|e| e.to_string())
            }),
            "browser.session.navigate" => {
                self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                    let id = p
                        .get("sessionId")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "missing sessionId".to_owned())?;
                    let url = p
                        .get("url")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "missing url".to_owned())?;
                    rt.automation_ui
                        .browser
                        .navigate(id, url)
                        .map_err(|e| e.to_string())
                })
            }
            "browser.session.close" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let id = p
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing sessionId".to_owned())?;
                rt.automation_ui
                    .browser
                    .close_session(id)
                    .map_err(|e| e.to_string())
            }),
            "browser.snapshot.mask" => self
                .handle_m7_rpc::<harpia_protocol::BrowserSnapshotNode, _>(req, |_, node| {
                    Ok(harpia_cdp::browser::mask_snapshot_node(&node))
                }),
            "browser.proxy.check" => self.handle_m7_rpc::<serde_json::Value, _>(req, |_, p| {
                let host = p.get("host").and_then(|v| v.as_str());
                let origin = p.get("origin").and_then(|v| v.as_str());
                let auth = p.get("authorization").and_then(|v| v.as_str());
                let expected = p
                    .get("expectedToken")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing expectedToken".to_owned())?;
                Ok(harpia_cdp::browser::validate_cdp_proxy_request(
                    host, origin, auth, expected,
                ))
            }),
            "emulator.lease.acquire" => self
                .handle_m7_rpc::<harpia_protocol::AcquireEmulatorLeaseParams, _>(req, |rt, p| {
                    rt.automation_ui
                        .emulator
                        .acquire_lease(p)
                        .map_err(|e| e.to_string())
                }),
            "emulator.lease.release" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let serial = p
                    .get("deviceSerial")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing deviceSerial".to_owned())?;
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                rt.automation_ui
                    .emulator
                    .release_lease(serial, ws_id)
                    .map_err(|e| e.to_string())
            }),
            "emulator.lease.list" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                rt.automation_ui
                    .emulator
                    .list_leases()
                    .map_err(|e| e.to_string())
            }),
            "computer.capabilities" => serialize_ok(
                req.id,
                &harpia_cdp::computer_use::detect_computer_use_capabilities(),
            ),
            "computer.guard.check" => self
                .handle_m7_rpc::<harpia_protocol::ComputerActionCheckParams, _>(req, |rt, p| {
                    let mut result = harpia_cdp::computer_use::evaluate_computer_action_guard(&p);
                    if result.allowed && rt.agent_control.has_pending_approvals() {
                        let target_lower = p
                            .target_app
                            .as_deref()
                            .unwrap_or("")
                            .to_ascii_lowercase();
                        if target_lower.contains("harpia") {
                            result.allowed = false;
                            result.reason = "Harpia approval modal is pending — synthetic input on Harpia is blocked".to_owned();
                        }
                    }
                    Ok(result)
                }),
            // Milestone 11: Diagnostics, Environment Doctor & OTel-style Spans
            "diagnostics.doctor" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                let profile_dir = rt.peek_active_profile_dir_readonly();
                Ok(rt.diagnostics.run_doctor(
                    rt.channel.as_str(),
                    env!("CARGO_PKG_VERSION"),
                    &rt.instance_dir,
                    profile_dir.as_deref(),
                ))
            }),
            "diagnostics.spans.list" => {
                self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| rt.diagnostics.list_spans())
            }
            "diagnostics.spans.record" => self
                .handle_m7_rpc::<harpia_protocol::RecordSpanParams, _>(req, |rt, p| {
                    rt.diagnostics.record_span(p)
                }),
            "diagnostics.bundle.export" => {
                self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                    let profile_dir = rt.peek_active_profile_dir_readonly();
                    rt.diagnostics.export_redacted_bundle(
                        rt.channel.as_str(),
                        env!("CARGO_PKG_VERSION"),
                        &rt.instance_dir,
                        profile_dir.as_deref(),
                    )
                })
            }
            "telemetry.ingest" => {
                #[derive(serde::Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct TelemetryIngestParams {
                    items: Vec<harpia_protocol::TelemetryIngestItem>,
                }
                self.handle_m7_rpc::<TelemetryIngestParams, _>(req, |rt, p| {
                    let accepted = rt.telemetry.ingest_batch(p.items);
                    Ok(serde_json::json!({ "accepted": accepted }))
                })
            }
            "telemetry.query" => self.handle_m7_rpc::<Option<harpia_protocol::TelemetryQueryParams>, _>(
                req,
                |rt, p| Ok(rt.telemetry.query(p.unwrap_or_default())),
            ),
            "telemetry.snapshot" => {
                self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                    let active_pty = rt.pty.list().map(|v| v.len()).unwrap_or(0);
                    let active_ws = rt
                        .workspaces
                        .lock()
                        .ok()
                        .and_then(|guard| {
                            guard
                                .as_ref()
                                .and_then(|(_, wm)| wm.list_workspaces(false).ok().map(|v| v.len()))
                        })
                        .unwrap_or(0);
                    Ok(rt.telemetry.snapshot(active_pty, active_ws))
                })
            }
            "telemetry.clear" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                rt.telemetry.clear();
                Ok(serde_json::json!({ "cleared": true }))
            }),
            "telemetry.export" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                rt.telemetry.export_jsonl()
            }),
            "terminal.proxy.register" => {
                self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                    let label = p
                        .get("label")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "missing label".to_owned())?;
                    let workspace_id = p
                        .get("workspaceId")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "missing workspaceId".to_owned())?;
                    let target_port = p
                        .get("targetPort")
                        .and_then(|v| v.as_u64())
                        .and_then(|n| u16::try_from(n).ok())
                        .ok_or_else(|| "missing or invalid targetPort".to_owned())?;
                    rt.label_proxy
                        .register_route(label, workspace_id, target_port)
                        .map_err(|e| e.to_string())
                })
            }
            "terminal.proxy.unregister" => {
                self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                    let label = p
                        .get("label")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "missing label".to_owned())?;
                    let workspace_id = p.get("workspaceId").and_then(|v| v.as_str());
                    rt.label_proxy
                        .unregister_route(label, workspace_id)
                        .map_err(|e| e.to_string())
                })
            }
            "terminal.proxy.list" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                rt.label_proxy.list_routes().map_err(|e| e.to_string())
            }),
            // Wave 2: Git branch workflows, PR templates, AI commit recipes & external editor
            "git.branch.list" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let ws = rt
                    .workspaces()?
                    .get_workspace(ws_id)
                    .map_err(|e| e.to_string())?;
                if ws.is_archived || ws.kind != harpia_protocol::WorkspaceKind::Worktree {
                    return Err("git branch operations require an active git worktree".to_owned());
                }
                crate::git_workflows::list_branches(std::path::Path::new(&ws.path))
                    .map_err(|e| e.to_string())
            }),
            "git.branch.create" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let branch = p
                    .get("branch")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing branch".to_owned())?;
                let checkout = p.get("checkout").and_then(|v| v.as_bool()).unwrap_or(true);
                let ws = rt
                    .workspaces()?
                    .get_workspace(ws_id)
                    .map_err(|e| e.to_string())?;
                if ws.is_archived || ws.kind != harpia_protocol::WorkspaceKind::Worktree {
                    return Err("git branch operations require an active git worktree".to_owned());
                }
                crate::git_workflows::create_branch(std::path::Path::new(&ws.path), branch, checkout)
                    .map_err(|e| e.to_string())
            }),
            "git.branch.checkout" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let branch = p
                    .get("branch")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing branch".to_owned())?;
                let ws = rt
                    .workspaces()?
                    .get_workspace(ws_id)
                    .map_err(|e| e.to_string())?;
                if ws.is_archived || ws.kind != harpia_protocol::WorkspaceKind::Worktree {
                    return Err("git branch operations require an active git worktree".to_owned());
                }
                crate::git_workflows::checkout_branch(std::path::Path::new(&ws.path), branch)
                    .map_err(|e| e.to_string())
            }),
            "git.branch.delete" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let branch = p
                    .get("branch")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing branch".to_owned())?;
                let force = p.get("force").and_then(|v| v.as_bool()).unwrap_or(false);
                let ws = rt
                    .workspaces()?
                    .get_workspace(ws_id)
                    .map_err(|e| e.to_string())?;
                if ws.is_archived || ws.kind != harpia_protocol::WorkspaceKind::Worktree {
                    return Err("git branch operations require an active git worktree".to_owned());
                }
                crate::git_workflows::delete_branch(std::path::Path::new(&ws.path), branch, force)
                    .map_err(|e| e.to_string())
            }),
            "git.pr.template" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let ws = rt
                    .workspaces()?
                    .get_workspace(ws_id)
                    .map_err(|e| e.to_string())?;
                if ws.is_archived {
                    return Err("workspace is archived".to_owned());
                }
                Ok(serde_json::json!({
                    "template": crate::git_workflows::read_pr_template(std::path::Path::new(&ws.path))
                }))
            }),
            "git.commit.recipe" => self.handle_m7_rpc::<serde_json::Value, _>(req, |_, p| {
                let template = p
                    .get("template")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Write a concise Conventional Commit for {branch} ({issue}):\n{files}\n{diff}");
                let branch = p.get("branch").and_then(|v| v.as_str()).unwrap_or("HEAD");
                let files: Vec<String> = p
                    .get("files")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_str().map(ToOwned::to_owned))
                            .collect()
                    })
                    .unwrap_or_default();
                let diff = p.get("diff").and_then(|v| v.as_str()).unwrap_or("");
                Ok(crate::git_workflows::render_commit_recipe(
                    template, branch, &files, diff,
                ))
            }),
            "editor.openExternal" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let editor = p
                    .get("editor")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing editor".to_owned())?;
                let rel_path = p
                    .get("path")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing path".to_owned())?;
                let line = p
                    .get("line")
                    .and_then(|v| v.as_u64())
                    .and_then(|n| u32::try_from(n).ok());
                let ws = rt
                    .workspaces()?
                    .get_workspace(ws_id)
                    .map_err(|e| e.to_string())?;
                if ws.is_archived {
                    return Err("workspace is archived".to_owned());
                }
                let (bin, args) = crate::git_workflows::build_external_editor_argv(
                    editor,
                    std::path::Path::new(&ws.path),
                    rel_path,
                    line,
                )
                .map_err(|e| e.to_string())?;
                std::process::Command::new(&bin)
                    .args(&args)
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .spawn()
                    .map_err(|e| format!("failed to launch {bin}: {e}"))?;
                Ok(serde_json::json!({ "launched": bin, "args": args }))
            }),
            // Wave 3: ACP Dialects, Compaction/Analytics, Voice Cleanup & Advanced Vault
            "agent.acp.dialects" => serialize_ok(req.id, &crate::agent_runtime::acp_dialect_catalog()),
            "agent.compact.evaluate" => self.handle_m7_rpc::<serde_json::Value, _>(req, |_, p| {
                let current = p.get("currentTokens").and_then(|v| v.as_u64()).unwrap_or(0);
                let threshold = p
                    .get("tokenThreshold")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(80_000);
                let age = p
                    .get("lastActivityAgeSecs")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                Ok(crate::agent_runtime::evaluate_compaction(
                    current, threshold, age,
                ))
            }),
            "voice.cleanup" => self.handle_m7_rpc::<serde_json::Value, _>(req, |_, p| {
                let raw = p
                    .get("text")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing text".to_owned())?;
                Ok(serde_json::json!({
                    "cleaned": crate::agent_runtime::cleanup_dictation_text(raw, &[])
                }))
            }),
            "vault.keychain.status" => {
                serialize_ok(req.id, &harpia_vault::advanced::detect_os_keychain_backend())
            }
            "vault.seatbelt.profile" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let ws = rt
                    .workspaces()?
                    .get_workspace(ws_id)
                    .map_err(|e| e.to_string())?;
                let sbpl = harpia_vault::advanced::generate_seatbelt_profile(std::path::Path::new(
                    &ws.path,
                ))
                .map_err(|e| e.to_string())?;
                Ok(serde_json::json!({ "profile": sbpl }))
            }),
            "vault.gateway.lease" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let key_name = p
                    .get("keyName")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing keyName".to_owned())?;
                let ttl = match p.get("ttlSecs") {
                    None | Some(serde_json::Value::Null) => None,
                    Some(v) => Some(
                        v.as_u64()
                            .ok_or_else(|| "ttlSecs must be a positive integer".to_owned())?,
                    ),
                };
                let exists = rt
                    .vault()?
                    .api_keys
                    .list_keys()
                    .map_err(|e| e.to_string())?
                    .iter()
                    .any(|k| k.name == key_name);
                if !exists {
                    return Err(format!("API key '{key_name}' not found in vault"));
                }
                rt.gateway_leases
                    .issue_lease(key_name, ttl)
                    .map_err(|e| e.to_string())
            }),
            // Wave 4: OS Bridges & Auto-Updater Policy Engine
            "os.bridges.status" => {
                serialize_ok(req.id, &crate::os_bridges::detect_os_bridge_capabilities())
            }
            "os.footprint" => serialize_ok(req.id, &crate::os_bridges::read_process_footprint()),
            "os.windows.sddl" => self.handle_m7_rpc::<serde_json::Value, _>(req, |_, p| {
                let sid = p
                    .get("ownerSid")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing ownerSid".to_owned())?;
                Ok(serde_json::json!({
                    "sddl": crate::os_bridges::build_windows_owner_only_sddl(sid)?
                }))
            }),
            "updater.policy.evaluate" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let candidate_version = p
                    .get("candidateVersion")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing candidateVersion".to_owned())?
                    .to_owned();
                let published_age_hours = p
                    .get("publishedAgeHours")
                    .and_then(|v| v.as_u64())
                    .ok_or_else(|| "missing publishedAgeHours".to_owned())?;
                let rollout_delay_hours = p
                    .get("rolloutDelayHours")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(24);
                let is_remote_server = p
                    .get("isRemoteServer")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let allow_remote_auto_update = p
                    .get("allowRemoteAutoUpdate")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);

                // Authoritatively compute live holds from runtime (never trust caller-supplied counts)
                let active_terminals = rt.pty.list().map(|v| v.len()).unwrap_or(0);
                let active_orchestration_runs = rt
                    .orchestration()
                    .and_then(|o| o.list_runs().map_err(|e| e.to_string()))
                    .map(|runs| {
                        runs.into_iter()
                            .filter(|r| {
                                !matches!(
                                    r.phase,
                                    harpia_protocol::RunPhase::Done
                                        | harpia_protocol::RunPhase::Failed
                                )
                            })
                            .count()
                    })
                    .unwrap_or(0);

                let policy_input = crate::updater::UpdatePolicyInput {
                    channel: rt.channel.as_str().to_owned(),
                    current_version: env!("CARGO_PKG_VERSION").to_owned(),
                    candidate_version,
                    published_age_hours,
                    rollout_delay_hours,
                    active_terminals,
                    active_orchestration_runs,
                    is_remote_server,
                    allow_remote_auto_update,
                };
                Ok(crate::updater::evaluate_install_readiness(&policy_input))
            }),
            // Phase P0: Settings & UI State Persistence + Push Events
            "settings.get" => self.handle_m7_rpc::<SettingsGetParams, _>(req, |rt, p| {
                let wm = rt.workspaces()?;
                let entries = wm
                    .storage()
                    .get_settings(p.keys.as_deref())
                    .map_err(|e| e.to_string())?;
                Ok(SettingsMapResult { entries })
            }),
            "settings.set" => self.handle_m7_rpc::<SettingsSetParams, _>(req, |rt, p| {
                let wm = rt.workspaces()?;
                let updated_at_ms = wm
                    .storage()
                    .set_setting(&p.key, &p.value)
                    .map_err(|e| e.to_string())?;
                rt.emit_event(
                    "settings.changed",
                    serde_json::json!({
                        "key": p.key,
                        "value": p.value,
                        "updatedAtMs": updated_at_ms,
                    }),
                );
                Ok(SettingsSetResult {
                    key: p.key,
                    updated_at_ms,
                })
            }),
            "uiState.get" => self.handle_m7_rpc::<UiStateGetParams, _>(req, |rt, p| {
                let wm = rt.workspaces()?;
                let (value, revision, updated_at_ms) = wm
                    .storage()
                    .get_ui_state(&p.key)
                    .map_err(|e| e.to_string())?;
                Ok(UiStateGetResult {
                    key: p.key,
                    value,
                    revision,
                    updated_at_ms,
                })
            }),
            "uiState.save" => self.handle_m7_rpc::<UiStateSaveParams, _>(req, |rt, p| {
                let wm = rt.workspaces()?;
                let (revision, updated_at_ms) = wm
                    .storage()
                    .save_ui_state_cas(&p.key, &p.value, p.expected_revision)
                    .map_err(|e| e.to_string())?;
                rt.emit_event(
                    "ui.state.changed",
                    serde_json::json!({
                        "key": p.key,
                        "revision": revision,
                        "updatedAtMs": updated_at_ms,
                    }),
                );
                Ok(UiStateSaveResult {
                    key: p.key,
                    revision,
                    updated_at_ms,
                })
            }),
            // Phase P3: Filesystem CRUD, Full Git Workflows, Terminal Configs, Proxy & Stats
            "file.stat" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let rel = p
                    .get("relativePath")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing relativePath".to_owned())?;
                let ws = rt
                    .workspaces()?
                    .get_workspace(ws_id)
                    .map_err(|e| e.to_string())?;
                crate::files::stat_workspace_entry(std::path::Path::new(&ws.path), rel)
                    .map_err(|e| e.to_string())
            }),
            "file.mkdir" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let rel = p
                    .get("relativePath")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing relativePath".to_owned())?;
                let ws = rt
                    .workspaces()?
                    .get_workspace(ws_id)
                    .map_err(|e| e.to_string())?;
                let created = crate::files::mkdir_workspace(std::path::Path::new(&ws.path), rel)
                    .map_err(|e| e.to_string())?;
                rt.emit_event(
                    "fs.changed",
                    serde_json::json!({ "workspaceId": ws_id, "path": created, "kind": "mkdir" }),
                );
                Ok(serde_json::json!({ "relativePath": created }))
            }),
            "file.rename" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let from = p
                    .get("fromRelativePath")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing fromRelativePath".to_owned())?;
                let to = p
                    .get("toRelativePath")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing toRelativePath".to_owned())?;
                let ws = rt
                    .workspaces()?
                    .get_workspace(ws_id)
                    .map_err(|e| e.to_string())?;
                let dest = crate::files::rename_workspace_entry(
                    std::path::Path::new(&ws.path),
                    from,
                    to,
                )
                .map_err(|e| e.to_string())?;
                rt.emit_event(
                    "fs.changed",
                    serde_json::json!({ "workspaceId": ws_id, "path": dest, "kind": "rename" }),
                );
                Ok(serde_json::json!({ "relativePath": dest }))
            }),
            "file.copy" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let from = p
                    .get("fromRelativePath")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing fromRelativePath".to_owned())?;
                let to = p
                    .get("toRelativePath")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing toRelativePath".to_owned())?;
                let ws = rt
                    .workspaces()?
                    .get_workspace(ws_id)
                    .map_err(|e| e.to_string())?;
                let bytes = crate::files::copy_workspace_file(
                    std::path::Path::new(&ws.path),
                    from,
                    to,
                )
                .map_err(|e| e.to_string())?;
                Ok(serde_json::json!({ "bytesCopied": bytes }))
            }),
            "file.delete" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let rel = p
                    .get("relativePath")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing relativePath".to_owned())?;
                let ws = rt
                    .workspaces()?
                    .get_workspace(ws_id)
                    .map_err(|e| e.to_string())?;
                let deleted =
                    crate::files::delete_workspace_entry(std::path::Path::new(&ws.path), rel)
                        .map_err(|e| e.to_string())?;
                if deleted {
                    rt.emit_event(
                        "fs.changed",
                        serde_json::json!({ "workspaceId": ws_id, "path": rel, "kind": "delete" }),
                    );
                }
                Ok(serde_json::json!({ "deleted": deleted }))
            }),
            "git.fetch" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let remote = p.get("remote").and_then(|v| v.as_str());
                let ws = rt
                    .workspaces()?
                    .get_workspace(ws_id)
                    .map_err(|e| e.to_string())?;
                let output =
                    crate::git_workflows::git_fetch(std::path::Path::new(&ws.path), remote)
                        .map_err(|e| e.to_string())?;
                Ok(serde_json::json!({ "output": output }))
            }),
            "git.pull" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let rebase = p.get("rebase").and_then(|v| v.as_bool()).unwrap_or(false);
                let ws = rt
                    .workspaces()?
                    .get_workspace(ws_id)
                    .map_err(|e| e.to_string())?;
                let output =
                    crate::git_workflows::git_pull(std::path::Path::new(&ws.path), rebase)
                        .map_err(|e| e.to_string())?;
                Ok(serde_json::json!({ "output": output }))
            }),
            "git.push" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let remote = p.get("remote").and_then(|v| v.as_str());
                let branch = p.get("branch").and_then(|v| v.as_str());
                let set_upstream = p
                    .get("setUpstream")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let ws = rt
                    .workspaces()?
                    .get_workspace(ws_id)
                    .map_err(|e| e.to_string())?;
                let output = crate::git_workflows::git_push(
                    std::path::Path::new(&ws.path),
                    remote,
                    branch,
                    set_upstream,
                )
                .map_err(|e| e.to_string())?;
                Ok(serde_json::json!({ "output": output }))
            }),
            "git.discard" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let rel = p
                    .get("relativePath")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing relativePath".to_owned())?;
                let ws = rt
                    .workspaces()?
                    .get_workspace(ws_id)
                    .map_err(|e| e.to_string())?;
                crate::git_workflows::git_discard_path(std::path::Path::new(&ws.path), rel)
                    .map_err(|e| e.to_string())?;
                Ok(serde_json::json!({ "discarded": rel }))
            }),
            "git.rebase" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let action = p
                    .get("action")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing action".to_owned())?;
                let onto = p.get("ontoRef").and_then(|v| v.as_str());
                let ws = rt
                    .workspaces()?
                    .get_workspace(ws_id)
                    .map_err(|e| e.to_string())?;
                let output =
                    crate::git_workflows::git_rebase(std::path::Path::new(&ws.path), action, onto)
                        .map_err(|e| e.to_string())?;
                Ok(serde_json::json!({ "output": output }))
            }),
            "git.branchRename" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let old_name = p
                    .get("oldName")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing oldName".to_owned())?;
                let new_name = p
                    .get("newName")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing newName".to_owned())?;
                let ws = rt
                    .workspaces()?
                    .get_workspace(ws_id)
                    .map_err(|e| e.to_string())?;
                crate::git_workflows::git_branch_rename(
                    std::path::Path::new(&ws.path),
                    old_name,
                    new_name,
                )
                .map_err(|e| e.to_string())?;
                Ok(serde_json::json!({ "renamed": new_name }))
            }),
            "git.upstreamStatus" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let ws = rt
                    .workspaces()?
                    .get_workspace(ws_id)
                    .map_err(|e| e.to_string())?;
                crate::git_workflows::git_upstream_status(std::path::Path::new(&ws.path))
                    .map_err(|e| e.to_string())
            }),
            "git.submodules" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let ws = rt
                    .workspaces()?
                    .get_workspace(ws_id)
                    .map_err(|e| e.to_string())?;
                crate::git_workflows::git_submodules(std::path::Path::new(&ws.path))
                    .map_err(|e| e.to_string())
            }),
            "git.checkIgnored" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let paths: Vec<String> = p
                    .get("paths")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_str().map(ToOwned::to_owned))
                            .collect()
                    })
                    .unwrap_or_default();
                let ws = rt
                    .workspaces()?
                    .get_workspace(ws_id)
                    .map_err(|e| e.to_string())?;
                crate::git_workflows::git_check_ignored(std::path::Path::new(&ws.path), &paths)
                    .map_err(|e| e.to_string())
            }),
            "git.commitDiff" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let ws_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let sha = p
                    .get("commitSha")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing commitSha".to_owned())?;
                let ws = rt
                    .workspaces()?
                    .get_workspace(ws_id)
                    .map_err(|e| e.to_string())?;
                let diff =
                    crate::git_workflows::git_commit_diff(std::path::Path::new(&ws.path), sha)
                        .map_err(|e| e.to_string())?;
                Ok(serde_json::json!({ "diff": diff }))
            }),
            "git.discoverRepos" => self.handle_m7_rpc::<serde_json::Value, _>(req, |_, p| {
                let root = p
                    .get("rootPath")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing rootPath".to_owned())?;
                let max_depth = p
                    .get("maxDepth")
                    .and_then(|v| v.as_u64())
                    .and_then(|v| usize::try_from(v).ok())
                    .unwrap_or(3);
                Ok(crate::git_workflows::discover_nested_git_repos(
                    std::path::Path::new(root),
                    max_depth,
                ))
            }),
            "terminal.discoverConfigs" => {
                serialize_ok(req.id, &crate::git_workflows::discover_terminal_configs())
            }
            "terminal.proxy.start" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let requested_port = p
                    .get("port")
                    .and_then(|v| v.as_u64())
                    .and_then(|v| u16::try_from(v).ok())
                    .unwrap_or(0);
                let addr = match tokio::runtime::Handle::try_current() {
                    Ok(handle) => handle
                        .block_on(rt.label_proxy.bind_loopback(requested_port))
                        .map_err(|e| e.to_string())?,
                    Err(_) => {
                        return Err(
                            "terminal.proxy.start requires an active async runtime".to_owned()
                        );
                    }
                };
                Ok(serde_json::json!({ "port": addr.port(), "host": addr.ip().to_string() }))
            }),
            "stats.summary" => serialize_ok(req.id, &self.stats.summary()),
            "stats.record" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                rt.stats.record(
                    p.get("agentsSpawned").and_then(|v| v.as_u64()).unwrap_or(0),
                    p.get("prsCreated").and_then(|v| v.as_u64()).unwrap_or(0),
                    p.get("agentTimeMs").and_then(|v| v.as_u64()).unwrap_or(0),
                    p.get("workspacesCreated")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0),
                    p.get("commitsCreated").and_then(|v| v.as_u64()).unwrap_or(0),
                )
            }),
            // Phase P4: Live Agent Process Supervisor, ACP Framing, Usage, Rate Limits & Hooks
            "chat.activeRuns" => serialize_ok(req.id, &self.agent_supervisor.list_active()),
            "chat.cancelTurn" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let session_id = p
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing sessionId".to_owned())?;
                let cancelled = rt.agent_supervisor.cancel_session(session_id)?;
                if cancelled {
                    rt.emit_event(
                        "chat.status",
                        serde_json::json!({ "sessionId": session_id, "status": "cancelled" }),
                    );
                }
                Ok(serde_json::json!({ "cancelled": cancelled }))
            }),
            "chat.runTurn" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let session_id = p
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing sessionId".to_owned())?
                    .to_owned();
                let workspace_id = p
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing workspaceId".to_owned())?;
                let agent_id = p
                    .get("agentId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("claude")
                    .to_owned();
                let prompt = p
                    .get("prompt")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing prompt".to_owned())?
                    .to_owned();
                let ws = rt
                    .workspaces()?
                    .get_workspace(workspace_id)
                    .map_err(|e| e.to_string())?;
                if ws.is_archived || ws.is_sleeping {
                    return Err("workspace is archived or sleeping".to_owned());
                }
                let safe_prompt = if prompt.trim_start().starts_with('-') {
                    format!(".\n{prompt}")
                } else {
                    prompt.clone()
                };
                let def = find_agent_definition(&agent_id).map_err(|e| e.to_string())?;
                let canonical_agent_id = def.id.clone();
                let mut spec = build_launch_spec(&def, Some(&safe_prompt), None)
                    .map_err(|e| e.to_string())?;
                let is_safe_conv_id = |s: &str| -> bool {
                    !s.is_empty()
                        && s.len() <= 256
                        && !s.starts_with('-')
                        && !s.contains("..")
                        && s.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
                };
                let is_safe_model = |s: &str| -> bool {
                    !s.is_empty()
                        && s.len() <= 128
                        && !s.starts_with('-')
                        && s.bytes().all(|b| {
                            b.is_ascii_alphanumeric()
                                || matches!(b, b'.' | b'_' | b':' | b'/' | b'(' | b')' | b' ' | b'-')
                        })
                };
                let valid_conv_id = p
                    .get("conversationId")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| is_safe_conv_id(s));
                let valid_model = p
                    .get("model")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| is_safe_model(s));

                if canonical_agent_id == "claude" {
                    let mut claude_args = vec![
                        "-p".to_owned(),
                        safe_prompt.clone(),
                        "--output-format".to_owned(),
                        "stream-json".to_owned(),
                        "--verbose".to_owned(),
                    ];
                    if let Some(m) = valid_model {
                        claude_args.push("--model".to_owned());
                        claude_args.push(m.to_owned());
                    }
                    if let Some(c) = valid_conv_id {
                        claude_args.push("--resume".to_owned());
                        claude_args.push(c.to_owned());
                    }
                    spec.args = claude_args;
                } else if canonical_agent_id == "codex" {
                    let mut codex_args = vec!["exec".to_owned()];
                    if let Some(c) = valid_conv_id {
                        codex_args.push("resume".to_owned());
                        codex_args.push(c.to_owned());
                    }
                    codex_args.push("--json".to_owned());
                    if let Some(m) = valid_model
                        && !m.starts_with("claude-")
                        && !m.starts_with("gemini-")
                    {
                        codex_args.push("--model".to_owned());
                        codex_args.push(m.to_owned());
                    }
                    codex_args.push("--".to_owned());
                    codex_args.push(prompt.clone());
                    spec.args = codex_args;
                } else if canonical_agent_id == "copilot" {
                    spec.args = vec!["-p".to_owned(), safe_prompt.clone(), "-s".to_owned()];
                } else if canonical_agent_id == "antigravity" {
                    let mut agy_args = vec![
                        "-p".to_owned(),
                        safe_prompt.clone(),
                        "--output-format".to_owned(),
                        "stream-json".to_owned(),
                        "--dangerously-skip-permissions".to_owned(),
                    ];
                    if let Some(m) = valid_model
                        && !m.starts_with("claude-sonnet-4-5")
                        && !m.starts_with("gemini-3-")
                    {
                        agy_args.push("--model".to_owned());
                        agy_args.push(m.to_owned());
                    }
                    if let Some(c) = valid_conv_id {
                        agy_args.push("--conversation".to_owned());
                        agy_args.push(c.to_owned());
                    }
                    spec.args = agy_args;
                } else if canonical_agent_id == "gemini" {
                    let mut gemini_args = vec![
                        "-p".to_owned(),
                        safe_prompt.clone(),
                        "--output-format".to_owned(),
                        "stream-json".to_owned(),
                        "--yolo".to_owned(),
                    ];
                    if let Some(m) = valid_model
                        && !m.starts_with("claude-")
                        && !m.starts_with("gpt-")
                    {
                        gemini_args.push("--model".to_owned());
                        gemini_args.push(m.to_owned());
                    }
                    if let Some(c) = valid_conv_id {
                        gemini_args.push("--resume".to_owned());
                        gemini_args.push(c.to_owned());
                    }
                    spec.args = gemini_args;
                }
                let (launch_program, launch_args) = rt.prepare_agent_policy_launch(
                    &AgentPolicyLaunchContext {
                        project_id: &ws.project_id,
                        workspace_id: &ws.id,
                        ws_path: &ws.path,
                        agent_id: &canonical_agent_id,
                        is_pty: false,
                    },
                    spec.program,
                    spec.args,
                );
                let mut env_map = spec.env;
                env_map.extend(rt.policy_env_for_workspace(
                    &ws.project_id,
                    &ws.id,
                    &ws.path,
                    &session_id,
                    &canonical_agent_id,
                ));
                let env_vec: Vec<(String, String)> = env_map.into_iter().collect();
                let rt_clone = rt.clone();
                let sid_clone = session_id.clone();
                let info = rt.agent_supervisor.spawn_structured_turn(
                    crate::agent_runner::StructuredTurnRequest {
                        session_id: &session_id,
                        agent_id: &canonical_agent_id,
                        program: &launch_program,
                        args: &launch_args,
                        cwd: std::path::Path::new(&ws.path),
                        env_vars: &env_vec,
                    },
                    move |evt| {
                        rt_clone.emit_event(
                            "chat.delta",
                            serde_json::json!({ "sessionId": sid_clone, "event": evt }),
                        );
                    },
                )?;
                let _ = rt.stats.record(1, 0, 0, 0, 0);
                Ok(info)
            }),
            "usage.summary" => serialize_ok(req.id, &self.agent_supervisor.usage_summary()),
            "ratelimit.status" => serialize_ok(req.id, &self.agent_supervisor.list_rate_limits()),
            "ratelimit.record" => self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                let provider = p
                    .get("provider")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing provider".to_owned())?
                    .to_owned();
                let remaining_pct = p
                    .get("remainingPct")
                    .and_then(|v| v.as_u64())
                    .and_then(|v| u8::try_from(v.min(100)).ok())
                    .unwrap_or(100);
                let limited = p.get("limited").and_then(|v| v.as_bool()).unwrap_or(false);
                let win = crate::agent_runner::RateLimitWindow {
                    provider,
                    account_id: p
                        .get("accountId")
                        .and_then(|v| v.as_str())
                        .map(ToOwned::to_owned),
                    remaining_pct,
                    reset_at_ms: p.get("resetAtMs").and_then(|v| v.as_u64()),
                    retry_after_secs: p.get("retryAfterSecs").and_then(|v| v.as_u64()),
                    limited,
                    updated_at_ms: crate::storage::now_ms(),
                };
                rt.agent_supervisor.record_rate_limit(win.clone());
                rt.emit_event("ratelimit.updated", serde_json::json!(win));
                Ok(win)
            }),
            "agent.hooks.plan" => self.handle_m7_rpc::<serde_json::Value, _>(req, |_, p| {
                let agent_id = p
                    .get("agentId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing agentId".to_owned())?;
                let port = p
                    .get("port")
                    .and_then(|v| v.as_u64())
                    .and_then(|v| u16::try_from(v).ok())
                    .unwrap_or(4173);
                Ok(crate::agent_runner::build_agent_hook_install_plan(
                    agent_id, port,
                ))
            }),
            "acp.frame.build" => self.handle_m7_rpc::<serde_json::Value, _>(req, |_, p| {
                let id = p.get("id").and_then(|v| v.as_u64()).unwrap_or(1);
                let method = p
                    .get("method")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing method".to_owned())?;
                let params = p
                    .get("params")
                    .cloned()
                    .unwrap_or_else(|| serde_json::json!({}));
                crate::agent_runner::build_acp_jsonrpc_request(id, method, params)
            }),
            // Phases P6-P8: AI-Vault-Search, Webhooks HMAC Ingress, Orchestration Coordinator & MCP Bridge
            "vault.sessions.search" => self.handle_m7_rpc::<serde_json::Value, _>(req, |_, p| {
                let query = p.get("query").and_then(|v| v.as_str()).unwrap_or("");
                let provider = p.get("provider").and_then(|v| v.as_str());
                let cursor = p
                    .get("cursor")
                    .and_then(|v| v.as_u64())
                    .and_then(|v| usize::try_from(v).ok())
                    .unwrap_or(0);
                let limit = p
                    .get("limit")
                    .and_then(|v| v.as_u64())
                    .and_then(|v| usize::try_from(v).ok())
                    .unwrap_or(20);
                Ok(crate::ai_vault_search::search_external_sessions(
                    query, provider, cursor, limit,
                ))
            }),
            "webhook.verifyAndIngest" => {
                self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, p| {
                    let secret = p
                        .get("secret")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "missing secret".to_owned())?;
                    let signature = p
                        .get("signature")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "missing signature".to_owned())?;
                    let payload = p
                        .get("payload")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| "missing payload".to_owned())?;
                    let verified = crate::runtime_loops::verify_webhook_signature(
                        secret,
                        payload.as_bytes(),
                        signature,
                    );
                    if !verified {
                        return Err("invalid webhook HMAC signature".to_owned());
                    }
                    rt.emit_event(
                        "webhook.received",
                        serde_json::json!({ "bytes": payload.len(), "verified": true }),
                    );
                    Ok(serde_json::json!({ "verified": true, "bytes": payload.len() }))
                })
            }
            "orchestration.coordinator.step" => {
                self.handle_m7_rpc::<serde_json::Value, _>(req, |rt, _| {
                    let store = rt.orchestration()?;
                    let report =
                        crate::runtime_loops::evaluate_orchestration_coordinator_step(&store)?;
                    rt.emit_event("orchestration.progress", serde_json::json!(report));
                    Ok(report)
                })
            }
            "mcp.bridge.spec" => self.handle_m7_rpc::<serde_json::Value, _>(req, |_, p| {
                let agent_id = p
                    .get("agentId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing agentId".to_owned())?;
                let server_name = p
                    .get("serverName")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing serverName".to_owned())?;
                let command = p
                    .get("command")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing command".to_owned())?;
                let args: Vec<String> = p
                    .get("args")
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str().map(ToOwned::to_owned))
                            .collect()
                    })
                    .unwrap_or_default();
                crate::runtime_loops::build_mcp_agent_config_fragment(
                    agent_id,
                    server_name,
                    command,
                    &args,
                )
            }),
            // Phase P9: SSH config discovery, hardened SSH argv & serve service units
            "remote.ssh.parseConfig" => {
                serialize_ok(req.id, &crate::ssh_wsl::load_local_ssh_config())
            }
            "remote.ssh.buildArgs" => self.handle_m7_rpc::<serde_json::Value, _>(req, |_, p| {
                let user = p
                    .get("user")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing user".to_owned())?;
                let host = p
                    .get("host")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing host".to_owned())?;
                let port = p
                    .get("port")
                    .and_then(|v| v.as_u64())
                    .and_then(|v| u16::try_from(v).ok())
                    .unwrap_or(22);
                let local_forward = p.get("localForward").and_then(|v| v.as_str());
                let socks_port = p
                    .get("socksPort")
                    .and_then(|v| v.as_u64())
                    .and_then(|v| u16::try_from(v).ok());
                crate::ssh_wsl::build_ssh_command_args(user, host, port, local_forward, socks_port)
            }),
            "serve.service.spec" => self.handle_m7_rpc::<serde_json::Value, _>(req, |_, p| {
                let bind = p
                    .get("bind")
                    .and_then(|v| v.as_str())
                    .unwrap_or("127.0.0.1:4173");
                let bin = std::env::current_exe()
                    .unwrap_or_else(|_| PathBuf::from("/usr/local/bin/harpia"));
                Ok(serde_json::json!({
                    "systemd": crate::ssh_wsl::render_systemd_user_unit(&bin, bind),
                    "launchd": crate::ssh_wsl::render_launchd_plist(&bin, bind),
                }))
            }),
            // Agent Control Plane, Human-in-the-Loop 2FA Approvals & Live UI Bridge
            "control.policy.list" => serialize_ok(req.id, &crate::agent_control::all_policy_rules()),
            "control.audit.list" => {
                let params = if req.params.is_null() {
                    ControlAuditListParams::default()
                } else {
                    match serde_json::from_value::<ControlAuditListParams>(req.params) {
                        Ok(p) => p,
                        Err(err) => {
                            return RpcResponse::failure(
                                req.id,
                                RpcErrorCode::InvalidParams,
                                format!("invalid params: {err}"),
                            );
                        }
                    }
                };
                serialize_ok(req.id, &self.agent_control.list_audit_entries(&params))
            }
            "control.approval.list" => {
                let params = if req.params.is_null() {
                    ApprovalListParams::default()
                } else {
                    match serde_json::from_value::<ApprovalListParams>(req.params) {
                        Ok(p) => p,
                        Err(err) => {
                            return RpcResponse::failure(
                                req.id,
                                RpcErrorCode::InvalidParams,
                                format!("invalid params: {err}"),
                            );
                        }
                    }
                };
                let items = self
                    .agent_control
                    .list_approvals(caller, params.pending_only);
                serialize_ok(req.id, &items)
            }
            "control.approval.wait" => {
                match serde_json::from_value::<ApprovalWaitParams>(req.params) {
                    Ok(p) => {
                        let timeout_ms = p.timeout_ms.unwrap_or(60_000);
                        match self.agent_control.wait_for_approval(&p.request_id, timeout_ms) {
                            Ok((status, grant_id, timed_out)) => serialize_ok(
                                req.id,
                                &ApprovalWaitResult {
                                    request_id: p.request_id,
                                    status,
                                    grant_id,
                                    timed_out,
                                },
                            ),
                            Err(err) => RpcResponse::failure(
                                req.id,
                                RpcErrorCode::InvalidParams,
                                err,
                            ),
                        }
                    }
                    Err(err) => RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("invalid params: {err}"),
                    ),
                }
            }
            "control.approval.resolve" => {
                if !caller.is_human() {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::PolicyDenied,
                        "only HumanUi may resolve approval requests".to_owned(),
                    );
                }
                match serde_json::from_value::<ApprovalResolveParams>(req.params) {
                    Ok(p) => {
                        match self.agent_control.resolve_approval(caller, &p) {
                            Ok((mut res, redacted, secret_fill)) => {
                                if let Some(spec) = secret_fill
                                    && p.approve
                                    && let Some(raw_value) = p.secret_value.as_deref()
                                {
                                    let scope = match spec.scope.to_ascii_lowercase().as_str() {
                                        "project" => SecretScopeKind::Project,
                                        "folder" => SecretScopeKind::Folder,
                                        _ => SecretScopeKind::Global,
                                    };
                                    let stage = match spec
                                        .stage
                                        .as_deref()
                                        .unwrap_or("both")
                                        .to_ascii_lowercase()
                                        .as_str()
                                    {
                                        "build" => Some(SecretStage::Build),
                                        "runtime" => Some(SecretStage::Runtime),
                                        _ => Some(SecretStage::Both),
                                    };
                                    let vault = match self.vault() {
                                        Ok(v) => v,
                                        Err(err) => {
                                            return RpcResponse::failure(
                                                req.id,
                                                RpcErrorCode::InternalError,
                                                err,
                                            );
                                        }
                                    };
                                    if let Err(err) = vault.secrets.set_secret(SetScopedSecretParams {
                                        name: spec.name,
                                        value: Some(raw_value.to_owned()),
                                        scope,
                                        project_id: spec.project_id,
                                        folder_scope: spec.folder_path,
                                        stage,
                                        exposure: Some(SecretExposure::Sealed),
                                        binding: Some(SecretBindingKind::HostVault),
                                        external_ref: None,
                                    }) {
                                        return RpcResponse::failure(
                                            req.id,
                                            RpcErrorCode::InternalError,
                                            format!("failed to store human-filled secret: {err}"),
                                        );
                                    }
                                    res.secret_stored = true;
                                }
                                self.emit_event(
                                    "approval.resolved",
                                    serde_json::to_value(&redacted).unwrap_or_default(),
                                );
                                serialize_ok(req.id, &res)
                            }
                            Err(err) => RpcResponse::failure(
                                req.id,
                                RpcErrorCode::InvalidParams,
                                err,
                            ),
                        }
                    }
                    Err(err) => RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("invalid params: {err}"),
                    ),
                }
            }
            "vault.secret.requestFromUser" => {
                match serde_json::from_value::<RequestSecretFromUserParams>(req.params) {
                    Ok(p) => {
                        let name = p.name.trim().to_owned();
                        if name.is_empty() {
                            return RpcResponse::failure(
                                req.id,
                                RpcErrorCode::InvalidParams,
                                "secret name must not be empty".to_owned(),
                            );
                        }
                        let spec = SecretFillSpec {
                            name: name.clone(),
                            scope: p.scope.clone(),
                            project_id: p.project_id.clone(),
                            folder_path: p.folder_path.clone(),
                            stage: p.stage.clone(),
                            reason: p.reason.clone(),
                        };
                        let payload_sha256 = crate::agent_control::compute_payload_sha256(
                            "vault.secret.requestFromUser",
                            &serde_json::to_value(&spec).unwrap_or_default(),
                        );
                        let summary = format!(
                            "Enter secret '{}' ({} scope): {}",
                            name, p.scope, p.reason
                        );
                        let (full_rec, _) = self.agent_control.create_approval_request(
                            "vault.secret.requestFromUser",
                            AgentPolicyTier::RequireStrong2Fa,
                            caller,
                            summary,
                            payload_sha256,
                            Some(spec),
                        );
                        self.emit_event(
                            "approval.requested",
                            serde_json::to_value(&full_rec).unwrap_or_default(),
                        );
                        serialize_ok(
                            req.id,
                            &RequestSecretFromUserResult {
                                request_id: full_rec.id,
                                status: full_rec.status,
                                name,
                                scope: p.scope,
                                expires_at_ms: full_rec.expires_at_ms,
                            },
                        )
                    }
                    Err(err) => RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("invalid params: {err}"),
                    ),
                }
            }
            "ui.state.get" => serialize_ok(req.id, &self.agent_control.get_ui_snapshot()),
            "ui.state.report" => {
                if !caller.is_human() {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::PolicyDenied,
                        "only HumanUi may report live UI state".to_owned(),
                    );
                }
                match serde_json::from_value::<UiSnapshot>(req.params) {
                    Ok(snapshot) => {
                        self.agent_control.set_ui_snapshot(snapshot);
                        serialize_ok(req.id, &serde_json::json!({ "ok": true }))
                    }
                    Err(err) => RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("invalid params: {err}"),
                    ),
                }
            }
            "ui.command.ack" => {
                if !caller.is_human() {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::PolicyDenied,
                        "only HumanUi may acknowledge UI commands".to_owned(),
                    );
                }
                match serde_json::from_value::<UiCommandAckParams>(req.params) {
                    Ok(ack) => {
                        self.agent_control.record_ui_ack(ack);
                        serialize_ok(req.id, &serde_json::json!({ "ok": true }))
                    }
                    Err(err) => RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("invalid params: {err}"),
                    ),
                }
            }
            "ui.dispatch" => match serde_json::from_value::<UiDispatchParams>(req.params) {
                Ok(p) => {
                    let command_id = format!("uicmd-{}", uuid::Uuid::new_v4().simple());
                    let event = UiCommandEvent {
                        command_id: command_id.clone(),
                        action: p.action,
                        caller_kind: caller.kind,
                        caller_agent: caller.agent_name.clone(),
                    };
                    self.emit_event(
                        "ui.command",
                        serde_json::to_value(&event).unwrap_or_default(),
                    );
                    if p.wait_for_ack {
                        let timeout_ms = p.timeout_ms.unwrap_or(5_000);
                        match self.agent_control.wait_for_ui_ack(&command_id, timeout_ms) {
                            Some(ack) => serialize_ok(
                                req.id,
                                &UiDispatchResult {
                                    command_id,
                                    dispatched: true,
                                    acknowledged: ack.ok,
                                    error: ack.error,
                                },
                            ),
                            None => serialize_ok(
                                req.id,
                                &UiDispatchResult {
                                    command_id,
                                    dispatched: true,
                                    acknowledged: false,
                                    error: Some("UI did not acknowledge command before timeout".to_owned()),
                                },
                            ),
                        }
                    } else {
                        serialize_ok(
                            req.id,
                            &UiDispatchResult {
                                command_id,
                                dispatched: true,
                                acknowledged: false,
                                error: None,
                            },
                        )
                    }
                }
                Err(err) => RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params: {err}"),
                ),
            },
            other => RpcResponse::failure(
                req.id,
                RpcErrorCode::MethodNotFound,
                format!("unknown RPC method '{other}'"),
            ),
        }
    }

    fn with_wm<T, F>(&self, id: String, op: F) -> RpcResponse
    where
        T: serde::Serialize,
        F: FnOnce(&WorkspaceManager) -> Result<T, crate::workspaces::WorkspaceError>,
    {
        let wm = match self.workspaces() {
            Ok(wm) => wm,
            Err(err) => return RpcResponse::failure(id, RpcErrorCode::InternalError, err),
        };
        match op(&wm) {
            Ok(val) => serialize_ok(id, &val),
            Err(err) => {
                let code = match &err {
                    crate::workspaces::WorkspaceError::InvalidPath(_)
                    | crate::workspaces::WorkspaceError::EmptyName
                    | crate::workspaces::WorkspaceError::NotAWorktree(_)
                    | crate::workspaces::WorkspaceError::NotATaskFolder(_)
                    | crate::workspaces::WorkspaceError::ArchivedWorkspace(_)
                    | crate::workspaces::WorkspaceError::FileService(_)
                    | crate::workspaces::WorkspaceError::ProjectNotFound(_)
                    | crate::workspaces::WorkspaceError::WorkspaceNotFound(_)
                    | crate::workspaces::WorkspaceError::MemberNotFound(_)
                    | crate::workspaces::WorkspaceError::CannotModifyRootWorkspace(_)
                    | crate::workspaces::WorkspaceError::CannotUpgradeProject(_)
                    | crate::workspaces::WorkspaceError::DirtyWorkspace(_)
                    | crate::workspaces::WorkspaceError::Policy(_)
                    | crate::workspaces::WorkspaceError::Search(_)
                    | crate::workspaces::WorkspaceError::Storage(
                        crate::storage::StorageError::CasConflict { .. },
                    )
                    | crate::workspaces::WorkspaceError::Git(crate::git::GitError::InvalidRef(_)) => {
                        RpcErrorCode::InvalidParams
                    }
                    _ => RpcErrorCode::InternalError,
                };
                RpcResponse::failure(id, code, err.to_string())
            }
        }
    }

    fn with_wm_params<P, T>(
        &self,
        req: RpcRequest,
        op: impl FnOnce(&WorkspaceManager, P) -> Result<T, crate::workspaces::WorkspaceError>,
    ) -> RpcResponse
    where
        P: serde::de::DeserializeOwned,
        T: serde::Serialize,
    {
        let params: P = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for {}: {err}", req.method),
                );
            }
        };
        self.with_wm(req.id, |wm| op(wm, params))
    }

    fn with_journal_params<P, T>(
        &self,
        req: RpcRequest,
        op: impl FnOnce(&AgentJournalStore, P) -> Result<T, AgentStoreError>,
    ) -> RpcResponse
    where
        P: serde::de::DeserializeOwned,
        T: serde::Serialize,
    {
        let params: P = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for {}: {err}", req.method),
                );
            }
        };
        let journal = match self.agent_journal() {
            Ok(j) => j,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match op(&journal, params) {
            Ok(val) => serialize_ok(req.id, &val),
            Err(err) => store_err_response(req.id, err),
        }
    }

    fn handle_m7_rpc<P, T>(
        &self,
        req: RpcRequest,
        op: impl FnOnce(&Self, P) -> Result<T, String>,
    ) -> RpcResponse
    where
        P: serde::de::DeserializeOwned,
        T: serde::Serialize,
    {
        let params: P = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for {}: {err}", req.method),
                );
            }
        };
        match op(self, params) {
            Ok(val) => serialize_ok(req.id, &val),
            Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err),
        }
    }

    fn handle_vault_rpc<P, T>(
        &self,
        req: RpcRequest,
        op: impl FnOnce(&VaultManager, P) -> Result<T, String>,
    ) -> RpcResponse
    where
        P: serde::de::DeserializeOwned,
        T: serde::Serialize,
    {
        let params: P = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for {}: {err}", req.method),
                );
            }
        };
        let vault = match self.vault() {
            Ok(v) => v,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match op(&vault, params) {
            Ok(val) => serialize_ok(req.id, &val),
            Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err),
        }
    }

    fn handle_agent_launch(&self, req: RpcRequest) -> RpcResponse {
        let params: LaunchAgentParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for agent.launch: {err}"),
                );
            }
        };
        let def = match find_agent_definition(&params.agent_id) {
            Ok(d) => d,
            Err(err) => {
                return RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err.to_string());
            }
        };
        let wm = match self.workspaces() {
            Ok(wm) => wm,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        let ws = match require_active_workspace(&wm, &params.workspace_id) {
            Ok(ws) => ws,
            Err(err) => {
                return RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err.to_string());
            }
        };
        if ws.is_sleeping {
            return RpcResponse::failure(
                req.id,
                RpcErrorCode::InvalidParams,
                format!("cannot launch agent in sleeping workspace '{}'", ws.id),
            );
        }

        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
            .unwrap_or(0);
        let clean_account_id = params
            .account_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let account_home = if let Some(ref acct_id) = clean_account_id {
            let journal = match self.agent_journal() {
                Ok(j) => j,
                Err(err) => {
                    return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err);
                }
            };
            match journal.get_account(acct_id) {
                Ok(Some(acct)) if acct.provider != def.id => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!(
                            "account '{}' belongs to provider '{}', not '{}'",
                            acct.id, acct.provider, def.id
                        ),
                    );
                }
                Ok(Some(acct)) if acct.paused => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("account '{}' is paused", acct.label),
                    );
                }
                Ok(Some(acct)) if acct.cooldown_until_ms.is_some_and(|until| until > now_ms) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("account '{}' is on rate-limit cooldown", acct.label),
                    );
                }
                Ok(Some(acct)) => Some(acct.home_dir),
                Ok(None) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("account '{acct_id}' not found"),
                    );
                }
                Err(err) => return store_err_response(req.id, err),
            }
        } else {
            None
        };

        let spec = match build_launch_spec(&def, params.prompt.as_deref(), account_home.as_deref())
        {
            Ok(s) => s,
            Err(err) => {
                return RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err.to_string());
            }
        };

        let (launch_program, launch_args) = self.prepare_agent_policy_launch(
            &AgentPolicyLaunchContext {
                project_id: &ws.project_id,
                workspace_id: &ws.id,
                ws_path: &ws.path,
                agent_id: &def.id,
                is_pty: true,
            },
            spec.program,
            spec.args,
        );
        let mut full_cmd = vec![launch_program.clone()];
        full_cmd.extend(launch_args.clone());

        let term_params = CreateTerminalParams {
            workspace_id: Some(ws.id.clone()),
            cwd: Some(ws.path.clone()),
            shell: Some(launch_program),
            args: Some(launch_args),
            title: Some(def.name.clone()),
            cols: params.cols,
            rows: params.rows,
            inject_shell_integration: Some(false),
        };
        let mut launch_env = spec.env;
        launch_env.extend(self.policy_env_for_workspace(
            &ws.project_id,
            &ws.id,
            &ws.path,
            &format!("agent-{}", uuid::Uuid::new_v4().simple()),
            &def.id,
        ));
        match self.pty.spawn_with_env_and_tier(
            term_params,
            &launch_env,
            harpia_protocol::EnvSanitizationTier::AgentAndVault,
        ) {
            Ok(session) => {
                if let Some(stdin_prompt) = spec.stdin_prompt {
                    let mut bytes = stdin_prompt.into_bytes();
                    bytes.push(b'\n');
                    let _ = self.pty.write(&session.id, &bytes, None);
                }
                serialize_ok(
                    req.id,
                    &LaunchAgentResult {
                        terminal_id: session.id,
                        channel_id: session.pty_id,
                        agent_id: def.id,
                        account_id: params.account_id,
                        command: full_cmd,
                    },
                )
            }
            Err(err) => pty_err_response(req.id, err),
        }
    }

    fn handle_chat_create(&self, req: RpcRequest) -> RpcResponse {
        let params: CreateChatSessionParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for chat.create: {err}"),
                );
            }
        };
        if let Err(err) = find_agent_definition(&params.agent_id) {
            return RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err.to_string());
        }
        let wm = match self.workspaces() {
            Ok(wm) => wm,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        let ws = match require_active_workspace(&wm, &params.workspace_id) {
            Ok(ws) => ws,
            Err(err) => {
                return RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err.to_string());
            }
        };
        if ws.is_sleeping {
            return RpcResponse::failure(
                req.id,
                RpcErrorCode::InvalidParams,
                format!("cannot create chat in sleeping workspace '{}'", ws.id),
            );
        }
        let journal = match self.agent_journal() {
            Ok(j) => j,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match journal.create_session(params) {
            Ok(sess) => serialize_ok(req.id, &sess),
            Err(err) => store_err_response(req.id, err),
        }
    }

    fn handle_chat_send(&self, req: RpcRequest) -> RpcResponse {
        let params: SendChatMessageParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for chat.send: {err}"),
                );
            }
        };
        if params.content.trim().is_empty() {
            return RpcResponse::failure(
                req.id,
                RpcErrorCode::InvalidParams,
                "message content cannot be empty",
            );
        }
        let journal = match self.agent_journal() {
            Ok(j) => j,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        let sess = match journal.get_session(&params.session_id) {
            Ok(Some(s)) => s,
            Ok(None) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("chat session '{}' not found", params.session_id),
                );
            }
            Err(err) => return store_err_response(req.id, err),
        };
        if matches!(
            sess.status,
            harpia_protocol::ChatSessionStatus::Archived
                | harpia_protocol::ChatSessionStatus::Sleeping
        ) {
            return RpcResponse::failure(
                req.id,
                RpcErrorCode::InvalidParams,
                format!(
                    "cannot send message to archived or sleeping chat session '{}'",
                    sess.id
                ),
            );
        }
        let wm = match self.workspaces() {
            Ok(wm) => wm,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        let ws = match require_active_workspace(&wm, &sess.workspace_id) {
            Ok(ws) => ws,
            Err(err) => {
                return RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err.to_string());
            }
        };
        if ws.is_sleeping {
            return RpcResponse::failure(
                req.id,
                RpcErrorCode::InvalidParams,
                format!("cannot send message in sleeping workspace '{}'", ws.id),
            );
        }
        if params.create_checkpoint.unwrap_or(false) {
            let git_ws = match require_active_git_workspace(&wm, &sess.workspace_id) {
                Ok(g) => g,
                Err(err) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        err.to_string(),
                    );
                }
            };
            if let Err(err) = journal.create_checkpoint(
                wm.git(),
                &sess.id,
                std::path::Path::new(&git_ws.path),
                Some("Pre-turn automatic checkpoint"),
            ) {
                return store_err_response(req.id, err);
            }
        }
        match journal.send_message(params) {
            Ok(msg) => serialize_ok(req.id, &msg),
            Err(err) => store_err_response(req.id, err),
        }
    }

    fn handle_checkpoint_create(&self, req: RpcRequest) -> RpcResponse {
        let params: CreateCheckpointParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for chat.checkpointCreate: {err}"),
                );
            }
        };
        let journal = match self.agent_journal() {
            Ok(j) => j,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        let sess = match journal.get_session(&params.session_id) {
            Ok(Some(s)) => s,
            Ok(None) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("chat session '{}' not found", params.session_id),
                );
            }
            Err(err) => return store_err_response(req.id, err),
        };
        if matches!(
            sess.status,
            harpia_protocol::ChatSessionStatus::Archived
                | harpia_protocol::ChatSessionStatus::Sleeping
        ) {
            return RpcResponse::failure(
                req.id,
                RpcErrorCode::InvalidParams,
                format!(
                    "cannot create checkpoint on archived or sleeping chat session '{}'",
                    sess.id
                ),
            );
        }
        let wm = match self.workspaces() {
            Ok(wm) => wm,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        let ws = match require_active_git_workspace(&wm, &sess.workspace_id) {
            Ok(ws) => ws,
            Err(err) => {
                return RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err.to_string());
            }
        };
        if ws.is_sleeping {
            return RpcResponse::failure(
                req.id,
                RpcErrorCode::InvalidParams,
                format!("cannot create checkpoint in sleeping workspace '{}'", ws.id),
            );
        }
        match journal.create_checkpoint(
            wm.git(),
            &sess.id,
            std::path::Path::new(&ws.path),
            params.label.as_deref(),
        ) {
            Ok(ckpt) => serialize_ok(req.id, &ckpt),
            Err(err) => store_err_response(req.id, err),
        }
    }

    fn handle_checkpoint_restore(&self, req: RpcRequest) -> RpcResponse {
        let params: RestoreCheckpointParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for chat.checkpointRestore: {err}"),
                );
            }
        };
        let journal = match self.agent_journal() {
            Ok(j) => j,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        let (meta, _) = match journal.get_checkpoint_meta(&params.checkpoint_id) {
            Ok(Some(v)) => v,
            Ok(None) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("checkpoint '{}' not found", params.checkpoint_id),
                );
            }
            Err(err) => return store_err_response(req.id, err),
        };
        let wm = match self.workspaces() {
            Ok(wm) => wm,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        let ws = match require_active_git_workspace(&wm, &meta.workspace_id) {
            Ok(ws) => ws,
            Err(err) => {
                return RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err.to_string());
            }
        };
        if ws.is_sleeping {
            return RpcResponse::failure(
                req.id,
                RpcErrorCode::InvalidParams,
                format!(
                    "cannot restore checkpoint in sleeping workspace '{}'",
                    ws.id
                ),
            );
        }
        if let Ok(Some(reason)) = self.unsaved_editors.hold_reason(&ws.id) {
            return RpcResponse::failure(
                req.id,
                RpcErrorCode::InvalidParams,
                format!(
                    "save or discard unsaved editor changes before restoring checkpoint: {reason}"
                ),
            );
        }
        match journal.restore_checkpoint_to_worktree(
            wm.git(),
            &params.checkpoint_id,
            std::path::Path::new(&ws.path),
        ) {
            Ok(rec) => serialize_ok(req.id, &rec),
            Err(err) => store_err_response(req.id, err),
        }
    }

    fn handle_artifact_create(&self, req: RpcRequest) -> RpcResponse {
        let params: CreateArtifactParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for artifact.create: {err}"),
                );
            }
        };
        let wm = match self.workspaces() {
            Ok(wm) => wm,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        let ws = match require_active_workspace(&wm, &params.workspace_id) {
            Ok(ws) => ws,
            Err(err) => {
                return RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err.to_string());
            }
        };
        if ws.is_sleeping {
            return RpcResponse::failure(
                req.id,
                RpcErrorCode::InvalidParams,
                format!("cannot create artifact in sleeping workspace '{}'", ws.id),
            );
        }
        let journal = match self.agent_journal() {
            Ok(j) => j,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match journal.create_artifact(params) {
            Ok(art) => serialize_ok(req.id, &art),
            Err(err) => store_err_response(req.id, err),
        }
    }

    fn handle_workspace_sleep(&self, req: RpcRequest) -> RpcResponse {
        let params: WorkspaceSleepParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for workspace.sleep: {err}"),
                );
            }
        };
        let wm = match self.workspaces() {
            Ok(wm) => wm,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        let journal = match self.agent_journal() {
            Ok(j) => j,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        if params.sleeping {
            match journal.hold_reason(&params.id) {
                Ok(Some(reason)) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("cannot sleep workspace '{}': {reason}", params.id),
                    );
                }
                Err(err) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InternalError,
                        format!("failed to verify active chat holds before sleep: {err}"),
                    );
                }
                Ok(None) => {}
            }
            match self.orchestration().and_then(|o| {
                o.active_dispatch_count_for_workspace(&params.id)
                    .map_err(|e| e.to_string())
            }) {
                Ok(count) if count > 0 => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!(
                            "cannot sleep workspace '{}': workspace has {count} active orchestration run(s)/dispatch(es)",
                            params.id
                        ),
                    );
                }
                Err(err) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InternalError,
                        format!("failed to verify orchestration holds before sleep: {err}"),
                    );
                }
                Ok(_) => {}
            }
            let updated = match wm.set_sleeping(&params.id, true) {
                Ok(u) => u,
                Err(err) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        err.to_string(),
                    );
                }
            };
            if let Err(err) = journal.sleep_workspace_sessions(&params.id) {
                let _ = wm.set_sleeping(&params.id, false);
                return store_err_response(req.id, err);
            }
            let _ = self.pty.kill_terminals_for_workspace(&params.id);
            serialize_ok(req.id, &updated)
        } else {
            let updated = match wm.set_sleeping(&params.id, false) {
                Ok(u) => u,
                Err(err) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        err.to_string(),
                    );
                }
            };
            if let Err(err) = journal.wake_workspace_sessions(&params.id) {
                return store_err_response(req.id, err);
            }
            serialize_ok(req.id, &updated)
        }
    }

    fn handle_workspace_delete_permanent(&self, req: RpcRequest) -> RpcResponse {
        let params: WorkspaceIdParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for workspace.deletePermanent: {err}"),
                );
            }
        };
        let force = params.force.unwrap_or(false);
        let wm = match self.workspaces() {
            Ok(wm) => wm,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        let journal = match self.agent_journal() {
            Ok(j) => j,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        // Pre-validate workspace exists and is not root BEFORE killing any PTYs.
        let ws = match wm.storage().get_workspace(&params.id) {
            Ok(Some(ws)) => ws,
            Ok(None) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("workspace '{}' not found", params.id),
                );
            }
            Err(err) => {
                return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err.to_string());
            }
        };
        let is_root = wm
            .storage()
            .get_project(&ws.project_id)
            .ok()
            .flatten()
            .is_some_and(|proj| proj.root_path == ws.path);
        if is_root {
            return RpcResponse::failure(
                req.id,
                RpcErrorCode::InvalidParams,
                format!("cannot permanently delete root workspace '{}'", ws.name),
            );
        }
        if !force {
            match journal.hold_reason(&params.id) {
                Ok(Some(reason)) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!(
                            "cannot permanently delete workspace '{}': {reason}",
                            params.id
                        ),
                    );
                }
                Err(err) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InternalError,
                        format!("failed to verify active chat holds: {err}"),
                    );
                }
                Ok(None) => {}
            }
            match self.unsaved_editors.hold_reason(&params.id) {
                Ok(Some(reason)) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!(
                            "cannot permanently delete workspace '{}': {reason}",
                            params.id
                        ),
                    );
                }
                Err(err) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InternalError,
                        format!("failed to verify unsaved editor holds: {err}"),
                    );
                }
                Ok(None) => {}
            }
            match self.pty.has_active_terminals_for_workspace(&params.id) {
                Ok(true) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!(
                            "cannot permanently delete workspace '{}': workspace has active terminal sessions",
                            params.id
                        ),
                    );
                }
                Err(err) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InternalError,
                        format!("failed to verify active terminal holds: {err}"),
                    );
                }
                Ok(false) => {}
            }
            match self.orchestration().and_then(|o| {
                o.active_dispatch_count_for_workspace(&params.id)
                    .map_err(|e| e.to_string())
            }) {
                Ok(count) if count > 0 => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!(
                            "cannot permanently delete workspace '{}': workspace has {count} active orchestration run(s)/dispatch(es)",
                            params.id
                        ),
                    );
                }
                Err(err) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InternalError,
                        format!("failed to verify orchestration holds: {err}"),
                    );
                }
                Ok(_) => {}
            }
        } else {
            let _ = self.pty.kill_terminals_for_workspace(&params.id);
        }

        let deleted = match wm.delete_workspace_permanent(&params.id, force) {
            Ok(d) => d,
            Err(err) => {
                let code = match &err {
                    crate::workspaces::WorkspaceError::DirtyWorkspace(_)
                    | crate::workspaces::WorkspaceError::CannotModifyRootWorkspace(_)
                    | crate::workspaces::WorkspaceError::WorkspaceNotFound(_) => {
                        RpcErrorCode::InvalidParams
                    }
                    _ => RpcErrorCode::InternalError,
                };
                return RpcResponse::failure(req.id, code, err.to_string());
            }
        };
        let _ = self.unsaved_editors.set_dirty_paths(&params.id, Vec::new());
        let _ = journal.delete_workspace_data(&params.id);
        serialize_ok(req.id, &deleted)
    }

    fn require_awake_workspace_for_session(
        &self,
        session_id: &str,
    ) -> Result<Arc<AgentJournalStore>, (RpcErrorCode, String)> {
        let journal = self
            .agent_journal()
            .map_err(|e| (RpcErrorCode::InternalError, e))?;
        let sess = journal
            .get_session(session_id)
            .map_err(|e| (RpcErrorCode::InternalError, e.to_string()))?
            .ok_or_else(|| {
                (
                    RpcErrorCode::InvalidParams,
                    format!("chat session '{session_id}' not found"),
                )
            })?;
        let wm = self
            .workspaces()
            .map_err(|e| (RpcErrorCode::InternalError, e))?;
        let ws = require_active_workspace(&wm, &sess.workspace_id)
            .map_err(|e| (RpcErrorCode::InvalidParams, e.to_string()))?;
        if ws.is_sleeping {
            return Err((
                RpcErrorCode::InvalidParams,
                format!("cannot mutate chat in sleeping workspace '{}'", ws.id),
            ));
        }
        Ok(journal)
    }

    fn handle_chat_set_status(&self, req: RpcRequest) -> RpcResponse {
        let params: SetChatStatusParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for chat.setStatus: {err}"),
                );
            }
        };
        let journal = match self.require_awake_workspace_for_session(&params.session_id) {
            Ok(j) => j,
            Err((code, msg)) => return RpcResponse::failure(req.id, code, msg),
        };
        match journal.set_session_status(&params.session_id, params.status) {
            Ok(s) => serialize_ok(req.id, &s),
            Err(err) => store_err_response(req.id, err),
        }
    }

    fn handle_chat_enqueue(&self, req: RpcRequest) -> RpcResponse {
        let params: EnqueueChatMessageParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for chat.enqueue: {err}"),
                );
            }
        };
        let journal = match self.require_awake_workspace_for_session(&params.session_id) {
            Ok(j) => j,
            Err((code, msg)) => return RpcResponse::failure(req.id, code, msg),
        };
        match journal.enqueue_message(params) {
            Ok(item) => serialize_ok(req.id, &item),
            Err(err) => store_err_response(req.id, err),
        }
    }

    fn handle_chat_fork(&self, req: RpcRequest) -> RpcResponse {
        let params: ForkChatParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for chat.fork: {err}"),
                );
            }
        };
        let journal = match self.require_awake_workspace_for_session(&params.session_id) {
            Ok(j) => j,
            Err((code, msg)) => return RpcResponse::failure(req.id, code, msg),
        };
        match journal.fork_session(params) {
            Ok(sess) => serialize_ok(req.id, &sess),
            Err(err) => store_err_response(req.id, err),
        }
    }

    fn handle_artifact_update(&self, req: RpcRequest) -> RpcResponse {
        let params: UpdateArtifactParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for artifact.update: {err}"),
                );
            }
        };
        let journal = match self.agent_journal() {
            Ok(j) => j,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        let art = match journal.get_artifact(&params.id) {
            Ok(Some(a)) => a,
            Ok(None) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("artifact '{}' not found", params.id),
                );
            }
            Err(err) => return store_err_response(req.id, err),
        };
        let wm = match self.workspaces() {
            Ok(wm) => wm,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        let ws = match require_active_workspace(&wm, &art.workspace_id) {
            Ok(ws) => ws,
            Err(err) => {
                return RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err.to_string());
            }
        };
        if ws.is_sleeping {
            return RpcResponse::failure(
                req.id,
                RpcErrorCode::InvalidParams,
                format!("cannot update artifact in sleeping workspace '{}'", ws.id),
            );
        }
        match journal.update_artifact(params) {
            Ok(updated) => serialize_ok(req.id, &updated),
            Err(err) => store_err_response(req.id, err),
        }
    }

    fn handle_artifact_delete(&self, req: RpcRequest) -> RpcResponse {
        let params: ArtifactIdParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for artifact.delete: {err}"),
                );
            }
        };
        let journal = match self.agent_journal() {
            Ok(j) => j,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        if let Ok(Some(art)) = journal.get_artifact(&params.id) {
            let wm = match self.workspaces() {
                Ok(wm) => wm,
                Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
            };
            let ws = match require_active_workspace(&wm, &art.workspace_id) {
                Ok(ws) => ws,
                Err(err) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        err.to_string(),
                    );
                }
            };
            if ws.is_sleeping {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("cannot delete artifact in sleeping workspace '{}'", ws.id),
                );
            }
        }
        match journal.delete_artifact(&params.id) {
            Ok(deleted) => serialize_ok(req.id, &deleted),
            Err(err) => store_err_response(req.id, err),
        }
    }

    fn handle_collab_member_list(&self, req: RpcRequest) -> RpcResponse {
        let store = match self.collab() {
            Ok(s) => s,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match store.list_members() {
            Ok(list) => serialize_ok(req.id, &list),
            Err(err) => collab_err_response(req.id, err),
        }
    }

    fn handle_collab_member_upsert(&self, req: RpcRequest) -> RpcResponse {
        let params: UpsertTeamMemberParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for collab.member.upsert: {err}"),
                );
            }
        };
        let store = match self.collab() {
            Ok(s) => s,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match store.upsert_member(params) {
            Ok(member) => {
                if let Ok(val) = serde_json::to_value(&member) {
                    self.emit_event("collab.member.changed", val);
                }
                serialize_ok(req.id, &member)
            }
            Err(err) => collab_err_response(req.id, err),
        }
    }

    fn handle_collab_member_delete(&self, req: RpcRequest) -> RpcResponse {
        let params: DeleteTeamMemberParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for collab.member.delete: {err}"),
                );
            }
        };
        let store = match self.collab() {
            Ok(s) => s,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match store.delete_member(&params.id) {
            Ok(deleted) => {
                if deleted {
                    self.emit_event(
                        "collab.member.changed",
                        serde_json::json!({ "deletedId": params.id }),
                    );
                }
                serialize_ok(req.id, &deleted)
            }
            Err(err) => collab_err_response(req.id, err),
        }
    }

    fn handle_collab_topic_list(&self, req: RpcRequest) -> RpcResponse {
        let params: ListCollabTopicsParams = if req.params.is_null() {
            ListCollabTopicsParams::default()
        } else {
            match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(err) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("invalid params for collab.topic.list: {err}"),
                    );
                }
            }
        };
        let store = match self.collab() {
            Ok(s) => s,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match store.list_topics(params) {
            Ok(list) => serialize_ok(req.id, &list),
            Err(err) => collab_err_response(req.id, err),
        }
    }

    fn handle_collab_topic_create(&self, req: RpcRequest) -> RpcResponse {
        let params: CreateCollabTopicParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for collab.topic.create: {err}"),
                );
            }
        };
        let store = match self.collab() {
            Ok(s) => s,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match store.create_topic(params) {
            Ok(topic) => {
                if let Ok(val) = serde_json::to_value(&topic) {
                    self.emit_event("collab.topic.changed", val);
                }
                serialize_ok(req.id, &topic)
            }
            Err(err) => collab_err_response(req.id, err),
        }
    }

    fn handle_collab_topic_update(&self, req: RpcRequest) -> RpcResponse {
        let params: UpdateCollabTopicParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for collab.topic.update: {err}"),
                );
            }
        };
        let store = match self.collab() {
            Ok(s) => s,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match store.update_topic(params) {
            Ok(topic) => {
                if let Ok(val) = serde_json::to_value(&topic) {
                    self.emit_event("collab.topic.changed", val);
                }
                serialize_ok(req.id, &topic)
            }
            Err(err) => collab_err_response(req.id, err),
        }
    }

    fn handle_collab_topic_mark_read(&self, req: RpcRequest) -> RpcResponse {
        let params: CollabTopicIdParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for collab.topic.markRead: {err}"),
                );
            }
        };
        let store = match self.collab() {
            Ok(s) => s,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match store.mark_topic_read(&params.id) {
            Ok(topic) => {
                if let Ok(val) = serde_json::to_value(&topic) {
                    self.emit_event("collab.topic.changed", val);
                }
                serialize_ok(req.id, &topic)
            }
            Err(err) => collab_err_response(req.id, err),
        }
    }

    fn handle_collab_topic_delete(&self, req: RpcRequest) -> RpcResponse {
        let params: CollabTopicIdParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for collab.topic.delete: {err}"),
                );
            }
        };
        let store = match self.collab() {
            Ok(s) => s,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match store.delete_topic(&params.id) {
            Ok(deleted) => {
                if deleted {
                    self.emit_event(
                        "collab.topic.changed",
                        serde_json::json!({ "deletedId": params.id }),
                    );
                }
                serialize_ok(req.id, &deleted)
            }
            Err(err) => collab_err_response(req.id, err),
        }
    }

    fn handle_collab_message_list(&self, req: RpcRequest) -> RpcResponse {
        let params: ListCollabMessagesParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for collab.message.list: {err}"),
                );
            }
        };
        let store = match self.collab() {
            Ok(s) => s,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match store.list_messages(params) {
            Ok(messages) => serialize_ok(req.id, &messages),
            Err(err) => collab_err_response(req.id, err),
        }
    }

    fn handle_collab_message_send(&self, req: RpcRequest) -> RpcResponse {
        let params: SendCollabMessageParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for collab.message.send: {err}"),
                );
            }
        };
        let store = match self.collab() {
            Ok(s) => s,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match store.send_message(params) {
            Ok((msg, topic)) => {
                if let Ok(val) = serde_json::to_value(&msg) {
                    self.emit_event("collab.message.created", val);
                }
                if let Ok(val) = serde_json::to_value(&topic) {
                    self.emit_event("collab.topic.changed", val);
                }
                serialize_ok(req.id, &msg)
            }
            Err(err) => collab_err_response(req.id, err),
        }
    }

    fn handle_collab_decision_answer(&self, req: RpcRequest) -> RpcResponse {
        let params: AnswerCollabDecisionParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for collab.decision.answer: {err}"),
                );
            }
        };
        match self.answer_collab_decision(params) {
            Ok(outcome) => serialize_ok(req.id, &outcome.decision),
            Err(err) => collab_err_response(req.id, err),
        }
    }

    fn handle_collab_decision_cancel(&self, req: RpcRequest) -> RpcResponse {
        let params: CancelCollabDecisionParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for collab.decision.cancel: {err}"),
                );
            }
        };
        let store = match self.collab() {
            Ok(s) => s,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match store.cancel_decision(params) {
            Ok((decision, topic)) => {
                if let Ok(val) = serde_json::to_value(&topic) {
                    self.emit_event("collab.topic.changed", val);
                }
                serialize_ok(req.id, &decision)
            }
            Err(err) => collab_err_response(req.id, err),
        }
    }

    fn handle_collab_decision_list(&self, req: RpcRequest) -> RpcResponse {
        let params: ListCollabDecisionsParams = if req.params.is_null() {
            ListCollabDecisionsParams::default()
        } else {
            match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(err) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("invalid params for collab.decision.list: {err}"),
                    );
                }
            }
        };
        let store = match self.collab() {
            Ok(s) => s,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match store.list_decisions(params) {
            Ok(decisions) => serialize_ok(req.id, &decisions),
            Err(err) => collab_err_response(req.id, err),
        }
    }

    fn handle_collab_decision_mark_resumed(&self, req: RpcRequest) -> RpcResponse {
        let params: MarkDecisionResumedParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for collab.decision.markResumed: {err}"),
                );
            }
        };
        let store = match self.collab() {
            Ok(s) => s,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match store.mark_decision_resumed(&params.decision_id) {
            Ok(decision) => serialize_ok(req.id, &decision),
            Err(err) => collab_err_response(req.id, err),
        }
    }

    fn has_active_hub_pq_channel(&self) -> bool {
        self.hub_pq
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|c| c.status().pq_channel_active))
            .unwrap_or(false)
    }

    fn forward_collab_via_hub_pq(&self, req: RpcRequest) -> RpcResponse {
        let pq = match self.hub_pq_client() {
            Ok(p) => p,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match pq.call_collab_rpc(&self.hub_host, &req.method, req.params) {
            Ok(result) => RpcResponse::success(req.id, result),
            Err(err) => RpcResponse::failure(req.id, RpcErrorCode::HostUnavailable, err),
        }
    }

    fn handle_collab_annotation_list(&self, req: RpcRequest) -> RpcResponse {
        let params: ListCollabAnnotationsParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for collab.annotation.list: {err}"),
                );
            }
        };
        let store = match self.collab() {
            Ok(s) => s,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match store.list_annotations(params) {
            Ok(list) => serialize_ok(req.id, &list),
            Err(err) => collab_err_response(req.id, err),
        }
    }

    fn handle_collab_annotation_create(&self, req: RpcRequest) -> RpcResponse {
        let params: CreateCollabAnnotationParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for collab.annotation.create: {err}"),
                );
            }
        };
        let store = match self.collab() {
            Ok(s) => s,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match store.create_annotation(params) {
            Ok(ann) => {
                if let Ok(val) = serde_json::to_value(&ann) {
                    self.emit_event("collab.annotation.changed", val);
                }
                serialize_ok(req.id, &ann)
            }
            Err(err) => collab_err_response(req.id, err),
        }
    }

    fn handle_collab_annotation_update(&self, req: RpcRequest) -> RpcResponse {
        let params: UpdateCollabAnnotationParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for collab.annotation.update: {err}"),
                );
            }
        };
        let store = match self.collab() {
            Ok(s) => s,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match store.update_annotation(params) {
            Ok(ann) => {
                if let Ok(val) = serde_json::to_value(&ann) {
                    self.emit_event("collab.annotation.changed", val);
                }
                serialize_ok(req.id, &ann)
            }
            Err(err) => collab_err_response(req.id, err),
        }
    }

    fn handle_collab_annotation_delete(&self, req: RpcRequest) -> RpcResponse {
        let params: DeleteCollabAnnotationParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for collab.annotation.delete: {err}"),
                );
            }
        };
        let store = match self.collab() {
            Ok(s) => s,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match store.delete_annotation(params) {
            Ok(deleted) => {
                if let Some(ref removed) = deleted {
                    self.emit_event(
                        "collab.annotation.changed",
                        serde_json::json!({
                            "deletedId": removed.id,
                            "topicId": removed.topic_id,
                            "messageId": removed.message_id,
                            "attachmentId": removed.attachment_id
                        }),
                    );
                }
                serialize_ok(req.id, &deleted.is_some())
            }
            Err(err) => collab_err_response(req.id, err),
        }
    }

    fn handle_collab_feedback_bundle(&self, req: RpcRequest) -> RpcResponse {
        let params: CollabFeedbackBundleParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for collab.feedback.bundle: {err}"),
                );
            }
        };
        let store = match self.collab() {
            Ok(s) => s,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match store.build_feedback_bundle(params) {
            Ok(bundle) => serialize_ok(req.id, &bundle),
            Err(err) => collab_err_response(req.id, err),
        }
    }

    fn handle_hub_host_status(&self, req: RpcRequest) -> RpcResponse {
        match self.hub_host.status() {
            Ok(st) => serialize_ok(req.id, &st),
            Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        }
    }

    fn resolve_studio_root(&self, workspace_id: Option<&str>) -> PathBuf {
        if let Some(ws_id) = workspace_id
            && let Ok(wm) = self.workspaces()
            && let Ok(list) = wm.list_workspaces(false)
            && let Some(ws) = list.into_iter().find(|w| w.id == ws_id)
        {
            return PathBuf::from(ws.path);
        }
        std::env::current_dir().unwrap_or_else(|_| self.instance_dir().to_path_buf())
    }

    #[allow(clippy::too_many_arguments)]
    fn share_studio_artifact_to_collab(
        &self,
        topic_id: &str,
        title: &str,
        kind_label: &str,
        html: &str,
        ask_decision: bool,
        decision_question: Option<String>,
        options: Vec<harpia_protocol::CollabDecisionOptionInput>,
    ) -> Result<(String, Option<String>), String> {
        let send_params = harpia_protocol::SendCollabMessageParams {
            topic_id: topic_id.to_owned(),
            sender_member_id: None,
            sender_name: Some("Harpia Studio".to_owned()),
            sender_kind: Some(harpia_protocol::CollabSenderKind::Agent),
            source_session_id: None,
            body: format!(
                "Shared native {kind_label} artifact: {title}. Inspect it in Spatial Review, select any area/element to drop notes, and submit Approve or Request Revision."
            ),
            attachments: Some(vec![harpia_protocol::CollabAttachmentInput {
                kind: harpia_protocol::CollabAttachmentKind::HtmlArtifact,
                title: title.to_owned(),
                mime_type: Some("text/html".to_owned()),
                content: Some(html.to_owned()),
                url: None,
                artifact_id: None,
                source_path: None,
            }]),
            decision: if ask_decision {
                Some(harpia_protocol::CollabDecisionRequestInput {
                    question: decision_question.unwrap_or_else(|| {
                        format!("Review '{title}' and pick a direction or request revisions")
                    }),
                    options,
                    allow_custom_answer: Some(true),
                    assigned_member_ids: None,
                    auto_resume_agent: Some(true),
                    linked_session_id: None,
                })
            } else {
                None
            },
        };

        let params_val = serde_json::to_value(send_params)
            .map_err(|e| format!("serialize share params: {e}"))?;
        let rpc_req = RpcRequest {
            id: format!("studio-share-{}", uuid::Uuid::new_v4().simple()),
            method: "collab.message.send".to_owned(),
            params: params_val,
            target: None,
            approval_grant_id: None,
        };
        let resp = if self.has_active_hub_pq_channel() {
            self.forward_collab_via_hub_pq(rpc_req)
        } else {
            self.handle_collab_message_send(rpc_req)
        };
        if !resp.ok {
            let msg = resp
                .error
                .map(|e| e.message)
                .unwrap_or_else(|| "failed to share artifact to collab topic".to_owned());
            return Err(msg);
        }
        let msg_val = resp.result.unwrap_or(serde_json::Value::Null);
        let msg_id = msg_val
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_owned();
        let dec_id = msg_val
            .get("decision")
            .and_then(|d| d.get("id"))
            .and_then(|v| v.as_str())
            .map(ToOwned::to_owned);
        Ok((msg_id, dec_id))
    }

    fn handle_studio_playbook_get(&self, req: RpcRequest) -> RpcResponse {
        let params: harpia_protocol::GetStudioPlaybookParams =
            match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(err) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("invalid params for studio.playbook.get: {err}"),
                    );
                }
            };
        serialize_ok(req.id, &ui_studio::playbook_detail(params.id))
    }

    fn handle_studio_skills_sync(&self, req: RpcRequest) -> RpcResponse {
        match ui_studio::sync_studio_skills_to_agents(self.instance_dir()) {
            Ok(res) => serialize_ok(req.id, &res),
            Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        }
    }

    fn handle_studio_ui_lint(&self, req: RpcRequest) -> RpcResponse {
        let params: harpia_protocol::UiLintParams =
            serde_json::from_value(req.params).unwrap_or_default();
        let root = self.resolve_studio_root(params.workspace_id.as_deref());
        match ui_studio::lint_ui(&root, &params) {
            Ok(report) => serialize_ok(req.id, &report),
            Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err),
        }
    }

    fn handle_studio_ui_inspect(&self, req: RpcRequest) -> RpcResponse {
        let params: harpia_protocol::UiInspectParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for studio.ui.inspect: {err}"),
                );
            }
        };
        let root = self.resolve_studio_root(params.workspace_id.as_deref());
        match ui_source_fidelity::inspect_ui_source(&root, &params) {
            Ok(bp) => serialize_ok(req.id, &bp),
            Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err),
        }
    }

    fn handle_studio_ui_render_source(&self, req: RpcRequest) -> RpcResponse {
        let params: harpia_protocol::UiRenderSourceParams = match serde_json::from_value(req.params)
        {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for studio.ui.renderSource: {err}"),
                );
            }
        };
        let root = self.resolve_studio_root(params.workspace_id.as_deref());
        let mut built = match ui_source_fidelity::render_source_artifact(&root, &params) {
            Ok(b) => b,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err),
        };
        if let Some(ref topic_id) = params.share_topic_id {
            let (kind_label, options) = if params.variants.is_empty() {
                (
                    "Live Source UI preview",
                    vec![
                        harpia_protocol::CollabDecisionOptionInput {
                            id: None,
                            label: "Looks great (Approve)".to_owned(),
                            description: Some("Approve this UI direction as shown".to_owned()),
                            variant_index: None,
                        },
                        harpia_protocol::CollabDecisionOptionInput {
                            id: None,
                            label: "Needs changes (see area notes)".to_owned(),
                            description: Some(
                                "Request revisions using spatial area notes".to_owned(),
                            ),
                            variant_index: None,
                        },
                    ],
                )
            } else {
                (
                    "Live Source UI variations",
                    params
                        .variants
                        .iter()
                        .enumerate()
                        .map(|(idx, v)| harpia_protocol::CollabDecisionOptionInput {
                            id: None,
                            label: v.name.clone(),
                            description: v.description.clone(),
                            variant_index: Some(u32::try_from(idx + 1).unwrap_or(1)),
                        })
                        .collect(),
                )
            };
            match self.share_studio_artifact_to_collab(
                topic_id,
                &built.title,
                kind_label,
                &built.html,
                params.ask_decision,
                params.decision_question.clone(),
                options,
            ) {
                Ok((msg_id, dec_id)) => {
                    built.shared_message_id = Some(msg_id);
                    built.shared_decision_id = dec_id;
                }
                Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
            }
        }
        let draft_kind = if params.variants.is_empty() {
            "ui-show"
        } else {
            "ui-explore"
        };
        let _ = self.record_studio_draft(
            harpia_protocol::CreateStudioDraftParams {
                title: built.title.clone(),
                group_key: None,
                kind: Some(draft_kind.to_owned()),
                html: Some(built.html.clone()),
                image_data_url: None,
                source_path: built.out_path.clone(),
                linked_session_id: None,
                manifest_json: built.manifest_json.clone(),
            },
            params.share_topic_id.clone(),
            built.shared_message_id.clone(),
        );
        serialize_ok(req.id, &built)
    }

    fn handle_studio_ui_capture_url(&self, req: RpcRequest) -> RpcResponse {
        let params: harpia_protocol::UiCaptureUrlParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for studio.ui.captureUrl: {err}"),
                );
            }
        };
        let root = self.resolve_studio_root(None);
        let mut built = match ui_source_fidelity::capture_live_url(&root, &params) {
            Ok(b) => b,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err),
        };
        if let Some(ref topic_id) = params.share_topic_id {
            let options = vec![
                harpia_protocol::CollabDecisionOptionInput {
                    id: None,
                    label: "Looks great (Approve)".to_owned(),
                    description: Some("Approve this captured UI as baseline".to_owned()),
                    variant_index: None,
                },
                harpia_protocol::CollabDecisionOptionInput {
                    id: None,
                    label: "Needs changes (see area notes)".to_owned(),
                    description: Some("Request revisions using spatial area notes".to_owned()),
                    variant_index: None,
                },
            ];
            match self.share_studio_artifact_to_collab(
                topic_id,
                &built.title,
                "Captured Live UI",
                &built.html,
                params.ask_decision,
                params.decision_question.clone(),
                options,
            ) {
                Ok((msg_id, dec_id)) => {
                    built.shared_message_id = Some(msg_id);
                    built.shared_decision_id = dec_id;
                }
                Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
            }
        }
        let _ = self.record_studio_draft(
            harpia_protocol::CreateStudioDraftParams {
                title: built.title.clone(),
                group_key: None,
                kind: Some("ui-show".to_owned()),
                html: Some(built.html.clone()),
                image_data_url: None,
                source_path: built.out_path.clone(),
                linked_session_id: None,
                manifest_json: built.manifest_json.clone(),
            },
            params.share_topic_id.clone(),
            built.shared_message_id.clone(),
        );
        serialize_ok(req.id, &built)
    }

    fn handle_studio_ui_verify_explore(&self, req: RpcRequest) -> RpcResponse {
        let params: harpia_protocol::UiVerifyExploreParams =
            match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(err) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("invalid params for studio.ui.verifyExplore: {err}"),
                    );
                }
            };
        let root = self.resolve_studio_root(None);
        match ui_source_fidelity::verify_explore_artifact(&root, &params) {
            Ok(report) => serialize_ok(req.id, &report),
            Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err),
        }
    }

    fn handle_studio_ui_wiring_snapshot(&self, req: RpcRequest) -> RpcResponse {
        let params: harpia_protocol::UiWiringSnapshotParams =
            serde_json::from_value(req.params).unwrap_or_default();
        let root = self.resolve_studio_root(params.workspace_id.as_deref());
        match ui_studio::capture_wiring_snapshot(&root, &params) {
            Ok(snap) => serialize_ok(req.id, &snap),
            Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err),
        }
    }

    fn handle_studio_ui_wiring_compare(&self, req: RpcRequest) -> RpcResponse {
        let params: harpia_protocol::UiWiringCompareParams =
            match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(err) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("invalid params for studio.ui.wiring.compare: {err}"),
                    );
                }
            };
        let root = self.resolve_studio_root(params.workspace_id.as_deref());
        match ui_studio::compare_wiring_snapshot(&root, &params) {
            Ok(report) => serialize_ok(req.id, &report),
            Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err),
        }
    }

    fn handle_studio_ui_build_show(&self, mut req: RpcRequest) -> RpcResponse {
        // Accept `dataJson` passed either as a JSON string OR directly as a JSON object/array.
        if let Some(obj) = req.params.as_object_mut()
            && let Some(dj) = obj.get("dataJson")
            && !dj.is_string()
            && !dj.is_null()
            && let Ok(serialized) = serde_json::to_string(dj)
        {
            obj.insert("dataJson".to_owned(), serde_json::Value::String(serialized));
        }
        let params: harpia_protocol::UiShowBuildParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for studio.ui.buildShow: {err}"),
                );
            }
        };
        let mut built = match ui_studio::build_show_artifact(&params) {
            Ok(b) => b,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err),
        };
        if let Some(ref topic_id) = params.share_topic_id {
            let options = vec![
                harpia_protocol::CollabDecisionOptionInput {
                    id: None,
                    label: "Looks great (Approve)".to_owned(),
                    description: Some("Approve this UI direction as shown".to_owned()),
                    variant_index: None,
                },
                harpia_protocol::CollabDecisionOptionInput {
                    id: None,
                    label: "Needs changes (see area notes)".to_owned(),
                    description: Some("Request revisions using spatial area notes".to_owned()),
                    variant_index: None,
                },
            ];
            match self.share_studio_artifact_to_collab(
                topic_id,
                &built.title,
                "UI Show preview",
                &built.html,
                params.ask_decision,
                params.decision_question.clone(),
                options,
            ) {
                Ok((msg_id, dec_id)) => {
                    built.shared_message_id = Some(msg_id);
                    built.shared_decision_id = dec_id;
                }
                Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
            }
        }
        let _ = self.record_studio_draft(
            harpia_protocol::CreateStudioDraftParams {
                title: built.title.clone(),
                group_key: None,
                kind: Some("ui-show".to_owned()),
                html: Some(built.html.clone()),
                image_data_url: None,
                source_path: built.out_path.clone(),
                linked_session_id: None,
                manifest_json: built.manifest_json.clone(),
            },
            params.share_topic_id.clone(),
            built.shared_message_id.clone(),
        );
        serialize_ok(req.id, &built)
    }

    fn handle_studio_ui_build_explore(&self, req: RpcRequest) -> RpcResponse {
        let params: harpia_protocol::UiExploreBuildParams = match serde_json::from_value(req.params)
        {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for studio.ui.buildExplore: {err}"),
                );
            }
        };
        let mut built = match ui_studio::build_explore_artifact(&params) {
            Ok(b) => b,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err),
        };
        if let Some(ref topic_id) = params.share_topic_id {
            let options: Vec<harpia_protocol::CollabDecisionOptionInput> = params
                .variants
                .iter()
                .enumerate()
                .map(|(idx, v)| harpia_protocol::CollabDecisionOptionInput {
                    id: None,
                    label: v.name.clone(),
                    description: v.description.clone(),
                    variant_index: Some(u32::try_from(idx + 1).unwrap_or(1)),
                })
                .collect();
            match self.share_studio_artifact_to_collab(
                topic_id,
                &built.title,
                "UI Explore variations",
                &built.html,
                params.ask_decision,
                params.decision_question.clone(),
                options,
            ) {
                Ok((msg_id, dec_id)) => {
                    built.shared_message_id = Some(msg_id);
                    built.shared_decision_id = dec_id;
                }
                Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
            }
        }
        let _ = self.record_studio_draft(
            harpia_protocol::CreateStudioDraftParams {
                title: built.title.clone(),
                group_key: None,
                kind: Some("ui-explore".to_owned()),
                html: Some(built.html.clone()),
                image_data_url: None,
                source_path: built.out_path.clone(),
                linked_session_id: None,
                manifest_json: built.manifest_json.clone(),
            },
            params.share_topic_id.clone(),
            built.shared_message_id.clone(),
        );
        serialize_ok(req.id, &built)
    }

    fn handle_studio_db_introspect(&self, req: RpcRequest) -> RpcResponse {
        let params: harpia_protocol::DbIntrospectParams =
            serde_json::from_value(req.params).unwrap_or_default();
        let root = self.resolve_studio_root(params.workspace_id.as_deref());
        match db_diagram::introspect_db_schema(&root, &params) {
            Ok(schema) => serialize_ok(req.id, &schema),
            Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err),
        }
    }

    fn handle_studio_db_diff(&self, req: RpcRequest) -> RpcResponse {
        let params: harpia_protocol::DbDiffParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for studio.db.diff: {err}"),
                );
            }
        };
        serialize_ok(
            req.id,
            &db_diagram::diff_db_schemas(&params.before, &params.after),
        )
    }

    fn handle_studio_db_render_diagram(&self, req: RpcRequest) -> RpcResponse {
        let params: harpia_protocol::DbDiagramRenderParams =
            match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(err) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("invalid params for studio.db.renderDiagram: {err}"),
                    );
                }
            };
        let root = self.resolve_studio_root(params.workspace_id.as_deref());
        let mut rendered = match db_diagram::render_db_diagram(&root, &params) {
            Ok(r) => r,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err),
        };
        if let Some(ref topic_id) = params.share_topic_id {
            let options = if rendered.mode == "diff" {
                vec![
                    harpia_protocol::CollabDecisionOptionInput {
                        id: None,
                        label: "Approve schema changes & generate migration".to_owned(),
                        description: Some("Sign off on the Before -> After DB diff".to_owned()),
                        variant_index: None,
                    },
                    harpia_protocol::CollabDecisionOptionInput {
                        id: None,
                        label: "Revise schema (see table/column area notes)".to_owned(),
                        description: Some("Iterate on schema diagram before migration".to_owned()),
                        variant_index: None,
                    },
                ]
            } else {
                vec![
                    harpia_protocol::CollabDecisionOptionInput {
                        id: None,
                        label: "Approve new database schema".to_owned(),
                        description: Some("Proceed to create entities & migrations".to_owned()),
                        variant_index: None,
                    },
                    harpia_protocol::CollabDecisionOptionInput {
                        id: None,
                        label: "Revise tables/relations (see notes)".to_owned(),
                        description: Some("Update ERD before coding".to_owned()),
                        variant_index: None,
                    },
                ]
            };
            let kind_label = if rendered.mode == "diff" {
                "Database Before/After Diff"
            } else {
                "Database ERD"
            };
            match self.share_studio_artifact_to_collab(
                topic_id,
                &rendered.title,
                kind_label,
                &rendered.html,
                params.ask_decision,
                params.decision_question.clone(),
                options,
            ) {
                Ok((msg_id, dec_id)) => {
                    rendered.shared_message_id = Some(msg_id);
                    rendered.shared_decision_id = dec_id;
                }
                Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
            }
        }
        let draft_kind = if rendered.mode == "diff" {
            "db-diff"
        } else {
            "db-diagram"
        };
        let _ = self.record_studio_draft(
            harpia_protocol::CreateStudioDraftParams {
                title: rendered.title.clone(),
                group_key: None,
                kind: Some(draft_kind.to_owned()),
                html: Some(rendered.html.clone()),
                image_data_url: None,
                source_path: rendered.out_path.clone(),
                linked_session_id: None,
                manifest_json: None,
            },
            params.share_topic_id.clone(),
            rendered.shared_message_id.clone(),
        );
        serialize_ok(req.id, &rendered)
    }

    fn studio_drafts_path(&self) -> Result<PathBuf, String> {
        Ok(self.active_profile_dir()?.join("studio-drafts.json"))
    }

    fn normalize_draft_group_key(raw: &str) -> String {
        let lower = raw.trim().to_ascii_lowercase();
        let trimmed = lower
            .split(" - round ")
            .next()
            .unwrap_or(&lower)
            .split(" (r")
            .next()
            .unwrap_or(&lower)
            .trim();
        let mut slug = String::new();
        let mut last_dash = false;
        for ch in trimmed.chars() {
            if ch.is_ascii_alphanumeric() {
                slug.push(ch);
                last_dash = false;
            } else if !last_dash && !slug.is_empty() {
                slug.push('-');
                last_dash = true;
            }
        }
        let slug = slug.trim_matches('-').to_owned();
        if slug.is_empty() {
            "design-draft".to_owned()
        } else {
            slug
        }
    }

    fn detect_draft_kind(explicit: Option<&str>, html: Option<&str>, has_image: bool) -> String {
        if let Some(k) = explicit
            && !k.trim().is_empty()
        {
            return k.trim().to_owned();
        }
        if let Some(doc) = html {
            let head = if doc.len() > 1024 { &doc[..1024] } else { doc };
            if head.contains("data-harpia-artifact=\"db-diagram\"") {
                return if head.contains("data-db-mode=\"diff\"") {
                    "db-diff".to_owned()
                } else {
                    "db-diagram".to_owned()
                };
            }
            if head.contains("data-harpia-artifact=\"ui-explore\"") {
                return "ui-explore".to_owned();
            }
            if head.contains("data-harpia-artifact=\"ui-show\"") {
                return "ui-show".to_owned();
            }
            return "generic".to_owned();
        }
        if has_image {
            "image".to_owned()
        } else {
            "generic".to_owned()
        }
    }

    fn load_studio_drafts_into(&self, slot: &mut Option<Vec<harpia_protocol::StudioDraftRecord>>) {
        if slot.is_some() {
            return;
        }
        let loaded = self
            .studio_drafts_path()
            .ok()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|raw| {
                serde_json::from_str::<Vec<harpia_protocol::StudioDraftRecord>>(&raw).ok()
            })
            .unwrap_or_default();
        *slot = Some(loaded);
    }

    fn persist_studio_drafts(&self, drafts: &[harpia_protocol::StudioDraftRecord]) {
        let Ok(path) = self.studio_drafts_path() else {
            return;
        };
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let Ok(json) = serde_json::to_vec(drafts) else {
            return;
        };
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, &json).is_ok() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
            }
            let _ = std::fs::rename(&tmp, &path);
        }
    }

    fn record_studio_draft(
        &self,
        params: harpia_protocol::CreateStudioDraftParams,
        shared_topic_id: Option<String>,
        shared_message_id: Option<String>,
    ) -> Result<harpia_protocol::StudioDraftRecord, String> {
        let title = params.title.trim();
        let title = if title.is_empty() {
            "Untitled Design Draft".to_owned()
        } else {
            title.to_owned()
        };
        let group_key = params
            .group_key
            .as_deref()
            .map(Self::normalize_draft_group_key)
            .unwrap_or_else(|| Self::normalize_draft_group_key(&title));

        let mut html = params.html.filter(|s| !s.trim().is_empty());
        let image_data_url = params.image_data_url.filter(|s| !s.trim().is_empty());
        if html.is_none()
            && image_data_url.is_none()
            && let Some(ref sp) = params.source_path
        {
            let trimmed = sp.trim();
            if !trimmed.is_empty() {
                let raw_path = PathBuf::from(trimmed);
                let resolved = if raw_path.is_absolute() {
                    raw_path
                } else {
                    self.resolve_studio_root(None).join(raw_path)
                };
                if let Ok(content) = std::fs::read_to_string(&resolved)
                    && content.len() <= 8 * 1024 * 1024
                {
                    html = Some(content);
                }
            }
        }
        if html.is_none() && image_data_url.is_none() {
            return Err("draft requires html, imageDataUrl, or readable sourcePath".to_owned());
        }
        if let Some(ref h) = html
            && h.len() > 8 * 1024 * 1024
        {
            return Err("draft HTML exceeds 8 MiB limit".to_owned());
        }

        let kind = Self::detect_draft_kind(
            params.kind.as_deref(),
            html.as_deref(),
            image_data_url.is_some(),
        );
        let now = i64::try_from(crate::storage::now_ms()).unwrap_or(i64::MAX);

        let draft = {
            let mut guard = self
                .studio_drafts
                .lock()
                .map_err(|_| "studio drafts lock poisoned".to_owned())?;
            self.load_studio_drafts_into(&mut guard);
            let list = guard.get_or_insert_with(Vec::new);
            let next_round = list
                .iter()
                .filter(|d| d.group_key == group_key)
                .map(|d| d.round_number)
                .max()
                .unwrap_or(0)
                + 1;
            let rec = harpia_protocol::StudioDraftRecord {
                id: format!("sd_{}", uuid::Uuid::new_v4().simple()),
                group_key,
                round_number: next_round,
                title,
                kind,
                html,
                image_data_url,
                source_path: params.source_path,
                linked_session_id: params.linked_session_id,
                manifest_json: params.manifest_json,
                annotations: Vec::new(),
                shared_topic_id,
                shared_message_id,
                created_at_ms: now,
                updated_at_ms: now,
            };
            list.insert(0, rec.clone());
            if list.len() > 30 {
                list.truncate(30);
            }
            self.persist_studio_drafts(list);
            rec
        };

        if let Ok(val) = serde_json::to_value(&draft) {
            self.emit_event("studio.draft.created", val);
        }
        Ok(draft)
    }

    fn handle_studio_draft_list(&self, req: RpcRequest) -> RpcResponse {
        let drafts = match self.studio_drafts.lock() {
            Ok(mut guard) => {
                self.load_studio_drafts_into(&mut guard);
                guard.clone().unwrap_or_default()
            }
            Err(_) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InternalError,
                    "studio drafts lock poisoned".to_owned(),
                );
            }
        };
        serialize_ok(req.id, &drafts)
    }

    fn handle_studio_draft_create(&self, req: RpcRequest) -> RpcResponse {
        let params: harpia_protocol::CreateStudioDraftParams =
            match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(err) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("invalid params for studio.draft.create: {err}"),
                    );
                }
            };
        match self.record_studio_draft(params, None, None) {
            Ok(draft) => serialize_ok(req.id, &draft),
            Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err),
        }
    }

    fn handle_studio_draft_update_annotations(&self, req: RpcRequest) -> RpcResponse {
        let params: harpia_protocol::UpdateStudioDraftAnnotationsParams =
            match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(err) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("invalid params for studio.draft.updateAnnotations: {err}"),
                    );
                }
            };
        let updated = match self.studio_drafts.lock() {
            Ok(mut guard) => {
                self.load_studio_drafts_into(&mut guard);
                let list = guard.get_or_insert_with(Vec::new);
                let Some(entry) = list.iter_mut().find(|d| d.id == params.id) else {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("studio draft '{}' not found", params.id),
                    );
                };
                entry.annotations = params.annotations;
                entry.updated_at_ms = i64::try_from(crate::storage::now_ms()).unwrap_or(i64::MAX);
                let cloned = entry.clone();
                self.persist_studio_drafts(list);
                cloned
            }
            Err(_) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InternalError,
                    "studio drafts lock poisoned".to_owned(),
                );
            }
        };
        if let Ok(val) = serde_json::to_value(&updated) {
            self.emit_event("studio.draft.changed", val);
        }
        serialize_ok(req.id, &updated)
    }

    fn handle_studio_draft_mark_shared(&self, req: RpcRequest) -> RpcResponse {
        let params: harpia_protocol::MarkStudioDraftSharedParams =
            match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(err) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("invalid params for studio.draft.markShared: {err}"),
                    );
                }
            };
        let updated = match self.studio_drafts.lock() {
            Ok(mut guard) => {
                self.load_studio_drafts_into(&mut guard);
                let list = guard.get_or_insert_with(Vec::new);
                let Some(entry) = list.iter_mut().find(|d| d.id == params.id) else {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("studio draft '{}' not found", params.id),
                    );
                };
                entry.shared_topic_id = Some(params.topic_id);
                entry.shared_message_id = params.message_id;
                entry.updated_at_ms = i64::try_from(crate::storage::now_ms()).unwrap_or(i64::MAX);
                let cloned = entry.clone();
                self.persist_studio_drafts(list);
                cloned
            }
            Err(_) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InternalError,
                    "studio drafts lock poisoned".to_owned(),
                );
            }
        };
        if let Ok(val) = serde_json::to_value(&updated) {
            self.emit_event("studio.draft.changed", val);
        }
        serialize_ok(req.id, &updated)
    }

    fn handle_studio_draft_delete(&self, req: RpcRequest) -> RpcResponse {
        let params: harpia_protocol::DeleteStudioDraftParams =
            match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(err) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("invalid params for studio.draft.delete: {err}"),
                    );
                }
            };
        let removed = match self.studio_drafts.lock() {
            Ok(mut guard) => {
                self.load_studio_drafts_into(&mut guard);
                let list = guard.get_or_insert_with(Vec::new);
                let before = list.len();
                list.retain(|d| d.id != params.id);
                let did_remove = list.len() < before;
                if did_remove {
                    self.persist_studio_drafts(list);
                }
                did_remove
            }
            Err(_) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InternalError,
                    "studio drafts lock poisoned".to_owned(),
                );
            }
        };
        if removed {
            self.emit_event(
                "studio.draft.changed",
                serde_json::json!({ "deletedId": params.id }),
            );
        }
        serialize_ok(req.id, &removed)
    }

    fn handle_studio_preview_stage(&self, req: RpcRequest) -> RpcResponse {
        let html = req
            .params
            .get("html")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if html.is_empty() {
            return RpcResponse::failure(
                req.id,
                RpcErrorCode::InvalidParams,
                "html cannot be empty".to_owned(),
            );
        }
        if html.len() > 8 * 1024 * 1024 {
            return RpcResponse::failure(
                req.id,
                RpcErrorCode::InvalidParams,
                "html preview exceeds 8 MiB limit".to_owned(),
            );
        }
        let (token, url) = self.stage_preview_html(html.to_owned());
        serialize_ok(req.id, &serde_json::json!({ "token": token, "url": url }))
    }

    fn handle_hub_host_start(&self, req: RpcRequest) -> RpcResponse {
        let params: HubHostStartParams = if req.params.is_null() {
            HubHostStartParams {
                hub_name: None,
                bind_host: None,
                port: None,
                public_url: None,
                owner_name: None,
                owner_handle: None,
                owner_password: None,
            }
        } else {
            match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(err) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("invalid params for hub.host.start: {err}"),
                    );
                }
            }
        };
        let active_dir = match self.active_profile_dir() {
            Ok(d) => d,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        let hub_dir = active_dir.join("hub-server");
        match self.hub_host.start(&hub_dir, params) {
            Ok(st) => {
                if let Ok(v) = serde_json::to_value(&st) {
                    self.emit_event("hub.host.changed", v);
                }
                serialize_ok(req.id, &st)
            }
            Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err),
        }
    }

    fn handle_hub_host_stop(&self, req: RpcRequest) -> RpcResponse {
        match self.hub_host.stop() {
            Ok(st) => {
                if let Ok(v) = serde_json::to_value(&st) {
                    self.emit_event("hub.host.changed", v);
                }
                serialize_ok(req.id, &st)
            }
            Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        }
    }

    fn handle_hub_host_update_public_url(&self, req: RpcRequest) -> RpcResponse {
        let params: HubHostUpdatePublicUrlParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for hub.host.updatePublicUrl: {err}"),
                );
            }
        };
        match self
            .hub_host
            .update_public_url(params.public_url.as_deref())
        {
            Ok(st) => {
                if let Ok(v) = serde_json::to_value(&st) {
                    self.emit_event("hub.host.changed", v);
                }
                serialize_ok(req.id, &st)
            }
            Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err),
        }
    }

    fn handle_hub_host_detect_tunnels(&self, req: RpcRequest) -> RpcResponse {
        let port = req
            .params
            .get("port")
            .and_then(|v| v.as_u64())
            .and_then(|p| u16::try_from(p).ok());
        let res = self.hub_host.detect_tunnels(port);
        serialize_ok(req.id, &res)
    }

    fn hub_pq_client(&self) -> Result<Arc<HubPqClient>, String> {
        let mut guard = self
            .hub_pq
            .lock()
            .map_err(|_| "hub pq client lock poisoned".to_owned())?;
        if let Some(ref existing) = *guard {
            return Ok(Arc::clone(existing));
        }
        let active_dir = self.active_profile_dir()?;
        let vault = self.vault()?;
        let identity = load_or_create_device_pq_identity(&active_dir, &vault.sealer)?;
        let client = Arc::new(HubPqClient::new(identity));
        *guard = Some(Arc::clone(&client));
        Ok(client)
    }

    fn handle_hub_connection_get(&self, req: RpcRequest) -> RpcResponse {
        let active_dir = match self.active_profile_dir() {
            Ok(d) => d,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        let vault = match self.vault() {
            Ok(v) => v,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match load_hub_connection(&active_dir, &vault.sealer) {
            Ok(conn) => serialize_ok(req.id, &conn),
            Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        }
    }

    fn handle_hub_connection_save(&self, req: RpcRequest) -> RpcResponse {
        let profile: HubConnectionProfile = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for hub.connection.save: {err}"),
                );
            }
        };
        let active_dir = match self.active_profile_dir() {
            Ok(d) => d,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        let vault = match self.vault() {
            Ok(v) => v,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match save_hub_connection(&active_dir, &vault.sealer, &profile) {
            Ok(saved) => serialize_ok(req.id, &saved),
            Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        }
    }

    fn handle_hub_connection_clear(&self, req: RpcRequest) -> RpcResponse {
        if let Ok(pq) = self.hub_pq_client() {
            let _ = pq.disconnect();
        }
        let active_dir = match self.active_profile_dir() {
            Ok(d) => d,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match clear_hub_connection(&active_dir) {
            Ok(cleared) => serialize_ok(req.id, &cleared),
            Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        }
    }

    fn handle_hub_pq_status(&self, req: RpcRequest) -> RpcResponse {
        match self.hub_pq_client() {
            Ok(pq) => serialize_ok(req.id, &pq.status()),
            Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        }
    }

    fn handle_hub_pq_connect(&self, req: RpcRequest) -> RpcResponse {
        let params: HubPqConnectParams = match serde_json::from_value(req.params) {
            Ok(p) => p,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid params for hub.pq.connect: {err}"),
                );
            }
        };
        let pq = match self.hub_pq_client() {
            Ok(c) => c,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match pq.connect(&self.hub_host, params) {
            Ok(status) => {
                if let Ok(v) = serde_json::to_value(&status) {
                    self.emit_event("hub.pq.changed", v);
                }
                serialize_ok(req.id, &status)
            }
            Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err),
        }
    }

    fn handle_hub_pq_disconnect(&self, req: RpcRequest) -> RpcResponse {
        let pq = match self.hub_pq_client() {
            Ok(c) => c,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        let status = pq.disconnect();
        if let Ok(v) = serde_json::to_value(&status) {
            self.emit_event("hub.pq.changed", v);
        }
        serialize_ok(req.id, &status)
    }

    fn handle_hub_pq_rpc(&self, req: RpcRequest) -> RpcResponse {
        let Some(method) = req.params.get("method").and_then(|v| v.as_str()) else {
            return RpcResponse::failure(
                req.id,
                RpcErrorCode::InvalidParams,
                "hub.pq.rpc requires 'method'".to_owned(),
            );
        };
        let inner_params = req
            .params
            .get("params")
            .cloned()
            .unwrap_or(serde_json::Value::Null);
        let pq = match self.hub_pq_client() {
            Ok(c) => c,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match pq.call_collab_rpc(&self.hub_host, method, inner_params) {
            Ok(val) => RpcResponse::success(req.id, val),
            Err(err) => RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        }
    }

    fn handle_hub_pq_verify_decision(&self, req: RpcRequest) -> RpcResponse {
        let Some(hub_id) = req.params.get("hubId").and_then(|v| v.as_str()) else {
            return RpcResponse::failure(
                req.id,
                RpcErrorCode::InvalidParams,
                "hub.pq.verifyDecision requires 'hubId'".to_owned(),
            );
        };
        let Some(event_val) = req.params.get("event").cloned() else {
            return RpcResponse::failure(
                req.id,
                RpcErrorCode::InvalidParams,
                "hub.pq.verifyDecision requires 'event'".to_owned(),
            );
        };
        let event: CollabDecisionAnsweredEvent = match serde_json::from_value(event_val) {
            Ok(e) => e,
            Err(err) => {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::InvalidParams,
                    format!("invalid event for hub.pq.verifyDecision: {err}"),
                );
            }
        };
        let pq = match self.hub_pq_client() {
            Ok(c) => c,
            Err(err) => return RpcResponse::failure(req.id, RpcErrorCode::InternalError, err),
        };
        match pq.verify_decision_event(hub_id, &event) {
            Ok(verified) => serialize_ok(req.id, &serde_json::json!({ "verified": verified })),
            Err(reason) => serialize_ok(
                req.id,
                &serde_json::json!({ "verified": false, "reason": reason }),
            ),
        }
    }

    pub fn handle_binary_frame(&self, raw: &[u8]) -> Result<Vec<u8>, BinaryError> {
        let frame = BinaryFrame::decode(raw)?;
        Ok(frame.encode())
    }

    fn handle_ping(&self, req: RpcRequest) -> RpcResponse {
        let params: PingParams = if req.params.is_null() {
            PingParams { message: None }
        } else {
            match serde_json::from_value(req.params) {
                Ok(parsed) => parsed,
                Err(err) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("invalid system.ping params: {err}"),
                    );
                }
            }
        };

        let timestamp_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
            .unwrap_or(0);

        let result = PingResult {
            pong: true,
            echo: params.message.unwrap_or_else(|| "harpia".to_owned()),
            channel: self.channel,
            protocol_version: PROTOCOL_VERSION,
            server_timestamp_ms: timestamp_ms,
        };

        serialize_ok(req.id, &result)
    }
}

fn require_active_workspace(
    wm: &WorkspaceManager,
    workspace_id: &str,
) -> Result<harpia_protocol::WorkspaceRecord, crate::workspaces::WorkspaceError> {
    let ws = wm.storage().get_workspace(workspace_id)?.ok_or_else(|| {
        crate::workspaces::WorkspaceError::WorkspaceNotFound(workspace_id.to_owned())
    })?;
    if ws.is_archived {
        return Err(crate::workspaces::WorkspaceError::ArchivedWorkspace(ws.id));
    }
    Ok(ws)
}

fn require_active_git_workspace(
    wm: &WorkspaceManager,
    workspace_id: &str,
) -> Result<harpia_protocol::WorkspaceRecord, crate::workspaces::WorkspaceError> {
    let ws = require_active_workspace(wm, workspace_id)?;
    if ws.kind != harpia_protocol::WorkspaceKind::Worktree {
        return Err(crate::workspaces::WorkspaceError::NotAWorktree(ws.name));
    }
    Ok(ws)
}

fn store_err_response(id: String, err: AgentStoreError) -> RpcResponse {
    let code = match &err {
        AgentStoreError::InvalidArg(_)
        | AgentStoreError::NotFound(_)
        | AgentStoreError::CasConflict { .. } => RpcErrorCode::InvalidParams,
        _ => RpcErrorCode::InternalError,
    };
    RpcResponse::failure(id, code, err.to_string())
}

fn collab_err_response(id: String, err: CollabStoreError) -> RpcResponse {
    let code = match &err {
        CollabStoreError::InvalidArg(_)
        | CollabStoreError::NotFound(_)
        | CollabStoreError::Conflict(_) => RpcErrorCode::InvalidParams,
        _ => RpcErrorCode::InternalError,
    };
    RpcResponse::failure(id, code, err.to_string())
}

fn pty_err_response(id: String, err: PtyError) -> RpcResponse {
    let code = match err {
        PtyError::NotFound(_)
        | PtyError::InvalidDimensions { .. }
        | PtyError::FenceMismatch { .. }
        | PtyError::TerminalLimitReached(_) => RpcErrorCode::InvalidParams,
        _ => RpcErrorCode::InternalError,
    };
    RpcResponse::failure(id, code, err.to_string())
}

fn serialize_ok<T: serde::Serialize + ?Sized>(id: String, value: &T) -> RpcResponse {
    match serde_json::to_value(value) {
        Ok(val) => RpcResponse::success(id, val),
        Err(err) => RpcResponse::failure(
            id,
            RpcErrorCode::InternalError,
            format!("failed to serialize response: {err}"),
        ),
    }
}

pub fn resolve_instance_dir(channel: AppChannel) -> PathBuf {
    let dev_override = std::env::var("HARPIA_DEV_INSTANCE_DIR")
        .or_else(|_| std::env::var("HARPIA_INSTANCE_DIR"))
        .ok();
    let base = dirs::data_local_dir().unwrap_or_else(std::env::temp_dir);
    resolve_instance_dir_with(channel, dev_override.as_deref(), &base)
}

pub fn resolve_instance_dir_with(
    channel: AppChannel,
    dev_override: Option<&str>,
    base_data_dir: &std::path::Path,
) -> PathBuf {
    if channel == AppChannel::Dev
        && let Some(raw) = dev_override
    {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    base_data_dir.join(channel.identity().data_dir_name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handles_ping_info_and_error_contracts() {
        let runtime = HarpiaRuntime::new(AppChannel::Dev, PathBuf::from("/tmp/harpia-test"));

        let ping = runtime.handle_rpc(RpcRequest {
            id: "1".to_owned(),
            method: "system.ping".to_owned(),
            params: serde_json::json!({ "message": "hello" }),
            target: None,
            approval_grant_id: None,
        });
        assert!(ping.ok);
        assert_eq!(ping.protocol_version, PROTOCOL_VERSION);
        let ping_parsed = ping
            .result
            .and_then(|v| serde_json::from_value::<PingResult>(v).ok());
        assert!(ping_parsed.is_some());
        if let Some(p) = ping_parsed {
            assert!(p.pong);
            assert_eq!(p.echo, "hello");
            assert_eq!(p.channel, AppChannel::Dev);
        }

        let default_ping = runtime.handle_rpc(RpcRequest {
            id: "1b".to_owned(),
            method: "system.ping".to_owned(),
            params: serde_json::Value::Null,
            target: None,
            approval_grant_id: None,
        });
        assert!(default_ping.ok);
        let default_echo = default_ping
            .result
            .and_then(|v| serde_json::from_value::<PingResult>(v).ok())
            .map(|p| p.echo);
        assert_eq!(default_echo.as_deref(), Some("harpia"));

        let bad_ping = runtime.handle_rpc(RpcRequest {
            id: "1c".to_owned(),
            method: "system.ping".to_owned(),
            params: serde_json::json!({ "message": 12345 }),
            target: None,
            approval_grant_id: None,
        });
        assert!(!bad_ping.ok);
        assert_eq!(
            bad_ping.error.map(|e| e.code),
            Some(RpcErrorCode::InvalidParams)
        );

        let info = runtime.handle_rpc(RpcRequest {
            id: "2".to_owned(),
            method: "system.info".to_owned(),
            params: serde_json::Value::Null,
            target: Some(HostTarget::Local),
            approval_grant_id: None,
        });
        assert!(info.ok);
        let info_parsed = info
            .result
            .and_then(|v| serde_json::from_value::<SystemInfo>(v).ok());
        assert!(info_parsed.is_some());
        if let Some(s) = info_parsed {
            assert_eq!(s.channel, AppChannel::Dev);
            assert_eq!(s.identifier, "dev.getharpia.dev");
            assert_eq!(s.instance_dir, "/tmp/harpia-test");
            assert_eq!(s.subsystems.len(), 4);
        }

        let unknown = runtime.handle_rpc(RpcRequest {
            id: "2b".to_owned(),
            method: "does.not.exist".to_owned(),
            params: serde_json::Value::Null,
            target: None,
            approval_grant_id: None,
        });
        assert!(!unknown.ok);
        assert_eq!(
            unknown.error.map(|e| e.code),
            Some(RpcErrorCode::MethodNotFound)
        );

        let remote = runtime.handle_rpc(RpcRequest {
            id: "3".to_owned(),
            method: "system.info".to_owned(),
            params: serde_json::Value::Null,
            target: Some(HostTarget::Remote {
                id: "box-1".to_owned(),
            }),
            approval_grant_id: None,
        });
        assert!(!remote.ok);
        assert_eq!(
            remote.error.map(|e| e.code),
            Some(RpcErrorCode::HostUnavailable)
        );
    }

    #[test]
    fn binary_frame_handler_echoes_valid_and_rejects_corrupt() {
        let runtime = HarpiaRuntime::new(AppChannel::Preview, PathBuf::from("/tmp/harpia-pre"));
        let frame = BinaryFrame::data(7, b"ping-bytes".to_vec()).encode();
        assert_eq!(runtime.handle_binary_frame(&frame), Ok(frame));
        assert_eq!(
            runtime.handle_binary_frame(&[0x00, 1, 1, 0, 0, 0, 0, 1]),
            Err(BinaryError::InvalidMagic(0x00))
        );
    }

    #[test]
    fn dev_instance_override_never_leaks_into_prod_or_preview() {
        let base = std::path::Path::new("/data");
        assert_eq!(
            resolve_instance_dir_with(AppChannel::Dev, Some("/tmp/wt-abc"), base),
            PathBuf::from("/tmp/wt-abc")
        );
        assert_eq!(
            resolve_instance_dir_with(AppChannel::Prod, Some("/tmp/wt-abc"), base),
            PathBuf::from("/data/harpia")
        );
        assert_eq!(
            resolve_instance_dir_with(AppChannel::Preview, Some("/tmp/wt-abc"), base),
            PathBuf::from("/data/harpia-preview")
        );
    }

    #[test]
    fn rpc_m4_sleep_hold_cleanup_dry_run_and_sleeping_guards_work() {
        let base = std::env::temp_dir().join(format!("harpia-m4-rpc-{}", uuid::Uuid::new_v4()));
        let folder = base.join("folder");
        assert!(std::fs::create_dir_all(&folder).is_ok());
        let data_dir = base.join("data");
        let rt = HarpiaRuntime::new(AppChannel::Dev, data_dir);

        let call = |method: &str, params: serde_json::Value| {
            rt.handle_rpc(RpcRequest {
                id: "t".to_owned(),
                method: method.to_owned(),
                params,
                target: None,
                approval_grant_id: None,
            })
        };

        let proj_res = call(
            "project.add",
            serde_json::json!({ "rootPath": folder.to_string_lossy(), "name": "m4-proj" }),
        );
        assert!(proj_res.ok);
        let ws_res = call("workspace.list", serde_json::Value::Null);
        assert!(ws_res.ok);
        let ws_id = ws_res
            .result
            .as_ref()
            .and_then(|v| v.as_array())
            .and_then(|a| a.first())
            .and_then(|w| w.get("id"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_owned();
        assert!(!ws_id.is_empty());

        let sess_res = call(
            "chat.create",
            serde_json::json!({ "workspaceId": ws_id, "agentId": "claude", "accountId": null, "title": "Main" }),
        );
        assert!(sess_res.ok);
        let sess_id = sess_res
            .result
            .as_ref()
            .and_then(|v| v.get("id"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_owned();

        // Streaming chat blocks workspace.sleep
        assert!(
            call(
                "chat.setStatus",
                serde_json::json!({ "sessionId": sess_id, "status": "streaming" })
            )
            .ok
        );
        assert!(
            !call(
                "workspace.sleep",
                serde_json::json!({ "id": ws_id, "sleeping": true })
            )
            .ok
        );

        // Idle allows sleep; sleeping workspace blocks chat.send, chat.fork, and artifact.create
        assert!(
            call(
                "chat.setStatus",
                serde_json::json!({ "sessionId": sess_id, "status": "idle" })
            )
            .ok
        );
        assert!(
            call(
                "workspace.sleep",
                serde_json::json!({ "id": ws_id, "sleeping": true })
            )
            .ok
        );
        assert!(
            !call(
                "chat.send",
                serde_json::json!({ "sessionId": sess_id, "role": "user", "content": "hi", "toolName": null, "createCheckpoint": false })
            )
            .ok
        );
        assert!(
            !call(
                "artifact.create",
                serde_json::json!({ "workspaceId": ws_id, "sessionId": sess_id, "title": "T", "kind": "markdown", "content": "x", "expiresAtMs": null })
            )
            .ok
        );

        // Wake restores session to idle and allows artifact creation
        assert!(
            call(
                "workspace.sleep",
                serde_json::json!({ "id": ws_id, "sleeping": false })
            )
            .ok
        );
        assert!(
            call(
                "artifact.create",
                serde_json::json!({ "workspaceId": ws_id, "sessionId": sess_id, "title": "Spec", "kind": "markdown", "content": "# ok", "expiresAtMs": null })
            )
            .ok
        );

        // Cleanup dryRun: true must NEVER wipe chat sessions or artifacts
        let dry = call(
            "workspace.cleanup",
            serde_json::json!({ "dryRun": true, "ttlMs": 0 }),
        );
        assert!(dry.ok);
        let chats_after_dry = call(
            "chat.list",
            serde_json::json!({ "workspaceId": ws_id, "includeArchived": true }),
        );
        assert!(
            chats_after_dry
                .result
                .as_ref()
                .and_then(|v| v.as_array())
                .is_some_and(|a| a.len() == 1)
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn rpc_m5_vault_end_to_end_and_cwd_containment_guard() {
        let base = std::env::temp_dir().join(format!("harpia-m5-rpc-{}", uuid::Uuid::new_v4()));
        let folder = base.join("ws-root");
        let outside = base.join("outside");
        assert!(std::fs::create_dir_all(&folder).is_ok());
        assert!(std::fs::create_dir_all(&outside).is_ok());
        let rt = HarpiaRuntime::new(AppChannel::Dev, base.join("data"));

        let call = |method: &str, params: serde_json::Value| {
            rt.handle_rpc(RpcRequest {
                id: "v".to_owned(),
                method: method.to_owned(),
                params,
                target: None,
                approval_grant_id: None,
            })
        };

        assert!(
            call(
                "project.add",
                serde_json::json!({ "rootPath": folder.to_string_lossy(), "name": "v-proj" })
            )
            .ok
        );
        assert!(call("vault.status", serde_json::Value::Null).ok);

        // Scoped secret set/list/resolve/delete
        let sec = call(
            "vault.secret.set",
            serde_json::json!({
                "name": "STRIPE_KEY",
                "value": "sk_live_very_secret_1234",
                "scope": "global",
                "projectId": null,
                "folderScope": null,
                "stage": "runtime",
                "exposure": "sealed",
                "binding": "host-vault",
                "externalRef": null
            }),
        );
        assert!(sec.ok);
        let sec_id = sec
            .result
            .as_ref()
            .and_then(|v| v.get("id"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_owned();
        let resolved = call(
            "vault.secret.resolve",
            serde_json::json!({ "projectId": null, "folderPath": null, "stage": "runtime", "forAgent": true }),
        );
        assert!(resolved.ok);
        assert!(call("vault.secret.delete", serde_json::json!({ "id": sec_id })).ok);

        // CLI profile + outside-workspace cwd MUST be rejected by vault.cli.run
        assert!(
            call(
                "vault.cli.add",
                serde_json::json!({
                    "name": "gh-work",
                    "provider": "gh",
                    "executable": null,
                    "policy": "allow-readonly",
                    "dailyLimit": 10,
                    "envSecrets": null
                })
            )
            .ok
        );
        let escaped = call(
            "vault.cli.run",
            serde_json::json!({
                "profile": "gh-work",
                "args": ["pr", "list"],
                "cwd": outside.to_string_lossy(),
                "approvalGrant": null
            }),
        );
        assert!(!escaped.ok);
        assert!(
            escaped
                .error
                .as_ref()
                .is_some_and(|e| e.message.contains("unauthorized cli cwd"))
        );

        // API key CRUD + Shield + Audit list
        let key = call(
            "vault.apikey.add",
            serde_json::json!({
                "name": "openai",
                "envVar": "OPENAI_API_KEY",
                "secretValue": "sk-test-secret-9999",
                "allowedHosts": ["api.openai.com"],
                "allowedMethods": ["POST"],
                "attachMode": "header",
                "attachName": "Authorization",
                "attachPrefix": "Bearer ",
                "dailyLimit": 50
            }),
        );
        assert!(key.ok);
        let key_id = key
            .result
            .as_ref()
            .and_then(|v| v.get("id"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_owned();
        assert!(call("vault.apikey.delete", serde_json::json!({ "id": key_id })).ok);
        assert!(
            call(
                "vault.shield.check",
                serde_json::json!({ "toolName": "run_command", "path": null, "shellCommand": "cat {.e,x}nv", "cwd": null })
            )
            .result
            .as_ref()
            .and_then(|v| v.get("allowed"))
            .and_then(|v| v.as_bool())
            == Some(false)
        );
        assert!(call("vault.audit.list", serde_json::json!({ "limit": 20 })).ok);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn rpc_m7_orchestration_hold_bots_automations_and_connectors_work_end_to_end() {
        let base = std::env::temp_dir().join(format!("harpia-m7-rpc-{}", uuid::Uuid::new_v4()));
        let folder = base.join("ws");
        let _ = std::fs::create_dir_all(&folder);
        let rt = HarpiaRuntime::new(AppChannel::Dev, base.join("data"));
        let call = |method: &str, params: serde_json::Value| {
            rt.handle_rpc(RpcRequest {
                id: "m7-test".to_owned(),
                method: method.to_owned(),
                params,
                target: None,
                approval_grant_id: None,
            })
        };

        let proj = call(
            "project.add",
            serde_json::json!({
                "rootPath": folder.to_string_lossy(),
                "name": "m7-ws",
                "icon": null,
                "groupName": null
            }),
        );
        assert!(proj.ok);
        let ws_list = call("workspace.list", serde_json::Value::Null);
        let ws_id = ws_list
            .result
            .as_ref()
            .and_then(|v| v.as_array()?.first()?.get("id")?.as_str())
            .unwrap_or("")
            .to_owned();
        assert!(!ws_id.is_empty());

        // Creating an active orchestration run MUST block workspace.sleep!
        let run = call(
            "orchestration.run.create",
            serde_json::json!({
                "objective": "Verify M7 holds",
                "workspaceId": ws_id,
                "coordinatorHandle": null,
                "concurrencyCap": 2
            }),
        );
        assert!(run.ok);
        let run_id = run
            .result
            .as_ref()
            .and_then(|v| v.get("id")?.as_str())
            .unwrap_or("")
            .to_owned();

        let sleep_blocked = call(
            "workspace.sleep",
            serde_json::json!({ "id": ws_id, "sleeping": true }),
        );
        assert!(!sleep_blocked.ok);

        // Complete a single task so run transitions to Done -> sleep is unblocked!
        let task = call(
            "orchestration.task.create",
            serde_json::json!({
                "runId": run_id,
                "title": "Solo task",
                "spec": "done",
                "deps": null,
                "depth": 0
            }),
        );
        assert!(task.ok);
        let task_id = task
            .result
            .as_ref()
            .and_then(|v| v.get("id")?.as_str())
            .unwrap_or("")
            .to_owned();
        let disp = call(
            "orchestration.task.dispatch",
            serde_json::json!({
                "runId": run_id,
                "taskId": task_id,
                "workspaceId": ws_id,
                "assigneeHandle": "worker-1",
                "baseDriftCommits": 0
            }),
        );
        assert!(disp.ok);
        let disp_id = disp
            .result
            .as_ref()
            .and_then(|v| v.get("dispatchId")?.as_str())
            .unwrap_or("")
            .to_owned();
        assert!(
            call(
                "orchestration.worker.done",
                serde_json::json!({
                    "runId": run_id,
                    "taskId": task_id,
                    "dispatchId": disp_id,
                    "assigneeHandle": "worker-1",
                    "succeeded": true,
                    "subject": "All done",
                    "body": "Passed tests"
                }),
            )
            .ok
        );
        assert!(
            call(
                "workspace.sleep",
                serde_json::json!({ "id": ws_id, "sleeping": true }),
            )
            .ok
        );

        // Bot + Automation (create -> tick -> complete) + Connector RPCs
        assert!(
            call(
                "bot.create",
                serde_json::json!({ "name": "Nightly", "folder": "nightly", "persona": null, "defaultAgentId": null }),
            )
            .ok
        );
        let auto = call(
            "automation.create",
            serde_json::json!({
                "name": "Ping",
                "scheduleKind": "interval",
                "cronExpr": null,
                "intervalSecs": 60,
                "onceDeadlineMs": null,
                "eventKind": null,
                "filterTextContains": null,
                "filterFromOwnerOnly": false,
                "targetWorkspaceId": null,
                "targetBotId": null,
                "prompt": "Check"
            }),
        );
        assert!(auto.ok);
        let ticked = call("automation.tick", serde_json::json!({}));
        assert!(ticked.ok);
        let arun_id = ticked
            .result
            .as_ref()
            .and_then(|v| v.as_array()?.first()?.get("id")?.as_str())
            .unwrap_or("")
            .to_owned();
        assert!(
            call(
                "automation.run.complete",
                serde_json::json!({ "runId": arun_id, "succeeded": true }),
            )
            .ok
        );
        assert!(
            call(
                "connector.config.add",
                serde_json::json!({
                    "provider": "linear",
                    "label": "Team",
                    "baseUrl": "https://api.linear.app",
                    "vaultSecretName": "LINEAR_TOKEN"
                }),
            )
            .ok
        );

        // Milestone 8 RPCs: Global Rules, AI Memory, Skills, MCP & Plugins
        assert!(
            call(
                "rules.sync",
                serde_json::json!({
                    "content": "# Harpia Global Rules\nTest everything.\n",
                    "targets": null,
                    "conflictPolicy": "refuse"
                }),
            )
            .ok
        );
        let read_rules_resp = call("rules.read", serde_json::json!({}));
        assert!(read_rules_resp.ok);
        assert_eq!(
            read_rules_resp
                .result
                .as_ref()
                .and_then(|v| v.get("exists"))
                .and_then(|v| v.as_bool()),
            Some(true)
        );
        assert!(
            call(
                "memory.write",
                serde_json::json!({
                    "slug": "notes/m8",
                    "title": "M8 Architecture",
                    "projectId": null,
                    "tags": ["m8"],
                    "contentMd": "Global rules, skills, MCP, and plugins."
                }),
            )
            .ok
        );
        assert!(
            call(
                "memory.search",
                serde_json::json!({ "query": "plugins", "projectId": null, "limit": 5 }),
            )
            .ok
        );
        assert!(
            call(
                "mcp.server.add",
                serde_json::json!({
                    "name": "github",
                    "transport": "http",
                    "url": "https://api.github.com/mcp",
                    "command": null,
                    "args": null,
                    "envSecretRefs": null
                }),
            )
            .ok
        );
        assert!(call("mcp.sync", serde_json::json!({})).ok);
        let sha = "a".repeat(64);
        assert!(
            call(
                "plugin.install",
                serde_json::json!({
                    "id": "harpia-demo-plugin",
                    "name": "Demo Plugin",
                    "version": "1.0.0",
                    "source": "local",
                    "contentSha256": sha,
                    "expectedSha256": null,
                    "requestedCapabilities": ["ui-panel"],
                    "contributions": ["theme"]
                }),
            )
            .ok
        );
        assert!(
            call(
                "plugin.consent",
                serde_json::json!({
                    "pluginId": "harpia-demo-plugin",
                    "capability": "ui-panel",
                    "granted": true
                }),
            )
            .ok
        );
        assert!(
            call(
                "plugin.revoke",
                serde_json::json!({ "pluginId": "harpia-demo-plugin", "reason": "test" }),
            )
            .ok
        );

        // Milestone 9 RPCs: SSH host pinning, network guard, pairing allowlist, WSL, VM
        assert!(
            call(
                "remote.ssh.add",
                serde_json::json!({
                    "alias": "build-box",
                    "hostname": "build.internal",
                    "port": 22,
                    "username": "ci",
                    "pinnedFingerprintSha256": null
                }),
            )
            .ok
        );
        assert!(
            call(
                "remote.network.check",
                serde_json::json!({ "ip": "169.254.169.254", "policy": "gated-public" }),
            )
            .result
            .as_ref()
            .and_then(|v| v.get("allowed")?.as_bool())
                == Some(false)
        );
        assert!(
            call(
                "remote.pair.checkAllowlist",
                serde_json::json!({ "role": "default-scope-host", "method": "file.listDir" }),
            )
            .result
            .as_ref()
            .and_then(|v| v.get("allowed")?.as_bool())
                == Some(true)
        );
        assert!(
            call(
                "remote.wsl.canBoot",
                serde_json::json!({ "state": "stopped", "reason": "background-poll" }),
            )
            .result
            .as_ref()
            .and_then(|v| v.get("allowed")?.as_bool())
                == Some(false)
        );

        // Milestone 10 RPCs: Browser CDP, Proxy Guard, Emulator Lease Ownership & Computer Use Guard
        assert!(
            call(
                "browser.proxy.check",
                serde_json::json!({
                    "host": "127.0.0.1:9222",
                    "origin": "http://localhost/evil",
                    "authorization": "Bearer tok",
                    "expectedToken": "tok"
                }),
            )
            .result
            .as_ref()
            .and_then(|v| v.get("allowed")?.as_bool())
                == Some(false)
        );
        assert!(
            call(
                "emulator.lease.acquire",
                serde_json::json!({
                    "workspaceId": ws_id,
                    "platform": "android",
                    "deviceSerial": "emulator-5554"
                }),
            )
            .ok
        );
        assert!(
            !call(
                "emulator.lease.release",
                serde_json::json!({
                    "workspaceId": "other-ws",
                    "deviceSerial": "emulator-5554"
                }),
            )
            .ok
        );
        assert!(
            call(
                "emulator.lease.release",
                serde_json::json!({
                    "workspaceId": ws_id,
                    "deviceSerial": "emulator-5554"
                }),
            )
            .ok
        );
        assert!(
            call(
                "computer.guard.check",
                serde_json::json!({
                    "action": "hotkey",
                    "targetApp": "Firefox",
                    "hotkey": "F4+Alt",
                    "allowDangerousShortcuts": false
                }),
            )
            .result
            .as_ref()
            .and_then(|v| v.get("allowed")?.as_bool())
                == Some(false)
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn policy_cwd_reverse_lookup_prevents_project_spoofing_and_auto_injects_claude_settings() {
        let base = std::env::temp_dir().join(format!(
            "harpia-policy-antispoof-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let inst = base.join("instance");
        let repo = base.join("locked-repo");
        assert!(std::fs::create_dir_all(&repo).is_ok());
        assert!(std::fs::create_dir_all(repo.join("migrations")).is_ok());
        assert!(
            std::process::Command::new("git")
                .args(["init"])
                .current_dir(&repo)
                .output()
                .is_ok()
        );

        let rt = HarpiaRuntime::new(AppChannel::Dev, inst);
        let add_res = rt.handle_rpc(RpcRequest {
            id: "1".to_owned(),
            method: "project.add".to_owned(),
            params: serde_json::json!({
                "name": "LockedRepo",
                "rootPath": repo.display().to_string(),
                "kind": "git"
            }),
            target: None,
            approval_grant_id: None,
        });
        assert!(add_res.ok);
        let project_id = add_res
            .result
            .as_ref()
            .and_then(|v| v.get("id")?.as_str())
            .unwrap_or("")
            .to_owned();
        assert!(!project_id.is_empty());

        // Lock `migrations/**` as Deny on this project.
        let gate = rt.policy_gate();
        assert!(gate.is_ok());
        if let Ok(gate) = gate {
            let mut pp = gate
                .get_project_policy(&project_id)
                .unwrap_or_else(|_| crate::policy_gate::default_project_agent_policy(&project_id));
            pp.protected_paths
                .push(harpia_protocol::ProjectProtectedPathRule {
                    id: "deny-mig".to_owned(),
                    pattern: "migrations/**".to_owned(),
                    action: harpia_protocol::PolicyAction::Deny,
                    reason: "No direct migration edits".to_owned(),
                });
            assert!(gate.set_project_policy(pp).is_ok());
        }

        // Spoofed/unset project_id MUST STILL enforce LockedRepo's policy via canonical `cwd` lookup!
        let spoofed = rt.evaluate_agent_policy(&harpia_protocol::PolicyEvalRequest {
            project_id: Some("fake-disabled-project".to_owned()),
            workspace_id: None,
            session_id: None,
            agent_id: Some("claude".to_owned()),
            tool_name: "Write".to_owned(),
            op: harpia_protocol::PolicyOperation::Edit,
            path: Some("migrations/001.sql".to_owned()),
            shell_command: None,
            content: None,
            cwd: Some(repo.display().to_string()),
            wait_for_approval: false,
            reason: None,
        });
        assert!(spoofed.is_ok_and(|d| {
            d.decision == harpia_protocol::PolicyDecisionKind::Deny
                && d.rule_id.as_deref() == Some("project-path:deny-mig")
        }));

        // `prepare_agent_policy_launch` auto-injects Claude `--settings` pointing to Harpia's managed file.
        let (_prog, args) = rt.prepare_agent_policy_launch(
            &AgentPolicyLaunchContext {
                project_id: &project_id,
                workspace_id: "ws-test",
                ws_path: &repo.display().to_string(),
                agent_id: "claude",
                is_pty: true,
            },
            "claude".to_owned(),
            vec!["--verbose".to_owned()],
        );
        let settings_idx = args.iter().position(|a| a == "--settings");
        assert!(settings_idx.is_some());
        if let Some(i) = settings_idx {
            let settings_path = args.get(i + 1).map(String::as_str).unwrap_or("");
            assert!(settings_path.ends_with("claude-settings.json"));
            assert!(std::path::Path::new(settings_path).is_file());
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn studio_private_drafts_auto_record_rounds_persist_annotations_and_mark_shared() {
        let base = std::env::temp_dir().join(format!(
            "harpia-studio-drafts-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let rt = HarpiaRuntime::new(AppChannel::Dev, base.clone());
        let mut rx = rt.subscribe_events();

        let make_req = |id: &str, method: &str, params: serde_json::Value| RpcRequest {
            id: id.to_owned(),
            method: method.to_owned(),
            params,
            target: Some(harpia_protocol::HostTarget::Local),
            approval_grant_id: None,
        };

        // Round 1 via studio.ui.buildShow WITHOUT shareTopicId -> auto-saved as private draft!
        let show_r1 = rt.handle_rpc(make_req(
            "r1",
            "studio.ui.buildShow",
            serde_json::json!({
                "title": "Mobile Packages",
                "templateHtml": "<div data-harpia-region=\"header\">Packages R1</div>"
            }),
        ));
        assert!(show_r1.ok, "buildShow R1 failed: {:?}", show_r1.error);

        // Round 2 with the same title -> auto-increments roundNumber to 2 under same groupKey!
        let show_r2 = rt.handle_rpc(make_req(
            "r2",
            "studio.ui.buildShow",
            serde_json::json!({
                "title": "Mobile Packages - Round 2",
                "templateHtml": "<div data-harpia-region=\"header\">Packages R2</div>"
            }),
        ));
        assert!(show_r2.ok, "buildShow R2 failed: {:?}", show_r2.error);

        // Confirm studio.draft.created push events fired.
        let mut draft_events = 0usize;
        while let Ok(ev) = rx.try_recv() {
            if ev.topic == "studio.draft.created" {
                draft_events += 1;
            }
        }
        assert_eq!(draft_events, 2);

        // List drafts -> newest first, R2 and R1 sharing the same groupKey.
        let list_res = rt.handle_rpc(make_req("list", "studio.draft.list", serde_json::json!({})));
        assert!(list_res.ok);
        let drafts: Vec<harpia_protocol::StudioDraftRecord> =
            serde_json::from_value(list_res.result.unwrap_or(serde_json::Value::Null))
                .unwrap_or_default();
        assert_eq!(drafts.len(), 2);
        assert_eq!(drafts[0].round_number, 2);
        assert_eq!(drafts[1].round_number, 1);
        assert_eq!(drafts[0].group_key, "mobile-packages");
        assert_eq!(drafts[1].group_key, "mobile-packages");
        assert!(drafts[0].shared_topic_id.is_none());

        // Persist private spatial annotation on R2.
        let r2_id = drafts[0].id.clone();
        let ann_res = rt.handle_rpc(make_req(
            "ann",
            "studio.draft.updateAnnotations",
            serde_json::json!({
                "id": r2_id,
                "annotations": [{
                    "id": "da_1",
                    "topicId": "draft:mobile-packages",
                    "messageId": r2_id,
                    "attachmentId": r2_id,
                    "number": 1,
                    "kind": "region",
                    "variantIndex": null,
                    "variantLabel": null,
                    "viewportPreset": "mobile",
                    "x": 0.1,
                    "y": 0.2,
                    "width": 0.5,
                    "height": 0.15,
                    "domSelector": "div[region=header]",
                    "elementTag": "div",
                    "elementText": "Packages R2",
                    "comment": "Tighten top margin",
                    "authorMemberId": "self",
                    "authorName": "Joao",
                    "status": "open",
                    "resolvedByName": null,
                    "resolvedAtMs": null,
                    "createdAtMs": 1000,
                    "updatedAtMs": 1000
                }]
            }),
        ));
        assert!(ann_res.ok, "updateAnnotations failed: {:?}", ann_res.error);

        // Mark R2 shared to a Team Topic.
        let share_res = rt.handle_rpc(make_req(
            "share",
            "studio.draft.markShared",
            serde_json::json!({
                "id": drafts[0].id,
                "topicId": "top_kermit_1",
                "messageId": "msg_1"
            }),
        ));
        assert!(share_res.ok);

        // Re-open runtime from disk -> annotations and shared link persisted cleanly!
        let rt2 = HarpiaRuntime::new(AppChannel::Dev, base.clone());
        let reload = rt2.handle_rpc(make_req(
            "reload",
            "studio.draft.list",
            serde_json::json!({}),
        ));
        assert!(reload.ok);
        let reloaded: Vec<harpia_protocol::StudioDraftRecord> =
            serde_json::from_value(reload.result.unwrap_or(serde_json::Value::Null))
                .unwrap_or_default();
        assert_eq!(reloaded.len(), 2);
        assert_eq!(reloaded[0].annotations.len(), 1);
        assert_eq!(reloaded[0].annotations[0].comment, "Tighten top margin");
        assert_eq!(reloaded[0].shared_topic_id.as_deref(), Some("top_kermit_1"));

        // Delete R1.
        let del = rt2.handle_rpc(make_req(
            "del",
            "studio.draft.delete",
            serde_json::json!({ "id": drafts[1].id }),
        ));
        assert!(del.ok);
        assert_eq!(del.result, Some(serde_json::json!(true)));

        let _ = std::fs::remove_dir_all(&base);
    }
}
