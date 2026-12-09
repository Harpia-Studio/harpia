use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

use harpia_protocol::{FileTreeEntry, ReadWorkspaceFileResult, WriteWorkspaceFileResult};
use thiserror::Error;

use crate::fs_guard::{FsGuardError, resolve_authorized_path, safe_write_file_guarded};
use crate::policy::hex_sha256;
use crate::workspaces::SafetyHoldProvider;

const DEFAULT_MAX_FILE_READ_BYTES: usize = 2 * 1024 * 1024;
const HARD_MAX_FILE_READ_BYTES: usize = 10 * 1024 * 1024;
const MAX_DIR_ENTRIES: usize = 1_000;

#[derive(Debug, Error)]
pub enum FileServiceError {
    #[error("filesystem guard error: {0}")]
    Guard(#[from] FsGuardError),
    #[error("file I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("target path '{0}' is not a directory")]
    NotADirectory(String),
    #[error("target path '{0}' is not a regular file")]
    NotAFile(String),
    #[error("access to internal Git metadata path '{0}' is forbidden")]
    ForbiddenGitPath(String),
    #[error("relative file path cannot be empty or workspace root")]
    EmptyPath,
}

fn contains_git_component(path: &Path) -> bool {
    path.components().any(|c| match c {
        Component::Normal(os) => os.eq_ignore_ascii_case(".git"),
        _ => false,
    })
}

/// Lists entries inside `workspace_root / relative_path`, strictly contained inside `workspace_root`.
pub fn list_workspace_dir(
    workspace_root: &Path,
    relative_path: Option<&str>,
) -> Result<Vec<FileTreeEntry>, FileServiceError> {
    let allowed = vec![workspace_root.to_path_buf()];
    let rel = relative_path
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != ".");
    let candidate = match rel {
        Some(r) => {
            let p = Path::new(r);
            if contains_git_component(p) {
                return Err(FileServiceError::ForbiddenGitPath(r.to_owned()));
            }
            workspace_root.join(p)
        }
        None => workspace_root.to_path_buf(),
    };
    let resolved = resolve_authorized_path(&allowed, &candidate)?;
    let canon_root =
        fs::canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
    if let Ok(stripped) = resolved.strip_prefix(&canon_root)
        && contains_git_component(stripped)
    {
        return Err(FileServiceError::ForbiddenGitPath(
            rel.unwrap_or(".git").to_owned(),
        ));
    }
    if !resolved.is_dir() {
        return Err(FileServiceError::NotADirectory(
            resolved.display().to_string(),
        ));
    }

    let mut entries = Vec::new();
    for item in fs::read_dir(&resolved)?.flatten() {
        let name = item.file_name().to_string_lossy().into_owned();
        if name.eq_ignore_ascii_case(".git")
            || name == "node_modules"
            || name == "target"
            || name.starts_with(".harpia-trash-")
            || name.starts_with(".orca-trash-")
        {
            continue;
        }
        let entry_path = item.path();
        let Ok(file_type) = item.file_type() else {
            continue;
        };
        let (is_dir, size_bytes) = if file_type.is_symlink() {
            let Ok(resolved_item) = resolve_authorized_path(&allowed, &entry_path) else {
                continue;
            };
            if let Ok(stripped) = resolved_item.strip_prefix(&canon_root)
                && contains_git_component(stripped)
            {
                continue;
            }
            let target_meta = fs::metadata(&entry_path)
                .or_else(|_| fs::symlink_metadata(&entry_path))
                .ok();
            let dir = target_meta.as_ref().is_some_and(|m| m.is_dir());
            let len = if dir {
                0
            } else {
                target_meta.map_or(0, |m| m.len())
            };
            (dir, len)
        } else if file_type.is_dir() {
            (true, 0)
        } else {
            let len = item.metadata().map_or(0, |m| m.len());
            (false, len)
        };
        let rel_path = entry_path
            .strip_prefix(&canon_root)
            .unwrap_or(&entry_path)
            .to_string_lossy()
            .replace('\\', "/");
        entries.push(FileTreeEntry {
            name,
            relative_path: rel_path,
            is_dir,
            size_bytes,
        });
    }

    entries.sort_by(|a, b| {
        b.is_dir.cmp(&a.is_dir).then_with(|| {
            a.name
                .to_ascii_lowercase()
                .cmp(&b.name.to_ascii_lowercase())
        })
    });
    entries.truncate(MAX_DIR_ENTRIES);
    Ok(entries)
}

/// Reads a workspace file safely with authorized path containment, `.git/` denial,
/// binary & non-UTF-8 detection, SHA-256 digest (for CAS), and bounded read cap.
pub fn read_workspace_file(
    workspace_root: &Path,
    relative_path: &str,
    max_bytes: Option<usize>,
) -> Result<ReadWorkspaceFileResult, FileServiceError> {
    let trimmed = relative_path.trim();
    if trimmed.is_empty() || trimmed == "." {
        return Err(FileServiceError::EmptyPath);
    }
    let rel_p = Path::new(trimmed);
    if contains_git_component(rel_p) {
        return Err(FileServiceError::ForbiddenGitPath(trimmed.to_owned()));
    }

    let allowed = vec![workspace_root.to_path_buf()];
    let resolved = resolve_authorized_path(&allowed, &workspace_root.join(rel_p))?;
    if let Ok(canon_root) = fs::canonicalize(workspace_root)
        && let Ok(stripped) = resolved.strip_prefix(&canon_root)
        && contains_git_component(stripped)
    {
        return Err(FileServiceError::ForbiddenGitPath(trimmed.to_owned()));
    }

    // Pre-check metadata before open so a FIFO / named pipe cannot block indefinitely in File::open.
    if !fs::metadata(&resolved)?.is_file() {
        return Err(FileServiceError::NotAFile(trimmed.to_owned()));
    }
    let cap = max_bytes
        .unwrap_or(DEFAULT_MAX_FILE_READ_BYTES)
        .clamp(1024, HARD_MAX_FILE_READ_BYTES);

    let file = fs::File::open(&resolved)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(FileServiceError::NotAFile(trimmed.to_owned()));
    }
    let prealloc =
        usize::try_from(meta.len().min(u64::try_from(cap + 1).unwrap_or(u64::MAX))).unwrap_or(0);
    let mut buf = Vec::with_capacity(prealloc);
    file.take(u64::try_from(cap + 1).unwrap_or(u64::MAX))
        .read_to_end(&mut buf)?;
    let truncated = buf.len() > cap;
    if truncated {
        buf.truncate(cap);
    }

    // Scan the entire bounded buffer for NUL bytes, and when truncated back up over any
    // split trailing multi-byte UTF-8 sequence before validating UTF-8 so neither NUL
    // bytes after 8 KiB nor >2 MiB non-UTF-8 files can be silently corrupted as text.
    let has_nul = buf.contains(&0);
    let sha256 = hex_sha256(&buf);
    let (is_binary, content) = if has_nul {
        (true, String::new())
    } else if truncated {
        let valid_slice = match std::str::from_utf8(&buf) {
            Ok(s) => Some(s),
            Err(err) => {
                // Only tolerate an incomplete trailing UTF-8 sequence at the truncation boundary.
                if err.error_len().is_none() {
                    std::str::from_utf8(&buf[..err.valid_up_to()]).ok()
                } else {
                    None
                }
            }
        };
        match valid_slice {
            Some(s) => (false, s.to_owned()),
            None => (true, String::new()),
        }
    } else {
        match String::from_utf8(buf) {
            Ok(utf8) => (false, utf8),
            Err(_) => (true, String::new()),
        }
    };

    Ok(ReadWorkspaceFileResult {
        relative_path: trimmed.replace('\\', "/"),
        content,
        sha256,
        is_binary,
        truncated,
        size_bytes: meta.len(),
        language: detect_language(trimmed).to_owned(),
    })
}

/// Writes a workspace file atomically with authorized path containment, `.git/` write denial,
/// directory/root rejection, and SHA-256 CAS guard.
pub fn write_workspace_file(
    workspace_root: &Path,
    relative_path: &str,
    content: &str,
    expected_sha256: Option<&str>,
) -> Result<WriteWorkspaceFileResult, FileServiceError> {
    let trimmed = relative_path.trim();
    if trimmed.is_empty() || trimmed == "." {
        return Err(FileServiceError::EmptyPath);
    }
    let rel_p = Path::new(trimmed);
    if contains_git_component(rel_p) {
        return Err(FileServiceError::ForbiddenGitPath(trimmed.to_owned()));
    }

    let allowed = vec![workspace_root.to_path_buf()];
    let target = workspace_root.join(rel_p);
    let resolved = resolve_authorized_path(&allowed, &target)?;
    if let Ok(canon_root) = fs::canonicalize(workspace_root) {
        if resolved == canon_root {
            return Err(FileServiceError::EmptyPath);
        }
        if let Ok(stripped) = resolved.strip_prefix(&canon_root)
            && contains_git_component(stripped)
        {
            return Err(FileServiceError::ForbiddenGitPath(trimmed.to_owned()));
        }
    }
    if resolved.is_dir() {
        return Err(FileServiceError::NotAFile(trimmed.to_owned()));
    }

    let bytes = content.as_bytes();
    let new_sha = safe_write_file_guarded(&allowed, &resolved, bytes, expected_sha256)?;
    Ok(WriteWorkspaceFileResult {
        relative_path: trimmed.replace('\\', "/"),
        sha256: new_sha,
        bytes_written: u64::try_from(bytes.len()).unwrap_or(u64::MAX),
    })
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStatResult {
    pub relative_path: String,
    pub exists: bool,
    pub is_dir: bool,
    pub is_file: bool,
    pub size_bytes: u64,
    pub modified_ms: u64,
}

fn resolve_contained_non_git(
    workspace_root: &Path,
    relative_path: &str,
) -> Result<PathBuf, FileServiceError> {
    let trimmed = relative_path.trim();
    if trimmed.is_empty() || trimmed == "." {
        return Err(FileServiceError::EmptyPath);
    }
    let rel_p = Path::new(trimmed);
    if contains_git_component(rel_p) {
        return Err(FileServiceError::ForbiddenGitPath(trimmed.to_owned()));
    }
    let allowed = vec![workspace_root.to_path_buf()];
    let resolved = resolve_authorized_path(&allowed, &workspace_root.join(rel_p))?;
    if let Ok(canon_root) = fs::canonicalize(workspace_root) {
        if resolved == canon_root {
            return Err(FileServiceError::EmptyPath);
        }
        if let Ok(stripped) = resolved.strip_prefix(&canon_root)
            && contains_git_component(stripped)
        {
            return Err(FileServiceError::ForbiddenGitPath(trimmed.to_owned()));
        }
    }
    Ok(resolved)
}

pub fn stat_workspace_entry(
    workspace_root: &Path,
    relative_path: &str,
) -> Result<FileStatResult, FileServiceError> {
    let resolved = resolve_contained_non_git(workspace_root, relative_path)?;
    let norm = relative_path.trim().replace('\\', "/");
    let Ok(meta) = fs::metadata(&resolved) else {
        return Ok(FileStatResult {
            relative_path: norm,
            exists: false,
            is_dir: false,
            is_file: false,
            size_bytes: 0,
            modified_ms: 0,
        });
    };
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0);
    Ok(FileStatResult {
        relative_path: norm,
        exists: true,
        is_dir: meta.is_dir(),
        is_file: meta.is_file(),
        size_bytes: meta.len(),
        modified_ms,
    })
}

pub fn mkdir_workspace(
    workspace_root: &Path,
    relative_path: &str,
) -> Result<String, FileServiceError> {
    let resolved = resolve_contained_non_git(workspace_root, relative_path)?;
    fs::create_dir_all(&resolved)?;
    Ok(relative_path.trim().replace('\\', "/"))
}

pub fn rename_workspace_entry(
    workspace_root: &Path,
    from_relative: &str,
    to_relative: &str,
) -> Result<String, FileServiceError> {
    let src = resolve_contained_non_git(workspace_root, from_relative)?;
    let dst = resolve_contained_non_git(workspace_root, to_relative)?;
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::rename(&src, &dst)?;
    Ok(to_relative.trim().replace('\\', "/"))
}

pub fn copy_workspace_file(
    workspace_root: &Path,
    from_relative: &str,
    to_relative: &str,
) -> Result<u64, FileServiceError> {
    let src = resolve_contained_non_git(workspace_root, from_relative)?;
    if !src.is_file() {
        return Err(FileServiceError::NotAFile(from_relative.to_owned()));
    }
    let dst = resolve_contained_non_git(workspace_root, to_relative)?;
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)?;
    }
    Ok(fs::copy(&src, &dst)?)
}

pub fn delete_workspace_entry(
    workspace_root: &Path,
    relative_path: &str,
) -> Result<bool, FileServiceError> {
    let target = resolve_contained_non_git(workspace_root, relative_path)?;
    if !target.exists() {
        return Ok(false);
    }
    if target.is_dir() {
        fs::remove_dir_all(&target)?;
    } else {
        fs::remove_file(&target)?;
    }
    Ok(true)
}

/// Tracks unsaved editor buffers per workspace and exposes a fail-closed `SafetyHoldProvider`
/// so Workspace Cleanup never destroys a workspace with unsaved edits.
#[derive(Default)]
pub struct UnsavedEditorHoldRegistry {
    dirty_by_workspace: Mutex<HashMap<String, HashSet<String>>>,
}

impl UnsavedEditorHoldRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_dirty_paths(&self, workspace_id: &str, paths: Vec<String>) -> Result<(), String> {
        let mut map = self
            .dirty_by_workspace
            .lock()
            .map_err(|_| "unsaved editor lock poisoned".to_owned())?;
        let cleaned: HashSet<String> = paths
            .into_iter()
            .map(|p| p.trim().to_owned())
            .filter(|p| !p.is_empty())
            .collect();
        if cleaned.is_empty() {
            map.remove(workspace_id);
        } else {
            map.insert(workspace_id.to_owned(), cleaned);
        }
        Ok(())
    }
}

impl SafetyHoldProvider for UnsavedEditorHoldRegistry {
    fn hold_reason(&self, workspace_id: &str) -> Result<Option<String>, String> {
        let map = self
            .dirty_by_workspace
            .lock()
            .map_err(|_| "unsaved editor lock poisoned".to_owned())?;
        if let Some(files) = map.get(workspace_id)
            && !files.is_empty()
        {
            return Ok(Some(format!(
                "workspace has {} unsaved editor file(s)",
                files.len()
            )));
        }
        Ok(None)
    }
}

pub fn detect_language(path: &str) -> &'static str {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "rs" => "rust",
        "ts" | "tsx" => "typescript",
        "js" | "jsx" | "mjs" | "cjs" => "javascript",
        "json" | "jsonc" => "json",
        "md" | "mdx" => "markdown",
        "csv" | "tsv" => "csv",
        "ipynb" => "jupyter",
        "html" | "htm" => "html",
        "css" | "scss" => "css",
        "toml" => "toml",
        "yaml" | "yml" => "yaml",
        "py" => "python",
        "go" => "go",
        "sh" | "bash" | "zsh" => "shell",
        "sql" => "sql",
        "svg" => "svg",
        "png" | "jpg" | "jpeg" | "gif" | "webp" => "image",
        "pdf" => "pdf",
        _ => "plaintext",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_reads_writes_with_cas_and_blocks_escape_and_dotgit() {
        let base = std::env::temp_dir().join(format!("harpia-files-{}", uuid::Uuid::new_v4()));
        let ws = base.join("ws");
        let outside = base.join("outside");
        let _ = fs::create_dir_all(ws.join("src"));
        let _ = fs::create_dir_all(ws.join(".git/hooks"));
        let _ = fs::create_dir_all(&outside);
        let _ = fs::write(ws.join("src/main.rs"), "fn main() {}\n");
        let _ = fs::write(ws.join("bin.dat"), b"abc\x00def");
        let _ = fs::write(ws.join("latin1.txt"), b"caf\xe9");
        let _ = fs::write(ws.join(".git/config"), "[core]\n");
        let _ = fs::write(outside.join("secret.txt"), "top-secret");

        let entries = list_workspace_dir(&ws, None);
        assert!(entries.is_ok_and(|e| e.len() == 3 && e[0].name == "src" && e[0].is_dir));

        let read = read_workspace_file(&ws, "src/main.rs", None);
        assert!(read.is_ok());
        let Ok(r) = read else { return };
        assert_eq!(r.language, "rust");
        assert!(!r.is_binary);

        // NUL binary AND invalid UTF-8 both reported as binary (prevents silent \u{FFFD} corruption)
        assert!(read_workspace_file(&ws, "bin.dat", None).is_ok_and(|b| b.is_binary));
        assert!(read_workspace_file(&ws, "latin1.txt", None).is_ok_and(|b| b.is_binary));

        // Escape, .git/*, empty/root, and directory writes strictly blocked
        assert!(read_workspace_file(&ws, "../outside/secret.txt", None).is_err());
        assert!(matches!(
            write_workspace_file(&ws, ".git/hooks/pre-commit", "#!/bin/sh\nevil\n", None),
            Err(FileServiceError::ForbiddenGitPath(_))
        ));
        assert!(matches!(
            read_workspace_file(&ws, ".git/config", None),
            Err(FileServiceError::ForbiddenGitPath(_))
        ));
        assert!(matches!(
            write_workspace_file(&ws, ".", "bad", None),
            Err(FileServiceError::EmptyPath)
        ));
        assert!(matches!(
            write_workspace_file(&ws, "src", "bad", None),
            Err(FileServiceError::NotAFile(_))
        ));

        // Guarded write succeeds with matching sha256, fails with stale sha256
        let w1 = write_workspace_file(
            &ws,
            "src/main.rs",
            "fn main() { println!(\"hi\"); }\n",
            Some(&r.sha256),
        );
        assert!(w1.is_ok());
        assert!(write_workspace_file(&ws, "src/main.rs", "stale", Some(&r.sha256)).is_err());

        let reg = UnsavedEditorHoldRegistry::new();
        assert!(
            reg.set_dirty_paths("ws-1", vec!["src/main.rs".to_owned()])
                .is_ok()
        );
        assert!(reg.hold_reason("ws-1").is_ok_and(|h| h.is_some()));
        assert!(reg.set_dirty_paths("ws-1", Vec::new()).is_ok());
        assert!(reg.hold_reason("ws-1").is_ok_and(|h| h.is_none()));

        // Late NUL byte after 8 KiB is still classified as binary
        let mut late_nul = vec![b'a'; 9000];
        late_nul.push(0);
        let _ = fs::write(ws.join("late_nul.dat"), &late_nul);
        assert!(read_workspace_file(&ws, "late_nul.dat", None).is_ok_and(|b| b.is_binary));

        #[cfg(unix)]
        {
            use std::os::unix::fs::{PermissionsExt, symlink};
            // Symlink to .git must be blocked in list_workspace_dir and omitted from listing
            let _ = symlink(ws.join(".git"), ws.join("git_link"));
            assert!(matches!(
                list_workspace_dir(&ws, Some("git_link")),
                Err(FileServiceError::ForbiddenGitPath(_))
            ));
            let root_entries = list_workspace_dir(&ws, None);
            assert!(root_entries.is_ok_and(|e| !e.iter().any(|x| x.name == "git_link")));

            // Executable mode 0o755 must survive atomic write
            let script = ws.join("run.sh");
            let _ = fs::write(&script, "#!/bin/sh\necho 1\n");
            let _ = fs::set_permissions(&script, fs::Permissions::from_mode(0o755));
            let r_sh = read_workspace_file(&ws, "run.sh", None);
            assert!(r_sh.is_ok());
            if let Ok(r_sh) = r_sh {
                assert!(
                    write_workspace_file(&ws, "run.sh", "#!/bin/sh\necho 2\n", Some(&r_sh.sha256))
                        .is_ok()
                );
                let mode = fs::metadata(&script)
                    .map(|m| m.permissions().mode() & 0o777)
                    .unwrap_or(0);
                assert_eq!(mode, 0o755);
            }
        }

        let _ = fs::remove_dir_all(&base);
    }
}
