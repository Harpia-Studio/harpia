mod commands;
mod mcp_server;

use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use clap::{Parser, Subcommand};
use harpia_core::{HarpiaRuntime, resolve_instance_dir};
use harpia_protocol::{AppChannel, RpcRequest, RpcResponse, SystemInfo};

use crate::commands::{
    AccountAction, AgentAction, ArtifactsAction, AuditAction, AutomationAction, BotAction,
    BrowserAction, ChatAction, CliVaultAction, CollabAction, ComputerAction, ConnectorAction,
    ControlAction, DiagnosticsAction, EmulatorAction, FileAction, GitAction, HostAction,
    KeysAction, McpAction, MemoryAction, OrchestrationAction, PairAction, PluginAction,
    PolicyAction, RulesAction, SecretsAction, SettingsAction, ShieldAction, SkillsAction,
    StudioAction, SudoAction, TelemetryAction, UiAction, VmAction, call_rpc_raw,
    call_rpc_raw_with_timeout, dispatch_rpc, dispatch_rpc_with_timeout, handle_account,
    handle_agent, handle_artifacts, handle_audit, handle_automation, handle_bot, handle_browser,
    handle_chat, handle_cli_vault, handle_collab, handle_computer, handle_connector,
    handle_control, handle_diagnostics, handle_emulator, handle_file, handle_git, handle_host,
    handle_keys, handle_mcp, handle_memory, handle_orchestration, handle_pair, handle_plugin,
    handle_policy, handle_rules, handle_secrets, handle_settings, handle_shield, handle_skills,
    handle_studio, handle_sudo, handle_telemetry, handle_ui, handle_vm, set_global_cli_options,
};

#[derive(Debug, Parser)]
#[command(
    name = "harpia",
    version,
    about = "Harpia Studio CLI: Rust-powered Agent Development Environment"
)]
struct Cli {
    /// Optional base URL of a running `harpia serve` instance (e.g. http://127.0.0.1:4173)
    #[arg(long, global = true, env = "HARPIA_SERVER_URL")]
    url: Option<String>,
    /// Optional single-use approval grant ID minted by the Harpia Approval Modal
    #[arg(long, global = true, env = "HARPIA_APPROVAL_GRANT")]
    grant: Option<String>,
    /// Optional caller agent identifier shown in approval modals and activity logs
    #[arg(long, global = true, env = "HARPIA_AGENT_NAME")]
    agent_name: Option<String>,
    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Print runtime, channel, and subsystem information
    Info {
        /// Output as compact JSON
        #[arg(long)]
        json: bool,
    },
    /// Send a system.ping RPC locally or to a running harpia serve instance
    Ping {
        /// Optional echo message
        #[arg(long, default_value = "harpia-cli")]
        message: String,
    },
    /// Start the headless Harpia HTTP + WebSocket RPC server
    Serve {
        /// Host address to bind (loopback only)
        #[arg(long, default_value = "127.0.0.1")]
        host: IpAddr,
        /// Port to bind (0 selects a free ephemeral port)
        #[arg(long, default_value_t = 0)]
        port: u16,
        /// Optional static SPA directory (e.g. apps/web/dist)
        #[arg(long)]
        web_dir: Option<PathBuf>,
    },
    /// Inspect 3-channel isolation identity and data directory
    Channel {
        /// Channel to inspect (prod, preview, dev). Defaults to active environment channel.
        #[arg(long)]
        channel: Option<String>,
    },
    /// Manage registered Git and folder projects
    Project {
        #[command(subcommand)]
        action: ProjectAction,
    },
    /// Manage isolated Git worktrees and workspaces
    Worktree {
        #[command(subcommand)]
        action: WorktreeAction,
    },
    /// Fast native Ripgrep text search inside a workspace
    Search {
        /// Workspace ID
        workspace_id: String,
        /// Literal or regex query
        #[arg(allow_hyphen_values = true)]
        query: String,
        /// Treat query as a regular expression
        #[arg(long)]
        regex: bool,
        /// Case-sensitive search
        #[arg(long)]
        case_sensitive: bool,
        /// Maximum number of matches
        #[arg(long, default_value_t = 200)]
        max_results: u32,
    },
    /// Manage isolated local profiles
    Profile {
        #[command(subcommand)]
        action: ProfileAction,
    },
    /// Manage live native PTY terminals (targets running --url server or local inspection)
    Terminal {
        #[command(subcommand)]
        action: TerminalAction,
    },
    /// Show concise Harpia runtime, workspace, and security vault status
    Status,
    /// Print agent environment context (workspace, terminal, channel, vault posture)
    AgentContext,
    /// Read, list, and atomically write workspace files
    File {
        #[command(subcommand)]
        action: FileAction,
    },
    /// Git source control, diff, log, blame, and hosted forge detection
    Git {
        #[command(subcommand)]
        action: GitAction,
    },
    /// Agent catalog, PATH detection, and workspace PTY launch
    Agent {
        #[command(subcommand)]
        action: AgentAction,
    },
    /// Isolated multi-account homes and automatic limit switching
    Account {
        #[command(subcommand)]
        action: AccountAction,
    },
    /// Native chat session journal, queues, forks, search, and Git rewind checkpoints
    Chat {
        #[command(subcommand)]
        action: ChatAction,
    },
    /// Durable Markdown and HTML artifacts with SHA-256 CAS
    Artifacts {
        #[command(subcommand)]
        action: ArtifactsAction,
    },
    /// Sealed CLI Vault profiles, classifier, and audited execution
    Cli {
        #[command(subcommand)]
        action: CliVaultAction,
    },
    /// Scoped project, folder, and global secrets (Folder > Project > Global)
    Secrets {
        #[command(subcommand)]
        action: SecretsAction,
    },
    /// Sealed API keys with strict allowed-host policies
    Keys {
        #[command(subcommand)]
        action: KeysAction,
    },
    /// Hybrid Agent File Protection and OS Secret Shield
    Shield {
        #[command(subcommand)]
        action: ShieldAction,
    },
    /// Encrypted Managed Sudo broker with pre-authorized rules and Harpia approval modal
    Sudo {
        #[command(subcommand)]
        action: SudoAction,
    },
    /// Two-phase encrypted SealedAuditLog viewer
    Audit {
        #[command(subcommand)]
        action: AuditAction,
    },
    /// Multi-agent orchestration DAG, mailbox, peer guards, and decision gates
    Orchestration {
        #[command(subcommand)]
        action: OrchestrationAction,
    },
    /// Autonomous bot homes, memory tidy-up, items, and groups
    Bot {
        #[command(subcommand)]
        action: BotAction,
    },
    /// Scheduled and event-triggered background automations
    Automations {
        #[command(subcommand)]
        action: AutomationAction,
    },
    /// Issue trackers (Linear, Jira) and WakaTime Relay connectors
    Connectors {
        #[command(subcommand)]
        action: ConnectorAction,
    },
    /// Global canonical AGENTS.md rules sync across 10 agent targets
    Rules {
        #[command(subcommand)]
        action: RulesAction,
    },
    /// AI Memory wiki CRUD, search, and lint
    Memory {
        #[command(subcommand)]
        action: MemoryAction,
    },
    /// Multi-root skills discovery and tree-digest verification
    Skills {
        #[command(subcommand)]
        action: SkillsAction,
    },
    /// Host-wide MCP server catalog and 11-agent config sync
    Mcp {
        #[command(subcommand)]
        action: McpAction,
    },
    /// Verified plugin manager with capability consent and kill-list revocation
    Plugin {
        #[command(subcommand)]
        action: PluginAction,
    },
    /// SSH hosts, strict host-key pinning, and network source policies
    Host {
        #[command(subcommand)]
        action: HostAction,
    },
    /// E2EE paired servers and mobile companion invites
    Pair {
        #[command(subcommand)]
        action: PairAction,
    },
    /// Ephemeral VM recipes and lifecycle
    Vm {
        #[command(subcommand)]
        action: VmAction,
    },
    /// External Chromium CDP browser sessions and security guards
    Browser {
        #[command(subcommand)]
        action: BrowserAction,
    },
    /// Android and iOS mobile emulator device leases
    Emulator {
        #[command(subcommand)]
        action: EmulatorAction,
    },
    /// Cross-platform Computer Use capabilities and safety guards
    Computer {
        #[command(subcommand)]
        action: ComputerAction,
    },
    /// Agent Policy Gate (Trust Pyramid) checks, hooks, and interactive modal requests
    Policy {
        #[command(subcommand)]
        action: PolicyAction,
    },
    /// Team collaboration topics, shared artifacts, and interactive decisions
    Collab {
        #[command(subcommand)]
        action: CollabAction,
    },
    /// Native Design & Database Diagrams Studio (UI Show/Explore/Design/Motion/Review/QA + DB ERD & Diff)
    Studio {
        #[command(subcommand)]
        action: StudioAction,
    },
    /// Run or inspect a lightweight Harpia Hub Server (Linux/macOS/Windows)
    Hub {
        #[command(subcommand)]
        action: HubCliAction,
    },
    /// Inspect and control the live Harpia UI (tabs, workspaces, settings, layout, notifications)
    Ui {
        #[command(subcommand)]
        action: UiAction,
    },
    /// Read and update Harpia settings (sensitive keys require 2FA modal approval)
    Settings {
        #[command(subcommand)]
        action: SettingsAction,
    },
    /// Agent Control Plane: policy tiers, 2FA approvals, human-filled secrets, and governed RPC calls
    Control {
        #[command(subcommand)]
        action: ControlAction,
    },
    /// Query, snapshot, export, or clear local telemetry logs and metrics
    Telemetry {
        #[command(subcommand)]
        action: TelemetryAction,
    },
    /// Environment doctor, trace spans, OS bridges, memory footprint, and updater readiness
    Diagnostics {
        #[command(subcommand)]
        action: DiagnosticsAction,
    },
    /// Invoke any governed Harpia RPC method directly (shorthand for `harpia control call`)
    Rpc {
        method: String,
        #[arg(long, default_value = "{}")]
        params: String,
        #[arg(long)]
        wait: bool,
        #[arg(long, default_value_t = 60_000)]
        timeout_ms: u64,
    },
    /// Show cumulative Harpia Studio usage and workspace statistics
    Stats,
    /// Show provider token and cost usage summary
    Usage,
    /// Show tracked provider rate-limit windows
    Ratelimits,
    /// List listening local TCP dev ports
    Ports,
    /// Search external agent session transcripts across local agent homes
    SessionsSearch {
        query: String,
        #[arg(long)]
        provider: Option<String>,
        #[arg(long, default_value_t = 20)]
        limit: usize,
    },
    /// Render systemd/launchd service unit specs for `harpia serve`
    ServeServiceSpec {
        #[arg(long, default_value = "127.0.0.1:4173")]
        bind: String,
    },
    /// Run environment doctor checks or export a redacted diagnostic bundle
    Doctor {
        /// Export a full redacted diagnostic bundle JSON (including recent spans)
        #[arg(long)]
        bundle: bool,
    },
}

#[derive(Debug, Subcommand)]
enum HubCliAction {
    /// Start a standalone Harpia Hub Server for real-time team collaboration
    Serve {
        /// IP to bind (0.0.0.0 for LAN/VPN/tunnel access, or 127.0.0.1 for local-only)
        #[arg(long, default_value = "0.0.0.0")]
        host: IpAddr,
        /// TCP port to listen on
        #[arg(long, default_value_t = harpia_hub::DEFAULT_HUB_PORT)]
        port: u16,
        /// Display name of this Harpia Hub
        #[arg(long, default_value = "Harpia Hub")]
        name: String,
        /// Optional data directory for hub.db and collab.db
        #[arg(long)]
        data_dir: Option<PathBuf>,
        /// Public URL (e.g. https://hub.example.com, Tailscale Funnel, or ngrok URL)
        #[arg(long)]
        public_url: Option<String>,
    },
    /// Detect Tailscale and ngrok tunnels available on this machine
    Tunnels {
        #[arg(long, default_value_t = harpia_hub::DEFAULT_HUB_PORT)]
        port: u16,
    },
}

#[derive(Debug, Subcommand)]
enum TerminalAction {
    /// List active terminals
    List,
    /// Create a new PTY terminal session
    Create {
        #[arg(long)]
        workspace_id: Option<String>,
        #[arg(long)]
        cwd: Option<String>,
        #[arg(long)]
        shell: Option<String>,
        #[arg(long)]
        title: Option<String>,
    },
    /// Send text/input to a terminal
    Send {
        id: String,
        #[arg(allow_hyphen_values = true)]
        data: String,
        #[arg(long)]
        expected_fg_pgid: Option<i32>,
    },
    /// Read recent scrollback output from a terminal
    Read {
        id: String,
        #[arg(long, default_value_t = 32768)]
        max_bytes: u32,
        #[arg(long)]
        strip_ansi: bool,
    },
    /// Wait for a pattern or exit on a terminal
    Wait {
        id: String,
        #[arg(long)]
        pattern: Option<String>,
        #[arg(long)]
        exit: bool,
        #[arg(long, default_value_t = 10000)]
        timeout_ms: u64,
    },
    /// Stop/kill a terminal session
    Stop { id: String },
    /// Resize an active PTY terminal
    Resize {
        id: String,
        #[arg(long)]
        cols: u16,
        #[arg(long)]
        rows: u16,
    },
    /// Discover listening TCP ports attributed to active terminals
    Ports,
    /// Import a Ghostty, Kitty, or Warp terminal theme/config file
    ImportTheme {
        /// Source format: ghostty, kitty, or warp
        source: String,
        /// Path to config/theme file
        path: String,
    },
    /// Discover installed local terminal emulator configs
    DiscoverConfigs,
    /// List registered worktree label proxies
    ProxyList,
    /// Register a worktree label proxy route
    ProxyRegister {
        label: String,
        #[arg(long)]
        workspace_id: String,
        #[arg(long)]
        target_port: u16,
    },
    /// Unregister a worktree label proxy route
    ProxyUnregister {
        label: String,
        #[arg(long)]
        workspace_id: String,
    },
    /// Start the loopback worktree label proxy listener
    ProxyStart {
        #[arg(long, default_value_t = 0)]
        port: u16,
    },
}

#[derive(Debug, Subcommand)]
enum ProfileAction {
    /// List local profiles and active profile
    List,
    /// Create a new isolated local profile
    Create {
        id: String,
        #[arg(long)]
        name: Option<String>,
    },
    /// Switch active local profile
    Switch { id: String },
}

#[derive(Debug, Subcommand)]
enum ProjectAction {
    /// List registered projects
    List,
    /// Register a local Git repository or folder project
    Add {
        /// Path to local repository or folder
        path: String,
        /// Optional display name
        #[arg(long)]
        name: Option<String>,
        /// Optional project group name
        #[arg(long)]
        group: Option<String>,
    },
    /// Update project display metadata (name, visibility, icon, group)
    Update {
        id: String,
        #[arg(long)]
        name: Option<String>,
        #[arg(long)]
        hidden: Option<bool>,
        #[arg(long)]
        icon: Option<String>,
        #[arg(long)]
        group: Option<String>,
    },
    /// Upgrade a plain folder project to a Git repository project
    UpgradeToGit {
        /// Project ID
        id: String,
    },
    /// Unregister a project by ID
    Rm {
        /// Project ID
        id: String,
    },
}

#[derive(Debug, Subcommand)]
enum WorktreeAction {
    /// List active (or --deleted) workspaces
    List {
        /// Show recently deleted (archived) workspaces
        #[arg(long)]
        deleted: bool,
    },
    /// Create a new isolated Git worktree or folder workspace
    Create {
        /// Parent project ID
        #[arg(long)]
        project_id: String,
        /// Workspace name
        name: String,
        /// Optional Git branch name
        #[arg(long)]
        branch: Option<String>,
        /// Optional base ref
        #[arg(long)]
        base: Option<String>,
        /// Optional sparse-checkout paths
        #[arg(long)]
        sparse: Vec<String>,
        /// Allow executing harpia.yaml setup hook
        #[arg(long)]
        allow_hooks: bool,
    },
    /// Show live Git status for a worktree workspace
    Status {
        /// Workspace ID
        id: String,
    },
    /// Put a workspace to sleep (or --wake it)
    Sleep {
        /// Workspace ID
        id: String,
        /// Wake the workspace instead of sleeping
        #[arg(long)]
        wake: bool,
    },
    /// Soft-delete a workspace to Recently Deleted
    Archive {
        /// Workspace ID
        id: String,
    },
    /// Restore a workspace from Recently Deleted
    Restore {
        /// Workspace ID
        id: String,
    },
    /// Permanently delete a workspace from disk and database
    Rm {
        /// Workspace ID
        id: String,
        /// Force removal even if uncommitted changes exist
        #[arg(long)]
        force: bool,
    },
    /// Create a multi-repo TaskFolder workspace
    CreateMulti {
        /// Parent project ID
        #[arg(long)]
        project_id: String,
        /// TaskFolder workspace name
        name: String,
        /// Member repository paths (repeatable)
        #[arg(long = "repo", required = true)]
        repos: Vec<String>,
        /// Optional branch name for Git members
        #[arg(long)]
        branch: Option<String>,
        /// Use symlinks instead of Git worktrees
        #[arg(long)]
        symlinks: bool,
    },
    /// Update workspace metadata (display name, emoji, pin, sort order)
    Update {
        /// Workspace ID
        id: String,
        #[arg(long)]
        display_name: Option<String>,
        #[arg(long)]
        display_name_pinned: Option<bool>,
        #[arg(long)]
        emoji: Option<String>,
        #[arg(long)]
        pinned: Option<bool>,
        #[arg(long)]
        sort_order: Option<i64>,
    },
    /// List member repositories attached to a multi-repo workspace
    Members {
        /// Workspace ID
        id: String,
    },
    /// Attach a member repository to a multi-repo workspace
    AttachMember {
        /// Workspace ID
        workspace_id: String,
        /// Path to member Git repository
        repo_path: String,
        #[arg(long)]
        branch: Option<String>,
        #[arg(long)]
        symlink: bool,
    },
    /// Detach a member repository from a multi-repo workspace
    DetachMember {
        /// Workspace ID
        workspace_id: String,
        /// Member ID
        member_id: String,
        #[arg(long)]
        force: bool,
    },
    /// Analyze disk usage across all workspaces
    SpaceAnalysis,
    /// Run automated cleanup on archived workspaces
    Cleanup {
        /// Report what would be removed without deleting
        #[arg(long)]
        dry_run: bool,
        /// Only remove workspaces archived at least N days ago
        #[arg(long)]
        max_age_days: Option<u32>,
    },
}

pub(crate) fn print_json<T: serde::Serialize>(val: &T) -> ExitCode {
    match serde_json::to_string_pretty(val) {
        Ok(out) => {
            println!("{out}");
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!("failed to serialize output: {err}");
            ExitCode::FAILURE
        }
    }
}

fn main() -> ExitCode {
    if let Some(code) = crate::commands::try_fast_policy_hook_main() {
        return code;
    }
    // Windows defaults the main thread to a 1 MiB stack, which can overflow in unoptimized debug
    // builds when `async_main` + full RPC dispatch frames live on the main thread. Spawn an
    // explicit 16 MiB stack thread (and 8 MiB Tokio worker stacks) so CLI behavior is uniform
    // across Windows, macOS, and Linux.
    const MAIN_STACK_BYTES: usize = 16 * 1024 * 1024;
    const WORKER_STACK_BYTES: usize = 8 * 1024 * 1024;
    let handle = std::thread::Builder::new()
        .name("harpia-cli-main".to_owned())
        .stack_size(MAIN_STACK_BYTES)
        .spawn(|| {
            match tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .thread_stack_size(WORKER_STACK_BYTES)
                .build()
            {
                Ok(rt) => rt.block_on(async_main()),
                Err(err) => {
                    eprintln!("failed to initialize async runtime: {err}");
                    ExitCode::FAILURE
                }
            }
        });
    match handle {
        Ok(join) => join.join().unwrap_or(ExitCode::FAILURE),
        Err(err) => {
            eprintln!("failed to spawn harpia-cli main thread: {err}");
            ExitCode::FAILURE
        }
    }
}

async fn async_main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let cli = Cli::parse();
    set_global_cli_options(cli.grant.clone(), cli.agent_name.clone());
    let global_url = cli
        .url
        .clone()
        .and_then(|raw| (!raw.trim().is_empty()).then_some(raw));
    let runtime = Arc::new(HarpiaRuntime::from_env());

    match cli.command {
        Commands::Info { json } => {
            let val = match call_rpc_raw(
                &runtime,
                global_url.as_deref(),
                "system.info",
                serde_json::Value::Null,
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
            if json {
                return print_json(&val);
            }
            let info: SystemInfo = match serde_json::from_value(val) {
                Ok(i) => i,
                Err(err) => {
                    eprintln!("failed to decode system.info: {err}");
                    return ExitCode::FAILURE;
                }
            };
            println!(
                "{} v{} [channel={}, id={}, protocol=v{}]",
                info.app_name,
                info.app_version,
                info.channel.as_str(),
                info.identifier,
                info.protocol_version
            );
            println!("Instance dir: {}", info.instance_dir);
            println!("Host: {}/{} (pid {})", info.os, info.arch, info.pid);
            for sub in &info.subsystems {
                let mark = if sub.ready { "OK" } else { "NO" };
                println!("  [{mark}] {} - {}", sub.name, sub.detail);
            }
            ExitCode::SUCCESS
        }
        Commands::Ping { message } => {
            let req = RpcRequest {
                id: "cli-ping-1".to_owned(),
                method: "system.ping".to_owned(),
                params: serde_json::json!({ "message": message }),
                target: None,
                approval_grant_id: None,
            };
            let resp = if let Some(ref base_url) = global_url {
                let endpoint = match validate_rpc_endpoint(base_url) {
                    Ok(ep) => ep,
                    Err(err) => {
                        eprintln!("{err}");
                        return ExitCode::FAILURE;
                    }
                };
                match send_http_rpc(&endpoint, &req).await {
                    Ok(r) => r,
                    Err(err) => {
                        eprintln!("ping failed ({endpoint}): {err}");
                        return ExitCode::FAILURE;
                    }
                }
            } else {
                runtime.handle_rpc(req)
            };
            let code = print_json(&resp);
            if resp.ok { code } else { ExitCode::FAILURE }
        }
        Commands::Serve {
            host,
            port,
            web_dir,
        } => {
            let bind_addr = SocketAddr::new(host, port);
            let shutdown = async {
                let ctrl_c = async {
                    let _ = tokio::signal::ctrl_c().await;
                };
                #[cfg(unix)]
                let terminate = async {
                    if let Ok(mut sigterm) =
                        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                    {
                        let _ = sigterm.recv().await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                };
                #[cfg(not(unix))]
                let terminate = std::future::pending::<()>();
                tokio::select! {
                    () = ctrl_c => {}
                    () = terminate => {}
                }
            };
            match harpia_server::start_server_with_shutdown(
                Arc::clone(&runtime),
                bind_addr,
                web_dir,
                shutdown,
            )
            .await
            {
                Ok((bound_addr, handle)) => {
                    println!(
                        "Harpia server listening on http://{bound_addr} (ws://{bound_addr}/ws) [channel={}]",
                        runtime.channel().as_str()
                    );
                    println!("Instance dir: {}", runtime.instance_dir().display());
                    match handle.await {
                        Ok(Ok(())) => ExitCode::SUCCESS,
                        Ok(Err(err)) => {
                            eprintln!("harpia server exited with error: {err}");
                            ExitCode::FAILURE
                        }
                        Err(err) => {
                            eprintln!("harpia server task failed: {err}");
                            ExitCode::FAILURE
                        }
                    }
                }
                Err(err) => {
                    eprintln!("failed to start server: {err}");
                    ExitCode::FAILURE
                }
            }
        }
        Commands::Channel { channel } => {
            let ch = match channel.as_deref() {
                Some(raw) => match AppChannel::parse_strict(raw) {
                    Some(parsed) => parsed,
                    None => {
                        eprintln!("invalid channel '{raw}': expected prod, preview, or dev");
                        return ExitCode::FAILURE;
                    }
                },
                None => AppChannel::from_env(),
            };
            let identity = ch.identity();
            let dir = resolve_instance_dir(ch);
            let payload = serde_json::json!({
                "channel": identity.channel,
                "identifier": identity.identifier,
                "productName": identity.product_name,
                "binaryName": identity.binary_name,
                "instanceDir": dir.display().to_string(),
            });
            print_json(&payload)
        }
        Commands::Project { action } => match action {
            ProjectAction::List => {
                dispatch_rpc(
                    &runtime,
                    global_url.as_deref(),
                    "project.list",
                    serde_json::Value::Null,
                    false,
                )
                .await
            }
            ProjectAction::Add { path, name, group } => {
                dispatch_rpc(
                    &runtime,
                    global_url.as_deref(),
                    "project.add",
                    serde_json::json!({
                        "rootPath": path,
                        "name": name,
                        "icon": null,
                        "groupName": group
                    }),
                    false,
                )
                .await
            }
            ProjectAction::Update {
                id,
                name,
                hidden,
                icon,
                group,
            } => {
                dispatch_rpc(
                    &runtime,
                    global_url.as_deref(),
                    "project.update",
                    serde_json::json!({
                        "id": id,
                        "name": name,
                        "hidden": hidden,
                        "icon": icon,
                        "groupName": group
                    }),
                    false,
                )
                .await
            }
            ProjectAction::UpgradeToGit { id } => {
                dispatch_rpc(
                    &runtime,
                    global_url.as_deref(),
                    "project.upgradeToGit",
                    serde_json::json!({ "id": id, "force": null }),
                    false,
                )
                .await
            }
            ProjectAction::Rm { id } => {
                dispatch_rpc(
                    &runtime,
                    global_url.as_deref(),
                    "project.remove",
                    serde_json::json!({ "id": id, "force": null }),
                    false,
                )
                .await
            }
        },
        Commands::Worktree { action } => match action {
            WorktreeAction::List { deleted } => {
                let method = if deleted {
                    "workspace.listDeleted"
                } else {
                    "workspace.list"
                };
                dispatch_rpc(
                    &runtime,
                    global_url.as_deref(),
                    method,
                    serde_json::Value::Null,
                    false,
                )
                .await
            }
            WorktreeAction::Create {
                project_id,
                name,
                branch,
                base,
                sparse,
                allow_hooks,
            } => {
                let sparse_paths = if sparse.is_empty() {
                    None
                } else {
                    Some(sparse)
                };
                dispatch_rpc_with_timeout(
                    &runtime,
                    global_url.as_deref(),
                    "workspace.create",
                    serde_json::json!({
                        "projectId": project_id,
                        "name": name,
                        "branch": branch,
                        "baseRef": base,
                        "parentWorkspaceId": null,
                        "emoji": null,
                        "sparsePaths": sparse_paths,
                        "allowHooks": allow_hooks
                    }),
                    false,
                    Duration::from_secs(60),
                )
                .await
            }
            WorktreeAction::Status { id } => {
                dispatch_rpc(
                    &runtime,
                    global_url.as_deref(),
                    "workspace.gitStatus",
                    serde_json::json!({ "id": id }),
                    false,
                )
                .await
            }
            WorktreeAction::Sleep { id, wake } => {
                dispatch_rpc(
                    &runtime,
                    global_url.as_deref(),
                    "workspace.sleep",
                    serde_json::json!({ "id": id, "sleeping": !wake }),
                    false,
                )
                .await
            }
            WorktreeAction::Archive { id } => {
                dispatch_rpc(
                    &runtime,
                    global_url.as_deref(),
                    "workspace.archive",
                    serde_json::json!({ "id": id, "force": null }),
                    false,
                )
                .await
            }
            WorktreeAction::Restore { id } => {
                dispatch_rpc(
                    &runtime,
                    global_url.as_deref(),
                    "workspace.restore",
                    serde_json::json!({ "id": id, "force": null }),
                    false,
                )
                .await
            }
            WorktreeAction::Rm { id, force } => {
                dispatch_rpc(
                    &runtime,
                    global_url.as_deref(),
                    "workspace.deletePermanent",
                    serde_json::json!({ "id": id, "force": force }),
                    false,
                )
                .await
            }
            WorktreeAction::CreateMulti {
                project_id,
                name,
                repos,
                branch,
                symlinks,
            } => {
                match call_rpc_raw_with_timeout(
                    &runtime,
                    global_url.as_deref(),
                    "workspace.createMulti",
                    serde_json::json!({
                        "projectId": project_id,
                        "name": name,
                        "memberRepoPaths": repos,
                        "branch": branch,
                        "baseRef": null,
                        "emoji": null,
                        "useSymlinks": symlinks
                    }),
                    false,
                    Duration::from_secs(60),
                )
                .await
                {
                    Ok(val) => {
                        if let Some(arr) = val.as_array()
                            && arr.len() == 2
                        {
                            print_json(&serde_json::json!({
                                "workspace": arr[0],
                                "members": arr[1]
                            }))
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
            WorktreeAction::Update {
                id,
                display_name,
                display_name_pinned,
                emoji,
                pinned,
                sort_order,
            } => {
                dispatch_rpc(
                    &runtime,
                    global_url.as_deref(),
                    "workspace.update",
                    serde_json::json!({
                        "id": id,
                        "displayName": display_name,
                        "displayNamePinned": display_name_pinned,
                        "emoji": emoji,
                        "isPinned": pinned,
                        "sortOrder": sort_order,
                        "expectedUpdatedAtMs": null
                    }),
                    false,
                )
                .await
            }
            WorktreeAction::Members { id } => {
                dispatch_rpc(
                    &runtime,
                    global_url.as_deref(),
                    "workspace.members",
                    serde_json::json!({ "id": id, "force": null }),
                    false,
                )
                .await
            }
            WorktreeAction::AttachMember {
                workspace_id,
                repo_path,
                branch,
                symlink,
            } => {
                dispatch_rpc(
                    &runtime,
                    global_url.as_deref(),
                    "workspace.attachMember",
                    serde_json::json!({
                        "workspaceId": workspace_id,
                        "repoPath": repo_path,
                        "branch": branch,
                        "useSymlink": symlink
                    }),
                    false,
                )
                .await
            }
            WorktreeAction::DetachMember {
                workspace_id,
                member_id,
                force,
            } => {
                dispatch_rpc(
                    &runtime,
                    global_url.as_deref(),
                    "workspace.detachMember",
                    serde_json::json!({
                        "workspaceId": workspace_id,
                        "memberId": member_id,
                        "force": force
                    }),
                    false,
                )
                .await
            }
            WorktreeAction::SpaceAnalysis => {
                dispatch_rpc(
                    &runtime,
                    global_url.as_deref(),
                    "workspace.spaceAnalysis",
                    serde_json::Value::Null,
                    false,
                )
                .await
            }
            WorktreeAction::Cleanup {
                dry_run,
                max_age_days,
            } => {
                dispatch_rpc_with_timeout(
                    &runtime,
                    global_url.as_deref(),
                    "workspace.cleanup",
                    serde_json::json!({
                        "dryRun": dry_run,
                        "maxAgeDays": max_age_days
                    }),
                    false,
                    Duration::from_secs(60),
                )
                .await
            }
        },
        Commands::Search {
            workspace_id,
            query,
            regex,
            case_sensitive,
            max_results,
        } => {
            dispatch_rpc_with_timeout(
                &runtime,
                global_url.as_deref(),
                "workspace.search",
                serde_json::json!({
                    "workspaceId": workspace_id,
                    "query": query,
                    "caseSensitive": case_sensitive,
                    "regex": regex,
                    "maxResults": max_results,
                    "timeoutMs": 5000
                }),
                false,
                Duration::from_secs(60),
            )
            .await
        }
        Commands::Profile { action } => match action {
            ProfileAction::List => {
                dispatch_rpc(
                    &runtime,
                    global_url.as_deref(),
                    "profile.list",
                    serde_json::Value::Null,
                    false,
                )
                .await
            }
            ProfileAction::Create { id, name } => {
                dispatch_rpc(
                    &runtime,
                    global_url.as_deref(),
                    "profile.create",
                    serde_json::json!({ "id": id, "name": name }),
                    false,
                )
                .await
            }
            ProfileAction::Switch { id } => {
                dispatch_rpc(
                    &runtime,
                    global_url.as_deref(),
                    "profile.switch",
                    serde_json::json!({ "id": id }),
                    false,
                )
                .await
            }
        },
        Commands::Terminal { action } => {
            let url = global_url.clone();
            let requires_server = !matches!(
                action,
                TerminalAction::Ports
                    | TerminalAction::ImportTheme { .. }
                    | TerminalAction::DiscoverConfigs
                    | TerminalAction::ProxyList
                    | TerminalAction::ProxyRegister { .. }
                    | TerminalAction::ProxyUnregister { .. }
            );
            let http_timeout_secs = match &action {
                TerminalAction::Wait { timeout_ms, .. } => {
                    ((*timeout_ms).min(60_000) / 1000).saturating_add(10)
                }
                _ => 15,
            };
            let (method, params) = match action {
                TerminalAction::List => ("terminal.list", serde_json::Value::Null),
                TerminalAction::Create {
                    workspace_id,
                    cwd,
                    shell,
                    title,
                } => (
                    "terminal.create",
                    serde_json::json!({
                        "workspaceId": workspace_id,
                        "cwd": cwd,
                        "shell": shell,
                        "title": title,
                    }),
                ),
                TerminalAction::Send {
                    id,
                    data,
                    expected_fg_pgid,
                } => (
                    "terminal.write",
                    serde_json::json!({
                        "id": id,
                        "data": data,
                        "expectedFgPgid": expected_fg_pgid,
                    }),
                ),
                TerminalAction::Read {
                    id,
                    max_bytes,
                    strip_ansi,
                } => (
                    "terminal.read",
                    serde_json::json!({
                        "id": id,
                        "maxBytes": max_bytes,
                        "stripAnsi": strip_ansi,
                    }),
                ),
                TerminalAction::Wait {
                    id,
                    pattern,
                    exit,
                    timeout_ms,
                } => (
                    "terminal.wait",
                    serde_json::json!({
                        "id": id,
                        "pattern": pattern,
                        "waitForExit": exit,
                        "timeoutMs": timeout_ms,
                    }),
                ),
                TerminalAction::Stop { id } => ("terminal.kill", serde_json::json!({ "id": id })),
                TerminalAction::Resize { id, cols, rows } => (
                    "terminal.resize",
                    serde_json::json!({ "id": id, "cols": cols, "rows": rows }),
                ),
                TerminalAction::Ports => ("terminal.ports", serde_json::Value::Null),
                TerminalAction::ImportTheme { source, path } => (
                    "terminal.importTheme",
                    serde_json::json!({ "source": source, "path": path }),
                ),
                TerminalAction::DiscoverConfigs => {
                    ("terminal.discoverConfigs", serde_json::Value::Null)
                }
                TerminalAction::ProxyList => ("terminal.proxy.list", serde_json::Value::Null),
                TerminalAction::ProxyRegister {
                    label,
                    workspace_id,
                    target_port,
                } => (
                    "terminal.proxy.register",
                    serde_json::json!({
                        "label": label,
                        "workspaceId": workspace_id,
                        "targetPort": target_port
                    }),
                ),
                TerminalAction::ProxyUnregister {
                    label,
                    workspace_id,
                } => (
                    "terminal.proxy.unregister",
                    serde_json::json!({
                        "label": label,
                        "workspaceId": workspace_id
                    }),
                ),
                TerminalAction::ProxyStart { port } => {
                    ("terminal.proxy.start", serde_json::json!({ "port": port }))
                }
            };

            dispatch_rpc_with_timeout(
                &runtime,
                url.as_deref(),
                method,
                params,
                requires_server,
                Duration::from_secs(http_timeout_secs),
            )
            .await
        }
        Commands::Status => {
            let url_ref = global_url.as_deref();
            let info = match call_rpc_raw(
                &runtime,
                url_ref,
                "system.info",
                serde_json::Value::Null,
                false,
            )
            .await
            {
                Ok(v) => v,
                Err(err) => {
                    eprintln!("status error (system.info): {err}");
                    return ExitCode::FAILURE;
                }
            };
            let vault_status = match call_rpc_raw(
                &runtime,
                url_ref,
                "vault.status",
                serde_json::Value::Null,
                false,
            )
            .await
            {
                Ok(v) => v,
                Err(err) => {
                    eprintln!("status error (vault.status): {err}");
                    return ExitCode::FAILURE;
                }
            };
            let projects = match call_rpc_raw(
                &runtime,
                url_ref,
                "project.list",
                serde_json::Value::Null,
                false,
            )
            .await
            {
                Ok(v) => v.as_array().map(Vec::len).unwrap_or(0),
                Err(err) => {
                    eprintln!("status error (project.list): {err}");
                    return ExitCode::FAILURE;
                }
            };
            let workspaces = match call_rpc_raw(
                &runtime,
                url_ref,
                "workspace.list",
                serde_json::Value::Null,
                false,
            )
            .await
            {
                Ok(v) => v.as_array().map(Vec::len).unwrap_or(0),
                Err(err) => {
                    eprintln!("status error (workspace.list): {err}");
                    return ExitCode::FAILURE;
                }
            };
            print_json(&serde_json::json!({
                "app": info.get("appName"),
                "version": info.get("appVersion"),
                "channel": info.get("channel"),
                "instanceDir": info.get("instanceDir"),
                "projects": projects,
                "workspaces": workspaces,
                "vault": vault_status,
            }))
        }
        Commands::AgentContext => {
            let url_ref = global_url.as_deref();
            let info = match call_rpc_raw(
                &runtime,
                url_ref,
                "system.info",
                serde_json::Value::Null,
                false,
            )
            .await
            {
                Ok(v) => v,
                Err(err) => {
                    eprintln!("agent-context error (system.info): {err}");
                    return ExitCode::FAILURE;
                }
            };
            let vault_status = match call_rpc_raw(
                &runtime,
                url_ref,
                "vault.status",
                serde_json::Value::Null,
                false,
            )
            .await
            {
                Ok(v) => v,
                Err(err) => {
                    eprintln!("agent-context error (vault.status): {err}");
                    return ExitCode::FAILURE;
                }
            };
            print_json(&serde_json::json!({
                "channel": info.get("channel"),
                "instanceDir": info.get("instanceDir"),
                "workspaceId": std::env::var("HARPIA_WORKSPACE_ID").ok(),
                "terminalId": std::env::var("HARPIA_TERMINAL_ID").ok(),
                "serverUrl": global_url,
                "vault": vault_status,
            }))
        }
        Commands::File { action } => handle_file(&runtime, global_url.as_deref(), action).await,
        Commands::Git { action } => handle_git(&runtime, global_url.as_deref(), action).await,
        Commands::Agent { action } => handle_agent(&runtime, global_url.as_deref(), action).await,
        Commands::Account { action } => {
            handle_account(&runtime, global_url.as_deref(), action).await
        }
        Commands::Chat { action } => handle_chat(&runtime, global_url.as_deref(), action).await,
        Commands::Artifacts { action } => {
            handle_artifacts(&runtime, global_url.as_deref(), action).await
        }
        Commands::Cli { action } => handle_cli_vault(&runtime, global_url.as_deref(), action).await,
        Commands::Secrets { action } => {
            handle_secrets(&runtime, global_url.as_deref(), action).await
        }
        Commands::Keys { action } => handle_keys(&runtime, global_url.as_deref(), action).await,
        Commands::Shield { action } => handle_shield(&runtime, global_url.as_deref(), action).await,
        Commands::Sudo { action } => handle_sudo(&runtime, global_url.as_deref(), action).await,
        Commands::Audit { action } => handle_audit(&runtime, global_url.as_deref(), action).await,
        Commands::Orchestration { action } => {
            handle_orchestration(&runtime, global_url.as_deref(), action).await
        }
        Commands::Bot { action } => handle_bot(&runtime, global_url.as_deref(), action).await,
        Commands::Automations { action } => {
            handle_automation(&runtime, global_url.as_deref(), action).await
        }
        Commands::Connectors { action } => {
            handle_connector(&runtime, global_url.as_deref(), action).await
        }
        Commands::Rules { action } => handle_rules(&runtime, global_url.as_deref(), action).await,
        Commands::Memory { action } => handle_memory(&runtime, global_url.as_deref(), action).await,
        Commands::Skills { action } => handle_skills(&runtime, global_url.as_deref(), action).await,
        Commands::Mcp { action } => handle_mcp(&runtime, global_url.as_deref(), action).await,
        Commands::Plugin { action } => handle_plugin(&runtime, global_url.as_deref(), action).await,
        Commands::Host { action } => handle_host(&runtime, global_url.as_deref(), action).await,
        Commands::Pair { action } => handle_pair(&runtime, global_url.as_deref(), action).await,
        Commands::Vm { action } => handle_vm(&runtime, global_url.as_deref(), action).await,
        Commands::Browser { action } => {
            handle_browser(&runtime, global_url.as_deref(), action).await
        }
        Commands::Emulator { action } => {
            handle_emulator(&runtime, global_url.as_deref(), action).await
        }
        Commands::Computer { action } => {
            handle_computer(&runtime, global_url.as_deref(), action).await
        }
        Commands::Policy { action } => handle_policy(&runtime, global_url.as_deref(), action).await,
        Commands::Collab { action } => handle_collab(&runtime, global_url.as_deref(), action).await,
        Commands::Studio { action } => handle_studio(&runtime, global_url.as_deref(), action).await,
        Commands::Hub { action } => match action {
            HubCliAction::Serve {
                host,
                port,
                name,
                data_dir,
                public_url,
            } => {
                let dir = data_dir.unwrap_or_else(|| {
                    resolve_instance_dir(harpia_protocol::AppChannel::from_env()).join("hub-server")
                });
                let bind_addr = SocketAddr::new(host, port);
                match harpia_hub::start_hub_server(
                    harpia_hub::HubServerConfig {
                        data_dir: dir.clone(),
                        hub_name: name,
                        bind_addr,
                        public_url,
                    },
                    async {
                        let _ = tokio::signal::ctrl_c().await;
                    },
                )
                .await
                {
                    Ok((bound, state, handle)) => {
                        if let Ok(info) = state.auth.server_info(0) {
                            println!(
                                "Harpia Hub Server \"{}\" listening on http://{bound}",
                                info.name
                            );
                            if let Some(pub_url) = info.public_url {
                                println!("Public URL: {pub_url}");
                            }
                            println!("Data dir: {}", dir.display());
                        }
                        match handle.await {
                            Ok(Ok(())) => ExitCode::SUCCESS,
                            Ok(Err(err)) => {
                                eprintln!("harpia hub serve failed: {err}");
                                ExitCode::FAILURE
                            }
                            Err(err) => {
                                eprintln!("harpia hub serve task failed: {err}");
                                ExitCode::FAILURE
                            }
                        }
                    }
                    Err(err) => {
                        eprintln!("failed to start Harpia Hub Server: {err}");
                        ExitCode::FAILURE
                    }
                }
            }
            HubCliAction::Tunnels { port } => {
                let detected = harpia_hub::detect_tunnels(port);
                print_json(&detected)
            }
        },
        Commands::Ui { action } => handle_ui(&runtime, global_url.as_deref(), action).await,
        Commands::Settings { action } => {
            handle_settings(&runtime, global_url.as_deref(), action).await
        }
        Commands::Control { action } => {
            handle_control(&runtime, global_url.as_deref(), action).await
        }
        Commands::Telemetry { action } => {
            handle_telemetry(&runtime, global_url.as_deref(), action).await
        }
        Commands::Diagnostics { action } => {
            handle_diagnostics(&runtime, global_url.as_deref(), action).await
        }
        Commands::Rpc {
            method,
            params,
            wait,
            timeout_ms,
        } => {
            handle_control(
                &runtime,
                global_url.as_deref(),
                ControlAction::Call {
                    method,
                    params,
                    grant: cli.grant,
                    wait,
                    timeout_ms,
                },
            )
            .await
        }
        Commands::Doctor { bundle } => {
            let method = if bundle {
                "diagnostics.bundle.export"
            } else {
                "diagnostics.doctor"
            };
            match call_rpc_raw(
                &runtime,
                global_url.as_deref(),
                method,
                serde_json::Value::Null,
                false,
            )
            .await
            {
                Ok(val) => {
                    let code = print_json(&val);
                    if code != ExitCode::SUCCESS {
                        return code;
                    }
                    let healthy = if bundle {
                        val.get("report")
                            .and_then(|r| r.get("healthy"))
                            .and_then(|h| h.as_bool())
                            .unwrap_or(false)
                    } else {
                        val.get("healthy")
                            .and_then(|h| h.as_bool())
                            .unwrap_or(false)
                    };
                    if healthy {
                        ExitCode::SUCCESS
                    } else {
                        ExitCode::FAILURE
                    }
                }
                Err(err) => {
                    eprintln!("doctor failed: {err}");
                    ExitCode::FAILURE
                }
            }
        }
        Commands::Stats => {
            dispatch_rpc(
                &runtime,
                global_url.as_deref(),
                "stats.summary",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        Commands::Usage => {
            dispatch_rpc(
                &runtime,
                global_url.as_deref(),
                "usage.summary",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        Commands::Ratelimits => {
            dispatch_rpc(
                &runtime,
                global_url.as_deref(),
                "ratelimit.status",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        Commands::Ports => {
            dispatch_rpc(
                &runtime,
                global_url.as_deref(),
                "terminal.ports",
                serde_json::Value::Null,
                false,
            )
            .await
        }
        Commands::SessionsSearch {
            query,
            provider,
            limit,
        } => {
            dispatch_rpc(
                &runtime,
                global_url.as_deref(),
                "vault.sessions.search",
                serde_json::json!({
                    "query": query,
                    "provider": provider,
                    "limit": limit,
                }),
                false,
            )
            .await
        }
        Commands::ServeServiceSpec { bind } => {
            dispatch_rpc(
                &runtime,
                global_url.as_deref(),
                "serve.service.spec",
                serde_json::json!({ "bind": bind }),
                false,
            )
            .await
        }
    }
}

const MAX_CLI_RPC_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_CLI_HTTP_ERROR_SNIPPET_BYTES: usize = 512;

/// Validates `--url` / `HARPIA_SERVER_URL`:
/// - Allows only `http` / `https` schemes with no embedded userinfo, query, or fragment
/// - Rejects cleartext `http://` to non-loopback hosts (prevents accidental secret leakage / SSRF)
pub(crate) fn validate_rpc_endpoint(base: &str) -> Result<String, String> {
    let parsed = reqwest::Url::parse(base.trim())
        .map_err(|e| format!("invalid server URL '{base}': {e}"))?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return Err(format!("unsupported server URL scheme '{scheme}'"));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("server URL must not contain embedded credentials".to_owned());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("server URL must not contain query or fragment".to_owned());
    }
    if parsed.path() != "/" && !parsed.path().is_empty() {
        return Err("server URL must be a base origin without a path".to_owned());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| format!("server URL '{base}' is missing a host"))?;
    let is_loopback = host.eq_ignore_ascii_case("localhost")
        || host == "127.0.0.1"
        || host == "::1"
        || host == "[::1]";
    if scheme == "http" && !is_loopback {
        return Err(format!(
            "refusing cleartext http:// to non-loopback host '{host}' (use https:// or loopback)"
        ));
    }
    let origin = parsed.origin().ascii_serialization();
    Ok(format!("{origin}/api/rpc"))
}

pub(crate) async fn send_http_rpc(endpoint: &str, req: &RpcRequest) -> Result<RpcResponse, String> {
    send_http_rpc_with_timeout(endpoint, req, Duration::from_secs(15)).await
}

async fn read_bounded_body(
    mut res: reqwest::Response,
    max_bytes: usize,
    truncate_on_limit: bool,
) -> Result<Vec<u8>, String> {
    if !truncate_on_limit
        && let Some(declared) = res.content_length()
        && u64::try_from(max_bytes).is_ok_and(|limit| declared > limit)
    {
        return Err(format!(
            "RPC response exceeded {} MiB safety limit",
            max_bytes / (1024 * 1024)
        ));
    }
    let mut out = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|e| e.to_string())? {
        if out.len().saturating_add(chunk.len()) > max_bytes {
            if truncate_on_limit {
                let remaining = max_bytes.saturating_sub(out.len());
                out.extend_from_slice(&chunk[..remaining]);
                break;
            }
            return Err(format!(
                "RPC response exceeded {} MiB safety limit",
                max_bytes / (1024 * 1024)
            ));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

pub(crate) async fn send_http_rpc_with_timeout(
    endpoint: &str,
    req: &RpcRequest,
    timeout: Duration,
) -> Result<RpcResponse, String> {
    let env_caller = std::env::var("HARPIA_CALLER").ok();
    send_http_rpc_with_auth(endpoint, req, timeout, None, env_caller.as_deref(), None).await
}

pub(crate) async fn send_http_rpc_with_auth(
    endpoint: &str,
    req: &RpcRequest,
    timeout: Duration,
    bearer_token: Option<&str>,
    caller_tag: Option<&str>,
    agent_name: Option<&str>,
) -> Result<RpcResponse, String> {
    let client = reqwest::Client::builder()
        .timeout(timeout)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;
    let mut builder = client.post(endpoint).json(req);
    if let Some(tag) = caller_tag {
        builder = builder.header("X-Harpia-Caller", tag);
    }
    if let Some(tok) = bearer_token {
        builder = builder.bearer_auth(tok);
    } else if let Ok(tok) = std::env::var("HARPIA_AUTH_TOKEN") {
        let trimmed = tok.trim();
        if !trimmed.is_empty() {
            builder = builder.bearer_auth(trimmed);
        }
    }
    if let Some(name) = agent_name {
        builder = builder.header("X-Harpia-Agent", name);
    }
    let res = builder.send().await.map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        let status = res.status();
        let bytes = read_bounded_body(res, MAX_CLI_HTTP_ERROR_SNIPPET_BYTES, true)
            .await
            .unwrap_or_default();
        let snippet = String::from_utf8_lossy(&bytes);
        return Err(format!("HTTP {status}: {snippet}"));
    }
    let body = read_bounded_body(res, MAX_CLI_RPC_RESPONSE_BYTES, false).await?;
    serde_json::from_slice::<RpcResponse>(&body).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_rpc_endpoint_allows_loopback_and_https_and_rejects_unsafe_urls() {
        assert_eq!(
            validate_rpc_endpoint("http://127.0.0.1:4173")
                .ok()
                .as_deref(),
            Some("http://127.0.0.1:4173/api/rpc")
        );
        assert_eq!(
            validate_rpc_endpoint("http://localhost:4173/")
                .ok()
                .as_deref(),
            Some("http://localhost:4173/api/rpc")
        );
        assert_eq!(
            validate_rpc_endpoint("http://[::1]:4173").ok().as_deref(),
            Some("http://[::1]:4173/api/rpc")
        );
        assert_eq!(
            validate_rpc_endpoint("https://harpia.example.com:8443")
                .ok()
                .as_deref(),
            Some("https://harpia.example.com:8443/api/rpc")
        );

        assert!(validate_rpc_endpoint("").is_err());
        assert!(validate_rpc_endpoint("http://example.com").is_err());
        assert!(validate_rpc_endpoint("http://127.0.0.1.evil.com").is_err());
        assert!(validate_rpc_endpoint("https://user:pass@harpia.example.com").is_err());
        assert!(validate_rpc_endpoint("http://127.0.0.1:4173/custom").is_err());
        assert!(validate_rpc_endpoint("http://127.0.0.1:4173?foo=bar").is_err());
        assert!(validate_rpc_endpoint("http://127.0.0.1:4173#frag").is_err());
        assert!(validate_rpc_endpoint("ftp://127.0.0.1:21").is_err());
    }

    #[test]
    fn cli_parser_supports_double_dash_passthrough_hyphen_values_and_secret_conflicts() {
        let parsed = Cli::try_parse_from([
            "harpia", "cli", "classify", "gh", "--", "pr", "list", "--state", "open",
        ]);
        assert!(parsed.is_ok());

        let hyphen_md = Cli::try_parse_from([
            "harpia",
            "file",
            "write",
            "ws-1",
            "README.md",
            "--content",
            "---title---",
        ]);
        assert!(hyphen_md.is_ok());

        let conflict = Cli::try_parse_from([
            "harpia",
            "secrets",
            "set",
            "API_TOKEN",
            "--value",
            "abc",
            "--value-stdin",
        ]);
        assert!(conflict.is_err());

        let key_conflict = Cli::try_parse_from([
            "harpia",
            "keys",
            "add",
            "openai",
            "OPENAI_API_KEY",
            "--host",
            "api.openai.com",
            "--secret-value",
            "abc",
            "--secret-value-stdin",
        ]);
        assert!(key_conflict.is_err());
    }

    #[test]
    fn cli_parser_covers_all_expanded_domain_subcommands_and_global_flags() {
        let valid_cases: &[&[&str]] = &[
            &[
                "harpia",
                "--grant",
                "grt-1",
                "--agent-name",
                "codex",
                "project",
                "update",
                "p-1",
                "--name",
                "Core",
            ],
            &["harpia", "project", "upgrade-to-git", "p-1"],
            &[
                "harpia", "worktree", "update", "ws-1", "--emoji", "rocket", "--pinned", "true",
            ],
            &["harpia", "worktree", "members", "ws-1"],
            &["harpia", "worktree", "space-analysis"],
            &[
                "harpia", "terminal", "resize", "t-1", "--cols", "120", "--rows", "40",
            ],
            &["harpia", "terminal", "discover-configs"],
            &["harpia", "terminal", "proxy-list"],
            &["harpia", "file", "stat", "ws-1", "Cargo.toml"],
            &["harpia", "file", "mkdir", "ws-1", "src/new"],
            &["harpia", "file", "rename", "ws-1", "a.txt", "b.txt"],
            &["harpia", "file", "copy", "ws-1", "a.txt", "c.txt"],
            &["harpia", "file", "delete", "ws-1", "c.txt"],
            &["harpia", "git", "branches", "ws-1"],
            &[
                "harpia",
                "git",
                "branch-create",
                "ws-1",
                "feat/cli",
                "--checkout",
            ],
            &["harpia", "git", "checkout", "ws-1", "main"],
            &["harpia", "git", "push", "ws-1", "--set-upstream"],
            &["harpia", "git", "upstream-status", "ws-1"],
            &["harpia", "git", "commit-diff", "ws-1", "HEAD"],
            &["harpia", "agent", "acp-dialects"],
            &["harpia", "chat", "active-runs"],
            &["harpia", "chat", "queue-list", "sess-1"],
            &[
                "harpia",
                "secrets",
                "request",
                "STRIPE_KEY",
                "--reason",
                "Local webhook",
            ],
            &["harpia", "shield", "keychain-status"],
            &["harpia", "orchestration", "coordinator-step"],
            &[
                "harpia",
                "bot",
                "group-create",
                "reviewers",
                "--member",
                "b-1",
            ],
            &[
                "harpia",
                "automations",
                "trigger-event",
                "pr_opened",
                "--text",
                "PR #1",
            ],
            &["harpia", "connectors", "issue-list", "cfg-1"],
            &["harpia", "mcp", "bridge-spec", "claude-code"],
            &["harpia", "host", "parse-config"],
            &[
                "harpia",
                "pair",
                "check-allowlist",
                "mobile-companion",
                "workspace.list",
            ],
            &[
                "harpia",
                "ui",
                "app-rail",
                "--visible",
                "true",
                "--wait-ack",
            ],
            &["harpia", "ui", "palette", "--mode", "commands"],
            &["harpia", "ui", "persisted-get", "layout"],
            &["harpia", "telemetry", "query", "--limit", "25"],
            &["harpia", "telemetry", "snapshot"],
            &["harpia", "diagnostics", "bridges"],
            &["harpia", "diagnostics", "footprint"],
            &["harpia", "rpc", "system.info", "--params", "{}"],
        ];
        for argv in valid_cases {
            let res = Cli::try_parse_from(*argv);
            assert!(res.is_ok(), "failed to parse {:?}: {:?}", argv, res.err());
        }
    }
}
