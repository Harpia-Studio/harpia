use std::path::Path;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedSshConfigHost {
    pub alias: String,
    pub hostname: Option<String>,
    pub user: Option<String>,
    pub port: Option<u16>,
    pub identity_file: Option<String>,
}

/// Parses OpenSSH `~/.ssh/config` entries (skipping wildcard `*` blocks).
pub fn parse_ssh_config(raw: &str) -> Vec<ParsedSshConfigHost> {
    let mut hosts = Vec::new();
    let mut current: Option<ParsedSshConfigHost> = None;

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.splitn(2, |c: char| c.is_whitespace() || c == '=');
        let Some(key) = parts.next() else { continue };
        let Some(val) = parts.next() else { continue };
        let val = val.trim().trim_start_matches('=').trim();
        if val.is_empty() {
            continue;
        }

        if key.eq_ignore_ascii_case("Host") {
            if let Some(done) = current.take() {
                hosts.push(done);
            }
            let first_alias = val.split_whitespace().next().unwrap_or("");
            if !first_alias.is_empty() && !first_alias.contains('*') && !first_alias.contains('?') {
                current = Some(ParsedSshConfigHost {
                    alias: first_alias.to_owned(),
                    hostname: None,
                    user: None,
                    port: None,
                    identity_file: None,
                });
            }
            continue;
        }

        if let Some(ref mut cur) = current {
            if key.eq_ignore_ascii_case("HostName") {
                cur.hostname = Some(val.to_owned());
            } else if key.eq_ignore_ascii_case("User") {
                cur.user = Some(val.to_owned());
            } else if key.eq_ignore_ascii_case("Port") {
                cur.port = val.parse::<u16>().ok();
            } else if key.eq_ignore_ascii_case("IdentityFile") {
                cur.identity_file = Some(val.to_owned());
            }
        }
    }
    if let Some(done) = current {
        hosts.push(done);
    }
    hosts
}

pub fn load_local_ssh_config() -> Vec<ParsedSshConfigHost> {
    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };
    let path = home.join(".ssh/config");
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    parse_ssh_config(&raw)
}

/// Builds a hardened non-interactive OpenSSH argv list with ControlMaster and strict host key checking.
pub fn build_ssh_command_args(
    user: &str,
    host: &str,
    port: u16,
    local_forward: Option<&str>,
    dynamic_socks_port: Option<u16>,
) -> Result<Vec<String>, String> {
    let u = user.trim();
    let h = host.trim();
    if u.is_empty()
        || h.is_empty()
        || u.starts_with('-')
        || h.starts_with('-')
        || u.chars().any(char::is_whitespace)
        || h.chars().any(char::is_whitespace)
    {
        return Err("invalid SSH user or host".to_owned());
    }
    let mut args = vec![
        "-o".to_owned(),
        "BatchMode=yes".to_owned(),
        "-o".to_owned(),
        "StrictHostKeyChecking=yes".to_owned(),
        "-o".to_owned(),
        "ControlMaster=auto".to_owned(),
        "-o".to_owned(),
        "ControlPersist=10m".to_owned(),
        "-p".to_owned(),
        port.to_string(),
    ];
    if let Some(lf) = local_forward.map(str::trim).filter(|s| !s.is_empty()) {
        if lf.starts_with('-') || lf.chars().any(char::is_whitespace) {
            return Err("invalid local port forward spec".to_owned());
        }
        args.push("-L".to_owned());
        args.push(lf.to_owned());
    }
    if let Some(socks) = dynamic_socks_port {
        args.push("-D".to_owned());
        args.push(format!("127.0.0.1:{socks}"));
    }
    args.push("--".to_owned());
    args.push(format!("{u}@{h}"));
    Ok(args)
}

/// Renders a Linux `systemd --user` unit file for `harpia serve`.
pub fn render_systemd_user_unit(binary_path: &Path, bind_addr: &str) -> String {
    let bin = binary_path.to_string_lossy();
    format!(
        "[Unit]\nDescription=Harpia Studio Headless Server\nAfter=network-online.target\n\n[Service]\nType=simple\nExecStart={bin} serve --bind {bind_addr}\nRestart=on-failure\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n"
    )
}

/// Renders a macOS `launchd` user agent plist for `harpia serve`.
pub fn render_launchd_plist(binary_path: &Path, bind_addr: &str) -> String {
    let bin = binary_path.to_string_lossy();
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\">\n<dict>\n  <key>Label</key><string>dev.harpia.serve</string>\n  <key>ProgramArguments</key>\n  <array>\n    <string>{bin}</string>\n    <string>serve</string>\n    <string>--bind</string>\n    <string>{bind_addr}</string>\n  </array>\n  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><true/>\n</dict>\n</plist>\n"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ssh_config_and_builds_hardened_args_and_service_units() {
        let cfg = "\
# comment
Host *
  ServerAliveInterval 60

Host prod-box
  HostName 10.0.0.5
  User deploy
  Port 2222
  IdentityFile ~/.ssh/id_ed25519
";
        let hosts = parse_ssh_config(cfg);
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].alias, "prod-box");
        assert_eq!(hosts[0].port, Some(2222));

        let args = build_ssh_command_args(
            "deploy",
            "10.0.0.5",
            2222,
            Some("127.0.0.1:8080:127.0.0.1:80"),
            Some(1080),
        );
        assert!(args.is_ok());
        assert!(build_ssh_command_args("-oProxyCommand=bad", "host", 22, None, None).is_err());

        let unit = render_systemd_user_unit(Path::new("/usr/local/bin/harpia"), "127.0.0.1:4173");
        assert!(unit.contains("ExecStart=/usr/local/bin/harpia serve --bind 127.0.0.1:4173"));
        let plist = render_launchd_plist(Path::new("/usr/local/bin/harpia"), "127.0.0.1:4173");
        assert!(plist.contains("dev.harpia.serve"));
    }
}
