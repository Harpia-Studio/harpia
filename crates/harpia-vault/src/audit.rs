use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use harpia_protocol::AuditEntryRecord;
use thiserror::Error;

use crate::sealing::{
    HostSecretStore, SealingError, check_regular_file_present, non_empty_parent, set_dir_mode_0700,
    set_file_mode_0600, sync_dir,
};

const AUDIT_AAD: &str = "harpia-sealed-audit-line-v1";
const MAX_AUDIT_FILE_BYTES: u64 = 1024 * 1024;
const MAX_AUDIT_GENERATIONS: usize = 3;

#[derive(Debug, Error)]
pub enum AuditError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("sealing error: {0}")]
    Sealing(#[from] SealingError),
    #[error("serialization error: {0}")]
    Serde(#[from] serde_json::Error),
    #[error("audit integrity error (tampered or corrupt log): {0}")]
    Tampered(String),
    #[error("audit lock poisoned")]
    LockPoisoned,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// Two-phase append-only encrypted NDJSON audit log:
/// 1. `record_started` writes + fsyncs BEFORE unsealing any secret (fails closed on I/O error).
/// 2. `record_outcome` appends the outcome line after execution.
/// 3. `list_recent` verifies integrity of every line (failing closed on tamper/corruption)
///    and deduplicates by `use_id`, surfacing orphaned `started` entries on crash.
pub struct SealedAuditLog {
    path: PathBuf,
    sealer: Arc<HostSecretStore>,
    lock: Mutex<()>,
}

impl SealedAuditLog {
    pub fn new(vault_dir: &Path, sealer: Arc<HostSecretStore>) -> Self {
        Self {
            path: vault_dir.join("sealed-audit.ndjson"),
            sealer,
            lock: Mutex::new(()),
        }
    }

    fn rotated_path(&self, generation: usize) -> PathBuf {
        let mut name = self.path.as_os_str().to_os_string();
        name.push(format!(".{generation}"));
        PathBuf::from(name)
    }

    pub fn record_started(
        &self,
        kind: &str,
        subject: &str,
        action: &str,
        detail: Option<String>,
    ) -> Result<String, AuditError> {
        let use_id = format!("use-{}", uuid::Uuid::new_v4().simple());
        let entry = AuditEntryRecord {
            use_id: use_id.clone(),
            kind: kind.to_owned(),
            subject: subject.to_owned(),
            action: action.to_owned(),
            status: "started".to_owned(),
            detail,
            timestamp_ms: now_ms(),
        };
        self.append_sealed_entry(&entry)?;
        Ok(use_id)
    }

    pub fn record_outcome(
        &self,
        use_id: &str,
        kind: &str,
        subject: &str,
        action: &str,
        status: &str,
        detail: Option<String>,
    ) -> Result<(), AuditError> {
        let entry = AuditEntryRecord {
            use_id: use_id.to_owned(),
            kind: kind.to_owned(),
            subject: subject.to_owned(),
            action: action.to_owned(),
            status: status.to_owned(),
            detail,
            timestamp_ms: now_ms(),
        };
        self.append_sealed_entry(&entry)
    }

    fn rotate_unlocked(&self, parent: &Path) -> Result<(), AuditError> {
        for generation in (1..MAX_AUDIT_GENERATIONS).rev() {
            let src = self.rotated_path(generation);
            let dst = self.rotated_path(generation + 1);
            if check_regular_file_present(&src)? {
                fs::rename(&src, &dst)?;
            }
        }
        if check_regular_file_present(&self.path)? {
            fs::rename(&self.path, self.rotated_path(1))?;
            sync_dir(parent)?;
        }
        Ok(())
    }

    fn append_sealed_entry(&self, entry: &AuditEntryRecord) -> Result<(), AuditError> {
        let _guard = self.lock.lock().map_err(|_| AuditError::LockPoisoned)?;
        let parent = non_empty_parent(&self.path);
        fs::create_dir_all(parent)?;
        set_dir_mode_0700(parent)?;

        if check_regular_file_present(&self.path)?
            && fs::metadata(&self.path)?.len() >= MAX_AUDIT_FILE_BYTES
        {
            self.rotate_unlocked(parent)?;
        }

        let json = serde_json::to_vec(entry)?;
        let sealed = self.sealer.seal(&json, AUDIT_AAD)?;
        let line = format!("{sealed}\n");

        let mut opts = OpenOptions::new();
        opts.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&self.path)?;
        file.write_all(line.as_bytes())?;
        file.sync_all()?;
        drop(file);
        set_file_mode_0600(&self.path)?;
        sync_dir(parent)?;
        Ok(())
    }

    pub fn list_recent(&self, limit: usize) -> Result<Vec<AuditEntryRecord>, AuditError> {
        let _guard = self.lock.lock().map_err(|_| AuditError::LockPoisoned)?;
        let mut by_id: HashMap<String, AuditEntryRecord> = HashMap::new();

        // Read oldest generation -> newest primary so outcome lines overwrite started lines.
        let mut paths: Vec<PathBuf> = (1..=MAX_AUDIT_GENERATIONS)
            .rev()
            .map(|g| self.rotated_path(g))
            .collect();
        paths.push(self.path.clone());

        for p in paths {
            if !check_regular_file_present(&p)? {
                continue;
            }
            let raw = fs::read_to_string(&p)?;
            for (idx, line) in raw.lines().enumerate() {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let pt = self.sealer.unseal(trimmed, AUDIT_AAD).map_err(|e| {
                    AuditError::Tampered(format!(
                        "{}:{} failed authentication: {e}",
                        p.display(),
                        idx + 1
                    ))
                })?;
                let rec: AuditEntryRecord = serde_json::from_slice(&pt).map_err(|e| {
                    AuditError::Tampered(format!("{}:{} invalid JSON: {e}", p.display(), idx + 1))
                })?;
                by_id.insert(rec.use_id.clone(), rec);
            }
        }

        let mut entries: Vec<AuditEntryRecord> = by_id.into_values().collect();
        entries.sort_by_key(|a| std::cmp::Reverse(a.timestamp_ms));
        entries.truncate(limit.clamp(1, 500));
        Ok(entries)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_phase_sealed_audit_log_deduplicates_and_fails_closed_on_tamper() {
        let dir = std::env::temp_dir().join(format!("harpia-audit-{}", uuid::Uuid::new_v4()));
        let sealer_res = HostSecretStore::open(&dir);
        assert!(sealer_res.is_ok());
        let Ok(sealer) = sealer_res else { return };
        let log = SealedAuditLog::new(&dir, Arc::new(sealer));

        let id1 = log.record_started("cli", "aws-prod", "s3 ls", None);
        assert!(id1.is_ok());
        let Ok(id1) = id1 else { return };
        assert!(
            log.record_outcome("use-crash", "cli", "gh-work", "pr list", "started", None)
                .is_ok()
        );
        assert!(
            log.record_outcome(
                &id1,
                "cli",
                "aws-prod",
                "s3 ls",
                "succeeded",
                Some("exit 0".to_owned())
            )
            .is_ok()
        );

        let audit_file = dir.join("sealed-audit.ndjson");
        let raw = fs::read_to_string(&audit_file).unwrap_or_default();
        assert!(!raw.contains("aws-prod"));
        assert!(!raw.contains("s3 ls"));

        let recent = log.list_recent(10);
        assert!(recent.is_ok());
        if let Ok(list) = recent {
            assert_eq!(list.len(), 2);
            assert!(
                list.iter()
                    .any(|e| e.use_id == id1 && e.status == "succeeded")
            );
            assert!(
                list.iter()
                    .any(|e| e.use_id == "use-crash" && e.status == "started")
            );
        }

        // Tampering with the audit log MUST fail closed instead of silently skipping
        assert!(fs::write(&audit_file, format!("{raw}tampered-line\n")).is_ok());
        assert!(matches!(log.list_recent(10), Err(AuditError::Tampered(_))));

        let _ = fs::remove_dir_all(&dir);
    }
}
