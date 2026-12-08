use serde::{Deserialize, Serialize};
use ts_rs::TS;

// ---------------------------------------------------------------------------
// Phase 10.1: External Chromium CDP & Agentic Browser
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum BrowserProfileKind {
    Isolated,
    Persistent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ChromiumBinaryInfo {
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BrowserSessionInfo {
    pub id: String,
    pub workspace_id: String,
    pub profile_kind: BrowserProfileKind,
    pub current_url: String,
    pub cdp_ws_url: String,
    pub disable_non_proxied_udp: bool,
    pub trust_localhost_self_signed: bool,
    #[ts(type = "number")]
    pub created_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CreateBrowserSessionParams {
    pub workspace_id: String,
    pub initial_url: Option<String>,
    pub profile_kind: Option<BrowserProfileKind>,
    pub trust_localhost_self_signed: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BrowserSnapshotNode {
    pub role: String,
    pub name: String,
    pub value: Option<String>,
    pub masked: bool,
    pub children: Vec<BrowserSnapshotNode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CdpProxyCheckResult {
    pub allowed: bool,
    pub reason: String,
}

// ---------------------------------------------------------------------------
// Phase 10.2: Mobile Emulators (Android & iOS)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum EmulatorPlatform {
    Android,
    Ios,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum EmulatorSessionState {
    Stopped,
    Booting,
    Running,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct EmulatorLeaseRecord {
    pub lease_id: String,
    pub workspace_id: String,
    pub platform: EmulatorPlatform,
    pub device_serial: String,
    pub state: EmulatorSessionState,
    #[ts(type = "number")]
    pub acquired_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AcquireEmulatorLeaseParams {
    pub workspace_id: String,
    pub platform: EmulatorPlatform,
    pub device_serial: String,
}

// ---------------------------------------------------------------------------
// Phase 10.3: Computer Use (Cross-Platform GUI Automation & Safety Guards)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum ComputerUsePlatform {
    Macos,
    Linux,
    Windows,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export)]
pub enum ComputerActionKind {
    ListApps,
    LaunchApp,
    ListWindows,
    GetAppState,
    Click,
    SecondaryClick,
    Scroll,
    Drag,
    Type,
    Hotkey,
    Paste,
    SetValue,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ComputerUseCapabilities {
    pub platform: ComputerUsePlatform,
    pub accessibility_backend: String,
    pub capture_backend: String,
    pub background_launch_default: bool,
    pub password_manager_guard: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ComputerActionCheckParams {
    pub action: ComputerActionKind,
    pub target_app: Option<String>,
    pub hotkey: Option<String>,
    pub allow_dangerous_shortcuts: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ComputerActionGuardResult {
    pub allowed: bool,
    pub rule_id: String,
    pub reason: String,
}
