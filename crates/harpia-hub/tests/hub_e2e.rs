use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use harpia_hub::{HubServerConfig, start_hub_server};
use harpia_protocol::{HubAuthResult, HubInviteRecord, RpcRequest, RpcResponse};
use tokio::sync::oneshot;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use uuid::Uuid;

#[tokio::test]
async fn multi_user_hub_invite_ws_presence_and_collab_decision_sync() {
    let data_dir = std::env::temp_dir().join(format!("harpia-hub-e2e-{}", Uuid::new_v4()));
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let bind_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);

    let started = start_hub_server(
        HubServerConfig {
            data_dir: data_dir.clone(),
            hub_name: "BidChex Hub".to_owned(),
            bind_addr,
            public_url: Some("https://hub.bidchex.test".to_owned()),
        },
        async {
            let _ = shutdown_rx.await;
        },
    )
    .await;
    let Ok((addr, _state, handle)) = started else {
        unreachable!("hub server failed to start");
    };

    let client = reqwest::Client::new();
    let base = format!("http://{addr}");
    let ws_url = format!("ws://{addr}/api/hub/v1/ws");

    // 1. Negative control: unauthenticated collab RPC returns 401
    let unauth = client
        .post(format!("{base}/api/hub/v1/collab/rpc"))
        .json(&RpcRequest {
            id: "u-1".to_owned(),
            method: "collab.topic.list".to_owned(),
            params: serde_json::json!({}),
            target: None,
            approval_grant_id: None,
        })
        .send()
        .await;
    assert!(unauth.is_ok());
    if let Ok(r) = unauth {
        assert_eq!(r.status(), reqwest::StatusCode::UNAUTHORIZED);
    }

    // 2. Joao bootstraps Hub as Owner
    let owner_res = client
        .post(format!("{base}/api/hub/v1/auth/bootstrap"))
        .json(&serde_json::json!({
            "hubName": "BidChex Hub",
            "name": "Joao",
            "handle": "joao",
            "password": "joao-password-123",
            "deviceName": "Joao Desktop"
        }))
        .send()
        .await;
    let Ok(owner_resp) = owner_res else {
        unreachable!("bootstrap request failed");
    };
    assert_eq!(owner_resp.status(), reqwest::StatusCode::OK);
    let Ok(joao): Result<HubAuthResult, _> = owner_resp.json().await else {
        unreachable!("invalid bootstrap json");
    };

    // 3. Joao connects WebSocket and authenticates via first frame
    let Ok((mut joao_ws, _)) = tokio_tungstenite::connect_async(&ws_url).await else {
        unreachable!("joao ws connect failed");
    };
    assert!(
        joao_ws
            .send(WsMessage::Text(
                serde_json::json!({ "type": "auth", "token": joao.token })
                    .to_string()
                    .into()
            ))
            .await
            .is_ok()
    );
    let auth_ack = tokio::time::timeout(Duration::from_secs(2), joao_ws.next()).await;
    assert!(matches!(auth_ack, Ok(Some(Ok(WsMessage::Text(ref t)))) if t.contains("auth_ok")));

    // 4. Joao creates an invite for Kermit
    let inv_resp = match client
        .post(format!("{base}/api/hub/v1/invites"))
        .bearer_auth(&joao.token)
        .json(&serde_json::json!({
            "label": "Kermit",
            "role": "member",
            "maxUses": 1,
            "expiresInHours": 48
        }))
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => unreachable!("create invite failed"),
    };
    assert_eq!(inv_resp.status(), reqwest::StatusCode::OK);
    let Ok(invite): Result<HubInviteRecord, _> = inv_resp.json().await else {
        unreachable!("invalid invite json");
    };

    // Browser join page renders cleanly
    let join_page = client
        .get(format!("{base}/hub/join/{}", invite.token))
        .send()
        .await;
    assert!(join_page.is_ok());
    if let Ok(r) = join_page {
        assert_eq!(r.status(), reqwest::StatusCode::OK);
        let html = r.text().await.unwrap_or_default();
        assert!(html.contains("Join BidChex Hub"));
    }

    // 5. Kermit accepts invite and signs in
    let kermit_resp = match client
        .post(format!("{base}/api/hub/v1/auth/accept-invite"))
        .json(&serde_json::json!({
            "inviteToken": invite.token,
            "name": "Kermit",
            "handle": "kermit",
            "password": "kermit-password-456",
            "deviceName": "Kermit Desktop"
        }))
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => unreachable!("accept invite failed"),
    };
    assert_eq!(kermit_resp.status(), reqwest::StatusCode::OK);
    let Ok(kermit): Result<HubAuthResult, _> = kermit_resp.json().await else {
        unreachable!("invalid kermit auth json");
    };

    // Negative control: Member cannot create admin invites (403 Forbidden)
    let forbidden_inv = client
        .post(format!("{base}/api/hub/v1/invites"))
        .bearer_auth(&kermit.token)
        .json(&serde_json::json!({ "role": "member" }))
        .send()
        .await;
    assert!(forbidden_inv.is_ok());
    if let Ok(r) = forbidden_inv {
        assert_eq!(r.status(), reqwest::StatusCode::FORBIDDEN);
    }

    // 6. Kermit connects WebSocket
    let Ok((mut kermit_ws, _)) = tokio_tungstenite::connect_async(&ws_url).await else {
        unreachable!("kermit ws connect failed");
    };
    assert!(
        kermit_ws
            .send(WsMessage::Text(
                serde_json::json!({ "type": "auth", "token": kermit.token })
                    .to_string()
                    .into()
            ))
            .await
            .is_ok()
    );
    let k_ack = tokio::time::timeout(Duration::from_secs(2), kermit_ws.next()).await;
    assert!(matches!(k_ack, Ok(Some(Ok(WsMessage::Text(ref t)))) if t.contains("auth_ok")));

    // 7. Joao creates Topic and sends HTML artifact + decision
    let topic_rpc: RpcResponse = match client
        .post(format!("{base}/api/hub/v1/collab/rpc"))
        .bearer_auth(&joao.token)
        .json(&RpcRequest {
            id: "t-1".to_owned(),
            method: "collab.topic.create".to_owned(),
            params: serde_json::json!({
                "title": "Frontdesk Dashboard Redesign",
                "memberIds": [kermit.user.id],
                "linkedSessionId": "sess-joao-ai",
                "autoResumeAgent": true
            }),
            target: None,
            approval_grant_id: None,
        })
        .send()
        .await
    {
        Ok(r) => match r.json().await {
            Ok(v) => v,
            Err(_) => unreachable!("invalid topic json"),
        },
        Err(_) => unreachable!("topic rpc failed"),
    };
    assert!(topic_rpc.ok);
    let topic_id = topic_rpc
        .result
        .as_ref()
        .and_then(|v| v.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_owned();

    let send_rpc: RpcResponse = match client
        .post(format!("{base}/api/hub/v1/collab/rpc"))
        .bearer_auth(&joao.token)
        .json(&RpcRequest {
            id: "m-1".to_owned(),
            method: "collab.message.send".to_owned(),
            params: serde_json::json!({
                "topicId": topic_id,
                "body": "Check these 3 options Kermit!",
                "attachments": [{
                    "kind": "html-artifact",
                    "title": "frontdesk.html",
                    "mimeType": "text/html",
                    "content": "<html><body>Variants</body></html>"
                }],
                "decision": {
                    "question": "Which design direction should we build?",
                    "options": [
                        { "id": "v1", "label": "Dense Command", "variantIndex": 1 },
                        { "id": "v2", "label": "Editorial Split", "variantIndex": 2 }
                    ],
                    "assignedMemberIds": [kermit.user.id],
                    "linkedSessionId": "sess-joao-ai",
                    "autoResumeAgent": true
                }
            }),
            target: None,
            approval_grant_id: None,
        })
        .send()
        .await
    {
        Ok(r) => match r.json().await {
            Ok(v) => v,
            Err(_) => unreachable!("invalid send json"),
        },
        Err(_) => unreachable!("send rpc failed"),
    };
    assert!(send_rpc.ok);
    let decision_id = send_rpc
        .result
        .as_ref()
        .and_then(|v| v.get("decision"))
        .and_then(|d| d.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_owned();

    // 8. Kermit answers the decision from his authenticated Harpia Desktop session
    let ans_rpc: RpcResponse = match client
        .post(format!("{base}/api/hub/v1/collab/rpc"))
        .bearer_auth(&kermit.token)
        .json(&RpcRequest {
            id: "a-1".to_owned(),
            method: "collab.decision.answer".to_owned(),
            params: serde_json::json!({
                "decisionId": decision_id,
                "selectedOptionId": "v2",
                "comment": "Direction 2 is clean and fast!"
            }),
            target: None,
            approval_grant_id: None,
        })
        .send()
        .await
    {
        Ok(r) => match r.json().await {
            Ok(v) => v,
            Err(_) => unreachable!("invalid answer json"),
        },
        Err(_) => unreachable!("answer rpc failed"),
    };
    assert!(ans_rpc.ok);

    // 9. Joao's live WebSocket receives collab.decision.answered bound to Kermit's identity
    let mut joao_got_decision = false;
    for _ in 0..16 {
        let next = tokio::time::timeout(Duration::from_secs(2), joao_ws.next()).await;
        if let Ok(Some(Ok(WsMessage::Text(text)))) = next
            && let Ok(val) = serde_json::from_str::<serde_json::Value>(&text)
            && val
                .get("event")
                .and_then(|e| e.get("topic"))
                .and_then(|t| t.as_str())
                == Some("collab.decision.answered")
        {
            let p = val.get("event").and_then(|e| e.get("payload"));
            assert_eq!(
                p.and_then(|x| x.get("answeredByName"))
                    .and_then(|v| v.as_str()),
                Some("Kermit")
            );
            assert_eq!(
                p.and_then(|x| x.get("selectedOptionLabel"))
                    .and_then(|v| v.as_str()),
                Some("Editorial Split")
            );
            assert_eq!(
                p.and_then(|x| x.get("autoResumeAgent"))
                    .and_then(|v| v.as_bool()),
                Some(true)
            );
            joao_got_decision = true;
            break;
        }
    }
    assert!(
        joao_got_decision,
        "Joao must receive Kermit's decision over WebSocket"
    );

    let _ = shutdown_tx.send(());
    let _ = handle.await;
    let _ = std::fs::remove_dir_all(&data_dir);
}

#[tokio::test]
async fn pq_hybrid_channel_signed_decision_and_forgery_rejection_e2e() {
    use harpia_hub::pqc::{
        DECISION_SIG_DOMAIN, HybridIdentityKeypair, HybridIdentityPublicKey, HybridSignature,
        PqEnvelope, PqHandshakeComplete, PqHandshakeOffer, canonical_decision_payload,
        client_accept_handshake_offer, verify_hybrid_signature,
    };

    let data_dir = std::env::temp_dir().join(format!("harpia-hub-pq-e2e-{}", Uuid::new_v4()));
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let bind_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);

    let Ok((addr, state, handle)) = start_hub_server(
        HubServerConfig {
            data_dir: data_dir.clone(),
            hub_name: "Quantum Hub".to_owned(),
            bind_addr,
            public_url: Some("https://pq.harpia.test".to_owned()),
        },
        async {
            let _ = shutdown_rx.await;
        },
    )
    .await
    else {
        unreachable!("hub server failed to start");
    };

    let expected_fp = state.server_identity.fingerprint().to_owned();
    let client = reqwest::Client::new();
    let base = format!("http://{addr}");
    let ws_url = format!("ws://{addr}/api/hub/v1/ws");

    // 1. Bootstrap owner Joao & mint invite with pinned SHA-384 fingerprint.
    let Ok(joao_resp) = client
        .post(format!("{base}/api/hub/v1/auth/bootstrap"))
        .json(&serde_json::json!({
            "hubName": "Quantum Hub",
            "name": "Joao",
            "handle": "joao",
            "password": "joao-pq-password-123"
        }))
        .send()
        .await
    else {
        unreachable!("bootstrap failed");
    };
    let Ok(joao): Result<HubAuthResult, _> = joao_resp.json().await else {
        unreachable!("invalid joao auth json");
    };
    assert_eq!(joao.server.server_fingerprint, expected_fp);

    let Ok(inv_resp) = client
        .post(format!("{base}/api/hub/v1/invites"))
        .bearer_auth(&joao.token)
        .json(&serde_json::json!({ "label": "Kermit", "role": "member" }))
        .send()
        .await
    else {
        unreachable!("invite failed");
    };
    let Ok(invite): Result<HubInviteRecord, _> = inv_resp.json().await else {
        unreachable!("invalid invite json");
    };
    assert!(
        invite.join_code.contains("&fp=sha384%3A"),
        "join code must pin server SHA-384 fingerprint: {}",
        invite.join_code
    );

    // 2. Kermit accepts invite and registers his hybrid Ed25519 + ML-DSA-87 device identity.
    let Ok(kermit_resp) = client
        .post(format!("{base}/api/hub/v1/auth/accept-invite"))
        .json(&serde_json::json!({
            "inviteToken": invite.token,
            "name": "Kermit",
            "handle": "kermit",
            "password": "kermit-pq-password-456"
        }))
        .send()
        .await
    else {
        unreachable!("accept invite failed");
    };
    let Ok(kermit): Result<HubAuthResult, _> = kermit_resp.json().await else {
        unreachable!("invalid kermit json");
    };

    let kermit_kp = HybridIdentityKeypair::generate();
    let Ok(reg_resp) = client
        .post(format!("{base}/api/hub/v1/pq/identity"))
        .bearer_auth(&kermit.token)
        .json(kermit_kp.public_key())
        .send()
        .await
    else {
        unreachable!("register pq identity failed");
    };
    assert_eq!(reg_resp.status(), reqwest::StatusCode::OK);

    // 3. Helper to perform live X25519 + ML-KEM-1024 handshake pinned to expected_fp.
    let do_handshake = |pin: &str| {
        let client = client.clone();
        let base = base.clone();
        let pin = pin.to_owned();
        async move {
            let Ok(offer_resp) = client
                .post(format!("{base}/api/hub/v1/pq/offer"))
                .send()
                .await
            else {
                unreachable!("pq offer failed");
            };
            assert_eq!(offer_resp.status(), reqwest::StatusCode::OK);
            let Ok(offer): Result<PqHandshakeOffer, _> = offer_resp.json().await else {
                unreachable!("invalid pq offer json");
            };
            let (finish, pending) = match client_accept_handshake_offer(&offer, Some(&pin)) {
                Ok(p) => p,
                Err(e) => unreachable!("client accept offer failed: {e}"),
            };
            let Ok(fin_resp) = client
                .post(format!("{base}/api/hub/v1/pq/finish"))
                .json(&finish)
                .send()
                .await
            else {
                unreachable!("pq finish failed");
            };
            assert_eq!(fin_resp.status(), reqwest::StatusCode::OK);
            let Ok(complete): Result<PqHandshakeComplete, _> = fin_resp.json().await else {
                unreachable!("invalid pq complete json");
            };
            match pending.finalize(&complete) {
                Ok(ch) => ch,
                Err(e) => unreachable!("pq finalize failed: {e}"),
            }
        }
    };

    let mut joao_rpc_ch = do_handshake(&expected_fp).await;
    let mut joao_ws_ch = do_handshake(&expected_fp).await;
    let mut kermit_rpc_ch = do_handshake(&expected_fp).await;

    // 4. Joao opens PQ-encrypted WebSocket channel bound to joao_ws_ch.
    let Ok((mut joao_ws, _)) = tokio_tungstenite::connect_async(&ws_url).await else {
        unreachable!("joao ws connect failed");
    };
    assert!(
        joao_ws
            .send(WsMessage::Text(
                serde_json::json!({
                    "type": "auth",
                    "token": joao.token,
                    "pqChannelId": joao_ws_ch.channel_id()
                })
                .to_string()
                .into()
            ))
            .await
            .is_ok()
    );
    let auth_ack = tokio::time::timeout(Duration::from_secs(2), joao_ws.next()).await;
    assert!(
        matches!(auth_ack, Ok(Some(Ok(WsMessage::Text(ref t)))) if t.contains("\"pqProtected\":true"))
    );

    // 5. Joao sends encrypted PQ-RPC to create topic & decision.
    let create_req = RpcRequest {
        id: "pq-t-1".to_owned(),
        method: "collab.topic.create".to_owned(),
        params: serde_json::json!({
            "title": "PQ Protected Redesign",
            "memberIds": [kermit.user.id],
            "linkedSessionId": "sess-pq-ai",
            "autoResumeAgent": true
        }),
        target: None,
        approval_grant_id: None,
    };
    let Ok(create_env) = joao_rpc_ch.seal(&serde_json::to_vec(&create_req).unwrap_or_default())
    else {
        unreachable!("seal create_req failed");
    };
    let Ok(create_resp_http) = client
        .post(format!("{base}/api/hub/v1/collab/pq-rpc"))
        .bearer_auth(&joao.token)
        .json(&create_env)
        .send()
        .await
    else {
        unreachable!("pq-rpc topic create failed");
    };
    assert_eq!(create_resp_http.status(), reqwest::StatusCode::OK);
    let Ok(create_resp_env): Result<PqEnvelope, _> = create_resp_http.json().await else {
        unreachable!("invalid pq-rpc envelope");
    };
    let Ok(create_plain) = joao_rpc_ch.open(&create_resp_env) else {
        unreachable!("open create_resp failed");
    };
    let Ok(create_rpc): Result<RpcResponse, _> = serde_json::from_slice(&create_plain) else {
        unreachable!("invalid decrypted RpcResponse");
    };
    assert!(create_rpc.ok);
    let topic_id = create_rpc
        .result
        .as_ref()
        .and_then(|v| v.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_owned();

    let send_req = RpcRequest {
        id: "pq-m-1".to_owned(),
        method: "collab.message.send".to_owned(),
        params: serde_json::json!({
            "topicId": topic_id,
            "body": "Pick PQ-signed variant",
            "decision": {
                "question": "Which variant?",
                "options": [
                    { "id": "v1", "label": "Variant A", "variantIndex": 1 },
                    { "id": "v2", "label": "Variant B", "variantIndex": 2 }
                ],
                "linkedSessionId": "sess-pq-ai",
                "autoResumeAgent": true
            }
        }),
        target: None,
        approval_grant_id: None,
    };
    let Ok(send_env) = joao_rpc_ch.seal(&serde_json::to_vec(&send_req).unwrap_or_default()) else {
        unreachable!("seal send_req failed");
    };
    let send_http = match client
        .post(format!("{base}/api/hub/v1/collab/pq-rpc"))
        .bearer_auth(&joao.token)
        .json(&send_env)
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => unreachable!("pq-rpc send failed"),
    };
    let Ok(send_resp_env): Result<PqEnvelope, _> = send_http.json().await else {
        unreachable!("invalid send envelope");
    };
    let Ok(send_plain) = joao_rpc_ch.open(&send_resp_env) else {
        unreachable!("open send_resp failed");
    };
    let Ok(send_rpc): Result<RpcResponse, _> = serde_json::from_slice(&send_plain) else {
        unreachable!("invalid send RpcResponse");
    };
    let message_id = send_rpc
        .result
        .as_ref()
        .and_then(|v| v.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_owned();
    let decision_id = send_rpc
        .result
        .as_ref()
        .and_then(|v| v.get("decision"))
        .and_then(|d| d.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_owned();

    // 5b. Kermit adds a spatial region annotation over PQ-encrypted RPC.
    let ann_req = RpcRequest {
        id: "pq-ann-1".to_owned(),
        method: "collab.annotation.create".to_owned(),
        params: serde_json::json!({
            "topicId": topic_id,
            "messageId": message_id,
            "attachmentId": "att-preview",
            "kind": "region",
            "x": 0.15,
            "y": 0.1,
            "width": 0.4,
            "height": 0.12,
            "variantIndex": 2,
            "variantLabel": "Variant B",
            "viewportPreset": "mobile",
            "domSelector": "header > button.cta",
            "elementText": "Approve Bid",
            "comment": "Make mobile CTA less bright",
            "authorMemberId": null,
            "authorName": null
        }),
        target: None,
        approval_grant_id: None,
    };
    let Ok(ann_env) = kermit_rpc_ch.seal(&serde_json::to_vec(&ann_req).unwrap_or_default()) else {
        unreachable!("seal ann failed");
    };
    let ann_http = match client
        .post(format!("{base}/api/hub/v1/collab/pq-rpc"))
        .bearer_auth(&kermit.token)
        .json(&ann_env)
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => unreachable!("pq-rpc ann failed"),
    };
    let Ok(ann_resp_env): Result<PqEnvelope, _> = ann_http.json().await else {
        unreachable!("invalid ann envelope");
    };
    let Ok(ann_plain) = kermit_rpc_ch.open(&ann_resp_env) else {
        unreachable!("open ann failed");
    };
    let Ok(ann_rpc): Result<RpcResponse, _> = serde_json::from_slice(&ann_plain) else {
        unreachable!("invalid ann rpc");
    };
    assert!(ann_rpc.ok, "spatial annotation create must succeed");
    assert_eq!(
        ann_rpc
            .result
            .as_ref()
            .and_then(|v| v.get("authorName"))
            .and_then(|v| v.as_str()),
        Some("Kermit")
    );

    // 6. Negative control: forged / mismatched hybrid signature MUST be rejected fail-closed!
    let attacker_kp = HybridIdentityKeypair::generate();
    let payload = canonical_decision_payload(
        &joao.server.hub_id,
        &topic_id,
        &decision_id,
        Some("v1"),
        None,
        Some("forged"),
        Some("approve"),
        &kermit.user.id,
    );
    let forged_sig = attacker_kp.sign(DECISION_SIG_DOMAIN, &payload);
    let forged_req = RpcRequest {
        id: "pq-forged".to_owned(),
        method: "collab.decision.answer".to_owned(),
        params: serde_json::json!({
            "decisionId": decision_id,
            "selectedOptionId": "v1",
            "comment": "forged",
            "pqSignatureJson": serde_json::to_string(&forged_sig).unwrap_or_default(),
            "pqSignerPublicKeyJson": serde_json::to_string(kermit_kp.public_key()).unwrap_or_default()
        }),
        target: None,
        approval_grant_id: None,
    };
    let Ok(forged_env) = kermit_rpc_ch.seal(&serde_json::to_vec(&forged_req).unwrap_or_default())
    else {
        unreachable!("seal forged failed");
    };
    let forged_http = match client
        .post(format!("{base}/api/hub/v1/collab/pq-rpc"))
        .bearer_auth(&kermit.token)
        .json(&forged_env)
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => unreachable!("pq-rpc forged failed"),
    };
    let Ok(forged_resp_env): Result<PqEnvelope, _> = forged_http.json().await else {
        unreachable!("invalid forged envelope");
    };
    let Ok(forged_plain) = kermit_rpc_ch.open(&forged_resp_env) else {
        unreachable!("open forged failed");
    };
    let Ok(forged_rpc): Result<RpcResponse, _> = serde_json::from_slice(&forged_plain) else {
        unreachable!("invalid forged rpc");
    };
    assert!(
        !forged_rpc.ok,
        "forged PQ decision signature MUST fail closed"
    );

    // 7. Kermit submits a validly signed Ed25519 + ML-DSA-87 vote over PQ-encrypted RPC.
    let valid_payload = canonical_decision_payload(
        &joao.server.hub_id,
        &topic_id,
        &decision_id,
        Some("v2"),
        None,
        Some("Signed with Ed25519 + ML-DSA-87"),
        Some("revise"),
        &kermit.user.id,
    );
    let valid_sig = kermit_kp.sign(DECISION_SIG_DOMAIN, &valid_payload);
    let answer_req = RpcRequest {
        id: "pq-ans-1".to_owned(),
        method: "collab.decision.answer".to_owned(),
        params: serde_json::json!({
            "decisionId": decision_id,
            "selectedOptionId": "v2",
            "verdict": "revise",
            "comment": "Signed with Ed25519 + ML-DSA-87",
            "pqSignatureJson": serde_json::to_string(&valid_sig).unwrap_or_default(),
            "pqSignerPublicKeyJson": serde_json::to_string(kermit_kp.public_key()).unwrap_or_default()
        }),
        target: None,
        approval_grant_id: None,
    };
    let Ok(ans_env) = kermit_rpc_ch.seal(&serde_json::to_vec(&answer_req).unwrap_or_default())
    else {
        unreachable!("seal ans failed");
    };
    let ans_http = match client
        .post(format!("{base}/api/hub/v1/collab/pq-rpc"))
        .bearer_auth(&kermit.token)
        .json(&ans_env)
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => unreachable!("pq-rpc ans failed"),
    };
    let Ok(ans_resp_env): Result<PqEnvelope, _> = ans_http.json().await else {
        unreachable!("invalid ans envelope");
    };
    let Ok(ans_plain) = kermit_rpc_ch.open(&ans_resp_env) else {
        unreachable!("open ans failed");
    };
    let Ok(ans_rpc): Result<RpcResponse, _> = serde_json::from_slice(&ans_plain) else {
        unreachable!("invalid ans rpc");
    };
    assert!(ans_rpc.ok);
    assert_eq!(
        ans_rpc
            .result
            .as_ref()
            .and_then(|v| v.get("pqSignatureVerified"))
            .and_then(|v| v.as_bool()),
        Some(true)
    );

    // 8. Joao receives encrypted `pq.envelope` over WS, decrypts via joao_ws_ch, and verifies Kermit's signature locally!
    let mut verified_encrypted_ws_decision = false;
    for _ in 0..16 {
        let next = tokio::time::timeout(Duration::from_secs(2), joao_ws.next()).await;
        if let Ok(Some(Ok(WsMessage::Text(text)))) = next
            && let Ok(frame) = serde_json::from_str::<serde_json::Value>(&text)
            && frame.get("type").and_then(|t| t.as_str()) == Some("pq.envelope")
            && let Some(env_val) = frame.get("envelope")
            && let Ok(env) = serde_json::from_value::<PqEnvelope>(env_val.clone())
        {
            let Ok(decrypted) = joao_ws_ch.open(&env) else {
                unreachable!("joao failed to decrypt PQ WS envelope");
            };
            let Ok(inner) = serde_json::from_slice::<serde_json::Value>(&decrypted) else {
                unreachable!("invalid decrypted WS JSON");
            };
            if inner
                .get("event")
                .and_then(|e| e.get("topic"))
                .and_then(|t| t.as_str())
                == Some("collab.decision.answered")
            {
                let p = inner.get("event").and_then(|e| e.get("payload"));
                assert_eq!(
                    p.and_then(|x| x.get("pqSignatureVerified"))
                        .and_then(|v| v.as_bool()),
                    Some(true)
                );
                assert_eq!(
                    p.and_then(|x| x.get("verdict")).and_then(|v| v.as_str()),
                    Some("revise")
                );
                let prompt_txt = p
                    .and_then(|x| x.get("resumePrompt"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                assert!(
                    prompt_txt.contains("Make mobile CTA less bright")
                        && prompt_txt.contains("REVISION REQUESTED"),
                    "PQ WS resumePrompt must carry spatial note and revise verdict: {prompt_txt}"
                );
                let sig_str = p
                    .and_then(|x| x.get("pqSignatureJson"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let pk_str = p
                    .and_then(|x| x.get("pqSignerPublicKeyJson"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let Ok(rec_sig) = serde_json::from_str::<HybridSignature>(sig_str) else {
                    unreachable!("missing decision signature");
                };
                let Ok(rec_pk) = serde_json::from_str::<HybridIdentityPublicKey>(pk_str) else {
                    unreachable!("missing signer public key");
                };
                assert!(
                    verify_hybrid_signature(&rec_pk, DECISION_SIG_DOMAIN, &valid_payload, &rec_sig)
                        .is_ok(),
                    "Joao must independently verify Kermit's Ed25519 + ML-DSA-87 signature locally"
                );
                verified_encrypted_ws_decision = true;
                break;
            }
        }
    }
    assert!(
        verified_encrypted_ws_decision,
        "Joao must receive and decrypt PQ-protected WS decision event"
    );

    let _ = shutdown_tx.send(());
    let _ = handle.await;
    let _ = std::fs::remove_dir_all(&data_dir);
}
