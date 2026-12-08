use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use harpia_protocol::{
    AddProjectParams, CreateWorkspaceParams, GitStatusSummary, ProjectKind, ProjectRecord,
    UpdateWorkspaceParams, WorkspaceKind, WorkspaceRecord, WorkspaceSpaceItem,
    WorkspaceSpaceReport,
};
use serde::Deserialize;
use thiserror::Error;

use crate::fs_guard::dir_size_bytes;
use crate::git::{GitEngine, GitError};
use crate::storage::{
    DEFAULT_DELETED_RETENTION, ProfileStorage, StorageError, WorkspaceMetadataPatch, now_ms,
};

#[derive(Debug, Error)]
pub enum WorkspaceError {
    #[error("storage error: {0}")]
    Storage(#[from] StorageError),
    #[error("git error: {0}")]
    Git(#[from] GitError),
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
    #[error("cannot archive or delete the project root workspace '{0}'")]
    CannotModifyRootWorkspace(String),
    #[error(
        "workspace '{0}' has uncommitted changes; retry with force enabled to delete permanently"
    )]
    DirtyWorkspace(String),
    #[error("workspace hook '{hook}' failed: {detail}")]
    HookFailed { hook: String, detail: String },
}

#[derive(Debug, Default, Deserialize)]
struct HarpiaYamlConfig {
    setup: Option<String>,
    archive: Option<String>,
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
        .stderr(Stdio::piped())
        .env("HARPIA_WORKSPACE_PATH", workspace_path)
        .env("HARPIA_REPO_PATH", repo_root);
    if let Some(b) = branch {
        cmd.env("HARPIA_BRANCH", b);
    }

    let mut child = cmd.spawn().map_err(|err| WorkspaceError::HookFailed {
        hook: hook_name.to_owned(),
        detail: err.to_string(),
    })?;

    // Drain stdout and stderr concurrently so hooks emitting >64 KiB never deadlock on OS pipe buffers.
    let stdout_handle = child.stdout.take().map(|mut out| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = std::io::Read::read_to_end(&mut out, &mut buf);
            buf
        })
    });
    let stderr_handle = child.stderr.take().map(|mut err| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = std::io::Read::read_to_end(&mut err, &mut buf);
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
                        detail: format!("timed out after {}s", HOOK_TIMEOUT.as_secs()),
                    });
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(err) => {
                let _ = child.kill();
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
        let stderr = String::from_utf8_lossy(&stderr_bytes);
        let stdout = String::from_utf8_lossy(&stdout_bytes);
        let combined = format!("{stderr}\n{stdout}");
        let detail: String = combined.trim().chars().take(512).collect();
        return Err(WorkspaceError::HookFailed {
            hook: hook_name.to_owned(),
            detail,
        });
    }
    Ok(())
}

fn sanitize_slug(raw: &str) -> String {
    let slug: String = raw
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let trimmed = slug.trim_matches('-');
    if trimmed.is_empty() {
        "workspace".to_owned()
    } else {
        trimmed.chars().take(36).collect()
    }
}

pub struct WorkspaceManager {
    storage: Arc<ProfileStorage>,
    git: GitEngine,
    instance_dir: PathBuf,
}

impl WorkspaceManager {
    pub fn new(storage: Arc<ProfileStorage>, instance_dir: PathBuf) -> Self {
        Self {
            storage,
            git: GitEngine::new(),
            instance_dir,
        }
    }

    pub fn list_projects(&self) -> Result<Vec<ProjectRecord>, WorkspaceError> {
        Ok(self.storage.list_projects()?)
    }

    pub fn add_project(&self, params: AddProjectParams) -> Result<ProjectRecord, WorkspaceError> {
        let raw_path = PathBuf::from(params.root_path.trim());
        if !raw_path.is_dir() {
            return Err(WorkspaceError::InvalidPath(params.root_path));
        }
        let canonical = std::fs::canonicalize(&raw_path)
            .map_err(|_| WorkspaceError::InvalidPath(params.root_path.clone()))?;

        let detected_git_root = self.git.detect_repo_root(&canonical);
        let (kind, resolved_root) = match detected_git_root {
            Some(git_root) => (
                ProjectKind::Git,
                std::fs::canonicalize(&git_root).unwrap_or(git_root),
            ),
            None => (ProjectKind::Folder, canonical),
        };

        let root_str = resolved_root.display().to_string();
        if let Some(existing) = self.storage.get_project_by_root(&root_str)? {
            return Ok(existing);
        }

        let default_name = resolved_root
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("project")
            .to_owned();
        let now = now_ms();
        let project = ProjectRecord {
            id: uuid::Uuid::new_v4().to_string(),
            name: params
                .name
                .map(|n| n.trim().to_owned())
                .filter(|n| !n.is_empty())
                .unwrap_or(default_name),
            root_path: root_str.clone(),
            kind,
            hidden: false,
            icon: params.icon,
            created_at_ms: now,
            updated_at_ms: now,
        };

        let branch = if kind == ProjectKind::Git {
            self.git.current_branch(&resolved_root).ok().flatten()
        } else {
            None
        };
        let root_ws = WorkspaceRecord {
            id: uuid::Uuid::new_v4().to_string(),
            project_id: project.id.clone(),
            parent_workspace_id: None,
            name: branch.clone().unwrap_or_else(|| "main".to_owned()),
            display_name: Some("Root".to_owned()),
            display_name_pinned: false,
            path: root_str,
            branch,
            base_ref: None,
            kind: if kind == ProjectKind::Git {
                WorkspaceKind::Worktree
            } else {
                WorkspaceKind::Folder
            },
            emoji: None,
            is_pinned: true,
            is_sleeping: false,
            sort_order: 0,
            is_archived: false,
            deleted_at_ms: None,
            created_at_ms: now,
            updated_at_ms: now,
        };

        Ok(self
            .storage
            .upsert_project_with_root_workspace(&project, &root_ws)?)
    }

    /// Unregisters a project from Harpia metadata without destroying repositories or dirty worktrees on disk.
    pub fn remove_project(&self, id: &str) -> Result<bool, WorkspaceError> {
        let removed = self.storage.delete_project(id)?;
        if !removed {
            return Err(WorkspaceError::ProjectNotFound(id.to_owned()));
        }
        Ok(true)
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

    fn is_root_workspace(&self, ws: &WorkspaceRecord) -> Result<bool, WorkspaceError> {
        Ok(self
            .storage
            .get_project(&ws.project_id)?
            .is_some_and(|p| p.root_path == ws.path))
    }

    pub fn create_workspace(
        &self,
        params: CreateWorkspaceParams,
    ) -> Result<WorkspaceRecord, WorkspaceError> {
        if params.name.trim().is_empty() {
            return Err(WorkspaceError::EmptyName);
        }
        let project = self
            .storage
            .get_project(&params.project_id)?
            .ok_or_else(|| WorkspaceError::ProjectNotFound(params.project_id.clone()))?;

        let now = now_ms();
        let ws_id = uuid::Uuid::new_v4().to_string();
        let short_id = &ws_id[..8];
        let proj_slug = sanitize_slug(&project.name);
        let ws_slug = sanitize_slug(&params.name);

        let (ws_path, branch, base_ref, kind) = match project.kind {
            ProjectKind::Git => {
                let repo_root = PathBuf::from(&project.root_path);
                let target_branch = params
                    .branch
                    .as_deref()
                    .map(str::trim)
                    .filter(|b| !b.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("harpia/{ws_slug}-{short_id}"));
                let target_base = params
                    .base_ref
                    .as_deref()
                    .map(str::trim)
                    .filter(|b| !b.is_empty())
                    .map(str::to_owned)
                    .or_else(|| self.git.current_branch(&repo_root).ok().flatten());

                let worktree_dir = self
                    .instance_dir
                    .join("worktrees")
                    .join(&proj_slug)
                    .join(format!("{ws_slug}-{short_id}"));

                self.git.create_worktree(
                    &repo_root,
                    &worktree_dir,
                    &target_branch,
                    target_base.as_deref(),
                    params.sparse_paths.as_deref(),
                )?;

                if params.allow_hooks.unwrap_or(false) {
                    let yaml = load_harpia_yaml(&repo_root);
                    if let Some(setup_cmd) = yaml.setup.as_deref()
                        && let Err(err) = run_workspace_hook(
                            "setup",
                            setup_cmd,
                            &worktree_dir,
                            &repo_root,
                            Some(&target_branch),
                        )
                    {
                        let _ = self.git.remove_worktree(
                            &repo_root,
                            &worktree_dir,
                            true,
                            Some(&target_branch),
                        );
                        return Err(err);
                    }
                }

                (
                    worktree_dir.display().to_string(),
                    Some(target_branch),
                    target_base,
                    WorkspaceKind::Worktree,
                )
            }
            ProjectKind::Folder => {
                let folder_dir = self
                    .instance_dir
                    .join("folders")
                    .join(&proj_slug)
                    .join(format!("{ws_slug}-{short_id}"));
                std::fs::create_dir_all(&folder_dir)?;
                (
                    folder_dir.display().to_string(),
                    None,
                    None,
                    WorkspaceKind::Folder,
                )
            }
        };

        let ws = WorkspaceRecord {
            id: ws_id,
            project_id: project.id.clone(),
            parent_workspace_id: params.parent_workspace_id,
            name: params.name.trim().to_owned(),
            display_name: None,
            display_name_pinned: false,
            path: ws_path.clone(),
            branch: branch.clone(),
            base_ref,
            kind,
            emoji: params.emoji,
            is_pinned: false,
            is_sleeping: false,
            sort_order: now.cast_signed(),
            is_archived: false,
            deleted_at_ms: None,
            created_at_ms: now,
            updated_at_ms: now,
        };

        if let Err(err) = self.storage.insert_workspace(&ws) {
            if kind == WorkspaceKind::Worktree {
                let _ = self.git.remove_worktree(
                    Path::new(&project.root_path),
                    Path::new(&ws_path),
                    true,
                    branch.as_deref(),
                );
            } else {
                let _ = std::fs::remove_dir_all(&ws_path);
            }
            return Err(err.into());
        }

        Ok(ws)
    }

    pub fn update_workspace(
        &self,
        params: UpdateWorkspaceParams,
    ) -> Result<WorkspaceRecord, WorkspaceError> {
        let display_name = params.display_name.map(|dn| {
            let trimmed = dn.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_owned())
            }
        });
        let emoji = params.emoji.map(|e| {
            let trimmed = e.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_owned())
            }
        });
        Ok(self.storage.update_workspace_metadata(
            &params.id,
            WorkspaceMetadataPatch {
                display_name,
                display_name_pinned: params.display_name_pinned,
                emoji,
                is_pinned: params.is_pinned,
                sort_order: params.sort_order,
            },
            now_ms(),
        )?)
    }

    pub fn set_sleeping(
        &self,
        id: &str,
        sleeping: bool,
    ) -> Result<WorkspaceRecord, WorkspaceError> {
        Ok(self
            .storage
            .update_workspace_sleeping(id, sleeping, now_ms())?)
    }

    pub fn archive_workspace(&self, id: &str) -> Result<WorkspaceRecord, WorkspaceError> {
        let ws = self
            .storage
            .get_workspace(id)?
            .ok_or_else(|| WorkspaceError::WorkspaceNotFound(id.to_owned()))?;
        if self.is_root_workspace(&ws)? {
            return Err(WorkspaceError::CannotModifyRootWorkspace(ws.name));
        }

        let now = now_ms();
        let archived = self
            .storage
            .update_workspace_archived(id, true, Some(now), now)?;

        let overflow = self
            .storage
            .list_archived_overflow(DEFAULT_DELETED_RETENTION)?;
        for old in overflow {
            if self.cleanup_workspace_files(&old, true, false).is_ok() {
                let _ = self.storage.delete_archived_workspace_row(&old.id);
            }
        }
        Ok(archived)
    }

    pub fn restore_workspace(&self, id: &str) -> Result<WorkspaceRecord, WorkspaceError> {
        Ok(self
            .storage
            .update_workspace_archived(id, false, None, now_ms())?)
    }

    pub fn delete_workspace_permanent(
        &self,
        id: &str,
        force: bool,
    ) -> Result<bool, WorkspaceError> {
        let ws = self
            .storage
            .get_workspace(id)?
            .ok_or_else(|| WorkspaceError::WorkspaceNotFound(id.to_owned()))?;
        if self.is_root_workspace(&ws)? {
            return Err(WorkspaceError::CannotModifyRootWorkspace(ws.name));
        }

        if ws.kind == WorkspaceKind::Worktree {
            let ws_path = PathBuf::from(&ws.path);
            if !force && std::fs::symlink_metadata(&ws_path).is_ok() {
                let st = self.git.status(&ws_path)?;
                if st.dirty {
                    return Err(WorkspaceError::DirtyWorkspace(ws.name));
                }
            }
        }

        self.cleanup_workspace_files(&ws, force, false)?;
        Ok(self.storage.delete_workspace_row(id)?)
    }

    fn cleanup_workspace_files(
        &self,
        ws: &WorkspaceRecord,
        force: bool,
        allow_hooks: bool,
    ) -> Result<(), WorkspaceError> {
        let ws_path = PathBuf::from(&ws.path);
        if let Some(project) = self.storage.get_project(&ws.project_id)? {
            if project.root_path == ws.path {
                return Ok(());
            }
            let repo_root = PathBuf::from(&project.root_path);
            if ws.kind == WorkspaceKind::Worktree {
                if allow_hooks {
                    let yaml = load_harpia_yaml(&repo_root);
                    if let Some(archive_cmd) = yaml.archive.as_deref()
                        && ws_path.is_dir()
                        && let Err(err) = run_workspace_hook(
                            "archive",
                            archive_cmd,
                            &ws_path,
                            &repo_root,
                            ws.branch.as_deref(),
                        )
                        && !force
                    {
                        return Err(err);
                    }
                }
                self.git
                    .remove_worktree(&repo_root, &ws_path, force, ws.branch.as_deref())?;
            } else if let Ok(meta) = std::fs::symlink_metadata(&ws_path) {
                if meta.file_type().is_symlink() || meta.is_file() {
                    std::fs::remove_file(&ws_path)?;
                } else {
                    std::fs::remove_dir_all(&ws_path)?;
                }
            }
        }
        Ok(())
    }

    pub fn workspace_git_status(&self, id: &str) -> Result<GitStatusSummary, WorkspaceError> {
        let ws = self
            .storage
            .get_workspace(id)?
            .ok_or_else(|| WorkspaceError::WorkspaceNotFound(id.to_owned()))?;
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
            let size_bytes = dir_size_bytes(Path::new(&ws.path));
            total_bytes = total_bytes.saturating_add(size_bytes);
            if ws.is_archived {
                reclaimable_bytes = reclaimable_bytes.saturating_add(size_bytes);
            }
            items.push(WorkspaceSpaceItem {
                workspace_id: ws.id,
                name: ws.display_name.unwrap_or(ws.name),
                path: ws.path,
                is_archived: ws.is_archived,
                size_bytes,
            });
        }

        Ok(WorkspaceSpaceReport {
            total_bytes,
            reclaimable_bytes,
            items,
        })
    }
}
