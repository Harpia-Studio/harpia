use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use harpia_protocol::{
    ResolveScopedSecretsParams, ResolvedSecretSummary, ScopedSecretMeta, SecretBindingKind,
    SecretExposure, SecretScopeKind, SecretStage, SetScopedSecretParams,
};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use zeroize::Zeroizing;

use crate::sealing::{
    HostSecretStore, SealingError, VaultDomain, check_regular_file_present, write_atomic_owner_only,
};

pub type ResolvedSecretValues = (BTreeMap<String, Zeroizing<String>>, Vec<String>);

#[derive(Debug, Error)]
pub enum SecretStoreError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("sealing error: {0}")]
    Sealing(#[from] SealingError),
    #[error("serde error: {0}")]
    Serde(#[from] serde_json::Error),
    #[error("invalid secret argument: {0}")]
    InvalidArg(String),
    #[error("unsupported vault file version: {0}")]
    UnsupportedVersion(u32),
    #[error("lock poisoned")]
    LockPoisoned,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredSecretEntry {
    meta: ScopedSecretMeta,
    sealed_value: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ScopedSecretsFile {
    version: u32,
    entries: Vec<StoredSecretEntry>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// Normalizes a relative folder scope, failing closed on traversal (`..`), absolute paths,
/// or control characters so a malformed folder path can never silently miss a `Sealed` override.
fn normalize_folder_scope(raw: Option<&str>) -> Result<Option<String>, SecretStoreError> {
    let Some(raw_str) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if raw_str.chars().any(char::is_control)
        || raw_str.starts_with('/')
        || raw_str.starts_with('\\')
        || (raw_str.len() >= 2 && raw_str.as_bytes()[1] == b':')
    {
        return Err(SecretStoreError::InvalidArg(format!(
            "folder scope must be a relative path without control characters: '{raw_str}'"
        )));
    }
    let norm = raw_str.replace('\\', "/");
    let mut clean = Vec::new();
    for seg in norm.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(SecretStoreError::InvalidArg(format!(
                "folder scope cannot contain parent traversal '..': '{raw_str}'"
            )));
        }
        clean.push(seg);
    }
    if clean.is_empty() {
        Ok(None)
    } else {
        Ok(Some(clean.join("/")))
    }
}

fn scope_specificity(
    entry: &ScopedSecretMeta,
    project_id: Option<&str>,
    normalized_folder: Option<&str>,
) -> Option<i32> {
    match entry.scope {
        SecretScopeKind::Global => Some(-1),
        SecretScopeKind::Project => {
            if project_id.is_some() && entry.project_id.as_deref() == project_id {
                Some(0)
            } else {
                None
            }
        }
        SecretScopeKind::Folder => {
            if project_id.is_none() || entry.project_id.as_deref() != project_id {
                return None;
            }
            let scope = entry.folder_scope.as_deref()?;
            let target = normalized_folder?;
            if target == scope || target.starts_with(&format!("{scope}/")) {
                let depth = i32::try_from(scope.split('/').count()).unwrap_or(1);
                Some(depth)
            } else {
                None
            }
        }
    }
}

fn stage_matches(entry_stage: SecretStage, requested: SecretStage) -> bool {
    entry_stage == SecretStage::Both || requested == SecretStage::Both || entry_stage == requested
}

/// Manages scoped `Folder (deepest) > Project > Global` sealed secrets.
pub struct ScopedSecretStore {
    file_path: PathBuf,
    sealer: Arc<HostSecretStore>,
    lock: Mutex<()>,
}

impl ScopedSecretStore {
    pub fn new(vault_dir: &Path, sealer: Arc<HostSecretStore>) -> Self {
        Self {
            file_path: vault_dir.join("scoped-secrets.json"),
            sealer,
            lock: Mutex::new(()),
        }
    }

    fn load_unlocked(&self) -> Result<ScopedSecretsFile, SecretStoreError> {
        if !check_regular_file_present(&self.file_path)? {
            return Ok(ScopedSecretsFile {
                version: 1,
                entries: Vec::new(),
            });
        }
        let raw = fs::read_to_string(&self.file_path)?;
        let parsed: ScopedSecretsFile = serde_json::from_str(&raw)?;
        if parsed.version != 1 {
            return Err(SecretStoreError::UnsupportedVersion(parsed.version));
        }
        Ok(parsed)
    }

    fn save_unlocked(&self, data: &ScopedSecretsFile) -> Result<(), SecretStoreError> {
        let bytes = serde_json::to_vec_pretty(data)?;
        write_atomic_owner_only(&self.file_path, &bytes)?;
        Ok(())
    }

    pub fn count(&self) -> u32 {
        let Ok(_g) = self.lock.lock() else { return 0 };
        self.load_unlocked()
            .map(|f| u32::try_from(f.entries.len()).unwrap_or(u32::MAX))
            .unwrap_or(0)
    }

    pub fn set_secret(
        &self,
        params: SetScopedSecretParams,
    ) -> Result<ScopedSecretMeta, SecretStoreError> {
        let name = params.name.trim().to_owned();
        if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return Err(SecretStoreError::InvalidArg(
                "secret name must be non-empty ASCII alphanumeric/underscore".to_owned(),
            ));
        }
        let project_id = params
            .project_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let folder_scope = normalize_folder_scope(params.folder_scope.as_deref())?;

        match params.scope {
            SecretScopeKind::Global => {}
            SecretScopeKind::Project => {
                if project_id.is_none() {
                    return Err(SecretStoreError::InvalidArg(
                        "project_id is required for project-scoped secret".to_owned(),
                    ));
                }
            }
            SecretScopeKind::Folder => {
                if project_id.is_none() || folder_scope.is_none() {
                    return Err(SecretStoreError::InvalidArg(
                        "project_id and valid folder_scope are required for folder-scoped secret"
                            .to_owned(),
                    ));
                }
            }
        }

        let binding = params.binding.unwrap_or(SecretBindingKind::HostVault);
        let stage = params.stage.unwrap_or(SecretStage::Runtime);
        let exposure = params.exposure.unwrap_or(SecretExposure::Sealed);
        let now = now_ms();

        let _guard = self
            .lock
            .lock()
            .map_err(|_| SecretStoreError::LockPoisoned)?;
        let mut file = self.load_unlocked()?;

        let existing_idx = file.entries.iter().position(|e| {
            e.meta.name == name
                && e.meta.scope == params.scope
                && e.meta.project_id == project_id
                && e.meta.folder_scope == folder_scope
        });
        let id = existing_idx
            .map(|i| file.entries[i].meta.id.clone())
            .unwrap_or_else(|| format!("sec-{}", uuid::Uuid::new_v4().simple()));

        let aad = format!("scoped-secret:{id}:{name}");
        let sealed_value = match (binding, params.value.as_deref()) {
            (SecretBindingKind::HostVault, Some(val)) => Some(self.sealer.seal_in_domain(
                val.as_bytes(),
                &aad,
                VaultDomain::Secrets,
                self.sealer.default_cipher(),
            )?),
            (SecretBindingKind::HostVault, None) => Some(
                existing_idx
                    .and_then(|i| file.entries[i].sealed_value.clone())
                    .ok_or_else(|| {
                        SecretStoreError::InvalidArg(
                            "value is required for host-vault secret".to_owned(),
                        )
                    })?,
            ),
            _ => None,
        };

        let meta = ScopedSecretMeta {
            id,
            name,
            scope: params.scope,
            project_id,
            folder_scope,
            stage,
            exposure,
            binding,
            external_ref: params.external_ref.clone(),
            updated_at_ms: now,
        };

        let entry = StoredSecretEntry {
            meta: meta.clone(),
            sealed_value,
        };
        if let Some(idx) = existing_idx {
            file.entries[idx] = entry;
        } else {
            file.entries.push(entry);
        }
        self.save_unlocked(&file)?;
        Ok(meta)
    }

    pub fn list_secrets(
        &self,
        project_id: Option<&str>,
    ) -> Result<Vec<ScopedSecretMeta>, SecretStoreError> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| SecretStoreError::LockPoisoned)?;
        let file = self.load_unlocked()?;
        let filter_proj = project_id.map(str::trim).filter(|s| !s.is_empty());
        let mut out: Vec<ScopedSecretMeta> = file
            .entries
            .into_iter()
            .filter(|e| {
                filter_proj.is_none_or(|p| {
                    e.meta.scope == SecretScopeKind::Global
                        || e.meta.project_id.as_deref() == Some(p)
                })
            })
            .map(|e| e.meta)
            .collect();
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(out)
    }

    pub fn delete_secret(&self, id: &str) -> Result<bool, SecretStoreError> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| SecretStoreError::LockPoisoned)?;
        let mut file = self.load_unlocked()?;
        let before = file.entries.len();
        file.entries.retain(|e| e.meta.id != id);
        let removed = file.entries.len() < before;
        if removed {
            self.save_unlocked(&file)?;
        }
        Ok(removed)
    }

    fn select_best_entries<'a>(
        entries: &'a [StoredSecretEntry],
        params: &ResolveScopedSecretsParams,
    ) -> Result<HashMap<String, &'a StoredSecretEntry>, SecretStoreError> {
        let stage = params.stage.unwrap_or(SecretStage::Runtime);
        let project_id = params
            .project_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let normalized_folder = normalize_folder_scope(params.folder_path.as_deref())?;

        let mut best: HashMap<String, (i32, &'a StoredSecretEntry)> = HashMap::new();
        for entry in entries {
            if !stage_matches(entry.meta.stage, stage) {
                continue;
            }
            let Some(spec) =
                scope_specificity(&entry.meta, project_id, normalized_folder.as_deref())
            else {
                continue;
            };
            let replace = best.get(&entry.meta.name).is_none_or(|(s, _)| spec > *s);
            if replace {
                best.insert(entry.meta.name.clone(), (spec, entry));
            }
        }
        Ok(best.into_iter().map(|(k, (_, e))| (k, e)).collect())
    }

    /// Resolves effective secret names purely from metadata (never unsealing plaintext!).
    pub fn resolve_summary(
        &self,
        params: &ResolveScopedSecretsParams,
    ) -> Result<ResolvedSecretSummary, SecretStoreError> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| SecretStoreError::LockPoisoned)?;
        let file = self.load_unlocked()?;
        let for_agent = params.for_agent.unwrap_or(true);
        let best = Self::select_best_entries(&file.entries, params)?;

        let mut visible_keys = Vec::new();
        let mut sealed_keys = Vec::new();
        for (name, entry) in best {
            if for_agent && entry.meta.exposure == SecretExposure::Sealed {
                sealed_keys.push(name);
            } else {
                visible_keys.push(name);
            }
        }
        visible_keys.sort();
        sealed_keys.sort();
        Ok(ResolvedSecretSummary {
            visible_keys,
            sealed_keys,
        })
    }

    /// Resolves effective plaintext values in memory (for child process env injection only).
    /// Fails closed on invalid UTF-8 or decryption error.
    pub fn resolve_values_internal(
        &self,
        params: &ResolveScopedSecretsParams,
    ) -> Result<ResolvedSecretValues, SecretStoreError> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| SecretStoreError::LockPoisoned)?;
        let file = self.load_unlocked()?;
        let for_agent = params.for_agent.unwrap_or(true);
        let best = Self::select_best_entries(&file.entries, params)?;

        let mut env_out: BTreeMap<String, Zeroizing<String>> = BTreeMap::new();
        let mut sealed_keys: Vec<String> = Vec::new();
        for (name, entry) in best {
            if for_agent && entry.meta.exposure == SecretExposure::Sealed {
                sealed_keys.push(name);
                continue;
            }
            if entry.meta.binding == SecretBindingKind::HostVault
                && let Some(ref sealed_b64) = entry.sealed_value
            {
                let aad = format!("scoped-secret:{}:{}", entry.meta.id, entry.meta.name);
                let pt = self
                    .sealer
                    .unseal_in_domain(sealed_b64, &aad, VaultDomain::Secrets)
                    .or_else(|_| self.sealer.unseal(sealed_b64, &aad))?;
                let utf8 = std::str::from_utf8(&pt).map_err(|_| {
                    SecretStoreError::InvalidArg(format!(
                        "sealed secret '{name}' is not valid UTF-8"
                    ))
                })?;
                env_out.insert(name, Zeroizing::new(utf8.to_owned()));
            }
        }
        sealed_keys.sort();
        Ok((env_out, sealed_keys))
    }
}

/// Parses `.env` content and extracts likely secret values (>= 8 chars) for output scrubbing.
pub fn extract_dotenv_secret_values(dotenv_text: &str) -> Vec<String> {
    let mut values = Vec::new();
    for line in dotenv_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let body = trimmed.strip_prefix("export ").unwrap_or(trimmed);
        let Some((k, v)) = body.split_once('=') else {
            continue;
        };
        let key = k.trim();
        let val = v.trim().trim_matches('"').trim_matches('\'');
        if is_likely_secret_env_key(key)
            && val.len() >= 8
            && !val.starts_with("http://localhost")
            && !val.starts_with("http://127.0.0.1")
        {
            values.push(val.to_owned());
        }
    }
    values
}

pub fn is_likely_secret_env_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    [
        "SECRET",
        "TOKEN",
        "API_KEY",
        "APIKEY",
        "PASSWORD",
        "PASSWD",
        "PRIVATE_KEY",
        "ACCESS_KEY",
        "AUTH",
        "CREDENTIAL",
        "DATABASE_URL",
        "REDIS_URL",
    ]
    .iter()
    .any(|needle| upper.contains(needle))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scoped_secrets_enforce_deepest_folder_precedence_sealed_shadowing_and_traversal_denial() {
        let dir = std::env::temp_dir().join(format!("harpia-sec-{}", uuid::Uuid::new_v4()));
        let sealer_res = HostSecretStore::open(&dir);
        assert!(sealer_res.is_ok());
        let Ok(sealer) = sealer_res else { return };
        let store = ScopedSecretStore::new(&dir, Arc::new(sealer));

        assert!(
            store
                .set_secret(SetScopedSecretParams {
                    name: "API_KEY".to_owned(),
                    value: Some("global-secret-1111".to_owned()),
                    scope: SecretScopeKind::Global,
                    project_id: None,
                    folder_scope: None,
                    stage: Some(SecretStage::Runtime),
                    exposure: Some(SecretExposure::Direct),
                    binding: Some(SecretBindingKind::HostVault),
                    external_ref: None,
                })
                .is_ok()
        );
        assert!(
            store
                .set_secret(SetScopedSecretParams {
                    name: "API_KEY".to_owned(),
                    value: Some("project-secret-2222".to_owned()),
                    scope: SecretScopeKind::Project,
                    project_id: Some("p1".to_owned()),
                    folder_scope: None,
                    stage: Some(SecretStage::Runtime),
                    exposure: Some(SecretExposure::Direct),
                    binding: Some(SecretBindingKind::HostVault),
                    external_ref: None,
                })
                .is_ok()
        );
        assert!(
            store
                .set_secret(SetScopedSecretParams {
                    name: "API_KEY".to_owned(),
                    value: Some("folder-sealed-3333".to_owned()),
                    scope: SecretScopeKind::Folder,
                    project_id: Some("p1".to_owned()),
                    folder_scope: Some("services/payments".to_owned()),
                    stage: Some(SecretStage::Runtime),
                    exposure: Some(SecretExposure::Sealed),
                    binding: Some(SecretBindingKind::HostVault),
                    external_ref: None,
                })
                .is_ok()
        );

        // Traversal in folder_path MUST fail closed instead of falling back to Direct project secret
        assert!(matches!(
            store.resolve_summary(&ResolveScopedSecretsParams {
                project_id: Some("p1".to_owned()),
                folder_path: Some("services/../services/payments".to_owned()),
                stage: Some(SecretStage::Runtime),
                for_agent: Some(true),
            }),
            Err(SecretStoreError::InvalidArg(_))
        ));

        let root_res = store.resolve_values_internal(&ResolveScopedSecretsParams {
            project_id: Some("p1".to_owned()),
            folder_path: None,
            stage: Some(SecretStage::Runtime),
            for_agent: Some(true),
        });
        assert!(root_res.is_ok_and(|(m, s)| {
            m.get("API_KEY").map(|v| v.as_str()) == Some("project-secret-2222") && s.is_empty()
        }));

        let deep_res = store.resolve_values_internal(&ResolveScopedSecretsParams {
            project_id: Some("p1".to_owned()),
            folder_path: Some("services/payments/stripe".to_owned()),
            stage: Some(SecretStage::Runtime),
            for_agent: Some(true),
        });
        assert!(
            deep_res.is_ok_and(|(m, s)| {
                !m.contains_key("API_KEY") && s == vec!["API_KEY".to_owned()]
            })
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
