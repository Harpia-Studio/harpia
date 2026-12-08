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
pub struct UpdateWorkspaceParams {
    pub id: String,
    pub display_name: Option<String>,
    pub display_name_pinned: Option<bool>,
    pub emoji: Option<String>,
    pub is_pinned: Option<bool>,
    pub sort_order: Option<i64>,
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
