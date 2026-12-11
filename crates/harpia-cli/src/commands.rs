use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::OnceLock;
use std::time::Duration;

use clap::Subcommand;
use harpia_core::HarpiaRuntime;
use harpia_protocol::{CallerContext, RpcRequest, RpcResponse};

use crate::{print_json, send_http_rpc_with_auth, send_http_rpc_with_timeout};

#[derive(Debug, Default)]
struct GlobalCliOptions {
    grant: Option<String>,
    agent_name: Option<String>,
}

static GLOBAL_CLI_OPTIONS: OnceLock<GlobalCliOptions> = OnceLock::new();

pub fn set_global_cli_options(grant: Option<String>, agent_name: Option<String>) {
    let _ = GLOBAL_CLI_OPTIONS.set(GlobalCliOptions {
        grant: grant.and_then(|s| (!s.trim().is_empty()).then_some(s)),
        agent_name: agent_name.and_then(|s| (!s.trim().is_empty()).then_some(s)),
    });
}

pub fn global_approval_grant() -> Option<String> {
    GLOBAL_CLI_OPTIONS.get().and_then(|o| o.grant.clone())
}

pub fn global_agent_name() -> Option<&'static str> {
    GLOBAL_CLI_OPTIONS
        .get()
        .and_then(|o| o.agent_name.as_deref())
}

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
    /// Read metadata (size, kind, modified time) for a workspace path
    Stat { workspace_id: String, path: String },
    /// Create a directory inside a workspace
    Mkdir { workspace_id: String, path: String },
    /// Rename or move a file or directory inside a workspace
    Rename {
        workspace_id: String,
        from: String,
        to: String,
    },
    /// Copy a file inside a workspace
    Copy {
        workspace_id: String,
        from: String,
        to: String,
    },
    /// Delete a file or directory inside a workspace
    Delete { workspace_id: String, path: String },
    /// Open a workspace file or folder in an external editor (cursor, vscode, zed, etc.)
    OpenExternal {
        workspace_id: String,
        #[arg(long, default_value = "code")]
        editor: String,
        #[arg(long)]
        path: Option<String>,
        #[arg(long)]
        line: Option<u32>,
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
    /// List local and remote Git branches
    Branches { workspace_id: String },
    /// Create a new Git branch
    BranchCreate {
        workspace_id: String,
        branch: String,
        #[arg(long)]
        checkout: bool,
    },
    /// Checkout an existing Git branch
    Checkout {
        workspace_id: String,
        branch: String,
    },
    /// Delete a Git branch (requires human approval when invoked by an agent)
    BranchDelete {
        workspace_id: String,
        branch: String,
        #[arg(long)]
        force: bool,
    },
    /// Rename a Git branch
    BranchRename {
        workspace_id: String,
        old_name: String,
        new_name: String,
    },
    /// Fetch updates from a Git remote
    Fetch {
        workspace_id: String,
        #[arg(long)]
        remote: Option<String>,
    },
    /// Pull updates from upstream
    Pull {
        workspace_id: String,
        #[arg(long)]
        rebase: bool,
    },
    /// Push commits to a Git remote (requires human approval when invoked by an agent)
    Push {
        workspace_id: String,
        #[arg(long)]
        remote: Option<String>,
        #[arg(long)]
        branch: Option<String>,
        #[arg(long)]
        set_upstream: bool,
    },
    /// Discard uncommitted changes for a file or worktree (requires human approval)
    Discard {
        workspace_id: String,
        #[arg(long)]
        path: Option<String>,
    },
    /// Start, continue, or abort a Git rebase (requires human approval)
    Rebase {
        workspace_id: String,
        #[arg(long, default_value = "start")]
        action: String,
        #[arg(long)]
        onto_ref: Option<String>,
    },
    /// Inspect upstream branch tracking and ahead/behind counts
    UpstreamStatus { workspace_id: String },
    /// List Git submodules in a workspace
    Submodules { workspace_id: String },
    /// Check whether paths are ignored by .gitignore
    CheckIgnored {
        workspace_id: String,
        #[arg(required = true)]
        paths: Vec<String>,
    },
    /// Show the unified diff of a specific commit SHA
    CommitDiff { workspace_id: String, sha: String },
    /// Read a file blob at a specific Git revision (default HEAD)
    ReadBlob {
        workspace_id: String,
        path: String,
        #[arg(long)]
        rev: Option<String>,
    },
    /// Discover nested Git repositories under a directory
    DiscoverRepos {
        root_path: String,
        #[arg(long, default_value_t = 3)]
        max_depth: usize,
    },
    /// Read the repository pull request template
    PrTemplate { workspace_id: String },
    /// Render a commit or PR recipe prompt
    CommitRecipe {
        #[arg(long, default_value = "commit")]
        template: String,
        #[arg(long)]
        branch: Option<String>,
        #[arg(long = "file")]
        files: Vec<String>,
        #[arg(long, allow_hyphen_values = true)]
        diff: Option<String>,
    },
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
    /// List supported ACP agent dialects
    AcpDialects,
    /// Evaluate whether a session should compact based on token count and idle age
    CompactEvaluate {
        #[arg(long)]
        current_tokens: u64,
        #[arg(long)]
        token_threshold: u64,
        #[arg(long, default_value_t = 0)]
        last_activity_age_secs: u64,
    },
    /// Plan lifecycle hooks for an agent CLI
    HooksPlan {
        agent_id: String,
        #[arg(long)]
        port: Option<u16>,
    },
    /// Clean up a raw voice transcript
    VoiceCleanup {
        #[arg(allow_hyphen_values = true)]
        text: String,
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
    /// Reorder account priority for a provider
    Reorder {
        provider: String,
        #[arg(required = true)]
        ordered_ids: Vec<String>,
    },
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
    /// Run a native agent chat turn in a session
    RunTurn {
        session_id: String,
        #[arg(long)]
        workspace_id: String,
        #[arg(long)]
        agent_id: String,
        #[arg(long, allow_hyphen_values = true)]
        prompt: String,
        #[arg(long)]
        model: Option<String>,
    },
    /// Cancel an active streaming chat turn
    CancelTurn { session_id: String },
    /// List currently running native chat turns
    ActiveRuns,
    /// List queued follow-up messages for a chat session
    QueueList { session_id: String },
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
pub enum SudoAction {
    /// Show Managed Sudo session status, rule count, and OS sudo cache warning
    Status,
    /// List pre-authorized Managed Sudo rules (read-only; add/delete in Harpia UI)
    Rules,
    /// Classify a sudo command against Harpia policy without executing it
    Classify {
        /// Executable name or trusted absolute path
        executable: String,
        /// Command arguments (pass after `--`)
        #[arg(last = true)]
        args: Vec<String>,
    },
    /// Lock and immediately zeroize the encrypted RAM sudo session
    Lock,
    /// Run a command through Harpia Managed Sudo (auto-runs pre-authorized or prompts Harpia modal)
    Run {
        /// Optional working directory
        #[arg(long)]
        cwd: Option<String>,
        /// Optional requester label (e.g. agent name)
        #[arg(long)]
        requester: Option<String>,
        /// Optional workspace ID
        #[arg(long)]
        workspace_id: Option<String>,
        /// Output full structured JSON instead of raw stdout/stderr
        #[arg(long)]
        json: bool,
        /// Executable and arguments (pass after `--`, e.g. `harpia sudo run -- systemctl status nginx`)
        #[arg(last = true, required = true)]
        command: Vec<String>,
    },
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
    /// Ask the human user to type a secret into Harpia's protected modal (zero plaintext to AI)
    Request {
        name: String,
        #[arg(long)]
        reason: String,
        #[arg(long, default_value = "global")]
        scope: String,
        #[arg(long)]
        project_id: Option<String>,
        #[arg(long)]
        folder_path: Option<String>,
        #[arg(long)]
        stage: Option<String>,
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
    /// Mint a short-lived API key gateway lease (Strong 2FA required for agents)
    Lease {
        key_name: String,
        #[arg(long, default_value_t = 300)]
        ttl_secs: u64,
    },
}

#[derive(Debug, Subcommand)]
pub enum ShieldAction {
    /// Show OS sandbox and vault encryption posture
    Status,
    /// Probe OS keychain availability and lock status
    KeychainStatus,
    /// Generate an OS sandbox / Seatbelt profile for a workspace
    SeatbeltProfile { workspace_id: String },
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

fn resolve_local_fallback_caller(control_endpoint_present: bool) -> CallerContext {
    resolve_local_fallback_caller_with(control_endpoint_present, global_agent_name(), |key| {
        std::env::var(key).ok()
    })
}

fn resolve_local_fallback_caller_with<F>(
    control_endpoint_present: bool,
    agent_name_flag: Option<&str>,
    env_get: F,
) -> CallerContext
where
    F: Fn(&str) -> Option<String>,
{
    let non_empty = |key: &str| {
        env_get(key)
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
    };
    let session_id = non_empty("HARPIA_AGENT_SESSION_ID");
    let role_raw = non_empty("HARPIA_CALLER_ROLE").or_else(|| non_empty("HARPIA_CALLER"));
    let agent_name = agent_name_flag
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| non_empty("HARPIA_AGENT_NAME"))
        .or_else(|| non_empty("HARPIA_AGENT_ID"));

    let detected_agent_env = session_id.is_some()
        || role_raw.is_some()
        || agent_name.is_some()
        || [
            "HARPIA_AGENT_TMP",
            "CLAUDECODE",
            "CLAUDE_CODE_ENTRYPOINT",
            "CODEX_SANDBOX",
            "CODEX_CI",
            "CURSOR_AGENT",
            "GEMINI_CLI",
            "OPENCODE",
            "AIDER",
            "MCP_CLIENT",
        ]
        .iter()
        .any(|k| non_empty(k).is_some());

    if control_endpoint_present || detected_agent_env {
        let is_mcp = role_raw.as_deref().is_some_and(|r| {
            r.eq_ignore_ascii_case("agent-mcp")
                || r.eq_ignore_ascii_case("agent_mcp")
                || r.eq_ignore_ascii_case("mcp")
        });
        if is_mcp {
            CallerContext::agent_mcp(agent_name, session_id)
        } else {
            CallerContext::agent_cli(agent_name, session_id)
        }
    } else {
        CallerContext::human_ui()
    }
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
        approval_grant_id: global_approval_grant(),
    };

    let control_endpoint = crate::mcp_server::discover_control_endpoint(runtime.instance_dir());
    let resp: RpcResponse = if let Some(base) = url {
        let endpoint = crate::validate_rpc_endpoint(base)?;
        send_http_rpc_with_timeout(&endpoint, &req, timeout)
            .await
            .map_err(|err| format!("failed to reach {endpoint}: {err}"))?
    } else if let Some(ref ctrl) = control_endpoint
        && let Ok(endpoint) = crate::validate_rpc_endpoint(&ctrl.url)
        && let Ok(resp) = send_http_rpc_with_auth(
            &endpoint,
            &req,
            timeout,
            Some(&ctrl.token),
            Some("agent-cli"),
            global_agent_name(),
        )
        .await
    {
        resp
    } else if requires_server {
        return Err(format!(
            "'{method}' requires a running server: pass --url http://127.0.0.1:<port> or set HARPIA_SERVER_URL"
        ));
    } else {
        let caller = resolve_local_fallback_caller(control_endpoint.is_some());
        runtime.handle_rpc_with_caller(req, caller)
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

const MAX_STDIN_SECRET_BYTES: u64 = 64 * 1024;

fn read_secret_from_stdin() -> Result<String, String> {
    use std::io::Read;
    let mut raw = zeroize::Zeroizing::new(Vec::new());
    std::io::stdin()
        .take(MAX_STDIN_SECRET_BYTES + 1)
        .read_to_end(&mut raw)
        .map_err(|e| format!("failed to read secret from stdin: {e}"))?;
    if raw.len() as u64 > MAX_STDIN_SECRET_BYTES {
        return Err(format!(
            "secret read from stdin exceeds maximum allowed size ({MAX_STDIN_SECRET_BYTES} bytes)"
        ));
    }
    let owned_raw = std::mem::take(&mut *raw);
    let text = zeroize::Zeroizing::new(
        String::from_utf8(owned_raw)
            .map_err(|_| "secret read from stdin is not valid UTF-8".to_owned())?,
    );
    Ok(text.trim_end_matches(['\r', '\n']).to_owned())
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
        FileAction::Stat { workspace_id, path } => {
            dispatch_rpc(
                runtime,
                url,
                "file.stat",
                serde_json::json!({ "workspaceId": workspace_id, "relativePath": path }),
                false,
            )
            .await
        }
        FileAction::Mkdir { workspace_id, path } => {
            dispatch_rpc(
                runtime,
                url,
                "file.mkdir",
                serde_json::json!({ "workspaceId": workspace_id, "relativePath": path }),
                false,
            )
            .await
        }
        FileAction::Rename {
            workspace_id,
            from,
            to,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "file.rename",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "fromRelativePath": from,
                    "toRelativePath": to
                }),
                false,
            )
            .await
        }
        FileAction::Copy {
            workspace_id,
            from,
            to,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "file.copy",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "fromRelativePath": from,
                    "toRelativePath": to
                }),
                false,
            )
            .await
        }
        FileAction::Delete { workspace_id, path } => {
            dispatch_rpc(
                runtime,
                url,
                "file.delete",
                serde_json::json!({ "workspaceId": workspace_id, "relativePath": path }),
                false,
            )
            .await
        }
        FileAction::OpenExternal {
            workspace_id,
            editor,
            path,
            line,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "editor.openExternal",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "editor": editor,
                    "path": path,
                    "line": line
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
        GitAction::Branches { workspace_id } => {
            dispatch_rpc(
                runtime,
                url,
                "git.branch.list",
                serde_json::json!({ "workspaceId": workspace_id }),
                false,
            )
            .await
        }
        GitAction::BranchCreate {
            workspace_id,
            branch,
            checkout,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "git.branch.create",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "branch": branch,
                    "checkout": checkout
                }),
                false,
            )
            .await
        }
        GitAction::Checkout {
            workspace_id,
            branch,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "git.branch.checkout",
                serde_json::json!({ "workspaceId": workspace_id, "branch": branch }),
                false,
            )
            .await
        }
        GitAction::BranchDelete {
            workspace_id,
            branch,
            force,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "git.branch.delete",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "branch": branch,
                    "force": force
                }),
                false,
            )
            .await
        }
        GitAction::BranchRename {
            workspace_id,
            old_name,
            new_name,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "git.branchRename",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "oldName": old_name,
                    "newName": new_name
                }),
                false,
            )
            .await
        }
        GitAction::Fetch {
            workspace_id,
            remote,
        } => {
            dispatch_rpc_with_timeout(
                runtime,
                url,
                "git.fetch",
                serde_json::json!({ "workspaceId": workspace_id, "remote": remote }),
                false,
                Duration::from_secs(60),
            )
            .await
        }
        GitAction::Pull {
            workspace_id,
            rebase,
        } => {
            dispatch_rpc_with_timeout(
                runtime,
                url,
                "git.pull",
                serde_json::json!({ "workspaceId": workspace_id, "rebase": rebase }),
                false,
                Duration::from_secs(60),
            )
            .await
        }
        GitAction::Push {
            workspace_id,
            remote,
            branch,
            set_upstream,
        } => {
            dispatch_rpc_with_timeout(
                runtime,
                url,
                "git.push",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "remote": remote,
                    "branch": branch,
                    "setUpstream": set_upstream
                }),
                false,
                Duration::from_secs(60),
            )
            .await
        }
        GitAction::Discard { workspace_id, path } => {
            dispatch_rpc(
                runtime,
                url,
                "git.discard",
                serde_json::json!({ "workspaceId": workspace_id, "relativePath": path }),
                false,
            )
            .await
        }
        GitAction::Rebase {
            workspace_id,
            action,
            onto_ref,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "git.rebase",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "action": action,
                    "ontoRef": onto_ref
                }),
                false,
            )
            .await
        }
        GitAction::UpstreamStatus { workspace_id } => {
            dispatch_rpc(
                runtime,
                url,
                "git.upstreamStatus",
                serde_json::json!({ "workspaceId": workspace_id }),
                false,
            )
            .await
        }
        GitAction::Submodules { workspace_id } => {
            dispatch_rpc(
                runtime,
                url,
                "git.submodules",
                serde_json::json!({ "workspaceId": workspace_id }),
                false,
            )
            .await
        }
        GitAction::CheckIgnored {
            workspace_id,
            paths,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "git.checkIgnored",
                serde_json::json!({ "workspaceId": workspace_id, "paths": paths }),
                false,
            )
            .await
        }
        GitAction::CommitDiff { workspace_id, sha } => {
            dispatch_rpc(
                runtime,
                url,
                "git.commitDiff",
                serde_json::json!({ "workspaceId": workspace_id, "commitSha": sha }),
                false,
            )
            .await
        }
        GitAction::ReadBlob {
            workspace_id,
            path,
            rev,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "git.readBlob",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "relativePath": path,
                    "rev": rev
                }),
                false,
            )
            .await
        }
        GitAction::DiscoverRepos {
            root_path,
            max_depth,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "git.discoverRepos",
                serde_json::json!({ "rootPath": root_path, "maxDepth": max_depth }),
                false,
            )
            .await
        }
        GitAction::PrTemplate { workspace_id } => {
            dispatch_rpc(
                runtime,
                url,
                "git.pr.template",
                serde_json::json!({ "workspaceId": workspace_id }),
                false,
            )
            .await
        }
        GitAction::CommitRecipe {
            template,
            branch,
            files,
            diff,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "git.commit.recipe",
                serde_json::json!({
                    "template": template,
                    "branch": branch,
                    "files": files,
                    "diff": diff
                }),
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
        AgentAction::AcpDialects => {
            dispatch_rpc(
                runtime,
                url,
                "agent.acp.dialects",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        AgentAction::CompactEvaluate {
            current_tokens,
            token_threshold,
            last_activity_age_secs,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "agent.compact.evaluate",
                serde_json::json!({
                    "currentTokens": current_tokens,
                    "tokenThreshold": token_threshold,
                    "lastActivityAgeSecs": last_activity_age_secs
                }),
                false,
            )
            .await
        }
        AgentAction::HooksPlan { agent_id, port } => {
            dispatch_rpc(
                runtime,
                url,
                "agent.hooks.plan",
                serde_json::json!({ "agentId": agent_id, "port": port }),
                false,
            )
            .await
        }
        AgentAction::VoiceCleanup { text } => {
            dispatch_rpc(
                runtime,
                url,
                "voice.cleanup",
                serde_json::json!({ "text": text }),
                false,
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
        AccountAction::Reorder {
            provider,
            ordered_ids,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "account.reorder",
                serde_json::json!({ "provider": provider, "orderedIds": ordered_ids }),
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
        ChatAction::RunTurn {
            session_id,
            workspace_id,
            agent_id,
            prompt,
            model,
        } => {
            dispatch_rpc_with_timeout(
                runtime,
                url,
                "chat.runTurn",
                serde_json::json!({
                    "sessionId": session_id,
                    "workspaceId": workspace_id,
                    "agentId": agent_id,
                    "prompt": prompt,
                    "model": model
                }),
                true,
                Duration::from_secs(60),
            )
            .await
        }
        ChatAction::CancelTurn { session_id } => {
            dispatch_rpc(
                runtime,
                url,
                "chat.cancelTurn",
                serde_json::json!({ "sessionId": session_id }),
                true,
            )
            .await
        }
        ChatAction::ActiveRuns => {
            dispatch_rpc(
                runtime,
                url,
                "chat.activeRuns",
                serde_json::Value::Null,
                true,
            )
            .await
        }
        ChatAction::QueueList { session_id } => {
            dispatch_rpc(
                runtime,
                url,
                "chat.queueList",
                serde_json::json!({ "sessionId": session_id }),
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

pub async fn handle_sudo(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: SudoAction,
) -> ExitCode {
    match action {
        SudoAction::Status => {
            dispatch_rpc(
                runtime,
                url,
                "vault.sudo.status",
                serde_json::json!({}),
                false,
            )
            .await
        }
        SudoAction::Rules => {
            dispatch_rpc(
                runtime,
                url,
                "vault.sudo.rules.list",
                serde_json::json!({}),
                false,
            )
            .await
        }
        SudoAction::Classify { executable, args } => {
            dispatch_rpc(
                runtime,
                url,
                "vault.sudo.classify",
                serde_json::json!({
                    "executable": executable,
                    "args": args
                }),
                false,
            )
            .await
        }
        SudoAction::Lock => {
            dispatch_rpc(
                runtime,
                url,
                "vault.sudo.lock",
                serde_json::json!({}),
                false,
            )
            .await
        }
        SudoAction::Run {
            cwd,
            requester,
            workspace_id,
            json,
            command,
        } => {
            let Some((executable, args)) = command.split_first() else {
                eprintln!("error: missing executable after `--`");
                return ExitCode::FAILURE;
            };
            match call_rpc_raw_with_timeout(
                runtime,
                url,
                "vault.sudo.run",
                serde_json::json!({
                    "executable": executable,
                    "args": args,
                    "cwd": cwd,
                    "requester": requester,
                    "workspaceId": workspace_id
                }),
                false,
                Duration::from_secs(330),
            )
            .await
            {
                Ok(val) => {
                    if json {
                        if print_json(&val) != ExitCode::SUCCESS {
                            return ExitCode::FAILURE;
                        }
                    } else {
                        if let Some(stdout) = val.get("stdout").and_then(|v| v.as_str())
                            && !stdout.is_empty()
                        {
                            print!("{stdout}");
                        }
                        if let Some(stderr) = val.get("stderr").and_then(|v| v.as_str())
                            && !stderr.is_empty()
                        {
                            eprint!("{stderr}");
                        }
                    }
                    let code = val.get("exitCode").and_then(|v| v.as_i64()).unwrap_or(-1);
                    if code == 0 {
                        ExitCode::SUCCESS
                    } else {
                        ExitCode::from(u8::try_from(code).unwrap_or(1))
                    }
                }
                Err(err) => {
                    eprintln!("{err}");
                    ExitCode::FAILURE
                }
            }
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
        SecretsAction::Request {
            name,
            reason,
            scope,
            project_id,
            folder_path,
            stage,
        } => {
            let resp = crate::mcp_server::dispatch_agent_rpc(
                runtime,
                url,
                "agent-cli",
                global_agent_name(),
                "vault.secret.requestFromUser",
                serde_json::json!({
                    "name": name,
                    "reason": reason,
                    "scope": scope,
                    "projectId": project_id,
                    "folderPath": folder_path,
                    "stage": stage
                }),
                None,
                Duration::from_secs(15),
            )
            .await;
            print_agent_rpc_response(&resp)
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
        KeysAction::Lease { key_name, ttl_secs } => {
            dispatch_rpc(
                runtime,
                url,
                "vault.gateway.lease",
                serde_json::json!({ "keyName": key_name, "ttlSecs": ttl_secs }),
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
        ShieldAction::KeychainStatus => {
            dispatch_rpc(
                runtime,
                url,
                "vault.keychain.status",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        ShieldAction::SeatbeltProfile { workspace_id } => {
            dispatch_rpc(
                runtime,
                url,
                "vault.seatbelt.profile",
                serde_json::json!({ "workspaceId": workspace_id }),
                false,
            )
            .await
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
    /// Dispatch an orchestration task to an assignee worker
    TaskDispatch {
        run_id: String,
        task_id: String,
        #[arg(long)]
        workspace_id: String,
        #[arg(long)]
        assignee: String,
        #[arg(long)]
        base_drift_commits: Option<u32>,
    },
    /// Mark a dispatched worker task complete or failed
    WorkerDone {
        run_id: String,
        task_id: String,
        #[arg(long)]
        dispatch_id: String,
        #[arg(long)]
        assignee: String,
        #[arg(long, action = clap::ArgAction::Set, default_value_t = true)]
        succeeded: bool,
        #[arg(long)]
        subject: String,
        #[arg(long, allow_hyphen_values = true)]
        body: String,
    },
    /// Send a peer-guarded mailbox message between agents
    MailSend {
        run_id: String,
        #[arg(long)]
        from_handle: String,
        #[arg(long)]
        to_handle: String,
        #[arg(long)]
        from_workspace_id: String,
        #[arg(long)]
        to_workspace_id: String,
        #[arg(long, default_value = "worker")]
        sender_rank: String,
        #[arg(long, default_value = "worker")]
        target_rank: String,
        #[arg(long, default_value = "info")]
        msg_type: String,
        #[arg(long)]
        priority: Option<String>,
        #[arg(long)]
        subject: String,
        #[arg(long, allow_hyphen_values = true)]
        body: String,
    },
    /// Advance the orchestration coordinator by one step
    CoordinatorStep,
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
    /// Undo a bot MEMORY.md tidy-up using its history ID
    MemoryUndo { bot_id: String, history_id: String },
    /// Create a tracked bot item
    ItemCreate {
        bot_id: String,
        title: String,
        #[arg(long, allow_hyphen_values = true)]
        ask: Option<String>,
        #[arg(long)]
        link: Option<String>,
    },
    /// Update a tracked bot item (with optimistic version check)
    ItemUpdate {
        id: String,
        #[arg(long)]
        expected_version: u32,
        #[arg(long)]
        status: Option<String>,
        #[arg(long, allow_hyphen_values = true)]
        ask: Option<String>,
        #[arg(long)]
        link: Option<String>,
    },
    /// List tracked items for a bot
    ItemList { bot_id: String },
    /// Create a multi-bot group
    GroupCreate {
        name: String,
        #[arg(long = "member", required = true)]
        member_bot_ids: Vec<String>,
    },
    /// Halt a bot group through a sequence number
    GroupHalt {
        group_id: String,
        #[arg(long, default_value_t = 0)]
        through_sequence: u64,
    },
    /// Post a message to a bot group
    GroupPost {
        group_id: String,
        #[arg(long)]
        root_request_id: String,
        #[arg(long)]
        sender: String,
        #[arg(long, allow_hyphen_values = true)]
        body: String,
    },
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
    /// Trigger an automation event
    TriggerEvent {
        event_kind: String,
        #[arg(long, allow_hyphen_values = true)]
        text: String,
        #[arg(long)]
        from_owner: bool,
    },
    /// List run history for an automation
    Runs { automation_id: String },
    /// Mark an automation run complete
    RunComplete {
        run_id: String,
        #[arg(long, action = clap::ArgAction::Set, default_value_t = true)]
        succeeded: bool,
    },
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
    /// List cached issues for a connector config
    IssueList { workspace_config_id: String },
    /// Upsert a cached issue in a connector config
    IssueUpsert {
        workspace_config_id: String,
        #[arg(long)]
        provider: String,
        #[arg(long)]
        key: String,
        #[arg(long)]
        title: String,
        #[arg(long, allow_hyphen_values = true)]
        description: Option<String>,
        #[arg(long, default_value = "open")]
        state: String,
    },
    /// Convert Markdown to Jira Atlassian Document Format (ADF)
    JiraMdToAdf {
        #[arg(allow_hyphen_values = true)]
        markdown: String,
    },
    /// Convert Jira ADF JSON to Markdown
    JiraAdfToMd {
        #[arg(allow_hyphen_values = true)]
        adf_json: String,
    },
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
        OrchestrationAction::TaskDispatch {
            run_id,
            task_id,
            workspace_id,
            assignee,
            base_drift_commits,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "orchestration.task.dispatch",
                serde_json::json!({
                    "runId": run_id,
                    "taskId": task_id,
                    "workspaceId": workspace_id,
                    "assigneeHandle": assignee,
                    "baseDriftCommits": base_drift_commits
                }),
                false,
            )
            .await
        }
        OrchestrationAction::WorkerDone {
            run_id,
            task_id,
            dispatch_id,
            assignee,
            succeeded,
            subject,
            body,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "orchestration.worker.done",
                serde_json::json!({
                    "runId": run_id,
                    "taskId": task_id,
                    "dispatchId": dispatch_id,
                    "assigneeHandle": assignee,
                    "succeeded": succeeded,
                    "subject": subject,
                    "body": body
                }),
                false,
            )
            .await
        }
        OrchestrationAction::MailSend {
            run_id,
            from_handle,
            to_handle,
            from_workspace_id,
            to_workspace_id,
            sender_rank,
            target_rank,
            msg_type,
            priority,
            subject,
            body,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "orchestration.mail.send",
                serde_json::json!({
                    "runId": run_id,
                    "fromHandle": from_handle,
                    "toHandle": to_handle,
                    "fromWorkspaceId": from_workspace_id,
                    "toWorkspaceId": to_workspace_id,
                    "senderRank": sender_rank,
                    "targetRank": target_rank,
                    "msgType": msg_type,
                    "priority": priority,
                    "subject": subject,
                    "body": body,
                    "approvalGrant": global_approval_grant()
                }),
                false,
            )
            .await
        }
        OrchestrationAction::CoordinatorStep => {
            dispatch_rpc(
                runtime,
                url,
                "orchestration.coordinator.step",
                serde_json::json!({}),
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
        BotAction::MemoryUndo { bot_id, history_id } => {
            dispatch_rpc(
                runtime,
                url,
                "bot.memory.undo",
                serde_json::json!({ "botId": bot_id, "historyId": history_id }),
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
        BotAction::ItemUpdate {
            id,
            expected_version,
            status,
            ask,
            link,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "bot.item.update",
                serde_json::json!({
                    "id": id,
                    "expectedVersion": expected_version,
                    "status": status,
                    "askPrompt": ask,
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
        BotAction::GroupCreate {
            name,
            member_bot_ids,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "bot.group.create",
                serde_json::json!({ "name": name, "memberBotIds": member_bot_ids }),
                false,
            )
            .await
        }
        BotAction::GroupHalt {
            group_id,
            through_sequence,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "bot.group.halt",
                serde_json::json!({ "groupId": group_id, "throughSequence": through_sequence }),
                false,
            )
            .await
        }
        BotAction::GroupPost {
            group_id,
            root_request_id,
            sender,
            body,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "bot.group.post",
                serde_json::json!({
                    "groupId": group_id,
                    "rootRequestId": root_request_id,
                    "sender": sender,
                    "body": body
                }),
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
        AutomationAction::TriggerEvent {
            event_kind,
            text,
            from_owner,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "automation.triggerEvent",
                serde_json::json!({
                    "eventKind": event_kind,
                    "text": text,
                    "fromOwner": from_owner
                }),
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
        AutomationAction::RunComplete { run_id, succeeded } => {
            dispatch_rpc(
                runtime,
                url,
                "automation.run.complete",
                serde_json::json!({ "runId": run_id, "succeeded": succeeded }),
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
        ConnectorAction::IssueList {
            workspace_config_id,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "connector.issue.list",
                serde_json::json!({ "workspaceConfigId": workspace_config_id }),
                false,
            )
            .await
        }
        ConnectorAction::IssueUpsert {
            workspace_config_id,
            provider,
            key,
            title,
            description,
            state,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "connector.issue.upsert",
                serde_json::json!({
                    "workspaceConfigId": workspace_config_id,
                    "provider": provider,
                    "key": key,
                    "title": title,
                    "descriptionMd": description,
                    "state": state
                }),
                false,
            )
            .await
        }
        ConnectorAction::JiraMdToAdf { markdown } => {
            dispatch_rpc(
                runtime,
                url,
                "connector.jira.mdToAdf",
                serde_json::json!({ "markdown": markdown }),
                false,
            )
            .await
        }
        ConnectorAction::JiraAdfToMd { adf_json } => {
            let adf: serde_json::Value = match serde_json::from_str(&adf_json) {
                Ok(v) => v,
                Err(err) => {
                    eprintln!("invalid ADF JSON: {err}");
                    return ExitCode::FAILURE;
                }
            };
            dispatch_rpc(
                runtime,
                url,
                "connector.jira.adfToMd",
                serde_json::json!({ "adf": adf }),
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
    /// Install a skill from a JSON file map (requires human approval for agents)
    Install {
        name: String,
        /// JSON object mapping relative file paths to contents
        #[arg(long, allow_hyphen_values = true)]
        files_json: String,
        #[arg(long)]
        expected_tree_sha256: Option<String>,
    },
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
    /// Generate the MCP bridge configuration spec for an agent target
    BridgeSpec {
        agent_id: String,
        #[arg(long, default_value = "harpia")]
        server_name: String,
        #[arg(long, default_value = "harpia")]
        command: String,
        #[arg(long = "arg")]
        args: Vec<String>,
    },
    /// Run Harpia's native stdio MCP server for full governed AI control over Harpia
    Serve {
        /// Optional caller agent identifier shown in approval modals and audit logs
        #[arg(long)]
        agent_name: Option<String>,
    },
}

#[derive(Debug, Subcommand)]
pub enum PluginAction {
    /// List installed plugins and consented capabilities
    List,
    /// Install a verified plugin from a JSON manifest (Strong 2FA required for agents)
    Install {
        /// JSON InstallPluginParams payload
        #[arg(long, allow_hyphen_values = true)]
        manifest_json: String,
    },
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
        SkillsAction::Install {
            name,
            files_json,
            expected_tree_sha256,
        } => {
            let files: serde_json::Value = match serde_json::from_str(&files_json) {
                Ok(v) => v,
                Err(err) => {
                    eprintln!("invalid --files-json: {err}");
                    return ExitCode::FAILURE;
                }
            };
            dispatch_rpc(
                runtime,
                url,
                "skills.install",
                serde_json::json!({
                    "name": name,
                    "files": files,
                    "expectedTreeSha256": expected_tree_sha256
                }),
                false,
            )
            .await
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
        McpAction::BridgeSpec {
            agent_id,
            server_name,
            command,
            args,
        } => {
            let resolved_args = if args.is_empty() {
                vec!["mcp".to_owned(), "serve".to_owned()]
            } else {
                args
            };
            dispatch_rpc(
                runtime,
                url,
                "mcp.bridge.spec",
                serde_json::json!({
                    "agentId": agent_id,
                    "serverName": server_name,
                    "command": command,
                    "args": resolved_args
                }),
                false,
            )
            .await
        }
        McpAction::Serve { agent_name } => {
            let resolved_name = agent_name.as_deref().or(global_agent_name());
            match crate::mcp_server::run_mcp_stdio_server(runtime, url, resolved_name).await {
                Ok(()) => ExitCode::SUCCESS,
                Err(err) => {
                    eprintln!("MCP server error: {err}");
                    ExitCode::FAILURE
                }
            }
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
        PluginAction::Install { manifest_json } => {
            let manifest: serde_json::Value = match serde_json::from_str(&manifest_json) {
                Ok(v) => v,
                Err(err) => {
                    eprintln!("invalid --manifest-json: {err}");
                    return ExitCode::FAILURE;
                }
            };
            dispatch_rpc(runtime, url, "plugin.install", manifest, false).await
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
    /// Verify and pin an SSH host key fingerprint
    VerifyKey {
        host_id: String,
        fingerprint: String,
        #[arg(long)]
        allow_tofu: bool,
    },
    /// Create an SSH port forward rule
    Forward {
        host_id: String,
        #[arg(long, default_value = "local")]
        kind: String,
        #[arg(long)]
        local_port: u16,
        #[arg(long)]
        remote_host: Option<String>,
        #[arg(long)]
        remote_port: Option<u16>,
        #[arg(long)]
        persistent: Option<bool>,
    },
    /// Parse the local ~/.ssh/config file
    ParseConfig,
    /// Build hardened SSH command arguments
    BuildArgs {
        user: String,
        host: String,
        #[arg(long, default_value_t = 22)]
        port: u16,
        #[arg(long)]
        local_forward: Option<String>,
        #[arg(long)]
        socks_port: Option<u16>,
    },
    /// Evaluate WSL no-boot policy
    WslCanBoot {
        #[arg(long, default_value = "stopped")]
        state: String,
        #[arg(long, default_value = "background-poll")]
        reason: String,
    },
    /// Map between Windows UNC paths and WSL Linux paths
    WslMapPath {
        #[arg(long)]
        unc_path: Option<String>,
        #[arg(long)]
        distro: Option<String>,
        #[arg(long)]
        linux_path: Option<String>,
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
    /// Accept an E2EE pairing invite
    Accept {
        invite_id: String,
        #[arg(long)]
        label: String,
        #[arg(long)]
        peer_pubkey: String,
        #[arg(long)]
        transcript_hash: String,
    },
    /// List paired servers & mobile companions
    List,
    /// Revoke a paired server by ID
    Revoke { peer_id: String },
    /// Check whether an RPC method is allowed for a paired role
    CheckAllowlist { role: String, method: String },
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
    /// Provision an ephemeral VM instance from a recipe
    Provision {
        recipe_id: String,
        #[arg(long)]
        workspace_id: String,
        #[arg(long)]
        root_digest: String,
    },
    /// Transition an ephemeral VM instance state
    Transition {
        instance_id: String,
        target_state: String,
        #[arg(long)]
        expected_root_digest: Option<String>,
    },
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
        HostAction::VerifyKey {
            host_id,
            fingerprint,
            allow_tofu,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "remote.ssh.verifyHostKey",
                serde_json::json!({
                    "hostId": host_id,
                    "fingerprint": fingerprint,
                    "allowTofu": allow_tofu
                }),
                false,
            )
            .await
        }
        HostAction::Forward {
            host_id,
            kind,
            local_port,
            remote_host,
            remote_port,
            persistent,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "remote.ssh.forwardCreate",
                serde_json::json!({
                    "hostId": host_id,
                    "kind": kind,
                    "localPort": local_port,
                    "remoteHost": remote_host,
                    "remotePort": remote_port,
                    "persistent": persistent
                }),
                false,
            )
            .await
        }
        HostAction::ParseConfig => {
            dispatch_rpc(
                runtime,
                url,
                "remote.ssh.parseConfig",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        HostAction::BuildArgs {
            user,
            host,
            port,
            local_forward,
            socks_port,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "remote.ssh.buildArgs",
                serde_json::json!({
                    "user": user,
                    "host": host,
                    "port": port,
                    "localForward": local_forward,
                    "socksPort": socks_port
                }),
                false,
            )
            .await
        }
        HostAction::WslCanBoot { state, reason } => {
            dispatch_rpc(
                runtime,
                url,
                "remote.wsl.canBoot",
                serde_json::json!({ "state": state, "reason": reason }),
                false,
            )
            .await
        }
        HostAction::WslMapPath {
            unc_path,
            distro,
            linux_path,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "remote.wsl.mapPath",
                serde_json::json!({
                    "uncPath": unc_path,
                    "distro": distro,
                    "linuxPath": linux_path
                }),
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
        PairAction::Accept {
            invite_id,
            label,
            peer_pubkey,
            transcript_hash,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "remote.pair.accept",
                serde_json::json!({
                    "inviteId": invite_id,
                    "label": label,
                    "peerPubkeyB64": peer_pubkey,
                    "transcriptHashB64": transcript_hash
                }),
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
        PairAction::CheckAllowlist { role, method } => {
            dispatch_rpc(
                runtime,
                url,
                "remote.pair.checkAllowlist",
                serde_json::json!({ "role": role, "method": method }),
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
        VmAction::Provision {
            recipe_id,
            workspace_id,
            root_digest,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "remote.vm.provision",
                serde_json::json!({
                    "recipeId": recipe_id,
                    "workspaceId": workspace_id,
                    "rootDigest": root_digest
                }),
                false,
            )
            .await
        }
        VmAction::Transition {
            instance_id,
            target_state,
            expected_root_digest,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "remote.vm.transition",
                serde_json::json!({
                    "instanceId": instance_id,
                    "targetState": target_state,
                    "expectedRootDigest": expected_root_digest
                }),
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
    /// Validate CDP proxy headers (Host, Origin, Authorization)
    ProxyCheck {
        #[arg(long)]
        host: String,
        #[arg(long)]
        origin: Option<String>,
        #[arg(long)]
        authorization: Option<String>,
        #[arg(long)]
        expected_token: String,
    },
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
        BrowserAction::ProxyCheck {
            host,
            origin,
            authorization,
            expected_token,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "browser.proxy.check",
                serde_json::json!({
                    "host": host,
                    "origin": origin,
                    "authorization": authorization,
                    "expectedToken": expected_token
                }),
                false,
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
pub enum PolicyAction {
    /// Show global and optional project Agent Policy Gate configuration
    Status {
        #[arg(long)]
        project_id: Option<String>,
    },
    /// Evaluate a file write or shell command against effective Agent Policy (non-blocking)
    Check {
        #[arg(long, default_value = "write")]
        op: String,
        #[arg(long)]
        path: Option<String>,
        #[arg(long)]
        command: Option<String>,
        #[arg(long)]
        project_id: Option<String>,
        #[arg(long)]
        session_id: Option<String>,
        #[arg(long)]
        agent_id: Option<String>,
    },
    /// Request explicit permission via the Harpia approval modal and wait for the user's decision
    Request {
        #[arg(long, default_value = "write")]
        op: String,
        #[arg(long)]
        path: Option<String>,
        #[arg(long)]
        command: Option<String>,
        #[arg(long)]
        reason: Option<String>,
        #[arg(long)]
        project_id: Option<String>,
        #[arg(long)]
        session_id: Option<String>,
        #[arg(long)]
        agent_id: Option<String>,
    },
    /// PreToolUse hook shim for any AI agent (reads hook JSON from stdin)
    Hook {
        #[arg(long, default_value = "claude")]
        agent: String,
        #[arg(long)]
        no_wait: bool,
    },
    /// Print ready-to-paste hook configuration snippet for an AI agent
    ExportHooks {
        #[arg(long, default_value = "claude")]
        agent: String,
    },
    /// Safely install Harpia's PreToolUse policy hook into an agent's config file
    InstallHooks {
        #[arg(long, default_value = "claude")]
        agent: String,
    },
    /// Run a command inside Harpia's OS sandbox with self-protection and Deny paths read-only
    SandboxRun {
        #[arg(long)]
        project_id: Option<String>,
        #[arg(required = true, trailing_var_arg = true, allow_hyphen_values = true)]
        command: Vec<String>,
    },
}

fn parse_policy_op(raw: &str) -> harpia_protocol::PolicyOperation {
    match raw.trim().to_ascii_lowercase().as_str() {
        "read" => harpia_protocol::PolicyOperation::Read,
        "create" => harpia_protocol::PolicyOperation::Create,
        "edit" => harpia_protocol::PolicyOperation::Edit,
        "delete" => harpia_protocol::PolicyOperation::Delete,
        "exec" | "shell" | "bash" => harpia_protocol::PolicyOperation::Exec,
        "tool" => harpia_protocol::PolicyOperation::Tool,
        _ => harpia_protocol::PolicyOperation::Write,
    }
}

fn parse_loopback_http_url(url: &str) -> Option<(String, String)> {
    let rest = url.strip_prefix("http://")?;
    let (host_port, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    let host_only = host_port
        .rsplit_once(':')
        .map(|(h, _)| h)
        .unwrap_or(host_port);
    if !matches!(host_only, "127.0.0.1" | "localhost" | "[::1]") {
        return None;
    }
    Some((host_port.to_owned(), path.to_owned()))
}

fn decode_chunked_http_body(raw: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(raw.len());
    let mut pos = 0usize;
    while pos < raw.len() {
        let Some(rel_end) = raw[pos..].windows(2).position(|w| w == b"\r\n") else {
            return Err("malformed chunked HTTP response".to_owned());
        };
        let size_line = std::str::from_utf8(&raw[pos..pos + rel_end])
            .map_err(|e| format!("invalid chunk size header: {e}"))?;
        let hex_part = size_line.split(';').next().unwrap_or("").trim();
        let chunk_len = usize::from_str_radix(hex_part, 16)
            .map_err(|e| format!("invalid chunk length '{hex_part}': {e}"))?;
        pos += rel_end + 2;
        if chunk_len == 0 {
            break;
        }
        if pos + chunk_len > raw.len() {
            return Err("truncated chunked HTTP response".to_owned());
        }
        out.extend_from_slice(&raw[pos..pos + chunk_len]);
        pos += chunk_len;
        if raw.get(pos..pos + 2) == Some(b"\r\n") {
            pos += 2;
        }
    }
    Ok(out)
}

/// Zero-overhead loopback HTTP/1.1 POST over raw `TcpStream` (skips `reqwest` + `rustls` CA load).
fn post_to_loopback_policy_broker_sync(
    broker_url: &str,
    token: &str,
    req: &harpia_protocol::PolicyEvalRequest,
) -> Result<Option<harpia_protocol::PolicyEvalDecision>, String> {
    use std::io::{Read as _, Write as _};
    use std::net::TcpStream;

    let Some((host_port, path)) = parse_loopback_http_url(broker_url) else {
        return Ok(None);
    };
    let body =
        serde_json::to_vec(req).map_err(|e| format!("failed to encode policy request: {e}"))?;
    let mut stream = TcpStream::connect(&host_port)
        .map_err(|e| format!("failed to reach Harpia policy broker ({broker_url}): {e}"))?;
    let _ = stream.set_nodelay(true);
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_read_timeout(Some(Duration::from_secs(210)));

    let header = format!(
        "POST {path} HTTP/1.1\r\nHost: {host_port}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream
        .write_all(header.as_bytes())
        .and_then(|()| stream.write_all(&body))
        .map_err(|e| format!("failed to write to Harpia policy broker ({broker_url}): {e}"))?;

    let mut resp_bytes = Vec::with_capacity(1024);
    stream
        .read_to_end(&mut resp_bytes)
        .map_err(|e| format!("failed to read Harpia policy broker response ({broker_url}): {e}"))?;

    let Some(hdr_end) = resp_bytes.windows(4).position(|w| w == b"\r\n\r\n") else {
        return Err(
            "invalid HTTP response from policy broker (missing header terminator)".to_owned(),
        );
    };
    let header_text = std::str::from_utf8(&resp_bytes[..hdr_end])
        .map_err(|e| format!("non-UTF8 policy broker HTTP headers: {e}"))?;
    let status_code = header_text
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| "invalid HTTP status line from policy broker".to_owned())?;

    let is_chunked = header_text.lines().any(|line| {
        line.to_ascii_lowercase().starts_with("transfer-encoding:")
            && line.to_ascii_lowercase().contains("chunked")
    });
    let raw_body = &resp_bytes[hdr_end + 4..];
    let decoded_body = if is_chunked {
        decode_chunked_http_body(raw_body)?
    } else {
        raw_body.to_vec()
    };

    if !(200..300).contains(&status_code) {
        let text = String::from_utf8_lossy(&decoded_body);
        return Err(format!("policy broker HTTP {status_code}: {text}"));
    }
    let decision = serde_json::from_slice::<harpia_protocol::PolicyEvalDecision>(&decoded_body)
        .map_err(|e| format!("invalid policy broker response: {e}"))?;
    Ok(Some(decision))
}

/// Ultra-fast synchronous entry point for `harpia policy hook` that bypasses Tokio threadpool
/// startup, tracing_subscriber init, full clap subcommand parsing, HarpiaRuntime DB init,
/// and reqwest/rustls CA certificate loading on the loopback hot path.
pub fn try_fast_policy_hook_main() -> Option<ExitCode> {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 3 || args[1] != "policy" || args[2] != "hook" {
        return None;
    }
    let mut agent = "claude".to_owned();
    let mut no_wait = false;
    let mut i = 3usize;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "-h" || arg == "--help" {
            return None;
        } else if arg == "--no-wait" {
            no_wait = true;
            i += 1;
        } else if arg == "--agent" {
            let val = args.get(i + 1)?;
            agent = val.clone();
            i += 2;
        } else {
            let val = arg.strip_prefix("--agent=")?;
            agent = val.to_owned();
            i += 1;
        }
    }

    let loopback_broker = match std::env::var("HARPIA_POLICY_URL") {
        Ok(raw_url) if !raw_url.trim().is_empty() => {
            let clean = raw_url.trim().to_owned();
            // Non-loopback/HTTPS URL: defer to full async reqwest path BEFORE consuming stdin.
            parse_loopback_http_url(&clean)?;
            Some(clean)
        }
        _ => None,
    };

    use std::io::Read as _;
    let mut raw = String::new();
    if std::io::stdin().read_to_string(&mut raw).is_err() {
        return Some(emit_hook_deny(
            &agent,
            "[harpia-policy:hook-io] Failed to read hook payload from stdin (fail-closed).",
        ));
    }
    if raw.trim().is_empty() {
        return Some(ExitCode::SUCCESS);
    }
    let stdin_val = match serde_json::from_str::<serde_json::Value>(&raw) {
        Ok(v) => v,
        Err(err) => {
            return Some(emit_hook_deny(
                &agent,
                &format!(
                    "[harpia-policy:invalid-hook-payload] Refusing unparseable hook JSON (fail-closed): {err}"
                ),
            ));
        }
    };
    let req = translate_hook_stdin_to_request(&agent, &stdin_val, !no_wait);

    let decision = if let Some(clean_url) = loopback_broker {
        let token = std::env::var("HARPIA_POLICY_TOKEN").unwrap_or_default();
        match post_to_loopback_policy_broker_sync(&clean_url, &token, &req) {
            Ok(Some(d)) => d,
            Ok(None) => {
                return Some(emit_hook_deny(
                    &agent,
                    "[harpia-policy:broker-error] Loopback broker URL became invalid (fail-closed).",
                ));
            }
            Err(err) => {
                return Some(emit_hook_deny(
                    &agent,
                    &format!(
                        "[harpia-policy:broker-error] Harpia policy broker rejected or could not process this request (fail-closed): {err}"
                    ),
                ));
            }
        }
    } else {
        // Standalone hook (no broker running): zero-write read-only evaluation without
        // booting Tokio, tracing_subscriber, StatsCollector, or SQLite WAL write locks.
        let instance_dir =
            harpia_core::resolve_instance_dir(harpia_protocol::AppChannel::from_env());
        match harpia_core::policy_gate::evaluate_standalone_readonly(&instance_dir, &req) {
            Ok(d) => d,
            Err(err) => {
                return Some(emit_hook_deny(
                    &agent,
                    &format!(
                        "[harpia-policy:eval-error] Local policy evaluation failed (fail-closed): {err}"
                    ),
                ));
            }
        }
    };

    if decision.allowed {
        return Some(ExitCode::SUCCESS);
    }
    let rule_tag = decision.rule_id.as_deref().unwrap_or("policy");
    let mut full_reason = format!("[harpia-policy:{rule_tag}] {}", decision.message);
    if let Some(ref rem) = decision.remediation {
        full_reason.push(' ');
        full_reason.push_str(rem);
    }
    Some(emit_hook_deny(&agent, &full_reason))
}

async fn post_to_policy_broker(
    req: &harpia_protocol::PolicyEvalRequest,
) -> Result<Option<harpia_protocol::PolicyEvalDecision>, String> {
    let Ok(broker_url) = std::env::var("HARPIA_POLICY_URL") else {
        return Ok(None);
    };
    let broker_url = broker_url.trim().to_owned();
    if broker_url.is_empty() {
        return Ok(None);
    }
    let token = std::env::var("HARPIA_POLICY_TOKEN").unwrap_or_default();
    if let Some(d) = post_to_loopback_policy_broker_sync(&broker_url, &token, req)? {
        return Ok(Some(d));
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(210))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .post(&broker_url)
        .header("Authorization", format!("Bearer {token}"))
        .json(req)
        .send()
        .await
        .map_err(|e| format!("failed to reach Harpia policy broker ({broker_url}): {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("policy broker HTTP {status}: {text}"));
    }
    let decision = resp
        .json::<harpia_protocol::PolicyEvalDecision>()
        .await
        .map_err(|e| format!("invalid policy broker response: {e}"))?;
    Ok(Some(decision))
}

fn emit_hook_deny(agent: &str, full_reason: &str) -> ExitCode {
    if agent.eq_ignore_ascii_case("claude") || agent.eq_ignore_ascii_case("gemini") {
        let payload = serde_json::json!({
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": full_reason
            }
        });
        println!("{payload}");
        ExitCode::SUCCESS
    } else {
        eprintln!("{full_reason}");
        ExitCode::FAILURE
    }
}

fn extract_tool_content(ti: &serde_json::Map<String, serde_json::Value>) -> Option<String> {
    if let Some(direct) = ti
        .get("content")
        .or_else(|| ti.get("Content"))
        .or_else(|| ti.get("new_string"))
        .or_else(|| ti.get("Replacement"))
        .or_else(|| ti.get("new_source"))
        .and_then(|v| v.as_str())
    {
        return Some(direct.to_owned());
    }
    let edits = ti
        .get("edits")
        .or_else(|| ti.get("Edits"))
        .and_then(|v| v.as_array())?;
    let mut combined = Vec::new();
    for item in edits {
        if let Some(rep) = item
            .get("new_string")
            .or_else(|| item.get("Replacement"))
            .or_else(|| item.get("replacement"))
            .or_else(|| item.get("content"))
            .and_then(|v| v.as_str())
        {
            combined.push(rep);
        }
    }
    (!combined.is_empty()).then(|| combined.join("\n"))
}

fn translate_hook_stdin_to_request(
    agent: &str,
    stdin_json: &serde_json::Value,
    wait_for_approval: bool,
) -> harpia_protocol::PolicyEvalRequest {
    let tool_name = stdin_json
        .get("tool_name")
        .or_else(|| stdin_json.get("tool"))
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_owned();
    let tool_input = stdin_json
        .get("tool_input")
        .or_else(|| stdin_json.get("input"))
        .and_then(|v| v.as_object());

    let lower_tool = tool_name.to_ascii_lowercase();
    let is_shell = matches!(
        lower_tool.as_str(),
        "bash" | "powershell" | "run_command" | "shell" | "execute_command" | "exec"
    );
    let is_delete = matches!(
        lower_tool.as_str(),
        "delete_file" | "remove_file" | "mcp__filesystem__delete_file"
    );
    let is_edit_only = matches!(
        lower_tool.as_str(),
        "edit"
            | "multiedit"
            | "notebookedit"
            | "edit_file"
            | "mcp__filesystem__edit_file"
            | "mcp__serena__replace_content"
            | "mcp__serena__replace_symbol_body"
            | "mcp__serena__insert_after_symbol"
            | "mcp__serena__insert_before_symbol"
    );
    let is_create_or_write = matches!(
        lower_tool.as_str(),
        "write"
            | "write_file"
            | "create_file"
            | "mcp__filesystem__write_file"
            | "mcp__filesystem__move_file"
            | "move_file"
            | "rename_file"
    );

    let path = tool_input.and_then(|ti| {
        ti.get("destination")
            .or_else(|| ti.get("new_path"))
            .or_else(|| ti.get("to"))
            .or_else(|| ti.get("file_path"))
            .or_else(|| ti.get("path"))
            .or_else(|| ti.get("Path"))
            .or_else(|| ti.get("relative_path"))
            .and_then(|v| v.as_str())
            .map(ToOwned::to_owned)
    });
    let shell_command = tool_input.and_then(|ti| {
        ti.get("command")
            .or_else(|| ti.get("CommandLine"))
            .or_else(|| ti.get("cmd"))
            .and_then(|v| v.as_str())
            .map(ToOwned::to_owned)
    });
    let content = tool_input.and_then(extract_tool_content);
    let cwd = stdin_json
        .get("cwd")
        .and_then(|v| v.as_str())
        .map(ToOwned::to_owned)
        .or_else(|| {
            std::env::current_dir()
                .ok()
                .map(|p| p.display().to_string())
        });

    let op = if is_shell {
        harpia_protocol::PolicyOperation::Exec
    } else if is_delete {
        harpia_protocol::PolicyOperation::Delete
    } else if is_edit_only {
        harpia_protocol::PolicyOperation::Edit
    } else if is_create_or_write {
        let target_exists = path.as_deref().is_some_and(|p| {
            let pb = std::path::Path::new(p);
            if pb.is_absolute() {
                pb.exists()
            } else if let Some(ref c) = cwd {
                std::path::Path::new(c).join(pb).exists()
            } else {
                pb.exists()
            }
        });
        if target_exists {
            harpia_protocol::PolicyOperation::Edit
        } else {
            harpia_protocol::PolicyOperation::Create
        }
    } else if lower_tool.contains("read") || lower_tool == "cat" {
        harpia_protocol::PolicyOperation::Read
    } else {
        harpia_protocol::PolicyOperation::Tool
    };

    harpia_protocol::PolicyEvalRequest {
        project_id: std::env::var("HARPIA_POLICY_PROJECT_ID").ok(),
        workspace_id: std::env::var("HARPIA_POLICY_WORKSPACE_ID").ok(),
        session_id: std::env::var("HARPIA_POLICY_SESSION_ID").ok(),
        agent_id: std::env::var("HARPIA_POLICY_AGENT_ID")
            .ok()
            .or_else(|| Some(agent.to_owned())),
        tool_name,
        op,
        path,
        shell_command,
        content,
        cwd,
        wait_for_approval,
        reason: None,
    }
}

pub async fn handle_policy(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: PolicyAction,
) -> ExitCode {
    match action {
        PolicyAction::Status { project_id } => {
            if let Some(pid) = project_id {
                dispatch_rpc(
                    runtime,
                    url,
                    "policy.project.get",
                    serde_json::json!({ "projectId": pid }),
                    false,
                )
                .await
            } else {
                dispatch_rpc(
                    runtime,
                    url,
                    "policy.global.get",
                    serde_json::Value::Null,
                    false,
                )
                .await
            }
        }
        PolicyAction::ExportHooks { agent } => {
            dispatch_rpc(
                runtime,
                url,
                "policy.hook.snippet",
                serde_json::json!({ "agentId": agent }),
                false,
            )
            .await
        }
        PolicyAction::InstallHooks { agent } => {
            dispatch_rpc(
                runtime,
                url,
                "policy.hook.install",
                serde_json::json!({ "agentId": agent }),
                false,
            )
            .await
        }
        PolicyAction::SandboxRun {
            project_id,
            command,
        } => {
            let Some((program, args)) = command.split_first() else {
                eprintln!("sandbox-run requires a command after --");
                return ExitCode::FAILURE;
            };
            let cwd = std::env::current_dir().ok();
            let pid = project_id.or_else(|| std::env::var("HARPIA_POLICY_PROJECT_ID").ok());
            let (final_prog, final_args) = runtime.wrap_command_for_policy_sandbox(
                pid.as_deref(),
                cwd.as_deref(),
                false,
                program,
                args,
            );
            match std::process::Command::new(&final_prog)
                .args(&final_args)
                .status()
            {
                Ok(status) => status
                    .code()
                    .and_then(|c| u8::try_from(c).ok())
                    .map(ExitCode::from)
                    .unwrap_or(ExitCode::FAILURE),
                Err(err) => {
                    eprintln!("sandbox-run failed to spawn '{final_prog}': {err}");
                    ExitCode::FAILURE
                }
            }
        }
        PolicyAction::Check {
            op,
            path,
            command,
            project_id,
            session_id,
            agent_id,
        } => {
            let req = harpia_protocol::PolicyEvalRequest {
                project_id: project_id.or_else(|| std::env::var("HARPIA_POLICY_PROJECT_ID").ok()),
                workspace_id: std::env::var("HARPIA_POLICY_WORKSPACE_ID").ok(),
                session_id: session_id.or_else(|| std::env::var("HARPIA_POLICY_SESSION_ID").ok()),
                agent_id: agent_id
                    .or_else(|| std::env::var("HARPIA_POLICY_AGENT_ID").ok())
                    .or_else(|| Some("cli".to_owned())),
                tool_name: "harpia_policy_check".to_owned(),
                op: parse_policy_op(&op),
                path,
                shell_command: command,
                content: None,
                cwd: std::env::current_dir()
                    .ok()
                    .map(|p| p.display().to_string()),
                wait_for_approval: false,
                reason: None,
            };
            let decision = match post_to_policy_broker(&req).await {
                Ok(Some(d)) => Ok(d),
                Ok(None) => runtime.evaluate_agent_policy(&req),
                Err(e) => Err(e),
            };
            match decision {
                Ok(d) => {
                    let _ = crate::print_json(&d);
                    if d.allowed {
                        ExitCode::SUCCESS
                    } else {
                        ExitCode::FAILURE
                    }
                }
                Err(err) => {
                    eprintln!("policy check failed: {err}");
                    ExitCode::FAILURE
                }
            }
        }
        PolicyAction::Request {
            op,
            path,
            command,
            reason,
            project_id,
            session_id,
            agent_id,
        } => {
            let req = harpia_protocol::PolicyEvalRequest {
                project_id: project_id.or_else(|| std::env::var("HARPIA_POLICY_PROJECT_ID").ok()),
                workspace_id: std::env::var("HARPIA_POLICY_WORKSPACE_ID").ok(),
                session_id: session_id.or_else(|| std::env::var("HARPIA_POLICY_SESSION_ID").ok()),
                agent_id: agent_id
                    .or_else(|| std::env::var("HARPIA_POLICY_AGENT_ID").ok())
                    .or_else(|| Some("cli".to_owned())),
                tool_name: "harpia_policy_request".to_owned(),
                op: parse_policy_op(&op),
                path,
                shell_command: command,
                content: None,
                cwd: std::env::current_dir()
                    .ok()
                    .map(|p| p.display().to_string()),
                wait_for_approval: true,
                reason,
            };
            let decision = match post_to_policy_broker(&req).await {
                Ok(Some(d)) => Ok(d),
                Ok(None) => {
                    if let Some(u) = url {
                        let params = serde_json::to_value(&req).unwrap_or(serde_json::Value::Null);
                        call_rpc_raw_with_timeout(
                            runtime,
                            Some(u),
                            "policy.request",
                            params,
                            false,
                            Duration::from_secs(210),
                        )
                        .await
                        .and_then(|v| serde_json::from_value(v).map_err(|e| e.to_string()))
                    } else {
                        runtime.evaluate_agent_policy(&req)
                    }
                }
                Err(e) => Err(e),
            };
            match decision {
                Ok(d) => {
                    let _ = crate::print_json(&d);
                    if d.allowed {
                        ExitCode::SUCCESS
                    } else {
                        ExitCode::FAILURE
                    }
                }
                Err(err) => {
                    eprintln!("policy request failed: {err}");
                    ExitCode::FAILURE
                }
            }
        }
        PolicyAction::Hook { agent, no_wait } => {
            use std::io::Read as _;
            let mut raw = String::new();
            if std::io::stdin().read_to_string(&mut raw).is_err() {
                return emit_hook_deny(
                    &agent,
                    "[harpia-policy:hook-io] Failed to read hook payload from stdin (fail-closed).",
                );
            }
            if raw.trim().is_empty() {
                return ExitCode::SUCCESS;
            }
            let stdin_val = match serde_json::from_str::<serde_json::Value>(&raw) {
                Ok(v) => v,
                Err(err) => {
                    return emit_hook_deny(
                        &agent,
                        &format!(
                            "[harpia-policy:invalid-hook-payload] Refusing unparseable hook JSON (fail-closed): {err}"
                        ),
                    );
                }
            };
            let req = translate_hook_stdin_to_request(&agent, &stdin_val, !no_wait);
            let decision = match post_to_policy_broker(&req).await {
                Ok(Some(d)) => d,
                Ok(None) => match runtime.evaluate_agent_policy(&req) {
                    Ok(d) => d,
                    Err(err) => {
                        return emit_hook_deny(
                            &agent,
                            &format!(
                                "[harpia-policy:eval-error] Local policy evaluation failed (fail-closed): {err}"
                            ),
                        );
                    }
                },
                Err(err) => {
                    return emit_hook_deny(
                        &agent,
                        &format!(
                            "[harpia-policy:broker-error] Harpia policy broker rejected or could not process this request (fail-closed): {err}"
                        ),
                    );
                }
            };
            if decision.allowed {
                return ExitCode::SUCCESS;
            }
            let rule_tag = decision.rule_id.as_deref().unwrap_or("policy");
            let mut full_reason = format!("[harpia-policy:{rule_tag}] {}", decision.message);
            if let Some(ref rem) = decision.remediation {
                full_reason.push(' ');
                full_reason.push_str(rem);
            }
            emit_hook_deny(&agent, &full_reason)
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
    /// Print the AI-ready design feedback bundle (decision + spatial area notes) for a topic
    Feedback {
        topic_id: String,
        #[arg(long)]
        message_id: Option<String>,
        #[arg(long)]
        open_only: bool,
        #[arg(long)]
        markdown: bool,
    },
    /// List spatial region/pin annotations on a topic or artifact
    Annotations {
        topic_id: String,
        #[arg(long)]
        message_id: Option<String>,
        #[arg(long)]
        attachment_id: Option<String>,
    },
    /// Mark a spatial annotation as resolved (or reopen it)
    ResolveAnnotation {
        annotation_id: String,
        #[arg(long)]
        reopen: bool,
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
        CollabAction::Feedback {
            topic_id,
            message_id,
            open_only,
            markdown,
        } => {
            match call_rpc_raw(
                runtime,
                url,
                "collab.feedback.bundle",
                serde_json::json!({
                    "topicId": topic_id,
                    "messageId": message_id,
                    "includeResolved": !open_only
                }),
                false,
            )
            .await
            {
                Ok(val) => {
                    if markdown && let Some(md) = val.get("markdownBrief").and_then(|v| v.as_str())
                    {
                        println!("{md}");
                        ExitCode::SUCCESS
                    } else {
                        print_json(&val)
                    }
                }
                Err(err) => {
                    eprintln!("{err}");
                    ExitCode::FAILURE
                }
            }
        }
        CollabAction::Annotations {
            topic_id,
            message_id,
            attachment_id,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "collab.annotation.list",
                serde_json::json!({
                    "topicId": topic_id,
                    "messageId": message_id,
                    "attachmentId": attachment_id
                }),
                false,
            )
            .await
        }
        CollabAction::ResolveAnnotation {
            annotation_id,
            reopen,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "collab.annotation.update",
                serde_json::json!({
                    "id": annotation_id,
                    "comment": serde_json::Value::Null,
                    "status": if reopen { "open" } else { "resolved" },
                    "resolvedByName": "CLI"
                }),
                false,
            )
            .await
        }
    }
}

#[derive(Debug, Subcommand)]
pub enum UiAction {
    /// Read the live UI snapshot of the connected Harpia window
    State,
    /// Switch active top-level view (workspace, dashboard, diagnostics)
    View {
        view: String,
        #[arg(long)]
        wait_ack: bool,
    },
    /// Switch active workbench tab (chat, terminal, editor, overview)
    Tab {
        tab: String,
        #[arg(long)]
        wait_ack: bool,
    },
    /// Select a workspace in the live UI
    Workspace {
        workspace_id: String,
        #[arg(long)]
        wait_ack: bool,
    },
    /// Open or close the Settings modal (optionally targeting a specific tab)
    Settings {
        #[arg(long)]
        tab: Option<String>,
        #[arg(long)]
        close: bool,
        #[arg(long)]
        wait_ack: bool,
    },
    /// Toggle or resize the left sidebar
    Sidebar {
        #[arg(long)]
        open: Option<bool>,
        #[arg(long)]
        width: Option<u32>,
        #[arg(long)]
        wait_ack: bool,
    },
    /// Show or hide the left app rail
    AppRail {
        #[arg(long, action = clap::ArgAction::Set)]
        visible: bool,
        #[arg(long)]
        wait_ack: bool,
    },
    /// Open or close the command palette
    Palette {
        #[arg(long)]
        mode: Option<String>,
        #[arg(long)]
        close: bool,
        #[arg(long)]
        wait_ack: bool,
    },
    /// Navigate back in workspace/UI history
    Back {
        #[arg(long)]
        wait_ack: bool,
    },
    /// Navigate forward in workspace/UI history
    Forward {
        #[arg(long)]
        wait_ack: bool,
    },
    /// Change active UI locale (e.g. en, pt-BR, es)
    Locale {
        locale: String,
        #[arg(long)]
        wait_ack: bool,
    },
    /// Read a persisted UI state key from local storage
    PersistedGet { key: String },
    /// Save a persisted UI state key (JSON value)
    PersistedSave {
        key: String,
        value_json: String,
        #[arg(long)]
        expected_revision: Option<u64>,
    },
    /// Show a non-intrusive notification in the live Harpia UI
    Notify {
        title: String,
        message: String,
        #[arg(long)]
        level: Option<String>,
    },
}

#[derive(Debug, Subcommand)]
pub enum TelemetryAction {
    /// Query local telemetry logs and spans
    Query {
        #[arg(long)]
        source: Option<String>,
        #[arg(long)]
        level: Option<String>,
        #[arg(long)]
        domain: Option<String>,
        #[arg(long)]
        search: Option<String>,
        #[arg(long, default_value_t = 50)]
        limit: usize,
        #[arg(long)]
        since_id: Option<u64>,
    },
    /// Read current local telemetry buffer snapshot and counters
    Snapshot,
    /// Clear the local telemetry buffer (requires human approval for agents)
    Clear,
    /// Export local telemetry logs (requires human approval for agents)
    Export,
}

#[derive(Debug, Subcommand)]
pub enum DiagnosticsAction {
    /// Run environment doctor health checks
    Doctor,
    /// Export a full redacted diagnostic bundle (requires human approval for agents)
    Bundle,
    /// List recent diagnostic trace spans
    Spans,
    /// Inspect OS bridge status (tray, notifications, IPC, keychain)
    Bridges,
    /// Read current runtime memory footprint
    Footprint,
    /// Evaluate updater rollout policy readiness
    Updater {
        candidate_version: String,
        #[arg(long, default_value_t = 24)]
        published_age_hours: u64,
        #[arg(long, default_value_t = 24)]
        rollout_delay_hours: u64,
        #[arg(long)]
        is_remote_server: bool,
        #[arg(long)]
        allow_remote_auto_update: bool,
    },
}

#[derive(Debug, Subcommand)]
pub enum SettingsAction {
    /// Read non-secret Harpia settings
    Get { keys: Vec<String> },
    /// Update a Harpia setting (sensitive keys trigger the 2FA Approval Modal)
    Set {
        key: String,
        /// JSON value (e.g. '"dark"', 'true', '15')
        value_json: String,
        #[arg(long)]
        grant: Option<String>,
    },
}

#[derive(Debug, Subcommand)]
pub enum ControlAction {
    /// List fail-closed Agent Control policy tiers for all RPC methods
    Policy {
        #[arg(long)]
        prefix: Option<String>,
    },
    /// View live CLI & MCP usage audit logs
    Logs {
        #[arg(long, default_value_t = 50)]
        limit: u32,
    },
    /// List pending or recent human approval requests (challenge codes redacted)
    Approvals {
        #[arg(long)]
        pending_only: bool,
    },
    /// Wait for the human user to approve or deny a pending approval request
    Wait {
        request_id: String,
        #[arg(long, default_value_t = 60_000)]
        timeout_ms: u64,
    },
    /// Ask the human user to type a secret directly into Harpia's protected 2FA modal
    RequestSecret {
        name: String,
        #[arg(long)]
        reason: String,
        #[arg(long, default_value = "global")]
        scope: String,
        #[arg(long)]
        project_id: Option<String>,
        #[arg(long)]
        folder_path: Option<String>,
        #[arg(long)]
        stage: Option<String>,
    },
    /// Invoke any Harpia RPC method governed by the Agent Control Policy Engine
    Call {
        method: String,
        #[arg(long, default_value = "{}")]
        params: String,
        #[arg(long)]
        grant: Option<String>,
        #[arg(long)]
        wait: bool,
        #[arg(long, default_value_t = 60_000)]
        timeout_ms: u64,
    },
}

fn print_agent_rpc_response(resp: &RpcResponse) -> ExitCode {
    if resp.ok {
        print_json(resp.result.as_ref().unwrap_or(&serde_json::Value::Null))
    } else {
        let _ = print_json(&serde_json::json!({
            "ok": false,
            "error": resp.error,
        }));
        ExitCode::FAILURE
    }
}

pub async fn handle_ui(runtime: &HarpiaRuntime, url: Option<&str>, action: UiAction) -> ExitCode {
    match action {
        UiAction::State => {
            let resp = crate::mcp_server::dispatch_agent_rpc(
                runtime,
                url,
                "agent-cli",
                None,
                "ui.state.get",
                serde_json::Value::Null,
                None,
                Duration::from_secs(15),
            )
            .await;
            print_agent_rpc_response(&resp)
        }
        UiAction::View { view, wait_ack } => {
            let resp = crate::mcp_server::dispatch_agent_rpc(
                runtime,
                url,
                "agent-cli",
                None,
                "ui.dispatch",
                serde_json::json!({
                    "action": { "kind": "setActiveView", "view": view },
                    "waitForAck": wait_ack,
                    "timeoutMs": 5000
                }),
                None,
                Duration::from_secs(15),
            )
            .await;
            print_agent_rpc_response(&resp)
        }
        UiAction::Tab { tab, wait_ack } => {
            let resp = crate::mcp_server::dispatch_agent_rpc(
                runtime,
                url,
                "agent-cli",
                None,
                "ui.dispatch",
                serde_json::json!({
                    "action": { "kind": "setWorkbenchTab", "tab": tab },
                    "waitForAck": wait_ack,
                    "timeoutMs": 5000
                }),
                None,
                Duration::from_secs(15),
            )
            .await;
            print_agent_rpc_response(&resp)
        }
        UiAction::Workspace {
            workspace_id,
            wait_ack,
        } => {
            let resp = crate::mcp_server::dispatch_agent_rpc(
                runtime,
                url,
                "agent-cli",
                None,
                "ui.dispatch",
                serde_json::json!({
                    "action": { "kind": "selectWorkspace", "workspaceId": workspace_id },
                    "waitForAck": wait_ack,
                    "timeoutMs": 5000
                }),
                None,
                Duration::from_secs(15),
            )
            .await;
            print_agent_rpc_response(&resp)
        }
        UiAction::Settings {
            tab,
            close,
            wait_ack,
        } => {
            let cmd = if close {
                serde_json::json!({ "kind": "closeSettings" })
            } else {
                serde_json::json!({ "kind": "openSettings", "tab": tab })
            };
            let resp = crate::mcp_server::dispatch_agent_rpc(
                runtime,
                url,
                "agent-cli",
                None,
                "ui.dispatch",
                serde_json::json!({
                    "action": cmd,
                    "waitForAck": wait_ack,
                    "timeoutMs": 5000
                }),
                None,
                Duration::from_secs(15),
            )
            .await;
            print_agent_rpc_response(&resp)
        }
        UiAction::Sidebar {
            open,
            width,
            wait_ack,
        } => {
            let resp = crate::mcp_server::dispatch_agent_rpc(
                runtime,
                url,
                "agent-cli",
                global_agent_name(),
                "ui.dispatch",
                serde_json::json!({
                    "action": { "kind": "setSidebar", "open": open, "width": width },
                    "waitForAck": wait_ack,
                    "timeoutMs": 5000
                }),
                None,
                Duration::from_secs(15),
            )
            .await;
            print_agent_rpc_response(&resp)
        }
        UiAction::AppRail { visible, wait_ack } => {
            let resp = crate::mcp_server::dispatch_agent_rpc(
                runtime,
                url,
                "agent-cli",
                global_agent_name(),
                "ui.dispatch",
                serde_json::json!({
                    "action": { "kind": "setAppRail", "visible": visible },
                    "waitForAck": wait_ack,
                    "timeoutMs": 5000
                }),
                None,
                Duration::from_secs(15),
            )
            .await;
            print_agent_rpc_response(&resp)
        }
        UiAction::Palette {
            mode,
            close,
            wait_ack,
        } => {
            let cmd = if close {
                serde_json::json!({ "kind": "closeCommandPalette" })
            } else {
                serde_json::json!({ "kind": "openCommandPalette", "mode": mode })
            };
            let resp = crate::mcp_server::dispatch_agent_rpc(
                runtime,
                url,
                "agent-cli",
                global_agent_name(),
                "ui.dispatch",
                serde_json::json!({
                    "action": cmd,
                    "waitForAck": wait_ack,
                    "timeoutMs": 5000
                }),
                None,
                Duration::from_secs(15),
            )
            .await;
            print_agent_rpc_response(&resp)
        }
        UiAction::Back { wait_ack } => {
            let resp = crate::mcp_server::dispatch_agent_rpc(
                runtime,
                url,
                "agent-cli",
                global_agent_name(),
                "ui.dispatch",
                serde_json::json!({
                    "action": { "kind": "navigateBack" },
                    "waitForAck": wait_ack,
                    "timeoutMs": 5000
                }),
                None,
                Duration::from_secs(15),
            )
            .await;
            print_agent_rpc_response(&resp)
        }
        UiAction::Forward { wait_ack } => {
            let resp = crate::mcp_server::dispatch_agent_rpc(
                runtime,
                url,
                "agent-cli",
                global_agent_name(),
                "ui.dispatch",
                serde_json::json!({
                    "action": { "kind": "navigateForward" },
                    "waitForAck": wait_ack,
                    "timeoutMs": 5000
                }),
                None,
                Duration::from_secs(15),
            )
            .await;
            print_agent_rpc_response(&resp)
        }
        UiAction::Locale { locale, wait_ack } => {
            let resp = crate::mcp_server::dispatch_agent_rpc(
                runtime,
                url,
                "agent-cli",
                global_agent_name(),
                "ui.dispatch",
                serde_json::json!({
                    "action": { "kind": "setLocale", "locale": locale },
                    "waitForAck": wait_ack,
                    "timeoutMs": 5000
                }),
                None,
                Duration::from_secs(15),
            )
            .await;
            print_agent_rpc_response(&resp)
        }
        UiAction::PersistedGet { key } => {
            let resp = crate::mcp_server::dispatch_agent_rpc(
                runtime,
                url,
                "agent-cli",
                global_agent_name(),
                "uiState.get",
                serde_json::json!({ "key": key }),
                None,
                Duration::from_secs(15),
            )
            .await;
            print_agent_rpc_response(&resp)
        }
        UiAction::PersistedSave {
            key,
            value_json,
            expected_revision,
        } => {
            let parsed: serde_json::Value = match serde_json::from_str(&value_json) {
                Ok(v) => v,
                Err(_) => serde_json::Value::String(value_json),
            };
            let resp = crate::mcp_server::dispatch_agent_rpc(
                runtime,
                url,
                "agent-cli",
                global_agent_name(),
                "uiState.save",
                serde_json::json!({
                    "key": key,
                    "value": parsed,
                    "expectedRevision": expected_revision
                }),
                None,
                Duration::from_secs(15),
            )
            .await;
            print_agent_rpc_response(&resp)
        }
        UiAction::Notify {
            title,
            message,
            level,
        } => {
            let resp = crate::mcp_server::dispatch_agent_rpc(
                runtime,
                url,
                "agent-cli",
                global_agent_name(),
                "ui.dispatch",
                serde_json::json!({
                    "action": { "kind": "notify", "title": title, "message": message, "level": level },
                    "waitForAck": false
                }),
                None,
                Duration::from_secs(15),
            )
            .await;
            print_agent_rpc_response(&resp)
        }
    }
}

pub async fn handle_telemetry(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: TelemetryAction,
) -> ExitCode {
    match action {
        TelemetryAction::Query {
            source,
            level,
            domain,
            search,
            limit,
            since_id,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "telemetry.query",
                serde_json::json!({
                    "source": source,
                    "level": level,
                    "domain": domain,
                    "search": search,
                    "limit": limit,
                    "sinceId": since_id
                }),
                false,
            )
            .await
        }
        TelemetryAction::Snapshot => {
            dispatch_rpc(
                runtime,
                url,
                "telemetry.snapshot",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        TelemetryAction::Clear => {
            dispatch_rpc(
                runtime,
                url,
                "telemetry.clear",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        TelemetryAction::Export => {
            dispatch_rpc(
                runtime,
                url,
                "telemetry.export",
                serde_json::Value::Null,
                false,
            )
            .await
        }
    }
}

pub async fn handle_diagnostics(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: DiagnosticsAction,
) -> ExitCode {
    match action {
        DiagnosticsAction::Doctor => {
            dispatch_rpc(
                runtime,
                url,
                "diagnostics.doctor",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        DiagnosticsAction::Bundle => {
            dispatch_rpc(
                runtime,
                url,
                "diagnostics.bundle.export",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        DiagnosticsAction::Spans => {
            dispatch_rpc(
                runtime,
                url,
                "diagnostics.spans.list",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        DiagnosticsAction::Bridges => {
            dispatch_rpc(
                runtime,
                url,
                "os.bridges.status",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        DiagnosticsAction::Footprint => {
            dispatch_rpc(runtime, url, "os.footprint", serde_json::Value::Null, false).await
        }
        DiagnosticsAction::Updater {
            candidate_version,
            published_age_hours,
            rollout_delay_hours,
            is_remote_server,
            allow_remote_auto_update,
        } => {
            dispatch_rpc(
                runtime,
                url,
                "updater.policy.evaluate",
                serde_json::json!({
                    "candidateVersion": candidate_version,
                    "publishedAgeHours": published_age_hours,
                    "rolloutDelayHours": rollout_delay_hours,
                    "isRemoteServer": is_remote_server,
                    "allowRemoteAutoUpdate": allow_remote_auto_update
                }),
                false,
            )
            .await
        }
    }
}

pub async fn handle_settings(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: SettingsAction,
) -> ExitCode {
    match action {
        SettingsAction::Get { keys } => {
            let params = if keys.is_empty() {
                serde_json::json!({ "keys": null })
            } else {
                serde_json::json!({ "keys": keys })
            };
            let resp = crate::mcp_server::dispatch_agent_rpc(
                runtime,
                url,
                "agent-cli",
                None,
                "settings.get",
                params,
                None,
                Duration::from_secs(15),
            )
            .await;
            print_agent_rpc_response(&resp)
        }
        SettingsAction::Set {
            key,
            value_json,
            grant,
        } => {
            let parsed: serde_json::Value = match serde_json::from_str(&value_json) {
                Ok(v) => v,
                Err(_) => serde_json::Value::String(value_json),
            };
            let resp = crate::mcp_server::dispatch_agent_rpc(
                runtime,
                url,
                "agent-cli",
                global_agent_name(),
                "settings.set",
                serde_json::json!({ "key": key, "value": parsed }),
                grant.or_else(global_approval_grant),
                Duration::from_secs(15),
            )
            .await;
            print_agent_rpc_response(&resp)
        }
    }
}

pub async fn handle_control(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: ControlAction,
) -> ExitCode {
    match action {
        ControlAction::Policy { prefix } => {
            let resp = crate::mcp_server::dispatch_agent_rpc(
                runtime,
                url,
                "agent-cli",
                None,
                "control.policy.list",
                serde_json::Value::Null,
                None,
                Duration::from_secs(15),
            )
            .await;
            if resp.ok
                && let Some(pfx) = prefix
                && let Some(arr) = resp.result.as_ref().and_then(|v| v.as_array())
            {
                let filtered: Vec<_> = arr
                    .iter()
                    .filter(|item| {
                        item.get("method")
                            .and_then(|m| m.as_str())
                            .is_some_and(|m| m.starts_with(&pfx))
                    })
                    .cloned()
                    .collect();
                return print_json(&serde_json::Value::Array(filtered));
            }
            print_agent_rpc_response(&resp)
        }
        ControlAction::Logs { limit } => {
            let resp = crate::mcp_server::dispatch_agent_rpc(
                runtime,
                url,
                "agent-cli",
                None,
                "control.audit.list",
                serde_json::json!({ "limit": limit }),
                None,
                Duration::from_secs(15),
            )
            .await;
            print_agent_rpc_response(&resp)
        }
        ControlAction::Approvals { pending_only } => {
            let resp = crate::mcp_server::dispatch_agent_rpc(
                runtime,
                url,
                "agent-cli",
                None,
                "control.approval.list",
                serde_json::json!({ "pendingOnly": pending_only }),
                None,
                Duration::from_secs(15),
            )
            .await;
            print_agent_rpc_response(&resp)
        }
        ControlAction::Wait {
            request_id,
            timeout_ms,
        } => {
            let resp = crate::mcp_server::dispatch_agent_rpc(
                runtime,
                url,
                "agent-cli",
                None,
                "control.approval.wait",
                serde_json::json!({ "requestId": request_id, "timeoutMs": timeout_ms }),
                None,
                Duration::from_millis(timeout_ms.min(120_000) + 5_000),
            )
            .await;
            print_agent_rpc_response(&resp)
        }
        ControlAction::RequestSecret {
            name,
            reason,
            scope,
            project_id,
            folder_path,
            stage,
        } => {
            let resp = crate::mcp_server::dispatch_agent_rpc(
                runtime,
                url,
                "agent-cli",
                None,
                "vault.secret.requestFromUser",
                serde_json::json!({
                    "name": name,
                    "reason": reason,
                    "scope": scope,
                    "projectId": project_id,
                    "folderPath": folder_path,
                    "stage": stage
                }),
                None,
                Duration::from_secs(15),
            )
            .await;
            print_agent_rpc_response(&resp)
        }
        ControlAction::Call {
            method,
            params,
            grant,
            wait,
            timeout_ms,
        } => {
            let parsed_params: serde_json::Value = match serde_json::from_str(&params) {
                Ok(v) => v,
                Err(err) => {
                    eprintln!("invalid --params JSON: {err}");
                    return ExitCode::FAILURE;
                }
            };
            let resp = crate::mcp_server::dispatch_agent_rpc(
                runtime,
                url,
                "agent-cli",
                global_agent_name(),
                &method,
                parsed_params.clone(),
                grant.or_else(global_approval_grant),
                Duration::from_secs(20),
            )
            .await;
            if !resp.ok
                && wait
                && let Some(ref err) = resp.error
                && err.code == harpia_protocol::RpcErrorCode::ApprovalRequired
                && let Ok(pending) = serde_json::from_str::<serde_json::Value>(&err.message)
                && let Some(req_id) = pending.get("id").and_then(|v| v.as_str())
            {
                let waited = crate::mcp_server::dispatch_agent_rpc(
                    runtime,
                    url,
                    "agent-cli",
                    None,
                    "control.approval.wait",
                    serde_json::json!({ "requestId": req_id, "timeoutMs": timeout_ms }),
                    None,
                    Duration::from_millis(timeout_ms.min(120_000) + 5_000),
                )
                .await;
                if let Some(res) = waited.result
                    && let Some(gid) = res.get("grantId").and_then(|v| v.as_str())
                {
                    let retried = crate::mcp_server::dispatch_agent_rpc(
                        runtime,
                        url,
                        "agent-cli",
                        None,
                        &method,
                        parsed_params,
                        Some(gid.to_owned()),
                        Duration::from_secs(20),
                    )
                    .await;
                    return print_agent_rpc_response(&retried);
                }
            }
            print_agent_rpc_response(&resp)
        }
    }
}

#[derive(Debug, Subcommand)]
pub enum StudioAction {
    /// List all native Harpia UI Studio & Database Diagram playbooks
    Playbooks,
    /// Print a native Harpia Studio playbook (ui-show, ui-explore, ui-design, ui-motion, ui-review, ui-qa, db-diagram)
    Playbook {
        /// Playbook slug (ui-show | ui-explore | ui-design | ui-motion | ui-review | ui-qa | db-diagram)
        name: String,
    },
    /// Sync native Harpia Studio delegation skills to detected coding agents
    SyncSkills,
    /// Native UI Studio tools (lint, show, explore, break-fixtures)
    Ui {
        #[command(subcommand)]
        action: StudioUiAction,
    },
    /// Native Database Diagrams & Before/After Schema Diff tools
    Db {
        #[command(subcommand)]
        action: StudioDbAction,
    },
}

#[derive(Debug, Subcommand)]
pub enum StudioUiAction {
    /// Run pure-Rust deterministic static UI slop & craft linter
    Lint {
        /// Target workspace ID
        #[arg(long)]
        workspace_id: Option<String>,
        /// Optional path or directory to scan
        #[arg(long)]
        path: Option<String>,
        /// Lint uncommitted Git files only
        #[arg(long)]
        git: bool,
        /// Optional locked border-radius scale in px (e.g. --radius 4,8,12)
        #[arg(long)]
        radius: Option<String>,
        /// Failure threshold: error | warning | info
        #[arg(long)]
        fail_on: Option<String>,
        /// Explicit file paths to lint
        files: Vec<String>,
    },
    /// Extract real design tokens, component tree, styles, icons, and region IDs from source code
    Inspect {
        /// Target workspace ID
        #[arg(long)]
        workspace_id: Option<String>,
        /// Optional repository root directory
        #[arg(long)]
        repo: Option<PathBuf>,
        /// Entry screen or component file (repo-relative or absolute)
        #[arg(long)]
        entry: String,
        /// Extra chrome/sibling files to include (repeatable)
        #[arg(long)]
        extra: Vec<String>,
        /// Import traversal depth (default: 3, max: 5)
        #[arg(long)]
        depth: Option<u32>,
    },
    /// Compile live React / React Native components directly from source with optional virtual overrides
    Render {
        /// Artifact title
        #[arg(long)]
        title: String,
        /// Target workspace ID
        #[arg(long)]
        workspace_id: Option<String>,
        /// Optional repository root directory
        #[arg(long)]
        repo: Option<PathBuf>,
        /// Real entry screen or component file in repo
        #[arg(long)]
        entry: Option<String>,
        /// Optional named export (defaults to default export or first component function)
        #[arg(long)]
        export_name: Option<String>,
        /// Optional TSX/JSX harness file importing real repo components + wiring fixture states
        #[arg(long)]
        harness: Option<PathBuf>,
        /// Optional JSON file mapping module specifiers to virtual mock TS/JS source
        #[arg(long)]
        mocks: Option<PathBuf>,
        /// Optional JSON file mapping repo-relative file paths to virtual in-memory override source
        #[arg(long)]
        overrides: Option<PathBuf>,
        /// Optional JSON file containing array of { name, description?, fileOverrides?, harnessCode? } variants
        #[arg(long)]
        variants: Option<PathBuf>,
        /// Viewport preset: mobile | tablet | desktop
        #[arg(long)]
        viewport: Option<String>,
        /// Theme mode: both | light | dark
        #[arg(long)]
        theme_mode: Option<String>,
        /// Output HTML path
        #[arg(long)]
        out: Option<PathBuf>,
        /// Optional Harpia Collab topic ID to share directly for team review
        #[arg(long)]
        share_topic: Option<String>,
        /// Attach a decision request when sharing to Collab
        #[arg(long)]
        ask_decision: bool,
    },
    /// Print browser capture snippet to snapshot live Angular/web screens with computed styles and region markers
    CaptureScript,
    /// Capture a running web URL (e.g. Angular localhost:4200) directly via headless Chromium into region-marked HTML
    Capture {
        /// Running URL to capture (http:// or https://)
        #[arg(long)]
        url: String,
        /// Optional title
        #[arg(long)]
        title: Option<String>,
        /// Optional CSS selector to wait for before capturing
        #[arg(long)]
        wait_selector: Option<String>,
        /// Optional settle delay in milliseconds (default: 500)
        #[arg(long)]
        wait_ms: Option<u32>,
        /// Viewport width (default: 1440)
        #[arg(long)]
        width: Option<u32>,
        /// Viewport height (default: 900)
        #[arg(long)]
        height: Option<u32>,
        /// Output HTML path
        #[arg(long)]
        out: Option<PathBuf>,
        /// Optional Harpia Collab topic ID to share directly
        #[arg(long)]
        share_topic: Option<String>,
        /// Attach a decision request when sharing to Collab
        #[arg(long)]
        ask_decision: bool,
    },
    /// Verify a compiled UI Show or UI Explore HTML artifact in headless Chromium (0 JS errors, 0 broken icons, 0 layout leaks)
    Verify {
        /// Path to compiled HTML artifact
        html_path: PathBuf,
        /// Maximum tolerated px drift on untouched locked regions (default: 2)
        #[arg(long)]
        max_drift_px: Option<u32>,
    },
    /// Compile a zero-emulator current-UI preview from HTML template + JSON data
    Show {
        /// Preview title
        #[arg(long)]
        title: String,
        /// HTML template file containing <!--__UI_SHOW_ICONS__--> and /*__UI_SHOW_DATA__*/
        #[arg(long)]
        template: PathBuf,
        /// Optional structured JSON fixture file
        #[arg(long)]
        data: Option<PathBuf>,
        /// Optional repository root directory for extracting real node_modules TTF/Lucide icons
        #[arg(long)]
        repo: Option<PathBuf>,
        /// Output HTML path
        #[arg(long)]
        out: Option<PathBuf>,
        /// Optional Harpia Collab topic ID to share directly for team review
        #[arg(long)]
        share_topic: Option<String>,
        /// Attach a decision request when sharing to Collab
        #[arg(long)]
        ask_decision: bool,
    },
    /// Compile 1-8 surgical region-locked or divergent UI HTML variants into one interactive Harpia Explore artifact
    Explore {
        /// Exploration title
        #[arg(long)]
        title: String,
        /// JSON file containing array of { name, description?, html?, regionPatches?, scopedCss? } variants
        #[arg(long)]
        variants: PathBuf,
        /// Optional verified baseline HTML file (enables surgical regionPatches, Variant 0, and Diff Highlight)
        #[arg(long)]
        base: Option<PathBuf>,
        /// Comma-separated allowed region IDs (e.g. --allowed-regions package-row,filters)
        #[arg(long)]
        allowed_regions: Option<String>,
        /// Optional repository root directory for extracting real node_modules TTF/Lucide icons
        #[arg(long)]
        repo: Option<PathBuf>,
        /// Output HTML path
        #[arg(long)]
        out: Option<PathBuf>,
        /// Optional Harpia Collab topic ID to share directly for team review
        #[arg(long)]
        share_topic: Option<String>,
        /// Attach a decision request when sharing to Collab
        #[arg(long)]
        ask_decision: bool,
    },
    /// Print production-grade adversarial Break-UI stress-test fixtures
    BreakFixtures,
}

#[derive(Debug, Subcommand)]
pub enum StudioDbAction {
    /// Introspect SQL, TypeORM, Prisma, or Drizzle database schema from workspace or Git ref
    Introspect {
        /// Target workspace ID
        #[arg(long)]
        workspace_id: Option<String>,
        /// Directory or schema file path
        #[arg(long)]
        path: Option<String>,
        /// Optional Git ref (e.g. main, HEAD) to introspect historical schema
        #[arg(long)]
        git_ref: Option<String>,
        /// Format filter: auto | sql | prisma | typeorm | drizzle | json
        #[arg(long, default_value = "auto")]
        format: String,
    },
    /// Render an interactive Database ERD or Before/After Schema Diff HTML diagram
    Diagram {
        /// Diagram title
        #[arg(long)]
        title: String,
        /// Optional description
        #[arg(long)]
        description: Option<String>,
        /// Target workspace ID
        #[arg(long)]
        workspace_id: Option<String>,
        /// Directory or schema file path to introspect
        #[arg(long)]
        path: Option<String>,
        /// Git ref for Before state (e.g. main or HEAD) to build Before/After diff diagram
        #[arg(long)]
        before_ref: Option<String>,
        /// Explicit Before schema JSON file
        #[arg(long)]
        before_json: Option<PathBuf>,
        /// Explicit After (or New) schema JSON file
        #[arg(long)]
        after_json: Option<PathBuf>,
        /// Output HTML path
        #[arg(long)]
        out: Option<PathBuf>,
        /// Optional Harpia Collab topic ID to share directly for team review
        #[arg(long)]
        share_topic: Option<String>,
        /// Attach a decision request when sharing to Collab
        #[arg(long)]
        ask_decision: bool,
    },
}

#[allow(clippy::too_many_lines)]
pub async fn handle_studio(
    runtime: &HarpiaRuntime,
    url: Option<&str>,
    action: StudioAction,
) -> ExitCode {
    match action {
        StudioAction::Playbooks => {
            dispatch_rpc(
                runtime,
                url,
                "studio.playbook.list",
                serde_json::json!({}),
                false,
            )
            .await
        }
        StudioAction::Playbook { name } => {
            let Some(id) = harpia_protocol::StudioPlaybookId::parse_slug(&name) else {
                eprintln!(
                    "unknown playbook '{name}'; expected one of: ui-show, ui-explore, ui-design, ui-motion, ui-review, ui-qa, db-diagram"
                );
                return ExitCode::FAILURE;
            };
            dispatch_rpc(
                runtime,
                url,
                "studio.playbook.get",
                serde_json::json!({ "id": id }),
                false,
            )
            .await
        }
        StudioAction::SyncSkills => {
            dispatch_rpc(
                runtime,
                url,
                "studio.skills.sync",
                serde_json::json!({}),
                false,
            )
            .await
        }
        StudioAction::Ui { action } => match action {
            StudioUiAction::Lint {
                workspace_id,
                path,
                git,
                radius,
                fail_on,
                files,
            } => {
                let radius_scale: Vec<u32> = radius
                    .unwrap_or_default()
                    .split(',')
                    .filter_map(|s| s.trim().parse::<u32>().ok())
                    .collect();
                dispatch_rpc(
                    runtime,
                    url,
                    "studio.ui.lint",
                    serde_json::json!({
                        "workspaceId": workspace_id,
                        "path": path,
                        "files": files,
                        "gitDiff": git,
                        "radiusScale": radius_scale,
                        "failOn": fail_on
                    }),
                    false,
                )
                .await
            }
            StudioUiAction::Inspect {
                workspace_id,
                repo,
                entry,
                extra,
                depth,
            } => {
                dispatch_rpc(
                    runtime,
                    url,
                    "studio.ui.inspect",
                    serde_json::json!({
                        "workspaceId": workspace_id,
                        "repoPath": repo.map(|p| p.display().to_string()),
                        "entryFile": entry,
                        "extraFiles": extra,
                        "maxDepth": depth
                    }),
                    false,
                )
                .await
            }
            StudioUiAction::Render {
                title,
                workspace_id,
                repo,
                entry,
                export_name,
                harness,
                mocks,
                overrides,
                variants,
                viewport,
                theme_mode,
                out,
                share_topic,
                ask_decision,
            } => {
                let harness_code = match harness {
                    Some(p) => match std::fs::read_to_string(&p) {
                        Ok(s) => Some(s),
                        Err(err) => {
                            eprintln!("failed to read harness '{}': {err}", p.display());
                            return ExitCode::FAILURE;
                        }
                    },
                    None => None,
                };
                let module_mocks = match mocks {
                    Some(p) => match std::fs::read_to_string(&p)
                        .ok()
                        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
                    {
                        Some(v) => v,
                        None => {
                            eprintln!("failed to read/parse mocks JSON '{}'", p.display());
                            return ExitCode::FAILURE;
                        }
                    },
                    None => serde_json::json!({}),
                };
                let file_overrides = match overrides {
                    Some(p) => match std::fs::read_to_string(&p)
                        .ok()
                        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
                    {
                        Some(v) => v,
                        None => {
                            eprintln!("failed to read/parse overrides JSON '{}'", p.display());
                            return ExitCode::FAILURE;
                        }
                    },
                    None => serde_json::json!({}),
                };
                let variants_val = match variants {
                    Some(p) => match std::fs::read_to_string(&p)
                        .ok()
                        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
                    {
                        Some(v) => v,
                        None => {
                            eprintln!("failed to read/parse variants JSON '{}'", p.display());
                            return ExitCode::FAILURE;
                        }
                    },
                    None => serde_json::json!([]),
                };
                dispatch_rpc(
                    runtime,
                    url,
                    "studio.ui.renderSource",
                    serde_json::json!({
                        "title": title,
                        "workspaceId": workspace_id,
                        "repoPath": repo.map(|p| p.display().to_string()),
                        "entryFile": entry,
                        "exportName": export_name,
                        "harnessCode": harness_code,
                        "moduleMocks": module_mocks,
                        "fileOverrides": file_overrides,
                        "variants": variants_val,
                        "viewport": viewport,
                        "themeMode": theme_mode,
                        "outPath": out.map(|p| p.display().to_string()),
                        "shareTopicId": share_topic,
                        "askDecision": ask_decision
                    }),
                    false,
                )
                .await
            }
            StudioUiAction::CaptureScript => {
                dispatch_rpc(
                    runtime,
                    url,
                    "studio.ui.captureScript",
                    serde_json::json!({}),
                    false,
                )
                .await
            }
            StudioUiAction::Capture {
                url: target_url,
                title,
                wait_selector,
                wait_ms,
                width,
                height,
                out,
                share_topic,
                ask_decision,
            } => {
                dispatch_rpc(
                    runtime,
                    url,
                    "studio.ui.captureUrl",
                    serde_json::json!({
                        "url": target_url,
                        "title": title,
                        "waitSelector": wait_selector,
                        "waitMs": wait_ms,
                        "viewportWidth": width,
                        "viewportHeight": height,
                        "outPath": out.map(|p| p.display().to_string()),
                        "shareTopicId": share_topic,
                        "askDecision": ask_decision
                    }),
                    false,
                )
                .await
            }
            StudioUiAction::Verify {
                html_path,
                max_drift_px,
            } => {
                dispatch_rpc(
                    runtime,
                    url,
                    "studio.ui.verifyExplore",
                    serde_json::json!({
                        "htmlPath": html_path.display().to_string(),
                        "maxDriftPx": max_drift_px
                    }),
                    false,
                )
                .await
            }
            StudioUiAction::Show {
                title,
                template,
                data,
                repo,
                out,
                share_topic,
                ask_decision,
            } => {
                let template_html = match std::fs::read_to_string(&template) {
                    Ok(s) => s,
                    Err(err) => {
                        eprintln!("failed to read template '{}': {err}", template.display());
                        return ExitCode::FAILURE;
                    }
                };
                let data_json = match data {
                    Some(p) => match std::fs::read_to_string(&p) {
                        Ok(s) => Some(s),
                        Err(err) => {
                            eprintln!("failed to read data JSON '{}': {err}", p.display());
                            return ExitCode::FAILURE;
                        }
                    },
                    None => None,
                };
                dispatch_rpc(
                    runtime,
                    url,
                    "studio.ui.buildShow",
                    serde_json::json!({
                        "title": title,
                        "templateHtml": template_html,
                        "dataJson": data_json,
                        "repoPath": repo.map(|p| p.display().to_string()),
                        "outPath": out.map(|p| p.display().to_string()),
                        "shareTopicId": share_topic,
                        "askDecision": ask_decision
                    }),
                    false,
                )
                .await
            }
            StudioUiAction::Explore {
                title,
                variants,
                base,
                allowed_regions,
                repo,
                out,
                share_topic,
                ask_decision,
            } => {
                let raw = match std::fs::read_to_string(&variants) {
                    Ok(s) => s,
                    Err(err) => {
                        eprintln!(
                            "failed to read variants JSON '{}': {err}",
                            variants.display()
                        );
                        return ExitCode::FAILURE;
                    }
                };
                let parsed: serde_json::Value = match serde_json::from_str(&raw) {
                    Ok(v) => v,
                    Err(err) => {
                        eprintln!("invalid variants JSON: {err}");
                        return ExitCode::FAILURE;
                    }
                };
                let base_html = match base {
                    Some(p) => match std::fs::read_to_string(&p) {
                        Ok(s) => Some(s),
                        Err(err) => {
                            eprintln!("failed to read base HTML '{}': {err}", p.display());
                            return ExitCode::FAILURE;
                        }
                    },
                    None => None,
                };
                let allowed: Vec<String> = allowed_regions
                    .unwrap_or_default()
                    .split(',')
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty())
                    .collect();
                dispatch_rpc(
                    runtime,
                    url,
                    "studio.ui.buildExplore",
                    serde_json::json!({
                        "title": title,
                        "variants": parsed,
                        "baseHtml": base_html,
                        "allowedRegions": allowed,
                        "repoPath": repo.map(|p| p.display().to_string()),
                        "outPath": out.map(|p| p.display().to_string()),
                        "shareTopicId": share_topic,
                        "askDecision": ask_decision
                    }),
                    false,
                )
                .await
            }
            StudioUiAction::BreakFixtures => {
                dispatch_rpc(
                    runtime,
                    url,
                    "studio.ui.breakFixtures",
                    serde_json::json!({}),
                    false,
                )
                .await
            }
        },
        StudioAction::Db { action } => match action {
            StudioDbAction::Introspect {
                workspace_id,
                path,
                git_ref,
                format,
            } => {
                dispatch_rpc(
                    runtime,
                    url,
                    "studio.db.introspect",
                    serde_json::json!({
                        "workspaceId": workspace_id,
                        "path": path,
                        "gitRef": git_ref,
                        "format": format
                    }),
                    false,
                )
                .await
            }
            StudioDbAction::Diagram {
                title,
                description,
                workspace_id,
                path,
                before_ref,
                before_json,
                after_json,
                out,
                share_topic,
                ask_decision,
            } => {
                let read_spec =
                    |opt: Option<PathBuf>| -> Result<Option<serde_json::Value>, String> {
                        match opt {
                            None => Ok(None),
                            Some(p) => {
                                let s = std::fs::read_to_string(&p).map_err(|e| {
                                    format!("failed to read '{}': {e}", p.display())
                                })?;
                                let v = serde_json::from_str(&s).map_err(|e| {
                                    format!("invalid JSON in '{}': {e}", p.display())
                                })?;
                                Ok(Some(v))
                            }
                        }
                    };
                let before_schema = match read_spec(before_json) {
                    Ok(v) => v,
                    Err(e) => {
                        eprintln!("{e}");
                        return ExitCode::FAILURE;
                    }
                };
                let after_schema = match read_spec(after_json) {
                    Ok(v) => v,
                    Err(e) => {
                        eprintln!("{e}");
                        return ExitCode::FAILURE;
                    }
                };
                dispatch_rpc(
                    runtime,
                    url,
                    "studio.db.renderDiagram",
                    serde_json::json!({
                        "title": title,
                        "description": description,
                        "workspaceId": workspace_id,
                        "path": path,
                        "beforeGitRef": before_ref,
                        "beforeSchema": before_schema,
                        "afterSchema": after_schema,
                        "outPath": out.map(|p| p.display().to_string()),
                        "shareTopicId": share_topic,
                        "askDecision": ask_decision
                    }),
                    false,
                )
                .await
            }
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use harpia_protocol::{AppChannel, CallerKind, ControlEndpointFile};

    #[test]
    fn local_fallback_caller_fails_closed_for_agent_env_and_unreachable_control_socket() {
        let empty = |_: &str| None;

        // Clean standalone CLI with no control.json and no agent env resolves to HumanUi.
        let human = resolve_local_fallback_caller_with(false, None, empty);
        assert_eq!(human.kind, CallerKind::HumanUi);

        // Unreachable control.json MUST NOT escalate to HumanUi.
        let unreachable_ctrl = resolve_local_fallback_caller_with(true, None, empty);
        assert_eq!(unreachable_ctrl.kind, CallerKind::AgentCli);

        // Agent session env vars must always resolve to non-human caller contexts.
        let with_session = resolve_local_fallback_caller_with(false, None, |k| {
            (k == "HARPIA_AGENT_SESSION_ID").then(|| "sess-99".to_owned())
        });
        assert_eq!(with_session.kind, CallerKind::AgentCli);
        assert_eq!(with_session.session_id.as_deref(), Some("sess-99"));

        let with_claudecode = resolve_local_fallback_caller_with(false, None, |k| {
            (k == "CLAUDECODE").then(|| "1".to_owned())
        });
        assert_eq!(with_claudecode.kind, CallerKind::AgentCli);

        let with_role_mcp = resolve_local_fallback_caller_with(false, None, |k| {
            (k == "HARPIA_CALLER_ROLE").then(|| "agent-mcp".to_owned())
        });
        assert_eq!(with_role_mcp.kind, CallerKind::AgentMcp);

        // Even an explicit non-empty HARPIA_CALLER_ROLE cannot spoof HumanUi.
        let with_spoofed_role = resolve_local_fallback_caller_with(false, None, |k| {
            (k == "HARPIA_CALLER_ROLE").then(|| "human_ui".to_owned())
        });
        assert_eq!(with_spoofed_role.kind, CallerKind::AgentCli);
    }

    #[tokio::test]
    async fn call_rpc_raw_local_fallback_enforces_agent_policy_when_control_socket_unreachable() {
        let dir =
            std::env::temp_dir().join(format!("harpia-cli-fallback-sec-{}", uuid::Uuid::new_v4()));
        let _ = std::fs::create_dir_all(&dir);
        // Write a control.json pointing to a closed loopback port so daemon discovery succeeds
        // but HTTP delivery fails and falls back locally.
        let ctrl = ControlEndpointFile {
            url: "http://127.0.0.1:1/api/rpc".to_owned(),
            token: "dead-token".to_owned(),
            pid: 999_999,
            channel: "dev".to_owned(),
            started_at_ms: 0,
        };
        let raw = serde_json::to_string(&ctrl).unwrap_or_default();
        assert!(std::fs::write(dir.join("control.json"), raw).is_ok());

        let rt = HarpiaRuntime::new(AppChannel::Dev, dir.clone());
        let res = call_rpc_raw_with_timeout(
            &rt,
            None,
            "project.remove",
            serde_json::json!({ "id": "nonexistent" }),
            false,
            Duration::from_millis(500),
        )
        .await;
        assert!(
            res.is_err(),
            "local fallback with unreachable control.json must fail closed on RequireHumanApproval RPC"
        );
        let msg = res.err().unwrap_or_default().to_ascii_lowercase();
        assert!(
            msg.contains("approval") || msg.contains("policy") || msg.contains("denied"),
            "expected agent policy/approval rejection, got: {msg}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
