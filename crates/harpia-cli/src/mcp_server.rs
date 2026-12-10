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
/// 3. Local in-process `HarpiaRuntime` fallback (always under `AgentMcp` / `AgentCli` policy)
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
#[allow(clippy::too_many_lines)]
pub fn mcp_tool_definitions() -> Value {
    Value::Array(vec![
        // --- Control & Approvals ---
        json!({
            "name": "harpia_control_catalog",
            "description": "List all Harpia RPC methods and their fail-closed AgentPolicyTier (auto_allow, workspace_scoped, require_human_approval, require_strong_2fa, hard_deny).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "prefix": { "type": "string", "description": "Optional method prefix filter (e.g. 'ui.', 'settings.', 'vault.')" }
                }
            }
        }),
        json!({
            "name": "harpia_control_audit",
            "description": "List recent live CLI and MCP usage audit log entries (caller identity, method, policy tier, outcome, latency).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "limit": { "type": "integer", "default": 50 }
                }
            }
        }),
        json!({
            "name": "harpia_approval_list",
            "description": "List pending or recent human approval requests (challenge codes are always redacted for AI callers).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "pendingOnly": { "type": "boolean", "default": true }
                }
            }
        }),
        json!({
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
        }),
        // --- Live UI Control ---
        json!({
            "name": "harpia_ui_state",
            "description": "Read the live UI snapshot of the connected Harpia desktop/web window (active view, workbench tab, selected workspace, sidebar, settings tab, approval modal state).",
            "inputSchema": { "type": "object", "properties": {} }
        }),
        json!({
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
        }),
        // --- Settings & Profiles ---
        json!({
            "name": "harpia_settings_get",
            "description": "Read non-secret Harpia settings.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "keys": { "type": "array", "items": { "type": "string" } }
                }
            }
        }),
        json!({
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
        }),
        json!({
            "name": "harpia_profile_list",
            "description": "List isolated local Harpia profiles and identify the active profile.",
            "inputSchema": { "type": "object", "properties": {} }
        }),
        // --- Projects & Workspaces ---
        json!({
            "name": "harpia_project_list",
            "description": "List all registered Git repository and folder projects.",
            "inputSchema": { "type": "object", "properties": {} }
        }),
        json!({
            "name": "harpia_project_add",
            "description": "Register a local Git repository or folder project in Harpia.",
            "inputSchema": {
                "type": "object",
                "required": ["rootPath"],
                "properties": {
                    "rootPath": { "type": "string" },
                    "name": { "type": "string" },
                    "groupName": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "harpia_workspace_list",
            "description": "List active (or soft-deleted) workspaces registered in Harpia.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "deleted": { "type": "boolean", "default": false }
                }
            }
        }),
        json!({
            "name": "harpia_workspace_create",
            "description": "Create a new isolated Git worktree or folder workspace under a registered project.",
            "inputSchema": {
                "type": "object",
                "required": ["projectId", "name"],
                "properties": {
                    "projectId": { "type": "string" },
                    "name": { "type": "string" },
                    "branch": { "type": "string" },
                    "baseRef": { "type": "string" },
                    "sparsePaths": { "type": "array", "items": { "type": "string" } },
                    "allowHooks": { "type": "boolean", "default": false }
                }
            }
        }),
        json!({
            "name": "harpia_workspace_sleep",
            "description": "Put a workspace to sleep (terminating idle PTYs) or wake it back up.",
            "inputSchema": {
                "type": "object",
                "required": ["id", "sleeping"],
                "properties": {
                    "id": { "type": "string" },
                    "sleeping": { "type": "boolean" }
                }
            }
        }),
        json!({
            "name": "harpia_workspace_search",
            "description": "Run fast native Ripgrep text search inside a workspace.",
            "inputSchema": {
                "type": "object",
                "required": ["workspaceId", "query"],
                "properties": {
                    "workspaceId": { "type": "string" },
                    "query": { "type": "string" },
                    "regex": { "type": "boolean", "default": false },
                    "caseSensitive": { "type": "boolean", "default": false },
                    "maxResults": { "type": "integer", "default": 200 }
                }
            }
        }),
        // --- Files ---
        json!({
            "name": "harpia_file_list",
            "description": "List files and directories inside a workspace.",
            "inputSchema": {
                "type": "object",
                "required": ["workspaceId"],
                "properties": {
                    "workspaceId": { "type": "string" },
                    "relativePath": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "harpia_file_read",
            "description": "Read a workspace file with SHA-256 digest and language detection.",
            "inputSchema": {
                "type": "object",
                "required": ["workspaceId", "relativePath"],
                "properties": {
                    "workspaceId": { "type": "string" },
                    "relativePath": { "type": "string" },
                    "maxBytes": { "type": "integer" }
                }
            }
        }),
        json!({
            "name": "harpia_file_write",
            "description": "Write a workspace file atomically with optional SHA-256 CAS guard.",
            "inputSchema": {
                "type": "object",
                "required": ["workspaceId", "relativePath", "content"],
                "properties": {
                    "workspaceId": { "type": "string" },
                    "relativePath": { "type": "string" },
                    "content": { "type": "string" },
                    "expectedSha256": { "type": "string" }
                }
            }
        }),
        // --- Git & Worktrees ---
        json!({
            "name": "harpia_git_status",
            "description": "Inspect live Git status, changed files, and upstream tracking for a workspace.",
            "inputSchema": {
                "type": "object",
                "required": ["workspaceId"],
                "properties": {
                    "workspaceId": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "harpia_git_diff",
            "description": "Read unified Git diff for a workspace (uncommitted, staged, or branch).",
            "inputSchema": {
                "type": "object",
                "required": ["workspaceId"],
                "properties": {
                    "workspaceId": { "type": "string" },
                    "relativePath": { "type": "string" },
                    "mode": { "type": "string", "enum": ["uncommitted", "staged", "branch"], "default": "uncommitted" },
                    "baseRef": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "harpia_git_branches",
            "description": "List, create, checkout, rename, or delete Git branches in a workspace (branch deletion requires human approval).",
            "inputSchema": {
                "type": "object",
                "required": ["workspaceId", "action"],
                "properties": {
                    "workspaceId": { "type": "string" },
                    "action": { "type": "string", "enum": ["list", "create", "checkout", "rename", "delete"] },
                    "branch": { "type": "string" },
                    "oldName": { "type": "string" },
                    "newName": { "type": "string" },
                    "checkout": { "type": "boolean", "default": false },
                    "force": { "type": "boolean", "default": false },
                    "approvalGrantId": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "harpia_git_stage_commit",
            "description": "Stage/unstage files or commit staged changes in a workspace.",
            "inputSchema": {
                "type": "object",
                "required": ["workspaceId", "action"],
                "properties": {
                    "workspaceId": { "type": "string" },
                    "action": { "type": "string", "enum": ["stage", "unstage", "commit"] },
                    "paths": { "type": "array", "items": { "type": "string" } },
                    "message": { "type": "string" },
                    "amend": { "type": "boolean", "default": false }
                }
            }
        }),
        json!({
            "name": "harpia_git_sync",
            "description": "Fetch, pull, or push commits for a workspace (push requires explicit human approval).",
            "inputSchema": {
                "type": "object",
                "required": ["workspaceId", "action"],
                "properties": {
                    "workspaceId": { "type": "string" },
                    "action": { "type": "string", "enum": ["fetch", "pull", "push"] },
                    "remote": { "type": "string" },
                    "branch": { "type": "string" },
                    "rebase": { "type": "boolean", "default": false },
                    "setUpstream": { "type": "boolean", "default": false },
                    "approvalGrantId": { "type": "string" }
                }
            }
        }),
        // --- Terminals / PTY ---
        json!({
            "name": "harpia_terminal_list",
            "description": "List active PTY terminals and discovered listening local TCP dev ports.",
            "inputSchema": { "type": "object", "properties": {} }
        }),
        json!({
            "name": "harpia_terminal_create",
            "description": "Spawn a new native PTY terminal session in a workspace.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workspaceId": { "type": "string" },
                    "cwd": { "type": "string" },
                    "shell": { "type": "string" },
                    "title": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "harpia_terminal_write",
            "description": "Send input text or commands to an active PTY terminal.",
            "inputSchema": {
                "type": "object",
                "required": ["id", "data"],
                "properties": {
                    "id": { "type": "string" },
                    "data": { "type": "string" },
                    "expectedFgPgid": { "type": "integer" }
                }
            }
        }),
        json!({
            "name": "harpia_terminal_read",
            "description": "Read recent scrollback output from a PTY terminal.",
            "inputSchema": {
                "type": "object",
                "required": ["id"],
                "properties": {
                    "id": { "type": "string" },
                    "maxBytes": { "type": "integer", "default": 32768 },
                    "stripAnsi": { "type": "boolean", "default": true }
                }
            }
        }),
        json!({
            "name": "harpia_terminal_wait",
            "description": "Wait for a regex/text pattern or process exit on an active PTY terminal.",
            "inputSchema": {
                "type": "object",
                "required": ["id"],
                "properties": {
                    "id": { "type": "string" },
                    "pattern": { "type": "string" },
                    "waitForExit": { "type": "boolean", "default": false },
                    "timeoutMs": { "type": "integer", "default": 10000 }
                }
            }
        }),
        json!({
            "name": "harpia_terminal_kill",
            "description": "Stop and kill a PTY terminal session by ID.",
            "inputSchema": {
                "type": "object",
                "required": ["id"],
                "properties": {
                    "id": { "type": "string" }
                }
            }
        }),
        // --- Agents, Chat & Orchestration ---
        json!({
            "name": "harpia_agent_list",
            "description": "List built-in Harpia agent catalog, agents installed in PATH, and provider account metadata.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "provider": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "harpia_chat_sessions",
            "description": "Manage native Harpia chat sessions: list, create, messages, send, runTurn, cancelTurn, or activeRuns.",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["list", "create", "messages", "send", "runTurn", "cancelTurn", "activeRuns"] },
                    "workspaceId": { "type": "string" },
                    "sessionId": { "type": "string" },
                    "agentId": { "type": "string" },
                    "accountId": { "type": "string" },
                    "title": { "type": "string" },
                    "content": { "type": "string" },
                    "prompt": { "type": "string" },
                    "model": { "type": "string" },
                    "role": { "type": "string", "default": "user" },
                    "includeArchived": { "type": "boolean", "default": false }
                }
            }
        }),
        json!({
            "name": "harpia_orchestration",
            "description": "Inspect or drive multi-agent orchestration runs, DAG tasks, dispatches, peer mailbox, and decision gates.",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["runList", "runCreate", "taskList", "taskCreate", "taskDispatch", "mailList", "gateList", "coordinatorStep"] },
                    "runId": { "type": "string" },
                    "workspaceId": { "type": "string" },
                    "objective": { "type": "string" },
                    "concurrencyCap": { "type": "integer", "default": 3 },
                    "taskId": { "type": "string" },
                    "title": { "type": "string" },
                    "spec": { "type": "string" },
                    "deps": { "type": "array", "items": { "type": "string" } },
                    "assigneeHandle": { "type": "string" },
                    "toHandle": { "type": "string" }
                }
            }
        }),
        // --- Vault & Security (Metadata-only + Sealed Execution; ZERO plaintext) ---
        json!({
            "name": "harpia_vault_status",
            "description": "Inspect Secrets & Vault posture and metadata (secret names/scopes, CLI profiles, API key names). Structurally never returns plaintext secret values.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "harpia_vault_cli_run",
            "description": "Execute a sealed CLI Vault profile (aws, gh, gcloud, sentry, etc.) with policy, exfiltration checks, and output scrubbing. Never reveals raw credentials.",
            "inputSchema": {
                "type": "object",
                "required": ["profile", "args"],
                "properties": {
                    "profile": { "type": "string" },
                    "args": { "type": "array", "items": { "type": "string" } },
                    "cwd": { "type": "string" },
                    "approvalGrant": { "type": "string" }
                }
            }
        }),
        json!({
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
        }),
        // --- Memory, Automations, Browser, Diagnostics & Generic Escape Hatch ---
        json!({
            "name": "harpia_memory",
            "description": "Read, write, search, or lint AI Memory wiki pages.",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["read", "write", "search", "lint"] },
                    "slug": { "type": "string" },
                    "title": { "type": "string" },
                    "contentMd": { "type": "string" },
                    "query": { "type": "string" },
                    "projectId": { "type": "string" },
                    "limit": { "type": "integer", "default": 20 }
                }
            }
        }),
        json!({
            "name": "harpia_automations",
            "description": "List scheduled/event automations, inspect run history, evaluate a scheduler tick, or trigger an automation event.",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["list", "runs", "tick", "triggerEvent"] },
                    "automationId": { "type": "string" },
                    "eventKind": { "type": "string" },
                    "text": { "type": "string" },
                    "fromOwner": { "type": "boolean", "default": false }
                }
            }
        }),
        json!({
            "name": "harpia_browser",
            "description": "Manage isolated Chromium CDP browser sessions (detect binaries, list, create, navigate, close).",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["binaries", "list", "create", "navigate", "close"] },
                    "workspaceId": { "type": "string" },
                    "sessionId": { "type": "string" },
                    "url": { "type": "string" },
                    "initialUrl": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "harpia_collab_list_topics",
            "description": "List Harpia Hub Team collaboration topics (with pending decision counts, participants, and unread previews). Automatically routes over the active PQ-encrypted Team Hub when connected.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workspaceId": { "type": "string" },
                    "includeArchived": { "type": "boolean", "default": false }
                }
            }
        }),
        json!({
            "name": "harpia_collab_get_feedback",
            "description": "Read a complete AI-ready design feedback bundle for a Team collaboration topic: latest decision verdict (approve vs revise), chosen direction, reviewer comment, every spatial area/pin annotation (variant, viewport, normalized box coordinates, DOM selector/text, comment, status), and a formatted Markdown brief.",
            "inputSchema": {
                "type": "object",
                "required": ["topicId"],
                "properties": {
                    "topicId": { "type": "string", "description": "Collab topic ID" },
                    "messageId": { "type": "string", "description": "Optional specific message/artifact ID" },
                    "includeResolved": { "type": "boolean", "default": true }
                }
            }
        }),
        json!({
            "name": "harpia_collab_send_artifact",
            "description": "Share an interactive HTML prototype (e.g. from /ui-show or /ui-explore) or Markdown artifact to a Team collaboration topic and optionally request a teammate decision with clickable options.",
            "inputSchema": {
                "type": "object",
                "required": ["topicId"],
                "properties": {
                    "topicId": { "type": "string" },
                    "body": { "type": "string", "default": "" },
                    "artifactTitle": { "type": "string", "description": "Display title for the shared HTML/Markdown artifact" },
                    "artifactFilePath": { "type": "string", "description": "Optional path to a local .html/.htm/.md file (<= 2 MB) to attach inline" },
                    "artifactHtml": { "type": "string", "description": "Optional inline HTML content if not reading from artifactFilePath" },
                    "question": { "type": "string", "description": "Optional decision question (e.g. 'Which direction should we build?')" },
                    "options": {
                        "type": "array",
                        "description": "Optional clickable decision options (e.g. [{ label: 'Direction 1', variantIndex: 1 }, ...])",
                        "items": {
                            "type": "object",
                            "required": ["label"],
                            "properties": {
                                "id": { "type": "string" },
                                "label": { "type": "string" },
                                "description": { "type": "string" },
                                "variantIndex": { "type": "integer" }
                            }
                        }
                    },
                    "assignedMemberIds": { "type": "array", "items": { "type": "string" } },
                    "linkedSessionId": { "type": "string" },
                    "autoResumeAgent": { "type": "boolean", "default": true }
                }
            }
        }),
        json!({
            "name": "harpia_collab_resolve_annotation",
            "description": "Mark a teammate's spatial area/pin annotation as resolved (or reopen it) after addressing their design feedback.",
            "inputSchema": {
                "type": "object",
                "required": ["annotationId"],
                "properties": {
                    "annotationId": { "type": "string" },
                    "status": { "type": "string", "enum": ["resolved", "open"], "default": "resolved" },
                    "resolvedByName": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "harpia_collab_wait_decision",
            "description": "Check or poll until a teammate submits their decision and spatial feedback on a pending decision ID, returning the decision record and spatial feedback bundle.",
            "inputSchema": {
                "type": "object",
                "required": ["decisionId"],
                "properties": {
                    "decisionId": { "type": "string" },
                    "timeoutMs": { "type": "integer", "default": 30000, "description": "Max wait duration in ms (capped at 120000)" }
                }
            }
        }),
        // --- Native Design & Database Diagrams Studio ---
        json!({
            "name": "harpia_studio_playbook",
            "description": "Load a native Harpia Studio playbook (ui-show, ui-explore, ui-design, ui-motion, ui-review, ui-qa, or db-diagram) with workflow steps, anti-slop rules, and checklists, or omit 'id' to list all native playbooks.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string", "enum": ["ui-show", "ui-explore", "ui-design", "ui-motion", "ui-review", "ui-qa", "db-diagram"] }
                }
            }
        }),
        json!({
            "name": "harpia_studio_ui_inspect",
            "description": "ALWAYS run first before UI Show/Design/Explore: extracts exact light/dark theme tokens, radii, spacing, typography, transitive child components, styles, labels, state branches, region IDs, and node_modules icon packs directly from source code.",
            "inputSchema": {
                "type": "object",
                "required": ["entryFile"],
                "properties": {
                    "workspaceId": { "type": "string" },
                    "repoPath": { "type": "string" },
                    "entryFile": { "type": "string", "description": "Repo-relative or absolute path to the real screen or component file" },
                    "extraFiles": { "type": "array", "items": { "type": "string" }, "description": "Optional chrome files such as FloatingTabBar or DashboardHeader" },
                    "maxDepth": { "type": "integer", "default": 3 }
                }
            }
        }),
        json!({
            "name": "harpia_studio_ui_render_source",
            "description": "Compile real React or React Native / Expo source components directly into a 1:1 self-contained offline HTML preview (with real TTF/Lucide icons from node_modules). Supports virtual in-memory `fileOverrides` and multi-variant `variants` so untouched components (header, tab bar, theme, sibling cards) compile verbatim from the unmodified repo with zero drift.",
            "inputSchema": {
                "type": "object",
                "required": ["title"],
                "properties": {
                    "title": { "type": "string" },
                    "workspaceId": { "type": "string" },
                    "repoPath": { "type": "string" },
                    "entryFile": { "type": "string" },
                    "exportName": { "type": "string" },
                    "harnessCode": { "type": "string", "description": "Optional React/RN TSX harness importing real repo components and wiring fixture states/theme" },
                    "moduleMocks": { "type": "object", "additionalProperties": { "type": "string" }, "description": "Map of API/data-hook module paths to tiny mock TS/JS code" },
                    "fileOverrides": { "type": "object", "additionalProperties": { "type": "string" }, "description": "In-memory virtual file replacements for single preview" },
                    "variants": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "required": ["name"],
                            "properties": {
                                "name": { "type": "string" },
                                "description": { "type": "string" },
                                "fileOverrides": { "type": "object", "additionalProperties": { "type": "string" } },
                                "harnessCode": { "type": "string" }
                            }
                        }
                    },
                    "includeBaseline": { "type": "boolean", "default": true },
                    "viewport": { "type": "string", "enum": ["mobile", "tablet", "desktop"] },
                    "themeMode": { "type": "string", "enum": ["both", "light", "dark"], "default": "both" },
                    "extraIcons": { "type": "array", "items": { "type": "string" } },
                    "cssFiles": { "type": "array", "items": { "type": "string" }, "description": "Optional repo-relative CSS/Tailwind stylesheets to inline" },
                    "extraCss": { "type": "string", "description": "Optional raw CSS appended to the rendered artifact" },
                    "autoStubNative": { "type": "boolean", "default": true },
                    "usePreset": { "type": "boolean", "default": true, "description": "Auto-load .harpia/ui-studio.json if present in repo" },
                    "outPath": { "type": "string" },
                    "shareTopicId": { "type": "string" },
                    "askDecision": { "type": "boolean", "default": false },
                    "decisionQuestion": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "harpia_studio_ui_capture_script",
            "description": "Return a zero-dependency browser snippet to snapshot any running web app (Angular, Vue, Svelte, React) with inlined computed styles, inline SVGs, and automatic <!-- @harpia-region:ID --> markers ready for region-locked UI Explore.",
            "inputSchema": { "type": "object", "properties": {} }
        }),
        json!({
            "name": "harpia_studio_ui_capture_url",
            "description": "Capture a live running local/web URL (e.g. Angular http://localhost:4200/...) via headless Chromium into a self-contained HTML snapshot with computed styles and automatic <!-- @harpia-region:ID --> markers, ready for ui-show or region-locked ui-explore.",
            "inputSchema": {
                "type": "object",
                "required": ["url"],
                "properties": {
                    "url": { "type": "string" },
                    "title": { "type": "string" },
                    "waitSelector": { "type": "string" },
                    "waitMs": { "type": "integer", "default": 500 },
                    "viewportWidth": { "type": "integer", "default": 1440 },
                    "viewportHeight": { "type": "integer", "default": 900 },
                    "outPath": { "type": "string" },
                    "shareTopicId": { "type": "string" },
                    "askDecision": { "type": "boolean", "default": false },
                    "decisionQuestion": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "harpia_studio_ui_verify_explore",
            "description": "Verify a compiled UI Show or UI Explore HTML artifact in headless Chromium before sharing: asserts 0 JS/console errors, 100% resolved SVG icons, and 0 bounding-box layout leaks on untouched locked regions across Baseline (0) and Variants (1..N).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "html": { "type": "string" },
                    "htmlPath": { "type": "string" },
                    "maxDriftPx": { "type": "integer", "default": 2 }
                }
            }
        }),
        json!({
            "name": "harpia_studio_ui_lint",
            "description": "Run Harpia's pure-Rust deterministic UI slop, motion, and craft linter across workspace files or uncommitted Git changes.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workspaceId": { "type": "string" },
                    "path": { "type": "string" },
                    "files": { "type": "array", "items": { "type": "string" } },
                    "gitDiff": { "type": "boolean", "default": false },
                    "radiusScale": { "type": "array", "items": { "type": "integer" } },
                    "failOn": { "type": "string", "enum": ["error", "warning", "info"] }
                }
            }
        }),
        json!({
            "name": "harpia_studio_ui_build_show",
            "description": "Compile a zero-emulator interactive HTML preview of current UI from a template + JSON fixtures with inline vector SVG icons, optionally sharing it directly to a Harpia Collab topic for spatial review.",
            "inputSchema": {
                "type": "object",
                "required": ["title", "templateHtml"],
                "properties": {
                    "title": { "type": "string" },
                    "templateHtml": { "type": "string" },
                    "dataJson": { "description": "JSON string or JSON object containing fixture data for /*__UI_SHOW_DATA__*/" },
                    "repoPath": { "type": "string" },
                    "outPath": { "type": "string" },
                    "shareTopicId": { "type": "string" },
                    "askDecision": { "type": "boolean", "default": false },
                    "decisionQuestion": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "harpia_studio_ui_build_explore",
            "description": "Compile 1 to 8 surgical region-locked or divergent HTML UI variants into one interactive Harpia Explore artifact (keyboard 0 Baseline, 1-N variants, D Diff Highlight, R replay, Spatial Review bridge). Pass `baseHtml` + `allowedRegions` + per-variant `regionPatches` to guarantee byte-for-byte preservation of untouched areas.",
            "inputSchema": {
                "type": "object",
                "required": ["title", "variants"],
                "properties": {
                    "title": { "type": "string" },
                    "baseHtml": { "type": "string", "description": "Verified current-UI baseline HTML with <!-- @harpia-region:ID -->...<!-- @/harpia-region:ID --> markers" },
                    "allowedRegions": { "type": "array", "items": { "type": "string" }, "description": "Region IDs permitted to change; any edit outside them fails closed" },
                    "includeBaseline": { "type": "boolean", "default": true },
                    "repoPath": { "type": "string" },
                    "variants": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "required": ["name"],
                            "properties": {
                                "name": { "type": "string" },
                                "description": { "type": "string" },
                                "html": { "type": "string" },
                                "regionPatches": { "type": "object", "additionalProperties": { "type": "string" } },
                                "scopedCss": { "type": "string" },
                                "changedRegions": { "type": "array", "items": { "type": "string" } }
                            }
                        }
                    },
                    "defaultVariant": { "type": "integer", "default": 1 },
                    "outPath": { "type": "string" },
                    "shareTopicId": { "type": "string" },
                    "askDecision": { "type": "boolean", "default": false },
                    "decisionQuestion": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "harpia_studio_ui_break_fixtures",
            "description": "Return realistic adversarial worst-case Break-UI QA payloads (long international names, stacked diacritics, German compounds, ZWJ emoji, RTL, numeric/aspect-ratio edges) for resilience testing.",
            "inputSchema": { "type": "object", "properties": {} }
        }),
        json!({
            "name": "harpia_studio_db_introspect",
            "description": "Auto-introspect SQL DDL, TypeORM entities, Prisma schema, or Drizzle tables from a workspace path or any Git ref without requiring a live database connection.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workspaceId": { "type": "string" },
                    "path": { "type": "string" },
                    "gitRef": { "type": "string", "description": "Optional Git ref (e.g. 'main' or 'HEAD') to inspect historical schema" },
                    "format": { "type": "string", "enum": ["auto", "sql", "prisma", "typeorm", "drizzle", "json"], "default": "auto" }
                }
            }
        }),
        json!({
            "name": "harpia_studio_db_diagram",
            "description": "Generate an interactive zoomable HTML Database ERD (new schema) or Before/After Schema Diff Diagram (with migration risk flags, SQL DDL preview, and table/column spatial review bridge), optionally sharing directly to a Harpia Collab topic.",
            "inputSchema": {
                "type": "object",
                "required": ["title"],
                "properties": {
                    "title": { "type": "string" },
                    "description": { "type": "string" },
                    "schema": { "type": "object", "description": "DbSchemaSpec for a brand-new database diagram" },
                    "beforeSchema": { "type": "object", "description": "Before DbSchemaSpec for Before/After diff mode" },
                    "afterSchema": { "type": "object", "description": "After DbSchemaSpec for Before/After diff mode" },
                    "workspaceId": { "type": "string" },
                    "path": { "type": "string", "description": "Auto-introspect repo directory when schema/afterSchema are omitted" },
                    "beforeGitRef": { "type": "string", "description": "Auto-introspect Before schema from Git ref (e.g. main or HEAD)" },
                    "outPath": { "type": "string" },
                    "shareTopicId": { "type": "string" },
                    "askDecision": { "type": "boolean", "default": false },
                    "decisionQuestion": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "harpia_diagnostics",
            "description": "Inspect Harpia runtime health, environment doctor checks, local telemetry logs/snapshot, usage stats, and OS footprint.",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["doctor", "info", "stats", "telemetryQuery", "telemetrySnapshot", "spans", "footprint"] },
                    "search": { "type": "string" },
                    "level": { "type": "string" },
                    "domain": { "type": "string" },
                    "limit": { "type": "integer", "default": 50 }
                }
            }
        }),
        json!({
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
        }),
    ])
}
/// Build the MCP `resources/list` catalog.
pub fn mcp_resource_definitions() -> Value {
    json!([
        {
            "uri": "harpia://system/info",
            "name": "System & Runtime Info",
            "description": "Harpia Studio version, channel isolation identity, instance dir, and subsystem health",
            "mimeType": "application/json"
        },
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
            "uri": "harpia://projects",
            "name": "Registered Projects",
            "description": "All Git repository and folder projects registered in Harpia",
            "mimeType": "application/json"
        },
        {
            "uri": "harpia://workspaces",
            "name": "Harpia Workspaces",
            "description": "Active workspaces registered in Harpia",
            "mimeType": "application/json"
        },
        {
            "uri": "harpia://terminals",
            "name": "Active PTY Terminals",
            "description": "Live native PTY terminal sessions managed by Harpia",
            "mimeType": "application/json"
        },
        {
            "uri": "harpia://agents",
            "name": "Installed AI Agents",
            "description": "AI coding agents detected on PATH by Harpia",
            "mimeType": "application/json"
        },
        {
            "uri": "harpia://vault/status",
            "name": "Security Vault Posture",
            "description": "Metadata-only Vault encryption and sandbox posture (zero plaintext)",
            "mimeType": "application/json"
        },
        {
            "uri": "harpia://diagnostics/doctor",
            "name": "Environment Doctor Report",
            "description": "Local environment health, storage, and subsystem diagnostics",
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
                "harpia://system/info" => ("system.info", Value::Null),
                "harpia://ui/state" => ("ui.state.get", Value::Null),
                "harpia://settings" => ("settings.get", json!({})),
                "harpia://policy/tiers" => ("control.policy.list", Value::Null),
                "harpia://projects" => ("project.list", Value::Null),
                "harpia://workspaces" => ("workspace.list", Value::Null),
                "harpia://terminals" => ("terminal.list", Value::Null),
                "harpia://agents" => ("agent.installed", Value::Null),
                "harpia://vault/status" => ("vault.status", Value::Null),
                "harpia://diagnostics/doctor" => ("diagnostics.doctor", Value::Null),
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

async fn forward_mcp_rpc(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    agent_name: Option<&str>,
    method: &str,
    params: Value,
    grant: Option<String>,
    timeout: Duration,
) -> (bool, Value) {
    let resp = dispatch_agent_rpc(
        runtime,
        url,
        "agent-mcp",
        agent_name,
        method,
        params,
        grant,
        timeout,
    )
    .await;
    if resp.ok {
        (true, resp.result.unwrap_or(Value::Null))
    } else {
        (false, json!({ "error": resp.error }))
    }
}

fn extract_grant(args: &Value) -> Option<String> {
    args.get("approvalGrantId")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
}

#[allow(clippy::too_many_lines)]
async fn execute_mcp_tool(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    agent_name: Option<&str>,
    tool_name: &str,
    args: Value,
) -> (bool, Value) {
    let default_timeout = Duration::from_secs(15);
    match tool_name {
        "harpia_control_catalog" => {
            let (ok, res) = forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "control.policy.list",
                Value::Null,
                None,
                default_timeout,
            )
            .await;
            if !ok {
                return (false, res);
            }
            let prefix = args.get("prefix").and_then(Value::as_str);
            if let (Some(pfx), Some(arr)) = (prefix, res.as_array()) {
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
            (true, res)
        }
        "harpia_control_audit" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "control.audit.list",
                json!({ "limit": args.get("limit").and_then(Value::as_u64).unwrap_or(50) }),
                None,
                default_timeout,
            )
            .await
        }
        "harpia_approval_list" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "control.approval.list",
                json!({
                    "pendingOnly": args.get("pendingOnly").and_then(Value::as_bool).unwrap_or(true)
                }),
                None,
                default_timeout,
            )
            .await
        }
        "harpia_approval_wait" => {
            let timeout_ms = args
                .get("timeoutMs")
                .and_then(Value::as_u64)
                .unwrap_or(60_000)
                .min(120_000);
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "control.approval.wait",
                args,
                None,
                Duration::from_millis(timeout_ms + 5_000),
            )
            .await
        }
        "harpia_ui_state" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "ui.state.get",
                Value::Null,
                None,
                default_timeout,
            )
            .await
        }
        "harpia_ui_dispatch" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "ui.dispatch",
                args,
                None,
                Duration::from_secs(20),
            )
            .await
        }
        "harpia_settings_get" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "settings.get",
                args,
                None,
                default_timeout,
            )
            .await
        }
        "harpia_settings_set" => {
            let grant = extract_grant(&args);
            let params = json!({
                "key": args.get("key").cloned().unwrap_or(Value::Null),
                "value": args.get("value").cloned().unwrap_or(Value::Null),
            });
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "settings.set",
                params,
                grant,
                default_timeout,
            )
            .await
        }
        "harpia_profile_list" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "profile.list",
                Value::Null,
                None,
                default_timeout,
            )
            .await
        }
        "harpia_project_list" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "project.list",
                Value::Null,
                None,
                default_timeout,
            )
            .await
        }
        "harpia_project_add" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "project.add",
                json!({
                    "rootPath": args.get("rootPath").cloned().unwrap_or(Value::Null),
                    "name": args.get("name").cloned().unwrap_or(Value::Null),
                    "icon": null,
                    "groupName": args.get("groupName").cloned().unwrap_or(Value::Null)
                }),
                None,
                default_timeout,
            )
            .await
        }
        "harpia_workspace_list" => {
            let deleted = args
                .get("deleted")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let method = if deleted {
                "workspace.listDeleted"
            } else {
                "workspace.list"
            };
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                method,
                Value::Null,
                None,
                default_timeout,
            )
            .await
        }
        "harpia_workspace_create" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "workspace.create",
                json!({
                    "projectId": args.get("projectId").cloned().unwrap_or(Value::Null),
                    "name": args.get("name").cloned().unwrap_or(Value::Null),
                    "branch": args.get("branch").cloned().unwrap_or(Value::Null),
                    "baseRef": args.get("baseRef").cloned().unwrap_or(Value::Null),
                    "parentWorkspaceId": null,
                    "emoji": null,
                    "sparsePaths": args.get("sparsePaths").cloned().unwrap_or(Value::Null),
                    "allowHooks": args.get("allowHooks").and_then(Value::as_bool).unwrap_or(false)
                }),
                None,
                Duration::from_secs(60),
            )
            .await
        }
        "harpia_workspace_sleep" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "workspace.sleep",
                json!({
                    "id": args.get("id").cloned().unwrap_or(Value::Null),
                    "sleeping": args.get("sleeping").and_then(Value::as_bool).unwrap_or(true)
                }),
                None,
                default_timeout,
            )
            .await
        }
        "harpia_workspace_search" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "workspace.search",
                json!({
                    "workspaceId": args.get("workspaceId").cloned().unwrap_or(Value::Null),
                    "query": args.get("query").cloned().unwrap_or(Value::Null),
                    "regex": args.get("regex").and_then(Value::as_bool).unwrap_or(false),
                    "caseSensitive": args.get("caseSensitive").and_then(Value::as_bool).unwrap_or(false),
                    "maxResults": args.get("maxResults").and_then(Value::as_u64).unwrap_or(200),
                    "timeoutMs": 5000
                }),
                None,
                Duration::from_secs(30),
            )
            .await
        }
        "harpia_file_list" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "file.listDir",
                json!({
                    "workspaceId": args.get("workspaceId").cloned().unwrap_or(Value::Null),
                    "relativePath": args.get("relativePath").cloned().unwrap_or(Value::Null)
                }),
                None,
                default_timeout,
            )
            .await
        }
        "harpia_file_read" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "file.read",
                json!({
                    "workspaceId": args.get("workspaceId").cloned().unwrap_or(Value::Null),
                    "relativePath": args.get("relativePath").cloned().unwrap_or(Value::Null),
                    "maxBytes": args.get("maxBytes").cloned().unwrap_or(Value::Null)
                }),
                None,
                default_timeout,
            )
            .await
        }
        "harpia_file_write" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "file.write",
                json!({
                    "workspaceId": args.get("workspaceId").cloned().unwrap_or(Value::Null),
                    "relativePath": args.get("relativePath").cloned().unwrap_or(Value::Null),
                    "content": args.get("content").cloned().unwrap_or(Value::Null),
                    "expectedSha256": args.get("expectedSha256").cloned().unwrap_or(Value::Null)
                }),
                None,
                default_timeout,
            )
            .await
        }
        "harpia_git_status" => {
            let ws_id = args.get("workspaceId").cloned().unwrap_or(Value::Null);
            let status = dispatch_agent_rpc(
                runtime,
                url,
                "agent-mcp",
                agent_name,
                "workspace.gitStatus",
                json!({ "id": ws_id.clone() }),
                None,
                default_timeout,
            )
            .await;
            if !status.ok {
                return (false, json!({ "error": status.error }));
            }
            let changed = dispatch_agent_rpc(
                runtime,
                url,
                "agent-mcp",
                agent_name,
                "git.changedFiles",
                json!({ "id": ws_id.clone(), "force": null }),
                None,
                default_timeout,
            )
            .await;
            let upstream = dispatch_agent_rpc(
                runtime,
                url,
                "agent-mcp",
                agent_name,
                "git.upstreamStatus",
                json!({ "workspaceId": ws_id }),
                None,
                default_timeout,
            )
            .await;
            (
                true,
                json!({
                    "status": status.result,
                    "changedFiles": changed.result,
                    "upstream": upstream.result
                }),
            )
        }
        "harpia_git_diff" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "git.diff",
                json!({
                    "workspaceId": args.get("workspaceId").cloned().unwrap_or(Value::Null),
                    "relativePath": args.get("relativePath").cloned().unwrap_or(Value::Null),
                    "mode": args.get("mode").and_then(Value::as_str).unwrap_or("uncommitted"),
                    "baseRef": args.get("baseRef").cloned().unwrap_or(Value::Null)
                }),
                None,
                default_timeout,
            )
            .await
        }
        "harpia_git_branches" => {
            let grant = extract_grant(&args);
            let action = args.get("action").and_then(Value::as_str).unwrap_or("list");
            let ws_id = args.get("workspaceId").cloned().unwrap_or(Value::Null);
            let (method, params) = match action {
                "list" => ("git.branch.list", json!({ "workspaceId": ws_id })),
                "create" => (
                    "git.branch.create",
                    json!({
                        "workspaceId": ws_id,
                        "branch": args.get("branch").cloned().unwrap_or(Value::Null),
                        "checkout": args.get("checkout").and_then(Value::as_bool).unwrap_or(false)
                    }),
                ),
                "checkout" => (
                    "git.branch.checkout",
                    json!({
                        "workspaceId": ws_id,
                        "branch": args.get("branch").cloned().unwrap_or(Value::Null)
                    }),
                ),
                "rename" => (
                    "git.branchRename",
                    json!({
                        "workspaceId": ws_id,
                        "oldName": args.get("oldName").cloned().unwrap_or(Value::Null),
                        "newName": args.get("newName").cloned().unwrap_or(Value::Null)
                    }),
                ),
                "delete" => (
                    "git.branch.delete",
                    json!({
                        "workspaceId": ws_id,
                        "branch": args.get("branch").cloned().unwrap_or(Value::Null),
                        "force": args.get("force").and_then(Value::as_bool).unwrap_or(false)
                    }),
                ),
                other => {
                    return (
                        false,
                        json!({ "error": format!("unknown branch action '{other}'") }),
                    );
                }
            };
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                method,
                params,
                grant,
                default_timeout,
            )
            .await
        }
        "harpia_git_stage_commit" => {
            let action = args.get("action").and_then(Value::as_str).unwrap_or("");
            let ws_id = args.get("workspaceId").cloned().unwrap_or(Value::Null);
            match action {
                "stage" | "unstage" => {
                    forward_mcp_rpc(
                        runtime,
                        url,
                        agent_name,
                        "git.stage",
                        json!({
                            "workspaceId": ws_id,
                            "paths": args.get("paths").cloned().unwrap_or_else(|| json!([])),
                            "unstage": action == "unstage"
                        }),
                        None,
                        default_timeout,
                    )
                    .await
                }
                "commit" => {
                    forward_mcp_rpc(
                        runtime,
                        url,
                        agent_name,
                        "git.commit",
                        json!({
                            "workspaceId": ws_id,
                            "message": args.get("message").cloned().unwrap_or(Value::Null),
                            "amend": args.get("amend").and_then(Value::as_bool).unwrap_or(false)
                        }),
                        None,
                        default_timeout,
                    )
                    .await
                }
                other => (
                    false,
                    json!({ "error": format!("unknown stage/commit action '{other}'") }),
                ),
            }
        }
        "harpia_git_sync" => {
            let grant = extract_grant(&args);
            let action = args.get("action").and_then(Value::as_str).unwrap_or("");
            let ws_id = args.get("workspaceId").cloned().unwrap_or(Value::Null);
            let (method, params) = match action {
                "fetch" => (
                    "git.fetch",
                    json!({
                        "workspaceId": ws_id,
                        "remote": args.get("remote").cloned().unwrap_or(Value::Null)
                    }),
                ),
                "pull" => (
                    "git.pull",
                    json!({
                        "workspaceId": ws_id,
                        "rebase": args.get("rebase").and_then(Value::as_bool).unwrap_or(false)
                    }),
                ),
                "push" => (
                    "git.push",
                    json!({
                        "workspaceId": ws_id,
                        "remote": args.get("remote").cloned().unwrap_or(Value::Null),
                        "branch": args.get("branch").cloned().unwrap_or(Value::Null),
                        "setUpstream": args.get("setUpstream").and_then(Value::as_bool).unwrap_or(false)
                    }),
                ),
                other => {
                    return (
                        false,
                        json!({ "error": format!("unknown git sync action '{other}'") }),
                    );
                }
            };
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                method,
                params,
                grant,
                Duration::from_secs(60),
            )
            .await
        }
        "harpia_terminal_list" => {
            let terminals = dispatch_agent_rpc(
                runtime,
                url,
                "agent-mcp",
                agent_name,
                "terminal.list",
                Value::Null,
                None,
                default_timeout,
            )
            .await;
            let ports = dispatch_agent_rpc(
                runtime,
                url,
                "agent-mcp",
                agent_name,
                "terminal.ports",
                Value::Null,
                None,
                default_timeout,
            )
            .await;
            (
                true,
                json!({
                    "terminals": terminals.result,
                    "ports": ports.result
                }),
            )
        }
        "harpia_terminal_create" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "terminal.create",
                args,
                None,
                default_timeout,
            )
            .await
        }
        "harpia_terminal_write" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "terminal.write",
                args,
                None,
                default_timeout,
            )
            .await
        }
        "harpia_terminal_read" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "terminal.read",
                json!({
                    "id": args.get("id").cloned().unwrap_or(Value::Null),
                    "maxBytes": args.get("maxBytes").and_then(Value::as_u64).unwrap_or(32768),
                    "stripAnsi": args.get("stripAnsi").and_then(Value::as_bool).unwrap_or(true)
                }),
                None,
                default_timeout,
            )
            .await
        }
        "harpia_terminal_wait" => {
            let timeout_ms = args
                .get("timeoutMs")
                .and_then(Value::as_u64)
                .unwrap_or(10_000)
                .min(60_000);
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "terminal.wait",
                args,
                None,
                Duration::from_millis(timeout_ms + 5_000),
            )
            .await
        }
        "harpia_terminal_kill" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "terminal.kill",
                args,
                None,
                default_timeout,
            )
            .await
        }
        "harpia_agent_list" => {
            let catalog = dispatch_agent_rpc(
                runtime,
                url,
                "agent-mcp",
                agent_name,
                "agent.catalog",
                Value::Null,
                None,
                default_timeout,
            )
            .await;
            let installed = dispatch_agent_rpc(
                runtime,
                url,
                "agent-mcp",
                agent_name,
                "agent.installed",
                Value::Null,
                None,
                default_timeout,
            )
            .await;
            let accounts = dispatch_agent_rpc(
                runtime,
                url,
                "agent-mcp",
                agent_name,
                "account.list",
                json!({ "provider": args.get("provider").cloned().unwrap_or(Value::Null) }),
                None,
                default_timeout,
            )
            .await;
            (
                true,
                json!({
                    "catalog": catalog.result,
                    "installed": installed.result,
                    "accounts": accounts.result
                }),
            )
        }
        "harpia_chat_sessions" => {
            let action = args.get("action").and_then(Value::as_str).unwrap_or("list");
            let (method, params) = match action {
                "list" => (
                    "chat.list",
                    json!({
                        "workspaceId": args.get("workspaceId").cloned().unwrap_or(Value::Null),
                        "includeArchived": args.get("includeArchived").and_then(Value::as_bool).unwrap_or(false)
                    }),
                ),
                "create" => (
                    "chat.create",
                    json!({
                        "workspaceId": args.get("workspaceId").cloned().unwrap_or(Value::Null),
                        "agentId": args.get("agentId").cloned().unwrap_or(Value::Null),
                        "accountId": args.get("accountId").cloned().unwrap_or(Value::Null),
                        "title": args.get("title").cloned().unwrap_or(Value::Null)
                    }),
                ),
                "messages" => (
                    "chat.messages",
                    json!({ "sessionId": args.get("sessionId").cloned().unwrap_or(Value::Null) }),
                ),
                "send" => (
                    "chat.send",
                    json!({
                        "sessionId": args.get("sessionId").cloned().unwrap_or(Value::Null),
                        "role": args.get("role").and_then(Value::as_str).unwrap_or("user"),
                        "content": args.get("content").cloned().unwrap_or(Value::Null),
                        "toolName": null,
                        "createCheckpoint": false
                    }),
                ),
                "runTurn" => (
                    "chat.runTurn",
                    json!({
                        "sessionId": args.get("sessionId").cloned().unwrap_or(Value::Null),
                        "workspaceId": args.get("workspaceId").cloned().unwrap_or(Value::Null),
                        "agentId": args.get("agentId").cloned().unwrap_or(Value::Null),
                        "prompt": args.get("prompt").cloned().unwrap_or(Value::Null),
                        "model": args.get("model").cloned().unwrap_or(Value::Null)
                    }),
                ),
                "cancelTurn" => (
                    "chat.cancelTurn",
                    json!({ "sessionId": args.get("sessionId").cloned().unwrap_or(Value::Null) }),
                ),
                "activeRuns" => ("chat.activeRuns", Value::Null),
                other => {
                    return (
                        false,
                        json!({ "error": format!("unknown chat action '{other}'") }),
                    );
                }
            };
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                method,
                params,
                None,
                Duration::from_secs(30),
            )
            .await
        }
        "harpia_orchestration" => {
            let action = args
                .get("action")
                .and_then(Value::as_str)
                .unwrap_or("runList");
            let (method, params) = match action {
                "runList" => ("orchestration.run.list", Value::Null),
                "runCreate" => (
                    "orchestration.run.create",
                    json!({
                        "objective": args.get("objective").cloned().unwrap_or(Value::Null),
                        "workspaceId": args.get("workspaceId").cloned().unwrap_or(Value::Null),
                        "coordinatorHandle": null,
                        "concurrencyCap": args.get("concurrencyCap").and_then(Value::as_u64).unwrap_or(3)
                    }),
                ),
                "taskList" => (
                    "orchestration.task.list",
                    json!({ "runId": args.get("runId").cloned().unwrap_or(Value::Null) }),
                ),
                "taskCreate" => (
                    "orchestration.task.create",
                    json!({
                        "runId": args.get("runId").cloned().unwrap_or(Value::Null),
                        "title": args.get("title").cloned().unwrap_or(Value::Null),
                        "spec": args.get("spec").cloned().unwrap_or(Value::Null),
                        "deps": args.get("deps").cloned().unwrap_or(Value::Null),
                        "depth": 0
                    }),
                ),
                "taskDispatch" => (
                    "orchestration.task.dispatch",
                    json!({
                        "runId": args.get("runId").cloned().unwrap_or(Value::Null),
                        "taskId": args.get("taskId").cloned().unwrap_or(Value::Null),
                        "workspaceId": args.get("workspaceId").cloned().unwrap_or(Value::Null),
                        "assigneeHandle": args.get("assigneeHandle").cloned().unwrap_or(Value::Null),
                        "baseDriftCommits": null
                    }),
                ),
                "mailList" => (
                    "orchestration.mail.list",
                    json!({
                        "runId": args.get("runId").cloned().unwrap_or(Value::Null),
                        "toHandle": args.get("toHandle").cloned().unwrap_or(Value::Null)
                    }),
                ),
                "gateList" => (
                    "orchestration.gate.list",
                    json!({ "runId": args.get("runId").cloned().unwrap_or(Value::Null) }),
                ),
                "coordinatorStep" => ("orchestration.coordinator.step", json!({})),
                other => {
                    return (
                        false,
                        json!({ "error": format!("unknown orchestration action '{other}'") }),
                    );
                }
            };
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                method,
                params,
                None,
                default_timeout,
            )
            .await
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
                default_timeout,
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
                default_timeout,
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
                default_timeout,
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
                default_timeout,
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
        "harpia_vault_cli_run" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "vault.cli.run",
                args,
                None,
                Duration::from_secs(120),
            )
            .await
        }
        "harpia_vault_request_secret" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "vault.secret.requestFromUser",
                args,
                None,
                default_timeout,
            )
            .await
        }
        "harpia_memory" => {
            let action = args
                .get("action")
                .and_then(Value::as_str)
                .unwrap_or("search");
            let (method, params) = match action {
                "read" => (
                    "memory.read",
                    json!({ "slug": args.get("slug").cloned().unwrap_or(Value::Null) }),
                ),
                "write" => (
                    "memory.write",
                    json!({
                        "slug": args.get("slug").cloned().unwrap_or(Value::Null),
                        "title": args.get("title").cloned().unwrap_or(Value::Null),
                        "projectId": args.get("projectId").cloned().unwrap_or(Value::Null),
                        "tags": null,
                        "contentMd": args.get("contentMd").cloned().unwrap_or(Value::Null)
                    }),
                ),
                "search" => (
                    "memory.search",
                    json!({
                        "query": args.get("query").cloned().unwrap_or(Value::Null),
                        "projectId": args.get("projectId").cloned().unwrap_or(Value::Null),
                        "limit": args.get("limit").and_then(Value::as_u64).unwrap_or(20)
                    }),
                ),
                "lint" => ("memory.lint", Value::Null),
                other => {
                    return (
                        false,
                        json!({ "error": format!("unknown memory action '{other}'") }),
                    );
                }
            };
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                method,
                params,
                None,
                default_timeout,
            )
            .await
        }
        "harpia_automations" => {
            let action = args.get("action").and_then(Value::as_str).unwrap_or("list");
            let (method, params) = match action {
                "list" => ("automation.list", Value::Null),
                "runs" => (
                    "automation.runs",
                    json!({ "automationId": args.get("automationId").cloned().unwrap_or(Value::Null) }),
                ),
                "tick" => ("automation.tick", json!({})),
                "triggerEvent" => (
                    "automation.triggerEvent",
                    json!({
                        "eventKind": args.get("eventKind").cloned().unwrap_or(Value::Null),
                        "text": args.get("text").cloned().unwrap_or(Value::Null),
                        "fromOwner": args.get("fromOwner").and_then(Value::as_bool).unwrap_or(false)
                    }),
                ),
                other => {
                    return (
                        false,
                        json!({ "error": format!("unknown automation action '{other}'") }),
                    );
                }
            };
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                method,
                params,
                None,
                default_timeout,
            )
            .await
        }
        "harpia_browser" => {
            let action = args.get("action").and_then(Value::as_str).unwrap_or("list");
            let (method, params) = match action {
                "binaries" => ("browser.binaries", Value::Null),
                "list" => ("browser.session.list", Value::Null),
                "create" => (
                    "browser.session.create",
                    json!({
                        "workspaceId": args.get("workspaceId").cloned().unwrap_or(Value::Null),
                        "initialUrl": args.get("initialUrl").cloned().unwrap_or(Value::Null),
                        "profileKind": "isolated",
                        "trustLocalhostSelfSigned": false
                    }),
                ),
                "navigate" => (
                    "browser.session.navigate",
                    json!({
                        "sessionId": args.get("sessionId").cloned().unwrap_or(Value::Null),
                        "url": args.get("url").cloned().unwrap_or(Value::Null)
                    }),
                ),
                "close" => (
                    "browser.session.close",
                    json!({ "sessionId": args.get("sessionId").cloned().unwrap_or(Value::Null) }),
                ),
                other => {
                    return (
                        false,
                        json!({ "error": format!("unknown browser action '{other}'") }),
                    );
                }
            };
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                method,
                params,
                None,
                default_timeout,
            )
            .await
        }
        "harpia_collab_list_topics" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "collab.topic.list",
                json!({
                    "workspaceId": args.get("workspaceId").cloned().unwrap_or(Value::Null),
                    "includeArchived": args.get("includeArchived").and_then(Value::as_bool).unwrap_or(false)
                }),
                None,
                default_timeout,
            )
            .await
        }
        "harpia_collab_get_feedback" => {
            let Some(topic_id) = args.get("topicId").and_then(Value::as_str) else {
                return (false, json!({ "error": "missing required field 'topicId'" }));
            };
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "collab.feedback.bundle",
                json!({
                    "topicId": topic_id,
                    "messageId": args.get("messageId").cloned().unwrap_or(Value::Null),
                    "includeResolved": args.get("includeResolved").and_then(Value::as_bool).unwrap_or(true)
                }),
                None,
                default_timeout,
            )
            .await
        }
        "harpia_collab_send_artifact" => {
            let Some(topic_id) = args.get("topicId").and_then(Value::as_str) else {
                return (false, json!({ "error": "missing required field 'topicId'" }));
            };
            let body = args
                .get("body")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let mut attachments = Vec::new();
            if let Some(file_path) = args
                .get("artifactFilePath")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let path = Path::new(file_path);
                let ext = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(str::to_ascii_lowercase)
                    .unwrap_or_default();
                if !matches!(ext.as_str(), "html" | "htm" | "md" | "markdown") {
                    return (
                        false,
                        json!({ "error": "artifactFilePath must be an .html, .htm, or .md file" }),
                    );
                }
                let content = match std::fs::read_to_string(path) {
                    Ok(c) if c.len() <= 2 * 1024 * 1024 => c,
                    Ok(_) => {
                        return (
                            false,
                            json!({ "error": "artifact file exceeds 2 MiB inline limit" }),
                        );
                    }
                    Err(e) => {
                        return (
                            false,
                            json!({ "error": format!("failed to read artifactFilePath: {e}") }),
                        );
                    }
                };
                let title = args
                    .get("artifactTitle")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
                    .or_else(|| {
                        path.file_name()
                            .and_then(|n| n.to_str())
                            .map(ToOwned::to_owned)
                    })
                    .unwrap_or_else(|| "design-preview.html".to_owned());
                let is_html = ext == "html" || ext == "htm";
                attachments.push(json!({
                    "kind": if is_html { "html-artifact" } else { "markdown-artifact" },
                    "title": title,
                    "mimeType": if is_html { "text/html" } else { "text/markdown" },
                    "url": Value::Null,
                    "artifactId": Value::Null,
                    "content": content,
                    "sourcePath": file_path
                }));
            } else if let Some(html) = args
                .get("artifactHtml")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            {
                if html.len() > 2 * 1024 * 1024 {
                    return (
                        false,
                        json!({ "error": "artifactHtml exceeds 2 MiB inline limit" }),
                    );
                }
                let title = args
                    .get("artifactTitle")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("design-preview.html");
                attachments.push(json!({
                    "kind": "html-artifact",
                    "title": title,
                    "mimeType": "text/html",
                    "url": Value::Null,
                    "artifactId": Value::Null,
                    "content": html,
                    "sourcePath": Value::Null
                }));
            }

            let decision = args
                .get("question")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|question| {
                    let options = args
                        .get("options")
                        .and_then(Value::as_array)
                        .filter(|arr| !arr.is_empty())
                        .cloned()
                        .unwrap_or_else(|| {
                            vec![
                                json!({ "id": "approve", "label": "Approve & Build", "variantIndex": 1 }),
                                json!({ "id": "revise", "label": "Needs Changes (see notes)", "variantIndex": 2 }),
                            ]
                        });
                    json!({
                        "question": question,
                        "options": options,
                        "allowCustomAnswer": true,
                        "assignedMemberIds": args.get("assignedMemberIds").cloned().unwrap_or_else(|| json!([])),
                        "linkedSessionId": args.get("linkedSessionId").cloned().unwrap_or(Value::Null),
                        "autoResumeAgent": args.get("autoResumeAgent").and_then(Value::as_bool).unwrap_or(true)
                    })
                });

            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "collab.message.send",
                json!({
                    "topicId": topic_id,
                    "senderKind": "agent",
                    "senderName": agent_name.unwrap_or("AI Agent"),
                    "sourceSessionId": args.get("linkedSessionId").cloned().unwrap_or(Value::Null),
                    "body": body,
                    "attachments": attachments,
                    "decision": decision
                }),
                None,
                default_timeout,
            )
            .await
        }
        "harpia_collab_resolve_annotation" => {
            let Some(ann_id) = args.get("annotationId").and_then(Value::as_str) else {
                return (
                    false,
                    json!({ "error": "missing required field 'annotationId'" }),
                );
            };
            let status = args
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("resolved");
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "collab.annotation.update",
                json!({
                    "id": ann_id,
                    "comment": Value::Null,
                    "status": status,
                    "resolvedByName": args
                        .get("resolvedByName")
                        .and_then(Value::as_str)
                        .or(agent_name)
                        .unwrap_or("AI Agent")
                }),
                None,
                default_timeout,
            )
            .await
        }
        "harpia_collab_wait_decision" => {
            let Some(decision_id) = args.get("decisionId").and_then(Value::as_str) else {
                return (
                    false,
                    json!({ "error": "missing required field 'decisionId'" }),
                );
            };
            let timeout_ms = args
                .get("timeoutMs")
                .and_then(Value::as_u64)
                .unwrap_or(30_000)
                .min(120_000);
            let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
            loop {
                let resp = dispatch_agent_rpc(
                    runtime,
                    url,
                    "agent-mcp",
                    agent_name,
                    "collab.decision.list",
                    json!({ "pendingOnly": false }),
                    None,
                    default_timeout,
                )
                .await;
                if !resp.ok {
                    let msg = resp
                        .error
                        .map(|e| e.message)
                        .unwrap_or_else(|| "failed to list decisions".to_owned());
                    return (false, json!({ "error": msg }));
                }
                if let Some(arr) = resp.result.as_ref().and_then(Value::as_array) {
                    if let Some(found) = arr
                        .iter()
                        .find(|d| d.get("id").and_then(Value::as_str) == Some(decision_id))
                    {
                        let status = found
                            .get("status")
                            .and_then(Value::as_str)
                            .unwrap_or("pending");
                        if status != "pending" {
                            let topic_id = found
                                .get("topicId")
                                .and_then(Value::as_str)
                                .unwrap_or_default();
                            let msg_id = found.get("messageId").and_then(Value::as_str);
                            let bundle = if !topic_id.is_empty() {
                                dispatch_agent_rpc(
                                    runtime,
                                    url,
                                    "agent-mcp",
                                    agent_name,
                                    "collab.feedback.bundle",
                                    json!({
                                        "topicId": topic_id,
                                        "messageId": msg_id,
                                        "includeResolved": true
                                    }),
                                    None,
                                    default_timeout,
                                )
                                .await
                                .result
                            } else {
                                None
                            };
                            return (
                                true,
                                json!({
                                    "decision": found,
                                    "feedbackBundle": bundle
                                }),
                            );
                        }
                    } else {
                        return (
                            false,
                            json!({ "error": format!("decision '{decision_id}' not found") }),
                        );
                    }
                }
                if tokio::time::Instant::now() >= deadline {
                    return (
                        true,
                        json!({
                            "decisionId": decision_id,
                            "status": "pending",
                            "timedOut": true
                        }),
                    );
                }
                tokio::time::sleep(Duration::from_millis(1000)).await;
            }
        }
        "harpia_studio_playbook" => {
            if let Some(id) = args.get("id").and_then(Value::as_str) {
                forward_mcp_rpc(
                    runtime,
                    url,
                    agent_name,
                    "studio.playbook.get",
                    json!({ "id": id }),
                    None,
                    default_timeout,
                )
                .await
            } else {
                forward_mcp_rpc(
                    runtime,
                    url,
                    agent_name,
                    "studio.playbook.list",
                    json!({}),
                    None,
                    default_timeout,
                )
                .await
            }
        }
        "harpia_studio_ui_inspect" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "studio.ui.inspect",
                args,
                None,
                default_timeout,
            )
            .await
        }
        "harpia_studio_ui_render_source" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "studio.ui.renderSource",
                args,
                None,
                default_timeout,
            )
            .await
        }
        "harpia_studio_ui_capture_script" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "studio.ui.captureScript",
                json!({}),
                None,
                default_timeout,
            )
            .await
        }
        "harpia_studio_ui_capture_url" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "studio.ui.captureUrl",
                args,
                None,
                default_timeout,
            )
            .await
        }
        "harpia_studio_ui_verify_explore" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "studio.ui.verifyExplore",
                args,
                None,
                default_timeout,
            )
            .await
        }
        "harpia_studio_ui_lint" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "studio.ui.lint",
                args,
                None,
                default_timeout,
            )
            .await
        }
        "harpia_studio_ui_build_show" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "studio.ui.buildShow",
                args,
                None,
                default_timeout,
            )
            .await
        }
        "harpia_studio_ui_build_explore" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "studio.ui.buildExplore",
                args,
                None,
                default_timeout,
            )
            .await
        }
        "harpia_studio_ui_break_fixtures" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "studio.ui.breakFixtures",
                json!({}),
                None,
                default_timeout,
            )
            .await
        }
        "harpia_studio_db_introspect" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "studio.db.introspect",
                args,
                None,
                default_timeout,
            )
            .await
        }
        "harpia_studio_db_diagram" => {
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                "studio.db.renderDiagram",
                args,
                None,
                default_timeout,
            )
            .await
        }
        "harpia_diagnostics" => {
            let action = args
                .get("action")
                .and_then(Value::as_str)
                .unwrap_or("doctor");
            let (method, params) = match action {
                "doctor" => ("diagnostics.doctor", Value::Null),
                "info" => ("system.info", Value::Null),
                "stats" => ("stats.summary", Value::Null),
                "telemetryQuery" => (
                    "telemetry.query",
                    json!({
                        "search": args.get("search").cloned().unwrap_or(Value::Null),
                        "level": args.get("level").cloned().unwrap_or(Value::Null),
                        "domain": args.get("domain").cloned().unwrap_or(Value::Null),
                        "limit": args.get("limit").and_then(Value::as_u64).unwrap_or(50)
                    }),
                ),
                "telemetrySnapshot" => ("telemetry.snapshot", Value::Null),
                "spans" => ("diagnostics.spans.list", Value::Null),
                "footprint" => ("os.footprint", Value::Null),
                other => {
                    return (
                        false,
                        json!({ "error": format!("unknown diagnostics action '{other}'") }),
                    );
                }
            };
            forward_mcp_rpc(
                runtime,
                url,
                agent_name,
                method,
                params,
                None,
                default_timeout,
            )
            .await
        }
        "harpia_rpc_call" => {
            let method = match args.get("method").and_then(Value::as_str) {
                Some(m) => m,
                None => return (false, json!({ "error": "missing required field 'method'" })),
            };
            let rpc_params = args.get("params").cloned().unwrap_or_else(|| json!({}));
            let grant = extract_grant(&args);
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

        // 2. Tools list has full domain coverage (52 tools, including Harpia Collab & Native Studio) with valid schemas
        let tools = handle_mcp_message(
            &rt,
            None,
            Some("test-mcp-client"),
            json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
        )
        .await
        .expect("tools reply");
        let tool_list = tools["result"]["tools"].as_array().unwrap();
        assert_eq!(tool_list.len(), 57);
        for required_tool in [
            "harpia_collab_list_topics",
            "harpia_collab_get_feedback",
            "harpia_collab_send_artifact",
            "harpia_collab_resolve_annotation",
            "harpia_collab_wait_decision",
            "harpia_studio_playbook",
            "harpia_studio_ui_inspect",
            "harpia_studio_ui_render_source",
            "harpia_studio_ui_capture_script",
            "harpia_studio_ui_capture_url",
            "harpia_studio_ui_verify_explore",
            "harpia_studio_ui_lint",
            "harpia_studio_ui_build_show",
            "harpia_studio_ui_build_explore",
            "harpia_studio_ui_break_fixtures",
            "harpia_studio_db_introspect",
            "harpia_studio_db_diagram",
        ] {
            assert!(
                tool_list
                    .iter()
                    .any(|t| t["name"].as_str() == Some(required_tool)),
                "missing expected MCP tool '{required_tool}'"
            );
        }
        for tool in tool_list {
            assert!(
                tool["name"]
                    .as_str()
                    .is_some_and(|n| n.starts_with("harpia_"))
            );
            assert!(tool["description"].as_str().is_some_and(|d| !d.is_empty()));
            assert_eq!(tool["inputSchema"]["type"], "object");
        }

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

        // 5. Negative control: AI agent CANNOT vote on a teammate's decision without human approval.
        let forged_vote = handle_mcp_message(
            &rt,
            None,
            Some("test-mcp-client"),
            json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {
                    "name": "harpia_rpc_call",
                    "arguments": {
                        "method": "collab.decision.answer",
                        "params": { "decisionId": "dec-1", "selectedOptionId": "v1" }
                    }
                }
            }),
        )
        .await
        .expect("forged vote reply");
        assert_eq!(forged_vote["result"]["isError"], json!(true));
        let vote_txt = forged_vote["result"]["content"][0]["text"]
            .as_str()
            .unwrap();
        assert!(vote_txt.contains("APPROVAL_REQUIRED"));

        // 5. Git push via harpia_git_sync requires human approval.
        let git_push = handle_mcp_message(
            &rt,
            None,
            Some("test-mcp-client"),
            json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {
                    "name": "harpia_git_sync",
                    "arguments": { "workspaceId": "ws-1", "action": "push" }
                }
            }),
        )
        .await
        .expect("git push reply");
        assert_eq!(git_push["result"]["isError"], json!(true));
        let txt = git_push["result"]["content"][0]["text"].as_str().unwrap();
        assert!(txt.contains("APPROVAL_REQUIRED"));
    }

    #[tokio::test]
    async fn mcp_resources_and_domain_tools_work_end_to_end() {
        let rt = test_runtime();

        // 1. Resources list has 10 resources and every resource URI reads cleanly.
        let res_list = handle_mcp_message(
            &rt,
            None,
            Some("test-mcp-client"),
            json!({ "jsonrpc": "2.0", "id": 10, "method": "resources/list" }),
        )
        .await
        .expect("resources list");
        let resources = res_list["result"]["resources"].as_array().unwrap();
        assert_eq!(resources.len(), 10);

        for (idx, resource) in resources.iter().enumerate() {
            let uri = resource["uri"].as_str().unwrap();
            let read = handle_mcp_message(
                &rt,
                None,
                Some("test-mcp-client"),
                json!({
                    "jsonrpc": "2.0",
                    "id": 100 + idx,
                    "method": "resources/read",
                    "params": { "uri": uri }
                }),
            )
            .await
            .expect("resource read");
            assert!(read["error"].is_null(), "resource {uri} failed: {read}");
            assert_eq!(read["result"]["contents"][0]["uri"], uri);
        }

        // 2. Domain tools succeed and return structured JSON.
        for (tool, args) in [
            ("harpia_project_list", json!({})),
            ("harpia_workspace_list", json!({})),
            ("harpia_profile_list", json!({})),
            ("harpia_agent_list", json!({})),
            ("harpia_vault_status", json!({})),
            ("harpia_diagnostics", json!({ "action": "info" })),
            (
                "harpia_diagnostics",
                json!({ "action": "telemetrySnapshot" }),
            ),
            ("harpia_control_audit", json!({ "limit": 10 })),
            ("harpia_approval_list", json!({ "pendingOnly": false })),
            ("harpia_memory", json!({ "action": "lint" })),
            ("harpia_automations", json!({ "action": "list" })),
            ("harpia_orchestration", json!({ "action": "runList" })),
        ] {
            let reply = handle_mcp_message(
                &rt,
                None,
                Some("test-mcp-client"),
                json!({
                    "jsonrpc": "2.0",
                    "id": 200,
                    "method": "tools/call",
                    "params": { "name": tool, "arguments": args }
                }),
            )
            .await
            .expect("tool reply");
            assert_eq!(
                reply["result"]["isError"],
                json!(false),
                "tool {tool} returned error: {reply}"
            );
        }
    }
}
