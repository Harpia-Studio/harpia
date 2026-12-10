use std::fs;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use harpia_protocol::{AddApiKeyParams, ApiKeyAttachMode, ApiKeyMeta};
use serde::{Deserialize, Serialize};
use thiserror::Error;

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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredApiKey {
    meta: ApiKeyMeta,
    sealed_value: String,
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
        let name = params.name.trim().to_owned();
        let env_var = params.env_var.trim().to_owned();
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
        if params.secret_value.trim().is_empty() {
            return Err(ApiKeyError::InvalidArg(
                "secret_value cannot be empty".to_owned(),
            ));
        }
        if params.allowed_hosts.is_empty() {
            return Err(ApiKeyError::InvalidArg(
                "at least one allowed_host is required".to_owned(),
            ));
        }
        let mut allowed_hosts = Vec::with_capacity(params.allowed_hosts.len());
        for h in &params.allowed_hosts {
            allowed_hosts.push(validate_allowed_host(h)?);
        }
        let raw_methods = params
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

        let attach_mode = params.attach_mode.unwrap_or(ApiKeyAttachMode::Header);
        let attach_name = validate_http_token(
            params.attach_name.as_deref().unwrap_or("Authorization"),
            "attach_name",
        )?;
        let attach_prefix = match params.attach_prefix.as_deref() {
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
        let daily_limit = params.daily_limit.unwrap_or(500);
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

        let aad = format!("api-key:{id}:{env_var}");
        let sealed_value = self.sealer.seal_in_domain(
            params.secret_value.as_bytes(),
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
            meta: meta.clone(),
            sealed_value,
        };
        if let Some(idx) = existing_idx {
            file.keys[idx] = stored;
        } else {
            file.keys.push(stored);
        }
        self.save_unlocked(&file)?;
        Ok(meta)
    }

    pub fn list_keys(&self) -> Result<Vec<ApiKeyMeta>, ApiKeyError> {
        let _guard = self.lock.lock().map_err(|_| ApiKeyError::LockPoisoned)?;
        let file = self.load_unlocked()?;
        Ok(file.keys.into_iter().map(|k| k.meta).collect())
    }

    pub fn delete_key(&self, id: &str) -> Result<bool, ApiKeyError> {
        let _guard = self.lock.lock().map_err(|_| ApiKeyError::LockPoisoned)?;
        let mut file = self.load_unlocked()?;
        let before = file.keys.len();
        file.keys.retain(|k| k.meta.id != id);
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
}
