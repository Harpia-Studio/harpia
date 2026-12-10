#![allow(clippy::unwrap_used, clippy::expect_used)]
use std::collections::HashSet;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use harpia_core::HarpiaRuntime;
use harpia_core::agent_control::STATIC_RPC_POLICY_TABLE;
use harpia_protocol::{
    AppChannel, ApprovalRequestRecord, ApprovalResolveResult, ApprovalStatus, CallerContext,
    RpcErrorCode, RpcRequest, UiCommandAckParams, UiCommandAction, UiDispatchParams,
    UiDispatchResult, UiSnapshot,
};
use serde_json::json;

fn temp_runtime(label: &str) -> HarpiaRuntime {
    let dir = std::env::temp_dir().join(format!(
        "harpia-agent-control-test-{label}-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    HarpiaRuntime::new(AppChannel::Dev, dir)
}

fn make_req(method: &str, params: serde_json::Value) -> RpcRequest {
    RpcRequest {
        id: format!("req-{}", uuid::Uuid::new_v4().simple()),
        method: method.to_owned(),
        params,
        target: None,
        approval_grant_id: None,
    }
}

#[test]
fn every_rpc_method_in_runtime_is_classified_in_policy_table() {
    let src = include_str!("../src/lib.rs");
    let start = src
        .find("match req.method.as_str()")
        .expect("find rpc match");
    let end = src[start..]
        .find("other => RpcResponse::failure")
        .expect("find fallback arm");
    let block = &src[start..start + end];

    let policy_set: HashSet<&str> = STATIC_RPC_POLICY_TABLE.iter().map(|(m, _, _)| *m).collect();

    let mut missing = Vec::new();
    for line in block.lines() {
        if let Some(rest) = line.strip_prefix("            \"")
            && let Some(idx) = rest.find("\" =>")
        {
            let method = &rest[..idx];
            if !policy_set.contains(method) {
                missing.push(method.to_owned());
            }
        }
    }

    assert!(
        missing.is_empty(),
        "Every RPC method in HarpiaRuntime::handle_rpc_with_caller MUST be classified in STATIC_RPC_POLICY_TABLE. Missing: {missing:?}"
    );
}

#[test]
fn sensitive_setting_requires_2fa_modal_and_blocks_computer_use_while_pending() {
    let rt = temp_runtime("2fa-flow");
    let agent = CallerContext::agent_mcp(Some("claude-code".into()), Some("sess-1".into()));
    let human = CallerContext::human_ui();

    // 1. Non-sensitive setting succeeds directly for agent.
    let ok_resp = rt.handle_rpc_with_caller(
        make_req(
            "settings.set",
            json!({ "key": "appearance.theme", "value": "dark" }),
        ),
        agent.clone(),
    );
    assert!(
        ok_resp.ok,
        "non-sensitive setting should succeed: {ok_resp:?}"
    );

    // 2. Hard-denied setting fails closed even for approval flow.
    let denied = rt.handle_rpc_with_caller(
        make_req(
            "settings.set",
            json!({ "key": "security.disable_scrubber", "value": true }),
        ),
        agent.clone(),
    );
    assert!(!denied.ok);
    assert_eq!(
        denied.error.as_ref().map(|e| e.code.clone()),
        Some(RpcErrorCode::PolicyDenied)
    );

    // 3. Sensitive setting triggers ApprovalRequired with redacted challenge code.
    let params = json!({ "key": "vault.autoLockMinutes", "value": 15 });
    let pending =
        rt.handle_rpc_with_caller(make_req("settings.set", params.clone()), agent.clone());
    assert!(!pending.ok);
    let err = pending.error.expect("approval required error");
    assert_eq!(err.code, RpcErrorCode::ApprovalRequired);
    let redacted: ApprovalRequestRecord =
        serde_json::from_str(&err.message).expect("parse redacted record");
    assert!(redacted.requires_strong_2fa);
    assert!(
        redacted.challenge_code.is_none(),
        "agent MUST NOT see 2FA code"
    );

    // 4. Computer Use guard blocks synthetic input on Harpia while modal is pending.
    let guard = rt.handle_rpc_with_caller(
        make_req(
            "computer.guard.check",
            json!({ "action": "click", "targetApp": "Harpia Studio", "allowDangerous": false }),
        ),
        agent.clone(),
    );
    assert!(guard.ok);
    assert_eq!(guard.result.as_ref().unwrap()["allowed"], json!(false));

    // 5. Agent cannot call control.approval.resolve.
    let hijack = rt.handle_rpc_with_caller(
        make_req(
            "control.approval.resolve",
            json!({ "requestId": redacted.id, "approve": true }),
        ),
        agent.clone(),
    );
    assert!(!hijack.ok);
    assert_eq!(
        hijack.error.as_ref().map(|e| e.code.clone()),
        Some(RpcErrorCode::PolicyDenied)
    );

    // 6. Human reads full pending list (with 2FA code) and approves.
    let human_list = rt.handle_rpc_with_caller(
        make_req("control.approval.list", json!({ "pendingOnly": true })),
        human.clone(),
    );
    assert!(human_list.ok);
    let items: Vec<ApprovalRequestRecord> =
        serde_json::from_value(human_list.result.unwrap()).expect("parse list");
    let code = items[0]
        .challenge_code
        .clone()
        .expect("human must receive 2FA code");

    let resolved = rt.handle_rpc_with_caller(
        make_req(
            "control.approval.resolve",
            json!({
                "requestId": redacted.id,
                "approve": true,
                "confirmationCode": code,
            }),
        ),
        human.clone(),
    );
    assert!(resolved.ok, "human resolve failed: {resolved:?}");
    let resolve_res: ApprovalResolveResult =
        serde_json::from_value(resolved.result.unwrap()).expect("parse resolve result");
    assert_eq!(resolve_res.status, ApprovalStatus::Approved);
    let grant_id = resolve_res.grant_id.expect("grant id");

    // 7. Agent retries with grant_id -> succeeds!
    let mut retry = make_req("settings.set", params.clone());
    retry.approval_grant_id = Some(grant_id.clone());
    let final_resp = rt.handle_rpc_with_caller(retry, agent.clone());
    assert!(final_resp.ok, "approved retry failed: {final_resp:?}");

    // 8. Replaying the same grant_id fails closed.
    let mut replay = make_req("settings.set", params);
    replay.approval_grant_id = Some(grant_id);
    let replay_resp = rt.handle_rpc_with_caller(replay, agent);
    assert!(!replay_resp.ok);
    assert_eq!(
        replay_resp.error.as_ref().map(|e| e.code.clone()),
        Some(RpcErrorCode::PolicyDenied)
    );
}

#[test]
fn human_filled_secret_stores_in_vault_without_ever_exposing_plaintext_to_agent() {
    let rt = temp_runtime("human-secret");
    let agent = CallerContext::agent_cli(Some("codex".into()), Some("s2".into()));
    let human = CallerContext::human_ui();
    let secret_plaintext = "sk_live_never_visible_to_agent_999";

    let req_res = rt.handle_rpc_with_caller(
        make_req(
            "vault.secret.requestFromUser",
            json!({
                "name": "STRIPE_SECRET_KEY",
                "scope": "global",
                "reason": "Needed for local Stripe webhook verification"
            }),
        ),
        agent.clone(),
    );
    assert!(req_res.ok, "requestFromUser failed: {req_res:?}");
    let request_id = req_res.result.unwrap()["requestId"]
        .as_str()
        .unwrap()
        .to_owned();

    // Human fetches challenge code and submits the secret directly via HumanUi channel.
    let human_list = rt.handle_rpc_with_caller(
        make_req("control.approval.list", json!({ "pendingOnly": true })),
        human.clone(),
    );
    let items: Vec<ApprovalRequestRecord> =
        serde_json::from_value(human_list.result.unwrap()).unwrap();
    let code = items[0].challenge_code.clone().unwrap();

    let resolved = rt.handle_rpc_with_caller(
        make_req(
            "control.approval.resolve",
            json!({
                "requestId": request_id,
                "approve": true,
                "confirmationCode": code,
                "secretValue": secret_plaintext
            }),
        ),
        human,
    );
    assert!(resolved.ok, "resolve failed: {resolved:?}");
    let res_val = resolved.result.unwrap();
    assert_eq!(res_val["secretStored"], json!(true));
    assert!(
        !serde_json::to_string(&res_val)
            .unwrap()
            .contains(secret_plaintext)
    );

    // Agent lists secrets -> sees metadata only, NEVER the plaintext value.
    let list = rt.handle_rpc_with_caller(make_req("vault.secret.list", json!({})), agent.clone());
    assert!(list.ok);
    let serialized = serde_json::to_string(&list.result.unwrap()).unwrap();
    assert!(serialized.contains("STRIPE_SECRET_KEY"));
    assert!(!serialized.contains(secret_plaintext));

    // Any hypothetical read-value RPC is structurally denied.
    let read_attempt = rt.handle_rpc_with_caller(
        make_req(
            "vault.secret.getValue",
            json!({ "name": "STRIPE_SECRET_KEY" }),
        ),
        agent,
    );
    assert!(!read_attempt.ok);
    assert_eq!(
        read_attempt.error.as_ref().map(|e| e.code.clone()),
        Some(RpcErrorCode::PolicyDenied)
    );
}

#[test]
fn ui_bridge_reports_state_and_acknowledges_dispatched_commands() {
    let rt = Arc::new(temp_runtime("ui-bridge"));
    let human = CallerContext::human_ui();
    let agent = CallerContext::agent_mcp(Some("cursor".into()), None);

    let snap = UiSnapshot {
        active_view: "workspace".into(),
        active_workbench_tab: "chat".into(),
        selected_workspace_id: Some("ws-1".into()),
        app_rail_visible: true,
        sidebar_open: true,
        sidebar_width: 280,
        settings_open: false,
        settings_tab: "agents".into(),
        command_palette_open: false,
        locale: "en".into(),
        approval_modal_open: false,
        updated_at_ms: 12345,
    };

    // Agent cannot forge ui.state.report.
    let forged = rt.handle_rpc_with_caller(
        make_req("ui.state.report", serde_json::to_value(&snap).unwrap()),
        agent.clone(),
    );
    assert!(!forged.ok);
    assert_eq!(
        forged.error.as_ref().map(|e| e.code.clone()),
        Some(RpcErrorCode::PolicyDenied)
    );

    // Human reports UI state, agent reads it.
    let reported = rt.handle_rpc_with_caller(
        make_req("ui.state.report", serde_json::to_value(&snap).unwrap()),
        human.clone(),
    );
    assert!(reported.ok);
    let got = rt.handle_rpc_with_caller(make_req("ui.state.get", json!(null)), agent.clone());
    assert!(got.ok);
    assert_eq!(got.result.unwrap()["activeWorkbenchTab"], json!("chat"));

    // Agent dispatches UI command and waits for ACK from HumanUi subscriber.
    let mut rx = rt.subscribe_events();
    let rt_bg = Arc::clone(&rt);
    let ack_thread = thread::spawn(move || {
        let rt_tokio = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        rt_tokio.block_on(async move {
            let evt = tokio::time::timeout(Duration::from_secs(2), rx.recv())
                .await
                .expect("receive ui.command event")
                .expect("event ok");
            assert_eq!(evt.topic, "ui.command");
            let cmd_id = evt.payload["commandId"].as_str().unwrap().to_owned();
            let ack = UiCommandAckParams {
                command_id: cmd_id,
                ok: true,
                error: None,
            };
            let _ = rt_bg.handle_rpc_with_caller(
                make_req("ui.command.ack", serde_json::to_value(&ack).unwrap()),
                human,
            );
        });
    });

    let dispatch = rt.handle_rpc_with_caller(
        make_req(
            "ui.dispatch",
            serde_json::to_value(UiDispatchParams {
                action: UiCommandAction::SetWorkbenchTab {
                    tab: "terminal".into(),
                },
                wait_for_ack: true,
                timeout_ms: Some(2_000),
            })
            .unwrap(),
        ),
        agent,
    );
    ack_thread.join().unwrap();
    assert!(dispatch.ok);
    let res: UiDispatchResult = serde_json::from_value(dispatch.result.unwrap()).unwrap();
    assert!(res.dispatched);
    assert!(res.acknowledged);
}
