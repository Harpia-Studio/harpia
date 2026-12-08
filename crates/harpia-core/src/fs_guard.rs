use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};

use thiserror::Error;

#[derive(Debug, Error)]
pub enum FsGuardError {
    #[error("path '{0}' does not exist or cannot be canonicalized: {1}")]
    Canonicalize(PathBuf, #[source] std::io::Error),
    #[error("path '{candidate}' escapes authorized workspace roots")]
    OutsideAuthorizedRoots { candidate: PathBuf },
    #[error("atomic write failed for '{path}': {source}")]
    AtomicWrite {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
}

/// Resolves `candidate` (whether existing or a prospective write target) and guarantees
/// it lies inside at least one canonical root in `allowed_roots`.
/// Blocks `..` traversal and symlinks escaping outside registered workspaces.
pub fn resolve_authorized_path(
    allowed_roots: &[PathBuf],
    candidate: &Path,
) -> Result<PathBuf, FsGuardError> {
    let canonical_roots: Vec<PathBuf> = allowed_roots
        .iter()
        .filter_map(|r| fs::canonicalize(r).ok())
        .collect();

    // Fast path: target exists and is not a dangling symlink.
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

    // Prospective destination or dangling symlink: walk up to deepest existing ancestor.
    let mut current = candidate.to_path_buf();
    let mut suffix_parts: Vec<std::ffi::OsString> = Vec::new();
    while !current.exists() {
        // Reject dangling symlinks outright so they cannot silently target outside roots.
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

    let write_res = (|| -> std::io::Result<()> {
        let mut file = fs::File::create(&tmp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        fs::rename(&tmp_path, target)?;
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

        // Existing descendant allowed and returns canonical path
        let resolved_inside = resolve_authorized_path(std::slice::from_ref(&allowed), &inside_file);
        assert!(resolved_inside.is_ok());
        if let Ok(p) = resolved_inside {
            assert!(p.ends_with("ws/hello.txt"));
        }
        // Prospective non-existent nested file inside allowed root is allowed
        let prospective = allowed.join("subdir/new-file.txt");
        assert!(resolve_authorized_path(std::slice::from_ref(&allowed), &prospective).is_ok());
        // Sibling prefix directory (`ws-other`) must NOT match `ws`
        let sibling = base.join("ws-other");
        let _ = fs::create_dir_all(&sibling);
        let sibling_file = sibling.join("leak.txt");
        assert!(atomic_write_file(&sibling_file, b"nope").is_ok());
        assert!(matches!(
            resolve_authorized_path(std::slice::from_ref(&allowed), &sibling_file),
            Err(FsGuardError::OutsideAuthorizedRoots { .. })
        ));
        // Traversal escape blocked (existing & prospective)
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

    #[cfg(unix)]
    #[test]
    fn dir_size_bytes_skips_symlink_cycles_without_hanging() {
        let base = std::env::temp_dir().join(format!("harpia-loop-{}", uuid::Uuid::new_v4()));
        let _ = fs::create_dir_all(&base);
        let _ = fs::write(base.join("a.bin"), vec![0u8; 1024]);
        let _ = std::os::unix::fs::symlink(&base, base.join("loop"));

        let size = dir_size_bytes(&base);
        assert_eq!(size, 1024);

        let _ = fs::remove_dir_all(&base);
    }
}
