use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use harpia_protocol::{
    AddProjectParams, CleanupReport, CleanupRunParams, CreateMultiWorkspaceParams,
    CreateWorkspaceParams, DetachMemberParams, GitStatusSummary, ProjectKind, ProjectRecord,
    SearchParams, SearchResult, UpdateProjectParams, UpdateWorkspaceParams, WorkspaceKind,
    WorkspaceMemberParams, WorkspaceMemberRecord, WorkspaceRecord, WorkspaceSpaceItem,
    WorkspaceSpaceReport,
};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::fs_guard::{dir_size_bytes, path_dev_ino, rename_with_retry, validate_unc_host};
use crate::git::{GitEngine, GitError};
use crate::policy::{LoadedPolicy, PolicyError};
use crate::search::{SearchError, SearchOptions, search_workspace as ripgrep_search};
use crate::storage::{
    DEFAULT_DELETED_RETENTION, PendingRemovalRow, ProfileStorage, ProjectMetadataPatch,
    StorageError, WorkspaceMetadataPatch, clamp_deleted_retention, now_ms,
};

#[derive(Debug, Error)]
pub enum WorkspaceError {
    #[error("storage error: {0}")]
    Storage(#[from] StorageError),
    #[error("git error: {0}")]
    Git(#[from] GitError),
    #[error("policy error: {0}")]
    Policy(#[from] PolicyError),
    #[error("filesystem guard error: {0}")]
    FsGuard(#[from] crate::fs_guard::FsGuardError),
    #[error("search error: {0}")]
    Search(#[from] SearchError),
    #[error("filesystem error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid path '{0}': must be an existing directory")]
    InvalidPath(String),
    #[error("workspace name cannot be empty")]
    EmptyName,
    #[error("workspace '{0}' is not a git worktree")]
    NotAWorktree(String),
    #[error("project not found: {0}")]
    ProjectNotFound(String),
    #[error("workspace not found: {0}")]
    WorkspaceNotFound(String),
    #[error("workspace member not found: {0}")]
    MemberNotFound(String),
    #[error("cannot archive or delete the project root workspace '{0}'")]
    CannotModifyRootWorkspace(String),
    #[error(
        "workspace '{0}' has uncommitted changes; retry with force enabled to delete permanently"
    )]
    DirtyWorkspace(String),
    #[error("workspace hook '{hook}' failed: {detail}")]
    HookFailed { hook: String, detail: String },
    #[error("cleanup is already running")]
    CleanupInProgress,
    #[error("project '{0}' is already a git project or has no git repository yet")]
    CannotUpgradeProject(String),
    #[error("workspace '{0}' is not an active TaskFolder workspace")]
    NotATaskFolder(String),
    #[error("safety hold registry lock poisoned (fail-closed)")]
    HoldLockPoisoned,
    #[error("file error: {0}")]
    FileService(#[from] crate::files::FileServiceError),
    #[error("workspace '{0}' is archived; restore it before modifying or running git operations")]
    ArchivedWorkspace(String),
    #[error("workspace '{0}' is not soft-deleted or archived")]
    NotDeletedWorkspace(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateMultiRepoWorkspaceParams {
    pub anchor_project_id: String,
    pub name: String,
    pub branch: Option<String>,
    pub base_ref: Option<String>,
    #[serde(default)]
    pub member_project_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiRepoMemberFailure {
    pub project_id: String,
    pub error: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiRepoWorkspaceCreatedResult {
    pub anchor_workspace: WorkspaceRecord,
    pub companion_workspaces: Vec<WorkspaceRecord>,
    pub failed_members: Vec<MultiRepoMemberFailure>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiRepoWorktreeCheckout {
    pub checkout_path: String,
    pub branch: String,
    pub repo_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiRepoMemberWorktreeRef {
    pub repo_path: String,
    pub checkout_path: String,
    pub branch: Option<String>,
    pub force: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiRepoWorkspaceDeletedResult {
    pub workspace_id: String,
    pub soft_deleted: bool,
    pub removed_paths: Vec<String>,
    pub failed_members: Vec<MultiRepoMemberFailure>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NestedWorktreeEntry {
    pub path: String,
    pub relative_path: String,
    pub branch: Option<String>,
    pub is_worktree: bool,
    pub is_dirty: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NestedRemovalPreview {
    pub has_nested: bool,
    pub nested_worktrees: Vec<NestedWorktreeEntry>,
}

/// Pluggable fail-closed safety hold provider consulted by `WorkspaceManager::run_cleanup`.
/// Terminal (M2), Editor (M3), Chat (M4), and Orchestration (M7) register holds here.
pub trait SafetyHoldProvider: Send + Sync {
    /// Returns `Some(reason)` if `workspace_id` must NOT be removed, or `None` if safe.
    fn hold_reason(&self, workspace_id: &str) -> Result<Option<String>, String>;
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HarpiaWorktreeYaml {
    #[serde(default)]
    shared_directories: Vec<String>,
    #[serde(default)]
    include_files: Vec<String>,
}

#[derive(Debug, Default, Deserialize)]
struct HarpiaYamlConfig {
    setup: Option<String>,
    archive: Option<String>,
    #[serde(default)]
    worktree: HarpiaWorktreeYaml,
}

fn load_harpia_yaml(repo_root: &Path) -> HarpiaYamlConfig {
    let path = repo_root.join("harpia.yaml");
    let Ok(raw) = std::fs::read_to_string(path) else {
        return HarpiaYamlConfig::default();
    };
    serde_yaml::from_str(&raw).unwrap_or_default()
}

const HOOK_TIMEOUT: Duration = Duration::from_secs(30);

fn run_workspace_hook(
    hook_name: &str,
    command: &str,
    workspace_path: &Path,
    repo_root: &Path,
    branch: Option<&str>,
) -> Result<(), WorkspaceError> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let mut cmd = if cfg!(windows) {
        let mut c = Command::new("cmd");
        c.args(["/C", trimmed]);
        c
    } else {
        let mut c = Command::new("sh");
        c.args(["-c", trimmed]);
        c
    };
    cmd.current_dir(workspace_path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Strip ambient cloud/AI/loader secrets before executing repository `harpia.yaml` hooks.
    for (k, _) in std::env::vars() {
        if harpia_protocol::should_strip_env_key(
            &k,
            harpia_protocol::EnvSanitizationTier::AgentAndVault,
        ) {
            cmd.env_remove(&k);
        }
    }
    cmd.env("HARPIA_WORKSPACE_PATH", workspace_path)
        .env("HARPIA_REPO_PATH", repo_root);
    if let Some(b) = branch {
        cmd.env("HARPIA_BRANCH", b);
    }

    let mut child = cmd.spawn().map_err(|err| WorkspaceError::HookFailed {
        hook: hook_name.to_owned(),
        detail: err.to_string(),
    })?;

    const MAX_HOOK_OUTPUT_BYTES: u64 = 65_536;
    let stdout_handle = child.stdout.take().map(|out| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = std::io::Read::read_to_end(
                &mut std::io::Read::take(out, MAX_HOOK_OUTPUT_BYTES),
                &mut buf,
            );
            buf
        })
    });
    let stderr_handle = child.stderr.take().map(|err| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = std::io::Read::read_to_end(
                &mut std::io::Read::take(err, MAX_HOOK_OUTPUT_BYTES),
                &mut buf,
            );
            buf
        })
    });

    let deadline = Instant::now() + HOOK_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(WorkspaceError::HookFailed {
                        hook: hook_name.to_owned(),
                        detail: format!("hook timed out after {}s", HOOK_TIMEOUT.as_secs()),
                    });
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(err) => {
                return Err(WorkspaceError::HookFailed {
                    hook: hook_name.to_owned(),
                    detail: err.to_string(),
                });
            }
        }
    };

    let stdout_bytes = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let stderr_bytes = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();

    if !status.success() {
        let stderr = String::from_utf8_lossy(&stderr_bytes).trim().to_owned();
        let stdout = String::from_utf8_lossy(&stdout_bytes).trim().to_owned();
        let detail = if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("exited with status {status}")
        };
        return Err(WorkspaceError::HookFailed {
            hook: hook_name.to_owned(),
            detail,
        });
    }
    Ok(())
}

pub struct WorkspaceManager {
    storage: Arc<ProfileStorage>,
    git: GitEngine,
    instance_dir: PathBuf,
    retention_limit: usize,
    policy: LoadedPolicy,
    hold_providers: Mutex<Vec<Arc<dyn SafetyHoldProvider>>>,
    cleanup_running: AtomicBool,
}

impl WorkspaceManager {
    /// Creates a `WorkspaceManager` loading OS managed policy fail-closed.
    pub fn try_new(
        storage: Arc<ProfileStorage>,
        instance_dir: PathBuf,
    ) -> Result<Self, WorkspaceError> {
        let policy = LoadedPolicy::load_default()?;
        Ok(Self::with_policy(storage, instance_dir, policy))
    }

    pub fn with_policy(
        storage: Arc<ProfileStorage>,
        instance_dir: PathBuf,
        policy: LoadedPolicy,
    ) -> Self {
        let retention_limit = policy
            .policy
            .max_deleted_retention
            .map_or(DEFAULT_DELETED_RETENTION, |cap| {
                DEFAULT_DELETED_RETENTION.min(cap)
            });
        let canonical_instance_dir = std::fs::canonicalize(&instance_dir).unwrap_or(instance_dir);
        let mgr = Self {
            storage,
            git: GitEngine::new(),
            instance_dir: canonical_instance_dir,
            retention_limit,
            policy,
            hold_providers: Mutex::new(Vec::new()),
            cleanup_running: AtomicBool::new(false),
        };
        let _ = mgr.resume_pending_removals();
        mgr
    }

    pub fn with_retention(mut self, limit: usize) -> Self {
        let requested = limit.max(1);
        self.retention_limit = self
            .policy
            .policy
            .max_deleted_retention
            .map_or(requested, |cap| requested.min(cap.max(1)));
        self
    }

    pub fn register_safety_hold_provider(&self, provider: Arc<dyn SafetyHoldProvider>) {
        if let Ok(mut list) = self.hold_providers.lock() {
            list.push(provider);
        }
    }

    pub fn git(&self) -> &GitEngine {
        &self.git
    }

    pub fn storage(&self) -> &ProfileStorage {
        &self.storage
    }

    pub fn policy(&self) -> &LoadedPolicy {
        &self.policy
    }

    pub fn list_projects(&self) -> Result<Vec<ProjectRecord>, WorkspaceError> {
        Ok(self.storage.list_projects()?)
    }

    pub fn add_project(&self, params: AddProjectParams) -> Result<ProjectRecord, WorkspaceError> {
        validate_unc_host(params.root_path.trim(), &[])?;
        let raw_path = PathBuf::from(params.root_path.trim());
        if !raw_path.is_dir() {
            return Err(WorkspaceError::InvalidPath(params.root_path));
        }
        let canonical = std::fs::canonicalize(&raw_path)?;
        self.policy.enforce_project_root_allowed(&canonical)?;

        let canonical_str = canonical.to_string_lossy().into_owned();
        if let Some(existing) = self.storage.get_project_by_root(&canonical_str)? {
            return Ok(existing);
        }

        let detected_git = self.git.detect_repo_root(&canonical);
        let kind = if detected_git.is_some() {
            ProjectKind::Git
        } else {
            ProjectKind::Folder
        };

        let inferred_name = canonical
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("project")
            .to_owned();
        let name = params
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&inferred_name)
            .to_owned();

        let now = now_ms();
        let project = ProjectRecord {
            id: uuid::Uuid::new_v4().to_string(),
            name,
            root_path: canonical_str.clone(),
            kind,
            hidden: false,
            icon: params.icon,
            group_name: params.group_name,
            created_at_ms: now,
            updated_at_ms: now,
        };

        let root_branch = if kind == ProjectKind::Git {
            self.git.current_branch(&canonical).ok().flatten()
        } else {
            None
        };
        let root_ws = WorkspaceRecord {
            id: uuid::Uuid::new_v4().to_string(),
            project_id: project.id.clone(),
            parent_workspace_id: None,
            name: root_branch.clone().unwrap_or_else(|| project.name.clone()),
            display_name: Some("Root".to_owned()),
            display_name_pinned: false,
            path: canonical_str,
            branch: root_branch,
            base_ref: None,
            kind: if kind == ProjectKind::Git {
                WorkspaceKind::Worktree
            } else {
                WorkspaceKind::Folder
            },
            emoji: None,
            is_pinned: false,
            is_sleeping: false,
            sort_order: 0,
            is_archived: false,
            deleted_at_ms: None,
            created_at_ms: now,
            updated_at_ms: now,
        };
        let persisted = self
            .storage
            .upsert_project_with_root_workspace(&project, &root_ws)?;
        Ok(persisted)
    }

    pub fn update_project(
        &self,
        params: UpdateProjectParams,
    ) -> Result<ProjectRecord, WorkspaceError> {
        let patch = ProjectMetadataPatch {
            name: params
                .name
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
            kind: None,
            hidden: params.hidden,
            icon: params.icon.map(|s| {
                let t = s.trim().to_owned();
                if t.is_empty() { None } else { Some(t) }
            }),
            group_name: params.group_name.map(|s| {
                let t = s.trim().to_owned();
                if t.is_empty() { None } else { Some(t) }
            }),
        };
        self.storage
            .update_project_metadata(&params.id, patch, now_ms())
            .map_err(|err| match err {
                StorageError::NotFound(id) => WorkspaceError::ProjectNotFound(id),
                other => WorkspaceError::Storage(other),
            })
    }

    /// Live `folder` -> `git` upgrade preserving project and root workspace IDs.
    pub fn upgrade_folder_project_to_git(
        &self,
        project_id: &str,
    ) -> Result<ProjectRecord, WorkspaceError> {
        let project = self
            .storage
            .get_project(project_id)?
            .ok_or_else(|| WorkspaceError::ProjectNotFound(project_id.to_owned()))?;
        if project.kind != ProjectKind::Folder {
            return Err(WorkspaceError::CannotUpgradeProject(project_id.to_owned()));
        }
        let root = PathBuf::from(&project.root_path);
        if let Ok(canon) = std::fs::canonicalize(&root) {
            self.policy.enforce_project_root_allowed(&canon)?;
        }
        if self.git.detect_repo_root(&root).is_none() {
            return Err(WorkspaceError::CannotUpgradeProject(project_id.to_owned()));
        }
        let branch = self.git.current_branch(&root).ok().flatten();
        Ok(self
            .storage
            .upgrade_project_to_git(project_id, branch.as_deref(), now_ms())?)
    }

    pub fn remove_project(&self, project_id: &str) -> Result<bool, WorkspaceError> {
        let removed = self.storage.delete_project(project_id)?;
        if !removed {
            return Err(WorkspaceError::ProjectNotFound(project_id.to_owned()));
        }
        Ok(true)
    }

    pub fn get_workspace(&self, workspace_id: &str) -> Result<WorkspaceRecord, WorkspaceError> {
        self.storage
            .get_workspace(workspace_id)?
            .ok_or_else(|| WorkspaceError::WorkspaceNotFound(workspace_id.to_owned()))
    }

    pub fn list_workspaces(
        &self,
        include_archived: bool,
    ) -> Result<Vec<WorkspaceRecord>, WorkspaceError> {
        Ok(self.storage.list_workspaces(include_archived)?)
    }

    pub fn list_deleted_workspaces(&self) -> Result<Vec<WorkspaceRecord>, WorkspaceError> {
        Ok(self.storage.list_deleted_workspaces()?)
    }

    pub fn create_workspace(
        &self,
        params: CreateWorkspaceParams,
    ) -> Result<WorkspaceRecord, WorkspaceError> {
        let project = self
            .storage
            .get_project(&params.project_id)?
            .ok_or_else(|| WorkspaceError::ProjectNotFound(params.project_id.clone()))?;

        let name = params.name.trim();
        if name.is_empty() {
            return Err(WorkspaceError::EmptyName);
        }

        let slug = sanitize_slug(name);
        let suffix = &uuid::Uuid::new_v4().simple().to_string()[..8];
        let ws_dir = self
            .instance_dir
            .join("workspaces")
            .join(format!("{slug}-{suffix}"));

        let now = now_ms();
        let (kind, branch, base_ref) = match project.kind {
            ProjectKind::Git => {
                let branch_name = params
                    .branch
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| format!("harpia/{slug}-{suffix}"));
                let repo_root = PathBuf::from(&project.root_path);
                if let Ok(canon) = std::fs::canonicalize(&repo_root) {
                    self.policy.enforce_project_root_allowed(&canon)?;
                }
                let cfg = load_harpia_yaml(&repo_root);

                // Enforce managed hook policy BEFORE creating worktree/branch on disk.
                if params.allow_hooks.unwrap_or(false) && cfg.setup.is_some() {
                    self.policy.enforce_hooks_allowed()?;
                }

                self.git.create_worktree(
                    &repo_root,
                    &ws_dir,
                    &branch_name,
                    params.base_ref.as_deref(),
                    params.sparse_paths.as_deref(),
                )?;

                if (!cfg.worktree.shared_directories.is_empty()
                    || !cfg.worktree.include_files.is_empty())
                    && let Err(err) = GitEngine::apply_shared_directories_and_includes(
                        &repo_root,
                        &ws_dir,
                        &cfg.worktree.shared_directories,
                        &cfg.worktree.include_files,
                    )
                {
                    let _ = self
                        .git
                        .remove_worktree(&repo_root, &ws_dir, true, Some(&branch_name));
                    return Err(WorkspaceError::Git(err));
                }

                if params.allow_hooks.unwrap_or(false)
                    && let Some(setup_cmd) = cfg.setup.as_deref()
                    && let Err(err) = run_workspace_hook(
                        "setup",
                        setup_cmd,
                        &ws_dir,
                        &repo_root,
                        Some(&branch_name),
                    )
                {
                    let _ = self
                        .git
                        .remove_worktree(&repo_root, &ws_dir, true, Some(&branch_name));
                    return Err(err);
                }

                (WorkspaceKind::Worktree, Some(branch_name), params.base_ref)
            }
            ProjectKind::Folder => {
                std::fs::create_dir_all(&ws_dir)?;
                (WorkspaceKind::Folder, None, None)
            }
        };

        let record = WorkspaceRecord {
            id: uuid::Uuid::new_v4().to_string(),
            project_id: project.id.clone(),
            parent_workspace_id: params.parent_workspace_id,
            name: name.to_owned(),
            display_name: None,
            display_name_pinned: false,
            path: ws_dir.to_string_lossy().into_owned(),
            branch: branch.clone(),
            base_ref,
            kind,
            emoji: params.emoji,
            is_pinned: false,
            is_sleeping: false,
            sort_order: 100,
            is_archived: false,
            deleted_at_ms: None,
            created_at_ms: now,
            updated_at_ms: now,
        };

        if let Err(err) = self.storage.insert_workspace(&record) {
            if kind == WorkspaceKind::Worktree {
                let _ = self.git.remove_worktree(
                    Path::new(&project.root_path),
                    &ws_dir,
                    true,
                    branch.as_deref(),
                );
            } else {
                let _ = std::fs::remove_dir_all(&ws_dir);
            }
            return Err(WorkspaceError::Storage(err));
        }
        Ok(record)
    }

    /// Creates a multi-repo TaskFolder workspace with per-member worktrees or symlinks and
    /// atomic rollback if any member fails to materialize.
    pub fn create_multi_workspace(
        &self,
        params: CreateMultiWorkspaceParams,
    ) -> Result<(WorkspaceRecord, Vec<WorkspaceMemberRecord>), WorkspaceError> {
        let project = self
            .storage
            .get_project(&params.project_id)?
            .ok_or_else(|| WorkspaceError::ProjectNotFound(params.project_id.clone()))?;
        let name = params.name.trim();
        if name.is_empty() {
            return Err(WorkspaceError::EmptyName);
        }

        let slug = sanitize_slug(name);
        let suffix = &uuid::Uuid::new_v4().simple().to_string()[..8];
        let task_dir = self
            .instance_dir
            .join("workspaces")
            .join(format!("task-{slug}-{suffix}"));
        std::fs::create_dir_all(&task_dir)?;

        let now = now_ms();
        let ws_id = uuid::Uuid::new_v4().to_string();
        let use_symlinks = params.use_symlinks.unwrap_or(false);
        let mut created_members: Vec<(WorkspaceMemberRecord, bool)> = Vec::new();
        let mut used_names = HashSet::<String>::new();

        let build_res: Result<(), WorkspaceError> = (|| {
            for raw_repo in &params.member_repo_paths {
                validate_unc_host(raw_repo.trim(), &[])?;
                let repo_path = PathBuf::from(raw_repo.trim());
                if !repo_path.is_dir() {
                    return Err(WorkspaceError::InvalidPath(raw_repo.clone()));
                }
                let canonical_repo = std::fs::canonicalize(&repo_path)?;
                self.policy.enforce_project_root_allowed(&canonical_repo)?;
                let base_name = canonical_repo
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("repo")
                    .to_owned();
                let mut member_name = sanitize_slug(&base_name);
                let mut n = 2usize;
                while !used_names.insert(member_name.clone()) {
                    member_name = format!("{}-{n}", sanitize_slug(&base_name));
                    n += 1;
                }
                let member_path = task_dir.join(&member_name);
                let is_git = self.git.detect_repo_root(&canonical_repo).is_some();

                let (link_kind, branch, created_wt) = if is_git && !use_symlinks {
                    let b = params
                        .branch
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                        .unwrap_or_else(|| format!("harpia/{slug}-{suffix}"));
                    self.git.create_worktree(
                        &canonical_repo,
                        &member_path,
                        &b,
                        params.base_ref.as_deref(),
                        None,
                    )?;
                    ("worktree".to_owned(), Some(b), true)
                } else {
                    link_member_dir(&canonical_repo, &member_path)?;
                    ("symlink".to_owned(), None, false)
                };

                created_members.push((
                    WorkspaceMemberRecord {
                        id: uuid::Uuid::new_v4().to_string(),
                        workspace_id: ws_id.clone(),
                        member_name,
                        source_repo_path: canonical_repo.to_string_lossy().into_owned(),
                        member_path: member_path.to_string_lossy().into_owned(),
                        link_kind,
                        branch,
                        created_at_ms: now,
                    },
                    created_wt,
                ));
            }
            Ok(())
        })();

        if let Err(err) = build_res {
            // Atomic rollback of every member materialized so far.
            for (member, is_wt) in created_members.into_iter().rev() {
                if is_wt {
                    let _ = self.git.remove_worktree(
                        Path::new(&member.source_repo_path),
                        Path::new(&member.member_path),
                        true,
                        member.branch.as_deref(),
                    );
                } else {
                    let _ = remove_link_or_dir(Path::new(&member.member_path));
                }
            }
            let _ = std::fs::remove_dir_all(&task_dir);
            return Err(err);
        }

        let ws = WorkspaceRecord {
            id: ws_id,
            project_id: project.id,
            parent_workspace_id: None,
            name: name.to_owned(),
            display_name: None,
            display_name_pinned: false,
            path: task_dir.to_string_lossy().into_owned(),
            branch: params.branch,
            base_ref: params.base_ref,
            kind: WorkspaceKind::TaskFolder,
            emoji: params.emoji,
            is_pinned: false,
            is_sleeping: false,
            sort_order: 100,
            is_archived: false,
            deleted_at_ms: None,
            created_at_ms: now,
            updated_at_ms: now,
        };
        let records: Vec<WorkspaceMemberRecord> =
            created_members.iter().map(|(m, _)| m.clone()).collect();
        if let Err(err) = self.storage.insert_workspace_with_members(&ws, &records) {
            for (member, is_wt) in created_members.into_iter().rev() {
                if is_wt {
                    let _ = self.git.remove_worktree(
                        Path::new(&member.source_repo_path),
                        Path::new(&member.member_path),
                        true,
                        member.branch.as_deref(),
                    );
                } else {
                    let _ = remove_link_or_dir(Path::new(&member.member_path));
                }
            }
            let _ = std::fs::remove_dir_all(&task_dir);
            return Err(WorkspaceError::Storage(err));
        }
        Ok((ws, records))
    }

    pub fn create_multi_repo_workspace(
        &self,
        params: CreateMultiRepoWorkspaceParams,
    ) -> Result<MultiRepoWorkspaceCreatedResult, WorkspaceError> {
        let clean_name = params.name.trim().to_owned();
        if clean_name.is_empty() {
            return Err(WorkspaceError::EmptyName);
        }
        let clean_branch = params
            .branch
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let clean_base_ref = params
            .base_ref
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        let anchor_workspace = self.create_workspace(CreateWorkspaceParams {
            project_id: params.anchor_project_id.clone(),
            name: clean_name.clone(),
            branch: clean_branch.clone(),
            base_ref: clean_base_ref.clone(),
            parent_workspace_id: None,
            emoji: None,
            sparse_paths: None,
            allow_hooks: Some(false),
        })?;

        let mut seen_projects = HashSet::new();
        seen_projects.insert(params.anchor_project_id.trim().to_owned());

        let mut companion_workspaces = Vec::new();
        let mut failed_members = Vec::new();

        for raw_member_id in params.member_project_ids {
            let member_project_id = raw_member_id.trim().to_owned();
            if member_project_id.is_empty() || !seen_projects.insert(member_project_id.clone()) {
                continue;
            }
            match self.create_workspace(CreateWorkspaceParams {
                project_id: member_project_id.clone(),
                name: clean_name.clone(),
                branch: clean_branch.clone(),
                base_ref: clean_base_ref.clone(),
                parent_workspace_id: Some(anchor_workspace.id.clone()),
                emoji: None,
                sparse_paths: None,
                allow_hooks: Some(false),
            }) {
                Ok(ws) => companion_workspaces.push(ws),
                Err(err) => failed_members.push(MultiRepoMemberFailure {
                    project_id: member_project_id,
                    error: err.to_string(),
                }),
            }
        }

        Ok(MultiRepoWorkspaceCreatedResult {
            anchor_workspace,
            companion_workspaces,
            failed_members,
        })
    }

    pub fn add_repo_worktree_to_multi_repo(
        &self,
        parent_dir: &Path,
        repo_path: &Path,
        branch: Option<&str>,
        base_ref: Option<&str>,
    ) -> Result<MultiRepoWorktreeCheckout, WorkspaceError> {
        let parent_str = parent_dir.to_string_lossy();
        let repo_str = repo_path.to_string_lossy();
        validate_unc_host(parent_str.trim(), &[])?;
        validate_unc_host(repo_str.trim(), &[])?;
        if parent_str.trim().is_empty() {
            return Err(WorkspaceError::InvalidPath(parent_str.into_owned()));
        }
        if !repo_path.is_dir() {
            return Err(WorkspaceError::InvalidPath(repo_str.into_owned()));
        }
        let canonical_repo = std::fs::canonicalize(repo_path)?;
        self.policy.enforce_project_root_allowed(&canonical_repo)?;

        // Fail explicitly if the source directory is not a git repository instead of falling back to the source repo.
        let repo_root = self.git.detect_repo_root(&canonical_repo).ok_or_else(|| {
            WorkspaceError::NotAWorktree(canonical_repo.to_string_lossy().into_owned())
        })?;
        let canonical_repo_root = std::fs::canonicalize(&repo_root).unwrap_or(repo_root);

        std::fs::create_dir_all(parent_dir)?;
        let canonical_parent = std::fs::canonicalize(parent_dir)?;

        let repo_dir_name = canonical_repo_root
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("repo");
        let base_slug = sanitize_slug(repo_dir_name);
        let mut checkout_path = canonical_parent.join(&base_slug);
        let mut suffix_idx = 2usize;
        while std::fs::symlink_metadata(&checkout_path).is_ok() {
            checkout_path = canonical_parent.join(format!("{base_slug}-{suffix_idx}"));
            suffix_idx += 1;
        }

        let clean_branch = branch
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| {
                let short = &uuid::Uuid::new_v4().simple().to_string()[..8];
                format!("harpia/{base_slug}-{short}")
            });
        let clean_base_ref = base_ref.map(str::trim).filter(|s| !s.is_empty());

        self.git.create_worktree(
            &canonical_repo_root,
            &checkout_path,
            &clean_branch,
            clean_base_ref,
            None,
        )?;

        Ok(MultiRepoWorktreeCheckout {
            checkout_path: checkout_path.to_string_lossy().into_owned(),
            branch: clean_branch,
            repo_path: canonical_repo_root.to_string_lossy().into_owned(),
        })
    }

    pub fn remove_repo_worktree_from_multi_repo(
        &self,
        repo_path: &Path,
        checkout_path: &Path,
        force: bool,
    ) -> Result<bool, WorkspaceError> {
        let checkout_str = checkout_path.to_string_lossy();
        if checkout_str.trim().is_empty() {
            return Err(WorkspaceError::InvalidPath(checkout_str.into_owned()));
        }
        validate_unc_host(checkout_str.trim(), &[])?;

        let repo_str = repo_path.to_string_lossy();
        if !repo_str.trim().is_empty() {
            validate_unc_host(repo_str.trim(), &[])?;
        }

        let checkout_meta = std::fs::symlink_metadata(checkout_path);
        if checkout_meta.is_err() {
            if repo_path.is_dir()
                && let Some(repo_root) = self.git.detect_repo_root(repo_path)
            {
                let _ = self
                    .git
                    .remove_worktree(&repo_root, checkout_path, force, None);
            }
            return Ok(false);
        }

        if let Ok(canon_checkout) = std::fs::canonicalize(checkout_path)
            && let Ok(canon_repo) = std::fs::canonicalize(repo_path)
            && canon_checkout == canon_repo
        {
            return Err(WorkspaceError::CannotModifyRootWorkspace(
                checkout_path.to_string_lossy().into_owned(),
            ));
        }

        let is_symlink = checkout_meta
            .as_ref()
            .is_ok_and(|meta| meta.file_type().is_symlink());
        if is_symlink {
            remove_link_or_dir(checkout_path)?;
            return Ok(true);
        }

        if !force
            && checkout_path.is_dir()
            && self.git.detect_repo_root(checkout_path).is_some()
            && self.git.status(checkout_path)?.dirty
        {
            return Err(WorkspaceError::DirtyWorkspace(
                checkout_path.to_string_lossy().into_owned(),
            ));
        }

        if repo_path.is_dir()
            && let Some(repo_root) = self.git.detect_repo_root(repo_path)
        {
            self.git
                .remove_worktree(&repo_root, checkout_path, force, None)?;
        }

        if std::fs::symlink_metadata(checkout_path).is_ok() {
            remove_link_or_dir(checkout_path)?;
        }

        Ok(true)
    }

    pub fn delete_multi_repo_workspace(
        &self,
        workspace_id: &str,
        member_worktrees: &[MultiRepoMemberWorktreeRef],
        soft_delete: bool,
    ) -> Result<MultiRepoWorkspaceDeletedResult, WorkspaceError> {
        let mut removed_paths = Vec::new();
        let mut failed_members = Vec::new();

        if soft_delete {
            let mut archived_ids = HashSet::new();
            let all_workspaces = self.storage.list_workspaces(false)?;

            let mut target_ids: Vec<String> = Vec::new();
            if self.storage.get_workspace(workspace_id)?.is_some() {
                target_ids.push(workspace_id.to_owned());
            }
            for ws in &all_workspaces {
                if ws.parent_workspace_id.as_deref() == Some(workspace_id) {
                    target_ids.push(ws.id.clone());
                }
            }
            let member_paths: HashSet<String> = member_worktrees
                .iter()
                .map(|m| m.checkout_path.trim().to_owned())
                .filter(|p| !p.is_empty())
                .collect();
            for ws in &all_workspaces {
                if member_paths.contains(ws.path.trim()) {
                    target_ids.push(ws.id.clone());
                }
            }

            for id in target_ids {
                if !archived_ids.insert(id.clone()) {
                    continue;
                }
                if let Err(err) = self.archive_workspace(&id) {
                    failed_members.push(MultiRepoMemberFailure {
                        project_id: id,
                        error: err.to_string(),
                    });
                }
            }

            return Ok(MultiRepoWorkspaceDeletedResult {
                workspace_id: workspace_id.to_owned(),
                soft_deleted: true,
                removed_paths,
                failed_members,
            });
        }

        // Pre-check all non-forced member worktrees for dirty state before mutating disk.
        for member in member_worktrees {
            let force = member.force.unwrap_or(false);
            let checkout = Path::new(member.checkout_path.trim());
            if !force
                && checkout.is_dir()
                && !std::fs::symlink_metadata(checkout).is_ok_and(|m| m.file_type().is_symlink())
                && self.git.detect_repo_root(checkout).is_some()
                && self.git.status(checkout)?.dirty
            {
                return Err(WorkspaceError::DirtyWorkspace(member.checkout_path.clone()));
            }
        }

        for member in member_worktrees {
            let repo = Path::new(member.repo_path.trim());
            let checkout = Path::new(member.checkout_path.trim());
            let force = member.force.unwrap_or(false);
            match self.remove_repo_worktree_from_multi_repo(repo, checkout, force) {
                Ok(removed) => {
                    if removed {
                        removed_paths.push(member.checkout_path.clone());
                    }
                }
                Err(err) => {
                    failed_members.push(MultiRepoMemberFailure {
                        project_id: member.repo_path.clone(),
                        error: err.to_string(),
                    });
                }
            }
        }

        // Clean up companion workspace rows and the anchor workspace if stored.
        let all_workspaces = self.storage.list_workspaces(true)?;
        for ws in &all_workspaces {
            if ws.parent_workspace_id.as_deref() == Some(workspace_id) {
                match self.delete_workspace_permanent(&ws.id, true) {
                    Ok(true) => {
                        if !removed_paths.contains(&ws.path) {
                            removed_paths.push(ws.path.clone());
                        }
                    }
                    Ok(false) => {}
                    Err(err) => failed_members.push(MultiRepoMemberFailure {
                        project_id: ws.project_id.clone(),
                        error: err.to_string(),
                    }),
                }
            }
        }
        if let Some(anchor) = self.storage.get_workspace(workspace_id)? {
            match self.delete_workspace_permanent(&anchor.id, true) {
                Ok(true) => {
                    if !removed_paths.contains(&anchor.path) {
                        removed_paths.push(anchor.path.clone());
                    }
                }
                Ok(false) => {}
                Err(err) => failed_members.push(MultiRepoMemberFailure {
                    project_id: anchor.project_id,
                    error: err.to_string(),
                }),
            }
        }

        Ok(MultiRepoWorkspaceDeletedResult {
            workspace_id: workspace_id.to_owned(),
            soft_deleted: false,
            removed_paths,
            failed_members,
        })
    }

    pub fn preview_nested_removal(
        &self,
        worktree_path: &Path,
    ) -> Result<NestedRemovalPreview, WorkspaceError> {
        let raw_str = worktree_path.to_string_lossy();
        if raw_str.trim().is_empty() {
            return Err(WorkspaceError::InvalidPath(raw_str.into_owned()));
        }
        validate_unc_host(raw_str.trim(), &[])?;
        if !worktree_path.is_dir() {
            return Ok(NestedRemovalPreview {
                has_nested: false,
                nested_worktrees: Vec::new(),
            });
        }

        let canonical_root = std::fs::canonicalize(worktree_path)?;
        let mut nested = Vec::new();
        self.scan_nested_worktrees_dir(&canonical_root, &canonical_root, 0, &mut nested);
        nested.sort_by(|left, right| left.relative_path.cmp(&right.relative_path));

        Ok(NestedRemovalPreview {
            has_nested: !nested.is_empty(),
            nested_worktrees: nested,
        })
    }

    fn scan_nested_worktrees_dir(
        &self,
        root: &Path,
        current: &Path,
        depth: usize,
        out: &mut Vec<NestedWorktreeEntry>,
    ) {
        const MAX_NESTED_SCAN_DEPTH: usize = 6;
        const SKIP_DIR_NAMES: &[&str] = &[
            ".git",
            "node_modules",
            "target",
            "dist",
            "build",
            ".next",
            ".venv",
            "venv",
            "vendor",
            ".cache",
        ];

        if depth >= MAX_NESTED_SCAN_DEPTH {
            return;
        }
        let Ok(entries) = std::fs::read_dir(current) else {
            return;
        };

        for entry in entries.flatten() {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if file_type.is_symlink() || !file_type.is_dir() {
                continue;
            }
            let name = entry.file_name();
            if let Some(name_str) = name.to_str()
                && SKIP_DIR_NAMES.contains(&name_str)
            {
                continue;
            }

            let child_path = entry.path();
            let git_marker = child_path.join(".git");
            if let Ok(marker_meta) = std::fs::symlink_metadata(&git_marker) {
                let is_worktree = if marker_meta.is_file() {
                    std::fs::read_to_string(&git_marker)
                        .map(|raw| raw.trim_start().starts_with("gitdir:"))
                        .unwrap_or(true)
                } else {
                    false
                };
                let branch = self.git.current_branch(&child_path).ok().flatten();
                let is_dirty = self
                    .git
                    .status(&child_path)
                    .map(|s| s.dirty)
                    .unwrap_or(false);
                let rel = child_path
                    .strip_prefix(root)
                    .unwrap_or(&child_path)
                    .to_string_lossy()
                    .replace('\\', "/");
                out.push(NestedWorktreeEntry {
                    path: child_path.to_string_lossy().into_owned(),
                    relative_path: rel,
                    branch,
                    is_worktree,
                    is_dirty,
                });
            }

            self.scan_nested_worktrees_dir(root, &child_path, depth + 1, out);
        }
    }

    pub fn list_workspace_members(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<WorkspaceMemberRecord>, WorkspaceError> {
        Ok(self.storage.list_workspace_members(workspace_id)?)
    }

    pub fn attach_workspace_member(
        &self,
        params: WorkspaceMemberParams,
    ) -> Result<WorkspaceMemberRecord, WorkspaceError> {
        let ws = self
            .storage
            .get_workspace(&params.workspace_id)?
            .ok_or_else(|| WorkspaceError::WorkspaceNotFound(params.workspace_id.clone()))?;
        if ws.kind != WorkspaceKind::TaskFolder || ws.is_archived {
            return Err(WorkspaceError::NotATaskFolder(ws.id));
        }
        validate_unc_host(params.repo_path.trim(), &[])?;
        let repo_path = PathBuf::from(params.repo_path.trim());
        if !repo_path.is_dir() {
            return Err(WorkspaceError::InvalidPath(params.repo_path));
        }
        let canonical_repo = std::fs::canonicalize(&repo_path)?;
        self.policy.enforce_project_root_allowed(&canonical_repo)?;

        let existing_names: HashSet<String> = self
            .storage
            .list_workspace_members(&ws.id)?
            .into_iter()
            .map(|m| m.member_name)
            .collect();
        let base_slug = sanitize_slug(
            canonical_repo
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("repo"),
        );
        let mut member_name = base_slug.clone();
        let mut n = 2usize;
        while existing_names.contains(&member_name) {
            member_name = format!("{base_slug}-{n}");
            n += 1;
        }
        let member_path = PathBuf::from(&ws.path).join(&member_name);
        let is_git = self.git.detect_repo_root(&canonical_repo).is_some();
        let use_symlink = params.use_symlink.unwrap_or(false);

        let (link_kind, branch, is_wt) = if is_git && !use_symlink {
            let suffix = &uuid::Uuid::new_v4().simple().to_string()[..6];
            let b = params
                .branch
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| format!("harpia/{member_name}-{suffix}"));
            self.git
                .create_worktree(&canonical_repo, &member_path, &b, None, None)?;
            ("worktree".to_owned(), Some(b), true)
        } else {
            link_member_dir(&canonical_repo, &member_path)?;
            ("symlink".to_owned(), None, false)
        };

        let member = WorkspaceMemberRecord {
            id: uuid::Uuid::new_v4().to_string(),
            workspace_id: ws.id,
            member_name,
            source_repo_path: canonical_repo.to_string_lossy().into_owned(),
            member_path: member_path.to_string_lossy().into_owned(),
            link_kind,
            branch: branch.clone(),
            created_at_ms: now_ms(),
        };
        if let Err(err) = self.storage.insert_workspace_member(&member) {
            if is_wt {
                let _ = self.git.remove_worktree(
                    &canonical_repo,
                    &member_path,
                    true,
                    branch.as_deref(),
                );
            } else {
                let _ = remove_link_or_dir(&member_path);
            }
            return Err(WorkspaceError::Storage(err));
        }
        Ok(member)
    }

    pub fn detach_workspace_member(
        &self,
        params: DetachMemberParams,
    ) -> Result<bool, WorkspaceError> {
        let members = self.storage.list_workspace_members(&params.workspace_id)?;
        let member = members
            .into_iter()
            .find(|m| m.id == params.member_id)
            .ok_or_else(|| WorkspaceError::MemberNotFound(params.member_id.clone()))?;
        let force = params.force.unwrap_or(false);
        let m_path = PathBuf::from(&member.member_path);

        if member.link_kind == "worktree" {
            if !force && m_path.exists() {
                let status = self.git.status(&m_path)?;
                if status.dirty {
                    return Err(WorkspaceError::DirtyWorkspace(member.member_name));
                }
            }
            self.git.remove_worktree(
                Path::new(&member.source_repo_path),
                &m_path,
                force,
                member.branch.as_deref(),
            )?;
        } else if std::fs::symlink_metadata(&m_path).is_ok() {
            remove_link_or_dir(&m_path)?;
        }

        Ok(self.storage.delete_workspace_member(&member.id)?)
    }

    pub fn update_workspace(
        &self,
        params: UpdateWorkspaceParams,
    ) -> Result<WorkspaceRecord, WorkspaceError> {
        let patch = WorkspaceMetadataPatch {
            display_name: params.display_name.map(|dn| {
                let trimmed = dn.trim().to_owned();
                if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed)
                }
            }),
            display_name_pinned: params.display_name_pinned,
            emoji: params.emoji.map(|e| {
                let trimmed = e.trim().to_owned();
                if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed)
                }
            }),
            is_pinned: params.is_pinned,
            sort_order: params.sort_order,
            expected_updated_at_ms: params.expected_updated_at_ms,
        };
        self.storage
            .update_workspace_metadata(&params.id, patch, now_ms())
            .map_err(|err| match err {
                StorageError::NotFound(id) => WorkspaceError::WorkspaceNotFound(id),
                other => WorkspaceError::Storage(other),
            })
    }

    pub fn set_sleeping(
        &self,
        workspace_id: &str,
        sleeping: bool,
    ) -> Result<WorkspaceRecord, WorkspaceError> {
        self.storage
            .update_workspace_sleeping(workspace_id, sleeping, now_ms())
            .map_err(|err| match err {
                StorageError::NotFound(id) => WorkspaceError::WorkspaceNotFound(id),
                other => WorkspaceError::Storage(other),
            })
    }

    pub fn archive_workspace(&self, workspace_id: &str) -> Result<WorkspaceRecord, WorkspaceError> {
        self.archive_workspace_with_options(workspace_id, false)
    }

    pub fn archive_workspace_with_options(
        &self,
        workspace_id: &str,
        allow_hooks: bool,
    ) -> Result<WorkspaceRecord, WorkspaceError> {
        let ws = self
            .storage
            .get_workspace(workspace_id)?
            .ok_or_else(|| WorkspaceError::WorkspaceNotFound(workspace_id.to_owned()))?;
        let project = self.storage.get_project(&ws.project_id)?;

        if project
            .as_ref()
            .is_some_and(|proj| proj.root_path == ws.path)
        {
            return Err(WorkspaceError::CannotModifyRootWorkspace(ws.name));
        }

        if allow_hooks && let Some(proj) = project.as_ref() {
            let repo_root = PathBuf::from(&proj.root_path);
            let cfg = load_harpia_yaml(&repo_root);
            if let Some(archive_cmd) = cfg.archive.as_deref() {
                self.policy.enforce_hooks_allowed()?;
                run_workspace_hook(
                    "archive",
                    archive_cmd,
                    Path::new(&ws.path),
                    &repo_root,
                    ws.branch.as_deref(),
                )?;
            }
        }

        let now = now_ms();
        let archived =
            self.storage
                .update_workspace_archived(workspace_id, true, Some(now), now)?;

        let overflow = self.storage.list_archived_overflow(self.retention_limit)?;
        if !overflow.is_empty()
            && self
                .cleanup_running
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
        {
            let _reset = CleanupGuard(&self.cleanup_running);
            let all_active_paths: Vec<PathBuf> = self
                .storage
                .list_workspaces(false)?
                .into_iter()
                .map(|w| PathBuf::from(&w.path))
                .collect();
            for evicted in overflow {
                let ev_path = PathBuf::from(&evicted.path);
                let protects_nested = all_active_paths
                    .iter()
                    .any(|child| child != &ev_path && child.starts_with(&ev_path));
                if protects_nested || self.is_workspace_held(&evicted.id).unwrap_or(true) {
                    continue;
                }
                let _ = self.delete_workspace_permanent(&evicted.id, true);
            }
        }

        Ok(archived)
    }

    pub fn restore_workspace(&self, workspace_id: &str) -> Result<WorkspaceRecord, WorkspaceError> {
        self.storage
            .update_workspace_archived(workspace_id, false, None, now_ms())
            .map_err(|err| match err {
                StorageError::NotFound(id) => WorkspaceError::WorkspaceNotFound(id),
                other => WorkspaceError::Storage(other),
            })
    }

    pub fn delete_workspace_permanent(
        &self,
        workspace_id: &str,
        force: bool,
    ) -> Result<bool, WorkspaceError> {
        let ws = self
            .storage
            .get_workspace(workspace_id)?
            .ok_or_else(|| WorkspaceError::WorkspaceNotFound(workspace_id.to_owned()))?;
        let project = self.storage.get_project(&ws.project_id)?;

        if project
            .as_ref()
            .is_some_and(|proj| proj.root_path == ws.path)
        {
            return Err(WorkspaceError::CannotModifyRootWorkspace(ws.name));
        }

        let ws_path = PathBuf::from(&ws.path);
        match ws.kind {
            WorkspaceKind::Worktree => {
                if !force && ws_path.exists() && self.git.status(&ws_path)?.dirty {
                    return Err(WorkspaceError::DirtyWorkspace(ws.name));
                }
                if let Some(proj) = project {
                    self.git.remove_worktree(
                        Path::new(&proj.root_path),
                        &ws_path,
                        force,
                        ws.branch.as_deref(),
                    )?;
                } else if ws_path.exists() {
                    self.trash_and_remove_dir(Some(&ws.id), &ws_path)?;
                }
            }
            WorkspaceKind::TaskFolder => {
                let members = self.storage.list_workspace_members(&ws.id)?;
                // Pre-check ALL members for dirty state before mutating/detaching any member.
                if !force {
                    for member in &members {
                        let m_path = Path::new(&member.member_path);
                        if member.link_kind == "worktree"
                            && m_path.exists()
                            && self.git.status(m_path)?.dirty
                        {
                            return Err(WorkspaceError::DirtyWorkspace(member.member_name.clone()));
                        }
                    }
                }
                for member in members {
                    let _ = self.detach_workspace_member(DetachMemberParams {
                        workspace_id: ws.id.clone(),
                        member_id: member.id,
                        force: Some(force),
                    })?;
                }
                if ws_path.exists() {
                    self.trash_and_remove_dir(Some(&ws.id), &ws_path)?;
                }
            }
            WorkspaceKind::Folder => {
                if ws_path.exists() {
                    self.trash_and_remove_dir(Some(&ws.id), &ws_path)?;
                }
            }
        }

        let _ = self.storage.retire_name(&ws.name);
        Ok(self.storage.delete_workspace_row(workspace_id)?)
    }

    fn is_inside_managed_workspaces_root(&self, target: &Path) -> bool {
        let managed_root = self.instance_dir.join("workspaces");
        let Ok(root_meta) = std::fs::symlink_metadata(&managed_root) else {
            return false;
        };
        if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
            return false;
        }
        let Ok(canon_root) = std::fs::canonicalize(&managed_root) else {
            return false;
        };
        let Ok(target_meta) = std::fs::symlink_metadata(target) else {
            return false;
        };
        if target_meta.file_type().is_symlink() {
            return false;
        }
        let Ok(canon_target) = std::fs::canonicalize(target) else {
            return false;
        };
        canon_target != canon_root && canon_target.starts_with(&canon_root)
    }

    pub fn purge_deleted_workspace(&self, workspace_id: &str) -> Result<bool, WorkspaceError> {
        let ws = self
            .storage
            .get_workspace(workspace_id)?
            .ok_or_else(|| WorkspaceError::WorkspaceNotFound(workspace_id.to_owned()))?;
        if !ws.is_archived {
            return Err(WorkspaceError::NotDeletedWorkspace(ws.id));
        }
        let project = self.storage.get_project(&ws.project_id)?;
        if project
            .as_ref()
            .is_some_and(|proj| proj.root_path == ws.path)
        {
            return Err(WorkspaceError::CannotModifyRootWorkspace(ws.name));
        }

        let ws_path = PathBuf::from(&ws.path);
        let active_paths: Vec<PathBuf> = self
            .storage
            .list_workspaces(false)?
            .into_iter()
            .map(|w| PathBuf::from(&w.path))
            .collect();
        let protects_nested = active_paths
            .iter()
            .any(|child| child != &ws_path && child.starts_with(&ws_path));

        if !protects_nested && self.is_inside_managed_workspaces_root(&ws_path) {
            match ws.kind {
                WorkspaceKind::Worktree => {
                    let removed_via_git = project.as_ref().is_some_and(|proj| {
                        self.git
                            .remove_worktree(
                                Path::new(&proj.root_path),
                                &ws_path,
                                true,
                                ws.branch.as_deref(),
                            )
                            .is_ok()
                    });
                    if !removed_via_git && self.is_inside_managed_workspaces_root(&ws_path) {
                        self.trash_and_remove_dir(Some(&ws.id), &ws_path)?;
                    }
                }
                WorkspaceKind::TaskFolder => {
                    let members = self.storage.list_workspace_members(&ws.id)?;
                    for member in members {
                        let _ = self.detach_workspace_member(DetachMemberParams {
                            workspace_id: ws.id.clone(),
                            member_id: member.id.clone(),
                            force: Some(true),
                        });
                        let _ = self.storage.delete_workspace_member(&member.id);
                    }
                    if self.is_inside_managed_workspaces_root(&ws_path) {
                        self.trash_and_remove_dir(Some(&ws.id), &ws_path)?;
                    }
                }
                WorkspaceKind::Folder => {
                    self.trash_and_remove_dir(Some(&ws.id), &ws_path)?;
                }
            }
        }

        let _ = self.storage.retire_name(&ws.name);
        Ok(self.storage.delete_archived_workspace_row(workspace_id)?)
    }

    pub fn purge_all_deleted_workspaces(&self) -> Result<usize, WorkspaceError> {
        let mut deleted = self.storage.list_deleted_workspaces()?;
        deleted.sort_by_key(|ws| std::cmp::Reverse(Path::new(&ws.path).components().count()));
        let mut purged = 0usize;
        for ws in deleted {
            if matches!(self.purge_deleted_workspace(&ws.id), Ok(true)) {
                purged = purged.saturating_add(1);
            }
        }
        Ok(purged)
    }

    pub fn prune_deleted_workspaces_to_limit(
        &self,
        max_keep: usize,
    ) -> Result<usize, WorkspaceError> {
        let keep = clamp_deleted_retention(max_keep);
        let mut overflow = self.storage.list_deleted_workspaces_oldest_beyond(keep)?;
        overflow.sort_by_key(|ws| std::cmp::Reverse(Path::new(&ws.path).components().count()));
        let mut pruned = 0usize;
        for ws in overflow {
            if self.is_workspace_held(&ws.id).unwrap_or(true) {
                continue;
            }
            if matches!(self.purge_deleted_workspace(&ws.id), Ok(true)) {
                pruned = pruned.saturating_add(1);
            }
        }
        Ok(pruned)
    }

    /// Crash-safe same-volume trash rename with `dev:ino` identity pinning against TOCTOU.
    pub fn trash_and_remove_dir(
        &self,
        workspace_id: Option<&str>,
        target: &Path,
    ) -> Result<(), WorkspaceError> {
        if std::fs::symlink_metadata(target).is_err() {
            return Ok(());
        }
        let parent = target
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(&self.instance_dir);
        let trash_path = parent.join(format!(".harpia-trash-{}", uuid::Uuid::new_v4().simple()));
        let dev_ino = path_dev_ino(target);

        rename_with_retry(target, &trash_path, 4)?;
        let pending = PendingRemovalRow {
            id: uuid::Uuid::new_v4().to_string(),
            workspace_id: workspace_id.map(ToOwned::to_owned),
            original_path: target.to_string_lossy().into_owned(),
            trash_path: trash_path.to_string_lossy().into_owned(),
            dev_ino: dev_ino.clone(),
            created_at_ms: now_ms(),
        };
        self.storage.insert_pending_removal(&pending)?;
        self.finish_pending_removal(&pending)?;
        Ok(())
    }

    /// Resumes any interrupted crash-safe trash removals persisted in SQLite.
    pub fn resume_pending_removals(&self) -> Result<usize, WorkspaceError> {
        let pending = self.storage.list_pending_removals()?;
        let mut completed = 0usize;
        for row in pending {
            if self.finish_pending_removal(&row).is_ok() {
                completed += 1;
            }
        }
        Ok(completed)
    }

    fn finish_pending_removal(&self, row: &PendingRemovalRow) -> Result<(), WorkspaceError> {
        let trash = PathBuf::from(&row.trash_path);
        if std::fs::symlink_metadata(&trash).is_ok() {
            // Verify dev:ino identity pinning before deleting (prevents TOCTOU substitution).
            if let Some(expected_id) = &row.dev_ino
                && let Some(actual_id) = path_dev_ino(&trash)
                && actual_id != *expected_id
            {
                let _ = self.storage.delete_pending_removal(&row.id);
                return Ok(());
            }
            remove_link_or_dir(&trash)?;
        }
        let _ = self.storage.delete_pending_removal(&row.id);
        Ok(())
    }

    fn is_workspace_held(&self, workspace_id: &str) -> Result<bool, WorkspaceError> {
        let providers = self
            .hold_providers
            .lock()
            .map_err(|_| WorkspaceError::HoldLockPoisoned)?
            .clone();
        for p in &providers {
            match p.hold_reason(workspace_id) {
                Ok(None) => {}
                Ok(Some(_)) | Err(_) => return Ok(true),
            }
        }
        Ok(false)
    }

    /// Single-flight Workspace Cleanup engine with nested-first removal and fail-closed
    /// `SafetyHoldProvider` checks.
    pub fn run_cleanup(&self, params: CleanupRunParams) -> Result<CleanupReport, WorkspaceError> {
        if self
            .cleanup_running
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err(WorkspaceError::CleanupInProgress);
        }
        let _reset = CleanupGuard(&self.cleanup_running);

        let dry_run = params.dry_run.unwrap_or(false);
        let cutoff_ms = params.max_age_days.map(|days| {
            let age_ms = u64::from(days).saturating_mul(86_400_000);
            now_ms().saturating_sub(age_ms)
        });

        let all_workspaces = self.storage.list_workspaces(true)?;
        let active_paths: Vec<PathBuf> = all_workspaces
            .iter()
            .filter(|w| !w.is_archived)
            .map(|w| PathBuf::from(&w.path))
            .collect();

        let mut candidates: Vec<WorkspaceRecord> = all_workspaces
            .into_iter()
            .filter(|w| w.is_archived)
            .collect();
        if let Some(cutoff) = cutoff_ms {
            candidates.retain(|ws| ws.deleted_at_ms.unwrap_or(u64::MAX) <= cutoff);
        }

        // Nested-first ordering: deepest paths removed before parents.
        candidates.sort_by_key(|ws| std::cmp::Reverse(Path::new(&ws.path).components().count()));

        let mut removed_ids = Vec::new();
        let mut held_ids = Vec::new();
        let mut held_paths: Vec<PathBuf> = Vec::new();
        let mut reclaimed_bytes = 0u64;

        for ws in candidates {
            // Re-verify still archived (guard against concurrent restore) and never touch root workspaces.
            let fresh = self.storage.get_workspace(&ws.id)?;
            if !fresh.as_ref().is_some_and(|w| w.is_archived) {
                held_paths.push(PathBuf::from(&ws.path));
                continue;
            }
            let is_root = self
                .storage
                .get_project(&ws.project_id)?
                .is_some_and(|p| p.root_path == ws.path);
            if is_root {
                held_ids.push(ws.id);
                continue;
            }

            let ws_path = PathBuf::from(&ws.path);
            let protects_nested = active_paths
                .iter()
                .chain(held_paths.iter())
                .any(|child| child != &ws_path && child.starts_with(&ws_path));

            if protects_nested || self.is_workspace_held(&ws.id)? {
                held_ids.push(ws.id);
                held_paths.push(ws_path);
                continue;
            }

            let size = dir_size_bytes(&ws_path);
            let removed = dry_run || self.delete_workspace_permanent(&ws.id, true).is_ok();
            if removed {
                reclaimed_bytes = reclaimed_bytes.saturating_add(size);
                removed_ids.push(ws.id);
            } else {
                held_ids.push(ws.id);
                held_paths.push(ws_path);
            }
        }

        Ok(CleanupReport {
            dry_run,
            removed_ids,
            held_ids,
            reclaimed_bytes,
        })
    }

    pub fn search_workspace(&self, params: SearchParams) -> Result<SearchResult, WorkspaceError> {
        let ws = self
            .storage
            .get_workspace(&params.workspace_id)?
            .ok_or_else(|| WorkspaceError::WorkspaceNotFound(params.workspace_id.clone()))?;
        let root = PathBuf::from(&ws.path);
        if !root.is_dir() {
            return Err(WorkspaceError::InvalidPath(ws.path));
        }
        let extra_allowed_roots: Vec<PathBuf> = if ws.kind == WorkspaceKind::TaskFolder {
            self.storage
                .list_workspace_members(&ws.id)?
                .into_iter()
                .map(|m| PathBuf::from(m.source_repo_path))
                .collect()
        } else {
            Vec::new()
        };
        let opts = SearchOptions {
            case_sensitive: params.case_sensitive.unwrap_or(false),
            regex: params.regex.unwrap_or(false),
            max_results: params
                .max_results
                .map_or(200, |v| usize::try_from(v).unwrap_or(200)),
            timeout: Duration::from_millis(params.timeout_ms.unwrap_or(5_000).clamp(100, 30_000)),
            extra_allowed_roots,
        };
        Ok(ripgrep_search(&root, &params.query, opts)?)
    }

    pub fn workspace_git_status(
        &self,
        workspace_id: &str,
    ) -> Result<GitStatusSummary, WorkspaceError> {
        let ws = self
            .storage
            .get_workspace(workspace_id)?
            .ok_or_else(|| WorkspaceError::WorkspaceNotFound(workspace_id.to_owned()))?;
        if ws.kind != WorkspaceKind::Worktree {
            return Err(WorkspaceError::NotAWorktree(ws.name));
        }
        Ok(self.git.status(Path::new(&ws.path))?)
    }

    pub fn space_analysis(&self) -> Result<WorkspaceSpaceReport, WorkspaceError> {
        let all = self.storage.list_workspaces(true)?;
        let mut total_bytes: u64 = 0;
        let mut reclaimable_bytes: u64 = 0;
        let mut items = Vec::with_capacity(all.len());

        for ws in all {
            let size = dir_size_bytes(Path::new(&ws.path));
            total_bytes = total_bytes.saturating_add(size);
            if ws.is_archived {
                reclaimable_bytes = reclaimable_bytes.saturating_add(size);
            }
            items.push(WorkspaceSpaceItem {
                workspace_id: ws.id,
                name: ws.display_name.unwrap_or(ws.name),
                path: ws.path,
                is_archived: ws.is_archived,
                size_bytes: size,
            });
        }

        items.sort_by_key(|item| std::cmp::Reverse(item.size_bytes));
        Ok(WorkspaceSpaceReport {
            total_bytes,
            reclaimable_bytes,
            items,
        })
    }
}

struct CleanupGuard<'a>(&'a AtomicBool);

impl Drop for CleanupGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

fn link_member_dir(src: &Path, dst: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(src, dst)
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_dir(src, dst)
    }
}

fn remove_link_or_dir(path: &Path) -> std::io::Result<()> {
    let meta = std::fs::symlink_metadata(path)?;
    if meta.file_type().is_symlink() || meta.is_file() {
        std::fs::remove_file(path)
    } else {
        std::fs::remove_dir_all(path)
    }
}

fn sanitize_slug(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut last_dash = false;
    for ch in input.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "ws".to_owned()
    } else {
        trimmed.chars().take(40).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct StaticHold(String);
    impl SafetyHoldProvider for StaticHold {
        fn hold_reason(&self, workspace_id: &str) -> Result<Option<String>, String> {
            if workspace_id == self.0 {
                Ok(Some("active session".to_owned()))
            } else {
                Ok(None)
            }
        }
    }

    fn init_git_repo(dir: &Path) {
        let _ = std::fs::create_dir_all(dir);
        let _ = Command::new("git")
            .current_dir(dir)
            .args(["init", "-b", "main"])
            .output();
        let _ = Command::new("git")
            .current_dir(dir)
            .args(["config", "user.email", "t@getharpia.dev"])
            .output();
        let _ = Command::new("git")
            .current_dir(dir)
            .args(["config", "user.name", "Harpia"])
            .output();
        let _ = std::fs::write(dir.join("README.md"), "# repo\n");
        let _ = Command::new("git")
            .current_dir(dir)
            .args(["add", "."])
            .output();
        let _ = Command::new("git")
            .current_dir(dir)
            .args(["commit", "-m", "init"])
            .output();
    }

    #[test]
    fn workspace_lifecycle_archive_restore_root_guard_and_cleanup_holds() {
        let base = std::env::temp_dir().join(format!("harpia-wm-{}", uuid::Uuid::new_v4()));
        let instance_dir = base.join("instance");
        let repo = base.join("repo");
        init_git_repo(&repo);

        let store = ProfileStorage::open(&instance_dir);
        assert!(store.is_ok());
        let Ok(store) = store else { return };
        let wm = WorkspaceManager::try_new(Arc::new(store), instance_dir.clone());
        assert!(wm.is_ok());
        let Ok(wm) = wm else { return };
        let wm = wm.with_retention(10);

        let proj = wm.add_project(AddProjectParams {
            root_path: repo.to_string_lossy().into_owned(),
            name: Some("harpia-demo".to_owned()),
            icon: Some("code".to_owned()),
            group_name: Some("Platform".to_owned()),
        });
        assert!(proj.is_ok());
        let Ok(proj) = proj else { return };

        let all_ws = wm.list_workspaces(false);
        assert!(all_ws.is_ok());
        let root_ws_id = all_ws
            .ok()
            .and_then(|v| v.into_iter().next())
            .map(|w| w.id)
            .unwrap_or_default();
        assert!(matches!(
            wm.archive_workspace(&root_ws_id),
            Err(WorkspaceError::CannotModifyRootWorkspace(_))
        ));

        let ws1 = wm.create_workspace(CreateWorkspaceParams {
            project_id: proj.id.clone(),
            name: "feat-alpha".to_owned(),
            branch: Some("feat/alpha".to_owned()),
            base_ref: Some("main".to_owned()),
            parent_workspace_id: None,
            emoji: None,
            sparse_paths: None,
            allow_hooks: None,
        });
        assert!(ws1.is_ok());
        let Ok(ws1) = ws1 else { return };

        let ws2 = wm.create_workspace(CreateWorkspaceParams {
            project_id: proj.id.clone(),
            name: "feat-beta".to_owned(),
            branch: Some("feat/beta".to_owned()),
            base_ref: Some("main".to_owned()),
            parent_workspace_id: Some(ws1.id.clone()),
            emoji: None,
            sparse_paths: None,
            allow_hooks: None,
        });
        assert!(ws2.is_ok());
        let Ok(ws2) = ws2 else { return };

        assert!(wm.archive_workspace(&ws1.id).is_ok());
        assert!(wm.archive_workspace(&ws2.id).is_ok());

        // Hold ws1 via fail-closed SafetyHoldProvider; cleanup must remove ws2 and keep ws1.
        wm.register_safety_hold_provider(Arc::new(StaticHold(ws1.id.clone())));
        let report = wm.run_cleanup(CleanupRunParams {
            dry_run: Some(false),
            max_age_days: None,
        });
        assert!(report.is_ok());
        if let Ok(r) = report {
            assert_eq!(r.removed_ids, vec![ws2.id.clone()]);
            assert_eq!(r.held_ids, vec![ws1.id.clone()]);
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn folder_to_git_upgrade_and_multi_repo_taskfolder_with_atomic_rollback() {
        let base = std::env::temp_dir().join(format!("harpia-multi-{}", uuid::Uuid::new_v4()));
        let instance_dir = base.join("instance");
        let folder_proj_dir = base.join("plain-folder");
        let repo_a = base.join("repo-a");
        let repo_b = base.join("repo-b");
        let _ = std::fs::create_dir_all(&folder_proj_dir);
        init_git_repo(&repo_a);
        init_git_repo(&repo_b);

        let store = ProfileStorage::open(&instance_dir);
        assert!(store.is_ok());
        let Ok(store) = store else { return };
        let wm = WorkspaceManager::try_new(Arc::new(store), instance_dir.clone());
        assert!(wm.is_ok());
        let Ok(wm) = wm else { return };

        let proj = wm.add_project(AddProjectParams {
            root_path: folder_proj_dir.to_string_lossy().into_owned(),
            name: None,
            icon: None,
            group_name: None,
        });
        assert!(proj.is_ok());
        let Ok(proj) = proj else { return };
        assert_eq!(proj.kind, ProjectKind::Folder);

        // Newly added project Root workspaces must start unpinned (matching Orca UX).
        let initial_workspaces = wm.list_workspaces(true);
        assert!(initial_workspaces.is_ok());
        if let Ok(rows) = initial_workspaces {
            let root = rows
                .iter()
                .find(|w| w.project_id == proj.id && w.display_name.as_deref() == Some("Root"));
            assert!(root.is_some());
            assert!(root.is_some_and(|w| !w.is_pinned));
        }

        // Live folder -> git upgrade preserves project & root workspace IDs
        init_git_repo(&folder_proj_dir);
        let upgraded = wm.upgrade_folder_project_to_git(&proj.id);
        assert!(upgraded.is_ok());
        if let Ok(up) = upgraded {
            assert_eq!(up.id, proj.id);
            assert_eq!(up.kind, ProjectKind::Git);
        }

        // Atomic rollback when second member path is invalid
        let bad_multi = wm.create_multi_workspace(CreateMultiWorkspaceParams {
            project_id: proj.id.clone(),
            name: "bad-task".to_owned(),
            member_repo_paths: vec![
                repo_a.to_string_lossy().into_owned(),
                base.join("nonexistent-repo").to_string_lossy().into_owned(),
            ],
            branch: Some("feat/rollback-test".to_owned()),
            base_ref: Some("main".to_owned()),
            emoji: None,
            use_symlinks: Some(false),
        });
        assert!(bad_multi.is_err());

        // Valid multi-repo TaskFolder workspace succeeds and lists members
        let ok_multi = wm.create_multi_workspace(CreateMultiWorkspaceParams {
            project_id: proj.id.clone(),
            name: "good-task".to_owned(),
            member_repo_paths: vec![
                repo_a.to_string_lossy().into_owned(),
                repo_b.to_string_lossy().into_owned(),
            ],
            branch: Some("feat/multi".to_owned()),
            base_ref: Some("main".to_owned()),
            emoji: None,
            use_symlinks: Some(false),
        });
        assert!(ok_multi.is_ok());
        if let Ok((ws, members)) = ok_multi {
            assert_eq!(ws.kind, WorkspaceKind::TaskFolder);
            assert_eq!(members.len(), 2);
            // Search inside TaskFolder finds README.md across members
            let search = wm.search_workspace(SearchParams {
                workspace_id: ws.id.clone(),
                query: "# repo".to_owned(),
                case_sensitive: Some(false),
                regex: Some(false),
                max_results: Some(10),
                timeout_ms: Some(3000),
            });
            assert!(search.is_ok_and(|s| s.matches.len() >= 2));
            assert!(wm.delete_workspace_permanent(&ws.id, true).is_ok_and(|d| d));
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    struct FailingHold;
    impl SafetyHoldProvider for FailingHold {
        fn hold_reason(&self, _workspace_id: &str) -> Result<Option<String>, String> {
            Err("provider unavailable".to_owned())
        }
    }

    #[test]
    fn fail_closed_hold_error_policy_hook_denial_and_atomic_taskfolder_dirty_check() {
        let base = std::env::temp_dir().join(format!("harpia-fc-{}", uuid::Uuid::new_v4()));
        let instance_dir = base.join("instance");
        let repo_a = base.join("repo-a");
        let repo_b = base.join("repo-b");
        init_git_repo(&repo_a);
        init_git_repo(&repo_b);
        let _ = std::fs::write(repo_a.join("harpia.yaml"), "setup: \"echo hi\"\n");

        let store = ProfileStorage::open(&instance_dir);
        assert!(store.is_ok());
        let Ok(store) = store else { return };
        let restrictive = LoadedPolicy {
            source_path: None,
            sha256: None,
            policy: crate::policy::ManagedPolicy {
                allow_workspace_hooks: false,
                allow_remote_hosts: true,
                allowed_project_roots: None,
                max_deleted_retention: Some(2),
                policy_version: Some("1".to_owned()),
            },
        };
        let wm = WorkspaceManager::with_policy(Arc::new(store), instance_dir.clone(), restrictive)
            .with_retention(99);
        // Policy cap must clamp retention_limit to 2
        assert_eq!(wm.retention_limit, 2);

        let proj = wm.add_project(AddProjectParams {
            root_path: repo_a.to_string_lossy().into_owned(),
            name: None,
            icon: None,
            group_name: None,
        });
        assert!(proj.is_ok());
        let Ok(proj) = proj else { return };

        // Hook denied by managed policy BEFORE worktree/branch creation
        let hook_denied = wm.create_workspace(CreateWorkspaceParams {
            project_id: proj.id.clone(),
            name: "denied-hook".to_owned(),
            branch: Some("feat/denied".to_owned()),
            base_ref: Some("main".to_owned()),
            parent_workspace_id: None,
            emoji: None,
            sparse_paths: None,
            allow_hooks: Some(true),
        });
        assert!(matches!(hook_denied, Err(WorkspaceError::Policy(_))));

        // Multi-repo TaskFolder: dirtying member 2 must NOT partially delete member 1 on non-force delete
        let multi = wm.create_multi_workspace(CreateMultiWorkspaceParams {
            project_id: proj.id.clone(),
            name: "atomic-check".to_owned(),
            member_repo_paths: vec![
                repo_a.to_string_lossy().into_owned(),
                repo_b.to_string_lossy().into_owned(),
            ],
            branch: Some("feat/atomic".to_owned()),
            base_ref: Some("main".to_owned()),
            emoji: None,
            use_symlinks: Some(false),
        });
        assert!(multi.is_ok());
        if let Ok((ws, members)) = multi {
            let _ = std::fs::write(Path::new(&members[1].member_path).join("dirty.txt"), "x");
            assert!(matches!(
                wm.delete_workspace_permanent(&ws.id, false),
                Err(WorkspaceError::DirtyWorkspace(_))
            ));
            // Member 1 MUST still exist intact!
            assert!(Path::new(&members[0].member_path).is_dir());

            // Archive and attach a failing hold provider -> cleanup must fail closed (hold ws)
            assert!(wm.archive_workspace(&ws.id).is_ok());
            wm.register_safety_hold_provider(Arc::new(FailingHold));
            let rep = wm.run_cleanup(CleanupRunParams {
                dry_run: Some(false),
                max_age_days: None,
            });
            assert!(rep.is_ok_and(|r| r.removed_ids.is_empty() && r.held_ids.contains(&ws.id)));
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn multi_repo_disk_lifecycle_and_nested_removal_preview() {
        let base = std::env::temp_dir().join(format!("harpia-mr-disk-{}", uuid::Uuid::new_v4()));
        let instance_dir = base.join("instance");
        let parent_dir = base.join("multi-ws");
        let repo_a = base.join("repo-a");
        let repo_b = base.join("repo-b");
        let non_git_dir = base.join("plain-dir");
        init_git_repo(&repo_a);
        init_git_repo(&repo_b);
        let _ = std::fs::create_dir_all(&non_git_dir);

        let store = ProfileStorage::open(&instance_dir);
        assert!(store.is_ok());
        let Ok(store) = store else { return };
        let wm = WorkspaceManager::try_new(Arc::new(store), instance_dir.clone());
        assert!(wm.is_ok());
        let Ok(wm) = wm else { return };

        // Non-git directory must fail explicitly instead of silently falling back to the raw source dir.
        let non_git_res = wm.add_repo_worktree_to_multi_repo(
            &parent_dir,
            &non_git_dir,
            Some("feat/non-git"),
            Some("main"),
        );
        assert!(matches!(non_git_res, Err(WorkspaceError::NotAWorktree(_))));

        // Real coordinated git worktrees created inside parent_dir.
        let wt_a = wm.add_repo_worktree_to_multi_repo(
            &parent_dir,
            &repo_a,
            Some("feat/coordinated"),
            Some("main"),
        );
        assert!(wt_a.is_ok());
        let Ok(wt_a) = wt_a else { return };
        assert_eq!(wt_a.branch, "feat/coordinated");
        assert!(Path::new(&wt_a.checkout_path).is_dir());
        assert!(Path::new(&wt_a.checkout_path).join(".git").is_file());

        let wt_b = wm.add_repo_worktree_to_multi_repo(
            &parent_dir,
            &repo_b,
            Some("feat/coordinated"),
            Some("main"),
        );
        assert!(wt_b.is_ok());
        let Ok(wt_b) = wt_b else { return };
        assert!(Path::new(&wt_b.checkout_path).is_dir());

        // preview_nested_removal finds both nested worktrees inside parent_dir.
        let preview = wm.preview_nested_removal(&parent_dir);
        assert!(preview.is_ok());
        if let Ok(p) = preview {
            assert!(p.has_nested);
            assert_eq!(p.nested_worktrees.len(), 2);
            assert!(p.nested_worktrees.iter().all(|e| e.is_worktree));
        }

        // Refuses to remove source repo root itself.
        let root_refusal = wm.remove_repo_worktree_from_multi_repo(&repo_a, &repo_a, true);
        assert!(matches!(
            root_refusal,
            Err(WorkspaceError::CannotModifyRootWorkspace(_))
        ));

        // Dirty worktree refuses non-force delete_multi_repo_workspace atomically.
        let _ = std::fs::write(
            Path::new(&wt_b.checkout_path).join("uncommitted.txt"),
            "dirty",
        );
        let refs = vec![
            MultiRepoMemberWorktreeRef {
                repo_path: wt_a.repo_path.clone(),
                checkout_path: wt_a.checkout_path.clone(),
                branch: Some(wt_a.branch.clone()),
                force: Some(false),
            },
            MultiRepoMemberWorktreeRef {
                repo_path: wt_b.repo_path.clone(),
                checkout_path: wt_b.checkout_path.clone(),
                branch: Some(wt_b.branch.clone()),
                force: Some(false),
            },
        ];
        let dirty_err = wm.delete_multi_repo_workspace("multi-1", &refs, false);
        assert!(matches!(dirty_err, Err(WorkspaceError::DirtyWorkspace(_))));
        assert!(Path::new(&wt_a.checkout_path).is_dir());

        // Forced permanent delete removes both worktrees cleanly.
        let forced_refs: Vec<MultiRepoMemberWorktreeRef> = refs
            .into_iter()
            .map(|mut r| {
                r.force = Some(true);
                r
            })
            .collect();
        let deleted = wm.delete_multi_repo_workspace("multi-1", &forced_refs, false);
        assert!(deleted.is_ok());
        if let Ok(res) = deleted {
            assert!(!res.soft_deleted);
            assert_eq!(res.removed_paths.len(), 2);
            assert!(res.failed_members.is_empty());
        }
        assert!(!Path::new(&wt_a.checkout_path).exists());
        assert!(!Path::new(&wt_b.checkout_path).exists());

        // After cleanup, preview_nested_removal reports has_nested = false.
        let clean_preview = wm.preview_nested_removal(&parent_dir);
        assert!(clean_preview.is_ok_and(|p| !p.has_nested && p.nested_worktrees.is_empty()));

        let _ = std::fs::remove_dir_all(&base);
    }
}
