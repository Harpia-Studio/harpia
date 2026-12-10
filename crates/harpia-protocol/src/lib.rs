pub mod agents;
pub mod automation_ui;
pub mod binary;
pub mod channel;
pub mod collab;
pub mod control;
pub mod diagnostics;
pub mod editor;
pub mod env_sanitizer;
pub mod extensions;
pub mod hub;
pub mod orchestration;
pub mod policy_gate;
pub mod remote;
pub mod rpc;
pub mod studio;
pub mod telemetry;
pub mod terminal;
pub mod vault;
pub mod workspace;

pub use agents::*;
pub use automation_ui::*;
pub use collab::*;
pub use control::*;
pub use diagnostics::*;
pub use env_sanitizer::{
    EnvSanitizationTier, SAFE_ALLOWLIST_ENV_KEYS, sanitize_env_pairs, should_strip_env_key,
};
pub use extensions::*;
pub use hub::*;
pub use orchestration::*;
pub use policy_gate::*;
pub use remote::*;
pub use studio::*;
pub use telemetry::*;
pub use vault::*;

pub use binary::{
    BINARY_HEADER_LEN, BINARY_MAGIC, BINARY_VERSION, BinaryError, BinaryFrame, BinaryOpcode,
};
pub use channel::{AppChannel, ChannelIdentity};
pub use editor::{
    EditorDirtyStateParams, FileTreeEntry, ForgeProvider, GitBlameInfo, GitBlameParams,
    GitChangedFile, GitCommitLogEntry, GitCommitLogParams, GitCommitParams, GitDiffMode,
    GitDiffParams, GitDiffResult, GitStageParams, HostedReviewInfo, ListDirParams,
    ReadWorkspaceFileParams, ReadWorkspaceFileResult, WriteWorkspaceFileParams,
    WriteWorkspaceFileResult,
};
pub use rpc::{
    HostTarget, PROTOCOL_VERSION, PingParams, PingResult, PushEvent, RpcError, RpcErrorCode,
    RpcRequest, RpcResponse, SettingsGetParams, SettingsMapResult, SettingsSetParams,
    SettingsSetResult, SubsystemStatus, SystemInfo, UiStateGetParams, UiStateGetResult,
    UiStateSaveParams, UiStateSaveResult,
};
pub use terminal::{
    CreateTerminalParams, ImportTerminalThemeParams, ImportedTerminalTheme, ListeningPortInfo,
    ReadTerminalParams, ReadTerminalResult, ResizeTerminalParams, TerminalIdParams,
    TerminalSessionInfo, WaitTerminalParams, WaitTerminalResult, WriteTerminalParams,
};
pub use workspace::{
    AddProjectParams, CleanupReport, CleanupRunParams, CreateMultiWorkspaceParams,
    CreateWorkspaceParams, DetachMemberParams, GitStatusSummary, ProjectKind, ProjectRecord,
    SearchMatch, SearchParams, SearchResult, UpdateProjectParams, UpdateWorkspaceParams,
    WorkspaceIdParams, WorkspaceKind, WorkspaceMemberParams, WorkspaceMemberRecord,
    WorkspaceRecord, WorkspaceSleepParams, WorkspaceSpaceItem, WorkspaceSpaceReport,
};
