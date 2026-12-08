use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

use crate::agent_runtime::{NormalizedAgentEvent, parse_structured_agent_line};

/// ACP JSON-RPC 2.0 request envelope for stdio/socket agent servers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AcpJsonRpcRequest {
    pub jsonrpc: String,
    pub id: u64,
    pub method: String,
    pub params: serde_json::Value,
}

pub fn build_acp_jsonrpc_request(
    id: u64,
    method: &str,
    params: serde_json::Value,
) -> Result<AcpJsonRpcRequest, String> {
    let trimmed = method.trim();
    if trimmed.is_empty() || trimmed.contains('\n') || trimmed.contains('\r') {
        return Err("invalid ACP JSON-RPC method name".to_owned());
    }
    Ok(AcpJsonRpcRequest {
        jsonrpc: "2.0".to_owned(),
        id,
        method: trimmed.to_owned(),
        params,
    })
}

/// Parses OSC 7501 (`terminal.program-status.v1`) payloads emitted by agent hooks/CLIs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Osc7501ProgramStatus {
    pub state: String,
    pub detail: Option<String>,
}

pub fn parse_osc_7501_payload(raw: &str) -> Option<Osc7501ProgramStatus> {
    let body = raw.strip_prefix("\x1b]7501;")?;
    let trimmed = body
        .trim_end_matches('\x07')
        .trim_end_matches("\x1b\\")
        .trim();
    if trimmed.is_empty() || trimmed == "?" {
        return None;
    }
    let mut parts = trimmed.splitn(2, ';');
    let state = parts.next()?.trim();
    if state.is_empty() {
        return None;
    }
    let detail = parts
        .next()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    Some(Osc7501ProgramStatus {
        state: state.to_owned(),
        detail,
    })
}

/// Pricing table (USD per 1M tokens) for cost attribution.
pub fn estimate_model_cost_usd(
    provider: &str,
    input_tokens: u64,
    output_tokens: u64,
    cache_read_tokens: u64,
) -> f64 {
    let (in_rate, out_rate, cache_rate) = match provider.to_ascii_lowercase().as_str() {
        "claude" => (3.0, 15.0, 0.30),
        "codex" | "openai" => (2.5, 10.0, 0.25),
        "gemini" => (1.25, 5.0, 0.125),
        "grok" => (2.0, 10.0, 0.20),
        "deepseek" => (0.27, 1.10, 0.07),
        _ => (1.5, 6.0, 0.15),
    };
    (input_tokens as f64 / 1_000_000.0) * in_rate
        + (output_tokens as f64 / 1_000_000.0) * out_rate
        + (cache_read_tokens as f64 / 1_000_000.0) * cache_rate
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUsageBucket {
    pub provider: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub estimated_cost_usd: f64,
    pub turns: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitWindow {
    pub provider: String,
    pub account_id: Option<String>,
    pub remaining_pct: u8,
    pub reset_at_ms: Option<u64>,
    pub retry_after_secs: Option<u64>,
    pub limited: bool,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentHookInstallPlan {
    pub agent_id: String,
    pub config_path_hint: String,
    pub hook_events: Vec<String>,
    pub loopback_endpoint: String,
}

pub fn build_agent_hook_install_plan(agent_id: &str, loopback_port: u16) -> AgentHookInstallPlan {
    let norm = agent_id.trim().to_ascii_lowercase();
    let config_path_hint = match norm.as_str() {
        "claude" => "~/.claude/settings.json",
        "codex" => "~/.codex/config.toml",
        "gemini" => "~/.gemini/settings.json",
        "cursor" => "~/.cursor/hooks.json",
        "opencode" | "opencode2" => "~/.config/opencode/plugins/harpia-hooks.js",
        _ => "~/.agents/harpia-hooks.json",
    };
    AgentHookInstallPlan {
        agent_id: norm,
        config_path_hint: config_path_hint.to_owned(),
        hook_events: vec![
            "PreToolUse".to_owned(),
            "PostToolUse".to_owned(),
            "Notification".to_owned(),
            "Stop".to_owned(),
        ],
        loopback_endpoint: format!("http://127.0.0.1:{loopback_port}/api/hooks/agent"),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveAgentRunInfo {
    pub session_id: String,
    pub agent_id: String,
    pub pid: u32,
    pub started_at_ms: u64,
}

pub struct StructuredTurnRequest<'a> {
    pub session_id: &'a str,
    pub agent_id: &'a str,
    pub program: &'a str,
    pub args: &'a [String],
    pub cwd: &'a Path,
    pub env_vars: &'a [(String, String)],
}

struct RunningChild {
    info: ActiveAgentRunInfo,
    child: Arc<Mutex<Child>>,
}

/// Supervises live structured agent subprocesses, parses JSONL streams, and tracks usage/rate-limits.
#[derive(Default)]
pub struct AgentProcessSupervisor {
    active: Mutex<HashMap<String, RunningChild>>,
    usage: Mutex<HashMap<String, ProviderUsageBucket>>,
    rate_limits: Mutex<HashMap<String, RateLimitWindow>>,
}

impl AgentProcessSupervisor {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn list_active(&self) -> Vec<ActiveAgentRunInfo> {
        self.active
            .lock()
            .map(|g| g.values().map(|r| r.info.clone()).collect())
            .unwrap_or_default()
    }

    pub fn cancel_session(&self, session_id: &str) -> Result<bool, String> {
        let removed = self
            .active
            .lock()
            .map_err(|_| "agent supervisor lock poisoned".to_owned())?
            .remove(session_id);
        let Some(entry) = removed else {
            return Ok(false);
        };
        if let Ok(mut child) = entry.child.lock() {
            let _ = child.kill();
            let _ = child.wait();
        }
        Ok(true)
    }

    pub fn record_usage(
        &self,
        provider: &str,
        input_tokens: u64,
        output_tokens: u64,
        cache_read_tokens: u64,
    ) {
        if let Ok(mut guard) = self.usage.lock() {
            let bucket = guard
                .entry(provider.to_owned())
                .or_insert_with(|| ProviderUsageBucket {
                    provider: provider.to_owned(),
                    ..Default::default()
                });
            bucket.input_tokens = bucket.input_tokens.saturating_add(input_tokens);
            bucket.output_tokens = bucket.output_tokens.saturating_add(output_tokens);
            bucket.cache_read_tokens = bucket.cache_read_tokens.saturating_add(cache_read_tokens);
            bucket.turns = bucket.turns.saturating_add(1);
            bucket.estimated_cost_usd = estimate_model_cost_usd(
                provider,
                bucket.input_tokens,
                bucket.output_tokens,
                bucket.cache_read_tokens,
            );
        }
    }

    pub fn usage_summary(&self) -> Vec<ProviderUsageBucket> {
        self.usage
            .lock()
            .map(|g| g.values().cloned().collect())
            .unwrap_or_default()
    }

    pub fn record_rate_limit(&self, window: RateLimitWindow) {
        if let Ok(mut guard) = self.rate_limits.lock() {
            let key = format!(
                "{}:{}",
                window.provider,
                window.account_id.as_deref().unwrap_or("default")
            );
            guard.insert(key, window);
        }
    }

    pub fn list_rate_limits(&self) -> Vec<RateLimitWindow> {
        self.rate_limits
            .lock()
            .map(|g| g.values().cloned().collect())
            .unwrap_or_default()
    }

    /// Spawns a structured CLI command in `cwd`, streams stdout lines through `parse_structured_agent_line`,
    /// and invokes `on_event` for each parsed event until exit.
    pub fn spawn_structured_turn<F>(
        self: &Arc<Self>,
        req: StructuredTurnRequest<'_>,
        on_event: F,
    ) -> Result<ActiveAgentRunInfo, String>
    where
        F: Fn(NormalizedAgentEvent) + Send + 'static,
    {
        let mut cmd = Command::new(req.program);
        cmd.args(req.args)
            .current_dir(req.cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (k, v) in req.env_vars {
            cmd.env(k, v);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("failed to spawn agent '{}': {e}", req.program))?;
        let pid = child.id();
        let stdout = child.stdout.take();
        let session_id = req.session_id.to_owned();
        let agent_id = req.agent_id.to_owned();
        let info = ActiveAgentRunInfo {
            session_id: session_id.clone(),
            agent_id: agent_id.clone(),
            pid,
            started_at_ms: crate::storage::now_ms(),
        };

        let child_arc = Arc::new(Mutex::new(child));
        {
            let mut guard = self
                .active
                .lock()
                .map_err(|_| "agent supervisor lock poisoned".to_owned())?;
            guard.insert(
                session_id.clone(),
                RunningChild {
                    info: info.clone(),
                    child: Arc::clone(&child_arc),
                },
            );
        }

        let sup = Arc::clone(self);
        std::thread::spawn(move || {
            if let Some(out) = stdout {
                let reader = BufReader::new(out);
                for line in reader.lines().map_while(Result::ok) {
                    if let Some(evt) = parse_structured_agent_line(&agent_id, &line) {
                        if evt.input_tokens > 0 || evt.output_tokens > 0 || evt.cached_tokens > 0 {
                            sup.record_usage(
                                &agent_id,
                                evt.input_tokens,
                                evt.output_tokens,
                                evt.cached_tokens,
                            );
                        }
                        on_event(evt);
                    } else if !line.trim().is_empty() {
                        on_event(NormalizedAgentEvent {
                            adapter: agent_id.clone(),
                            kind: "text".to_owned(),
                            text: Some(format!("{line}\n")),
                            input_tokens: 0,
                            output_tokens: 0,
                            cached_tokens: 0,
                        });
                    }
                }
            }
            let exit_ok = child_arc
                .lock()
                .ok()
                .and_then(|mut ch| ch.wait().ok())
                .map(|s| s.success())
                .unwrap_or(false);
            if let Ok(mut guard) = sup.active.lock() {
                guard.remove(&session_id);
            }
            on_event(NormalizedAgentEvent {
                adapter: agent_id,
                kind: if exit_ok {
                    "turn_complete".to_owned()
                } else {
                    "turn_error".to_owned()
                },
                text: None,
                input_tokens: 0,
                output_tokens: 0,
                cached_tokens: 0,
            });
        });

        Ok(info)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acp_framing_osc7501_usage_and_hook_plan_work() {
        let req =
            build_acp_jsonrpc_request(1, "session/prompt", serde_json::json!({ "text": "hello" }));
        assert!(req.is_ok());
        assert!(build_acp_jsonrpc_request(2, "bad\nmethod", serde_json::json!({})).is_err());

        let parsed = parse_osc_7501_payload("\x1b]7501;working;running cargo test\x07");
        assert_eq!(
            parsed,
            Some(Osc7501ProgramStatus {
                state: "working".to_owned(),
                detail: Some("running cargo test".to_owned()),
            })
        );
        assert!(parse_osc_7501_payload("\x1b]7501;?\x07").is_none());

        let sup = AgentProcessSupervisor::new();
        sup.record_usage("claude", 100_000, 10_000, 50_000);
        let summary = sup.usage_summary();
        assert_eq!(summary.len(), 1);
        assert!(summary[0].estimated_cost_usd > 0.45);

        let plan = build_agent_hook_install_plan("claude", 4173);
        assert_eq!(plan.config_path_hint, "~/.claude/settings.json");
        assert!(plan.hook_events.iter().any(|e| e == "PreToolUse"));
    }
}
