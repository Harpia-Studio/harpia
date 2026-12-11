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
const MAX_PQ_CHANNELS: usize = 512;
const PQ_CHANNEL_IDLE_TTL_MS: u64 = 60 * 60 * 1000; // 1 hour idle TTL
const PQ_CHANNEL_MAX_LIFETIME_MS: u64 = 24 * 60 * 60 * 1000; // 24 hour max lifetime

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
struct PqChannelEntry {
    channel: Arc<Mutex<PqChannel>>,
    created_at_ms: u64,
    last_used_at_ms: u64,
}

impl PqChannelEntry {
    fn is_expired(&self, now: u64) -> bool {
        now.saturating_sub(self.last_used_at_ms) > PQ_CHANNEL_IDLE_TTL_MS
            || now.saturating_sub(self.created_at_ms) > PQ_CHANNEL_MAX_LIFETIME_MS
    }
}

#[derive(Clone)]
struct HubBroadcastEvent {
    event: PushEvent,
    allowed_user_ids: Option<HashSet<String>>,
}

#[derive(Clone)]
pub struct HubState {
    pub auth: Arc<HubAuthStore>,
    pub collab: Arc<CollabStore>,
    pub presence: Arc<PresenceTracker>,
    pub server_identity: Arc<HybridIdentityKeypair>,
    pq_handshakes: Arc<Mutex<HashMap<String, ServerPendingHandshake>>>,
    pq_channels: Arc<Mutex<HashMap<String, PqChannelEntry>>>,
    max_pq_channels: usize,
    event_tx: broadcast::Sender<HubBroadcastEvent>,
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
            max_pq_channels: MAX_PQ_CHANNELS,
            event_tx,
            event_seq: Arc::new(AtomicU64::new(0)),
            local_fallback_url: Arc::new(Mutex::new(None)),
        })
    }

    fn insert_pq_channel(
        &self,
        channel_id: String,
        channel: PqChannel,
        now: u64,
    ) -> Result<(), &'static str> {
        let Ok(mut guard) = self.pq_channels.lock() else {
            return Err("pq channel store unavailable");
        };
        guard.retain(|_, entry| !entry.is_expired(now));
        if guard.len() >= self.max_pq_channels && !guard.contains_key(&channel_id) {
            return Err("too many active PQ channels");
        }
        guard.insert(
            channel_id,
            PqChannelEntry {
                channel: Arc::new(Mutex::new(channel)),
                created_at_ms: now,
                last_used_at_ms: now,
            },
        );
        Ok(())
    }

    fn get_pq_channel(&self, channel_id: &str, now: u64) -> Option<Arc<Mutex<PqChannel>>> {
        let mut guard = self.pq_channels.lock().ok()?;
        if let Some(entry) = guard.get_mut(channel_id) {
            if entry.is_expired(now) {
                guard.remove(channel_id);
                return None;
            }
            entry.last_used_at_ms = now;
            return Some(Arc::clone(&entry.channel));
        }
        None
    }

    pub fn active_pq_channels(&self) -> u32 {
        let now = now_ms_u64();
        self.pq_channels
            .lock()
            .map(|mut g| {
                g.retain(|_, entry| !entry.is_expired(now));
                u32::try_from(g.len()).unwrap_or(u32::MAX)
            })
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
        self.emit_scoped_event(topic, payload, None);
    }

    fn emit_topic_event(
        &self,
        topic: impl Into<String>,
        payload: serde_json::Value,
        member_ids: &[String],
    ) {
        let allowed: HashSet<String> = member_ids.iter().cloned().collect();
        self.emit_scoped_event(topic, payload, Some(allowed));
    }

    fn emit_scoped_event(
        &self,
        topic: impl Into<String>,
        payload: serde_json::Value,
        allowed_user_ids: Option<HashSet<String>>,
    ) {
        let seq = self.event_seq.fetch_add(1, Ordering::Relaxed) + 1;
        let timestamp_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
            .unwrap_or(0);
        let _ = self.event_tx.send(HubBroadcastEvent {
            event: PushEvent {
                topic: topic.into(),
                seq,
                timestamp_ms,
                payload,
            },
            allowed_user_ids,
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
        .route("/collab/review-client.js", get(review_script_handler))
        .route("/collab/review/{token}", get(review_page_handler))
        .route(
            "/collab/review/{token}/artifact",
            get(review_artifact_handler),
        )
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

    if let Err(msg) = state.insert_pq_channel(complete.channel_id.clone(), channel, now) {
        let status = if msg.contains("too many") {
            StatusCode::TOO_MANY_REQUESTS
        } else {
            StatusCode::INTERNAL_SERVER_ERROR
        };
        return (status, Json(serde_json::json!({ "error": msg }))).into_response();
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
    let actor = match require_admin(&headers, &state) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let actor_role = actor.role;
    let res = tokio::task::spawn_blocking(move || {
        let created = state.auth.create_user(actor_role, params)?;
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
    let actor = match require_admin(&headers, &state) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    let actor_role = actor.role;
    let online = state.presence.online_set();
    let res = tokio::task::spawn_blocking(move || {
        let updated = state.auth.update_user(
            actor_role,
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
    let actor = match require_admin(&headers, &state) {
        Ok(u) => u,
        Err(resp) => return resp,
    };
    match state.auth.delete_user(actor.role, &id) {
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
    let Some(channel) = state.get_pq_channel(&envelope.channel_id, now_ms_u64()) else {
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

fn require_topic_access(
    state: &HubState,
    user: &HubUserRecord,
    topic_id: &str,
    req_id: &str,
) -> Result<(), RpcResponse> {
    match state.collab.is_topic_member(topic_id, &user.id) {
        Ok(Some(true)) => Ok(()),
        Ok(Some(false)) => Err(RpcResponse::failure(
            req_id.to_owned(),
            RpcErrorCode::PolicyDenied,
            "not authorized to access this collaboration topic".to_owned(),
        )),
        Ok(None) => Err(RpcResponse::failure(
            req_id.to_owned(),
            RpcErrorCode::InvalidParams,
            format!("collab topic '{topic_id}' not found"),
        )),
        Err(e) => Err(collab_err(req_id.to_owned(), e)),
    }
}

fn emit_topic_annotation_event(state: &HubState, topic_id: &str, payload: serde_json::Value) {
    if let Ok(Some(member_ids)) = state.collab.get_topic_member_ids(topic_id) {
        state.emit_topic_event("collab.annotation.changed", payload, &member_ids);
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
                Ok(list) => {
                    let visible: Vec<_> = list
                        .into_iter()
                        .filter(|t| t.member_ids.iter().any(|m| m == &user.id))
                        .collect();
                    ok_json(req.id, &visible)
                }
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
                        state.emit_topic_event("collab.topic.changed", v, &topic.member_ids);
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
            if let Err(denied) = require_topic_access(state, user, &params.id, &req.id) {
                return denied;
            }
            match state.collab.update_topic(params) {
                Ok(topic) => {
                    if let Ok(v) = serde_json::to_value(&topic) {
                        state.emit_topic_event("collab.topic.changed", v, &topic.member_ids);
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
            if let Err(denied) = require_topic_access(state, user, &params.id, &req.id) {
                return denied;
            }
            match state.collab.mark_topic_read(&params.id) {
                Ok(topic) => {
                    if let Ok(v) = serde_json::to_value(&topic) {
                        state.emit_topic_event("collab.topic.changed", v, &topic.member_ids);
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
            if let Err(denied) = require_topic_access(state, user, &params.id, &req.id) {
                return denied;
            }
            let prev_members = state
                .collab
                .get_topic_member_ids(&params.id)
                .ok()
                .flatten()
                .unwrap_or_default();
            match state.collab.delete_topic(&params.id) {
                Ok(deleted) => {
                    if deleted {
                        state.emit_topic_event(
                            "collab.topic.changed",
                            serde_json::json!({ "deletedId": params.id }),
                            &prev_members,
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
            if let Err(denied) = require_topic_access(state, user, &params.topic_id, &req.id) {
                return denied;
            }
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
            if let Err(denied) = require_topic_access(state, user, &params.topic_id, &req.id) {
                return denied;
            }
            if params.sender_kind == Some(CollabSenderKind::System) {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::PolicyDenied,
                    "clients cannot send system messages".to_owned(),
                );
            }
            if let Some(ref spoofed_id) = params.sender_member_id
                && !spoofed_id.trim().is_empty()
                && spoofed_id.trim() != user.id
            {
                return RpcResponse::failure(
                    req.id,
                    RpcErrorCode::PolicyDenied,
                    "cannot spoof another user's senderMemberId".to_owned(),
                );
            }
            // Unconditionally derive sender identity from the authenticated Hub user
            // across all client-allowed sender kinds (Human and Agent).
            params.sender_member_id = Some(user.id.clone());
            params.sender_name = Some(user.name.clone());
            match state.collab.send_message(params) {
                Ok((msg, topic)) => {
                    if let Ok(v) = serde_json::to_value(&msg) {
                        state.emit_topic_event("collab.message.created", v, &topic.member_ids);
                    }
                    if let Ok(v) = serde_json::to_value(&topic) {
                        state.emit_topic_event("collab.topic.changed", v, &topic.member_ids);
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
            // Resolve target decision upfront and enforce topic membership authorization.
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
                    "decision not found".to_owned(),
                );
            };
            if let Err(denied) = require_topic_access(state, user, &target.topic_id, &req.id) {
                return denied;
            }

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
                        state.emit_topic_event(
                            "collab.message.created",
                            v,
                            &outcome.topic.member_ids,
                        );
                    }
                    if let Ok(v) = serde_json::to_value(&outcome.topic) {
                        state.emit_topic_event(
                            "collab.topic.changed",
                            v,
                            &outcome.topic.member_ids,
                        );
                    }
                    if let Ok(v) = serde_json::to_value(&outcome.event) {
                        state.emit_topic_event(
                            "collab.decision.answered",
                            v,
                            &outcome.topic.member_ids,
                        );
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
            match state.collab.get_decision(&params.decision_id) {
                Ok(Some(dec)) => {
                    if let Err(denied) = require_topic_access(state, user, &dec.topic_id, &req.id) {
                        return denied;
                    }
                }
                Ok(None) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("decision '{}' not found", params.decision_id),
                    );
                }
                Err(e) => return collab_err(req.id, e),
            }
            match state.collab.cancel_decision(params) {
                Ok((decision, topic)) => {
                    if let Ok(v) = serde_json::to_value(&topic) {
                        state.emit_topic_event("collab.topic.changed", v, &topic.member_ids);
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
            if let Some(ref tid) = params.topic_id
                && let Err(denied) = require_topic_access(state, user, tid, &req.id)
            {
                return denied;
            }
            match state.collab.list_decisions(params) {
                Ok(list) => {
                    let allowed_topics: HashSet<String> = state
                        .collab
                        .list_topics(ListCollabTopicsParams {
                            workspace_id: None,
                            include_archived: Some(true),
                        })
                        .unwrap_or_default()
                        .into_iter()
                        .filter(|t| t.member_ids.iter().any(|m| m == &user.id))
                        .map(|t| t.id)
                        .collect();
                    let visible: Vec<_> = list
                        .into_iter()
                        .filter(|d| allowed_topics.contains(&d.topic_id))
                        .collect();
                    ok_json(req.id, &visible)
                }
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
            match state.collab.get_decision(&params.decision_id) {
                Ok(Some(dec)) => {
                    if let Err(denied) = require_topic_access(state, user, &dec.topic_id, &req.id) {
                        return denied;
                    }
                }
                Ok(None) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("decision '{}' not found", params.decision_id),
                    );
                }
                Err(e) => return collab_err(req.id, e),
            }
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
            if let Err(denied) = require_topic_access(state, user, &params.topic_id, &req.id) {
                return denied;
            }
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
            if let Err(denied) = require_topic_access(state, user, &params.topic_id, &req.id) {
                return denied;
            }
            // Bind author strictly to the authenticated Hub session user.
            params.author_member_id = Some(user.id.clone());
            params.author_name = Some(user.name.clone());
            match state.collab.create_annotation(params) {
                Ok(ann) => {
                    if let Ok(v) = serde_json::to_value(&ann) {
                        emit_topic_annotation_event(state, &ann.topic_id, v);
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
            let existing = match state.collab.get_annotation(&params.id) {
                Ok(Some(a)) => a,
                Ok(None) => {
                    return RpcResponse::failure(
                        req.id,
                        RpcErrorCode::InvalidParams,
                        format!("annotation '{}' not found", params.id),
                    );
                }
                Err(e) => return collab_err(req.id, e),
            };
            if let Err(denied) = require_topic_access(state, user, &existing.topic_id, &req.id) {
                return denied;
            }
            // Only the original author or Owner/Admin may edit someone else's comment text.
            if params.comment.is_some()
                && !matches!(user.role, HubUserRole::Owner | HubUserRole::Admin)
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
                        emit_topic_annotation_event(state, &ann.topic_id, v);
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
            let existing = match state.collab.get_annotation(&params.id) {
                Ok(Some(a)) => a,
                Ok(None) => return ok_json(req.id, &false),
                Err(e) => return collab_err(req.id, e),
            };
            if let Err(denied) = require_topic_access(state, user, &existing.topic_id, &req.id) {
                return denied;
            }
            if !matches!(user.role, HubUserRole::Owner | HubUserRole::Admin)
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
                        emit_topic_annotation_event(
                            state,
                            &removed.topic_id,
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
            if let Err(denied) = require_topic_access(state, user, &params.topic_id, &req.id) {
                return denied;
            }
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
        let found = state.get_pq_channel(cid, now_ms_u64());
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
    let ws_user_id = user.id.clone();
    let event_pump = tokio::spawn(async move {
        loop {
            match event_rx.recv().await {
                Ok(broadcast_evt) => {
                    if let Some(ref allowed) = broadcast_evt.allowed_user_ids
                        && !allowed.contains(&ws_user_id)
                    {
                        continue;
                    }
                    let evt = broadcast_evt.event;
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

const HUB_REVIEW_PAGE_CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-src 'self'; img-src 'self' https: http: data:; media-src 'self' https: http: data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const HUB_REVIEW_ARTIFACT_CSP: &str = "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob: https: http:; font-src data:; media-src data: blob: https: http:; connect-src 'none'; form-action 'none'; frame-src blob: data:; frame-ancestors 'self'";

const HUB_REVIEW_CLIENT_JS: &str = r#"(function() {
  var dataEl = document.getElementById('ctx');
  var ctx = JSON.parse((dataEl && dataEl.textContent) || '{}');
  var d = ctx.decision || {};
  var mount = document.getElementById('mount');
  if (!mount) return;

  function renderRecordedBanner(text) {
    mount.textContent = '';
    var done = document.createElement('div');
    done.className = 'done';
    done.textContent = 'Decision recorded: ' + text;
    mount.appendChild(done);
  }

  if (d.status !== 'pending') {
    renderRecordedBanner(String(d.selectedOptionLabel || d.customAnswer || d.status || ''));
    return;
  }

  var chosen = null;
  var wrap = document.createElement('div');
  wrap.style.display = 'flex';
  wrap.style.flexDirection = 'column';
  wrap.style.gap = '8px';
  (d.options || []).forEach(function(o) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'opt';
    b.textContent = o.label;
    b.addEventListener('click', function() {
      chosen = o.id;
      Array.prototype.forEach.call(wrap.children, function(c) { c.classList.remove('selected'); });
      b.classList.add('selected');
      var f = document.getElementById('artifactFrame');
      if (f && f.contentWindow && o.variantIndex) {
        f.contentWindow.postMessage({ type: 'harpia:select-variant', variant: o.variantIndex }, '*');
      }
    });
    wrap.appendChild(b);
  });
  mount.appendChild(wrap);

  var sel = document.createElement('select');
  sel.style.marginTop = '10px';
  (ctx.members || []).forEach(function(m) {
    var op = document.createElement('option');
    op.value = m.id;
    op.textContent = m.name;
    if ((d.assignedMemberIds || []).indexOf(m.id) !== -1) op.selected = true;
    sel.appendChild(op);
  });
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
  btn.addEventListener('click', function() {
    if (!chosen) return;
    btn.disabled = true;
    fetch('/api/collab/review/' + encodeURIComponent(d.shareToken) + '/answer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        selectedOptionId: chosen,
        comment: note.value.trim() || null,
        answeredByMemberId: sel.value || null
      })
    }).then(function(r) {
      return r.json().then(function(j) { return { ok: r.ok, data: j }; });
    }).then(function(res) {
      if (!res.ok) throw new Error((res.data && res.data.error) || 'Failed');
      renderRecordedBanner(String((res.data && (res.data.selectedOptionLabel || res.data.customAnswer)) || 'Saved'));
    }).catch(function() {
      btn.disabled = false;
    });
  });
  mount.appendChild(btn);
})();
"#;

async fn review_script_handler() -> Response {
    (
        StatusCode::OK,
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/javascript; charset=utf-8"),
            ),
            (
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            ),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
        ],
        HUB_REVIEW_CLIENT_JS,
    )
        .into_response()
}

async fn review_artifact_handler(
    Path(token): Path<String>,
    State(state): State<HubState>,
) -> Response {
    let ctx = match state.collab.get_review_context_by_token(&token) {
        Ok(Some(c)) => c,
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    let Some(html_content) = ctx
        .message
        .attachments
        .iter()
        .find(|a| a.kind == CollabAttachmentKind::HtmlArtifact && a.content.is_some())
        .and_then(|a| a.content.as_deref())
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mut resp = Html(html_content.to_owned()).into_response();
    resp.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(HUB_REVIEW_ARTIFACT_CSP),
    );
    resp.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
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
        HeaderValue::from_static(HUB_REVIEW_PAGE_CSP),
    );
    resp.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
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
            state.emit_topic_event("collab.message.created", v, &outcome.topic.member_ids);
        }
        if let Ok(v) = serde_json::to_value(&outcome.topic) {
            state.emit_topic_event("collab.topic.changed", v, &outcome.topic.member_ids);
        }
        if let Ok(v) = serde_json::to_value(&outcome.event) {
            state.emit_topic_event("collab.decision.answered", v, &outcome.topic.member_ids);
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

fn percent_encode_path_segment(input: &str) -> String {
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

fn render_review_html(ctx: &CollabReviewContext) -> Result<String, serde_json::Error> {
    let title = escape_html(&ctx.topic.title);
    let sender = escape_html(&ctx.message.sender_name);
    let body = escape_html(&ctx.message.body);
    let question = escape_html(&ctx.decision.question);
    let has_primary_html = ctx
        .message
        .attachments
        .iter()
        .any(|a| a.kind == CollabAttachmentKind::HtmlArtifact && a.content.is_some());
    let iframe_block = if has_primary_html {
        let encoded_token = percent_encode_path_segment(&ctx.decision.share_token);
        format!(
            r#"<div class="stage"><iframe id="artifactFrame" sandbox="allow-scripts" src="/collab/review/{encoded_token}/artifact" title="Interactive Artifact"></iframe></div>"#
        )
    } else {
        String::new()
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
  <script src="/collab/review-client.js" defer></script>
</body>
</html>"##
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pqc::client_accept_handshake_offer;
    use harpia_protocol::{
        CollabDecisionOptionInput, CollabDecisionRequestInput, HubBootstrapParams,
        HubCreateUserParams,
    };
    use uuid::Uuid;

    fn make_test_hub_state() -> (HubState, PathBuf) {
        let dir = std::env::temp_dir().join(format!("harpia-hub-srv-test-{}", Uuid::new_v4()));
        let state = match HubState::open(&dir, "Test Hub", None) {
            Ok(s) => s,
            Err(e) => unreachable!("HubState::open failed: {e}"),
        };
        (state, dir)
    }

    fn make_test_pq_channel(state: &HubState, now: u64) -> (String, PqChannel) {
        let (offer, pending) =
            server_create_handshake_offer("hub-test", &state.server_identity, now);
        let (finish, _) = match client_accept_handshake_offer(&offer, None) {
            Ok(pair) => pair,
            Err(e) => unreachable!("client accept failed: {e}"),
        };
        let (complete, server_ch) = match server_complete_handshake(pending, &finish) {
            Ok(pair) => pair,
            Err(e) => unreachable!("server complete failed: {e}"),
        };
        (complete.channel_id, server_ch)
    }

    #[test]
    fn review_html_escapes_xss_in_custom_answer_and_uses_no_inner_html() {
        let (state, dir) = make_test_hub_state();
        let Ok(owner) = state.auth.bootstrap_owner(HubBootstrapParams {
            hub_name: None,
            name: "Owner".to_owned(),
            handle: "owner".to_owned(),
            email: None,
            password: "owner-password-123".to_owned(),
            device_name: None,
        }) else {
            unreachable!("bootstrap failed");
        };
        state.sync_user_to_collab(&owner.user);

        let Ok(topic) = state.collab.create_topic(CreateCollabTopicParams {
            workspace_id: None,
            title: "XSS Test <script>alert(0)</script>".to_owned(),
            description: None,
            member_ids: Some(vec![owner.user.id.clone()]),
            linked_session_id: None,
            auto_resume_agent: Some(false),
        }) else {
            unreachable!("create topic failed");
        };
        let Ok((msg, _)) = state.collab.send_message(SendCollabMessageParams {
            topic_id: topic.id.clone(),
            sender_kind: Some(CollabSenderKind::Human),
            sender_member_id: Some(owner.user.id.clone()),
            sender_name: Some(owner.user.name.clone()),
            source_session_id: None,
            body: "Review body".to_owned(),
            attachments: None,
            decision: Some(CollabDecisionRequestInput {
                question: "Pick one".to_owned(),
                options: vec![CollabDecisionOptionInput {
                    id: Some("o1".to_owned()),
                    label: "Option 1".to_owned(),
                    description: None,
                    variant_index: None,
                }],
                allow_custom_answer: Some(true),
                assigned_member_ids: None,
                linked_session_id: None,
                auto_resume_agent: Some(false),
            }),
        }) else {
            unreachable!("send message failed");
        };
        let Some(decision) = msg.decision else {
            unreachable!("decision missing");
        };

        let xss_payload = r#"<img src=x onerror=alert(1)></script><script>alert(2)</script>"#;
        let answered = state.collab.answer_decision(AnswerCollabDecisionParams {
            decision_id: Some(decision.id.clone()),
            share_token: None,
            selected_option_id: None,
            custom_answer: Some(xss_payload.to_owned()),
            comment: None,
            verdict: None,
            answered_by_member_id: Some(owner.user.id.clone()),
            answered_by_name: Some(owner.user.name.clone()),
            pq_signature_json: None,
            pq_signer_public_key_json: None,
        });
        assert!(answered.is_ok());

        let Ok(Some(ctx)) = state
            .collab
            .get_review_context_by_token(&decision.share_token)
        else {
            unreachable!("review context missing");
        };
        let Ok(html) = render_review_html(&ctx) else {
            unreachable!("render_review_html failed");
        };

        // Raw XSS payload must never appear unescaped in HTML.
        assert!(!html.contains("<img src=x onerror=alert(1)>"));
        assert!(!html.contains("<script>alert(2)</script>"));
        assert!(!html.contains("<script>alert(0)</script>"));
        // Escaped JSON representation is preserved safely inside the data block.
        assert!(html.contains(r"\u003cimg src=x onerror=alert(1)\u003e"));
        // Neither HTML nor client script may use innerHTML.
        assert!(!html.contains("innerHTML"));
        assert!(!HUB_REVIEW_CLIENT_JS.contains("innerHTML"));
        assert!(HUB_REVIEW_CLIENT_JS.contains("done.textContent ="));
        // Strict CSP disables inline scripts on the review page.
        assert!(HUB_REVIEW_PAGE_CSP.contains("script-src 'self'"));
        assert!(!HUB_REVIEW_PAGE_CSP.contains("script-src 'self' 'unsafe-inline'"));

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn pq_channels_enforces_cap_and_evicts_expired_channels() {
        let (mut state, dir) = make_test_hub_state();
        state.max_pq_channels = 2;

        let t0 = 1_000_000u64;
        let (cid1, ch1) = make_test_pq_channel(&state, t0);
        let (cid2, ch2) = make_test_pq_channel(&state, t0);
        let (cid3, ch3) = make_test_pq_channel(&state, t0);

        assert!(state.insert_pq_channel(cid1.clone(), ch1, t0).is_ok());
        assert!(state.insert_pq_channel(cid2.clone(), ch2, t0).is_ok());
        // Negative control: third channel at same timestamp must be rejected when cap is reached.
        assert!(state.insert_pq_channel(cid3.clone(), ch3, t0).is_err());

        // Advance past idle TTL: expired channels are evicted on lookup and on insert.
        let t_expired = t0 + PQ_CHANNEL_IDLE_TTL_MS + 1;
        assert!(state.get_pq_channel(&cid1, t_expired).is_none());
        let (cid4, ch4) = make_test_pq_channel(&state, t_expired);
        assert!(
            state
                .insert_pq_channel(cid4.clone(), ch4, t_expired)
                .is_ok()
        );
        assert!(state.get_pq_channel(&cid4, t_expired + 10).is_some());

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn sender_spoofing_blocked_and_topic_membership_enforced() {
        let (state, dir) = make_test_hub_state();
        let Ok(owner) = state.auth.bootstrap_owner(HubBootstrapParams {
            hub_name: None,
            name: "Alice".to_owned(),
            handle: "alice".to_owned(),
            email: None,
            password: "alice-password-123".to_owned(),
            device_name: None,
        }) else {
            unreachable!("bootstrap failed");
        };
        state.sync_user_to_collab(&owner.user);

        let Ok(bob) = state.auth.create_user(
            HubUserRole::Owner,
            HubCreateUserParams {
                name: "Bob".to_owned(),
                handle: Some("bob".to_owned()),
                email: None,
                role: Some(HubUserRole::Member),
                password: "bob-password-123".to_owned(),
            },
        ) else {
            unreachable!("create bob failed");
        };
        state.sync_user_to_collab(&bob);

        let Ok(eve) = state.auth.create_user(
            HubUserRole::Owner,
            HubCreateUserParams {
                name: "Eve".to_owned(),
                handle: Some("eve".to_owned()),
                email: None,
                role: Some(HubUserRole::Member),
                password: "eve-password-123".to_owned(),
            },
        ) else {
            unreachable!("create eve failed");
        };
        state.sync_user_to_collab(&eve);

        // Alice creates a private topic with Bob only (Eve is NOT a member).
        let create_resp = dispatch_hub_collab_rpc(
            &state,
            &owner.user,
            RpcRequest {
                id: "t1".to_owned(),
                method: "collab.topic.create".to_owned(),
                params: serde_json::json!({
                    "title": "Private Room",
                    "memberIds": [bob.id]
                }),
                target: None,
                approval_grant_id: None,
            },
        );
        assert!(create_resp.ok);
        let topic_id = create_resp
            .result
            .as_ref()
            .and_then(|v| v.get("id"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_owned();

        // Negative control 1: Bob tries to spoof sender as System -> denied.
        let sys_spoof = dispatch_hub_collab_rpc(
            &state,
            &bob,
            RpcRequest {
                id: "s1".to_owned(),
                method: "collab.message.send".to_owned(),
                params: serde_json::json!({
                    "topicId": topic_id,
                    "senderKind": "system",
                    "body": "fake system alert"
                }),
                target: None,
                approval_grant_id: None,
            },
        );
        assert!(!sys_spoof.ok);
        assert_eq!(
            sys_spoof.error.as_ref().map(|e| e.code.clone()),
            Some(RpcErrorCode::PolicyDenied)
        );

        // Negative control 2: Bob tries to spoof senderMemberId as Alice with senderKind=agent -> denied.
        let id_spoof = dispatch_hub_collab_rpc(
            &state,
            &bob,
            RpcRequest {
                id: "s2".to_owned(),
                method: "collab.message.send".to_owned(),
                params: serde_json::json!({
                    "topicId": topic_id,
                    "senderKind": "agent",
                    "senderMemberId": owner.user.id,
                    "senderName": "Alice",
                    "body": "impersonating alice"
                }),
                target: None,
                approval_grant_id: None,
            },
        );
        assert!(!id_spoof.ok);
        assert_eq!(
            id_spoof.error.as_ref().map(|e| e.code.clone()),
            Some(RpcErrorCode::PolicyDenied)
        );

        // Negative control 3: Bob passes senderKind=agent with spoofed senderName only -> overwritten to Bob.
        let name_spoof = dispatch_hub_collab_rpc(
            &state,
            &bob,
            RpcRequest {
                id: "s3".to_owned(),
                method: "collab.message.send".to_owned(),
                params: serde_json::json!({
                    "topicId": topic_id,
                    "senderKind": "agent",
                    "senderName": "Alice",
                    "body": "agent message",
                    "decision": {
                        "question": "Approve?",
                        "options": [{ "id": "yes", "label": "Yes" }]
                    }
                }),
                target: None,
                approval_grant_id: None,
            },
        );
        assert!(name_spoof.ok);
        assert_eq!(
            name_spoof
                .result
                .as_ref()
                .and_then(|v| v.get("senderName"))
                .and_then(|v| v.as_str()),
            Some("Bob")
        );
        assert_eq!(
            name_spoof
                .result
                .as_ref()
                .and_then(|v| v.get("senderMemberId"))
                .and_then(|v| v.as_str()),
            Some(bob.id.as_str())
        );
        let decision_id = name_spoof
            .result
            .as_ref()
            .and_then(|v| v.get("decision"))
            .and_then(|d| d.get("id"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_owned();

        // Negative control 4: Eve (not a member) cannot see topic in topic.list or decision.list.
        let eve_topics = dispatch_hub_collab_rpc(
            &state,
            &eve,
            RpcRequest {
                id: "e1".to_owned(),
                method: "collab.topic.list".to_owned(),
                params: serde_json::json!({}),
                target: None,
                approval_grant_id: None,
            },
        );
        assert!(eve_topics.ok);
        assert_eq!(
            eve_topics
                .result
                .as_ref()
                .and_then(|v| v.as_array())
                .map(Vec::len),
            Some(0)
        );
        let eve_decisions = dispatch_hub_collab_rpc(
            &state,
            &eve,
            RpcRequest {
                id: "e2".to_owned(),
                method: "collab.decision.list".to_owned(),
                params: serde_json::json!({}),
                target: None,
                approval_grant_id: None,
            },
        );
        assert!(eve_decisions.ok);
        assert_eq!(
            eve_decisions
                .result
                .as_ref()
                .and_then(|v| v.as_array())
                .map(Vec::len),
            Some(0)
        );

        // Negative control 5: Eve is denied on message.list, message.send, decision.cancel, decision.answer, decision.markResumed, topic.delete.
        for (method, params) in [
            (
                "collab.message.list",
                serde_json::json!({ "topicId": topic_id }),
            ),
            (
                "collab.message.send",
                serde_json::json!({ "topicId": topic_id, "body": "sneak in" }),
            ),
            (
                "collab.decision.answer",
                serde_json::json!({ "decisionId": decision_id, "selectedOptionId": "yes" }),
            ),
            (
                "collab.decision.cancel",
                serde_json::json!({ "decisionId": decision_id }),
            ),
            (
                "collab.decision.markResumed",
                serde_json::json!({ "decisionId": decision_id }),
            ),
            ("collab.topic.delete", serde_json::json!({ "id": topic_id })),
        ] {
            let resp = dispatch_hub_collab_rpc(
                &state,
                &eve,
                RpcRequest {
                    id: format!("deny-{method}"),
                    method: method.to_owned(),
                    params,
                    target: None,
                    approval_grant_id: None,
                },
            );
            assert!(!resp.ok, "Eve must be denied on {method}");
            assert_eq!(
                resp.error.as_ref().map(|e| e.code.clone()),
                Some(RpcErrorCode::PolicyDenied),
                "expected PolicyDenied for {method}"
            );
        }

        // Verify broadcast event scoping excludes Eve.
        let mut rx = state.event_tx.subscribe();
        let _ = dispatch_hub_collab_rpc(
            &state,
            &bob,
            RpcRequest {
                id: "b-msg".to_owned(),
                method: "collab.message.send".to_owned(),
                params: serde_json::json!({ "topicId": topic_id, "body": "secret to alice & bob" }),
                target: None,
                approval_grant_id: None,
            },
        );
        if let Ok(evt) = rx.try_recv() {
            let allowed = evt.allowed_user_ids.unwrap_or_default();
            assert!(allowed.contains(&owner.user.id));
            assert!(allowed.contains(&bob.id));
            assert!(!allowed.contains(&eve.id));
        } else {
            unreachable!("expected scoped broadcast event");
        }

        let _ = std::fs::remove_dir_all(dir);
    }
}
