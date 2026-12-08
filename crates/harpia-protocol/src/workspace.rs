use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum ProjectKind {
    Git,
    Folder,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum WorkspaceKind {
    Worktree,
    Folder,
    TaskFolder,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProjectRecord {
    pub id: String,
    pub name: String,
    pub root_path: String,
    pub kind: ProjectKind,
    pub hidden: bool,
    pub icon: Option<String>,
    pub group_name: Option<String>,
    #[ts(type = "number")]
    pub created_at_ms: u64,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct WorkspaceRecord {
    pub id: String,
    pub project_id: String,
    pub parent_workspace_id: Option<String>,
    pub name: String,
    pub display_name: Option<String>,
    pub display_name_pinned: bool,
    pub path: String,
    pub branch: Option<String>,
    pub base_ref: Option<String>,
    pub kind: WorkspaceKind,
    pub emoji: Option<String>,
    pub is_pinned: bool,
    pub is_sleeping: bool,
    #[ts(type = "number")]
    pub sort_order: i64,
    pub is_archived: bool,
    #[ts(type = "number | null")]
    pub deleted_at_ms: Option<u64>,
    #[ts(type = "number")]
    pub created_at_ms: u64,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct WorkspaceMemberRecord {
    pub id: String,
    pub workspace_id: String,
    pub member_name: String,
    pub source_repo_path: String,
    pub member_path: String,
    pub link_kind: String,
    pub branch: Option<String>,
    #[ts(type = "number")]
    pub created_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct GitStatusSummary {
    pub branch: Option<String>,
    pub detached: bool,
    pub ahead: u32,
    pub behind: u32,
    pub staged: u32,
    pub unstaged: u32,
    pub untracked: u32,
    pub dirty: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AddProjectParams {
    pub root_path: String,
    pub name: Option<String>,
    pub icon: Option<String>,
    pub group_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UpdateProjectParams {
    pub id: String,
    pub name: Option<String>,
    pub hidden: Option<bool>,
    pub icon: Option<String>,
    pub group_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CreateWorkspaceParams {
    pub project_id: String,
    pub name: String,
    pub branch: Option<String>,
    pub base_ref: Option<String>,
    pub parent_workspace_id: Option<String>,
    pub emoji: Option<String>,
    pub sparse_paths: Option<Vec<String>>,
    /// Explicit opt-in to execute `harpia.yaml` setup hooks (defaults to false for untrusted repos).
    pub allow_hooks: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CreateMultiWorkspaceParams {
    pub project_id: String,
    pub name: String,
    pub member_repo_paths: Vec<String>,
    pub branch: Option<String>,
    pub base_ref: Option<String>,
    pub emoji: Option<String>,
    pub use_symlinks: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct WorkspaceMemberParams {
    pub workspace_id: String,
    pub repo_path: String,
    pub branch: Option<String>,
    pub use_symlink: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DetachMemberParams {
    pub workspace_id: String,
    pub member_id: String,
    pub force: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UpdateWorkspaceParams {
    pub id: String,
    pub display_name: Option<String>,
    pub display_name_pinned: Option<bool>,
    pub emoji: Option<String>,
    pub is_pinned: Option<bool>,
    #[ts(type = "number | null")]
    pub sort_order: Option<i64>,
    #[ts(type = "number | null")]
    pub expected_updated_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct WorkspaceIdParams {
    pub id: String,
    pub force: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct WorkspaceSleepParams {
    pub id: String,
    pub sleeping: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct WorkspaceSpaceItem {
    pub workspace_id: String,
    pub name: String,
    pub path: String,
    pub is_archived: bool,
    #[ts(type = "number")]
    pub size_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct WorkspaceSpaceReport {
    #[ts(type = "number")]
    pub total_bytes: u64,
    #[ts(type = "number")]
    pub reclaimable_bytes: u64,
    pub items: Vec<WorkspaceSpaceItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SearchParams {
    pub workspace_id: String,
    pub query: String,
    pub case_sensitive: Option<bool>,
    pub regex: Option<bool>,
    pub max_results: Option<u32>,
    #[ts(type = "number | null")]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SearchMatch {
    pub relative_path: String,
    #[ts(type = "number")]
    pub line_number: u64,
    pub line_text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SearchResult {
    pub matches: Vec<SearchMatch>,
    pub truncated: bool,
    pub timed_out: bool,
    #[ts(type = "number")]
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CleanupRunParams {
    pub dry_run: Option<bool>,
    pub max_age_days: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CleanupReport {
    pub dry_run: bool,
    pub removed_ids: Vec<String>,
    pub held_ids: Vec<String>,
    #[ts(type = "number")]
    pub reclaimed_bytes: u64,
}
