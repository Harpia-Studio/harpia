pub mod advanced;
pub mod api_keys;
pub mod audit;
pub mod cli_vault;
pub mod managed_sudo;
pub mod pqc;
pub mod sealing;
pub mod secrets;
pub mod shield;

use std::path::Path;
use std::sync::Arc;

use harpia_protocol::{PqcStatusInfo, PqcSuite, SubsystemStatus, VaultStatusInfo};

use crate::api_keys::ApiKeyStore;
pub use crate::api_keys::{AddApiKeyWithMetaParams, ApiKeyError, ApiKeyRecord, UpdateApiKeyParams};
use crate::audit::SealedAuditLog;
use crate::cli_vault::CliVaultStore;
pub use crate::cli_vault::{
    AddCliProfileWithScopeParams, CliProfileRecord, CliProfileResyncResult, CliVaultError,
    UpdateCliProfileParams,
};
use crate::managed_sudo::ManagedSudoStore;
use crate::pqc::HostPqcIdentity;
use crate::sealing::{HostSecretStore, SealingError};
use crate::secrets::ScopedSecretStore;
pub use crate::secrets::{
    BulkDotenvImportParams, BulkDotenvImportResult, DotenvEntry, parse_dotenv_bulk_entries,
    read_dotenv_file_safely,
};
use crate::shield::detect_sandbox_engine;

pub fn subsystem_status() -> SubsystemStatus {
    let (sandbox_ok, engine) = detect_sandbox_engine();
    SubsystemStatus {
        name: "harpia-vault".to_owned(),
        ready: true,
        detail: format!(
            "PQC Hybrid Vault (X-Wing X25519+ML-KEM-768, Ed25519+ML-DSA-65, XChaCha20-Poly1305/AES-256-GCM, HKDF-SHA384), Managed Sudo & OS Shield ({engine}, available={sandbox_ok})"
        ),
    }
}

/// Unified security vault facade for a Harpia profile directory.
pub struct VaultManager {
    pub sealer: Arc<HostSecretStore>,
    pub pqc_identity: Arc<HostPqcIdentity>,
    pub audit: Arc<SealedAuditLog>,
    pub secrets: ScopedSecretStore,
    pub cli_vault: CliVaultStore,
    pub api_keys: ApiKeyStore,
    pub managed_sudo: ManagedSudoStore,
}

impl VaultManager {
    pub fn open(profile_dir: &Path) -> Result<Self, SealingError> {
        let vault_dir = profile_dir.join("vault");
        let sealer = Arc::new(HostSecretStore::open(&vault_dir)?);
        let pqc_identity = Arc::new(
            HostPqcIdentity::load_or_create(&vault_dir, &sealer).map_err(|e| {
                SealingError::InsecureKeyFile(format!("failed to load PQC identity: {e}"))
            })?,
        );
        let audit = Arc::new(SealedAuditLog::with_pqc_identity(
            &vault_dir,
            Arc::clone(&sealer),
            Arc::clone(&pqc_identity),
        ));
        let secrets = ScopedSecretStore::new(&vault_dir, Arc::clone(&sealer));
        let cli_vault = CliVaultStore::new(&vault_dir, Arc::clone(&sealer), Arc::clone(&audit));
        let api_keys = ApiKeyStore::new(&vault_dir, Arc::clone(&sealer));
        let managed_sudo =
            ManagedSudoStore::new(&vault_dir, Arc::clone(&sealer), Arc::clone(&audit));
        Ok(Self {
            sealer,
            pqc_identity,
            audit,
            secrets,
            cli_vault,
            api_keys,
            managed_sudo,
        })
    }

    pub fn status(&self) -> VaultStatusInfo {
        let (sandbox_available, sandbox_engine) = detect_sandbox_engine();
        VaultStatusInfo {
            posture: self.sealer.posture(),
            encryption_available: true,
            protection_gap: self.sealer.describe_protection_gap(),
            secret_count: self.secrets.count(),
            cli_profile_count: self.cli_vault.count(),
            api_key_count: self.api_keys.count(),
            sandbox_available,
            sandbox_engine,
        }
    }

    pub fn pqc_status(&self) -> PqcStatusInfo {
        PqcStatusInfo {
            suite: PqcSuite::HybridXWingMlDsa65V3,
            envelope_version: 2,
            default_aead: self.sealer.default_cipher().name().to_owned(),
            kdf: "HKDF-SHA384 (per-vault 256-bit salt, domain-separated)".to_owned(),
            kem_algorithm: "X-Wing (X25519 + ML-KEM-768 / FIPS 203 + SHA3-256)".to_owned(),
            signature_algorithm: "Hybrid Ed25519 (strict) + ML-DSA-65 (FIPS 204)".to_owned(),
            audit_mac_algorithm: "HMAC-SHA384 + Ed25519/ML-DSA-65 signed anchor".to_owned(),
            identity_fingerprint_hex: self.pqc_identity.fingerprint_hex(),
            v1_compat_enabled: true,
        }
    }
}
