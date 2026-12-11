use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum PolicyError {
    #[error("managed policy file '{path}' could not be read: {source}")]
    ReadFailed {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("managed policy file '{path}' failed strict schema validation (fail-closed): {reason}")]
    TamperedOrInvalid { path: PathBuf, reason: String },
    #[error("managed policy checksum mismatch for '{path}' (expected {expected}, got {actual})")]
    ChecksumMismatch {
        path: PathBuf,
        expected: String,
        actual: String,
    },
    #[error("operation blocked by managed OS policy: {0}")]
    PolicyDenied(String),
}

/// OS-level MDM managed policy loaded from system paths (fail-closed if present and invalid).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ManagedPolicy {
    #[serde(default = "default_true")]
    pub allow_workspace_hooks: bool,
    #[serde(default = "default_true")]
    pub allow_remote_hosts: bool,
    #[serde(default)]
    pub allowed_project_roots: Option<Vec<String>>,
    #[serde(default)]
    pub max_deleted_retention: Option<usize>,
    #[serde(default)]
    pub policy_version: Option<String>,
}

fn default_true() -> bool {
    true
}

impl Default for ManagedPolicy {
    fn default() -> Self {
        Self {
            allow_workspace_hooks: true,
            allow_remote_hosts: true,
            allowed_project_roots: None,
            max_deleted_retention: None,
            policy_version: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoadedPolicy {
    pub source_path: Option<PathBuf>,
    pub sha256: Option<String>,
    pub policy: ManagedPolicy,
}

impl LoadedPolicy {
    /// Loads OS-level MDM policy first (fail-closed on any non-NotFound error, dangling symlink,
    /// or tampered JSON/checksum). Only consults `HARPIA_POLICY_PATH` when no OS-level policy exists,
    /// so an unprivileged environment variable can never override an installed system MDM policy.
    pub fn load_default() -> Result<Self, PolicyError> {
        for candidate in default_os_policy_paths() {
            match fs::symlink_metadata(&candidate) {
                Ok(_) => return Self::load_from_path(&candidate, None),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
                Err(source) => {
                    return Err(PolicyError::ReadFailed {
                        path: candidate,
                        source,
                    });
                }
            }
        }

        if let Ok(override_path) = std::env::var("HARPIA_POLICY_PATH") {
            let trimmed = override_path.trim();
            if !trimmed.is_empty() {
                let path = PathBuf::from(trimmed);
                let expected_sha = std::env::var("HARPIA_POLICY_SHA256").ok();
                return Self::load_from_path(&path, expected_sha.as_deref());
            }
        }

        Ok(Self {
            source_path: None,
            sha256: None,
            policy: ManagedPolicy::default(),
        })
    }

    pub fn load_from_path(path: &Path, expected_sha256: Option<&str>) -> Result<Self, PolicyError> {
        let raw = fs::read(path).map_err(|source| PolicyError::ReadFailed {
            path: path.to_path_buf(),
            source,
        })?;

        let actual_sha = hex_sha256(&raw);

        // Verify explicit expected hash or sidecar `.sha256` file (fail-closed on unreadable/dangling sidecar).
        let sidecar = sidecar_sha_path(path);
        let required_sha = if let Some(exp) = expected_sha256 {
            Some(exp.trim().to_ascii_lowercase())
        } else {
            match fs::symlink_metadata(&sidecar) {
                Ok(_) => {
                    let sidecar_raw =
                        fs::read_to_string(&sidecar).map_err(|source| PolicyError::ReadFailed {
                            path: sidecar.clone(),
                            source,
                        })?;
                    let token = sidecar_raw
                        .split_whitespace()
                        .next()
                        .unwrap_or("")
                        .trim()
                        .to_ascii_lowercase();
                    if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
                        return Err(PolicyError::TamperedOrInvalid {
                            path: sidecar,
                            reason: "invalid sha256 sidecar format".to_owned(),
                        });
                    }
                    Some(token)
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
                Err(source) => {
                    return Err(PolicyError::ReadFailed {
                        path: sidecar,
                        source,
                    });
                }
            }
        };

        if let Some(expected) = required_sha
            && actual_sha != expected
        {
            return Err(PolicyError::ChecksumMismatch {
                path: path.to_path_buf(),
                expected,
                actual: actual_sha,
            });
        }

        let policy: ManagedPolicy =
            serde_json::from_slice(&raw).map_err(|err| PolicyError::TamperedOrInvalid {
                path: path.to_path_buf(),
                reason: err.to_string(),
            })?;

        if let Some(max_ret) = policy.max_deleted_retention
            && max_ret == 0
        {
            return Err(PolicyError::TamperedOrInvalid {
                path: path.to_path_buf(),
                reason: "maxDeletedRetention must be >= 1".to_owned(),
            });
        }

        Ok(Self {
            source_path: Some(path.to_path_buf()),
            sha256: Some(actual_sha),
            policy,
        })
    }

    pub fn enforce_hooks_allowed(&self) -> Result<(), PolicyError> {
        if !self.policy.allow_workspace_hooks {
            return Err(PolicyError::PolicyDenied(
                "workspace hooks are disabled by managed policy".to_owned(),
            ));
        }
        Ok(())
    }

    pub fn enforce_project_root_allowed(&self, canonical_root: &Path) -> Result<(), PolicyError> {
        let Some(allowed) = &self.policy.allowed_project_roots else {
            return Ok(());
        };
        let allowed_canonical: Vec<PathBuf> = allowed
            .iter()
            .filter_map(|p| fs::canonicalize(p).ok())
            .collect();
        if allowed_canonical
            .iter()
            .any(|root| canonical_root.starts_with(root))
        {
            return Ok(());
        }
        Err(PolicyError::PolicyDenied(format!(
            "project root '{}' is outside managed allowedProjectRoots",
            canonical_root.display()
        )))
    }
}

fn default_os_policy_paths() -> Vec<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        vec![
            PathBuf::from("/Library/Managed Preferences/dev.getharpia.studio.json"),
            PathBuf::from("/Library/Managed Preferences/dev.getharpia.app.json"),
            PathBuf::from("/Library/Application Support/Harpia/policy.json"),
        ]
    }
    #[cfg(target_os = "windows")]
    {
        let program_data =
            std::env::var("PROGRAMDATA").unwrap_or_else(|_| "C:\\ProgramData".to_owned());
        vec![
            PathBuf::from(program_data)
                .join("Harpia")
                .join("policy.json"),
        ]
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        vec![PathBuf::from("/etc/harpia/policy.json")]
    }
}

fn sidecar_sha_path(path: &Path) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(".sha256");
    PathBuf::from(os)
}

pub fn hex_sha256(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn policy_fails_closed_on_unknown_fields_and_checksum_tampering() {
        let dir = std::env::temp_dir().join(format!("harpia-pol-{}", uuid::Uuid::new_v4()));
        let _ = fs::create_dir_all(&dir);
        let policy_path = dir.join("policy.json");

        let _ = fs::write(
            &policy_path,
            br#"{"allowWorkspaceHooks": false, "unexpectedKey": true}"#,
        );
        assert!(matches!(
            LoadedPolicy::load_from_path(&policy_path, None),
            Err(PolicyError::TamperedOrInvalid { .. })
        ));

        let valid_json = br#"{"allowWorkspaceHooks": false, "allowRemoteHosts": true}"#;
        let _ = fs::write(&policy_path, valid_json);
        let sidecar = sidecar_sha_path(&policy_path);
        let _ = fs::write(
            &sidecar,
            format!("{}  policy.json\n", hex_sha256(valid_json)),
        );

        let loaded = LoadedPolicy::load_from_path(&policy_path, None);
        assert!(loaded.is_ok());
        if let Ok(lp) = loaded {
            assert!(!lp.policy.allow_workspace_hooks);
            assert!(matches!(
                lp.enforce_hooks_allowed(),
                Err(PolicyError::PolicyDenied(_))
            ));
        }

        let _ = fs::write(
            &policy_path,
            br#"{"allowWorkspaceHooks": true, "allowRemoteHosts": true}"#,
        );
        assert!(matches!(
            LoadedPolicy::load_from_path(&policy_path, None),
            Err(PolicyError::ChecksumMismatch { .. })
        ));

        let _ = fs::remove_dir_all(&dir);
    }
}
