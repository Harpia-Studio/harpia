mod collab_review;

use std::collections::HashMap;
use std::future::Future;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::ws::close_code;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Path as AxumPath, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use harpia_core::HarpiaRuntime;
use harpia_core::agent_control::constant_time_eq;
use harpia_protocol::{
    BinaryFrame, BinaryOpcode, CallerContext, CallerKind, ControlEndpointFile, PROTOCOL_VERSION,
    PolicyEvalRequest, RpcErrorCode, RpcRequest, RpcResponse,
};
use harpia_pty::{FIRST_PTY_CHANNEL_ID, PtyStreamEvent};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::net::TcpListener;
use tokio::sync::Semaphore;
use tokio::task::JoinHandle;
use tower_http::services::{ServeDir, ServeFile};
use zeroize::Zeroizing;

pub const MAX_RPC_BODY_BYTES: usize = 1024 * 1024; // 1 MiB
pub const MAX_WS_MESSAGE_BYTES: usize = 4 * 1024 * 1024; // 4 MiB
pub const MAX_WS_FRAME_BYTES: usize = 1024 * 1024; // 1 MiB
pub const MAX_CONCURRENT_WS_CONNECTIONS: usize = 64;
pub const MAX_INFLIGHT_RPCS_PER_WS: usize = 128;
pub const WS_TICKET_TTL: Duration = Duration::from_secs(15);
const MAX_ACTIVE_WS_TICKETS: usize = 256;
const RATE_LIMIT_PER_SEC: u64 = 250;

#[derive(Debug, Error)]
pub enum ServerError {
    #[error("non-loopback bind address '{0}' is not allowed without authentication")]
    NonLoopbackBind(SocketAddr),
    #[error("invalid web directory '{0}': must be an existing directory containing index.html")]
    InvalidWebDir(PathBuf),
    #[error("failed to bind server on {addr}: {source}")]
    Bind {
        addr: SocketAddr,
        #[source]
        source: std::io::Error,
    },
    #[error("failed to read local bound address: {0}")]
    LocalAddr(#[source] std::io::Error),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct HealthResponse {
    ok: bool,
    channel: &'static str,
    protocol_version: u32,
}

/// Authentication & caller-identity mode for the HTTP/WS RPC server.
#[derive(Clone, Debug, Default)]
pub enum ServerAuthMode {
    /// Standard loopback mode for `harpia serve` (web SPA + local CLI).
    /// Explicit `X-Harpia-Caller: agent-cli|agent-mcp` headers downgrade the
    /// caller to an AI agent governed by the Agent Control Policy Engine.
    #[default]
    OpenLoopback,
    /// Dedicated Desktop Agent Control endpoint: requires `Authorization: Bearer <token>`
    /// (constant-time compared) and ALWAYS classifies callers as non-human agents
    /// (`AgentCli` or `AgentMcp`, never `HumanUi`).
    AgentControlToken(String),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct WsTicketResponse {
    ticket: String,
    expires_in_secs: u64,
}

#[derive(Debug, Deserialize)]
struct WsQuery {
    ticket: Option<String>,
}

/// Optional security configuration for `harpia-server`.
#[derive(Clone, Default)]
pub struct ServerSecurityConfig {
    /// When `Some`, every `/api/rpc`, `/api/auth/ws-ticket`, and `/ws` request must authenticate
    /// with this 256-bit bearer token (or a single-use WS ticket minted via `/api/auth/ws-ticket`).
    pub bearer_token: Option<Arc<Zeroizing<String>>>,
}

impl ServerSecurityConfig {
    pub fn with_bearer_token(token: String) -> Self {
        Self {
            bearer_token: Some(Arc::new(Zeroizing::new(token))),
        }
    }

    pub fn from_env() -> Self {
        match std::env::var("HARPIA_AUTH_TOKEN") {
            Ok(tok) if !tok.trim().is_empty() => Self::with_bearer_token(tok.trim().to_owned()),
            _ => Self::default(),
        }
    }
}

/// Generates a fresh 256-bit CSPRNG hex token suitable for `Authorization: Bearer <token>`.
pub fn generate_bearer_token() -> Result<Zeroizing<String>, std::io::Error> {
    let mut bytes = Zeroizing::new([0u8; 32]);
    getrandom::fill(&mut *bytes).map_err(|_| std::io::Error::other("csprng failure"))?;
    let mut out = String::with_capacity(64);
    for b in bytes.iter() {
        out.push_str(&format!("{b:02x}"));
    }
    Ok(Zeroizing::new(out))
}

struct SimpleRateLimiter {
    state: Mutex<(Instant, u64)>,
}

impl SimpleRateLimiter {
    fn new() -> Self {
        Self {
            state: Mutex::new((Instant::now(), 0)),
        }
    }

    fn allow(&self) -> bool {
        let Ok(mut guard) = self.state.lock() else {
            return false;
        };
        let now = Instant::now();
        if now.duration_since(guard.0) >= Duration::from_secs(1) {
            guard.0 = now;
            guard.1 = 1;
            return true;
        }
        guard.1 = guard.1.saturating_add(1);
        guard.1 <= RATE_LIMIT_PER_SEC
    }
}

#[derive(Clone)]
pub(crate) struct AppState {
    pub(crate) runtime: Arc<HarpiaRuntime>,
    auth_mode: ServerAuthMode,
    bearer_token: Option<Arc<Zeroizing<String>>>,
    ws_tickets: Arc<Mutex<HashMap<String, Instant>>>,
    ws_conn_limit: Arc<Semaphore>,
    rpc_blocking_limit: Arc<Semaphore>,
    rate_limiter: Arc<SimpleRateLimiter>,
}

fn is_valid_numeric_port(port: &str) -> bool {
    !port.is_empty()
        && port.bytes().all(|b| b.is_ascii_digit())
        && port.parse::<u16>().is_ok_and(|p| p > 0)
}

fn is_valid_loopback_authority(authority: &str) -> bool {
    if authority.is_empty()
        || authority.contains('@')
        || authority.contains('/')
        || authority.contains('?')
        || authority.contains('#')
        || authority.chars().any(char::is_whitespace)
    {
        return false;
    }

    if let Some(rest) = authority.strip_prefix("[::1]") {
        return match rest {
            "" => true,
            port_part => port_part
                .strip_prefix(':')
                .is_some_and(is_valid_numeric_port),
        };
    }

    let mut parts = authority.split(':');
    let host = parts.next().unwrap_or("");
    if !matches!(host, "127.0.0.1" | "localhost") {
        return false;
    }
    match (parts.next(), parts.next()) {
        (None, None) => true,
        (Some(port), None) => is_valid_numeric_port(port),
        _ => false,
    }
}

/// Strictly validates a single `Origin` header value (`http(s)://<loopback>[:port]`
/// or an exact Tauri desktop webview origin).
pub fn is_allowed_origin(origin: &str) -> bool {
    if matches!(
        origin,
        "tauri://localhost" | "https://tauri.localhost" | "http://tauri.localhost"
    ) {
        return true;
    }
    let rest = origin
        .strip_prefix("http://")
        .or_else(|| origin.strip_prefix("https://"));
    let Some(authority) = rest else {
        return false;
    };
    is_valid_loopback_authority(authority)
}

/// Strictly validates a `Host` header against loopback authorities (DNS-rebinding defense).
pub fn is_allowed_host(host: &str) -> bool {
    is_valid_loopback_authority(host)
}

fn check_host_header(headers: &HeaderMap) -> Result<(), Response> {
    let mut values = headers.get_all(header::HOST).iter();
    let Some(first) = values.next() else {
        return Err((StatusCode::FORBIDDEN, "missing Host header").into_response());
    };
    if values.next().is_some() {
        return Err((StatusCode::FORBIDDEN, "duplicate Host header").into_response());
    }
    let Ok(host_str) = first.to_str() else {
        return Err((StatusCode::FORBIDDEN, "invalid Host header").into_response());
    };
    if is_allowed_host(host_str) {
        Ok(())
    } else {
        Err((StatusCode::FORBIDDEN, "host not allowed").into_response())
    }
}

pub(crate) fn check_origin_header(headers: &HeaderMap) -> Result<(), Response> {
    let mut values = headers.get_all(header::ORIGIN).iter();
    let Some(first) = values.next() else {
        // Native CLI / non-browser clients omit Origin.
        return Ok(());
    };
    if values.next().is_some() {
        return Err((StatusCode::FORBIDDEN, "duplicate Origin header").into_response());
    }
    let Ok(origin_str) = first.to_str() else {
        return Err((StatusCode::FORBIDDEN, "invalid Origin header").into_response());
    };
    if is_allowed_origin(origin_str) {
        Ok(())
    } else {
        Err((StatusCode::FORBIDDEN, "origin not allowed").into_response())
    }
}

fn check_bearer_auth(
    headers: &HeaderMap,
    expected: Option<&Arc<Zeroizing<String>>>,
) -> Result<(), Response> {
    let Some(expected_tok) = expected else {
        return Ok(());
    };
    let Some(auth_val) = headers.get(header::AUTHORIZATION) else {
        return Err((StatusCode::UNAUTHORIZED, "missing Authorization header").into_response());
    };
    let Ok(auth_str) = auth_val.to_str() else {
        return Err((StatusCode::UNAUTHORIZED, "invalid Authorization header").into_response());
    };
    let Some(provided) = auth_str.strip_prefix("Bearer ") else {
        return Err((StatusCode::UNAUTHORIZED, "expected Bearer token").into_response());
    };
    if harpia_core::runtime_loops::constant_time_eq(
        provided.trim().as_bytes(),
        expected_tok.as_bytes(),
    ) {
        Ok(())
    } else {
        Err((StatusCode::UNAUTHORIZED, "invalid bearer token").into_response())
    }
}

async fn host_guard_middleware(req: Request, next: Next) -> Response {
    if let Err(forbidden) = check_host_header(req.headers()) {
        return forbidden;
    }
    let path = req.uri().path().to_owned();
    let is_api = path.starts_with("/api/");
    let is_studio_preview = path.starts_with("/studio/preview/");
    let mut resp = next.run(req).await;
    let headers = resp.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    if is_studio_preview {
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(
                "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob: https: http:; font-src data:; media-src data: blob: https: http:; connect-src 'none'; form-action 'none'; frame-src blob: data:; frame-ancestors 'self' tauri://localhost https://tauri.localhost http://tauri.localhost http://127.0.0.1:* http://localhost:*",
            ),
        );
    } else {
        if !headers.contains_key(header::X_FRAME_OPTIONS) {
            headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
        }
        if !headers.contains_key(header::CONTENT_SECURITY_POLICY) {
            headers.insert(
                header::CONTENT_SECURITY_POLICY,
                HeaderValue::from_static(
                    "default-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; frame-src 'self' data: blob: http://127.0.0.1:* http://localhost:*; script-src 'self' 'wasm-unsafe-eval' blob:; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob: https: http:; connect-src 'self' https: http: wss: ws:",
                ),
            );
        }
        if is_api {
            headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        }
    }
    resp
}

fn check_bearer_and_resolve_caller(
    headers: &HeaderMap,
    auth_mode: &ServerAuthMode,
) -> Result<CallerContext, Response> {
    let client_header = headers
        .get("x-harpia-caller")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .unwrap_or("");
    let agent_name = headers
        .get("x-harpia-agent")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let session_id = headers
        .get("x-harpia-session")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());

    match auth_mode {
        ServerAuthMode::AgentControlToken(expected) => {
            let auth = headers
                .get(header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            let Some(provided) = auth.strip_prefix("Bearer ") else {
                return Err((StatusCode::UNAUTHORIZED, "missing Bearer token").into_response());
            };
            if !constant_time_eq(expected.as_bytes(), provided.trim().as_bytes()) {
                return Err((StatusCode::UNAUTHORIZED, "invalid Bearer token").into_response());
            }
            // Control socket NEVER grants HumanUi identity.
            let kind = if client_header.eq_ignore_ascii_case("agent-mcp")
                || client_header.eq_ignore_ascii_case("mcp")
            {
                CallerKind::AgentMcp
            } else {
                CallerKind::AgentCli
            };
            Ok(CallerContext {
                kind,
                session_id,
                agent_name,
                approval_grant_id: None,
            })
        }
        ServerAuthMode::OpenLoopback => {
            if client_header.eq_ignore_ascii_case("agent-mcp")
                || client_header.eq_ignore_ascii_case("mcp")
            {
                Ok(CallerContext::agent_mcp(agent_name, session_id))
            } else if client_header.eq_ignore_ascii_case("agent-cli")
                || client_header.eq_ignore_ascii_case("cli")
            {
                Ok(CallerContext::agent_cli(agent_name, session_id))
            } else {
                Ok(CallerContext::human_ui())
            }
        }
    }
}

pub fn build_router(runtime: Arc<HarpiaRuntime>, web_dir: Option<PathBuf>) -> Router {
    build_router_with_security(runtime, web_dir, ServerSecurityConfig::from_env())
}

pub fn build_router_with_auth(
    runtime: Arc<HarpiaRuntime>,
    web_dir: Option<PathBuf>,
    auth_mode: ServerAuthMode,
) -> Router {
    build_router_inner(runtime, web_dir, auth_mode, ServerSecurityConfig::default())
}

pub fn build_router_with_security(
    runtime: Arc<HarpiaRuntime>,
    web_dir: Option<PathBuf>,
    security: ServerSecurityConfig,
) -> Router {
    build_router_inner(runtime, web_dir, ServerAuthMode::OpenLoopback, security)
}

fn build_router_inner(
    runtime: Arc<HarpiaRuntime>,
    web_dir: Option<PathBuf>,
    auth_mode: ServerAuthMode,
    security: ServerSecurityConfig,
) -> Router {
    let state = AppState {
        runtime,
        auth_mode,
        bearer_token: security.bearer_token,
        ws_tickets: Arc::new(Mutex::new(HashMap::new())),
        ws_conn_limit: Arc::new(Semaphore::new(MAX_CONCURRENT_WS_CONNECTIONS)),
        rpc_blocking_limit: Arc::new(Semaphore::new(64)),
        rate_limiter: Arc::new(SimpleRateLimiter::new()),
    };

    let mut router = Router::new()
        .route("/health", get(health_handler))
        .route("/api/auth/ws-ticket", post(ws_ticket_handler))
        .route(
            "/api/rpc",
            post(rpc_handler).layer(DefaultBodyLimit::max(MAX_RPC_BODY_BYTES)),
        )
        .route(
            "/api/policy/evaluate",
            post(policy_evaluate_handler).layer(DefaultBodyLimit::max(MAX_RPC_BODY_BYTES)),
        )
        .route("/ws", get(ws_handler))
        .route("/studio/preview/{token}", get(studio_preview_handler))
        .route(
            "/collab/review-client.js",
            get(collab_review::review_script_handler),
        )
        .route(
            "/collab/review/{token}",
            get(collab_review::review_page_handler),
        )
        .route(
            "/collab/review/{token}/artifact",
            get(collab_review::review_artifact_handler),
        )
        .route(
            "/api/collab/review/{token}",
            get(collab_review::review_context_json_handler),
        )
        .route(
            "/api/collab/review/{token}/answer",
            post(collab_review::review_answer_handler)
                .layer(DefaultBodyLimit::max(MAX_RPC_BODY_BYTES)),
        )
        .with_state(state);

    if let Some(dir) = web_dir {
        let index_file = dir.join("index.html");
        let service = ServeDir::new(dir).fallback(ServeFile::new(index_file));
        router = router.fallback_service(service);
    }

    router.layer(middleware::from_fn(host_guard_middleware))
}

pub async fn start_server(
    runtime: Arc<HarpiaRuntime>,
    bind_addr: SocketAddr,
    web_dir: Option<PathBuf>,
) -> Result<(SocketAddr, JoinHandle<Result<(), std::io::Error>>), ServerError> {
    start_server_with_shutdown(runtime, bind_addr, web_dir, std::future::pending()).await
}

pub async fn start_server_with_shutdown<F>(
    runtime: Arc<HarpiaRuntime>,
    bind_addr: SocketAddr,
    web_dir: Option<PathBuf>,
    shutdown: F,
) -> Result<(SocketAddr, JoinHandle<Result<(), std::io::Error>>), ServerError>
where
    F: Future<Output = ()> + Send + 'static,
{
    start_server_with_security(
        runtime,
        bind_addr,
        web_dir,
        ServerSecurityConfig::from_env(),
        shutdown,
    )
    .await
}

pub async fn start_server_with_security<F>(
    runtime: Arc<HarpiaRuntime>,
    bind_addr: SocketAddr,
    web_dir: Option<PathBuf>,
    security: ServerSecurityConfig,
    shutdown: F,
) -> Result<(SocketAddr, JoinHandle<Result<(), std::io::Error>>), ServerError>
where
    F: Future<Output = ()> + Send + 'static,
{
    if !bind_addr.ip().is_loopback() {
        return Err(ServerError::NonLoopbackBind(bind_addr));
    }

    if let Some(ref dir) = web_dir
        && (!dir.is_dir() || !dir.join("index.html").is_file())
    {
        return Err(ServerError::InvalidWebDir(dir.clone()));
    }

    let listener = TcpListener::bind(bind_addr)
        .await
        .map_err(|source| ServerError::Bind {
            addr: bind_addr,
            source,
        })?;
    let local_addr = listener.local_addr().map_err(ServerError::LocalAddr)?;
    runtime.set_policy_broker_url(format!("http://{local_addr}/api/policy/evaluate"));
    runtime.set_preview_server_base_url(format!("http://{local_addr}"));
    let router = build_router_with_security(runtime, web_dir, security);

    let handle = tokio::spawn(async move {
        axum::serve(listener, router)
            .with_graceful_shutdown(shutdown)
            .await
    });

    Ok((local_addr, handle))
}

/// Starts a minimal loopback-only Policy Gate broker (`127.0.0.1:0`) exposing ONLY
/// `/health` and bearer-authenticated `/api/policy/evaluate` for desktop-spawned AI agents.
pub async fn start_policy_broker(
    runtime: Arc<HarpiaRuntime>,
) -> Result<(SocketAddr, JoinHandle<Result<(), std::io::Error>>), ServerError> {
    let bind_addr: SocketAddr = ([127, 0, 0, 1], 0).into();
    let listener = TcpListener::bind(bind_addr)
        .await
        .map_err(|source| ServerError::Bind {
            addr: bind_addr,
            source,
        })?;
    let local_addr = listener.local_addr().map_err(ServerError::LocalAddr)?;
    runtime.set_policy_broker_url(format!("http://{local_addr}/api/policy/evaluate"));
    let state = AppState {
        runtime,
        auth_mode: ServerAuthMode::OpenLoopback,
        bearer_token: None,
        ws_tickets: Arc::new(Mutex::new(HashMap::new())),
        ws_conn_limit: Arc::new(Semaphore::new(MAX_CONCURRENT_WS_CONNECTIONS)),
        rpc_blocking_limit: Arc::new(Semaphore::new(64)),
        rate_limiter: Arc::new(SimpleRateLimiter::new()),
    };
    let router = Router::new()
        .route("/health", get(health_handler))
        .route(
            "/api/policy/evaluate",
            post(policy_evaluate_handler).layer(DefaultBodyLimit::max(MAX_RPC_BODY_BYTES)),
        )
        .with_state(state)
        .layer(middleware::from_fn(host_guard_middleware));

    let handle = tokio::spawn(async move { axum::serve(listener, router).await });
    Ok((local_addr, handle))
}

async fn policy_evaluate_handler(
    headers: HeaderMap,
    State(state): State<AppState>,
    body: Bytes,
) -> Response {
    if let Err(forbidden) = check_origin_header(&headers) {
        return forbidden;
    }
    let expected = state.runtime.policy_broker_token();
    let provided = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .unwrap_or("");
    if expected.is_empty() || !constant_time_eq(provided.as_bytes(), expected.as_bytes()) {
        return (
            StatusCode::UNAUTHORIZED,
            "invalid or missing policy broker token",
        )
            .into_response();
    }

    let req: PolicyEvalRequest = match serde_json::from_slice(&body) {
        Ok(r) => r,
        Err(err) => {
            return (
                StatusCode::BAD_REQUEST,
                format!("invalid policy evaluate payload: {err}"),
            )
                .into_response();
        }
    };

    let runtime = Arc::clone(&state.runtime);
    match tokio::task::spawn_blocking(move || runtime.evaluate_agent_policy(&req)).await {
        Ok(Ok(decision)) => Json(decision).into_response(),
        Ok(Err(err)) => (StatusCode::INTERNAL_SERVER_ERROR, err).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("policy broker task failed: {err}"),
        )
            .into_response(),
    }
}

pub async fn start_agent_control_server(
    runtime: Arc<HarpiaRuntime>,
    token: String,
) -> Result<(SocketAddr, JoinHandle<Result<(), std::io::Error>>), ServerError> {
    let bind_addr: SocketAddr = ([127, 0, 0, 1], 0).into();
    let listener = TcpListener::bind(bind_addr)
        .await
        .map_err(|source| ServerError::Bind {
            addr: bind_addr,
            source,
        })?;
    let local_addr = listener.local_addr().map_err(ServerError::LocalAddr)?;
    runtime.set_preview_server_base_url(format!("http://{local_addr}"));
    let router = build_router_with_auth(runtime, None, ServerAuthMode::AgentControlToken(token));
    let handle = tokio::spawn(async move { axum::serve(listener, router).await });
    Ok((local_addr, handle))
}

/// Persist the Desktop Agent Control discovery file (`0o600` on Unix) inside `instance_dir`.
pub fn write_control_endpoint_file(
    instance_dir: &std::path::Path,
    info: &ControlEndpointFile,
) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(instance_dir)?;
    let path = instance_dir.join("control.json");
    let body = serde_json::to_vec_pretty(info)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let tmp = instance_dir.join(format!("control.json.tmp.{}", std::process::id()));
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        f.write_all(&body)?;
        std::fs::rename(&tmp, &path)?;
    }
    #[cfg(not(unix))]
    {
        std::fs::write(&path, &body)?;
    }
    Ok(path)
}

async fn health_handler(State(state): State<AppState>) -> Json<HealthResponse> {
    Json(HealthResponse {
        ok: true,
        channel: state.runtime.channel().as_str(),
        protocol_version: PROTOCOL_VERSION,
    })
}

async fn studio_preview_handler(
    AxumPath(token): AxumPath<String>,
    State(state): State<AppState>,
) -> Response {
    let Some(html) = state.runtime.get_staged_preview_html(&token) else {
        return (StatusCode::NOT_FOUND, "preview expired or not found").into_response();
    };
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        html.as_bytes().to_vec(),
    )
        .into_response()
}

fn parse_rpc_payload(bytes: &[u8]) -> Result<RpcRequest, RpcResponse> {
    let raw_value: serde_json::Value = match serde_json::from_slice(bytes) {
        Ok(val) => val,
        Err(err) => {
            return Err(RpcResponse::failure(
                "invalid".to_owned(),
                RpcErrorCode::InvalidParams,
                format!("malformed JSON-RPC payload: {err}"),
            ));
        }
    };
    let extracted_id = raw_value
        .get("id")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("invalid")
        .to_owned();
    serde_json::from_value::<RpcRequest>(raw_value).map_err(|err| {
        RpcResponse::failure(
            extracted_id,
            RpcErrorCode::InvalidParams,
            format!("invalid JSON-RPC request: {err}"),
        )
    })
}

async fn ws_ticket_handler(headers: HeaderMap, State(state): State<AppState>) -> Response {
    if let Err(forbidden) = check_origin_header(&headers) {
        return forbidden;
    }
    if let Err(unauth) = check_bearer_auth(&headers, state.bearer_token.as_ref()) {
        return unauth;
    }
    if !state.rate_limiter.allow() {
        return (StatusCode::TOO_MANY_REQUESTS, "rate limit exceeded").into_response();
    }
    let Ok(ticket) = generate_bearer_token() else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            "ticket generation failed",
        )
            .into_response();
    };
    let ticket_str = ticket.to_string();
    let now = Instant::now();
    if let Ok(mut guard) = state.ws_tickets.lock() {
        guard.retain(|_, exp| *exp > now);
        if guard.len() >= MAX_ACTIVE_WS_TICKETS {
            return (StatusCode::TOO_MANY_REQUESTS, "too many active ws tickets").into_response();
        }
        guard.insert(ticket_str.clone(), now + WS_TICKET_TTL);
    } else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            "ticket store unavailable",
        )
            .into_response();
    }
    Json(WsTicketResponse {
        ticket: ticket_str,
        expires_in_secs: WS_TICKET_TTL.as_secs(),
    })
    .into_response()
}

async fn rpc_handler(headers: HeaderMap, State(state): State<AppState>, body: Bytes) -> Response {
    if let Err(forbidden) = check_origin_header(&headers) {
        return forbidden;
    }
    let caller = match check_bearer_and_resolve_caller(&headers, &state.auth_mode) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    if let Err(unauth) = check_bearer_auth(&headers, state.bearer_token.as_ref()) {
        return unauth;
    }
    if !state.rate_limiter.allow() {
        return (StatusCode::TOO_MANY_REQUESTS, "rate limit exceeded").into_response();
    }
    let Ok(_blocking_permit) = Arc::clone(&state.rpc_blocking_limit).try_acquire_owned() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            "server RPC concurrency limit reached",
        )
            .into_response();
    };
    let resp = match parse_rpc_payload(&body) {
        Ok(req) => {
            if HarpiaRuntime::is_fast_inline_rpc(&req.method) {
                state.runtime.handle_rpc_with_caller(req, caller)
            } else {
                let runtime = Arc::clone(&state.runtime);
                let req_id = req.id.clone();
                match tokio::task::spawn_blocking(move || {
                    runtime.handle_rpc_with_caller(req, caller)
                })
                .await
                {
                    Ok(r) => r,
                    Err(err) => RpcResponse::failure(
                        req_id,
                        RpcErrorCode::InternalError,
                        format!("rpc worker failed: {err}"),
                    ),
                }
            }
        }
        Err(err_resp) => err_resp,
    };
    Json(resp).into_response()
}

async fn ws_handler(
    headers: HeaderMap,
    Query(query): Query<WsQuery>,
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
) -> Response {
    if let Err(forbidden) = check_origin_header(&headers) {
        return forbidden;
    }
    let caller = match check_bearer_and_resolve_caller(&headers, &state.auth_mode) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let Ok(permit) = Arc::clone(&state.ws_conn_limit).try_acquire_owned() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            "too many concurrent websocket connections",
        )
            .into_response();
    };
    if state.bearer_token.is_some() {
        let header_ok = check_bearer_auth(&headers, state.bearer_token.as_ref()).is_ok();
        let ticket_ok = if header_ok {
            true
        } else if let Some(ref provided_ticket) = query.ticket
            && provided_ticket.len() == 64
            && provided_ticket.bytes().all(|b| b.is_ascii_hexdigit())
        {
            let now = Instant::now();
            state
                .ws_tickets
                .lock()
                .ok()
                .and_then(|mut guard| {
                    guard.retain(|_, exp| *exp > now);
                    guard.remove(provided_ticket)
                })
                .is_some_and(|exp| exp > now)
        } else {
            false
        };
        if !ticket_ok {
            return (StatusCode::UNAUTHORIZED, "unauthorized websocket upgrade").into_response();
        }
    }
    if !state.rate_limiter.allow() {
        return (StatusCode::TOO_MANY_REQUESTS, "rate limit exceeded").into_response();
    }
    ws.max_message_size(MAX_WS_MESSAGE_BYTES)
        .max_frame_size(MAX_WS_FRAME_BYTES)
        .on_upgrade(move |socket| async move {
            let _conn_permit = permit;
            handle_ws_connection(socket, state.runtime, caller).await;
        })
}

async fn handle_ws_connection(
    socket: WebSocket,
    runtime: Arc<HarpiaRuntime>,
    caller: CallerContext,
) {
    let (mut sender, mut receiver) = socket.split();
    // Separate control lane (RPC replies, Pong, diagnostic echo) from PTY broadcast lane
    // so noisy PTY output can never stall Pong or `terminal.kill`.
    let (ctrl_tx, mut ctrl_rx) = tokio::sync::mpsc::channel::<Message>(128);
    let (pty_tx, mut pty_rx_out) = tokio::sync::mpsc::channel::<Message>(256);

    let writer_task = tokio::spawn(async move {
        loop {
            let next_msg = tokio::select! {
                biased;
                Some(msg) = ctrl_rx.recv() => Some(msg),
                Some(msg) = pty_rx_out.recv() => Some(msg),
                else => None,
            };
            let Some(msg) = next_msg else { break };
            if sender.send(msg).await.is_err() {
                break;
            }
        }
    });

    // Dedicated push event pump on the control lane so UI receives real-time notifications.
    let mut event_rx = runtime.subscribe_events();
    let event_tx_pump = ctrl_tx.clone();
    let is_human_ws = caller.is_human();
    let event_task = tokio::spawn(async move {
        loop {
            match event_rx.recv().await {
                Ok(mut evt) => {
                    if !is_human_ws
                        && evt.topic == "approval.requested"
                        && let Some(obj) = evt.payload.as_object_mut()
                    {
                        obj.remove("challengeCode");
                    }
                    if let Ok(serialized) =
                        serde_json::to_string(&serde_json::json!({ "event": evt }))
                        && event_tx_pump
                            .send(Message::Text(serialized.into()))
                            .await
                            .is_err()
                    {
                        break;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                    let evt = harpia_protocol::PushEvent {
                        topic: "resync.required".to_owned(),
                        seq: 0,
                        timestamp_ms: harpia_core::storage::now_ms(),
                        payload: serde_json::json!({ "skipped": skipped }),
                    };
                    if let Ok(serialized) =
                        serde_json::to_string(&serde_json::json!({ "event": evt }))
                        && event_tx_pump
                            .send(Message::Text(serialized.into()))
                            .await
                            .is_err()
                    {
                        break;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    // Dedicated PTY binary stream pump (best-effort `try_send` so noisy terminals never stall).
    let mut pty_rx = runtime.pty().subscribe();
    let pty_tx_pump = pty_tx.clone();
    let pty_task = tokio::spawn(async move {
        loop {
            match pty_rx.recv().await {
                Ok(PtyStreamEvent::Data { pty_id, data, .. }) => {
                    let encoded = BinaryFrame::data(pty_id, data).encode();
                    let _ = pty_tx_pump.try_send(Message::Binary(encoded.into()));
                }
                Ok(PtyStreamEvent::Exit { pty_id, .. }) => {
                    let encoded = BinaryFrame::close(pty_id).encode();
                    if pty_tx_pump
                        .send(Message::Binary(encoded.into()))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    let rpc_concurrency = Arc::new(Semaphore::new(MAX_INFLIGHT_RPCS_PER_WS));
    while let Some(item) = receiver.next().await {
        let msg = match item {
            Ok(msg) => msg,
            Err(err) => {
                tracing::warn!(error = %err, "websocket receive error; closing connection");
                break;
            }
        };

        match msg {
            Message::Text(text) => {
                let Ok(rpc_permit) = Arc::clone(&rpc_concurrency).try_acquire_owned() else {
                    let req_id = serde_json::from_str::<serde_json::Value>(&text)
                        .ok()
                        .and_then(|v| v.get("id")?.as_str().map(str::to_owned))
                        .unwrap_or_else(|| "overloaded".to_owned());
                    let overloaded = RpcResponse::failure(
                        req_id,
                        RpcErrorCode::InternalError,
                        "too many concurrent RPC requests on websocket".to_owned(),
                    );
                    if let Ok(serialized) = serde_json::to_string(&overloaded) {
                        let _ = ctrl_tx.send(Message::Text(serialized.into())).await;
                    }
                    continue;
                };
                let rt = Arc::clone(&runtime);
                let tx = ctrl_tx.clone();
                let ws_caller = caller.clone();
                tokio::spawn(async move {
                    let _permit = rpc_permit;
                    let response = match parse_rpc_payload(text.as_bytes()) {
                        Ok(req) => {
                            let req_id = req.id.clone();
                            match tokio::task::spawn_blocking(move || {
                                rt.handle_rpc_with_caller(req, ws_caller)
                            })
                            .await
                            {
                                Ok(r) => r,
                                Err(err) => RpcResponse::failure(
                                    req_id,
                                    RpcErrorCode::InternalError,
                                    format!("rpc worker failed: {err}"),
                                ),
                            }
                        }
                        Err(err_resp) => err_resp,
                    };
                    if let Ok(serialized) = serde_json::to_string(&response) {
                        let _ = tx.send(Message::Text(serialized.into())).await;
                    }
                });
            }
            Message::Binary(bytes) => match BinaryFrame::decode(&bytes) {
                Ok(frame) => {
                    if frame.channel_id >= FIRST_PTY_CHANNEL_ID {
                        // Strict FIFO dispatch for PTY binary frames; never echo back after kill.
                        if let Some(term_id) = runtime.pty().lookup_id_by_pty_id(frame.channel_id) {
                            if frame.opcode == BinaryOpcode::Data {
                                let _ = runtime.pty().write(&term_id, &frame.payload, None);
                            } else if frame.opcode == BinaryOpcode::Close {
                                let _ = runtime.pty().kill(&term_id);
                            }
                        }
                    } else {
                        // Diagnostic binary echo for reserved channels < FIRST_PTY_CHANNEL_ID (e.g. 7).
                        let echoed = frame.encode();
                        if ctrl_tx.send(Message::Binary(echoed.into())).await.is_err() {
                            break;
                        }
                    }
                }
                Err(err) => {
                    let _ = ctrl_tx
                        .send(Message::Close(Some(CloseFrame {
                            code: close_code::PROTOCOL,
                            reason: err.to_string().into(),
                        })))
                        .await;
                    break;
                }
            },
            Message::Ping(payload) => {
                if ctrl_tx.send(Message::Pong(payload)).await.is_err() {
                    break;
                }
            }
            Message::Close(_) => break,
            Message::Pong(_) => {}
        }
    }

    event_task.abort();
    pty_task.abort();
    drop(pty_tx);
    drop(ctrl_tx);
    let _ = writer_task.await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn origin_and_host_guards_block_userinfo_ports_paths_and_external_domains() {
        assert!(is_allowed_origin("http://127.0.0.1:4173"));
        assert!(is_allowed_origin("https://localhost:5173"));
        assert!(is_allowed_origin("http://[::1]:4173"));
        assert!(is_allowed_origin("http://localhost"));
        assert!(is_allowed_origin("tauri://localhost"));
        assert!(is_allowed_origin("https://tauri.localhost"));
        assert!(is_allowed_origin("http://tauri.localhost"));
        assert!(is_allowed_host("127.0.0.1:4173"));
        assert!(is_allowed_host("[::1]"));

        // Bypass payloads that naive split(':') or split('/') parsers miss
        for bad in [
            "http://localhost:80@evil.com",
            "http://127.0.0.1:80@evil.com",
            "http://[::1]:80@evil.com",
            "http://localhost:notaport",
            "http://localhost:+4173",
            "http://localhost:99999",
            "http://localhost/evil",
            "http://localhost?evil=1",
            "http://localhost#frag",
            "https://evil.example",
            "http://127.0.0.1.evil.com",
            "tauri://evil.com",
            "tauri://localhost/evil",
            "tauri://localhost:80@evil.com",
            "http://tauri.localhost.evil.com",
            "https://tauri.localhost/evil",
            "null",
        ] {
            assert!(!is_allowed_origin(bad), "expected origin rejected: {bad}");
        }
    }

    #[test]
    fn origin_and_host_header_checks_fail_closed_on_missing_non_utf8_and_duplicates() {
        let bad_val = HeaderValue::from_bytes(&[0xff, 0xfe]);
        assert!(bad_val.is_ok());
        if let Ok(val) = bad_val {
            let mut non_utf8_origin = HeaderMap::new();
            non_utf8_origin.insert(header::ORIGIN, val.clone());
            assert!(check_origin_header(&non_utf8_origin).is_err());

            let mut non_utf8_host = HeaderMap::new();
            non_utf8_host.insert(header::HOST, val);
            assert!(check_host_header(&non_utf8_host).is_err());
        }

        let mut dup_origin = HeaderMap::new();
        dup_origin.append(
            header::ORIGIN,
            HeaderValue::from_static("http://localhost:4173"),
        );
        dup_origin.append(
            header::ORIGIN,
            HeaderValue::from_static("http://localhost:4173"),
        );
        assert!(check_origin_header(&dup_origin).is_err());

        let empty_headers = HeaderMap::new();
        assert!(check_host_header(&empty_headers).is_err());

        let mut dup_host = HeaderMap::new();
        dup_host.append(header::HOST, HeaderValue::from_static("127.0.0.1:4173"));
        dup_host.append(header::HOST, HeaderValue::from_static("127.0.0.1:4173"));
        assert!(check_host_header(&dup_host).is_err());
    }

    #[test]
    fn parse_rpc_payload_preserves_request_id_on_schema_error() {
        let malformed = br#"{"id":"req-99","method":"system.ping"}"#;
        let err = parse_rpc_payload(malformed);
        assert!(err.is_err());
        if let Err(resp) = err {
            assert_eq!(resp.id, "req-99");
            assert!(!resp.ok);
            assert_eq!(
                resp.error.map(|e| e.code),
                Some(RpcErrorCode::InvalidParams)
            );
        }
    }

    #[tokio::test]
    async fn policy_broker_requires_bearer_token_and_blocks_unsolicited_markdown() {
        let dir = std::env::temp_dir().join(format!("harpia-srv-pol-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let runtime = Arc::new(HarpiaRuntime::new(
            harpia_protocol::AppChannel::Dev,
            dir.clone(),
        ));
        let started = start_policy_broker(Arc::clone(&runtime)).await;
        assert!(started.is_ok());
        let Ok((addr, handle)) = started else { return };
        let url = format!("http://{addr}/api/policy/evaluate");

        let client = reqwest::Client::new();
        let body = serde_json::json!({
            "toolName": "Write",
            "op": "create",
            "path": "/repo/SUMMARY.md",
            "waitForApproval": false
        });

        // Missing token -> 401
        let unauth = client.post(&url).json(&body).send().await;
        assert!(unauth.is_ok());
        if let Ok(resp) = unauth {
            assert_eq!(resp.status(), reqwest::StatusCode::UNAUTHORIZED);
        }

        // Valid token -> Ask for unsolicited markdown
        let auth = client
            .post(&url)
            .header(
                "Authorization",
                format!("Bearer {}", runtime.policy_broker_token()),
            )
            .json(&body)
            .send()
            .await;
        assert!(auth.is_ok());
        if let Ok(resp) = auth {
            assert_eq!(resp.status(), reqwest::StatusCode::OK);
            let parsed = resp.json::<harpia_protocol::PolicyEvalDecision>().await;
            assert!(parsed.is_ok());
            if let Ok(dec) = parsed {
                assert!(!dec.allowed);
                assert_eq!(dec.rule_id.as_deref(), Some("no-unsolicited-md"));
            }
        }

        handle.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn studio_preview_route_serves_isolated_csp_and_fails_closed_on_unknown_tokens() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let tok = generate_bearer_token();
        assert!(tok.is_ok());
        let dir = std::env::temp_dir().join(format!("harpia-srv-preview-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let rt = Arc::new(HarpiaRuntime::new(
            harpia_protocol::AppChannel::Dev,
            dir.clone(),
        ));
        let started = start_agent_control_server(Arc::clone(&rt), "test-tok".to_owned()).await;
        assert!(started.is_ok());
        if let Ok((addr, handle)) = started {
            let (preview_tok, url) = rt.stage_preview_html(
                "<!DOCTYPE html><html><body>PREVIEW_OK</body></html>".to_owned(),
            );
            assert_eq!(
                url.as_deref(),
                Some(format!("http://{addr}/studio/preview/{preview_tok}").as_str())
            );

            // 1. Valid staged token serves 200 OK with isolated preview CSP and no X-Frame-Options: DENY.
            if let Ok(mut stream) = tokio::net::TcpStream::connect(addr).await {
                let req = format!(
                    "GET /studio/preview/{preview_tok} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n"
                );
                let _ = stream.write_all(req.as_bytes()).await;
                let mut raw = String::new();
                let _ = stream.read_to_string(&mut raw).await;
                assert!(raw.starts_with("HTTP/1.1 200 OK"), "got: {raw}");
                assert!(raw.contains("PREVIEW_OK"));
                assert!(raw.contains("connect-src 'none'"));
                assert!(raw.contains("script-src 'unsafe-inline' blob:"));
                assert!(!raw.to_ascii_lowercase().contains("x-frame-options: deny"));
            }

            // 2. Unknown / malformed token fails closed with 404.
            if let Ok(mut stream) = tokio::net::TcpStream::connect(addr).await {
                let req = format!(
                    "GET /studio/preview/not-a-valid-token HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n"
                );
                let _ = stream.write_all(req.as_bytes()).await;
                let mut raw = String::new();
                let _ = stream.read_to_string(&mut raw).await;
                assert!(raw.starts_with("HTTP/1.1 404"), "expected 404, got: {raw}");
            }

            handle.abort();
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn collab_review_preserves_csp_enforces_origin_and_allows_tauri_origin() {
        let dir =
            std::env::temp_dir().join(format!("harpia-srv-review-sec-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::create_dir_all(&dir);
        let rt = Arc::new(HarpiaRuntime::new(
            harpia_protocol::AppChannel::Dev,
            dir.clone(),
        ));
        let bind_addr: SocketAddr = ([127, 0, 0, 1], 0).into();
        let started = start_server_with_security(
            Arc::clone(&rt),
            bind_addr,
            None,
            ServerSecurityConfig::default(),
            std::future::pending(),
        )
        .await;
        assert!(started.is_ok());
        let Ok((addr, handle)) = started else {
            let _ = std::fs::remove_dir_all(&dir);
            return;
        };

        let client = reqwest::Client::new();
        let base = format!("http://{addr}");

        // 1. Default route CSP includes 'wasm-unsafe-eval' while keeping script-src 'self'.
        let health_resp = client.get(format!("{base}/health")).send().await;
        assert!(health_resp.is_ok());
        if let Ok(resp) = health_resp {
            let csp = resp
                .headers()
                .get("content-security-policy")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            assert!(
                csp.contains("script-src 'self' 'wasm-unsafe-eval' blob:"),
                "expected wasm-unsafe-eval in SPA CSP, got: {csp}"
            );
            assert!(!csp.contains("script-src 'self' 'unsafe-inline'"));
        }

        // 2. Tauri origin is accepted on /api/rpc.
        let tauri_rpc = client
            .post(format!("{base}/api/rpc"))
            .header("Origin", "tauri://localhost")
            .json(&RpcRequest {
                id: "tauri-1".to_owned(),
                method: "system.ping".to_owned(),
                params: serde_json::json!({ "message": "from-tauri" }),
                target: None,
                approval_grant_id: None,
            })
            .send()
            .await;
        assert!(tauri_rpc.is_ok());
        if let Ok(resp) = tauri_rpc {
            assert_eq!(resp.status(), reqwest::StatusCode::OK);
        }

        // 3. Create topic + decision with HTML artifact via collab store.
        let share_token = {
            let Ok(store) = rt.collab() else {
                handle.abort();
                let _ = std::fs::remove_dir_all(&dir);
                return;
            };
            let Ok(topic) = store.create_topic(harpia_protocol::CreateCollabTopicParams {
                workspace_id: None,
                title: "CSP Review Test".to_owned(),
                description: None,
                member_ids: None,
                linked_session_id: None,
                auto_resume_agent: Some(false),
            }) else {
                handle.abort();
                let _ = std::fs::remove_dir_all(&dir);
                return;
            };
            let Ok((msg, _)) = store.send_message(harpia_protocol::SendCollabMessageParams {
                topic_id: topic.id,
                sender_kind: None,
                sender_member_id: None,
                sender_name: None,
                source_session_id: None,
                body: "Review me".to_owned(),
                attachments: Some(vec![harpia_protocol::CollabAttachmentInput {
                    kind: harpia_protocol::CollabAttachmentKind::HtmlArtifact,
                    title: "demo.html".to_owned(),
                    mime_type: Some("text/html".to_owned()),
                    content: Some(
                        "<html><body><script>window.__ok=1;</script></body></html>".to_owned(),
                    ),
                    url: None,
                    artifact_id: None,
                    source_path: None,
                }]),
                decision: Some(harpia_protocol::CollabDecisionRequestInput {
                    question: "Ship?".to_owned(),
                    options: vec![harpia_protocol::CollabDecisionOptionInput {
                        id: Some("opt-1".to_owned()),
                        label: "Yes".to_owned(),
                        description: None,
                        variant_index: None,
                    }],
                    allow_custom_answer: Some(true),
                    assigned_member_ids: None,
                    linked_session_id: None,
                    auto_resume_agent: Some(false),
                }),
            }) else {
                handle.abort();
                let _ = std::fs::remove_dir_all(&dir);
                return;
            };
            msg.decision.map(|d| d.share_token).unwrap_or_default()
        };
        assert!(!share_token.is_empty());

        // 4. GET /collab/review/{token} preserves its route-specific CSP (not clobbered by middleware).
        let review_resp = client
            .get(format!("{base}/collab/review/{share_token}"))
            .send()
            .await;
        assert!(review_resp.is_ok());
        if let Ok(resp) = review_resp {
            assert_eq!(resp.status(), reqwest::StatusCode::OK);
            let csp = resp
                .headers()
                .get("content-security-policy")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_owned();
            assert_eq!(csp, collab_review::REVIEW_PAGE_CSP);
            let html = resp.text().await.unwrap_or_default();
            assert!(html.contains(r#"src="/collab/review-client.js""#));
            assert!(!html.contains("innerHTML"));
        }

        // 5. External script endpoint serves safe DOM JS with no innerHTML.
        let js_resp = client
            .get(format!("{base}/collab/review-client.js"))
            .send()
            .await;
        assert!(js_resp.is_ok());
        if let Ok(resp) = js_resp {
            assert_eq!(resp.status(), reqwest::StatusCode::OK);
            let js = resp.text().await.unwrap_or_default();
            assert!(!js.contains("innerHTML"));
            assert!(js.contains("textContent"));
        }

        // 6. Artifact iframe route preserves isolated artifact CSP and SAMEORIGIN framing.
        let art_resp = client
            .get(format!("{base}/collab/review/{share_token}/artifact"))
            .send()
            .await;
        assert!(art_resp.is_ok());
        if let Ok(resp) = art_resp {
            assert_eq!(resp.status(), reqwest::StatusCode::OK);
            let csp = resp
                .headers()
                .get("content-security-policy")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            assert_eq!(csp, collab_review::REVIEW_ARTIFACT_CSP);
            let xfo = resp
                .headers()
                .get("x-frame-options")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            assert_eq!(xfo, "SAMEORIGIN");
        }

        // 7. Negative control: POST /api/collab/review/{token}/answer rejects disallowed Origin with 403.
        let evil_answer = client
            .post(format!("{base}/api/collab/review/{share_token}/answer"))
            .header("Origin", "https://evil.example")
            .json(&serde_json::json!({
                "selectedOptionId": "opt-1"
            }))
            .send()
            .await;
        assert!(evil_answer.is_ok());
        if let Ok(resp) = evil_answer {
            assert_eq!(resp.status(), reqwest::StatusCode::FORBIDDEN);
        }

        // 8. Positive: POST /api/collab/review/{token}/answer succeeds with allowed Tauri origin.
        let ok_answer = client
            .post(format!("{base}/api/collab/review/{share_token}/answer"))
            .header("Origin", "tauri://localhost")
            .json(&serde_json::json!({
                "selectedOptionId": "opt-1"
            }))
            .send()
            .await;
        assert!(ok_answer.is_ok());
        if let Ok(resp) = ok_answer {
            assert_eq!(resp.status(), reqwest::StatusCode::OK);
        }

        handle.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
