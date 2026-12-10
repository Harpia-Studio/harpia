use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use harpia_protocol::{AuditEntryRecord, AuditIntegrityReport};
use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha384;
use subtle::ConstantTimeEq;
use thiserror::Error;

use crate::pqc::{CTX_AUDIT_CHECKPOINT, HostPqcIdentity, HybridSignature, PqcError};
use crate::sealing::{
    HostSecretStore, SealingError, VaultCipher, VaultDomain, check_regular_file_present,
    non_empty_parent, set_dir_mode_0700, set_file_mode_0600, sync_dir, write_atomic_owner_only,
};

type HmacSha384 = Hmac<Sha384>;

const AUDIT_AAD_V1: &str = "harpia-sealed-audit-line-v1";
const AUDIT_AAD_V2_PREFIX: &str = "harpia-sealed-audit-line-v2";
const ANCHOR_FILENAME: &str = "vault-audit-anchor.json";
const MAX_AUDIT_FILE_BYTES: u64 = 1024 * 1024;
const MAX_AUDIT_GENERATIONS: usize = 3;
const GENESIS_MAC_HEX: &str = "000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000";

#[derive(Debug, Error)]
pub enum AuditError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("sealing error: {0}")]
    Sealing(#[from] SealingError),
    #[error("pqc error: {0}")]
    Pqc(#[from] PqcError),
    #[error("serialization error: {0}")]
    Serde(#[from] serde_json::Error),
    #[error("audit integrity error (tampered or corrupt log): {0}")]
    Tampered(String),
    #[error("audit lock poisoned")]
    LockPoisoned,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChainedAuditLine {
    seq: u64,
    prev_mac_hex: String,
    entry_mac_hex: String,
    entry: AuditEntryRecord,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AuditAnchorPayload {
    version: u8,
    retained_oldest_seq: u64,
    retained_oldest_prev_mac_hex: String,
    head_seq: u64,
    head_mac_hex: String,
    updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SignedAuditAnchor {
    payload: AuditAnchorPayload,
    signature: HybridSignature,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn compute_entry_mac_hex(
    mac_key: &[u8; 32],
    seq: u64,
    prev_mac_hex: &str,
    entry: &AuditEntryRecord,
) -> Result<String, AuditError> {
    let entry_json = serde_json::to_vec(entry)?;
    let mut mac = HmacSha384::new_from_slice(mac_key)
        .map_err(|_| AuditError::Tampered("invalid audit MAC key".to_owned()))?;
    mac.update(b"harpia-audit-chain-v2\0");
    mac.update(&seq.to_le_bytes());
    mac.update(prev_mac_hex.as_bytes());
    mac.update(b"\0");
    mac.update(&entry_json);
    let tag = mac.finalize().into_bytes();
    Ok(hex_encode(&tag))
}

/// Two-phase append-only encrypted NDJSON audit log with tamper-evident HMAC-SHA384 hash chain
/// and rotation-safe Post-Quantum Hybrid Signed Anchor (Ed25519 + ML-DSA-65).
///
/// 1. `record_started` writes + fsyncs BEFORE unsealing any secret (fails closed on I/O error).
/// 2. `record_outcome` appends the outcome line after execution.
/// 3. `verify_integrity` verifies the PQC hybrid signature on `vault-audit-anchor.json`,
///    validates monotonic `seq` + HMAC-SHA384 chain continuity across all retained generations,
///    and detects truncation, deletion, reordering, or tampering.
pub struct SealedAuditLog {
    path: PathBuf,
    anchor_path: PathBuf,
    sealer: Arc<HostSecretStore>,
    pqc_identity: Option<Arc<HostPqcIdentity>>,
    lock: Mutex<()>,
}

impl SealedAuditLog {
    pub fn new(vault_dir: &Path, sealer: Arc<HostSecretStore>) -> Self {
        Self {
            path: vault_dir.join("sealed-audit.ndjson"),
            anchor_path: vault_dir.join(ANCHOR_FILENAME),
            sealer,
            pqc_identity: None,
            lock: Mutex::new(()),
        }
    }

    pub fn with_pqc_identity(
        vault_dir: &Path,
        sealer: Arc<HostSecretStore>,
        pqc_identity: Arc<HostPqcIdentity>,
    ) -> Self {
        Self {
            path: vault_dir.join("sealed-audit.ndjson"),
            anchor_path: vault_dir.join(ANCHOR_FILENAME),
            sealer,
            pqc_identity: Some(pqc_identity),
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

    /// Convenience single-shot audit event for non-subprocess vault mutations (secret/key/lease/policy).
    pub fn record_event(
        &self,
        kind: &str,
        subject: &str,
        action: &str,
        status: &str,
        detail: Option<String>,
    ) -> Result<(), AuditError> {
        let use_id = format!("evt-{}", uuid::Uuid::new_v4().simple());
        self.record_outcome(&use_id, kind, subject, action, status, detail)
    }

    fn retained_paths(&self) -> Vec<PathBuf> {
        let mut paths: Vec<PathBuf> = (1..=MAX_AUDIT_GENERATIONS)
            .rev()
            .map(|g| self.rotated_path(g))
            .collect();
        paths.push(self.path.clone());
        paths
    }

    fn load_anchor_unlocked(&self) -> Result<Option<SignedAuditAnchor>, AuditError> {
        if !check_regular_file_present(&self.anchor_path)? {
            return Ok(None);
        }
        let raw = fs::read(&self.anchor_path)?;
        let anchor: SignedAuditAnchor = serde_json::from_slice(&raw)
            .map_err(|e| AuditError::Tampered(format!("corrupt audit anchor: {e}")))?;
        if anchor.payload.version != 2 {
            return Err(AuditError::Tampered(format!(
                "unsupported audit anchor version {}",
                anchor.payload.version
            )));
        }
        if anchor.payload.head_seq > 0
            && anchor.payload.head_seq < anchor.payload.retained_oldest_seq
        {
            return Err(AuditError::Tampered(
                "audit anchor head_seq precedes retained_oldest_seq".to_owned(),
            ));
        }
        if let Some(ref pqc) = self.pqc_identity {
            let payload_bytes = serde_json::to_vec(&anchor.payload)?;
            pqc.verify_hybrid(CTX_AUDIT_CHECKPOINT, &payload_bytes, &anchor.signature)
                .map_err(|e| {
                    AuditError::Tampered(format!("audit anchor PQC signature invalid: {e}"))
                })?;
        }
        Ok(Some(anchor))
    }

    fn save_anchor_unlocked(&self, payload: &AuditAnchorPayload) -> Result<(), AuditError> {
        let Some(ref pqc) = self.pqc_identity else {
            return Ok(());
        };
        let payload_bytes = serde_json::to_vec(payload)?;
        let signature = pqc.sign_hybrid(CTX_AUDIT_CHECKPOINT, &payload_bytes)?;
        let signed = SignedAuditAnchor {
            payload: payload.clone(),
            signature,
        };
        let encoded = serde_json::to_vec_pretty(&signed)?;
        write_atomic_owner_only(&self.anchor_path, &encoded)?;
        Ok(())
    }

    fn decode_line(
        &self,
        line: &str,
        path: &Path,
        line_no: usize,
    ) -> Result<DecodedLine, AuditError> {
        // Try v2 chained envelope first (Audit domain).
        if let Ok(pt) = self
            .sealer
            .unseal_in_domain(line, AUDIT_AAD_V2_PREFIX, VaultDomain::Audit)
        {
            let chained: ChainedAuditLine = serde_json::from_slice(&pt).map_err(|e| {
                AuditError::Tampered(format!("{}:{line_no} invalid v2 JSON: {e}", path.display()))
            })?;
            return Ok(DecodedLine::V2(chained));
        }

        // Fallback to legacy v1 unchained line.
        let pt = self.sealer.unseal(line, AUDIT_AAD_V1).map_err(|e| {
            AuditError::Tampered(format!(
                "{}:{line_no} failed authentication: {e}",
                path.display()
            ))
        })?;
        let rec: AuditEntryRecord = serde_json::from_slice(&pt).map_err(|e| {
            AuditError::Tampered(format!("{}:{line_no} invalid v1 JSON: {e}", path.display()))
        })?;
        Ok(DecodedLine::V1(rec))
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

    fn find_oldest_retained_v2_unlocked(&self) -> Result<Option<(u64, String)>, AuditError> {
        for p in self.retained_paths() {
            if !check_regular_file_present(&p)? {
                continue;
            }
            let raw = fs::read_to_string(&p)?;
            for (idx, line) in raw.lines().enumerate() {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let DecodedLine::V2(chained) = self.decode_line(trimmed, &p, idx + 1)? {
                    return Ok(Some((chained.seq, chained.prev_mac_hex)));
                }
            }
        }
        Ok(None)
    }

    fn append_sealed_entry(&self, entry: &AuditEntryRecord) -> Result<(), AuditError> {
        let _guard = self.lock.lock().map_err(|_| AuditError::LockPoisoned)?;
        let parent = non_empty_parent(&self.path);
        fs::create_dir_all(parent)?;
        set_dir_mode_0700(parent)?;

        let existing_anchor = self.load_anchor_unlocked()?;
        if self.pqc_identity.is_some()
            && existing_anchor.is_none()
            && self.find_oldest_retained_v2_unlocked()?.is_some()
        {
            return Err(AuditError::Tampered(
                "missing signed audit anchor for existing v2 audit log".to_owned(),
            ));
        }
        let (prev_seq, prev_mac_hex, mut oldest_seq, mut oldest_prev_mac) = match existing_anchor {
            Some(a) => (
                a.payload.head_seq,
                a.payload.head_mac_hex,
                a.payload.retained_oldest_seq,
                a.payload.retained_oldest_prev_mac_hex,
            ),
            None => {
                // When operating without a PQC identity (unit tests / legacy callers),
                // continue the hash chain from the last retained v2 entry if present.
                let mut last = (0u64, GENESIS_MAC_HEX.to_owned());
                for p in self.retained_paths() {
                    if !check_regular_file_present(&p)? {
                        continue;
                    }
                    let raw = fs::read_to_string(&p)?;
                    for (idx, line) in raw.lines().enumerate() {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        if let DecodedLine::V2(chained) = self.decode_line(trimmed, &p, idx + 1)? {
                            last = (chained.seq, chained.entry_mac_hex);
                        }
                    }
                }
                (last.0, last.1, 1u64, GENESIS_MAC_HEX.to_owned())
            }
        };

        let mut rotated = false;
        if check_regular_file_present(&self.path)?
            && fs::metadata(&self.path)?.len() >= MAX_AUDIT_FILE_BYTES
        {
            self.rotate_unlocked(parent)?;
            rotated = true;
        }

        let next_seq = prev_seq.saturating_add(1);
        let mac_key = self.sealer.derive_domain_key(VaultDomain::AuditMac)?;
        let entry_mac_hex = compute_entry_mac_hex(&mac_key, next_seq, &prev_mac_hex, entry)?;

        let chained = ChainedAuditLine {
            seq: next_seq,
            prev_mac_hex,
            entry_mac_hex: entry_mac_hex.clone(),
            entry: entry.clone(),
        };
        let json = serde_json::to_vec(&chained)?;
        let sealed = self.sealer.seal_in_domain(
            &json,
            AUDIT_AAD_V2_PREFIX,
            VaultDomain::Audit,
            VaultCipher::XChaCha20Poly1305,
        )?;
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

        if rotated && let Some((ret_seq, ret_prev)) = self.find_oldest_retained_v2_unlocked()? {
            oldest_seq = ret_seq;
            oldest_prev_mac = ret_prev;
        }

        let anchor_payload = AuditAnchorPayload {
            version: 2,
            retained_oldest_seq: oldest_seq,
            retained_oldest_prev_mac_hex: oldest_prev_mac,
            head_seq: next_seq,
            head_mac_hex: entry_mac_hex,
            updated_at_ms: now_ms(),
        };
        self.save_anchor_unlocked(&anchor_payload)?;
        Ok(())
    }

    /// Verifies the full tamper-evident HMAC-SHA384 hash chain and PQC-signed anchor across
    /// all retained audit log generations.
    pub fn verify_integrity(&self) -> Result<AuditIntegrityReport, AuditError> {
        let _guard = self.lock.lock().map_err(|_| AuditError::LockPoisoned)?;
        let anchor = self.load_anchor_unlocked()?;
        let mac_key = self.sealer.derive_domain_key(VaultDomain::AuditMac)?;

        let mut expected_seq = anchor
            .as_ref()
            .map(|a| a.payload.retained_oldest_seq)
            .unwrap_or(1);
        let mut expected_prev_mac = anchor
            .as_ref()
            .map(|a| a.payload.retained_oldest_prev_mac_hex.clone())
            .unwrap_or_else(|| GENESIS_MAC_HEX.to_owned());

        let mut verified_v2: u64 = 0;
        let mut last_seq: u64 = 0;
        let mut last_mac = expected_prev_mac.clone();

        for p in self.retained_paths() {
            if !check_regular_file_present(&p)? {
                continue;
            }
            let raw = fs::read_to_string(&p)?;
            for (idx, line) in raw.lines().enumerate() {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                match self.decode_line(trimmed, &p, idx + 1)? {
                    DecodedLine::V2(chained) => {
                        if chained.seq != expected_seq {
                            return Err(AuditError::Tampered(format!(
                                "{}:{} sequence gap or reorder (expected seq {}, got {})",
                                p.display(),
                                idx + 1,
                                expected_seq,
                                chained.seq
                            )));
                        }
                        if !bool::from(
                            chained
                                .prev_mac_hex
                                .as_bytes()
                                .ct_eq(expected_prev_mac.as_bytes()),
                        ) {
                            return Err(AuditError::Tampered(format!(
                                "{}:{} hash chain break at seq {}",
                                p.display(),
                                idx + 1,
                                chained.seq
                            )));
                        }
                        let recomputed = compute_entry_mac_hex(
                            &mac_key,
                            chained.seq,
                            &chained.prev_mac_hex,
                            &chained.entry,
                        )?;
                        if !bool::from(
                            recomputed
                                .as_bytes()
                                .ct_eq(chained.entry_mac_hex.as_bytes()),
                        ) {
                            return Err(AuditError::Tampered(format!(
                                "{}:{} HMAC-SHA384 mismatch at seq {}",
                                p.display(),
                                idx + 1,
                                chained.seq
                            )));
                        }
                        expected_seq = chained.seq.saturating_add(1);
                        expected_prev_mac = chained.entry_mac_hex.clone();
                        last_seq = chained.seq;
                        last_mac = chained.entry_mac_hex;
                        verified_v2 = verified_v2.saturating_add(1);
                    }
                    DecodedLine::V1(_) => {
                        if verified_v2 > 0 {
                            return Err(AuditError::Tampered(format!(
                                "{}:{} legacy v1 entry appeared after v2 hash chain started",
                                p.display(),
                                idx + 1
                            )));
                        }
                    }
                }
            }
        }

        if anchor.is_none() && verified_v2 > 0 && self.pqc_identity.is_some() {
            return Err(AuditError::Tampered(
                "missing signed audit anchor for existing v2 audit log".to_owned(),
            ));
        }

        if let Some(ref a) = anchor
            && (last_seq != a.payload.head_seq
                || !bool::from(last_mac.as_bytes().ct_eq(a.payload.head_mac_hex.as_bytes())))
        {
            return Err(AuditError::Tampered(format!(
                "audit log tail truncation detected (anchor head_seq={}, observed={last_seq})",
                a.payload.head_seq
            )));
        }

        Ok(AuditIntegrityReport {
            valid: true,
            verified_entries: verified_v2,
            head_seq: last_seq,
            anchor_signature_verified: anchor.is_some() && self.pqc_identity.is_some(),
            detail: if anchor.is_some() && self.pqc_identity.is_some() {
                format!(
                    "Verified {verified_v2} chained entries up to seq {last_seq} with Ed25519+ML-DSA-65 anchor"
                )
            } else {
                format!("Verified {verified_v2} chained entries up to seq {last_seq}")
            },
        })
    }

    pub fn list_recent(&self, limit: usize) -> Result<Vec<AuditEntryRecord>, AuditError> {
        let _guard = self.lock.lock().map_err(|_| AuditError::LockPoisoned)?;
        let anchor = self.load_anchor_unlocked()?;
        let mac_key = self.sealer.derive_domain_key(VaultDomain::AuditMac)?;

        let mut expected_seq = anchor
            .as_ref()
            .map(|a| a.payload.retained_oldest_seq)
            .unwrap_or(1);
        let mut expected_prev_mac = anchor
            .as_ref()
            .map(|a| a.payload.retained_oldest_prev_mac_hex.clone())
            .unwrap_or_else(|| GENESIS_MAC_HEX.to_owned());
        let mut last_seq: u64 = 0;
        let mut last_mac = expected_prev_mac.clone();

        let mut verified_v2: u64 = 0;
        let mut by_id: HashMap<String, AuditEntryRecord> = HashMap::new();

        for p in self.retained_paths() {
            if !check_regular_file_present(&p)? {
                continue;
            }
            let raw = fs::read_to_string(&p)?;
            for (idx, line) in raw.lines().enumerate() {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                match self.decode_line(trimmed, &p, idx + 1)? {
                    DecodedLine::V2(chained) => {
                        if chained.seq != expected_seq
                            || !bool::from(
                                chained
                                    .prev_mac_hex
                                    .as_bytes()
                                    .ct_eq(expected_prev_mac.as_bytes()),
                            )
                        {
                            return Err(AuditError::Tampered(format!(
                                "{}:{} audit chain continuity violation at seq {}",
                                p.display(),
                                idx + 1,
                                chained.seq
                            )));
                        }
                        let recomputed = compute_entry_mac_hex(
                            &mac_key,
                            chained.seq,
                            &chained.prev_mac_hex,
                            &chained.entry,
                        )?;
                        if !bool::from(
                            recomputed
                                .as_bytes()
                                .ct_eq(chained.entry_mac_hex.as_bytes()),
                        ) {
                            return Err(AuditError::Tampered(format!(
                                "{}:{} HMAC-SHA384 mismatch at seq {}",
                                p.display(),
                                idx + 1,
                                chained.seq
                            )));
                        }
                        expected_seq = chained.seq.saturating_add(1);
                        expected_prev_mac = chained.entry_mac_hex.clone();
                        last_seq = chained.seq;
                        last_mac = chained.entry_mac_hex;
                        verified_v2 = verified_v2.saturating_add(1);
                        by_id.insert(chained.entry.use_id.clone(), chained.entry);
                    }
                    DecodedLine::V1(rec) => {
                        if verified_v2 > 0 {
                            return Err(AuditError::Tampered(format!(
                                "{}:{} legacy v1 entry appeared after v2 hash chain started",
                                p.display(),
                                idx + 1
                            )));
                        }
                        by_id.insert(rec.use_id.clone(), rec);
                    }
                }
            }
        }

        if anchor.is_none() && verified_v2 > 0 && self.pqc_identity.is_some() {
            return Err(AuditError::Tampered(
                "missing signed audit anchor for existing v2 audit log".to_owned(),
            ));
        }

        if let Some(ref a) = anchor
            && (last_seq != a.payload.head_seq
                || !bool::from(last_mac.as_bytes().ct_eq(a.payload.head_mac_hex.as_bytes())))
        {
            return Err(AuditError::Tampered(format!(
                "audit log tail truncation detected (anchor head_seq={}, observed={last_seq})",
                a.payload.head_seq
            )));
        }

        let mut entries: Vec<AuditEntryRecord> = by_id.into_values().collect();
        entries.sort_by_key(|a| std::cmp::Reverse(a.timestamp_ms));
        entries.truncate(limit.clamp(1, 500));
        Ok(entries)
    }
}

enum DecodedLine {
    V1(AuditEntryRecord),
    V2(ChainedAuditLine),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_phase_sealed_audit_log_deduplicates_and_fails_closed_on_tamper_or_truncation() {
        let dir = std::env::temp_dir().join(format!("harpia-audit-{}", uuid::Uuid::new_v4()));
        let sealer_res = HostSecretStore::open(&dir);
        assert!(sealer_res.is_ok());
        let Ok(sealer) = sealer_res else { return };
        let sealer = Arc::new(sealer);
        let pqc_res = HostPqcIdentity::load_or_create(&dir, &sealer);
        assert!(pqc_res.is_ok(), "pqc identity failed");
        let Ok(pqc) = pqc_res else { return };
        let log = SealedAuditLog::with_pqc_identity(&dir, Arc::clone(&sealer), Arc::new(pqc));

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

        // Full PQC-signed anchor + HMAC-SHA384 chain verification MUST succeed.
        let report = log.verify_integrity();
        assert!(report.is_ok());
        if let Ok(r) = report {
            assert!(r.valid);
            assert_eq!(r.verified_entries, 3);
            assert_eq!(r.head_seq, 3);
            assert!(r.anchor_signature_verified);
        }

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

        // Tail truncation (deleting the last line) MUST be detected via signed anchor!
        let lines: Vec<&str> = raw.lines().collect();
        assert_eq!(lines.len(), 3);
        let truncated = format!("{}\n{}\n", lines[0], lines[1]);
        assert!(fs::write(&audit_file, &truncated).is_ok());
        assert!(matches!(
            log.verify_integrity(),
            Err(AuditError::Tampered(_))
        ));
        assert!(matches!(log.list_recent(10), Err(AuditError::Tampered(_))));

        // Reordering lines MUST be detected!
        let reordered = format!("{}\n{}\n{}\n", lines[1], lines[0], lines[2]);
        assert!(fs::write(&audit_file, &reordered).is_ok());
        assert!(matches!(
            log.verify_integrity(),
            Err(AuditError::Tampered(_))
        ));

        // Appending garbage MUST fail closed!
        assert!(fs::write(&audit_file, format!("{raw}tampered-line\n")).is_ok());
        assert!(matches!(log.list_recent(10), Err(AuditError::Tampered(_))));

        // Deleting vault-audit-anchor.json MUST fail closed!
        assert!(fs::write(&audit_file, &raw).is_ok());
        assert!(fs::remove_file(dir.join(ANCHOR_FILENAME)).is_ok());
        assert!(matches!(
            log.verify_integrity(),
            Err(AuditError::Tampered(_))
        ));
        assert!(matches!(log.list_recent(10), Err(AuditError::Tampered(_))));

        let _ = fs::remove_dir_all(&dir);
    }
}
