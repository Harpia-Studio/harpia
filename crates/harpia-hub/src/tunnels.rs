use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::process::Command;
use std::time::Duration;

use harpia_protocol::{HubTunnelCandidate, HubTunnelDetectionResult};

/// Detects Tailscale and ngrok installations / active tunnels on the local machine
/// so users hosting Harpia Hub Server locally can expose it cleanly in one click.
pub fn detect_tunnels(port: u16) -> HubTunnelDetectionResult {
    let mut candidates = Vec::new();
    let tailscale_installed = detect_tailscale(port, &mut candidates);
    let ngrok_installed = detect_ngrok(port, &mut candidates);

    HubTunnelDetectionResult {
        tailscale_installed,
        ngrok_installed,
        candidates,
    }
}

fn command_exists(bin: &str) -> bool {
    Command::new(bin)
        .arg("--version")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

fn detect_tailscale(port: u16, candidates: &mut Vec<HubTunnelCandidate>) -> bool {
    let output = Command::new("tailscale")
        .args(["status", "--json"])
        .output();
    let Ok(out) = output else {
        return false;
    };
    if !out.status.success() {
        return command_exists("tailscale");
    }

    if let Ok(json) = serde_json::from_slice::<serde_json::Value>(&out.stdout)
        && let Some(self_node) = json.get("Self")
    {
        if let Some(dns_raw) = self_node.get("DNSName").and_then(|v| v.as_str()) {
            let dns = dns_raw.trim_end_matches('.');
            if !dns.is_empty() {
                candidates.push(HubTunnelCandidate {
                    provider: "tailscale".to_owned(),
                    label: "Tailscale MagicDNS (Private Tailnet)".to_owned(),
                    url: format!("http://{dns}:{port}"),
                    active: true,
                    hint: format!("Private to your Tailnet, or run: tailscale funnel {port}"),
                });
                candidates.push(HubTunnelCandidate {
                    provider: "tailscale-funnel".to_owned(),
                    label: "Tailscale Funnel (Public HTTPS)".to_owned(),
                    url: format!("https://{dns}"),
                    active: false,
                    hint: format!("Run: tailscale funnel {port}"),
                });
            }
        }
        if let Some(ips) = self_node.get("TailscaleIPs").and_then(|v| v.as_array())
            && let Some(ipv4) = ips
                .iter()
                .filter_map(|v| v.as_str())
                .find(|ip| !ip.contains(':'))
        {
            candidates.push(HubTunnelCandidate {
                provider: "tailscale-ip".to_owned(),
                label: "Tailscale IPv4".to_owned(),
                url: format!("http://{ipv4}:{port}"),
                active: true,
                hint: "Reachable by teammates on the same Tailnet".to_owned(),
            });
        }
    }
    true
}

fn detect_ngrok(port: u16, candidates: &mut Vec<HubTunnelCandidate>) -> bool {
    let installed = command_exists("ngrok");
    let addr: SocketAddr = ([127, 0, 0, 1], 4040).into();
    if let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(250)) {
        let _ = stream.set_read_timeout(Some(Duration::from_millis(350)));
        let _ = stream.set_write_timeout(Some(Duration::from_millis(250)));
        let req = "GET /api/tunnels HTTP/1.1\r\nHost: 127.0.0.1:4040\r\nConnection: close\r\n\r\n";
        if stream.write_all(req.as_bytes()).is_ok() {
            let mut raw = Vec::new();
            let _ = stream.take(65_536).read_to_end(&mut raw);
            if let Ok(text) = String::from_utf8(raw)
                && let Some((_, body)) = text.split_once("\r\n\r\n")
                && let Ok(json) = serde_json::from_str::<serde_json::Value>(body)
                && let Some(tunnels) = json.get("tunnels").and_then(|v| v.as_array())
            {
                let port_suffix = format!(":{port}");
                for tunnel in tunnels {
                    let Some(pub_url) = tunnel.get("public_url").and_then(|v| v.as_str()) else {
                        continue;
                    };
                    if !pub_url.starts_with("https://") {
                        continue;
                    }
                    let target_addr = tunnel
                        .get("config")
                        .and_then(|c| c.get("addr"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let matches_port =
                        target_addr.ends_with(&port_suffix) || target_addr == port.to_string();
                    candidates.push(HubTunnelCandidate {
                        provider: "ngrok".to_owned(),
                        label: if matches_port {
                            format!("ngrok Active Tunnel (port {port})")
                        } else {
                            "ngrok Active Tunnel".to_owned()
                        },
                        url: pub_url.trim_end_matches('/').to_owned(),
                        active: true,
                        hint: format!("Forwarding {target_addr}"),
                    });
                }
            }
        }
    }
    installed
}
