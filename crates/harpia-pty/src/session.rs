use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use harpia_protocol::{
    CreateTerminalParams, ListeningPortInfo, ReadTerminalResult, TerminalSessionInfo,
    WaitTerminalResult,
};
use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
use thiserror::Error;
use tokio::sync::broadcast;

use crate::process_inspect::{
    descendant_pids, discover_listening_ports_with_priority, inspect_process,
    terminate_process_tree,
};
use crate::shell::{ensure_shell_integration_script, ensure_zsh_zdotdir, normalize_shell_name};
use crate::vt::{ScrollbackHistory, TerminalMetadataScanner};
use crate::wire::{CONTROL_WRITE_HEADROOM_BYTES, CONTROL_WRITE_MAX_LEN, MAX_PENDING_WRITE_BYTES};

const DEFAULT_MAX_TERMINALS: usize = 64;
const MAX_RETAINED_EXITED_SESSIONS: usize = 32;
pub const FIRST_PTY_CHANNEL_ID: u32 = 100;
const DEFAULT_SCROLLBACK_BYTES: usize = 2 * 1024 * 1024;
const BROADCAST_CAPACITY: usize = 512;
const EXIT_BROADCAST_CAPACITY: usize = 256;
const REAP_WAIT_TIMEOUT: Duration = Duration::from_millis(500);

type ExitCallback = Arc<dyn Fn(&PtyExitEvent) + Send + Sync>;

#[derive(Debug, Error)]
pub enum PtyError {
    #[error("terminal limit reached (max {0} active terminals)")]
    TerminalLimitReached(usize),
    #[error("terminal '{0}' not found")]
    NotFound(String),
    #[error("failed to spawn PTY: {0}")]
    SpawnFailed(String),
    #[error("PTY write buffer full (16 MiB cap)")]
    WriteBufferFull,
    #[error("PTY input is closed")]
    InputClosed,
    #[error("fenced write rejected: expected fg_pgid={expected}, actual={actual:?}")]
    FenceMismatch { expected: i32, actual: Option<i32> },
    #[error("invalid terminal dimensions: {cols}x{rows}")]
    InvalidDimensions { cols: u16, rows: u16 },
    #[error("PTY lock poisoned")]
    LockPoisoned,
}

#[derive(Debug, Clone)]
pub enum PtyStreamEvent {
    Data {
        id: String,
        pty_id: u32,
        data: Vec<u8>,
    },
    Exit {
        id: String,
        pty_id: u32,
        exit_code: Option<i32>,
    },
}

/// Dedicated exit notification delivered over a separate exit channel and exit callbacks
/// so high-volume PTY output can never lag or drop a terminal exit event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PtyExitEvent {
    pub id: String,
    pub pty_id: u32,
    pub workspace_id: Option<String>,
    pub exit_code: Option<i32>,
}

struct WriteQueueItem {
    data: Vec<u8>,
    expected_fg_pgid: Option<i32>,
}

struct WriteQueueState {
    items: VecDeque<WriteQueueItem>,
    pending_bytes: usize,
    closed: bool,
}

struct SharedSessionState {
    title: String,
    cwd: String,
    cols: u16,
    rows: u16,
    alive: bool,
    exit_code: Option<i32>,
    scanner: TerminalMetadataScanner,
    history: ScrollbackHistory,
}

struct PtySessionHandle {
    id: String,
    pty_id: u32,
    workspace_id: Option<String>,
    shell: String,
    pid: Option<u32>,
    start_time_ticks: Option<u64>,
    created_at_ms: u64,
    master: Mutex<Box<dyn MasterPty + Send>>,
    killer: Mutex<Option<Box<dyn portable_pty::ChildKiller + Send + Sync>>>,
    write_queue: Arc<(Mutex<WriteQueueState>, Condvar)>,
    state: Arc<(Mutex<SharedSessionState>, Condvar)>,
    disposed: Arc<AtomicBool>,
}

impl PtySessionHandle {
    fn terminate_and_reap(&self, wait_for_reap: Duration) {
        self.disposed.store(true, Ordering::Relaxed);
        if let Ok(mut wq) = self.write_queue.0.lock() {
            wq.closed = true;
            self.write_queue.1.notify_all();
        }
        let was_alive = self.state.0.lock().map(|st| st.alive).unwrap_or(true);
        let mut killer_box = self.killer.lock().ok().and_then(|mut k| k.take());
        if was_alive {
            if let Some(pid) = self.pid {
                terminate_process_tree(pid, self.start_time_ticks, killer_box.as_mut());
            } else if let Some(ref mut k) = killer_box {
                let _ = k.kill();
            }
            if !wait_for_reap.is_zero() {
                let deadline = Instant::now() + wait_for_reap;
                if let Ok(mut st) = self.state.0.lock() {
                    while st.alive {
                        let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                            break;
                        };
                        match self.state.1.wait_timeout(st, rem) {
                            Ok((next, _)) => st = next,
                            Err(_) => break,
                        }
                    }
                }
            }
        }
    }
}

impl Drop for PtySessionHandle {
    fn drop(&mut self) {
        self.terminate_and_reap(Duration::from_millis(250));
    }
}

fn spawn_serialize_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

const PORTS_CACHE_TTL: Duration = Duration::from_secs(2);

pub struct PtyManager {
    sessions: Mutex<HashMap<String, Arc<PtySessionHandle>>>,
    pty_id_index: Mutex<HashMap<u32, String>>,
    ports_cache: Mutex<Option<(Instant, Vec<ListeningPortInfo>)>>,
    reserved_spawns: Arc<AtomicU32>,
    next_pty_id: AtomicU32,
    max_terminals: usize,
    data_dir: PathBuf,
    stream_tx: broadcast::Sender<PtyStreamEvent>,
    exit_tx: broadcast::Sender<PtyExitEvent>,
    exit_callbacks: Arc<Mutex<Vec<ExitCallback>>>,
}

struct SpawnSlotGuard(Arc<AtomicU32>);
impl Drop for SpawnSlotGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl PtyManager {
    pub fn new(data_dir: PathBuf) -> Self {
        let (stream_tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        let (exit_tx, _) = broadcast::channel(EXIT_BROADCAST_CAPACITY);
        Self {
            sessions: Mutex::new(HashMap::new()),
            pty_id_index: Mutex::new(HashMap::new()),
            ports_cache: Mutex::new(None),
            reserved_spawns: Arc::new(AtomicU32::new(0)),
            next_pty_id: AtomicU32::new(FIRST_PTY_CHANNEL_ID),
            max_terminals: DEFAULT_MAX_TERMINALS,
            data_dir,
            stream_tx,
            exit_tx,
            exit_callbacks: Arc::new(Mutex::new(Vec::new())),
        }
    }

    pub fn with_max_terminals(mut self, cap: usize) -> Self {
        self.max_terminals = cap.max(1);
        self
    }

    pub fn subscribe(&self) -> broadcast::Receiver<PtyStreamEvent> {
        self.stream_tx.subscribe()
    }

    /// Subscribes to a dedicated broadcast channel carrying only terminal exit events,
    /// isolated from high-volume PTY output chunks.
    pub fn subscribe_exits(&self) -> broadcast::Receiver<PtyExitEvent> {
        self.exit_tx.subscribe()
    }

    /// Registers a callback invoked whenever any managed PTY child exits.
    pub fn on_exit(&self, callback: impl Fn(&PtyExitEvent) + Send + Sync + 'static) {
        if let Ok(mut list) = self.exit_callbacks.lock() {
            list.push(Arc::new(callback));
        }
    }

    /// Returns the captured exit code for a retained terminal session (`None` while still alive
    /// or if the OS did not report an exit status).
    pub fn exit_code(&self, id: &str) -> Result<Option<i32>, PtyError> {
        let handle = self.get_handle(id)?;
        let st = handle.state.0.lock().map_err(|_| PtyError::LockPoisoned)?;
        Ok(st.exit_code)
    }

    pub fn spawn(&self, params: CreateTerminalParams) -> Result<TerminalSessionInfo, PtyError> {
        self.spawn_with_env(params, &std::collections::BTreeMap::new())
    }

    pub fn spawn_with_env(
        &self,
        params: CreateTerminalParams,
        extra_env: &std::collections::BTreeMap<String, String>,
    ) -> Result<TerminalSessionInfo, PtyError> {
        self.spawn_with_env_and_tier(
            params,
            extra_env,
            harpia_protocol::EnvSanitizationTier::InteractivePty,
        )
    }

    pub fn spawn_with_env_and_tier(
        &self,
        params: CreateTerminalParams,
        extra_env: &std::collections::BTreeMap<String, String>,
        sanitization_tier: harpia_protocol::EnvSanitizationTier,
    ) -> Result<TerminalSessionInfo, PtyError> {
        let cols = params.cols.unwrap_or(100);
        let rows = params.rows.unwrap_or(30);
        if cols == 0 || rows == 0 || cols > 1000 || rows > 500 {
            return Err(PtyError::InvalidDimensions { cols, rows });
        }

        // Atomically enforce HostTerminalLedger active terminal cap (including in-flight spawns)
        // and prune exited sessions beyond MAX_RETAINED_EXITED_SESSIONS.
        let _slot_guard = {
            let mut map = self.sessions.lock().map_err(|_| PtyError::LockPoisoned)?;
            let mut exited: Vec<(String, u32, u64)> = Vec::new();
            let mut alive_count = 0usize;
            for (k, s) in map.iter() {
                if s.state.0.lock().map(|st| st.alive).unwrap_or(false) {
                    alive_count += 1;
                } else {
                    exited.push((k.clone(), s.pty_id, s.created_at_ms));
                }
            }
            if exited.len() > MAX_RETAINED_EXITED_SESSIONS {
                exited.sort_by_key(|(_, _, ts)| *ts);
                let to_drop = exited.len() - MAX_RETAINED_EXITED_SESSIONS;
                let mut idx = self
                    .pty_id_index
                    .lock()
                    .map_err(|_| PtyError::LockPoisoned)?;
                for (old_id, old_pty_id, _) in exited.into_iter().take(to_drop) {
                    if let Some(removed) = map.remove(&old_id)
                        && let Ok(mut st) = removed.state.0.lock()
                    {
                        st.history.remove_disk_log();
                    }
                    idx.remove(&old_pty_id);
                }
            }
            let reserved = self.reserved_spawns.load(Ordering::SeqCst) as usize;
            if alive_count.saturating_add(reserved) >= self.max_terminals {
                return Err(PtyError::TerminalLimitReached(self.max_terminals));
            }
            self.reserved_spawns.fetch_add(1, Ordering::SeqCst);
            SpawnSlotGuard(Arc::clone(&self.reserved_spawns))
        };

        let shell = params
            .shell
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(default_shell);

        let cwd_path = match params
            .cwd
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(explicit) => {
                let p = PathBuf::from(explicit);
                if !p.is_dir() {
                    return Err(PtyError::SpawnFailed(format!(
                        "working directory does not exist: {explicit}"
                    )));
                }
                p
            }
            None => std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
        };
        let cwd_str = cwd_path.to_string_lossy().into_owned();

        let id = uuid::Uuid::new_v4().to_string();
        let pty_id = self.next_pty_id.fetch_add(1, Ordering::Relaxed);
        let title = params
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| shell_basename(&shell));

        let mut cmd = CommandBuilder::new(&shell);
        // Strip loader/shell-hijack and Harpia-internal secret env vars from inherited host env
        // while keeping ergonomic developer shell variables (PATH, HOME, TERM, toolchains).
        for (k, _) in std::env::vars() {
            if harpia_protocol::should_strip_env_key(&k, sanitization_tier) {
                cmd.env_remove(&k);
            }
        }
        if let Some(args) = &params.args {
            for a in args {
                cmd.arg(a);
            }
        }
        cmd.cwd(&cwd_path);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("TERM_PROGRAM", "Harpia");
        cmd.env("HARPIA_TERMINAL_ID", &id);
        if let Some(ref ws_id) = params.workspace_id {
            cmd.env("HARPIA_WORKSPACE_ID", ws_id);
        }
        for (k, v) in extra_env {
            cmd.env(k, v);
        }

        if params.inject_shell_integration.unwrap_or(false) {
            let kind = normalize_shell_name(&shell);
            if let Ok(script_path) = ensure_shell_integration_script(&self.data_dir, &kind) {
                cmd.env("HARPIA_SHELL_INTEGRATION", &script_path);
                if params.args.is_none() {
                    match kind.as_str() {
                        "zsh" => {
                            if let Ok(zdotdir) = ensure_zsh_zdotdir(&self.data_dir) {
                                if let Some(orig) = extra_env.get("ZDOTDIR") {
                                    cmd.env("HARPIA_ORIG_ZDOTDIR", orig);
                                } else {
                                    cmd.env_remove("HARPIA_ORIG_ZDOTDIR");
                                }
                                cmd.env("HARPIA_ZDOTDIR", &zdotdir);
                                cmd.env("ZDOTDIR", &zdotdir);
                            }
                        }
                        "bash" => {
                            cmd.arg("--rcfile");
                            cmd.arg(&script_path);
                        }
                        "fish" => {
                            cmd.arg("-C");
                            cmd.arg("source $HARPIA_SHELL_INTEGRATION");
                        }
                        "pwsh" | "powershell" => {
                            #[cfg(windows)]
                            {
                                cmd.arg("-ExecutionPolicy");
                                cmd.arg("Bypass");
                            }
                            cmd.arg("-NoExit");
                            cmd.arg("-File");
                            cmd.arg(&script_path);
                        }
                        _ => {}
                    }
                }
            }
        }

        // Serialize openpty + fork/spawn to avoid multithreaded fork/allocator hazards.
        let (pair, mut child) = {
            let _spawn_guard = spawn_serialize_lock()
                .lock()
                .map_err(|_| PtyError::LockPoisoned)?;
            let pty_system = native_pty_system();
            let pair = pty_system
                .openpty(PtySize {
                    rows,
                    cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|err| PtyError::SpawnFailed(err.to_string()))?;
            let child = pair
                .slave
                .spawn_command(cmd)
                .map_err(|err| PtyError::SpawnFailed(err.to_string()))?;
            // Drop slave FD immediately in parent so EOF fires cleanly on child exit.
            drop(pair.slave);
            (pair.master, child)
        };

        let pid = child.process_id();
        let start_time_ticks = pid.and_then(|p| inspect_process(p).start_time_ticks);
        let mut killer = child.clone_killer();
        let mut reader = match pair.try_clone_reader() {
            Ok(r) => r,
            Err(err) => {
                kill_and_reap_child(pid, start_time_ticks, Some(&mut killer), &mut child);
                return Err(PtyError::SpawnFailed(err.to_string()));
            }
        };
        let mut writer = match pair.take_writer() {
            Ok(w) => w,
            Err(err) => {
                kill_and_reap_child(pid, start_time_ticks, Some(&mut killer), &mut child);
                return Err(PtyError::SpawnFailed(err.to_string()));
            }
        };

        let log_path = self
            .data_dir
            .join("terminal-history")
            .join(format!("{id}.log"));
        let state = Arc::new((
            Mutex::new(SharedSessionState {
                title: title.clone(),
                cwd: cwd_str.clone(),
                cols,
                rows,
                alive: true,
                exit_code: None,
                scanner: TerminalMetadataScanner::default(),
                history: ScrollbackHistory::new(DEFAULT_SCROLLBACK_BYTES, Some(log_path)),
            }),
            Condvar::new(),
        ));
        let write_queue = Arc::new((
            Mutex::new(WriteQueueState {
                items: VecDeque::new(),
                pending_bytes: 0,
                closed: false,
            }),
            Condvar::new(),
        ));
        let disposed = Arc::new(AtomicBool::new(false));
        let workspace_id_for_waiter = params.workspace_id.clone();

        let handle = Arc::new(PtySessionHandle {
            id: id.clone(),
            pty_id,
            workspace_id: params.workspace_id,
            shell,
            pid,
            start_time_ticks,
            created_at_ms: now_ms(),
            master: Mutex::new(pair),
            killer: Mutex::new(Some(killer)),
            write_queue: Arc::clone(&write_queue),
            state: Arc::clone(&state),
            disposed: Arc::clone(&disposed),
        });

        let child_slot = Arc::new(Mutex::new(Some(child)));
        let rollback = || {
            if let Ok(mut m) = self.sessions.lock() {
                m.remove(&id);
            }
            if let Ok(mut idx) = self.pty_id_index.lock() {
                idx.remove(&pty_id);
            }
            handle.disposed.store(true, Ordering::Relaxed);
            if let Ok(mut wq) = handle.write_queue.0.lock() {
                wq.closed = true;
                handle.write_queue.1.notify_all();
            }
            let mut killer_box = handle.killer.lock().ok().and_then(|mut k| k.take());
            if let Ok(mut slot) = child_slot.lock()
                && let Some(mut c) = slot.take()
            {
                kill_and_reap_child(pid, start_time_ticks, killer_box.as_mut(), &mut c);
            } else if let Some(p) = pid {
                terminate_process_tree(p, start_time_ticks, killer_box.as_mut());
            } else if let Some(ref mut k) = killer_box {
                let _ = k.kill();
            }
            if let Ok(mut st) = handle.state.0.lock() {
                st.alive = false;
                st.history.remove_disk_log();
            }
        };

        // Register in maps BEFORE spawning reader/waiter threads so early stream events
        // always resolve `lookup_id_by_pty_id`. Roll back completely on any error.
        if let Ok(mut m) = self.sessions.lock() {
            m.insert(id.clone(), Arc::clone(&handle));
        } else {
            rollback();
            return Err(PtyError::LockPoisoned);
        }
        if let Ok(mut idx) = self.pty_id_index.lock() {
            idx.insert(pty_id, id.clone());
        } else {
            rollback();
            return Err(PtyError::LockPoisoned);
        }

        // Dedicated writer thread draining bounded 16 MiB write queue.
        let wq_thread = Arc::clone(&write_queue);
        let disposed_writer = Arc::clone(&disposed);
        std::thread::Builder::new()
            .name(format!("pty-write-{pty_id}"))
            .spawn(move || {
                let (lock, cvar) = &*wq_thread;
                loop {
                    let item = {
                        let Ok(mut guard) = lock.lock() else {
                            break;
                        };
                        while guard.items.is_empty() && !guard.closed {
                            let Ok(next) = cvar.wait(guard) else {
                                return;
                            };
                            guard = next;
                        }
                        if guard.closed && guard.items.is_empty() {
                            break;
                        }
                        let next = guard.items.pop_front();
                        if let Some(ref it) = next {
                            guard.pending_bytes = guard.pending_bytes.saturating_sub(it.data.len());
                        }
                        next
                    };

                    if let Some(it) = item {
                        if let Some(expected_fg) = it.expected_fg_pgid
                            && let Some(p) = pid
                        {
                            let snap = inspect_process(p);
                            if snap.fg_pgid != Some(expected_fg) {
                                continue;
                            }
                        }
                        if writer.write_all(&it.data).is_err() || writer.flush().is_err() {
                            if let Ok(mut guard) = lock.lock() {
                                guard.closed = true;
                            }
                            break;
                        }
                    }
                    if disposed_writer.load(Ordering::Relaxed) {
                        break;
                    }
                }
            })
            .map_err(|e| {
                rollback();
                PtyError::SpawnFailed(format!("failed to spawn writer thread: {e}"))
            })?;

        // Dedicated reader thread pumping PTY output into VT scanner, scrollback, and broadcast stream.
        let state_reader = Arc::clone(&state);
        let tx_reader = self.stream_tx.clone();
        let id_reader = id.clone();
        std::thread::Builder::new()
            .name(format!("pty-read-{pty_id}"))
            .spawn(move || {
                let mut buf = [0u8; 8192];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let chunk = buf[..n].to_vec();
                            let (lock, cvar) = &*state_reader;
                            if let Ok(mut st) = lock.lock() {
                                st.scanner.feed(&chunk);
                                if let Some(new_cwd) = st.scanner.cwd.clone() {
                                    st.cwd = new_cwd;
                                }
                                if let Some(new_title) = st.scanner.title.clone() {
                                    st.title = new_title;
                                }
                                st.history.append(&chunk);
                                cvar.notify_all();
                            }
                            let _ = tx_reader.send(PtyStreamEvent::Data {
                                id: id_reader.clone(),
                                pty_id,
                                data: chunk,
                            });
                        }
                    }
                }
            })
            .map_err(|e| {
                rollback();
                PtyError::SpawnFailed(format!("failed to spawn reader thread: {e}"))
            })?;

        // Dedicated waiter thread observing child exit and closing the write queue.
        let child_waiter = Arc::clone(&child_slot);
        let state_waiter = Arc::clone(&state);
        let wq_waiter = Arc::clone(&write_queue);
        let tx_waiter = self.stream_tx.clone();
        let exit_tx_waiter = self.exit_tx.clone();
        let callbacks_waiter = Arc::clone(&self.exit_callbacks);
        let id_waiter = id.clone();
        std::thread::Builder::new()
            .name(format!("pty-wait-{pty_id}"))
            .spawn(move || {
                let Some(mut child) = child_waiter.lock().ok().and_then(|mut g| g.take()) else {
                    return;
                };
                let exit_code = match child.wait() {
                    Ok(status) => Some(i32::try_from(status.exit_code()).unwrap_or(1)),
                    Err(_) => None,
                };
                if let Ok(mut wq) = wq_waiter.0.lock() {
                    wq.closed = true;
                    wq_waiter.1.notify_all();
                }
                let (lock, cvar) = &*state_waiter;
                if let Ok(mut st) = lock.lock() {
                    st.alive = false;
                    st.exit_code = exit_code;
                    cvar.notify_all();
                }
                let _ = tx_waiter.send(PtyStreamEvent::Exit {
                    id: id_waiter.clone(),
                    pty_id,
                    exit_code,
                });
                let exit_event = PtyExitEvent {
                    id: id_waiter,
                    pty_id,
                    workspace_id: workspace_id_for_waiter,
                    exit_code,
                };
                let _ = exit_tx_waiter.send(exit_event.clone());
                let cbs: Vec<ExitCallback> = callbacks_waiter
                    .lock()
                    .map(|list| list.clone())
                    .unwrap_or_default();
                for cb in cbs {
                    cb(&exit_event);
                }
            })
            .map_err(|e| {
                rollback();
                PtyError::SpawnFailed(format!("failed to spawn waiter thread: {e}"))
            })?;

        Ok(snapshot_session(&handle))
    }

    fn get_handle(&self, id: &str) -> Result<Arc<PtySessionHandle>, PtyError> {
        self.sessions
            .lock()
            .map_err(|_| PtyError::LockPoisoned)?
            .get(id)
            .cloned()
            .ok_or_else(|| PtyError::NotFound(id.to_owned()))
    }

    pub fn lookup_id_by_pty_id(&self, pty_id: u32) -> Option<String> {
        self.pty_id_index
            .lock()
            .ok()
            .and_then(|map| map.get(&pty_id).cloned())
    }

    pub fn list(&self) -> Result<Vec<TerminalSessionInfo>, PtyError> {
        let handles: Vec<Arc<PtySessionHandle>> = self
            .sessions
            .lock()
            .map_err(|_| PtyError::LockPoisoned)?
            .values()
            .cloned()
            .collect();
        let mut out: Vec<TerminalSessionInfo> =
            handles.iter().map(|h| snapshot_session(h)).collect();
        out.sort_by_key(|s| s.pty_id);
        Ok(out)
    }

    pub fn get(&self, id: &str) -> Result<TerminalSessionInfo, PtyError> {
        let h = self.get_handle(id)?;
        Ok(snapshot_session(&h))
    }

    /// Writes bytes to a PTY's bounded 16 MiB queue (with 4 KiB control-write headroom).
    /// When `expected_fg_pgid` is set, verifies the foreground process group before enqueueing.
    pub fn write(
        &self,
        id: &str,
        data: &[u8],
        expected_fg_pgid: Option<i32>,
    ) -> Result<(), PtyError> {
        let handle = self.get_handle(id)?;
        if let Some(expected) = expected_fg_pgid {
            let actual = handle.pid.and_then(|p| inspect_process(p).fg_pgid);
            if actual != Some(expected) {
                return Err(PtyError::FenceMismatch { expected, actual });
            }
        }

        let (lock, cvar) = &*handle.write_queue;
        let mut guard = lock.lock().map_err(|_| PtyError::LockPoisoned)?;
        if guard.closed {
            return Err(PtyError::InputClosed);
        }

        let cap = if data.len() <= CONTROL_WRITE_MAX_LEN {
            MAX_PENDING_WRITE_BYTES + CONTROL_WRITE_HEADROOM_BYTES
        } else {
            MAX_PENDING_WRITE_BYTES
        };
        if guard.pending_bytes.saturating_add(data.len()) > cap {
            // Do NOT latch `closed` on transient queue saturation.
            return Err(PtyError::WriteBufferFull);
        }

        guard.pending_bytes = guard.pending_bytes.saturating_add(data.len());
        guard.items.push_back(WriteQueueItem {
            data: data.to_vec(),
            expected_fg_pgid,
        });
        cvar.notify_one();
        Ok(())
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<(), PtyError> {
        if cols == 0 || rows == 0 || cols > 1000 || rows > 500 {
            return Err(PtyError::InvalidDimensions { cols, rows });
        }
        let handle = self.get_handle(id)?;
        // Hold `master` across both the OS ioctl resize and state dimension update so
        // concurrent resize calls cannot leave PTY size and stored dimensions out of sync.
        let master = handle.master.lock().map_err(|_| PtyError::LockPoisoned)?;
        master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|err| PtyError::SpawnFailed(err.to_string()))?;
        let mut st = handle.state.0.lock().map_err(|_| PtyError::LockPoisoned)?;
        st.cols = cols;
        st.rows = rows;
        Ok(())
    }

    pub fn read(
        &self,
        id: &str,
        offset_bytes: Option<u64>,
        max_bytes: usize,
        strip_ansi: bool,
    ) -> Result<ReadTerminalResult, PtyError> {
        let handle = self.get_handle(id)?;
        let st = handle.state.0.lock().map_err(|_| PtyError::LockPoisoned)?;
        let cap = max_bytes.clamp(4, DEFAULT_SCROLLBACK_BYTES);
        let (content, next_offset_bytes) =
            st.history
                .read_from_offset(offset_bytes, cap, strip_ansi, st.alive);
        Ok(ReadTerminalResult {
            id: handle.id.clone(),
            content,
            total_bytes: st.history.total_bytes(),
            next_offset_bytes,
            alive: st.alive,
            exit_code: st.exit_code,
        })
    }

    /// Blocks until `pattern` appears in stripped scrollback, child exits (if `wait_for_exit`),
    /// or `timeout` elapses.
    pub fn wait(
        &self,
        id: &str,
        pattern: Option<&str>,
        wait_for_exit: bool,
        timeout: Duration,
    ) -> Result<WaitTerminalResult, PtyError> {
        let handle = self.get_handle(id)?;
        let effective_pattern = pattern.filter(|p| !p.is_empty());
        let deadline =
            Instant::now() + timeout.clamp(Duration::from_millis(50), Duration::from_secs(60));
        let (lock, cvar) = &*handle.state;
        let mut guard = lock.lock().map_err(|_| PtyError::LockPoisoned)?;

        loop {
            let tail = guard.history.tail_text(65_536, true);
            let pattern_matched = effective_pattern.is_some_and(|pat| tail.contains(pat));
            if pattern_matched && !wait_for_exit {
                return Ok(WaitTerminalResult {
                    matched: true,
                    timed_out: false,
                    exited: !guard.alive,
                    exit_code: guard.exit_code,
                    tail,
                });
            }
            if !guard.alive {
                return Ok(WaitTerminalResult {
                    matched: effective_pattern.is_none() || pattern_matched,
                    timed_out: false,
                    exited: true,
                    exit_code: guard.exit_code,
                    tail,
                });
            }

            let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                return Ok(WaitTerminalResult {
                    matched: pattern_matched,
                    timed_out: true,
                    exited: !guard.alive,
                    exit_code: guard.exit_code,
                    tail,
                });
            };
            let (next_guard, _) = cvar
                .wait_timeout(guard, rem)
                .map_err(|_| PtyError::LockPoisoned)?;
            guard = next_guard;
        }
    }

    pub fn kill(&self, id: &str) -> Result<bool, PtyError> {
        let handle = self
            .sessions
            .lock()
            .map_err(|_| PtyError::LockPoisoned)?
            .remove(id);
        let Some(handle) = handle else {
            return Ok(false);
        };
        if let Ok(mut idx) = self.pty_id_index.lock() {
            idx.remove(&handle.pty_id);
        }
        handle.terminate_and_reap(REAP_WAIT_TIMEOUT);
        if let Ok(mut st) = handle.state.0.lock() {
            st.history.remove_disk_log();
        }
        Ok(true)
    }

    /// Returns `true` if any live terminal is currently attached to `workspace_id`.
    /// Used by `TerminalSafetyHoldProvider` to prevent Workspace Cleanup from deleting active workspaces.
    pub fn has_active_terminals_for_workspace(&self, workspace_id: &str) -> Result<bool, PtyError> {
        let map = self.sessions.lock().map_err(|_| PtyError::LockPoisoned)?;
        for handle in map.values() {
            if handle.workspace_id.as_deref() == Some(workspace_id)
                && handle.state.0.lock().map(|st| st.alive).unwrap_or(true)
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Suspends or terminates live terminals for a sleeping workspace (workspace sleep coordination).
    pub fn kill_terminals_for_workspace(&self, workspace_id: &str) -> Result<usize, PtyError> {
        let ids: Vec<String> = self
            .sessions
            .lock()
            .map_err(|_| PtyError::LockPoisoned)?
            .values()
            .filter(|h| h.workspace_id.as_deref() == Some(workspace_id))
            .map(|h| h.id.clone())
            .collect();
        let mut killed = 0usize;
        for id in ids {
            if self.kill(&id)? {
                killed += 1;
            }
        }
        Ok(killed)
    }

    /// Discovers OS listening TCP ports and attributes them to active terminals & workspaces
    /// by matching listening PIDs against each terminal's shell PID and descendant process tree.
    pub fn discover_ports(&self) -> Result<Vec<ListeningPortInfo>, PtyError> {
        if let Ok(guard) = self.ports_cache.lock()
            && let Some((cached_at, cached_ports)) = guard.as_ref()
            && cached_at.elapsed() < PORTS_CACHE_TTL
        {
            return Ok(cached_ports.clone());
        }

        let sessions = self.list()?;
        let mut pid_owner: HashMap<u32, (String, Option<String>)> = HashMap::new();
        let mut priority_pids: Vec<u32> = Vec::new();
        for sess in sessions.into_iter().filter(|s| s.alive) {
            if let Some(root_pid) = sess.pid {
                priority_pids.push(root_pid);
                pid_owner.insert(root_pid, (sess.id.clone(), sess.workspace_id.clone()));
                for child in descendant_pids(root_pid) {
                    priority_pids.push(child);
                    pid_owner.insert(child, (sess.id.clone(), sess.workspace_id.clone()));
                }
            }
        }
        let mut ports = discover_listening_ports_with_priority(&priority_pids);
        for port in &mut ports {
            if let Some(pid) = port.pid
                && let Some((term_id, ws_id)) = pid_owner.get(&pid)
            {
                port.terminal_id = Some(term_id.clone());
                port.workspace_id = ws_id.clone();
            }
        }
        if let Ok(mut guard) = self.ports_cache.lock() {
            *guard = Some((Instant::now(), ports.clone()));
        }
        Ok(ports)
    }
}

fn snapshot_session(handle: &PtySessionHandle) -> TerminalSessionInfo {
    let snap = handle.pid.map(inspect_process);
    let (title, cwd, cols, rows, alive, exit_code, prompt_ready, advertised_urls) = handle
        .state
        .0
        .lock()
        .map(|st| {
            (
                st.title.clone(),
                st.cwd.clone(),
                st.cols,
                st.rows,
                st.alive,
                st.exit_code,
                st.scanner.prompt_ready,
                st.scanner.advertised_urls.clone(),
            )
        })
        .unwrap_or_else(|_| {
            (
                handle.shell.clone(),
                String::new(),
                100,
                30,
                false,
                None,
                false,
                Vec::new(),
            )
        });

    TerminalSessionInfo {
        id: handle.id.clone(),
        pty_id: handle.pty_id,
        workspace_id: handle.workspace_id.clone(),
        title,
        cwd,
        shell: handle.shell.clone(),
        cols,
        rows,
        pid: handle.pid,
        fg_pgid: snap.as_ref().and_then(|s| s.fg_pgid),
        fg_process: snap.and_then(|s| s.process_name),
        alive,
        exit_code,
        prompt_ready,
        advertised_urls,
        created_at_ms: handle.created_at_ms,
    }
}

fn default_shell() -> String {
    #[cfg(windows)]
    {
        std::env::var("COMSPEC").unwrap_or_else(|_| "powershell.exe".to_owned())
    }
    #[cfg(not(windows))]
    {
        std::env::var("SHELL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "/bin/sh".to_owned())
    }
}

fn kill_and_reap_child(
    pid: Option<u32>,
    start_time_ticks: Option<u64>,
    killer: Option<&mut Box<dyn portable_pty::ChildKiller + Send + Sync>>,
    child: &mut Box<dyn portable_pty::Child + Send + Sync>,
) {
    if let Some(p) = pid {
        terminate_process_tree(p, start_time_ticks, killer);
    } else if let Some(k) = killer {
        let _ = k.kill();
    }
    reap_child_bounded(child, REAP_WAIT_TIMEOUT);
}

fn reap_child_bounded(child: &mut Box<dyn portable_pty::Child + Send + Sync>, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) | Err(_) => return,
            Ok(None) => {
                let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                    let _ = child.kill();
                    let _ = child.try_wait();
                    return;
                };
                std::thread::sleep(rem.min(Duration::from_millis(10)));
            }
        }
    }
}

fn shell_basename(shell: &str) -> String {
    let trimmed = shell.trim();
    let base = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed);
    if base.is_empty() {
        "sh".to_owned()
    } else {
        base.to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn real_pty_spawn_write_read_wait_resize_and_kill_roundtrip() {
        let dir = std::env::temp_dir().join(format!("harpia-pty-it-{}", uuid::Uuid::new_v4()));
        let mgr = PtyManager::new(dir.clone()).with_max_terminals(4);

        let shell = if cfg!(windows) {
            "cmd.exe".to_owned()
        } else {
            "/bin/sh".to_owned()
        };
        let eol = if cfg!(windows) { "\r\n" } else { "\n" };
        let created = mgr.spawn(CreateTerminalParams {
            workspace_id: Some("ws-test-1".to_owned()),
            cwd: None,
            shell: Some(shell),
            args: None,
            title: Some("integration-shell".to_owned()),
            cols: Some(80),
            rows: Some(24),
            inject_shell_integration: Some(false),
        });
        assert!(created.is_ok(), "spawn failed: {created:?}");
        let Ok(sess) = created else { return };
        assert!(sess.alive);
        assert!(
            mgr.has_active_terminals_for_workspace("ws-test-1")
                .is_ok_and(|a| a)
        );

        assert!(mgr.resize(&sess.id, 120, 40).is_ok());
        assert!(
            mgr.write(
                &sess.id,
                format!("echo HARPIA_PTY_OK_99{eol}").as_bytes(),
                None
            )
            .is_ok()
        );

        let waited = mgr.wait(
            &sess.id,
            Some("HARPIA_PTY_OK_99"),
            false,
            Duration::from_secs(5),
        );
        assert!(waited.is_ok());
        if let Ok(w) = waited {
            assert!(w.matched, "expected pattern in tail: {}", w.tail);
            assert!(!w.timed_out);
        }

        // Fenced write with wrong fg_pgid must be rejected
        assert!(matches!(
            mgr.write(
                &sess.id,
                format!("echo nope{eol}").as_bytes(),
                Some(999_999_999)
            ),
            Err(PtyError::FenceMismatch { .. })
        ));

        // Clean exit
        assert!(
            mgr.write(&sess.id, format!("exit 0{eol}").as_bytes(), None)
                .is_ok()
        );
        let exit_wait = mgr.wait(&sess.id, None, true, Duration::from_secs(5));
        assert!(exit_wait.is_ok_and(|w| w.exited));

        assert!(mgr.kill(&sess.id).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn kill_terminates_descendant_process_tree() {
        let dir = std::env::temp_dir().join(format!("harpia-pty-tree-{}", uuid::Uuid::new_v4()));
        let mgr = PtyManager::new(dir.clone()).with_max_terminals(4);

        let created = mgr.spawn(CreateTerminalParams {
            workspace_id: Some("ws-tree".to_owned()),
            cwd: None,
            shell: Some("/bin/sh".to_owned()),
            args: None,
            title: Some("tree-test".to_owned()),
            cols: Some(80),
            rows: Some(24),
            inject_shell_integration: Some(false),
        });
        assert!(created.is_ok(), "spawn failed: {created:?}");
        let Ok(sess) = created else { return };

        // Spawn a subshell holding a background grandchild `sleep 60` so we verify
        // both direct children and grandchildren are killed when the PTY session closes.
        // Split the token across printf args so PTY local echo never matches the wait pattern.
        let cmd = "sh -c 'sleep 60 & printf \"%s=%s\\n\" HARPIA_GC_PID \"$!\"; wait' &\n";
        assert!(mgr.write(&sess.id, cmd.as_bytes(), None).is_ok());

        let waited = mgr.wait(
            &sess.id,
            Some("HARPIA_GC_PID="),
            false,
            Duration::from_secs(5),
        );
        assert!(waited.is_ok());
        let grandchild_pid = waited.ok().and_then(|w| {
            w.tail
                .lines()
                .filter_map(|line| line.split_once("HARPIA_GC_PID="))
                .filter_map(|(_, rest)| {
                    rest.trim()
                        .chars()
                        .take_while(|c| c.is_ascii_digit())
                        .collect::<String>()
                        .parse::<u32>()
                        .ok()
                })
                .next()
        });
        assert!(
            grandchild_pid.is_some(),
            "expected grandchild PID to be reported"
        );
        let Some(gc_pid) = grandchild_pid else { return };
        assert!(
            crate::process_inspect::is_process_alive(gc_pid),
            "grandchild {gc_pid} should be alive before kill"
        );

        assert!(mgr.kill(&sess.id).is_ok_and(|killed| killed));

        // Give the kernel a short window to finish process teardown after SIGKILL.
        let deadline = Instant::now() + Duration::from_secs(2);
        while crate::process_inspect::is_process_alive(gc_pid) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        let alive_after_kill = crate::process_inspect::is_process_alive(gc_pid);
        if alive_after_kill {
            // Defensive cleanup in case of test failure.
            let _ = std::process::Command::new("kill")
                .args(["-s", "KILL", "--", &gc_pid.to_string()])
                .status();
        }
        assert!(
            !alive_after_kill,
            "grandchild {gc_pid} must not survive PtyManager::kill"
        );
        if let Some(root_pid) = sess.pid {
            assert!(
                !crate::process_inspect::is_process_alive(root_pid),
                "shell {root_pid} must not survive PtyManager::kill"
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_resize_keeps_master_and_stored_dimensions_atomic() {
        let dir = std::env::temp_dir().join(format!("harpia-pty-resize-{}", uuid::Uuid::new_v4()));
        let mgr = Arc::new(PtyManager::new(dir.clone()).with_max_terminals(4));
        let shell = if cfg!(windows) {
            "cmd.exe".to_owned()
        } else {
            "/bin/sh".to_owned()
        };
        let created = mgr.spawn(CreateTerminalParams {
            workspace_id: None,
            cwd: None,
            shell: Some(shell),
            args: None,
            title: Some("resize-race".to_owned()),
            cols: Some(80),
            rows: Some(24),
            inject_shell_integration: Some(false),
        });
        assert!(created.is_ok(), "spawn failed: {created:?}");
        let Ok(sess) = created else { return };

        let mut threads = Vec::new();
        for t in 0..8u16 {
            let mgr_clone = Arc::clone(&mgr);
            let id_clone = sess.id.clone();
            threads.push(std::thread::spawn(move || {
                for step in 0..25u16 {
                    let cols = 60 + (t * 7 + step) % 80;
                    let rows = 20 + (t * 5 + step) % 40;
                    let res = mgr_clone.resize(&id_clone, cols, rows);
                    assert!(res.is_ok(), "concurrent resize failed: {res:?}");
                }
            }));
        }
        for handle in threads {
            assert!(handle.join().is_ok());
        }

        let info = mgr.get(&sess.id);
        assert!(info.is_ok());
        let master_size = mgr
            .get_handle(&sess.id)
            .ok()
            .and_then(|h| h.master.lock().ok().and_then(|m| m.get_size().ok()));
        if let (Ok(info), Some(actual)) = (info, master_size) {
            assert_eq!(
                (info.cols, info.rows),
                (actual.cols, actual.rows),
                "stored dimensions must match OS PTY master size after concurrent resizes"
            );
        } else {
            assert!(master_size.is_some(), "expected OS PTY master size");
        }

        assert!(mgr.kill(&sess.id).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn non_zero_exit_code_propagates_to_wait_lookup_stream_and_callbacks() {
        let dir = std::env::temp_dir().join(format!("harpia-pty-exit-{}", uuid::Uuid::new_v4()));
        let mgr = PtyManager::new(dir.clone()).with_max_terminals(4);
        let mut stream_rx = mgr.subscribe();
        let mut exit_rx = mgr.subscribe_exits();

        let callback_events: Arc<Mutex<Vec<PtyExitEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let cb_capture = Arc::clone(&callback_events);
        mgr.on_exit(move |evt| {
            if let Ok(mut list) = cb_capture.lock() {
                list.push(evt.clone());
            }
        });

        let (shell, args) = if cfg!(windows) {
            (
                "cmd.exe".to_owned(),
                Some(vec!["/C".to_owned(), "exit 42".to_owned()]),
            )
        } else {
            (
                "/bin/sh".to_owned(),
                Some(vec!["-c".to_owned(), "exit 42".to_owned()]),
            )
        };

        let created = mgr.spawn(CreateTerminalParams {
            workspace_id: Some("ws-exit".to_owned()),
            cwd: None,
            shell: Some(shell),
            args,
            title: Some("exit-42".to_owned()),
            cols: Some(80),
            rows: Some(24),
            inject_shell_integration: Some(false),
        });
        assert!(created.is_ok(), "spawn failed: {created:?}");
        let Ok(sess) = created else { return };

        let waited = mgr.wait(&sess.id, None, true, Duration::from_secs(5));
        assert!(waited.is_ok());
        if let Ok(w) = waited {
            assert!(w.exited);
            assert_eq!(w.exit_code, Some(42));
        }

        assert_eq!(mgr.exit_code(&sess.id).ok().flatten(), Some(42));
        assert_eq!(mgr.get(&sess.id).ok().and_then(|s| s.exit_code), Some(42));

        // Verify dedicated exit broadcast channel delivered the event.
        let mut saw_exit_channel = false;
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            match exit_rx.try_recv() {
                Ok(evt) if evt.id == sess.id => {
                    assert_eq!(evt.pty_id, sess.pty_id);
                    assert_eq!(evt.workspace_id.as_deref(), Some("ws-exit"));
                    assert_eq!(evt.exit_code, Some(42));
                    saw_exit_channel = true;
                    break;
                }
                Ok(_) => continue,
                Err(broadcast::error::TryRecvError::Empty) => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(_) => break,
            }
        }
        assert!(
            saw_exit_channel,
            "expected PtyExitEvent on subscribe_exits()"
        );

        // Verify legacy PtyStreamEvent::Exit also carried exit_code = Some(42).
        let mut saw_stream_exit = false;
        while let Ok(evt) = stream_rx.try_recv() {
            if let PtyStreamEvent::Exit { id, exit_code, .. } = evt
                && id == sess.id
            {
                assert_eq!(exit_code, Some(42));
                saw_stream_exit = true;
                break;
            }
        }
        assert!(
            saw_stream_exit,
            "expected PtyStreamEvent::Exit on subscribe()"
        );

        // Verify synchronous on_exit callback fired with exit_code = Some(42).
        let cb_deadline = Instant::now() + Duration::from_secs(2);
        let mut saw_callback = false;
        while Instant::now() < cb_deadline {
            if let Ok(list) = callback_events.lock()
                && let Some(evt) = list.iter().find(|e| e.id == sess.id)
            {
                assert_eq!(evt.exit_code, Some(42));
                saw_callback = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(saw_callback, "expected on_exit callback to fire");

        assert!(mgr.kill(&sess.id).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn interactive_bash_shell_integration_loads_bashrc_and_emits_osc() {
        let bash_path = ["/usr/bin/bash", "/bin/bash"]
            .into_iter()
            .find(|p| std::path::Path::new(p).is_file());
        let Some(bash) = bash_path else {
            return;
        };

        let dir = std::env::temp_dir().join(format!("harpia-pty-bash-{}", uuid::Uuid::new_v4()));
        let fake_home = dir.join("home");
        let subdir = dir.join("subdir");
        let _ = std::fs::create_dir_all(&fake_home);
        let _ = std::fs::create_dir_all(&subdir);
        let _ = std::fs::write(
            fake_home.join(".bashrc"),
            "export HARPIA_BASHRC_MARKER=loaded_ok\n",
        );

        let mgr = PtyManager::new(dir.clone()).with_max_terminals(4);
        let mut env = std::collections::BTreeMap::new();
        env.insert("HOME".to_owned(), fake_home.to_string_lossy().into_owned());
        let created = mgr.spawn_with_env(
            CreateTerminalParams {
                workspace_id: None,
                cwd: Some(dir.to_string_lossy().into_owned()),
                shell: Some(bash.to_owned()),
                args: None,
                title: Some("bash-int".to_owned()),
                cols: Some(80),
                rows: Some(24),
                inject_shell_integration: Some(true),
            },
            &env,
        );
        assert!(created.is_ok(), "spawn failed: {created:?}");
        let Ok(sess) = created else { return };

        // Wait for interactive prompt readiness via OSC 133/777.
        let ready_deadline = Instant::now() + Duration::from_secs(5);
        let mut prompt_ready = false;
        while Instant::now() < ready_deadline {
            if mgr.get(&sess.id).is_ok_and(|s| s.prompt_ready) {
                prompt_ready = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        assert!(
            prompt_ready,
            "interactive bash should emit OSC 133/777 prompt_ready"
        );

        // Verify user's ~/.bashrc was sourced and OSC 7 updates cwd after cd.
        let check_cmd = format!(
            "cd \"{}\" && echo MARKER=$HARPIA_BASHRC_MARKER\n",
            subdir.to_string_lossy()
        );
        assert!(mgr.write(&sess.id, check_cmd.as_bytes(), None).is_ok());
        let waited = mgr.wait(
            &sess.id,
            Some("MARKER=loaded_ok"),
            false,
            Duration::from_secs(5),
        );
        assert!(waited.is_ok_and(|w| w.matched));

        let cwd_deadline = Instant::now() + Duration::from_secs(2);
        let expected_cwd = subdir.to_string_lossy().into_owned();
        let mut cwd_updated = false;
        while Instant::now() < cwd_deadline {
            if mgr.get(&sess.id).is_ok_and(|s| s.cwd == expected_cwd) {
                cwd_updated = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        assert!(
            cwd_updated,
            "expected OSC 7 to update cwd to {expected_cwd}"
        );

        assert!(mgr.kill(&sess.id).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
