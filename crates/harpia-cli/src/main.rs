use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use clap::{Parser, Subcommand};
use harpia_core::profiles::ProfileRegistry;
use harpia_core::{HarpiaRuntime, resolve_instance_dir};
use harpia_protocol::{
    AddProjectParams, AppChannel, CleanupRunParams, CreateMultiWorkspaceParams,
    CreateWorkspaceParams, RpcRequest, RpcResponse, SearchParams,
};

#[derive(Debug, Parser)]
#[command(
    name = "harpia",
    version,
    about = "Harpia Studio CLI: Rust-powered Agent Development Environment"
)]
struct Cli {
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
        /// Optional base URL of a running `harpia serve` instance (e.g. http://127.0.0.1:4173)
        #[arg(long)]
        url: Option<String>,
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
        /// Base URL of a running `harpia serve` instance (e.g. http://127.0.0.1:4173)
        #[arg(long, env = "HARPIA_SERVER_URL")]
        url: Option<String>,
        #[command(subcommand)]
        action: TerminalAction,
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
    /// Discover listening TCP ports attributed to active terminals
    Ports,
    /// Import a Ghostty, Kitty, or Warp terminal theme/config file
    ImportTheme {
        /// Source format: ghostty, kitty, or warp
        source: String,
        /// Path to config/theme file
        path: String,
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

fn print_json<T: serde::Serialize>(val: &T) -> ExitCode {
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

#[tokio::main]
async fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let cli = Cli::parse();
    let runtime = Arc::new(HarpiaRuntime::from_env());

    match cli.command {
        Commands::Info { json } => {
            let info = runtime.system_info();
            if json {
                return print_json(&info);
            }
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
        Commands::Ping { message, url } => {
            let req = RpcRequest {
                id: "cli-ping-1".to_owned(),
                method: "system.ping".to_owned(),
                params: serde_json::json!({ "message": message }),
                target: None,
            };

            let resp = if let Some(base_url) = url {
                let endpoint = format!("{}/api/rpc", base_url.trim_end_matches('/'));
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
        Commands::Project { action } => {
            let wm = match runtime.workspaces() {
                Ok(wm) => wm,
                Err(err) => {
                    eprintln!("failed to open workspace store: {err}");
                    return ExitCode::FAILURE;
                }
            };
            match action {
                ProjectAction::List => match wm.list_projects() {
                    Ok(list) => print_json(&list),
                    Err(err) => {
                        eprintln!("{err}");
                        ExitCode::FAILURE
                    }
                },
                ProjectAction::Add { path, name, group } => {
                    match wm.add_project(AddProjectParams {
                        root_path: path,
                        name,
                        icon: None,
                        group_name: group,
                    }) {
                        Ok(proj) => print_json(&proj),
                        Err(err) => {
                            eprintln!("{err}");
                            ExitCode::FAILURE
                        }
                    }
                }
                ProjectAction::Rm { id } => match wm.remove_project(&id) {
                    Ok(removed) => print_json(&serde_json::json!({ "removed": removed })),
                    Err(err) => {
                        eprintln!("{err}");
                        ExitCode::FAILURE
                    }
                },
            }
        }
        Commands::Worktree { action } => {
            let wm = match runtime.workspaces() {
                Ok(wm) => wm,
                Err(err) => {
                    eprintln!("failed to open workspace store: {err}");
                    return ExitCode::FAILURE;
                }
            };
            match action {
                WorktreeAction::List { deleted } => {
                    let res = if deleted {
                        wm.list_deleted_workspaces()
                    } else {
                        wm.list_workspaces(false)
                    };
                    match res {
                        Ok(list) => print_json(&list),
                        Err(err) => {
                            eprintln!("{err}");
                            ExitCode::FAILURE
                        }
                    }
                }
                WorktreeAction::Create {
                    project_id,
                    name,
                    branch,
                    base,
                    sparse,
                    allow_hooks,
                } => match wm.create_workspace(CreateWorkspaceParams {
                    project_id,
                    name,
                    branch,
                    base_ref: base,
                    parent_workspace_id: None,
                    emoji: None,
                    sparse_paths: if sparse.is_empty() {
                        None
                    } else {
                        Some(sparse)
                    },
                    allow_hooks: Some(allow_hooks),
                }) {
                    Ok(ws) => print_json(&ws),
                    Err(err) => {
                        eprintln!("{err}");
                        ExitCode::FAILURE
                    }
                },
                WorktreeAction::Status { id } => match wm.workspace_git_status(&id) {
                    Ok(st) => print_json(&st),
                    Err(err) => {
                        eprintln!("{err}");
                        ExitCode::FAILURE
                    }
                },
                WorktreeAction::Sleep { id, wake } => match wm.set_sleeping(&id, !wake) {
                    Ok(ws) => print_json(&ws),
                    Err(err) => {
                        eprintln!("{err}");
                        ExitCode::FAILURE
                    }
                },
                WorktreeAction::Archive { id } => match wm.archive_workspace(&id) {
                    Ok(ws) => print_json(&ws),
                    Err(err) => {
                        eprintln!("{err}");
                        ExitCode::FAILURE
                    }
                },
                WorktreeAction::Restore { id } => match wm.restore_workspace(&id) {
                    Ok(ws) => print_json(&ws),
                    Err(err) => {
                        eprintln!("{err}");
                        ExitCode::FAILURE
                    }
                },
                WorktreeAction::Rm { id, force } => match wm.delete_workspace_permanent(&id, force)
                {
                    Ok(removed) => print_json(&serde_json::json!({ "removed": removed })),
                    Err(err) => {
                        eprintln!("{err}");
                        ExitCode::FAILURE
                    }
                },
                WorktreeAction::CreateMulti {
                    project_id,
                    name,
                    repos,
                    branch,
                    symlinks,
                } => match wm.create_multi_workspace(CreateMultiWorkspaceParams {
                    project_id,
                    name,
                    member_repo_paths: repos,
                    branch,
                    base_ref: None,
                    emoji: None,
                    use_symlinks: Some(symlinks),
                }) {
                    Ok((ws, members)) => {
                        print_json(&serde_json::json!({ "workspace": ws, "members": members }))
                    }
                    Err(err) => {
                        eprintln!("{err}");
                        ExitCode::FAILURE
                    }
                },
                WorktreeAction::Cleanup {
                    dry_run,
                    max_age_days,
                } => match wm.run_cleanup(CleanupRunParams {
                    dry_run: Some(dry_run),
                    max_age_days,
                }) {
                    Ok(report) => print_json(&report),
                    Err(err) => {
                        eprintln!("{err}");
                        ExitCode::FAILURE
                    }
                },
            }
        }
        Commands::Search {
            workspace_id,
            query,
            regex,
            case_sensitive,
            max_results,
        } => {
            let wm = match runtime.workspaces() {
                Ok(wm) => wm,
                Err(err) => {
                    eprintln!("failed to open workspace store: {err}");
                    return ExitCode::FAILURE;
                }
            };
            match wm.search_workspace(SearchParams {
                workspace_id,
                query,
                case_sensitive: Some(case_sensitive),
                regex: Some(regex),
                max_results: Some(max_results),
                timeout_ms: Some(5_000),
            }) {
                Ok(res) => print_json(&res),
                Err(err) => {
                    eprintln!("{err}");
                    ExitCode::FAILURE
                }
            }
        }
        Commands::Profile { action } => {
            let reg = ProfileRegistry::new(runtime.instance_dir().clone());
            match action {
                ProfileAction::List => match reg.load_index() {
                    Ok(idx) => print_json(&idx),
                    Err(err) => {
                        eprintln!("{err}");
                        ExitCode::FAILURE
                    }
                },
                ProfileAction::Create { id, name } => {
                    let display = name.unwrap_or_else(|| id.clone());
                    match reg.create_profile(&id, &display) {
                        Ok(entry) => print_json(&entry),
                        Err(err) => {
                            eprintln!("{err}");
                            ExitCode::FAILURE
                        }
                    }
                }
                ProfileAction::Switch { id } => match reg.switch_profile(&id) {
                    Ok(idx) => print_json(&idx),
                    Err(err) => {
                        eprintln!("{err}");
                        ExitCode::FAILURE
                    }
                },
            }
        }
        Commands::Terminal { url, action } => {
            let requires_server = !matches!(
                action,
                TerminalAction::Ports | TerminalAction::ImportTheme { .. }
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
                TerminalAction::Ports => ("terminal.ports", serde_json::Value::Null),
                TerminalAction::ImportTheme { source, path } => (
                    "terminal.importTheme",
                    serde_json::json!({ "source": source, "path": path }),
                ),
            };

            let req = RpcRequest {
                id: "cli-terminal".to_owned(),
                method: method.to_owned(),
                params,
                target: None,
            };

            let resp = if let Some(base) = url {
                let endpoint = format!("{}/api/rpc", base.trim_end_matches('/'));
                match send_http_rpc_with_timeout(
                    &endpoint,
                    &req,
                    std::time::Duration::from_secs(http_timeout_secs),
                )
                .await
                {
                    Ok(r) => r,
                    Err(err) => {
                        eprintln!("failed to reach {endpoint}: {err}");
                        return ExitCode::FAILURE;
                    }
                }
            } else if requires_server {
                eprintln!(
                    "live terminal commands require a running server: pass --url http://127.0.0.1:<port> or set HARPIA_SERVER_URL"
                );
                return ExitCode::FAILURE;
            } else {
                runtime.handle_rpc(req)
            };

            if resp.ok {
                print_json(&resp.result.unwrap_or(serde_json::Value::Null))
            } else {
                eprintln!(
                    "{}",
                    resp.error
                        .map(|e| e.message)
                        .unwrap_or_else(|| "terminal command failed".to_owned())
                );
                ExitCode::FAILURE
            }
        }
    }
}

async fn send_http_rpc(endpoint: &str, req: &RpcRequest) -> Result<RpcResponse, String> {
    send_http_rpc_with_timeout(endpoint, req, std::time::Duration::from_secs(15)).await
}

async fn send_http_rpc_with_timeout(
    endpoint: &str,
    req: &RpcRequest,
    timeout: std::time::Duration,
) -> Result<RpcResponse, String> {
    let client = reqwest::Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;
    let res = client
        .post(endpoint)
        .json(req)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        let status = res.status();
        let bytes = res.bytes().await.unwrap_or_default();
        let snippet = String::from_utf8_lossy(&bytes[..bytes.len().min(512)]);
        return Err(format!("HTTP {status}: {snippet}"));
    }
    res.json::<RpcResponse>().await.map_err(|e| e.to_string())
}
