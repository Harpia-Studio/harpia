use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::agent_runtime::{
    AntigravityWorkflowPhase, NormalizedAgentEvent, detect_workflow_log_terminal_state,
    extract_declared_workflow_phases, parse_antigravity_workflow_log, parse_structured_agent_line,
    resolve_antigravity_task_log_path, resolve_antigravity_task_log_path_with_base,
    truncate_tool_output,
};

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
    run_id: u64,
    cancelled: Arc<AtomicBool>,
    info: ActiveAgentRunInfo,
    child: Arc<Mutex<Child>>,
}

/// Reads one line from `reader` into `out` capped at `max_bytes` (draining any excess bytes up to `\n`
/// without buffering them) so a malformed or multi-hundred-MB single line can never exhaust memory.
fn read_line_capped<R: BufRead>(
    reader: &mut R,
    out: &mut String,
    max_bytes: usize,
) -> std::io::Result<usize> {
    out.clear();
    let mut total_read = 0usize;
    let mut buf: Vec<u8> = Vec::new();
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            break;
        }
        if let Some(nl_pos) = available.iter().position(|&b| b == b'\n') {
            let take_len = nl_pos + 1;
            if buf.len() < max_bytes {
                let allow = (max_bytes - buf.len()).min(take_len);
                buf.extend_from_slice(&available[..allow]);
            }
            reader.consume(take_len);
            total_read += take_len;
            break;
        }
        let avail_len = available.len();
        if buf.len() < max_bytes {
            let allow = (max_bytes - buf.len()).min(avail_len);
            buf.extend_from_slice(&available[..allow]);
        }
        reader.consume(avail_len);
        total_read += avail_len;
    }
    if total_read > 0 {
        out.push_str(&String::from_utf8_lossy(&buf));
        while out.ends_with('\n') || out.ends_with('\r') {
            out.pop();
        }
    }
    Ok(total_read)
}

/// Supervises live structured agent subprocesses, parses JSONL streams, and tracks usage/rate-limits.
#[derive(Default)]
pub struct AgentProcessSupervisor {
    next_run_id: AtomicU64,
    active: Mutex<HashMap<String, RunningChild>>,
    workflow_watchers: Mutex<HashMap<String, HashMap<String, Arc<AtomicBool>>>>,
    usage: Mutex<HashMap<String, ProviderUsageBucket>>,
    rate_limits: Mutex<HashMap<String, RateLimitWindow>>,
}

impl Drop for AgentProcessSupervisor {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.workflow_watchers.lock() {
            for (_, map) in guard.drain() {
                for (_, flag) in map {
                    flag.store(true, Ordering::SeqCst);
                }
            }
        }
        if let Ok(mut guard) = self.active.lock() {
            for (_, entry) in guard.drain() {
                entry.cancelled.store(true, Ordering::SeqCst);
                if let Ok(mut child) = entry.child.lock() {
                    let _ = child.kill();
                }
            }
        }
    }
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

    fn stop_session_watchers(&self, session_id: &str) -> bool {
        let mut stopped_any = false;
        if let Ok(mut guard) = self.workflow_watchers.lock()
            && let Some(map) = guard.remove(session_id)
        {
            for (_, flag) in map {
                flag.store(true, Ordering::SeqCst);
                stopped_any = true;
            }
        }
        stopped_any
    }

    pub fn cancel_session(&self, session_id: &str) -> Result<bool, String> {
        let stopped_watchers = self.stop_session_watchers(session_id);
        let removed = self
            .active
            .lock()
            .map_err(|_| "agent supervisor lock poisoned".to_owned())?
            .remove(session_id);
        let Some(entry) = removed else {
            return Ok(stopped_watchers);
        };
        entry.cancelled.store(true, Ordering::SeqCst);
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
    /// tails live Antigravity `run_workflow` task logs while active, and invokes `on_event` until exit.
    pub fn spawn_structured_turn<F>(
        self: &Arc<Self>,
        req: StructuredTurnRequest<'_>,
        on_event: F,
    ) -> Result<ActiveAgentRunInfo, String>
    where
        F: Fn(NormalizedAgentEvent) + Send + Sync + 'static,
    {
        let mut cmd = Command::new(req.program);
        cmd.args(req.args)
            .current_dir(req.cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // Strip ambient cloud/AI/loader secrets from inherited host env before injecting
        // only explicitly scoped agent variables.
        for (k, _) in std::env::vars() {
            if harpia_protocol::should_strip_env_key(
                &k,
                harpia_protocol::EnvSanitizationTier::AgentAndVault,
            ) {
                cmd.env_remove(&k);
            }
        }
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

        let stderr = child.stderr.take();
        let run_id = self.next_run_id.fetch_add(1, Ordering::Relaxed) + 1;
        let cancelled = Arc::new(AtomicBool::new(false));
        let child_arc = Arc::new(Mutex::new(child));
        let prev_child = {
            let mut guard = self
                .active
                .lock()
                .map_err(|_| "agent supervisor lock poisoned".to_owned())?;
            guard.insert(
                session_id.clone(),
                RunningChild {
                    run_id,
                    cancelled: Arc::clone(&cancelled),
                    info: info.clone(),
                    child: Arc::clone(&child_arc),
                },
            )
        };
        if let Some(prev) = prev_child {
            prev.cancelled.store(true, Ordering::SeqCst);
            if let Ok(mut ch) = prev.child.lock() {
                let _ = ch.kill();
                let _ = ch.wait();
            }
        }

        let stderr_tail = Arc::new(Mutex::new(String::new()));
        let stderr_handle = stderr.map(|err_pipe| {
            let tail_buf = Arc::clone(&stderr_tail);
            std::thread::spawn(move || {
                const MAX_STDERR_LINE_BYTES: usize = 64 * 1024;
                let mut reader = BufReader::new(err_pipe);
                let mut line = String::with_capacity(1024);
                while read_line_capped(&mut reader, &mut line, MAX_STDERR_LINE_BYTES).unwrap_or(0)
                    > 0
                {
                    if let Ok(mut buf) = tail_buf.lock() {
                        if !buf.is_empty() {
                            buf.push('\n');
                        }
                        buf.push_str(&line);
                        if buf.len() > 4096 {
                            let drain_to = buf.len() - 4096;
                            let safe_start = buf.ceil_char_boundary(drain_to);
                            buf.drain(..safe_start);
                        }
                    }
                    if line.capacity() > 16 * 1024 {
                        line = String::with_capacity(1024);
                    }
                }
            })
        });

        let sup = Arc::clone(self);
        let cancelled_check = Arc::clone(&cancelled);
        let is_current_run = move |sup_ref: &AgentProcessSupervisor, sid: &str| -> bool {
            !cancelled_check.load(Ordering::SeqCst)
                && sup_ref
                    .active
                    .lock()
                    .ok()
                    .and_then(|g| g.get(sid).map(|r| r.run_id == run_id))
                    .unwrap_or(false)
        };
        let cwd_buf = req.cwd.to_path_buf();
        let agy_data_dir_override: Option<std::path::PathBuf> = req
            .env_vars
            .iter()
            .find(|(k, _)| k == "HARPIA_AGY_DATA_DIR")
            .map(|(_, v)| v.trim())
            .filter(|v| !v.is_empty())
            .map(std::path::PathBuf::from);
        let on_event: Arc<dyn Fn(NormalizedAgentEvent) + Send + Sync> = Arc::new(on_event);
        std::thread::spawn(move || {
            const MAX_STDOUT_LINE_BYTES: usize = 2 * 1024 * 1024;
            let mut workflow_watchers: HashMap<String, Arc<AtomicBool>> = HashMap::new();
            let mut workflow_declared_phases: HashMap<String, Vec<String>> = HashMap::new();
            let mut had_terminal_error = false;
            if let Some(out) = stdout {
                let mut reader = BufReader::with_capacity(64 * 1024, out);
                let mut line = String::with_capacity(4096);
                while read_line_capped(&mut reader, &mut line, MAX_STDOUT_LINE_BYTES).unwrap_or(0)
                    > 0
                {
                    if !is_current_run(&sup, &session_id) {
                        break;
                    }
                    if let Some(mut evt) = parse_structured_agent_line(&agent_id, &line) {
                        if evt.input_tokens > 0 || evt.output_tokens > 0 || evt.cached_tokens > 0 {
                            sup.record_usage(
                                &agent_id,
                                evt.input_tokens,
                                evt.output_tokens,
                                evt.cached_tokens,
                            );
                        }
                        if evt.kind == "step_ignored" {
                            line.clear();
                            if line.capacity() > 64 * 1024 {
                                line = String::with_capacity(4096);
                            }
                            continue;
                        }
                        if evt.kind == "turn_error" {
                            had_terminal_error = true;
                        }
                        if evt.kind == "workflow_start"
                            && let Some(data) = evt.data.as_mut()
                        {
                            let call_id = data
                                .get("callId")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_owned();
                            let conv_id = data
                                .get("conversationId")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_owned();
                            let step_index =
                                data.get("stepIndex").and_then(|v| v.as_u64()).unwrap_or(0);
                            let description = data
                                .get("description")
                                .and_then(|v| v.as_str())
                                .unwrap_or("Workflow")
                                .to_owned();
                            let mut declared_phases: Vec<String> = data
                                .get("declaredPhases")
                                .and_then(|v| v.as_array())
                                .map(|arr| {
                                    arr.iter()
                                        .filter_map(|x| x.as_str().map(ToOwned::to_owned))
                                        .collect()
                                })
                                .unwrap_or_default();
                            if declared_phases.is_empty()
                                && let Some(script_path) =
                                    data.get("scriptPath").and_then(|v| v.as_str())
                            {
                                let script_p = Path::new(script_path);
                                let full_script_path = if script_p.is_absolute() {
                                    script_p.to_path_buf()
                                } else {
                                    cwd_buf.join(script_p)
                                };
                                let allowed_script = std::fs::canonicalize(&full_script_path)
                                    .ok()
                                    .filter(|canon| {
                                        let in_cwd = std::fs::canonicalize(&cwd_buf)
                                            .ok()
                                            .is_some_and(|base| canon.starts_with(&base));
                                        let in_agy = agy_data_dir_override
                                            .as_deref()
                                            .and_then(|d| std::fs::canonicalize(d).ok())
                                            .is_some_and(|base| canon.starts_with(&base));
                                        (in_cwd || in_agy)
                                            && std::fs::metadata(canon)
                                                .map(|m| m.is_file())
                                                .unwrap_or(false)
                                    });
                                if let Some(safe_path) = allowed_script
                                    && let Ok(mut file) = std::fs::File::open(&safe_path)
                                {
                                    use std::io::Read as _;
                                    let mut buf = String::new();
                                    let _ = file.by_ref().take(65_536).read_to_string(&mut buf);
                                    declared_phases = extract_declared_workflow_phases(&buf);
                                    if !declared_phases.is_empty()
                                        && let Some(obj) = data.as_object_mut()
                                    {
                                        let pending_phases: Vec<AntigravityWorkflowPhase> =
                                            declared_phases
                                                .iter()
                                                .map(|name| AntigravityWorkflowPhase {
                                                    name: name.clone(),
                                                    status: "pending".to_owned(),
                                                    logs: Vec::new(),
                                                    agents: Vec::new(),
                                                })
                                                .collect();
                                        obj.insert(
                                            "declaredPhases".to_owned(),
                                            serde_json::json!(declared_phases),
                                        );
                                        obj.insert(
                                            "phases".to_owned(),
                                            serde_json::json!(pending_phases),
                                        );
                                    }
                                }
                            }
                            if !call_id.is_empty() && !workflow_watchers.contains_key(&call_id) {
                                workflow_declared_phases
                                    .insert(call_id.clone(), declared_phases.clone());
                                let resolved_log_path = agy_data_dir_override
                                    .as_deref()
                                    .and_then(|base| {
                                        resolve_antigravity_task_log_path_with_base(
                                            base, &conv_id, step_index,
                                        )
                                    })
                                    .or_else(|| {
                                        resolve_antigravity_task_log_path(&conv_id, step_index)
                                    });
                                if let Some(log_path) = resolved_log_path {
                                    let stop_flag = Arc::new(AtomicBool::new(false));
                                    workflow_watchers
                                        .insert(call_id.clone(), Arc::clone(&stop_flag));
                                    if let Ok(mut guard) = sup.workflow_watchers.lock() {
                                        let entry = guard.entry(session_id.clone()).or_default();
                                        if let Some(prev) =
                                            entry.insert(call_id.clone(), Arc::clone(&stop_flag))
                                        {
                                            prev.store(true, Ordering::SeqCst);
                                        }
                                    }
                                    let emit_cb = Arc::clone(&on_event);
                                    let watch_adapter = agent_id.clone();
                                    let watch_call_id = call_id.clone();
                                    let watch_conv_id = conv_id.clone();
                                    let watch_desc = description.clone();
                                    let watch_cancelled = Arc::clone(&cancelled);
                                    let watch_sup = Arc::clone(&sup);
                                    let watch_session_id = session_id.clone();
                                    let log_path_str = log_path.to_string_lossy().into_owned();
                                    std::thread::spawn(move || {
                                        const MAX_WORKFLOW_LOG_BYTES: u64 = 512 * 1024;
                                        let mut last_len: u64 = 0;
                                        let mut last_mtime: Option<std::time::SystemTime> = None;
                                        let mut idle_polls: u32 = 0;
                                        let started = std::time::Instant::now();
                                        let max_watch = Duration::from_secs(15 * 60);
                                        while !stop_flag.load(Ordering::SeqCst)
                                            && !watch_cancelled.load(Ordering::SeqCst)
                                            && started.elapsed() < max_watch
                                        {
                                            let mut changed = false;
                                            if let Ok(meta) = std::fs::metadata(&log_path) {
                                                let len = meta.len();
                                                let mtime = meta.modified().ok();
                                                if len > 0
                                                    && (len != last_len || mtime != last_mtime)
                                                    && let Ok(mut f) =
                                                        std::fs::File::open(&log_path)
                                                {
                                                    use std::io::{Read as _, Seek as _, SeekFrom};
                                                    let mut buf = Vec::with_capacity(
                                                        len.min(MAX_WORKFLOW_LOG_BYTES) as usize,
                                                    );
                                                    if len > MAX_WORKFLOW_LOG_BYTES {
                                                        let _ = f.seek(SeekFrom::Start(
                                                            len - MAX_WORKFLOW_LOG_BYTES,
                                                        ));
                                                    }
                                                    if f.take(MAX_WORKFLOW_LOG_BYTES)
                                                        .read_to_end(&mut buf)
                                                        .is_ok()
                                                    {
                                                        last_len = len;
                                                        last_mtime = mtime;
                                                        let content = String::from_utf8_lossy(&buf);
                                                        if !content.is_empty()
                                                            && !stop_flag.load(Ordering::SeqCst)
                                                            && !watch_cancelled
                                                                .load(Ordering::SeqCst)
                                                        {
                                                            changed = true;
                                                            let (is_completed, is_failed) =
                                                                detect_workflow_log_terminal_state(
                                                                    &content,
                                                                );
                                                            let parsed =
                                                                parse_antigravity_workflow_log(
                                                                    &content,
                                                                    &declared_phases,
                                                                    is_completed,
                                                                    is_failed,
                                                                );
                                                            let (evt_kind, state_str) = if is_failed
                                                            {
                                                                ("workflow_error", "failed")
                                                            } else if is_completed {
                                                                ("workflow_done", "completed")
                                                            } else {
                                                                ("workflow_update", "running")
                                                            };
                                                            let mut payload = serde_json::json!({
                                                                "callId": watch_call_id,
                                                                "conversationId": watch_conv_id,
                                                                "stepIndex": step_index,
                                                                "description": watch_desc,
                                                                "state": state_str,
                                                                "currentPhase": parsed.current_phase,
                                                                "phases": parsed.phases,
                                                                "agents": parsed.agents,
                                                                "logs": parsed.logs,
                                                                "output": parsed.output,
                                                                "logPath": log_path_str,
                                                            });
                                                            if (is_completed || is_failed)
                                                                && let Some(obj) =
                                                                    payload.as_object_mut()
                                                            {
                                                                obj.insert(
                                                                    "rawOutput".to_owned(),
                                                                    serde_json::json!(
                                                                        truncate_tool_output(
                                                                            content.as_ref()
                                                                        )
                                                                    ),
                                                                );
                                                            }
                                                            emit_cb(NormalizedAgentEvent {
                                                                adapter: watch_adapter.clone(),
                                                                kind: evt_kind.to_owned(),
                                                                text: None,
                                                                input_tokens: 0,
                                                                output_tokens: 0,
                                                                cached_tokens: 0,
                                                                data: Some(payload),
                                                            });
                                                            if is_completed || is_failed {
                                                                break;
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                            if changed {
                                                idle_polls = 0;
                                            } else {
                                                idle_polls = idle_polls.saturating_add(1);
                                            }
                                            let sleep_ms = if idle_polls < 5 { 200 } else { 500 };
                                            std::thread::sleep(Duration::from_millis(sleep_ms));
                                        }
                                        if let Ok(mut guard) = watch_sup.workflow_watchers.lock()
                                            && let Some(map) = guard.get_mut(&watch_session_id)
                                        {
                                            if map
                                                .get(&watch_call_id)
                                                .is_some_and(|f| Arc::ptr_eq(f, &stop_flag))
                                            {
                                                map.remove(&watch_call_id);
                                            }
                                            if map.is_empty() {
                                                guard.remove(&watch_session_id);
                                            }
                                        }
                                    });
                                }
                            }
                        } else if (evt.kind == "workflow_done" || evt.kind == "workflow_error")
                            && let Some(data) = evt.data.as_mut()
                        {
                            let call_id = data
                                .get("callId")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_owned();
                            if let Some(stop_flag) = workflow_watchers.remove(&call_id) {
                                stop_flag.store(true, Ordering::SeqCst);
                            }
                            if let Ok(mut guard) = sup.workflow_watchers.lock()
                                && let Some(map) = guard.get_mut(&session_id)
                            {
                                if let Some(flag) = map.remove(&call_id) {
                                    flag.store(true, Ordering::SeqCst);
                                }
                                if map.is_empty() {
                                    guard.remove(&session_id);
                                }
                            }
                            if let Some(declared) = workflow_declared_phases.remove(&call_id)
                                && !declared.is_empty()
                                && let Some(obj) = data.as_object_mut()
                            {
                                // Preserve the full untruncated parse from agent_runtime.rs; only append any
                                // declared phases that were never reached so they still appear in the sidebar.
                                let existing_phases = obj
                                    .entry("phases".to_owned())
                                    .or_insert_with(|| serde_json::json!([]));
                                if let Some(arr) = existing_phases.as_array_mut() {
                                    let seen: std::collections::HashSet<String> = arr
                                        .iter()
                                        .filter_map(|p| {
                                            p.get("name")
                                                .and_then(|v| v.as_str())
                                                .map(ToOwned::to_owned)
                                        })
                                        .collect();
                                    for name in declared {
                                        if !seen.contains(&name) {
                                            arr.push(serde_json::json!(AntigravityWorkflowPhase {
                                                name,
                                                status: "pending".to_owned(),
                                                logs: Vec::new(),
                                                agents: Vec::new(),
                                            }));
                                        }
                                    }
                                }
                            }
                        }
                        on_event(evt);
                    } else if !line.trim().is_empty() {
                        let trimmed = line.trim();
                        if agent_id == "antigravity"
                            && trimmed.starts_with("root agent idle; waiting for ")
                        {
                            line.clear();
                            if line.capacity() > 64 * 1024 {
                                line = String::with_capacity(4096);
                            }
                            continue;
                        }
                        on_event(NormalizedAgentEvent {
                            adapter: agent_id.clone(),
                            kind: "text".to_owned(),
                            text: Some(format!("{line}\n")),
                            input_tokens: 0,
                            output_tokens: 0,
                            cached_tokens: 0,
                            data: None,
                        });
                    }
                    line.clear();
                    if line.capacity() > 64 * 1024 {
                        line = String::with_capacity(4096);
                    }
                }
            }
            // Keep background workflow log watchers alive across turn completion so
            // backgrounded workflows still transition to `workflow_done` when their log finishes.
            // They self-terminate on terminal log line, session cancel, or 15m TTL.
            if cancelled.load(Ordering::SeqCst) {
                for (_, stop_flag) in workflow_watchers.drain() {
                    stop_flag.store(true, Ordering::SeqCst);
                }
                sup.stop_session_watchers(&session_id);
            }
            // Poll try_wait under short lock acquisitions so cancel_session/supersede never deadlocks on Mutex<Child>.
            let exit_ok = loop {
                if !is_current_run(&sup, &session_id) {
                    break false;
                }
                let status_opt = child_arc
                    .lock()
                    .ok()
                    .and_then(|mut ch| ch.try_wait().ok())
                    .flatten();
                if let Some(status) = status_opt {
                    break status.success();
                }
                std::thread::sleep(Duration::from_millis(10));
            };
            if !cancelled.load(Ordering::SeqCst)
                && let Some(handle) = stderr_handle
            {
                let _ = handle.join();
            }
            if !exit_ok {
                for (_, stop_flag) in workflow_watchers.drain() {
                    stop_flag.store(true, Ordering::SeqCst);
                }
                sup.stop_session_watchers(&session_id);
            }
            let removed_self = sup
                .active
                .lock()
                .map(|mut guard| {
                    if guard.get(&session_id).is_some_and(|r| r.run_id == run_id) {
                        guard.remove(&session_id);
                        true
                    } else {
                        false
                    }
                })
                .unwrap_or(false);
            let still_current = removed_self && !cancelled.load(Ordering::SeqCst);
            if !still_current {
                return;
            }
            if !exit_ok && had_terminal_error {
                return;
            }
            let err_text = if exit_ok {
                None
            } else {
                stderr_tail
                    .lock()
                    .ok()
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty())
            };
            on_event(NormalizedAgentEvent {
                adapter: agent_id,
                kind: if exit_ok {
                    "turn_complete".to_owned()
                } else {
                    "turn_error".to_owned()
                },
                text: err_text,
                input_tokens: 0,
                output_tokens: 0,
                cached_tokens: 0,
                data: None,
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

    #[cfg(unix)]
    #[test]
    fn spawn_structured_turn_drains_utf8_stderr_and_truncates_safely() {
        let sup = Arc::new(AgentProcessSupervisor::new());
        let events = Arc::new(Mutex::new(Vec::<NormalizedAgentEvent>::new()));
        let ev_clone = Arc::clone(&events);
        let script =
            "i=0; while [ $i -lt 300 ]; do printf 'err-é-%04d\\n' $i >&2; i=$((i+1)); done; exit 1";
        let args = vec!["-c".to_owned(), script.to_owned()];
        let spawned = sup.spawn_structured_turn(
            StructuredTurnRequest {
                session_id: "stderr-test",
                agent_id: "claude",
                program: "sh",
                args: &args,
                cwd: Path::new("/tmp"),
                env_vars: &[],
            },
            move |e| {
                if let Ok(mut g) = ev_clone.lock() {
                    g.push(e);
                }
            },
        );
        assert!(spawned.is_ok());

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while std::time::Instant::now() < deadline {
            if events
                .lock()
                .map(|g| g.iter().any(|e| e.kind == "turn_error"))
                .unwrap_or(false)
            {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let captured = events.lock().map(|g| g.clone()).unwrap_or_default();
        let err = captured.iter().find(|e| e.kind == "turn_error");
        assert!(err.is_some());
        let err_text = err.and_then(|e| e.text.as_deref()).unwrap_or("");
        assert!(!err_text.is_empty());
        assert!(err_text.len() <= 4096);
        assert!(err_text.contains("err-é-0299"));
        assert!(sup.list_active().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn cancel_session_does_not_deadlock_when_stdout_closes_early_and_suppresses_turn_error() {
        let sup = Arc::new(AgentProcessSupervisor::new());
        let events = Arc::new(Mutex::new(Vec::<NormalizedAgentEvent>::new()));
        let ev_clone = Arc::clone(&events);
        let args = vec!["-c".to_owned(), "exec >&-; sleep 10".to_owned()];
        let spawned = sup.spawn_structured_turn(
            StructuredTurnRequest {
                session_id: "cancel-test",
                agent_id: "claude",
                program: "sh",
                args: &args,
                cwd: Path::new("/tmp"),
                env_vars: &[],
            },
            move |e| {
                if let Ok(mut g) = ev_clone.lock() {
                    g.push(e);
                }
            },
        );
        assert!(spawned.is_ok());

        std::thread::sleep(Duration::from_millis(80));
        let start = std::time::Instant::now();
        let cancelled = sup.cancel_session("cancel-test");
        assert_eq!(cancelled, Ok(true));
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "cancel_session should not deadlock on wait()"
        );
        std::thread::sleep(Duration::from_millis(80));
        assert!(sup.list_active().is_empty());
        assert!(
            !events
                .lock()
                .map(|g| g.iter().any(|e| e.kind == "turn_error"))
                .unwrap_or(true),
            "cancelled turn must not emit bogus turn_error"
        );
    }

    #[cfg(unix)]
    #[test]
    fn supersede_turn_kills_previous_and_suppresses_stale_turn_error() {
        let sup = Arc::new(AgentProcessSupervisor::new());
        let events = Arc::new(Mutex::new(Vec::<NormalizedAgentEvent>::new()));
        let ev1 = Arc::clone(&events);
        let args1 = vec!["-c".to_owned(), "sleep 5".to_owned()];
        let sp1 = sup.spawn_structured_turn(
            StructuredTurnRequest {
                session_id: "race-1",
                agent_id: "claude",
                program: "sh",
                args: &args1,
                cwd: Path::new("/tmp"),
                env_vars: &[],
            },
            move |e| {
                if let Ok(mut g) = ev1.lock() {
                    g.push(e);
                }
            },
        );
        assert!(sp1.is_ok());

        let ev2 = Arc::clone(&events);
        let args2 = vec![
            "-c".to_owned(),
            r#"printf '{"type":"text","text":"fresh"}\n'"#.to_owned(),
        ];
        let sp2 = sup.spawn_structured_turn(
            StructuredTurnRequest {
                session_id: "race-1",
                agent_id: "claude",
                program: "sh",
                args: &args2,
                cwd: Path::new("/tmp"),
                env_vars: &[],
            },
            move |e| {
                if let Ok(mut g) = ev2.lock() {
                    g.push(e);
                }
            },
        );
        assert!(sp2.is_ok());

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while std::time::Instant::now() < deadline {
            if events
                .lock()
                .map(|g| g.iter().any(|e| e.kind == "turn_complete"))
                .unwrap_or(false)
            {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        std::thread::sleep(Duration::from_millis(80));
        let captured = events.lock().map(|g| g.clone()).unwrap_or_default();
        assert!(captured.iter().any(|e| e.text.as_deref() == Some("fresh")));
        assert!(captured.iter().any(|e| e.kind == "turn_complete"));
        assert!(!captured.iter().any(|e| e.kind == "turn_error"));
        assert!(sup.list_active().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn spawn_structured_turn_tails_live_antigravity_workflow_log_and_suppresses_idle_noise() {
        let tmp_base = std::env::temp_dir().join(format!("harpia-agy-wf-{}", uuid::Uuid::new_v4()));
        let conv_id = "conv-live-wf";
        let tasks_dir = tmp_base
            .join("brain")
            .join(conv_id)
            .join(".system_generated")
            .join("tasks");
        assert!(std::fs::create_dir_all(&tasks_dir).is_ok());
        let log_file = tasks_dir.join("task-7.log");

        let sup = Arc::new(AgentProcessSupervisor::new());
        let events = Arc::new(Mutex::new(Vec::<NormalizedAgentEvent>::new()));
        let ev_clone = Arc::clone(&events);

        let init_json = serde_json::json!({
            "event": "init",
            "conversation_id": conv_id,
            "init": { "model": "Gemini 4 Neon (Medium)" }
        })
        .to_string();
        let active_json = serde_json::json!({
            "event": "step_update",
            "step_update": {
                "conversation_id": conv_id,
                "step_index": 7,
                "state": "ACTIVE",
                "step_type": "tool",
                "tool_name": "run_workflow",
                "tool_info": {
                    "name": "run_workflow",
                    "parameters": {
                        "Description": "Live Plan",
                        "Script": "phase(\"Investigate\")\nphase(\"Finalize\")"
                    }
                }
            }
        })
        .to_string();
        let done_json = serde_json::json!({
            "event": "step_update",
            "step_update": {
                "conversation_id": conv_id,
                "step_index": 7,
                "state": "DONE",
                "step_type": "tool",
                "tool_name": "run_workflow",
                "duration_seconds": 1.1,
                "tool_info": {
                    "name": "run_workflow",
                    "parameters": { "Description": "Live Plan" },
                    "output": "Logs:\n- [phase] Investigate\n- [agent:self] Worker 1: done (w-1): \"ok\"\n- [phase] Finalize\n- done all\nOutput:\n[\"ok\"]"
                }
            }
        })
        .to_string();

        let script = format!(
            "printf '%s\\n' '{init_json}'\n\
             printf '%s\\n' '{active_json}'\n\
             printf -- '- [phase] Investigate\\n- [agent:self] Worker 1: done (w-1): \"ok\"\\n' > \"{log_path}\"\n\
             printf 'root agent idle; waiting for 1 background task(s) to finish\\n'\n\
             sleep 0.6\n\
             printf -- '- [phase] Finalize\\n- done all\\nOutput:\\n[\"ok\"]\\n' >> \"{log_path}\"\n\
             sleep 0.5\n\
             printf '%s\\n' '{done_json}'\n",
            log_path = log_file.display()
        );
        let args = vec!["-c".to_owned(), script];
        let env_vars = vec![(
            "HARPIA_AGY_DATA_DIR".to_owned(),
            tmp_base.to_string_lossy().into_owned(),
        )];
        let spawned = sup.spawn_structured_turn(
            StructuredTurnRequest {
                session_id: "agy-live-1",
                agent_id: "antigravity",
                program: "sh",
                args: &args,
                cwd: Path::new("/tmp"),
                env_vars: &env_vars,
            },
            move |e| {
                if let Ok(mut g) = ev_clone.lock() {
                    g.push(e);
                }
            },
        );
        assert!(spawned.is_ok());

        let deadline = std::time::Instant::now() + Duration::from_secs(6);
        while std::time::Instant::now() < deadline {
            if events
                .lock()
                .map(|g| g.iter().any(|e| e.kind == "turn_complete"))
                .unwrap_or(false)
            {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }

        let captured = events.lock().map(|g| g.clone()).unwrap_or_default();
        assert!(captured.iter().any(|e| e.kind == "workflow_start"));
        let live_updates: Vec<_> = captured
            .iter()
            .filter(|e| e.kind == "workflow_update")
            .collect();
        assert!(
            !live_updates.is_empty(),
            "expected at least one live workflow_update from task-7.log, got: {captured:?}"
        );
        assert!(captured.iter().any(|e| e.kind == "workflow_done"));
        assert!(
            !captured.iter().any(|e| {
                e.kind == "text"
                    && e.text
                        .as_deref()
                        .is_some_and(|t| t.contains("root agent idle"))
            }),
            "raw background idle line must not leak as assistant text"
        );
        let _ = std::fs::remove_dir_all(&tmp_base);
    }

    #[cfg(unix)]
    #[test]
    #[ignore = "runs real agy CLI against live Antigravity backend"]
    fn live_antigravity_workflow_e2e() {
        let sup = Arc::new(AgentProcessSupervisor::new());
        let events = Arc::new(Mutex::new(Vec::<NormalizedAgentEvent>::new()));
        let ev_clone = Arc::clone(&events);

        let prompt = r#"Call run_workflow with Description="Harpia Live E2E" and Script:
```python
phase("Investigate")
log("checking workspace")
res = await parallel(["Alpha", "Beta"], lambda x: agent(f"Reply with just {x}", schema={"type": "string"}, role=f"Investigator {x}", model="flash_lite"))
phase("Finalize")
log(f"done: {res}")
print(res)
```
Then reply with just OK."#;
        let args = vec![
            "-p".to_owned(),
            prompt.to_owned(),
            "--output-format".to_owned(),
            "stream-json".to_owned(),
            "--dangerously-skip-permissions".to_owned(),
            "--model".to_owned(),
            "Gemini 4 Hydrogen (Low)".to_owned(),
        ];
        let spawned = sup.spawn_structured_turn(
            StructuredTurnRequest {
                session_id: "agy-real-e2e",
                agent_id: "antigravity",
                program: "agy",
                args: &args,
                cwd: Path::new("/tmp"),
                env_vars: &[],
            },
            move |e| {
                if let Ok(mut g) = ev_clone.lock() {
                    g.push(e);
                }
            },
        );
        assert!(spawned.is_ok());

        let deadline = std::time::Instant::now() + Duration::from_secs(45);
        while std::time::Instant::now() < deadline {
            if events
                .lock()
                .map(|g| {
                    g.iter()
                        .any(|e| e.kind == "turn_complete" || e.kind == "turn_error")
                })
                .unwrap_or(false)
            {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }

        let captured = events.lock().map(|g| g.clone()).unwrap_or_default();
        for ev in &captured {
            println!(
                "[EVENT] kind={} text={:?} data={}",
                ev.kind,
                ev.text,
                ev.data
                    .as_ref()
                    .map(|d| d.to_string())
                    .unwrap_or_else(|| "null".to_owned())
            );
        }
        assert!(captured.iter().any(|e| e.kind == "session_init"));
        assert!(captured.iter().any(|e| e.kind == "workflow_start"));
        assert!(captured.iter().any(|e| e.kind == "workflow_done"));
        assert!(captured.iter().any(|e| e.kind == "turn_complete"));
    }

    #[test]
    fn cancel_session_stops_registered_workflow_watchers() {
        let sup = AgentProcessSupervisor::new();
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut guard) = sup.workflow_watchers.lock() {
            guard
                .entry("sess-watch".to_owned())
                .or_default()
                .insert("wf-1".to_owned(), Arc::clone(&flag));
        }
        let cancelled = sup.cancel_session("sess-watch");
        assert!(cancelled.is_ok());
        assert!(cancelled.unwrap_or(false));
        assert!(flag.load(Ordering::SeqCst));
        let remaining = sup
            .workflow_watchers
            .lock()
            .map(|g| g.contains_key("sess-watch"))
            .unwrap_or(true);
        assert!(!remaining);
    }

    #[test]
    fn read_line_capped_truncates_oversized_line_and_advances_to_next() {
        let input = b"abcdefghij\nnext\n";
        let mut reader = BufReader::new(&input[..]);
        let mut out = String::new();
        let n1 = read_line_capped(&mut reader, &mut out, 4).unwrap_or(0);
        assert_eq!(n1, 11);
        assert_eq!(out, "abcd");
        let n2 = read_line_capped(&mut reader, &mut out, 16).unwrap_or(0);
        assert_eq!(n2, 5);
        assert_eq!(out, "next");
    }
}
