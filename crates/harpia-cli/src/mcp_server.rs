use std::io::{self, BufRead, Write};
use std::path::Path;
use std::time::Duration;

use harpia_core::HarpiaRuntime;
use harpia_protocol::{
    ApprovalStatus, CallerContext, ControlEndpointFile, RpcErrorCode, RpcRequest, RpcResponse,
};
use serde_json::{Value, json};

use crate::{send_http_rpc_with_auth, validate_rpc_endpoint};

const MCP_PROTOCOL_VERSION: &str = "2024-11-05";

/// Discover the live Harpia Desktop Agent Control endpoint from `<instance_dir>/control.json`.
pub fn discover_control_endpoint(instance_dir: &Path) -> Option<ControlEndpointFile> {
    let path = instance_dir.join("control.json");
    let raw = std::fs::read_to_string(path).ok()?;
    let info: ControlEndpointFile = serde_json::from_str(&raw).ok()?;
    if info.url.is_empty() || info.token.is_empty() {
        return None;
    }
    Some(info)
}

/// Dispatch an RPC call as an AI agent (`agent-mcp` or `agent-cli`), targeting:
/// 1. Explicit `--url` if provided
/// 2. Live Harpia Desktop `control.json` if running
/// 3. Local in-process `HarpiaRuntime` fallback (always under `AgentMcp` / `AgentCli` policy!)
#[allow(clippy::too_many_arguments)]
pub async fn dispatch_agent_rpc(
    runtime: &HarpiaRuntime,
    explicit_url: Option<&str>,
    caller_tag: &str,
    agent_name: Option<&str>,
    method: &str,
    params: Value,
    approval_grant_id: Option<String>,
    timeout: Duration,
) -> RpcResponse {
    let req = RpcRequest {
        id: format!("mcp-{}", uuid::Uuid::new_v4().simple()),
        method: method.to_owned(),
        params,
        target: None,
        approval_grant_id,
    };

    if let Some(base) = explicit_url {
        match validate_rpc_endpoint(base) {
            Ok(endpoint) => {
                return match send_http_rpc_with_auth(
                    &endpoint,
                    &req,
                    timeout,
                    None,
                    Some(caller_tag),
                    agent_name,
                )
                .await
                {
                    Ok(resp) => resp,
                    Err(err) => RpcResponse::failure(req.id, RpcErrorCode::HostUnavailable, err),
                };
            }
            Err(err) => {
                return RpcResponse::failure(req.id, RpcErrorCode::InvalidParams, err);
            }
        }
    }

    if let Some(ctrl) = discover_control_endpoint(runtime.instance_dir())
        && let Ok(endpoint) = validate_rpc_endpoint(&ctrl.url)
        && let Ok(resp) = send_http_rpc_with_auth(
            &endpoint,
            &req,
            timeout,
            Some(&ctrl.token),
            Some(caller_tag),
            agent_name,
        )
        .await
    {
        return resp;
    }

    let caller = if caller_tag == "agent-mcp" {
        CallerContext::agent_mcp(agent_name.map(ToOwned::to_owned), None)
    } else {
        CallerContext::agent_cli(agent_name.map(ToOwned::to_owned), None)
    };
    runtime.handle_rpc_with_caller(req, caller)
}

/// Build the MCP `tools/list` schema catalog.
pub fn mcp_tool_definitions() -> Value {
    json!([
        {
            "name": "harpia_control_catalog",
            "description": "List all Harpia RPC methods and their fail-closed AgentPolicyTier (auto_allow, workspace_scoped, require_human_approval, require_strong_2fa, hard_deny).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "prefix": { "type": "string", "description": "Optional method prefix filter (e.g. 'ui.', 'settings.', 'vault.')" }
                }
            }
        },
        {
            "name": "harpia_ui_state",
            "description": "Read the live UI snapshot of the connected Harpia desktop/web window (active view, workbench tab, selected workspace, sidebar, settings tab, approval modal state).",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "harpia_ui_dispatch",
            "description": "Control the live Harpia UI using a strongly typed UiCommandAction (switch view/tab/workspace, toggle sidebar/app rail, open/close settings or command palette, show notification). Cannot execute arbitrary JS or interact with the Approval Modal.",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": {
                        "type": "object",
                        "description": "Tagged UiCommandAction, e.g. { \"kind\": \"setWorkbenchTab\", \"tab\": \"terminal\" } or { \"kind\": \"openSettings\", \"tab\": \"vault\" } or { \"kind\": \"notify\", \"title\": \"Done\", \"message\": \"Build passed\" }"
                    },
                    "waitForAck": { "type": "boolean", "default": false },
                    "timeoutMs": { "type": "integer", "default": 5000 }
                }
            }
        },
        {
            "name": "harpia_settings_get",
            "description": "Read non-secret Harpia settings.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "keys": { "type": "array", "items": { "type": "string" } }
                }
            }
        },
        {
            "name": "harpia_settings_set",
            "description": "Update a Harpia setting. Sensitive keys (vault.*, security.*, policy.*, remote.*, etc.) require Strong 2FA human approval in the desktop modal; disabling security guards is HardDeny.",
            "inputSchema": {
                "type": "object",
                "required": ["key", "value"],
                "properties": {
                    "key": { "type": "string" },
                    "value": {},
                    "approvalGrantId": { "type": "string" }
                }
            }
        },
        {
            "name": "harpia_vault_status",
            "description": "Inspect Secrets & Vault posture and metadata (secret names/scopes, CLI profiles, API key names). Structurally never returns plaintext secret values.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string" }
                }
            }
        },
        {
            "name": "harpia_vault_request_secret",
            "description": "Ask the human user to type a secret value directly into Harpia's protected 2FA modal. The value is stored straight into the encrypted HostSecretStore and is NEVER visible to the AI.",
            "inputSchema": {
                "type": "object",
                "required": ["name", "reason"],
                "properties": {
                    "name": { "type": "string", "description": "Secret env name, e.g. STRIPE_API_KEY" },
                    "scope": { "type": "string", "enum": ["global", "project", "folder"], "default": "global" },
                    "projectId": { "type": "string" },
                    "folderPath": { "type": "string" },
                    "stage": { "type": "string", "enum": ["build", "runtime", "both"], "default": "both" },
                    "reason": { "type": "string", "description": "Plain-language explanation shown to the user in the modal" }
                }
            }
        },
        {
            "name": "harpia_approval_wait",
            "description": "Wait for the human user to approve or deny a pending approval request ID in the Harpia Approval Modal.",
            "inputSchema": {
                "type": "object",
                "required": ["requestId"],
                "properties": {
                    "requestId": { "type": "string" },
                    "timeoutMs": { "type": "integer", "default": 60000 }
                }
            }
        },
        {
            "name": "harpia_rpc_call",
            "description": "Invoke any Harpia RPC method governed by the fail-closed Agent Control Policy Engine. If the method requires human approval, returns APPROVAL_REQUIRED with requestId (or waits automatically when waitForApproval=true).",
            "inputSchema": {
                "type": "object",
                "required": ["method"],
                "properties": {
                    "method": { "type": "string" },
                    "params": { "default": {} },
                    "approvalGrantId": { "type": "string" },
                    "waitForApproval": { "type": "boolean", "default": false },
                    "approvalTimeoutMs": { "type": "integer", "default": 60000 }
                }
            }
        }
    ])
}

/// Build the MCP `resources/list` catalog.
pub fn mcp_resource_definitions() -> Value {
    json!([
        {
            "uri": "harpia://ui/state",
            "name": "Live UI Snapshot",
            "description": "Current view, workbench tab, workspace selection, and panel state of Harpia UI",
            "mimeType": "application/json"
        },
        {
            "uri": "harpia://settings",
            "name": "Harpia Settings",
            "description": "Non-secret Harpia settings map",
            "mimeType": "application/json"
        },
        {
            "uri": "harpia://policy/tiers",
            "name": "Agent Control Policy Tiers",
            "description": "Fail-closed RPC policy classification table",
            "mimeType": "application/json"
        },
        {
            "uri": "harpia://workspaces",
            "name": "Harpia Workspaces",
            "description": "Active workspaces registered in Harpia",
            "mimeType": "application/json"
        }
    ])
}

/// Handle a single MCP JSON-RPC 2.0 message and return an optional response
/// (notifications return `None`).
pub async fn handle_mcp_message(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    agent_name: Option<&str>,
    msg: Value,
) -> Option<Value> {
    let id = msg.get("id").cloned();
    let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
    let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));

    // JSON-RPC notifications have no id and expect no reply.
    if id.is_none() && method.starts_with("notifications/") {
        return None;
    }
    let id = id.unwrap_or(Value::Null);

    match method {
        "initialize" => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {
                    "tools": { "listChanged": false },
                    "resources": { "subscribe": false, "listChanged": false }
                },
                "serverInfo": {
                    "name": "harpia-studio-mcp",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }
        })),
        "ping" => Some(json!({ "jsonrpc": "2.0", "id": id, "result": {} })),
        "tools/list" => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "tools": mcp_tool_definitions() }
        })),
        "resources/list" => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "resources": mcp_resource_definitions() }
        })),
        "resources/read" => {
            let uri = params.get("uri").and_then(Value::as_str).unwrap_or("");
            let (rpc_method, rpc_params) = match uri {
                "harpia://ui/state" => ("ui.state.get", Value::Null),
                "harpia://settings" => ("settings.get", json!({})),
                "harpia://policy/tiers" => ("control.policy.list", Value::Null),
                "harpia://workspaces" => ("workspace.list", Value::Null),
                _ => {
                    return Some(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": { "code": -32602, "message": format!("unknown resource URI '{uri}'") }
                    }));
                }
            };
            let resp = dispatch_agent_rpc(
                runtime,
                url,
                "agent-mcp",
                agent_name,
                rpc_method,
                rpc_params,
                None,
                Duration::from_secs(15),
            )
            .await;
            let text = serde_json::to_string_pretty(&resp.result.unwrap_or(Value::Null))
                .unwrap_or_else(|_| "null".to_owned());
            Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "contents": [{
                        "uri": uri,
                        "mimeType": "application/json",
                        "text": text
                    }]
                }
            }))
        }
        "tools/call" => {
            let tool_name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let (ok, payload) = execute_mcp_tool(runtime, url, agent_name, tool_name, args).await;
            let text = serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".to_owned());
            Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "content": [{ "type": "text", "text": text }],
                    "isError": !ok
                }
            }))
        }
        other => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("unknown MCP method '{other}'") }
        })),
    }
}

async fn execute_mcp_tool(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    agent_name: Option<&str>,
    tool_name: &str,
    args: Value,
) -> (bool, Value) {
    match tool_name {
        "harpia_control_catalog" => {
            let resp = dispatch_agent_rpc(
                runtime,
                url,
                "agent-mcp",
                agent_name,
                "control.policy.list",
                Value::Null,
                None,
                Duration::from_secs(15),
            )
            .await;
            if !resp.ok {
                return (false, json!({ "error": resp.error }));
            }
            let prefix = args.get("prefix").and_then(Value::as_str);
            if let (Some(pfx), Some(arr)) = (prefix, resp.result.as_ref().and_then(Value::as_array))
            {
                let filtered: Vec<Value> = arr
                    .iter()
                    .filter(|item| {
                        item.get("method")
                            .and_then(Value::as_str)
                            .is_some_and(|m| m.starts_with(pfx))
                    })
                    .cloned()
                    .collect();
                return (true, Value::Array(filtered));
            }
            (true, resp.result.unwrap_or(Value::Null))
        }
        "harpia_ui_state" => {
            let resp = dispatch_agent_rpc(
                runtime,
                url,
                "agent-mcp",
                agent_name,
                "ui.state.get",
                Value::Null,
                None,
                Duration::from_secs(15),
            )
            .await;
            if resp.ok {
                (true, resp.result.unwrap_or(Value::Null))
            } else {
                (false, json!({ "error": resp.error }))
            }
        }
        "harpia_ui_dispatch" => {
            let resp = dispatch_agent_rpc(
                runtime,
                url,
                "agent-mcp",
                agent_name,
                "ui.dispatch",
                args,
                None,
                Duration::from_secs(20),
            )
            .await;
            if resp.ok {
                (true, resp.result.unwrap_or(Value::Null))
            } else {
                (false, json!({ "error": resp.error }))
            }
        }
        "harpia_settings_get" => {
            let resp = dispatch_agent_rpc(
                runtime,
                url,
                "agent-mcp",
                agent_name,
                "settings.get",
                args,
                None,
                Duration::from_secs(15),
            )
            .await;
            if resp.ok {
                (true, resp.result.unwrap_or(Value::Null))
            } else {
                (false, json!({ "error": resp.error }))
            }
        }
        "harpia_settings_set" => {
            let grant = args
                .get("approvalGrantId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let params = json!({
                "key": args.get("key").cloned().unwrap_or(Value::Null),
                "value": args.get("value").cloned().unwrap_or(Value::Null),
            });
            let resp = dispatch_agent_rpc(
                runtime,
                url,
                "agent-mcp",
                agent_name,
                "settings.set",
                params,
                grant,
                Duration::from_secs(15),
            )
            .await;
            if resp.ok {
                (true, resp.result.unwrap_or(Value::Null))
            } else {
                (false, json!({ "error": resp.error }))
            }
        }
        "harpia_vault_status" => {
            let status = dispatch_agent_rpc(
                runtime,
                url,
                "agent-mcp",
                agent_name,
                "vault.status",
                Value::Null,
                None,
                Duration::from_secs(15),
            )
            .await;
            let secrets = dispatch_agent_rpc(
                runtime,
                url,
                "agent-mcp",
                agent_name,
                "vault.secret.list",
                json!({ "projectId": args.get("projectId").cloned().unwrap_or(Value::Null) }),
                None,
                Duration::from_secs(15),
            )
            .await;
            let cli_profiles = dispatch_agent_rpc(
                runtime,
                url,
                "agent-mcp",
                agent_name,
                "vault.cli.list",
                Value::Null,
                None,
                Duration::from_secs(15),
            )
            .await;
            let api_keys = dispatch_agent_rpc(
                runtime,
                url,
                "agent-mcp",
                agent_name,
                "vault.apikey.list",
                Value::Null,
                None,
                Duration::from_secs(15),
            )
            .await;
            (
                true,
                json!({
                    "status": status.result,
                    "secrets": secrets.result,
                    "cliProfiles": cli_profiles.result,
                    "apiKeys": api_keys.result,
                    "note": "Metadata only; plaintext secret values are structurally inaccessible to AI agents."
                }),
            )
        }
        "harpia_vault_request_secret" => {
            let resp = dispatch_agent_rpc(
                runtime,
                url,
                "agent-mcp",
                agent_name,
                "vault.secret.requestFromUser",
                args,
                None,
                Duration::from_secs(15),
            )
            .await;
            if resp.ok {
                (true, resp.result.unwrap_or(Value::Null))
            } else {
                (false, json!({ "error": resp.error }))
            }
        }
        "harpia_approval_wait" => {
            let timeout_ms = args
                .get("timeoutMs")
                .and_then(Value::as_u64)
                .unwrap_or(60_000)
                .min(120_000);
            let resp = dispatch_agent_rpc(
                runtime,
                url,
                "agent-mcp",
                agent_name,
                "control.approval.wait",
                args,
                None,
                Duration::from_millis(timeout_ms + 5_000),
            )
            .await;
            if resp.ok {
                (true, resp.result.unwrap_or(Value::Null))
            } else {
                (false, json!({ "error": resp.error }))
            }
        }
        "harpia_rpc_call" => {
            let method = match args.get("method").and_then(Value::as_str) {
                Some(m) => m,
                None => return (false, json!({ "error": "missing required field 'method'" })),
            };
            let rpc_params = args.get("params").cloned().unwrap_or_else(|| json!({}));
            let grant = args
                .get("approvalGrantId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let wait_for_approval = args
                .get("waitForApproval")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let approval_timeout_ms = args
                .get("approvalTimeoutMs")
                .and_then(Value::as_u64)
                .unwrap_or(60_000)
                .min(120_000);

            let resp = dispatch_agent_rpc(
                runtime,
                url,
                "agent-mcp",
                agent_name,
                method,
                rpc_params.clone(),
                grant,
                Duration::from_secs(20),
            )
            .await;

            if resp.ok {
                return (true, resp.result.unwrap_or(Value::Null));
            }

            if wait_for_approval
                && let Some(ref err) = resp.error
                && err.code == RpcErrorCode::ApprovalRequired
                && let Ok(pending) = serde_json::from_str::<Value>(&err.message)
                && let Some(req_id) = pending.get("id").and_then(Value::as_str)
            {
                let waited = dispatch_agent_rpc(
                    runtime,
                    url,
                    "agent-mcp",
                    agent_name,
                    "control.approval.wait",
                    json!({ "requestId": req_id, "timeoutMs": approval_timeout_ms }),
                    None,
                    Duration::from_millis(approval_timeout_ms + 5_000),
                )
                .await;
                if let Some(res) = waited.result
                    && res.get("status")
                        == Some(
                            &serde_json::to_value(ApprovalStatus::Approved).unwrap_or(Value::Null),
                        )
                    && let Some(minted_grant) = res.get("grantId").and_then(Value::as_str)
                {
                    let retried = dispatch_agent_rpc(
                        runtime,
                        url,
                        "agent-mcp",
                        agent_name,
                        method,
                        rpc_params,
                        Some(minted_grant.to_owned()),
                        Duration::from_secs(20),
                    )
                    .await;
                    return if retried.ok {
                        (true, retried.result.unwrap_or(Value::Null))
                    } else {
                        (false, json!({ "error": retried.error }))
                    };
                }
                return (
                    false,
                    json!({ "error": "approval was not granted", "approval": pending }),
                );
            }

            (false, json!({ "error": resp.error }))
        }
        other => (false, json!({ "error": format!("unknown tool '{other}'") })),
    }
}

/// Run the stdio MCP server loop until EOF on stdin.
pub async fn run_mcp_stdio_server(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    agent_name: Option<&str>,
) -> io::Result<()> {
    let stdin = io::stdin();
    let mut stdout = io::stdout().lock();
    for line_res in stdin.lock().lines() {
        let line = line_res?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let msg: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(err) => {
                let err_resp = json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32700, "message": format!("parse error: {err}") }
                });
                writeln!(stdout, "{err_resp}")?;
                stdout.flush()?;
                continue;
            }
        };
        if let Some(reply) = handle_mcp_message(runtime, url, agent_name, msg).await {
            writeln!(stdout, "{reply}")?;
            stdout.flush()?;
        }
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use harpia_protocol::AppChannel;

    fn test_runtime() -> HarpiaRuntime {
        let dir =
            std::env::temp_dir().join(format!("harpia-mcp-test-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        HarpiaRuntime::new(AppChannel::Dev, dir)
    }

    #[tokio::test]
    async fn mcp_server_initializes_lists_tools_and_enforces_security_policy() {
        let rt = test_runtime();

        // 1. Initialize
        let init = handle_mcp_message(
            &rt,
            None,
            Some("test-mcp-client"),
            json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }),
        )
        .await
        .expect("init reply");
        assert_eq!(init["result"]["serverInfo"]["name"], "harpia-studio-mcp");

        // 2. Tools list
        let tools = handle_mcp_message(
            &rt,
            None,
            Some("test-mcp-client"),
            json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
        )
        .await
        .expect("tools reply");
        assert!(tools["result"]["tools"].as_array().unwrap().len() >= 8);

        // 3. Hard-denied secret read via harpia_rpc_call fails closed.
        let secret_read = handle_mcp_message(
            &rt,
            None,
            Some("test-mcp-client"),
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "harpia_rpc_call",
                    "arguments": { "method": "vault.secret.getValue", "params": { "name": "OPENAI_API_KEY" } }
                }
            }),
        )
        .await
        .expect("secret read reply");
        assert_eq!(secret_read["result"]["isError"], json!(true));
        let txt = secret_read["result"]["content"][0]["text"]
            .as_str()
            .unwrap();
        assert!(txt.contains("POLICY_DENIED"));

        // 4. Sensitive setting triggers APPROVAL_REQUIRED without leaking 2FA code.
        let sensitive = handle_mcp_message(
            &rt,
            None,
            Some("test-mcp-client"),
            json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "harpia_settings_set",
                    "arguments": { "key": "vault.autoLock", "value": true }
                }
            }),
        )
        .await
        .expect("sensitive reply");
        assert_eq!(sensitive["result"]["isError"], json!(true));
        let txt = sensitive["result"]["content"][0]["text"].as_str().unwrap();
        assert!(txt.contains("APPROVAL_REQUIRED"));
        assert!(!txt.contains("challengeCode\":\""));
    }
}
