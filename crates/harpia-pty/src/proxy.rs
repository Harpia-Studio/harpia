use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const MAX_HEADER_BYTES: usize = 32 * 1024;
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(5);
const UPSTREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const LABEL_SUFFIX: &str = ".harpia.localhost";

#[derive(Debug, Error)]
pub enum ProxyError {
    #[error("invalid worktree label '{0}' (must be 1..=63 lowercase ASCII alphanumeric/hyphen)")]
    InvalidLabel(String),
    #[error("invalid target port {0} (must be 1024..=65535 and not the proxy port)")]
    InvalidTargetPort(u16),
    #[error("worktree label '{0}' is already owned by another workspace")]
    LabelOwnedByOtherWorkspace(String),
    #[error("proxy listener is already bound")]
    AlreadyBound,
    #[error("proxy mutex poisoned")]
    LockPoisoned,
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeProxyRoute {
    pub label: String,
    pub workspace_id: String,
    pub target_port: u16,
    pub proxy_url: Option<String>,
}

/// Validates DNS-safe lowercase worktree label for `<label>.harpia.localhost`.
pub fn validate_worktree_label(label: &str) -> Result<String, ProxyError> {
    let trimmed = label.trim().to_ascii_lowercase();
    if trimmed.is_empty()
        || trimmed.len() > 63
        || trimmed.starts_with('-')
        || trimmed.ends_with('-')
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err(ProxyError::InvalidLabel(label.to_owned()));
    }
    Ok(trimmed)
}

/// Parses `Host: <label>.harpia.localhost[:<port>]` into `<label>`.
pub fn parse_label_from_host_header(host: &str) -> Option<String> {
    let trimmed = host.trim().to_ascii_lowercase();
    let without_port = trimmed
        .rsplit_once(':')
        .filter(|(_, port)| port.bytes().all(|b| b.is_ascii_digit()) && !port.is_empty())
        .map(|(h, _)| h)
        .unwrap_or(trimmed.as_str());
    let label = without_port.strip_suffix(LABEL_SUFFIX)?;
    validate_worktree_label(label).ok()
}

struct ParsedHttpHead {
    host: String,
    is_websocket_upgrade: bool,
    rewritten: Vec<u8>,
}

/// Strictly parses an HTTP/1.1 request head per RFC 9112:
/// - Rejects bare `\n`, bare `\r`, NUL bytes, obs-fold, whitespace before `:`, and duplicate `Host` headers.
/// - Rewrites `Host:` to `127.0.0.1:<target_port>`.
/// - For non-WebSocket requests, forces `Connection: close` so keep-alive / pipelining cannot bypass routing.
fn parse_and_rewrite_http_head(raw_head: &[u8], target_port: u16) -> Option<ParsedHttpHead> {
    if raw_head.contains(&0) {
        return None;
    }
    let head_str = std::str::from_utf8(raw_head).ok()?;
    let mut lines = head_str.split("\r\n");
    let request_line = lines.next()?;
    if request_line.is_empty()
        || request_line.contains('\r')
        || request_line.contains('\n')
        || request_line.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return None;
    }
    // Reject CONNECT tunneling and HTTP/2 cleartext preface (PRI)
    let method = request_line.split(' ').next().unwrap_or("");
    if method.eq_ignore_ascii_case("CONNECT") || method.eq_ignore_ascii_case("PRI") {
        return None;
    }

    let mut host: Option<String> = None;
    let mut origin: Option<String> = None;
    let mut is_upgrade_ws = false;
    let mut has_conn_upgrade = false;
    let mut has_transfer_encoding = false;
    let mut content_length_count: usize = 0;
    let mut headers: Vec<(&str, &str)> = Vec::new();

    for line in lines {
        // Reject empty lines, bare CR/LF smuggling, and obs-fold continuation lines
        if line.is_empty()
            || line.contains('\r')
            || line.contains('\n')
            || line.starts_with(' ')
            || line.starts_with('\t')
        {
            return None;
        }
        let (name, value) = line.split_once(':')?;
        // RFC 9112 §5.1: no whitespace allowed between field-name and colon
        if name.is_empty()
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.'))
        {
            return None;
        }
        let val_trimmed = value.trim();
        if name.eq_ignore_ascii_case("host") {
            if host.is_some() {
                // Duplicate Host header -> fail closed
                return None;
            }
            host = Some(val_trimmed.to_owned());
            continue;
        }
        if name.eq_ignore_ascii_case("origin") {
            if origin.is_some() {
                return None;
            }
            origin = Some(val_trimmed.to_owned());
        }
        if name.eq_ignore_ascii_case("transfer-encoding") {
            has_transfer_encoding = true;
        }
        if name.eq_ignore_ascii_case("content-length") {
            content_length_count = content_length_count.saturating_add(1);
            if val_trimmed.is_empty() || !val_trimmed.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
        }
        if name.eq_ignore_ascii_case("upgrade") && val_trimmed.eq_ignore_ascii_case("websocket") {
            is_upgrade_ws = true;
        }
        if name.eq_ignore_ascii_case("connection")
            && val_trimmed
                .split(',')
                .any(|tok| tok.trim().eq_ignore_ascii_case("upgrade"))
        {
            has_conn_upgrade = true;
        }
        headers.push((name, val_trimmed));
    }

    // RFC 9112 §6.3 anti-smuggling: reject TE+CL conflicts and duplicate Content-Length headers.
    if (has_transfer_encoding && content_length_count > 0) || content_length_count > 1 {
        return None;
    }

    let host = host?;
    let is_websocket_upgrade = is_upgrade_ws && has_conn_upgrade;
    if is_websocket_upgrade && let Some(ref orig) = origin {
        let lower = orig.to_ascii_lowercase();
        let rest = lower
            .strip_prefix("http://")
            .or_else(|| lower.strip_prefix("https://"))?;
        if rest.contains('/')
            || rest.contains('@')
            || rest.contains('?')
            || rest.contains('#')
            || rest.chars().any(|c| c.is_whitespace() || c.is_control())
        {
            return None;
        }
        let (host_part, port_opt) = if let Some(after_bracket) = rest.strip_prefix("[::1]") {
            if after_bracket.is_empty() {
                ("[::1]", None)
            } else {
                let p = after_bracket.strip_prefix(':')?;
                ("[::1]", Some(p))
            }
        } else if let Some((h, p)) = rest.split_once(':') {
            (h, Some(p))
        } else {
            (rest, None)
        };
        if let Some(port) = port_opt
            && (port.is_empty()
                || !port.bytes().all(|b| b.is_ascii_digit())
                || !port.parse::<u16>().is_ok_and(|p| p > 0))
        {
            return None;
        }
        let is_local = host_part == "localhost"
            || host_part == "127.0.0.1"
            || host_part == "[::1]"
            || host_part
                .strip_suffix(".harpia.localhost")
                .is_some_and(|lbl| validate_worktree_label(lbl).is_ok());
        if !is_local {
            return None;
        }
    }

    let mut out = String::with_capacity(head_str.len() + 64);
    out.push_str(request_line);
    out.push_str("\r\n");
    out.push_str(&format!("Host: 127.0.0.1:{target_port}\r\n"));

    for (name, val) in headers {
        if !is_websocket_upgrade
            && (name.eq_ignore_ascii_case("connection")
                || name.eq_ignore_ascii_case("keep-alive")
                || name.eq_ignore_ascii_case("upgrade")
                || name.eq_ignore_ascii_case("http2-settings")
                || name.to_ascii_lowercase().starts_with("sec-websocket-"))
        {
            continue;
        }
        out.push_str(name);
        out.push_str(": ");
        out.push_str(val);
        out.push_str("\r\n");
    }
    if !is_websocket_upgrade {
        out.push_str("Connection: close\r\n");
    }
    out.push_str("\r\n");

    Some(ParsedHttpHead {
        host,
        is_websocket_upgrade,
        rewritten: out.into_bytes(),
    })
}

#[derive(Debug, Clone)]
pub struct LocalhostWorktreeLabelProxy {
    routes: Arc<RwLock<HashMap<String, (String, u16)>>>,
    listen_port: Arc<RwLock<Option<u16>>>,
}

impl Default for LocalhostWorktreeLabelProxy {
    fn default() -> Self {
        Self::new()
    }
}

impl LocalhostWorktreeLabelProxy {
    pub fn new() -> Self {
        Self {
            routes: Arc::new(RwLock::new(HashMap::new())),
            listen_port: Arc::new(RwLock::new(None)),
        }
    }

    pub fn listen_port(&self) -> Option<u16> {
        self.listen_port.read().ok().and_then(|p| *p)
    }

    pub fn register_route(
        &self,
        label: &str,
        workspace_id: &str,
        target_port: u16,
    ) -> Result<WorktreeProxyRoute, ProxyError> {
        let norm_label = validate_worktree_label(label)?;
        let bound_port = self.listen_port();
        if target_port < 1024 || bound_port == Some(target_port) {
            return Err(ProxyError::InvalidTargetPort(target_port));
        }
        let mut guard = self.routes.write().map_err(|_| ProxyError::LockPoisoned)?;
        if let Some((owner, _)) = guard.get(&norm_label)
            && owner != workspace_id
        {
            return Err(ProxyError::LabelOwnedByOtherWorkspace(norm_label));
        }
        guard.insert(norm_label.clone(), (workspace_id.to_owned(), target_port));
        Ok(WorktreeProxyRoute {
            proxy_url: bound_port.map(|port| format!("http://{norm_label}{LABEL_SUFFIX}:{port}")),
            label: norm_label,
            workspace_id: workspace_id.to_owned(),
            target_port,
        })
    }

    pub fn unregister_route(
        &self,
        label: &str,
        workspace_id: Option<&str>,
    ) -> Result<bool, ProxyError> {
        let norm_label = validate_worktree_label(label)?;
        let mut guard = self.routes.write().map_err(|_| ProxyError::LockPoisoned)?;
        if let Some(expected_ws) = workspace_id
            && let Some((owner, _)) = guard.get(&norm_label)
            && owner != expected_ws
        {
            return Err(ProxyError::LabelOwnedByOtherWorkspace(norm_label));
        }
        Ok(guard.remove(&norm_label).is_some())
    }

    pub fn unregister_workspace_routes(&self, workspace_id: &str) -> Result<usize, ProxyError> {
        let mut guard = self.routes.write().map_err(|_| ProxyError::LockPoisoned)?;
        let before = guard.len();
        guard.retain(|_, (owner, _)| owner != workspace_id);
        Ok(before.saturating_sub(guard.len()))
    }

    pub fn list_routes(&self) -> Result<Vec<WorktreeProxyRoute>, ProxyError> {
        let guard = self.routes.read().map_err(|_| ProxyError::LockPoisoned)?;
        let listen = self.listen_port();
        let mut list: Vec<WorktreeProxyRoute> = guard
            .iter()
            .map(|(label, (ws_id, target_port))| WorktreeProxyRoute {
                label: label.clone(),
                workspace_id: ws_id.clone(),
                target_port: *target_port,
                proxy_url: listen.map(|port| format!("http://{label}{LABEL_SUFFIX}:{port}")),
            })
            .collect();
        list.sort_by(|a, b| a.label.cmp(&b.label));
        Ok(list)
    }

    /// Starts a real loopback-only TCP reverse proxy (`127.0.0.1:<port>`) supporting
    /// HTTP/1.1 (`Connection: close` per request) and WebSocket upgrades with strict `Host:` rewrite.
    pub async fn bind_loopback(&self, port: u16) -> Result<SocketAddr, ProxyError> {
        {
            let guard = self
                .listen_port
                .read()
                .map_err(|_| ProxyError::LockPoisoned)?;
            if guard.is_some() {
                return Err(ProxyError::AlreadyBound);
            }
        }
        let listener = TcpListener::bind(("127.0.0.1", port)).await?;
        let local_addr = listener.local_addr()?;
        let bound_port = local_addr.port();
        {
            let mut guard = self
                .listen_port
                .write()
                .map_err(|_| ProxyError::LockPoisoned)?;
            if guard.is_some() {
                return Err(ProxyError::AlreadyBound);
            }
            *guard = Some(bound_port);
        }
        let routes = Arc::clone(&self.routes);
        let conn_limit = Arc::new(tokio::sync::Semaphore::new(128));
        tokio::spawn(async move {
            while let Ok((client, _)) = listener.accept().await {
                let Ok(permit) = Arc::clone(&conn_limit).try_acquire_owned() else {
                    drop(client);
                    continue;
                };
                let routes_clone = Arc::clone(&routes);
                tokio::spawn(async move {
                    let _permit = permit;
                    let _ = handle_proxy_connection(client, routes_clone, bound_port).await;
                });
            }
        });
        Ok(local_addr)
    }
}

async fn handle_proxy_connection(
    mut client: TcpStream,
    routes: Arc<RwLock<HashMap<String, (String, u16)>>>,
    proxy_port: u16,
) -> Result<(), std::io::Error> {
    let mut buf = Vec::with_capacity(2048);
    let mut tmp = [0u8; 2048];
    let read_res = tokio::time::timeout(HEADER_READ_TIMEOUT, async {
        loop {
            let n = client.read(&mut tmp).await?;
            if n == 0 {
                return Ok::<Option<usize>, std::io::Error>(None);
            }
            buf.extend_from_slice(&tmp[..n]);
            if let Some(pos) = find_header_end(&buf) {
                return Ok(Some(pos));
            }
            if buf.len() > MAX_HEADER_BYTES {
                let _ = client
                    .write_all(
                        b"HTTP/1.1 431 Request Header Fields Too Large\r\nConnection: close\r\n\r\n",
                    )
                    .await;
                return Ok(None);
            }
        }
    })
    .await;

    let head_end = match read_res {
        Ok(Ok(Some(pos))) => pos,
        Ok(Ok(None)) => return Ok(()),
        Ok(Err(err)) => return Err(err),
        Err(_) => {
            let _ = client
                .write_all(b"HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n")
                .await;
            return Ok(());
        }
    };

    let raw_head = &buf[..head_end];
    let leftover = &buf[head_end + 4..];

    // Preliminary strict parse (port 0 placeholder until route lookup) to extract validated Host
    let Some(prelim) = parse_and_rewrite_http_head(raw_head, 0) else {
        let _ = client
            .write_all(
                b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\nmalformed HTTP headers",
            )
            .await;
        return Ok(());
    };

    let Some(label) = parse_label_from_host_header(&prelim.host) else {
        let _ = client
            .write_all(
                b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\ninvalid harpia.localhost host",
            )
            .await;
        return Ok(());
    };

    let target_port = routes
        .read()
        .ok()
        .and_then(|map| map.get(&label).map(|(_, p)| *p));
    let Some(target_port) = target_port else {
        let _ = client
            .write_all(b"HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\nunknown worktree label")
            .await;
        return Ok(());
    };

    if target_port == proxy_port {
        let _ = client
            .write_all(
                b"HTTP/1.1 508 Loop Detected\r\nConnection: close\r\n\r\nproxy loop detected",
            )
            .await;
        return Ok(());
    }

    let Some(parsed) = parse_and_rewrite_http_head(raw_head, target_port) else {
        let _ = client
            .write_all(
                b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\nmalformed HTTP headers",
            )
            .await;
        return Ok(());
    };

    let upstream_res = tokio::time::timeout(UPSTREAM_CONNECT_TIMEOUT, async {
        match TcpStream::connect(("127.0.0.1", target_port)).await {
            Ok(s) => Ok(s),
            Err(_) => TcpStream::connect(("::1", target_port)).await,
        }
    })
    .await;

    let mut upstream = match upstream_res {
        Ok(Ok(s)) => s,
        _ => {
            let _ = client
                .write_all(
                    b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\nupstream unavailable",
                )
                .await;
            return Ok(());
        }
    };

    upstream.write_all(&parsed.rewritten).await?;
    if !leftover.is_empty() {
        upstream.write_all(leftover).await?;
    }

    if parsed.is_websocket_upgrade {
        let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
    } else {
        // Single-request HTTP/1.1 with Connection: close -> copy response back and close cleanly
        let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
    }
    Ok(())
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_labels_and_blocks_header_smuggling() {
        assert_eq!(
            parse_label_from_host_header("feat-auth.harpia.localhost:4100"),
            Some("feat-auth".to_owned())
        );
        assert_eq!(parse_label_from_host_header("evil.example.com"), None);

        // Bare LF smuggling must be rejected
        let smuggled = b"GET / HTTP/1.1\r\nX-Pad: 1\nHost: evil.com\r\nHost: feat.harpia.localhost";
        assert!(parse_and_rewrite_http_head(smuggled, 3000).is_none());

        // CONNECT tunneling & TE+CL smuggling & duplicate Content-Length must be rejected
        assert!(
            parse_and_rewrite_http_head(
                b"CONNECT evil.com:443 HTTP/1.1\r\nHost: feat.harpia.localhost",
                3000
            )
            .is_none()
        );
        assert!(
            parse_and_rewrite_http_head(
                b"POST / HTTP/1.1\r\nHost: feat.harpia.localhost\r\nTransfer-Encoding: chunked\r\nContent-Length: 5",
                3000
            )
            .is_none()
        );
        assert!(
            parse_and_rewrite_http_head(
                b"POST / HTTP/1.1\r\nHost: feat.harpia.localhost\r\nContent-Length: 5\r\nContent-Length: 10",
                3000
            )
            .is_none()
        );
        // Spoofed IPv6 Origin `[::1]evil.com` and signed port `+4173` on WS upgrade must be rejected
        assert!(
            parse_and_rewrite_http_head(
                b"GET /ws HTTP/1.1\r\nHost: feat.harpia.localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nOrigin: http://[::1]evil.com",
                3000
            )
            .is_none()
        );
        assert!(
            parse_and_rewrite_http_head(
                b"GET /ws HTTP/1.1\r\nHost: feat.harpia.localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nOrigin: http://localhost:+4173",
                3000
            )
            .is_none()
        );

        // Duplicate Host must be rejected
        let dup_host = b"GET / HTTP/1.1\r\nHost: a.harpia.localhost\r\nHost: b.harpia.localhost";
        assert!(parse_and_rewrite_http_head(dup_host, 3000).is_none());

        // Whitespace before colon must be rejected
        let bad_ws = b"GET / HTTP/1.1\r\nHost : a.harpia.localhost";
        assert!(parse_and_rewrite_http_head(bad_ws, 3000).is_none());

        // Valid HTTP/1.1 request forces Connection: close
        let valid = b"GET / HTTP/1.1\r\nHost: a.harpia.localhost\r\nConnection: keep-alive";
        let parsed = parse_and_rewrite_http_head(valid, 3000);
        assert!(parsed.is_some());
        if let Some(p) = parsed {
            let text = String::from_utf8_lossy(&p.rewritten);
            assert!(text.contains("Host: 127.0.0.1:3000\r\n"));
            assert!(text.contains("Connection: close\r\n"));
            assert!(!text.to_ascii_lowercase().contains("keep-alive"));
        }
    }

    #[tokio::test]
    async fn live_loopback_proxy_enforces_ownership_and_rewrites_host() {
        let upstream = TcpListener::bind(("127.0.0.1", 0)).await;
        assert!(upstream.is_ok());
        let Ok(upstream) = upstream else { return };
        let Ok(up_addr) = upstream.local_addr() else {
            return;
        };

        tokio::spawn(async move {
            if let Ok((mut sock, _)) = upstream.accept().await {
                let mut req = [0u8; 1024];
                if let Ok(n) = sock.read(&mut req).await {
                    let body = String::from_utf8_lossy(&req[..n]).into_owned();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                }
            }
        });

        let proxy = LocalhostWorktreeLabelProxy::new();
        let addr = proxy.bind_loopback(0).await;
        assert!(addr.is_ok());
        let Ok(proxy_addr) = addr else { return };

        let reg = proxy.register_route("feat-ui", "ws-1", up_addr.port());
        assert!(reg.is_ok());
        // Different workspace cannot steal label
        assert!(
            proxy
                .register_route("feat-ui", "ws-2", up_addr.port())
                .is_err()
        );
        assert!(proxy.unregister_route("feat-ui", Some("ws-2")).is_err());

        let client = TcpStream::connect(proxy_addr).await;
        assert!(client.is_ok());
        let Ok(mut client) = client else { return };

        let raw_req = format!(
            "GET /health HTTP/1.1\r\nHost: feat-ui.harpia.localhost:{}\r\nConnection: keep-alive\r\n\r\n",
            proxy_addr.port()
        );
        assert!(client.write_all(raw_req.as_bytes()).await.is_ok());

        let mut resp = Vec::new();
        assert!(client.read_to_end(&mut resp).await.is_ok());
        let resp_str = String::from_utf8_lossy(&resp);
        assert!(resp_str.contains("HTTP/1.1 200 OK"));
        assert!(resp_str.contains(&format!("Host: 127.0.0.1:{}", up_addr.port())));
        assert!(resp_str.contains("Connection: close"));

        // Cleanup by workspace removes route
        assert_eq!(proxy.unregister_workspace_routes("ws-1").ok(), Some(1));
    }
}
