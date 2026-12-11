use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use harpia_vault::sealing::{
    HostSecretStore, fill_random_bytes, set_dir_mode_0700, set_file_mode_0600,
    write_atomic_owner_only,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::process::Command;
use tokio::sync::oneshot;
use uuid::Uuid;
use zeroize::Zeroizing;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const EXTRAS_STATE_FILE: &str = "extras-state.json";
const EXTRAS_SEAL_AAD: &str = "harpia.extras.v1";
const OPENAI_KEY_MAX_LEN: usize = 1024;
const MAX_DICTATION_CHUNK_BYTES: usize = 16_000 * 2 * 5;
const MAX_DICTATION_SESSION_BYTES: usize = 16_000 * 2 * 600;
const MAX_GOOGLE_CLIENT_FILE_BYTES: usize = 64 * 1024;
const MAX_PET_FILE_BYTES: usize = 10 * 1024 * 1024;
const MAX_APP_ICON_BYTES: usize = 10 * 1024 * 1024;
const MAX_FEEDBACK_IMAGES: usize = 8;
const MAX_FEEDBACK_IMAGE_BYTES: usize = 8 * 1024 * 1024;
const MAX_CODEX_WALK_DEPTH: usize = 8;
const MAX_CODEX_WALK_ENTRIES: usize = 50_000;
const DEFAULT_HTTP_TIMEOUT_SECS: u64 = 30;
const DEFAULT_CMD_TIMEOUT_SECS: u64 = 10;
const DEFAULT_PYTHON_EXEC_TIMEOUT_SECS: u64 = 30;
const DEFAULT_PDF_TIMEOUT_SECS: u64 = 30;

pub const VOICE_EMULATOR_EXTRAS_RPC_METHODS: &[&str] = &[
    // Voice Dictation (speech.ext.*)
    "speech.ext.getCatalog",
    "speech.ext.saveOpenAiApiKey",
    "speech.ext.clearOpenAiApiKey",
    "speech.ext.saveOpenAiCompatibleProvider",
    "speech.ext.clearOpenAiCompatibleProvider",
    "speech.ext.startDictation",
    "speech.ext.feedAudio",
    "speech.ext.finishDictation",
    "speech.ext.cancelDictation",
    "speech.ext.cleanUpDictation",
    // Mobile Emulator (emulator.ext.*)
    "emulator.ext.availability",
    "emulator.ext.attach",
    "emulator.ext.captureFrame",
    "emulator.ext.sendTouch",
    "emulator.ext.syncKeyboardLayout",
    "emulator.ext.shutdown",
    // Google OAuth (google.ext.*)
    "google.ext.status",
    "google.ext.client.import",
    "google.ext.client.export",
    "google.ext.default.set",
    "google.ext.signIn.start",
    "google.ext.signIn.wait",
    "google.ext.signIn.cancel",
    "google.ext.finishSignIn",
    "google.ext.disconnect",
    "google.ext.findDownloadedKey",
    // Python Notebook Kernel (notebook.ext.*)
    "notebook.ext.listPythonEnvironments",
    "notebook.ext.describePython",
    "notebook.ext.startKernel",
    "notebook.ext.execute",
    "notebook.ext.interrupt",
    "notebook.ext.shutdownKernel",
    // Desktop Extras (extras.*)
    "extras.hooks.check",
    "extras.hooks.inspectSetupScriptImports",
    "extras.hooks.readIssueCommand",
    "extras.hooks.writeIssueCommand",
    "extras.hooks.runApprovedSetup",
    "extras.docPreview.mintGrant",
    "extras.docPreview.authorizeDirectory",
    "extras.docPreview.revokeGrant",
    "extras.export.htmlToPdf",
    "extras.pet.read",
    "extras.pet.import",
    "extras.pet.delete",
    "extras.appIcon.importCustom",
    "extras.appIcon.readCustomPreview",
    "extras.appIcon.removeCustom",
    "extras.permissions.developerStatus",
    "extras.permissions.computerUseStatus",
    "extras.permissions.testLocalNetwork",
    "extras.feedback.submit",
    "extras.shells.status",
    "extras.repo.baseRefDefault",
    "extras.repo.checkCloneTarget",
    "extras.repo.show",
    "extras.worktree.adoptProvisionedRoot",
    "extras.worktree.prefetchCreateBase",
    "extras.worktree.previewNestedRemoval",
    "extras.worktree.resolveCallerParent",
    "extras.worktree.resolvePrBase",
    "extras.worktree.teardownMissingTerminals",
    "extras.project.checkSecretsReadiness",
    "extras.projectHostSetup.list",
    "extras.projectHostSetup.create",
    "extras.projectHostSetup.update",
    "extras.projectHostSetup.delete",
    "extras.projectHostSetup.setupExistingFolder",
    "extras.workspaceCleanup.codexHistoryDiskUsage",
    "extras.workspaceCleanup.releaseCodexHistoryDiskUsage",
    "extras.settings.mutateNativeChatSessionOptions",
    "extras.sidebarInputs.reportView",
];

// ---------------------------------------------------------------------------
// Time, encoding, hashing, and path validation helpers
// ---------------------------------------------------------------------------

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| u64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn random_hex(num_bytes: usize) -> Result<String, String> {
    let mut buf = vec![0u8; num_bytes];
    fill_random_bytes(&mut buf).map_err(|e| format!("csprng error: {e}"))?;
    let mut out = String::with_capacity(num_bytes * 2);
    for b in buf {
        out.push_str(&format!("{b:02x}"));
    }
    Ok(out)
}

const B64_STD: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

fn encode_base64(input: &[u8]) -> String {
    encode_base64_table(input, B64_STD, true)
}

fn encode_base64url(input: &[u8]) -> String {
    encode_base64_table(input, B64_URL, false)
}

fn encode_base64_table(input: &[u8], table: &[u8; 64], pad: bool) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let mut i = 0;
    while i + 3 <= input.len() {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8) | (input[i + 2] as u32);
        out.push(table[((n >> 18) & 0x3f) as usize] as char);
        out.push(table[((n >> 12) & 0x3f) as usize] as char);
        out.push(table[((n >> 6) & 0x3f) as usize] as char);
        out.push(table[(n & 0x3f) as usize] as char);
        i += 3;
    }
    let rem = input.len() - i;
    if rem == 1 {
        let n = (input[i] as u32) << 16;
        out.push(table[((n >> 18) & 0x3f) as usize] as char);
        out.push(table[((n >> 12) & 0x3f) as usize] as char);
        if pad {
            out.push('=');
            out.push('=');
        }
    } else if rem == 2 {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8);
        out.push(table[((n >> 18) & 0x3f) as usize] as char);
        out.push(table[((n >> 12) & 0x3f) as usize] as char);
        out.push(table[((n >> 6) & 0x3f) as usize] as char);
        if pad {
            out.push('=');
        }
    }
    out
}

fn decode_b64_val(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' | b'-' => Some(62),
        b'/' | b'_' => Some(63),
        _ => None,
    }
}

fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let cleaned: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if cleaned.is_empty() {
        return Ok(Vec::new());
    }
    if cleaned.len() % 4 == 1 {
        return Err("invalid base64 length".to_owned());
    }
    let mut out = Vec::with_capacity((cleaned.len() / 4) * 3 + 3);
    let mut i = 0;
    while i < cleaned.len() {
        let rem = cleaned.len() - i;
        let c0 = cleaned[i];
        let c1 = if rem > 1 { cleaned[i + 1] } else { b'=' };
        let c2 = if rem > 2 { cleaned[i + 2] } else { b'=' };
        let c3 = if rem > 3 { cleaned[i + 3] } else { b'=' };

        let v0 = decode_b64_val(c0).ok_or_else(|| "invalid base64 character".to_owned())?;
        let v1 = decode_b64_val(c1).ok_or_else(|| "invalid base64 character".to_owned())?;
        out.push((v0 << 2) | (v1 >> 4));
        if c2 != b'=' {
            let v2 = decode_b64_val(c2).ok_or_else(|| "invalid base64 character".to_owned())?;
            out.push((v1 << 4) | (v2 >> 2));
            if c3 != b'=' {
                let v3 = decode_b64_val(c3).ok_or_else(|| "invalid base64 character".to_owned())?;
                out.push((v2 << 6) | v3);
            }
        }
        i += 4;
    }
    Ok(out)
}

fn url_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn url_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3])
                && let Ok(val) = u8::from_str_radix(hex, 16)
            {
                out.push(val);
                i += 3;
                continue;
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn validate_safe_id(raw: &str, label: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err(format!("invalid {label}"));
    }
    if trimmed.contains("..")
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(format!("unsafe {label}"));
    }
    Ok(trimmed.to_owned())
}

fn validate_device_serial(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err("invalid device serial".to_owned());
    }
    if trimmed.starts_with('-')
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
    {
        return Err("unsafe device serial".to_owned());
    }
    Ok(trimmed.to_owned())
}

fn validate_relative_subpath(raw: &str) -> Result<String, String> {
    let normalized = raw.trim().replace('\\', "/");
    let stripped = normalized.trim_start_matches('/');
    if stripped.contains('\0') {
        return Err("invalid relative path".to_owned());
    }
    let path = Path::new(stripped);
    for comp in path.components() {
        match comp {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("relative path escapes root".to_owned());
            }
        }
    }
    Ok(stripped.to_owned())
}

fn validate_http_url(raw: &str, allow_http_local: bool) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() || trimmed.len() > 2048 || trimmed.contains('\0') {
        return Err("invalid URL".to_owned());
    }
    if trimmed.starts_with("https://") {
        return Ok(trimmed.to_owned());
    }
    if allow_http_local && trimmed.starts_with("http://") {
        return Ok(trimmed.to_owned());
    }
    Err("URL must use https://".to_owned())
}

fn node_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        "linux" => "linux",
        other => other,
    }
}

fn opt_str<'a>(params: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(s) = params.get(*key).and_then(Value::as_str) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
    }
    None
}

fn opt_bool(params: &Value, keys: &[&str]) -> Option<bool> {
    for key in keys {
        if let Some(b) = params.get(*key).and_then(Value::as_bool) {
            return Some(b);
        }
    }
    None
}

fn opt_u64(params: &Value, keys: &[&str]) -> Option<u64> {
    for key in keys {
        if let Some(n) = params.get(*key).and_then(Value::as_u64) {
            return Some(n);
        }
    }
    None
}

fn opt_f64(params: &Value, keys: &[&str]) -> Option<f64> {
    for key in keys {
        if let Some(n) = params.get(*key).and_then(Value::as_f64)
            && n.is_finite()
        {
            return Some(n);
        }
    }
    None
}

async fn run_cmd_capture(
    program: &str,
    args: &[&str],
    cwd: Option<&Path>,
    timeout: Duration,
) -> Result<std::process::Output, String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn {program}: {e}"))?;
    tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| format!("{program} timed out"))?
        .map_err(|e| format!("{program} failed: {e}"))
}

fn find_on_path(binary: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    let candidates: Vec<String> = if cfg!(windows) {
        if binary.ends_with(".exe") || binary.ends_with(".cmd") || binary.ends_with(".bat") {
            vec![binary.to_owned()]
        } else {
            vec![
                format!("{binary}.exe"),
                format!("{binary}.cmd"),
                binary.to_owned(),
            ]
        }
    } else {
        vec![binary.to_owned()]
    };
    for dir in std::env::split_paths(&path_var) {
        for cand in &candidates {
            let full = dir.join(cand);
            if full.is_file() {
                return Some(full);
            }
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Persisted state types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedOpenAiCompat {
    base_url: String,
    model: String,
    api_key_sealed: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedSpeechState {
    openai_api_key_sealed: Option<String>,
    openai_compat: Option<PersistedOpenAiCompat>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedGoogleClient {
    client_id: String,
    project_id: Option<String>,
    auth_uri: String,
    token_uri: String,
    redirect_uris: Vec<String>,
    client_secret_sealed: Option<String>,
    imported_at_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedGoogleAccount {
    email: String,
    name: Option<String>,
    picture: Option<String>,
    services: Vec<String>,
    access_token_sealed: Option<String>,
    refresh_token_sealed: Option<String>,
    expires_at_ms: Option<u64>,
    connected_at_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedGoogleState {
    client: Option<PersistedGoogleClient>,
    accounts: Vec<PersistedGoogleAccount>,
    default_account_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedPetEntry {
    id: String,
    label: String,
    file_name: String,
    mime_type: String,
    kind: String,
    created_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedProjectHostSetup {
    pub id: String,
    pub project_id: String,
    pub member_id: Option<String>,
    pub host_id: String,
    pub repo_id: String,
    pub path: String,
    pub display_name: String,
    pub kind: String,
    pub worktree_base_path: Option<String>,
    pub git_username: Option<String>,
    pub setup_state: String,
    pub setup_method: String,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedExtrasState {
    version: u32,
    speech: PersistedSpeechState,
    google: PersistedGoogleState,
    pets: Vec<PersistedPetEntry>,
    custom_app_icon_file: Option<String>,
    custom_app_icon_mime: Option<String>,
    project_host_setups: Vec<PersistedProjectHostSetup>,
    native_chat_session_options: BTreeMap<String, Value>,
}

// ---------------------------------------------------------------------------
// In-memory runtime state (dictation, emulator, oauth flows, kernels, grants)
// ---------------------------------------------------------------------------

struct ActiveDictationSession {
    model_id: String,
    worktree_id: Option<String>,
    file_path: PathBuf,
    sample_rate: u32,
    bytes_written: usize,
    last_seq: Option<u64>,
    audio_limit_reached: bool,
    created_at_ms: u64,
}

struct ActiveEmulatorDevice {
    width: u32,
    height: u32,
    keyboard_layout: String,
    attached_at_ms: u64,
}

struct PendingGoogleSignInFlow {
    flow_id: String,
    state: Zeroizing<String>,
    code_verifier: Zeroizing<String>,
    redirect_uri: String,
    services: Vec<String>,
    status: String,
    revision: u64,
    signed_in_account: Option<String>,
    error: Option<String>,
    created_at_ms: u64,
}

struct ActiveNotebookKernel {
    file_path: String,
    python_path: String,
    cwd: PathBuf,
    execution_count: u64,
    cancel_tx: Option<oneshot::Sender<()>>,
}

struct DocPreviewGrant {
    grant_id: String,
    root: PathBuf,
    entry_relative_path: String,
    authorized_dirs: HashSet<String>,
    created_at_ms: u64,
}

pub struct VoiceEmulatorExtrasManager {
    profile_dir: PathBuf,
    state_path: PathBuf,
    home_override: Option<PathBuf>,
    sealer: HostSecretStore,
    state: Mutex<PersistedExtrasState>,
    dictations: Mutex<HashMap<String, ActiveDictationSession>>,
    emulator_devices: Mutex<HashMap<String, ActiveEmulatorDevice>>,
    google_flows: Mutex<HashMap<String, PendingGoogleSignInFlow>>,
    notebook_kernels: Mutex<HashMap<String, ActiveNotebookKernel>>,
    doc_preview_grants: Mutex<HashMap<String, DocPreviewGrant>>,
    codex_usage_consumers: Mutex<HashSet<String>>,
    sidebar_view: Mutex<Option<Value>>,
    http: reqwest::Client,
}

impl std::fmt::Debug for VoiceEmulatorExtrasManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VoiceEmulatorExtrasManager")
            .field("profile_dir", &self.profile_dir)
            .finish()
    }
}

impl VoiceEmulatorExtrasManager {
    pub fn open(profile_dir: &Path) -> Result<Self, String> {
        Self::open_with_home(profile_dir, None)
    }

    pub fn open_with_home(
        profile_dir: &Path,
        home_override: Option<PathBuf>,
    ) -> Result<Self, String> {
        fs::create_dir_all(profile_dir)
            .map_err(|e| format!("failed to create extras profile dir: {e}"))?;
        let _ = set_dir_mode_0700(profile_dir);

        let vault_dir = profile_dir.join("vault");
        let sealer = HostSecretStore::open(&vault_dir)
            .map_err(|e| format!("failed to open extras secret store: {e}"))?;

        let state_path = profile_dir.join(EXTRAS_STATE_FILE);
        let mut persisted = if state_path.exists() {
            let raw =
                fs::read(&state_path).map_err(|e| format!("failed to read extras state: {e}"))?;
            serde_json::from_slice::<PersistedExtrasState>(&raw)
                .map_err(|e| format!("failed to parse extras state: {e}"))?
        } else {
            PersistedExtrasState::default()
        };
        if persisted.version == 0 {
            persisted.version = 1;
        }

        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(DEFAULT_HTTP_TIMEOUT_SECS))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("failed to build http client: {e}"))?;

        Ok(Self {
            profile_dir: profile_dir.to_path_buf(),
            state_path,
            home_override,
            sealer,
            state: Mutex::new(persisted),
            dictations: Mutex::new(HashMap::new()),
            emulator_devices: Mutex::new(HashMap::new()),
            google_flows: Mutex::new(HashMap::new()),
            notebook_kernels: Mutex::new(HashMap::new()),
            doc_preview_grants: Mutex::new(HashMap::new()),
            codex_usage_consumers: Mutex::new(HashSet::new()),
            sidebar_view: Mutex::new(None),
            http,
        })
    }

    fn home_dir(&self) -> Option<PathBuf> {
        self.home_override.clone().or_else(dirs::home_dir)
    }

    fn seal_secret(&self, plaintext: &str) -> Result<String, String> {
        let zeroized = Zeroizing::new(plaintext.as_bytes().to_vec());
        self.sealer
            .seal(&zeroized, EXTRAS_SEAL_AAD)
            .map_err(|e| format!("failed to seal secret: {e}"))
    }

    fn unseal_secret(&self, sealed: &str) -> Result<Zeroizing<String>, String> {
        let raw = self
            .sealer
            .unseal(sealed, EXTRAS_SEAL_AAD)
            .map_err(|e| format!("failed to unseal secret: {e}"))?;
        let text = String::from_utf8(raw.to_vec())
            .map_err(|_| "unsealed secret is not valid UTF-8".to_owned())?;
        Ok(Zeroizing::new(text))
    }

    fn persist_state_locked(&self, state: &PersistedExtrasState) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(state)
            .map_err(|e| format!("failed to serialize extras state: {e}"))?;
        write_atomic_owner_only(&self.state_path, &bytes)
            .map_err(|e| format!("failed to write extras state: {e}"))
    }

    // -----------------------------------------------------------------------
    // 1. Voice Dictation (speech.ext.*)
    // -----------------------------------------------------------------------

    pub fn speech_get_catalog(&self) -> Result<Value, String> {
        let local_whisper =
            find_on_path("whisper-cli").is_some() || find_on_path("whisper").is_some();

        let (openai_configured, compat_summary) = {
            let guard = self
                .state
                .lock()
                .map_err(|_| "extras state lock poisoned".to_owned())?;
            let openai_ok = guard.speech.openai_api_key_sealed.is_some();
            let compat = guard.speech.openai_compat.as_ref().map(|c| {
                json!({
                    "baseUrl": c.base_url,
                    "model": c.model,
                    "hasApiKey": c.api_key_sealed.is_some(),
                })
            });
            (openai_ok, compat)
        };

        let catalog = json!([
            {
                "id": "openai-whisper-1",
                "label": "OpenAI Whisper (Cloud)",
                "type": "openai",
                "provider": "openai",
                "language": "multilingual",
                "languages": ["en", "pt", "es", "fr", "de", "it", "ja", "ko", "zh"],
                "sampleRate": 16000,
                "streaming": false,
                "recommended": true
            },
            {
                "id": "openai-gpt-4o-mini-transcribe",
                "label": "OpenAI GPT-4o Mini Transcribe",
                "type": "openai",
                "provider": "openai",
                "language": "multilingual",
                "languages": ["en", "pt", "es", "fr", "de", "it", "ja", "ko", "zh"],
                "sampleRate": 16000,
                "streaming": false
            },
            {
                "id": "openai-compatible",
                "label": "OpenAI-Compatible Server",
                "type": "openai",
                "provider": "openai-compatible",
                "language": "multilingual",
                "languages": ["en", "pt", "es", "fr", "de", "it", "ja", "ko", "zh"],
                "sampleRate": 16000,
                "streaming": false
            },
            {
                "id": "local-whisper-cli",
                "label": "Local Whisper CLI",
                "type": "whisper",
                "provider": "local",
                "language": "multilingual",
                "languages": ["en", "pt", "es", "fr", "de", "it", "ja", "ko", "zh"],
                "sampleRate": 16000,
                "streaming": false
            }
        ]);

        let states = json!([
            {
                "id": "openai-whisper-1",
                "status": if openai_configured { "ready" } else { "not-downloaded" }
            },
            {
                "id": "openai-gpt-4o-mini-transcribe",
                "status": if openai_configured { "ready" } else { "not-downloaded" }
            },
            {
                "id": "openai-compatible",
                "status": if compat_summary.is_some() { "ready" } else { "not-downloaded" }
            },
            {
                "id": "local-whisper-cli",
                "status": if local_whisper { "ready" } else { "not-downloaded" }
            }
        ]);

        Ok(json!({
            "catalog": catalog,
            "states": states,
            "openAiApiKey": {
                "configured": openai_configured,
                "protection": if openai_configured { Value::String("sealed".to_owned()) } else { Value::Null }
            },
            "openAiCompatibleProvider": compat_summary,
            "localWhisperAvailable": local_whisper
        }))
    }

    pub fn speech_save_openai_api_key(&self, api_key: &str) -> Result<Value, String> {
        let trimmed = Zeroizing::new(api_key.trim().to_owned());
        if trimmed.is_empty() || trimmed.len() > OPENAI_KEY_MAX_LEN {
            return Err("OpenAI API key must be between 1 and 1024 characters".to_owned());
        }
        let sealed = self.seal_secret(&trimmed)?;
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "extras state lock poisoned".to_owned())?;
        guard.speech.openai_api_key_sealed = Some(sealed);
        self.persist_state_locked(&guard)?;
        Ok(json!({ "configured": true }))
    }

    pub fn speech_clear_openai_api_key(&self) -> Result<Value, String> {
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "extras state lock poisoned".to_owned())?;
        guard.speech.openai_api_key_sealed = None;
        self.persist_state_locked(&guard)?;
        Ok(json!({ "configured": false }))
    }

    pub fn speech_save_openai_compatible_provider(
        &self,
        base_url: &str,
        model: &str,
        api_key: &str,
    ) -> Result<Value, String> {
        let clean_url = validate_http_url(base_url, true)?;
        let clean_model = model.trim();
        if clean_model.is_empty() || clean_model.len() > 256 {
            return Err("model name is required".to_owned());
        }
        let clean_key = Zeroizing::new(api_key.trim().to_owned());
        if clean_key.len() > OPENAI_KEY_MAX_LEN {
            return Err("API key exceeds maximum length".to_owned());
        }

        let mut guard = self
            .state
            .lock()
            .map_err(|_| "extras state lock poisoned".to_owned())?;

        // Preserve existing sealed key when blank and baseUrl is unchanged.
        let sealed_key = if !clean_key.is_empty() {
            Some(self.seal_secret(&clean_key)?)
        } else if let Some(prev) = guard.speech.openai_compat.as_ref()
            && prev.base_url == clean_url
        {
            prev.api_key_sealed.clone()
        } else {
            None
        };

        let has_api_key = sealed_key.is_some();
        guard.speech.openai_compat = Some(PersistedOpenAiCompat {
            base_url: clean_url.clone(),
            model: clean_model.to_owned(),
            api_key_sealed: sealed_key,
        });
        self.persist_state_locked(&guard)?;
        Ok(json!({
            "ok": true,
            "provider": {
                "baseUrl": clean_url,
                "model": clean_model,
                "hasApiKey": has_api_key
            }
        }))
    }

    pub fn speech_clear_openai_compatible_provider(&self) -> Result<Value, String> {
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "extras state lock poisoned".to_owned())?;
        guard.speech.openai_compat = None;
        self.persist_state_locked(&guard)?;
        Ok(json!({ "ok": true }))
    }

    pub fn speech_start_dictation(
        &self,
        dictation_id: Option<&str>,
        model_id: Option<&str>,
        worktree_id: Option<&str>,
    ) -> Result<Value, String> {
        let id = match dictation_id {
            Some(raw) => validate_safe_id(raw, "dictationId")?,
            None => format!("dict-{}", Uuid::new_v4().simple()),
        };
        let dictation_dir = self.profile_dir.join("dictation");
        fs::create_dir_all(&dictation_dir)
            .map_err(|e| format!("failed to create dictation buffer directory: {e}"))?;
        let _ = set_dir_mode_0700(&dictation_dir);

        let file_path = dictation_dir.join(format!("{id}.pcm"));
        let mut opts = OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        opts.open(&file_path)
            .map_err(|e| format!("failed to create dictation audio buffer: {e}"))?;
        let _ = set_file_mode_0600(&file_path);

        let session = ActiveDictationSession {
            model_id: model_id.unwrap_or("openai-whisper-1").to_owned(),
            worktree_id: worktree_id.map(ToOwned::to_owned),
            file_path,
            sample_rate: 16_000,
            bytes_written: 0,
            last_seq: None,
            audio_limit_reached: false,
            created_at_ms: now_ms(),
        };

        let mut guard = self
            .dictations
            .lock()
            .map_err(|_| "dictations lock poisoned".to_owned())?;
        guard.insert(id.clone(), session);
        Ok(json!({
            "ok": true,
            "dictationId": id
        }))
    }

    pub fn speech_feed_audio(
        &self,
        dictation_id: &str,
        audio_base64: &str,
        sample_rate: u32,
        seq: Option<u64>,
    ) -> Result<Value, String> {
        let id = validate_safe_id(dictation_id, "dictationId")?;
        let chunk = decode_base64(audio_base64)?;
        if chunk.len() > MAX_DICTATION_CHUNK_BYTES {
            return Err("audio chunk exceeds maximum allowed size".to_owned());
        }

        let mut guard = self
            .dictations
            .lock()
            .map_err(|_| "dictations lock poisoned".to_owned())?;
        let session = guard
            .get_mut(&id)
            .ok_or_else(|| format!("dictation session not found: {id}"))?;

        if let Some(s) = seq {
            if let Some(prev) = session.last_seq
                && s <= prev
            {
                return Ok(json!({
                    "ok": true,
                    "text": "",
                    "audioLimitReached": session.audio_limit_reached,
                    "bytesReceived": session.bytes_written
                }));
            }
            session.last_seq = Some(s);
        }

        if sample_rate > 0 {
            session.sample_rate = sample_rate;
        }

        let remaining = MAX_DICTATION_SESSION_BYTES.saturating_sub(session.bytes_written);
        let to_write = chunk.len().min(remaining);
        if to_write > 0 {
            let mut file = OpenOptions::new()
                .append(true)
                .open(&session.file_path)
                .map_err(|e| format!("failed to append dictation audio: {e}"))?;
            file.write_all(&chunk[..to_write])
                .map_err(|e| format!("failed to write dictation audio: {e}"))?;
            session.bytes_written = session.bytes_written.saturating_add(to_write);
        }
        if session.bytes_written >= MAX_DICTATION_SESSION_BYTES {
            session.audio_limit_reached = true;
        }

        Ok(json!({
            "ok": true,
            "text": "",
            "audioLimitReached": session.audio_limit_reached,
            "bytesReceived": session.bytes_written
        }))
    }

    pub async fn speech_finish_dictation(
        &self,
        dictation_id: &str,
        language: Option<&str>,
    ) -> Result<Value, String> {
        let id = validate_safe_id(dictation_id, "dictationId")?;
        let session = {
            let mut guard = self
                .dictations
                .lock()
                .map_err(|_| "dictations lock poisoned".to_owned())?;
            guard
                .remove(&id)
                .ok_or_else(|| format!("dictation session not found: {id}"))?
        };

        let raw_bytes = fs::read(&session.file_path).unwrap_or_default();
        let _ = fs::remove_file(&session.file_path);

        if raw_bytes.is_empty() {
            return Ok(json!({
                "ok": true,
                "text": "",
                "provider": "none"
            }));
        }

        let (audio_bytes, filename, content_type) =
            prepare_audio_payload(&raw_bytes, session.sample_rate);
        let _ = (session.worktree_id, session.created_at_ms);

        // Snapshot credentials under lock, then drop lock before any async I/O.
        let (compat_cfg, openai_key_sealed) = {
            let guard = self
                .state
                .lock()
                .map_err(|_| "extras state lock poisoned".to_owned())?;
            (
                guard.speech.openai_compat.clone(),
                guard.speech.openai_api_key_sealed.clone(),
            )
        };

        let use_compat = session.model_id == "openai-compatible"
            || (openai_key_sealed.is_none() && compat_cfg.is_some());

        if use_compat && let Some(compat) = compat_cfg {
            let key = match compat.api_key_sealed.as_deref() {
                Some(sealed) => Some(self.unseal_secret(sealed)?),
                None => None,
            };
            let endpoint = format!(
                "{}/audio/transcriptions",
                compat.base_url.trim_end_matches('/')
            );
            let text = self
                .transcribe_via_openai_endpoint(
                    &endpoint,
                    &compat.model,
                    key.as_ref().map(|z| z.as_str()),
                    &audio_bytes,
                    filename,
                    content_type,
                    language,
                )
                .await?;
            return Ok(json!({
                "ok": true,
                "text": text,
                "provider": "openai-compatible"
            }));
        }

        if session.model_id != "local-whisper-cli"
            && let Some(sealed) = openai_key_sealed.as_deref()
        {
            let key = self.unseal_secret(sealed)?;
            let api_model = if session.model_id == "openai-gpt-4o-mini-transcribe" {
                "gpt-4o-mini-transcribe"
            } else {
                "whisper-1"
            };
            let text = self
                .transcribe_via_openai_endpoint(
                    "https://api.openai.com/v1/audio/transcriptions",
                    api_model,
                    Some(key.as_str()),
                    &audio_bytes,
                    filename,
                    content_type,
                    language,
                )
                .await?;
            return Ok(json!({
                "ok": true,
                "text": text,
                "provider": "openai"
            }));
        }

        // Local whisper-cli / whisper binary fallback
        let text = self
            .transcribe_via_local_whisper(&id, &audio_bytes, language)
            .await?;
        Ok(json!({
            "ok": true,
            "text": text,
            "provider": "local"
        }))
    }

    #[allow(clippy::too_many_arguments)]
    async fn transcribe_via_openai_endpoint(
        &self,
        endpoint: &str,
        model: &str,
        api_key: Option<&str>,
        audio_bytes: &[u8],
        filename: &str,
        content_type: &str,
        language: Option<&str>,
    ) -> Result<String, String> {
        let boundary = format!("----HarpiaBoundary{}", Uuid::new_v4().simple());
        let body = build_multipart_audio_body(
            &boundary,
            model,
            audio_bytes,
            filename,
            content_type,
            language,
        );

        let mut req = self
            .http
            .post(endpoint)
            .header(
                reqwest::header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(body);
        if let Some(key) = api_key {
            let auth_header = Zeroizing::new(format!("Bearer {key}"));
            req = req.header(reqwest::header::AUTHORIZATION, auth_header.as_str());
        }

        let resp = req
            .send()
            .await
            .map_err(|e| format!("transcription request failed: {e}"))?;
        let status = resp.status();
        let resp_text = resp
            .text()
            .await
            .map_err(|e| format!("failed to read transcription response: {e}"))?;
        if !status.is_success() {
            let snippet: String = resp_text.chars().take(240).collect();
            return Err(format!(
                "transcription API returned HTTP {}: {snippet}",
                status.as_u16()
            ));
        }
        if let Ok(parsed) = serde_json::from_str::<Value>(&resp_text)
            && let Some(t) = parsed.get("text").and_then(Value::as_str)
        {
            return Ok(t.trim().to_owned());
        }
        Ok(resp_text.trim().to_owned())
    }

    async fn transcribe_via_local_whisper(
        &self,
        id: &str,
        wav_bytes: &[u8],
        language: Option<&str>,
    ) -> Result<String, String> {
        let wav_path = self.profile_dir.join("dictation").join(format!("{id}.wav"));
        write_atomic_owner_only(&wav_path, wav_bytes)
            .map_err(|e| format!("failed to write temporary wav file: {e}"))?;

        let result = async {
            if let Some(bin) = find_on_path("whisper-cli") {
                let mut args: Vec<String> = vec![
                    "-f".to_owned(),
                    wav_path.display().to_string(),
                    "--no-timestamps".to_owned(),
                ];
                if let Some(lang) = language.filter(|l| !l.is_empty() && *l != "auto") {
                    args.push("-l".to_owned());
                    args.push(lang.to_owned());
                }
                let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
                let out = run_cmd_capture(
                    &bin.display().to_string(),
                    &arg_refs,
                    None,
                    Duration::from_secs(60),
                )
                .await?;
                if !out.status.success() {
                    let stderr = String::from_utf8_lossy(&out.stderr);
                    return Err(format!("whisper-cli failed: {}", stderr.trim()));
                }
                return Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned());
            }

            if let Some(bin) = find_on_path("whisper") {
                let out_dir = self.profile_dir.join("dictation");
                let mut args: Vec<String> = vec![
                    wav_path.display().to_string(),
                    "--output_format".to_owned(),
                    "txt".to_owned(),
                    "--output_dir".to_owned(),
                    out_dir.display().to_string(),
                ];
                if let Some(lang) = language.filter(|l| !l.is_empty() && *l != "auto") {
                    args.push("--language".to_owned());
                    args.push(lang.to_owned());
                }
                let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
                let out = run_cmd_capture(
                    &bin.display().to_string(),
                    &arg_refs,
                    None,
                    Duration::from_secs(60),
                )
                .await?;
                let txt_path = out_dir.join(format!("{id}.txt"));
                let text = fs::read_to_string(&txt_path)
                    .unwrap_or_else(|_| String::from_utf8_lossy(&out.stdout).into_owned());
                let _ = fs::remove_file(&txt_path);
                if !out.status.success() && text.trim().is_empty() {
                    let stderr = String::from_utf8_lossy(&out.stderr);
                    return Err(format!("whisper failed: {}", stderr.trim()));
                }
                return Ok(text.trim().to_owned());
            }

            Err(
                "No speech transcription provider configured. Save an OpenAI API key, configure an OpenAI-compatible server, or install whisper-cli."
                    .to_owned(),
            )
        }
        .await;

        let _ = fs::remove_file(&wav_path);
        result
    }

    pub fn speech_cancel_dictation(&self, dictation_id: &str) -> Result<Value, String> {
        let id = validate_safe_id(dictation_id, "dictationId")?;
        let removed = {
            let mut guard = self
                .dictations
                .lock()
                .map_err(|_| "dictations lock poisoned".to_owned())?;
            guard.remove(&id)
        };
        if let Some(session) = removed {
            let _ = fs::remove_file(&session.file_path);
        }
        let wav_path = self.profile_dir.join("dictation").join(format!("{id}.wav"));
        let _ = fs::remove_file(&wav_path);
        Ok(json!({ "ok": true }))
    }

    pub fn speech_clean_up_dictation(
        &self,
        text: &str,
        remove_filler_words: bool,
        correction_word: Option<&str>,
        terms: &[String],
    ) -> Value {
        let started = now_ms();
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return json!({ "status": "off" });
        }
        let cleaned = clean_dictation_text(trimmed, remove_filler_words, correction_word, terms);
        let elapsed_ms = now_ms().saturating_sub(started);
        json!({
            "status": "cleaned",
            "text": cleaned,
            "agentLabel": "Harpia Local Cleanup",
            "model": "deterministic-pipeline",
            "elapsedMs": elapsed_ms
        })
    }

    // -----------------------------------------------------------------------
    // 2. Mobile Emulator (emulator.ext.*)
    // -----------------------------------------------------------------------

    pub async fn emulator_availability(&self) -> Result<Value, String> {
        let adb_bin = find_on_path("adb");
        let emu_bin = find_on_path("emulator");
        let mut devices: Vec<Value> = Vec::new();
        let mut avds: Vec<String> = Vec::new();
        #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
        let mut simulators: Vec<Value> = Vec::new();

        if let Some(adb) = &adb_bin
            && let Ok(out) = run_cmd_capture(
                &adb.display().to_string(),
                &["devices", "-l"],
                None,
                Duration::from_secs(5),
            )
            .await
            && out.status.success()
        {
            let stdout = String::from_utf8_lossy(&out.stdout);
            for line in stdout.lines().skip(1) {
                let parts: Vec<&str> = line.split_whitespace().collect();
                if parts.len() >= 2 {
                    let serial = parts[0];
                    let state = parts[1];
                    let mut model = None;
                    for kv in &parts[2..] {
                        if let Some(m) = kv.strip_prefix("model:") {
                            model = Some(m.replace('_', " "));
                        }
                    }
                    devices.push(json!({
                        "serial": serial,
                        "deviceId": serial,
                        "state": state,
                        "backend": "android",
                        "model": model.unwrap_or_else(|| serial.to_owned()),
                        "online": state == "device"
                    }));
                }
            }
        }

        if let Some(emu) = &emu_bin
            && let Ok(out) = run_cmd_capture(
                &emu.display().to_string(),
                &["-list-avds"],
                None,
                Duration::from_secs(5),
            )
            .await
            && out.status.success()
        {
            let stdout = String::from_utf8_lossy(&out.stdout);
            for line in stdout.lines() {
                let name = line.trim();
                if !name.is_empty() {
                    avds.push(name.to_owned());
                }
            }
        }

        #[cfg(target_os = "macos")]
        if let Some(xcrun) = find_on_path("xcrun")
            && let Ok(out) = run_cmd_capture(
                &xcrun.display().to_string(),
                &["simctl", "list", "devices", "booted", "--json"],
                None,
                Duration::from_secs(5),
            )
            .await
            && out.status.success()
            && let Ok(parsed) = serde_json::from_slice::<Value>(&out.stdout)
            && let Some(dev_map) = parsed.get("devices").and_then(Value::as_object)
        {
            for (runtime, list) in dev_map {
                if let Some(arr) = list.as_array() {
                    for item in arr {
                        if let Some(udid) = item.get("udid").and_then(Value::as_str) {
                            simulators.push(json!({
                                "udid": udid,
                                "name": item.get("name").and_then(Value::as_str).unwrap_or(udid),
                                "state": item.get("state").and_then(Value::as_str).unwrap_or("Booted"),
                                "runtime": runtime,
                                "backend": "ios"
                            }));
                        }
                    }
                }
            }
        }

        let available = adb_bin.is_some() || emu_bin.is_some() || !simulators.is_empty();
        Ok(json!({
            "available": available,
            "adbAvailable": adb_bin.is_some(),
            "emulatorAvailable": emu_bin.is_some(),
            "devices": devices,
            "avds": avds,
            "simulators": simulators
        }))
    }

    pub async fn emulator_attach(&self, serial_opt: Option<&str>) -> Result<Value, String> {
        let serial = match serial_opt {
            Some(s) => validate_device_serial(s)?,
            None => {
                let avail = self.emulator_availability().await?;
                avail
                    .get("devices")
                    .and_then(Value::as_array)
                    .and_then(|arr| {
                        arr.iter()
                            .find(|d| d.get("online").and_then(Value::as_bool) == Some(true))
                            .or_else(|| arr.first())
                            .and_then(|d| d.get("serial").and_then(Value::as_str))
                            .map(ToOwned::to_owned)
                    })
                    .ok_or_else(|| {
                        "no online Android device or emulator found via adb".to_owned()
                    })?
            }
        };

        let capture = self.capture_adb_png(&serial).await;
        let (frame_b64, width, height, capture_err) = match capture {
            Ok((b64, w, h)) => (Some(b64), w, h, None),
            Err(e) => (None, 1080, 2400, Some(e)),
        };

        {
            let mut guard = self
                .emulator_devices
                .lock()
                .map_err(|_| "emulator lock poisoned".to_owned())?;
            guard.insert(
                serial.clone(),
                ActiveEmulatorDevice {
                    width,
                    height,
                    keyboard_layout: "en-US".to_owned(),
                    attached_at_ms: now_ms(),
                },
            );
        }

        Ok(json!({
            "ok": frame_b64.is_some(),
            "deviceId": serial,
            "serial": serial,
            "backend": "android",
            "frameBase64": frame_b64,
            "mimeType": "image/png",
            "width": width,
            "height": height,
            "error": capture_err
        }))
    }

    pub async fn emulator_capture_frame(&self, serial_opt: Option<&str>) -> Result<Value, String> {
        let serial = self.resolve_emulator_serial(serial_opt)?;
        let (frame_b64, width, height) = self.capture_adb_png(&serial).await?;
        if let Ok(mut guard) = self.emulator_devices.lock()
            && let Some(dev) = guard.get_mut(&serial)
        {
            dev.width = width;
            dev.height = height;
            let _ = dev.attached_at_ms;
        }
        Ok(json!({
            "ok": true,
            "serial": serial,
            "deviceId": serial,
            "frameBase64": frame_b64,
            "mimeType": "image/png",
            "width": width,
            "height": height
        }))
    }

    async fn capture_adb_png(&self, serial: &str) -> Result<(String, u32, u32), String> {
        let adb = find_on_path("adb").ok_or_else(|| "adb binary not found on PATH".to_owned())?;
        let out = run_cmd_capture(
            &adb.display().to_string(),
            &["-s", serial, "exec-out", "screencap", "-p"],
            None,
            Duration::from_secs(8),
        )
        .await?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr);
            return Err(format!("adb screencap failed: {}", stderr.trim()));
        }
        let png = &out.stdout;
        if png.len() < 24 || &png[..8] != b"\x89PNG\r\n\x1a\n" {
            return Err("adb screencap did not return valid PNG data".to_owned());
        }
        let width = u32::from_be_bytes([png[16], png[17], png[18], png[19]]);
        let height = u32::from_be_bytes([png[20], png[21], png[22], png[23]]);
        Ok((encode_base64(png), width.max(1), height.max(1)))
    }

    fn resolve_emulator_serial(&self, serial_opt: Option<&str>) -> Result<String, String> {
        if let Some(s) = serial_opt {
            return validate_device_serial(s);
        }
        let guard = self
            .emulator_devices
            .lock()
            .map_err(|_| "emulator lock poisoned".to_owned())?;
        guard
            .keys()
            .next()
            .cloned()
            .ok_or_else(|| "no emulator device attached".to_owned())
    }

    fn device_dimensions(&self, serial: &str) -> (u32, u32) {
        self.emulator_devices
            .lock()
            .ok()
            .and_then(|g| g.get(serial).map(|d| (d.width, d.height)))
            .unwrap_or((1080, 2400))
    }

    pub async fn emulator_send_touch(&self, params: &Value) -> Result<Value, String> {
        let serial =
            self.resolve_emulator_serial(opt_str(params, &["serial", "deviceId", "device"]))?;
        let adb = find_on_path("adb").ok_or_else(|| "adb binary not found on PATH".to_owned())?;
        let (width, height) = self.device_dimensions(&serial);

        let kind = opt_str(params, &["kind", "action"]).unwrap_or("tap");
        let adb_str = adb.display().to_string();

        match kind {
            "swipe" | "gesture" => {
                let x1 = scale_coord(
                    opt_f64(params, &["x1", "startX", "x"]).unwrap_or(0.5),
                    width,
                );
                let y1 = scale_coord(
                    opt_f64(params, &["y1", "startY", "y"]).unwrap_or(0.5),
                    height,
                );
                let x2 = scale_coord(opt_f64(params, &["x2", "endX"]).unwrap_or(0.5), width);
                let y2 = scale_coord(opt_f64(params, &["y2", "endY"]).unwrap_or(0.5), height);
                let dur = opt_u64(params, &["durationMs"]).unwrap_or(250).min(5000);
                let sx1 = x1.to_string();
                let sy1 = y1.to_string();
                let sx2 = x2.to_string();
                let sy2 = y2.to_string();
                let sdur = dur.to_string();
                let out = run_cmd_capture(
                    &adb_str,
                    &[
                        "-s", &serial, "shell", "input", "swipe", &sx1, &sy1, &sx2, &sy2, &sdur,
                    ],
                    None,
                    Duration::from_secs(5),
                )
                .await?;
                if !out.status.success() {
                    return Err(format!(
                        "adb swipe failed: {}",
                        String::from_utf8_lossy(&out.stderr).trim()
                    ));
                }
            }
            "button" | "key" => {
                let name = opt_str(params, &["name", "key"]).unwrap_or("HOME");
                let keycode = map_android_keycode(name);
                let out = run_cmd_capture(
                    &adb_str,
                    &["-s", &serial, "shell", "input", "keyevent", keycode],
                    None,
                    Duration::from_secs(5),
                )
                .await?;
                if !out.status.success() {
                    return Err(format!(
                        "adb keyevent failed: {}",
                        String::from_utf8_lossy(&out.stderr).trim()
                    ));
                }
            }
            "type" | "text" => {
                let raw_text = params.get("text").and_then(Value::as_str).unwrap_or("");
                let escaped = escape_adb_input_text(raw_text);
                if !escaped.is_empty() {
                    let out = run_cmd_capture(
                        &adb_str,
                        &["-s", &serial, "shell", "input", "text", &escaped],
                        None,
                        Duration::from_secs(5),
                    )
                    .await?;
                    if !out.status.success() {
                        return Err(format!(
                            "adb input text failed: {}",
                            String::from_utf8_lossy(&out.stderr).trim()
                        ));
                    }
                }
            }
            "rotate" => {
                let orientation = opt_str(params, &["orientation"]).unwrap_or("portrait");
                let rot = match orientation {
                    "landscape_left" => "1",
                    "portrait_upside_down" => "2",
                    "landscape_right" => "3",
                    _ => "0",
                };
                let _ = run_cmd_capture(
                    &adb_str,
                    &[
                        "-s",
                        &serial,
                        "shell",
                        "settings",
                        "put",
                        "system",
                        "accelerometer_rotation",
                        "0",
                    ],
                    None,
                    Duration::from_secs(5),
                )
                .await;
                let out = run_cmd_capture(
                    &adb_str,
                    &[
                        "-s",
                        &serial,
                        "shell",
                        "settings",
                        "put",
                        "system",
                        "user_rotation",
                        rot,
                    ],
                    None,
                    Duration::from_secs(5),
                )
                .await?;
                if !out.status.success() {
                    return Err(format!(
                        "adb rotate failed: {}",
                        String::from_utf8_lossy(&out.stderr).trim()
                    ));
                }
            }
            _ => {
                let px = scale_coord(opt_f64(params, &["x"]).unwrap_or(0.5), width);
                let py = scale_coord(opt_f64(params, &["y"]).unwrap_or(0.5), height);
                let sx = px.to_string();
                let sy = py.to_string();
                let out = run_cmd_capture(
                    &adb_str,
                    &["-s", &serial, "shell", "input", "tap", &sx, &sy],
                    None,
                    Duration::from_secs(5),
                )
                .await?;
                if !out.status.success() {
                    return Err(format!(
                        "adb tap failed: {}",
                        String::from_utf8_lossy(&out.stderr).trim()
                    ));
                }
            }
        }

        Ok(json!({ "ok": true, "serial": serial }))
    }

    pub fn emulator_sync_keyboard_layout(
        &self,
        serial_opt: Option<&str>,
        layout: Option<&str>,
    ) -> Result<Value, String> {
        let layout_str = layout.unwrap_or("en-US").trim().to_owned();
        if let Ok(mut guard) = self.emulator_devices.lock() {
            if let Some(serial) = serial_opt
                && let Some(dev) = guard.get_mut(serial)
            {
                dev.keyboard_layout = layout_str.clone();
            } else {
                for dev in guard.values_mut() {
                    dev.keyboard_layout = layout_str.clone();
                }
            }
        }
        Ok(json!({ "ok": true, "layout": layout_str }))
    }

    pub async fn emulator_shutdown(&self, serial_opt: Option<&str>) -> Result<Value, String> {
        let serial = self.resolve_emulator_serial(serial_opt);
        if let Ok(ref s) = serial {
            if let Ok(mut guard) = self.emulator_devices.lock() {
                guard.remove(s);
            }
            if let Some(adb) = find_on_path("adb") {
                let _ = run_cmd_capture(
                    &adb.display().to_string(),
                    &["-s", s, "emu", "kill"],
                    None,
                    Duration::from_secs(5),
                )
                .await;
            }
        }
        Ok(json!({
            "ok": true,
            "serial": serial.ok()
        }))
    }

    // -----------------------------------------------------------------------
    // 3. Google OAuth (google.ext.*)
    // -----------------------------------------------------------------------

    pub fn google_status(&self) -> Result<Value, String> {
        let guard = self
            .state
            .lock()
            .map_err(|_| "extras state lock poisoned".to_owned())?;
        let accounts: Vec<Value> = guard
            .google
            .accounts
            .iter()
            .map(|a| {
                json!({
                    "email": a.email,
                    "name": a.name,
                    "picture": a.picture,
                    "services": a.services,
                    "connectedAt": a.connected_at_ms,
                    "hasRefreshToken": a.refresh_token_sealed.is_some(),
                    "isDefault": guard.google.default_account_id.as_deref() == Some(a.email.as_str())
                })
            })
            .collect();
        let has_client = guard.google.client.is_some();
        let client_id = guard.google.client.as_ref().map(|c| c.client_id.clone());
        let project_id = guard
            .google
            .client
            .as_ref()
            .and_then(|c| c.project_id.clone());
        Ok(json!({
            "connected": !accounts.is_empty(),
            "hasClient": has_client,
            "clientId": client_id,
            "projectId": project_id,
            "accounts": accounts,
            "defaultAccountId": guard.google.default_account_id
        }))
    }

    pub fn google_client_import(&self, file_text: &str) -> Result<Value, String> {
        if file_text.len() > MAX_GOOGLE_CLIENT_FILE_BYTES {
            return Err("Google OAuth client file exceeds 64 KB limit".to_owned());
        }
        let parsed: Value = serde_json::from_str(file_text)
            .map_err(|e| format!("invalid Google OAuth client JSON: {e}"))?;
        let inner = parsed
            .get("installed")
            .or_else(|| parsed.get("web"))
            .unwrap_or(&parsed);

        let client_id = inner
            .get("client_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Google client JSON is missing client_id".to_owned())?
            .to_owned();
        let project_id = inner
            .get("project_id")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        let auth_uri = inner
            .get("auth_uri")
            .and_then(Value::as_str)
            .unwrap_or("https://accounts.google.com/o/oauth2/v2/auth");
        let auth_uri = validate_http_url(auth_uri, false)?;
        let token_uri = inner
            .get("token_uri")
            .and_then(Value::as_str)
            .unwrap_or("https://oauth2.googleapis.com/token");
        let token_uri = validate_http_url(token_uri, false)?;
        let redirect_uris: Vec<String> = inner
            .get("redirect_uris")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .unwrap_or_else(|| vec!["http://127.0.0.1".to_owned()]);

        let client_secret_sealed = match inner
            .get("client_secret")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(secret) => Some(self.seal_secret(secret)?),
            None => None,
        };

        let mut guard = self
            .state
            .lock()
            .map_err(|_| "extras state lock poisoned".to_owned())?;
        guard.google.client = Some(PersistedGoogleClient {
            client_id: client_id.clone(),
            project_id: project_id.clone(),
            auth_uri,
            token_uri,
            redirect_uris,
            client_secret_sealed,
            imported_at_ms: now_ms(),
        });
        self.persist_state_locked(&guard)?;
        Ok(json!({
            "ok": true,
            "clientId": client_id,
            "projectId": project_id
        }))
    }

    pub fn google_client_export(&self) -> Result<Value, String> {
        let client = {
            let guard = self
                .state
                .lock()
                .map_err(|_| "extras state lock poisoned".to_owned())?;
            guard
                .google
                .client
                .clone()
                .ok_or_else(|| "no Google OAuth client configured".to_owned())?
        };
        let secret = match client.client_secret_sealed.as_deref() {
            Some(s) => Some(self.unseal_secret(s)?),
            None => None,
        };
        let mut installed = serde_json::Map::new();
        installed.insert("client_id".to_owned(), json!(client.client_id));
        if let Some(pid) = &client.project_id {
            installed.insert("project_id".to_owned(), json!(pid));
        }
        installed.insert("auth_uri".to_owned(), json!(client.auth_uri));
        installed.insert("token_uri".to_owned(), json!(client.token_uri));
        installed.insert("redirect_uris".to_owned(), json!(client.redirect_uris));
        if let Some(sec) = &secret {
            installed.insert("client_secret".to_owned(), json!(sec.as_str()));
        }
        let exported = Zeroizing::new(
            serde_json::to_string_pretty(&json!({ "installed": installed }))
                .map_err(|e| format!("failed to format Google client export: {e}"))?,
        );
        let name = format!(
            "client_secret_{}.json",
            client.project_id.as_deref().unwrap_or("harpia-google-app")
        );
        Ok(json!({
            "ok": true,
            "text": exported.as_str(),
            "name": name
        }))
    }

    pub fn google_default_set(&self, account: &str) -> Result<Value, String> {
        let email = account.trim().to_ascii_lowercase();
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "extras state lock poisoned".to_owned())?;
        if !guard.google.accounts.iter().any(|a| a.email == email) {
            return Err(format!("Google account not connected: {email}"));
        }
        guard.google.default_account_id = Some(email.clone());
        self.persist_state_locked(&guard)?;
        Ok(json!({ "ok": true, "defaultAccountId": email }))
    }

    pub fn google_sign_in_start(&self, params: &Value) -> Result<Value, String> {
        let client =
            {
                let guard = self
                    .state
                    .lock()
                    .map_err(|_| "extras state lock poisoned".to_owned())?;
                guard.google.client.clone().ok_or_else(|| {
                    "Import a Google OAuth client JSON before signing in.".to_owned()
                })?
            };

        let flow_id = format!("gflow-{}", Uuid::new_v4().simple());
        let mut verifier_raw = Zeroizing::new([0u8; 32]);
        fill_random_bytes(&mut *verifier_raw).map_err(|e| format!("csprng error: {e}"))?;
        let code_verifier = Zeroizing::new(encode_base64url(&*verifier_raw));

        let mut challenge_hasher = Sha256::new();
        challenge_hasher.update(code_verifier.as_bytes());
        let code_challenge = encode_base64url(&challenge_hasher.finalize());

        let state = Zeroizing::new(random_hex(24)?);
        let port = opt_u64(params, &["callerLoopbackPort"]).unwrap_or(53682);
        let redirect_uri = format!("http://127.0.0.1:{port}/oauth2callback");

        let services: Vec<String> = params
            .get("services")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .filter(|v: &Vec<String>| !v.is_empty())
            .unwrap_or_else(|| {
                vec![
                    "gmail".to_owned(),
                    "calendar".to_owned(),
                    "drive".to_owned(),
                ]
            });

        let mut scopes = vec![
            "openid".to_owned(),
            "email".to_owned(),
            "profile".to_owned(),
        ];
        for svc in &services {
            match svc.as_str() {
                "gmail" => scopes.push("https://www.googleapis.com/auth/gmail.readonly".to_owned()),
                "calendar" => {
                    scopes.push("https://www.googleapis.com/auth/calendar.readonly".to_owned())
                }
                "drive" | "files" => {
                    scopes.push("https://www.googleapis.com/auth/drive.readonly".to_owned())
                }
                _ => {}
            }
        }
        let scope_str = scopes.join(" ");

        let mut auth_url = format!(
            "{}?client_id={}&redirect_uri={}&response_type=code&scope={}&state={}&code_challenge={}&code_challenge_method=S256&access_type=offline&prompt=consent",
            client.auth_uri,
            url_encode(&client.client_id),
            url_encode(&redirect_uri),
            url_encode(&scope_str),
            url_encode(&state),
            url_encode(&code_challenge),
        );
        if let Some(login_hint) = opt_str(params, &["account"]) {
            auth_url.push_str("&login_hint=");
            auth_url.push_str(&url_encode(login_hint));
        }

        let flow = PendingGoogleSignInFlow {
            flow_id: flow_id.clone(),
            state: state.clone(),
            code_verifier,
            redirect_uri: redirect_uri.clone(),
            services,
            status: "pending".to_owned(),
            revision: 1,
            signed_in_account: None,
            error: None,
            created_at_ms: now_ms(),
        };

        let mut guard = self
            .google_flows
            .lock()
            .map_err(|_| "google flows lock poisoned".to_owned())?;
        guard.insert(flow_id.clone(), flow);

        Ok(json!({
            "ok": true,
            "flowId": flow_id,
            "authUrl": auth_url,
            "url": auth_url,
            "redirectUri": redirect_uri,
            "state": state.as_str()
        }))
    }

    pub fn google_sign_in_wait(&self, flow_id: &str) -> Result<Value, String> {
        let guard = self
            .google_flows
            .lock()
            .map_err(|_| "google flows lock poisoned".to_owned())?;
        let flow = guard
            .get(flow_id)
            .ok_or_else(|| format!("Google sign-in flow not found: {flow_id}"))?;
        let _ = flow.created_at_ms;
        Ok(json!({
            "ok": true,
            "flowId": flow.flow_id,
            "status": flow.status,
            "signedIn": flow.status == "completed",
            "account": flow.signed_in_account,
            "error": flow.error,
            "revision": flow.revision
        }))
    }

    pub fn google_sign_in_cancel(&self, flow_id: &str) -> Result<Value, String> {
        let mut guard = self
            .google_flows
            .lock()
            .map_err(|_| "google flows lock poisoned".to_owned())?;
        if let Some(flow) = guard.get_mut(flow_id) {
            flow.status = "cancelled".to_owned();
            flow.revision = flow.revision.saturating_add(1);
        }
        guard.remove(flow_id);
        Ok(json!({ "ok": true }))
    }

    pub async fn google_finish_sign_in(
        &self,
        flow_id: &str,
        address: &str,
    ) -> Result<Value, String> {
        let query = extract_query_params(address);
        if let Some(err_param) = query.get("error") {
            return Err(format!("Google OAuth error: {err_param}"));
        }
        let code = query
            .get("code")
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "redirect URL is missing authorization code".to_owned())?
            .to_owned();
        let returned_state = query
            .get("state")
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "redirect URL is missing OAuth state".to_owned())?;

        let (expected_state, code_verifier, redirect_uri, services) = {
            let guard = self
                .google_flows
                .lock()
                .map_err(|_| "google flows lock poisoned".to_owned())?;
            let flow = guard
                .get(flow_id)
                .ok_or_else(|| format!("Google sign-in flow not found: {flow_id}"))?;
            (
                flow.state.clone(),
                flow.code_verifier.clone(),
                flow.redirect_uri.clone(),
                flow.services.clone(),
            )
        };

        let state_match = expected_state.len() == returned_state.len()
            && bool::from(expected_state.as_bytes().ct_eq(returned_state.as_bytes()));
        if !state_match {
            return Err("OAuth state mismatch; sign-in rejected".to_owned());
        }

        let client = {
            let guard = self
                .state
                .lock()
                .map_err(|_| "extras state lock poisoned".to_owned())?;
            guard
                .google
                .client
                .clone()
                .ok_or_else(|| "Google OAuth client is not configured".to_owned())?
        };
        let client_secret = match client.client_secret_sealed.as_deref() {
            Some(s) => Some(self.unseal_secret(s)?),
            None => None,
        };

        let mut form_pairs: Vec<(&str, String)> = vec![
            ("grant_type", "authorization_code".to_owned()),
            ("code", code),
            ("client_id", client.client_id.clone()),
            ("redirect_uri", redirect_uri),
            ("code_verifier", code_verifier.as_str().to_owned()),
        ];
        if let Some(sec) = &client_secret {
            form_pairs.push(("client_secret", sec.as_str().to_owned()));
        }

        let body = Zeroizing::new(
            form_pairs
                .iter()
                .map(|(k, v)| format!("{}={}", url_encode(k), url_encode(v)))
                .collect::<Vec<_>>()
                .join("&"),
        );

        let resp = self
            .http
            .post(&client.token_uri)
            .header(
                reqwest::header::CONTENT_TYPE,
                "application/x-www-form-urlencoded",
            )
            .body(body.as_bytes().to_vec())
            .send()
            .await
            .map_err(|e| format!("Google token exchange failed: {e}"))?;
        let status = resp.status();
        let resp_body = Zeroizing::new(
            resp.text()
                .await
                .map_err(|e| format!("failed to read Google token response: {e}"))?,
        );
        if !status.is_success() {
            return Err(format!(
                "Google token endpoint returned HTTP {}",
                status.as_u16()
            ));
        }

        let token_json: Value = serde_json::from_str(resp_body.as_str())
            .map_err(|e| format!("invalid Google token JSON: {e}"))?;
        let access_token = token_json
            .get("access_token")
            .and_then(Value::as_str)
            .map(|s| Zeroizing::new(s.to_owned()))
            .ok_or_else(|| "Google token response missing access_token".to_owned())?;
        let refresh_token = token_json
            .get("refresh_token")
            .and_then(Value::as_str)
            .map(|s| Zeroizing::new(s.to_owned()));
        let expires_in = token_json
            .get("expires_in")
            .and_then(Value::as_u64)
            .unwrap_or(3600);

        // Fetch profile email from userinfo endpoint
        let auth_hdr = Zeroizing::new(format!("Bearer {}", access_token.as_str()));
        let mut email = String::new();
        let mut display_name = None;
        let mut picture = None;
        if let Ok(info_resp) = self
            .http
            .get("https://www.googleapis.com/oauth2/v2/userinfo")
            .header(reqwest::header::AUTHORIZATION, auth_hdr.as_str())
            .send()
            .await
            && info_resp.status().is_success()
            && let Ok(info) = info_resp.json::<Value>().await
        {
            email = info
                .get("email")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            display_name = info
                .get("name")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            picture = info
                .get("picture")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
        }
        if email.is_empty() {
            let short_id: String = flow_id.chars().take(12).collect();
            email = format!("google-user-{short_id}@accounts.google.com");
        }

        let access_sealed = self.seal_secret(access_token.as_str())?;
        let refresh_sealed = match refresh_token.as_deref() {
            Some(rt) => Some(self.seal_secret(rt)?),
            None => None,
        };
        let now = now_ms();
        let acct = PersistedGoogleAccount {
            email: email.clone(),
            name: display_name,
            picture,
            services,
            access_token_sealed: Some(access_sealed),
            refresh_token_sealed: refresh_sealed,
            expires_at_ms: Some(now.saturating_add(expires_in.saturating_mul(1000))),
            connected_at_ms: now,
        };

        {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| "extras state lock poisoned".to_owned())?;
            if let Some(existing) = guard.google.accounts.iter_mut().find(|a| a.email == email) {
                let prev_refresh = existing.refresh_token_sealed.clone();
                *existing = acct;
                if existing.refresh_token_sealed.is_none() {
                    existing.refresh_token_sealed = prev_refresh;
                }
            } else {
                guard.google.accounts.push(acct);
            }
            if guard.google.default_account_id.is_none() {
                guard.google.default_account_id = Some(email.clone());
            }
            self.persist_state_locked(&guard)?;
        }

        if let Ok(mut guard) = self.google_flows.lock()
            && let Some(flow) = guard.get_mut(flow_id)
        {
            flow.status = "completed".to_owned();
            flow.signed_in_account = Some(email.clone());
            flow.revision = flow.revision.saturating_add(1);
        }

        Ok(json!({
            "ok": true,
            "signedIn": true,
            "account": email
        }))
    }

    pub async fn google_disconnect(
        &self,
        account: Option<&str>,
        revoke: bool,
    ) -> Result<Value, String> {
        let tokens_to_revoke: Vec<Zeroizing<String>> = {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| "extras state lock poisoned".to_owned())?;
            let mut tokens = Vec::new();
            let target = account.map(|s| s.trim().to_ascii_lowercase());
            let mut retained = Vec::new();
            for acct in guard.google.accounts.drain(..) {
                let matches = target.as_deref().map(|t| t == acct.email).unwrap_or(true);
                if matches {
                    if revoke
                        && let Some(sealed) = acct
                            .refresh_token_sealed
                            .as_deref()
                            .or(acct.access_token_sealed.as_deref())
                        && let Ok(tok) = self.unseal_secret(sealed)
                    {
                        tokens.push(tok);
                    }
                } else {
                    retained.push(acct);
                }
            }
            guard.google.accounts = retained;
            if let Some(def) = guard.google.default_account_id.clone()
                && !guard.google.accounts.iter().any(|a| a.email == def)
            {
                guard.google.default_account_id =
                    guard.google.accounts.first().map(|a| a.email.clone());
            }
            self.persist_state_locked(&guard)?;
            tokens
        };

        for tok in tokens_to_revoke {
            let body = Zeroizing::new(format!("token={}", url_encode(tok.as_str())));
            let _ = self
                .http
                .post("https://oauth2.googleapis.com/revoke")
                .header(
                    reqwest::header::CONTENT_TYPE,
                    "application/x-www-form-urlencoded",
                )
                .body(body.as_bytes().to_vec())
                .send()
                .await;
        }

        Ok(json!({ "ok": true }))
    }

    pub fn google_find_downloaded_key(
        &self,
        since_ms: u64,
        project_id: Option<&str>,
    ) -> Result<Value, String> {
        let downloads_dir = self
            .home_dir()
            .map(|h| h.join("Downloads"))
            .or_else(dirs::download_dir);
        let Some(dir) = downloads_dir else {
            return Ok(Value::Null);
        };
        if !dir.is_dir() {
            return Ok(Value::Null);
        }

        let entries = match fs::read_dir(&dir) {
            Ok(rd) => rd,
            Err(_) => return Ok(Value::Null),
        };

        let mut best: Option<(u64, String, String)> = None;
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.starts_with("client_secret_") || !name.ends_with(".json") {
                continue;
            }
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink()
                || !meta.file_type().is_file()
                || meta.len() > MAX_GOOGLE_CLIENT_FILE_BYTES as u64
            {
                continue;
            }
            let modified_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .and_then(|d| u64::try_from(d.as_millis()).ok())
                .unwrap_or(0);
            if modified_ms < since_ms {
                continue;
            }
            let Ok(text) = fs::read_to_string(&path) else {
                continue;
            };
            let Ok(parsed) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            let inner = parsed
                .get("installed")
                .or_else(|| parsed.get("web"))
                .unwrap_or(&parsed);
            if inner.get("client_id").and_then(Value::as_str).is_none() {
                continue;
            }
            if let Some(pid) = project_id
                && inner.get("project_id").and_then(Value::as_str) != Some(pid)
            {
                continue;
            }
            if best
                .as_ref()
                .is_none_or(|(best_ms, _, _)| modified_ms > *best_ms)
            {
                best = Some((modified_ms, name, text));
            }
        }

        match best {
            Some((modified_at, name, text)) => Ok(json!({
                "name": name,
                "text": text,
                "modifiedAt": modified_at
            })),
            None => Ok(Value::Null),
        }
    }

    // -----------------------------------------------------------------------
    // 4. Python Notebook Kernel (notebook.ext.*)
    // -----------------------------------------------------------------------

    pub async fn notebook_list_python_environments(
        &self,
        file_path: Option<&str>,
        root_path: Option<&str>,
        run_workspace_interpreters: bool,
    ) -> Result<Value, String> {
        let mut workspace_envs: Vec<Value> = Vec::new();
        let mut path_envs: Vec<Value> = Vec::new();
        let mut seen: HashSet<PathBuf> = HashSet::new();

        // Collect candidate workspace search dirs (notebook parent + rootPath)
        let mut search_roots: Vec<PathBuf> = Vec::new();
        if let Some(fp) = file_path {
            let p = Path::new(fp);
            if let Some(parent) = p.parent() {
                search_roots.push(parent.to_path_buf());
            }
        }
        if let Some(rp) = root_path {
            let p = PathBuf::from(rp);
            if !search_roots.contains(&p) {
                search_roots.push(p);
            }
        }

        let venv_dirs = [".venv", "venv", ".conda", "env"];
        let bin_rel = if cfg!(windows) {
            ["Scripts/python.exe", "python.exe"]
        } else {
            ["bin/python3", "bin/python"]
        };

        for root in &search_roots {
            for venv in &venv_dirs {
                for rel in &bin_rel {
                    let cand = root.join(venv).join(rel);
                    if cand.is_file() && seen.insert(cand.clone()) {
                        let version = if run_workspace_interpreters {
                            probe_python_version(&cand).await
                        } else {
                            None
                        };
                        let mut obj = serde_json::Map::new();
                        obj.insert("path".to_owned(), json!(cand.display().to_string()));
                        obj.insert("name".to_owned(), json!(venv));
                        if let Some(v) = version {
                            obj.insert("version".to_owned(), json!(v));
                        }
                        workspace_envs.push(Value::Object(obj));
                    }
                }
            }
        }

        for bin_name in ["python3", "python"] {
            if let Some(bin_path) = find_on_path(bin_name) {
                let canon = fs::canonicalize(&bin_path).unwrap_or_else(|_| bin_path.clone());
                if seen.insert(canon) {
                    let version = probe_python_version(&bin_path).await;
                    let mut obj = serde_json::Map::new();
                    obj.insert("path".to_owned(), json!(bin_path.display().to_string()));
                    obj.insert("name".to_owned(), json!(bin_name));
                    if let Some(v) = version {
                        obj.insert("version".to_owned(), json!(v));
                    }
                    path_envs.push(Value::Object(obj));
                }
            }
        }

        Ok(json!({
            "workspace": workspace_envs,
            "path": path_envs
        }))
    }

    pub async fn notebook_describe_python(&self, path: &str) -> Result<Value, String> {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return Ok(Value::Null);
        }
        let p = Path::new(trimmed);
        if !p.is_file() {
            return Ok(Value::Null);
        }
        let version = probe_python_version(p).await;
        let name = p
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "python3".to_owned());
        let mut obj = serde_json::Map::new();
        obj.insert("path".to_owned(), json!(trimmed));
        obj.insert("name".to_owned(), json!(name));
        if let Some(v) = version {
            obj.insert("version".to_owned(), json!(v));
        }
        Ok(Value::Object(obj))
    }

    pub async fn notebook_start_kernel(
        &self,
        file_path: &str,
        python: &str,
    ) -> Result<Value, String> {
        let py_path = Path::new(python.trim());
        if !py_path.is_file() {
            return Ok(json!({
                "status": "failed",
                "detail": format!("Python interpreter not found: {python}")
            }));
        }
        if probe_python_version(py_path).await.is_none() {
            return Ok(json!({
                "status": "failed",
                "detail": format!("Python interpreter failed to start: {python}")
            }));
        }

        let cwd = Path::new(file_path)
            .parent()
            .filter(|p| p.is_dir())
            .map(Path::to_path_buf)
            .unwrap_or_else(|| self.profile_dir.clone());

        let mut guard = self
            .notebook_kernels
            .lock()
            .map_err(|_| "notebook kernels lock poisoned".to_owned())?;
        guard.insert(
            file_path.to_owned(),
            ActiveNotebookKernel {
                file_path: file_path.to_owned(),
                python_path: python.trim().to_owned(),
                cwd,
                execution_count: 0,
                cancel_tx: None,
            },
        );
        Ok(json!({ "status": "ready" }))
    }

    pub async fn notebook_execute(
        &self,
        file_path: &str,
        code: &str,
        timeout_secs: Option<u64>,
    ) -> Result<Value, String> {
        let (python_path, cwd, execution_count, cancel_rx) = {
            let mut guard = self
                .notebook_kernels
                .lock()
                .map_err(|_| "notebook kernels lock poisoned".to_owned())?;
            let kernel = guard.entry(file_path.to_owned()).or_insert_with(|| {
                let py = find_on_path("python3")
                    .or_else(|| find_on_path("python"))
                    .map(|p| p.display().to_string())
                    .unwrap_or_else(|| "python3".to_owned());
                let dir = Path::new(file_path)
                    .parent()
                    .filter(|p| p.is_dir())
                    .map(Path::to_path_buf)
                    .unwrap_or_else(|| self.profile_dir.clone());
                ActiveNotebookKernel {
                    file_path: file_path.to_owned(),
                    python_path: py,
                    cwd: dir,
                    execution_count: 0,
                    cancel_tx: None,
                }
            });
            kernel.execution_count = kernel.execution_count.saturating_add(1);
            let (tx, rx) = oneshot::channel();
            kernel.cancel_tx = Some(tx);
            let _ = &kernel.file_path;
            (
                kernel.python_path.clone(),
                kernel.cwd.clone(),
                kernel.execution_count,
                rx,
            )
        };

        // Wrapper script evaluates code, captures last expression repr/HTML if applicable.
        let wrapper = r#"
import ast, io, json, sys, traceback
code = sys.stdin.read()
ns = {"__name__": "__main__"}
stdout_buf = io.StringIO()
stderr_buf = io.StringIO()
orig_out, orig_err = sys.stdout, sys.stderr
result_repr = None
result_html = None
err_info = None
try:
    sys.stdout, sys.stderr = stdout_buf, stderr_buf
    tree = ast.parse(code, "<cell>", "exec")
    if tree.body and isinstance(tree.body[-1], ast.Expr):
        last_expr = ast.Expression(tree.body.pop().value)
        exec(compile(tree, "<cell>", "exec"), ns)
        val = eval(compile(last_expr, "<cell>", "eval"), ns)
        if val is not None:
            result_repr = repr(val)
            if hasattr(val, "_repr_html_") and callable(val._repr_html_):
                try:
                    result_html = val._repr_html_()
                except Exception:
                    pass
    else:
        exec(compile(tree, "<cell>", "exec"), ns)
except BaseException as exc:
    err_info = {
        "ename": type(exc).__name__,
        "evalue": str(exc),
        "traceback": traceback.format_exc().splitlines()
    }
finally:
    sys.stdout, sys.stderr = orig_out, orig_err
print(json.dumps({
    "stdout": stdout_buf.getvalue(),
    "stderr": stderr_buf.getvalue(),
    "resultRepr": result_repr,
    "resultHtml": result_html,
    "error": err_info
}))
"#;

        let mut cmd = Command::new(&python_path);
        cmd.args(["-I", "-c", wrapper])
            .current_dir(&cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("failed to launch python kernel ({python_path}): {e}"))?;

        if let Some(mut stdin) = child.stdin.take() {
            use tokio::io::AsyncWriteExt;
            let _ = stdin.write_all(code.as_bytes()).await;
            let _ = stdin.shutdown().await;
        }

        let limit = Duration::from_secs(
            timeout_secs
                .unwrap_or(DEFAULT_PYTHON_EXEC_TIMEOUT_SECS)
                .clamp(1, 300),
        );
        let exec_outcome = tokio::select! {
            res = tokio::time::timeout(limit, child.wait_with_output()) => {
                match res {
                    Ok(Ok(out)) => Ok(out),
                    Ok(Err(e)) => Err(format!("kernel execution failed: {e}")),
                    Err(_) => Err("KeyboardInterrupt: cell execution timed out".to_owned()),
                }
            }
            _ = cancel_rx => {
                Err("KeyboardInterrupt: cell execution interrupted".to_owned())
            }
        };

        if let Ok(mut guard) = self.notebook_kernels.lock()
            && let Some(k) = guard.get_mut(file_path)
        {
            k.cancel_tx = None;
        }

        let mut frames: Vec<Value> = Vec::new();
        let status: &str;

        match exec_outcome {
            Ok(output) => {
                let raw_stdout = String::from_utf8_lossy(&output.stdout);
                if let Ok(parsed) = serde_json::from_str::<Value>(raw_stdout.trim()) {
                    if let Some(s) = parsed.get("stdout").and_then(Value::as_str)
                        && !s.is_empty()
                    {
                        frames.push(json!({
                            "type": "stream",
                            "content": { "name": "stdout", "text": s }
                        }));
                    }
                    if let Some(s) = parsed.get("stderr").and_then(Value::as_str)
                        && !s.is_empty()
                    {
                        frames.push(json!({
                            "type": "stream",
                            "content": { "name": "stderr", "text": s }
                        }));
                    }
                    let repr = parsed.get("resultRepr").and_then(Value::as_str);
                    let html = parsed.get("resultHtml").and_then(Value::as_str);
                    if repr.is_some() || html.is_some() {
                        let mut data = serde_json::Map::new();
                        if let Some(r) = repr {
                            data.insert("text/plain".to_owned(), json!(r));
                        }
                        if let Some(h) = html {
                            data.insert("text/html".to_owned(), json!(h));
                        }
                        frames.push(json!({
                            "type": "execute_result",
                            "content": {
                                "execution_count": execution_count,
                                "data": Value::Object(data),
                                "metadata": {}
                            }
                        }));
                    }
                    if let Some(err_obj) = parsed.get("error").filter(|v| !v.is_null()) {
                        frames.push(json!({
                            "type": "error",
                            "content": err_obj
                        }));
                        status = "error";
                    } else {
                        status = "ok";
                    }
                } else {
                    let stderr = String::from_utf8_lossy(&output.stderr);
                    if !raw_stdout.is_empty() {
                        frames.push(json!({
                            "type": "stream",
                            "content": { "name": "stdout", "text": raw_stdout.as_ref() }
                        }));
                    }
                    if !stderr.is_empty() {
                        frames.push(json!({
                            "type": "stream",
                            "content": { "name": "stderr", "text": stderr.as_ref() }
                        }));
                    }
                    status = if output.status.success() {
                        "ok"
                    } else {
                        "error"
                    };
                }
            }
            Err(msg) => {
                frames.push(json!({
                    "type": "error",
                    "content": {
                        "ename": "ExecutionError",
                        "evalue": msg,
                        "traceback": [msg]
                    }
                }));
                status = "error";
            }
        }

        frames.push(json!({
            "type": "done",
            "status": status,
            "execution_count": execution_count
        }));

        Ok(json!({
            "ok": status == "ok",
            "status": status,
            "executionCount": execution_count,
            "frames": frames
        }))
    }

    pub fn notebook_interrupt(&self, file_path: &str) -> Result<Value, String> {
        let mut guard = self
            .notebook_kernels
            .lock()
            .map_err(|_| "notebook kernels lock poisoned".to_owned())?;
        let interrupted = if let Some(kernel) = guard.get_mut(file_path)
            && let Some(tx) = kernel.cancel_tx.take()
        {
            tx.send(()).is_ok()
        } else {
            false
        };
        Ok(json!({ "ok": true, "interrupted": interrupted }))
    }

    pub fn notebook_shutdown_kernel(&self, file_path: &str) -> Result<Value, String> {
        let mut guard = self
            .notebook_kernels
            .lock()
            .map_err(|_| "notebook kernels lock poisoned".to_owned())?;
        if let Some(mut kernel) = guard.remove(file_path)
            && let Some(tx) = kernel.cancel_tx.take()
        {
            let _ = tx.send(());
        }
        Ok(json!({ "ok": true }))
    }

    // -----------------------------------------------------------------------
    // 5. Desktop Extras (extras.*)
    // -----------------------------------------------------------------------

    pub fn extras_hooks_check(&self, repo_path: &str) -> Result<Value, String> {
        let root = Path::new(repo_path.trim());
        if !root.is_dir() {
            return Ok(json!({
                "status": "ok",
                "hasHooks": false,
                "hooks": Value::Null,
                "mayNeedUpdate": false
            }));
        }

        let (hooks_val, setup_script) = load_repo_hooks(root);
        let has_hooks = hooks_val.is_some();
        let content_hash = setup_script.as_deref().map(|s| sha256_hex(s.as_bytes()));

        Ok(json!({
            "status": "ok",
            "hasHooks": has_hooks,
            "hooks": hooks_val,
            "mayNeedUpdate": false,
            "contentHash": content_hash
        }))
    }

    pub fn extras_hooks_inspect_setup_script_imports(
        &self,
        repo_path: &str,
    ) -> Result<Value, String> {
        let root = Path::new(repo_path.trim());
        if !root.is_dir() {
            return Ok(json!([]));
        }
        let mut candidates: Vec<Value> = Vec::new();

        // Check .superset/config.json
        let superset_path = root.join(".superset").join("config.json");
        if let Ok(raw) = fs::read_to_string(&superset_path)
            && let Ok(val) = serde_json::from_str::<Value>(&raw)
            && let Some(setup) = extract_script_field(val.get("setup"))
        {
            candidates.push(json!({
                "provider": "superset",
                "label": "Superset",
                "files": [".superset/config.json"],
                "setup": setup,
                "archive": extract_script_field(val.get("teardown"))
            }));
        }

        // Check conductor.json
        let conductor_path = root.join("conductor.json");
        if let Ok(raw) = fs::read_to_string(&conductor_path)
            && let Ok(val) = serde_json::from_str::<Value>(&raw)
            && let Some(setup) =
                extract_script_field(val.get("scripts").and_then(|s| s.get("setup")))
        {
            candidates.push(json!({
                "provider": "conductor",
                "label": "Conductor",
                "files": ["conductor.json"],
                "setup": setup,
                "archive": extract_script_field(val.get("scripts").and_then(|s| s.get("archive")))
            }));
        }

        // Check .devcontainer/devcontainer.json
        let devc_path = root.join(".devcontainer").join("devcontainer.json");
        if let Ok(raw) = fs::read_to_string(&devc_path)
            && let Ok(val) = serde_json::from_str::<Value>(&raw)
            && let Some(setup) = extract_script_field(val.get("postCreateCommand"))
        {
            candidates.push(json!({
                "provider": "devcontainer",
                "label": "Dev Container",
                "files": [".devcontainer/devcontainer.json"],
                "setup": setup
            }));
        }

        // Package manager lockfile suggestions
        if root.join("pnpm-lock.yaml").is_file() {
            candidates.push(json!({
                "provider": "package-manager",
                "label": "pnpm",
                "files": ["pnpm-lock.yaml"],
                "setup": "pnpm install"
            }));
        } else if root.join("yarn.lock").is_file() {
            candidates.push(json!({
                "provider": "package-manager",
                "label": "Yarn",
                "files": ["yarn.lock"],
                "setup": "yarn install"
            }));
        } else if root.join("bun.lockb").is_file() || root.join("bun.lock").is_file() {
            candidates.push(json!({
                "provider": "package-manager",
                "label": "Bun",
                "files": ["bun.lockb"],
                "setup": "bun install"
            }));
        } else if root.join("package-lock.json").is_file() {
            candidates.push(json!({
                "provider": "package-manager",
                "label": "npm",
                "files": ["package-lock.json"],
                "setup": "npm ci"
            }));
        }

        Ok(Value::Array(candidates))
    }

    pub fn extras_hooks_read_issue_command(&self, repo_path: &str) -> Result<Value, String> {
        let root = Path::new(repo_path.trim());
        let local_harpia = root.join(".harpia").join("issue-command");
        let local_orca = root.join(".orca").join("issue-command");
        let (local_file_path, local_content) = if local_harpia.is_file() {
            (
                local_harpia.display().to_string(),
                fs::read_to_string(&local_harpia).ok(),
            )
        } else if local_orca.is_file() {
            (
                local_orca.display().to_string(),
                fs::read_to_string(&local_orca).ok(),
            )
        } else {
            (local_harpia.display().to_string(), None)
        };

        let (hooks_val, _) = load_repo_hooks(root);
        let shared_content = hooks_val
            .as_ref()
            .and_then(|h| h.get("issueCommand"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);

        let (source, effective_content) = if let Some(ref local) = local_content {
            ("local", Some(local.clone()))
        } else if let Some(ref shared) = shared_content {
            ("shared", Some(shared.clone()))
        } else {
            ("none", None)
        };

        Ok(json!({
            "status": "ok",
            "localContent": local_content,
            "sharedContent": shared_content,
            "effectiveContent": effective_content,
            "localFilePath": local_file_path,
            "source": source
        }))
    }

    pub fn extras_hooks_write_issue_command(
        &self,
        repo_path: &str,
        content: &str,
    ) -> Result<Value, String> {
        let root = Path::new(repo_path.trim());
        if !root.is_dir() {
            return Err(format!("repository directory not found: {repo_path}"));
        }
        let target_dir = if root.join(".orca").is_dir() && !root.join(".harpia").is_dir() {
            root.join(".orca")
        } else {
            root.join(".harpia")
        };
        let target_file = target_dir.join("issue-command");
        if content.trim().is_empty() {
            if target_file.exists() {
                let _ = fs::remove_file(&target_file);
            }
        } else {
            fs::create_dir_all(&target_dir)
                .map_err(|e| format!("failed to create hooks directory: {e}"))?;
            fs::write(&target_file, content)
                .map_err(|e| format!("failed to write issue command: {e}"))?;
        }
        Ok(json!({ "ok": true, "localFilePath": target_file.display().to_string() }))
    }

    pub async fn extras_hooks_run_approved_setup(
        &self,
        worktree_path: &str,
        approved_setup_hash: &str,
    ) -> Result<Value, String> {
        let root = Path::new(worktree_path.trim());
        if !root.is_dir() {
            return Err(format!("worktree path not found: {worktree_path}"));
        }
        let (_, script_opt) = load_repo_hooks(root);
        let Some(script) = script_opt else {
            return Ok(json!({ "status": "not_configured" }));
        };
        let actual_hash = sha256_hex(script.as_bytes());
        let expected = approved_setup_hash.trim();
        let hash_matches = !expected.is_empty()
            && actual_hash.len() == expected.len()
            && bool::from(actual_hash.as_bytes().ct_eq(expected.as_bytes()));
        if !hash_matches {
            return Ok(json!({
                "status": "mismatch",
                "setupTrustMismatch": {
                    "contentHash": actual_hash,
                    "scriptContent": script
                }
            }));
        }

        let (shell, flag) = if cfg!(windows) {
            ("cmd.exe", "/C")
        } else {
            ("sh", "-c")
        };
        let out = run_cmd_capture(
            shell,
            &[flag, &script],
            Some(root),
            Duration::from_secs(120),
        )
        .await?;

        Ok(json!({
            "status": "started",
            "exitCode": out.status.code(),
            "stdout": String::from_utf8_lossy(&out.stdout),
            "stderr": String::from_utf8_lossy(&out.stderr)
        }))
    }

    pub fn extras_doc_preview_mint_grant(
        &self,
        root: &str,
        entry_relative_path: &str,
    ) -> Result<Value, String> {
        let rel = validate_relative_subpath(entry_relative_path)?;
        let grant_id = random_hex(16)?;
        let encoded_rel: String = rel
            .split('/')
            .filter(|s| !s.is_empty())
            .map(url_encode)
            .collect::<Vec<_>>()
            .join("/");
        let url = format!("orca-preview://{grant_id}/{encoded_rel}");
        let mut authorized = HashSet::new();
        if let Some(parent) = Path::new(&rel).parent() {
            authorized.insert(parent.to_string_lossy().replace('\\', "/"));
        }
        let grant = DocPreviewGrant {
            grant_id: grant_id.clone(),
            root: PathBuf::from(root),
            entry_relative_path: rel,
            authorized_dirs: authorized,
            created_at_ms: now_ms(),
        };
        let mut guard = self
            .doc_preview_grants
            .lock()
            .map_err(|_| "docPreview grants lock poisoned".to_owned())?;
        guard.insert(grant_id.clone(), grant);
        Ok(json!({
            "grantId": grant_id,
            "url": url
        }))
    }

    pub fn extras_doc_preview_authorize_directory(
        &self,
        grant_id: &str,
        relative_path: &str,
    ) -> Result<Value, String> {
        let rel = validate_relative_subpath(relative_path)?;
        let mut guard = self
            .doc_preview_grants
            .lock()
            .map_err(|_| "docPreview grants lock poisoned".to_owned())?;
        let Some(grant) = guard.get_mut(grant_id) else {
            return Ok(json!({ "ok": false, "authorized": false }));
        };
        let _ = (
            &grant.grant_id,
            &grant.root,
            &grant.entry_relative_path,
            grant.created_at_ms,
        );
        grant.authorized_dirs.insert(rel);
        Ok(json!({ "ok": true, "authorized": true }))
    }

    pub fn extras_doc_preview_revoke_grant(&self, grant_id: &str) -> Result<Value, String> {
        let mut guard = self
            .doc_preview_grants
            .lock()
            .map_err(|_| "docPreview grants lock poisoned".to_owned())?;
        let removed = guard.remove(grant_id).is_some();
        Ok(json!({ "ok": true, "revoked": removed }))
    }

    pub async fn extras_export_html_to_pdf(
        &self,
        html: &str,
        title: &str,
        destination_path: Option<&str>,
    ) -> Result<Value, String> {
        if html.trim().is_empty() {
            return Ok(json!({
                "success": false,
                "error": "No content to export",
                "errorCode": "noContent"
            }));
        }

        let Some(chrome) = find_headless_chrome() else {
            return Ok(json!({
                "success": false,
                "error": "Headless Chrome/Chromium is not installed. Install google-chrome or chromium to export PDFs.",
                "errorCode": "failed"
            }));
        };

        let exports_dir = self.profile_dir.join("exports");
        fs::create_dir_all(&exports_dir)
            .map_err(|e| format!("failed to create exports dir: {e}"))?;
        let _ = set_dir_mode_0700(&exports_dir);

        let safe_title: String = title
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                    c
                } else {
                    '-'
                }
            })
            .take(64)
            .collect();
        let slug = if safe_title.trim_matches('-').is_empty() {
            "document"
        } else {
            safe_title.trim_matches('-')
        };
        let id = Uuid::new_v4().simple().to_string();
        let tmp_html = exports_dir.join(format!("{slug}-{id}.html"));
        let out_pdf = match destination_path.map(str::trim).filter(|s| !s.is_empty()) {
            Some(dest) => PathBuf::from(dest),
            None => exports_dir.join(format!("{slug}-{id}.pdf")),
        };

        write_atomic_owner_only(&tmp_html, html.as_bytes())
            .map_err(|e| format!("failed to write temporary HTML for PDF export: {e}"))?;

        let html_uri = path_to_file_url(&tmp_html);
        let pdf_flag = format!("--print-to-pdf={}", out_pdf.display());
        let out = run_cmd_capture(
            &chrome.display().to_string(),
            &[
                "--headless=new",
                "--disable-gpu",
                "--no-sandbox",
                "--no-pdf-header-footer",
                &pdf_flag,
                &html_uri,
            ],
            None,
            Duration::from_secs(DEFAULT_PDF_TIMEOUT_SECS),
        )
        .await;

        let _ = fs::remove_file(&tmp_html);

        match out {
            Ok(res) if res.status.success() && out_pdf.is_file() => Ok(json!({
                "success": true,
                "filePath": out_pdf.display().to_string()
            })),
            Ok(res) => {
                let stderr = String::from_utf8_lossy(&res.stderr);
                Ok(json!({
                    "success": false,
                    "error": format!("Failed to export PDF: {}", stderr.trim()),
                    "errorCode": "failed"
                }))
            }
            Err(e) => {
                let code = if e.contains("timed out") {
                    "timedOut"
                } else {
                    "failed"
                };
                Ok(json!({
                    "success": false,
                    "error": e,
                    "errorCode": code
                }))
            }
        }
    }

    pub fn extras_pet_import(&self, params: &Value) -> Result<Value, String> {
        let (bytes, raw_name) = if let Some(path_str) = opt_str(params, &["filePath", "path"]) {
            let p = Path::new(path_str);
            let meta = fs::symlink_metadata(p)
                .map_err(|_| "Could not read the selected file.".to_owned())?;
            if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                return Ok(json!({
                    "ok": false,
                    "error": "Selected path is not a file",
                    "errorCode": "notAFile"
                }));
            }
            if meta.len() > MAX_PET_FILE_BYTES as u64 {
                return Ok(json!({
                    "ok": false,
                    "error": "File is too large. Max is 10 MB.",
                    "errorCode": "fileTooLarge"
                }));
            }
            let data = fs::read(p).map_err(|_| "Could not read the selected file.".to_owned())?;
            let fname = p
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "pet.png".to_owned());
            (data, fname)
        } else if let Some(b64) = opt_str(params, &["base64", "dataBase64"]) {
            let data = decode_base64(b64)?;
            if data.len() > MAX_PET_FILE_BYTES {
                return Ok(json!({
                    "ok": false,
                    "error": "File is too large. Max is 10 MB.",
                    "errorCode": "fileTooLarge"
                }));
            }
            let fname = opt_str(params, &["fileName", "name"])
                .unwrap_or("pet.png")
                .to_owned();
            (data, fname)
        } else {
            return Ok(Value::Null);
        };

        let Some((mime, ext)) = detect_image_mime(&bytes, &raw_name) else {
            return Ok(json!({
                "ok": false,
                "error": "Unsupported file. Pick a PNG, APNG, JPG, GIF, WebP, or SVG.",
                "errorCode": "unsupportedFile"
            }));
        };

        let id = format!("pet-{}", Uuid::new_v4().simple());
        let file_name = format!("{id}.{ext}");
        let pets_dir = self.profile_dir.join("pets").join(&id);
        let target_path = pets_dir.join(&file_name);
        write_atomic_owner_only(&target_path, &bytes)
            .map_err(|e| format!("failed to store pet image: {e}"))?;

        let label = opt_str(params, &["label"])
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| {
                Path::new(&raw_name)
                    .file_stem()
                    .map(|s| s.to_string_lossy().into_owned())
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "Custom pet".to_owned())
            });

        let entry = PersistedPetEntry {
            id: id.clone(),
            label: label.clone(),
            file_name: file_name.clone(),
            mime_type: mime.to_owned(),
            kind: "image".to_owned(),
            created_at_ms: now_ms(),
        };

        {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| "extras state lock poisoned".to_owned())?;
            guard.pets.push(entry);
            self.persist_state_locked(&guard)?;
        }

        Ok(json!({
            "id": id,
            "label": label,
            "fileName": file_name,
            "mimeType": mime,
            "kind": "image"
        }))
    }

    pub fn extras_pet_read(&self, id: &str, file_name: &str) -> Result<Value, String> {
        let safe_id = validate_safe_id(id, "pet id")?;
        let safe_name = validate_safe_id(file_name, "pet fileName")?;
        let path = self
            .profile_dir
            .join("pets")
            .join(&safe_id)
            .join(&safe_name);
        if !path.is_file() {
            return Ok(Value::Null);
        }
        let bytes = fs::read(&path).map_err(|e| format!("failed to read pet file: {e}"))?;
        let mime = detect_image_mime(&bytes, &safe_name)
            .map(|(m, _)| m)
            .unwrap_or("application/octet-stream");
        Ok(json!({
            "ok": true,
            "base64": encode_base64(&bytes),
            "mimeType": mime
        }))
    }

    pub fn extras_pet_delete(&self, id: &str, file_name: &str) -> Result<Value, String> {
        let safe_id = validate_safe_id(id, "pet id")?;
        let safe_name = validate_safe_id(file_name, "pet fileName")?;
        let pet_dir = self.profile_dir.join("pets").join(&safe_id);
        let file_path = pet_dir.join(&safe_name);
        if file_path.is_file() {
            let _ = fs::remove_file(&file_path);
        }
        if pet_dir.is_dir() {
            let _ = fs::remove_dir_all(&pet_dir);
        }
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "extras state lock poisoned".to_owned())?;
        guard.pets.retain(|p| p.id != safe_id);
        self.persist_state_locked(&guard)?;
        Ok(json!({ "ok": true }))
    }

    pub fn extras_app_icon_import_custom(&self, params: &Value) -> Result<Value, String> {
        let (bytes, raw_name) = if let Some(path_str) = opt_str(params, &["filePath", "path"]) {
            let p = Path::new(path_str);
            let meta = match fs::symlink_metadata(p) {
                Ok(m) => m,
                Err(_) => return Ok(json!({ "ok": false, "code": "unreadable" })),
            };
            if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                return Ok(json!({ "ok": false, "code": "unreadable" }));
            }
            if meta.len() > MAX_APP_ICON_BYTES as u64 {
                return Ok(json!({ "ok": false, "code": "tooLarge" }));
            }
            let Ok(data) = fs::read(p) else {
                return Ok(json!({ "ok": false, "code": "unreadable" }));
            };
            let fname = p
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "icon.png".to_owned());
            (data, fname)
        } else if let Some(b64) = opt_str(params, &["base64", "dataBase64"]) {
            let Ok(data) = decode_base64(b64) else {
                return Ok(json!({ "ok": false, "code": "undecodable" }));
            };
            if data.len() > MAX_APP_ICON_BYTES {
                return Ok(json!({ "ok": false, "code": "tooLarge" }));
            }
            let fname = opt_str(params, &["fileName", "name"])
                .unwrap_or("icon.png")
                .to_owned();
            (data, fname)
        } else {
            return Ok(Value::Null);
        };

        let Some((mime, ext)) = detect_image_mime(&bytes, &raw_name) else {
            return Ok(json!({ "ok": false, "code": "unsupportedFormat" }));
        };

        let icon_file = format!("custom-app-icon.{ext}");
        let icon_path = self.profile_dir.join("icons").join(&icon_file);
        if write_atomic_owner_only(&icon_path, &bytes).is_err() {
            return Ok(json!({ "ok": false, "code": "saveFailed" }));
        }

        {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| "extras state lock poisoned".to_owned())?;
            guard.custom_app_icon_file = Some(icon_file);
            guard.custom_app_icon_mime = Some(mime.to_owned());
            self.persist_state_locked(&guard)?;
        }

        let preview_data_url = format!("data:{mime};base64,{}", encode_base64(&bytes));
        Ok(json!({
            "ok": true,
            "previewDataUrl": preview_data_url
        }))
    }

    pub fn extras_app_icon_read_custom_preview(&self) -> Result<Value, String> {
        let (file_opt, mime_opt) = {
            let guard = self
                .state
                .lock()
                .map_err(|_| "extras state lock poisoned".to_owned())?;
            (
                guard.custom_app_icon_file.clone(),
                guard.custom_app_icon_mime.clone(),
            )
        };
        let Some(file_name) = file_opt else {
            return Ok(Value::Null);
        };
        let safe_name = validate_safe_id(&file_name, "appIcon file")?;
        let path = self.profile_dir.join("icons").join(&safe_name);
        let Ok(bytes) = fs::read(&path) else {
            return Ok(Value::Null);
        };
        let mime = mime_opt.unwrap_or_else(|| "image/png".to_owned());
        Ok(Value::String(format!(
            "data:{mime};base64,{}",
            encode_base64(&bytes)
        )))
    }

    pub fn extras_app_icon_remove_custom(&self) -> Result<Value, String> {
        let prev = {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| "extras state lock poisoned".to_owned())?;
            let old = guard.custom_app_icon_file.take();
            guard.custom_app_icon_mime = None;
            self.persist_state_locked(&guard)?;
            old
        };
        if let Some(file_name) = prev
            && let Ok(safe) = validate_safe_id(&file_name, "appIcon file")
        {
            let _ = fs::remove_file(self.profile_dir.join("icons").join(safe));
        }
        Ok(json!({ "ok": true }))
    }

    pub fn extras_permissions_developer_status(&self) -> Value {
        let platform = node_platform();
        let display_ok = std::env::var_os("WAYLAND_DISPLAY").is_some()
            || std::env::var_os("DISPLAY").is_some()
            || platform == "darwin"
            || platform == "win32";
        let audio_ok = platform != "linux"
            || find_on_path("pactl").is_some()
            || find_on_path("pw-cli").is_some()
            || Path::new("/dev/snd").exists();

        let screen_status = if platform == "linux" {
            if display_ok { "ready" } else { "unsupported" }
        } else {
            "not-determined"
        };
        let mic_status = if audio_ok { "ready" } else { "unsupported" };
        let fs_status = if platform == "darwin" {
            "not-determined"
        } else {
            "granted"
        };

        json!([
            { "id": "microphone", "status": mic_status },
            { "id": "camera", "status": if platform == "linux" { "ready" } else { "not-determined" } },
            { "id": "screen", "status": screen_status },
            { "id": "accessibility", "status": if display_ok { "ready" } else { "unsupported" } },
            { "id": "full-disk-access", "status": fs_status },
            { "id": "local-network", "status": "granted" }
        ])
    }

    pub fn extras_permissions_computer_use_status(&self) -> Value {
        let platform = node_platform();
        let (ax_status, shot_status, reason): (&str, &str, Option<&str>) = match platform {
            "linux" => {
                let has_wayland = std::env::var_os("WAYLAND_DISPLAY").is_some();
                let has_x11 = std::env::var_os("DISPLAY").is_some();
                let has_input_tool = find_on_path("xdotool").is_some()
                    || find_on_path("ydotool").is_some()
                    || find_on_path("wtype").is_some();
                let has_shot_tool = find_on_path("grim").is_some()
                    || find_on_path("scrot").is_some()
                    || find_on_path("import").is_some()
                    || find_on_path("gnome-screenshot").is_some();
                if !has_wayland && !has_x11 {
                    ("unsupported", "unsupported", Some("no_display_server"))
                } else {
                    (
                        if has_input_tool {
                            "granted"
                        } else {
                            "not-granted"
                        },
                        if has_shot_tool {
                            "granted"
                        } else {
                            "not-granted"
                        },
                        None,
                    )
                }
            }
            "win32" => ("granted", "granted", None),
            "darwin" => ("not-granted", "not-granted", None),
            _ => ("unsupported", "unsupported", Some("unsupported_platform")),
        };

        json!({
            "platform": platform,
            "helperAppPath": Value::Null,
            "helperUnavailableReason": reason,
            "permissions": [
                { "id": "accessibility", "status": ax_status },
                { "id": "screenshots", "status": shot_status }
            ]
        })
    }

    pub async fn extras_permissions_test_local_network(&self, host: &str, port: u16) -> Value {
        let trimmed = host.trim();
        let tested_at = now_ms();
        if trimmed.is_empty() || port == 0 || trimmed.len() > 255 {
            return json!({
                "ok": false,
                "host": trimmed,
                "port": port,
                "testedAt": tested_at,
                "failure": "invalid-target"
            });
        }

        let target = format!("{trimmed}:{port}");
        let lookup = tokio::net::lookup_host(target.as_str()).await;
        let addrs: Vec<SocketAddr> = match lookup {
            Ok(iter) => iter.collect(),
            Err(_) => {
                return json!({
                    "ok": false,
                    "host": trimmed,
                    "port": port,
                    "testedAt": tested_at,
                    "failure": "unresolved"
                });
            }
        };
        let Some(addr) = addrs.first().copied() else {
            return json!({
                "ok": false,
                "host": trimmed,
                "port": port,
                "testedAt": tested_at,
                "failure": "unresolved"
            });
        };

        match tokio::time::timeout(Duration::from_secs(3), tokio::net::TcpStream::connect(addr))
            .await
        {
            Ok(Ok(_stream)) => json!({
                "ok": true,
                "host": trimmed,
                "port": port,
                "testedAt": now_ms()
            }),
            Ok(Err(e)) => {
                let failure = match e.kind() {
                    std::io::ErrorKind::ConnectionRefused => "refused",
                    std::io::ErrorKind::NetworkUnreachable
                    | std::io::ErrorKind::HostUnreachable => "unreachable",
                    std::io::ErrorKind::TimedOut => "timeout",
                    _ => "failed",
                };
                json!({
                    "ok": false,
                    "host": trimmed,
                    "port": port,
                    "testedAt": now_ms(),
                    "failure": failure
                })
            }
            Err(_) => json!({
                "ok": false,
                "host": trimmed,
                "port": port,
                "testedAt": now_ms(),
                "failure": "timeout"
            }),
        }
    }

    pub fn extras_feedback_submit(&self, params: &Value) -> Result<Value, String> {
        let feedback = params
            .get("feedback")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if feedback.is_empty() {
            return Ok(json!({
                "ok": false,
                "status": 400,
                "error": "Feedback text is required"
            }));
        }

        let anonymous = opt_bool(params, &["submitAnonymously"]).unwrap_or(false);
        let github_login = if anonymous {
            None
        } else {
            opt_str(params, &["githubLogin"]).map(ToOwned::to_owned)
        };
        let github_email = if anonymous {
            None
        } else {
            opt_str(params, &["githubEmail"]).map(ToOwned::to_owned)
        };

        let short_uuid: String = Uuid::new_v4()
            .simple()
            .to_string()
            .chars()
            .take(8)
            .collect();
        let bundle_id = format!("fb-{}-{short_uuid}", now_ms());
        let fb_dir = self.profile_dir.join("feedback");
        fs::create_dir_all(&fb_dir).map_err(|e| format!("failed to create feedback dir: {e}"))?;
        let _ = set_dir_mode_0700(&fb_dir);

        let mut saved_images: Vec<String> = Vec::new();
        if let Some(images) = params.get("images").and_then(Value::as_array) {
            for (idx, img) in images.iter().take(MAX_FEEDBACK_IMAGES).enumerate() {
                if let Some(b64) = img.get("dataBase64").and_then(Value::as_str)
                    && let Ok(bytes) = decode_base64(b64)
                    && bytes.len() <= MAX_FEEDBACK_IMAGE_BYTES
                {
                    let ct = img
                        .get("contentType")
                        .and_then(Value::as_str)
                        .unwrap_or("image/png");
                    let ext = match ct {
                        "image/jpeg" | "image/jpg" => "jpg",
                        "image/webp" => "webp",
                        "image/gif" => "gif",
                        _ => "png",
                    };
                    let img_name = format!("{bundle_id}-img-{idx}.{ext}");
                    let img_path = fb_dir.join(&img_name);
                    if write_atomic_owner_only(&img_path, &bytes).is_ok() {
                        saved_images.push(img_name);
                    }
                }
            }
        }

        let record = json!({
            "id": bundle_id,
            "createdAtMs": now_ms(),
            "platform": node_platform(),
            "appVersion": env!("CARGO_PKG_VERSION"),
            "anonymous": anonymous,
            "githubLogin": github_login,
            "githubEmail": github_email,
            "feedback": feedback,
            "images": saved_images
        });

        let bundle_path = fb_dir.join(format!("{bundle_id}.json"));
        let bytes = serde_json::to_vec_pretty(&record)
            .map_err(|e| format!("failed to serialize feedback bundle: {e}"))?;
        write_atomic_owner_only(&bundle_path, &bytes)
            .map_err(|e| format!("failed to write feedback bundle: {e}"))?;

        let mut res = serde_json::Map::new();
        res.insert("ok".to_owned(), json!(true));
        res.insert(
            "bundlePath".to_owned(),
            json!(bundle_path.display().to_string()),
        );
        if !saved_images.is_empty() {
            res.insert("imagesDelivered".to_owned(), json!(true));
        }
        Ok(Value::Object(res))
    }

    pub async fn extras_shells_status(&self) -> Value {
        let pwsh_available = find_on_path("pwsh").is_some();

        let git_bash_available = if cfg!(windows) {
            find_on_path("bash").is_some()
                || Path::new(r"C:\Program Files\Git\bin\bash.exe").is_file()
                || Path::new(r"C:\Program Files (x86)\Git\bin\bash.exe").is_file()
        } else {
            false
        };

        let mut wsl_available = false;
        let mut wsl_distros: Vec<String> = Vec::new();
        if cfg!(windows)
            && let Some(wsl_bin) = find_on_path("wsl")
            && let Ok(out) = run_cmd_capture(
                &wsl_bin.display().to_string(),
                &["-l", "-q"],
                None,
                Duration::from_secs(5),
            )
            .await
            && out.status.success()
        {
            wsl_available = true;
            // wsl.exe outputs UTF-16LE on Windows; strip NUL bytes cleanly.
            let cleaned: String = out
                .stdout
                .iter()
                .copied()
                .filter(|&b| b != 0)
                .map(char::from)
                .collect();
            for line in cleaned.lines() {
                let d = line.trim();
                if !d.is_empty() {
                    wsl_distros.push(d.to_owned());
                }
            }
        }

        json!({
            "gitBash": { "available": git_bash_available },
            "pwsh": { "available": pwsh_available },
            "wsl": {
                "available": wsl_available,
                "distros": wsl_distros
            }
        })
    }

    pub async fn extras_repo_base_ref_default(&self, repo_path: &str) -> Result<Value, String> {
        let root = Path::new(repo_path.trim());
        if !root.is_dir() {
            return Ok(json!({
                "defaultBaseRef": Value::Null,
                "remoteCount": 0
            }));
        }

        let remotes_out = run_cmd_capture(
            "git",
            &["remote"],
            Some(root),
            Duration::from_secs(DEFAULT_CMD_TIMEOUT_SECS),
        )
        .await;
        let remote_count = remotes_out
            .ok()
            .filter(|o| o.status.success())
            .map(|o| {
                String::from_utf8_lossy(&o.stdout)
                    .lines()
                    .filter(|l| !l.trim().is_empty())
                    .count()
            })
            .unwrap_or(0);

        let sym_out = run_cmd_capture(
            "git",
            &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
            Some(root),
            Duration::from_secs(DEFAULT_CMD_TIMEOUT_SECS),
        )
        .await;

        let default_ref = sym_out
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
            .filter(|s| !s.is_empty());

        let fallback_ref = if default_ref.is_some() {
            default_ref
        } else {
            run_cmd_capture(
                "git",
                &["branch", "--show-current"],
                Some(root),
                Duration::from_secs(DEFAULT_CMD_TIMEOUT_SECS),
            )
            .await
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
            .filter(|s| !s.is_empty())
        };

        Ok(json!({
            "defaultBaseRef": fallback_ref,
            "remoteCount": remote_count
        }))
    }

    pub fn extras_repo_check_clone_target(
        &self,
        url: &str,
        destination: &str,
        folder_name_opt: Option<&str>,
    ) -> Result<Value, String> {
        let derived = folder_name_opt
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| derive_repo_folder_name(url));

        let dest_dir = Path::new(destination.trim());
        let target = dest_dir.join(&derived);

        if !target.exists() {
            return Ok(json!({
                "status": "free",
                "folderName": derived
            }));
        }

        if target.is_dir() {
            let is_empty = fs::read_dir(&target)
                .map(|mut rd| rd.next().is_none())
                .unwrap_or(false);
            if is_empty {
                return Ok(json!({
                    "status": "free",
                    "folderName": derived,
                    "existingDirectory": true
                }));
            }
        }

        let reason = if target.join(".git").exists() {
            "other-repository"
        } else {
            "not-empty"
        };
        let mut suggested = None;
        for n in 2..=99u32 {
            let cand = format!("{derived}-{n}");
            if !dest_dir.join(&cand).exists() {
                suggested = Some(cand);
                break;
            }
        }

        Ok(json!({
            "status": "taken",
            "folderName": derived,
            "reason": reason,
            "suggestedFolderName": suggested
        }))
    }

    pub async fn extras_repo_show(
        &self,
        repo_id: Option<&str>,
        repo_path: Option<&str>,
    ) -> Result<Value, String> {
        let path_str = repo_path.unwrap_or("").trim();
        let p = Path::new(path_str);
        let exists = !path_str.is_empty() && p.is_dir();
        let is_git = exists && p.join(".git").exists();

        let branch = if is_git {
            run_cmd_capture(
                "git",
                &["branch", "--show-current"],
                Some(p),
                Duration::from_secs(5),
            )
            .await
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
            .filter(|s| !s.is_empty())
        } else {
            None
        };

        let remotes: Vec<String> = if is_git {
            run_cmd_capture("git", &["remote"], Some(p), Duration::from_secs(5))
                .await
                .ok()
                .filter(|o| o.status.success())
                .map(|o| {
                    String::from_utf8_lossy(&o.stdout)
                        .lines()
                        .map(str::trim)
                        .filter(|l| !l.is_empty())
                        .map(ToOwned::to_owned)
                        .collect()
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };

        Ok(json!({
            "id": repo_id.unwrap_or(path_str),
            "path": path_str,
            "exists": exists,
            "isGit": is_git,
            "branch": branch,
            "remotes": remotes
        }))
    }

    pub async fn extras_worktree_adopt_provisioned_root(
        &self,
        params: &Value,
    ) -> Result<Value, String> {
        let expected_path = opt_str(params, &["expectedPath", "path"])
            .ok_or_else(|| "expectedPath is required".to_owned())?;
        let root = Path::new(expected_path);
        if !root.is_dir() {
            return Err(format!(
                "provisioned root directory does not exist: {expected_path}"
            ));
        }

        let head = run_cmd_capture(
            "git",
            &["rev-parse", "HEAD"],
            Some(root),
            Duration::from_secs(5),
        )
        .await
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
        .unwrap_or_default();

        if let Some(expected_head) = opt_str(params, &["expectedRefHead"])
            && !head.is_empty()
            && !head.starts_with(expected_head)
        {
            return Err(format!(
                "provisioned root HEAD mismatch: expected {expected_head}, got {head}"
            ));
        }

        let branch = run_cmd_capture(
            "git",
            &["branch", "--show-current"],
            Some(root),
            Duration::from_secs(5),
        )
        .await
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
        .unwrap_or_else(|| "HEAD".to_owned());

        let repo_id = opt_str(params, &["repoId", "repo"]).unwrap_or("local");
        let name = opt_str(params, &["name", "displayName"]).unwrap_or("main");
        let now = now_ms();

        Ok(json!({
            "worktree": {
                "id": format!("{repo_id}::{expected_path}"),
                "repoId": repo_id,
                "path": expected_path,
                "head": if head.is_empty() { "HEAD" } else { head.as_str() },
                "branch": if branch.is_empty() { "".to_owned() } else { format!("refs/heads/{branch}") },
                "isBare": false,
                "isMainWorktree": true,
                "displayName": name,
                "comment": opt_str(params, &["comment"]).unwrap_or(""),
                "linkedIssue": params.get("linkedIssue").cloned().unwrap_or(Value::Null),
                "linkedPR": params.get("linkedPR").cloned().unwrap_or(Value::Null),
                "isArchived": false,
                "isUnread": false,
                "isPinned": false,
                "sortOrder": 0,
                "createdAt": now,
                "lastActivityAt": now
            }
        }))
    }

    pub async fn extras_worktree_prefetch_create_base(
        &self,
        repo_path: &str,
        base_branch: Option<&str>,
    ) -> Result<Value, String> {
        let root = Path::new(repo_path.trim());
        if !root.is_dir() || !root.join(".git").exists() {
            return Ok(json!({ "ok": true, "fetched": false }));
        }
        let mut args = vec!["fetch", "--prune", "origin"];
        let clean_branch = base_branch
            .map(|b| b.trim().trim_start_matches("origin/"))
            .filter(|b| !b.is_empty() && !b.starts_with('-'));
        if let Some(b) = clean_branch {
            args.push(b);
        }
        let out = run_cmd_capture("git", &args, Some(root), Duration::from_secs(15)).await;
        let fetched = out.is_ok_and(|o| o.status.success());
        Ok(json!({ "ok": true, "fetched": fetched }))
    }

    pub async fn extras_worktree_preview_nested_removal(
        &self,
        worktree_path: &str,
    ) -> Result<Value, String> {
        let target = Path::new(worktree_path.trim());
        if !target.is_dir() {
            return Ok(json!([]));
        }
        let target_canon = fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
        let out = run_cmd_capture(
            "git",
            &["worktree", "list", "--porcelain"],
            Some(target),
            Duration::from_secs(5),
        )
        .await;
        let Ok(output) = out else {
            return Ok(json!([]));
        };
        if !output.status.success() {
            return Ok(json!([]));
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut nested: Vec<Value> = Vec::new();
        let mut cur_path: Option<String> = None;
        let mut cur_head = String::new();
        let mut cur_branch = String::new();
        for line in stdout.lines().chain(std::iter::once("")) {
            if line.is_empty() {
                if let Some(p_str) = cur_path.take() {
                    let cand = PathBuf::from(&p_str);
                    let cand_canon = fs::canonicalize(&cand).unwrap_or(cand);
                    if cand_canon != target_canon && cand_canon.starts_with(&target_canon) {
                        nested.push(json!({
                            "path": p_str,
                            "head": cur_head,
                            "branch": cur_branch,
                            "isBare": false,
                            "isMainWorktree": false
                        }));
                    }
                }
                cur_head.clear();
                cur_branch.clear();
            } else if let Some(rest) = line.strip_prefix("worktree ") {
                cur_path = Some(rest.trim().to_owned());
            } else if let Some(rest) = line.strip_prefix("HEAD ") {
                cur_head = rest.trim().to_owned();
            } else if let Some(rest) = line.strip_prefix("branch ") {
                cur_branch = rest.trim().to_owned();
            }
        }
        Ok(Value::Array(nested))
    }

    pub async fn extras_worktree_resolve_pr_base(&self, params: &Value) -> Result<Value, String> {
        let pr_number = opt_u64(params, &["prNumber"]).unwrap_or(0);
        let head_ref = opt_str(params, &["headRefName"]).map(ToOwned::to_owned);
        let base_ref = opt_str(params, &["baseRefName"]).map(ToOwned::to_owned);
        let is_cross = opt_bool(params, &["isCrossRepository"]).unwrap_or(false);

        if let Some(repo_path) = opt_str(params, &["repoPath", "path"])
            && pr_number > 0
        {
            let root = Path::new(repo_path);
            if root.is_dir() && root.join(".git").exists() {
                let refspec = format!("pull/{pr_number}/head");
                let fetch_res = run_cmd_capture(
                    "git",
                    &["fetch", "origin", &refspec],
                    Some(root),
                    Duration::from_secs(15),
                )
                .await;
                if fetch_res.is_ok_and(|o| o.status.success())
                    && let Ok(rev) = run_cmd_capture(
                        "git",
                        &["rev-parse", "FETCH_HEAD"],
                        Some(root),
                        Duration::from_secs(5),
                    )
                    .await
                    && rev.status.success()
                {
                    let sha = String::from_utf8_lossy(&rev.stdout).trim().to_owned();
                    let base_branch = if is_cross {
                        sha
                    } else {
                        head_ref
                            .clone()
                            .map(|h| format!("origin/{h}"))
                            .unwrap_or(sha)
                    };
                    return Ok(json!({
                        "baseBranch": base_branch,
                        "compareBaseRef": base_ref.map(|b| format!("origin/{b}"))
                    }));
                }
            }
        }

        if let Some(h) = head_ref {
            return Ok(json!({
                "baseBranch": format!("origin/{h}"),
                "compareBaseRef": base_ref.map(|b| format!("origin/{b}"))
            }));
        }

        Ok(json!({
            "error": format!("Unable to resolve PR #{pr_number} start point")
        }))
    }

    pub fn extras_project_check_secrets_readiness(&self, params: &Value) -> Value {
        let declarations = params
            .get("declarations")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut entries = Vec::with_capacity(declarations.len());
        let mut ready = true;

        for decl in declarations {
            let name = decl
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_owned();
            if name.is_empty() {
                continue;
            }
            let required = decl
                .get("required")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let in_env = std::env::var_os(&name).is_some_and(|v| !v.is_empty());
            let status = if in_env {
                "resolved"
            } else {
                "missing-binding"
            };
            if required && !in_env {
                ready = false;
            }
            entries.push(json!({
                "name": name,
                "required": required,
                "status": status,
                "providerKind": if in_env { Value::String("host-env".to_owned()) } else { Value::Null }
            }));
        }

        json!({
            "ready": ready,
            "entries": entries,
            "protectionGap": self.sealer.describe_protection_gap()
        })
    }

    pub fn extras_project_host_setup_list(&self) -> Result<Value, String> {
        let guard = self
            .state
            .lock()
            .map_err(|_| "extras state lock poisoned".to_owned())?;
        serde_json::to_value(&guard.project_host_setups).map_err(|e| e.to_string())
    }

    pub fn extras_project_host_setup_create(&self, params: &Value) -> Result<Value, String> {
        let project_id = opt_str(params, &["projectId"])
            .ok_or_else(|| "projectId is required".to_owned())?
            .to_owned();
        let host_id = opt_str(params, &["hostId"]).unwrap_or("local").to_owned();
        let id = opt_str(params, &["setupId", "id"])
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("setup-{}", Uuid::new_v4().simple()));
        let path = opt_str(params, &["path"]).unwrap_or("").to_owned();
        let display_name = opt_str(params, &["displayName"])
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| {
                Path::new(&path)
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .filter(|n| !n.is_empty())
                    .unwrap_or_else(|| project_id.clone())
            });
        let kind = opt_str(params, &["kind"]).unwrap_or("git").to_owned();
        let setup_state = opt_str(params, &["setupState"])
            .unwrap_or("ready")
            .to_owned();
        let setup_method = opt_str(params, &["setupMethod"])
            .unwrap_or("imported-existing-folder")
            .to_owned();
        let now = now_ms();

        let setup = PersistedProjectHostSetup {
            id: id.clone(),
            project_id: project_id.clone(),
            member_id: opt_str(params, &["memberId"]).map(ToOwned::to_owned),
            host_id: host_id.clone(),
            repo_id: opt_str(params, &["repoId"])
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| id.clone()),
            path: path.clone(),
            display_name: display_name.clone(),
            kind: kind.clone(),
            worktree_base_path: opt_str(params, &["worktreeBasePath"]).map(ToOwned::to_owned),
            git_username: opt_str(params, &["gitUsername"]).map(ToOwned::to_owned),
            setup_state,
            setup_method,
            created_at: now,
            updated_at: now,
        };

        let mut guard = self
            .state
            .lock()
            .map_err(|_| "extras state lock poisoned".to_owned())?;
        guard.project_host_setups.retain(|s| s.id != setup.id);
        guard.project_host_setups.push(setup.clone());
        self.persist_state_locked(&guard)?;

        let project = json!({
            "id": &project_id,
            "displayName": &display_name,
            "badgeColor": "#D9531E",
            "kind": &kind,
            "sourceRepoIds": [&setup.repo_id],
            "createdAt": now,
            "updatedAt": now
        });
        let repo = json!({
            "id": &setup.repo_id,
            "path": &path,
            "displayName": &display_name,
            "badgeColor": "#D9531E",
            "kind": &kind,
            "addedAt": now
        });
        Ok(json!({
            "project": project,
            "setup": setup,
            "repo": repo
        }))
    }

    pub fn extras_project_host_setup_update(&self, params: &Value) -> Result<Value, String> {
        let setup_id =
            opt_str(params, &["setupId", "id"]).ok_or_else(|| "setupId is required".to_owned())?;
        let updates = params.get("updates").unwrap_or(params);
        let now = now_ms();

        let mut guard = self
            .state
            .lock()
            .map_err(|_| "extras state lock poisoned".to_owned())?;
        let setup = guard
            .project_host_setups
            .iter_mut()
            .find(|s| s.id == setup_id)
            .ok_or_else(|| format!("project host setup not found: {setup_id}"))?;

        if let Some(v) = opt_str(updates, &["displayName"]) {
            setup.display_name = v.to_owned();
        }
        if let Some(v) = opt_str(updates, &["path"]) {
            setup.path = v.to_owned();
        }
        if let Some(v) = opt_str(updates, &["worktreeBasePath"]) {
            setup.worktree_base_path = Some(v.to_owned());
        }
        if let Some(v) = opt_str(updates, &["setupState"]) {
            setup.setup_state = v.to_owned();
        }
        if let Some(v) = opt_str(updates, &["setupMethod"]) {
            setup.setup_method = v.to_owned();
        }
        if let Some(v) = opt_str(updates, &["gitUsername"]) {
            setup.git_username = Some(v.to_owned());
        }
        if let Some(v) = opt_str(updates, &["kind"]) {
            setup.kind = v.to_owned();
        }
        setup.updated_at = now;
        let cloned = setup.clone();
        self.persist_state_locked(&guard)?;

        Ok(json!({
            "project": {
                "id": cloned.project_id,
                "displayName": cloned.display_name,
                "badgeColor": "#D9531E",
                "kind": cloned.kind,
                "sourceRepoIds": [cloned.repo_id],
                "createdAt": cloned.created_at,
                "updatedAt": cloned.updated_at
            },
            "setup": cloned
        }))
    }

    pub fn extras_project_host_setup_delete(&self, params: &Value) -> Result<Value, String> {
        let setup_id =
            opt_str(params, &["setupId", "id"]).ok_or_else(|| "setupId is required".to_owned())?;
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "extras state lock poisoned".to_owned())?;
        let pos = guard
            .project_host_setups
            .iter()
            .position(|s| s.id == setup_id)
            .ok_or_else(|| format!("project host setup not found: {setup_id}"))?;
        let removed = guard.project_host_setups.remove(pos);
        self.persist_state_locked(&guard)?;

        Ok(json!({
            "project": {
                "id": removed.project_id,
                "displayName": removed.display_name,
                "badgeColor": "#D9531E",
                "kind": removed.kind,
                "sourceRepoIds": [],
                "createdAt": removed.created_at,
                "updatedAt": now_ms()
            },
            "setup": removed
        }))
    }

    pub fn extras_workspace_cleanup_codex_history_disk_usage(
        &self,
        consumer_id: Option<&str>,
    ) -> Result<Value, String> {
        if let Some(cid) = consumer_id
            && let Ok(mut guard) = self.codex_usage_consumers.lock()
        {
            guard.insert(cid.to_owned());
        }

        let sessions_dir = self.home_dir().map(|h| h.join(".codex").join("sessions"));
        let Some(dir) = sessions_dir else {
            return Ok(json!({
                "bytes": 0,
                "totalBytes": 0,
                "fileCount": 0,
                "sessionCount": 0,
                "exists": false,
                "path": Value::Null,
                "measuredAt": now_ms()
            }));
        };

        if !dir.is_dir() {
            return Ok(json!({
                "bytes": 0,
                "totalBytes": 0,
                "fileCount": 0,
                "sessionCount": 0,
                "exists": false,
                "path": dir.display().to_string(),
                "measuredAt": now_ms()
            }));
        }

        let (total_bytes, file_count, session_count) = walk_codex_sessions_dir(&dir);
        Ok(json!({
            "bytes": total_bytes,
            "totalBytes": total_bytes,
            "fileCount": file_count,
            "sessionCount": session_count,
            "exists": true,
            "path": dir.display().to_string(),
            "measuredAt": now_ms()
        }))
    }

    pub fn extras_workspace_cleanup_release_codex_history_disk_usage(
        &self,
        consumer_id: &str,
    ) -> Result<Value, String> {
        let mut guard = self
            .codex_usage_consumers
            .lock()
            .map_err(|_| "codex usage consumers lock poisoned".to_owned())?;
        let released = guard.remove(consumer_id);
        Ok(json!({ "ok": true, "released": released }))
    }

    pub fn extras_settings_mutate_native_chat_session_options(
        &self,
        params: &Value,
    ) -> Result<Value, String> {
        let mutation_type = opt_str(params, &["type"]).unwrap_or("apply-picks");
        let agent = opt_str(params, &["agent"]).unwrap_or("default").to_owned();

        let mut guard = self
            .state
            .lock()
            .map_err(|_| "extras state lock poisoned".to_owned())?;
        let entry = guard
            .native_chat_session_options
            .entry(agent.clone())
            .or_insert_with(|| json!({}));

        if let Some(map) = entry.as_object_mut() {
            match mutation_type {
                "apply-picks" => {
                    if let Some(picks) = params.get("picks").and_then(Value::as_array) {
                        for pick in picks {
                            if let Some(opt_id) = pick.get("optionId").and_then(Value::as_str)
                                && let Some(val) = pick.get("value")
                            {
                                map.insert(opt_id.to_owned(), val.clone());
                            }
                            if let Some(model_id) = pick.get("modelId").and_then(Value::as_str) {
                                map.insert("modelId".to_owned(), json!(model_id));
                            }
                        }
                    }
                }
                "clear-model-if-missing" => {
                    if let Some(avail) = params.get("availableModelIds").and_then(Value::as_array) {
                        let valid: HashSet<&str> = avail.iter().filter_map(Value::as_str).collect();
                        let cur = map
                            .get("modelId")
                            .and_then(Value::as_str)
                            .or_else(|| map.get("model").and_then(Value::as_str));
                        if let Some(m) = cur
                            && !valid.contains(m)
                        {
                            map.remove("modelId");
                            map.remove("model");
                        }
                    }
                }
                _ => {}
            }
        }
        let snapshot = guard.native_chat_session_options.clone();
        self.persist_state_locked(&guard)?;
        Ok(json!({ "ok": true, "options": snapshot }))
    }

    pub fn extras_sidebar_inputs_report_view(&self, params: Value) -> Result<Value, String> {
        let mut guard = self
            .sidebar_view
            .lock()
            .map_err(|_| "sidebar view lock poisoned".to_owned())?;
        *guard = Some(params);
        Ok(json!({ "ok": true }))
    }
}

// ---------------------------------------------------------------------------
// Standalone domain helpers
// ---------------------------------------------------------------------------

fn prepare_audio_payload(raw: &[u8], sample_rate: u32) -> (Vec<u8>, &'static str, &'static str) {
    if raw.len() >= 12 && &raw[..4] == b"RIFF" && &raw[8..12] == b"WAVE" {
        return (raw.to_vec(), "dictation.wav", "audio/wav");
    }
    if raw.len() >= 4 && raw[..4] == [0x1a, 0x45, 0xdf, 0xa3] {
        return (raw.to_vec(), "dictation.webm", "audio/webm");
    }
    if raw.len() >= 4 && &raw[..4] == b"OggS" {
        return (raw.to_vec(), "dictation.ogg", "audio/ogg");
    }
    let sr = if sample_rate == 0 {
        16_000
    } else {
        sample_rate
    };
    (wrap_pcm16le_as_wav(raw, sr), "dictation.wav", "audio/wav")
}

fn wrap_pcm16le_as_wav(pcm: &[u8], sample_rate: u32) -> Vec<u8> {
    let data_len = u32::try_from(pcm.len()).unwrap_or(u32::MAX - 36);
    let riff_size = data_len.saturating_add(36);
    let byte_rate = sample_rate.saturating_mul(2);
    let mut wav = Vec::with_capacity(44 + pcm.len());
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&riff_size.to_le_bytes());
    wav.extend_from_slice(b"WAVE");
    wav.extend_from_slice(b"fmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&1u16.to_le_bytes()); // Mono
    wav.extend_from_slice(&sample_rate.to_le_bytes());
    wav.extend_from_slice(&byte_rate.to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes()); // Block align
    wav.extend_from_slice(&16u16.to_le_bytes()); // Bits per sample
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_len.to_le_bytes());
    wav.extend_from_slice(pcm);
    wav
}

fn build_multipart_audio_body(
    boundary: &str,
    model: &str,
    audio_bytes: &[u8],
    filename: &str,
    content_type: &str,
    language: Option<&str>,
) -> Vec<u8> {
    let mut body = Vec::with_capacity(audio_bytes.len() + 512);
    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(b"Content-Disposition: form-data; name=\"model\"\r\n\r\n");
    body.extend_from_slice(model.as_bytes());
    body.extend_from_slice(b"\r\n");

    if let Some(lang) = language.filter(|l| !l.is_empty() && *l != "auto") {
        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        body.extend_from_slice(b"Content-Disposition: form-data; name=\"language\"\r\n\r\n");
        body.extend_from_slice(lang.as_bytes());
        body.extend_from_slice(b"\r\n");
    }

    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(
        format!(
            "Content-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\nContent-Type: {content_type}\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(audio_bytes);
    body.extend_from_slice(b"\r\n");
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    body
}

fn clean_dictation_text(
    input: &str,
    remove_filler_words: bool,
    correction_word: Option<&str>,
    terms: &[String],
) -> String {
    let mut text = input.replace("\r\n", "\n").trim().to_owned();

    if let Some(cue) = correction_word.map(str::trim).filter(|c| !c.is_empty()) {
        let lower_cue = cue.to_ascii_lowercase();
        let lower_text = text.to_ascii_lowercase();
        if let Some(idx) = lower_text.find(&lower_cue)
            && let Some(slice) = text.get(idx + cue.len()..)
        {
            let after = slice.trim_start_matches(|c: char| {
                c.is_whitespace() || matches!(c, ',' | '.' | ';' | ':')
            });
            if !after.is_empty() {
                text = after.to_owned();
            }
        }
    }

    if remove_filler_words {
        let fillers = ["um", "uh", "erm", "ah", "hmm"];
        let words: Vec<&str> = text
            .split_whitespace()
            .filter(|w| {
                let stripped = w
                    .trim_matches(|c: char| matches!(c, ',' | '.' | '!' | '?'))
                    .to_ascii_lowercase();
                !fillers.contains(&stripped.as_str())
            })
            .collect();
        text = words.join(" ");
    }

    // Apply exact term spelling from user dictionary (case-insensitive whole-word replacement)
    for term in terms {
        let clean_term = term.trim();
        if clean_term.is_empty() {
            continue;
        }
        let target_lower = clean_term.to_ascii_lowercase();
        let replaced: Vec<String> = text
            .split_whitespace()
            .map(|tok| {
                let core =
                    tok.trim_matches(|c: char| matches!(c, ',' | '.' | '!' | '?' | ':' | ';'));
                if core.to_ascii_lowercase() == target_lower {
                    tok.replacen(core, clean_term, 1)
                } else {
                    tok.to_owned()
                }
            })
            .collect();
        text = replaced.join(" ");
    }

    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = collapsed.chars();
    match chars.next() {
        Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
        None => String::new(),
    }
}

fn scale_coord(norm: f64, dim: u32) -> u32 {
    if norm > 1.0 {
        return norm.round().clamp(0.0, dim as f64) as u32;
    }
    (norm.clamp(0.0, 1.0) * (dim as f64)).round() as u32
}

fn map_android_keycode(name: &str) -> &'static str {
    match name.trim().to_ascii_lowercase().as_str() {
        "home" => "KEYCODE_HOME",
        "back" => "KEYCODE_BACK",
        "enter" | "return" => "KEYCODE_ENTER",
        "backspace" | "delete" => "KEYCODE_DEL",
        "tab" => "KEYCODE_TAB",
        "escape" | "esc" => "KEYCODE_ESCAPE",
        "power" | "lock" => "KEYCODE_POWER",
        "volume_up" | "volumeup" => "KEYCODE_VOLUME_UP",
        "volume_down" | "volumedown" => "KEYCODE_VOLUME_DOWN",
        "recent" | "recents" | "overview" | "app_switch" => "KEYCODE_APP_SWITCH",
        "menu" => "KEYCODE_MENU",
        "up" | "arrowup" => "KEYCODE_DPAD_UP",
        "down" | "arrowdown" => "KEYCODE_DPAD_DOWN",
        "left" | "arrowleft" => "KEYCODE_DPAD_LEFT",
        "right" | "arrowright" => "KEYCODE_DPAD_RIGHT",
        _ => "KEYCODE_HOME",
    }
}

fn escape_adb_input_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            ' ' => out.push_str("%s"),
            'a'..='z' | 'A'..='Z' | '0'..='9' | '-' | '_' | '.' | '@' | ':' | '/' => out.push(ch),
            _ => {}
        }
    }
    out
}

fn extract_query_params(address: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let trimmed = address.trim();
    let query_part = match trimmed.split_once('?') {
        Some((_, q)) => q.split('#').next().unwrap_or(q),
        None => trimmed,
    };
    for pair in query_part.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            out.insert(url_decode(k), url_decode(v));
        }
    }
    out
}

async fn probe_python_version(python_path: &Path) -> Option<String> {
    let out = run_cmd_capture(
        &python_path.display().to_string(),
        &["--version"],
        None,
        Duration::from_secs(3),
    )
    .await
    .ok()?;
    if !out.status.success() {
        return None;
    }
    let combined = if !out.stdout.is_empty() {
        String::from_utf8_lossy(&out.stdout).into_owned()
    } else {
        String::from_utf8_lossy(&out.stderr).into_owned()
    };
    let trimmed = combined.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.trim_start_matches("Python ").to_owned())
    }
}

fn load_repo_hooks(root: &Path) -> (Option<Value>, Option<String>) {
    // 1. Try harpia.yaml / orca.yaml
    for yaml_name in ["harpia.yaml", "orca.yaml"] {
        let yaml_path = root.join(yaml_name);
        if yaml_path.is_file()
            && let Ok(raw) = fs::read_to_string(&yaml_path)
            && let Ok(parsed) = serde_yaml::from_str::<Value>(&raw)
            && parsed.is_object()
        {
            let setup = parsed
                .get("scripts")
                .and_then(|s| s.get("setup"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            return (Some(parsed), setup);
        }
    }

    // 2. Try .harpia/setup or .orca/setup scripts
    let mut scripts = serde_json::Map::new();
    for (dir, file, key) in [
        (".harpia", "setup", "setup"),
        (".orca", "setup", "setup"),
        (".harpia", "archive", "archive"),
        (".orca", "archive", "archive"),
    ] {
        if scripts.contains_key(key) {
            continue;
        }
        let p = root.join(dir).join(file);
        if p.is_file()
            && let Ok(content) = fs::read_to_string(&p)
            && !content.trim().is_empty()
        {
            scripts.insert(key.to_owned(), json!(content));
        }
    }

    if !scripts.is_empty() {
        let setup = scripts
            .get("setup")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        return (Some(json!({ "scripts": Value::Object(scripts) })), setup);
    }

    (None, None)
}

fn extract_script_field(val: Option<&Value>) -> Option<String> {
    let v = val?;
    if let Some(s) = v.as_str() {
        let t = s.trim();
        return (!t.is_empty()).then(|| t.to_owned());
    }
    if let Some(arr) = v.as_array() {
        let joined: Vec<&str> = arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        return (!joined.is_empty()).then(|| joined.join(" && "));
    }
    None
}

fn find_headless_chrome() -> Option<PathBuf> {
    for bin in [
        "google-chrome",
        "google-chrome-stable",
        "chromium",
        "chromium-browser",
        "msedge",
    ] {
        if let Some(p) = find_on_path(bin) {
            return Some(p);
        }
    }
    let extra_candidates = [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    ];
    for cand in extra_candidates {
        let p = PathBuf::from(cand);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

fn path_to_file_url(path: &Path) -> String {
    let raw = path.display().to_string().replace('\\', "/");
    if raw.starts_with('/') {
        format!("file://{raw}")
    } else {
        format!("file:///{raw}")
    }
}

fn detect_image_mime(bytes: &[u8], file_name: &str) -> Option<(&'static str, &'static str)> {
    if bytes.len() >= 8 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" {
        return Some(("image/png", "png"));
    }
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some(("image/jpeg", "jpg"));
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return Some(("image/gif", "gif"));
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(("image/webp", "webp"));
    }
    if file_name.to_ascii_lowercase().ends_with(".svg")
        && let Ok(text) = std::str::from_utf8(bytes)
        && text.contains("<svg")
    {
        return Some(("image/svg+xml", "svg"));
    }
    None
}

fn derive_repo_folder_name(url: &str) -> String {
    let trimmed = url.trim().trim_end_matches('/');
    let last = trimmed
        .rsplit(['/', ':'])
        .next()
        .unwrap_or("repository")
        .trim_end_matches(".git");
    let clean: String = last
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        .collect();
    if clean.is_empty() || clean == "." || clean == ".." {
        "repository".to_owned()
    } else {
        clean
    }
}

fn walk_codex_sessions_dir(root: &Path) -> (u64, u64, u64) {
    let mut total_bytes: u64 = 0;
    let mut file_count: u64 = 0;
    let mut session_count: u64 = 0;
    let mut visited: usize = 0;
    let mut stack: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];

    while let Some((dir, depth)) = stack.pop() {
        if depth > MAX_CODEX_WALK_DEPTH || visited >= MAX_CODEX_WALK_ENTRIES {
            break;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            visited += 1;
            if visited >= MAX_CODEX_WALK_ENTRIES {
                break;
            }
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                stack.push((path, depth + 1));
            } else if meta.is_file() {
                total_bytes = total_bytes.saturating_add(meta.len());
                file_count = file_count.saturating_add(1);
                if path
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("jsonl"))
                {
                    session_count = session_count.saturating_add(1);
                }
            }
        }
    }

    (total_bytes, file_count, session_count)
}

// ---------------------------------------------------------------------------
// Unified async RPC dispatcher
// ---------------------------------------------------------------------------

pub async fn dispatch_voice_emulator_extras_rpc(
    manager: &VoiceEmulatorExtrasManager,
    method: &str,
    params: Value,
) -> Option<Result<Value, String>> {
    if !VOICE_EMULATOR_EXTRAS_RPC_METHODS.contains(&method) {
        return None;
    }

    let result: Result<Value, String> = match method {
        // --- Voice Dictation (speech.ext.*) ---
        "speech.ext.getCatalog" => manager.speech_get_catalog(),

        "speech.ext.saveOpenAiApiKey" => {
            let key = opt_str(&params, &["apiKey", "key"]).unwrap_or("");
            manager.speech_save_openai_api_key(key)
        }

        "speech.ext.clearOpenAiApiKey" => manager.speech_clear_openai_api_key(),

        "speech.ext.saveOpenAiCompatibleProvider" => {
            let base_url = opt_str(&params, &["baseUrl"]).unwrap_or("");
            let model = opt_str(&params, &["model"]).unwrap_or("");
            let api_key = params.get("apiKey").and_then(Value::as_str).unwrap_or("");
            manager.speech_save_openai_compatible_provider(base_url, model, api_key)
        }

        "speech.ext.clearOpenAiCompatibleProvider" => {
            manager.speech_clear_openai_compatible_provider()
        }

        "speech.ext.startDictation" => {
            let dictation_id = opt_str(&params, &["dictationId", "sessionId"]);
            let model_id = opt_str(&params, &["modelId"]);
            let worktree_id = opt_str(&params, &["worktreeId"]);
            manager.speech_start_dictation(dictation_id, model_id, worktree_id)
        }

        "speech.ext.feedAudio" => {
            let dictation_id = opt_str(&params, &["dictationId", "sessionId"]).unwrap_or("");
            let audio_base64 = opt_str(&params, &["audioBase64", "chunkBase64"]).unwrap_or("");
            let sample_rate = opt_u64(&params, &["sampleRate"])
                .and_then(|v| u32::try_from(v).ok())
                .unwrap_or(16_000);
            let seq = opt_u64(&params, &["seq"]);
            manager.speech_feed_audio(dictation_id, audio_base64, sample_rate, seq)
        }

        "speech.ext.finishDictation" => {
            let dictation_id = opt_str(&params, &["dictationId", "sessionId"]).unwrap_or("");
            let language = opt_str(&params, &["language", "dictationLanguage"]);
            manager
                .speech_finish_dictation(dictation_id, language)
                .await
        }

        "speech.ext.cancelDictation" => {
            let dictation_id = opt_str(&params, &["dictationId", "sessionId"]).unwrap_or("");
            manager.speech_cancel_dictation(dictation_id)
        }

        "speech.ext.cleanUpDictation" => {
            let text = params.get("text").and_then(Value::as_str).unwrap_or("");
            let remove_fillers = opt_bool(&params, &["removeFillerWords"]).unwrap_or(true);
            let correction_word = opt_str(&params, &["correctionWord"]);
            let terms: Vec<String> = params
                .get("terms")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| {
                            v.as_str()
                                .or_else(|| v.get("term").and_then(Value::as_str))
                                .map(ToOwned::to_owned)
                        })
                        .collect()
                })
                .unwrap_or_default();
            Ok(manager.speech_clean_up_dictation(text, remove_fillers, correction_word, &terms))
        }

        // --- Mobile Emulator (emulator.ext.*) ---
        "emulator.ext.availability" => manager.emulator_availability().await,

        "emulator.ext.attach" => {
            let serial = opt_str(&params, &["serial", "deviceId", "device"]);
            manager.emulator_attach(serial).await
        }

        "emulator.ext.captureFrame" => {
            let serial = opt_str(&params, &["serial", "deviceId", "device"]);
            manager.emulator_capture_frame(serial).await
        }

        "emulator.ext.sendTouch" => manager.emulator_send_touch(&params).await,

        "emulator.ext.syncKeyboardLayout" => {
            let serial = opt_str(&params, &["serial", "deviceId", "device"]);
            let layout = opt_str(&params, &["layout"]);
            manager.emulator_sync_keyboard_layout(serial, layout)
        }

        "emulator.ext.shutdown" => {
            let serial = opt_str(&params, &["serial", "deviceId", "device"]);
            manager.emulator_shutdown(serial).await
        }

        // --- Google OAuth (google.ext.*) ---
        "google.ext.status" => manager.google_status(),

        "google.ext.client.import" => {
            let file = params.get("file").and_then(Value::as_str).unwrap_or("");
            manager.google_client_import(file)
        }

        "google.ext.client.export" => manager.google_client_export(),

        "google.ext.default.set" => {
            let account = opt_str(&params, &["account", "email"]).unwrap_or("");
            manager.google_default_set(account)
        }

        "google.ext.signIn.start" => manager.google_sign_in_start(&params),

        "google.ext.signIn.wait" => {
            let flow_id = opt_str(&params, &["flowId"]).unwrap_or("");
            manager.google_sign_in_wait(flow_id)
        }

        "google.ext.signIn.cancel" => {
            let flow_id = opt_str(&params, &["flowId"]).unwrap_or("");
            manager.google_sign_in_cancel(flow_id)
        }

        "google.ext.finishSignIn" => {
            let flow_id = opt_str(&params, &["flowId"]).unwrap_or("");
            let address = opt_str(&params, &["address", "url"]).unwrap_or("");
            manager.google_finish_sign_in(flow_id, address).await
        }

        "google.ext.disconnect" => {
            let account = opt_str(&params, &["account", "email"]);
            let revoke = opt_bool(&params, &["revoke"]).unwrap_or(false);
            manager.google_disconnect(account, revoke).await
        }

        "google.ext.findDownloadedKey" => {
            let since = opt_u64(&params, &["since"]).unwrap_or(0);
            let project_id = opt_str(&params, &["projectId"]);
            manager.google_find_downloaded_key(since, project_id)
        }

        // --- Python Notebook Kernel (notebook.ext.*) ---
        "notebook.ext.listPythonEnvironments" => {
            let file_path = opt_str(&params, &["filePath"]);
            let root_path = opt_str(&params, &["rootPath"]);
            let run_ws = opt_bool(&params, &["runWorkspaceInterpreters"]).unwrap_or(false);
            manager
                .notebook_list_python_environments(file_path, root_path, run_ws)
                .await
        }

        "notebook.ext.describePython" => {
            let path = opt_str(&params, &["path"]).unwrap_or("");
            manager.notebook_describe_python(path).await
        }

        "notebook.ext.startKernel" => {
            let file_path = opt_str(&params, &["filePath"]).unwrap_or("");
            let python = opt_str(&params, &["python"]).unwrap_or("");
            manager.notebook_start_kernel(file_path, python).await
        }

        "notebook.ext.execute" => {
            let file_path = opt_str(&params, &["filePath"]).unwrap_or("");
            let code = params.get("code").and_then(Value::as_str).unwrap_or("");
            let timeout_secs = opt_u64(&params, &["timeoutSecs"]);
            manager
                .notebook_execute(file_path, code, timeout_secs)
                .await
        }

        "notebook.ext.interrupt" => {
            let file_path = opt_str(&params, &["filePath"]).unwrap_or("");
            manager.notebook_interrupt(file_path)
        }

        "notebook.ext.shutdownKernel" => {
            let file_path = opt_str(&params, &["filePath"]).unwrap_or("");
            manager.notebook_shutdown_kernel(file_path)
        }

        // --- Desktop Extras (extras.*) ---
        "extras.hooks.check" => {
            let repo_path = opt_str(&params, &["repoPath", "path", "repo"]).unwrap_or("");
            manager.extras_hooks_check(repo_path)
        }

        "extras.hooks.inspectSetupScriptImports" => {
            let repo_path = opt_str(&params, &["repoPath", "path", "repo"]).unwrap_or("");
            manager.extras_hooks_inspect_setup_script_imports(repo_path)
        }

        "extras.hooks.readIssueCommand" => {
            let repo_path = opt_str(&params, &["repoPath", "path", "repo"]).unwrap_or("");
            manager.extras_hooks_read_issue_command(repo_path)
        }

        "extras.hooks.writeIssueCommand" => {
            let repo_path = opt_str(&params, &["repoPath", "path", "repo"]).unwrap_or("");
            let content = params.get("content").and_then(Value::as_str).unwrap_or("");
            manager.extras_hooks_write_issue_command(repo_path, content)
        }

        "extras.hooks.runApprovedSetup" => {
            let wt_path = opt_str(&params, &["worktreePath", "path", "worktree"]).unwrap_or("");
            let hash = opt_str(&params, &["approvedSetupHash"]).unwrap_or("");
            manager.extras_hooks_run_approved_setup(wt_path, hash).await
        }

        "extras.docPreview.mintGrant" => {
            let root = opt_str(&params, &["root", "requestBase"]).unwrap_or("");
            let entry = opt_str(&params, &["entryRelativePath"]).unwrap_or("");
            manager.extras_doc_preview_mint_grant(root, entry)
        }

        "extras.docPreview.authorizeDirectory" => {
            let grant_id = opt_str(&params, &["grantId"]).unwrap_or("");
            let rel = opt_str(&params, &["relativePath"]).unwrap_or("");
            manager.extras_doc_preview_authorize_directory(grant_id, rel)
        }

        "extras.docPreview.revokeGrant" => {
            let grant_id = opt_str(&params, &["grantId"]).unwrap_or("");
            manager.extras_doc_preview_revoke_grant(grant_id)
        }

        "extras.export.htmlToPdf" => {
            let html = params.get("html").and_then(Value::as_str).unwrap_or("");
            let title = opt_str(&params, &["title"]).unwrap_or("document");
            let dest = opt_str(&params, &["destinationPath", "outputPath"]);
            manager.extras_export_html_to_pdf(html, title, dest).await
        }

        "extras.pet.import" => manager.extras_pet_import(&params),

        "extras.pet.read" => {
            let id = opt_str(&params, &["id"]).unwrap_or("");
            let file_name = opt_str(&params, &["fileName"]).unwrap_or("");
            manager.extras_pet_read(id, file_name)
        }

        "extras.pet.delete" => {
            let id = opt_str(&params, &["id"]).unwrap_or("");
            let file_name = opt_str(&params, &["fileName"]).unwrap_or("");
            manager.extras_pet_delete(id, file_name)
        }

        "extras.appIcon.importCustom" => manager.extras_app_icon_import_custom(&params),

        "extras.appIcon.readCustomPreview" => manager.extras_app_icon_read_custom_preview(),

        "extras.appIcon.removeCustom" => manager.extras_app_icon_remove_custom(),

        "extras.permissions.developerStatus" => Ok(manager.extras_permissions_developer_status()),

        "extras.permissions.computerUseStatus" => {
            Ok(manager.extras_permissions_computer_use_status())
        }

        "extras.permissions.testLocalNetwork" => {
            let host = opt_str(&params, &["host"]).unwrap_or("");
            let port = opt_u64(&params, &["port"])
                .and_then(|v| u16::try_from(v).ok())
                .unwrap_or(0);
            Ok(manager
                .extras_permissions_test_local_network(host, port)
                .await)
        }

        "extras.feedback.submit" => manager.extras_feedback_submit(&params),

        "extras.shells.status" => Ok(manager.extras_shells_status().await),

        "extras.repo.baseRefDefault" => {
            let repo_path = opt_str(&params, &["repoPath", "path", "repo"]).unwrap_or("");
            manager.extras_repo_base_ref_default(repo_path).await
        }

        "extras.repo.checkCloneTarget" => {
            let url = opt_str(&params, &["url"]).unwrap_or("");
            let dest = opt_str(&params, &["destination"]).unwrap_or("");
            let folder_name = opt_str(&params, &["folderName"]);
            manager.extras_repo_check_clone_target(url, dest, folder_name)
        }

        "extras.repo.show" => {
            let repo_id = opt_str(&params, &["repoId", "repo", "id"]);
            let repo_path = opt_str(&params, &["repoPath", "path"]);
            manager.extras_repo_show(repo_id, repo_path).await
        }

        "extras.worktree.adoptProvisionedRoot" => {
            manager
                .extras_worktree_adopt_provisioned_root(&params)
                .await
        }

        "extras.worktree.prefetchCreateBase" => {
            let repo_path = opt_str(&params, &["repoPath", "path", "repo"]).unwrap_or("");
            let base_branch = opt_str(&params, &["baseBranch"]);
            manager
                .extras_worktree_prefetch_create_base(repo_path, base_branch)
                .await
        }

        "extras.worktree.previewNestedRemoval" => {
            let wt_path = opt_str(&params, &["worktreePath", "path", "worktree"]).unwrap_or("");
            manager
                .extras_worktree_preview_nested_removal(wt_path)
                .await
        }

        "extras.worktree.resolveCallerParent" => {
            let parent = opt_str(&params, &["parentWorktreeId", "worktreeId", "worktree"]);
            Ok(json!({ "parentWorktreeId": parent }))
        }

        "extras.worktree.resolvePrBase" => manager.extras_worktree_resolve_pr_base(&params).await,

        "extras.worktree.teardownMissingTerminals" => Ok(json!({ "ok": true, "tornDown": [] })),

        "extras.project.checkSecretsReadiness" => {
            Ok(manager.extras_project_check_secrets_readiness(&params))
        }

        "extras.projectHostSetup.list" => manager.extras_project_host_setup_list(),

        "extras.projectHostSetup.create" | "extras.projectHostSetup.setupExistingFolder" => {
            manager.extras_project_host_setup_create(&params)
        }

        "extras.projectHostSetup.update" => manager.extras_project_host_setup_update(&params),

        "extras.projectHostSetup.delete" => manager.extras_project_host_setup_delete(&params),

        "extras.workspaceCleanup.codexHistoryDiskUsage" => {
            let cid = opt_str(&params, &["consumerId"]);
            manager.extras_workspace_cleanup_codex_history_disk_usage(cid)
        }

        "extras.workspaceCleanup.releaseCodexHistoryDiskUsage" => {
            let cid = opt_str(&params, &["consumerId"]).unwrap_or("");
            manager.extras_workspace_cleanup_release_codex_history_disk_usage(cid)
        }

        "extras.settings.mutateNativeChatSessionOptions" => {
            manager.extras_settings_mutate_native_chat_session_options(&params)
        }

        "extras.sidebarInputs.reportView" => manager.extras_sidebar_inputs_report_view(params),

        _ => return None,
    };

    Some(result)
}

pub fn create_shared_voice_emulator_extras_manager(
    profile_dir: &Path,
) -> Result<Arc<VoiceEmulatorExtrasManager>, String> {
    VoiceEmulatorExtrasManager::open(profile_dir).map(Arc::new)
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("harpia-extras-{label}-{}", Uuid::new_v4().simple()));
        let _ = fs::create_dir_all(&dir);
        dir
    }

    #[test]
    fn speech_keys_sealed_at_rest_and_dictation_buffers_cleanup() {
        let dir = temp_dir("speech");
        let mgr_res = VoiceEmulatorExtrasManager::open(&dir);
        assert!(mgr_res.is_ok());
        let Ok(mgr) = mgr_res else {
            let _ = fs::remove_dir_all(&dir);
            return;
        };

        let secret_key = "sk-proj-test-secret-key-9876543210";
        assert!(mgr.speech_save_openai_api_key(secret_key).is_ok());

        // Plaintext API key MUST NEVER appear in extras-state.json
        let persisted_raw = fs::read_to_string(dir.join(EXTRAS_STATE_FILE)).unwrap_or_default();
        assert!(!persisted_raw.contains(secret_key));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Ok(meta) = fs::metadata(dir.join(EXTRAS_STATE_FILE)) {
                assert_eq!(meta.permissions().mode() & 0o777, 0o600);
            }
        }

        // OpenAI-compatible provider preserves sealed key when saved with blank key + same URL
        assert!(
            mgr.speech_save_openai_compatible_provider(
                "https://whisper.example.test/v1",
                "whisper-large-v3",
                "compat-secret-token-xyz"
            )
            .is_ok()
        );
        assert!(
            mgr.speech_save_openai_compatible_provider(
                "https://whisper.example.test/v1",
                "whisper-large-v3-turbo",
                ""
            )
            .is_ok()
        );
        if let Ok(cat) = mgr.speech_get_catalog() {
            assert_eq!(
                cat.pointer("/openAiApiKey/configured")
                    .and_then(Value::as_bool),
                Some(true)
            );
            assert_eq!(
                cat.pointer("/openAiCompatibleProvider/hasApiKey")
                    .and_then(Value::as_bool),
                Some(true)
            );
        }

        // Dictation session start -> feed -> cancel removes buffer file
        let started = mgr.speech_start_dictation(Some("sess-1"), None, None);
        assert!(started.is_ok());
        let pcm = vec![0u8; 320];
        let fed = mgr.speech_feed_audio("sess-1", &encode_base64(&pcm), 16_000, Some(0));
        assert!(fed.is_ok());
        assert!(dir.join("dictation").join("sess-1.pcm").is_file());
        assert!(mgr.speech_cancel_dictation("sess-1").is_ok());
        assert!(!dir.join("dictation").join("sess-1.pcm").exists());

        // Path traversal rejected
        assert!(
            mgr.speech_start_dictation(Some("../escape"), None, None)
                .is_err()
        );

        // Deterministic cleanup
        let cleaned = mgr.speech_clean_up_dictation(
            "um hello scratch that uh deploy to harpia studio",
            true,
            Some("scratch that"),
            &["Harpia".to_owned(), "Studio".to_owned()],
        );
        assert_eq!(
            cleaned.get("text").and_then(Value::as_str),
            Some("Deploy to Harpia Studio")
        );

        assert!(mgr.speech_clear_openai_api_key().is_ok());
        assert!(mgr.speech_clear_openai_compatible_provider().is_ok());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn google_oauth_client_import_seal_pkce_and_downloads_scan() {
        let dir = temp_dir("google");
        let fake_home = temp_dir("google-home");
        let downloads = fake_home.join("Downloads");
        let _ = fs::create_dir_all(&downloads);

        let mgr_res = VoiceEmulatorExtrasManager::open_with_home(&dir, Some(fake_home.clone()));
        assert!(mgr_res.is_ok());
        let Ok(mgr) = mgr_res else {
            let _ = fs::remove_dir_all(&dir);
            let _ = fs::remove_dir_all(&fake_home);
            return;
        };

        let client_json = r#"{
            "installed": {
                "client_id": "123456.apps.googleusercontent.com",
                "project_id": "harpia-demo",
                "auth_uri": "https://accounts.google.com/o/oauth2/v2/auth",
                "token_uri": "https://oauth2.googleapis.com/token",
                "client_secret": "GOCSPX-super-secret-google-key",
                "redirect_uris": ["http://127.0.0.1"]
            }
        }"#;
        let _ = fs::write(downloads.join("client_secret_123456.json"), client_json);

        let found = mgr.google_find_downloaded_key(0, Some("harpia-demo"));
        assert!(found.is_ok());
        if let Ok(val) = found {
            assert_eq!(
                val.get("name").and_then(Value::as_str),
                Some("client_secret_123456.json")
            );
        }

        assert!(mgr.google_client_import(client_json).is_ok());
        let raw_state = fs::read_to_string(dir.join(EXTRAS_STATE_FILE)).unwrap_or_default();
        assert!(!raw_state.contains("GOCSPX-super-secret-google-key"));

        let started = mgr.google_sign_in_start(&json!({ "callerLoopbackPort": 54321 }));
        assert!(started.is_ok());
        if let Ok(val) = started {
            let auth_url = val.get("authUrl").and_then(Value::as_str).unwrap_or("");
            assert!(auth_url.contains("code_challenge_method=S256"));
            assert!(auth_url.contains("123456.apps.googleusercontent.com"));
            let flow_id = val.get("flowId").and_then(Value::as_str).unwrap_or("");
            assert!(mgr.google_sign_in_wait(flow_id).is_ok());
            assert!(mgr.google_sign_in_cancel(flow_id).is_ok());
        }

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&fake_home);
    }

    #[tokio::test]
    async fn hooks_approval_hash_gate_and_codex_disk_usage_and_pets() {
        let dir = temp_dir("extras");
        let fake_home = temp_dir("extras-home");
        let repo_dir = temp_dir("extras-repo");

        // Seed fake ~/.codex/sessions with real files
        let sessions = fake_home.join(".codex").join("sessions").join("2026");
        let _ = fs::create_dir_all(&sessions);
        let _ = fs::write(sessions.join("s1.jsonl"), vec![b'a'; 128]);
        let _ = fs::write(sessions.join("s2.jsonl"), vec![b'b'; 256]);

        // Seed .harpia/setup hook
        let _ = fs::create_dir_all(repo_dir.join(".harpia"));
        let _ = fs::write(
            repo_dir.join(".harpia").join("setup"),
            "echo harpia-setup-ok",
        );

        let mgr_res = VoiceEmulatorExtrasManager::open_with_home(&dir, Some(fake_home.clone()));
        assert!(mgr_res.is_ok());
        let Ok(mgr) = mgr_res else {
            return;
        };

        // Codex disk usage
        let usage = mgr.extras_workspace_cleanup_codex_history_disk_usage(Some("c1"));
        assert!(usage.is_ok());
        if let Ok(val) = usage {
            assert_eq!(val.get("bytes").and_then(Value::as_u64), Some(384));
            assert_eq!(val.get("sessionCount").and_then(Value::as_u64), Some(2));
        }
        assert!(
            mgr.extras_workspace_cleanup_release_codex_history_disk_usage("c1")
                .is_ok()
        );

        // Hooks check + mismatch fail-closed + approved run
        let check = mgr.extras_hooks_check(&repo_dir.display().to_string());
        assert!(check.is_ok());
        let hash = check
            .ok()
            .and_then(|v| {
                v.get("contentHash")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
            })
            .unwrap_or_default();
        assert_eq!(hash.len(), 64);

        let mismatch = mgr
            .extras_hooks_run_approved_setup(&repo_dir.display().to_string(), "wrong-hash")
            .await;
        assert!(mismatch.is_ok());
        if let Ok(val) = mismatch {
            assert_eq!(val.get("status").and_then(Value::as_str), Some("mismatch"));
        }

        let approved = mgr
            .extras_hooks_run_approved_setup(&repo_dir.display().to_string(), &hash)
            .await;
        assert!(approved.is_ok());
        if let Ok(val) = approved {
            assert_eq!(val.get("status").and_then(Value::as_str), Some("started"));
            assert!(
                val.get("stdout")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .contains("harpia-setup-ok")
            );
        }

        // Pet PNG import -> read -> delete
        let tiny_png: [u8; 24] = [
            0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, b'I', b'H', b'D', b'R', 0,
            0, 0, 1, 0, 0, 0, 1,
        ];
        let pet = mgr.extras_pet_import(&json!({
            "base64": encode_base64(&tiny_png),
            "fileName": "buddy.png",
            "label": "Buddy"
        }));
        assert!(pet.is_ok());
        if let Ok(val) = pet {
            let pid = val.get("id").and_then(Value::as_str).unwrap_or("");
            let fname = val.get("fileName").and_then(Value::as_str).unwrap_or("");
            assert!(mgr.extras_pet_read(pid, fname).is_ok());
            assert!(mgr.extras_pet_delete(pid, fname).is_ok());
        }

        // Unknown RPC returns None
        assert!(
            dispatch_voice_emulator_extras_rpc(&mgr, "unknown.rpc", json!({}))
                .await
                .is_none()
        );

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&fake_home);
        let _ = fs::remove_dir_all(&repo_dir);
    }

    #[tokio::test]
    async fn python_notebook_kernel_executes_when_python_present() {
        let dir = temp_dir("notebook");
        let mgr_res = VoiceEmulatorExtrasManager::open(&dir);
        assert!(mgr_res.is_ok());
        let Ok(mgr) = mgr_res else {
            return;
        };

        let envs = mgr
            .notebook_list_python_environments(None, Some(&dir.display().to_string()), false)
            .await;
        assert!(envs.is_ok());

        if let Some(py) = find_on_path("python3").or_else(|| find_on_path("python")) {
            let nb = dir.join("demo.ipynb").display().to_string();
            let started = mgr
                .notebook_start_kernel(&nb, &py.display().to_string())
                .await;
            assert!(started.is_ok());
            let exec = mgr
                .notebook_execute(&nb, "print('hello')\n2 + 3", Some(10))
                .await;
            assert!(exec.is_ok());
            if let Ok(val) = exec {
                assert_eq!(val.get("ok").and_then(Value::as_bool), Some(true));
                let frames = val.get("frames").and_then(Value::as_array);
                assert!(frames.is_some_and(|f| f.len() >= 3));
            }
            assert!(mgr.notebook_shutdown_kernel(&nb).is_ok());
        }

        let _ = fs::remove_dir_all(&dir);
    }
}
