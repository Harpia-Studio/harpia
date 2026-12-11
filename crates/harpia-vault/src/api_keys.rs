use std::fmt;
use std::fs;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use harpia_protocol::{AddApiKeyParams, ApiKeyAttachMode, ApiKeyMeta};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use zeroize::{Zeroize, Zeroizing};

use crate::sealing::{
    HostSecretStore, SealingError, VaultDomain, check_regular_file_present, write_atomic_owner_only,
};

#[derive(Debug, Error)]
pub enum ApiKeyError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("sealing error: {0}")]
    Sealing(#[from] SealingError),
    #[error("serde error: {0}")]
    Serde(#[from] serde_json::Error),
    #[error("invalid api key configuration: {0}")]
    InvalidArg(String),
    #[error("unsupported vault file version: {0}")]
    UnsupportedVersion(u32),
    #[error("api key not found: {0}")]
    NotFound(String),
    #[error("host '{0}' is not in allowed_hosts")]
    HostDenied(String),
    #[error("method '{0}' is not in allowed_methods")]
    MethodDenied(String),
    #[error("lock poisoned")]
    LockPoisoned,
}

/// Validates an allowed HTTPS host (`host[:port]`, strict ASCII LDH public DNS hostname):
/// - Rejects brackets `[`/`]`, `%`, `\`, wildcards `*`, userinfo `@`, paths `/`, `?`, `#`, whitespace/control
/// - Strips a single trailing `.` before checking `localhost`/`.localhost`
/// - Rejects port `0`
/// - Requires at least 2 valid LDH labels where the TLD contains at least one ASCII letter `[a-z]`
///   and does not begin with `0x` (eliminates IPv4, octal/hex/shorthand IPv4, and IPv6 literals)
pub fn validate_allowed_host(raw: &str) -> Result<String, ApiKeyError> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty()
        || trimmed.chars().any(|c| {
            matches!(c, '*' | '/' | '@' | '?' | '#' | '[' | ']' | '%' | '\\')
                || c.is_whitespace()
                || c.is_control()
        })
    {
        return Err(ApiKeyError::InvalidArg(format!(
            "invalid allowed host '{raw}'"
        )));
    }

    let (host_part, port_opt) = match trimmed.rsplit_once(':') {
        Some((h, port_str)) if !h.contains(':') => {
            let port = port_str.parse::<u16>().map_err(|_| {
                ApiKeyError::InvalidArg(format!("invalid port in allowed host '{raw}'"))
            })?;
            if port == 0 {
                return Err(ApiKeyError::InvalidArg(format!(
                    "port 0 is forbidden in allowed host '{raw}'"
                )));
            }
            (h, Some(port))
        }
        Some(_) => {
            return Err(ApiKeyError::InvalidArg(format!(
                "IPv6 or multi-colon host is forbidden in allowed host '{raw}'"
            )));
        }
        None => (trimmed.as_str(), None),
    };

    let host_no_dot = host_part.strip_suffix('.').unwrap_or(host_part);
    if host_no_dot.is_empty()
        || host_no_dot.ends_with('.')
        || host_no_dot == "localhost"
        || host_no_dot.ends_with(".localhost")
        || host_no_dot.parse::<IpAddr>().is_ok()
    {
        return Err(ApiKeyError::InvalidArg(format!(
            "allowed host must be a public DNS hostname, got '{raw}'"
        )));
    }

    let labels: Vec<&str> = host_no_dot.split('.').collect();
    if labels.len() < 2 {
        return Err(ApiKeyError::InvalidArg(format!(
            "allowed host must be a FQDN with at least two labels, got '{raw}'"
        )));
    }
    for label in &labels {
        if label.is_empty()
            || label.len() > 63
            || label.starts_with('-')
            || label.ends_with('-')
            || !label
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return Err(ApiKeyError::InvalidArg(format!(
                "invalid DNS label '{label}' in allowed host '{raw}'"
            )));
        }
    }
    // RFC 1123/3696: TLD must contain at least one alpha character and must not be hex IP notation.
    let tld = labels[labels.len() - 1];
    if !tld.bytes().any(|b| b.is_ascii_lowercase()) || tld.starts_with("0x") {
        return Err(ApiKeyError::InvalidArg(format!(
            "numeric or hex-like TLD forbidden in allowed host '{raw}'"
        )));
    }
    // Also reject any label that looks like hex/octal IPv4 octets when all other labels are numeric.
    if labels.iter().all(|l| {
        l.bytes().all(|b| b.is_ascii_digit())
            || (l.starts_with("0x") && l[2..].bytes().all(|b| b.is_ascii_hexdigit()))
    }) {
        return Err(ApiKeyError::InvalidArg(format!(
            "IP literal encoding forbidden in allowed host '{raw}'"
        )));
    }

    Ok(match port_opt {
        Some(p) => format!("{host_no_dot}:{p}"),
        None => host_no_dot.to_owned(),
    })
}

fn validate_http_token(raw: &str, field_name: &str) -> Result<String, ApiKeyError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(ApiKeyError::InvalidArg(format!(
            "invalid {field_name} token '{raw}'"
        )));
    }
    Ok(trimmed.to_owned())
}

/// Validates a loopback `Host` header + absence of `Origin` header (DNS-rebinding guard).
pub fn validate_gateway_headers(
    host_header: Option<&str>,
    origin_header: Option<&str>,
    bound_port: u16,
) -> Result<(), ApiKeyError> {
    if origin_header.is_some() {
        return Err(ApiKeyError::HostDenied(
            "browser Origin header is forbidden on loopback ApiKeyGateway".to_owned(),
        ));
    }
    let expected = format!("127.0.0.1:{bound_port}");
    match host_header.map(str::trim) {
        Some(h) if h == expected => Ok(()),
        other => Err(ApiKeyError::HostDenied(format!(
            "invalid gateway Host header: {other:?}"
        ))),
    }
}

/// Generates placeholder child environment variables for the loopback `ApiKeyGateway`.
pub fn build_gateway_child_env(
    env_var: &str,
    gateway_port: u16,
    grant_token: &str,
    first_host: &str,
) -> Vec<(String, String)> {
    vec![
        (
            env_var.to_owned(),
            format!("harpia-placeholder-send-through-{env_var}_BASE_URL"),
        ),
        (
            format!("{env_var}_BASE_URL"),
            format!("http://127.0.0.1:{gateway_port}/{grant_token}/{first_host}"),
        ),
    ]
}

fn default_scope_str() -> String {
    "global".to_owned()
}

fn normalize_relative_folder_path(raw: Option<&str>) -> Result<Option<String>, ApiKeyError> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if trimmed.chars().any(char::is_control)
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || (trimmed.len() >= 2 && trimmed.as_bytes()[1] == b':')
    {
        return Err(ApiKeyError::InvalidArg(format!(
            "folder_path must be a relative path without control characters: '{trimmed}'"
        )));
    }
    let norm = trimmed.replace('\\', "/");
    let mut parts = Vec::new();
    for seg in norm.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(ApiKeyError::InvalidArg(format!(
                "folder_path cannot contain parent traversal '..': '{trimmed}'"
            )));
        }
        parts.push(seg);
    }
    if parts.is_empty() {
        Ok(None)
    } else {
        Ok(Some(parts.join("/")))
    }
}

fn normalize_api_key_scope(
    scope: Option<&str>,
    project_id: Option<&str>,
    folder_path: Option<&str>,
) -> Result<(String, Option<String>, Option<String>), ApiKeyError> {
    let scope_norm = scope
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase)
        .unwrap_or_else(default_scope_str);
    let clean_project = project_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let clean_folder = normalize_relative_folder_path(folder_path)?;

    match scope_norm.as_str() {
        "global" => Ok(("global".to_owned(), None, None)),
        "project" => {
            if clean_project.is_none() {
                return Err(ApiKeyError::InvalidArg(
                    "project_id is required when scope is 'project'".to_owned(),
                ));
            }
            Ok(("project".to_owned(), clean_project, None))
        }
        "folder" => {
            if clean_folder.is_none() {
                return Err(ApiKeyError::InvalidArg(
                    "folder_path is required when scope is 'folder'".to_owned(),
                ));
            }
            Ok(("folder".to_owned(), clean_project, clean_folder))
        }
        other => Err(ApiKeyError::InvalidArg(format!(
            "unsupported scope '{other}' (expected 'global', 'project', or 'folder')"
        ))),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiKeyRecord {
    #[serde(flatten)]
    pub meta: ApiKeyMeta,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub service: Option<String>,
    #[serde(default = "default_scope_str")]
    pub scope: String,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub folder_path: Option<String>,
    #[serde(default)]
    pub env_allowed: bool,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddApiKeyWithMetaParams {
    #[serde(flatten)]
    pub base: AddApiKeyParams,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub service: Option<String>,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub folder_path: Option<String>,
    #[serde(default)]
    pub env_allowed: Option<bool>,
}

impl fmt::Debug for AddApiKeyWithMetaParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AddApiKeyWithMetaParams")
            .field("base", &self.base)
            .field("description", &self.description)
            .field("service", &self.service)
            .field("scope", &self.scope)
            .field("project_id", &self.project_id)
            .field("folder_path", &self.folder_path)
            .field("env_allowed", &self.env_allowed)
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateApiKeyParams {
    pub id_or_name: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub env_var: Option<String>,
    #[serde(default)]
    pub new_secret: Option<String>,
    #[serde(default)]
    pub allowed_hosts: Option<Vec<String>>,
    #[serde(default)]
    pub allowed_methods: Option<Vec<String>>,
    #[serde(default)]
    pub attach_mode: Option<ApiKeyAttachMode>,
    #[serde(default)]
    pub attach_name: Option<String>,
    #[serde(default)]
    pub attach_prefix: Option<Option<String>>,
    #[serde(default)]
    pub daily_limit: Option<u32>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub service: Option<String>,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub folder_path: Option<String>,
    #[serde(default)]
    pub env_allowed: Option<bool>,
}

impl fmt::Debug for UpdateApiKeyParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("UpdateApiKeyParams")
            .field("id_or_name", &self.id_or_name)
            .field("name", &self.name)
            .field("env_var", &self.env_var)
            .field(
                "new_secret",
                &self.new_secret.as_ref().map(|_| "[REDACTED]"),
            )
            .field("allowed_hosts", &self.allowed_hosts)
            .field("allowed_methods", &self.allowed_methods)
            .field("attach_mode", &self.attach_mode)
            .field("attach_name", &self.attach_name)
            .field("attach_prefix", &self.attach_prefix)
            .field("daily_limit", &self.daily_limit)
            .field("description", &self.description)
            .field("service", &self.service)
            .field("scope", &self.scope)
            .field("project_id", &self.project_id)
            .field("folder_path", &self.folder_path)
            .field("env_allowed", &self.env_allowed)
            .finish()
    }
}

impl Drop for UpdateApiKeyParams {
    fn drop(&mut self) {
        if let Some(ref mut secret) = self.new_secret {
            secret.zeroize();
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredApiKey {
    meta: ApiKeyMeta,
    sealed_value: String,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    service: Option<String>,
    #[serde(default = "default_scope_str")]
    scope: String,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    folder_path: Option<String>,
    #[serde(default)]
    env_allowed: bool,
}

impl StoredApiKey {
    fn to_record(&self) -> ApiKeyRecord {
        ApiKeyRecord {
            meta: self.meta.clone(),
            description: self.description.clone(),
            service: self.service.clone(),
            scope: self.scope.clone(),
            project_id: self.project_id.clone(),
            folder_path: self.folder_path.clone(),
            env_allowed: self.env_allowed,
        }
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ApiKeysFile {
    version: u32,
    keys: Vec<StoredApiKey>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

pub struct ApiKeyStore {
    file_path: PathBuf,
    sealer: Arc<HostSecretStore>,
    lock: Mutex<()>,
}

impl ApiKeyStore {
    pub fn new(vault_dir: &Path, sealer: Arc<HostSecretStore>) -> Self {
        Self {
            file_path: vault_dir.join("api-keys.json"),
            sealer,
            lock: Mutex::new(()),
        }
    }

    fn load_unlocked(&self) -> Result<ApiKeysFile, ApiKeyError> {
        if !check_regular_file_present(&self.file_path)? {
            return Ok(ApiKeysFile {
                version: 1,
                keys: Vec::new(),
            });
        }
        let parsed: ApiKeysFile = serde_json::from_str(&fs::read_to_string(&self.file_path)?)?;
        if parsed.version != 1 {
            return Err(ApiKeyError::UnsupportedVersion(parsed.version));
        }
        Ok(parsed)
    }

    fn save_unlocked(&self, data: &ApiKeysFile) -> Result<(), ApiKeyError> {
        let bytes = serde_json::to_vec_pretty(data)?;
        write_atomic_owner_only(&self.file_path, &bytes)?;
        Ok(())
    }

    pub fn count(&self) -> u32 {
        let Ok(_g) = self.lock.lock() else { return 0 };
        self.load_unlocked()
            .map(|f| u32::try_from(f.keys.len()).unwrap_or(u32::MAX))
            .unwrap_or(0)
    }

    pub fn add_key(&self, params: AddApiKeyParams) -> Result<ApiKeyMeta, ApiKeyError> {
        let record = self.add_key_with_metadata(AddApiKeyWithMetaParams {
            base: params,
            description: None,
            service: None,
            scope: None,
            project_id: None,
            folder_path: None,
            env_allowed: None,
        })?;
        Ok(record.meta)
    }

    pub fn add_key_with_metadata(
        &self,
        params: AddApiKeyWithMetaParams,
    ) -> Result<ApiKeyRecord, ApiKeyError> {
        let name = params.base.name.trim().to_owned();
        let env_var = params.base.env_var.trim().to_owned();
        if name.is_empty()
            || env_var.is_empty()
            || !env_var
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_')
        {
            return Err(ApiKeyError::InvalidArg(
                "name and valid ASCII env_var are required".to_owned(),
            ));
        }
        if params.base.secret_value.trim().is_empty() {
            return Err(ApiKeyError::InvalidArg(
                "secret_value cannot be empty".to_owned(),
            ));
        }
        if params.base.allowed_hosts.is_empty() {
            return Err(ApiKeyError::InvalidArg(
                "at least one allowed_host is required".to_owned(),
            ));
        }
        let mut allowed_hosts = Vec::with_capacity(params.base.allowed_hosts.len());
        for h in &params.base.allowed_hosts {
            allowed_hosts.push(validate_allowed_host(h)?);
        }
        let raw_methods = params
            .base
            .allowed_methods
            .clone()
            .unwrap_or_else(|| vec!["GET".to_owned(), "POST".to_owned()]);
        let mut allowed_methods = Vec::with_capacity(raw_methods.len());
        for m in raw_methods {
            let clean = m.trim().to_ascii_uppercase();
            if clean.is_empty() || !clean.bytes().all(|b| b.is_ascii_uppercase()) {
                return Err(ApiKeyError::InvalidArg(format!(
                    "invalid HTTP method '{m}'"
                )));
            }
            allowed_methods.push(clean);
        }
        if allowed_methods.is_empty() {
            return Err(ApiKeyError::InvalidArg(
                "allowed_methods cannot be empty".to_owned(),
            ));
        }

        let attach_mode = params.base.attach_mode.unwrap_or(ApiKeyAttachMode::Header);
        let attach_name = validate_http_token(
            params
                .base
                .attach_name
                .as_deref()
                .unwrap_or("Authorization"),
            "attach_name",
        )?;
        let attach_prefix = match params.base.attach_prefix.as_deref() {
            Some(p) => {
                if p.chars().any(|c| c == '\r' || c == '\n' || c.is_control()) {
                    return Err(ApiKeyError::InvalidArg(
                        "attach_prefix cannot contain control/CRLF characters".to_owned(),
                    ));
                }
                Some(p.to_owned())
            }
            None if attach_mode == ApiKeyAttachMode::Header
                && attach_name.eq_ignore_ascii_case("Authorization") =>
            {
                Some("Bearer ".to_owned())
            }
            None => None,
        };
        let daily_limit = params.base.daily_limit.unwrap_or(500);
        let now = now_ms();

        let _guard = self.lock.lock().map_err(|_| ApiKeyError::LockPoisoned)?;
        let mut file = self.load_unlocked()?;
        let existing_idx = file
            .keys
            .iter()
            .position(|k| k.meta.name.eq_ignore_ascii_case(&name));
        let id = existing_idx
            .map(|i| file.keys[i].meta.id.clone())
            .unwrap_or_else(|| format!("key-{}", uuid::Uuid::new_v4().simple()));

        let (scope, project_id, folder_path) = if params.scope.is_some()
            || params.project_id.is_some()
            || params.folder_path.is_some()
        {
            normalize_api_key_scope(
                params.scope.as_deref(),
                params.project_id.as_deref(),
                params.folder_path.as_deref(),
            )?
        } else if let Some(idx) = existing_idx {
            (
                file.keys[idx].scope.clone(),
                file.keys[idx].project_id.clone(),
                file.keys[idx].folder_path.clone(),
            )
        } else {
            (default_scope_str(), None, None)
        };

        let description = match params.description.as_deref() {
            Some(d) => {
                let t = d.trim();
                if t.is_empty() {
                    None
                } else {
                    Some(t.to_owned())
                }
            }
            None => existing_idx.and_then(|i| file.keys[i].description.clone()),
        };
        let service = match params.service.as_deref() {
            Some(s) => {
                let t = s.trim();
                if t.is_empty() {
                    None
                } else {
                    Some(t.to_owned())
                }
            }
            None => existing_idx.and_then(|i| file.keys[i].service.clone()),
        };
        let env_allowed = params
            .env_allowed
            .unwrap_or_else(|| existing_idx.is_some_and(|i| file.keys[i].env_allowed));

        let aad = format!("api-key:{id}:{env_var}");
        let sealed_value = self.sealer.seal_in_domain(
            params.base.secret_value.as_bytes(),
            &aad,
            VaultDomain::ApiKeys,
            self.sealer.default_cipher(),
        )?;

        let meta = ApiKeyMeta {
            id,
            name,
            env_var,
            allowed_hosts,
            allowed_methods,
            attach_mode,
            attach_name,
            attach_prefix,
            daily_limit,
            updated_at_ms: now,
        };
        let stored = StoredApiKey {
            meta,
            sealed_value,
            description,
            service,
            scope,
            project_id,
            folder_path,
            env_allowed,
        };
        let record = stored.to_record();
        if let Some(idx) = existing_idx {
            file.keys[idx] = stored;
        } else {
            file.keys.push(stored);
        }
        self.save_unlocked(&file)?;
        Ok(record)
    }

    /// Decrypts and returns a sealed API key value wrapped in `Zeroizing<String>`.
    /// Intended strictly for authenticated human UI RPCs; agent callers must be denied upstream.
    pub fn reveal_key(&self, id_or_name: &str) -> Result<Zeroizing<String>, ApiKeyError> {
        let target = id_or_name.trim();
        if target.is_empty() {
            return Err(ApiKeyError::NotFound(target.to_owned()));
        }
        let _guard = self.lock.lock().map_err(|_| ApiKeyError::LockPoisoned)?;
        let file = self.load_unlocked()?;
        let stored = file
            .keys
            .iter()
            .find(|k| k.meta.id == target || k.meta.name.eq_ignore_ascii_case(target))
            .ok_or_else(|| ApiKeyError::NotFound(target.to_owned()))?;

        let aad = format!("api-key:{}:{}", stored.meta.id, stored.meta.env_var);
        let plaintext = self
            .sealer
            .unseal_in_domain(&stored.sealed_value, &aad, VaultDomain::ApiKeys)
            .or_else(|_| self.sealer.unseal(&stored.sealed_value, &aad))?;
        let utf8 = std::str::from_utf8(&plaintext).map_err(|_| {
            ApiKeyError::InvalidArg(format!(
                "sealed api key '{}' is not valid UTF-8",
                stored.meta.name
            ))
        })?;
        Ok(Zeroizing::new(utf8.to_owned()))
    }

    /// Updates an existing API key's metadata and optionally rotates its sealed secret.
    /// Metadata-only edits (`new_secret: None`) preserve the existing sealed secret value.
    pub fn update_key(&self, params: UpdateApiKeyParams) -> Result<ApiKeyRecord, ApiKeyError> {
        let target = params.id_or_name.trim();
        if target.is_empty() {
            return Err(ApiKeyError::InvalidArg(
                "id_or_name cannot be empty".to_owned(),
            ));
        }

        let _guard = self.lock.lock().map_err(|_| ApiKeyError::LockPoisoned)?;
        let mut file = self.load_unlocked()?;
        let idx = file
            .keys
            .iter()
            .position(|k| k.meta.id == target || k.meta.name.eq_ignore_ascii_case(target))
            .ok_or_else(|| ApiKeyError::NotFound(target.to_owned()))?;

        let key_id = file.keys[idx].meta.id.clone();
        let old_env_var = file.keys[idx].meta.env_var.clone();

        let next_name = match params.name.as_deref() {
            Some(raw) => {
                let clean = raw.trim();
                if clean.is_empty() {
                    return Err(ApiKeyError::InvalidArg("name cannot be empty".to_owned()));
                }
                let duplicate = file
                    .keys
                    .iter()
                    .enumerate()
                    .any(|(i, k)| i != idx && k.meta.name.eq_ignore_ascii_case(clean));
                if duplicate {
                    return Err(ApiKeyError::InvalidArg(format!(
                        "duplicate API key name '{clean}'"
                    )));
                }
                clean.to_owned()
            }
            None => file.keys[idx].meta.name.clone(),
        };

        let next_env_var = match params.env_var.as_deref() {
            Some(raw) => {
                let clean = raw.trim();
                if clean.is_empty() || !clean.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                {
                    return Err(ApiKeyError::InvalidArg(format!(
                        "invalid ASCII env_var '{raw}'"
                    )));
                }
                clean.to_owned()
            }
            None => old_env_var.clone(),
        };

        let next_allowed_hosts = match params.allowed_hosts.as_ref() {
            Some(hosts) => {
                if hosts.is_empty() {
                    return Err(ApiKeyError::InvalidArg(
                        "at least one allowed_host is required".to_owned(),
                    ));
                }
                let mut validated = Vec::with_capacity(hosts.len());
                for h in hosts {
                    validated.push(validate_allowed_host(h)?);
                }
                validated
            }
            None => file.keys[idx].meta.allowed_hosts.clone(),
        };

        let next_allowed_methods = match params.allowed_methods.as_ref() {
            Some(methods) => {
                let mut validated = Vec::with_capacity(methods.len());
                for m in methods {
                    let clean = m.trim().to_ascii_uppercase();
                    if clean.is_empty() || !clean.bytes().all(|b| b.is_ascii_uppercase()) {
                        return Err(ApiKeyError::InvalidArg(format!(
                            "invalid HTTP method '{m}'"
                        )));
                    }
                    validated.push(clean);
                }
                if validated.is_empty() {
                    return Err(ApiKeyError::InvalidArg(
                        "allowed_methods cannot be empty".to_owned(),
                    ));
                }
                validated
            }
            None => file.keys[idx].meta.allowed_methods.clone(),
        };

        let next_attach_mode = params
            .attach_mode
            .unwrap_or(file.keys[idx].meta.attach_mode);
        let next_attach_name = match params.attach_name.as_deref() {
            Some(raw) => validate_http_token(raw, "attach_name")?,
            None => file.keys[idx].meta.attach_name.clone(),
        };
        let next_attach_prefix = match params.attach_prefix.as_ref() {
            Some(Some(p)) => {
                if p.chars().any(|c| c == '\r' || c == '\n' || c.is_control()) {
                    return Err(ApiKeyError::InvalidArg(
                        "attach_prefix cannot contain control/CRLF characters".to_owned(),
                    ));
                }
                Some(p.clone())
            }
            Some(None) => None,
            None => file.keys[idx].meta.attach_prefix.clone(),
        };

        let (next_scope, next_project_id, next_folder_path) = if params.scope.is_some()
            || params.project_id.is_some()
            || params.folder_path.is_some()
        {
            let eff_scope = params.scope.as_deref().unwrap_or(&file.keys[idx].scope);
            let eff_project = if params.project_id.is_some() {
                params.project_id.as_deref()
            } else {
                file.keys[idx].project_id.as_deref()
            };
            let eff_folder = if params.folder_path.is_some() {
                params.folder_path.as_deref()
            } else {
                file.keys[idx].folder_path.as_deref()
            };
            normalize_api_key_scope(Some(eff_scope), eff_project, eff_folder)?
        } else {
            (
                file.keys[idx].scope.clone(),
                file.keys[idx].project_id.clone(),
                file.keys[idx].folder_path.clone(),
            )
        };

        // Re-seal if a replacement secret was supplied OR if env_var changed (AAD binds env_var).
        let replacement_secret = params
            .new_secret
            .as_deref()
            .filter(|s| !s.trim().is_empty());
        let next_sealed_value = if let Some(secret) = replacement_secret {
            let new_aad = format!("api-key:{key_id}:{next_env_var}");
            self.sealer.seal_in_domain(
                secret.as_bytes(),
                &new_aad,
                VaultDomain::ApiKeys,
                self.sealer.default_cipher(),
            )?
        } else if next_env_var != old_env_var {
            let old_aad = format!("api-key:{key_id}:{old_env_var}");
            let pt = self
                .sealer
                .unseal_in_domain(&file.keys[idx].sealed_value, &old_aad, VaultDomain::ApiKeys)
                .or_else(|_| self.sealer.unseal(&file.keys[idx].sealed_value, &old_aad))?;
            let new_aad = format!("api-key:{key_id}:{next_env_var}");
            self.sealer.seal_in_domain(
                &pt,
                &new_aad,
                VaultDomain::ApiKeys,
                self.sealer.default_cipher(),
            )?
        } else {
            file.keys[idx].sealed_value.clone()
        };

        let entry = &mut file.keys[idx];
        entry.meta.name = next_name;
        entry.meta.env_var = next_env_var;
        entry.meta.allowed_hosts = next_allowed_hosts;
        entry.meta.allowed_methods = next_allowed_methods;
        entry.meta.attach_mode = next_attach_mode;
        entry.meta.attach_name = next_attach_name;
        entry.meta.attach_prefix = next_attach_prefix;
        if let Some(limit) = params.daily_limit {
            entry.meta.daily_limit = limit;
        }
        entry.meta.updated_at_ms = now_ms();
        entry.sealed_value = next_sealed_value;
        if let Some(ref desc) = params.description {
            let trimmed = desc.trim();
            entry.description = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_owned())
            };
        }
        if let Some(ref svc) = params.service {
            let trimmed = svc.trim();
            entry.service = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_owned())
            };
        }
        entry.scope = next_scope;
        entry.project_id = next_project_id;
        entry.folder_path = next_folder_path;
        if let Some(env_allowed) = params.env_allowed {
            entry.env_allowed = env_allowed;
        }

        let record = entry.to_record();
        self.save_unlocked(&file)?;
        Ok(record)
    }

    pub fn list_keys(&self) -> Result<Vec<ApiKeyMeta>, ApiKeyError> {
        let _guard = self.lock.lock().map_err(|_| ApiKeyError::LockPoisoned)?;
        let file = self.load_unlocked()?;
        Ok(file.keys.into_iter().map(|k| k.meta).collect())
    }

    pub fn list_key_records(&self) -> Result<Vec<ApiKeyRecord>, ApiKeyError> {
        let _guard = self.lock.lock().map_err(|_| ApiKeyError::LockPoisoned)?;
        let file = self.load_unlocked()?;
        Ok(file.keys.iter().map(StoredApiKey::to_record).collect())
    }

    pub fn get_key_record(&self, id_or_name: &str) -> Result<ApiKeyRecord, ApiKeyError> {
        let target = id_or_name.trim();
        let _guard = self.lock.lock().map_err(|_| ApiKeyError::LockPoisoned)?;
        let file = self.load_unlocked()?;
        file.keys
            .iter()
            .find(|k| k.meta.id == target || k.meta.name.eq_ignore_ascii_case(target))
            .map(StoredApiKey::to_record)
            .ok_or_else(|| ApiKeyError::NotFound(target.to_owned()))
    }

    pub fn delete_key(&self, id: &str) -> Result<bool, ApiKeyError> {
        let target = id.trim();
        if target.is_empty() {
            return Ok(false);
        }
        let _guard = self.lock.lock().map_err(|_| ApiKeyError::LockPoisoned)?;
        let mut file = self.load_unlocked()?;
        let before = file.keys.len();
        file.keys
            .retain(|k| k.meta.id != target && !k.meta.name.eq_ignore_ascii_case(target));
        let removed = file.keys.len() < before;
        if removed {
            self.save_unlocked(&file)?;
        }
        Ok(removed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allowed_host_and_gateway_dns_rebinding_guards_fail_closed() {
        assert_eq!(
            validate_allowed_host("API.OpenAI.com").ok().as_deref(),
            Some("api.openai.com")
        );
        assert_eq!(
            validate_allowed_host("api.openai.com:443").ok().as_deref(),
            Some("api.openai.com:443")
        );
        // Wildcards, loopback, trailing-dot localhost, octal/hex/shorthand IPv4, bracketed IPv6, port 0
        for bad in [
            "*.openai.com",
            "localhost",
            "localhost.",
            "sub.localhost.",
            "127.0.0.1",
            "127.0.0.1.",
            "127.1",
            "0177.0.0.1",
            "0x7f.0.0.1",
            "0xa9.0xfe.0xa9.0xfe",
            "[::ffff:127.0.0.1]",
            "[::ffff:169.254.169.254]:443",
            "::1%lo0.a",
            "api.openai.com:0",
            "user:pass@api.openai.com",
        ] {
            assert!(
                validate_allowed_host(bad).is_err(),
                "expected validate_allowed_host to reject '{bad}'"
            );
        }

        // Gateway rejects Origin and wrong Host
        assert!(validate_gateway_headers(Some("127.0.0.1:9999"), None, 9999).is_ok());
        assert!(
            validate_gateway_headers(Some("127.0.0.1:9999"), Some("https://evil.com"), 9999)
                .is_err()
        );
        assert!(validate_gateway_headers(Some("evil.com:9999"), None, 9999).is_err());
    }

    #[test]
    fn api_key_store_seals_keys_rejects_crlf_and_deletes_cleanly() {
        let dir = std::env::temp_dir().join(format!("harpia-apikey-{}", uuid::Uuid::new_v4()));
        let sealer_res = HostSecretStore::open(&dir);
        assert!(sealer_res.is_ok());
        let Ok(sealer) = sealer_res else { return };
        let store = ApiKeyStore::new(&dir, Arc::new(sealer));

        // CRLF in attach_prefix MUST be rejected
        assert!(matches!(
            store.add_key(AddApiKeyParams {
                name: "bad-crlf".to_owned(),
                env_var: "OPENAI_API_KEY".to_owned(),
                secret_value: "sk-live-secret-987654321".to_owned(),
                allowed_hosts: vec!["api.openai.com".to_owned()],
                allowed_methods: None,
                attach_mode: None,
                attach_name: None,
                attach_prefix: Some("Bearer \r\nX-Evil: 1".to_owned()),
                daily_limit: None,
            }),
            Err(ApiKeyError::InvalidArg(_))
        ));

        let added = store.add_key(AddApiKeyParams {
            name: "openai-main".to_owned(),
            env_var: "OPENAI_API_KEY".to_owned(),
            secret_value: "sk-live-secret-987654321".to_owned(),
            allowed_hosts: vec!["api.openai.com".to_owned()],
            allowed_methods: None,
            attach_mode: None,
            attach_name: None,
            attach_prefix: None,
            daily_limit: Some(100),
        });
        assert!(added.is_ok());
        let Ok(meta) = added else { return };

        // Plaintext secret MUST NEVER appear on disk
        let raw = fs::read_to_string(dir.join("api-keys.json")).unwrap_or_default();
        assert!(!raw.contains("sk-live-secret-987654321"));

        assert!(
            store
                .list_keys()
                .is_ok_and(|k| k.len() == 1 && k[0].id == meta.id)
        );
        assert!(store.delete_key(&meta.id).is_ok_and(|d| d));
        assert!(store.list_keys().is_ok_and(|k| k.is_empty()));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn api_key_reveal_and_metadata_update_preserve_secret_and_rebind_aad() {
        let dir = std::env::temp_dir().join(format!("harpia-apikey-upd-{}", uuid::Uuid::new_v4()));
        let sealer_res = HostSecretStore::open(&dir);
        assert!(sealer_res.is_ok());
        let Ok(sealer) = sealer_res else { return };
        let store = ApiKeyStore::new(&dir, Arc::new(sealer));

        let added = store.add_key_with_metadata(AddApiKeyWithMetaParams {
            base: AddApiKeyParams {
                name: "stripe-key".to_owned(),
                env_var: "STRIPE_API_KEY".to_owned(),
                secret_value: "sk_live_original_secret_value".to_owned(),
                allowed_hosts: vec!["api.stripe.com".to_owned()],
                allowed_methods: Some(vec!["GET".to_owned(), "POST".to_owned()]),
                attach_mode: None,
                attach_name: None,
                attach_prefix: None,
                daily_limit: Some(200),
            },
            description: Some("Billing gateway".to_owned()),
            service: Some("Stripe".to_owned()),
            scope: Some("project".to_owned()),
            project_id: Some("proj-billing".to_owned()),
            folder_path: None,
            env_allowed: Some(true),
        });
        assert!(added.is_ok());
        let Ok(rec) = added else { return };
        assert_eq!(rec.scope, "project");
        assert_eq!(rec.project_id.as_deref(), Some("proj-billing"));

        // Reveal by ID and by name returns exact decrypted secret
        assert_eq!(
            store
                .reveal_key(&rec.meta.id)
                .ok()
                .as_deref()
                .map(String::as_str),
            Some("sk_live_original_secret_value")
        );
        assert_eq!(
            store
                .reveal_key("STRIPE-KEY")
                .ok()
                .as_deref()
                .map(String::as_str),
            Some("sk_live_original_secret_value")
        );

        // Metadata-only update (changing name, env_var, hosts, limit, description, scope) WITHOUT new_secret
        let updated = store.update_key(UpdateApiKeyParams {
            id_or_name: rec.meta.id.clone(),
            name: Some("stripe-prod".to_owned()),
            env_var: Some("STRIPE_PROD_KEY".to_owned()),
            new_secret: None,
            allowed_hosts: Some(vec![
                "api.stripe.com".to_owned(),
                "files.stripe.com".to_owned(),
            ]),
            allowed_methods: None,
            attach_mode: None,
            attach_name: None,
            attach_prefix: None,
            daily_limit: Some(500),
            description: Some("Production billing".to_owned()),
            service: None,
            scope: Some("folder".to_owned()),
            project_id: Some("proj-billing".to_owned()),
            folder_path: Some("services/payments".to_owned()),
            env_allowed: None,
        });
        assert!(updated.is_ok());
        let Ok(updated) = updated else { return };
        assert_eq!(updated.meta.id, rec.meta.id);
        assert_eq!(updated.meta.name, "stripe-prod");
        assert_eq!(updated.meta.env_var, "STRIPE_PROD_KEY");
        assert_eq!(updated.meta.daily_limit, 500);
        assert_eq!(updated.description.as_deref(), Some("Production billing"));
        assert_eq!(updated.scope, "folder");
        assert_eq!(updated.folder_path.as_deref(), Some("services/payments"));

        // Original secret is STILL intact after metadata-only edit + env_var AAD rebinding!
        assert_eq!(
            store
                .reveal_key(&updated.meta.id)
                .ok()
                .as_deref()
                .map(String::as_str),
            Some("sk_live_original_secret_value")
        );

        // Secret rotation with new_secret works cleanly
        let rotated = store.update_key(UpdateApiKeyParams {
            id_or_name: updated.meta.id.clone(),
            name: None,
            env_var: None,
            new_secret: Some("sk_live_rotated_999999".to_owned()),
            allowed_hosts: None,
            allowed_methods: None,
            attach_mode: None,
            attach_name: None,
            attach_prefix: None,
            daily_limit: None,
            description: None,
            service: None,
            scope: None,
            project_id: None,
            folder_path: None,
            env_allowed: None,
        });
        assert!(rotated.is_ok());
        assert_eq!(
            store
                .reveal_key(&updated.meta.id)
                .ok()
                .as_deref()
                .map(String::as_str),
            Some("sk_live_rotated_999999")
        );

        // Plaintext must never appear on disk
        let raw = fs::read_to_string(dir.join("api-keys.json")).unwrap_or_default();
        assert!(!raw.contains("sk_live_original_secret_value"));
        assert!(!raw.contains("sk_live_rotated_999999"));

        // Negative controls: traversal in folder_path and unknown key
        assert!(matches!(
            store.update_key(UpdateApiKeyParams {
                id_or_name: updated.meta.id.clone(),
                name: None,
                env_var: None,
                new_secret: None,
                allowed_hosts: None,
                allowed_methods: None,
                attach_mode: None,
                attach_name: None,
                attach_prefix: None,
                daily_limit: None,
                description: None,
                service: None,
                scope: Some("folder".to_owned()),
                project_id: None,
                folder_path: Some("../bad".to_owned()),
                env_allowed: None,
            }),
            Err(ApiKeyError::InvalidArg(_))
        ));
        assert!(matches!(
            store.reveal_key("nonexistent"),
            Err(ApiKeyError::NotFound(_))
        ));

        let _ = fs::remove_dir_all(&dir);
    }
}
