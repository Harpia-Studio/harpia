use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

use harpia_protocol::{FileTreeEntry, ReadWorkspaceFileResult, WriteWorkspaceFileResult};
use ignore::WalkBuilder;
use thiserror::Error;

use crate::fs_guard::{FsGuardError, resolve_authorized_path, safe_write_file_guarded};
use crate::policy::hex_sha256;
use crate::workspaces::SafetyHoldProvider;

const DEFAULT_MAX_FILE_READ_BYTES: usize = 2 * 1024 * 1024;
const HARD_MAX_FILE_READ_BYTES: usize = 10 * 1024 * 1024;
const MAX_CHUNK_READ_BYTES: usize = 2 * 1024 * 1024;
const DEFAULT_MAX_PREVIEW_BYTES: usize = 16 * 1024 * 1024;
const HARD_MAX_PREVIEW_BYTES: usize = 32 * 1024 * 1024;
const HARD_MAX_RECURSIVE_FILES: usize = 50_000;
const MAX_COPY_DIR_DEPTH: usize = 64;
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
    #[error("file '{path}' ({size_bytes} bytes) exceeds maximum preview size of {max_bytes} bytes")]
    FileTooLarge {
        path: String,
        size_bytes: u64,
        max_bytes: usize,
    },
    #[error("invalid copy target: {0}")]
    InvalidCopyTarget(String),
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
pub struct FileChunkResult {
    pub base64: String,
    pub offset: u64,
    pub bytes_read: usize,
    pub total_size: u64,
    pub eof: bool,
    pub sha256: String,
    pub mtime_ms: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePreviewResult {
    pub base64: String,
    pub mime_type: String,
    pub is_image: bool,
    pub is_binary: bool,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileListEntry {
    pub relative_path: String,
    pub basename: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileListResult {
    pub files: Vec<WorkspaceFileListEntry>,
    pub total_count: usize,
    pub truncated: bool,
}

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let (chunks, remainder) = input.as_chunks::<3>();
    for chunk in chunks {
        let n = (u32::from(chunk[0]) << 16) | (u32::from(chunk[1]) << 8) | u32::from(chunk[2]);
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
        out.push(TABLE[(n & 0x3F) as usize] as char);
    }
    match remainder {
        [a] => {
            let n = u32::from(*a) << 16;
            out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
            out.push('=');
            out.push('=');
        }
        [a, b] => {
            let n = (u32::from(*a) << 16) | (u32::from(*b) << 8);
            out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
            out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
            out.push('=');
        }
        _ => {}
    }
    out
}

fn meta_modified_ms(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn detect_mime_type(relative_path: &str, bytes: &[u8]) -> &'static str {
    let ext = Path::new(relative_path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return "image/png";
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return "image/jpeg";
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return "image/gif";
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return "image/webp";
    }
    if bytes.starts_with(b"%PDF-") {
        return "application/pdf";
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
        return "audio/wav";
    }
    if bytes.starts_with(b"OggS") {
        return if ext == "ogv" {
            "video/ogg"
        } else {
            "audio/ogg"
        };
    }
    if bytes.starts_with(b"fLaC") {
        return "audio/flac";
    }
    if bytes.starts_with(b"ID3") {
        return "audio/mpeg";
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        return match ext.as_str() {
            "m4a" => "audio/mp4",
            "mov" => "video/quicktime",
            _ => "video/mp4",
        };
    }
    if bytes.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        return match ext.as_str() {
            "weba" => "audio/webm",
            "mkv" => "video/x-matroska",
            _ => "video/webm",
        };
    }

    match ext.as_str() {
        "png" => return "image/png",
        "jpg" | "jpeg" => return "image/jpeg",
        "gif" => return "image/gif",
        "webp" => return "image/webp",
        "svg" => return "image/svg+xml",
        "ico" => return "image/x-icon",
        "bmp" => return "image/bmp",
        "avif" => return "image/avif",
        "pdf" => return "application/pdf",
        "mp3" => return "audio/mpeg",
        "wav" => return "audio/wav",
        "ogg" | "oga" => return "audio/ogg",
        "flac" => return "audio/flac",
        "m4a" | "aac" => return "audio/mp4",
        "weba" => return "audio/webm",
        "mp4" | "m4v" => return "video/mp4",
        "webm" => return "video/webm",
        "mov" => return "video/quicktime",
        "ogv" => return "video/ogg",
        "mkv" => return "video/x-matroska",
        _ => {}
    }

    if let Ok(text) = std::str::from_utf8(bytes) {
        let head = text.trim_start();
        let lower_head: String = head
            .chars()
            .take(256)
            .collect::<String>()
            .to_ascii_lowercase();
        if lower_head.starts_with("<svg")
            || (lower_head.starts_with("<?xml") && lower_head.contains("<svg"))
        {
            return "image/svg+xml";
        }
    }

    "application/octet-stream"
}

pub fn read_workspace_file_chunk(
    root: &Path,
    relative_path: &str,
    offset: u64,
    length: usize,
) -> Result<FileChunkResult, FileServiceError> {
    let trimmed = relative_path.trim();
    let resolved = resolve_contained_non_git(root, trimmed)?;

    // Pre-check metadata before open so a FIFO / named pipe cannot block indefinitely.
    if !fs::metadata(&resolved)?.is_file() {
        return Err(FileServiceError::NotAFile(trimmed.to_owned()));
    }

    let mut file = fs::File::open(&resolved)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(FileServiceError::NotAFile(trimmed.to_owned()));
    }

    let total_size = meta.len();
    let mtime_ms = meta_modified_ms(&meta);
    let capped_len = length.min(MAX_CHUNK_READ_BYTES);

    if offset >= total_size || capped_len == 0 {
        return Ok(FileChunkResult {
            base64: String::new(),
            offset,
            bytes_read: 0,
            total_size,
            eof: offset >= total_size,
            sha256: hex_sha256(&[]),
            mtime_ms,
        });
    }

    file.seek(SeekFrom::Start(offset))?;
    let remaining = total_size.saturating_sub(offset);
    let prealloc =
        usize::try_from(remaining.min(u64::try_from(capped_len).unwrap_or(u64::MAX))).unwrap_or(0);
    let mut buf = Vec::with_capacity(prealloc);
    file.take(u64::try_from(capped_len).unwrap_or(u64::MAX))
        .read_to_end(&mut buf)?;

    let bytes_read = buf.len();
    let eof = bytes_read == 0
        || offset.saturating_add(u64::try_from(bytes_read).unwrap_or(u64::MAX)) >= total_size;
    let sha256 = hex_sha256(&buf);
    let base64 = encode_base64(&buf);

    Ok(FileChunkResult {
        base64,
        offset,
        bytes_read,
        total_size,
        eof,
        sha256,
        mtime_ms,
    })
}

pub fn read_workspace_file_preview(
    root: &Path,
    relative_path: &str,
    max_bytes: Option<usize>,
) -> Result<FilePreviewResult, FileServiceError> {
    let trimmed = relative_path.trim();
    let resolved = resolve_contained_non_git(root, trimmed)?;

    // Pre-check metadata before open so a FIFO / named pipe cannot block indefinitely.
    if !fs::metadata(&resolved)?.is_file() {
        return Err(FileServiceError::NotAFile(trimmed.to_owned()));
    }

    let file = fs::File::open(&resolved)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(FileServiceError::NotAFile(trimmed.to_owned()));
    }

    let cap = max_bytes
        .unwrap_or(DEFAULT_MAX_PREVIEW_BYTES)
        .clamp(1, HARD_MAX_PREVIEW_BYTES);
    let size_bytes = meta.len();
    if size_bytes > u64::try_from(cap).unwrap_or(u64::MAX) {
        return Err(FileServiceError::FileTooLarge {
            path: trimmed.to_owned(),
            size_bytes,
            max_bytes: cap,
        });
    }

    let prealloc = usize::try_from(size_bytes).unwrap_or(0);
    let mut buf = Vec::with_capacity(prealloc);
    file.take(u64::try_from(cap.saturating_add(1)).unwrap_or(u64::MAX))
        .read_to_end(&mut buf)?;
    if buf.len() > cap {
        return Err(FileServiceError::FileTooLarge {
            path: trimmed.to_owned(),
            size_bytes: u64::try_from(buf.len()).unwrap_or(u64::MAX),
            max_bytes: cap,
        });
    }

    let mime_type = detect_mime_type(trimmed, &buf);
    let is_image = mime_type.starts_with("image/");
    let is_binary = buf.contains(&0) || std::str::from_utf8(&buf).is_err();
    let base64 = encode_base64(&buf);

    Ok(FilePreviewResult {
        base64,
        mime_type: mime_type.to_owned(),
        is_image,
        is_binary,
        size_bytes: u64::try_from(buf.len()).unwrap_or(size_bytes),
    })
}

pub fn list_workspace_files_recursive(
    root: &Path,
    include_ignored: bool,
    follow_symlinks: bool,
    limit: usize,
) -> Result<WorkspaceFileListResult, FileServiceError> {
    let canon_root = fs::canonicalize(root)
        .map_err(|err| FsGuardError::Canonicalize(root.to_path_buf(), err))?;
    if !canon_root.is_dir() {
        return Err(FileServiceError::NotADirectory(root.display().to_string()));
    }

    let effective_limit = limit.clamp(1, HARD_MAX_RECURSIVE_FILES);

    let mut builder = WalkBuilder::new(&canon_root);
    builder
        .hidden(false)
        .follow_links(follow_symlinks)
        .git_ignore(!include_ignored)
        .git_global(!include_ignored)
        .git_exclude(!include_ignored)
        .ignore(!include_ignored)
        .parents(!include_ignored)
        .require_git(false)
        .sort_by_file_path(Ord::cmp)
        .filter_entry(|entry| {
            let name = entry.file_name().to_string_lossy();
            !name.eq_ignore_ascii_case(".git")
                && !name.starts_with(".harpia-trash-")
                && !name.starts_with(".orca-trash-")
        });

    let mut files = Vec::new();
    let mut truncated = false;

    for entry_res in builder.build() {
        let Ok(entry) = entry_res else {
            continue;
        };
        if entry.depth() == 0 {
            continue;
        }
        if !entry.file_type().is_some_and(|ft| ft.is_file()) {
            continue;
        }

        let path = entry.path();
        if follow_symlinks || entry.path_is_symlink() {
            let Ok(canon_file) = fs::canonicalize(path) else {
                continue;
            };
            if !canon_file.starts_with(&canon_root) {
                continue;
            }
            if canon_file
                .strip_prefix(&canon_root)
                .is_ok_and(contains_git_component)
            {
                continue;
            }
        }

        let Ok(stripped) = path.strip_prefix(&canon_root) else {
            continue;
        };
        if contains_git_component(stripped) {
            continue;
        }
        let relative_path = stripped.to_string_lossy().replace('\\', "/");
        if relative_path.is_empty() {
            continue;
        }

        if files.len() >= effective_limit {
            truncated = true;
            break;
        }

        let basename = entry.file_name().to_string_lossy().into_owned();
        let size_bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
        files.push(WorkspaceFileListEntry {
            relative_path,
            basename,
            size_bytes,
        });
    }

    files.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
    let total_count = files.len();

    Ok(WorkspaceFileListResult {
        files,
        total_count,
        truncated,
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
    let modified_ms = meta_modified_ms(&meta);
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

fn resolve_leaf_without_following(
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

    let comps: Vec<Component<'_>> = rel_p.components().collect();
    let Some((Component::Normal(leaf_os), parent_comps)) = comps.split_last() else {
        // Path ends with `..`, `.`, or root separator; let containment check classify root vs escape.
        let _ = resolve_contained_non_git(workspace_root, trimmed)?;
        return Err(FileServiceError::EmptyPath);
    };
    if leaf_os.eq_ignore_ascii_case(".git") {
        return Err(FileServiceError::ForbiddenGitPath(trimmed.to_owned()));
    }

    let parent_rel: PathBuf = parent_comps.iter().collect();
    let parent_candidate = if parent_rel.as_os_str().is_empty() {
        workspace_root.to_path_buf()
    } else {
        workspace_root.join(&parent_rel)
    };

    let allowed = vec![workspace_root.to_path_buf()];
    let canon_parent = resolve_authorized_path(&allowed, &parent_candidate)?;
    if let Ok(canon_root) = fs::canonicalize(workspace_root)
        && let Ok(stripped) = canon_parent.strip_prefix(&canon_root)
        && contains_git_component(stripped)
    {
        return Err(FileServiceError::ForbiddenGitPath(trimmed.to_owned()));
    }

    Ok(canon_parent.join(leaf_os))
}

fn copy_dir_recursive(
    allowed: &[PathBuf],
    canon_root: &Path,
    src_dir: &Path,
    dst_dir: &Path,
    root_dst: &Path,
    active_ancestors: &mut HashSet<PathBuf>,
    depth: usize,
) -> Result<u64, FileServiceError> {
    if depth > MAX_COPY_DIR_DEPTH {
        return Err(FileServiceError::InvalidCopyTarget(
            "directory copy exceeded maximum nesting depth".to_owned(),
        ));
    }
    let canon_src = fs::canonicalize(src_dir)
        .map_err(|err| FsGuardError::Canonicalize(src_dir.to_path_buf(), err))?;
    if !canon_src.starts_with(canon_root) {
        return Err(FileServiceError::Guard(
            FsGuardError::OutsideAuthorizedRoots {
                candidate: canon_src,
            },
        ));
    }
    if canon_src
        .strip_prefix(canon_root)
        .is_ok_and(contains_git_component)
    {
        return Err(FileServiceError::ForbiddenGitPath(
            src_dir.display().to_string(),
        ));
    }
    if root_dst == canon_src || root_dst.starts_with(&canon_src) {
        return Err(FileServiceError::InvalidCopyTarget(
            "cannot copy directory into itself".to_owned(),
        ));
    }
    if !active_ancestors.insert(canon_src.clone()) {
        return Err(FileServiceError::InvalidCopyTarget(
            "symlink cycle detected during directory copy".to_owned(),
        ));
    }

    fs::create_dir_all(dst_dir)?;
    let mut total_bytes: u64 = 0;

    let result = (|| -> Result<u64, FileServiceError> {
        for entry_res in fs::read_dir(&canon_src)? {
            let entry = entry_res?;
            let name = entry.file_name();
            if name.eq_ignore_ascii_case(".git") {
                return Err(FileServiceError::ForbiddenGitPath(
                    name.to_string_lossy().into_owned(),
                ));
            }
            let entry_src = entry.path();
            let entry_dst = dst_dir.join(&name);
            let ft = entry.file_type()?;

            if ft.is_symlink() {
                let resolved_target = resolve_authorized_path(allowed, &entry_src)?;
                if resolved_target
                    .strip_prefix(canon_root)
                    .is_ok_and(contains_git_component)
                {
                    return Err(FileServiceError::ForbiddenGitPath(
                        name.to_string_lossy().into_owned(),
                    ));
                }
                let target_meta = fs::metadata(&resolved_target)?;
                if target_meta.is_dir() {
                    let sub = copy_dir_recursive(
                        allowed,
                        canon_root,
                        &resolved_target,
                        &entry_dst,
                        root_dst,
                        active_ancestors,
                        depth + 1,
                    )?;
                    total_bytes = total_bytes.saturating_add(sub);
                } else if target_meta.is_file() {
                    let copied = fs::copy(&resolved_target, &entry_dst)?;
                    total_bytes = total_bytes.saturating_add(copied);
                }
            } else if ft.is_dir() {
                let sub = copy_dir_recursive(
                    allowed,
                    canon_root,
                    &entry_src,
                    &entry_dst,
                    root_dst,
                    active_ancestors,
                    depth + 1,
                )?;
                total_bytes = total_bytes.saturating_add(sub);
            } else if ft.is_file() {
                let copied = fs::copy(&entry_src, &entry_dst)?;
                total_bytes = total_bytes.saturating_add(copied);
            }
        }
        Ok(total_bytes)
    })();

    active_ancestors.remove(&canon_src);
    result
}

pub fn copy_workspace_file(
    workspace_root: &Path,
    from_relative: &str,
    to_relative: &str,
) -> Result<u64, FileServiceError> {
    let src = resolve_contained_non_git(workspace_root, from_relative)?;
    let dst = resolve_contained_non_git(workspace_root, to_relative)?;
    let src_meta = fs::metadata(&src)?;

    if src_meta.is_file() {
        if src == dst {
            return Err(FileServiceError::InvalidCopyTarget(
                "cannot copy file onto itself".to_owned(),
            ));
        }
        if dst.is_dir() {
            return Err(FileServiceError::NotAFile(to_relative.to_owned()));
        }
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)?;
        }
        return Ok(fs::copy(&src, &dst)?);
    }

    if src_meta.is_dir() {
        if dst == src || dst.starts_with(&src) {
            return Err(FileServiceError::InvalidCopyTarget(
                "cannot copy directory into itself".to_owned(),
            ));
        }
        if dst.exists() && !dst.is_dir() {
            return Err(FileServiceError::NotADirectory(to_relative.to_owned()));
        }
        let allowed = vec![workspace_root.to_path_buf()];
        let canon_root = fs::canonicalize(workspace_root)
            .map_err(|err| FsGuardError::Canonicalize(workspace_root.to_path_buf(), err))?;
        let mut active_ancestors = HashSet::new();
        return copy_dir_recursive(
            &allowed,
            &canon_root,
            &src,
            &dst,
            &dst,
            &mut active_ancestors,
            0,
        );
    }

    Err(FileServiceError::NotAFile(from_relative.to_owned()))
}

pub fn delete_workspace_entry(
    workspace_root: &Path,
    relative_path: &str,
) -> Result<bool, FileServiceError> {
    let target = resolve_leaf_without_following(workspace_root, relative_path)?;
    let meta = match fs::symlink_metadata(&target) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(FileServiceError::Io(err)),
    };

    if meta.file_type().is_symlink() {
        // Unlink only the symlink itself; never follow it to delete target files or directories.
        #[cfg(windows)]
        {
            if fs::remove_file(&target).is_err() {
                fs::remove_dir(&target)?;
            }
        }
        #[cfg(not(windows))]
        {
            fs::remove_file(&target)?;
        }
        return Ok(true);
    }

    if meta.is_dir() {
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

    #[test]
    fn read_chunk_and_preview_handle_png_binary_slices_and_mime_detection() {
        let base = std::env::temp_dir().join(format!("harpia-chunk-{}", uuid::Uuid::new_v4()));
        let ws = base.join("ws");
        let _ = fs::create_dir_all(ws.join("assets"));

        // Minimal PNG header + payload bytes (contains NUL and non-UTF-8 bytes)
        let png_bytes: Vec<u8> = vec![
            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H',
            b'D', b'R', 0x00, 0x01, 0x02, 0x03, 0xFE, 0xFF,
        ];
        let _ = fs::write(ws.join("assets/logo.png"), &png_bytes);
        let _ = fs::write(ws.join("assets/doc.pdf"), b"%PDF-1.7\n%binary\x00\n");
        let _ = fs::write(
            ws.join("assets/icon.svg"),
            b"<svg viewBox=\"0 0 10 10\"></svg>",
        );

        // Chunk 1: offset 0, len 8 -> not EOF
        let c1 = read_workspace_file_chunk(&ws, "assets/logo.png", 0, 8);
        assert!(c1.is_ok());
        if let Ok(c1) = c1 {
            assert_eq!(c1.offset, 0);
            assert_eq!(c1.bytes_read, 8);
            assert_eq!(c1.total_size, png_bytes.len() as u64);
            assert!(!c1.eof);
            assert_eq!(c1.base64, encode_base64(&png_bytes[0..8]));
        }

        // Chunk 2: offset 8, len 8 -> not EOF
        let c2 = read_workspace_file_chunk(&ws, "assets/logo.png", 8, 8);
        assert!(c2.is_ok());
        if let Ok(c2) = c2 {
            assert_eq!(c2.offset, 8);
            assert_eq!(c2.bytes_read, 8);
            assert!(!c2.eof);
            assert_eq!(c2.base64, encode_base64(&png_bytes[8..16]));
        }

        // Chunk 3: offset 16, len 16 -> remaining 6 bytes, EOF = true
        let c3 = read_workspace_file_chunk(&ws, "assets/logo.png", 16, 16);
        assert!(c3.is_ok());
        if let Ok(c3) = c3 {
            assert_eq!(c3.offset, 16);
            assert_eq!(c3.bytes_read, 6);
            assert!(c3.eof);
            assert_eq!(c3.base64, encode_base64(&png_bytes[16..]));
        }

        // Offset past EOF -> 0 bytes read, eof = true
        let c_past = read_workspace_file_chunk(&ws, "assets/logo.png", 999, 8);
        assert!(c_past.is_ok_and(|c| c.bytes_read == 0 && c.eof && c.base64.is_empty()));

        // Preview identifies PNG with exact base64 and image/binary flags
        let preview = read_workspace_file_preview(&ws, "assets/logo.png", None);
        assert!(preview.is_ok());
        if let Ok(p) = preview {
            assert_eq!(p.mime_type, "image/png");
            assert!(p.is_image);
            assert!(p.is_binary);
            assert_eq!(p.size_bytes, png_bytes.len() as u64);
            assert_eq!(p.base64, encode_base64(&png_bytes));
        }

        // Preview identifies PDF and SVG and enforces max_bytes cap
        assert!(
            read_workspace_file_preview(&ws, "assets/doc.pdf", None)
                .is_ok_and(|p| p.mime_type == "application/pdf" && !p.is_image && p.is_binary)
        );
        assert!(
            read_workspace_file_preview(&ws, "assets/icon.svg", None)
                .is_ok_and(|p| p.mime_type == "image/svg+xml" && p.is_image && !p.is_binary)
        );
        assert!(matches!(
            read_workspace_file_preview(&ws, "assets/logo.png", Some(4)),
            Err(FileServiceError::FileTooLarge { .. })
        ));

        // RFC 4648 base64 vectors
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn list_workspace_files_recursive_respects_gitignore_excludes_dirs_and_git_and_truncates() {
        let base = std::env::temp_dir().join(format!("harpia-listrec-{}", uuid::Uuid::new_v4()));
        let ws = base.join("ws");
        let outside = base.join("outside");
        let _ = fs::create_dir_all(ws.join(".git/objects"));
        let _ = fs::create_dir_all(ws.join("src/nested"));
        let _ = fs::create_dir_all(ws.join("empty_dir"));
        let _ = fs::create_dir_all(&outside);

        let _ = fs::write(ws.join(".gitignore"), "ignored.log\nbuild/\n");
        let _ = fs::write(ws.join(".git/config"), "[core]\n");
        let _ = fs::write(ws.join("ignored.log"), "secret log");
        let _ = fs::create_dir_all(ws.join("build"));
        let _ = fs::write(ws.join("build/out.bin"), b"compiled");
        let _ = fs::write(ws.join("README.md"), "# hi");
        let _ = fs::write(ws.join("src/lib.rs"), "pub fn a() {}");
        let _ = fs::write(ws.join("src/nested/mod.rs"), "pub fn b() {}");
        let _ = fs::write(outside.join("leak.txt"), "outside");

        #[cfg(unix)]
        let _ = std::os::unix::fs::symlink(&outside, ws.join("escape_link"));

        let res = list_workspace_files_recursive(&ws, false, false, 100);
        assert!(res.is_ok());
        if let Ok(list) = res {
            assert!(!list.truncated);
            assert_eq!(list.total_count, list.files.len());
            let rels: Vec<&str> = list
                .files
                .iter()
                .map(|f| f.relative_path.as_str())
                .collect();
            assert!(rels.contains(&"README.md"));
            assert!(rels.contains(&"src/lib.rs"));
            assert!(rels.contains(&"src/nested/mod.rs"));
            assert!(!rels.contains(&"ignored.log"));
            assert!(!rels.contains(&"build/out.bin"));
            assert!(!rels.iter().any(|p| *p == ".git" || p.starts_with(".git/")));
            assert!(!rels.contains(&"src"));
            assert!(!rels.contains(&"src/nested"));
            assert!(!rels.contains(&"empty_dir"));
            // Sorted deterministically
            let mut sorted = rels.clone();
            sorted.sort();
            assert_eq!(rels, sorted);
        }

        // include_ignored = true includes ignored files, still excludes .git and outside symlinks
        let res_all = list_workspace_files_recursive(&ws, true, true, 100);
        assert!(res_all.is_ok());
        if let Ok(list) = res_all {
            let rels: Vec<&str> = list
                .files
                .iter()
                .map(|f| f.relative_path.as_str())
                .collect();
            assert!(rels.contains(&"ignored.log"));
            assert!(rels.contains(&"build/out.bin"));
            assert!(!rels.iter().any(|p| *p == ".git" || p.starts_with(".git/")));
            assert!(!rels.iter().any(|p| p.contains("escape_link")));
        }

        // Truncation cap
        let res_cap = list_workspace_files_recursive(&ws, false, false, 2);
        assert!(res_cap.is_ok_and(|l| l.files.len() == 2 && l.total_count == 2 && l.truncated));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn copy_workspace_file_copies_directories_recursively_and_rejects_self_or_escape() {
        let base = std::env::temp_dir().join(format!("harpia-copydir-{}", uuid::Uuid::new_v4()));
        let ws = base.join("ws");
        let outside = base.join("outside");
        let _ = fs::create_dir_all(ws.join("pkg/sub"));
        let _ = fs::create_dir_all(&outside);
        let _ = fs::write(ws.join("pkg/a.txt"), "hello");
        let _ = fs::write(ws.join("pkg/sub/b.txt"), "world!");
        let _ = fs::write(outside.join("secret.txt"), "nope");

        let copied = copy_workspace_file(&ws, "pkg", "pkg_copy");
        assert!(copied.is_ok_and(|bytes| bytes == 11));
        assert!(fs::read_to_string(ws.join("pkg_copy/a.txt")).is_ok_and(|s| s == "hello"));
        assert!(fs::read_to_string(ws.join("pkg_copy/sub/b.txt")).is_ok_and(|s| s == "world!"));

        // Copying a directory into itself or onto itself must fail
        assert!(matches!(
            copy_workspace_file(&ws, "pkg", "pkg/nested_copy"),
            Err(FileServiceError::InvalidCopyTarget(_))
        ));
        assert!(matches!(
            copy_workspace_file(&ws, "pkg", "pkg"),
            Err(FileServiceError::InvalidCopyTarget(_))
        ));

        // Symlink inside directory escaping workspace must be rejected
        #[cfg(unix)]
        {
            let _ = std::os::unix::fs::symlink(outside.join("secret.txt"), ws.join("pkg/evil"));
            assert!(matches!(
                copy_workspace_file(&ws, "pkg", "pkg_copy_evil"),
                Err(FileServiceError::Guard(
                    FsGuardError::OutsideAuthorizedRoots { .. }
                ))
            ));
        }

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn delete_workspace_entry_unlinks_symlink_without_deleting_external_target() {
        let base = std::env::temp_dir().join(format!("harpia-del-sym-{}", uuid::Uuid::new_v4()));
        let ws = base.join("ws");
        let outside = base.join("outside_victim");
        let inside_real = ws.join("real_dir");
        let _ = fs::create_dir_all(&ws);
        let _ = fs::create_dir_all(&outside);
        let _ = fs::create_dir_all(&inside_real);
        let _ = fs::write(outside.join("precious.txt"), "do-not-delete");
        let _ = fs::write(inside_real.join("keep.txt"), "keep-me");

        let ext_link = ws.join("ext_dir_link");
        let int_link = ws.join("int_dir_link");
        let dangling_link = ws.join("dangling_link");
        let _ = std::os::unix::fs::symlink(&outside, &ext_link);
        let _ = std::os::unix::fs::symlink(&inside_real, &int_link);
        let _ = std::os::unix::fs::symlink(ws.join("missing_target"), &dangling_link);

        // Deleting a child THROUGH an external symlink must be rejected
        assert!(delete_workspace_entry(&ws, "ext_dir_link/precious.txt").is_err());
        assert!(outside.join("precious.txt").exists());

        // Deleting the symlink itself unlinks ONLY the symlink; outside directory & files stay intact!
        assert!(delete_workspace_entry(&ws, "ext_dir_link").is_ok_and(|deleted| deleted));
        assert!(fs::symlink_metadata(&ext_link).is_err());
        assert!(outside.exists());
        assert!(
            fs::read_to_string(outside.join("precious.txt")).is_ok_and(|s| s == "do-not-delete")
        );

        // Deleting an internal dir symlink unlinks ONLY the symlink; real_dir stays intact!
        assert!(delete_workspace_entry(&ws, "int_dir_link").is_ok_and(|deleted| deleted));
        assert!(fs::symlink_metadata(&int_link).is_err());
        assert!(inside_real.join("keep.txt").exists());

        // Deleting a dangling symlink succeeds
        assert!(delete_workspace_entry(&ws, "dangling_link").is_ok_and(|deleted| deleted));
        assert!(fs::symlink_metadata(&dangling_link).is_err());

        // Deleting a non-existent entry returns Ok(false)
        assert!(delete_workspace_entry(&ws, "does_not_exist").is_ok_and(|deleted| !deleted));

        let _ = fs::remove_dir_all(&base);
    }
}
