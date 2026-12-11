use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use harpia_protocol::{
    GitBlameInfo, GitChangedFile, GitCommitLogEntry, GitDiffMode, GitDiffResult, GitStatusSummary,
    TelemetryDomain, TelemetrySource,
};
use thiserror::Error;

use crate::git_scheduler::{GitAdmissionScheduler, GitCatFilePool, GitOpClass, GitPriority};

fn git_subcommand<'a>(args: &[&'a str]) -> &'a str {
    args.iter()
        .copied()
        .find(|arg| !arg.starts_with('-'))
        .unwrap_or("unknown")
}

#[derive(Debug, Error)]
pub enum GitError {
    #[error("failed to execute git command: {0}")]
    Spawn(#[from] std::io::Error),
    #[error("git command failed (exit {code:?}): {stderr}")]
    CommandFailed { code: Option<i32>, stderr: String },
    #[error("invalid git ref or branch name '{0}'")]
    InvalidRef(String),
    #[error("git repo lock poisoned")]
    LockPoisoned,
    #[error("git scheduler error: {0}")]
    Scheduler(#[from] crate::git_scheduler::SchedulerError),
}

pub struct GitEngine {
    repo_locks: Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>,
    scheduler: GitAdmissionScheduler,
    cat_file: GitCatFilePool,
}

impl Default for GitEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl std::fmt::Debug for GitEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GitEngine").finish()
    }
}

impl GitEngine {
    pub fn new() -> Self {
        Self {
            repo_locks: Mutex::new(HashMap::new()),
            scheduler: GitAdmissionScheduler::default(),
            cat_file: GitCatFilePool::new(),
        }
    }

    pub fn scheduler(&self) -> &GitAdmissionScheduler {
        &self.scheduler
    }

    pub fn cat_file(&self) -> &GitCatFilePool {
        &self.cat_file
    }

    fn repo_lock(&self, repo_root: &Path) -> Result<Arc<Mutex<()>>, GitError> {
        let key = std::fs::canonicalize(repo_root).unwrap_or_else(|_| repo_root.to_path_buf());
        let mut map = self.repo_locks.lock().map_err(|_| GitError::LockPoisoned)?;
        let lock = map.entry(key).or_insert_with(|| Arc::new(Mutex::new(())));
        Ok(Arc::clone(lock))
    }

    fn run_git_classified(
        &self,
        cwd: &Path,
        args: &[&str],
        class: GitOpClass,
        priority: GitPriority,
    ) -> Result<Output, GitError> {
        let _permit = self.scheduler.acquire(cwd, class, priority)?;
        let started_at = Instant::now();
        let subcommand = git_subcommand(args);
        let is_user_commit = args.first().copied() == Some("commit");
        let mut cmd = Command::new("git");
        cmd.current_dir(cwd)
            .args([
                "-c",
                "core.fsmonitor=false",
                "-c",
                "protocol.ext.allow=never",
                "-c",
                "core.pager=cat",
                "-c",
                "core.editor=false",
            ])
            .env_remove("GIT_EXTERNAL_DIFF")
            .env_remove("GIT_CONFIG_PARAMETERS")
            .env_remove("GIT_CONFIG_COUNT")
            .env_remove("GIT_EXEC_PATH")
            .env_remove("GIT_TEMPLATE_DIR")
            .env_remove("GIT_SSH_COMMAND")
            .env_remove("GIT_ASKPASS")
            .env_remove("SSH_ASKPASS");
        // Neutralize repo-local git hooks on all non-commit internal operations
        // (prevents agent-planted `.git/hooks/*` RCE during status/diff/checkout/fetch/apply).
        if !is_user_commit {
            cmd.args(["-c", "core.hooksPath=/dev/null"]);
        }
        let result = cmd
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GCM_INTERACTIVE", "never")
            .env("LC_ALL", "C")
            .env("LANGUAGE", "en")
            .output();
        let duration_ms = started_at.elapsed().as_secs_f64() * 1000.0;
        let repo_label = cwd
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| cwd.to_string_lossy().into_owned());

        match result {
            Ok(output) => {
                let ok = output.status.success();
                let exit_code = output.status.code();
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
                            "git {subcommand} failed (exit {exit_code:?}) in {duration_ms:.2}ms"
                        )
                    },
                    serde_json::json!({
                        "subcommand": subcommand,
                        "exitCode": exit_code,
                        "repo": repo_label,
                    }),
                );
                if !ok {
                    return Err(GitError::CommandFailed {
                        code: exit_code,
                        stderr: String::from_utf8_lossy(&output.stderr).trim().to_owned(),
                    });
                }
                Ok(output)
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
                Err(GitError::Spawn(err))
            }
        }
    }

    fn run_git(&self, cwd: &Path, args: &[&str]) -> Result<Output, GitError> {
        self.run_git_classified(cwd, args, GitOpClass::General, GitPriority::Interactive)
    }

    fn validate_branch_name(&self, repo_root: &Path, branch: &str) -> Result<(), GitError> {
        let trimmed = branch.trim();
        if trimmed.is_empty() || trimmed.starts_with('-') {
            return Err(GitError::InvalidRef(branch.to_owned()));
        }
        self.run_git(repo_root, &["check-ref-format", "--branch", trimmed])
            .map(|_| ())
            .map_err(|_| GitError::InvalidRef(branch.to_owned()))
    }

    fn validate_ref_arg(reference: &str) -> Result<&str, GitError> {
        let trimmed = reference.trim();
        if trimmed.is_empty() || trimmed.starts_with('-') {
            return Err(GitError::InvalidRef(reference.to_owned()));
        }
        Ok(trimmed)
    }

    pub fn detect_repo_root(&self, path: &Path) -> Option<PathBuf> {
        let out = self.run_git(path, &["rev-parse", "--show-toplevel"]).ok()?;
        let raw = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        if raw.is_empty() {
            None
        } else {
            Some(PathBuf::from(raw))
        }
    }

    pub fn current_branch(&self, path: &Path) -> Result<Option<String>, GitError> {
        match self.run_git(path, &["symbolic-ref", "--short", "HEAD"]) {
            Ok(out) => {
                let name = String::from_utf8_lossy(&out.stdout).trim().to_owned();
                Ok(if name.is_empty() { None } else { Some(name) })
            }
            Err(_) => Ok(None),
        }
    }

    pub fn status(&self, worktree_path: &Path) -> Result<GitStatusSummary, GitError> {
        let out = self.run_git(
            worktree_path,
            &[
                "--no-optional-locks",
                "status",
                "--porcelain=v2",
                "--branch",
                "--untracked-files=normal",
            ],
        )?;
        let text = String::from_utf8_lossy(&out.stdout);
        Ok(parse_status_porcelain_v2(&text))
    }

    pub fn remote_origin_url(&self, worktree_path: &Path) -> Option<String> {
        let out = self
            .run_git(worktree_path, &["remote", "get-url", "origin"])
            .ok()?;
        let url = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        (!url.is_empty()).then_some(url)
    }

    pub fn changed_files(&self, worktree_path: &Path) -> Result<Vec<GitChangedFile>, GitError> {
        let out = self.run_git(
            worktree_path,
            &[
                "--no-optional-locks",
                "status",
                "--porcelain=v2",
                "-z",
                "--untracked-files=all",
            ],
        )?;
        Ok(parse_changed_files_porcelain_v2_z(&out.stdout))
    }

    fn resolve_default_base_ref(&self, worktree_path: &Path) -> Option<String> {
        if let Ok(out) = self.run_git(
            worktree_path,
            &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
        ) {
            let candidate = String::from_utf8_lossy(&out.stdout).trim().to_owned();
            if !candidate.is_empty()
                && self
                    .run_git(worktree_path, &["rev-parse", "--verify", &candidate])
                    .is_ok()
            {
                return Some(candidate);
            }
        }
        // Single git subprocess probe using full refnames to avoid tag/branch ambiguity.
        if let Ok(out) = self.run_git(
            worktree_path,
            &[
                "for-each-ref",
                "--format=%(refname)",
                "refs/heads/main",
                "refs/heads/master",
                "refs/heads/develop",
            ],
        ) {
            let refs: std::collections::HashSet<&str> = String::from_utf8_lossy(&out.stdout)
                .lines()
                .map(str::trim)
                .filter_map(|s| match s {
                    "refs/heads/main" => Some("main"),
                    "refs/heads/master" => Some("master"),
                    "refs/heads/develop" => Some("develop"),
                    _ => None,
                })
                .collect();
            for candidate in ["main", "master", "develop"] {
                if refs.contains(candidate) {
                    return Some(candidate.to_owned());
                }
            }
        }
        if self
            .run_git(worktree_path, &["rev-parse", "--verify", "HEAD"])
            .is_ok()
        {
            return Some("HEAD".to_owned());
        }
        None
    }

    pub fn diff(
        &self,
        worktree_path: &Path,
        relative_path: Option<&str>,
        mode: GitDiffMode,
        base_ref: Option<&str>,
    ) -> Result<GitDiffResult, GitError> {
        const MAX_DIFF_BYTES: usize = 2 * 1024 * 1024;
        let mut args: Vec<String> = vec![
            "--no-optional-locks".to_owned(),
            "diff".to_owned(),
            "--no-color".to_owned(),
        ];
        match mode {
            GitDiffMode::Uncommitted => {}
            GitDiffMode::Staged => args.push("--cached".to_owned()),
            GitDiffMode::Branch => {
                let resolved_base = match base_ref.map(str::trim).filter(|s| !s.is_empty()) {
                    Some(explicit) => Self::validate_ref_arg(explicit)?.to_owned(),
                    None => match self.resolve_default_base_ref(worktree_path) {
                        Some(r) => r,
                        None => {
                            return Ok(GitDiffResult {
                                diff: String::new(),
                                truncated: false,
                                total_bytes: 0,
                            });
                        }
                    },
                };
                if resolved_base.contains("..")
                    || resolved_base
                        .chars()
                        .any(|c| c.is_whitespace() || c.is_control())
                {
                    return Err(GitError::InvalidRef(resolved_base));
                }
                args.push(format!("{resolved_base}...HEAD"));
            }
        }
        if let Some(rel) = relative_path.map(str::trim).filter(|s| !s.is_empty()) {
            args.push("--".to_owned());
            args.push(rel.to_owned());
        } else {
            args.push("--".to_owned());
        }
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let out = self.run_git(worktree_path, &arg_refs)?;
        let total_bytes = u64::try_from(out.stdout.len()).unwrap_or(u64::MAX);
        let truncated = out.stdout.len() > MAX_DIFF_BYTES;
        let slice = if truncated {
            let mut end = MAX_DIFF_BYTES;
            while end > 0 && (out.stdout[end] & 0xC0) == 0x80 {
                end -= 1;
            }
            &out.stdout[..end]
        } else {
            &out.stdout
        };
        Ok(GitDiffResult {
            diff: String::from_utf8_lossy(slice).into_owned(),
            truncated,
            total_bytes,
        })
    }

    /// Reads a file's contents at a Git revision (`HEAD`, `:0` index, or validated ref) for side-by-side diffs.
    pub fn read_blob_at_ref(
        &self,
        worktree_path: &Path,
        rev: &str,
        relative_path: &str,
    ) -> Result<(String, bool, bool), GitError> {
        const MAX_BLOB_BYTES: usize = 2 * 1024 * 1024;
        let clean_rel = relative_path.trim().replace('\\', "/");
        if clean_rel.is_empty()
            || clean_rel.starts_with('/')
            || clean_rel.starts_with('-')
            || clean_rel.split('/').any(|seg| seg == "..")
        {
            return Err(GitError::InvalidRef(clean_rel));
        }
        let spec = if rev == ":0" {
            format!(":0:{clean_rel}")
        } else {
            let valid_rev = Self::validate_ref_arg(rev)?;
            format!("{valid_rev}:{clean_rel}")
        };
        let out = match self.run_git(worktree_path, &["--no-optional-locks", "show", &spec]) {
            Ok(o) => o,
            Err(_) => return Ok((String::new(), false, false)),
        };
        let check_len = out.stdout.len().min(8192);
        let is_binary = out.stdout[..check_len].contains(&0);
        if is_binary {
            return Ok((String::new(), true, true));
        }
        let slice = if out.stdout.len() > MAX_BLOB_BYTES {
            let mut end = MAX_BLOB_BYTES;
            while end > 0 && (out.stdout[end] & 0xC0) == 0x80 {
                end -= 1;
            }
            &out.stdout[..end]
        } else {
            &out.stdout
        };
        Ok((String::from_utf8_lossy(slice).into_owned(), false, true))
    }

    pub fn stage_files(
        &self,
        worktree_path: &Path,
        paths: &[String],
        unstage: bool,
    ) -> Result<(), GitError> {
        let clean_paths: Vec<&str> = paths
            .iter()
            .map(|p| p.trim())
            .filter(|s| !s.is_empty())
            .collect();
        if clean_paths.is_empty() {
            return Ok(());
        }
        let lock = self.repo_lock(worktree_path)?;
        let _guard = lock.lock().map_err(|_| GitError::LockPoisoned)?;
        if unstage {
            // Works on both normal and unborn HEAD branches.
            let has_head = self
                .run_git(worktree_path, &["rev-parse", "--verify", "HEAD"])
                .is_ok();
            let mut args: Vec<&str> = if has_head {
                vec!["reset", "HEAD", "--"]
            } else {
                vec!["rm", "-r", "--cached", "--"]
            };
            args.extend(clean_paths);
            self.run_git(worktree_path, &args)?;
        } else {
            let mut args: Vec<&str> = vec!["add", "--"];
            args.extend(clean_paths);
            self.run_git(worktree_path, &args)?;
        }
        Ok(())
    }

    pub fn commit(
        &self,
        worktree_path: &Path,
        message: &str,
        amend: bool,
    ) -> Result<String, GitError> {
        let trimmed = message.trim();
        if trimmed.is_empty() {
            return Err(GitError::InvalidRef(
                "commit message cannot be empty".to_owned(),
            ));
        }
        let lock = self.repo_lock(worktree_path)?;
        let _guard = lock.lock().map_err(|_| GitError::LockPoisoned)?;
        let mut args = vec!["commit"];
        if amend {
            args.push("--amend");
        }
        args.push("-m");
        args.push(trimmed);
        self.run_git(worktree_path, &args)?;
        let hash_out = self.run_git(worktree_path, &["rev-parse", "HEAD"])?;
        Ok(String::from_utf8_lossy(&hash_out.stdout).trim().to_owned())
    }

    pub fn commit_log(
        &self,
        worktree_path: &Path,
        limit: u32,
    ) -> Result<Vec<GitCommitLogEntry>, GitError> {
        let cap = limit.clamp(1, 200);
        let cap_str = cap.to_string();
        let out = match self.run_git(
            worktree_path,
            &[
                "--no-optional-locks",
                "log",
                "-n",
                &cap_str,
                "--date=iso-strict",
                "--format=%H%x1f%h%x1f%P%x1f%an%x1f%ad%x1f%s%x1f%D",
            ],
        ) {
            Ok(out) => out,
            Err(GitError::CommandFailed { .. })
                if self
                    .run_git(worktree_path, &["rev-parse", "--verify", "HEAD"])
                    .is_err() =>
            {
                return Ok(Vec::new());
            }
            Err(err) => return Err(err),
        };
        let text = String::from_utf8_lossy(&out.stdout);
        let mut entries = Vec::new();
        for line in text.lines() {
            let cols: Vec<&str> = line.split('\x1f').collect();
            if cols.len() < 7 {
                continue;
            }
            let parents = cols[2].split_whitespace().map(ToOwned::to_owned).collect();
            let refs = cols[6]
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .collect();
            entries.push(GitCommitLogEntry {
                hash: cols[0].to_owned(),
                short_hash: cols[1].to_owned(),
                parents,
                author: cols[3].to_owned(),
                date_iso: cols[4].to_owned(),
                subject: cols[5].to_owned(),
                refs,
            });
        }
        Ok(entries)
    }

    /// Captures a serialized, scheduler-admitted checkpoint snapshot (`HEAD` SHA + binary diff).
    /// Rejects unborn repositories that have no base commit.
    pub fn capture_checkpoint_snapshot(
        &self,
        worktree_path: &Path,
        max_diff_bytes: usize,
    ) -> Result<(String, Vec<u8>), GitError> {
        let lock = self.repo_lock(worktree_path)?;
        let _guard = lock.lock().map_err(|_| GitError::LockPoisoned)?;
        let head_out = self
            .run_git(worktree_path, &["rev-parse", "--verify", "HEAD"])
            .map_err(|_| {
                GitError::InvalidRef("cannot capture checkpoint on unborn repository".to_owned())
            })?;
        let head_commit = String::from_utf8_lossy(&head_out.stdout).trim().to_owned();
        if head_commit.is_empty() {
            return Err(GitError::InvalidRef(
                "cannot capture checkpoint on unborn repository".to_owned(),
            ));
        }
        let diff_out = self.run_git(
            worktree_path,
            &["--no-optional-locks", "diff", "HEAD", "--binary"],
        )?;
        if diff_out.stdout.len() > max_diff_bytes {
            return Err(GitError::InvalidRef(format!(
                "working tree diff exceeds {} MiB checkpoint cap",
                max_diff_bytes / (1024 * 1024)
            )));
        }
        Ok((head_commit, diff_out.stdout))
    }

    /// Restores a checkpoint snapshot under `repo_lock` and `cat_file.suspend_repo`,
    /// taking an automatic pre-restore rollback snapshot so a failed `git apply` never
    /// leaves the worktree with irreversibly lost changes.
    pub fn restore_checkpoint_snapshot(
        &self,
        worktree_path: &Path,
        head_commit: &str,
        diff_blob: &[u8],
        scratch_dir: &Path,
    ) -> Result<(), GitError> {
        let valid_head = Self::validate_ref_arg(head_commit)?;
        let lock = self.repo_lock(worktree_path)?;
        let _guard = lock.lock().map_err(|_| GitError::LockPoisoned)?;
        let _suspend = self.cat_file.suspend_repo(worktree_path)?;

        // Capture rollback state before mutating HEAD.
        let prev_head = self
            .run_git(worktree_path, &["rev-parse", "--verify", "HEAD"])
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
            .filter(|s| !s.is_empty());
        let prev_diff = if prev_head.is_some() {
            self.run_git(
                worktree_path,
                &["--no-optional-locks", "diff", "HEAD", "--binary"],
            )
            .ok()
            .map(|o| o.stdout)
            .unwrap_or_default()
        } else {
            Vec::new()
        };

        self.run_git(worktree_path, &["reset", "--hard", valid_head])?;

        if !diff_blob.is_empty() {
            // Clean post-checkpoint untracked files that could collide with newly added files in the patch.
            let _ = self.run_git(worktree_path, &["clean", "-fd"]);
            let patch_path = scratch_dir.join(format!(
                ".harpia-ckpt-{}.patch",
                uuid::Uuid::new_v4().simple()
            ));
            write_private_patch_file(&patch_path, diff_blob)?;
            let patch_str = patch_path.to_string_lossy().into_owned();
            let apply_res = self.run_git(
                worktree_path,
                &["apply", "--whitespace=nowarn", "--", &patch_str],
            );
            wipe_and_remove_file(&patch_path, diff_blob.len());

            if let Err(err) = apply_res {
                // Roll back to pre-restore state so working-tree changes are not lost.
                if let Some(ref old_head) = prev_head {
                    let _ = self.run_git(worktree_path, &["reset", "--hard", old_head]);
                    if !prev_diff.is_empty() {
                        let rb_path = scratch_dir.join(format!(
                            ".harpia-ckpt-rb-{}.patch",
                            uuid::Uuid::new_v4().simple()
                        ));
                        if write_private_patch_file(&rb_path, &prev_diff).is_ok() {
                            let rb_str = rb_path.to_string_lossy().into_owned();
                            let _ = self.run_git(
                                worktree_path,
                                &["apply", "--whitespace=nowarn", "--", &rb_str],
                            );
                            wipe_and_remove_file(&rb_path, prev_diff.len());
                        }
                    }
                }
                return Err(err);
            }
        }
        Ok(())
    }

    pub fn blame_line(
        &self,
        worktree_path: &Path,
        relative_path: &str,
        line: u32,
    ) -> Result<GitBlameInfo, GitError> {
        let line_num = line.max(1);
        let range = format!("{line_num},{line_num}");
        let out = self.run_git(
            worktree_path,
            &[
                "--no-optional-locks",
                "blame",
                "--porcelain",
                "-L",
                &range,
                "--",
                relative_path.trim(),
            ],
        )?;
        let text = String::from_utf8_lossy(&out.stdout);
        let mut commit_hash = String::new();
        let mut author = String::new();
        let mut summary = String::new();
        for (idx, l) in text.lines().enumerate() {
            if idx == 0 {
                commit_hash = l.split_whitespace().next().unwrap_or("").to_owned();
            } else if let Some(a) = l.strip_prefix("author ") {
                author = a.to_owned();
            } else if let Some(s) = l.strip_prefix("summary ") {
                summary = s.to_owned();
            }
        }
        Ok(GitBlameInfo {
            commit_hash,
            author,
            summary,
            line: line_num,
        })
    }

    /// O(1) filesystem detection of whether a worktree uses sparse checkout.
    pub fn is_sparse_worktree(worktree_path: &Path) -> bool {
        let dot_git = worktree_path.join(".git");
        let git_dir = if dot_git.is_dir() {
            dot_git
        } else if dot_git.is_file() {
            let Ok(content) = std::fs::read_to_string(&dot_git) else {
                return false;
            };
            let Some(raw) = content.trim().strip_prefix("gitdir:") else {
                return false;
            };
            let p = PathBuf::from(raw.trim());
            if p.is_absolute() {
                p
            } else {
                worktree_path.join(p)
            }
        } else {
            return false;
        };
        git_dir.join("info").join("sparse-checkout").is_file()
    }

    pub fn create_worktree(
        &self,
        repo_root: &Path,
        worktree_path: &Path,
        branch: &str,
        base_ref: Option<&str>,
        sparse_paths: Option<&[String]>,
    ) -> Result<(), GitError> {
        let branch = branch.trim();
        self.validate_branch_name(repo_root, branch)?;
        let validated_base = match base_ref {
            Some(raw) if !raw.trim().is_empty() => Some(Self::validate_ref_arg(raw)?),
            _ => None,
        };

        let lock = self.repo_lock(repo_root)?;
        let _guard = lock.lock().map_err(|_| GitError::LockPoisoned)?;
        let _maint_pause = self.scheduler.pause_ref_maintenance(repo_root)?;

        if let Some(parent) = worktree_path.parent() {
            std::fs::create_dir_all(parent)?;
        }

        let wt_str = worktree_path.to_string_lossy().into_owned();
        let has_sparse = sparse_paths.is_some_and(|p| !p.is_empty());

        let mut args: Vec<&str> = vec!["worktree", "add", "--no-track"];
        if has_sparse {
            args.push("--no-checkout");
        }
        args.push("-b");
        args.push(branch);
        args.push("--");
        args.push(&wt_str);
        if let Some(base) = validated_base {
            args.push(base);
        }

        self.run_git_classified(
            repo_root,
            &args,
            GitOpClass::Checkout,
            GitPriority::Interactive,
        )?;

        if let Some(paths) = sparse_paths
            && !paths.is_empty()
        {
            let sparse_res = (|| -> Result<(), GitError> {
                self.run_git_classified(
                    worktree_path,
                    &["sparse-checkout", "init", "--cone"],
                    GitOpClass::Checkout,
                    GitPriority::Interactive,
                )?;
                let mut set_args: Vec<&str> = vec!["sparse-checkout", "set", "--"];
                for p in paths {
                    set_args.push(p.as_str());
                }
                self.run_git_classified(
                    worktree_path,
                    &set_args,
                    GitOpClass::Checkout,
                    GitPriority::Interactive,
                )?;
                self.run_git_classified(
                    worktree_path,
                    &["checkout"],
                    GitOpClass::Checkout,
                    GitPriority::Interactive,
                )?;
                Ok(())
            })();

            if let Err(err) = sparse_res {
                let _ = self.run_git(repo_root, &["worktree", "remove", "--force", "--", &wt_str]);
                let _ = self.run_git(repo_root, &["branch", "-D", "--", branch]);
                return Err(err);
            }
        }

        if let Some(base) = validated_base {
            let cfg_key = format!("branch.{branch}.base");
            let _ = self.run_git(repo_root, &["config", "--local", "--", &cfg_key, base]);
        }
        let _ = self.run_git(
            worktree_path,
            &["config", "--local", "push.autoSetupRemote", "true"],
        );

        Ok(())
    }

    /// Symlinks `shared_dirs` (e.g., `.cache`, `node_modules`) and copies `include_files`
    /// from `repo_root` into `worktree_path`, strictly rejecting any relative traversal outside roots.
    pub fn apply_shared_directories_and_includes(
        repo_root: &Path,
        worktree_path: &Path,
        shared_dirs: &[String],
        include_files: &[String],
    ) -> Result<(), GitError> {
        let allowed_src = vec![repo_root.to_path_buf()];
        let allowed_dst = vec![worktree_path.to_path_buf()];

        for rel in shared_dirs {
            let trimmed = rel.trim();
            if trimmed.is_empty()
                || Path::new(trimmed)
                    .components()
                    .any(|c| c.as_os_str() == ".git")
            {
                continue;
            }
            let src =
                crate::fs_guard::resolve_authorized_path(&allowed_src, &repo_root.join(trimmed))
                    .map_err(|e| GitError::InvalidRef(e.to_string()))?;
            if !src.is_dir() {
                continue;
            }
            let dst = crate::fs_guard::resolve_authorized_path(
                &allowed_dst,
                &worktree_path.join(trimmed),
            )
            .map_err(|e| GitError::InvalidRef(e.to_string()))?;
            if dst.exists() || std::fs::symlink_metadata(&dst).is_ok() {
                continue;
            }
            if let Some(parent) = dst.parent() {
                std::fs::create_dir_all(parent)?;
            }
            link_directory(&src, &dst)?;
        }

        for rel in include_files {
            let trimmed = rel.trim();
            if trimmed.is_empty()
                || Path::new(trimmed)
                    .components()
                    .any(|c| c.as_os_str() == ".git")
            {
                continue;
            }
            let src =
                crate::fs_guard::resolve_authorized_path(&allowed_src, &repo_root.join(trimmed))
                    .map_err(|e| GitError::InvalidRef(e.to_string()))?;
            if !src.is_file() {
                continue;
            }
            let dst = crate::fs_guard::resolve_authorized_path(
                &allowed_dst,
                &worktree_path.join(trimmed),
            )
            .map_err(|e| GitError::InvalidRef(e.to_string()))?;
            if let Some(parent) = dst.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::copy(&src, &dst)?;
        }

        Ok(())
    }

    pub fn remove_worktree(
        &self,
        repo_root: &Path,
        worktree_path: &Path,
        force: bool,
        delete_branch: Option<&str>,
    ) -> Result<(), GitError> {
        let lock = self.repo_lock(repo_root)?;
        let _guard = lock.lock().map_err(|_| GitError::LockPoisoned)?;
        let _maint_pause = self.scheduler.pause_ref_maintenance(repo_root)?;
        let _cat_suspend = self.cat_file.suspend_repo(repo_root)?;
        let _wt_cat_suspend = self.cat_file.suspend_repo(worktree_path)?;

        let wt_str = worktree_path.to_string_lossy().into_owned();
        let path_exists = std::fs::symlink_metadata(worktree_path).is_ok();

        if repo_root.is_dir() {
            if path_exists {
                let mut args = vec!["worktree", "remove"];
                if force {
                    args.push("--force");
                }
                args.push("--");
                args.push(&wt_str);
                if let Err(err) = self.run_git_classified(
                    repo_root,
                    &args,
                    GitOpClass::Checkout,
                    GitPriority::Interactive,
                ) {
                    if force {
                        remove_path_force(worktree_path)?;
                    } else {
                        return Err(err);
                    }
                }
            }
            let _ = self.run_git(repo_root, &["worktree", "prune"]);

            if let Some(branch) = delete_branch
                && !branch.trim().is_empty()
                && !branch.trim().starts_with('-')
            {
                let flag = if force { "-D" } else { "-d" };
                let _ = self.run_git(repo_root, &["branch", flag, "--", branch.trim()]);
            }
        } else if force && path_exists {
            remove_path_force(worktree_path)?;
        } else if path_exists {
            return Err(GitError::CommandFailed {
                code: None,
                stderr: format!("repository root '{}' no longer exists", repo_root.display()),
            });
        }

        Ok(())
    }
}

fn link_directory(src: &Path, dst: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(src, dst)
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_dir(src, dst)
    }
}

fn write_private_patch_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(path)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    Ok(())
}

fn wipe_and_remove_file(path: &Path, len: usize) {
    use std::io::Write as _;
    let is_regular_non_symlink = std::fs::symlink_metadata(path)
        .map(|m| !m.file_type().is_symlink() && m.file_type().is_file())
        .unwrap_or(false);
    if is_regular_non_symlink && let Ok(mut f) = std::fs::OpenOptions::new().write(true).open(path)
    {
        let actual_len = f
            .metadata()
            .ok()
            .and_then(|m| usize::try_from(m.len()).ok())
            .unwrap_or(0);
        let total = len.max(actual_len);
        let zeros = vec![0u8; total.min(64 * 1024)];
        let mut remaining = total;
        while remaining > 0 {
            let chunk = remaining.min(zeros.len());
            if f.write_all(&zeros[..chunk]).is_err() {
                break;
            }
            remaining -= chunk;
        }
        let _ = f.sync_all();
    }
    let _ = std::fs::remove_file(path);
}

fn remove_path_force(path: &Path) -> Result<(), GitError> {
    let meta = std::fs::symlink_metadata(path)?;
    if meta.file_type().is_symlink() || meta.is_file() {
        std::fs::remove_file(path)?;
    } else {
        std::fs::remove_dir_all(path)?;
    }
    Ok(())
}

/// Pure parser for `git status --porcelain=v2 --branch`.
pub fn parse_status_porcelain_v2(output: &str) -> GitStatusSummary {
    let mut branch: Option<String> = None;
    let mut detached = false;
    let mut ahead: u32 = 0;
    let mut behind: u32 = 0;
    let mut staged: u32 = 0;
    let mut unstaged: u32 = 0;
    let mut untracked: u32 = 0;

    for line in output.lines() {
        if let Some(head) = line.strip_prefix("# branch.head ") {
            if head == "(detached)" || head == "(unknown)" {
                detached = true;
                branch = None;
            } else {
                branch = Some(head.to_owned());
            }
        } else if let Some(ab) = line.strip_prefix("# branch.ab ") {
            for token in ab.split_whitespace() {
                if let Some(a) = token.strip_prefix('+') {
                    ahead = a.parse::<u32>().unwrap_or(0);
                } else if let Some(b) = token.strip_prefix('-') {
                    behind = b.parse::<u32>().unwrap_or(0);
                }
            }
        } else if line.starts_with("? ") {
            untracked = untracked.saturating_add(1);
        } else if line.starts_with("u ") {
            unstaged = unstaged.saturating_add(1);
        } else if (line.starts_with("1 ") || line.starts_with("2 "))
            && let Some(xy) = line.split_whitespace().nth(1)
        {
            let bytes = xy.as_bytes();
            if bytes.first().is_some_and(|&c| c != b'.') {
                staged = staged.saturating_add(1);
            }
            if bytes.get(1).is_some_and(|&c| c != b'.') {
                unstaged = unstaged.saturating_add(1);
            }
        }
    }

    let dirty = staged > 0 || unstaged > 0 || untracked > 0;
    GitStatusSummary {
        branch,
        detached,
        ahead,
        behind,
        staged,
        unstaged,
        untracked,
        dirty,
    }
}

/// Parses NUL-delimited `git status --porcelain=v2 -z` (immune to C-quoting & non-ASCII escapes).
pub fn parse_changed_files_porcelain_v2_z(output: &[u8]) -> Vec<GitChangedFile> {
    let mut files = Vec::new();
    let mut iter = output.split(|&b| b == 0).filter(|s| !s.is_empty());
    while let Some(rec) = iter.next() {
        let line = String::from_utf8_lossy(rec);
        if let Some(path) = line.strip_prefix("? ") {
            files.push(GitChangedFile {
                relative_path: path.to_owned(),
                old_path: None,
                status: "untracked".to_owned(),
                staged: false,
                unstaged: false,
                untracked: true,
                conflicted: false,
            });
        } else if line.starts_with("u ") {
            if let Some(path) = line.splitn(11, ' ').nth(10) {
                files.push(GitChangedFile {
                    relative_path: path.to_owned(),
                    old_path: None,
                    status: "conflict".to_owned(),
                    staged: false,
                    unstaged: true,
                    untracked: false,
                    conflicted: true,
                });
            }
        } else if line.starts_with("1 ") {
            let parts: Vec<&str> = line.splitn(9, ' ').collect();
            if parts.len() == 9 {
                let xy = parts[1].as_bytes();
                let staged = xy.first().is_some_and(|&c| c != b'.');
                let unstaged = xy.get(1).is_some_and(|&c| c != b'.');
                files.push(GitChangedFile {
                    relative_path: parts[8].to_owned(),
                    old_path: None,
                    status: parts[1].to_owned(),
                    staged,
                    unstaged,
                    untracked: false,
                    conflicted: false,
                });
            }
        } else if line.starts_with("2 ") {
            let parts: Vec<&str> = line.splitn(10, ' ').collect();
            let orig_path = iter
                .next()
                .map(|b| String::from_utf8_lossy(b).into_owned())
                .filter(|s| !s.is_empty());
            if parts.len() == 10 {
                let xy = parts[1].as_bytes();
                let staged = xy.first().is_some_and(|&c| c != b'.');
                let unstaged = xy.get(1).is_some_and(|&c| c != b'.');
                files.push(GitChangedFile {
                    relative_path: parts[9].to_owned(),
                    old_path: orig_path,
                    status: parts[1].to_owned(),
                    staged,
                    unstaged,
                    untracked: false,
                    conflicted: false,
                });
            }
        }
    }
    files
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_porcelain_v2_branch_counts_unmerged_and_detached_state() {
        let sample = "\
# branch.oid 1234567890abcdef
# branch.head feat/m1
# branch.upstream origin/feat/m1
# branch.ab +3 -1
1 M. N... 100644 100644 100644 aaa bbb src/lib.rs
1 .M N... 100644 100644 100644 aaa bbb src/main.rs
1 MM N... 100644 100644 100644 aaa bbb Cargo.toml
u UU N... 100644 100644 100644 100644 aaa bbb ccc conflict.rs
? untracked.txt
";
        let summary = parse_status_porcelain_v2(sample);
        assert_eq!(summary.branch.as_deref(), Some("feat/m1"));
        assert!(!summary.detached);
        assert_eq!(summary.ahead, 3);
        assert_eq!(summary.behind, 1);
        assert_eq!(summary.staged, 2);
        assert_eq!(summary.unstaged, 3);
        assert_eq!(summary.untracked, 1);
        assert!(summary.dirty);

        for head_line in ["# branch.head (detached)\n", "# branch.head (unknown)\n"] {
            let detached_summary = parse_status_porcelain_v2(head_line);
            assert!(detached_summary.detached);
            assert_eq!(detached_summary.branch, None);
            assert!(!detached_summary.dirty);
        }
    }

    #[test]
    fn real_git_repo_worktree_sparse_shared_dirs_and_remove_roundtrip() {
        let base = std::env::temp_dir().join(format!("harpia-git-it-{}", uuid::Uuid::new_v4()));
        let repo = base.join("repo");
        let wt = base.join("wt-feat");
        let _ = std::fs::create_dir_all(repo.join("packages/a"));
        let _ = std::fs::create_dir_all(repo.join("packages/b"));
        let _ = std::fs::create_dir_all(repo.join(".shared-cache"));
        let _ = std::fs::write(repo.join(".shared-cache/item.bin"), b"cached");
        let _ = std::fs::write(repo.join(".env.local"), "PORT=3000\n");

        let init = Command::new("git")
            .current_dir(&repo)
            .args(["init", "-b", "main"])
            .output();
        assert!(init.is_ok_and(|o| o.status.success()));

        let _ = Command::new("git")
            .current_dir(&repo)
            .args(["config", "user.email", "test@getharpia.dev"])
            .output();
        let _ = Command::new("git")
            .current_dir(&repo)
            .args(["config", "user.name", "Harpia Test"])
            .output();
        let _ = std::fs::write(repo.join("README.md"), "# demo\n");
        let _ = std::fs::write(repo.join("packages/a/a.txt"), "a\n");
        let _ = std::fs::write(repo.join("packages/b/b.txt"), "b\n");
        let _ = Command::new("git")
            .current_dir(&repo)
            .args(["add", "README.md", "packages"])
            .output();
        let commit = Command::new("git")
            .current_dir(&repo)
            .args(["commit", "-m", "init"])
            .output();
        assert!(commit.is_ok_and(|o| o.status.success()));

        let engine = GitEngine::new();
        assert!(engine.detect_repo_root(&repo).is_some());

        // Negative control: leading-dash option injection rejected
        assert!(matches!(
            engine.create_worktree(&repo, &wt, "--detach", Some("main"), None),
            Err(GitError::InvalidRef(_))
        ));

        // Sparse checkout worktree + O(1) FS sparse detection
        assert!(
            engine
                .create_worktree(
                    &repo,
                    &wt,
                    "feat/sparse",
                    Some("main"),
                    Some(&["packages/a".to_owned()])
                )
                .is_ok()
        );
        assert!(GitEngine::is_sparse_worktree(&wt));
        assert!(wt.join("packages/a/a.txt").is_file());
        assert!(!wt.join("packages/b/b.txt").exists());

        // Shared directories + include files
        assert!(
            GitEngine::apply_shared_directories_and_includes(
                &repo,
                &wt,
                &[".shared-cache".to_owned()],
                &[".env.local".to_owned()],
            )
            .is_ok()
        );
        assert!(wt.join(".shared-cache/item.bin").is_file());
        assert!(wt.join(".env.local").is_file());
        // Traversal in shared_dirs rejected
        assert!(
            GitEngine::apply_shared_directories_and_includes(
                &repo,
                &wt,
                &["../escape".to_owned()],
                &[],
            )
            .is_err()
        );

        let _ = std::fs::write(wt.join("dirty.txt"), "uncommitted");
        assert!(
            engine
                .remove_worktree(&repo, &wt, false, Some("feat/sparse"))
                .is_err()
        );
        assert!(
            engine
                .remove_worktree(&repo, &wt, true, Some("feat/sparse"))
                .is_ok()
        );
        assert!(!wt.exists());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn git_stage_diff_commit_log_blame_and_unborn_repo_work_end_to_end() {
        let base = std::env::temp_dir().join(format!("harpia-git-m3-{}", uuid::Uuid::new_v4()));
        let _ = std::fs::create_dir_all(&base);
        let _ = Command::new("git")
            .current_dir(&base)
            .args(["init", "-b", "main"])
            .output();
        let _ = Command::new("git")
            .current_dir(&base)
            .args(["config", "user.email", "m3@getharpia.dev"])
            .output();
        let _ = Command::new("git")
            .current_dir(&base)
            .args(["config", "user.name", "Harpia M3"])
            .output();

        let engine = GitEngine::new();
        // Unborn repo: commit_log returns empty Vec instead of erroring
        assert!(engine.commit_log(&base, 10).is_ok_and(|l| l.is_empty()));

        // Stage & unstage on unborn HEAD with space + non-ASCII filename
        let special = "café note.txt";
        let _ = std::fs::write(base.join(special), "line one\n");
        let changed = engine.changed_files(&base);
        assert!(changed.is_ok_and(|f| f.iter().any(|x| x.relative_path == special && x.untracked)));

        assert!(
            engine
                .stage_files(&base, &[special.to_owned()], false)
                .is_ok()
        );
        assert!(
            engine
                .stage_files(&base, &[special.to_owned()], true)
                .is_ok()
        );
        assert!(
            engine
                .stage_files(&base, &[special.to_owned()], false)
                .is_ok()
        );

        // Empty commit message rejected
        assert!(matches!(
            engine.commit(&base, "   ", false),
            Err(GitError::InvalidRef(_))
        ));

        let hash = engine.commit(&base, "feat: add special file", false);
        assert!(hash.is_ok());

        // Modify file and verify uncommitted diff, commit log, and blame
        let _ = std::fs::write(base.join(special), "line one\nline two\n");
        let diff = engine.diff(&base, Some(special), GitDiffMode::Uncommitted, None);
        assert!(diff.is_ok_and(|d| d.diff.contains("+line two")));

        let log = engine.commit_log(&base, 10);
        assert!(log.is_ok_and(|l| l.len() == 1 && l[0].subject == "feat: add special file"));

        let blame = engine.blame_line(&base, special, 1);
        assert!(blame.is_ok_and(|b| b.author == "Harpia M3" && b.line == 1));

        // Checkpoint capture rejects unborn repos; restore rolls back cleanly on corrupt patch
        let unborn = std::env::temp_dir().join(format!("harpia-unborn-{}", uuid::Uuid::new_v4()));
        let _ = std::fs::create_dir_all(&unborn);
        let _ = Command::new("git")
            .current_dir(&unborn)
            .args(["init", "-b", "main"])
            .output();
        assert!(matches!(
            engine.capture_checkpoint_snapshot(&unborn, 1024 * 1024),
            Err(GitError::InvalidRef(_))
        ));
        let _ = std::fs::remove_dir_all(&unborn);

        let snap = engine.capture_checkpoint_snapshot(&base, 1024 * 1024);
        assert!(snap.is_ok());
        if let Ok((head_sha, _diff)) = snap {
            // Corrupt patch must fail AND roll back to current working-tree content ("line one\nline two\n")
            let bad_restore =
                engine.restore_checkpoint_snapshot(&base, &head_sha, b"not a valid diff\n", &base);
            assert!(bad_restore.is_err());
            assert_eq!(
                std::fs::read_to_string(base.join(special)).ok().as_deref(),
                Some("line one\nline two\n")
            );
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn changed_files_expands_untracked_dirs_preserves_rename_old_path_and_unstages_dot_on_unborn()
    -> Result<(), String> {
        let base =
            std::env::temp_dir().join(format!("harpia-git-pide10-11-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(base.join("sub")).map_err(|e| e.to_string())?;
        assert!(
            Command::new("git")
                .current_dir(&base)
                .args(["init", "-b", "main"])
                .output()
                .is_ok_and(|o| o.status.success())
        );
        let _ = Command::new("git")
            .current_dir(&base)
            .args(["config", "user.email", "test@getharpia.dev"])
            .output();
        let _ = Command::new("git")
            .current_dir(&base)
            .args(["config", "user.name", "Harpia Test"])
            .output();

        let engine = GitEngine::new();

        // Untracked nested file expands to sub/file.txt (never sub/)
        std::fs::write(base.join("sub/file.txt"), "hello world\n").map_err(|e| e.to_string())?;
        std::fs::write(base.join("orig.txt"), "content for rename detection\n")
            .map_err(|e| e.to_string())?;

        let untracked = engine.changed_files(&base).map_err(|e| e.to_string())?;
        assert!(
            untracked
                .iter()
                .any(|f| f.relative_path == "sub/file.txt" && f.untracked && f.old_path.is_none()),
            "expected expanded untracked file sub/file.txt, got {untracked:?}"
        );
        assert!(
            !untracked.iter().any(|f| f.relative_path == "sub/"),
            "must not emit collapsed untracked directory sub/"
        );

        // Stage everything on unborn HEAD, then unstage "." (requires -r on git rm --cached)
        engine
            .stage_files(&base, &[".".to_owned()], false)
            .map_err(|e| e.to_string())?;
        let after_stage = engine.changed_files(&base).map_err(|e| e.to_string())?;
        assert!(after_stage.iter().all(|f| f.staged && !f.untracked));

        engine
            .stage_files(&base, &[".".to_owned()], true)
            .map_err(|e| e.to_string())?;
        let after_unstage = engine.changed_files(&base).map_err(|e| e.to_string())?;
        assert!(
            after_unstage.iter().all(|f| f.untracked && !f.staged),
            "expected all files back to untracked after unstaging '.', got {after_unstage:?}"
        );

        // Commit orig.txt, then stage a rename orig.txt -> renamed.txt and verify old_path
        engine
            .stage_files(&base, &["orig.txt".to_owned()], false)
            .map_err(|e| e.to_string())?;
        engine
            .commit(&base, "feat: add orig", false)
            .map_err(|e| e.to_string())?;

        std::fs::rename(base.join("orig.txt"), base.join("renamed.txt"))
            .map_err(|e| e.to_string())?;
        engine
            .stage_files(
                &base,
                &["orig.txt".to_owned(), "renamed.txt".to_owned()],
                false,
            )
            .map_err(|e| e.to_string())?;

        let renamed = engine.changed_files(&base).map_err(|e| e.to_string())?;
        let entry = renamed
            .iter()
            .find(|f| f.relative_path == "renamed.txt")
            .ok_or_else(|| format!("expected renamed.txt entry in {renamed:?}"))?;
        assert_eq!(entry.old_path.as_deref(), Some("orig.txt"));
        assert!(entry.staged);
        assert!(entry.status.starts_with('R'));

        let _ = std::fs::remove_dir_all(&base);
        Ok(())
    }
}
