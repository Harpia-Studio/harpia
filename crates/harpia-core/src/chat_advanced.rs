use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use uuid::Uuid;

use crate::agent_runtime::evaluate_compaction;
use crate::agents_catalog::detect_installed_agents;
use crate::storage::now_ms;

/// Strict maximum size for staged chat attachments (25 MiB).
pub const MAX_ATTACHMENT_BYTES: usize = 25 * 1024 * 1024;
/// Maximum byte length returned in a single paged attachment chunk read (256 KiB).
pub const MAX_TEXT_CHUNK_BYTES: usize = 256 * 1024;
/// Maximum UTF-8 byte length for a sanitized attachment filename segment.
pub const MAX_ATTACHMENT_NAME_BYTES: usize = 200;
/// Maximum length of a persisted custom thread title.
pub const MAX_THREAD_TITLE_CHARS: usize = 240;

const CHAT_ATTACHMENTS_DIR: &str = "chat-attachments";
const CHAT_ADVANCED_DB_FILE: &str = "chat_advanced.sqlite";
const UPLOAD_PART_FILE: &str = ".upload.part";

/// Canonical list of `chat.*` RPC methods handled by `dispatch_chat_advanced_rpc`.
pub const CHAT_ADVANCED_RPC_METHODS: &[&str] = &[
    "chat.compact",
    "chat.rename",
    "chat.close",
    "chat.delete",
    "chat.threadMeta",
    "chat.attachment.uploadStart",
    "chat.attachment.uploadAppend",
    "chat.attachment.uploadCommit",
    "chat.attachment.uploadAbort",
    "chat.attachment.saveTemp",
    "chat.attachment.read",
    "chat.attachment.readTextChunk",
    "chat.createRequest",
    "chat.respondApproval",
    "chat.respondQuestion",
    "chat.currentRequests",
    "chat.conversationOutline",
    "chat.discoverModels",
];

#[derive(Debug, Error)]
pub enum ChatAdvancedError {
    #[error("invalid argument: {0}")]
    InvalidArg(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("conflict: {0}")]
    Conflict(String),
    #[error("path escapes attachment store: {0}")]
    PathEscape(String),
    #[error("attachment exceeds {0} byte limit")]
    SizeLimitExceeded(usize),
    #[error("storage lock poisoned")]
    LockPoisoned,
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("serialization error: {0}")]
    Json(#[from] serde_json::Error),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactMessageInput {
    #[serde(default)]
    pub id: Option<String>,
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub tool_name: Option<String>,
    #[serde(default)]
    pub timestamp: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactThreadResult {
    pub thread_id: String,
    pub epoch: u64,
    pub should_compact: bool,
    pub decision_reason: String,
    pub preserve_prompt_cache: bool,
    pub original_message_count: usize,
    pub compacted_message_count: usize,
    pub original_tokens: u64,
    pub compacted_tokens: u64,
    pub tokens_saved: u64,
    pub reduction_percent: u8,
    pub summary_message: String,
    pub kept_recent_count: usize,
    pub compacted_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadMetadataRecord {
    pub thread_id: String,
    pub title: Option<String>,
    pub title_source: Option<String>,
    pub state: String,
    pub compaction_epoch: u64,
    pub closed_at_ms: Option<u64>,
    pub deleted_at_ms: Option<u64>,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadLifecycleResult {
    pub ok: bool,
    pub thread_id: String,
    pub state: String,
    pub updated_at_ms: u64,
    pub removed_attachments: usize,
    pub cleared_requests: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentUploadStartParams {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub item: Option<String>,
    pub name: String,
    pub byte_length: u64,
    #[serde(default)]
    pub mime_type: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentUploadStartResult {
    pub upload_id: String,
    pub name: String,
    pub byte_length: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentUploadAppendParams {
    pub upload_id: String,
    pub offset: u64,
    pub content_base64: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentUploadAppendResult {
    pub ok: bool,
    pub upload_id: String,
    pub offset: u64,
    pub bytes_written: u64,
    pub expected_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentSaveTempParams {
    #[serde(default)]
    pub session_id: Option<String>,
    pub name: String,
    pub content_base64: String,
    #[serde(default)]
    pub mime_type: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentRecord {
    pub attachment_id: String,
    pub upload_id: String,
    pub session_id: Option<String>,
    pub path: String,
    pub name: String,
    pub byte_length: u64,
    pub mime_type: String,
    pub sha256: String,
    pub created_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentReadResult {
    pub attachment_id: String,
    pub path: String,
    pub name: String,
    pub byte_length: u64,
    pub mime_type: String,
    pub sha256: String,
    pub content_base64: String,
    pub content: String,
    pub is_text: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentReadTextChunkParams {
    #[serde(default)]
    pub attachment_id: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub offset: u64,
    #[serde(default)]
    pub length: Option<u64>,
    #[serde(default)]
    pub expected_snapshot: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentTextChunkResult {
    pub snapshot: String,
    pub size: u64,
    pub content_base64: String,
    pub bytes_read: u64,
    pub eof: bool,
    pub content: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePendingRequestParams {
    #[serde(default)]
    pub request_id: Option<String>,
    pub thread_id: String,
    pub kind: String,
    #[serde(default)]
    pub item_id: Option<String>,
    #[serde(default)]
    pub tool_name: Option<String>,
    pub prompt: String,
    #[serde(default)]
    pub options: Vec<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingChatRequest {
    pub request_id: String,
    pub thread_id: String,
    pub kind: String,
    pub item_id: String,
    pub revision: u64,
    pub tool_name: Option<String>,
    pub prompt: String,
    pub options: Vec<serde_json::Value>,
    pub status: String,
    pub decision: Option<String>,
    pub option_id: Option<String>,
    pub answer: Option<serde_json::Value>,
    pub feedback: Option<String>,
    pub created_at_ms: u64,
    pub resolved_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RespondApprovalParams {
    pub request_id: String,
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub item_id: Option<String>,
    pub decision: String,
    #[serde(default)]
    pub option_id: Option<String>,
    #[serde(default)]
    pub feedback: Option<String>,
    #[serde(default)]
    pub expected_revision: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RespondQuestionParams {
    pub request_id: String,
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub item_id: Option<String>,
    pub answer: serde_json::Value,
    #[serde(default)]
    pub option_id: Option<String>,
    #[serde(default)]
    pub expected_revision: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedRequestResult {
    pub ok: bool,
    pub request_id: String,
    pub thread_id: String,
    pub item_id: String,
    pub revision: u64,
    pub status: String,
    pub decision: Option<String>,
    pub option_id: Option<String>,
    pub answer: Option<serde_json::Value>,
    pub feedback: Option<String>,
    pub resolved_at_ms: u64,
    pub resolution: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutlineMessageInput {
    #[serde(default)]
    pub item_id: Option<String>,
    #[serde(default)]
    pub sequence: Option<u64>,
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub tool_name: Option<String>,
    #[serde(default)]
    pub timestamp: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationOutlineItem {
    pub item_id: String,
    pub sequence: u64,
    pub kind: String,
    pub role: String,
    pub title: String,
    pub level: u8,
    pub timestamp: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationOutlineResult {
    pub thread_id: Option<String>,
    pub items: Vec<ConversationOutlineItem>,
    pub headings: Vec<ConversationOutlineItem>,
    pub matches: Vec<ConversationOutlineItem>,
    pub turn_count: usize,
    pub message_count: usize,
    pub estimated_tokens: u64,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffortChoice {
    pub value: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredModelSpec {
    pub id: String,
    pub label: String,
    pub is_default: bool,
    pub efforts: Vec<EffortChoice>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<String>,
    pub context_window: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredProviderModels {
    pub provider: String,
    pub display_name: String,
    pub cli_command: String,
    pub installed: bool,
    pub resolved_path: Option<String>,
    pub default_model: String,
    pub models: Vec<DiscoveredModelSpec>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoverModelsResult {
    pub fetched_at: u64,
    pub discovered: bool,
    pub providers: Vec<DiscoveredProviderModels>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<DiscoveredModelSpec>>,
}

/// Manages persisted advanced chat state: atomic attachment staging, thread lifecycle metadata,
/// compaction summaries, in-chat approval/question requests, outlines, and live model discovery.
pub struct ChatAdvancedManager {
    attachments_dir: PathBuf,
    conn: Mutex<Connection>,
}

impl ChatAdvancedManager {
    pub fn new(profile_dir: &Path) -> Result<Self, ChatAdvancedError> {
        fs::create_dir_all(profile_dir)?;
        let attachments_dir = profile_dir.join(CHAT_ATTACHMENTS_DIR);
        fs::create_dir_all(&attachments_dir)?;
        set_dir_owner_only(&attachments_dir);

        let db_path = profile_dir.join(CHAT_ADVANCED_DB_FILE);
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE;
        let conn = Connection::open_with_flags(&db_path, flags)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA foreign_keys = ON;

            CREATE TABLE IF NOT EXISTS chat_thread_meta (
                thread_id TEXT PRIMARY KEY,
                title TEXT,
                title_source TEXT,
                state TEXT NOT NULL DEFAULT 'active',
                compaction_epoch INTEGER NOT NULL DEFAULT 1,
                closed_at_ms INTEGER,
                deleted_at_ms INTEGER,
                updated_at_ms INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS chat_compactions (
                id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                epoch INTEGER NOT NULL,
                original_message_count INTEGER NOT NULL,
                compacted_message_count INTEGER NOT NULL,
                original_tokens INTEGER NOT NULL,
                compacted_tokens INTEGER NOT NULL,
                tokens_saved INTEGER NOT NULL,
                summary TEXT NOT NULL,
                instructions TEXT,
                created_at_ms INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS chat_attachment_uploads (
                upload_id TEXT PRIMARY KEY,
                session_id TEXT,
                item_id TEXT,
                name TEXT NOT NULL,
                sanitized_name TEXT NOT NULL,
                mime_type TEXT,
                expected_bytes INTEGER NOT NULL,
                bytes_written INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'open',
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS chat_attachments (
                attachment_id TEXT PRIMARY KEY,
                upload_id TEXT NOT NULL,
                session_id TEXT,
                item_id TEXT,
                name TEXT NOT NULL,
                rel_path TEXT NOT NULL,
                byte_length INTEGER NOT NULL,
                mime_type TEXT NOT NULL,
                sha256 TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS chat_pending_requests (
                request_id TEXT PRIMARY KEY,
                thread_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                item_id TEXT NOT NULL,
                revision INTEGER NOT NULL DEFAULT 1,
                tool_name TEXT,
                prompt TEXT NOT NULL,
                options_json TEXT NOT NULL DEFAULT '[]',
                status TEXT NOT NULL DEFAULT 'pending',
                decision TEXT,
                option_id TEXT,
                answer_json TEXT,
                feedback TEXT,
                created_at_ms INTEGER NOT NULL,
                resolved_at_ms INTEGER
            );

            CREATE TABLE IF NOT EXISTS chat_outlines (
                thread_id TEXT PRIMARY KEY,
                outline_json TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_chat_attachments_session
                ON chat_attachments(session_id);
            CREATE INDEX IF NOT EXISTS idx_chat_pending_requests_thread_status
                ON chat_pending_requests(thread_id, status);
            ",
        )?;
        set_file_owner_only(&db_path);

        Ok(Self {
            attachments_dir,
            conn: Mutex::new(conn),
        })
    }

    pub fn attachments_dir(&self) -> &Path {
        &self.attachments_dir
    }

    fn lock_conn(&self) -> Result<std::sync::MutexGuard<'_, Connection>, ChatAdvancedError> {
        self.conn
            .lock()
            .map_err(|_| ChatAdvancedError::LockPoisoned)
    }

    pub fn compact_thread(
        &self,
        thread_id: &str,
        messages: &[CompactMessageInput],
        instructions: Option<&str>,
    ) -> Result<CompactThreadResult, ChatAdvancedError> {
        let tid = validate_identifier(thread_id, "threadId")?;
        let now = now_ms();
        let original_tokens: u64 = messages.iter().map(|m| estimate_tokens(&m.content)).sum();

        let idle_age_secs = messages
            .last()
            .and_then(|m| m.timestamp)
            .map(|ts| now.saturating_sub(ts) / 1000)
            .unwrap_or(0);
        let decision = evaluate_compaction(original_tokens, 64_000, idle_age_secs);

        let keep_recent = if messages.len() > 2 { 2 } else { 0 };
        let split_at = messages.len().saturating_sub(keep_recent);
        let to_summarize = &messages[..split_at];
        let recent_kept = &messages[split_at..];

        let summary_message = build_compacted_summary(to_summarize, recent_kept, instructions);
        let summary_tokens = estimate_tokens(&summary_message);
        let recent_tokens: u64 = recent_kept
            .iter()
            .map(|m| estimate_tokens(&m.content))
            .sum();
        let compacted_tokens = summary_tokens.saturating_add(recent_tokens);
        let tokens_saved = original_tokens.saturating_sub(compacted_tokens);
        let reduction_percent = tokens_saved
            .saturating_mul(100)
            .checked_div(original_tokens)
            .map(|pct| u8::try_from(pct.min(100)).unwrap_or(100))
            .unwrap_or(0);
        let compacted_message_count = 1 + recent_kept.len();

        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let prev_epoch: u64 = tx
            .query_row(
                "SELECT compaction_epoch FROM chat_thread_meta WHERE thread_id = ?1",
                params![tid],
                |r| Ok(u64::try_from(r.get::<_, i64>(0)?).unwrap_or(1)),
            )
            .optional()?
            .unwrap_or(1);
        let next_epoch = prev_epoch.saturating_add(1);

        tx.execute(
            "INSERT INTO chat_thread_meta (thread_id, state, compaction_epoch, updated_at_ms)
             VALUES (?1, 'active', ?2, ?3)
             ON CONFLICT(thread_id) DO UPDATE SET
               compaction_epoch = excluded.compaction_epoch,
               updated_at_ms = excluded.updated_at_ms",
            params![tid, u64_to_i64(next_epoch), u64_to_i64(now)],
        )?;

        let compact_id = format!("cmp-{}", Uuid::new_v4().simple());
        tx.execute(
            "INSERT INTO chat_compactions (
                id, thread_id, epoch, original_message_count, compacted_message_count,
                original_tokens, compacted_tokens, tokens_saved, summary, instructions, created_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                &compact_id,
                tid,
                u64_to_i64(next_epoch),
                usize_to_i64(messages.len()),
                usize_to_i64(compacted_message_count),
                u64_to_i64(original_tokens),
                u64_to_i64(compacted_tokens),
                u64_to_i64(tokens_saved),
                &summary_message,
                instructions.map(str::trim).filter(|s| !s.is_empty()),
                u64_to_i64(now),
            ],
        )?;
        tx.commit()?;

        Ok(CompactThreadResult {
            thread_id: tid.to_owned(),
            epoch: next_epoch,
            should_compact: decision.should_compact,
            decision_reason: decision.reason,
            preserve_prompt_cache: decision.preserve_prompt_cache,
            original_message_count: messages.len(),
            compacted_message_count,
            original_tokens,
            compacted_tokens,
            tokens_saved,
            reduction_percent,
            summary_message,
            kept_recent_count: recent_kept.len(),
            compacted_at_ms: now,
        })
    }

    pub fn rename_thread(
        &self,
        thread_id: &str,
        title: &str,
        source: Option<&str>,
    ) -> Result<ThreadMetadataRecord, ChatAdvancedError> {
        let tid = validate_identifier(thread_id, "threadId")?;
        let trimmed = title.trim();
        if trimmed.is_empty() {
            return Err(ChatAdvancedError::InvalidArg(
                "thread title cannot be empty".to_owned(),
            ));
        }
        let bounded: String = trimmed.chars().take(MAX_THREAD_TITLE_CHARS).collect();
        let src = source
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("user");
        let now = now_ms();

        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO chat_thread_meta (thread_id, title, title_source, state, compaction_epoch, updated_at_ms)
             VALUES (?1, ?2, ?3, 'active', 1, ?4)
             ON CONFLICT(thread_id) DO UPDATE SET
               title = excluded.title,
               title_source = excluded.title_source,
               updated_at_ms = excluded.updated_at_ms",
            params![tid, &bounded, src, u64_to_i64(now)],
        )?;
        drop(conn);

        self.get_thread_meta(tid)?
            .ok_or_else(|| ChatAdvancedError::NotFound(format!("thread {tid}")))
    }

    pub fn close_thread(
        &self,
        thread_id: &str,
    ) -> Result<ThreadLifecycleResult, ChatAdvancedError> {
        let tid = validate_identifier(thread_id, "threadId")?;
        let now = now_ms();
        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO chat_thread_meta (thread_id, state, compaction_epoch, closed_at_ms, updated_at_ms)
             VALUES (?1, 'closed', 1, ?2, ?2)
             ON CONFLICT(thread_id) DO UPDATE SET
               state = 'closed',
               closed_at_ms = excluded.closed_at_ms,
               updated_at_ms = excluded.updated_at_ms",
            params![tid, u64_to_i64(now)],
        )?;
        Ok(ThreadLifecycleResult {
            ok: true,
            thread_id: tid.to_owned(),
            state: "closed".to_owned(),
            updated_at_ms: now,
            removed_attachments: 0,
            cleared_requests: 0,
        })
    }

    pub fn delete_thread(
        &self,
        thread_id: &str,
    ) -> Result<ThreadLifecycleResult, ChatAdvancedError> {
        let tid = validate_identifier(thread_id, "threadId")?;
        let now = now_ms();

        let (upload_ids, cleared_requests) = {
            let mut conn = self.lock_conn()?;
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute(
                "INSERT INTO chat_thread_meta (thread_id, state, compaction_epoch, deleted_at_ms, updated_at_ms)
                 VALUES (?1, 'deleted', 1, ?2, ?2)
                 ON CONFLICT(thread_id) DO UPDATE SET
                   state = 'deleted',
                   deleted_at_ms = excluded.deleted_at_ms,
                   updated_at_ms = excluded.updated_at_ms",
                params![tid, u64_to_i64(now)],
            )?;
            let cleared = tx.execute(
                "DELETE FROM chat_pending_requests WHERE thread_id = ?1",
                params![tid],
            )?;
            let _ = tx.execute(
                "DELETE FROM chat_outlines WHERE thread_id = ?1",
                params![tid],
            )?;

            let mut upload_ids = Vec::new();
            {
                let mut stmt = tx.prepare(
                    "SELECT upload_id FROM chat_attachments WHERE session_id = ?1
                     UNION
                     SELECT upload_id FROM chat_attachment_uploads WHERE session_id = ?1",
                )?;
                let rows = stmt.query_map(params![tid], |r| r.get::<_, String>(0))?;
                for row in rows {
                    upload_ids.push(row?);
                }
            }
            tx.execute(
                "DELETE FROM chat_attachments WHERE session_id = ?1",
                params![tid],
            )?;
            tx.execute(
                "DELETE FROM chat_attachment_uploads WHERE session_id = ?1",
                params![tid],
            )?;
            tx.commit()?;
            (upload_ids, cleared)
        };

        let mut removed_attachments = 0usize;
        for uid in upload_ids {
            if Uuid::parse_str(&uid).is_ok() {
                let dir = self.attachments_dir.join(&uid);
                if dir.exists() && fs::remove_dir_all(&dir).is_ok() {
                    removed_attachments += 1;
                }
            }
        }

        Ok(ThreadLifecycleResult {
            ok: true,
            thread_id: tid.to_owned(),
            state: "deleted".to_owned(),
            updated_at_ms: now,
            removed_attachments,
            cleared_requests,
        })
    }

    pub fn get_thread_meta(
        &self,
        thread_id: &str,
    ) -> Result<Option<ThreadMetadataRecord>, ChatAdvancedError> {
        let tid = validate_identifier(thread_id, "threadId")?;
        let conn = self.lock_conn()?;
        conn.query_row(
            "SELECT thread_id, title, title_source, state, compaction_epoch, closed_at_ms, deleted_at_ms, updated_at_ms
             FROM chat_thread_meta WHERE thread_id = ?1",
            params![tid],
            row_to_thread_meta,
        )
        .optional()
        .map_err(ChatAdvancedError::from)
    }

    pub fn list_thread_meta(&self) -> Result<Vec<ThreadMetadataRecord>, ChatAdvancedError> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT thread_id, title, title_source, state, compaction_epoch, closed_at_ms, deleted_at_ms, updated_at_ms
             FROM chat_thread_meta ORDER BY updated_at_ms DESC",
        )?;
        let mut out = Vec::new();
        for r in stmt.query_map([], row_to_thread_meta)? {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn attachment_upload_start(
        &self,
        params: AttachmentUploadStartParams,
    ) -> Result<AttachmentUploadStartResult, ChatAdvancedError> {
        let expected_usize = usize::try_from(params.byte_length)
            .map_err(|_| ChatAdvancedError::SizeLimitExceeded(MAX_ATTACHMENT_BYTES))?;
        if expected_usize > MAX_ATTACHMENT_BYTES {
            return Err(ChatAdvancedError::SizeLimitExceeded(MAX_ATTACHMENT_BYTES));
        }
        let sanitized_name = sanitize_attachment_name(&params.name);
        let upload_id = Uuid::new_v4().to_string();
        let upload_dir = self.attachments_dir.join(&upload_id);
        fs::create_dir_all(&upload_dir)?;
        set_dir_owner_only(&upload_dir);

        let part_path = upload_dir.join(UPLOAD_PART_FILE);
        let part_file = open_owner_only_rw(&part_path, true)?;
        part_file.sync_all()?;
        set_file_owner_only(&part_path);

        let now = now_ms();
        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO chat_attachment_uploads (
                upload_id, session_id, item_id, name, sanitized_name, mime_type,
                expected_bytes, bytes_written, status, created_at_ms, updated_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, 'open', ?8, ?8)",
            params![
                &upload_id,
                params
                    .session_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty()),
                params
                    .item
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty()),
                &params.name,
                &sanitized_name,
                params
                    .mime_type
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty()),
                u64_to_i64(params.byte_length),
                u64_to_i64(now),
            ],
        )?;

        Ok(AttachmentUploadStartResult {
            upload_id,
            name: sanitized_name,
            byte_length: params.byte_length,
        })
    }

    pub fn attachment_upload_append(
        &self,
        params: AttachmentUploadAppendParams,
    ) -> Result<AttachmentUploadAppendResult, ChatAdvancedError> {
        let upload_id = validate_uuid(&params.upload_id, "uploadId")?;
        let bytes = decode_base64(&params.content_base64)?;
        let chunk_len = u64::try_from(bytes.len()).unwrap_or(u64::MAX);

        let expected_bytes: u64 = {
            let conn = self.lock_conn()?;
            let row: Option<(i64, String)> = conn
                .query_row(
                    "SELECT expected_bytes, status FROM chat_attachment_uploads WHERE upload_id = ?1",
                    params![&upload_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((expected, status)) = row else {
                return Err(ChatAdvancedError::NotFound(format!("upload {upload_id}")));
            };
            if status != "open" {
                return Err(ChatAdvancedError::Conflict(format!(
                    "upload {upload_id} is already {status}"
                )));
            }
            u64::try_from(expected).unwrap_or(0)
        };

        let end_offset = params
            .offset
            .checked_add(chunk_len)
            .ok_or(ChatAdvancedError::SizeLimitExceeded(MAX_ATTACHMENT_BYTES))?;
        let max_bytes = u64::try_from(MAX_ATTACHMENT_BYTES).unwrap_or(u64::MAX);
        if end_offset > max_bytes || end_offset > expected_bytes {
            return Err(ChatAdvancedError::SizeLimitExceeded(MAX_ATTACHMENT_BYTES));
        }

        let part_path = self.attachments_dir.join(&upload_id).join(UPLOAD_PART_FILE);
        if !part_path.is_file() {
            return Err(ChatAdvancedError::NotFound(format!(
                "staging file for upload {upload_id}"
            )));
        }
        let mut file = open_owner_only_rw(&part_path, false)?;
        file.seek(SeekFrom::Start(params.offset))?;
        file.write_all(&bytes)?;
        file.flush()?;
        let new_len = file.metadata()?.len();

        let now = now_ms();
        let conn = self.lock_conn()?;
        conn.execute(
            "UPDATE chat_attachment_uploads
             SET bytes_written = MAX(bytes_written, ?1), updated_at_ms = ?2
             WHERE upload_id = ?3",
            params![u64_to_i64(new_len), u64_to_i64(now), &upload_id],
        )?;

        Ok(AttachmentUploadAppendResult {
            ok: true,
            upload_id,
            offset: params.offset,
            bytes_written: new_len,
            expected_bytes,
        })
    }

    pub fn attachment_upload_commit(
        &self,
        upload_id: &str,
    ) -> Result<AttachmentRecord, ChatAdvancedError> {
        let uid = validate_uuid(upload_id, "uploadId")?;
        let (session_id, item_id, sanitized_name, mime_hint, expected_bytes) = {
            let conn = self.lock_conn()?;
            type UploadCommitRow = (
                Option<String>,
                Option<String>,
                String,
                Option<String>,
                i64,
                String,
            );
            let row: Option<UploadCommitRow> = conn
                .query_row(
                    "SELECT session_id, item_id, sanitized_name, mime_type, expected_bytes, status
                     FROM chat_attachment_uploads WHERE upload_id = ?1",
                    params![&uid],
                    |r| {
                        Ok((
                            r.get(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                            r.get(5)?,
                        ))
                    },
                )
                .optional()?;
            let Some((sid, iid, sname, mime, exp, status)) = row else {
                return Err(ChatAdvancedError::NotFound(format!("upload {uid}")));
            };
            if status != "open" {
                return Err(ChatAdvancedError::Conflict(format!(
                    "upload {uid} is already {status}"
                )));
            }
            (sid, iid, sname, mime, u64::try_from(exp).unwrap_or(0))
        };

        let upload_dir = self.attachments_dir.join(&uid);
        let part_path = upload_dir.join(UPLOAD_PART_FILE);
        if !part_path.is_file() {
            return Err(ChatAdvancedError::NotFound(format!(
                "staging file for upload {uid}"
            )));
        }
        let actual_len = fs::metadata(&part_path)?.len();
        let max_bytes = u64::try_from(MAX_ATTACHMENT_BYTES).unwrap_or(u64::MAX);
        if actual_len > max_bytes {
            return Err(ChatAdvancedError::SizeLimitExceeded(MAX_ATTACHMENT_BYTES));
        }
        if actual_len != expected_bytes {
            return Err(ChatAdvancedError::Conflict(format!(
                "upload {uid} incomplete: wrote {actual_len} of {expected_bytes} bytes"
            )));
        }

        let (sha256, header_bytes) = hash_and_sniff_file(&part_path)?;
        let mime_type = mime_hint
            .filter(|m| !m.trim().is_empty())
            .unwrap_or_else(|| detect_mime_type(&sanitized_name, &header_bytes));

        let final_path = upload_dir.join(&sanitized_name);
        set_file_owner_only(&part_path);
        fs::rename(&part_path, &final_path)?;
        set_file_owner_only(&final_path);

        let rel_path = format!("{uid}/{sanitized_name}");
        let attachment_id = Uuid::new_v4().to_string();
        let now = now_ms();

        {
            let mut conn = self.lock_conn()?;
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute(
                "UPDATE chat_attachment_uploads
                 SET status = 'committed', bytes_written = ?1, updated_at_ms = ?2
                 WHERE upload_id = ?3",
                params![u64_to_i64(actual_len), u64_to_i64(now), &uid],
            )?;
            tx.execute(
                "INSERT INTO chat_attachments (
                    attachment_id, upload_id, session_id, item_id, name, rel_path,
                    byte_length, mime_type, sha256, created_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    &attachment_id,
                    &uid,
                    session_id.as_deref(),
                    item_id.as_deref(),
                    &sanitized_name,
                    &rel_path,
                    u64_to_i64(actual_len),
                    &mime_type,
                    &sha256,
                    u64_to_i64(now),
                ],
            )?;
            tx.commit()?;
        }

        Ok(AttachmentRecord {
            attachment_id,
            upload_id: uid,
            session_id,
            path: final_path.to_string_lossy().into_owned(),
            name: sanitized_name,
            byte_length: actual_len,
            mime_type,
            sha256,
            created_at_ms: now,
        })
    }

    pub fn attachment_upload_abort(&self, upload_id: &str) -> Result<bool, ChatAdvancedError> {
        let uid = validate_uuid(upload_id, "uploadId")?;
        let conn = self.lock_conn()?;
        let affected = conn.execute(
            "DELETE FROM chat_attachment_uploads WHERE upload_id = ?1 AND status = 'open'",
            params![&uid],
        )?;
        drop(conn);

        if affected > 0 {
            let dir = self.attachments_dir.join(&uid);
            if dir.exists() {
                let _ = fs::remove_dir_all(&dir);
            }
            Ok(true)
        } else {
            Ok(false)
        }
    }

    pub fn attachment_save_temp(
        &self,
        params: AttachmentSaveTempParams,
    ) -> Result<AttachmentRecord, ChatAdvancedError> {
        let bytes = decode_base64(&params.content_base64)?;
        if bytes.len() > MAX_ATTACHMENT_BYTES {
            return Err(ChatAdvancedError::SizeLimitExceeded(MAX_ATTACHMENT_BYTES));
        }
        let sanitized_name = sanitize_attachment_name(&params.name);
        let upload_id = Uuid::new_v4().to_string();
        let attachment_id = Uuid::new_v4().to_string();
        let upload_dir = self.attachments_dir.join(&upload_id);
        fs::create_dir_all(&upload_dir)?;
        set_dir_owner_only(&upload_dir);

        let part_path = upload_dir.join(UPLOAD_PART_FILE);
        {
            let mut file = open_owner_only_rw(&part_path, true)?;
            file.write_all(&bytes)?;
            file.sync_all()?;
        }
        set_file_owner_only(&part_path);

        let final_path = upload_dir.join(&sanitized_name);
        fs::rename(&part_path, &final_path)?;
        set_file_owner_only(&final_path);

        let sha256 = sha256_hex(&bytes);
        let sniff_len = bytes.len().min(64);
        let mime_type = params
            .mime_type
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| detect_mime_type(&sanitized_name, &bytes[..sniff_len]));
        let byte_length = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        let rel_path = format!("{upload_id}/{sanitized_name}");
        let session_id = params
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let now = now_ms();

        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO chat_attachments (
                attachment_id, upload_id, session_id, item_id, name, rel_path,
                byte_length, mime_type, sha256, created_at_ms
             ) VALUES (?1, ?2, ?3, NULL, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                &attachment_id,
                &upload_id,
                session_id.as_deref(),
                &sanitized_name,
                &rel_path,
                u64_to_i64(byte_length),
                &mime_type,
                &sha256,
                u64_to_i64(now),
            ],
        )?;

        Ok(AttachmentRecord {
            attachment_id,
            upload_id,
            session_id,
            path: final_path.to_string_lossy().into_owned(),
            name: sanitized_name,
            byte_length,
            mime_type,
            sha256,
            created_at_ms: now,
        })
    }

    pub fn attachment_read(&self, target: &str) -> Result<AttachmentReadResult, ChatAdvancedError> {
        let resolved = self.resolve_attachment_path(target)?;
        let meta = fs::symlink_metadata(&resolved.abs_path)?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(ChatAdvancedError::PathEscape(
                "attachment target must be a regular file inside attachment store".to_owned(),
            ));
        }
        let byte_length = meta.len();
        let max_bytes = u64::try_from(MAX_ATTACHMENT_BYTES).unwrap_or(u64::MAX);
        if byte_length > max_bytes {
            return Err(ChatAdvancedError::SizeLimitExceeded(MAX_ATTACHMENT_BYTES));
        }

        let bytes = fs::read(&resolved.abs_path)?;
        let sha256 = sha256_hex(&bytes);
        let sniff_len = bytes.len().min(64);
        let mime_type = resolved
            .mime_type
            .unwrap_or_else(|| detect_mime_type(&resolved.name, &bytes[..sniff_len]));
        let content_base64 = encode_base64(&bytes);
        let is_text = !bytes.contains(&0) && std::str::from_utf8(&bytes).is_ok();
        let content = if is_text {
            String::from_utf8(bytes).unwrap_or_default()
        } else {
            String::new()
        };

        Ok(AttachmentReadResult {
            attachment_id: resolved.attachment_id,
            path: resolved.abs_path.to_string_lossy().into_owned(),
            name: resolved.name,
            byte_length,
            mime_type,
            sha256,
            content_base64,
            content,
            is_text,
        })
    }

    pub fn attachment_read_text_chunk(
        &self,
        params: AttachmentReadTextChunkParams,
    ) -> Result<AttachmentTextChunkResult, ChatAdvancedError> {
        let target = params
            .attachment_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                params
                    .path
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .ok_or_else(|| {
                ChatAdvancedError::InvalidArg("attachmentId or path is required".to_owned())
            })?;

        let resolved = self.resolve_attachment_path(target)?;
        let meta = fs::symlink_metadata(&resolved.abs_path)?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(ChatAdvancedError::PathEscape(
                "attachment target must be a regular file inside attachment store".to_owned(),
            ));
        }
        let size = meta.len();
        let max_bytes = u64::try_from(MAX_ATTACHMENT_BYTES).unwrap_or(u64::MAX);
        if size > max_bytes {
            return Err(ChatAdvancedError::SizeLimitExceeded(MAX_ATTACHMENT_BYTES));
        }

        let (snapshot, _) = hash_and_sniff_file(&resolved.abs_path)?;
        if let Some(expected) = params
            .expected_snapshot
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && expected != snapshot
        {
            return Err(ChatAdvancedError::Conflict(
                "attachment snapshot mismatch; file changed during paged read".to_owned(),
            ));
        }

        let requested_len = params
            .length
            .unwrap_or(u64::try_from(MAX_TEXT_CHUNK_BYTES).unwrap_or(262_144))
            .clamp(1, u64::try_from(MAX_TEXT_CHUNK_BYTES).unwrap_or(262_144));
        if params.offset > size {
            return Err(ChatAdvancedError::InvalidArg(format!(
                "offset {} exceeds file size {}",
                params.offset, size
            )));
        }

        let remaining = size.saturating_sub(params.offset);
        let to_read = usize::try_from(remaining.min(requested_len)).unwrap_or(0);
        let mut buf = vec![0u8; to_read];
        if to_read > 0 {
            let mut file = File::open(&resolved.abs_path)?;
            file.seek(SeekFrom::Start(params.offset))?;
            file.read_exact(&mut buf)?;
        }

        let bytes_read = u64::try_from(buf.len()).unwrap_or(0);
        let eof = params.offset.saturating_add(bytes_read) >= size;
        let content_base64 = encode_base64(&buf);
        let content = String::from_utf8_lossy(&buf).into_owned();

        Ok(AttachmentTextChunkResult {
            snapshot,
            size,
            content_base64,
            bytes_read,
            eof,
            content,
            truncated: !eof,
        })
    }

    fn resolve_attachment_path(
        &self,
        id_or_path: &str,
    ) -> Result<ResolvedAttachment, ChatAdvancedError> {
        let trimmed = id_or_path.trim();
        if trimmed.is_empty() {
            return Err(ChatAdvancedError::InvalidArg(
                "attachment path or id cannot be empty".to_owned(),
            ));
        }

        let canonical_root = fs::canonicalize(&self.attachments_dir)?;

        if Uuid::parse_str(trimmed).is_ok() {
            let conn = self.lock_conn()?;
            let row: Option<(String, String, String, String)> = conn
                .query_row(
                    "SELECT attachment_id, name, rel_path, mime_type
                     FROM chat_attachments
                     WHERE attachment_id = ?1 OR upload_id = ?1
                     LIMIT 1",
                    params![trimmed],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()?;
            if let Some((attachment_id, name, rel_path, mime_type)) = row {
                let candidate = self.attachments_dir.join(&rel_path);
                let canonical = fs::canonicalize(&candidate).map_err(|_| {
                    ChatAdvancedError::NotFound(format!("attachment file {attachment_id}"))
                })?;
                if !canonical.starts_with(&canonical_root) {
                    return Err(ChatAdvancedError::PathEscape(trimmed.to_owned()));
                }
                return Ok(ResolvedAttachment {
                    attachment_id,
                    abs_path: canonical,
                    name,
                    mime_type: Some(mime_type),
                });
            }
            return Err(ChatAdvancedError::NotFound(format!("attachment {trimmed}")));
        }

        if trimmed.contains('\0') {
            return Err(ChatAdvancedError::PathEscape(
                "null byte in path".to_owned(),
            ));
        }
        let raw_path = Path::new(trimmed);
        if raw_path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            return Err(ChatAdvancedError::PathEscape(trimmed.to_owned()));
        }
        let candidate = if raw_path.is_absolute() {
            raw_path.to_path_buf()
        } else {
            self.attachments_dir.join(raw_path)
        };
        if let Ok(sym) = fs::symlink_metadata(&candidate)
            && sym.file_type().is_symlink()
        {
            return Err(ChatAdvancedError::PathEscape(
                "symlinks are not permitted in attachment store".to_owned(),
            ));
        }
        let canonical = fs::canonicalize(&candidate)
            .map_err(|_| ChatAdvancedError::NotFound(format!("attachment path {trimmed}")))?;
        if !canonical.starts_with(&canonical_root) {
            return Err(ChatAdvancedError::PathEscape(trimmed.to_owned()));
        }
        if canonical
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n == UPLOAD_PART_FILE)
        {
            return Err(ChatAdvancedError::PathEscape(
                "cannot read uncommitted upload part".to_owned(),
            ));
        }

        let rel = canonical
            .strip_prefix(&canonical_root)
            .map_err(|_| ChatAdvancedError::PathEscape(trimmed.to_owned()))?;
        let rel_str = rel.to_string_lossy().replace('\\', "/");

        let conn = self.lock_conn()?;
        let row: Option<(String, String, String)> = conn
            .query_row(
                "SELECT attachment_id, name, mime_type FROM chat_attachments WHERE rel_path = ?1 LIMIT 1",
                params![&rel_str],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        if let Some((attachment_id, name, mime_type)) = row {
            Ok(ResolvedAttachment {
                attachment_id,
                abs_path: canonical,
                name,
                mime_type: Some(mime_type),
            })
        } else {
            let fallback_name = canonical
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("attachment")
                .to_owned();
            Ok(ResolvedAttachment {
                attachment_id: rel_str,
                abs_path: canonical,
                name: fallback_name,
                mime_type: None,
            })
        }
    }

    pub fn create_pending_request(
        &self,
        params: CreatePendingRequestParams,
    ) -> Result<PendingChatRequest, ChatAdvancedError> {
        let tid = validate_identifier(&params.thread_id, "threadId")?;
        let kind = params.kind.trim().to_ascii_lowercase();
        if kind != "approval" && kind != "question" {
            return Err(ChatAdvancedError::InvalidArg(
                "request kind must be 'approval' or 'question'".to_owned(),
            ));
        }
        let prompt = params.prompt.trim().to_owned();
        if prompt.is_empty() {
            return Err(ChatAdvancedError::InvalidArg(
                "request prompt cannot be empty".to_owned(),
            ));
        }
        let request_id = params
            .request_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("req-{}", Uuid::new_v4().simple()));
        let item_id = params
            .item_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| request_id.clone());
        let options_json = serde_json::to_string(&params.options)?;
        let now = now_ms();

        let conn = self.lock_conn()?;
        conn.execute(
            "INSERT INTO chat_pending_requests (
                request_id, thread_id, kind, item_id, revision, tool_name, prompt,
                options_json, status, created_at_ms
             ) VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6, ?7, 'pending', ?8)",
            params![
                &request_id,
                tid,
                &kind,
                &item_id,
                params
                    .tool_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty()),
                &prompt,
                &options_json,
                u64_to_i64(now),
            ],
        )?;

        Ok(PendingChatRequest {
            request_id,
            thread_id: tid.to_owned(),
            kind,
            item_id,
            revision: 1,
            tool_name: params.tool_name,
            prompt,
            options: params.options,
            status: "pending".to_owned(),
            decision: None,
            option_id: None,
            answer: None,
            feedback: None,
            created_at_ms: now,
            resolved_at_ms: None,
        })
    }

    pub fn respond_approval(
        &self,
        params: RespondApprovalParams,
    ) -> Result<ResolvedRequestResult, ChatAdvancedError> {
        let req_id = validate_identifier(&params.request_id, "requestId")?;
        let decision = normalize_approval_decision(&params.decision)?;
        let now = now_ms();

        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing: Option<(String, String, i64, String)> = tx
            .query_row(
                "SELECT thread_id, item_id, revision, status
                 FROM chat_pending_requests
                 WHERE request_id = ?1 OR item_id = ?1
                 LIMIT 1",
                params![req_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;

        let (thread_id, item_id, next_rev) = if let Some((tid, iid, rev_raw, status)) = existing {
            let cur_rev = u64::try_from(rev_raw).unwrap_or(1);
            if let Some(exp) = params.expected_revision
                && exp != cur_rev
            {
                return Err(ChatAdvancedError::Conflict(format!(
                    "expected revision {exp}, found {cur_rev}"
                )));
            }
            if status != "pending" {
                return Err(ChatAdvancedError::Conflict(format!(
                    "request {req_id} is already {status}"
                )));
            }
            let next_rev = cur_rev.saturating_add(1);
            tx.execute(
                "UPDATE chat_pending_requests
                 SET status = 'resolved', decision = ?1, option_id = ?2, feedback = ?3,
                     revision = ?4, resolved_at_ms = ?5
                 WHERE request_id = ?6 OR item_id = ?6",
                params![
                    &decision,
                    params.option_id.as_deref(),
                    params.feedback.as_deref(),
                    u64_to_i64(next_rev),
                    u64_to_i64(now),
                    req_id,
                ],
            )?;
            (tid, iid, next_rev)
        } else {
            let tid = params
                .thread_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("default")
                .to_owned();
            let iid = params
                .item_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(req_id)
                .to_owned();
            let next_rev = params.expected_revision.unwrap_or(1).saturating_add(1);
            tx.execute(
                "INSERT INTO chat_pending_requests (
                    request_id, thread_id, kind, item_id, revision, prompt,
                    options_json, status, decision, option_id, feedback, created_at_ms, resolved_at_ms
                 ) VALUES (?1, ?2, 'approval', ?3, ?4, 'approval response', '[]', 'resolved', ?5, ?6, ?7, ?8, ?8)",
                params![
                    req_id,
                    &tid,
                    &iid,
                    u64_to_i64(next_rev),
                    &decision,
                    params.option_id.as_deref(),
                    params.feedback.as_deref(),
                    u64_to_i64(now),
                ],
            )?;
            (tid, iid, next_rev)
        };
        tx.commit()?;

        let resolution = serde_json::json!({
            "kind": "approval",
            "decision": decision,
            "optionId": params.option_id,
            "feedback": params.feedback,
            "resolvedAt": now,
        });

        Ok(ResolvedRequestResult {
            ok: true,
            request_id: req_id.to_owned(),
            thread_id,
            item_id,
            revision: next_rev,
            status: "resolved".to_owned(),
            decision: Some(decision),
            option_id: params.option_id,
            answer: None,
            feedback: params.feedback,
            resolved_at_ms: now,
            resolution,
        })
    }

    pub fn respond_question(
        &self,
        params: RespondQuestionParams,
    ) -> Result<ResolvedRequestResult, ChatAdvancedError> {
        let req_id = validate_identifier(&params.request_id, "requestId")?;
        if params.answer.is_null() && params.option_id.as_deref().unwrap_or("").trim().is_empty() {
            return Err(ChatAdvancedError::InvalidArg(
                "question answer or optionId is required".to_owned(),
            ));
        }
        let answer_json = serde_json::to_string(&params.answer)?;
        let now = now_ms();

        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing: Option<(String, String, i64, String)> = tx
            .query_row(
                "SELECT thread_id, item_id, revision, status
                 FROM chat_pending_requests
                 WHERE request_id = ?1 OR item_id = ?1
                 LIMIT 1",
                params![req_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;

        let (thread_id, item_id, next_rev) = if let Some((tid, iid, rev_raw, status)) = existing {
            let cur_rev = u64::try_from(rev_raw).unwrap_or(1);
            if let Some(exp) = params.expected_revision
                && exp != cur_rev
            {
                return Err(ChatAdvancedError::Conflict(format!(
                    "expected revision {exp}, found {cur_rev}"
                )));
            }
            if status != "pending" {
                return Err(ChatAdvancedError::Conflict(format!(
                    "request {req_id} is already {status}"
                )));
            }
            let next_rev = cur_rev.saturating_add(1);
            tx.execute(
                "UPDATE chat_pending_requests
                 SET status = 'resolved', answer_json = ?1, option_id = ?2,
                     revision = ?3, resolved_at_ms = ?4
                 WHERE request_id = ?5 OR item_id = ?5",
                params![
                    &answer_json,
                    params.option_id.as_deref(),
                    u64_to_i64(next_rev),
                    u64_to_i64(now),
                    req_id,
                ],
            )?;
            (tid, iid, next_rev)
        } else {
            let tid = params
                .thread_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("default")
                .to_owned();
            let iid = params
                .item_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(req_id)
                .to_owned();
            let next_rev = params.expected_revision.unwrap_or(1).saturating_add(1);
            tx.execute(
                "INSERT INTO chat_pending_requests (
                    request_id, thread_id, kind, item_id, revision, prompt,
                    options_json, status, option_id, answer_json, created_at_ms, resolved_at_ms
                 ) VALUES (?1, ?2, 'question', ?3, ?4, 'question response', '[]', 'resolved', ?5, ?6, ?7, ?7)",
                params![
                    req_id,
                    &tid,
                    &iid,
                    u64_to_i64(next_rev),
                    params.option_id.as_deref(),
                    &answer_json,
                    u64_to_i64(now),
                ],
            )?;
            (tid, iid, next_rev)
        };
        tx.commit()?;

        let resolution = serde_json::json!({
            "kind": "question",
            "optionId": params.option_id,
            "answer": params.answer,
            "resolvedAt": now,
        });

        Ok(ResolvedRequestResult {
            ok: true,
            request_id: req_id.to_owned(),
            thread_id,
            item_id,
            revision: next_rev,
            status: "resolved".to_owned(),
            decision: None,
            option_id: params.option_id,
            answer: Some(params.answer),
            feedback: None,
            resolved_at_ms: now,
            resolution,
        })
    }

    pub fn list_pending_requests(
        &self,
        thread_id: Option<&str>,
    ) -> Result<Vec<PendingChatRequest>, ChatAdvancedError> {
        let conn = self.lock_conn()?;
        let mut out = Vec::new();
        if let Some(tid) = thread_id.map(str::trim).filter(|s| !s.is_empty()) {
            let mut stmt = conn.prepare(
                "SELECT request_id, thread_id, kind, item_id, revision, tool_name, prompt,
                        options_json, status, decision, option_id, answer_json, feedback,
                        created_at_ms, resolved_at_ms
                 FROM chat_pending_requests
                 WHERE thread_id = ?1 AND status = 'pending'
                 ORDER BY created_at_ms ASC",
            )?;
            for r in stmt.query_map(params![tid], row_to_pending_request)? {
                out.push(r?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT request_id, thread_id, kind, item_id, revision, tool_name, prompt,
                        options_json, status, decision, option_id, answer_json, feedback,
                        created_at_ms, resolved_at_ms
                 FROM chat_pending_requests
                 WHERE status = 'pending'
                 ORDER BY created_at_ms ASC",
            )?;
            for r in stmt.query_map([], row_to_pending_request)? {
                out.push(r?);
            }
        }
        Ok(out)
    }

    pub fn conversation_outline(
        &self,
        thread_id: Option<&str>,
        messages: &[OutlineMessageInput],
    ) -> Result<ConversationOutlineResult, ChatAdvancedError> {
        let clean_tid = thread_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        if messages.is_empty()
            && let Some(ref tid) = clean_tid
        {
            let conn = self.lock_conn()?;
            let cached: Option<String> = conn
                .query_row(
                    "SELECT outline_json FROM chat_outlines WHERE thread_id = ?1",
                    params![tid],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(raw) = cached
                && let Ok(parsed) = serde_json::from_str::<ConversationOutlineResult>(&raw)
            {
                return Ok(parsed);
            }
        }

        let now = now_ms();
        let mut items = Vec::new();
        let mut headings = Vec::new();
        let mut turn_count = 0usize;
        let mut estimated_tokens = 0u64;

        for (idx, msg) in messages.iter().enumerate() {
            let seq = msg
                .sequence
                .unwrap_or_else(|| u64::try_from(idx + 1).unwrap_or(u64::MAX));
            let base_id = msg
                .item_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| format!("msg-{seq}"));
            let role = msg.role.trim().to_ascii_lowercase();
            let kind = msg
                .kind
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("message");
            estimated_tokens = estimated_tokens.saturating_add(estimate_tokens(&msg.content));

            if kind == "tool-call" || role == "tool" {
                let tool_label = msg
                    .tool_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("tool");
                items.push(ConversationOutlineItem {
                    item_id: base_id,
                    sequence: seq,
                    kind: "tool".to_owned(),
                    role,
                    title: format!("Tool: {tool_label}"),
                    level: 2,
                    timestamp: msg.timestamp,
                });
                continue;
            }

            if role == "user" {
                turn_count += 1;
                let title = summarize_line(&msg.content, 96);
                if !title.is_empty() {
                    items.push(ConversationOutlineItem {
                        item_id: base_id,
                        sequence: seq,
                        kind: "turn".to_owned(),
                        role,
                        title,
                        level: 1,
                        timestamp: msg.timestamp,
                    });
                }
                continue;
            }

            let extracted = extract_markdown_headings(&msg.content);
            for (h_idx, (level, heading_text)) in extracted.into_iter().enumerate() {
                let entry = ConversationOutlineItem {
                    item_id: format!("{base_id}:h{h_idx}"),
                    sequence: seq,
                    kind: "heading".to_owned(),
                    role: role.clone(),
                    title: heading_text,
                    level,
                    timestamp: msg.timestamp,
                };
                headings.push(entry.clone());
                items.push(entry);
            }
        }

        let result = ConversationOutlineResult {
            thread_id: clean_tid.clone(),
            matches: items.clone(),
            items,
            headings,
            turn_count,
            message_count: messages.len(),
            estimated_tokens,
            updated_at_ms: now,
        };

        if let Some(ref tid) = clean_tid {
            let encoded = serde_json::to_string(&result)?;
            let conn = self.lock_conn()?;
            conn.execute(
                "INSERT INTO chat_outlines (thread_id, outline_json, updated_at_ms)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(thread_id) DO UPDATE SET
                   outline_json = excluded.outline_json,
                   updated_at_ms = excluded.updated_at_ms",
                params![tid, &encoded, u64_to_i64(now)],
            )?;
        }

        Ok(result)
    }

    pub fn discover_models(&self, provider_filter: Option<&str>) -> DiscoverModelsResult {
        discover_provider_models(provider_filter)
    }
}

/// Discovers installed provider CLIs (`claude`, `codex`, `agy`, `gemini`, `opencode`, `copilot`)
/// and returns curated up-to-date model lists per provider.
pub fn discover_provider_models(provider_filter: Option<&str>) -> DiscoverModelsResult {
    let detected = detect_installed_agents();
    let find_detected = |id: &str| -> (bool, Option<String>) {
        detected
            .iter()
            .find(|d| d.definition.id == id)
            .map(|d| (d.installed, d.resolved_path.clone()))
            .unwrap_or((false, None))
    };

    let standard_efforts = || {
        vec![
            EffortChoice {
                value: "low".to_owned(),
                label: "Low".to_owned(),
            },
            EffortChoice {
                value: "medium".to_owned(),
                label: "Medium".to_owned(),
            },
            EffortChoice {
                value: "high".to_owned(),
                label: "High".to_owned(),
            },
        ]
    };

    let (claude_ok, claude_path) = find_detected("claude");
    let (codex_ok, codex_path) = find_detected("codex");
    let (agy_ok, agy_path) = find_detected("antigravity");
    let (gemini_ok, gemini_path) = find_detected("gemini");
    let (opencode_ok, opencode_path) = find_detected("opencode");
    let (copilot_ok, copilot_path) = find_detected("copilot");

    let providers = vec![
        DiscoveredProviderModels {
            provider: "claude".to_owned(),
            display_name: "Claude Code".to_owned(),
            cli_command: "claude".to_owned(),
            installed: claude_ok,
            resolved_path: claude_path,
            default_model: "claude-sonnet-4-5".to_owned(),
            models: vec![
                DiscoveredModelSpec {
                    id: "claude-sonnet-4-5".to_owned(),
                    label: "Claude Sonnet 4.5".to_owned(),
                    is_default: true,
                    efforts: standard_efforts(),
                    default_effort: Some("medium".to_owned()),
                    context_window: 200_000,
                },
                DiscoveredModelSpec {
                    id: "claude-opus-4-5".to_owned(),
                    label: "Claude Opus 4.5".to_owned(),
                    is_default: false,
                    efforts: standard_efforts(),
                    default_effort: Some("high".to_owned()),
                    context_window: 200_000,
                },
                DiscoveredModelSpec {
                    id: "claude-haiku-4-5".to_owned(),
                    label: "Claude Haiku 4.5".to_owned(),
                    is_default: false,
                    efforts: Vec::new(),
                    default_effort: None,
                    context_window: 200_000,
                },
            ],
        },
        DiscoveredProviderModels {
            provider: "codex".to_owned(),
            display_name: "OpenAI Codex".to_owned(),
            cli_command: "codex".to_owned(),
            installed: codex_ok,
            resolved_path: codex_path,
            default_model: "gpt-5.4".to_owned(),
            models: vec![
                DiscoveredModelSpec {
                    id: "gpt-5.4".to_owned(),
                    label: "GPT-5.4".to_owned(),
                    is_default: true,
                    efforts: standard_efforts(),
                    default_effort: Some("medium".to_owned()),
                    context_window: 272_000,
                },
                DiscoveredModelSpec {
                    id: "gpt-5.4-mini".to_owned(),
                    label: "GPT-5.4 Mini".to_owned(),
                    is_default: false,
                    efforts: standard_efforts(),
                    default_effort: Some("medium".to_owned()),
                    context_window: 272_000,
                },
                DiscoveredModelSpec {
                    id: "o4-mini".to_owned(),
                    label: "o4-mini".to_owned(),
                    is_default: false,
                    efforts: standard_efforts(),
                    default_effort: Some("medium".to_owned()),
                    context_window: 200_000,
                },
            ],
        },
        DiscoveredProviderModels {
            provider: "antigravity".to_owned(),
            display_name: "Antigravity CLI".to_owned(),
            cli_command: "agy".to_owned(),
            installed: agy_ok,
            resolved_path: agy_path,
            default_model: "Gemini 4 Neon (Medium)".to_owned(),
            models: vec![
                DiscoveredModelSpec {
                    id: "Gemini 4 Neon (Medium)".to_owned(),
                    label: "Gemini 4 Neon (Medium)".to_owned(),
                    is_default: true,
                    efforts: standard_efforts(),
                    default_effort: Some("medium".to_owned()),
                    context_window: 1_000_000,
                },
                DiscoveredModelSpec {
                    id: "Gemini 4 Neon (High)".to_owned(),
                    label: "Gemini 4 Neon (High)".to_owned(),
                    is_default: false,
                    efforts: standard_efforts(),
                    default_effort: Some("high".to_owned()),
                    context_window: 1_000_000,
                },
                DiscoveredModelSpec {
                    id: "Gemini 4 Hydrogen (Medium)".to_owned(),
                    label: "Gemini 4 Hydrogen (Medium)".to_owned(),
                    is_default: false,
                    efforts: standard_efforts(),
                    default_effort: Some("medium".to_owned()),
                    context_window: 1_000_000,
                },
                DiscoveredModelSpec {
                    id: "Claude Sonnet 5.5 (Medium)".to_owned(),
                    label: "Claude Sonnet 5.5 (Medium)".to_owned(),
                    is_default: false,
                    efforts: standard_efforts(),
                    default_effort: Some("medium".to_owned()),
                    context_window: 200_000,
                },
            ],
        },
        DiscoveredProviderModels {
            provider: "gemini".to_owned(),
            display_name: "Gemini CLI".to_owned(),
            cli_command: "gemini".to_owned(),
            installed: gemini_ok,
            resolved_path: gemini_path,
            default_model: "gemini-2.5-pro".to_owned(),
            models: vec![
                DiscoveredModelSpec {
                    id: "gemini-2.5-pro".to_owned(),
                    label: "Gemini 2.5 Pro".to_owned(),
                    is_default: true,
                    efforts: standard_efforts(),
                    default_effort: Some("medium".to_owned()),
                    context_window: 1_000_000,
                },
                DiscoveredModelSpec {
                    id: "gemini-2.5-flash".to_owned(),
                    label: "Gemini 2.5 Flash".to_owned(),
                    is_default: false,
                    efforts: standard_efforts(),
                    default_effort: Some("low".to_owned()),
                    context_window: 1_000_000,
                },
                DiscoveredModelSpec {
                    id: "gemini-2.5-flash-lite".to_owned(),
                    label: "Gemini 2.5 Flash Lite".to_owned(),
                    is_default: false,
                    efforts: Vec::new(),
                    default_effort: None,
                    context_window: 1_000_000,
                },
            ],
        },
        DiscoveredProviderModels {
            provider: "opencode".to_owned(),
            display_name: "OpenCode".to_owned(),
            cli_command: "opencode".to_owned(),
            installed: opencode_ok,
            resolved_path: opencode_path,
            default_model: "anthropic/claude-sonnet-4-5".to_owned(),
            models: vec![
                DiscoveredModelSpec {
                    id: "anthropic/claude-sonnet-4-5".to_owned(),
                    label: "Claude Sonnet 4.5".to_owned(),
                    is_default: true,
                    efforts: standard_efforts(),
                    default_effort: Some("medium".to_owned()),
                    context_window: 200_000,
                },
                DiscoveredModelSpec {
                    id: "openai/gpt-5.4".to_owned(),
                    label: "GPT-5.4".to_owned(),
                    is_default: false,
                    efforts: standard_efforts(),
                    default_effort: Some("medium".to_owned()),
                    context_window: 272_000,
                },
                DiscoveredModelSpec {
                    id: "google/gemini-2.5-pro".to_owned(),
                    label: "Gemini 2.5 Pro".to_owned(),
                    is_default: false,
                    efforts: standard_efforts(),
                    default_effort: Some("medium".to_owned()),
                    context_window: 1_000_000,
                },
            ],
        },
        DiscoveredProviderModels {
            provider: "copilot".to_owned(),
            display_name: "GitHub Copilot CLI".to_owned(),
            cli_command: "copilot".to_owned(),
            installed: copilot_ok,
            resolved_path: copilot_path,
            default_model: "claude-sonnet-4.5".to_owned(),
            models: vec![
                DiscoveredModelSpec {
                    id: "claude-sonnet-4.5".to_owned(),
                    label: "Claude Sonnet 4.5".to_owned(),
                    is_default: true,
                    efforts: standard_efforts(),
                    default_effort: Some("medium".to_owned()),
                    context_window: 200_000,
                },
                DiscoveredModelSpec {
                    id: "gpt-5".to_owned(),
                    label: "GPT-5".to_owned(),
                    is_default: false,
                    efforts: standard_efforts(),
                    default_effort: Some("medium".to_owned()),
                    context_window: 200_000,
                },
            ],
        },
    ];

    let normalized_filter = provider_filter
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| match s.to_ascii_lowercase().as_str() {
            "agy" => "antigravity".to_owned(),
            other => other.to_owned(),
        });

    let matched = normalized_filter
        .as_deref()
        .and_then(|key| providers.iter().find(|p| p.provider == key));

    DiscoverModelsResult {
        fetched_at: now_ms(),
        discovered: true,
        provider: matched.map(|m| m.provider.clone()),
        default_model: matched.map(|m| m.default_model.clone()),
        models: matched.map(|m| m.models.clone()),
        providers,
    }
}

/// Dispatches `chat.*` advanced RPCs against `ChatAdvancedManager`.
/// Returns `None` when `method` is not owned by this module.
pub fn dispatch_chat_advanced_rpc(
    manager: &ChatAdvancedManager,
    method: &str,
    params: serde_json::Value,
) -> Option<Result<serde_json::Value, String>> {
    let result: Result<serde_json::Value, ChatAdvancedError> = match method {
        "chat.compact" => (|| {
            let thread_id = extract_str(&params, &["threadId", "sessionId"]).ok_or_else(|| {
                ChatAdvancedError::InvalidArg("missing threadId or sessionId".to_owned())
            })?;
            let messages: Vec<CompactMessageInput> = match params.get("messages") {
                Some(v) if v.is_array() => serde_json::from_value(v.clone())?,
                _ => Vec::new(),
            };
            let instructions = extract_str(&params, &["instructions"]);
            let res = manager.compact_thread(thread_id, &messages, instructions)?;
            Ok(serde_json::to_value(res)?)
        })(),
        "chat.rename" => (|| {
            let thread_id = extract_str(&params, &["threadId", "sessionId"]).ok_or_else(|| {
                ChatAdvancedError::InvalidArg("missing threadId or sessionId".to_owned())
            })?;
            let title = extract_str(&params, &["title", "name"])
                .ok_or_else(|| ChatAdvancedError::InvalidArg("missing title or name".to_owned()))?;
            let source = extract_str(&params, &["source"]);
            let rec = manager.rename_thread(thread_id, title, source)?;
            Ok(serde_json::to_value(rec)?)
        })(),
        "chat.close" => (|| {
            let thread_id = extract_str(&params, &["threadId", "sessionId"]).ok_or_else(|| {
                ChatAdvancedError::InvalidArg("missing threadId or sessionId".to_owned())
            })?;
            let res = manager.close_thread(thread_id)?;
            Ok(serde_json::to_value(res)?)
        })(),
        "chat.delete" => (|| {
            let thread_id = extract_str(&params, &["threadId", "sessionId"]).ok_or_else(|| {
                ChatAdvancedError::InvalidArg("missing threadId or sessionId".to_owned())
            })?;
            let res = manager.delete_thread(thread_id)?;
            Ok(serde_json::to_value(res)?)
        })(),
        "chat.threadMeta" => (|| {
            if let Some(tid) = extract_str(&params, &["threadId", "sessionId"]) {
                let rec = manager.get_thread_meta(tid)?;
                Ok(serde_json::json!({ "meta": rec }))
            } else {
                let list = manager.list_thread_meta()?;
                Ok(serde_json::json!({ "threads": list }))
            }
        })(),
        "chat.attachment.uploadStart" => (|| {
            let parsed: AttachmentUploadStartParams = serde_json::from_value(params)?;
            let res = manager.attachment_upload_start(parsed)?;
            Ok(serde_json::to_value(res)?)
        })(),
        "chat.attachment.uploadAppend" => (|| {
            let parsed: AttachmentUploadAppendParams = serde_json::from_value(params)?;
            let res = manager.attachment_upload_append(parsed)?;
            Ok(serde_json::to_value(res)?)
        })(),
        "chat.attachment.uploadCommit" => (|| {
            let upload_id = extract_str(&params, &["uploadId"])
                .ok_or_else(|| ChatAdvancedError::InvalidArg("missing uploadId".to_owned()))?;
            let res = manager.attachment_upload_commit(upload_id)?;
            Ok(serde_json::to_value(res)?)
        })(),
        "chat.attachment.uploadAbort" => (|| {
            let upload_id = extract_str(&params, &["uploadId"])
                .ok_or_else(|| ChatAdvancedError::InvalidArg("missing uploadId".to_owned()))?;
            let aborted = manager.attachment_upload_abort(upload_id)?;
            Ok(serde_json::json!({ "ok": true, "aborted": aborted, "uploadId": upload_id }))
        })(),
        "chat.attachment.saveTemp" => (|| {
            let parsed: AttachmentSaveTempParams = serde_json::from_value(params)?;
            let res = manager.attachment_save_temp(parsed)?;
            Ok(serde_json::to_value(res)?)
        })(),
        "chat.attachment.read" => (|| {
            let target = extract_str(&params, &["attachmentId", "path"]).ok_or_else(|| {
                ChatAdvancedError::InvalidArg("missing attachmentId or path".to_owned())
            })?;
            let res = manager.attachment_read(target)?;
            Ok(serde_json::to_value(res)?)
        })(),
        "chat.attachment.readTextChunk" => (|| {
            let parsed: AttachmentReadTextChunkParams = serde_json::from_value(params)?;
            let res = manager.attachment_read_text_chunk(parsed)?;
            Ok(serde_json::to_value(res)?)
        })(),
        "chat.createRequest" => (|| {
            let parsed: CreatePendingRequestParams = serde_json::from_value(params)?;
            let res = manager.create_pending_request(parsed)?;
            Ok(serde_json::to_value(res)?)
        })(),
        "chat.respondApproval" => (|| {
            let request_id = extract_str(&params, &["requestId", "itemId"])
                .ok_or_else(|| {
                    ChatAdvancedError::InvalidArg("missing requestId or itemId".to_owned())
                })?
                .to_owned();
            let decision = extract_str(&params, &["decision", "optionId"])
                .unwrap_or("allow")
                .to_owned();
            let parsed = RespondApprovalParams {
                request_id,
                thread_id: extract_str(&params, &["threadId", "sessionId"]).map(ToOwned::to_owned),
                item_id: extract_str(&params, &["itemId"]).map(ToOwned::to_owned),
                decision,
                option_id: extract_str(&params, &["optionId"]).map(ToOwned::to_owned),
                feedback: extract_str(&params, &["feedback"]).map(ToOwned::to_owned),
                expected_revision: params.get("expectedRevision").and_then(|v| v.as_u64()),
            };
            let res = manager.respond_approval(parsed)?;
            Ok(serde_json::to_value(res)?)
        })(),
        "chat.respondQuestion" => (|| {
            let request_id = extract_str(&params, &["requestId", "itemId"])
                .ok_or_else(|| {
                    ChatAdvancedError::InvalidArg("missing requestId or itemId".to_owned())
                })?
                .to_owned();
            let option_id = extract_str(&params, &["optionId"]).map(ToOwned::to_owned);
            let answer = params
                .get("answer")
                .cloned()
                .or_else(|| params.get("answers").cloned())
                .unwrap_or_else(|| {
                    option_id
                        .as_deref()
                        .map(|o| serde_json::Value::String(o.to_owned()))
                        .unwrap_or(serde_json::Value::Null)
                });
            let parsed = RespondQuestionParams {
                request_id,
                thread_id: extract_str(&params, &["threadId", "sessionId"]).map(ToOwned::to_owned),
                item_id: extract_str(&params, &["itemId"]).map(ToOwned::to_owned),
                answer,
                option_id,
                expected_revision: params.get("expectedRevision").and_then(|v| v.as_u64()),
            };
            let res = manager.respond_question(parsed)?;
            Ok(serde_json::to_value(res)?)
        })(),
        "chat.currentRequests" => (|| {
            let thread_id = extract_str(&params, &["threadId", "sessionId"]);
            let requests = manager.list_pending_requests(thread_id)?;
            Ok(serde_json::json!({ "requests": requests }))
        })(),
        "chat.conversationOutline" => (|| {
            let thread_id = extract_str(&params, &["threadId", "sessionId"]);
            let messages: Vec<OutlineMessageInput> = match params.get("messages") {
                Some(v) if v.is_array() => serde_json::from_value(v.clone())?,
                _ => Vec::new(),
            };
            let res = manager.conversation_outline(thread_id, &messages)?;
            Ok(serde_json::to_value(res)?)
        })(),
        "chat.discoverModels" => (|| {
            let provider = extract_str(&params, &["provider", "agent"]);
            let res = manager.discover_models(provider);
            Ok(serde_json::to_value(res)?)
        })(),
        _ => return None,
    };

    Some(result.map_err(|e| e.to_string()))
}

struct ResolvedAttachment {
    attachment_id: String,
    abs_path: PathBuf,
    name: String,
    mime_type: Option<String>,
}

fn extract_str<'a>(val: &'a serde_json::Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(s) = val.get(*key).and_then(|v| v.as_str()) {
            let t = s.trim();
            if !t.is_empty() {
                return Some(t);
            }
        }
    }
    None
}

fn validate_identifier<'a>(raw: &'a str, label: &str) -> Result<&'a str, ChatAdvancedError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 512 || trimmed.contains('\0') {
        return Err(ChatAdvancedError::InvalidArg(format!("invalid {label}")));
    }
    Ok(trimmed)
}

fn validate_uuid(raw: &str, label: &str) -> Result<String, ChatAdvancedError> {
    let trimmed = raw.trim();
    let parsed = Uuid::parse_str(trimmed)
        .map_err(|_| ChatAdvancedError::InvalidArg(format!("{label} must be a valid UUID")))?;
    Ok(parsed.to_string())
}

fn normalize_approval_decision(raw: &str) -> Result<String, ChatAdvancedError> {
    let normalized = raw.trim().to_ascii_lowercase();
    if normalized.is_empty() || normalized.len() > 128 {
        return Err(ChatAdvancedError::InvalidArg(
            "approval decision cannot be empty".to_owned(),
        ));
    }
    Ok(match normalized.as_str() {
        "allow" | "approve" | "approved" | "accept" | "yes" | "allow_once" | "allow-once" => {
            "allow".to_owned()
        }
        "allow_always" | "allow-always" | "always" | "always_allow" => "allow_always".to_owned(),
        "deny" | "decline" | "declined" | "reject" | "rejected" | "no" => "deny".to_owned(),
        other => other.to_owned(),
    })
}

fn estimate_tokens(text: &str) -> u64 {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return 0;
    }
    u64::try_from(trimmed.len().div_ceil(4)).unwrap_or(1).max(1)
}

fn summarize_line(text: &str, max_chars: usize) -> String {
    let first_non_empty = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    let collapsed = first_non_empty
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut chars = collapsed.chars();
    let truncated: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{truncated}...")
    } else {
        truncated
    }
}

fn extract_markdown_headings(content: &str) -> Vec<(u8, String)> {
    let mut out = Vec::new();
    let mut in_code_fence = false;
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") {
            in_code_fence = !in_code_fence;
            continue;
        }
        if in_code_fence {
            continue;
        }
        let hashes = trimmed.bytes().take_while(|&b| b == b'#').count();
        if (1..=4).contains(&hashes) {
            let rest = &trimmed[hashes..];
            if rest.starts_with(' ') || rest.starts_with('\t') {
                let title = summarize_line(rest, 96);
                if !title.is_empty() {
                    out.push((u8::try_from(hashes).unwrap_or(1), title));
                }
            }
        }
    }
    out
}

fn build_compacted_summary(
    older: &[CompactMessageInput],
    recent: &[CompactMessageInput],
    instructions: Option<&str>,
) -> String {
    let mut sections = Vec::new();
    sections.push("[Compacted Conversation Summary]".to_owned());

    if let Some(inst) = instructions.map(str::trim).filter(|s| !s.is_empty()) {
        sections.push(format!("Focus: {}", summarize_line(inst, 160)));
    }

    let mut user_goals = Vec::new();
    let mut assistant_outcomes = Vec::new();
    let mut tools_seen = HashSet::new();
    let mut tools_ordered = Vec::new();

    for msg in older {
        let role = msg.role.trim().to_ascii_lowercase();
        if let Some(ref tool) = msg.tool_name {
            let clean = tool.trim();
            if !clean.is_empty() && tools_seen.insert(clean.to_owned()) {
                tools_ordered.push(clean.to_owned());
            }
        }
        let snippet = summarize_line(&msg.content, 120);
        if snippet.is_empty() {
            continue;
        }
        if role == "user" && user_goals.len() < 6 {
            user_goals.push(format!("- {snippet}"));
        } else if role == "assistant" && assistant_outcomes.len() < 6 {
            assistant_outcomes.push(format!("- {snippet}"));
        }
    }

    if !user_goals.is_empty() {
        sections.push(format!("User requests:\n{}", user_goals.join("\n")));
    }
    if !assistant_outcomes.is_empty() {
        sections.push(format!("Key outcomes:\n{}", assistant_outcomes.join("\n")));
    }
    if !tools_ordered.is_empty() {
        sections.push(format!("Tools used: {}", tools_ordered.join(", ")));
    }
    if older.is_empty() && recent.is_empty() {
        sections.push("No prior messages to compact.".to_owned());
    } else if older.is_empty() {
        sections.push(format!(
            "Retained all {} recent message(s) verbatim.",
            recent.len()
        ));
    } else {
        sections.push(format!(
            "Compacted {} earlier message(s); retained {} recent message(s).",
            older.len(),
            recent.len()
        ));
    }

    sections.join("\n\n")
}

/// Sanitizes an attachment filename so it cannot traverse directories or use reserved OS names.
pub fn sanitize_attachment_name(name: &str) -> String {
    let leaf = name
        .split(['/', '\\'])
        .rfind(|part| !part.is_empty())
        .unwrap_or("");
    let cleaned: String = leaf
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') {
                '_'
            } else {
                c
            }
        })
        .collect();
    let mut visible = cleaned
        .trim()
        .trim_start_matches('.')
        .trim_end_matches(['.', ' '])
        .to_owned();
    if visible.is_empty() {
        return "attachment".to_owned();
    }

    let stem_upper = visible.split('.').next().unwrap_or("").to_ascii_uppercase();
    if is_windows_reserved_name(&stem_upper) {
        visible.insert(0, '_');
    }

    if visible.len() <= MAX_ATTACHMENT_NAME_BYTES {
        return visible;
    }

    let ext = match visible.rfind('.') {
        Some(idx) if idx > 0 && visible.len() - idx <= 16 => &visible[idx..],
        _ => "",
    };
    let stem = &visible[..visible.len() - ext.len()];
    let max_stem = MAX_ATTACHMENT_NAME_BYTES.saturating_sub(ext.len());
    let mut kept = String::new();
    for ch in stem.chars() {
        if kept.len() + ch.len_utf8() > max_stem {
            break;
        }
        kept.push(ch);
    }
    kept.push_str(ext);
    let final_name = kept.trim_end_matches(['.', ' ']).to_owned();
    if final_name.is_empty() {
        "attachment".to_owned()
    } else {
        final_name
    }
}

fn is_windows_reserved_name(upper: &str) -> bool {
    matches!(
        upper,
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn detect_mime_type(name: &str, head: &[u8]) -> String {
    if head.starts_with(b"\x89PNG\r\n\x1a\n") {
        return "image/png".to_owned();
    }
    if head.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return "image/jpeg".to_owned();
    }
    if head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a") {
        return "image/gif".to_owned();
    }
    if head.len() >= 12 && &head[0..4] == b"RIFF" && &head[8..12] == b"WEBP" {
        return "image/webp".to_owned();
    }
    if head.starts_with(b"%PDF-") {
        return "application/pdf".to_owned();
    }

    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    match ext.as_deref() {
        Some("png") => "image/png".to_owned(),
        Some("jpg" | "jpeg") => "image/jpeg".to_owned(),
        Some("gif") => "image/gif".to_owned(),
        Some("webp") => "image/webp".to_owned(),
        Some("svg") => "image/svg+xml".to_owned(),
        Some("bmp") => "image/bmp".to_owned(),
        Some("pdf") => "application/pdf".to_owned(),
        Some("json") => "application/json".to_owned(),
        Some("html" | "htm") => "text/html".to_owned(),
        Some("md" | "markdown") => "text/markdown".to_owned(),
        Some("css") => "text/css".to_owned(),
        Some("csv") => "text/csv".to_owned(),
        Some(
            "txt" | "log" | "rs" | "ts" | "tsx" | "js" | "jsx" | "py" | "go" | "java" | "toml"
            | "yaml" | "yml" | "xml" | "sh" | "sql",
        ) => "text/plain".to_owned(),
        _ if !head.is_empty() && !head.contains(&0) && std::str::from_utf8(head).is_ok() => {
            "text/plain".to_owned()
        }
        _ => "application/octet-stream".to_owned(),
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for b in digest {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
}

fn hash_and_sniff_file(path: &Path) -> Result<(String, Vec<u8>), ChatAdvancedError> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 8192];
    let mut head = Vec::with_capacity(64);
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        if head.len() < 64 {
            let take = (64 - head.len()).min(n);
            head.extend_from_slice(&buf[..take]);
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        hex.push_str(&format!("{b:02x}"));
    }
    Ok((hex, head))
}

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0];
        let b1 = if chunk.len() > 1 { chunk[1] } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] } else { 0 };
        let n = (u32::from(b0) << 16) | (u32::from(b1) << 8) | u32::from(b2);
        out.push(char::from(TABLE[((n >> 18) & 0x3F) as usize]));
        out.push(char::from(TABLE[((n >> 12) & 0x3F) as usize]));
        if chunk.len() > 1 {
            out.push(char::from(TABLE[((n >> 6) & 0x3F) as usize]));
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(char::from(TABLE[(n & 0x3F) as usize]));
        } else {
            out.push('=');
        }
    }
    out
}

fn decode_base64_char(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

fn decode_base64(input: &str) -> Result<Vec<u8>, ChatAdvancedError> {
    let cleaned: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if cleaned.is_empty() {
        return Ok(Vec::new());
    }
    if !cleaned.len().is_multiple_of(4) {
        return Err(ChatAdvancedError::InvalidArg(
            "invalid base64 length".to_owned(),
        ));
    }
    let mut out = Vec::with_capacity((cleaned.len() / 4) * 3);
    let total_chunks = cleaned.len() / 4;
    for (idx, chunk) in cleaned.as_chunks::<4>().0.iter().enumerate() {
        let is_last = idx + 1 == total_chunks;
        let v0 = decode_base64_char(chunk[0])
            .ok_or_else(|| ChatAdvancedError::InvalidArg("invalid base64 byte".to_owned()))?;
        let v1 = decode_base64_char(chunk[1])
            .ok_or_else(|| ChatAdvancedError::InvalidArg("invalid base64 byte".to_owned()))?;

        if chunk[2] == b'=' {
            if !is_last || chunk[3] != b'=' {
                return Err(ChatAdvancedError::InvalidArg(
                    "invalid base64 padding".to_owned(),
                ));
            }
            out.push((v0 << 2) | (v1 >> 4));
        } else if chunk[3] == b'=' {
            if !is_last {
                return Err(ChatAdvancedError::InvalidArg(
                    "invalid base64 padding".to_owned(),
                ));
            }
            let v2 = decode_base64_char(chunk[2])
                .ok_or_else(|| ChatAdvancedError::InvalidArg("invalid base64 byte".to_owned()))?;
            out.push((v0 << 2) | (v1 >> 4));
            out.push((v1 << 4) | (v2 >> 2));
        } else {
            let v2 = decode_base64_char(chunk[2])
                .ok_or_else(|| ChatAdvancedError::InvalidArg("invalid base64 byte".to_owned()))?;
            let v3 = decode_base64_char(chunk[3])
                .ok_or_else(|| ChatAdvancedError::InvalidArg("invalid base64 byte".to_owned()))?;
            out.push((v0 << 2) | (v1 >> 4));
            out.push((v1 << 4) | (v2 >> 2));
            out.push((v2 << 6) | v3);
        }
    }
    Ok(out)
}

fn open_owner_only_rw(path: &Path, create_truncate: bool) -> Result<File, std::io::Error> {
    let mut opts = OpenOptions::new();
    opts.read(true).write(true);
    if create_truncate {
        opts.create(true).truncate(true);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

#[cfg(unix)]
fn set_file_owner_only(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn set_file_owner_only(_path: &Path) {}

#[cfg(unix)]
fn set_dir_owner_only(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
}

#[cfg(not(unix))]
fn set_dir_owner_only(_path: &Path) {}

fn u64_to_i64(val: u64) -> i64 {
    i64::try_from(val).unwrap_or(i64::MAX)
}

fn usize_to_i64(val: usize) -> i64 {
    i64::try_from(val).unwrap_or(i64::MAX)
}

fn row_to_thread_meta(row: &rusqlite::Row<'_>) -> rusqlite::Result<ThreadMetadataRecord> {
    Ok(ThreadMetadataRecord {
        thread_id: row.get(0)?,
        title: row.get(1)?,
        title_source: row.get(2)?,
        state: row.get(3)?,
        compaction_epoch: u64::try_from(row.get::<_, i64>(4)?).unwrap_or(1),
        closed_at_ms: row
            .get::<_, Option<i64>>(5)?
            .and_then(|v| u64::try_from(v).ok()),
        deleted_at_ms: row
            .get::<_, Option<i64>>(6)?
            .and_then(|v| u64::try_from(v).ok()),
        updated_at_ms: u64::try_from(row.get::<_, i64>(7)?).unwrap_or(0),
    })
}

fn row_to_pending_request(row: &rusqlite::Row<'_>) -> rusqlite::Result<PendingChatRequest> {
    let options_raw: String = row.get(7)?;
    let options: Vec<serde_json::Value> = serde_json::from_str(&options_raw).unwrap_or_default();
    let answer_raw: Option<String> = row.get(11)?;
    let answer = answer_raw.and_then(|raw| serde_json::from_str(&raw).ok());
    Ok(PendingChatRequest {
        request_id: row.get(0)?,
        thread_id: row.get(1)?,
        kind: row.get(2)?,
        item_id: row.get(3)?,
        revision: u64::try_from(row.get::<_, i64>(4)?).unwrap_or(1),
        tool_name: row.get(5)?,
        prompt: row.get(6)?,
        options,
        status: row.get(8)?,
        decision: row.get(9)?,
        option_id: row.get(10)?,
        answer,
        feedback: row.get(12)?,
        created_at_ms: u64::try_from(row.get::<_, i64>(13)?).unwrap_or(0),
        resolved_at_ms: row
            .get::<_, Option<i64>>(14)?
            .and_then(|v| u64::try_from(v).ok()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_manager() -> Result<(PathBuf, ChatAdvancedManager), ChatAdvancedError> {
        let dir = std::env::temp_dir().join(format!("harpia-chat-adv-{}", Uuid::new_v4()));
        let mgr = ChatAdvancedManager::new(&dir)?;
        Ok((dir, mgr))
    }

    #[test]
    fn compacts_thread_persists_epoch_and_reports_token_savings() -> Result<(), ChatAdvancedError> {
        let (dir, mgr) = temp_manager()?;
        let messages = vec![
            CompactMessageInput {
                id: Some("m1".to_owned()),
                role: "user".to_owned(),
                content: "Refactor the authentication middleware to enforce strict tenant checks across every API endpoint and add regression tests for cross-tenant token reuse.".to_owned(),
                tool_name: None,
                timestamp: Some(1_000),
            },
            CompactMessageInput {
                id: Some("m2".to_owned()),
                role: "assistant".to_owned(),
                content: "Audited all route handlers, introduced TenantScopeGuard on every controller, and verified failing negative controls for forged tenant claims. ".repeat(8),
                tool_name: Some("edit_file".to_owned()),
                timestamp: Some(2_000),
            },
            CompactMessageInput {
                id: Some("m3".to_owned()),
                role: "user".to_owned(),
                content: "Now run the integration suite.".to_owned(),
                tool_name: None,
                timestamp: Some(3_000),
            },
            CompactMessageInput {
                id: Some("m4".to_owned()),
                role: "assistant".to_owned(),
                content: "All 42 tests passed.".to_owned(),
                tool_name: Some("run_command".to_owned()),
                timestamp: Some(4_000),
            },
        ];

        let compacted =
            mgr.compact_thread("thread-1", &messages, Some("Keep security decisions"))?;
        assert_eq!(compacted.thread_id, "thread-1");
        assert_eq!(compacted.epoch, 2);
        assert_eq!(compacted.original_message_count, 4);
        assert_eq!(compacted.compacted_message_count, 3);
        assert!(
            compacted
                .summary_message
                .contains("Keep security decisions")
        );
        assert!(compacted.tokens_saved > 0);

        let second = mgr.compact_thread("thread-1", &messages, None)?;
        assert_eq!(second.epoch, 3);
        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn renames_closes_and_deletes_thread_cleaning_up_attachments_and_requests()
    -> Result<(), ChatAdvancedError> {
        let (dir, mgr) = temp_manager()?;

        let meta = mgr.rename_thread("t-life", "  Auth Migration Plan  ", Some("user"))?;
        assert_eq!(meta.title.as_deref(), Some("Auth Migration Plan"));
        assert_eq!(meta.title_source.as_deref(), Some("user"));
        assert_eq!(meta.state, "active");

        let staged = mgr.attachment_save_temp(AttachmentSaveTempParams {
            session_id: Some("t-life".to_owned()),
            name: "notes.txt".to_owned(),
            content_base64: encode_base64(b"hello lifecycle"),
            mime_type: Some("text/plain".to_owned()),
        })?;
        let staged_path = PathBuf::from(&staged.path);

        let _req = mgr.create_pending_request(CreatePendingRequestParams {
            request_id: None,
            thread_id: "t-life".to_owned(),
            kind: "approval".to_owned(),
            item_id: Some("item-1".to_owned()),
            tool_name: Some("bash".to_owned()),
            prompt: "Run migration?".to_owned(),
            options: vec![],
        })?;

        let closed = mgr.close_thread("t-life")?;
        assert_eq!(closed.state, "closed");

        let deleted = mgr.delete_thread("t-life")?;
        assert_eq!(deleted.state, "deleted");
        assert_eq!(deleted.removed_attachments, 1);
        assert_eq!(deleted.cleared_requests, 1);
        assert!(!staged_path.exists());

        let pending = mgr.list_pending_requests(Some("t-life"))?;
        assert!(pending.is_empty());

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn staged_chunked_upload_read_paged_chunks_and_enforces_security_bounds()
    -> Result<(), ChatAdvancedError> {
        let (dir, mgr) = temp_manager()?;
        let payload = b"line one\nline two\nline three\n";

        let start_res = mgr.attachment_upload_start(AttachmentUploadStartParams {
            session_id: Some("sess-a".to_owned()),
            item: None,
            name: "../../etc/CON.txt".to_owned(),
            byte_length: u64::try_from(payload.len()).unwrap_or(0),
            mime_type: None,
        })?;
        assert_eq!(start_res.name, "_CON.txt");

        let mid = 10usize;
        let _a1 = mgr.attachment_upload_append(AttachmentUploadAppendParams {
            upload_id: start_res.upload_id.clone(),
            offset: 0,
            content_base64: encode_base64(&payload[..mid]),
        })?;

        let _a2 = mgr.attachment_upload_append(AttachmentUploadAppendParams {
            upload_id: start_res.upload_id.clone(),
            offset: u64::try_from(mid).unwrap_or(0),
            content_base64: encode_base64(&payload[mid..]),
        })?;

        let rec = mgr.attachment_upload_commit(&start_res.upload_id)?;
        assert_eq!(rec.byte_length, u64::try_from(payload.len()).unwrap_or(0));
        assert_eq!(rec.mime_type, "text/plain");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let perm = fs::metadata(&rec.path)?.permissions().mode() & 0o777;
            assert_eq!(perm, 0o600);
        }

        let full = mgr.attachment_read(&rec.path)?;
        assert_eq!(full.content, "line one\nline two\nline three\n");
        assert!(full.is_text);
        assert_eq!(full.sha256, rec.sha256);

        let c1 = mgr.attachment_read_text_chunk(AttachmentReadTextChunkParams {
            attachment_id: None,
            path: Some(rec.path.clone()),
            offset: 0,
            length: Some(9),
            expected_snapshot: Some(rec.sha256.clone()),
        })?;
        assert_eq!(c1.content, "line one\n");
        assert!(!c1.eof);
        assert_eq!(c1.bytes_read, 9);

        let bad_snap = mgr.attachment_read_text_chunk(AttachmentReadTextChunkParams {
            attachment_id: Some(rec.attachment_id.clone()),
            path: None,
            offset: 0,
            length: Some(4),
            expected_snapshot: Some("0".repeat(64)),
        });
        assert!(matches!(bad_snap, Err(ChatAdvancedError::Conflict(_))));

        // Reject path traversal outside attachment store
        let escape = mgr.attachment_read("../chat_advanced.sqlite");
        assert!(matches!(escape, Err(ChatAdvancedError::PathEscape(_))));

        // Reject oversized upload start (> 25 MiB)
        let too_big = mgr.attachment_upload_start(AttachmentUploadStartParams {
            session_id: None,
            item: None,
            name: "huge.bin".to_owned(),
            byte_length: u64::try_from(MAX_ATTACHMENT_BYTES + 1).unwrap_or(u64::MAX),
            mime_type: None,
        });
        assert!(matches!(
            too_big,
            Err(ChatAdvancedError::SizeLimitExceeded(_))
        ));

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn resolves_approvals_and_questions_with_revision_cas() -> Result<(), ChatAdvancedError> {
        let (dir, mgr) = temp_manager()?;
        let _created = mgr.create_pending_request(CreatePendingRequestParams {
            request_id: Some("req-approve-1".to_owned()),
            thread_id: "t-req".to_owned(),
            kind: "approval".to_owned(),
            item_id: Some("item-approve-1".to_owned()),
            tool_name: Some("write_file".to_owned()),
            prompt: "Allow editing config?".to_owned(),
            options: vec![serde_json::json!({"id": "allow", "label": "Allow"})],
        })?;

        let stale = mgr.respond_approval(RespondApprovalParams {
            request_id: "req-approve-1".to_owned(),
            thread_id: Some("t-req".to_owned()),
            item_id: None,
            decision: "allow".to_owned(),
            option_id: Some("allow".to_owned()),
            feedback: None,
            expected_revision: Some(99),
        });
        assert!(matches!(stale, Err(ChatAdvancedError::Conflict(_))));

        let resolved = mgr.respond_approval(RespondApprovalParams {
            request_id: "req-approve-1".to_owned(),
            thread_id: Some("t-req".to_owned()),
            item_id: None,
            decision: "allow".to_owned(),
            option_id: Some("allow".to_owned()),
            feedback: Some("approved for test".to_owned()),
            expected_revision: Some(1),
        })?;
        assert_eq!(resolved.revision, 2);
        assert_eq!(resolved.decision.as_deref(), Some("allow"));

        let q_res = mgr.respond_question(RespondQuestionParams {
            request_id: "req-q-1".to_owned(),
            thread_id: Some("t-req".to_owned()),
            item_id: Some("item-q-1".to_owned()),
            answer: serde_json::json!([{ "questionId": "q1", "optionIds": ["opt-a"] }]),
            option_id: None,
            expected_revision: None,
        })?;
        assert_eq!(q_res.status, "resolved");

        let pending = mgr.list_pending_requests(Some("t-req"))?;
        assert!(pending.is_empty());

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn builds_conversation_outline_discovers_models_and_dispatches_rpcs()
    -> Result<(), ChatAdvancedError> {
        let (dir, mgr) = temp_manager()?;
        let outline_res = dispatch_chat_advanced_rpc(
            &mgr,
            "chat.conversationOutline",
            serde_json::json!({
                "threadId": "t-out",
                "messages": [
                    { "itemId": "u1", "sequence": 1, "role": "user", "content": "Design the storage layer" },
                    { "itemId": "a1", "sequence": 2, "role": "assistant", "content": "# Architecture\nDetails\n## SQLite Schema\n```md\n# Ignored Inside Fence\n```" },
                    { "itemId": "t1", "sequence": 3, "role": "tool", "kind": "tool-call", "toolName": "write_file", "content": "" }
                ]
            }),
        );
        assert!(outline_res.is_some());
        if let Some(Ok(val)) = outline_res {
            assert_eq!(val["turnCount"], 1);
            assert_eq!(val["headings"].as_array().map(Vec::len), Some(2));
            assert_eq!(val["items"].as_array().map(Vec::len), Some(4));
        }

        let models_res = dispatch_chat_advanced_rpc(
            &mgr,
            "chat.discoverModels",
            serde_json::json!({ "provider": "claude" }),
        );
        assert!(models_res.is_some());
        if let Some(Ok(val)) = models_res {
            assert_eq!(val["provider"], "claude");
            assert_eq!(val["defaultModel"], "claude-sonnet-4-5");
            assert!(val["providers"].as_array().is_some_and(|a| a.len() >= 5));
        }

        assert!(
            dispatch_chat_advanced_rpc(&mgr, "chat.unknownMethod", serde_json::json!({})).is_none()
        );
        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }
}
