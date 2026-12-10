use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum HubUserRole {
    Owner,
    Admin,
    Member,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HubUserRecord {
    pub id: String,
    pub name: String,
    pub handle: String,
    pub email: Option<String>,
    pub role: HubUserRole,
    pub avatar_color: String,
    pub active: bool,
    pub online: bool,
    #[serde(default)]
    pub pq_identity_fingerprint: Option<String>,
    #[ts(type = "number")]
    pub created_at_ms: u64,
    #[ts(type = "number")]
    pub updated_at_ms: u64,
    #[ts(type = "number | null")]
    pub last_seen_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HubServerInfo {
    pub hub_id: String,
    pub name: String,
    pub version: String,
    pub protocol_version: u32,
    pub public_url: Option<String>,
    pub needs_setup: bool,
    pub capabilities: Vec<String>,
    pub online_count: u32,
    #[serde(default)]
    pub pq_suite: String,
    #[serde(default)]
    pub server_fingerprint: String,
    #[serde(default)]
    pub pq_active_channels: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HubBootstrapParams {
    pub hub_name: Option<String>,
    pub name: String,
    pub handle: String,
    pub email: Option<String>,
    pub password: String,
    pub device_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HubLoginParams {
    pub identifier: String,
    pub password: String,
    pub device_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HubAcceptInviteParams {
    pub invite_token: String,
    pub name: String,
    pub handle: Option<String>,
    pub email: Option<String>,
    pub password: String,
    pub device_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HubAuthResult {
    pub token: String,
    pub user: HubUserRecord,
    pub server: HubServerInfo,
    #[ts(type = "number")]
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HubCreateUserParams {
    pub name: String,
    pub handle: Option<String>,
    pub email: Option<String>,
    pub role: Option<HubUserRole>,
    pub password: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HubUpdateUserParams {
    pub id: String,
    pub name: Option<String>,
    pub email: Option<String>,
    pub role: Option<HubUserRole>,
    pub active: Option<bool>,
    pub new_password: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HubInviteRecord {
    pub id: String,
    pub token: String,
    pub label: Option<String>,
    pub role: HubUserRole,
    pub created_by_user_id: String,
    pub max_uses: u32,
    pub uses_count: u32,
    pub revoked: bool,
    pub join_url: Option<String>,
    pub join_code: String,
    #[ts(type = "number")]
    pub created_at_ms: u64,
    #[ts(type = "number")]
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HubCreateInviteParams {
    pub label: Option<String>,
    pub role: Option<HubUserRole>,
    pub max_uses: Option<u32>,
    pub expires_in_hours: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HubHostStartParams {
    pub hub_name: Option<String>,
    pub bind_host: Option<String>,
    pub port: Option<u16>,
    pub public_url: Option<String>,
    pub owner_name: Option<String>,
    pub owner_handle: Option<String>,
    pub owner_password: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HubHostUpdatePublicUrlParams {
    pub public_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HubHostStatus {
    pub running: bool,
    pub hub_name: String,
    pub bind_addr: Option<String>,
    pub local_url: Option<String>,
    pub public_url: Option<String>,
    pub needs_setup: bool,
    pub online_count: u32,
    #[serde(default)]
    pub pq_suite: Option<String>,
    #[serde(default)]
    pub server_fingerprint: Option<String>,
    #[serde(default)]
    pub pq_active_channels: u32,
    pub auto_auth: Option<HubAuthResult>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HubTunnelCandidate {
    pub provider: String,
    pub label: String,
    pub url: String,
    pub active: bool,
    pub hint: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HubTunnelDetectionResult {
    pub tailscale_installed: bool,
    pub ngrok_installed: bool,
    pub candidates: Vec<HubTunnelCandidate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HubConnectionProfile {
    pub server_url: String,
    pub token: String,
    pub hub_id: String,
    pub hub_name: String,
    pub user_id: String,
    pub user_name: String,
    pub user_handle: String,
    pub user_role: HubUserRole,
    pub is_local_host: bool,
    #[serde(default)]
    pub server_fingerprint: Option<String>,
    #[serde(default)]
    pub pq_suite: Option<String>,
    #[serde(default)]
    pub pq_protected: bool,
    #[serde(default)]
    pub sealed_in_vault: bool,
    #[ts(type = "number")]
    pub connected_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HubPqConnectParams {
    pub server_url: String,
    pub token: String,
    pub pinned_fingerprint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct HubPqStatus {
    pub connected: bool,
    pub pq_channel_active: bool,
    pub pq_suite: Option<String>,
    pub server_fingerprint: Option<String>,
    pub device_fingerprint: String,
    pub server_url: Option<String>,
    pub last_error: Option<String>,
}
