use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use subtle::ConstantTimeEq;

use crate::orchestration::OrchestrationStore;
use harpia_protocol::RunPhase;

type HmacSha256 = Hmac<Sha256>;

/// Constant-time byte comparison to prevent timing side-channels on HMAC signatures
/// without short-circuiting on length mismatches.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let max_len = a.len().max(b.len());
    let mut diff = if a.len() == b.len() { 0u8 } else { 1u8 };
    for i in 0..max_len {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        diff |= x ^ y;
    }
    diff == 0 && bool::from(a.ct_eq(b))
}

/// Computes HMAC-SHA256 using the audited RustCrypto `hmac` crate (with zeroized key state).
pub fn compute_hmac_sha256_hex(secret: &[u8], payload: &[u8]) -> String {
    let Ok(mut mac) = HmacSha256::new_from_slice(secret) else {
        return String::new();
    };
    mac.update(payload);
    let digest = mac.finalize().into_bytes();

    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

/// Verifies `sha256=<hex>` or raw `<hex>` webhook signatures in constant time.
pub fn verify_webhook_signature(secret: &str, payload: &[u8], signature_header: &str) -> bool {
    if secret.is_empty() {
        return false;
    }
    let provided = signature_header
        .trim()
        .strip_prefix("sha256=")
        .unwrap_or(signature_header.trim())
        .to_ascii_lowercase();
    let expected = compute_hmac_sha256_hex(secret.as_bytes(), payload);
    constant_time_eq(expected.as_bytes(), provided.as_bytes())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoordinatorStepReport {
    pub inspected_runs: usize,
    pub active_runs: usize,
    pub open_gates: usize,
    pub ready_task_ids: Vec<String>,
}

/// Evaluates all orchestration runs and returns tasks ready for worker dispatch (all dependencies satisfied).
pub fn evaluate_orchestration_coordinator_step(
    store: &OrchestrationStore,
) -> Result<CoordinatorStepReport, String> {
    let runs = store.list_runs().map_err(|e| e.to_string())?;
    let mut open_gates = 0usize;
    let mut active_runs = 0usize;
    let mut ready_task_ids = Vec::new();

    for run in &runs {
        if matches!(run.phase, RunPhase::Done | RunPhase::Failed) {
            continue;
        }
        active_runs += 1;
        let gates = store.list_gates(&run.id).map_err(|e| e.to_string())?;
        open_gates += gates.iter().filter(|g| g.resolved_at_ms.is_none()).count();
        let tasks = store.list_tasks(&run.id).map_err(|e| e.to_string())?;
        let completed: std::collections::HashSet<&str> = tasks
            .iter()
            .filter(|t| t.status == harpia_protocol::TaskStatus::Completed)
            .map(|t| t.id.as_str())
            .collect();
        for task in &tasks {
            if task.status == harpia_protocol::TaskStatus::Pending
                && task.deps.iter().all(|dep| completed.contains(dep.as_str()))
            {
                ready_task_ids.push(task.id.clone());
            }
        }
    }

    Ok(CoordinatorStepReport {
        inspected_runs: runs.len(),
        active_runs,
        open_gates,
        ready_task_ids,
    })
}

/// Generates surgical MCP client config fragments for real agent config files (JSON / TOML).
/// Rejects control characters and TOML/section injection in `server_name`, `command`, and `args`.
pub fn build_mcp_agent_config_fragment(
    agent_id: &str,
    server_name: &str,
    command: &str,
    args: &[String],
) -> Result<serde_json::Value, String> {
    let norm = agent_id.trim().to_ascii_lowercase();
    if server_name.chars().any(char::is_control)
        || command.chars().any(char::is_control)
        || args.iter().any(|a| a.chars().any(char::is_control))
    {
        return Err(
            "server name, command, and args must not contain control characters".to_owned(),
        );
    }
    let clean_name = server_name.trim();
    let clean_cmd = command.trim();
    if clean_name.is_empty() || clean_cmd.is_empty() {
        return Err("server name and command are required".to_owned());
    }
    if !clean_name
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err(
            "server name may only contain ASCII alphanumeric characters, '-' and '_'".to_owned(),
        );
    }
    let toml_escape = |s: &str| -> String {
        let mut out = String::with_capacity(s.len() + 2);
        out.push('"');
        for ch in s.chars() {
            match ch {
                '\\' => out.push_str("\\\\"),
                '"' => out.push_str("\\\""),
                other => out.push(other),
            }
        }
        out.push('"');
        out
    };
    let (target_path, format, snippet) = match norm.as_str() {
        "codex" => {
            let escaped_args: Vec<String> = args.iter().map(|a| toml_escape(a)).collect();
            (
                "~/.codex/config.toml",
                "toml",
                format!(
                    "[mcp_servers.{clean_name}]\ncommand = {}\nargs = [{}]\n",
                    toml_escape(clean_cmd),
                    escaped_args.join(", ")
                ),
            )
        }
        "claude" => (
            "~/.claude.json",
            "json",
            serde_json::json!({
                "mcpServers": {
                    clean_name: { "command": clean_cmd, "args": args }
                }
            })
            .to_string(),
        ),
        _ => (
            "~/.agents/mcp.json",
            "json",
            serde_json::json!({
                "mcpServers": {
                    server_name: { "command": command, "args": args }
                }
            })
            .to_string(),
        ),
    };
    Ok(serde_json::json!({
        "agentId": norm,
        "targetPath": target_path,
        "format": format,
        "snippet": snippet,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn webhook_hmac_sha256_verifies_valid_and_rejects_tampered_signatures() {
        let secret = "super-secret-key";
        let payload = br#"{"event":"push","ref":"refs/heads/main"}"#;
        let hex = compute_hmac_sha256_hex(secret.as_bytes(), payload);
        assert!(verify_webhook_signature(
            secret,
            payload,
            &format!("sha256={hex}")
        ));
        assert!(!verify_webhook_signature(
            secret,
            b"tampered",
            &format!("sha256={hex}")
        ));
        assert!(!verify_webhook_signature(
            "",
            payload,
            &format!("sha256={hex}")
        ));
    }

    #[test]
    fn mcp_config_fragment_supports_codex_toml_and_claude_json() {
        let codex =
            build_mcp_agent_config_fragment("codex", "harpia", "harpia", &["mcp".to_owned()]);
        assert!(codex.is_ok());
        if let Ok(v) = codex {
            assert_eq!(v["format"], "toml");
            assert_eq!(v["targetPath"], "~/.codex/config.toml");
        }
        let claude = build_mcp_agent_config_fragment("claude", "harpia", "harpia", &[]);
        assert!(claude.is_ok());
        if let Ok(v) = claude {
            assert_eq!(v["format"], "json");
            assert_eq!(v["targetPath"], "~/.claude.json");
        }
    }
}
