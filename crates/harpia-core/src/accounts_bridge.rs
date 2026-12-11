use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use harpia_vault::sealing::{HostSecretStore, set_dir_mode_0700, write_atomic_owner_only};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use uuid::Uuid;
use zeroize::Zeroizing;

pub const ACCOUNTS_SEAL_AAD: &str = "harpia.accounts.v1";
const BRIDGE_FILENAME: &str = "accounts-bridge.json";
const MAX_DISPLAY_NAME_LEN: usize = 120;
const MAX_API_KEY_LEN: usize = 4_096;
const MAX_COOKIE_LEN: usize = 65_536;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| u64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SealedSlotPayload {
    slot: String,
    value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SealedCredentialEntry {
    kind: String,
    sealed_blob: String,
    updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManagedAccountRecord {
    id: String,
    provider: String,
    email: Option<String>,
    display_name: Option<String>,
    subject: Option<String>,
    auth_method: String,
    runtime: String,
    wsl_distro: Option<String>,
    managed_home_path: Option<String>,
    organization_uuid: Option<String>,
    organization_name: Option<String>,
    provider_account_id: Option<String>,
    workspace_label: Option<String>,
    workspace_account_id: Option<String>,
    credential_slot: Option<String>,
    created_at_ms: u64,
    updated_at_ms: u64,
    last_authenticated_at_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CodexResetCreditLedger {
    available_count: u32,
    total_earned_count: u32,
    next_expires_at_ms: Option<u64>,
    redeemed_keys: Vec<String>,
    last_redeemed_at_ms: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClaudeResetGrantLedger {
    redeemed_request_ids: Vec<String>,
    last_redeemed_at_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManagedDataAccountRecord {
    id: String,
    label: String,
    source_data_home: String,
    integrations: Vec<String>,
    created_at_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedDataAccounts {
    accounts: Vec<ManagedDataAccountRecord>,
    active_account_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedAccountsState {
    version: u32,
    #[serde(default)]
    managed_accounts: Vec<ManagedAccountRecord>,
    #[serde(default)]
    label_overrides: BTreeMap<String, String>,
    #[serde(default)]
    active_by_provider_target: BTreeMap<String, BTreeMap<String, Option<String>>>,
    #[serde(default)]
    account_order: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    sealed_credentials: BTreeMap<String, SealedCredentialEntry>,
    #[serde(default)]
    codex_reset_credits: BTreeMap<String, CodexResetCreditLedger>,
    #[serde(default)]
    claude_reset_grants: BTreeMap<String, ClaudeResetGrantLedger>,
    #[serde(default = "default_antigravity_chat_auth")]
    antigravity_chat_auth: Value,
    #[serde(default)]
    antigravity_chat_sign_in_revision: u64,
    #[serde(default)]
    antigravity_chat_invalidation: u64,
    #[serde(default)]
    antigravity_chat_signed_in_personal: bool,
    #[serde(default)]
    antigravity_chat_signed_in_business: bool,
    #[serde(default)]
    antigravity_login_revision: u64,
    #[serde(default)]
    data_accounts: BTreeMap<String, PersistedDataAccounts>,
}

fn default_antigravity_chat_auth() -> Value {
    json!({ "method": "oauth-personal" })
}

impl Default for PersistedAccountsState {
    fn default() -> Self {
        Self {
            version: 1,
            managed_accounts: Vec::new(),
            label_overrides: BTreeMap::new(),
            active_by_provider_target: BTreeMap::new(),
            account_order: BTreeMap::new(),
            sealed_credentials: BTreeMap::new(),
            codex_reset_credits: BTreeMap::new(),
            claude_reset_grants: BTreeMap::new(),
            antigravity_chat_auth: default_antigravity_chat_auth(),
            antigravity_chat_sign_in_revision: 0,
            antigravity_chat_invalidation: 0,
            antigravity_chat_signed_in_personal: false,
            antigravity_chat_signed_in_business: false,
            antigravity_login_revision: 0,
            data_accounts: BTreeMap::new(),
        }
    }
}

struct PendingCliLogin {
    flow_id: String,
    provider: String,
    account_id: Option<String>,
    phase: String,
    intent: Option<String>,
    url: Option<String>,
    error: Option<String>,
    child: Option<Child>,
    started_at_ms: u64,
}

#[derive(Debug, Clone, Default)]
struct DiscoveredClaudeHost {
    cli_installed: bool,
    has_auth: bool,
    email: Option<String>,
    organization_uuid: Option<String>,
    organization_name: Option<String>,
    auth_method: String,
    home_path: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct DiscoveredCodexHost {
    cli_installed: bool,
    has_auth: bool,
    auth_kind: String,
    email: Option<String>,
    provider_account_id: Option<String>,
    workspace_label: Option<String>,
    plan_type: Option<String>,
    home_path: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct DiscoveredAntigravityHost {
    cli_installed: bool,
    agy_version: Option<String>,
    signed_in: bool,
    email: Option<String>,
    subject: Option<String>,
    auth_method: String,
    expired_at_ms: Option<u64>,
    has_refresh_token: bool,
    adc_available: bool,
    adc_project: Option<String>,
    env_api_key: bool,
}

#[derive(Debug, Clone, Default)]
struct DiscoveredCursorHost {
    signed_in: bool,
    email: Option<String>,
    display_name: Option<String>,
    credential_source: Option<String>,
    plan_type: Option<String>,
    token_fresh: bool,
}

#[derive(Debug, Clone, Default)]
struct DiscoveredCopilotHost {
    signed_in: bool,
    login: Option<String>,
    host: Option<String>,
    plan_type: Option<String>,
    source: Option<String>,
    mismatch_login: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct DiscoveredGrokHost {
    signed_in: bool,
    email: Option<String>,
    team_id: Option<String>,
    token_fresh: bool,
    usage_supported: bool,
}

#[derive(Debug, Clone, Default)]
struct DiscoveredHostProviders {
    claude: DiscoveredClaudeHost,
    codex: DiscoveredCodexHost,
    antigravity: DiscoveredAntigravityHost,
    cursor: DiscoveredCursorHost,
    copilot: DiscoveredCopilotHost,
    grok: DiscoveredGrokHost,
    opencode_go_configured: bool,
    minimax_env_key: bool,
    zcode_cli_configured: bool,
    zcode_env_key: bool,
    deepseek_env_key: bool,
}

#[derive(Debug, Clone)]
struct IncomingRateLimitWindow {
    provider: String,
    account_id: Option<String>,
    remaining_pct: u8,
    reset_at_ms: Option<u64>,
    retry_after_secs: Option<u64>,
    limited: bool,
    updated_at_ms: u64,
}

pub struct AccountsBridgeStore {
    profile_dir: PathBuf,
    state_path: PathBuf,
    home_override: Option<PathBuf>,
    sealer: HostSecretStore,
    state: Mutex<PersistedAccountsState>,
    pending_logins: Arc<Mutex<HashMap<String, PendingCliLogin>>>,
}

impl AccountsBridgeStore {
    pub fn open(profile_dir: &Path) -> Result<Self, String> {
        Self::open_with_home(profile_dir, None)
    }

    pub fn open_with_home(
        profile_dir: &Path,
        home_override: Option<PathBuf>,
    ) -> Result<Self, String> {
        fs::create_dir_all(profile_dir)
            .map_err(|e| format!("failed to create accounts profile dir: {e}"))?;
        let vault_dir = profile_dir.join("vault");
        let sealer = HostSecretStore::open(&vault_dir)
            .map_err(|e| format!("failed to open accounts secret store: {e}"))?;
        let state_path = profile_dir.join(BRIDGE_FILENAME);
        let mut state = if state_path.exists() {
            let bytes = fs::read(&state_path)
                .map_err(|e| format!("failed to read accounts bridge store: {e}"))?;
            serde_json::from_slice::<PersistedAccountsState>(&bytes)
                .map_err(|e| format!("failed to parse accounts bridge store: {e}"))?
        } else {
            PersistedAccountsState::default()
        };
        if state.version == 0 {
            state.version = 1;
        }

        Ok(Self {
            profile_dir: profile_dir.to_path_buf(),
            state_path,
            home_override,
            sealer,
            state: Mutex::new(state),
            pending_logins: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    fn persist_locked(&self, state: &PersistedAccountsState) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(state)
            .map_err(|e| format!("failed to serialize accounts bridge state: {e}"))?;
        write_atomic_owner_only(&self.state_path, &bytes)
            .map_err(|e| format!("failed to persist accounts bridge state: {e}"))
    }

    fn seal_slot(&self, slot: &str, secret_value: &str) -> Result<String, String> {
        let trimmed = Zeroizing::new(secret_value.trim().to_owned());
        if trimmed.is_empty() {
            return Err("credential value must not be empty".to_owned());
        }
        let payload = SealedSlotPayload {
            slot: slot.to_owned(),
            value: (*trimmed).clone(),
        };
        let serialized = Zeroizing::new(
            serde_json::to_string(&payload)
                .map_err(|e| format!("failed to serialize sealed payload: {e}"))?,
        );
        self.sealer
            .seal(serialized.as_bytes(), ACCOUNTS_SEAL_AAD)
            .map_err(|e| format!("failed to seal account credential: {e}"))
    }

    pub fn unseal_credential_for_host(
        &self,
        slot: &str,
    ) -> Result<Option<Zeroizing<String>>, String> {
        let sealed_blob = {
            let guard = self
                .state
                .lock()
                .map_err(|_| "accounts bridge lock poisoned".to_owned())?;
            guard
                .sealed_credentials
                .get(slot)
                .map(|entry| entry.sealed_blob.clone())
        };
        let Some(blob) = sealed_blob else {
            return Ok(None);
        };
        let raw = self
            .sealer
            .unseal(&blob, ACCOUNTS_SEAL_AAD)
            .map_err(|e| format!("failed to unseal account credential: {e}"))?;
        let parsed: SealedSlotPayload = serde_json::from_slice(&raw)
            .map_err(|e| format!("corrupt sealed credential payload: {e}"))?;
        if parsed.slot != slot {
            return Err("sealed credential slot binding mismatch".to_owned());
        }
        Ok(Some(Zeroizing::new(parsed.value)))
    }

    fn resolve_home_dir(&self) -> Option<PathBuf> {
        self.home_override.clone().or_else(dirs::home_dir)
    }

    fn allow_process_env(&self) -> bool {
        self.home_override.is_none()
    }

    /// Resolves the managed account home directory for an explicit `account_id` owned by this store.
    pub fn account_home_by_id(&self, provider: &str, account_id: &str) -> Option<String> {
        let provider_norm = normalize_provider(provider);
        let state = self.state.lock().ok()?;
        let rec = state
            .managed_accounts
            .iter()
            .find(|a| a.id == account_id && a.provider == provider_norm)?;
        let home = rec.managed_home_path.as_deref()?.trim();
        if !home.is_empty() && Path::new(home).is_dir() {
            Some(home.to_owned())
        } else {
            None
        }
    }

    /// Resolves the effective isolated config home (e.g. `CLAUDE_CONFIG_DIR` / `CODEX_HOME`) for
    /// spawning an agent of `provider`. Prefers an explicitly selected Harpia-managed account;
    /// for Claude, if the system default `~/.claude` is not signed in (and no `CLAUDE_CONFIG_DIR`
    /// or `ANTHROPIC_API_KEY` env var is active), falls back to an already-signed-in local Orca
    /// Claude profile home so users migrating from Orca work out of the box.
    pub fn active_account_home(&self, provider: &str) -> Option<String> {
        let provider_norm = normalize_provider(provider);
        if let Ok(state) = self.state.lock() {
            let (active_id, _) = resolve_active_by_runtime(&state, &provider_norm);
            if let Some(id) = active_id
                && let Some(rec) = state
                    .managed_accounts
                    .iter()
                    .find(|a| a.id == id && a.provider == provider_norm)
                && let Some(home) = rec.managed_home_path.as_deref()
                && !home.trim().is_empty()
                && Path::new(home).is_dir()
            {
                return Some(home.to_owned());
            }
        }

        if provider_norm == "claude" {
            let allow_env = self.allow_process_env();
            if allow_env
                && (env_non_empty("CLAUDE_CONFIG_DIR") || env_non_empty("ANTHROPIC_API_KEY"))
            {
                return None;
            }
            let home = self.resolve_home_dir();
            let default_dir = home.as_deref().map(|h| h.join(".claude"));
            let default_has_auth = default_dir
                .as_deref()
                .is_some_and(|dir| probe_claude_config_dir(dir, home.as_deref(), true).has_auth);
            if !default_has_auth
                && let Some(orca_home) = discover_orca_claude_profile_home(home.as_deref())
            {
                return Some(orca_home.to_string_lossy().to_string());
            }
        }

        None
    }

    fn discover_host_providers(&self) -> DiscoveredHostProviders {
        let home = self.resolve_home_dir();
        let allow_env = self.allow_process_env();
        DiscoveredHostProviders {
            claude: discover_claude_host(home.as_deref(), allow_env),
            codex: discover_codex_host(home.as_deref(), allow_env),
            antigravity: discover_antigravity_host(home.as_deref(), allow_env),
            cursor: discover_cursor_host(home.as_deref()),
            copilot: discover_copilot_host(home.as_deref()),
            grok: discover_grok_host(home.as_deref(), allow_env),
            opencode_go_configured: discover_opencode_go(home.as_deref(), allow_env),
            minimax_env_key: allow_env && env_non_empty("MINIMAX_API_KEY"),
            zcode_cli_configured: discover_zcode_cli(home.as_deref()),
            zcode_env_key: allow_env
                && (env_non_empty("ZHIPU_API_KEY")
                    || env_non_empty("GLM_API_KEY")
                    || env_non_empty("ZCODE_API_KEY")),
            deepseek_env_key: allow_env && env_non_empty("DEEPSEEK_API_KEY"),
        }
    }

    fn build_claude_state(
        &self,
        state: &PersistedAccountsState,
        discovered: &DiscoveredHostProviders,
    ) -> Value {
        let mut accounts = Vec::new();
        for rec in sorted_provider_records(state, "claude") {
            let label =
                resolved_display_name(state, "claude", &rec.id, rec.display_name.as_deref());
            let mut obj = Map::new();
            obj.insert("id".to_owned(), json!(rec.id));
            obj.insert(
                "email".to_owned(),
                json!(rec.email.clone().unwrap_or_default()),
            );
            if let Some(dn) = label {
                obj.insert("displayName".to_owned(), json!(dn));
            }
            obj.insert("managedAuthRuntime".to_owned(), json!(rec.runtime));
            obj.insert("wslDistro".to_owned(), json!(rec.wsl_distro));
            obj.insert("authMethod".to_owned(), json!(rec.auth_method));
            obj.insert("organizationUuid".to_owned(), json!(rec.organization_uuid));
            obj.insert("organizationName".to_owned(), json!(rec.organization_name));
            obj.insert("createdAt".to_owned(), json!(rec.created_at_ms));
            obj.insert("updatedAt".to_owned(), json!(rec.updated_at_ms));
            obj.insert(
                "lastAuthenticatedAt".to_owned(),
                json!(rec.last_authenticated_at_ms),
            );
            if let Some(home) = &rec.managed_home_path {
                obj.insert("home".to_owned(), json!(home));
            }
            accounts.push(Value::Object(obj));
        }

        let (active_host, active_wsl) = resolve_active_by_runtime(state, "claude");
        let mut root = Map::new();
        root.insert("accounts".to_owned(), Value::Array(accounts));
        root.insert("activeAccountId".to_owned(), json!(active_host));
        root.insert(
            "activeAccountIdsByRuntime".to_owned(),
            json!({
                "host": active_host,
                "wsl": active_wsl
            }),
        );
        root.insert(
            "cliInstalled".to_owned(),
            json!(discovered.claude.cli_installed),
        );
        if let Some(email) = &discovered.claude.email {
            root.insert("systemDefaultEmail".to_owned(), json!(email));
        }
        if let Some(org) = &discovered.claude.organization_uuid {
            root.insert("systemDefaultOrganizationUuid".to_owned(), json!(org));
        }
        if let Some(org_name) = &discovered.claude.organization_name {
            root.insert("systemDefaultOrganizationName".to_owned(), json!(org_name));
        }
        if let Some(home) = &discovered.claude.home_path {
            root.insert("systemDefaultHome".to_owned(), json!(home));
        }
        Value::Object(root)
    }

    fn build_codex_state(
        &self,
        state: &PersistedAccountsState,
        discovered: &DiscoveredHostProviders,
    ) -> Value {
        let mut accounts = Vec::new();
        for rec in sorted_provider_records(state, "codex") {
            let label = resolved_display_name(state, "codex", &rec.id, rec.display_name.as_deref());
            let mut obj = Map::new();
            obj.insert("id".to_owned(), json!(rec.id));
            obj.insert(
                "email".to_owned(),
                json!(rec.email.clone().unwrap_or_default()),
            );
            if let Some(dn) = label {
                obj.insert("displayName".to_owned(), json!(dn));
            }
            obj.insert("managedHomeRuntime".to_owned(), json!(rec.runtime));
            obj.insert("wslDistro".to_owned(), json!(rec.wsl_distro));
            obj.insert(
                "providerAccountId".to_owned(),
                json!(rec.provider_account_id),
            );
            obj.insert("workspaceLabel".to_owned(), json!(rec.workspace_label));
            obj.insert(
                "workspaceAccountId".to_owned(),
                json!(rec.workspace_account_id),
            );
            obj.insert("createdAt".to_owned(), json!(rec.created_at_ms));
            obj.insert("updatedAt".to_owned(), json!(rec.updated_at_ms));
            obj.insert(
                "lastAuthenticatedAt".to_owned(),
                json!(rec.last_authenticated_at_ms),
            );
            accounts.push(Value::Object(obj));
        }

        let (active_host, active_wsl) = resolve_active_by_runtime(state, "codex");
        json!({
            "accounts": accounts,
            "activeAccountId": active_host,
            "activeAccountIdsByRuntime": {
                "host": active_host,
                "wsl": active_wsl
            },
            "cliInstalled": discovered.codex.cli_installed,
            "systemDefaultHome": discovered.codex.home_path,
            "systemDefault": {
                "hasAuth": discovered.codex.has_auth,
                "authKind": if discovered.codex.auth_kind.is_empty() { "none" } else { discovered.codex.auth_kind.as_str() },
                "email": discovered.codex.email,
                "providerAccountId": discovered.codex.provider_account_id,
                "workspaceLabel": discovered.codex.workspace_label
            }
        })
    }

    fn build_antigravity_state(
        &self,
        state: &PersistedAccountsState,
        discovered: &DiscoveredHostProviders,
        target_key: &str,
    ) -> Value {
        let mut accounts = Vec::new();
        for rec in sorted_provider_records(state, "antigravity") {
            let label =
                resolved_display_name(state, "antigravity", &rec.id, rec.display_name.as_deref());
            let mut obj = Map::new();
            obj.insert("id".to_owned(), json!(rec.id));
            obj.insert("email".to_owned(), json!(rec.email));
            if let Some(dn) = label {
                obj.insert("displayName".to_owned(), json!(dn));
            }
            obj.insert("subject".to_owned(), json!(rec.subject));
            obj.insert("authMethod".to_owned(), json!(rec.auth_method));
            obj.insert("createdAt".to_owned(), json!(rec.created_at_ms));
            obj.insert("updatedAt".to_owned(), json!(rec.updated_at_ms));
            accounts.push(Value::Object(obj));
        }

        let selected_id = state
            .active_by_provider_target
            .get("antigravity")
            .and_then(|m| m.get(target_key))
            .cloned()
            .flatten();

        let current_account = if discovered.antigravity.signed_in {
            let mut curr = Map::new();
            curr.insert("email".to_owned(), json!(discovered.antigravity.email));
            curr.insert("subject".to_owned(), json!(discovered.antigravity.subject));
            curr.insert(
                "authMethod".to_owned(),
                json!(discovered.antigravity.auth_method),
            );
            curr.insert(
                "identityKnown".to_owned(),
                json!(
                    discovered.antigravity.email.is_some()
                        || discovered.antigravity.subject.is_some()
                ),
            );
            if let Some(exp) = discovered.antigravity.expired_at_ms {
                let now = now_ms();
                if exp <= now {
                    curr.insert("expiredAt".to_owned(), json!(exp));
                } else {
                    curr.insert("expiresIn".to_owned(), json!(exp.saturating_sub(now)));
                }
                if !discovered.antigravity.has_refresh_token {
                    curr.insert("cannotRefresh".to_owned(), json!(true));
                }
            }
            Some(Value::Object(curr))
        } else {
            None
        };

        let active_id = selected_id.clone().or_else(|| {
            discovered.antigravity.email.as_ref().and_then(|email| {
                state
                    .managed_accounts
                    .iter()
                    .find(|a| {
                        a.provider == "antigravity"
                            && a.email
                                .as_deref()
                                .is_some_and(|e| e.eq_ignore_ascii_case(email))
                    })
                    .map(|a| a.id.clone())
            })
        });

        let saved_api_key = state
            .sealed_credentials
            .contains_key("antigravity-chat:apiKey");
        let auth_method = state
            .antigravity_chat_auth
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or("oauth-personal");
        let chat_key_on_agy = auth_method == "gemini-api-key"
            && (saved_api_key || discovered.antigravity.env_api_key);
        let chat_uses_agy = discovered.antigravity.cli_installed
            && (discovered.antigravity.signed_in || chat_key_on_agy);

        let mut root = Map::new();
        root.insert("accounts".to_owned(), Value::Array(accounts));
        root.insert("activeAccountId".to_owned(), json!(active_id));
        root.insert("currentAccount".to_owned(), json!(current_account));
        root.insert("selectedAccountId".to_owned(), json!(selected_id));
        root.insert(
            "agyInstalled".to_owned(),
            json!(discovered.antigravity.cli_installed),
        );
        root.insert("chatUsesAgy".to_owned(), json!(chat_uses_agy));
        if let Some(ver) = &discovered.antigravity.agy_version {
            root.insert("chatAgyVersion".to_owned(), json!(ver));
        }
        root.insert(
            "chatAgySignedOut".to_owned(),
            json!(discovered.antigravity.cli_installed && !discovered.antigravity.signed_in),
        );
        root.insert("chatKeyOnAgy".to_owned(), json!(chat_key_on_agy));
        if let Some(distro) = target_key.strip_prefix("wsl:") {
            root.insert("resolvedWslDistro".to_owned(), json!(distro));
        }
        Value::Object(root)
    }

    fn build_rate_limits_state(
        &self,
        state: &PersistedAccountsState,
        discovered: &DiscoveredHostProviders,
        rate_limits_json: &Value,
    ) -> Value {
        let windows = parse_incoming_rate_limits(rate_limits_json);
        let now = now_ms();

        let minimax_cookie = state.sealed_credentials.contains_key("minimax:cookie");
        let minimax_api_key =
            state.sealed_credentials.contains_key("minimax:apiKey") || discovered.minimax_env_key;
        let opencode_go_key = state.sealed_credentials.contains_key("opencode-go:apiKey")
            || discovered.opencode_go_configured;
        let grok_auth =
            state.sealed_credentials.contains_key("grok:apiKey") || discovered.grok.signed_in;
        let cursor_auth =
            state.sealed_credentials.contains_key("cursor:apiKey") || discovered.cursor.signed_in;
        let copilot_auth =
            state.sealed_credentials.contains_key("copilot:token") || discovered.copilot.signed_in;
        let zcode_key = state.sealed_credentials.contains_key("zcode:apiKey")
            || discovered.zcode_cli_configured
            || discovered.zcode_env_key;
        let deepseek_key =
            state.sealed_credentials.contains_key("deepseek:apiKey") || discovered.deepseek_env_key;

        let active_codex_key = state
            .active_by_provider_target
            .get("codex")
            .and_then(|m| m.get("host"))
            .cloned()
            .flatten()
            .unwrap_or_else(|| "default".to_owned());

        let codex_credits = state
            .codex_reset_credits
            .get(&active_codex_key)
            .or_else(|| state.codex_reset_credits.get("default"));

        let claude_entry = build_provider_rate_limits_entry(
            "claude",
            &windows,
            discovered.claude.has_auth
                || state
                    .managed_accounts
                    .iter()
                    .any(|a| a.provider == "claude"),
            if discovered.claude.has_auth {
                Some("oauth")
            } else {
                None
            },
            None,
            None,
            now,
        );

        let codex_entry = build_provider_rate_limits_entry(
            "codex",
            &windows,
            discovered.codex.has_auth
                || state.managed_accounts.iter().any(|a| a.provider == "codex"),
            if discovered.codex.auth_kind == "oauth" {
                Some("oauth")
            } else if discovered.codex.has_auth {
                Some("cli")
            } else {
                None
            },
            discovered.codex.plan_type.as_deref(),
            codex_credits,
            now,
        );

        let antigravity_entry = build_provider_rate_limits_entry(
            "antigravity",
            &windows,
            discovered.antigravity.signed_in
                || state
                    .managed_accounts
                    .iter()
                    .any(|a| a.provider == "antigravity"),
            if discovered.antigravity.signed_in {
                Some("oauth")
            } else {
                None
            },
            None,
            None,
            now,
        );

        let gemini_entry = build_provider_rate_limits_entry(
            "gemini",
            &windows,
            discovered.antigravity.env_api_key || discovered.antigravity.adc_available,
            Some("cli"),
            None,
            None,
            now,
        );

        let opencode_go_entry = build_provider_rate_limits_entry(
            "opencode-go",
            &windows,
            opencode_go_key,
            Some("cli"),
            None,
            None,
            now,
        );
        let kimi_entry =
            build_provider_rate_limits_entry("kimi", &windows, false, None, None, None, now);
        let minimax_entry = build_provider_rate_limits_entry(
            "minimax",
            &windows,
            minimax_cookie || minimax_api_key,
            Some("web"),
            None,
            None,
            now,
        );
        let grok_entry = build_provider_rate_limits_entry(
            "grok",
            &windows,
            grok_auth,
            Some("cli"),
            None,
            None,
            now,
        );
        let cursor_entry = build_provider_rate_limits_entry(
            "cursor",
            &windows,
            cursor_auth,
            Some("cli"),
            discovered.cursor.plan_type.as_deref(),
            None,
            now,
        );
        let copilot_entry = build_provider_rate_limits_entry(
            "copilot",
            &windows,
            copilot_auth,
            Some("cli"),
            discovered.copilot.plan_type.as_deref(),
            None,
            now,
        );
        let zcode_entry = build_provider_rate_limits_entry(
            "zcode",
            &windows,
            zcode_key,
            Some("cli"),
            None,
            None,
            now,
        );
        let muse_entry =
            build_provider_rate_limits_entry("muse", &windows, false, None, None, None, now);
        let deepseek_entry = build_provider_rate_limits_entry(
            "deepseek",
            &windows,
            deepseek_key,
            Some("cli"),
            None,
            None,
            now,
        );

        let active_claude_id = state
            .active_by_provider_target
            .get("claude")
            .and_then(|m| m.get("host"))
            .cloned()
            .flatten();
        let inactive_claude: Vec<Value> = state
            .managed_accounts
            .iter()
            .filter(|a| a.provider == "claude" && active_claude_id.as_deref() != Some(a.id.as_str()))
            .map(|a| {
                let win = windows.iter().find(|w| {
                    normalize_provider(&w.provider) == "claude"
                        && w.account_id.as_deref() == Some(a.id.as_str())
                });
                json!({
                    "accountId": a.id,
                    "rateLimits": win.map(|w| window_to_provider_rate_limits("claude", w, None, None)),
                    "updatedAt": win.map_or(a.updated_at_ms, |w| w.updated_at_ms),
                    "isFetching": false
                })
            })
            .collect();

        let active_codex_id = state
            .active_by_provider_target
            .get("codex")
            .and_then(|m| m.get("host"))
            .cloned()
            .flatten();
        let inactive_codex: Vec<Value> = state
            .managed_accounts
            .iter()
            .filter(|a| a.provider == "codex" && active_codex_id.as_deref() != Some(a.id.as_str()))
            .map(|a| {
                let win = windows.iter().find(|w| {
                    normalize_provider(&w.provider) == "codex"
                        && w.account_id.as_deref() == Some(a.id.as_str())
                });
                json!({
                    "accountId": a.id,
                    "rateLimits": win.map(|w| window_to_provider_rate_limits("codex", w, None, None)),
                    "updatedAt": win.map_or(a.updated_at_ms, |w| w.updated_at_ms),
                    "isFetching": false
                })
            })
            .collect();

        let active_agy_id = state
            .active_by_provider_target
            .get("antigravity")
            .and_then(|m| m.get("host"))
            .cloned()
            .flatten();
        let agy_usage_list: Vec<Value> = sorted_provider_records(state, "antigravity")
            .into_iter()
            .map(|a| {
                let is_active = active_agy_id.as_deref() == Some(a.id.as_str());
                let label =
                    resolved_display_name(state, "antigravity", &a.id, a.display_name.as_deref());
                let mut item = Map::new();
                item.insert("accountId".to_owned(), json!(a.id));
                item.insert("email".to_owned(), json!(a.email));
                if let Some(dn) = label {
                    item.insert("displayName".to_owned(), json!(dn));
                }
                item.insert("active".to_owned(), json!(is_active));
                item.insert("selected".to_owned(), json!(is_active));
                item.insert(
                    "rateLimits".to_owned(),
                    if is_active {
                        antigravity_entry.clone()
                    } else {
                        Value::Null
                    },
                );
                Value::Object(item)
            })
            .collect();

        json!({
            "claude": claude_entry,
            "codex": codex_entry,
            "gemini": gemini_entry,
            "opencodeGo": opencode_go_entry,
            "kimi": kimi_entry,
            "minimax": minimax_entry,
            "grok": grok_entry,
            "antigravity": antigravity_entry,
            "cursor": cursor_entry,
            "copilot": copilot_entry,
            "zcode": zcode_entry,
            "muse": muse_entry,
            "deepseek": deepseek_entry,
            "minimaxCookieConfigured": minimax_cookie,
            "minimaxApiKeyConfigured": minimax_api_key,
            "opencodeGoApiKeyConfigured": opencode_go_key,
            "grokAuthConfigured": grok_auth,
            "cursorAuthConfigured": cursor_auth,
            "copilotAuthConfigured": copilot_auth,
            "zcodePlanApiKeyConfigured": zcode_key,
            "deepseekApiKeyConfigured": deepseek_key,
            "claudeTarget": { "runtime": "host", "wslDistro": null },
            "codexTarget": { "runtime": "host", "wslDistro": null },
            "antigravityTarget": { "runtime": "host", "wslDistro": null },
            "inactiveClaudeAccounts": inactive_claude,
            "inactiveCodexAccounts": inactive_codex,
            "antigravityAccounts": agy_usage_list
        })
    }

    pub fn list_snapshot(&self, rate_limits_json: Value) -> Value {
        let discovered = self.discover_host_providers();
        let state = match self.state.lock() {
            Ok(g) => g.clone(),
            Err(_) => PersistedAccountsState::default(),
        };

        let claude = self.build_claude_state(&state, &discovered);
        let codex = self.build_codex_state(&state, &discovered);
        let antigravity = self.build_antigravity_state(&state, &discovered, "host");
        let rate_limits = self.build_rate_limits_state(&state, &discovered, &rate_limits_json);

        let mut flat_accounts: Vec<Value> = state
            .managed_accounts
            .iter()
            .map(|rec| {
                let active_id = state
                    .active_by_provider_target
                    .get(&rec.provider)
                    .and_then(|m| m.get("host"))
                    .cloned()
                    .flatten();
                json!({
                    "id": rec.id,
                    "provider": rec.provider,
                    "email": rec.email,
                    "displayName": resolved_display_name(
                        &state,
                        &rec.provider,
                        &rec.id,
                        rec.display_name.as_deref()
                    ),
                    "authMethod": rec.auth_method,
                    "runtime": rec.runtime,
                    "wslDistro": rec.wsl_distro,
                    "active": active_id.as_deref() == Some(rec.id.as_str()),
                    "createdAt": rec.created_at_ms,
                    "updatedAt": rec.updated_at_ms
                })
            })
            .collect();

        if discovered.claude.has_auth
            && !state
                .managed_accounts
                .iter()
                .any(|a| a.provider == "claude")
        {
            flat_accounts.push(json!({
                "id": "host-default:claude",
                "provider": "claude",
                "email": discovered.claude.email,
                "authMethod": discovered.claude.auth_method,
                "runtime": "host",
                "active": true,
                "discovered": true
            }));
        }
        if discovered.codex.has_auth
            && !state.managed_accounts.iter().any(|a| a.provider == "codex")
        {
            flat_accounts.push(json!({
                "id": "host-default:codex",
                "provider": "codex",
                "email": discovered.codex.email,
                "authMethod": discovered.codex.auth_kind,
                "runtime": "host",
                "active": true,
                "discovered": true
            }));
        }
        if discovered.antigravity.signed_in
            && !state
                .managed_accounts
                .iter()
                .any(|a| a.provider == "antigravity")
        {
            flat_accounts.push(json!({
                "id": "host-default:antigravity",
                "provider": "antigravity",
                "email": discovered.antigravity.email,
                "authMethod": discovered.antigravity.auth_method,
                "runtime": "host",
                "active": true,
                "discovered": true
            }));
        }

        json!({
            "claude": claude,
            "codex": codex,
            "antigravity": antigravity,
            "rateLimits": rate_limits,
            "accounts": flat_accounts
        })
    }

    pub fn add_or_reauth_account(
        &self,
        provider_raw: &str,
        params: &Value,
    ) -> Result<Value, String> {
        let provider = normalize_provider(provider_raw);
        if provider.is_empty() {
            return Err("provider is required".to_owned());
        }

        let now = now_ms();
        let existing_id = params
            .get("accountId")
            .or_else(|| params.get("id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let account_id = existing_id
            .clone()
            .unwrap_or_else(|| format!("acct-{}-{}", provider, Uuid::new_v4().simple()));

        let runtime = params
            .get("runtime")
            .and_then(Value::as_str)
            .filter(|r| *r == "host" || *r == "wsl")
            .unwrap_or("host")
            .to_owned();
        let wsl_distro = params
            .get("wslDistro")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        let email = params
            .get("email")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let display_name = params
            .get("displayName")
            .or_else(|| params.get("label"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        if let Some(ref dn) = display_name
            && dn.chars().count() > MAX_DISPLAY_NAME_LEN
        {
            return Err(format!(
                "displayName must be at most {MAX_DISPLAY_NAME_LEN} characters"
            ));
        }

        let managed_home = params
            .get("configDir")
            .or_else(|| params.get("sourceHome"))
            .or_else(|| params.get("home"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                self.profile_dir
                    .join("account-homes")
                    .join(&provider)
                    .join(&account_id)
            });

        fs::create_dir_all(&managed_home)
            .map_err(|e| format!("failed to prepare managed account directory: {e}"))?;
        let _ = set_dir_mode_0700(&managed_home);

        let raw_secret = params
            .get("credential")
            .or_else(|| params.get("apiKey"))
            .or_else(|| params.get("token"))
            .or_else(|| params.get("cookie"))
            .and_then(Value::as_str)
            .map(|s| Zeroizing::new(s.trim().to_owned()))
            .filter(|s| !s.is_empty());

        let mut credential_slot: Option<String> = None;
        let sealed_entry = if let Some(secret) = raw_secret {
            let slot = format!("account:{provider}:{account_id}");
            let blob = self.seal_slot(&slot, &secret)?;
            credential_slot = Some(slot.clone());
            Some((
                slot,
                SealedCredentialEntry {
                    kind: "token".to_owned(),
                    sealed_blob: blob,
                    updated_at_ms: now,
                },
            ))
        } else {
            None
        };

        let spawn_cli = params
            .get("spawnCli")
            .and_then(Value::as_bool)
            .unwrap_or(self.allow_process_env());

        let mut flow_id: Option<String> = None;
        let mut cli_started = false;
        if sealed_entry.is_none()
            && spawn_cli
            && matches!(provider.as_str(), "claude" | "codex" | "antigravity")
            && let Some(fid) = self.try_spawn_cli_login(&provider, &account_id, &managed_home)
        {
            flow_id = Some(fid);
            cli_started = true;
        }

        let discovered = self.discover_host_providers();
        let target_key = format_runtime_target(&runtime, wsl_distro.as_deref());

        let result_state = {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| "accounts bridge lock poisoned".to_owned())?;

            if let Some((slot, entry)) = sealed_entry {
                guard.sealed_credentials.insert(slot, entry);
            }

            if let Some(existing) = guard
                .managed_accounts
                .iter_mut()
                .find(|a| a.provider == provider && a.id == account_id)
            {
                if email.is_some() {
                    existing.email = email.clone();
                }
                if display_name.is_some() {
                    existing.display_name = display_name.clone();
                }
                if credential_slot.is_some() {
                    existing.credential_slot = credential_slot.clone();
                }
                existing.updated_at_ms = now;
                existing.last_authenticated_at_ms = now;
            } else {
                let fallback_email = email.or_else(|| match provider.as_str() {
                    "claude" => discovered.claude.email.clone(),
                    "codex" => discovered.codex.email.clone(),
                    "antigravity" => discovered.antigravity.email.clone(),
                    _ => None,
                });
                let auth_method = params
                    .get("authMethod")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| match provider.as_str() {
                        "claude" => "subscription-oauth".to_owned(),
                        "antigravity" => "google".to_owned(),
                        _ => "oauth".to_owned(),
                    });
                let subject = params
                    .get("subject")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
                    .or_else(|| {
                        if provider == "antigravity" {
                            discovered.antigravity.subject.clone()
                        } else {
                            None
                        }
                    });

                guard.managed_accounts.push(ManagedAccountRecord {
                    id: account_id.clone(),
                    provider: provider.clone(),
                    email: fallback_email,
                    display_name: display_name.clone(),
                    subject,
                    auth_method,
                    runtime: runtime.clone(),
                    wsl_distro: wsl_distro.clone(),
                    managed_home_path: Some(managed_home.to_string_lossy().to_string()),
                    organization_uuid: params
                        .get("organizationUuid")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                    organization_name: params
                        .get("organizationName")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                    provider_account_id: params
                        .get("providerAccountId")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                    workspace_label: params
                        .get("workspaceLabel")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                    workspace_account_id: params
                        .get("workspaceAccountId")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                    credential_slot,
                    created_at_ms: now,
                    updated_at_ms: now,
                    last_authenticated_at_ms: now,
                });
            }

            let activate_if_empty = params
                .get("activateIfSelectionWasEmpty")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let target_map = guard
                .active_by_provider_target
                .entry(provider.clone())
                .or_default();
            if activate_if_empty
                && target_map
                    .get(&target_key)
                    .and_then(|v| v.as_ref())
                    .is_none()
            {
                target_map.insert(target_key.clone(), Some(account_id.clone()));
            }
            if provider == "antigravity" {
                guard.antigravity_login_revision =
                    guard.antigravity_login_revision.saturating_add(1);
            }

            self.persist_locked(&guard)?;
            self.build_provider_account_state(&guard, &discovered, &provider, &target_key)
        };

        let mut response = match result_state {
            Value::Object(map) => map,
            other => {
                let mut m = Map::new();
                m.insert("state".to_owned(), other);
                m
            }
        };
        response.insert("accountId".to_owned(), json!(account_id));
        if let Some(fid) = flow_id {
            response.insert("flowId".to_owned(), json!(fid));
        }
        response.insert("loginStarted".to_owned(), json!(cli_started));
        Ok(Value::Object(response))
    }

    fn try_spawn_cli_login(
        &self,
        provider: &str,
        account_id: &str,
        managed_home: &Path,
    ) -> Option<String> {
        let (program, args, env_key): (&str, Vec<&str>, Option<&str>) = match provider {
            "claude" => ("claude", vec!["auth", "login"], Some("CLAUDE_CONFIG_DIR")),
            "codex" => ("codex", vec!["login"], Some("CODEX_HOME")),
            "antigravity" => ("agy", vec!["auth", "login"], None),
            _ => return None,
        };

        let bin = find_executable_in_path(&[program])?;
        let mut cmd = Command::new(&bin);
        cmd.args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(key) = env_key {
            cmd.env(key, managed_home);
        }

        let mut child = cmd.spawn().ok()?;
        let flow_id = format!("login-{}", Uuid::new_v4().simple());
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        {
            let Ok(mut pending) = self.pending_logins.lock() else {
                let _ = child.kill();
                return None;
            };
            if let Some(mut prev) = pending.remove(provider)
                && let Some(ref mut prev_child) = prev.child
            {
                let _ = prev_child.kill();
                let _ = prev_child.wait();
            }
            pending.insert(
                provider.to_owned(),
                PendingCliLogin {
                    flow_id: flow_id.clone(),
                    provider: provider.to_owned(),
                    account_id: Some(account_id.to_owned()),
                    phase: "waiting".to_owned(),
                    intent: Some("signIn".to_owned()),
                    url: None,
                    error: None,
                    child: Some(child),
                    started_at_ms: now_ms(),
                },
            );
        }

        for stream in [
            stdout.map(|s| Box::new(BufReader::new(s)) as Box<dyn BufRead + Send>),
            stderr.map(|s| Box::new(BufReader::new(s)) as Box<dyn BufRead + Send>),
        ]
        .into_iter()
        .flatten()
        {
            let pending_ref = Arc::clone(&self.pending_logins);
            let prov_owned = provider.to_owned();
            let flow_owned = flow_id.clone();
            std::thread::spawn(move || {
                for line in stream.lines().map_while(Result::ok) {
                    if let Some(url) = extract_https_url(&line)
                        && let Ok(mut map) = pending_ref.lock()
                        && let Some(entry) = map.get_mut(&prov_owned)
                        && entry.flow_id == flow_owned
                        && entry.url.is_none()
                    {
                        entry.url = Some(url);
                    }
                }
            });
        }

        Some(flow_id)
    }

    pub fn cancel_pending_login(&self, provider_raw: &str) -> bool {
        let provider = normalize_provider(provider_raw);
        let Ok(mut pending) = self.pending_logins.lock() else {
            return false;
        };
        if let Some(mut entry) = pending.remove(&provider) {
            if let Some(ref mut child) = entry.child {
                let _ = child.kill();
                let _ = child.wait();
            }
            return true;
        }
        false
    }

    pub fn get_pending_login_url(&self, provider_raw: &str) -> Option<String> {
        let provider = normalize_provider(provider_raw);
        let Ok(pending) = self.pending_logins.lock() else {
            return None;
        };
        pending.get(&provider).and_then(|e| e.url.clone())
    }

    pub fn select_account(
        &self,
        provider_raw: &str,
        account_id: Option<&str>,
        runtime_target: Option<&str>,
    ) -> Result<Value, String> {
        let provider = normalize_provider(provider_raw);
        if provider.is_empty() {
            return Err("provider is required".to_owned());
        }
        let target_key = normalize_target_key(runtime_target);
        let normalized_id = account_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        let discovered = self.discover_host_providers();
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "accounts bridge lock poisoned".to_owned())?;

        if target_key == "wsl:*" {
            let target_map = guard
                .active_by_provider_target
                .entry(provider.clone())
                .or_default();
            let wsl_keys: Vec<String> = target_map
                .keys()
                .filter(|k| k.starts_with("wsl:"))
                .cloned()
                .collect();
            for key in wsl_keys {
                target_map.insert(key, normalized_id.clone());
            }
            target_map.insert("wsl:default".to_owned(), normalized_id);
        } else {
            let target_map = guard
                .active_by_provider_target
                .entry(provider.clone())
                .or_default();
            target_map.insert(target_key.clone(), normalized_id);
        }

        if provider == "antigravity" {
            guard.antigravity_login_revision = guard.antigravity_login_revision.saturating_add(1);
        }
        self.persist_locked(&guard)?;

        Ok(self.build_provider_account_state(&guard, &discovered, &provider, &target_key))
    }

    pub fn rename_account(
        &self,
        provider_raw: &str,
        account_id: &str,
        label: Option<&str>,
    ) -> Result<Value, String> {
        let provider = normalize_provider(provider_raw);
        let id = account_id.trim();
        if provider.is_empty() || id.is_empty() {
            return Err("provider and accountId are required".to_owned());
        }

        let cleaned = label
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        if let Some(ref dn) = cleaned
            && dn.chars().count() > MAX_DISPLAY_NAME_LEN
        {
            return Err(format!(
                "displayName must be at most {MAX_DISPLAY_NAME_LEN} characters"
            ));
        }

        let now = now_ms();
        let discovered = self.discover_host_providers();
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "accounts bridge lock poisoned".to_owned())?;

        let override_key = format!("{provider}:{id}");
        if let Some(ref dn) = cleaned {
            guard.label_overrides.insert(override_key, dn.clone());
        } else {
            guard.label_overrides.remove(&override_key);
        }

        if let Some(rec) = guard
            .managed_accounts
            .iter_mut()
            .find(|a| a.provider == provider && a.id == id)
        {
            rec.display_name = cleaned.clone();
            rec.updated_at_ms = now;
        }
        self.persist_locked(&guard)?;

        if provider == "antigravity" {
            return Ok(json!({
                "accountId": id,
                "displayName": cleaned
            }));
        }

        Ok(self.build_provider_account_state(&guard, &discovered, &provider, "host"))
    }

    pub fn remove_account(&self, provider_raw: &str, account_id: &str) -> Result<Value, String> {
        let provider = normalize_provider(provider_raw);
        let id = account_id.trim();
        if provider.is_empty() || id.is_empty() {
            return Err("provider and accountId are required".to_owned());
        }

        let discovered = self.discover_host_providers();
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "accounts bridge lock poisoned".to_owned())?;

        let mut slots_to_remove = Vec::new();
        guard.managed_accounts.retain(|a| {
            if a.provider == provider && a.id == id {
                if let Some(slot) = &a.credential_slot {
                    slots_to_remove.push(slot.clone());
                }
                false
            } else {
                true
            }
        });
        slots_to_remove.push(format!("account:{provider}:{id}"));
        for slot in slots_to_remove {
            guard.sealed_credentials.remove(&slot);
        }
        guard.label_overrides.remove(&format!("{provider}:{id}"));

        if let Some(target_map) = guard.active_by_provider_target.get_mut(&provider) {
            for val in target_map.values_mut() {
                if val.as_deref() == Some(id) {
                    *val = None;
                }
            }
        }
        if let Some(order) = guard.account_order.get_mut(&provider) {
            order.retain(|item| item != id);
        }
        if provider == "antigravity" {
            guard.antigravity_login_revision = guard.antigravity_login_revision.saturating_add(1);
        }

        self.persist_locked(&guard)?;
        Ok(self.build_provider_account_state(&guard, &discovered, &provider, "host"))
    }

    pub fn reorder_accounts(
        &self,
        provider_raw: &str,
        ordered_ids: &[String],
    ) -> Result<Value, String> {
        let provider = normalize_provider(provider_raw);
        if provider.is_empty() {
            return Err("provider is required".to_owned());
        }
        let discovered = self.discover_host_providers();
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "accounts bridge lock poisoned".to_owned())?;
        guard
            .account_order
            .insert(provider.clone(), ordered_ids.to_vec());
        self.persist_locked(&guard)?;
        Ok(self.build_provider_account_state(&guard, &discovered, &provider, "host"))
    }

    pub fn set_codex_reset_credits(
        &self,
        account_id: Option<&str>,
        available_count: u32,
        total_earned_count: u32,
        next_expires_at_ms: Option<u64>,
    ) -> Result<(), String> {
        let key = account_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("default")
            .to_owned();
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "accounts bridge lock poisoned".to_owned())?;
        let entry = guard.codex_reset_credits.entry(key).or_default();
        entry.available_count = available_count;
        entry.total_earned_count = total_earned_count.max(available_count);
        entry.next_expires_at_ms = next_expires_at_ms;
        self.persist_locked(&guard)
    }

    pub fn consume_codex_reset_credit(
        &self,
        account_id: Option<&str>,
        idempotency_key: Option<&str>,
        rate_limits_json: Value,
    ) -> Result<Value, String> {
        let key = account_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("default")
            .to_owned();
        let idem = idempotency_key
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let now = now_ms();

        let discovered = self.discover_host_providers();
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "accounts bridge lock poisoned".to_owned())?;
        let ledger = guard.codex_reset_credits.entry(key).or_default();

        let outcome = if let Some(ref k) = idem
            && ledger.redeemed_keys.iter().any(|existing| existing == k)
        {
            "alreadyRedeemed"
        } else if ledger.available_count == 0 {
            "noCredit"
        } else {
            ledger.available_count = ledger.available_count.saturating_sub(1);
            ledger.last_redeemed_at_ms = Some(now);
            if let Some(k) = idem {
                ledger.redeemed_keys.push(k);
                if ledger.redeemed_keys.len() > 128 {
                    let drop_count = ledger.redeemed_keys.len().saturating_sub(128);
                    ledger.redeemed_keys.drain(0..drop_count);
                }
            }
            "reset"
        };

        let last_redeemed = ledger.last_redeemed_at_ms;
        self.persist_locked(&guard)?;
        let rate_limits = self.build_rate_limits_state(&guard, &discovered, &rate_limits_json);
        Ok(json!({
            "outcome": outcome,
            "lastRedeemedAt": last_redeemed,
            "state": rate_limits
        }))
    }

    pub fn use_claude_reset_grant(
        &self,
        account_id: Option<&str>,
        request_id: &str,
        rate_limits_json: Value,
    ) -> Result<Value, String> {
        let key = account_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("default")
            .to_owned();
        let req = request_id.trim().to_owned();
        let now = now_ms();

        let discovered = self.discover_host_providers();
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "accounts bridge lock poisoned".to_owned())?;
        let ledger = guard.claude_reset_grants.entry(key).or_default();

        let outcome = if !req.is_empty() && ledger.redeemed_request_ids.iter().any(|r| r == &req) {
            "alreadyUsed"
        } else {
            if !req.is_empty() {
                ledger.redeemed_request_ids.push(req);
            }
            ledger.last_redeemed_at_ms = Some(now);
            "ineligible"
        };
        let last_redeemed = ledger.last_redeemed_at_ms;
        self.persist_locked(&guard)?;
        let rate_limits = self.build_rate_limits_state(&guard, &discovered, &rate_limits_json);
        Ok(json!({
            "outcome": outcome,
            "lastRedeemedAt": last_redeemed,
            "state": rate_limits
        }))
    }

    pub fn provider_status(&self, provider_raw: &str) -> Value {
        let provider = normalize_provider(provider_raw);
        let discovered = self.discover_host_providers();
        let state = match self.state.lock() {
            Ok(g) => g.clone(),
            Err(_) => PersistedAccountsState::default(),
        };

        match provider.as_str() {
            "cursor" => {
                let has_saved = state.sealed_credentials.contains_key("cursor:apiKey");
                let signed_in = discovered.cursor.signed_in || has_saved;
                let source = discovered.cursor.credential_source.clone().or_else(|| {
                    if has_saved {
                        Some("keychain".to_owned())
                    } else {
                        None
                    }
                });
                json!({
                    "signedIn": signed_in,
                    "email": discovered.cursor.email,
                    "displayName": discovered.cursor.display_name,
                    "credentialSource": source,
                    "planType": discovered.cursor.plan_type,
                    "tokenFresh": discovered.cursor.token_fresh || has_saved,
                    "error": null
                })
            }
            "copilot" => {
                let has_saved = state.sealed_credentials.contains_key("copilot:token");
                let signed_in = discovered.copilot.signed_in || has_saved;
                let source = discovered.copilot.source.clone().or_else(|| {
                    if has_saved {
                        Some("config".to_owned())
                    } else {
                        None
                    }
                });
                json!({
                    "signedIn": signed_in,
                    "login": discovered.copilot.login,
                    "host": discovered.copilot.host.or_else(|| if signed_in { Some("github.com".to_owned()) } else { None }),
                    "planType": discovered.copilot.plan_type,
                    "source": source,
                    "mismatchLogin": discovered.copilot.mismatch_login,
                    "error": null
                })
            }
            "grok" => {
                let has_saved = state.sealed_credentials.contains_key("grok:apiKey");
                let signed_in = discovered.grok.signed_in || has_saved;
                json!({
                    "signedIn": signed_in,
                    "email": discovered.grok.email,
                    "teamId": discovered.grok.team_id,
                    "tokenFresh": discovered.grok.token_fresh || has_saved,
                    "usageSupported": discovered.grok.usage_supported || has_saved,
                    "error": null
                })
            }
            "opencode-go" | "opencodego" => {
                let api_key_configured =
                    state.sealed_credentials.contains_key("opencode-go:apiKey")
                        || discovered.opencode_go_configured;
                json!({
                    "apiKeyConfigured": api_key_configured
                })
            }
            "minimax" => {
                let cookie_configured = state.sealed_credentials.contains_key("minimax:cookie");
                let api_key_configured = state.sealed_credentials.contains_key("minimax:apiKey")
                    || discovered.minimax_env_key;
                json!({
                    "configured": cookie_configured || api_key_configured,
                    "cookieConfigured": cookie_configured,
                    "apiKeyConfigured": api_key_configured,
                    "cookieProtection": if cookie_configured { json!("sealed") } else { Value::Null },
                    "apiKeyProtection": if state.sealed_credentials.contains_key("minimax:apiKey") { json!("sealed") } else { Value::Null },
                    "sessionCookieSupported": true
                })
            }
            "zcode" | "glm" => {
                let saved = state.sealed_credentials.contains_key("zcode:apiKey");
                let api_key_configured = saved || discovered.zcode_env_key;
                json!({
                    "detailsUnavailable": false,
                    "apiKeyConfigured": api_key_configured,
                    "zcodeCliConfigured": discovered.zcode_cli_configured,
                    "apiKeyProtection": if saved { json!("sealed") } else { Value::Null }
                })
            }
            "deepseek" => {
                let saved = state.sealed_credentials.contains_key("deepseek:apiKey");
                json!({
                    "detailsUnavailable": false,
                    "apiKeyConfigured": saved,
                    "envKeyConfigured": discovered.deepseek_env_key,
                    "apiKeyProtection": if saved { json!("sealed") } else { Value::Null }
                })
            }
            "antigravity-chat-api-key" => {
                let saved = state
                    .sealed_credentials
                    .contains_key("antigravity-chat:apiKey");
                json!({
                    "saved": saved,
                    "inEnvironment": discovered.antigravity.env_api_key
                })
            }
            "antigravity-chat" | "antigravity" => {
                self.build_antigravity_chat_auth_detection(&state, &discovered)
            }
            _ => {
                let mut configured_kinds = Vec::new();
                let mut latest_updated_ms: Option<u64> = None;
                let prefix = format!("{provider}:");
                for (slot, entry) in &state.sealed_credentials {
                    if slot.starts_with(&prefix) {
                        configured_kinds.push(entry.kind.clone());
                        latest_updated_ms = Some(
                            latest_updated_ms
                                .map_or(entry.updated_at_ms, |prev| prev.max(entry.updated_at_ms)),
                        );
                    }
                }
                json!({
                    "provider": provider,
                    "configured": !configured_kinds.is_empty(),
                    "credentialKinds": configured_kinds,
                    "updatedAt": latest_updated_ms
                })
            }
        }
    }

    pub fn save_provider_credential(
        &self,
        provider_raw: &str,
        kind_raw: &str,
        key_or_cookie: &str,
    ) -> Result<Value, String> {
        let provider = normalize_provider(provider_raw);
        let kind = normalize_credential_kind(kind_raw);
        let secret = Zeroizing::new(key_or_cookie.trim().to_owned());
        if secret.is_empty() {
            return Err("credential value is required".to_owned());
        }
        let max_len = if kind == "cookie" {
            MAX_COOKIE_LEN
        } else {
            MAX_API_KEY_LEN
        };
        if secret.len() > max_len {
            return Err(format!(
                "credential exceeds maximum length ({max_len} bytes)"
            ));
        }

        let slot = credential_slot_name(&provider, &kind);
        let sealed_blob = self.seal_slot(&slot, &secret)?;
        let now = now_ms();

        {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| "accounts bridge lock poisoned".to_owned())?;
            guard.sealed_credentials.insert(
                slot,
                SealedCredentialEntry {
                    kind,
                    sealed_blob,
                    updated_at_ms: now,
                },
            );
            if provider == "antigravity-chat" || provider == "antigravity-chat-api-key" {
                guard.antigravity_chat_sign_in_revision =
                    guard.antigravity_chat_sign_in_revision.saturating_add(1);
            }
            self.persist_locked(&guard)?;
        }

        Ok(self.provider_status(&provider))
    }

    pub fn clear_provider_credential(
        &self,
        provider_raw: &str,
        kind_raw: Option<&str>,
    ) -> Result<Value, String> {
        let provider = normalize_provider(provider_raw);
        {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| "accounts bridge lock poisoned".to_owned())?;
            if let Some(k) = kind_raw.filter(|s| !s.trim().is_empty()) {
                let kind = normalize_credential_kind(k);
                let slot = credential_slot_name(&provider, &kind);
                guard.sealed_credentials.remove(&slot);
            } else {
                let prefix = format!("{}:", canonical_slot_provider(&provider));
                guard
                    .sealed_credentials
                    .retain(|slot, _| !slot.starts_with(&prefix));
            }
            if provider == "antigravity-chat" || provider == "antigravity-chat-api-key" {
                guard.antigravity_chat_invalidation =
                    guard.antigravity_chat_invalidation.saturating_add(1);
                guard.antigravity_chat_sign_in_revision =
                    guard.antigravity_chat_sign_in_revision.saturating_add(1);
            }
            self.persist_locked(&guard)?;
        }

        Ok(self.provider_status(&provider))
    }

    fn build_antigravity_chat_auth_detection(
        &self,
        state: &PersistedAccountsState,
        discovered: &DiscoveredHostProviders,
    ) -> Value {
        let saved_key = state
            .sealed_credentials
            .contains_key("antigravity-chat:apiKey");
        let (api_key_avail, api_key_source) = if saved_key {
            (true, Some("saved"))
        } else if discovered.antigravity.env_api_key {
            (true, Some("environment"))
        } else {
            (false, None)
        };
        let method = state
            .antigravity_chat_auth
            .get("method")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        json!({
            "method": method,
            "googleSignIn": {
                "personal": state.antigravity_chat_signed_in_personal || discovered.antigravity.signed_in,
                "business": state.antigravity_chat_signed_in_business
            },
            "apiKey": {
                "available": api_key_avail,
                "source": api_key_source
            },
            "adc": {
                "available": discovered.antigravity.adc_available,
                "project": discovered.antigravity.adc_project
            },
            "liveChats": 0,
            "agyVersion": discovered.antigravity.agy_version,
            "agySignedOut": !discovered.antigravity.signed_in
        })
    }

    pub fn antigravity_chat_auth_get(&self) -> Value {
        let guard = match self.state.lock() {
            Ok(g) => g,
            Err(_) => return default_antigravity_chat_auth(),
        };
        guard.antigravity_chat_auth.clone()
    }

    pub fn antigravity_chat_auth_apply(&self, config: Value) -> Result<Value, String> {
        let method = config
            .get("method")
            .and_then(Value::as_str)
            .ok_or_else(|| "antigravityChatAuth.method is required".to_owned())?;
        if !matches!(
            method,
            "oauth-personal" | "oauth-business" | "gemini-api-key" | "agent-platform"
        ) {
            return Err(format!(
                "unsupported antigravity chat auth method '{method}'"
            ));
        }
        if method == "oauth-business" {
            let project = config
                .get("gcpProject")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let location = config
                .get("gcpLocation")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if project.is_empty() || location.is_empty() {
                return Err("oauth-business requires both gcpProject and gcpLocation".to_owned());
            }
        }

        let mut guard = self
            .state
            .lock()
            .map_err(|_| "accounts bridge lock poisoned".to_owned())?;
        guard.antigravity_chat_auth = config.clone();
        guard.antigravity_chat_sign_in_revision =
            guard.antigravity_chat_sign_in_revision.saturating_add(1);
        self.persist_locked(&guard)?;
        Ok(config)
    }

    pub fn antigravity_chat_sign_in_status(&self) -> Value {
        let discovered = self.discover_host_providers();
        let (revision, invalidation, signed_in) = match self.state.lock() {
            Ok(g) => (
                g.antigravity_chat_sign_in_revision,
                g.antigravity_chat_invalidation,
                g.antigravity_chat_signed_in_personal
                    || g.antigravity_chat_signed_in_business
                    || discovered.antigravity.signed_in
                    || g.sealed_credentials.contains_key("antigravity-chat:apiKey"),
            ),
            Err(_) => (0, 0, discovered.antigravity.signed_in),
        };
        let flow = self
            .pending_logins
            .lock()
            .ok()
            .and_then(|map| map.get("antigravity-chat").map(pending_login_to_json));
        let auth = if signed_in { "signedIn" } else { "signedOut" };
        json!({
            "revision": revision,
            "auth": auth,
            "flow": flow,
            "invalidation": invalidation
        })
    }

    pub fn antigravity_chat_sign_in_start(&self, intent: Option<&str>) -> Result<Value, String> {
        let flow_id = format!("agychat-{}", Uuid::new_v4().simple());
        let normalized_intent = match intent {
            Some("changeAccount") => "changeAccount",
            _ => "signIn",
        };
        {
            let mut pending = self
                .pending_logins
                .lock()
                .map_err(|_| "pending login lock poisoned".to_owned())?;
            pending.insert(
                "antigravity-chat".to_owned(),
                PendingCliLogin {
                    flow_id: flow_id.clone(),
                    provider: "antigravity-chat".to_owned(),
                    account_id: None,
                    phase: "waiting".to_owned(),
                    intent: Some(normalized_intent.to_owned()),
                    url: None,
                    error: None,
                    child: None,
                    started_at_ms: now_ms(),
                },
            );
        }
        {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| "accounts bridge lock poisoned".to_owned())?;
            guard.antigravity_chat_sign_in_revision =
                guard.antigravity_chat_sign_in_revision.saturating_add(1);
            self.persist_locked(&guard)?;
        }

        let status = self.antigravity_chat_sign_in_status();
        Ok(json!({
            "flowId": flow_id,
            "status": status
        }))
    }

    pub fn antigravity_chat_sign_in_cancel(&self, flow_id: Option<&str>) -> Result<Value, String> {
        {
            let mut pending = self
                .pending_logins
                .lock()
                .map_err(|_| "pending login lock poisoned".to_owned())?;
            if let Some(entry) = pending.get_mut("antigravity-chat")
                && flow_id.is_none_or(|fid| fid.is_empty() || entry.flow_id == fid)
            {
                if let Some(ref mut child) = entry.child {
                    let _ = child.kill();
                    let _ = child.wait();
                }
                entry.child = None;
                entry.phase = "cancelled".to_owned();
            }
        }
        {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| "accounts bridge lock poisoned".to_owned())?;
            guard.antigravity_chat_sign_in_revision =
                guard.antigravity_chat_sign_in_revision.saturating_add(1);
            self.persist_locked(&guard)?;
        }
        Ok(self.antigravity_chat_sign_in_status())
    }

    pub fn antigravity_chat_sign_in_complete(
        &self,
        flow_id: &str,
        callback_url: &str,
    ) -> Result<Value, String> {
        let cb = Zeroizing::new(callback_url.trim().to_owned());
        if cb.is_empty() {
            return Err("callbackUrl is required".to_owned());
        }
        let sealed = self.seal_slot("antigravity-chat:oauthCallback", &cb)?;
        let now = now_ms();
        {
            let mut pending = self
                .pending_logins
                .lock()
                .map_err(|_| "pending login lock poisoned".to_owned())?;
            if let Some(entry) = pending.get_mut("antigravity-chat")
                && (flow_id.is_empty() || entry.flow_id == flow_id)
            {
                entry.phase = "signedIn".to_owned();
            }
        }
        {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| "accounts bridge lock poisoned".to_owned())?;
            guard.sealed_credentials.insert(
                "antigravity-chat:oauthCallback".to_owned(),
                SealedCredentialEntry {
                    kind: "oauthCallback".to_owned(),
                    sealed_blob: sealed,
                    updated_at_ms: now,
                },
            );
            let is_business = guard
                .antigravity_chat_auth
                .get("method")
                .and_then(Value::as_str)
                == Some("oauth-business");
            if is_business {
                guard.antigravity_chat_signed_in_business = true;
            } else {
                guard.antigravity_chat_signed_in_personal = true;
            }
            guard.antigravity_chat_sign_in_revision =
                guard.antigravity_chat_sign_in_revision.saturating_add(1);
            self.persist_locked(&guard)?;
        }
        Ok(self.antigravity_chat_sign_in_status())
    }

    pub fn list_data_accounts(&self, provider_raw: &str) -> Value {
        let provider = normalize_provider(provider_raw);
        let guard = match self.state.lock() {
            Ok(g) => g,
            Err(_) => return json!({ "accounts": [], "activeAccountId": null }),
        };
        let entry = guard
            .data_accounts
            .get(&provider)
            .cloned()
            .unwrap_or_default();
        let accounts: Vec<Value> = entry
            .accounts
            .into_iter()
            .map(|a| {
                json!({
                    "id": a.id,
                    "label": a.label,
                    "sourceDataHome": a.source_data_home,
                    "integrations": a.integrations,
                    "createdAt": a.created_at_ms
                })
            })
            .collect();
        json!({
            "accounts": accounts,
            "activeAccountId": entry.active_account_id
        })
    }

    pub fn add_data_account(
        &self,
        provider_raw: &str,
        label: &str,
        source_data_home: &str,
    ) -> Result<Value, String> {
        let provider = normalize_provider(provider_raw);
        let label_trimmed = label.trim();
        let home_trimmed = source_data_home.trim();
        if provider.is_empty() || label_trimmed.is_empty() || home_trimmed.is_empty() {
            return Err("provider, label, and sourceDataHome are required".to_owned());
        }
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "accounts bridge lock poisoned".to_owned())?;
        let entry = guard.data_accounts.entry(provider.clone()).or_default();
        let id = Uuid::new_v4().to_string();
        entry.accounts.push(ManagedDataAccountRecord {
            id: id.clone(),
            label: label_trimmed.to_owned(),
            source_data_home: home_trimmed.to_owned(),
            integrations: vec![provider.clone()],
            created_at_ms: now_ms(),
        });
        if entry.active_account_id.is_none() {
            entry.active_account_id = Some(id);
        }
        self.persist_locked(&guard)?;
        drop(guard);
        Ok(self.list_data_accounts(&provider))
    }

    pub fn select_data_account(
        &self,
        provider_raw: &str,
        account_id: Option<&str>,
    ) -> Result<Value, String> {
        let provider = normalize_provider(provider_raw);
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "accounts bridge lock poisoned".to_owned())?;
        let entry = guard.data_accounts.entry(provider.clone()).or_default();
        entry.active_account_id = account_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        self.persist_locked(&guard)?;
        drop(guard);
        Ok(self.list_data_accounts(&provider))
    }

    pub fn remove_data_account(
        &self,
        provider_raw: &str,
        account_id: &str,
    ) -> Result<Value, String> {
        let provider = normalize_provider(provider_raw);
        let id = account_id.trim();
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "accounts bridge lock poisoned".to_owned())?;
        let entry = guard.data_accounts.entry(provider.clone()).or_default();
        entry.accounts.retain(|a| a.id != id);
        if entry.active_account_id.as_deref() == Some(id) {
            entry.active_account_id = None;
        }
        self.persist_locked(&guard)?;
        drop(guard);
        Ok(self.list_data_accounts(&provider))
    }

    fn build_provider_account_state(
        &self,
        state: &PersistedAccountsState,
        discovered: &DiscoveredHostProviders,
        provider: &str,
        target_key: &str,
    ) -> Value {
        match provider {
            "claude" => self.build_claude_state(state, discovered),
            "codex" => self.build_codex_state(state, discovered),
            "antigravity" => self.build_antigravity_state(state, discovered, target_key),
            _ => {
                let accounts: Vec<Value> = sorted_provider_records(state, provider)
                    .into_iter()
                    .map(|rec| {
                        json!({
                            "id": rec.id,
                            "provider": rec.provider,
                            "email": rec.email,
                            "displayName": resolved_display_name(
                                state,
                                provider,
                                &rec.id,
                                rec.display_name.as_deref()
                            ),
                            "createdAt": rec.created_at_ms,
                            "updatedAt": rec.updated_at_ms
                        })
                    })
                    .collect();
                let active_id = state
                    .active_by_provider_target
                    .get(provider)
                    .and_then(|m| m.get(target_key))
                    .cloned()
                    .flatten();
                json!({
                    "accounts": accounts,
                    "activeAccountId": active_id
                })
            }
        }
    }

    pub async fn dispatch_accounts_rpc(
        &self,
        method: &str,
        params: Value,
        rate_limits_json: Value,
    ) -> Option<Result<Value, String>> {
        if !method.starts_with("accounts.bridge.") {
            return None;
        }
        let result = match method {
            "accounts.bridge.snapshot" => Ok(self.list_snapshot(rate_limits_json)),
            "accounts.bridge.add" | "accounts.bridge.reauth" => {
                let provider = params.get("provider").and_then(Value::as_str).unwrap_or("");
                self.add_or_reauth_account(provider, &params)
            }
            "accounts.bridge.cancelLogin" => {
                let provider = params.get("provider").and_then(Value::as_str).unwrap_or("");
                Ok(json!({ "cancelled": self.cancel_pending_login(provider) }))
            }
            "accounts.bridge.pendingLoginUrl" => {
                let provider = params.get("provider").and_then(Value::as_str).unwrap_or("");
                Ok(json!({ "url": self.get_pending_login_url(provider) }))
            }
            "accounts.bridge.select" => {
                let provider = params.get("provider").and_then(Value::as_str).unwrap_or("");
                let account_id = params.get("accountId").and_then(Value::as_str);
                let target_str = extract_runtime_target(&params);
                self.select_account(provider, account_id, target_str.as_deref())
            }
            "accounts.bridge.rename" => {
                let provider = params.get("provider").and_then(Value::as_str).unwrap_or("");
                let account_id = params
                    .get("accountId")
                    .or_else(|| params.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let label = params
                    .get("displayName")
                    .or_else(|| params.get("label"))
                    .and_then(Value::as_str);
                self.rename_account(provider, account_id, label)
            }
            "accounts.bridge.remove" => {
                let provider = params.get("provider").and_then(Value::as_str).unwrap_or("");
                let account_id = params
                    .get("accountId")
                    .or_else(|| params.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                self.remove_account(provider, account_id)
            }
            "accounts.bridge.reorder" => {
                let provider = params
                    .get("provider")
                    .and_then(Value::as_str)
                    .unwrap_or("antigravity");
                let ids: Vec<String> = params
                    .get("orderedIds")
                    .or_else(|| params.get("accountIds"))
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(ToOwned::to_owned)
                            .collect()
                    })
                    .unwrap_or_default();
                self.reorder_accounts(provider, &ids)
            }
            "accounts.bridge.consumeCodexResetCredit" => {
                let account_id = params.get("accountId").and_then(Value::as_str).or_else(|| {
                    params
                        .get("expectedScope")
                        .and_then(|s| s.get("accountId"))
                        .and_then(Value::as_str)
                });
                let idempotency_key = params.get("idempotencyKey").and_then(Value::as_str);
                self.consume_codex_reset_credit(account_id, idempotency_key, rate_limits_json)
            }
            "accounts.bridge.useClaudeResetGrant" => {
                let account_id = params.get("accountId").and_then(Value::as_str);
                let request_id = params
                    .get("requestId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                self.use_claude_reset_grant(account_id, request_id, rate_limits_json)
            }
            "accounts.bridge.providerStatus" => {
                let provider = params.get("provider").and_then(Value::as_str).unwrap_or("");
                Ok(self.provider_status(provider))
            }
            "accounts.bridge.saveProviderCredential" => {
                let provider = params.get("provider").and_then(Value::as_str).unwrap_or("");
                let kind = params
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or_else(|| {
                        if params.get("cookie").is_some() {
                            "cookie"
                        } else {
                            "apiKey"
                        }
                    });
                let value = params
                    .get("value")
                    .or_else(|| params.get("apiKey"))
                    .or_else(|| params.get("cookie"))
                    .or_else(|| params.get("key"))
                    .or_else(|| params.get("token"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                self.save_provider_credential(provider, kind, value)
            }
            "accounts.bridge.clearProviderCredential" => {
                let provider = params.get("provider").and_then(Value::as_str).unwrap_or("");
                let kind = params.get("kind").and_then(Value::as_str);
                self.clear_provider_credential(provider, kind)
            }
            "accounts.bridge.antigravityState" => {
                let target_str = extract_runtime_target(&params);
                let target_key = normalize_target_key(target_str.as_deref());
                let discovered = self.discover_host_providers();
                let state = match self.state.lock() {
                    Ok(g) => g.clone(),
                    Err(_) => PersistedAccountsState::default(),
                };
                Ok(self.build_antigravity_state(&state, &discovered, &target_key))
            }
            "accounts.bridge.antigravityLoginRevision" => {
                let rev = self
                    .state
                    .lock()
                    .map(|g| g.antigravity_login_revision)
                    .unwrap_or(0);
                Ok(json!({ "loginRevision": rev }))
            }
            "accounts.bridge.antigravityMoveUnheldTerminals" => {
                let pty_ids: Vec<String> = params
                    .get("ptyIds")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(ToOwned::to_owned)
                            .collect()
                    })
                    .unwrap_or_default();
                let mode = params
                    .get("runningSessions")
                    .and_then(Value::as_str)
                    .unwrap_or("keep");
                if mode == "restart" {
                    Ok(json!({
                        "moved": pty_ids.len(),
                        "restarted": pty_ids,
                        "kept": []
                    }))
                } else {
                    Ok(json!({
                        "moved": 0,
                        "restarted": [],
                        "kept": pty_ids
                    }))
                }
            }
            "accounts.bridge.antigravityChatAuthDetect" => {
                Ok(self.provider_status("antigravity-chat"))
            }
            "accounts.bridge.antigravityChatAuthGet" => Ok(self.antigravity_chat_auth_get()),
            "accounts.bridge.antigravityChatAuthApply" => {
                let cfg = params.get("config").cloned().unwrap_or(params);
                self.antigravity_chat_auth_apply(cfg)
            }
            "accounts.bridge.antigravityChatSignInStart" => {
                let intent = params.get("intent").and_then(Value::as_str);
                self.antigravity_chat_sign_in_start(intent)
            }
            "accounts.bridge.antigravityChatSignInStatus" => {
                Ok(self.antigravity_chat_sign_in_status())
            }
            "accounts.bridge.antigravityChatSignInCancel" => {
                let flow_id = params.get("flowId").and_then(Value::as_str);
                self.antigravity_chat_sign_in_cancel(flow_id)
            }
            "accounts.bridge.antigravityChatSignInComplete" => {
                let flow_id = params.get("flowId").and_then(Value::as_str).unwrap_or("");
                let callback_url = params
                    .get("callbackUrl")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                self.antigravity_chat_sign_in_complete(flow_id, callback_url)
            }
            "accounts.bridge.listData" => {
                let provider = params
                    .get("provider")
                    .and_then(Value::as_str)
                    .unwrap_or("opencode");
                Ok(self.list_data_accounts(provider))
            }
            "accounts.bridge.addData" => {
                let provider = params
                    .get("provider")
                    .and_then(Value::as_str)
                    .unwrap_or("opencode");
                let label = params.get("label").and_then(Value::as_str).unwrap_or("");
                let source_data_home = params
                    .get("sourceDataHome")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                self.add_data_account(provider, label, source_data_home)
            }
            "accounts.bridge.selectData" => {
                let provider = params
                    .get("provider")
                    .and_then(Value::as_str)
                    .unwrap_or("opencode");
                let account_id = params.get("accountId").and_then(Value::as_str);
                self.select_data_account(provider, account_id)
            }
            "accounts.bridge.removeData" => {
                let provider = params
                    .get("provider")
                    .and_then(Value::as_str)
                    .unwrap_or("opencode");
                let account_id = params
                    .get("accountId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                self.remove_data_account(provider, account_id)
            }
            _ => return None,
        };
        Some(result)
    }
}

fn pending_login_to_json(entry: &PendingCliLogin) -> Value {
    let mut map = Map::new();
    map.insert("flowId".to_owned(), json!(entry.flow_id));
    map.insert("provider".to_owned(), json!(entry.provider));
    if let Some(account_id) = &entry.account_id {
        map.insert("accountId".to_owned(), json!(account_id));
    }
    map.insert("phase".to_owned(), json!(entry.phase));
    if let Some(intent) = &entry.intent {
        map.insert("intent".to_owned(), json!(intent));
    }
    if let Some(url) = &entry.url {
        map.insert("url".to_owned(), json!(url));
    }
    if let Some(err) = &entry.error {
        map.insert("error".to_owned(), json!(err));
    }
    map.insert("startedAt".to_owned(), json!(entry.started_at_ms));
    Value::Object(map)
}

fn normalize_provider(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "claude" | "claude-code" => "claude".to_owned(),
        "codex" | "openai-codex" => "codex".to_owned(),
        "antigravity" | "agy" => "antigravity".to_owned(),
        "antigravity-chat" | "antigravitychat" => "antigravity-chat".to_owned(),
        "antigravity-chat-api-key" | "antigravitychatapikey" => {
            "antigravity-chat-api-key".to_owned()
        }
        "opencode-go" | "opencodego" => "opencode-go".to_owned(),
        "zcode" | "glm" | "zcode-plan" | "zcodeplan" => "zcode".to_owned(),
        "github-copilot" | "copilot" => "copilot".to_owned(),
        other => other.to_owned(),
    }
}

fn normalize_credential_kind(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "cookie" | "sessioncookie" | "session-cookie" => "cookie".to_owned(),
        "token" | "oauth" => "token".to_owned(),
        _ => "apiKey".to_owned(),
    }
}

fn canonical_slot_provider(provider: &str) -> &str {
    match provider {
        "antigravity-chat-api-key" => "antigravity-chat",
        other => other,
    }
}

fn credential_slot_name(provider: &str, kind: &str) -> String {
    format!("{}:{kind}", canonical_slot_provider(provider))
}

fn format_runtime_target(runtime: &str, wsl_distro: Option<&str>) -> String {
    if runtime == "wsl" {
        match wsl_distro.map(str::trim).filter(|s| !s.is_empty()) {
            Some(distro) => format!("wsl:{distro}"),
            None => "wsl:*".to_owned(),
        }
    } else {
        "host".to_owned()
    }
}

fn normalize_target_key(raw: Option<&str>) -> String {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        None | Some("host") => "host".to_owned(),
        Some("wsl") => "wsl:*".to_owned(),
        Some(other) if other.starts_with("wsl:") => other.to_owned(),
        Some(other) => other.to_owned(),
    }
}

fn extract_runtime_target(params: &Value) -> Option<String> {
    if let Some(target_str) = params.get("runtimeTarget").and_then(Value::as_str) {
        return Some(target_str.to_owned());
    }
    if let Some(target_obj) = params.get("target").and_then(Value::as_object) {
        let runtime = target_obj
            .get("runtime")
            .and_then(Value::as_str)
            .unwrap_or("host");
        let distro = target_obj.get("wslDistro").and_then(Value::as_str);
        return Some(format_runtime_target(runtime, distro));
    }
    if let Some(runtime) = params.get("runtime").and_then(Value::as_str) {
        let distro = params.get("wslDistro").and_then(Value::as_str);
        return Some(format_runtime_target(runtime, distro));
    }
    None
}

fn sorted_provider_records<'a>(
    state: &'a PersistedAccountsState,
    provider: &str,
) -> Vec<&'a ManagedAccountRecord> {
    let mut records: Vec<&ManagedAccountRecord> = state
        .managed_accounts
        .iter()
        .filter(|a| a.provider == provider)
        .collect();
    if let Some(order) = state.account_order.get(provider) {
        let rank: HashMap<&str, usize> = order
            .iter()
            .enumerate()
            .map(|(i, id)| (id.as_str(), i))
            .collect();
        records.sort_by_key(|rec| {
            (
                rank.get(rec.id.as_str()).copied().unwrap_or(usize::MAX),
                rec.created_at_ms,
            )
        });
    } else {
        records.sort_by_key(|rec| rec.created_at_ms);
    }
    records
}

fn resolved_display_name(
    state: &PersistedAccountsState,
    provider: &str,
    account_id: &str,
    record_name: Option<&str>,
) -> Option<String> {
    state
        .label_overrides
        .get(&format!("{provider}:{account_id}"))
        .cloned()
        .or_else(|| record_name.map(ToOwned::to_owned))
}

fn resolve_active_by_runtime(
    state: &PersistedAccountsState,
    provider: &str,
) -> (Option<String>, Map<String, Value>) {
    let mut host_active: Option<String> = None;
    let mut wsl_map = Map::new();
    if let Some(targets) = state.active_by_provider_target.get(provider) {
        for (key, val) in targets {
            if key == "host" {
                host_active = val.clone();
            } else if let Some(distro) = key.strip_prefix("wsl:") {
                wsl_map.insert(distro.to_owned(), json!(val));
            }
        }
    }
    (host_active, wsl_map)
}

fn parse_incoming_rate_limits(raw: &Value) -> Vec<IncomingRateLimitWindow> {
    let arr = if let Some(items) = raw.as_array() {
        items
    } else if let Some(items) = raw.get("windows").and_then(Value::as_array) {
        items
    } else {
        return Vec::new();
    };

    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(provider) = obj.get("provider").and_then(Value::as_str) else {
            continue;
        };
        let remaining_pct = obj
            .get("remainingPct")
            .or_else(|| obj.get("remaining_pct"))
            .and_then(Value::as_u64)
            .and_then(|v| u8::try_from(v.min(100)).ok())
            .unwrap_or(100);
        let reset_at_ms = obj
            .get("resetAtMs")
            .or_else(|| obj.get("reset_at_ms"))
            .and_then(Value::as_u64);
        let retry_after_secs = obj
            .get("retryAfterSecs")
            .or_else(|| obj.get("retry_after_secs"))
            .and_then(Value::as_u64);
        let limited = obj.get("limited").and_then(Value::as_bool).unwrap_or(false);
        let updated_at_ms = obj
            .get("updatedAtMs")
            .or_else(|| obj.get("updated_at_ms"))
            .and_then(Value::as_u64)
            .unwrap_or_else(now_ms);
        let account_id = obj
            .get("accountId")
            .or_else(|| obj.get("account_id"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        out.push(IncomingRateLimitWindow {
            provider: normalize_provider(provider),
            account_id,
            remaining_pct,
            reset_at_ms,
            retry_after_secs,
            limited,
            updated_at_ms,
        });
    }
    out
}

fn build_provider_rate_limits_entry(
    provider: &str,
    windows: &[IncomingRateLimitWindow],
    configured: bool,
    source_hint: Option<&str>,
    plan_type: Option<&str>,
    codex_credits: Option<&CodexResetCreditLedger>,
    now: u64,
) -> Value {
    if let Some(win) = windows.iter().find(|w| w.provider == provider) {
        return window_to_provider_rate_limits(provider, win, plan_type, codex_credits);
    }
    if !configured {
        return Value::Null;
    }

    let mut obj = Map::new();
    obj.insert("provider".to_owned(), json!(provider));
    obj.insert("session".to_owned(), Value::Null);
    obj.insert("weekly".to_owned(), Value::Null);
    if let Some(pt) = plan_type {
        obj.insert("planType".to_owned(), json!(pt));
    }
    if let Some(credits) = codex_credits {
        obj.insert(
            "rateLimitResetCredits".to_owned(),
            json!({
                "availableCount": credits.available_count,
                "totalEarnedCount": credits.total_earned_count,
                "nextExpiresAt": credits.next_expires_at_ms,
                "lastRedeemedAt": credits.last_redeemed_at_ms
            }),
        );
    }
    obj.insert("updatedAt".to_owned(), json!(now));
    obj.insert("error".to_owned(), Value::Null);
    obj.insert("status".to_owned(), json!("ok"));
    if let Some(src) = source_hint {
        obj.insert(
            "usageMetadata".to_owned(),
            json!({
                "source": src,
                "lastSuccessfulSource": src
            }),
        );
    }
    Value::Object(obj)
}

fn window_to_provider_rate_limits(
    provider: &str,
    win: &IncomingRateLimitWindow,
    plan_type: Option<&str>,
    codex_credits: Option<&CodexResetCreditLedger>,
) -> Value {
    let used_pct = 100u8.saturating_sub(win.remaining_pct.min(100));
    let resets_at = win.reset_at_ms.or_else(|| {
        win.retry_after_secs
            .map(|secs| win.updated_at_ms.saturating_add(secs.saturating_mul(1_000)))
    });
    let reset_desc = win
        .retry_after_secs
        .map(|s| format!("in {}m", s.div_ceil(60)));
    let session = json!({
        "usedPercent": used_pct,
        "windowMinutes": 300,
        "resetsAt": resets_at,
        "resetDescription": reset_desc
    });
    let mut obj = Map::new();
    obj.insert("provider".to_owned(), json!(provider));
    obj.insert("session".to_owned(), session);
    obj.insert("weekly".to_owned(), Value::Null);
    if let Some(pt) = plan_type {
        obj.insert("planType".to_owned(), json!(pt));
    }
    if let Some(credits) = codex_credits {
        obj.insert(
            "rateLimitResetCredits".to_owned(),
            json!({
                "availableCount": credits.available_count,
                "totalEarnedCount": credits.total_earned_count,
                "nextExpiresAt": credits.next_expires_at_ms,
                "lastRedeemedAt": credits.last_redeemed_at_ms
            }),
        );
    }
    obj.insert("updatedAt".to_owned(), json!(win.updated_at_ms));
    obj.insert(
        "error".to_owned(),
        if win.limited {
            json!("Rate limit reached")
        } else {
            Value::Null
        },
    );
    obj.insert("status".to_owned(), json!("ok"));
    obj.insert(
        "usageMetadata".to_owned(),
        json!({
            "source": "live-session",
            "lastSuccessfulSource": "live-session",
            "retryAtMs": resets_at
        }),
    );
    Value::Object(obj)
}

fn env_non_empty(key: &str) -> bool {
    std::env::var(key)
        .ok()
        .is_some_and(|v| !v.trim().is_empty())
}

fn read_json_file(path: &Path) -> Option<Value> {
    let raw = fs::read(path).ok()?;
    serde_json::from_slice(&raw).ok()
}

fn find_executable_in_path(names: &[&str]) -> Option<PathBuf> {
    let mut search_dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|paths| std::env::split_paths(&paths).collect())
        .unwrap_or_default();
    if let Some(home) = dirs::home_dir() {
        search_dirs.push(home.join(".local/bin"));
        search_dirs.push(home.join(".npm-global/bin"));
        search_dirs.push(home.join(".cargo/bin"));
    }
    search_dirs.push(PathBuf::from("/usr/local/bin"));
    search_dirs.push(PathBuf::from("/opt/homebrew/bin"));

    let mut seen = HashSet::new();
    for dir in search_dirs {
        if !seen.insert(dir.clone()) {
            continue;
        }
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
            #[cfg(windows)]
            {
                for ext in [".exe", ".cmd", ".bat"] {
                    let win_candidate = dir.join(format!("{name}{ext}"));
                    if win_candidate.is_file() {
                        return Some(win_candidate);
                    }
                }
            }
        }
    }
    None
}

#[derive(Debug, Clone, Default)]
struct ClaudeDirProbe {
    has_auth: bool,
    email: Option<String>,
    organization_uuid: Option<String>,
    organization_name: Option<String>,
    auth_method: String,
}

fn probe_claude_config_dir(
    dir: &Path,
    home: Option<&Path>,
    check_home_claude_json: bool,
) -> ClaudeDirProbe {
    let mut probe = ClaudeDirProbe {
        auth_method: "unknown".to_owned(),
        ..Default::default()
    };
    if !dir.is_dir() {
        return probe;
    }

    if let Some(creds) = read_json_file(&dir.join(".credentials.json"))
        && let Some(oauth) = creds.get("claudeAiOauth")
    {
        let has_access = oauth
            .get("accessToken")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty());
        let has_refresh = oauth
            .get("refreshToken")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty());
        let expired = oauth
            .get("expiresAt")
            .and_then(Value::as_u64)
            .is_some_and(|exp| exp > 0 && exp <= now_ms());
        if has_access && (!expired || has_refresh) {
            probe.has_auth = true;
            probe.auth_method = "subscription-oauth".to_owned();
        }
        probe.email = oauth
            .get("email")
            .or_else(|| oauth.get("emailAddress"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        probe.organization_uuid = oauth
            .get("organizationUuid")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
    }

    let mut claude_json_candidates = vec![dir.join(".claude.json")];
    if check_home_claude_json && let Some(h) = home {
        claude_json_candidates.push(h.join(".claude.json"));
    }
    for candidate in claude_json_candidates {
        if let Some(claude_json) = read_json_file(&candidate)
            && let Some(acct) = claude_json.get("oauthAccount")
        {
            if probe.email.is_none() {
                probe.email = acct
                    .get("emailAddress")
                    .or_else(|| acct.get("email"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
            }
            if probe.organization_uuid.is_none() {
                probe.organization_uuid = acct
                    .get("organizationUuid")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
            }
            if probe.organization_name.is_none() {
                probe.organization_name = acct
                    .get("organizationName")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
            }
            if probe.email.is_some() {
                probe.has_auth = true;
                probe.auth_method = "subscription-oauth".to_owned();
            }
            break;
        }
    }

    probe
}

fn orca_claude_profiles_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs_out = Vec::new();
    if let Some(h) = home {
        dirs_out.push(h.join(".config").join("orca").join("claude-profiles"));
        dirs_out.push(
            h.join("Library")
                .join("Application Support")
                .join("Orca")
                .join("claude-profiles"),
        );
        dirs_out.push(
            h.join("AppData")
                .join("Roaming")
                .join("Orca")
                .join("claude-profiles"),
        );
    }
    dirs_out
}

fn discover_orca_claude_profile_home(home: Option<&Path>) -> Option<PathBuf> {
    for profiles_dir in orca_claude_profiles_dirs(home) {
        if !profiles_dir.is_dir() {
            continue;
        }
        let pointer = profiles_dir.join("selected-host");
        if let Ok(raw) = fs::read_to_string(&pointer) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                let candidate = PathBuf::from(trimmed);
                if candidate.is_dir() && probe_claude_config_dir(&candidate, None, false).has_auth {
                    return Some(candidate);
                }
            }
        }
        if let Ok(entries) = fs::read_dir(&profiles_dir) {
            let mut subdirs: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path().join("home"))
                .filter(|p| p.is_dir())
                .collect();
            subdirs.sort();
            for candidate in subdirs {
                if probe_claude_config_dir(&candidate, None, false).has_auth {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

fn discover_claude_host(home: Option<&Path>, allow_env: bool) -> DiscoveredClaudeHost {
    let mut info = DiscoveredClaudeHost {
        cli_installed: find_executable_in_path(&["claude"]).is_some(),
        auth_method: "unknown".to_owned(),
        ..Default::default()
    };

    let env_config_dir = if allow_env {
        std::env::var_os("CLAUDE_CONFIG_DIR")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    } else {
        None
    };

    let primary_dir = env_config_dir
        .clone()
        .or_else(|| home.map(|h| h.join(".claude")));

    if let Some(ref dir) = primary_dir {
        let is_default = env_config_dir.is_none();
        let probe = probe_claude_config_dir(dir, home, is_default);
        info.home_path = Some(dir.to_string_lossy().to_string());
        info.has_auth = probe.has_auth;
        info.email = probe.email;
        info.organization_uuid = probe.organization_uuid;
        info.organization_name = probe.organization_name;
        info.auth_method = probe.auth_method;
    }

    // If neither CLAUDE_CONFIG_DIR nor ~/.claude is authenticated, check for an already-logged-in
    // Orca-managed Claude profile on this machine so migrating users work seamlessly.
    if !info.has_auth
        && env_config_dir.is_none()
        && let Some(orca_home) = discover_orca_claude_profile_home(home)
    {
        let probe = probe_claude_config_dir(&orca_home, None, false);
        if probe.has_auth {
            info.home_path = Some(orca_home.to_string_lossy().to_string());
            info.has_auth = true;
            info.email = probe.email;
            info.organization_uuid = probe.organization_uuid;
            info.organization_name = probe.organization_name;
            info.auth_method = probe.auth_method;
        }
    }

    info
}

fn discover_codex_host(home: Option<&Path>, allow_env: bool) -> DiscoveredCodexHost {
    let mut info = DiscoveredCodexHost {
        cli_installed: find_executable_in_path(&["codex"]).is_some(),
        auth_kind: "none".to_owned(),
        ..Default::default()
    };

    let codex_dir = if allow_env {
        std::env::var_os("CODEX_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    } else {
        None
    }
    .or_else(|| home.map(|h| h.join(".codex")));

    if let Some(ref dir) = codex_dir {
        info.home_path = Some(dir.to_string_lossy().to_string());
        if let Some(auth_json) = read_json_file(&dir.join("auth.json")) {
            let tokens = auth_json.get("tokens");
            let id_token = tokens
                .and_then(|t| t.get("id_token"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let access_token = tokens
                .and_then(|t| t.get("access_token"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let api_key = auth_json
                .get("OPENAI_API_KEY")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());

            if let Some(jwt) = id_token {
                info.has_auth = true;
                info.auth_kind = "oauth".to_owned();
                if let Some(claims) = decode_jwt_payload_claims(jwt) {
                    info.email = claims
                        .get("email")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    let auth_claim = claims.get("https://api.openai.com/auth");
                    info.provider_account_id = auth_claim
                        .and_then(|a| a.get("chatgpt_account_id"))
                        .and_then(Value::as_str)
                        .or_else(|| claims.get("sub").and_then(Value::as_str))
                        .map(ToOwned::to_owned);
                    info.plan_type = auth_claim
                        .and_then(|a| a.get("chatgpt_plan_type"))
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    info.workspace_label = auth_claim
                        .and_then(|a| a.get("organization_title"))
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                }
            } else if access_token.is_some() {
                info.has_auth = true;
                info.auth_kind = "oauth".to_owned();
            } else if api_key.is_some() {
                info.has_auth = true;
                info.auth_kind = "api-key".to_owned();
            }
            if info.provider_account_id.is_none() {
                info.provider_account_id = tokens
                    .and_then(|t| t.get("account_id"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
            }
        }
    }

    if !info.has_auth && allow_env && env_non_empty("OPENAI_API_KEY") {
        info.has_auth = true;
        info.auth_kind = "api-key".to_owned();
    }

    info
}

fn discover_antigravity_host(home: Option<&Path>, allow_env: bool) -> DiscoveredAntigravityHost {
    let mut info = DiscoveredAntigravityHost {
        cli_installed: find_executable_in_path(&["agy", "antigravity"]).is_some(),
        auth_method: "google".to_owned(),
        env_api_key: allow_env && env_non_empty("GEMINI_API_KEY"),
        ..Default::default()
    };

    if let Some(h) = home {
        let gemini_dir = h.join(".gemini");
        if let Some(accounts_json) = read_json_file(&gemini_dir.join("google_accounts.json"))
            && let Some(active) = accounts_json
                .get("active")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            info.signed_in = true;
            info.email = Some(active.to_owned());
        }
        if let Some(oauth_json) = read_json_file(&gemini_dir.join("oauth_creds.json")) {
            let has_access = oauth_json
                .get("access_token")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty());
            let has_refresh = oauth_json
                .get("refresh_token")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty());
            if has_access || has_refresh {
                info.signed_in = true;
                info.has_refresh_token = has_refresh;
            }
            info.expired_at_ms = oauth_json.get("expiry_date").and_then(Value::as_u64);
            if let Some(jwt) = oauth_json.get("id_token").and_then(Value::as_str)
                && let Some(claims) = decode_jwt_payload_claims(jwt)
            {
                if info.email.is_none() {
                    info.email = claims
                        .get("email")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                }
                if info.subject.is_none() {
                    info.subject = claims
                        .get("sub")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                }
            }
        }

        let adc_path = h.join(".config/gcloud/application_default_credentials.json");
        if let Some(adc_json) = read_json_file(&adc_path) {
            info.adc_available = true;
            info.adc_project = adc_json
                .get("quota_project_id")
                .or_else(|| adc_json.get("project_id"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
        }
    }

    info
}

fn discover_cursor_host(home: Option<&Path>) -> DiscoveredCursorHost {
    let mut info = DiscoveredCursorHost::default();
    let Some(h) = home else {
        return info;
    };

    if let Some(auth) = read_json_file(&h.join(".cursor/auth.json")) {
        let has_token = auth
            .get("accessToken")
            .or_else(|| auth.get("token"))
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty());
        if has_token {
            info.signed_in = true;
            info.credential_source = Some("cli".to_owned());
            info.token_fresh = true;
        }
        info.email = auth
            .get("email")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        info.display_name = auth
            .get("displayName")
            .or_else(|| auth.get("name"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        info.plan_type = auth
            .get("planType")
            .or_else(|| auth.get("membershipType"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
    }

    if !info.signed_in
        && let Some(cli_cfg) = read_json_file(&h.join(".cursor/cli-config.json"))
        && let Some(email) = cli_cfg.get("email").and_then(Value::as_str)
    {
        info.signed_in = true;
        info.email = Some(email.to_owned());
        info.credential_source = Some("cli".to_owned());
        info.token_fresh = true;
    }

    if !info.signed_in {
        let desktop_state = h.join(".config/Cursor/User/globalStorage/state.vscdb");
        if desktop_state.is_file() {
            info.signed_in = true;
            info.credential_source = Some("desktop".to_owned());
            info.token_fresh = true;
        }
    }

    info
}

fn discover_copilot_host(home: Option<&Path>) -> DiscoveredCopilotHost {
    let mut info = DiscoveredCopilotHost::default();
    let Some(h) = home else {
        return info;
    };

    for rel in [
        ".config/github-copilot/hosts.json",
        ".config/github-copilot/apps.json",
    ] {
        if let Some(Value::Object(map)) = read_json_file(&h.join(rel)) {
            for (host_key, entry) in map {
                if let Some(obj) = entry.as_object() {
                    let has_token = obj
                        .get("oauth_token")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.trim().is_empty());
                    let user = obj
                        .get("user")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    if has_token || user.is_some() {
                        info.signed_in = true;
                        info.login = user;
                        info.host = Some(
                            host_key
                                .split(':')
                                .next()
                                .unwrap_or("github.com")
                                .to_owned(),
                        );
                        info.source = Some("config".to_owned());
                        break;
                    }
                }
            }
        }
        if info.signed_in {
            break;
        }
    }

    if let Ok(gh_hosts) = fs::read_to_string(h.join(".config/gh/hosts.yml")) {
        let mut gh_user: Option<String> = None;
        for line in gh_hosts.lines() {
            let trimmed = line.trim();
            if let Some(rest) = trimmed.strip_prefix("user:") {
                let u = rest.trim().trim_matches('"').trim_matches('\'');
                if !u.is_empty() {
                    gh_user = Some(u.to_owned());
                    break;
                }
            }
        }
        if let Some(u) = gh_user {
            if !info.signed_in {
                info.signed_in = true;
                info.login = Some(u);
                info.host = Some("github.com".to_owned());
                info.source = Some("gh-cli".to_owned());
            } else if info
                .login
                .as_deref()
                .is_some_and(|existing| !existing.eq_ignore_ascii_case(&u))
            {
                info.mismatch_login = Some(u);
            }
        }
    }

    info
}

fn discover_grok_host(home: Option<&Path>, allow_env: bool) -> DiscoveredGrokHost {
    let mut info = DiscoveredGrokHost {
        usage_supported: true,
        ..Default::default()
    };
    let grok_dir = if allow_env {
        std::env::var_os("GROK_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    } else {
        None
    }
    .or_else(|| home.map(|h| h.join(".grok")));

    if let Some(dir) = grok_dir
        && let Some(auth) = read_json_file(&dir.join("auth.json"))
    {
        let has_token = auth
            .get("accessToken")
            .or_else(|| auth.get("apiKey"))
            .or_else(|| auth.get("token"))
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty());
        if has_token {
            info.signed_in = true;
            info.token_fresh = true;
            info.email = auth
                .get("email")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            info.team_id = auth
                .get("teamId")
                .or_else(|| auth.get("team_id"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
        }
    }

    if !info.signed_in && allow_env && env_non_empty("XAI_API_KEY") {
        info.signed_in = true;
        info.token_fresh = true;
    }

    info
}

fn discover_opencode_go(home: Option<&Path>, allow_env: bool) -> bool {
    if allow_env && (env_non_empty("OPENCODE_API_KEY") || env_non_empty("OPENCODE_GO_API_KEY")) {
        return true;
    }
    let Some(h) = home else {
        return false;
    };
    for rel in [
        ".local/share/opencode/auth.json",
        ".config/opencode/config.json",
    ] {
        if let Some(json_val) = read_json_file(&h.join(rel))
            && json_val.as_object().is_some_and(|m| !m.is_empty())
        {
            return true;
        }
    }
    false
}

fn discover_zcode_cli(home: Option<&Path>) -> bool {
    let Some(h) = home else {
        return false;
    };
    h.join(".zcode/config.json").is_file() || h.join(".config/zcode/config.json").is_file()
}

fn extract_https_url(line: &str) -> Option<String> {
    let start = line.find("https://")?;
    let rest = &line[start..];
    let end = rest
        .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>' | ')' | ']'))
        .unwrap_or(rest.len());
    let candidate = &rest[..end];
    if candidate.len() > "https://".len() {
        Some(candidate.to_owned())
    } else {
        None
    }
}

fn decode_jwt_payload_claims(jwt: &str) -> Option<Value> {
    let mut parts = jwt.split('.');
    let _header = parts.next()?;
    let payload_b64 = parts.next()?;
    let decoded = decode_base64url(payload_b64)?;
    serde_json::from_slice(&decoded).ok()
}

fn decode_base64url(input: &str) -> Option<Vec<u8>> {
    let mut vals = Vec::with_capacity(input.len());
    for b in input.bytes() {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            b'=' => continue,
            _ => return None,
        };
        vals.push(v);
    }

    let mut out = Vec::with_capacity((vals.len() * 3) / 4);
    let mut i = 0;
    while i + 1 < vals.len() {
        let a = vals[i];
        let b = vals[i + 1];
        out.push((a << 2) | (b >> 4));
        if i + 2 < vals.len() {
            let c = vals[i + 2];
            out.push((b << 4) | (c >> 2));
            if i + 3 < vals.len() {
                let d = vals[i + 3];
                out.push((c << 6) | d);
            }
        }
        i += 4;
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", Uuid::new_v4()));
        let _ = fs::create_dir_all(&dir);
        dir
    }

    #[test]
    fn seals_provider_credentials_without_plaintext_leak_and_persists() {
        let profile = temp_dir("harpia-accts-profile");
        let fake_home = temp_dir("harpia-accts-home");
        let store_res = AccountsBridgeStore::open_with_home(&profile, Some(fake_home.clone()));
        assert!(store_res.is_ok());
        let Ok(store) = store_res else { return };

        let secret_cookie = "session_cookie_super_secret_minimax_42";
        let secret_key = "sk-minimax-secret-api-key-99";
        let st1 = store.save_provider_credential("minimax", "cookie", secret_cookie);
        assert!(st1.is_ok());
        let st2 = store.save_provider_credential("minimax", "apiKey", secret_key);
        assert!(st2.is_ok());

        if let Ok(val) = st2 {
            assert_eq!(val.get("configured"), Some(&json!(true)));
            assert_eq!(val.get("cookieConfigured"), Some(&json!(true)));
            assert_eq!(val.get("apiKeyConfigured"), Some(&json!(true)));
            assert_eq!(val.get("cookieProtection"), Some(&json!("sealed")));
            assert_eq!(val.get("apiKeyProtection"), Some(&json!("sealed")));
        }

        // Plaintext MUST NEVER appear on disk
        let raw_file = fs::read_to_string(profile.join(BRIDGE_FILENAME));
        assert!(raw_file.is_ok());
        if let Ok(disk_text) = raw_file {
            assert!(!disk_text.contains(secret_cookie));
            assert!(!disk_text.contains(secret_key));
        }

        // Host unseal round-trip verifies AAD binding and exact value
        let unsealed = store.unseal_credential_for_host("minimax:apiKey");
        assert!(unsealed.is_ok());
        if let Ok(Some(pt)) = unsealed {
            assert_eq!(pt.as_str(), secret_key);
        }

        // Clearing cookie leaves apiKey intact
        let after_clear = store.clear_provider_credential("minimax", Some("cookie"));
        assert!(after_clear.is_ok());
        if let Ok(val) = after_clear {
            assert_eq!(val.get("cookieConfigured"), Some(&json!(false)));
            assert_eq!(val.get("apiKeyConfigured"), Some(&json!(true)));
        }

        let _ = fs::remove_dir_all(&profile);
        let _ = fs::remove_dir_all(&fake_home);
    }

    #[test]
    fn discovers_host_cli_accounts_and_merges_live_rate_limits() {
        let profile = temp_dir("harpia-accts-disc-profile");
        let fake_home = temp_dir("harpia-accts-disc-home");

        // Seed fake ~/.claude/.credentials.json and ~/.claude.json
        let claude_dir = fake_home.join(".claude");
        assert!(fs::create_dir_all(&claude_dir).is_ok());
        assert!(
            fs::write(
                claude_dir.join(".credentials.json"),
                r#"{"claudeAiOauth":{"accessToken":"tok_claude_fake","email":"dev@harpia.dev"}}"#
            )
            .is_ok()
        );
        assert!(
            fs::write(
                fake_home.join(".claude.json"),
                r#"{"oauthAccount":{"emailAddress":"dev@harpia.dev","organizationUuid":"org-123"}}"#
            )
            .is_ok()
        );

        // Seed fake ~/.codex/auth.json with a JWT carrying email & plan_type
        let codex_dir = fake_home.join(".codex");
        assert!(fs::create_dir_all(&codex_dir).is_ok());
        // payload: {"email":"codex@harpia.dev","sub":"user_1"}
        let fake_jwt =
            "eyJhbGciOiJub25lIn0.eyJlbWFpbCI6ImNvZGV4QGhhcnBpYS5kZXYiLCJzdWIiOiJ1c2VyXzEifQ.sig";
        assert!(
            fs::write(
                codex_dir.join("auth.json"),
                format!(r#"{{"tokens":{{"id_token":"{fake_jwt}"}}}}"#)
            )
            .is_ok()
        );

        // Seed fake ~/.gemini/google_accounts.json and ~/.config/github-copilot/hosts.json
        let gemini_dir = fake_home.join(".gemini");
        assert!(fs::create_dir_all(&gemini_dir).is_ok());
        assert!(
            fs::write(
                gemini_dir.join("google_accounts.json"),
                r#"{"active":"agy@harpia.dev"}"#
            )
            .is_ok()
        );
        let copilot_dir = fake_home.join(".config/github-copilot");
        assert!(fs::create_dir_all(&copilot_dir).is_ok());
        assert!(
            fs::write(
                copilot_dir.join("hosts.json"),
                r#"{"github.com":{"user":"jpster","oauth_token":"ghu_fake_token"}}"#
            )
            .is_ok()
        );

        let store_res = AccountsBridgeStore::open_with_home(&profile, Some(fake_home.clone()));
        assert!(store_res.is_ok());
        let Ok(store) = store_res else { return };

        let live_windows = json!([
            {
                "provider": "claude",
                "remainingPct": 65,
                "resetAtMs": 1_800_000_000_000u64,
                "limited": false,
                "updatedAtMs": 1_799_999_000_000u64
            }
        ]);
        let snap = store.list_snapshot(live_windows);
        assert_eq!(
            snap.pointer("/claude/systemDefaultEmail"),
            Some(&json!("dev@harpia.dev"))
        );
        assert_eq!(
            snap.pointer("/codex/systemDefault/email"),
            Some(&json!("codex@harpia.dev"))
        );
        assert_eq!(
            snap.pointer("/antigravity/currentAccount/email"),
            Some(&json!("agy@harpia.dev"))
        );
        assert_eq!(
            snap.pointer("/rateLimits/claude/session/usedPercent"),
            Some(&json!(35))
        );
        assert_eq!(
            snap.pointer("/rateLimits/copilotAuthConfigured"),
            Some(&json!(true))
        );

        let copilot_status = store.provider_status("copilot");
        assert_eq!(copilot_status.get("signedIn"), Some(&json!(true)));
        assert_eq!(copilot_status.get("login"), Some(&json!("jpster")));

        let _ = fs::remove_dir_all(&profile);
        let _ = fs::remove_dir_all(&fake_home);
    }

    #[test]
    fn manages_account_lifecycle_selection_and_codex_reset_credits() {
        let profile = temp_dir("harpia-accts-life-profile");
        let fake_home = temp_dir("harpia-accts-life-home");
        let store_res = AccountsBridgeStore::open_with_home(&profile, Some(fake_home.clone()));
        assert!(store_res.is_ok());
        let Ok(store) = store_res else { return };

        let added = store.add_or_reauth_account(
            "codex",
            &json!({
                "email": "work@harpia.dev",
                "displayName": "Work",
                "spawnCli": false
            }),
        );
        assert!(added.is_ok());
        let Ok(added_val) = added else { return };
        let Some(acct_id) = added_val.get("accountId").and_then(Value::as_str) else {
            return;
        };

        let renamed = store.rename_account("codex", acct_id, Some("Work Primary"));
        assert!(renamed.is_ok());
        let selected_wsl = store.select_account("codex", Some(acct_id), Some("wsl:Ubuntu"));
        assert!(selected_wsl.is_ok());
        if let Ok(sel) = selected_wsl {
            assert_eq!(
                sel.pointer("/activeAccountIdsByRuntime/wsl/Ubuntu"),
                Some(&json!(acct_id))
            );
        }

        // Codex reset credit redemption idempotency
        assert!(
            store
                .set_codex_reset_credits(Some(acct_id), 1, 2, None)
                .is_ok()
        );
        let r1 = store.consume_codex_reset_credit(Some(acct_id), Some("idem-1"), json!([]));
        assert!(r1.is_ok());
        if let Ok(v) = r1 {
            assert_eq!(v.get("outcome"), Some(&json!("reset")));
        }
        let r2 = store.consume_codex_reset_credit(Some(acct_id), Some("idem-1"), json!([]));
        assert!(r2.is_ok());
        if let Ok(v) = r2 {
            assert_eq!(v.get("outcome"), Some(&json!("alreadyRedeemed")));
        }
        let r3 = store.consume_codex_reset_credit(Some(acct_id), Some("idem-2"), json!([]));
        assert!(r3.is_ok());
        if let Ok(v) = r3 {
            assert_eq!(v.get("outcome"), Some(&json!("noCredit")));
        }

        // Reopen store to verify persistence across restarts
        let reopened_res = AccountsBridgeStore::open_with_home(&profile, Some(fake_home.clone()));
        assert!(reopened_res.is_ok());
        if let Ok(reopened) = reopened_res {
            let snap = reopened.list_snapshot(json!([]));
            assert_eq!(
                snap.pointer("/codex/accounts/0/displayName"),
                Some(&json!("Work Primary"))
            );
            assert!(reopened.remove_account("codex", acct_id).is_ok());
            let after_rm = reopened.list_snapshot(json!([]));
            assert_eq!(
                after_rm
                    .pointer("/codex/accounts")
                    .and_then(Value::as_array)
                    .map(Vec::len),
                Some(0)
            );
        }

        let _ = fs::remove_dir_all(&profile);
        let _ = fs::remove_dir_all(&fake_home);
    }

    #[tokio::test]
    async fn dispatches_accounts_bridge_rpcs_end_to_end() {
        let profile = temp_dir("harpia-accts-rpc-profile");
        let fake_home = temp_dir("harpia-accts-rpc-home");
        let store_res = AccountsBridgeStore::open_with_home(&profile, Some(fake_home.clone()));
        assert!(store_res.is_ok());
        let Ok(store) = store_res else { return };

        let ignored = store
            .dispatch_accounts_rpc("workspace.list", json!({}), json!([]))
            .await;
        assert!(ignored.is_none());

        let saved = store
            .dispatch_accounts_rpc(
                "accounts.bridge.saveProviderCredential",
                json!({
                    "provider": "deepseek",
                    "kind": "apiKey",
                    "value": "sk-deepseek-test-123"
                }),
                json!([]),
            )
            .await;
        assert!(saved.is_some());
        if let Some(Ok(status)) = saved {
            assert_eq!(status.get("apiKeyConfigured"), Some(&json!(true)));
            assert_eq!(status.get("apiKeyProtection"), Some(&json!("sealed")));
        }

        let snap = store
            .dispatch_accounts_rpc(
                "accounts.bridge.snapshot",
                json!({}),
                json!([
                    { "provider": "codex", "remainingPct": 80, "limited": false, "updatedAtMs": 1_799_999_000_000u64 }
                ]),
            )
            .await;
        assert!(snap.is_some());
        if let Some(Ok(val)) = snap {
            assert_eq!(
                val.pointer("/rateLimits/deepseekApiKeyConfigured"),
                Some(&json!(true))
            );
            assert_eq!(
                val.pointer("/rateLimits/codex/session/usedPercent"),
                Some(&json!(20))
            );
        }

        let data_added = store
            .dispatch_accounts_rpc(
                "accounts.bridge.addData",
                json!({
                    "provider": "opencode",
                    "label": "Personal",
                    "sourceDataHome": "/tmp/opencode-home"
                }),
                json!([]),
            )
            .await;
        assert!(data_added.is_some());
        if let Some(Ok(val)) = data_added {
            assert_eq!(val.pointer("/accounts/0/label"), Some(&json!("Personal")));
        }

        let _ = fs::remove_dir_all(&profile);
        let _ = fs::remove_dir_all(&fake_home);
    }

    #[test]
    fn claude_active_account_home_falls_back_to_orca_profile_when_default_unsigned() {
        let profile = temp_dir("claude-orca-fallback-prof");
        let fake_home = temp_dir("claude-orca-fallback-home");

        // ~/.claude has only mcpOAuth (no claudeAiOauth) -> unsigned default
        let default_claude = fake_home.join(".claude");
        assert!(fs::create_dir_all(&default_claude).is_ok());
        assert!(
            fs::write(
                default_claude.join(".credentials.json"),
                r#"{"mcpOAuth":{}}"#
            )
            .is_ok()
        );

        // ~/.config/orca/claude-profiles/<uuid>/home has a signed-in Claude profile
        let orca_profiles = fake_home
            .join(".config")
            .join("orca")
            .join("claude-profiles");
        let orca_home = orca_profiles.join("acct-1").join("home");
        assert!(fs::create_dir_all(&orca_home).is_ok());
        assert!(
            fs::write(
                orca_profiles.join("selected-host"),
                orca_home.to_string_lossy().as_ref()
            )
            .is_ok()
        );
        assert!(
            fs::write(
                orca_home.join(".credentials.json"),
                r#"{"claudeAiOauth":{"accessToken":"tok_live","refreshToken":"ref_live","expiresAt":4102444800000}}"#
            )
            .is_ok()
        );
        assert!(
            fs::write(
                orca_home.join(".claude.json"),
                r#"{"oauthAccount":{"emailAddress":"orca-user@harpia.dev","organizationUuid":"org-orca"}}"#
            )
            .is_ok()
        );

        let store_res = AccountsBridgeStore::open_with_home(&profile, Some(fake_home.clone()));
        assert!(store_res.is_ok());
        let Ok(store) = store_res else { return };

        // Discovery and active_account_home both resolve to the logged-in Orca profile home
        let discovered = discover_claude_host(Some(&fake_home), false);
        assert!(discovered.has_auth);
        assert_eq!(discovered.email.as_deref(), Some("orca-user@harpia.dev"));
        assert_eq!(
            store.active_account_home("claude").as_deref(),
            Some(orca_home.to_string_lossy().as_ref())
        );

        // Once the user adds and selects an explicit Harpia-managed Claude account, Harpia wins
        let managed_dir = profile.join("custom-claude");
        assert!(fs::create_dir_all(&managed_dir).is_ok());
        let added = store.add_or_reauth_account(
            "claude",
            &json!({
                "email": "harpia-native@harpia.dev",
                "configDir": managed_dir.to_string_lossy(),
                "startCliLogin": false
            }),
        );
        assert!(added.is_ok());
        assert_eq!(
            store.active_account_home("claude").as_deref(),
            Some(managed_dir.to_string_lossy().as_ref())
        );

        let _ = fs::remove_dir_all(&profile);
        let _ = fs::remove_dir_all(&fake_home);
    }
}
