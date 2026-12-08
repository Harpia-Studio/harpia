pub mod binary;
pub mod channel;
pub mod rpc;
pub mod terminal;
pub mod workspace;

pub use binary::{
    BINARY_HEADER_LEN, BINARY_MAGIC, BINARY_VERSION, BinaryError, BinaryFrame, BinaryOpcode,
};
pub use channel::{AppChannel, ChannelIdentity};
pub use rpc::{
    HostTarget, PROTOCOL_VERSION, PingParams, PingResult, RpcError, RpcErrorCode, RpcRequest,
    RpcResponse, SubsystemStatus, SystemInfo,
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
