use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use thiserror::Error;
use tokio::sync::mpsc;

const MAX_PENDING_BATCHES: usize = 32;
const COALESCE_WINDOW: Duration = Duration::from_millis(50);
const QUARANTINE_FAILURE_THRESHOLD: u32 = 3;

#[derive(Debug, Error)]
pub enum WatcherError {
    #[error("filesystem watcher error: {0}")]
    Notify(#[from] notify::Error),
    #[error("root '{0}' is currently quarantined after repeated watcher failures")]
    Quarantined(PathBuf),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WatchBatch {
    Changed(Vec<PathBuf>),
    Overflow,
}

#[derive(Debug, Clone)]
struct RootHealth {
    consecutive_failures: u32,
    quarantined_until: Option<Instant>,
}

fn canonical_key(root: &Path) -> PathBuf {
    std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf())
}

/// Pure component-based path filter (zero `stat()` calls) that excludes heavy/trash dirs
/// and implements shallow `.git` allowlisting for both main repos and linked worktrees.
pub fn should_ignore_path(path: &Path) -> bool {
    let segments: Vec<String> = path
        .components()
        .filter_map(|c| match c {
            Component::Normal(os) => Some(os.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();

    for (idx, seg) in segments.iter().enumerate() {
        if seg == "node_modules"
            || seg == "target"
            || seg.starts_with(".orca-trash-")
            || seg.starts_with(".harpia-trash-")
            || seg.starts_with(".harpia-canary-")
        {
            return true;
        }
        if seg == ".git" {
            let rest = &segments[idx + 1..];
            if rest.is_empty() {
                return false;
            }
            let allowed = match rest {
                [a] => a == "HEAD" || a == "index",
                [a, b] => a == "logs" && b == "HEAD",
                [a, b, ..] if a == "refs" && b == "heads" => true,
                [a, _wt, c] if a == "worktrees" => c == "HEAD" || c == "index",
                [a, _wt, c, d] if a == "worktrees" => c == "logs" && d == "HEAD",
                _ => false,
            };
            return !allowed;
        }
    }

    false
}

struct PendingState {
    paths: HashSet<PathBuf>,
    overflowed: bool,
}

pub struct NativeFileWatcher {
    watcher: RecommendedWatcher,
    roots: Arc<Mutex<HashSet<PathBuf>>>,
    raw_to_canonical: HashMap<PathBuf, PathBuf>,
    health: Arc<Mutex<HashMap<PathBuf, RootHealth>>>,
    canary_seen: Arc<Mutex<HashSet<OsString>>>,
    stop_flag: Arc<AtomicBool>,
}

impl Drop for NativeFileWatcher {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::Relaxed);
    }
}

impl NativeFileWatcher {
    pub fn start() -> Result<(Self, mpsc::Receiver<WatchBatch>), WatcherError> {
        let (tx, rx) = mpsc::channel::<WatchBatch>(MAX_PENDING_BATCHES);
        let pending = Arc::new(Mutex::new(PendingState {
            paths: HashSet::new(),
            overflowed: false,
        }));
        let stop_flag = Arc::new(AtomicBool::new(false));
        let roots = Arc::new(Mutex::new(HashSet::<PathBuf>::new()));
        let health = Arc::new(Mutex::new(HashMap::<PathBuf, RootHealth>::new()));
        let canary_seen = Arc::new(Mutex::new(HashSet::<OsString>::new()));

        let roots_cb = Arc::clone(&roots);
        let pending_cb = Arc::clone(&pending);
        let canary_cb = Arc::clone(&canary_seen);
        let watcher = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
            let Ok(mut guard) = pending_cb.lock() else {
                return;
            };
            let Ok(event) = res else {
                guard.overflowed = true;
                return;
            };
            if event.need_rescan() {
                guard.overflowed = true;
            }
            let watched_roots: Vec<PathBuf> = roots_cb
                .lock()
                .map(|r| r.iter().cloned().collect())
                .unwrap_or_default();
            for p in event.paths {
                // Record canary probes out-of-band without polluting or dropping live `rx` events.
                if let Some(fname) = p.file_name()
                    && fname.to_string_lossy().starts_with(".harpia-canary-")
                {
                    if let Ok(mut seen) = canary_cb.lock() {
                        seen.insert(fname.to_os_string());
                    }
                    continue;
                }

                let rel = watched_roots
                    .iter()
                    .find_map(|root| p.strip_prefix(root).ok())
                    .unwrap_or(p.as_path());
                if !should_ignore_path(rel) {
                    guard.paths.insert(p);
                }
            }
        })?;

        let pending_flush = Arc::clone(&pending);
        let stop_flush = Arc::clone(&stop_flag);
        std::thread::spawn(move || {
            while !stop_flush.load(Ordering::Relaxed) {
                std::thread::sleep(COALESCE_WINDOW);
                let batch = {
                    let Ok(mut guard) = pending_flush.lock() else {
                        break;
                    };
                    if guard.overflowed {
                        guard.overflowed = false;
                        guard.paths.clear();
                        Some(WatchBatch::Overflow)
                    } else if !guard.paths.is_empty() {
                        Some(WatchBatch::Changed(guard.paths.drain().collect()))
                    } else {
                        None
                    }
                };

                if let Some(item) = batch {
                    match tx.try_send(item) {
                        Ok(()) => {}
                        Err(mpsc::error::TrySendError::Full(_)) => {
                            if let Ok(mut guard) = pending_flush.lock() {
                                guard.overflowed = true;
                            }
                        }
                        Err(mpsc::error::TrySendError::Closed(_)) => break,
                    }
                }
            }
        });

        Ok((
            Self {
                watcher,
                roots,
                raw_to_canonical: HashMap::new(),
                health,
                canary_seen,
                stop_flag,
            },
            rx,
        ))
    }

    pub fn watch_root(&mut self, root: &Path) -> Result<(), WatcherError> {
        let key = canonical_key(root);
        if self.is_quarantined(&key) {
            return Err(WatcherError::Quarantined(key));
        }
        // Register root BEFORE calling watcher.watch so early events always strip_prefix cleanly.
        if let Ok(mut guard) = self.roots.lock() {
            guard.insert(key.clone());
        }
        match self.watcher.watch(&key, RecursiveMode::Recursive) {
            Ok(()) => {
                self.raw_to_canonical
                    .insert(root.to_path_buf(), key.clone());
                if let Ok(mut h) = self.health.lock() {
                    h.insert(
                        key,
                        RootHealth {
                            consecutive_failures: 0,
                            quarantined_until: None,
                        },
                    );
                }
                Ok(())
            }
            Err(err) => {
                if let Ok(mut guard) = self.roots.lock() {
                    guard.remove(&key);
                }
                self.record_root_failure(&key);
                Err(WatcherError::Notify(err))
            }
        }
    }

    pub fn unwatch_root(&mut self, root: &Path) -> Result<(), WatcherError> {
        let key = self
            .raw_to_canonical
            .remove(root)
            .unwrap_or_else(|| canonical_key(root));
        let res = self.watcher.unwatch(&key);
        if let Ok(mut guard) = self.roots.lock() {
            guard.remove(&key);
        }
        res.map_err(WatcherError::Notify)
    }

    /// Records a failure against `root`; trips the crash-fuse into exponential backoff quarantine
    /// once consecutive failures reach `QUARANTINE_FAILURE_THRESHOLD`.
    pub fn record_root_failure(&mut self, root: &Path) {
        let key = canonical_key(root);
        let should_unwatch = if let Ok(mut h) = self.health.lock() {
            let entry = h.entry(key.clone()).or_insert(RootHealth {
                consecutive_failures: 0,
                quarantined_until: None,
            });
            entry.consecutive_failures = entry.consecutive_failures.saturating_add(1);
            if entry.consecutive_failures >= QUARANTINE_FAILURE_THRESHOLD {
                let shift = (entry.consecutive_failures - QUARANTINE_FAILURE_THRESHOLD).min(5);
                let backoff_secs = 5u64.saturating_mul(1u64 << shift);
                entry.quarantined_until = Some(Instant::now() + Duration::from_secs(backoff_secs));
                true
            } else {
                false
            }
        } else {
            false
        };

        if should_unwatch {
            let _ = self.unwatch_root(&key);
        }
    }

    pub fn is_quarantined(&self, root: &Path) -> bool {
        let key = canonical_key(root);
        let Ok(h) = self.health.lock() else {
            return false;
        };
        h.get(&key)
            .and_then(|e| e.quarantined_until)
            .is_some_and(|until| Instant::now() < until)
    }

    pub fn quarantined_roots(&self) -> Vec<PathBuf> {
        let Ok(h) = self.health.lock() else {
            return Vec::new();
        };
        let now = Instant::now();
        h.iter()
            .filter_map(|(k, v)| v.quarantined_until.filter(|u| now < *u).map(|_| k.clone()))
            .collect()
    }

    /// Delivery-health canary: touches and removes a hidden probe file under `root` and verifies
    /// out-of-band arrival without consuming or discarding live events on `rx`.
    pub async fn verify_delivery_canary(&mut self, root: &Path, timeout: Duration) -> bool {
        let key = canonical_key(root);
        let probe_name =
            OsString::from(format!(".harpia-canary-{}", uuid::Uuid::new_v4().simple()));
        let probe = key.join(&probe_name);
        if std::fs::write(&probe, b"canary").is_err() {
            self.record_root_failure(&key);
            return false;
        }
        let _ = std::fs::remove_file(&probe);

        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if let Ok(mut seen) = self.canary_seen.lock()
                && seen.remove(&probe_name)
            {
                if let Ok(mut h) = self.health.lock() {
                    h.insert(
                        key,
                        RootHealth {
                            consecutive_failures: 0,
                            quarantined_until: None,
                        },
                    );
                }
                return true;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }

        self.record_root_failure(&key);
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shallow_git_trash_prefixes_relative_and_worktree_paths_filter_correctly() {
        assert!(should_ignore_path(Path::new("node_modules/pkg/index.js")));
        assert!(should_ignore_path(Path::new("/repo/target/debug/harpia")));
        assert!(should_ignore_path(Path::new(
            "/repo/.harpia-trash-abc123/file.rs"
        )));
        assert!(should_ignore_path(Path::new(
            "/repo/.orca-trash-xyz/file.rs"
        )));
        assert!(should_ignore_path(Path::new(".git/objects/ab/1234")));

        assert!(!should_ignore_path(Path::new("/repo/.git/HEAD")));
        assert!(!should_ignore_path(Path::new("/repo/.git/index")));
        assert!(!should_ignore_path(Path::new("/repo/.git/logs/HEAD")));
        assert!(!should_ignore_path(Path::new("/repo/.git/refs/heads/main")));
        assert!(!should_ignore_path(Path::new(
            "/repo/.git/worktrees/feat-1/HEAD"
        )));
        assert!(!should_ignore_path(Path::new(
            "/repo/.git/worktrees/feat-1/index"
        )));
        assert!(!should_ignore_path(Path::new(
            "/repo/.git/worktrees/feat-1/logs/HEAD"
        )));
        assert!(!should_ignore_path(Path::new("/repo/src/main.rs")));
    }

    #[tokio::test]
    async fn watcher_delivers_real_file_changes_canary_and_quarantines_faulty_roots() {
        let base = std::env::temp_dir().join(format!("harpia-watch-it-{}", uuid::Uuid::new_v4()));
        let _ = std::fs::create_dir_all(base.join("node_modules"));
        let started = NativeFileWatcher::start();
        assert!(started.is_ok());
        let Ok((mut watcher, mut rx)) = started else {
            let _ = std::fs::remove_dir_all(&base);
            return;
        };
        assert!(watcher.watch_root(&base).is_ok());

        // Out-of-band canary verifies delivery without touching `rx`
        assert!(
            watcher
                .verify_delivery_canary(&base, Duration::from_secs(3))
                .await
        );

        let _ = std::fs::write(base.join("node_modules/ignored.js"), "x");
        let real_file = base.join("hello.rs");
        let _ = std::fs::write(&real_file, "fn main() {}");

        let recv = tokio::time::timeout(Duration::from_secs(3), rx.recv()).await;
        assert!(recv.is_ok(), "timed out waiting for watcher batch");
        if let Ok(Some(WatchBatch::Changed(paths))) = recv {
            assert!(paths.iter().any(|p| p.ends_with("hello.rs")));
            assert!(!paths.iter().any(|p| p.ends_with("ignored.js")));
        }

        let missing = base.join("does-not-exist");
        for _ in 0..3 {
            let _ = watcher.watch_root(&missing);
        }
        assert!(watcher.is_quarantined(&missing));
        assert!(matches!(
            watcher.watch_root(&missing),
            Err(WatcherError::Quarantined(_))
        ));

        assert!(watcher.unwatch_root(&base).is_ok());
        let _ = std::fs::remove_dir_all(&base);
    }
}
