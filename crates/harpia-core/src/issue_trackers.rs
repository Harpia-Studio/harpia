//! Jira Cloud/Server REST API, GitLab CLI/REST API v4, and Bitbucket REST API 2.0
//! with HostSecretStore-sealed credentials and persisted Jira quick/saved filters.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use harpia_vault::sealing::{
    HostSecretStore, check_regular_file_present, set_dir_mode_0700, write_atomic_owner_only,
};
use reqwest::header::{ACCEPT, CONTENT_TYPE, HeaderMap, HeaderValue};
use reqwest::{Client, Method, RequestBuilder, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tokio::process::Command as TokioCommand;
use tokio::time::timeout;
use uuid::Uuid;
use zeroize::Zeroizing;

pub const TRACKERS_SEAL_AAD: &str = "harpia.trackers.v1";
const TRACKERS_FILENAME: &str = "issue-trackers.json";
const HTTP_CONNECT_TIMEOUT_SECS: u64 = 10;
const HTTP_REQUEST_TIMEOUT_SECS: u64 = 30;
const CLI_TIMEOUT_SECS: u64 = 20;
const MAX_JIRA_QUICK_FILTERS: usize = 50;
const MAX_JIRA_STATUS_NAME_LEN: usize = 128;
const MAX_JIRA_SAVED_FILTERS: usize = 50;
const MAX_JIRA_SAVED_FILTER_ID_LEN: usize = 128;
const MAX_JIRA_SAVED_FILTER_NAME_LEN: usize = 80;
const MAX_JIRA_SAVED_FILTER_JQL_BYTES: usize = 8 * 1024;
const MAX_JIRA_SUMMARY_LEN: usize = 255;
const MAX_JIRA_FAVOURITE_FILTERS: usize = 100;
const DEFAULT_BITBUCKET_API_BASE: &str = "https://api.bitbucket.org/2.0";

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(windows)]
fn apply_no_window(cmd: &mut TokioCommand) {
    cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn apply_no_window(_cmd: &mut TokioCommand) {}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| u64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}

fn default_version() -> u32 {
    1
}

/// All RPC methods owned by [`IssueTrackersManager`].
pub const ISSUE_TRACKERS_RPC_METHODS: &[&str] = &[
    // Jira (24 core operations + status alias + 4 filter operations)
    "jira.ext.connect",
    "jira.ext.disconnect",
    "jira.ext.status",
    "jira.ext.readStatus",
    "jira.ext.testConnection",
    "jira.ext.selectSite",
    "jira.ext.listProjects",
    "jira.ext.listIssues",
    "jira.ext.searchIssues",
    "jira.ext.getIssue",
    "jira.ext.issueComments",
    "jira.ext.createIssue",
    "jira.ext.updateIssue",
    "jira.ext.addIssueComment",
    "jira.ext.listTransitions",
    "jira.ext.listIssueTypes",
    "jira.ext.listPriorities",
    "jira.ext.listAssignableUsers",
    "jira.ext.searchUsers",
    "jira.ext.listCreateFields",
    "jira.ext.listFavouriteFilters",
    "jira.ext.getProjectStatusOrder",
    "jira.ext.lookupIssueSummary",
    "jira.ext.generateIssueSummary",
    "jira.ext.cancelGenerateIssueSummary",
    "jira.ext.getQuickFilters",
    "jira.ext.setQuickFilters",
    "jira.ext.getSavedFilters",
    "jira.ext.mutateSavedFilters",
    // GitLab
    "gitlab.ext.connect",
    "gitlab.ext.disconnect",
    "gitlab.ext.status",
    "gitlab.ext.diagnoseAuth",
    "gitlab.ext.viewer",
    "gitlab.ext.rateLimit",
    "gitlab.ext.projectSlug",
    "gitlab.ext.mrForBranch",
    "gitlab.ext.getMR",
    "gitlab.ext.listMRs",
    "gitlab.ext.listWorkItems",
    "gitlab.ext.updateMR",
    "gitlab.ext.updateMRState",
    "gitlab.ext.mergeMR",
    "gitlab.ext.addMRComment",
    "gitlab.ext.listIssues",
    "gitlab.ext.createIssue",
    "gitlab.ext.updateIssue",
    "gitlab.ext.addIssueComment",
    "gitlab.ext.listLabels",
    "gitlab.ext.listAssignableUsers",
    "gitlab.ext.todos",
    "gitlab.ext.workItemDetails",
    "gitlab.ext.jobTrace",
    "gitlab.ext.retryJob",
    // Bitbucket
    "bitbucket.ext.connect",
    "bitbucket.ext.disconnect",
    "bitbucket.ext.status",
    "bitbucket.ext.listPRs",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredJiraSite {
    id: String,
    site_url: String,
    email: String,
    display_name: String,
    account_id: String,
    auth_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    api_base_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    avatar_url: Option<String>,
    sealed_api_token: String,
    updated_at_ms: u64,
}

impl StoredJiraSite {
    fn public_site_json(&self) -> Value {
        let mut map = Map::new();
        map.insert("id".to_owned(), Value::String(self.id.clone()));
        map.insert("siteUrl".to_owned(), Value::String(self.site_url.clone()));
        map.insert("email".to_owned(), Value::String(self.email.clone()));
        map.insert(
            "displayName".to_owned(),
            Value::String(self.display_name.clone()),
        );
        map.insert(
            "accountId".to_owned(),
            Value::String(self.account_id.clone()),
        );
        map.insert("authType".to_owned(), Value::String(self.auth_type.clone()));
        if let Some(ref base) = self.api_base_url {
            map.insert("apiBaseUrl".to_owned(), Value::String(base.clone()));
        }
        Value::Object(map)
    }

    fn viewer_json(&self) -> Value {
        let mut map = Map::new();
        map.insert(
            "accountId".to_owned(),
            Value::String(self.account_id.clone()),
        );
        map.insert(
            "displayName".to_owned(),
            Value::String(self.display_name.clone()),
        );
        map.insert(
            "email".to_owned(),
            if self.email.is_empty() {
                Value::Null
            } else {
                Value::String(self.email.clone())
            },
        );
        if let Some(ref avatar) = self.avatar_url {
            map.insert("avatarUrl".to_owned(), Value::String(avatar.clone()));
        }
        Value::Object(map)
    }

    fn rest_prefix(&self) -> String {
        let base = self
            .api_base_url
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.site_url)
            .trim_end_matches('/');
        let version = if self.auth_type == "server" { "2" } else { "3" };
        format!("{base}/rest/api/{version}")
    }

    fn site_name(&self) -> String {
        self.site_url
            .trim_start_matches("https://")
            .trim_start_matches("http://")
            .split('/')
            .next()
            .unwrap_or(&self.site_url)
            .to_owned()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JiraSavedFilterRecord {
    pub id: String,
    pub name: String,
    pub jql: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JiraSavedFilterStateRecord {
    #[serde(default)]
    pub filters: Vec<JiraSavedFilterRecord>,
    #[serde(default)]
    pub active_filter_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredGitLabCredential {
    host: String,
    base_url: String,
    username: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<String>,
    sealed_token: String,
    updated_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredBitbucketCredential {
    auth_mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    account: Option<String>,
    base_url: String,
    sealed_secret: String,
    updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedTrackersState {
    #[serde(default = "default_version")]
    version: u32,
    #[serde(default)]
    jira_sites: Vec<StoredJiraSite>,
    #[serde(default)]
    jira_active_site_id: Option<String>,
    #[serde(default)]
    jira_selected_site_id: Option<String>,
    #[serde(default)]
    jira_quick_filters: Vec<String>,
    #[serde(default)]
    jira_saved_filters: JiraSavedFilterStateRecord,
    #[serde(default)]
    gitlab: Option<StoredGitLabCredential>,
    #[serde(default)]
    bitbucket: Option<StoredBitbucketCredential>,
}

impl Default for PersistedTrackersState {
    fn default() -> Self {
        Self {
            version: 1,
            jira_sites: Vec::new(),
            jira_active_site_id: None,
            jira_selected_site_id: None,
            jira_quick_filters: Vec::new(),
            jira_saved_filters: JiraSavedFilterStateRecord::default(),
            gitlab: None,
            bitbucket: None,
        }
    }
}

pub struct IssueTrackersManager {
    profile_dir: PathBuf,
    storage_path: PathBuf,
    sealer: HostSecretStore,
    http: Client,
    state: Mutex<PersistedTrackersState>,
    canceled_summary_requests: Mutex<HashSet<String>>,
}

impl IssueTrackersManager {
    pub fn open(profile_dir: &Path) -> Result<Self, String> {
        fs::create_dir_all(profile_dir)
            .map_err(|e| format!("failed to create trackers profile dir: {e}"))?;
        set_dir_mode_0700(profile_dir)
            .map_err(|e| format!("failed to set trackers profile dir permissions: {e}"))?;

        let vault_dir = profile_dir.join("vault");
        let sealer = HostSecretStore::open(&vault_dir)
            .map_err(|e| format!("failed to open trackers HostSecretStore: {e}"))?;

        let storage_path = profile_dir.join(TRACKERS_FILENAME);
        let state = load_persisted_state(&storage_path)?;

        let http = Client::builder()
            .connect_timeout(Duration::from_secs(HTTP_CONNECT_TIMEOUT_SECS))
            .timeout(Duration::from_secs(HTTP_REQUEST_TIMEOUT_SECS))
            .redirect(reqwest::redirect::Policy::none())
            .user_agent("Harpia-Studio/1.0")
            .build()
            .map_err(|e| format!("failed to initialize HTTP client: {e}"))?;

        Ok(Self {
            profile_dir: profile_dir.to_path_buf(),
            storage_path,
            sealer,
            http,
            state: Mutex::new(state),
            canceled_summary_requests: Mutex::new(HashSet::new()),
        })
    }

    pub fn profile_dir(&self) -> &Path {
        &self.profile_dir
    }

    pub fn storage_path(&self) -> &Path {
        &self.storage_path
    }

    fn save_locked(&self, state: &PersistedTrackersState) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(state)
            .map_err(|e| format!("failed to serialize trackers state: {e}"))?;
        write_atomic_owner_only(&self.storage_path, &bytes)
            .map_err(|e| format!("failed to persist trackers state: {e}"))
    }

    fn seal_secret(&self, plaintext: &str) -> Result<String, String> {
        let zeroized = Zeroizing::new(plaintext.trim().to_owned());
        if zeroized.is_empty() {
            return Err("credential token cannot be empty".to_owned());
        }
        self.sealer
            .seal(zeroized.as_bytes(), TRACKERS_SEAL_AAD)
            .map_err(|e| format!("failed to seal tracker credential: {e}"))
    }

    fn unseal_secret(&self, blob: &str) -> Result<Zeroizing<String>, String> {
        let bytes = self
            .sealer
            .unseal(blob, TRACKERS_SEAL_AAD)
            .map_err(|e| format!("failed to unseal tracker credential: {e}"))?;
        let text = String::from_utf8(bytes.to_vec())
            .map_err(|_| "unsealed tracker credential is not valid UTF-8".to_owned())?;
        Ok(Zeroizing::new(text))
    }

    // -----------------------------------------------------------------------
    // Jira Cloud / Server REST API
    // -----------------------------------------------------------------------

    fn apply_jira_auth(
        &self,
        req: RequestBuilder,
        site: &StoredJiraSite,
    ) -> Result<RequestBuilder, String> {
        let token = self.unseal_secret(&site.sealed_api_token)?;
        let req = req.header(ACCEPT, HeaderValue::from_static("application/json"));
        if site.email.trim().is_empty() || site.auth_type == "server" {
            Ok(req.bearer_auth(token.as_str()))
        } else {
            Ok(req.basic_auth(site.email.trim(), Some(token.as_str())))
        }
    }

    async fn jira_request_json(
        &self,
        site: &StoredJiraSite,
        method: Method,
        url: &str,
        body: Option<&Value>,
    ) -> Result<(StatusCode, Value), String> {
        let mut req = self.http.request(method, url);
        req = self.apply_jira_auth(req, site)?;
        if let Some(payload) = body {
            req = req
                .header(CONTENT_TYPE, HeaderValue::from_static("application/json"))
                .json(payload);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| format!("Jira HTTP request failed: {e}"))?;
        let status = resp.status();
        let text = resp
            .text()
            .await
            .map_err(|e| format!("failed reading Jira response body: {e}"))?;
        let parsed = if text.trim().is_empty() {
            Value::Null
        } else {
            serde_json::from_str::<Value>(&text).unwrap_or(Value::String(text))
        };
        Ok((status, parsed))
    }

    fn resolve_jira_sites(&self, site_id: Option<&str>) -> Result<Vec<StoredJiraSite>, String> {
        let guard = self
            .state
            .lock()
            .map_err(|_| "trackers lock poisoned".to_owned())?;
        if guard.jira_sites.is_empty() {
            return Ok(Vec::new());
        }
        let selector = site_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or(guard.jira_selected_site_id.as_deref())
            .or(guard.jira_active_site_id.as_deref());

        if selector == Some("all") {
            return Ok(guard.jira_sites.clone());
        }
        if let Some(id) = selector
            && let Some(found) = guard.jira_sites.iter().find(|s| s.id == id)
        {
            return Ok(vec![found.clone()]);
        }
        Ok(vec![guard.jira_sites[0].clone()])
    }

    fn resolve_single_jira_site(&self, site_id: Option<&str>) -> Result<StoredJiraSite, String> {
        let sites = self.resolve_jira_sites(site_id)?;
        sites
            .into_iter()
            .next()
            .ok_or_else(|| "Jira is not connected".to_owned())
    }

    pub fn jira_read_status(&self) -> Result<Value, String> {
        let guard = self
            .state
            .lock()
            .map_err(|_| "trackers lock poisoned".to_owned())?;
        let sites: Vec<Value> = guard
            .jira_sites
            .iter()
            .map(StoredJiraSite::public_site_json)
            .collect();
        let active_site = guard
            .jira_active_site_id
            .as_deref()
            .and_then(|id| guard.jira_sites.iter().find(|s| s.id == id))
            .or_else(|| guard.jira_sites.first());
        let connected = active_site.is_some();
        let viewer = active_site
            .map(StoredJiraSite::viewer_json)
            .unwrap_or(Value::Null);
        let credential_protection = if connected {
            Value::String("sealed".to_owned())
        } else {
            Value::Null
        };

        Ok(json!({
            "connected": connected,
            "authenticated": connected,
            "viewer": viewer,
            "sites": sites,
            "activeSiteId": active_site.map(|s| s.id.clone()),
            "selectedSiteId": guard.jira_selected_site_id.clone().or_else(|| active_site.map(|s| s.id.clone())),
            "credentialProtection": credential_protection,
            "supportsScopedTokens": true,
        }))
    }

    pub async fn jira_connect(
        &self,
        site_url: &str,
        email: &str,
        api_token: &str,
        auth_type: Option<&str>,
    ) -> Result<Value, String> {
        let clean_url = match validate_tracker_base_url(site_url) {
            Ok(u) => u,
            Err(e) => return Ok(json!({ "ok": false, "error": e })),
        };
        let token = Zeroizing::new(api_token.trim().to_owned());
        if token.is_empty() {
            return Ok(json!({ "ok": false, "error": "Jira API token is required." }));
        }
        let clean_email = email.trim().to_owned();
        let normalized_auth = match auth_type.map(str::trim) {
            Some("server") => "server".to_owned(),
            _ => "cloud".to_owned(),
        };

        let sealed = self.seal_secret(token.as_str())?;
        let temp_site = StoredJiraSite {
            id: format!("jira-{}", Uuid::new_v4()),
            site_url: clean_url.clone(),
            email: clean_email.clone(),
            display_name: clean_email.clone(),
            account_id: String::new(),
            auth_type: normalized_auth.clone(),
            api_base_url: None,
            avatar_url: None,
            sealed_api_token: sealed,
            updated_at_ms: now_ms(),
        };

        let myself_url = format!("{}/myself", temp_site.rest_prefix());
        let (status, body) = match self
            .jira_request_json(&temp_site, Method::GET, &myself_url, None)
            .await
        {
            Ok(res) => res,
            Err(e) => return Ok(json!({ "ok": false, "error": e })),
        };

        if !status.is_success() {
            return Ok(json!({
                "ok": false,
                "error": extract_jira_error(status, &body),
            }));
        }

        let viewer = parse_jira_user(&body).unwrap_or_else(|| {
            json!({
                "accountId": clean_email,
                "displayName": clean_email,
                "email": if clean_email.is_empty() { Value::Null } else { Value::String(clean_email.clone()) },
            })
        });

        let account_id = viewer
            .get("accountId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let display_name = viewer
            .get("displayName")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(&clean_email)
            .to_owned();
        let resolved_email = viewer
            .get("email")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or(clean_email);
        let avatar_url = viewer
            .get("avatarUrl")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);

        let mut final_site = temp_site;
        final_site.account_id = account_id;
        final_site.display_name = display_name;
        final_site.email = resolved_email;
        final_site.avatar_url = avatar_url;

        {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| "trackers lock poisoned".to_owned())?;
            if let Some(existing) = guard
                .jira_sites
                .iter_mut()
                .find(|s| s.site_url.eq_ignore_ascii_case(&final_site.site_url))
            {
                final_site.id = existing.id.clone();
                *existing = final_site.clone();
            } else {
                guard.jira_sites.push(final_site.clone());
            }
            guard.jira_active_site_id = Some(final_site.id.clone());
            guard.jira_selected_site_id = Some(final_site.id.clone());
            self.save_locked(&guard)?;
        }

        Ok(json!({
            "ok": true,
            "viewer": final_site.viewer_json(),
            "siteId": final_site.id,
        }))
    }

    pub fn jira_disconnect(&self, site_id: Option<&str>) -> Result<Value, String> {
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "trackers lock poisoned".to_owned())?;
        if let Some(id) = site_id.map(str::trim).filter(|s| !s.is_empty()) {
            guard.jira_sites.retain(|s| s.id != id);
        } else {
            guard.jira_sites.clear();
        }
        let next_active = guard.jira_sites.first().map(|s| s.id.clone());
        if guard
            .jira_active_site_id
            .as_deref()
            .is_some_and(|id| !guard.jira_sites.iter().any(|s| s.id == id))
        {
            guard.jira_active_site_id = next_active.clone();
        }
        if guard
            .jira_selected_site_id
            .as_deref()
            .is_some_and(|id| id != "all" && !guard.jira_sites.iter().any(|s| s.id == id))
        {
            guard.jira_selected_site_id = next_active;
        }
        if guard.jira_sites.is_empty() {
            guard.jira_active_site_id = None;
            guard.jira_selected_site_id = None;
        }
        self.save_locked(&guard)?;
        Ok(json!({ "ok": true }))
    }

    pub fn jira_select_site(&self, site_id: &str) -> Result<Value, String> {
        let clean = site_id.trim();
        if clean.is_empty() {
            return Err("siteId is required".to_owned());
        }
        {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| "trackers lock poisoned".to_owned())?;
            if clean == "all" {
                guard.jira_selected_site_id = Some("all".to_owned());
            } else {
                if !guard.jira_sites.iter().any(|s| s.id == clean) {
                    return Err(format!("Jira site '{clean}' not found"));
                }
                guard.jira_active_site_id = Some(clean.to_owned());
                guard.jira_selected_site_id = Some(clean.to_owned());
            }
            self.save_locked(&guard)?;
        }
        self.jira_read_status()
    }

    pub async fn jira_test_connection(&self, site_id: Option<&str>) -> Result<Value, String> {
        let site = match self.resolve_single_jira_site(site_id) {
            Ok(s) => s,
            Err(e) => return Ok(json!({ "ok": false, "error": e })),
        };
        let url = format!("{}/myself", site.rest_prefix());
        let (status, body) = match self.jira_request_json(&site, Method::GET, &url, None).await {
            Ok(res) => res,
            Err(e) => return Ok(json!({ "ok": false, "error": e })),
        };
        if !status.is_success() {
            return Ok(json!({
                "ok": false,
                "error": extract_jira_error(status, &body),
            }));
        }
        let viewer = parse_jira_user(&body).unwrap_or_else(|| site.viewer_json());
        Ok(json!({
            "ok": true,
            "viewer": viewer,
        }))
    }

    pub async fn jira_list_projects(&self, site_id: Option<&str>) -> Result<Value, String> {
        let sites = self.resolve_jira_sites(site_id)?;
        let mut all_projects = Vec::new();
        for site in sites {
            let search_url = if site.auth_type == "server" {
                format!("{}/project", site.rest_prefix())
            } else {
                format!("{}/project/search?maxResults=100", site.rest_prefix())
            };
            let (status, body) = self
                .jira_request_json(&site, Method::GET, &search_url, None)
                .await?;
            let items = if status.is_success() {
                body.get("values")
                    .and_then(Value::as_array)
                    .or_else(|| body.as_array())
                    .cloned()
                    .unwrap_or_default()
            } else {
                Vec::new()
            };
            let site_name = site.site_name();
            for item in items {
                let id = item
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let key = item
                    .get("key")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let name = item
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or(&key)
                    .to_owned();
                if key.is_empty() {
                    continue;
                }
                all_projects.push(json!({
                    "id": id,
                    "key": key,
                    "name": name,
                    "siteId": site.id,
                    "siteName": site_name,
                }));
            }
        }
        Ok(Value::Array(all_projects))
    }

    async fn jira_search_on_site(
        &self,
        site: &StoredJiraSite,
        jql: &str,
        limit: u32,
    ) -> Result<Vec<Value>, String> {
        let max_results = limit.clamp(1, 100);
        let fields = json!([
            "summary",
            "description",
            "project",
            "issuetype",
            "status",
            "labels",
            "assignee",
            "reporter",
            "priority",
            "parent",
            "updated",
            "created",
            "timeoriginalestimate",
            "timeestimate",
            "customfield_10016",
            "customfield_10020"
        ]);
        let payload = json!({
            "jql": jql,
            "maxResults": max_results,
            "fields": fields,
        });

        let primary_url = if site.auth_type == "server" {
            format!("{}/search", site.rest_prefix())
        } else {
            format!("{}/search/jql", site.rest_prefix())
        };
        let (mut status, mut body) = self
            .jira_request_json(site, Method::POST, &primary_url, Some(&payload))
            .await?;

        if !status.is_success() && site.auth_type != "server" && status == StatusCode::NOT_FOUND {
            let fallback_url = format!("{}/search", site.rest_prefix());
            let fallback = self
                .jira_request_json(site, Method::POST, &fallback_url, Some(&payload))
                .await?;
            status = fallback.0;
            body = fallback.1;
        }

        if !status.is_success() {
            return Err(extract_jira_error(status, &body));
        }

        let issues = body
            .get("issues")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        Ok(issues
            .iter()
            .filter_map(|raw| map_jira_issue(raw, site))
            .collect())
    }

    pub async fn jira_search_issues(
        &self,
        jql: &str,
        limit: u32,
        site_id: Option<&str>,
    ) -> Result<Value, String> {
        let sites = self.resolve_jira_sites(site_id)?;
        if sites.is_empty() {
            return Ok(Value::Array(Vec::new()));
        }
        let mut results = Vec::new();
        for site in sites {
            let mut site_issues = self.jira_search_on_site(&site, jql, limit).await?;
            results.append(&mut site_issues);
        }
        Ok(Value::Array(results))
    }

    pub async fn jira_list_issues(
        &self,
        filter: &str,
        statuses: &[String],
        current_sprint: bool,
        limit: u32,
        site_id: Option<&str>,
    ) -> Result<Value, String> {
        let sites = self.resolve_jira_sites(site_id)?;
        if sites.is_empty() {
            return Ok(Value::Array(Vec::new()));
        }
        let jql_primary = build_jira_preset_jql(filter, statuses, current_sprint, false);
        let jql_fallback = build_jira_preset_jql(filter, statuses, current_sprint, true);
        let mut results = Vec::new();
        for site in sites {
            match self.jira_search_on_site(&site, &jql_primary, limit).await {
                Ok(mut items) => results.append(&mut items),
                Err(err) if err.contains("statusCategory") => {
                    let mut items = self
                        .jira_search_on_site(&site, &jql_fallback, limit)
                        .await?;
                    results.append(&mut items);
                }
                Err(err) => return Err(err),
            }
        }
        Ok(Value::Array(results))
    }

    pub async fn jira_get_issue(
        &self,
        key: &str,
        site_id: Option<&str>,
        summary_only: bool,
    ) -> Result<Value, String> {
        let clean_key = validate_jira_key(key)?;
        let site = match self.resolve_single_jira_site(site_id) {
            Ok(s) => s,
            Err(_) => return Ok(Value::Null),
        };
        let encoded_key = percent_encode_segment(&clean_key);
        let url = if summary_only {
            format!(
                "{}/issue/{encoded_key}?fields=summary,status,issuetype,project,priority,assignee,labels,created,updated",
                site.rest_prefix()
            )
        } else {
            format!("{}/issue/{encoded_key}", site.rest_prefix())
        };
        let (status, body) = self
            .jira_request_json(&site, Method::GET, &url, None)
            .await?;
        if status == StatusCode::NOT_FOUND {
            return Ok(Value::Null);
        }
        if !status.is_success() {
            return Err(extract_jira_error(status, &body));
        }
        Ok(map_jira_issue(&body, &site).unwrap_or(Value::Null))
    }

    pub async fn jira_issue_comments(
        &self,
        key: &str,
        site_id: Option<&str>,
    ) -> Result<Value, String> {
        let clean_key = validate_jira_key(key)?;
        let site = match self.resolve_single_jira_site(site_id) {
            Ok(s) => s,
            Err(_) => return Ok(Value::Array(Vec::new())),
        };
        let encoded_key = percent_encode_segment(&clean_key);
        let url = format!("{}/issue/{encoded_key}/comment", site.rest_prefix());
        let (status, body) = self
            .jira_request_json(&site, Method::GET, &url, None)
            .await?;
        if !status.is_success() {
            return Err(extract_jira_error(status, &body));
        }
        let raw_comments = body
            .get("comments")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mapped: Vec<Value> = raw_comments
            .iter()
            .map(|c| {
                let id = c.get("id").and_then(Value::as_str).unwrap_or("").to_owned();
                let comment_body = c.get("body").map(jira_body_to_text).unwrap_or_default();
                let created_at = c
                    .get("created")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let updated_at = c
                    .get("updated")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                let user = c.get("author").and_then(parse_jira_user);
                let mut obj = Map::new();
                obj.insert("id".to_owned(), Value::String(id));
                obj.insert("body".to_owned(), Value::String(comment_body));
                obj.insert("createdAt".to_owned(), Value::String(created_at));
                if let Some(u) = updated_at {
                    obj.insert("updatedAt".to_owned(), Value::String(u));
                }
                if let Some(usr) = user {
                    obj.insert("user".to_owned(), usr);
                }
                Value::Object(obj)
            })
            .collect();
        Ok(Value::Array(mapped))
    }

    pub async fn jira_create_issue(&self, params: &Value) -> Result<Value, String> {
        let site_id = opt_str(params, &["siteId"]);
        let site = match self.resolve_single_jira_site(site_id) {
            Ok(s) => s,
            Err(e) => return Ok(json!({ "ok": false, "error": e })),
        };
        let project_id = opt_str(params, &["projectId", "projectKey"])
            .unwrap_or("")
            .trim();
        let issue_type_id = opt_str(params, &["issueTypeId"]).unwrap_or("").trim();
        let title = opt_str(params, &["title", "summary"]).unwrap_or("").trim();
        if project_id.is_empty() || title.is_empty() {
            return Ok(json!({ "ok": false, "error": "projectId and title are required." }));
        }

        let mut fields = Map::new();
        if project_id.chars().all(|c| c.is_ascii_digit()) {
            fields.insert("project".to_owned(), json!({ "id": project_id }));
        } else {
            fields.insert("project".to_owned(), json!({ "key": project_id }));
        }
        if !issue_type_id.is_empty() {
            if issue_type_id.chars().all(|c| c.is_ascii_digit()) {
                fields.insert("issuetype".to_owned(), json!({ "id": issue_type_id }));
            } else {
                fields.insert("issuetype".to_owned(), json!({ "name": issue_type_id }));
            }
        }
        fields.insert("summary".to_owned(), Value::String(title.to_owned()));

        if let Some(desc) = opt_str(params, &["description", "descriptionMd"])
            && !desc.trim().is_empty()
        {
            if site.auth_type == "server" {
                fields.insert("description".to_owned(), Value::String(desc.to_owned()));
            } else {
                fields.insert("description".to_owned(), text_to_adf(desc));
            }
        }

        let user_field_keys: HashSet<String> = params
            .get("userFieldKeys")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .unwrap_or_default();

        if let Some(custom) = params.get("customFields").and_then(Value::as_object) {
            for (k, v) in custom {
                if user_field_keys.contains(k)
                    && let Some(uid) = v.as_str()
                {
                    if site.auth_type == "server" {
                        fields.insert(k.clone(), json!({ "name": uid }));
                    } else {
                        fields.insert(k.clone(), json!({ "accountId": uid }));
                    }
                    continue;
                }
                fields.insert(k.clone(), v.clone());
            }
        }

        let url = format!("{}/issue", site.rest_prefix());
        let payload = json!({ "fields": fields });
        let (status, body) = match self
            .jira_request_json(&site, Method::POST, &url, Some(&payload))
            .await
        {
            Ok(res) => res,
            Err(e) => return Ok(json!({ "ok": false, "error": e })),
        };
        if !status.is_success() {
            return Ok(json!({
                "ok": false,
                "error": extract_jira_error(status, &body),
            }));
        }

        let id = body
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let key = body
            .get("key")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let browse_url = format!("{}/browse/{}", site.site_url.trim_end_matches('/'), key);
        Ok(json!({
            "ok": true,
            "id": id,
            "key": key,
            "url": browse_url,
        }))
    }

    pub async fn jira_update_issue(&self, params: &Value) -> Result<Value, String> {
        let key = match opt_str(params, &["key"]) {
            Some(k) => match validate_jira_key(k) {
                Ok(v) => v,
                Err(e) => return Ok(json!({ "ok": false, "error": e })),
            },
            None => return Ok(json!({ "ok": false, "error": "key is required." })),
        };
        let site_id = opt_str(params, &["siteId"]);
        let site = match self.resolve_single_jira_site(site_id) {
            Ok(s) => s,
            Err(e) => return Ok(json!({ "ok": false, "error": e })),
        };
        let updates = params.get("updates").unwrap_or(params);
        let encoded_key = percent_encode_segment(&key);

        let mut fields = Map::new();
        let mut update_ops = Map::new();

        if let Some(title) = updates.get("title").and_then(Value::as_str) {
            fields.insert("summary".to_owned(), Value::String(title.to_owned()));
        }
        if let Some(labels) = updates.get("labels").and_then(Value::as_array) {
            fields.insert("labels".to_owned(), Value::Array(labels.clone()));
        }
        if let Some(label_ops) = updates.get("labelOperations").and_then(Value::as_object) {
            let mut ops = Vec::new();
            if let Some(adds) = label_ops.get("add").and_then(Value::as_array) {
                for l in adds.iter().filter_map(Value::as_str) {
                    ops.push(json!({ "add": l }));
                }
            }
            if let Some(removes) = label_ops.get("remove").and_then(Value::as_array) {
                for l in removes.iter().filter_map(Value::as_str) {
                    ops.push(json!({ "remove": l }));
                }
            }
            if !ops.is_empty() {
                update_ops.insert("labels".to_owned(), Value::Array(ops));
            }
        }
        if let Some(assignee_val) = updates.get("assigneeAccountId") {
            if assignee_val.is_null() {
                fields.insert("assignee".to_owned(), Value::Null);
            } else if let Some(aid) = assignee_val.as_str() {
                if site.auth_type == "server" {
                    fields.insert("assignee".to_owned(), json!({ "name": aid }));
                } else {
                    fields.insert("assignee".to_owned(), json!({ "accountId": aid }));
                }
            }
        }
        if let Some(prio_val) = updates.get("priorityId") {
            if prio_val.is_null() {
                fields.insert("priority".to_owned(), Value::Null);
            } else if let Some(pid) = prio_val.as_str() {
                fields.insert("priority".to_owned(), json!({ "id": pid }));
            }
        }

        if !fields.is_empty() || !update_ops.is_empty() {
            let mut payload = Map::new();
            if !fields.is_empty() {
                payload.insert("fields".to_owned(), Value::Object(fields));
            }
            if !update_ops.is_empty() {
                payload.insert("update".to_owned(), Value::Object(update_ops));
            }
            let url = format!("{}/issue/{encoded_key}", site.rest_prefix());
            let (status, body) = match self
                .jira_request_json(&site, Method::PUT, &url, Some(&Value::Object(payload)))
                .await
            {
                Ok(res) => res,
                Err(e) => return Ok(json!({ "ok": false, "error": e })),
            };
            if !status.is_success() {
                return Ok(json!({
                    "ok": false,
                    "error": extract_jira_error(status, &body),
                }));
            }
        }

        if let Some(tid) = updates.get("transitionId").and_then(Value::as_str)
            && !tid.trim().is_empty()
        {
            let mut trans_payload = Map::new();
            trans_payload.insert("transition".to_owned(), json!({ "id": tid.trim() }));
            if let Some(tf) = updates.get("transitionFields").and_then(Value::as_object)
                && !tf.is_empty()
            {
                trans_payload.insert("fields".to_owned(), Value::Object(tf.clone()));
            }
            if let Some(comment) = updates.get("transitionComment").and_then(Value::as_str)
                && !comment.trim().is_empty()
            {
                let body_val = if site.auth_type == "server" {
                    Value::String(comment.to_owned())
                } else {
                    text_to_adf(comment)
                };
                trans_payload.insert(
                    "update".to_owned(),
                    json!({ "comment": [{ "add": { "body": body_val } }] }),
                );
            }
            let url = format!("{}/issue/{encoded_key}/transitions", site.rest_prefix());
            let (status, body) = match self
                .jira_request_json(
                    &site,
                    Method::POST,
                    &url,
                    Some(&Value::Object(trans_payload)),
                )
                .await
            {
                Ok(res) => res,
                Err(e) => return Ok(json!({ "ok": false, "error": e })),
            };
            if !status.is_success() {
                return Ok(json!({
                    "ok": false,
                    "error": extract_jira_error(status, &body),
                }));
            }
        }

        Ok(json!({ "ok": true }))
    }

    pub async fn jira_add_issue_comment(
        &self,
        key: &str,
        comment_body: &str,
        site_id: Option<&str>,
    ) -> Result<Value, String> {
        let clean_key = match validate_jira_key(key) {
            Ok(v) => v,
            Err(e) => return Ok(json!({ "ok": false, "error": e })),
        };
        if comment_body.trim().is_empty() {
            return Ok(json!({ "ok": false, "error": "Comment body is required." }));
        }
        let site = match self.resolve_single_jira_site(site_id) {
            Ok(s) => s,
            Err(e) => return Ok(json!({ "ok": false, "error": e })),
        };
        let encoded_key = percent_encode_segment(&clean_key);
        let url = format!("{}/issue/{encoded_key}/comment", site.rest_prefix());
        let payload = if site.auth_type == "server" {
            json!({ "body": comment_body })
        } else {
            json!({ "body": text_to_adf(comment_body) })
        };
        let (status, body) = match self
            .jira_request_json(&site, Method::POST, &url, Some(&payload))
            .await
        {
            Ok(res) => res,
            Err(e) => return Ok(json!({ "ok": false, "error": e })),
        };
        if !status.is_success() {
            return Ok(json!({
                "ok": false,
                "error": extract_jira_error(status, &body),
            }));
        }
        let id = body
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        Ok(json!({ "ok": true, "id": id }))
    }

    pub async fn jira_list_transitions(
        &self,
        key: &str,
        site_id: Option<&str>,
    ) -> Result<Value, String> {
        let clean_key = validate_jira_key(key)?;
        let site = match self.resolve_single_jira_site(site_id) {
            Ok(s) => s,
            Err(_) => return Ok(Value::Array(Vec::new())),
        };
        let encoded_key = percent_encode_segment(&clean_key);
        let url = format!(
            "{}/issue/{encoded_key}/transitions?expand=transitions.fields",
            site.rest_prefix()
        );
        let (status, body) = self
            .jira_request_json(&site, Method::GET, &url, None)
            .await?;
        if !status.is_success() {
            return Err(extract_jira_error(status, &body));
        }
        let items = body
            .get("transitions")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mapped: Vec<Value> = items
            .iter()
            .map(|t| {
                let id = t.get("id").and_then(Value::as_str).unwrap_or("").to_owned();
                let name = t
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let to = t
                    .get("to")
                    .map(parse_jira_status)
                    .unwrap_or_else(default_jira_status);
                let fields = t
                    .get("fields")
                    .and_then(Value::as_object)
                    .map(parse_jira_create_fields_map)
                    .unwrap_or_default();
                let mut obj = Map::new();
                obj.insert("id".to_owned(), Value::String(id));
                obj.insert("name".to_owned(), Value::String(name));
                obj.insert("to".to_owned(), to);
                if !fields.is_empty() {
                    obj.insert("fields".to_owned(), Value::Array(fields));
                }
                Value::Object(obj)
            })
            .collect();
        Ok(Value::Array(mapped))
    }

    pub async fn jira_list_issue_types(
        &self,
        project_id_or_key: &str,
        site_id: Option<&str>,
    ) -> Result<Value, String> {
        let site = match self.resolve_single_jira_site(site_id) {
            Ok(s) => s,
            Err(_) => return Ok(Value::Array(Vec::new())),
        };
        let encoded_proj = percent_encode_segment(project_id_or_key.trim());
        let url = format!(
            "{}/issue/createmeta/{encoded_proj}/issuetypes",
            site.rest_prefix()
        );
        let (status, body) = self
            .jira_request_json(&site, Method::GET, &url, None)
            .await?;
        let raw_list = if status.is_success() {
            body.get("issueTypes")
                .or_else(|| body.get("values"))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
        } else {
            let fallback_url = format!("{}/project/{encoded_proj}", site.rest_prefix());
            let (fb_status, fb_body) = self
                .jira_request_json(&site, Method::GET, &fallback_url, None)
                .await?;
            if fb_status.is_success() {
                fb_body
                    .get("issueTypes")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default()
            } else {
                Vec::new()
            }
        };

        let mapped: Vec<Value> = raw_list
            .iter()
            .map(|it| {
                let mut obj = Map::new();
                obj.insert(
                    "id".to_owned(),
                    Value::String(
                        it.get("id")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_owned(),
                    ),
                );
                obj.insert(
                    "name".to_owned(),
                    Value::String(
                        it.get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_owned(),
                    ),
                );
                if let Some(d) = it.get("description").and_then(Value::as_str) {
                    obj.insert("description".to_owned(), Value::String(d.to_owned()));
                }
                if let Some(icon) = it.get("iconUrl").and_then(Value::as_str) {
                    obj.insert("iconUrl".to_owned(), Value::String(icon.to_owned()));
                }
                if let Some(sub) = it.get("subtask").and_then(Value::as_bool) {
                    obj.insert("subtask".to_owned(), Value::Bool(sub));
                }
                Value::Object(obj)
            })
            .collect();
        Ok(Value::Array(mapped))
    }

    pub async fn jira_list_priorities(&self, site_id: Option<&str>) -> Result<Value, String> {
        let site = match self.resolve_single_jira_site(site_id) {
            Ok(s) => s,
            Err(_) => return Ok(Value::Array(Vec::new())),
        };
        let url = format!("{}/priority", site.rest_prefix());
        let (status, body) = self
            .jira_request_json(&site, Method::GET, &url, None)
            .await?;
        if !status.is_success() {
            return Err(extract_jira_error(status, &body));
        }
        let items = body.as_array().cloned().unwrap_or_default();
        let mapped: Vec<Value> = items
            .iter()
            .map(|p| {
                let mut obj = Map::new();
                obj.insert(
                    "id".to_owned(),
                    Value::String(p.get("id").and_then(Value::as_str).unwrap_or("").to_owned()),
                );
                obj.insert(
                    "name".to_owned(),
                    Value::String(
                        p.get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_owned(),
                    ),
                );
                if let Some(icon) = p.get("iconUrl").and_then(Value::as_str) {
                    obj.insert("iconUrl".to_owned(), Value::String(icon.to_owned()));
                }
                Value::Object(obj)
            })
            .collect();
        Ok(Value::Array(mapped))
    }

    pub async fn jira_list_assignable_users(
        &self,
        issue_key: Option<&str>,
        project_key: Option<&str>,
        query: Option<&str>,
        site_id: Option<&str>,
    ) -> Result<Value, String> {
        let site = match self.resolve_single_jira_site(site_id) {
            Ok(s) => s,
            Err(_) => return Ok(Value::Array(Vec::new())),
        };
        let mut qs = Vec::new();
        if let Some(k) = issue_key.map(str::trim).filter(|s| !s.is_empty()) {
            qs.push(format!("issueKey={}", percent_encode_query(k)));
        }
        if let Some(p) = project_key.map(str::trim).filter(|s| !s.is_empty()) {
            qs.push(format!("project={}", percent_encode_query(p)));
        }
        if let Some(q) = query.map(str::trim).filter(|s| !s.is_empty()) {
            let param_name = if site.auth_type == "server" {
                "username"
            } else {
                "query"
            };
            qs.push(format!("{param_name}={}", percent_encode_query(q)));
        }
        qs.push("maxResults=50".to_owned());
        let url = format!(
            "{}/user/assignable/search?{}",
            site.rest_prefix(),
            qs.join("&")
        );
        let (status, body) = self
            .jira_request_json(&site, Method::GET, &url, None)
            .await?;
        if !status.is_success() {
            return Err(extract_jira_error(status, &body));
        }
        let users: Vec<Value> = body
            .as_array()
            .map(|arr| arr.iter().filter_map(parse_jira_user).collect())
            .unwrap_or_default();
        Ok(Value::Array(users))
    }

    pub async fn jira_search_users(
        &self,
        query: Option<&str>,
        site_id: Option<&str>,
    ) -> Result<Value, String> {
        let site = match self.resolve_single_jira_site(site_id) {
            Ok(s) => s,
            Err(_) => return Ok(Value::Array(Vec::new())),
        };
        let q = query.unwrap_or("").trim();
        let param_name = if site.auth_type == "server" {
            "username"
        } else {
            "query"
        };
        let url = format!(
            "{}/user/search?{param_name}={}&maxResults=50",
            site.rest_prefix(),
            percent_encode_query(q)
        );
        let (status, body) = self
            .jira_request_json(&site, Method::GET, &url, None)
            .await?;
        if !status.is_success() {
            return Err(extract_jira_error(status, &body));
        }
        let users: Vec<Value> = body
            .as_array()
            .map(|arr| arr.iter().filter_map(parse_jira_user).collect())
            .unwrap_or_default();
        Ok(Value::Array(users))
    }

    pub async fn jira_list_create_fields(
        &self,
        project_id_or_key: &str,
        issue_type_id: &str,
        site_id: Option<&str>,
    ) -> Result<Value, String> {
        let site = match self.resolve_single_jira_site(site_id) {
            Ok(s) => s,
            Err(_) => return Ok(Value::Array(Vec::new())),
        };
        let encoded_proj = percent_encode_segment(project_id_or_key.trim());
        let encoded_type = percent_encode_segment(issue_type_id.trim());
        let url = format!(
            "{}/issue/createmeta/{encoded_proj}/issuetypes/{encoded_type}?maxResults=100",
            site.rest_prefix()
        );
        let (status, body) = self
            .jira_request_json(&site, Method::GET, &url, None)
            .await?;
        if !status.is_success() {
            return Ok(Value::Array(Vec::new()));
        }
        let raw_fields = body
            .get("fields")
            .or_else(|| body.get("values"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mapped: Vec<Value> = raw_fields
            .iter()
            .filter_map(parse_jira_create_field_entry)
            .collect();
        Ok(Value::Array(mapped))
    }

    pub async fn jira_list_favourite_filters(
        &self,
        site_id: Option<&str>,
    ) -> Result<Value, String> {
        let site = match self.resolve_single_jira_site(site_id) {
            Ok(s) => s,
            Err(_) => return Ok(json!({ "filters": [], "truncated": false })),
        };
        let url = format!("{}/filter/favourite", site.rest_prefix());
        let (status, body) = self
            .jira_request_json(&site, Method::GET, &url, None)
            .await?;
        if !status.is_success() {
            return Err(extract_jira_error(status, &body));
        }
        let items = body.as_array().cloned().unwrap_or_default();
        let mut filters = Vec::new();
        let mut seen = HashSet::new();
        let mut truncated = false;
        for item in items {
            let id = item
                .get("id")
                .and_then(|v| {
                    v.as_str()
                        .map(str::trim)
                        .map(ToOwned::to_owned)
                        .or_else(|| v.as_u64().map(|n| n.to_string()))
                })
                .unwrap_or_default();
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_owned();
            let jql = item
                .get("jql")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_owned();
            if id.is_empty() || name.is_empty() || jql.is_empty() || !seen.insert(id.clone()) {
                continue;
            }
            if filters.len() >= MAX_JIRA_FAVOURITE_FILTERS {
                truncated = true;
                break;
            }
            filters.push(json!({
                "id": id,
                "name": name,
                "jql": jql,
                "siteId": site.id,
            }));
        }
        Ok(json!({
            "filters": filters,
            "truncated": truncated,
        }))
    }

    pub async fn jira_get_project_status_order(
        &self,
        project_key: &str,
        site_id: Option<&str>,
    ) -> Result<Value, String> {
        let site = match self.resolve_single_jira_site(site_id) {
            Ok(s) => s,
            Err(_) => return Ok(json!({ "statusIdsByColumn": [], "columns": [] })),
        };
        let encoded = percent_encode_segment(project_key.trim());
        let url = format!("{}/project/{encoded}/statuses", site.rest_prefix());
        let (status, body) = self
            .jira_request_json(&site, Method::GET, &url, None)
            .await?;
        if !status.is_success() {
            return Ok(json!({ "statusIdsByColumn": [], "columns": [] }));
        }
        let mut by_category: BTreeMap<&'static str, Vec<String>> = BTreeMap::new();
        by_category.insert("new", Vec::new());
        by_category.insert("indeterminate", Vec::new());
        by_category.insert("done", Vec::new());
        let mut seen = HashSet::new();

        if let Some(issue_types) = body.as_array() {
            for it in issue_types {
                if let Some(statuses) = it.get("statuses").and_then(Value::as_array) {
                    for st in statuses {
                        let Some(id) = st.get("id").and_then(Value::as_str) else {
                            continue;
                        };
                        if !seen.insert(id.to_owned()) {
                            continue;
                        }
                        let cat_key = st
                            .get("statusCategory")
                            .and_then(|c| c.get("key"))
                            .and_then(Value::as_str)
                            .unwrap_or("indeterminate");
                        let bucket = match cat_key {
                            "new" => "new",
                            "done" => "done",
                            _ => "indeterminate",
                        };
                        if let Some(vec) = by_category.get_mut(bucket) {
                            vec.push(id.to_owned());
                        }
                    }
                }
            }
        }

        let order = [
            ("To Do", "new"),
            ("In Progress", "indeterminate"),
            ("Done", "done"),
        ];
        let mut status_ids_by_column = Vec::new();
        let mut columns = Vec::new();
        for (col_name, key) in order {
            let ids = by_category.remove(key).unwrap_or_default();
            if !ids.is_empty() {
                status_ids_by_column.push(ids.clone());
                columns.push(json!({
                    "name": col_name,
                    "statusIds": ids,
                }));
            }
        }

        Ok(json!({
            "statusIdsByColumn": status_ids_by_column,
            "columns": columns,
        }))
    }

    pub fn jira_generate_issue_summary(&self, params: &Value) -> Result<Value, String> {
        let request_id = opt_str(params, &["requestId"]).unwrap_or("").trim();
        if !request_id.is_empty()
            && let Ok(mut canceled) = self.canceled_summary_requests.lock()
            && canceled.remove(request_id)
        {
            return Ok(json!({
                "success": false,
                "canceled": true,
                "error": "Summary generation canceled.",
            }));
        }

        let description = opt_str(params, &["description"]).unwrap_or("");
        let summary = synthesize_issue_summary(description);
        if summary.is_empty() {
            return Ok(json!({
                "success": false,
                "error": "Enter a description before generating a Jira summary.",
            }));
        }

        Ok(json!({
            "success": true,
            "summary": summary,
            "agentLabel": "Harpia Local",
        }))
    }

    pub fn jira_cancel_generate_issue_summary(&self, request_id: &str) -> Result<Value, String> {
        let clean = request_id.trim();
        if !clean.is_empty()
            && let Ok(mut canceled) = self.canceled_summary_requests.lock()
        {
            if canceled.len() > 256 {
                canceled.clear();
            }
            canceled.insert(clean.to_owned());
        }
        Ok(json!({ "ok": true }))
    }

    // -----------------------------------------------------------------------
    // Persisted Jira Quick & Saved Filters
    // -----------------------------------------------------------------------

    pub fn jira_get_quick_filters(&self) -> Result<Value, String> {
        let guard = self
            .state
            .lock()
            .map_err(|_| "trackers lock poisoned".to_owned())?;
        Ok(json!({
            "statuses": guard.jira_quick_filters,
            "filters": guard.jira_quick_filters,
        }))
    }

    pub fn jira_set_quick_filters(&self, params: &Value) -> Result<Value, String> {
        let raw_list = params
            .get("statuses")
            .or_else(|| params.get("filters"))
            .and_then(Value::as_array);
        let mut normalized = Vec::new();
        let mut seen = HashSet::new();
        if let Some(arr) = raw_list {
            for item in arr {
                if let Some(s) = item.as_str() {
                    let trimmed = s.trim();
                    if !trimmed.is_empty()
                        && trimmed.len() <= MAX_JIRA_STATUS_NAME_LEN
                        && seen.insert(trimmed.to_owned())
                    {
                        normalized.push(trimmed.to_owned());
                        if normalized.len() >= MAX_JIRA_QUICK_FILTERS {
                            break;
                        }
                    }
                }
            }
        }
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "trackers lock poisoned".to_owned())?;
        guard.jira_quick_filters = normalized.clone();
        self.save_locked(&guard)?;
        Ok(json!({
            "statuses": normalized,
            "filters": guard.jira_quick_filters,
        }))
    }

    pub fn jira_get_saved_filters(&self) -> Result<Value, String> {
        let guard = self
            .state
            .lock()
            .map_err(|_| "trackers lock poisoned".to_owned())?;
        Ok(json!({
            "filters": guard.jira_saved_filters.filters,
            "activeFilterId": guard.jira_saved_filters.active_filter_id,
        }))
    }

    pub fn jira_mutate_saved_filters(&self, mutation: &Value) -> Result<Value, String> {
        let kind = mutation
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "trackers lock poisoned".to_owned())?;

        match kind {
            "select" => {
                let id_opt = mutation
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);
                if let Some(ref id) = id_opt
                    && !guard.jira_saved_filters.filters.iter().any(|f| f.id == *id)
                {
                    return Err("Saved Jira filter no longer exists.".to_owned());
                }
                guard.jira_saved_filters.active_filter_id = id_opt;
            }
            "delete" => {
                let id = mutation
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                guard.jira_saved_filters.filters.retain(|f| f.id != id);
                if guard.jira_saved_filters.active_filter_id.as_deref() == Some(id) {
                    guard.jira_saved_filters.active_filter_id = None;
                }
            }
            "save" => {
                let filter_val = mutation
                    .get("filter")
                    .ok_or_else(|| "Invalid saved Jira filter.".to_owned())?;
                let id = filter_val
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && s.len() <= MAX_JIRA_SAVED_FILTER_ID_LEN)
                    .ok_or_else(|| "Invalid saved Jira filter.".to_owned())?
                    .to_owned();
                let name = filter_val
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && s.len() <= MAX_JIRA_SAVED_FILTER_NAME_LEN)
                    .ok_or_else(|| "Invalid saved Jira filter.".to_owned())?
                    .to_owned();
                let jql = filter_val
                    .get("jql")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && s.len() <= MAX_JIRA_SAVED_FILTER_JQL_BYTES)
                    .ok_or_else(|| "Invalid saved Jira filter.".to_owned())?
                    .to_owned();

                if guard
                    .jira_saved_filters
                    .filters
                    .iter()
                    .any(|existing| existing.id != id && existing.name.eq_ignore_ascii_case(&name))
                {
                    return Err("A saved filter with this name already exists.".to_owned());
                }
                if let Some(pos) = guard
                    .jira_saved_filters
                    .filters
                    .iter()
                    .position(|existing| existing.id == id)
                {
                    guard.jira_saved_filters.filters[pos] = JiraSavedFilterRecord { id, name, jql };
                } else {
                    if guard.jira_saved_filters.filters.len() >= MAX_JIRA_SAVED_FILTERS {
                        return Err("Saved Jira filter limit reached.".to_owned());
                    }
                    guard
                        .jira_saved_filters
                        .filters
                        .push(JiraSavedFilterRecord { id, name, jql });
                }
            }
            _ => {
                return Err(format!("Unknown Jira saved filter mutation kind '{kind}'"));
            }
        }

        self.save_locked(&guard)?;
        Ok(json!({
            "filters": guard.jira_saved_filters.filters,
            "activeFilterId": guard.jira_saved_filters.active_filter_id,
        }))
    }

    // -----------------------------------------------------------------------
    // GitLab CLI (`glab`) + REST API v4
    // -----------------------------------------------------------------------

    fn resolve_gitlab_auth(
        &self,
        host_hint: Option<&str>,
    ) -> Result<Option<(String, Zeroizing<String>)>, String> {
        let guard = self
            .state
            .lock()
            .map_err(|_| "trackers lock poisoned".to_owned())?;
        if let Some(ref cred) = guard.gitlab {
            let token = self.unseal_secret(&cred.sealed_token)?;
            let base = if let Some(h) = host_hint.map(str::trim).filter(|s| !s.is_empty()) {
                normalize_gitlab_base_url(h)?
            } else {
                cred.base_url.clone()
            };
            return Ok(Some((base, token)));
        }
        drop(guard);

        for env_key in ["GITLAB_TOKEN", "GLAB_TOKEN"] {
            if let Ok(val) = std::env::var(env_key) {
                let trimmed = val.trim();
                if !trimmed.is_empty() {
                    let base = match host_hint.map(str::trim).filter(|s| !s.is_empty()) {
                        Some(h) => normalize_gitlab_base_url(h)?,
                        None => "https://gitlab.com".to_owned(),
                    };
                    return Ok(Some((base, Zeroizing::new(trimmed.to_owned()))));
                }
            }
        }
        Ok(None)
    }

    async fn gitlab_request(
        &self,
        method: Method,
        base_url: &str,
        path_and_query: &str,
        token: Option<&str>,
        body: Option<&Value>,
    ) -> Result<(StatusCode, HeaderMap, Value), String> {
        let url = format!(
            "{}/api/v4/{}",
            base_url.trim_end_matches('/'),
            path_and_query.trim_start_matches('/')
        );
        let mut req = self
            .http
            .request(method, &url)
            .header(ACCEPT, HeaderValue::from_static("application/json"));
        if let Some(tok) = token {
            req = req.header("PRIVATE-TOKEN", tok);
        }
        if let Some(payload) = body {
            req = req
                .header(CONTENT_TYPE, HeaderValue::from_static("application/json"))
                .json(payload);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| format!("GitLab HTTP request failed: {e}"))?;
        let status = resp.status();
        let headers = resp.headers().clone();
        let text = resp
            .text()
            .await
            .map_err(|e| format!("failed reading GitLab response: {e}"))?;
        let parsed = if text.trim().is_empty() {
            Value::Null
        } else {
            serde_json::from_str::<Value>(&text).unwrap_or(Value::String(text))
        };
        Ok((status, headers, parsed))
    }

    pub async fn gitlab_connect(&self, params: &Value) -> Result<Value, String> {
        let host_or_url = opt_str(params, &["baseUrl", "host"]).unwrap_or("https://gitlab.com");
        let base_url = match normalize_gitlab_base_url(host_or_url) {
            Ok(u) => u,
            Err(e) => return Ok(json!({ "ok": false, "error": e })),
        };
        let token = Zeroizing::new(
            opt_str(params, &["token", "accessToken", "apiToken"])
                .unwrap_or("")
                .trim()
                .to_owned(),
        );
        if token.is_empty() {
            return Ok(json!({ "ok": false, "error": "GitLab access token is required." }));
        }
        let (status, _, body) = match self
            .gitlab_request(Method::GET, &base_url, "user", Some(token.as_str()), None)
            .await
        {
            Ok(res) => res,
            Err(e) => return Ok(json!({ "ok": false, "error": e })),
        };
        if !status.is_success() {
            return Ok(json!({
                "ok": false,
                "error": format!("GitLab authentication failed (HTTP {})", status.as_u16()),
            }));
        }
        let username = body
            .get("username")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let email = body
            .get("email")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let host = extract_host_from_url(&base_url).unwrap_or_else(|| "gitlab.com".to_owned());
        let sealed = self.seal_secret(token.as_str())?;
        {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| "trackers lock poisoned".to_owned())?;
            guard.gitlab = Some(StoredGitLabCredential {
                host: host.clone(),
                base_url,
                username: username.clone(),
                email: email.clone(),
                sealed_token: sealed,
                updated_at_ms: now_ms(),
            });
            self.save_locked(&guard)?;
        }
        Ok(json!({
            "ok": true,
            "viewer": { "username": username, "email": email },
            "host": host,
        }))
    }

    pub fn gitlab_disconnect(&self) -> Result<Value, String> {
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "trackers lock poisoned".to_owned())?;
        guard.gitlab = None;
        self.save_locked(&guard)?;
        Ok(json!({ "ok": true }))
    }

    pub async fn gitlab_status(&self) -> Result<Value, String> {
        let glab_available = check_cli_available("glab").await;
        let env_token = if std::env::var("GITLAB_TOKEN")
            .ok()
            .is_some_and(|v| !v.trim().is_empty())
        {
            Some("GITLAB_TOKEN")
        } else if std::env::var("GLAB_TOKEN")
            .ok()
            .is_some_and(|v| !v.trim().is_empty())
        {
            Some("GLAB_TOKEN")
        } else {
            None
        };

        let stored = {
            let guard = self
                .state
                .lock()
                .map_err(|_| "trackers lock poisoned".to_owned())?;
            guard.gitlab.clone()
        };

        let mut hosts = Vec::new();
        let mut active_host = None;
        let mut authenticated = false;
        let mut error: Option<String> = None;

        if let Some(ref cred) = stored {
            hosts.push(cred.host.clone());
            active_host = Some(cred.host.clone());
            authenticated = true;
        } else if env_token.is_some() {
            hosts.push("gitlab.com".to_owned());
            active_host = Some("gitlab.com".to_owned());
            authenticated = true;
        } else if glab_available {
            match run_cli_command("glab", &["auth", "status"], None).await {
                Ok((0, stdout, stderr)) => {
                    authenticated = true;
                    let combined = format!("{stdout}\n{stderr}");
                    for line in combined.lines() {
                        if let Some(idx) = line.find("Logged in to ") {
                            let rest = &line[idx + "Logged in to ".len()..];
                            if let Some(host) = rest.split_whitespace().next() {
                                let h = host.trim().to_owned();
                                if !hosts.contains(&h) {
                                    hosts.push(h.clone());
                                }
                                if active_host.is_none() {
                                    active_host = Some(h);
                                }
                            }
                        }
                    }
                    if active_host.is_none() {
                        active_host = Some("gitlab.com".to_owned());
                        hosts.push("gitlab.com".to_owned());
                    }
                }
                Ok((_, _, stderr)) => {
                    let msg = stderr.trim();
                    if !msg.is_empty() {
                        error = Some(msg.to_owned());
                    }
                }
                Err(e) => {
                    error = Some(e);
                }
            }
        }

        Ok(json!({
            "connected": authenticated,
            "glabAvailable": glab_available,
            "authenticated": authenticated,
            "hosts": hosts,
            "activeHost": active_host,
            "envTokenInProcess": env_token,
            "error": error,
        }))
    }

    pub async fn gitlab_viewer(&self) -> Result<Value, String> {
        {
            let guard = self
                .state
                .lock()
                .map_err(|_| "trackers lock poisoned".to_owned())?;
            if let Some(ref cred) = guard.gitlab {
                return Ok(json!({
                    "username": cred.username,
                    "email": cred.email,
                }));
            }
        }

        if let Some((base, tok)) = self.resolve_gitlab_auth(None)?
            && let Ok((status, _, body)) = self
                .gitlab_request(Method::GET, &base, "user", Some(tok.as_str()), None)
                .await
            && status.is_success()
            && let Some(username) = body.get("username").and_then(Value::as_str)
        {
            return Ok(json!({
                "username": username,
                "email": body.get("email").and_then(Value::as_str),
            }));
        }

        if let Ok((0, stdout, _)) = run_cli_command("glab", &["api", "user"], None).await
            && let Ok(val) = serde_json::from_str::<Value>(&stdout)
            && let Some(username) = val.get("username").and_then(Value::as_str)
        {
            return Ok(json!({
                "username": username,
                "email": val.get("email").and_then(Value::as_str),
            }));
        }

        Ok(Value::Null)
    }

    pub async fn gitlab_rate_limit(&self, host: Option<&str>) -> Result<Value, String> {
        let auth = self.resolve_gitlab_auth(host)?;
        let (base_url, token_opt) = match auth {
            Some((b, t)) => (b, Some(t)),
            None => (
                match host.map(str::trim).filter(|s| !s.is_empty()) {
                    Some(h) => normalize_gitlab_base_url(h)?,
                    None => "https://gitlab.com".to_owned(),
                },
                None,
            ),
        };
        let resolved_host =
            extract_host_from_url(&base_url).unwrap_or_else(|| "gitlab.com".to_owned());

        let endpoint = if token_opt.is_some() {
            "user"
        } else {
            "version"
        };
        match self
            .gitlab_request(
                Method::GET,
                &base_url,
                endpoint,
                token_opt.as_ref().map(|t| t.as_str()),
                None,
            )
            .await
        {
            Ok((_, headers, _)) => {
                let limit = header_u64(&headers, "ratelimit-limit").unwrap_or(2000);
                let remaining = header_u64(&headers, "ratelimit-remaining").unwrap_or(limit);
                let reset_at = header_u64(&headers, "ratelimit-reset").map(|s| s * 1000);
                Ok(json!({
                    "ok": true,
                    "snapshot": {
                        "rest": {
                            "limit": limit,
                            "remaining": remaining,
                            "resetAt": reset_at,
                        },
                        "host": resolved_host,
                        "fetchedAt": now_ms(),
                    },
                    "limit": limit,
                    "remaining": remaining,
                    "resetAt": reset_at.unwrap_or(0),
                }))
            }
            Err(e) => Ok(json!({
                "ok": false,
                "error": e,
            })),
        }
    }

    async fn resolve_gitlab_project(&self, params: &Value) -> Result<(String, String), String> {
        if let Some(proj_ref) = params.get("projectRef").and_then(Value::as_object) {
            let host = proj_ref
                .get("host")
                .and_then(Value::as_str)
                .unwrap_or("gitlab.com");
            let path = proj_ref
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim_matches('/');
            if !path.is_empty() {
                return Ok((host.to_owned(), path.to_owned()));
            }
        }
        if let Some(path) = opt_str(params, &["projectPath", "path"])
            .map(|s| s.trim_matches('/'))
            .filter(|s| !s.is_empty() && s.contains('/'))
        {
            let host = opt_str(params, &["host"]).unwrap_or("gitlab.com");
            return Ok((host.to_owned(), path.to_owned()));
        }
        if let Some(repo_path) = opt_str(params, &["repoPath", "worktreePath"])
            && let Some((host, path)) = resolve_git_remote_slug(repo_path).await
        {
            return Ok((host, path));
        }
        Err("Unable to resolve GitLab project host and path".to_owned())
    }

    pub async fn gitlab_project_slug(&self, params: &Value) -> Result<Value, String> {
        match self.resolve_gitlab_project(params).await {
            Ok((host, path)) => Ok(json!({ "host": host, "path": path })),
            Err(_) => Ok(Value::Null),
        }
    }

    async fn gitlab_api_call(
        &self,
        method: Method,
        host: &str,
        api_path: &str,
        body: Option<&Value>,
    ) -> Result<(HeaderMap, Value), String> {
        let base_url = normalize_gitlab_base_url(host)?;
        if let Some((_, tok)) = self.resolve_gitlab_auth(Some(host))? {
            let (status, headers, val) = self
                .gitlab_request(method, &base_url, api_path, Some(tok.as_str()), body)
                .await?;
            if !status.is_success() {
                return Err(format!("GitLab API error (HTTP {})", status.as_u16()));
            }
            return Ok((headers, val));
        }

        // Fallback to `glab api` CLI when no PAT is stored or set in env.
        let mut args = vec![
            "api".to_owned(),
            "--hostname".to_owned(),
            host.to_owned(),
            "-X".to_owned(),
            method.as_str().to_owned(),
            api_path.to_owned(),
        ];
        if let Some(payload) = body
            && let Some(obj) = payload.as_object()
        {
            for (k, v) in obj {
                args.push("-f".to_owned());
                let val_str = match v {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                };
                args.push(format!("{k}={val_str}"));
            }
        }
        let (code, stdout, stderr) = run_cli_command("glab", &args, None).await?;
        if code != 0 {
            let msg = stderr.trim();
            return Err(if msg.is_empty() {
                format!("glab api failed with status {code}")
            } else {
                msg.to_owned()
            });
        }
        let parsed = serde_json::from_str::<Value>(&stdout).unwrap_or(Value::Null);
        Ok((HeaderMap::new(), parsed))
    }

    pub async fn gitlab_list_mrs(&self, params: &Value) -> Result<Value, String> {
        let page = params
            .get("page")
            .and_then(Value::as_u64)
            .unwrap_or(1)
            .max(1);
        let per_page = params
            .get("perPage")
            .and_then(Value::as_u64)
            .unwrap_or(20)
            .clamp(1, 100);
        let Ok((host, project_path)) = self.resolve_gitlab_project(params).await else {
            return Ok(json!({
                "items": [],
                "page": page,
                "perPage": per_page,
                "totalCount": 0,
                "totalPages": 0,
            }));
        };
        let encoded_proj = percent_encode_segment(&project_path);
        let state = opt_str(params, &["state"]).unwrap_or("opened");
        let mut qs = vec![format!("page={page}"), format!("per_page={per_page}")];
        if state != "all" {
            qs.push(format!("state={}", percent_encode_query(state)));
        }
        if let Some(q) = opt_str(params, &["query"])
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            qs.push(format!("search={}", percent_encode_query(q)));
        }
        if let Some(inv) = opt_str(params, &["involvement"]) {
            match inv {
                "authored" => qs.push("scope=created_by_me".to_owned()),
                "reviewing" => qs.push("scope=assigned_to_me".to_owned()),
                _ => {}
            }
        }

        let api_path = format!("projects/{encoded_proj}/merge_requests?{}", qs.join("&"));
        let (headers, raw) = match self
            .gitlab_api_call(Method::GET, &host, &api_path, None)
            .await
        {
            Ok(res) => res,
            Err(e) => {
                return Ok(json!({
                    "items": [],
                    "page": page,
                    "perPage": per_page,
                    "totalCount": 0,
                    "totalPages": 0,
                    "error": { "type": "unknown", "message": e },
                }));
            }
        };

        let items: Vec<Value> = raw
            .as_array()
            .map(|arr| {
                arr.iter()
                    .map(|mr| map_gitlab_mr_to_work_item(mr, &host, &project_path))
                    .collect()
            })
            .unwrap_or_default();
        let total_count = header_u64(&headers, "x-total").unwrap_or(items.len() as u64);
        let total_pages = header_u64(&headers, "x-total-pages").unwrap_or(1);

        Ok(json!({
            "items": items,
            "page": page,
            "perPage": per_page,
            "totalCount": total_count,
            "totalPages": total_pages,
        }))
    }

    pub async fn gitlab_mr_for_branch(&self, params: &Value) -> Result<Value, String> {
        let branch = opt_str(params, &["branch"]).unwrap_or("").trim();
        let linked_iid = params.get("linkedMRIid").and_then(Value::as_u64);
        if branch.is_empty() && linked_iid.is_none() {
            return Ok(Value::Null);
        }
        let Ok((host, project_path)) = self.resolve_gitlab_project(params).await else {
            return Ok(Value::Null);
        };
        let encoded_proj = percent_encode_segment(&project_path);

        if let Some(iid) = linked_iid {
            let api_path = format!("projects/{encoded_proj}/merge_requests/{iid}");
            if let Ok((_, mr)) = self
                .gitlab_api_call(Method::GET, &host, &api_path, None)
                .await
                && mr.is_object()
            {
                return Ok(map_gitlab_mr_info(&mr, &host, &project_path));
            }
        }

        if branch.is_empty() {
            return Ok(Value::Null);
        }
        let api_path = format!(
            "projects/{encoded_proj}/merge_requests?source_branch={}&per_page=5",
            percent_encode_query(branch)
        );
        let Ok((_, raw)) = self
            .gitlab_api_call(Method::GET, &host, &api_path, None)
            .await
        else {
            return Ok(Value::Null);
        };
        let first = raw.as_array().and_then(|arr| arr.first());
        Ok(first
            .map(|mr| map_gitlab_mr_info(mr, &host, &project_path))
            .unwrap_or(Value::Null))
    }

    pub async fn gitlab_get_mr(&self, params: &Value) -> Result<Value, String> {
        let Some(iid) = params.get("iid").and_then(Value::as_u64) else {
            return Ok(Value::Null);
        };
        let Ok((host, project_path)) = self.resolve_gitlab_project(params).await else {
            return Ok(Value::Null);
        };
        let encoded_proj = percent_encode_segment(&project_path);
        let api_path = format!("projects/{encoded_proj}/merge_requests/{iid}");
        let Ok((_, mr)) = self
            .gitlab_api_call(Method::GET, &host, &api_path, None)
            .await
        else {
            return Ok(Value::Null);
        };
        if mr.is_object() {
            Ok(map_gitlab_mr_info(&mr, &host, &project_path))
        } else {
            Ok(Value::Null)
        }
    }

    pub async fn gitlab_update_mr(&self, params: &Value) -> Result<Value, String> {
        let Some(iid) = params.get("iid").and_then(Value::as_u64) else {
            return Ok(json!({ "ok": false, "error": "iid is required." }));
        };
        let (host, project_path) = match self.resolve_gitlab_project(params).await {
            Ok(p) => p,
            Err(e) => return Ok(json!({ "ok": false, "error": e })),
        };
        let encoded_proj = percent_encode_segment(&project_path);
        let updates = params.get("updates").unwrap_or(params);
        let mut payload = Map::new();

        if let Some(title) = updates.get("title").and_then(Value::as_str) {
            let cleaned = if updates
                .get("readyForReview")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                strip_draft_prefix(title)
            } else {
                title.to_owned()
            };
            payload.insert("title".to_owned(), Value::String(cleaned));
        } else if updates
            .get("readyForReview")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            // Fetch current MR title to remove Draft:/WIP: prefix cleanly.
            let get_path = format!("projects/{encoded_proj}/merge_requests/{iid}");
            if let Ok((_, mr)) = self
                .gitlab_api_call(Method::GET, &host, &get_path, None)
                .await
                && let Some(cur_title) = mr.get("title").and_then(Value::as_str)
            {
                payload.insert(
                    "title".to_owned(),
                    Value::String(strip_draft_prefix(cur_title)),
                );
            }
        }
        if let Some(body) = updates
            .get("body")
            .or_else(|| updates.get("description"))
            .and_then(Value::as_str)
        {
            payload.insert("description".to_owned(), Value::String(body.to_owned()));
        }
        if let Some(add_labels) = updates.get("addLabels").and_then(Value::as_array) {
            let joined: Vec<&str> = add_labels.iter().filter_map(Value::as_str).collect();
            if !joined.is_empty() {
                payload.insert("add_labels".to_owned(), Value::String(joined.join(",")));
            }
        }
        if let Some(remove_labels) = updates.get("removeLabels").and_then(Value::as_array) {
            let joined: Vec<&str> = remove_labels.iter().filter_map(Value::as_str).collect();
            if !joined.is_empty() {
                payload.insert("remove_labels".to_owned(), Value::String(joined.join(",")));
            }
        }
        if let Some(state_event) = updates.get("stateEvent").and_then(Value::as_str) {
            payload.insert(
                "state_event".to_owned(),
                Value::String(state_event.to_owned()),
            );
        }

        let api_path = format!("projects/{encoded_proj}/merge_requests/{iid}");
        match self
            .gitlab_api_call(Method::PUT, &host, &api_path, Some(&Value::Object(payload)))
            .await
        {
            Ok(_) => Ok(json!({ "ok": true })),
            Err(e) => Ok(json!({ "ok": false, "error": e })),
        }
    }

    pub async fn gitlab_update_mr_state(&self, params: &Value) -> Result<Value, String> {
        let state = opt_str(params, &["state"]).unwrap_or("");
        let state_event = match state {
            "closed" | "close" => "close",
            "opened" | "reopen" => "reopen",
            _ => return Ok(json!({ "ok": false, "error": "state must be 'closed' or 'opened'" })),
        };
        let mut cloned = params.clone();
        if let Some(obj) = cloned.as_object_mut() {
            obj.insert(
                "stateEvent".to_owned(),
                Value::String(state_event.to_owned()),
            );
        }
        self.gitlab_update_mr(&cloned).await
    }

    pub async fn gitlab_merge_mr(&self, params: &Value) -> Result<Value, String> {
        let Some(iid) = params.get("iid").and_then(Value::as_u64) else {
            return Ok(json!({ "ok": false, "error": "iid is required." }));
        };
        let (host, project_path) = match self.resolve_gitlab_project(params).await {
            Ok(p) => p,
            Err(e) => return Ok(json!({ "ok": false, "error": e })),
        };
        let encoded_proj = percent_encode_segment(&project_path);
        let mut payload = Map::new();
        if opt_str(params, &["method"]) == Some("squash") {
            payload.insert("squash".to_owned(), Value::Bool(true));
        }
        let api_path = format!("projects/{encoded_proj}/merge_requests/{iid}/merge");
        match self
            .gitlab_api_call(Method::PUT, &host, &api_path, Some(&Value::Object(payload)))
            .await
        {
            Ok(_) => Ok(json!({ "ok": true })),
            Err(e) => Ok(json!({ "ok": false, "error": e })),
        }
    }

    pub async fn gitlab_add_note(&self, params: &Value, is_mr: bool) -> Result<Value, String> {
        let number = params
            .get("iid")
            .or_else(|| params.get("number"))
            .and_then(Value::as_u64);
        let Some(num) = number else {
            return Ok(json!({ "ok": false, "error": "iid/number is required." }));
        };
        let body = opt_str(params, &["body"]).unwrap_or("").trim();
        if body.is_empty() {
            return Ok(json!({ "ok": false, "error": "Comment body is required." }));
        }
        let (host, project_path) = match self.resolve_gitlab_project(params).await {
            Ok(p) => p,
            Err(e) => return Ok(json!({ "ok": false, "error": e })),
        };
        let encoded_proj = percent_encode_segment(&project_path);
        let kind = if is_mr { "merge_requests" } else { "issues" };
        let api_path = format!("projects/{encoded_proj}/{kind}/{num}/notes");
        let payload = json!({ "body": body });
        match self
            .gitlab_api_call(Method::POST, &host, &api_path, Some(&payload))
            .await
        {
            Ok((_, note)) => Ok(json!({
                "ok": true,
                "comment": {
                    "id": note.get("id").and_then(Value::as_u64).unwrap_or(0),
                    "author": note.get("author").and_then(|a| a.get("username")).and_then(Value::as_str).unwrap_or(""),
                    "authorAvatarUrl": note.get("author").and_then(|a| a.get("avatar_url")).and_then(Value::as_str).unwrap_or(""),
                    "body": note.get("body").and_then(Value::as_str).unwrap_or(body),
                    "createdAt": note.get("created_at").and_then(Value::as_str).unwrap_or(""),
                    "url": "",
                }
            })),
            Err(e) => Ok(json!({ "ok": false, "error": e })),
        }
    }

    pub async fn gitlab_list_issues(&self, params: &Value) -> Result<Value, String> {
        let Ok((host, project_path)) = self.resolve_gitlab_project(params).await else {
            return Ok(json!({ "items": [], "totalPages": 0 }));
        };
        let encoded_proj = percent_encode_segment(&project_path);
        let page = params
            .get("page")
            .and_then(Value::as_u64)
            .unwrap_or(1)
            .max(1);
        let limit = params
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(20)
            .clamp(1, 100);
        let state = opt_str(params, &["state"]).unwrap_or("opened");
        let mut qs = vec![format!("page={page}"), format!("per_page={limit}")];
        if state != "all" {
            qs.push(format!("state={}", percent_encode_query(state)));
        }
        if let Some(assignee) = opt_str(params, &["assignee"])
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            qs.push(format!(
                "assignee_username={}",
                percent_encode_query(assignee)
            ));
        }
        let api_path = format!("projects/{encoded_proj}/issues?{}", qs.join("&"));
        let (headers, raw) = match self
            .gitlab_api_call(Method::GET, &host, &api_path, None)
            .await
        {
            Ok(res) => res,
            Err(e) => {
                return Ok(json!({
                    "items": [],
                    "totalPages": 0,
                    "error": { "type": "unknown", "message": e },
                }));
            }
        };
        let items: Vec<Value> = raw
            .as_array()
            .map(|arr| {
                arr.iter()
                    .map(|iss| map_gitlab_issue_to_work_item(iss, &host, &project_path))
                    .collect()
            })
            .unwrap_or_default();
        let total_pages = header_u64(&headers, "x-total-pages").unwrap_or(1);
        Ok(json!({ "items": items, "totalPages": total_pages }))
    }

    pub async fn gitlab_create_issue(&self, params: &Value) -> Result<Value, String> {
        let title = opt_str(params, &["title"]).unwrap_or("").trim();
        if title.is_empty() {
            return Ok(json!({ "ok": false, "error": "title is required." }));
        }
        let (host, project_path) = match self.resolve_gitlab_project(params).await {
            Ok(p) => p,
            Err(e) => return Ok(json!({ "ok": false, "error": e })),
        };
        let encoded_proj = percent_encode_segment(&project_path);
        let body = opt_str(params, &["body"]).unwrap_or("");
        let api_path = format!("projects/{encoded_proj}/issues");
        let payload = json!({ "title": title, "description": body });
        match self
            .gitlab_api_call(Method::POST, &host, &api_path, Some(&payload))
            .await
        {
            Ok((_, iss)) => Ok(json!({
                "ok": true,
                "number": iss.get("iid").and_then(Value::as_u64).unwrap_or(0),
                "url": iss.get("web_url").and_then(Value::as_str).unwrap_or(""),
            })),
            Err(e) => Ok(json!({ "ok": false, "error": e })),
        }
    }

    pub async fn gitlab_update_issue(&self, params: &Value) -> Result<Value, String> {
        let Some(number) = params.get("number").and_then(Value::as_u64) else {
            return Ok(json!({ "ok": false, "error": "number is required." }));
        };
        let (host, project_path) = match self.resolve_gitlab_project(params).await {
            Ok(p) => p,
            Err(e) => return Ok(json!({ "ok": false, "error": e })),
        };
        let encoded_proj = percent_encode_segment(&project_path);
        let updates = params.get("updates").unwrap_or(params);
        let mut payload = Map::new();
        if let Some(title) = updates.get("title").and_then(Value::as_str) {
            payload.insert("title".to_owned(), Value::String(title.to_owned()));
        }
        if let Some(body) = updates.get("body").and_then(Value::as_str) {
            payload.insert("description".to_owned(), Value::String(body.to_owned()));
        }
        if let Some(state) = updates.get("state").and_then(Value::as_str) {
            let ev = if state == "closed" { "close" } else { "reopen" };
            payload.insert("state_event".to_owned(), Value::String(ev.to_owned()));
        }
        let api_path = format!("projects/{encoded_proj}/issues/{number}");
        match self
            .gitlab_api_call(Method::PUT, &host, &api_path, Some(&Value::Object(payload)))
            .await
        {
            Ok(_) => Ok(json!({ "ok": true })),
            Err(e) => Ok(json!({ "ok": false, "error": e })),
        }
    }

    pub async fn gitlab_list_labels(&self, params: &Value) -> Result<Value, String> {
        let Ok((host, project_path)) = self.resolve_gitlab_project(params).await else {
            return Ok(Value::Array(Vec::new()));
        };
        let encoded_proj = percent_encode_segment(&project_path);
        let api_path = format!("projects/{encoded_proj}/labels?per_page=100");
        let Ok((_, raw)) = self
            .gitlab_api_call(Method::GET, &host, &api_path, None)
            .await
        else {
            return Ok(Value::Array(Vec::new()));
        };
        let labels: Vec<Value> = raw
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|l| l.get("name").and_then(Value::as_str))
                    .map(|n| Value::String(n.to_owned()))
                    .collect()
            })
            .unwrap_or_default();
        Ok(Value::Array(labels))
    }

    pub async fn gitlab_list_assignable_users(&self, params: &Value) -> Result<Value, String> {
        let Ok((host, project_path)) = self.resolve_gitlab_project(params).await else {
            return Ok(Value::Array(Vec::new()));
        };
        let encoded_proj = percent_encode_segment(&project_path);
        let api_path = format!("projects/{encoded_proj}/members/all?per_page=100");
        let Ok((_, raw)) = self
            .gitlab_api_call(Method::GET, &host, &api_path, None)
            .await
        else {
            return Ok(Value::Array(Vec::new()));
        };
        let users: Vec<Value> = raw
            .as_array()
            .map(|arr| {
                arr.iter()
                    .map(|u| {
                        json!({
                            "id": u.get("id").and_then(Value::as_u64),
                            "username": u.get("username").and_then(Value::as_str).unwrap_or(""),
                            "name": u.get("name").and_then(Value::as_str),
                            "avatarUrl": u.get("avatar_url").and_then(Value::as_str).unwrap_or(""),
                            "state": u.get("state").and_then(Value::as_str),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(Value::Array(users))
    }

    pub async fn gitlab_todos(&self, params: &Value) -> Result<Value, String> {
        let host = self
            .resolve_gitlab_project(params)
            .await
            .map(|(h, _)| h)
            .unwrap_or_else(|_| "gitlab.com".to_owned());
        let Ok((_, raw)) = self
            .gitlab_api_call(Method::GET, &host, "todos?state=pending&per_page=50", None)
            .await
        else {
            return Ok(Value::Array(Vec::new()));
        };
        let todos: Vec<Value> = raw
            .as_array()
            .map(|arr| {
                arr.iter()
                    .map(|t| {
                        json!({
                            "id": t.get("id").and_then(Value::as_u64).unwrap_or(0),
                            "actionName": t.get("action_name").and_then(Value::as_str).unwrap_or(""),
                            "targetType": t.get("target_type").and_then(Value::as_str).unwrap_or(""),
                            "targetIid": t.get("target").and_then(|x| x.get("iid")).and_then(Value::as_u64),
                            "targetTitle": t.get("target").and_then(|x| x.get("title")).and_then(Value::as_str).unwrap_or(""),
                            "targetUrl": t.get("target_url").and_then(Value::as_str).unwrap_or(""),
                            "projectPath": t.get("project").and_then(|x| x.get("path_with_namespace")).and_then(Value::as_str).unwrap_or(""),
                            "authorUsername": t.get("author").and_then(|x| x.get("username")).and_then(Value::as_str).unwrap_or(""),
                            "authorAvatarUrl": t.get("author").and_then(|x| x.get("avatar_url")).and_then(Value::as_str).unwrap_or(""),
                            "updatedAt": t.get("updated_at").and_then(Value::as_str).unwrap_or(""),
                            "state": t.get("state").and_then(Value::as_str).unwrap_or("pending"),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(Value::Array(todos))
    }

    pub async fn gitlab_work_item_details(&self, params: &Value) -> Result<Value, String> {
        let Some(iid) = params.get("iid").and_then(Value::as_u64) else {
            return Ok(Value::Null);
        };
        let item_type = opt_str(params, &["type"]).unwrap_or("mr");
        let Ok((host, project_path)) = self.resolve_gitlab_project(params).await else {
            return Ok(Value::Null);
        };
        let encoded_proj = percent_encode_segment(&project_path);
        let endpoint = if item_type == "issue" {
            format!("projects/{encoded_proj}/issues/{iid}")
        } else {
            format!("projects/{encoded_proj}/merge_requests/{iid}")
        };
        let Ok((_, raw)) = self
            .gitlab_api_call(Method::GET, &host, &endpoint, None)
            .await
        else {
            return Ok(Value::Null);
        };
        if !raw.is_object() {
            return Ok(Value::Null);
        }
        let item = if item_type == "issue" {
            map_gitlab_issue_to_work_item(&raw, &host, &project_path)
        } else {
            map_gitlab_mr_to_work_item(&raw, &host, &project_path)
        };
        let body = raw
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        Ok(json!({
            "item": item,
            "body": body,
            "comments": [],
            "headSha": raw.get("sha").and_then(Value::as_str),
        }))
    }

    pub async fn gitlab_job_trace(&self, params: &Value) -> Result<Value, String> {
        let Some(job_id) = params.get("jobId").and_then(Value::as_u64) else {
            return Ok(json!({ "ok": false, "error": "jobId is required." }));
        };
        let (host, project_path) = match self.resolve_gitlab_project(params).await {
            Ok(p) => p,
            Err(e) => return Ok(json!({ "ok": false, "error": e })),
        };
        let encoded_proj = percent_encode_segment(&project_path);
        let api_path = format!("projects/{encoded_proj}/jobs/{job_id}/trace");
        match self
            .gitlab_api_call(Method::GET, &host, &api_path, None)
            .await
        {
            Ok((_, val)) => {
                let trace = val.as_str().unwrap_or("").to_owned();
                Ok(json!({ "ok": true, "trace": trace }))
            }
            Err(e) => Ok(json!({ "ok": false, "error": e })),
        }
    }

    pub async fn gitlab_retry_job(&self, params: &Value) -> Result<Value, String> {
        let Some(job_id) = params.get("jobId").and_then(Value::as_u64) else {
            return Ok(json!({ "ok": false, "error": "jobId is required." }));
        };
        let (host, project_path) = match self.resolve_gitlab_project(params).await {
            Ok(p) => p,
            Err(e) => return Ok(json!({ "ok": false, "error": e })),
        };
        let encoded_proj = percent_encode_segment(&project_path);
        let api_path = format!("projects/{encoded_proj}/jobs/{job_id}/retry");
        match self
            .gitlab_api_call(Method::POST, &host, &api_path, None)
            .await
        {
            Ok(_) => Ok(json!({ "ok": true })),
            Err(e) => Ok(json!({ "ok": false, "error": e })),
        }
    }

    // -----------------------------------------------------------------------
    // Bitbucket REST API 2.0 (sealed credentials)
    // -----------------------------------------------------------------------

    pub async fn bitbucket_connect(&self, params: &Value) -> Result<Value, String> {
        let auth_mode = opt_str(params, &["authMode"]).unwrap_or("").trim();
        if auth_mode != "token" && auth_mode != "basic" {
            return Ok(json!({
                "ok": false,
                "error": "Invalid Bitbucket credentials",
                "errorCode": "invalidInput",
            }));
        }

        let base_url_raw = opt_str(params, &["baseUrl"])
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_BITBUCKET_API_BASE);
        let base_url = match validate_tracker_base_url(base_url_raw) {
            Ok(u) => u,
            Err(_) => {
                return Ok(json!({
                    "ok": false,
                    "error": "Invalid Bitbucket credentials",
                    "errorCode": "invalidInput",
                }));
            }
        };

        let (email_opt, secret) = if auth_mode == "token" {
            let tok = opt_str(params, &["accessToken"])
                .unwrap_or("")
                .trim()
                .to_owned();
            if tok.is_empty() {
                return Ok(json!({
                    "ok": false,
                    "error": "Enter an access token.",
                    "errorCode": "accessTokenRequired",
                }));
            }
            (None, Zeroizing::new(tok))
        } else {
            let email = opt_str(params, &["email"]).unwrap_or("").trim().to_owned();
            let api_token = opt_str(params, &["apiToken"])
                .unwrap_or("")
                .trim()
                .to_owned();
            if email.is_empty() || api_token.is_empty() {
                return Ok(json!({
                    "ok": false,
                    "error": "Enter both an email and an API token.",
                    "errorCode": "emailAndApiTokenRequired",
                }));
            }
            (Some(email), Zeroizing::new(api_token))
        };

        let user_url = format!("{}/user", base_url.trim_end_matches('/'));
        let mut req = self
            .http
            .get(&user_url)
            .header(ACCEPT, HeaderValue::from_static("application/json"));
        req = if auth_mode == "token" {
            req.bearer_auth(secret.as_str())
        } else {
            req.basic_auth(email_opt.as_deref().unwrap_or(""), Some(secret.as_str()))
        };

        let resp = match req.send().await {
            Ok(r) => r,
            Err(_) => {
                return Ok(json!({
                    "ok": false,
                    "error": "Could not reach Bitbucket. Check your connection or the API base URL, then try again.",
                    "errorCode": "unreachable",
                }));
            }
        };

        if resp.status() == StatusCode::UNAUTHORIZED || resp.status() == StatusCode::FORBIDDEN {
            return Ok(json!({
                "ok": false,
                "error": "Bitbucket rejected these credentials. Check the email and token, then try again.",
                "errorCode": "rejected",
            }));
        }
        if !resp.status().is_success() {
            return Ok(json!({
                "ok": false,
                "error": format!("Bitbucket returned HTTP {}", resp.status().as_u16()),
                "errorCode": "unreachable",
            }));
        }

        let body: Value = resp.json().await.unwrap_or(Value::Null);
        let account = body
            .get("username")
            .or_else(|| body.get("nickname"))
            .or_else(|| body.get("display_name"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);

        let sealed = self.seal_secret(secret.as_str())?;
        {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| "trackers lock poisoned".to_owned())?;
            guard.bitbucket = Some(StoredBitbucketCredential {
                auth_mode: auth_mode.to_owned(),
                email: email_opt,
                account: account.clone(),
                base_url,
                sealed_secret: sealed,
                updated_at_ms: now_ms(),
            });
            self.save_locked(&guard)?;
        }

        Ok(json!({
            "ok": true,
            "account": account,
        }))
    }

    pub fn bitbucket_disconnect(&self) -> Result<Value, String> {
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "trackers lock poisoned".to_owned())?;
        guard.bitbucket = None;
        self.save_locked(&guard)?;
        Ok(json!({ "ok": true }))
    }

    pub fn bitbucket_status(&self) -> Result<Value, String> {
        let guard = self
            .state
            .lock()
            .map_err(|_| "trackers lock poisoned".to_owned())?;
        if let Some(ref cred) = guard.bitbucket {
            return Ok(json!({
                "configured": true,
                "authenticated": true,
                "credentialProtection": "sealed",
                "source": "stored",
                "account": cred.account,
                "authMode": cred.auth_mode,
                "email": cred.email,
                "baseUrl": cred.base_url,
            }));
        }
        drop(guard);

        if std::env::var("BITBUCKET_TOKEN")
            .ok()
            .is_some_and(|v| !v.trim().is_empty())
        {
            return Ok(json!({
                "configured": true,
                "authenticated": true,
                "credentialProtection": Value::Null,
                "source": "environment",
                "account": Value::Null,
                "authMode": "token",
                "email": Value::Null,
                "baseUrl": DEFAULT_BITBUCKET_API_BASE,
            }));
        }

        Ok(json!({
            "configured": false,
            "authenticated": false,
            "credentialProtection": Value::Null,
            "source": "none",
            "account": Value::Null,
            "authMode": Value::Null,
            "email": Value::Null,
            "baseUrl": Value::Null,
        }))
    }

    pub async fn bitbucket_list_prs(&self, params: &Value) -> Result<Value, String> {
        let (base_url, auth_mode, email_opt, secret) = {
            let guard = self
                .state
                .lock()
                .map_err(|_| "trackers lock poisoned".to_owned())?;
            if let Some(ref cred) = guard.bitbucket {
                let sec = self.unseal_secret(&cred.sealed_secret)?;
                (
                    cred.base_url.clone(),
                    cred.auth_mode.clone(),
                    cred.email.clone(),
                    sec,
                )
            } else if let Ok(env_tok) = std::env::var("BITBUCKET_TOKEN")
                && !env_tok.trim().is_empty()
            {
                (
                    DEFAULT_BITBUCKET_API_BASE.to_owned(),
                    "token".to_owned(),
                    None,
                    Zeroizing::new(env_tok.trim().to_owned()),
                )
            } else {
                return Ok(json!({
                    "items": [],
                    "page": 1,
                    "pagelen": 20,
                    "size": 0,
                }));
            }
        };

        let (workspace, repo_slug) = if let (Some(w), Some(r)) = (
            opt_str(params, &["workspace"]),
            opt_str(params, &["repoSlug", "repo"]),
        ) {
            (w.trim().to_owned(), r.trim().to_owned())
        } else if let Some(repo_path) = opt_str(params, &["repoPath", "worktreePath"])
            && let Some((_, path)) = resolve_git_remote_slug(repo_path).await
            && let Some((w, r)) = path.split_once('/')
        {
            (w.to_owned(), r.to_owned())
        } else {
            return Err("Bitbucket workspace and repoSlug (or repoPath) are required".to_owned());
        };

        let state_filter = opt_str(params, &["state"]).unwrap_or("OPEN");
        let page = params
            .get("page")
            .and_then(Value::as_u64)
            .unwrap_or(1)
            .max(1);
        let pagelen = params
            .get("pagelen")
            .or_else(|| params.get("perPage"))
            .and_then(Value::as_u64)
            .unwrap_or(20)
            .clamp(1, 50);

        let url = format!(
            "{}/repositories/{}/{}/pullrequests?state={}&page={page}&pagelen={pagelen}",
            base_url.trim_end_matches('/'),
            percent_encode_segment(&workspace),
            percent_encode_segment(&repo_slug),
            percent_encode_query(state_filter),
        );

        let mut req = self
            .http
            .get(&url)
            .header(ACCEPT, HeaderValue::from_static("application/json"));
        req = if auth_mode == "token" {
            req.bearer_auth(secret.as_str())
        } else {
            req.basic_auth(email_opt.as_deref().unwrap_or(""), Some(secret.as_str()))
        };

        let resp = req
            .send()
            .await
            .map_err(|e| format!("Bitbucket listPRs request failed: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!(
                "Bitbucket listPRs failed (HTTP {})",
                resp.status().as_u16()
            ));
        }

        let body: Value = resp
            .json()
            .await
            .map_err(|e| format!("invalid Bitbucket JSON response: {e}"))?;
        let items: Vec<Value> = body
            .get("values")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .map(|pr| {
                        json!({
                            "id": pr.get("id").and_then(Value::as_u64).unwrap_or(0),
                            "title": pr.get("title").and_then(Value::as_str).unwrap_or(""),
                            "state": pr.get("state").and_then(Value::as_str).unwrap_or("OPEN"),
                            "description": pr.get("description").and_then(Value::as_str).unwrap_or(""),
                            "url": pr.get("links").and_then(|l| l.get("html")).and_then(|h| h.get("href")).and_then(Value::as_str).unwrap_or(""),
                            "sourceBranch": pr.get("source").and_then(|s| s.get("branch")).and_then(|b| b.get("name")).and_then(Value::as_str),
                            "destinationBranch": pr.get("destination").and_then(|d| d.get("branch")).and_then(|b| b.get("name")).and_then(Value::as_str),
                            "author": pr.get("author").and_then(|a| a.get("display_name").or_else(|| a.get("nickname"))).and_then(Value::as_str),
                            "updatedAt": pr.get("updated_on").and_then(Value::as_str).unwrap_or(""),
                            "createdAt": pr.get("created_on").and_then(Value::as_str).unwrap_or(""),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();

        Ok(json!({
            "items": items,
            "page": body.get("page").and_then(Value::as_u64).unwrap_or(page),
            "pagelen": body.get("pagelen").and_then(Value::as_u64).unwrap_or(pagelen),
            "size": body.get("size").and_then(Value::as_u64).unwrap_or(items.len() as u64),
        }))
    }
}

// ---------------------------------------------------------------------------
// Validation, ADF Conversion, Mapping & CLI Helpers
// ---------------------------------------------------------------------------

fn load_persisted_state(path: &Path) -> Result<PersistedTrackersState, String> {
    match check_regular_file_present(path) {
        Ok(false) => Ok(PersistedTrackersState::default()),
        Ok(true) => {
            let raw = fs::read_to_string(path)
                .map_err(|e| format!("failed to read trackers state: {e}"))?;
            serde_json::from_str::<PersistedTrackersState>(&raw)
                .map_err(|e| format!("corrupt trackers state file: {e}"))
        }
        Err(e) => Err(format!("unsafe trackers state path: {e}")),
    }
}

/// Enforces HTTPS for all tracker URLs, allowing `http://` ONLY on loopback addresses
/// (`127.0.0.1`, `localhost`, `[::1]`) for local tests. Rejects SSRF-prone hosts and embedded creds.
pub fn validate_tracker_base_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty()
        || trimmed.len() > 2048
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err("Invalid tracker URL".to_owned());
    }

    let (scheme, rest) = if let Some(r) = trimmed.strip_prefix("https://") {
        ("https", r)
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        ("http", r)
    } else {
        return Err("Tracker URL must use https://".to_owned());
    };

    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') || authority.contains(['?', '#']) {
        return Err("Tracker URL authority is invalid or contains embedded credentials".to_owned());
    }

    let host = extract_host_from_authority(authority)
        .ok_or_else(|| "Tracker URL has an invalid host".to_owned())?;
    let host_lower = host.to_ascii_lowercase();
    let is_loopback = is_loopback_host(&host_lower);

    if scheme == "http" && !is_loopback {
        return Err("Tracker URL must use https:// for non-loopback hosts".to_owned());
    }
    if is_blocked_ssrf_host(&host_lower) {
        return Err("Tracker URL targets a blocked network address".to_owned());
    }

    Ok(trimmed.to_owned())
}

fn normalize_gitlab_base_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
        validate_tracker_base_url(trimmed)
    } else {
        validate_tracker_base_url(&format!("https://{trimmed}"))
    }
}

fn extract_host_from_authority(authority: &str) -> Option<String> {
    if let Some(rest) = authority.strip_prefix('[') {
        let (addr, after) = rest.split_once(']')?;
        if !after.is_empty() && !after.starts_with(':') {
            return None;
        }
        return Some(addr.to_owned());
    }
    let host = authority.split(':').next()?;
    if host.is_empty()
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
    {
        return None;
    }
    Some(host.to_owned())
}

fn extract_host_from_url(url: &str) -> Option<String> {
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))?;
    let authority = rest.split('/').next()?;
    extract_host_from_authority(authority)
}

fn is_loopback_host(host_lower: &str) -> bool {
    if host_lower == "localhost" {
        return true;
    }
    host_lower
        .parse::<IpAddr>()
        .is_ok_and(|ip| ip.is_loopback())
}

fn is_blocked_ssrf_host(host_lower: &str) -> bool {
    if let Ok(ip) = host_lower.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => {
                v4.is_unspecified() || v4.is_link_local() || v4.is_multicast() || v4.is_broadcast()
            }
            IpAddr::V6(v6) => {
                let s = v6.segments();
                v6.is_unspecified()
                    || v6.is_multicast()
                    || (s[0] & 0xffc0) == 0xfe80
                    || v6
                        .to_ipv4_mapped()
                        .is_some_and(|v4| v4.is_link_local() || v4.is_unspecified())
            }
        };
    }
    false
}

fn validate_jira_key(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 64
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(format!("Invalid Jira issue key '{raw}'"));
    }
    Ok(trimmed.to_owned())
}

fn percent_encode_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            use std::fmt::Write as _;
            let _ = write!(&mut out, "%{b:02X}");
        }
    }
    out
}

fn percent_encode_query(input: &str) -> String {
    percent_encode_segment(input)
}

/// Converts Atlassian Document Format (ADF) or plain text into readable Markdown/text.
pub fn jira_body_to_text(val: &Value) -> String {
    match val {
        Value::String(s) => s.clone(),
        Value::Object(_) => {
            let mut out = String::new();
            render_adf_node(val, &mut out, 0);
            out.trim().to_owned()
        }
        _ => String::new(),
    }
}

fn render_adf_node(node: &Value, out: &mut String, depth: usize) {
    if depth > 32 {
        return;
    }
    let node_type = node.get("type").and_then(Value::as_str).unwrap_or("");
    match node_type {
        "text" => {
            if let Some(t) = node.get("text").and_then(Value::as_str) {
                out.push_str(t);
            }
        }
        "hardBreak" => out.push('\n'),
        "mention" => {
            if let Some(t) = node
                .get("attrs")
                .and_then(|a| a.get("text"))
                .and_then(Value::as_str)
            {
                out.push_str(t);
            }
        }
        "inlineCard" => {
            if let Some(u) = node
                .get("attrs")
                .and_then(|a| a.get("url"))
                .and_then(Value::as_str)
            {
                out.push_str(u);
            }
        }
        "heading" => {
            let level = node
                .get("attrs")
                .and_then(|a| a.get("level"))
                .and_then(Value::as_u64)
                .unwrap_or(1)
                .clamp(1, 6);
            for _ in 0..level {
                out.push('#');
            }
            out.push(' ');
            render_adf_children(node, out, depth + 1);
            out.push_str("\n\n");
        }
        "paragraph" => {
            render_adf_children(node, out, depth + 1);
            out.push_str("\n\n");
        }
        "codeBlock" => {
            let lang = node
                .get("attrs")
                .and_then(|a| a.get("language"))
                .and_then(Value::as_str)
                .unwrap_or("");
            out.push_str("```");
            out.push_str(lang);
            out.push('\n');
            render_adf_children(node, out, depth + 1);
            if !out.ends_with('\n') {
                out.push('\n');
            }
            out.push_str("```\n\n");
        }
        "listItem" => {
            out.push_str("- ");
            let mut inner = String::new();
            render_adf_children(node, &mut inner, depth + 1);
            out.push_str(inner.trim());
            out.push('\n');
        }
        "bulletList" | "orderedList" => {
            render_adf_children(node, out, depth + 1);
            out.push('\n');
        }
        _ => {
            render_adf_children(node, out, depth + 1);
        }
    }
}

fn render_adf_children(node: &Value, out: &mut String, depth: usize) {
    if let Some(children) = node.get("content").and_then(Value::as_array) {
        for child in children {
            render_adf_node(child, out, depth);
        }
    }
}

/// Wraps plain text/markdown into a valid Atlassian Document Format (ADF) v1 document.
pub fn text_to_adf(text: &str) -> Value {
    let mut paragraphs = Vec::new();
    for block in text.split("\n\n") {
        let trimmed = block.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut content = Vec::new();
        let lines: Vec<&str> = trimmed.lines().collect();
        for (idx, line) in lines.iter().enumerate() {
            if !line.is_empty() {
                content.push(json!({ "type": "text", "text": line }));
            }
            if idx + 1 < lines.len() {
                content.push(json!({ "type": "hardBreak" }));
            }
        }
        if !content.is_empty() {
            paragraphs.push(json!({
                "type": "paragraph",
                "content": content,
            }));
        }
    }
    if paragraphs.is_empty() {
        paragraphs.push(json!({
            "type": "paragraph",
            "content": [{ "type": "text", "text": text.trim() }],
        }));
    }
    json!({
        "type": "doc",
        "version": 1,
        "content": paragraphs,
    })
}

fn synthesize_issue_summary(description: &str) -> String {
    let first_line = description
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    if first_line.is_empty() {
        return String::new();
    }
    let cleaned = first_line
        .trim_start_matches(['#', '-', '*', '>', ' '])
        .trim_matches(['"', '\'', '`'])
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let trimmed = cleaned.trim_end_matches('.');
    trimmed.chars().take(MAX_JIRA_SUMMARY_LEN).collect()
}

fn build_jira_preset_jql(
    filter: &str,
    statuses: &[String],
    current_sprint: bool,
    use_resolution: bool,
) -> String {
    let mut clauses = Vec::new();
    if filter == "assigned" || filter == "done" {
        clauses.push("assignee = currentUser()".to_owned());
    } else if filter == "reported" {
        clauses.push("reporter = currentUser()".to_owned());
    }
    let done = filter == "done";
    if use_resolution {
        clauses.push(if done {
            "resolution IS NOT EMPTY".to_owned()
        } else {
            "resolution = Unresolved".to_owned()
        });
    } else {
        clauses.push(if done {
            "statusCategory = Done".to_owned()
        } else {
            "statusCategory != Done".to_owned()
        });
    }
    if !statuses.is_empty() {
        let escaped: Vec<String> = statuses
            .iter()
            .map(|s| {
                let e = s.replace('\\', "\\\\").replace('"', "\\\"");
                format!("\"{e}\"")
            })
            .collect();
        clauses.push(format!("status in ({})", escaped.join(", ")));
    }
    if current_sprint {
        clauses.push("sprint in openSprints()".to_owned());
    }
    format!("{} ORDER BY updated DESC", clauses.join(" AND "))
}

fn extract_jira_error(status: StatusCode, body: &Value) -> String {
    if let Some(errs) = body.get("errorMessages").and_then(Value::as_array) {
        let msgs: Vec<&str> = errs.iter().filter_map(Value::as_str).collect();
        if !msgs.is_empty() {
            return msgs.join("; ");
        }
    }
    if let Some(errors) = body.get("errors").and_then(Value::as_object) {
        let parts: Vec<String> = errors
            .iter()
            .filter_map(|(k, v)| v.as_str().map(|s| format!("{k}: {s}")))
            .collect();
        if !parts.is_empty() {
            return parts.join("; ");
        }
    }
    if let Some(msg) = body.get("message").and_then(Value::as_str)
        && !msg.trim().is_empty()
    {
        return msg.trim().to_owned();
    }
    format!("Jira API returned HTTP {}", status.as_u16())
}

fn parse_jira_user(val: &Value) -> Option<Value> {
    let obj = val.as_object()?;
    let account_id = obj
        .get("accountId")
        .or_else(|| obj.get("name"))
        .or_else(|| obj.get("key"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let display_name = obj
        .get("displayName")
        .and_then(Value::as_str)
        .unwrap_or(&account_id)
        .to_owned();
    if account_id.is_empty() && display_name.is_empty() {
        return None;
    }
    let email = obj
        .get("emailAddress")
        .or_else(|| obj.get("email"))
        .and_then(Value::as_str);
    let avatar_url = obj
        .get("avatarUrls")
        .and_then(Value::as_object)
        .and_then(|m| {
            m.get("48x48")
                .or_else(|| m.get("32x32"))
                .or_else(|| m.values().next())
        })
        .and_then(Value::as_str);

    let mut out = Map::new();
    out.insert("accountId".to_owned(), Value::String(account_id));
    out.insert("displayName".to_owned(), Value::String(display_name));
    out.insert(
        "email".to_owned(),
        email
            .map(|s| Value::String(s.to_owned()))
            .unwrap_or(Value::Null),
    );
    if let Some(a) = avatar_url {
        out.insert("avatarUrl".to_owned(), Value::String(a.to_owned()));
    }
    Some(Value::Object(out))
}

fn default_jira_status() -> Value {
    json!({
        "id": "",
        "name": "Unknown",
        "categoryKey": "new",
        "categoryName": "To Do",
    })
}

fn parse_jira_status(val: &Value) -> Value {
    let id = val.get("id").and_then(Value::as_str).unwrap_or("");
    let name = val.get("name").and_then(Value::as_str).unwrap_or("Unknown");
    let cat = val.get("statusCategory");
    let category_key = cat
        .and_then(|c| c.get("key"))
        .and_then(Value::as_str)
        .unwrap_or("new");
    let category_name = cat
        .and_then(|c| c.get("name"))
        .and_then(Value::as_str)
        .unwrap_or(name);
    let mut obj = Map::new();
    obj.insert("id".to_owned(), Value::String(id.to_owned()));
    obj.insert("name".to_owned(), Value::String(name.to_owned()));
    obj.insert(
        "categoryKey".to_owned(),
        Value::String(category_key.to_owned()),
    );
    obj.insert(
        "categoryName".to_owned(),
        Value::String(category_name.to_owned()),
    );
    if let Some(color) = cat.and_then(|c| c.get("colorName")).and_then(Value::as_str) {
        obj.insert("colorName".to_owned(), Value::String(color.to_owned()));
    }
    Value::Object(obj)
}

fn parse_jira_create_field_entry(val: &Value) -> Option<Value> {
    let obj = val.as_object()?;
    let key = obj
        .get("fieldId")
        .or_else(|| obj.get("key"))
        .and_then(Value::as_str)?;
    let name = obj.get("name").and_then(Value::as_str).unwrap_or(key);
    let required = obj
        .get("required")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut out = Map::new();
    out.insert("key".to_owned(), Value::String(key.to_owned()));
    out.insert("name".to_owned(), Value::String(name.to_owned()));
    out.insert("required".to_owned(), Value::Bool(required));
    if let Some(schema) = obj.get("schema") {
        out.insert("schema".to_owned(), schema.clone());
    }
    if let Some(allowed) = obj.get("allowedValues").and_then(Value::as_array) {
        let mapped: Vec<Value> = allowed
            .iter()
            .filter_map(|av| {
                let a = av.as_object()?;
                let mut m = Map::new();
                if let Some(id) = a.get("id").and_then(Value::as_str) {
                    m.insert("id".to_owned(), Value::String(id.to_owned()));
                }
                if let Some(v) = a.get("value").and_then(Value::as_str) {
                    m.insert("value".to_owned(), Value::String(v.to_owned()));
                }
                if let Some(n) = a.get("name").and_then(Value::as_str) {
                    m.insert("name".to_owned(), Value::String(n.to_owned()));
                }
                Some(Value::Object(m))
            })
            .collect();
        if !mapped.is_empty() {
            out.insert("allowedValues".to_owned(), Value::Array(mapped));
        }
    }
    Some(Value::Object(out))
}

fn parse_jira_create_fields_map(fields: &Map<String, Value>) -> Vec<Value> {
    let mut out = Vec::new();
    for (key, val) in fields {
        let mut cloned = val.clone();
        if let Some(obj) = cloned.as_object_mut() {
            obj.entry("key".to_owned())
                .or_insert_with(|| Value::String(key.clone()));
        }
        if let Some(parsed) = parse_jira_create_field_entry(&cloned) {
            out.push(parsed);
        }
    }
    out
}

fn map_jira_issue(raw: &Value, site: &StoredJiraSite) -> Option<Value> {
    let id = raw.get("id").and_then(Value::as_str).unwrap_or("");
    let key = raw.get("key").and_then(Value::as_str)?;
    let fields = raw.get("fields").and_then(Value::as_object)?;
    let title = fields
        .get("summary")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let description = fields
        .get("description")
        .map(jira_body_to_text)
        .filter(|s| !s.is_empty());

    let proj = fields.get("project");
    let site_name = site.site_name();
    let project = json!({
        "id": proj.and_then(|p| p.get("id")).and_then(Value::as_str).unwrap_or(""),
        "key": proj.and_then(|p| p.get("key")).and_then(Value::as_str).unwrap_or(""),
        "name": proj.and_then(|p| p.get("name")).and_then(Value::as_str).unwrap_or(""),
        "siteId": site.id,
        "siteName": site_name,
    });

    let it = fields.get("issuetype");
    let issue_type = json!({
        "id": it.and_then(|i| i.get("id")).and_then(Value::as_str).unwrap_or(""),
        "name": it.and_then(|i| i.get("name")).and_then(Value::as_str).unwrap_or("Task"),
        "iconUrl": it.and_then(|i| i.get("iconUrl")).and_then(Value::as_str),
        "subtask": it.and_then(|i| i.get("subtask")).and_then(Value::as_bool),
    });

    let status = fields
        .get("status")
        .map(parse_jira_status)
        .unwrap_or_else(default_jira_status);
    let labels: Vec<String> = fields
        .get("labels")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();

    let mut out = Map::new();
    out.insert("id".to_owned(), Value::String(id.to_owned()));
    out.insert("key".to_owned(), Value::String(key.to_owned()));
    out.insert("siteId".to_owned(), Value::String(site.id.clone()));
    out.insert("siteName".to_owned(), Value::String(site_name));
    out.insert("title".to_owned(), Value::String(title));
    if let Some(d) = description {
        out.insert("description".to_owned(), Value::String(d));
    }
    out.insert(
        "url".to_owned(),
        Value::String(format!(
            "{}/browse/{}",
            site.site_url.trim_end_matches('/'),
            key
        )),
    );
    out.insert("project".to_owned(), project);
    out.insert("issueType".to_owned(), issue_type);
    out.insert("status".to_owned(), status);
    out.insert("labels".to_owned(), json!(labels));

    if let Some(assignee) = fields.get("assignee").and_then(parse_jira_user) {
        out.insert("assignee".to_owned(), assignee);
    }
    if let Some(reporter) = fields.get("reporter").and_then(parse_jira_user) {
        out.insert("reporter".to_owned(), reporter);
    }
    if let Some(prio) = fields.get("priority").and_then(Value::as_object) {
        out.insert(
            "priority".to_owned(),
            json!({
                "id": prio.get("id").and_then(Value::as_str).unwrap_or(""),
                "name": prio.get("name").and_then(Value::as_str).unwrap_or(""),
                "iconUrl": prio.get("iconUrl").and_then(Value::as_str),
            }),
        );
    }
    if let Some(parent) = fields.get("parent").and_then(Value::as_object)
        && let Some(pkey) = parent.get("key").and_then(Value::as_str)
    {
        out.insert(
            "parent".to_owned(),
            json!({
                "key": pkey,
                "title": parent.get("fields").and_then(|f| f.get("summary")).and_then(Value::as_str).unwrap_or(""),
                "issueTypeName": parent.get("fields").and_then(|f| f.get("issuetype")).and_then(|t| t.get("name")).and_then(Value::as_str),
            }),
        );
    }
    if let Some(pts) = fields.get("customfield_10016").and_then(Value::as_f64) {
        out.insert("storyPoints".to_owned(), json!(pts));
    }
    if let Some(est) = fields.get("timeoriginalestimate").and_then(Value::as_u64) {
        out.insert("originalEstimateSeconds".to_owned(), json!(est));
    }
    if let Some(rem) = fields.get("timeestimate").and_then(Value::as_u64) {
        out.insert("remainingEstimateSeconds".to_owned(), json!(rem));
    }
    out.insert(
        "updatedAt".to_owned(),
        Value::String(
            fields
                .get("updated")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
        ),
    );
    out.insert(
        "createdAt".to_owned(),
        Value::String(
            fields
                .get("created")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
        ),
    );
    Some(Value::Object(out))
}

fn map_gitlab_mr_state(mr: &Value) -> &'static str {
    let raw = mr.get("state").and_then(Value::as_str).unwrap_or("opened");
    let draft = mr
        .get("draft")
        .or_else(|| mr.get("work_in_progress"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if raw == "opened" && draft {
        "draft"
    } else {
        match raw {
            "merged" => "merged",
            "closed" => "closed",
            "locked" => "locked",
            _ => "opened",
        }
    }
}

fn map_gitlab_mergeable(mr: &Value) -> &'static str {
    if mr
        .get("has_conflicts")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return "CONFLICTING";
    }
    match mr
        .get("detailed_merge_status")
        .and_then(Value::as_str)
        .unwrap_or("")
    {
        "mergeable" => "MERGEABLE",
        "conflict" => "CONFLICTING",
        _ => "UNKNOWN",
    }
}

fn map_gitlab_mr_info(mr: &Value, host: &str, project_path: &str) -> Value {
    json!({
        "number": mr.get("iid").and_then(Value::as_u64).unwrap_or(0),
        "title": mr.get("title").and_then(Value::as_str).unwrap_or(""),
        "state": map_gitlab_mr_state(mr),
        "url": mr.get("web_url").and_then(Value::as_str).unwrap_or(""),
        "pipelineStatus": "none",
        "updatedAt": mr.get("updated_at").and_then(Value::as_str).unwrap_or(""),
        "mergeable": map_gitlab_mergeable(mr),
        "mergeStateStatus": mr.get("detailed_merge_status").and_then(Value::as_str),
        "description": mr.get("description").and_then(Value::as_str).unwrap_or(""),
        "author": mr.get("author").and_then(|a| a.get("username")).and_then(Value::as_str),
        "authorAvatarUrl": mr.get("author").and_then(|a| a.get("avatar_url")).and_then(Value::as_str),
        "headSha": mr.get("sha").and_then(Value::as_str),
        "baseRefName": mr.get("target_branch").and_then(Value::as_str),
        "projectRef": { "host": host, "path": project_path },
    })
}

fn map_gitlab_mr_to_work_item(mr: &Value, host: &str, project_path: &str) -> Value {
    let iid = mr.get("iid").and_then(Value::as_u64).unwrap_or(0);
    let labels: Vec<String> = mr
        .get("labels")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();
    json!({
        "id": format!("gl-mr-{iid}"),
        "type": "mr",
        "number": iid,
        "title": mr.get("title").and_then(Value::as_str).unwrap_or(""),
        "state": map_gitlab_mr_state(mr),
        "url": mr.get("web_url").and_then(Value::as_str).unwrap_or(""),
        "labels": labels,
        "updatedAt": mr.get("updated_at").and_then(Value::as_str).unwrap_or(""),
        "author": mr.get("author").and_then(|a| a.get("username")).and_then(Value::as_str),
        "branchName": mr.get("source_branch").and_then(Value::as_str),
        "baseRefName": mr.get("target_branch").and_then(Value::as_str),
        "repoId": "",
        "projectRef": { "host": host, "path": project_path },
        "mergeable": map_gitlab_mergeable(mr),
    })
}

fn map_gitlab_issue_to_work_item(iss: &Value, host: &str, project_path: &str) -> Value {
    let iid = iss.get("iid").and_then(Value::as_u64).unwrap_or(0);
    let labels: Vec<String> = iss
        .get("labels")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();
    json!({
        "id": format!("gl-issue-{iid}"),
        "type": "issue",
        "number": iid,
        "title": iss.get("title").and_then(Value::as_str).unwrap_or(""),
        "state": iss.get("state").and_then(Value::as_str).unwrap_or("opened"),
        "url": iss.get("web_url").and_then(Value::as_str).unwrap_or(""),
        "labels": labels,
        "updatedAt": iss.get("updated_at").and_then(Value::as_str).unwrap_or(""),
        "author": iss.get("author").and_then(|a| a.get("username")).and_then(Value::as_str),
        "repoId": "",
        "projectRef": { "host": host, "path": project_path },
    })
}

fn strip_draft_prefix(title: &str) -> String {
    let trimmed = title.trim();
    for prefix in ["Draft: ", "draft: ", "WIP: ", "wip: ", "[Draft] ", "[WIP] "] {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            return rest.trim().to_owned();
        }
    }
    trimmed.to_owned()
}

fn header_u64(headers: &HeaderMap, name: &str) -> Option<u64> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
}

async fn check_cli_available(program: &str) -> bool {
    run_cli_command(program, &["--version"], None)
        .await
        .is_ok_and(|(code, _, _)| code == 0)
}

async fn run_cli_command(
    program: &str,
    args: &[impl AsRef<str>],
    cwd: Option<&str>,
) -> Result<(i32, String, String), String> {
    let mut cmd = TokioCommand::new(program);
    apply_no_window(&mut cmd);
    for a in args {
        cmd.arg(a.as_ref());
    }
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let output = timeout(Duration::from_secs(CLI_TIMEOUT_SECS), cmd.output())
        .await
        .map_err(|_| format!("{program} timed out after {CLI_TIMEOUT_SECS}s"))?
        .map_err(|e| format!("failed to spawn {program}: {e}"))?;

    Ok((
        output.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&output.stdout).into_owned(),
        String::from_utf8_lossy(&output.stderr).into_owned(),
    ))
}

async fn resolve_git_remote_slug(repo_path: &str) -> Option<(String, String)> {
    let (code, stdout, _) = run_cli_command(
        "git",
        &["remote", "get-url", "origin"],
        Some(repo_path.trim()),
    )
    .await
    .ok()?;
    if code != 0 {
        return None;
    }
    parse_git_remote_host_and_path(stdout.trim())
}

fn parse_git_remote_host_and_path(remote_url: &str) -> Option<(String, String)> {
    let trimmed = remote_url.trim();
    if let Some(rest) = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .or_else(|| trimmed.strip_prefix("ssh://"))
    {
        let (authority, path) = rest.split_once('/')?;
        let host_part = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
        let host = extract_host_from_authority(host_part)?;
        let clean_path = path
            .trim_matches('/')
            .strip_suffix(".git")
            .unwrap_or(path.trim_matches('/'));
        if clean_path.contains('/') {
            return Some((host.to_ascii_lowercase(), clean_path.to_owned()));
        }
        return None;
    }
    if let Some((_, after_at)) = trimmed.split_once('@')
        && let Some((host, path)) = after_at.split_once(':')
    {
        let clean_path = path
            .trim_matches('/')
            .strip_suffix(".git")
            .unwrap_or(path.trim_matches('/'));
        if !host.is_empty() && clean_path.contains('/') {
            return Some((host.to_ascii_lowercase(), clean_path.to_owned()));
        }
    }
    None
}

fn opt_str<'a>(params: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for k in keys {
        if let Some(s) = params.get(*k).and_then(Value::as_str) {
            return Some(s);
        }
    }
    None
}

/// Dispatches RPC methods listed in [`ISSUE_TRACKERS_RPC_METHODS`].
/// Returns `None` when `method` is not owned by this module.
pub async fn dispatch_issue_trackers_rpc(
    manager: &IssueTrackersManager,
    method: &str,
    params: Value,
) -> Option<Result<Value, String>> {
    if !ISSUE_TRACKERS_RPC_METHODS.contains(&method) {
        return None;
    }

    let result: Result<Value, String> = match method {
        // --- Jira ---
        "jira.ext.connect" => {
            let site_url = opt_str(&params, &["siteUrl", "baseUrl"]).unwrap_or("");
            let email = opt_str(&params, &["email"]).unwrap_or("");
            let api_token = opt_str(&params, &["apiToken", "token"]).unwrap_or("");
            let auth_type = opt_str(&params, &["authType"]);
            manager
                .jira_connect(site_url, email, api_token, auth_type)
                .await
        }
        "jira.ext.disconnect" => {
            let site_id = opt_str(&params, &["siteId"]);
            manager.jira_disconnect(site_id)
        }
        "jira.ext.status" | "jira.ext.readStatus" => manager.jira_read_status(),
        "jira.ext.testConnection" => {
            let site_id = opt_str(&params, &["siteId"]);
            manager.jira_test_connection(site_id).await
        }
        "jira.ext.selectSite" => {
            let site_id = opt_str(&params, &["siteId"]).unwrap_or("");
            manager.jira_select_site(site_id)
        }
        "jira.ext.listProjects" => {
            let site_id = opt_str(&params, &["siteId"]);
            manager.jira_list_projects(site_id).await
        }
        "jira.ext.listIssues" => {
            let filter = opt_str(&params, &["filter"]).unwrap_or("assigned");
            let limit = params
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
                .unwrap_or(50);
            let site_id = opt_str(&params, &["siteId"]);
            let filters_obj = params.get("filters");
            let statuses: Vec<String> = filters_obj
                .and_then(|f| f.get("statuses"))
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(ToOwned::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            let current_sprint = filters_obj
                .and_then(|f| f.get("currentSprint"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            manager
                .jira_list_issues(filter, &statuses, current_sprint, limit, site_id)
                .await
        }
        "jira.ext.searchIssues" => {
            let jql = opt_str(&params, &["jql", "query"]).unwrap_or("ORDER BY updated DESC");
            let limit = params
                .get("limit")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
                .unwrap_or(50);
            let site_id = opt_str(&params, &["siteId"]);
            manager.jira_search_issues(jql, limit, site_id).await
        }
        "jira.ext.getIssue" => {
            let key = opt_str(&params, &["key"]).unwrap_or("");
            let site_id = opt_str(&params, &["siteId"]);
            manager.jira_get_issue(key, site_id, false).await
        }
        "jira.ext.lookupIssueSummary" => {
            let key = opt_str(&params, &["key"]).unwrap_or("");
            let site_id = opt_str(&params, &["siteId"]);
            manager.jira_get_issue(key, site_id, true).await
        }
        "jira.ext.issueComments" => {
            let key = opt_str(&params, &["key"]).unwrap_or("");
            let site_id = opt_str(&params, &["siteId"]);
            manager.jira_issue_comments(key, site_id).await
        }
        "jira.ext.createIssue" => manager.jira_create_issue(&params).await,
        "jira.ext.updateIssue" => manager.jira_update_issue(&params).await,
        "jira.ext.addIssueComment" => {
            let key = opt_str(&params, &["key"]).unwrap_or("");
            let body = opt_str(&params, &["body"]).unwrap_or("");
            let site_id = opt_str(&params, &["siteId"]);
            manager.jira_add_issue_comment(key, body, site_id).await
        }
        "jira.ext.listTransitions" => {
            let key = opt_str(&params, &["key"]).unwrap_or("");
            let site_id = opt_str(&params, &["siteId"]);
            manager.jira_list_transitions(key, site_id).await
        }
        "jira.ext.listIssueTypes" => {
            let proj = opt_str(&params, &["projectIdOrKey", "projectKey"]).unwrap_or("");
            let site_id = opt_str(&params, &["siteId"]);
            manager.jira_list_issue_types(proj, site_id).await
        }
        "jira.ext.listPriorities" => {
            let site_id = opt_str(&params, &["siteId"]);
            manager.jira_list_priorities(site_id).await
        }
        "jira.ext.listAssignableUsers" => {
            let key = opt_str(&params, &["key"]);
            let proj = opt_str(&params, &["projectIdOrKey", "projectKey"]);
            let query = opt_str(&params, &["query"]);
            let site_id = opt_str(&params, &["siteId"]);
            manager
                .jira_list_assignable_users(key, proj, query, site_id)
                .await
        }
        "jira.ext.searchUsers" => {
            let query = opt_str(&params, &["query"]);
            let site_id = opt_str(&params, &["siteId"]);
            manager.jira_search_users(query, site_id).await
        }
        "jira.ext.listCreateFields" => {
            let proj = opt_str(&params, &["projectIdOrKey", "projectKey"]).unwrap_or("");
            let itype = opt_str(&params, &["issueTypeId"]).unwrap_or("");
            let site_id = opt_str(&params, &["siteId"]);
            manager.jira_list_create_fields(proj, itype, site_id).await
        }
        "jira.ext.listFavouriteFilters" => {
            let site_id = opt_str(&params, &["siteId"]);
            manager.jira_list_favourite_filters(site_id).await
        }
        "jira.ext.getProjectStatusOrder" => {
            let proj = opt_str(&params, &["projectKey", "projectIdOrKey"]).unwrap_or("");
            let site_id = opt_str(&params, &["siteId"]);
            manager.jira_get_project_status_order(proj, site_id).await
        }
        "jira.ext.generateIssueSummary" => manager.jira_generate_issue_summary(&params),
        "jira.ext.cancelGenerateIssueSummary" => {
            let request_id = opt_str(&params, &["requestId"]).unwrap_or("");
            manager.jira_cancel_generate_issue_summary(request_id)
        }
        "jira.ext.getQuickFilters" => manager.jira_get_quick_filters(),
        "jira.ext.setQuickFilters" => manager.jira_set_quick_filters(&params),
        "jira.ext.getSavedFilters" => manager.jira_get_saved_filters(),
        "jira.ext.mutateSavedFilters" => manager.jira_mutate_saved_filters(&params),

        // --- GitLab ---
        "gitlab.ext.connect" => manager.gitlab_connect(&params).await,
        "gitlab.ext.disconnect" => manager.gitlab_disconnect(),
        "gitlab.ext.status" | "gitlab.ext.diagnoseAuth" => manager.gitlab_status().await,
        "gitlab.ext.viewer" => manager.gitlab_viewer().await,
        "gitlab.ext.rateLimit" => {
            let host = opt_str(&params, &["host"]);
            manager.gitlab_rate_limit(host).await
        }
        "gitlab.ext.projectSlug" => manager.gitlab_project_slug(&params).await,
        "gitlab.ext.mrForBranch" => manager.gitlab_mr_for_branch(&params).await,
        "gitlab.ext.getMR" => manager.gitlab_get_mr(&params).await,
        "gitlab.ext.listMRs" | "gitlab.ext.listWorkItems" => manager.gitlab_list_mrs(&params).await,
        "gitlab.ext.updateMR" => manager.gitlab_update_mr(&params).await,
        "gitlab.ext.updateMRState" => manager.gitlab_update_mr_state(&params).await,
        "gitlab.ext.mergeMR" => manager.gitlab_merge_mr(&params).await,
        "gitlab.ext.addMRComment" => manager.gitlab_add_note(&params, true).await,
        "gitlab.ext.listIssues" => manager.gitlab_list_issues(&params).await,
        "gitlab.ext.createIssue" => manager.gitlab_create_issue(&params).await,
        "gitlab.ext.updateIssue" => manager.gitlab_update_issue(&params).await,
        "gitlab.ext.addIssueComment" => manager.gitlab_add_note(&params, false).await,
        "gitlab.ext.listLabels" => manager.gitlab_list_labels(&params).await,
        "gitlab.ext.listAssignableUsers" => manager.gitlab_list_assignable_users(&params).await,
        "gitlab.ext.todos" => manager.gitlab_todos(&params).await,
        "gitlab.ext.workItemDetails" => manager.gitlab_work_item_details(&params).await,
        "gitlab.ext.jobTrace" => manager.gitlab_job_trace(&params).await,
        "gitlab.ext.retryJob" => manager.gitlab_retry_job(&params).await,

        // --- Bitbucket ---
        "bitbucket.ext.connect" => manager.bitbucket_connect(&params).await,
        "bitbucket.ext.disconnect" => manager.bitbucket_disconnect(),
        "bitbucket.ext.status" => manager.bitbucket_status(),
        "bitbucket.ext.listPRs" => manager.bitbucket_list_prs(&params).await,

        _ => return None,
    };

    Some(result)
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("harpia-issue-trackers-{tag}-{}", Uuid::new_v4()));
        let _ = fs::create_dir_all(&dir);
        dir
    }

    #[test]
    fn validates_https_and_blocks_ssrf_urls() {
        assert!(validate_tracker_base_url("https://acme.atlassian.net").is_ok());
        assert!(validate_tracker_base_url("http://127.0.0.1:18080").is_ok());
        assert!(validate_tracker_base_url("http://localhost:8080/jira").is_ok());
        assert!(validate_tracker_base_url("http://[::1]:9000").is_ok());

        assert!(validate_tracker_base_url("http://acme.atlassian.net").is_err());
        assert!(validate_tracker_base_url("file:///etc/passwd").is_err());
        assert!(validate_tracker_base_url("https://169.254.169.254/latest").is_err());
        assert!(validate_tracker_base_url("https://user:pass@acme.atlassian.net").is_err());
        assert!(validate_tracker_base_url("https://0.0.0.0").is_err());
    }

    #[test]
    fn converts_adf_and_text_bidirectionally() {
        let adf = text_to_adf("Line one\nLine two\n\nSecond paragraph");
        assert_eq!(adf["type"], "doc");
        assert_eq!(adf["version"], 1);
        let rendered = jira_body_to_text(&adf);
        assert!(rendered.contains("Line one\nLine two"));
        assert!(rendered.contains("Second paragraph"));

        let complex = json!({
            "type": "doc",
            "version": 1,
            "content": [
                {
                    "type": "heading",
                    "attrs": { "level": 2 },
                    "content": [{ "type": "text", "text": "Summary" }]
                },
                {
                    "type": "bulletList",
                    "content": [
                        {
                            "type": "listItem",
                            "content": [{
                                "type": "paragraph",
                                "content": [{ "type": "text", "text": "First item" }]
                            }]
                        }
                    ]
                }
            ]
        });
        let text = jira_body_to_text(&complex);
        assert!(text.contains("## Summary"));
        assert!(text.contains("- First item"));
    }

    #[test]
    fn persists_quick_and_saved_filters_with_validation() {
        let dir = temp_dir("filters");
        let mgr = IssueTrackersManager::open(&dir);
        assert!(mgr.is_ok());
        let Ok(mgr) = mgr else {
            return;
        };

        let qf = mgr.jira_set_quick_filters(&json!({
            "statuses": ["In Progress", "In Review", "In Progress"]
        }));
        assert!(qf.is_ok());
        if let Ok(v) = qf {
            assert_eq!(v["statuses"].as_array().map(Vec::len), Some(2));
        }

        let saved = mgr.jira_mutate_saved_filters(&json!({
            "kind": "save",
            "filter": { "id": "f1", "name": "My Sprint", "jql": "sprint in openSprints()" }
        }));
        assert!(saved.is_ok());

        // Duplicate name with different id must be rejected.
        let dup = mgr.jira_mutate_saved_filters(&json!({
            "kind": "save",
            "filter": { "id": "f2", "name": "my sprint", "jql": "project = ENG" }
        }));
        assert!(dup.is_err());

        let selected = mgr.jira_mutate_saved_filters(&json!({ "kind": "select", "id": "f1" }));
        assert!(selected.is_ok());
        if let Ok(v) = selected {
            assert_eq!(v["activeFilterId"], "f1");
        }

        // Reload from disk and verify persistence.
        let reloaded = IssueTrackersManager::open(&dir);
        assert!(reloaded.is_ok());
        if let Ok(r) = reloaded {
            let state = r.jira_get_saved_filters().unwrap_or(Value::Null);
            assert_eq!(state["activeFilterId"], "f1");
            assert_eq!(state["filters"].as_array().map(Vec::len), Some(1));
        }

        let deleted = mgr.jira_mutate_saved_filters(&json!({ "kind": "delete", "id": "f1" }));
        assert!(deleted.is_ok());
        if let Ok(v) = deleted {
            assert!(v["activeFilterId"].is_null());
            assert_eq!(v["filters"].as_array().map(Vec::len), Some(0));
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn seals_secrets_with_trackers_aad_and_never_writes_plaintext() {
        let dir = temp_dir("sealing");
        let mgr = IssueTrackersManager::open(&dir);
        assert!(mgr.is_ok());
        let Ok(mgr) = mgr else {
            return;
        };

        let secret = "ATATT3xFfGF0_super_secret_jira_token_98765";
        let blob = mgr.seal_secret(secret);
        assert!(blob.is_ok());
        let Ok(blob) = blob else {
            return;
        };
        assert!(!blob.contains(secret));

        let unsealed = mgr.unseal_secret(&blob);
        assert!(unsealed.is_ok());
        if let Ok(plain) = unsealed {
            assert_eq!(plain.as_str(), secret);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    async fn spawn_mock_http_server(
        responses: HashMap<String, (u16, String)>,
    ) -> Result<(String, tokio::task::JoinHandle<()>), String> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("bind failed: {e}"))?;
        let addr = listener
            .local_addr()
            .map_err(|e| format!("local_addr failed: {e}"))?;
        let handle = tokio::spawn(async move {
            for _ in 0..8 {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 4096];
                let Ok(n) = sock.read(&mut buf).await else {
                    continue;
                };
                let req_text = String::from_utf8_lossy(&buf[..n]);
                let first_line = req_text.lines().next().unwrap_or("");
                let path = first_line.split_whitespace().nth(1).unwrap_or("/");
                let (code, body) = responses
                    .get(path)
                    .cloned()
                    .unwrap_or((404, "{\"message\":\"not found\"}".to_owned()));
                let reply = format!(
                    "HTTP/1.1 {code} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(reply.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });
        Ok((format!("http://{addr}"), handle))
    }

    #[tokio::test]
    async fn jira_and_bitbucket_roundtrip_against_loopback_http_seals_tokens() {
        let dir = temp_dir("loopback");
        let mgr = IssueTrackersManager::open(&dir);
        assert!(mgr.is_ok());
        let Ok(mgr) = mgr else {
            return;
        };

        let mut routes = HashMap::new();
        routes.insert(
            "/rest/api/3/myself".to_owned(),
            (
                200,
                json!({
                    "accountId": "acc-42",
                    "displayName": "Ada Lovelace",
                    "emailAddress": "ada@example.com"
                })
                .to_string(),
            ),
        );
        routes.insert(
            "/rest/api/3/project/search?maxResults=100".to_owned(),
            (
                200,
                json!({
                    "values": [{ "id": "10001", "key": "ENG", "name": "Engineering" }]
                })
                .to_string(),
            ),
        );
        routes.insert(
            "/user".to_owned(),
            (200, json!({ "username": "ada-bb" }).to_string()),
        );
        routes.insert(
            "/repositories/acme/core/pullrequests?state=OPEN&page=1&pagelen=20".to_owned(),
            (
                200,
                json!({
                    "values": [{ "id": 7, "title": "Fix race", "state": "OPEN" }],
                    "page": 1,
                    "pagelen": 20,
                    "size": 1
                })
                .to_string(),
            ),
        );

        let Ok((base_url, server_handle)) = spawn_mock_http_server(routes).await else {
            return;
        };

        let jira_secret = "jira-secret-token-xyz-999";
        let conn = dispatch_issue_trackers_rpc(
            &mgr,
            "jira.ext.connect",
            json!({
                "siteUrl": base_url,
                "email": "ada@example.com",
                "apiToken": jira_secret,
                "authType": "cloud"
            }),
        )
        .await;
        assert!(matches!(conn, Some(Ok(ref v)) if v["ok"] == true));

        let projects = dispatch_issue_trackers_rpc(&mgr, "jira.ext.listProjects", json!({})).await;
        assert!(matches!(projects, Some(Ok(ref v)) if v.as_array().map(Vec::len) == Some(1)));

        let bb_secret = "bb-secret-token-abc-777";
        let bb_conn = dispatch_issue_trackers_rpc(
            &mgr,
            "bitbucket.ext.connect",
            json!({
                "authMode": "token",
                "accessToken": bb_secret,
                "baseUrl": base_url
            }),
        )
        .await;
        assert!(matches!(bb_conn, Some(Ok(ref v)) if v["ok"] == true && v["account"] == "ada-bb"));

        let bb_prs = dispatch_issue_trackers_rpc(
            &mgr,
            "bitbucket.ext.listPRs",
            json!({ "workspace": "acme", "repoSlug": "core" }),
        )
        .await;
        assert!(
            matches!(bb_prs, Some(Ok(ref v)) if v["items"].as_array().map(Vec::len) == Some(1))
        );

        // Verify disk file never contains plaintext secrets.
        let on_disk = fs::read_to_string(mgr.storage_path()).unwrap_or_default();
        assert!(!on_disk.contains(jira_secret));
        assert!(!on_disk.contains(bb_secret));

        let status = dispatch_issue_trackers_rpc(&mgr, "bitbucket.ext.status", json!({})).await;
        assert!(
            matches!(status, Some(Ok(ref v)) if v["configured"] == true && v["credentialProtection"] == "sealed")
        );

        server_handle.abort();
        let _ = fs::remove_dir_all(&dir);
    }
}
