#[cfg(target_os = "linux")]
use std::collections::HashMap;
#[cfg(unix)]
use std::collections::HashSet;
#[cfg(target_os = "linux")]
use std::fs;
use std::net::{Ipv4Addr, Ipv6Addr};
#[cfg(any(unix, windows))]
use std::process::{Command, Stdio};
#[cfg(unix)]
use std::time::{Duration, Instant};

use harpia_protocol::ListeningPortInfo;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessSnapshot {
    pub pid: u32,
    pub fg_pgid: Option<i32>,
    pub process_name: Option<String>,
    /// Monotonic kernel start-time ticks (used to verify PID identity against PID reuse).
    pub start_time_ticks: Option<u64>,
}

/// Safe OS process inspection (foreground pgid, process name, start-time identity).
pub fn inspect_process(pid: u32) -> ProcessSnapshot {
    #[cfg(target_os = "linux")]
    {
        inspect_linux_proc(pid)
    }
    #[cfg(not(target_os = "linux"))]
    {
        ProcessSnapshot {
            pid,
            fg_pgid: None,
            process_name: None,
            start_time_ticks: None,
        }
    }
}

/// Counts direct + transitive descendant processes for runaway / fork-bomb circuit breaking.
pub fn descendant_pids(root_pid: u32) -> Vec<u32> {
    #[cfg(target_os = "linux")]
    {
        let mut visited = HashSet::new();
        let mut stack = vec![root_pid];
        let mut out = Vec::new();
        while let Some(pid) = stack.pop() {
            let tasks_dir = format!("/proc/{pid}/task");
            let Ok(entries) = fs::read_dir(&tasks_dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let children_path = entry.path().join("children");
                let Ok(raw) = fs::read_to_string(&children_path) else {
                    continue;
                };
                for tok in raw.split_whitespace() {
                    if let Ok(child_pid) = tok.parse::<u32>()
                        && visited.insert(child_pid)
                    {
                        out.push(child_pid);
                        stack.push(child_pid);
                    }
                }
            }
        }
        out
    }
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        let mut visited = HashSet::new();
        let mut stack = vec![root_pid];
        let mut out = Vec::new();
        while let Some(pid) = stack.pop() {
            let Ok(output) = Command::new("pgrep")
                .args(["-P", &pid.to_string()])
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .output()
            else {
                continue;
            };
            if !output.status.success() {
                continue;
            }
            for tok in String::from_utf8_lossy(&output.stdout).split_whitespace() {
                if let Ok(child_pid) = tok.parse::<u32>()
                    && visited.insert(child_pid)
                {
                    out.push(child_pid);
                    stack.push(child_pid);
                }
            }
        }
        out
    }
    #[cfg(not(unix))]
    {
        let _ = root_pid;
        Vec::new()
    }
}

/// Returns all own-UID processes belonging to the POSIX session led by `session_id`
/// (excluding `session_id` itself). Catches background jobs in separate process groups and
/// processes reparented to PID 1 whose intermediate parent already exited.
#[cfg(unix)]
pub(crate) fn session_pids(session_id: u32) -> Vec<u32> {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::MetadataExt;
        let self_uid = fs::metadata("/proc/self").ok().map(|m| m.uid());
        let Ok(entries) = fs::read_dir("/proc") else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for entry in entries.flatten() {
            let fname = entry.file_name();
            let Some(fname_str) = fname.to_str() else {
                continue;
            };
            let Ok(pid) = fname_str.parse::<u32>() else {
                continue;
            };
            if pid <= 1 || pid == session_id {
                continue;
            }
            if let Some(uid) = self_uid
                && let Ok(meta) = entry.metadata()
                && meta.uid() != uid
            {
                continue;
            }
            let Ok(raw) = fs::read_to_string(entry.path().join("stat")) else {
                continue;
            };
            if parse_linux_proc_sid(&raw) == Some(session_id) {
                out.push(pid);
            }
        }
        out
    }
    #[cfg(not(target_os = "linux"))]
    {
        let Ok(output) = Command::new("pgrep")
            .args(["-s", &session_id.to_string()])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        else {
            return Vec::new();
        };
        if !output.status.success() {
            return Vec::new();
        }
        String::from_utf8_lossy(&output.stdout)
            .split_whitespace()
            .filter_map(|tok| tok.parse::<u32>().ok())
            .filter(|&p| p > 1 && p != session_id)
            .collect()
    }
}

#[cfg(target_os = "linux")]
fn parse_linux_proc_sid(raw: &str) -> Option<u32> {
    let close_paren = raw.rfind(')')?;
    let after = raw.get(close_paren + 1..)?.trim();
    // Fields after `)`: 0=state, 1=ppid, 2=pgrp, 3=session (field #6).
    after.split_whitespace().nth(3)?.parse::<u32>().ok()
}

/// Returns `true` if any process in process group `pgid` is still alive.
#[cfg(unix)]
fn is_pgid_alive(pgid: u32) -> bool {
    if pgid <= 1 {
        return false;
    }
    Command::new("kill")
        .args(["-0", "--", &format!("-{pgid}")])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

/// Returns `true` if `pid` currently refers to a live (non-zombie, non-dead) OS process.
#[cfg(unix)]
pub(crate) fn is_process_alive(pid: u32) -> bool {
    #[cfg(target_os = "linux")]
    {
        let Ok(raw) = fs::read_to_string(format!("/proc/{pid}/stat")) else {
            return false;
        };
        match parse_linux_proc_state(&raw) {
            Some('Z' | 'X' | 'x') | None => false,
            Some(_) => true,
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        Command::new("kill")
            .args(["-0", "--", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }
}

#[cfg(target_os = "linux")]
fn parse_linux_proc_state(raw: &str) -> Option<char> {
    let close_paren = raw.rfind(')')?;
    raw.get(close_paren + 1..)?.trim_start().chars().next()
}

#[cfg(unix)]
fn collect_tree_targets(root_pid: u32, self_pid: u32) -> Vec<u32> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for p in descendant_pids(root_pid)
        .into_iter()
        .chain(session_pids(root_pid))
    {
        if p > 1 && p != self_pid && p != root_pid && seen.insert(p) {
            out.push(p);
        }
    }
    out
}

/// Terminates a PTY shell process along with its process group, POSIX session members, and
/// descendant tree. Uses safe OS utilities (`kill` on Unix, `taskkill /T /F` on Windows) without
/// `unsafe` FFI, verifies Linux start-time identity before signaling to guard against PID reuse,
/// and falls back to `portable_pty::ChildKiller`.
pub(crate) fn terminate_process_tree(
    root_pid: u32,
    expected_start_time: Option<u64>,
    killer: Option<&mut Box<dyn portable_pty::ChildKiller + Send + Sync>>,
) {
    #[cfg(target_os = "linux")]
    if let Some(expected) = expected_start_time
        && let Some(actual) = inspect_process(root_pid).start_time_ticks
        && actual != expected
    {
        // PID was recycled by an unrelated process; do not signal it.
        return;
    }
    #[cfg(not(target_os = "linux"))]
    let _ = expected_start_time;

    #[cfg(unix)]
    {
        let self_pid = std::process::id();
        let mut targets = collect_tree_targets(root_pid, self_pid);

        send_unix_tree_signal("TERM", root_pid, &targets);

        let grace_deadline = Instant::now() + Duration::from_millis(150);
        while Instant::now() < grace_deadline {
            let root_alive = is_process_alive(root_pid);
            let pgid_alive = is_pgid_alive(root_pid);
            let any_target_alive = targets.iter().any(|&p| is_process_alive(p));
            if !root_alive && !pgid_alive && !any_target_alive {
                break;
            }
            std::thread::sleep(Duration::from_millis(15));
        }

        // Re-scan for any children forked or reparented during the SIGTERM grace window.
        let mut seen: HashSet<u32> = targets.iter().copied().collect();
        for p in collect_tree_targets(root_pid, self_pid) {
            if seen.insert(p) {
                targets.push(p);
            }
        }

        let live_targets: Vec<u32> = targets
            .into_iter()
            .filter(|&p| is_process_alive(p))
            .collect();
        if is_process_alive(root_pid) || is_pgid_alive(root_pid) || !live_targets.is_empty() {
            send_unix_tree_signal("KILL", root_pid, &live_targets);
        }

        if let Some(k) = killer {
            let _ = k.kill();
        }
    }

    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &root_pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        if let Some(k) = killer {
            let _ = k.kill();
        }
    }

    #[cfg(not(any(unix, windows)))]
    {
        let _ = root_pid;
        if let Some(k) = killer {
            let _ = k.kill();
        }
    }
}

#[cfg(unix)]
fn send_unix_tree_signal(sig: &str, root_pid: u32, descendants: &[u32]) {
    let mut cmd = Command::new("kill");
    cmd.args(["-s", sig, "--"]);
    if root_pid > 1 {
        cmd.arg(format!("-{root_pid}"));
        cmd.arg(root_pid.to_string());
    }
    for &pid in descendants {
        cmd.arg(format!("-{pid}"));
        cmd.arg(pid.to_string());
    }
    let _ = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

/// OS-native listening TCP port discovery (Linux `/proc/net/tcp` + `/proc/net/tcp6` + socket inode
/// attribution to owning PIDs).
pub fn discover_listening_ports() -> Vec<ListeningPortInfo> {
    discover_listening_ports_with_priority(&[])
}

/// Same as [`discover_listening_ports`], scanning `priority_pids` first so Harpia terminal
/// descendant listeners are attributed immediately with minimal `/proc` traversal.
pub fn discover_listening_ports_with_priority(priority_pids: &[u32]) -> Vec<ListeningPortInfo> {
    #[cfg(target_os = "linux")]
    {
        discover_linux_listening_ports(priority_pids)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = priority_pids;
        Vec::new()
    }
}

#[cfg(target_os = "linux")]
fn inspect_linux_proc(pid: u32) -> ProcessSnapshot {
    let process_name = fs::read_to_string(format!("/proc/{pid}/comm"))
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());

    let (fg_pgid, start_time_ticks) = fs::read_to_string(format!("/proc/{pid}/stat"))
        .ok()
        .and_then(|raw| parse_linux_proc_stat(&raw))
        .unwrap_or((None, None));

    // If foreground pgid differs from shell pid, resolve the foreground process's comm name.
    let fg_name = fg_pgid
        .and_then(|pg| u32::try_from(pg).ok())
        .and_then(|pg_u32| {
            fs::read_to_string(format!("/proc/{pg_u32}/comm"))
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        })
        .or(process_name);

    ProcessSnapshot {
        pid,
        fg_pgid,
        process_name: fg_name,
        start_time_ticks,
    }
}

/// Parses Linux `/proc/<pid>/stat` safely even when `comm` contains spaces or parentheses.
/// After the last `')'`, fields start at field #3 (`state`), so:
/// - index 5 -> field #8 (`tpgid`: foreground process group of controlling terminal)
/// - index 19 -> field #22 (`starttime`: ticks since boot)
pub fn parse_linux_proc_stat(raw: &str) -> Option<(Option<i32>, Option<u64>)> {
    let close_paren = raw.rfind(')')?;
    let after = raw.get(close_paren + 1..)?.trim();
    let fields: Vec<&str> = after.split_whitespace().collect();
    let tpgid = fields
        .get(5)
        .and_then(|s| s.parse::<i32>().ok())
        .filter(|&v| v > 0);
    let starttime = fields.get(19).and_then(|s| s.parse::<u64>().ok());
    Some((tpgid, starttime))
}

#[cfg(target_os = "linux")]
fn discover_linux_listening_ports(priority_pids: &[u32]) -> Vec<ListeningPortInfo> {
    use std::os::unix::fs::MetadataExt;
    let self_uid = fs::metadata("/proc/self").ok().map(|m| m.uid());
    let mut entries = Vec::new();
    if let Ok(raw) = fs::read_to_string("/proc/net/tcp") {
        entries.extend(parse_proc_net_tcp_with_uid(&raw, false));
    }
    if let Ok(raw) = fs::read_to_string("/proc/net/tcp6") {
        entries.extend(parse_proc_net_tcp_with_uid(&raw, true));
    }
    if entries.is_empty() {
        return Vec::new();
    }

    // Only attempt `/proc/<pid>/fd` socket inode attribution for sockets owned by the current UID;
    // unprivileged processes cannot read other users' `/proc/<pid>/fd` anyway, so excluding them
    // from `wanted_inodes` enables early-exit once all own-UID listeners are resolved.
    let wanted_inodes: HashSet<u64> = entries
        .iter()
        .filter(|(_, _, _, uid)| self_uid.is_none_or(|su| *uid == su))
        .map(|(_, _, inode, _)| *inode)
        .collect();
    let inode_to_pid = map_socket_inodes_to_pids(&wanted_inodes, priority_pids);

    let mut seen = HashSet::<(String, u16)>::new();
    let mut result = Vec::new();
    for (addr, port, inode, _uid) in entries {
        if !seen.insert((addr.clone(), port)) {
            continue;
        }
        let pid = inode_to_pid.get(&inode).copied();
        let process_name = pid.and_then(|p| {
            fs::read_to_string(format!("/proc/{p}/comm"))
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        });
        result.push(ListeningPortInfo {
            port,
            address: addr,
            pid,
            process_name,
            workspace_id: None,
            terminal_id: None,
        });
    }
    result.sort_by_key(|p| p.port);
    result
}

/// Parses Linux `/proc/net/tcp` or `/proc/net/tcp6` and returns `(address, port, inode)` for
/// sockets in `TCP_LISTEN` (`0A`).
pub fn parse_proc_net_tcp(raw: &str, ipv6: bool) -> Vec<(String, u16, u64)> {
    parse_proc_net_tcp_with_uid(raw, ipv6)
        .into_iter()
        .map(|(addr, port, inode, _)| (addr, port, inode))
        .collect()
}

fn parse_proc_net_tcp_with_uid(raw: &str, ipv6: bool) -> Vec<(String, u16, u64, u32)> {
    let mut out = Vec::new();
    for line in raw.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 10 {
            continue;
        }
        // Column 3 is socket state; `0A` = TCP_LISTEN.
        if !cols[3].eq_ignore_ascii_case("0A") {
            continue;
        }
        let Some((addr_hex, port_hex)) = cols[1].split_once(':') else {
            continue;
        };
        let Ok(port) = u16::from_str_radix(port_hex, 16) else {
            continue;
        };
        if port == 0 {
            continue;
        }
        let uid = cols[7].parse::<u32>().unwrap_or(u32::MAX);
        let Ok(inode) = cols[9].parse::<u64>() else {
            continue;
        };
        let addr = if ipv6 {
            decode_proc_ipv6(addr_hex).unwrap_or_else(|| "::".to_owned())
        } else {
            decode_proc_ipv4(addr_hex).unwrap_or_else(|| "0.0.0.0".to_owned())
        };
        out.push((addr, port, inode, uid));
    }
    out
}

fn decode_proc_ipv4(hex: &str) -> Option<String> {
    if hex.len() != 8 {
        return None;
    }
    let raw = u32::from_str_radix(hex, 16).ok()?;
    Some(Ipv4Addr::from(raw.to_le_bytes()).to_string())
}

fn decode_proc_ipv6(hex: &str) -> Option<String> {
    if hex.len() != 32 {
        return None;
    }
    let mut bytes = [0u8; 16];
    for chunk in 0..4 {
        let slice = hex.get(chunk * 8..(chunk + 1) * 8)?;
        let word = u32::from_str_radix(slice, 16).ok()?;
        let le = word.to_le_bytes();
        bytes[chunk * 4..(chunk + 1) * 4].copy_from_slice(&le);
    }
    Some(Ipv6Addr::from(bytes).to_string())
}

#[cfg(target_os = "linux")]
fn scan_pid_fds_for_inodes(
    pid: u32,
    fd_dir: &std::path::Path,
    wanted: &HashSet<u64>,
    map: &mut HashMap<u64, u32>,
) {
    let Ok(fds) = fs::read_dir(fd_dir) else {
        return;
    };
    for fd in fds.flatten() {
        let Ok(target) = fs::read_link(fd.path()) else {
            continue;
        };
        let s = target.to_string_lossy();
        if let Some(inner) = s.strip_prefix("socket:[").and_then(|r| r.strip_suffix(']'))
            && let Ok(inode) = inner.parse::<u64>()
            && wanted.contains(&inode)
        {
            map.entry(inode).or_insert(pid);
            if map.len() >= wanted.len() {
                break;
            }
        }
    }
}

#[cfg(target_os = "linux")]
fn map_socket_inodes_to_pids(wanted: &HashSet<u64>, priority_pids: &[u32]) -> HashMap<u64, u32> {
    use std::os::unix::fs::MetadataExt;

    let mut map = HashMap::with_capacity(wanted.len());
    if wanted.is_empty() {
        return map;
    }

    // 1. Scan Harpia's own terminal process trees first (typically <1ms).
    let mut scanned_pids = HashSet::with_capacity(priority_pids.len());
    for &pid in priority_pids {
        if !scanned_pids.insert(pid) {
            continue;
        }
        let fd_dir = std::path::PathBuf::from(format!("/proc/{pid}/fd"));
        scan_pid_fds_for_inodes(pid, &fd_dir, wanted, &mut map);
        if map.len() >= wanted.len() {
            return map;
        }
    }

    // 2. Scan remaining processes owned by the current UID (unprivileged processes cannot read
    //    `/proc/<pid>/fd` of other UIDs anyway, so skipping them avoids hundreds of EACCES syscalls).
    let self_uid = fs::metadata("/proc/self").ok().map(|m| m.uid());
    let Ok(proc_entries) = fs::read_dir("/proc") else {
        return map;
    };
    for entry in proc_entries.flatten() {
        let fname = entry.file_name();
        let Some(fname_str) = fname.to_str() else {
            continue;
        };
        let Ok(pid) = fname_str.parse::<u32>() else {
            continue;
        };
        if scanned_pids.contains(&pid) {
            continue;
        }
        if let Some(uid) = self_uid
            && let Ok(meta) = entry.metadata()
            && meta.uid() != uid
        {
            continue;
        }
        let fd_dir = entry.path().join("fd");
        scan_pid_fds_for_inodes(pid, &fd_dir, wanted, &mut map);
        if map.len() >= wanted.len() {
            break;
        }
    }
    map
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_linux_proc_stat_with_parens_in_comm_and_proc_net_tcp() {
        let sample_stat = "1234 (my (weird) proc) S 100 1234 1234 34816 5678 4194304 10 0 0 0 1 2 0 0 20 0 1 0 987654 1000 100";
        let parsed = parse_linux_proc_stat(sample_stat);
        assert_eq!(parsed, Some((Some(5678), Some(987_654))));

        let sample_tcp = "\
  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:104D 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 54321 1 0 100 0 0 10 0
   1: 0100007F:1F90 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 99999 1 0 100 0 0 10 0
";
        let ports = parse_proc_net_tcp(sample_tcp, false);
        assert_eq!(ports, vec![("127.0.0.1".to_owned(), 4173, 54321)]);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn discovers_real_ephemeral_tcp_listener_with_current_pid() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0");
        assert!(listener.is_ok());
        let Ok(listener) = listener else { return };
        let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
        let found = discover_listening_ports();
        let entry = found.into_iter().find(|p| p.port == port);
        assert!(entry.is_some());
        if let Some(info) = entry {
            assert_eq!(info.pid, Some(std::process::id()));
        }
        drop(listener);
    }
}
