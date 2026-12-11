use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use harpia_protocol::{
    AccountSwitchParams, AccountSwitchResult, AddAccountParams, AgentAccountRecord, ArtifactKind,
    ArtifactRecord, ChatMessageRecord, ChatQueueItem, ChatRole, ChatSearchParams,
    ChatSessionRecord, ChatSessionStatus, CreateArtifactParams, CreateChatSessionParams,
    EnqueueChatMessageParams, ForkCapability, ForkChatMode, ForkChatParams, ListAccountsParams,
    ListArtifactsParams, ListChatSessionsParams, PauseAccountParams, ReorderAccountsParams,
    RewindCheckpointRecord, SendChatMessageParams, UpdateArtifactParams,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use thiserror::Error;
use uuid::Uuid;

use crate::agents_catalog::find_agent_definition;
use crate::fs_guard::{resolve_authorized_path, validate_unc_host};
use crate::git::GitEngine;
use crate::storage::{SecondarySqliteError, open_secondary_sqlite_checked};
use crate::workspaces::SafetyHoldProvider;

pub const DEFAULT_ACCOUNT_COOLDOWN_MS: u64 = 5 * 60 * 60 * 1000;
const AGENT_JOURNAL_SCHEMA_VERSION: i32 = 1;
const MAX_ARTIFACT_BYTES: usize = 2 * 1024 * 1024;
const MAX_CHECKPOINT_DIFF_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Error)]
pub enum AgentStoreError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("lock poisoned")]
    LockPoisoned,
    #[error("invalid argument: {0}")]
    InvalidArg(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("concurrent edit conflict: expected sha256 {expected}, actual {actual}")]
    CasConflict { expected: String, actual: String },
    #[error("git checkpoint error: {0}")]
    Git(String),
    #[error("unsupported future agent journal schema version {0}")]
    FutureSchemaVersion(i32),
    #[error("agent journal integrity check failed: {0}")]
    CorruptDatabase(String),
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn u64_to_i64(val: u64) -> i64 {
    i64::try_from(val).unwrap_or(i64::MAX)
}

fn hex_sha256(bytes: &[u8]) -> String {
    crate::policy::hex_sha256(bytes)
}

fn status_to_str(s: ChatSessionStatus) -> &'static str {
    match s {
        ChatSessionStatus::Idle => "idle",
        ChatSessionStatus::Streaming => "streaming",
        ChatSessionStatus::WaitingApproval => "waiting-approval",
        ChatSessionStatus::Sleeping => "sleeping",
        ChatSessionStatus::Archived => "archived",
    }
}

fn str_to_status(s: &str) -> ChatSessionStatus {
    match s {
        "streaming" => ChatSessionStatus::Streaming,
        "waiting-approval" => ChatSessionStatus::WaitingApproval,
        "sleeping" => ChatSessionStatus::Sleeping,
        "archived" => ChatSessionStatus::Archived,
        _ => ChatSessionStatus::Idle,
    }
}

fn role_to_str(r: ChatRole) -> &'static str {
    match r {
        ChatRole::User => "user",
        ChatRole::Assistant => "assistant",
        ChatRole::System => "system",
        ChatRole::Tool => "tool",
    }
}

fn str_to_role(s: &str) -> ChatRole {
    match s {
        "assistant" => ChatRole::Assistant,
        "system" => ChatRole::System,
        "tool" => ChatRole::Tool,
        _ => ChatRole::User,
    }
}

fn artifact_kind_to_str(k: ArtifactKind) -> &'static str {
    match k {
        ArtifactKind::Html => "html",
        ArtifactKind::Markdown => "markdown",
    }
}

fn str_to_artifact_kind(s: &str) -> ArtifactKind {
    match s {
        "html" => ArtifactKind::Html,
        _ => ArtifactKind::Markdown,
    }
}

#[cfg(unix)]
fn set_dir_owner_only(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
}

#[cfg(not(unix))]
fn set_dir_owner_only(_path: &Path) {}

/// Durable SQLite WAL store for Multi-Account isolation, Native Chat Session Journal,
/// Git Rewind Checkpoints, and Artifacts.
pub struct AgentJournalStore {
    instance_dir: PathBuf,
    conn: Mutex<Connection>,
}

impl AgentJournalStore {
    pub fn open(instance_dir: &Path) -> Result<Self, AgentStoreError> {
        fs::create_dir_all(instance_dir)?;
        let db_path = instance_dir.join("agents-journal.db");
        let max_version = u32::try_from(AGENT_JOURNAL_SCHEMA_VERSION).unwrap_or(1);
        let (mut conn, uv) =
            open_secondary_sqlite_checked(&db_path, max_version).map_err(|err| match err {
                SecondarySqliteError::FutureSchema(v) => {
                    AgentStoreError::FutureSchemaVersion(i32::try_from(v).unwrap_or(i32::MAX))
                }
                SecondarySqliteError::Sqlite(e) => AgentStoreError::Sqlite(e),
            })?;
        let version = i32::try_from(uv).unwrap_or(i32::MAX);

        if version < AGENT_JOURNAL_SCHEMA_VERSION {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            init_schema(&tx)?;
            tx.pragma_update(None, "user_version", AGENT_JOURNAL_SCHEMA_VERSION)?;
            tx.commit()?;
        }

        Ok(Self {
            instance_dir: instance_dir.to_path_buf(),
            conn: Mutex::new(conn),
        })
    }

    fn lock_conn(&self) -> Result<std::sync::MutexGuard<'_, Connection>, AgentStoreError> {
        self.conn.lock().map_err(|_| AgentStoreError::LockPoisoned)
    }

    // ─── Multi-Account Management & Auto-Switching ─────────────────────────

    pub fn add_account(
        &self,
        params: AddAccountParams,
    ) -> Result<AgentAccountRecord, AgentStoreError> {
        let provider = params.provider.trim().to_ascii_lowercase();
        let label = params.label.trim().to_owned();
        if provider.is_empty() || label.is_empty() {
            return Err(AgentStoreError::InvalidArg(
                "provider and label are required".to_owned(),
            ));
        }
        let def = find_agent_definition(&provider)
            .map_err(|e| AgentStoreError::InvalidArg(e.to_string()))?;
        if !def.capabilities.supports_multi_account || def.account_home_env_var.is_none() {
            return Err(AgentStoreError::InvalidArg(format!(
                "provider '{provider}' does not support isolated multi-account homes"
            )));
        }

        let id = format!("acct-{}", Uuid::new_v4().simple());
        let is_system_default = params.is_system_default.unwrap_or(false);
        let provider_homes_root = self.instance_dir.join("account-homes").join(&def.id);
        fs::create_dir_all(&provider_homes_root)?;
        set_dir_owner_only(&provider_homes_root);

        let home_dir = match params
            .home_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(explicit) => {
                if explicit.chars().any(char::is_control) {
                    return Err(AgentStoreError::InvalidArg(
                        "home_dir cannot contain control characters".to_owned(),
                    ));
                }
                validate_unc_host(explicit, &[])
                    .map_err(|e| AgentStoreError::InvalidArg(format!("invalid home_dir: {e}")))?;
                let p = PathBuf::from(explicit);
                if is_system_default {
                    if !p.is_absolute() || !p.is_dir() {
                        return Err(AgentStoreError::InvalidArg(
                            "system-default home_dir must be an existing absolute directory"
                                .to_owned(),
                        ));
                    }
                    fs::canonicalize(&p)?.display().to_string()
                } else {
                    let authorized =
                        resolve_authorized_path(std::slice::from_ref(&provider_homes_root), &p)
                            .map_err(|e| {
                                AgentStoreError::InvalidArg(format!(
                                    "isolated home_dir must stay under account-homes/{}: {e}",
                                    def.id
                                ))
                            })?;
                    fs::create_dir_all(&authorized)?;
                    set_dir_owner_only(&authorized);
                    authorized.display().to_string()
                }
            }
            None => {
                let isolated = provider_homes_root.join(&id);
                fs::create_dir_all(&isolated)?;
                set_dir_owner_only(&isolated);
                isolated.display().to_string()
            }
        };
        let now = now_ms();

        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let max_priority: i32 = tx.query_row(
            "SELECT COALESCE(MAX(priority), -1) FROM agent_accounts WHERE provider = ?1",
            params![&def.id],
            |r| r.get(0),
        )?;
        let priority = max_priority.saturating_add(1);

        tx.execute(
            "INSERT INTO agent_accounts
             (id, provider, label, home_dir, priority, paused, is_system_default, cooldown_until_ms, created_at_ms, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, NULL, ?7, ?7)",
            params![
                &id,
                &def.id,
                &label,
                &home_dir,
                priority,
                i64::from(is_system_default),
                u64_to_i64(now),
            ],
        )?;
        tx.commit()?;

        Ok(AgentAccountRecord {
            id,
            provider: def.id,
            label,
            home_dir,
            priority,
            paused: false,
            is_system_default,
            cooldown_until_ms: None,
            created_at_ms: now,
            updated_at_ms: now,
        })
    }

    pub fn list_accounts(
        &self,
        params: ListAccountsParams,
    ) -> Result<Vec<AgentAccountRecord>, AgentStoreError> {
        let conn = self.lock_conn()?;
        let mut out = Vec::new();
        if let Some(prov) = params
            .provider
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let mut stmt = conn.prepare(
                "SELECT id, provider, label, home_dir, priority, paused, is_system_default, cooldown_until_ms, created_at_ms, updated_at_ms
                 FROM agent_accounts WHERE provider = ?1 ORDER BY priority ASC, created_at_ms ASC",
            )?;
            let rows = stmt.query_map(params![prov.to_ascii_lowercase()], row_to_account)?;
            for row in rows {
                out.push(row?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT id, provider, label, home_dir, priority, paused, is_system_default, cooldown_until_ms, created_at_ms, updated_at_ms
                 FROM agent_accounts ORDER BY provider ASC, priority ASC, created_at_ms ASC",
            )?;
            let rows = stmt.query_map([], row_to_account)?;
            for row in rows {
                out.push(row?);
            }
        }
        Ok(out)
    }

    pub fn get_account(&self, id: &str) -> Result<Option<AgentAccountRecord>, AgentStoreError> {
        let conn = self.lock_conn()?;
        conn.query_row(
            "SELECT id, provider, label, home_dir, priority, paused, is_system_default, cooldown_until_ms, created_at_ms, updated_at_ms
             FROM agent_accounts WHERE id = ?1",
            params![id],
            row_to_account,
        )
        .optional()
        .map_err(AgentStoreError::from)
    }

    pub fn pause_account(
        &self,
        params: PauseAccountParams,
    ) -> Result<AgentAccountRecord, AgentStoreError> {
        let now = now_ms();
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let rec = tx
            .query_row(
                "UPDATE agent_accounts SET paused = ?1, updated_at_ms = ?2 WHERE id = ?3
                 RETURNING id, provider, label, home_dir, priority, paused, is_system_default, cooldown_until_ms, created_at_ms, updated_at_ms",
                params![i64::from(params.paused), u64_to_i64(now), &params.id],
                row_to_account,
            )
            .optional()?
            .ok_or_else(|| AgentStoreError::NotFound(format!("account {}", params.id)))?;
        tx.commit()?;
        Ok(rec)
    }

    pub fn reorder_accounts(
        &self,
        params: ReorderAccountsParams,
    ) -> Result<Vec<AgentAccountRecord>, AgentStoreError> {
        let provider = params.provider.trim().to_ascii_lowercase();
        let now = now_ms();
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let existing_ids: Vec<String> = {
            let mut stmt = tx.prepare(
                "SELECT id FROM agent_accounts WHERE provider = ?1 ORDER BY priority ASC, created_at_ms ASC",
            )?;
            let mut ids = Vec::new();
            for r in stmt.query_map(params![&provider], |r| r.get::<_, String>(0))? {
                ids.push(r?);
            }
            ids
        };
        let existing_set: HashSet<&str> = existing_ids.iter().map(String::as_str).collect();
        let mut final_order: Vec<String> = Vec::with_capacity(existing_ids.len());
        let mut seen: HashSet<String> = HashSet::new();
        for id in &params.ordered_ids {
            if existing_set.contains(id.as_str()) && seen.insert(id.clone()) {
                final_order.push(id.clone());
            }
        }
        for id in existing_ids {
            if seen.insert(id.clone()) {
                final_order.push(id);
            }
        }

        for (idx, id) in final_order.iter().enumerate() {
            let prio = i32::try_from(idx).unwrap_or(i32::MAX);
            tx.execute(
                "UPDATE agent_accounts SET priority = ?1, updated_at_ms = ?2 WHERE id = ?3 AND provider = ?4",
                params![prio, u64_to_i64(now), id, &provider],
            )?;
        }
        tx.commit()?;
        drop(conn);
        self.list_accounts(ListAccountsParams {
            provider: Some(provider),
        })
    }

    pub fn remove_account(&self, id: &str) -> Result<bool, AgentStoreError> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "UPDATE chat_sessions SET account_id = NULL WHERE account_id = ?1",
            params![id],
        )?;
        let changed = tx.execute("DELETE FROM agent_accounts WHERE id = ?1", params![id])?;
        tx.commit()?;
        Ok(changed > 0)
    }

    /// Atomic automatic account switching after a usage-limit cut:
    /// - Validates `current_account_id` belongs to `provider`
    /// - Idempotent per `cut_id` (prevents duplicate switch loops)
    /// - Places `current_account_id` on cooldown
    /// - Walks accounts in priority order, skipping paused and cooling accounts
    pub fn switch_account_after_limit(
        &self,
        params: AccountSwitchParams,
    ) -> Result<AccountSwitchResult, AgentStoreError> {
        let provider = params.provider.trim().to_ascii_lowercase();
        let cut_id = params.cut_id.trim();
        if provider.is_empty() || cut_id.is_empty() {
            return Err(AgentStoreError::InvalidArg(
                "provider and cut_id are required".to_owned(),
            ));
        }
        let now = now_ms();
        let cooldown_until = now.saturating_add(
            params
                .cooldown_ms
                .unwrap_or(DEFAULT_ACCOUNT_COOLDOWN_MS)
                .clamp(1_000, 7 * 24 * 60 * 60 * 1000),
        );

        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let current_exists: Option<String> = tx
            .query_row(
                "SELECT id FROM agent_accounts WHERE id = ?1 AND provider = ?2",
                params![&params.current_account_id, &provider],
                |r| r.get(0),
            )
            .optional()?;
        if current_exists.is_none() {
            return Err(AgentStoreError::NotFound(format!(
                "account '{}' for provider '{provider}'",
                params.current_account_id
            )));
        }

        let already_handled: Option<String> = tx
            .query_row(
                "SELECT cut_id FROM account_switch_cuts WHERE cut_id = ?1",
                params![cut_id],
                |r| r.get(0),
            )
            .optional()?;
        if already_handled.is_some() {
            tx.commit()?;
            return Ok(AccountSwitchResult {
                switched: false,
                next_account: None,
                reason: "usage limit cut already handled".to_owned(),
            });
        }

        tx.execute(
            "UPDATE agent_accounts SET cooldown_until_ms = ?1, updated_at_ms = ?2
             WHERE id = ?3 AND provider = ?4",
            params![
                u64_to_i64(cooldown_until),
                u64_to_i64(now),
                &params.current_account_id,
                &provider
            ],
        )?;

        let mut candidates = Vec::new();
        {
            let mut stmt = tx.prepare(
                "SELECT id, provider, label, home_dir, priority, paused, is_system_default, cooldown_until_ms, created_at_ms, updated_at_ms
                 FROM agent_accounts WHERE provider = ?1 ORDER BY priority ASC, created_at_ms ASC",
            )?;
            let rows = stmt.query_map(params![&provider], row_to_account)?;
            for r in rows {
                candidates.push(r?);
            }
        }

        let start_idx = candidates
            .iter()
            .position(|a| a.id == params.current_account_id)
            .map(|i| i + 1)
            .unwrap_or(0);
        let ordered: Vec<AgentAccountRecord> = candidates
            .iter()
            .cycle()
            .skip(start_idx)
            .take(candidates.len())
            .cloned()
            .collect();

        let next = ordered.into_iter().find(|acct| {
            acct.id != params.current_account_id
                && !acct.paused
                && acct.cooldown_until_ms.is_none_or(|until| until <= now)
        });

        tx.execute(
            "INSERT INTO account_switch_cuts (cut_id, provider, from_account_id, to_account_id, handled_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                cut_id,
                &provider,
                &params.current_account_id,
                next.as_ref().map(|a| a.id.as_str()),
                u64_to_i64(now),
            ],
        )?;
        tx.commit()?;

        match next {
            Some(acct) => Ok(AccountSwitchResult {
                switched: true,
                reason: format!("switched to account '{}'", acct.label),
                next_account: Some(acct),
            }),
            None => Ok(AccountSwitchResult {
                switched: false,
                next_account: None,
                reason: "no eligible non-paused, non-cooling account available".to_owned(),
            }),
        }
    }

    // ─── Native Chat Session Journal ───────────────────────────────────────

    pub fn create_session(
        &self,
        params: CreateChatSessionParams,
    ) -> Result<ChatSessionRecord, AgentStoreError> {
        let ws_id = params.workspace_id.trim();
        let agent_id = params.agent_id.trim().to_ascii_lowercase();
        if ws_id.is_empty() || agent_id.is_empty() {
            return Err(AgentStoreError::InvalidArg(
                "workspace_id and agent_id are required".to_owned(),
            ));
        }
        let clean_account_id = params
            .account_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let id = format!("chat-{}", Uuid::new_v4().simple());
        let title = params
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("New Chat")
            .to_owned();
        let now = now_ms();
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(ref acct_id) = clean_account_id {
            let acct = tx
                .query_row(
                    "SELECT id, provider, label, home_dir, priority, paused, is_system_default, cooldown_until_ms, created_at_ms, updated_at_ms
                     FROM agent_accounts WHERE id = ?1",
                    params![acct_id],
                    row_to_account,
                )
                .optional()?
                .ok_or_else(|| AgentStoreError::NotFound(format!("account {acct_id}")))?;
            if acct.provider != agent_id {
                return Err(AgentStoreError::InvalidArg(format!(
                    "account '{acct_id}' belongs to provider '{}', not '{agent_id}'",
                    acct.provider
                )));
            }
        }
        tx.execute(
            "INSERT INTO chat_sessions
             (id, workspace_id, agent_id, account_id, title, status, runtime_fence, context_epoch, token_estimate, created_at_ms, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, 'idle', 1, 1, 0, ?6, ?6)",
            params![
                &id,
                ws_id,
                &agent_id,
                clean_account_id.as_deref(),
                &title,
                u64_to_i64(now),
            ],
        )?;
        tx.commit()?;
        Ok(ChatSessionRecord {
            id,
            workspace_id: ws_id.to_owned(),
            agent_id,
            account_id: clean_account_id,
            title,
            status: ChatSessionStatus::Idle,
            runtime_fence: 1,
            context_epoch: 1,
            token_estimate: 0,
            created_at_ms: now,
            updated_at_ms: now,
        })
    }

    pub fn ensure_session(
        &self,
        session_id: &str,
        workspace_id: &str,
        agent_id: &str,
        title: Option<&str>,
    ) -> Result<ChatSessionRecord, AgentStoreError> {
        let sid = session_id.trim();
        let ws_id = workspace_id.trim();
        let clean_agent = agent_id.trim().to_ascii_lowercase();
        if sid.is_empty() || ws_id.is_empty() || clean_agent.is_empty() {
            return Err(AgentStoreError::InvalidArg(
                "session_id, workspace_id, and agent_id are required".to_owned(),
            ));
        }
        let now = now_ms();
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(existing) = tx
            .query_row(
                "SELECT id, workspace_id, agent_id, account_id, title, status, runtime_fence, context_epoch, token_estimate, created_at_ms, updated_at_ms
                 FROM chat_sessions WHERE id = ?1",
                params![sid],
                row_to_session,
            )
            .optional()?
        {
            tx.commit()?;
            return Ok(existing);
        }
        let clean_title = title
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("New Chat")
            .to_owned();
        tx.execute(
            "INSERT INTO chat_sessions
             (id, workspace_id, agent_id, account_id, title, status, runtime_fence, context_epoch, token_estimate, created_at_ms, updated_at_ms)
             VALUES (?1, ?2, ?3, NULL, ?4, 'idle', 1, 1, 0, ?5, ?5)",
            params![sid, ws_id, &clean_agent, &clean_title, u64_to_i64(now)],
        )?;
        tx.commit()?;
        Ok(ChatSessionRecord {
            id: sid.to_owned(),
            workspace_id: ws_id.to_owned(),
            agent_id: clean_agent,
            account_id: None,
            title: clean_title,
            status: ChatSessionStatus::Idle,
            runtime_fence: 1,
            context_epoch: 1,
            token_estimate: 0,
            created_at_ms: now,
            updated_at_ms: now,
        })
    }

    pub fn get_session(
        &self,
        session_id: &str,
    ) -> Result<Option<ChatSessionRecord>, AgentStoreError> {
        let conn = self.lock_conn()?;
        conn.query_row(
            "SELECT id, workspace_id, agent_id, account_id, title, status, runtime_fence, context_epoch, token_estimate, created_at_ms, updated_at_ms
             FROM chat_sessions WHERE id = ?1",
            params![session_id],
            row_to_session,
        )
        .optional()
        .map_err(AgentStoreError::from)
    }

    pub fn list_sessions(
        &self,
        params: ListChatSessionsParams,
    ) -> Result<Vec<ChatSessionRecord>, AgentStoreError> {
        let include_archived = params.include_archived.unwrap_or(false);
        let conn = self.lock_conn()?;
        let mut out = Vec::new();
        match (
            params
                .workspace_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
            include_archived,
        ) {
            (Some(ws), true) => {
                let mut stmt = conn.prepare(
                    "SELECT id, workspace_id, agent_id, account_id, title, status, runtime_fence, context_epoch, token_estimate, created_at_ms, updated_at_ms
                     FROM chat_sessions WHERE workspace_id = ?1 ORDER BY updated_at_ms DESC",
                )?;
                for r in stmt.query_map(params![ws], row_to_session)? {
                    out.push(r?);
                }
            }
            (Some(ws), false) => {
                let mut stmt = conn.prepare(
                    "SELECT id, workspace_id, agent_id, account_id, title, status, runtime_fence, context_epoch, token_estimate, created_at_ms, updated_at_ms
                     FROM chat_sessions WHERE workspace_id = ?1 AND status != 'archived' ORDER BY updated_at_ms DESC",
                )?;
                for r in stmt.query_map(params![ws], row_to_session)? {
                    out.push(r?);
                }
            }
            (None, true) => {
                let mut stmt = conn.prepare(
                    "SELECT id, workspace_id, agent_id, account_id, title, status, runtime_fence, context_epoch, token_estimate, created_at_ms, updated_at_ms
                     FROM chat_sessions ORDER BY updated_at_ms DESC",
                )?;
                for r in stmt.query_map([], row_to_session)? {
                    out.push(r?);
                }
            }
            (None, false) => {
                let mut stmt = conn.prepare(
                    "SELECT id, workspace_id, agent_id, account_id, title, status, runtime_fence, context_epoch, token_estimate, created_at_ms, updated_at_ms
                     FROM chat_sessions WHERE status != 'archived' ORDER BY updated_at_ms DESC",
                )?;
                for r in stmt.query_map([], row_to_session)? {
                    out.push(r?);
                }
            }
        }
        Ok(out)
    }

    pub fn set_session_status(
        &self,
        session_id: &str,
        status: ChatSessionStatus,
    ) -> Result<ChatSessionRecord, AgentStoreError> {
        let now = now_ms();
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current_status: String = tx
            .query_row(
                "SELECT status FROM chat_sessions WHERE id = ?1",
                params![session_id],
                |r| r.get(0),
            )
            .optional()?
            .ok_or_else(|| AgentStoreError::NotFound(format!("chat session {session_id}")))?;
        if current_status == "archived" {
            return Err(AgentStoreError::InvalidArg(format!(
                "chat session '{session_id}' is archived"
            )));
        }
        let rec = tx
            .query_row(
                "UPDATE chat_sessions
                 SET status = ?1, runtime_fence = runtime_fence + 1, updated_at_ms = ?2
                 WHERE id = ?3
                 RETURNING id, workspace_id, agent_id, account_id, title, status, runtime_fence, context_epoch, token_estimate, created_at_ms, updated_at_ms",
                params![status_to_str(status), u64_to_i64(now), session_id],
                row_to_session,
            )
            .optional()?
            .ok_or_else(|| AgentStoreError::NotFound(format!("chat session {session_id}")))?;
        tx.commit()?;
        Ok(rec)
    }

    pub fn sleep_workspace_sessions(&self, workspace_id: &str) -> Result<usize, AgentStoreError> {
        let now = now_ms();
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute(
            "UPDATE chat_sessions SET status = 'sleeping', runtime_fence = runtime_fence + 1, updated_at_ms = ?1
             WHERE workspace_id = ?2 AND status = 'idle'",
            params![u64_to_i64(now), workspace_id],
        )?;
        tx.commit()?;
        Ok(changed)
    }

    pub fn wake_workspace_sessions(&self, workspace_id: &str) -> Result<usize, AgentStoreError> {
        let now = now_ms();
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute(
            "UPDATE chat_sessions SET status = 'idle', runtime_fence = runtime_fence + 1, updated_at_ms = ?1
             WHERE workspace_id = ?2 AND status = 'sleeping'",
            params![u64_to_i64(now), workspace_id],
        )?;
        tx.commit()?;
        Ok(changed)
    }

    /// Removes all chat sessions (cascading messages, queues, checkpoints) and artifacts
    /// belonging to a permanently deleted workspace.
    pub fn delete_workspace_data(&self, workspace_id: &str) -> Result<(), AgentStoreError> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "DELETE FROM chat_sessions WHERE workspace_id = ?1",
            params![workspace_id],
        )?;
        tx.execute(
            "DELETE FROM artifacts WHERE workspace_id = ?1",
            params![workspace_id],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn send_message(
        &self,
        params: SendChatMessageParams,
    ) -> Result<ChatMessageRecord, AgentStoreError> {
        if params.content.trim().is_empty() {
            return Err(AgentStoreError::InvalidArg(
                "message content cannot be empty".to_owned(),
            ));
        }
        let role = params.role.unwrap_or(ChatRole::User);
        let now = now_ms();
        let msg_id = format!("msg-{}", Uuid::new_v4().simple());
        let approx_tokens = u64::try_from(params.content.len().div_ceil(4)).unwrap_or(1);

        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let (epoch, current_title, status_str): (u32, String, String) = tx
            .query_row(
                "SELECT context_epoch, title, status FROM chat_sessions WHERE id = ?1",
                params![&params.session_id],
                |r| {
                    Ok((
                        u32::try_from(r.get::<_, i64>(0)?).unwrap_or(1),
                        r.get(1)?,
                        r.get(2)?,
                    ))
                },
            )
            .optional()?
            .ok_or_else(|| {
                AgentStoreError::NotFound(format!("chat session {}", params.session_id))
            })?;
        if status_str == "archived" || status_str == "sleeping" {
            return Err(AgentStoreError::InvalidArg(format!(
                "cannot send message to {status_str} chat session '{}'",
                params.session_id
            )));
        }

        let next_seq: u64 = tx.query_row(
            "SELECT COALESCE(MAX(seq), 0) + 1 FROM chat_messages WHERE session_id = ?1",
            params![&params.session_id],
            |r| Ok(u64::try_from(r.get::<_, i64>(0)?).unwrap_or(1)),
        )?;

        tx.execute(
            "INSERT INTO chat_messages (id, session_id, seq, epoch, role, content, tool_name, created_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                &msg_id,
                &params.session_id,
                u64_to_i64(next_seq),
                i64::from(epoch),
                role_to_str(role),
                &params.content,
                params.tool_name.as_deref(),
                u64_to_i64(now),
            ],
        )?;

        let new_title = if current_title == "New Chat" && role == ChatRole::User {
            let first_line = params.content.lines().next().unwrap_or("New Chat").trim();
            let mut shortened: String = first_line.chars().take(60).collect();
            if first_line.chars().count() > 60 {
                shortened.push_str("...");
            }
            if shortened.is_empty() {
                current_title
            } else {
                shortened
            }
        } else {
            current_title
        };

        tx.execute(
            "UPDATE chat_sessions
             SET title = ?1, token_estimate = token_estimate + ?2, updated_at_ms = ?3
             WHERE id = ?4",
            params![
                &new_title,
                u64_to_i64(approx_tokens),
                u64_to_i64(now),
                &params.session_id,
            ],
        )?;
        tx.commit()?;

        Ok(ChatMessageRecord {
            id: msg_id,
            session_id: params.session_id,
            seq: next_seq,
            epoch,
            role,
            content: params.content,
            tool_name: params.tool_name,
            created_at_ms: now,
        })
    }

    pub fn list_messages(
        &self,
        session_id: &str,
    ) -> Result<Vec<ChatMessageRecord>, AgentStoreError> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, session_id, seq, epoch, role, content, tool_name, created_at_ms
             FROM chat_messages WHERE session_id = ?1 ORDER BY seq ASC",
        )?;
        let mut out = Vec::new();
        for r in stmt.query_map(params![session_id], row_to_message)? {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn enqueue_message(
        &self,
        params: EnqueueChatMessageParams,
    ) -> Result<ChatQueueItem, AgentStoreError> {
        if params.content.trim().is_empty() {
            return Err(AgentStoreError::InvalidArg(
                "queued message content cannot be empty".to_owned(),
            ));
        }
        let now = now_ms();
        let id = format!("q-{}", Uuid::new_v4().simple());
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let status_opt: Option<String> = tx
            .query_row(
                "SELECT status FROM chat_sessions WHERE id = ?1",
                params![&params.session_id],
                |r| r.get(0),
            )
            .optional()?;
        match status_opt.as_deref() {
            None => {
                return Err(AgentStoreError::NotFound(format!(
                    "chat session {}",
                    params.session_id
                )));
            }
            Some("archived" | "sleeping") => {
                return Err(AgentStoreError::InvalidArg(format!(
                    "cannot enqueue message on archived or sleeping chat session '{}'",
                    params.session_id
                )));
            }
            Some(_) => {}
        }
        let max_pos: i32 = tx.query_row(
            "SELECT COALESCE(MAX(position), -1) FROM chat_queue_items WHERE session_id = ?1",
            params![&params.session_id],
            |r| r.get(0),
        )?;
        let pos = max_pos.saturating_add(1);
        tx.execute(
            "INSERT INTO chat_queue_items (id, session_id, content, position, paused, created_at_ms)
             VALUES (?1, ?2, ?3, ?4, 0, ?5)",
            params![&id, &params.session_id, &params.content, pos, u64_to_i64(now)],
        )?;
        tx.commit()?;
        Ok(ChatQueueItem {
            id,
            session_id: params.session_id,
            content: params.content,
            position: pos,
            paused: false,
            created_at_ms: now,
        })
    }

    pub fn list_queue(&self, session_id: &str) -> Result<Vec<ChatQueueItem>, AgentStoreError> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, session_id, content, position, paused, created_at_ms
             FROM chat_queue_items WHERE session_id = ?1 ORDER BY position ASC, created_at_ms ASC",
        )?;
        let mut out = Vec::new();
        for r in stmt.query_map(params![session_id], |r| {
            Ok(ChatQueueItem {
                id: r.get(0)?,
                session_id: r.get(1)?,
                content: r.get(2)?,
                position: r.get(3)?,
                paused: r.get::<_, i64>(4)? != 0,
                created_at_ms: u64::try_from(r.get::<_, i64>(5)?).unwrap_or(0),
            })
        })? {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn fork_session(
        &self,
        params: ForkChatParams,
    ) -> Result<ChatSessionRecord, AgentStoreError> {
        let now = now_ms();
        let new_id = format!("chat-{}", Uuid::new_v4().simple());
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let source = tx
            .query_row(
                "SELECT id, workspace_id, agent_id, account_id, title, status, runtime_fence, context_epoch, token_estimate, created_at_ms, updated_at_ms
                 FROM chat_sessions WHERE id = ?1",
                params![&params.session_id],
                row_to_session,
            )
            .optional()?
            .ok_or_else(|| {
                AgentStoreError::NotFound(format!("chat session {}", params.session_id))
            })?;

        if matches!(
            source.status,
            ChatSessionStatus::Archived | ChatSessionStatus::Sleeping
        ) {
            return Err(AgentStoreError::InvalidArg(format!(
                "cannot fork archived or sleeping chat session '{}'",
                source.id
            )));
        }
        if let Ok(def) = find_agent_definition(&source.agent_id) {
            let allowed = match (def.capabilities.fork, params.mode) {
                (ForkCapability::None, _) => false,
                (ForkCapability::Portable, ForkChatMode::Portable) => true,
                (ForkCapability::Tip, ForkChatMode::Tip | ForkChatMode::Portable) => true,
                (ForkCapability::Checkpoint, _) => true,
                _ => false,
            };
            if !allowed {
                return Err(AgentStoreError::InvalidArg(format!(
                    "agent '{}' does not support {:?} fork mode (capability: {:?})",
                    source.agent_id, params.mode, def.capabilities.fork
                )));
            }
        }

        let mode_tag = match params.mode {
            ForkChatMode::Checkpoint => "checkpoint",
            ForkChatMode::Tip => "tip",
            ForkChatMode::Portable => "portable",
        };
        let title = params
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("{} (fork:{mode_tag})", source.title));

        let messages: Vec<ChatMessageRecord> = {
            let mut stmt = tx.prepare(
                "SELECT id, session_id, seq, epoch, role, content, tool_name, created_at_ms
                 FROM chat_messages WHERE session_id = ?1 ORDER BY seq ASC",
            )?;
            let mut vec = Vec::new();
            for r in stmt.query_map(params![&params.session_id], row_to_message)? {
                let m = r?;
                if params.up_to_seq.is_none_or(|cap| m.seq <= cap) {
                    vec.push(m);
                }
            }
            vec
        };

        let token_est: u64 = messages
            .iter()
            .map(|m| u64::try_from(m.content.len().div_ceil(4)).unwrap_or(1))
            .sum();

        tx.execute(
            "INSERT INTO chat_sessions
             (id, workspace_id, agent_id, account_id, title, status, runtime_fence, context_epoch, token_estimate, created_at_ms, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, 'idle', 1, 1, ?6, ?7, ?7)",
            params![
                &new_id,
                &source.workspace_id,
                &source.agent_id,
                source.account_id.as_deref(),
                &title,
                u64_to_i64(token_est),
                u64_to_i64(now),
            ],
        )?;

        for (idx, m) in messages.iter().enumerate() {
            let copied_id = format!("msg-{}", Uuid::new_v4().simple());
            tx.execute(
                "INSERT INTO chat_messages (id, session_id, seq, epoch, role, content, tool_name, created_at_ms)
                 VALUES (?1, ?2, ?3, 1, ?4, ?5, ?6, ?7)",
                params![
                    &copied_id,
                    &new_id,
                    u64_to_i64(u64::try_from(idx + 1).unwrap_or(u64::MAX)),
                    role_to_str(m.role),
                    &m.content,
                    m.tool_name.as_deref(),
                    u64_to_i64(m.created_at_ms),
                ],
            )?;
        }
        tx.commit()?;

        Ok(ChatSessionRecord {
            id: new_id,
            workspace_id: source.workspace_id,
            agent_id: source.agent_id,
            account_id: source.account_id,
            title,
            status: ChatSessionStatus::Idle,
            runtime_fence: 1,
            context_epoch: 1,
            token_estimate: token_est,
            created_at_ms: now,
            updated_at_ms: now,
        })
    }

    pub fn search_messages(
        &self,
        params: ChatSearchParams,
    ) -> Result<Vec<ChatMessageRecord>, AgentStoreError> {
        let q = params.query.trim();
        if q.is_empty() {
            return Ok(Vec::new());
        }
        let escaped = q
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        let pattern = format!("%{escaped}%");
        let cap = i64::from(params.limit.unwrap_or(50).clamp(1, 200));

        let conn = self.lock_conn()?;
        let mut out = Vec::new();
        if let Some(ws) = params
            .workspace_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let mut stmt = conn.prepare(
                "SELECT m.id, m.session_id, m.seq, m.epoch, m.role, m.content, m.tool_name, m.created_at_ms
                 FROM chat_messages m
                 INNER JOIN chat_sessions s ON s.id = m.session_id
                 WHERE s.workspace_id = ?1 AND m.content LIKE ?2 ESCAPE '\\'
                 ORDER BY m.created_at_ms DESC LIMIT ?3",
            )?;
            for r in stmt.query_map(params![ws, &pattern, cap], row_to_message)? {
                out.push(r?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT id, session_id, seq, epoch, role, content, tool_name, created_at_ms
                 FROM chat_messages
                 WHERE content LIKE ?1 ESCAPE '\\'
                 ORDER BY created_at_ms DESC LIMIT ?2",
            )?;
            for r in stmt.query_map(params![&pattern, cap], row_to_message)? {
                out.push(r?);
            }
        }
        Ok(out)
    }

    // ─── Git Rewind Checkpoints (via GitEngine locks & scheduler) ──────────

    pub fn create_checkpoint(
        &self,
        git: &GitEngine,
        session_id: &str,
        workspace_path: &Path,
        label: Option<&str>,
    ) -> Result<RewindCheckpointRecord, AgentStoreError> {
        let session = self
            .get_session(session_id)?
            .ok_or_else(|| AgentStoreError::NotFound(format!("chat session {session_id}")))?;
        if matches!(
            session.status,
            ChatSessionStatus::Archived | ChatSessionStatus::Sleeping
        ) {
            return Err(AgentStoreError::InvalidArg(format!(
                "cannot create checkpoint on archived or sleeping chat session '{session_id}'"
            )));
        }
        let (head_commit, diff_bytes) = git
            .capture_checkpoint_snapshot(workspace_path, MAX_CHECKPOINT_DIFF_BYTES)
            .map_err(|e| match e {
                crate::git::GitError::InvalidRef(msg) => AgentStoreError::InvalidArg(msg),
                other => AgentStoreError::Git(other.to_string()),
            })?;

        let id = format!("ckpt-{}", Uuid::new_v4().simple());
        let now = now_ms();
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let msg_seq: u64 = tx.query_row(
            "SELECT COALESCE(MAX(seq), 0) FROM chat_messages WHERE session_id = ?1",
            params![session_id],
            |r| Ok(u64::try_from(r.get::<_, i64>(0)?).unwrap_or(0)),
        )?;
        let clean_label = label
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("Checkpoint before turn #{msg_seq}"));
        let diff_len = u64::try_from(diff_bytes.len()).unwrap_or(u64::MAX);

        tx.execute(
            "INSERT INTO rewind_checkpoints
             (id, session_id, workspace_id, message_seq, head_commit, label, diff_blob, created_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                &id,
                session_id,
                &session.workspace_id,
                u64_to_i64(msg_seq),
                Some(head_commit.as_str()),
                &clean_label,
                &diff_bytes,
                u64_to_i64(now),
            ],
        )?;
        tx.commit()?;

        Ok(RewindCheckpointRecord {
            id,
            session_id: session_id.to_owned(),
            workspace_id: session.workspace_id,
            message_seq: msg_seq,
            head_commit: Some(head_commit),
            label: clean_label,
            diff_bytes: diff_len,
            created_at_ms: now,
        })
    }

    pub fn list_checkpoints(
        &self,
        session_id: &str,
    ) -> Result<Vec<RewindCheckpointRecord>, AgentStoreError> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, session_id, workspace_id, message_seq, head_commit, label, LENGTH(diff_blob), created_at_ms
             FROM rewind_checkpoints WHERE session_id = ?1 ORDER BY created_at_ms DESC",
        )?;
        let mut out = Vec::new();
        for r in stmt.query_map(params![session_id], |r| {
            Ok(RewindCheckpointRecord {
                id: r.get(0)?,
                session_id: r.get(1)?,
                workspace_id: r.get(2)?,
                message_seq: u64::try_from(r.get::<_, i64>(3)?).unwrap_or(0),
                head_commit: r.get(4)?,
                label: r.get(5)?,
                diff_bytes: u64::try_from(r.get::<_, i64>(6)?).unwrap_or(0),
                created_at_ms: u64::try_from(r.get::<_, i64>(7)?).unwrap_or(0),
            })
        })? {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn get_checkpoint_meta(
        &self,
        checkpoint_id: &str,
    ) -> Result<Option<(RewindCheckpointRecord, Vec<u8>)>, AgentStoreError> {
        let conn = self.lock_conn()?;
        conn.query_row(
            "SELECT id, session_id, workspace_id, message_seq, head_commit, label, diff_blob, created_at_ms
             FROM rewind_checkpoints WHERE id = ?1",
            params![checkpoint_id],
            |r| {
                let blob: Vec<u8> = r.get(6)?;
                let rec = RewindCheckpointRecord {
                    id: r.get(0)?,
                    session_id: r.get(1)?,
                    workspace_id: r.get(2)?,
                    message_seq: u64::try_from(r.get::<_, i64>(3)?).unwrap_or(0),
                    head_commit: r.get(4)?,
                    label: r.get(5)?,
                    diff_bytes: u64::try_from(blob.len()).unwrap_or(u64::MAX),
                    created_at_ms: u64::try_from(r.get::<_, i64>(7)?).unwrap_or(0),
                };
                Ok((rec, blob))
            },
        )
        .optional()
        .map_err(AgentStoreError::from)
    }

    pub fn restore_checkpoint_to_worktree(
        &self,
        git: &GitEngine,
        checkpoint_id: &str,
        workspace_path: &Path,
    ) -> Result<RewindCheckpointRecord, AgentStoreError> {
        let (rec, diff_blob) = self
            .get_checkpoint_meta(checkpoint_id)?
            .ok_or_else(|| AgentStoreError::NotFound(format!("checkpoint {checkpoint_id}")))?;
        let Some(ref head_commit) = rec.head_commit else {
            return Err(AgentStoreError::InvalidArg(
                "checkpoint has no base commit to restore".to_owned(),
            ));
        };
        git.restore_checkpoint_snapshot(
            workspace_path,
            head_commit,
            &diff_blob,
            &self.instance_dir,
        )
        .map_err(|e| match e {
            crate::git::GitError::InvalidRef(msg) => AgentStoreError::InvalidArg(msg),
            other => AgentStoreError::Git(other.to_string()),
        })?;
        Ok(rec)
    }

    // ─── Artifacts ─────────────────────────────────────────────────────────

    pub fn create_artifact(
        &self,
        params: CreateArtifactParams,
    ) -> Result<ArtifactRecord, AgentStoreError> {
        let ws_id = params.workspace_id.trim();
        let title = params.title.trim().to_owned();
        if ws_id.is_empty() || title.is_empty() {
            return Err(AgentStoreError::InvalidArg(
                "workspace_id and artifact title are required".to_owned(),
            ));
        }
        if params.content.len() > MAX_ARTIFACT_BYTES {
            return Err(AgentStoreError::InvalidArg(format!(
                "artifact content exceeds {} MiB limit",
                MAX_ARTIFACT_BYTES / (1024 * 1024)
            )));
        }
        let clean_session_id = params
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        let id = format!("art-{}", Uuid::new_v4().simple());
        let sha256 = hex_sha256(params.content.as_bytes());
        let now = now_ms();
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(ref sid) = clean_session_id {
            let owner_ws: Option<String> = tx
                .query_row(
                    "SELECT workspace_id FROM chat_sessions WHERE id = ?1",
                    params![sid],
                    |r| r.get(0),
                )
                .optional()?;
            match owner_ws {
                Some(ref s_ws) if s_ws == ws_id => {}
                Some(_) => {
                    return Err(AgentStoreError::InvalidArg(format!(
                        "session '{sid}' does not belong to workspace '{ws_id}'"
                    )));
                }
                None => {
                    return Err(AgentStoreError::NotFound(format!("chat session {sid}")));
                }
            }
        }
        tx.execute(
            "INSERT INTO artifacts
             (id, workspace_id, session_id, title, kind, content, sha256, published_slug, expires_at_ms, created_at_ms, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, ?8, ?9, ?9)",
            params![
                &id,
                ws_id,
                clean_session_id.as_deref(),
                &title,
                artifact_kind_to_str(params.kind),
                &params.content,
                &sha256,
                params.expires_at_ms.map(u64_to_i64),
                u64_to_i64(now),
            ],
        )?;
        tx.commit()?;
        Ok(ArtifactRecord {
            id,
            workspace_id: ws_id.to_owned(),
            session_id: clean_session_id,
            title,
            kind: params.kind,
            content: params.content,
            sha256,
            published_slug: None,
            expires_at_ms: params.expires_at_ms,
            created_at_ms: now,
            updated_at_ms: now,
        })
    }

    pub fn update_artifact(
        &self,
        params: UpdateArtifactParams,
    ) -> Result<ArtifactRecord, AgentStoreError> {
        if params.content.len() > MAX_ARTIFACT_BYTES {
            return Err(AgentStoreError::InvalidArg(format!(
                "artifact content exceeds {} MiB limit",
                MAX_ARTIFACT_BYTES / (1024 * 1024)
            )));
        }
        let now = now_ms();
        let new_sha = hex_sha256(params.content.as_bytes());
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = tx
            .query_row(
                "SELECT id, workspace_id, session_id, title, kind, content, sha256, published_slug, expires_at_ms, created_at_ms, updated_at_ms
                 FROM artifacts WHERE id = ?1",
                params![&params.id],
                row_to_artifact,
            )
            .optional()?
            .ok_or_else(|| AgentStoreError::NotFound(format!("artifact {}", params.id)))?;

        if let Some(ref expected) = params.expected_sha256
            && expected != &existing.sha256
        {
            return Err(AgentStoreError::CasConflict {
                expected: expected.clone(),
                actual: existing.sha256,
            });
        }

        let new_title = params
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or(existing.title);

        tx.execute(
            "UPDATE artifacts SET title = ?1, content = ?2, sha256 = ?3, updated_at_ms = ?4 WHERE id = ?5",
            params![&new_title, &params.content, &new_sha, u64_to_i64(now), &params.id],
        )?;
        tx.commit()?;

        Ok(ArtifactRecord {
            id: existing.id,
            workspace_id: existing.workspace_id,
            session_id: existing.session_id,
            title: new_title,
            kind: existing.kind,
            content: params.content,
            sha256: new_sha,
            published_slug: existing.published_slug,
            expires_at_ms: existing.expires_at_ms,
            created_at_ms: existing.created_at_ms,
            updated_at_ms: now,
        })
    }

    pub fn list_artifacts(
        &self,
        params: ListArtifactsParams,
    ) -> Result<Vec<ArtifactRecord>, AgentStoreError> {
        let conn = self.lock_conn()?;
        let mut out = Vec::new();
        let ws = params
            .workspace_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let sid = params
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        match (ws, sid) {
            (Some(w), Some(s)) => {
                let mut stmt = conn.prepare(
                    "SELECT id, workspace_id, session_id, title, kind, content, sha256, published_slug, expires_at_ms, created_at_ms, updated_at_ms
                     FROM artifacts WHERE workspace_id = ?1 AND session_id = ?2 ORDER BY updated_at_ms DESC",
                )?;
                for r in stmt.query_map(params![w, s], row_to_artifact)? {
                    out.push(r?);
                }
            }
            (None, Some(s)) => {
                let mut stmt = conn.prepare(
                    "SELECT id, workspace_id, session_id, title, kind, content, sha256, published_slug, expires_at_ms, created_at_ms, updated_at_ms
                     FROM artifacts WHERE session_id = ?1 ORDER BY updated_at_ms DESC",
                )?;
                for r in stmt.query_map(params![s], row_to_artifact)? {
                    out.push(r?);
                }
            }
            (Some(w), None) => {
                let mut stmt = conn.prepare(
                    "SELECT id, workspace_id, session_id, title, kind, content, sha256, published_slug, expires_at_ms, created_at_ms, updated_at_ms
                     FROM artifacts WHERE workspace_id = ?1 ORDER BY updated_at_ms DESC",
                )?;
                for r in stmt.query_map(params![w], row_to_artifact)? {
                    out.push(r?);
                }
            }
            (None, None) => {
                let mut stmt = conn.prepare(
                    "SELECT id, workspace_id, session_id, title, kind, content, sha256, published_slug, expires_at_ms, created_at_ms, updated_at_ms
                     FROM artifacts ORDER BY updated_at_ms DESC",
                )?;
                for r in stmt.query_map([], row_to_artifact)? {
                    out.push(r?);
                }
            }
        }
        Ok(out)
    }

    pub fn get_artifact(&self, id: &str) -> Result<Option<ArtifactRecord>, AgentStoreError> {
        let conn = self.lock_conn()?;
        conn.query_row(
            "SELECT id, workspace_id, session_id, title, kind, content, sha256, published_slug, expires_at_ms, created_at_ms, updated_at_ms
             FROM artifacts WHERE id = ?1",
            params![id],
            row_to_artifact,
        )
        .optional()
        .map_err(AgentStoreError::from)
    }

    pub fn delete_artifact(&self, id: &str) -> Result<bool, AgentStoreError> {
        let conn = self.lock_conn()?;
        let changed = conn.execute("DELETE FROM artifacts WHERE id = ?1", params![id])?;
        Ok(changed > 0)
    }
}

impl SafetyHoldProvider for AgentJournalStore {
    fn hold_reason(&self, workspace_id: &str) -> Result<Option<String>, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| "agent journal lock poisoned".to_owned())?;
        let active: Option<(String, String)> = conn
            .query_row(
                "SELECT id, status FROM chat_sessions
                 WHERE workspace_id = ?1 AND status IN ('streaming', 'waiting-approval')
                 LIMIT 1",
                params![workspace_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| format!("failed to query active chat holds: {e}"))?;
        Ok(active.map(|(id, st)| format!("active chat session {id} ({st})")))
    }
}

fn init_schema(conn: &Connection) -> Result<(), rusqlite::Error> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS agent_accounts (
            id TEXT PRIMARY KEY,
            provider TEXT NOT NULL,
            label TEXT NOT NULL,
            home_dir TEXT NOT NULL,
            priority INTEGER NOT NULL DEFAULT 0,
            paused INTEGER NOT NULL DEFAULT 0,
            is_system_default INTEGER NOT NULL DEFAULT 0,
            cooldown_until_ms INTEGER,
            created_at_ms INTEGER NOT NULL,
            updated_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_agent_accounts_provider ON agent_accounts(provider, priority);

        CREATE TABLE IF NOT EXISTS account_switch_cuts (
            cut_id TEXT PRIMARY KEY,
            provider TEXT NOT NULL,
            from_account_id TEXT NOT NULL,
            to_account_id TEXT,
            handled_at_ms INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS chat_sessions (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            account_id TEXT,
            title TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'idle',
            runtime_fence INTEGER NOT NULL DEFAULT 1,
            context_epoch INTEGER NOT NULL DEFAULT 1,
            token_estimate INTEGER NOT NULL DEFAULT 0,
            created_at_ms INTEGER NOT NULL,
            updated_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_chat_sessions_workspace ON chat_sessions(workspace_id, status);

        CREATE TABLE IF NOT EXISTS chat_messages (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
            seq INTEGER NOT NULL,
            epoch INTEGER NOT NULL DEFAULT 1,
            role TEXT NOT NULL,
            content TEXT NOT NULL,
            tool_name TEXT,
            created_at_ms INTEGER NOT NULL,
            UNIQUE(session_id, seq)
        );
        CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id, seq);

        CREATE TABLE IF NOT EXISTS chat_queue_items (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
            content TEXT NOT NULL,
            position INTEGER NOT NULL,
            paused INTEGER NOT NULL DEFAULT 0,
            created_at_ms INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS rewind_checkpoints (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
            workspace_id TEXT NOT NULL,
            message_seq INTEGER NOT NULL,
            head_commit TEXT,
            label TEXT NOT NULL,
            diff_blob BLOB NOT NULL,
            created_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_rewind_checkpoints_session ON rewind_checkpoints(session_id, created_at_ms);

        CREATE TABLE IF NOT EXISTS artifacts (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL,
            session_id TEXT,
            title TEXT NOT NULL,
            kind TEXT NOT NULL,
            content TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            published_slug TEXT,
            expires_at_ms INTEGER,
            created_at_ms INTEGER NOT NULL,
            updated_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_artifacts_workspace ON artifacts(workspace_id, updated_at_ms);",
    )
}

fn row_to_account(r: &rusqlite::Row<'_>) -> Result<AgentAccountRecord, rusqlite::Error> {
    Ok(AgentAccountRecord {
        id: r.get(0)?,
        provider: r.get(1)?,
        label: r.get(2)?,
        home_dir: r.get(3)?,
        priority: r.get(4)?,
        paused: r.get::<_, i64>(5)? != 0,
        is_system_default: r.get::<_, i64>(6)? != 0,
        cooldown_until_ms: r
            .get::<_, Option<i64>>(7)?
            .map(|v| u64::try_from(v).unwrap_or(0)),
        created_at_ms: u64::try_from(r.get::<_, i64>(8)?).unwrap_or(0),
        updated_at_ms: u64::try_from(r.get::<_, i64>(9)?).unwrap_or(0),
    })
}

fn row_to_session(r: &rusqlite::Row<'_>) -> Result<ChatSessionRecord, rusqlite::Error> {
    Ok(ChatSessionRecord {
        id: r.get(0)?,
        workspace_id: r.get(1)?,
        agent_id: r.get(2)?,
        account_id: r.get(3)?,
        title: r.get(4)?,
        status: str_to_status(&r.get::<_, String>(5)?),
        runtime_fence: u64::try_from(r.get::<_, i64>(6)?).unwrap_or(1),
        context_epoch: u32::try_from(r.get::<_, i64>(7)?).unwrap_or(1),
        token_estimate: u64::try_from(r.get::<_, i64>(8)?).unwrap_or(0),
        created_at_ms: u64::try_from(r.get::<_, i64>(9)?).unwrap_or(0),
        updated_at_ms: u64::try_from(r.get::<_, i64>(10)?).unwrap_or(0),
    })
}

fn row_to_message(r: &rusqlite::Row<'_>) -> Result<ChatMessageRecord, rusqlite::Error> {
    Ok(ChatMessageRecord {
        id: r.get(0)?,
        session_id: r.get(1)?,
        seq: u64::try_from(r.get::<_, i64>(2)?).unwrap_or(0),
        epoch: u32::try_from(r.get::<_, i64>(3)?).unwrap_or(1),
        role: str_to_role(&r.get::<_, String>(4)?),
        content: r.get(5)?,
        tool_name: r.get(6)?,
        created_at_ms: u64::try_from(r.get::<_, i64>(7)?).unwrap_or(0),
    })
}

fn row_to_artifact(r: &rusqlite::Row<'_>) -> Result<ArtifactRecord, rusqlite::Error> {
    Ok(ArtifactRecord {
        id: r.get(0)?,
        workspace_id: r.get(1)?,
        session_id: r.get(2)?,
        title: r.get(3)?,
        kind: str_to_artifact_kind(&r.get::<_, String>(4)?),
        content: r.get(5)?,
        sha256: r.get(6)?,
        published_slug: r.get(7)?,
        expires_at_ms: r
            .get::<_, Option<i64>>(8)?
            .map(|v| u64::try_from(v).unwrap_or(0)),
        created_at_ms: u64::try_from(r.get::<_, i64>(9)?).unwrap_or(0),
        updated_at_ms: u64::try_from(r.get::<_, i64>(10)?).unwrap_or(0),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn accounts_block_traversal_and_auto_switch_respects_priority_pause_and_cuts() {
        let dir = std::env::temp_dir().join(format!("harpia-m4-acct-{}", Uuid::new_v4()));
        let store_res = AgentJournalStore::open(&dir);
        assert!(store_res.is_ok());
        let Ok(store) = store_res else { return };

        // Negative controls: traversal provider, unsupported provider, escaped home_dir, UNC host
        assert!(matches!(
            store.add_account(AddAccountParams {
                provider: "../../evil".to_owned(),
                label: "Bad".to_owned(),
                home_dir: None,
                is_system_default: Some(false),
            }),
            Err(AgentStoreError::InvalidArg(_))
        ));
        assert!(matches!(
            store.add_account(AddAccountParams {
                provider: "aider".to_owned(),
                label: "Unsupported".to_owned(),
                home_dir: None,
                is_system_default: Some(false),
            }),
            Err(AgentStoreError::InvalidArg(_))
        ));
        assert!(matches!(
            store.add_account(AddAccountParams {
                provider: "claude".to_owned(),
                label: "Escape".to_owned(),
                home_dir: Some("/etc".to_owned()),
                is_system_default: Some(false),
            }),
            Err(AgentStoreError::InvalidArg(_))
        ));

        let a1_res = store.add_account(AddAccountParams {
            provider: "claude".to_owned(),
            label: "Work".to_owned(),
            home_dir: None,
            is_system_default: Some(false),
        });
        assert!(a1_res.is_ok());
        let Ok(a1) = a1_res else { return };
        let a2_res = store.add_account(AddAccountParams {
            provider: "claude".to_owned(),
            label: "Backup Paused".to_owned(),
            home_dir: None,
            is_system_default: Some(false),
        });
        assert!(a2_res.is_ok());
        let Ok(a2) = a2_res else { return };
        let a3_res = store.add_account(AddAccountParams {
            provider: "claude".to_owned(),
            label: "Personal".to_owned(),
            home_dir: None,
            is_system_default: Some(false),
        });
        assert!(a3_res.is_ok());
        let Ok(a3) = a3_res else { return };
        assert!(
            store
                .pause_account(PauseAccountParams {
                    id: a2.id.clone(),
                    paused: true,
                })
                .is_ok()
        );

        // Unknown current_account_id must be rejected
        assert!(matches!(
            store.switch_account_after_limit(AccountSwitchParams {
                provider: "claude".to_owned(),
                current_account_id: "acct-nonexistent".to_owned(),
                cut_id: "cut-bad".to_owned(),
                cooldown_ms: Some(60_000),
            }),
            Err(AgentStoreError::NotFound(_))
        ));

        // Switch from a1 -> skips paused a2, lands on a3
        let sw1 = store.switch_account_after_limit(AccountSwitchParams {
            provider: "claude".to_owned(),
            current_account_id: a1.id.clone(),
            cut_id: "cut-001".to_owned(),
            cooldown_ms: Some(60_000),
        });
        assert!(sw1.is_ok_and(|r| {
            r.switched && r.next_account.as_ref().map(|a| a.id.as_str()) == Some(a3.id.as_str())
        }));

        // Replaying the same cut_id is idempotent
        let sw_dup = store.switch_account_after_limit(AccountSwitchParams {
            provider: "claude".to_owned(),
            current_account_id: a3.id.clone(),
            cut_id: "cut-001".to_owned(),
            cooldown_ms: Some(60_000),
        });
        assert!(sw_dup.is_ok_and(|r| !r.switched));

        // Switching from a3 with new cut_id fails cleanly (a1 cooling, a2 paused)
        let sw2 = store.switch_account_after_limit(AccountSwitchParams {
            provider: "claude".to_owned(),
            current_account_id: a3.id.clone(),
            cut_id: "cut-002".to_owned(),
            cooldown_ms: Some(60_000),
        });
        assert!(sw2.is_ok_and(|r| !r.switched && r.next_account.is_none()));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn chat_journal_fork_search_safety_hold_checkpoints_and_artifacts_work_end_to_end() {
        let dir = std::env::temp_dir().join(format!("harpia-m4-chat-{}", Uuid::new_v4()));
        let repo = dir.join("repo");
        assert!(fs::create_dir_all(&repo).is_ok());

        let git_cmd = |args: &[&str]| {
            let out = Command::new("git").current_dir(&repo).args(args).output();
            assert!(out.is_ok_and(|o| o.status.success()));
        };
        git_cmd(&["init", "-b", "main"]);
        git_cmd(&["config", "user.email", "test@harpia.dev"]);
        git_cmd(&["config", "user.name", "Harpia Test"]);
        assert!(fs::write(repo.join("app.txt"), "v1\n").is_ok());
        git_cmd(&["add", "app.txt"]);
        git_cmd(&["commit", "-m", "init"]);

        let git_engine = GitEngine::new();
        let store_res = AgentJournalStore::open(&dir);
        assert!(store_res.is_ok());
        let Ok(store) = store_res else { return };
        let sess_res = store.create_session(CreateChatSessionParams {
            workspace_id: "ws-1".to_owned(),
            agent_id: "claude".to_owned(),
            account_id: None,
            title: None,
        });
        assert!(sess_res.is_ok());
        let Ok(sess) = sess_res else { return };

        let m1 = store.send_message(SendChatMessageParams {
            session_id: sess.id.clone(),
            role: Some(ChatRole::User),
            content: "Refactor the authentication middleware".to_owned(),
            tool_name: None,
            create_checkpoint: None,
        });
        assert!(m1.is_ok_and(|m| m.seq == 1));

        assert!(
            store
                .enqueue_message(EnqueueChatMessageParams {
                    session_id: sess.id.clone(),
                    content: "Then run cargo test".to_owned(),
                })
                .is_ok()
        );
        assert!(store.list_queue(&sess.id).is_ok_and(|q| q.len() == 1));

        // Active chat safety hold engages when Streaming and clears when Idle
        assert!(store.hold_reason("ws-1").is_ok_and(|h| h.is_none()));
        assert!(
            store
                .set_session_status(&sess.id, ChatSessionStatus::Streaming)
                .is_ok()
        );
        assert!(store.hold_reason("ws-1").is_ok_and(|h| h.is_some()));
        assert!(
            store
                .set_session_status(&sess.id, ChatSessionStatus::Idle)
                .is_ok()
        );
        assert!(store.hold_reason("ws-1").is_ok_and(|h| h.is_none()));

        // Git rewind checkpoint via GitEngine captures dirty edit v2 and restores after v3 overwrite
        assert!(fs::write(repo.join("app.txt"), "v2-dirty\n").is_ok());
        let ckpt_res =
            store.create_checkpoint(&git_engine, &sess.id, &repo, Some("before risky edit"));
        assert!(ckpt_res.is_ok());
        let Ok(ckpt) = ckpt_res else { return };
        assert!(ckpt.diff_bytes > 0);
        assert!(fs::write(repo.join("app.txt"), "v3-broken\n").is_ok());
        assert!(
            store
                .restore_checkpoint_to_worktree(&git_engine, &ckpt.id, &repo)
                .is_ok()
        );
        assert_eq!(
            fs::read_to_string(repo.join("app.txt")).ok().as_deref(),
            Some("v2-dirty\n")
        );

        // ForkCapability::None agent cannot be forked
        let aider_res = store.create_session(CreateChatSessionParams {
            workspace_id: "ws-1".to_owned(),
            agent_id: "aider".to_owned(),
            account_id: None,
            title: None,
        });
        assert!(aider_res.is_ok());
        if let Ok(aider_sess) = aider_res {
            assert!(matches!(
                store.fork_session(ForkChatParams {
                    session_id: aider_sess.id,
                    mode: ForkChatMode::Portable,
                    up_to_seq: None,
                    title: None,
                }),
                Err(AgentStoreError::InvalidArg(_))
            ));
        }

        // Fork & search
        let forked_res = store.fork_session(ForkChatParams {
            session_id: sess.id.clone(),
            mode: ForkChatMode::Portable,
            up_to_seq: Some(1),
            title: None,
        });
        assert!(forked_res.is_ok());
        let Ok(forked) = forked_res else { return };
        assert!(store.list_messages(&forked.id).is_ok_and(|m| m.len() == 1));
        assert!(
            store
                .search_messages(ChatSearchParams {
                    query: "authentication".to_owned(),
                    workspace_id: Some("ws-1".to_owned()),
                    limit: Some(10),
                })
                .is_ok_and(|hits| hits.len() == 2)
        );

        // Artifacts with SHA-256 CAS & session ownership check
        assert!(matches!(
            store.create_artifact(CreateArtifactParams {
                workspace_id: "ws-other".to_owned(),
                session_id: Some(sess.id.clone()),
                title: "Cross-WS".to_owned(),
                kind: ArtifactKind::Markdown,
                content: "bad".to_owned(),
                expires_at_ms: None,
            }),
            Err(AgentStoreError::InvalidArg(_))
        ));
        let art_res = store.create_artifact(CreateArtifactParams {
            workspace_id: "ws-1".to_owned(),
            session_id: Some(sess.id.clone()),
            title: "Architecture Plan".to_owned(),
            kind: ArtifactKind::Markdown,
            content: "# Plan\nStep 1".to_owned(),
            expires_at_ms: None,
        });
        assert!(art_res.is_ok());
        let Ok(art) = art_res else { return };
        assert!(matches!(
            store.update_artifact(UpdateArtifactParams {
                id: art.id.clone(),
                title: None,
                content: "stale".to_owned(),
                expected_sha256: Some("wrong".to_owned()),
            }),
            Err(AgentStoreError::CasConflict { .. })
        ));
        assert!(
            store
                .update_artifact(UpdateArtifactParams {
                    id: art.id.clone(),
                    title: None,
                    content: "# Plan\nStep 1 & 2".to_owned(),
                    expected_sha256: Some(art.sha256),
                })
                .is_ok_and(|u| u.content.contains("Step 1 & 2"))
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_fails_closed_on_future_schema_version_without_creating_wal() {
        let dir = std::env::temp_dir().join(format!("harpia-m4-future-{}", Uuid::new_v4()));
        assert!(fs::create_dir_all(&dir).is_ok());
        let db_path = dir.join("agents-journal.db");
        {
            let conn_res = Connection::open(&db_path);
            assert!(conn_res.is_ok());
            if let Ok(conn) = conn_res {
                assert!(conn.pragma_update(None, "user_version", 999).is_ok());
            }
        }
        assert!(matches!(
            AgentJournalStore::open(&dir),
            Err(AgentStoreError::FutureSchemaVersion(999))
        ));
        assert!(!dir.join("agents-journal.db-wal").exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
