use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::process::ExitCode;

use clap::Parser;
use harpia_hub::{DEFAULT_HUB_PORT, HubServerConfig, start_hub_server};

#[derive(Debug, Parser)]
#[command(
    name = "harpia-hub",
    version,
    about = "Harpia Hub Server: lightweight cross-platform team collaboration & sync server"
)]
struct HubCli {
    /// Interface IP to bind (use 0.0.0.0 to accept LAN/VPN/tunnel connections, or 127.0.0.1 for local-only)
    #[arg(long, default_value = "127.0.0.1", env = "HARPIA_HUB_HOST")]
    host: IpAddr,
    /// TCP port to listen on
    #[arg(long, default_value_t = DEFAULT_HUB_PORT, env = "HARPIA_HUB_PORT")]
    port: u16,
    /// Display name of this Harpia Hub
    #[arg(long, default_value = "Harpia Hub", env = "HARPIA_HUB_NAME")]
    name: String,
    /// Directory where hub.db and collab.db are stored
    #[arg(long, env = "HARPIA_HUB_DATA_DIR")]
    data_dir: Option<PathBuf>,
    /// Public URL (e.g. https://hub.example.com, Tailscale Funnel URL, or ngrok HTTPS URL)
    #[arg(long, env = "HARPIA_HUB_PUBLIC_URL")]
    public_url: Option<String>,
}

fn default_hub_data_dir() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("harpia-hub")
}

#[tokio::main]
async fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let cli = HubCli::parse();
    let data_dir = cli.data_dir.unwrap_or_else(default_hub_data_dir);
    let bind_addr = SocketAddr::new(cli.host, cli.port);

    let (bound, state, handle) = match start_hub_server(
        HubServerConfig {
            data_dir: data_dir.clone(),
            hub_name: cli.name,
            bind_addr,
            public_url: cli.public_url,
        },
        async {
            let _ = tokio::signal::ctrl_c().await;
        },
    )
    .await
    {
        Ok(res) => res,
        Err(err) => {
            eprintln!("failed to start Harpia Hub Server: {err}");
            return ExitCode::FAILURE;
        }
    };

    if let Ok(info) = state.auth.server_info(0) {
        println!(
            "Harpia Hub Server \"{}\" listening on http://{bound}",
            info.name
        );
        if let Some(pub_url) = info.public_url {
            println!("Public URL: {pub_url}");
        }
        println!("Data dir: {}", data_dir.display());
        if info.needs_setup {
            println!(
                "Status: Ready for first-time Owner setup (connect from Harpia Desktop to claim Owner)."
            );
        }
    }

    match handle.await {
        Ok(Ok(())) => ExitCode::SUCCESS,
        Ok(Err(err)) => {
            eprintln!("harpia-hub exited with error: {err}");
            ExitCode::FAILURE
        }
        Err(err) => {
            eprintln!("harpia-hub task failed: {err}");
            ExitCode::FAILURE
        }
    }
}
