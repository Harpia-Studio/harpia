use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::sealing::HostSecretStore;

const MAX_INFLIGHT_PER_GRANT: usize = 16;
const DEFAULT_LEASE_SECS: u64 = 12 * 3600;

#[derive(Debug, Error)]
pub enum AdvancedVaultError {
    #[error("invalid prefix or identifier '{0}'")]
    InvalidInput(String),
    #[error("bundle revision mismatch (expected {expected}, actual {actual})")]
    RevisionConflict { expected: u64, actual: u64 },
    #[error("gateway lease expired or unknown")]
    LeaseInvalid,
    #[error("gateway lease in-flight limit reached (max 16)")]
    ConcurrencyLimit,
    #[error("lock poisoned")]
    LockPoisoned,
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("sealing error: {0}")]
    Sealing(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeychainBackendStatus {
    pub os: String,
    pub backend: String,
    pub native_available: bool,
    pub external_providers: Vec<String>,
}

pub fn detect_os_keychain_backend() -> KeychainBackendStatus {
    let (os, backend, native_available) = if cfg!(target_os = "macos") {
        ("macos", "macos-keychain", true)
    } else if cfg!(target_os = "windows") {
        ("windows", "windows-dpapi-credential-manager", true)
    } else {
        let dbus = std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_some();
        ("linux", "linux-secret-service-dbus", dbus)
    };
    KeychainBackendStatus {
        os: os.to_owned(),
        backend: backend.to_owned(),
        native_available,
        external_providers: vec!["aws-secrets-manager".to_owned(), "op-inject".to_owned()],
    }
}

/// Validates external secret provider fetch command with strict prefix allowlisting.
pub fn build_external_secret_cmd(
    provider: &str,
    secret_ref: &str,
    allowed_prefixes: &[String],
) -> Result<(String, Vec<String>), AdvancedVaultError> {
    let trimmed = secret_ref.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.chars().any(|c| {
            c.is_control() || c.is_whitespace() || matches!(c, ';' | '|' | '&' | '$' | '`')
        })
    {
        return Err(AdvancedVaultError::InvalidInput(secret_ref.to_owned()));
    }
    if !allowed_prefixes
        .iter()
        .any(|p| !p.is_empty() && trimmed.starts_with(p))
    {
        return Err(AdvancedVaultError::InvalidInput(format!(
            "secret_ref '{trimmed}' not in allowed prefix list"
        )));
    }
    match provider {
        "aws-secrets-manager" => Ok((
            "aws".to_owned(),
            vec![
                "secretsmanager".to_owned(),
                "get-secret-value".to_owned(),
                "--secret-id".to_owned(),
                trimmed.to_owned(),
                "--query".to_owned(),
                "SecretString".to_owned(),
                "--output".to_owned(),
                "text".to_owned(),
            ],
        )),
        "op-inject" => Ok((
            "op".to_owned(),
            vec![
                "read".to_owned(),
                "--no-newline".to_owned(),
                trimmed.to_owned(),
            ],
        )),
        other => Err(AdvancedVaultError::InvalidInput(other.to_owned())),
    }
}

/// Ephemeral RAM-backed (`/dev/shm` on Linux, secure temp fallback elsewhere) multi-file bundle.
/// Overwrites and deletes all materialized files on drop (including on partial-construction error).
pub struct EphemeralRamBundle {
    dir: PathBuf,
    files: Vec<PathBuf>,
    revision: u64,
}

impl EphemeralRamBundle {
    pub fn materialize(
        entries: &[(&str, &[u8])],
        revision: u64,
    ) -> Result<Self, AdvancedVaultError> {
        let base = if cfg!(target_os = "linux") && Path::new("/dev/shm").is_dir() {
            PathBuf::from("/dev/shm")
        } else {
            std::env::temp_dir()
        };
        let dir = base.join(format!("harpia-ram-bundle-{}", Uuid::new_v4()));
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&dir)?;

        let mut bundle = Self {
            dir,
            files: Vec::with_capacity(entries.len()),
            revision,
        };

        for (name, bytes) in entries {
            if name.is_empty()
                || *name == "."
                || name.contains('\0')
                || name.contains('/')
                || name.contains('\\')
                || name.contains("..")
            {
                return Err(AdvancedVaultError::InvalidInput((*name).to_owned()));
            }
            let target = bundle.dir.join(name);
            let mut opts = OpenOptions::new();
            opts.create_new(true).write(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut f = opts.open(&target)?;
            bundle.files.push(target);
            f.write_all(bytes)?;
            f.sync_all()?;
        }

        Ok(bundle)
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn revision(&self) -> u64 {
        self.revision
    }

    /// Re-seals updated bundle files with CAS `expected_revision` check.
    pub fn reseal_with_cas(
        &mut self,
        expected_revision: u64,
        sealer: &HostSecretStore,
    ) -> Result<(u64, Vec<(String, String)>), AdvancedVaultError> {
        if self.revision != expected_revision {
            return Err(AdvancedVaultError::RevisionConflict {
                expected: expected_revision,
                actual: self.revision,
            });
        }
        let mut sealed = Vec::with_capacity(self.files.len());
        for path in &self.files {
            if fs::symlink_metadata(path)?.file_type().is_symlink() {
                return Err(AdvancedVaultError::InvalidInput(
                    "refusing symlink in RAM bundle".to_owned(),
                ));
            }
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("file")
                .to_owned();
            let raw = Zeroizing::new(fs::read(path)?);
            let aad = format!("ram-bundle:{name}:rev:{}", self.revision + 1);
            let enc = sealer
                .seal(&raw, &aad)
                .map_err(|e| AdvancedVaultError::Sealing(e.to_string()))?;
            sealed.push((name, enc));
        }
        self.revision += 1;
        Ok((self.revision, sealed))
    }
}

impl Drop for EphemeralRamBundle {
    fn drop(&mut self) {
        for path in &self.files {
            if let Ok(meta) = fs::symlink_metadata(path)
                && meta.file_type().is_file()
            {
                let total = meta.len() as usize;
                if let Ok(mut f) = OpenOptions::new().write(true).open(path) {
                    let zeros = [0u8; 4096];
                    let mut remaining = total;
                    while remaining > 0 {
                        let chunk = remaining.min(zeros.len());
                        if f.write_all(&zeros[..chunk]).is_err() {
                            break;
                        }
                        remaining -= chunk;
                    }
                    let _ = f.sync_all();
                }
            }
            let _ = fs::remove_file(path);
        }
        let _ = fs::remove_dir_all(&self.dir);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayLeaseInfo {
    pub lease_id: String,
    pub key_name: String,
    pub expires_at_ms: u64,
    pub max_inflight: usize,
}

#[derive(Debug)]
struct ActiveLease {
    key_name: String,
    expires_at_ms: u64,
    inflight: Arc<AtomicUsize>,
}

/// RAII guard that releases an API Key Gateway concurrency slot automatically on drop.
#[derive(Debug)]
pub struct GatewaySlotGuard {
    key_name: String,
    inflight: Arc<AtomicUsize>,
}

impl GatewaySlotGuard {
    pub fn key_name(&self) -> &str {
        &self.key_name
    }
}

impl Drop for GatewaySlotGuard {
    fn drop(&mut self) {
        self.inflight.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Manages 12-hour API Key Gateway leases with strict max-16 concurrent in-flight slots.
#[derive(Debug, Default)]
pub struct ApiKeyGatewayLeaseManager {
    leases: Mutex<HashMap<String, ActiveLease>>,
}

impl ApiKeyGatewayLeaseManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn issue_lease(
        &self,
        key_name: &str,
        ttl_secs: Option<u64>,
    ) -> Result<GatewayLeaseInfo, AdvancedVaultError> {
        let trimmed = key_name.trim();
        if trimmed.is_empty() {
            return Err(AdvancedVaultError::InvalidInput(
                "empty key_name".to_owned(),
            ));
        }
        let now = now_ms();
        let ttl = ttl_secs
            .unwrap_or(DEFAULT_LEASE_SECS)
            .clamp(60, DEFAULT_LEASE_SECS);
        let expires_at_ms = now.saturating_add(ttl * 1000);
        let lease_id = format!("hgl_{}", Uuid::new_v4().simple());
        let mut guard = self
            .leases
            .lock()
            .map_err(|_| AdvancedVaultError::LockPoisoned)?;
        guard.retain(|_, v| v.expires_at_ms > now);
        guard.insert(
            lease_id.clone(),
            ActiveLease {
                key_name: trimmed.to_owned(),
                expires_at_ms,
                inflight: Arc::new(AtomicUsize::new(0)),
            },
        );
        Ok(GatewayLeaseInfo {
            lease_id,
            key_name: trimmed.to_owned(),
            expires_at_ms,
            max_inflight: MAX_INFLIGHT_PER_GRANT,
        })
    }

    pub fn revoke_for_key(&self, key_name: &str) -> Result<usize, AdvancedVaultError> {
        let mut guard = self
            .leases
            .lock()
            .map_err(|_| AdvancedVaultError::LockPoisoned)?;
        let before = guard.len();
        guard.retain(|_, v| v.key_name != key_name);
        Ok(before.saturating_sub(guard.len()))
    }

    pub fn acquire_slot(&self, lease_id: &str) -> Result<GatewaySlotGuard, AdvancedVaultError> {
        let guard = self
            .leases
            .lock()
            .map_err(|_| AdvancedVaultError::LockPoisoned)?;
        let lease = guard
            .get(lease_id)
            .ok_or(AdvancedVaultError::LeaseInvalid)?;
        if now_ms() >= lease.expires_at_ms {
            return Err(AdvancedVaultError::LeaseInvalid);
        }
        let prev = lease.inflight.fetch_add(1, Ordering::AcqRel);
        if prev >= MAX_INFLIGHT_PER_GRANT {
            lease.inflight.fetch_sub(1, Ordering::AcqRel);
            return Err(AdvancedVaultError::ConcurrencyLimit);
        }
        Ok(GatewaySlotGuard {
            key_name: lease.key_name.clone(),
            inflight: Arc::clone(&lease.inflight),
        })
    }
}

/// Generates a fail-closed macOS Seatbelt (`sandbox-exec`) SBPL profile denying reads and writes
/// (including rename bypasses) to sensitive credential paths while permitting the active workspace.
pub fn generate_seatbelt_profile(workspace_path: &Path) -> Result<String, AdvancedVaultError> {
    if !workspace_path.is_absolute() {
        return Err(AdvancedVaultError::InvalidInput(
            "workspace_path must be absolute".to_owned(),
        ));
    }
    let ws = workspace_path.to_string_lossy();
    if ws.contains('"')
        || ws.contains('\\')
        || ws.contains(')')
        || ws.contains("..")
        || ws.chars().any(|c| c.is_control())
    {
        return Err(AdvancedVaultError::InvalidInput(ws.into_owned()));
    }
    let deny_regex = concat!(
        "(regex ",
        "#\"(?i)/\\.aws/\" ",
        "#\"(?i)/\\.ssh/\" ",
        "#\"(?i)/\\.config/gh/\" ",
        "#\"(?i)/\\.env(\\..*)?$\" ",
        "#\"(?i)/\\.envrc$\" ",
        "#\"(?i)/\\.npmrc$\" ",
        "#\"(?i)/\\.netrc$\" ",
        "#\"(?i)\\.tfstate(\\.backup)?$\" ",
        "#\"(?i)\\.(pem|key|p12|pfx)$\" ",
        "#\"(?i)/id_(rsa|ed25519|ecdsa)$\" ",
        "#\"(?i)/(host-master\\.key|scoped-secrets\\.json|api-keys\\.json|cli-profiles\\.json)$\")"
    );
    Ok(format!(
        "(version 1)\n\
(deny default)\n\
(allow process-exec process-fork sysctl-read)\n\
(allow file-read* (subpath \"/usr\") (subpath \"/bin\") (subpath \"/System/Library\"))\n\
(allow file-read* file-write* (subpath \"{ws}\"))\n\
(deny file-read* file-write* {deny_regex})\n"
    ))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealedBrowserPasswordMeta {
    pub origin: String,
    pub username: String,
    pub updated_at_ms: u64,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn external_secret_provider_enforces_prefix_allowlist_and_blocks_injection() {
        let allow = vec!["prod/harpia/".to_owned(), "op://Harpia/".to_owned()];
        assert!(build_external_secret_cmd("aws-secrets-manager", "prod/harpia/db", &allow).is_ok());
        assert!(build_external_secret_cmd("op-inject", "op://Harpia/stripe/key", &allow).is_ok());
        assert!(build_external_secret_cmd("aws-secrets-manager", "other/secret", &allow).is_err());
        assert!(
            build_external_secret_cmd("aws-secrets-manager", "prod/harpia/x;id", &allow).is_err()
        );
    }

    #[test]
    fn ram_bundle_materializes_reseals_with_cas_and_zeroizes_on_drop() {
        let key_dir = std::env::temp_dir().join(format!("harpia-sealer-{}", Uuid::new_v4()));
        let sealer = HostSecretStore::open(&key_dir);
        assert!(sealer.is_ok());
        let Ok(sealer) = sealer else { return };

        let bundle = EphemeralRamBundle::materialize(&[("token.json", b"{\"access\":\"abc\"}")], 1);
        assert!(bundle.is_ok());
        let Ok(mut b) = bundle else { return };
        let bundle_dir = b.dir().to_path_buf();
        assert!(bundle_dir.join("token.json").is_file());

        assert!(b.reseal_with_cas(99, &sealer).is_err());
        let res = b.reseal_with_cas(1, &sealer);
        assert!(res.is_ok());
        assert_eq!(b.revision(), 2);

        drop(b);
        assert!(!bundle_dir.exists(), "RAM bundle must be deleted on drop");
        let _ = fs::remove_dir_all(&key_dir);
    }

    #[test]
    fn gateway_lease_enforces_max_16_inflight_and_seatbelt_escapes() {
        let mgr = ApiKeyGatewayLeaseManager::new();
        let lease = mgr.issue_lease("OPENAI_API_KEY", Some(3600));
        assert!(lease.is_ok());
        let Ok(info) = lease else { return };

        let mut guards = Vec::new();
        for _ in 0..16 {
            let slot = mgr.acquire_slot(&info.lease_id);
            assert!(slot.is_ok());
            if let Ok(g) = slot {
                guards.push(g);
            }
        }
        assert!(mgr.acquire_slot(&info.lease_id).is_err());

        // Drop one RAII guard -> slot released automatically
        guards.pop();
        assert!(mgr.acquire_slot(&info.lease_id).is_ok());

        // Seatbelt profile rejects backslash, quote, paren, and relative path injection
        assert!(generate_seatbelt_profile(Path::new("/tmp/ws\") (allow file-read*)")).is_err());
        assert!(generate_seatbelt_profile(Path::new("/tmp/ws\\")).is_err());
        assert!(generate_seatbelt_profile(Path::new("relative/ws")).is_err());
        let sbpl = generate_seatbelt_profile(Path::new("/tmp/harpia-ws"));
        assert!(sbpl.is_ok_and(|s| {
            s.contains("(deny default)")
                && s.contains("(deny file-read* file-write*")
                && s.contains("/tmp/harpia-ws")
        }));
    }
}
