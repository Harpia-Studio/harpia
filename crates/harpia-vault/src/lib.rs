pub mod advanced;
pub mod api_keys;
pub mod audit;
pub mod cli_vault;
pub mod managed_sudo;
pub mod sealing;
pub mod secrets;
pub mod shield;

use std::path::Path;
use std::sync::Arc;

use harpia_protocol::{SubsystemStatus, VaultStatusInfo};

use crate::api_keys::ApiKeyStore;
use crate::audit::SealedAuditLog;
use crate::cli_vault::CliVaultStore;
use crate::managed_sudo::ManagedSudoStore;
use crate::sealing::{HostSecretStore, SealingError};
use crate::secrets::ScopedSecretStore;
use crate::shield::detect_sandbox_engine;

pub fn subsystem_status() -> SubsystemStatus {
    let (sandbox_ok, engine) = detect_sandbox_engine();
    SubsystemStatus {
        name: "harpia-vault".to_owned(),
        ready: true,
        detail: format!(
            "AES-256-GCM Host Vault, Scoped Secrets, Sealed CLI Vault, Managed Sudo, API Keys & OS Shield ({engine}, available={sandbox_ok})"
        ),
    }
}

/// Unified security vault facade for a Harpia profile directory.
pub struct VaultManager {
    pub sealer: Arc<HostSecretStore>,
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
        let audit = Arc::new(SealedAuditLog::new(&vault_dir, Arc::clone(&sealer)));
        let secrets = ScopedSecretStore::new(&vault_dir, Arc::clone(&sealer));
        let cli_vault = CliVaultStore::new(&vault_dir, Arc::clone(&sealer), Arc::clone(&audit));
        let api_keys = ApiKeyStore::new(&vault_dir, Arc::clone(&sealer));
        let managed_sudo =
            ManagedSudoStore::new(&vault_dir, Arc::clone(&sealer), Arc::clone(&audit));
        Ok(Self {
            sealer,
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
}
