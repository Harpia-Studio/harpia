use std::path::Path;
use std::process::Command;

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

fn git_cmd(repo_path: &Path) -> Command {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(repo_path)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never");
    cmd
}

pub fn list_branches(repo_path: &Path) -> Result<Vec<GitBranchInfo>, GitWorkflowError> {
    let out = git_cmd(repo_path)
        .args([
            "for-each-ref",
            "--format=%(HEAD)\t%(refname:short)\t%(upstream:short)\t%(objectname:short)",
            "refs/heads",
        ])
        .output()?;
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
    let mut cmd = git_cmd(repo_path);
    if checkout {
        cmd.args(["switch", "-c", &valid]);
    } else {
        cmd.args(["branch", "--", &valid]);
    }
    let out = cmd.output()?;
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
    let out = git_cmd(repo_path).args(["switch", &valid]).output()?;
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
    let out = git_cmd(repo_path)
        .args(["branch", flag, "--", &valid])
        .output()?;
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
