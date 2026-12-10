use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::io::Write;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use flate2::Compression;
use flate2::write::GzEncoder;
use futures_util::{SinkExt, StreamExt};
use harpia_protocol::{
    AnswerCollabDecisionParams, CancelCollabDecisionParams, CollabAttachmentKind,
    CollabFeedbackBundleParams, CollabReviewContext, CollabSenderKind, CollabTopicIdParams,
    CreateCollabAnnotationParams, CreateCollabTopicParams, DeleteCollabAnnotationParams,
    HubAcceptInviteParams, HubBootstrapParams, HubCreateInviteParams, HubCreateUserParams,
    HubHostUpdatePublicUrlParams, HubLoginParams, HubUpdateUserParams, HubUserRecord, HubUserRole,
    ListCollabAnnotationsParams, ListCollabDecisionsParams, ListCollabMessagesParams,
    ListCollabTopicsParams, MarkDecisionResumedParams, PushEvent, RpcErrorCode, RpcRequest,
    RpcResponse, SendCollabMessageParams, UpdateCollabAnnotationParams, UpdateCollabTopicParams,
};
use serde::Deserialize;
use thiserror::Error;
use tokio::net::TcpListener;
use tokio::sync::broadcast;
use tokio::task::JoinHandle;
use tower_http::cors::{Any, CorsLayer};

use crate::auth::{HubAuthError, HubAuthStore, role_to_str};
use crate::collab_store::{CollabStore, CollabStoreError, decision_verdict_to_str};
use crate::pqc::{
    DECISION_SIG_DOMAIN, HybridIdentityKeypair, HybridIdentityPublicKey, HybridSignature,
    PQ_SUITE_ID, PqChannel, PqEnvelope, PqHandshakeFinish, PqcError, ServerPendingHandshake,
    canonical_decision_payload, server_complete_handshake, server_create_handshake_offer,
    verify_hybrid_signature,
};

pub const DEFAULT_HUB_PORT: u16 = 4270;
pub const MAX_HUB_BODY_BYTES: usize = 12 * 1024 * 1024; // 12 MiB for HTML + media attachments
const HANDSHAKE_TTL_MS: u64 = 5 * 60 * 1000;
const MAX_PENDING_HANDSHAKES: usize = 256;

#[derive(Debug, Error)]
pub enum HubServerError {
    #[error("auth store error: {0}")]
    Auth(#[from] HubAuthError),
    #[error("collab store error: {0}")]
    Collab(#[from] CollabStoreError),
    #[error("post-quantum crypto error: {0}")]
    Pqc(#[from] PqcError),
    #[error("failed to bind hub server on {addr}: {source}")]
    Bind {
        addr: SocketAddr,
        #[source]
        source: std::io::Error,
    },
    #[error("failed to read local bound address: {0}")]
    LocalAddr(#[source] std::io::Error),
}

#[derive(Debug, Clone)]
pub struct HubServerConfig {
    pub data_dir: PathBuf,
    pub hub_name: String,
    pub bind_addr: SocketAddr,
    pub public_url: Option<String>,
}

#[derive(Default)]
pub struct PresenceTracker {
    counts: Mutex<HashMap<String, usize>>,
}

impl PresenceTracker {
    pub fn connect(&self, user_id: &str) -> Vec<String> {
        let mut guard = match self.counts.lock() {
            Ok(g) => g,
            Err(_) => return Vec::new(),
        };
        *guard.entry(user_id.to_owned()).or_insert(0) += 1;
        let mut ids: Vec<String> = guard.keys().cloned().collect();
        ids.sort();
        ids
    }

    pub fn disconnect(&self, user_id: &str) -> Vec<String> {
        let mut guard = match self.counts.lock() {
            Ok(g) => g,
            Err(_) => return Vec::new(),
        };
        if let Some(cnt) = guard.get_mut(user_id) {
            if *cnt <= 1 {
                guard.remove(user_id);
            } else {
                *cnt -= 1;
            }
        }
        let mut ids: Vec<String> = guard.keys().cloned().collect();
        ids.sort();
        ids
    }

    pub fn online_set(&self) -> HashSet<String> {
        match self.counts.lock() {
            Ok(g) => g.keys().cloned().collect(),
            Err(_) => HashSet::new(),
        }
    }

    pub fn is_online(&self, user_id: &str) -> bool {
        self.counts
            .lock()
            .map(|g| g.contains_key(user_id))
            .unwrap_or(false)
    }

    pub fn online_count(&self) -> u32 {
        match self.counts.lock() {
            Ok(g) => u32::try_from(g.len()).unwrap_or(u32::MAX),
            Err(_) => 0,
        }
    }
}

#[derive(Clone)]
pub struct HubState {
    pub auth: Arc<HubAuthStore>,
    pub collab: Arc<CollabStore>,
    pub presence: Arc<PresenceTracker>,
    pub server_identity: Arc<HybridIdentityKeypair>,
    pq_handshakes: Arc<Mutex<HashMap<String, ServerPendingHandshake>>>,
    pq_channels: Arc<Mutex<HashMap<String, Arc<Mutex<PqChannel>>>>>,
    event_tx: broadcast::Sender<PushEvent>,
    event_seq: Arc<AtomicU64>,
    pub local_fallback_url: Arc<Mutex<Option<String>>>,
}

impl HubState {
    pub fn open(
        data_dir: &std::path::Path,
        hub_name: &str,
        initial_public_url: Option<&str>,
    ) -> Result<Self, HubServerError> {
        let server_identity = Arc::new(HybridIdentityKeypair::load_or_create(
            &data_dir.join("hub-pq-identity.json"),
        )?);
        let auth = Arc::new(HubAuthStore::open(data_dir, hub_name, initial_public_url)?);
        auth.set_server_fingerprint(server_identity.fingerprint());
        let collab = Arc::new(CollabStore::open_hub(data_dir)?);
        // Ensure existing Hub users are synced into CollabStore roster on startup.
        if let Ok(users) = auth.list_users(&HashSet::new()) {
            for u in users {
                let _ = collab.sync_hub_member(
                    &u.id,
                    &u.name,
                    &u.handle,
                    Some(role_to_str(u.role)),
                    u.email.as_deref(),
                    &u.avatar_color,
                );
            }
        }
        let (event_tx, _) = broadcast::channel(512);
        Ok(Self {
            auth,
            collab,
            presence: Arc::new(PresenceTracker::default()),
            server_identity,
            pq_handshakes: Arc::new(Mutex::new(HashMap::new())),
            pq_channels: Arc::new(Mutex::new(HashMap::new())),
            event_tx,
            event_seq: Arc::new(AtomicU64::new(0)),
            local_fallback_url: Arc::new(Mutex::new(None)),
        })
    }

    pub fn active_pq_channels(&self) -> u32 {
        self.pq_channels
            .lock()
            .map(|g| u32::try_from(g.len()).unwrap_or(u32::MAX))
            .unwrap_or(0)
    }

    pub fn server_info_with_pq(&self) -> Result<harpia_protocol::HubServerInfo, HubAuthError> {
        let mut info = self.auth.server_info(self.presence.online_count())?;
        info.pq_active_channels = self.active_pq_channels();
        Ok(info)
    }

    pub fn set_local_fallback_url(&self, url: String) {
        if let Ok(mut guard) = self.local_fallback_url.lock() {
            *guard = Some(url);
        }
    }

    fn fallback_url(&self) -> Option<String> {
        self.local_fallback_url.lock().ok().and_then(|g| g.clone())
    }

    pub fn emit_event(&self, topic: impl Into<String>, payload: serde_json::Value) {
        let seq = self.event_seq.fetch_add(1, Ordering::Relaxed) + 1;
        let timestamp_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
            .unwrap_or(0);
        let _ = self.event_tx.send(PushEvent {
            topic: topic.into(),
            seq,
            timestamp_ms,
            payload,
        });
    }

    pub fn sync_user_to_collab(&self, user: &HubUserRecord) {
        if let Ok(member) = self.collab.sync_hub_member(
            &user.id,
            &user.name,
            &user.handle,
            Some(role_to_str(user.role)),
            user.email.as_deref(),
            &user.avatar_color,
        ) && let Ok(val) = serde_json::to_value(&member)
        {
            self.emit_event("collab.member.changed", val);
        }
    }
}

pub fn build_hub_router(state: HubState) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE]);

    Router::new()
        .route("/health", get(health_handler))
        .route("/api/hub/v1/info", get(info_handler))
        .route("/api/hub/v1/pq/offer", post(pq_offer_handler))
        .route("/api/hub/v1/pq/finish", post(pq_finish_handler))
        .route(
            "/api/hub/v1/pq/identity",
            post(pq_register_identity_handler),
        )
        .route("/api/hub/v1/auth/bootstrap", post(bootstrap_handler))
        .route("/api/hub/v1/auth/login", post(login_handler))
        .route(
            "/api/hub/v1/auth/accept-invite",
            post(accept_invite_handler),
        )
        .route("/api/hub/v1/auth/logout", post(logout_handler))
        .route("/api/hub/v1/auth/me", get(me_handler))
        .route(
            "/api/hub/v1/users",
            get(list_users_handler).post(create_user_handler),
        )
        .route(
            "/api/hub/v1/users/{id}",
            patch(update_user_handler).delete(delete_user_handler),
        )
        .route(
            "/api/hub/v1/invites",
            get(list_invites_handler).post(create_invite_handler),
        )
        .route("/api/hub/v1/invites/{id}", delete(revoke_invite_handler))
        .route(
            "/api/hub/v1/settings/public-url",
            patch(update_public_url_handler),
        )
        .route(
            "/api/hub/v1/collab/rpc",
            post(collab_rpc_handler).layer(DefaultBodyLimit::max(MAX_HUB_BODY_BYTES)),
        )
        .route(
            "/api/hub/v1/collab/pq-rpc",
            post(collab_pq_rpc_handler).layer(DefaultBodyLimit::max(MAX_HUB_BODY_BYTES)),
        )
        .route("/api/hub/v1/ws", get(hub_ws_handler))
        .route("/hub/join/{token}", get(join_page_handler))
        .route("/collab/review/{token}", get(review_page_handler))
        .route(
            "/api/collab/review/{token}/answer",
            post(review_answer_handler).layer(DefaultBodyLimit::max(1024 * 1024)),
        )
        .with_state(state)
        .layer(cors)
}

pub async fn start_hub_server<F>(
    config: HubServerConfig,
    shutdown: F,
) -> Result<(SocketAddr, HubState, JoinHandle<Result<(), std::io::Error>>), HubServerError>
where
    F: Future<Output = ()> + Send + 'static,
{
    let state = HubState::open(
        &config.data_dir,
        &config.hub_name,
        config.public_url.as_deref(),
    )?;
    let listener = TcpListener::bind(config.bind_addr)
        .await
        .map_err(|source| HubServerError::Bind {
            addr: config.bind_addr,
            source,
        })?;
    let local_addr = listener.local_addr().map_err(HubServerError::LocalAddr)?;
    state.set_local_fallback_url(format!("http://127.0.0.1:{}", local_addr.port()));

    let router = build_hub_router(state.clone());
    let handle = tokio::spawn(async move {
        axum::serve(listener, router)
            .with_graceful_shutdown(shutdown)
            .await
    });
    Ok((local_addr, state, handle))
}

fn auth_err_response(err: HubAuthError) -> Response {
    let status = match err {
        HubAuthError::InvalidArg(_) => StatusCode::BAD_REQUEST,
        HubAuthError::Unauthorized(_) => StatusCode::UNAUTHORIZED,
        HubAuthError::Forbidden(_) => StatusCode::FORBIDDEN,
        HubAuthError::NotFound(_) => StatusCode::NOT_FOUND,
        HubAuthError::Conflict(_) => StatusCode::CONFLICT,
        HubAuthError::RateLimited => StatusCode::TOO_MANY_REQUESTS,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    };
    (
        status,
        Json(serde_json::json!({ "error": err.to_string() })),
    )
        .into_response()
}

fn extract_bearer(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let token = raw
        .strip_prefix("Bearer ")
        .or_else(|| raw.strip_prefix("bearer "))?;
    let trimmed = token.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

fn require_user(headers: &HeaderMap, state: &HubState) -> Result<HubUserRecord, Response> {
    let Some(token) = extract_bearer(headers) else {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "error": "missing Authorization Bearer token" })),
        )
            .into_response());
    };
    state
        .auth
        .verify_token_fast(&token, |uid| state.presence.is_online(uid))
        .map_err(auth_err_response)
}

fn accepts_gzip(headers: &HeaderMap) -> bool {
    headers
        .get(header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|enc| {
            enc.split(',').any(|part| {
                part.trim()
                    .split(';')
                    .next()
                    .is_some_and(|t| t.eq_ignore_ascii_case("gzip"))
            })
        })
}

fn json_maybe_gzip_response<T: serde::Serialize>(headers: &HeaderMap, value: &T) -> Response {
    let Ok(raw) = serde_json::to_vec(value) else {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": "failed to serialize response" })),
        )
            .into_response();
    };
    if raw.len() >= 1024 && accepts_gzip(headers) {
        let mut encoder = GzEncoder::new(Vec::with_capacity(raw.len() / 3), Compression::fast());
        if encoder.write_all(&raw).is_ok()
            && let Ok(compressed) = encoder.finish()
            && compressed.len() < raw.len()
        {
            return (
                StatusCode::OK,
                [
                    (
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("application/json"),
                    ),
                    (header::CONTENT_ENCODING, HeaderValue::from_static("gzip")),
                    (header::VARY, HeaderValue::from_static("Accept-Encoding")),
                ],
                compressed,
            )
                .into_response();
        }
    }
    (
        StatusCode::OK,
        [(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        )],
        raw,
    )
        .into_response()
}

fn require_admin(headers: &HeaderMap, state: &HubState) -> Result<HubUserRecord, Response> {
    let user = require_user(headers, state)?;
    if matches!(user.role, HubUserRole::Owner | HubUserRole::Admin) {
        Ok(user)
    } else {
        Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "hub administrator role required" })),
        )
            .into_response())
    }
}

async fn health_handler(State(state): State<HubState>) -> Response {
    match state.server_info_with_pq() {
        Ok(info) => Json(serde_json::json!({
            "ok": true,
            "service": "harpia-hub",
            "hubName": info.name,
            "onlineCount": info.online_count,
            "pqSuite": info.pq_suite,
            "serverFingerprint": info.server_fingerprint,
            "pqActiveChannels": info.pq_active_channels
        }))
        .into_response(),
        Err(err) => auth_err_response(err),
    }
}

async fn info_handler(State(state): State<HubState>) -> Response {
    match state.server_info_with_pq() {
        Ok(info) => Json(info).into_response(),
        Err(err) => auth_err_response(err),
    }
}

fn now_ms_u64() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

async fn pq_offer_handler(State(state): State<HubState>) -> Response {
    let info = match state.auth.server_info(state.presence.online_count()) {
        Ok(i) => i,
        Err(err) => return auth_err_response(err),
    };
    let identity = Arc::clone(&state.server_identity);
    let hub_id = info.hub_id.clone();
    let now = now_ms_u64();

    let created =
        tokio::task::spawn_blocking(move || server_create_handshake_offer(&hub_id, &identity, now))
            .await;

    let (offer, pending) = match created {
        Ok(pair) => pair,
        Err(err) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": format!("pq offer failed: {err}") })),
            )
                .into_response();
        }
    };

    if let Ok(mut guard) = state.pq_handshakes.lock() {
        let cutoff = now.saturating_sub(HANDSHAKE_TTL_MS);
        guard.retain(|_, h| h.created_at_ms >= cutoff);
        if guard.len() >= MAX_PENDING_HANDSHAKES {
            return (
                StatusCode::TOO_MANY_REQUESTS,
                Json(serde_json::json!({ "error": "too many pending PQ handshakes" })),
            )
                .into_response();
        }
        guard.insert(pending.handshake_id.clone(), pending);
    }

    Json(offer).into_response()
}

async fn pq_finish_handler(
    State(state): State<HubState>,
    Json(finish): Json<PqHandshakeFinish>,
) -> Response {
    let pending = {
        let Ok(mut guard) = state.pq_handshakes.lock() else {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": "pq handshake store unavailable" })),
            )
                .into_response();
        };
        guard.remove(&finish.handshake_id)
    };
    let Some(pending) = pending else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "unknown or expired PQ handshakeId" })),
        )
            .into_response();
    };
    let now = now_ms_u64();
    if now.saturating_sub(pending.created_at_ms) > HANDSHAKE_TTL_MS {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "PQ handshake expired" })),
        )
            .into_response();
    }

    let completed =
        tokio::task::spawn_blocking(move || server_complete_handshake(pending, &finish)).await;
    let (complete, channel) = match completed {
        Ok(Ok(pair)) => pair,
        Ok(Err(err)) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": err.to_string() })),
            )
                .into_response();
        }
        Err(err) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": err.to_string() })),
            )
                .into_response();
        }
    };

    if let Ok(mut channels) = state.pq_channels.lock() {
        channels.insert(complete.channel_id.clone(), Arc::new(Mutex::new(channel)));
    }
    Json(complete).into_response()
}

async fn pq_register_identity_handler(
    headers: HeaderMap,
    State(state): State<HubState>,
    Json(public_key): Json<HybridIdentityPublicKey>,
) -> Response {
    let user = match require_user(&headers, &state) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    match state.auth.register_user_pq_identity(&user.id, &public_key) {
        Ok(fp) => Json(serde_json::json!({
            "ok": true,
            "userId": user.id,
            "fingerprint": fp,
            "suiteId": PQ_SUITE_ID
        }))
        .into_response(),
        Err(err) => auth_err_response(err),
    }
}

async fn bootstrap_handler(
    State(state): State<HubState>,
    Json(params): Json<HubBootstrapParams>,
) -> Response {
    let res = tokio::task::spawn_blocking(move || {
        let auth_res = state.auth.bootstrap_owner(params)?;
        state.sync_user_to_collab(&auth_res.user);
        Ok::<_, HubAuthError>(auth_res)
    })
    .await;
    match res {
        Ok(Ok(auth)) => Json(auth).into_response(),
        Ok(Err(err)) => auth_err_response(err),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn login_handler(
    State(state): State<HubState>,
    Json(params): Json<HubLoginParams>,
) -> Response {
    let online_count = state.presence.online_count();
    let res = tokio::task::spawn_blocking(move || {
        let auth_res = state.auth.login(params, online_count)?;
        state.sync_user_to_collab(&auth_res.user);
        Ok::<_, HubAuthError>(auth_res)
    })
    .await;
    match res {
        Ok(Ok(auth)) => Json(auth).into_response(),
        Ok(Err(err)) => auth_err_response(err),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn accept_invite_handler(
    State(state): State<HubState>,
    Json(params): Json<HubAcceptInviteParams>,
) -> Response {
    let online_count = state.presence.online_count();
    let res = tokio::task::spawn_blocking(move || {
        let auth_res = state.auth.accept_invite(params, online_count)?;
        state.sync_user_to_collab(&auth_res.user);
        Ok::<_, HubAuthError>(auth_res)
    })
    .await;
    match res {
        Ok(Ok(auth)) => Json(auth).into_response(),
        Ok(Err(err)) => auth_err_response(err),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn logout_handler(headers: HeaderMap, State(state): State<HubState>) -> Response {
    let Some(token) = extract_bearer(&headers) else {
        return Json(serde_json::json!({ "ok": true })).into_response();
    };
    match state.auth.logout(&token) {
        Ok(revoked) => Json(serde_json::json!({ "ok": true, "revoked": revoked })).into_response(),
        Err(err) => auth_err_response(err),
    }
}

async fn me_handler(headers: HeaderMap, State(state): State<HubState>) -> Response {
    let user = match require_user(&headers, &state) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let online_ids: Vec<String> = state.presence.online_set().into_iter().collect();
    match state.server_info_with_pq() {
        Ok(server) => Json(serde_json::json!({
            "user": user,
            "server": server,
            "onlineUserIds": online_ids
        }))
        .into_response(),
        Err(err) => auth_err_response(err),
    }
}

async fn list_users_handler(headers: HeaderMap, State(state): State<HubState>) -> Response {
    if let Err(resp) = require_user(&headers, &state) {
        return resp;
    }
    let online = state.presence.online_set();
    match state.auth.list_users(&online) {
        Ok(users) => Json(users).into_response(),
        Err(err) => auth_err_response(err),
    }
}

async fn create_user_handler(
    headers: HeaderMap,
    State(state): State<HubState>,
    Json(params): Json<HubCreateUserParams>,
) -> Response {
    if let Err(resp) = require_admin(&headers, &state) {
        return resp;
    }
    let res = tokio::task::spawn_blocking(move || {
        let created = state.auth.create_user(params)?;
        state.sync_user_to_collab(&created);
        Ok::<_, HubAuthError>(created)
    })
    .await;
    match res {
        Ok(Ok(user)) => Json(user).into_response(),
        Ok(Err(err)) => auth_err_response(err),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PatchUserPayload {
    name: Option<String>,
    email: Option<String>,
    role: Option<HubUserRole>,
    active: Option<bool>,
    new_password: Option<String>,
}

async fn update_user_handler(
    headers: HeaderMap,
    Path(id): Path<String>,
    State(state): State<HubState>,
    Json(payload): Json<PatchUserPayload>,
) -> Response {
    if let Err(resp) = require_admin(&headers, &state) {
        return resp;
    }
    let online = state.presence.online_set();
    let res = tokio::task::spawn_blocking(move || {
        let updated = state.auth.update_user(
            HubUpdateUserParams {
                id,
                name: payload.name,
                email: payload.email,
                role: payload.role,
                active: payload.active,
                new_password: payload.new_password,
            },
            &online,
        )?;
        state.sync_user_to_collab(&updated);
        Ok::<_, HubAuthError>(updated)
    })
    .await;
    match res {
        Ok(Ok(user)) => Json(user).into_response(),
        Ok(Err(err)) => auth_err_response(err),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn delete_user_handler(
    headers: HeaderMap,
    Path(id): Path<String>,
    State(state): State<HubState>,
) -> Response {
    if let Err(resp) = require_admin(&headers, &state) {
        return resp;
    }
    match state.auth.delete_user(&id) {
        Ok(deleted) => {
            if deleted {
                let _ = state.collab.remove_hub_member(&id);
                state.emit_event(
                    "collab.member.changed",
                    serde_json::json!({ "deletedId": id }),
                );
            }
            Json(serde_json::json!({ "deleted": deleted })).into_response()
        }
        Err(err) => auth_err_response(err),
    }
}

async fn list_invites_handler(headers: HeaderMap, State(state): State<HubState>) -> Response {
    if let Err(resp) = require_admin(&headers, &state) {
        return resp;
    }
    let fallback = state.fallback_url();
    match state.auth.list_invites(fallback.as_deref()) {
        Ok(list) => Json(list).into_response(),
        Err(err) => auth_err_response(err),
    }
}

async fn create_invite_handler(
    headers: HeaderMap,
    State(state): State<HubState>,
    Json(params): Json<HubCreateInviteParams>,
) -> Response {
    let admin = match require_admin(&headers, &state) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let fallback = state.fallback_url();
    match state
        .auth
        .create_invite(&admin.id, params, fallback.as_deref())
    {
        Ok(invite) => Json(invite).into_response(),
        Err(err) => auth_err_response(err),
    }
}

async fn revoke_invite_handler(
    headers: HeaderMap,
    Path(id): Path<String>,
    State(state): State<HubState>,
) -> Response {
    if let Err(resp) = require_admin(&headers, &state) {
        return resp;
    }
    match state.auth.revoke_invite(&id) {
        Ok(revoked) => Json(serde_json::json!({ "revoked": revoked })).into_response(),
        Err(err) => auth_err_response(err),
    }
}

async fn update_public_url_handler(
    headers: HeaderMap,
    State(state): State<HubState>,
    Json(params): Json<HubHostUpdatePublicUrlParams>,
) -> Response {
    if let Err(resp) = require_admin(&headers, &state) {
        return resp;
    }
    match state
        .auth
        .set_public_url(params.public_url.as_deref(), state.presence.online_count())
    {
        Ok(info) => Json(info).into_response(),
        Err(err) => auth_err_response(err),
    }
}

// -----------------------------------------------------------------------------
// Authenticated Collab JSON-RPC over Hub Server
// -----------------------------------------------------------------------------

async fn collab_rpc_handler(
    headers: HeaderMap,
    State(state): State<HubState>,
    Json(req): Json<RpcRequest>,
) -> Response {
    let user = match require_user(&headers, &state) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let req_id = req.id.clone();
    let res =
        tokio::task::spawn_blocking(move || dispatch_hub_collab_rpc(&state, &user, req)).await;
    match res {
        Ok(rpc_resp) => json_maybe_gzip_response(&headers, &rpc_resp),
        Err(err) => Json(RpcResponse::failure(
            req_id,
            RpcErrorCode::InternalError,
            format!("hub rpc task failed: {err}"),
        ))
        .into_response(),
    }
}

async fn collab_pq_rpc_handler(
    headers: HeaderMap,
    State(state): State<HubState>,
    Json(envelope): Json<PqEnvelope>,
) -> Response {
    let user = match require_user(&headers, &state) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let channel = {
        let Ok(guard) = state.pq_channels.lock() else {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": "pq channel store unavailable" })),
            )
                .into_response();
        };
        guard.get(&envelope.channel_id).cloned()
    };
    let Some(channel) = channel else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "error": "unknown or expired PQ channel; re-handshake required" })),
        )
            .into_response();
    };

    let client_accepts_pq_gzip = headers
        .get("x-harpia-pq-encoding")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("gzip"));

    let res = tokio::task::spawn_blocking(move || -> Result<PqEnvelope, String> {
        let plaintext = {
            let mut ch = channel
                .lock()
                .map_err(|_| "pq channel lock poisoned".to_owned())?;
            ch.open(&envelope).map_err(|e| e.to_string())?
        };
        let req: RpcRequest = serde_json::from_slice(&plaintext)
            .map_err(|e| format!("invalid decrypted RPC request: {e}"))?;
        let rpc_resp = dispatch_hub_collab_rpc(&state, &user, req);
        let resp_bytes =
            serde_json::to_vec(&rpc_resp).map_err(|e| format!("serialize RPC response: {e}"))?;
        // Compress large collab RPC payloads (HTML artifacts, topics, messages) before AES-256-GCM
        // when the client advertises support via `x-harpia-pq-encoding: gzip`.
        // Safe: collab RPC responses carry zero auth tokens or passwords, and gzip magic (0x1f 0x8b)
        // is unambiguous against JSON ('{').
        let payload_to_seal = if client_accepts_pq_gzip && resp_bytes.len() >= 1024 {
            let mut encoder = GzEncoder::new(
                Vec::with_capacity(resp_bytes.len() / 4),
                Compression::fast(),
            );
            if encoder.write_all(&resp_bytes).is_ok()
                && let Ok(compressed) = encoder.finish()
                && compressed.len() < resp_bytes.len()
            {
                compressed
            } else {
                resp_bytes
            }
        } else {
            resp_bytes
        };
        let mut ch = channel
            .lock()
            .map_err(|_| "pq channel lock poisoned".to_owned())?;
        ch.seal(&payload_to_seal).map_err(|e| e.to_string())
    })
    .await;

    match res {
        Ok(Ok(sealed_resp)) => json_maybe_gzip_response(&headers, &sealed_resp),
        Ok(Err(msg)) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": msg })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

fn collab_err(id: String, err: CollabStoreError) -> RpcResponse {
    let code = match &err {
        CollabStoreError::InvalidArg(_)
        | CollabStoreError::NotFound(_)
        | CollabStoreError::Conflict(_) => RpcErrorCode::InvalidParams,
        _ => RpcErrorCode::InternalError,
    };
    RpcResponse::failure(id, code, err.to_string())
}

fn ok_json<T: serde::Serialize>(id: String, value: &T) -> RpcResponse {
    match serde_json::to_value(value) {
        Ok(v) => RpcResponse::success(id, v),
        Err(e) => RpcResponse::failure(id, RpcErrorCode::InternalError, e.to_string()),
    }
}

fn dispatch_hub_collab_rpc(state: &HubState, user: &HubUserRecord, req: RpcRequest) -> RpcResponse {
    match req.method.as_str() {
        "collab.member.list" => match state.collab.list_members() {
            Ok(mut list) => {
                // Mark the currently authenticated user as `isSelf = true` for their own desktop UI.
                for m in &mut list {
                    m.is_self = m.id == user.id;
                }
                list.sort_by(|a, b| b.is_self.cmp(&a.is_self).then(a.name.cmp(&b.name)));
                ok_json(req.id, &list)
            }
            Err(e) => collab_err(req.id, e),
        },
        "collab.topic.list" => {
            let params: ListCollabTopicsParams = if req.params.is_null() {
                ListCollabTopicsParams::default()
            } else {
                match serde_json::from_value(req.params) {
                    Ok(p) => p,
                    Err(e) => {
                        return RpcResponse::failure(
                            req.id,
                            RpcErrorCode::InvalidParams,
                            e.to_string(),
                        );
                    }
                }
            };
            match state.collab.list_topics(params) {
                Ok(list) => ok_json(req.id, &list),
                Err(e) => collab_err(req.id, e),
            }
        }
        "collab.topic.create" => {
            let mut params: CreateCollabTopicParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(e) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        e.to_string(),
                    );
                }
            };
            let members = params.member_ids.get_or_insert_with(Vec::new);
            if !members.contains(&user.id) {
                members.insert(0, user.id.clone());
            }
            match state.collab.create_topic(params) {
                Ok(topic) => {
                    if let Ok(v) = serde_json::to_value(&topic) {
                        state.emit_event("collab.topic.changed", v);
                    }
                    ok_json(req.id, &topic)
                }
                Err(e) => collab_err(req.id, e),
            }
        }
        "collab.topic.update" => {
            let params: UpdateCollabTopicParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(e) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        e.to_string(),
                    );
                }
            };
            match state.collab.update_topic(params) {
                Ok(topic) => {
                    if let Ok(v) = serde_json::to_value(&topic) {
                        state.emit_event("collab.topic.changed", v);
                    }
                    ok_json(req.id, &topic)
                }
                Err(e) => collab_err(req.id, e),
            }
        }
        "collab.topic.markRead" => {
            let params: CollabTopicIdParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(e) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        e.to_string(),
                    );
                }
            };
            match state.collab.mark_topic_read(&params.id) {
                Ok(topic) => {
                    if let Ok(v) = serde_json::to_value(&topic) {
                        state.emit_event("collab.topic.changed", v);
                    }
                    ok_json(req.id, &topic)
                }
                Err(e) => collab_err(req.id, e),
            }
        }
        "collab.topic.delete" => {
            let params: CollabTopicIdParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(e) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        e.to_string(),
                    );
                }
            };
            match state.collab.delete_topic(&params.id) {
                Ok(deleted) => {
                    if deleted {
                        state.emit_event(
                            "collab.topic.changed",
                            serde_json::json!({ "deletedId": params.id }),
                        );
                    }
                    ok_json(req.id, &deleted)
                }
                Err(e) => collab_err(req.id, e),
            }
        }
        "collab.message.list" => {
            let params: ListCollabMessagesParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(e) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        e.to_string(),
                    );
                }
            };
            match state.collab.list_messages(params) {
                Ok(list) => ok_json(req.id, &list),
                Err(e) => collab_err(req.id, e),
            }
        }
        "collab.message.send" => {
            let mut params: SendCollabMessageParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(e) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        e.to_string(),
                    );
                }
            };
            // Bind sender identity to the authenticated Hub user (prevents impersonation).
            if params.sender_kind.unwrap_or(CollabSenderKind::Human) == CollabSenderKind::Human {
                params.sender_member_id = Some(user.id.clone());
                params.sender_name = Some(user.name.clone());
            }
            match state.collab.send_message(params) {
                Ok((msg, topic)) => {
                    if let Ok(v) = serde_json::to_value(&msg) {
                        state.emit_event("collab.message.created", v);
                    }
                    if let Ok(v) = serde_json::to_value(&topic) {
                        state.emit_event("collab.topic.changed", v);
                    }
                    ok_json(req.id, &msg)
                }
                Err(e) => collab_err(req.id, e),
            }
        }
        "collab.decision.answer" => {
            let mut params: AnswerCollabDecisionParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(e) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        e.to_string(),
                    );
                }
            };
            // Bind responder identity to the authenticated Hub user.
            params.answered_by_member_id = Some(user.id.clone());
            params.answered_by_name = Some(user.name.clone());

            let mut pq_verified = false;
            let mut pq_signer_fp: Option<String> = None;
            let sig_json = params.pq_signature_json.clone();
            let mut pk_json = params.pq_signer_public_key_json.clone();

            if let Some(ref raw_sig) = sig_json {
                let sig: HybridSignature = match serde_json::from_str(raw_sig) {
                    Ok(s) => s,
                    Err(e) => {
                        return RpcResponse::failure(
                            req.id,
                            RpcErrorCode::InvalidParams,
                            format!("invalid hybrid PQ decision signature JSON: {e}"),
                        );
                    }
                };
                let supplied_pk: Option<HybridIdentityPublicKey> = match pk_json.as_deref() {
                    Some(raw_pk) => match serde_json::from_str(raw_pk) {
                        Ok(pk) => Some(pk),
                        Err(e) => {
                            return RpcResponse::failure(
                                req.id,
                                RpcErrorCode::InvalidParams,
                                format!("invalid hybrid PQ signer public key JSON: {e}"),
                            );
                        }
                    },
                    None => None,
                };
                let registered_pk = match state.auth.get_user_pq_public_key(&user.id) {
                    Ok(pk) => pk,
                    Err(e) => {
                        return RpcResponse::failure(
                            req.id,
                            RpcErrorCode::InternalError,
                            e.to_string(),
                        );
                    }
                };
                let signer_pk = match (registered_pk, supplied_pk) {
                    (Some(reg), Some(sup)) => {
                        if reg.fingerprint != sup.fingerprint {
                            return RpcResponse::failure(
                                req.id,
                                RpcErrorCode::InvalidParams,
                                "PQ signer public key does not match user's registered PQ identity"
                                    .to_owned(),
                            );
                        }
                        reg
                    }
                    (Some(reg), None) => reg,
                    (None, Some(sup)) => {
                        if let Err(e) = state.auth.register_user_pq_identity(&user.id, &sup) {
                            return RpcResponse::failure(
                                req.id,
                                RpcErrorCode::InvalidParams,
                                e.to_string(),
                            );
                        }
                        sup
                    }
                    (None, None) => {
                        return RpcResponse::failure(
                            req.id,
                            RpcErrorCode::InvalidParams,
                            "missing signer PQ public key for signed decision".to_owned(),
                        );
                    }
                };

                // Resolve target decision to build canonical signed payload.
                let target_decision = match (
                    params
                        .decision_id
                        .as_deref()
                        .filter(|s| !s.trim().is_empty()),
                    params
                        .share_token
                        .as_deref()
                        .filter(|s| !s.trim().is_empty()),
                ) {
                    (Some(id), _) => state.collab.get_decision(id).ok().flatten(),
                    (None, Some(tok)) => state
                        .collab
                        .get_review_context_by_token(tok)
                        .ok()
                        .flatten()
                        .map(|ctx| ctx.decision),
                    _ => None,
                };
                let Some(target) = target_decision else {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        "decision not found for PQ signature verification".to_owned(),
                    );
                };
                let hub_id = match state.auth.server_info(0) {
                    Ok(info) => info.hub_id,
                    Err(e) => {
                        return RpcResponse::failure(
                            req.id,
                            RpcErrorCode::InternalError,
                            e.to_string(),
                        );
                    }
                };
                let payload = canonical_decision_payload(
                    &hub_id,
                    &target.topic_id,
                    &target.id,
                    params
                        .selected_option_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty()),
                    params
                        .custom_answer
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty()),
                    params
                        .comment
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty()),
                    params.verdict.map(decision_verdict_to_str),
                    &user.id,
                );
                if let Err(e) =
                    verify_hybrid_signature(&signer_pk, DECISION_SIG_DOMAIN, &payload, &sig)
                {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("hybrid post-quantum decision signature verification failed: {e}"),
                    );
                }
                pq_verified = true;
                pq_signer_fp = Some(signer_pk.fingerprint.clone());
                pk_json = serde_json::to_string(&signer_pk).ok();
            }

            match state.collab.answer_decision_with_pq(
                params,
                pq_verified,
                pq_signer_fp,
                sig_json,
                pk_json,
            ) {
                Ok(outcome) => {
                    if let Ok(v) = serde_json::to_value(&outcome.reply_message) {
                        state.emit_event("collab.message.created", v);
                    }
                    if let Ok(v) = serde_json::to_value(&outcome.topic) {
                        state.emit_event("collab.topic.changed", v);
                    }
                    if let Ok(v) = serde_json::to_value(&outcome.event) {
                        state.emit_event("collab.decision.answered", v);
                    }
                    ok_json(req.id, &outcome.decision)
                }
                Err(e) => collab_err(req.id, e),
            }
        }
        "collab.decision.cancel" => {
            let params: CancelCollabDecisionParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(e) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        e.to_string(),
                    );
                }
            };
            match state.collab.cancel_decision(params) {
                Ok((decision, topic)) => {
                    if let Ok(v) = serde_json::to_value(&topic) {
                        state.emit_event("collab.topic.changed", v);
                    }
                    ok_json(req.id, &decision)
                }
                Err(e) => collab_err(req.id, e),
            }
        }
        "collab.decision.list" => {
            let params: ListCollabDecisionsParams = if req.params.is_null() {
                ListCollabDecisionsParams::default()
            } else {
                match serde_json::from_value(req.params) {
                    Ok(p) => p,
                    Err(e) => {
                        return RpcResponse::failure(
                            req.id,
                            RpcErrorCode::InvalidParams,
                            e.to_string(),
                        );
                    }
                }
            };
            match state.collab.list_decisions(params) {
                Ok(list) => ok_json(req.id, &list),
                Err(e) => collab_err(req.id, e),
            }
        }
        "collab.decision.markResumed" => {
            let params: MarkDecisionResumedParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(e) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        e.to_string(),
                    );
                }
            };
            match state.collab.mark_decision_resumed(&params.decision_id) {
                Ok(decision) => ok_json(req.id, &decision),
                Err(e) => collab_err(req.id, e),
            }
        }
        "collab.annotation.list" => {
            let params: ListCollabAnnotationsParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(e) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        e.to_string(),
                    );
                }
            };
            match state.collab.list_annotations(params) {
                Ok(list) => ok_json(req.id, &list),
                Err(e) => collab_err(req.id, e),
            }
        }
        "collab.annotation.create" => {
            let mut params: CreateCollabAnnotationParams = match serde_json::from_value(req.params)
            {
                Ok(p) => p,
                Err(e) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        e.to_string(),
                    );
                }
            };
            // Bind author strictly to the authenticated Hub session user.
            params.author_member_id = Some(user.id.clone());
            params.author_name = Some(user.name.clone());
            match state.collab.create_annotation(params) {
                Ok(ann) => {
                    if let Ok(v) = serde_json::to_value(&ann) {
                        state.emit_event("collab.annotation.changed", v);
                    }
                    ok_json(req.id, &ann)
                }
                Err(e) => collab_err(req.id, e),
            }
        }
        "collab.annotation.update" => {
            let mut params: UpdateCollabAnnotationParams = match serde_json::from_value(req.params)
            {
                Ok(p) => p,
                Err(e) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        e.to_string(),
                    );
                }
            };
            // Only the original author or Owner/Admin may edit someone else's comment text.
            if params.comment.is_some()
                && !matches!(user.role, HubUserRole::Owner | HubUserRole::Admin)
                && let Ok(Some(existing)) = state.collab.get_annotation(&params.id)
                && existing.author_member_id.as_deref() != Some(user.id.as_str())
            {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::PolicyDenied,
                    "only the annotation author or a Hub admin may edit this note".to_owned(),
                );
            }
            if params.status.is_some() {
                params.resolved_by_name = Some(user.name.clone());
            }
            match state.collab.update_annotation(params) {
                Ok(ann) => {
                    if let Ok(v) = serde_json::to_value(&ann) {
                        state.emit_event("collab.annotation.changed", v);
                    }
                    ok_json(req.id, &ann)
                }
                Err(e) => collab_err(req.id, e),
            }
        }
        "collab.annotation.delete" => {
            let params: DeleteCollabAnnotationParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(e) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        e.to_string(),
                    );
                }
            };
            if !matches!(user.role, HubUserRole::Owner | HubUserRole::Admin)
                && let Ok(Some(existing)) = state.collab.get_annotation(&params.id)
                && existing.author_member_id.as_deref() != Some(user.id.as_str())
            {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::PolicyDenied,
                    "only the annotation author or a Hub admin may delete this note".to_owned(),
                );
            }
            match state.collab.delete_annotation(params) {
                Ok(deleted) => {
                    if let Some(ref removed) = deleted {
                        state.emit_event(
                            "collab.annotation.changed",
                            serde_json::json!({
                                "deletedId": removed.id,
                                "topicId": removed.topic_id,
                                "messageId": removed.message_id,
                                "attachmentId": removed.attachment_id
                            }),
                        );
                    }
                    ok_json(req.id, &deleted.is_some())
                }
                Err(e) => collab_err(req.id, e),
            }
        }
        "collab.feedback.bundle" => {
            let params: CollabFeedbackBundleParams = match serde_json::from_value(req.params) {
                Ok(p) => p,
                Err(e) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        e.to_string(),
                    );
                }
            };
            match state.collab.build_feedback_bundle(params) {
                Ok(bundle) => ok_json(req.id, &bundle),
                Err(e) => collab_err(req.id, e),
            }
        }
        other => RpcResponse::failure(
            req.id,
            RpcErrorCode::MethodNotFound,
            format!("unsupported hub collab method '{other}'"),
        ),
    }
}

// -----------------------------------------------------------------------------
// Authenticated Real-Time WebSocket Sync + Presence
// -----------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WsAuthFrame {
    #[serde(rename = "type")]
    kind: String,
    token: Option<String>,
    pq_channel_id: Option<String>,
}

async fn hub_ws_handler(
    headers: HeaderMap,
    ws: WebSocketUpgrade,
    State(state): State<HubState>,
) -> Response {
    let header_token = extract_bearer(&headers);
    let header_pq_channel = headers
        .get("x-harpia-pq-channel")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    ws.max_message_size(4 * 1024 * 1024)
        .on_upgrade(move |socket| handle_hub_ws(socket, state, header_token, header_pq_channel))
}

async fn handle_hub_ws(
    socket: WebSocket,
    state: HubState,
    header_token: Option<String>,
    header_pq_channel: Option<String>,
) {
    let (mut sender, mut receiver) = socket.split();

    // Authenticate either via Authorization header (native clients) or first JSON auth frame (browsers).
    let (raw_token, pq_channel_id) = if let Some(tok) = header_token {
        (tok, header_pq_channel)
    } else {
        let auth_frame = tokio::time::timeout(Duration::from_secs(10), receiver.next()).await;
        match auth_frame {
            Ok(Some(Ok(Message::Text(text)))) => match serde_json::from_str::<WsAuthFrame>(&text) {
                Ok(frame) if frame.kind == "auth" => match frame.token {
                    Some(tok) if !tok.trim().is_empty() => {
                        (tok, frame.pq_channel_id.or(header_pq_channel))
                    }
                    _ => {
                        let _ = sender
                            .send(Message::Text(
                                r#"{"type":"auth_error","error":"missing token"}"#.into(),
                            ))
                            .await;
                        return;
                    }
                },
                _ => {
                    let _ = sender
                        .send(Message::Text(
                            r#"{"type":"auth_error","error":"expected auth frame"}"#.into(),
                        ))
                        .await;
                    return;
                }
            },
            _ => return,
        }
    };

    let bound_pq_channel: Option<Arc<Mutex<PqChannel>>> = if let Some(ref cid) = pq_channel_id {
        let found = state
            .pq_channels
            .lock()
            .ok()
            .and_then(|g| g.get(cid).cloned());
        if found.is_none() {
            let _ = sender
                .send(Message::Text(
                    r#"{"type":"auth_error","error":"unknown or expired pqChannelId"}"#.into(),
                ))
                .await;
            return;
        }
        found
    } else {
        None
    };

    let online_snapshot = state.presence.online_set();
    let user = match state.auth.verify_token(&raw_token, &online_snapshot) {
        Ok(u) => u,
        Err(err) => {
            let payload = serde_json::json!({ "type": "auth_error", "error": err.to_string() });
            if let Ok(s) = serde_json::to_string(&payload) {
                let _ = sender.send(Message::Text(s.into())).await;
            }
            return;
        }
    };

    state.auth.touch_last_seen(&user.id);
    let online_ids = state.presence.connect(&user.id);
    let auth_ok = serde_json::json!({
        "type": "auth_ok",
        "user": user,
        "onlineUserIds": online_ids,
        "pqProtected": bound_pq_channel.is_some(),
        "pqSuite": PQ_SUITE_ID,
        "serverFingerprint": state.server_identity.fingerprint()
    });
    if let Ok(s) = serde_json::to_string(&auth_ok)
        && sender.send(Message::Text(s.into())).await.is_err()
    {
        state.presence.disconnect(&user.id);
        return;
    }
    state.emit_event(
        "hub.presence",
        serde_json::json!({ "onlineUserIds": online_ids }),
    );

    let (tx, mut rx) = tokio::sync::mpsc::channel::<Message>(256);
    let writer = tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            if sender.send(msg).await.is_err() {
                break;
            }
        }
    });

    let mut event_rx = state.event_tx.subscribe();
    let tx_events = tx.clone();
    let pq_for_events = bound_pq_channel.clone();
    let event_pump = tokio::spawn(async move {
        loop {
            match event_rx.recv().await {
                Ok(evt) => {
                    let wire_text = if let Some(ref ch_arc) = pq_for_events {
                        let Ok(plain_bytes) =
                            serde_json::to_vec(&serde_json::json!({ "event": evt }))
                        else {
                            continue;
                        };
                        let sealed = ch_arc
                            .lock()
                            .ok()
                            .and_then(|mut ch| ch.seal(&plain_bytes).ok());
                        let Some(envelope) = sealed else {
                            break;
                        };
                        serde_json::to_string(&serde_json::json!({
                            "type": "pq.envelope",
                            "envelope": envelope
                        }))
                        .ok()
                    } else {
                        serde_json::to_string(&serde_json::json!({ "event": evt })).ok()
                    };
                    if let Some(serialized) = wire_text
                        && tx_events
                            .send(Message::Text(serialized.into()))
                            .await
                            .is_err()
                    {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    while let Some(item) = receiver.next().await {
        match item {
            Ok(Message::Text(text)) => {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text)
                    && val.get("type").and_then(|v| v.as_str()) == Some("ping")
                {
                    let _ = tx.send(Message::Text(r#"{"type":"pong"}"#.into())).await;
                }
            }
            Ok(Message::Ping(p)) => {
                if tx.send(Message::Pong(p)).await.is_err() {
                    break;
                }
            }
            Ok(Message::Close(_)) | Err(_) => break,
            _ => {}
        }
    }

    event_pump.abort();
    drop(tx);
    let _ = writer.await;
    state.auth.touch_last_seen(&user.id);
    let remaining = state.presence.disconnect(&user.id);
    state.emit_event(
        "hub.presence",
        serde_json::json!({ "onlineUserIds": remaining }),
    );
}

// -----------------------------------------------------------------------------
// Browser Join Page (/hub/join/{token}) & Artifact Review Page (/collab/review/{token})
// -----------------------------------------------------------------------------

fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn safe_json_for_script<T: serde::Serialize>(value: &T) -> Result<String, serde_json::Error> {
    let raw = serde_json::to_string(value)?;
    Ok(raw
        .replace('&', "\\u0026")
        .replace('<', "\\u003c")
        .replace('>', "\\u003e"))
}

async fn join_page_handler(Path(token): Path<String>, State(state): State<HubState>) -> Response {
    let fallback = state.fallback_url();
    let preview = match state.auth.get_invite_preview(&token, fallback.as_deref()) {
        Ok(Some(p)) => p,
        Ok(None) => {
            return (
                StatusCode::NOT_FOUND,
                Html(
                    r#"<!doctype html><html><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#0F1115;color:#F5F7FA;font-family:system-ui,sans-serif"><div style="max-width:420px;padding:28px;border-radius:14px;background:#161921;border:1px solid #272C38;text-align:center"><h1 style="margin:0 0 8px;font-size:18px">Invite unavailable</h1><p style="margin:0;color:#98A2B3;font-size:14px">This Harpia Hub invite link has expired, been revoked, or already been used.</p></div></body></html>"#,
                ),
            )
                .into_response();
        }
        Err(err) => return auth_err_response(err),
    };

    let hub_name = escape_html(&preview.hub_name);
    let role = escape_html(role_to_str(preview.role));
    let join_code = escape_html(&preview.join_code);
    let token_json = safe_json_for_script(&token).unwrap_or_else(|_| "\"\"".to_owned());
    let join_code_json =
        safe_json_for_script(&preview.join_code).unwrap_or_else(|_| "\"\"".to_owned());

    let html = format!(
        r##"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Join {hub_name} - Harpia Hub</title>
<style>
  :root {{ --bg:#0F1115; --panel:#161921; --border:#272C38; --text:#F5F7FA; --muted:#98A2B3; --accent:#D9531E; --ok:#10B981; }}
  * {{ box-sizing:border-box; }}
  body {{ margin:0; min-height:100vh; display:grid; place-items:center; padding:20px; background:var(--bg); color:var(--text); font-family:Inter,system-ui,-apple-system,sans-serif; }}
  .card {{ width:100%; max-width:440px; padding:26px; border-radius:14px; background:var(--panel); border:1px solid var(--border); }}
  .badge {{ display:inline-flex; align-items:center; gap:8px; font-size:12px; color:#FDBA74; background:rgba(217,83,30,0.14); border:1px solid rgba(217,83,30,0.35); border-radius:999px; padding:4px 10px; }}
  h1 {{ margin:14px 0 6px; font-size:20px; }}
  p.sub {{ margin:0 0 18px; color:var(--muted); font-size:13px; line-height:1.5; }}
  label {{ display:flex; flex-direction:column; gap:6px; margin-bottom:12px; font-size:12px; color:var(--muted); }}
  input {{ width:100%; padding:10px 12px; border-radius:8px; border:1px solid var(--border); background:#0F1115; color:var(--text); font:inherit; font-size:13px; }}
  button.primary {{ width:100%; padding:11px 16px; border-radius:9px; border:0; background:var(--accent); color:#fff; font-weight:600; font-size:14px; cursor:pointer; }}
  button.secondary {{ width:100%; margin-top:10px; padding:9px 14px; border-radius:9px; border:1px solid var(--border); background:#0F1115; color:var(--text); font-size:12px; cursor:pointer; }}
  .code-box {{ margin-top:16px; padding:10px 12px; border-radius:8px; background:#0B0D11; border:1px solid var(--border); font-family:monospace; font-size:11px; color:#CBD5E1; word-break:break-all; }}
  .msg {{ margin-top:12px; padding:10px 12px; border-radius:8px; font-size:13px; display:none; }}
  .msg.ok {{ display:block; background:rgba(16,185,129,0.14); border:1px solid rgba(16,185,129,0.4); color:#A7F3D0; }}
  .msg.err {{ display:block; background:rgba(220,38,38,0.14); border:1px solid rgba(220,38,38,0.4); color:#FCA5A5; }}
</style>
</head>
<body>
  <div class="card">
    <span class="badge">Harpia Hub Invite · Role: {role}</span>
    <h1>Join {hub_name}</h1>
    <p class="sub">Create your team account below, or paste the Join Code directly inside Harpia Desktop.</p>
    <form id="joinForm">
      <label>Your name <input id="name" required placeholder="e.g. Kermit" /></label>
      <label>Handle <input id="handle" placeholder="e.g. kermit (optional)" /></label>
      <label>Password (min 6 chars) <input id="password" type="password" required minlength="6" /></label>
      <button type="submit" class="primary" id="submitBtn">Create Account &amp; Join</button>
    </form>
    <div id="statusMsg" class="msg"></div>
    <div class="code-box">{join_code}</div>
    <button type="button" class="secondary" id="copyBtn">Copy Join Code for Harpia Desktop</button>
  </div>
  <script>
  (function() {{
    var inviteToken = {token_json};
    var joinCode = {join_code_json};
    var msgEl = document.getElementById('statusMsg');
    document.getElementById('copyBtn').addEventListener('click', function() {{
      if (navigator.clipboard) navigator.clipboard.writeText(joinCode);
      msgEl.className = 'msg ok';
      msgEl.textContent = 'Join Code copied! Open Harpia Desktop -> Team -> Connect to Hub and paste it.';
    }});
    document.getElementById('joinForm').addEventListener('submit', function(e) {{
      e.preventDefault();
      var btn = document.getElementById('submitBtn');
      btn.disabled = true;
      btn.textContent = 'Joining...';
      fetch('/api/hub/v1/auth/accept-invite', {{
        method: 'POST',
        headers: {{ 'Content-Type': 'application/json' }},
        body: JSON.stringify({{
          inviteToken: inviteToken,
          name: document.getElementById('name').value.trim(),
          handle: document.getElementById('handle').value.trim() || null,
          password: document.getElementById('password').value,
          deviceName: 'Browser Onboarding'
        }})
      }}).then(function(r) {{
        return r.json().then(function(d) {{ return {{ ok: r.ok, data: d }}; }});
      }}).then(function(res) {{
        if (!res.ok) throw new Error((res.data && res.data.error) || 'Failed to join');
        msgEl.className = 'msg ok';
        msgEl.textContent = 'Welcome, ' + res.data.user.name + ' (@' + res.data.user.handle + ')! Sign in inside Harpia Desktop using this server URL and your handle + password.';
        btn.textContent = 'Joined';
      }}).catch(function(err) {{
        msgEl.className = 'msg err';
        msgEl.textContent = err.message || 'Could not join hub.';
        btn.disabled = false;
        btn.textContent = 'Create Account & Join';
      }});
    }});
  }})();
  </script>
</body>
</html>"##
    );

    let mut resp = Html(html).into_response();
    resp.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'",
        ),
    );
    resp
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewAnswerPayload {
    selected_option_id: Option<String>,
    custom_answer: Option<String>,
    comment: Option<String>,
    answered_by_member_id: Option<String>,
    answered_by_name: Option<String>,
}

async fn review_page_handler(Path(token): Path<String>, State(state): State<HubState>) -> Response {
    let ctx = match state.collab.get_review_context_by_token(&token) {
        Ok(Some(c)) => c,
        Ok(None) => {
            return (
                StatusCode::NOT_FOUND,
                Html("<!doctype html><html><body style=\"background:#0F1115;color:#F5F7FA;font-family:system-ui;padding:40px;text-align:center\"><h1>Decision review not found</h1></body></html>"),
            )
                .into_response();
        }
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };

    let Ok(html) = render_review_html(&ctx) else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let mut resp = Html(html).into_response();
    resp.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'self' 'unsafe-inline' data: blob:; frame-src 'self' data: blob:; img-src 'self' https: http: data:; media-src 'self' https: http: data:; connect-src 'self'; base-uri 'none'; form-action 'self'",
        ),
    );
    resp
}

async fn review_answer_handler(
    Path(token): Path<String>,
    State(state): State<HubState>,
    Json(payload): Json<ReviewAnswerPayload>,
) -> Response {
    let res = tokio::task::spawn_blocking(move || {
        let outcome = state.collab.answer_decision(AnswerCollabDecisionParams {
            decision_id: None,
            share_token: Some(token),
            selected_option_id: payload.selected_option_id,
            custom_answer: payload.custom_answer,
            comment: payload.comment,
            verdict: None,
            answered_by_member_id: payload.answered_by_member_id,
            answered_by_name: payload.answered_by_name,
            pq_signature_json: None,
            pq_signer_public_key_json: None,
        })?;
        if let Ok(v) = serde_json::to_value(&outcome.reply_message) {
            state.emit_event("collab.message.created", v);
        }
        if let Ok(v) = serde_json::to_value(&outcome.topic) {
            state.emit_event("collab.topic.changed", v);
        }
        if let Ok(v) = serde_json::to_value(&outcome.event) {
            state.emit_event("collab.decision.answered", v);
        }
        Ok::<_, CollabStoreError>(outcome.decision)
    })
    .await;

    match res {
        Ok(Ok(dec)) => Json(dec).into_response(),
        Ok(Err(CollabStoreError::NotFound(m))) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": m })),
        )
            .into_response(),
        Ok(Err(CollabStoreError::Conflict(m))) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({ "error": m })),
        )
            .into_response(),
        Ok(Err(CollabStoreError::InvalidArg(m))) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": m })),
        )
            .into_response(),
        Ok(Err(err)) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

fn render_review_html(ctx: &CollabReviewContext) -> Result<String, serde_json::Error> {
    let title = escape_html(&ctx.topic.title);
    let sender = escape_html(&ctx.message.sender_name);
    let body = escape_html(&ctx.message.body);
    let question = escape_html(&ctx.decision.question);
    let primary_html = ctx
        .message
        .attachments
        .iter()
        .find(|a| a.kind == CollabAttachmentKind::HtmlArtifact && a.content.is_some());
    let iframe_block = match primary_html.and_then(|a| a.content.as_deref()) {
        Some(html_content) => {
            let escaped = escape_html(html_content);
            format!(
                r#"<div class="stage"><iframe id="artifactFrame" sandbox="allow-scripts" srcdoc="{escaped}" title="Interactive Artifact"></iframe></div>"#
            )
        }
        None => String::new(),
    };
    let ctx_json = safe_json_for_script(ctx)?;
    Ok(format!(
        r##"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>{title} - Harpia Hub Review</title>
<style>
  :root {{ --bg:#0F1115; --panel:#161921; --panel-2:#1D212C; --border:#272C38; --text:#F5F7FA; --muted:#98A2B3; --accent:#D9531E; }}
  * {{ box-sizing:border-box; }}
  body {{ margin:0; min-height:100vh; background:var(--bg); color:var(--text); font-family:Inter,system-ui,sans-serif; display:flex; flex-direction:column; }}
  header {{ display:flex; align-items:center; justify-content:space-between; padding:14px 20px; border-bottom:1px solid var(--border); background:var(--panel); font-size:14px; }}
  main {{ flex:1; display:grid; grid-template-columns:minmax(0,1fr) 370px; }}
  @media (max-width:960px) {{ main {{ grid-template-columns:1fr; }} }}
  .stage {{ min-height:540px; display:flex; border-right:1px solid var(--border); }}
  iframe {{ width:100%; height:100%; border:0; background:#0F1115; }}
  aside {{ padding:20px; display:flex; flex-direction:column; gap:14px; background:var(--panel); }}
  .opt {{ width:100%; text-align:left; padding:11px 13px; border-radius:9px; border:1px solid var(--border); background:var(--panel-2); color:var(--text); cursor:pointer; }}
  .opt.selected {{ border-color:var(--accent); background:rgba(217,83,30,0.16); }}
  select, textarea {{ width:100%; padding:9px 11px; border-radius:8px; border:1px solid var(--border); background:#0F1115; color:var(--text); font:inherit; font-size:13px; }}
  .btn {{ padding:11px 14px; border-radius:9px; border:0; background:var(--accent); color:#fff; font-weight:600; cursor:pointer; }}
  .done {{ padding:12px; border-radius:9px; border:1px solid rgba(16,185,129,0.4); background:rgba(16,185,129,0.12); color:#A7F3D0; font-size:13px; }}
</style>
</head>
<body>
  <header><strong>Harpia Hub · {title}</strong><span style="color:#98A2B3;font-size:12px">Shared by {sender}</span></header>
  <main>
    <div>{iframe_block}</div>
    <aside>
      <div style="font-size:13px;color:#CBD5E1;white-space:pre-wrap">{body}</div>
      <h2 style="margin:0;font-size:16px">{question}</h2>
      <div id="mount"></div>
    </aside>
  </main>
  <script id="ctx" type="application/json">{ctx_json}</script>
  <script>
  (function() {{
    var ctx = JSON.parse(document.getElementById('ctx').textContent || '{{}}');
    var d = ctx.decision;
    var mount = document.getElementById('mount');
    if (d.status !== 'pending') {{
      mount.innerHTML = '<div class="done">Decision recorded: ' + (d.selectedOptionLabel || d.customAnswer || d.status) + '</div>';
      return;
    }}
    var chosen = null;
    var wrap = document.createElement('div');
    wrap.style.display = 'flex';
    wrap.style.flexDirection = 'column';
    wrap.style.gap = '8px';
    (d.options || []).forEach(function(o) {{
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'opt';
      b.textContent = o.label;
      b.onclick = function() {{
        chosen = o.id;
        Array.prototype.forEach.call(wrap.children, function(c) {{ c.classList.remove('selected'); }});
        b.classList.add('selected');
        var f = document.getElementById('artifactFrame');
        if (f && f.contentWindow && o.variantIndex) f.contentWindow.postMessage({{ type: 'harpia:select-variant', variant: o.variantIndex }}, '*');
      }};
      wrap.appendChild(b);
    }});
    mount.appendChild(wrap);
    var sel = document.createElement('select');
    sel.style.marginTop = '10px';
    (ctx.members || []).forEach(function(m) {{
      var op = document.createElement('option');
      op.value = m.id;
      op.textContent = m.name;
      if ((d.assignedMemberIds || []).indexOf(m.id) !== -1) op.selected = true;
      sel.appendChild(op);
    }});
    mount.appendChild(sel);
    var note = document.createElement('textarea');
    note.placeholder = 'Optional note...';
    note.style.marginTop = '10px';
    mount.appendChild(note);
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn';
    btn.style.marginTop = '10px';
    btn.textContent = d.autoResumeAgent ? 'Confirm & Resume AI' : 'Confirm Decision';
    btn.onclick = function() {{
      if (!chosen) return;
      btn.disabled = true;
      fetch('/api/collab/review/' + encodeURIComponent(d.shareToken) + '/answer', {{
        method: 'POST',
        headers: {{ 'Content-Type': 'application/json' }},
        body: JSON.stringify({{ selectedOptionId: chosen, comment: note.value.trim() || null, answeredByMemberId: sel.value || null }})
      }}).then(function(r) {{ return r.json().then(function(j) {{ return {{ ok: r.ok, data: j }}; }}); }})
      .then(function(res) {{
        if (!res.ok) throw new Error(res.data && res.data.error || 'Failed');
        mount.innerHTML = '<div class="done">Decision recorded: ' + (res.data.selectedOptionLabel || 'Saved') + '</div>';
      }}).catch(function() {{ btn.disabled = false; }});
    }};
    mount.appendChild(btn);
  }})();
  </script>
</body>
</html>"##
    ))
}
