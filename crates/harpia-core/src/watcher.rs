use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use thiserror::Error;
use tokio::sync::mpsc;

const MAX_PENDING_BATCHES: usize = 32;
const COALESCE_WINDOW: Duration = Duration::from_millis(50);

#[derive(Debug, Error)]
pub enum WatcherError {
    #[error("filesystem watcher error: {0}")]
    Notify(#[from] notify::Error),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WatchBatch {
    Changed(Vec<PathBuf>),
    Overflow,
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
        let roots_cb = Arc::clone(&roots);
        let pending_cb = Arc::clone(&pending);
        let watcher = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
            let Ok(mut guard) = pending_cb.lock() else {
                return;
            };
            let Ok(event) = res else {
                guard.overflowed = true;
                return;
            };
            let watched_roots: Vec<PathBuf> = roots_cb
                .lock()
                .map(|r| r.iter().cloned().collect())
                .unwrap_or_default();
            for p in event.paths {
                let rel = watched_roots
                    .iter()
                    .find_map(|root| p.strip_prefix(root).ok())
                    .unwrap_or(p.as_path());
                if !should_ignore_path(rel) {
                    guard.paths.insert(p);
                }
            }
        })?;

        // Background flusher guarantees trailing events are delivered within COALESCE_WINDOW
        // and sticky overflow signals are never dropped when the channel is momentarily full.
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
                stop_flag,
            },
            rx,
        ))
    }

    pub fn watch_root(&mut self, root: &Path) -> Result<(), WatcherError> {
        self.watcher.watch(root, RecursiveMode::Recursive)?;
        if let Ok(mut guard) = self.roots.lock() {
            guard.insert(root.to_path_buf());
        }
        Ok(())
    }

    pub fn unwatch_root(&mut self, root: &Path) -> Result<(), WatcherError> {
        self.watcher.unwatch(root)?;
        if let Ok(mut guard) = self.roots.lock() {
            guard.remove(root);
        }
        Ok(())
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
    async fn watcher_delivers_real_file_changes_and_filters_ignored_dirs() {
        let base = std::env::temp_dir().join(format!("harpia-watch-it-{}", uuid::Uuid::new_v4()));
        let _ = std::fs::create_dir_all(base.join("node_modules"));
        let started = NativeFileWatcher::start();
        assert!(started.is_ok());
        let Ok((mut watcher, mut rx)) = started else {
            let _ = std::fs::remove_dir_all(&base);
            return;
        };
        assert!(watcher.watch_root(&base).is_ok());

        let _ = std::fs::write(base.join("node_modules/ignored.js"), "x");
        let real_file = base.join("hello.rs");
        let _ = std::fs::write(&real_file, "fn main() {}");

        let recv = tokio::time::timeout(Duration::from_secs(3), rx.recv()).await;
        assert!(recv.is_ok(), "timed out waiting for watcher batch");
        if let Ok(Some(WatchBatch::Changed(paths))) = recv {
            assert!(paths.iter().any(|p| p.ends_with("hello.rs")));
            assert!(!paths.iter().any(|p| p.ends_with("ignored.js")));
        }

        assert!(watcher.unwatch_root(&base).is_ok());
        let _ = std::fs::remove_dir_all(&base);
    }
}
