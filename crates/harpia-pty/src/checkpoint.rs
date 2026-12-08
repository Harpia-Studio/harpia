use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use uuid::Uuid;

const CHECKPOINT_MAGIC: &[u8; 4] = b"HCK1";
const MAX_CHECKPOINT_RAW_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Error)]
pub enum CheckpointError {
    #[error("checkpoint payload exceeds 16 MiB limit")]
    TooLarge,
    #[error("corrupt checkpoint magic or checksum mismatch")]
    Corrupt,
    #[error("spool mutex poisoned")]
    LockPoisoned,
    #[error("refusing symlinked spool path")]
    SymlinkRefused,
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("serialization error: {0}")]
    Serde(#[from] serde_json::Error),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalGridCheckpoint {
    pub terminal_id: String,
    pub cols: u16,
    pub rows: u16,
    pub cursor_row: u16,
    pub cursor_col: u16,
    pub cwd: String,
    pub scrollback_lines: Vec<String>,
    pub saved_at_ms: u64,
}

/// Compact frame-compressed checkpoint encoder (`HCK1` + 4-byte raw len + 32-byte SHA-256 + RLE stream).
pub fn encode_checkpoint(cp: &TerminalGridCheckpoint) -> Result<Vec<u8>, CheckpointError> {
    let raw = serde_json::to_vec(cp)?;
    if raw.len() > MAX_CHECKPOINT_RAW_BYTES {
        return Err(CheckpointError::TooLarge);
    }
    let digest = Sha256::digest(&raw);
    let compressed = rle_compress(&raw);

    let mut out = Vec::with_capacity(4 + 4 + 32 + compressed.len());
    out.extend_from_slice(CHECKPOINT_MAGIC);
    out.extend_from_slice(&(raw.len() as u32).to_le_bytes());
    out.extend_from_slice(&digest);
    out.extend_from_slice(&compressed);
    Ok(out)
}

pub fn decode_checkpoint(frame: &[u8]) -> Result<TerminalGridCheckpoint, CheckpointError> {
    if frame.len() < 40 || &frame[..4] != CHECKPOINT_MAGIC {
        return Err(CheckpointError::Corrupt);
    }
    let expected_len = u32::from_le_bytes([frame[4], frame[5], frame[6], frame[7]]) as usize;
    if expected_len > MAX_CHECKPOINT_RAW_BYTES {
        return Err(CheckpointError::TooLarge);
    }
    let expected_hash = &frame[8..40];
    let raw = rle_decompress(&frame[40..], expected_len).ok_or(CheckpointError::Corrupt)?;
    if raw.len() != expected_len {
        return Err(CheckpointError::Corrupt);
    }
    let actual_hash = Sha256::digest(&raw);
    if actual_hash.as_slice() != expected_hash {
        return Err(CheckpointError::Corrupt);
    }
    Ok(serde_json::from_slice(&raw)?)
}

fn rle_compress(input: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len());
    let mut i = 0;
    while i < input.len() {
        let byte = input[i];
        let mut run = 1usize;
        while i + run < input.len() && input[i + run] == byte && run < 255 {
            run += 1;
        }
        if run >= 4 {
            out.push(0xFF);
            out.push(run as u8);
            out.push(byte);
            i += run;
        } else if byte == 0xFF {
            out.push(0xFF);
            out.push(1);
            out.push(0xFF);
            i += 1;
        } else {
            out.push(byte);
            i += 1;
        }
    }
    out
}

fn rle_decompress(input: &[u8], expected_len: usize) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(expected_len.min(1024 * 1024));
    let mut i = 0;
    while i < input.len() {
        let b = input[i];
        if b == 0xFF {
            if i + 2 >= input.len() {
                return None;
            }
            let count = input[i + 1] as usize;
            let val = input[i + 2];
            if count == 0 || out.len().saturating_add(count) > expected_len {
                return None;
            }
            out.resize(out.len() + count, val);
            i += 3;
        } else {
            if out.len() >= expected_len {
                return None;
            }
            out.push(b);
            i += 1;
        }
    }
    Some(out)
}

/// Builds a safe Linux `systemd-run --user --scope --collect` argv wrapper for isolating
/// each workspace PTY/agent process inside a dedicated cgroup v2 slice.
pub fn build_systemd_cgroup_v2_args(
    workspace_id: &str,
    terminal_id: &str,
    memory_max_mb: u32,
) -> Vec<String> {
    let sanitize = |raw: &str, max_len: usize| -> String {
        let s: String = raw
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '-'
                }
            })
            .take(max_len)
            .collect();
        let trimmed = s.trim_matches('-');
        if trimmed.is_empty() {
            "default".to_owned()
        } else {
            trimmed.to_owned()
        }
    };
    let ws = sanitize(workspace_id, 28);
    let term = sanitize(terminal_id, 20);
    let clamped_mb = memory_max_mb.max(64);
    let unit = format!("harpia-ws-{ws}-{term}");
    vec![
        "systemd-run".to_owned(),
        "--user".to_owned(),
        "--scope".to_owned(),
        "--collect".to_owned(),
        "--quiet".to_owned(),
        format!("--unit={unit}"),
        "--slice=harpia-workspaces.slice".to_owned(),
        format!("-pMemoryMax={clamped_mb}M"),
        "--".to_owned(),
    ]
}

/// Out-of-process `ProviderRelay` bounded disk spool for durable PTY/agent output replay.
#[derive(Debug, Clone)]
pub struct ProviderRelaySpool {
    path: PathBuf,
    max_bytes: u64,
    lock: Arc<Mutex<()>>,
}

impl ProviderRelaySpool {
    pub fn new(path: PathBuf, max_bytes: u64) -> Self {
        Self {
            path,
            max_bytes: max_bytes.max(4096),
            lock: Arc::new(Mutex::new(())),
        }
    }

    pub fn append(&self, chunk: &[u8]) -> Result<u64, CheckpointError> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| CheckpointError::LockPoisoned)?;
        if let Some(parent) = self.path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent)?;
        }
        if let Ok(meta) = fs::symlink_metadata(&self.path)
            && meta.file_type().is_symlink()
        {
            return Err(CheckpointError::SymlinkRefused);
        }

        // Cap any single chunk write to max_bytes (keep tail of oversized chunk)
        let slice = if (chunk.len() as u64) > self.max_bytes {
            let keep = self.max_bytes as usize;
            &chunk[chunk.len() - keep..]
        } else {
            chunk
        };

        let mut opts = OpenOptions::new();
        opts.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&self.path)?;
        file.write_all(slice)?;
        let len = file.metadata()?.len();
        drop(file);
        if len > self.max_bytes {
            self.truncate_oldest_locked(self.max_bytes / 2)?;
        }
        Ok(fs::metadata(&self.path)?.len())
    }

    pub fn read_tail(&self, max_bytes: usize) -> Result<Vec<u8>, CheckpointError> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| CheckpointError::LockPoisoned)?;
        self.read_tail_locked(max_bytes)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn read_tail_locked(&self, max_bytes: usize) -> Result<Vec<u8>, CheckpointError> {
        if !self.path.exists() {
            return Ok(Vec::new());
        }
        if fs::symlink_metadata(&self.path)?.file_type().is_symlink() {
            return Err(CheckpointError::SymlinkRefused);
        }
        let mut file = OpenOptions::new().read(true).open(&self.path)?;
        let len = file.metadata()?.len();
        let to_read = (max_bytes as u64).min(len);
        let offset = len.saturating_sub(to_read);
        file.seek(SeekFrom::Start(offset))?;
        let mut buf = vec![0u8; to_read as usize];
        file.read_exact(&mut buf)?;
        Ok(buf)
    }

    fn truncate_oldest_locked(&self, keep_bytes: u64) -> Result<(), CheckpointError> {
        let keep = usize::try_from(keep_bytes).unwrap_or(usize::MAX);
        let tail = self.read_tail_locked(keep)?;
        let tmp = self
            .path
            .with_extension(format!("spool.{}.tmp", Uuid::new_v4()));
        let mut opts = OpenOptions::new();
        opts.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp)?;
        f.write_all(&tail)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, &self.path)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn checkpoint_roundtrip_compresses_and_detects_tampering() {
        let cp = TerminalGridCheckpoint {
            terminal_id: "term-1".to_owned(),
            cols: 120,
            rows: 36,
            cursor_row: 10,
            cursor_col: 4,
            cwd: "/home/jpster/repos/harpia".to_owned(),
            scrollback_lines: vec![" ".repeat(120); 200],
            saved_at_ms: 1_700_000_000_000,
        };
        let encoded = encode_checkpoint(&cp);
        assert!(encoded.is_ok());
        let Ok(mut frame) = encoded else { return };
        // Highly repetitive spaces should compress well
        assert!(frame.len() < 4096);

        let decoded = decode_checkpoint(&frame);
        assert!(decoded.is_ok());
        assert_eq!(decoded.ok(), Some(cp));

        // Flip a payload byte -> SHA-256 integrity check must fail closed
        if let Some(last) = frame.last_mut() {
            *last ^= 0x01;
        }
        assert!(decode_checkpoint(&frame).is_err());
    }

    #[test]
    fn provider_relay_spool_bounds_disk_usage_and_reads_tail() {
        let dir = std::env::temp_dir().join(format!("harpia-spool-{}", Uuid::new_v4()));
        let spool = ProviderRelaySpool::new(dir.join("relay.log"), 4096);
        for i in 0..40 {
            let line = format!("event-{i:04}: {}\n", "x".repeat(160));
            assert!(spool.append(line.as_bytes()).is_ok());
        }
        let tail = spool.read_tail(512);
        assert!(tail.is_ok());
        let Ok(bytes) = tail else { return };
        let text = String::from_utf8_lossy(&bytes);
        assert!(text.contains("event-0039"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn systemd_cgroup_v2_args_sanitize_workspace_id() {
        let args = build_systemd_cgroup_v2_args("ws/../../evil;id", "term-1", 0);
        assert_eq!(args[0], "systemd-run");
        assert!(args.iter().any(|a| a == "--collect"));
        assert!(args.iter().any(|a| a == "--slice=harpia-workspaces.slice"));
        assert!(args.iter().any(|a| a == "-pMemoryMax=64M"));
        assert!(!args.iter().any(|a| a.contains(';') || a.contains('/')));
    }
}
