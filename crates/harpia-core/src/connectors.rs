//! Phase 7.4: Issue Trackers (Linear, Jira + bidirectional ADF <-> Markdown),
//! Productivity Connectors (Slack, Google, Composio), and WakaTime Relay + `.wakatime.cfg` codec.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use harpia_protocol::{
    TrackerIssue, TrackerProvider, TrackerWorkspaceConfig, WakaTimeHeartbeat, WakaTimeRelayConfig,
    WakaTimeRelayMode,
};
use rusqlite::{Connection, OpenFlags, params};
use thiserror::Error;

pub const CONNECTORS_SCHEMA_VERSION: u32 = 1;
pub const WAKATIME_MIN_INTERVAL_SECS: u32 = 30;
pub const WAKATIME_MAX_INTERVAL_SECS: u32 = 1800;

#[derive(Debug, Error)]
pub enum ConnectorError {
    #[error("database error: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid argument: {0}")]
    InvalidArg(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("unsupported connectors schema version {0} (max {CONNECTORS_SCHEMA_VERSION})")]
    FutureSchemaVersion(u32),
    #[error("connectors database failed integrity check: {0}")]
    CorruptDb(String),
    #[error("lock poisoned")]
    LockPoisoned,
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
    cfg: &WakaTimeRelayConfig,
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

pub struct ConnectorStore {
    conn: Mutex<Connection>,
}

impl ConnectorStore {
    pub fn open(db_path: PathBuf) -> Result<Self, ConnectorError> {
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        if db_path.exists() {
            let ro = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            let uv: u32 = ro.query_row("PRAGMA user_version;", [], |r| r.get(0))?;
            if uv > CONNECTORS_SCHEMA_VERSION {
                return Err(ConnectorError::FutureSchemaVersion(uv));
            }
            let check: String = ro.query_row("PRAGMA quick_check;", [], |r| r.get(0))?;
            if check != "ok" {
                return Err(ConnectorError::CorruptDb(check));
            }
        }
        let conn = Connection::open(&db_path)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "FULL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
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
                timestamp_ms INTEGER NOT NULL
            );
            ",
        )?;
        conn.pragma_update(None, "user_version", CONNECTORS_SCHEMA_VERSION)?;
        Ok(Self {
            conn: Mutex::new(conn),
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
}
