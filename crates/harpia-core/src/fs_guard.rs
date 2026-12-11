use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use thiserror::Error;

use crate::policy::hex_sha256;

#[derive(Debug, Error)]
pub enum FsGuardError {
    #[error("path '{0}' does not exist or cannot be canonicalized: {1}")]
    Canonicalize(PathBuf, #[source] std::io::Error),
    #[error("path '{candidate}' escapes authorized workspace roots")]
    OutsideAuthorizedRoots { candidate: PathBuf },
    #[error("UNC/network host '{host}' is not approved")]
    UnapprovedUncHost { host: String },
    #[error("concurrent edit conflict on '{path}': expected sha256 {expected}, found {actual}")]
    ConcurrentEditConflict {
        path: PathBuf,
        expected: String,
        actual: String,
    },
    #[error("atomic write failed for '{path}': {source}")]
    AtomicWrite {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
}

const PATH_WRITE_LOCKS_EVICT_THRESHOLD: usize = 256;

fn path_write_locks() -> &'static Mutex<HashMap<PathBuf, Arc<Mutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn evict_idle_locks(map: &mut HashMap<PathBuf, Arc<Mutex<()>>>, threshold: usize) {
    if map.len() >= threshold {
        map.retain(|_, lock| Arc::strong_count(lock) > 1);
        if map.capacity() > threshold.saturating_mul(4) {
            map.shrink_to(threshold);
        }
    }
}

fn acquire_path_lock(path: &Path) -> Arc<Mutex<()>> {
    if let Ok(mut map) = path_write_locks().lock() {
        evict_idle_locks(&mut map, PATH_WRITE_LOCKS_EVICT_THRESHOLD);
        Arc::clone(
            map.entry(path.to_path_buf())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    } else {
        Arc::new(Mutex::new(()))
    }
}

/// Normalizes Windows UNC / WSL paths (`\\wsl$\Distro\...`, `\\wsl.localhost\Distro\...`,
/// `\\?\UNC\host\share`) and extracts the host authority case-insensitively.
/// Correctly returns `None` for local verbatim drive paths like `\\?\C:\foo`.
pub fn parse_unc_host(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let normalized = trimmed.replace('/', "\\");
    if let Some(after_verbatim) = normalized
        .strip_prefix("\\\\?\\")
        .or_else(|| normalized.strip_prefix("\\\\.\\"))
    {
        let (prefix, unc_rest) = after_verbatim.split_once('\\')?;
        if !prefix.eq_ignore_ascii_case("unc") {
            return None;
        }
        let host = unc_rest.split('\\').next()?.trim();
        return (!host.is_empty()).then(|| host.to_ascii_lowercase());
    }

    let rest = normalized.strip_prefix("\\\\")?;
    let host = rest.split('\\').next()?.trim();
    if host.is_empty() {
        return None;
    }
    Some(host.to_ascii_lowercase())
}

/// Validates that any UNC/WSL network path targets an explicitly approved host.
pub fn validate_unc_host(raw: &str, approved_hosts: &[String]) -> Result<(), FsGuardError> {
    let Some(host) = parse_unc_host(raw) else {
        return Ok(());
    };
    let ok = approved_hosts
        .iter()
        .any(|h| h.trim().eq_ignore_ascii_case(&host));
    if ok {
        Ok(())
    } else {
        Err(FsGuardError::UnapprovedUncHost { host })
    }
}

/// Resolves `candidate` (whether existing or a prospective write target) and guarantees
/// it lies inside at least one canonical root in `allowed_roots`.
/// Blocks `..` traversal and symlinks escaping outside registered workspaces.
pub fn resolve_authorized_path(
    allowed_roots: &[PathBuf],
    candidate: &Path,
) -> Result<PathBuf, FsGuardError> {
    if candidate.as_os_str().is_empty() {
        return Err(FsGuardError::OutsideAuthorizedRoots {
            candidate: candidate.to_path_buf(),
        });
    }
    let canonical_roots: Vec<PathBuf> = allowed_roots
        .iter()
        .filter_map(|r| fs::canonicalize(r).ok())
        .collect();

    if let Ok(canonical_candidate) = fs::canonicalize(candidate) {
        if canonical_roots
            .iter()
            .any(|root| canonical_candidate.starts_with(root))
        {
            return Ok(canonical_candidate);
        }
        return Err(FsGuardError::OutsideAuthorizedRoots {
            candidate: canonical_candidate,
        });
    }

    let mut current = if candidate.is_relative() {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(candidate)
    } else {
        candidate.to_path_buf()
    };
    let mut suffix_parts: Vec<std::ffi::OsString> = Vec::new();
    while !current.exists() {
        if fs::symlink_metadata(&current).is_ok() {
            return Err(FsGuardError::OutsideAuthorizedRoots { candidate: current });
        }
        let Some(name) = current.file_name() else {
            return Err(FsGuardError::Canonicalize(
                candidate.to_path_buf(),
                std::io::Error::new(std::io::ErrorKind::NotFound, "no existing ancestor"),
            ));
        };
        suffix_parts.push(name.to_os_string());
        if !current.pop() {
            break;
        }
    }

    let canonical_ancestor = fs::canonicalize(&current)
        .map_err(|err| FsGuardError::Canonicalize(candidate.to_path_buf(), err))?;

    let mut resolved = canonical_ancestor;
    for part in suffix_parts.into_iter().rev() {
        let p = Path::new(&part);
        if p.components().any(|c| !matches!(c, Component::Normal(_))) {
            return Err(FsGuardError::OutsideAuthorizedRoots {
                candidate: candidate.to_path_buf(),
            });
        }
        resolved.push(part);
    }

    if canonical_roots
        .iter()
        .any(|root| resolved.starts_with(root))
    {
        Ok(resolved)
    } else {
        Err(FsGuardError::OutsideAuthorizedRoots {
            candidate: resolved,
        })
    }
}

/// Renames `from` to `to` with bounded retry backoff for transient Windows/AV handle locks.
pub fn rename_with_retry(from: &Path, to: &Path, max_attempts: usize) -> std::io::Result<()> {
    let attempts = max_attempts.max(1);
    let mut last_err: Option<std::io::Error> = None;
    for attempt in 0..attempts {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(err) => {
                let retryable = matches!(
                    err.kind(),
                    std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::WouldBlock
                );
                last_err = Some(err);
                if !retryable || attempt + 1 >= attempts {
                    break;
                }
                std::thread::sleep(Duration::from_millis(
                    25 * u64::try_from(attempt + 1).unwrap_or(1),
                ));
            }
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("rename failed")))
}

/// Publishes `bytes` to `target` atomically via same-directory temp file + `sync_all` + `rename`.
pub fn atomic_write_file(target: &Path, bytes: &[u8]) -> Result<(), FsGuardError> {
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent).map_err(|source| FsGuardError::AtomicWrite {
        path: target.to_path_buf(),
        source,
    })?;

    let tmp_name = format!(
        ".harpia-tmp-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    );
    let tmp_path = parent.join(tmp_name);

    let existing_perms = fs::metadata(target).ok().map(|m| m.permissions());

    let write_res = (|| -> std::io::Result<()> {
        let mut file = fs::File::create(&tmp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        if let Some(perms) = existing_perms {
            let _ = fs::set_permissions(&tmp_path, perms);
        }
        rename_with_retry(&tmp_path, target, 4)?;
        Ok(())
    })();

    if let Err(source) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(FsGuardError::AtomicWrite {
            path: target.to_path_buf(),
            source,
        });
    }
    Ok(())
}

/// Authorized atomic file write serialized per canonical path with fail-closed SHA-256
/// concurrent-edit guard. Returns the new file's SHA-256 hex digest.
pub fn safe_write_file_guarded(
    allowed_roots: &[PathBuf],
    candidate: &Path,
    bytes: &[u8],
    expected_sha256: Option<&str>,
) -> Result<String, FsGuardError> {
    let resolved = resolve_authorized_path(allowed_roots, candidate)?;
    let path_lock = acquire_path_lock(&resolved);
    let _guard = path_lock.lock().map_err(|_| FsGuardError::AtomicWrite {
        path: resolved.clone(),
        source: std::io::Error::other("path lock poisoned"),
    })?;

    if let Some(expected) = expected_sha256 {
        let current_bytes = match fs::read(&resolved) {
            Ok(b) => b,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(source) => {
                return Err(FsGuardError::AtomicWrite {
                    path: resolved,
                    source,
                });
            }
        };
        let actual = hex_sha256(&current_bytes);
        if !actual.eq_ignore_ascii_case(expected.trim()) {
            return Err(FsGuardError::ConcurrentEditConflict {
                path: resolved,
                expected: expected.to_owned(),
                actual,
            });
        }
    }

    atomic_write_file(&resolved, bytes)?;
    Ok(hex_sha256(bytes))
}

/// Returns a stable `dev:ino` identity string on Unix (used to pin trash directories against TOCTOU).
pub fn path_dev_ino(path: &Path) -> Option<String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = fs::symlink_metadata(path).ok()?;
        Some(format!("{}:{}", meta.dev(), meta.ino()))
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        None
    }
}

/// Computes recursive directory size in bytes without following symlinks (prevents symlink cycles).
pub fn dir_size_bytes(root: &Path) -> u64 {
    let mut total: u64 = 0;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                stack.push(entry.path());
            } else if let Ok(meta) = fs::symlink_metadata(entry.path()) {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn authorized_path_handles_existing_prospective_and_escape_paths() {
        let base = std::env::temp_dir().join(format!("harpia-fsg-{}", uuid::Uuid::new_v4()));
        let allowed = base.join("ws");
        let outside = base.join("secret");
        let _ = fs::create_dir_all(&allowed);
        let _ = fs::create_dir_all(&outside);
        let inside_file = allowed.join("hello.txt");
        let outside_file = outside.join("keys.txt");
        assert!(atomic_write_file(&inside_file, b"ok").is_ok());
        assert!(atomic_write_file(&outside_file, b"nope").is_ok());

        let resolved_inside = resolve_authorized_path(std::slice::from_ref(&allowed), &inside_file);
        assert!(resolved_inside.is_ok());
        if let Ok(p) = resolved_inside {
            assert!(p.ends_with("ws/hello.txt"));
        }
        let prospective = allowed.join("subdir/new-file.txt");
        assert!(resolve_authorized_path(std::slice::from_ref(&allowed), &prospective).is_ok());
        let sibling = base.join("ws-other");
        let _ = fs::create_dir_all(&sibling);
        let sibling_file = sibling.join("leak.txt");
        assert!(atomic_write_file(&sibling_file, b"nope").is_ok());
        assert!(matches!(
            resolve_authorized_path(std::slice::from_ref(&allowed), &sibling_file),
            Err(FsGuardError::OutsideAuthorizedRoots { .. })
        ));
        let escaped = allowed.join("../secret/keys.txt");
        assert!(matches!(
            resolve_authorized_path(std::slice::from_ref(&allowed), &escaped),
            Err(FsGuardError::OutsideAuthorizedRoots { .. })
        ));
        let escaped_prospective = allowed.join("../secret/new.txt");
        assert!(matches!(
            resolve_authorized_path(&[allowed], &escaped_prospective),
            Err(FsGuardError::OutsideAuthorizedRoots { .. })
        ));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn safe_write_guarded_blocks_concurrent_edits_and_validates_unc_hosts() {
        let base = std::env::temp_dir().join(format!("harpia-cas-{}", uuid::Uuid::new_v4()));
        let _ = fs::create_dir_all(&base);
        let file = base.join("doc.txt");

        let hash1 = safe_write_file_guarded(std::slice::from_ref(&base), &file, b"v1", None);
        assert!(hash1.is_ok());
        let Ok(h1) = hash1 else { return };

        assert!(atomic_write_file(&file, b"v2-external").is_ok());
        assert!(matches!(
            safe_write_file_guarded(std::slice::from_ref(&base), &file, b"v3", Some(&h1)),
            Err(FsGuardError::ConcurrentEditConflict { .. })
        ));

        // UNC host validation including Windows verbatim drive & UNC prefixes
        assert!(validate_unc_host("/home/user/repo", &[]).is_ok());
        assert!(validate_unc_host("\\\\?\\C:\\Users\\dev\\repo", &[]).is_ok());
        assert!(matches!(
            validate_unc_host(
                "\\\\?\\UNC\\evil-host\\share\\repo",
                &["wsl.localhost".to_owned()]
            ),
            Err(FsGuardError::UnapprovedUncHost { .. })
        ));
        assert!(matches!(
            validate_unc_host("\\\\evil-host\\share\\repo", &["wsl.localhost".to_owned()]),
            Err(FsGuardError::UnapprovedUncHost { .. })
        ));
        assert!(
            validate_unc_host(
                "\\\\wsl.localhost\\Ubuntu\\home",
                &["wsl.localhost".to_owned()]
            )
            .is_ok()
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn dir_size_bytes_skips_symlink_cycles_without_hanging() {
        let base = std::env::temp_dir().join(format!("harpia-loop-{}", uuid::Uuid::new_v4()));
        let _ = fs::create_dir_all(&base);
        let _ = fs::write(base.join("a.bin"), vec![0u8; 1024]);
        let _ = std::os::unix::fs::symlink(&base, base.join("loop"));

        let size = dir_size_bytes(&base);
        assert_eq!(size, 1024);
        assert!(path_dev_ino(&base).is_some());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn path_write_locks_evicts_idle_entries_above_cap_while_keeping_active_locks() {
        let prefix = format!("harpia-lock-evict-{}", uuid::Uuid::new_v4());
        let active_path = PathBuf::from(format!("/tmp/{prefix}/active.txt"));
        let active_lock = acquire_path_lock(&active_path);

        for idx in 0..(PATH_WRITE_LOCKS_EVICT_THRESHOLD + 64) {
            let idle_path = PathBuf::from(format!("/tmp/{prefix}/idle-{idx}.txt"));
            let _idle_lock = acquire_path_lock(&idle_path);
        }

        let active_again = acquire_path_lock(&active_path);
        assert!(Arc::ptr_eq(&active_lock, &active_again));

        let map_guard = path_write_locks().lock();
        assert!(map_guard.is_ok());
        if let Ok(map) = map_guard {
            let our_idle_count = map
                .keys()
                .filter(|p| {
                    p.to_string_lossy().contains(&prefix) && p.as_path() != active_path.as_path()
                })
                .count();
            assert!(
                our_idle_count < PATH_WRITE_LOCKS_EVICT_THRESHOLD,
                "expected idle lock entries to be evicted below threshold, found {our_idle_count}"
            );
            assert!(map.contains_key(&active_path));
        }

        drop(active_again);
        drop(active_lock);
    }
}
