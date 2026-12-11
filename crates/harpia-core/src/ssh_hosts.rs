//! SSH host management, OpenSSH config import, directory browsing, and local port forwarding.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child as StdChild, Command as StdCommand, Stdio};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use harpia_vault::sealing::{
    check_regular_file_present, set_dir_mode_0700, write_atomic_owner_only,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::process::Command as TokioCommand;
use tokio::time::timeout;
use uuid::Uuid;

const SSH_HOSTS_FILENAME: &str = "ssh-hosts.json";
const SSH_CONFIG_HOST_RESULT_LIMIT: usize = 100;
const SSH_PROBE_TIMEOUT_SECS: u64 = 12;
const SSH_BROWSE_TIMEOUT_SECS: u64 = 15;
const SSH_RESOLVE_TIMEOUT_SECS: u64 = 6;
const MAX_SSH_TOKEN_LEN: usize = 253;
const MAX_SSH_PATH_LEN: usize = 4_096;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(windows)]
fn apply_no_window_tokio(cmd: &mut TokioCommand) {
    cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn apply_no_window_tokio(_cmd: &mut TokioCommand) {}

#[cfg(windows)]
fn apply_no_window_std(cmd: &mut StdCommand) {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn apply_no_window_std(_cmd: &mut StdCommand) {}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| u64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}

fn default_ssh_port() -> u16 {
    22
}

fn default_schema_version() -> u32 {
    1
}

/// All RPC methods owned by [`SshHostsManager`].
pub const SSH_HOSTS_RPC_METHODS: &[&str] = &[
    "ssh.ext.getState",
    "ssh.ext.listTargetSummaries",
    "ssh.ext.listTargets",
    "ssh.ext.listRemovedTargetLabels",
    "ssh.ext.addTarget",
    "ssh.ext.updateTarget",
    "ssh.ext.checkRemoveTarget",
    "ssh.ext.removeTarget",
    "ssh.ext.importConfig",
    "ssh.ext.listConfigHosts",
    "ssh.ext.resolveConfigHost",
    "ssh.ext.testConnection",
    "ssh.ext.connect",
    "ssh.ext.disconnect",
    "ssh.ext.browseDir",
    "ssh.ext.addPortForward",
    "ssh.ext.updatePortForward",
    "ssh.ext.removePortForward",
    "ssh.ext.ensurePortForward",
    "ssh.ext.listPortForwards",
    "ssh.ext.listUnrestoredPortForwards",
    "ssh.ext.removeSavedPortForward",
    "ssh.ext.listDetectedPorts",
    "ssh.ext.needsPassphrasePrompt",
    "ssh.ext.submitCredential",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedPortForwardRecord {
    pub local_port: u16,
    pub remote_host: String,
    pub remote_port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortForwardEntryRecord {
    pub id: String,
    pub connection_id: String,
    pub local_port: u16,
    pub remote_host: String,
    pub remote_port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnrestoredPortForwardRecord {
    pub local_port: u16,
    pub remote_host: String,
    pub remote_port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stopped: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshTargetRecord {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config_host: Option<String>,
    pub host: String,
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    pub username: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity_file_none: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity_agent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identities_only: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gssapi_authentication: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proxy_command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jump_host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relay_grace_period_seconds: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_remote_cli_control: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reconnect_on_launch: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_required_passphrase: Option<bool>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub port_forwards: Vec<SavedPortForwardRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system_ssh_connection_reuse: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system_ssh_proxy_connection_reuse: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_runtime: Option<String>,
    #[serde(default = "default_generation")]
    pub generation: u64,
}

fn default_generation() -> u64 {
    1
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemovedSshTargetTombstone {
    pub old_target_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config_host: Option<String>,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub label: String,
    pub removed_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConnectionStateRecord {
    pub target_id: String,
    pub status: String,
    pub error: Option<String>,
    pub reconnect_attempt: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_epoch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection_generation: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supports_folder_download: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_platform: Option<String>,
}

impl SshConnectionStateRecord {
    fn disconnected(target_id: &str) -> Self {
        Self {
            target_id: target_id.to_owned(),
            status: "disconnected".to_owned(),
            error: None,
            reconnect_attempt: 0,
            provider_epoch: None,
            connection_generation: None,
            supports_folder_download: Some(false),
            remote_platform: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigHostEntry {
    pub alias: String,
    pub hostname: String,
    pub port: u16,
    pub username: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity_file: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub identity_files: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity_agent: Option<String>,
    #[serde(default)]
    pub identities_only: bool,
    #[serde(default)]
    pub forward_agent: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gssapi_authentication: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proxy_command: Option<String>,
    #[serde(default)]
    pub proxy_use_fdpass: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jump_host: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigHostSummaryRecord {
    pub alias: String,
    pub hostname: String,
    pub port: u16,
    pub username: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proxy_command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jump_host: Option<String>,
    pub already_in_orca: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previously_removed: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshBrowseDirEntry {
    pub name: String,
    pub is_directory: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedSshHostsState {
    #[serde(default = "default_schema_version")]
    version: u32,
    #[serde(default)]
    targets: Vec<SshTargetRecord>,
    #[serde(default)]
    removed_tombstones: Vec<RemovedSshTargetTombstone>,
    #[serde(default)]
    next_generation: u64,
}

impl Default for PersistedSshHostsState {
    fn default() -> Self {
        Self {
            version: 1,
            targets: Vec::new(),
            removed_tombstones: Vec::new(),
            next_generation: 1,
        }
    }
}

struct ActivePortForward {
    entry: PortForwardEntryRecord,
    target_id: String,
    child: StdChild,
}

struct RuntimeSshState {
    connections: HashMap<String, SshConnectionStateRecord>,
    forwards: HashMap<String, ActivePortForward>,
    unrestored: HashMap<String, Vec<UnrestoredPortForwardRecord>>,
    cached_config_hosts: Option<Vec<SshConfigHostEntry>>,
    connection_generation_counter: u64,
}

impl RuntimeSshState {
    fn new() -> Self {
        Self {
            connections: HashMap::new(),
            forwards: HashMap::new(),
            unrestored: HashMap::new(),
            cached_config_hosts: None,
            connection_generation_counter: 1,
        }
    }
}

pub struct SshHostsManager {
    profile_dir: PathBuf,
    storage_path: PathBuf,
    ssh_config_override: Option<PathBuf>,
    persisted: Mutex<PersistedSshHostsState>,
    runtime: Mutex<RuntimeSshState>,
}

impl Drop for SshHostsManager {
    fn drop(&mut self) {
        if let Ok(mut rt) = self.runtime.lock() {
            for (_, mut active) in rt.forwards.drain() {
                let _ = active.child.kill();
                let _ = active.child.wait();
            }
        }
    }
}

impl SshHostsManager {
    pub fn open(profile_dir: &Path) -> Result<Self, String> {
        Self::open_with_ssh_config(profile_dir, None)
    }

    pub fn open_with_ssh_config(
        profile_dir: &Path,
        ssh_config_override: Option<PathBuf>,
    ) -> Result<Self, String> {
        fs::create_dir_all(profile_dir)
            .map_err(|e| format!("failed to create SSH profile dir: {e}"))?;
        set_dir_mode_0700(profile_dir)
            .map_err(|e| format!("failed to set SSH profile dir permissions: {e}"))?;

        let storage_path = profile_dir.join(SSH_HOSTS_FILENAME);
        let state = load_persisted_state(&storage_path)?;

        Ok(Self {
            profile_dir: profile_dir.to_path_buf(),
            storage_path,
            ssh_config_override,
            persisted: Mutex::new(state),
            runtime: Mutex::new(RuntimeSshState::new()),
        })
    }

    pub fn profile_dir(&self) -> &Path {
        &self.profile_dir
    }

    pub fn storage_path(&self) -> &Path {
        &self.storage_path
    }

    fn save_locked(&self, state: &PersistedSshHostsState) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(state)
            .map_err(|e| format!("failed to serialize SSH hosts state: {e}"))?;
        write_atomic_owner_only(&self.storage_path, &bytes)
            .map_err(|e| format!("failed to persist SSH hosts state: {e}"))
    }

    fn ssh_config_path(&self) -> Option<PathBuf> {
        if let Some(ref custom) = self.ssh_config_override {
            return Some(custom.clone());
        }
        dirs::home_dir().map(|h| h.join(".ssh").join("config"))
    }

    fn read_ssh_config_entries(&self, refresh: bool) -> Vec<SshConfigHostEntry> {
        if !refresh
            && let Ok(rt) = self.runtime.lock()
            && let Some(ref cached) = rt.cached_config_hosts
        {
            return cached.clone();
        }
        let entries = self
            .ssh_config_path()
            .and_then(|p| fs::read_to_string(p).ok())
            .map(|raw| parse_ssh_config_detailed(&raw))
            .unwrap_or_default();
        if let Ok(mut rt) = self.runtime.lock() {
            rt.cached_config_hosts = Some(entries.clone());
        }
        entries
    }

    /// Lists all configured SSH targets (stored targets merged cleanly with optional config metadata).
    pub fn list_targets(&self) -> Result<Vec<SshTargetRecord>, String> {
        let guard = self
            .persisted
            .lock()
            .map_err(|_| "SSH hosts lock poisoned".to_owned())?;
        Ok(guard.targets.clone())
    }

    /// Lists public summaries + live connection states for all targets.
    pub fn list_target_summaries(&self) -> Result<Value, String> {
        let targets = self.list_targets()?;
        let rt = self
            .runtime
            .lock()
            .map_err(|_| "SSH runtime lock poisoned".to_owned())?;

        let summaries: Vec<Value> = targets
            .iter()
            .map(|t| {
                let conn = rt.connections.get(&t.id);
                let status = conn.map(|c| c.status.as_str()).unwrap_or("disconnected");
                let mut obj = serde_json::Map::new();
                obj.insert("id".to_owned(), Value::String(t.id.clone()));
                obj.insert("label".to_owned(), Value::String(t.label.clone()));
                obj.insert("generation".to_owned(), json!(t.generation));
                obj.insert("host".to_owned(), Value::String(t.host.clone()));
                obj.insert("port".to_owned(), json!(t.port));
                obj.insert("username".to_owned(), Value::String(t.username.clone()));
                if let Some(ref ch) = t.config_host {
                    obj.insert("configHost".to_owned(), Value::String(ch.clone()));
                }
                if let Some(ref src) = t.source {
                    obj.insert("source".to_owned(), Value::String(src.clone()));
                }
                obj.insert("connected".to_owned(), Value::Bool(status == "connected"));
                obj.insert(
                    "connectionStatus".to_owned(),
                    Value::String(status.to_owned()),
                );
                if let Some(rp) = conn.and_then(|c| c.remote_platform.clone()) {
                    obj.insert("remotePlatform".to_owned(), Value::String(rp));
                }
                Value::Object(obj)
            })
            .collect();

        Ok(json!({
            "targets": summaries,
            "fullTargets": targets,
        }))
    }

    pub fn list_removed_target_labels(&self) -> Result<BTreeMap<String, String>, String> {
        let guard = self
            .persisted
            .lock()
            .map_err(|_| "SSH hosts lock poisoned".to_owned())?;
        let mut labels = BTreeMap::new();
        for tomb in &guard.removed_tombstones {
            labels.insert(tomb.old_target_id.clone(), tomb.label.clone());
        }
        Ok(labels)
    }

    pub fn get_state(&self, target_id: Option<&str>) -> Result<Value, String> {
        let targets = self.list_targets()?;
        let rt = self
            .runtime
            .lock()
            .map_err(|_| "SSH runtime lock poisoned".to_owned())?;

        if let Some(tid) = target_id.map(str::trim).filter(|s| !s.is_empty()) {
            let exists = targets.iter().any(|t| t.id == tid);
            if !exists {
                return Ok(json!({ "state": Value::Null }));
            }
            let state = rt
                .connections
                .get(tid)
                .cloned()
                .unwrap_or_else(|| SshConnectionStateRecord::disconnected(tid));
            return Ok(json!({ "state": state }));
        }

        let connections: Vec<SshConnectionStateRecord> = targets
            .iter()
            .map(|t| {
                rt.connections
                    .get(&t.id)
                    .cloned()
                    .unwrap_or_else(|| SshConnectionStateRecord::disconnected(&t.id))
            })
            .collect();

        Ok(json!({
            "state": Value::Null,
            "hosts": targets,
            "targets": targets,
            "connections": connections,
        }))
    }

    pub fn add_target(&self, raw_input: &Value) -> Result<Value, String> {
        let target_val = raw_input.get("target").unwrap_or(raw_input);
        let mut guard = self
            .persisted
            .lock()
            .map_err(|_| "SSH hosts lock poisoned".to_owned())?;

        let record = build_target_from_input(target_val, &mut guard)?;

        let mut repo_readoptions: Vec<Value> = Vec::new();
        let mut remaining_tombstones = Vec::with_capacity(guard.removed_tombstones.len());
        for tomb in guard.removed_tombstones.drain(..) {
            let matched = match (&tomb.config_host, &record.config_host) {
                (Some(a), Some(b)) => a == b,
                _ => {
                    tomb.host.eq_ignore_ascii_case(&record.host)
                        && tomb.port == record.port
                        && tomb.username == record.username
                }
            };
            if matched {
                repo_readoptions.push(json!({
                    "oldTargetId": tomb.old_target_id,
                    "newTargetId": record.id,
                    "repoIds": [],
                }));
            } else {
                remaining_tombstones.push(tomb);
            }
        }
        guard.removed_tombstones = remaining_tombstones;
        guard.targets.push(record.clone());
        self.save_locked(&guard)?;

        Ok(json!({
            "target": record,
            "repoReadoptions": repo_readoptions,
        }))
    }

    pub fn update_target(&self, id: &str, updates: &Value) -> Result<SshTargetRecord, String> {
        let tid = id.trim();
        if tid.is_empty() {
            return Err("SSH target id is required".to_owned());
        }
        let mut guard = self
            .persisted
            .lock()
            .map_err(|_| "SSH hosts lock poisoned".to_owned())?;

        let idx = guard
            .targets
            .iter()
            .position(|t| t.id == tid)
            .ok_or_else(|| format!("SSH target '{tid}' not found"))?;

        let mut updated = guard.targets[idx].clone();
        apply_target_updates(&mut updated, updates)?;
        guard.targets[idx] = updated.clone();
        self.save_locked(&guard)?;
        Ok(updated)
    }

    pub fn check_remove_target(&self, id: &str) -> Result<Value, String> {
        let tid = id.trim();
        if tid.is_empty() {
            return Err("SSH target id is required".to_owned());
        }
        let guard = self
            .persisted
            .lock()
            .map_err(|_| "SSH hosts lock poisoned".to_owned())?;
        if !guard.targets.iter().any(|t| t.id == tid) {
            return Err(format!("SSH target '{tid}' not found"));
        }
        let rt = self
            .runtime
            .lock()
            .map_err(|_| "SSH runtime lock poisoned".to_owned())?;
        let active_forward_count = rt.forwards.values().filter(|f| f.target_id == tid).count();
        Ok(json!({
            "ok": true,
            "canRemove": true,
            "activeForwards": active_forward_count,
        }))
    }

    pub fn remove_target(&self, id: &str) -> Result<Value, String> {
        let tid = id.trim();
        if tid.is_empty() {
            return Err("SSH target id is required".to_owned());
        }
        self.stop_forwards_for_target(tid);

        let mut guard = self
            .persisted
            .lock()
            .map_err(|_| "SSH hosts lock poisoned".to_owned())?;
        let Some(pos) = guard.targets.iter().position(|t| t.id == tid) else {
            return Ok(json!({ "ok": true, "removed": false }));
        };
        let removed = guard.targets.remove(pos);
        guard.removed_tombstones.push(RemovedSshTargetTombstone {
            old_target_id: removed.id.clone(),
            config_host: removed.config_host.clone(),
            host: removed.host.clone(),
            port: removed.port,
            username: removed.username.clone(),
            label: removed.label.clone(),
            removed_at: now_ms(),
        });
        if guard.removed_tombstones.len() > 200 {
            let drain_count = guard.removed_tombstones.len() - 200;
            guard.removed_tombstones.drain(0..drain_count);
        }
        self.save_locked(&guard)?;

        if let Ok(mut rt) = self.runtime.lock() {
            rt.connections.remove(tid);
            rt.unrestored.remove(tid);
        }

        Ok(json!({ "ok": true, "removed": true, "targetId": tid }))
    }

    pub fn list_config_hosts(&self, query: Option<&str>, refresh: bool) -> Result<Value, String> {
        let entries = self.read_ssh_config_entries(refresh);
        let guard = self
            .persisted
            .lock()
            .map_err(|_| "SSH hosts lock poisoned".to_owned())?;

        let existing_aliases: HashSet<String> = guard
            .targets
            .iter()
            .filter_map(|t| t.config_host.as_ref().map(|a| a.to_ascii_lowercase()))
            .collect();
        let removed_aliases: HashSet<String> = guard
            .removed_tombstones
            .iter()
            .filter_map(|t| t.config_host.as_ref().map(|a| a.to_ascii_lowercase()))
            .collect();

        let total_host_count = entries.len();
        let new_host_count = entries
            .iter()
            .filter(|e| {
                let low = e.alias.to_ascii_lowercase();
                !existing_aliases.contains(&low) && !removed_aliases.contains(&low)
            })
            .count();

        let needle = query
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_ascii_lowercase);

        let mut matched: Vec<SshConfigHostSummaryRecord> = Vec::new();
        for entry in &entries {
            if let Some(ref q) = needle {
                let hit = entry.alias.to_ascii_lowercase().contains(q)
                    || entry.hostname.to_ascii_lowercase().contains(q)
                    || entry.username.to_ascii_lowercase().contains(q);
                if !hit {
                    continue;
                }
            }
            let low = entry.alias.to_ascii_lowercase();
            let already = existing_aliases.contains(&low);
            let prev_removed = !already && removed_aliases.contains(&low);
            matched.push(SshConfigHostSummaryRecord {
                alias: entry.alias.clone(),
                hostname: entry.hostname.clone(),
                port: entry.port,
                username: entry.username.clone(),
                identity_file: entry.identity_file.clone(),
                proxy_command: entry.proxy_command.clone(),
                jump_host: entry.jump_host.clone(),
                already_in_orca: already,
                previously_removed: if prev_removed { Some(true) } else { None },
            });
        }

        let match_count = matched.len();
        let has_more = match_count > SSH_CONFIG_HOST_RESULT_LIMIT;
        matched.truncate(SSH_CONFIG_HOST_RESULT_LIMIT);

        Ok(json!({
            "hosts": matched,
            "totalHostCount": total_host_count,
            "newHostCount": new_host_count,
            "matchCount": match_count,
            "hasMore": has_more,
        }))
    }

    pub async fn resolve_config_host(&self, alias: &str) -> Result<Value, String> {
        let clean_alias = validate_ssh_token(alias, "alias")?;

        // First try `ssh -G -- <alias>` for effective OpenSSH config resolution when no override file is set.
        if self.ssh_config_override.is_none()
            && let Some(resolved) = run_ssh_resolve_config(&clean_alias).await
        {
            return serde_json::to_value(resolved)
                .map_err(|e| format!("failed to serialize resolved SSH host: {e}"));
        }

        let entries = self.read_ssh_config_entries(true);
        let Some(entry) = entries
            .into_iter()
            .find(|e| e.alias.eq_ignore_ascii_case(&clean_alias))
        else {
            return Ok(Value::Null);
        };

        let mut identity_files = entry.identity_files.clone();
        if identity_files.is_empty()
            && let Some(ref f) = entry.identity_file
        {
            identity_files.push(f.clone());
        }

        Ok(json!({
            "alias": entry.alias,
            "hostname": entry.hostname,
            "port": entry.port,
            "username": entry.username,
            "identityFiles": identity_files,
            "identityAgent": entry.identity_agent,
            "identitiesOnly": entry.identities_only,
            "forwardAgent": entry.forward_agent,
            "gssapiAuthentication": entry.gssapi_authentication,
            "proxyCommand": entry.proxy_command,
            "proxyUseFdpass": entry.proxy_use_fdpass,
            "jumpHost": entry.jump_host,
        }))
    }

    pub fn import_config(&self, re_adopt: bool) -> Result<Value, String> {
        let entries = self.read_ssh_config_entries(true);
        let mut guard = self
            .persisted
            .lock()
            .map_err(|_| "SSH hosts lock poisoned".to_owned())?;

        let mut repo_readoptions: Vec<Value> = Vec::new();
        let mut changed = false;

        for entry in entries {
            let existing_pos = guard.targets.iter().position(|t| {
                t.config_host
                    .as_deref()
                    .is_some_and(|ch| ch.eq_ignore_ascii_case(&entry.alias))
            });

            if let Some(pos) = existing_pos {
                let target = &mut guard.targets[pos];
                if target.source.as_deref() == Some("ssh-config") {
                    target.host = entry.hostname.clone();
                    target.port = entry.port;
                    if !entry.username.is_empty() {
                        target.username = entry.username.clone();
                    }
                    target.identity_file = entry.identity_file.clone();
                    target.identity_agent = entry.identity_agent.clone();
                    target.identities_only = Some(entry.identities_only);
                    target.gssapi_authentication = entry.gssapi_authentication;
                    target.proxy_command = entry.proxy_command.clone();
                    target.jump_host = entry.jump_host.clone();
                    changed = true;
                }
                continue;
            }

            let tomb_pos = guard.removed_tombstones.iter().position(|t| {
                t.config_host
                    .as_deref()
                    .is_some_and(|ch| ch.eq_ignore_ascii_case(&entry.alias))
            });
            if tomb_pos.is_some() && !re_adopt {
                continue;
            }

            let generation = next_generation(&mut guard);
            let new_id = format!("ssh-{}", Uuid::new_v4());
            if let Some(tp) = tomb_pos {
                let tomb = guard.removed_tombstones.remove(tp);
                repo_readoptions.push(json!({
                    "oldTargetId": tomb.old_target_id,
                    "newTargetId": new_id,
                    "repoIds": [],
                }));
            }

            let username = if entry.username.is_empty() {
                default_local_username()
            } else {
                entry.username.clone()
            };

            guard.targets.push(SshTargetRecord {
                id: new_id,
                label: entry.alias.clone(),
                config_host: Some(entry.alias.clone()),
                host: entry.hostname.clone(),
                port: entry.port,
                username,
                identity_file: entry.identity_file.clone(),
                identity_file_none: None,
                identity_agent: entry.identity_agent.clone(),
                identities_only: Some(entry.identities_only),
                gssapi_authentication: entry.gssapi_authentication,
                proxy_command: entry.proxy_command.clone(),
                jump_host: entry.jump_host.clone(),
                source: Some("ssh-config".to_owned()),
                relay_grace_period_seconds: None,
                allow_remote_cli_control: None,
                reconnect_on_launch: None,
                last_required_passphrase: None,
                port_forwards: Vec::new(),
                system_ssh_connection_reuse: None,
                system_ssh_proxy_connection_reuse: None,
                remote_runtime: None,
                generation,
            });
            changed = true;
        }

        if changed {
            self.save_locked(&guard)?;
        }

        Ok(json!({
            "targets": guard.targets,
            "repoReadoptions": repo_readoptions,
        }))
    }

    fn find_target(&self, target_id: &str) -> Result<SshTargetRecord, String> {
        let tid = target_id.trim();
        if tid.is_empty() {
            return Err("targetId is required".to_owned());
        }
        let guard = self
            .persisted
            .lock()
            .map_err(|_| "SSH hosts lock poisoned".to_owned())?;
        guard
            .targets
            .iter()
            .find(|t| t.id == tid)
            .cloned()
            .ok_or_else(|| format!("SSH target '{tid}' not found"))
    }

    pub async fn test_connection(&self, target_id: &str) -> Result<Value, String> {
        let target = self.find_target(target_id)?;
        let mut args = build_ssh_base_args(&target, 5)?;
        args.push("true".to_owned());

        let outcome = run_ssh_command(&args, Duration::from_secs(SSH_PROBE_TIMEOUT_SECS)).await;
        match outcome {
            Ok((0, _, _)) => {
                let state = SshConnectionStateRecord {
                    target_id: target.id.clone(),
                    status: "connected".to_owned(),
                    error: None,
                    reconnect_attempt: 0,
                    provider_epoch: None,
                    connection_generation: None,
                    supports_folder_download: Some(false),
                    remote_platform: None,
                };
                Ok(json!({
                    "success": true,
                    "state": state,
                }))
            }
            Ok((code, _, stderr)) => {
                let msg = stderr.trim();
                let detail = if msg.is_empty() {
                    format!("ssh exited with status {code}")
                } else {
                    msg.to_owned()
                };
                let status = classify_ssh_error_status(&detail);
                let state = SshConnectionStateRecord {
                    target_id: target.id.clone(),
                    status: status.to_owned(),
                    error: Some(detail.clone()),
                    reconnect_attempt: 0,
                    provider_epoch: None,
                    connection_generation: None,
                    supports_folder_download: Some(false),
                    remote_platform: None,
                };
                Ok(json!({
                    "success": false,
                    "error": detail,
                    "state": state,
                }))
            }
            Err(e) => {
                let state = SshConnectionStateRecord {
                    target_id: target.id.clone(),
                    status: "error".to_owned(),
                    error: Some(e.clone()),
                    reconnect_attempt: 0,
                    provider_epoch: None,
                    connection_generation: None,
                    supports_folder_download: Some(false),
                    remote_platform: None,
                };
                Ok(json!({
                    "success": false,
                    "error": e,
                    "state": state,
                }))
            }
        }
    }

    pub async fn connect(&self, target_id: &str, _automatic: bool) -> Result<Value, String> {
        let target = self.find_target(target_id)?;

        let conn_gen = {
            let mut rt = self
                .runtime
                .lock()
                .map_err(|_| "SSH runtime lock poisoned".to_owned())?;
            rt.connection_generation_counter = rt.connection_generation_counter.saturating_add(1);
            let generation = rt.connection_generation_counter;
            rt.connections.insert(
                target.id.clone(),
                SshConnectionStateRecord {
                    target_id: target.id.clone(),
                    status: "connecting".to_owned(),
                    error: None,
                    reconnect_attempt: 0,
                    provider_epoch: None,
                    connection_generation: Some(generation),
                    supports_folder_download: Some(false),
                    remote_platform: None,
                },
            );
            generation
        };

        let mut args = build_ssh_base_args(&target, 5)?;
        args.push("uname -s".to_owned());

        let outcome = run_ssh_command(&args, Duration::from_secs(SSH_PROBE_TIMEOUT_SECS)).await;
        let final_state = match outcome {
            Ok((0, stdout, _)) => {
                let platform = detect_remote_platform(&stdout);
                let epoch = format!("epoch-{}", Uuid::new_v4());
                SshConnectionStateRecord {
                    target_id: target.id.clone(),
                    status: "connected".to_owned(),
                    error: None,
                    reconnect_attempt: 0,
                    provider_epoch: Some(epoch),
                    connection_generation: Some(conn_gen),
                    supports_folder_download: Some(false),
                    remote_platform: Some(platform.to_owned()),
                }
            }
            Ok((code, _, stderr)) => {
                let msg = stderr.trim();
                let detail = if msg.is_empty() {
                    format!("ssh connect failed with exit status {code}")
                } else {
                    msg.to_owned()
                };
                let status = classify_ssh_error_status(&detail);
                SshConnectionStateRecord {
                    target_id: target.id.clone(),
                    status: status.to_owned(),
                    error: Some(detail),
                    reconnect_attempt: 1,
                    provider_epoch: None,
                    connection_generation: Some(conn_gen),
                    supports_folder_download: Some(false),
                    remote_platform: None,
                }
            }
            Err(e) => SshConnectionStateRecord {
                target_id: target.id.clone(),
                status: "error".to_owned(),
                error: Some(e),
                reconnect_attempt: 1,
                provider_epoch: None,
                connection_generation: Some(conn_gen),
                supports_folder_download: Some(false),
                remote_platform: None,
            },
        };

        if let Ok(mut rt) = self.runtime.lock() {
            rt.connections
                .insert(target.id.clone(), final_state.clone());
        }

        // Attempt to restore any saved port forwards on successful connect.
        if final_state.status == "connected" && !target.port_forwards.is_empty() {
            let mut unrestored_list = Vec::new();
            for saved in &target.port_forwards {
                if let Err(err_msg) = self.spawn_port_forward_internal(
                    &target,
                    saved.local_port,
                    &saved.remote_host,
                    saved.remote_port,
                    saved.label.clone(),
                    false,
                ) {
                    unrestored_list.push(UnrestoredPortForwardRecord {
                        local_port: saved.local_port,
                        remote_host: saved.remote_host.clone(),
                        remote_port: saved.remote_port,
                        label: saved.label.clone(),
                        error: Some(err_msg),
                        stopped: None,
                    });
                }
            }
            if let Ok(mut rt) = self.runtime.lock() {
                if unrestored_list.is_empty() {
                    rt.unrestored.remove(&target.id);
                } else {
                    rt.unrestored.insert(target.id.clone(), unrestored_list);
                }
            }
        }

        Ok(json!({
            "connected": final_state.status == "connected",
            "state": final_state,
        }))
    }

    pub fn disconnect(&self, target_id: &str) -> Result<Value, String> {
        let tid = target_id.trim();
        if tid.is_empty() {
            return Err("targetId is required".to_owned());
        }
        self.stop_forwards_for_target(tid);

        let disconnected = SshConnectionStateRecord::disconnected(tid);
        if let Ok(mut rt) = self.runtime.lock() {
            rt.connections.insert(tid.to_owned(), disconnected.clone());
            rt.unrestored.remove(tid);
        }

        Ok(json!({
            "ok": true,
            "state": disconnected,
        }))
    }

    pub async fn browse_dir(&self, target_id: &str, dir_path: &str) -> Result<Value, String> {
        let target = self.find_target(target_id)?;
        let clean_path = validate_remote_dir_path(dir_path)?;

        let mut args = build_ssh_base_args(&target, 8)?;
        let remote_cmd = if clean_path.is_empty() || clean_path == "~" {
            "pwd && printf '__HARPIA_LS__\\n' && ls -la -- .".to_owned()
        } else {
            let escaped = posix_shell_single_quote(&clean_path);
            format!("cd -- {escaped} && pwd && printf '__HARPIA_LS__\\n' && ls -la -- .")
        };
        args.push(remote_cmd);

        let (code, stdout, stderr) =
            run_ssh_command(&args, Duration::from_secs(SSH_BROWSE_TIMEOUT_SECS)).await?;
        if code != 0 {
            let msg = stderr.trim();
            return Err(if msg.is_empty() {
                format!("remote browseDir failed with exit status {code}")
            } else {
                msg.to_owned()
            });
        }

        let (resolved_path, ls_output) = match stdout.split_once("__HARPIA_LS__\n") {
            Some((pwd_part, ls_part)) => (pwd_part.trim().to_owned(), ls_part),
            None => (clean_path, stdout.as_str()),
        };

        let entries = parse_ls_la_entries(ls_output);
        Ok(json!({
            "entries": entries,
            "resolvedPath": resolved_path,
            "pathFlavor": "posix",
        }))
    }

    pub fn add_port_forward(
        &self,
        target_id: &str,
        local_port: u16,
        remote_host: &str,
        remote_port: u16,
        label: Option<String>,
    ) -> Result<PortForwardEntryRecord, String> {
        let target = self.find_target(target_id)?;
        self.spawn_port_forward_internal(&target, local_port, remote_host, remote_port, label, true)
    }

    pub fn ensure_port_forward(
        &self,
        target_id: &str,
        remote_port: u16,
        remote_host: Option<&str>,
    ) -> Result<Value, String> {
        let target = self.find_target(target_id)?;
        let host = validate_forward_host(remote_host.unwrap_or("127.0.0.1"))?;
        if remote_port == 0 {
            return Err("remotePort must be between 1 and 65535".to_owned());
        }

        self.prune_exited_forwards();
        if let Ok(rt) = self.runtime.lock() {
            for active in rt.forwards.values() {
                if active.target_id == target.id
                    && active.entry.remote_port == remote_port
                    && active.entry.remote_host.eq_ignore_ascii_case(&host)
                {
                    return Ok(json!({
                        "entry": active.entry,
                        "created": false,
                    }));
                }
            }
        }

        let chosen_local = pick_available_local_port(remote_port)?;
        let entry = self.spawn_port_forward_internal(
            &target,
            chosen_local,
            &host,
            remote_port,
            None,
            true,
        )?;
        Ok(json!({
            "entry": entry,
            "created": true,
        }))
    }

    pub fn update_port_forward(
        &self,
        id: &str,
        target_id: &str,
        local_port: u16,
        remote_host: &str,
        remote_port: u16,
        label: Option<String>,
    ) -> Result<PortForwardEntryRecord, String> {
        let target = self.find_target(target_id)?;
        let previous = self.remove_port_forward(id)?;
        if let Some(prev) = previous {
            let _ = self.remove_saved_port_forward(
                target_id,
                prev.local_port,
                &prev.remote_host,
                prev.remote_port,
            );
        }
        self.spawn_port_forward_internal(&target, local_port, remote_host, remote_port, label, true)
    }

    pub fn remove_port_forward(&self, id: &str) -> Result<Option<PortForwardEntryRecord>, String> {
        let fid = id.trim();
        if fid.is_empty() {
            return Err("port forward id is required".to_owned());
        }
        let removed = {
            let mut rt = self
                .runtime
                .lock()
                .map_err(|_| "SSH runtime lock poisoned".to_owned())?;
            rt.forwards.remove(fid)
        };
        if let Some(mut active) = removed {
            let _ = active.child.kill();
            let _ = active.child.wait();
            let _ = self.remove_saved_port_forward(
                &active.target_id,
                active.entry.local_port,
                &active.entry.remote_host,
                active.entry.remote_port,
            );
            return Ok(Some(active.entry));
        }
        Ok(None)
    }

    pub fn list_port_forwards(
        &self,
        target_id: Option<&str>,
    ) -> Result<Vec<PortForwardEntryRecord>, String> {
        self.prune_exited_forwards();
        let rt = self
            .runtime
            .lock()
            .map_err(|_| "SSH runtime lock poisoned".to_owned())?;
        let filter = target_id.map(str::trim).filter(|s| !s.is_empty());
        let mut out: Vec<PortForwardEntryRecord> = rt
            .forwards
            .values()
            .filter(|f| filter.is_none_or(|tid| f.target_id == tid))
            .map(|f| f.entry.clone())
            .collect();
        out.sort_by_key(|e| (e.local_port, e.remote_port));
        Ok(out)
    }

    pub fn list_unrestored_port_forwards(
        &self,
        target_id: &str,
    ) -> Result<Vec<UnrestoredPortForwardRecord>, String> {
        self.prune_exited_forwards();
        let rt = self
            .runtime
            .lock()
            .map_err(|_| "SSH runtime lock poisoned".to_owned())?;
        Ok(rt
            .unrestored
            .get(target_id.trim())
            .cloned()
            .unwrap_or_default())
    }

    pub fn remove_saved_port_forward(
        &self,
        target_id: &str,
        local_port: u16,
        remote_host: &str,
        remote_port: u16,
    ) -> Result<(), String> {
        let tid = target_id.trim();
        let mut guard = self
            .persisted
            .lock()
            .map_err(|_| "SSH hosts lock poisoned".to_owned())?;
        if let Some(target) = guard.targets.iter_mut().find(|t| t.id == tid) {
            let before = target.port_forwards.len();
            target.port_forwards.retain(|pf| {
                !(pf.local_port == local_port
                    && pf.remote_port == remote_port
                    && pf.remote_host.eq_ignore_ascii_case(remote_host))
            });
            if target.port_forwards.len() != before {
                self.save_locked(&guard)?;
            }
        }
        if let Ok(mut rt) = self.runtime.lock()
            && let Some(list) = rt.unrestored.get_mut(tid)
        {
            list.retain(|pf| {
                !(pf.local_port == local_port
                    && pf.remote_port == remote_port
                    && pf.remote_host.eq_ignore_ascii_case(remote_host))
            });
        }
        Ok(())
    }

    pub fn needs_passphrase_prompt(&self, target_id: &str) -> Result<bool, String> {
        let target = self.find_target(target_id)?;
        Ok(target.last_required_passphrase.unwrap_or(false))
    }

    fn spawn_port_forward_internal(
        &self,
        target: &SshTargetRecord,
        local_port: u16,
        remote_host: &str,
        remote_port: u16,
        label: Option<String>,
        persist_saved: bool,
    ) -> Result<PortForwardEntryRecord, String> {
        if local_port == 0 || remote_port == 0 {
            return Err("localPort and remotePort must be between 1 and 65535".to_owned());
        }
        let clean_remote_host = validate_forward_host(remote_host)?;
        self.prune_exited_forwards();

        {
            let rt = self
                .runtime
                .lock()
                .map_err(|_| "SSH runtime lock poisoned".to_owned())?;
            if rt
                .forwards
                .values()
                .any(|f| f.entry.local_port == local_port)
            {
                return Err(format!("local port {local_port} is already forwarded"));
            }
        }

        let args =
            build_ssh_port_forward_args(target, local_port, &clean_remote_host, remote_port)?;
        let mut cmd = StdCommand::new("ssh");
        apply_no_window_std(&mut cmd);
        cmd.args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("failed to start ssh port forward: {e}"))?;

        // Give ssh a brief moment to fail fast on bind conflict or immediate refusal.
        std::thread::sleep(Duration::from_millis(80));
        if let Ok(Some(status)) = child.try_wait() {
            let mut err_buf = String::new();
            if let Some(mut stderr) = child.stderr.take() {
                use std::io::Read;
                let _ = stderr.read_to_string(&mut err_buf);
            }
            let trimmed = err_buf.trim();
            return Err(if trimmed.is_empty() {
                format!("ssh port forward exited immediately with {status}")
            } else {
                trimmed.to_owned()
            });
        }

        let id = format!("pf-{}", Uuid::new_v4());
        let entry = PortForwardEntryRecord {
            id: id.clone(),
            connection_id: target.id.clone(),
            local_port,
            remote_host: clean_remote_host.clone(),
            remote_port,
            label: label.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()),
        };

        {
            let mut rt = self
                .runtime
                .lock()
                .map_err(|_| "SSH runtime lock poisoned".to_owned())?;
            rt.forwards.insert(
                id,
                ActivePortForward {
                    entry: entry.clone(),
                    target_id: target.id.clone(),
                    child,
                },
            );
        }

        if persist_saved {
            let mut guard = self
                .persisted
                .lock()
                .map_err(|_| "SSH hosts lock poisoned".to_owned())?;
            if let Some(stored) = guard.targets.iter_mut().find(|t| t.id == target.id) {
                stored.port_forwards.retain(|pf| {
                    !(pf.local_port == local_port
                        && pf.remote_port == remote_port
                        && pf.remote_host.eq_ignore_ascii_case(&clean_remote_host))
                });
                stored.port_forwards.push(SavedPortForwardRecord {
                    local_port,
                    remote_host: clean_remote_host,
                    remote_port,
                    label: entry.label.clone(),
                });
                self.save_locked(&guard)?;
            }
        }

        Ok(entry)
    }

    fn stop_forwards_for_target(&self, target_id: &str) {
        let mut to_stop = Vec::new();
        if let Ok(mut rt) = self.runtime.lock() {
            let ids: Vec<String> = rt
                .forwards
                .iter()
                .filter(|(_, f)| f.target_id == target_id)
                .map(|(id, _)| id.clone())
                .collect();
            for id in ids {
                if let Some(active) = rt.forwards.remove(&id) {
                    to_stop.push(active);
                }
            }
        }
        for mut active in to_stop {
            let _ = active.child.kill();
            let _ = active.child.wait();
        }
    }

    fn prune_exited_forwards(&self) {
        let Ok(mut rt) = self.runtime.lock() else {
            return;
        };
        let mut exited_ids = Vec::new();
        for (id, active) in rt.forwards.iter_mut() {
            if let Ok(Some(_)) = active.child.try_wait() {
                exited_ids.push(id.clone());
            }
        }
        for id in exited_ids {
            if let Some(active) = rt.forwards.remove(&id) {
                rt.unrestored.entry(active.target_id).or_default().push(
                    UnrestoredPortForwardRecord {
                        local_port: active.entry.local_port,
                        remote_host: active.entry.remote_host,
                        remote_port: active.entry.remote_port,
                        label: active.entry.label,
                        error: Some("SSH port forward process exited".to_owned()),
                        stopped: Some(true),
                    },
                );
            }
        }
    }
}

fn load_persisted_state(path: &Path) -> Result<PersistedSshHostsState, String> {
    match check_regular_file_present(path) {
        Ok(false) => Ok(PersistedSshHostsState::default()),
        Ok(true) => {
            let raw = fs::read_to_string(path)
                .map_err(|e| format!("failed to read SSH hosts state: {e}"))?;
            serde_json::from_str::<PersistedSshHostsState>(&raw)
                .map_err(|e| format!("corrupt SSH hosts state file: {e}"))
        }
        Err(e) => Err(format!("unsafe SSH hosts state path: {e}")),
    }
}

fn next_generation(state: &mut PersistedSshHostsState) -> u64 {
    state.next_generation = state.next_generation.saturating_add(1).max(1);
    state.next_generation
}

fn default_local_username() -> String {
    std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "root".to_owned())
}

fn validate_ssh_token(raw: &str, field: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_SSH_TOKEN_LEN
        || trimmed.starts_with('-')
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
        || trimmed.contains(['\'', '"', '`', ';', '|', '&', '$', '(', ')', '<', '>'])
    {
        return Err(format!("invalid SSH {field}: '{raw}'"));
    }
    Ok(trimmed.to_owned())
}

fn validate_ssh_optional_path(raw: Option<&str>, field: &str) -> Result<Option<String>, String> {
    let Some(val) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if val.len() > MAX_SSH_PATH_LEN || val.chars().any(char::is_control) || val.starts_with('-') {
        return Err(format!("invalid SSH {field}"));
    }
    Ok(Some(val.to_owned()))
}

fn validate_ssh_optional_token(raw: Option<&str>, field: &str) -> Result<Option<String>, String> {
    let Some(val) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    Ok(Some(validate_ssh_token(val, field)?))
}

fn validate_forward_host(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_SSH_TOKEN_LEN
        || trimmed.starts_with('-')
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '[' | ']'))
    {
        return Err(format!("invalid port forward host '{raw}'"));
    }
    Ok(trimmed.to_owned())
}

fn validate_remote_dir_path(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.len() > MAX_SSH_PATH_LEN || trimmed.chars().any(char::is_control) {
        return Err("invalid remote directory path".to_owned());
    }
    Ok(trimmed.to_owned())
}

fn posix_shell_single_quote(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 2);
    out.push('\'');
    for ch in input.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

fn parse_port_value(val: Option<&Value>, default_port: u16) -> Result<u16, String> {
    match val {
        None | Some(Value::Null) => Ok(default_port),
        Some(Value::Number(n)) => {
            let p = n
                .as_u64()
                .and_then(|v| u16::try_from(v).ok())
                .filter(|&v| v > 0)
                .ok_or_else(|| "SSH port must be between 1 and 65535".to_owned())?;
            Ok(p)
        }
        Some(Value::String(s)) => {
            let p = s
                .trim()
                .parse::<u16>()
                .ok()
                .filter(|&v| v > 0)
                .ok_or_else(|| "SSH port must be between 1 and 65535".to_owned())?;
            Ok(p)
        }
        Some(_) => Err("SSH port must be a valid integer".to_owned()),
    }
}

fn build_target_from_input(
    input: &Value,
    state: &mut PersistedSshHostsState,
) -> Result<SshTargetRecord, String> {
    let host_raw = input
        .get("host")
        .or_else(|| input.get("hostname"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let host = validate_ssh_token(host_raw, "host")?;

    let username_raw = input
        .get("username")
        .or_else(|| input.get("user"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let username = if username_raw.trim().is_empty() {
        default_local_username()
    } else {
        validate_ssh_token(username_raw, "username")?
    };

    let port = parse_port_value(input.get("port"), 22)?;
    let config_host = validate_ssh_optional_token(
        input.get("configHost").and_then(Value::as_str),
        "configHost",
    )?;
    let label = input
        .get("label")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| config_host.clone())
        .unwrap_or_else(|| host.clone());

    let identity_file = validate_ssh_optional_path(
        input.get("identityFile").and_then(Value::as_str),
        "identityFile",
    )?;
    let identity_agent = validate_ssh_optional_path(
        input.get("identityAgent").and_then(Value::as_str),
        "identityAgent",
    )?;
    let jump_host =
        validate_ssh_optional_token(input.get("jumpHost").and_then(Value::as_str), "jumpHost")?;
    let proxy_command = input
        .get("proxyCommand")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.chars().any(char::is_control))
        .map(ToOwned::to_owned);

    let source = input
        .get("source")
        .and_then(Value::as_str)
        .filter(|s| *s == "ssh-config" || *s == "manual")
        .map(ToOwned::to_owned)
        .or_else(|| Some("manual".to_owned()));

    let port_forwards = input
        .get("portForwards")
        .and_then(|v| serde_json::from_value::<Vec<SavedPortForwardRecord>>(v.clone()).ok())
        .unwrap_or_default();

    let generation = next_generation(state);
    Ok(SshTargetRecord {
        id: format!("ssh-{}", Uuid::new_v4()),
        label,
        config_host,
        host,
        port,
        username,
        identity_file,
        identity_file_none: input.get("identityFileNone").and_then(Value::as_bool),
        identity_agent,
        identities_only: input.get("identitiesOnly").and_then(Value::as_bool),
        gssapi_authentication: input.get("gssapiAuthentication").and_then(Value::as_bool),
        proxy_command,
        jump_host,
        source,
        relay_grace_period_seconds: input.get("relayGracePeriodSeconds").and_then(Value::as_u64),
        allow_remote_cli_control: input.get("allowRemoteCliControl").and_then(Value::as_bool),
        reconnect_on_launch: input.get("reconnectOnLaunch").and_then(Value::as_bool),
        last_required_passphrase: input.get("lastRequiredPassphrase").and_then(Value::as_bool),
        port_forwards,
        system_ssh_connection_reuse: input
            .get("systemSshConnectionReuse")
            .and_then(Value::as_bool),
        system_ssh_proxy_connection_reuse: input
            .get("systemSshProxyConnectionReuse")
            .and_then(Value::as_bool),
        remote_runtime: input
            .get("remoteRuntime")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        generation,
    })
}

fn apply_target_updates(target: &mut SshTargetRecord, updates: &Value) -> Result<(), String> {
    if let Some(v) = updates.get("label").and_then(Value::as_str) {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            target.label = trimmed.to_owned();
        }
    }
    if let Some(v) = updates.get("host").and_then(Value::as_str) {
        target.host = validate_ssh_token(v, "host")?;
    }
    if let Some(v) = updates.get("username").and_then(Value::as_str) {
        target.username = validate_ssh_token(v, "username")?;
    }
    if updates.get("port").is_some() {
        target.port = parse_port_value(updates.get("port"), target.port)?;
    }
    if let Some(v) = updates.get("configHost") {
        target.config_host = validate_ssh_optional_token(v.as_str(), "configHost")?;
    }
    if let Some(v) = updates.get("identityFile") {
        target.identity_file = validate_ssh_optional_path(v.as_str(), "identityFile")?;
    }
    if let Some(v) = updates.get("identityAgent") {
        target.identity_agent = validate_ssh_optional_path(v.as_str(), "identityAgent")?;
    }
    if let Some(v) = updates.get("jumpHost") {
        target.jump_host = validate_ssh_optional_token(v.as_str(), "jumpHost")?;
    }
    if let Some(v) = updates.get("proxyCommand") {
        target.proxy_command = v
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.chars().any(char::is_control))
            .map(ToOwned::to_owned);
    }
    if let Some(v) = updates.get("identityFileNone").and_then(Value::as_bool) {
        target.identity_file_none = Some(v);
    }
    if let Some(v) = updates.get("identitiesOnly").and_then(Value::as_bool) {
        target.identities_only = Some(v);
    }
    if let Some(v) = updates.get("gssapiAuthentication").and_then(Value::as_bool) {
        target.gssapi_authentication = Some(v);
    }
    if let Some(v) = updates.get("source").and_then(Value::as_str)
        && (v == "ssh-config" || v == "manual")
    {
        target.source = Some(v.to_owned());
    }
    if let Some(v) = updates
        .get("relayGracePeriodSeconds")
        .and_then(Value::as_u64)
    {
        target.relay_grace_period_seconds = Some(v);
    }
    if let Some(v) = updates
        .get("allowRemoteCliControl")
        .and_then(Value::as_bool)
    {
        target.allow_remote_cli_control = Some(v);
    }
    if let Some(v) = updates.get("reconnectOnLaunch").and_then(Value::as_bool) {
        target.reconnect_on_launch = Some(v);
    }
    if let Some(v) = updates
        .get("lastRequiredPassphrase")
        .and_then(Value::as_bool)
    {
        target.last_required_passphrase = Some(v);
    }
    if let Some(v) = updates
        .get("systemSshConnectionReuse")
        .and_then(Value::as_bool)
    {
        target.system_ssh_connection_reuse = Some(v);
    }
    if let Some(v) = updates
        .get("systemSshProxyConnectionReuse")
        .and_then(Value::as_bool)
    {
        target.system_ssh_proxy_connection_reuse = Some(v);
    }
    if let Some(v) = updates.get("remoteRuntime").and_then(Value::as_str) {
        target.remote_runtime = Some(v.to_owned());
    }
    if let Some(v) = updates.get("portForwards")
        && let Ok(parsed) = serde_json::from_value::<Vec<SavedPortForwardRecord>>(v.clone())
    {
        target.port_forwards = parsed;
    }
    Ok(())
}

/// Builds non-interactive `ssh` argv[] without shell interpolation.
pub fn build_ssh_base_args(
    target: &SshTargetRecord,
    connect_timeout_secs: u64,
) -> Result<Vec<String>, String> {
    let host = validate_ssh_token(&target.host, "host")?;
    let user = validate_ssh_token(&target.username, "username")?;

    let mut args = vec![
        "-o".to_owned(),
        "BatchMode=yes".to_owned(),
        "-o".to_owned(),
        format!("ConnectTimeout={connect_timeout_secs}"),
        "-o".to_owned(),
        "StrictHostKeyChecking=accept-new".to_owned(),
        "-p".to_owned(),
        target.port.to_string(),
    ];

    if let Some(ref key) = target.identity_file {
        let clean = validate_ssh_optional_path(Some(key), "identityFile")?;
        if let Some(k) = clean {
            args.push("-i".to_owned());
            args.push(k);
        }
    }
    if target.identities_only == Some(true) {
        args.push("-o".to_owned());
        args.push("IdentitiesOnly=yes".to_owned());
    }
    if let Some(ref jump) = target.jump_host {
        let clean_jump = validate_ssh_token(jump, "jumpHost")?;
        args.push("-J".to_owned());
        args.push(clean_jump);
    }

    args.push("--".to_owned());
    if let Some(ref alias) = target.config_host
        && target.source.as_deref() == Some("ssh-config")
    {
        let clean_alias = validate_ssh_token(alias, "configHost")?;
        args.push(clean_alias);
    } else {
        args.push(format!("{user}@{host}"));
    }

    Ok(args)
}

pub fn build_ssh_port_forward_args(
    target: &SshTargetRecord,
    local_port: u16,
    remote_host: &str,
    remote_port: u16,
) -> Result<Vec<String>, String> {
    let host = validate_ssh_token(&target.host, "host")?;
    let user = validate_ssh_token(&target.username, "username")?;
    let clean_remote_host = validate_forward_host(remote_host)?;

    let mut args = vec![
        "-o".to_owned(),
        "BatchMode=yes".to_owned(),
        "-o".to_owned(),
        "ConnectTimeout=10".to_owned(),
        "-o".to_owned(),
        "ExitOnForwardFailure=yes".to_owned(),
        "-o".to_owned(),
        "ServerAliveInterval=30".to_owned(),
        "-o".to_owned(),
        "ServerAliveCountMax=3".to_owned(),
        "-o".to_owned(),
        "StrictHostKeyChecking=accept-new".to_owned(),
        "-N".to_owned(),
        "-L".to_owned(),
        format!("127.0.0.1:{local_port}:{clean_remote_host}:{remote_port}"),
        "-p".to_owned(),
        target.port.to_string(),
    ];

    if let Some(ref key) = target.identity_file {
        let clean = validate_ssh_optional_path(Some(key), "identityFile")?;
        if let Some(k) = clean {
            args.push("-i".to_owned());
            args.push(k);
        }
    }
    if target.identities_only == Some(true) {
        args.push("-o".to_owned());
        args.push("IdentitiesOnly=yes".to_owned());
    }
    if let Some(ref jump) = target.jump_host {
        let clean_jump = validate_ssh_token(jump, "jumpHost")?;
        args.push("-J".to_owned());
        args.push(clean_jump);
    }

    args.push("--".to_owned());
    if let Some(ref alias) = target.config_host
        && target.source.as_deref() == Some("ssh-config")
    {
        let clean_alias = validate_ssh_token(alias, "configHost")?;
        args.push(clean_alias);
    } else {
        args.push(format!("{user}@{host}"));
    }

    Ok(args)
}

async fn run_ssh_command(
    args: &[String],
    limit: Duration,
) -> Result<(i32, String, String), String> {
    let mut cmd = TokioCommand::new("ssh");
    apply_no_window_tokio(&mut cmd);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let output = timeout(limit, cmd.output())
        .await
        .map_err(|_| format!("ssh command timed out after {}s", limit.as_secs()))?
        .map_err(|e| format!("failed to spawn ssh: {e}"))?;

    let code = output.status.code().unwrap_or(-1);
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    Ok((code, stdout, stderr))
}

async fn run_ssh_resolve_config(alias: &str) -> Option<SshConfigHostEntry> {
    let args = vec!["-G".to_owned(), "--".to_owned(), alias.to_owned()];
    let (code, stdout, _) = run_ssh_command(&args, Duration::from_secs(SSH_RESOLVE_TIMEOUT_SECS))
        .await
        .ok()?;
    if code != 0 || stdout.trim().is_empty() {
        return None;
    }

    let mut hostname = alias.to_owned();
    let mut port: u16 = 22;
    let mut username = default_local_username();
    let mut identity_files = Vec::new();
    let mut identity_agent = None;
    let mut identities_only = false;
    let mut forward_agent = false;
    let mut gssapi_authentication = None;
    let mut proxy_command = None;
    let mut proxy_use_fdpass = false;
    let mut jump_host = None;

    for line in stdout.lines() {
        let trimmed = line.trim();
        let Some((k, v)) = trimmed.split_once(char::is_whitespace) else {
            continue;
        };
        let val = v.trim();
        if val.is_empty() || val.eq_ignore_ascii_case("none") {
            continue;
        }
        match k.to_ascii_lowercase().as_str() {
            "hostname" => hostname = val.to_owned(),
            "port" => {
                if let Ok(p) = val.parse::<u16>()
                    && p > 0
                {
                    port = p;
                }
            }
            "user" => username = val.to_owned(),
            "identityfile" => identity_files.push(val.to_owned()),
            "identityagent" => identity_agent = Some(val.to_owned()),
            "identitiesonly" => identities_only = val.eq_ignore_ascii_case("yes"),
            "forwardagent" => forward_agent = val.eq_ignore_ascii_case("yes"),
            "gssapiauthentication" => {
                gssapi_authentication = Some(val.eq_ignore_ascii_case("yes"));
            }
            "proxycommand" => proxy_command = Some(val.to_owned()),
            "proxyusefdpass" => proxy_use_fdpass = val.eq_ignore_ascii_case("yes"),
            "proxyjump" => jump_host = Some(val.to_owned()),
            _ => {}
        }
    }

    Some(SshConfigHostEntry {
        alias: alias.to_owned(),
        hostname,
        port,
        username,
        identity_file: identity_files.first().cloned(),
        identity_files,
        identity_agent,
        identities_only,
        forward_agent,
        gssapi_authentication,
        proxy_command,
        proxy_use_fdpass,
        jump_host,
    })
}

fn classify_ssh_error_status(stderr: &str) -> &'static str {
    let low = stderr.to_ascii_lowercase();
    if low.contains("permission denied")
        || low.contains("authentication failed")
        || low.contains("passphrase")
        || low.contains("too many authentication failures")
    {
        "auth-failed"
    } else {
        "error"
    }
}

fn detect_remote_platform(uname_stdout: &str) -> &'static str {
    let low = uname_stdout.trim().to_ascii_lowercase();
    if low.contains("darwin") {
        "darwin"
    } else if low.contains("mingw") || low.contains("cygwin") || low.contains("windows") {
        "win32"
    } else {
        "linux"
    }
}

fn pick_available_local_port(preferred: u16) -> Result<u16, String> {
    if preferred > 0 && TcpListener::bind(("127.0.0.1", preferred)).is_ok() {
        return Ok(preferred);
    }
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| format!("failed to allocate local loopback port: {e}"))?;
    listener
        .local_addr()
        .map(|addr| addr.port())
        .map_err(|e| format!("failed to inspect allocated local port: {e}"))
}

/// Parses detailed `~/.ssh/config` host blocks, skipping wildcard entries.
pub fn parse_ssh_config_detailed(raw: &str) -> Vec<SshConfigHostEntry> {
    let mut hosts: Vec<SshConfigHostEntry> = Vec::new();
    let mut current: Vec<SshConfigHostEntry> = Vec::new();
    let default_user = default_local_username();

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.splitn(2, |c: char| c.is_whitespace() || c == '=');
        let Some(key) = parts.next() else {
            continue;
        };
        let Some(val_raw) = parts.next() else {
            continue;
        };
        let val = val_raw
            .trim()
            .trim_start_matches('=')
            .trim()
            .trim_matches('"');
        if val.is_empty() {
            continue;
        }

        if key.eq_ignore_ascii_case("Host") {
            hosts.append(&mut current);
            for alias in val.split_whitespace() {
                if alias.is_empty()
                    || alias.starts_with('!')
                    || alias.contains('*')
                    || alias.contains('?')
                {
                    continue;
                }
                current.push(SshConfigHostEntry {
                    alias: alias.to_owned(),
                    hostname: alias.to_owned(),
                    port: 22,
                    username: default_user.clone(),
                    identity_file: None,
                    identity_files: Vec::new(),
                    identity_agent: None,
                    identities_only: false,
                    forward_agent: false,
                    gssapi_authentication: None,
                    proxy_command: None,
                    proxy_use_fdpass: false,
                    jump_host: None,
                });
            }
            continue;
        }

        for entry in &mut current {
            if key.eq_ignore_ascii_case("HostName") {
                entry.hostname = val.to_owned();
            } else if key.eq_ignore_ascii_case("User") {
                entry.username = val.to_owned();
            } else if key.eq_ignore_ascii_case("Port") {
                if let Ok(p) = val.parse::<u16>()
                    && p > 0
                {
                    entry.port = p;
                }
            } else if key.eq_ignore_ascii_case("IdentityFile") {
                if entry.identity_file.is_none() {
                    entry.identity_file = Some(val.to_owned());
                }
                entry.identity_files.push(val.to_owned());
            } else if key.eq_ignore_ascii_case("IdentityAgent") {
                entry.identity_agent = Some(val.to_owned());
            } else if key.eq_ignore_ascii_case("IdentitiesOnly") {
                entry.identities_only = val.eq_ignore_ascii_case("yes");
            } else if key.eq_ignore_ascii_case("ForwardAgent") {
                entry.forward_agent = val.eq_ignore_ascii_case("yes");
            } else if key.eq_ignore_ascii_case("GSSAPIAuthentication") {
                entry.gssapi_authentication = Some(val.eq_ignore_ascii_case("yes"));
            } else if key.eq_ignore_ascii_case("ProxyCommand") {
                entry.proxy_command = Some(val.to_owned());
            } else if key.eq_ignore_ascii_case("ProxyUseFdpass") {
                entry.proxy_use_fdpass = val.eq_ignore_ascii_case("yes");
            } else if key.eq_ignore_ascii_case("ProxyJump") {
                entry.jump_host = Some(val.to_owned());
            }
        }
    }

    hosts.append(&mut current);
    hosts
}

/// Parses POSIX `ls -la` output into directory entries, skipping `.`, `..`, and `total` lines.
pub fn parse_ls_la_entries(raw: &str) -> Vec<SshBrowseDirEntry> {
    let mut entries = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("total ") {
            continue;
        }
        let first_char = trimmed.chars().next().unwrap_or('-');
        if !matches!(first_char, 'd' | '-' | 'l' | 'b' | 'c' | 'p' | 's') {
            continue;
        }
        // Standard `ls -la` has 8 whitespace-separated columns before filename.
        let mut rest = trimmed;
        let mut ok = true;
        for _ in 0..8 {
            let Some(ws_idx) = rest.find(char::is_whitespace) else {
                ok = false;
                break;
            };
            rest = rest[ws_idx..].trim_start();
        }
        if !ok || rest.is_empty() {
            continue;
        }
        let name = if first_char == 'l' {
            rest.split_once(" -> ").map_or(rest, |(lhs, _)| lhs)
        } else {
            rest
        };
        if name == "." || name == ".." || name.is_empty() {
            continue;
        }
        entries.push(SshBrowseDirEntry {
            name: name.to_owned(),
            is_directory: first_char == 'd',
        });
    }
    entries.sort_by(|a, b| {
        b.is_directory.cmp(&a.is_directory).then_with(|| {
            a.name
                .to_ascii_lowercase()
                .cmp(&b.name.to_ascii_lowercase())
        })
    });
    entries
}

fn opt_str<'a>(params: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for k in keys {
        if let Some(s) = params.get(*k).and_then(Value::as_str) {
            return Some(s);
        }
    }
    None
}

fn opt_u16(params: &Value, keys: &[&str]) -> Option<u16> {
    for k in keys {
        if let Some(n) = params.get(*k).and_then(Value::as_u64)
            && let Ok(v) = u16::try_from(n)
        {
            return Some(v);
        }
    }
    None
}

/// Dispatches RPC methods listed in [`SSH_HOSTS_RPC_METHODS`].
/// Returns `None` when `method` is not owned by this module.
pub async fn dispatch_ssh_hosts_rpc(
    manager: &SshHostsManager,
    method: &str,
    params: Value,
) -> Option<Result<Value, String>> {
    if !SSH_HOSTS_RPC_METHODS.contains(&method) {
        return None;
    }

    let result: Result<Value, String> = match method {
        "ssh.ext.getState" => {
            let target_id = opt_str(&params, &["targetId", "id"]);
            manager.get_state(target_id)
        }
        "ssh.ext.listTargetSummaries" => manager.list_target_summaries(),
        "ssh.ext.listTargets" => manager
            .list_targets()
            .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string())),
        "ssh.ext.listRemovedTargetLabels" => manager
            .list_removed_target_labels()
            .map(|labels| json!({ "labels": labels })),
        "ssh.ext.addTarget" => manager.add_target(&params),
        "ssh.ext.updateTarget" => {
            let id = opt_str(&params, &["id", "targetId"]).unwrap_or("");
            let updates = params.get("updates").unwrap_or(&params);
            manager
                .update_target(id, updates)
                .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
        }
        "ssh.ext.checkRemoveTarget" => {
            let id = opt_str(&params, &["id", "targetId"]).unwrap_or("");
            manager.check_remove_target(id)
        }
        "ssh.ext.removeTarget" => {
            let id = opt_str(&params, &["id", "targetId"]).unwrap_or("");
            manager.remove_target(id)
        }
        "ssh.ext.importConfig" => {
            let re_adopt = params
                .get("reAdopt")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            manager.import_config(re_adopt)
        }
        "ssh.ext.listConfigHosts" => {
            let query = opt_str(&params, &["query"]);
            let refresh = params
                .get("refresh")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            manager.list_config_hosts(query, refresh)
        }
        "ssh.ext.resolveConfigHost" => {
            let alias = opt_str(&params, &["alias"]).unwrap_or("");
            manager.resolve_config_host(alias).await
        }
        "ssh.ext.testConnection" => {
            let target_id = opt_str(&params, &["targetId", "id"]).unwrap_or("");
            manager.test_connection(target_id).await
        }
        "ssh.ext.connect" => {
            let target_id = opt_str(&params, &["targetId", "id"]).unwrap_or("");
            let automatic = params
                .get("automatic")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            manager.connect(target_id, automatic).await
        }
        "ssh.ext.disconnect" => {
            let target_id = opt_str(&params, &["targetId", "id"]).unwrap_or("");
            manager.disconnect(target_id)
        }
        "ssh.ext.browseDir" => {
            let target_id = opt_str(&params, &["targetId", "id"]).unwrap_or("");
            let dir_path = opt_str(&params, &["dirPath", "path"]).unwrap_or("");
            manager.browse_dir(target_id, dir_path).await
        }
        "ssh.ext.addPortForward" => {
            let target_id = opt_str(&params, &["targetId"]).unwrap_or("");
            let local_port = opt_u16(&params, &["localPort"]).unwrap_or(0);
            let remote_host = opt_str(&params, &["remoteHost"]).unwrap_or("127.0.0.1");
            let remote_port = opt_u16(&params, &["remotePort"]).unwrap_or(0);
            let label = opt_str(&params, &["label"]).map(ToOwned::to_owned);
            manager
                .add_port_forward(target_id, local_port, remote_host, remote_port, label)
                .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
        }
        "ssh.ext.updatePortForward" => {
            let id = opt_str(&params, &["id"]).unwrap_or("");
            let target_id = opt_str(&params, &["targetId"]).unwrap_or("");
            let local_port = opt_u16(&params, &["localPort"]).unwrap_or(0);
            let remote_host = opt_str(&params, &["remoteHost"]).unwrap_or("127.0.0.1");
            let remote_port = opt_u16(&params, &["remotePort"]).unwrap_or(0);
            let label = opt_str(&params, &["label"]).map(ToOwned::to_owned);
            manager
                .update_port_forward(id, target_id, local_port, remote_host, remote_port, label)
                .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
        }
        "ssh.ext.removePortForward" => {
            let id = opt_str(&params, &["id"]).unwrap_or("");
            manager
                .remove_port_forward(id)
                .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
        }
        "ssh.ext.ensurePortForward" => {
            let target_id = opt_str(&params, &["targetId"]).unwrap_or("");
            let remote_port = opt_u16(&params, &["remotePort"]).unwrap_or(0);
            let remote_host = opt_str(&params, &["remoteHost"]);
            manager.ensure_port_forward(target_id, remote_port, remote_host)
        }
        "ssh.ext.listPortForwards" => {
            let target_id = opt_str(&params, &["targetId"]);
            manager
                .list_port_forwards(target_id)
                .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
        }
        "ssh.ext.listUnrestoredPortForwards" => {
            let target_id = opt_str(&params, &["targetId"]).unwrap_or("");
            manager
                .list_unrestored_port_forwards(target_id)
                .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
        }
        "ssh.ext.removeSavedPortForward" => {
            let target_id = opt_str(&params, &["targetId"]).unwrap_or("");
            let local_port = opt_u16(&params, &["localPort"]).unwrap_or(0);
            let remote_host = opt_str(&params, &["remoteHost"]).unwrap_or("127.0.0.1");
            let remote_port = opt_u16(&params, &["remotePort"]).unwrap_or(0);
            manager
                .remove_saved_port_forward(target_id, local_port, remote_host, remote_port)
                .map(|()| json!({ "ok": true }))
        }
        "ssh.ext.listDetectedPorts" => Ok(json!([])),
        "ssh.ext.needsPassphrasePrompt" => {
            let target_id = opt_str(&params, &["targetId"]).unwrap_or("");
            manager.needs_passphrase_prompt(target_id).map(Value::Bool)
        }
        "ssh.ext.submitCredential" => Ok(json!({ "ok": true })),
        _ => return None,
    };

    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("harpia-ssh-hosts-{tag}-{}", Uuid::new_v4()));
        let _ = fs::create_dir_all(&dir);
        dir
    }

    #[test]
    fn parses_detailed_ssh_config_skipping_wildcards() {
        let raw = "\
# Global defaults
Host *
  ServerAliveInterval 60

Host dev-box staging-box
  HostName 10.20.30.40
  User ubuntu
  Port 2222
  IdentityFile ~/.ssh/id_ed25519
  IdentitiesOnly yes
  ForwardAgent yes
  ProxyJump bastion.internal
";
        let hosts = parse_ssh_config_detailed(raw);
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[0].alias, "dev-box");
        assert_eq!(hosts[0].hostname, "10.20.30.40");
        assert_eq!(hosts[0].username, "ubuntu");
        assert_eq!(hosts[0].port, 2222);
        assert_eq!(hosts[0].identity_file.as_deref(), Some("~/.ssh/id_ed25519"));
        assert!(hosts[0].identities_only);
        assert!(hosts[0].forward_agent);
        assert_eq!(hosts[0].jump_host.as_deref(), Some("bastion.internal"));
        assert_eq!(hosts[1].alias, "staging-box");
    }

    #[test]
    fn crud_import_persistence_and_tombstones_work() {
        let dir = temp_dir("crud");
        let cfg_path = dir.join("mock_ssh_config");
        let write_res = fs::write(
            &cfg_path,
            "Host prod-app\n  HostName 192.168.10.5\n  User deploy\n  Port 2200\n",
        );
        assert!(write_res.is_ok());

        let mgr = SshHostsManager::open_with_ssh_config(&dir, Some(cfg_path.clone()));
        assert!(mgr.is_ok());
        let Ok(mgr) = mgr else {
            return;
        };

        let listed_cfg = mgr.list_config_hosts(None, true);
        assert!(listed_cfg.is_ok());
        if let Ok(val) = listed_cfg {
            assert_eq!(val["totalHostCount"], 1);
            assert_eq!(val["newHostCount"], 1);
        }

        let imported = mgr.import_config(false);
        assert!(imported.is_ok());
        let targets = mgr.list_targets().unwrap_or_default();
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].label, "prod-app");
        assert_eq!(targets[0].port, 2200);

        let added = mgr.add_target(&json!({
            "target": {
                "label": "Custom Host",
                "host": "10.0.0.99",
                "port": 22,
                "username": "ops"
            }
        }));
        assert!(added.is_ok());
        let added_id = added
            .ok()
            .and_then(|v| v["target"]["id"].as_str().map(ToOwned::to_owned))
            .unwrap_or_default();
        assert!(!added_id.is_empty());

        let updated =
            mgr.update_target(&added_id, &json!({ "label": "Renamed Host", "port": 2222 }));
        assert!(updated.is_ok());
        if let Ok(t) = updated {
            assert_eq!(t.label, "Renamed Host");
            assert_eq!(t.port, 2222);
        }

        assert!(mgr.check_remove_target(&added_id).is_ok());
        assert!(mgr.remove_target(&added_id).is_ok());
        let removed_labels = mgr.list_removed_target_labels().unwrap_or_default();
        assert_eq!(
            removed_labels.get(&added_id).map(String::as_str),
            Some("Renamed Host")
        );

        // Reload from disk and verify persistence + 0600 permissions.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let meta = fs::metadata(mgr.storage_path());
            assert!(meta.is_ok());
            if let Ok(m) = meta {
                assert_eq!(m.permissions().mode() & 0o777, 0o600);
            }
        }

        let reloaded = SshHostsManager::open_with_ssh_config(&dir, Some(cfg_path));
        assert!(reloaded.is_ok());
        if let Ok(r) = reloaded {
            let reloaded_targets = r.list_targets().unwrap_or_default();
            assert_eq!(reloaded_targets.len(), 1);
            assert_eq!(reloaded_targets[0].label, "prod-app");
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_ssh_flag_injection_and_parses_ls_la() {
        let dir = temp_dir("validation");
        let mgr = SshHostsManager::open(&dir);
        assert!(mgr.is_ok());
        let Ok(mgr) = mgr else {
            return;
        };

        let bad_host = mgr.add_target(&json!({
            "target": {
                "label": "bad",
                "host": "-oProxyCommand=id",
                "port": 22,
                "username": "root"
            }
        }));
        assert!(bad_host.is_err());

        let bad_user = mgr.add_target(&json!({
            "target": {
                "label": "bad",
                "host": "example.com",
                "port": 22,
                "username": "root;rm -rf /"
            }
        }));
        assert!(bad_user.is_err());

        let ls_sample = "\
total 24
drwxr-xr-x 4 user group 4096 Jan 10 12:00 .
drwxr-xr-x 8 user group 4096 Jan 10 12:00 ..
drwxr-xr-x 2 user group 4096 Jan 10 12:00 src
-rw-r--r-- 1 user group  123 Jan 10 12:00 my notes.md
lrwxrwxrwx 1 user group   11 Jan 10 12:00 current -> releases/v1
";
        let entries = parse_ls_la_entries(ls_sample);
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].name, "src");
        assert!(entries[0].is_directory);
        assert_eq!(entries[1].name, "current");
        assert!(!entries[1].is_directory);
        assert_eq!(entries[2].name, "my notes.md");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn dispatcher_routes_known_and_ignores_unknown() {
        let dir = temp_dir("dispatch");
        let mgr = SshHostsManager::open(&dir);
        assert!(mgr.is_ok());
        let Ok(mgr) = mgr else {
            return;
        };

        let unknown = dispatch_ssh_hosts_rpc(&mgr, "unknown.method", json!({})).await;
        assert!(unknown.is_none());

        let summaries =
            dispatch_ssh_hosts_rpc(&mgr, "ssh.ext.listTargetSummaries", json!({})).await;
        assert!(matches!(summaries, Some(Ok(_))));

        let state = dispatch_ssh_hosts_rpc(&mgr, "ssh.ext.getState", json!({})).await;
        assert!(matches!(state, Some(Ok(_))));

        let _ = fs::remove_dir_all(&dir);
    }
}
