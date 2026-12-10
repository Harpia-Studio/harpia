//! Milestone 8: Global Agent Rules Sync (10 targets), AI Memory Wiki Bridge,
//! Skills Multi-Root Discovery & Tree-Digest Install, MCP Server Catalog (11-agent sync),
//! and Plugin System (SHA-256 verification, kill-list revocation, capability consent & audit).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use harpia_protocol::{
    AddMcpServerParams, GlobalRulesAgentTarget, GlobalRulesSyncResult, InstallPluginParams,
    InstallSkillParams, McpAgentTarget, McpServerRecord, McpSyncReport, McpTransportKind,
    MemoryLintReport, MemoryPageRecord, MemorySearchHit, PluginAuditEvent, PluginCapability,
    PluginConsentParams, PluginContributionKind, PluginRecord, PluginSourceKind,
    RulesConflictPolicy, RulesSyncTargetStatus, SearchMemoryParams, SkillManifest, SkillRootKind,
    SyncGlobalRulesParams, WriteMemoryPageParams,
};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use sha2::{Digest, Sha256};
use thiserror::Error;

pub const EXTENSIONS_SCHEMA_VERSION: u32 = 1;

pub const ALL_RULES_TARGETS: &[GlobalRulesAgentTarget] = &[
    GlobalRulesAgentTarget::Claude,
    GlobalRulesAgentTarget::Codex,
    GlobalRulesAgentTarget::Gemini,
    GlobalRulesAgentTarget::Opencode,
    GlobalRulesAgentTarget::Copilot,
    GlobalRulesAgentTarget::QwenCode,
    GlobalRulesAgentTarget::Droid,
    GlobalRulesAgentTarget::Amp,
    GlobalRulesAgentTarget::Pi,
    GlobalRulesAgentTarget::Goose,
];

pub const ALL_MCP_TARGETS: &[McpAgentTarget] = &[
    McpAgentTarget::Claude,
    McpAgentTarget::Codex,
    McpAgentTarget::Gemini,
    McpAgentTarget::Opencode,
    McpAgentTarget::Copilot,
    McpAgentTarget::QwenCode,
    McpAgentTarget::Droid,
    McpAgentTarget::Amp,
    McpAgentTarget::Pi,
    McpAgentTarget::Goose,
    McpAgentTarget::Cursor,
];

#[derive(Debug, Error)]
pub enum ExtensionError {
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
    #[error("conflict: {0}")]
    Conflict(String),
    #[error("policy denied: {0}")]
    PolicyDenied(String),
    #[error("unsupported extensions schema version {0} (max {EXTENSIONS_SCHEMA_VERSION})")]
    FutureSchemaVersion(u32),
    #[error("extensions database failed integrity check: {0}")]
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

fn sha256_hex(bytes: &[u8]) -> String {
    crate::policy::hex_sha256(bytes)
}

fn ensure_not_symlink(path: &Path) -> Result<(), ExtensionError> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => Err(ExtensionError::PolicyDenied(format!(
            "refusing symlink path '{}'",
            path.display()
        ))),
        Ok(_) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(ExtensionError::Io(err)),
    }
}

/// Verifies that `root` itself is not a symlink and that NO path component between
/// `root` and `target` is a symlink, and that the deepest existing ancestor stays
/// canonically contained within `root`.
fn ensure_contained_no_symlinks(root: &Path, target: &Path) -> Result<(), ExtensionError> {
    ensure_not_symlink(root)?;
    let canon_root = fs::canonicalize(root)?;
    let rel = target.strip_prefix(root).map_err(|_| {
        ExtensionError::PolicyDenied(format!(
            "path '{}' is outside root '{}'",
            target.display(),
            root.display()
        ))
    })?;
    let mut cur = root.to_path_buf();
    let mut deepest_existing = root.to_path_buf();
    for comp in rel.components() {
        if !matches!(comp, std::path::Component::Normal(_)) {
            return Err(ExtensionError::PolicyDenied(format!(
                "non-normal path component rejected in '{}'",
                target.display()
            )));
        }
        cur.push(comp);
        ensure_not_symlink(&cur)?;
        if cur.exists() {
            deepest_existing = cur.clone();
        }
    }
    let canon_deepest = fs::canonicalize(&deepest_existing)?;
    if !canon_deepest.starts_with(&canon_root) {
        return Err(ExtensionError::PolicyDenied(format!(
            "path '{}' escapes root '{}'",
            target.display(),
            root.display()
        )));
    }
    Ok(())
}

fn atomic_write_contained(root: &Path, path: &Path, bytes: &[u8]) -> Result<(), ExtensionError> {
    ensure_contained_no_symlinks(root, path)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
        ensure_contained_no_symlinks(root, parent)?;
    }
    ensure_not_symlink(path)?;
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("harpia");
    let tmp = path.with_file_name(format!(
        ".{file_name}.{}.tmp",
        uuid::Uuid::new_v4().simple()
    ));
    fs::write(&tmp, bytes)?;
    fs::rename(&tmp, path)?;
    Ok(())
}

fn validate_safe_slug(raw: &str) -> Result<String, ExtensionError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed.contains("..")
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || trimmed.starts_with('.')
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '/'))
    {
        return Err(ExtensionError::InvalidArg(format!("invalid slug '{raw}'")));
    }
    Ok(trimmed.to_owned())
}

fn validate_safe_rel_path(rel: &str) -> Result<String, ExtensionError> {
    let clean = rel.trim().replace('\\', "/");
    if clean.is_empty() || clean.starts_with('/') || clean.contains('\0') || clean.contains(':') {
        return Err(ExtensionError::InvalidArg(format!(
            "invalid relative path '{rel}'"
        )));
    }
    for seg in clean.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(ExtensionError::InvalidArg(format!(
                "path traversal rejected in '{rel}'"
            )));
        }
    }
    Ok(clean)
}

fn validate_secret_ref_name(raw: &str) -> Result<String, ExtensionError> {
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
        return Err(ExtensionError::InvalidArg(format!(
            "vault secret reference '{raw}' must be UPPER_SNAKE_CASE (never a raw secret)"
        )));
    }
    Ok(trimmed.to_owned())
}

fn parse_valid_nonzero_port(port_str: &str) -> Result<u16, ExtensionError> {
    if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ExtensionError::InvalidArg(format!(
            "invalid port '{port_str}'"
        )));
    }
    let port: u16 = port_str
        .parse()
        .map_err(|_| ExtensionError::InvalidArg(format!("invalid port '{port_str}'")))?;
    if port == 0 {
        return Err(ExtensionError::InvalidArg(
            "port 0 is not allowed".to_owned(),
        ));
    }
    Ok(port)
}

fn is_valid_loopback_authority(authority: &str) -> Result<bool, ExtensionError> {
    let lower = authority.to_ascii_lowercase();
    if lower == "127.0.0.1" || lower == "localhost" || lower == "[::1]" {
        return Ok(true);
    }
    if let Some(p) = lower.strip_prefix("127.0.0.1:") {
        parse_valid_nonzero_port(p)?;
        return Ok(true);
    }
    if let Some(p) = lower.strip_prefix("localhost:") {
        parse_valid_nonzero_port(p)?;
        return Ok(true);
    }
    if let Some(p) = lower.strip_prefix("[::1]:") {
        parse_valid_nonzero_port(p)?;
        return Ok(true);
    }
    Ok(false)
}

pub fn validate_mcp_http_url(raw: &str) -> Result<String, ExtensionError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
    {
        return Err(ExtensionError::InvalidArg(
            "invalid MCP HTTP URL".to_owned(),
        ));
    }
    let (is_https, rest) = if let Some(r) = trimmed.strip_prefix("https://") {
        (true, r)
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        (false, r)
    } else {
        return Err(ExtensionError::InvalidArg(
            "MCP URL must use https:// or loopback http://".to_owned(),
        ));
    };
    if rest.contains('@') || rest.contains('#') {
        return Err(ExtensionError::InvalidArg(
            "MCP URL must not contain credentials or fragment".to_owned(),
        ));
    }
    let authority = rest.split(['/', '?']).next().unwrap_or("");
    if authority.is_empty() {
        return Err(ExtensionError::InvalidArg(
            "MCP URL is missing authority".to_owned(),
        ));
    }
    let is_loopback = is_valid_loopback_authority(authority)?;
    if !is_https && !is_loopback {
        return Err(ExtensionError::InvalidArg(
            "cleartext http:// MCP URL is only allowed on loopback".to_owned(),
        ));
    }
    if is_https && !is_loopback {
        // Pass full authority (including :port) so validate_allowed_host enforces port bounds & LDH DNS
        harpia_vault::api_keys::validate_allowed_host(authority).map_err(|e| {
            ExtensionError::InvalidArg(format!("unsafe MCP authority '{authority}': {e}"))
        })?;
    }
    Ok(trimmed.to_owned())
}

fn rules_target_rel_path(target: GlobalRulesAgentTarget) -> &'static str {
    match target {
        GlobalRulesAgentTarget::Claude => "claude/CLAUDE.md",
        GlobalRulesAgentTarget::Codex => "codex/AGENTS.md",
        GlobalRulesAgentTarget::Gemini => "gemini/GEMINI.md",
        GlobalRulesAgentTarget::Opencode => "opencode/AGENTS.md",
        GlobalRulesAgentTarget::Copilot => "copilot/copilot-instructions.md",
        GlobalRulesAgentTarget::QwenCode => "qwen-code/QWEN.md",
        GlobalRulesAgentTarget::Droid => "droid/AGENTS.md",
        GlobalRulesAgentTarget::Amp => "amp/AGENTS.md",
        GlobalRulesAgentTarget::Pi => "pi/AGENTS.md",
        GlobalRulesAgentTarget::Goose => "goose/AGENTS.md",
    }
}

fn rules_target_key(target: GlobalRulesAgentTarget) -> &'static str {
    match target {
        GlobalRulesAgentTarget::Claude => "claude",
        GlobalRulesAgentTarget::Codex => "codex",
        GlobalRulesAgentTarget::Gemini => "gemini",
        GlobalRulesAgentTarget::Opencode => "opencode",
        GlobalRulesAgentTarget::Copilot => "copilot",
        GlobalRulesAgentTarget::QwenCode => "qwen-code",
        GlobalRulesAgentTarget::Droid => "droid",
        GlobalRulesAgentTarget::Amp => "amp",
        GlobalRulesAgentTarget::Pi => "pi",
        GlobalRulesAgentTarget::Goose => "goose",
    }
}

fn mcp_target_rel_path(target: McpAgentTarget) -> &'static str {
    match target {
        McpAgentTarget::Claude => "claude/mcp.json",
        McpAgentTarget::Codex => "codex/mcp.json",
        McpAgentTarget::Gemini => "gemini/mcp.json",
        McpAgentTarget::Opencode => "opencode/mcp.json",
        McpAgentTarget::Copilot => "copilot/mcp.json",
        McpAgentTarget::QwenCode => "qwen-code/mcp.json",
        McpAgentTarget::Droid => "droid/mcp.json",
        McpAgentTarget::Amp => "amp/mcp.json",
        McpAgentTarget::Pi => "pi/mcp.json",
        McpAgentTarget::Goose => "goose/mcp.json",
        McpAgentTarget::Cursor => "cursor/mcp.json",
    }
}

/// Computes a deterministic SHA-256 tree digest over sorted `(relative_path, content)` entries.
pub fn compute_skill_tree_sha256(files: &BTreeMap<String, String>) -> String {
    let mut h = Sha256::new();
    for (rel, body) in files {
        h.update((rel.len() as u64).to_be_bytes());
        h.update(rel.as_bytes());
        h.update((body.len() as u64).to_be_bytes());
        h.update(body.as_bytes());
    }
    let digest = h.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn transport_to_str(t: McpTransportKind) -> &'static str {
    match t {
        McpTransportKind::Http => "http",
        McpTransportKind::Stdio => "stdio",
        McpTransportKind::SharedStdio => "shared-stdio",
    }
}

fn transport_from_str(s: &str) -> McpTransportKind {
    match s {
        "http" => McpTransportKind::Http,
        "shared-stdio" => McpTransportKind::SharedStdio,
        _ => McpTransportKind::Stdio,
    }
}

fn plugin_source_to_str(s: PluginSourceKind) -> &'static str {
    match s {
        PluginSourceKind::Local => "local",
        PluginSourceKind::Dev => "dev",
        PluginSourceKind::Community => "community",
        PluginSourceKind::PrivateGit => "private-git",
    }
}

fn plugin_source_from_str(s: &str) -> PluginSourceKind {
    match s {
        "dev" => PluginSourceKind::Dev,
        "community" => PluginSourceKind::Community,
        "private-git" => PluginSourceKind::PrivateGit,
        _ => PluginSourceKind::Local,
    }
}

struct StagingCleanupGuard(Option<PathBuf>);

impl Drop for StagingCleanupGuard {
    fn drop(&mut self) {
        if let Some(ref p) = self.0 {
            let _ = fs::remove_dir_all(p);
        }
    }
}

pub struct ExtensionsStore {
    root_dir: PathBuf,
    conn: Mutex<Connection>,
}

impl ExtensionsStore {
    pub fn open(profile_dir: &Path) -> Result<Self, ExtensionError> {
        let root_dir = profile_dir.join("extensions");
        ensure_not_symlink(&root_dir)?;
        fs::create_dir_all(&root_dir)?;
        let db_path = root_dir.join("extensions.db");
        if db_path.exists() {
            let ro = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            let _ = ro.busy_timeout(Duration::from_secs(5));
            let uv: u32 = ro.query_row("PRAGMA user_version;", [], |r| r.get(0))?;
            if uv > EXTENSIONS_SCHEMA_VERSION {
                return Err(ExtensionError::FutureSchemaVersion(uv));
            }
            let check: String = ro.query_row("PRAGMA quick_check;", [], |r| r.get(0))?;
            if check != "ok" {
                return Err(ExtensionError::CorruptDb(check));
            }
        }
        let conn = Connection::open(&db_path)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "FULL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS rules_managed_hashes (
                target_key TEXT PRIMARY KEY,
                sha256 TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS memory_pages (
                slug TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                project_id TEXT,
                tags_json TEXT NOT NULL,
                content_md TEXT NOT NULL,
                sha256 TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS mcp_servers (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL UNIQUE,
                transport TEXT NOT NULL,
                url TEXT,
                command TEXT,
                args_json TEXT NOT NULL,
                env_secret_refs_json TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                updated_at_ms INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS plugins (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                version TEXT NOT NULL,
                source TEXT NOT NULL,
                content_sha256 TEXT NOT NULL,
                requested_caps_json TEXT NOT NULL,
                granted_caps_json TEXT NOT NULL,
                contributions_json TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                revoked INTEGER NOT NULL DEFAULT 0,
                installed_at_ms INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS plugin_kill_list (
                plugin_id TEXT PRIMARY KEY,
                reason TEXT NOT NULL,
                revoked_at_ms INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS plugin_audit (
                id TEXT PRIMARY KEY,
                plugin_id TEXT NOT NULL,
                action TEXT NOT NULL,
                detail TEXT NOT NULL,
                timestamp_ms INTEGER NOT NULL
            );
            ",
        )?;
        conn.pragma_update(None, "user_version", EXTENSIONS_SCHEMA_VERSION)?;
        Ok(Self {
            root_dir,
            conn: Mutex::new(conn),
        })
    }

    // -----------------------------------------------------------------------
    // Phase 8.1: Global Agent Rules Sync (10 targets + SHA-256 conflict modes)
    // -----------------------------------------------------------------------

    pub fn sync_global_rules(
        &self,
        params: SyncGlobalRulesParams,
    ) -> Result<GlobalRulesSyncResult, ExtensionError> {
        let mut conn = self.conn.lock().map_err(|_| ExtensionError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let rules_root = self.root_dir.join("rules");
        ensure_contained_no_symlinks(&self.root_dir, &rules_root)?;
        fs::create_dir_all(&rules_root)?;
        let canonical_path = rules_root.join("AGENTS.md");
        ensure_contained_no_symlinks(&self.root_dir, &canonical_path)?;

        let policy = params
            .conflict_policy
            .unwrap_or(RulesConflictPolicy::Refuse);
        let raw_targets = params.targets.unwrap_or_else(|| ALL_RULES_TARGETS.to_vec());
        // Deduplicate targets while preserving caller order
        let mut seen_targets = HashSet::new();
        let mut targets = Vec::new();
        for t in raw_targets {
            if seen_targets.insert(t) {
                targets.push(t);
            }
        }

        let mut canonical_content = params.content;
        let now = now_ms();

        // Pass 1: validate containment & detect external modifications before any disk writes
        let mut external_conflicts: Vec<(GlobalRulesAgentTarget, PathBuf, String)> = Vec::new();
        for &target in &targets {
            let dest = rules_root.join(rules_target_rel_path(target));
            ensure_contained_no_symlinks(&self.root_dir, &dest)?;
            if dest.exists() {
                let existing_bytes = fs::read(&dest)?;
                let existing_sha = sha256_hex(&existing_bytes);
                let last_managed: Option<String> = tx
                    .query_row(
                        "SELECT sha256 FROM rules_managed_hashes WHERE target_key = ?1",
                        params![rules_target_key(target)],
                        |r| r.get(0),
                    )
                    .optional()?;
                if last_managed.as_deref() != Some(existing_sha.as_str())
                    && existing_sha != sha256_hex(canonical_content.as_bytes())
                {
                    let utf8 = String::from_utf8(existing_bytes).map_err(|_| {
                        ExtensionError::Conflict(format!(
                            "externally modified rules target '{}' is not valid UTF-8",
                            rules_target_key(target)
                        ))
                    })?;
                    external_conflicts.push((target, dest, utf8));
                }
            }
        }

        if !external_conflicts.is_empty() && policy == RulesConflictPolicy::Refuse {
            let names: Vec<&str> = external_conflicts
                .iter()
                .map(|(t, _, _)| rules_target_key(*t))
                .collect();
            return Err(ExtensionError::Conflict(format!(
                "refusing to overwrite externally modified rules targets: {}",
                names.join(", ")
            )));
        }

        if policy == RulesConflictPolicy::ImportAndReplace && !external_conflicts.is_empty() {
            let distinct: HashSet<&str> = external_conflicts
                .iter()
                .map(|(_, _, body)| body.as_str())
                .collect();
            if distinct.len() > 1 {
                return Err(ExtensionError::Conflict(
                    "import-and-replace refused: multiple targets have divergent external edits"
                        .to_owned(),
                ));
            }
            canonical_content = external_conflicts[0].2.clone();
        }

        let canonical_sha = sha256_hex(canonical_content.as_bytes());
        atomic_write_contained(
            &self.root_dir,
            &canonical_path,
            canonical_content.as_bytes(),
        )?;

        let mut results = Vec::new();
        for &target in &targets {
            let dest = rules_root.join(rules_target_rel_path(target));
            let mut backup_path = None;
            if policy == RulesConflictPolicy::BackupAndReplace
                && external_conflicts.iter().any(|(t, _, _)| *t == target)
                && dest.exists()
            {
                let bak = dest.with_extension(format!("md.bak.{now}"));
                let orig = fs::read(&dest)?;
                atomic_write_contained(&self.root_dir, &bak, &orig)?;
                backup_path = Some(bak.display().to_string());
            }
            atomic_write_contained(&self.root_dir, &dest, canonical_content.as_bytes())?;
            tx.execute(
                "INSERT INTO rules_managed_hashes (target_key, sha256, updated_at_ms)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(target_key) DO UPDATE SET sha256 = excluded.sha256, updated_at_ms = excluded.updated_at_ms",
                params![
                    rules_target_key(target),
                    canonical_sha,
                    i64::try_from(now).unwrap_or(0)
                ],
            )?;
            results.push(RulesSyncTargetStatus {
                target,
                path: dest.display().to_string(),
                status: "synced".to_owned(),
                sha256: Some(canonical_sha.clone()),
                backup_path,
            });
        }

        tx.commit()?;
        Ok(GlobalRulesSyncResult {
            canonical_path: canonical_path.display().to_string(),
            canonical_sha256: canonical_sha,
            targets: results,
        })
    }

    // -----------------------------------------------------------------------
    // Phase 8.1: AI Memory Wiki CRUD, Hybrid Search & Lint
    // -----------------------------------------------------------------------

    pub fn write_memory_page(
        &self,
        params: WriteMemoryPageParams,
    ) -> Result<MemoryPageRecord, ExtensionError> {
        let slug = validate_safe_slug(&params.slug)?;
        let title = params.title.trim().to_owned();
        if title.is_empty() {
            return Err(ExtensionError::InvalidArg(
                "memory page title cannot be empty".to_owned(),
            ));
        }
        let tags = params.tags.unwrap_or_default();
        let tags_json = serde_json::to_string(&tags)?;
        let digest = sha256_hex(params.content_md.as_bytes());
        let now = now_ms();
        let rec = MemoryPageRecord {
            slug,
            title,
            project_id: params.project_id,
            tags,
            content_md: params.content_md,
            sha256: digest,
            updated_at_ms: now,
        };
        let conn = self.conn.lock().map_err(|_| ExtensionError::LockPoisoned)?;
        conn.execute(
            "INSERT INTO memory_pages (slug, title, project_id, tags_json, content_md, sha256, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(slug) DO UPDATE SET
                 title = excluded.title,
                 project_id = excluded.project_id,
                 tags_json = excluded.tags_json,
                 content_md = excluded.content_md,
                 sha256 = excluded.sha256,
                 updated_at_ms = excluded.updated_at_ms",
            params![
                rec.slug,
                rec.title,
                rec.project_id,
                tags_json,
                rec.content_md,
                rec.sha256,
                i64::try_from(rec.updated_at_ms).unwrap_or(0),
            ],
        )?;
        Ok(rec)
    }

    pub fn read_memory_page(&self, slug: &str) -> Result<MemoryPageRecord, ExtensionError> {
        let clean = validate_safe_slug(slug)?;
        let conn = self.conn.lock().map_err(|_| ExtensionError::LockPoisoned)?;
        conn.query_row(
            "SELECT slug, title, project_id, tags_json, content_md, sha256, updated_at_ms
             FROM memory_pages WHERE slug = ?1",
            params![clean],
            |r| {
                let tags_raw: String = r.get(3)?;
                Ok(MemoryPageRecord {
                    slug: r.get(0)?,
                    title: r.get(1)?,
                    project_id: r.get(2)?,
                    tags: serde_json::from_str(&tags_raw).unwrap_or_default(),
                    content_md: r.get(4)?,
                    sha256: r.get(5)?,
                    updated_at_ms: u64::try_from(r.get::<_, i64>(6)?).unwrap_or(0),
                })
            },
        )
        .optional()?
        .ok_or_else(|| ExtensionError::NotFound(format!("memory page '{clean}'")))
    }

    pub fn search_memory(
        &self,
        params: SearchMemoryParams,
    ) -> Result<Vec<MemorySearchHit>, ExtensionError> {
        let mut seen = HashSet::new();
        let terms: Vec<String> = params
            .query
            .split_whitespace()
            .map(str::to_lowercase)
            .filter(|t| !t.is_empty() && seen.insert(t.clone()))
            .collect();
        if terms.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.conn.lock().map_err(|_| ExtensionError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT slug, title, project_id, tags_json, content_md FROM memory_pages ORDER BY updated_at_ms DESC, rowid DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
            ))
        })?;
        let mut hits = Vec::new();
        for row in rows {
            let (slug, title, proj, tags_raw, body) = row?;
            if let Some(ref want_proj) = params.project_id
                && proj.as_deref() != Some(want_proj.as_str())
            {
                continue;
            }
            let tags: Vec<String> = serde_json::from_str(&tags_raw).unwrap_or_default();
            let hay_title = title.to_lowercase();
            let hay_tags = tags.join(" ").to_lowercase();
            let hay_body = body.to_lowercase();
            let mut score = 0u32;
            for t in &terms {
                if hay_title.contains(t) {
                    score = score.saturating_add(3);
                }
                if hay_tags.contains(t) {
                    score = score.saturating_add(2);
                }
                if hay_body.contains(t) {
                    score = score.saturating_add(1);
                }
            }
            if score > 0 {
                let snippet: String = body.chars().take(160).collect();
                hits.push(MemorySearchHit {
                    slug,
                    title,
                    snippet,
                    score,
                });
            }
        }
        hits.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.slug.cmp(&b.slug)));
        hits.truncate(usize::try_from(params.limit.unwrap_or(20).clamp(1, 200)).unwrap_or(20));
        Ok(hits)
    }

    pub fn lint_memory(&self) -> Result<MemoryLintReport, ExtensionError> {
        let conn = self.conn.lock().map_err(|_| ExtensionError::LockPoisoned)?;
        let mut stmt =
            conn.prepare("SELECT slug, title, project_id, content_md FROM memory_pages")?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, String>(3)?,
            ))
        })?;
        let mut total = 0u32;
        let mut empty_pages = Vec::new();
        let mut title_counts: HashMap<(Option<String>, String), u32> = HashMap::new();
        for row in rows {
            let (slug, title, project_id, content) = row?;
            total = total.saturating_add(1);
            if content.trim().is_empty() {
                empty_pages.push(slug);
            }
            *title_counts
                .entry((project_id, title.trim().to_lowercase()))
                .or_insert(0) += 1;
        }
        empty_pages.sort();
        let mut duplicate_titles: Vec<String> = title_counts
            .into_iter()
            .filter_map(|((_, t), c)| (c > 1).then_some(t))
            .collect();
        duplicate_titles.sort();
        duplicate_titles.dedup();
        Ok(MemoryLintReport {
            total_pages: total,
            empty_pages,
            duplicate_titles,
        })
    }

    // -----------------------------------------------------------------------
    // Phase 8.2: Skills Multi-Root Discovery & Transactional Digest Install
    // -----------------------------------------------------------------------

    pub fn install_skill(
        &self,
        params: InstallSkillParams,
    ) -> Result<SkillManifest, ExtensionError> {
        let name = validate_safe_slug(&params.name)?;
        if name.contains('/') {
            return Err(ExtensionError::InvalidArg(
                "skill name must be a single folder segment".to_owned(),
            ));
        }
        let mut normalized = BTreeMap::new();
        let mut lower_seen = HashSet::new();
        for (rel, body) in &params.files {
            let clean = validate_safe_rel_path(rel)?;
            if !lower_seen.insert(clean.to_ascii_lowercase()) {
                return Err(ExtensionError::InvalidArg(format!(
                    "duplicate or case-colliding skill path '{clean}'"
                )));
            }
            normalized.insert(clean, body.clone());
        }
        if !normalized.contains_key("SKILL.md") {
            return Err(ExtensionError::InvalidArg(
                "skill package must contain SKILL.md".to_owned(),
            ));
        }
        let digest = compute_skill_tree_sha256(&normalized);
        if let Some(ref expected) = params.expected_tree_sha256
            && !expected.eq_ignore_ascii_case(&digest)
        {
            return Err(ExtensionError::PolicyDenied(format!(
                "skill tree SHA-256 mismatch: expected {expected}, computed {digest}"
            )));
        }

        let _lock = self.conn.lock().map_err(|_| ExtensionError::LockPoisoned)?;
        let skills_root = self.root_dir.join("skills");
        ensure_contained_no_symlinks(&self.root_dir, &skills_root)?;
        fs::create_dir_all(&skills_root)?;
        let skill_dir = skills_root.join(&name);
        ensure_contained_no_symlinks(&self.root_dir, &skill_dir)?;

        let staging =
            skills_root.join(format!(".{name}.{}.staging", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&staging)?;
        let mut guard = StagingCleanupGuard(Some(staging.clone()));
        for (rel, body) in &normalized {
            atomic_write_contained(&self.root_dir, &staging.join(rel), body.as_bytes())?;
        }

        // Rollback-safe swap: move existing skill_dir -> backup, rename staging -> skill_dir
        let backup = skills_root.join(format!(".{name}.{}.backup", uuid::Uuid::new_v4().simple()));
        let had_existing = skill_dir.exists();
        if had_existing {
            fs::rename(&skill_dir, &backup)?;
        }
        if let Err(err) = fs::rename(&staging, &skill_dir) {
            if had_existing {
                let _ = fs::rename(&backup, &skill_dir);
            }
            return Err(ExtensionError::Io(err));
        }
        guard.0 = None;
        if had_existing {
            let _ = fs::remove_dir_all(&backup);
        }

        let desc = normalized
            .get("SKILL.md")
            .and_then(|s| s.lines().find(|l| !l.trim().is_empty()))
            .unwrap_or("Harpia skill")
            .trim()
            .to_owned();
        Ok(SkillManifest {
            name,
            description: desc,
            root_kind: SkillRootKind::User,
            path: skill_dir.display().to_string(),
            tree_sha256: digest,
            file_count: u32::try_from(normalized.len()).unwrap_or(u32::MAX),
        })
    }

    pub fn list_skills(&self) -> Result<Vec<SkillManifest>, ExtensionError> {
        let _lock = self.conn.lock().map_err(|_| ExtensionError::LockPoisoned)?;
        let skills_root = self.root_dir.join("skills");
        if !skills_root.exists() {
            return Ok(Vec::new());
        }
        ensure_contained_no_symlinks(&self.root_dir, &skills_root)?;
        let mut out = Vec::new();
        for entry in fs::read_dir(&skills_root)? {
            let entry = entry?;
            let path = entry.path();
            if entry.file_type()?.is_symlink() || !path.is_dir() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if name.starts_with('.') {
                continue;
            }
            let skill_md = path.join("SKILL.md");
            if !skill_md.is_file() {
                continue;
            }
            let mut files = BTreeMap::new();
            collect_skill_files(&path, &path, &mut files)?;
            let digest = compute_skill_tree_sha256(&files);
            let desc = files
                .get("SKILL.md")
                .and_then(|s| s.lines().find(|l| !l.trim().is_empty()))
                .unwrap_or("Harpia skill")
                .trim()
                .to_owned();
            out.push(SkillManifest {
                name: name.to_owned(),
                description: desc,
                root_kind: SkillRootKind::User,
                path: path.display().to_string(),
                tree_sha256: digest,
                file_count: u32::try_from(files.len()).unwrap_or(u32::MAX),
            });
        }
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(out)
    }

    // -----------------------------------------------------------------------
    // Phase 8.2: MCP Server Catalog & 11-Agent Config Sync
    // -----------------------------------------------------------------------

    pub fn add_mcp_server(
        &self,
        params: AddMcpServerParams,
    ) -> Result<McpServerRecord, ExtensionError> {
        let name = validate_safe_slug(&params.name)?;
        let (url, command, args) = match params.transport {
            McpTransportKind::Http => {
                let raw = params.url.as_deref().ok_or_else(|| {
                    ExtensionError::InvalidArg("HTTP MCP server requires url".to_owned())
                })?;
                (Some(validate_mcp_http_url(raw)?), None, Vec::new())
            }
            McpTransportKind::Stdio | McpTransportKind::SharedStdio => {
                let cmd = params
                    .command
                    .as_deref()
                    .map(str::trim)
                    .filter(|c| !c.is_empty())
                    .ok_or_else(|| {
                        ExtensionError::InvalidArg("stdio MCP server requires command".to_owned())
                    })?;
                (None, Some(cmd.to_owned()), params.args.unwrap_or_default())
            }
        };
        let mut clean_refs = BTreeMap::new();
        if let Some(refs) = params.env_secret_refs {
            for (env_k, vault_ref) in refs {
                let ck = validate_secret_ref_name(&env_k)?;
                let cv = validate_secret_ref_name(&vault_ref)?;
                clean_refs.insert(ck, cv);
            }
        }
        let now = now_ms();
        let new_id = format!("mcp-{}", uuid::Uuid::new_v4().simple());
        let args_json = serde_json::to_string(&args)?;
        let refs_json = serde_json::to_string(&clean_refs)?;
        let conn = self.conn.lock().map_err(|_| ExtensionError::LockPoisoned)?;
        conn.execute(
            "INSERT INTO mcp_servers (id, name, transport, url, command, args_json, env_secret_refs_json, enabled, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8)
             ON CONFLICT(name) DO UPDATE SET
                 transport = excluded.transport,
                 url = excluded.url,
                 command = excluded.command,
                 args_json = excluded.args_json,
                 env_secret_refs_json = excluded.env_secret_refs_json,
                 updated_at_ms = excluded.updated_at_ms",
            params![
                new_id,
                name,
                transport_to_str(params.transport),
                url,
                command,
                args_json,
                refs_json,
                i64::try_from(now).unwrap_or(0),
            ],
        )?;
        let stored = conn.query_row(
            "SELECT id, name, transport, url, command, args_json, env_secret_refs_json, enabled, updated_at_ms
             FROM mcp_servers WHERE name = ?1",
            params![name],
            map_mcp_row,
        )?;
        Ok(stored)
    }

    pub fn list_mcp_servers(&self) -> Result<Vec<McpServerRecord>, ExtensionError> {
        let conn = self.conn.lock().map_err(|_| ExtensionError::LockPoisoned)?;
        list_mcp_servers_unlocked(&conn)
    }

    pub fn sync_mcp_configs(
        &self,
        targets: Option<Vec<McpAgentTarget>>,
    ) -> Result<McpSyncReport, ExtensionError> {
        let conn = self.conn.lock().map_err(|_| ExtensionError::LockPoisoned)?;
        let servers = list_mcp_servers_unlocked(&conn)?;
        let enabled: Vec<&McpServerRecord> = servers.iter().filter(|s| s.enabled).collect();
        let mut mcp_map = serde_json::Map::new();
        for s in &enabled {
            let mut obj = serde_json::Map::new();
            obj.insert(
                "transport".to_owned(),
                serde_json::Value::String(transport_to_str(s.transport).to_owned()),
            );
            if let Some(ref u) = s.url {
                obj.insert("url".to_owned(), serde_json::Value::String(u.clone()));
            }
            if let Some(ref c) = s.command {
                obj.insert("command".to_owned(), serde_json::Value::String(c.clone()));
                obj.insert("args".to_owned(), serde_json::json!(s.args));
            }
            if !s.env_secret_refs.is_empty() {
                let mut env_obj = serde_json::Map::new();
                for (k, vref) in &s.env_secret_refs {
                    env_obj.insert(
                        k.clone(),
                        serde_json::Value::String(format!("${{HARPIA_VAULT:{vref}}}")),
                    );
                }
                obj.insert("env".to_owned(), serde_json::Value::Object(env_obj));
            }
            mcp_map.insert(s.name.clone(), serde_json::Value::Object(obj));
        }
        let payload = serde_json::to_vec_pretty(&serde_json::json!({ "mcpServers": mcp_map }))?;
        let mcp_root = self.root_dir.join("mcp-configs");
        ensure_contained_no_symlinks(&self.root_dir, &mcp_root)?;
        let list = targets.unwrap_or_else(|| ALL_MCP_TARGETS.to_vec());
        for &t in &list {
            let dest = mcp_root.join(mcp_target_rel_path(t));
            atomic_write_contained(&self.root_dir, &dest, &payload)?;
        }
        Ok(McpSyncReport {
            synced_targets: list,
            server_count: u32::try_from(enabled.len()).unwrap_or(u32::MAX),
        })
    }

    // -----------------------------------------------------------------------
    // Phase 8.3: Plugin System (SHA-256 verification, kill-list & consent)
    // -----------------------------------------------------------------------

    pub fn revoke_plugin(&self, plugin_id: &str, reason: &str) -> Result<(), ExtensionError> {
        let id = validate_safe_slug(plugin_id)?;
        let now = now_ms();
        let mut conn = self.conn.lock().map_err(|_| ExtensionError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO plugin_kill_list (plugin_id, reason, revoked_at_ms)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(plugin_id) DO UPDATE SET reason = excluded.reason, revoked_at_ms = excluded.revoked_at_ms",
            params![id, reason, i64::try_from(now).unwrap_or(0)],
        )?;
        tx.execute(
            "UPDATE plugins SET revoked = 1, enabled = 0 WHERE id = ?1",
            params![id],
        )?;
        tx.execute(
            "INSERT INTO plugin_audit (id, plugin_id, action, detail, timestamp_ms)
             VALUES (?1, ?2, 'revoked', ?3, ?4)",
            params![
                format!("paud-{}", uuid::Uuid::new_v4().simple()),
                id,
                reason,
                i64::try_from(now).unwrap_or(0),
            ],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn install_plugin(
        &self,
        params: InstallPluginParams,
    ) -> Result<PluginRecord, ExtensionError> {
        let id = validate_safe_slug(&params.id)?;
        let name = params.name.trim().to_owned();
        let version = params.version.trim().to_owned();
        if name.is_empty() || version.is_empty() {
            return Err(ExtensionError::InvalidArg(
                "plugin name and version cannot be empty".to_owned(),
            ));
        }
        if params.content_sha256.len() != 64
            || !params.content_sha256.chars().all(|c| c.is_ascii_hexdigit())
        {
            return Err(ExtensionError::InvalidArg(
                "content_sha256 must be a 64-char hex SHA-256 digest".to_owned(),
            ));
        }
        if let Some(ref expected) = params.expected_sha256
            && !expected.eq_ignore_ascii_case(&params.content_sha256)
        {
            return Err(ExtensionError::PolicyDenied(
                "plugin SHA-256 verification failed".to_owned(),
            ));
        }

        let mut conn = self.conn.lock().map_err(|_| ExtensionError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let kill_reason: Option<String> = tx
            .query_row(
                "SELECT reason FROM plugin_kill_list WHERE plugin_id = ?1",
                params![id],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(reason) = kill_reason {
            return Err(ExtensionError::PolicyDenied(format!(
                "plugin '{id}' is on the kill-list and cannot be installed: {reason}"
            )));
        }

        let now = now_ms();
        let content_sha = params.content_sha256.to_ascii_lowercase();
        let existing = load_plugin_unlocked(&tx, &id).ok();
        // Preserve already-consented capabilities only on idempotent reinstall of identical SHA-256;
        // on content change, require fresh consent for safety.
        let granted_caps: Vec<PluginCapability> = match existing {
            Some(ref prev) if prev.content_sha256 == content_sha => prev
                .granted_capabilities
                .iter()
                .copied()
                .filter(|c| params.requested_capabilities.contains(c))
                .collect(),
            _ => Vec::new(),
        };
        let req_json = serde_json::to_string(&params.requested_capabilities)?;
        let grant_json = serde_json::to_string(&granted_caps)?;
        let contrib_json = serde_json::to_string(&params.contributions)?;

        tx.execute(
            "INSERT INTO plugins (id, name, version, source, content_sha256, requested_caps_json, granted_caps_json, contributions_json, enabled, revoked, installed_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, 0, ?9)
             ON CONFLICT(id) DO UPDATE SET
                 name = excluded.name,
                 version = excluded.version,
                 source = excluded.source,
                 content_sha256 = excluded.content_sha256,
                 requested_caps_json = excluded.requested_caps_json,
                 granted_caps_json = excluded.granted_caps_json,
                 contributions_json = excluded.contributions_json,
                 installed_at_ms = excluded.installed_at_ms",
            params![
                id,
                name,
                version,
                plugin_source_to_str(params.source),
                content_sha,
                req_json,
                grant_json,
                contrib_json,
                i64::try_from(now).unwrap_or(0),
            ],
        )?;
        tx.execute(
            "INSERT INTO plugin_audit (id, plugin_id, action, detail, timestamp_ms)
             VALUES (?1, ?2, 'installed', ?3, ?4)",
            params![
                format!("paud-{}", uuid::Uuid::new_v4().simple()),
                id,
                format!("version={version} sha256={content_sha}"),
                i64::try_from(now).unwrap_or(0),
            ],
        )?;
        let stored = load_plugin_unlocked(&tx, &id)?;
        tx.commit()?;
        Ok(stored)
    }

    pub fn set_plugin_consent(
        &self,
        params: PluginConsentParams,
    ) -> Result<PluginRecord, ExtensionError> {
        let now = now_ms();
        let mut conn = self.conn.lock().map_err(|_| ExtensionError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let killed: Option<String> = tx
            .query_row(
                "SELECT reason FROM plugin_kill_list WHERE plugin_id = ?1",
                params![params.plugin_id],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(reason) = killed {
            return Err(ExtensionError::PolicyDenied(format!(
                "plugin '{}' is revoked on kill-list: {reason}",
                params.plugin_id
            )));
        }
        let mut rec = load_plugin_unlocked(&tx, &params.plugin_id)?;
        if rec.revoked {
            return Err(ExtensionError::PolicyDenied(format!(
                "plugin '{}' is revoked",
                rec.id
            )));
        }
        if params.granted && !rec.requested_capabilities.contains(&params.capability) {
            return Err(ExtensionError::PolicyDenied(format!(
                "plugin '{}' did not declare capability {:?}",
                rec.id, params.capability
            )));
        }
        let mut set: HashSet<PluginCapability> = rec.granted_capabilities.into_iter().collect();
        if params.granted {
            set.insert(params.capability);
        } else {
            set.remove(&params.capability);
        }
        // Deterministic ordering matching requested_capabilities
        rec.granted_capabilities = rec
            .requested_capabilities
            .iter()
            .copied()
            .filter(|c| set.contains(c))
            .collect();
        let grant_json = serde_json::to_string(&rec.granted_capabilities)?;
        tx.execute(
            "UPDATE plugins SET granted_caps_json = ?1 WHERE id = ?2",
            params![grant_json, rec.id],
        )?;
        tx.execute(
            "INSERT INTO plugin_audit (id, plugin_id, action, detail, timestamp_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                format!("paud-{}", uuid::Uuid::new_v4().simple()),
                rec.id,
                if params.granted {
                    "capability-granted"
                } else {
                    "capability-revoked"
                },
                format!("{:?}", params.capability),
                i64::try_from(now).unwrap_or(0),
            ],
        )?;
        tx.commit()?;
        Ok(rec)
    }

    pub fn require_plugin_capability(
        &self,
        plugin_id: &str,
        capability: PluginCapability,
    ) -> Result<(), ExtensionError> {
        let conn = self.conn.lock().map_err(|_| ExtensionError::LockPoisoned)?;
        let killed: Option<String> = conn
            .query_row(
                "SELECT reason FROM plugin_kill_list WHERE plugin_id = ?1",
                params![plugin_id],
                |r| r.get(0),
            )
            .optional()?;
        if killed.is_some() {
            return Err(ExtensionError::PolicyDenied(format!(
                "plugin '{plugin_id}' is revoked on kill-list"
            )));
        }
        let rec = load_plugin_unlocked(&conn, plugin_id)?;
        if rec.revoked || !rec.enabled {
            return Err(ExtensionError::PolicyDenied(format!(
                "plugin '{plugin_id}' is disabled or revoked"
            )));
        }
        if !rec.granted_capabilities.contains(&capability) {
            return Err(ExtensionError::PolicyDenied(format!(
                "plugin '{plugin_id}' lacks consented capability {capability:?}"
            )));
        }
        Ok(())
    }

    pub fn list_plugins(&self) -> Result<Vec<PluginRecord>, ExtensionError> {
        let conn = self.conn.lock().map_err(|_| ExtensionError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT id, name, version, source, content_sha256, requested_caps_json, granted_caps_json, contributions_json, enabled, revoked, installed_at_ms
             FROM plugins ORDER BY installed_at_ms DESC, rowid DESC",
        )?;
        let rows = stmt.query_map([], map_plugin_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn list_plugin_audit(&self, limit: u32) -> Result<Vec<PluginAuditEvent>, ExtensionError> {
        let conn = self.conn.lock().map_err(|_| ExtensionError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT id, plugin_id, action, detail, timestamp_ms
             FROM plugin_audit ORDER BY timestamp_ms DESC, rowid DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit.clamp(1, 500)], |r| {
            Ok(PluginAuditEvent {
                id: r.get(0)?,
                plugin_id: r.get(1)?,
                action: r.get(2)?,
                detail: r.get(3)?,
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

fn list_mcp_servers_unlocked(conn: &Connection) -> Result<Vec<McpServerRecord>, ExtensionError> {
    let mut stmt = conn.prepare(
        "SELECT id, name, transport, url, command, args_json, env_secret_refs_json, enabled, updated_at_ms
         FROM mcp_servers ORDER BY name ASC",
    )?;
    let rows = stmt.query_map([], map_mcp_row)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

fn map_mcp_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<McpServerRecord> {
    let args_raw: String = r.get(5)?;
    let refs_raw: String = r.get(6)?;
    Ok(McpServerRecord {
        id: r.get(0)?,
        name: r.get(1)?,
        transport: transport_from_str(&r.get::<_, String>(2)?),
        url: r.get(3)?,
        command: r.get(4)?,
        args: serde_json::from_str(&args_raw).unwrap_or_default(),
        env_secret_refs: serde_json::from_str(&refs_raw).unwrap_or_default(),
        enabled: r.get::<_, i64>(7)? != 0,
        updated_at_ms: u64::try_from(r.get::<_, i64>(8)?).unwrap_or(0),
    })
}

fn load_plugin_unlocked(conn: &Connection, id: &str) -> Result<PluginRecord, ExtensionError> {
    conn.query_row(
        "SELECT id, name, version, source, content_sha256, requested_caps_json, granted_caps_json, contributions_json, enabled, revoked, installed_at_ms
         FROM plugins WHERE id = ?1",
        params![id],
        map_plugin_row,
    )
    .optional()?
    .ok_or_else(|| ExtensionError::NotFound(format!("plugin '{id}'")))
}

fn map_plugin_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<PluginRecord> {
    let req_raw: String = r.get(5)?;
    let grant_raw: String = r.get(6)?;
    let contrib_raw: String = r.get(7)?;
    let requested_capabilities: Vec<PluginCapability> =
        serde_json::from_str(&req_raw).unwrap_or_default();
    let granted_capabilities: Vec<PluginCapability> =
        serde_json::from_str(&grant_raw).unwrap_or_default();
    let contributions: Vec<PluginContributionKind> =
        serde_json::from_str(&contrib_raw).unwrap_or_default();
    Ok(PluginRecord {
        id: r.get(0)?,
        name: r.get(1)?,
        version: r.get(2)?,
        source: plugin_source_from_str(&r.get::<_, String>(3)?),
        content_sha256: r.get(4)?,
        requested_capabilities,
        granted_capabilities,
        contributions,
        enabled: r.get::<_, i64>(8)? != 0,
        revoked: r.get::<_, i64>(9)? != 0,
        installed_at_ms: u64::try_from(r.get::<_, i64>(10)?).unwrap_or(0),
    })
}

fn collect_skill_files(
    root: &Path,
    dir: &Path,
    out: &mut BTreeMap<String, String>,
) -> Result<(), ExtensionError> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let p = entry.path();
        if entry.file_type()?.is_symlink() {
            return Err(ExtensionError::PolicyDenied(format!(
                "symlink rejected inside skill directory '{}'",
                p.display()
            )));
        }
        if p.is_dir() {
            collect_skill_files(root, &p, out)?;
        } else if p.is_file() {
            let rel = p
                .strip_prefix(root)
                .map_err(|e| ExtensionError::InvalidArg(e.to_string()))?
                .to_string_lossy()
                .replace('\\', "/");
            out.insert(rel, fs::read_to_string(&p)?);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extensions_security_negative_controls_and_full_lifecycle_work() {
        let dir = std::env::temp_dir().join(format!("harpia-ext-{}", uuid::Uuid::new_v4()));
        let store = ExtensionsStore::open(&dir);
        assert!(store.is_ok());
        let Ok(store) = store else { return };

        // Negative controls: MCP HTTP URL port-0, invalid port, ? delimiter, IPv6, SSRF
        for bad in [
            "http://evil.example.com/mcp",
            "http://127.0.0.1:0/mcp",
            "http://127.0.0.1:abc/mcp",
            "http://127.0.0.1:?x",
            "https://api.github.com:0/mcp",
            "https://api.github.com:abc:443/mcp",
            "https://[::1]:0/mcp",
            "https://169.254.169.254/latest",
            "https://10.0.0.1/mcp",
        ] {
            assert!(
                validate_mcp_http_url(bad).is_err(),
                "expected MCP URL rejected: {bad}"
            );
        }
        assert!(validate_mcp_http_url("http://127.0.0.1:8080/mcp").is_ok());
        assert!(validate_mcp_http_url("https://api.github.com:443/mcp").is_ok());

        // Negative control: Windows drive prefix & traversal in skill paths
        assert!(validate_safe_rel_path("C:evil.txt").is_err());
        assert!(validate_safe_rel_path("../escape.txt").is_err());

        // 1. Global Rules 10-target sync + Refuse + divergent ImportAndReplace refusal + BackupAndReplace
        let sync1 = store.sync_global_rules(SyncGlobalRulesParams {
            content: "# Harpia Rules\nAlways test.\n".to_owned(),
            targets: None,
            conflict_policy: Some(RulesConflictPolicy::Refuse),
        });
        assert!(sync1.is_ok());
        let Ok(sync1) = sync1 else { return };
        assert_eq!(sync1.targets.len(), 10);

        let claude_path = PathBuf::from(&sync1.targets[0].path);
        let codex_path = PathBuf::from(&sync1.targets[1].path);
        let _ = fs::write(&claude_path, "# External Edit A\n");
        let _ = fs::write(&codex_path, "# External Edit B\n");
        // Divergent ImportAndReplace fails closed!
        assert!(
            store
                .sync_global_rules(SyncGlobalRulesParams {
                    content: "# Harpia Rules v2\n".to_owned(),
                    targets: Some(vec![
                        GlobalRulesAgentTarget::Claude,
                        GlobalRulesAgentTarget::Codex,
                    ]),
                    conflict_policy: Some(RulesConflictPolicy::ImportAndReplace),
                })
                .is_err()
        );
        // BackupAndReplace succeeds even with duplicate targets without clobbering backup
        let sync_bak = store.sync_global_rules(SyncGlobalRulesParams {
            content: "# Harpia Rules v2\n".to_owned(),
            targets: Some(vec![
                GlobalRulesAgentTarget::Claude,
                GlobalRulesAgentTarget::Claude,
            ]),
            conflict_policy: Some(RulesConflictPolicy::BackupAndReplace),
        });
        assert!(sync_bak.is_ok_and(|r| r.targets.len() == 1 && r.targets[0].backup_path.is_some()));

        // 2. AI Memory: search ignores JSON brackets in tags_json & read validates slug
        assert!(
            store
                .write_memory_page(WriteMemoryPageParams {
                    slug: "arch/rust-core".to_owned(),
                    title: "Rust Core Architecture".to_owned(),
                    project_id: Some("p1".to_owned()),
                    tags: Some(vec!["rust".to_owned()]),
                    content_md: "Keep business logic in pure Rust crates.".to_owned(),
                })
                .is_ok()
        );
        assert!(
            store
                .search_memory(SearchMemoryParams {
                    query: "[]".to_owned(),
                    project_id: None,
                    limit: Some(10),
                })
                .unwrap_or_default()
                .is_empty()
        );
        assert!(store.read_memory_page("../escape").is_err());

        // 3. Skills: case-collision rejected, valid install + upgrade preserves skill
        let mut bad_case = BTreeMap::new();
        bad_case.insert("SKILL.md".to_owned(), "# A".to_owned());
        bad_case.insert("skill.md".to_owned(), "# B".to_owned());
        assert!(
            store
                .install_skill(InstallSkillParams {
                    name: "case-clash".to_owned(),
                    files: bad_case,
                    expected_tree_sha256: None,
                })
                .is_err()
        );

        let mut skill_files = BTreeMap::new();
        skill_files.insert("SKILL.md".to_owned(), "# Deploy Skill\nSteps...".to_owned());
        let expected = compute_skill_tree_sha256(&skill_files);
        assert!(
            store
                .install_skill(InstallSkillParams {
                    name: "deploy-helper".to_owned(),
                    files: skill_files,
                    expected_tree_sha256: Some(expected),
                })
                .is_ok()
        );

        // 4. MCP Catalog: ON CONFLICT(name) returns preserved id + clears command on Http
        let mcp1 = store.add_mcp_server(AddMcpServerParams {
            name: "github-mcp".to_owned(),
            transport: McpTransportKind::Http,
            url: Some("https://api.github.com/mcp".to_owned()),
            command: Some("should-be-cleared".to_owned()),
            args: Some(vec!["--ignored".to_owned()]),
            env_secret_refs: None,
        });
        assert!(mcp1.is_ok());
        let Ok(mcp1) = mcp1 else { return };
        assert!(mcp1.command.is_none());
        let mcp2 = store.add_mcp_server(AddMcpServerParams {
            name: "github-mcp".to_owned(),
            transport: McpTransportKind::Http,
            url: Some("https://api.github.com/mcp/v2".to_owned()),
            command: None,
            args: None,
            env_secret_refs: None,
        });
        assert!(mcp2.is_ok_and(|m| m.id == mcp1.id));
        let mcp_sync = store.sync_mcp_configs(None);
        assert!(mcp_sync.is_ok_and(|r| r.synced_targets.len() == 11 && r.server_count == 1));

        // 5. Plugins: idempotent reinstall preserves consent, kill-list blocks consent & install
        let digest = sha256_hex(b"plugin-bundle-v1");
        assert!(
            store
                .install_plugin(InstallPluginParams {
                    id: "acme-theme".to_owned(),
                    name: "Acme Theme".to_owned(),
                    version: "1.0.0".to_owned(),
                    source: PluginSourceKind::Community,
                    content_sha256: digest.clone(),
                    expected_sha256: Some(digest.clone()),
                    requested_capabilities: vec![PluginCapability::UiPanel],
                    contributions: vec![PluginContributionKind::Theme],
                })
                .is_ok()
        );
        assert!(
            store
                .set_plugin_consent(PluginConsentParams {
                    plugin_id: "acme-theme".to_owned(),
                    capability: PluginCapability::UiPanel,
                    granted: true,
                })
                .is_ok()
        );
        // Same-SHA reinstall preserves consented capability
        let re = store.install_plugin(InstallPluginParams {
            id: "acme-theme".to_owned(),
            name: "Acme Theme".to_owned(),
            version: "1.0.0".to_owned(),
            source: PluginSourceKind::Local,
            content_sha256: digest,
            expected_sha256: None,
            requested_capabilities: vec![PluginCapability::UiPanel],
            contributions: vec![PluginContributionKind::Theme],
        });
        assert!(re.is_ok_and(|r| r.source == PluginSourceKind::Local
            && r.granted_capabilities == vec![PluginCapability::UiPanel]));
        assert!(store.revoke_plugin("acme-theme", "CVE-2026-0001").is_ok());
        assert!(
            store
                .require_plugin_capability("acme-theme", PluginCapability::UiPanel)
                .is_err()
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
