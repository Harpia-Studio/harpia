use std::fs;
use std::io::Read;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use flate2::read::GzDecoder;

use harpia_hub::collab_store::decision_verdict_to_str;
use harpia_hub::pqc::{
    DECISION_SIG_DOMAIN, HybridIdentityKeypair, HybridIdentityPublicKey, HybridSignature,
    PQ_SUITE_ID, PqChannel, PqEnvelope, PqHandshakeComplete, PqHandshakeOffer,
    canonical_decision_payload, client_accept_handshake_offer, verify_hybrid_signature,
};
use harpia_hub::{DEFAULT_HUB_PORT, HubServerConfig, HubState, detect_tunnels, start_hub_server};
use harpia_protocol::{
    AnswerCollabDecisionParams, CollabDecisionAnsweredEvent, HubConnectionProfile,
    HubHostStartParams, HubHostStatus, HubPqConnectParams, HubPqStatus, HubTunnelDetectionResult,
    RpcRequest, RpcResponse,
};
use harpia_vault::sealing::{HostSecretStore, write_atomic_owner_only};
use tokio::sync::oneshot;
use uuid::Uuid;

struct RunningHub {
    bind_addr: SocketAddr,
    state: HubState,
    shutdown_tx: Option<oneshot::Sender<()>>,
}

/// Manages an optional embedded Harpia Hub Server hosted directly inside Harpia Desktop / CLI.
pub struct HubHostManager {
    running: Mutex<Option<RunningHub>>,
    fallback_rt: Mutex<Option<tokio::runtime::Runtime>>,
}

impl Default for HubHostManager {
    fn default() -> Self {
        Self::new()
    }
}

impl HubHostManager {
    pub fn new() -> Self {
        Self {
            running: Mutex::new(None),
            fallback_rt: Mutex::new(None),
        }
    }

    pub(crate) fn run_async<F, T>(&self, fut: F) -> Result<T, String>
    where
        F: std::future::Future<Output = T> + Send,
        T: Send,
    {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            Ok(tokio::task::block_in_place(|| handle.block_on(fut)))
        } else {
            let mut rt_guard = self
                .fallback_rt
                .lock()
                .map_err(|_| "hub runtime lock poisoned".to_owned())?;
            if rt_guard.is_none() {
                let rt = tokio::runtime::Builder::new_multi_thread()
                    .worker_threads(2)
                    .enable_all()
                    .build()
                    .map_err(|e| format!("failed to create hub runtime: {e}"))?;
                *rt_guard = Some(rt);
            }
            let Some(ref rt) = *rt_guard else {
                return Err("hub runtime unavailable".to_owned());
            };
            Ok(rt.block_on(fut))
        }
    }

    pub fn status(&self) -> Result<HubHostStatus, String> {
        let guard = self
            .running
            .lock()
            .map_err(|_| "hub host lock poisoned".to_owned())?;
        let Some(ref active) = *guard else {
            return Ok(HubHostStatus {
                running: false,
                hub_name: "Harpia Hub".to_owned(),
                bind_addr: None,
                local_url: None,
                public_url: None,
                needs_setup: false,
                online_count: 0,
                pq_suite: Some(PQ_SUITE_ID.to_owned()),
                server_fingerprint: None,
                pq_active_channels: 0,
                auto_auth: None,
            });
        };
        let online_count = active.state.presence.online_count();
        let info = active
            .state
            .server_info_with_pq()
            .map_err(|e| e.to_string())?;
        Ok(HubHostStatus {
            running: true,
            hub_name: info.name,
            bind_addr: Some(active.bind_addr.to_string()),
            local_url: Some(format!("http://127.0.0.1:{}", active.bind_addr.port())),
            public_url: info.public_url,
            needs_setup: info.needs_setup,
            online_count,
            pq_suite: Some(info.pq_suite),
            server_fingerprint: Some(info.server_fingerprint),
            pq_active_channels: info.pq_active_channels,
            auto_auth: None,
        })
    }

    pub fn start(
        &self,
        hub_data_dir: &Path,
        params: HubHostStartParams,
    ) -> Result<HubHostStatus, String> {
        let mut guard = self
            .running
            .lock()
            .map_err(|_| "hub host lock poisoned".to_owned())?;

        if let Some(ref active) = *guard {
            let online_count = active.state.presence.online_count();
            let info = active
                .state
                .server_info_with_pq()
                .map_err(|e| e.to_string())?;
            let owner_name = params
                .owner_name
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("Owner");
            let owner_handle = params
                .owner_handle
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("owner");
            let auto_auth = active
                .state
                .auth
                .ensure_local_owner_session(
                    params.hub_name.as_deref(),
                    owner_name,
                    owner_handle,
                    params.owner_password.as_deref(),
                )
                .ok();
            if let Some(ref auth) = auto_auth {
                active.state.sync_user_to_collab(&auth.user);
            }
            return Ok(HubHostStatus {
                running: true,
                hub_name: info.name,
                bind_addr: Some(active.bind_addr.to_string()),
                local_url: Some(format!("http://127.0.0.1:{}", active.bind_addr.port())),
                public_url: info.public_url,
                needs_setup: info.needs_setup,
                online_count,
                pq_suite: Some(info.pq_suite),
                server_fingerprint: Some(info.server_fingerprint),
                pq_active_channels: info.pq_active_channels,
                auto_auth,
            });
        }

        let ip: IpAddr = match params.bind_host.as_deref().map(str::trim) {
            Some(raw) if !raw.is_empty() => raw
                .parse::<IpAddr>()
                .map_err(|_| format!("invalid bindHost IP address '{raw}'"))?,
            _ => IpAddr::V4(Ipv4Addr::UNSPECIFIED),
        };
        let port = params.port.unwrap_or(DEFAULT_HUB_PORT);
        let bind_addr = SocketAddr::new(ip, port);
        let hub_name = params
            .hub_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Harpia Hub")
            .to_owned();

        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
        let config = HubServerConfig {
            data_dir: hub_data_dir.to_path_buf(),
            hub_name: hub_name.clone(),
            bind_addr,
            public_url: params.public_url.clone(),
        };

        let (bound_addr, state, _handle) = self
            .run_async(start_hub_server(config, async move {
                let _ = shutdown_rx.await;
            }))?
            .map_err(|e| e.to_string())?;

        let owner_name = params
            .owner_name
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("Owner");
        let owner_handle = params
            .owner_handle
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("owner");
        let auto_auth = state
            .auth
            .ensure_local_owner_session(
                Some(&hub_name),
                owner_name,
                owner_handle,
                params.owner_password.as_deref(),
            )
            .map_err(|e| e.to_string())?;
        state.sync_user_to_collab(&auto_auth.user);

        let info = state.server_info_with_pq().map_err(|e| e.to_string())?;
        let status = HubHostStatus {
            running: true,
            hub_name: info.name,
            bind_addr: Some(bound_addr.to_string()),
            local_url: Some(format!("http://127.0.0.1:{}", bound_addr.port())),
            public_url: info.public_url,
            needs_setup: info.needs_setup,
            online_count: 0,
            pq_suite: Some(info.pq_suite),
            server_fingerprint: Some(info.server_fingerprint),
            pq_active_channels: info.pq_active_channels,
            auto_auth: Some(auto_auth),
        };

        *guard = Some(RunningHub {
            bind_addr: bound_addr,
            state,
            shutdown_tx: Some(shutdown_tx),
        });

        Ok(status)
    }

    pub fn stop(&self) -> Result<HubHostStatus, String> {
        let mut guard = self
            .running
            .lock()
            .map_err(|_| "hub host lock poisoned".to_owned())?;
        if let Some(mut active) = guard.take()
            && let Some(tx) = active.shutdown_tx.take()
        {
            let _ = tx.send(());
        }
        Ok(HubHostStatus {
            running: false,
            hub_name: "Harpia Hub".to_owned(),
            bind_addr: None,
            local_url: None,
            public_url: None,
            needs_setup: false,
            online_count: 0,
            pq_suite: Some(PQ_SUITE_ID.to_owned()),
            server_fingerprint: None,
            pq_active_channels: 0,
            auto_auth: None,
        })
    }

    pub fn update_public_url(&self, public_url: Option<&str>) -> Result<HubHostStatus, String> {
        let guard = self
            .running
            .lock()
            .map_err(|_| "hub host lock poisoned".to_owned())?;
        let Some(ref active) = *guard else {
            return Err("local Harpia Hub Server is not running".to_owned());
        };
        let online_count = active.state.presence.online_count();
        let mut info = active
            .state
            .auth
            .set_public_url(public_url, online_count)
            .map_err(|e| e.to_string())?;
        info.pq_active_channels = active.state.active_pq_channels();
        Ok(HubHostStatus {
            running: true,
            hub_name: info.name,
            bind_addr: Some(active.bind_addr.to_string()),
            local_url: Some(format!("http://127.0.0.1:{}", active.bind_addr.port())),
            public_url: info.public_url,
            needs_setup: info.needs_setup,
            online_count,
            pq_suite: Some(info.pq_suite),
            server_fingerprint: Some(info.server_fingerprint),
            pq_active_channels: info.pq_active_channels,
            auto_auth: None,
        })
    }

    pub fn detect_tunnels(&self, port_override: Option<u16>) -> HubTunnelDetectionResult {
        let port = port_override.unwrap_or_else(|| {
            self.running
                .lock()
                .ok()
                .and_then(|g| g.as_ref().map(|r| r.bind_addr.port()))
                .unwrap_or(DEFAULT_HUB_PORT)
        });
        detect_tunnels(port)
    }
}

// ============================================================================
// Vault-Sealed Hub Connection Profile & Device Hybrid PQ Identity
// ============================================================================

const CONNECTION_SEALED_FILE: &str = "hub-connection.sealed";
const CONNECTION_LEGACY_FILE: &str = "hub-connection.json";
const CONNECTION_VAULT_AAD: &str = "harpia-hub-connection-profile/v1";

const DEVICE_PQ_IDENTITY_FILE: &str = "hub-device-pq-identity.sealed";
const DEVICE_PQ_IDENTITY_AAD: &str = "harpia-hub-device-pq-identity/v1";

pub fn load_hub_connection(
    profile_dir: &Path,
    sealer: &HostSecretStore,
) -> Result<Option<HubConnectionProfile>, String> {
    let sealed_path = profile_dir.join(CONNECTION_SEALED_FILE);
    if sealed_path.is_file() {
        let raw = fs::read_to_string(&sealed_path)
            .map_err(|e| format!("failed to read sealed hub connection: {e}"))?;
        let plain = sealer
            .unseal(&raw, CONNECTION_VAULT_AAD)
            .map_err(|e| format!("failed to unseal hub connection: {e}"))?;
        let mut profile: HubConnectionProfile = serde_json::from_slice(&plain)
            .map_err(|e| format!("invalid sealed hub connection json: {e}"))?;
        profile.sealed_in_vault = true;
        return Ok(Some(profile));
    }

    // Transparent migration from legacy plaintext hub-connection.json into AES-256-GCM vault blob.
    let legacy_path = profile_dir.join(CONNECTION_LEGACY_FILE);
    if legacy_path.is_file() {
        let raw = fs::read_to_string(&legacy_path)
            .map_err(|e| format!("failed to read legacy hub connection: {e}"))?;
        let mut profile: HubConnectionProfile = serde_json::from_str(&raw)
            .map_err(|e| format!("invalid legacy hub connection json: {e}"))?;
        profile.sealed_in_vault = true;
        let _ = save_hub_connection(profile_dir, sealer, &profile);
        let _ = fs::remove_file(&legacy_path);
        return Ok(Some(profile));
    }

    Ok(None)
}

pub fn save_hub_connection(
    profile_dir: &Path,
    sealer: &HostSecretStore,
    profile: &HubConnectionProfile,
) -> Result<HubConnectionProfile, String> {
    let mut stored = profile.clone();
    stored.sealed_in_vault = true;
    let json = serde_json::to_vec(&stored).map_err(|e| e.to_string())?;
    let sealed = sealer
        .seal(&json, CONNECTION_VAULT_AAD)
        .map_err(|e| format!("failed to seal hub connection in vault: {e}"))?;
    write_atomic_owner_only(&profile_dir.join(CONNECTION_SEALED_FILE), sealed.as_bytes())
        .map_err(|e| format!("failed to write sealed hub connection: {e}"))?;
    let legacy = profile_dir.join(CONNECTION_LEGACY_FILE);
    if legacy.is_file() {
        let _ = fs::remove_file(legacy);
    }
    Ok(stored)
}

pub fn clear_hub_connection(profile_dir: &Path) -> Result<bool, String> {
    let mut removed = false;
    for name in [CONNECTION_SEALED_FILE, CONNECTION_LEGACY_FILE] {
        let path = profile_dir.join(name);
        if path.is_file() {
            fs::remove_file(&path).map_err(|e| e.to_string())?;
            removed = true;
        }
    }
    Ok(removed)
}

pub fn load_or_create_device_pq_identity(
    profile_dir: &Path,
    sealer: &HostSecretStore,
) -> Result<HybridIdentityKeypair, String> {
    let path = profile_dir.join(DEVICE_PQ_IDENTITY_FILE);
    if path.is_file() {
        let raw = fs::read_to_string(&path)
            .map_err(|e| format!("failed to read sealed device PQ identity: {e}"))?;
        let plain = sealer
            .unseal(&raw, DEVICE_PQ_IDENTITY_AAD)
            .map_err(|e| format!("failed to unseal device PQ identity: {e}"))?;
        let text = std::str::from_utf8(&plain)
            .map_err(|_| "invalid UTF-8 in device PQ identity".to_owned())?;
        return HybridIdentityKeypair::import_seeds_json(text).map_err(|e| e.to_string());
    }

    let generated = HybridIdentityKeypair::generate();
    let seeds_json = generated.export_seeds_json().map_err(|e| e.to_string())?;
    let sealed = sealer
        .seal(seeds_json.as_bytes(), DEVICE_PQ_IDENTITY_AAD)
        .map_err(|e| format!("failed to seal device PQ identity: {e}"))?;
    write_atomic_owner_only(&path, sealed.as_bytes())
        .map_err(|e| format!("failed to write device PQ identity: {e}"))?;
    Ok(generated)
}

// ============================================================================
// Native Rust Post-Quantum Hub Client (X25519+ML-KEM-1024 & Ed25519+ML-DSA-87)
// ============================================================================

struct ActivePqSession {
    server_url: String,
    token: String,
    hub_id: String,
    user_id: String,
    server_fingerprint: String,
    channel: PqChannel,
}

/// Manages the local Harpia client's authenticated Hybrid Post-Quantum channel
/// to a remote or local `Harpia Hub Server`, plus device `Ed25519 + ML-DSA-87` signing.
pub struct HubPqClient {
    http: reqwest::Client,
    device_identity: Arc<HybridIdentityKeypair>,
    session: Mutex<Option<ActivePqSession>>,
    last_error: Mutex<Option<String>>,
}

impl HubPqClient {
    pub fn new(device_identity: HybridIdentityKeypair) -> Self {
        let http = reqwest::Client::builder()
            .tcp_nodelay(true)
            .pool_max_idle_per_host(16)
            .pool_idle_timeout(Duration::from_secs(90))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            http,
            device_identity: Arc::new(device_identity),
            session: Mutex::new(None),
            last_error: Mutex::new(None),
        }
    }

    pub fn device_fingerprint(&self) -> String {
        self.device_identity.fingerprint().to_owned()
    }

    pub fn status(&self) -> HubPqStatus {
        let last_error = self.last_error.lock().ok().and_then(|g| g.clone());
        match self.session.lock().ok().and_then(|g| {
            g.as_ref().map(|s| {
                (
                    s.server_url.clone(),
                    s.server_fingerprint.clone(),
                    PQ_SUITE_ID.to_owned(),
                )
            })
        }) {
            Some((url, fp, suite)) => HubPqStatus {
                connected: true,
                pq_channel_active: true,
                pq_suite: Some(suite),
                server_fingerprint: Some(fp),
                device_fingerprint: self.device_fingerprint(),
                server_url: Some(url),
                last_error,
            },
            None => HubPqStatus {
                connected: false,
                pq_channel_active: false,
                pq_suite: Some(PQ_SUITE_ID.to_owned()),
                server_fingerprint: None,
                device_fingerprint: self.device_fingerprint(),
                server_url: None,
                last_error,
            },
        }
    }

    pub fn disconnect(&self) -> HubPqStatus {
        if let Ok(mut guard) = self.session.lock() {
            *guard = None;
        }
        if let Ok(mut err) = self.last_error.lock() {
            *err = None;
        }
        self.status()
    }

    pub fn connect(
        &self,
        runner: &HubHostManager,
        params: HubPqConnectParams,
    ) -> Result<HubPqStatus, String> {
        let base_url = params.server_url.trim().trim_end_matches('/').to_owned();
        let token = params.token.trim().to_owned();
        if base_url.is_empty() || token.is_empty() {
            return Err("serverUrl and token are required for PQ Hub connection".to_owned());
        }
        let pinned_fp = params
            .pinned_fingerprint
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());

        let http = self.http.clone();
        let device_pk = self.device_identity.public_key().clone();
        let result = runner.run_async(async move {
            // 1. Fetch PQ offer AND register device PQ identity in parallel (cuts handshake RTTs from 3 -> 2).
            let offer_fut = http.post(format!("{base_url}/api/hub/v1/pq/offer")).send();
            let reg_fut = http
                .post(format!("{base_url}/api/hub/v1/pq/identity"))
                .bearer_auth(&token)
                .json(&device_pk)
                .send();
            let (offer_res, reg_res) = tokio::join!(offer_fut, reg_fut);

            let offer_resp =
                offer_res.map_err(|e| format!("PQ handshake offer request failed: {e}"))?;
            if !offer_resp.status().is_success() {
                return Err(format!(
                    "Hub Server rejected PQ handshake offer (HTTP {})",
                    offer_resp.status()
                ));
            }
            let reg_resp = reg_res.map_err(|e| format!("PQ identity registration failed: {e}"))?;
            if !reg_resp.status().is_success() {
                return Err(format!(
                    "Hub Server rejected PQ identity registration (HTTP {})",
                    reg_resp.status()
                ));
            }
            let (offer_json, reg_json) = tokio::join!(
                offer_resp.json::<PqHandshakeOffer>(),
                reg_resp.json::<serde_json::Value>()
            );
            let offer = offer_json.map_err(|e| format!("invalid PQ handshake offer JSON: {e}"))?;
            let reg_val = reg_json.map_err(|e| format!("invalid PQ identity response: {e}"))?;
            let user_id = reg_val
                .get("userId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_owned();

            // 2. Verify server hybrid signature + pinned SHA-384 fingerprint + encapsulate ML-KEM-1024.
            let hub_id = offer.hub_id.clone();
            let server_fp = offer.server_identity.fingerprint.clone();
            let (finish, pending_cli) = client_accept_handshake_offer(&offer, pinned_fp.as_deref())
                .map_err(|e| format!("PQ handshake verification failed: {e}"))?;

            let finish_resp = http
                .post(format!("{base_url}/api/hub/v1/pq/finish"))
                .json(&finish)
                .send()
                .await
                .map_err(|e| format!("PQ handshake finish request failed: {e}"))?;
            if !finish_resp.status().is_success() {
                return Err(format!(
                    "Hub Server rejected PQ handshake finish (HTTP {})",
                    finish_resp.status()
                ));
            }
            let complete: PqHandshakeComplete = finish_resp
                .json()
                .await
                .map_err(|e| format!("invalid PQ handshake complete JSON: {e}"))?;

            let channel = pending_cli
                .finalize(&complete)
                .map_err(|e| format!("PQ channel finalize failed: {e}"))?;

            Ok::<_, String>(ActivePqSession {
                server_url: base_url,
                token,
                hub_id,
                user_id,
                server_fingerprint: server_fp,
                channel,
            })
        })?;

        match result {
            Ok(active) => {
                if let Ok(mut guard) = self.session.lock() {
                    *guard = Some(active);
                }
                if let Ok(mut err) = self.last_error.lock() {
                    *err = None;
                }
                Ok(self.status())
            }
            Err(e) => {
                if let Ok(mut err) = self.last_error.lock() {
                    *err = Some(e.clone());
                }
                Err(e)
            }
        }
    }

    /// Sends a `collab.*` RPC encrypted inside the active Hybrid PQ `AES-256-GCM` channel,
    /// automatically attaching an `Ed25519 + ML-DSA-87` signature when answering a decision.
    pub fn call_collab_rpc(
        &self,
        runner: &HubHostManager,
        method: &str,
        mut params: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let (server_url, token, hub_id, user_id, server_fp) = {
            let guard = self
                .session
                .lock()
                .map_err(|_| "pq session lock poisoned".to_owned())?;
            let Some(ref s) = *guard else {
                return Err("not connected to a PQ Hub channel".to_owned());
            };
            (
                s.server_url.clone(),
                s.token.clone(),
                s.hub_id.clone(),
                s.user_id.clone(),
                s.server_fingerprint.clone(),
            )
        };

        // Sign `collab.decision.answer` with this device's hybrid Ed25519 + ML-DSA-87 key.
        if method == "collab.decision.answer"
            && let Ok(mut ans) =
                serde_json::from_value::<AnswerCollabDecisionParams>(params.clone())
        {
            let topic_id_hint = params
                .get("topicId")
                .and_then(|v| v.as_str())
                .map(str::to_owned);
            let decision_id = ans.decision_id.clone();

            if let (Some(topic_id), Some(dec_id)) = (topic_id_hint, decision_id) {
                let payload = canonical_decision_payload(
                    &hub_id,
                    &topic_id,
                    &dec_id,
                    ans.selected_option_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty()),
                    ans.custom_answer
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty()),
                    ans.comment
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty()),
                    ans.verdict.map(decision_verdict_to_str),
                    &user_id,
                );
                let sig = self.device_identity.sign(DECISION_SIG_DOMAIN, &payload);
                ans.pq_signature_json = serde_json::to_string(&sig).ok();
                ans.pq_signer_public_key_json =
                    serde_json::to_string(self.device_identity.public_key()).ok();
                if let Ok(updated) = serde_json::to_value(&ans) {
                    params = updated;
                }
            }
        }

        let rpc_req = RpcRequest {
            id: Uuid::new_v4().to_string(),
            method: method.to_owned(),
            params: params.clone(),
            target: None,
            approval_grant_id: None,
        };
        let req_bytes = serde_json::to_vec(&rpc_req).map_err(|e| e.to_string())?;

        let try_once = |envelope: PqEnvelope, url: String, tok: String| {
            let http = self.http.clone();
            runner.run_async(async move {
                let resp = http
                    .post(format!("{url}/api/hub/v1/collab/pq-rpc"))
                    .bearer_auth(&tok)
                    .header(reqwest::header::ACCEPT_ENCODING, "gzip")
                    .header("x-harpia-pq-encoding", "gzip")
                    .json(&envelope)
                    .send()
                    .await
                    .map_err(|e| (0u16, format!("PQ RPC HTTP request failed: {e}")))?;
                let status = resp.status();
                if !status.is_success() {
                    let body = resp.text().await.unwrap_or_default();
                    return Err((status.as_u16(), body));
                }
                let is_gzip = resp
                    .headers()
                    .get(reqwest::header::CONTENT_ENCODING)
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|enc| enc.eq_ignore_ascii_case("gzip"));
                let raw_bytes = resp
                    .bytes()
                    .await
                    .map_err(|e| (500u16, format!("failed to read PQ RPC body: {e}")))?;
                let decoded_bytes = if is_gzip {
                    let mut decoder = GzDecoder::new(&raw_bytes[..]);
                    let mut out = Vec::with_capacity(raw_bytes.len().saturating_mul(3));
                    decoder
                        .read_to_end(&mut out)
                        .map_err(|e| (500u16, format!("failed to decompress PQ RPC gzip: {e}")))?;
                    out
                } else {
                    raw_bytes.to_vec()
                };
                let env: PqEnvelope = serde_json::from_slice(&decoded_bytes)
                    .map_err(|e| (500u16, format!("invalid PQ RPC response envelope: {e}")))?;
                Ok(env)
            })
        };

        let sealed_req = {
            let mut guard = self
                .session
                .lock()
                .map_err(|_| "pq session lock poisoned".to_owned())?;
            let Some(ref mut s) = *guard else {
                return Err("not connected to a PQ Hub channel".to_owned());
            };
            s.channel.seal(&req_bytes).map_err(|e| e.to_string())?
        };

        let resp_envelope = match try_once(sealed_req, server_url.clone(), token.clone())? {
            Ok(env) => env,
            Err((401, _)) => {
                // Server may have restarted; transparently re-handshake pinned to the SAME server fingerprint!
                self.connect(
                    runner,
                    HubPqConnectParams {
                        server_url: server_url.clone(),
                        token: token.clone(),
                        pinned_fingerprint: Some(server_fp),
                    },
                )?;
                let re_sealed = {
                    let mut guard = self
                        .session
                        .lock()
                        .map_err(|_| "pq session lock poisoned".to_owned())?;
                    let Some(ref mut s) = *guard else {
                        return Err("PQ session unavailable after reconnect".to_owned());
                    };
                    s.channel.seal(&req_bytes).map_err(|e| e.to_string())?
                };
                try_once(re_sealed, server_url, token)?
                    .map_err(|(code, msg)| format!("PQ RPC failed (HTTP {code}): {msg}"))?
            }
            Err((code, msg)) => return Err(format!("PQ RPC failed (HTTP {code}): {msg}")),
        };

        let plain_resp = {
            let mut guard = self
                .session
                .lock()
                .map_err(|_| "pq session lock poisoned".to_owned())?;
            let Some(ref mut s) = *guard else {
                return Err("PQ session closed before response open".to_owned());
            };
            s.channel
                .open(&resp_envelope)
                .map_err(|e| format!("PQ RPC response authentication failed: {e}"))?
        };

        let decoded_resp = if plain_resp.starts_with(&[0x1f, 0x8b]) {
            let mut decoder = GzDecoder::new(&plain_resp[..]);
            let mut out = Vec::with_capacity(plain_resp.len().saturating_mul(4));
            decoder
                .read_to_end(&mut out)
                .map_err(|e| format!("failed to decompress PQ RPC payload: {e}"))?;
            out
        } else {
            plain_resp
        };

        let rpc_resp: RpcResponse = serde_json::from_slice(&decoded_resp)
            .map_err(|e| format!("invalid decrypted RPC: {e}"))?;
        if !rpc_resp.ok {
            let msg = rpc_resp
                .error
                .map(|e| e.message)
                .unwrap_or_else(|| format!("Hub RPC '{method}' failed"));
            return Err(msg);
        }
        Ok(rpc_resp.result.unwrap_or(serde_json::Value::Null))
    }

    /// Locally verifies a teammate's hybrid `Ed25519 + ML-DSA-87` signature on a decision event
    /// BEFORE Harpia Desktop allows AI Auto-Resume (prevents forged remote prompt injection).
    pub fn verify_decision_event(
        &self,
        hub_id: &str,
        event: &CollabDecisionAnsweredEvent,
    ) -> Result<bool, String> {
        let (Some(sig_json), Some(pk_json), Some(voter_id)) = (
            event.pq_signature_json.as_deref(),
            event.pq_signer_public_key_json.as_deref(),
            event.answered_by_member_id.as_deref(),
        ) else {
            return Ok(false);
        };
        let sig: HybridSignature =
            serde_json::from_str(sig_json).map_err(|e| format!("invalid signature JSON: {e}"))?;
        let pk: HybridIdentityPublicKey =
            serde_json::from_str(pk_json).map_err(|e| format!("invalid public key JSON: {e}"))?;
        let payload = canonical_decision_payload(
            hub_id,
            &event.topic_id,
            &event.decision_id,
            event.selected_option_id.as_deref(),
            event.custom_answer.as_deref(),
            event.comment.as_deref(),
            event.verdict.map(decision_verdict_to_str),
            voter_id,
        );
        verify_hybrid_signature(&pk, DECISION_SIG_DOMAIN, &payload, &sig)
            .map(|()| true)
            .map_err(|e| format!("local PQ decision verification failed: {e}"))
    }
}
