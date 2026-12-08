use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::{Arc, Mutex};

use harpia_protocol::GitStatusSummary;
use thiserror::Error;

use crate::git_scheduler::{GitAdmissionScheduler, GitCatFilePool, GitOpClass, GitPriority};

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
        let output = Command::new("git")
            .current_dir(cwd)
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GCM_INTERACTIVE", "never")
            .output()?;
        if !output.status.success() {
            return Err(GitError::CommandFailed {
                code: output.status.code(),
                stderr: String::from_utf8_lossy(&output.stderr).trim().to_owned(),
            });
        }
        Ok(output)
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
        let _permit =
            self.scheduler
                .acquire(path, GitOpClass::General, GitPriority::Interactive)?;
        let out = Command::new("git")
            .current_dir(path)
            .args(["symbolic-ref", "--short", "HEAD"])
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GCM_INTERACTIVE", "never")
            .output()?;
        if out.status.success() {
            let name = String::from_utf8_lossy(&out.stdout).trim().to_owned();
            return Ok(if name.is_empty() { None } else { Some(name) });
        }
        Ok(None)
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
}
