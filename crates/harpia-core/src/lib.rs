pub mod files;
pub mod forges;
pub mod fs_guard;
pub mod git;
pub mod git_scheduler;
pub mod policy;
pub mod profiles;
pub mod search;
pub mod storage;
pub mod watcher;
pub mod workspaces;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use harpia_protocol::{
    AddProjectParams, AppChannel, BinaryError, BinaryFrame, CleanupRunParams,
    CreateMultiWorkspaceParams, CreateTerminalParams, CreateWorkspaceParams, DetachMemberParams,
    EditorDirtyStateParams, GitBlameParams, GitCommitLogParams, GitCommitParams, GitDiffMode,
    GitDiffParams, GitStageParams, HostTarget, ImportTerminalThemeParams, ListDirParams,
    PROTOCOL_VERSION, PingParams, PingResult, ReadTerminalParams, ReadWorkspaceFileParams,
    ResizeTerminalParams, RpcErrorCode, RpcRequest, RpcResponse, SearchParams, SubsystemStatus,
    SystemInfo, TerminalIdParams, UpdateProjectParams, UpdateWorkspaceParams, WaitTerminalParams,
    WorkspaceIdParams, WorkspaceMemberParams, WorkspaceSleepParams, WriteTerminalParams,
    WriteWorkspaceFileParams,
};
use harpia_pty::{PtyError, PtyManager, import_terminal_theme};

use crate::files::{
    UnsavedEditorHoldRegistry, list_workspace_dir, read_workspace_file, write_workspace_file,
};
use crate::forges::detect_hosted_review_for_worktree;
use crate::policy::LoadedPolicy;
use crate::profiles::ProfileRegistry;
use crate::storage::ProfileStorage;
use crate::workspaces::{SafetyHoldProvider, WorkspaceManager};

type CachedWorkspaceManager = Option<(PathBuf, Arc<WorkspaceManager>)>;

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

#[derive(Clone)]
pub struct HarpiaRuntime {
    channel: AppChannel,
    instance_dir: PathBuf,
    workspaces: Arc<Mutex<CachedWorkspaceManager>>,
    pty: Arc<PtyManager>,
    unsaved_editors: Arc<UnsavedEditorHoldRegistry>,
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
        Self {
            channel,
            instance_dir,
            workspaces: Arc::new(Mutex::new(None)),
            pty,
            unsaved_editors: Arc::new(UnsavedEditorHoldRegistry::new()),
        }
    }

    pub fn pty(&self) -> &Arc<PtyManager> {
        &self.pty
    }

    pub fn channel(&self) -> AppChannel {
        self.channel
    }

    pub fn instance_dir(&self) -> &PathBuf {
        &self.instance_dir
    }

    pub fn workspaces(&self) -> Result<Arc<WorkspaceManager>, String> {
        let registry = ProfileRegistry::new(self.instance_dir.clone());
        registry
            .recover_pending_move_intents()
            .map_err(|err| err.to_string())?;
        let index = registry.load_index().map_err(|err| err.to_string())?;
        let active_dir = registry
            .profile_data_dir(&index.active_profile_id)
            .map_err(|err| err.to_string())?;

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
        *guard = Some((active_dir, Arc::clone(&wm)));
        Ok(wm)
    }

    pub fn reload_workspaces(&self) {
        if let Ok(mut guard) = self.workspaces.lock() {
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

    pub fn handle_rpc(&self, req: RpcRequest) -> RpcResponse {
        if let Some(HostTarget::Remote { id }) = &req.target {
            return RpcResponse::failure(
                req.id,
                RpcErrorCode::HostUnavailable,
                format!("remote host '{id}' is not connected"),
            );
        }

        match req.method.as_str() {
            "system.ping" => self.handle_ping(req),
            "system.info" => serialize_ok(req.id, &self.system_info()),
            "project.list" => self.with_wm(req.id, |wm| wm.list_projects()),
            "project.add" => {
                self.with_wm_params::<AddProjectParams, _>(req, |wm, p| wm.add_project(p))
            }
            "project.update" => {
                self.with_wm_params::<UpdateProjectParams, _>(req, |wm, p| wm.update_project(p))
            }
            "project.upgradeToGit" => self.with_wm_params::<WorkspaceIdParams, _>(req, |wm, p| {
                wm.upgrade_folder_project_to_git(&p.id)
            }),
            "project.remove" => {
                self.with_wm_params::<WorkspaceIdParams, _>(req, |wm, p| wm.remove_project(&p.id))
            }
            "workspace.list" => self.with_wm(req.id, |wm| wm.list_workspaces(false)),
            "workspace.listDeleted" => self.with_wm(req.id, |wm| wm.list_deleted_workspaces()),
            "workspace.create" => {
                self.with_wm_params::<CreateWorkspaceParams, _>(req, |wm, p| wm.create_workspace(p))
            }
            "workspace.createMulti" => self
                .with_wm_params::<CreateMultiWorkspaceParams, _>(req, |wm, p| {
                    wm.create_multi_workspace(p)
                }),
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
            "workspace.sleep" => self.with_wm_params::<WorkspaceSleepParams, _>(req, |wm, p| {
                let updated = wm.set_sleeping(&p.id, p.sleeping)?;
                if p.sleeping {
                    let _ = self.pty.kill_terminals_for_workspace(&p.id);
                }
                Ok(updated)
            }),
            "workspace.archive" => self
                .with_wm_params::<WorkspaceIdParams, _>(req, |wm, p| wm.archive_workspace(&p.id)),
            "workspace.restore" => self
                .with_wm_params::<WorkspaceIdParams, _>(req, |wm, p| wm.restore_workspace(&p.id)),
            "workspace.deletePermanent" => {
                self.with_wm_params::<WorkspaceIdParams, _>(req, |wm, p| {
                    let _ = self.pty.kill_terminals_for_workspace(&p.id);
                    let deleted = wm.delete_workspace_permanent(&p.id, p.force.unwrap_or(false))?;
                    let _ = self.unsaved_editors.set_dirty_paths(&p.id, Vec::new());
                    Ok(deleted)
                })
            }
            "workspace.gitStatus" => self.with_wm_params::<WorkspaceIdParams, _>(req, |wm, p| {
                wm.workspace_git_status(&p.id)
            }),
            "workspace.spaceAnalysis" => self.with_wm(req.id, |wm| wm.space_analysis()),
            "workspace.search" => {
                self.with_wm_params::<SearchParams, _>(req, |wm, p| wm.search_workspace(p))
            }
            "workspace.cleanup" => {
                self.with_wm_params::<CleanupRunParams, _>(req, |wm, p| wm.run_cleanup(p))
            }
            "profile.list" => {
                let reg = ProfileRegistry::new(self.instance_dir.clone());
                match reg.load_index() {
                    Ok(idx) => serialize_ok(req.id, &idx),
                    Err(err) => {
                        RpcResponse::failure(req.id, RpcErrorCode::InternalError, err.to_string())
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
                                params.cwd = Some(ws.path);
                            }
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
                match self.pty.spawn(params) {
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

fn require_active_git_workspace(
    wm: &WorkspaceManager,
    workspace_id: &str,
) -> Result<harpia_protocol::WorkspaceRecord, crate::workspaces::WorkspaceError> {
    let ws = wm.storage().get_workspace(workspace_id)?.ok_or_else(|| {
        crate::workspaces::WorkspaceError::WorkspaceNotFound(workspace_id.to_owned())
    })?;
    if ws.is_archived {
        return Err(crate::workspaces::WorkspaceError::ArchivedWorkspace(ws.id));
    }
    if ws.kind != harpia_protocol::WorkspaceKind::Worktree {
        return Err(crate::workspaces::WorkspaceError::NotAWorktree(ws.name));
    }
    Ok(ws)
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

fn serialize_ok<T: serde::Serialize>(id: String, value: &T) -> RpcResponse {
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
}
