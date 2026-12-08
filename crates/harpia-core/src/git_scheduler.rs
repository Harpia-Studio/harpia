use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use thiserror::Error;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum GitOpClass {
    General,
    Network,
    Checkout,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GitPriority {
    Interactive,
    Background,
}

#[derive(Debug, Error)]
pub enum SchedulerError {
    #[error("git scheduler lock poisoned")]
    LockPoisoned,
    #[error("cat-file worker suspended for repository '{0}'")]
    RepoSuspended(PathBuf),
    #[error("invalid git object spec (control characters rejected)")]
    InvalidSpec,
    #[error("cat-file worker I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("git object '{0}' not found")]
    ObjectNotFound(String),
}

struct Waiter {
    id: u64,
    route: PathBuf,
    class: GitOpClass,
    priority: GitPriority,
    enqueued_at: Instant,
}

struct SchedulerState {
    next_id: u64,
    active_by_class: HashMap<GitOpClass, usize>,
    active_by_route: HashMap<(PathBuf, GitOpClass), usize>,
    queue: VecDeque<Waiter>,
    paused_maintenance: HashMap<PathBuf, usize>,
}

/// Priority & route-scoped Git subprocess admission scheduler with global cross-route
/// priority ordering, starvation aging, and RAII permits holding slots until child exit.
pub struct GitAdmissionScheduler {
    state: Arc<(Mutex<SchedulerState>, Condvar)>,
    class_limits: HashMap<GitOpClass, usize>,
    per_route_limit: usize,
    aging_threshold: Duration,
}

impl Default for GitAdmissionScheduler {
    fn default() -> Self {
        Self::new(6, 2, 2, 2, Duration::from_millis(250))
    }
}

impl GitAdmissionScheduler {
    pub fn new(
        general_limit: usize,
        network_limit: usize,
        checkout_limit: usize,
        per_route_limit: usize,
        aging_threshold: Duration,
    ) -> Self {
        let mut class_limits = HashMap::new();
        class_limits.insert(GitOpClass::General, general_limit.max(1));
        class_limits.insert(GitOpClass::Network, network_limit.max(1));
        class_limits.insert(GitOpClass::Checkout, checkout_limit.max(1));
        Self {
            state: Arc::new((
                Mutex::new(SchedulerState {
                    next_id: 1,
                    active_by_class: HashMap::new(),
                    active_by_route: HashMap::new(),
                    queue: VecDeque::new(),
                    paused_maintenance: HashMap::new(),
                }),
                Condvar::new(),
            )),
            class_limits,
            per_route_limit: per_route_limit.max(1),
            aging_threshold,
        }
    }

    pub fn acquire(
        &self,
        route: &Path,
        class: GitOpClass,
        priority: GitPriority,
    ) -> Result<GitAdmissionPermit, SchedulerError> {
        let route_key = std::fs::canonicalize(route).unwrap_or_else(|_| route.to_path_buf());
        let (lock, cvar) = &*self.state;
        let mut guard = lock.lock().map_err(|_| SchedulerError::LockPoisoned)?;

        let my_id = guard.next_id;
        guard.next_id = guard.next_id.saturating_add(1);
        guard.queue.push_back(Waiter {
            id: my_id,
            route: route_key.clone(),
            class,
            priority,
            enqueued_at: Instant::now(),
        });

        loop {
            if self.can_grant(&guard, my_id, &route_key, class) {
                guard.queue.retain(|w| w.id != my_id);
                *guard.active_by_class.entry(class).or_insert(0) += 1;
                *guard
                    .active_by_route
                    .entry((route_key.clone(), class))
                    .or_insert(0) += 1;
                return Ok(GitAdmissionPermit {
                    state: Arc::clone(&self.state),
                    route: route_key,
                    class,
                });
            }
            guard = cvar.wait(guard).map_err(|_| SchedulerError::LockPoisoned)?;
        }
    }

    fn can_grant(
        &self,
        state: &SchedulerState,
        my_id: u64,
        route: &Path,
        class: GitOpClass,
    ) -> bool {
        let class_cap = self.class_limits.get(&class).copied().unwrap_or(1);
        let active_class = state.active_by_class.get(&class).copied().unwrap_or(0);
        if active_class >= class_cap {
            return false;
        }
        let active_route = state
            .active_by_route
            .get(&(route.to_path_buf(), class))
            .copied()
            .unwrap_or(0);
        if active_route >= self.per_route_limit {
            return false;
        }

        // Compare globally across ALL routes in `class` that have route budget available,
        // preventing Background work on route B from stealing slots from Interactive on route A.
        let now = Instant::now();
        let best_id = state
            .queue
            .iter()
            .filter(|w| {
                w.class == class
                    && state
                        .active_by_route
                        .get(&(w.route.clone(), class))
                        .copied()
                        .unwrap_or(0)
                        < self.per_route_limit
            })
            .min_by_key(|w| {
                let effective_rank = match w.priority {
                    GitPriority::Interactive => 0u8,
                    GitPriority::Background => {
                        if now.saturating_duration_since(w.enqueued_at) >= self.aging_threshold {
                            0u8
                        } else {
                            1u8
                        }
                    }
                };
                (effective_rank, w.id)
            })
            .map(|w| w.id);

        best_id == Some(my_id)
    }

    pub fn pause_ref_maintenance(
        &self,
        repo_root: &Path,
    ) -> Result<MaintenancePauseGuard, SchedulerError> {
        let key = std::fs::canonicalize(repo_root).unwrap_or_else(|_| repo_root.to_path_buf());
        let (lock, _) = &*self.state;
        let mut guard = lock.lock().map_err(|_| SchedulerError::LockPoisoned)?;
        *guard.paused_maintenance.entry(key.clone()).or_insert(0) += 1;
        Ok(MaintenancePauseGuard {
            state: Arc::clone(&self.state),
            repo_root: key,
        })
    }

    pub fn is_ref_maintenance_paused(&self, repo_root: &Path) -> bool {
        let key = std::fs::canonicalize(repo_root).unwrap_or_else(|_| repo_root.to_path_buf());
        let (lock, _) = &*self.state;
        lock.lock()
            .map(|g| g.paused_maintenance.get(&key).copied().unwrap_or(0) > 0)
            .unwrap_or(false)
    }
}

pub struct GitAdmissionPermit {
    state: Arc<(Mutex<SchedulerState>, Condvar)>,
    route: PathBuf,
    class: GitOpClass,
}

impl Drop for GitAdmissionPermit {
    fn drop(&mut self) {
        let (lock, cvar) = &*self.state;
        if let Ok(mut guard) = lock.lock() {
            if let Some(c) = guard.active_by_class.get_mut(&self.class) {
                *c = c.saturating_sub(1);
            }
            let route_key = (self.route.clone(), self.class);
            if let Some(r) = guard.active_by_route.get_mut(&route_key) {
                *r = r.saturating_sub(1);
                if *r == 0 {
                    guard.active_by_route.remove(&route_key);
                }
            }
            cvar.notify_all();
        }
    }
}

pub struct MaintenancePauseGuard {
    state: Arc<(Mutex<SchedulerState>, Condvar)>,
    repo_root: PathBuf,
}

impl Drop for MaintenancePauseGuard {
    fn drop(&mut self) {
        let (lock, _) = &*self.state;
        if let Ok(mut guard) = lock.lock()
            && let Some(c) = guard.paused_maintenance.get_mut(&self.repo_root)
        {
            *c = c.saturating_sub(1);
            if *c == 0 {
                guard.paused_maintenance.remove(&self.repo_root);
            }
        }
    }
}

struct CatFileWorker {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

impl Drop for CatFileWorker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[derive(Default)]
struct CatFilePoolState {
    workers: HashMap<PathBuf, CatFileWorker>,
    suspended: HashMap<PathBuf, usize>,
}

/// Pooled `git cat-file --batch` workers keyed by canonical repo root. Both `workers` and
/// `suspended` live under one `Mutex` to eliminate check-then-spawn TOCTOU races.
#[derive(Default)]
pub struct GitCatFilePool {
    state: Mutex<CatFilePoolState>,
}

impl GitCatFilePool {
    pub fn new() -> Self {
        Self::default()
    }

    /// Reads an object (e.g., `HEAD:README.md` or an OID) using a persistent `git cat-file --batch` worker.
    pub fn read_object(&self, repo_root: &Path, spec: &str) -> Result<Vec<u8>, SchedulerError> {
        if spec.is_empty() || spec.bytes().any(|b| b == b'\n' || b == b'\r' || b == b'\0') {
            return Err(SchedulerError::InvalidSpec);
        }

        let key = std::fs::canonicalize(repo_root).unwrap_or_else(|_| repo_root.to_path_buf());
        let mut guard = self
            .state
            .lock()
            .map_err(|_| SchedulerError::LockPoisoned)?;
        if guard.suspended.get(&key).copied().unwrap_or(0) > 0 {
            return Err(SchedulerError::RepoSuspended(key));
        }

        if !guard.workers.contains_key(&key) {
            let worker = spawn_cat_file_worker(&key)?;
            guard.workers.insert(key.clone(), worker);
        }

        let res = if let Some(worker) = guard.workers.get_mut(&key) {
            query_worker(worker, spec)
        } else {
            Err(SchedulerError::ObjectNotFound(spec.to_owned()))
        };

        if matches!(res, Err(SchedulerError::Io(_))) {
            guard.workers.remove(&key);
        }
        res
    }

    /// Atomically marks `repo_root` suspended and terminates any pooled worker under the same lock.
    pub fn suspend_repo(
        &self,
        repo_root: &Path,
    ) -> Result<CatFileSuspendGuard<'_>, SchedulerError> {
        let key = std::fs::canonicalize(repo_root).unwrap_or_else(|_| repo_root.to_path_buf());
        let mut guard = self
            .state
            .lock()
            .map_err(|_| SchedulerError::LockPoisoned)?;
        *guard.suspended.entry(key.clone()).or_insert(0) += 1;
        guard.workers.remove(&key);
        Ok(CatFileSuspendGuard {
            pool: self,
            repo_root: key,
        })
    }
}

pub struct CatFileSuspendGuard<'a> {
    pool: &'a GitCatFilePool,
    repo_root: PathBuf,
}

impl Drop for CatFileSuspendGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.pool.state.lock()
            && let Some(c) = guard.suspended.get_mut(&self.repo_root)
        {
            *c = c.saturating_sub(1);
            if *c == 0 {
                guard.suspended.remove(&self.repo_root);
            }
        }
    }
}

fn spawn_cat_file_worker(repo_root: &Path) -> Result<CatFileWorker, SchedulerError> {
    let mut child = Command::new("git")
        .current_dir(repo_root)
        .args(["cat-file", "--batch"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| std::io::Error::other("missing git cat-file stdin"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| std::io::Error::other("missing git cat-file stdout"))?;
    Ok(CatFileWorker {
        child,
        stdin,
        stdout: BufReader::new(stdout),
    })
}

const MAX_CAT_FILE_OBJECT_BYTES: usize = 64 * 1024 * 1024;

fn query_worker(worker: &mut CatFileWorker, spec: &str) -> Result<Vec<u8>, SchedulerError> {
    writeln!(worker.stdin, "{spec}")?;
    worker.stdin.flush()?;

    let mut header = String::new();
    let n = worker.stdout.read_line(&mut header)?;
    if n == 0 {
        return Err(SchedulerError::Io(std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            "git cat-file worker exited",
        )));
    }
    let trimmed = header.trim_end_matches(['\r', '\n']);
    if trimmed.ends_with(" missing") {
        return Err(SchedulerError::ObjectNotFound(spec.to_owned()));
    }
    let parts: Vec<&str> = trimmed.split_whitespace().collect();
    if parts.len() != 3 || !matches!(parts[1], "blob" | "tree" | "commit" | "tag") {
        return Err(SchedulerError::Io(std::io::Error::other(format!(
            "unexpected cat-file header: {trimmed}"
        ))));
    }
    let size: usize = parts[2]
        .parse()
        .map_err(|_| std::io::Error::other(format!("invalid cat-file size: {trimmed}")))?;
    if size > MAX_CAT_FILE_OBJECT_BYTES {
        return Err(SchedulerError::Io(std::io::Error::other(format!(
            "git object size {size} exceeds cap {MAX_CAT_FILE_OBJECT_BYTES}"
        ))));
    }

    let mut buf = vec![0u8; size];
    worker.stdout.read_exact(&mut buf)?;
    let mut nl = [0u8; 1];
    worker.stdout.read_exact(&mut nl)?;
    if nl[0] != b'\n' {
        return Err(SchedulerError::Io(std::io::Error::other(
            "cat-file framing error: missing trailing newline",
        )));
    }
    Ok(buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scheduler_enforces_route_limits_and_maintenance_pause() {
        let sched = GitAdmissionScheduler::new(4, 2, 2, 1, Duration::from_millis(50));
        let repo = PathBuf::from("/tmp/harpia-sched-test");
        let permit = sched.acquire(&repo, GitOpClass::General, GitPriority::Interactive);
        assert!(permit.is_ok());

        let pause = sched.pause_ref_maintenance(&repo);
        assert!(pause.is_ok());
        assert!(sched.is_ref_maintenance_paused(&repo));
        drop(pause);
        assert!(!sched.is_ref_maintenance_paused(&repo));
        drop(permit);
    }

    #[test]
    fn cat_file_pool_reads_real_blob_rejects_injection_and_honors_suspension() {
        let base = std::env::temp_dir().join(format!("harpia-cat-{}", uuid::Uuid::new_v4()));
        let _ = std::fs::create_dir_all(&base);
        let _ = Command::new("git")
            .current_dir(&base)
            .args(["init", "-b", "main"])
            .output();
        let _ = Command::new("git")
            .current_dir(&base)
            .args(["config", "user.email", "t@getharpia.dev"])
            .output();
        let _ = Command::new("git")
            .current_dir(&base)
            .args(["config", "user.name", "Harpia"])
            .output();
        let _ = std::fs::write(base.join("hello.txt"), "hello-cat-file\n");
        let _ = Command::new("git")
            .current_dir(&base)
            .args(["add", "hello.txt"])
            .output();
        let _ = Command::new("git")
            .current_dir(&base)
            .args(["commit", "-m", "init"])
            .output();

        let pool = GitCatFilePool::new();
        // Newline batch-framing injection rejected
        assert!(matches!(
            pool.read_object(&base, "HEAD:hello.txt\nHEAD:hello.txt"),
            Err(SchedulerError::InvalidSpec)
        ));

        let bytes = pool.read_object(&base, "HEAD:hello.txt");
        assert_eq!(bytes.ok().as_deref(), Some(b"hello-cat-file\n".as_slice()));

        assert!(matches!(
            pool.read_object(&base, "HEAD:nope.txt"),
            Err(SchedulerError::ObjectNotFound(_))
        ));

        let susp = pool.suspend_repo(&base);
        assert!(susp.is_ok());
        assert!(matches!(
            pool.read_object(&base, "HEAD:hello.txt"),
            Err(SchedulerError::RepoSuspended(_))
        ));
        drop(susp);

        assert_eq!(
            pool.read_object(&base, "HEAD:hello.txt").ok().as_deref(),
            Some(b"hello-cat-file\n".as_slice())
        );

        let _ = std::fs::remove_dir_all(&base);
    }
}
