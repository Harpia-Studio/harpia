use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpDialectSpec {
    pub id: String,
    pub display_name: String,
    pub protocol: String,
    pub supports_streaming: bool,
    pub supports_tool_calls: bool,
}

/// Canonical 22 ACP / structured agent dialects supported by Harpia Studio.
pub fn acp_dialect_catalog() -> Vec<AcpDialectSpec> {
    let entries = [
        (
            "claude-stream-json",
            "Claude Code Stream JSON",
            "stream-json",
        ),
        ("codex-app-server", "Codex App-Server", "json-rpc-2.0"),
        ("pi-jsonl-rpc", "Pi JSONL-RPC", "jsonl-rpc"),
        ("gemini-acp", "Gemini CLI ACP", "acp-v1"),
        ("opencode-acp", "OpenCode ACP", "acp-v1"),
        ("cursor-acp", "Cursor Agent ACP", "acp-v1"),
        ("copilot-acp", "GitHub Copilot ACP", "acp-v1"),
        ("aider-acp", "Aider ACP", "acp-v1"),
        ("goose-acp", "Goose ACP", "acp-v1"),
        ("amp-acp", "Amp ACP", "acp-v1"),
        ("qwen-code-acp", "Qwen Code ACP", "acp-v1"),
        ("droid-acp", "Droid ACP", "acp-v1"),
        ("grok-acp", "Grok CLI ACP", "acp-v1"),
        ("windsurf-acp", "Windsurf ACP", "acp-v1"),
        ("cline-acp", "Cline ACP", "acp-v1"),
        ("roo-acp", "Roo Code ACP", "acp-v1"),
        ("kiro-acp", "Kiro ACP", "acp-v1"),
        ("junie-acp", "Junie ACP", "acp-v1"),
        ("devin-acp", "Devin CLI ACP", "acp-v1"),
        ("openhands-acp", "OpenHands ACP", "acp-v1"),
        ("swe-agent-acp", "SWE-Agent ACP", "acp-v1"),
        ("generic-acp-v1", "Generic ACP v1", "acp-v1"),
    ];
    entries
        .into_iter()
        .map(|(id, name, proto)| AcpDialectSpec {
            id: id.to_owned(),
            display_name: name.to_owned(),
            protocol: proto.to_owned(),
            supports_streaming: true,
            supports_tool_calls: true,
        })
        .collect()
}

/// Verifies a downloaded ACP/agent binary against an expected 64-hex SHA-256 digest.
pub fn verify_binary_sha256(path: &Path, expected_hex: &str) -> Result<bool, String> {
    let norm = expected_hex.trim().to_ascii_lowercase();
    if norm.len() != 64 || !norm.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("expected_hex must be a 64-character SHA-256 hex digest".to_owned());
    }
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 8192];
    loop {
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let actual = format!("{:x}", hasher.finalize());
    Ok(actual == norm)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedAgentEvent {
    pub adapter: String,
    pub kind: String,
    pub text: Option<String>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_tokens: u64,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub data: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityWorkflowAgent {
    pub id: String,
    pub role: String,
    pub agent_type: String,
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub conversation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub result: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub phase: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityWorkflowPhase {
    pub name: String,
    pub status: String,
    pub logs: Vec<String>,
    pub agents: Vec<AntigravityWorkflowAgent>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityWorkflowParsedLog {
    pub current_phase: Option<String>,
    pub phases: Vec<AntigravityWorkflowPhase>,
    pub agents: Vec<AntigravityWorkflowAgent>,
    pub logs: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub output: Option<String>,
}

/// Resolves the live `task-<step_index>.log` path under an explicit Antigravity data dir.
/// Returns `None` if `conversation_id` contains path traversal characters.
pub fn resolve_antigravity_task_log_path_with_base(
    base: &Path,
    conversation_id: &str,
    step_index: u64,
) -> Option<PathBuf> {
    let cid = conversation_id.trim();
    if cid.is_empty()
        || cid.contains('/')
        || cid.contains('\\')
        || cid.contains("..")
        || cid.contains('\0')
    {
        return None;
    }
    Some(
        base.join("brain")
            .join(cid)
            .join(".system_generated")
            .join("tasks")
            .join(format!("task-{step_index}.log")),
    )
}

/// Resolves the live `task-<step_index>.log` path for an Antigravity CLI conversation.
/// Returns `None` if `conversation_id` contains path traversal characters or home cannot be resolved.
pub fn resolve_antigravity_task_log_path(
    conversation_id: &str,
    step_index: u64,
) -> Option<PathBuf> {
    let base = if let Ok(custom) = std::env::var("HARPIA_AGY_DATA_DIR") {
        let trimmed = custom.trim();
        if trimmed.is_empty() {
            return None;
        }
        PathBuf::from(trimmed)
    } else {
        let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
        PathBuf::from(home).join(".gemini").join("antigravity-cli")
    };
    resolve_antigravity_task_log_path_with_base(&base, conversation_id, step_index)
}

/// Statically extracts declared `phase(...)` names from a Python workflow script,
/// supporting single-line and multi-line calls, positional or keyword (`name=`/`title=`) args,
/// and `f`/`r`/`u` string prefixes while ignoring `#` comments.
pub fn extract_declared_workflow_phases(script: &str) -> Vec<String> {
    // Strip full-line `#` comments while preserving newlines so multi-line `phase(\n "...")` stays intact.
    let uncommented: String = script
        .lines()
        .map(|line| {
            if line.trim_start().starts_with('#') {
                ""
            } else {
                line
            }
        })
        .collect::<Vec<_>>()
        .join("\n");

    let mut phases = Vec::new();
    let bytes = uncommented.as_bytes();
    let mut cursor = 0usize;
    while let Some(rel) = uncommented[cursor..].find("phase(") {
        let abs = cursor + rel;
        // Avoid matching identifiers like `my_phase(` or `on_phase(`.
        if abs > 0 {
            let prev = bytes[abs - 1];
            if prev.is_ascii_alphanumeric() || prev == b'_' {
                cursor = abs + "phase(".len();
                continue;
            }
        }
        let after_start = abs + "phase(".len();
        let mut s = uncommented[after_start..].trim_start();
        // Support optional keyword args like `name=...` or `title=...`.
        for kw in ["name", "title", "label"] {
            if let Some(rest_kw) = s.strip_prefix(kw) {
                let rest_eq = rest_kw.trim_start();
                if let Some(after_eq) = rest_eq.strip_prefix('=') {
                    s = after_eq.trim_start();
                    break;
                }
            }
        }
        // Support Python string prefixes like f"...", r"...", rf"...", u"...".
        while let Some(first) = s.chars().next() {
            if matches!(first, 'f' | 'F' | 'r' | 'R' | 'u' | 'U') {
                let next_char = s[first.len_utf8()..].chars().next();
                if matches!(
                    next_char,
                    Some('"') | Some('\'') | Some('f') | Some('F') | Some('r') | Some('R')
                ) {
                    s = &s[first.len_utf8()..];
                    continue;
                }
            }
            break;
        }
        let quote = s.chars().next();
        if quote == Some('"') || quote == Some('\'') {
            let q = quote.unwrap_or('"');
            let inner = &s[q.len_utf8()..];
            // Walk char-by-char so escaped quotes (`\"` / `\'`) do not terminate early.
            let mut end_idx = None;
            let mut escaped = false;
            for (i, ch) in inner.char_indices() {
                if escaped {
                    escaped = false;
                    continue;
                }
                if ch == '\\' {
                    escaped = true;
                    continue;
                }
                if ch == q {
                    end_idx = Some(i);
                    break;
                }
            }
            if let Some(end) = end_idx {
                let name = inner[..end].trim();
                if !name.is_empty() && !phases.iter().any(|p| p == name) {
                    phases.push(name.to_owned());
                }
            }
        }
        cursor = after_start;
    }
    phases
}

fn normalize_workflow_agent_state(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "done" | "completed" | "success" | "succeeded" => "done",
        "failed" | "error" | "errored" => "failed",
        "cancelled" | "canceled" | "stopped" => "cancelled",
        _ => "working",
    }
}

/// Detects whether a workflow `task-<step>.log` file has reached a terminal state.
pub fn detect_workflow_log_terminal_state(raw: &str) -> (bool, bool) {
    let mut is_completed = false;
    let mut is_failed = false;
    for raw_line in raw.lines() {
        let trimmed = raw_line.trim();
        if trimmed.starts_with("Workflow \"") && trimmed.ends_with("completed.") {
            is_completed = true;
        } else if (trimmed.starts_with("Workflow \"") && trimmed.ends_with("failed."))
            || (trimmed.starts_with("Error:")
                && raw.contains("Workflow \"")
                && raw.contains("failed."))
        {
            is_failed = true;
        }
    }
    (is_completed, is_failed)
}

/// Parses a single `- [agent:<type>] <Role>: <status> (<conv_id>): <result>` line.
fn parse_workflow_agent_line(
    line: &str,
    current_phase: Option<&str>,
) -> Option<AntigravityWorkflowAgent> {
    let after_prefix = line.strip_prefix("[agent:")?;
    let bracket_end = after_prefix.find(']')?;
    let agent_type = after_prefix[..bracket_end].trim().to_owned();
    let rest = after_prefix[bracket_end + 1..].trim();
    let colon_idx = rest.find(':')?;
    let role = rest[..colon_idx].trim().to_owned();
    if role.is_empty() {
        return None;
    }
    let status_and_more = rest[colon_idx + 1..].trim();
    let mut tokens = status_and_more.splitn(2, char::is_whitespace);
    let raw_state = tokens.next().unwrap_or("working").trim_end_matches(':');
    let state = normalize_workflow_agent_state(raw_state).to_owned();
    let remainder = tokens.next().unwrap_or("").trim();

    let mut conversation_id: Option<String> = None;
    let mut result: Option<String> = None;

    if let Some(after_paren) = remainder.strip_prefix('(') {
        if let Some(close_idx) = after_paren.find(')') {
            let cid = after_paren[..close_idx].trim();
            if !cid.is_empty() {
                conversation_id = Some(cid.to_owned());
            }
            let after_close = after_paren[close_idx + 1..].trim();
            let cleaned = after_close.strip_prefix(':').unwrap_or(after_close).trim();
            if !cleaned.is_empty() {
                result = Some(cleaned.to_owned());
            }
        } else if !remainder.is_empty() {
            result = Some(remainder.to_owned());
        }
    } else if !remainder.is_empty() {
        result = Some(remainder.to_owned());
    }

    let id = conversation_id.clone().unwrap_or_else(|| {
        if let Some(phase) = current_phase {
            format!("{phase}::{role}")
        } else {
            role.clone()
        }
    });

    Some(AntigravityWorkflowAgent {
        id,
        role,
        agent_type,
        state,
        conversation_id,
        result,
        phase: current_phase.map(ToOwned::to_owned),
    })
}

/// Parses Antigravity `task-<step_index>.log` or `run_workflow` tool output into structured phases,
/// agents, logs, and trailing stdout output.
pub fn parse_antigravity_workflow_log(
    raw: &str,
    declared_phases: &[String],
    is_done: bool,
    is_failed: bool,
) -> AntigravityWorkflowParsedLog {
    let mut phases: Vec<AntigravityWorkflowPhase> = Vec::new();
    let mut agents: Vec<AntigravityWorkflowAgent> = Vec::new();
    let mut logs: Vec<String> = Vec::new();
    let mut output_lines: Vec<String> = Vec::new();
    let mut in_output = false;

    for raw_line in raw.lines() {
        let trimmed = raw_line.trim();
        if in_output {
            output_lines.push(raw_line.to_owned());
            continue;
        }
        if trimmed == "Output:" {
            in_output = true;
            continue;
        }
        if trimmed.is_empty()
            || trimmed == "Logs:"
            || trimmed.starts_with("Duration:")
            || (trimmed.starts_with("Workflow \"")
                && (trimmed.ends_with("completed.") || trimmed.ends_with("failed.")))
        {
            continue;
        }

        let entry = trimmed.strip_prefix("- ").unwrap_or(trimmed);
        if let Some(phase_name) = entry.strip_prefix("[phase]").map(str::trim) {
            if !phase_name.is_empty() {
                if let Some(prev) = phases.last_mut()
                    && prev.status == "running"
                {
                    prev.status = "done".to_owned();
                }
                if !phases.iter().any(|p| p.name == phase_name) {
                    phases.push(AntigravityWorkflowPhase {
                        name: phase_name.to_owned(),
                        status: "running".to_owned(),
                        logs: Vec::new(),
                        agents: Vec::new(),
                    });
                } else if let Some(existing) = phases.iter_mut().find(|p| p.name == phase_name) {
                    existing.status = "running".to_owned();
                }
            }
            continue;
        }

        let current_phase_name = phases.last().map(|p| p.name.clone());
        if let Some(agent_entry) = parse_workflow_agent_line(entry, current_phase_name.as_deref()) {
            // Update existing agent entry for same role+phase if it transitioned from working -> done/failed.
            if let Some(existing) = agents
                .iter_mut()
                .find(|a| a.role == agent_entry.role && a.phase == agent_entry.phase)
            {
                *existing = agent_entry.clone();
            } else {
                agents.push(agent_entry.clone());
            }
            if let Some(phase) = phases.last_mut() {
                if let Some(existing) = phase.agents.iter_mut().find(|a| a.role == agent_entry.role)
                {
                    *existing = agent_entry;
                } else {
                    phase.agents.push(agent_entry);
                }
            }
            continue;
        }

        logs.push(entry.to_owned());
        if let Some(phase) = phases.last_mut() {
            phase.logs.push(entry.to_owned());
        }
    }

    // Settle the last observed phase if the workflow has ended.
    let current_phase = phases.last().map(|p| p.name.clone());
    if (is_done || is_failed)
        && let Some(last) = phases.last_mut()
    {
        last.status = if is_failed {
            "failed".to_owned()
        } else {
            "done".to_owned()
        };
    }

    // Append any declared phases from the Python script that have not started yet.
    for declared in declared_phases {
        if !phases.iter().any(|p| &p.name == declared) {
            phases.push(AntigravityWorkflowPhase {
                name: declared.clone(),
                status: "pending".to_owned(),
                logs: Vec::new(),
                agents: Vec::new(),
            });
        }
    }

    let output_text = output_lines.join("\n").trim().to_owned();
    let output = if output_text.is_empty() {
        None
    } else {
        Some(output_text)
    };

    AntigravityWorkflowParsedLog {
        current_phase,
        phases,
        agents,
        logs,
        output,
    }
}

fn parse_antigravity_stream_event(
    adapter: &str,
    val: &serde_json::Value,
) -> Option<NormalizedAgentEvent> {
    let ev_name = val.get("event").and_then(|v| v.as_str())?;
    match ev_name {
        "init" => {
            let conversation_id = val
                .get("conversation_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_owned();
            let model = val
                .get("init")
                .and_then(|i| i.get("model"))
                .and_then(|v| v.as_str())
                .map(ToOwned::to_owned);
            let cwd = val
                .get("init")
                .and_then(|i| i.get("cwd"))
                .and_then(|v| v.as_str())
                .map(ToOwned::to_owned);
            Some(NormalizedAgentEvent {
                adapter: adapter.to_owned(),
                kind: "session_init".to_owned(),
                text: None,
                input_tokens: 0,
                output_tokens: 0,
                cached_tokens: 0,
                data: Some(serde_json::json!({
                    "conversationId": conversation_id,
                    "model": model,
                    "cwd": cwd,
                })),
            })
        }
        "step_update" => {
            let su = val.get("step_update")?;
            let step_type = su.get("step_type").and_then(|v| v.as_str()).unwrap_or("");
            let state = su.get("state").and_then(|v| v.as_str()).unwrap_or("");
            let step_index = su.get("step_index").and_then(|v| v.as_u64()).unwrap_or(0);
            let conversation_id = su
                .get("conversation_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_owned();
            let duration_seconds = su.get("duration_seconds").and_then(|v| v.as_f64());

            let usage = su.get("usage");
            let input_tokens = usage
                .and_then(|u| u.get("input_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let output_tokens = usage
                .and_then(|u| u.get("output_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let cached_tokens = usage
                .and_then(|u| u.get("cache_read_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);

            if step_type == "agent_response" {
                let text_delta = su
                    .get("text_delta")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);
                let full_text = su
                    .get("text")
                    .or_else(|| su.get("response"))
                    .or_else(|| su.get("content"))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);
                let is_done =
                    state.eq_ignore_ascii_case("DONE") || state.eq_ignore_ascii_case("COMPLETED");

                if is_done && full_text.is_some() {
                    return Some(NormalizedAgentEvent {
                        adapter: adapter.to_owned(),
                        kind: "text_final".to_owned(),
                        text: full_text,
                        input_tokens,
                        output_tokens,
                        cached_tokens,
                        data: None,
                    });
                }
                if text_delta.is_some() {
                    return Some(NormalizedAgentEvent {
                        adapter: adapter.to_owned(),
                        kind: "text".to_owned(),
                        text: text_delta,
                        input_tokens,
                        output_tokens,
                        cached_tokens,
                        data: None,
                    });
                }
                if let Some(thinking) = su
                    .get("thinking_delta")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                {
                    return Some(NormalizedAgentEvent {
                        adapter: adapter.to_owned(),
                        kind: "thinking".to_owned(),
                        text: Some(thinking.to_owned()),
                        input_tokens,
                        output_tokens,
                        cached_tokens,
                        data: None,
                    });
                }
                return Some(NormalizedAgentEvent {
                    adapter: adapter.to_owned(),
                    kind: "text".to_owned(),
                    text: None,
                    input_tokens,
                    output_tokens,
                    cached_tokens,
                    data: None,
                });
            }

            if step_type == "tool" {
                let tool_info = su.get("tool_info");
                let tool_name = su
                    .get("tool_name")
                    .or_else(|| tool_info.and_then(|t| t.get("name")))
                    .and_then(|v| v.as_str())
                    .unwrap_or("tool");
                let parameters = tool_info
                    .and_then(|t| t.get("parameters"))
                    .cloned()
                    .unwrap_or_else(|| serde_json::json!({}));
                let call_id = format!("agy-step-{step_index}");
                let is_active =
                    state.eq_ignore_ascii_case("ACTIVE") || state.eq_ignore_ascii_case("RUNNING");
                let is_failed = state.eq_ignore_ascii_case("ERROR")
                    || state.eq_ignore_ascii_case("FAILED")
                    || state.eq_ignore_ascii_case("CANCELLED");

                if tool_name == "run_workflow" {
                    let description = parameters
                        .get("Description")
                        .or_else(|| parameters.get("description"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("Workflow")
                        .to_owned();
                    let script = parameters
                        .get("Script")
                        .or_else(|| parameters.get("script"))
                        .and_then(|v| v.as_str())
                        .map(ToOwned::to_owned);
                    let script_path = parameters
                        .get("ScriptPath")
                        .or_else(|| parameters.get("scriptPath"))
                        .and_then(|v| v.as_str())
                        .map(ToOwned::to_owned);
                    let declared_phases = script
                        .as_deref()
                        .map(extract_declared_workflow_phases)
                        .unwrap_or_default();
                    let log_path = resolve_antigravity_task_log_path(&conversation_id, step_index)
                        .map(|p| p.to_string_lossy().into_owned());

                    if is_active {
                        let initial_phases: Vec<AntigravityWorkflowPhase> = declared_phases
                            .iter()
                            .map(|name| AntigravityWorkflowPhase {
                                name: name.clone(),
                                status: "pending".to_owned(),
                                logs: Vec::new(),
                                agents: Vec::new(),
                            })
                            .collect();
                        return Some(NormalizedAgentEvent {
                            adapter: adapter.to_owned(),
                            kind: "workflow_start".to_owned(),
                            text: None,
                            input_tokens,
                            output_tokens,
                            cached_tokens,
                            data: Some(serde_json::json!({
                                "callId": call_id,
                                "conversationId": conversation_id,
                                "stepIndex": step_index,
                                "description": description,
                                "state": "running",
                                "declaredPhases": declared_phases,
                                "phases": initial_phases,
                                "agents": [],
                                "logs": [],
                                "script": script,
                                "scriptPath": script_path,
                                "logPath": log_path,
                            })),
                        });
                    }

                    let raw_output = tool_info
                        .and_then(|t| t.get("output"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let parsed = parse_antigravity_workflow_log(
                        raw_output,
                        &declared_phases,
                        !is_failed,
                        is_failed,
                    );
                    return Some(NormalizedAgentEvent {
                        adapter: adapter.to_owned(),
                        kind: if is_failed {
                            "workflow_error".to_owned()
                        } else {
                            "workflow_done".to_owned()
                        },
                        text: None,
                        input_tokens,
                        output_tokens,
                        cached_tokens,
                        data: Some(serde_json::json!({
                            "callId": call_id,
                            "conversationId": conversation_id,
                            "stepIndex": step_index,
                            "description": description,
                            "state": if is_failed { "failed" } else { "completed" },
                            "durationSeconds": duration_seconds,
                            "currentPhase": parsed.current_phase,
                            "phases": parsed.phases,
                            "agents": parsed.agents,
                            "logs": parsed.logs,
                            "output": parsed.output,
                            "rawOutput": raw_output,
                            "logPath": log_path,
                        })),
                    });
                }

                // Generic Antigravity tool call
                let output = tool_info
                    .and_then(|t| t.get("output"))
                    .and_then(|v| v.as_str())
                    .map(ToOwned::to_owned);
                return Some(NormalizedAgentEvent {
                    adapter: adapter.to_owned(),
                    kind: if is_active {
                        "tool_call_start".to_owned()
                    } else if is_failed {
                        "tool_call_error".to_owned()
                    } else {
                        "tool_call_done".to_owned()
                    },
                    text: None,
                    input_tokens,
                    output_tokens,
                    cached_tokens,
                    data: Some(serde_json::json!({
                        "callId": call_id,
                        "name": tool_name,
                        "input": parameters,
                        "output": output,
                        "isError": is_failed,
                        "durationSeconds": duration_seconds,
                    })),
                });
            }

            // Other step_types (user_input, system_message): ignore silently.
            Some(NormalizedAgentEvent {
                adapter: adapter.to_owned(),
                kind: "step_ignored".to_owned(),
                text: None,
                input_tokens,
                output_tokens,
                cached_tokens,
                data: None,
            })
        }
        "result" => {
            let res = val.get("result")?;
            let status = res.get("status").and_then(|v| v.as_str()).unwrap_or("");
            let usage = res.get("usage");
            let input_tokens = usage
                .and_then(|u| u.get("input_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let output_tokens = usage
                .and_then(|u| u.get("output_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let cached_tokens = usage
                .and_then(|u| u.get("cache_read_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            if status.eq_ignore_ascii_case("ERROR") {
                let err = res
                    .get("error")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Antigravity turn failed")
                    .to_owned();
                return Some(NormalizedAgentEvent {
                    adapter: adapter.to_owned(),
                    kind: "turn_error".to_owned(),
                    text: Some(err),
                    input_tokens,
                    output_tokens,
                    cached_tokens,
                    data: None,
                });
            }
            let final_text = res
                .get("response")
                .or_else(|| res.get("text"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            Some(NormalizedAgentEvent {
                adapter: adapter.to_owned(),
                kind: "turn_result".to_owned(),
                text: final_text.clone(),
                input_tokens,
                output_tokens,
                cached_tokens,
                data: Some(serde_json::json!({
                    "conversationId": res.get("conversation_id").and_then(|v| v.as_str()),
                    "status": status,
                    "durationSeconds": res.get("duration_seconds").and_then(|v| v.as_f64()),
                    "finalText": final_text,
                })),
            })
        }
        _ => None,
    }
}

/// Parses structured JSONL lines from `claude` stream-json, `codex` App-Server, `antigravity` stream-json, or `pi` JSONL-RPC.
pub fn parse_structured_agent_line(adapter: &str, line: &str) -> Option<NormalizedAgentEvent> {
    let val: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
    if val.get("event").and_then(|v| v.as_str()).is_some()
        && (adapter == "antigravity"
            || val.get("step_update").is_some()
            || val.get("init").is_some()
            || val.get("result").is_some())
        && let Some(agy_ev) = parse_antigravity_stream_event(adapter, &val)
    {
        return Some(agy_ev);
    }
    let mut kind = val
        .get("type")
        .or_else(|| val.get("method"))
        .and_then(|v| v.as_str())
        .unwrap_or("event")
        .to_owned();

    let mut is_thinking = false;
    let text = val
        .get("text")
        .and_then(|v| v.as_str())
        .map(ToOwned::to_owned)
        .or_else(|| {
            let delta = val.get("delta")?;
            if let Some(t) = delta.get("thinking").and_then(|v| v.as_str()) {
                is_thinking = true;
                return Some(t.to_owned());
            }
            delta
                .get("text")
                .and_then(|v| v.as_str())
                .map(ToOwned::to_owned)
        })
        .or_else(|| {
            let delta = val.get("event").and_then(|e| e.get("delta"))?;
            if let Some(t) = delta.get("thinking").and_then(|v| v.as_str()) {
                is_thinking = true;
                return Some(t.to_owned());
            }
            delta
                .get("text")
                .and_then(|v| v.as_str())
                .map(ToOwned::to_owned)
        })
        .or_else(|| {
            let item = val.get("item")?;
            if item.get("type").and_then(|v| v.as_str()) == Some("reasoning") {
                is_thinking = true;
            }
            item.get("text")
                .and_then(|v| v.as_str())
                .map(ToOwned::to_owned)
        })
        .or_else(|| {
            let content = val.get("message").and_then(|m| m.get("content"))?;
            if let Some(s) = content.as_str() {
                return Some(s.to_owned());
            }
            if let Some(arr) = content.as_array() {
                let text_parts: Vec<&str> = arr
                    .iter()
                    .filter(|item| item.get("type").and_then(|v| v.as_str()) != Some("thinking"))
                    .filter_map(|item| item.get("text").and_then(|v| v.as_str()))
                    .collect();
                if !text_parts.is_empty() {
                    return Some(text_parts.join("\n"));
                }
                let thinking_parts: Vec<&str> = arr
                    .iter()
                    .filter_map(|item| item.get("thinking").and_then(|v| v.as_str()))
                    .collect();
                if !thinking_parts.is_empty() {
                    is_thinking = true;
                    return Some(thinking_parts.join("\n"));
                }
            }
            None
        })
        .or_else(|| {
            val.get("params")
                .and_then(|p| p.get("delta"))
                .and_then(|d| d.as_str())
                .map(ToOwned::to_owned)
        });
    if is_thinking {
        kind = "thinking".to_owned();
    }

    let usage = val
        .get("usage")
        .or_else(|| val.get("message").and_then(|m| m.get("usage")))
        .or_else(|| val.get("params").and_then(|p| p.get("usage")));
    let input_tokens = usage
        .and_then(|u| u.get("input_tokens").or_else(|| u.get("prompt_tokens")))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let output_tokens = usage
        .and_then(|u| {
            u.get("output_tokens")
                .or_else(|| u.get("completion_tokens"))
        })
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let cached_tokens = usage
        .and_then(|u| {
            u.get("cache_read_input_tokens")
                .or_else(|| u.get("cached_tokens"))
                .or_else(|| u.get("cached_input_tokens"))
        })
        .and_then(|v| v.as_u64())
        .unwrap_or(0);

    Some(NormalizedAgentEvent {
        adapter: adapter.to_owned(),
        kind,
        text,
        input_tokens,
        output_tokens,
        cached_tokens,
        data: None,
    })
}

pub const TRACKED_QUOTA_PROVIDERS: &[&str] = &[
    "claude",
    "codex",
    "gemini",
    "cursor",
    "grok",
    "copilot",
    "aider",
    "goose",
    "opencode",
    "qwen-code",
    "droid",
    "amp",
    "pi",
];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsageSummary {
    pub next_byte_offset: u64,
    pub events_scanned: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_tokens: u64,
    pub estimated_cost_usd: f64,
}

/// Incrementally scans a JSONL transcript from `byte_offset` (resets to 0 if file was rotated/truncated).
/// Reads bounded raw bytes and only advances `next_byte_offset` through the last complete `\n` byte
/// so partial trailing lines or split UTF-8 sequences are never dropped.
pub fn scan_transcript_usage_incremental(
    path: &Path,
    adapter: &str,
    byte_offset: u64,
) -> Result<TokenUsageSummary, String> {
    const MAX_SCAN_BYTES: usize = 8 * 1024 * 1024;
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let file_len = file.metadata().map_err(|e| e.to_string())?.len();
    let start_offset = if byte_offset > file_len {
        0
    } else {
        byte_offset
    };
    file.seek(SeekFrom::Start(start_offset))
        .map_err(|e| e.to_string())?;

    let mut raw = Vec::new();
    file.take(MAX_SCAN_BYTES as u64)
        .read_to_end(&mut raw)
        .map_err(|e| e.to_string())?;

    let complete_len = match raw.iter().rposition(|&b| b == b'\n') {
        Some(pos) => pos + 1,
        None => 0,
    };
    let text = String::from_utf8_lossy(&raw[..complete_len]);

    let mut events_scanned = 0u64;
    let mut input_tokens = 0u64;
    let mut output_tokens = 0u64;
    let mut cached_tokens = 0u64;

    for line in text.lines() {
        if let Some(ev) = parse_structured_agent_line(adapter, line) {
            events_scanned += 1;
            input_tokens = input_tokens.saturating_add(ev.input_tokens);
            output_tokens = output_tokens.saturating_add(ev.output_tokens);
            cached_tokens = cached_tokens.saturating_add(ev.cached_tokens);
        }
    }

    let estimated_cost_usd =
        (input_tokens as f64 * 3.0 + output_tokens as f64 * 15.0 + cached_tokens as f64 * 0.30)
            / 1_000_000.0;

    Ok(TokenUsageSummary {
        next_byte_offset: start_offset.saturating_add(complete_len as u64),
        events_scanned,
        input_tokens,
        output_tokens,
        cached_tokens,
        estimated_cost_usd,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactionDecision {
    pub should_compact: bool,
    pub reason: String,
    pub preserve_prompt_cache: bool,
}

/// Evaluates whether a chat session should auto-compact based on token threshold and 1h prompt cache window.
pub fn evaluate_compaction(
    current_tokens: u64,
    token_threshold: u64,
    last_activity_age_secs: u64,
) -> CompactionDecision {
    let effective_threshold = token_threshold.max(16_000);
    if current_tokens >= effective_threshold {
        return CompactionDecision {
            should_compact: true,
            reason: format!(
                "context tokens ({current_tokens}) reached threshold ({effective_threshold})"
            ),
            preserve_prompt_cache: last_activity_age_secs < 3600,
        };
    }
    if last_activity_age_secs >= 3600 && current_tokens >= effective_threshold / 2 {
        return CompactionDecision {
            should_compact: true,
            reason: "prompt cache expired (>= 1h idle) with substantial context".to_owned(),
            preserve_prompt_cache: false,
        };
    }
    CompactionDecision {
        should_compact: false,
        reason: "within active context budget".to_owned(),
        preserve_prompt_cache: true,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSessionRecoveryCapsule {
    pub session_id: String,
    pub workspace_id: String,
    pub agent_id: String,
    pub turn_count: u32,
    pub summary_md: String,
    pub saved_at_ms: u64,
}

/// Cleans raw STT/dictation text with custom vocabulary replacements and filler normalization.
pub fn cleanup_dictation_text(raw: &str, custom_vocab: &[(String, String)]) -> String {
    let mut text = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    for (from, to) in custom_vocab {
        if !from.is_empty() {
            text = text.replace(from, to);
        }
    }
    text.trim().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn acp_catalog_has_22_dialects_and_13_quota_providers() {
        assert_eq!(acp_dialect_catalog().len(), 22);
        assert_eq!(TRACKED_QUOTA_PROVIDERS.len(), 13);
    }

    #[test]
    fn parses_structured_events_and_scans_byte_offset_incrementally_with_partial_line_safety() {
        let dir = std::env::temp_dir().join(format!("harpia-usage-{}", Uuid::new_v4()));
        assert!(std::fs::create_dir_all(&dir).is_ok());
        let file = dir.join("session.jsonl");
        let line1 = r#"{"type":"assistant","message":{"content":"Done","usage":{"input_tokens":1000,"output_tokens":200,"cache_read_input_tokens":500}}}"#;
        let partial_line2 = r#"{"method":"item/completed","params":{"delta":"ok""#;
        assert!(std::fs::write(&file, format!("{line1}\n{partial_line2}")).is_ok());

        let first = scan_transcript_usage_incremental(&file, "claude-stream-json", 0);
        assert!(first.is_ok());
        let Ok(s1) = first else { return };
        assert_eq!(s1.events_scanned, 1);
        assert_eq!(s1.input_tokens, 1000);
        assert_eq!(s1.output_tokens, 200);
        assert_eq!(s1.cached_tokens, 500);
        // Cursor must stop at the newline after line1, NOT consume partial_line2
        assert_eq!(s1.next_byte_offset, (line1.len() + 1) as u64);

        // Complete partial_line2 with trailing newline and resume from next_byte_offset
        let rest_of_line2 = r#","usage":{"prompt_tokens":500,"completion_tokens":100}}}"#;
        let mut completed = std::fs::read_to_string(&file).unwrap_or_default();
        completed.push_str(rest_of_line2);
        completed.push('\n');
        assert!(std::fs::write(&file, completed).is_ok());

        let second =
            scan_transcript_usage_incremental(&file, "codex-app-server", s1.next_byte_offset);
        assert!(second.is_ok());
        let Ok(s2) = second else { return };
        assert_eq!(s2.events_scanned, 1);
        assert_eq!(s2.input_tokens, 500);
        assert_eq!(s2.output_tokens, 100);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn compaction_and_dictation_cleanup_work() {
        assert!(!evaluate_compaction(10_000, 80_000, 120).should_compact);
        assert!(evaluate_compaction(85_000, 80_000, 120).should_compact);
        assert!(evaluate_compaction(45_000, 80_000, 3700).should_compact);

        let cleaned = cleanup_dictation_text(
            "  deploy   harpya   to  prod  ",
            &[("harpya".to_owned(), "Harpia".to_owned())],
        );
        assert_eq!(cleaned, "deploy Harpia to prod");
    }

    #[test]
    fn parses_claude_content_arrays_stream_deltas_and_codex_items() {
        let claude_arr = r#"{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"plan"},{"type":"text","text":"answer"},{"type":"tool_use","id":"t1"}]}}"#;
        let ev = parse_structured_agent_line("claude", claude_arr);
        assert!(ev.is_some());
        if let Some(ev) = ev {
            assert_eq!(ev.kind, "assistant");
            assert_eq!(ev.text.as_deref(), Some("answer"));
        }

        let claude_think = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"thinking":"reasoning step"}}}"#;
        let ev2 = parse_structured_agent_line("claude", claude_think);
        assert!(ev2.is_some());
        if let Some(ev2) = ev2 {
            assert_eq!(ev2.kind, "thinking");
            assert_eq!(ev2.text.as_deref(), Some("reasoning step"));
        }

        let claude_delta = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"text":"hello"}}}"#;
        let ev3 = parse_structured_agent_line("claude", claude_delta);
        assert!(ev3.is_some());
        if let Some(ev3) = ev3 {
            assert_eq!(ev3.kind, "stream_event");
            assert_eq!(ev3.text.as_deref(), Some("hello"));
        }

        let codex_reason = r#"{"type":"item.completed","item":{"type":"reasoning","text":"checking"},"usage":{"input_tokens":100,"output_tokens":20,"cached_input_tokens":40}}"#;
        let ev4 = parse_structured_agent_line("codex", codex_reason);
        assert!(ev4.is_some());
        if let Some(ev4) = ev4 {
            assert_eq!(ev4.kind, "thinking");
            assert_eq!(ev4.text.as_deref(), Some("checking"));
            assert_eq!(ev4.cached_tokens, 40);
        }

        assert!(parse_structured_agent_line("claude", "").is_none());
        assert!(parse_structured_agent_line("claude", "not json").is_none());
    }

    #[test]
    fn parses_antigravity_stream_json_and_workflow_logs_with_traversal_guard() {
        let init_line = r#"{"event":"init","conversation_id":"conv-123","init":{"model":"Gemini 4 Neon (Medium)","cwd":"/tmp/repo"}}"#;
        let init_ev = parse_structured_agent_line("antigravity", init_line);
        assert!(init_ev.is_some());
        let Some(init_ev) = init_ev else { return };
        assert_eq!(init_ev.kind, "session_init");
        assert_eq!(
            init_ev
                .data
                .as_ref()
                .and_then(|d| d.get("conversationId"))
                .and_then(|v| v.as_str()),
            Some("conv-123")
        );

        let wf_active = r#"{"event":"step_update","step_update":{"conversation_id":"conv-123","step_index":152,"state":"ACTIVE","step_type":"tool","tool_name":"run_workflow","tool_info":{"name":"run_workflow","parameters":{"Description":"Unified Plan","Script":"phase(\"Investigate\")\nphase(\"Plan\")\nphase(\"Review\")\nphase(\"Finalize\")\n"}}}}"#;
        let wf_start = parse_structured_agent_line("antigravity", wf_active);
        assert!(wf_start.is_some());
        let Some(wf_start) = wf_start else { return };
        assert_eq!(wf_start.kind, "workflow_start");
        assert!(wf_start.data.is_some());
        let Some(start_data) = wf_start.data else {
            return;
        };
        assert_eq!(start_data["callId"], "agy-step-152");
        assert_eq!(start_data["description"], "Unified Plan");
        assert_eq!(start_data["phases"].as_array().map(Vec::len), Some(4));
        assert_eq!(start_data["phases"][0]["name"], "Investigate");
        assert_eq!(start_data["phases"][0]["status"], "pending");

        let declared = extract_declared_workflow_phases(
            "phase(\"Investigate\")\n# phase('Ignored')\nphase(\n  'Plan'\n)\nphase(name=\"Review\")\nwith phase(title=f'Finalize'):\n    pass\nmy_phase(\"NotAPhase\")",
        );
        assert_eq!(declared, vec!["Investigate", "Plan", "Review", "Finalize"]);

        let mid_log = "\
- [phase] Investigate
- starting 4 investigators
- [agent:self] Identity & UserType Invariants: done (uuid-1): \"ok\"
- [agent:self] Email Ingestion & Candidates: done (uuid-2): \"ok\"
- [agent:self] Web/Mobile UX & Prod Cleanup: done (uuid-3): \"ok\"
- [agent:self] ManCo Billing Payee & Schema: running
";
        let parsed_mid = parse_antigravity_workflow_log(mid_log, &declared, false, false);
        assert_eq!(parsed_mid.current_phase.as_deref(), Some("Investigate"));
        assert_eq!(parsed_mid.phases.len(), 4);
        assert_eq!(parsed_mid.phases[0].status, "running");
        assert_eq!(parsed_mid.phases[1].status, "pending");
        assert_eq!(parsed_mid.phases[2].status, "pending");
        assert_eq!(parsed_mid.phases[3].status, "pending");
        assert_eq!(parsed_mid.agents.len(), 4);
        assert_eq!(parsed_mid.agents[3].state, "working");

        let wf_done_line = r#"{"event":"step_update","step_update":{"conversation_id":"conv-123","step_index":152,"state":"DONE","step_type":"tool","tool_name":"run_workflow","duration_seconds":12.5,"tool_info":{"name":"run_workflow","parameters":{"Description":"Unified Plan","Script":"phase(\"Investigate\")\nphase(\"Finalize\")"},"output":"Duration: 12s\nWorkflow \"Unified Plan\" completed.\nLogs:\n- [phase] Investigate\n- [agent:self] Worker A: done (a-1): \"A\"\n- [phase] Finalize\n- all set\nOutput:\n['A']"}}}"#;
        let wf_done = parse_structured_agent_line("antigravity", wf_done_line);
        assert!(wf_done.is_some());
        let Some(wf_done) = wf_done else { return };
        assert_eq!(wf_done.kind, "workflow_done");
        assert!(wf_done.data.is_some());
        let Some(done_data) = wf_done.data else {
            return;
        };
        assert_eq!(done_data["state"], "completed");
        assert_eq!(done_data["output"], "['A']");
        assert_eq!(done_data["phases"][0]["status"], "done");
        assert_eq!(done_data["phases"][1]["status"], "done");

        // Security negative control: path traversal conversation IDs must be rejected.
        assert!(
            resolve_antigravity_task_log_path_with_base(Path::new("/tmp"), "../etc", 3).is_none()
        );
        assert!(resolve_antigravity_task_log_path_with_base(Path::new("/tmp"), "a/b", 3).is_none());
        assert!(resolve_antigravity_task_log_path_with_base(Path::new("/tmp"), "", 3).is_none());
    }
}
