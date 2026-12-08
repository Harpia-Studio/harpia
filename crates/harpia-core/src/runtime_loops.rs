use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::orchestration::OrchestrationStore;
use harpia_protocol::RunPhase;

/// Constant-time byte comparison to prevent timing side-channels on HMAC signatures.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Computes HMAC-SHA256 using RFC 2104 (zero extra crate dependencies).
pub fn compute_hmac_sha256_hex(secret: &[u8], payload: &[u8]) -> String {
    const BLOCK_SIZE: usize = 64;
    let mut key_block = [0u8; BLOCK_SIZE];
    if secret.len() > BLOCK_SIZE {
        let hashed = Sha256::digest(secret);
        key_block[..hashed.len()].copy_from_slice(&hashed);
    } else {
        key_block[..secret.len()].copy_from_slice(secret);
    }

    let mut ipad = [0x36u8; BLOCK_SIZE];
    let mut opad = [0x5cu8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(payload);
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_digest);
    let digest = outer.finalize();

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
pub fn build_mcp_agent_config_fragment(
    agent_id: &str,
    server_name: &str,
    command: &str,
    args: &[String],
) -> Result<serde_json::Value, String> {
    let norm = agent_id.trim().to_ascii_lowercase();
    if server_name.trim().is_empty() || command.trim().is_empty() {
        return Err("server name and command are required".to_owned());
    }
    let (target_path, format, snippet) = match norm.as_str() {
        "codex" => (
            "~/.codex/config.toml",
            "toml",
            format!(
                "[mcp_servers.{server_name}]\ncommand = \"{command}\"\nargs = {:?}\n",
                args
            ),
        ),
        "claude" => (
            "~/.claude.json",
            "json",
            serde_json::json!({
                "mcpServers": {
                    server_name: { "command": command, "args": args }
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
