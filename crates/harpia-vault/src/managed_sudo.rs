use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock, mpsc};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use harpia_protocol::{
    SudoAddRuleParams, SudoApprovalDecisionParams, SudoApprovalDecisionResult, SudoApprovalRequest,
    SudoClassifyResult, SudoCommandClass, SudoRule, SudoRunParams, SudoRunResult,
    SudoSessionStatus,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use zeroize::{Zeroize, Zeroizing};

use crate::audit::{AuditError, SealedAuditLog};
use crate::sealing::{
    HostSecretStore, SealingError, SecretScrubber, check_regular_file_present,
    write_atomic_owner_only,
};

const RULES_FILE_VERSION: u32 = 1;
const RULES_AAD: &str = "harpia-managed-sudo-rules/v1";
const RAM_SESSION_AAD: &[u8] = b"harpia-managed-sudo-session/v1";
const DEFAULT_TTL_SECONDS: u64 = 3600;
const MIN_TTL_SECONDS: u64 = 60;
const MAX_TTL_SECONDS: u64 = 12 * 3600;
const APPROVAL_TIMEOUT_SECS: u64 = 300;
const GRANT_TTL_MS: u64 = 120_000;
const DEFAULT_EXEC_TIMEOUT_MS: u64 = 120_000;
const MAX_EXEC_TIMEOUT_MS: u64 = 600_000;
const OS_SUDO_CACHE_PROBE_TTL_MS: u64 = 15_000;
const MAX_OUTPUT_BYTES: u64 = 4 * 1024 * 1024;
const TIMEOUT_REAP_GRACE_MS: u64 = 250;

const SAFE_SUDO_PATH: &str = "/usr/sbin:/usr/bin:/sbin:/bin";

const TRUSTED_BIN_PREFIXES: &[&str] = &[
    "/usr/bin/",
    "/usr/sbin/",
    "/bin/",
    "/sbin/",
    "/usr/local/bin/",
    "/usr/local/sbin/",
];

/// Executables that can trivially escape into arbitrary root shells or rewrite privilege policy.
/// Sorted alphabetically for O(log N) binary search with zero heap allocations.
const HARD_DENIED_EXECUTABLES: &[&str] = &[
    "ash", "at", "awk", "bash", "bun", "chpasswd", "chroot", "crontab", "csh", "dash", "dd",
    "deno", "doas", "env", "find", "fish", "gawk", "gdb", "groupmod", "ksh", "ltrace", "lua",
    "mawk", "node", "nodejs", "nsenter", "passwd", "perl", "php", "pkexec", "printenv", "python",
    "python2", "python3", "ruby", "sed", "sh", "strace", "su", "sudo", "tcsh", "unshare",
    "useradd", "userdel", "usermod", "visudo", "xargs", "zsh",
];

const DENIED_SENSITIVE_PATHS: &[&str] = &[
    "/etc/sudoers",
    "/etc/shadow",
    "/etc/gshadow",
    "/etc/passwd",
    "/etc/pam.d",
    "authorized_keys",
    "host-master.key",
    "sudo-rules.json",
    "scoped-secrets.json",
    "cli-profiles.json",
    "api-keys.json",
];

const DANGEROUS_EXTRA_ARGS: &[&str] = &[
    "-e",
    "--eval",
    "--exec",
    "-exec",
    "-execdir",
    "-ok",
    "--command",
];

const HARD_DENIED_EXEC_FLAGS: &[&str] = &["--exec", "-exec", "-execdir", "--eval", "--command"];

const HARD_DENIED_SYSTEMCTL_SUBCOMMANDS: &[&str] = &[
    "edit",
    "cat",
    "daemon-reexec",
    "set-environment",
    "import-environment",
    "set-property",
    "emergency",
    "rescue",
    "kexec",
];

#[derive(Debug, Error)]
pub enum ManagedSudoError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("sealing error: {0}")]
    Sealing(#[from] SealingError),
    #[error("audit error: {0}")]
    Audit(#[from] AuditError),
    #[error("serde error: {0}")]
    Serde(#[from] serde_json::Error),
    #[error("invalid sudo rule or command: {0}")]
    InvalidArg(String),
    #[error("unsupported sudo rules file version: {0}")]
    UnsupportedVersion(u32),
    #[error("sudo rule not found: {0}")]
    NotFound(String),
    #[error("sudo command denied by security policy: {0}")]
    Denied(String),
    #[error("Managed Sudo is disabled in Harpia Settings")]
    Disabled,
    #[error("sudo session is locked; unlock in Harpia or provide password in approval modal")]
    SessionLocked,
    #[error("invalid sudo password")]
    InvalidPassword,
    #[error("sudo approval denied by user")]
    ApprovalDenied,
    #[error("sudo approval timed out waiting for user response")]
    ApprovalTimeout,
    #[error("pending sudo approval not found: {0}")]
    ApprovalNotFound(String),
    #[error("sudo execution timed out after {0}ms")]
    ExecutionTimeout(u64),
    #[error("lock poisoned")]
    LockPoisoned,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SudoExecOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

/// Abstracts OS `sudo` invocation so unit tests can exercise real policy, crypto, and approval flows.
pub trait SudoExecutor: Send + Sync {
    fn verify_password(&self, password: &Zeroizing<String>) -> Result<bool, ManagedSudoError>;
    fn execute(
        &self,
        executable: &str,
        args: &[String],
        cwd: Option<&Path>,
        password: &Zeroizing<String>,
        timeout_ms: u64,
    ) -> Result<SudoExecOutput, ManagedSudoError>;
    fn is_os_sudo_cached(&self) -> bool;
}

pub struct SystemSudoExecutor;

impl SystemSudoExecutor {
    fn invalidate_os_timestamp() {
        let _ = Command::new("sudo")
            .arg("-k")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }

    fn invalidate_os_timestamp_async() {
        let _ = std::thread::Builder::new()
            .name("harpia-sudo-k".to_owned())
            .spawn(Self::invalidate_os_timestamp);
    }

    fn run_with_password(
        executable: &str,
        args: &[String],
        cwd: Option<&Path>,
        password: &Zeroizing<String>,
        timeout_ms: u64,
    ) -> Result<SudoExecOutput, ManagedSudoError> {
        let mut cmd = Command::new("sudo");
        cmd.env_clear()
            .env("PATH", SAFE_SUDO_PATH)
            .env("LC_ALL", "C")
            .arg("-k")
            .arg("-S")
            .arg("-p")
            .arg("")
            .arg("--")
            .arg(executable)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }

        let mut child = cmd.spawn()?;
        if let Some(mut stdin) = child.stdin.take() {
            let mut payload = Zeroizing::new(String::with_capacity(password.len() + 1));
            payload.push_str(password.as_str());
            payload.push('\n');
            let _ = stdin.write_all(payload.as_bytes());
            let _ = stdin.flush();
            // Explicitly drop stdin so sudo sees EOF immediately after the password line.
            drop(stdin);
        }

        // Drain stdout and stderr concurrently with a hard byte cap to prevent pipe deadlocks and OOM.
        let stdout_handle = child.stdout.take().map(|reader| {
            std::thread::spawn(move || read_bounded_stream(reader, MAX_OUTPUT_BYTES))
        });
        let stderr_handle = child.stderr.take().map(|reader| {
            std::thread::spawn(move || read_bounded_stream(reader, MAX_OUTPUT_BYTES))
        });

        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        let mut backoff_us: u64 = 200;
        let status = loop {
            match child.try_wait()? {
                Some(status) => break status,
                None => {
                    if Instant::now() >= deadline {
                        terminate_timed_out_child(
                            &mut child,
                            Duration::from_millis(TIMEOUT_REAP_GRACE_MS),
                        );
                        // Detach reader threads instead of joining, because an unkillable setuid
                        // child (EPERM) may still hold the write ends of stdout/stderr open.
                        drop(stdout_handle);
                        drop(stderr_handle);
                        Self::invalidate_os_timestamp_async();
                        return Err(ManagedSudoError::ExecutionTimeout(timeout_ms));
                    }
                    std::thread::sleep(Duration::from_micros(backoff_us));
                    backoff_us = (backoff_us.saturating_mul(2)).min(10_000);
                }
            }
        };

        Self::invalidate_os_timestamp_async();
        let stdout_bytes = stdout_handle
            .and_then(|h| h.join().ok())
            .unwrap_or_default();
        let stderr_bytes = stderr_handle
            .and_then(|h| h.join().ok())
            .unwrap_or_default();

        Ok(SudoExecOutput {
            exit_code: status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&stdout_bytes).into_owned(),
            stderr: String::from_utf8_lossy(&stderr_bytes).into_owned(),
        })
    }
}

impl SudoExecutor for SystemSudoExecutor {
    fn verify_password(&self, password: &Zeroizing<String>) -> Result<bool, ManagedSudoError> {
        let out = Self::run_with_password("true", &[], None, password, 15_000)?;
        Ok(out.exit_code == 0)
    }

    fn execute(
        &self,
        executable: &str,
        args: &[String],
        cwd: Option<&Path>,
        password: &Zeroizing<String>,
        timeout_ms: u64,
    ) -> Result<SudoExecOutput, ManagedSudoError> {
        Self::run_with_password(executable, args, cwd, password, timeout_ms)
    }

    fn is_os_sudo_cached(&self) -> bool {
        Command::new("sudo")
            .arg("-n")
            .arg("true")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }
}

/// Encrypted in-memory sudo session using a process-ephemeral AES-256-GCM key.
/// Pre-expands the AES-256 cipher schedule once on unlock; wiped on lock, expiration, or drop.
struct EncryptedMemorySession {
    cipher: Aes256Gcm,
    nonce: [u8; 12],
    ciphertext: Vec<u8>,
    expires_at_ms: u64,
}

impl Drop for EncryptedMemorySession {
    fn drop(&mut self) {
        self.ciphertext.zeroize();
        self.nonce.zeroize();
    }
}

impl EncryptedMemorySession {
    fn seal(password: &Zeroizing<String>, ttl_seconds: u64) -> Result<Self, ManagedSudoError> {
        let mut key = Zeroizing::new([0u8; 32]);
        let mut nonce_bytes = [0u8; 12];
        getrandom::fill(&mut *key).map_err(|_| SealingError::RngFailed)?;
        getrandom::fill(&mut nonce_bytes).map_err(|_| SealingError::RngFailed)?;

        let cipher =
            Aes256Gcm::new_from_slice(&*key).map_err(|_| SealingError::InvalidMasterKey)?;
        let ciphertext = cipher
            .encrypt(
                &Nonce::from(nonce_bytes),
                Payload {
                    msg: password.as_bytes(),
                    aad: RAM_SESSION_AAD,
                },
            )
            .map_err(|_| SealingError::EncryptFailed)?;

        let expires_at_ms = now_ms().saturating_add(ttl_seconds.saturating_mul(1000));
        Ok(Self {
            cipher,
            nonce: nonce_bytes,
            ciphertext,
            expires_at_ms,
        })
    }

    fn is_expired(&self) -> bool {
        now_ms() >= self.expires_at_ms
    }

    fn unseal(&self) -> Result<Zeroizing<String>, ManagedSudoError> {
        if self.is_expired() {
            return Err(ManagedSudoError::SessionLocked);
        }
        let plain = self
            .cipher
            .decrypt(
                &Nonce::from(self.nonce),
                Payload {
                    msg: self.ciphertext.as_slice(),
                    aad: RAM_SESSION_AAD,
                },
            )
            .map_err(|_| SealingError::DecryptFailed)?;
        let text = String::from_utf8(plain).map_err(|_| SealingError::DecryptFailed)?;
        Ok(Zeroizing::new(text))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SealedRulesFile {
    version: u32,
    sealed_rules: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct SudoPolicyState {
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    rules: Vec<SudoRule>,
}

#[derive(Debug, Clone)]
struct ApprovalGrant {
    binding_hash: String,
    expires_at_ms: u64,
}

enum ApprovalOutcome {
    Approved {
        one_time_password: Option<Zeroizing<String>>,
        grant_token: String,
        saved_rule_id: Option<String>,
    },
    Denied,
}

struct PendingApproval {
    request: SudoApprovalRequest,
    tx: mpsc::SyncSender<ApprovalOutcome>,
}

pub enum SudoLifecycleEvent {
    ApprovalRequested(SudoApprovalRequest),
    ApprovalResolved {
        id: String,
        approved: bool,
    },
    SessionChanged {
        enabled: bool,
        unlocked: bool,
        expires_at_ms: Option<u64>,
    },
}

type EventHook = Arc<dyn Fn(SudoLifecycleEvent) + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    modified_ns: u128,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    ctime_ns: i64,
}

struct CachedPolicyState {
    stamp: Option<FileStamp>,
    state: SudoPolicyState,
}

fn stat_regular_file(path: &Path) -> std::io::Result<Option<FileStamp>> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    format!(
                        "vault file '{}' must be a regular non-symlink file",
                        path.display()
                    ),
                ));
            }
            let modified_ns = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            #[cfg(unix)]
            let stamp = {
                use std::os::unix::fs::MetadataExt;
                FileStamp {
                    len: meta.len(),
                    modified_ns,
                    ino: meta.ino(),
                    ctime_ns: meta.ctime().saturating_mul(1_000_000_000) + meta.ctime_nsec(),
                }
            };
            #[cfg(not(unix))]
            let stamp = FileStamp {
                len: meta.len(),
                modified_ns,
            };
            Ok(Some(stamp))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

pub struct ManagedSudoStore {
    rules_path: PathBuf,
    sealer: Arc<HostSecretStore>,
    audit: Arc<SealedAuditLog>,
    executor: Arc<dyn SudoExecutor>,
    file_lock: Mutex<()>,
    state_cache: RwLock<Option<CachedPolicyState>>,
    os_cache_checked_at_ms: AtomicU64,
    os_cache_active: AtomicBool,
    session: Mutex<Option<EncryptedMemorySession>>,
    grants: Mutex<HashMap<String, ApprovalGrant>>,
    pending: Mutex<HashMap<String, PendingApproval>>,
    event_hook: Mutex<Option<EventHook>>,
}

impl ManagedSudoStore {
    pub fn new(vault_dir: &Path, sealer: Arc<HostSecretStore>, audit: Arc<SealedAuditLog>) -> Self {
        Self::with_executor(vault_dir, sealer, audit, Arc::new(SystemSudoExecutor))
    }

    pub fn with_executor(
        vault_dir: &Path,
        sealer: Arc<HostSecretStore>,
        audit: Arc<SealedAuditLog>,
        executor: Arc<dyn SudoExecutor>,
    ) -> Self {
        Self {
            rules_path: vault_dir.join("sudo-rules.json"),
            sealer,
            audit,
            executor,
            file_lock: Mutex::new(()),
            state_cache: RwLock::new(None),
            os_cache_checked_at_ms: AtomicU64::new(0),
            os_cache_active: AtomicBool::new(false),
            session: Mutex::new(None),
            grants: Mutex::new(HashMap::new()),
            pending: Mutex::new(HashMap::new()),
            event_hook: Mutex::new(None),
        }
    }

    pub fn set_event_hook(&self, hook: EventHook) {
        if let Ok(mut guard) = self.event_hook.lock() {
            *guard = Some(hook);
        }
    }

    fn emit_event(&self, evt: SudoLifecycleEvent) {
        let hook = self.event_hook.lock().ok().and_then(|g| g.clone());
        if let Some(cb) = hook {
            cb(evt);
        }
    }

    fn audit_event(&self, subject: &str, action: &str, status: &str, detail: Option<String>) {
        if let Ok(use_id) =
            self.audit
                .record_started("managed-sudo", subject, action, detail.clone())
        {
            let _ =
                self.audit
                    .record_outcome(&use_id, "managed-sudo", subject, action, status, detail);
        }
    }

    fn read_state_fast(&self) -> Result<SudoPolicyState, ManagedSudoError> {
        let current_stamp = stat_regular_file(&self.rules_path)?;
        if let Ok(guard) = self.state_cache.read()
            && let Some(ref cached) = *guard
            && cached.stamp == current_stamp
        {
            return Ok(cached.state.clone());
        }
        let _g = self
            .file_lock
            .lock()
            .map_err(|_| ManagedSudoError::LockPoisoned)?;
        self.load_state_locked()
    }

    fn load_state_locked(&self) -> Result<SudoPolicyState, ManagedSudoError> {
        let stamp = stat_regular_file(&self.rules_path)?;
        if stamp.is_none() {
            let empty = SudoPolicyState::default();
            if let Ok(mut guard) = self.state_cache.write() {
                *guard = Some(CachedPolicyState {
                    stamp: None,
                    state: empty.clone(),
                });
            }
            return Ok(empty);
        }
        if !check_regular_file_present(&self.rules_path)? {
            return Ok(SudoPolicyState::default());
        }
        let raw = fs::read_to_string(&self.rules_path)?;
        let wrapper: SealedRulesFile = serde_json::from_str(&raw)?;
        if wrapper.version != RULES_FILE_VERSION {
            return Err(ManagedSudoError::UnsupportedVersion(wrapper.version));
        }
        let plain = self.sealer.unseal(&wrapper.sealed_rules, RULES_AAD)?;
        let state = if let Ok(st) = serde_json::from_slice::<SudoPolicyState>(&plain) {
            st
        } else {
            let rules: Vec<SudoRule> = serde_json::from_slice(&plain)?;
            SudoPolicyState {
                enabled: false,
                rules,
            }
        };
        if let Ok(mut guard) = self.state_cache.write() {
            *guard = Some(CachedPolicyState {
                stamp,
                state: state.clone(),
            });
        }
        Ok(state)
    }

    fn save_state_locked(&self, state: &SudoPolicyState) -> Result<(), ManagedSudoError> {
        let plain = Zeroizing::new(serde_json::to_vec(state)?);
        let sealed_rules = self.sealer.seal(&plain, RULES_AAD)?;
        let wrapper = SealedRulesFile {
            version: RULES_FILE_VERSION,
            sealed_rules,
        };
        let bytes = serde_json::to_vec_pretty(&wrapper)?;
        write_atomic_owner_only(&self.rules_path, &bytes)?;
        let stamp = stat_regular_file(&self.rules_path)?;
        if let Ok(mut guard) = self.state_cache.write() {
            *guard = Some(CachedPolicyState {
                stamp,
                state: state.clone(),
            });
        }
        Ok(())
    }

    fn cached_os_sudo_active(&self) -> bool {
        let now = now_ms();
        let last = self.os_cache_checked_at_ms.load(Ordering::Relaxed);
        if last != 0 && now.saturating_sub(last) < OS_SUDO_CACHE_PROBE_TTL_MS {
            return self.os_cache_active.load(Ordering::Relaxed);
        }
        let active = self.executor.is_os_sudo_cached();
        self.os_cache_active.store(active, Ordering::Relaxed);
        self.os_cache_checked_at_ms.store(now, Ordering::Relaxed);
        active
    }

    pub fn is_enabled(&self) -> Result<bool, ManagedSudoError> {
        Ok(self.read_state_fast()?.enabled)
    }

    pub fn set_enabled(&self, enabled: bool) -> Result<SudoSessionStatus, ManagedSudoError> {
        {
            let _g = self
                .file_lock
                .lock()
                .map_err(|_| ManagedSudoError::LockPoisoned)?;
            let mut state = self.load_state_locked()?;
            state.enabled = enabled;
            self.save_state_locked(&state)?;
        }

        if !enabled {
            // Immediately zeroize RAM session and deny any in-flight approval prompts.
            if let Ok(mut guard) = self.session.lock() {
                *guard = None;
            }
            let drained: Vec<(String, PendingApproval)> = self
                .pending
                .lock()
                .map(|mut p| p.drain().collect())
                .unwrap_or_default();
            for (id, pending) in drained {
                let _ = pending.tx.send(ApprovalOutcome::Denied);
                self.emit_event(SudoLifecycleEvent::ApprovalResolved {
                    id,
                    approved: false,
                });
            }
        }

        self.audit_event(
            "policy",
            if enabled { "enable" } else { "disable" },
            "ok",
            Some(format!("managed sudo enabled={enabled}")),
        );
        let status = self.status()?;
        self.emit_event(SudoLifecycleEvent::SessionChanged {
            enabled: status.enabled,
            unlocked: status.unlocked,
            expires_at_ms: status.expires_at_ms,
        });
        Ok(status)
    }

    pub fn list_rules(&self) -> Result<Vec<SudoRule>, ManagedSudoError> {
        Ok(self.read_state_fast()?.rules)
    }

    pub fn add_rule(&self, params: SudoAddRuleParams) -> Result<SudoRule, ManagedSudoError> {
        let label = params.label.trim().to_owned();
        if label.is_empty() {
            return Err(ManagedSudoError::InvalidArg(
                "rule label must not be empty".to_owned(),
            ));
        }
        let executable = validate_executable(&params.executable)?;
        validate_args(&params.args_prefix)?;

        if let Some(reason) = check_hard_denylist(&executable, &params.args_prefix) {
            return Err(ManagedSudoError::Denied(format!(
                "cannot pre-authorize hard-denied command: {reason}"
            )));
        }

        let _g = self
            .file_lock
            .lock()
            .map_err(|_| ManagedSudoError::LockPoisoned)?;
        let mut state = self.load_state_locked()?;

        let rule = SudoRule {
            id: uuid::Uuid::new_v4().to_string(),
            label,
            executable,
            args_prefix: params.args_prefix,
            allow_extra_args: params.allow_extra_args,
            enabled: true,
            created_at_ms: now_ms(),
            last_used_at_ms: None,
            use_count: 0,
        };

        state.rules.push(rule.clone());
        self.save_state_locked(&state)?;
        self.audit_event(
            &rule.executable,
            "rule.add",
            "ok",
            Some(format!("rule '{}' ({})", rule.label, rule.id)),
        );
        Ok(rule)
    }

    pub fn delete_rule(&self, id: &str) -> Result<bool, ManagedSudoError> {
        let _g = self
            .file_lock
            .lock()
            .map_err(|_| ManagedSudoError::LockPoisoned)?;
        let mut state = self.load_state_locked()?;
        let before = state.rules.len();
        state.rules.retain(|r| r.id != id);
        if state.rules.len() == before {
            return Ok(false);
        }
        self.save_state_locked(&state)?;
        self.audit_event(
            id,
            "rule.delete",
            "ok",
            Some("deleted pre-authorized sudo rule".to_owned()),
        );
        Ok(true)
    }

    pub fn toggle_rule(&self, id: &str, enabled: bool) -> Result<SudoRule, ManagedSudoError> {
        let _g = self
            .file_lock
            .lock()
            .map_err(|_| ManagedSudoError::LockPoisoned)?;
        let mut state = self.load_state_locked()?;
        let Some(rule) = state.rules.iter_mut().find(|r| r.id == id) else {
            return Err(ManagedSudoError::NotFound(id.to_owned()));
        };
        rule.enabled = enabled;
        let updated = rule.clone();
        self.save_state_locked(&state)?;
        Ok(updated)
    }

    fn classify_with_rules(exec: &str, args: &[String], rules: &[SudoRule]) -> SudoClassifyResult {
        if let Some(reason) = check_hard_denylist(exec, args) {
            return SudoClassifyResult {
                class: SudoCommandClass::Denied,
                matched_rule_id: None,
                matched_rule_label: None,
                can_save_rule: false,
                reason,
            };
        }

        if let Some(rule) = match_pre_authorized_rule(rules, exec, args) {
            return SudoClassifyResult {
                class: SudoCommandClass::PreAuthorized,
                matched_rule_id: Some(rule.id.clone()),
                matched_rule_label: Some(rule.label.clone()),
                can_save_rule: false,
                reason: format!("matched pre-authorized rule '{}'", rule.label),
            };
        }

        SudoClassifyResult {
            class: SudoCommandClass::RequireApproval,
            matched_rule_id: None,
            matched_rule_label: None,
            can_save_rule: true,
            reason: "not in pre-authorized sudo rules; requires user approval in Harpia".to_owned(),
        }
    }

    pub fn classify(
        &self,
        executable: &str,
        args: &[String],
    ) -> Result<SudoClassifyResult, ManagedSudoError> {
        let exec = validate_executable(executable)?;
        validate_args(args)?;

        if let Some(reason) = check_hard_denylist(&exec, args) {
            return Ok(SudoClassifyResult {
                class: SudoCommandClass::Denied,
                matched_rule_id: None,
                matched_rule_label: None,
                can_save_rule: false,
                reason,
            });
        }

        let state = self.read_state_fast()?;
        Ok(Self::classify_with_rules(&exec, args, &state.rules))
    }

    pub fn status(&self) -> Result<SudoSessionStatus, ManagedSudoError> {
        let (unlocked, expires_at_ms) = {
            let mut guard = self
                .session
                .lock()
                .map_err(|_| ManagedSudoError::LockPoisoned)?;
            if let Some(ref sess) = *guard {
                if sess.is_expired() {
                    *guard = None;
                    (false, None)
                } else {
                    (true, Some(sess.expires_at_ms))
                }
            } else {
                (false, None)
            }
        };

        let (enabled, rule_count) = match self.read_state_fast() {
            Ok(st) => (st.enabled, st.rules.len() as u32),
            Err(_) => (false, 0),
        };
        let pending_count = self.pending.lock().map(|p| p.len() as u32).unwrap_or(0);

        let os_sudo_cached_warning = if self.cached_os_sudo_active() {
            Some(
                "OS-level passwordless sudo cache is active (`sudo -n true` succeeded). Remove global sudoers timeout so agents cannot bypass Harpia Managed Sudo."
                    .to_owned(),
            )
        } else {
            None
        };

        Ok(SudoSessionStatus {
            enabled,
            unlocked,
            expires_at_ms,
            default_ttl_seconds: DEFAULT_TTL_SECONDS,
            rule_count,
            pending_count,
            os_sudo_cached_warning,
        })
    }

    pub fn unlock(
        &self,
        password: String,
        ttl_seconds: Option<u64>,
    ) -> Result<SudoSessionStatus, ManagedSudoError> {
        if !self.is_enabled()? {
            return Err(ManagedSudoError::Disabled);
        }
        let pw = validate_password(password)?;
        if !self.executor.verify_password(&pw)? {
            self.audit_event(
                "session",
                "unlock",
                "denied",
                Some("invalid sudo password".to_owned()),
            );
            return Err(ManagedSudoError::InvalidPassword);
        }

        let ttl = ttl_seconds
            .unwrap_or(DEFAULT_TTL_SECONDS)
            .clamp(MIN_TTL_SECONDS, MAX_TTL_SECONDS);
        let sealed = EncryptedMemorySession::seal(&pw, ttl)?;
        let expires_at_ms = sealed.expires_at_ms;
        {
            let mut guard = self
                .session
                .lock()
                .map_err(|_| ManagedSudoError::LockPoisoned)?;
            *guard = Some(sealed);
        }

        self.audit_event(
            "session",
            "unlock",
            "ok",
            Some(format!("encrypted RAM session unlocked for {ttl}s")),
        );
        self.emit_event(SudoLifecycleEvent::SessionChanged {
            enabled: true,
            unlocked: true,
            expires_at_ms: Some(expires_at_ms),
        });
        self.status()
    }

    pub fn lock(&self) -> Result<SudoSessionStatus, ManagedSudoError> {
        {
            let mut guard = self
                .session
                .lock()
                .map_err(|_| ManagedSudoError::LockPoisoned)?;
            *guard = None;
        }
        self.audit_event(
            "session",
            "lock",
            "ok",
            Some("encrypted RAM session locked and zeroized".to_owned()),
        );
        let enabled = self.is_enabled().unwrap_or(false);
        self.emit_event(SudoLifecycleEvent::SessionChanged {
            enabled,
            unlocked: false,
            expires_at_ms: None,
        });
        self.status()
    }

    fn is_session_unlocked(&self) -> bool {
        if let Ok(mut guard) = self.session.lock()
            && let Some(ref sess) = *guard
        {
            if sess.is_expired() {
                *guard = None;
                return false;
            }
            return true;
        }
        false
    }

    fn unseal_session_password(&self) -> Result<Zeroizing<String>, ManagedSudoError> {
        let mut guard = self
            .session
            .lock()
            .map_err(|_| ManagedSudoError::LockPoisoned)?;
        let Some(ref sess) = *guard else {
            return Err(ManagedSudoError::SessionLocked);
        };
        if sess.is_expired() {
            *guard = None;
            return Err(ManagedSudoError::SessionLocked);
        }
        sess.unseal()
    }

    pub fn list_pending_approvals(&self) -> Vec<SudoApprovalRequest> {
        let now = now_ms();
        let unlocked = self.is_session_unlocked();
        if let Ok(guard) = self.pending.lock() {
            let mut items: Vec<SudoApprovalRequest> = guard
                .values()
                .filter(|p| p.request.expires_at_ms > now)
                .map(|p| {
                    let mut req = p.request.clone();
                    req.session_unlocked = unlocked;
                    req
                })
                .collect();
            items.sort_by_key(|r| r.created_at_ms);
            items
        } else {
            Vec::new()
        }
    }

    fn issue_grant(&self, executable: &str, args: &[String], cwd: Option<&str>) -> String {
        let token = uuid::Uuid::new_v4().to_string();
        let binding_hash = compute_grant_binding(executable, args, cwd);
        let expires_at_ms = now_ms().saturating_add(GRANT_TTL_MS);
        if let Ok(mut guard) = self.grants.lock() {
            let now = now_ms();
            guard.retain(|_, g| g.expires_at_ms > now);
            guard.insert(
                token.clone(),
                ApprovalGrant {
                    binding_hash,
                    expires_at_ms,
                },
            );
        }
        token
    }

    fn consume_grant(
        &self,
        token: Option<&str>,
        executable: &str,
        args: &[String],
        cwd: Option<&str>,
    ) -> bool {
        let Some(tok) = token else {
            return false;
        };
        let Ok(mut guard) = self.grants.lock() else {
            return false;
        };
        let now = now_ms();
        guard.retain(|_, g| g.expires_at_ms > now);
        let Some(grant) = guard.remove(tok) else {
            return false;
        };
        grant.expires_at_ms > now
            && grant.binding_hash == compute_grant_binding(executable, args, cwd)
    }

    /// Called by the trusted Harpia UI approval modal to approve or deny a pending request.
    pub fn respond_approval(
        &self,
        params: SudoApprovalDecisionParams,
    ) -> Result<SudoApprovalDecisionResult, ManagedSudoError> {
        let (request_snapshot, should_keep_on_error) = {
            let guard = self
                .pending
                .lock()
                .map_err(|_| ManagedSudoError::LockPoisoned)?;
            let Some(pending) = guard.get(&params.id) else {
                return Err(ManagedSudoError::ApprovalNotFound(params.id));
            };
            (pending.request.clone(), true)
        };
        let _ = should_keep_on_error;

        if !params.approved {
            let removed = {
                let mut guard = self
                    .pending
                    .lock()
                    .map_err(|_| ManagedSudoError::LockPoisoned)?;
                guard.remove(&params.id)
            };
            if let Some(pending) = removed {
                let _ = pending.tx.send(ApprovalOutcome::Denied);
            }
            self.audit_event(
                &request_snapshot.executable,
                "approval.deny",
                "denied",
                Some(format!("args={:?}", request_snapshot.args)),
            );
            self.emit_event(SudoLifecycleEvent::ApprovalResolved {
                id: params.id.clone(),
                approved: false,
            });
            return Ok(SudoApprovalDecisionResult {
                id: params.id,
                resolved: true,
                approved: false,
                saved_rule: None,
            });
        }

        // Approved path: verify password if provided, or require an already-unlocked RAM session.
        let one_time_password = if let Some(raw_pw) = params.password {
            let pw = validate_password(raw_pw)?;
            if !self.executor.verify_password(&pw)? {
                self.audit_event(
                    &request_snapshot.executable,
                    "approval.unlock",
                    "denied",
                    Some("invalid sudo password in approval modal".to_owned()),
                );
                return Err(ManagedSudoError::InvalidPassword);
            }
            match params.unlock_ttl_seconds {
                Some(0) => Some(pw),
                other => {
                    let ttl = other
                        .unwrap_or(DEFAULT_TTL_SECONDS)
                        .clamp(MIN_TTL_SECONDS, MAX_TTL_SECONDS);
                    let sealed = EncryptedMemorySession::seal(&pw, ttl)?;
                    let expires_at_ms = sealed.expires_at_ms;
                    {
                        let mut guard = self
                            .session
                            .lock()
                            .map_err(|_| ManagedSudoError::LockPoisoned)?;
                        *guard = Some(sealed);
                    }
                    self.emit_event(SudoLifecycleEvent::SessionChanged {
                        enabled: true,
                        unlocked: true,
                        expires_at_ms: Some(expires_at_ms),
                    });
                    None
                }
            }
        } else if !self.is_session_unlocked() {
            return Err(ManagedSudoError::SessionLocked);
        } else {
            None
        };

        let saved_rule = if params.save_as_rule && request_snapshot.can_save_rule {
            let label = params
                .rule_label
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| {
                    if request_snapshot.args.is_empty() {
                        request_snapshot.executable.clone()
                    } else {
                        format!(
                            "{} {}",
                            request_snapshot.executable,
                            request_snapshot.args.join(" ")
                        )
                    }
                });
            Some(self.add_rule(SudoAddRuleParams {
                label,
                executable: request_snapshot.executable.clone(),
                args_prefix: request_snapshot.args.clone(),
                allow_extra_args: false,
            })?)
        } else {
            None
        };

        let grant_token = self.issue_grant(
            &request_snapshot.executable,
            &request_snapshot.args,
            request_snapshot.cwd.as_deref(),
        );

        let removed = {
            let mut guard = self
                .pending
                .lock()
                .map_err(|_| ManagedSudoError::LockPoisoned)?;
            guard.remove(&params.id)
        };
        if let Some(pending) = removed {
            let _ = pending.tx.send(ApprovalOutcome::Approved {
                one_time_password,
                grant_token,
                saved_rule_id: saved_rule.as_ref().map(|r| r.id.clone()),
            });
        }

        self.audit_event(
            &request_snapshot.executable,
            "approval.allow",
            "ok",
            Some(format!(
                "args={:?} saved_rule={}",
                request_snapshot.args,
                saved_rule.is_some()
            )),
        );
        self.emit_event(SudoLifecycleEvent::ApprovalResolved {
            id: params.id.clone(),
            approved: true,
        });

        Ok(SudoApprovalDecisionResult {
            id: params.id,
            resolved: true,
            approved: true,
            saved_rule,
        })
    }

    /// Executes a managed sudo command:
    /// - Hard-denied commands are always rejected.
    /// - Pre-authorized commands run automatically if the encrypted RAM session is unlocked
    ///   (or prompt in Harpia modal to unlock if locked).
    /// - Non-allowlisted commands pause and open the Harpia approval modal.
    pub fn run(&self, params: SudoRunParams) -> Result<SudoRunResult, ManagedSudoError> {
        let state = self.read_state_fast()?;
        if !state.enabled {
            self.audit_event(
                &params.executable,
                "run",
                "disabled",
                Some("Managed Sudo is disabled in Harpia Settings".to_owned()),
            );
            return Err(ManagedSudoError::Disabled);
        }
        let executable = validate_executable(&params.executable)?;
        validate_args(&params.args)?;
        let cwd_path = match params.cwd.as_deref() {
            Some(raw) if !raw.trim().is_empty() => {
                let p = PathBuf::from(raw);
                if !p.is_absolute() || !p.is_dir() {
                    return Err(ManagedSudoError::InvalidArg(
                        "cwd must be an existing absolute directory".to_owned(),
                    ));
                }
                Some(p)
            }
            _ => None,
        };

        let classification = Self::classify_with_rules(&executable, &params.args, &state.rules);
        if classification.class == SudoCommandClass::Denied {
            self.audit_event(
                &executable,
                "run",
                "denied",
                Some(classification.reason.clone()),
            );
            return Err(ManagedSudoError::Denied(classification.reason));
        }

        let mut was_pre_authorized = classification.class == SudoCommandClass::PreAuthorized;
        let mut matched_rule_id = classification.matched_rule_id.clone();
        let mut one_time_password: Option<Zeroizing<String>> = None;

        let needs_modal = if was_pre_authorized {
            // Pre-authorized runs without modal when session is unlocked; if locked, prompt modal to unlock.
            !self.is_session_unlocked()
        } else {
            !self.consume_grant(
                params.approval_grant.as_deref(),
                &executable,
                &params.args,
                params.cwd.as_deref(),
            )
        };

        if needs_modal {
            let now = now_ms();
            let req_id = uuid::Uuid::new_v4().to_string();
            let risk_reason = if was_pre_authorized {
                "Pre-authorized rule matched, but the Harpia sudo session is currently locked. Unlock to proceed."
                    .to_owned()
            } else {
                classification.reason.clone()
            };
            let request = SudoApprovalRequest {
                id: req_id.clone(),
                executable: executable.clone(),
                args: params.args.clone(),
                cwd: params.cwd.clone(),
                requester: params
                    .requester
                    .clone()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "ai-agent".to_owned()),
                workspace_id: params.workspace_id.clone(),
                risk_reason,
                can_save_rule: !was_pre_authorized && classification.can_save_rule,
                session_unlocked: self.is_session_unlocked(),
                created_at_ms: now,
                expires_at_ms: now.saturating_add(APPROVAL_TIMEOUT_SECS * 1000),
            };

            let (tx, rx) = mpsc::sync_channel(1);
            {
                let mut guard = self
                    .pending
                    .lock()
                    .map_err(|_| ManagedSudoError::LockPoisoned)?;
                guard.insert(
                    req_id.clone(),
                    PendingApproval {
                        request: request.clone(),
                        tx,
                    },
                );
            }
            self.emit_event(SudoLifecycleEvent::ApprovalRequested(request));

            let outcome = match rx.recv_timeout(Duration::from_secs(APPROVAL_TIMEOUT_SECS)) {
                Ok(out) => out,
                Err(_) => {
                    if let Ok(mut guard) = self.pending.lock() {
                        guard.remove(&req_id);
                    }
                    self.emit_event(SudoLifecycleEvent::ApprovalResolved {
                        id: req_id,
                        approved: false,
                    });
                    self.audit_event(
                        &executable,
                        "run",
                        "timeout",
                        Some("approval request timed out".to_owned()),
                    );
                    return Err(ManagedSudoError::ApprovalTimeout);
                }
            };

            match outcome {
                ApprovalOutcome::Denied => {
                    return Err(ManagedSudoError::ApprovalDenied);
                }
                ApprovalOutcome::Approved {
                    one_time_password: otp,
                    grant_token,
                    saved_rule_id,
                } => {
                    if !self.consume_grant(
                        Some(&grant_token),
                        &executable,
                        &params.args,
                        params.cwd.as_deref(),
                    ) {
                        return Err(ManagedSudoError::ApprovalDenied);
                    }
                    one_time_password = otp;
                    if let Some(rid) = saved_rule_id {
                        matched_rule_id = Some(rid);
                        was_pre_authorized = false;
                    }
                }
            }
        }

        // Two-phase audit: record `started` and fsync BEFORE unsealing the sudo password.
        let use_id = self.audit.record_started(
            "managed-sudo",
            &executable,
            "run",
            Some(format!(
                "pre_authorized={} args={:?}",
                was_pre_authorized, params.args
            )),
        )?;

        let password = match one_time_password {
            Some(pw) => pw,
            None => self.unseal_session_password()?,
        };

        let timeout_ms = params
            .timeout_ms
            .unwrap_or(DEFAULT_EXEC_TIMEOUT_MS)
            .clamp(1_000, MAX_EXEC_TIMEOUT_MS);

        let output = self.executor.execute(
            &executable,
            &params.args,
            cwd_path.as_deref(),
            &password,
            timeout_ms,
        )?;

        let (stdout, stderr, scrubbed_count) =
            if output.stdout.is_empty() && output.stderr.is_empty() {
                (output.stdout, output.stderr, 0u32)
            } else {
                let scrubber = SecretScrubber::from_secrets([password.as_str()]);
                let (out_s, s1) = if output.stdout.is_empty() {
                    (output.stdout, 0)
                } else {
                    scrubber.scrub(&output.stdout)
                };
                let (err_s, s2) = if output.stderr.is_empty() {
                    (output.stderr, 0)
                } else {
                    scrubber.scrub(&output.stderr)
                };
                (out_s, err_s, s1.saturating_add(s2))
            };

        if let Some(ref rule_id) = matched_rule_id {
            self.record_rule_usage(rule_id);
        }

        let _ = self.audit.record_outcome(
            &use_id,
            "managed-sudo",
            &executable,
            "run",
            if output.exit_code == 0 { "ok" } else { "error" },
            Some(format!(
                "exit={} pre_authorized={} args={:?}",
                output.exit_code, was_pre_authorized, params.args
            )),
        );

        Ok(SudoRunResult {
            exit_code: output.exit_code,
            stdout,
            stderr,
            rule_id: matched_rule_id,
            was_pre_authorized,
            scrubbed_count,
        })
    }

    fn record_rule_usage(&self, rule_id: &str) {
        // Update usage telemetry in-memory immediately to avoid synchronous fsync on the hot path.
        if let Ok(mut guard) = self.state_cache.write()
            && let Some(ref mut cached) = *guard
            && let Some(rule) = cached.state.rules.iter_mut().find(|r| r.id == rule_id)
        {
            rule.use_count = rule.use_count.saturating_add(1);
            rule.last_used_at_ms = Some(now_ms());
        }
    }
}

fn validate_password(password: String) -> Result<Zeroizing<String>, ManagedSudoError> {
    let pw = Zeroizing::new(password);
    if pw.is_empty() {
        return Err(ManagedSudoError::InvalidArg(
            "password must not be empty".to_owned(),
        ));
    }
    if pw.contains('\0') || pw.contains('\n') || pw.contains('\r') {
        return Err(ManagedSudoError::InvalidArg(
            "password contains invalid control characters".to_owned(),
        ));
    }
    Ok(pw)
}

fn validate_executable(raw: &str) -> Result<String, ManagedSudoError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ManagedSudoError::InvalidArg(
            "executable must not be empty".to_owned(),
        ));
    }
    if trimmed.contains("..")
        || trimmed.chars().any(|c| {
            c.is_control()
                || c.is_whitespace()
                || matches!(
                    c,
                    ';' | '|' | '&' | '`' | '$' | '<' | '>' | '(' | ')' | '\\'
                )
        })
    {
        return Err(ManagedSudoError::InvalidArg(format!(
            "executable '{trimmed}' contains forbidden characters or path traversal"
        )));
    }
    if trimmed.contains('/') && !TRUSTED_BIN_PREFIXES.iter().any(|p| trimmed.starts_with(p)) {
        return Err(ManagedSudoError::InvalidArg(format!(
            "absolute executable '{trimmed}' must reside in a standard system bin directory"
        )));
    }
    Ok(trimmed.to_owned())
}

fn validate_args(args: &[String]) -> Result<(), ManagedSudoError> {
    for arg in args {
        if arg.contains('\0') || arg.contains('\n') || arg.contains('\r') {
            return Err(ManagedSudoError::InvalidArg(
                "argument contains forbidden control characters".to_owned(),
            ));
        }
    }
    Ok(())
}

fn executable_basename(exec: &str) -> &str {
    exec.rsplit('/').next().unwrap_or(exec)
}

fn contains_ascii_ignore_case(haystack: &str, needle_lower: &str) -> bool {
    let h = haystack.as_bytes();
    let n = needle_lower.as_bytes();
    if n.is_empty() || n.len() > h.len() {
        return false;
    }
    h.windows(n.len()).any(|w| {
        w.iter()
            .zip(n.iter())
            .all(|(a, b)| a.to_ascii_lowercase() == *b)
    })
}

fn is_hard_denied_executable(base: &str) -> bool {
    let bytes = base.as_bytes();
    if bytes.len() <= 32 {
        let mut buf = [0u8; 32];
        for (dst, src) in buf.iter_mut().zip(bytes.iter()) {
            *dst = src.to_ascii_lowercase();
        }
        if let Ok(lower) = std::str::from_utf8(&buf[..bytes.len()]) {
            return HARD_DENIED_EXECUTABLES.binary_search(&lower).is_ok();
        }
    }
    let lower = base.to_ascii_lowercase();
    HARD_DENIED_EXECUTABLES
        .binary_search(&lower.as_str())
        .is_ok()
}

fn read_bounded_stream<R: Read>(reader: R, max_bytes: u64) -> Vec<u8> {
    let mut buf = Vec::new();
    let mut limited = reader.take(max_bytes.saturating_add(1));
    let _ = limited.read_to_end(&mut buf);
    let cap = usize::try_from(max_bytes).unwrap_or(usize::MAX);
    if buf.len() > cap {
        buf.truncate(cap);
        buf.extend_from_slice(b"\n...[output truncated]...");
    }
    buf
}

fn terminate_timed_out_child(child: &mut std::process::Child, reap_grace: Duration) {
    match child.kill() {
        Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
            // Setuid root `sudo` rejects SIGKILL from an unprivileged UID with EPERM;
            // never block forever in `child.wait()`.
            let _ = child.try_wait();
        }
        _ => {
            let reap_deadline = Instant::now() + reap_grace;
            while Instant::now() < reap_deadline {
                match child.try_wait() {
                    Ok(Some(_)) | Err(_) => return,
                    Ok(None) => std::thread::sleep(Duration::from_millis(5)),
                }
            }
        }
    }
}

fn lexical_normalize_posix_path(raw: &str) -> String {
    let replaced = raw.replace('\\', "/");
    let leading_slash = replaced.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for seg in replaced.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if let Some(&last) = parts.last() {
                    if last != ".." {
                        parts.pop();
                    } else if !leading_slash {
                        parts.push("..");
                    }
                } else if !leading_slash {
                    parts.push("..");
                }
            }
            other => parts.push(other),
        }
    }
    if leading_slash {
        format!("/{}", parts.join("/"))
    } else {
        parts.join("/")
    }
}

fn flag_matches_exact_or_assign(arg: &str, flag: &str) -> bool {
    if arg.eq_ignore_ascii_case(flag) {
        return true;
    }
    let Some((lhs, _)) = arg.split_once('=') else {
        return false;
    };
    lhs.eq_ignore_ascii_case(flag)
}

fn is_dangerous_env_override_arg(arg: &str) -> bool {
    let Some((lhs, _)) = arg.split_once('=') else {
        return false;
    };
    matches!(
        lhs.to_ascii_uppercase().as_str(),
        "LD_PRELOAD" | "LD_LIBRARY_PATH" | "BASH_ENV" | "ENV"
    )
}

fn is_hard_denied_exec_flag(arg: &str) -> bool {
    if HARD_DENIED_EXEC_FLAGS
        .iter()
        .any(|flag| flag_matches_exact_or_assign(arg, flag))
    {
        return true;
    }
    if is_dangerous_env_override_arg(arg) {
        return true;
    }
    if let Some((lhs, rhs)) = arg.split_once('=')
        && lhs.eq_ignore_ascii_case("--checkpoint-action")
        && contains_ascii_ignore_case(rhs, "exec")
    {
        return true;
    }
    false
}

fn is_dangerous_extra_arg(arg: &str) -> bool {
    DANGEROUS_EXTRA_ARGS
        .iter()
        .any(|flag| flag_matches_exact_or_assign(arg, flag))
        || is_hard_denied_exec_flag(arg)
}

fn systemctl_subcommand(args: &[String]) -> Option<&str> {
    let mut i = 0usize;
    while i < args.len() {
        let tok = args[i].as_str();
        if tok == "--" {
            return args.get(i + 1).map(String::as_str);
        }
        if !tok.starts_with('-') || tok == "-" {
            return Some(tok);
        }
        if tok.contains('=') {
            i += 1;
            continue;
        }
        let takes_value = matches!(
            tok,
            "-t" | "-p"
                | "-n"
                | "-o"
                | "-H"
                | "-M"
                | "-s"
                | "-T"
                | "--type"
                | "--state"
                | "--property"
                | "--lines"
                | "--output"
                | "--host"
                | "--machine"
                | "--root"
                | "--image"
                | "--image-policy"
                | "--kill-whom"
                | "--kill-value"
                | "--signal"
                | "--job-mode"
                | "--preset-mode"
                | "--timestamp"
                | "--check-inhibitors"
                | "--what"
                | "--when"
                | "--legend"
                | "--drop-in"
                | "--capsule"
        );
        i += if takes_value { 2 } else { 1 };
    }
    None
}

fn check_hard_denylist(executable: &str, args: &[String]) -> Option<String> {
    let base = executable_basename(executable);
    if is_hard_denied_executable(base) {
        return Some(format!(
            "executable '{}' is on the hard security denylist (shell/interpreter/privilege escalation)",
            base.to_ascii_lowercase()
        ));
    }
    if base.eq_ignore_ascii_case("systemctl")
        && let Some(sub) = systemctl_subcommand(args)
        && HARD_DENIED_SYSTEMCTL_SUBCOMMANDS
            .iter()
            .any(|denied| sub.eq_ignore_ascii_case(denied))
    {
        return Some(format!(
            "`systemctl {}` can modify or expose root system state and is hard-denied",
            sub.to_ascii_lowercase()
        ));
    }
    for arg in args {
        if is_hard_denied_exec_flag(arg) {
            return Some(format!(
                "argument '{arg}' uses a forbidden command-execution or loader flag"
            ));
        }

        let mut candidates: Vec<String> = Vec::with_capacity(4);
        candidates.push(arg.clone());
        let norm_whole = lexical_normalize_posix_path(arg);
        if norm_whole != *arg {
            candidates.push(norm_whole);
        }
        if let Some((_, rhs)) = arg.split_once('=')
            && !rhs.is_empty()
        {
            candidates.push(rhs.to_owned());
            let norm_rhs = lexical_normalize_posix_path(rhs);
            if norm_rhs != rhs {
                candidates.push(norm_rhs);
            }
        }
        let abs_snapshot: Vec<String> = candidates
            .iter()
            .filter(|c| c.starts_with('/'))
            .cloned()
            .collect();
        for abs in abs_snapshot {
            if let Ok(canon) = fs::canonicalize(Path::new(&abs)) {
                candidates.push(canon.to_string_lossy().into_owned());
            }
        }

        for cand in &candidates {
            for sensitive in DENIED_SENSITIVE_PATHS {
                if contains_ascii_ignore_case(cand, sensitive) {
                    return Some(format!(
                        "argument touches protected security path '{sensitive}'"
                    ));
                }
            }
        }
    }
    None
}

fn match_pre_authorized_rule<'a>(
    rules: &'a [SudoRule],
    executable: &str,
    args: &[String],
) -> Option<&'a SudoRule> {
    let req_base = executable_basename(executable);
    for rule in rules {
        if !rule.enabled {
            continue;
        }
        let exec_matches = if rule.executable.contains('/') {
            rule.executable == executable
        } else {
            rule.executable == req_base
        };
        if !exec_matches {
            continue;
        }
        if args.len() < rule.args_prefix.len() {
            continue;
        }
        if !args
            .iter()
            .zip(rule.args_prefix.iter())
            .all(|(a, p)| a == p)
        {
            continue;
        }
        if !rule.allow_extra_args && args.len() != rule.args_prefix.len() {
            continue;
        }
        if rule.allow_extra_args {
            let extra = &args[rule.args_prefix.len()..];
            if extra.iter().any(|a| is_dangerous_extra_arg(a)) {
                continue;
            }
        }
        return Some(rule);
    }
    None
}

fn compute_grant_binding(executable: &str, args: &[String], cwd: Option<&str>) -> String {
    let mut hasher = Sha256::new();
    hasher.update(executable.as_bytes());
    hasher.update(b"\x00");
    for arg in args {
        hasher.update(arg.as_bytes());
        hasher.update(b"\x00");
    }
    hasher.update(cwd.unwrap_or("").as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    struct MockSudoExecutor {
        valid_password: String,
        os_cached: AtomicBool,
        os_cache_probes: AtomicU64,
    }

    impl MockSudoExecutor {
        fn new(pw: &str) -> Self {
            Self {
                valid_password: pw.to_owned(),
                os_cached: AtomicBool::new(false),
                os_cache_probes: AtomicU64::new(0),
            }
        }
    }

    impl SudoExecutor for MockSudoExecutor {
        fn verify_password(&self, password: &Zeroizing<String>) -> Result<bool, ManagedSudoError> {
            Ok(password.as_str() == self.valid_password)
        }

        fn execute(
            &self,
            executable: &str,
            args: &[String],
            _cwd: Option<&Path>,
            password: &Zeroizing<String>,
            _timeout_ms: u64,
        ) -> Result<SudoExecOutput, ManagedSudoError> {
            if password.as_str() != self.valid_password {
                return Err(ManagedSudoError::InvalidPassword);
            }
            Ok(SudoExecOutput {
                exit_code: 0,
                stdout: format!(
                    "executed {executable} {:?} (leak:{})",
                    args,
                    password.as_str()
                ),
                stderr: String::new(),
            })
        }

        fn is_os_sudo_cached(&self) -> bool {
            self.os_cache_probes.fetch_add(1, Ordering::Relaxed);
            self.os_cached.load(Ordering::Relaxed)
        }
    }

    fn test_store(pw: &str) -> (PathBuf, Arc<ManagedSudoStore>, Arc<MockSudoExecutor>) {
        let dir = std::env::temp_dir().join(format!("harpia-sudo-test-{}", uuid::Uuid::new_v4()));
        let sealer_res = HostSecretStore::open(&dir);
        assert!(sealer_res.is_ok());
        let sealer = Arc::new(sealer_res.unwrap_or_else(|_| std::process::abort()));
        let audit = Arc::new(SealedAuditLog::new(&dir, Arc::clone(&sealer)));
        let exec = Arc::new(MockSudoExecutor::new(pw));
        let store = Arc::new(ManagedSudoStore::with_executor(
            &dir,
            sealer,
            audit,
            exec.clone(),
        ));
        (dir, store, exec)
    }

    #[test]
    fn hard_denylist_blocks_shells_and_sensitive_paths() {
        let (dir, store, _) = test_store("s3cr3t");

        let denied_shell = store.add_rule(SudoAddRuleParams {
            label: "bad bash".to_owned(),
            executable: "bash".to_owned(),
            args_prefix: vec!["-c".to_owned()],
            allow_extra_args: true,
        });
        assert!(matches!(denied_shell, Err(ManagedSudoError::Denied(_))));

        let denied_sudoers = store.classify("cat", &["/etc/sudoers.d/99-global".to_owned()]);
        assert!(denied_sudoers.is_ok());
        if let Ok(cls) = denied_sudoers {
            assert_eq!(cls.class, SudoCommandClass::Denied);
            assert!(!cls.can_save_rule);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn encrypted_rules_detect_tampering_and_pre_authorized_runs_scrub_password() {
        let (dir, store, _) = test_store("my-super-secret-pw");

        // Disabled by default: unlock and run MUST fail closed with Disabled
        assert!(matches!(
            store.unlock("my-super-secret-pw".to_owned(), Some(300)),
            Err(ManagedSudoError::Disabled)
        ));
        assert!(store.set_enabled(true).is_ok());

        let added = store.add_rule(SudoAddRuleParams {
            label: "Restart nginx".to_owned(),
            executable: "systemctl".to_owned(),
            args_prefix: vec!["restart".to_owned(), "nginx".to_owned()],
            allow_extra_args: false,
        });
        assert!(added.is_ok());

        // Unlock encrypted RAM session (wrong password must fail, right password succeeds)
        assert!(matches!(
            store.unlock("wrong".to_owned(), Some(300)),
            Err(ManagedSudoError::InvalidPassword)
        ));
        assert!(
            store
                .unlock("my-super-secret-pw".to_owned(), Some(300))
                .is_ok()
        );

        // Run pre-authorized command without modal; password must be scrubbed from stdout
        let run_res = store.run(SudoRunParams {
            executable: "systemctl".to_owned(),
            args: vec!["restart".to_owned(), "nginx".to_owned()],
            cwd: None,
            requester: Some("agent-1".to_owned()),
            workspace_id: None,
            approval_grant: None,
            timeout_ms: None,
        });
        assert!(run_res.is_ok());
        if let Ok(res) = run_res {
            assert_eq!(res.exit_code, 0);
            assert!(res.was_pre_authorized);
            assert!(!res.stdout.contains("my-super-secret-pw"));
            assert!(res.scrubbed_count >= 1);
        }

        // Disabling Managed Sudo must immediately zeroize RAM session
        let disabled_status = store.set_enabled(false);
        assert!(disabled_status.is_ok());
        if let Ok(st) = disabled_status {
            assert!(!st.enabled);
            assert!(!st.unlocked);
        }

        // Tampering with sudo-rules.json MUST fail closed with Sealing/DecryptFailed
        let rules_path = dir.join("sudo-rules.json");
        let raw = fs::read_to_string(&rules_path).unwrap_or_default();
        assert!(
            !raw.contains("nginx"),
            "rules file must be encrypted on disk"
        );
        let tampered = raw.replace("sealed_rules\": \"", "sealed_rules\": \"AAAA");
        let _ = fs::write(&rules_path, tampered);
        assert!(store.list_rules().is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn non_allowlisted_command_waits_for_modal_approval_and_can_save_rule() {
        let (dir, store, _) = test_store("modal-pw-123");
        assert!(store.set_enabled(true).is_ok());
        let store_bg = Arc::clone(&store);

        let handle = std::thread::spawn(move || {
            store_bg.run(SudoRunParams {
                executable: "apt-get".to_owned(),
                args: vec!["update".to_owned()],
                cwd: None,
                requester: Some("agent-builder".to_owned()),
                workspace_id: None,
                approval_grant: None,
                timeout_ms: None,
            })
        });

        // Wait until pending approval appears
        let mut req_id = None;
        for _ in 0..50 {
            let pending = store.list_pending_approvals();
            if let Some(first) = pending.first() {
                req_id = Some(first.id.clone());
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(req_id.is_some());
        let id = req_id.unwrap_or_default();

        // Approving while locked without password must return SessionLocked and keep request pending
        let locked_err = store.respond_approval(SudoApprovalDecisionParams {
            id: id.clone(),
            approved: true,
            password: None,
            unlock_ttl_seconds: None,
            save_as_rule: false,
            rule_label: None,
        });
        assert!(matches!(locked_err, Err(ManagedSudoError::SessionLocked)));
        assert_eq!(store.list_pending_approvals().len(), 1);

        // Approve with password + save_as_rule
        let decision = store.respond_approval(SudoApprovalDecisionParams {
            id,
            approved: true,
            password: Some("modal-pw-123".to_owned()),
            unlock_ttl_seconds: Some(600),
            save_as_rule: true,
            rule_label: Some("APT Update".to_owned()),
        });
        assert!(decision.is_ok());
        if let Ok(d) = decision {
            assert!(d.approved);
            assert!(d.saved_rule.is_some());
        }

        let joined = handle.join();
        assert!(joined.is_ok());
        if let Ok(run_res) = joined {
            assert!(run_res.is_ok());
            if let Ok(res) = run_res {
                assert_eq!(res.exit_code, 0);
            }
        }

        // Subsequent classification should now be PreAuthorized
        let cls = store.classify("apt-get", &["update".to_owned()]);
        assert!(cls.is_ok());
        if let Ok(c) = cls {
            assert_eq!(c.class, SudoCommandClass::PreAuthorized);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn perf_denylist_sorted_and_hot_path_caches_status_and_classify() {
        assert!(
            HARD_DENIED_EXECUTABLES.windows(2).all(|w| w[0] < w[1]),
            "HARD_DENIED_EXECUTABLES must stay strictly sorted for binary search"
        );

        let (dir, store, exec) = test_store("perf-secret-123");
        assert!(store.set_enabled(true).is_ok());
        assert!(
            store
                .add_rule(SudoAddRuleParams {
                    label: "Status nginx".to_owned(),
                    executable: "systemctl".to_owned(),
                    args_prefix: vec!["status".to_owned(), "nginx".to_owned()],
                    allow_extra_args: false,
                })
                .is_ok()
        );
        assert!(
            store
                .unlock("perf-secret-123".to_owned(), Some(600))
                .is_ok()
        );

        let start = Instant::now();
        for _ in 0..1_000 {
            let st = store.status();
            assert!(st.is_ok());
        }
        let status_elapsed = start.elapsed();
        assert_eq!(
            exec.os_cache_probes.load(Ordering::Relaxed),
            1,
            "1,000 status() calls must only probe OS sudo cache once within TTL"
        );
        assert!(
            status_elapsed < Duration::from_millis(250),
            "1,000 cached status() calls took {status_elapsed:?}"
        );

        let args = vec!["status".to_owned(), "nginx".to_owned()];
        let cls_start = Instant::now();
        for _ in 0..1_000 {
            let cls = store.classify("systemctl", &args);
            assert!(cls.is_ok());
        }
        let cls_elapsed = cls_start.elapsed();
        assert!(
            cls_elapsed < Duration::from_millis(250),
            "1,000 cached classify() calls took {cls_elapsed:?}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn denylist_blocks_normalized_paths_systemctl_global_flags_and_equals_exec_flags() {
        let (dir, store, _) = test_store("s3cr3t");

        // Normalized paths: repeated slashes, dot segments, parent traversal, and key=value forms.
        for path_arg in [
            "/etc//sudoers",
            "/etc/./sudoers",
            "/etc/foo/../sudoers",
            "/tmp/../../etc/sudoers",
            "--config=/etc//sudoers",
            "of=/etc//shadow",
        ] {
            let cls = store.classify("cat", &[path_arg.to_owned()]);
            assert!(
                cls.is_ok_and(|c| c.class == SudoCommandClass::Denied),
                "expected `{path_arg}` to be hard-denied"
            );
        }

        // systemctl global flags before dangerous subcommands.
        for args in [
            vec!["--no-pager".to_owned(), "edit".to_owned(), "foo".to_owned()],
            vec![
                "-H".to_owned(),
                "localhost".to_owned(),
                "--no-pager".to_owned(),
                "edit".to_owned(),
                "foo".to_owned(),
            ],
            vec!["--no-pager".to_owned(), "cat".to_owned(), "sshd".to_owned()],
            vec!["--system".to_owned(), "daemon-reexec".to_owned()],
            vec![
                "--no-pager".to_owned(),
                "--".to_owned(),
                "edit".to_owned(),
                "foo".to_owned(),
            ],
        ] {
            let cls = store.classify("systemctl", &args);
            assert!(
                cls.is_ok_and(|c| c.class == SudoCommandClass::Denied),
                "expected `systemctl {args:?}` to be hard-denied"
            );
        }

        // Safe systemctl subcommand behind global flag is NOT hard-denied.
        let safe_systemctl = store.classify(
            "systemctl",
            &[
                "--no-pager".to_owned(),
                "status".to_owned(),
                "nginx".to_owned(),
            ],
        );
        assert!(safe_systemctl.is_ok_and(|c| c.class != SudoCommandClass::Denied));

        // `--exec=...` and similar `=` command-execution flags are hard-denied.
        for flag_arg in [
            "--exec=/bin/sh",
            "--eval=system('id')",
            "--command=/bin/sh",
            "--checkpoint-action=exec=/bin/sh",
            "LD_PRELOAD=/tmp/evil.so",
        ] {
            let cls = store.classify("tar", &[flag_arg.to_owned()]);
            assert!(
                cls.is_ok_and(|c| c.class == SudoCommandClass::Denied),
                "expected `{flag_arg}` to be hard-denied"
            );
        }

        // Pre-authorized rule with allow_extra_args must also reject `-e=...` and `--exec=...`.
        let rule = SudoRule {
            id: "r1".to_owned(),
            label: "journalctl".to_owned(),
            executable: "journalctl".to_owned(),
            args_prefix: vec!["-u".to_owned()],
            allow_extra_args: true,
            enabled: true,
            created_at_ms: 0,
            last_used_at_ms: None,
            use_count: 0,
        };
        assert!(
            match_pre_authorized_rule(
                &[rule],
                "journalctl",
                &[
                    "-u".to_owned(),
                    "nginx".to_owned(),
                    "--exec=/bin/sh".to_owned()
                ],
            )
            .is_none()
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bounded_stream_reader_caps_runaway_output() {
        let oversized = vec![b'A'; 1024];
        let capped = read_bounded_stream(&oversized[..], 128);
        assert!(capped.starts_with(&[b'A'; 128]));
        assert!(String::from_utf8_lossy(&capped).contains("output truncated"));
        assert!(capped.len() < 200);

        let small = b"hello world";
        let exact = read_bounded_stream(&small[..], 128);
        assert_eq!(exact, small);
    }
}
