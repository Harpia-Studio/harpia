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
    let digest = hasher.finalize();
    let mut actual = String::with_capacity(digest.len() * 2);
    for b in digest {
        actual.push_str(&format!("{b:02x}"));
    }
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
        || cid == "."
        || cid.contains('/')
        || cid.contains('\\')
        || cid.contains(':')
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
/// supporting single-line and multi-line calls, positional or keyword (`name=`/`title=`/`label=`) args,
/// and `f`/`r`/`u` string prefixes while ignoring `#` comments.
pub fn extract_declared_workflow_phases(script: &str) -> Vec<String> {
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
        if abs > 0 {
            let prev = bytes[abs - 1];
            if prev.is_ascii_alphanumeric() || prev == b'_' {
                cursor = abs + "phase(".len();
                continue;
            }
        }
        let after_start = abs + "phase(".len();
        let mut s = uncommented[after_start..].trim_start();
        for kw in ["name", "title", "label"] {
            if let Some(rest_kw) = s.strip_prefix(kw) {
                let rest_eq = rest_kw.trim_start();
                if let Some(after_eq) = rest_eq.strip_prefix('=') {
                    s = after_eq.trim_start();
                    break;
                }
            }
        }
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
                let raw_name = inner[..end].trim();
                // Skip f-string interpolation templates like `f"Stage {i}"` so they never stick as permanently pending.
                if !raw_name.is_empty() && !raw_name.contains('{') {
                    let unescaped = raw_name.replace("\\\"", "\"").replace("\\'", "'");
                    if !unescaped.is_empty() && !phases.iter().any(|p| p == &unescaped) {
                        phases.push(unescaped);
                    }
                }
            }
        }
        cursor = after_start;
    }
    phases
}

/// Detects whether a `task-<step>.log` file has reached a terminal completed or failed state.
pub fn detect_workflow_log_terminal_state(raw: &str) -> (bool, bool) {
    let mut saw_output_header = false;
    let mut saw_completed_banner = false;
    let mut saw_failed = false;
    for raw_line in raw.lines() {
        let trimmed = raw_line.trim();
        if trimmed == "Output:" {
            saw_output_header = true;
            continue;
        }
        if trimmed.starts_with("Workflow \"") && trimmed.ends_with("completed.") {
            saw_completed_banner = true;
        }
        if (trimmed.starts_with("Workflow \"") && trimmed.ends_with("failed."))
            || trimmed.starts_with("Traceback (most recent call last):")
            || trimmed.starts_with("WorkflowError:")
        {
            saw_failed = true;
        }
    }
    if saw_failed {
        (false, true)
    } else if saw_completed_banner || saw_output_header {
        (true, false)
    } else {
        (false, false)
    }
}

fn normalize_workflow_agent_state(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "done" | "completed" | "success" | "succeeded" => "done",
        "failed" | "error" | "errored" => "failed",
        "cancelled" | "canceled" | "stopped" => "cancelled",
        _ => "working",
    }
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
/// Uses O(1) index maps and bounds retained log lines / agent result previews to keep memory flat.
pub fn parse_antigravity_workflow_log(
    raw: &str,
    declared_phases: &[String],
    is_done: bool,
    is_failed: bool,
) -> AntigravityWorkflowParsedLog {
    const MAX_RETAINED_LOGS: usize = 200;
    const MAX_RESULT_PREVIEW_BYTES: usize = 1024;

    let mut phases: Vec<AntigravityWorkflowPhase> =
        Vec::with_capacity(declared_phases.len().max(4));
    let mut phase_index: std::collections::HashMap<String, usize> =
        std::collections::HashMap::with_capacity(declared_phases.len().max(4));
    let mut agents: Vec<AntigravityWorkflowAgent> = Vec::new();
    let mut agent_index: std::collections::HashMap<(Option<String>, String), usize> =
        std::collections::HashMap::new();
    let mut logs: std::collections::VecDeque<String> = std::collections::VecDeque::new();
    let mut output_lines: Vec<&str> = Vec::new();
    let mut in_output = false;
    let mut active_phase_idx: Option<usize> = None;

    for raw_line in raw.lines() {
        if in_output {
            output_lines.push(raw_line);
            continue;
        }
        let trimmed = raw_line.trim();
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
                if let Some(prev_idx) = active_phase_idx
                    && let Some(prev) = phases.get_mut(prev_idx)
                    && prev.status == "running"
                {
                    prev.status = "done".to_owned();
                }
                if let Some(&existing_idx) = phase_index.get(phase_name) {
                    if let Some(existing) = phases.get_mut(existing_idx) {
                        existing.status = "running".to_owned();
                    }
                    active_phase_idx = Some(existing_idx);
                } else {
                    let idx = phases.len();
                    let name_owned = phase_name.to_owned();
                    phase_index.insert(name_owned.clone(), idx);
                    phases.push(AntigravityWorkflowPhase {
                        name: name_owned,
                        status: "running".to_owned(),
                        logs: Vec::new(),
                        agents: Vec::new(),
                    });
                    active_phase_idx = Some(idx);
                }
            }
            continue;
        }

        let current_phase_name = active_phase_idx
            .and_then(|i| phases.get(i))
            .map(|p| p.name.as_str());
        if let Some(mut agent_entry) = parse_workflow_agent_line(entry, current_phase_name) {
            if let Some(ref mut res) = agent_entry.result
                && res.len() > MAX_RESULT_PREVIEW_BYTES
            {
                let cut = res.floor_char_boundary(MAX_RESULT_PREVIEW_BYTES);
                res.truncate(cut);
                res.push('…');
            }
            let key = agent_entry
                .conversation_id
                .clone()
                .map(|cid| (None, cid))
                .unwrap_or_else(|| (agent_entry.phase.clone(), agent_entry.role.clone()));
            if let Some(&idx) = agent_index.get(&key) {
                if let Some(slot) = agents.get_mut(idx) {
                    *slot = agent_entry.clone();
                }
            } else {
                let idx = agents.len();
                agent_index.insert(key, idx);
                agents.push(agent_entry.clone());
            }
            if let Some(p_idx) = active_phase_idx
                && let Some(phase) = phases.get_mut(p_idx)
            {
                let match_existing = phase.agents.iter_mut().find(|a| {
                    if let (Some(c1), Some(c2)) = (
                        a.conversation_id.as_deref(),
                        agent_entry.conversation_id.as_deref(),
                    ) {
                        c1 == c2
                    } else {
                        a.role == agent_entry.role
                    }
                });
                if let Some(existing) = match_existing {
                    *existing = agent_entry;
                } else {
                    phase.agents.push(agent_entry);
                }
            }
            continue;
        }

        let log_owned = entry.to_owned();
        if logs.len() >= MAX_RETAINED_LOGS {
            logs.pop_front();
        }
        logs.push_back(log_owned.clone());
        if let Some(p_idx) = active_phase_idx
            && let Some(phase) = phases.get_mut(p_idx)
        {
            if phase.logs.len() >= MAX_RETAINED_LOGS {
                phase.logs.remove(0);
            }
            phase.logs.push(log_owned);
        }
    }

    // Settle the last observed phase if the workflow has ended.
    let current_phase = active_phase_idx
        .and_then(|i| phases.get(i))
        .map(|p| p.name.clone());
    if (is_done || is_failed)
        && let Some(p_idx) = active_phase_idx
        && let Some(last) = phases.get_mut(p_idx)
    {
        last.status = if is_failed {
            "failed".to_owned()
        } else {
            "done".to_owned()
        };
    }

    // Append any declared phases from the Python script that have not started yet.
    for declared in declared_phases {
        if !phase_index.contains_key(declared.as_str()) {
            let idx = phases.len();
            phase_index.insert(declared.clone(), idx);
            phases.push(AntigravityWorkflowPhase {
                name: declared.clone(),
                status: "pending".to_owned(),
                logs: Vec::new(),
                agents: Vec::new(),
            });
        }
    }

    let output = if output_lines.is_empty() {
        None
    } else {
        let joined = output_lines.join("\n");
        let trimmed = joined.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_owned())
        }
    };

    AntigravityWorkflowParsedLog {
        current_phase,
        phases,
        agents,
        logs: logs.into_iter().collect(),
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
                let text = su
                    .get("text_delta")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);
                return Some(NormalizedAgentEvent {
                    adapter: adapter.to_owned(),
                    kind: "text".to_owned(),
                    text,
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
                            "rawOutput": truncate_tool_output(raw_output),
                            "logPath": log_path,
                        })),
                    });
                }

                // Generic Antigravity tool call
                let output = tool_info
                    .and_then(|t| t.get("output"))
                    .and_then(|v| v.as_str())
                    .map(truncate_tool_output);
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
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            Some(NormalizedAgentEvent {
                adapter: adapter.to_owned(),
                kind: "turn_result".to_owned(),
                text: None,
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

fn parse_gemini_cli_stream_event(
    adapter: &str,
    val: &serde_json::Value,
) -> Option<NormalizedAgentEvent> {
    let ev_type = val.get("type").and_then(|v| v.as_str())?;
    match ev_type {
        "init" => {
            let session_id = val
                .get("session_id")
                .or_else(|| val.get("sessionId"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_owned();
            let model = val
                .get("model")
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
                    "conversationId": session_id,
                    "model": model,
                })),
            })
        }
        "message" => {
            let role = val
                .get("role")
                .and_then(|v| v.as_str())
                .unwrap_or("assistant");
            if role.eq_ignore_ascii_case("user") {
                return Some(NormalizedAgentEvent {
                    adapter: adapter.to_owned(),
                    kind: "step_ignored".to_owned(),
                    text: None,
                    input_tokens: 0,
                    output_tokens: 0,
                    cached_tokens: 0,
                    data: None,
                });
            }
            let content = val
                .get("content")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let is_thinking = role.eq_ignore_ascii_case("thought")
                || role.eq_ignore_ascii_case("thinking")
                || val.get("thought").and_then(|v| v.as_bool()) == Some(true);
            Some(NormalizedAgentEvent {
                adapter: adapter.to_owned(),
                kind: if is_thinking {
                    "thinking".to_owned()
                } else {
                    "text".to_owned()
                },
                text: content,
                input_tokens: 0,
                output_tokens: 0,
                cached_tokens: 0,
                data: None,
            })
        }
        "tool_use" => {
            let tool_name = val
                .get("tool_name")
                .or_else(|| val.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or("tool");
            let call_id = val
                .get("tool_id")
                .or_else(|| val.get("id"))
                .and_then(|v| v.as_str())
                .unwrap_or("gemini-tool")
                .to_owned();
            let parameters = val
                .get("parameters")
                .or_else(|| val.get("args"))
                .cloned()
                .unwrap_or_else(|| serde_json::json!({}));
            Some(NormalizedAgentEvent {
                adapter: adapter.to_owned(),
                kind: "tool_call_start".to_owned(),
                text: None,
                input_tokens: 0,
                output_tokens: 0,
                cached_tokens: 0,
                data: Some(serde_json::json!({
                    "callId": call_id,
                    "name": tool_name,
                    "input": parameters,
                })),
            })
        }
        "tool_result" => {
            let call_id = val
                .get("tool_id")
                .or_else(|| val.get("id"))
                .and_then(|v| v.as_str())
                .unwrap_or("gemini-tool")
                .to_owned();
            let status = val
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("success");
            let is_error =
                status.eq_ignore_ascii_case("error") || status.eq_ignore_ascii_case("failed");
            let output = val
                .get("output")
                .and_then(|v| v.as_str())
                .map(truncate_tool_output)
                .or_else(|| {
                    val.get("error")
                        .and_then(|e| e.get("message").or(Some(e)))
                        .and_then(|v| v.as_str())
                        .map(truncate_tool_output)
                });
            Some(NormalizedAgentEvent {
                adapter: adapter.to_owned(),
                kind: if is_error {
                    "tool_call_error".to_owned()
                } else {
                    "tool_call_done".to_owned()
                },
                text: None,
                input_tokens: 0,
                output_tokens: 0,
                cached_tokens: 0,
                data: Some(serde_json::json!({
                    "callId": call_id,
                    "name": val.get("tool_name").and_then(|v| v.as_str()).unwrap_or("tool"),
                    "output": output,
                    "isError": is_error,
                })),
            })
        }
        "error" => {
            let msg = val
                .get("message")
                .or_else(|| val.get("error").and_then(|e| e.get("message")))
                .and_then(|v| v.as_str())
                .unwrap_or("Gemini CLI error")
                .to_owned();
            Some(NormalizedAgentEvent {
                adapter: adapter.to_owned(),
                kind: "turn_error".to_owned(),
                text: Some(msg),
                input_tokens: 0,
                output_tokens: 0,
                cached_tokens: 0,
                data: None,
            })
        }
        "result" => {
            let status = val
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("success");
            let stats = val.get("stats");
            let input_tokens = stats
                .and_then(|s| s.get("input_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let output_tokens = stats
                .and_then(|s| s.get("output_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let cached_tokens = stats
                .and_then(|s| s.get("cached").or_else(|| s.get("cached_tokens")))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            if status.eq_ignore_ascii_case("error") {
                let err = val
                    .get("error")
                    .and_then(|e| e.get("message").or(Some(e)))
                    .and_then(|v| v.as_str())
                    .unwrap_or("Gemini CLI turn failed")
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
            Some(NormalizedAgentEvent {
                adapter: adapter.to_owned(),
                kind: "turn_result".to_owned(),
                text: None,
                input_tokens,
                output_tokens,
                cached_tokens,
                data: Some(serde_json::json!({
                    "status": status,
                    "durationMs": stats.and_then(|s| s.get("duration_ms")).and_then(|v| v.as_u64()),
                })),
            })
        }
        _ => None,
    }
}

const MAX_TOOL_OUTPUT_BYTES: usize = 64 * 1024;

/// Truncates a tool output string to `MAX_TOOL_OUTPUT_BYTES` on a valid UTF-8 boundary
/// before serializing over IPC/WebSocket so huge command outputs never stall the UI.
pub fn truncate_tool_output(raw: &str) -> String {
    if raw.len() <= MAX_TOOL_OUTPUT_BYTES {
        return raw.to_owned();
    }
    let cut = raw.floor_char_boundary(MAX_TOOL_OUTPUT_BYTES);
    let mut out = String::with_capacity(cut + 64);
    out.push_str(&raw[..cut]);
    out.push_str(&format!("\n… (truncated, {} bytes total)", raw.len()));
    out
}

fn parse_claude_stream_event(
    adapter: &str,
    val: &serde_json::Value,
) -> Option<NormalizedAgentEvent> {
    let ev_type = val.get("type").and_then(|v| v.as_str())?;
    match ev_type {
        "system" => {
            let subtype = val.get("subtype").and_then(|v| v.as_str()).unwrap_or("");
            if subtype == "init" {
                let session_id = val
                    .get("session_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_owned();
                return Some(NormalizedAgentEvent {
                    adapter: adapter.to_owned(),
                    kind: "session_init".to_owned(),
                    text: None,
                    input_tokens: 0,
                    output_tokens: 0,
                    cached_tokens: 0,
                    data: Some(serde_json::json!({
                        "conversationId": session_id,
                        "model": val.get("model").and_then(|v| v.as_str()),
                        "cwd": val.get("cwd").and_then(|v| v.as_str()),
                    })),
                });
            }
            None
        }
        "assistant" => {
            let arr = val
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_array())?;
            let tool_calls: Vec<serde_json::Value> = arr
                .iter()
                .filter(|item| item.get("type").and_then(|v| v.as_str()) == Some("tool_use"))
                .filter_map(|item| {
                    let name = item.get("name").and_then(|v| v.as_str())?;
                    let call_id = item
                        .get("id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("claude-tool");
                    let input = item
                        .get("input")
                        .cloned()
                        .unwrap_or_else(|| serde_json::json!({}));
                    Some(serde_json::json!({
                        "callId": call_id,
                        "name": name,
                        "input": input,
                    }))
                })
                .collect();
            if tool_calls.is_empty() {
                return None;
            }
            let text_parts: Vec<&str> = arr
                .iter()
                .filter(|item| item.get("type").and_then(|v| v.as_str()) == Some("text"))
                .filter_map(|item| item.get("text").and_then(|v| v.as_str()))
                .collect();
            let text = if text_parts.is_empty() {
                None
            } else {
                Some(text_parts.join("\n"))
            };
            let usage = val.get("message").and_then(|m| m.get("usage"));
            let input_tokens = usage
                .and_then(|u| u.get("input_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let output_tokens = usage
                .and_then(|u| u.get("output_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let cached_tokens = usage
                .and_then(|u| u.get("cache_read_input_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            Some(NormalizedAgentEvent {
                adapter: adapter.to_owned(),
                kind: if text.is_some() {
                    "assistant".to_owned()
                } else {
                    "tool_calls_batch".to_owned()
                },
                text,
                input_tokens,
                output_tokens,
                cached_tokens,
                data: Some(serde_json::json!({ "toolCalls": tool_calls })),
            })
        }
        "user" => {
            let arr = val
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_array())?;
            let results: Vec<serde_json::Value> = arr
                .iter()
                .filter(|item| item.get("type").and_then(|v| v.as_str()) == Some("tool_result"))
                .map(|item| {
                    let call_id = item
                        .get("tool_use_id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("claude-tool");
                    let is_error = item
                        .get("is_error")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    let raw_out = match item.get("content") {
                        Some(serde_json::Value::String(s)) => s.clone(),
                        Some(serde_json::Value::Array(parts)) => parts
                            .iter()
                            .filter_map(|p| p.get("text").and_then(|t| t.as_str()))
                            .collect::<Vec<_>>()
                            .join("\n"),
                        _ => String::new(),
                    };
                    serde_json::json!({
                        "callId": call_id,
                        "output": truncate_tool_output(&raw_out),
                        "isError": is_error,
                    })
                })
                .collect();
            if results.is_empty() {
                return None;
            }
            Some(NormalizedAgentEvent {
                adapter: adapter.to_owned(),
                kind: "tool_results_batch".to_owned(),
                text: None,
                input_tokens: 0,
                output_tokens: 0,
                cached_tokens: 0,
                data: Some(serde_json::json!({ "results": results })),
            })
        }
        "result" => {
            let is_error = val
                .get("is_error")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
                || val
                    .get("subtype")
                    .and_then(|v| v.as_str())
                    .is_some_and(|s| s.eq_ignore_ascii_case("error"));
            let usage = val.get("usage");
            let input_tokens = usage
                .and_then(|u| u.get("input_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let output_tokens = usage
                .and_then(|u| u.get("output_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let cached_tokens = usage
                .and_then(|u| u.get("cache_read_input_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let final_text = val
                .get("result")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            if is_error {
                return Some(NormalizedAgentEvent {
                    adapter: adapter.to_owned(),
                    kind: "turn_error".to_owned(),
                    text: Some(final_text.unwrap_or_else(|| "Claude turn failed".to_owned())),
                    input_tokens,
                    output_tokens,
                    cached_tokens,
                    data: None,
                });
            }
            Some(NormalizedAgentEvent {
                adapter: adapter.to_owned(),
                kind: "turn_result".to_owned(),
                text: None,
                input_tokens,
                output_tokens,
                cached_tokens,
                data: Some(serde_json::json!({
                    "conversationId": val.get("session_id").and_then(|v| v.as_str()),
                    "finalText": final_text,
                })),
            })
        }
        _ => None,
    }
}

fn parse_codex_stream_event(
    adapter: &str,
    val: &serde_json::Value,
) -> Option<NormalizedAgentEvent> {
    let ev_type = val.get("type").and_then(|v| v.as_str())?;
    match ev_type {
        "thread.started" => {
            let thread_id = val
                .get("thread_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_owned();
            Some(NormalizedAgentEvent {
                adapter: adapter.to_owned(),
                kind: "session_init".to_owned(),
                text: None,
                input_tokens: 0,
                output_tokens: 0,
                cached_tokens: 0,
                data: Some(serde_json::json!({ "conversationId": thread_id })),
            })
        }
        "item.started" | "item.updated" | "item.completed" => {
            let item = val.get("item")?;
            let item_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if item_type == "command_execution"
                || item_type == "mcp_tool_call"
                || item_type == "file_change"
            {
                let call_id = item
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("codex-item")
                    .to_owned();
                let name = match item_type {
                    "command_execution" => "exec".to_owned(),
                    "file_change" => "edit_file".to_owned(),
                    _ => item
                        .get("tool")
                        .and_then(|v| v.as_str())
                        .unwrap_or("mcp_tool_call")
                        .to_owned(),
                };
                let input = match item_type {
                    "command_execution" => serde_json::json!({
                        "command": item.get("command").and_then(|v| v.as_str()).unwrap_or(""),
                    }),
                    "file_change" => serde_json::json!({
                        "changes": item.get("changes").cloned().unwrap_or_else(|| serde_json::json!([])),
                    }),
                    _ => item
                        .get("arguments")
                        .cloned()
                        .unwrap_or_else(|| serde_json::json!({})),
                };
                let is_done = ev_type == "item.completed";
                let exit_code = item.get("exit_code").and_then(|v| v.as_i64());
                let is_error = is_done
                    && (exit_code.is_some_and(|c| c != 0)
                        || item.get("status").and_then(|v| v.as_str()) == Some("failed"));
                let output = item
                    .get("aggregated_output")
                    .or_else(|| item.get("result"))
                    .and_then(|v| v.as_str())
                    .map(truncate_tool_output);
                return Some(NormalizedAgentEvent {
                    adapter: adapter.to_owned(),
                    kind: if !is_done {
                        "tool_call_start".to_owned()
                    } else if is_error {
                        "tool_call_error".to_owned()
                    } else {
                        "tool_call_done".to_owned()
                    },
                    text: None,
                    input_tokens: 0,
                    output_tokens: 0,
                    cached_tokens: 0,
                    data: Some(serde_json::json!({
                        "callId": call_id,
                        "name": name,
                        "input": input,
                        "output": output,
                        "isError": is_error,
                    })),
                });
            }
            None
        }
        "turn.completed" => {
            let usage = val.get("usage");
            let input_tokens = usage
                .and_then(|u| u.get("input_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let output_tokens = usage
                .and_then(|u| u.get("output_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let cached_tokens = usage
                .and_then(|u| u.get("cached_input_tokens"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            Some(NormalizedAgentEvent {
                adapter: adapter.to_owned(),
                kind: "turn_result".to_owned(),
                text: None,
                input_tokens,
                output_tokens,
                cached_tokens,
                data: None,
            })
        }
        "turn.failed" | "error" => {
            let msg = val
                .get("error")
                .and_then(|e| e.get("message").or(Some(e)))
                .or_else(|| val.get("message"))
                .and_then(|v| v.as_str())
                .unwrap_or("Codex turn failed")
                .to_owned();
            // Transient Codex stream retries emit {"type":"error","message":"Reconnecting... 1/5"};
            // ignore them so we don't prematurely terminate the active turn while Codex retries.
            if ev_type == "error" && msg.to_ascii_lowercase().starts_with("reconnecting") {
                return Some(NormalizedAgentEvent {
                    adapter: adapter.to_owned(),
                    kind: "step_ignored".to_owned(),
                    text: None,
                    input_tokens: 0,
                    output_tokens: 0,
                    cached_tokens: 0,
                    data: None,
                });
            }
            Some(NormalizedAgentEvent {
                adapter: adapter.to_owned(),
                kind: "turn_error".to_owned(),
                text: Some(msg),
                input_tokens: 0,
                output_tokens: 0,
                cached_tokens: 0,
                data: None,
            })
        }
        _ => None,
    }
}

/// Parses structured JSONL lines from `claude` stream-json, `codex` App-Server, `antigravity` stream-json, `gemini` stream-json, or `pi` JSONL-RPC.
pub fn parse_structured_agent_line(adapter: &str, line: &str) -> Option<NormalizedAgentEvent> {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    let val: serde_json::Value = serde_json::from_str(trimmed).ok()?;
    if adapter == "gemini"
        && let Some(gem_ev) = parse_gemini_cli_stream_event(adapter, &val)
    {
        return Some(gem_ev);
    }
    if adapter == "claude"
        && let Some(cl_ev) = parse_claude_stream_event(adapter, &val)
    {
        return Some(cl_ev);
    }
    if adapter == "codex"
        && let Some(cx_ev) = parse_codex_stream_event(adapter, &val)
    {
        return Some(cx_ev);
    }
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
            "phase(\"Investigate\")\n# phase('Ignored')\nphase('Plan')\nphase(\"Review\")\nphase(\"Finalize\")",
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

        // Real 4-phase Portuguese task-10.log regression + terminal detection
        let real_log = "\
- [phase] Etapa 1: Descoberta
- Iniciando descoberta básica do repositório prumo...
- [agent:self] Descobrir arquivos: done (3f04a6e1): [\"README.md\"]
- [phase] Etapa 2: Análise em Paralelo
- [agent:self] Analisar [\"README.md\"]: done (67ebab76): \"Resumo do README\"
- [phase] Etapa 3: Síntese
- [agent:self] Sintetizar achados: done (a6028c98): \"Síntese\"
- [phase] Etapa 4: Revisão Final
- [agent:self] Revisão final: done (93f339bf): \"Veredito\"
Output:
Veredito final revisado.
";
        assert_eq!(detect_workflow_log_terminal_state(real_log), (true, false));
        let parsed_real = parse_antigravity_workflow_log(real_log, &[], true, false);
        assert_eq!(parsed_real.phases.len(), 4);
        assert!(parsed_real.phases.iter().all(|p| p.status == "done"));
        assert_eq!(parsed_real.agents.len(), 4);
        assert_eq!(
            parsed_real.output.as_deref(),
            Some("Veredito final revisado.")
        );
    }

    #[test]
    fn workflow_parser_handles_edge_cases_failures_and_large_log_performance() {
        // 1. Multiline, keyword arg, f-string, and escaped quote phase extraction
        let complex_script = r#"
# phase("Commented Out")
my_phase("Not A Phase")
phase(
    name="Phase 1: Init"
)
phase(title=f'Phase 2: Parallel')
phase("Phase 3: \"Quoted\"")
"#;
        assert_eq!(
            extract_declared_workflow_phases(complex_script),
            vec!["Phase 1: Init", "Phase 2: Parallel", r#"Phase 3: "Quoted""#]
        );

        // 2. No-phase workflow (agents + logs only) and failure transition in place
        let no_phase_fail = "\
- starting standalone worker
- [agent:research] Deep Audit: running (cid-9)
- [agent:research] Deep Audit: failed (cid-9): timeout exceeded
Traceback (most recent call last):
  File \"wf.py\", line 4
WorkflowError: agent failed
";
        assert_eq!(
            detect_workflow_log_terminal_state(no_phase_fail),
            (false, true)
        );
        let parsed_fail = parse_antigravity_workflow_log(no_phase_fail, &[], false, true);
        assert!(parsed_fail.phases.is_empty());
        assert_eq!(parsed_fail.agents.len(), 1);
        assert_eq!(parsed_fail.agents[0].state, "failed");
        assert_eq!(
            parsed_fail.agents[0].result.as_deref(),
            Some("timeout exceeded")
        );

        // 3. In-progress log is non-terminal
        assert_eq!(
            detect_workflow_log_terminal_state("- [phase] Step 1\n- working\n"),
            (false, false)
        );

        // 4. Performance stress: 10 phases x 5 agents + 500 log lines parsed 50 times
        let mut big_log = String::with_capacity(64 * 1024);
        for p in 1..=10 {
            big_log.push_str(&format!("- [phase] Phase {p}\n"));
            for l in 1..=50 {
                big_log.push_str(&format!("- phase {p} progress line {l}\n"));
            }
            for a in 1..=5 {
                big_log.push_str(&format!(
                    "- [agent:self] Worker {p}-{a}: done (u-{p}-{a}): \"result {p}-{a}\"\n"
                ));
            }
        }
        big_log.push_str("Output:\nALL_OK\n");

        let start = std::time::Instant::now();
        for _ in 0..50 {
            let parsed = parse_antigravity_workflow_log(&big_log, &[], true, false);
            assert_eq!(parsed.phases.len(), 10);
            assert_eq!(parsed.agents.len(), 50);
            assert_eq!(parsed.logs.len(), 200); // bounded to latest 200 lines for flat memory
            assert_eq!(parsed.output.as_deref(), Some("ALL_OK"));
        }
        let elapsed = start.elapsed();
        assert!(
            elapsed < std::time::Duration::from_millis(500),
            "50 parses of 500-line/50-agent log took too long: {elapsed:?}"
        );
    }

    #[test]
    fn parses_gemini_cli_stream_json_events() {
        let init = r#"{"type":"init","session_id":"gem-sess-1","model":"gemini-2.5-pro"}"#;
        let ev_init = parse_structured_agent_line("gemini", init);
        assert!(ev_init.is_some());
        if let Some(ev) = ev_init {
            assert_eq!(ev.kind, "session_init");
            assert_eq!(
                ev.data
                    .as_ref()
                    .and_then(|d| d.get("conversationId"))
                    .and_then(|v| v.as_str()),
                Some("gem-sess-1")
            );
        }

        let user_echo = r#"{"type":"message","role":"user","content":"hi"}"#;
        let ev_user = parse_structured_agent_line("gemini", user_echo);
        assert_eq!(ev_user.map(|e| e.kind).as_deref(), Some("step_ignored"));

        let asst_msg = r#"{"type":"message","role":"assistant","content":"Hello","delta":true}"#;
        let ev_msg = parse_structured_agent_line("gemini", asst_msg);
        assert_eq!(ev_msg.as_ref().map(|e| e.kind.as_str()), Some("text"));
        assert_eq!(ev_msg.and_then(|e| e.text).as_deref(), Some("Hello"));

        let tool_use = r#"{"type":"tool_use","tool_name":"google_web_search","tool_id":"t-1","parameters":{"query":"harpia"}}"#;
        let ev_tu = parse_structured_agent_line("gemini", tool_use);
        assert_eq!(
            ev_tu.as_ref().map(|e| e.kind.as_str()),
            Some("tool_call_start")
        );

        let tool_res =
            r#"{"type":"tool_result","tool_id":"t-1","status":"success","output":"3 results"}"#;
        let ev_tr = parse_structured_agent_line("gemini", tool_res);
        assert_eq!(
            ev_tr.as_ref().map(|e| e.kind.as_str()),
            Some("tool_call_done")
        );

        let result_line = r#"{"type":"result","status":"success","stats":{"input_tokens":1200,"output_tokens":300,"cached":400,"duration_ms":950}}"#;
        let ev_res = parse_structured_agent_line("gemini", result_line);
        assert!(ev_res.is_some());
        if let Some(ev) = ev_res {
            assert_eq!(ev.kind, "turn_result");
            assert_eq!(ev.input_tokens, 1200);
            assert_eq!(ev.output_tokens, 300);
            assert_eq!(ev.cached_tokens, 400);
        }
    }

    #[test]
    fn parses_claude_and_codex_stream_events_and_truncates_large_tool_outputs() {
        // Claude system/init
        let claude_init = r#"{"type":"system","subtype":"init","session_id":"cl-42","model":"claude-sonnet-4-5"}"#;
        let ev_ci = parse_structured_agent_line("claude", claude_init);
        assert_eq!(
            ev_ci.as_ref().map(|e| e.kind.as_str()),
            Some("session_init")
        );
        assert_eq!(
            ev_ci
                .and_then(|e| e.data)
                .and_then(|d| d
                    .get("conversationId")
                    .and_then(|v| v.as_str())
                    .map(ToOwned::to_owned))
                .as_deref(),
            Some("cl-42")
        );

        // Claude assistant with named tool_use + text
        let claude_tu = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Checking"},{"type":"tool_use","id":"tu-1","name":"Read","input":{"file_path":"a.rs"}}],"usage":{"input_tokens":500,"output_tokens":60,"cache_read_input_tokens":100}}}"#;
        let ev_tu = parse_structured_agent_line("claude", claude_tu);
        assert_eq!(ev_tu.as_ref().map(|e| e.kind.as_str()), Some("assistant"));
        assert_eq!(
            ev_tu.as_ref().and_then(|e| e.text.as_deref()),
            Some("Checking")
        );
        assert_eq!(
            ev_tu
                .as_ref()
                .and_then(|e| e.data.as_ref())
                .and_then(|d| d.get("toolCalls"))
                .and_then(|v| v.as_array())
                .map(Vec::len),
            Some(1)
        );

        // Claude user tool_result with >64KB output must be truncated safely
        let huge = "x".repeat(80 * 1024);
        let claude_tr = serde_json::json!({
            "type": "user",
            "message": {
                "content": [{ "type": "tool_result", "tool_use_id": "tu-1", "content": huge, "is_error": false }]
            }
        })
        .to_string();
        let ev_tr = parse_structured_agent_line("claude", &claude_tr);
        assert_eq!(
            ev_tr.as_ref().map(|e| e.kind.as_str()),
            Some("tool_results_batch")
        );
        let truncated_out = ev_tr
            .and_then(|e| e.data)
            .and_then(|d| d["results"][0]["output"].as_str().map(ToOwned::to_owned))
            .unwrap_or_default();
        assert!(truncated_out.len() < 70 * 1024);
        assert!(truncated_out.contains("truncated"));

        // Codex thread.started + command_execution + turn.completed
        let cx_init = r#"{"type":"thread.started","thread_id":"thr-9"}"#;
        assert_eq!(
            parse_structured_agent_line("codex", cx_init)
                .map(|e| e.kind)
                .as_deref(),
            Some("session_init")
        );
        let cx_cmd_start = r#"{"type":"item.started","item":{"id":"cmd-1","type":"command_execution","command":"cargo test"}}"#;
        assert_eq!(
            parse_structured_agent_line("codex", cx_cmd_start)
                .map(|e| e.kind)
                .as_deref(),
            Some("tool_call_start")
        );
        let cx_cmd_done = r#"{"type":"item.completed","item":{"id":"cmd-1","type":"command_execution","command":"cargo test","exit_code":0,"aggregated_output":"ok"}}"#;
        assert_eq!(
            parse_structured_agent_line("codex", cx_cmd_done)
                .map(|e| e.kind)
                .as_deref(),
            Some("tool_call_done")
        );
        let cx_turn_done = r#"{"type":"turn.completed","usage":{"input_tokens":800,"output_tokens":90,"cached_input_tokens":200}}"#;
        let ev_td = parse_structured_agent_line("codex", cx_turn_done);
        assert_eq!(ev_td.as_ref().map(|e| e.kind.as_str()), Some("turn_result"));
        assert_eq!(ev_td.as_ref().map(|e| e.cached_tokens), Some(200));
    }
}
