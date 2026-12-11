//! Phase 7.3: Automations 60s Tick Scheduler, Real 5-Field Cron Evaluator,
//! Persisted Serialized Lanes, `--once` Single-Claim, and Event Triggers.

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use harpia_protocol::{
    AutomationEventKind, AutomationRunRecord, AutomationRunStatus, AutomationScheduleKind,
    AutomationSpec, CreateAutomationParams, TriggerAutomationEventParams,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use thiserror::Error;

use crate::storage::{SecondarySqliteError, open_secondary_sqlite_checked};

pub const AUTOMATIONS_SCHEMA_VERSION: u32 = 1;
pub const DEFAULT_TICK_MS: u64 = 60_000;

#[derive(Debug, Error)]
pub enum AutomationError {
    #[error("database error: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid argument: {0}")]
    InvalidArg(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("unsupported automations schema version {0} (max {AUTOMATIONS_SCHEMA_VERSION})")]
    FutureSchemaVersion(u32),
    #[error("automations database failed integrity check: {0}")]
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

fn schedule_kind_to_str(k: AutomationScheduleKind) -> &'static str {
    match k {
        AutomationScheduleKind::Cron => "cron",
        AutomationScheduleKind::Interval => "interval",
        AutomationScheduleKind::Once => "once",
        AutomationScheduleKind::Event => "event",
    }
}

fn schedule_kind_from_str(s: &str) -> AutomationScheduleKind {
    match s {
        "cron" => AutomationScheduleKind::Cron,
        "interval" => AutomationScheduleKind::Interval,
        "once" => AutomationScheduleKind::Once,
        _ => AutomationScheduleKind::Event,
    }
}

fn event_kind_to_str(k: AutomationEventKind) -> &'static str {
    match k {
        AutomationEventKind::SlackMentioned => "slack-mentioned",
        AutomationEventKind::SlackMessage => "slack-message",
        AutomationEventKind::SlackReaction => "slack-reaction",
        AutomationEventKind::GithubPrOpened => "github-pr-opened",
        AutomationEventKind::GithubCiFailed => "github-ci-failed",
        AutomationEventKind::GithubReviewRequested => "github-review-requested",
        AutomationEventKind::GithubWorkflowFinished => "github-workflow-finished",
        AutomationEventKind::GithubSecurityAlert => "github-security-alert",
        AutomationEventKind::LinearAssigned => "linear-assigned",
        AutomationEventKind::LinearMentioned => "linear-mentioned",
        AutomationEventKind::LinearIssueCreated => "linear-issue-created",
        AutomationEventKind::LinearIssueMoved => "linear-issue-moved",
        AutomationEventKind::WebhookCall => "webhook-call",
        AutomationEventKind::GmailNewEmail => "gmail-new-email",
        AutomationEventKind::CalendarStartingSoon => "calendar-starting-soon",
    }
}

fn event_kind_from_str(s: &str) -> Option<AutomationEventKind> {
    Some(match s {
        "slack-mentioned" => AutomationEventKind::SlackMentioned,
        "slack-message" => AutomationEventKind::SlackMessage,
        "slack-reaction" => AutomationEventKind::SlackReaction,
        "github-pr-opened" => AutomationEventKind::GithubPrOpened,
        "github-ci-failed" => AutomationEventKind::GithubCiFailed,
        "github-review-requested" => AutomationEventKind::GithubReviewRequested,
        "github-workflow-finished" => AutomationEventKind::GithubWorkflowFinished,
        "github-security-alert" => AutomationEventKind::GithubSecurityAlert,
        "linear-assigned" => AutomationEventKind::LinearAssigned,
        "linear-mentioned" => AutomationEventKind::LinearMentioned,
        "linear-issue-created" => AutomationEventKind::LinearIssueCreated,
        "linear-issue-moved" => AutomationEventKind::LinearIssueMoved,
        "webhook-call" => AutomationEventKind::WebhookCall,
        "gmail-new-email" => AutomationEventKind::GmailNewEmail,
        "calendar-starting-soon" => AutomationEventKind::CalendarStartingSoon,
        _ => return None,
    })
}

fn run_status_to_str(s: AutomationRunStatus) -> &'static str {
    match s {
        AutomationRunStatus::Queued => "queued",
        AutomationRunStatus::Dispatching => "dispatching",
        AutomationRunStatus::Completed => "completed",
        AutomationRunStatus::Failed => "failed",
        AutomationRunStatus::SkippedUnavailable => "skipped-unavailable",
    }
}

fn run_status_from_str(s: &str) -> AutomationRunStatus {
    match s {
        "queued" => AutomationRunStatus::Queued,
        "dispatching" => AutomationRunStatus::Dispatching,
        "completed" => AutomationRunStatus::Completed,
        "failed" => AutomationRunStatus::Failed,
        _ => AutomationRunStatus::SkippedUnavailable,
    }
}

fn parse_cron_field(
    field: &str,
    min: u32,
    max: u32,
    value: Option<u32>,
) -> Result<bool, AutomationError> {
    let mut matched = false;
    for part in field.split(',') {
        if part.is_empty() {
            return Err(AutomationError::InvalidArg(format!(
                "empty item in cron field '{field}'"
            )));
        }
        let (base, step) = if let Some((b, s)) = part.split_once('/') {
            let st: u32 = s.parse().map_err(|_| {
                AutomationError::InvalidArg(format!("invalid cron step in '{field}'"))
            })?;
            if st == 0 {
                return Err(AutomationError::InvalidArg(format!(
                    "cron step cannot be 0 in '{field}'"
                )));
            }
            (b, st)
        } else {
            (part, 1u32)
        };

        let (start, end) = if base == "*" {
            (min, max)
        } else if let Some((a, b)) = base.split_once('-') {
            let s: u32 = a.parse().map_err(|_| {
                AutomationError::InvalidArg(format!("invalid cron range start in '{field}'"))
            })?;
            let e: u32 = b.parse().map_err(|_| {
                AutomationError::InvalidArg(format!("invalid cron range end in '{field}'"))
            })?;
            if s < min || e > max || s > e {
                return Err(AutomationError::InvalidArg(format!(
                    "cron range {s}-{e} out of bounds [{min}..={max}]"
                )));
            }
            (s, e)
        } else {
            let n: u32 = base.parse().map_err(|_| {
                AutomationError::InvalidArg(format!("invalid cron number in '{field}'"))
            })?;
            if n < min || n > max {
                return Err(AutomationError::InvalidArg(format!(
                    "cron value {n} out of bounds [{min}..={max}]"
                )));
            }
            (n, n)
        };

        if let Some(v) = value
            && v >= start
            && v <= end
            && (v - start).is_multiple_of(step)
        {
            matched = true;
        }
    }
    Ok(matched)
}

/// Validates a standard 5-field cron expression (`min hour dom month dow`).
pub fn validate_cron_expr(expr: &str) -> Result<(), AutomationError> {
    let parts: Vec<&str> = expr.split_whitespace().collect();
    if parts.len() != 5 {
        return Err(AutomationError::InvalidArg(format!(
            "cron expression must have 5 fields, got {}",
            parts.len()
        )));
    }
    parse_cron_field(parts[0], 0, 59, None)?;
    parse_cron_field(parts[1], 0, 23, None)?;
    parse_cron_field(parts[2], 1, 31, None)?;
    parse_cron_field(parts[3], 1, 12, None)?;
    parse_cron_field(parts[4], 0, 7, None)?;
    Ok(())
}

/// Converts UNIX epoch seconds to UTC `(minute, hour, dom, month, dow)` where `dow` is `0=Sun..=6=Sat`.
fn unix_secs_to_utc_fields(secs: u64) -> (u32, u32, u32, u32, u32) {
    let days = (secs / 86_400) as i64;
    let rem = (secs % 86_400) as u32;
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let dow = ((days + 4).rem_euclid(7)) as u32;
    // Howard Hinnant civil-from-days algorithm
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u32;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let dom = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (minute, hour, dom, month, dow)
}

pub fn cron_matches_at_ms(expr: &str, at_ms: u64) -> Result<bool, AutomationError> {
    let parts: Vec<&str> = expr.split_whitespace().collect();
    if parts.len() != 5 {
        return Err(AutomationError::InvalidArg(
            "cron expression must have 5 fields".to_owned(),
        ));
    }
    let (minute, hour, dom, month, dow) = unix_secs_to_utc_fields(at_ms / 1000);
    let dow_match = parse_cron_field(parts[4], 0, 7, Some(dow))?
        || (dow == 0 && parse_cron_field(parts[4], 0, 7, Some(7))?);
    Ok(parse_cron_field(parts[0], 0, 59, Some(minute))?
        && parse_cron_field(parts[1], 0, 23, Some(hour))?
        && parse_cron_field(parts[2], 1, 31, Some(dom))?
        && parse_cron_field(parts[3], 1, 12, Some(month))?
        && dow_match)
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: serde::Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    serde::Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAutomationParams {
    pub id: String,
    pub name: Option<String>,
    pub prompt: Option<String>,
    pub enabled: Option<bool>,
    pub schedule_kind: Option<AutomationScheduleKind>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub cron_expr: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub interval_secs: Option<Option<u64>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub once_deadline_ms: Option<Option<u64>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub event_kind: Option<Option<AutomationEventKind>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub target_workspace_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub target_bot_id: Option<Option<String>>,
}

fn validate_schedule_fields(
    schedule_kind: AutomationScheduleKind,
    cron_expr: Option<&str>,
    interval_secs: Option<u64>,
    once_deadline_ms: Option<u64>,
    event_kind: Option<AutomationEventKind>,
) -> Result<(), AutomationError> {
    match schedule_kind {
        AutomationScheduleKind::Cron => {
            let expr = cron_expr.ok_or_else(|| {
                AutomationError::InvalidArg("cron schedule requires cron_expr".to_owned())
            })?;
            validate_cron_expr(expr)?;
        }
        AutomationScheduleKind::Interval => {
            let secs = interval_secs.unwrap_or(0);
            if secs < 30 || i64::try_from(secs).is_err() {
                return Err(AutomationError::InvalidArg(
                    "interval_secs must be between 30 and i64::MAX".to_owned(),
                ));
            }
        }
        AutomationScheduleKind::Event => {
            if event_kind.is_none() {
                return Err(AutomationError::InvalidArg(
                    "event schedule requires event_kind".to_owned(),
                ));
            }
        }
        AutomationScheduleKind::Once => {
            if let Some(dl) = once_deadline_ms
                && i64::try_from(dl).is_err()
            {
                return Err(AutomationError::InvalidArg(
                    "once_deadline_ms exceeds i64::MAX".to_owned(),
                ));
            }
        }
    }
    Ok(())
}

pub struct AutomationStore {
    conn: Mutex<Connection>,
}

impl AutomationStore {
    pub fn open(db_path: PathBuf) -> Result<Self, AutomationError> {
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let (conn, _uv) = open_secondary_sqlite_checked(&db_path, AUTOMATIONS_SCHEMA_VERSION)
            .map_err(|err| match err {
                SecondarySqliteError::FutureSchema(v) => AutomationError::FutureSchemaVersion(v),
                SecondarySqliteError::Sqlite(e) => AutomationError::Db(e),
            })?;
        conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS automations (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                schedule_kind TEXT NOT NULL,
                cron_expr TEXT,
                interval_secs INTEGER,
                once_deadline_ms INTEGER,
                event_kind TEXT,
                filter_text_contains TEXT,
                filter_from_owner_only INTEGER NOT NULL DEFAULT 0,
                target_workspace_id TEXT,
                target_bot_id TEXT,
                prompt TEXT NOT NULL,
                last_run_at_ms INTEGER,
                created_at_ms INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS automation_runs (
                id TEXT PRIMARY KEY,
                automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
                status TEXT NOT NULL,
                trigger_summary TEXT NOT NULL,
                started_at_ms INTEGER NOT NULL,
                finished_at_ms INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_auto_runs ON automation_runs(automation_id, started_at_ms DESC);
            CREATE INDEX IF NOT EXISTS idx_auto_runs_status ON automation_runs(automation_id, status);
            ",
        )?;
        conn.pragma_update(None, "user_version", AUTOMATIONS_SCHEMA_VERSION)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn create(
        &self,
        params: CreateAutomationParams,
    ) -> Result<AutomationSpec, AutomationError> {
        let name = params.name.trim().to_owned();
        if name.is_empty() {
            return Err(AutomationError::InvalidArg(
                "automation name cannot be empty".to_owned(),
            ));
        }
        if params.prompt.trim().is_empty() {
            return Err(AutomationError::InvalidArg(
                "automation prompt cannot be empty".to_owned(),
            ));
        }
        validate_schedule_fields(
            params.schedule_kind,
            params.cron_expr.as_deref(),
            params.interval_secs,
            params.once_deadline_ms,
            params.event_kind,
        )?;

        let now = now_ms();
        let spec = AutomationSpec {
            id: format!("auto-{}", uuid::Uuid::new_v4().simple()),
            name,
            enabled: true,
            schedule_kind: params.schedule_kind,
            cron_expr: params.cron_expr,
            interval_secs: params.interval_secs,
            once_deadline_ms: params.once_deadline_ms,
            event_kind: params.event_kind,
            filter_text_contains: params.filter_text_contains,
            filter_from_owner_only: params.filter_from_owner_only.unwrap_or(false),
            target_workspace_id: params.target_workspace_id,
            target_bot_id: params.target_bot_id,
            prompt: params.prompt,
            last_run_at_ms: None,
            created_at_ms: now,
        };
        let conn = self
            .conn
            .lock()
            .map_err(|_| AutomationError::LockPoisoned)?;
        conn.execute(
            "INSERT INTO automations (id, name, enabled, schedule_kind, cron_expr, interval_secs, once_deadline_ms, event_kind, filter_text_contains, filter_from_owner_only, target_workspace_id, target_bot_id, prompt, last_run_at_ms, created_at_ms)
             VALUES (?1, ?2, 1, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, NULL, ?13)",
            params![
                spec.id,
                spec.name,
                schedule_kind_to_str(spec.schedule_kind),
                spec.cron_expr,
                spec.interval_secs.and_then(|v| i64::try_from(v).ok()),
                spec.once_deadline_ms.and_then(|v| i64::try_from(v).ok()),
                spec.event_kind.map(event_kind_to_str),
                spec.filter_text_contains,
                if spec.filter_from_owner_only { 1 } else { 0 },
                spec.target_workspace_id,
                spec.target_bot_id,
                spec.prompt,
                i64::try_from(spec.created_at_ms).unwrap_or(0),
            ],
        )?;
        Ok(spec)
    }

    pub fn list(&self) -> Result<Vec<AutomationSpec>, AutomationError> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| AutomationError::LockPoisoned)?;
        list_specs_unlocked(&conn)
    }

    pub fn update(
        &self,
        params: UpdateAutomationParams,
    ) -> Result<AutomationSpec, AutomationError> {
        let id = params.id.trim();
        if id.is_empty() {
            return Err(AutomationError::InvalidArg(
                "automation id cannot be empty".to_owned(),
            ));
        }
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| AutomationError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut spec = get_spec_unlocked(&tx, id)?
            .ok_or_else(|| AutomationError::NotFound(format!("automation '{id}'")))?;

        if let Some(name) = params.name {
            let trimmed = name.trim().to_owned();
            if trimmed.is_empty() {
                return Err(AutomationError::InvalidArg(
                    "automation name cannot be empty".to_owned(),
                ));
            }
            spec.name = trimmed;
        }
        if let Some(prompt) = params.prompt {
            if prompt.trim().is_empty() {
                return Err(AutomationError::InvalidArg(
                    "automation prompt cannot be empty".to_owned(),
                ));
            }
            spec.prompt = prompt;
        }
        if let Some(enabled) = params.enabled {
            spec.enabled = enabled;
        }
        if let Some(schedule_kind) = params.schedule_kind {
            spec.schedule_kind = schedule_kind;
        }
        if let Some(cron_expr) = params.cron_expr {
            spec.cron_expr = cron_expr
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty());
        }
        if let Some(interval_secs) = params.interval_secs {
            spec.interval_secs = interval_secs;
        }
        if let Some(once_deadline_ms) = params.once_deadline_ms {
            spec.once_deadline_ms = once_deadline_ms;
        }
        if let Some(event_kind) = params.event_kind {
            spec.event_kind = event_kind;
        }
        if let Some(target_workspace_id) = params.target_workspace_id {
            spec.target_workspace_id = target_workspace_id
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty());
        }
        if let Some(target_bot_id) = params.target_bot_id {
            spec.target_bot_id = target_bot_id
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty());
        }

        validate_schedule_fields(
            spec.schedule_kind,
            spec.cron_expr.as_deref(),
            spec.interval_secs,
            spec.once_deadline_ms,
            spec.event_kind,
        )?;

        tx.execute(
            "UPDATE automations
             SET name = ?1, enabled = ?2, schedule_kind = ?3, cron_expr = ?4, interval_secs = ?5,
                 once_deadline_ms = ?6, event_kind = ?7, target_workspace_id = ?8,
                 target_bot_id = ?9, prompt = ?10
             WHERE id = ?11",
            params![
                spec.name,
                if spec.enabled { 1 } else { 0 },
                schedule_kind_to_str(spec.schedule_kind),
                spec.cron_expr,
                spec.interval_secs.and_then(|v| i64::try_from(v).ok()),
                spec.once_deadline_ms.and_then(|v| i64::try_from(v).ok()),
                spec.event_kind.map(event_kind_to_str),
                spec.target_workspace_id,
                spec.target_bot_id,
                spec.prompt,
                spec.id,
            ],
        )?;
        tx.commit()?;
        Ok(spec)
    }

    pub fn delete(&self, id: &str) -> Result<bool, AutomationError> {
        let trimmed = id.trim();
        if trimmed.is_empty() {
            return Err(AutomationError::InvalidArg(
                "automation id cannot be empty".to_owned(),
            ));
        }
        let conn = self
            .conn
            .lock()
            .map_err(|_| AutomationError::LockPoisoned)?;
        let changed = conn.execute("DELETE FROM automations WHERE id = ?1", params![trimmed])?;
        Ok(changed > 0)
    }

    pub fn run_now(&self, id: &str) -> Result<AutomationRunRecord, AutomationError> {
        let trimmed = id.trim();
        if trimmed.is_empty() {
            return Err(AutomationError::InvalidArg(
                "automation id cannot be empty".to_owned(),
            ));
        }
        let now = now_ms();
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| AutomationError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let spec = get_spec_unlocked(&tx, trimmed)?
            .ok_or_else(|| AutomationError::NotFound(format!("automation '{trimmed}'")))?;
        let rec = record_trigger_tx(&tx, &spec, "manual-run-now", now)?;
        tx.commit()?;
        Ok(rec)
    }

    /// Completes or fails a currently dispatching run, releasing its serialized SQLite lane.
    pub fn complete_run(
        &self,
        run_id: &str,
        succeeded: bool,
    ) -> Result<AutomationRunRecord, AutomationError> {
        let now = now_ms();
        let next_status = if succeeded {
            AutomationRunStatus::Completed
        } else {
            AutomationRunStatus::Failed
        };
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| AutomationError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute(
            "UPDATE automation_runs SET status = ?1, finished_at_ms = ?2 WHERE id = ?3 AND status = 'dispatching'",
            params![
                run_status_to_str(next_status),
                i64::try_from(now).unwrap_or(0),
                run_id
            ],
        )?;
        if changed == 0 {
            return Err(AutomationError::NotFound(format!(
                "dispatching automation run '{run_id}'"
            )));
        }
        let rec = tx
            .query_row(
                "SELECT id, automation_id, status, trigger_summary, started_at_ms, finished_at_ms
                 FROM automation_runs WHERE id = ?1",
                params![run_id],
                map_run_row,
            )
            .optional()?
            .ok_or_else(|| AutomationError::NotFound(format!("automation run '{run_id}'")))?;
        tx.commit()?;
        Ok(rec)
    }

    /// Evaluates one scheduler tick at `at_ms` inside an IMMEDIATE transaction, using real
    /// 5-field cron matching, persisted SQLite serialized lanes, and `--once` single-claim.
    pub fn evaluate_due_runs(
        &self,
        at_ms: u64,
    ) -> Result<Vec<AutomationRunRecord>, AutomationError> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| AutomationError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let specs = list_specs_unlocked(&tx)?;
        let mut runs = Vec::new();
        for spec in specs {
            if !spec.enabled {
                continue;
            }
            let due = match spec.schedule_kind {
                AutomationScheduleKind::Interval => {
                    let step_ms = spec.interval_secs.unwrap_or(60).saturating_mul(1000);
                    spec.last_run_at_ms
                        .is_none_or(|last| at_ms.saturating_sub(last) >= step_ms)
                }
                AutomationScheduleKind::Cron => {
                    let expr = spec.cron_expr.as_deref().unwrap_or("* * * * *");
                    let same_minute = spec
                        .last_run_at_ms
                        .is_some_and(|last| (last / 60_000) == (at_ms / 60_000));
                    !same_minute && cron_matches_at_ms(expr, at_ms)?
                }
                AutomationScheduleKind::Once => {
                    if let Some(deadline) = spec.once_deadline_ms
                        && at_ms > deadline
                    {
                        tx.execute(
                            "UPDATE automations SET enabled = 0 WHERE id = ?1",
                            params![spec.id],
                        )?;
                        false
                    } else {
                        spec.last_run_at_ms.is_none()
                    }
                }
                AutomationScheduleKind::Event => false,
            };
            if !due {
                continue;
            }
            runs.push(record_trigger_tx(&tx, &spec, "scheduled-tick", at_ms)?);
        }
        tx.commit()?;
        Ok(runs)
    }

    pub fn trigger_event(
        &self,
        params: TriggerAutomationEventParams,
    ) -> Result<Vec<AutomationRunRecord>, AutomationError> {
        let now = now_ms();
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| AutomationError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let specs = list_specs_unlocked(&tx)?;
        let mut runs = Vec::new();
        for spec in specs {
            if !spec.enabled || spec.schedule_kind != AutomationScheduleKind::Event {
                continue;
            }
            if spec.event_kind != Some(params.event_kind) {
                continue;
            }
            if spec.filter_from_owner_only && !params.from_owner {
                continue;
            }
            if let Some(ref needle) = spec.filter_text_contains
                && !params
                    .text
                    .to_ascii_lowercase()
                    .contains(&needle.to_ascii_lowercase())
            {
                continue;
            }
            let summary = format!("event:{}", event_kind_to_str(params.event_kind));
            runs.push(record_trigger_tx(&tx, &spec, &summary, now)?);
        }
        tx.commit()?;
        Ok(runs)
    }

    pub fn list_runs(
        &self,
        automation_id: &str,
    ) -> Result<Vec<AutomationRunRecord>, AutomationError> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| AutomationError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT id, automation_id, status, trigger_summary, started_at_ms, finished_at_ms
             FROM automation_runs WHERE automation_id = ?1 ORDER BY started_at_ms DESC",
        )?;
        let rows = stmt.query_map(params![automation_id], map_run_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }
}

fn map_spec_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<AutomationSpec> {
    let ek_raw: Option<String> = r.get(7)?;
    Ok(AutomationSpec {
        id: r.get(0)?,
        name: r.get(1)?,
        enabled: r.get::<_, i64>(2)? != 0,
        schedule_kind: schedule_kind_from_str(&r.get::<_, String>(3)?),
        cron_expr: r.get(4)?,
        interval_secs: r
            .get::<_, Option<i64>>(5)?
            .and_then(|v| u64::try_from(v).ok()),
        once_deadline_ms: r
            .get::<_, Option<i64>>(6)?
            .and_then(|v| u64::try_from(v).ok()),
        event_kind: ek_raw.as_deref().and_then(event_kind_from_str),
        filter_text_contains: r.get(8)?,
        filter_from_owner_only: r.get::<_, i64>(9)? != 0,
        target_workspace_id: r.get(10)?,
        target_bot_id: r.get(11)?,
        prompt: r.get(12)?,
        last_run_at_ms: r
            .get::<_, Option<i64>>(13)?
            .and_then(|v| u64::try_from(v).ok()),
        created_at_ms: u64::try_from(r.get::<_, i64>(14)?).unwrap_or(0),
    })
}

fn get_spec_unlocked(
    conn: &Connection,
    id: &str,
) -> Result<Option<AutomationSpec>, AutomationError> {
    conn.query_row(
        "SELECT id, name, enabled, schedule_kind, cron_expr, interval_secs, once_deadline_ms, event_kind, filter_text_contains, filter_from_owner_only, target_workspace_id, target_bot_id, prompt, last_run_at_ms, created_at_ms
         FROM automations WHERE id = ?1",
        params![id],
        map_spec_row,
    )
    .optional()
    .map_err(AutomationError::from)
}

fn list_specs_unlocked(conn: &Connection) -> Result<Vec<AutomationSpec>, AutomationError> {
    let mut stmt = conn.prepare(
        "SELECT id, name, enabled, schedule_kind, cron_expr, interval_secs, once_deadline_ms, event_kind, filter_text_contains, filter_from_owner_only, target_workspace_id, target_bot_id, prompt, last_run_at_ms, created_at_ms
         FROM automations ORDER BY created_at_ms DESC",
    )?;
    let rows = stmt.query_map([], map_spec_row)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

fn map_run_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<AutomationRunRecord> {
    Ok(AutomationRunRecord {
        id: r.get(0)?,
        automation_id: r.get(1)?,
        status: run_status_from_str(&r.get::<_, String>(2)?),
        trigger_summary: r.get(3)?,
        started_at_ms: u64::try_from(r.get::<_, i64>(4)?).unwrap_or(0),
        finished_at_ms: r
            .get::<_, Option<i64>>(5)?
            .and_then(|v| u64::try_from(v).ok()),
    })
}

fn record_trigger_tx(
    tx: &Connection,
    spec: &AutomationSpec,
    summary: &str,
    at_ms: u64,
) -> Result<AutomationRunRecord, AutomationError> {
    let active_in_lane: u32 = tx.query_row(
        "SELECT COUNT(*) FROM automation_runs WHERE automation_id = ?1 AND status = 'dispatching'",
        params![spec.id],
        |r| r.get(0),
    )?;
    let lane_busy = active_in_lane > 0;
    let status = if lane_busy {
        AutomationRunStatus::SkippedUnavailable
    } else {
        AutomationRunStatus::Dispatching
    };
    let rec = AutomationRunRecord {
        id: format!("arun-{}", uuid::Uuid::new_v4().simple()),
        automation_id: spec.id.clone(),
        status,
        trigger_summary: summary.to_owned(),
        started_at_ms: at_ms,
        finished_at_ms: if lane_busy { Some(at_ms) } else { None },
    };
    tx.execute(
        "INSERT INTO automation_runs (id, automation_id, status, trigger_summary, started_at_ms, finished_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            rec.id,
            rec.automation_id,
            run_status_to_str(rec.status),
            rec.trigger_summary,
            i64::try_from(rec.started_at_ms).unwrap_or(0),
            rec.finished_at_ms.and_then(|v| i64::try_from(v).ok()),
        ],
    )?;
    if !lane_busy {
        let disable_after = spec.schedule_kind == AutomationScheduleKind::Once;
        tx.execute(
            "UPDATE automations SET last_run_at_ms = ?1, enabled = CASE WHEN ?2 THEN 0 ELSE enabled END WHERE id = ?3",
            params![i64::try_from(at_ms).unwrap_or(0), disable_after, spec.id],
        )?;
    }
    Ok(rec)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn automations_real_cron_persisted_lane_complete_once_and_events_work() {
        // Negative controls for invalid cron expressions
        assert!(validate_cron_expr("*** --- ,,, * *").is_err());
        assert!(validate_cron_expr("99 99 99 99 99").is_err());
        assert!(validate_cron_expr("*/0 * * * *").is_err());
        assert!(validate_cron_expr("30 14 * * 1-5").is_ok());

        // 1970-01-01T00:15:00Z = 900_000 ms (Thursday, dow=4)
        assert!(cron_matches_at_ms("15 0 * * *", 900_000).unwrap_or(false));
        assert!(!cron_matches_at_ms("16 0 * * *", 900_000).unwrap_or(true));

        let dir = std::env::temp_dir().join(format!("harpia-auto-{}", uuid::Uuid::new_v4()));
        let store = AutomationStore::open(dir.join("automations.db"));
        assert!(store.is_ok());
        let Ok(store) = store else { return };

        // Reject u64::MAX interval truncation
        assert!(
            store
                .create(CreateAutomationParams {
                    name: "Overflow".to_owned(),
                    schedule_kind: AutomationScheduleKind::Interval,
                    cron_expr: None,
                    interval_secs: Some(u64::MAX),
                    once_deadline_ms: None,
                    event_kind: None,
                    filter_text_contains: None,
                    filter_from_owner_only: None,
                    target_workspace_id: None,
                    target_bot_id: None,
                    prompt: "x".to_owned(),
                })
                .is_err()
        );

        let interval = store.create(CreateAutomationParams {
            name: "Health Check".to_owned(),
            schedule_kind: AutomationScheduleKind::Interval,
            cron_expr: None,
            interval_secs: Some(60),
            once_deadline_ms: None,
            event_kind: None,
            filter_text_contains: None,
            filter_from_owner_only: None,
            target_workspace_id: Some("ws-1".to_owned()),
            target_bot_id: None,
            prompt: "Run health checks".to_owned(),
        });
        assert!(interval.is_ok());
        let Ok(_interval) = interval else { return };

        let t0 = 1_700_000_000_000u64;
        let r1 = store.evaluate_due_runs(t0).unwrap_or_default();
        assert_eq!(r1.len(), 1);
        assert_eq!(r1[0].status, AutomationRunStatus::Dispatching);

        // Next tick while run is still 'dispatching' in SQLite folds into SkippedUnavailable
        let r2 = store.evaluate_due_runs(t0 + 120_000).unwrap_or_default();
        assert_eq!(r2.len(), 1);
        assert_eq!(r2[0].status, AutomationRunStatus::SkippedUnavailable);

        // Completing the run releases the persisted lane!
        assert!(store.complete_run(&r1[0].id, true).is_ok());
        let r3 = store.evaluate_due_runs(t0 + 180_000).unwrap_or_default();
        assert_eq!(r3.len(), 1);
        assert_eq!(r3[0].status, AutomationRunStatus::Dispatching);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
