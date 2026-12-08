pub mod binary;
pub mod channel;
pub mod rpc;
pub mod workspace;

pub use binary::{
    BINARY_HEADER_LEN, BINARY_MAGIC, BINARY_VERSION, BinaryError, BinaryFrame, BinaryOpcode,
};
pub use channel::{AppChannel, ChannelIdentity};
pub use rpc::{
    HostTarget, PROTOCOL_VERSION, PingParams, PingResult, RpcError, RpcErrorCode, RpcRequest,
    RpcResponse, SubsystemStatus, SystemInfo,
};
pub use workspace::{
    AddProjectParams, CreateWorkspaceParams, GitStatusSummary, ProjectKind, ProjectRecord,
    UpdateWorkspaceParams, WorkspaceIdParams, WorkspaceKind, WorkspaceRecord, WorkspaceSleepParams,
    WorkspaceSpaceItem, WorkspaceSpaceReport,
};
