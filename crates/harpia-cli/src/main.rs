use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use clap::{Parser, Subcommand};
use harpia_core::{HarpiaRuntime, resolve_instance_dir};
use harpia_protocol::{
    AddProjectParams, AppChannel, CreateWorkspaceParams, RpcRequest, RpcResponse,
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
                ProjectAction::Add { path, name } => {
                    match wm.add_project(AddProjectParams {
                        root_path: path,
                        name,
                        icon: None,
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
            }
        }
    }
}

async fn send_http_rpc(endpoint: &str, req: &RpcRequest) -> Result<RpcResponse, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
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
