use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;

use futures_util::{SinkExt, StreamExt};
use harpia_core::HarpiaRuntime;
use harpia_protocol::{
    AppChannel, BinaryFrame, PROTOCOL_VERSION, PingResult, RpcErrorCode, RpcRequest, RpcResponse,
};
use harpia_server::{
    ServerError, ServerSecurityConfig, generate_bearer_token, start_server_with_security,
    start_server_with_shutdown,
};
use tokio::sync::oneshot;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

#[tokio::test]
async fn refuses_non_loopback_bind_and_invalid_web_dir() {
    let runtime = Arc::new(HarpiaRuntime::new(
        AppChannel::Dev,
        PathBuf::from("/tmp/harpia-srv-test"),
    ));

    let non_loopback = SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0);
    let err = start_server_with_shutdown(
        Arc::clone(&runtime),
        non_loopback,
        None,
        std::future::pending(),
    )
    .await;
    assert!(matches!(err, Err(ServerError::NonLoopbackBind(_))));

    let loopback = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);
    let bad_dir = PathBuf::from("/tmp/harpia-does-not-exist-987654321");
    let err =
        start_server_with_shutdown(runtime, loopback, Some(bad_dir), std::future::pending()).await;
    assert!(matches!(err, Err(ServerError::InvalidWebDir(_))));
}

#[tokio::test]
async fn live_server_enforces_guards_serves_http_ws_binary_and_spa() {
    let temp_web = std::env::temp_dir().join(format!("harpia-web-it-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&temp_web);
    let _ = std::fs::write(
        temp_web.join("index.html"),
        "<html><title>Harpia SPA</title></html>",
    );

    let runtime = Arc::new(HarpiaRuntime::new(
        AppChannel::Preview,
        PathBuf::from("/tmp/harpia-srv-preview"),
    ));
    let (tx, rx) = oneshot::channel::<()>();
    let bind_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);

    let started = start_server_with_shutdown(runtime, bind_addr, Some(temp_web.clone()), async {
        let _ = rx.await;
    })
    .await;
    assert!(started.is_ok(), "server failed to bind: {started:?}");
    let Ok((addr, handle)) = started else {
        let _ = std::fs::remove_dir_all(&temp_web);
        return;
    };

    let client = reqwest::Client::new();
    let base = format!("http://{addr}");

    // Negative control: DNS-rebinding Host header rejected on /health
    let rebind_res = client
        .get(format!("{base}/health"))
        .header("Host", "evil.example")
        .send()
        .await;
    assert!(rebind_res.is_ok());
    if let Ok(res) = rebind_res {
        assert_eq!(res.status(), reqwest::StatusCode::FORBIDDEN);
    }

    // Negative control: external & userinfo-spoofed Origin rejected on /api/rpc
    for bad_origin in ["https://evil.example", "http://localhost:80@evil.com"] {
        let res = client
            .post(format!("{base}/api/rpc"))
            .header("Origin", bad_origin)
            .body(r#"{"id":"1","method":"system.ping","params":null,"target":null}"#)
            .send()
            .await;
        assert!(res.is_ok());
        if let Ok(r) = res {
            assert_eq!(r.status(), reqwest::StatusCode::FORBIDDEN);
        }
    }

    // Positive: SPA fallback serves index.html on root and unmatched paths
    for path in ["/", "/workspaces/demo"] {
        let spa_res = client.get(format!("{base}{path}")).send().await;
        assert!(spa_res.is_ok());
        if let Ok(res) = spa_res {
            assert_eq!(res.status(), reqwest::StatusCode::OK);
            let body = res.text().await.unwrap_or_default();
            assert!(body.contains("<title>Harpia SPA</title>"));
        }
    }

    // Positive: real HTTP JSON-RPC roundtrip validating full PingResult payload
    let ping_req = RpcRequest {
        id: "it-1".to_owned(),
        method: "system.ping".to_owned(),
        params: serde_json::json!({ "message": "integration" }),
        target: None,
        approval_grant_id: None,
    };
    let ping_res = client
        .post(format!("{base}/api/rpc"))
        .json(&ping_req)
        .send()
        .await;
    assert!(ping_res.is_ok());
    if let Ok(res) = ping_res {
        assert_eq!(res.status(), reqwest::StatusCode::OK);
        let parsed = res.json::<RpcResponse>().await;
        assert!(parsed.is_ok());
        if let Ok(rpc) = parsed {
            assert!(rpc.ok);
            assert_eq!(rpc.id, "it-1");
            assert_eq!(rpc.protocol_version, PROTOCOL_VERSION);
            let ping = rpc
                .result
                .and_then(|v| serde_json::from_value::<PingResult>(v).ok());
            assert!(ping.is_some());
            if let Some(p) = ping {
                assert!(p.pong);
                assert_eq!(p.echo, "integration");
                assert_eq!(p.channel, AppChannel::Preview);
            }
        }
    }

    // Negative control: malformed JSON-RPC preserves client request id
    let malformed_res = client
        .post(format!("{base}/api/rpc"))
        .body(r#"{"id":"it-bad-7","method":"system.ping"}"#)
        .send()
        .await;
    assert!(malformed_res.is_ok());
    if let Ok(res) = malformed_res {
        assert_eq!(res.status(), reqwest::StatusCode::OK);
        let parsed = res.json::<RpcResponse>().await;
        assert!(parsed.is_ok());
        if let Ok(rpc) = parsed {
            assert!(!rpc.ok);
            assert_eq!(rpc.id, "it-bad-7");
            assert_eq!(rpc.error.map(|e| e.code), Some(RpcErrorCode::InvalidParams));
        }
    }

    // Negative control: WebSocket upgrade rejects disallowed Origin with 403
    let ws_url = format!("ws://{addr}/ws");
    let bad_ws_req = ws_url.as_str().into_client_request();
    assert!(bad_ws_req.is_ok());
    if let Ok(mut req) = bad_ws_req {
        if let Ok(origin) = "https://evil.example".parse() {
            req.headers_mut().insert("Origin", origin);
        }
        let conn = tokio_tungstenite::connect_async(req).await;
        assert!(conn.is_err(), "WS upgrade with external Origin must fail");
    }

    // Positive: live WebSocket text JSON-RPC + binary frame echo + invalid binary protocol close
    let ws_conn = tokio_tungstenite::connect_async(&ws_url).await;
    assert!(ws_conn.is_ok(), "WS connect failed: {ws_conn:?}");
    if let Ok((mut ws, _)) = ws_conn {
        // Text JSON-RPC
        let ws_ping = serde_json::to_string(&RpcRequest {
            id: "ws-1".to_owned(),
            method: "system.ping".to_owned(),
            params: serde_json::json!({ "message": "ws-hello" }),
            target: None,
            approval_grant_id: None,
        });
        assert!(ws_ping.is_ok());
        if let Ok(text) = ws_ping {
            assert!(ws.send(WsMessage::Text(text.into())).await.is_ok());
        }
        let reply = ws.next().await;
        assert!(matches!(reply, Some(Ok(WsMessage::Text(_)))));
        if let Some(Ok(WsMessage::Text(raw))) = reply {
            let parsed = serde_json::from_str::<RpcResponse>(&raw);
            assert!(parsed.is_ok());
            if let Ok(rpc) = parsed {
                assert!(rpc.ok);
                assert_eq!(rpc.id, "ws-1");
            }
        }

        // Binary frame echo
        let frame_bytes = BinaryFrame::data(99, b"ws-bin-payload".to_vec()).encode();
        assert!(
            ws.send(WsMessage::Binary(frame_bytes.clone().into()))
                .await
                .is_ok()
        );
        let bin_reply = ws.next().await;
        assert!(matches!(bin_reply, Some(Ok(WsMessage::Binary(_)))));
        if let Some(Ok(WsMessage::Binary(echoed))) = bin_reply {
            assert_eq!(echoed.as_ref(), frame_bytes.as_slice());
        }

        // Invalid binary frame triggers WebSocket Protocol Error close (1002)
        assert!(
            ws.send(WsMessage::Binary(vec![0x00, 1, 1, 0, 0, 0, 0, 1].into()))
                .await
                .is_ok()
        );
        let close_reply = ws.next().await;
        assert!(matches!(
            close_reply,
            Some(Ok(WsMessage::Close(Some(ref cf)))) if cf.code == CloseCode::Protocol
        ));
    }

    let _ = tx.send(());
    let join_res = handle.await;
    assert!(matches!(join_res, Ok(Ok(()))));
    let _ = std::fs::remove_dir_all(&temp_web);
}

#[tokio::test]
async fn live_collab_review_page_answer_and_ws_push_event() {
    let instance_dir =
        std::env::temp_dir().join(format!("harpia-collab-srv-it-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&instance_dir);
    let runtime = Arc::new(HarpiaRuntime::new(AppChannel::Dev, instance_dir.clone()));
    let (tx, rx) = oneshot::channel::<()>();
    let bind_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);

    let started = start_server_with_shutdown(runtime, bind_addr, None, async {
        let _ = rx.await;
    })
    .await;
    let Ok((addr, handle)) = started else {
        let _ = std::fs::remove_dir_all(&instance_dir);
        unreachable!("server failed to bind");
    };

    let client = reqwest::Client::new();
    let base = format!("http://{addr}");
    let ws_url = format!("ws://{addr}/ws");

    // Connect a live WebSocket client to verify push notifications when Kermit votes.
    let ws_conn = tokio_tungstenite::connect_async(&ws_url).await;
    assert!(ws_conn.is_ok());
    let Ok((mut ws, _)) = ws_conn else {
        let _ = tx.send(());
        let _ = std::fs::remove_dir_all(&instance_dir);
        return;
    };

    // 1. Add teammate Kermit via RPC
    let member_rpc: RpcResponse = match client
        .post(format!("{base}/api/rpc"))
        .json(&RpcRequest {
            id: "c-1".to_owned(),
            method: "collab.member.upsert".to_owned(),
            params: serde_json::json!({ "name": "Kermit", "role": "Co-founder" }),
            target: None,
            approval_grant_id: None,
        })
        .send()
        .await
    {
        Ok(r) => match r.json().await {
            Ok(v) => v,
            Err(_) => unreachable!("invalid json"),
        },
        Err(_) => unreachable!("rpc request failed"),
    };
    assert!(member_rpc.ok);
    let kermit_id = member_rpc
        .result
        .as_ref()
        .and_then(|v| v.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_owned();
    assert!(!kermit_id.is_empty());

    // 2. Create Topic "Frontdesk Dashboard Redesign" with auto-resume armed
    let topic_rpc: RpcResponse = match client
        .post(format!("{base}/api/rpc"))
        .json(&RpcRequest {
            id: "c-2".to_owned(),
            method: "collab.topic.create".to_owned(),
            params: serde_json::json!({
                "title": "Frontdesk Dashboard Redesign",
                "memberIds": [kermit_id],
                "linkedSessionId": "sess-ui-explore",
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
            Err(_) => unreachable!("invalid json"),
        },
        Err(_) => unreachable!("rpc request failed"),
    };
    assert!(topic_rpc.ok);
    let topic_id = topic_rpc
        .result
        .as_ref()
        .and_then(|v| v.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_owned();

    // 3. Send an HTML artifact + 2 design options decision
    let msg_rpc: RpcResponse = match client
        .post(format!("{base}/api/rpc"))
        .json(&RpcRequest {
            id: "c-3".to_owned(),
            method: "collab.message.send".to_owned(),
            params: serde_json::json!({
                "topicId": topic_id,
                "body": "Pick your favorite Frontdesk layout",
                "attachments": [{
                    "kind": "html-artifact",
                    "title": "frontdesk.html",
                    "mimeType": "text/html",
                    "content": "<html><body><h1>Variants</h1></body></html>"
                }],
                "decision": {
                    "question": "Which Frontdesk design should we ship?",
                    "options": [
                        { "id": "opt-1", "label": "Dense Command", "variantIndex": 1 },
                        { "id": "opt-2", "label": "Editorial Split", "variantIndex": 2 }
                    ],
                    "assignedMemberIds": [kermit_id],
                    "linkedSessionId": "sess-ui-explore",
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
            Err(_) => unreachable!("invalid json"),
        },
        Err(_) => unreachable!("rpc request failed"),
    };
    assert!(msg_rpc.ok);
    let share_token = msg_rpc
        .result
        .as_ref()
        .and_then(|v| v.get("decision"))
        .and_then(|d| d.get("shareToken"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_owned();
    assert!(share_token.len() >= 32);

    // 4. GET /collab/review/{token} renders sandboxed HTML review page with CSP
    let review_res = client
        .get(format!("{base}/collab/review/{share_token}"))
        .send()
        .await;
    assert!(review_res.is_ok());
    if let Ok(res) = review_res {
        assert_eq!(res.status(), reqwest::StatusCode::OK);
        assert!(res.headers().contains_key("content-security-policy"));
        let html = res.text().await.unwrap_or_default();
        assert!(html.contains("Frontdesk Dashboard Redesign"));
        assert!(html.contains(r#"sandbox="allow-scripts""#));
    }

    // 5. Kermit submits choice via POST /api/collab/review/{token}/answer
    let answer_res = client
        .post(format!("{base}/api/collab/review/{share_token}/answer"))
        .json(&serde_json::json!({
            "selectedOptionId": "opt-2",
            "comment": "Editorial Split feels much cleaner",
            "answeredByMemberId": kermit_id
        }))
        .send()
        .await;
    assert!(answer_res.is_ok());
    if let Ok(res) = answer_res {
        assert_eq!(res.status(), reqwest::StatusCode::OK);
        let body = res.json::<serde_json::Value>().await.unwrap_or_default();
        assert_eq!(
            body.get("status").and_then(|v| v.as_str()),
            Some("answered")
        );
        assert_eq!(
            body.get("selectedOptionLabel").and_then(|v| v.as_str()),
            Some("Editorial Split")
        );
    }

    // Negative control: re-answering the same share token returns 409 Conflict
    let dup_res = client
        .post(format!("{base}/api/collab/review/{share_token}/answer"))
        .json(&serde_json::json!({ "selectedOptionId": "opt-1" }))
        .send()
        .await;
    assert!(dup_res.is_ok());
    if let Ok(res) = dup_res {
        assert_eq!(res.status(), reqwest::StatusCode::CONFLICT);
    }

    // 6. Verify WebSocket client received the live collab.decision.answered push event
    let mut saw_answered_event = false;
    for _ in 0..10 {
        let next = tokio::time::timeout(std::time::Duration::from_secs(2), ws.next()).await;
        if let Ok(Some(Ok(WsMessage::Text(text)))) = next
            && let Ok(val) = serde_json::from_str::<serde_json::Value>(&text)
            && val
                .get("event")
                .and_then(|e| e.get("topic"))
                .and_then(|t| t.as_str())
                == Some("collab.decision.answered")
        {
            let payload = val.get("event").and_then(|e| e.get("payload"));
            assert_eq!(
                payload
                    .and_then(|p| p.get("answeredByName"))
                    .and_then(|v| v.as_str()),
                Some("Kermit")
            );
            assert_eq!(
                payload
                    .and_then(|p| p.get("selectedOptionLabel"))
                    .and_then(|v| v.as_str()),
                Some("Editorial Split")
            );
            assert_eq!(
                payload
                    .and_then(|p| p.get("autoResumeAgent"))
                    .and_then(|v| v.as_bool()),
                Some(true)
            );
            saw_answered_event = true;
            break;
        }
    }
    assert!(
        saw_answered_event,
        "expected live collab.decision.answered WS push event"
    );

    let _ = tx.send(());
    let _ = handle.await;
    let _ = std::fs::remove_dir_all(&instance_dir);
}

#[tokio::test]
#[allow(clippy::unwrap_used, clippy::expect_used)]
async fn agent_control_server_requires_bearer_token_and_never_grants_human_ui() {
    let dir = std::env::temp_dir().join(format!("harpia-ctrl-srv-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&dir);
    let runtime = Arc::new(HarpiaRuntime::new(AppChannel::Dev, dir.clone()));
    let token = "secret-control-token-256bit".to_owned();

    let (addr, handle) = harpia_server::start_agent_control_server(runtime, token.clone())
        .await
        .expect("start control server");
    let client = reqwest::Client::new();
    let rpc_url = format!("http://{addr}/api/rpc");

    let ping_req = RpcRequest {
        id: "ctrl-1".to_owned(),
        method: "system.ping".to_owned(),
        params: serde_json::json!({ "message": "hi" }),
        target: None,
        approval_grant_id: None,
    };

    // 1. Missing bearer token -> 401
    let no_auth = client.post(&rpc_url).json(&ping_req).send().await.unwrap();
    assert_eq!(no_auth.status(), reqwest::StatusCode::UNAUTHORIZED);

    // 2. Wrong bearer token -> 401
    let bad_auth = client
        .post(&rpc_url)
        .bearer_auth("wrong-token")
        .json(&ping_req)
        .send()
        .await
        .unwrap();
    assert_eq!(bad_auth.status(), reqwest::StatusCode::UNAUTHORIZED);

    // 3. Valid token allows Tier 0 RPC
    let ok_auth = client
        .post(&rpc_url)
        .bearer_auth(&token)
        .header("X-Harpia-Caller", "agent-mcp")
        .json(&ping_req)
        .send()
        .await
        .unwrap();
    assert_eq!(ok_auth.status(), reqwest::StatusCode::OK);
    let ok_body: RpcResponse = ok_auth.json().await.unwrap();
    assert!(ok_body.ok);

    // 4. Even with valid token, caller NEVER gets HumanUi -> cannot resolve approvals
    let resolve_req = RpcRequest {
        id: "ctrl-2".to_owned(),
        method: "control.approval.resolve".to_owned(),
        params: serde_json::json!({ "requestId": "apr-1", "approve": true }),
        target: None,
        approval_grant_id: None,
    };
    let denied = client
        .post(&rpc_url)
        .bearer_auth(&token)
        .header("X-Harpia-Caller", "human-ui")
        .json(&resolve_req)
        .send()
        .await
        .unwrap();
    let denied_body: RpcResponse = denied.json().await.unwrap();
    assert!(!denied_body.ok);
    assert_eq!(
        denied_body.error.as_ref().map(|e| e.code.clone()),
        Some(harpia_protocol::RpcErrorCode::PolicyDenied)
    );

    handle.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn bearer_auth_single_use_ws_ticket_and_security_headers_are_enforced() {
    let runtime = Arc::new(HarpiaRuntime::new(
        AppChannel::Prod,
        std::env::temp_dir().join(format!("harpia-srv-auth-{}", std::process::id())),
    ));
    let token_res = generate_bearer_token();
    assert!(token_res.is_ok(), "token generation failed");
    let Ok(token) = token_res else { return };
    let (tx, rx) = oneshot::channel::<()>();
    let bind_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);
    let started = start_server_with_security(
        runtime,
        bind_addr,
        None,
        ServerSecurityConfig::with_bearer_token(token.to_string()),
        async {
            let _ = rx.await;
        },
    )
    .await;
    assert!(started.is_ok());
    let Ok((addr, handle)) = started else { return };

    let client = reqwest::Client::new();
    let base = format!("http://{addr}");

    // 1. Unauthenticated /api/rpc and /api/auth/ws-ticket MUST fail with 401 + security headers
    let unauth_rpc = client
        .post(format!("{base}/api/rpc"))
        .body(r#"{"id":"a1","method":"system.ping","params":null,"target":null}"#)
        .send()
        .await;
    assert!(unauth_rpc.is_ok());
    if let Ok(r) = unauth_rpc {
        assert_eq!(r.status(), reqwest::StatusCode::UNAUTHORIZED);
        assert_eq!(
            r.headers()
                .get("x-content-type-options")
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        assert_eq!(
            r.headers()
                .get("x-frame-options")
                .and_then(|v| v.to_str().ok()),
            Some("DENY")
        );
        assert_eq!(
            r.headers()
                .get("cache-control")
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
    }

    // 2. Authenticated /api/rpc succeeds
    let auth_header = format!("Bearer {}", token.as_str());
    let auth_rpc = client
        .post(format!("{base}/api/rpc"))
        .header("Authorization", &auth_header)
        .json(&RpcRequest {
            id: "a2".to_owned(),
            method: "system.ping".to_owned(),
            params: serde_json::json!({ "message": "authed" }),
            target: None,
            approval_grant_id: None,
        })
        .send()
        .await;
    assert!(auth_rpc.is_ok_and(|r| r.status() == reqwest::StatusCode::OK));

    // 3. Unauthenticated WS upgrade MUST fail
    let ws_unauth = tokio_tungstenite::connect_async(format!("ws://{addr}/ws")).await;
    assert!(ws_unauth.is_err());

    // 4. Mint single-use WS ticket, connect once (succeeds), replay (fails)
    let ticket_res = client
        .post(format!("{base}/api/auth/ws-ticket"))
        .header("Authorization", &auth_header)
        .send()
        .await;
    assert!(ticket_res.is_ok());
    let ticket = if let Ok(r) = ticket_res {
        assert_eq!(r.status(), reqwest::StatusCode::OK);
        let body: serde_json::Value = r.json().await.unwrap_or_default();
        body.get("ticket")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_owned()
    } else {
        String::new()
    };
    assert!(!ticket.is_empty());

    let ws_url = format!("ws://{addr}/ws?ticket={ticket}");
    let ws_first = tokio_tungstenite::connect_async(&ws_url).await;
    assert!(ws_first.is_ok());
    drop(ws_first);

    // Replay of the exact same single-use ticket MUST be rejected!
    let ws_replay = tokio_tungstenite::connect_async(&ws_url).await;
    assert!(ws_replay.is_err());

    let _ = tx.send(());
    let _ = handle.await;
}
