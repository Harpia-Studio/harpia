//! Phase 10.1: External Chromium CDP launcher detection, DNS-rebinding & bearer-token
//! `CdpWsProxy` guard, URL navigation policy, AX/DOM password masker, and per-worktree sessions.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use harpia_protocol::{
    BrowserProfileKind, BrowserSessionInfo, BrowserSnapshotNode, CdpProxyCheckResult,
    ChromiumBinaryInfo, CreateBrowserSessionParams,
};
use thiserror::Error;

pub const MAX_SNAPSHOT_DEPTH: usize = 64;

#[derive(Debug, Error)]
pub enum BrowserError {
    #[error("invalid argument: {0}")]
    InvalidArg(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("policy denied: {0}")]
    PolicyDenied(String),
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
    let len_eq = a.len() == b.len();
    let max_len = a.len().max(b.len());
    let mut diff = 0u8;
    for i in 0..max_len {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        diff |= x ^ y;
    }
    len_eq && diff == 0
}

fn is_loopback_host_header(host: &str) -> bool {
    let lower = host.trim().to_ascii_lowercase();
    if lower == "localhost" || lower == "127.0.0.1" || lower == "[::1]" {
        return true;
    }
    for prefix in ["localhost:", "127.0.0.1:", "[::1]:"] {
        if let Some(p) = lower.strip_prefix(prefix) {
            return !p.is_empty()
                && p.bytes().all(|b| b.is_ascii_digit())
                && p.parse::<u16>().is_ok_and(|port| port != 0);
        }
    }
    false
}

/// Validates an incoming loopback `CdpWsProxy` HTTP/WebSocket upgrade request against
/// DNS rebinding (`Host` + strict `Origin`) and constant-time bearer token authentication.
pub fn validate_cdp_proxy_request(
    host_header: Option<&str>,
    origin_header: Option<&str>,
    authorization_header: Option<&str>,
    expected_bearer_token: &str,
) -> CdpProxyCheckResult {
    let Some(host) = host_header else {
        return CdpProxyCheckResult {
            allowed: false,
            reason: "missing Host header".to_owned(),
        };
    };
    if !is_loopback_host_header(host) {
        return CdpProxyCheckResult {
            allowed: false,
            reason: format!("non-loopback Host header '{host}' rejected (DNS rebinding guard)"),
        };
    }
    if let Some(origin) = origin_header {
        let trimmed = origin.trim();
        let rest = trimmed
            .strip_prefix("http://")
            .or_else(|| trimmed.strip_prefix("https://"));
        let valid_origin = rest.is_some_and(|r| {
            !r.contains('/')
                && !r.contains('?')
                && !r.contains('#')
                && !r.contains('@')
                && !r.chars().any(char::is_whitespace)
                && is_loopback_host_header(r)
        });
        if !valid_origin {
            return CdpProxyCheckResult {
                allowed: false,
                reason: format!("cross-origin or malformed Origin header '{trimmed}' rejected"),
            };
        }
    }
    let expected_clean = expected_bearer_token.trim();
    if expected_clean.is_empty() {
        return CdpProxyCheckResult {
            allowed: false,
            reason: "server bearer token is not configured".to_owned(),
        };
    }
    let presented = authorization_header
        .and_then(|h| h.trim().strip_prefix("Bearer "))
        .map(str::trim)
        .unwrap_or("");
    if !constant_time_eq(presented.as_bytes(), expected_clean.as_bytes()) {
        return CdpProxyCheckResult {
            allowed: false,
            reason: "missing or invalid Bearer token".to_owned(),
        };
    }
    CdpProxyCheckResult {
        allowed: true,
        reason: "loopback CDP proxy request authenticated".to_owned(),
    }
}

fn fold_confusable_char(c: char) -> char {
    match c {
        // Fullwidth ASCII letters and digits
        '\u{FF10}'..='\u{FF19}' => char::from_u32((c as u32) - 0xFF10 + ('0' as u32)).unwrap_or(c),
        '\u{FF21}'..='\u{FF3A}' => char::from_u32((c as u32) - 0xFF21 + ('A' as u32)).unwrap_or(c),
        '\u{FF41}'..='\u{FF5A}' => char::from_u32((c as u32) - 0xFF41 + ('a' as u32)).unwrap_or(c),
        // Common Cyrillic & Greek homoglyphs
        '\u{0410}' | '\u{0430}' | '\u{0391}' | '\u{03B1}' => 'a',
        '\u{0412}' | '\u{0392}' => 'b',
        '\u{0421}' | '\u{0441}' | '\u{03F2}' => 'c',
        '\u{0415}' | '\u{0435}' | '\u{0395}' | '\u{03B5}' => 'e',
        '\u{041D}' | '\u{0397}' => 'h',
        '\u{0406}' | '\u{0456}' | '\u{0399}' | '\u{03B9}' => 'i',
        '\u{0408}' | '\u{0458}' => 'j',
        '\u{041A}' | '\u{043A}' | '\u{039A}' | '\u{03BA}' => 'k',
        '\u{041C}' | '\u{039C}' => 'm',
        '\u{041E}' | '\u{043E}' | '\u{039F}' | '\u{03BF}' => 'o',
        '\u{0420}' | '\u{0440}' | '\u{03A1}' | '\u{03C1}' => 'p',
        '\u{0405}' | '\u{0455}' => 's',
        '\u{0422}' | '\u{03A4}' => 't',
        '\u{0425}' | '\u{0445}' | '\u{03A7}' | '\u{03C7}' => 'x',
        '\u{0423}' | '\u{0443}' | '\u{03A5}' | '\u{03C5}' => 'y',
        other => other,
    }
}

fn is_forbidden_ssrf_host(authority: &str) -> bool {
    // Reject percent-encoding or non-ASCII confusables in host authorities.
    if authority.contains('%') || !authority.is_ascii() {
        return true;
    }
    let host_only = if let Some(rest) = authority.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        authority.split(':').next().unwrap_or("")
    };
    let host = host_only.trim_end_matches('.');
    if host.is_empty() {
        return true;
    }
    if host == "metadata.google.internal"
        || host == "metadata"
        || host.ends_with(".internal")
        || host == "0.0.0.0"
        || host == "::"
    {
        return true;
    }
    // Reject obfuscated IPv4 encodings: integer, hex (`0x`), octal (`0...`), mixed-radix,
    // or 2-/3-part shorthand decimal IPv4 (e.g. `169.254.43518`, `127.1`, `169.0xfe.169.254`).
    let segments: Vec<&str> = host.split('.').collect();
    let looks_numeric_ipv4 = !segments.is_empty()
        && segments.len() <= 4
        && segments.iter().all(|seg| {
            !seg.is_empty()
                && (seg.chars().all(|c| c.is_ascii_digit())
                    || seg
                        .strip_prefix("0x")
                        .is_some_and(|h| !h.is_empty() && h.chars().all(|c| c.is_ascii_hexdigit())))
        });
    if looks_numeric_ipv4 {
        let has_hex_or_octal = segments
            .iter()
            .any(|seg| seg.starts_with("0x") || (seg.len() > 1 && seg.starts_with('0')));
        if has_hex_or_octal || segments.len() < 4 {
            return true;
        }
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        match ip {
            std::net::IpAddr::V4(v4) => {
                return v4.is_unspecified() || v4.is_link_local() || v4.is_broadcast();
            }
            std::net::IpAddr::V6(v6) => {
                if let Some(mapped) = v6.to_ipv4_mapped().or_else(|| v6.to_ipv4()) {
                    return mapped.is_unspecified()
                        || mapped.is_link_local()
                        || mapped.is_broadcast();
                }
                let seg0 = v6.segments()[0];
                let is_link_local_v6 = (seg0 & 0xffc0) == 0xfe80;
                let is_aws_imds_v6 = v6.segments() == [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254];
                return v6.is_unspecified() || is_link_local_v6 || is_aws_imds_v6;
            }
        }
    }
    false
}

/// Validates a browser navigation URL, blocking `file://`, `javascript:`, `chrome://`, `data:`,
/// embedded userinfo (`user:pass@`), whitespace/control chars, empty hosts, cloud IMDS/SSRF
/// targets (`169.254.169.254`, `0.0.0.0`, obfuscated IPs), and `doc-preview://..` (incl. `%2e`).
pub fn validate_browser_url(raw: &str) -> Result<String, BrowserError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
    {
        return Err(BrowserError::InvalidArg(
            "browser URL is empty or contains invalid characters".to_owned(),
        ));
    }
    if trimmed.eq_ignore_ascii_case("about:blank") {
        return Ok("about:blank".to_owned());
    }
    let lower = trimmed.to_ascii_lowercase();
    if let Some(rest) = lower
        .strip_prefix("http://")
        .or_else(|| lower.strip_prefix("https://"))
    {
        let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
        if authority.is_empty() || authority.contains('@') {
            return Err(BrowserError::PolicyDenied(
                "browser URL has empty authority or embedded credentials".to_owned(),
            ));
        }
        if is_forbidden_ssrf_host(authority) {
            return Err(BrowserError::PolicyDenied(format!(
                "browser URL targets a forbidden metadata/unspecified/obfuscated host '{authority}'"
            )));
        }
        return Ok(trimmed.to_owned());
    }
    if let Some(rest) = lower.strip_prefix("doc-preview://") {
        if rest.is_empty()
            || rest.contains("..")
            || rest.contains("%2e")
            || rest.contains("%2f")
            || rest.contains("%5c")
        {
            return Err(BrowserError::PolicyDenied(
                "invalid doc-preview:// URL".to_owned(),
            ));
        }
        return Ok(trimmed.to_owned());
    }
    Err(BrowserError::PolicyDenied(format!(
        "unsupported or unsafe browser URL scheme in '{trimmed}'"
    )))
}

fn normalize_sensitive_label(s: &str) -> String {
    s.chars()
        .filter(|&c| {
            !matches!(
                c,
                '\u{00AD}'
                    | '\u{200B}'..='\u{200F}'
                    | '\u{202A}'..='\u{202E}'
                    | '\u{2060}'..='\u{206F}'
                    | '\u{FEFF}'
            )
        })
        .map(fold_confusable_char)
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

fn is_sensitive_field(role: &str, name: &str) -> bool {
    let r = normalize_sensitive_label(role);
    let n = normalize_sensitive_label(name);
    const KEYWORDS: &[&str] = &[
        "password",
        "passcode",
        "passphrase",
        "secret",
        "otp",
        "cvv",
        "cvc",
        "apikey",
        "token",
        "credential",
        "privatekey",
        "authorization",
        "bearer",
    ];
    r.contains("password") || KEYWORDS.iter().any(|k| n.contains(k))
}

fn mask_snapshot_inner(
    node: &BrowserSnapshotNode,
    ancestor_masked: bool,
    depth: usize,
) -> BrowserSnapshotNode {
    let masked = ancestor_masked || node.masked || is_sensitive_field(&node.role, &node.name);
    let value = if masked {
        node.value.as_ref().map(|_| "********".to_owned())
    } else {
        node.value.clone()
    };
    let name = if ancestor_masked && !node.name.is_empty() {
        "********".to_owned()
    } else {
        node.name.clone()
    };
    let children = if depth >= MAX_SNAPSHOT_DEPTH {
        Vec::new()
    } else {
        node.children
            .iter()
            .map(|c| mask_snapshot_inner(c, masked, depth + 1))
            .collect()
    };
    BrowserSnapshotNode {
        role: node.role.clone(),
        name,
        value,
        masked,
        children,
    }
}

/// Recursively masks password and sensitive credential fields (propagating mask down to
/// descendant text nodes, with a hard depth cap of `MAX_SNAPSHOT_DEPTH`).
pub fn mask_snapshot_node(node: &BrowserSnapshotNode) -> BrowserSnapshotNode {
    mask_snapshot_inner(node, false, 0)
}

/// Detects installed external Chromium/Chrome binaries without executing them.
pub fn detect_chromium_binaries() -> Vec<ChromiumBinaryInfo> {
    let candidates: &[(&str, &str)] = &[
        ("google-chrome", "google-chrome"),
        ("google-chrome-stable", "google-chrome-stable"),
        ("chromium", "chromium"),
        ("chromium-browser", "chromium-browser"),
        ("brave-browser", "brave-browser"),
    ];
    let path_var = std::env::var_os("PATH").unwrap_or_default();
    let mut found = Vec::new();
    for (name, bin) in candidates {
        for dir in std::env::split_paths(&path_var) {
            let full: PathBuf = dir.join(bin);
            if full.is_file() {
                found.push(ChromiumBinaryInfo {
                    name: (*name).to_owned(),
                    path: full.display().to_string(),
                });
                break;
            }
        }
    }
    found
}

pub struct BrowserSessionManager {
    sessions: Mutex<HashMap<String, BrowserSessionInfo>>,
}

impl Default for BrowserSessionManager {
    fn default() -> Self {
        Self::new()
    }
}

impl BrowserSessionManager {
    pub fn new() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
        }
    }

    pub fn create_session(
        &self,
        params: CreateBrowserSessionParams,
    ) -> Result<BrowserSessionInfo, BrowserError> {
        let ws_id = params.workspace_id.trim().to_owned();
        if ws_id.is_empty() {
            return Err(BrowserError::InvalidArg(
                "workspace_id cannot be empty".to_owned(),
            ));
        }
        let initial_url = match params.initial_url.as_deref() {
            Some(u) => validate_browser_url(u)?,
            None => "about:blank".to_owned(),
        };
        let id = format!("brw-{}", uuid::Uuid::new_v4().simple());
        let info = BrowserSessionInfo {
            id: id.clone(),
            workspace_id: ws_id,
            profile_kind: params.profile_kind.unwrap_or(BrowserProfileKind::Isolated),
            current_url: initial_url,
            cdp_ws_url: format!("ws://127.0.0.1:9222/devtools/browser/{id}"),
            disable_non_proxied_udp: true,
            trust_localhost_self_signed: params.trust_localhost_self_signed.unwrap_or(false),
            created_at_ms: now_ms(),
        };
        let mut guard = self
            .sessions
            .lock()
            .map_err(|_| BrowserError::LockPoisoned)?;
        guard.insert(id, info.clone());
        Ok(info)
    }

    pub fn navigate(
        &self,
        session_id: &str,
        url: &str,
    ) -> Result<BrowserSessionInfo, BrowserError> {
        let safe_url = validate_browser_url(url)?;
        let mut guard = self
            .sessions
            .lock()
            .map_err(|_| BrowserError::LockPoisoned)?;
        let sess = guard
            .get_mut(session_id)
            .ok_or_else(|| BrowserError::NotFound(format!("browser session '{session_id}'")))?;
        sess.current_url = safe_url;
        Ok(sess.clone())
    }

    pub fn list_sessions(&self) -> Result<Vec<BrowserSessionInfo>, BrowserError> {
        let guard = self
            .sessions
            .lock()
            .map_err(|_| BrowserError::LockPoisoned)?;
        let mut out: Vec<BrowserSessionInfo> = guard.values().cloned().collect();
        out.sort_by_key(|s| s.created_at_ms);
        Ok(out)
    }

    pub fn close_session(&self, session_id: &str) -> Result<bool, BrowserError> {
        let mut guard = self
            .sessions
            .lock()
            .map_err(|_| BrowserError::LockPoisoned)?;
        Ok(guard.remove(session_id).is_some())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cdp_proxy_guard_url_policy_and_password_masking_fail_closed() {
        let tok = "cdp_secret_bearer_token_1234";
        // Negative controls: DNS rebinding, Origin with path, Origin: null, port 0, wrong bearer
        assert!(!validate_cdp_proxy_request(None, None, Some("Bearer x"), tok).allowed);
        assert!(
            !validate_cdp_proxy_request(
                Some("evil.com:9222"),
                None,
                Some("Bearer cdp_secret_bearer_token_1234"),
                tok
            )
            .allowed
        );
        assert!(
            !validate_cdp_proxy_request(
                Some("127.0.0.1:9222"),
                Some("http://localhost/evil"),
                Some("Bearer cdp_secret_bearer_token_1234"),
                tok
            )
            .allowed
        );
        assert!(
            !validate_cdp_proxy_request(
                Some("127.0.0.1:9222"),
                Some("null"),
                Some("Bearer cdp_secret_bearer_token_1234"),
                tok
            )
            .allowed
        );
        assert!(
            !validate_cdp_proxy_request(
                Some("localhost:0"),
                None,
                Some("Bearer cdp_secret_bearer_token_1234"),
                tok
            )
            .allowed
        );
        assert!(
            validate_cdp_proxy_request(
                Some("127.0.0.1:9222"),
                Some("http://localhost:4173"),
                Some("Bearer cdp_secret_bearer_token_1234"),
                tok
            )
            .allowed
        );

        // Dangerous URL schemes, userinfo, empty host, doc-preview traversal rejected
        for bad in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "chrome://settings",
            "data:text/html,hi",
            "https://user:secret@evil.com",
            "http://",
            "doc-preview://../../etc/passwd",
            "doc-preview://%2e%2e/%2e%2e/etc/passwd",
            "http://169.254.169.254/latest/meta-data/",
            "http://0.0.0.0/",
            "http://[::]/",
            "http://metadata.google.internal/",
            "http://2852039166/",
            "http://0xa9fea9fe/",
            "http://0251.0376.0251.0376/",
            "http://169.254.43518/",
            "http://169.0xfe.169.254/",
            "http://[::ffff:169.254.169.254]/",
            "http://[fd00:ec2::254]/",
            "http://169.254.169%2e254/",
        ] {
            assert!(
                validate_browser_url(bad).is_err(),
                "expected rejected: {bad}"
            );
        }
        assert!(validate_browser_url("https://getharpia.dev").is_ok());

        // Password masking propagates down to child StaticText nodes and catches api_key & zero-width
        let tree = BrowserSnapshotNode {
            role: "form".to_owned(),
            name: "Login".to_owned(),
            value: None,
            masked: false,
            children: vec![
                BrowserSnapshotNode {
                    role: "textbox".to_owned(),
                    name: "api_key".to_owned(),
                    value: Some("sk-secret-123".to_owned()),
                    masked: false,
                    children: vec![],
                },
                BrowserSnapshotNode {
                    role: "textbox".to_owned(),
                    name: "Pass\u{200B}word".to_owned(),
                    value: Some("hunter2".to_owned()),
                    masked: false,
                    children: vec![BrowserSnapshotNode {
                        role: "StaticText".to_owned(),
                        name: "hunter2".to_owned(),
                        value: Some("hunter2".to_owned()),
                        masked: false,
                        children: vec![],
                    }],
                },
                BrowserSnapshotNode {
                    role: "textbox".to_owned(),
                    name: "P\u{0430}ssword".to_owned(),
                    value: Some("cyrillic-secret".to_owned()),
                    masked: false,
                    children: vec![],
                },
            ],
        };
        let masked = mask_snapshot_node(&tree);
        assert_eq!(masked.children[0].value.as_deref(), Some("********"));
        assert!(masked.children[0].masked);
        assert_eq!(masked.children[1].value.as_deref(), Some("********"));
        assert_eq!(masked.children[1].children[0].name, "********");
        assert_eq!(
            masked.children[1].children[0].value.as_deref(),
            Some("********")
        );
        assert_eq!(masked.children[2].value.as_deref(), Some("********"));
        assert!(masked.children[2].masked);
    }
}
