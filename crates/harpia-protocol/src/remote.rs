use serde::{Deserialize, Serialize};
use ts_rs::TS;

// ---------------------------------------------------------------------------
// Phase 9.1: SSH Hosts, Host-Key Pinning & Port Forwarding
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SshHostRecord {
    pub id: String,
    pub alias: String,
    pub hostname: String,
    pub port: u16,
    pub username: String,
    pub pinned_fingerprint_sha256: Option<String>,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AddSshHostParams {
    pub alias: String,
    pub hostname: String,
    pub port: Option<u16>,
    pub username: String,
    pub pinned_fingerprint_sha256: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum SshPortForwardKind {
    Local,
    DynamicSocks,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SshPortForwardRecord {
    pub id: String,
    pub host_id: String,
    pub kind: SshPortForwardKind,
    pub local_port: u16,
    pub remote_host: Option<String>,
    pub remote_port: Option<u16>,
    pub persistent: bool,
    pub active: bool,
    #[ts(type = "number")]
    pub created_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CreatePortForwardParams {
    pub host_id: String,
    pub kind: SshPortForwardKind,
    pub local_port: u16,
    pub remote_host: Option<String>,
    pub remote_port: Option<u16>,
    pub persistent: Option<bool>,
}

// ---------------------------------------------------------------------------
// Phase 9.2: Headless Daemon Network Source Guard
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum NetworkSourcePolicy {
    LoopbackOnly,
    LanRfc1918,
    Tailscale,
    GatedPublic,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct NetworkSourceDecision {
    pub allowed: bool,
    pub classification: String,
    pub reason: String,
}

// ---------------------------------------------------------------------------
// Phase 9.3: Paired Servers, E2EE Transcript Pinning & Mobile RPC Allowlists
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum PairedServerRole {
    PairedDesktop,
    DefaultScopeHost,
    ExecutionHost,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PairInviteRecord {
    pub invite_id: String,
    pub role: PairedServerRole,
    pub host_pubkey_b64: String,
    #[ts(type = "number")]
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PairedServerRecord {
    pub id: String,
    pub label: String,
    pub role: PairedServerRole,
    pub peer_pubkey_b64: String,
    pub transcript_hash_b64: String,
    pub revoked: bool,
    #[ts(type = "number")]
    pub paired_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AcceptPairInviteParams {
    pub invite_id: String,
    pub label: String,
    pub peer_pubkey_b64: String,
    pub transcript_hash_b64: String,
}

// ---------------------------------------------------------------------------
// Phase 9.4: WSL Hosts (No-Boot Policy) & Ephemeral VMs
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum WslDistroState {
    Stopped,
    Running,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum WslBootReason {
    ExplicitConnect,
    DueAutomation,
    BackgroundPoll,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct WslDistroRecord {
    pub name: String,
    pub state: WslDistroState,
    pub boot_id: Option<String>,
    pub default_user: Option<String>,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum VmLifecycleState {
    Provisioning,
    Running,
    Suspended,
    Destroyed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct VmRecipeRecord {
    pub id: String,
    pub name: String,
    pub image: String,
    pub cpus: u32,
    pub memory_mb: u32,
    pub ssh_host_alias: Option<String>,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CreateVmRecipeParams {
    pub name: String,
    pub image: String,
    pub cpus: Option<u32>,
    pub memory_mb: Option<u32>,
    pub ssh_host_alias: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct VmInstanceRecord {
    pub id: String,
    pub recipe_id: String,
    pub workspace_id: String,
    pub state: VmLifecycleState,
    pub root_digest: String,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
}
