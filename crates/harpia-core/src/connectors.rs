//! Phase 7.4: Issue Trackers (Linear, Jira + bidirectional ADF <-> Markdown),
//! Productivity Connectors (Slack, Google, Composio), and WakaTime Relay + `.wakatime.cfg` codec.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use harpia_protocol::{
    TrackerIssue, TrackerProvider, TrackerWorkspaceConfig, WakaTimeHeartbeat,
    WakaTimeRelayConfig as ProtocolWakaTimeRelayConfig, WakaTimeRelayMode,
};
use harpia_vault::sealing::{HostSecretStore, VaultDomain};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use zeroize::Zeroizing;

use crate::storage::{SecondarySqliteError, open_secondary_sqlite_checked};

pub const CONNECTORS_SCHEMA_VERSION: u32 = 2;
pub const WAKATIME_MIN_INTERVAL_SECS: u32 = 30;
pub const WAKATIME_MAX_INTERVAL_SECS: u32 = 1800;

const WAKATIME_HEARTBEATS_BULK_URL: &str =
    "https://wakatime.com/api/v1/users/current/heartbeats.bulk";
const WAKATIME_CURRENT_USER_URL: &str = "https://wakatime.com/api/v1/users/current";
const WAKATIME_STATUS_BAR_TODAY_URL: &str =
    "https://wakatime.com/api/v1/users/current/status_bar/today";
const LINEAR_GRAPHQL_ENDPOINT: &str = "https://api.linear.app/graphql";

const CRED_WAKATIME_API_KEY: &str = "wakatime_api_key";
const CRED_WAKATIME_OAUTH_TOKEN: &str = "wakatime_oauth_token";
const CRED_LINEAR_API_KEY: &str = "linear_api_key";
const CRED_LINEAR_OAUTH_TOKEN: &str = "linear_oauth_token";

const AAD_WAKATIME_API_KEY: &str = "connectors/wakatime/api_key/v1";
const AAD_WAKATIME_OAUTH_TOKEN: &str = "connectors/wakatime/oauth_token/v1";
const AAD_LINEAR_API_KEY: &str = "connectors/linear/api_key/v1";
const AAD_LINEAR_OAUTH_TOKEN: &str = "connectors/linear/oauth_token/v1";

#[derive(Debug, Error)]
pub enum ConnectorError {
    #[error("database error: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid argument: {0}")]
    InvalidArg(String),
    #[error("invalid input: {0}")]
    InvalidInput(String),
    #[error("not configured: {0}")]
    NotConfigured(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("sealing error: {0}")]
    Sealing(String),
    #[error("http error: {0}")]
    Http(String),
    #[error("remote api error: {0}")]
    Api(String),
    #[error("unsupported connectors schema version {0} (max {CONNECTORS_SCHEMA_VERSION})")]
    FutureSchemaVersion(u32),
    #[error("connectors database failed integrity check: {0}")]
    CorruptDb(String),
    #[error("lock poisoned")]
    LockPoisoned,
}

pub type ConnectorsError = ConnectorError;
pub type ConnectorsStore = ConnectorStore;

fn default_wakatime_interval_seconds() -> u64 {
    120
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WakaTimeRelayConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_wakatime_interval_seconds")]
    pub interval_seconds: u64,
    #[serde(default = "default_true")]
    pub organic_rotation: bool,
    #[serde(default)]
    pub selected_projects: Vec<String>,
    #[serde(default)]
    pub primary_project_weights: BTreeMap<String, u32>,
}

impl Default for WakaTimeRelayConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            interval_seconds: default_wakatime_interval_seconds(),
            organic_rotation: true,
            selected_projects: Vec::new(),
            primary_project_weights: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WakaTimeStatus {
    pub configured: bool,
    pub auth_mode: String,
    pub paused: bool,
    pub today_seconds: u64,
    pub today_text: String,
    pub pending_heartbeats: usize,
    pub last_flushed_at_ms: Option<u64>,
    pub last_error: Option<String>,
    pub cli_installed: bool,
    pub relay: WakaTimeRelayConfig,
    pub open_projects: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WakaTimeFlushResult {
    pub ok: bool,
    pub sent: usize,
    pub remaining: usize,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WakaTimeHealthResult {
    pub ok: bool,
    pub configured: bool,
    pub status: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinearStatusResult {
    pub configured: bool,
    pub auth_mode: String,
    pub viewer_name: Option<String>,
    pub viewer_email: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinearAttributeFilter {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub team_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assignee_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
}

const LINEAR_ISSUE_FIELDS: &str = "
  id
  identifier
  title
  description
  priority
  priorityLabel
  dueDate
  url
  branchName
  createdAt
  updatedAt
  completedAt
  canceledAt
  state { id name color type position }
  team { id key name }
  assignee { id name displayName email avatarUrl }
  creator { id name displayName email avatarUrl }
  project { id name color state }
  labels(first: 25) { nodes { id name color } }
";

const LINEAR_PROJECT_FIELDS: &str = "
  id
  name
  description
  state
  progress
  startDate
  targetDate
  color
  icon
  url
  createdAt
  updatedAt
  lead { id name displayName email }
  teams(first: 20) { nodes { id key name } }
";

const LINEAR_CUSTOM_VIEW_FIELDS: &str = "
  id
  name
  description
  icon
  color
  shared
  modelName
  createdAt
  updatedAt
  creator { id name displayName email }
  team { id key name }
";

fn build_linear_issue_filter(
    team_id: Option<&str>,
    state_id: Option<&str>,
    query: Option<&str>,
    filter_preset: Option<&str>,
    attribute_filter: Option<&LinearAttributeFilter>,
) -> Result<serde_json::Map<String, serde_json::Value>, ConnectorError> {
    let mut filter = serde_json::Map::new();
    let mut and_clauses: Vec<serde_json::Value> = Vec::new();

    let eff_team = team_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            attribute_filter
                .and_then(|a| a.team_id.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    if let Some(tid) = eff_team {
        filter.insert(
            "team".to_owned(),
            serde_json::json!({ "id": { "eq": tid } }),
        );
    }

    let eff_state = state_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            attribute_filter
                .and_then(|a| a.state_id.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    if let Some(sid) = eff_state {
        and_clauses.push(serde_json::json!({ "state": { "id": { "eq": sid } } }));
    }

    if let Some(preset_raw) = filter_preset.map(str::trim).filter(|s| !s.is_empty()) {
        match preset_raw.to_ascii_lowercase().as_str() {
            "assigned" => {
                and_clauses.push(serde_json::json!({ "assignee": { "isMe": { "eq": true } } }));
            }
            "created" => {
                and_clauses.push(serde_json::json!({ "creator": { "isMe": { "eq": true } } }));
            }
            "completed" => {
                and_clauses.push(serde_json::json!({ "state": { "type": { "eq": "completed" } } }));
            }
            "active" => {
                and_clauses.push(serde_json::json!({
                    "state": { "type": { "nin": ["completed", "canceled"] } }
                }));
            }
            "all" => {}
            other => {
                return Err(ConnectorError::InvalidInput(format!(
                    "unsupported Linear issue filter preset '{other}'"
                )));
            }
        }
    }

    if let Some(attr) = attribute_filter {
        if let Some(p) = attr.priority {
            if !(0..=4).contains(&p) {
                return Err(ConnectorError::InvalidInput(
                    "priority must be between 0 and 4".to_owned(),
                ));
            }
            filter.insert("priority".to_owned(), serde_json::json!({ "eq": p }));
        }
        if let Some(lid) = attr
            .label_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            and_clauses.push(serde_json::json!({ "labels": { "id": { "eq": lid } } }));
        }
        if let Some(lname) = attr
            .label_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            and_clauses
                .push(serde_json::json!({ "labels": { "name": { "eqIgnoreCase": lname } } }));
        }
        if let Some(aid) = attr
            .assignee_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if aid.eq_ignore_ascii_case("unassigned") || aid.eq_ignore_ascii_case("null") {
                and_clauses.push(serde_json::json!({ "assignee": { "null": true } }));
            } else {
                and_clauses.push(serde_json::json!({ "assignee": { "id": { "eq": aid } } }));
            }
        }
        if let Some(pid) = attr
            .project_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            filter.insert(
                "project".to_owned(),
                serde_json::json!({ "id": { "eq": pid } }),
            );
        }
    }

    if let Some(q) = query.map(str::trim).filter(|s| !s.is_empty()) {
        and_clauses.push(serde_json::json!({
            "or": [
                { "title": { "containsIgnoreCase": q } },
                { "description": { "containsIgnoreCase": q } }
            ]
        }));
    }

    if !and_clauses.is_empty() {
        filter.insert("and".to_owned(), serde_json::Value::Array(and_clauses));
    }

    Ok(filter)
}

struct WakaTimeStateRow {
    paused: bool,
    today_seconds: u64,
    today_text: String,
    last_flushed_at_ms: Option<u64>,
    last_error: Option<String>,
    relay: WakaTimeRelayConfig,
    open_projects: Vec<String>,
    relay_tick: u64,
}

impl Default for WakaTimeStateRow {
    fn default() -> Self {
        Self {
            paused: false,
            today_seconds: 0,
            today_text: "0 secs".to_owned(),
            last_flushed_at_ms: None,
            last_error: None,
            relay: WakaTimeRelayConfig::default(),
            open_projects: Vec::new(),
            relay_tick: 0,
        }
    }
}

enum WakaTimeAuth {
    OAuth(Zeroizing<String>),
    ApiKey(Zeroizing<String>),
}

enum LinearAuth {
    ApiKey(Zeroizing<String>),
    OAuth(Zeroizing<String>),
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn provider_to_str(p: TrackerProvider) -> &'static str {
    match p {
        TrackerProvider::Linear => "linear",
        TrackerProvider::Jira => "jira",
        TrackerProvider::Slack => "slack",
        TrackerProvider::Google => "google",
        TrackerProvider::Composio => "composio",
    }
}

fn provider_from_str(s: &str) -> TrackerProvider {
    match s {
        "linear" => TrackerProvider::Linear,
        "jira" => TrackerProvider::Jira,
        "slack" => TrackerProvider::Slack,
        "google" => TrackerProvider::Google,
        _ => TrackerProvider::Composio,
    }
}

fn validate_connector_base_url(raw: &str) -> Result<String, ConnectorError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
    {
        return Err(ConnectorError::InvalidArg(
            "connector base_url is empty or contains invalid characters".to_owned(),
        ));
    }
    let Some(rest) = trimmed.strip_prefix("https://") else {
        return Err(ConnectorError::InvalidArg(
            "connector base_url must use https://".to_owned(),
        ));
    };
    if rest.contains('@') || rest.contains('?') || rest.contains('#') {
        return Err(ConnectorError::InvalidArg(
            "connector base_url must not contain credentials, query, or fragment".to_owned(),
        ));
    }
    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() || authority.contains('[') || authority.contains(']') {
        return Err(ConnectorError::InvalidArg(format!(
            "refusing non-DNS or IPv6 literal connector authority '{authority}'"
        )));
    }
    let (host, port_opt) = match authority.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (authority, None),
    };
    if let Some(p_str) = port_opt {
        let port: u16 = p_str
            .parse()
            .map_err(|_| ConnectorError::InvalidArg(format!("invalid port '{p_str}'")))?;
        if port == 0 {
            return Err(ConnectorError::InvalidArg(
                "connector port cannot be 0".to_owned(),
            ));
        }
    }
    // Delegate strict public-DNS LDH & IP/loopback/private-network rejection to harpia-vault
    harpia_vault::api_keys::validate_allowed_host(host)
        .map_err(|e| ConnectorError::InvalidArg(format!("unsafe connector host '{host}': {e}")))?;
    Ok(trimmed.to_owned())
}

fn validate_vault_secret_ref(raw: &str) -> Result<String, ConnectorError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
        || trimmed
            .chars()
            .next()
            .is_none_or(|c| !c.is_ascii_uppercase())
    {
        return Err(ConnectorError::InvalidArg(
            "vault_secret_name must be an UPPER_SNAKE_CASE secret reference (never a raw token)"
                .to_owned(),
        ));
    }
    Ok(trimmed.to_owned())
}

/// Converts Markdown into Atlassian Document Format (ADF) JSON for Jira Cloud REST v3.
pub fn markdown_to_jira_adf(md: &str) -> serde_json::Value {
    let mut content = Vec::new();
    let mut in_code = false;
    let mut code_buf = Vec::new();
    let mut bullet_items = Vec::new();

    let flush_bullets = |items: &mut Vec<serde_json::Value>, out: &mut Vec<serde_json::Value>| {
        if !items.is_empty() {
            out.push(serde_json::json!({
                "type": "bulletList",
                "content": std::mem::take(items)
            }));
        }
    };

    for line in md.lines() {
        if line.trim_start().starts_with("```") {
            flush_bullets(&mut bullet_items, &mut content);
            if in_code {
                content.push(serde_json::json!({
                    "type": "codeBlock",
                    "content": [{ "type": "text", "text": code_buf.join("\n") }]
                }));
                code_buf.clear();
                in_code = false;
            } else {
                in_code = true;
            }
            continue;
        }
        if in_code {
            code_buf.push(line.to_owned());
            continue;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            flush_bullets(&mut bullet_items, &mut content);
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("- ") {
            bullet_items.push(serde_json::json!({
                "type": "listItem",
                "content": [{
                    "type": "paragraph",
                    "content": [{ "type": "text", "text": rest }]
                }]
            }));
            continue;
        }
        flush_bullets(&mut bullet_items, &mut content);
        let hashes = trimmed.chars().take_while(|&c| c == '#').count();
        if (1..=6).contains(&hashes) && trimmed.as_bytes().get(hashes) == Some(&b' ') {
            let text = trimmed[hashes + 1..].trim();
            content.push(serde_json::json!({
                "type": "heading",
                "attrs": { "level": hashes },
                "content": [{ "type": "text", "text": text }]
            }));
        } else {
            content.push(serde_json::json!({
                "type": "paragraph",
                "content": [{ "type": "text", "text": trimmed }]
            }));
        }
    }
    if in_code && !code_buf.is_empty() {
        content.push(serde_json::json!({
            "type": "codeBlock",
            "content": [{ "type": "text", "text": code_buf.join("\n") }]
        }));
    }
    flush_bullets(&mut bullet_items, &mut content);
    serde_json::json!({
        "version": 1,
        "type": "doc",
        "content": content
    })
}

/// Converts Atlassian Document Format (ADF) JSON back into clean Markdown.
pub fn jira_adf_to_markdown(adf: &serde_json::Value) -> String {
    let mut blocks = Vec::new();
    let Some(nodes) = adf.get("content").and_then(|v| v.as_array()) else {
        return String::new();
    };
    for node in nodes {
        let kind = node.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match kind {
            "heading" => {
                let level = node
                    .get("attrs")
                    .and_then(|a| a.get("level"))
                    .and_then(|l| l.as_u64())
                    .unwrap_or(1)
                    .clamp(1, 6) as usize;
                blocks.push(format!("{} {}", "#".repeat(level), collect_adf_text(node)));
            }
            "paragraph" => {
                blocks.push(collect_adf_text(node));
            }
            "bulletList" => {
                let mut items_md = Vec::new();
                if let Some(items) = node.get("content").and_then(|v| v.as_array()) {
                    for item in items {
                        items_md.push(format!("- {}", collect_adf_text(item)));
                    }
                }
                if !items_md.is_empty() {
                    blocks.push(items_md.join("\n"));
                }
            }
            "orderedList" => {
                let mut items_md = Vec::new();
                if let Some(items) = node.get("content").and_then(|v| v.as_array()) {
                    for (idx, item) in items.iter().enumerate() {
                        items_md.push(format!("{}. {}", idx + 1, collect_adf_text(item)));
                    }
                }
                if !items_md.is_empty() {
                    blocks.push(items_md.join("\n"));
                }
            }
            "codeBlock" => {
                blocks.push(format!("```\n{}\n```", collect_adf_text(node)));
            }
            _ => {
                let t = collect_adf_text(node);
                if !t.is_empty() {
                    blocks.push(t);
                }
            }
        }
    }
    blocks.join("\n\n")
}

fn collect_adf_text(node: &serde_json::Value) -> String {
    if node.get("type").and_then(|v| v.as_str()) == Some("hardBreak") {
        return "\n".to_owned();
    }
    if let Some(t) = node.get("text").and_then(|v| v.as_str()) {
        return t.to_owned();
    }
    let Some(children) = node.get("content").and_then(|v| v.as_array()) else {
        return String::new();
    };
    children
        .iter()
        .map(collect_adf_text)
        .collect::<Vec<_>>()
        .join("")
}

/// Lossless `~/.wakatime.cfg` INI representation preserving all sections (`[settings]`, `[projectmap]`, etc.).
pub type WakaTimeIniSections = BTreeMap<String, BTreeMap<String, String>>;

pub fn parse_wakatime_cfg(raw: &str) -> WakaTimeIniSections {
    let mut sections: WakaTimeIniSections = BTreeMap::new();
    let mut current = "settings".to_owned();
    for line in raw.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with('#') || t.starts_with(';') {
            continue;
        }
        if t.starts_with('[') && t.ends_with(']') && t.len() > 2 {
            current = t[1..t.len() - 1].trim().to_owned();
            sections.entry(current.clone()).or_default();
            continue;
        }
        if let Some((k, v)) = t.split_once('=') {
            sections
                .entry(current.clone())
                .or_default()
                .insert(k.trim().to_owned(), v.trim().to_owned());
        }
    }
    sections
}

pub fn serialize_wakatime_cfg(sections: &WakaTimeIniSections) -> Result<String, ConnectorError> {
    let mut out = String::new();
    for (sec, kv) in sections {
        if sec.contains('\n') || sec.contains('\r') || sec.contains(']') {
            return Err(ConnectorError::InvalidArg(format!(
                "invalid INI section name '{sec}'"
            )));
        }
        out.push_str(&format!("[{sec}]\n"));
        for (k, v) in kv {
            if k.contains('\n')
                || k.contains('\r')
                || k.contains('=')
                || v.contains('\n')
                || v.contains('\r')
            {
                return Err(ConnectorError::InvalidArg(format!(
                    "invalid INI entry for key '{k}'"
                )));
            }
            out.push_str(&format!("{k} = {v}\n"));
        }
    }
    Ok(out)
}

/// Selects the next project for WakaTime Relay mode, favoring `primary_projects`
/// (8x weight) in `Selected` mode and excluding `remote_owned_hosts`.
pub fn select_wakatime_relay_project(
    cfg: &ProtocolWakaTimeRelayConfig,
    open_projects: &[String],
    host_name: &str,
    tick_index: u64,
) -> Option<String> {
    if !cfg.enabled {
        return None;
    }
    let clean_host = host_name.trim();
    if cfg
        .remote_owned_hosts
        .iter()
        .any(|h| h.trim().eq_ignore_ascii_case(clean_host))
    {
        return None;
    }
    match cfg.mode {
        WakaTimeRelayMode::Open => {
            let valid: Vec<&str> = open_projects
                .iter()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .collect();
            if valid.is_empty() {
                Some("Harpia".to_owned())
            } else {
                let idx = usize::try_from(tick_index % (valid.len() as u64)).unwrap_or(0);
                Some(valid[idx].to_owned())
            }
        }
        WakaTimeRelayMode::Selected => {
            let mut weighted: Vec<&str> = Vec::new();
            for p in &cfg.selected_projects {
                let clean_p = p.trim();
                if clean_p.is_empty() {
                    continue;
                }
                let weight = if cfg.primary_projects.iter().any(|pr| pr.trim() == clean_p) {
                    8
                } else {
                    1
                };
                for _ in 0..weight {
                    weighted.push(clean_p);
                }
            }
            if weighted.is_empty() {
                return None;
            }
            let idx = usize::try_from(tick_index % (weighted.len() as u64)).unwrap_or(0);
            Some(weighted[idx].to_owned())
        }
    }
}

fn encode_base64_zeroizing(input: &[u8]) -> Zeroizing<String> {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = Zeroizing::new(String::with_capacity(input.len().div_ceil(3) * 4));
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = chunk.get(1).copied().map(u32::from).unwrap_or(0);
        let b2 = chunk.get(2).copied().map(u32::from).unwrap_or(0);
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn validate_secret_input(raw: &str, label: &str) -> Result<Zeroizing<String>, ConnectorError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ConnectorError::InvalidInput(format!(
            "{label} cannot be empty"
        )));
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err(ConnectorError::InvalidInput(format!(
            "{label} contains invalid control characters"
        )));
    }
    Ok(Zeroizing::new(trimmed.to_owned()))
}

fn normalize_project_list(projects: Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    for p in projects {
        let clean = p.trim();
        if !clean.is_empty() && !out.iter().any(|existing: &String| existing == clean) {
            out.push(clean.to_owned());
        }
    }
    out
}

fn detect_wakatime_cli_installed() -> bool {
    if let Some(home) = dirs::home_dir() {
        let wt_dir = home.join(".wakatime");
        if wt_dir.join("wakatime-cli").is_file() || wt_dir.join("wakatime-cli.exe").is_file() {
            return true;
        }
        if let Ok(entries) = std::fs::read_dir(&wt_dir) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                if name.to_string_lossy().starts_with("wakatime-cli") && entry.path().is_file() {
                    return true;
                }
            }
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        let candidates: &[&str] = if cfg!(windows) {
            &["wakatime-cli.exe", "wakatime-cli.cmd", "wakatime.exe"]
        } else {
            &["wakatime-cli", "wakatime"]
        };
        for dir in std::env::split_paths(&path_var) {
            for bin in candidates {
                if dir.join(bin).is_file() {
                    return true;
                }
            }
        }
    }
    false
}

fn build_https_client(timeout_secs: u64) -> Result<reqwest::Client, ConnectorError> {
    reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(timeout_secs))
        .user_agent("Harpia-Studio/1.0")
        .build()
        .map_err(|e| ConnectorError::Http(format!("failed to build http client: {e}")))
}

fn run_async<F, T>(fut: F) -> Result<T, ConnectorError>
where
    F: std::future::Future<Output = Result<T, ConnectorError>> + Send + 'static,
    T: Send + 'static,
{
    if tokio::runtime::Handle::try_current().is_ok() {
        std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|e| ConnectorError::Http(format!("failed to build http runtime: {e}")))?;
            rt.block_on(fut)
        })
        .join()
        .map_err(|_| ConnectorError::Http("http worker thread panicked".to_owned()))?
    } else {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| ConnectorError::Http(format!("failed to build http runtime: {e}")))?;
        rt.block_on(fut)
    }
}

fn build_wakatime_auth_header(auth: &WakaTimeAuth) -> Zeroizing<String> {
    match auth {
        WakaTimeAuth::OAuth(token) => Zeroizing::new(format!("Bearer {}", token.as_str())),
        WakaTimeAuth::ApiKey(key) => {
            let encoded = encode_base64_zeroizing(key.as_bytes());
            Zeroizing::new(format!("Basic {}", encoded.as_str()))
        }
    }
}

fn build_linear_auth_header(auth: &LinearAuth) -> Zeroizing<String> {
    match auth {
        LinearAuth::ApiKey(key) => Zeroizing::new(key.as_str().to_owned()),
        LinearAuth::OAuth(token) => Zeroizing::new(format!("Bearer {}", token.as_str())),
    }
}

fn ensure_wakatime_heartbeats_sent_column(conn: &Connection) -> Result<(), ConnectorError> {
    let mut stmt = conn.prepare("PRAGMA table_info(wakatime_heartbeats)")?;
    let cols = stmt.query_map([], |r| r.get::<_, String>(1))?;
    let mut has_sent_col = false;
    for col in cols {
        if col? == "sent_at_ms" {
            has_sent_col = true;
            break;
        }
    }
    if !has_sent_col {
        conn.execute(
            "ALTER TABLE wakatime_heartbeats ADD COLUMN sent_at_ms INTEGER",
            [],
        )?;
    }
    Ok(())
}

pub struct ConnectorStore {
    conn: Mutex<Connection>,
    sealer: HostSecretStore,
}

impl ConnectorStore {
    pub fn open(db_path: PathBuf) -> Result<Self, ConnectorError> {
        let parent_dir = db_path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        std::fs::create_dir_all(parent_dir)?;
        let vault_dir = parent_dir.join("vault");
        let sealer = HostSecretStore::open(&vault_dir)
            .map_err(|e| ConnectorError::Sealing(e.to_string()))?;
        let (conn, _uv) = open_secondary_sqlite_checked(&db_path, CONNECTORS_SCHEMA_VERSION)
            .map_err(|err| match err {
                SecondarySqliteError::FutureSchema(v) => ConnectorError::FutureSchemaVersion(v),
                SecondarySqliteError::Sqlite(e) => ConnectorError::Db(e),
            })?;
        conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS tracker_configs (
                id TEXT PRIMARY KEY,
                provider TEXT NOT NULL,
                label TEXT NOT NULL,
                base_url TEXT,
                vault_secret_name TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS tracker_issues (
                id TEXT PRIMARY KEY,
                workspace_config_id TEXT NOT NULL REFERENCES tracker_configs(id) ON DELETE CASCADE,
                provider TEXT NOT NULL,
                issue_key TEXT NOT NULL,
                title TEXT NOT NULL,
                description_md TEXT NOT NULL,
                state TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL,
                UNIQUE(workspace_config_id, issue_key)
            );
            CREATE TABLE IF NOT EXISTS wakatime_heartbeats (
                id TEXT PRIMARY KEY,
                project TEXT NOT NULL,
                entity TEXT NOT NULL,
                source TEXT NOT NULL,
                timestamp_ms INTEGER NOT NULL,
                sent_at_ms INTEGER
            );
            CREATE TABLE IF NOT EXISTS connector_credentials (
                slot TEXT PRIMARY KEY,
                sealed_value TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS wakatime_state (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                paused INTEGER NOT NULL DEFAULT 0,
                today_seconds INTEGER NOT NULL DEFAULT 0,
                today_text TEXT NOT NULL DEFAULT '0 secs',
                last_flushed_at_ms INTEGER,
                last_error TEXT,
                relay_config_json TEXT NOT NULL,
                open_projects_json TEXT NOT NULL,
                relay_tick INTEGER NOT NULL DEFAULT 0,
                updated_at_ms INTEGER NOT NULL
            );
            ",
        )?;
        ensure_wakatime_heartbeats_sent_column(&conn)?;
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_wakatime_heartbeats_pending
             ON wakatime_heartbeats (sent_at_ms, timestamp_ms)",
            [],
        )?;
        conn.pragma_update(None, "user_version", CONNECTORS_SCHEMA_VERSION)?;
        Ok(Self {
            conn: Mutex::new(conn),
            sealer,
        })
    }

    pub fn add_tracker_config(
        &self,
        provider: TrackerProvider,
        label: &str,
        base_url: Option<String>,
        vault_secret_name: &str,
    ) -> Result<TrackerWorkspaceConfig, ConnectorError> {
        let clean_label = label.trim().to_owned();
        if clean_label.is_empty() {
            return Err(ConnectorError::InvalidArg(
                "label cannot be empty".to_owned(),
            ));
        }
        let clean_secret_ref = validate_vault_secret_ref(vault_secret_name)?;
        let clean_url = match base_url {
            Some(u) => Some(validate_connector_base_url(&u)?),
            None => None,
        };
        let cfg = TrackerWorkspaceConfig {
            id: format!("trk-{}", uuid::Uuid::new_v4().simple()),
            provider,
            label: clean_label,
            base_url: clean_url,
            vault_secret_name: clean_secret_ref,
            updated_at_ms: now_ms(),
        };
        let conn = self.conn.lock().map_err(|_| ConnectorError::LockPoisoned)?;
        conn.execute(
            "INSERT INTO tracker_configs (id, provider, label, base_url, vault_secret_name, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                cfg.id,
                provider_to_str(cfg.provider),
                cfg.label,
                cfg.base_url,
                cfg.vault_secret_name,
                i64::try_from(cfg.updated_at_ms).unwrap_or(0),
            ],
        )?;
        Ok(cfg)
    }

    pub fn list_tracker_configs(&self) -> Result<Vec<TrackerWorkspaceConfig>, ConnectorError> {
        let conn = self.conn.lock().map_err(|_| ConnectorError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT id, provider, label, base_url, vault_secret_name, updated_at_ms
             FROM tracker_configs ORDER BY updated_at_ms DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(TrackerWorkspaceConfig {
                id: r.get(0)?,
                provider: provider_from_str(&r.get::<_, String>(1)?),
                label: r.get(2)?,
                base_url: r.get(3)?,
                vault_secret_name: r.get(4)?,
                updated_at_ms: u64::try_from(r.get::<_, i64>(5)?).unwrap_or(0),
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn upsert_issue(
        &self,
        workspace_config_id: &str,
        provider: TrackerProvider,
        key: &str,
        title: &str,
        description_md: &str,
        state: &str,
    ) -> Result<TrackerIssue, ConnectorError> {
        let clean_key = key.trim().to_owned();
        let clean_title = title.trim().to_owned();
        if clean_key.is_empty() || clean_title.is_empty() {
            return Err(ConnectorError::InvalidArg(
                "issue key and title are required".to_owned(),
            ));
        }
        let now = now_ms();
        let new_id = format!("iss-{}", uuid::Uuid::new_v4().simple());
        let conn = self.conn.lock().map_err(|_| ConnectorError::LockPoisoned)?;
        conn.execute(
            "INSERT INTO tracker_issues (id, workspace_config_id, provider, issue_key, title, description_md, state, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(workspace_config_id, issue_key) DO UPDATE SET
                 title = excluded.title,
                 description_md = excluded.description_md,
                 state = excluded.state,
                 updated_at_ms = excluded.updated_at_ms",
            params![
                new_id,
                workspace_config_id,
                provider_to_str(provider),
                clean_key,
                clean_title,
                description_md,
                state.trim(),
                i64::try_from(now).unwrap_or(0),
            ],
        )?;
        let issue = conn.query_row(
            "SELECT id, workspace_config_id, provider, issue_key, title, description_md, state, updated_at_ms
             FROM tracker_issues WHERE workspace_config_id = ?1 AND issue_key = ?2",
            params![workspace_config_id, clean_key],
            map_issue_row,
        )?;
        Ok(issue)
    }

    pub fn list_issues(
        &self,
        workspace_config_id: Option<&str>,
    ) -> Result<Vec<TrackerIssue>, ConnectorError> {
        let conn = self.conn.lock().map_err(|_| ConnectorError::LockPoisoned)?;
        let mut out = Vec::new();
        if let Some(cfg_id) = workspace_config_id {
            let mut stmt = conn.prepare(
                "SELECT id, workspace_config_id, provider, issue_key, title, description_md, state, updated_at_ms
                 FROM tracker_issues WHERE workspace_config_id = ?1 ORDER BY updated_at_ms DESC",
            )?;
            let rows = stmt.query_map(params![cfg_id], map_issue_row)?;
            for row in rows {
                out.push(row?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT id, workspace_config_id, provider, issue_key, title, description_md, state, updated_at_ms
                 FROM tracker_issues ORDER BY updated_at_ms DESC",
            )?;
            let rows = stmt.query_map([], map_issue_row)?;
            for row in rows {
                out.push(row?);
            }
        }
        Ok(out)
    }

    pub fn record_wakatime_heartbeat(
        &self,
        project: &str,
        entity: &str,
        source: &str,
    ) -> Result<WakaTimeHeartbeat, ConnectorError> {
        let hb = WakaTimeHeartbeat {
            id: format!("hb-{}", uuid::Uuid::new_v4().simple()),
            project: project.trim().to_owned(),
            entity: entity.trim().to_owned(),
            source: source.trim().to_owned(),
            timestamp_ms: now_ms(),
        };
        let conn = self.conn.lock().map_err(|_| ConnectorError::LockPoisoned)?;
        conn.execute(
            "INSERT INTO wakatime_heartbeats (id, project, entity, source, timestamp_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                hb.id,
                hb.project,
                hb.entity,
                hb.source,
                i64::try_from(hb.timestamp_ms).unwrap_or(0),
            ],
        )?;
        Ok(hb)
    }

    pub fn list_wakatime_heartbeats(
        &self,
        limit: u32,
    ) -> Result<Vec<WakaTimeHeartbeat>, ConnectorError> {
        let conn = self.conn.lock().map_err(|_| ConnectorError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT id, project, entity, source, timestamp_ms
             FROM wakatime_heartbeats ORDER BY timestamp_ms DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit.clamp(1, 500)], |r| {
            Ok(WakaTimeHeartbeat {
                id: r.get(0)?,
                project: r.get(1)?,
                entity: r.get(2)?,
                source: r.get(3)?,
                timestamp_ms: u64::try_from(r.get::<_, i64>(4)?).unwrap_or(0),
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    fn set_sealed_credential(
        &self,
        slot: &str,
        aad: &str,
        secret: &Zeroizing<String>,
    ) -> Result<(), ConnectorError> {
        let sealed = self
            .sealer
            .seal_in_domain(
                secret.as_bytes(),
                aad,
                VaultDomain::ApiKeys,
                self.sealer.default_cipher(),
            )
            .map_err(|e| ConnectorError::Sealing(e.to_string()))?;
        let conn = self.conn.lock().map_err(|_| ConnectorError::LockPoisoned)?;
        conn.execute(
            "INSERT INTO connector_credentials (slot, sealed_value, updated_at_ms)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(slot) DO UPDATE SET
                 sealed_value = excluded.sealed_value,
                 updated_at_ms = excluded.updated_at_ms",
            params![slot, sealed, i64::try_from(now_ms()).unwrap_or(0)],
        )?;
        Ok(())
    }

    fn clear_sealed_credential(&self, slot: &str) -> Result<(), ConnectorError> {
        let conn = self.conn.lock().map_err(|_| ConnectorError::LockPoisoned)?;
        conn.execute(
            "DELETE FROM connector_credentials WHERE slot = ?1",
            params![slot],
        )?;
        Ok(())
    }

    fn has_sealed_credential_locked(conn: &Connection, slot: &str) -> Result<bool, ConnectorError> {
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM connector_credentials WHERE slot = ?1",
            params![slot],
            |r| r.get(0),
        )?;
        Ok(count > 0)
    }

    fn load_sealed_credential(
        &self,
        slot: &str,
        aad: &str,
    ) -> Result<Option<Zeroizing<String>>, ConnectorError> {
        let sealed_opt: Option<String> = {
            let conn = self.conn.lock().map_err(|_| ConnectorError::LockPoisoned)?;
            conn.query_row(
                "SELECT sealed_value FROM connector_credentials WHERE slot = ?1",
                params![slot],
                |r| r.get(0),
            )
            .optional()?
        };
        let Some(sealed) = sealed_opt else {
            return Ok(None);
        };
        let plain_bytes = self
            .sealer
            .unseal_in_domain(&sealed, aad, VaultDomain::ApiKeys)
            .map_err(|e| ConnectorError::Sealing(e.to_string()))?;
        let text = std::str::from_utf8(&plain_bytes)
            .map_err(|_| {
                ConnectorError::Sealing("sealed credential is not valid UTF-8".to_owned())
            })?
            .to_owned();
        Ok(Some(Zeroizing::new(text)))
    }

    fn load_wakatime_auth(&self) -> Result<Option<WakaTimeAuth>, ConnectorError> {
        if let Some(token) =
            self.load_sealed_credential(CRED_WAKATIME_OAUTH_TOKEN, AAD_WAKATIME_OAUTH_TOKEN)?
        {
            return Ok(Some(WakaTimeAuth::OAuth(token)));
        }
        if let Some(key) =
            self.load_sealed_credential(CRED_WAKATIME_API_KEY, AAD_WAKATIME_API_KEY)?
        {
            return Ok(Some(WakaTimeAuth::ApiKey(key)));
        }
        Ok(None)
    }

    fn load_linear_auth(&self) -> Result<Option<LinearAuth>, ConnectorError> {
        if let Some(key) = self.load_sealed_credential(CRED_LINEAR_API_KEY, AAD_LINEAR_API_KEY)? {
            return Ok(Some(LinearAuth::ApiKey(key)));
        }
        if let Some(token) =
            self.load_sealed_credential(CRED_LINEAR_OAUTH_TOKEN, AAD_LINEAR_OAUTH_TOKEN)?
        {
            return Ok(Some(LinearAuth::OAuth(token)));
        }
        Ok(None)
    }

    fn load_wakatime_state_locked(conn: &Connection) -> Result<WakaTimeStateRow, ConnectorError> {
        let row = conn
            .query_row(
                "SELECT paused, today_seconds, today_text, last_flushed_at_ms, last_error,
                        relay_config_json, open_projects_json, relay_tick
                 FROM wakatime_state WHERE id = 1",
                [],
                |r| {
                    let paused: i64 = r.get(0)?;
                    let today_seconds: i64 = r.get(1)?;
                    let today_text: String = r.get(2)?;
                    let last_flushed_at_ms: Option<i64> = r.get(3)?;
                    let last_error: Option<String> = r.get(4)?;
                    let relay_json: String = r.get(5)?;
                    let open_json: String = r.get(6)?;
                    let relay_tick: i64 = r.get(7)?;
                    Ok((
                        paused,
                        today_seconds,
                        today_text,
                        last_flushed_at_ms,
                        last_error,
                        relay_json,
                        open_json,
                        relay_tick,
                    ))
                },
            )
            .optional()?;
        let Some((
            paused,
            today_seconds,
            today_text,
            last_flushed_at_ms,
            last_error,
            relay_json,
            open_json,
            relay_tick,
        )) = row
        else {
            return Ok(WakaTimeStateRow::default());
        };
        let mut relay: WakaTimeRelayConfig = serde_json::from_str(&relay_json).unwrap_or_default();
        relay.interval_seconds = relay
            .interval_seconds
            .max(u64::from(WAKATIME_MIN_INTERVAL_SECS));
        let open_projects: Vec<String> = serde_json::from_str(&open_json).unwrap_or_default();
        Ok(WakaTimeStateRow {
            paused: paused != 0,
            today_seconds: u64::try_from(today_seconds).unwrap_or(0),
            today_text,
            last_flushed_at_ms: last_flushed_at_ms.and_then(|v| u64::try_from(v).ok()),
            last_error,
            relay,
            open_projects,
            relay_tick: u64::try_from(relay_tick).unwrap_or(0),
        })
    }

    fn save_wakatime_state_locked(
        conn: &Connection,
        state: &WakaTimeStateRow,
    ) -> Result<(), ConnectorError> {
        let relay_json = serde_json::to_string(&state.relay).map_err(|e| {
            ConnectorError::InvalidInput(format!("failed to serialize relay config: {e}"))
        })?;
        let open_json = serde_json::to_string(&state.open_projects).map_err(|e| {
            ConnectorError::InvalidInput(format!("failed to serialize open projects: {e}"))
        })?;
        conn.execute(
            "INSERT INTO wakatime_state (
                id, paused, today_seconds, today_text, last_flushed_at_ms, last_error,
                relay_config_json, open_projects_json, relay_tick, updated_at_ms
             ) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(id) DO UPDATE SET
                paused = excluded.paused,
                today_seconds = excluded.today_seconds,
                today_text = excluded.today_text,
                last_flushed_at_ms = excluded.last_flushed_at_ms,
                last_error = excluded.last_error,
                relay_config_json = excluded.relay_config_json,
                open_projects_json = excluded.open_projects_json,
                relay_tick = excluded.relay_tick,
                updated_at_ms = excluded.updated_at_ms",
            params![
                i64::from(state.paused),
                i64::try_from(state.today_seconds).unwrap_or(0),
                state.today_text,
                state
                    .last_flushed_at_ms
                    .map(|v| i64::try_from(v).unwrap_or(0)),
                state.last_error,
                relay_json,
                open_json,
                i64::try_from(state.relay_tick).unwrap_or(0),
                i64::try_from(now_ms()).unwrap_or(0),
            ],
        )?;
        Ok(())
    }

    fn count_pending_wakatime_heartbeats_locked(
        conn: &Connection,
    ) -> Result<usize, ConnectorError> {
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM wakatime_heartbeats WHERE sent_at_ms IS NULL",
            [],
            |r| r.get(0),
        )?;
        Ok(usize::try_from(count).unwrap_or(0))
    }

    fn set_wakatime_last_error(&self, err: Option<String>) -> Result<(), ConnectorError> {
        let conn = self.conn.lock().map_err(|_| ConnectorError::LockPoisoned)?;
        let mut state = Self::load_wakatime_state_locked(&conn)?;
        state.last_error = err;
        Self::save_wakatime_state_locked(&conn, &state)?;
        Ok(())
    }

    pub fn wakatime_status(&self) -> Result<WakaTimeStatus, ConnectorError> {
        let conn = self.conn.lock().map_err(|_| ConnectorError::LockPoisoned)?;
        let has_oauth = Self::has_sealed_credential_locked(&conn, CRED_WAKATIME_OAUTH_TOKEN)?;
        let has_api_key = Self::has_sealed_credential_locked(&conn, CRED_WAKATIME_API_KEY)?;
        let auth_mode = if has_oauth {
            "oauth"
        } else if has_api_key {
            "api_key"
        } else {
            "none"
        };
        let state = Self::load_wakatime_state_locked(&conn)?;
        let pending_heartbeats = Self::count_pending_wakatime_heartbeats_locked(&conn)?;
        drop(conn);
        Ok(WakaTimeStatus {
            configured: auth_mode != "none",
            auth_mode: auth_mode.to_owned(),
            paused: state.paused,
            today_seconds: state.today_seconds,
            today_text: state.today_text,
            pending_heartbeats,
            last_flushed_at_ms: state.last_flushed_at_ms,
            last_error: state.last_error,
            cli_installed: detect_wakatime_cli_installed(),
            relay: state.relay,
            open_projects: state.open_projects,
        })
    }

    pub fn wakatime_set_api_key(&self, api_key: &str) -> Result<WakaTimeStatus, ConnectorError> {
        let clean = validate_secret_input(api_key, "wakatime api key")?;
        self.set_sealed_credential(CRED_WAKATIME_API_KEY, AAD_WAKATIME_API_KEY, &clean)?;
        self.set_wakatime_last_error(None)?;
        self.wakatime_status()
    }

    pub fn wakatime_clear_api_key(&self) -> Result<WakaTimeStatus, ConnectorError> {
        self.clear_sealed_credential(CRED_WAKATIME_API_KEY)?;
        self.wakatime_status()
    }

    pub fn wakatime_set_oauth_token(&self, token: &str) -> Result<WakaTimeStatus, ConnectorError> {
        let clean = validate_secret_input(token, "wakatime oauth token")?;
        self.set_sealed_credential(CRED_WAKATIME_OAUTH_TOKEN, AAD_WAKATIME_OAUTH_TOKEN, &clean)?;
        self.set_wakatime_last_error(None)?;
        self.wakatime_status()
    }

    pub fn wakatime_clear_oauth_token(&self) -> Result<WakaTimeStatus, ConnectorError> {
        self.clear_sealed_credential(CRED_WAKATIME_OAUTH_TOKEN)?;
        self.wakatime_status()
    }

    pub fn wakatime_set_relay_config(
        &self,
        mut cfg: WakaTimeRelayConfig,
    ) -> Result<WakaTimeStatus, ConnectorError> {
        cfg.interval_seconds = cfg
            .interval_seconds
            .clamp(u64::from(WAKATIME_MIN_INTERVAL_SECS), 3600);
        cfg.selected_projects = normalize_project_list(cfg.selected_projects);
        let mut clean_weights = BTreeMap::new();
        for (k, v) in cfg.primary_project_weights {
            let clean_k = k.trim();
            if !clean_k.is_empty() {
                clean_weights.insert(clean_k.to_owned(), v.clamp(1, 100));
            }
        }
        cfg.primary_project_weights = clean_weights;

        {
            let conn = self.conn.lock().map_err(|_| ConnectorError::LockPoisoned)?;
            let mut state = Self::load_wakatime_state_locked(&conn)?;
            state.relay = cfg;
            Self::save_wakatime_state_locked(&conn, &state)?;
        }
        self.wakatime_status()
    }

    pub fn wakatime_toggle_pause(
        &self,
        paused: Option<bool>,
    ) -> Result<WakaTimeStatus, ConnectorError> {
        {
            let conn = self.conn.lock().map_err(|_| ConnectorError::LockPoisoned)?;
            let mut state = Self::load_wakatime_state_locked(&conn)?;
            state.paused = paused.unwrap_or(!state.paused);
            Self::save_wakatime_state_locked(&conn, &state)?;
        }
        self.wakatime_status()
    }

    pub fn wakatime_sync_open_projects(
        &self,
        projects: Vec<String>,
    ) -> Result<WakaTimeStatus, ConnectorError> {
        let normalized = normalize_project_list(projects);
        {
            let conn = self.conn.lock().map_err(|_| ConnectorError::LockPoisoned)?;
            let mut state = Self::load_wakatime_state_locked(&conn)?;
            state.open_projects = normalized;
            Self::save_wakatime_state_locked(&conn, &state)?;
        }
        self.wakatime_status()
    }

    pub fn wakatime_pick_next_relay_project(&self) -> Result<Option<String>, ConnectorError> {
        let conn = self.conn.lock().map_err(|_| ConnectorError::LockPoisoned)?;
        let mut state = Self::load_wakatime_state_locked(&conn)?;
        if !state.relay.enabled || state.paused {
            return Ok(None);
        }

        let candidates: Vec<&str> = if !state.relay.selected_projects.is_empty() {
            state
                .relay
                .selected_projects
                .iter()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .collect()
        } else {
            state
                .open_projects
                .iter()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .collect()
        };

        if candidates.is_empty() {
            return Ok(None);
        }

        let weights: Vec<u32> = candidates
            .iter()
            .map(|p| {
                state
                    .relay
                    .primary_project_weights
                    .get(*p)
                    .copied()
                    .unwrap_or(1)
                    .clamp(1, 100)
            })
            .collect();

        let total_weight: u64 = weights.iter().map(|&w| u64::from(w)).sum();
        if total_weight == 0 {
            return Ok(None);
        }

        let tick = state.relay_tick;
        let slot_pos = usize::try_from(tick % total_weight).unwrap_or(0);

        let chosen = if state.relay.organic_rotation && candidates.len() > 1 {
            // Evenly interleave weighted slots across the cycle so primary projects do not clump.
            let mut schedule: Vec<(f64, usize)> =
                Vec::with_capacity(usize::try_from(total_weight).unwrap_or(candidates.len()));
            for (proj_idx, &w) in weights.iter().enumerate() {
                for occurrence in 0..w {
                    let score = (f64::from(occurrence) + 0.5) / f64::from(w);
                    schedule.push((score, proj_idx));
                }
            }
            schedule.sort_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
            let picked_idx = schedule.get(slot_pos).map(|(_, idx)| *idx).unwrap_or(0);
            candidates.get(picked_idx).copied()
        } else {
            let mut cursor: usize = 0;
            let mut found = None;
            for (proj_idx, &w) in weights.iter().enumerate() {
                let w_usize = usize::try_from(w).unwrap_or(1);
                if slot_pos < cursor.saturating_add(w_usize) {
                    found = candidates.get(proj_idx).copied();
                    break;
                }
                cursor = cursor.saturating_add(w_usize);
            }
            found.or_else(|| candidates.first().copied())
        };

        let chosen_owned = chosen.map(str::to_owned);
        state.relay_tick = state.relay_tick.wrapping_add(1);
        Self::save_wakatime_state_locked(&conn, &state)?;
        Ok(chosen_owned)
    }

    /// Runs a single WakaTime relay scheduler cycle: when relay mode is enabled and not paused,
    /// picks the next weighted project, queues a relay heartbeat, and flushes pending heartbeats.
    pub fn run_wakatime_relay_tick(&self) -> Result<Option<String>, ConnectorError> {
        let Some(project) = self.wakatime_pick_next_relay_project()? else {
            return Ok(None);
        };
        self.record_wakatime_heartbeat(&project, "relay-session", "relay")?;
        if let Err(err) = self.wakatime_flush() {
            tracing::warn!("wakatime relay flush failed for project '{project}': {err}");
        }
        Ok(Some(project))
    }

    pub fn wakatime_flush(&self) -> Result<WakaTimeFlushResult, ConnectorError> {
        let Some(auth) = self.load_wakatime_auth()? else {
            let conn = self.conn.lock().map_err(|_| ConnectorError::LockPoisoned)?;
            let remaining = Self::count_pending_wakatime_heartbeats_locked(&conn)?;
            return Ok(WakaTimeFlushResult {
                ok: false,
                sent: 0,
                remaining,
                error: Some("wakatime_not_configured".to_owned()),
            });
        };

        let (batch, total_pending) = {
            let conn = self.conn.lock().map_err(|_| ConnectorError::LockPoisoned)?;
            let total_pending = Self::count_pending_wakatime_heartbeats_locked(&conn)?;
            if total_pending == 0 {
                let mut state = Self::load_wakatime_state_locked(&conn)?;
                state.last_flushed_at_ms = Some(now_ms());
                state.last_error = None;
                Self::save_wakatime_state_locked(&conn, &state)?;
                return Ok(WakaTimeFlushResult {
                    ok: true,
                    sent: 0,
                    remaining: 0,
                    error: None,
                });
            }
            let mut stmt = conn.prepare(
                "SELECT id, project, entity, source, timestamp_ms
                 FROM wakatime_heartbeats
                 WHERE sent_at_ms IS NULL
                 ORDER BY timestamp_ms ASC
                 LIMIT 25",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok(WakaTimeHeartbeat {
                    id: r.get(0)?,
                    project: r.get(1)?,
                    entity: r.get(2)?,
                    source: r.get(3)?,
                    timestamp_ms: u64::try_from(r.get::<_, i64>(4)?).unwrap_or(0),
                })
            })?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row?);
            }
            (items, total_pending)
        };

        let payload: Vec<serde_json::Value> = batch
            .iter()
            .map(|hb| {
                serde_json::json!({
                    "entity": if hb.entity.is_empty() { "session" } else { hb.entity.as_str() },
                    "type": "file",
                    "category": "coding",
                    "time": (hb.timestamp_ms as f64) / 1000.0,
                    "project": hb.project,
                    "plugin": format!("harpia-studio/1.0 ({})", hb.source),
                    "is_write": false,
                })
            })
            .collect();

        let auth_header = build_wakatime_auth_header(&auth);
        let send_outcome = run_async(async move {
            let client = build_https_client(20)?;
            let resp = client
                .post(WAKATIME_HEARTBEATS_BULK_URL)
                .header(reqwest::header::AUTHORIZATION, auth_header.as_str())
                .json(&payload)
                .send()
                .await
                .map_err(|e| ConnectorError::Http(format!("wakatime flush request failed: {e}")))?;
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            Ok((status.as_u16(), body))
        });

        match send_outcome {
            Ok((status_code, _body)) if (200..300).contains(&status_code) => {
                let flushed_at = now_ms();
                let sent_count = batch.len();
                let remaining = {
                    let conn = self.conn.lock().map_err(|_| ConnectorError::LockPoisoned)?;
                    let flushed_i64 = i64::try_from(flushed_at).unwrap_or(0);
                    for hb in &batch {
                        conn.execute(
                            "UPDATE wakatime_heartbeats SET sent_at_ms = ?1 WHERE id = ?2",
                            params![flushed_i64, hb.id],
                        )?;
                    }
                    let mut state = Self::load_wakatime_state_locked(&conn)?;
                    state.last_flushed_at_ms = Some(flushed_at);
                    state.last_error = None;
                    Self::save_wakatime_state_locked(&conn, &state)?;
                    Self::count_pending_wakatime_heartbeats_locked(&conn)?
                };
                Ok(WakaTimeFlushResult {
                    ok: true,
                    sent: sent_count,
                    remaining,
                    error: None,
                })
            }
            Ok((status_code, body)) => {
                let detail = summarize_remote_error(&body);
                let msg = if detail.is_empty() {
                    format!("WakaTime bulk heartbeats returned HTTP {status_code}")
                } else {
                    format!("WakaTime bulk heartbeats returned HTTP {status_code}: {detail}")
                };
                let _ = self.set_wakatime_last_error(Some(msg.clone()));
                Ok(WakaTimeFlushResult {
                    ok: false,
                    sent: 0,
                    remaining: total_pending,
                    error: Some(msg),
                })
            }
            Err(err) => {
                let msg = err.to_string();
                let _ = self.set_wakatime_last_error(Some(msg.clone()));
                Ok(WakaTimeFlushResult {
                    ok: false,
                    sent: 0,
                    remaining: total_pending,
                    error: Some(msg),
                })
            }
        }
    }

    pub fn wakatime_health_check(&self) -> Result<WakaTimeHealthResult, ConnectorError> {
        let Some(auth) = self.load_wakatime_auth()? else {
            return Ok(WakaTimeHealthResult {
                ok: false,
                configured: false,
                status: "unconfigured".to_owned(),
                message: "WakaTime API key or OAuth token is not configured".to_owned(),
            });
        };

        let auth_header = build_wakatime_auth_header(&auth);
        let outcome = run_async(async move {
            let client = build_https_client(15)?;
            let resp = client
                .get(WAKATIME_CURRENT_USER_URL)
                .header(reqwest::header::AUTHORIZATION, auth_header.as_str())
                .send()
                .await
                .map_err(|e| {
                    ConnectorError::Http(format!("wakatime health check request failed: {e}"))
                })?;
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            Ok((status.as_u16(), body))
        });

        match outcome {
            Ok((status_code, body)) if (200..300).contains(&status_code) => {
                let user_label = serde_json::from_str::<serde_json::Value>(&body)
                    .ok()
                    .and_then(|v| {
                        v.get("data")
                            .and_then(|d| {
                                d.get("username")
                                    .or_else(|| d.get("display_name"))
                                    .or_else(|| d.get("email"))
                            })
                            .and_then(|s| s.as_str())
                            .map(str::to_owned)
                    });
                let _ = self.set_wakatime_last_error(None);
                let message = match user_label {
                    Some(name) if !name.trim().is_empty() => {
                        format!("Connected to WakaTime as {name}")
                    }
                    _ => "Connected to WakaTime".to_owned(),
                };
                Ok(WakaTimeHealthResult {
                    ok: true,
                    configured: true,
                    status: "healthy".to_owned(),
                    message,
                })
            }
            Ok((status_code, _)) if status_code == 401 || status_code == 403 => {
                let msg = format!("WakaTime rejected credentials (HTTP {status_code})");
                let _ = self.set_wakatime_last_error(Some(msg.clone()));
                Ok(WakaTimeHealthResult {
                    ok: false,
                    configured: true,
                    status: "unauthorized".to_owned(),
                    message: msg,
                })
            }
            Ok((status_code, body)) => {
                let detail = summarize_remote_error(&body);
                let msg = if detail.is_empty() {
                    format!("WakaTime returned HTTP {status_code}")
                } else {
                    format!("WakaTime returned HTTP {status_code}: {detail}")
                };
                let _ = self.set_wakatime_last_error(Some(msg.clone()));
                Ok(WakaTimeHealthResult {
                    ok: false,
                    configured: true,
                    status: "error".to_owned(),
                    message: msg,
                })
            }
            Err(err) => {
                let msg = err.to_string();
                let _ = self.set_wakatime_last_error(Some(msg.clone()));
                Ok(WakaTimeHealthResult {
                    ok: false,
                    configured: true,
                    status: "error".to_owned(),
                    message: msg,
                })
            }
        }
    }

    pub fn wakatime_refresh_today(&self) -> Result<WakaTimeStatus, ConnectorError> {
        let Some(auth) = self.load_wakatime_auth()? else {
            return Err(ConnectorError::NotConfigured(
                "wakatime_not_configured".to_owned(),
            ));
        };

        let auth_header = build_wakatime_auth_header(&auth);
        let outcome = run_async(async move {
            let client = build_https_client(15)?;
            let resp = client
                .get(WAKATIME_STATUS_BAR_TODAY_URL)
                .header(reqwest::header::AUTHORIZATION, auth_header.as_str())
                .send()
                .await
                .map_err(|e| {
                    ConnectorError::Http(format!("wakatime status_bar/today request failed: {e}"))
                })?;
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            Ok((status.as_u16(), body))
        })?;

        let (status_code, body) = outcome;
        if !(200..300).contains(&status_code) {
            let detail = summarize_remote_error(&body);
            let msg = if detail.is_empty() {
                format!("WakaTime status_bar/today returned HTTP {status_code}")
            } else {
                format!("WakaTime status_bar/today returned HTTP {status_code}: {detail}")
            };
            let _ = self.set_wakatime_last_error(Some(msg.clone()));
            return Err(ConnectorError::Api(msg));
        }

        let parsed: serde_json::Value = serde_json::from_str(&body).map_err(|e| {
            ConnectorError::Api(format!("invalid WakaTime status_bar/today JSON: {e}"))
        })?;
        let grand_total = parsed.get("data").and_then(|d| d.get("grand_total"));
        let today_seconds = grand_total
            .and_then(|g| g.get("total_seconds"))
            .and_then(|v| v.as_f64())
            .filter(|s| s.is_finite() && *s >= 0.0)
            .map(|s| s.floor() as u64)
            .unwrap_or(0);
        let today_text = grand_total
            .and_then(|g| g.get("text"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("0 secs")
            .to_owned();

        {
            let conn = self.conn.lock().map_err(|_| ConnectorError::LockPoisoned)?;
            let mut state = Self::load_wakatime_state_locked(&conn)?;
            state.today_seconds = today_seconds;
            state.today_text = today_text;
            state.last_error = None;
            Self::save_wakatime_state_locked(&conn, &state)?;
        }

        self.wakatime_status()
    }

    fn linear_graphql(
        &self,
        query: &str,
        variables: serde_json::Value,
        timeout_secs: u64,
    ) -> Result<serde_json::Value, ConnectorError> {
        let Some(auth) = self.load_linear_auth()? else {
            return Err(ConnectorError::NotConfigured(
                "linear_not_configured".to_owned(),
            ));
        };
        let auth_header = build_linear_auth_header(&auth);
        let body = serde_json::json!({
            "query": query,
            "variables": variables,
        });

        let (status_code, resp_text) = run_async(async move {
            let client = build_https_client(timeout_secs)?;
            let resp = client
                .post(LINEAR_GRAPHQL_ENDPOINT)
                .header(reqwest::header::AUTHORIZATION, auth_header.as_str())
                .json(&body)
                .send()
                .await
                .map_err(|e| ConnectorError::Http(format!("linear graphql request failed: {e}")))?;
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            Ok((status.as_u16(), text))
        })?;

        if !(200..300).contains(&status_code) {
            let detail = summarize_remote_error(&resp_text);
            let msg = if detail.is_empty() {
                format!("Linear API returned HTTP {status_code}")
            } else {
                format!("Linear API returned HTTP {status_code}: {detail}")
            };
            return Err(ConnectorError::Api(msg));
        }

        let parsed: serde_json::Value = serde_json::from_str(&resp_text)
            .map_err(|e| ConnectorError::Api(format!("invalid Linear GraphQL JSON: {e}")))?;
        if let Some(errors) = parsed.get("errors").and_then(|e| e.as_array())
            && !errors.is_empty()
        {
            let msgs: Vec<String> = errors
                .iter()
                .filter_map(|e| e.get("message").and_then(|m| m.as_str()).map(str::to_owned))
                .collect();
            let joined = if msgs.is_empty() {
                "Linear GraphQL returned errors".to_owned()
            } else {
                msgs.join("; ")
            };
            return Err(ConnectorError::Api(joined));
        }

        Ok(parsed
            .get("data")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({})))
    }

    pub fn linear_status(&self) -> Result<LinearStatusResult, ConnectorError> {
        let auth_mode = {
            let conn = self.conn.lock().map_err(|_| ConnectorError::LockPoisoned)?;
            if Self::has_sealed_credential_locked(&conn, CRED_LINEAR_API_KEY)? {
                "api_key"
            } else if Self::has_sealed_credential_locked(&conn, CRED_LINEAR_OAUTH_TOKEN)? {
                "oauth"
            } else {
                "none"
            }
        };

        if auth_mode == "none" {
            return Ok(LinearStatusResult {
                configured: false,
                auth_mode: "none".to_owned(),
                viewer_name: None,
                viewer_email: None,
            });
        }

        let (viewer_name, viewer_email) = match self.linear_graphql(
            "query Viewer { viewer { id name email } }",
            serde_json::json!({}),
            8,
        ) {
            Ok(data) => {
                let viewer = data.get("viewer");
                let name = viewer
                    .and_then(|v| v.get("name"))
                    .and_then(|s| s.as_str())
                    .map(str::to_owned);
                let email = viewer
                    .and_then(|v| v.get("email"))
                    .and_then(|s| s.as_str())
                    .map(str::to_owned);
                (name, email)
            }
            Err(_) => (None, None),
        };

        Ok(LinearStatusResult {
            configured: true,
            auth_mode: auth_mode.to_owned(),
            viewer_name,
            viewer_email,
        })
    }

    pub fn linear_set_api_key(&self, api_key: &str) -> Result<LinearStatusResult, ConnectorError> {
        let clean = validate_secret_input(api_key, "linear api key")?;
        self.set_sealed_credential(CRED_LINEAR_API_KEY, AAD_LINEAR_API_KEY, &clean)?;
        Ok(LinearStatusResult {
            configured: true,
            auth_mode: "api_key".to_owned(),
            viewer_name: None,
            viewer_email: None,
        })
    }

    pub fn linear_clear_api_key(&self) -> Result<LinearStatusResult, ConnectorError> {
        self.clear_sealed_credential(CRED_LINEAR_API_KEY)?;
        let has_oauth = {
            let conn = self.conn.lock().map_err(|_| ConnectorError::LockPoisoned)?;
            Self::has_sealed_credential_locked(&conn, CRED_LINEAR_OAUTH_TOKEN)?
        };
        Ok(LinearStatusResult {
            configured: has_oauth,
            auth_mode: if has_oauth { "oauth" } else { "none" }.to_owned(),
            viewer_name: None,
            viewer_email: None,
        })
    }

    pub fn linear_list_teams(&self) -> Result<serde_json::Value, ConnectorError> {
        let data = self.linear_graphql(
            "query ListTeams { teams(first: 100) { nodes { id key name description } } }",
            serde_json::json!({}),
            20,
        )?;
        Ok(data
            .get("teams")
            .and_then(|t| t.get("nodes"))
            .cloned()
            .unwrap_or_else(|| serde_json::json!([])))
    }

    pub fn linear_list_states(
        &self,
        team_id: Option<&str>,
    ) -> Result<serde_json::Value, ConnectorError> {
        let clean_team = team_id.map(str::trim).filter(|s| !s.is_empty());
        let variables = if let Some(tid) = clean_team {
            serde_json::json!({ "filter": { "team": { "id": { "eq": tid } } } })
        } else {
            serde_json::json!({})
        };
        let data = self.linear_graphql(
            "query ListStates($filter: WorkflowStateFilter) {
               workflowStates(first: 100, filter: $filter) {
                 nodes { id name color type position team { id key name } }
               }
             }",
            variables,
            20,
        )?;
        Ok(data
            .get("workflowStates")
            .and_then(|s| s.get("nodes"))
            .cloned()
            .unwrap_or_else(|| serde_json::json!([])))
    }

    pub fn linear_list_issues(
        &self,
        team_id: Option<&str>,
        state_id: Option<&str>,
        query: Option<&str>,
        limit: Option<u32>,
    ) -> Result<serde_json::Value, ConnectorError> {
        self.linear_list_issues_filtered(team_id, state_id, query, None, None, limit)
    }

    pub fn linear_list_issues_filtered(
        &self,
        team_id: Option<&str>,
        state_id: Option<&str>,
        query: Option<&str>,
        filter_preset: Option<&str>,
        attribute_filter: Option<&LinearAttributeFilter>,
        limit: Option<u32>,
    ) -> Result<serde_json::Value, ConnectorError> {
        let first = limit.unwrap_or(50).clamp(1, 100);
        let filter =
            build_linear_issue_filter(team_id, state_id, query, filter_preset, attribute_filter)?;

        let variables = if filter.is_empty() {
            serde_json::json!({ "first": first })
        } else {
            serde_json::json!({ "first": first, "filter": serde_json::Value::Object(filter) })
        };

        let gql = format!(
            "query ListIssues($first: Int!, $filter: IssueFilter) {{
               issues(first: $first, filter: $filter, orderBy: updatedAt) {{
                 nodes {{ {LINEAR_ISSUE_FIELDS} }}
               }}
             }}"
        );
        let data = self.linear_graphql(&gql, variables, 20)?;
        Ok(data
            .get("issues")
            .and_then(|i| i.get("nodes"))
            .cloned()
            .unwrap_or_else(|| serde_json::json!([])))
    }

    pub fn linear_search_issues(
        &self,
        query: &str,
        filter_preset: Option<&str>,
        attribute_filter: Option<&LinearAttributeFilter>,
        limit: Option<u32>,
    ) -> Result<serde_json::Value, ConnectorError> {
        let clean_query = query.trim();
        let first = limit.unwrap_or(50).clamp(1, 100);
        if clean_query.is_empty() {
            return self.linear_list_issues_filtered(
                None,
                None,
                None,
                filter_preset,
                attribute_filter,
                Some(first),
            );
        }

        let filter = build_linear_issue_filter(None, None, None, filter_preset, attribute_filter)?;
        let variables = if filter.is_empty() {
            serde_json::json!({ "term": clean_query, "first": first })
        } else {
            serde_json::json!({
                "term": clean_query,
                "first": first,
                "filter": serde_json::Value::Object(filter),
            })
        };

        let gql = format!(
            "query SearchIssues($term: String!, $first: Int!, $filter: IssueFilter) {{
               searchIssues(term: $term, first: $first, filter: $filter) {{
                 nodes {{ {LINEAR_ISSUE_FIELDS} }}
               }}
             }}"
        );
        let data = self.linear_graphql(&gql, variables, 20)?;
        Ok(data
            .get("searchIssues")
            .and_then(|i| i.get("nodes"))
            .cloned()
            .unwrap_or_else(|| serde_json::json!([])))
    }

    pub fn linear_get_issue(&self, issue_id: &str) -> Result<serde_json::Value, ConnectorError> {
        let clean_id = issue_id.trim();
        if clean_id.is_empty() {
            return Err(ConnectorError::InvalidInput(
                "issue_id is required".to_owned(),
            ));
        }
        let gql = format!(
            "query GetIssue($id: String!) {{
               issue(id: $id) {{
                 {LINEAR_ISSUE_FIELDS}
                 parent {{ id identifier title }}
                 children(first: 25) {{ nodes {{ id identifier title state {{ id name color type }} }} }}
               }}
             }}"
        );
        let data = self.linear_graphql(&gql, serde_json::json!({ "id": clean_id }), 20)?;
        Ok(data
            .get("issue")
            .cloned()
            .unwrap_or(serde_json::Value::Null))
    }

    pub fn linear_issue_comments(
        &self,
        issue_id: &str,
    ) -> Result<serde_json::Value, ConnectorError> {
        let clean_id = issue_id.trim();
        if clean_id.is_empty() {
            return Err(ConnectorError::InvalidInput(
                "issue_id is required".to_owned(),
            ));
        }
        let data = self.linear_graphql(
            "query IssueComments($id: String!) {
               issue(id: $id) {
                 comments(first: 100) {
                   nodes {
                     id
                     body
                     url
                     createdAt
                     updatedAt
                     user { id name displayName email avatarUrl }
                   }
                 }
               }
             }",
            serde_json::json!({ "id": clean_id }),
            20,
        )?;
        Ok(data
            .get("issue")
            .and_then(|i| i.get("comments"))
            .and_then(|c| c.get("nodes"))
            .cloned()
            .unwrap_or_else(|| serde_json::json!([])))
    }

    pub fn linear_team_labels(&self, team_id: &str) -> Result<serde_json::Value, ConnectorError> {
        let clean_team_id = team_id.trim();
        if clean_team_id.is_empty() {
            return Err(ConnectorError::InvalidInput(
                "team_id is required".to_owned(),
            ));
        }
        let data = self.linear_graphql(
            "query TeamLabels($filter: IssueLabelFilter) {
               issueLabels(first: 100, filter: $filter) {
                 nodes { id name color description isGroup team { id key name } }
               }
             }",
            serde_json::json!({
                "filter": {
                    "or": [
                        { "team": { "id": { "eq": clean_team_id } } },
                        { "team": { "null": true } }
                    ]
                }
            }),
            20,
        )?;
        Ok(data
            .get("issueLabels")
            .and_then(|l| l.get("nodes"))
            .cloned()
            .unwrap_or_else(|| serde_json::json!([])))
    }

    pub fn linear_team_members(&self, team_id: &str) -> Result<serde_json::Value, ConnectorError> {
        let clean_team_id = team_id.trim();
        if clean_team_id.is_empty() {
            return Err(ConnectorError::InvalidInput(
                "team_id is required".to_owned(),
            ));
        }
        let data = self.linear_graphql(
            "query TeamMembers($id: String!) {
               team(id: $id) {
                 members(first: 100) {
                   nodes { id name displayName email avatarUrl active admin }
                 }
               }
             }",
            serde_json::json!({ "id": clean_team_id }),
            20,
        )?;
        Ok(data
            .get("team")
            .and_then(|t| t.get("members"))
            .and_then(|m| m.get("nodes"))
            .cloned()
            .unwrap_or_else(|| serde_json::json!([])))
    }

    pub fn linear_list_projects(
        &self,
        team_id: Option<&str>,
    ) -> Result<serde_json::Value, ConnectorError> {
        let clean_team = team_id.map(str::trim).filter(|s| !s.is_empty());
        if let Some(tid) = clean_team {
            let gql = format!(
                "query TeamProjects($id: String!) {{
                   team(id: $id) {{
                     projects(first: 100) {{
                       nodes {{ {LINEAR_PROJECT_FIELDS} }}
                     }}
                   }}
                 }}"
            );
            let data = self.linear_graphql(&gql, serde_json::json!({ "id": tid }), 20)?;
            Ok(data
                .get("team")
                .and_then(|t| t.get("projects"))
                .and_then(|p| p.get("nodes"))
                .cloned()
                .unwrap_or_else(|| serde_json::json!([])))
        } else {
            let gql = format!(
                "query ListProjects {{
                   projects(first: 100) {{
                     nodes {{ {LINEAR_PROJECT_FIELDS} }}
                   }}
                 }}"
            );
            let data = self.linear_graphql(&gql, serde_json::json!({}), 20)?;
            Ok(data
                .get("projects")
                .and_then(|p| p.get("nodes"))
                .cloned()
                .unwrap_or_else(|| serde_json::json!([])))
        }
    }

    pub fn linear_get_project(
        &self,
        project_id: &str,
    ) -> Result<serde_json::Value, ConnectorError> {
        let clean_id = project_id.trim();
        if clean_id.is_empty() {
            return Err(ConnectorError::InvalidInput(
                "project_id is required".to_owned(),
            ));
        }
        let gql = format!(
            "query GetProject($id: String!) {{
               project(id: $id) {{ {LINEAR_PROJECT_FIELDS} }}
             }}"
        );
        let data = self.linear_graphql(&gql, serde_json::json!({ "id": clean_id }), 20)?;
        Ok(data
            .get("project")
            .cloned()
            .unwrap_or(serde_json::Value::Null))
    }

    pub fn linear_create_project(
        &self,
        name: &str,
        team_ids: &[String],
        description: Option<&str>,
    ) -> Result<serde_json::Value, ConnectorError> {
        let clean_name = name.trim();
        let clean_teams: Vec<String> = team_ids
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .collect();
        if clean_name.is_empty() || clean_teams.is_empty() {
            return Err(ConnectorError::InvalidInput(
                "project name and at least one team_id are required".to_owned(),
            ));
        }
        let mut input = serde_json::Map::new();
        input.insert("name".to_owned(), serde_json::json!(clean_name));
        input.insert("teamIds".to_owned(), serde_json::json!(clean_teams));
        if let Some(desc) = description.map(str::trim).filter(|s| !s.is_empty()) {
            input.insert("description".to_owned(), serde_json::json!(desc));
        }
        let gql = format!(
            "mutation CreateProject($input: ProjectCreateInput!) {{
               projectCreate(input: $input) {{
                 success
                 project {{ {LINEAR_PROJECT_FIELDS} }}
               }}
             }}"
        );
        let data = self.linear_graphql(
            &gql,
            serde_json::json!({ "input": serde_json::Value::Object(input) }),
            20,
        )?;
        let result = data
            .get("projectCreate")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({}));
        if result.get("success").and_then(|v| v.as_bool()) != Some(true) {
            return Err(ConnectorError::Api(
                "Linear projectCreate did not report success".to_owned(),
            ));
        }
        Ok(result)
    }

    pub fn linear_list_project_issues(
        &self,
        project_id: &str,
        limit: Option<u32>,
    ) -> Result<serde_json::Value, ConnectorError> {
        let clean_id = project_id.trim();
        if clean_id.is_empty() {
            return Err(ConnectorError::InvalidInput(
                "project_id is required".to_owned(),
            ));
        }
        let first = limit.unwrap_or(50).clamp(1, 100);
        let gql = format!(
            "query ProjectIssues($id: String!, $first: Int!) {{
               project(id: $id) {{
                 issues(first: $first, orderBy: updatedAt) {{
                   nodes {{ {LINEAR_ISSUE_FIELDS} }}
                 }}
               }}
             }}"
        );
        let data = self.linear_graphql(
            &gql,
            serde_json::json!({ "id": clean_id, "first": first }),
            20,
        )?;
        Ok(data
            .get("project")
            .and_then(|p| p.get("issues"))
            .and_then(|i| i.get("nodes"))
            .cloned()
            .unwrap_or_else(|| serde_json::json!([])))
    }

    pub fn linear_list_custom_views(&self) -> Result<serde_json::Value, ConnectorError> {
        let gql = format!(
            "query ListCustomViews {{
               customViews(first: 100) {{
                 nodes {{ {LINEAR_CUSTOM_VIEW_FIELDS} }}
               }}
             }}"
        );
        let data = self.linear_graphql(&gql, serde_json::json!({}), 20)?;
        Ok(data
            .get("customViews")
            .and_then(|v| v.get("nodes"))
            .cloned()
            .unwrap_or_else(|| serde_json::json!([])))
    }

    pub fn linear_get_custom_view(
        &self,
        view_id: &str,
    ) -> Result<serde_json::Value, ConnectorError> {
        let clean_id = view_id.trim();
        if clean_id.is_empty() {
            return Err(ConnectorError::InvalidInput(
                "view_id is required".to_owned(),
            ));
        }
        let gql = format!(
            "query GetCustomView($id: String!) {{
               customView(id: $id) {{ {LINEAR_CUSTOM_VIEW_FIELDS} }}
             }}"
        );
        let data = self.linear_graphql(&gql, serde_json::json!({ "id": clean_id }), 20)?;
        Ok(data
            .get("customView")
            .cloned()
            .unwrap_or(serde_json::Value::Null))
    }

    pub fn linear_list_custom_view_issues(
        &self,
        view_id: &str,
        limit: Option<u32>,
    ) -> Result<serde_json::Value, ConnectorError> {
        let clean_id = view_id.trim();
        if clean_id.is_empty() {
            return Err(ConnectorError::InvalidInput(
                "view_id is required".to_owned(),
            ));
        }
        let first = limit.unwrap_or(50).clamp(1, 100);
        let gql = format!(
            "query CustomViewIssues($id: String!, $first: Int!) {{
               customView(id: $id) {{
                 issues(first: $first, orderBy: updatedAt) {{
                   nodes {{ {LINEAR_ISSUE_FIELDS} }}
                 }}
               }}
             }}"
        );
        let data = self.linear_graphql(
            &gql,
            serde_json::json!({ "id": clean_id, "first": first }),
            20,
        )?;
        Ok(data
            .get("customView")
            .and_then(|v| v.get("issues"))
            .and_then(|i| i.get("nodes"))
            .cloned()
            .unwrap_or_else(|| serde_json::json!([])))
    }

    pub fn linear_list_custom_view_projects(
        &self,
        view_id: &str,
        limit: Option<u32>,
    ) -> Result<serde_json::Value, ConnectorError> {
        let clean_id = view_id.trim();
        if clean_id.is_empty() {
            return Err(ConnectorError::InvalidInput(
                "view_id is required".to_owned(),
            ));
        }
        let first = limit.unwrap_or(50).clamp(1, 100);
        let gql = format!(
            "query CustomViewProjects($id: String!, $first: Int!) {{
               customView(id: $id) {{
                 projects(first: $first) {{
                   nodes {{ {LINEAR_PROJECT_FIELDS} }}
                 }}
               }}
             }}"
        );
        let data = self.linear_graphql(
            &gql,
            serde_json::json!({ "id": clean_id, "first": first }),
            20,
        )?;
        Ok(data
            .get("customView")
            .and_then(|v| v.get("projects"))
            .and_then(|p| p.get("nodes"))
            .cloned()
            .unwrap_or_else(|| serde_json::json!([])))
    }

    pub fn linear_create_issue(
        &self,
        title: &str,
        description: Option<&str>,
        team_id: &str,
        priority: Option<i32>,
        due_date: Option<&str>,
        state_id: Option<&str>,
    ) -> Result<serde_json::Value, ConnectorError> {
        let clean_title = title.trim();
        let clean_team_id = team_id.trim();
        if clean_title.is_empty() || clean_team_id.is_empty() {
            return Err(ConnectorError::InvalidInput(
                "title and team_id are required".to_owned(),
            ));
        }
        if let Some(p) = priority
            && !(0..=4).contains(&p)
        {
            return Err(ConnectorError::InvalidInput(
                "priority must be between 0 and 4".to_owned(),
            ));
        }

        let mut input = serde_json::Map::new();
        input.insert("title".to_owned(), serde_json::json!(clean_title));
        input.insert("teamId".to_owned(), serde_json::json!(clean_team_id));
        if let Some(desc) = description {
            input.insert("description".to_owned(), serde_json::json!(desc));
        }
        if let Some(p) = priority {
            input.insert("priority".to_owned(), serde_json::json!(p));
        }
        if let Some(due) = due_date.map(str::trim).filter(|s| !s.is_empty()) {
            input.insert("dueDate".to_owned(), serde_json::json!(due));
        }
        if let Some(sid) = state_id.map(str::trim).filter(|s| !s.is_empty()) {
            input.insert("stateId".to_owned(), serde_json::json!(sid));
        }

        let data = self.linear_graphql(
            "mutation CreateIssue($input: IssueCreateInput!) {
               issueCreate(input: $input) {
                 success
                 issue {
                   id
                   identifier
                   title
                   description
                   priority
                   dueDate
                   url
                   state { id name color type }
                   team { id key name }
                 }
               }
             }",
            serde_json::json!({ "input": serde_json::Value::Object(input) }),
            20,
        )?;

        let result = data
            .get("issueCreate")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({}));
        if result.get("success").and_then(|v| v.as_bool()) != Some(true) {
            return Err(ConnectorError::Api(
                "Linear issueCreate did not report success".to_owned(),
            ));
        }
        Ok(result)
    }

    pub fn linear_update_issue(
        &self,
        issue_id: &str,
        title: Option<&str>,
        description: Option<&str>,
        state_id: Option<&str>,
        priority: Option<i32>,
        due_date: Option<&str>,
    ) -> Result<serde_json::Value, ConnectorError> {
        let clean_issue_id = issue_id.trim();
        if clean_issue_id.is_empty() {
            return Err(ConnectorError::InvalidInput(
                "issue_id is required".to_owned(),
            ));
        }
        if let Some(p) = priority
            && !(0..=4).contains(&p)
        {
            return Err(ConnectorError::InvalidInput(
                "priority must be between 0 and 4".to_owned(),
            ));
        }

        let mut input = serde_json::Map::new();
        if let Some(t) = title.map(str::trim).filter(|s| !s.is_empty()) {
            input.insert("title".to_owned(), serde_json::json!(t));
        }
        if let Some(desc) = description {
            input.insert("description".to_owned(), serde_json::json!(desc));
        }
        if let Some(sid) = state_id.map(str::trim).filter(|s| !s.is_empty()) {
            input.insert("stateId".to_owned(), serde_json::json!(sid));
        }
        if let Some(p) = priority {
            input.insert("priority".to_owned(), serde_json::json!(p));
        }
        if let Some(due) = due_date.map(str::trim).filter(|s| !s.is_empty()) {
            input.insert("dueDate".to_owned(), serde_json::json!(due));
        }
        if input.is_empty() {
            return Err(ConnectorError::InvalidInput(
                "at least one field must be provided to update an issue".to_owned(),
            ));
        }

        let data = self.linear_graphql(
            "mutation UpdateIssue($id: String!, $input: IssueUpdateInput!) {
               issueUpdate(id: $id, input: $input) {
                 success
                 issue {
                   id
                   identifier
                   title
                   description
                   priority
                   dueDate
                   url
                   state { id name color type }
                   team { id key name }
                 }
               }
             }",
            serde_json::json!({
                "id": clean_issue_id,
                "input": serde_json::Value::Object(input),
            }),
            20,
        )?;

        let result = data
            .get("issueUpdate")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({}));
        if result.get("success").and_then(|v| v.as_bool()) != Some(true) {
            return Err(ConnectorError::Api(
                "Linear issueUpdate did not report success".to_owned(),
            ));
        }
        Ok(result)
    }

    pub fn linear_add_comment(
        &self,
        issue_id: &str,
        body: &str,
    ) -> Result<serde_json::Value, ConnectorError> {
        let clean_issue_id = issue_id.trim();
        let clean_body = body.trim();
        if clean_issue_id.is_empty() || clean_body.is_empty() {
            return Err(ConnectorError::InvalidInput(
                "issue_id and body are required".to_owned(),
            ));
        }

        let data = self.linear_graphql(
            "mutation AddComment($input: CommentCreateInput!) {
               commentCreate(input: $input) {
                 success
                 comment {
                   id
                   body
                   url
                   createdAt
                   user { id name email }
                 }
               }
             }",
            serde_json::json!({
                "input": {
                    "issueId": clean_issue_id,
                    "body": clean_body,
                }
            }),
            20,
        )?;

        let result = data
            .get("commentCreate")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({}));
        if result.get("success").and_then(|v| v.as_bool()) != Some(true) {
            return Err(ConnectorError::Api(
                "Linear commentCreate did not report success".to_owned(),
            ));
        }
        Ok(result)
    }
}

/// Spawns a lightweight background loop that sleeps `relay_interval_seconds.clamp(30, 3600)`
/// and, when relay mode is enabled and not paused, picks the next relay project, queues a
/// heartbeat, and flushes pending heartbeats.
pub fn spawn_wakatime_relay_scheduler(store: Arc<ConnectorStore>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            let store_for_status = Arc::clone(&store);
            let sleep_secs = tokio::task::spawn_blocking(move || {
                store_for_status
                    .wakatime_status()
                    .map(|s| {
                        if s.relay.enabled && !s.paused {
                            s.relay.interval_seconds.clamp(30, 3600)
                        } else {
                            30
                        }
                    })
                    .unwrap_or(60)
            })
            .await
            .unwrap_or(60);

            tokio::time::sleep(Duration::from_secs(sleep_secs)).await;

            let store_for_tick = Arc::clone(&store);
            let tick_outcome =
                tokio::task::spawn_blocking(move || store_for_tick.run_wakatime_relay_tick()).await;
            if let Ok(Err(err)) = tick_outcome {
                tracing::warn!("wakatime relay scheduler tick failed: {err}");
            }
        }
    })
}

fn summarize_remote_error(body: &str) -> String {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Ok(json) = serde_json::from_str::<serde_json::Value>(trimmed) {
        if let Some(msg) = json
            .get("error")
            .or_else(|| json.get("message"))
            .and_then(|v| v.as_str())
        {
            return msg.chars().take(240).collect();
        }
        if let Some(errs) = json.get("errors").and_then(|v| v.as_array()) {
            let joined: Vec<&str> = errs
                .iter()
                .filter_map(|e| e.get("message").and_then(|m| m.as_str()))
                .collect();
            if !joined.is_empty() {
                return joined.join("; ").chars().take(240).collect();
            }
        }
    }
    trimmed.chars().take(240).collect()
}

fn map_issue_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<TrackerIssue> {
    Ok(TrackerIssue {
        id: r.get(0)?,
        workspace_config_id: r.get(1)?,
        provider: provider_from_str(&r.get::<_, String>(2)?),
        key: r.get(3)?,
        title: r.get(4)?,
        description_md: r.get(5)?,
        state: r.get(6)?,
        updated_at_ms: u64::try_from(r.get::<_, i64>(7)?).unwrap_or(0),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jira_adf_unclosed_fence_ordered_list_wakatime_sections_and_upsert_work() {
        let md = "# Release Notes\n\nSummary.\n\n- Item A\n\n```\ncargo test";
        let adf = markdown_to_jira_adf(md);
        let back = jira_adf_to_markdown(&adf);
        assert!(back.contains("# Release Notes"));
        assert!(back.contains("cargo test"));

        let ordered = serde_json::json!({
            "version": 1,
            "type": "doc",
            "content": [{
                "type": "orderedList",
                "content": [
                    { "type": "listItem", "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": "First" }] }] },
                    { "type": "listItem", "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": "Second" }] }] }
                ]
            }]
        });
        assert_eq!(jira_adf_to_markdown(&ordered), "1. First\n2. Second");

        // .wakatime.cfg preserves [projectmap] and rejects newline injection
        let cfg_raw =
            "[settings]\napi_url = https://api.wakatime.com/api/v1\n[projectmap]\n/repo = harpia\n";
        let parsed = parse_wakatime_cfg(cfg_raw);
        let serialized = serialize_wakatime_cfg(&parsed).unwrap_or_default();
        assert!(serialized.contains("[projectmap]"));
        assert!(serialized.contains("/repo = harpia"));

        let dir = std::env::temp_dir().join(format!("harpia-conn-{}", uuid::Uuid::new_v4()));
        let store = ConnectorStore::open(dir.join("connectors.db"));
        assert!(store.is_ok());
        let Ok(store) = store else { return };

        // Negative controls: unsafe base_url (IPv6, metadata, RFC1918, loopback, port 0) & raw token rejected
        for bad_url in [
            "http://169.254.169.254/latest",
            "https://[::1]/",
            "https://[::ffff:169.254.169.254]/",
            "https://10.0.0.1/",
            "https://127.0.0.2/",
            "https://localhost./",
            "https://api.linear.app:0/",
        ] {
            assert!(
                store
                    .add_tracker_config(
                        TrackerProvider::Jira,
                        "SSRF",
                        Some(bad_url.to_owned()),
                        "JIRA_TOKEN",
                    )
                    .is_err(),
                "expected SSRF URL to be rejected: {bad_url}"
            );
        }
        assert!(
            store
                .add_tracker_config(
                    TrackerProvider::Linear,
                    "RawSecret",
                    None,
                    "lin_api_secret_1234",
                )
                .is_err()
        );

        let trk = store.add_tracker_config(
            TrackerProvider::Linear,
            "Harpia Team",
            Some("https://api.linear.app".to_owned()),
            "LINEAR_API_TOKEN",
        );
        assert!(trk.is_ok());
        let Ok(trk) = trk else { return };

        // Upsert idempotency on (workspace_config_id, issue_key)
        assert!(
            store
                .upsert_issue(&trk.id, TrackerProvider::Linear, "HAR-7", "v1", "a", "Todo")
                .is_ok()
        );
        let up = store.upsert_issue(&trk.id, TrackerProvider::Linear, "HAR-7", "v2", "b", "Done");
        assert!(up.is_ok_and(|i| i.title == "v2" && i.state == "Done"));
        assert_eq!(
            store.list_issues(Some(&trk.id)).unwrap_or_default().len(),
            1
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn wakatime_sealing_relay_weights_and_linear_not_configured_work() {
        let dir = std::env::temp_dir().join(format!("harpia-conn-1c-{}", uuid::Uuid::new_v4()));
        let db_path = dir.join("connectors.db");
        let store = ConnectorStore::open(db_path.clone());
        assert!(store.is_ok());
        let Ok(store) = store else { return };

        // Unconfigured WakaTime flush and health check fail cleanly without hitting the network.
        assert!(
            store
                .record_wakatime_heartbeat("harpia", "src/main.rs", "relay")
                .is_ok()
        );
        let flush_res = store.wakatime_flush();
        assert!(flush_res.is_ok_and(|r| !r.ok && r.sent == 0 && r.remaining == 1));
        let health_res = store.wakatime_health_check();
        assert!(health_res.is_ok_and(|r| !r.ok && !r.configured && r.status == "unconfigured"));

        // Store WakaTime API key and verify ciphertext (never plaintext) is persisted in SQLite.
        let wt_secret = "waka_secret_test_token_98765";
        let st = store.wakatime_set_api_key(wt_secret);
        assert!(st.is_ok_and(|s| s.configured && s.auth_mode == "api_key"));
        let raw_db = std::fs::read(&db_path).unwrap_or_default();
        assert!(
            !raw_db
                .windows(wt_secret.len())
                .any(|w| w == wt_secret.as_bytes()),
            "plaintext WakaTime secret must never appear in SQLite"
        );

        // Relay config clamps interval_seconds >= 30 and honors weighted rotation.
        let mut weights = BTreeMap::new();
        weights.insert("harpia".to_owned(), 3);
        let relay_st = store.wakatime_set_relay_config(WakaTimeRelayConfig {
            enabled: true,
            interval_seconds: 5,
            organic_rotation: true,
            selected_projects: vec!["harpia".to_owned(), "docs".to_owned()],
            primary_project_weights: weights,
        });
        assert!(relay_st.is_ok_and(|s| s.relay.enabled && s.relay.interval_seconds == 30));

        let mut counts: BTreeMap<String, usize> = BTreeMap::new();
        for _ in 0..8 {
            if let Ok(Some(proj)) = store.wakatime_pick_next_relay_project() {
                *counts.entry(proj).or_insert(0) += 1;
            }
        }
        assert_eq!(counts.get("harpia").copied().unwrap_or(0), 6);
        assert_eq!(counts.get("docs").copied().unwrap_or(0), 2);

        // Pausing stops relay project picks.
        assert!(
            store
                .wakatime_toggle_pause(Some(true))
                .is_ok_and(|s| s.paused)
        );
        assert!(
            store
                .wakatime_pick_next_relay_project()
                .is_ok_and(|p| p.is_none())
        );

        // Linear unconfigured operations fail closed with NotConfigured("linear_not_configured").
        assert!(matches!(
            store.linear_list_teams(),
            Err(ConnectorError::NotConfigured(ref msg)) if msg == "linear_not_configured"
        ));
        assert!(matches!(
            store.linear_create_issue("Task", None, "team-1", None, None, None),
            Err(ConnectorError::NotConfigured(ref msg)) if msg == "linear_not_configured"
        ));

        // Linear API key is sealed via HostSecretStore and cleared cleanly.
        let lin_secret = "lin_api_secret_test_value_12345";
        assert!(
            store
                .linear_set_api_key(lin_secret)
                .is_ok_and(|s| s.configured && s.auth_mode == "api_key")
        );
        let raw_db_after = std::fs::read(&db_path).unwrap_or_default();
        assert!(
            !raw_db_after
                .windows(lin_secret.len())
                .any(|w| w == lin_secret.as_bytes()),
            "plaintext Linear API key must never appear in SQLite"
        );
        assert!(
            store
                .linear_clear_api_key()
                .is_ok_and(|s| !s.configured && s.auth_mode == "none")
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn wakatime_relay_tick_and_linear_extended_operations_validate_and_fail_closed() {
        let dir = std::env::temp_dir().join(format!("harpia-conn-w1c-{}", uuid::Uuid::new_v4()));
        let store_res = ConnectorStore::open(dir.join("connectors.db"));
        assert!(store_res.is_ok());
        let Ok(store_inner) = store_res else { return };
        let store = Arc::new(store_inner);

        // Relay disabled: tick is a no-op
        assert!(store.run_wakatime_relay_tick().is_ok_and(|p| p.is_none()));

        // Enable relay without credentials: tick picks next project and queues heartbeat cleanly
        assert!(
            store
                .wakatime_set_relay_config(WakaTimeRelayConfig {
                    enabled: true,
                    interval_seconds: 9999,
                    organic_rotation: true,
                    selected_projects: vec!["harpia".to_owned()],
                    primary_project_weights: BTreeMap::new(),
                })
                .is_ok()
        );
        assert!(
            store
                .wakatime_status()
                .is_ok_and(|st| st.relay.interval_seconds == 3600)
        );

        assert!(
            store
                .run_wakatime_relay_tick()
                .is_ok_and(|picked| picked.as_deref() == Some("harpia"))
        );
        let hbs_res = store.list_wakatime_heartbeats(10);
        assert!(hbs_res.is_ok_and(|hbs| {
            hbs.len() == 1 && hbs[0].project == "harpia" && hbs[0].source == "relay"
        }));

        // Linear filter builder validates presets and attributes
        let attr = LinearAttributeFilter {
            team_id: Some("team-1".to_owned()),
            state_id: Some("state-1".to_owned()),
            priority: Some(2),
            label_id: Some("lbl-1".to_owned()),
            label_name: None,
            assignee_id: Some("unassigned".to_owned()),
            project_id: Some("proj-1".to_owned()),
        };
        let built_res =
            build_linear_issue_filter(None, None, Some("auth"), Some("completed"), Some(&attr));
        assert!(built_res.is_ok());
        let Ok(built) = built_res else { return };
        assert_eq!(built["team"]["id"]["eq"], "team-1");
        assert_eq!(built["priority"]["eq"], 2);
        assert_eq!(built["project"]["id"]["eq"], "proj-1");
        assert!(
            built["and"]
                .as_array()
                .is_some_and(|and_arr| and_arr.len() == 5)
        );

        assert!(build_linear_issue_filter(None, None, None, Some("bogus"), None).is_err());
        let bad_prio = LinearAttributeFilter {
            priority: Some(9),
            ..Default::default()
        };
        assert!(build_linear_issue_filter(None, None, None, None, Some(&bad_prio)).is_err());

        // Validation rejects empty identifiers before network
        assert!(matches!(
            store.linear_get_issue("  "),
            Err(ConnectorError::InvalidInput(_))
        ));
        assert!(matches!(
            store.linear_issue_comments(""),
            Err(ConnectorError::InvalidInput(_))
        ));
        assert!(matches!(
            store.linear_team_labels(""),
            Err(ConnectorError::InvalidInput(_))
        ));
        assert!(matches!(
            store.linear_team_members(""),
            Err(ConnectorError::InvalidInput(_))
        ));
        assert!(matches!(
            store.linear_get_project(""),
            Err(ConnectorError::InvalidInput(_))
        ));
        assert!(matches!(
            store.linear_create_project("Proj", &[], None),
            Err(ConnectorError::InvalidInput(_))
        ));
        assert!(matches!(
            store.linear_list_project_issues("", None),
            Err(ConnectorError::InvalidInput(_))
        ));
        assert!(matches!(
            store.linear_get_custom_view(""),
            Err(ConnectorError::InvalidInput(_))
        ));
        assert!(matches!(
            store.linear_list_custom_view_issues("", None),
            Err(ConnectorError::InvalidInput(_))
        ));
        assert!(matches!(
            store.linear_list_custom_view_projects("", None),
            Err(ConnectorError::InvalidInput(_))
        ));

        // All new Linear GraphQL operations fail closed when unconfigured
        for outcome in [
            store.linear_get_issue("HAR-1"),
            store.linear_issue_comments("HAR-1"),
            store.linear_team_labels("team-1"),
            store.linear_team_members("team-1"),
            store.linear_list_projects(None),
            store.linear_list_projects(Some("team-1")),
            store.linear_get_project("proj-1"),
            store.linear_create_project("Alpha", &["team-1".to_owned()], Some("desc")),
            store.linear_list_project_issues("proj-1", Some(10)),
            store.linear_list_custom_views(),
            store.linear_get_custom_view("view-1"),
            store.linear_list_custom_view_issues("view-1", Some(10)),
            store.linear_list_custom_view_projects("view-1", Some(10)),
            store.linear_search_issues("auth", Some("assigned"), None, Some(10)),
            store.linear_list_issues_filtered(None, None, None, Some("created"), None, Some(10)),
        ] {
            assert!(matches!(
                outcome,
                Err(ConnectorError::NotConfigured(ref msg)) if msg == "linear_not_configured"
            ));
        }

        // Scheduler spawns and aborts cleanly under Tokio
        let rt_res = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build();
        assert!(rt_res.is_ok());
        if let Ok(rt) = rt_res {
            rt.block_on(async {
                let handle = spawn_wakatime_relay_scheduler(Arc::clone(&store));
                handle.abort();
                let _ = handle.await;
            });
        }

        let _ = std::fs::remove_dir_all(&dir);
    }
}
