use std::future::Future;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::ws::close_code;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use harpia_core::HarpiaRuntime;
use harpia_protocol::{
    BinaryFrame, BinaryOpcode, PROTOCOL_VERSION, PolicyEvalRequest, RpcErrorCode, RpcRequest,
    RpcResponse,
};
use harpia_pty::{FIRST_PTY_CHANNEL_ID, PtyStreamEvent};
use serde::Serialize;
use thiserror::Error;
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use tower_http::services::{ServeDir, ServeFile};

pub const MAX_RPC_BODY_BYTES: usize = 1024 * 1024; // 1 MiB
pub const MAX_WS_MESSAGE_BYTES: usize = 4 * 1024 * 1024; // 4 MiB
pub const MAX_WS_FRAME_BYTES: usize = 1024 * 1024; // 1 MiB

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

#[derive(Clone)]
struct AppState {
    runtime: Arc<HarpiaRuntime>,
}

fn is_valid_numeric_port(port: &str) -> bool {
    !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) && port.parse::<u16>().is_ok()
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

/// Strictly validates a single `Origin` header value (`http(s)://<loopback>[:port]`).
pub fn is_allowed_origin(origin: &str) -> bool {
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

fn check_origin_header(headers: &HeaderMap) -> Result<(), Response> {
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

async fn host_guard_middleware(req: Request, next: Next) -> Response {
    if let Err(forbidden) = check_host_header(req.headers()) {
        return forbidden;
    }
    next.run(req).await
}

pub fn build_router(runtime: Arc<HarpiaRuntime>, web_dir: Option<PathBuf>) -> Router {
    let state = AppState { runtime };

    let mut router = Router::new()
        .route("/health", get(health_handler))
        .route(
            "/api/rpc",
            post(rpc_handler).layer(DefaultBodyLimit::max(MAX_RPC_BODY_BYTES)),
        )
        .route(
            "/api/policy/evaluate",
            post(policy_evaluate_handler).layer(DefaultBodyLimit::max(MAX_RPC_BODY_BYTES)),
        )
        .route("/ws", get(ws_handler))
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
    let router = build_router(runtime, web_dir);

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
    let state = AppState { runtime };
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

fn constant_time_eq_bytes(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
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
    if expected.is_empty() || !constant_time_eq_bytes(provided.as_bytes(), expected.as_bytes()) {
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

async fn health_handler(State(state): State<AppState>) -> Json<HealthResponse> {
    Json(HealthResponse {
        ok: true,
        channel: state.runtime.channel().as_str(),
        protocol_version: PROTOCOL_VERSION,
    })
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

async fn rpc_handler(headers: HeaderMap, State(state): State<AppState>, body: Bytes) -> Response {
    if let Err(forbidden) = check_origin_header(&headers) {
        return forbidden;
    }
    let resp = match parse_rpc_payload(&body) {
        Ok(req) => {
            let runtime = Arc::clone(&state.runtime);
            let req_id = req.id.clone();
            match tokio::task::spawn_blocking(move || runtime.handle_rpc(req)).await {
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
    Json(resp).into_response()
}

async fn ws_handler(
    headers: HeaderMap,
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
) -> Response {
    if let Err(forbidden) = check_origin_header(&headers) {
        return forbidden;
    }
    ws.max_message_size(MAX_WS_MESSAGE_BYTES)
        .max_frame_size(MAX_WS_FRAME_BYTES)
        .on_upgrade(move |socket| handle_ws_connection(socket, state.runtime))
}

async fn handle_ws_connection(socket: WebSocket, runtime: Arc<HarpiaRuntime>) {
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
    let event_task = tokio::spawn(async move {
        loop {
            match event_rx.recv().await {
                Ok(evt) => {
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
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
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
                let rt = Arc::clone(&runtime);
                let tx = ctrl_tx.clone();
                tokio::spawn(async move {
                    let response = match parse_rpc_payload(text.as_bytes()) {
                        Ok(req) => {
                            let req_id = req.id.clone();
                            match tokio::task::spawn_blocking(move || rt.handle_rpc(req)).await {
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
}
