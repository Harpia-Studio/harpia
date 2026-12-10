use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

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
}

/// Parses structured JSONL lines from `claude` stream-json, `codex` App-Server, or `pi` JSONL-RPC.
pub fn parse_structured_agent_line(adapter: &str, line: &str) -> Option<NormalizedAgentEvent> {
    let val: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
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
}
