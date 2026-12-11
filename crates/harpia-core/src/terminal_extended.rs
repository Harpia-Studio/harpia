use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use harpia_pty::process_inspect;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use uuid::Uuid;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const ARTIFACTS_DIR_NAME: &str = "terminal-artifacts";
const CLIPBOARD_IMAGES_DIR_NAME: &str = "clipboard-images";

/// Maximum clipboard image size (25 MiB).
pub const MAX_CLIPBOARD_IMAGE_BYTES: usize = 25 * 1024 * 1024;
/// Maximum terminal artifact size (16 MiB).
pub const MAX_TERMINAL_ARTIFACT_BYTES: usize = 16 * 1024 * 1024;
/// Default terminal artifact read size (2 MiB).
const DEFAULT_ARTIFACT_READ_BYTES: usize = 2 * 1024 * 1024;
/// Hard ceiling for single terminal artifact read (8 MiB).
const MAX_ARTIFACT_READ_BYTES: usize = 8 * 1024 * 1024;
/// Hard ceiling for single artifact chunk read (512 KiB).
const MAX_ARTIFACT_CHUNK_BYTES: usize = 512 * 1024;
/// Default artifact preview read size (64 KiB).
const DEFAULT_ARTIFACT_PREVIEW_BYTES: usize = 64 * 1024;
/// Maximum HTTP response body read while probing a loopback page (256 KiB).
const MAX_PROBE_BODY_BYTES: usize = 256 * 1024;
/// Maximum text size accepted by `files_format_text` (4 MiB).
const MAX_FORMAT_TEXT_BYTES: usize = 4 * 1024 * 1024;
/// Default log tail read size (256 KiB).
const DEFAULT_LOG_TAIL_BYTES: usize = 256 * 1024;
/// Maximum log tail read size (2 MiB).
const MAX_LOG_TAIL_BYTES: usize = 2 * 1024 * 1024;
/// Maximum dropped paths accepted in one request.
const MAX_DROPPED_PATHS: usize = 256;
/// Maximum files copied in one recursive `fs_copy_download` call.
const MAX_COPY_DOWNLOAD_FILES: usize = 4096;
/// Maximum directory nesting depth for recursive `fs_copy_download`.
const MAX_COPY_DOWNLOAD_DEPTH: usize = 32;
/// Maximum active staged clipboard uploads held in memory.
const MAX_STAGED_CLIPBOARD_UPLOADS: usize = 16;
/// Maximum age for an uncommitted staged clipboard upload (5 minutes).
const STAGED_UPLOAD_TTL_MS: u64 = 5 * 60 * 1000;

/// Canonical list of RPC methods handled by [`dispatch_terminal_extended_rpc`].
pub const TERMINAL_EXTENDED_RPC_METHODS: &[&str] = &[
    "ports.kill",
    "ports.probePage",
    "terminal.ext.inspectProcess",
    "terminal.ext.artifactWrite",
    "terminal.ext.artifactRead",
    "terminal.ext.artifactReadChunk",
    "terminal.ext.artifactPreview",
    "terminal.ext.resolvePath",
    "terminal.ext.readKittyFile",
    "files.ext.formatText",
    "files.ext.prepareDroppedPaths",
    "files.ext.readLocalLogTail",
    "files.ext.copyDownload",
    "clipboard.saveImageAsTempFile",
    "clipboard.startImageUpload",
    "clipboard.appendImageUploadChunk",
    "clipboard.commitImageUpload",
    "clipboard.abortImageUpload",
];

#[derive(Debug, Clone)]
struct StagedClipboardUpload {
    chunks: Vec<String>,
    total_base64_chars: usize,
    expected_base64_len: Option<usize>,
    mime_type: Option<String>,
    created_at_ms: u64,
}

pub struct TerminalExtendedManager {
    profile_dir: PathBuf,
    artifacts_dir: PathBuf,
    clipboard_dir: PathBuf,
    staged_uploads: Mutex<HashMap<String, StagedClipboardUpload>>,
}

impl TerminalExtendedManager {
    pub fn new(profile_dir: &Path) -> Self {
        let profile = profile_dir.to_path_buf();
        let artifacts_dir = profile.join(ARTIFACTS_DIR_NAME);
        let clipboard_dir = profile.join(CLIPBOARD_IMAGES_DIR_NAME);
        Self {
            profile_dir: profile,
            artifacts_dir,
            clipboard_dir,
            staged_uploads: Mutex::new(HashMap::new()),
        }
    }

    pub fn profile_dir(&self) -> &Path {
        &self.profile_dir
    }

    pub fn artifacts_dir(&self) -> &Path {
        &self.artifacts_dir
    }

    pub fn clipboard_dir(&self) -> &Path {
        &self.clipboard_dir
    }

    /// Discovers listening PIDs for `port`, refuses dangerous PIDs (`<= 1` or current Harpia PID),
    /// and terminates the target process cleanly.
    pub async fn workspace_ports_kill(
        &self,
        port: u16,
        pid_opt: Option<u32>,
    ) -> Result<Value, String> {
        if port == 0 {
            return Err("invalid port: must be between 1 and 65535".to_owned());
        }

        let self_pid = std::process::id();
        if let Some(pid) = pid_opt
            && (pid <= 1 || pid == self_pid)
        {
            return Err(format!(
                "refusing to terminate protected or current Harpia PID {pid}"
            ));
        }

        let discovered = discover_listening_pids_for_port(port).await;

        let target_pids: Vec<u32> = if let Some(requested_pid) = pid_opt {
            if discovered.is_empty() || discovered.contains(&requested_pid) {
                vec![requested_pid]
            } else {
                let descendants: HashSet<u32> = process_inspect::descendant_pids(requested_pid)
                    .into_iter()
                    .collect();
                let matching_descendants: Vec<u32> = discovered
                    .iter()
                    .copied()
                    .filter(|p| descendants.contains(p))
                    .collect();
                if !matching_descendants.is_empty() {
                    matching_descendants
                } else {
                    return Err(format!(
                        "PID {requested_pid} does not own a listening socket on port {port}"
                    ));
                }
            }
        } else {
            discovered
        };

        let mut safe_pids = Vec::new();
        let mut refused_protected = false;
        for pid in target_pids {
            if pid <= 1 || pid == self_pid {
                refused_protected = true;
                continue;
            }
            if !safe_pids.contains(&pid) {
                safe_pids.push(pid);
            }
        }

        if safe_pids.is_empty() {
            if refused_protected {
                return Err(format!(
                    "refusing to terminate protected or current Harpia process on port {port}"
                ));
            }
            return Ok(json!({
                "ok": true,
                "killed": false,
                "port": port,
                "pids": []
            }));
        }

        let mut killed_pids = Vec::new();
        for pid in safe_pids {
            if terminate_single_pid(pid).await {
                killed_pids.push(pid);
            }
        }

        Ok(json!({
            "ok": true,
            "killed": !killed_pids.is_empty(),
            "port": port,
            "pids": killed_pids
        }))
    }

    /// Loopback-only HTTP GET probe against `http://127.0.0.1:<port><sanitized_path>` with a strict
    /// 3-second timeout and SSRF guard.
    pub async fn workspace_ports_probe_page(
        &self,
        port: u16,
        path_opt: Option<&str>,
    ) -> Result<Value, String> {
        self.workspace_ports_probe_page_with_host(port, None, path_opt)
            .await
    }

    /// Loopback-only probe validating an optional host parameter against loopback allowlist.
    pub async fn workspace_ports_probe_page_with_host(
        &self,
        port: u16,
        host_opt: Option<&str>,
        path_opt: Option<&str>,
    ) -> Result<Value, String> {
        if port == 0 {
            return Err("invalid port: must be between 1 and 65535".to_owned());
        }
        if let Some(host) = host_opt {
            validate_loopback_host(host)?;
        }
        let sanitized_path = sanitize_loopback_probe_path(path_opt)?;
        let target_url = format!("http://127.0.0.1:{port}{sanitized_path}");

        let redirect_policy = reqwest::redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() >= 3 {
                return attempt.stop();
            }
            let next_url = attempt.url();
            let scheme_ok = next_url.scheme() == "http";
            let host_ok = next_url.host_str().is_some_and(is_loopback_hostname);
            let port_ok = next_url.port_or_known_default() == Some(port);
            if scheme_ok && host_ok && port_ok {
                attempt.follow()
            } else {
                attempt.stop()
            }
        });

        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(3))
            .connect_timeout(Duration::from_secs(2))
            .no_proxy()
            .redirect(redirect_policy)
            .user_agent("HarpiaStudio-PortProbe/1.0")
            .build()
            .map_err(|e| format!("failed to build loopback HTTP client: {e}"))?;

        let response = match client.get(&target_url).send().await {
            Ok(resp) => resp,
            Err(_) => {
                return Ok(json!({
                    "reachable": false,
                    "statusCode": Value::Null,
                    "title": Value::Null,
                    "contentType": Value::Null,
                    "url": target_url
                }));
            }
        };

        let status_code = response.status().as_u16();
        let final_url = response.url().to_string();
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);

        let mut body_bytes = Vec::new();
        let mut resp = response;
        while body_bytes.len() < MAX_PROBE_BODY_BYTES {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    let remaining = MAX_PROBE_BODY_BYTES.saturating_sub(body_bytes.len());
                    let take = chunk.len().min(remaining);
                    body_bytes.extend_from_slice(&chunk[..take]);
                    if take < chunk.len() {
                        break;
                    }
                }
                Ok(None) | Err(_) => break,
            }
        }

        let body_text = String::from_utf8_lossy(&body_bytes);
        let title = extract_html_title(&body_text);

        Ok(json!({
            "reachable": true,
            "statusCode": status_code,
            "title": title,
            "contentType": content_type,
            "url": final_url
        }))
    }

    /// Inspects a terminal process and its descendant tree to detect active child command and
    /// running AI agent kind.
    pub fn terminal_inspect_process(
        &self,
        pty_id: &str,
        pid_opt: Option<u32>,
    ) -> Result<Value, String> {
        let Some(root_pid) = pid_opt.filter(|&p| p > 0) else {
            return Ok(json!({
                "ptyId": pty_id,
                "running": false,
                "pid": Value::Null,
                "command": Value::Null,
                "foregroundProcess": Value::Null,
                "hasChildProcesses": false,
                "agentId": Value::Null,
                "agentKind": "shell",
                "isRunningAgent": false
            }));
        };

        let snapshot = process_inspect::inspect_process(root_pid);
        let descendants = process_inspect::descendant_pids(root_pid);
        let alive = is_pid_alive_os(root_pid);

        if !alive && descendants.is_empty() && snapshot.process_name.is_none() {
            return Ok(json!({
                "ptyId": pty_id,
                "running": false,
                "pid": root_pid,
                "command": Value::Null,
                "foregroundProcess": Value::Null,
                "hasChildProcesses": false,
                "agentId": Value::Null,
                "agentKind": "shell",
                "isRunningAgent": false
            }));
        }

        let mut candidate_pids = Vec::new();
        if let Some(fg) = snapshot.fg_pgid.and_then(|v| u32::try_from(v).ok())
            && fg > 0
            && fg != root_pid
        {
            candidate_pids.push(fg);
        }
        for child in descendants.iter().rev() {
            if !candidate_pids.contains(child) {
                candidate_pids.push(*child);
            }
        }
        if !candidate_pids.contains(&root_pid) {
            candidate_pids.push(root_pid);
        }

        let mut detected_agent: Option<(&'static str, u32, String)> = None;
        let mut primary_command: Option<String> = None;
        let mut primary_pid = root_pid;

        for &cand_pid in &candidate_pids {
            let cmd = read_process_command_line(cand_pid)
                .or_else(|| process_inspect::inspect_process(cand_pid).process_name);
            if let Some(cmd_str) = cmd {
                if primary_command.is_none() {
                    primary_command = Some(cmd_str.clone());
                    primary_pid = cand_pid;
                }
                let kind = classify_agent_kind(&cmd_str);
                if kind != "shell" && detected_agent.is_none() {
                    detected_agent = Some((kind, cand_pid, cmd_str));
                    break;
                }
            }
        }

        let (agent_kind, effective_pid, effective_command) = match detected_agent {
            Some((kind, pid, cmd)) => (kind, pid, Some(cmd)),
            None => {
                let fallback_cmd = primary_command.or_else(|| snapshot.process_name.clone());
                let kind = fallback_cmd
                    .as_deref()
                    .map(classify_agent_kind)
                    .unwrap_or("shell");
                (kind, primary_pid, fallback_cmd)
            }
        };

        let is_running_agent = alive && agent_kind != "shell";
        let agent_id: Option<&str> = if is_running_agent {
            Some(agent_kind)
        } else {
            None
        };
        let foreground_process = snapshot.process_name.or_else(|| {
            effective_command
                .as_deref()
                .and_then(first_command_basename)
        });

        Ok(json!({
            "ptyId": pty_id,
            "running": alive,
            "pid": effective_pid,
            "command": effective_command,
            "foregroundProcess": foreground_process,
            "hasChildProcesses": !descendants.is_empty(),
            "agentId": agent_id,
            "agentKind": agent_kind,
            "isRunningAgent": is_running_agent
        }))
    }

    /// Writes or appends a terminal artifact safely under `<profile_dir>/terminal-artifacts/`.
    pub fn terminal_artifact_write(
        &self,
        artifact_id: Option<&str>,
        name: Option<&str>,
        content: &str,
        append: bool,
    ) -> Result<Value, String> {
        ensure_private_dir(&self.artifacts_dir)?;

        let chosen_name = match artifact_id.or(name) {
            Some(raw) if !raw.trim().is_empty() => sanitize_artifact_name(raw)?,
            _ => format!("artifact-{}.log", Uuid::new_v4()),
        };
        let dest_path = self.artifacts_dir.join(&chosen_name);
        verify_path_within_dir(&self.artifacts_dir, &dest_path)?;

        let bytes = content.as_bytes();
        if bytes.len() > MAX_TERMINAL_ARTIFACT_BYTES {
            return Err(format!(
                "terminal artifact exceeds {MAX_TERMINAL_ARTIFACT_BYTES} byte limit"
            ));
        }

        if append && dest_path.exists() {
            let meta = fs::symlink_metadata(&dest_path)
                .map_err(|e| format!("failed to stat artifact: {e}"))?;
            if meta.file_type().is_symlink() {
                return Err("refusing to write through symlink artifact".to_owned());
            }
            let new_size = meta.len().saturating_add(bytes.len() as u64);
            if new_size > MAX_TERMINAL_ARTIFACT_BYTES as u64 {
                return Err(format!(
                    "terminal artifact would exceed {MAX_TERMINAL_ARTIFACT_BYTES} byte limit"
                ));
            }
            let mut file = OpenOptions::new()
                .append(true)
                .open(&dest_path)
                .map_err(|e| format!("failed to open artifact for append: {e}"))?;
            file.write_all(bytes)
                .map_err(|e| format!("failed to append artifact: {e}"))?;
            file.flush()
                .map_err(|e| format!("failed to flush artifact: {e}"))?;
            return Ok(json!({
                "ok": true,
                "artifactId": chosen_name,
                "path": dest_path.to_string_lossy(),
                "sizeBytes": new_size
            }));
        }

        write_atomic_private(&dest_path, bytes)?;
        Ok(json!({
            "ok": true,
            "artifactId": chosen_name,
            "path": dest_path.to_string_lossy(),
            "sizeBytes": bytes.len()
        }))
    }

    /// Reads a terminal artifact stored in `<profile_dir>/terminal-artifacts/`.
    pub fn terminal_artifact_read(
        &self,
        artifact_ref: &str,
        max_bytes: Option<usize>,
    ) -> Result<Value, String> {
        let path = self.resolve_artifact_file(artifact_ref)?;
        let cap = max_bytes
            .unwrap_or(DEFAULT_ARTIFACT_READ_BYTES)
            .clamp(1, MAX_ARTIFACT_READ_BYTES);
        let meta = fs::metadata(&path).map_err(|e| format!("failed to stat artifact: {e}"))?;
        let total_size = meta.len();

        let mut file = File::open(&path).map_err(|e| format!("failed to open artifact: {e}"))?;
        let mut buf = vec![0u8; (total_size as usize).min(cap)];
        let read_len = read_exact_up_to(&mut file, &mut buf)?;
        buf.truncate(read_len);

        let truncated = (read_len as u64) < total_size;
        let content = String::from_utf8_lossy(&buf).into_owned();
        Ok(json!({
            "ok": true,
            "artifactId": path.file_name().and_then(|n| n.to_str()).unwrap_or(artifact_ref),
            "path": path.to_string_lossy(),
            "content": content,
            "sizeBytes": total_size,
            "truncated": truncated,
            "eof": !truncated
        }))
    }

    /// Reads a bounded byte chunk from a terminal artifact.
    pub fn terminal_artifact_read_chunk(
        &self,
        artifact_ref: &str,
        offset: u64,
        length: usize,
    ) -> Result<Value, String> {
        let path = self.resolve_artifact_file(artifact_ref)?;
        let meta = fs::metadata(&path).map_err(|e| format!("failed to stat artifact: {e}"))?;
        let total_size = meta.len();
        let clamped_len = length.clamp(1, MAX_ARTIFACT_CHUNK_BYTES);

        if offset >= total_size {
            return Ok(json!({
                "content": "",
                "offset": offset,
                "bytesRead": 0,
                "nextOffset": total_size,
                "sizeBytes": total_size,
                "eof": true,
                "truncated": false
            }));
        }

        let mut file = File::open(&path).map_err(|e| format!("failed to open artifact: {e}"))?;
        file.seek(SeekFrom::Start(offset))
            .map_err(|e| format!("failed to seek artifact: {e}"))?;
        let remaining = (total_size - offset) as usize;
        let mut buf = vec![0u8; remaining.min(clamped_len)];
        let read_len = read_exact_up_to(&mut file, &mut buf)?;
        buf.truncate(read_len);

        let next_offset = offset.saturating_add(read_len as u64);
        let eof = next_offset >= total_size;
        Ok(json!({
            "content": String::from_utf8_lossy(&buf),
            "offset": offset,
            "bytesRead": read_len,
            "nextOffset": next_offset,
            "sizeBytes": total_size,
            "eof": eof,
            "truncated": !eof
        }))
    }

    /// Reads a preview snippet from a terminal artifact.
    pub fn terminal_artifact_preview(
        &self,
        artifact_ref: &str,
        max_bytes: Option<usize>,
    ) -> Result<Value, String> {
        let path = self.resolve_artifact_file(artifact_ref)?;
        let meta = fs::metadata(&path).map_err(|e| format!("failed to stat artifact: {e}"))?;
        let total_size = meta.len();
        let cap = max_bytes
            .unwrap_or(DEFAULT_ARTIFACT_PREVIEW_BYTES)
            .clamp(1, MAX_ARTIFACT_CHUNK_BYTES);

        let mut file = File::open(&path).map_err(|e| format!("failed to open artifact: {e}"))?;
        let mut buf = vec![0u8; (total_size as usize).min(cap)];
        let read_len = read_exact_up_to(&mut file, &mut buf)?;
        buf.truncate(read_len);

        let is_binary = is_likely_binary(&buf);
        let truncated = (read_len as u64) < total_size;
        let content = if is_binary {
            String::new()
        } else {
            String::from_utf8_lossy(&buf).into_owned()
        };

        Ok(json!({
            "path": path.to_string_lossy(),
            "content": content,
            "isBinary": is_binary,
            "sizeBytes": total_size,
            "truncated": truncated,
            "eof": !truncated
        }))
    }

    /// Resolves a terminal-printed path (supporting `~`, relative paths against `cwd`, and
    /// canonicalization when the target exists).
    pub fn terminal_resolve_path(
        &self,
        raw_path: &str,
        cwd: Option<&str>,
    ) -> Result<Value, String> {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            return Err("path is required".to_owned());
        }
        if trimmed.contains('\0') {
            return Err("path must not contain null bytes".to_owned());
        }

        let expanded = expand_tilde_path(trimmed);
        let candidate = if expanded.is_absolute() {
            expanded
        } else if let Some(base) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
            expand_tilde_path(base).join(expanded)
        } else {
            self.profile_dir.join(expanded)
        };

        let normalized = lexical_normalize(&candidate);
        let (resolved, exists, is_dir, is_file, size_bytes) = match fs::metadata(&normalized) {
            Ok(meta) => {
                let canon = fs::canonicalize(&normalized).unwrap_or(normalized);
                (canon, true, meta.is_dir(), meta.is_file(), Some(meta.len()))
            }
            Err(_) => (normalized, false, false, false, None),
        };

        Ok(json!({
            "resolvedPath": resolved.to_string_lossy(),
            "exists": exists,
            "isDir": is_dir,
            "isFile": is_file,
            "sizeBytes": size_bytes
        }))
    }

    /// Reads a Kitty graphics/transfer file restricted to safe local scratch/artifact directories.
    pub fn terminal_read_kitty_file(
        &self,
        file_path: &str,
        max_bytes: Option<usize>,
    ) -> Result<Value, String> {
        let trimmed = file_path.trim();
        if trimmed.is_empty() || trimmed.contains('\0') {
            return Err("invalid kitty file path".to_owned());
        }

        let target = PathBuf::from(trimmed);
        let canonical =
            fs::canonicalize(&target).map_err(|e| format!("kitty file not found: {e}"))?;
        let meta =
            fs::metadata(&canonical).map_err(|e| format!("failed to stat kitty file: {e}"))?;
        if !meta.is_file() {
            return Err("kitty file path is not a regular file".to_owned());
        }

        let allowed_roots = [
            fs::canonicalize(&self.artifacts_dir).unwrap_or_else(|_| self.artifacts_dir.clone()),
            fs::canonicalize(&self.clipboard_dir).unwrap_or_else(|_| self.clipboard_dir.clone()),
            fs::canonicalize(std::env::temp_dir()).unwrap_or_else(|_| std::env::temp_dir()),
        ];
        if !allowed_roots.iter().any(|root| canonical.starts_with(root)) {
            return Err(
                "refusing to read kitty file outside terminal artifacts, clipboard, or temp dir"
                    .to_owned(),
            );
        }

        let cap = max_bytes
            .unwrap_or(4 * 1024 * 1024)
            .clamp(1, MAX_TERMINAL_ARTIFACT_BYTES);
        if meta.len() > cap as u64 {
            return Err(format!("kitty file exceeds {cap} byte limit"));
        }

        let bytes = fs::read(&canonical).map_err(|e| format!("failed to read kitty file: {e}"))?;
        let is_binary = is_likely_binary(&bytes);
        let content = if is_binary {
            String::new()
        } else {
            String::from_utf8_lossy(&bytes).into_owned()
        };
        let content_base64 = encode_base64(&bytes);

        Ok(json!({
            "ok": true,
            "path": canonical.to_string_lossy(),
            "content": content,
            "contentBase64": content_base64,
            "sizeBytes": bytes.len(),
            "isBinary": is_binary
        }))
    }

    /// Formats source text natively (JSON via `serde_json::to_string_pretty`) or via installed
    /// local formatters (`rustfmt`, `gofmt`, `prettier`) over stdin.
    pub async fn files_format_text(
        &self,
        file_path: &str,
        content: &str,
        language_opt: Option<&str>,
    ) -> Result<Value, String> {
        if content.len() > MAX_FORMAT_TEXT_BYTES {
            return Ok(json!({
                "formatted": false,
                "content": content,
                "formatter": Value::Null
            }));
        }

        let lang = detect_formatter_language(file_path, language_opt);
        match lang {
            FormatterLanguage::Json => match serde_json::from_str::<Value>(content) {
                Ok(parsed) => match serde_json::to_string_pretty(&parsed) {
                    Ok(mut pretty) => {
                        pretty.push('\n');
                        let changed = pretty != content;
                        Ok(json!({
                            "formatted": true,
                            "changed": changed,
                            "content": pretty,
                            "formatter": "serde_json"
                        }))
                    }
                    Err(_) => Ok(json!({
                        "formatted": false,
                        "content": content,
                        "formatter": Value::Null
                    })),
                },
                Err(_) => Ok(json!({
                    "formatted": false,
                    "content": content,
                    "formatter": Value::Null
                })),
            },
            FormatterLanguage::Rust => {
                if let Some(formatted) =
                    run_stdin_formatter("rustfmt", &["--edition", "2024"], content).await
                {
                    return Ok(json!({
                        "formatted": true,
                        "changed": formatted != content,
                        "content": formatted,
                        "formatter": "rustfmt"
                    }));
                }
                if let Some(formatted) = run_stdin_formatter("rustfmt", &[], content).await {
                    return Ok(json!({
                        "formatted": true,
                        "changed": formatted != content,
                        "content": formatted,
                        "formatter": "rustfmt"
                    }));
                }
                Ok(json!({
                    "formatted": false,
                    "content": content,
                    "formatter": Value::Null
                }))
            }
            FormatterLanguage::Go => {
                if let Some(formatted) = run_stdin_formatter("gofmt", &[], content).await {
                    return Ok(json!({
                        "formatted": true,
                        "changed": formatted != content,
                        "content": formatted,
                        "formatter": "gofmt"
                    }));
                }
                Ok(json!({
                    "formatted": false,
                    "content": content,
                    "formatter": Value::Null
                }))
            }
            FormatterLanguage::Prettier(fallback_filename) => {
                let safe_name = Path::new(file_path)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .filter(|n| !n.is_empty() && !n.contains('\0'))
                    .unwrap_or(fallback_filename);
                if let Some(formatted) =
                    run_stdin_formatter("prettier", &["--stdin-filepath", safe_name], content).await
                {
                    return Ok(json!({
                        "formatted": true,
                        "changed": formatted != content,
                        "content": formatted,
                        "formatter": "prettier"
                    }));
                }
                Ok(json!({
                    "formatted": false,
                    "content": content,
                    "formatter": Value::Null
                }))
            }
            FormatterLanguage::Unsupported => Ok(json!({
                "formatted": false,
                "content": content,
                "formatter": Value::Null
            })),
        }
    }

    /// Saves a base64-encoded clipboard image atomically (`0o600` on Unix) under
    /// `<profile_dir>/clipboard-images/` with a 25 MiB cap and magic-byte/MIME validation.
    pub fn clipboard_save_image_temp(
        &self,
        base64_input: &str,
        mime_type_opt: Option<&str>,
    ) -> Result<Value, String> {
        let (stripped_b64, data_url_mime) = strip_data_url_prefix(base64_input);
        let declared_mime = mime_type_opt
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or(data_url_mime);

        let max_b64_chars = (MAX_CLIPBOARD_IMAGE_BYTES / 3 + 2) * 4;
        if stripped_b64.len() > max_b64_chars {
            return Err(format!(
                "clipboard image exceeds {MAX_CLIPBOARD_IMAGE_BYTES} byte limit"
            ));
        }

        let bytes = decode_base64(stripped_b64)?;
        self.write_validated_clipboard_image(&bytes, declared_mime)
    }

    /// Starts a chunked clipboard image upload session.
    pub fn clipboard_start_image_upload(
        &self,
        expected_base64_len: Option<usize>,
        mime_type: Option<&str>,
    ) -> Result<Value, String> {
        let max_b64_chars = (MAX_CLIPBOARD_IMAGE_BYTES / 3 + 2) * 4;
        if let Some(expected) = expected_base64_len
            && expected > max_b64_chars
        {
            return Err(format!(
                "clipboard image exceeds {MAX_CLIPBOARD_IMAGE_BYTES} byte limit"
            ));
        }

        let mut guard = self
            .staged_uploads
            .lock()
            .map_err(|_| "clipboard upload state lock poisoned".to_owned())?;
        prune_staged_uploads(&mut guard);
        if guard.len() >= MAX_STAGED_CLIPBOARD_UPLOADS {
            return Err("too many concurrent clipboard image uploads".to_owned());
        }

        let upload_id = format!("clip-upload-{}", Uuid::new_v4());
        guard.insert(
            upload_id.clone(),
            StagedClipboardUpload {
                chunks: Vec::new(),
                total_base64_chars: 0,
                expected_base64_len,
                mime_type: mime_type
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned),
                created_at_ms: now_unix_ms(),
            },
        );
        Ok(json!({
            "ok": true,
            "uploadId": upload_id
        }))
    }

    /// Appends a base64 chunk to an active clipboard image upload session.
    pub fn clipboard_append_image_upload_chunk(
        &self,
        upload_id: &str,
        chunk_base64: &str,
    ) -> Result<Value, String> {
        let max_b64_chars = (MAX_CLIPBOARD_IMAGE_BYTES / 3 + 2) * 4;
        let mut guard = self
            .staged_uploads
            .lock()
            .map_err(|_| "clipboard upload state lock poisoned".to_owned())?;
        prune_staged_uploads(&mut guard);

        let Some(entry) = guard.get_mut(upload_id) else {
            return Err(format!("clipboard upload not found: {upload_id}"));
        };
        let next_total = entry.total_base64_chars.saturating_add(chunk_base64.len());
        if next_total > max_b64_chars {
            guard.remove(upload_id);
            return Err(format!(
                "clipboard image exceeds {MAX_CLIPBOARD_IMAGE_BYTES} byte limit"
            ));
        }
        entry.chunks.push(chunk_base64.to_owned());
        entry.total_base64_chars = next_total;

        Ok(json!({
            "ok": true,
            "uploadId": upload_id,
            "base64CharsReceived": next_total
        }))
    }

    /// Commits either an active chunked `uploadId` or an already-written `tempPath` inside
    /// `<profile_dir>/clipboard-images/`.
    pub fn clipboard_commit_image_upload(
        &self,
        temp_path_or_upload_id: &str,
    ) -> Result<Value, String> {
        let key = temp_path_or_upload_id.trim();
        if key.is_empty() {
            return Err("uploadId or tempPath is required".to_owned());
        }

        let staged = {
            let mut guard = self
                .staged_uploads
                .lock()
                .map_err(|_| "clipboard upload state lock poisoned".to_owned())?;
            prune_staged_uploads(&mut guard);
            guard.remove(key)
        };

        if let Some(entry) = staged {
            if let Some(expected) = entry.expected_base64_len
                && entry.total_base64_chars != expected
            {
                return Err(format!(
                    "clipboard upload length mismatch: expected {expected} base64 chars, received {}",
                    entry.total_base64_chars
                ));
            }
            let joined = entry.chunks.concat();
            return self.clipboard_save_image_temp(&joined, entry.mime_type.as_deref());
        }

        // Otherwise treat as a temp file path already under `<profile_dir>/clipboard-images/`.
        ensure_private_dir(&self.clipboard_dir)?;
        let candidate = PathBuf::from(key);
        let canonical = fs::canonicalize(&candidate)
            .map_err(|e| format!("clipboard temp file not found: {e}"))?;
        let canonical_dir = fs::canonicalize(&self.clipboard_dir)
            .map_err(|e| format!("failed to canonicalize clipboard dir: {e}"))?;
        if !canonical.starts_with(&canonical_dir) {
            return Err(
                "refusing to commit clipboard file outside clipboard-images dir".to_owned(),
            );
        }

        let meta = fs::metadata(&canonical)
            .map_err(|e| format!("failed to stat clipboard temp file: {e}"))?;
        if !meta.is_file() {
            return Err("clipboard temp path is not a regular file".to_owned());
        }
        if meta.len() > MAX_CLIPBOARD_IMAGE_BYTES as u64 {
            return Err(format!(
                "clipboard image exceeds {MAX_CLIPBOARD_IMAGE_BYTES} byte limit"
            ));
        }

        let bytes =
            fs::read(&canonical).map_err(|e| format!("failed to read clipboard temp file: {e}"))?;
        let (detected_mime, ext) = detect_and_validate_image_magic(&bytes, None)?;

        let final_path = if canonical
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.starts_with("tmp-") || n.ends_with(".tmp"))
        {
            let promoted = canonical_dir.join(format!("clip-{}.{ext}", Uuid::new_v4()));
            write_atomic_private(&promoted, &bytes)?;
            let _ = fs::remove_file(&canonical);
            promoted
        } else {
            enforce_file_mode_0600(&canonical)?;
            canonical
        };

        let digest_hex = sha256_hex(&bytes);
        Ok(json!({
            "ok": true,
            "filePath": final_path.to_string_lossy(),
            "path": final_path.to_string_lossy(),
            "mimeType": detected_mime,
            "sizeBytes": bytes.len(),
            "sha256": digest_hex
        }))
    }

    /// Aborts and drops an active chunked clipboard upload.
    pub fn clipboard_abort_image_upload(&self, upload_id: &str) -> Result<Value, String> {
        let mut guard = self
            .staged_uploads
            .lock()
            .map_err(|_| "clipboard upload state lock poisoned".to_owned())?;
        let removed = guard.remove(upload_id).is_some();
        Ok(json!({
            "ok": true,
            "aborted": removed
        }))
    }

    /// Validates and inspects dropped local filesystem paths (size, mime, isDir, name).
    pub fn fs_prepare_dropped_paths(&self, paths: &[String]) -> Result<Value, String> {
        if paths.len() > MAX_DROPPED_PATHS {
            return Err(format!(
                "too many dropped paths ({} > {MAX_DROPPED_PATHS})",
                paths.len()
            ));
        }

        let mut valid_paths = Vec::new();
        let mut items = Vec::new();
        let mut failures = Vec::new();

        for raw in paths {
            let trimmed = raw.trim();
            if trimmed.is_empty() || trimmed.contains('\0') {
                failures.push(json!({
                    "path": raw,
                    "reason": "unresolved-paths"
                }));
                continue;
            }
            let expanded = expand_tilde_path(trimmed);
            match fs::metadata(&expanded) {
                Ok(meta) => {
                    let resolved = fs::canonicalize(&expanded).unwrap_or(expanded);
                    let resolved_str = resolved.to_string_lossy().into_owned();
                    let name = resolved
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or(&resolved_str)
                        .to_owned();
                    let is_dir = meta.is_dir();
                    let size = if is_dir { 0 } else { meta.len() };
                    let mime = if is_dir {
                        "inode/directory".to_owned()
                    } else {
                        infer_mime_for_path(&resolved)
                    };
                    valid_paths.push(resolved_str.clone());
                    items.push(json!({
                        "path": resolved_str,
                        "name": name,
                        "size": size,
                        "isDir": is_dir,
                        "mime": mime
                    }));
                }
                Err(err) => {
                    let common_reason = match err.kind() {
                        std::io::ErrorKind::NotFound => "missing",
                        std::io::ErrorKind::PermissionDenied => "permission-denied",
                        _ => "copy-failed",
                    };
                    failures.push(json!({
                        "path": raw,
                        "reason": "temp-copy-failed",
                        "commonReason": common_reason
                    }));
                }
            }
        }

        Ok(json!({
            "paths": valid_paths,
            "items": items,
            "failures": failures
        }))
    }

    /// Safely reads the tail (or incremental offset slice) of a local log file under the Harpia
    /// profile, temp, or workspace directories while blocking sensitive credential paths.
    pub fn fs_read_local_log_tail(
        &self,
        file_path: &str,
        max_bytes: Option<usize>,
        from_byte_offset: Option<u64>,
    ) -> Result<Value, String> {
        let trimmed = file_path.trim();
        if trimmed.is_empty() || trimmed.contains('\0') {
            return Err("filePath is required".to_owned());
        }
        let expanded = expand_tilde_path(trimmed);
        let canonical =
            fs::canonicalize(&expanded).map_err(|e| format!("log file not found: {e}"))?;

        if is_sensitive_blocked_path(&canonical) {
            return Err("refusing to read sensitive path as a local log".to_owned());
        }

        let allowed_roots = self.allowed_log_roots();
        if !allowed_roots.iter().any(|root| canonical.starts_with(root)) {
            return Err("refusing to read log outside profile, workspace, or temp root".to_owned());
        }

        let meta = fs::metadata(&canonical).map_err(|e| format!("failed to stat log file: {e}"))?;
        if !meta.is_file() {
            return Err("log path is not a regular file".to_owned());
        }

        let file_size = meta.len();
        let cap = max_bytes
            .unwrap_or(DEFAULT_LOG_TAIL_BYTES)
            .clamp(1, MAX_LOG_TAIL_BYTES);
        let identity = compute_file_identity(&canonical, &meta);

        let (start_offset, reset) = match from_byte_offset {
            Some(off) if off > file_size => {
                // File rotated or truncated; reset to tail window.
                let tail_start = file_size.saturating_sub(cap as u64);
                (tail_start, true)
            }
            Some(off) => (off, false),
            None => (file_size.saturating_sub(cap as u64), false),
        };

        let remaining = file_size.saturating_sub(start_offset) as usize;
        let to_read = remaining.min(cap);

        let mut file =
            File::open(&canonical).map_err(|e| format!("failed to open log file: {e}"))?;
        file.seek(SeekFrom::Start(start_offset))
            .map_err(|e| format!("failed to seek log file: {e}"))?;
        let mut buf = vec![0u8; to_read];
        let read_len = read_exact_up_to(&mut file, &mut buf)?;
        buf.truncate(read_len);

        let next_byte_offset = start_offset.saturating_add(read_len as u64);
        let has_more = next_byte_offset < file_size;
        let truncated = start_offset > 0 || has_more;

        Ok(json!({
            "content": String::from_utf8_lossy(&buf),
            "contentBase64": encode_base64(&buf),
            "fileSize": file_size,
            "nextByteOffset": next_byte_offset,
            "fileIdentity": identity,
            "hasMore": has_more,
            "reset": reset,
            "truncated": truncated
        }))
    }

    /// Exports a local file or directory into `dest_dir` safely (preventing self-recursion,
    /// symlink loops, and clobbering existing files).
    pub fn fs_copy_download(&self, src_path: &str, dest_dir: &str) -> Result<Value, String> {
        let src_trimmed = src_path.trim();
        let dest_trimmed = dest_dir.trim();
        if src_trimmed.is_empty() || src_trimmed.contains('\0') {
            return Err("srcPath is required".to_owned());
        }
        if dest_trimmed.is_empty() || dest_trimmed.contains('\0') {
            return Err("destDir is required".to_owned());
        }

        let src_canon = fs::canonicalize(expand_tilde_path(src_trimmed))
            .map_err(|e| format!("source path not found: {e}"))?;
        if is_sensitive_blocked_path(&src_canon) {
            return Err("refusing to export sensitive path".to_owned());
        }

        let dest_root_path = expand_tilde_path(dest_trimmed);
        fs::create_dir_all(&dest_root_path)
            .map_err(|e| format!("failed to prepare destination directory: {e}"))?;
        let dest_canon = fs::canonicalize(&dest_root_path)
            .map_err(|e| format!("failed to resolve destination directory: {e}"))?;
        if !dest_canon.is_dir() {
            return Err("destDir must be a directory".to_owned());
        }

        let src_name = src_canon
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|n| !n.is_empty())
            .ok_or_else(|| "cannot determine source filename".to_owned())?;

        if src_canon.is_dir() && dest_canon.starts_with(&src_canon) {
            return Err("refusing to copy a directory into itself".to_owned());
        }

        let target_path = pick_non_clobbering_path(&dest_canon, src_name);
        let mut bytes_copied: u64 = 0;
        let mut files_copied: usize = 0;

        if src_canon.is_file() {
            bytes_copied = fs::copy(&src_canon, &target_path)
                .map_err(|e| format!("failed to copy file: {e}"))?;
            files_copied = 1;
        } else if src_canon.is_dir() {
            copy_dir_bounded(
                &src_canon,
                &target_path,
                0,
                &mut files_copied,
                &mut bytes_copied,
            )?;
        } else {
            return Err("source path must be a regular file or directory".to_owned());
        }

        Ok(json!({
            "ok": true,
            "destinationPath": target_path.to_string_lossy(),
            "bytesCopied": bytes_copied,
            "filesCopied": files_copied
        }))
    }

    fn resolve_artifact_file(&self, artifact_ref: &str) -> Result<PathBuf, String> {
        let trimmed = artifact_ref.trim();
        if trimmed.is_empty() || trimmed.contains('\0') {
            return Err("artifact path or id is required".to_owned());
        }
        ensure_private_dir(&self.artifacts_dir)?;
        let canon_dir = fs::canonicalize(&self.artifacts_dir)
            .map_err(|e| format!("failed to resolve artifacts directory: {e}"))?;

        let raw_path = PathBuf::from(trimmed);
        let candidate = if raw_path.is_absolute() {
            raw_path
        } else {
            let safe_name = sanitize_artifact_name(trimmed)?;
            canon_dir.join(safe_name)
        };

        let canon_file = fs::canonicalize(&candidate)
            .map_err(|e| format!("terminal artifact not found: {e}"))?;
        if !canon_file.starts_with(&canon_dir) {
            return Err("artifact path escapes terminal-artifacts directory".to_owned());
        }
        let meta =
            fs::metadata(&canon_file).map_err(|e| format!("failed to stat artifact: {e}"))?;
        if !meta.is_file() {
            return Err("artifact path is not a regular file".to_owned());
        }
        Ok(canon_file)
    }

    fn write_validated_clipboard_image(
        &self,
        bytes: &[u8],
        declared_mime: Option<&str>,
    ) -> Result<Value, String> {
        if bytes.is_empty() {
            return Err("clipboard image payload is empty".to_owned());
        }
        if bytes.len() > MAX_CLIPBOARD_IMAGE_BYTES {
            return Err(format!(
                "clipboard image exceeds {MAX_CLIPBOARD_IMAGE_BYTES} byte limit"
            ));
        }

        let (mime_type, ext) = detect_and_validate_image_magic(bytes, declared_mime)?;
        ensure_private_dir(&self.clipboard_dir)?;
        let file_name = format!("clip-{}.{ext}", Uuid::new_v4());
        let dest = self.clipboard_dir.join(file_name);
        write_atomic_private(&dest, bytes)?;

        let digest_hex = sha256_hex(bytes);
        Ok(json!({
            "ok": true,
            "filePath": dest.to_string_lossy(),
            "path": dest.to_string_lossy(),
            "mimeType": mime_type,
            "sizeBytes": bytes.len(),
            "sha256": digest_hex
        }))
    }

    fn allowed_log_roots(&self) -> Vec<PathBuf> {
        let mut roots = Vec::new();
        let mut push_root = |p: PathBuf| {
            let resolved = fs::canonicalize(&p).unwrap_or(p);
            if !roots.contains(&resolved) {
                roots.push(resolved);
            }
        };
        push_root(self.profile_dir.clone());
        push_root(std::env::temp_dir());
        if let Some(home) = dirs::home_dir() {
            push_root(home);
        }
        roots
    }
}

/// Dispatches RPC methods listed in [`TERMINAL_EXTENDED_RPC_METHODS`].
/// Returns `None` when `method` is not owned by this module.
pub async fn dispatch_terminal_extended_rpc(
    mgr: &TerminalExtendedManager,
    method: &str,
    params: Value,
) -> Option<Result<Value, String>> {
    match method {
        "ports.kill" => {
            let port = match parse_port_param(&params) {
                Ok(p) => p,
                Err(e) => return Some(Err(e)),
            };
            let pid_opt = params
                .get("pid")
                .and_then(|v| v.as_u64())
                .and_then(|v| u32::try_from(v).ok());
            Some(mgr.workspace_ports_kill(port, pid_opt).await)
        }
        "ports.probePage" => {
            let port = match parse_port_param(&params) {
                Ok(p) => p,
                Err(e) => return Some(Err(e)),
            };
            let host_opt = params.get("host").and_then(|v| v.as_str());
            let path_opt = params.get("path").and_then(|v| v.as_str());
            Some(
                mgr.workspace_ports_probe_page_with_host(port, host_opt, path_opt)
                    .await,
            )
        }
        "terminal.ext.inspectProcess" => {
            let pty_id = params
                .get("ptyId")
                .or_else(|| params.get("id"))
                .or_else(|| params.get("terminalId"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let pid_opt = params
                .get("pid")
                .and_then(|v| v.as_u64())
                .and_then(|v| u32::try_from(v).ok());
            Some(mgr.terminal_inspect_process(pty_id, pid_opt))
        }
        "terminal.ext.artifactWrite" => {
            let artifact_id = params
                .get("artifactId")
                .or_else(|| params.get("id"))
                .and_then(|v| v.as_str());
            let name = params
                .get("name")
                .or_else(|| params.get("fileName"))
                .and_then(|v| v.as_str());
            let content = params.get("content").and_then(|v| v.as_str()).unwrap_or("");
            let append = params
                .get("append")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            Some(mgr.terminal_artifact_write(artifact_id, name, content, append))
        }
        "terminal.ext.artifactRead" => {
            let artifact_ref = params
                .get("artifactId")
                .or_else(|| params.get("path"))
                .or_else(|| params.get("filePath"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let max_bytes = params
                .get("maxBytes")
                .and_then(|v| v.as_u64())
                .and_then(|v| usize::try_from(v).ok());
            Some(mgr.terminal_artifact_read(artifact_ref, max_bytes))
        }
        "terminal.ext.artifactReadChunk" => {
            let artifact_ref = params
                .get("artifactId")
                .or_else(|| params.get("path"))
                .or_else(|| params.get("filePath"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let offset = params.get("offset").and_then(|v| v.as_u64()).unwrap_or(0);
            let length = params
                .get("length")
                .or_else(|| params.get("maxBytes"))
                .and_then(|v| v.as_u64())
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(DEFAULT_ARTIFACT_PREVIEW_BYTES);
            Some(mgr.terminal_artifact_read_chunk(artifact_ref, offset, length))
        }
        "terminal.ext.artifactPreview" => {
            let artifact_ref = params
                .get("artifactId")
                .or_else(|| params.get("path"))
                .or_else(|| params.get("filePath"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let max_bytes = params
                .get("maxBytes")
                .and_then(|v| v.as_u64())
                .and_then(|v| usize::try_from(v).ok());
            Some(mgr.terminal_artifact_preview(artifact_ref, max_bytes))
        }
        "terminal.ext.resolvePath" => {
            let raw_path = params
                .get("path")
                .or_else(|| params.get("filePath"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let cwd = params.get("cwd").and_then(|v| v.as_str());
            Some(mgr.terminal_resolve_path(raw_path, cwd))
        }
        "terminal.ext.readKittyFile" => {
            let file_path = params
                .get("filePath")
                .or_else(|| params.get("path"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let max_bytes = params
                .get("maxBytes")
                .and_then(|v| v.as_u64())
                .and_then(|v| usize::try_from(v).ok());
            Some(mgr.terminal_read_kitty_file(file_path, max_bytes))
        }
        "files.ext.formatText" => {
            let file_path = params
                .get("filePath")
                .or_else(|| params.get("path"))
                .or_else(|| params.get("relativePath"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let content = params
                .get("content")
                .or_else(|| params.get("text"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let language = params
                .get("language")
                .or_else(|| params.get("languageId"))
                .and_then(|v| v.as_str());
            Some(mgr.files_format_text(file_path, content, language).await)
        }
        "files.ext.prepareDroppedPaths" => {
            let paths: Vec<String> = params
                .get("paths")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|item| item.as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default();
            Some(mgr.fs_prepare_dropped_paths(&paths))
        }
        "files.ext.readLocalLogTail" => {
            let file_path = params
                .get("filePath")
                .or_else(|| params.get("path"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let max_bytes = params
                .get("maxBytes")
                .and_then(|v| v.as_u64())
                .and_then(|v| usize::try_from(v).ok());
            let from_offset = params.get("fromByteOffset").and_then(|v| v.as_u64());
            Some(mgr.fs_read_local_log_tail(file_path, max_bytes, from_offset))
        }
        "files.ext.copyDownload" => {
            let src_path = params
                .get("srcPath")
                .or_else(|| params.get("sourcePath"))
                .or_else(|| params.get("filePath"))
                .or_else(|| params.get("dirPath"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let dest_dir = params
                .get("destDir")
                .or_else(|| params.get("destinationDir"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            Some(mgr.fs_copy_download(src_path, dest_dir))
        }
        "clipboard.saveImageAsTempFile" => {
            let base64 = params
                .get("contentBase64")
                .or_else(|| params.get("base64"))
                .or_else(|| params.get("dataUrl"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let mime_type = params.get("mimeType").and_then(|v| v.as_str());
            Some(mgr.clipboard_save_image_temp(base64, mime_type))
        }
        "clipboard.startImageUpload" => {
            let expected = params
                .get("expectedBase64Length")
                .and_then(|v| v.as_u64())
                .and_then(|v| usize::try_from(v).ok());
            let mime_type = params.get("mimeType").and_then(|v| v.as_str());
            Some(mgr.clipboard_start_image_upload(expected, mime_type))
        }
        "clipboard.appendImageUploadChunk" => {
            let upload_id = params
                .get("uploadId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let chunk = params
                .get("contentBase64")
                .or_else(|| params.get("base64"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            Some(mgr.clipboard_append_image_upload_chunk(upload_id, chunk))
        }
        "clipboard.commitImageUpload" => {
            let target = params
                .get("uploadId")
                .or_else(|| params.get("tempPath"))
                .or_else(|| params.get("filePath"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            Some(mgr.clipboard_commit_image_upload(target))
        }
        "clipboard.abortImageUpload" => {
            let upload_id = params
                .get("uploadId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            Some(mgr.clipboard_abort_image_upload(upload_id))
        }
        _ => None,
    }
}

fn parse_port_param(params: &Value) -> Result<u16, String> {
    let raw = params
        .get("port")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| "port parameter is required".to_owned())?;
    let port = u16::try_from(raw).map_err(|_| "port must be between 1 and 65535".to_owned())?;
    if port == 0 {
        return Err("port must be between 1 and 65535".to_owned());
    }
    Ok(port)
}

fn is_loopback_hostname(host: &str) -> bool {
    let bare = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    matches!(
        bare.as_str(),
        "127.0.0.1" | "localhost" | "::1" | "0.0.0.0" | "::"
    )
}

fn validate_loopback_host(host: &str) -> Result<(), String> {
    if is_loopback_hostname(host) {
        Ok(())
    } else {
        Err(format!(
            "refusing non-loopback probe host '{host}': only loopback hosts are permitted"
        ))
    }
}

fn sanitize_loopback_probe_path(path_opt: Option<&str>) -> Result<String, String> {
    let Some(raw) = path_opt else {
        return Ok("/".to_owned());
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok("/".to_owned());
    }
    if trimmed.contains("://")
        || trimmed.starts_with("//")
        || trimmed.contains('@')
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err("invalid probe path: must be a relative loopback path".to_owned());
    }
    if trimmed.starts_with('/') {
        Ok(trimmed.to_owned())
    } else {
        Ok(format!("/{trimmed}"))
    }
}

fn extract_html_title(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let start_tag = lower.find("<title")?;
    let after_open = lower.get(start_tag + 6..)?;
    let open_end_rel = after_open.find('>')?;
    let content_start = start_tag + 6 + open_end_rel + 1;
    let rest_lower = lower.get(content_start..)?;
    let close_rel = rest_lower.find("</title>")?;
    let raw_title = html.get(content_start..content_start + close_rel)?;
    let decoded = decode_basic_html_entities(raw_title);
    let collapsed: String = decoded.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = collapsed.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.chars().take(240).collect())
    }
}

fn decode_basic_html_entities(input: &str) -> String {
    input
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ")
}

async fn discover_listening_pids_for_port(port: u16) -> Vec<u32> {
    let mut pids = Vec::new();

    #[cfg(unix)]
    {
        let port_spec = format!("-tiTCP:{port}");
        if let Ok(output) = run_command_with_timeout(
            "lsof",
            &[&port_spec, "-sTCP:LISTEN"],
            Duration::from_secs(5),
        )
        .await
            && output.status.success()
        {
            for tok in String::from_utf8_lossy(&output.stdout).split_whitespace() {
                if let Ok(pid) = tok.parse::<u32>()
                    && !pids.contains(&pid)
                {
                    pids.push(pid);
                }
            }
        }

        if pids.is_empty()
            && let Ok(output) =
                run_command_with_timeout("ss", &["-ltnp"], Duration::from_secs(5)).await
            && output.status.success()
        {
            for pid in parse_ss_listening_pids(&String::from_utf8_lossy(&output.stdout), port) {
                if !pids.contains(&pid) {
                    pids.push(pid);
                }
            }
        }

        #[cfg(target_os = "linux")]
        if pids.is_empty() {
            for info in process_inspect::discover_listening_ports() {
                if info.port == port
                    && let Some(pid) = info.pid
                    && !pids.contains(&pid)
                {
                    pids.push(pid);
                }
            }
        }
    }

    #[cfg(windows)]
    {
        if let Ok(output) =
            run_command_with_timeout("netstat", &["-ano", "-p", "TCP"], Duration::from_secs(5))
                .await
            && output.status.success()
        {
            for pid in parse_netstat_listening_pids(&String::from_utf8_lossy(&output.stdout), port)
            {
                if !pids.contains(&pid) {
                    pids.push(pid);
                }
            }
        }
    }

    pids
}

#[cfg_attr(not(unix), allow(dead_code))]
fn parse_ss_listening_pids(stdout: &str, port: u16) -> Vec<u32> {
    let suffix = format!(":{port}");
    let mut out = Vec::new();
    for line in stdout.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        let Some(&local_addr) = cols.get(3) else {
            continue;
        };
        if !local_addr.ends_with(&suffix) {
            continue;
        }
        let mut cursor = line;
        while let Some(idx) = cursor.find("pid=") {
            let Some(after) = cursor.get(idx + 4..) else {
                break;
            };
            let digits: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(pid) = digits.parse::<u32>()
                && !out.contains(&pid)
            {
                out.push(pid);
            }
            cursor = after;
        }
    }
    out
}

#[cfg_attr(not(windows), allow(dead_code))]
fn parse_netstat_listening_pids(stdout: &str, port: u16) -> Vec<u32> {
    let suffix = format!(":{port}");
    let mut out = Vec::new();
    for line in stdout.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 5 {
            continue;
        }
        if !cols[0].eq_ignore_ascii_case("TCP") {
            continue;
        }
        if !cols[3].eq_ignore_ascii_case("LISTENING") {
            continue;
        }
        if !cols[1].ends_with(&suffix) {
            continue;
        }
        if let Ok(pid) = cols[4].parse::<u32>()
            && !out.contains(&pid)
        {
            out.push(pid);
        }
    }
    out
}

async fn terminate_single_pid(pid: u32) -> bool {
    if pid <= 1 || pid == std::process::id() {
        return false;
    }
    #[cfg(unix)]
    {
        let pid_str = pid.to_string();
        run_command_with_timeout(
            "kill",
            &["-s", "TERM", "--", &pid_str],
            Duration::from_secs(5),
        )
        .await
        .is_ok_and(|out| out.status.success())
    }
    #[cfg(windows)]
    {
        let pid_str = pid.to_string();
        run_command_with_timeout(
            "taskkill",
            &["/F", "/PID", &pid_str],
            Duration::from_secs(5),
        )
        .await
        .is_ok_and(|out| out.status.success())
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
        false
    }
}

async fn run_command_with_timeout(
    program: &str,
    args: &[&str],
    timeout: Duration,
) -> Result<std::process::Output, String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn {program}: {e}"))?;
    tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| format!("{program} timed out"))?
        .map_err(|e| format!("{program} failed: {e}"))
}

async fn run_stdin_formatter(program: &str, args: &[&str], input: &str) -> Option<String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().ok()?;
    if let Some(mut stdin) = child.stdin.take() {
        if stdin.write_all(input.as_bytes()).await.is_err() {
            return None;
        }
        let _ = stdin.shutdown().await;
    }

    let output = tokio::time::timeout(Duration::from_secs(10), child.wait_with_output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() {
        return None;
    }
    String::from_utf8(output.stdout).ok()
}

fn is_pid_alive_os(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(target_os = "linux")]
    {
        let Ok(raw) = fs::read_to_string(format!("/proc/{pid}/stat")) else {
            return false;
        };
        let Some(close_paren) = raw.rfind(')') else {
            return false;
        };
        let state = raw
            .get(close_paren + 1..)
            .and_then(|s| s.trim_start().chars().next());
        !matches!(state, Some('Z' | 'X' | 'x') | None)
    }
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        std::process::Command::new("kill")
            .args(["-0", "--", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let filter = format!("PID eq {pid}");
        std::process::Command::new("tasklist")
            .args(["/FI", &filter, "/NH"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .is_ok_and(|out| {
                out.status.success()
                    && String::from_utf8_lossy(&out.stdout).contains(&pid.to_string())
            })
    }
    #[cfg(not(any(unix, windows)))]
    {
        false
    }
}

fn read_process_command_line(pid: u32) -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        if let Ok(bytes) = fs::read(format!("/proc/{pid}/cmdline")) {
            let parts: Vec<String> = bytes
                .split(|&b| b == 0)
                .filter(|slice| !slice.is_empty())
                .map(|slice| String::from_utf8_lossy(slice).into_owned())
                .collect();
            if !parts.is_empty() {
                return Some(parts.join(" "));
            }
        }
        fs::read_to_string(format!("/proc/{pid}/comm"))
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
    }
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        let out = std::process::Command::new("ps")
            .args(["-o", "args=", "-p", &pid.to_string()])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let s = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        if s.is_empty() { None } else { Some(s) }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let filter = format!("PID eq {pid}");
        let out = std::process::Command::new("tasklist")
            .args(["/FI", &filter, "/FO", "CSV", "/NH"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let line = String::from_utf8_lossy(&out.stdout);
        let first_col = line
            .lines()
            .next()?
            .split(',')
            .next()?
            .trim()
            .trim_matches('"');
        if first_col.is_empty() || first_col.starts_with("INFO:") {
            None
        } else {
            Some(first_col.to_owned())
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
        None
    }
}

/// Classifies a process command line into a known AI agent kind or `"shell"`.
pub fn classify_agent_kind(command: &str) -> &'static str {
    let lower = command.to_ascii_lowercase();
    let tokens: Vec<&str> = lower.split_whitespace().collect();
    if tokens.is_empty() {
        return "shell";
    }

    for token in &tokens {
        let base = token
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(token)
            .trim_matches(['"', '\'']);
        let stem = base
            .strip_suffix(".exe")
            .or_else(|| base.strip_suffix(".cmd"))
            .or_else(|| base.strip_suffix(".mjs"))
            .or_else(|| base.strip_suffix(".js"))
            .unwrap_or(base);

        if stem == "claude" || stem == "claude-code" || token.contains("@anthropic-ai/claude-code")
        {
            return "claude";
        }
        if stem == "codex" || token.contains("@openai/codex") {
            return "codex";
        }
        if stem == "antigravity" || stem == "agy" || token.contains("antigravity") {
            return "antigravity";
        }
        if stem == "gemini" || token.contains("@google/gemini-cli") {
            return "gemini";
        }
        if stem == "opencode" || token.contains("opencode") {
            return "opencode";
        }
        if stem == "copilot" || stem == "github-copilot-cli" {
            return "copilot";
        }
        if stem == "cursor" || stem == "cursor-agent" {
            return "cursor";
        }
    }

    if lower.contains("gh copilot") {
        return "copilot";
    }

    "shell"
}

fn first_command_basename(command: &str) -> Option<String> {
    let first = command.split_whitespace().next()?;
    let base = first.rsplit(['/', '\\']).next().unwrap_or(first);
    let trimmed = base.trim_matches(['"', '\'']);
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FormatterLanguage {
    Json,
    Rust,
    Go,
    Prettier(&'static str),
    Unsupported,
}

fn detect_formatter_language(file_path: &str, language_opt: Option<&str>) -> FormatterLanguage {
    if let Some(lang) = language_opt
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase)
    {
        match lang.as_str() {
            "json" => return FormatterLanguage::Json,
            "rust" | "rs" => return FormatterLanguage::Rust,
            "go" | "golang" => return FormatterLanguage::Go,
            "typescript" | "ts" => return FormatterLanguage::Prettier("file.ts"),
            "typescriptreact" | "tsx" => return FormatterLanguage::Prettier("file.tsx"),
            "javascript" | "js" => return FormatterLanguage::Prettier("file.js"),
            "javascriptreact" | "jsx" => return FormatterLanguage::Prettier("file.jsx"),
            "css" => return FormatterLanguage::Prettier("file.css"),
            "scss" => return FormatterLanguage::Prettier("file.scss"),
            "html" => return FormatterLanguage::Prettier("file.html"),
            "markdown" | "md" => return FormatterLanguage::Prettier("file.md"),
            "yaml" | "yml" => return FormatterLanguage::Prettier("file.yaml"),
            "jsonc" => return FormatterLanguage::Prettier("file.jsonc"),
            _ => {}
        }
    }

    let ext = Path::new(file_path)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    match ext.as_deref() {
        Some("json") => FormatterLanguage::Json,
        Some("rs") => FormatterLanguage::Rust,
        Some("go") => FormatterLanguage::Go,
        Some("ts") => FormatterLanguage::Prettier("file.ts"),
        Some("tsx") => FormatterLanguage::Prettier("file.tsx"),
        Some("js" | "mjs" | "cjs") => FormatterLanguage::Prettier("file.js"),
        Some("jsx") => FormatterLanguage::Prettier("file.jsx"),
        Some("css") => FormatterLanguage::Prettier("file.css"),
        Some("scss") => FormatterLanguage::Prettier("file.scss"),
        Some("html" | "htm") => FormatterLanguage::Prettier("file.html"),
        Some("md" | "mdx") => FormatterLanguage::Prettier("file.md"),
        Some("yaml" | "yml") => FormatterLanguage::Prettier("file.yaml"),
        Some("jsonc") => FormatterLanguage::Prettier("file.jsonc"),
        _ => FormatterLanguage::Unsupported,
    }
}

fn sanitize_artifact_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
        || trimmed.contains("..")
    {
        return Err(format!("invalid terminal artifact name: '{raw}'"));
    }
    if trimmed.len() > 200 {
        return Err("terminal artifact name exceeds 200 bytes".to_owned());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        return Err(format!(
            "terminal artifact name contains disallowed characters: '{raw}'"
        ));
    }
    Ok(trimmed.to_owned())
}

fn verify_path_within_dir(dir: &Path, candidate: &Path) -> Result<(), String> {
    let canon_dir =
        fs::canonicalize(dir).map_err(|e| format!("failed to canonicalize directory: {e}"))?;
    let parent = candidate
        .parent()
        .ok_or_else(|| "candidate path has no parent directory".to_owned())?;
    let canon_parent = fs::canonicalize(parent)
        .map_err(|e| format!("failed to canonicalize parent directory: {e}"))?;
    if !canon_parent.starts_with(&canon_dir) {
        return Err("path escapes allowed storage directory".to_owned());
    }
    Ok(())
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| format!("failed to create directory: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn enforce_file_mode_0600(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("failed to set 0600 permissions: {e}"))?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

fn write_atomic_private(dest: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = dest
        .parent()
        .ok_or_else(|| "destination path has no parent".to_owned())?;
    ensure_private_dir(parent)?;
    let tmp_path = parent.join(format!(".tmp-{}", Uuid::new_v4()));

    let write_res = (|| -> Result<(), String> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts
            .open(&tmp_path)
            .map_err(|e| format!("failed to create temp file: {e}"))?;
        file.write_all(bytes)
            .map_err(|e| format!("failed to write temp file: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("failed to sync temp file: {e}"))?;
        drop(file);
        enforce_file_mode_0600(&tmp_path)?;
        fs::rename(&tmp_path, dest)
            .map_err(|e| format!("failed to commit file atomically: {e}"))?;
        Ok(())
    })();

    if write_res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_res
}

fn strip_data_url_prefix(input: &str) -> (&str, Option<&str>) {
    let trimmed = input.trim();
    if let Some(rest) = trimmed.strip_prefix("data:")
        && let Some((meta, payload)) = rest.split_once(',')
    {
        let mime = meta.split(';').next().filter(|s| !s.is_empty());
        return (payload.trim(), mime);
    }
    (trimmed, None)
}

fn detect_and_validate_image_magic(
    bytes: &[u8],
    declared_mime: Option<&str>,
) -> Result<(&'static str, &'static str), String> {
    let detected = if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        ("image/png", "png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        ("image/jpeg", "jpg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        ("image/gif", "gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        ("image/webp", "webp")
    } else if bytes.starts_with(b"BM") {
        ("image/bmp", "bmp")
    } else {
        return Err("unsupported or invalid image magic bytes".to_owned());
    };

    if let Some(declared) = declared_mime {
        let norm = declared.trim().to_ascii_lowercase();
        let compatible = match detected.0 {
            "image/png" => norm == "image/png",
            "image/jpeg" => norm == "image/jpeg" || norm == "image/jpg",
            "image/gif" => norm == "image/gif",
            "image/webp" => norm == "image/webp",
            "image/bmp" => norm == "image/bmp" || norm == "image/x-ms-bmp",
            _ => false,
        };
        if !compatible {
            return Err(format!(
                "declared MIME type '{declared}' does not match detected image format '{}'",
                detected.0
            ));
        }
    }

    Ok(detected)
}

fn expand_tilde_path(raw: &str) -> PathBuf {
    if raw == "~"
        && let Some(home) = dirs::home_dir()
    {
        return home;
    }
    if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\"))
        && let Some(home) = dirs::home_dir()
    {
        return home.join(rest);
    }
    PathBuf::from(raw)
}

fn lexical_normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(comp.as_os_str());
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn is_sensitive_blocked_path(path: &Path) -> bool {
    let lower = path
        .to_string_lossy()
        .replace('\\', "/")
        .to_ascii_lowercase();
    let blocked_segments = [
        "/.ssh/",
        "/.aws/",
        "/.gnupg/",
        "/.kube/",
        "/.config/gh/",
        "/.config/gcloud/",
        "/.docker/config.json",
        "/etc/shadow",
        "/etc/gshadow",
        "/proc/",
    ];
    if blocked_segments.iter().any(|seg| lower.contains(seg)) {
        return true;
    }
    if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
        let lower_name = name.to_ascii_lowercase();
        if matches!(
            lower_name.as_str(),
            "id_rsa" | "id_ed25519" | "id_ecdsa" | ".netrc" | ".npmrc" | ".pypirc"
        ) {
            return true;
        }
    }
    false
}

fn infer_mime_for_path(path: &Path) -> String {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    match ext.as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("bmp") => "image/bmp",
        Some("pdf") => "application/pdf",
        Some("json") => "application/json",
        Some("md" | "mdx" | "markdown") => "text/markdown",
        Some("txt" | "log") => "text/plain",
        Some("html" | "htm") => "text/html",
        Some("css") => "text/css",
        Some("js" | "mjs" | "cjs") => "text/javascript",
        Some("ts" | "tsx") => "text/typescript",
        Some("rs") => "text/x-rust",
        Some("py") => "text/x-python",
        Some("go") => "text/x-go",
        Some("yaml" | "yml") => "text/yaml",
        Some("toml") => "application/toml",
        Some("csv") => "text/csv",
        Some("zip") => "application/zip",
        Some("gz" | "tgz") => "application/gzip",
        _ => "application/octet-stream",
    }
    .to_owned()
}

fn is_likely_binary(bytes: &[u8]) -> bool {
    let sample = &bytes[..bytes.len().min(8192)];
    if sample.contains(&0) {
        return true;
    }
    let non_text = sample
        .iter()
        .filter(|&&b| b < 0x09 || (b > 0x0d && b < 0x20))
        .count();
    !sample.is_empty() && non_text * 10 > sample.len() * 3
}

fn read_exact_up_to(file: &mut File, buf: &mut [u8]) -> Result<usize, String> {
    let mut total = 0;
    while total < buf.len() {
        let n = file
            .read(&mut buf[total..])
            .map_err(|e| format!("read error: {e}"))?;
        if n == 0 {
            break;
        }
        total += n;
    }
    Ok(total)
}

fn compute_file_identity(path: &Path, meta: &fs::Metadata) -> String {
    let mut hasher = Sha256::new();
    hasher.update(path.to_string_lossy().as_bytes());
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        hasher.update(meta.dev().to_le_bytes());
        hasher.update(meta.ino().to_le_bytes());
    }
    #[cfg(not(unix))]
    {
        if let Ok(created) = meta.created()
            && let Ok(dur) = created.duration_since(UNIX_EPOCH)
        {
            hasher.update(dur.as_nanos().to_le_bytes());
        }
    }
    let digest = hasher.finalize();
    hex_encode(&digest[..16])
}

fn pick_non_clobbering_path(dest_dir: &Path, file_name: &str) -> PathBuf {
    let initial = dest_dir.join(file_name);
    if !initial.exists() {
        return initial;
    }
    let path_obj = Path::new(file_name);
    let stem = path_obj
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(file_name);
    let ext = path_obj.extension().and_then(|e| e.to_str());
    for i in 1..=9999 {
        let candidate_name = match ext {
            Some(e) if !e.is_empty() => format!("{stem} ({i}).{e}"),
            _ => format!("{stem} ({i})"),
        };
        let candidate = dest_dir.join(candidate_name);
        if !candidate.exists() {
            return candidate;
        }
    }
    dest_dir.join(format!("{file_name}-{}", Uuid::new_v4()))
}

fn copy_dir_bounded(
    src: &Path,
    dest: &Path,
    depth: usize,
    files_copied: &mut usize,
    bytes_copied: &mut u64,
) -> Result<(), String> {
    if depth > MAX_COPY_DOWNLOAD_DEPTH {
        return Err("directory nesting depth exceeded export limit".to_owned());
    }
    fs::create_dir_all(dest).map_err(|e| format!("failed to create destination subdir: {e}"))?;
    let entries = fs::read_dir(src).map_err(|e| format!("failed to read source dir: {e}"))?;
    for entry_res in entries {
        let entry = entry_res.map_err(|e| format!("failed to read dir entry: {e}"))?;
        let src_child = entry.path();
        let meta = fs::symlink_metadata(&src_child)
            .map_err(|e| format!("failed to stat source entry: {e}"))?;
        if meta.file_type().is_symlink() {
            continue;
        }
        let dest_child = dest.join(entry.file_name());
        if meta.is_dir() {
            copy_dir_bounded(
                &src_child,
                &dest_child,
                depth + 1,
                files_copied,
                bytes_copied,
            )?;
        } else if meta.is_file() {
            if *files_copied >= MAX_COPY_DOWNLOAD_FILES {
                return Err(format!(
                    "directory export exceeded {MAX_COPY_DOWNLOAD_FILES} file limit"
                ));
            }
            let copied = fs::copy(&src_child, &dest_child)
                .map_err(|e| format!("failed to copy file: {e}"))?;
            *files_copied += 1;
            *bytes_copied = bytes_copied.saturating_add(copied);
        }
    }
    Ok(())
}

fn prune_staged_uploads(map: &mut HashMap<String, StagedClipboardUpload>) {
    let now = now_unix_ms();
    map.retain(|_, v| now.saturating_sub(v.created_at_ms) <= STAGED_UPLOAD_TTL_MS);
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    hex_encode(&digest)
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0];
        let b1 = if chunk.len() > 1 { chunk[1] } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] } else { 0 };

        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(b2 & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let cleaned: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if cleaned.is_empty() {
        return Ok(Vec::new());
    }
    if !cleaned.len().is_multiple_of(4) {
        return Err("invalid base64 length".to_owned());
    }

    let mut out = Vec::with_capacity((cleaned.len() / 4) * 3);
    for (chunk_idx, chunk) in cleaned.as_chunks::<4>().0.iter().enumerate() {
        let is_last = (chunk_idx + 1) * 4 == cleaned.len();
        let v0 = decode_b64_char(chunk[0])?;
        let v1 = decode_b64_char(chunk[1])?;
        let p2 = chunk[2] == b'=';
        let p3 = chunk[3] == b'=';

        if (p2 || p3) && !is_last {
            return Err("invalid base64 padding in non-final block".to_owned());
        }
        if p2 && !p3 {
            return Err("invalid base64 padding".to_owned());
        }

        out.push((v0 << 2) | (v1 >> 4));
        if !p2 {
            let v2 = decode_b64_char(chunk[2])?;
            out.push(((v1 & 0x0f) << 4) | (v2 >> 2));
            if !p3 {
                let v3 = decode_b64_char(chunk[3])?;
                out.push(((v2 & 0x03) << 6) | v3);
            }
        }
    }
    Ok(out)
}

fn decode_b64_char(b: u8) -> Result<u8, String> {
    match b {
        b'A'..=b'Z' => Ok(b - b'A'),
        b'a'..=b'z' => Ok(b - b'a' + 26),
        b'0'..=b'9' => Ok(b - b'0' + 52),
        b'+' | b'-' => Ok(62),
        b'/' | b'_' => Ok(63),
        _ => Err("invalid base64 character".to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_profile(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("harpia-term-ext-{label}-{}", Uuid::new_v4()));
        let _ = fs::create_dir_all(&dir);
        dir
    }

    #[test]
    fn base64_roundtrip_and_invalid_rejected() {
        let samples: &[&[u8]] = &[b"", b"a", b"ab", b"abc", b"hello harpia studio!"];
        for sample in samples {
            let enc = encode_base64(sample);
            let dec = decode_base64(&enc);
            assert_eq!(dec, Ok(sample.to_vec()));
        }
        assert!(decode_base64("abc").is_err());
        assert!(decode_base64("ab!d").is_err());
    }

    #[test]
    fn agent_kind_classification_covers_all_agents() {
        assert_eq!(
            classify_agent_kind("/usr/local/bin/claude --resume"),
            "claude"
        );
        assert_eq!(
            classify_agent_kind("node /opt/node_modules/@openai/codex/bin/codex.js"),
            "codex"
        );
        assert_eq!(classify_agent_kind("agy --session 123"), "antigravity");
        assert_eq!(classify_agent_kind("gemini --model pro"), "gemini");
        assert_eq!(classify_agent_kind("opencode run"), "opencode");
        assert_eq!(classify_agent_kind("gh copilot suggest"), "copilot");
        assert_eq!(classify_agent_kind("cursor-agent --workspace ."), "cursor");
        assert_eq!(classify_agent_kind("/bin/zsh -l"), "shell");
    }

    #[test]
    fn loopback_ssrf_guards_reject_non_loopback_and_bad_paths() {
        assert!(validate_loopback_host("127.0.0.1").is_ok());
        assert!(validate_loopback_host("localhost").is_ok());
        assert!(validate_loopback_host("::1").is_ok());
        assert!(validate_loopback_host("169.254.169.254").is_err());
        assert!(validate_loopback_host("example.com").is_err());
        assert!(validate_loopback_host("10.0.0.1").is_err());

        assert_eq!(sanitize_loopback_probe_path(None), Ok("/".to_owned()));
        assert_eq!(
            sanitize_loopback_probe_path(Some("health?ok=1")),
            Ok("/health?ok=1".to_owned())
        );
        assert!(sanitize_loopback_probe_path(Some("//evil.com/x")).is_err());
        assert!(sanitize_loopback_probe_path(Some("http://169.254.169.254/")).is_err());
        assert!(sanitize_loopback_probe_path(Some("/foo@evil.com")).is_err());
    }

    #[test]
    fn html_title_extraction_decodes_entities() {
        let html = "<html><head><TITLE>  Harpia &amp; Studio  </TITLE></head><body></body></html>";
        assert_eq!(extract_html_title(html), Some("Harpia & Studio".to_owned()));
        assert_eq!(
            extract_html_title("<html><body>no title</body></html>"),
            None
        );
    }

    #[test]
    fn parses_ss_and_netstat_listening_pids() {
        let ss_out = "\
State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process
LISTEN 0      128    127.0.0.1:5173     0.0.0.0:*         users:((\"node\",pid=4242,fd=18))
LISTEN 0      128    [::]:3000          [::]:*            users:((\"vite\",pid=9001,fd=20))
";
        assert_eq!(parse_ss_listening_pids(ss_out, 5173), vec![4242]);
        assert_eq!(parse_ss_listening_pids(ss_out, 3000), vec![9001]);

        let netstat_out = "\
  TCP    127.0.0.1:8080         0.0.0.0:0              LISTENING       7777
  TCP    127.0.0.1:8080         127.0.0.1:55555        ESTABLISHED     8888
";
        assert_eq!(parse_netstat_listening_pids(netstat_out, 8080), vec![7777]);
    }

    #[tokio::test]
    async fn ports_kill_refuses_protected_and_self_pids() {
        let dir = temp_profile("ports-kill");
        let mgr = TerminalExtendedManager::new(&dir);

        assert!(mgr.workspace_ports_kill(0, None).await.is_err());
        assert!(mgr.workspace_ports_kill(3000, Some(1)).await.is_err());
        assert!(
            mgr.workspace_ports_kill(3000, Some(std::process::id()))
                .await
                .is_err()
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn ports_probe_page_reads_local_loopback_title() {
        let dir = temp_profile("probe");
        let mgr = TerminalExtendedManager::new(&dir);

        let Ok(listener) = tokio::net::TcpListener::bind("127.0.0.1:0").await else {
            let _ = fs::remove_dir_all(&dir);
            return;
        };
        let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
        assert!(port > 0);

        let server = tokio::spawn(async move {
            if let Ok((mut stream, _)) = listener.accept().await {
                let mut req_buf = [0u8; 512];
                let _ = tokio::io::AsyncReadExt::read(&mut stream, &mut req_buf).await;
                let body = "<!doctype html><html><head><title>Harpia Local App</title></head><body>ok</body></html>";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = tokio::io::AsyncWriteExt::write_all(&mut stream, resp.as_bytes()).await;
            }
        });

        let result = mgr.workspace_ports_probe_page(port, Some("/")).await;
        assert!(result.is_ok());
        if let Ok(val) = result {
            assert_eq!(val["reachable"], json!(true));
            assert_eq!(val["statusCode"], json!(200));
            assert_eq!(val["title"], json!("Harpia Local App"));
        }

        // SSRF check rejects external host
        assert!(
            mgr.workspace_ports_probe_page_with_host(port, Some("169.254.169.254"), Some("/"))
                .await
                .is_err()
        );

        let _ = server.await;
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn terminal_artifacts_write_read_chunk_preview_and_escape_denied() {
        let dir = temp_profile("artifacts");
        let mgr = TerminalExtendedManager::new(&dir);

        let write_res = mgr.terminal_artifact_write(Some("run-1.log"), None, "hello world", false);
        assert!(write_res.is_ok());

        let append_res = mgr.terminal_artifact_write(Some("run-1.log"), None, " 123", true);
        assert!(append_res.is_ok());

        let read_res = mgr.terminal_artifact_read("run-1.log", None);
        assert!(read_res.is_ok());
        if let Ok(v) = read_res {
            assert_eq!(v["content"], json!("hello world 123"));
            assert_eq!(v["eof"], json!(true));
        }

        let chunk_res = mgr.terminal_artifact_read_chunk("run-1.log", 6, 5);
        assert!(chunk_res.is_ok());
        if let Ok(v) = chunk_res {
            assert_eq!(v["content"], json!("world"));
            assert_eq!(v["nextOffset"], json!(11));
            assert_eq!(v["eof"], json!(false));
        }

        let preview_res = mgr.terminal_artifact_preview("run-1.log", Some(5));
        assert!(preview_res.is_ok());
        if let Ok(v) = preview_res {
            assert_eq!(v["content"], json!("hello"));
            assert_eq!(v["truncated"], json!(true));
            assert_eq!(v["isBinary"], json!(false));
        }

        // Path traversal must fail closed
        assert!(
            mgr.terminal_artifact_write(Some("../evil.txt"), None, "x", false)
                .is_err()
        );
        assert!(mgr.terminal_artifact_read("../evil.txt", None).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn files_format_text_formats_json_natively() {
        let dir = temp_profile("format");
        let mgr = TerminalExtendedManager::new(&dir);

        let res = mgr
            .files_format_text("config.json", "{\"b\":1,\"a\":2}", Some("json"))
            .await;
        assert!(res.is_ok());
        if let Ok(v) = res {
            assert_eq!(v["formatted"], json!(true));
            assert_eq!(v["formatter"], json!("serde_json"));
            assert_eq!(v["content"], json!("{\n  \"a\": 2,\n  \"b\": 1\n}\n"));
        }

        let bad = mgr
            .files_format_text("broken.json", "{not json", None)
            .await;
        assert!(bad.is_ok());
        if let Ok(v) = bad {
            assert_eq!(v["formatted"], json!(false));
            assert_eq!(v["content"], json!("{not json"));
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn clipboard_image_validation_permissions_and_chunked_commit() {
        let dir = temp_profile("clipboard");
        let mgr = TerminalExtendedManager::new(&dir);

        // Minimal PNG header + IHDR bytes
        let png_bytes: Vec<u8> = vec![
            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H',
            b'D', b'R',
        ];
        let png_b64 = encode_base64(&png_bytes);

        let saved = mgr.clipboard_save_image_temp(&png_b64, Some("image/png"));
        assert!(saved.is_ok());
        if let Ok(v) = saved {
            assert_eq!(v["ok"], json!(true));
            assert_eq!(v["mimeType"], json!("image/png"));
            if let Some(p) = v["filePath"].as_str() {
                assert!(Path::new(p).exists());
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    if let Ok(meta) = fs::metadata(p) {
                        assert_eq!(meta.permissions().mode() & 0o777, 0o600);
                    }
                }
                let committed = mgr.clipboard_commit_image_upload(p);
                assert!(committed.is_ok());
            }
        }

        // Invalid magic bytes rejected
        let text_b64 = encode_base64(b"not an image at all");
        assert!(
            mgr.clipboard_save_image_temp(&text_b64, Some("image/png"))
                .is_err()
        );

        // Mismatched MIME rejected
        assert!(
            mgr.clipboard_save_image_temp(&png_b64, Some("image/jpeg"))
                .is_err()
        );

        // Chunked upload flow
        let start = mgr.clipboard_start_image_upload(Some(png_b64.len()), Some("image/png"));
        assert!(start.is_ok());
        if let Ok(s) = start
            && let Some(upload_id) = s["uploadId"].as_str()
        {
            let mid = png_b64.len() / 2;
            assert!(
                mgr.clipboard_append_image_upload_chunk(upload_id, &png_b64[..mid])
                    .is_ok()
            );
            assert!(
                mgr.clipboard_append_image_upload_chunk(upload_id, &png_b64[mid..])
                    .is_ok()
            );
            let commit = mgr.clipboard_commit_image_upload(upload_id);
            assert!(commit.is_ok());
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn fs_dropped_paths_log_tail_and_copy_download() {
        let dir = temp_profile("fs-helpers");
        let mgr = TerminalExtendedManager::new(&dir);

        let log_file = dir.join("app.log");
        assert!(fs::write(&log_file, "line1\nline2\nline3\n").is_ok());

        let dropped = mgr.fs_prepare_dropped_paths(&[
            log_file.to_string_lossy().into_owned(),
            dir.join("missing.txt").to_string_lossy().into_owned(),
        ]);
        assert!(dropped.is_ok());
        if let Ok(v) = dropped {
            assert_eq!(v["paths"].as_array().map(Vec::len), Some(1));
            assert_eq!(v["failures"].as_array().map(Vec::len), Some(1));
        }

        let tail = mgr.fs_read_local_log_tail(&log_file.to_string_lossy(), Some(6), None);
        assert!(tail.is_ok());
        if let Ok(v) = tail {
            assert_eq!(v["content"], json!("line3\n"));
            assert_eq!(v["fileSize"], json!(18));
        }

        let export_dir = dir.join("exports");
        let copied =
            mgr.fs_copy_download(&log_file.to_string_lossy(), &export_dir.to_string_lossy());
        assert!(copied.is_ok());
        if let Ok(v) = copied {
            assert_eq!(v["ok"], json!(true));
            assert_eq!(v["filesCopied"], json!(1));
        }
        // Second export should not clobber first
        let copied2 =
            mgr.fs_copy_download(&log_file.to_string_lossy(), &export_dir.to_string_lossy());
        assert!(copied2.is_ok());
        if let Ok(v) = copied2
            && let Some(dest) = v["destinationPath"].as_str()
        {
            assert!(dest.contains("app (1).log"));
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn dispatch_routes_known_and_returns_none_for_unknown() {
        let dir = temp_profile("dispatch");
        let mgr = TerminalExtendedManager::new(&dir);

        assert!(
            dispatch_terminal_extended_rpc(&mgr, "unknown.method", json!({}))
                .await
                .is_none()
        );

        let resolved = dispatch_terminal_extended_rpc(
            &mgr,
            "terminal.ext.resolvePath",
            json!({ "path": ".", "cwd": dir.to_string_lossy() }),
        )
        .await;
        assert!(matches!(resolved, Some(Ok(_))));

        let inspect = dispatch_terminal_extended_rpc(
            &mgr,
            "terminal.ext.inspectProcess",
            json!({ "ptyId": "pty-1", "pid": std::process::id() }),
        )
        .await;
        assert!(matches!(inspect, Some(Ok(_))));

        let _ = fs::remove_dir_all(&dir);
    }
}
