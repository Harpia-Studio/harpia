use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::{Mutex, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use harpia_protocol::{
    HubAcceptInviteParams, HubAuthResult, HubBootstrapParams, HubCreateInviteParams,
    HubCreateUserParams, HubInviteRecord, HubLoginParams, HubServerInfo, HubUpdateUserParams,
    HubUserRecord, HubUserRole, PROTOCOL_VERSION,
};
use hmac::{Hmac, KeyInit, Mac};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use thiserror::Error;
use uuid::Uuid;

use crate::pqc::{
    HybridIdentityPublicKey, PQ_SUITE_ID, hash_password_argon2id, sha384_hex,
    verify_password_argon2id,
};

type HmacSha256 = Hmac<Sha256>;

const HUB_SCHEMA_VERSION: i32 = 3;
const SESSION_TTL_MS: u64 = 30 * 24 * 60 * 60 * 1000; // 30 days
const DEFAULT_INVITE_TTL_HOURS: u32 = 72;
const MAX_LOGIN_FAILURES: usize = 10;
const LOGIN_WINDOW_MS: u64 = 5 * 60 * 1000;
const MAX_LOGIN_FAILURE_KEYS: usize = 4096;

const AVATAR_PALETTE: &[&str] = &[
    "#D9531E", "#2563EB", "#059669", "#7C3AED", "#DB2777", "#0891B2", "#CA8A04", "#DC2626",
];

#[derive(Debug, Error)]
pub enum HubAuthError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("lock poisoned")]
    LockPoisoned,
    #[error("invalid argument: {0}")]
    InvalidArg(String),
    #[error("unauthorized: {0}")]
    Unauthorized(String),
    #[error("forbidden: {0}")]
    Forbidden(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("conflict: {0}")]
    Conflict(String),
    #[error("too many failed login attempts; try again later")]
    RateLimited,
    #[error("unsupported future hub schema version {0}")]
    FutureSchemaVersion(i32),
    #[error("hub database integrity check failed: {0}")]
    CorruptDatabase(String),
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn u64_to_i64(val: u64) -> i64 {
    i64::try_from(val).unwrap_or(i64::MAX)
}

fn i64_to_u64(val: i64) -> u64 {
    u64::try_from(val).unwrap_or(0)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.ct_eq(b).unwrap_u8() == 1
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

fn hash_invite_token(raw_token: &str) -> String {
    format!("sha384:{}", sha384_hex(raw_token.as_bytes()))
}

fn redact_invite_token(raw_token: &str) -> String {
    let prefix: String = raw_token.chars().take(9).collect();
    if prefix.is_empty() {
        "hi_redacted".to_owned()
    } else {
        format!("{prefix}...")
    }
}

fn random_token(prefix: &str) -> String {
    let mut bytes = [0u8; 32];
    if getrandom::fill(&mut bytes).is_err() {
        for chunk in bytes.chunks_mut(16) {
            let u = uuid::Uuid::new_v4();
            chunk.copy_from_slice(&u.as_bytes()[..chunk.len()]);
        }
    }
    format!("{prefix}{}", URL_SAFE_NO_PAD.encode(bytes))
}

fn pbkdf2_hmac_sha256(password: &[u8], salt: &[u8], iterations: u32) -> [u8; 32] {
    let mut mac = match HmacSha256::new_from_slice(password) {
        Ok(m) => m,
        Err(_) => return [0u8; 32],
    };
    mac.update(salt);
    mac.update(&1u32.to_be_bytes());
    let mut u = mac.finalize().into_bytes();
    let mut out = [0u8; 32];
    out.copy_from_slice(&u);

    for _ in 1..iterations {
        let mut iter_mac = match HmacSha256::new_from_slice(password) {
            Ok(m) => m,
            Err(_) => return [0u8; 32],
        };
        iter_mac.update(&u);
        u = iter_mac.finalize().into_bytes();
        for (dst, src) in out.iter_mut().zip(u.iter()) {
            *dst ^= *src;
        }
    }
    out
}

fn hash_password(password: &str) -> Result<String, HubAuthError> {
    if password.len() < 6 || password.len() > 256 {
        return Err(HubAuthError::InvalidArg(
            "password must be 6..=256 characters".to_owned(),
        ));
    }
    hash_password_argon2id(password)
        .map_err(|e| HubAuthError::InvalidArg(format!("password hashing failed: {e}")))
}

/// Returns `(valid, needs_rehash)` so legacy PBKDF2 hashes upgrade transparently to Argon2id on login.
fn verify_password_with_upgrade(password: &str, stored: &str) -> (bool, bool) {
    if stored.starts_with("$argon2") {
        return (verify_password_argon2id(password, stored), false);
    }
    let mut parts = stored.split('$');
    let Some(algo) = parts.next() else {
        return (false, false);
    };
    let Some(iter_str) = parts.next() else {
        return (false, false);
    };
    let Some(salt_b64) = parts.next() else {
        return (false, false);
    };
    let Some(hash_b64) = parts.next() else {
        return (false, false);
    };
    if algo != "pbkdf2-sha256" || parts.next().is_some() {
        return (false, false);
    }
    let Ok(iters) = iter_str.parse::<u32>() else {
        return (false, false);
    };
    if !(10_000..=1_000_000).contains(&iters) {
        return (false, false);
    }
    let Ok(salt) = URL_SAFE_NO_PAD.decode(salt_b64) else {
        return (false, false);
    };
    let Ok(expected) = URL_SAFE_NO_PAD.decode(hash_b64) else {
        return (false, false);
    };
    let actual = pbkdf2_hmac_sha256(password.as_bytes(), &salt, iters);
    (constant_time_eq(&actual, &expected), true)
}

pub fn role_to_str(role: HubUserRole) -> &'static str {
    match role {
        HubUserRole::Owner => "owner",
        HubUserRole::Admin => "admin",
        HubUserRole::Member => "member",
    }
}

pub fn str_to_role(s: &str) -> HubUserRole {
    match s {
        "owner" => HubUserRole::Owner,
        "admin" => HubUserRole::Admin,
        _ => HubUserRole::Member,
    }
}

fn normalize_handle(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().trim_start_matches('@').chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if (ch == '-' || ch == '_' || ch.is_whitespace()) && !out.is_empty() && !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_owned();
    if trimmed.is_empty() {
        "member".to_owned()
    } else {
        trimmed.chars().take(48).collect()
    }
}

fn pick_avatar_color(seed: &str) -> String {
    let hash = seed.bytes().fold(0usize, |acc, b| {
        acc.wrapping_mul(31).wrapping_add(usize::from(b))
    });
    AVATAR_PALETTE
        .get(hash % AVATAR_PALETTE.len())
        .copied()
        .unwrap_or("#D9531E")
        .to_owned()
}

pub fn validate_public_url(raw: &str) -> Result<String, HubAuthError> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err(HubAuthError::InvalidArg(
            "publicUrl must be 1..=2048 chars".to_owned(),
        ));
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(HubAuthError::InvalidArg(
            "publicUrl cannot contain whitespace or control chars".to_owned(),
        ));
    }
    let Some(rest) = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
    else {
        return Err(HubAuthError::InvalidArg(
            "publicUrl must start with http:// or https://".to_owned(),
        ));
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return Err(HubAuthError::InvalidArg(
            "publicUrl has an invalid authority".to_owned(),
        ));
    }
    Ok(trimmed.to_owned())
}

fn percent_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(char::from(byte));
        } else {
            use std::fmt::Write;
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}

pub fn format_join_code(
    base_url: Option<&str>,
    invite_token: &str,
    server_fingerprint: Option<&str>,
) -> String {
    let mut parts = Vec::new();
    if let Some(url) = base_url.filter(|u| !u.is_empty()) {
        parts.push(format!("url={}", percent_encode_component(url)));
    }
    parts.push(format!("token={}", percent_encode_component(invite_token)));
    if let Some(fp) = server_fingerprint.filter(|f| !f.is_empty()) {
        parts.push(format!("fp={}", percent_encode_component(fp)));
    }
    format!("harpia-hub://join?{}", parts.join("&"))
}

pub struct InvitePreview {
    pub hub_name: String,
    pub public_url: Option<String>,
    pub label: Option<String>,
    pub role: HubUserRole,
    pub expires_at_ms: u64,
    pub join_code: String,
    pub server_fingerprint: String,
}

const TOKEN_CACHE_TTL_MS: u64 = 30_000;
const TOKEN_CACHE_MAX_ENTRIES: usize = 512;

#[derive(Clone)]
struct CachedTokenEntry {
    user: HubUserRecord,
    expires_at_ms: u64,
    cached_at_ms: u64,
}

#[derive(Clone)]
struct CachedServerMeta {
    hub_id: String,
    name: String,
    public_url: Option<String>,
    needs_setup: bool,
}

/// Fail-closed SQLite WAL authentication, user management, and invite store for Harpia Hub Server.
pub struct HubAuthStore {
    conn: Mutex<Connection>,
    login_failures: Mutex<HashMap<String, Vec<u64>>>,
    server_fingerprint: RwLock<String>,
    token_cache: RwLock<HashMap<String, CachedTokenEntry>>,
    meta_cache: RwLock<Option<CachedServerMeta>>,
}

impl HubAuthStore {
    pub fn open(
        data_dir: &Path,
        default_name: &str,
        initial_public_url: Option<&str>,
    ) -> Result<Self, HubAuthError> {
        fs::create_dir_all(data_dir)?;
        let db_path = data_dir.join("hub.db");
        let mut conn = Connection::open(&db_path)?;
        conn.pragma_update(None, "busy_timeout", 5000)?;
        conn.pragma_update(None, "foreign_keys", "ON")?;

        let check: String = conn.pragma_query_value(None, "quick_check", |r| r.get(0))?;
        if !check.eq_ignore_ascii_case("ok") {
            return Err(HubAuthError::CorruptDatabase(check));
        }
        let version: i32 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
        if version > HUB_SCHEMA_VERSION {
            return Err(HubAuthError::FutureSchemaVersion(version));
        }

        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "temp_store", "MEMORY")?;
        conn.pragma_update(None, "cache_size", -16_000)?;
        conn.pragma_update(None, "mmap_size", 67_108_864_i64)?;
        conn.pragma_update(None, "journal_size_limit", 67_108_864_i64)?;

        let validated_url = match initial_public_url.map(str::trim).filter(|s| !s.is_empty()) {
            Some(u) => Some(validate_public_url(u)?),
            None => None,
        };

        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        init_schema(&tx)?;
        ensure_pq_columns(&tx)?;
        ensure_invite_hash_columns(&tx)?;
        ensure_hub_meta(&tx, default_name, validated_url.as_deref())?;
        if version < HUB_SCHEMA_VERSION {
            tx.pragma_update(None, "user_version", HUB_SCHEMA_VERSION)?;
        }
        tx.commit()?;

        Ok(Self {
            conn: Mutex::new(conn),
            login_failures: Mutex::new(HashMap::new()),
            server_fingerprint: RwLock::new(String::new()),
            token_cache: RwLock::new(HashMap::new()),
            meta_cache: RwLock::new(None),
        })
    }

    fn invalidate_meta_cache(&self) {
        if let Ok(mut guard) = self.meta_cache.write() {
            *guard = None;
        }
    }

    fn invalidate_user_tokens(&self, user_id: &str) {
        if let Ok(mut guard) = self.token_cache.write() {
            guard.retain(|_, entry| entry.user.id != user_id);
        }
    }

    fn invalidate_token_hash(&self, token_hash: &str) {
        if let Ok(mut guard) = self.token_cache.write() {
            guard.remove(token_hash);
        }
    }

    pub fn set_server_fingerprint(&self, fingerprint: impl Into<String>) {
        if let Ok(mut guard) = self.server_fingerprint.write() {
            *guard = fingerprint.into();
        }
    }

    pub fn server_fingerprint(&self) -> String {
        self.server_fingerprint
            .read()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub fn server_info(&self, online_count: u32) -> Result<HubServerInfo, HubAuthError> {
        let fp = self.server_fingerprint();
        if let Ok(guard) = self.meta_cache.read()
            && let Some(ref meta) = *guard
        {
            return Ok(HubServerInfo {
                hub_id: meta.hub_id.clone(),
                name: meta.name.clone(),
                version: env!("CARGO_PKG_VERSION").to_owned(),
                protocol_version: PROTOCOL_VERSION,
                public_url: meta.public_url.clone(),
                needs_setup: meta.needs_setup,
                capabilities: vec![
                    "collab".to_owned(),
                    "pq-hybrid-mlkem1024-mldsa87".to_owned(),
                    "argon2id".to_owned(),
                ],
                online_count,
                pq_suite: PQ_SUITE_ID.to_owned(),
                server_fingerprint: fp,
                pq_active_channels: 0,
            });
        }
        let conn = self.conn.lock().map_err(|_| HubAuthError::LockPoisoned)?;
        let info = load_server_info_conn(&conn, online_count, &fp)?;
        if let Ok(mut guard) = self.meta_cache.write() {
            *guard = Some(CachedServerMeta {
                hub_id: info.hub_id.clone(),
                name: info.name.clone(),
                public_url: info.public_url.clone(),
                needs_setup: info.needs_setup,
            });
        }
        Ok(info)
    }

    pub fn set_hub_name(&self, name: &str) -> Result<HubServerInfo, HubAuthError> {
        let trimmed = name.trim();
        if trimmed.is_empty() || trimmed.len() > 120 {
            return Err(HubAuthError::InvalidArg(
                "hub name must be 1..=120 chars".to_owned(),
            ));
        }
        let mut conn = self.conn.lock().map_err(|_| HubAuthError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("UPDATE hub_meta SET name = ?1", params![trimmed])?;
        let info = load_server_info_conn(&tx, 0, &self.server_fingerprint())?;
        tx.commit()?;
        self.invalidate_meta_cache();
        Ok(info)
    }

    pub fn set_public_url(
        &self,
        public_url: Option<&str>,
        online_count: u32,
    ) -> Result<HubServerInfo, HubAuthError> {
        let normalized = match public_url.map(str::trim).filter(|s| !s.is_empty()) {
            Some(u) => Some(validate_public_url(u)?),
            None => None,
        };
        let mut conn = self.conn.lock().map_err(|_| HubAuthError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("UPDATE hub_meta SET public_url = ?1", params![normalized])?;
        let info = load_server_info_conn(&tx, online_count, &self.server_fingerprint())?;
        tx.commit()?;
        self.invalidate_meta_cache();
        Ok(info)
    }

    /// Registers or rotates a user's validated hybrid `Ed25519 + ML-DSA-87` public identity key.
    pub fn register_user_pq_identity(
        &self,
        user_id: &str,
        public_key: &HybridIdentityPublicKey,
    ) -> Result<String, HubAuthError> {
        public_key
            .validate()
            .map_err(|e| HubAuthError::InvalidArg(format!("invalid PQ identity key: {e}")))?;
        let json = serde_json::to_string(public_key)
            .map_err(|e| HubAuthError::InvalidArg(format!("serialize PQ identity key: {e}")))?;
        let now = now_ms();
        let mut conn = self.conn.lock().map_err(|_| HubAuthError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute(
            "UPDATE hub_users
             SET pq_public_key_json = ?1, pq_identity_fingerprint = ?2, updated_at_ms = ?3
             WHERE id = ?4",
            params![json, public_key.fingerprint, u64_to_i64(now), user_id],
        )?;
        tx.commit()?;
        if changed == 0 {
            return Err(HubAuthError::NotFound(format!(
                "user '{user_id}' not found"
            )));
        }
        self.invalidate_user_tokens(user_id);
        Ok(public_key.fingerprint.clone())
    }

    pub fn get_user_pq_public_key(
        &self,
        user_id: &str,
    ) -> Result<Option<HybridIdentityPublicKey>, HubAuthError> {
        let conn = self.conn.lock().map_err(|_| HubAuthError::LockPoisoned)?;
        let raw: Option<String> = conn
            .query_row(
                "SELECT pq_public_key_json FROM hub_users WHERE id = ?1",
                params![user_id],
                |r| r.get(0),
            )
            .optional()?
            .flatten();
        match raw {
            Some(json) if !json.trim().is_empty() => serde_json::from_str(&json)
                .map(Some)
                .map_err(|e| HubAuthError::CorruptDatabase(format!("invalid stored PQ key: {e}"))),
            _ => Ok(None),
        }
    }

    pub fn bootstrap_owner(
        &self,
        params: HubBootstrapParams,
    ) -> Result<HubAuthResult, HubAuthError> {
        let name = params.name.trim().to_owned();
        if name.is_empty() || name.len() > 100 {
            return Err(HubAuthError::InvalidArg(
                "owner name must be 1..=100 chars".to_owned(),
            ));
        }
        let handle = normalize_handle(&params.handle);
        let email = params
            .email
            .map(|e| e.trim().to_ascii_lowercase())
            .filter(|e| !e.is_empty());
        let password_hash = hash_password(&params.password)?;
        let now = now_ms();

        let mut conn = self.conn.lock().map_err(|_| HubAuthError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing_count: i64 =
            tx.query_row("SELECT COUNT(*) FROM hub_users", [], |r| r.get(0))?;
        if existing_count > 0 {
            return Err(HubAuthError::Conflict(
                "hub is already initialized; sign in with your account".to_owned(),
            ));
        }

        if let Some(hub_name) = params
            .hub_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            tx.execute("UPDATE hub_meta SET name = ?1", params![hub_name])?;
        }

        let id = Uuid::new_v4().to_string();
        let avatar_color = "#D9531E".to_owned();
        tx.execute(
            "INSERT INTO hub_users (id, name, handle, email, role, avatar_color, password_hash, active, created_at_ms, updated_at_ms, last_seen_ms)
             VALUES (?1, ?2, ?3, ?4, 'owner', ?5, ?6, 1, ?7, ?8, ?9)",
            params![
                id,
                name,
                handle,
                email,
                avatar_color,
                password_hash,
                u64_to_i64(now),
                u64_to_i64(now),
                u64_to_i64(now)
            ],
        )?;

        let (token, expires_at_ms) = mint_session_tx(
            &tx,
            &id,
            params.device_name.as_deref().unwrap_or("Harpia Desktop"),
            now,
        )?;
        let server = load_server_info_conn(&tx, 1, &self.server_fingerprint())?;
        tx.commit()?;
        self.invalidate_meta_cache();

        Ok(HubAuthResult {
            token,
            user: HubUserRecord {
                id,
                name,
                handle,
                email,
                role: HubUserRole::Owner,
                avatar_color,
                active: true,
                online: true,
                pq_identity_fingerprint: None,
                created_at_ms: now,
                updated_at_ms: now,
                last_seen_ms: Some(now),
            },
            server,
            expires_at_ms,
        })
    }

    /// Idempotent helper for 1-click "Host on this PC" inside Harpia Desktop:
    /// bootstraps the owner if the hub is fresh, or mints a fresh local-host session for the primary owner.
    pub fn ensure_local_owner_session(
        &self,
        hub_name: Option<&str>,
        owner_name: &str,
        owner_handle: &str,
        owner_password: Option<&str>,
    ) -> Result<HubAuthResult, HubAuthError> {
        let has_existing_owner = {
            let conn = self.conn.lock().map_err(|_| HubAuthError::LockPoisoned)?;
            conn.query_row(
                "SELECT 1 FROM hub_users WHERE role = 'owner' AND active = 1 LIMIT 1",
                [],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .is_some()
        };

        // Run Argon2id outside the SQLite write transaction when bootstrapping a fresh owner.
        let precomputed_hash = if has_existing_owner {
            None
        } else {
            let pw = owner_password
                .filter(|p| p.len() >= 6)
                .map(str::to_owned)
                .unwrap_or_else(|| random_token("pw_"));
            Some(hash_password(&pw)?)
        };

        let mut conn = self.conn.lock().map_err(|_| HubAuthError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = now_ms();

        if let Some(hname) = hub_name.map(str::trim).filter(|s| !s.is_empty()) {
            tx.execute("UPDATE hub_meta SET name = ?1", params![hname])?;
        }

        let existing_owner = tx
            .query_row(
                "SELECT id, name, handle, email, role, avatar_color, active, created_at_ms, updated_at_ms, last_seen_ms, pq_identity_fingerprint
                 FROM hub_users
                 WHERE role = 'owner' AND active = 1
                 ORDER BY created_at_ms ASC
                 LIMIT 1",
                [],
                |r| map_user_row(r, true),
            )
            .optional()?;

        let user = if let Some(owner) = existing_owner {
            owner
        } else {
            let name = owner_name.trim();
            let final_name = if name.is_empty() { "Owner" } else { name }.to_owned();
            let handle = normalize_handle(owner_handle);
            let password_hash = match precomputed_hash {
                Some(h) => h,
                None => {
                    let pw = owner_password
                        .filter(|p| p.len() >= 6)
                        .map(str::to_owned)
                        .unwrap_or_else(|| random_token("pw_"));
                    hash_password(&pw)?
                }
            };
            let id = Uuid::new_v4().to_string();
            let avatar_color = "#D9531E".to_owned();
            tx.execute(
                "INSERT INTO hub_users (id, name, handle, email, role, avatar_color, password_hash, active, created_at_ms, updated_at_ms, last_seen_ms)
                 VALUES (?1, ?2, ?3, NULL, 'owner', ?4, ?5, 1, ?6, ?7, ?8)",
                params![
                    id,
                    final_name,
                    handle,
                    avatar_color,
                    password_hash,
                    u64_to_i64(now),
                    u64_to_i64(now),
                    u64_to_i64(now)
                ],
            )?;
            HubUserRecord {
                id,
                name: final_name,
                handle,
                email: None,
                role: HubUserRole::Owner,
                avatar_color,
                active: true,
                online: true,
                pq_identity_fingerprint: None,
                created_at_ms: now,
                updated_at_ms: now,
                last_seen_ms: Some(now),
            }
        };

        let (token, expires_at_ms) =
            mint_session_tx(&tx, &user.id, "Harpia Desktop (Local Host)", now)?;
        let server = load_server_info_conn(&tx, 1, &self.server_fingerprint())?;
        tx.commit()?;
        self.invalidate_meta_cache();

        Ok(HubAuthResult {
            token,
            user,
            server,
            expires_at_ms,
        })
    }

    pub fn login(
        &self,
        params: HubLoginParams,
        online_count: u32,
    ) -> Result<HubAuthResult, HubAuthError> {
        let key = params
            .identifier
            .trim()
            .trim_start_matches('@')
            .to_ascii_lowercase();
        if key.is_empty() || params.password.is_empty() {
            return Err(HubAuthError::Unauthorized(
                "invalid handle/email or password".to_owned(),
            ));
        }
        let now = now_ms();
        self.check_login_rate_limit(&key, now)?;

        // Read user record without holding a write transaction so Argon2id runs unlocked.
        let found = {
            let conn = self.conn.lock().map_err(|_| HubAuthError::LockPoisoned)?;
            conn.query_row(
                "SELECT id, name, handle, email, role, avatar_color, password_hash, active, created_at_ms, updated_at_ms, last_seen_ms, pq_identity_fingerprint
                 FROM hub_users
                 WHERE lower(handle) = ?1 OR lower(email) = ?1
                 LIMIT 1",
                params![key],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, String>(5)?,
                        r.get::<_, String>(6)?,
                        r.get::<_, i64>(7)? != 0,
                        i64_to_u64(r.get::<_, i64>(8)?),
                        i64_to_u64(r.get::<_, i64>(9)?),
                        r.get::<_, Option<i64>>(10)?.map(i64_to_u64),
                        r.get::<_, Option<String>>(11)?,
                    ))
                },
            )
            .optional()?
        };

        let Some((
            id,
            name,
            handle,
            email,
            role_str,
            avatar_color,
            password_hash,
            active,
            created_at_ms,
            updated_at_ms,
            _,
            pq_identity_fingerprint,
        )) = found
        else {
            self.record_login_failure(&key, now);
            return Err(HubAuthError::Unauthorized(
                "invalid handle/email or password".to_owned(),
            ));
        };

        if !active {
            return Err(HubAuthError::Forbidden(
                "this account has been disabled by a hub administrator".to_owned(),
            ));
        }

        // Run CPU/memory-heavy Argon2id verification outside the SQLite lock and transaction.
        let (valid_pw, needs_rehash) =
            verify_password_with_upgrade(&params.password, &password_hash);
        if !valid_pw {
            self.record_login_failure(&key, now);
            return Err(HubAuthError::Unauthorized(
                "invalid handle/email or password".to_owned(),
            ));
        }

        let upgraded_hash = if needs_rehash {
            hash_password(&params.password).ok()
        } else {
            None
        };

        self.clear_login_failures(&key);
        let mut conn = self.conn.lock().map_err(|_| HubAuthError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        // Re-check account active status inside the write tx to prevent TOCTOU races.
        let still_active: Option<i64> = tx
            .query_row(
                "SELECT active FROM hub_users WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .optional()?;
        if still_active != Some(1) {
            return Err(HubAuthError::Forbidden(
                "this account has been disabled by a hub administrator".to_owned(),
            ));
        }
        if let Some(ref upgraded) = upgraded_hash {
            let _ = tx.execute(
                "UPDATE hub_users SET password_hash = ?1, last_seen_ms = ?2 WHERE id = ?3",
                params![upgraded, u64_to_i64(now), id],
            );
        } else {
            tx.execute(
                "UPDATE hub_users SET last_seen_ms = ?1 WHERE id = ?2",
                params![u64_to_i64(now), id],
            )?;
        }
        let (token, expires_at_ms) = mint_session_tx(
            &tx,
            &id,
            params.device_name.as_deref().unwrap_or("Harpia Client"),
            now,
        )?;
        let server = load_server_info_conn(&tx, online_count, &self.server_fingerprint())?;
        tx.commit()?;

        Ok(HubAuthResult {
            token,
            user: HubUserRecord {
                id,
                name,
                handle,
                email,
                role: str_to_role(&role_str),
                avatar_color,
                active,
                online: true,
                pq_identity_fingerprint,
                created_at_ms,
                updated_at_ms,
                last_seen_ms: Some(now),
            },
            server,
            expires_at_ms,
        })
    }

    pub fn verify_token(
        &self,
        raw_token: &str,
        online_ids: &HashSet<String>,
    ) -> Result<HubUserRecord, HubAuthError> {
        self.verify_token_fast(raw_token, |uid| online_ids.contains(uid))
    }

    pub fn verify_token_fast<F>(
        &self,
        raw_token: &str,
        is_online: F,
    ) -> Result<HubUserRecord, HubAuthError>
    where
        F: FnOnce(&str) -> bool,
    {
        let trimmed = raw_token.trim();
        if trimmed.len() < 16 {
            return Err(HubAuthError::Unauthorized(
                "missing or malformed token".to_owned(),
            ));
        }
        let token_hash = sha256_hex(trimmed.as_bytes());
        let now = now_ms();

        if let Ok(cache) = self.token_cache.read()
            && let Some(entry) = cache.get(&token_hash)
            && now.saturating_sub(entry.cached_at_ms) < TOKEN_CACHE_TTL_MS
            && entry.expires_at_ms > now
        {
            let mut user = entry.user.clone();
            user.online = is_online(&user.id);
            return Ok(user);
        }

        let conn = self.conn.lock().map_err(|_| HubAuthError::LockPoisoned)?;
        let mut stmt = conn.prepare_cached(
            "SELECT u.id, u.name, u.handle, u.email, u.role, u.avatar_color, u.active,
                    u.created_at_ms, u.updated_at_ms, u.last_seen_ms, s.expires_at_ms, s.revoked_at_ms, u.pq_identity_fingerprint
             FROM hub_sessions s
             INNER JOIN hub_users u ON u.id = s.user_id
             WHERE s.token_hash = ?1",
        )?;
        let found = stmt
            .query_row(params![token_hash], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, i64>(6)? != 0,
                    i64_to_u64(r.get::<_, i64>(7)?),
                    i64_to_u64(r.get::<_, i64>(8)?),
                    r.get::<_, Option<i64>>(9)?.map(i64_to_u64),
                    i64_to_u64(r.get::<_, i64>(10)?),
                    r.get::<_, Option<i64>>(11)?,
                    r.get::<_, Option<String>>(12)?,
                ))
            })
            .optional()?;

        let Some((
            id,
            name,
            handle,
            email,
            role_str,
            avatar_color,
            active,
            created_at_ms,
            updated_at_ms,
            last_seen_ms,
            expires_at_ms,
            revoked_at_ms,
            pq_identity_fingerprint,
        )) = found
        else {
            return Err(HubAuthError::Unauthorized(
                "invalid session token".to_owned(),
            ));
        };
        if revoked_at_ms.is_some() || expires_at_ms <= now {
            return Err(HubAuthError::Unauthorized(
                "session expired or revoked".to_owned(),
            ));
        }
        if !active {
            return Err(HubAuthError::Forbidden("account disabled".to_owned()));
        }
        let online = is_online(&id);
        let user = HubUserRecord {
            id,
            name,
            handle,
            email,
            role: str_to_role(&role_str),
            avatar_color,
            active,
            online,
            pq_identity_fingerprint,
            created_at_ms,
            updated_at_ms,
            last_seen_ms,
        };
        if let Ok(mut cache) = self.token_cache.write() {
            if cache.len() >= TOKEN_CACHE_MAX_ENTRIES {
                cache.retain(|_, e| now.saturating_sub(e.cached_at_ms) < TOKEN_CACHE_TTL_MS);
            }
            cache.insert(
                token_hash,
                CachedTokenEntry {
                    user: user.clone(),
                    expires_at_ms,
                    cached_at_ms: now,
                },
            );
        }
        Ok(user)
    }

    pub fn logout(&self, raw_token: &str) -> Result<bool, HubAuthError> {
        let token_hash = sha256_hex(raw_token.trim().as_bytes());
        let now = now_ms();
        let mut conn = self.conn.lock().map_err(|_| HubAuthError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute(
            "UPDATE hub_sessions SET revoked_at_ms = ?1 WHERE token_hash = ?2 AND revoked_at_ms IS NULL",
            params![u64_to_i64(now), token_hash],
        )?;
        tx.commit()?;
        self.invalidate_token_hash(&token_hash);
        Ok(changed > 0)
    }

    pub fn touch_last_seen(&self, user_id: &str) {
        if let Ok(conn) = self.conn.lock() {
            let _ = conn.execute(
                "UPDATE hub_users SET last_seen_ms = ?1 WHERE id = ?2",
                params![u64_to_i64(now_ms()), user_id],
            );
        }
    }

    // -------------------------------------------------------------------------
    // User Management
    // -------------------------------------------------------------------------

    pub fn list_users(
        &self,
        online_ids: &HashSet<String>,
    ) -> Result<Vec<HubUserRecord>, HubAuthError> {
        let conn = self.conn.lock().map_err(|_| HubAuthError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT id, name, handle, email, role, avatar_color, active, created_at_ms, updated_at_ms, last_seen_ms, pq_identity_fingerprint
             FROM hub_users
             ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, name COLLATE NOCASE ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            let id: String = r.get(0)?;
            let is_online = online_ids.contains(&id);
            map_user_row(r, is_online)
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn create_user(
        &self,
        actor_role: HubUserRole,
        params: HubCreateUserParams,
    ) -> Result<HubUserRecord, HubAuthError> {
        if !matches!(actor_role, HubUserRole::Owner | HubUserRole::Admin) {
            return Err(HubAuthError::Forbidden(
                "hub administrator role required".to_owned(),
            ));
        }
        let name = params.name.trim().to_owned();
        if name.is_empty() || name.len() > 100 {
            return Err(HubAuthError::InvalidArg(
                "user name must be 1..=100 chars".to_owned(),
            ));
        }
        let base_handle = normalize_handle(params.handle.as_deref().unwrap_or(&name));
        let email = params
            .email
            .map(|e| e.trim().to_ascii_lowercase())
            .filter(|e| !e.is_empty());
        let role = params.role.unwrap_or(HubUserRole::Member);
        if role == HubUserRole::Owner && actor_role != HubUserRole::Owner {
            return Err(HubAuthError::Forbidden(
                "only a hub owner can create an owner account".to_owned(),
            ));
        }
        let password_hash = hash_password(&params.password)?;
        let now = now_ms();

        let mut conn = self.conn.lock().map_err(|_| HubAuthError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let handle = dedupe_handle_tx(&tx, &base_handle)?;
        let id = Uuid::new_v4().to_string();
        let avatar_color = pick_avatar_color(&handle);
        tx.execute(
            "INSERT INTO hub_users (id, name, handle, email, role, avatar_color, password_hash, active, created_at_ms, updated_at_ms, last_seen_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8, ?9, NULL)",
            params![
                id,
                name,
                handle,
                email,
                role_to_str(role),
                avatar_color,
                password_hash,
                u64_to_i64(now),
                u64_to_i64(now)
            ],
        )?;
        tx.commit()?;
        self.invalidate_meta_cache();

        Ok(HubUserRecord {
            id,
            name,
            handle,
            email,
            role,
            avatar_color,
            active: true,
            online: false,
            pq_identity_fingerprint: None,
            created_at_ms: now,
            updated_at_ms: now,
            last_seen_ms: None,
        })
    }

    pub fn update_user(
        &self,
        actor_role: HubUserRole,
        params: HubUpdateUserParams,
        online_ids: &HashSet<String>,
    ) -> Result<HubUserRecord, HubAuthError> {
        if !matches!(actor_role, HubUserRole::Owner | HubUserRole::Admin) {
            return Err(HubAuthError::Forbidden(
                "hub administrator role required".to_owned(),
            ));
        }
        if params.role == Some(HubUserRole::Owner) && actor_role != HubUserRole::Owner {
            return Err(HubAuthError::Forbidden(
                "only a hub owner can assign the owner role".to_owned(),
            ));
        }

        // Pre-check target role before running Argon2id so unauthorized resets fail fast.
        {
            let conn = self.conn.lock().map_err(|_| HubAuthError::LockPoisoned)?;
            let target_role: Option<String> = conn
                .query_row(
                    "SELECT role FROM hub_users WHERE id = ?1",
                    params![params.id],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(role_str) = target_role else {
                return Err(HubAuthError::NotFound(format!(
                    "user '{}' not found",
                    params.id
                )));
            };
            if str_to_role(&role_str) == HubUserRole::Owner && actor_role != HubUserRole::Owner {
                return Err(HubAuthError::Forbidden(
                    "only a hub owner can modify an owner account".to_owned(),
                ));
            }
        }

        // Hash any replacement password outside the SQLite write transaction.
        let new_password_hash = match params.new_password.as_deref() {
            Some(new_pw) => Some(hash_password(new_pw)?),
            None => None,
        };

        let now = now_ms();
        let mut conn = self.conn.lock().map_err(|_| HubAuthError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let existing = tx
            .query_row(
                "SELECT id, name, handle, email, role, avatar_color, active, created_at_ms, updated_at_ms, last_seen_ms, pq_identity_fingerprint
                 FROM hub_users WHERE id = ?1",
                params![params.id],
                |r| map_user_row(r, online_ids.contains(&params.id)),
            )
            .optional()?;
        let Some(mut user) = existing else {
            return Err(HubAuthError::NotFound(format!(
                "user '{}' not found",
                params.id
            )));
        };

        // Re-verify inside the write transaction to eliminate TOCTOU privilege escalation.
        if user.role == HubUserRole::Owner && actor_role != HubUserRole::Owner {
            return Err(HubAuthError::Forbidden(
                "only a hub owner can modify an owner account".to_owned(),
            ));
        }

        let next_role = params.role.unwrap_or(user.role);
        let next_active = params.active.unwrap_or(user.active);

        if next_role == HubUserRole::Owner && actor_role != HubUserRole::Owner {
            return Err(HubAuthError::Forbidden(
                "only a hub owner can assign the owner role".to_owned(),
            ));
        }

        // Guard: never remove/disable the last active owner.
        if user.role == HubUserRole::Owner && (next_role != HubUserRole::Owner || !next_active) {
            let other_owners: i64 = tx.query_row(
                "SELECT COUNT(*) FROM hub_users WHERE role = 'owner' AND active = 1 AND id != ?1",
                params![user.id],
                |r| r.get(0),
            )?;
            if other_owners == 0 {
                return Err(HubAuthError::Conflict(
                    "cannot demote or disable the last active hub owner".to_owned(),
                ));
            }
        }

        if let Some(name) = params.name {
            let trimmed = name.trim().to_owned();
            if trimmed.is_empty() || trimmed.len() > 100 {
                return Err(HubAuthError::InvalidArg(
                    "user name must be 1..=100 chars".to_owned(),
                ));
            }
            user.name = trimmed;
        }
        if let Some(email) = params.email {
            let trimmed = email.trim().to_ascii_lowercase();
            user.email = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            };
        }
        user.role = next_role;
        user.active = next_active;
        user.updated_at_ms = now;

        tx.execute(
            "UPDATE hub_users SET name = ?1, email = ?2, role = ?3, active = ?4, updated_at_ms = ?5 WHERE id = ?6",
            params![
                user.name,
                user.email,
                role_to_str(user.role),
                i64::from(user.active),
                u64_to_i64(now),
                user.id
            ],
        )?;

        if let Some(ref hash) = new_password_hash {
            tx.execute(
                "UPDATE hub_users SET password_hash = ?1 WHERE id = ?2",
                params![hash, user.id],
            )?;
            // Revoke existing sessions on password reset
            tx.execute(
                "UPDATE hub_sessions SET revoked_at_ms = ?1 WHERE user_id = ?2 AND revoked_at_ms IS NULL",
                params![u64_to_i64(now), user.id],
            )?;
        }
        if !user.active {
            tx.execute(
                "UPDATE hub_sessions SET revoked_at_ms = ?1 WHERE user_id = ?2 AND revoked_at_ms IS NULL",
                params![u64_to_i64(now), user.id],
            )?;
        }
        tx.commit()?;
        self.invalidate_user_tokens(&user.id);
        Ok(user)
    }

    pub fn delete_user(
        &self,
        actor_role: HubUserRole,
        user_id: &str,
    ) -> Result<bool, HubAuthError> {
        if !matches!(actor_role, HubUserRole::Owner | HubUserRole::Admin) {
            return Err(HubAuthError::Forbidden(
                "hub administrator role required".to_owned(),
            ));
        }
        let mut conn = self.conn.lock().map_err(|_| HubAuthError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let role: Option<String> = tx
            .query_row(
                "SELECT role FROM hub_users WHERE id = ?1",
                params![user_id],
                |r| r.get(0),
            )
            .optional()?;
        if role.as_deref() == Some("owner") {
            if actor_role != HubUserRole::Owner {
                return Err(HubAuthError::Forbidden(
                    "only a hub owner can delete an owner account".to_owned(),
                ));
            }
            let other_owners: i64 = tx.query_row(
                "SELECT COUNT(*) FROM hub_users WHERE role = 'owner' AND active = 1 AND id != ?1",
                params![user_id],
                |r| r.get(0),
            )?;
            if other_owners == 0 {
                return Err(HubAuthError::Conflict(
                    "cannot delete the last active hub owner".to_owned(),
                ));
            }
        }
        let changed = tx.execute("DELETE FROM hub_users WHERE id = ?1", params![user_id])?;
        tx.commit()?;
        if changed > 0 {
            self.invalidate_user_tokens(user_id);
            self.invalidate_meta_cache();
        }
        Ok(changed > 0)
    }

    // -------------------------------------------------------------------------
    // Invites
    // -------------------------------------------------------------------------

    pub fn create_invite(
        &self,
        created_by_user_id: &str,
        params: HubCreateInviteParams,
        fallback_base_url: Option<&str>,
    ) -> Result<HubInviteRecord, HubAuthError> {
        let role = params.role.unwrap_or(HubUserRole::Member);
        if role == HubUserRole::Owner {
            return Err(HubAuthError::InvalidArg(
                "cannot mint owner invites; invite as admin or member".to_owned(),
            ));
        }
        let max_uses = params.max_uses.unwrap_or(1).clamp(1, 100);
        let ttl_hours = params
            .expires_in_hours
            .unwrap_or(DEFAULT_INVITE_TTL_HOURS)
            .clamp(1, 24 * 30);
        let label = params
            .label
            .map(|l| l.trim().to_owned())
            .filter(|l| !l.is_empty());

        let now = now_ms();
        let expires_at_ms = now.saturating_add(u64::from(ttl_hours) * 3_600_000);
        let id = Uuid::new_v4().to_string();
        let token = random_token("hi_");
        let token_hash = hash_invite_token(&token);
        let token_prefix = redact_invite_token(&token);

        let mut conn = self.conn.lock().map_err(|_| HubAuthError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let fp = self.server_fingerprint();
        let server = load_server_info_conn(&tx, 0, &fp)?;
        tx.execute(
            "INSERT INTO hub_invites (id, token, token_prefix, label, role, created_by_user_id, max_uses, uses_count, revoked, created_at_ms, expires_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, 0, ?8, ?9)",
            params![
                id,
                token_hash,
                token_prefix,
                label,
                role_to_str(role),
                created_by_user_id,
                i64::from(max_uses),
                u64_to_i64(now),
                u64_to_i64(expires_at_ms)
            ],
        )?;
        tx.commit()?;

        let effective_base = server.public_url.as_deref().or(fallback_base_url);
        let fp_opt = (!fp.is_empty()).then_some(fp.as_str());
        let join_url = effective_base.map(|base| match fp_opt {
            Some(f) => format!("{base}/hub/join/{token}?fp={}", percent_encode_component(f)),
            None => format!("{base}/hub/join/{token}"),
        });
        let join_code = format_join_code(effective_base, &token, fp_opt);

        Ok(HubInviteRecord {
            id,
            token,
            label,
            role,
            created_by_user_id: created_by_user_id.to_owned(),
            max_uses,
            uses_count: 0,
            revoked: false,
            join_url,
            join_code,
            created_at_ms: now,
            expires_at_ms,
        })
    }

    pub fn list_invites(
        &self,
        _fallback_base_url: Option<&str>,
    ) -> Result<Vec<HubInviteRecord>, HubAuthError> {
        let conn = self.conn.lock().map_err(|_| HubAuthError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT id, token_prefix, label, role, created_by_user_id, max_uses, uses_count, revoked, created_at_ms, expires_at_ms
             FROM hub_invites
             ORDER BY created_at_ms DESC
             LIMIT 100",
        )?;
        let rows = stmt.query_map([], |r| {
            let redacted_token: String = r
                .get::<_, Option<String>>(1)?
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "hi_redacted".to_owned());
            Ok(HubInviteRecord {
                id: r.get(0)?,
                token: redacted_token,
                label: r.get(2)?,
                role: str_to_role(&r.get::<_, String>(3)?),
                created_by_user_id: r.get(4)?,
                max_uses: u32::try_from(r.get::<_, i64>(5)?).unwrap_or(1),
                uses_count: u32::try_from(r.get::<_, i64>(6)?).unwrap_or(0),
                revoked: r.get::<_, i64>(7)? != 0,
                join_url: None,
                join_code: String::new(),
                created_at_ms: i64_to_u64(r.get(8)?),
                expires_at_ms: i64_to_u64(r.get(9)?),
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn revoke_invite(&self, invite_id: &str) -> Result<bool, HubAuthError> {
        let mut conn = self.conn.lock().map_err(|_| HubAuthError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute(
            "UPDATE hub_invites SET revoked = 1 WHERE id = ?1",
            params![invite_id],
        )?;
        tx.commit()?;
        Ok(changed > 0)
    }

    pub fn get_invite_preview(
        &self,
        invite_token: &str,
        fallback_base_url: Option<&str>,
    ) -> Result<Option<InvitePreview>, HubAuthError> {
        let token = invite_token.trim();
        if token.is_empty() {
            return Ok(None);
        }
        let token_hash = hash_invite_token(token);
        let now = now_ms();
        let conn = self.conn.lock().map_err(|_| HubAuthError::LockPoisoned)?;
        let fp = self.server_fingerprint();
        let fp_opt = (!fp.is_empty()).then_some(fp.as_str());
        let server = load_server_info_conn(&conn, 0, &fp)?;
        let row = conn
            .query_row(
                "SELECT token, label, role, max_uses, uses_count, revoked, expires_at_ms
                 FROM hub_invites WHERE token = ?1",
                params![token_hash],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)?,
                        r.get::<_, i64>(4)?,
                        r.get::<_, i64>(5)? != 0,
                        i64_to_u64(r.get::<_, i64>(6)?),
                    ))
                },
            )
            .optional()?;
        let Some((stored_hash, label, role_str, max_uses, uses_count, revoked, expires_at_ms)) =
            row
        else {
            return Ok(None);
        };
        if !constant_time_eq(stored_hash.as_bytes(), token_hash.as_bytes()) {
            return Ok(None);
        }
        if revoked || uses_count >= max_uses || expires_at_ms <= now {
            return Ok(None);
        }
        let join_code = format_join_code(
            server.public_url.as_deref().or(fallback_base_url),
            token,
            fp_opt,
        );
        Ok(Some(InvitePreview {
            hub_name: server.name,
            public_url: server.public_url,
            label,
            role: str_to_role(&role_str),
            expires_at_ms,
            join_code,
            server_fingerprint: fp,
        }))
    }

    pub fn accept_invite(
        &self,
        params: HubAcceptInviteParams,
        online_count: u32,
    ) -> Result<HubAuthResult, HubAuthError> {
        let token = params.invite_token.trim();
        if token.is_empty() {
            return Err(HubAuthError::NotFound("invalid invite token".to_owned()));
        }
        let token_hash = hash_invite_token(token);
        let name = params.name.trim().to_owned();
        if name.is_empty() || name.len() > 100 {
            return Err(HubAuthError::InvalidArg(
                "name must be 1..=100 chars".to_owned(),
            ));
        }
        let effective_password = if params.password.trim().is_empty() {
            random_token("pw_")
        } else {
            params.password.clone()
        };
        let password_hash = hash_password(&effective_password)?;
        let base_handle = normalize_handle(params.handle.as_deref().unwrap_or(&name));
        let email = params
            .email
            .map(|e| e.trim().to_ascii_lowercase())
            .filter(|e| !e.is_empty());
        let now = now_ms();

        let mut conn = self.conn.lock().map_err(|_| HubAuthError::LockPoisoned)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let invite = tx
            .query_row(
                "SELECT id, token, role, max_uses, uses_count, revoked, expires_at_ms
                 FROM hub_invites WHERE token = ?1",
                params![token_hash],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)?,
                        r.get::<_, i64>(4)?,
                        r.get::<_, i64>(5)? != 0,
                        i64_to_u64(r.get::<_, i64>(6)?),
                    ))
                },
            )
            .optional()?;

        let Some((invite_id, stored_hash, role_str, max_uses, uses_count, revoked, expires_at_ms)) =
            invite
        else {
            return Err(HubAuthError::NotFound("invalid invite token".to_owned()));
        };
        if !constant_time_eq(stored_hash.as_bytes(), token_hash.as_bytes()) {
            return Err(HubAuthError::NotFound("invalid invite token".to_owned()));
        }
        if revoked || uses_count >= max_uses || expires_at_ms <= now {
            return Err(HubAuthError::Conflict(
                "invite has expired, been revoked, or reached its use limit".to_owned(),
            ));
        }

        let handle = dedupe_handle_tx(&tx, &base_handle)?;
        let user_id = Uuid::new_v4().to_string();
        let avatar_color = pick_avatar_color(&handle);
        let role = str_to_role(&role_str);

        tx.execute(
            "INSERT INTO hub_users (id, name, handle, email, role, avatar_color, password_hash, active, created_at_ms, updated_at_ms, last_seen_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8, ?9, ?10)",
            params![
                user_id,
                name,
                handle,
                email,
                role_to_str(role),
                avatar_color,
                password_hash,
                u64_to_i64(now),
                u64_to_i64(now),
                u64_to_i64(now)
            ],
        )?;
        tx.execute(
            "UPDATE hub_invites SET uses_count = uses_count + 1 WHERE id = ?1",
            params![invite_id],
        )?;

        let (session_token, session_expires_at_ms) = mint_session_tx(
            &tx,
            &user_id,
            params.device_name.as_deref().unwrap_or("Harpia Desktop"),
            now,
        )?;
        let server = load_server_info_conn(&tx, online_count, &self.server_fingerprint())?;
        tx.commit()?;
        self.invalidate_meta_cache();

        Ok(HubAuthResult {
            token: session_token,
            user: HubUserRecord {
                id: user_id,
                name,
                handle,
                email,
                role,
                avatar_color,
                active: true,
                online: true,
                pq_identity_fingerprint: None,
                created_at_ms: now,
                updated_at_ms: now,
                last_seen_ms: Some(now),
            },
            server,
            expires_at_ms: session_expires_at_ms,
        })
    }

    fn check_login_rate_limit(&self, key: &str, now: u64) -> Result<(), HubAuthError> {
        let mut guard = self
            .login_failures
            .lock()
            .map_err(|_| HubAuthError::LockPoisoned)?;
        let cutoff = now.saturating_sub(LOGIN_WINDOW_MS);
        let Some(entries) = guard.get_mut(key) else {
            return Ok(());
        };
        entries.retain(|&ts| ts >= cutoff);
        let count = entries.len();
        if count == 0 {
            guard.remove(key);
            return Ok(());
        }
        if count >= MAX_LOGIN_FAILURES {
            return Err(HubAuthError::RateLimited);
        }
        Ok(())
    }

    fn record_login_failure(&self, key: &str, now: u64) {
        if let Ok(mut guard) = self.login_failures.lock() {
            let cutoff = now.saturating_sub(LOGIN_WINDOW_MS);
            if guard.len() >= MAX_LOGIN_FAILURE_KEYS && !guard.contains_key(key) {
                // Evict all keys with no failures inside the active window first.
                guard.retain(|_, v| {
                    v.retain(|&ts| ts >= cutoff);
                    !v.is_empty()
                });
                // If still at capacity, evict the least-recently-active key.
                if guard.len() >= MAX_LOGIN_FAILURE_KEYS
                    && let Some(oldest_key) = guard
                        .iter()
                        .min_by_key(|(_, v)| v.last().copied().unwrap_or(0))
                        .map(|(k, _)| k.clone())
                {
                    guard.remove(&oldest_key);
                }
            }
            let entries = guard.entry(key.to_owned()).or_default();
            entries.retain(|&ts| ts >= cutoff);
            if entries.len() < MAX_LOGIN_FAILURES {
                entries.push(now);
            } else if let Some(last) = entries.last_mut() {
                *last = now;
            }
        }
    }

    fn clear_login_failures(&self, key: &str) {
        if let Ok(mut guard) = self.login_failures.lock() {
            guard.remove(key);
        }
    }
}

fn init_schema(tx: &Transaction<'_>) -> Result<(), HubAuthError> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS hub_meta (
            hub_id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            public_url TEXT,
            created_at_ms INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS hub_users (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            handle TEXT NOT NULL UNIQUE,
            email TEXT,
            role TEXT NOT NULL DEFAULT 'member',
            avatar_color TEXT NOT NULL,
            password_hash TEXT NOT NULL,
            active INTEGER NOT NULL DEFAULT 1,
            created_at_ms INTEGER NOT NULL,
            updated_at_ms INTEGER NOT NULL,
            last_seen_ms INTEGER,
            pq_public_key_json TEXT,
            pq_identity_fingerprint TEXT
        );

        CREATE TABLE IF NOT EXISTS hub_sessions (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            token_hash TEXT NOT NULL UNIQUE,
            device_name TEXT NOT NULL,
            created_at_ms INTEGER NOT NULL,
            expires_at_ms INTEGER NOT NULL,
            revoked_at_ms INTEGER,
            FOREIGN KEY (user_id) REFERENCES hub_users(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_hub_sessions_user ON hub_sessions(user_id);

        CREATE TABLE IF NOT EXISTS hub_invites (
            id TEXT PRIMARY KEY,
            token TEXT NOT NULL UNIQUE,
            token_prefix TEXT,
            label TEXT,
            role TEXT NOT NULL DEFAULT 'member',
            created_by_user_id TEXT NOT NULL,
            max_uses INTEGER NOT NULL DEFAULT 1,
            uses_count INTEGER NOT NULL DEFAULT 0,
            revoked INTEGER NOT NULL DEFAULT 0,
            created_at_ms INTEGER NOT NULL,
            expires_at_ms INTEGER NOT NULL,
            FOREIGN KEY (created_by_user_id) REFERENCES hub_users(id) ON DELETE CASCADE
        );",
    )?;
    Ok(())
}

fn ensure_pq_columns(tx: &Transaction<'_>) -> Result<(), HubAuthError> {
    let mut stmt = tx.prepare("PRAGMA table_info(hub_users)")?;
    let cols: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(1))?
        .filter_map(Result::ok)
        .collect();
    drop(stmt);
    if !cols.iter().any(|c| c == "pq_public_key_json") {
        tx.execute(
            "ALTER TABLE hub_users ADD COLUMN pq_public_key_json TEXT",
            [],
        )?;
    }
    if !cols.iter().any(|c| c == "pq_identity_fingerprint") {
        tx.execute(
            "ALTER TABLE hub_users ADD COLUMN pq_identity_fingerprint TEXT",
            [],
        )?;
    }
    Ok(())
}

fn ensure_invite_hash_columns(tx: &Transaction<'_>) -> Result<(), HubAuthError> {
    let mut stmt = tx.prepare("PRAGMA table_info(hub_invites)")?;
    let cols: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(1))?
        .filter_map(Result::ok)
        .collect();
    drop(stmt);
    if !cols.iter().any(|c| c == "token_prefix") {
        tx.execute("ALTER TABLE hub_invites ADD COLUMN token_prefix TEXT", [])?;
    }
    // Migrate any legacy plaintext invite tokens (not starting with "sha384:") to SHA-384 hashes.
    let mut legacy_stmt =
        tx.prepare("SELECT id, token FROM hub_invites WHERE token NOT LIKE 'sha384:%'")?;
    let legacy_rows: Vec<(String, String)> = legacy_stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
        .filter_map(Result::ok)
        .collect();
    drop(legacy_stmt);
    for (id, raw) in legacy_rows {
        let hashed = hash_invite_token(&raw);
        let prefix = redact_invite_token(&raw);
        tx.execute(
            "UPDATE hub_invites SET token = ?1, token_prefix = ?2 WHERE id = ?3",
            params![hashed, prefix, id],
        )?;
    }
    Ok(())
}

fn ensure_hub_meta(
    tx: &Transaction<'_>,
    default_name: &str,
    initial_public_url: Option<&str>,
) -> Result<(), HubAuthError> {
    let exists: Option<String> = tx
        .query_row("SELECT hub_id FROM hub_meta LIMIT 1", [], |r| r.get(0))
        .optional()?;
    if exists.is_none() {
        let name = if default_name.trim().is_empty() {
            "Harpia Hub"
        } else {
            default_name.trim()
        };
        tx.execute(
            "INSERT INTO hub_meta (hub_id, name, public_url, created_at_ms) VALUES (?1, ?2, ?3, ?4)",
            params![
                Uuid::new_v4().to_string(),
                name,
                initial_public_url,
                u64_to_i64(now_ms())
            ],
        )?;
    } else if let Some(url) = initial_public_url {
        tx.execute("UPDATE hub_meta SET public_url = ?1", params![url])?;
    }
    Ok(())
}

fn load_server_info_conn(
    conn: &Connection,
    online_count: u32,
    server_fingerprint: &str,
) -> Result<HubServerInfo, HubAuthError> {
    let (hub_id, name, public_url): (String, String, Option<String>) = conn.query_row(
        "SELECT hub_id, name, public_url FROM hub_meta LIMIT 1",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let user_count: i64 = conn.query_row("SELECT COUNT(*) FROM hub_users", [], |r| r.get(0))?;
    Ok(HubServerInfo {
        hub_id,
        name,
        version: env!("CARGO_PKG_VERSION").to_owned(),
        protocol_version: PROTOCOL_VERSION,
        public_url,
        needs_setup: user_count == 0,
        capabilities: vec![
            "collab".to_owned(),
            "pq-hybrid-mlkem1024-mldsa87".to_owned(),
            "argon2id".to_owned(),
        ],
        online_count,
        pq_suite: PQ_SUITE_ID.to_owned(),
        server_fingerprint: server_fingerprint.to_owned(),
        pq_active_channels: 0,
    })
}

fn map_user_row(r: &rusqlite::Row<'_>, online: bool) -> rusqlite::Result<HubUserRecord> {
    Ok(HubUserRecord {
        id: r.get(0)?,
        name: r.get(1)?,
        handle: r.get(2)?,
        email: r.get(3)?,
        role: str_to_role(&r.get::<_, String>(4)?),
        avatar_color: r.get(5)?,
        active: r.get::<_, i64>(6)? != 0,
        online,
        pq_identity_fingerprint: r.get(10)?,
        created_at_ms: i64_to_u64(r.get(7)?),
        updated_at_ms: i64_to_u64(r.get(8)?),
        last_seen_ms: r.get::<_, Option<i64>>(9)?.map(i64_to_u64),
    })
}

fn dedupe_handle_tx(tx: &Transaction<'_>, base: &str) -> Result<String, HubAuthError> {
    let mut candidate = base.to_owned();
    let mut suffix = 2u32;
    while tx
        .query_row(
            "SELECT 1 FROM hub_users WHERE handle = ?1",
            params![candidate],
            |r| r.get::<_, i64>(0),
        )
        .optional()?
        .is_some()
    {
        candidate = format!("{base}-{suffix}");
        suffix = suffix.saturating_add(1);
    }
    Ok(candidate)
}

fn mint_session_tx(
    tx: &Transaction<'_>,
    user_id: &str,
    device_name: &str,
    now: u64,
) -> Result<(String, u64), HubAuthError> {
    let raw_token = random_token("hk_");
    let token_hash = sha256_hex(raw_token.as_bytes());
    let expires_at_ms = now.saturating_add(SESSION_TTL_MS);
    tx.execute(
        "INSERT INTO hub_sessions (id, user_id, token_hash, device_name, created_at_ms, expires_at_ms, revoked_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL)",
        params![
            Uuid::new_v4().to_string(),
            user_id,
            token_hash,
            device_name.chars().take(100).collect::<String>(),
            u64_to_i64(now),
            u64_to_i64(expires_at_ms)
        ],
    )?;
    Ok((raw_token, expires_at_ms))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bootstrap_invite_accept_login_and_owner_protection() {
        let dir = std::env::temp_dir().join(format!("harpia-hub-auth-test-{}", Uuid::new_v4()));
        let store = match HubAuthStore::open(&dir, "BidChex Hub", Some("https://hub.bidchex.com")) {
            Ok(s) => s,
            Err(e) => unreachable!("auth store failed: {e}"),
        };

        let info = store.server_info(0).ok();
        assert!(info.as_ref().is_some_and(|i| i.needs_setup));

        let owner_auth = store
            .bootstrap_owner(HubBootstrapParams {
                hub_name: Some("BidChex Hub".to_owned()),
                name: "Joao".to_owned(),
                handle: "joao".to_owned(),
                email: Some("joao@bidchex.com".to_owned()),
                password: "super-secret-password".to_owned(),
                device_name: Some("Joao Linux".to_owned()),
            })
            .ok();
        let Some(owner_auth) = owner_auth else {
            unreachable!("bootstrap failed");
        };
        assert_eq!(owner_auth.user.role, HubUserRole::Owner);

        // Negative control: second bootstrap rejected
        let dup_bootstrap = store.bootstrap_owner(HubBootstrapParams {
            hub_name: None,
            name: "Attacker".to_owned(),
            handle: "evil".to_owned(),
            email: None,
            password: "password123".to_owned(),
            device_name: None,
        });
        assert!(matches!(dup_bootstrap, Err(HubAuthError::Conflict(_))));

        // Create invite for Kermit
        let invite = store
            .create_invite(
                &owner_auth.user.id,
                HubCreateInviteParams {
                    label: Some("Kermit".to_owned()),
                    role: Some(HubUserRole::Member),
                    max_uses: Some(1),
                    expires_in_hours: Some(24),
                },
                None,
            )
            .ok();
        let Some(invite) = invite else {
            unreachable!("invite create failed");
        };
        assert!(
            invite
                .join_url
                .as_deref()
                .is_some_and(|u| u.starts_with("https://hub.bidchex.com/hub/join/"))
        );
        assert!(invite.join_code.starts_with("harpia-hub://join?"));

        // Kermit accepts invite
        let kermit_auth = store
            .accept_invite(
                HubAcceptInviteParams {
                    invite_token: invite.token.clone(),
                    name: "Kermit".to_owned(),
                    handle: Some("kermit".to_owned()),
                    email: Some("kermit@bidchex.com".to_owned()),
                    password: "kermit-password".to_owned(),
                    device_name: Some("Kermit Mac".to_owned()),
                },
                2,
            )
            .ok();
        let Some(kermit_auth) = kermit_auth else {
            unreachable!("accept invite failed");
        };
        assert_eq!(kermit_auth.user.handle, "kermit");

        // Negative control: single-use invite cannot be reused
        let reuse = store.accept_invite(
            HubAcceptInviteParams {
                invite_token: invite.token,
                name: "Someone Else".to_owned(),
                handle: None,
                email: None,
                password: "password123".to_owned(),
                device_name: None,
            },
            2,
        );
        assert!(matches!(reuse, Err(HubAuthError::Conflict(_))));

        // Kermit logs in with handle + password and fails with wrong password
        let bad_login = store.login(
            HubLoginParams {
                identifier: "kermit".to_owned(),
                password: "wrong-password".to_owned(),
                device_name: None,
            },
            1,
        );
        assert!(matches!(bad_login, Err(HubAuthError::Unauthorized(_))));

        let good_login = store.login(
            HubLoginParams {
                identifier: "kermit@bidchex.com".to_owned(),
                password: "kermit-password".to_owned(),
                device_name: Some("Harpia Web".to_owned()),
            },
            1,
        );
        assert!(good_login.is_ok());

        // Logout invalidates token
        assert_eq!(store.logout(&kermit_auth.token).ok(), Some(true));
        let verified = store.verify_token(&kermit_auth.token, &HashSet::new());
        assert!(matches!(verified, Err(HubAuthError::Unauthorized(_))));

        // Negative control: cannot delete last owner
        let del_owner = store.delete_user(HubUserRole::Owner, &owner_auth.user.id);
        assert!(matches!(del_owner, Err(HubAuthError::Conflict(_))));

        // Passwordless invite join generates strong random Argon2id password and issues valid bearer session
        let pwless_invite = store.create_invite(
            &owner_auth.user.id,
            HubCreateInviteParams {
                label: Some("Designer".to_owned()),
                role: Some(HubUserRole::Member),
                max_uses: Some(1),
                expires_in_hours: Some(24),
            },
            None,
        );
        assert!(pwless_invite.is_ok());
        if let Ok(inv) = pwless_invite {
            let joined = store.accept_invite(
                HubAcceptInviteParams {
                    invite_token: inv.token,
                    name: "Alex Reviewer".to_owned(),
                    handle: None,
                    email: None,
                    password: String::new(),
                    device_name: Some("Harpia Preview".to_owned()),
                },
                2,
            );
            assert!(joined.is_ok());
            if let Ok(auth) = joined {
                assert!(!auth.token.is_empty());
                assert!(store.verify_token(&auth.token, &HashSet::new()).is_ok());
            }
        }

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn token_cache_fails_closed_immediately_on_logout_and_disable() {
        let dir = std::env::temp_dir().join(format!("harpia-hub-cache-test-{}", Uuid::new_v4()));
        let Ok(store) = HubAuthStore::open(&dir, "Cache Hub", None) else {
            unreachable!("auth store open failed");
        };
        let Ok(owner) = store.bootstrap_owner(HubBootstrapParams {
            hub_name: Some("Cache Hub".to_owned()),
            name: "Owner".to_owned(),
            handle: "owner".to_owned(),
            email: None,
            password: "owner-password-123".to_owned(),
            device_name: None,
        }) else {
            unreachable!("bootstrap failed");
        };
        let Ok(member) = store.create_user(
            HubUserRole::Owner,
            HubCreateUserParams {
                name: "Kermit".to_owned(),
                handle: Some("kermit".to_owned()),
                email: None,
                role: Some(HubUserRole::Member),
                password: "member-password-123".to_owned(),
            },
        ) else {
            unreachable!("create user failed");
        };
        let Ok(login_a) = store.login(
            HubLoginParams {
                identifier: "kermit".to_owned(),
                password: "member-password-123".to_owned(),
                device_name: Some("Laptop A".to_owned()),
            },
            1,
        ) else {
            unreachable!("login_a failed");
        };
        let Ok(login_b) = store.login(
            HubLoginParams {
                identifier: "kermit".to_owned(),
                password: "member-password-123".to_owned(),
                device_name: Some("Laptop B".to_owned()),
            },
            1,
        ) else {
            unreachable!("login_b failed");
        };

        // Prime cache for both sessions.
        assert!(store.verify_token_fast(&login_a.token, |_| true).is_ok());
        assert!(store.verify_token_fast(&login_b.token, |_| true).is_ok());

        // Logout A must evict A immediately while B remains valid.
        assert_eq!(store.logout(&login_a.token).ok(), Some(true));
        assert!(matches!(
            store.verify_token_fast(&login_a.token, |_| true),
            Err(HubAuthError::Unauthorized(_))
        ));
        assert!(store.verify_token_fast(&login_b.token, |_| true).is_ok());

        // Disabling member must immediately evict B from cache (fail closed).
        assert!(
            store
                .update_user(
                    HubUserRole::Owner,
                    HubUpdateUserParams {
                        id: member.id.clone(),
                        name: None,
                        email: None,
                        role: None,
                        active: Some(false),
                        new_password: None,
                    },
                    &HashSet::new()
                )
                .is_ok()
        );
        assert!(store.verify_token_fast(&login_b.token, |_| true).is_err());
        assert!(store.verify_token_fast(&owner.token, |_| true).is_ok());

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn admin_cannot_escalate_to_owner_or_modify_owner() {
        let dir = std::env::temp_dir().join(format!("harpia-hub-priv-test-{}", Uuid::new_v4()));
        let Ok(store) = HubAuthStore::open(&dir, "Priv Hub", None) else {
            unreachable!("auth store open failed");
        };
        let Ok(owner) = store.bootstrap_owner(HubBootstrapParams {
            hub_name: Some("Priv Hub".to_owned()),
            name: "Owner".to_owned(),
            handle: "owner".to_owned(),
            email: None,
            password: "owner-password-123".to_owned(),
            device_name: None,
        }) else {
            unreachable!("bootstrap failed");
        };
        let Ok(admin) = store.create_user(
            HubUserRole::Owner,
            HubCreateUserParams {
                name: "Admin".to_owned(),
                handle: Some("admin".to_owned()),
                email: None,
                role: Some(HubUserRole::Admin),
                password: "admin-password-123".to_owned(),
            },
        ) else {
            unreachable!("create admin failed");
        };
        let Ok(member) = store.create_user(
            HubUserRole::Admin,
            HubCreateUserParams {
                name: "Member".to_owned(),
                handle: Some("member".to_owned()),
                email: None,
                role: Some(HubUserRole::Member),
                password: "member-password-123".to_owned(),
            },
        ) else {
            unreachable!("admin creating member should succeed");
        };

        // Negative control 1: Admin cannot create an Owner account.
        let create_owner_by_admin = store.create_user(
            HubUserRole::Admin,
            HubCreateUserParams {
                name: "Rogue Owner".to_owned(),
                handle: Some("rogue".to_owned()),
                email: None,
                role: Some(HubUserRole::Owner),
                password: "rogue-password-123".to_owned(),
            },
        );
        assert!(matches!(
            create_owner_by_admin,
            Err(HubAuthError::Forbidden(_))
        ));

        // Negative control 2: Admin cannot promote self to Owner.
        let self_promote = store.update_user(
            HubUserRole::Admin,
            HubUpdateUserParams {
                id: admin.id.clone(),
                name: None,
                email: None,
                role: Some(HubUserRole::Owner),
                active: None,
                new_password: None,
            },
            &HashSet::new(),
        );
        assert!(matches!(self_promote, Err(HubAuthError::Forbidden(_))));

        // Negative control 3: Admin cannot promote another member to Owner.
        let promote_member = store.update_user(
            HubUserRole::Admin,
            HubUpdateUserParams {
                id: member.id.clone(),
                name: None,
                email: None,
                role: Some(HubUserRole::Owner),
                active: None,
                new_password: None,
            },
            &HashSet::new(),
        );
        assert!(matches!(promote_member, Err(HubAuthError::Forbidden(_))));

        // Negative control 4: Admin cannot reset Owner's password.
        let reset_owner_pw = store.update_user(
            HubUserRole::Admin,
            HubUpdateUserParams {
                id: owner.user.id.clone(),
                name: None,
                email: None,
                role: None,
                active: None,
                new_password: Some("hijacked-password-999".to_owned()),
            },
            &HashSet::new(),
        );
        assert!(matches!(reset_owner_pw, Err(HubAuthError::Forbidden(_))));

        // Negative control 5: Admin cannot demote, disable, or delete Owner.
        let demote_owner = store.update_user(
            HubUserRole::Admin,
            HubUpdateUserParams {
                id: owner.user.id.clone(),
                name: None,
                email: None,
                role: Some(HubUserRole::Member),
                active: Some(false),
                new_password: None,
            },
            &HashSet::new(),
        );
        assert!(matches!(demote_owner, Err(HubAuthError::Forbidden(_))));
        let delete_owner = store.delete_user(HubUserRole::Admin, &owner.user.id);
        assert!(matches!(delete_owner, Err(HubAuthError::Forbidden(_))));

        // Owner password still works unchanged.
        assert!(
            store
                .login(
                    HubLoginParams {
                        identifier: "owner".to_owned(),
                        password: "owner-password-123".to_owned(),
                        device_name: None,
                    },
                    1,
                )
                .is_ok()
        );

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn invite_tokens_stored_hashed_redacted_in_list_and_redeemable() {
        let dir = std::env::temp_dir().join(format!("harpia-hub-invite-hash-{}", Uuid::new_v4()));
        let Ok(store) = HubAuthStore::open(&dir, "Invite Hub", Some("https://hub.example")) else {
            unreachable!("auth store open failed");
        };
        let Ok(owner) = store.bootstrap_owner(HubBootstrapParams {
            hub_name: Some("Invite Hub".to_owned()),
            name: "Owner".to_owned(),
            handle: "owner".to_owned(),
            email: None,
            password: "owner-password-123".to_owned(),
            device_name: None,
        }) else {
            unreachable!("bootstrap failed");
        };

        let Ok(invite) = store.create_invite(
            &owner.user.id,
            HubCreateInviteParams {
                label: Some("Teammate".to_owned()),
                role: Some(HubUserRole::Member),
                max_uses: Some(1),
                expires_in_hours: Some(24),
            },
            None,
        ) else {
            unreachable!("create invite failed");
        };
        assert!(invite.token.starts_with("hi_"));

        // Verify SQLite NEVER stores the plaintext invite token.
        let stored_db_token: String = {
            let Ok(conn) = store.conn.lock() else {
                unreachable!("lock failed");
            };
            conn.query_row(
                "SELECT token FROM hub_invites WHERE id = ?1",
                params![invite.id],
                |r| r.get(0),
            )
            .unwrap_or_default()
        };
        assert!(
            stored_db_token.starts_with("sha384:"),
            "expected sha384 hashed token in DB, got: {stored_db_token}"
        );
        assert_ne!(stored_db_token, invite.token);
        assert!(!stored_db_token.contains(&invite.token));

        // Verify list_invites redacts the raw token, join_url, and join_code.
        let listed = store.list_invites(None).unwrap_or_default();
        assert_eq!(listed.len(), 1);
        assert_ne!(listed[0].token, invite.token);
        assert!(!listed[0].token.contains(&invite.token));
        assert!(listed[0].join_url.is_none());
        assert!(listed[0].join_code.is_empty());

        // Preview and redemption work cleanly with the plaintext token returned at creation.
        let preview = store.get_invite_preview(&invite.token, None).ok().flatten();
        assert!(preview.is_some());

        // Negative control: forged token or stored hash cannot be redeemed directly.
        assert!(matches!(
            store.accept_invite(
                HubAcceptInviteParams {
                    invite_token: stored_db_token,
                    name: "Attacker".to_owned(),
                    handle: None,
                    email: None,
                    password: "password123".to_owned(),
                    device_name: None,
                },
                1,
            ),
            Err(HubAuthError::NotFound(_))
        ));

        let accepted = store.accept_invite(
            HubAcceptInviteParams {
                invite_token: invite.token,
                name: "Teammate".to_owned(),
                handle: Some("teammate".to_owned()),
                email: None,
                password: "teammate-password-123".to_owned(),
                device_name: None,
            },
            1,
        );
        assert!(accepted.is_ok());

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn login_failures_map_is_bounded_and_evicts_expired_entries() {
        let dir = std::env::temp_dir().join(format!("harpia-hub-rl-bound-{}", Uuid::new_v4()));
        let Ok(store) = HubAuthStore::open(&dir, "RL Hub", None) else {
            unreachable!("auth store open failed");
        };

        // Check on unknown keys must NOT grow the map.
        for i in 0..50 {
            assert!(
                store
                    .check_login_rate_limit(&format!("probe-{i}"), 1_000)
                    .is_ok()
            );
        }
        assert_eq!(
            store.login_failures.lock().map(|g| g.len()).unwrap_or(99),
            0
        );

        // Spraying failures beyond MAX_LOGIN_FAILURE_KEYS must remain strictly bounded.
        let base_ts = 1_000_000u64;
        for i in 0..(MAX_LOGIN_FAILURE_KEYS + 250) {
            store.record_login_failure(&format!("spray-{i}"), base_ts + i as u64);
        }
        let len_after_spray = store.login_failures.lock().map(|g| g.len()).unwrap_or(0);
        assert!(
            len_after_spray <= MAX_LOGIN_FAILURE_KEYS,
            "login_failures grew to {len_after_spray} > {MAX_LOGIN_FAILURE_KEYS}"
        );

        // Advancing time past LOGIN_WINDOW_MS evicts stale entries on next insert.
        let future_ts = base_ts + MAX_LOGIN_FAILURE_KEYS as u64 + LOGIN_WINDOW_MS + 10_000;
        store.record_login_failure("fresh-attacker", future_ts);
        let len_after_evict = store.login_failures.lock().map(|g| g.len()).unwrap_or(0);
        assert!(
            len_after_evict <= 1,
            "expired entries should have been evicted, remaining: {len_after_evict}"
        );

        let _ = fs::remove_dir_all(dir);
    }
}
