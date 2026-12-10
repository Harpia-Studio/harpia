use std::path::Path;
use std::process::{Command, Output};
use std::time::Instant;

use harpia_protocol::{TelemetryDomain, TelemetrySource};
use serde::{Deserialize, Serialize};
use thiserror::Error;

const ALLOWED_EXTERNAL_EDITORS: &[&str] = &["code", "cursor", "zed", "subl"];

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

fn run_git_c(repo_path: &Path, args: &[&str]) -> Result<Output, GitWorkflowError> {
    let started_at = Instant::now();
    let subcommand = git_subcommand(args);
    let repo_label = repo_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| repo_path.to_string_lossy().into_owned());
    let result = Command::new("git")
        .arg("-C")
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
        .output();
    let duration_ms = started_at.elapsed().as_secs_f64() * 1000.0;
    match result {
        Ok(out) => {
            // `git check-ignore` exits with code 1 when none of the queried paths are ignored;
            // that is a normal non-error outcome (only exit codes >= 2 indicate a real error).
            let ok = out.status.success()
                || (subcommand == "check-ignore" && out.status.code() == Some(1));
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
                format!("git {subcommand} spawn failed: {err}"),
                serde_json::json!({
                    "subcommand": subcommand,
                    "repo": repo_label,
                }),
            );
            Err(GitWorkflowError::Io(err))
        }
    }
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
    let valid = validate_branch_name(branch)?;
    let out = if checkout {
        run_git_c(repo_path, &["switch", "-c", &valid])?
    } else {
        run_git_c(repo_path, &["branch", "--", &valid])?
    };
    if !out.status.success() {
        return Err(GitWorkflowError::GitFailed(
            String::from_utf8_lossy(&out.stderr).trim().to_owned(),
        ));
    }
    Ok(valid)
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

fn run_git(worktree_path: &Path, args: &[&str]) -> Result<String, GitWorkflowError> {
    let started_at = Instant::now();
    let subcommand = git_subcommand(args);
    let repo_label = worktree_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| worktree_path.to_string_lossy().into_owned());
    let output = Command::new("git")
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
        .current_dir(worktree_path)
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
        .output()
        .map_err(|e| {
            let duration_ms = started_at.elapsed().as_secs_f64() * 1000.0;
            crate::telemetry::global_record_duration(
                TelemetrySource::Backend,
                TelemetryDomain::Git,
                format!("git.{subcommand}"),
                duration_ms,
                false,
                format!("git {subcommand} spawn failed: {e}"),
                serde_json::json!({
                    "subcommand": subcommand,
                    "repo": repo_label,
                }),
            );
            GitWorkflowError::GitFailed(e.to_string())
        })?;
    let duration_ms = started_at.elapsed().as_secs_f64() * 1000.0;
    let ok = output.status.success();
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
                output.status.code()
            )
        },
        serde_json::json!({
            "subcommand": subcommand,
            "exitCode": output.status.code(),
            "repo": repo_label,
        }),
    );
    if !ok {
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
        || trimmed.chars().any(char::is_whitespace)
    {
        return Err(GitWorkflowError::InvalidBranchName(name.to_owned()));
    }
    Ok(trimmed)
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
    let mut args = vec!["push"];
    if set_upstream {
        args.push("-u");
    }
    if let Some(r) = remote {
        args.push(validate_remote_or_ref(r)?);
    }
    if let Some(b) = branch {
        let valid_branch = validate_branch_name(b)?;
        args.push(valid_branch.as_str());
        return run_git(worktree_path, &args);
    }
    run_git(worktree_path, &args)
}

pub fn git_discard_path(worktree_path: &Path, rel_path: &str) -> Result<(), GitWorkflowError> {
    let trimmed = rel_path.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.starts_with('/')
        || trimmed.contains("..")
        || trimmed.contains('\\')
        || std::path::Path::new(trimmed).is_absolute()
    {
        return Err(GitWorkflowError::InvalidPath(rel_path.to_owned()));
    }
    let _ = run_git(worktree_path, &["checkout", "--", trimmed])?;
    Ok(())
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

/// Discovers nested git repositories under `root` up to `max_depth` (skipping node_modules/target/.git).
pub fn discover_nested_git_repos(root: &Path, max_depth: usize) -> Vec<String> {
    fn walk(dir: &Path, depth: usize, max_depth: usize, out: &mut Vec<String>) {
        if depth > max_depth || out.len() >= 128 {
            return;
        }
        if dir.join(".git").exists() {
            out.push(dir.to_string_lossy().into_owned());
            if depth > 0 {
                return;
            }
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_dir() {
                continue;
            }
            let name = entry.file_name();
            let s = name.to_string_lossy();
            if matches!(
                s.as_ref(),
                ".git" | "node_modules" | "target" | "dist" | ".next"
            ) {
                continue;
            }
            walk(&p, depth + 1, max_depth, out);
        }
    }
    let mut repos = Vec::new();
    walk(root, 0, max_depth.min(5), &mut repos);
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
}
