//! Post-Quantum Hybrid Cryptography for Harpia Studio (Pure Rust, `unsafe_code = "forbid"`).
//!
//! Provides:
//! 1. **Hybrid KEM (X-Wing: X25519 + ML-KEM-768 / FIPS 203 + SHA3-256 combiner)** for
//!    harvest-now-decrypt-later (HNDL) resistant E2EE handshakes and key wrapping.
//! 2. **Hybrid Signatures (Ed25519 `verify_strict` + ML-DSA-65 / FIPS 204)** with
//!    composite `vk_fingerprint` binding and FIPS 204 context separation for host identity,
//!    pairing transcripts, approval grants, and audit log checkpoints.
//! 3. **HKDF-SHA384 Directional Session Key Schedule** deriving isolated `c2s`, `s2c`, and
//!    `session_id` keys bound to suite ID, peer identities, nonces, and transcript hash.

use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use ed25519_dalek::{
    Signature as EdSignature, Signer, SigningKey as EdSigningKey, VerifyingKey as EdVerifyingKey,
};
use harpia_protocol::{PqcHostIdentityMeta, PqcSuite};
use hkdf::Hkdf;
use ml_dsa::{
    ExpandedSigningKey as MlDsaExpandedSigningKey, MlDsa65, Seed as MlDsaSeed,
    Signature as MlDsaSignature, VerifyingKey as MlDsaVerifyingKey,
};
use serde::{Deserialize, Serialize};
use sha2::Sha384;
use sha3::{Digest, Sha3_256};
use subtle::ConstantTimeEq;
use thiserror::Error;
use x_wing::kem::{Decapsulator, Encapsulate, KeyExport, TryDecapsulate};
use x_wing::{
    Ciphertext as XWingCiphertext, DecapsulationKeyRejectNonContrib as XWingDecapKey,
    EncapsulationKey as XWingEncapKey,
};
use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret as X25519StaticSecret};
use zeroize::Zeroizing;

use crate::sealing::{
    HostSecretStore, SealingError, VaultCipher, VaultDomain, check_regular_file_present,
    fill_random_bytes, set_dir_mode_0700, set_file_mode_0600, sync_dir,
};

pub const PQC_IDENTITY_FILENAME: &str = "host-pqc-identity.json";
const PQC_IDENTITY_AAD: &str = "harpia-host-pqc-identity-v1";
const VK_FINGERPRINT_DOMAIN: &[u8] = b"HARPIA-HYBRID-VK-V1\0";
const HYBRID_SIG_DOMAIN: &[u8] = b"HARPIA-HYBRID-SIG-V1\0";
const SESSION_KDF_SUITE: &[u8] = b"harpia-e2ee/v3/X25519-ML-KEM-768";

pub const CTX_AUDIT_CHECKPOINT: &[u8] = b"harpia-audit-ckpt-v2";
pub const CTX_PAIRING_TRANSCRIPT: &[u8] = b"harpia-pair-v3";
pub const CTX_APPROVAL_GRANT: &[u8] = b"harpia-grant-v1";

#[derive(Debug, Error)]
pub enum PqcError {
    #[error("sealing error: {0}")]
    Sealing(#[from] SealingError),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("serialization error: {0}")]
    Serde(#[from] serde_json::Error),
    #[error("invalid key material: {0}")]
    InvalidKey(String),
    #[error("invalid ciphertext: {0}")]
    InvalidCiphertext(String),
    #[error("invalid signature: {0}")]
    InvalidSignature(String),
    #[error("hybrid key encapsulation failed")]
    EncapsulateFailed,
    #[error("hybrid key decapsulation failed")]
    DecapsulateFailed,
    #[error("hybrid signing failed")]
    SignFailed,
    #[error("key derivation failed")]
    KdfFailed,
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

/// Computes the 32-byte composite identity fingerprint binding Ed25519 + ML-DSA-65 + X-Wing public keys.
pub fn compute_vk_fingerprint(ed_pk: &[u8], mldsa_pk: &[u8], xwing_ek: &[u8]) -> [u8; 32] {
    let mut hasher = Sha3_256::new();
    hasher.update(VK_FINGERPRINT_DOMAIN);
    hasher.update((ed_pk.len() as u64).to_le_bytes());
    hasher.update(ed_pk);
    hasher.update((mldsa_pk.len() as u64).to_le_bytes());
    hasher.update(mldsa_pk);
    hasher.update((xwing_ek.len() as u64).to_le_bytes());
    hasher.update(xwing_ek);
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

fn build_ed25519_domain_payload(
    ctx: &[u8],
    vk_fingerprint: &[u8; 32],
    message: &[u8],
) -> Result<Vec<u8>, PqcError> {
    if ctx.len() > 255 {
        return Err(PqcError::InvalidSignature(
            "FIPS 204 context must be <= 255 bytes".to_owned(),
        ));
    }
    let mut buf =
        Vec::with_capacity(HYBRID_SIG_DOMAIN.len() + 1 + ctx.len() + 32 + 8 + message.len());
    buf.extend_from_slice(HYBRID_SIG_DOMAIN);
    buf.push(ctx.len() as u8);
    buf.extend_from_slice(ctx);
    buf.extend_from_slice(vk_fingerprint);
    buf.extend_from_slice((message.len() as u64).to_le_bytes().as_slice());
    buf.extend_from_slice(message);
    Ok(buf)
}

/// Hybrid digital signature requiring BOTH Ed25519 (`verify_strict`) and ML-DSA-65 (FIPS 204).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HybridSignature {
    pub ed25519_sig_b64: String,
    pub ml_dsa_65_sig_b64: String,
}

/// Directional 256-bit traffic keys and session ID derived from an X-Wing shared secret via HKDF-SHA384.
pub struct HybridSessionKeys {
    pub client_to_server_key: Zeroizing<[u8; 32]>,
    pub server_to_client_key: Zeroizing<[u8; 32]>,
    pub session_id: [u8; 32],
}

/// Derives directional E2EE v3 traffic keys from a 32-byte X-Wing shared secret using HKDF-SHA384.
pub fn derive_hybrid_session_keys(
    shared_secret: &[u8; 32],
    host_id: &str,
    client_device_id: &str,
    client_nonce: &[u8; 32],
    server_nonce: &[u8; 32],
    transcript_hash: &[u8; 32],
) -> Result<HybridSessionKeys, PqcError> {
    if bool::from(shared_secret.ct_eq(&[0u8; 32])) {
        return Err(PqcError::DecapsulateFailed);
    }

    let mut salt_hasher = Sha3_256::new();
    salt_hasher.update(b"harpia-e2ee/v3/salt\0");
    salt_hasher.update(client_nonce);
    salt_hasher.update(server_nonce);
    let salt = salt_hasher.finalize();

    let hk = Hkdf::<Sha384>::new(Some(&salt), shared_secret);

    let mut info =
        Vec::with_capacity(SESSION_KDF_SUITE.len() + host_id.len() + client_device_id.len() + 64);
    info.extend_from_slice(SESSION_KDF_SUITE);
    info.push(0u8);
    info.extend_from_slice((host_id.len() as u32).to_le_bytes().as_slice());
    info.extend_from_slice(host_id.as_bytes());
    info.extend_from_slice((client_device_id.len() as u32).to_le_bytes().as_slice());
    info.extend_from_slice(client_device_id.as_bytes());
    info.extend_from_slice(transcript_hash);

    let mut okm = Zeroizing::new([0u8; 96]);
    hk.expand(&info, &mut *okm)
        .map_err(|_| PqcError::KdfFailed)?;

    let mut c2s = Zeroizing::new([0u8; 32]);
    let mut s2c = Zeroizing::new([0u8; 32]);
    let mut session_id = [0u8; 32];
    c2s.copy_from_slice(&okm[0..32]);
    s2c.copy_from_slice(&okm[32..64]);
    session_id.copy_from_slice(&okm[64..96]);

    Ok(HybridSessionKeys {
        client_to_server_key: c2s,
        server_to_client_key: s2c,
        session_id,
    })
}

/// Validates that the 32-byte X25519 component at the tail of an X-Wing encapsulation key
/// is contributory (rejects all-zero and small-order Curve25519 points).
fn validate_xwing_ek_contributory(raw_ek: &[u8]) -> Result<XWingEncapKey, PqcError> {
    let ek = XWingEncapKey::try_from(raw_ek).map_err(|_| {
        PqcError::InvalidKey(format!(
            "X-Wing encapsulation key must be {} bytes",
            x_wing::ENCAPSULATION_KEY_SIZE
        ))
    })?;
    let x25519_offset = x_wing::ENCAPSULATION_KEY_SIZE - 32;
    let pk_arr: [u8; 32] = raw_ek[x25519_offset..]
        .try_into()
        .map_err(|_| PqcError::InvalidKey("invalid X25519 key slice".to_owned()))?;
    let pk_x = X25519PublicKey::from(pk_arr);
    let mut probe_seed = Zeroizing::new([0u8; 32]);
    fill_random_bytes(&mut *probe_seed)?;
    let probe_sk = X25519StaticSecret::from(*probe_seed);
    if !probe_sk.diffie_hellman(&pk_x).was_contributory() {
        return Err(PqcError::InvalidKey(
            "non-contributory X25519 encapsulation key rejected".to_owned(),
        ));
    }
    Ok(ek)
}

/// Encapsulates a fresh 32-byte hybrid shared secret to a base64-encoded X-Wing encapsulation key.
/// Rejects non-contributory X25519 peer keys so X-Wing cannot be silently downgraded to PQ-only.
/// Returns `(ciphertext_b64, shared_secret)`.
pub fn xwing_encapsulate_to_b64(
    encap_key_b64: &str,
) -> Result<(String, Zeroizing<[u8; 32]>), PqcError> {
    let raw = BASE64
        .decode(encap_key_b64.trim())
        .map_err(|e| PqcError::InvalidKey(format!("invalid base64 X-Wing key: {e}")))?;
    let ek = validate_xwing_ek_contributory(&raw)?;
    let (ct, ss) = ek.encapsulate();
    let ss_arr: [u8; 32] = ss.into();
    let ss_bytes = Zeroizing::new(ss_arr);
    if bool::from(ss_bytes.ct_eq(&[0u8; 32])) {
        return Err(PqcError::EncapsulateFailed);
    }
    Ok((BASE64.encode(ct.as_slice()), ss_bytes))
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SealedPqcIdentityRecord {
    version: u8,
    created_at_ms: u64,
    sealed_seeds_b64: String,
}

#[derive(Serialize, Deserialize)]
struct PqcIdentitySeeds {
    xwing_seed: [u8; 32],
    ed25519_seed: [u8; 32],
    mldsa65_seed: [u8; 32],
}

impl Drop for PqcIdentitySeeds {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.xwing_seed.zeroize();
        self.ed25519_seed.zeroize();
        self.mldsa65_seed.zeroize();
    }
}

/// Host's persistent Post-Quantum Hybrid Identity (X-Wing KEM + Ed25519 + ML-DSA-65).
pub struct HostPqcIdentity {
    xwing_dk: XWingDecapKey,
    xwing_ek_bytes: Vec<u8>,
    ed_sk: EdSigningKey,
    ed_vk: EdVerifyingKey,
    mldsa_sk: MlDsaExpandedSigningKey<MlDsa65>,
    mldsa_vk: MlDsaVerifyingKey<MlDsa65>,
    mldsa_vk_bytes: Vec<u8>,
    fingerprint: [u8; 32],
    created_at_ms: u64,
}

impl HostPqcIdentity {
    /// Loads the sealed PQC identity from `<vault_dir>/host-pqc-identity.json`, or creates and
    /// persists a fresh one atomically (`O_CREAT | O_EXCL`, `0o600`) so concurrent openers
    /// cannot overwrite each other's identity.
    pub fn load_or_create(
        vault_dir: &Path,
        sealer: &Arc<HostSecretStore>,
    ) -> Result<Self, PqcError> {
        fs::create_dir_all(vault_dir)?;
        set_dir_mode_0700(vault_dir)?;
        let path = vault_dir.join(PQC_IDENTITY_FILENAME);
        if check_regular_file_present(&path)? {
            return Self::load_existing(&path, sealer);
        }

        let mut xwing_seed = Zeroizing::new([0u8; 32]);
        let mut ed25519_seed = Zeroizing::new([0u8; 32]);
        let mut mldsa65_seed = Zeroizing::new([0u8; 32]);
        fill_random_bytes(&mut *xwing_seed)?;
        fill_random_bytes(&mut *ed25519_seed)?;
        fill_random_bytes(&mut *mldsa65_seed)?;
        let seeds = PqcIdentitySeeds {
            xwing_seed: *xwing_seed,
            ed25519_seed: *ed25519_seed,
            mldsa65_seed: *mldsa65_seed,
        };
        let created_at_ms = now_ms();
        let aad = format!("{PQC_IDENTITY_AAD}:v1:{created_at_ms}");
        let seeds_json = Zeroizing::new(serde_json::to_vec(&seeds)?);
        let sealed_seeds_b64 = sealer.seal_in_domain(
            &seeds_json,
            &aad,
            VaultDomain::PqcIdentity,
            VaultCipher::XChaCha20Poly1305,
        )?;
        let record = SealedPqcIdentityRecord {
            version: 1,
            created_at_ms,
            sealed_seeds_b64,
        };
        let encoded = serde_json::to_vec_pretty(&record)?;

        use std::io::Write as _;
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        match opts.open(&path) {
            Ok(mut file) => {
                file.write_all(&encoded)?;
                file.sync_all()?;
                drop(file);
                set_file_mode_0600(&path)?;
                sync_dir(vault_dir)?;
                Self::from_seeds(&seeds, created_at_ms)
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                // Concurrent opener won the race: load the persisted identity.
                Self::load_existing(&path, sealer)
            }
            Err(err) => Err(PqcError::Io(err)),
        }
    }

    fn load_existing(path: &Path, sealer: &Arc<HostSecretStore>) -> Result<Self, PqcError> {
        let raw = fs::read(path)?;
        let record: SealedPqcIdentityRecord = serde_json::from_slice(&raw)?;
        if record.version != 1 {
            return Err(PqcError::InvalidKey(format!(
                "unsupported PQC identity record version {}",
                record.version
            )));
        }
        let aad = format!("{PQC_IDENTITY_AAD}:v1:{}", record.created_at_ms);
        let pt = sealer
            .unseal_in_domain(&record.sealed_seeds_b64, &aad, VaultDomain::PqcIdentity)
            .or_else(|_| {
                sealer.unseal_in_domain(
                    &record.sealed_seeds_b64,
                    PQC_IDENTITY_AAD,
                    VaultDomain::PqcIdentity,
                )
            })?;
        let seeds: PqcIdentitySeeds = serde_json::from_slice(&pt)?;
        Self::from_seeds(&seeds, record.created_at_ms)
    }

    fn from_seeds(seeds: &PqcIdentitySeeds, created_at_ms: u64) -> Result<Self, PqcError> {
        let xwing_dk = XWingDecapKey::from(seeds.xwing_seed);
        let xwing_ek = xwing_dk.encapsulation_key();
        let xwing_ek_bytes = xwing_ek.to_bytes().as_slice().to_vec();

        let ed_sk = EdSigningKey::from_bytes(&seeds.ed25519_seed);
        let ed_vk = ed_sk.verifying_key();

        let mldsa_seed = MlDsaSeed::from(seeds.mldsa65_seed);
        let mldsa_sk = MlDsaExpandedSigningKey::<MlDsa65>::from_seed(&mldsa_seed);
        let mldsa_vk = mldsa_sk.verifying_key();
        let mldsa_vk_bytes = mldsa_vk.encode().as_slice().to_vec();

        let fingerprint =
            compute_vk_fingerprint(ed_vk.as_bytes(), &mldsa_vk_bytes, &xwing_ek_bytes);

        Ok(Self {
            xwing_dk,
            xwing_ek_bytes,
            ed_sk,
            ed_vk,
            mldsa_sk,
            mldsa_vk,
            mldsa_vk_bytes,
            fingerprint,
            created_at_ms,
        })
    }

    pub fn fingerprint_bytes(&self) -> &[u8; 32] {
        &self.fingerprint
    }

    pub fn fingerprint_hex(&self) -> String {
        hex_encode(&self.fingerprint)
    }

    pub fn public_meta(&self) -> PqcHostIdentityMeta {
        PqcHostIdentityMeta {
            suite: PqcSuite::HybridXWingMlDsa65V3,
            fingerprint_hex: self.fingerprint_hex(),
            kem_encapsulation_key_b64: BASE64.encode(&self.xwing_ek_bytes),
            ed25519_verifying_key_b64: BASE64.encode(self.ed_vk.as_bytes()),
            ml_dsa_65_verifying_key_b64: BASE64.encode(&self.mldsa_vk_bytes),
            created_at_ms: self.created_at_ms,
        }
    }

    /// Decapsulates an X-Wing ciphertext (1120 bytes base64) into a 32-byte hybrid shared secret,
    /// rejecting non-contributory X25519 peer keys in constant time.
    pub fn decapsulate_b64(&self, ciphertext_b64: &str) -> Result<Zeroizing<[u8; 32]>, PqcError> {
        let raw = BASE64
            .decode(ciphertext_b64.trim())
            .map_err(|e| PqcError::InvalidCiphertext(format!("invalid base64 ciphertext: {e}")))?;
        let ct = XWingCiphertext::try_from(raw.as_slice()).map_err(|_| {
            PqcError::InvalidCiphertext(format!(
                "X-Wing ciphertext must be {} bytes",
                x_wing::CIPHERTEXT_SIZE
            ))
        })?;
        let ss = self
            .xwing_dk
            .try_decapsulate(&ct)
            .map_err(|_| PqcError::DecapsulateFailed)?;
        let ss_arr: [u8; 32] = ss.into();
        let ss_bytes = Zeroizing::new(ss_arr);
        if bool::from(ss_bytes.ct_eq(&[0u8; 32])) {
            return Err(PqcError::DecapsulateFailed);
        }
        Ok(ss_bytes)
    }

    /// Produces a Hybrid Signature (Ed25519 + ML-DSA-65) domain-separated by `ctx` and `vk_fingerprint`.
    pub fn sign_hybrid(&self, ctx: &[u8], message: &[u8]) -> Result<HybridSignature, PqcError> {
        let ed_payload = build_ed25519_domain_payload(ctx, &self.fingerprint, message)?;
        let ed_sig = self.ed_sk.sign(&ed_payload);

        // Bind vk_fingerprint into ML-DSA-65 message as well as FIPS 204 ctx.
        let mut mldsa_msg = Vec::with_capacity(32 + message.len());
        mldsa_msg.extend_from_slice(&self.fingerprint);
        mldsa_msg.extend_from_slice(message);
        let mldsa_sig = self
            .mldsa_sk
            .sign_deterministic(&mldsa_msg, ctx)
            .map_err(|_| PqcError::SignFailed)?;

        Ok(HybridSignature {
            ed25519_sig_b64: BASE64.encode(ed_sig.to_bytes()),
            ml_dsa_65_sig_b64: BASE64.encode(mldsa_sig.encode().as_slice()),
        })
    }

    /// Verifies a Hybrid Signature against this identity (logical AND: BOTH Ed25519 `verify_strict`
    /// and ML-DSA-65 FIPS 204 context verification must succeed).
    pub fn verify_hybrid(
        &self,
        ctx: &[u8],
        message: &[u8],
        sig: &HybridSignature,
    ) -> Result<(), PqcError> {
        verify_hybrid_with_keys(
            &self.ed_vk,
            &self.mldsa_vk,
            &self.fingerprint,
            ctx,
            message,
            sig,
        )
    }
}

/// Standalone verifier for a Hybrid Signature given public key metadata.
pub fn verify_hybrid_with_meta(
    meta: &PqcHostIdentityMeta,
    ctx: &[u8],
    message: &[u8],
    sig: &HybridSignature,
) -> Result<(), PqcError> {
    let ed_raw = BASE64
        .decode(meta.ed25519_verifying_key_b64.trim())
        .map_err(|e| PqcError::InvalidKey(format!("invalid ed25519 key b64: {e}")))?;
    let ed_arr: [u8; 32] = ed_raw
        .try_into()
        .map_err(|_| PqcError::InvalidKey("ed25519 verifying key must be 32 bytes".to_owned()))?;
    let ed_vk = EdVerifyingKey::from_bytes(&ed_arr)
        .map_err(|e| PqcError::InvalidKey(format!("invalid ed25519 verifying key: {e}")))?;

    let mldsa_raw = BASE64
        .decode(meta.ml_dsa_65_verifying_key_b64.trim())
        .map_err(|e| PqcError::InvalidKey(format!("invalid ml-dsa-65 key b64: {e}")))?;
    let mldsa_enc = ml_dsa::EncodedVerifyingKey::<MlDsa65>::try_from(mldsa_raw.as_slice())
        .map_err(|_| PqcError::InvalidKey("invalid ml-dsa-65 verifying key length".to_owned()))?;
    let mldsa_vk = MlDsaVerifyingKey::<MlDsa65>::decode(&mldsa_enc);

    let xwing_ek = BASE64
        .decode(meta.kem_encapsulation_key_b64.trim())
        .map_err(|e| PqcError::InvalidKey(format!("invalid x-wing key b64: {e}")))?;
    let _ = validate_xwing_ek_contributory(&xwing_ek)?;
    let expected_fp = compute_vk_fingerprint(ed_vk.as_bytes(), &mldsa_raw, &xwing_ek);
    if !bool::from(
        hex_encode(&expected_fp)
            .as_bytes()
            .ct_eq(meta.fingerprint_hex.as_bytes()),
    ) {
        return Err(PqcError::InvalidKey(
            "identity fingerprint mismatch against public key bundle".to_owned(),
        ));
    }

    verify_hybrid_with_keys(&ed_vk, &mldsa_vk, &expected_fp, ctx, message, sig)
}

fn verify_hybrid_with_keys(
    ed_vk: &EdVerifyingKey,
    mldsa_vk: &MlDsaVerifyingKey<MlDsa65>,
    fingerprint: &[u8; 32],
    ctx: &[u8],
    message: &[u8],
    sig: &HybridSignature,
) -> Result<(), PqcError> {
    let ed_sig_raw = BASE64
        .decode(sig.ed25519_sig_b64.trim())
        .map_err(|e| PqcError::InvalidSignature(format!("invalid ed25519 sig b64: {e}")))?;
    let ed_sig_arr: [u8; 64] = ed_sig_raw
        .try_into()
        .map_err(|_| PqcError::InvalidSignature("ed25519 signature must be 64 bytes".to_owned()))?;
    let ed_sig = EdSignature::from_bytes(&ed_sig_arr);
    let ed_payload = build_ed25519_domain_payload(ctx, fingerprint, message)?;
    ed_vk
        .verify_strict(&ed_payload, &ed_sig)
        .map_err(|_| PqcError::InvalidSignature("ed25519 strict verification failed".to_owned()))?;

    let mldsa_sig_raw = BASE64
        .decode(sig.ml_dsa_65_sig_b64.trim())
        .map_err(|e| PqcError::InvalidSignature(format!("invalid ml-dsa-65 sig b64: {e}")))?;
    let mldsa_sig = MlDsaSignature::<MlDsa65>::try_from(mldsa_sig_raw.as_slice())
        .map_err(|_| PqcError::InvalidSignature("invalid ml-dsa-65 signature bytes".to_owned()))?;
    let mut mldsa_msg = Vec::with_capacity(32 + message.len());
    mldsa_msg.extend_from_slice(fingerprint);
    mldsa_msg.extend_from_slice(message);
    if !mldsa_vk.verify_with_context(&mldsa_msg, ctx, &mldsa_sig) {
        return Err(PqcError::InvalidSignature(
            "ml-dsa-65 verification failed".to_owned(),
        ));
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn xwing_hybrid_kem_roundtrip_session_kdf_and_latency() {
        let dir = std::env::temp_dir().join(format!("harpia-pqc-kem-{}", uuid::Uuid::new_v4()));
        let sealer_res = HostSecretStore::open(&dir);
        assert!(sealer_res.is_ok(), "open sealer failed");
        let Ok(sealer) = sealer_res else { return };
        let sealer = Arc::new(sealer);
        let id_res = HostPqcIdentity::load_or_create(&dir, &sealer);
        assert!(id_res.is_ok(), "create identity failed");
        let Ok(id) = id_res else { return };
        let meta = id.public_meta();

        // Reloading must produce the exact same fingerprint & keys.
        let reloaded_res = HostPqcIdentity::load_or_create(&dir, &sealer);
        assert!(reloaded_res.is_ok(), "reload identity failed");
        let Ok(reloaded) = reloaded_res else { return };
        assert_eq!(id.fingerprint_hex(), reloaded.fingerprint_hex());

        let t0 = Instant::now();
        let encap_res = xwing_encapsulate_to_b64(&meta.kem_encapsulation_key_b64);
        assert!(encap_res.is_ok(), "encapsulate failed");
        let Ok((ct_b64, ss_client)) = encap_res else {
            return;
        };
        let decap_res = reloaded.decapsulate_b64(&ct_b64);
        assert!(decap_res.is_ok(), "decapsulate failed");
        let Ok(ss_server) = decap_res else { return };
        let elapsed = t0.elapsed();
        assert_eq!(ss_client.as_slice(), ss_server.as_slice());
        assert!(
            elapsed.as_millis() < 250,
            "X-Wing roundtrip unexpectedly slow: {elapsed:?}"
        );

        let c_nonce = [0x11u8; 32];
        let s_nonce = [0x22u8; 32];
        let transcript = [0x33u8; 32];
        let k1_res = derive_hybrid_session_keys(
            &ss_client,
            "host-1",
            "dev-1",
            &c_nonce,
            &s_nonce,
            &transcript,
        );
        assert!(k1_res.is_ok(), "kdf client failed");
        let Ok(k1) = k1_res else { return };
        let k2_res = derive_hybrid_session_keys(
            &ss_server,
            "host-1",
            "dev-1",
            &c_nonce,
            &s_nonce,
            &transcript,
        );
        assert!(k2_res.is_ok(), "kdf server failed");
        let Ok(k2) = k2_res else { return };
        assert_eq!(
            k1.client_to_server_key.as_slice(),
            k2.client_to_server_key.as_slice()
        );
        assert_eq!(
            k1.server_to_client_key.as_slice(),
            k2.server_to_client_key.as_slice()
        );
        assert_ne!(
            k1.client_to_server_key.as_slice(),
            k1.server_to_client_key.as_slice()
        );
        assert_eq!(k1.session_id, k2.session_id);

        // Negative control: non-contributory all-zero X25519 tail in X-Wing EK MUST be rejected.
        let mut bad_ek = vec![0x42u8; x_wing::ENCAPSULATION_KEY_SIZE];
        let x_off = x_wing::ENCAPSULATION_KEY_SIZE - 32;
        bad_ek[x_off..].fill(0);
        assert!(matches!(
            xwing_encapsulate_to_b64(&BASE64.encode(&bad_ek)),
            Err(PqcError::InvalidKey(_))
        ));

        // Negative control: all-zero shared secret MUST be rejected.
        assert!(matches!(
            derive_hybrid_session_keys(
                &[0u8; 32],
                "host-1",
                "dev-1",
                &c_nonce,
                &s_nonce,
                &transcript
            ),
            Err(PqcError::DecapsulateFailed)
        ));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn hybrid_signature_ed25519_mldsa65_enforces_logical_and_and_context_separation() {
        let dir = std::env::temp_dir().join(format!("harpia-pqc-sig-{}", uuid::Uuid::new_v4()));
        let sealer_res = HostSecretStore::open(&dir);
        assert!(sealer_res.is_ok(), "open sealer failed");
        let Ok(sealer) = sealer_res else { return };
        let sealer = Arc::new(sealer);
        let id_res = HostPqcIdentity::load_or_create(&dir, &sealer);
        assert!(id_res.is_ok(), "create identity failed");
        let Ok(id) = id_res else { return };
        let meta = id.public_meta();

        let msg = b"harpia-checkpoint-seq=42";
        let sig_res = id.sign_hybrid(CTX_AUDIT_CHECKPOINT, msg);
        assert!(sig_res.is_ok(), "sign hybrid failed");
        let Ok(sig) = sig_res else { return };

        assert!(id.verify_hybrid(CTX_AUDIT_CHECKPOINT, msg, &sig).is_ok());
        assert!(verify_hybrid_with_meta(&meta, CTX_AUDIT_CHECKPOINT, msg, &sig).is_ok());

        // Cross-context replay MUST fail.
        assert!(id.verify_hybrid(CTX_PAIRING_TRANSCRIPT, msg, &sig).is_err());
        // Modified message MUST fail.
        assert!(
            id.verify_hybrid(CTX_AUDIT_CHECKPOINT, b"harpia-checkpoint-seq=43", &sig)
                .is_err()
        );
        // Tampered Ed25519 component MUST fail even if ML-DSA-65 is valid.
        let mut bad_ed = sig.clone();
        bad_ed.ed25519_sig_b64 = BASE64.encode([0u8; 64]);
        assert!(
            id.verify_hybrid(CTX_AUDIT_CHECKPOINT, msg, &bad_ed)
                .is_err()
        );

        // Tampered ML-DSA-65 component MUST fail even if Ed25519 is valid.
        let mut bad_pq = sig.clone();
        bad_pq.ml_dsa_65_sig_b64 = BASE64.encode([0u8; 3309]);
        assert!(
            id.verify_hybrid(CTX_AUDIT_CHECKPOINT, msg, &bad_pq)
                .is_err()
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
