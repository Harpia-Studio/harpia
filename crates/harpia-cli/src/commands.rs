use std::collections::BTreeMap;
use std::process::ExitCode;
use std::time::Duration;

use clap::Subcommand;
use harpia_core::HarpiaRuntime;
use harpia_protocol::{RpcRequest, RpcResponse};

use crate::{print_json, send_http_rpc_with_timeout};

#[derive(Debug, Subcommand)]
pub enum FileAction {
    /// List files and directories inside a workspace
    Ls {
        workspace_id: String,
        #[arg(long)]
        path: Option<String>,
    },
    /// Read a workspace file (with SHA-256 digest and language detection)
    Read {
        workspace_id: String,
        path: String,
        #[arg(long)]
        max_bytes: Option<u32>,
    },
    /// Write a workspace file atomically with optional SHA-256 CAS guard
    Write {
        workspace_id: String,
        path: String,
        #[arg(long, allow_hyphen_values = true)]
        content: String,
        #[arg(long)]
        expected_sha256: Option<String>,
    },
}

#[derive(Debug, Subcommand)]
pub enum GitAction {
    /// List changed files in a Git worktree (porcelain v2 -z)
    Changed { workspace_id: String },
    /// Show unified diff (uncommitted, staged, or branch)
    Diff {
        workspace_id: String,
        #[arg(long)]
        path: Option<String>,
        #[arg(long, default_value = "uncommitted")]
        mode: String,
        #[arg(long)]
        base_ref: Option<String>,
    },
    /// Stage or unstage files in a Git worktree
    Stage {
        workspace_id: String,
        #[arg(long)]
        unstage: bool,
        #[arg(allow_hyphen_values = true)]
        paths: Vec<String>,
    },
    /// Commit staged changes
    Commit {
        workspace_id: String,
        #[arg(short, long, allow_hyphen_values = true)]
        message: String,
        #[arg(long)]
        amend: bool,
    },
    /// Show commit history
    Log {
        workspace_id: String,
        #[arg(long, default_value_t = 20)]
        limit: u32,
    },
    /// Blame a specific line of a file
    Blame {
        workspace_id: String,
        path: String,
        #[arg(long, default_value_t = 1)]
        line: u32,
    },
    /// Detect hosted forge review info (GitHub/GitLab/Bitbucket/Azure DevOps/Gitea)
    Review { workspace_id: String },
}

#[derive(Debug, Subcommand)]
pub enum AgentAction {
    /// List all built-in agents in the Harpia catalog
    Catalog,
    /// Detect which agents are currently installed in PATH
    Installed,
    /// Launch an agent inside a workspace PTY (requires --url / HARPIA_SERVER_URL)
    Launch {
        workspace_id: String,
        agent_id: String,
        #[arg(long)]
        account_id: Option<String>,
        #[arg(long)]
        prompt: Option<String>,
    },
}

#[derive(Debug, Subcommand)]
pub enum AccountAction {
    /// List isolated multi-account homes
    List {
        #[arg(long)]
        provider: Option<String>,
    },
    /// Add an isolated account home for a provider (claude, codex, gemini, cursor, grok)
    Add {
        provider: String,
        label: String,
        #[arg(long)]
        home_dir: Option<String>,
        #[arg(long)]
        system_default: bool,
    },
    /// Pause or resume an account
    Pause {
        id: String,
        #[arg(long)]
        resume: bool,
    },
    /// Remove an account
    Remove { id: String },
    /// Trigger automatic account switching after a usage-limit cut
    SwitchAfterLimit {
        provider: String,
        current_account_id: String,
        cut_id: String,
        #[arg(long)]
        cooldown_ms: Option<u64>,
    },
}

#[derive(Debug, Subcommand)]
pub enum ChatAction {
    /// List native chat sessions
    List {
        #[arg(long)]
        workspace_id: Option<String>,
        #[arg(long)]
        include_archived: bool,
    },
    /// Create a new native chat session
    Create {
        workspace_id: String,
        agent_id: String,
        #[arg(long)]
        account_id: Option<String>,
        #[arg(long)]
        title: Option<String>,
    },
    /// Read messages from a chat session
    Messages { session_id: String },
    /// Append a message to a chat session
    Send {
        session_id: String,
        #[arg(allow_hyphen_values = true)]
        content: String,
        #[arg(long, default_value = "user")]
        role: String,
        #[arg(long)]
        checkpoint: bool,
    },
    /// Update chat session status (idle, streaming, waiting-approval, sleeping, archived)
    Status { session_id: String, status: String },
    /// Queue a follow-up message
    Enqueue {
        session_id: String,
        #[arg(allow_hyphen_values = true)]
        content: String,
    },
    /// Fork a chat session (checkpoint, tip, portable)
    Fork {
        session_id: String,
        #[arg(long, default_value = "portable")]
        mode: String,
        #[arg(long)]
        up_to_seq: Option<u64>,
        #[arg(long)]
        title: Option<String>,
    },
    /// Search across chat messages
    Search {
        #[arg(allow_hyphen_values = true)]
        query: String,
        #[arg(long)]
        workspace_id: Option<String>,
        #[arg(long, default_value_t = 30)]
        limit: u32,
    },
    /// Create a Git rewind checkpoint for a chat session
    CheckpointCreate {
        session_id: String,
        #[arg(long)]
        label: Option<String>,
    },
    /// List rewind checkpoints for a chat session
    CheckpointList { session_id: String },
    /// Restore a worktree to a rewind checkpoint
    CheckpointRestore { checkpoint_id: String },
}

#[derive(Debug, Subcommand)]
pub enum ArtifactsAction {
    /// List artifacts
    List {
        #[arg(long)]
        workspace_id: Option<String>,
        #[arg(long)]
        session_id: Option<String>,
    },
    /// Create a Markdown or HTML artifact
    Create {
        workspace_id: String,
        title: String,
        #[arg(long, default_value = "markdown")]
        kind: String,
        #[arg(long, allow_hyphen_values = true)]
        content: String,
        #[arg(long)]
        session_id: Option<String>,
    },
    /// Update an artifact with optional SHA-256 CAS guard
    Update {
        id: String,
        #[arg(long, allow_hyphen_values = true)]
        content: String,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        expected_sha256: Option<String>,
    },
    /// Delete an artifact
    Delete { id: String },
}

#[derive(Debug, Subcommand)]
pub enum CliVaultAction {
    /// List sealed CLI profiles
    List,
    /// Add or update a sealed CLI profile
    Add {
        name: String,
        provider: String,
        #[arg(long)]
        executable: Option<String>,
        #[arg(long, default_value = "ask")]
        policy: String,
        #[arg(long, default_value_t = 100)]
        daily_limit: u32,
        /// Env secret pairs as KEY=VALUE (prefer --env-from to avoid argv exposure)
        #[arg(long = "env")]
        env_pairs: Vec<String>,
        /// Read secret value from current process environment variable KEY (repeatable)
        #[arg(long = "env-from")]
        env_from_keys: Vec<String>,
    },
    /// Classify a CLI command without executing it (pass args after `--`)
    Classify {
        provider: String,
        #[arg(long)]
        executable: Option<String>,
        #[arg(last = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
    /// Execute a sealed CLI profile with policy & exfiltration checks (pass args after `--`)
    Run {
        #[arg(long)]
        profile: String,
        #[arg(long)]
        cwd: Option<String>,
        #[arg(long)]
        approval_grant: Option<String>,
        #[arg(last = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
    /// Show OS Agent Secret Shield & Vault posture
    ShieldStatus,
}

#[derive(Debug, Subcommand)]
pub enum SecretsAction {
    /// List scoped secret metadata (never prints secret values)
    List {
        #[arg(long)]
        project_id: Option<String>,
    },
    /// Set a sealed scoped secret (global, project, or folder)
    Set {
        name: String,
        /// Secret value (prefer --value-stdin or --value-env to avoid argv exposure)
        #[arg(
            long,
            allow_hyphen_values = true,
            conflicts_with_all = ["value_stdin", "value_env"]
        )]
        value: Option<String>,
        /// Read secret value from stdin (trimmed of trailing newline)
        #[arg(long, conflicts_with_all = ["value", "value_env"])]
        value_stdin: bool,
        /// Read secret value from an environment variable
        #[arg(long, conflicts_with_all = ["value", "value_stdin"])]
        value_env: Option<String>,
        #[arg(long, default_value = "global")]
        scope: String,
        #[arg(long)]
        project_id: Option<String>,
        #[arg(long)]
        folder_scope: Option<String>,
        #[arg(long, default_value = "runtime")]
        stage: String,
        #[arg(long, default_value = "sealed")]
        exposure: String,
    },
    /// Delete a scoped secret by ID
    Delete { id: String },
    /// Resolve effective visible vs sealed secret names for a context
    Resolve {
        #[arg(long)]
        project_id: Option<String>,
        #[arg(long)]
        folder_path: Option<String>,
        #[arg(long, default_value = "runtime")]
        stage: String,
        #[arg(long, action = clap::ArgAction::Set, default_value_t = true)]
        for_agent: bool,
    },
}

#[derive(Debug, Subcommand)]
pub enum KeysAction {
    /// List sealed API key metadata
    List,
    /// Add a sealed API key with strict allowed_hosts
    Add {
        name: String,
        env_var: String,
        /// Secret value (prefer --secret-value-stdin or --secret-value-env to avoid argv exposure)
        #[arg(
            long,
            allow_hyphen_values = true,
            conflicts_with_all = ["secret_value_stdin", "secret_value_env"]
        )]
        secret_value: Option<String>,
        /// Read API key secret from stdin (trimmed of trailing newline)
        #[arg(long, conflicts_with_all = ["secret_value", "secret_value_env"])]
        secret_value_stdin: bool,
        /// Read API key secret from an environment variable
        #[arg(long, conflicts_with_all = ["secret_value", "secret_value_stdin"])]
        secret_value_env: Option<String>,
        #[arg(long = "host", required = true)]
        allowed_hosts: Vec<String>,
        #[arg(long = "method")]
        allowed_methods: Vec<String>,
        #[arg(long, default_value_t = 500)]
        daily_limit: u32,
    },
    /// Delete a sealed API key by ID
    Delete { id: String },
}

#[derive(Debug, Subcommand)]
pub enum ShieldAction {
    /// Show OS sandbox and vault encryption posture
    Status,
    /// Evaluate a PreToolUse file/shell guard check
    Check {
        #[arg(long, default_value = "run_command")]
        tool_name: String,
        #[arg(long, allow_hyphen_values = true)]
        path: Option<String>,
        #[arg(long, allow_hyphen_values = true)]
        shell_command: Option<String>,
        #[arg(long)]
        cwd: Option<String>,
    },
}

#[derive(Debug, Subcommand)]
pub enum AuditAction {
    /// List recent decrypted entries from the two-phase SealedAuditLog
    List {
        #[arg(long, default_value_t = 50)]
        limit: u32,
    },
}

pub async fn call_rpc_raw(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    method: &str,
    params: serde_json::Value,
    requires_server: bool,
) -> Result<serde_json::Value, String> {
    call_rpc_raw_with_timeout(
        runtime,
        url,
        method,
        params,
        requires_server,
        Duration::from_secs(15),
    )
    .await
}

pub async fn call_rpc_raw_with_timeout(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    method: &str,
    params: serde_json::Value,
    requires_server: bool,
    timeout: Duration,
) -> Result<serde_json::Value, String> {
    let req = RpcRequest {
        id: format!("cli-{}", uuid::Uuid::new_v4().simple()),
        method: method.to_owned(),
        params,
        target: None,
    };

    let resp: RpcResponse = if let Some(base) = url {
        let endpoint = crate::validate_rpc_endpoint(base)?;
        send_http_rpc_with_timeout(&endpoint, &req, timeout)
            .await
            .map_err(|err| format!("failed to reach {endpoint}: {err}"))?
    } else if requires_server {
        return Err(format!(
            "'{method}' requires a running server: pass --url http://127.0.0.1:<port> or set HARPIA_SERVER_URL"
        ));
    } else {
        runtime.handle_rpc(req)
    };

    if resp.ok {
        Ok(resp.result.unwrap_or(serde_json::Value::Null))
    } else {
        Err(resp
            .error
            .map(|e| e.message)
            .unwrap_or_else(|| format!("{method} failed")))
    }
}

pub async fn dispatch_rpc(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    method: &str,
    params: serde_json::Value,
    requires_server: bool,
) -> ExitCode {
    dispatch_rpc_with_timeout(
        runtime,
        url,
        method,
        params,
        requires_server,
        Duration::from_secs(15),
    )
    .await
}

pub async fn dispatch_rpc_with_timeout(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    method: &str,
    params: serde_json::Value,
    requires_server: bool,
    timeout: Duration,
) -> ExitCode {
    match call_rpc_raw_with_timeout(runtime, url, method, params, requires_server, timeout).await {
        Ok(val) => print_json(&val),
        Err(msg) => {
            eprintln!("{msg}");
            ExitCode::FAILURE
        }
    }
}

fn read_secret_from_stdin() -> Result<String, String> {
    use std::io::Read;
    let mut buf = String::new();
    std::io::stdin()
        .read_to_string(&mut buf)
        .map_err(|e| format!("failed to read secret from stdin: {e}"))?;
    Ok(buf.trim_end_matches(['\r', '\n']).to_owned())
}

pub async fn handle_file(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: FileAction,
) -> ExitCode {
    match action {
        FileAction::Ls { workspace_id, path } => {
            dispatch_rpc(
                runtime,
                url,
                "file.listDir",
                serde_json::json!({ "workspaceId": workspace_id, "relativePath": path }),
                false,
            )
            .await
        }
        FileAction::Read {
            workspace_id,
            path,
            max_bytes,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "file.read",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "relativePath": path,
                    "maxBytes": max_bytes
                }),
                false,
            )
            .await
        }
        FileAction::Write {
            workspace_id,
            path,
            content,
            expected_sha256,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "file.write",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "relativePath": path,
                    "content": content,
                    "expectedSha256": expected_sha256
                }),
                false,
            )
            .await
        }
    }
}

pub async fn handle_git(runtime: &HarpiaRuntime, url: Option<&str>, action: GitAction) -> ExitCode {
    match action {
        GitAction::Changed { workspace_id } => {
            dispatch_rpc(
                runtime,
                url,
                "git.changedFiles",
                serde_json::json!({ "id": workspace_id, "force": null }),
                false,
            )
            .await
        }
        GitAction::Diff {
            workspace_id,
            path,
            mode,
            base_ref,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "git.diff",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "relativePath": path,
                    "mode": mode,
                    "baseRef": base_ref
                }),
                false,
            )
            .await
        }
        GitAction::Stage {
            workspace_id,
            unstage,
            paths,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "git.stage",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "paths": paths,
                    "unstage": unstage
                }),
                false,
            )
            .await
        }
        GitAction::Commit {
            workspace_id,
            message,
            amend,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "git.commit",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "message": message,
                    "amend": amend
                }),
                false,
            )
            .await
        }
        GitAction::Log {
            workspace_id,
            limit,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "git.log",
                serde_json::json!({ "workspaceId": workspace_id, "limit": limit }),
                false,
            )
            .await
        }
        GitAction::Blame {
            workspace_id,
            path,
            line,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "git.blame",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "relativePath": path,
                    "line": line
                }),
                false,
            )
            .await
        }
        GitAction::Review { workspace_id } => {
            dispatch_rpc(
                runtime,
                url,
                "git.hostedReview",
                serde_json::json!({ "id": workspace_id, "force": null }),
                false,
            )
            .await
        }
    }
}

pub async fn handle_agent(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: AgentAction,
) -> ExitCode {
    match action {
        AgentAction::Catalog => {
            dispatch_rpc(
                runtime,
                url,
                "agent.catalog",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        AgentAction::Installed => {
            dispatch_rpc(
                runtime,
                url,
                "agent.installed",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        AgentAction::Launch {
            workspace_id,
            agent_id,
            account_id,
            prompt,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "agent.launch",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "agentId": agent_id,
                    "accountId": account_id,
                    "prompt": prompt,
                    "cols": null,
                    "rows": null
                }),
                true,
            )
            .await
        }
    }
}

pub async fn handle_account(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: AccountAction,
) -> ExitCode {
    match action {
        AccountAction::List { provider } => {
            dispatch_rpc(
                runtime,
                url,
                "account.list",
                serde_json::json!({ "provider": provider }),
                false,
            )
            .await
        }
        AccountAction::Add {
            provider,
            label,
            home_dir,
            system_default,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "account.add",
                serde_json::json!({
                    "provider": provider,
                    "label": label,
                    "homeDir": home_dir,
                    "isSystemDefault": system_default
                }),
                false,
            )
            .await
        }
        AccountAction::Pause { id, resume } => {
            dispatch_rpc(
                runtime,
                url,
                "account.pause",
                serde_json::json!({ "id": id, "paused": !resume }),
                false,
            )
            .await
        }
        AccountAction::Remove { id } => {
            dispatch_rpc(
                runtime,
                url,
                "account.remove",
                serde_json::json!({ "id": id }),
                false,
            )
            .await
        }
        AccountAction::SwitchAfterLimit {
            provider,
            current_account_id,
            cut_id,
            cooldown_ms,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "account.switchAfterLimit",
                serde_json::json!({
                    "provider": provider,
                    "currentAccountId": current_account_id,
                    "cutId": cut_id,
                    "cooldownMs": cooldown_ms
                }),
                false,
            )
            .await
        }
    }
}

pub async fn handle_chat(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: ChatAction,
) -> ExitCode {
    match action {
        ChatAction::List {
            workspace_id,
            include_archived,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "chat.list",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "includeArchived": include_archived
                }),
                false,
            )
            .await
        }
        ChatAction::Create {
            workspace_id,
            agent_id,
            account_id,
            title,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "chat.create",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "agentId": agent_id,
                    "accountId": account_id,
                    "title": title
                }),
                false,
            )
            .await
        }
        ChatAction::Messages { session_id } => {
            dispatch_rpc(
                runtime,
                url,
                "chat.messages",
                serde_json::json!({ "sessionId": session_id }),
                false,
            )
            .await
        }
        ChatAction::Send {
            session_id,
            content,
            role,
            checkpoint,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "chat.send",
                serde_json::json!({
                    "sessionId": session_id,
                    "role": role,
                    "content": content,
                    "toolName": null,
                    "createCheckpoint": checkpoint
                }),
                false,
            )
            .await
        }
        ChatAction::Status { session_id, status } => {
            dispatch_rpc(
                runtime,
                url,
                "chat.setStatus",
                serde_json::json!({ "sessionId": session_id, "status": status }),
                false,
            )
            .await
        }
        ChatAction::Enqueue {
            session_id,
            content,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "chat.enqueue",
                serde_json::json!({ "sessionId": session_id, "content": content }),
                false,
            )
            .await
        }
        ChatAction::Fork {
            session_id,
            mode,
            up_to_seq,
            title,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "chat.fork",
                serde_json::json!({
                    "sessionId": session_id,
                    "mode": mode,
                    "upToSeq": up_to_seq,
                    "title": title
                }),
                false,
            )
            .await
        }
        ChatAction::Search {
            query,
            workspace_id,
            limit,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "chat.search",
                serde_json::json!({
                    "query": query,
                    "workspaceId": workspace_id,
                    "limit": limit
                }),
                false,
            )
            .await
        }
        ChatAction::CheckpointCreate { session_id, label } => {
            dispatch_rpc(
                runtime,
                url,
                "chat.checkpointCreate",
                serde_json::json!({ "sessionId": session_id, "label": label }),
                false,
            )
            .await
        }
        ChatAction::CheckpointList { session_id } => {
            dispatch_rpc(
                runtime,
                url,
                "chat.checkpointList",
                serde_json::json!({ "sessionId": session_id }),
                false,
            )
            .await
        }
        ChatAction::CheckpointRestore { checkpoint_id } => {
            dispatch_rpc(
                runtime,
                url,
                "chat.checkpointRestore",
                serde_json::json!({ "checkpointId": checkpoint_id }),
                false,
            )
            .await
        }
    }
}

pub async fn handle_artifacts(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: ArtifactsAction,
) -> ExitCode {
    match action {
        ArtifactsAction::List {
            workspace_id,
            session_id,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "artifact.list",
                serde_json::json!({ "workspaceId": workspace_id, "sessionId": session_id }),
                false,
            )
            .await
        }
        ArtifactsAction::Create {
            workspace_id,
            title,
            kind,
            content,
            session_id,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "artifact.create",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "sessionId": session_id,
                    "title": title,
                    "kind": kind,
                    "content": content,
                    "expiresAtMs": null
                }),
                false,
            )
            .await
        }
        ArtifactsAction::Update {
            id,
            content,
            title,
            expected_sha256,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "artifact.update",
                serde_json::json!({
                    "id": id,
                    "title": title,
                    "content": content,
                    "expectedSha256": expected_sha256
                }),
                false,
            )
            .await
        }
        ArtifactsAction::Delete { id } => {
            dispatch_rpc(
                runtime,
                url,
                "artifact.delete",
                serde_json::json!({ "id": id }),
                false,
            )
            .await
        }
    }
}

pub async fn handle_cli_vault(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: CliVaultAction,
) -> ExitCode {
    match action {
        CliVaultAction::List => {
            dispatch_rpc(
                runtime,
                url,
                "vault.cli.list",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        CliVaultAction::Add {
            name,
            provider,
            executable,
            policy,
            daily_limit,
            env_pairs,
            env_from_keys,
        } => {
            let mut env_map = BTreeMap::new();
            if !env_pairs.is_empty() {
                eprintln!(
                    "warning: passing secrets via --env exposes them in argv; prefer --env-from KEY"
                );
            }
            for pair in env_pairs {
                let Some((k, v)) = pair.split_once('=') else {
                    eprintln!("invalid --env pair: expected KEY=VALUE");
                    return ExitCode::FAILURE;
                };
                if v.trim().is_empty() {
                    eprintln!("env secret value for '{}' cannot be empty", k.trim());
                    return ExitCode::FAILURE;
                }
                env_map.insert(k.trim().to_owned(), v.to_owned());
            }
            for key in env_from_keys {
                let clean = key.trim();
                match std::env::var(clean) {
                    Ok(val) if !val.trim().is_empty() => {
                        env_map.insert(clean.to_owned(), val);
                    }
                    Ok(_) => {
                        eprintln!("environment variable '{clean}' is empty");
                        return ExitCode::FAILURE;
                    }
                    Err(_) => {
                        eprintln!("environment variable '{clean}' is not set");
                        return ExitCode::FAILURE;
                    }
                }
            }
            let env_secrets = if env_map.is_empty() {
                None
            } else {
                Some(env_map)
            };
            dispatch_rpc(
                runtime,
                url,
                "vault.cli.add",
                serde_json::json!({
                    "name": name,
                    "provider": provider,
                    "executable": executable,
                    "policy": policy,
                    "dailyLimit": daily_limit,
                    "envSecrets": env_secrets
                }),
                false,
            )
            .await
        }
        CliVaultAction::Classify {
            provider,
            executable,
            args,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "vault.cli.classify",
                serde_json::json!({
                    "provider": provider,
                    "executable": executable,
                    "args": args
                }),
                false,
            )
            .await
        }
        CliVaultAction::Run {
            profile,
            cwd,
            approval_grant,
            args,
        } => {
            match call_rpc_raw_with_timeout(
                runtime,
                url,
                "vault.cli.run",
                serde_json::json!({
                    "profile": profile,
                    "args": args,
                    "cwd": cwd,
                    "approvalGrant": approval_grant
                }),
                false,
                Duration::from_secs(120),
            )
            .await
            {
                Ok(val) => {
                    if print_json(&val) != ExitCode::SUCCESS {
                        return ExitCode::FAILURE;
                    }
                    let code = val.get("exitCode").and_then(|v| v.as_i64()).unwrap_or(1);
                    if code == 0 {
                        ExitCode::SUCCESS
                    } else if let Ok(byte_code) = u8::try_from(code) {
                        ExitCode::from(byte_code)
                    } else {
                        ExitCode::FAILURE
                    }
                }
                Err(msg) => {
                    eprintln!("{msg}");
                    ExitCode::FAILURE
                }
            }
        }
        CliVaultAction::ShieldStatus => {
            dispatch_rpc(runtime, url, "vault.status", serde_json::Value::Null, false).await
        }
    }
}

pub async fn handle_secrets(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: SecretsAction,
) -> ExitCode {
    match action {
        SecretsAction::List { project_id } => {
            dispatch_rpc(
                runtime,
                url,
                "vault.secret.list",
                serde_json::json!({ "projectId": project_id }),
                false,
            )
            .await
        }
        SecretsAction::Set {
            name,
            value,
            value_stdin,
            value_env,
            scope,
            project_id,
            folder_scope,
            stage,
            exposure,
        } => {
            let resolved_value = if value_stdin {
                match read_secret_from_stdin() {
                    Ok(v) if !v.is_empty() => Some(v),
                    Ok(_) => {
                        eprintln!("secret value read from stdin is empty");
                        return ExitCode::FAILURE;
                    }
                    Err(e) => {
                        eprintln!("{e}");
                        return ExitCode::FAILURE;
                    }
                }
            } else if let Some(ref env_key) = value_env {
                match std::env::var(env_key.trim()) {
                    Ok(v) if !v.is_empty() => Some(v),
                    Ok(_) => {
                        eprintln!("environment variable '{}' is empty", env_key.trim());
                        return ExitCode::FAILURE;
                    }
                    Err(_) => {
                        eprintln!("environment variable '{}' is not set", env_key.trim());
                        return ExitCode::FAILURE;
                    }
                }
            } else {
                if value.is_some() {
                    eprintln!(
                        "warning: passing secret via --value exposes it in argv; prefer --value-stdin or --value-env"
                    );
                }
                value
            };
            dispatch_rpc(
                runtime,
                url,
                "vault.secret.set",
                serde_json::json!({
                    "name": name,
                    "value": resolved_value,
                    "scope": scope,
                    "projectId": project_id,
                    "folderScope": folder_scope,
                    "stage": stage,
                    "exposure": exposure,
                    "binding": "host-vault",
                    "externalRef": null
                }),
                false,
            )
            .await
        }
        SecretsAction::Delete { id } => {
            dispatch_rpc(
                runtime,
                url,
                "vault.secret.delete",
                serde_json::json!({ "id": id }),
                false,
            )
            .await
        }
        SecretsAction::Resolve {
            project_id,
            folder_path,
            stage,
            for_agent,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "vault.secret.resolve",
                serde_json::json!({
                    "projectId": project_id,
                    "folderPath": folder_path,
                    "stage": stage,
                    "forAgent": for_agent
                }),
                false,
            )
            .await
        }
    }
}

pub async fn handle_keys(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: KeysAction,
) -> ExitCode {
    match action {
        KeysAction::List => {
            dispatch_rpc(
                runtime,
                url,
                "vault.apikey.list",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        KeysAction::Add {
            name,
            env_var,
            secret_value,
            secret_value_stdin,
            secret_value_env,
            allowed_hosts,
            allowed_methods,
            daily_limit,
        } => {
            let resolved_secret = if secret_value_stdin {
                match read_secret_from_stdin() {
                    Ok(v) if !v.trim().is_empty() => v,
                    Ok(_) => {
                        eprintln!("API key secret read from stdin is empty");
                        return ExitCode::FAILURE;
                    }
                    Err(e) => {
                        eprintln!("{e}");
                        return ExitCode::FAILURE;
                    }
                }
            } else if let Some(ref env_key) = secret_value_env {
                match std::env::var(env_key.trim()) {
                    Ok(v) if !v.trim().is_empty() => v,
                    Ok(_) => {
                        eprintln!("environment variable '{}' is empty", env_key.trim());
                        return ExitCode::FAILURE;
                    }
                    Err(_) => {
                        eprintln!("environment variable '{}' is not set", env_key.trim());
                        return ExitCode::FAILURE;
                    }
                }
            } else if let Some(v) = secret_value {
                if v.trim().is_empty() {
                    eprintln!("API key secret value cannot be empty");
                    return ExitCode::FAILURE;
                }
                eprintln!(
                    "warning: passing API key via --secret-value exposes it in argv; prefer --secret-value-stdin or --secret-value-env"
                );
                v
            } else {
                eprintln!(
                    "one of --secret-value-stdin, --secret-value-env, or --secret-value is required"
                );
                return ExitCode::FAILURE;
            };
            let methods = if allowed_methods.is_empty() {
                None
            } else {
                Some(allowed_methods)
            };
            dispatch_rpc(
                runtime,
                url,
                "vault.apikey.add",
                serde_json::json!({
                    "name": name,
                    "envVar": env_var,
                    "secretValue": resolved_secret,
                    "allowedHosts": allowed_hosts,
                    "allowedMethods": methods,
                    "attachMode": "header",
                    "attachName": null,
                    "attachPrefix": null,
                    "dailyLimit": daily_limit
                }),
                false,
            )
            .await
        }
        KeysAction::Delete { id } => {
            dispatch_rpc(
                runtime,
                url,
                "vault.apikey.delete",
                serde_json::json!({ "id": id }),
                false,
            )
            .await
        }
    }
}

pub async fn handle_shield(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: ShieldAction,
) -> ExitCode {
    match action {
        ShieldAction::Status => {
            dispatch_rpc(runtime, url, "vault.status", serde_json::Value::Null, false).await
        }
        ShieldAction::Check {
            tool_name,
            path,
            shell_command,
            cwd,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "vault.shield.check",
                serde_json::json!({
                    "toolName": tool_name,
                    "path": path,
                    "shellCommand": shell_command,
                    "cwd": cwd
                }),
                false,
            )
            .await
        }
    }
}

pub async fn handle_audit(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: AuditAction,
) -> ExitCode {
    match action {
        AuditAction::List { limit } => {
            dispatch_rpc(
                runtime,
                url,
                "vault.audit.list",
                serde_json::json!({ "limit": limit }),
                false,
            )
            .await
        }
    }
}

#[derive(Debug, Subcommand)]
pub enum OrchestrationAction {
    /// Create a new orchestration DAG run
    RunCreate {
        objective: String,
        #[arg(long)]
        workspace_id: String,
        #[arg(long, default_value_t = 3)]
        concurrency_cap: u32,
    },
    /// List orchestration runs
    RunList,
    /// Create a task node inside an orchestration run
    TaskCreate {
        run_id: String,
        title: String,
        #[arg(long, allow_hyphen_values = true)]
        spec: String,
        #[arg(long = "dep")]
        deps: Vec<String>,
    },
    /// List tasks for a run
    TaskList { run_id: String },
    /// List decision gates for a run
    GateList { run_id: String },
    /// Resolve a pending decision gate
    GateResolve { gate_id: String, resolution: String },
    /// List mailbox messages for a run
    MailList {
        run_id: String,
        #[arg(long)]
        to_handle: Option<String>,
    },
}

#[derive(Debug, Subcommand)]
pub enum BotAction {
    /// Create an autonomous bot home (AGENTS.md, CLAUDE.md, SOUL.md, MEMORY.md)
    Create {
        name: String,
        #[arg(long)]
        folder: Option<String>,
        #[arg(long, allow_hyphen_values = true)]
        persona: Option<String>,
    },
    /// List registered bots
    List,
    /// Snapshot a bot's MEMORY.md lines with SHA-256 anchors
    MemorySnapshot { bot_id: String },
    /// Create a tracked bot item
    ItemCreate {
        bot_id: String,
        title: String,
        #[arg(long, allow_hyphen_values = true)]
        ask: Option<String>,
        #[arg(long)]
        link: Option<String>,
    },
    /// List tracked items for a bot
    ItemList { bot_id: String },
}

#[derive(Debug, Subcommand)]
pub enum AutomationAction {
    /// Create a scheduled or event-triggered automation
    Create {
        name: String,
        #[arg(long, default_value = "interval")]
        schedule_kind: String,
        #[arg(long)]
        interval_secs: Option<u64>,
        #[arg(long)]
        cron_expr: Option<String>,
        #[arg(long)]
        event_kind: Option<String>,
        #[arg(long, allow_hyphen_values = true)]
        prompt: String,
    },
    /// List automations
    List,
    /// Evaluate one due-run scheduler tick
    Tick,
    /// List run history for an automation
    Runs { automation_id: String },
}

#[derive(Debug, Subcommand)]
pub enum ConnectorAction {
    /// Register an external tracker/connector config (stores Vault secret reference only)
    ConfigAdd {
        provider: String,
        label: String,
        #[arg(long)]
        vault_secret_name: String,
        #[arg(long)]
        base_url: Option<String>,
    },
    /// List registered connector configs
    ConfigList,
    /// Record a WakaTime heartbeat
    WakaTimeRecord {
        project: String,
        #[arg(long, default_value = "session")]
        entity: String,
    },
    /// List recent WakaTime heartbeats
    WakaTimeList {
        #[arg(long, default_value_t = 20)]
        limit: u32,
    },
}

pub async fn handle_orchestration(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: OrchestrationAction,
) -> ExitCode {
    match action {
        OrchestrationAction::RunCreate {
            objective,
            workspace_id,
            concurrency_cap,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "orchestration.run.create",
                serde_json::json!({
                    "objective": objective,
                    "workspaceId": workspace_id,
                    "coordinatorHandle": null,
                    "concurrencyCap": concurrency_cap
                }),
                false,
            )
            .await
        }
        OrchestrationAction::RunList => {
            dispatch_rpc(
                runtime,
                url,
                "orchestration.run.list",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        OrchestrationAction::TaskCreate {
            run_id,
            title,
            spec,
            deps,
        } => {
            let deps_opt = if deps.is_empty() { None } else { Some(deps) };
            dispatch_rpc(
                runtime,
                url,
                "orchestration.task.create",
                serde_json::json!({
                    "runId": run_id,
                    "title": title,
                    "spec": spec,
                    "deps": deps_opt,
                    "depth": 0
                }),
                false,
            )
            .await
        }
        OrchestrationAction::TaskList { run_id } => {
            dispatch_rpc(
                runtime,
                url,
                "orchestration.task.list",
                serde_json::json!({ "runId": run_id }),
                false,
            )
            .await
        }
        OrchestrationAction::GateList { run_id } => {
            dispatch_rpc(
                runtime,
                url,
                "orchestration.gate.list",
                serde_json::json!({ "runId": run_id }),
                false,
            )
            .await
        }
        OrchestrationAction::GateResolve {
            gate_id,
            resolution,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "orchestration.gate.resolve",
                serde_json::json!({ "gateId": gate_id, "resolution": resolution }),
                false,
            )
            .await
        }
        OrchestrationAction::MailList { run_id, to_handle } => {
            dispatch_rpc(
                runtime,
                url,
                "orchestration.mail.list",
                serde_json::json!({ "runId": run_id, "toHandle": to_handle }),
                false,
            )
            .await
        }
    }
}

pub async fn handle_bot(runtime: &HarpiaRuntime, url: Option<&str>, action: BotAction) -> ExitCode {
    match action {
        BotAction::Create {
            name,
            folder,
            persona,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "bot.create",
                serde_json::json!({
                    "name": name,
                    "folder": folder,
                    "persona": persona,
                    "defaultAgentId": null
                }),
                false,
            )
            .await
        }
        BotAction::List => {
            dispatch_rpc(runtime, url, "bot.list", serde_json::Value::Null, false).await
        }
        BotAction::MemorySnapshot { bot_id } => {
            dispatch_rpc(
                runtime,
                url,
                "bot.memory.snapshot",
                serde_json::json!({ "botId": bot_id }),
                false,
            )
            .await
        }
        BotAction::ItemCreate {
            bot_id,
            title,
            ask,
            link,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "bot.item.create",
                serde_json::json!({
                    "botId": bot_id,
                    "title": title,
                    "askPrompt": ask,
                    "askOptions": null,
                    "linkedRef": link
                }),
                false,
            )
            .await
        }
        BotAction::ItemList { bot_id } => {
            dispatch_rpc(
                runtime,
                url,
                "bot.item.list",
                serde_json::json!({ "botId": bot_id }),
                false,
            )
            .await
        }
    }
}

pub async fn handle_automation(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: AutomationAction,
) -> ExitCode {
    match action {
        AutomationAction::Create {
            name,
            schedule_kind,
            interval_secs,
            cron_expr,
            event_kind,
            prompt,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "automation.create",
                serde_json::json!({
                    "name": name,
                    "scheduleKind": schedule_kind,
                    "cronExpr": cron_expr,
                    "intervalSecs": interval_secs,
                    "onceDeadlineMs": null,
                    "eventKind": event_kind,
                    "filterTextContains": null,
                    "filterFromOwnerOnly": false,
                    "targetWorkspaceId": null,
                    "targetBotId": null,
                    "prompt": prompt
                }),
                false,
            )
            .await
        }
        AutomationAction::List => {
            dispatch_rpc(
                runtime,
                url,
                "automation.list",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        AutomationAction::Tick => {
            dispatch_rpc(
                runtime,
                url,
                "automation.tick",
                serde_json::json!({}),
                false,
            )
            .await
        }
        AutomationAction::Runs { automation_id } => {
            dispatch_rpc(
                runtime,
                url,
                "automation.runs",
                serde_json::json!({ "automationId": automation_id }),
                false,
            )
            .await
        }
    }
}

pub async fn handle_connector(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: ConnectorAction,
) -> ExitCode {
    match action {
        ConnectorAction::ConfigAdd {
            provider,
            label,
            vault_secret_name,
            base_url,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "connector.config.add",
                serde_json::json!({
                    "provider": provider,
                    "label": label,
                    "vaultSecretName": vault_secret_name,
                    "baseUrl": base_url
                }),
                false,
            )
            .await
        }
        ConnectorAction::ConfigList => {
            dispatch_rpc(
                runtime,
                url,
                "connector.config.list",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        ConnectorAction::WakaTimeRecord { project, entity } => {
            dispatch_rpc(
                runtime,
                url,
                "wakatime.heartbeat.record",
                serde_json::json!({
                    "project": project,
                    "entity": entity,
                    "source": "cli"
                }),
                false,
            )
            .await
        }
        ConnectorAction::WakaTimeList { limit } => {
            dispatch_rpc(
                runtime,
                url,
                "wakatime.heartbeat.list",
                serde_json::json!({ "limit": limit }),
                false,
            )
            .await
        }
    }
}

#[derive(Debug, Subcommand)]
pub enum RulesAction {
    /// Sync canonical AGENTS.md rules across all 10 agent targets
    Sync {
        #[arg(long, allow_hyphen_values = true)]
        content: String,
        #[arg(long, default_value = "refuse")]
        conflict_policy: String,
    },
}

#[derive(Debug, Subcommand)]
pub enum MemoryAction {
    /// Write or update an AI Memory wiki page
    Write {
        slug: String,
        title: String,
        #[arg(long, allow_hyphen_values = true)]
        content: String,
        #[arg(long)]
        project_id: Option<String>,
    },
    /// Read an AI Memory wiki page by slug
    Read { slug: String },
    /// Hybrid search across AI Memory pages
    Search {
        #[arg(allow_hyphen_values = true)]
        query: String,
        #[arg(long)]
        project_id: Option<String>,
    },
    /// Lint AI Memory wiki for empty pages and duplicate titles
    Lint,
}

#[derive(Debug, Subcommand)]
pub enum SkillsAction {
    /// List installed skills with deterministic tree SHA-256 digests
    List,
}

#[derive(Debug, Subcommand)]
pub enum McpAction {
    /// Register an HTTP or stdio MCP server (stores Vault secret refs only)
    Add {
        name: String,
        #[arg(long, default_value = "http")]
        transport: String,
        #[arg(long)]
        endpoint: Option<String>,
        #[arg(long)]
        command: Option<String>,
    },
    /// List registered MCP servers
    List,
    /// Sync enabled MCP servers across all 11 agent targets
    Sync,
}

#[derive(Debug, Subcommand)]
pub enum PluginAction {
    /// List installed plugins and consented capabilities
    List,
    /// Grant or revoke a declared plugin capability
    Consent {
        plugin_id: String,
        capability: String,
        #[arg(long, action = clap::ArgAction::Set, default_value_t = true)]
        granted: bool,
    },
    /// Revoke a plugin via the kill-list
    Revoke {
        plugin_id: String,
        #[arg(long, default_value = "revoked by owner")]
        reason: String,
    },
    /// View plugin security audit events
    Audit {
        #[arg(long, default_value_t = 50)]
        limit: u32,
    },
}

pub async fn handle_rules(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: RulesAction,
) -> ExitCode {
    match action {
        RulesAction::Sync {
            content,
            conflict_policy,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "rules.sync",
                serde_json::json!({
                    "content": content,
                    "targets": null,
                    "conflictPolicy": conflict_policy
                }),
                false,
            )
            .await
        }
    }
}

pub async fn handle_memory(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: MemoryAction,
) -> ExitCode {
    match action {
        MemoryAction::Write {
            slug,
            title,
            content,
            project_id,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "memory.write",
                serde_json::json!({
                    "slug": slug,
                    "title": title,
                    "projectId": project_id,
                    "tags": null,
                    "contentMd": content
                }),
                false,
            )
            .await
        }
        MemoryAction::Read { slug } => {
            dispatch_rpc(
                runtime,
                url,
                "memory.read",
                serde_json::json!({ "slug": slug }),
                false,
            )
            .await
        }
        MemoryAction::Search { query, project_id } => {
            dispatch_rpc(
                runtime,
                url,
                "memory.search",
                serde_json::json!({
                    "query": query,
                    "projectId": project_id,
                    "limit": 20
                }),
                false,
            )
            .await
        }
        MemoryAction::Lint => {
            dispatch_rpc(runtime, url, "memory.lint", serde_json::Value::Null, false).await
        }
    }
}

pub async fn handle_skills(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: SkillsAction,
) -> ExitCode {
    match action {
        SkillsAction::List => {
            dispatch_rpc(runtime, url, "skills.list", serde_json::Value::Null, false).await
        }
    }
}

pub async fn handle_mcp(runtime: &HarpiaRuntime, url: Option<&str>, action: McpAction) -> ExitCode {
    match action {
        McpAction::Add {
            name,
            transport,
            endpoint,
            command,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "mcp.server.add",
                serde_json::json!({
                    "name": name,
                    "transport": transport,
                    "url": endpoint,
                    "command": command,
                    "args": null,
                    "envSecretRefs": null
                }),
                false,
            )
            .await
        }
        McpAction::List => {
            dispatch_rpc(
                runtime,
                url,
                "mcp.server.list",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        McpAction::Sync => {
            dispatch_rpc(runtime, url, "mcp.sync", serde_json::json!({}), false).await
        }
    }
}

pub async fn handle_plugin(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: PluginAction,
) -> ExitCode {
    match action {
        PluginAction::List => {
            dispatch_rpc(runtime, url, "plugin.list", serde_json::Value::Null, false).await
        }
        PluginAction::Consent {
            plugin_id,
            capability,
            granted,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "plugin.consent",
                serde_json::json!({
                    "pluginId": plugin_id,
                    "capability": capability,
                    "granted": granted
                }),
                false,
            )
            .await
        }
        PluginAction::Revoke { plugin_id, reason } => {
            dispatch_rpc(
                runtime,
                url,
                "plugin.revoke",
                serde_json::json!({ "pluginId": plugin_id, "reason": reason }),
                false,
            )
            .await
        }
        PluginAction::Audit { limit } => {
            dispatch_rpc(
                runtime,
                url,
                "plugin.audit",
                serde_json::json!({ "limit": limit }),
                false,
            )
            .await
        }
    }
}

#[derive(Debug, Subcommand)]
pub enum HostAction {
    /// Add or update an SSH host entry
    Add {
        alias: String,
        hostname: String,
        #[arg(long)]
        username: String,
        #[arg(long, default_value_t = 22)]
        port: u16,
        #[arg(long)]
        fingerprint: Option<String>,
    },
    /// List registered SSH hosts
    List,
    /// Evaluate headless daemon network source policy for an IP
    CheckNetwork {
        ip: String,
        #[arg(long, default_value = "loopback-only")]
        policy: String,
    },
}

#[derive(Debug, Subcommand)]
pub enum PairAction {
    /// Create a single-use E2EE pairing invite
    Invite {
        #[arg(long, default_value = "paired-desktop")]
        role: String,
        #[arg(long)]
        host_pubkey: String,
    },
    /// List paired servers & mobile companions
    List,
    /// Revoke a paired server by ID
    Revoke { peer_id: String },
}

#[derive(Debug, Subcommand)]
pub enum VmAction {
    /// Create an ephemeral VM recipe
    RecipeCreate {
        name: String,
        image: String,
        #[arg(long, default_value_t = 2)]
        cpus: u32,
        #[arg(long, default_value_t = 4096)]
        memory_mb: u32,
    },
    /// List VM recipes
    RecipeList,
}

pub async fn handle_host(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: HostAction,
) -> ExitCode {
    match action {
        HostAction::Add {
            alias,
            hostname,
            username,
            port,
            fingerprint,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "remote.ssh.add",
                serde_json::json!({
                    "alias": alias,
                    "hostname": hostname,
                    "port": port,
                    "username": username,
                    "pinnedFingerprintSha256": fingerprint
                }),
                false,
            )
            .await
        }
        HostAction::List => {
            dispatch_rpc(
                runtime,
                url,
                "remote.ssh.list",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        HostAction::CheckNetwork { ip, policy } => {
            dispatch_rpc(
                runtime,
                url,
                "remote.network.check",
                serde_json::json!({ "ip": ip, "policy": policy }),
                false,
            )
            .await
        }
    }
}

pub async fn handle_pair(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: PairAction,
) -> ExitCode {
    match action {
        PairAction::Invite { role, host_pubkey } => {
            dispatch_rpc(
                runtime,
                url,
                "remote.pair.createInvite",
                serde_json::json!({ "role": role, "hostPubkeyB64": host_pubkey }),
                false,
            )
            .await
        }
        PairAction::List => {
            dispatch_rpc(
                runtime,
                url,
                "remote.pair.list",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        PairAction::Revoke { peer_id } => {
            dispatch_rpc(
                runtime,
                url,
                "remote.pair.revoke",
                serde_json::json!({ "peerId": peer_id }),
                false,
            )
            .await
        }
    }
}

pub async fn handle_vm(runtime: &HarpiaRuntime, url: Option<&str>, action: VmAction) -> ExitCode {
    match action {
        VmAction::RecipeCreate {
            name,
            image,
            cpus,
            memory_mb,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "remote.vm.recipeCreate",
                serde_json::json!({
                    "name": name,
                    "image": image,
                    "cpus": cpus,
                    "memoryMb": memory_mb,
                    "sshHostAlias": null
                }),
                false,
            )
            .await
        }
        VmAction::RecipeList => {
            dispatch_rpc(
                runtime,
                url,
                "remote.vm.recipeList",
                serde_json::Value::Null,
                false,
            )
            .await
        }
    }
}

#[derive(Debug, Subcommand)]
pub enum BrowserAction {
    /// Detect installed external Chromium/Chrome binaries
    Binaries,
    /// Create a per-worktree isolated browser CDP session
    Create {
        workspace_id: String,
        #[arg(long)]
        initial_url: Option<String>,
    },
    /// Navigate an active browser session (blocks file://, javascript:, chrome://)
    Navigate {
        session_id: String,
        target_url: String,
    },
    /// List active browser sessions
    List,
    /// Close a browser session
    Close { session_id: String },
}

#[derive(Debug, Subcommand)]
pub enum EmulatorAction {
    /// Acquire an exclusive per-worktree lease on an Android/iOS emulator device
    Acquire {
        workspace_id: String,
        #[arg(long, default_value = "android")]
        platform: String,
        device_serial: String,
    },
    /// Release an emulator device lease (must match owning workspace_id)
    Release {
        workspace_id: String,
        device_serial: String,
    },
    /// List active emulator leases
    List,
}

#[derive(Debug, Subcommand)]
pub enum ComputerAction {
    /// Show OS Computer Use accessibility & screen-capture capabilities
    Capabilities,
    /// Evaluate Computer Use safety guards (password managers & dangerous shortcuts)
    GuardCheck {
        #[arg(long, default_value = "click")]
        action: String,
        #[arg(long)]
        target_app: Option<String>,
        #[arg(long)]
        hotkey: Option<String>,
        #[arg(long)]
        allow_dangerous_shortcuts: bool,
    },
}

pub async fn handle_browser(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: BrowserAction,
) -> ExitCode {
    match action {
        BrowserAction::Binaries => {
            dispatch_rpc(
                runtime,
                url,
                "browser.binaries",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        BrowserAction::Create {
            workspace_id,
            initial_url,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "browser.session.create",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "initialUrl": initial_url,
                    "profileKind": "isolated",
                    "trustLocalhostSelfSigned": false
                }),
                true,
            )
            .await
        }
        BrowserAction::Navigate {
            session_id,
            target_url,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "browser.session.navigate",
                serde_json::json!({ "sessionId": session_id, "url": target_url }),
                true,
            )
            .await
        }
        BrowserAction::List => {
            dispatch_rpc(
                runtime,
                url,
                "browser.session.list",
                serde_json::Value::Null,
                true,
            )
            .await
        }
        BrowserAction::Close { session_id } => {
            dispatch_rpc(
                runtime,
                url,
                "browser.session.close",
                serde_json::json!({ "sessionId": session_id }),
                true,
            )
            .await
        }
    }
}

pub async fn handle_emulator(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: EmulatorAction,
) -> ExitCode {
    match action {
        EmulatorAction::Acquire {
            workspace_id,
            platform,
            device_serial,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "emulator.lease.acquire",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "platform": platform,
                    "deviceSerial": device_serial
                }),
                true,
            )
            .await
        }
        EmulatorAction::Release {
            workspace_id,
            device_serial,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "emulator.lease.release",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "deviceSerial": device_serial
                }),
                true,
            )
            .await
        }
        EmulatorAction::List => {
            dispatch_rpc(
                runtime,
                url,
                "emulator.lease.list",
                serde_json::Value::Null,
                true,
            )
            .await
        }
    }
}

pub async fn handle_computer(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: ComputerAction,
) -> ExitCode {
    match action {
        ComputerAction::Capabilities => {
            dispatch_rpc(
                runtime,
                url,
                "computer.capabilities",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        ComputerAction::GuardCheck {
            action,
            target_app,
            hotkey,
            allow_dangerous_shortcuts,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "computer.guard.check",
                serde_json::json!({
                    "action": action,
                    "targetApp": target_app,
                    "hotkey": hotkey,
                    "allowDangerousShortcuts": allow_dangerous_shortcuts
                }),
                false,
            )
            .await
        }
    }
}

#[derive(Debug, Subcommand)]
pub enum CollabAction {
    /// List team members
    Members,
    /// Add or update a team member (e.g., Kermit)
    AddMember {
        name: String,
        #[arg(long)]
        handle: Option<String>,
        #[arg(long)]
        role: Option<String>,
        #[arg(long)]
        email: Option<String>,
    },
    /// List collaboration topics
    Topics {
        #[arg(long)]
        workspace_id: Option<String>,
        #[arg(long)]
        include_archived: bool,
    },
    /// Create a collaboration topic
    CreateTopic {
        title: String,
        #[arg(long)]
        description: Option<String>,
        #[arg(long = "member")]
        members: Vec<String>,
        #[arg(long)]
        workspace_id: Option<String>,
        #[arg(long)]
        session_id: Option<String>,
        #[arg(long)]
        auto_resume: bool,
    },
    /// Send a message, HTML artifact, media link, or interactive decision to a topic
    Send {
        topic_id: String,
        #[arg(long, default_value = "")]
        body: String,
        #[arg(long)]
        html_file: Option<std::path::PathBuf>,
        #[arg(long)]
        link: Option<String>,
        #[arg(long)]
        link_title: Option<String>,
        #[arg(long)]
        question: Option<String>,
        /// Decision option in "Label" or "Label|Description" format (repeatable)
        #[arg(long = "option")]
        options: Vec<String>,
        #[arg(long)]
        session_id: Option<String>,
        #[arg(long)]
        auto_resume: bool,
    },
    /// Answer a pending collaboration decision
    Answer {
        #[arg(long)]
        decision_id: Option<String>,
        #[arg(long)]
        share_token: Option<String>,
        #[arg(long)]
        option: Option<String>,
        #[arg(long)]
        custom: Option<String>,
        #[arg(long)]
        comment: Option<String>,
        #[arg(long)]
        as_member: Option<String>,
        #[arg(long)]
        as_name: Option<String>,
    },
    /// List collaboration decisions
    Decisions {
        #[arg(long)]
        topic_id: Option<String>,
        #[arg(long)]
        pending_only: bool,
    },
    /// Wait until a teammate answers a decision, then print the decision JSON
    Wait {
        decision_id: String,
        #[arg(long, default_value_t = 3600)]
        timeout_secs: u64,
        #[arg(long, default_value_t = 1000)]
        poll_ms: u64,
    },
}

pub async fn handle_collab(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: CollabAction,
) -> ExitCode {
    match action {
        CollabAction::Members => {
            dispatch_rpc(
                runtime,
                url,
                "collab.member.list",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        CollabAction::AddMember {
            name,
            handle,
            role,
            email,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "collab.member.upsert",
                serde_json::json!({
                    "name": name,
                    "handle": handle,
                    "role": role,
                    "email": email
                }),
                false,
            )
            .await
        }
        CollabAction::Topics {
            workspace_id,
            include_archived,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "collab.topic.list",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "includeArchived": include_archived
                }),
                false,
            )
            .await
        }
        CollabAction::CreateTopic {
            title,
            description,
            members,
            workspace_id,
            session_id,
            auto_resume,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "collab.topic.create",
                serde_json::json!({
                    "title": title,
                    "description": description,
                    "memberIds": members,
                    "workspaceId": workspace_id,
                    "linkedSessionId": session_id,
                    "autoResumeAgent": auto_resume
                }),
                false,
            )
            .await
        }
        CollabAction::Send {
            topic_id,
            body,
            html_file,
            link,
            link_title,
            question,
            options,
            session_id,
            auto_resume,
        } => {
            let mut attachments = Vec::new();
            if let Some(path) = html_file {
                let html = match std::fs::read_to_string(&path) {
                    Ok(content) => content,
                    Err(err) => {
                        eprintln!("failed to read html file '{}': {err}", path.display());
                        return ExitCode::FAILURE;
                    }
                };
                let title = path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("artifact.html")
                    .to_owned();
                attachments.push(serde_json::json!({
                    "kind": "html-artifact",
                    "title": title,
                    "mimeType": "text/html",
                    "content": html,
                    "sourcePath": path.display().to_string()
                }));
            }
            if let Some(link_url) = link {
                let title = link_title.unwrap_or_else(|| link_url.clone());
                attachments.push(serde_json::json!({
                    "kind": "link",
                    "title": title,
                    "url": link_url
                }));
            }
            let decision = question.map(|q| {
                let parsed_options: Vec<serde_json::Value> = options
                    .into_iter()
                    .enumerate()
                    .map(|(idx, raw)| {
                        let mut parts = raw.splitn(2, '|');
                        let label = parts.next().unwrap_or(&raw).trim().to_owned();
                        let description = parts.next().map(|d| d.trim().to_owned());
                        serde_json::json!({
                            "id": format!("opt-{}", idx + 1),
                            "label": label,
                            "description": description,
                            "variantIndex": (idx + 1) as u32
                        })
                    })
                    .collect();
                serde_json::json!({
                    "question": q,
                    "options": parsed_options,
                    "allowCustomAnswer": true,
                    "linkedSessionId": session_id,
                    "autoResumeAgent": auto_resume
                })
            });
            dispatch_rpc(
                runtime,
                url,
                "collab.message.send",
                serde_json::json!({
                    "topicId": topic_id,
                    "body": body,
                    "sourceSessionId": session_id,
                    "attachments": attachments,
                    "decision": decision
                }),
                false,
            )
            .await
        }
        CollabAction::Answer {
            decision_id,
            share_token,
            option,
            custom,
            comment,
            as_member,
            as_name,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "collab.decision.answer",
                serde_json::json!({
                    "decisionId": decision_id,
                    "shareToken": share_token,
                    "selectedOptionId": option,
                    "customAnswer": custom,
                    "comment": comment,
                    "answeredByMemberId": as_member,
                    "answeredByName": as_name
                }),
                false,
            )
            .await
        }
        CollabAction::Decisions {
            topic_id,
            pending_only,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "collab.decision.list",
                serde_json::json!({
                    "topicId": topic_id,
                    "pendingOnly": pending_only
                }),
                false,
            )
            .await
        }
        CollabAction::Wait {
            decision_id,
            timeout_secs,
            poll_ms,
        } => {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout_secs.max(1));
            let interval = Duration::from_millis(poll_ms.clamp(200, 10_000));
            loop {
                let list_val = match call_rpc_raw(
                    runtime,
                    url,
                    "collab.decision.list",
                    serde_json::json!({ "pendingOnly": false }),
                    false,
                )
                .await
                {
                    Ok(v) => v,
                    Err(err) => {
                        eprintln!("{err}");
                        return ExitCode::FAILURE;
                    }
                };
                if let Some(arr) = list_val.as_array() {
                    if let Some(found) = arr
                        .iter()
                        .find(|item| item.get("id").and_then(|v| v.as_str()) == Some(&decision_id))
                    {
                        let status = found
                            .get("status")
                            .and_then(|v| v.as_str())
                            .unwrap_or("pending");
                        if status != "pending" {
                            return print_json(found);
                        }
                    } else {
                        eprintln!("decision '{decision_id}' not found");
                        return ExitCode::FAILURE;
                    }
                }
                if tokio::time::Instant::now() >= deadline {
                    eprintln!("timed out waiting for decision '{decision_id}'");
                    return ExitCode::FAILURE;
                }
                tokio::time::sleep(interval).await;
            }
        }
    }
}
