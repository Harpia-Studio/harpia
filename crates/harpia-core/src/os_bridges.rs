use std::path::Path;

use serde::{Deserialize, Serialize};

pub const MAX_WAYLAND_CLIPBOARD_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OsBridgeCapabilities {
    pub os: String,
    pub arch: String,
    pub tiling_wm: Option<String>,
    pub wayland_clipboard_max_bytes: usize,
    pub dbus_session_bus: Option<String>,
    pub pty_backend: String,
    pub menu_bar_bridge: String,
    pub notification_bridge: String,
    pub socket_owner_bridge: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessFootprint {
    pub pid: u32,
    pub rss_bytes: u64,
    pub source: String,
}

/// Probes current OS native bridge capabilities (Linux tiling WM & D-Bus, macOS Carbon/NSStatusItem/SOCKINFO,
/// Windows ConPTY/JobObject/FocusAssist).
pub fn detect_os_bridge_capabilities() -> OsBridgeCapabilities {
    let tiling_wm = detect_linux_tiling_wm();
    let dbus_session_bus = resolve_linux_dbus_session_bus();

    let (pty_backend, menu_bar, notif, sock_owner) = if cfg!(target_os = "macos") {
        (
            "unix-pty+carbon-layout",
            "NSStatusItem",
            "UNUserNotificationCenter",
            "SOCKINFO_TCP",
        )
    } else if cfg!(target_os = "windows") {
        (
            "win32-conpty+job-object-kill-on-close+named-pipe-owner-sid",
            "Win32-NotifyIcon",
            "FocusAssist-QuietHours",
            "GetExtendedTcpTable-OwnerPid",
        )
    } else {
        (
            "unix-pty+systemd-cgroup-v2",
            "StatusNotifierItem-DBus",
            "freedesktop-notifications",
            "proc-net-tcp-inode",
        )
    };

    OsBridgeCapabilities {
        os: std::env::consts::OS.to_owned(),
        arch: std::env::consts::ARCH.to_owned(),
        tiling_wm,
        wayland_clipboard_max_bytes: MAX_WAYLAND_CLIPBOARD_BYTES,
        dbus_session_bus,
        pty_backend: pty_backend.to_owned(),
        menu_bar_bridge: menu_bar.to_owned(),
        notification_bridge: notif.to_owned(),
        socket_owner_bridge: sock_owner.to_owned(),
    }
}

pub fn detect_linux_tiling_wm() -> Option<String> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    let non_empty = |key: &str| {
        std::env::var(key)
            .ok()
            .is_some_and(|v| !v.trim().is_empty())
    };
    if non_empty("HYPRLAND_INSTANCE_SIGNATURE") {
        return Some("hyprland".to_owned());
    }
    if non_empty("SWAYSOCK") {
        return Some("sway".to_owned());
    }
    if non_empty("I3SOCK") {
        return Some("i3".to_owned());
    }
    if non_empty("NIRI_SOCKET") {
        return Some("niri".to_owned());
    }
    None
}

pub fn resolve_linux_dbus_session_bus() -> Option<String> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    if let Ok(addr) = std::env::var("DBUS_SESSION_BUS_ADDRESS")
        && !addr.trim().is_empty()
    {
        return Some(addr);
    }
    if let Ok(runtime_dir) = std::env::var("XDG_RUNTIME_DIR") {
        let rt_path = Path::new(&runtime_dir);
        if rt_path.is_absolute() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::FileTypeExt;
                let bus = rt_path.join("bus");
                if let Ok(meta) = std::fs::symlink_metadata(&bus)
                    && meta.file_type().is_socket()
                {
                    return Some(format!("unix:path={}", bus.display()));
                }
            }
        }
    }
    None
}

/// Reads current process resident memory footprint accurately (Linux `/proc/self/status` `VmRSS:` in KiB,
/// page-size independent across 4 KiB / 16 KiB / 64 KiB kernels).
pub fn read_process_footprint() -> ProcessFootprint {
    let pid = std::process::id();
    #[cfg(target_os = "linux")]
    {
        if let Ok(status) = std::fs::read_to_string("/proc/self/status") {
            for line in status.lines() {
                if let Some(rest) = line.strip_prefix("VmRSS:")
                    && let Some(kb) = rest
                        .split_whitespace()
                        .next()
                        .and_then(|s| s.parse::<u64>().ok())
                {
                    return ProcessFootprint {
                        pid,
                        rss_bytes: kb.saturating_mul(1024),
                        source: "linux-proc-self-status-vmrss".to_owned(),
                    };
                }
            }
        }
    }
    ProcessFootprint {
        pid,
        rss_bytes: 0,
        source: "portable-fallback".to_owned(),
    }
}

/// Builds a strict owner-only Windows SDDL DACL string (`D:P(A;;GA;;;<SID>)`) for Named Pipes
/// and credential files. Only permits specific user/domain SIDs (`S-1-5-21-...`, u32 subauthorities,
/// max 15 subauthorities) and rejects broad well-known SIDs like Everyone (`S-1-1-0`) or Authenticated Users (`S-1-5-11`).
pub fn build_windows_owner_only_sddl(owner_sid: &str) -> Result<String, String> {
    let trimmed = owner_sid.trim();
    if !trimmed.starts_with("S-1-5-21-") || trimmed.len() > 128 {
        return Err(
            "owner SID must be a specific Windows user/domain SID (S-1-5-21-...)".to_owned(),
        );
    }
    let parts: Vec<&str> = trimmed.split('-').collect();
    // S-1-5-21-<dom1>-<dom2>-<dom3>-<rid> => at least 8 dash-separated parts, max 18 (S + rev + auth + 15 subauths)
    if parts.len() < 8 || parts.len() > 18 {
        return Err("invalid Windows SID subauthority count".to_owned());
    }
    if !parts[3..]
        .iter()
        .all(|seg| !seg.is_empty() && seg.parse::<u32>().is_ok())
    {
        return Err("invalid Windows SID u32 subauthority component".to_owned());
    }
    Ok(format!("D:P(A;;GA;;;{trimmed})"))
}

/// Fail-closed case-insensitive allowlist for Windows Registry reads with strict `\` path boundary checks.
pub fn validate_windows_registry_key(key_path: &str) -> Result<String, String> {
    let norm = key_path.trim().replace('/', "\\");
    if norm.is_empty() || norm.contains("..") || norm.chars().any(|c| c.is_control()) {
        return Err("invalid registry path".to_owned());
    }
    let norm_lower = norm.trim_end_matches('\\').to_ascii_lowercase();
    let allowed = [
        "hkcu\\software\\harpia",
        "hkcu\\software\\microsoft\\windows\\currentversion\\themes\\personalize",
        "hkcu\\software\\microsoft\\windows\\currentversion\\notifications\\settings",
    ];
    let matched = allowed.iter().any(|prefix| {
        norm_lower == *prefix
            || norm_lower
                .strip_prefix(prefix)
                .is_some_and(|rest| rest.starts_with('\\'))
    });
    if matched {
        Ok(norm)
    } else {
        Err(format!(
            "registry key '{key_path}' is outside fail-closed allowlist"
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_sddl_and_registry_allowlist_fail_closed() {
        let ok = build_windows_owner_only_sddl("S-1-5-21-3623811015-3361044348-30300820-1013");
        assert_eq!(
            ok.ok().as_deref(),
            Some("D:P(A;;GA;;;S-1-5-21-3623811015-3361044348-30300820-1013)")
        );
        // Reject injection, Everyone, Authenticated Users, and out-of-range u32
        assert!(build_windows_owner_only_sddl("S-1-5-21-1)(A;;GA;;;WD").is_err());
        assert!(build_windows_owner_only_sddl("S-1-1-0").is_err());
        assert!(build_windows_owner_only_sddl("S-1-5-11").is_err());
        assert!(build_windows_owner_only_sddl("S-1-5-21-999999999999-1-1-1000").is_err());

        // Case-insensitive valid keys & subkeys pass
        assert!(validate_windows_registry_key("HKCU\\Software\\Harpia").is_ok());
        assert!(validate_windows_registry_key("hkcu\\software\\harpia\\Settings").is_ok());
        assert!(
            validate_windows_registry_key(
                "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize"
            )
            .is_ok()
        );
        // Sibling-prefix bypass and HKLM must fail closed
        assert!(
            validate_windows_registry_key(
                "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\PersonalizeEvil"
            )
            .is_err()
        );
        assert!(validate_windows_registry_key("HKLM\\SAM\\Domains").is_err());
    }

    #[test]
    fn os_bridge_capabilities_and_footprint_probe_succeed() {
        let caps = detect_os_bridge_capabilities();
        assert_eq!(caps.wayland_clipboard_max_bytes, 16 * 1024 * 1024);
        assert!(!caps.pty_backend.is_empty());

        let fp = read_process_footprint();
        assert!(fp.pid > 0);
        #[cfg(target_os = "linux")]
        assert!(fp.rss_bytes > 0);
    }
}
