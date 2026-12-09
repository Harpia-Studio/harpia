//! Phase 7.2: Autonomous Bot Homes, Nightly Memory Tidy-Up (with <=25% loss cap,
//! protected owner/undated lines, secret-line rejection & Undo), Bot Items (CAS),
//! and Bot Groups (multi-bot rooms with verified root-request anchoring).

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use harpia_protocol::{
    ApplyMemoryTidyParams, BotGroup, BotGroupMessage, BotItem, BotItemStatus, BotProfile,
    CreateBotItemParams, CreateBotParams, MemorySnapshotLine, MemoryTidyOp, MemoryTidyResult,
    UpdateBotItemParams,
};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use sha2::{Digest, Sha256};
use thiserror::Error;

pub const BOTS_SCHEMA_VERSION: u32 = 1;
pub const MEMORY_INDEX_LINE_CAP: usize = 300;
pub const TIDY_UP_MAX_LOSS_RATIO: f64 = 0.25;

#[derive(Debug, Error)]
pub enum BotError {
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
    #[error("version conflict: expected {expected}, actual {actual}")]
    VersionConflict { expected: u32, actual: u32 },
    #[error("policy rejected: {0}")]
    PolicyRejected(String),
    #[error("unsupported bots schema version {0} (max {BOTS_SCHEMA_VERSION})")]
    FutureSchemaVersion(u32),
    #[error("bots database failed integrity check: {0}")]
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

fn sanitize_folder_name(raw: &str) -> Result<String, BotError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.contains("..")
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.starts_with('.')
    {
        return Err(BotError::InvalidArg(format!(
            "invalid bot folder name '{raw}'"
        )));
    }
    let clean: String = trimmed
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    if clean.is_empty() || clean.chars().all(|c| c == '-') {
        return Err(BotError::InvalidArg(format!(
            "invalid bot folder name '{raw}'"
        )));
    }
    Ok(clean)
}

fn ensure_not_symlink(path: &Path) -> Result<(), BotError> {
    if let Ok(meta) = fs::symlink_metadata(path)
        && meta.file_type().is_symlink()
    {
        return Err(BotError::PolicyRejected(format!(
            "refusing symlink path '{}'",
            path.display()
        )));
    }
    Ok(())
}

fn ensure_contained_dir(root: &Path, candidate: &Path) -> Result<PathBuf, BotError> {
    ensure_not_symlink(candidate)?;
    let canon_root = fs::canonicalize(root)?;
    let canon_cand = fs::canonicalize(candidate)?;
    if !canon_cand.starts_with(&canon_root) {
        return Err(BotError::PolicyRejected(format!(
            "path '{}' escapes bots root",
            candidate.display()
        )));
    }
    Ok(canon_cand)
}

fn line_anchor(line_no: u32, text: &str) -> String {
    let mut h = Sha256::new();
    h.update(text.as_bytes());
    let hex = format!("{:x}", h.finalize());
    format!("L{line_no}#{}", &hex[..4])
}

fn is_protected_memory_line(line: &str) -> bool {
    let t = line.trim();
    if t.is_empty() || t.starts_with('#') {
        return true;
    }
    let lower = t.to_ascii_lowercase();
    if lower.contains("[owner]") || lower.contains("[protected]") || lower.contains("owner:") {
        return true;
    }
    !contains_iso_date(t)
}

fn contains_iso_date(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() < 10 {
        return false;
    }
    for i in 0..=bytes.len() - 10 {
        let w = &bytes[i..i + 10];
        if w[0..4].iter().all(u8::is_ascii_digit)
            && w[4] == b'-'
            && w[5..7].iter().all(u8::is_ascii_digit)
            && w[7] == b'-'
            && w[8..10].iter().all(u8::is_ascii_digit)
        {
            let year = std::str::from_utf8(&w[0..4])
                .ok()
                .and_then(|v| v.parse::<u32>().ok())
                .unwrap_or(0);
            let month = std::str::from_utf8(&w[5..7])
                .ok()
                .and_then(|v| v.parse::<u32>().ok())
                .unwrap_or(0);
            let day = std::str::from_utf8(&w[8..10])
                .ok()
                .and_then(|v| v.parse::<u32>().ok())
                .unwrap_or(0);
            if (1970..=2999).contains(&year) && (1..=12).contains(&month) && (1..=31).contains(&day)
            {
                return true;
            }
        }
    }
    false
}

fn looks_like_secret(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    const PREFIXES: &[&str] = &[
        "sk-",
        "sk_live_",
        "sk_test_",
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "github_pat_",
        "glpat-",
        "akia",
        "xoxb-",
        "xoxp-",
        "-----begin ",
        "bearer ",
        "eyj",
        "password=",
        "api_key=",
        "secret_key=",
        "aws_secret_access_key",
        "token=",
    ];
    PREFIXES.iter().any(|p| lower.contains(p))
}

fn bot_item_status_to_str(s: BotItemStatus) -> &'static str {
    match s {
        BotItemStatus::Planned => "planned",
        BotItemStatus::Working => "working",
        BotItemStatus::Waiting => "waiting",
        BotItemStatus::NeedsYou => "needs-you",
        BotItemStatus::Done => "done",
        BotItemStatus::Canceled => "canceled",
    }
}

fn bot_item_status_from_str(s: &str) -> BotItemStatus {
    match s {
        "planned" => BotItemStatus::Planned,
        "working" => BotItemStatus::Working,
        "waiting" => BotItemStatus::Waiting,
        "needs-you" => BotItemStatus::NeedsYou,
        "done" => BotItemStatus::Done,
        _ => BotItemStatus::Canceled,
    }
}

/// Extracts `@Name` mentions from a room message while ignoring fenced code blocks,
/// inline backtick spans, and blockquotes.
pub fn extract_room_mentions(body: &str) -> Vec<String> {
    let mut in_fence = false;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for line in body.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence || trimmed.starts_with('>') {
            continue;
        }
        let mut in_inline_code = false;
        let chars: Vec<char> = trimmed.chars().collect();
        let mut i = 0usize;
        while i < chars.len() {
            if chars[i] == '`' {
                in_inline_code = !in_inline_code;
                i += 1;
                continue;
            }
            if !in_inline_code && chars[i] == '@' {
                let prev_ok =
                    i == 0 || !chars[i - 1].is_ascii_alphanumeric() && chars[i - 1] != '_';
                if prev_ok {
                    let mut j = i + 1;
                    while j < chars.len()
                        && (chars[j].is_ascii_alphanumeric() || chars[j] == '-' || chars[j] == '_')
                    {
                        j += 1;
                    }
                    if j > i + 1 {
                        let name: String = chars[i + 1..j].iter().collect();
                        if seen.insert(name.to_ascii_lowercase()) {
                            out.push(name);
                        }
                        i = j;
                        continue;
                    }
                }
            }
            i += 1;
        }
    }
    out
}

pub fn format_quoted_room_history(messages: &[BotGroupMessage]) -> String {
    let mut out = String::from("<quoted_room_history>\n");
    for m in messages {
        out.push_str(&format!(
            "[seq={} root={}] {}: {}\n",
            m.sequence, m.root_request_id, m.sender, m.body
        ));
    }
    out.push_str("</quoted_room_history>");
    out
}

pub struct BotStore {
    bots_root: PathBuf,
    conn: Mutex<Connection>,
}

impl BotStore {
    pub fn open(instance_dir: &Path) -> Result<Self, BotError> {
        let bots_root = instance_dir.join("bots");
        fs::create_dir_all(&bots_root)?;
        let db_path = instance_dir.join("bots.db");
        let existed_before_open = db_path.exists();
        if existed_before_open {
            // Read-only preflight guarantees future-schema DBs never suffer WAL/SHM mutation
            // and corrupt existing DBs are caught even when user_version == 0.
            let ro = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            let uv: u32 = ro.query_row("PRAGMA user_version;", [], |r| r.get(0))?;
            if uv > BOTS_SCHEMA_VERSION {
                return Err(BotError::FutureSchemaVersion(uv));
            }
            let check: String = ro.query_row("PRAGMA quick_check(1);", [], |r| r.get(0))?;
            if check != "ok" {
                return Err(BotError::CorruptDb(check));
            }
        }
        let conn = Connection::open(&db_path)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        let uv: u32 = conn.query_row("PRAGMA user_version;", [], |r| r.get(0))?;
        if uv > BOTS_SCHEMA_VERSION {
            return Err(BotError::FutureSchemaVersion(uv));
        }
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        if uv < BOTS_SCHEMA_VERSION {
            conn.execute_batch(
                "
            CREATE TABLE IF NOT EXISTS bots (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                folder TEXT NOT NULL UNIQUE,
                home_path TEXT NOT NULL,
                persona TEXT NOT NULL,
                default_agent_id TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS bot_memory_history (
                id TEXT PRIMARY KEY,
                bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
                previous_content TEXT NOT NULL,
                new_content TEXT NOT NULL,
                applied_ops INTEGER NOT NULL,
                created_at_ms INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS bot_items (
                id TEXT PRIMARY KEY,
                bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
                title TEXT NOT NULL,
                status TEXT NOT NULL,
                version INTEGER NOT NULL DEFAULT 1,
                ask_prompt TEXT,
                ask_options_json TEXT NOT NULL,
                linked_ref TEXT,
                updated_at_ms INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS bot_groups (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                member_bot_ids_json TEXT NOT NULL,
                stopped_through_sequence INTEGER NOT NULL DEFAULT 0,
                created_at_ms INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS bot_group_messages (
                sequence INTEGER PRIMARY KEY AUTOINCREMENT,
                id TEXT NOT NULL UNIQUE,
                group_id TEXT NOT NULL REFERENCES bot_groups(id) ON DELETE CASCADE,
                root_request_id TEXT NOT NULL,
                sender TEXT NOT NULL,
                body TEXT NOT NULL,
                mentioned_bots_json TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL
            );
            ",
            )?;
            conn.pragma_update(None, "user_version", BOTS_SCHEMA_VERSION)?;
        }
        Ok(Self {
            bots_root,
            conn: Mutex::new(conn),
        })
    }

    pub fn create_bot(&self, params: CreateBotParams) -> Result<BotProfile, BotError> {
        let name = params.name.trim().to_owned();
        if name.is_empty() {
            return Err(BotError::InvalidArg("bot name cannot be empty".to_owned()));
        }
        let folder = sanitize_folder_name(params.folder.as_deref().unwrap_or(&name))?;
        let home_dir = self.bots_root.join(&folder);
        ensure_not_symlink(&home_dir)?;

        let id = format!("bot-{}", uuid::Uuid::new_v4().simple());
        let persona = params
            .persona
            .unwrap_or_else(|| format!("Autonomous Harpia bot for {name}."));
        let default_agent_id = params
            .default_agent_id
            .unwrap_or_else(|| "claude".to_owned());
        let now = now_ms();

        // Reserve folder in DB inside an IMMEDIATE transaction BEFORE mutating disk!
        let mut conn = self.conn.lock().map_err(|_| BotError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing: Option<String> = tx
            .query_row(
                "SELECT id FROM bots WHERE folder = ?1",
                params![folder],
                |r| r.get(0),
            )
            .optional()?;
        if existing.is_some() {
            return Err(BotError::PolicyRejected(format!(
                "bot folder '{folder}' already belongs to an existing bot"
            )));
        }

        let profile = BotProfile {
            id: id.clone(),
            name: name.clone(),
            folder: folder.clone(),
            home_path: home_dir.display().to_string(),
            persona: persona.clone(),
            default_agent_id: default_agent_id.clone(),
            created_at_ms: now,
        };
        tx.execute(
            "INSERT INTO bots (id, name, folder, home_path, persona, default_agent_id, created_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                profile.id,
                profile.name,
                profile.folder,
                profile.home_path,
                profile.persona,
                profile.default_agent_id,
                i64::try_from(profile.created_at_ms).unwrap_or(0),
            ],
        )?;

        fs::create_dir_all(home_dir.join("memory"))?;
        fs::create_dir_all(home_dir.join("skills"))?;
        let contained = ensure_contained_dir(&self.bots_root, &home_dir)?;

        for file in ["AGENTS.md", "CLAUDE.md", "bot.json", "SOUL.md", "MEMORY.md"] {
            ensure_not_symlink(&contained.join(file))?;
        }
        fs::write(
            contained.join("AGENTS.md"),
            format!(
                "# {name} (Harpia Managed Bot Instructions)\n\nRead SOUL.md and MEMORY.md before acting.\n"
            ),
        )?;
        fs::write(contained.join("CLAUDE.md"), "@AGENTS.md\n")?;
        fs::write(
            contained.join("bot.json"),
            serde_json::to_vec_pretty(&serde_json::json!({
                "id": id,
                "name": name,
                "folder": folder,
                "defaultAgentId": default_agent_id,
            }))?,
        )?;
        let soul_path = contained.join("SOUL.md");
        if !soul_path.exists() {
            fs::write(&soul_path, format!("# Soul - {name}\n\n{persona}\n"))?;
        }
        let memory_path = contained.join("MEMORY.md");
        if !memory_path.exists() {
            fs::write(
                &memory_path,
                format!(
                    "# Memory - {name}\n\n- [owner] Preserve user preferences across sessions.\n"
                ),
            )?;
        }

        tx.commit()?;
        Ok(profile)
    }

    pub fn list_bots(&self) -> Result<Vec<BotProfile>, BotError> {
        let conn = self.conn.lock().map_err(|_| BotError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT id, name, folder, home_path, persona, default_agent_id, created_at_ms
             FROM bots ORDER BY created_at_ms ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(BotProfile {
                id: r.get(0)?,
                name: r.get(1)?,
                folder: r.get(2)?,
                home_path: r.get(3)?,
                persona: r.get(4)?,
                default_agent_id: r.get(5)?,
                created_at_ms: u64::try_from(r.get::<_, i64>(6)?).unwrap_or(0),
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    fn resolve_bot_home_unlocked(
        &self,
        conn: &Connection,
        bot_id: &str,
    ) -> Result<PathBuf, BotError> {
        let folder: String = conn
            .query_row(
                "SELECT folder FROM bots WHERE id = ?1",
                params![bot_id],
                |r| r.get(0),
            )
            .optional()?
            .ok_or_else(|| BotError::NotFound(format!("bot '{bot_id}'")))?;
        let home = ensure_contained_dir(&self.bots_root, &self.bots_root.join(folder))?;
        let meta_path = home.join("bot.json");
        ensure_not_symlink(&meta_path)?;
        let meta_raw = fs::read_to_string(&meta_path)?;
        let meta: serde_json::Value = serde_json::from_str(&meta_raw)?;
        if meta.get("id").and_then(|v| v.as_str()) != Some(bot_id) {
            return Err(BotError::PolicyRejected(
                "bot.json ownership mismatch".to_owned(),
            ));
        }
        Ok(home)
    }

    pub fn snapshot_memory(&self, bot_id: &str) -> Result<Vec<MemorySnapshotLine>, BotError> {
        let conn = self.conn.lock().map_err(|_| BotError::LockPoisoned)?;
        let home = self.resolve_bot_home_unlocked(&conn, bot_id)?;
        let mem_path = home.join("MEMORY.md");
        ensure_not_symlink(&mem_path)?;
        let content = fs::read_to_string(&mem_path).unwrap_or_default();
        let mut out = Vec::new();
        for (idx, line) in content.lines().take(MEMORY_INDEX_LINE_CAP).enumerate() {
            let line_no = u32::try_from(idx + 1).unwrap_or(u32::MAX);
            out.push(MemorySnapshotLine {
                line_no,
                anchor: line_anchor(line_no, line),
                text: line.to_owned(),
                protected: is_protected_memory_line(line),
            });
        }
        Ok(out)
    }

    /// Applies nightly memory tidy-up operations (`Merge`, `Retire`, `Demote`) under a single
    /// serialized lock & transaction with protected-line, secret, overlap, and <=25% loss guards.
    pub fn apply_memory_tidy(
        &self,
        params: ApplyMemoryTidyParams,
    ) -> Result<MemoryTidyResult, BotError> {
        if params.ops.is_empty() {
            return Err(BotError::InvalidArg("ops cannot be empty".to_owned()));
        }
        let mut conn = self.conn.lock().map_err(|_| BotError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let home = self.resolve_bot_home_unlocked(&tx, &params.bot_id)?;
        let memory_path = home.join("MEMORY.md");
        ensure_not_symlink(&memory_path)?;
        let original = fs::read_to_string(&memory_path).unwrap_or_default();
        let all_lines: Vec<String> = original.lines().map(ToOwned::to_owned).collect();
        let indexed_len = all_lines.len().min(MEMORY_INDEX_LINE_CAP);
        let lines_before = u32::try_from(all_lines.len()).unwrap_or(u32::MAX);

        let mut anchor_to_idx: HashMap<String, usize> = HashMap::new();
        for (i, line) in all_lines.iter().take(indexed_len).enumerate() {
            let ln = u32::try_from(i + 1).unwrap_or(u32::MAX);
            anchor_to_idx.insert(line_anchor(ln, line), i);
        }

        let mut touched_indices: HashSet<usize> = HashSet::new();
        let mut remove_indices: HashSet<usize> = HashSet::new();
        let mut replacements: HashMap<usize, String> = HashMap::new();
        let mut archived: Vec<(String, String)> = Vec::new();
        let mut applied_ops = 0u32;

        for op in params.ops {
            match op {
                MemoryTidyOp::Retire { anchor } => {
                    let Some(&idx) = anchor_to_idx.get(&anchor) else {
                        return Err(BotError::NotFound(format!("memory anchor '{anchor}'")));
                    };
                    if !touched_indices.insert(idx) {
                        return Err(BotError::InvalidArg(format!(
                            "conflicting operations targeting anchor '{anchor}'"
                        )));
                    }
                    if is_protected_memory_line(&all_lines[idx]) {
                        return Err(BotError::PolicyRejected(format!(
                            "cannot retire protected/undated memory line '{anchor}'"
                        )));
                    }
                    archived.push(("archive.md".to_owned(), all_lines[idx].clone()));
                    remove_indices.insert(idx);
                    applied_ops += 1;
                }
                MemoryTidyOp::Demote { anchor, topic } => {
                    let Some(&idx) = anchor_to_idx.get(&anchor) else {
                        return Err(BotError::NotFound(format!("memory anchor '{anchor}'")));
                    };
                    if !touched_indices.insert(idx) {
                        return Err(BotError::InvalidArg(format!(
                            "conflicting operations targeting anchor '{anchor}'"
                        )));
                    }
                    if is_protected_memory_line(&all_lines[idx]) {
                        return Err(BotError::PolicyRejected(format!(
                            "cannot demote protected/undated memory line '{anchor}'"
                        )));
                    }
                    let clean_topic = sanitize_folder_name(&topic)?;
                    archived.push((format!("{clean_topic}.md"), all_lines[idx].clone()));
                    remove_indices.insert(idx);
                    applied_ops += 1;
                }
                MemoryTidyOp::Merge {
                    anchors,
                    replacement,
                } => {
                    if anchors.len() < 2 {
                        return Err(BotError::InvalidArg(
                            "merge op requires at least 2 anchors".to_owned(),
                        ));
                    }
                    if replacement.contains('\n') || replacement.contains('\r') {
                        return Err(BotError::PolicyRejected(
                            "merge replacement must be a single line".to_owned(),
                        ));
                    }
                    if looks_like_secret(&replacement) {
                        return Err(BotError::PolicyRejected(
                            "refusing to write secret-looking content into bot memory".to_owned(),
                        ));
                    }
                    let mut idxs = Vec::new();
                    for a in &anchors {
                        let Some(&idx) = anchor_to_idx.get(a) else {
                            return Err(BotError::NotFound(format!("memory anchor '{a}'")));
                        };
                        if !touched_indices.insert(idx) {
                            return Err(BotError::InvalidArg(format!(
                                "duplicate or conflicting anchor '{a}' in merge op"
                            )));
                        }
                        if is_protected_memory_line(&all_lines[idx]) {
                            return Err(BotError::PolicyRejected(format!(
                                "cannot merge protected/undated memory line '{a}'"
                            )));
                        }
                        idxs.push(idx);
                    }
                    idxs.sort_unstable();
                    let keep_idx = idxs[0];
                    replacements.insert(keep_idx, replacement);
                    for &drop_idx in &idxs[1..] {
                        remove_indices.insert(drop_idx);
                    }
                    applied_ops += 1;
                }
            }
        }

        let max_loss = ((indexed_len as f64) * TIDY_UP_MAX_LOSS_RATIO)
            .floor()
            .max(1.0) as usize;
        if remove_indices.len() > max_loss {
            return Err(BotError::PolicyRejected(format!(
                "tidy-up would drop {} lines, exceeding 25% loss cap ({max_loss})",
                remove_indices.len()
            )));
        }

        // Write memory/<topic>.md & memory/archive.md BEFORE updating MEMORY.md
        let mem_dir = home.join("memory");
        fs::create_dir_all(&mem_dir)?;
        let contained_mem_dir = ensure_contained_dir(&home, &mem_dir)?;
        for (file_name, line) in &archived {
            if looks_like_secret(line) {
                continue;
            }
            let p = contained_mem_dir.join(file_name);
            ensure_not_symlink(&p)?;
            let mut existing = fs::read_to_string(&p).unwrap_or_default();
            if !existing.is_empty() && !existing.ends_with('\n') {
                existing.push('\n');
            }
            existing.push_str(line);
            existing.push('\n');
            fs::write(&p, existing)?;
        }

        let mut next_lines = Vec::new();
        for (idx, line) in all_lines.iter().enumerate() {
            if remove_indices.contains(&idx) {
                continue;
            }
            if let Some(rep) = replacements.get(&idx) {
                next_lines.push(rep.clone());
            } else {
                next_lines.push(line.clone());
            }
        }
        let mut new_content = next_lines.join("\n");
        if !new_content.is_empty() {
            new_content.push('\n');
        }

        let history_id = format!("memhist-{}", uuid::Uuid::new_v4().simple());
        tx.execute(
            "INSERT INTO bot_memory_history (id, bot_id, previous_content, new_content, applied_ops, created_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                history_id,
                params.bot_id,
                original,
                new_content,
                applied_ops,
                i64::try_from(now_ms()).unwrap_or(0),
            ],
        )?;

        let tmp = home.join(format!("MEMORY.md.{}.tmp", uuid::Uuid::new_v4().simple()));
        fs::write(&tmp, &new_content)?;
        fs::rename(&tmp, &memory_path)?;
        tx.commit()?;

        Ok(MemoryTidyResult {
            history_id,
            applied_ops,
            lines_before,
            lines_after: u32::try_from(next_lines.len()).unwrap_or(u32::MAX),
            archived_lines: u32::try_from(archived.len()).unwrap_or(u32::MAX),
        })
    }

    pub fn undo_memory_tidy(&self, bot_id: &str, history_id: &str) -> Result<(), BotError> {
        let conn = self.conn.lock().map_err(|_| BotError::LockPoisoned)?;
        let home = self.resolve_bot_home_unlocked(&conn, bot_id)?;
        let memory_path = home.join("MEMORY.md");
        ensure_not_symlink(&memory_path)?;
        let prev: String = conn
            .query_row(
                "SELECT previous_content FROM bot_memory_history WHERE id = ?1 AND bot_id = ?2",
                params![history_id, bot_id],
                |r| r.get(0),
            )
            .optional()?
            .ok_or_else(|| BotError::NotFound(format!("memory history '{history_id}'")))?;
        let tmp = home.join(format!(
            "MEMORY.md.undo.{}.tmp",
            uuid::Uuid::new_v4().simple()
        ));
        fs::write(&tmp, prev)?;
        fs::rename(&tmp, &memory_path)?;
        Ok(())
    }

    pub fn create_item(&self, params: CreateBotItemParams) -> Result<BotItem, BotError> {
        let title = params.title.trim().to_owned();
        if title.is_empty() {
            return Err(BotError::InvalidArg(
                "bot item title cannot be empty".to_owned(),
            ));
        }
        let now = now_ms();
        let status = if params.ask_prompt.is_some() {
            BotItemStatus::NeedsYou
        } else {
            BotItemStatus::Planned
        };
        let item = BotItem {
            id: format!("item-{}", uuid::Uuid::new_v4().simple()),
            bot_id: params.bot_id,
            title,
            status,
            version: 1,
            ask_prompt: params.ask_prompt,
            ask_options: params.ask_options.unwrap_or_default(),
            linked_ref: params.linked_ref,
            updated_at_ms: now,
        };
        let opts_json = serde_json::to_string(&item.ask_options)?;
        let conn = self.conn.lock().map_err(|_| BotError::LockPoisoned)?;
        conn.execute(
            "INSERT INTO bot_items (id, bot_id, title, status, version, ask_prompt, ask_options_json, linked_ref, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6, ?7, ?8)",
            params![
                item.id,
                item.bot_id,
                item.title,
                bot_item_status_to_str(item.status),
                item.ask_prompt,
                opts_json,
                item.linked_ref,
                i64::try_from(item.updated_at_ms).unwrap_or(0),
            ],
        )?;
        Ok(item)
    }

    pub fn update_item(&self, params: UpdateBotItemParams) -> Result<BotItem, BotError> {
        let mut conn = self.conn.lock().map_err(|_| BotError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (cur_ver, cur_status, cur_ask, cur_link): (
            u32,
            String,
            Option<String>,
            Option<String>,
        ) = tx
            .query_row(
                "SELECT version, status, ask_prompt, linked_ref FROM bot_items WHERE id = ?1",
                params![params.id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?
            .ok_or_else(|| BotError::NotFound(format!("bot item '{}'", params.id)))?;

        if cur_ver != params.expected_version {
            return Err(BotError::VersionConflict {
                expected: params.expected_version,
                actual: cur_ver,
            });
        }
        let next_ver = cur_ver.saturating_add(1);
        let next_status = params
            .status
            .map(bot_item_status_to_str)
            .unwrap_or(&cur_status)
            .to_owned();
        let next_ask = params.ask_prompt.or(cur_ask);
        let next_link = params.linked_ref.or(cur_link);
        let now = now_ms();

        let changed = tx.execute(
            "UPDATE bot_items SET status = ?1, version = ?2, ask_prompt = ?3, linked_ref = ?4, updated_at_ms = ?5 WHERE id = ?6 AND version = ?7",
            params![
                next_status,
                next_ver,
                next_ask,
                next_link,
                i64::try_from(now).unwrap_or(0),
                params.id,
                cur_ver,
            ],
        )?;
        if changed == 0 {
            return Err(BotError::VersionConflict {
                expected: params.expected_version,
                actual: cur_ver,
            });
        }

        let item = tx.query_row(
            "SELECT id, bot_id, title, status, version, ask_prompt, ask_options_json, linked_ref, updated_at_ms
             FROM bot_items WHERE id = ?1",
            params![params.id],
            |r| {
                let opts_raw: String = r.get(6)?;
                Ok(BotItem {
                    id: r.get(0)?,
                    bot_id: r.get(1)?,
                    title: r.get(2)?,
                    status: bot_item_status_from_str(&r.get::<_, String>(3)?),
                    version: r.get(4)?,
                    ask_prompt: r.get(5)?,
                    ask_options: serde_json::from_str(&opts_raw).unwrap_or_default(),
                    linked_ref: r.get(7)?,
                    updated_at_ms: u64::try_from(r.get::<_, i64>(8)?).unwrap_or(0),
                })
            },
        )?;
        tx.commit()?;
        Ok(item)
    }

    pub fn list_items(&self, bot_id: &str) -> Result<Vec<BotItem>, BotError> {
        let conn = self.conn.lock().map_err(|_| BotError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT id, bot_id, title, status, version, ask_prompt, ask_options_json, linked_ref, updated_at_ms
             FROM bot_items WHERE bot_id = ?1 ORDER BY updated_at_ms DESC",
        )?;
        let rows = stmt.query_map(params![bot_id], |r| {
            let opts_raw: String = r.get(6)?;
            Ok(BotItem {
                id: r.get(0)?,
                bot_id: r.get(1)?,
                title: r.get(2)?,
                status: bot_item_status_from_str(&r.get::<_, String>(3)?),
                version: r.get(4)?,
                ask_prompt: r.get(5)?,
                ask_options: serde_json::from_str(&opts_raw).unwrap_or_default(),
                linked_ref: r.get(7)?,
                updated_at_ms: u64::try_from(r.get::<_, i64>(8)?).unwrap_or(0),
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn create_group(
        &self,
        name: &str,
        member_bot_ids: Vec<String>,
    ) -> Result<BotGroup, BotError> {
        let clean = name.trim().to_owned();
        if clean.is_empty() {
            return Err(BotError::InvalidArg(
                "bot group name cannot be empty".to_owned(),
            ));
        }
        let now = now_ms();
        let group = BotGroup {
            id: format!("grp-{}", uuid::Uuid::new_v4().simple()),
            name: clean,
            member_bot_ids,
            stopped_through_sequence: 0,
            created_at_ms: now,
        };
        let members_json = serde_json::to_string(&group.member_bot_ids)?;
        let conn = self.conn.lock().map_err(|_| BotError::LockPoisoned)?;
        conn.execute(
            "INSERT INTO bot_groups (id, name, member_bot_ids_json, stopped_through_sequence, created_at_ms)
             VALUES (?1, ?2, ?3, 0, ?4)",
            params![
                group.id,
                group.name,
                members_json,
                i64::try_from(group.created_at_ms).unwrap_or(0),
            ],
        )?;
        Ok(group)
    }

    pub fn post_group_message(
        &self,
        group_id: &str,
        root_request_id: &str,
        sender: &str,
        body: &str,
    ) -> Result<BotGroupMessage, BotError> {
        if root_request_id.trim().is_empty() {
            return Err(BotError::PolicyRejected(
                "bot group message requires a verified root_request_id".to_owned(),
            ));
        }
        let mentioned = extract_room_mentions(body);
        let mentioned_json = serde_json::to_string(&mentioned)?;
        let id = format!("gmsg-{}", uuid::Uuid::new_v4().simple());
        let now = now_ms();
        let conn = self.conn.lock().map_err(|_| BotError::LockPoisoned)?;
        conn.execute(
            "INSERT INTO bot_group_messages (id, group_id, root_request_id, sender, body, mentioned_bots_json, created_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                id,
                group_id,
                root_request_id,
                sender,
                body,
                mentioned_json,
                i64::try_from(now).unwrap_or(0),
            ],
        )?;
        let seq = u64::try_from(conn.last_insert_rowid()).unwrap_or(0);
        Ok(BotGroupMessage {
            id,
            group_id: group_id.to_owned(),
            sequence: seq,
            root_request_id: root_request_id.to_owned(),
            sender: sender.to_owned(),
            body: body.to_owned(),
            mentioned_bots: mentioned,
            created_at_ms: now,
        })
    }

    pub fn halt_group_chain(&self, group_id: &str, through_sequence: u64) -> Result<(), BotError> {
        let conn = self.conn.lock().map_err(|_| BotError::LockPoisoned)?;
        let changed = conn.execute(
            "UPDATE bot_groups SET stopped_through_sequence = MAX(stopped_through_sequence, ?1) WHERE id = ?2",
            params![i64::try_from(through_sequence).unwrap_or(0), group_id],
        )?;
        if changed == 0 {
            return Err(BotError::NotFound(format!("bot group '{group_id}'")));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bot_home_collision_guard_memory_tidy_edge_cases_items_and_mentions_work() {
        let dir = std::env::temp_dir().join(format!("harpia-bots-{}", uuid::Uuid::new_v4()));
        let store = BotStore::open(&dir);
        assert!(store.is_ok());
        let Ok(store) = store else { return };

        let bot = store.create_bot(CreateBotParams {
            name: "Ops Bot".to_owned(),
            folder: Some("ops-bot".to_owned()),
            persona: Some("Handles nightly ops".to_owned()),
            default_agent_id: None,
        });
        assert!(bot.is_ok());
        let Ok(bot) = bot else { return };

        // Negative control: duplicate folder MUST fail WITHOUT overwriting existing bot.json!
        assert!(
            store
                .create_bot(CreateBotParams {
                    name: "Hijack Bot".to_owned(),
                    folder: Some("ops-bot".to_owned()),
                    persona: None,
                    default_agent_id: None,
                })
                .is_err()
        );
        // Existing bot still resolves cleanly (bot.json intact!)
        assert!(store.snapshot_memory(&bot.id).is_ok());

        let mem_path = Path::new(&bot.home_path).join("MEMORY.md");
        let _ = fs::write(
            &mem_path,
            "# Memory\n- [owner] Never auto-merge.\n- 2026-01-01 Old fact 1\n- 2026-01-02 Old fact 2\n- 1234-56-78 Fake date protected\n",
        );
        let snap = store.snapshot_memory(&bot.id).unwrap_or_default();
        assert_eq!(snap.len(), 5);
        assert!(snap[1].protected);
        assert!(!snap[2].protected);
        assert!(snap[4].protected); // invalid calendar date 1234-56-78 remains protected!

        // Negative controls: duplicate anchor in Merge, newline in Merge, secret in Merge
        assert!(
            store
                .apply_memory_tidy(ApplyMemoryTidyParams {
                    bot_id: bot.id.clone(),
                    ops: vec![MemoryTidyOp::Merge {
                        anchors: vec![snap[2].anchor.clone(), snap[2].anchor.clone()],
                        replacement: "- 2026-01-01 merged".to_owned(),
                    }],
                })
                .is_err()
        );
        assert!(
            store
                .apply_memory_tidy(ApplyMemoryTidyParams {
                    bot_id: bot.id.clone(),
                    ops: vec![MemoryTidyOp::Merge {
                        anchors: vec![snap[2].anchor.clone(), snap[3].anchor.clone()],
                        replacement: "- 2026-01-01 a\n- [owner] injected".to_owned(),
                    }],
                })
                .is_err()
        );
        assert!(
            store
                .apply_memory_tidy(ApplyMemoryTidyParams {
                    bot_id: bot.id.clone(),
                    ops: vec![MemoryTidyOp::Merge {
                        anchors: vec![snap[2].anchor.clone(), snap[3].anchor.clone()],
                        replacement: "- 2026-01-01 sk_live_12345678".to_owned(),
                    }],
                })
                .is_err()
        );

        // Valid retire + undo
        let res = store.apply_memory_tidy(ApplyMemoryTidyParams {
            bot_id: bot.id.clone(),
            ops: vec![MemoryTidyOp::Retire {
                anchor: snap[2].anchor.clone(),
            }],
        });
        assert!(res.is_ok());
        let Ok(tidy) = res else { return };
        assert_eq!(tidy.lines_after, 4);
        assert!(store.undo_memory_tidy(&bot.id, &tidy.history_id).is_ok());
        assert_eq!(store.snapshot_memory(&bot.id).unwrap_or_default().len(), 5);

        // Mentions ignore inline backticks & handle parens
        let mentions = extract_room_mentions(
            "Ping (@OpsBot) and `@InlineCodeBot`\n> @QuotedBot\n```\n@FenceBot\n```",
        );
        assert_eq!(mentions, vec!["OpsBot".to_owned()]);

        let _ = fs::remove_dir_all(&dir);
    }
}
