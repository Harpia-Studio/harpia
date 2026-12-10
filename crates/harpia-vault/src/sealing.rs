use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce as AesNonce};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use harpia_protocol::SealingPosture;
use hkdf::Hkdf;
use sha2::{Sha256, Sha384};
use thiserror::Error;
use zeroize::Zeroizing;

/// Legacy v1 envelope magic (AES-256-GCM + HKDF-SHA256 static salt).
pub const SEAL_MAGIC: &[u8; 4] = b"\x00HV\x01";
/// Crypto-agile v2 envelope magic (HKDF-SHA384 per-vault salt + domain-separated subkeys).
pub const SEAL_MAGIC_V2: &[u8; 4] = b"\x00HV\x02";

const NONCE_LEN_V1: usize = 12;
const XCHACHA_NONCE_LEN: usize = 24;
const AES_GCM_NONCE_LEN: usize = 12;
const TAG_LEN: usize = 16;

const HKDF_INFO_V1: &[u8] = b"harpia-headless-secret-store/v1";

/// Supported symmetric AEAD ciphers (all 256-bit keys -> 128-bit post-quantum Grover resistance).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum VaultCipher {
    /// XChaCha20-Poly1305: 256-bit key, 192-bit random nonce (collision-safe at massive scale).
    XChaCha20Poly1305 = 1,
    /// AES-256-GCM: 256-bit key, 96-bit random nonce (hardware AES-NI accelerated).
    Aes256Gcm = 2,
}

impl VaultCipher {
    pub fn from_byte(b: u8) -> Option<Self> {
        match b {
            1 => Some(Self::XChaCha20Poly1305),
            2 => Some(Self::Aes256Gcm),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::XChaCha20Poly1305 => "XChaCha20-Poly1305",
            Self::Aes256Gcm => "AES-256-GCM",
        }
    }
}

/// Cryptographic key-separation domains derived from the vault master key via HKDF-SHA384.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VaultDomain {
    General,
    Secrets,
    ApiKeys,
    CliEnv,
    Audit,
    AuditMac,
    PqcIdentity,
}

impl VaultDomain {
    pub fn info_bytes(self) -> &'static [u8] {
        match self {
            Self::General => b"harpia-vault/v2/domain/general",
            Self::Secrets => b"harpia-vault/v2/domain/secrets",
            Self::ApiKeys => b"harpia-vault/v2/domain/api-keys",
            Self::CliEnv => b"harpia-vault/v2/domain/cli-env",
            Self::Audit => b"harpia-vault/v2/domain/audit",
            Self::AuditMac => b"harpia-vault/v2/domain/audit-mac",
            Self::PqcIdentity => b"harpia-vault/v2/domain/pqc-identity",
        }
    }
}

#[derive(Debug, Error)]
pub enum SealingError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid master key length")]
    InvalidMasterKey,
    #[error("insecure master key file: {0}")]
    InsecureKeyFile(String),
    #[error("csprng error")]
    RngFailed,
    #[error("encryption failed")]
    EncryptFailed,
    #[error("decryption failed or authentication tag mismatch")]
    DecryptFailed,
    #[error("invalid sealed blob format")]
    InvalidBlob,
}

pub fn fill_random_bytes(dest: &mut [u8]) -> Result<(), SealingError> {
    getrandom::fill(dest).map_err(|_| SealingError::RngFailed)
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
    let meta = fs::symlink_metadata(path)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            format!(
                "vault directory '{}' must be a regular non-symlink directory",
                path.display()
            ),
        ));
    }
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
}

#[cfg(not(unix))]
pub fn set_dir_mode_0700(_path: &Path) -> std::io::Result<()> {
    Ok(())
}

#[cfg(unix)]
pub fn sync_dir(dir: &Path) -> std::io::Result<()> {
    if let Ok(d) = std::fs::File::open(dir) {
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

fn load_or_create_32byte_file(
    vault_dir: &Path,
    filename: &str,
) -> Result<Zeroizing<[u8; 32]>, SealingError> {
    let path = vault_dir.join(filename);
    match fs::symlink_metadata(&path) {
        Ok(_) => {
            verify_keyfile_metadata(&path)?;
            let raw = Zeroizing::new(fs::read(&path)?);
            if raw.len() != 32 {
                return Err(SealingError::InvalidMasterKey);
            }
            let mut arr = Zeroizing::new([0u8; 32]);
            arr.copy_from_slice(&raw);
            Ok(arr)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let mut arr = Zeroizing::new([0u8; 32]);
            fill_random_bytes(&mut *arr)?;
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            match opts.open(&path) {
                Ok(mut file) => {
                    file.write_all(&*arr)?;
                    file.sync_all()?;
                    drop(file);
                    set_file_mode_0600(&path)?;
                    sync_dir(vault_dir)?;
                    Ok(arr)
                }
                Err(create_err) if create_err.kind() == std::io::ErrorKind::AlreadyExists => {
                    verify_keyfile_metadata(&path)?;
                    let raw = Zeroizing::new(fs::read(&path)?);
                    if raw.len() != 32 {
                        return Err(SealingError::InvalidMasterKey);
                    }
                    let mut existing = Zeroizing::new([0u8; 32]);
                    existing.copy_from_slice(&raw);
                    Ok(existing)
                }
                Err(create_err) => Err(SealingError::Io(create_err)),
            }
        }
        Err(err) => Err(SealingError::Io(err)),
    }
}

/// Crypto-agile Host Secret Store:
/// - Envelope v2 (default): XChaCha20-Poly1305 (256-bit key, 192-bit nonce) or AES-256-GCM,
///   per-vault random 32-byte salt, HKDF-SHA384 domain-separated subkeys (cached in memory).
/// - Backwards-compatible v1 unseal (restricted to `VaultDomain::General`): AES-256-GCM + HKDF-SHA256.
pub struct HostSecretStore {
    vault_dir: PathBuf,
    domain_keys: [Zeroizing<[u8; 32]>; 7],
    legacy_v1_key: Zeroizing<[u8; 32]>,
    default_cipher: VaultCipher,
    posture: SealingPosture,
}

impl VaultDomain {
    fn index(self) -> usize {
        match self {
            Self::General => 0,
            Self::Secrets => 1,
            Self::ApiKeys => 2,
            Self::CliEnv => 3,
            Self::Audit => 4,
            Self::AuditMac => 5,
            Self::PqcIdentity => 6,
        }
    }
}

impl HostSecretStore {
    pub fn open(vault_dir: &Path) -> Result<Self, SealingError> {
        fs::create_dir_all(vault_dir)?;
        set_dir_mode_0700(vault_dir)?;

        let master_key = load_or_create_32byte_file(vault_dir, "host-master.key")?;
        let vault_salt = load_or_create_32byte_file(vault_dir, "vault-salt.bin")?;

        let hk_v1 = Hkdf::<Sha256>::new(Some(b"harpia-vault-salt-v1"), &*master_key);
        let mut legacy_v1_key = Zeroizing::new([0u8; 32]);
        hk_v1
            .expand(HKDF_INFO_V1, &mut *legacy_v1_key)
            .map_err(|_| SealingError::InvalidMasterKey)?;

        // Pre-derive all HKDF-SHA384 domain subkeys once on open (zero per-op KDF overhead).
        let hk_v2 = Hkdf::<Sha384>::new(Some(&*vault_salt), &*master_key);
        let all_domains = [
            VaultDomain::General,
            VaultDomain::Secrets,
            VaultDomain::ApiKeys,
            VaultDomain::CliEnv,
            VaultDomain::Audit,
            VaultDomain::AuditMac,
            VaultDomain::PqcIdentity,
        ];
        let mut derived_vec = Vec::with_capacity(all_domains.len());
        for d in all_domains {
            let mut key = Zeroizing::new([0u8; 32]);
            hk_v2
                .expand(d.info_bytes(), &mut *key)
                .map_err(|_| SealingError::InvalidMasterKey)?;
            derived_vec.push(key);
        }
        let domain_keys: [Zeroizing<[u8; 32]>; 7] = derived_vec
            .try_into()
            .map_err(|_| SealingError::InvalidMasterKey)?;

        Ok(Self {
            vault_dir: vault_dir.to_path_buf(),
            domain_keys,
            legacy_v1_key,
            default_cipher: VaultCipher::XChaCha20Poly1305,
            posture: SealingPosture::HostKey,
        })
    }

    pub fn vault_dir(&self) -> &Path {
        &self.vault_dir
    }

    pub fn posture(&self) -> SealingPosture {
        self.posture
    }

    pub fn default_cipher(&self) -> VaultCipher {
        self.default_cipher
    }

    pub fn describe_protection_gap(&self) -> Option<String> {
        match self.posture {
            SealingPosture::OsKeychain => None,
            SealingPosture::HostKey => Some(
                "Using host-key Envelope v2 (XChaCha20-Poly1305 + HKDF-SHA384, owner-only 0600 keyfile); OS keychain bridge optional".to_owned(),
            ),
            SealingPosture::None => Some("Encryption unavailable".to_owned()),
        }
    }

    /// Returns the cached 32-byte HKDF-SHA384 domain-separated subkey for `domain`.
    pub fn derive_domain_key(
        &self,
        domain: VaultDomain,
    ) -> Result<Zeroizing<[u8; 32]>, SealingError> {
        Ok(self.domain_keys[domain.index()].clone())
    }

    /// Seals `plaintext` bound to `aad_context` using Envelope v2 (`VaultDomain::General` + default cipher).
    pub fn seal(&self, plaintext: &[u8], aad_context: &str) -> Result<String, SealingError> {
        self.seal_in_domain(
            plaintext,
            aad_context,
            VaultDomain::General,
            self.default_cipher,
        )
    }

    /// Seals `plaintext` in a specific cryptographic domain and cipher (Envelope v2).
    /// Wire format: `Base64(SEAL_MAGIC_V2 || cipher_id(1B) || nonce(24B|12B) || ciphertext+tag)`.
    pub fn seal_in_domain(
        &self,
        plaintext: &[u8],
        aad_context: &str,
        domain: VaultDomain,
        cipher_kind: VaultCipher,
    ) -> Result<String, SealingError> {
        let subkey = self.derive_domain_key(domain)?;
        let cipher_byte = cipher_kind as u8;

        let mut aad = Vec::with_capacity(
            SEAL_MAGIC_V2.len() + 1 + domain.info_bytes().len() + 1 + aad_context.len(),
        );
        aad.extend_from_slice(SEAL_MAGIC_V2);
        aad.push(cipher_byte);
        aad.extend_from_slice(domain.info_bytes());
        aad.push(0u8);
        aad.extend_from_slice(aad_context.as_bytes());

        match cipher_kind {
            VaultCipher::XChaCha20Poly1305 => {
                let cipher = XChaCha20Poly1305::new_from_slice(&*subkey)
                    .map_err(|_| SealingError::EncryptFailed)?;
                let mut nonce_bytes = [0u8; XCHACHA_NONCE_LEN];
                fill_random_bytes(&mut nonce_bytes)?;
                let nonce = XNonce::from(nonce_bytes);
                let ct = cipher
                    .encrypt(
                        &nonce,
                        Payload {
                            msg: plaintext,
                            aad: &aad,
                        },
                    )
                    .map_err(|_| SealingError::EncryptFailed)?;
                let mut out =
                    Vec::with_capacity(SEAL_MAGIC_V2.len() + 1 + XCHACHA_NONCE_LEN + ct.len());
                out.extend_from_slice(SEAL_MAGIC_V2);
                out.push(cipher_byte);
                out.extend_from_slice(&nonce_bytes);
                out.extend_from_slice(&ct);
                Ok(BASE64.encode(out))
            }
            VaultCipher::Aes256Gcm => {
                let cipher =
                    Aes256Gcm::new_from_slice(&*subkey).map_err(|_| SealingError::EncryptFailed)?;
                let mut nonce_bytes = [0u8; AES_GCM_NONCE_LEN];
                fill_random_bytes(&mut nonce_bytes)?;
                let nonce = AesNonce::from(nonce_bytes);
                let ct = cipher
                    .encrypt(
                        &nonce,
                        Payload {
                            msg: plaintext,
                            aad: &aad,
                        },
                    )
                    .map_err(|_| SealingError::EncryptFailed)?;
                let mut out =
                    Vec::with_capacity(SEAL_MAGIC_V2.len() + 1 + AES_GCM_NONCE_LEN + ct.len());
                out.extend_from_slice(SEAL_MAGIC_V2);
                out.push(cipher_byte);
                out.extend_from_slice(&nonce_bytes);
                out.extend_from_slice(&ct);
                Ok(BASE64.encode(out))
            }
        }
    }

    /// Unseals a base64 sealed blob (Envelope v2 in `VaultDomain::General` or legacy Envelope v1).
    pub fn unseal(
        &self,
        sealed_b64: &str,
        aad_context: &str,
    ) -> Result<Zeroizing<Vec<u8>>, SealingError> {
        self.unseal_in_domain(sealed_b64, aad_context, VaultDomain::General)
    }

    /// Unseals a base64 sealed blob in a specific domain (Envelope v2) with seamless v1 fallback.
    pub fn unseal_in_domain(
        &self,
        sealed_b64: &str,
        aad_context: &str,
        domain: VaultDomain,
    ) -> Result<Zeroizing<Vec<u8>>, SealingError> {
        let raw = BASE64
            .decode(sealed_b64.trim())
            .map_err(|_| SealingError::InvalidBlob)?;
        if raw.len() < 4 {
            return Err(SealingError::InvalidBlob);
        }

        if &raw[..4] == SEAL_MAGIC_V2 {
            return self.unseal_v2(&raw, aad_context, domain);
        }
        // Restrict legacy v1 fallback strictly to `VaultDomain::General` so v2-only domains
        // (PqcIdentity, Audit, Secrets, ApiKeys, CliEnv) cannot be downgraded to v1.
        if &raw[..4] == SEAL_MAGIC && domain == VaultDomain::General {
            return self.unseal_v1(&raw, aad_context);
        }
        Err(SealingError::InvalidBlob)
    }

    fn unseal_v2(
        &self,
        raw: &[u8],
        aad_context: &str,
        domain: VaultDomain,
    ) -> Result<Zeroizing<Vec<u8>>, SealingError> {
        if raw.len() < SEAL_MAGIC_V2.len() + 1 {
            return Err(SealingError::InvalidBlob);
        }
        let cipher_byte = raw[SEAL_MAGIC_V2.len()];
        let cipher_kind = VaultCipher::from_byte(cipher_byte).ok_or(SealingError::InvalidBlob)?;
        let subkey = self.derive_domain_key(domain)?;

        let mut aad = Vec::with_capacity(
            SEAL_MAGIC_V2.len() + 1 + domain.info_bytes().len() + 1 + aad_context.len(),
        );
        aad.extend_from_slice(SEAL_MAGIC_V2);
        aad.push(cipher_byte);
        aad.extend_from_slice(domain.info_bytes());
        aad.push(0u8);
        aad.extend_from_slice(aad_context.as_bytes());

        let header_len = SEAL_MAGIC_V2.len() + 1;
        match cipher_kind {
            VaultCipher::XChaCha20Poly1305 => {
                if raw.len() < header_len + XCHACHA_NONCE_LEN + TAG_LEN {
                    return Err(SealingError::InvalidBlob);
                }
                let mut nonce_bytes = [0u8; XCHACHA_NONCE_LEN];
                nonce_bytes.copy_from_slice(&raw[header_len..header_len + XCHACHA_NONCE_LEN]);
                let nonce = XNonce::from(nonce_bytes);
                let ct = &raw[header_len + XCHACHA_NONCE_LEN..];
                let cipher = XChaCha20Poly1305::new_from_slice(&*subkey)
                    .map_err(|_| SealingError::DecryptFailed)?;
                let pt = cipher
                    .decrypt(&nonce, Payload { msg: ct, aad: &aad })
                    .map_err(|_| SealingError::DecryptFailed)?;
                Ok(Zeroizing::new(pt))
            }
            VaultCipher::Aes256Gcm => {
                if raw.len() < header_len + AES_GCM_NONCE_LEN + TAG_LEN {
                    return Err(SealingError::InvalidBlob);
                }
                let mut nonce_bytes = [0u8; AES_GCM_NONCE_LEN];
                nonce_bytes.copy_from_slice(&raw[header_len..header_len + AES_GCM_NONCE_LEN]);
                let nonce = AesNonce::from(nonce_bytes);
                let ct = &raw[header_len + AES_GCM_NONCE_LEN..];
                let cipher =
                    Aes256Gcm::new_from_slice(&*subkey).map_err(|_| SealingError::DecryptFailed)?;
                let pt = cipher
                    .decrypt(&nonce, Payload { msg: ct, aad: &aad })
                    .map_err(|_| SealingError::DecryptFailed)?;
                Ok(Zeroizing::new(pt))
            }
        }
    }

    fn unseal_v1(&self, raw: &[u8], aad_context: &str) -> Result<Zeroizing<Vec<u8>>, SealingError> {
        if raw.len() < SEAL_MAGIC.len() + NONCE_LEN_V1 + TAG_LEN {
            return Err(SealingError::InvalidBlob);
        }
        let mut nonce_bytes = [0u8; NONCE_LEN_V1];
        nonce_bytes.copy_from_slice(&raw[SEAL_MAGIC.len()..SEAL_MAGIC.len() + NONCE_LEN_V1]);
        let nonce = AesNonce::from(nonce_bytes);
        let ct = &raw[SEAL_MAGIC.len() + NONCE_LEN_V1..];

        let mut aad = Vec::with_capacity(SEAL_MAGIC.len() + aad_context.len());
        aad.extend_from_slice(SEAL_MAGIC);
        aad.extend_from_slice(aad_context.as_bytes());

        let cipher = Aes256Gcm::new_from_slice(&*self.legacy_v1_key)
            .map_err(|_| SealingError::DecryptFailed)?;
        let pt = cipher
            .decrypt(&nonce, Payload { msg: ct, aad: &aad })
            .map_err(|_| SealingError::DecryptFailed)?;
        Ok(Zeroizing::new(pt))
    }

    /// Legacy v1 seal helper retained solely for migration/compatibility tests.
    #[cfg(test)]
    pub(crate) fn seal_v1_legacy(
        &self,
        plaintext: &[u8],
        aad_context: &str,
    ) -> Result<String, SealingError> {
        let cipher = Aes256Gcm::new_from_slice(&*self.legacy_v1_key)
            .map_err(|_| SealingError::EncryptFailed)?;
        let mut nonce_bytes = [0u8; NONCE_LEN_V1];
        fill_random_bytes(&mut nonce_bytes)?;
        let nonce = AesNonce::from(nonce_bytes);

        let mut aad = Vec::with_capacity(SEAL_MAGIC.len() + aad_context.len());
        aad.extend_from_slice(SEAL_MAGIC);
        aad.extend_from_slice(aad_context.as_bytes());

        let ct = cipher
            .encrypt(
                &nonce,
                Payload {
                    msg: plaintext,
                    aad: &aad,
                },
            )
            .map_err(|_| SealingError::EncryptFailed)?;

        let mut out = Vec::with_capacity(SEAL_MAGIC.len() + NONCE_LEN_V1 + ct.len());
        out.extend_from_slice(SEAL_MAGIC);
        out.extend_from_slice(&nonce_bytes);
        out.extend_from_slice(&ct);
        Ok(BASE64.encode(out))
    }
}

/// Generates multiple echo forms (raw, percent-encoded upper/lower, JSON-escaped, base64)
/// for every secret >= 8 chars and redacts them from stdout/stderr/HTTP output.
/// Zeroizes all secret forms on drop.
#[derive(Debug, Default)]
pub struct SecretScrubber {
    forms: Vec<Zeroizing<String>>,
}

impl SecretScrubber {
    pub fn from_secrets<'a>(secrets: impl IntoIterator<Item = &'a str>) -> Self {
        let mut forms: Vec<Zeroizing<String>> = Vec::new();
        for s in secrets {
            let trimmed = s.trim();
            if trimmed.len() < 8 {
                continue;
            }
            forms.push(Zeroizing::new(trimmed.to_owned()));

            let pct_upper = Zeroizing::new(percent_encode(trimmed, true));
            if pct_upper.as_str() != trimmed {
                forms.push(pct_upper.clone());
            }
            let pct_lower = Zeroizing::new(percent_encode(trimmed, false));
            if pct_lower.as_str() != trimmed && pct_lower.as_str() != pct_upper.as_str() {
                forms.push(pct_lower);
            }

            if let Ok(json_lit) = serde_json::to_string(trimmed) {
                let json_lit = Zeroizing::new(json_lit);
                let inner = json_lit.trim_matches('"');
                if inner != trimmed && inner.len() >= 8 {
                    forms.push(Zeroizing::new(inner.to_owned()));
                }
            }

            let b64 = Zeroizing::new(BASE64.encode(trimmed.as_bytes()));
            if b64.len() >= 12 {
                forms.push(b64);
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
        let mut out = Zeroizing::new(input.to_owned());
        let mut total = 0u32;
        for form in &self.forms {
            if out.contains(form.as_str()) {
                let hits = u32::try_from(out.matches(form.as_str()).count()).unwrap_or(1);
                total = total.saturating_add(hits);
                let replaced = out.replace(form.as_str(), "[REDACTED]");
                *out = replaced;
            }
        }
        (std::mem::take(&mut *out), total)
    }
}

fn percent_encode(input: &str, uppercase: bool) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(b));
        } else if uppercase {
            out.push_str(&format!("%{b:02X}"));
        } else {
            out.push_str(&format!("%{b:02x}"));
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

        // Cross-domain unseal MUST fail decryption
        assert!(matches!(
            store.unseal_in_domain(&sealed, "api-key:stripe", VaultDomain::ApiKeys),
            Err(SealingError::DecryptFailed)
        ));

        // AES-256-GCM agile cipher roundtrip
        let aes_sealed = store.seal_in_domain(
            b"aes-agile-payload",
            "slot:aes",
            VaultDomain::Secrets,
            VaultCipher::Aes256Gcm,
        );
        assert!(aes_sealed.is_ok());
        if let Ok(blob) = aes_sealed {
            assert!(
                store
                    .unseal_in_domain(&blob, "slot:aes", VaultDomain::Secrets)
                    .is_ok_and(|v| v.as_slice() == b"aes-agile-payload")
            );
        }

        // Backwards-compatible v1 unseal MUST still succeed
        let v1_blob = store.seal_v1_legacy(b"legacy-v1-secret", "legacy:slot");
        assert!(v1_blob.is_ok());
        if let Ok(blob) = v1_blob {
            assert!(
                store
                    .unseal(&blob, "legacy:slot")
                    .is_ok_and(|v| v.as_slice() == b"legacy-v1-secret")
            );
        }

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
    fn secret_scrubber_redacts_raw_percent_encoded_json_and_base64_forms() {
        let secret = "tok_live/abc+123\"xyz";
        let scrubber = SecretScrubber::from_secrets([secret, "short"]);
        let b64 = BASE64.encode(secret.as_bytes());
        let raw_line = format!(
            "raw={secret} url={} url_low={} json={} b64={b64}",
            percent_encode(secret, true),
            percent_encode(secret, false),
            "tok_live/abc+123\\\"xyz"
        );
        let (scrubbed, count) = scrubber.scrub(&raw_line);
        assert_eq!(count, 5);
        assert!(!scrubbed.contains("tok_live"));
        assert!(!scrubbed.contains("abc+123"));
        assert!(!scrubbed.contains(&b64));
    }
}
