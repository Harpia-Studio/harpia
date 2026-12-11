//! AI Vault: Host agent session discovery, SQLite-backed transcript index,
//! full-text search, safe path-fenced deletion, resume preparation, and handoff generation.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

use crate::diagnostics::redact_sensitive_text;
use crate::storage::{SecondarySqliteError, open_secondary_sqlite_checked};

pub const AI_VAULT_SCHEMA_VERSION: u32 = 1;
const MAX_SCAN_DEPTH: usize = 6;
const MAX_SCAN_FILES_PER_ROOT: usize = 500;
const MAX_PARSE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_READ_BYTES: usize = 4 * 1024 * 1024;
const MAX_SEARCH_TEXT_CHARS: usize = 32_768;
const MAX_PREVIEW_MESSAGES: usize = 6;
const MAX_PREVIEW_TEXT_CHARS: usize = 400;
const MAX_FIRST_PROMPT_CHARS: usize = 16_384;
const MAX_HANDOFF_TURNS: usize = 12;
const MAX_HANDOFF_TURN_CHARS: usize = 2_000;

pub const AI_VAULT_RPC_METHODS: &[&str] = &[
    "aiVault.listSessions",
    "aiVault.getFirstUserPrompt",
    "aiVault.resolveSessionTitles",
    "aiVault.deleteSession",
    "aiVault.prepareSessionResume",
    "aiVault.prepareSessionHandoff",
    "aiVault.setSearchEnabled",
    "aiVault.searchStatus",
    "aiVault.getSearchStatus",
    "aiVault.clearSearchIndex",
    "aiVault.searchSessions",
    "aiVault.getScanProgress",
    "aiVault.listSubagentSessions",
];

#[derive(Debug, Error)]
pub enum AiVaultError {
    #[error("database error: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid argument: {0}")]
    InvalidArg(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("path outside allowed session roots: {0}")]
    PathOutsideAllowedRoots(String),
    #[error("unsupported target kind: {0}")]
    UnsupportedTargetKind(String),
    #[error("unsupported ai vault schema version {0} (max {AI_VAULT_SCHEMA_VERSION})")]
    FutureSchemaVersion(u32),
    #[error("lock poisoned")]
    LockPoisoned,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiVaultPreviewMessage {
    pub role: String,
    pub text: String,
    pub timestamp: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiVaultSessionRecord {
    pub id: String,
    pub session_id: String,
    pub title: String,
    pub title_kind: String,
    pub provider: String,
    pub agent: String,
    pub workspace_path: Option<String>,
    pub cwd: Option<String>,
    pub branch: Option<String>,
    pub model: Option<String>,
    pub file_path: String,
    pub first_user_prompt: Option<String>,
    pub last_user_prompt: Option<String>,
    pub message_count: u64,
    pub total_tokens: u64,
    pub byte_size: u64,
    pub created_at: String,
    pub created_at_ms: u64,
    pub updated_at: String,
    pub updated_at_ms: u64,
    pub modified_at: String,
    pub preview_messages: Vec<AiVaultPreviewMessage>,
    pub resume_command: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiVaultScanIssueRecord {
    pub agent: String,
    pub kind: String,
    pub path: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiVaultListResponse {
    pub scan_id: String,
    pub fingerprint: String,
    pub sessions: Vec<AiVaultSessionRecord>,
    pub total: usize,
    pub issues: Vec<AiVaultScanIssueRecord>,
    pub scanned_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiVaultTitleRequest {
    pub agent: Option<String>,
    pub session_id: String,
    pub transcript_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiVaultResolvedTitle {
    pub agent: String,
    pub session_id: String,
    pub title: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiVaultDeleteResult {
    pub ok: bool,
    pub outcome: String,
    pub session_id: String,
    pub file_path: String,
    pub agent: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiVaultResumePlan {
    pub ok: bool,
    pub session_id: String,
    pub provider: String,
    pub cwd: Option<String>,
    pub command: String,
    pub args: Vec<String>,
    pub file_path: String,
    pub use_real_codex_home: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiVaultHandoffPlan {
    pub ok: bool,
    pub session_id: String,
    pub title: String,
    pub provider: String,
    pub cwd: Option<String>,
    pub handoff_markdown: String,
    pub transcript_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiVaultDegradedRoot {
    pub root: Option<String>,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiVaultSearchStatus {
    pub supported_agents: Vec<String>,
    pub supports_qoder_history: bool,
    pub supports_jcode_history: bool,
    pub enabled: bool,
    pub phase: String,
    pub files_indexed: u64,
    pub files_due: u64,
    pub files_failed: u64,
    pub messages_indexed: u64,
    pub degraded_roots: Vec<AiVaultDegradedRoot>,
    pub last_reconcile_at: Option<u64>,
    pub last_sweep_completed_at: Option<u64>,
    pub sessions_by_agent: HashMap<String, u64>,
    pub generation: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiVaultSearchSource {
    pub presence: String,
    pub file_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiVaultSearchEvidence {
    pub snippet: String,
    pub role: String,
    pub timestamp: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiVaultSearchHit {
    pub agent: String,
    pub session_id: String,
    pub title: String,
    pub cwd: Option<String>,
    pub branch: Option<String>,
    pub updated_at: Option<String>,
    pub message_count: u64,
    pub score: f64,
    pub source: AiVaultSearchSource,
    pub evidence: Option<AiVaultSearchEvidence>,
    pub resume_command: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiVaultSearchPage {
    pub cursor: Option<String>,
    pub has_more: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiVaultSearchTruncation {
    pub candidates: bool,
    pub snippets: u64,
    pub query: bool,
    pub freshness: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiVaultSearchResponse {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub hits: Vec<AiVaultSearchHit>,
    pub page: AiVaultSearchPage,
    pub generation: u64,
    pub truncated: AiVaultSearchTruncation,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiVaultScanReadingProgress {
    pub done: usize,
    pub total: usize,
    pub skipped: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiVaultScanAgentProgress {
    pub agent: String,
    pub files: usize,
    pub databases: usize,
    pub walking: bool,
    pub read: AiVaultScanReadingProgress,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiVaultScanProgressSnapshot {
    pub scan_id: String,
    pub stage: String,
    pub agents: Vec<AiVaultScanAgentProgress>,
    pub read: AiVaultScanReadingProgress,
    pub content_bytes_read: u64,
    pub started_at: u64,
    pub settled_at: Option<u64>,
}

#[derive(Debug, Clone)]
struct ParsedTurn {
    role: String,
    text: String,
    timestamp: Option<String>,
}

#[derive(Debug, Clone)]
struct ParsedTranscript {
    session_id: String,
    provider: String,
    title: String,
    title_kind: String,
    workspace_path: Option<String>,
    branch: Option<String>,
    model: Option<String>,
    first_user_prompt: Option<String>,
    last_user_prompt: Option<String>,
    message_count: u64,
    total_tokens: u64,
    created_at_ms: u64,
    updated_at_ms: u64,
    preview_messages: Vec<AiVaultPreviewMessage>,
    search_text: String,
    turns: Vec<ParsedTurn>,
}

#[derive(Debug, Clone)]
struct ScanRoot {
    provider: &'static str,
    path: PathBuf,
}

#[derive(Debug, Clone)]
struct CachedRow {
    session_id: String,
    provider: String,
    title: String,
    title_kind: String,
    workspace_path: Option<String>,
    branch: Option<String>,
    model: Option<String>,
    file_path: String,
    first_user_prompt: Option<String>,
    last_user_prompt: Option<String>,
    message_count: u64,
    total_tokens: u64,
    byte_size: u64,
    created_at_ms: u64,
    updated_at_ms: u64,
    preview_json: String,
    search_text: String,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn epoch_ms_to_iso8601(ms: u64) -> String {
    let secs = ms / 1_000;
    let millis = ms % 1_000;
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

#[cfg(unix)]
fn enforce_file_mode_0600(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn enforce_file_mode_0600(_path: &Path) {}

fn clip_chars(input: &str, max_chars: usize) -> String {
    let trimmed = input.trim();
    let mut out = String::new();
    for (idx, ch) in trimmed.chars().enumerate() {
        if idx >= max_chars {
            out.push_str("...");
            break;
        }
        out.push(ch);
    }
    out
}

fn single_line_summary(input: &str, max_chars: usize) -> String {
    let collapsed = input.split_whitespace().collect::<Vec<_>>().join(" ");
    clip_chars(&collapsed, max_chars)
}

fn normalize_path_slashes(raw: &str) -> String {
    let mut s = raw.trim().replace('\\', "/");
    while s.len() > 1 && s.ends_with('/') && !s.ends_with(":/") {
        s.pop();
    }
    s
}

fn supported_agents_list() -> Vec<String> {
    vec![
        "claude".to_owned(),
        "codex".to_owned(),
        "gemini".to_owned(),
        "cursor".to_owned(),
        "opencode".to_owned(),
        "opencode2".to_owned(),
        "antigravity".to_owned(),
    ]
}

fn normalize_agent_for_ui(provider: &str) -> String {
    let low = provider.trim().to_ascii_lowercase();
    match low.as_str() {
        "claude" | "claude-code" => "claude".to_owned(),
        "codex" => "codex".to_owned(),
        "gemini" => "gemini".to_owned(),
        "cursor" => "cursor".to_owned(),
        "opencode" => "opencode".to_owned(),
        "opencode2" => "opencode2".to_owned(),
        "antigravity" => "antigravity".to_owned(),
        _ => "claude".to_owned(),
    }
}

fn build_resume_command_spec(provider: &str, session_id: &str) -> (String, Vec<String>, String) {
    let low = provider.trim().to_ascii_lowercase();
    match low.as_str() {
        "codex" => (
            "codex".to_owned(),
            vec!["resume".to_owned(), session_id.to_owned()],
            format!("codex resume {session_id}"),
        ),
        "gemini" => (
            "gemini".to_owned(),
            vec!["--resume".to_owned(), session_id.to_owned()],
            format!("gemini --resume {session_id}"),
        ),
        "opencode" | "opencode2" => (
            "opencode".to_owned(),
            vec!["--session".to_owned(), session_id.to_owned()],
            format!("opencode --session {session_id}"),
        ),
        _ => (
            "claude".to_owned(),
            vec!["--resume".to_owned(), session_id.to_owned()],
            format!("claude --resume {session_id}"),
        ),
    }
}

fn is_allowed_transcript_extension(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase())
            .as_deref(),
        Some("jsonl" | "json" | "md" | "txt")
    )
}

fn read_bounded_file(path: &Path, max_bytes: usize) -> Result<String, std::io::Error> {
    let file = fs::File::open(path)?;
    let mut handle = file.take(u64::try_from(max_bytes).unwrap_or(u64::MAX));
    let mut buf = Vec::new();
    handle.read_to_end(&mut buf)?;
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

fn extract_text_from_content_value(val: &serde_json::Value) -> String {
    match val {
        serde_json::Value::String(s) => s.trim().to_owned(),
        serde_json::Value::Array(items) => {
            let mut parts = Vec::new();
            for item in items {
                if let Some(s) = item.as_str() {
                    let t = s.trim();
                    if !t.is_empty() {
                        parts.push(t.to_owned());
                    }
                    continue;
                }
                if let Some(obj) = item.as_object() {
                    let block_type = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
                    if matches!(
                        block_type,
                        "text" | "input_text" | "output_text" | "markdown" | ""
                    ) && let Some(t) = obj
                        .get("text")
                        .or_else(|| obj.get("content"))
                        .and_then(|v| v.as_str())
                    {
                        let trimmed = t.trim();
                        if !trimmed.is_empty() {
                            parts.push(trimmed.to_owned());
                        }
                    }
                }
            }
            parts.join("\n")
        }
        serde_json::Value::Object(obj) => obj
            .get("text")
            .or_else(|| obj.get("content"))
            .map(extract_text_from_content_value)
            .unwrap_or_default(),
        _ => String::new(),
    }
}

fn parse_timestamp_ms(val: Option<&serde_json::Value>) -> Option<u64> {
    let v = val?;
    if let Some(n) = v.as_u64() {
        return Some(if n < 10_000_000_000 { n * 1000 } else { n });
    }
    if let Some(f) = v.as_f64()
        && f.is_finite()
        && f >= 0.0
    {
        let n = f as u64;
        return Some(if n < 10_000_000_000 { n * 1000 } else { n });
    }
    None
}

fn parse_timestamp_iso(val: Option<&serde_json::Value>) -> Option<String> {
    let v = val?;
    if let Some(s) = v.as_str() {
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_owned());
        }
    }
    parse_timestamp_ms(Some(v)).map(epoch_ms_to_iso8601)
}

fn infer_session_id_from_path(path: &Path) -> String {
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("session");
    stem.to_owned()
}

fn infer_provider_for_profile_session(path: &Path, default_provider: &str) -> String {
    let lower_path = path.to_string_lossy().to_ascii_lowercase();
    if lower_path.contains("codex") {
        "codex".to_owned()
    } else if lower_path.contains("gemini") {
        "gemini".to_owned()
    } else if lower_path.contains("claude") {
        "claude".to_owned()
    } else {
        default_provider.to_owned()
    }
}

fn parse_transcript_file(
    path: &Path,
    default_provider: &str,
    mtime_ms: u64,
    ctime_ms: u64,
) -> Result<ParsedTranscript, std::io::Error> {
    let raw = read_bounded_file(path, MAX_READ_BYTES)?;
    let mut session_id = infer_session_id_from_path(path);
    let mut provider = infer_provider_for_profile_session(path, default_provider);
    let mut explicit_title: Option<String> = None;
    let mut workspace_path: Option<String> = None;
    let mut branch: Option<String> = None;
    let mut model: Option<String> = None;
    let mut total_tokens: u64 = 0;
    let mut created_at_ms = ctime_ms;
    let mut updated_at_ms = mtime_ms;
    let mut turns: Vec<ParsedTurn> = Vec::new();

    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    let mut parsed_as_whole_json = false;
    if ext == "json"
        && let Ok(doc) = serde_json::from_str::<serde_json::Value>(&raw)
        && let Some(obj) = doc.as_object()
    {
        parsed_as_whole_json = true;
        if let Some(id) = obj
            .get("sessionId")
            .or_else(|| obj.get("id"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            session_id = id.to_owned();
        }
        if let Some(p) = obj
            .get("provider")
            .or_else(|| obj.get("agent"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            provider = p.to_ascii_lowercase();
        }
        if let Some(t) = obj
            .get("title")
            .or_else(|| obj.get("summary"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            explicit_title = Some(t.to_owned());
        }
        if let Some(c) = obj
            .get("cwd")
            .or_else(|| obj.get("workspacePath"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            workspace_path = Some(c.to_owned());
        }
        if let Some(b) = obj
            .get("branch")
            .or_else(|| obj.get("gitBranch"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            branch = Some(b.to_owned());
        }
        if let Some(m) = obj
            .get("model")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            model = Some(m.to_owned());
        }
        if let Some(ts) =
            parse_timestamp_ms(obj.get("createdAt").or_else(|| obj.get("createdAtMs")))
        {
            created_at_ms = ts;
        }
        if let Some(ts) =
            parse_timestamp_ms(obj.get("updatedAt").or_else(|| obj.get("updatedAtMs")))
        {
            updated_at_ms = ts.max(mtime_ms);
        }
        if let Some(msgs) = obj.get("messages").and_then(|v| v.as_array()) {
            for msg in msgs {
                if let Some(mobj) = msg.as_object() {
                    let role = mobj
                        .get("role")
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown")
                        .to_ascii_lowercase();
                    let text = mobj
                        .get("content")
                        .or_else(|| mobj.get("text"))
                        .map(extract_text_from_content_value)
                        .unwrap_or_default();
                    let ts = parse_timestamp_iso(mobj.get("timestamp"));
                    if !text.is_empty() {
                        turns.push(ParsedTurn {
                            role: normalize_role(&role),
                            text,
                            timestamp: ts,
                        });
                    }
                }
            }
        }
    }

    if !parsed_as_whole_json {
        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
                continue;
            };
            let Some(obj) = val.as_object() else {
                continue;
            };

            if let Some(sid) = obj
                .get("sessionId")
                .or_else(|| obj.get("session_id"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                session_id = sid.to_owned();
            }
            if let Some(p) = obj
                .get("provider")
                .or_else(|| obj.get("agent"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                provider = p.to_ascii_lowercase();
            }
            if workspace_path.is_none()
                && let Some(c) = obj
                    .get("cwd")
                    .or_else(|| obj.get("workspacePath"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            {
                workspace_path = Some(c.to_owned());
            }
            if branch.is_none()
                && let Some(b) = obj
                    .get("gitBranch")
                    .or_else(|| obj.get("branch"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            {
                branch = Some(b.to_owned());
            }
            if model.is_none()
                && let Some(m) = obj
                    .get("model")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            {
                model = Some(m.to_owned());
            }
            if let Some(ts_ms) = parse_timestamp_ms(obj.get("timestamp")) {
                if ts_ms < created_at_ms || created_at_ms == 0 {
                    created_at_ms = ts_ms;
                }
                if ts_ms > updated_at_ms {
                    updated_at_ms = ts_ms;
                }
            }

            let entry_type = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
            let line_ts = parse_timestamp_iso(obj.get("timestamp"));

            // Claude Code summary / custom-title records
            if matches!(entry_type, "summary" | "custom-title" | "title")
                && let Some(t) = obj
                    .get("customTitle")
                    .or_else(|| obj.get("summary"))
                    .or_else(|| obj.get("title"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            {
                explicit_title = Some(t.to_owned());
                continue;
            }

            // Codex session_meta / turn_context records
            if entry_type == "session_meta"
                && let Some(payload) = obj.get("payload").and_then(|v| v.as_object())
            {
                if let Some(id) = payload
                    .get("id")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    session_id = id.to_owned();
                }
                if let Some(c) = payload
                    .get("cwd")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    workspace_path = Some(c.to_owned());
                }
                if let Some(b) = payload
                    .get("git")
                    .and_then(|v| v.get("branch"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    branch = Some(b.to_owned());
                }
                continue;
            }

            if entry_type == "turn_context"
                && let Some(payload) = obj.get("payload").and_then(|v| v.as_object())
            {
                if workspace_path.is_none()
                    && let Some(c) = payload
                        .get("cwd")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                {
                    workspace_path = Some(c.to_owned());
                }
                if model.is_none()
                    && let Some(m) = payload
                        .get("model")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                {
                    model = Some(m.to_owned());
                }
                continue;
            }

            // Codex response_item message
            if entry_type == "response_item"
                && let Some(payload) = obj.get("payload").and_then(|v| v.as_object())
            {
                let ptype = payload.get("type").and_then(|v| v.as_str()).unwrap_or("");
                if ptype == "message" {
                    let role = payload
                        .get("role")
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown");
                    let text = payload
                        .get("content")
                        .map(extract_text_from_content_value)
                        .unwrap_or_default();
                    if !text.is_empty() {
                        turns.push(ParsedTurn {
                            role: normalize_role(role),
                            text,
                            timestamp: line_ts,
                        });
                    }
                }
                continue;
            }

            // Codex event_msg
            if entry_type == "event_msg"
                && let Some(payload) = obj.get("payload").and_then(|v| v.as_object())
            {
                let ptype = payload.get("type").and_then(|v| v.as_str()).unwrap_or("");
                if ptype == "user_message"
                    && let Some(msg) = payload
                        .get("message")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                {
                    turns.push(ParsedTurn {
                        role: "user".to_owned(),
                        text: msg.to_owned(),
                        timestamp: line_ts,
                    });
                } else if ptype == "agent_message"
                    && let Some(msg) = payload
                        .get("message")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                {
                    turns.push(ParsedTurn {
                        role: "assistant".to_owned(),
                        text: msg.to_owned(),
                        timestamp: line_ts,
                    });
                } else if ptype == "token_count"
                    && let Some(total) = payload
                        .get("info")
                        .and_then(|v| v.get("total_token_usage"))
                        .and_then(|v| v.get("total_tokens"))
                        .and_then(|v| v.as_u64())
                {
                    total_tokens = total_tokens.max(total);
                }
                continue;
            }

            // Claude Code `{ type: "user"|"assistant", message: { role, content, model, usage } }`
            if let Some(msg_obj) = obj.get("message").and_then(|v| v.as_object()) {
                let role = msg_obj
                    .get("role")
                    .and_then(|v| v.as_str())
                    .unwrap_or(entry_type);
                if model.is_none()
                    && let Some(m) = msg_obj
                        .get("model")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                {
                    model = Some(m.to_owned());
                }
                if let Some(usage) = msg_obj.get("usage").and_then(|v| v.as_object()) {
                    let inp = usage
                        .get("input_tokens")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0);
                    let outp = usage
                        .get("output_tokens")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0);
                    total_tokens = total_tokens.saturating_add(inp).saturating_add(outp);
                }
                let text = msg_obj
                    .get("content")
                    .map(extract_text_from_content_value)
                    .unwrap_or_default();
                if !text.is_empty() {
                    turns.push(ParsedTurn {
                        role: normalize_role(role),
                        text,
                        timestamp: line_ts,
                    });
                }
                continue;
            }

            // Generic JSONL `{ role, content|text }`
            if let Some(role) = obj.get("role").and_then(|v| v.as_str()) {
                let text = obj
                    .get("content")
                    .or_else(|| obj.get("text"))
                    .map(extract_text_from_content_value)
                    .unwrap_or_default();
                if !text.is_empty() {
                    turns.push(ParsedTurn {
                        role: normalize_role(role),
                        text,
                        timestamp: line_ts,
                    });
                }
            }
        }
    }

    let first_user_prompt = turns
        .iter()
        .find(|t| t.role == "user" && !t.text.trim().is_empty())
        .map(|t| clip_chars(&t.text, MAX_FIRST_PROMPT_CHARS));
    let last_user_prompt = turns
        .iter()
        .rev()
        .find(|t| t.role == "user" && !t.text.trim().is_empty())
        .map(|t| single_line_summary(&t.text, 240));

    let (title, title_kind) = if let Some(t) = explicit_title {
        (single_line_summary(&t, 120), "named".to_owned())
    } else if let Some(ref first) = first_user_prompt {
        (single_line_summary(first, 100), "fallback".to_owned())
    } else {
        (session_id.clone(), "fallback".to_owned())
    };

    let preview_messages: Vec<AiVaultPreviewMessage> = turns
        .iter()
        .filter(|t| t.role == "user" || t.role == "assistant")
        .rev()
        .take(MAX_PREVIEW_MESSAGES)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .map(|t| {
            let (redacted, _) = redact_sensitive_text(&t.text);
            AiVaultPreviewMessage {
                role: t.role.clone(),
                text: clip_chars(&redacted, MAX_PREVIEW_TEXT_CHARS),
                timestamp: t.timestamp.clone(),
            }
        })
        .collect();

    let mut raw_search_buf = String::new();
    for t in &turns {
        if t.role != "user" && t.role != "assistant" {
            continue;
        }
        if raw_search_buf.len() >= MAX_SEARCH_TEXT_CHARS {
            break;
        }
        raw_search_buf.push_str(&t.role);
        raw_search_buf.push_str(": ");
        raw_search_buf.push_str(&t.text);
        raw_search_buf.push('\n');
    }
    let (redacted_search, _) = redact_sensitive_text(&raw_search_buf);
    let search_text = clip_chars(&redacted_search, MAX_SEARCH_TEXT_CHARS);

    let message_count = u64::try_from(turns.len()).unwrap_or(0);
    if created_at_ms == 0 {
        created_at_ms = mtime_ms;
    }
    if updated_at_ms == 0 {
        updated_at_ms = mtime_ms;
    }

    Ok(ParsedTranscript {
        session_id,
        provider,
        title,
        title_kind,
        workspace_path,
        branch,
        model,
        first_user_prompt,
        last_user_prompt,
        message_count,
        total_tokens,
        created_at_ms,
        updated_at_ms,
        preview_messages,
        search_text,
        turns,
    })
}

fn normalize_role(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "user" | "human" => "user".to_owned(),
        "assistant" | "model" | "agent" => "assistant".to_owned(),
        "system" => "system".to_owned(),
        "tool" | "tool_result" => "tool".to_owned(),
        _ => "unknown".to_owned(),
    }
}

fn collect_session_files(dir: &Path, depth: usize, allow_json: bool, out: &mut Vec<PathBuf>) {
    if depth > MAX_SCAN_DEPTH || out.len() >= MAX_SCAN_FILES_PER_ROOT {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= MAX_SCAN_FILES_PER_ROOT {
            break;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            collect_session_files(&path, depth + 1, allow_json, out);
        } else if meta.is_file() {
            let ext = path
                .extension()
                .and_then(|s| s.to_str())
                .map(|s| s.to_ascii_lowercase());
            let matched = match ext.as_deref() {
                Some("jsonl") => true,
                Some("json") => allow_json,
                _ => false,
            };
            if matched {
                out.push(path);
            }
        }
    }
}

pub struct AiVaultStore {
    profile_dir: PathBuf,
    home_dir: Option<PathBuf>,
    conn: Mutex<Connection>,
    last_scan: Mutex<Option<AiVaultScanProgressSnapshot>>,
}

impl AiVaultStore {
    pub fn open(profile_dir: PathBuf) -> Result<Self, AiVaultError> {
        Self::open_with_home(profile_dir, dirs::home_dir())
    }

    pub fn open_with_home(
        profile_dir: PathBuf,
        home_dir: Option<PathBuf>,
    ) -> Result<Self, AiVaultError> {
        fs::create_dir_all(&profile_dir)?;
        let db_path = profile_dir.join("ai_vault.sqlite");
        let (conn, uv) =
            open_secondary_sqlite_checked(&db_path, AI_VAULT_SCHEMA_VERSION).map_err(|err| {
                match err {
                    SecondarySqliteError::FutureSchema(v) => AiVaultError::FutureSchemaVersion(v),
                    SecondarySqliteError::Sqlite(e) => AiVaultError::Db(e),
                }
            })?;
        enforce_file_mode_0600(&db_path);
        if uv < AI_VAULT_SCHEMA_VERSION {
            conn.execute_batch(
                "
                CREATE TABLE IF NOT EXISTS ai_vault_sessions (
                    session_id TEXT PRIMARY KEY,
                    provider TEXT NOT NULL,
                    title TEXT NOT NULL,
                    title_kind TEXT NOT NULL DEFAULT 'fallback',
                    workspace_path TEXT,
                    branch TEXT,
                    model TEXT,
                    file_path TEXT NOT NULL UNIQUE,
                    first_user_prompt TEXT,
                    last_user_prompt TEXT,
                    message_count INTEGER NOT NULL DEFAULT 0,
                    total_tokens INTEGER NOT NULL DEFAULT 0,
                    byte_size INTEGER NOT NULL DEFAULT 0,
                    created_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL,
                    mtime_ms INTEGER NOT NULL,
                    preview_json TEXT NOT NULL DEFAULT '[]',
                    search_text TEXT NOT NULL DEFAULT ''
                );
                CREATE TABLE IF NOT EXISTS ai_vault_settings (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_ai_vault_updated ON ai_vault_sessions(updated_at_ms DESC);
                CREATE INDEX IF NOT EXISTS idx_ai_vault_provider ON ai_vault_sessions(provider, updated_at_ms DESC);
                ",
            )?;
            conn.execute(
                "INSERT OR IGNORE INTO ai_vault_settings (key, value) VALUES ('search_enabled', 'true')",
                [],
            )?;
            conn.execute(
                "INSERT OR IGNORE INTO ai_vault_settings (key, value) VALUES ('generation', '1')",
                [],
            )?;
            conn.pragma_update(None, "user_version", AI_VAULT_SCHEMA_VERSION)?;
        }
        Ok(Self {
            profile_dir,
            home_dir,
            conn: Mutex::new(conn),
            last_scan: Mutex::new(None),
        })
    }

    fn configured_roots(&self) -> Vec<ScanRoot> {
        let mut roots = Vec::new();
        if let Some(ref home) = self.home_dir {
            roots.push(ScanRoot {
                provider: "claude",
                path: home.join(".claude").join("projects"),
            });
            roots.push(ScanRoot {
                provider: "codex",
                path: home.join(".codex").join("sessions"),
            });
            roots.push(ScanRoot {
                provider: "gemini",
                path: home.join(".gemini").join("tmp"),
            });
        }
        roots.push(ScanRoot {
            provider: "claude",
            path: self.profile_dir.join("sessions"),
        });
        roots
    }

    fn canonical_allowed_roots(&self) -> Vec<PathBuf> {
        self.configured_roots()
            .into_iter()
            .filter_map(|r| fs::canonicalize(&r.path).ok())
            .collect()
    }

    fn verify_path_within_allowed_roots(&self, target: &Path) -> Result<PathBuf, AiVaultError> {
        let meta = fs::symlink_metadata(target)
            .map_err(|_| AiVaultError::NotFound(format!("session file '{}'", target.display())))?;
        if meta.file_type().is_symlink() {
            return Err(AiVaultError::UnsupportedTargetKind(
                "refusing to operate on symlink session path".to_owned(),
            ));
        }
        if !meta.is_file() {
            return Err(AiVaultError::UnsupportedTargetKind(
                "target session path must be a regular file".to_owned(),
            ));
        }
        if !is_allowed_transcript_extension(target) {
            return Err(AiVaultError::UnsupportedTargetKind(
                "unsupported transcript file extension".to_owned(),
            ));
        }
        let canonical_target = fs::canonicalize(target)?;
        let allowed_roots = self.canonical_allowed_roots();
        let is_contained = allowed_roots
            .iter()
            .any(|root| canonical_target.starts_with(root) && canonical_target != *root);
        if !is_contained {
            return Err(AiVaultError::PathOutsideAllowedRoots(
                target.to_string_lossy().into_owned(),
            ));
        }
        Ok(canonical_target)
    }

    fn read_setting_locked(conn: &Connection, key: &str) -> Option<String> {
        conn.query_row(
            "SELECT value FROM ai_vault_settings WHERE key = ?1",
            params![key],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten()
    }

    fn write_setting_locked(
        conn: &Connection,
        key: &str,
        value: &str,
    ) -> Result<(), rusqlite::Error> {
        conn.execute(
            "INSERT INTO ai_vault_settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    fn bump_generation_locked(conn: &Connection) -> Result<u64, rusqlite::Error> {
        let current = Self::read_setting_locked(conn, "generation")
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(1);
        let next = current.saturating_add(1);
        Self::write_setting_locked(conn, "generation", &next.to_string())?;
        Ok(next)
    }

    fn scan_and_sync(
        &self,
        force: bool,
    ) -> Result<(String, Vec<AiVaultScanIssueRecord>), AiVaultError> {
        let scan_id = format!("scan-{}", uuid::Uuid::new_v4().simple());
        let started_at = now_ms();
        let roots = self.configured_roots();

        let mut discovered: Vec<(&'static str, PathBuf)> = Vec::new();
        let mut agent_file_counts: HashMap<String, usize> = HashMap::new();
        for root in &roots {
            if !root.path.is_dir() {
                continue;
            }
            let allow_json = root.provider != "claude" && root.provider != "codex"
                || root.path == self.profile_dir.join("sessions");
            let mut files = Vec::new();
            collect_session_files(&root.path, 0, allow_json, &mut files);
            *agent_file_counts
                .entry(root.provider.to_owned())
                .or_insert(0) += files.len();
            for file in files {
                discovered.push((root.provider, file));
            }
        }

        let mut conn = self.conn.lock().map_err(|_| AiVaultError::LockPoisoned)?;
        let existing_mtimes: HashMap<String, (u64, u64)> = {
            let mut map = HashMap::new();
            let mut stmt =
                conn.prepare("SELECT file_path, mtime_ms, byte_size FROM ai_vault_sessions")?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    u64::try_from(r.get::<_, i64>(1)?).unwrap_or(0),
                    u64::try_from(r.get::<_, i64>(2)?).unwrap_or(0),
                ))
            })?;
            for row in rows.flatten() {
                map.insert(row.0, (row.1, row.2));
            }
            map
        };

        let mut issues = Vec::new();
        let mut seen_paths = HashSet::new();
        let mut parsed_count = 0usize;
        let mut skipped_count = 0usize;
        let mut failed_count = 0u64;
        let mut content_bytes_read = 0u64;
        let mut upserts: Vec<(ParsedTranscript, String, u64, u64)> = Vec::new();

        for (provider, file_path) in &discovered {
            let path_str = file_path.to_string_lossy().into_owned();
            seen_paths.insert(path_str.clone());
            let Ok(meta) = fs::metadata(file_path) else {
                failed_count = failed_count.saturating_add(1);
                continue;
            };
            let byte_size = meta.len();
            if byte_size > MAX_PARSE_BYTES {
                skipped_count += 1;
                issues.push(AiVaultScanIssueRecord {
                    agent: (*provider).to_owned(),
                    kind: "notice".to_owned(),
                    path: path_str,
                    message: "transcript exceeded 16 MiB scan limit".to_owned(),
                });
                continue;
            }
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
                .unwrap_or(0);
            let ctime_ms = meta
                .created()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
                .unwrap_or(mtime_ms);

            if !force
                && let Some(&(cached_mtime, cached_size)) = existing_mtimes.get(&path_str)
                && cached_mtime == mtime_ms
                && cached_size == byte_size
            {
                skipped_count += 1;
                continue;
            }

            match parse_transcript_file(file_path, provider, mtime_ms, ctime_ms) {
                Ok(parsed) => {
                    parsed_count += 1;
                    content_bytes_read = content_bytes_read.saturating_add(byte_size);
                    upserts.push((parsed, path_str, byte_size, mtime_ms));
                }
                Err(err) => {
                    failed_count = failed_count.saturating_add(1);
                    issues.push(AiVaultScanIssueRecord {
                        agent: (*provider).to_owned(),
                        kind: "host".to_owned(),
                        path: path_str,
                        message: err.to_string(),
                    });
                }
            }
        }

        let stale_paths: Vec<String> = existing_mtimes
            .keys()
            .filter(|p| !seen_paths.contains(*p))
            .cloned()
            .collect();

        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut mutated = false;
        for stale in &stale_paths {
            let deleted = tx.execute(
                "DELETE FROM ai_vault_sessions WHERE file_path = ?1",
                params![stale],
            )?;
            if deleted > 0 {
                mutated = true;
            }
        }
        for (parsed, path_str, byte_size, mtime_ms) in upserts {
            let preview_json = serde_json::to_string(&parsed.preview_messages)?;
            // Deduplicate session_id collision across distinct paths by suffixing if another file owns the same id
            let existing_owner: Option<String> = tx
                .query_row(
                    "SELECT file_path FROM ai_vault_sessions WHERE session_id = ?1",
                    params![parsed.session_id],
                    |r| r.get(0),
                )
                .optional()?;
            let final_session_id = match existing_owner {
                Some(ref owner) if owner != &path_str => {
                    let mut h = Sha256::new();
                    h.update(path_str.as_bytes());
                    let digest = h.finalize();
                    let suffix: String =
                        digest.iter().take(4).map(|b| format!("{b:02x}")).collect();
                    format!("{}-{suffix}", parsed.session_id)
                }
                _ => parsed.session_id,
            };

            tx.execute(
                "INSERT INTO ai_vault_sessions (
                    session_id, provider, title, title_kind, workspace_path, branch, model,
                    file_path, first_user_prompt, last_user_prompt, message_count, total_tokens,
                    byte_size, created_at_ms, updated_at_ms, mtime_ms, preview_json, search_text
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
                 ON CONFLICT(file_path) DO UPDATE SET
                    session_id = excluded.session_id,
                    provider = excluded.provider,
                    title = excluded.title,
                    title_kind = excluded.title_kind,
                    workspace_path = excluded.workspace_path,
                    branch = excluded.branch,
                    model = excluded.model,
                    first_user_prompt = excluded.first_user_prompt,
                    last_user_prompt = excluded.last_user_prompt,
                    message_count = excluded.message_count,
                    total_tokens = excluded.total_tokens,
                    byte_size = excluded.byte_size,
                    created_at_ms = excluded.created_at_ms,
                    updated_at_ms = excluded.updated_at_ms,
                    mtime_ms = excluded.mtime_ms,
                    preview_json = excluded.preview_json,
                    search_text = excluded.search_text",
                params![
                    final_session_id,
                    parsed.provider,
                    parsed.title,
                    parsed.title_kind,
                    parsed.workspace_path,
                    parsed.branch,
                    parsed.model,
                    path_str,
                    parsed.first_user_prompt,
                    parsed.last_user_prompt,
                    i64::try_from(parsed.message_count).unwrap_or(0),
                    i64::try_from(parsed.total_tokens).unwrap_or(0),
                    i64::try_from(byte_size).unwrap_or(0),
                    i64::try_from(parsed.created_at_ms).unwrap_or(0),
                    i64::try_from(parsed.updated_at_ms).unwrap_or(0),
                    i64::try_from(mtime_ms).unwrap_or(0),
                    preview_json,
                    parsed.search_text,
                ],
            )?;
            mutated = true;
        }

        let finished_at = now_ms();
        Self::write_setting_locked(&tx, "last_reconcile_at_ms", &finished_at.to_string())?;
        Self::write_setting_locked(&tx, "last_sweep_completed_at_ms", &finished_at.to_string())?;
        Self::write_setting_locked(&tx, "files_failed", &failed_count.to_string())?;
        if mutated {
            let _ = Self::bump_generation_locked(&tx)?;
        }
        tx.commit()?;
        drop(conn);

        let total_files = discovered.len();
        let agents_progress: Vec<AiVaultScanAgentProgress> = agent_file_counts
            .into_iter()
            .map(|(agent, files)| AiVaultScanAgentProgress {
                agent,
                files,
                databases: 0,
                walking: false,
                read: AiVaultScanReadingProgress {
                    done: files,
                    total: files,
                    skipped: 0,
                },
            })
            .collect();
        let snapshot = AiVaultScanProgressSnapshot {
            scan_id: scan_id.clone(),
            stage: "finished".to_owned(),
            agents: agents_progress,
            read: AiVaultScanReadingProgress {
                done: parsed_count,
                total: total_files,
                skipped: skipped_count,
            },
            content_bytes_read,
            started_at,
            settled_at: Some(finished_at),
        };
        if let Ok(mut guard) = self.last_scan.lock() {
            *guard = Some(snapshot);
        }

        Ok((scan_id, issues))
    }

    fn load_all_cached_rows(&self) -> Result<Vec<CachedRow>, AiVaultError> {
        let conn = self.conn.lock().map_err(|_| AiVaultError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT session_id, provider, title, title_kind, workspace_path, branch, model,
                    file_path, first_user_prompt, last_user_prompt, message_count, total_tokens,
                    byte_size, created_at_ms, updated_at_ms, preview_json, search_text
             FROM ai_vault_sessions
             ORDER BY updated_at_ms DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(CachedRow {
                session_id: r.get(0)?,
                provider: r.get(1)?,
                title: r.get(2)?,
                title_kind: r.get(3)?,
                workspace_path: r.get(4)?,
                branch: r.get(5)?,
                model: r.get(6)?,
                file_path: r.get(7)?,
                first_user_prompt: r.get(8)?,
                last_user_prompt: r.get(9)?,
                message_count: u64::try_from(r.get::<_, i64>(10)?).unwrap_or(0),
                total_tokens: u64::try_from(r.get::<_, i64>(11)?).unwrap_or(0),
                byte_size: u64::try_from(r.get::<_, i64>(12)?).unwrap_or(0),
                created_at_ms: u64::try_from(r.get::<_, i64>(13)?).unwrap_or(0),
                updated_at_ms: u64::try_from(r.get::<_, i64>(14)?).unwrap_or(0),
                preview_json: r.get(15)?,
                search_text: r.get(16)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    fn row_to_session_record(row: &CachedRow) -> AiVaultSessionRecord {
        let preview_messages: Vec<AiVaultPreviewMessage> =
            serde_json::from_str(&row.preview_json).unwrap_or_default();
        let (_, _, resume_command) = build_resume_command_spec(&row.provider, &row.session_id);
        let created_at = epoch_ms_to_iso8601(row.created_at_ms);
        let updated_at = epoch_ms_to_iso8601(row.updated_at_ms);
        let agent = normalize_agent_for_ui(&row.provider);
        AiVaultSessionRecord {
            id: format!("{agent}:{}", row.session_id),
            session_id: row.session_id.clone(),
            title: row.title.clone(),
            title_kind: row.title_kind.clone(),
            provider: row.provider.clone(),
            agent,
            workspace_path: row.workspace_path.clone(),
            cwd: row.workspace_path.clone(),
            branch: row.branch.clone(),
            model: row.model.clone(),
            file_path: row.file_path.clone(),
            first_user_prompt: row.first_user_prompt.clone(),
            last_user_prompt: row.last_user_prompt.clone(),
            message_count: row.message_count,
            total_tokens: row.total_tokens,
            byte_size: row.byte_size,
            created_at,
            created_at_ms: row.created_at_ms,
            updated_at: updated_at.clone(),
            updated_at_ms: row.updated_at_ms,
            modified_at: updated_at,
            preview_messages,
            resume_command,
        }
    }

    pub fn list_sessions(
        &self,
        filter_project: Option<&str>,
        query: Option<&str>,
        limit: usize,
        offset: usize,
    ) -> Result<AiVaultListResponse, AiVaultError> {
        let scope_paths = filter_project
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| vec![s.to_owned()]);
        self.list_sessions_scoped(scope_paths.as_deref(), query, limit, offset, false)
    }

    pub fn list_sessions_scoped(
        &self,
        scope_paths: Option<&[String]>,
        query: Option<&str>,
        limit: usize,
        offset: usize,
        force: bool,
    ) -> Result<AiVaultListResponse, AiVaultError> {
        let (scan_id, issues) = self.scan_and_sync(force)?;
        let rows = self.load_all_cached_rows()?;

        let normalized_scopes: Vec<String> = scope_paths
            .unwrap_or(&[])
            .iter()
            .map(|s| normalize_path_slashes(s).to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect();
        let query_terms: Vec<String> = query
            .unwrap_or("")
            .split_whitespace()
            .map(|s| s.to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect();

        let filtered: Vec<&CachedRow> = rows
            .iter()
            .filter(|row| {
                if !normalized_scopes.is_empty() {
                    let row_ws = row
                        .workspace_path
                        .as_deref()
                        .map(|p| normalize_path_slashes(p).to_ascii_lowercase())
                        .unwrap_or_default();
                    let row_file = normalize_path_slashes(&row.file_path).to_ascii_lowercase();
                    let scope_hit = normalized_scopes.iter().any(|scope| {
                        row_ws == *scope
                            || row_ws.starts_with(&format!("{scope}/"))
                            || row_ws.contains(scope)
                            || row_file.contains(scope)
                    });
                    if !scope_hit {
                        return false;
                    }
                }
                if !query_terms.is_empty() {
                    let haystack = format!(
                        "{} {} {} {} {}",
                        row.title,
                        row.first_user_prompt.as_deref().unwrap_or(""),
                        row.workspace_path.as_deref().unwrap_or(""),
                        row.provider,
                        row.search_text
                    )
                    .to_ascii_lowercase();
                    if !query_terms
                        .iter()
                        .all(|term| haystack.contains(term.as_str()))
                    {
                        return false;
                    }
                }
                true
            })
            .collect();

        let total = filtered.len();
        let capped_limit = if limit == 0 { 100 } else { limit.min(500) };
        let sessions: Vec<AiVaultSessionRecord> = filtered
            .into_iter()
            .skip(offset)
            .take(capped_limit)
            .map(Self::row_to_session_record)
            .collect();

        let mut hasher = Sha256::new();
        for s in &sessions {
            hasher.update(s.session_id.as_bytes());
            hasher.update(s.updated_at_ms.to_be_bytes());
            hasher.update(s.byte_size.to_be_bytes());
        }
        let digest = hasher.finalize();
        let fingerprint: String = digest.iter().take(12).map(|b| format!("{b:02x}")).collect();

        Ok(AiVaultListResponse {
            scan_id,
            fingerprint,
            sessions,
            total,
            issues,
            scanned_at: epoch_ms_to_iso8601(now_ms()),
        })
    }

    fn find_cached_row(&self, session_id_or_path: &str) -> Result<Option<CachedRow>, AiVaultError> {
        let needle = session_id_or_path.trim();
        if needle.is_empty() {
            return Ok(None);
        }
        let lookup = |conn: &Connection| -> Result<Option<CachedRow>, rusqlite::Error> {
            conn.query_row(
                "SELECT session_id, provider, title, title_kind, workspace_path, branch, model,
                        file_path, first_user_prompt, last_user_prompt, message_count, total_tokens,
                        byte_size, created_at_ms, updated_at_ms, preview_json, search_text
                 FROM ai_vault_sessions
                 WHERE session_id = ?1 OR file_path = ?1
                 LIMIT 1",
                params![needle],
                |r| {
                    Ok(CachedRow {
                        session_id: r.get(0)?,
                        provider: r.get(1)?,
                        title: r.get(2)?,
                        title_kind: r.get(3)?,
                        workspace_path: r.get(4)?,
                        branch: r.get(5)?,
                        model: r.get(6)?,
                        file_path: r.get(7)?,
                        first_user_prompt: r.get(8)?,
                        last_user_prompt: r.get(9)?,
                        message_count: u64::try_from(r.get::<_, i64>(10)?).unwrap_or(0),
                        total_tokens: u64::try_from(r.get::<_, i64>(11)?).unwrap_or(0),
                        byte_size: u64::try_from(r.get::<_, i64>(12)?).unwrap_or(0),
                        created_at_ms: u64::try_from(r.get::<_, i64>(13)?).unwrap_or(0),
                        updated_at_ms: u64::try_from(r.get::<_, i64>(14)?).unwrap_or(0),
                        preview_json: r.get(15)?,
                        search_text: r.get(16)?,
                    })
                },
            )
            .optional()
        };

        {
            let conn = self.conn.lock().map_err(|_| AiVaultError::LockPoisoned)?;
            if let Some(found) = lookup(&conn)? {
                return Ok(Some(found));
            }
        }
        // Cache miss: refresh scan once in case a new session file was created on disk
        let _ = self.scan_and_sync(false)?;
        let conn = self.conn.lock().map_err(|_| AiVaultError::LockPoisoned)?;
        Ok(lookup(&conn)?)
    }

    pub fn get_first_user_prompt(
        &self,
        session_id_or_path: &str,
    ) -> Result<Option<String>, AiVaultError> {
        let trimmed = session_id_or_path.trim();
        if trimmed.is_empty() {
            return Err(AiVaultError::InvalidArg(
                "session_id or file_path cannot be empty".to_owned(),
            ));
        }

        let (file_path, provider) = if let Some(row) = self.find_cached_row(trimmed)? {
            (PathBuf::from(row.file_path), row.provider)
        } else {
            (PathBuf::from(trimmed), "claude".to_owned())
        };

        let canonical = self.verify_path_within_allowed_roots(&file_path)?;
        let meta = fs::metadata(&canonical)?;
        let mtime_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
            .unwrap_or(0);
        let parsed = parse_transcript_file(&canonical, &provider, mtime_ms, mtime_ms)?;
        Ok(parsed.first_user_prompt)
    }

    pub fn resolve_session_titles(
        &self,
        session_ids: &[String],
    ) -> Result<HashMap<String, String>, AiVaultError> {
        if session_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let _ = self.scan_and_sync(false)?;
        let rows = self.load_all_cached_rows()?;
        let by_id: HashMap<&str, &CachedRow> =
            rows.iter().map(|r| (r.session_id.as_str(), r)).collect();
        let by_path: HashMap<&str, &CachedRow> =
            rows.iter().map(|r| (r.file_path.as_str(), r)).collect();

        let mut titles = HashMap::new();
        for sid in session_ids {
            let trimmed = sid.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Some(row) = by_id.get(trimmed).or_else(|| by_path.get(trimmed)) {
                titles.insert(trimmed.to_owned(), row.title.clone());
            }
        }
        Ok(titles)
    }

    pub fn resolve_session_title_requests(
        &self,
        requests: &[AiVaultTitleRequest],
    ) -> Result<Vec<AiVaultResolvedTitle>, AiVaultError> {
        if requests.is_empty() {
            return Ok(Vec::new());
        }
        let _ = self.scan_and_sync(false)?;
        let rows = self.load_all_cached_rows()?;
        let by_id: HashMap<&str, &CachedRow> =
            rows.iter().map(|r| (r.session_id.as_str(), r)).collect();
        let by_path: HashMap<&str, &CachedRow> =
            rows.iter().map(|r| (r.file_path.as_str(), r)).collect();

        let mut out = Vec::new();
        for req in requests {
            let sid = req.session_id.trim();
            let matched = by_id.get(sid).copied().or_else(|| {
                req.transcript_path
                    .as_deref()
                    .and_then(|p| by_path.get(p.trim()).copied())
            });
            if let Some(row) = matched {
                out.push(AiVaultResolvedTitle {
                    agent: req
                        .agent
                        .clone()
                        .unwrap_or_else(|| normalize_agent_for_ui(&row.provider)),
                    session_id: row.session_id.clone(),
                    title: row.title.clone(),
                    kind: row.title_kind.clone(),
                });
            }
        }
        Ok(out)
    }

    /// Safely deletes a transcript file ONLY when its canonical path resides inside an allowed
    /// session root (fail-closed against path traversal and symlink escapes), and removes its
    /// cached SQLite row.
    pub fn delete_session(
        &self,
        session_id_or_path: &str,
    ) -> Result<AiVaultDeleteResult, AiVaultError> {
        let trimmed = session_id_or_path.trim();
        if trimmed.is_empty() {
            return Err(AiVaultError::InvalidArg(
                "session_id or file_path cannot be empty".to_owned(),
            ));
        }

        let cached = self.find_cached_row(trimmed)?;
        let (target_path, session_id, agent) = match cached {
            Some(row) => (
                PathBuf::from(row.file_path),
                row.session_id,
                normalize_agent_for_ui(&row.provider),
            ),
            None => (
                PathBuf::from(trimmed),
                infer_session_id_from_path(Path::new(trimmed)),
                "claude".to_owned(),
            ),
        };

        let canonical_target = self.verify_path_within_allowed_roots(&target_path)?;
        fs::remove_file(&canonical_target)?;

        let target_str = target_path.to_string_lossy().into_owned();
        let canonical_str = canonical_target.to_string_lossy().into_owned();
        let mut conn = self.conn.lock().map_err(|_| AiVaultError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "DELETE FROM ai_vault_sessions WHERE session_id = ?1 OR file_path = ?2 OR file_path = ?3",
            params![session_id, target_str, canonical_str],
        )?;
        let _ = Self::bump_generation_locked(&tx)?;
        tx.commit()?;

        Ok(AiVaultDeleteResult {
            ok: true,
            outcome: "deleted".to_owned(),
            session_id,
            file_path: canonical_str,
            agent,
        })
    }

    pub fn prepare_session_resume(
        &self,
        session_id_or_path: &str,
    ) -> Result<AiVaultResumePlan, AiVaultError> {
        let trimmed = session_id_or_path.trim();
        if trimmed.is_empty() {
            return Err(AiVaultError::InvalidArg(
                "session_id or file_path cannot be empty".to_owned(),
            ));
        }
        let row = self
            .find_cached_row(trimmed)?
            .ok_or_else(|| AiVaultError::NotFound(format!("session '{trimmed}'")))?;
        let (command, args, _) = build_resume_command_spec(&row.provider, &row.session_id);
        Ok(AiVaultResumePlan {
            ok: true,
            session_id: row.session_id,
            provider: normalize_agent_for_ui(&row.provider),
            cwd: row.workspace_path,
            command,
            args,
            file_path: row.file_path,
            use_real_codex_home: false,
        })
    }

    pub fn prepare_session_handoff(
        &self,
        session_id_or_path: &str,
    ) -> Result<AiVaultHandoffPlan, AiVaultError> {
        let trimmed = session_id_or_path.trim();
        if trimmed.is_empty() {
            return Err(AiVaultError::InvalidArg(
                "session_id or file_path cannot be empty".to_owned(),
            ));
        }
        let row = self
            .find_cached_row(trimmed)?
            .ok_or_else(|| AiVaultError::NotFound(format!("session '{trimmed}'")))?;
        let canonical = self.verify_path_within_allowed_roots(Path::new(&row.file_path))?;
        let meta = fs::metadata(&canonical)?;
        let mtime_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
            .unwrap_or(0);
        let parsed = parse_transcript_file(&canonical, &row.provider, mtime_ms, mtime_ms)?;

        let mut md = String::new();
        md.push_str(&format!("# Session Handoff: {}\n\n", parsed.title));
        md.push_str(&format!("- **Session ID:** `{}`\n", parsed.session_id));
        md.push_str(&format!(
            "- **Provider:** `{}`\n",
            normalize_agent_for_ui(&parsed.provider)
        ));
        if let Some(ref cwd) = parsed.workspace_path {
            md.push_str(&format!("- **Workspace:** `{cwd}`\n"));
        }
        if let Some(ref branch) = parsed.branch {
            md.push_str(&format!("- **Branch:** `{branch}`\n"));
        }
        if let Some(ref model) = parsed.model {
            md.push_str(&format!("- **Model:** `{model}`\n"));
        }
        md.push_str(&format!("- **Messages:** {}\n\n", parsed.message_count));

        if let Some(ref first) = parsed.first_user_prompt {
            let (redacted_first, _) = redact_sensitive_text(first);
            md.push_str("## Initial Goal\n\n");
            md.push_str(&clip_chars(&redacted_first, MAX_HANDOFF_TURN_CHARS));
            md.push_str("\n\n");
        }

        md.push_str("## Recent Conversation Turns\n\n");
        let recent: Vec<&ParsedTurn> = parsed
            .turns
            .iter()
            .filter(|t| t.role == "user" || t.role == "assistant")
            .rev()
            .take(MAX_HANDOFF_TURNS)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        if recent.is_empty() {
            md.push_str("_No conversation turns recorded._\n");
        } else {
            for turn in recent {
                let (redacted, _) = redact_sensitive_text(&turn.text);
                let label = if turn.role == "user" {
                    "User"
                } else {
                    "Assistant"
                };
                md.push_str(&format!(
                    "### {label}\n\n{}\n\n",
                    clip_chars(&redacted, MAX_HANDOFF_TURN_CHARS)
                ));
            }
        }

        let handoff_dir = self.profile_dir.join("handoffs");
        fs::create_dir_all(&handoff_dir)?;
        let safe_id: String = parsed
            .session_id
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                    c
                } else {
                    '_'
                }
            })
            .take(80)
            .collect();
        let handoff_file = handoff_dir.join(format!("{safe_id}.md"));
        fs::write(&handoff_file, &md)?;
        enforce_file_mode_0600(&handoff_file);

        Ok(AiVaultHandoffPlan {
            ok: true,
            session_id: parsed.session_id,
            title: parsed.title,
            provider: normalize_agent_for_ui(&parsed.provider),
            cwd: parsed.workspace_path,
            handoff_markdown: md,
            transcript_path: handoff_file.to_string_lossy().into_owned(),
        })
    }

    pub fn set_search_enabled(&self, enabled: bool) -> Result<AiVaultSearchStatus, AiVaultError> {
        {
            let conn = self.conn.lock().map_err(|_| AiVaultError::LockPoisoned)?;
            Self::write_setting_locked(
                &conn,
                "search_enabled",
                if enabled { "true" } else { "false" },
            )?;
            let _ = Self::bump_generation_locked(&conn)?;
        }
        if enabled {
            let _ = self.scan_and_sync(false)?;
        }
        self.get_search_status()
    }

    pub fn get_search_status(&self) -> Result<AiVaultSearchStatus, AiVaultError> {
        let conn = self.conn.lock().map_err(|_| AiVaultError::LockPoisoned)?;
        let enabled =
            Self::read_setting_locked(&conn, "search_enabled").is_none_or(|v| v != "false");
        let generation = Self::read_setting_locked(&conn, "generation")
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(1);
        let last_reconcile_at = Self::read_setting_locked(&conn, "last_reconcile_at_ms")
            .and_then(|v| v.parse::<u64>().ok());
        let last_sweep_completed_at =
            Self::read_setting_locked(&conn, "last_sweep_completed_at_ms")
                .and_then(|v| v.parse::<u64>().ok());
        let files_failed = Self::read_setting_locked(&conn, "files_failed")
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(0);

        let (files_indexed, messages_indexed): (u64, u64) = conn.query_row(
            "SELECT COUNT(*), COALESCE(SUM(message_count), 0) FROM ai_vault_sessions",
            [],
            |r| {
                Ok((
                    u64::try_from(r.get::<_, i64>(0)?).unwrap_or(0),
                    u64::try_from(r.get::<_, i64>(1)?).unwrap_or(0),
                ))
            },
        )?;

        let mut sessions_by_agent = HashMap::new();
        {
            let mut stmt =
                conn.prepare("SELECT provider, COUNT(*) FROM ai_vault_sessions GROUP BY provider")?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    u64::try_from(r.get::<_, i64>(1)?).unwrap_or(0),
                ))
            })?;
            for row in rows.flatten() {
                let agent = normalize_agent_for_ui(&row.0);
                *sessions_by_agent.entry(agent).or_insert(0) += row.1;
            }
        }

        let phase = if !enabled {
            "closed"
        } else if last_sweep_completed_at.is_some() {
            "current"
        } else {
            "idle"
        };

        Ok(AiVaultSearchStatus {
            supported_agents: supported_agents_list(),
            supports_qoder_history: true,
            supports_jcode_history: true,
            enabled,
            phase: phase.to_owned(),
            files_indexed,
            files_due: 0,
            files_failed,
            messages_indexed,
            degraded_roots: Vec::new(),
            last_reconcile_at,
            last_sweep_completed_at,
            sessions_by_agent,
            generation,
        })
    }

    pub fn clear_search_index(&self) -> Result<AiVaultSearchStatus, AiVaultError> {
        {
            let mut conn = self.conn.lock().map_err(|_| AiVaultError::LockPoisoned)?;
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute("DELETE FROM ai_vault_sessions", [])?;
            tx.execute(
                "DELETE FROM ai_vault_settings WHERE key IN ('last_reconcile_at_ms', 'last_sweep_completed_at_ms', 'files_failed')",
                [],
            )?;
            let _ = Self::bump_generation_locked(&tx)?;
            tx.commit()?;
        }
        self.get_search_status()
    }

    pub fn search_sessions(&self, query: &str) -> Result<AiVaultSearchResponse, AiVaultError> {
        self.search_sessions_with_options(query, None, None, 25, 0)
    }

    pub fn search_sessions_with_options(
        &self,
        query: &str,
        agents_filter: Option<&[String]>,
        scope_paths: Option<&[String]>,
        limit: usize,
        offset: usize,
    ) -> Result<AiVaultSearchResponse, AiVaultError> {
        let started = Instant::now();
        let status = self.get_search_status()?;
        if !status.enabled {
            return Ok(AiVaultSearchResponse {
                kind: "unavailable".to_owned(),
                reason: Some("disabled".to_owned()),
                hits: Vec::new(),
                page: AiVaultSearchPage {
                    cursor: None,
                    has_more: false,
                },
                generation: status.generation,
                truncated: AiVaultSearchTruncation {
                    candidates: false,
                    snippets: 0,
                    query: false,
                    freshness: false,
                },
                duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(0),
            });
        }

        if status.files_indexed == 0 || status.last_sweep_completed_at.is_none() {
            let _ = self.scan_and_sync(false)?;
        }

        let refreshed_status = self.get_search_status()?;
        let rows = self.load_all_cached_rows()?;

        let terms: Vec<String> = query
            .split_whitespace()
            .map(|s| s.to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect();
        let allowed_agents: HashSet<String> = agents_filter
            .unwrap_or(&[])
            .iter()
            .map(|a| normalize_agent_for_ui(a))
            .collect();
        let normalized_scopes: Vec<String> = scope_paths
            .unwrap_or(&[])
            .iter()
            .map(|s| normalize_path_slashes(s).to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect();

        let mut scored: Vec<(f64, u64, AiVaultSearchHit)> = Vec::new();
        for row in &rows {
            let agent = normalize_agent_for_ui(&row.provider);
            if !allowed_agents.is_empty() && !allowed_agents.contains(&agent) {
                continue;
            }
            if !normalized_scopes.is_empty() {
                let row_ws = row
                    .workspace_path
                    .as_deref()
                    .map(|p| normalize_path_slashes(p).to_ascii_lowercase())
                    .unwrap_or_default();
                let matches_scope = normalized_scopes.iter().any(|scope| {
                    row_ws == *scope
                        || row_ws.starts_with(&format!("{scope}/"))
                        || row_ws.contains(scope)
                });
                if !matches_scope {
                    continue;
                }
            }

            let title_low = row.title.to_ascii_lowercase();
            let prompt_low = row
                .first_user_prompt
                .as_deref()
                .unwrap_or("")
                .to_ascii_lowercase();
            let body_low = row.search_text.to_ascii_lowercase();

            let mut score = 0.0f64;
            let mut first_pos: Option<usize> = None;
            if terms.is_empty() {
                score = 1.0;
                first_pos = Some(0);
            } else {
                let mut matched_terms = 0usize;
                for term in &terms {
                    let title_hits = title_low.matches(term.as_str()).count();
                    let prompt_hits = prompt_low.matches(term.as_str()).count();
                    let body_hits = body_low.matches(term.as_str()).count();
                    if title_hits > 0 || prompt_hits > 0 || body_hits > 0 {
                        matched_terms += 1;
                        score += (title_hits.min(10) as f64) * 4.0
                            + (prompt_hits.min(10) as f64) * 2.5
                            + (body_hits.min(25) as f64);
                        if first_pos.is_none() {
                            first_pos = body_low.find(term.as_str());
                        }
                    }
                }
                if matched_terms == 0 {
                    continue;
                }
                if matched_terms == terms.len() {
                    score *= 1.5;
                }
            }

            let snippet = if !row.search_text.is_empty() {
                let pos = first_pos.unwrap_or(0).min(row.search_text.len());
                let start = row.search_text.floor_char_boundary(pos.saturating_sub(50));
                let end = row
                    .search_text
                    .ceil_char_boundary((pos + 160).min(row.search_text.len()));
                single_line_summary(&row.search_text[start..end], 200)
            } else {
                single_line_summary(row.first_user_prompt.as_deref().unwrap_or(&row.title), 200)
            };

            let file_present = Path::new(&row.file_path).is_file();
            let (_, _, resume_cmd) = build_resume_command_spec(&row.provider, &row.session_id);
            let updated_iso = epoch_ms_to_iso8601(row.updated_at_ms);

            scored.push((
                score,
                row.updated_at_ms,
                AiVaultSearchHit {
                    agent,
                    session_id: row.session_id.clone(),
                    title: row.title.clone(),
                    cwd: row.workspace_path.clone(),
                    branch: row.branch.clone(),
                    updated_at: Some(updated_iso.clone()),
                    message_count: row.message_count,
                    score,
                    source: AiVaultSearchSource {
                        presence: if file_present {
                            "present".to_owned()
                        } else {
                            "missing".to_owned()
                        },
                        file_path: Some(row.file_path.clone()),
                    },
                    evidence: if snippet.is_empty() {
                        None
                    } else {
                        Some(AiVaultSearchEvidence {
                            snippet,
                            role: "user".to_owned(),
                            timestamp: Some(updated_iso),
                        })
                    },
                    resume_command: if file_present { Some(resume_cmd) } else { None },
                },
            ));
        }

        scored.sort_by(|a, b| {
            b.0.total_cmp(&a.0)
                .then_with(|| b.1.cmp(&a.1))
                .then_with(|| a.2.session_id.cmp(&b.2.session_id))
        });

        let capped_limit = limit.clamp(1, 50);
        let total = scored.len();
        let page_hits: Vec<AiVaultSearchHit> = scored
            .into_iter()
            .skip(offset)
            .take(capped_limit)
            .map(|(_, _, hit)| hit)
            .collect();
        let next_offset = offset.saturating_add(page_hits.len());
        let has_more = next_offset < total;

        Ok(AiVaultSearchResponse {
            kind: "results".to_owned(),
            reason: None,
            hits: page_hits,
            page: AiVaultSearchPage {
                cursor: if has_more {
                    Some(next_offset.to_string())
                } else {
                    None
                },
                has_more,
            },
            generation: refreshed_status.generation,
            truncated: AiVaultSearchTruncation {
                candidates: false,
                snippets: 0,
                query: false,
                freshness: false,
            },
            duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(0),
        })
    }

    pub fn get_scan_progress(
        &self,
        _scan_key: Option<&str>,
    ) -> Option<AiVaultScanProgressSnapshot> {
        self.last_scan.lock().ok().and_then(|g| g.clone())
    }

    pub fn list_subagent_sessions(
        &self,
        parent_file_path: &str,
    ) -> Result<Vec<AiVaultSessionRecord>, AiVaultError> {
        let trimmed = parent_file_path.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }
        let parent_path = Path::new(trimmed);
        let Some(parent_dir) = parent_path.parent() else {
            return Ok(Vec::new());
        };
        let stem = infer_session_id_from_path(parent_path);
        let subagents_dir = parent_dir.join(&stem).join("subagents");
        if !subagents_dir.is_dir() {
            return Ok(Vec::new());
        }
        let mut files = Vec::new();
        collect_session_files(&subagents_dir, 0, true, &mut files);
        let mut out = Vec::new();
        for file in files {
            let Ok(canonical) = self.verify_path_within_allowed_roots(&file) else {
                continue;
            };
            let Ok(meta) = fs::metadata(&canonical) else {
                continue;
            };
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
                .unwrap_or(0);
            let Ok(parsed) = parse_transcript_file(&canonical, "claude", mtime_ms, mtime_ms) else {
                continue;
            };
            let preview_json = serde_json::to_string(&parsed.preview_messages).unwrap_or_default();
            let row = CachedRow {
                session_id: parsed.session_id,
                provider: parsed.provider,
                title: parsed.title,
                title_kind: parsed.title_kind,
                workspace_path: parsed.workspace_path,
                branch: parsed.branch,
                model: parsed.model,
                file_path: canonical.to_string_lossy().into_owned(),
                first_user_prompt: parsed.first_user_prompt,
                last_user_prompt: parsed.last_user_prompt,
                message_count: parsed.message_count,
                total_tokens: parsed.total_tokens,
                byte_size: meta.len(),
                created_at_ms: parsed.created_at_ms,
                updated_at_ms: parsed.updated_at_ms,
                preview_json,
                search_text: parsed.search_text,
            };
            out.push(Self::row_to_session_record(&row));
        }
        out.sort_by_key(|a| std::cmp::Reverse(a.updated_at_ms));
        Ok(out)
    }
}

fn extract_str_param<'a>(params: &'a serde_json::Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(s) = params.get(*key).and_then(|v| v.as_str()) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
    }
    None
}

fn extract_string_vec_param(params: &serde_json::Value, key: &str) -> Option<Vec<String>> {
    let arr = params.get(key)?.as_array()?;
    let values: Vec<String> = arr
        .iter()
        .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()))
        .map(str::to_owned)
        .collect();
    if values.is_empty() {
        None
    } else {
        Some(values)
    }
}

/// Dispatches `aiVault.*` RPC methods against `AiVaultStore`.
/// Returns `None` when `method` is not owned by this module.
pub fn dispatch_ai_vault_rpc(
    store: &AiVaultStore,
    method: &str,
    params: serde_json::Value,
) -> Option<Result<serde_json::Value, String>> {
    let result: Result<serde_json::Value, AiVaultError> = match method {
        "aiVault.listSessions" => (|| {
            let scope_paths = extract_string_vec_param(&params, "scopePaths").or_else(|| {
                extract_str_param(&params, &["filterProject", "projectPath", "cwd"])
                    .map(|p| vec![p.to_owned()])
            });
            let query = extract_str_param(&params, &["query"]);
            let limit = params
                .get("limit")
                .and_then(|v| v.as_u64())
                .and_then(|n| usize::try_from(n).ok())
                .unwrap_or(100);
            let offset = params
                .get("offset")
                .and_then(|v| v.as_u64())
                .and_then(|n| usize::try_from(n).ok())
                .unwrap_or(0);
            let force = params
                .get("force")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let res =
                store.list_sessions_scoped(scope_paths.as_deref(), query, limit, offset, force)?;
            Ok(serde_json::to_value(res)?)
        })(),
        "aiVault.getFirstUserPrompt" => (|| {
            let target =
                extract_str_param(&params, &["sessionId", "filePath", "id"]).ok_or_else(|| {
                    AiVaultError::InvalidArg("missing sessionId or filePath".to_owned())
                })?;
            let prompt = store.get_first_user_prompt(target)?;
            Ok(serde_json::json!({ "prompt": prompt }))
        })(),
        "aiVault.resolveSessionTitles" => (|| {
            if let Some(req_val) = params.get("requests").filter(|v| v.is_array()) {
                let requests: Vec<AiVaultTitleRequest> = serde_json::from_value(req_val.clone())?;
                let entries = store.resolve_session_title_requests(&requests)?;
                let mut map = HashMap::new();
                for entry in &entries {
                    map.insert(entry.session_id.clone(), entry.title.clone());
                }
                Ok(serde_json::json!({
                    "titles": entries,
                    "titlesMap": map,
                }))
            } else {
                let ids = extract_string_vec_param(&params, "sessionIds").unwrap_or_default();
                let map = store.resolve_session_titles(&ids)?;
                Ok(serde_json::json!({ "titles": map }))
            }
        })(),
        "aiVault.deleteSession" => (|| {
            let target =
                extract_str_param(&params, &["filePath", "sessionId", "id"]).ok_or_else(|| {
                    AiVaultError::InvalidArg("missing filePath or sessionId".to_owned())
                })?;
            let res = store.delete_session(target)?;
            Ok(serde_json::to_value(res)?)
        })(),
        "aiVault.prepareSessionResume" => (|| {
            let target =
                extract_str_param(&params, &["sessionId", "filePath", "id"]).ok_or_else(|| {
                    AiVaultError::InvalidArg("missing sessionId or filePath".to_owned())
                })?;
            let res = store.prepare_session_resume(target)?;
            Ok(serde_json::to_value(res)?)
        })(),
        "aiVault.prepareSessionHandoff" => (|| {
            let target =
                extract_str_param(&params, &["sessionId", "filePath", "id"]).ok_or_else(|| {
                    AiVaultError::InvalidArg("missing sessionId or filePath".to_owned())
                })?;
            let res = store.prepare_session_handoff(target)?;
            Ok(serde_json::to_value(res)?)
        })(),
        "aiVault.setSearchEnabled" => (|| {
            let enabled = params
                .get("enabled")
                .and_then(|v| v.as_bool())
                .ok_or_else(|| AiVaultError::InvalidArg("missing boolean 'enabled'".to_owned()))?;
            let status = store.set_search_enabled(enabled)?;
            Ok(serde_json::to_value(status)?)
        })(),
        "aiVault.searchStatus" | "aiVault.getSearchStatus" => (|| {
            let status = store.get_search_status()?;
            Ok(serde_json::to_value(status)?)
        })(),
        "aiVault.clearSearchIndex" => (|| {
            let status = store.clear_search_index()?;
            Ok(serde_json::to_value(status)?)
        })(),
        "aiVault.searchSessions" => (|| {
            let query = params.get("query").and_then(|v| v.as_str()).unwrap_or("");
            let filters = params.get("filters");
            let agents = filters
                .and_then(|f| extract_string_vec_param(f, "agents"))
                .or_else(|| extract_string_vec_param(&params, "agents"));
            let scope_paths = filters
                .and_then(|f| extract_string_vec_param(f, "scopePaths"))
                .or_else(|| extract_string_vec_param(&params, "scopePaths"));
            let limit = params
                .get("limit")
                .and_then(|v| v.as_u64())
                .and_then(|n| usize::try_from(n).ok())
                .unwrap_or(25);
            let offset = params
                .get("cursor")
                .and_then(|v| v.as_str())
                .and_then(|s| s.parse::<usize>().ok())
                .or_else(|| {
                    params
                        .get("offset")
                        .and_then(|v| v.as_u64())
                        .and_then(|n| usize::try_from(n).ok())
                })
                .unwrap_or(0);
            let res = store.search_sessions_with_options(
                query,
                agents.as_deref(),
                scope_paths.as_deref(),
                limit,
                offset,
            )?;
            Ok(serde_json::to_value(res)?)
        })(),
        "aiVault.getScanProgress" => {
            let key = extract_str_param(&params, &["scanKey", "scanId"]);
            let progress = store.get_scan_progress(key);
            Ok(serde_json::json!({ "progress": progress }))
        }
        "aiVault.listSubagentSessions" => (|| {
            let parent = extract_str_param(&params, &["parentFilePath", "filePath"]).unwrap_or("");
            let sessions = store.list_subagent_sessions(parent)?;
            Ok(serde_json::json!({ "sessions": sessions, "issues": [] }))
        })(),
        _ => return None,
    };
    Some(result.map_err(|e| e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_test_dirs(prefix: &str) -> (PathBuf, PathBuf, PathBuf) {
        let base = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
        let profile_dir = base.join("profile");
        let home_dir = base.join("home");
        (base, profile_dir, home_dir)
    }

    #[test]
    fn ai_vault_discovery_search_handoff_resume_and_safe_deletion() {
        let (base, profile_dir, home_dir) = temp_test_dirs("harpia-ai-vault");
        let claude_dir = home_dir.join(".claude").join("projects").join("demo-proj");
        let codex_dir = home_dir
            .join(".codex")
            .join("sessions")
            .join("2026")
            .join("12")
            .join("11");
        let profile_sessions = profile_dir.join("sessions");

        assert!(fs::create_dir_all(&claude_dir).is_ok());
        assert!(fs::create_dir_all(&codex_dir).is_ok());
        assert!(fs::create_dir_all(&profile_sessions).is_ok());

        let claude_file = claude_dir.join("claude-sess-1.jsonl");
        let claude_lines = [
            serde_json::json!({
                "type": "summary",
                "summary": "Fix Postgres connection pooling",
                "sessionId": "claude-sess-1",
                "cwd": "/workspace/demo-proj",
                "gitBranch": "fix/pg-pool"
            }),
            serde_json::json!({
                "type": "user",
                "sessionId": "claude-sess-1",
                "cwd": "/workspace/demo-proj",
                "message": { "role": "user", "content": "Diagnose idle timeout drops on Postgres pooler" }
            }),
            serde_json::json!({
                "type": "assistant",
                "sessionId": "claude-sess-1",
                "message": {
                    "role": "assistant",
                    "model": "claude-sonnet-4-5",
                    "content": [{ "type": "text", "text": "Adjusted max_connections and idle_timeout in pool config." }],
                    "usage": { "input_tokens": 120, "output_tokens": 80 }
                }
            }),
        ]
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join("\n");
        assert!(fs::write(&claude_file, claude_lines).is_ok());

        let codex_file = codex_dir.join("rollout-codex-2.jsonl");
        let codex_lines = [
            serde_json::json!({
                "type": "session_meta",
                "payload": {
                    "id": "codex-sess-2",
                    "cwd": "/workspace/billing",
                    "git": { "branch": "feat/stripe-webhook" }
                }
            }),
            serde_json::json!({
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": "user",
                    "content": [{ "type": "input_text", "text": "Verify Stripe idempotency header handling" }]
                }
            }),
            serde_json::json!({
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": "assistant",
                    "content": [{ "type": "output_text", "text": "Added regression tests for duplicate webhook deliveries." }]
                }
            }),
        ]
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join("\n");
        assert!(fs::write(&codex_file, codex_lines).is_ok());

        let store_res = AiVaultStore::open_with_home(profile_dir.clone(), Some(home_dir.clone()));
        assert!(store_res.is_ok());
        let Ok(store) = store_res else {
            let _ = fs::remove_dir_all(&base);
            return;
        };

        // List all sessions
        let listed = store.list_sessions(None, None, 50, 0);
        assert!(listed.is_ok());
        let Ok(listed) = listed else {
            let _ = fs::remove_dir_all(&base);
            return;
        };
        assert_eq!(listed.total, 2);
        assert_eq!(listed.sessions.len(), 2);

        // Filter by project
        let filtered = store.list_sessions(Some("/workspace/demo-proj"), None, 50, 0);
        assert!(filtered.is_ok());
        if let Ok(f) = filtered {
            assert_eq!(f.sessions.len(), 1);
            assert_eq!(f.sessions[0].session_id, "claude-sess-1");
            assert_eq!(f.sessions[0].title, "Fix Postgres connection pooling");
            assert_eq!(f.sessions[0].total_tokens, 200);
        }

        // First user prompt
        let prompt = store.get_first_user_prompt("claude-sess-1");
        assert!(prompt.is_ok());
        assert_eq!(
            prompt.ok().flatten().as_deref(),
            Some("Diagnose idle timeout drops on Postgres pooler")
        );

        // Title resolution
        let titles = store.resolve_session_titles(&[
            "claude-sess-1".to_owned(),
            "codex-sess-2".to_owned(),
            "missing-id".to_owned(),
        ]);
        assert!(titles.is_ok());
        if let Ok(map) = titles {
            assert_eq!(
                map.get("claude-sess-1").map(String::as_str),
                Some("Fix Postgres connection pooling")
            );
            assert!(map.contains_key("codex-sess-2"));
            assert!(!map.contains_key("missing-id"));
        }

        // Resume plan
        let resume = store.prepare_session_resume("codex-sess-2");
        assert!(resume.is_ok());
        if let Ok(plan) = resume {
            assert!(plan.ok);
            assert_eq!(plan.command, "codex");
            assert_eq!(plan.args, vec!["resume", "codex-sess-2"]);
            assert_eq!(plan.cwd.as_deref(), Some("/workspace/billing"));
        }

        // Handoff markdown + persisted handoff file
        let handoff = store.prepare_session_handoff("claude-sess-1");
        assert!(handoff.is_ok());
        if let Ok(plan) = handoff {
            assert!(plan.ok);
            assert!(
                plan.handoff_markdown
                    .contains("Fix Postgres connection pooling")
            );
            assert!(plan.handoff_markdown.contains("idle_timeout"));
            assert!(Path::new(&plan.transcript_path).is_file());
        }

        // Search enabled, search query, disable search, clear index
        let search_res = store.search_sessions("Postgres pooler");
        assert!(search_res.is_ok());
        if let Ok(sr) = search_res {
            assert_eq!(sr.kind, "results");
            assert_eq!(sr.hits.len(), 1);
            assert_eq!(sr.hits[0].session_id, "claude-sess-1");
        }

        let disabled = store.set_search_enabled(false);
        assert!(disabled.is_ok());
        if let Ok(st) = disabled {
            assert!(!st.enabled);
        }
        let blocked_search = store.search_sessions("Postgres");
        assert!(blocked_search.is_ok());
        if let Ok(sr) = blocked_search {
            assert_eq!(sr.kind, "unavailable");
            assert_eq!(sr.reason.as_deref(), Some("disabled"));
        }

        assert!(store.set_search_enabled(true).is_ok());
        let cleared = store.clear_search_index();
        assert!(cleared.is_ok());
        if let Ok(st) = cleared {
            assert_eq!(st.files_indexed, 0);
        }

        // Security negative control: delete_session MUST refuse paths outside allowed roots!
        let outside_file = base.join("outside-secret.jsonl");
        assert!(
            fs::write(
                &outside_file,
                "{\"role\":\"user\",\"content\":\"secret\"}\n"
            )
            .is_ok()
        );
        let traversal_path = claude_dir
            .join("..")
            .join("..")
            .join("..")
            .join("..")
            .join("outside-secret.jsonl");
        assert!(
            store
                .delete_session(&traversal_path.to_string_lossy())
                .is_err()
        );
        assert!(outside_file.exists());

        // Safe delete inside allowed root succeeds and removes file + index row
        let deleted = store.delete_session("codex-sess-2");
        assert!(deleted.is_ok());
        assert!(!codex_file.exists());

        // Dispatch RPC smoke test
        let rpc_res = dispatch_ai_vault_rpc(
            &store,
            "aiVault.listSessions",
            serde_json::json!({ "limit": 10 }),
        );
        assert!(matches!(rpc_res, Some(Ok(_))));
        assert!(dispatch_ai_vault_rpc(&store, "unknown.method", serde_json::json!({})).is_none());

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn ai_vault_delete_rejects_symlink_escape() {
        use std::os::unix::fs::symlink;

        let (base, profile_dir, home_dir) = temp_test_dirs("harpia-ai-vault-symlink");
        let claude_dir = home_dir.join(".claude").join("projects").join("p1");
        assert!(fs::create_dir_all(&claude_dir).is_ok());

        let victim = base.join("victim.jsonl");
        assert!(
            fs::write(
                &victim,
                "{\"role\":\"user\",\"content\":\"do not delete\"}\n"
            )
            .is_ok()
        );
        let link = claude_dir.join("evil-link.jsonl");
        assert!(symlink(&victim, &link).is_ok());

        let store_res = AiVaultStore::open_with_home(profile_dir, Some(home_dir));
        assert!(store_res.is_ok());
        if let Ok(store) = store_res {
            let res = store.delete_session(&link.to_string_lossy());
            assert!(res.is_err());
            assert!(victim.exists());
        }

        let _ = fs::remove_dir_all(&base);
    }
}
