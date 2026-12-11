use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::Argon2;
use argon2::password_hash::phc::PasswordHash;
use argon2::password_hash::{PasswordHasher, PasswordVerifier};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ed25519_dalek::{
    Signature as Ed25519Signature, Signer as Ed25519Signer, SigningKey as Ed25519SigningKey,
    Verifier as Ed25519Verifier, VerifyingKey as Ed25519VerifyingKey,
};
use hkdf::Hkdf;
use ml_dsa::{
    KeyExport as MlDsaKeyExport, Keypair as MlDsaKeypair, MlDsa87, Signature as MlDsaSignature,
    SignatureEncoding as MlDsaSignatureEncoding, SigningKey as MlDsaSigningKey,
    VerifyingKey as MlDsaVerifyingKey,
};
use ml_kem::{
    Ciphertext as MlKemCiphertext, Decapsulate, DecapsulationKey, Encapsulate, EncapsulationKey,
    Kem, MlKem1024,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha384};
use subtle::ConstantTimeEq;
use thiserror::Error;
use uuid::Uuid;
use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret as X25519StaticSecret};
use zeroize::Zeroizing;

/// Versioned Post-Quantum Hybrid Cryptographic Suite for Harpia Hub.
/// Combines NIST FIPS 203 (ML-KEM-1024) + X25519 for key exchange,
/// NIST FIPS 204 (ML-DSA-87) + Ed25519 for signatures,
/// HKDF-SHA-384 for transcript-bound key derivation,
/// and AES-256-GCM for authenticated channel encryption.
pub const PQ_SUITE_ID: &str = "harpia-pq-v1/x25519+mlkem1024/ed25519+mldsa87/aes256gcm-hkdf-sha384";

pub const DECISION_SIG_DOMAIN: &str = "harpia-collab-decision-v1";
const HANDSHAKE_OFFER_DOMAIN: &str = "harpia-pq-handshake-offer-v1";
const IDENTITY_FP_DOMAIN: &[u8] = b"harpia-pq-identity-v1\0";
const SIG_TRANSCRIPT_DOMAIN: &[u8] = b"harpia-pq-sig-v1\0";
const HANDSHAKE_TH_DOMAIN: &[u8] = b"harpia-pq-handshake-th-v1\0";
const FRAME_AAD_DOMAIN: &[u8] = b"harpia-pq-frame-v1\0";
const IDENTITY_SEAL_CIPHER: &str = "aes-256-gcm-hkdf-sha384";
const IDENTITY_SEAL_HKDF_INFO: &[u8] = b"harpia-hub-pq-identity-seal-v1";
const IDENTITY_SEAL_AAD_PREFIX: &[u8] = b"harpia-hub-pq-identity-v1\0";
const IDENTITY_MASTER_KEY_FILE: &str = "hub-pq-master.key";

#[derive(Debug, Error)]
pub enum PqcError {
    #[error("unsupported or downgraded cryptographic suite '{0}'")]
    UnsupportedSuite(String),
    #[error("invalid base64 encoding: {0}")]
    InvalidEncoding(String),
    #[error("invalid key material: {0}")]
    InvalidKey(String),
    #[error("server identity fingerprint mismatch: expected {expected}, got {actual}")]
    FingerprintMismatch { expected: String, actual: String },
    #[error("hybrid signature verification failed: {0}")]
    SignatureInvalid(String),
    #[error("hybrid key exchange failed: {0}")]
    KeyExchangeFailed(String),
    #[error("key derivation failed")]
    KdfFailed,
    #[error("handshake confirmation mismatch")]
    ConfirmMismatch,
    #[error("channel encryption failed")]
    EncryptFailed,
    #[error("channel decryption or authentication failed")]
    DecryptFailed,
    #[error("replayed or out-of-order frame sequence {got} (last={last})")]
    ReplayDetected { got: u64, last: u64 },
    #[error("sequence counter exhausted; rekey required")]
    SequenceExhausted,
    #[error("password hashing failed: {0}")]
    PasswordHashFailed(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("serialization error: {0}")]
    Serde(#[from] serde_json::Error),
}

pub fn sha384_bytes(data: &[u8]) -> [u8; 48] {
    let mut hasher = Sha384::new();
    hasher.update(data);
    let digest = hasher.finalize();
    let mut out = [0u8; 48];
    out.copy_from_slice(&digest);
    out
}

pub fn sha384_hex(data: &[u8]) -> String {
    let digest = sha384_bytes(data);
    let mut hex = String::with_capacity(96);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

fn fill_random_bytes(dest: &mut [u8]) {
    if getrandom::fill(dest).is_err() {
        // Fallback entropy mix from UUIDv4 OS RNG if getrandom ever fails transiently
        for chunk in dest.chunks_mut(16) {
            let u = uuid::Uuid::new_v4();
            chunk.copy_from_slice(&u.as_bytes()[..chunk.len()]);
        }
    }
}

fn decode_b64(input: &str, field: &str) -> Result<Vec<u8>, PqcError> {
    URL_SAFE_NO_PAD
        .decode(input.trim())
        .map_err(|e| PqcError::InvalidEncoding(format!("{field}: {e}")))
}

fn decode_fixed<const N: usize>(input: &str, field: &str) -> Result<[u8; N], PqcError> {
    let bytes = decode_b64(input, field)?;
    if bytes.len() != N {
        return Err(PqcError::InvalidKey(format!(
            "{field}: expected {N} bytes, got {}",
            bytes.len()
        )));
    }
    let mut arr = [0u8; N];
    arr.copy_from_slice(&bytes);
    Ok(arr)
}

pub fn compute_identity_fingerprint(
    suite_id: &str,
    ed25519_pk: &[u8],
    mldsa87_pk: &[u8],
) -> String {
    let mut hasher = Sha384::new();
    hasher.update(IDENTITY_FP_DOMAIN);
    hasher.update((suite_id.len() as u64).to_be_bytes());
    hasher.update(suite_id.as_bytes());
    hasher.update((ed25519_pk.len() as u64).to_be_bytes());
    hasher.update(ed25519_pk);
    hasher.update((mldsa87_pk.len() as u64).to_be_bytes());
    hasher.update(mldsa87_pk);
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(103);
    hex.push_str("sha384:");
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

fn signature_transcript(suite_id: &str, domain: &str, payload: &[u8]) -> [u8; 48] {
    let mut hasher = Sha384::new();
    hasher.update(SIG_TRANSCRIPT_DOMAIN);
    hasher.update((suite_id.len() as u64).to_be_bytes());
    hasher.update(suite_id.as_bytes());
    hasher.update((domain.len() as u64).to_be_bytes());
    hasher.update(domain.as_bytes());
    hasher.update((payload.len() as u64).to_be_bytes());
    hasher.update(payload);
    let digest = hasher.finalize();
    let mut out = [0u8; 48];
    out.copy_from_slice(&digest);
    out
}

/// Public portion of a hybrid Post-Quantum identity keypair (`Ed25519 + ML-DSA-87`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HybridIdentityPublicKey {
    pub suite_id: String,
    pub ed25519_pk_b64: String,
    pub mldsa87_pk_b64: String,
    pub fingerprint: String,
}

impl HybridIdentityPublicKey {
    /// Validates the key bundle structure, suite ID, and SHA-384 fingerprint integrity.
    pub fn validate(&self) -> Result<(Ed25519VerifyingKey, MlDsaVerifyingKey<MlDsa87>), PqcError> {
        if self.suite_id != PQ_SUITE_ID {
            return Err(PqcError::UnsupportedSuite(self.suite_id.clone()));
        }
        let ed_bytes = decode_fixed::<32>(&self.ed25519_pk_b64, "ed25519Pk")?;
        let mldsa_bytes = decode_b64(&self.mldsa87_pk_b64, "mldsa87Pk")?;

        let expected_fp = compute_identity_fingerprint(&self.suite_id, &ed_bytes, &mldsa_bytes);
        if expected_fp
            .as_bytes()
            .ct_eq(self.fingerprint.as_bytes())
            .unwrap_u8()
            != 1
        {
            return Err(PqcError::FingerprintMismatch {
                expected: expected_fp,
                actual: self.fingerprint.clone(),
            });
        }

        let ed_vk = Ed25519VerifyingKey::from_bytes(&ed_bytes)
            .map_err(|e| PqcError::InvalidKey(format!("ed25519 verifying key: {e}")))?;
        let mldsa_arr = mldsa_bytes.as_slice().try_into().map_err(|_| {
            PqcError::InvalidKey("invalid ml-dsa-87 verifying key length".to_owned())
        })?;
        let mldsa_vk = MlDsaVerifyingKey::<MlDsa87>::new(&mldsa_arr);
        Ok((ed_vk, mldsa_vk))
    }
}

/// Dual classical + post-quantum signature (`Ed25519 + ML-DSA-87`).
/// Both signatures MUST verify (strict AND-combiner).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HybridSignature {
    pub suite_id: String,
    pub ed25519_sig_b64: String,
    pub mldsa87_sig_b64: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredIdentitySeeds {
    suite_id: String,
    ed25519_seed_b64: String,
    mldsa87_seed_b64: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SealedIdentityEnvelope {
    version: u32,
    suite_id: String,
    cipher: String,
    salt_b64: String,
    nonce_b64: String,
    ciphertext_b64: String,
}

fn fill_csprng_strict(dest: &mut [u8]) -> Result<(), PqcError> {
    getrandom::fill(dest).map_err(|_| PqcError::Io(std::io::Error::other("OS CSPRNG unavailable")))
}

fn verify_private_file_metadata(path: &Path) -> Result<(), PqcError> {
    let meta = fs::symlink_metadata(path)?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(PqcError::InvalidKey(
            "identity key file must be a regular non-symlink file".to_owned(),
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = meta.permissions().mode() & 0o777;
        if (mode & 0o077) != 0 {
            return Err(PqcError::InvalidKey(format!(
                "identity key file has insecure permissions {mode:04o} (must be 0600)"
            )));
        }
    }
    Ok(())
}

fn write_atomic_0600(path: &Path, bytes: &[u8]) -> Result<(), PqcError> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("hub-pq-identity.json");
    let tmp = parent.join(format!(
        ".{file_name}.tmp.{}.{}",
        std::process::id(),
        Uuid::new_v4()
    ));
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let write_res = (|| -> Result<(), PqcError> {
        let mut f = opts.open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))?;
        }
        fs::rename(&tmp, path)?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    write_res
}

fn load_or_create_identity_master_key(dir: &Path) -> Result<Zeroizing<[u8; 32]>, PqcError> {
    fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    let key_path = dir.join(IDENTITY_MASTER_KEY_FILE);
    match fs::symlink_metadata(&key_path) {
        Ok(_) => {
            verify_private_file_metadata(&key_path)?;
            let raw = Zeroizing::new(fs::read(&key_path)?);
            if raw.len() != 32 {
                return Err(PqcError::InvalidKey(
                    "invalid hub PQ master key length".to_owned(),
                ));
            }
            let mut key = Zeroizing::new([0u8; 32]);
            key.copy_from_slice(&raw);
            Ok(key)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let mut key = Zeroizing::new([0u8; 32]);
            fill_csprng_strict(&mut *key)?;
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            match opts.open(&key_path) {
                Ok(mut f) => {
                    f.write_all(&*key)?;
                    f.sync_all()?;
                    drop(f);
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        fs::set_permissions(&key_path, fs::Permissions::from_mode(0o600))?;
                    }
                    Ok(key)
                }
                Err(create_err) if create_err.kind() == std::io::ErrorKind::AlreadyExists => {
                    verify_private_file_metadata(&key_path)?;
                    let raw = Zeroizing::new(fs::read(&key_path)?);
                    if raw.len() != 32 {
                        return Err(PqcError::InvalidKey(
                            "invalid hub PQ master key length".to_owned(),
                        ));
                    }
                    let mut existing = Zeroizing::new([0u8; 32]);
                    existing.copy_from_slice(&raw);
                    Ok(existing)
                }
                Err(create_err) => Err(PqcError::Io(create_err)),
            }
        }
        Err(err) => Err(PqcError::Io(err)),
    }
}

fn identity_seal_aad(suite_id: &str) -> Vec<u8> {
    let mut aad = Vec::with_capacity(IDENTITY_SEAL_AAD_PREFIX.len() + suite_id.len());
    aad.extend_from_slice(IDENTITY_SEAL_AAD_PREFIX);
    aad.extend_from_slice(suite_id.as_bytes());
    aad
}

fn derive_identity_seal_key(
    master_key: &[u8; 32],
    salt: &[u8; 32],
) -> Result<Zeroizing<[u8; 32]>, PqcError> {
    let hk = Hkdf::<Sha384>::new(Some(salt), master_key);
    let mut derived = Zeroizing::new([0u8; 32]);
    hk.expand(IDENTITY_SEAL_HKDF_INFO, &mut *derived)
        .map_err(|_| PqcError::KdfFailed)?;
    Ok(derived)
}

fn seal_identity_seeds(seeds_json: &[u8], master_key: &[u8; 32]) -> Result<Vec<u8>, PqcError> {
    let mut salt = [0u8; 32];
    let mut nonce_bytes = [0u8; 12];
    fill_csprng_strict(&mut salt)?;
    fill_csprng_strict(&mut nonce_bytes)?;

    let seal_key = derive_identity_seal_key(master_key, &salt)?;
    let cipher = Aes256Gcm::new_from_slice(&*seal_key).map_err(|_| PqcError::EncryptFailed)?;
    let aad = identity_seal_aad(PQ_SUITE_ID);
    let nonce = Nonce::from(nonce_bytes);
    let ciphertext = cipher
        .encrypt(
            &nonce,
            Payload {
                msg: seeds_json,
                aad: &aad,
            },
        )
        .map_err(|_| PqcError::EncryptFailed)?;

    let env = SealedIdentityEnvelope {
        version: 1,
        suite_id: PQ_SUITE_ID.to_owned(),
        cipher: IDENTITY_SEAL_CIPHER.to_owned(),
        salt_b64: URL_SAFE_NO_PAD.encode(salt),
        nonce_b64: URL_SAFE_NO_PAD.encode(nonce_bytes),
        ciphertext_b64: URL_SAFE_NO_PAD.encode(ciphertext),
    };
    Ok(serde_json::to_vec(&env)?)
}

fn unseal_identity_seeds(
    env: &SealedIdentityEnvelope,
    master_key: &[u8; 32],
) -> Result<Zeroizing<String>, PqcError> {
    if env.version != 1 {
        return Err(PqcError::UnsupportedSuite(format!(
            "unsupported sealed identity version {}",
            env.version
        )));
    }
    if env.suite_id != PQ_SUITE_ID {
        return Err(PqcError::UnsupportedSuite(env.suite_id.clone()));
    }
    if env.cipher != IDENTITY_SEAL_CIPHER {
        return Err(PqcError::UnsupportedSuite(env.cipher.clone()));
    }
    let salt = decode_fixed::<32>(&env.salt_b64, "salt")?;
    let nonce_bytes = decode_fixed::<12>(&env.nonce_b64, "nonce")?;
    let ciphertext = decode_b64(&env.ciphertext_b64, "ciphertext")?;
    let seal_key = derive_identity_seal_key(master_key, &salt)?;
    let cipher = Aes256Gcm::new_from_slice(&*seal_key).map_err(|_| PqcError::DecryptFailed)?;
    let aad = identity_seal_aad(&env.suite_id);
    let nonce = Nonce::from(nonce_bytes);
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(
                &nonce,
                Payload {
                    msg: &ciphertext,
                    aad: &aad,
                },
            )
            .map_err(|_| PqcError::DecryptFailed)?,
    );
    let text = String::from_utf8(plaintext.to_vec())
        .map_err(|_| PqcError::InvalidEncoding("sealed seeds utf8".to_owned()))?;
    Ok(Zeroizing::new(text))
}

/// Persistent hybrid identity keypair (`Ed25519 + ML-DSA-87`) with zeroized seeds.
pub struct HybridIdentityKeypair {
    ed25519_seed: Zeroizing<[u8; 32]>,
    mldsa87_seed: Zeroizing<[u8; 32]>,
    ed25519_sk: Ed25519SigningKey,
    mldsa87_sk: MlDsaSigningKey<MlDsa87>,
    public_key: HybridIdentityPublicKey,
}

impl HybridIdentityKeypair {
    pub fn generate() -> Self {
        let mut ed_seed = Zeroizing::new([0u8; 32]);
        let mut ml_seed = Zeroizing::new([0u8; 32]);
        fill_random_bytes(ed_seed.as_mut());
        fill_random_bytes(ml_seed.as_mut());
        Self::from_seeds(*ed_seed, *ml_seed)
    }

    pub fn from_seeds(ed_seed_raw: [u8; 32], ml_seed_raw: [u8; 32]) -> Self {
        let ed25519_seed = Zeroizing::new(ed_seed_raw);
        let mldsa87_seed = Zeroizing::new(ml_seed_raw);

        let ed25519_sk = Ed25519SigningKey::from_bytes(&ed25519_seed);
        let ml_seed_arr = ml_dsa::Seed::from(*mldsa87_seed);
        let mldsa87_sk = MlDsaSigningKey::<MlDsa87>::new(&ml_seed_arr);

        let ed_pk_bytes = ed25519_sk.verifying_key().to_bytes();
        let mldsa_pk_encoded = mldsa87_sk.verifying_key().to_bytes();
        let mldsa_pk_bytes = mldsa_pk_encoded.as_slice();
        let fingerprint = compute_identity_fingerprint(PQ_SUITE_ID, &ed_pk_bytes, mldsa_pk_bytes);

        let public_key = HybridIdentityPublicKey {
            suite_id: PQ_SUITE_ID.to_owned(),
            ed25519_pk_b64: URL_SAFE_NO_PAD.encode(ed_pk_bytes),
            mldsa87_pk_b64: URL_SAFE_NO_PAD.encode(mldsa_pk_bytes),
            fingerprint,
        };

        Self {
            ed25519_seed,
            mldsa87_seed,
            ed25519_sk,
            mldsa87_sk,
            public_key,
        }
    }

    pub fn public_key(&self) -> &HybridIdentityPublicKey {
        &self.public_key
    }

    pub fn fingerprint(&self) -> &str {
        &self.public_key.fingerprint
    }

    pub fn export_seeds_json(&self) -> Result<Zeroizing<String>, PqcError> {
        let stored = StoredIdentitySeeds {
            suite_id: PQ_SUITE_ID.to_owned(),
            ed25519_seed_b64: URL_SAFE_NO_PAD.encode(self.ed25519_seed.as_slice()),
            mldsa87_seed_b64: URL_SAFE_NO_PAD.encode(self.mldsa87_seed.as_slice()),
        };
        let json = serde_json::to_string(&stored)?;
        Ok(Zeroizing::new(json))
    }

    pub fn import_seeds_json(raw: &str) -> Result<Self, PqcError> {
        let stored: StoredIdentitySeeds = serde_json::from_str(raw)?;
        if stored.suite_id != PQ_SUITE_ID {
            return Err(PqcError::UnsupportedSuite(stored.suite_id));
        }
        let ed_seed = Zeroizing::new(decode_fixed::<32>(&stored.ed25519_seed_b64, "ed25519Seed")?);
        let ml_seed = Zeroizing::new(decode_fixed::<32>(&stored.mldsa87_seed_b64, "mldsa87Seed")?);
        Ok(Self::from_seeds(*ed_seed, *ml_seed))
    }

    /// Loads or creates a persistent hybrid identity keypair at `path`, sealed at rest
    /// with AES-256-GCM + HKDF-SHA-384 and written atomically with `0o600` permissions.
    pub fn load_or_create(path: &Path) -> Result<Self, PqcError> {
        let key_dir = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let master_key = load_or_create_identity_master_key(key_dir)?;

        match fs::symlink_metadata(path) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_file() {
                    return Err(PqcError::InvalidKey(
                        "identity file must be a regular non-symlink file".to_owned(),
                    ));
                }
                let raw = Zeroizing::new(fs::read_to_string(path)?);
                if let Ok(sealed) = serde_json::from_str::<SealedIdentityEnvelope>(&raw) {
                    verify_private_file_metadata(path)?;
                    let seeds_json = unseal_identity_seeds(&sealed, &master_key)?;
                    return Self::import_seeds_json(&seeds_json);
                }
                // Transparently upgrade legacy plaintext seed files in place to sealed 0o600 format.
                let legacy = Self::import_seeds_json(&raw)?;
                let seeds_json = legacy.export_seeds_json()?;
                let sealed_bytes = seal_identity_seeds(seeds_json.as_bytes(), &master_key)?;
                write_atomic_0600(path, &sealed_bytes)?;
                return Ok(legacy);
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(PqcError::Io(err)),
        }

        let generated = Self::generate();
        let seeds_json = generated.export_seeds_json()?;
        let sealed_bytes = seal_identity_seeds(seeds_json.as_bytes(), &master_key)?;
        write_atomic_0600(path, &sealed_bytes)?;
        Ok(generated)
    }

    /// Produces a hybrid `Ed25519 + ML-DSA-87` signature over `domain` and `payload`.
    pub fn sign(&self, domain: &str, payload: &[u8]) -> HybridSignature {
        let transcript = signature_transcript(PQ_SUITE_ID, domain, payload);
        let ed_sig = self.ed25519_sk.sign(&transcript);
        let mldsa_sig = self.mldsa87_sk.sign(&transcript);
        let mldsa_sig_bytes = mldsa_sig.to_bytes();

        HybridSignature {
            suite_id: PQ_SUITE_ID.to_owned(),
            ed25519_sig_b64: URL_SAFE_NO_PAD.encode(ed_sig.to_bytes()),
            mldsa87_sig_b64: URL_SAFE_NO_PAD.encode(mldsa_sig_bytes.as_slice()),
        }
    }
}

/// Strictly verifies BOTH `Ed25519` AND `ML-DSA-87` signatures against `public_key`.
/// Fails closed if either signature, the suite ID, or the key fingerprint is invalid.
pub fn verify_hybrid_signature(
    public_key: &HybridIdentityPublicKey,
    domain: &str,
    payload: &[u8],
    signature: &HybridSignature,
) -> Result<(), PqcError> {
    if signature.suite_id != PQ_SUITE_ID {
        return Err(PqcError::UnsupportedSuite(signature.suite_id.clone()));
    }
    let (ed_vk, mldsa_vk) = public_key.validate()?;
    let transcript = signature_transcript(PQ_SUITE_ID, domain, payload);

    let ed_sig_bytes = decode_fixed::<64>(&signature.ed25519_sig_b64, "ed25519Sig")?;
    let ed_sig = Ed25519Signature::from_bytes(&ed_sig_bytes);
    ed_vk
        .verify(&transcript, &ed_sig)
        .map_err(|e| PqcError::SignatureInvalid(format!("ed25519: {e}")))?;

    let mldsa_sig_bytes = decode_b64(&signature.mldsa87_sig_b64, "mldsa87Sig")?;
    let mldsa_sig = MlDsaSignature::<MlDsa87>::try_from(mldsa_sig_bytes.as_slice())
        .map_err(|_| PqcError::SignatureInvalid("ml-dsa-87 encoding invalid".to_owned()))?;
    mldsa_vk
        .verify(&transcript, &mldsa_sig)
        .map_err(|e| PqcError::SignatureInvalid(format!("ml-dsa-87: {e}")))?;

    Ok(())
}

/// Canonical byte payload signed when answering a Harpia Collab decision.
/// Binds `verdict` ("approve" | "revise") so a MITM cannot flip a revision request into an approval.
#[allow(clippy::too_many_arguments)]
pub fn canonical_decision_payload(
    hub_id: &str,
    topic_id: &str,
    decision_id: &str,
    selected_option_id: Option<&str>,
    custom_answer: Option<&str>,
    comment: Option<&str>,
    verdict: Option<&str>,
    answered_by_user_id: &str,
) -> Vec<u8> {
    let comment_hash = comment.map(|c| sha384_hex(c.as_bytes()));
    let canonical = serde_json::json!({
        "v": 2,
        "hubId": hub_id,
        "topicId": topic_id,
        "decisionId": decision_id,
        "selectedOptionId": selected_option_id,
        "customAnswer": custom_answer,
        "commentSha384": comment_hash,
        "verdict": verdict.unwrap_or("approve"),
        "answeredByUserId": answered_by_user_id,
    });
    serde_json::to_vec(&canonical).unwrap_or_default()
}

// ============================================================================
// Hybrid Post-Quantum Channel Handshake (X25519 + ML-KEM-1024 + HKDF-SHA-384)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PqHandshakeOffer {
    pub handshake_id: String,
    pub hub_id: String,
    pub suite_id: String,
    pub server_identity: HybridIdentityPublicKey,
    pub server_nonce_b64: String,
    pub server_x25519_pk_b64: String,
    pub server_mlkem1024_ek_b64: String,
    pub offer_signature: HybridSignature,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PqHandshakeFinish {
    pub handshake_id: String,
    pub suite_id: String,
    pub client_nonce_b64: String,
    pub client_x25519_pk_b64: String,
    pub mlkem1024_ct_b64: String,
    pub client_confirm_b64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PqHandshakeComplete {
    pub channel_id: String,
    pub suite_id: String,
    pub server_fingerprint: String,
    pub server_confirm_b64: String,
}

pub struct ServerPendingHandshake {
    pub handshake_id: String,
    pub hub_id: String,
    pub server_fingerprint: String,
    pub server_nonce: [u8; 32],
    pub server_x25519_sk: X25519StaticSecret,
    pub server_x25519_pk: [u8; 32],
    pub server_mlkem_dk: DecapsulationKey<MlKem1024>,
    pub server_mlkem_ek_bytes: Vec<u8>,
    pub created_at_ms: u64,
}

fn offer_signing_bytes(
    suite_id: &str,
    hub_id: &str,
    handshake_id: &str,
    server_nonce: &[u8; 32],
    server_x25519_pk: &[u8; 32],
    server_mlkem_ek: &[u8],
) -> Vec<u8> {
    let mut buf = Vec::with_capacity(128 + server_mlkem_ek.len());
    buf.extend_from_slice((suite_id.len() as u64).to_be_bytes().as_slice());
    buf.extend_from_slice(suite_id.as_bytes());
    buf.extend_from_slice((hub_id.len() as u64).to_be_bytes().as_slice());
    buf.extend_from_slice(hub_id.as_bytes());
    buf.extend_from_slice((handshake_id.len() as u64).to_be_bytes().as_slice());
    buf.extend_from_slice(handshake_id.as_bytes());
    buf.extend_from_slice(server_nonce);
    buf.extend_from_slice(server_x25519_pk);
    buf.extend_from_slice((server_mlkem_ek.len() as u64).to_be_bytes().as_slice());
    buf.extend_from_slice(server_mlkem_ek);
    buf
}

#[allow(clippy::too_many_arguments)]
fn handshake_transcript_hash(
    suite_id: &str,
    hub_id: &str,
    handshake_id: &str,
    server_fingerprint: &str,
    server_nonce: &[u8; 32],
    client_nonce: &[u8; 32],
    server_x25519_pk: &[u8; 32],
    client_x25519_pk: &[u8; 32],
    server_mlkem_ek: &[u8],
    mlkem_ct: &[u8],
) -> [u8; 48] {
    let mut hasher = Sha384::new();
    hasher.update(HANDSHAKE_TH_DOMAIN);
    hasher.update((suite_id.len() as u64).to_be_bytes());
    hasher.update(suite_id.as_bytes());
    hasher.update((hub_id.len() as u64).to_be_bytes());
    hasher.update(hub_id.as_bytes());
    hasher.update((handshake_id.len() as u64).to_be_bytes());
    hasher.update(handshake_id.as_bytes());
    hasher.update((server_fingerprint.len() as u64).to_be_bytes());
    hasher.update(server_fingerprint.as_bytes());
    hasher.update(server_nonce);
    hasher.update(client_nonce);
    hasher.update(server_x25519_pk);
    hasher.update(client_x25519_pk);
    hasher.update((server_mlkem_ek.len() as u64).to_be_bytes());
    hasher.update(server_mlkem_ek);
    hasher.update((mlkem_ct.len() as u64).to_be_bytes());
    hasher.update(mlkem_ct);
    let digest = hasher.finalize();
    let mut out = [0u8; 48];
    out.copy_from_slice(&digest);
    out
}

struct DerivedChannelKeys {
    c2s_key: Zeroizing<[u8; 32]>,
    s2c_key: Zeroizing<[u8; 32]>,
    c2s_iv: Zeroizing<[u8; 12]>,
    s2c_iv: Zeroizing<[u8; 12]>,
    client_confirm: Zeroizing<[u8; 32]>,
    server_confirm: Zeroizing<[u8; 32]>,
}

fn derive_hybrid_channel_keys(
    mlkem_ss: &[u8],
    x25519_ss: &[u8; 32],
    transcript_hash: &[u8; 48],
) -> Result<DerivedChannelKeys, PqcError> {
    // Reject all-zero X25519 shared secret (low-order point defense).
    if x25519_ss.ct_eq(&[0u8; 32]).unwrap_u8() == 1 {
        return Err(PqcError::KeyExchangeFailed(
            "degenerate x25519 shared secret rejected".to_owned(),
        ));
    }

    let mut ikm = Zeroizing::new(Vec::with_capacity(mlkem_ss.len() + x25519_ss.len()));
    ikm.extend_from_slice(mlkem_ss);
    ikm.extend_from_slice(x25519_ss);

    let hk = Hkdf::<Sha384>::new(Some(transcript_hash), &ikm);

    let mut c2s_key = Zeroizing::new([0u8; 32]);
    let mut s2c_key = Zeroizing::new([0u8; 32]);
    let mut c2s_iv = Zeroizing::new([0u8; 12]);
    let mut s2c_iv = Zeroizing::new([0u8; 12]);
    let mut client_confirm = Zeroizing::new([0u8; 32]);
    let mut server_confirm = Zeroizing::new([0u8; 32]);

    hk.expand(b"harpia-pq-v1/c2s-key", c2s_key.as_mut())
        .map_err(|_| PqcError::KdfFailed)?;
    hk.expand(b"harpia-pq-v1/s2c-key", s2c_key.as_mut())
        .map_err(|_| PqcError::KdfFailed)?;
    hk.expand(b"harpia-pq-v1/c2s-iv", c2s_iv.as_mut())
        .map_err(|_| PqcError::KdfFailed)?;
    hk.expand(b"harpia-pq-v1/s2c-iv", s2c_iv.as_mut())
        .map_err(|_| PqcError::KdfFailed)?;
    hk.expand(b"harpia-pq-v1/client-confirm", client_confirm.as_mut())
        .map_err(|_| PqcError::KdfFailed)?;
    hk.expand(b"harpia-pq-v1/server-confirm", server_confirm.as_mut())
        .map_err(|_| PqcError::KdfFailed)?;

    Ok(DerivedChannelKeys {
        c2s_key,
        s2c_key,
        c2s_iv,
        s2c_iv,
        client_confirm,
        server_confirm,
    })
}

/// Server step 1: generates ephemeral `X25519 + ML-KEM-1024` offer signed by server hybrid identity.
pub fn server_create_handshake_offer(
    hub_id: &str,
    server_identity: &HybridIdentityKeypair,
    now_ms: u64,
) -> (PqHandshakeOffer, ServerPendingHandshake) {
    let handshake_id = Uuid::new_v4().to_string();
    let mut server_nonce = [0u8; 32];
    fill_random_bytes(&mut server_nonce);

    let mut x25519_secret_bytes = Zeroizing::new([0u8; 32]);
    fill_random_bytes(x25519_secret_bytes.as_mut());
    let server_x25519_sk = X25519StaticSecret::from(*x25519_secret_bytes);
    let server_x25519_pk = X25519PublicKey::from(&server_x25519_sk).to_bytes();

    let (server_mlkem_dk, server_mlkem_ek) = MlKem1024::generate_keypair();
    let server_mlkem_ek_bytes = server_mlkem_ek.to_bytes().as_slice().to_vec();

    let offer_payload = offer_signing_bytes(
        PQ_SUITE_ID,
        hub_id,
        &handshake_id,
        &server_nonce,
        &server_x25519_pk,
        &server_mlkem_ek_bytes,
    );
    let offer_signature = server_identity.sign(HANDSHAKE_OFFER_DOMAIN, &offer_payload);

    let offer = PqHandshakeOffer {
        handshake_id: handshake_id.clone(),
        hub_id: hub_id.to_owned(),
        suite_id: PQ_SUITE_ID.to_owned(),
        server_identity: server_identity.public_key().clone(),
        server_nonce_b64: URL_SAFE_NO_PAD.encode(server_nonce),
        server_x25519_pk_b64: URL_SAFE_NO_PAD.encode(server_x25519_pk),
        server_mlkem1024_ek_b64: URL_SAFE_NO_PAD.encode(&server_mlkem_ek_bytes),
        offer_signature,
    };

    let pending = ServerPendingHandshake {
        handshake_id,
        hub_id: hub_id.to_owned(),
        server_fingerprint: server_identity.fingerprint().to_owned(),
        server_nonce,
        server_x25519_sk,
        server_x25519_pk,
        server_mlkem_dk,
        server_mlkem_ek_bytes,
        created_at_ms: now_ms,
    };

    (offer, pending)
}

/// Client step 2: verifies server hybrid identity & pinned fingerprint, encapsulates `X25519 + ML-KEM-1024`.
pub fn client_accept_handshake_offer(
    offer: &PqHandshakeOffer,
    pinned_server_fingerprint: Option<&str>,
) -> Result<(PqHandshakeFinish, ClientPendingChannel), PqcError> {
    if offer.suite_id != PQ_SUITE_ID {
        return Err(PqcError::UnsupportedSuite(offer.suite_id.clone()));
    }

    // Validate key structure & SHA-384 fingerprint integrity.
    offer.server_identity.validate()?;

    // Enforce pinned server fingerprint when present (fail closed on mismatch).
    if let Some(expected_fp) = pinned_server_fingerprint
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && expected_fp
            .as_bytes()
            .ct_eq(offer.server_identity.fingerprint.as_bytes())
            .unwrap_u8()
            != 1
    {
        return Err(PqcError::FingerprintMismatch {
            expected: expected_fp.to_owned(),
            actual: offer.server_identity.fingerprint.clone(),
        });
    }

    let server_nonce = decode_fixed::<32>(&offer.server_nonce_b64, "serverNonce")?;
    let server_x25519_pk = decode_fixed::<32>(&offer.server_x25519_pk_b64, "serverX25519Pk")?;
    let server_mlkem_ek_bytes = decode_b64(&offer.server_mlkem1024_ek_b64, "serverMlkem1024Ek")?;

    // Verify server's hybrid Ed25519 + ML-DSA-87 signature over the full offer transcript.
    let offer_payload = offer_signing_bytes(
        &offer.suite_id,
        &offer.hub_id,
        &offer.handshake_id,
        &server_nonce,
        &server_x25519_pk,
        &server_mlkem_ek_bytes,
    );
    verify_hybrid_signature(
        &offer.server_identity,
        HANDSHAKE_OFFER_DOMAIN,
        &offer_payload,
        &offer.offer_signature,
    )?;

    // Classical X25519 ephemeral exchange.
    let mut client_x25519_sk_bytes = Zeroizing::new([0u8; 32]);
    fill_random_bytes(client_x25519_sk_bytes.as_mut());
    let client_x25519_sk = X25519StaticSecret::from(*client_x25519_sk_bytes);
    let client_x25519_pk = X25519PublicKey::from(&client_x25519_sk).to_bytes();
    let x25519_ss = Zeroizing::new(
        client_x25519_sk
            .diffie_hellman(&X25519PublicKey::from(server_x25519_pk))
            .to_bytes(),
    );

    // Post-Quantum ML-KEM-1024 encapsulation (NIST FIPS 203 Category 5).
    let ek_arr = server_mlkem_ek_bytes.as_slice().try_into().map_err(|_| {
        PqcError::InvalidKey("invalid ml-kem-1024 encapsulation key length".to_owned())
    })?;
    let mlkem_ek = EncapsulationKey::<MlKem1024>::new(&ek_arr)
        .map_err(|_| PqcError::InvalidKey("malformed ml-kem-1024 encapsulation key".to_owned()))?;
    let (mlkem_ct, mlkem_ss) = mlkem_ek.encapsulate();
    let mlkem_ct_bytes = mlkem_ct.as_slice().to_vec();
    let mlkem_ss_bytes = Zeroizing::new(mlkem_ss.as_slice().to_vec());

    let mut client_nonce = [0u8; 32];
    fill_random_bytes(&mut client_nonce);

    let th = handshake_transcript_hash(
        PQ_SUITE_ID,
        &offer.hub_id,
        &offer.handshake_id,
        &offer.server_identity.fingerprint,
        &server_nonce,
        &client_nonce,
        &server_x25519_pk,
        &client_x25519_pk,
        &server_mlkem_ek_bytes,
        &mlkem_ct_bytes,
    );

    let derived = derive_hybrid_channel_keys(&mlkem_ss_bytes, &x25519_ss, &th)?;

    let finish = PqHandshakeFinish {
        handshake_id: offer.handshake_id.clone(),
        suite_id: PQ_SUITE_ID.to_owned(),
        client_nonce_b64: URL_SAFE_NO_PAD.encode(client_nonce),
        client_x25519_pk_b64: URL_SAFE_NO_PAD.encode(client_x25519_pk),
        mlkem1024_ct_b64: URL_SAFE_NO_PAD.encode(&mlkem_ct_bytes),
        client_confirm_b64: URL_SAFE_NO_PAD.encode(derived.client_confirm.as_slice()),
    };

    let pending_channel = ClientPendingChannel {
        server_fingerprint: offer.server_identity.fingerprint.clone(),
        derived,
    };

    Ok((finish, pending_channel))
}

pub struct ClientPendingChannel {
    server_fingerprint: String,
    derived: DerivedChannelKeys,
}

impl ClientPendingChannel {
    /// Client step 4: verifies server confirmation MAC and activates the encrypted PQ channel.
    pub fn finalize(self, complete: &PqHandshakeComplete) -> Result<PqChannel, PqcError> {
        if complete.suite_id != PQ_SUITE_ID {
            return Err(PqcError::UnsupportedSuite(complete.suite_id.clone()));
        }
        if complete
            .server_fingerprint
            .as_bytes()
            .ct_eq(self.server_fingerprint.as_bytes())
            .unwrap_u8()
            != 1
        {
            return Err(PqcError::FingerprintMismatch {
                expected: self.server_fingerprint,
                actual: complete.server_fingerprint.clone(),
            });
        }
        let server_confirm = decode_fixed::<32>(&complete.server_confirm_b64, "serverConfirm")?;
        if server_confirm
            .ct_eq(self.derived.server_confirm.as_slice())
            .unwrap_u8()
            != 1
        {
            return Err(PqcError::ConfirmMismatch);
        }

        PqChannel::new(
            complete.channel_id.clone(),
            PqChannelRole::Client,
            self.derived.c2s_key,
            self.derived.s2c_key,
            self.derived.c2s_iv,
            self.derived.s2c_iv,
        )
    }
}

/// Server step 3: decapsulates `X25519 + ML-KEM-1024`, verifies client confirm, activates channel.
pub fn server_complete_handshake(
    pending: ServerPendingHandshake,
    finish: &PqHandshakeFinish,
) -> Result<(PqHandshakeComplete, PqChannel), PqcError> {
    if finish.suite_id != PQ_SUITE_ID {
        return Err(PqcError::UnsupportedSuite(finish.suite_id.clone()));
    }
    if finish.handshake_id != pending.handshake_id {
        return Err(PqcError::KeyExchangeFailed(
            "handshakeId mismatch".to_owned(),
        ));
    }

    let client_nonce = decode_fixed::<32>(&finish.client_nonce_b64, "clientNonce")?;
    let client_x25519_pk = decode_fixed::<32>(&finish.client_x25519_pk_b64, "clientX25519Pk")?;
    let mlkem_ct_bytes = decode_b64(&finish.mlkem1024_ct_b64, "mlkem1024Ct")?;
    let client_confirm = decode_fixed::<32>(&finish.client_confirm_b64, "clientConfirm")?;

    let x25519_ss = Zeroizing::new(
        pending
            .server_x25519_sk
            .diffie_hellman(&X25519PublicKey::from(client_x25519_pk))
            .to_bytes(),
    );

    let mlkem_ct: MlKemCiphertext<MlKem1024> =
        mlkem_ct_bytes.as_slice().try_into().map_err(|_| {
            PqcError::KeyExchangeFailed("invalid ml-kem-1024 ciphertext length".to_owned())
        })?;
    let mlkem_ss = pending.server_mlkem_dk.decapsulate(&mlkem_ct);
    let mlkem_ss_bytes = Zeroizing::new(mlkem_ss.as_slice().to_vec());

    let th = handshake_transcript_hash(
        PQ_SUITE_ID,
        &pending.hub_id,
        &pending.handshake_id,
        &pending.server_fingerprint,
        &pending.server_nonce,
        &client_nonce,
        &pending.server_x25519_pk,
        &client_x25519_pk,
        &pending.server_mlkem_ek_bytes,
        &mlkem_ct_bytes,
    );

    let derived = derive_hybrid_channel_keys(&mlkem_ss_bytes, &x25519_ss, &th)?;
    if client_confirm
        .ct_eq(derived.client_confirm.as_slice())
        .unwrap_u8()
        != 1
    {
        return Err(PqcError::ConfirmMismatch);
    }

    let channel_id = Uuid::new_v4().to_string();
    let complete = PqHandshakeComplete {
        channel_id: channel_id.clone(),
        suite_id: PQ_SUITE_ID.to_owned(),
        server_fingerprint: pending.server_fingerprint,
        server_confirm_b64: URL_SAFE_NO_PAD.encode(derived.server_confirm.as_slice()),
    };

    let channel = PqChannel::new(
        channel_id,
        PqChannelRole::Server,
        derived.s2c_key,
        derived.c2s_key,
        derived.s2c_iv,
        derived.c2s_iv,
    )?;

    Ok((complete, channel))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PqChannelRole {
    Client,
    Server,
}

/// Authenticated AES-256-GCM encrypted frame inside a negotiated Hybrid PQ channel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PqEnvelope {
    pub suite_id: String,
    pub channel_id: String,
    pub seq: u64,
    pub ciphertext_b64: String,
}

const REPLAY_WINDOW_BITS: u64 = 64;

/// Bidirectional stateful AES-256-GCM channel derived from `X25519 + ML-KEM-1024 + HKDF-SHA-384`.
/// Caches expanded AES-256 key schedules and static AAD prefixes, and enforces a 64-bit
/// sliding replay window (RFC 6479) so concurrent RPCs succeed without false replay errors.
pub struct PqChannel {
    channel_id: String,
    send_cipher: Aes256Gcm,
    recv_cipher: Aes256Gcm,
    send_iv: Zeroizing<[u8; 12]>,
    recv_iv: Zeroizing<[u8; 12]>,
    send_aad_prefix: Vec<u8>,
    recv_aad_prefix: Vec<u8>,
    send_seq: u64,
    highest_recv_seq: u64,
    recv_window: u64,
}

impl PqChannel {
    fn new(
        channel_id: String,
        role: PqChannelRole,
        send_key: Zeroizing<[u8; 32]>,
        recv_key: Zeroizing<[u8; 32]>,
        send_iv: Zeroizing<[u8; 12]>,
        recv_iv: Zeroizing<[u8; 12]>,
    ) -> Result<Self, PqcError> {
        let send_cipher =
            Aes256Gcm::new_from_slice(&*send_key).map_err(|_| PqcError::EncryptFailed)?;
        let recv_cipher =
            Aes256Gcm::new_from_slice(&*recv_key).map_err(|_| PqcError::DecryptFailed)?;
        let (send_dir, recv_dir) = match role {
            PqChannelRole::Client => ("c2s", "s2c"),
            PqChannelRole::Server => ("s2c", "c2s"),
        };
        let send_aad_prefix = Self::build_aad_prefix(&channel_id, send_dir);
        let recv_aad_prefix = Self::build_aad_prefix(&channel_id, recv_dir);
        Ok(Self {
            channel_id,
            send_cipher,
            recv_cipher,
            send_iv,
            recv_iv,
            send_aad_prefix,
            recv_aad_prefix,
            send_seq: 0,
            highest_recv_seq: 0,
            recv_window: 0,
        })
    }

    pub fn channel_id(&self) -> &str {
        &self.channel_id
    }

    fn build_aad_prefix(channel_id: &str, direction: &str) -> Vec<u8> {
        let mut aad = Vec::with_capacity(
            FRAME_AAD_DOMAIN.len() + PQ_SUITE_ID.len() + channel_id.len() + direction.len() + 3,
        );
        aad.extend_from_slice(FRAME_AAD_DOMAIN);
        aad.extend_from_slice(PQ_SUITE_ID.as_bytes());
        aad.push(0);
        aad.extend_from_slice(channel_id.as_bytes());
        aad.push(0);
        aad.extend_from_slice(direction.as_bytes());
        aad.push(0);
        aad
    }

    fn compute_nonce(iv_salt: &[u8; 12], seq: u64) -> [u8; 12] {
        let mut nonce = *iv_salt;
        let seq_bytes = seq.to_be_bytes();
        for i in 0..8 {
            nonce[4 + i] ^= seq_bytes[i];
        }
        nonce
    }

    fn compute_aad(prefix: &[u8], seq: u64) -> Vec<u8> {
        let mut aad = Vec::with_capacity(prefix.len() + 8);
        aad.extend_from_slice(prefix);
        aad.extend_from_slice(&seq.to_be_bytes());
        aad
    }

    fn check_replay_window(&self, seq: u64) -> Result<(), PqcError> {
        if seq == 0 {
            return Err(PqcError::ReplayDetected {
                got: seq,
                last: self.highest_recv_seq,
            });
        }
        if seq > self.highest_recv_seq {
            return Ok(());
        }
        let diff = self.highest_recv_seq - seq;
        if diff >= REPLAY_WINDOW_BITS || (self.recv_window & (1u64 << diff)) != 0 {
            return Err(PqcError::ReplayDetected {
                got: seq,
                last: self.highest_recv_seq,
            });
        }
        Ok(())
    }

    fn record_replay_seq(&mut self, seq: u64) {
        if seq > self.highest_recv_seq {
            let shift = seq - self.highest_recv_seq;
            if shift >= REPLAY_WINDOW_BITS {
                self.recv_window = 1;
            } else {
                self.recv_window = (self.recv_window << shift) | 1;
            }
            self.highest_recv_seq = seq;
        } else {
            let diff = self.highest_recv_seq - seq;
            if diff < REPLAY_WINDOW_BITS {
                self.recv_window |= 1u64 << diff;
            }
        }
    }

    pub fn seal(&mut self, plaintext: &[u8]) -> Result<PqEnvelope, PqcError> {
        let next_seq = self
            .send_seq
            .checked_add(1)
            .ok_or(PqcError::SequenceExhausted)?;
        let nonce_bytes = Self::compute_nonce(&self.send_iv, next_seq);
        let nonce = Nonce::from(nonce_bytes);
        let aad = Self::compute_aad(&self.send_aad_prefix, next_seq);

        let ciphertext = self
            .send_cipher
            .encrypt(
                &nonce,
                Payload {
                    msg: plaintext,
                    aad: &aad,
                },
            )
            .map_err(|_| PqcError::EncryptFailed)?;

        self.send_seq = next_seq;
        Ok(PqEnvelope {
            suite_id: PQ_SUITE_ID.to_owned(),
            channel_id: self.channel_id.clone(),
            seq: next_seq,
            ciphertext_b64: URL_SAFE_NO_PAD.encode(ciphertext),
        })
    }

    pub fn open(&mut self, envelope: &PqEnvelope) -> Result<Vec<u8>, PqcError> {
        if envelope.suite_id != PQ_SUITE_ID {
            return Err(PqcError::UnsupportedSuite(envelope.suite_id.clone()));
        }
        if envelope.channel_id != self.channel_id {
            return Err(PqcError::DecryptFailed);
        }
        self.check_replay_window(envelope.seq)?;

        let ciphertext = decode_b64(&envelope.ciphertext_b64, "ciphertext")?;
        let nonce_bytes = Self::compute_nonce(&self.recv_iv, envelope.seq);
        let nonce = Nonce::from(nonce_bytes);
        let aad = Self::compute_aad(&self.recv_aad_prefix, envelope.seq);

        let plaintext = self
            .recv_cipher
            .decrypt(
                &nonce,
                Payload {
                    msg: &ciphertext,
                    aad: &aad,
                },
            )
            .map_err(|_| PqcError::DecryptFailed)?;

        self.record_replay_seq(envelope.seq);
        Ok(plaintext)
    }
}

// ============================================================================
// Memory-Hard Argon2id Password Hashing (RFC 9106)
// ============================================================================

/// Hashes a password with memory-hard `Argon2id` (RFC 9106, PHC format `$argon2id$v=19$...`).
pub fn hash_password_argon2id(password: &str) -> Result<String, PqcError> {
    let argon2 = Argon2::default();
    let hash = argon2
        .hash_password(password.as_bytes())
        .map_err(|e| PqcError::PasswordHashFailed(e.to_string()))?;
    Ok(hash.to_string())
}

/// Verifies a password against an `$argon2id$...` PHC hash.
pub fn verify_password_argon2id(password: &str, phc_hash: &str) -> bool {
    let Ok(parsed) = PasswordHash::new(phc_hash) else {
        return false;
    };
    Argon2::default()
        .verify_password(password.as_bytes(), &parsed)
        .is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hybrid_signature_roundtrip_and_strict_and_enforcement() {
        let kp = HybridIdentityKeypair::generate();
        let pk = kp.public_key().clone();
        let payload = b"approve variant 2 for frontdesk dashboard";
        let sig = kp.sign(DECISION_SIG_DOMAIN, payload);

        assert!(verify_hybrid_signature(&pk, DECISION_SIG_DOMAIN, payload, &sig).is_ok());

        // Negative control 1: tampered Ed25519 signature MUST fail even if ML-DSA-87 is untouched.
        let mut bad_ed = sig.clone();
        let mut ed_bytes = URL_SAFE_NO_PAD
            .decode(&bad_ed.ed25519_sig_b64)
            .unwrap_or_default();
        if let Some(first) = ed_bytes.first_mut() {
            *first ^= 0xFF;
        }
        bad_ed.ed25519_sig_b64 = URL_SAFE_NO_PAD.encode(ed_bytes);
        assert!(verify_hybrid_signature(&pk, DECISION_SIG_DOMAIN, payload, &bad_ed).is_err());

        // Negative control 2: tampered ML-DSA-87 signature MUST fail even if Ed25519 is untouched.
        let mut bad_ml = sig.clone();
        let mut ml_bytes = URL_SAFE_NO_PAD
            .decode(&bad_ml.mldsa87_sig_b64)
            .unwrap_or_default();
        if let Some(first) = ml_bytes.first_mut() {
            *first ^= 0xFF;
        }
        bad_ml.mldsa87_sig_b64 = URL_SAFE_NO_PAD.encode(ml_bytes);
        assert!(verify_hybrid_signature(&pk, DECISION_SIG_DOMAIN, payload, &bad_ml).is_err());

        // Negative control 3: wrong domain or tampered payload MUST fail.
        assert!(verify_hybrid_signature(&pk, "wrong-domain", payload, &sig).is_err());
        assert!(verify_hybrid_signature(&pk, DECISION_SIG_DOMAIN, b"tampered", &sig).is_err());

        // Negative control 4: suite downgrade MUST fail.
        let mut downgraded = sig;
        downgraded.suite_id = "classical-ed25519-only".to_owned();
        assert!(verify_hybrid_signature(&pk, DECISION_SIG_DOMAIN, payload, &downgraded).is_err());

        // Negative control 5: flipping verdict from "revise" -> "approve" MUST fail closed.
        let revise_payload = canonical_decision_payload(
            "hub-1",
            "topic-1",
            "dec-1",
            Some("v2"),
            None,
            Some("tweak header"),
            Some("revise"),
            "kermit",
        );
        let approve_payload = canonical_decision_payload(
            "hub-1",
            "topic-1",
            "dec-1",
            Some("v2"),
            None,
            Some("tweak header"),
            Some("approve"),
            "kermit",
        );
        let revise_sig = kp.sign(DECISION_SIG_DOMAIN, &revise_payload);
        assert!(
            verify_hybrid_signature(&pk, DECISION_SIG_DOMAIN, &revise_payload, &revise_sig).is_ok()
        );
        assert!(
            verify_hybrid_signature(&pk, DECISION_SIG_DOMAIN, &approve_payload, &revise_sig)
                .is_err()
        );
    }

    #[test]
    fn hybrid_handshake_encrypted_channel_and_negative_controls() {
        let server_id = HybridIdentityKeypair::generate();
        let hub_id = "hub-test-pq";

        let (offer, pending_srv) = server_create_handshake_offer(hub_id, &server_id, 1_000);

        // Negative control: wrong pinned server fingerprint MUST fail closed.
        let wrong_pin = client_accept_handshake_offer(&offer, Some("sha384:0000deadbeef"));
        assert!(matches!(
            wrong_pin,
            Err(PqcError::FingerprintMismatch { .. })
        ));

        // Negative control: tampered suite_id (downgrade) MUST fail closed.
        let mut downgraded_offer = offer.clone();
        downgraded_offer.suite_id = "x25519-only".to_owned();
        assert!(matches!(
            client_accept_handshake_offer(&downgraded_offer, None),
            Err(PqcError::UnsupportedSuite(_))
        ));

        // Happy path with pinned fingerprint verification.
        let (finish, pending_cli) =
            match client_accept_handshake_offer(&offer, Some(server_id.fingerprint())) {
                Ok(pair) => pair,
                Err(e) => {
                    assert!(e.to_string().is_empty(), "client accept failed: {e}");
                    return;
                }
            };

        let (complete, mut server_ch) = match server_complete_handshake(pending_srv, &finish) {
            Ok(pair) => pair,
            Err(e) => {
                assert!(e.to_string().is_empty(), "server complete failed: {e}");
                return;
            }
        };

        let mut client_ch = match pending_cli.finalize(&complete) {
            Ok(ch) => ch,
            Err(e) => {
                assert!(e.to_string().is_empty(), "client finalize failed: {e}");
                return;
            }
        };

        // Bidirectional AES-256-GCM traffic.
        let env1 = match client_ch.seal(b"hello post-quantum hub") {
            Ok(env) => env,
            Err(e) => {
                assert!(e.to_string().is_empty(), "seal failed: {e}");
                return;
            }
        };
        let pt1 = match server_ch.open(&env1) {
            Ok(pt) => pt,
            Err(e) => {
                assert!(e.to_string().is_empty(), "open failed: {e}");
                return;
            }
        };
        assert_eq!(pt1, b"hello post-quantum hub");

        // Negative control: replay of sequence 1 MUST fail.
        assert!(matches!(
            server_ch.open(&env1),
            Err(PqcError::ReplayDetected { got: 1, last: 1 })
        ));

        // Negative control: reflecting c2s frame back to client MUST fail (directional keys + AAD).
        assert!(client_ch.open(&env1).is_err());

        // Server -> Client reply succeeds.
        let env2 = match server_ch.seal(b"decision verified by ml-dsa-87") {
            Ok(env) => env,
            Err(e) => {
                assert!(e.to_string().is_empty(), "server seal failed: {e}");
                return;
            }
        };
        let pt2 = match client_ch.open(&env2) {
            Ok(pt) => pt,
            Err(e) => {
                assert!(e.to_string().is_empty(), "client open failed: {e}");
                return;
            }
        };
        assert_eq!(pt2, b"decision verified by ml-dsa-87");
        // Out-of-order concurrent delivery within the 64-bit sliding window succeeds,
        // while exact replays and forged frames remain strictly rejected.
        let env_a = match client_ch.seal(b"concurrent-req-a") {
            Ok(env) => env,
            Err(e) => {
                assert!(e.to_string().is_empty(), "seal a failed: {e}");
                return;
            }
        };
        let env_b = match client_ch.seal(b"concurrent-req-b") {
            Ok(env) => env,
            Err(e) => {
                assert!(e.to_string().is_empty(), "seal b failed: {e}");
                return;
            }
        };
        // Forged higher-seq frame MUST fail and MUST NOT advance/poison the replay window.
        let mut forged = env_b.clone();
        forged.seq = 99;
        assert!(server_ch.open(&forged).is_err());

        // B arrives before A (concurrent HTTP requests).
        assert_eq!(
            server_ch.open(&env_b).ok().as_deref(),
            Some(b"concurrent-req-b".as_slice())
        );
        assert_eq!(
            server_ch.open(&env_a).ok().as_deref(),
            Some(b"concurrent-req-a".as_slice())
        );
        // Replaying A or B after acceptance MUST fail closed.
        assert!(matches!(
            server_ch.open(&env_a),
            Err(PqcError::ReplayDetected { .. })
        ));
        assert!(matches!(
            server_ch.open(&env_b),
            Err(PqcError::ReplayDetected { .. })
        ));
    }

    #[test]
    fn argon2id_hash_and_verify() {
        let hash = match hash_password_argon2id("SuperSecurePQ#2026!") {
            Ok(h) => h,
            Err(e) => {
                assert!(e.to_string().is_empty(), "argon2 hash failed: {e}");
                return;
            }
        };
        assert!(hash.starts_with("$argon2id$"));
        assert!(verify_password_argon2id("SuperSecurePQ#2026!", &hash));
        assert!(!verify_password_argon2id("wrong-password", &hash));
    }

    #[test]
    fn pq_identity_seeds_are_sealed_at_rest_with_0600_and_tamper_checked() {
        let dir = std::env::temp_dir().join(format!("harpia-pqc-seal-{}", Uuid::new_v4()));
        let id_path = dir.join("hub-pq-identity.json");

        let kp1 = match HybridIdentityKeypair::load_or_create(&id_path) {
            Ok(k) => k,
            Err(e) => {
                assert!(e.to_string().is_empty(), "load_or_create failed: {e}");
                return;
            }
        };

        // Raw file on disk MUST NOT contain plaintext seed keys.
        let disk_text = fs::read_to_string(&id_path).unwrap_or_default();
        assert!(!disk_text.contains("ed25519SeedB64"));
        assert!(!disk_text.contains("mldsa87SeedB64"));
        assert!(disk_text.contains("aes-256-gcm-hkdf-sha384"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let id_mode = fs::metadata(&id_path)
                .map(|m| m.permissions().mode() & 0o777)
                .unwrap_or(0o777);
            assert_eq!(id_mode, 0o600);
            let key_mode = fs::metadata(dir.join(IDENTITY_MASTER_KEY_FILE))
                .map(|m| m.permissions().mode() & 0o777)
                .unwrap_or(0o777);
            assert_eq!(key_mode, 0o600);
        }

        // Reloading returns identical identity fingerprint.
        let kp2 = match HybridIdentityKeypair::load_or_create(&id_path) {
            Ok(k) => k,
            Err(e) => {
                assert!(e.to_string().is_empty(), "reload failed: {e}");
                return;
            }
        };
        assert_eq!(kp1.fingerprint(), kp2.fingerprint());

        // Negative control: tampering ciphertext fails closed on load.
        let mut env: SealedIdentityEnvelope = match serde_json::from_str(&disk_text) {
            Ok(v) => v,
            Err(_) => {
                let _ = fs::remove_dir_all(&dir);
                return;
            }
        };
        let mut ct = URL_SAFE_NO_PAD
            .decode(&env.ciphertext_b64)
            .unwrap_or_default();
        if let Some(first) = ct.first_mut() {
            *first ^= 0xFF;
        }
        env.ciphertext_b64 = URL_SAFE_NO_PAD.encode(ct);
        let _ = write_atomic_0600(&id_path, &serde_json::to_vec(&env).unwrap_or_default());
        assert!(matches!(
            HybridIdentityKeypair::load_or_create(&id_path),
            Err(PqcError::DecryptFailed)
        ));

        let _ = fs::remove_dir_all(&dir);
    }
}
