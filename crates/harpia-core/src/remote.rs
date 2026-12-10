//! Milestone 9: Remote Execution, SSH Host-Key Pinning & Port Forwarding,
//! Headless Daemon Network Source Guard, Paired Servers (E2EE transcript pinning &
//! Mobile RPC allowlists), WSL Strict No-Boot Policy, and Ephemeral VM Recipes.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use harpia_protocol::{
    AcceptPairInviteParams, AddSshHostParams, CreatePortForwardParams, CreateVmRecipeParams,
    NetworkSourceDecision, NetworkSourcePolicy, PairInviteRecord, PairedServerRecord,
    PairedServerRole, SshHostRecord, SshPortForwardKind, SshPortForwardRecord, VmInstanceRecord,
    VmLifecycleState, VmRecipeRecord, WslBootReason, WslDistroRecord, WslDistroState,
};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use sha2::{Digest, Sha256};
use thiserror::Error;

pub const REMOTE_SCHEMA_VERSION: u32 = 1;
const PAIR_INVITE_TTL_MS: u64 = 5 * 60 * 1000;

#[derive(Debug, Error)]
pub enum RemoteError {
    #[error("database error: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid argument: {0}")]
    InvalidArg(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("policy denied: {0}")]
    PolicyDenied(String),
    #[error("host key mismatch for '{host}': pinned '{pinned}', presented '{presented}'")]
    HostKeyMismatch {
        host: String,
        pinned: String,
        presented: String,
    },
    #[error("unsupported remote schema version {0} (max {REMOTE_SCHEMA_VERSION})")]
    FutureSchemaVersion(u32),
    #[error("remote database failed integrity check: {0}")]
    CorruptDb(String),
    #[error("lock poisoned")]
    LockPoisoned,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    crate::runtime_loops::constant_time_eq(a, b)
}

/// Strict ASCII allowlist for SSH aliases, hostnames, usernames, WSL distros, and recipe names.
/// Rejects leading `-`, `.`/`..`, `:`, `%`, shell metacharacters, whitespace, control, and non-ASCII.
fn validate_ssh_token(raw: &str, label: &str) -> Result<String, RemoteError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 253
        || trimmed == "."
        || trimmed == ".."
        || trimmed.starts_with('-')
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
    {
        return Err(RemoteError::InvalidArg(format!(
            "invalid SSH {label} '{raw}'"
        )));
    }
    Ok(trimmed.to_owned())
}

fn validate_sha256_fingerprint(raw: &str) -> Result<String, RemoteError> {
    let trimmed = raw.trim();
    let hex_part = trimmed.strip_prefix("SHA256:").unwrap_or(trimmed);
    if hex_part.len() < 32
        || hex_part.len() > 128
        || !hex_part
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '=' | '-' | '_'))
    {
        return Err(RemoteError::InvalidArg(
            "invalid SSH host-key SHA-256 fingerprint".to_owned(),
        ));
    }
    Ok(trimmed.to_owned())
}

// ---------------------------------------------------------------------------
// Phase 9.2: Headless Daemon Network Source Guard
// ---------------------------------------------------------------------------

fn is_rfc1918_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 10 || (o[0] == 172 && (16..=31).contains(&o[1])) || (o[0] == 192 && o[1] == 168)
}

fn is_tailscale_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 100 && (64..=127).contains(&o[1])
}

fn is_tailscale_v6(ip: Ipv6Addr) -> bool {
    let s = ip.segments();
    s[0] == 0xfd7a && s[1] == 0x115c && s[2] == 0xa1e0
}

fn is_ula_v6(ip: Ipv6Addr) -> bool {
    (ip.segments()[0] & 0xfe00) == 0xfc00
}

fn is_link_local_v6(ip: Ipv6Addr) -> bool {
    (ip.segments()[0] & 0xffc0) == 0xfe80
}

/// Evaluates whether a peer IP is permitted by the server's `NetworkSourcePolicy`.
/// Normalizes IPv4-mapped IPv6 (`::ffff:a.b.c.d`) and ALWAYS denies unspecified,
/// link-local, multicast, and broadcast addresses under every policy.
pub fn evaluate_network_source(ip: IpAddr, policy: NetworkSourcePolicy) -> NetworkSourceDecision {
    let normalized = match ip {
        IpAddr::V6(v6) => v6
            .to_ipv4_mapped()
            .map(IpAddr::V4)
            .unwrap_or(IpAddr::V6(v6)),
        IpAddr::V4(v4) => IpAddr::V4(v4),
    };

    let class = match normalized {
        IpAddr::V4(v4) => {
            if v4.is_unspecified() {
                "unspecified"
            } else if v4.is_link_local() {
                "link-local"
            } else if v4.is_multicast() {
                "multicast"
            } else if v4.is_broadcast() {
                "broadcast"
            } else if v4.is_loopback() {
                "loopback"
            } else if is_tailscale_v4(v4) {
                "tailscale"
            } else if is_rfc1918_v4(v4) {
                "lan-rfc1918"
            } else {
                "public"
            }
        }
        IpAddr::V6(v6) => {
            if v6.is_unspecified() {
                "unspecified"
            } else if is_link_local_v6(v6) {
                "link-local"
            } else if v6.is_multicast() {
                "multicast"
            } else if v6.is_loopback() {
                "loopback"
            } else if is_tailscale_v6(v6) {
                "tailscale"
            } else if is_ula_v6(v6) {
                "lan-rfc1918"
            } else {
                "public"
            }
        }
    };

    let allowed = match class {
        "unspecified" | "link-local" | "multicast" | "broadcast" => false,
        _ => match policy {
            NetworkSourcePolicy::LoopbackOnly => class == "loopback",
            NetworkSourcePolicy::Tailscale => class == "loopback" || class == "tailscale",
            NetworkSourcePolicy::LanRfc1918 => class == "loopback" || class == "lan-rfc1918",
            NetworkSourcePolicy::GatedPublic => true,
        },
    };

    NetworkSourceDecision {
        allowed,
        classification: class.to_owned(),
        reason: if allowed {
            format!("peer class '{class}' allowed by policy {policy:?}")
        } else {
            format!("peer class '{class}' denied by policy {policy:?}")
        },
    }
}

// ---------------------------------------------------------------------------
// Phase 9.3: E2EE Transcript Pinning & Mobile RPC Method Allowlists
// ---------------------------------------------------------------------------

pub fn compute_pair_transcript_hash(
    invite_id: &str,
    host_pubkey_b64: &str,
    peer_pubkey_b64: &str,
    role: PairedServerRole,
) -> String {
    let mut h = Sha256::new();
    let role_str = role_to_str(role);
    for part in [invite_id, host_pubkey_b64, peer_pubkey_b64, role_str] {
        h.update((part.len() as u64).to_be_bytes());
        h.update(part.as_bytes());
    }
    let digest = h.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// Fail-closed RPC method allowlist for paired / mobile roles.
/// Never allows vault secret mutation, CLI Vault execution, or destructive admin ops on mobile.
pub fn is_rpc_allowed_for_role(role: PairedServerRole, method: &str) -> bool {
    let m = method.trim();
    if m.starts_with("vault.") || m.starts_with("plugin.revoke") || m.starts_with("remote.pair.") {
        return false;
    }
    match role {
        PairedServerRole::PairedDesktop => matches!(
            m,
            "system.ping"
                | "system.info"
                | "project.list"
                | "workspace.list"
                | "workspace.gitStatus"
                | "chat.list"
                | "chat.messages"
                | "chat.send"
                | "chat.enqueue"
                | "orchestration.run.list"
                | "orchestration.task.list"
                | "orchestration.gate.list"
                | "orchestration.gate.resolve"
                | "bot.list"
                | "bot.item.list"
        ),
        PairedServerRole::DefaultScopeHost => {
            is_rpc_allowed_for_role(PairedServerRole::PairedDesktop, m)
                || matches!(
                    m,
                    "file.listDir"
                        | "file.read"
                        | "git.changedFiles"
                        | "git.diff"
                        | "git.log"
                        | "terminal.list"
                        | "terminal.read"
                )
        }
        PairedServerRole::ExecutionHost => {
            is_rpc_allowed_for_role(PairedServerRole::DefaultScopeHost, m)
                || matches!(
                    m,
                    "workspace.create"
                        | "terminal.create"
                        | "terminal.write"
                        | "terminal.kill"
                        | "agent.launch"
                )
        }
    }
}

// ---------------------------------------------------------------------------
// Phase 9.4: WSL Strict No-Boot Policy & UNC <-> Linux Path Mapping
// ---------------------------------------------------------------------------

/// Enforces the strict WSL no-boot policy: a `Stopped` distro may ONLY be booted
/// on `ExplicitConnect` or `DueAutomation`, NEVER on `BackgroundPoll`.
pub fn can_boot_wsl_distro(state: WslDistroState, reason: WslBootReason) -> bool {
    match state {
        WslDistroState::Running => true,
        WslDistroState::Stopped => {
            matches!(
                reason,
                WslBootReason::ExplicitConnect | WslBootReason::DueAutomation
            )
        }
    }
}

/// Maps a Linux absolute path inside a WSL distro to a Windows UNC path (`\\wsl$\<distro>\...`).
pub fn linux_path_to_wsl_unc(distro: &str, linux_path: &str) -> Result<String, RemoteError> {
    let clean_distro = validate_ssh_token(distro, "distro")?;
    let trimmed = linux_path.trim();
    if !trimmed.starts_with('/') || trimmed.contains('\\') || trimmed.chars().any(char::is_control)
    {
        return Err(RemoteError::InvalidArg(format!(
            "invalid Linux path '{linux_path}'"
        )));
    }
    let mut segs = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() {
            continue;
        }
        if seg == "." || seg == ".." {
            return Err(RemoteError::InvalidArg(format!(
                "path traversal rejected in '{linux_path}'"
            )));
        }
        segs.push(seg);
    }
    if segs.is_empty() {
        Ok(format!("\\\\wsl$\\{clean_distro}\\"))
    } else {
        Ok(format!("\\\\wsl$\\{clean_distro}\\{}", segs.join("\\")))
    }
}

/// Maps a Windows WSL UNC path (`\\wsl$\<distro>\...` or `\\wsl.localhost\<distro>\...`,
/// case-insensitive) back to `(distro, linux_path)`.
pub fn wsl_unc_to_linux_path(unc: &str) -> Result<(String, String), RemoteError> {
    let trimmed = unc.trim();
    if trimmed.chars().any(char::is_control) {
        return Err(RemoteError::InvalidArg(
            "UNC path contains control characters".to_owned(),
        ));
    }
    let lower = trimmed.to_ascii_lowercase();
    let prefix_len = if lower.starts_with("\\\\wsl$\\") {
        "\\\\wsl$\\".len()
    } else if lower.starts_with("\\\\wsl.localhost\\") {
        "\\\\wsl.localhost\\".len()
    } else {
        return Err(RemoteError::InvalidArg(format!(
            "not a WSL UNC path: '{unc}'"
        )));
    };
    let rest = &trimmed[prefix_len..];
    let mut parts = rest.split('\\');
    let distro = parts
        .next()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| RemoteError::InvalidArg("missing WSL distro in UNC path".to_owned()))?;
    let clean_distro = validate_ssh_token(distro, "distro")?;
    let mut segs = Vec::new();
    for seg in parts {
        if seg.is_empty() {
            continue;
        }
        if seg == "." || seg == ".." || seg.contains('/') {
            return Err(RemoteError::InvalidArg(format!(
                "path traversal rejected in UNC path '{unc}'"
            )));
        }
        segs.push(seg);
    }
    Ok((clean_distro, format!("/{}", segs.join("/"))))
}

fn role_to_str(r: PairedServerRole) -> &'static str {
    match r {
        PairedServerRole::PairedDesktop => "paired-desktop",
        PairedServerRole::DefaultScopeHost => "default-scope-host",
        PairedServerRole::ExecutionHost => "execution-host",
    }
}

fn role_from_str(s: &str) -> PairedServerRole {
    match s {
        "default-scope-host" => PairedServerRole::DefaultScopeHost,
        "execution-host" => PairedServerRole::ExecutionHost,
        _ => PairedServerRole::PairedDesktop,
    }
}

fn forward_kind_to_str(k: SshPortForwardKind) -> &'static str {
    match k {
        SshPortForwardKind::Local => "local",
        SshPortForwardKind::DynamicSocks => "dynamic-socks",
    }
}

fn wsl_state_to_str(s: WslDistroState) -> &'static str {
    match s {
        WslDistroState::Running => "running",
        WslDistroState::Stopped => "stopped",
    }
}

fn vm_state_to_str(s: VmLifecycleState) -> &'static str {
    match s {
        VmLifecycleState::Provisioning => "provisioning",
        VmLifecycleState::Running => "running",
        VmLifecycleState::Suspended => "suspended",
        VmLifecycleState::Destroyed => "destroyed",
    }
}

fn vm_state_from_str(s: &str) -> VmLifecycleState {
    match s {
        "provisioning" => VmLifecycleState::Provisioning,
        "running" => VmLifecycleState::Running,
        "suspended" => VmLifecycleState::Suspended,
        _ => VmLifecycleState::Destroyed,
    }
}

pub struct RemoteStore {
    conn: Mutex<Connection>,
}

impl RemoteStore {
    pub fn open(db_path: PathBuf) -> Result<Self, RemoteError> {
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        if db_path.exists() {
            let ro = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            let _ = ro.busy_timeout(Duration::from_secs(5));
            let uv: u32 = ro.query_row("PRAGMA user_version;", [], |r| r.get(0))?;
            if uv > REMOTE_SCHEMA_VERSION {
                return Err(RemoteError::FutureSchemaVersion(uv));
            }
            let check: String = ro.query_row("PRAGMA quick_check;", [], |r| r.get(0))?;
            if check != "ok" {
                return Err(RemoteError::CorruptDb(check));
            }
        }
        let conn = Connection::open(&db_path)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "FULL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS ssh_hosts (
                id TEXT PRIMARY KEY,
                alias TEXT NOT NULL UNIQUE,
                hostname TEXT NOT NULL,
                port INTEGER NOT NULL,
                username TEXT NOT NULL,
                pinned_fingerprint_sha256 TEXT,
                updated_at_ms INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS ssh_port_forwards (
                id TEXT PRIMARY KEY,
                host_id TEXT NOT NULL REFERENCES ssh_hosts(id) ON DELETE CASCADE,
                kind TEXT NOT NULL,
                local_port INTEGER NOT NULL,
                remote_host TEXT,
                remote_port INTEGER,
                persistent INTEGER NOT NULL DEFAULT 0,
                active INTEGER NOT NULL DEFAULT 1,
                created_at_ms INTEGER NOT NULL
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_active_fwd_local_port
                ON ssh_port_forwards(local_port) WHERE active = 1;
            CREATE TABLE IF NOT EXISTS pair_invites (
                invite_id TEXT PRIMARY KEY,
                role TEXT NOT NULL,
                host_pubkey_b64 TEXT NOT NULL,
                expires_at_ms INTEGER NOT NULL,
                consumed INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS paired_servers (
                id TEXT PRIMARY KEY,
                label TEXT NOT NULL,
                role TEXT NOT NULL,
                peer_pubkey_b64 TEXT NOT NULL,
                transcript_hash_b64 TEXT NOT NULL,
                revoked INTEGER NOT NULL DEFAULT 0,
                paired_at_ms INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS wsl_distros (
                name TEXT PRIMARY KEY,
                state TEXT NOT NULL,
                boot_id TEXT,
                default_user TEXT,
                updated_at_ms INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS vm_recipes (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL UNIQUE,
                image TEXT NOT NULL,
                cpus INTEGER NOT NULL,
                memory_mb INTEGER NOT NULL,
                ssh_host_alias TEXT,
                updated_at_ms INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS vm_instances (
                id TEXT PRIMARY KEY,
                recipe_id TEXT NOT NULL REFERENCES vm_recipes(id) ON DELETE CASCADE,
                workspace_id TEXT NOT NULL,
                state TEXT NOT NULL,
                root_digest TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );
            ",
        )?;
        conn.pragma_update(None, "user_version", REMOTE_SCHEMA_VERSION)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    /// Registers or updates an SSH host inside an IMMEDIATE transaction.
    /// Fails closed if an already-pinned host key would be overwritten or if
    /// `hostname`/`port` changes on a host with a pinned fingerprint.
    pub fn add_ssh_host(&self, params: AddSshHostParams) -> Result<SshHostRecord, RemoteError> {
        let alias = validate_ssh_token(&params.alias, "alias")?;
        let hostname = validate_ssh_token(&params.hostname, "hostname")?;
        let username = validate_ssh_token(&params.username, "username")?;
        let port = params.port.unwrap_or(22);
        if port == 0 {
            return Err(RemoteError::InvalidArg("SSH port cannot be 0".to_owned()));
        }
        let pinned = match params.pinned_fingerprint_sha256 {
            Some(fp) => Some(validate_sha256_fingerprint(&fp)?),
            None => None,
        };
        let now = now_ms();
        let mut conn = self.conn.lock().map_err(|_| RemoteError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let existing: Option<(String, String, u16, Option<String>)> = tx
            .query_row(
                "SELECT id, hostname, port, pinned_fingerprint_sha256 FROM ssh_hosts WHERE alias = ?1",
                params![alias],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;

        if let Some((_, cur_host, cur_port, Some(cur_fp))) = existing {
            if cur_host != hostname || cur_port != port {
                return Err(RemoteError::PolicyDenied(format!(
                    "cannot change hostname/port for SSH host '{alias}' with a pinned host key"
                )));
            }
            if let Some(ref new_fp) = pinned
                && new_fp != &cur_fp
            {
                return Err(RemoteError::HostKeyMismatch {
                    host: alias,
                    pinned: cur_fp,
                    presented: new_fp.clone(),
                });
            }
        }

        let new_id = format!("ssh-{}", uuid::Uuid::new_v4().simple());
        tx.execute(
            "INSERT INTO ssh_hosts (id, alias, hostname, port, username, pinned_fingerprint_sha256, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(alias) DO UPDATE SET
                 hostname = excluded.hostname,
                 port = excluded.port,
                 username = excluded.username,
                 pinned_fingerprint_sha256 = COALESCE(ssh_hosts.pinned_fingerprint_sha256, excluded.pinned_fingerprint_sha256),
                 updated_at_ms = excluded.updated_at_ms",
            params![
                new_id,
                alias,
                hostname,
                port,
                username,
                pinned,
                i64::try_from(now).unwrap_or(0),
            ],
        )?;
        let rec = tx.query_row(
            "SELECT id, alias, hostname, port, username, pinned_fingerprint_sha256, updated_at_ms
             FROM ssh_hosts WHERE alias = ?1",
            params![alias],
            |r| {
                Ok(SshHostRecord {
                    id: r.get(0)?,
                    alias: r.get(1)?,
                    hostname: r.get(2)?,
                    port: r.get(3)?,
                    username: r.get(4)?,
                    pinned_fingerprint_sha256: r.get(5)?,
                    updated_at_ms: u64::try_from(r.get::<_, i64>(6)?).unwrap_or(0),
                })
            },
        )?;
        tx.commit()?;
        Ok(rec)
    }

    pub fn list_ssh_hosts(&self) -> Result<Vec<SshHostRecord>, RemoteError> {
        let conn = self.conn.lock().map_err(|_| RemoteError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT id, alias, hostname, port, username, pinned_fingerprint_sha256, updated_at_ms
             FROM ssh_hosts ORDER BY alias ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(SshHostRecord {
                id: r.get(0)?,
                alias: r.get(1)?,
                hostname: r.get(2)?,
                port: r.get(3)?,
                username: r.get(4)?,
                pinned_fingerprint_sha256: r.get(5)?,
                updated_at_ms: u64::try_from(r.get::<_, i64>(6)?).unwrap_or(0),
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Strict known-host verification: pins on first contact if `allow_tofu`,
    /// and ALWAYS fails closed on any mismatch against an already-pinned fingerprint.
    pub fn verify_or_pin_host_key(
        &self,
        host_id: &str,
        presented_fingerprint: &str,
        allow_tofu: bool,
    ) -> Result<(), RemoteError> {
        let presented = validate_sha256_fingerprint(presented_fingerprint)?;
        let mut conn = self.conn.lock().map_err(|_| RemoteError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (alias, existing): (String, Option<String>) = tx
            .query_row(
                "SELECT alias, pinned_fingerprint_sha256 FROM ssh_hosts WHERE id = ?1",
                params![host_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .ok_or_else(|| RemoteError::NotFound(format!("SSH host '{host_id}'")))?;
        match existing {
            Some(pinned) => {
                if !constant_time_eq(pinned.as_bytes(), presented.as_bytes()) {
                    return Err(RemoteError::HostKeyMismatch {
                        host: alias,
                        pinned,
                        presented,
                    });
                }
            }
            None => {
                if !allow_tofu {
                    return Err(RemoteError::PolicyDenied(format!(
                        "host '{alias}' has no pinned host key and TOFU is disabled"
                    )));
                }
                tx.execute(
                    "UPDATE ssh_hosts SET pinned_fingerprint_sha256 = ?1, updated_at_ms = ?2 WHERE id = ?3",
                    params![presented, i64::try_from(now_ms()).unwrap_or(0), host_id],
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn create_port_forward(
        &self,
        params: CreatePortForwardParams,
    ) -> Result<SshPortForwardRecord, RemoteError> {
        if params.local_port == 0 {
            return Err(RemoteError::InvalidArg("local_port cannot be 0".to_owned()));
        }
        let (remote_host, remote_port) = match params.kind {
            SshPortForwardKind::Local => {
                let raw_h = params.remote_host.as_deref().ok_or_else(|| {
                    RemoteError::InvalidArg("local port forward requires remote_host".to_owned())
                })?;
                let rp = params.remote_port.unwrap_or(0);
                if rp == 0 {
                    return Err(RemoteError::InvalidArg(
                        "local port forward requires non-zero remote_port".to_owned(),
                    ));
                }
                (Some(validate_ssh_token(raw_h, "remote_host")?), Some(rp))
            }
            SshPortForwardKind::DynamicSocks => {
                if params.remote_host.is_some() || params.remote_port.is_some() {
                    return Err(RemoteError::InvalidArg(
                        "dynamic-socks forward must not specify remote_host or remote_port"
                            .to_owned(),
                    ));
                }
                (None, None)
            }
        };

        let mut conn = self.conn.lock().map_err(|_| RemoteError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let host_exists: Option<String> = tx
            .query_row(
                "SELECT id FROM ssh_hosts WHERE id = ?1",
                params![params.host_id],
                |r| r.get(0),
            )
            .optional()?;
        if host_exists.is_none() {
            return Err(RemoteError::NotFound(format!(
                "SSH host '{}'",
                params.host_id
            )));
        }
        let port_taken: u32 = tx.query_row(
            "SELECT COUNT(*) FROM ssh_port_forwards WHERE local_port = ?1 AND active = 1",
            params![params.local_port],
            |r| r.get(0),
        )?;
        if port_taken > 0 {
            return Err(RemoteError::PolicyDenied(format!(
                "local port {} already has an active port forward",
                params.local_port
            )));
        }

        let rec = SshPortForwardRecord {
            id: format!("fwd-{}", uuid::Uuid::new_v4().simple()),
            host_id: params.host_id,
            kind: params.kind,
            local_port: params.local_port,
            remote_host,
            remote_port,
            persistent: params.persistent.unwrap_or(false),
            active: true,
            created_at_ms: now_ms(),
        };
        tx.execute(
            "INSERT INTO ssh_port_forwards (id, host_id, kind, local_port, remote_host, remote_port, persistent, active, created_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8)",
            params![
                rec.id,
                rec.host_id,
                forward_kind_to_str(rec.kind),
                rec.local_port,
                rec.remote_host,
                rec.remote_port,
                if rec.persistent { 1 } else { 0 },
                i64::try_from(rec.created_at_ms).unwrap_or(0),
            ],
        )?;
        tx.commit()?;
        Ok(rec)
    }

    pub fn create_pair_invite(
        &self,
        role: PairedServerRole,
        host_pubkey_b64: &str,
    ) -> Result<PairInviteRecord, RemoteError> {
        if host_pubkey_b64.trim().is_empty() {
            return Err(RemoteError::InvalidArg(
                "host_pubkey_b64 cannot be empty".to_owned(),
            ));
        }
        let invite = PairInviteRecord {
            invite_id: format!("pair-{}", uuid::Uuid::new_v4().simple()),
            role,
            host_pubkey_b64: host_pubkey_b64.trim().to_owned(),
            expires_at_ms: now_ms().saturating_add(PAIR_INVITE_TTL_MS),
        };
        let conn = self.conn.lock().map_err(|_| RemoteError::LockPoisoned)?;
        conn.execute(
            "INSERT INTO pair_invites (invite_id, role, host_pubkey_b64, expires_at_ms, consumed)
             VALUES (?1, ?2, ?3, ?4, 0)",
            params![
                invite.invite_id,
                role_to_str(invite.role),
                invite.host_pubkey_b64,
                i64::try_from(invite.expires_at_ms).unwrap_or(0),
            ],
        )?;
        Ok(invite)
    }

    /// Consumes a single-use pairing invite atomically after verifying non-empty fields,
    /// anti-reflection (`peer_pubkey != host_pubkey`), expiry, and constant-time E2EE
    /// `transcript_hash_b64` pinning.
    pub fn accept_pair_invite(
        &self,
        params: AcceptPairInviteParams,
    ) -> Result<PairedServerRecord, RemoteError> {
        let invite_id = params.invite_id.trim();
        let label = params.label.trim();
        let peer_pub = params.peer_pubkey_b64.trim();
        let presented_hash = params.transcript_hash_b64.trim();
        if invite_id.is_empty() || label.is_empty() || peer_pub.is_empty() {
            return Err(RemoteError::InvalidArg(
                "invite_id, label, and peer_pubkey_b64 cannot be empty".to_owned(),
            ));
        }

        let now = now_ms();
        let mut conn = self.conn.lock().map_err(|_| RemoteError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (role_str, host_pub, exp_ms, consumed): (String, String, i64, i64) = tx
            .query_row(
                "SELECT role, host_pubkey_b64, expires_at_ms, consumed FROM pair_invites WHERE invite_id = ?1",
                params![invite_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?
            .ok_or_else(|| RemoteError::NotFound(format!("pair invite '{invite_id}'")))?;
        if consumed != 0 {
            return Err(RemoteError::PolicyDenied(
                "pair invite was already consumed".to_owned(),
            ));
        }
        if now > u64::try_from(exp_ms).unwrap_or(0) {
            return Err(RemoteError::PolicyDenied("pair invite expired".to_owned()));
        }
        if peer_pub == host_pub {
            return Err(RemoteError::PolicyDenied(
                "peer_pubkey_b64 cannot equal host_pubkey_b64 (key reflection rejected)".to_owned(),
            ));
        }
        let role = role_from_str(&role_str);
        let expected_hash = compute_pair_transcript_hash(invite_id, &host_pub, peer_pub, role);
        if !constant_time_eq(expected_hash.as_bytes(), presented_hash.as_bytes()) {
            return Err(RemoteError::PolicyDenied(
                "E2EE transcript hash pinning mismatch".to_owned(),
            ));
        }
        let changed = tx.execute(
            "UPDATE pair_invites SET consumed = 1 WHERE invite_id = ?1 AND consumed = 0",
            params![invite_id],
        )?;
        if changed == 0 {
            return Err(RemoteError::PolicyDenied(
                "pair invite was consumed concurrently".to_owned(),
            ));
        }

        let paired = PairedServerRecord {
            id: format!("peer-{}", uuid::Uuid::new_v4().simple()),
            label: label.to_owned(),
            role,
            peer_pubkey_b64: peer_pub.to_owned(),
            transcript_hash_b64: expected_hash,
            revoked: false,
            paired_at_ms: now,
        };
        tx.execute(
            "INSERT INTO paired_servers (id, label, role, peer_pubkey_b64, transcript_hash_b64, revoked, paired_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6)",
            params![
                paired.id,
                paired.label,
                role_to_str(paired.role),
                paired.peer_pubkey_b64,
                paired.transcript_hash_b64,
                i64::try_from(paired.paired_at_ms).unwrap_or(0),
            ],
        )?;
        tx.commit()?;
        Ok(paired)
    }

    pub fn revoke_paired_server(&self, peer_id: &str) -> Result<(), RemoteError> {
        let conn = self.conn.lock().map_err(|_| RemoteError::LockPoisoned)?;
        let changed = conn.execute(
            "UPDATE paired_servers SET revoked = 1 WHERE id = ?1",
            params![peer_id],
        )?;
        if changed == 0 {
            return Err(RemoteError::NotFound(format!("paired server '{peer_id}'")));
        }
        Ok(())
    }

    pub fn list_paired_servers(&self) -> Result<Vec<PairedServerRecord>, RemoteError> {
        let conn = self.conn.lock().map_err(|_| RemoteError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT id, label, role, peer_pubkey_b64, transcript_hash_b64, revoked, paired_at_ms
             FROM paired_servers ORDER BY paired_at_ms DESC, rowid DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(PairedServerRecord {
                id: r.get(0)?,
                label: r.get(1)?,
                role: role_from_str(&r.get::<_, String>(2)?),
                peer_pubkey_b64: r.get(3)?,
                transcript_hash_b64: r.get(4)?,
                revoked: r.get::<_, i64>(5)? != 0,
                paired_at_ms: u64::try_from(r.get::<_, i64>(6)?).unwrap_or(0),
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn upsert_wsl_distro(
        &self,
        name: &str,
        state: WslDistroState,
        boot_id: Option<String>,
        default_user: Option<String>,
    ) -> Result<WslDistroRecord, RemoteError> {
        let clean = validate_ssh_token(name, "distro")?;
        let rec = WslDistroRecord {
            name: clean,
            state,
            boot_id,
            default_user,
            updated_at_ms: now_ms(),
        };
        let conn = self.conn.lock().map_err(|_| RemoteError::LockPoisoned)?;
        conn.execute(
            "INSERT INTO wsl_distros (name, state, boot_id, default_user, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(name) DO UPDATE SET
                 state = excluded.state,
                 boot_id = excluded.boot_id,
                 default_user = excluded.default_user,
                 updated_at_ms = excluded.updated_at_ms",
            params![
                rec.name,
                wsl_state_to_str(rec.state),
                rec.boot_id,
                rec.default_user,
                i64::try_from(rec.updated_at_ms).unwrap_or(0),
            ],
        )?;
        Ok(rec)
    }

    pub fn create_vm_recipe(
        &self,
        params: CreateVmRecipeParams,
    ) -> Result<VmRecipeRecord, RemoteError> {
        let name = validate_ssh_token(&params.name, "recipe name")?;
        if params.image.trim().is_empty() {
            return Err(RemoteError::InvalidArg(
                "VM recipe image cannot be empty".to_owned(),
            ));
        }
        let ssh_host_alias = match params.ssh_host_alias {
            Some(a) => Some(validate_ssh_token(&a, "ssh_host_alias")?),
            None => None,
        };
        let rec = VmRecipeRecord {
            id: format!("vmr-{}", uuid::Uuid::new_v4().simple()),
            name,
            image: params.image.trim().to_owned(),
            cpus: params.cpus.unwrap_or(2).clamp(1, 64),
            memory_mb: params.memory_mb.unwrap_or(4096).clamp(512, 262_144),
            ssh_host_alias,
            updated_at_ms: now_ms(),
        };
        let conn = self.conn.lock().map_err(|_| RemoteError::LockPoisoned)?;
        conn.execute(
            "INSERT INTO vm_recipes (id, name, image, cpus, memory_mb, ssh_host_alias, updated_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                rec.id,
                rec.name,
                rec.image,
                rec.cpus,
                rec.memory_mb,
                rec.ssh_host_alias,
                i64::try_from(rec.updated_at_ms).unwrap_or(0),
            ],
        )?;
        Ok(rec)
    }

    pub fn provision_vm(
        &self,
        recipe_id: &str,
        workspace_id: &str,
        root_digest: &str,
    ) -> Result<VmInstanceRecord, RemoteError> {
        if recipe_id.trim().is_empty()
            || workspace_id.trim().is_empty()
            || root_digest.trim().is_empty()
        {
            return Err(RemoteError::InvalidArg(
                "recipe_id, workspace_id, and root_digest cannot be empty".to_owned(),
            ));
        }
        let now = now_ms();
        let inst = VmInstanceRecord {
            id: format!("vmi-{}", uuid::Uuid::new_v4().simple()),
            recipe_id: recipe_id.trim().to_owned(),
            workspace_id: workspace_id.trim().to_owned(),
            state: VmLifecycleState::Running,
            root_digest: root_digest.trim().to_owned(),
            updated_at_ms: now,
        };
        let mut conn = self.conn.lock().map_err(|_| RemoteError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO vm_instances (id, recipe_id, workspace_id, state, root_digest, updated_at_ms)
             VALUES (?1, ?2, ?3, 'provisioning', ?4, ?5)",
            params![
                inst.id,
                inst.recipe_id,
                inst.workspace_id,
                inst.root_digest,
                i64::try_from(now).unwrap_or(0),
            ],
        )?;
        tx.execute(
            "UPDATE vm_instances SET state = 'running', updated_at_ms = ?1 WHERE id = ?2",
            params![i64::try_from(now).unwrap_or(0), inst.id],
        )?;
        tx.commit()?;
        Ok(inst)
    }

    pub fn transition_vm(
        &self,
        instance_id: &str,
        target: VmLifecycleState,
        expected_root_digest: Option<&str>,
    ) -> Result<VmInstanceRecord, RemoteError> {
        let now = now_ms();
        let mut conn = self.conn.lock().map_err(|_| RemoteError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (cur_state_str, stored_digest): (String, String) = tx
            .query_row(
                "SELECT state, root_digest FROM vm_instances WHERE id = ?1",
                params![instance_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .ok_or_else(|| RemoteError::NotFound(format!("VM instance '{instance_id}'")))?;
        let cur_state = vm_state_from_str(&cur_state_str);

        let valid_transition = matches!(
            (cur_state, target),
            (VmLifecycleState::Provisioning, VmLifecycleState::Running)
                | (VmLifecycleState::Provisioning, VmLifecycleState::Destroyed)
                | (VmLifecycleState::Running, VmLifecycleState::Suspended)
                | (VmLifecycleState::Running, VmLifecycleState::Destroyed)
                | (VmLifecycleState::Suspended, VmLifecycleState::Running)
                | (VmLifecycleState::Suspended, VmLifecycleState::Destroyed)
        );
        if !valid_transition {
            return Err(RemoteError::PolicyDenied(format!(
                "invalid VM state transition {cur_state:?} -> {target:?}"
            )));
        }

        if cur_state == VmLifecycleState::Suspended && target == VmLifecycleState::Running {
            let Some(exp) = expected_root_digest else {
                return Err(RemoteError::PolicyDenied(
                    "VM resume requires expected_root_digest verification".to_owned(),
                ));
            };
            if !constant_time_eq(exp.trim().as_bytes(), stored_digest.as_bytes()) {
                return Err(RemoteError::PolicyDenied(
                    "VM root-integrity digest mismatch on resume".to_owned(),
                ));
            }
        }
        tx.execute(
            "UPDATE vm_instances SET state = ?1, updated_at_ms = ?2 WHERE id = ?3",
            params![
                vm_state_to_str(target),
                i64::try_from(now).unwrap_or(0),
                instance_id
            ],
        )?;
        let rec = tx.query_row(
            "SELECT id, recipe_id, workspace_id, state, root_digest, updated_at_ms
             FROM vm_instances WHERE id = ?1",
            params![instance_id],
            |r| {
                Ok(VmInstanceRecord {
                    id: r.get(0)?,
                    recipe_id: r.get(1)?,
                    workspace_id: r.get(2)?,
                    state: vm_state_from_str(&r.get::<_, String>(3)?),
                    root_digest: r.get(4)?,
                    updated_at_ms: u64::try_from(r.get::<_, i64>(5)?).unwrap_or(0),
                })
            },
        )?;
        tx.commit()?;
        Ok(rec)
    }

    pub fn list_vm_recipes(&self) -> Result<Vec<VmRecipeRecord>, RemoteError> {
        let conn = self.conn.lock().map_err(|_| RemoteError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT id, name, image, cpus, memory_mb, ssh_host_alias, updated_at_ms
             FROM vm_recipes ORDER BY name ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(VmRecipeRecord {
                id: r.get(0)?,
                name: r.get(1)?,
                image: r.get(2)?,
                cpus: r.get(3)?,
                memory_mb: r.get(4)?,
                ssh_host_alias: r.get(5)?,
                updated_at_ms: u64::try_from(r.get::<_, i64>(6)?).unwrap_or(0),
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_security_invariants_and_negative_controls_work() {
        // 1. Network Source Guard: unspecified, link-local, multicast, broadcast ALWAYS denied
        for raw_ip in [
            "0.0.0.0",
            "::",
            "::ffff:0.0.0.0",
            "169.254.169.254",
            "fe80::1",
            "255.255.255.255",
            "224.0.0.1",
        ] {
            let ip: IpAddr = raw_ip.parse().unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
            assert!(
                !evaluate_network_source(ip, NetworkSourcePolicy::GatedPublic).allowed,
                "expected {raw_ip} denied even under GatedPublic"
            );
        }
        // CGNAT 100.64/10 allowed under Tailscale, denied under LanRfc1918
        let ts = IpAddr::V4(Ipv4Addr::new(100, 100, 1, 5));
        assert!(evaluate_network_source(ts, NetworkSourcePolicy::Tailscale).allowed);
        assert!(!evaluate_network_source(ts, NetworkSourcePolicy::LanRfc1918).allowed);

        // 2. Mobile RPC Allowlists use canonical file.listDir / git.changedFiles & block vault
        assert!(is_rpc_allowed_for_role(
            PairedServerRole::DefaultScopeHost,
            "file.listDir"
        ));
        assert!(is_rpc_allowed_for_role(
            PairedServerRole::DefaultScopeHost,
            "git.changedFiles"
        ));
        assert!(!is_rpc_allowed_for_role(
            PairedServerRole::ExecutionHost,
            "vault.secret.set"
        ));

        // 3. WSL strict no-boot & UNC traversal / case-insensitivity
        assert!(!can_boot_wsl_distro(
            WslDistroState::Stopped,
            WslBootReason::BackgroundPoll
        ));
        assert!(linux_path_to_wsl_unc("..", "/etc/passwd").is_err());
        assert!(wsl_unc_to_linux_path("\\\\wsl$\\..\\etc\\passwd").is_err());
        assert_eq!(
            wsl_unc_to_linux_path("\\\\WSL$\\Ubuntu\\home\\dev").ok(),
            Some(("Ubuntu".to_owned(), "/home/dev".to_owned()))
        );

        // 4. SQLite store: SSH pinning overwrite protection, duplicate local_port, pairing reflection, VM transitions
        let dir = std::env::temp_dir().join(format!("harpia-remote-{}", uuid::Uuid::new_v4()));
        let store = RemoteStore::open(dir.join("remote.db"));
        assert!(store.is_ok());
        let Ok(store) = store else { return };

        let fp1 = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let fp2 = "SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
        let host = store.add_ssh_host(AddSshHostParams {
            alias: "devbox".to_owned(),
            hostname: "devbox.internal".to_owned(),
            port: Some(22),
            username: "jpster".to_owned(),
            pinned_fingerprint_sha256: Some(fp1.to_owned()),
        });
        assert!(host.is_ok());
        let Ok(host) = host else { return };

        // Negative controls: overwriting pinned key or changing hostname under pinned key MUST fail!
        assert!(
            store
                .add_ssh_host(AddSshHostParams {
                    alias: "devbox".to_owned(),
                    hostname: "devbox.internal".to_owned(),
                    port: Some(22),
                    username: "jpster".to_owned(),
                    pinned_fingerprint_sha256: Some(fp2.to_owned()),
                })
                .is_err()
        );
        assert!(
            store
                .add_ssh_host(AddSshHostParams {
                    alias: "devbox".to_owned(),
                    hostname: "evil.internal".to_owned(),
                    port: Some(22),
                    username: "jpster".to_owned(),
                    pinned_fingerprint_sha256: None,
                })
                .is_err()
        );

        // Port forward: duplicate local_port & DynamicSocks with remote_host rejected
        assert!(
            store
                .create_port_forward(CreatePortForwardParams {
                    host_id: host.id.clone(),
                    kind: SshPortForwardKind::DynamicSocks,
                    local_port: 1080,
                    remote_host: Some("bad".to_owned()),
                    remote_port: None,
                    persistent: None,
                })
                .is_err()
        );
        assert!(
            store
                .create_port_forward(CreatePortForwardParams {
                    host_id: host.id.clone(),
                    kind: SshPortForwardKind::DynamicSocks,
                    local_port: 1080,
                    remote_host: None,
                    remote_port: None,
                    persistent: None,
                })
                .is_ok()
        );
        assert!(
            store
                .create_port_forward(CreatePortForwardParams {
                    host_id: host.id.clone(),
                    kind: SshPortForwardKind::DynamicSocks,
                    local_port: 1080,
                    remote_host: None,
                    remote_port: None,
                    persistent: None,
                })
                .is_err()
        );

        // Pairing: key reflection & empty label rejected
        let invite = store.create_pair_invite(PairedServerRole::PairedDesktop, "host-pub-123");
        assert!(invite.is_ok());
        let Ok(invite) = invite else { return };
        let refl_hash = compute_pair_transcript_hash(
            &invite.invite_id,
            "host-pub-123",
            "host-pub-123",
            PairedServerRole::PairedDesktop,
        );
        assert!(
            store
                .accept_pair_invite(AcceptPairInviteParams {
                    invite_id: invite.invite_id.clone(),
                    label: "Self".to_owned(),
                    peer_pubkey_b64: "host-pub-123".to_owned(),
                    transcript_hash_b64: refl_hash,
                })
                .is_err()
        );

        // VM recipe rejects option-injected ssh_host_alias & transition_vm blocks Running -> Provisioning
        assert!(
            store
                .create_vm_recipe(CreateVmRecipeParams {
                    name: "bad".to_owned(),
                    image: "ubuntu".to_owned(),
                    cpus: None,
                    memory_mb: None,
                    ssh_host_alias: Some("-oProxyCommand=evil".to_owned()),
                })
                .is_err()
        );
        let recipe = store.create_vm_recipe(CreateVmRecipeParams {
            name: "rust-dev".to_owned(),
            image: "ubuntu-24.04".to_owned(),
            cpus: Some(4),
            memory_mb: Some(8192),
            ssh_host_alias: Some("devbox".to_owned()),
        });
        assert!(recipe.is_ok());
        let Ok(recipe) = recipe else { return };
        let vm = store.provision_vm(&recipe.id, "ws-1", "sha256-root-ok");
        assert!(vm.is_ok());
        let Ok(vm) = vm else { return };
        assert!(
            store
                .transition_vm(&vm.id, VmLifecycleState::Provisioning, None)
                .is_err()
        );
        assert!(
            store
                .transition_vm(&vm.id, VmLifecycleState::Suspended, None)
                .is_ok()
        );
        assert!(
            store
                .transition_vm(&vm.id, VmLifecycleState::Running, Some("sha256-root-ok"))
                .is_ok()
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
