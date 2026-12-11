use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

use harpia_protocol::{TelemetryDomain, TelemetrySource};
use serde::{Deserialize, Serialize};
use thiserror::Error;

const ALLOWED_EXTERNAL_EDITORS: &[&str] = &["code", "cursor", "zed", "subl"];
const LOCAL_GIT_TIMEOUT: Duration = Duration::from_secs(30);
const NETWORK_GIT_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Error)]
pub enum GitWorkflowError {
    #[error("invalid branch name '{0}'")]
    InvalidBranchName(String),
    #[error("unsupported external editor '{0}' (allowed: code, cursor, zed, subl)")]
    UnsupportedEditor(String),
    #[error("invalid path: {0}")]
    InvalidPath(String),
    #[error("git command failed: {0}")]
    GitFailed(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchInfo {
    pub name: String,
    pub is_current: bool,
    pub upstream: Option<String>,
    pub head_sha: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitRecipeResult {
    pub rendered_prompt: String,
    pub linked_issues: Vec<String>,
}

/// Validates a Git branch name strictly (prevents option injection and invalid refs).
pub fn validate_branch_name(name: &str) -> Result<String, GitWorkflowError> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.len() > 200
        || trimmed.starts_with('-')
        || trimmed.starts_with('+')
        || trimmed.starts_with('/')
        || trimmed.ends_with('/')
        || trimmed.ends_with('.')
        || trimmed.ends_with(".lock")
        || trimmed.contains("..")
        || trimmed.contains("@{")
        || trimmed.contains("//")
        || trimmed.chars().any(|c| {
            c.is_whitespace()
                || c.is_control()
                || matches!(c, '~' | '^' | ':' | '?' | '*' | '[' | '\\')
        })
    {
        return Err(GitWorkflowError::InvalidBranchName(name.to_owned()));
    }
    Ok(trimmed.to_owned())
}

fn git_subcommand<'a>(args: &[&'a str]) -> &'a str {
    args.iter()
        .copied()
        .find(|arg| !arg.starts_with('-'))
        .unwrap_or("unknown")
}

fn git_timeout_for_subcommand(subcommand: &str) -> Duration {
    match subcommand {
        "fetch" | "pull" | "push" | "clone" | "ls-remote" | "submodule" => NETWORK_GIT_TIMEOUT,
        _ => LOCAL_GIT_TIMEOUT,
    }
}

fn wait_output_with_timeout(
    mut cmd: Command,
    timeout: Duration,
    label: &str,
) -> Result<Output, GitWorkflowError> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(GitWorkflowError::Io)?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let stdout_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut reader) = stdout_pipe {
            let _ = reader.read_to_end(&mut buf);
        }
        buf
    });
    let stderr_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut reader) = stderr_pipe {
            let _ = reader.read_to_end(&mut buf);
        }
        buf
    });

    let started = Instant::now();
    let mut poll_ms: u64 = 2;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if started.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(GitWorkflowError::GitFailed(format!(
                        "{label} timed out after {}ms",
                        timeout.as_millis()
                    )));
                }
                let remaining = timeout.saturating_sub(started.elapsed());
                std::thread::sleep(Duration::from_millis(poll_ms).min(remaining));
                poll_ms = (poll_ms * 2).min(25);
            }
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(GitWorkflowError::Io(err));
            }
        }
    };

    let stdout = stdout_handle.join().unwrap_or_default();
    let stderr = stderr_handle.join().unwrap_or_default();
    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

fn run_git_c_with_timeout(
    repo_path: &Path,
    args: &[&str],
    timeout: Duration,
) -> Result<Output, GitWorkflowError> {
    let started_at = Instant::now();
    let subcommand = git_subcommand(args);
    let repo_label = repo_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| repo_path.to_string_lossy().into_owned());
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(repo_path)
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "protocol.ext.allow=never",
            "-c",
            "core.pager=cat",
            "-c",
            "core.editor=false",
        ])
        .args(args)
        .env_remove("GIT_EXTERNAL_DIFF")
        .env_remove("GIT_CONFIG_PARAMETERS")
        .env_remove("GIT_CONFIG_COUNT")
        .env_remove("GIT_EXEC_PATH")
        .env_remove("GIT_TEMPLATE_DIR")
        .env_remove("GIT_SSH_COMMAND")
        .env_remove("GIT_ASKPASS")
        .env_remove("SSH_ASKPASS")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .env("LC_ALL", "C")
        .env("LANGUAGE", "en");
    let result = wait_output_with_timeout(cmd, timeout, &format!("git {subcommand}"));
    let duration_ms = started_at.elapsed().as_secs_f64() * 1000.0;
    match result {
        Ok(out) => {
            // `git check-ignore`, `git ls-files --error-unmatch`, and `git config --bool`
            // use exit code 1 for normal negative probe results.
            let ok = out.status.success()
                || (matches!(subcommand, "check-ignore" | "ls-files" | "config")
                    && out.status.code() == Some(1));
            crate::telemetry::global_record_duration(
                TelemetrySource::Backend,
                TelemetryDomain::Git,
                format!("git.{subcommand}"),
                duration_ms,
                ok,
                if ok {
                    format!("git {subcommand} completed in {duration_ms:.2}ms")
                } else {
                    format!(
                        "git {subcommand} failed (exit {:?}) in {duration_ms:.2}ms",
                        out.status.code()
                    )
                },
                serde_json::json!({
                    "subcommand": subcommand,
                    "exitCode": out.status.code(),
                    "repo": repo_label,
                }),
            );
            Ok(out)
        }
        Err(err) => {
            crate::telemetry::global_record_duration(
                TelemetrySource::Backend,
                TelemetryDomain::Git,
                format!("git.{subcommand}"),
                duration_ms,
                false,
                format!("git {subcommand} failed: {err}"),
                serde_json::json!({
                    "subcommand": subcommand,
                    "repo": repo_label,
                }),
            );
            Err(err)
        }
    }
}

fn run_git_c(repo_path: &Path, args: &[&str]) -> Result<Output, GitWorkflowError> {
    let timeout = git_timeout_for_subcommand(git_subcommand(args));
    run_git_c_with_timeout(repo_path, args, timeout)
}

pub fn list_branches(repo_path: &Path) -> Result<Vec<GitBranchInfo>, GitWorkflowError> {
    let out = run_git_c(
        repo_path,
        &[
            "for-each-ref",
            "--format=%(HEAD)\t%(refname:short)\t%(upstream:short)\t%(objectname:short)",
            "refs/heads",
        ],
    )?;
    if !out.status.success() {
        return Err(GitWorkflowError::GitFailed(
            String::from_utf8_lossy(&out.stderr).trim().to_owned(),
        ));
    }
    let mut branches = Vec::new();
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        let parts: Vec<&str> = line.split('\t').collect();
        if parts.len() < 4 {
            continue;
        }
        let upstream = if parts[2].is_empty() {
            None
        } else {
            Some(parts[2].to_owned())
        };
        branches.push(GitBranchInfo {
            is_current: parts[0] == "*",
            name: parts[1].to_owned(),
            upstream,
            head_sha: parts[3].to_owned(),
        });
    }
    Ok(branches)
}

pub fn create_branch(
    repo_path: &Path,
    branch: &str,
    checkout: bool,
) -> Result<String, GitWorkflowError> {
    create_branch_at(repo_path, branch, checkout, None)
}

pub fn create_branch_at(
    repo_path: &Path,
    branch: &str,
    checkout: bool,
    start_point: Option<&str>,
) -> Result<String, GitWorkflowError> {
    let valid = validate_branch_name(branch)?;
    let valid_start = match start_point.map(str::trim).filter(|s| !s.is_empty()) {
        Some(sp) => Some(validate_remote_or_ref(sp)?),
        None => None,
    };
    let out = match (checkout, valid_start) {
        (true, Some(sp)) => run_git_c(repo_path, &["switch", "-c", &valid, sp])?,
        (true, None) => run_git_c(repo_path, &["switch", "-c", &valid])?,
        (false, Some(sp)) => run_git_c(repo_path, &["branch", "--", &valid, sp])?,
        (false, None) => run_git_c(repo_path, &["branch", "--", &valid])?,
    };
    if !out.status.success() {
        return Err(GitWorkflowError::GitFailed(
            String::from_utf8_lossy(&out.stderr).trim().to_owned(),
        ));
    }
    Ok(valid)
}

pub fn git_create_branch_at(
    repo_root: &Path,
    name: &str,
    start_point: Option<&str>,
) -> Result<String, GitWorkflowError> {
    create_branch_at(repo_root, name, true, start_point)
}

pub fn checkout_branch(repo_path: &Path, branch: &str) -> Result<String, GitWorkflowError> {
    let valid = validate_branch_name(branch)?;
    // Use `git switch` (never `git checkout <name>`) so a relative file path cannot silently discard edits.
    let out = run_git_c(repo_path, &["switch", &valid])?;
    if !out.status.success() {
        return Err(GitWorkflowError::GitFailed(
            String::from_utf8_lossy(&out.stderr).trim().to_owned(),
        ));
    }
    Ok(valid)
}

pub fn delete_branch(
    repo_path: &Path,
    branch: &str,
    force: bool,
) -> Result<String, GitWorkflowError> {
    let valid = validate_branch_name(branch)?;
    let flag = if force { "-D" } else { "-d" };
    let out = run_git_c(repo_path, &["branch", flag, "--", &valid])?;
    if !out.status.success() {
        return Err(GitWorkflowError::GitFailed(
            String::from_utf8_lossy(&out.stderr).trim().to_owned(),
        ));
    }
    Ok(valid)
}

/// Reads the first available PR template inside a workspace without escaping its root.
pub fn read_pr_template(workspace_root: &Path) -> Option<String> {
    let candidates = [
        ".github/pull_request_template.md",
        ".github/PULL_REQUEST_TEMPLATE.md",
        "docs/pull_request_template.md",
        "PULL_REQUEST_TEMPLATE.md",
    ];
    let canon_root = workspace_root.canonicalize().ok()?;
    for rel in candidates {
        let full = canon_root.join(rel);
        if let Ok(canon) = full.canonicalize()
            && canon.starts_with(&canon_root)
            && canon.is_file()
            && let Ok(content) = std::fs::read_to_string(&canon)
        {
            return Some(content);
        }
    }
    None
}

/// Renders an AI commit/PR prompt recipe with `{branch}`, `{files}`, `{diff}`, `{issue}` tokens
/// and extracts issue keys (`ABC-123`, `#456`).
pub fn render_commit_recipe(
    template: &str,
    branch: &str,
    files: &[String],
    diff_excerpt: &str,
) -> CommitRecipeResult {
    let linked_issues = extract_issue_refs(branch);
    let primary_issue = linked_issues
        .first()
        .cloned()
        .unwrap_or_else(|| "none".to_owned());
    let files_joined = files.join("\n");
    let capped_diff: String = diff_excerpt.chars().take(8000).collect();

    // Single-pass substitution prevents second-order expansion if branch/files contain `{diff}`
    let mut rendered = String::with_capacity(template.len() + files_joined.len());
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        rendered.push_str(&rest[..open]);
        let after_open = &rest[open..];
        if let Some(tail) = after_open.strip_prefix("{branch}") {
            rendered.push_str(branch);
            rest = tail;
        } else if let Some(tail) = after_open.strip_prefix("{issue}") {
            rendered.push_str(&primary_issue);
            rest = tail;
        } else if let Some(tail) = after_open.strip_prefix("{files}") {
            rendered.push_str(&files_joined);
            rest = tail;
        } else if let Some(tail) = after_open.strip_prefix("{diff}") {
            rendered.push_str(&capped_diff);
            rest = tail;
        } else {
            rendered.push('{');
            rest = &after_open[1..];
        }
    }
    rendered.push_str(rest);

    CommitRecipeResult {
        rendered_prompt: rendered,
        linked_issues,
    }
}

pub fn extract_issue_refs(text: &str) -> Vec<String> {
    let mut found = Vec::new();
    for raw in text.split(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '#')) {
        if let Some(num) = raw.strip_prefix('#')
            && !num.is_empty()
            && num.bytes().all(|b| b.is_ascii_digit())
        {
            let tag = format!("#{num}");
            if !found.contains(&tag) {
                found.push(tag);
            }
            continue;
        }
        let segs: Vec<&str> = raw.split('-').collect();
        for pair in segs.windows(2) {
            let prefix = pair[0];
            let num = pair[1];
            if (2..=10).contains(&prefix.len())
                && prefix.bytes().all(|b| b.is_ascii_alphabetic())
                && !num.is_empty()
                && num.bytes().all(|b| b.is_ascii_digit())
            {
                let upper = format!("{}-{num}", prefix.to_ascii_uppercase());
                if !found.contains(&upper) {
                    found.push(upper);
                }
            }
        }
    }
    found
}

/// Validates external editor launch spec against an explicit allowlist and workspace containment.
pub fn build_external_editor_argv(
    editor: &str,
    workspace_root: &Path,
    rel_file: &str,
    line: Option<u32>,
) -> Result<(String, Vec<String>), GitWorkflowError> {
    let norm = editor.trim().to_ascii_lowercase();
    if !ALLOWED_EXTERNAL_EDITORS.contains(&norm.as_str()) {
        return Err(GitWorkflowError::UnsupportedEditor(editor.to_owned()));
    }
    let canon_root = workspace_root
        .canonicalize()
        .map_err(|e| GitWorkflowError::InvalidPath(e.to_string()))?;
    let target = canon_root
        .join(rel_file)
        .canonicalize()
        .map_err(|e| GitWorkflowError::InvalidPath(e.to_string()))?;
    if !target.starts_with(&canon_root) {
        return Err(GitWorkflowError::InvalidPath(
            "target path escapes workspace root".to_owned(),
        ));
    }
    if !target.is_file() {
        return Err(GitWorkflowError::InvalidPath(
            "target path must be a regular file".to_owned(),
        ));
    }
    if target
        .strip_prefix(&canon_root)
        .ok()
        .is_some_and(|rel| rel.components().any(|c| c.as_os_str() == ".git"))
    {
        return Err(GitWorkflowError::InvalidPath(
            "refusing to open internal .git metadata in external editor".to_owned(),
        ));
    }
    let target_str = target.to_string_lossy().into_owned();
    let args = match (norm.as_str(), line) {
        ("code" | "cursor", Some(l)) => vec!["--goto".to_owned(), format!("{target_str}:{l}")],
        ("zed" | "subl", Some(l)) => vec![format!("{target_str}:{l}")],
        _ => vec!["--".to_owned(), target_str],
    };
    Ok((norm, args))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpstreamStatus {
    pub ahead: u32,
    pub behind: u32,
    pub upstream: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleEntry {
    pub commit: String,
    pub path: String,
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredTerminalConfig {
    pub source: String,
    pub path: String,
    pub exists: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBlameLine {
    pub line: u32,
    pub original_line: u32,
    pub commit_hash: String,
    pub short_hash: String,
    pub author: String,
    pub author_mail: String,
    pub author_time: i64,
    pub summary: String,
    pub uncommitted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCompareSummary {
    pub base_ref: String,
    pub head_ref: String,
    pub base_oid: String,
    pub head_oid: String,
    pub merge_base_oid: Option<String>,
    pub commit_count: u32,
    pub files_changed: u32,
    pub additions: u64,
    pub deletions: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCompareEntry {
    pub status: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    pub additions: u64,
    pub deletions: u64,
    pub binary: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCompareResult {
    pub summary: GitCompareSummary,
    pub entries: Vec<GitCompareEntry>,
}

fn run_git(worktree_path: &Path, args: &[&str]) -> Result<String, GitWorkflowError> {
    let output = run_git_c(worktree_path, args)?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        return Err(GitWorkflowError::GitFailed(if stderr.is_empty() {
            format!("git exited with {}", output.status)
        } else {
            stderr
        }));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn validate_remote_or_ref(name: &str) -> Result<&str, GitWorkflowError> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.starts_with('+')
        || trimmed.contains(':')
        || trimmed.contains("..")
        || trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(GitWorkflowError::InvalidBranchName(name.to_owned()));
    }
    Ok(trimmed)
}

fn validate_relative_path(rel_path: &str) -> Result<&str, GitWorkflowError> {
    let trimmed = rel_path.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.starts_with('/')
        || trimmed.contains("..")
        || trimmed.contains('\\')
        || trimmed.chars().any(char::is_control)
        || Path::new(trimmed).is_absolute()
        || Path::new(trimmed)
            .components()
            .any(|c| c.as_os_str() == ".git")
    {
        return Err(GitWorkflowError::InvalidPath(rel_path.to_owned()));
    }
    Ok(trimmed)
}

fn remove_untracked_within_root(
    worktree_path: &Path,
    rel_path: &str,
) -> Result<(), GitWorkflowError> {
    let canon_root = worktree_path
        .canonicalize()
        .map_err(|e| GitWorkflowError::InvalidPath(e.to_string()))?;
    let mut parts: Vec<&std::ffi::OsStr> = Vec::new();
    for comp in Path::new(rel_path).components() {
        match comp {
            std::path::Component::Normal(seg) => {
                if seg == ".git" {
                    return Err(GitWorkflowError::InvalidPath(
                        "refusing to remove .git metadata".to_owned(),
                    ));
                }
                parts.push(seg);
            }
            std::path::Component::CurDir => {}
            _ => return Err(GitWorkflowError::InvalidPath(rel_path.to_owned())),
        }
    }
    if parts.is_empty() {
        return Err(GitWorkflowError::InvalidPath(rel_path.to_owned()));
    }

    let mut current = canon_root.clone();
    for seg in &parts[..parts.len() - 1] {
        current.push(seg);
        let meta = std::fs::symlink_metadata(&current)
            .map_err(|e| GitWorkflowError::InvalidPath(e.to_string()))?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(GitWorkflowError::InvalidPath(
                "refusing to traverse symlinked parent during discard".to_owned(),
            ));
        }
    }

    let parent_canon =
        crate::fs_guard::resolve_authorized_path(std::slice::from_ref(&canon_root), &current)
            .map_err(|e| GitWorkflowError::InvalidPath(e.to_string()))?;
    let target = parent_canon.join(parts[parts.len() - 1]);
    let meta = std::fs::symlink_metadata(&target)
        .map_err(|e| GitWorkflowError::InvalidPath(e.to_string()))?;

    if meta.file_type().is_symlink() {
        // Unlink only the symlink inside the workspace without touching its external target.
        std::fs::remove_file(&target)?;
    } else if meta.is_file() {
        let verified =
            crate::fs_guard::resolve_authorized_path(std::slice::from_ref(&canon_root), &target)
                .map_err(|e| GitWorkflowError::InvalidPath(e.to_string()))?;
        std::fs::remove_file(verified)?;
    } else if meta.is_dir() {
        let verified =
            crate::fs_guard::resolve_authorized_path(std::slice::from_ref(&canon_root), &target)
                .map_err(|e| GitWorkflowError::InvalidPath(e.to_string()))?;
        std::fs::remove_dir_all(verified)?;
    } else {
        return Err(GitWorkflowError::InvalidPath(rel_path.to_owned()));
    }
    Ok(())
}

pub fn git_fetch(worktree_path: &Path, remote: Option<&str>) -> Result<String, GitWorkflowError> {
    let mut args = vec!["fetch", "--prune"];
    if let Some(r) = remote {
        args.push(validate_remote_or_ref(r)?);
    }
    run_git(worktree_path, &args)
}

pub fn git_pull(worktree_path: &Path, rebase: bool) -> Result<String, GitWorkflowError> {
    if rebase {
        run_git(worktree_path, &["pull", "--rebase", "--autostash"])
    } else {
        run_git(worktree_path, &["pull", "--ff-only"])
    }
}

pub fn git_push(
    worktree_path: &Path,
    remote: Option<&str>,
    branch: Option<&str>,
    set_upstream: bool,
) -> Result<String, GitWorkflowError> {
    git_push_with_options(worktree_path, remote, branch, set_upstream, false)
}

pub fn git_push_with_options(
    worktree_path: &Path,
    remote: Option<&str>,
    branch: Option<&str>,
    set_upstream: bool,
    force_with_lease: bool,
) -> Result<String, GitWorkflowError> {
    let mut args: Vec<String> = vec!["push".to_owned()];
    if set_upstream {
        args.push("-u".to_owned());
    }
    if force_with_lease {
        args.push("--force-with-lease".to_owned());
    }
    let clean_remote = remote.map(str::trim).filter(|s| !s.is_empty());
    let clean_branch = branch.map(str::trim).filter(|s| !s.is_empty());

    if let Some(r) = clean_remote {
        args.push(validate_remote_or_ref(r)?.to_owned());
    } else if clean_branch.is_some() {
        args.push("origin".to_owned());
    }
    if let Some(b) = clean_branch {
        args.push(validate_branch_name(b)?);
    }
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    run_git(worktree_path, &arg_refs)
}

pub fn git_discard_path(worktree_path: &Path, rel_path: &str) -> Result<(), GitWorkflowError> {
    let trimmed = validate_relative_path(rel_path)?;
    let is_tracked = run_git_c(
        worktree_path,
        &["ls-files", "--error-unmatch", "--", trimmed],
    )?
    .status
    .success();
    if !is_tracked {
        return remove_untracked_within_root(worktree_path, trimmed);
    }

    let head_spec = format!("HEAD:{trimmed}");
    let in_head = run_git_c(worktree_path, &["cat-file", "-e", &head_spec])?
        .status
        .success();
    if in_head {
        let _ = run_git(worktree_path, &["checkout", "--", trimmed])?;
        return Ok(());
    }

    // Staged-added only (or unborn HEAD): remove from index and safely delete working tree copy.
    let _ = run_git(
        worktree_path,
        &["rm", "-r", "--cached", "-f", "--", trimmed],
    )?;
    if std::fs::symlink_metadata(worktree_path.join(trimmed)).is_ok() {
        remove_untracked_within_root(worktree_path, trimmed)?;
    }
    Ok(())
}

pub fn git_rebase_auto_stash(worktree_path: &Path) -> Result<bool, GitWorkflowError> {
    let out = run_git_c(worktree_path, &["config", "--bool", "rebase.autoStash"])?;
    match out.status.code() {
        Some(0) => Ok(String::from_utf8_lossy(&out.stdout)
            .trim()
            .eq_ignore_ascii_case("true")),
        Some(1) => Ok(false),
        _ => {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_owned();
            Err(GitWorkflowError::GitFailed(if stderr.is_empty() {
                format!("git config failed with {}", out.status)
            } else {
                stderr
            }))
        }
    }
}

pub fn git_rebase(
    worktree_path: &Path,
    action: &str,
    onto_ref: Option<&str>,
) -> Result<String, GitWorkflowError> {
    match action.trim() {
        "start" => {
            let target = onto_ref.ok_or_else(|| {
                GitWorkflowError::InvalidBranchName("missing ontoRef for rebase start".to_owned())
            })?;
            let valid = validate_remote_or_ref(target)?;
            run_git(worktree_path, &["rebase", "--autostash", valid])
        }
        "continue" => run_git(worktree_path, &["rebase", "--continue"]),
        "abort" => run_git(worktree_path, &["rebase", "--abort"]),
        other => Err(GitWorkflowError::InvalidBranchName(format!(
            "unsupported rebase action '{other}'"
        ))),
    }
}

pub fn git_branch_rename(
    worktree_path: &Path,
    old_name: &str,
    new_name: &str,
) -> Result<(), GitWorkflowError> {
    validate_branch_name(old_name)?;
    validate_branch_name(new_name)?;
    let _ = run_git(worktree_path, &["branch", "-m", "--", old_name, new_name])?;
    Ok(())
}

pub fn git_upstream_status(worktree_path: &Path) -> Result<UpstreamStatus, GitWorkflowError> {
    let upstream = run_git(
        worktree_path,
        &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
    )
    .ok()
    .map(|s| s.trim().to_owned())
    .filter(|s| !s.is_empty());

    let Some(up) = upstream else {
        return Ok(UpstreamStatus {
            ahead: 0,
            behind: 0,
            upstream: None,
        });
    };
    let counts = run_git(
        worktree_path,
        &[
            "rev-list",
            "--left-right",
            "--count",
            &format!("HEAD...{up}"),
        ],
    )?;
    let mut parts = counts.split_whitespace();
    let ahead = parts
        .next()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0);
    let behind = parts
        .next()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(0);
    Ok(UpstreamStatus {
        ahead,
        behind,
        upstream: Some(up),
    })
}

pub fn git_submodules(worktree_path: &Path) -> Result<Vec<SubmoduleEntry>, GitWorkflowError> {
    let raw = run_git(worktree_path, &["submodule", "status"])?;
    let mut out = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let status = match line.chars().next() {
            Some('-') => "uninitialized",
            Some('+') => "modified",
            Some('U') => "conflict",
            _ => "clean",
        };
        let clean_line = trimmed.trim_start_matches(['-', '+', 'U']);
        let mut parts = clean_line.split_whitespace();
        let Some(commit) = parts.next() else { continue };
        let Some(path) = parts.next() else { continue };
        out.push(SubmoduleEntry {
            commit: commit.to_owned(),
            path: path.to_owned(),
            status: status.to_owned(),
        });
    }
    Ok(out)
}

pub fn git_check_ignored(
    worktree_path: &Path,
    paths: &[String],
) -> Result<Vec<String>, GitWorkflowError> {
    let mut ignored = Vec::new();
    for p in paths {
        let trimmed = p.trim();
        if trimmed.is_empty() || trimmed.starts_with('-') {
            continue;
        }
        if run_git(worktree_path, &["check-ignore", "--", trimmed]).is_ok() {
            ignored.push(trimmed.to_owned());
        }
    }
    Ok(ignored)
}

pub fn git_commit_diff(worktree_path: &Path, commit_sha: &str) -> Result<String, GitWorkflowError> {
    let valid = validate_remote_or_ref(commit_sha)?;
    run_git(worktree_path, &["show", "--stat", "--patch", valid])
}

pub fn parse_blame_line_porcelain(output: &str) -> Vec<GitBlameLine> {
    let mut lines = Vec::new();
    let mut commit_hash = String::new();
    let mut original_line: u32 = 0;
    let mut final_line: u32 = 0;
    let mut author = String::new();
    let mut author_mail = String::new();
    let mut author_time: i64 = 0;
    let mut summary = String::new();
    let mut in_entry = false;

    for raw in output.lines() {
        if raw.starts_with('\t') {
            if in_entry {
                let uncommitted = !commit_hash.is_empty() && commit_hash.bytes().all(|b| b == b'0');
                let short_hash: String = commit_hash.chars().take(8).collect();
                lines.push(GitBlameLine {
                    line: final_line,
                    original_line,
                    commit_hash: std::mem::take(&mut commit_hash),
                    short_hash,
                    author: std::mem::take(&mut author),
                    author_mail: std::mem::take(&mut author_mail),
                    author_time,
                    summary: std::mem::take(&mut summary),
                    uncommitted,
                });
                original_line = 0;
                final_line = 0;
                author_time = 0;
                in_entry = false;
            }
            continue;
        }

        if !in_entry {
            let mut parts = raw.split_whitespace();
            let Some(sha) = parts.next() else { continue };
            let Some(orig) = parts.next().and_then(|s| s.parse::<u32>().ok()) else {
                continue;
            };
            let Some(fin) = parts.next().and_then(|s| s.parse::<u32>().ok()) else {
                continue;
            };
            commit_hash = sha.to_owned();
            original_line = orig;
            final_line = fin;
            in_entry = true;
            continue;
        }

        if let Some(a) = raw.strip_prefix("author ") {
            author = a.to_owned();
        } else if let Some(mail) = raw.strip_prefix("author-mail ") {
            author_mail = mail
                .trim()
                .trim_start_matches('<')
                .trim_end_matches('>')
                .to_owned();
        } else if let Some(t) = raw.strip_prefix("author-time ") {
            author_time = t.trim().parse::<i64>().unwrap_or(0);
        } else if let Some(s) = raw.strip_prefix("summary ") {
            summary = s.to_owned();
        }
    }

    lines
}

pub fn git_blame_file(
    repo_root: &Path,
    relative_path: &str,
) -> Result<Vec<GitBlameLine>, GitWorkflowError> {
    let trimmed = validate_relative_path(relative_path)?;
    let raw = run_git(
        repo_root,
        &[
            "--no-optional-locks",
            "blame",
            "--line-porcelain",
            "--",
            trimmed,
        ],
    )?;
    Ok(parse_blame_line_porcelain(&raw))
}

fn parse_diff_numstat_z(raw: &[u8]) -> HashMap<String, (u64, u64, bool)> {
    let mut map = HashMap::new();
    let mut iter = raw.split(|&b| b == 0);
    while let Some(rec) = iter.next() {
        if rec.is_empty() {
            continue;
        }
        let line = String::from_utf8_lossy(rec);
        let mut parts = line.splitn(3, '\t');
        let Some(add_s) = parts.next() else { continue };
        let Some(del_s) = parts.next() else { continue };
        let Some(path_part) = parts.next() else {
            continue;
        };
        let binary = add_s == "-" && del_s == "-";
        let additions = if binary {
            0
        } else {
            add_s.parse::<u64>().unwrap_or(0)
        };
        let deletions = if binary {
            0
        } else {
            del_s.parse::<u64>().unwrap_or(0)
        };
        let path = if path_part.is_empty() {
            let _old = iter.next();
            let Some(new_bytes) = iter.next() else {
                continue;
            };
            String::from_utf8_lossy(new_bytes).into_owned()
        } else {
            path_part.to_owned()
        };
        map.insert(path, (additions, deletions, binary));
    }
    map
}

fn parse_diff_compare_entries(name_status_z: &[u8], numstat_z: &[u8]) -> Vec<GitCompareEntry> {
    let stats = parse_diff_numstat_z(numstat_z);
    let mut entries = Vec::new();
    let mut iter = name_status_z.split(|&b| b == 0);
    while let Some(rec) = iter.next() {
        if rec.is_empty() {
            continue;
        }
        let status_raw = String::from_utf8_lossy(rec);
        let status = status_raw
            .chars()
            .next()
            .map(|c| c.to_string())
            .unwrap_or_else(|| "M".to_owned());
        let (old_path, path) = if status == "R" || status == "C" {
            let Some(old_b) = iter.next() else { break };
            let Some(new_b) = iter.next() else { break };
            (
                Some(String::from_utf8_lossy(old_b).into_owned()),
                String::from_utf8_lossy(new_b).into_owned(),
            )
        } else {
            let Some(path_b) = iter.next() else { break };
            (None, String::from_utf8_lossy(path_b).into_owned())
        };
        let (additions, deletions, binary) = stats.get(&path).copied().unwrap_or((0, 0, false));
        entries.push(GitCompareEntry {
            status,
            path,
            old_path,
            additions,
            deletions,
            binary,
        });
    }
    entries
}

fn build_compare_result(
    base_ref: String,
    head_ref: String,
    base_oid: String,
    head_oid: String,
    merge_base_oid: Option<String>,
    commit_count: u32,
    entries: Vec<GitCompareEntry>,
) -> GitCompareResult {
    let files_changed = u32::try_from(entries.len()).unwrap_or(u32::MAX);
    let additions = entries.iter().map(|e| e.additions).sum();
    let deletions = entries.iter().map(|e| e.deletions).sum();
    GitCompareResult {
        summary: GitCompareSummary {
            base_ref,
            head_ref,
            base_oid,
            head_oid,
            merge_base_oid,
            commit_count,
            files_changed,
            additions,
            deletions,
        },
        entries,
    }
}

pub fn git_branch_compare(
    repo_root: &Path,
    base_ref: &str,
    head_ref: &str,
) -> Result<GitCompareResult, GitWorkflowError> {
    let valid_base = validate_remote_or_ref(base_ref)?;
    let valid_head = validate_remote_or_ref(head_ref)?;

    let base_spec = format!("{valid_base}^{{commit}}");
    let head_spec = format!("{valid_head}^{{commit}}");
    let base_oid = run_git(repo_root, &["rev-parse", "--verify", &base_spec])?
        .trim()
        .to_owned();
    let head_oid = run_git(repo_root, &["rev-parse", "--verify", &head_spec])?
        .trim()
        .to_owned();

    let merge_base_oid = run_git(repo_root, &["merge-base", &base_oid, &head_oid])
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());

    let diff_base = merge_base_oid.as_deref().unwrap_or(&base_oid);
    let range = format!("{diff_base}..{head_oid}");
    let commit_count = run_git(repo_root, &["rev-list", "--count", &range])?
        .trim()
        .parse::<u32>()
        .unwrap_or(0);

    let ns_out = run_git_c(
        repo_root,
        &[
            "--no-optional-locks",
            "diff",
            "--find-renames",
            "--name-status",
            "-z",
            diff_base,
            &head_oid,
            "--",
        ],
    )?;
    if !ns_out.status.success() {
        return Err(GitWorkflowError::GitFailed(
            String::from_utf8_lossy(&ns_out.stderr).trim().to_owned(),
        ));
    }

    let num_out = run_git_c(
        repo_root,
        &[
            "--no-optional-locks",
            "diff",
            "--find-renames",
            "--numstat",
            "-z",
            diff_base,
            &head_oid,
            "--",
        ],
    )?;
    if !num_out.status.success() {
        return Err(GitWorkflowError::GitFailed(
            String::from_utf8_lossy(&num_out.stderr).trim().to_owned(),
        ));
    }

    let entries = parse_diff_compare_entries(&ns_out.stdout, &num_out.stdout);
    Ok(build_compare_result(
        valid_base.to_owned(),
        valid_head.to_owned(),
        base_oid,
        head_oid,
        merge_base_oid,
        commit_count,
        entries,
    ))
}

pub fn git_commit_compare(
    repo_root: &Path,
    commit_sha: &str,
) -> Result<GitCompareResult, GitWorkflowError> {
    let valid_sha = validate_remote_or_ref(commit_sha)?;
    let head_spec = format!("{valid_sha}^{{commit}}");
    let head_oid = run_git(repo_root, &["rev-parse", "--verify", &head_spec])?
        .trim()
        .to_owned();

    let parent_spec = format!("{head_oid}^");
    let parent_oid = run_git(repo_root, &["rev-parse", "--verify", &parent_spec])
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());

    let (ns_out, num_out, base_ref, base_oid, merge_base_oid) = if let Some(parent) = parent_oid {
        let ns = run_git_c(
            repo_root,
            &[
                "--no-optional-locks",
                "diff",
                "--find-renames",
                "--name-status",
                "-z",
                &parent,
                &head_oid,
                "--",
            ],
        )?;
        let num = run_git_c(
            repo_root,
            &[
                "--no-optional-locks",
                "diff",
                "--find-renames",
                "--numstat",
                "-z",
                &parent,
                &head_oid,
                "--",
            ],
        )?;
        (ns, num, parent.clone(), parent.clone(), Some(parent))
    } else {
        // Root commit: use `diff-tree --root` so both SHA-1 and SHA-256 repos work.
        let ns = run_git_c(
            repo_root,
            &[
                "--no-optional-locks",
                "diff-tree",
                "--root",
                "--no-commit-id",
                "-r",
                "--find-renames",
                "--name-status",
                "-z",
                &head_oid,
            ],
        )?;
        let num = run_git_c(
            repo_root,
            &[
                "--no-optional-locks",
                "diff-tree",
                "--root",
                "--no-commit-id",
                "-r",
                "--find-renames",
                "--numstat",
                "-z",
                &head_oid,
            ],
        )?;
        (ns, num, String::new(), String::new(), None)
    };

    if !ns_out.status.success() {
        return Err(GitWorkflowError::GitFailed(
            String::from_utf8_lossy(&ns_out.stderr).trim().to_owned(),
        ));
    }
    if !num_out.status.success() {
        return Err(GitWorkflowError::GitFailed(
            String::from_utf8_lossy(&num_out.stderr).trim().to_owned(),
        ));
    }

    let entries = parse_diff_compare_entries(&ns_out.stdout, &num_out.stdout);
    Ok(build_compare_result(
        base_ref,
        valid_sha.to_owned(),
        base_oid,
        head_oid,
        merge_base_oid,
        1,
        entries,
    ))
}

const NESTED_SCAN_SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    ".next",
    ".nuxt",
    ".venv",
    "venv",
    "vendor",
    ".cache",
    "build",
    "__pycache__",
    "Pods",
    ".gradle",
    ".idea",
    ".vscode",
    ".claude",
    ".trust-pyramid",
    ".turbo",
];

const MULTI_REPO_STATUS_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NestedRepoCandidateRecord {
    pub path: String,
    pub display_name: String,
    pub depth: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NestedRepoScanRecord {
    pub selected_path: String,
    pub selected_path_kind: String,
    pub repos: Vec<NestedRepoCandidateRecord>,
    pub truncated: bool,
    pub timed_out: bool,
    pub stopped: bool,
    pub duration_ms: u64,
    pub max_depth: usize,
    pub max_repos: usize,
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRemoteIdentityRecord {
    pub canonical_key: String,
    pub remote_name: String,
    pub remote_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberPathProbeRecord {
    pub path: String,
    pub display_name: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_remote_identity: Option<GitRemoteIdentityRecord>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExplicitRepoMemberInput {
    pub member_id: Option<String>,
    pub root_path: Option<String>,
    pub checkout_path: Option<String>,
    pub relative_path: Option<String>,
    pub display_name: Option<String>,
    pub kind: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiRepoStatusRequest {
    pub workspace_root: String,
    #[serde(default)]
    pub explicit_members: Option<Vec<ExplicitRepoMemberInput>>,
    #[serde(default)]
    pub discover_nested: Option<bool>,
    #[serde(default)]
    pub max_depth: Option<usize>,
    #[serde(default)]
    pub ignore_relative_paths: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiRepoFileChangeRecord {
    pub path: String,
    pub index_status: String,
    pub worktree_status: String,
    pub staged: bool,
    pub unstaged: bool,
    pub untracked: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiRepoRepositoryStatusRecord {
    pub root_path: String,
    pub relative_path: String,
    pub display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub member_id: Option<String>,
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub changes: Vec<MultiRepoFileChangeRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultiRepoWorkspaceStatusSnapshot {
    pub workspace_root: String,
    pub repositories: Vec<MultiRepoRepositoryStatusRecord>,
    pub total_changed_files: usize,
    pub scanned_at: u64,
}

fn has_non_symlink_dot_git(dir: &Path) -> bool {
    let dot_git = dir.join(".git");
    std::fs::symlink_metadata(&dot_git).is_ok_and(|m| {
        !m.file_type().is_symlink() && (m.file_type().is_dir() || m.file_type().is_file())
    })
}

fn dir_display_name(dir: &Path) -> String {
    dir.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| dir.to_string_lossy().into_owned())
}

fn is_local_windows_path(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
}

fn normalize_remote_path(raw: &str) -> String {
    let without_query_frag = raw.split(['?', '#']).next().unwrap_or(raw);
    let trimmed = without_query_frag.trim_matches('/');
    let stripped = trimmed.strip_suffix(".git").unwrap_or(trimmed);
    stripped.trim_matches('/').to_owned()
}

/// Normalizes a network Git remote URL (HTTPS, SSH, or SCP-style) into `<host>/<path>`.
pub fn normalize_git_remote_url(remote_url: &str) -> Option<String> {
    let trimmed = remote_url.trim();
    if trimmed.is_empty() || is_local_windows_path(trimmed) {
        return None;
    }

    if let Some((_scheme, rest)) = trimmed.split_once("://") {
        let slash_idx = rest.find('/')?;
        let authority = &rest[..slash_idx];
        let raw_path = &rest[slash_idx + 1..];
        let host_port = authority.rsplit_once('@').map_or(authority, |(_, hp)| hp);
        let host = if let Some(bracketed) = host_port.strip_prefix('[') {
            bracketed.split_once(']').map_or("", |(h, _)| h)
        } else {
            host_port.split_once(':').map_or(host_port, |(h, _)| h)
        };
        let host = host.trim().to_ascii_lowercase();
        let path = normalize_remote_path(raw_path);
        return if host.is_empty() || path.is_empty() {
            None
        } else {
            Some(format!("{host}/{path}"))
        };
    }

    if let Some((left, raw_path)) = trimmed.split_once(':') {
        if left.is_empty() || left.chars().any(char::is_whitespace) {
            return None;
        }
        let host = left
            .rsplit_once('@')
            .map_or(left, |(_, h)| h)
            .trim()
            .to_ascii_lowercase();
        if host.is_empty() || host.contains('/') || host.contains('\\') {
            return None;
        }
        let path = normalize_remote_path(raw_path);
        return if path.is_empty() {
            None
        } else {
            Some(format!("{host}/{path}"))
        };
    }

    None
}

/// Scans `path` for nested git repositories up to `max_depth`, returning structured metadata.
pub fn scan_nested_git_repos(
    path: &Path,
    max_depth: usize,
    max_repos: usize,
    timeout_ms: Option<u64>,
) -> Result<NestedRepoScanRecord, GitWorkflowError> {
    let started = Instant::now();
    let max_depth = max_depth.min(5);
    let max_repos = max_repos.clamp(1, 256);

    let canon_root = std::fs::canonicalize(path)
        .map_err(|e| GitWorkflowError::InvalidPath(format!("path does not exist: {e}")))?;
    if !canon_root.is_dir() {
        return Err(GitWorkflowError::InvalidPath(
            "path is not a directory".to_owned(),
        ));
    }

    let selected_path = canon_root.to_string_lossy().into_owned();
    if has_non_symlink_dot_git(&canon_root) {
        return Ok(NestedRepoScanRecord {
            selected_path,
            selected_path_kind: "git_repo".to_owned(),
            repos: Vec::new(),
            truncated: false,
            timed_out: false,
            stopped: false,
            duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
            max_depth,
            max_repos,
            timeout_ms,
        });
    }

    let mut repos: Vec<NestedRepoCandidateRecord> = Vec::new();
    let mut truncated = false;
    let mut timed_out = false;
    let mut visited: HashSet<PathBuf> = HashSet::new();
    visited.insert(canon_root.clone());

    let mut queue: VecDeque<(PathBuf, usize)> = VecDeque::new();
    if max_depth > 0 {
        queue.push_back((canon_root.clone(), 0));
    }

    'bfs: while let Some((dir, depth)) = queue.pop_front() {
        if let Some(limit_ms) = timeout_ms
            && started.elapsed() >= Duration::from_millis(limit_ms)
        {
            timed_out = true;
            break;
        }
        if depth >= max_depth {
            continue;
        }
        let Ok(read_dir) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut entries: Vec<std::fs::DirEntry> = read_dir.flatten().collect();
        entries.sort_by_key(std::fs::DirEntry::file_name);

        for entry in entries {
            if let Some(limit_ms) = timeout_ms
                && started.elapsed() >= Duration::from_millis(limit_ms)
            {
                timed_out = true;
                break 'bfs;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() || !ft.is_dir() {
                continue;
            }
            let name = entry.file_name();
            let name_lossy = name.to_string_lossy();
            if NESTED_SCAN_SKIP_DIRS.contains(&name_lossy.as_ref()) {
                continue;
            }
            let child_path = entry.path();
            let Ok(canon_child) = std::fs::canonicalize(&child_path) else {
                continue;
            };
            if !canon_child.starts_with(&canon_root) || !visited.insert(canon_child.clone()) {
                continue;
            }
            let child_depth = depth + 1;
            if has_non_symlink_dot_git(&canon_child) {
                if repos.len() >= max_repos {
                    truncated = true;
                    break 'bfs;
                }
                repos.push(NestedRepoCandidateRecord {
                    path: canon_child.to_string_lossy().into_owned(),
                    display_name: dir_display_name(&canon_child),
                    depth: child_depth,
                });
            } else if child_depth < max_depth {
                queue.push_back((canon_child, child_depth));
            }
        }
    }

    repos.sort_by(|a, b| {
        a.display_name
            .to_lowercase()
            .cmp(&b.display_name.to_lowercase())
            .then_with(|| a.path.cmp(&b.path))
    });

    Ok(NestedRepoScanRecord {
        selected_path,
        selected_path_kind: "non_git_folder".to_owned(),
        repos,
        truncated,
        timed_out,
        stopped: false,
        duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        max_depth,
        max_repos,
        timeout_ms,
    })
}

/// Probes a directory to classify it as a git repo or plain folder and read its origin remote identity.
pub fn probe_member_path(path: &Path) -> Result<MemberPathProbeRecord, GitWorkflowError> {
    let canon = std::fs::canonicalize(path)
        .map_err(|e| GitWorkflowError::InvalidPath(format!("path does not exist: {e}")))?;
    if !canon.is_dir() {
        return Err(GitWorkflowError::InvalidPath(
            "path is not a directory".to_owned(),
        ));
    }

    let display_name = dir_display_name(&canon);
    if !has_non_symlink_dot_git(&canon) {
        return Ok(MemberPathProbeRecord {
            path: canon.to_string_lossy().into_owned(),
            display_name,
            kind: "folder".to_owned(),
            git_remote_identity: None,
        });
    }

    let git_remote_identity = run_git_c_with_timeout(
        &canon,
        &["config", "--get", "remote.origin.url"],
        MULTI_REPO_STATUS_TIMEOUT,
    )
    .ok()
    .filter(|out| out.status.success())
    .and_then(|out| {
        let remote_url = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        if remote_url.is_empty() {
            return None;
        }
        let canonical_key = normalize_git_remote_url(&remote_url)?;
        Some(GitRemoteIdentityRecord {
            canonical_key,
            remote_name: "origin".to_owned(),
            remote_url,
        })
    });

    Ok(MemberPathProbeRecord {
        path: canon.to_string_lossy().into_owned(),
        display_name,
        kind: "git".to_owned(),
        git_remote_identity,
    })
}

fn normalize_relative_filter_path(raw: &str) -> String {
    let replaced = raw.replace('\\', "/");
    let stripped = replaced.trim().trim_start_matches("./").trim_matches('/');
    stripped.to_owned()
}

fn compute_relative_repo_path(canon_root: &Path, canon_repo: &Path) -> String {
    if canon_repo == canon_root {
        return ".".to_owned();
    }
    if let Ok(rel) = canon_repo.strip_prefix(canon_root) {
        let joined = rel
            .components()
            .map(|c| c.as_os_str().to_string_lossy())
            .collect::<Vec<_>>()
            .join("/");
        if !joined.is_empty() {
            return joined;
        }
    }
    canon_repo.to_string_lossy().into_owned()
}

fn is_relative_path_ignored(rel: &str, ignore_set: &HashSet<String>) -> bool {
    if ignore_set.is_empty() {
        return false;
    }
    let norm = normalize_relative_filter_path(rel);
    if norm.is_empty() || norm == "." {
        return ignore_set.contains(".");
    }
    ignore_set.iter().any(|ignored| {
        !ignored.is_empty()
            && (norm == *ignored
                || norm
                    .strip_prefix(ignored.as_str())
                    .is_some_and(|rest| rest.starts_with('/')))
    })
}

fn parse_porcelain_v2_status(
    bytes: &[u8],
) -> (
    Option<String>,
    Option<String>,
    u32,
    u32,
    Vec<MultiRepoFileChangeRecord>,
) {
    let mut branch: Option<String> = None;
    let mut upstream: Option<String> = None;
    let mut ahead: u32 = 0;
    let mut behind: u32 = 0;
    let mut changes: Vec<MultiRepoFileChangeRecord> = Vec::new();

    let mut tokens = bytes.split(|&b| b == 0);
    while let Some(raw_token) = tokens.next() {
        if raw_token.is_empty() {
            continue;
        }
        let record = String::from_utf8_lossy(raw_token);
        if let Some(head) = record.strip_prefix("# branch.head ") {
            let trimmed = head.trim();
            if !trimmed.is_empty() && trimmed != "(detached)" {
                branch = Some(trimmed.to_owned());
            }
        } else if let Some(up) = record.strip_prefix("# branch.upstream ") {
            let trimmed = up.trim();
            if !trimmed.is_empty() {
                upstream = Some(trimmed.to_owned());
            }
        } else if let Some(ab) = record.strip_prefix("# branch.ab ") {
            for part in ab.split_whitespace() {
                if let Some(a) = part.strip_prefix('+') {
                    ahead = a.parse::<u32>().unwrap_or(0);
                } else if let Some(b) = part.strip_prefix('-') {
                    behind = b.parse::<u32>().unwrap_or(0);
                }
            }
        } else if let Some(rest) = record.strip_prefix("1 ") {
            let parts: Vec<&str> = rest.splitn(8, ' ').collect();
            if parts.len() == 8 {
                let mut xy = parts[0].chars();
                let x = xy.next().unwrap_or('.');
                let y = xy.next().unwrap_or('.');
                changes.push(MultiRepoFileChangeRecord {
                    path: parts[7].to_owned(),
                    index_status: x.to_string(),
                    worktree_status: y.to_string(),
                    staged: x != '.' && x != '?',
                    unstaged: y != '.' && y != '?',
                    untracked: false,
                });
            }
        } else if let Some(rest) = record.strip_prefix("2 ") {
            // Porcelain v2 rename/copy emits `<origPath>\0` as the next NUL token.
            let _orig_path = tokens.next();
            let parts: Vec<&str> = rest.splitn(9, ' ').collect();
            if parts.len() == 9 {
                let mut xy = parts[0].chars();
                let x = xy.next().unwrap_or('.');
                let y = xy.next().unwrap_or('.');
                changes.push(MultiRepoFileChangeRecord {
                    path: parts[8].to_owned(),
                    index_status: x.to_string(),
                    worktree_status: y.to_string(),
                    staged: x != '.' && x != '?',
                    unstaged: y != '.' && y != '?',
                    untracked: false,
                });
            }
        } else if let Some(rest) = record.strip_prefix("u ") {
            let parts: Vec<&str> = rest.splitn(10, ' ').collect();
            if parts.len() == 10 {
                let mut xy = parts[0].chars();
                let x = xy.next().unwrap_or('U');
                let y = xy.next().unwrap_or('U');
                changes.push(MultiRepoFileChangeRecord {
                    path: parts[9].to_owned(),
                    index_status: x.to_string(),
                    worktree_status: y.to_string(),
                    staged: x != '.',
                    unstaged: y != '.',
                    untracked: false,
                });
            }
        } else if let Some(untracked_path) = record.strip_prefix("? ") {
            changes.push(MultiRepoFileChangeRecord {
                path: untracked_path.to_owned(),
                index_status: "?".to_owned(),
                worktree_status: "?".to_owned(),
                staged: false,
                unstaged: false,
                untracked: true,
            });
        }
    }

    (branch, upstream, ahead, behind, changes)
}

/// Collects git status across explicit and/or discovered repositories in a multi-repo workspace.
pub fn get_multi_repo_workspace_status(
    req: &MultiRepoStatusRequest,
) -> Result<MultiRepoWorkspaceStatusSnapshot, GitWorkflowError> {
    let canon_root = std::fs::canonicalize(Path::new(&req.workspace_root))
        .map_err(|e| GitWorkflowError::InvalidPath(format!("workspaceRoot does not exist: {e}")))?;
    if !canon_root.is_dir() {
        return Err(GitWorkflowError::InvalidPath(
            "workspaceRoot is not a directory".to_owned(),
        ));
    }

    let ignore_set: HashSet<String> = req
        .ignore_relative_paths
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|s| normalize_relative_filter_path(s))
        .filter(|s| !s.is_empty())
        .collect();

    struct RepoTarget {
        canon_path: PathBuf,
        relative_path: String,
        display_name: String,
        member_id: Option<String>,
    }

    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut targets: Vec<RepoTarget> = Vec::new();

    if let Some(members) = &req.explicit_members {
        for member in members {
            if member.kind.as_deref() == Some("folder") {
                continue;
            }
            let raw_path = member
                .root_path
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| {
                    member
                        .checkout_path
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                })
                .map(PathBuf::from)
                .or_else(|| {
                    member
                        .relative_path
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                        .map(|rel| canon_root.join(rel))
                });
            let Some(candidate) = raw_path else {
                continue;
            };
            let Ok(canon_repo) = std::fs::canonicalize(&candidate) else {
                continue;
            };
            if !canon_repo.is_dir() || !has_non_symlink_dot_git(&canon_repo) {
                continue;
            }
            let relative_path = member
                .relative_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.replace('\\', "/"))
                .unwrap_or_else(|| compute_relative_repo_path(&canon_root, &canon_repo));
            if is_relative_path_ignored(&relative_path, &ignore_set) {
                continue;
            }
            if !seen.insert(canon_repo.clone()) {
                continue;
            }
            let display_name = member
                .display_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| dir_display_name(&canon_repo));
            targets.push(RepoTarget {
                canon_path: canon_repo,
                relative_path,
                display_name,
                member_id: member.member_id.clone(),
            });
        }
    }

    let explicit_empty = req.explicit_members.as_ref().is_none_or(Vec::is_empty);
    let should_discover = req.discover_nested.unwrap_or(explicit_empty);
    if should_discover {
        let max_depth = req.max_depth.unwrap_or(3).min(5);
        for discovered in discover_nested_git_repos(&canon_root, max_depth) {
            let Ok(canon_repo) = std::fs::canonicalize(Path::new(&discovered)) else {
                continue;
            };
            if !canon_repo.is_dir() || !has_non_symlink_dot_git(&canon_repo) {
                continue;
            }
            let relative_path = compute_relative_repo_path(&canon_root, &canon_repo);
            if is_relative_path_ignored(&relative_path, &ignore_set) {
                continue;
            }
            if !seen.insert(canon_repo.clone()) {
                continue;
            }
            let display_name = dir_display_name(&canon_repo);
            targets.push(RepoTarget {
                canon_path: canon_repo,
                relative_path,
                display_name,
                member_id: None,
            });
        }
    }

    targets.sort_by(|a, b| {
        (a.relative_path != ".")
            .cmp(&(b.relative_path != "."))
            .then_with(|| {
                a.display_name
                    .to_lowercase()
                    .cmp(&b.display_name.to_lowercase())
            })
            .then_with(|| a.relative_path.cmp(&b.relative_path))
    });

    let mut repositories: Vec<MultiRepoRepositoryStatusRecord> = Vec::with_capacity(targets.len());
    let mut total_changed_files: usize = 0;

    for target in targets {
        let root_path = target.canon_path.to_string_lossy().into_owned();
        match run_git_c_with_timeout(
            &target.canon_path,
            &[
                "--no-optional-locks",
                "status",
                "--porcelain=v2",
                "--branch",
                "-z",
            ],
            MULTI_REPO_STATUS_TIMEOUT,
        ) {
            Ok(out) if out.status.success() => {
                let (branch, upstream, ahead, behind, changes) =
                    parse_porcelain_v2_status(&out.stdout);
                total_changed_files += changes.len();
                repositories.push(MultiRepoRepositoryStatusRecord {
                    root_path,
                    relative_path: target.relative_path,
                    display_name: target.display_name,
                    member_id: target.member_id,
                    branch,
                    upstream,
                    ahead,
                    behind,
                    changes,
                    error: None,
                });
            }
            Ok(out) => {
                let stderr = String::from_utf8_lossy(&out.stderr).trim().to_owned();
                repositories.push(MultiRepoRepositoryStatusRecord {
                    root_path,
                    relative_path: target.relative_path,
                    display_name: target.display_name,
                    member_id: target.member_id,
                    branch: None,
                    upstream: None,
                    ahead: 0,
                    behind: 0,
                    changes: Vec::new(),
                    error: Some(if stderr.is_empty() {
                        format!("git status exited with {:?}", out.status.code())
                    } else {
                        stderr
                    }),
                });
            }
            Err(err) => {
                repositories.push(MultiRepoRepositoryStatusRecord {
                    root_path,
                    relative_path: target.relative_path,
                    display_name: target.display_name,
                    member_id: target.member_id,
                    branch: None,
                    upstream: None,
                    ahead: 0,
                    behind: 0,
                    changes: Vec::new(),
                    error: Some(err.to_string()),
                });
            }
        }
    }

    Ok(MultiRepoWorkspaceStatusSnapshot {
        workspace_root: canon_root.to_string_lossy().into_owned(),
        repositories,
        total_changed_files,
        scanned_at: crate::storage::now_ms(),
    })
}

/// Discovers nested git repositories under `root` up to `max_depth` (skipping symlinks and build dirs).
pub fn discover_nested_git_repos(root: &Path, max_depth: usize) -> Vec<String> {
    fn walk(dir: &Path, canon_root: &Path, depth: usize, max_depth: usize, out: &mut Vec<String>) {
        if depth > max_depth || out.len() >= 128 {
            return;
        }
        if has_non_symlink_dot_git(dir) {
            out.push(dir.to_string_lossy().into_owned());
            if depth > 0 {
                return;
            }
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() || !ft.is_dir() {
                continue;
            }
            let p = entry.path();
            let Ok(canon_p) = std::fs::canonicalize(&p) else {
                continue;
            };
            if !canon_p.starts_with(canon_root) {
                continue;
            }
            let name = entry.file_name();
            let s = name.to_string_lossy();
            if NESTED_SCAN_SKIP_DIRS.contains(&s.as_ref()) {
                continue;
            }
            walk(&p, canon_root, depth + 1, max_depth, out);
        }
    }
    let Ok(canon_root) = std::fs::canonicalize(root) else {
        return Vec::new();
    };
    let mut repos = Vec::new();
    walk(root, &canon_root, 0, max_depth.min(5), &mut repos);
    repos
}

/// Discovers local Ghostty, Kitty and Warp theme/config files on disk.
pub fn discover_terminal_configs() -> Vec<DiscoveredTerminalConfig> {
    let mut out = Vec::new();
    let Some(home) = dirs::home_dir() else {
        return out;
    };
    let candidates = [
        ("ghostty", home.join(".config/ghostty/config")),
        ("kitty", home.join(".config/kitty/kitty.conf")),
        ("warp", home.join(".warp/themes")),
    ];
    for (source, path) in candidates {
        out.push(DiscoveredTerminalConfig {
            source: source.to_owned(),
            exists: path.exists(),
            path: path.to_string_lossy().into_owned(),
        });
    }
    out
}

const MAX_UNTRACKED_DIFF_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionCommitResult {
    pub commit_hash: String,
    pub committed_staged_only: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionPushResult {
    pub branch: String,
    pub remote: String,
    pub compare_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionFileDiffResult {
    pub diff: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClonedRepoResult {
    pub path: String,
    pub display_name: String,
    pub branch: Option<String>,
}

fn validate_companion_git_repo(member_root_path: &Path) -> Result<PathBuf, String> {
    let canon = std::fs::canonicalize(member_root_path)
        .map_err(|e| format!("invalid repository path: {e}"))?;
    if !canon.is_dir() {
        return Err("repository path is not a directory".to_owned());
    }
    if !has_non_symlink_dot_git(&canon) {
        return Err("path is not a git repository (missing .git)".to_owned());
    }
    Ok(canon)
}

fn git_output_error(out: &Output) -> String {
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_owned();
    if !stderr.is_empty() {
        return stderr;
    }
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    if !stdout.is_empty() {
        return stdout;
    }
    format!("git exited with {}", out.status)
}

fn derive_companion_compare_url(remote_url: &str, branch: &str) -> Option<String> {
    let info = crate::forges::parse_remote_to_hosted_review(remote_url, Some(branch))?;
    match info.provider {
        harpia_protocol::ForgeProvider::Github | harpia_protocol::ForgeProvider::Gitlab => {
            info.create_review_url
        }
        _ => None,
    }
}

fn synthesize_bounded_untracked_diff(
    file_path: &Path,
    display_path: &str,
    max_bytes: u64,
) -> Result<String, String> {
    let file = std::fs::File::open(file_path)
        .map_err(|e| format!("failed to read untracked file: {e}"))?;
    let mut buf = Vec::new();
    file.take(max_bytes + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("failed to read untracked file: {e}"))?;
    let truncated = (buf.len() as u64) > max_bytes;
    if truncated {
        buf.truncate(usize::try_from(max_bytes).unwrap_or(buf.len()));
    }
    if buf.contains(&0) {
        return Ok(format!(
            "diff --git a/{display_path} b/{display_path}\nnew file mode 100644\nBinary files /dev/null and b/{display_path} differ\n"
        ));
    }
    let text = String::from_utf8_lossy(&buf);
    if text.is_empty() {
        return Ok(String::new());
    }
    let lines: Vec<&str> = text.lines().collect();
    let mut diff = format!(
        "diff --git a/{display_path} b/{display_path}\nnew file mode 100644\n--- /dev/null\n+++ b/{display_path}\n@@ -0,0 +1,{} @@\n",
        lines.len()
    );
    for line in lines {
        diff.push('+');
        diff.push_str(line);
        diff.push('\n');
    }
    if !text.ends_with('\n') && !truncated {
        diff.push_str("\\ No newline at end of file\n");
    }
    if truncated {
        diff.push_str("\\ Diff truncated after byte limit\n");
    }
    Ok(diff)
}

fn is_valid_clone_hostname(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 {
        return false;
    }
    if host.starts_with('[') && host.ends_with(']') {
        let inner = &host[1..host.len() - 1];
        return !inner.is_empty()
            && inner
                .bytes()
                .all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.');
    }
    !host.starts_with('-')
        && !host.starts_with('.')
        && !host.ends_with('.')
        && !host.contains("..")
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
}

fn validate_clone_url_and_extract_path(url: &str) -> Result<(&str, &str), String> {
    if url.chars().any(char::is_control) {
        return Err("clone URL contains control characters".to_owned());
    }
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("clone URL must not be empty".to_owned());
    }
    if trimmed.starts_with('-') {
        return Err("clone URL must not start with '-'".to_owned());
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("clone URL must not contain whitespace or control characters".to_owned());
    }

    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("ext::")
        || lower.starts_with("fd::")
        || lower.starts_with("file://")
        || lower.contains("ext::")
        || lower.contains("fd::")
    {
        return Err("disallowed git transport protocol in clone URL".to_owned());
    }

    if let Some(rest) = lower
        .strip_prefix("https://")
        .map(|_| &trimmed[8..])
        .or_else(|| lower.strip_prefix("http://").map(|_| &trimmed[7..]))
        .or_else(|| lower.strip_prefix("ssh://").map(|_| &trimmed[6..]))
    {
        let Some((authority, raw_path)) = rest.split_once('/') else {
            return Err("clone URL is missing a repository path".to_owned());
        };
        if authority.is_empty()
            || authority.contains('?')
            || authority.contains('#')
            || authority.contains('\\')
        {
            return Err("clone URL has an invalid authority".to_owned());
        }
        let host_port = authority.rsplit_once('@').map_or(authority, |(_, hp)| hp);
        let host = if let Some(after_bracket) = host_port.strip_prefix('[') {
            let Some((addr, after_close)) = after_bracket.split_once(']') else {
                return Err("clone URL has an unclosed IPv6 host".to_owned());
            };
            if !after_close.is_empty() {
                let Some(port_str) = after_close.strip_prefix(':') else {
                    return Err("clone URL has an invalid host port".to_owned());
                };
                if port_str.parse::<u16>().is_err() {
                    return Err("clone URL has an invalid port number".to_owned());
                }
            }
            &host_port[..addr.len() + 2]
        } else if let Some((h, port_str)) = host_port.split_once(':') {
            if port_str.parse::<u16>().is_err() {
                return Err("clone URL has an invalid port number".to_owned());
            }
            h
        } else {
            host_port
        };
        if !is_valid_clone_hostname(host) {
            return Err("clone URL has an invalid hostname".to_owned());
        }
        if raw_path.contains('\\') {
            return Err("clone URL path must not contain backslashes".to_owned());
        }
        let clean_path = raw_path
            .split(['?', '#'])
            .next()
            .unwrap_or("")
            .trim_matches('/');
        let segments: Vec<&str> = clean_path.split('/').filter(|s| !s.is_empty()).collect();
        if segments.is_empty() || segments.iter().any(|s| *s == "." || *s == "..") {
            return Err("clone URL has an invalid repository path".to_owned());
        }
        return Ok((trimmed, clean_path));
    }

    if let Some(after_git_at) = trimmed.strip_prefix("git@") {
        let Some((host, raw_path)) = after_git_at.split_once(':') else {
            return Err("SCP-style clone URL must have the form git@<host>:<path>".to_owned());
        };
        if !is_valid_clone_hostname(host) {
            return Err("clone URL has an invalid hostname".to_owned());
        }
        if raw_path.starts_with(':') || raw_path.contains('\\') {
            return Err("clone URL has an invalid repository path".to_owned());
        }
        let clean_path = raw_path
            .split(['?', '#'])
            .next()
            .unwrap_or("")
            .trim_matches('/');
        let segments: Vec<&str> = clean_path.split('/').filter(|s| !s.is_empty()).collect();
        if segments.is_empty() || segments.iter().any(|s| *s == "." || *s == "..") {
            return Err("clone URL has an invalid repository path".to_owned());
        }
        return Ok((trimmed, clean_path));
    }

    Err(
        "unsupported clone URL protocol (allowed: https://, http://, ssh://, git@<host>:<path>)"
            .to_owned(),
    )
}

fn validate_clone_target_name(raw_name: &str) -> Result<String, String> {
    if raw_name.chars().any(char::is_control) {
        return Err("target folder name contains control characters".to_owned());
    }
    let trimmed = raw_name.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed == ".git"
        || trimmed.contains("..")
        || trimmed.contains('/')
        || trimmed.contains('\\')
    {
        return Err(format!("invalid target folder name '{raw_name}'"));
    }
    let mut components = Path::new(trimmed).components();
    match (components.next(), components.next()) {
        (Some(std::path::Component::Normal(_)), None) => Ok(trimmed.to_owned()),
        _ => Err(format!(
            "target folder name '{raw_name}' must be a single path segment"
        )),
    }
}

/// Commits staged changes (or stages all changes if the index is empty and `stage_all_if_index_empty` is true)
/// inside a companion git repository.
pub fn commit_companion_member(
    member_root_path: &Path,
    message: &str,
    stage_all_if_index_empty: bool,
) -> Result<CompanionCommitResult, String> {
    let canon = validate_companion_git_repo(member_root_path)?;
    let trimmed_message = message.trim();
    if trimmed_message.is_empty() {
        return Err("commit message must not be empty".to_owned());
    }
    if trimmed_message.contains('\0') {
        return Err("commit message must not contain NUL bytes".to_owned());
    }

    let staged_check =
        run_git_c(&canon, &["diff", "--cached", "--quiet"]).map_err(|e| e.to_string())?;
    let committed_staged_only = match staged_check.status.code() {
        Some(0) => {
            if !stage_all_if_index_empty {
                return Err("no staged changes to commit".to_owned());
            }
            let add_out = run_git_c(&canon, &["add", "-A"]).map_err(|e| e.to_string())?;
            if !add_out.status.success() {
                return Err(git_output_error(&add_out));
            }
            false
        }
        Some(1) => true,
        _ => return Err(git_output_error(&staged_check)),
    };

    let commit_out =
        run_git_c(&canon, &["commit", "-m", trimmed_message]).map_err(|e| e.to_string())?;
    if !commit_out.status.success() {
        return Err(git_output_error(&commit_out));
    }

    let head_out = run_git_c(&canon, &["rev-parse", "HEAD"]).map_err(|e| e.to_string())?;
    if !head_out.status.success() {
        return Err(git_output_error(&head_out));
    }
    let commit_hash = String::from_utf8_lossy(&head_out.stdout).trim().to_owned();
    if commit_hash.is_empty() {
        return Err("failed to read HEAD commit hash after commit".to_owned());
    }

    Ok(CompanionCommitResult {
        commit_hash,
        committed_staged_only,
    })
}

/// Pushes the active branch of a companion git repository and derives a GitHub/GitLab compare URL when available.
pub fn push_companion_member(member_root_path: &Path) -> Result<CompanionPushResult, String> {
    let canon = validate_companion_git_repo(member_root_path)?;

    let branch_out =
        run_git_c(&canon, &["rev-parse", "--abbrev-ref", "HEAD"]).map_err(|e| e.to_string())?;
    if !branch_out.status.success() {
        return Err(git_output_error(&branch_out));
    }
    let branch = String::from_utf8_lossy(&branch_out.stdout)
        .trim()
        .to_owned();
    if branch.is_empty() || branch == "HEAD" {
        return Err("cannot push from detached HEAD".to_owned());
    }
    let valid_branch = validate_branch_name(&branch).map_err(|e| e.to_string())?;

    let upstream_out = run_git_c(
        &canon,
        &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
    )
    .map_err(|e| e.to_string())?;
    let upstream = if upstream_out.status.success() {
        let up = String::from_utf8_lossy(&upstream_out.stdout)
            .trim()
            .to_owned();
        if up.is_empty() { None } else { Some(up) }
    } else {
        None
    };

    let remote = if let Some(up) = upstream {
        let push_out = run_git_c(&canon, &["push"]).map_err(|e| e.to_string())?;
        if !push_out.status.success() {
            return Err(git_output_error(&push_out));
        }
        let branch_remote_key = format!("branch.{valid_branch}.remote");
        run_git_c(&canon, &["config", "--get", &branch_remote_key])
            .ok()
            .filter(|out| out.status.success())
            .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_owned())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                up.split_once('/')
                    .map(|(r, _)| r.to_owned())
                    .filter(|r| !r.is_empty())
            })
            .unwrap_or_else(|| "origin".to_owned())
    } else {
        let push_out = run_git_c(&canon, &["push", "-u", "origin", &valid_branch])
            .map_err(|e| e.to_string())?;
        if !push_out.status.success() {
            return Err(git_output_error(&push_out));
        }
        "origin".to_owned()
    };

    let remote_config_key = format!("remote.{remote}.url");
    let remote_url = run_git_c(&canon, &["config", "--get", &remote_config_key])
        .ok()
        .filter(|out| out.status.success())
        .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_owned())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            if remote == "origin" {
                return None;
            }
            run_git_c(&canon, &["config", "--get", "remote.origin.url"])
                .ok()
                .filter(|out| out.status.success())
                .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_owned())
                .filter(|s| !s.is_empty())
        });
    let compare_url = remote_url
        .as_deref()
        .and_then(|url| derive_companion_compare_url(url, &valid_branch));

    Ok(CompanionPushResult {
        branch: valid_branch,
        remote,
        compare_url,
    })
}

/// Returns a unified diff for a tracked or untracked relative file path inside a companion git repository.
pub fn get_companion_file_diff(
    member_root_path: &Path,
    file_path: &str,
    untracked: bool,
) -> Result<CompanionFileDiffResult, String> {
    let canon = validate_companion_git_repo(member_root_path)?;
    let valid_path = validate_relative_path(file_path).map_err(|e| e.to_string())?;
    if is_local_windows_path(valid_path) {
        return Err(format!("invalid relative file path '{file_path}'"));
    }

    if untracked {
        let target = canon.join(valid_path);
        let canon_target = std::fs::canonicalize(&target)
            .map_err(|e| format!("failed to resolve untracked file: {e}"))?;
        if !canon_target.starts_with(&canon) {
            return Err("untracked file path escapes repository root".to_owned());
        }
        let meta = std::fs::metadata(&canon_target)
            .map_err(|e| format!("failed to inspect untracked file: {e}"))?;
        if !meta.is_file() {
            return Err("untracked path is not a regular file".to_owned());
        }
        if meta.len() > MAX_UNTRACKED_DIFF_BYTES {
            let diff = synthesize_bounded_untracked_diff(
                &canon_target,
                valid_path,
                MAX_UNTRACKED_DIFF_BYTES,
            )?;
            return Ok(CompanionFileDiffResult { diff });
        }
        let diff_out = run_git_c(
            &canon,
            &[
                "--no-optional-locks",
                "diff",
                "--no-index",
                "--",
                "/dev/null",
                valid_path,
            ],
        )
        .map_err(|e| e.to_string())?;
        return match diff_out.status.code() {
            Some(0) | Some(1) => Ok(CompanionFileDiffResult {
                diff: String::from_utf8_lossy(&diff_out.stdout).into_owned(),
            }),
            _ => Err(git_output_error(&diff_out)),
        };
    }

    let has_head = run_git_c(
        &canon,
        &["--no-optional-locks", "rev-parse", "--verify", "HEAD"],
    )
    .map_err(|e| e.to_string())?
    .status
    .success();

    if has_head {
        let diff_out = run_git_c(
            &canon,
            &["--no-optional-locks", "diff", "HEAD", "--", valid_path],
        )
        .map_err(|e| e.to_string())?;
        if !diff_out.status.success() {
            return Err(git_output_error(&diff_out));
        }
        return Ok(CompanionFileDiffResult {
            diff: String::from_utf8_lossy(&diff_out.stdout).into_owned(),
        });
    }

    let cached_out = run_git_c(
        &canon,
        &["--no-optional-locks", "diff", "--cached", "--", valid_path],
    )
    .map_err(|e| e.to_string())?;
    if !cached_out.status.success() {
        return Err(git_output_error(&cached_out));
    }
    let worktree_out = run_git_c(&canon, &["--no-optional-locks", "diff", "--", valid_path])
        .map_err(|e| e.to_string())?;
    if !worktree_out.status.success() {
        return Err(git_output_error(&worktree_out));
    }

    let cached_diff = String::from_utf8_lossy(&cached_out.stdout);
    let worktree_diff = String::from_utf8_lossy(&worktree_out.stdout);
    let diff = match (cached_diff.is_empty(), worktree_diff.is_empty()) {
        (true, true) => String::new(),
        (false, true) => cached_diff.into_owned(),
        (true, false) => worktree_diff.into_owned(),
        (false, false) => {
            if cached_diff.ends_with('\n') {
                format!("{cached_diff}{worktree_diff}")
            } else {
                format!("{cached_diff}\n{worktree_diff}")
            }
        }
    };

    Ok(CompanionFileDiffResult { diff })
}

/// Safely validates the remote URL and target directory before cloning a git repository with a bounded timeout.
pub fn git_clone_repo(
    url: &str,
    destination: &Path,
    folder_name: Option<&str>,
) -> Result<ClonedRepoResult, String> {
    let (valid_url, url_path) = validate_clone_url_and_extract_path(url)?;

    let canon_dest = std::fs::canonicalize(destination)
        .map_err(|e| format!("destination directory does not exist: {e}"))?;
    if !canon_dest.is_dir() {
        return Err("destination path is not a directory".to_owned());
    }

    let raw_target_name = match folder_name {
        Some(explicit) => {
            if explicit.chars().any(char::is_control) {
                return Err("target folder name contains control characters".to_owned());
            }
            let trimmed = explicit.trim();
            if trimmed.is_empty() {
                let last_seg = url_path.rsplit('/').next().unwrap_or("");
                last_seg.strip_suffix(".git").unwrap_or(last_seg)
            } else {
                trimmed
            }
        }
        None => {
            let last_seg = url_path.rsplit('/').next().unwrap_or("");
            last_seg.strip_suffix(".git").unwrap_or(last_seg)
        }
    };
    let target_name = validate_clone_target_name(raw_target_name)?;
    let target_path = canon_dest.join(&target_name);

    if let Ok(meta) = std::fs::symlink_metadata(&target_path) {
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(format!(
                "target path '{}' already exists and is not an empty directory",
                target_path.display()
            ));
        }
        let mut entries = std::fs::read_dir(&target_path)
            .map_err(|e| format!("failed to inspect target directory: {e}"))?;
        if entries.next().is_some() {
            return Err(format!(
                "target directory '{}' already exists and is not empty",
                target_path.display()
            ));
        }
    }

    let target_path_str = target_path
        .to_str()
        .ok_or_else(|| "target path is not valid UTF-8".to_owned())?;
    let clone_out = run_git_c(&canon_dest, &["clone", "--", valid_url, target_path_str])
        .map_err(|e| e.to_string())?;
    if !clone_out.status.success() {
        return Err(git_output_error(&clone_out));
    }

    let cloned_path = std::fs::canonicalize(&target_path).unwrap_or(target_path);
    let branch = run_git_c(&cloned_path, &["symbolic-ref", "--short", "HEAD"])
        .ok()
        .filter(|out| out.status.success())
        .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_owned())
        .filter(|s| !s.is_empty());

    Ok(ClonedRepoResult {
        path: cloned_path.to_string_lossy().into_owned(),
        display_name: dir_display_name(&cloned_path),
        branch,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn validates_branch_names_and_extracts_linked_issues() {
        assert!(validate_branch_name("feat/BID-123-editor").is_ok());
        assert!(validate_branch_name("-evil-flag").is_err());
        assert!(validate_branch_name("a..b").is_err());
        assert!(validate_branch_name("main.lock").is_err());

        let recipe = render_commit_recipe(
            "Branch: {branch} | Issue: {issue} | Files: {files}",
            "feat/bid-42-diff-view",
            &["src/app.tsx".to_owned()],
            "+hello",
        );
        assert_eq!(recipe.linked_issues, vec!["BID-42".to_owned()]);
        assert!(recipe.rendered_prompt.contains("Issue: BID-42"));
    }

    #[test]
    fn external_editor_allowlist_blocks_arbitrary_binaries_and_escapes() {
        let dir = std::env::temp_dir().join(format!("harpia-ed-test-{}", Uuid::new_v4()));
        assert!(std::fs::create_dir_all(&dir).is_ok());
        let file = dir.join("hello.rs");
        assert!(std::fs::write(&file, "fn main() {}\n").is_ok());

        assert!(build_external_editor_argv("sh", &dir, "hello.rs", Some(1)).is_err());
        assert!(build_external_editor_argv("code", &dir, "../etc/passwd", None).is_err());

        let ok = build_external_editor_argv("code", &dir, "hello.rs", Some(12));
        assert!(ok.is_ok());
        if let Ok((bin, args)) = ok {
            assert_eq!(bin, "code");
            assert_eq!(args[0], "--goto");
            assert!(args[1].ends_with(":12"));
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    fn init_temp_repo(prefix: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("harpia-{prefix}-{}", Uuid::new_v4()));
        assert!(std::fs::create_dir_all(&dir).is_ok());
        assert!(
            Command::new("git")
                .current_dir(&dir)
                .args(["init", "-b", "main"])
                .output()
                .is_ok_and(|o| o.status.success())
        );
        let _ = Command::new("git")
            .current_dir(&dir)
            .args(["config", "user.email", "test@getharpia.dev"])
            .output();
        let _ = Command::new("git")
            .current_dir(&dir)
            .args(["config", "user.name", "Harpia Test"])
            .output();
        dir
    }

    fn git_ok(dir: &Path, args: &[&str]) -> Result<String, String> {
        let out = Command::new("git")
            .current_dir(dir)
            .args(args)
            .output()
            .map_err(|e| format!("git spawn failed: {e}"))?;
        if !out.status.success() {
            return Err(format!(
                "git {args:?} failed: {}",
                String::from_utf8_lossy(&out.stderr)
            ));
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
    }

    #[test]
    fn discard_path_handles_untracked_tracked_staged_added_and_blocks_symlink_escape()
    -> Result<(), String> {
        let base = std::env::temp_dir().join(format!("harpia-discard-{}", Uuid::new_v4()));
        let repo = base.join("repo");
        let outside = base.join("outside");
        std::fs::create_dir_all(&repo).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&outside).map_err(|e| e.to_string())?;
        let outside_secret = outside.join("secret.txt");
        std::fs::write(&outside_secret, "keep-me\n").map_err(|e| e.to_string())?;

        git_ok(&repo, &["init", "-b", "main"])?;
        git_ok(&repo, &["config", "user.email", "test@getharpia.dev"])?;
        git_ok(&repo, &["config", "user.name", "Harpia Test"])?;

        // Staged-added file on unborn HEAD
        std::fs::write(repo.join("unborn_staged.txt"), "staged\n").map_err(|e| e.to_string())?;
        git_ok(&repo, &["add", "unborn_staged.txt"])?;
        assert!(git_discard_path(&repo, "unborn_staged.txt").is_ok());
        assert!(!repo.join("unborn_staged.txt").exists());
        assert!(git_ok(&repo, &["status", "--porcelain"])?.is_empty());

        // Commit tracked file
        std::fs::write(repo.join("tracked.txt"), "original\n").map_err(|e| e.to_string())?;
        git_ok(&repo, &["add", "tracked.txt"])?;
        git_ok(&repo, &["commit", "-m", "init"])?;

        // Modify tracked file and discard -> reverts content
        std::fs::write(repo.join("tracked.txt"), "dirty\n").map_err(|e| e.to_string())?;
        assert!(git_discard_path(&repo, "tracked.txt").is_ok());
        assert_eq!(
            std::fs::read_to_string(repo.join("tracked.txt"))
                .ok()
                .as_deref(),
            Some("original\n")
        );

        // Untracked nested file -> removed cleanly
        std::fs::create_dir_all(repo.join("nested")).map_err(|e| e.to_string())?;
        std::fs::write(repo.join("nested/untracked.txt"), "temp\n").map_err(|e| e.to_string())?;
        assert!(git_discard_path(&repo, "nested/untracked.txt").is_ok());
        assert!(!repo.join("nested/untracked.txt").exists());

        // Staged-added file on normal HEAD -> unstaged and deleted
        std::fs::write(repo.join("newly_staged.txt"), "new\n").map_err(|e| e.to_string())?;
        git_ok(&repo, &["add", "newly_staged.txt"])?;
        assert!(git_discard_path(&repo, "newly_staged.txt").is_ok());
        assert!(!repo.join("newly_staged.txt").exists());
        assert!(git_ok(&repo, &["status", "--porcelain"])?.is_empty());

        #[cfg(unix)]
        {
            // Symlink parent escaping outside repo must be rejected and target preserved
            std::os::unix::fs::symlink(&outside, repo.join("escape_dir"))
                .map_err(|e| e.to_string())?;
            assert!(git_discard_path(&repo, "escape_dir/secret.txt").is_err());
            assert!(outside_secret.is_file());

            // Untracked file symlink inside repo unlinks only the symlink, preserving external target
            std::os::unix::fs::symlink(&outside_secret, repo.join("ext_link"))
                .map_err(|e| e.to_string())?;
            assert!(git_discard_path(&repo, "ext_link").is_ok());
            assert!(std::fs::symlink_metadata(repo.join("ext_link")).is_err());
            assert_eq!(
                std::fs::read_to_string(&outside_secret).ok().as_deref(),
                Some("keep-me\n")
            );
        }

        // Negative control: traversal and .git paths rejected
        assert!(git_discard_path(&repo, "../outside/secret.txt").is_err());
        assert!(git_discard_path(&repo, ".git/HEAD").is_err());

        let _ = std::fs::remove_dir_all(&base);
        Ok(())
    }

    #[test]
    fn create_branch_at_creates_branch_from_specified_commit_or_ref() -> Result<(), String> {
        let repo = init_temp_repo("branch-at");
        std::fs::write(repo.join("a.txt"), "v1\n").map_err(|e| e.to_string())?;
        git_ok(&repo, &["add", "a.txt"])?;
        git_ok(&repo, &["commit", "-m", "c1"])?;
        let c1 = git_ok(&repo, &["rev-parse", "HEAD"])?;

        std::fs::write(repo.join("a.txt"), "v2\n").map_err(|e| e.to_string())?;
        git_ok(&repo, &["add", "a.txt"])?;
        git_ok(&repo, &["commit", "-m", "c2"])?;
        let c2 = git_ok(&repo, &["rev-parse", "HEAD"])?;
        assert_ne!(c1, c2);

        // Create and switch to branch from c1
        let created = git_create_branch_at(&repo, "feat/from-c1", Some(&c1));
        assert_eq!(created.ok().as_deref(), Some("feat/from-c1"));
        assert_eq!(
            git_ok(&repo, &["rev-parse", "--abbrev-ref", "HEAD"])?,
            "feat/from-c1"
        );
        assert_eq!(git_ok(&repo, &["rev-parse", "HEAD"])?, c1);

        // Create without checkout from main (c2)
        let no_checkout = create_branch_at(&repo, "feat/from-main", false, Some("main"));
        assert_eq!(no_checkout.ok().as_deref(), Some("feat/from-main"));
        assert_eq!(
            git_ok(&repo, &["rev-parse", "--abbrev-ref", "HEAD"])?,
            "feat/from-c1"
        );
        assert_eq!(git_ok(&repo, &["rev-parse", "feat/from-main"])?, c2);

        // Reject invalid start point flag injection
        assert!(git_create_branch_at(&repo, "feat/bad", Some("--orphan")).is_err());

        let _ = std::fs::remove_dir_all(&repo);
        Ok(())
    }

    #[test]
    fn blame_file_parses_multiline_blame_and_uncommitted_lines() -> Result<(), String> {
        let repo = init_temp_repo("blame-file");
        std::fs::write(repo.join("lib.rs"), "line one\nline two\n").map_err(|e| e.to_string())?;
        git_ok(&repo, &["add", "lib.rs"])?;
        git_ok(&repo, &["commit", "-m", "first commit"])?;
        let c1 = git_ok(&repo, &["rev-parse", "HEAD"])?;

        std::fs::write(repo.join("lib.rs"), "line one\nline two\nline three\n")
            .map_err(|e| e.to_string())?;
        git_ok(&repo, &["add", "lib.rs"])?;
        git_ok(&repo, &["commit", "-m", "second commit"])?;
        let c2 = git_ok(&repo, &["rev-parse", "HEAD"])?;

        // Add an uncommitted fourth line
        std::fs::write(
            repo.join("lib.rs"),
            "line one\nline two\nline three\nline four\n",
        )
        .map_err(|e| e.to_string())?;

        let lines = git_blame_file(&repo, "lib.rs").map_err(|e| e.to_string())?;
        assert_eq!(lines.len(), 4);
        assert_eq!(lines[0].line, 1);
        assert_eq!(lines[0].commit_hash, c1);
        assert_eq!(lines[0].author, "Harpia Test");
        assert_eq!(lines[0].author_mail, "test@getharpia.dev");
        assert_eq!(lines[0].summary, "first commit");
        assert!(!lines[0].uncommitted);

        assert_eq!(lines[2].line, 3);
        assert_eq!(lines[2].commit_hash, c2);
        assert_eq!(lines[2].summary, "second commit");
        assert!(!lines[2].uncommitted);

        assert_eq!(lines[3].line, 4);
        assert!(lines[3].uncommitted);

        let _ = std::fs::remove_dir_all(&repo);
        Ok(())
    }

    #[test]
    fn branch_compare_and_commit_compare_return_accurate_summary_and_entries() -> Result<(), String>
    {
        let repo = init_temp_repo("compare");
        std::fs::write(repo.join("keep.txt"), "a\nb\nc\n").map_err(|e| e.to_string())?;
        std::fs::write(repo.join("drop.txt"), "bye\n").map_err(|e| e.to_string())?;
        std::fs::write(repo.join("move_me.txt"), "unique rename payload line\n")
            .map_err(|e| e.to_string())?;
        git_ok(&repo, &["add", "."])?;
        git_ok(&repo, &["commit", "-m", "root commit"])?;
        let root_sha = git_ok(&repo, &["rev-parse", "HEAD"])?;

        // Root commit compare works cleanly with no parent
        let root_cmp = git_commit_compare(&repo, &root_sha).map_err(|e| e.to_string())?;
        assert_eq!(root_cmp.summary.head_oid, root_sha);
        assert!(root_cmp.summary.merge_base_oid.is_none());
        assert_eq!(root_cmp.summary.commit_count, 1);
        assert_eq!(root_cmp.summary.files_changed, 3);
        assert!(root_cmp.entries.iter().all(|e| e.status == "A"));

        // Feature branch with add, modify, delete, rename across 2 commits
        git_ok(&repo, &["switch", "-c", "feat/compare"])?;
        std::fs::write(repo.join("keep.txt"), "a\nb_mod\nc\nd\n").map_err(|e| e.to_string())?;
        std::fs::remove_file(repo.join("drop.txt")).map_err(|e| e.to_string())?;
        std::fs::rename(repo.join("move_me.txt"), repo.join("moved.txt"))
            .map_err(|e| e.to_string())?;
        git_ok(&repo, &["add", "-A"])?;
        git_ok(&repo, &["commit", "-m", "modify delete rename"])?;
        let c2 = git_ok(&repo, &["rev-parse", "HEAD"])?;

        std::fs::write(repo.join("added.txt"), "new 1\nnew 2\n").map_err(|e| e.to_string())?;
        git_ok(&repo, &["add", "added.txt"])?;
        git_ok(&repo, &["commit", "-m", "add file"])?;
        let head_sha = git_ok(&repo, &["rev-parse", "HEAD"])?;

        // Branch compare: main vs feat/compare
        let br = git_branch_compare(&repo, "main", "feat/compare").map_err(|e| e.to_string())?;
        assert_eq!(br.summary.base_oid, root_sha);
        assert_eq!(br.summary.head_oid, head_sha);
        assert_eq!(
            br.summary.merge_base_oid.as_deref(),
            Some(root_sha.as_str())
        );
        assert_eq!(br.summary.commit_count, 2);
        assert_eq!(br.summary.files_changed, 4);

        let added = br
            .entries
            .iter()
            .find(|e| e.path == "added.txt")
            .ok_or_else(|| "missing added.txt".to_owned())?;
        assert_eq!(added.status, "A");
        assert_eq!(added.additions, 2);
        assert_eq!(added.deletions, 0);

        let modified = br
            .entries
            .iter()
            .find(|e| e.path == "keep.txt")
            .ok_or_else(|| "missing keep.txt".to_owned())?;
        assert_eq!(modified.status, "M");
        assert_eq!(modified.additions, 2);
        assert_eq!(modified.deletions, 1);

        let deleted = br
            .entries
            .iter()
            .find(|e| e.path == "drop.txt")
            .ok_or_else(|| "missing drop.txt".to_owned())?;
        assert_eq!(deleted.status, "D");
        assert_eq!(deleted.deletions, 1);

        let renamed = br
            .entries
            .iter()
            .find(|e| e.path == "moved.txt")
            .ok_or_else(|| "missing moved.txt".to_owned())?;
        assert_eq!(renamed.status, "R");
        assert_eq!(renamed.old_path.as_deref(), Some("move_me.txt"));

        // Non-root commit compare
        let cc = git_commit_compare(&repo, &c2).map_err(|e| e.to_string())?;
        assert_eq!(cc.summary.base_oid, root_sha);
        assert_eq!(cc.summary.head_oid, c2);
        assert_eq!(cc.summary.files_changed, 3);
        assert!(
            cc.entries
                .iter()
                .any(|e| e.path == "moved.txt" && e.old_path.as_deref() == Some("move_me.txt"))
        );

        let _ = std::fs::remove_dir_all(&repo);
        Ok(())
    }

    #[test]
    fn push_defaults_remote_to_origin_when_branch_given_and_supports_force_with_lease()
    -> Result<(), String> {
        let base = std::env::temp_dir().join(format!("harpia-push-{}", Uuid::new_v4()));
        let bare = base.join("origin.git");
        let repo = base.join("work");
        std::fs::create_dir_all(&bare).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&repo).map_err(|e| e.to_string())?;

        git_ok(&bare, &["init", "--bare", "-b", "main"])?;
        git_ok(&repo, &["init", "-b", "main"])?;
        git_ok(&repo, &["config", "user.email", "test@getharpia.dev"])?;
        git_ok(&repo, &["config", "user.name", "Harpia Test"])?;
        git_ok(&repo, &["remote", "add", "origin", &bare.to_string_lossy()])?;

        std::fs::write(repo.join("f.txt"), "one\n").map_err(|e| e.to_string())?;
        git_ok(&repo, &["add", "f.txt"])?;
        git_ok(&repo, &["commit", "-m", "initial"])?;

        // Push with branch specified and remote = None: must push to "origin main"
        assert!(git_push(&repo, None, Some("main"), true).is_ok());
        let remote_head = git_ok(&bare, &["rev-parse", "refs/heads/main"])?;
        assert_eq!(remote_head, git_ok(&repo, &["rev-parse", "HEAD"])?);

        // Amend commit and push with force_with_lease
        std::fs::write(repo.join("f.txt"), "amended\n").map_err(|e| e.to_string())?;
        git_ok(&repo, &["add", "f.txt"])?;
        git_ok(&repo, &["commit", "--amend", "-m", "amended"])?;
        assert!(git_push_with_options(&repo, None, Some("main"), false, true).is_ok());
        assert_eq!(
            git_ok(&bare, &["rev-parse", "refs/heads/main"])?,
            git_ok(&repo, &["rev-parse", "HEAD"])?
        );

        let _ = std::fs::remove_dir_all(&base);
        Ok(())
    }

    #[test]
    fn discover_nested_git_repos_ignores_symlinks_escaping_outside_root() -> Result<(), String> {
        let base = std::env::temp_dir().join(format!("harpia-discover-{}", Uuid::new_v4()));
        let root = base.join("workspace");
        let inside_repo = root.join("packages/inner");
        let outside_repo = base.join("outside_repo");

        std::fs::create_dir_all(&inside_repo).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&outside_repo).map_err(|e| e.to_string())?;
        git_ok(&inside_repo, &["init", "-b", "main"])?;
        git_ok(&outside_repo, &["init", "-b", "main"])?;

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside_repo, root.join("escaped_link"))
                .map_err(|e| e.to_string())?;
        }

        let found = discover_nested_git_repos(&root, 4);
        assert!(
            found.iter().any(|p| p.ends_with("inner")),
            "expected inner repo to be discovered, got {found:?}"
        );
        assert!(
            !found
                .iter()
                .any(|p| p.contains("escaped_link") || p.contains("outside_repo")),
            "symlink escaping outside root must be ignored, got {found:?}"
        );

        let _ = std::fs::remove_dir_all(&base);
        Ok(())
    }

    #[test]
    fn rebase_auto_stash_reads_git_bool_config_and_timeout_kills_hanging_process()
    -> Result<(), String> {
        let repo = init_temp_repo("autostash");
        // Explicitly set false, then true
        git_ok(&repo, &["config", "--local", "rebase.autoStash", "false"])?;
        assert_eq!(git_rebase_auto_stash(&repo).ok(), Some(false));
        git_ok(&repo, &["config", "--local", "rebase.autoStash", "true"])?;
        assert_eq!(git_rebase_auto_stash(&repo).ok(), Some(true));
        git_ok(&repo, &["config", "--local", "--unset", "rebase.autoStash"])?;
        // Unset does not error (returns false unless global config enables it)
        assert!(git_rebase_auto_stash(&repo).is_ok());

        #[cfg(unix)]
        {
            let mut slow_cmd = Command::new("sleep");
            slow_cmd.arg("5");
            let err = wait_output_with_timeout(slow_cmd, Duration::from_millis(80), "test sleep");
            assert!(
                matches!(err, Err(GitWorkflowError::GitFailed(ref msg)) if msg.contains("timed out")),
                "expected timeout error, got {err:?}"
            );
        }

        let _ = std::fs::remove_dir_all(&repo);
        Ok(())
    }

    #[test]
    fn scan_nested_git_repos_finds_nested_repos_skips_heavy_dirs_and_respects_caps()
    -> Result<(), String> {
        let base = std::env::temp_dir().join(format!("harpia-scan-nested-{}", Uuid::new_v4()));
        let parent = base.join("workspace-root");
        let repo_a = parent.join("alpha-api");
        let repo_b = parent.join("Beta-web");
        let repo_c = parent.join("gamma-mobile");
        let ignored_nm = parent.join("node_modules/nested-pkg");
        let outside_repo = base.join("outside-repo");
        let inner_subrepo = repo_a.join("sub-inside-git");

        for dir in [
            &repo_a,
            &repo_b,
            &repo_c,
            &ignored_nm,
            &outside_repo,
            &inner_subrepo,
        ] {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        git_ok(&repo_a, &["init", "-b", "main"])?;
        git_ok(&repo_b, &["init", "-b", "main"])?;
        // Simulate a linked worktree where `.git` is a regular file.
        std::fs::write(repo_c.join(".git"), "gitdir: /tmp/fake-worktree\n")
            .map_err(|e| e.to_string())?;
        git_ok(&ignored_nm, &["init", "-b", "main"])?;
        git_ok(&outside_repo, &["init", "-b", "main"])?;
        git_ok(&inner_subrepo, &["init", "-b", "main"])?;

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside_repo, parent.join("linked-outside"))
                .map_err(|e| e.to_string())?;
        }

        let scan =
            scan_nested_git_repos(&parent, 3, 100, Some(15_000)).map_err(|e| e.to_string())?;
        assert_eq!(scan.selected_path_kind, "non_git_folder");
        assert!(!scan.truncated);
        assert!(!scan.timed_out);
        assert!(!scan.stopped);
        assert_eq!(scan.max_depth, 3);
        assert_eq!(scan.max_repos, 100);
        assert_eq!(scan.timeout_ms, Some(15_000));
        let names: Vec<&str> = scan.repos.iter().map(|r| r.display_name.as_str()).collect();
        assert_eq!(names, vec!["alpha-api", "Beta-web", "gamma-mobile"]);
        assert!(scan.repos.iter().all(|r| r.depth == 1));

        // Capping max_repos to 2 sets truncated = true when a 3rd repo exists.
        let capped = scan_nested_git_repos(&parent, 3, 2, None).map_err(|e| e.to_string())?;
        assert!(capped.truncated);
        assert_eq!(capped.repos.len(), 2);
        assert_eq!(capped.timeout_ms, None);

        // Scanning a direct git repo returns selectedPathKind = "git_repo" and empty repos.
        let direct =
            scan_nested_git_repos(&repo_a, 3, 100, Some(15_000)).map_err(|e| e.to_string())?;
        assert_eq!(direct.selected_path_kind, "git_repo");
        assert!(direct.repos.is_empty());
        assert!(!direct.truncated);
        assert!(!direct.timed_out);

        // Non-directory path returns clean InvalidPath error.
        let regular_file = base.join("plain.txt");
        std::fs::write(&regular_file, "hello").map_err(|e| e.to_string())?;
        assert!(matches!(
            scan_nested_git_repos(&regular_file, 3, 100, Some(15_000)),
            Err(GitWorkflowError::InvalidPath(_))
        ));

        let _ = std::fs::remove_dir_all(&base);
        Ok(())
    }

    #[test]
    fn probe_member_path_distinguishes_git_vs_folder_and_normalizes_remote_identity()
    -> Result<(), String> {
        let base = std::env::temp_dir().join(format!("harpia-probe-member-{}", Uuid::new_v4()));
        let git_dir = base.join("backend");
        let ssh_git_dir = base.join("frontend");
        let plain_dir = base.join("docs");
        std::fs::create_dir_all(&git_dir).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&ssh_git_dir).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&plain_dir).map_err(|e| e.to_string())?;

        git_ok(&git_dir, &["init", "-b", "main"])?;
        git_ok(
            &git_dir,
            &[
                "remote",
                "add",
                "origin",
                "https://github.com/Harpia-Studio/backend.git",
            ],
        )?;

        git_ok(&ssh_git_dir, &["init", "-b", "main"])?;
        git_ok(
            &ssh_git_dir,
            &[
                "remote",
                "add",
                "origin",
                "git@github.com:Harpia-Studio/frontend.git",
            ],
        )?;

        let probed_git = probe_member_path(&git_dir).map_err(|e| e.to_string())?;
        assert_eq!(probed_git.kind, "git");
        assert_eq!(probed_git.display_name, "backend");
        let remote = probed_git
            .git_remote_identity
            .ok_or_else(|| "expected gitRemoteIdentity".to_owned())?;
        assert_eq!(remote.remote_name, "origin");
        assert_eq!(remote.canonical_key, "github.com/Harpia-Studio/backend");
        assert_eq!(
            remote.remote_url,
            "https://github.com/Harpia-Studio/backend.git"
        );

        let probed_ssh = probe_member_path(&ssh_git_dir).map_err(|e| e.to_string())?;
        assert_eq!(probed_ssh.kind, "git");
        assert_eq!(
            probed_ssh
                .git_remote_identity
                .as_ref()
                .map(|r| r.canonical_key.as_str()),
            Some("github.com/Harpia-Studio/frontend")
        );

        let probed_folder = probe_member_path(&plain_dir).map_err(|e| e.to_string())?;
        assert_eq!(probed_folder.kind, "folder");
        assert_eq!(probed_folder.display_name, "docs");
        assert!(probed_folder.git_remote_identity.is_none());

        let _ = std::fs::remove_dir_all(&base);
        Ok(())
    }

    #[test]
    fn get_multi_repo_workspace_status_parses_branch_changes_and_deduplicates() -> Result<(), String>
    {
        let base = std::env::temp_dir().join(format!("harpia-multi-status-{}", Uuid::new_v4()));
        let ws_root = base.join("monospace");
        let bare = base.join("origin-api.git");
        let repo_api = ws_root.join("api");
        let repo_web = ws_root.join("web");
        let repo_ignored = ws_root.join("ignored-sub");

        for dir in [&bare, &repo_api, &repo_web, &repo_ignored] {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        git_ok(&bare, &["init", "--bare", "-b", "main"])?;

        // Set up `api` with upstream ahead=1, a modified tracked file, and an untracked file.
        git_ok(&repo_api, &["init", "-b", "main"])?;
        git_ok(&repo_api, &["config", "user.email", "test@getharpia.dev"])?;
        git_ok(&repo_api, &["config", "user.name", "Harpia Test"])?;
        git_ok(
            &repo_api,
            &["remote", "add", "origin", &bare.to_string_lossy()],
        )?;
        std::fs::write(repo_api.join("server.rs"), "v1\n").map_err(|e| e.to_string())?;
        git_ok(&repo_api, &["add", "server.rs"])?;
        git_ok(&repo_api, &["commit", "-m", "initial"])?;
        git_ok(&repo_api, &["push", "-u", "origin", "main"])?;
        std::fs::write(repo_api.join("server.rs"), "v2\n").map_err(|e| e.to_string())?;
        git_ok(&repo_api, &["add", "server.rs"])?;
        git_ok(&repo_api, &["commit", "-m", "ahead commit"])?;
        // Now make unstaged edit + untracked file.
        std::fs::write(repo_api.join("server.rs"), "v3\n").map_err(|e| e.to_string())?;
        std::fs::write(repo_api.join("scratch.txt"), "temp\n").map_err(|e| e.to_string())?;

        // Set up `web` with a staged file and a renamed staged file.
        git_ok(&repo_web, &["init", "-b", "develop"])?;
        git_ok(&repo_web, &["config", "user.email", "test@getharpia.dev"])?;
        git_ok(&repo_web, &["config", "user.name", "Harpia Test"])?;
        std::fs::write(repo_web.join("old.ts"), "export const x = 1;\n")
            .map_err(|e| e.to_string())?;
        git_ok(&repo_web, &["add", "old.ts"])?;
        git_ok(&repo_web, &["commit", "-m", "init web"])?;
        std::fs::rename(repo_web.join("old.ts"), repo_web.join("new.ts"))
            .map_err(|e| e.to_string())?;
        git_ok(&repo_web, &["add", "-A"])?;

        // Ignored nested repo should be skipped.
        git_ok(&repo_ignored, &["init", "-b", "main"])?;

        let snapshot = get_multi_repo_workspace_status(&MultiRepoStatusRequest {
            workspace_root: ws_root.to_string_lossy().into_owned(),
            explicit_members: Some(vec![ExplicitRepoMemberInput {
                member_id: Some("mem-api".to_owned()),
                root_path: Some(repo_api.to_string_lossy().into_owned()),
                checkout_path: None,
                relative_path: Some("api".to_owned()),
                display_name: Some("api".to_owned()),
                kind: Some("git".to_owned()),
            }]),
            discover_nested: Some(true),
            max_depth: Some(3),
            ignore_relative_paths: Some(vec!["ignored-sub".to_owned()]),
        })
        .map_err(|e| e.to_string())?;

        assert_eq!(snapshot.repositories.len(), 2);
        assert_eq!(snapshot.total_changed_files, 3);
        assert!(snapshot.scanned_at > 0);

        let api_status = snapshot
            .repositories
            .iter()
            .find(|r| r.display_name == "api")
            .ok_or_else(|| "missing api status".to_owned())?;
        assert_eq!(api_status.member_id.as_deref(), Some("mem-api"));
        assert_eq!(api_status.branch.as_deref(), Some("main"));
        assert_eq!(api_status.upstream.as_deref(), Some("origin/main"));
        assert_eq!(api_status.ahead, 1);
        assert_eq!(api_status.behind, 0);
        assert!(api_status.changes.iter().any(|c| {
            c.path == "server.rs"
                && !c.staged
                && c.unstaged
                && !c.untracked
                && c.worktree_status == "M"
        }));
        assert!(api_status.changes.iter().any(|c| {
            c.path == "scratch.txt"
                && !c.staged
                && !c.unstaged
                && c.untracked
                && c.index_status == "?"
        }));

        let web_status = snapshot
            .repositories
            .iter()
            .find(|r| r.display_name == "web")
            .ok_or_else(|| "missing web status".to_owned())?;
        assert_eq!(web_status.branch.as_deref(), Some("develop"));
        assert!(web_status.changes.iter().any(|c| {
            c.path == "new.ts" && c.staged && !c.unstaged && !c.untracked && c.index_status == "R"
        }));

        let _ = std::fs::remove_dir_all(&base);
        Ok(())
    }
}
