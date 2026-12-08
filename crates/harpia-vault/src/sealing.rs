use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use harpia_protocol::SealingPosture;
use hkdf::Hkdf;
use rand::RngCore;
use sha2::Sha256;
use thiserror::Error;
use zeroize::{Zeroize, Zeroizing};

/// Leading NUL byte + version magic distinguishes sealed blobs from plaintext.
pub const SEAL_MAGIC: &[u8; 4] = b"\x00HV\x01";
const NONCE_LEN: usize = 12;
const HKDF_INFO: &[u8] = b"harpia-headless-secret-store/v1";

#[derive(Debug, Error)]
pub enum SealingError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid master key length")]
    InvalidMasterKey,
    #[error("insecure master key file: {0}")]
    InsecureKeyFile(String),
    #[error("encryption failed")]
    EncryptFailed,
    #[error("decryption failed or authentication tag mismatch")]
    DecryptFailed,
    #[error("invalid sealed blob format")]
    InvalidBlob,
}

#[cfg(unix)]
pub fn set_file_mode_0600(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
}

#[cfg(not(unix))]
pub fn set_file_mode_0600(_path: &Path) -> std::io::Result<()> {
    Ok(())
}

#[cfg(unix)]
pub fn set_dir_mode_0700(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
}

#[cfg(not(unix))]
pub fn set_dir_mode_0700(_path: &Path) -> std::io::Result<()> {
    Ok(())
}

#[cfg(unix)]
pub fn sync_dir(dir: &Path) -> std::io::Result<()> {
    if let Ok(d) = File::open(dir) {
        let _ = d.sync_all();
    }
    Ok(())
}

#[cfg(not(unix))]
pub fn sync_dir(_dir: &Path) -> std::io::Result<()> {
    Ok(())
}

pub fn non_empty_parent(target: &Path) -> &Path {
    target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

/// Checks whether a vault file exists via `symlink_metadata`, failing closed on
/// permission/I/O errors or symlinks. Returns `Ok(false)` ONLY on `ErrorKind::NotFound`.
pub fn check_regular_file_present(path: &Path) -> std::io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    format!(
                        "vault file '{}' must be a regular non-symlink file",
                        path.display()
                    ),
                ));
            }
            Ok(true)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err),
    }
}

/// Atomic owner-only (`0o600` file, `0o700` dir) write using `O_CREAT | O_EXCL` staging,
/// file `sync_all`, atomic `rename`, and parent-directory `sync_all`.
pub fn write_atomic_owner_only(target: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = non_empty_parent(target);
    fs::create_dir_all(parent)?;
    set_dir_mode_0700(parent)?;

    let tmp = parent.join(format!(
        ".harpia-vault-tmp-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));

    let res = (|| -> std::io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        set_file_mode_0600(&tmp)?;
        fs::rename(&tmp, target)?;
        sync_dir(parent)?;
        Ok(())
    })();

    if res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    res
}

fn verify_keyfile_metadata(key_path: &Path) -> Result<(), SealingError> {
    let meta = fs::symlink_metadata(key_path)?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err(SealingError::InsecureKeyFile(
            "master key path must be a regular non-symlink file".to_owned(),
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = meta.permissions().mode() & 0o777;
        if (mode & 0o077) != 0 {
            return Err(SealingError::InsecureKeyFile(format!(
                "master key file has overly permissive mode {mode:04o} (must be 0600)"
            )));
        }
    }
    Ok(())
}

/// AES-256-GCM + HKDF-SHA256 secret store backed by an owner-only host master key.
pub struct HostSecretStore {
    vault_dir: PathBuf,
    derived_key: Zeroizing<[u8; 32]>,
    posture: SealingPosture,
}

impl HostSecretStore {
    pub fn open(vault_dir: &Path) -> Result<Self, SealingError> {
        fs::create_dir_all(vault_dir)?;
        set_dir_mode_0700(vault_dir)?;

        let key_path = vault_dir.join("host-master.key");
        let master = match fs::symlink_metadata(&key_path) {
            Ok(_) => {
                verify_keyfile_metadata(&key_path)?;
                let raw = Zeroizing::new(fs::read(&key_path)?);
                if raw.len() != 32 {
                    return Err(SealingError::InvalidMasterKey);
                }
                let mut arr = Zeroizing::new([0u8; 32]);
                arr.copy_from_slice(&raw);
                arr
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                let mut arr = Zeroizing::new([0u8; 32]);
                rand::rngs::OsRng.fill_bytes(&mut *arr);
                let mut opts = OpenOptions::new();
                opts.write(true).create_new(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    opts.mode(0o600);
                }
                match opts.open(&key_path) {
                    Ok(mut file) => {
                        file.write_all(&*arr)?;
                        file.sync_all()?;
                        drop(file);
                        set_file_mode_0600(&key_path)?;
                        sync_dir(vault_dir)?;
                        arr
                    }
                    Err(create_err) if create_err.kind() == std::io::ErrorKind::AlreadyExists => {
                        // Concurrent initializer won the race: read and verify existing key.
                        verify_keyfile_metadata(&key_path)?;
                        let raw = Zeroizing::new(fs::read(&key_path)?);
                        if raw.len() != 32 {
                            return Err(SealingError::InvalidMasterKey);
                        }
                        let mut existing = Zeroizing::new([0u8; 32]);
                        existing.copy_from_slice(&raw);
                        existing
                    }
                    Err(create_err) => return Err(SealingError::Io(create_err)),
                }
            }
            Err(err) => return Err(SealingError::Io(err)),
        };

        let hk = Hkdf::<Sha256>::new(Some(b"harpia-vault-salt-v1"), &*master);
        let mut derived = Zeroizing::new([0u8; 32]);
        hk.expand(HKDF_INFO, &mut *derived)
            .map_err(|_| SealingError::InvalidMasterKey)?;

        Ok(Self {
            vault_dir: vault_dir.to_path_buf(),
            derived_key: derived,
            posture: SealingPosture::HostKey,
        })
    }

    pub fn vault_dir(&self) -> &Path {
        &self.vault_dir
    }

    pub fn posture(&self) -> SealingPosture {
        self.posture
    }

    pub fn describe_protection_gap(&self) -> Option<String> {
        match self.posture {
            SealingPosture::OsKeychain => None,
            SealingPosture::HostKey => Some(
                "Using host-key AES-256-GCM sealing (owner-only 0600 keyfile); OS keychain bridge optional".to_owned(),
            ),
            SealingPosture::None => Some("Encryption unavailable".to_owned()),
        }
    }

    /// Seals `plaintext` bound to `aad_context` (prevents cross-record ciphertext swapping).
    /// Returns base64 of `SEAL_MAGIC || 12B nonce || ciphertext+tag`.
    pub fn seal(&self, plaintext: &[u8], aad_context: &str) -> Result<String, SealingError> {
        let cipher = Aes256Gcm::new_from_slice(&*self.derived_key)
            .map_err(|_| SealingError::EncryptFailed)?;
        let mut nonce_bytes = [0u8; NONCE_LEN];
        rand::rngs::OsRng.fill_bytes(&mut nonce_bytes);
        let nonce = Nonce::from_slice(&nonce_bytes);

        let mut aad = Vec::with_capacity(SEAL_MAGIC.len() + aad_context.len());
        aad.extend_from_slice(SEAL_MAGIC);
        aad.extend_from_slice(aad_context.as_bytes());

        let ct = cipher
            .encrypt(
                nonce,
                Payload {
                    msg: plaintext,
                    aad: &aad,
                },
            )
            .map_err(|_| SealingError::EncryptFailed)?;

        let mut out = Vec::with_capacity(SEAL_MAGIC.len() + NONCE_LEN + ct.len());
        out.extend_from_slice(SEAL_MAGIC);
        out.extend_from_slice(&nonce_bytes);
        out.extend_from_slice(&ct);
        Ok(BASE64.encode(out))
    }

    /// Unseals a base64 sealed blob, verifying `SEAL_MAGIC`, GCM tag, and `aad_context`.
    pub fn unseal(
        &self,
        sealed_b64: &str,
        aad_context: &str,
    ) -> Result<Zeroizing<Vec<u8>>, SealingError> {
        let raw = BASE64
            .decode(sealed_b64.trim())
            .map_err(|_| SealingError::InvalidBlob)?;
        if raw.len() < SEAL_MAGIC.len() + NONCE_LEN + 16 || &raw[..SEAL_MAGIC.len()] != SEAL_MAGIC {
            return Err(SealingError::InvalidBlob);
        }
        let nonce = Nonce::from_slice(&raw[SEAL_MAGIC.len()..SEAL_MAGIC.len() + NONCE_LEN]);
        let ct = &raw[SEAL_MAGIC.len() + NONCE_LEN..];

        let mut aad = Vec::with_capacity(SEAL_MAGIC.len() + aad_context.len());
        aad.extend_from_slice(SEAL_MAGIC);
        aad.extend_from_slice(aad_context.as_bytes());

        let cipher = Aes256Gcm::new_from_slice(&*self.derived_key)
            .map_err(|_| SealingError::DecryptFailed)?;
        let pt = cipher
            .decrypt(nonce, Payload { msg: ct, aad: &aad })
            .map_err(|_| SealingError::DecryptFailed)?;
        Ok(Zeroizing::new(pt))
    }
}

/// Generates multiple echo forms (raw, percent-encoded, JSON-escaped) for every secret >= 8 chars
/// and redacts them from stdout/stderr/HTTP output. Zeroizes all secret forms on drop.
#[derive(Debug, Default)]
pub struct SecretScrubber {
    forms: Vec<String>,
}

impl Drop for SecretScrubber {
    fn drop(&mut self) {
        for f in &mut self.forms {
            f.zeroize();
        }
    }
}

impl SecretScrubber {
    pub fn from_secrets<'a>(secrets: impl IntoIterator<Item = &'a str>) -> Self {
        let mut forms = Vec::new();
        for s in secrets {
            let trimmed = s.trim();
            if trimmed.len() < 8 {
                continue;
            }
            forms.push(trimmed.to_owned());
            let pct = percent_encode(trimmed);
            if pct != trimmed {
                forms.push(pct);
            }
            if let Ok(json_lit) = serde_json::to_string(trimmed) {
                let inner = json_lit.trim_matches('"');
                if inner != trimmed && inner.len() >= 8 {
                    forms.push(inner.to_owned());
                }
            }
        }
        forms.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
        forms.dedup();
        Self { forms }
    }

    pub fn scrub(&self, input: &str) -> (String, u32) {
        if self.forms.is_empty() || input.is_empty() {
            return (input.to_owned(), 0);
        }
        let mut out = input.to_owned();
        let mut total = 0u32;
        for form in &self.forms {
            if out.contains(form.as_str()) {
                let hits = u32::try_from(out.matches(form.as_str()).count()).unwrap_or(1);
                total = total.saturating_add(hits);
                out = out.replace(form.as_str(), "[REDACTED]");
            }
        }
        (out, total)
    }
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(b));
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seal_unseal_roundtrip_aad_binding_and_insecure_key_rejection() {
        let dir = std::env::temp_dir().join(format!("harpia-seal-{}", uuid::Uuid::new_v4()));
        let store_res = HostSecretStore::open(&dir);
        assert!(store_res.is_ok());
        let Ok(store) = store_res else { return };

        let sealed_res = store.seal(b"sk-live-super-secret-token-99", "api-key:stripe");
        assert!(sealed_res.is_ok());
        let Ok(sealed) = sealed_res else { return };
        assert!(!sealed.contains("sk-live-super-secret-token-99"));

        let pt = store.unseal(&sealed, "api-key:stripe");
        assert!(pt.is_ok_and(|v| v.as_slice() == b"sk-live-super-secret-token-99"));

        // Wrong AAD context MUST fail decryption
        assert!(matches!(
            store.unseal(&sealed, "api-key:other"),
            Err(SealingError::DecryptFailed)
        ));

        // World-readable keyfile MUST be rejected fail-closed on Unix
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let key_path = dir.join("host-master.key");
            assert!(fs::set_permissions(&key_path, fs::Permissions::from_mode(0o644)).is_ok());
            assert!(matches!(
                HostSecretStore::open(&dir),
                Err(SealingError::InsecureKeyFile(_))
            ));
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn secret_scrubber_redacts_raw_percent_encoded_and_json_escaped_forms() {
        let secret = "tok_live/abc+123\"xyz";
        let scrubber = SecretScrubber::from_secrets([secret, "short"]);
        let raw_line = format!(
            "raw={secret} url={} json={}",
            percent_encode(secret),
            "tok_live/abc+123\\\"xyz"
        );
        let (scrubbed, count) = scrubber.scrub(&raw_line);
        assert_eq!(count, 3);
        assert!(!scrubbed.contains("tok_live"));
        assert!(!scrubbed.contains("abc+123"));
    }
}
