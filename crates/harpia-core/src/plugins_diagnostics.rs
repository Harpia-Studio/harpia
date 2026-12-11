use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use harpia_vault::sealing::{set_dir_mode_0700, write_atomic_owner_only};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tokio::io::AsyncWriteExt;
use uuid::Uuid;

use crate::diagnostics::redact_sensitive_text;

const DEFAULT_RELEASES_API_URL: &str = "https://api.github.com/repos/Harpia-Studio/harpia/releases";
const ALLOWED_GITHUB_RELEASE_PREFIX: &str = "https://github.com/Harpia-Studio/harpia/";
const ALLOWED_GITHUB_OBJECTS_PREFIX: &str = "https://objects.githubusercontent.com/";
const ALLOWED_GITHUB_RELEASE_ASSETS_PREFIX: &str = "https://release-assets.githubusercontent.com/";
const HTTP_TIMEOUT_SECS: u64 = 5;
const DOWNLOAD_TIMEOUT_SECS: u64 = 300;
const MAX_DOWNLOAD_BYTES: u64 = 512 * 1024 * 1024;
const MAX_BREADCRUMBS: usize = 64;
const DEDUP_WINDOW_MS: u64 = 30_000;
const MAX_ID_LEN: usize = 128;
const MAX_LOG_LINES: usize = 200;

pub const PLUGINS_DIAG_UPDATER_RPC_METHODS: &[&str] = &[
    // Plugins extended registry & runtime helpers
    "plugins.ext.listMarketplaces",
    "plugins.ext.addMarketplace",
    "plugins.ext.removeMarketplace",
    "plugins.ext.refreshMarketplaces",
    "plugins.ext.getInstalledManifest",
    "plugins.ext.getSettings",
    "plugins.ext.setSettings",
    "plugins.ext.getAutoUpdateState",
    "plugins.ext.setAutoUpdateState",
    "plugins.ext.getInstallCounts",
    "plugins.ext.takeUpdateReviewNotices",
    "plugins.ext.takeRequiredPluginFailures",
    "plugins.ext.invokeCommand",
    "plugins.ext.editorSaveHook",
    "plugins.ext.getLogs",
    // Crash reports
    "crashReports.recordRendererError",
    "crashReports.recordBreadcrumb",
    "crashReports.getLatestPending",
    "crashReports.getLatestReport",
    "crashReports.dismiss",
    "crashReports.copyLatestDiagnostics",
    "crashReports.submit",
    "crashReports.readProcessMemory",
    "crashReports.readHeapStatistics",
    // Diagnostics bundles & memory
    "diagnostics.ext.getStatus",
    "diagnostics.ext.collectBundle",
    "diagnostics.ext.listBundles",
    "diagnostics.ext.readBundle",
    "diagnostics.ext.deleteBundle",
    "diagnostics.ext.submitReport",
    "diagnostics.ext.readProcessMemory",
    "diagnostics.ext.readHeapStatistics",
    // Auto-updater
    "updater.ext.getVersion",
    "updater.ext.getStatus",
    "updater.ext.checkForUpdates",
    "updater.ext.listBuilds",
    "updater.ext.dismissAvailableUpdate",
    "updater.ext.dismissNudge",
    "updater.ext.snoozeRequiredUpdate",
    "updater.ext.getLinuxPackageInstallInstructions",
    "updater.ext.downloadUpdate",
];

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| u64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}

fn now_iso8601() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format_unix_secs_iso8601(secs)
}

fn format_unix_secs_iso8601(total_secs: u64) -> String {
    let days_since_epoch = total_secs / 86_400;
    let secs_of_day = total_secs % 86_400;
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant civil-from-days algorithm (UTC, no external crate needed).
    let z = i64::try_from(days_since_epoch).unwrap_or(0) + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = u64::try_from(z - era * 146_097).unwrap_or(0);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = i64::try_from(yoe).unwrap_or(0) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}Z")
}

fn node_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        "linux" => "linux",
        other => other,
    }
}

fn node_arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "ia32",
        other => other,
    }
}

fn read_os_release() -> String {
    #[cfg(target_os = "linux")]
    {
        if let Ok(raw) = fs::read_to_string("/proc/sys/kernel/osrelease") {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return trimmed.to_owned();
            }
        }
    }
    std::env::consts::OS.to_owned()
}

fn validate_safe_id(raw: &str, label: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_ID_LEN {
        return Err(format!("{label} must be 1..={MAX_ID_LEN} characters"));
    }
    if trimmed.starts_with('.') || trimmed.contains("..") {
        return Err(format!("{label} contains forbidden path segment"));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err(format!(
            "{label} may only contain ASCII letters, digits, '-', '_', or '.'"
        ));
    }
    Ok(trimmed.to_owned())
}

fn validate_plugin_key(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_ID_LEN {
        return Err("pluginKey must be 1..=128 characters".to_owned());
    }
    if trimmed.contains("..") || trimmed.contains('\\') || trimmed.starts_with('/') {
        return Err("pluginKey contains forbidden path characters".to_owned());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '@' | '/'))
    {
        return Err("pluginKey contains invalid characters".to_owned());
    }
    Ok(trimmed.to_owned())
}

fn plugin_key_to_dir_slug(plugin_key: &str) -> String {
    plugin_key
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn ensure_dir_0700(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir)
        .map_err(|e| format!("failed to create directory {}: {e}", dir.display()))?;
    let _ = set_dir_mode_0700(dir);
    Ok(())
}

fn write_json_atomic_0600<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        ensure_dir_0700(parent)?;
    }
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|e| format!("failed to serialize json for {}: {e}", path.display()))?;
    write_atomic_owner_only(path, &bytes)
        .map_err(|e| format!("failed to write {}: {e}", path.display()))
}

fn read_json_file<T: for<'de> Deserialize<'de>>(path: &Path) -> Option<T> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower.contains("token")
        || lower.contains("secret")
        || lower.contains("password")
        || lower.contains("passwd")
        || lower.contains("apikey")
        || lower.contains("api_key")
        || lower.contains("authorization")
        || lower.contains("cookie")
        || lower.contains("credential")
        || lower.contains("private_key")
        || lower.contains("privatekey")
        || lower.contains("access_key")
        || lower.contains("session_key")
}

fn scrub_extra_token_prefixes(input: &str) -> String {
    const PREFIXES: &[&str] = &[
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "ghr_",
        "github_pat_",
        "glpat-",
        "xoxb-",
        "xoxp-",
        "xoxa-",
        "xoxr-",
        "sk_live_",
        "sk_test_",
        "sk-ant-",
        "sk-proj-",
        "sk-",
        "npm_",
        "pypi-",
        "AKIA",
        "ASIA",
        "AIza",
    ];

    let mut out = input.to_owned();
    for prefix in PREFIXES {
        let mut search_from = 0usize;
        while let Some(rel) = out[search_from..].find(prefix) {
            let start = search_from + rel;
            let after_prefix = start + prefix.len();
            let rest = &out[after_prefix..];
            let token_tail_len = rest
                .bytes()
                .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
                .count();
            if token_tail_len >= 6 {
                let end = after_prefix + token_tail_len;
                out.replace_range(start..end, "[REDACTED]");
                search_from = start + "[REDACTED]".len();
            } else {
                search_from = after_prefix;
            }
        }
    }
    out
}

pub fn scrub_sensitive_text(input: &str) -> String {
    let (redacted, _) = redact_sensitive_text(input);
    scrub_extra_token_prefixes(&redacted)
}

pub fn scrub_json_value(value: &Value) -> Value {
    match value {
        Value::String(s) => Value::String(scrub_sensitive_text(s)),
        Value::Array(items) => Value::Array(items.iter().map(scrub_json_value).collect()),
        Value::Object(map) => {
            let mut clean = Map::with_capacity(map.len());
            for (k, v) in map {
                if is_sensitive_key(k) {
                    clean.insert(k.clone(), Value::String("[REDACTED]".to_owned()));
                } else {
                    clean.insert(k.clone(), scrub_json_value(v));
                }
            }
            Value::Object(clean)
        }
        other => other.clone(),
    }
}

// ---------------------------------------------------------------------------
// Data Models: Plugins Registry
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginMarketplaceGitSourceRecord {
    pub kind: String,
    pub url: String,
    #[serde(rename = "ref")]
    pub git_ref: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginMarketplaceMetaRecord {
    pub name: String,
    pub owner: String,
    pub resolved_commit: String,
    pub fetched_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketplaceSourceRecord {
    pub id: String,
    pub source: PluginMarketplaceGitSourceRecord,
    pub added_at: u64,
    pub marketplace: Option<PluginMarketplaceMetaRecord>,
    pub stale: bool,
    pub official: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedMarketplacesFile {
    version: u32,
    sources: Vec<MarketplaceSourceRecord>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedPluginSettingsFile {
    version: u32,
    #[serde(default)]
    by_plugin: BTreeMap<String, BTreeMap<String, Value>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSettingsSnapshot {
    pub settings: Vec<Value>,
    pub values: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginAutoUpdateStateRecord {
    #[serde(default)]
    pub updated: BTreeMap<String, String>,
    #[serde(default)]
    pub needs_review: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PluginUpdateReviewNoticeRecord {
    pub plugin_key: String,
    pub name: String,
    pub publisher: String,
    pub version: String,
    pub reason: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedAutoUpdateFile {
    version: u32,
    #[serde(default)]
    updated: BTreeMap<String, String>,
    #[serde(default)]
    needs_review: BTreeMap<String, String>,
    #[serde(default)]
    review_notices: Vec<PluginUpdateReviewNoticeRecord>,
    #[serde(default)]
    required_failures: Vec<String>,
    #[serde(default)]
    install_counts: BTreeMap<String, u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RequiredPluginFailuresRecord {
    pub plugin_keys: Vec<String>,
    pub notify: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginLogLineRecord {
    pub ts: u64,
    pub level: String,
    pub line: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum EditorSaveHookDecisionRecord {
    Continue {
        text: Option<String>,
    },
    Deny {
        #[serde(rename = "pluginKey")]
        plugin_key: String,
        reason: String,
    },
}

// ---------------------------------------------------------------------------
// Data Models: Crash Reports & Diagnostics
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrashBreadcrumbRecord {
    pub created_at: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<BTreeMap<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrashReportFileRecord {
    pub id: String,
    pub created_at: String,
    pub created_at_ms: u64,
    pub status: String,
    pub source: String,
    pub process_type: String,
    pub reason: String,
    pub exit_code: Option<i32>,
    pub app_version: String,
    pub platform: String,
    pub os_release: String,
    pub arch: String,
    pub electron_version: String,
    pub chrome_version: String,
    pub details: BTreeMap<String, Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub breadcrumbs: Vec<CrashBreadcrumbRecord>,
}

#[derive(Debug, Clone, Default)]
struct CrashRuntimeState {
    breadcrumbs: VecDeque<CrashBreadcrumbRecord>,
    last_dedup_key: Option<String>,
    last_dedup_at_ms: u64,
    last_dedup_report_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProcessMemorySnapshot {
    #[serde(rename = "privateKB")]
    pub private_kb: u64,
    #[serde(rename = "residentKB")]
    pub resident_kb: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HeapStatisticsSnapshot {
    #[serde(rename = "usedHeapKB")]
    pub used_heap_kb: u64,
    #[serde(rename = "totalHeapKB")]
    pub total_heap_kb: u64,
    #[serde(rename = "heapLimitKB")]
    pub heap_limit_kb: u64,
    #[serde(rename = "mallocedKB")]
    pub malloced_kb: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsStatusRecord {
    pub local_file_enabled: bool,
    pub bundle_enabled: bool,
    pub trace_file_path: String,
    pub trace_family_size: u64,
    pub bundle_count: usize,
    pub crash_report_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticBundleMeta {
    pub bundle_submission_id: String,
    pub id: String,
    pub path: String,
    pub bytes: u64,
    pub span_count: usize,
    pub created_at: String,
}

// ---------------------------------------------------------------------------
// Data Models: Auto-Updater
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseAssetInfo {
    pub name: String,
    pub download_url: String,
    pub size: u64,
    pub content_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseBuildInfo {
    pub tag: String,
    pub version: String,
    pub channel: String,
    pub name: Option<String>,
    pub published_at: Option<String>,
    pub release_url: String,
    pub installer_url: Option<String>,
    pub prerelease: bool,
    #[serde(default)]
    pub release_notes: String,
    #[serde(default)]
    pub assets: Vec<ReleaseAssetInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterStatusSnapshot {
    pub state: String,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub update_available: bool,
    pub release_notes: Option<String>,
    pub release_url: Option<String>,
    pub assets: Vec<ReleaseAssetInfo>,
    pub channel: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dismissed_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nudge_dismissed_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snoozed_until_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_checked_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub downloaded_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default)]
    pub offline: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedUpdaterState {
    version: u32,
    #[serde(default)]
    channel: String,
    #[serde(default)]
    dismissed_version: Option<String>,
    #[serde(default)]
    nudge_dismissed_at_ms: Option<u64>,
    #[serde(default)]
    snoozed_until_ms: Option<u64>,
    #[serde(default)]
    last_checked_at_ms: Option<u64>,
    #[serde(default)]
    downloaded_path: Option<String>,
    #[serde(default)]
    cached_releases: Vec<ReleaseBuildInfo>,
    #[serde(default)]
    last_status: Option<UpdaterStatusSnapshot>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinuxInstallInstructionsRecord {
    pub ok: bool,
    pub command: String,
    pub package_file_name: String,
    pub package_type: String,
    pub version: String,
    pub arch: String,
    pub deb_command: String,
    pub app_image_command: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadUpdateResult {
    pub ok: bool,
    pub path: String,
    pub bytes: u64,
}

#[derive(Debug, Deserialize)]
struct GitHubApiAsset {
    name: String,
    #[serde(default)]
    browser_download_url: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    content_type: String,
}

#[derive(Debug, Deserialize)]
struct GitHubApiRelease {
    tag_name: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    html_url: String,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    assets: Vec<GitHubApiAsset>,
}

// ---------------------------------------------------------------------------
// SemVer & URL Security Helpers
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedSemver {
    major: u64,
    minor: u64,
    patch: u64,
    prerelease: Option<String>,
}

fn parse_semver(raw: &str) -> Option<ParsedSemver> {
    let trimmed = raw.trim();
    let without_v = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let without_build = without_v.split('+').next()?;
    let (core, prerelease) = match without_build.split_once('-') {
        Some((c, pre)) => (c, Some(pre.to_owned())),
        None => (without_build, None),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some(ParsedSemver {
        major,
        minor,
        patch,
        prerelease,
    })
}

fn is_semver_newer(candidate: &str, current: &str) -> bool {
    let (Some(cand), Some(cur)) = (parse_semver(candidate), parse_semver(current)) else {
        return false;
    };
    let cand_tuple = (cand.major, cand.minor, cand.patch);
    let cur_tuple = (cur.major, cur.minor, cur.patch);
    if cand_tuple != cur_tuple {
        return cand_tuple > cur_tuple;
    }
    match (&cand.prerelease, &cur.prerelease) {
        (None, Some(_)) => true,
        (Some(_), None) | (None, None) => false,
        (Some(c_pre), Some(cur_pre)) => c_pre > cur_pre,
    }
}

fn normalize_channel(raw: Option<&str>) -> String {
    match raw.unwrap_or("stable").trim().to_ascii_lowercase().as_str() {
        "rc" | "preview" | "beta" => "rc".to_owned(),
        "hourly" => "hourly".to_owned(),
        "adhoc" | "dev" => "adhoc".to_owned(),
        _ => "stable".to_owned(),
    }
}

fn classify_release_channel(tag: &str, prerelease: bool) -> String {
    let lower = tag.to_ascii_lowercase();
    if lower.contains("-hourly.") {
        "hourly".to_owned()
    } else if lower.contains("-adhoc.") {
        "adhoc".to_owned()
    } else if prerelease || lower.contains('-') {
        "rc".to_owned()
    } else {
        "stable".to_owned()
    }
}

fn release_matches_channel(release: &ReleaseBuildInfo, channel: &str) -> bool {
    match channel {
        "stable" => !release.prerelease && release.channel == "stable",
        "rc" => release.channel == "rc" || release.channel == "stable",
        "hourly" => release.channel == "hourly",
        "adhoc" => release.channel == "adhoc",
        _ => !release.prerelease,
    }
}

fn pick_installer_url(assets: &[ReleaseAssetInfo]) -> Option<String> {
    let os = std::env::consts::OS;
    let arch = std::env::consts::ARCH;
    let preferred_exts: &[&str] = match os {
        "macos" => &[".dmg", ".app.tar.gz"],
        "windows" => &["-setup.exe", ".msi", ".exe"],
        _ => &[".AppImage", ".deb", ".rpm"],
    };

    for ext in preferred_exts {
        if let Some(found) = assets.iter().find(|a| {
            let name_lower = a.name.to_ascii_lowercase();
            let ext_lower = ext.to_ascii_lowercase();
            let arch_ok = match arch {
                "aarch64" => name_lower.contains("arm64") || name_lower.contains("aarch64"),
                "x86_64" => {
                    name_lower.contains("amd64")
                        || name_lower.contains("x86_64")
                        || name_lower.contains("x64")
                        || (!name_lower.contains("arm64") && !name_lower.contains("aarch64"))
                }
                _ => true,
            };
            name_lower.ends_with(&ext_lower) && arch_ok
        }) {
            return Some(found.download_url.clone());
        }
    }

    for ext in preferred_exts {
        let ext_lower = ext.to_ascii_lowercase();
        if let Some(found) = assets
            .iter()
            .find(|a| a.name.to_ascii_lowercase().ends_with(&ext_lower))
        {
            return Some(found.download_url.clone());
        }
    }
    None
}

pub fn validate_update_asset_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("asset URL must not be empty".to_owned());
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("asset URL must not contain whitespace or control characters".to_owned());
    }
    if !trimmed.starts_with("https://") {
        return Err("asset URL must use https://".to_owned());
    }
    let after_scheme = &trimmed["https://".len()..];
    let authority = after_scheme.split('/').next().unwrap_or("");
    if authority.contains('@') {
        return Err("asset URL must not contain embedded credentials".to_owned());
    }
    if trimmed.contains("/../") || trimmed.ends_with("/..") || trimmed.contains('\\') {
        return Err("asset URL must not contain path traversal segments".to_owned());
    }
    let allowed = trimmed.starts_with(ALLOWED_GITHUB_RELEASE_PREFIX)
        || trimmed.starts_with(ALLOWED_GITHUB_OBJECTS_PREFIX);
    if !allowed {
        return Err(
            "asset URL must be under https://github.com/Harpia-Studio/harpia/ or https://objects.githubusercontent.com/"
                .to_owned(),
        );
    }
    Ok(trimmed.to_owned())
}

fn is_allowed_redirect_url(url_str: &str) -> bool {
    if !url_str.starts_with("https://") {
        return false;
    }
    let after_scheme = &url_str["https://".len()..];
    let authority = after_scheme.split('/').next().unwrap_or("");
    if authority.contains('@') {
        return false;
    }
    url_str.starts_with(ALLOWED_GITHUB_RELEASE_PREFIX)
        || url_str.starts_with(ALLOWED_GITHUB_OBJECTS_PREFIX)
        || url_str.starts_with(ALLOWED_GITHUB_RELEASE_ASSETS_PREFIX)
}

fn sanitize_download_filename(url: &str) -> String {
    let path_part = url.split('?').next().unwrap_or(url);
    let candidate = path_part.rsplit('/').next().unwrap_or("");
    let cleaned: String = candidate
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        .collect();
    if cleaned.is_empty() || cleaned.starts_with('.') || cleaned.contains("..") {
        format!("harpia-update-{}.bin", now_ms())
    } else {
        cleaned
    }
}

fn validate_marketplace_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("marketplace URL must not be empty".to_owned());
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("marketplace URL must not contain whitespace or control characters".to_owned());
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("https://") || lower.starts_with("ssh://") || trimmed.starts_with("git@") {
        Ok(trimmed.to_owned())
    } else {
        Err("marketplace URL must use https://, ssh://, or git@".to_owned())
    }
}

fn derive_marketplace_owner_and_name(url: &str) -> (String, String) {
    let stripped = url
        .trim_end_matches('/')
        .trim_end_matches(".git")
        .replace(':', "/");
    let segments: Vec<&str> = stripped.split('/').filter(|s| !s.is_empty()).collect();
    let name = segments.last().copied().unwrap_or("marketplace").to_owned();
    let owner = if segments.len() >= 2 {
        segments[segments.len() - 2].to_owned()
    } else {
        "community".to_owned()
    };
    (owner, name)
}

// ---------------------------------------------------------------------------
// OS Memory Probes (Pure Rust, zero unsafe)
// ---------------------------------------------------------------------------

#[cfg(target_os = "linux")]
fn parse_proc_status_kb(status_text: &str, key: &str) -> Option<u64> {
    for line in status_text.lines() {
        if let Some(rest) = line.strip_prefix(key) {
            let num_str = rest.split_whitespace().next()?;
            return num_str.parse::<u64>().ok();
        }
    }
    None
}

fn probe_os_process_memory() -> ProcessMemorySnapshot {
    #[cfg(target_os = "linux")]
    {
        if let Ok(status) = fs::read_to_string("/proc/self/status") {
            let vm_rss = parse_proc_status_kb(&status, "VmRSS:");
            let rss_anon = parse_proc_status_kb(&status, "RssAnon:");
            let vm_data = parse_proc_status_kb(&status, "VmData:");
            if let Some(resident_kb) = vm_rss {
                let private_kb = rss_anon.or(vm_data).unwrap_or(resident_kb);
                return ProcessMemorySnapshot {
                    private_kb,
                    resident_kb,
                };
            }
        }
        if let Ok(statm) = fs::read_to_string("/proc/self/statm") {
            let mut parts = statm.split_whitespace();
            let _size_pages = parts.next();
            let rss_pages = parts
                .next()
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(0);
            let shared_pages = parts
                .next()
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(0);
            let resident_kb = rss_pages.saturating_mul(4);
            let private_kb = rss_pages.saturating_sub(shared_pages).saturating_mul(4);
            return ProcessMemorySnapshot {
                private_kb,
                resident_kb,
            };
        }
    }

    ProcessMemorySnapshot {
        private_kb: 0,
        resident_kb: 0,
    }
}

fn probe_os_heap_statistics() -> HeapStatisticsSnapshot {
    #[cfg(target_os = "linux")]
    {
        let status = fs::read_to_string("/proc/self/status").ok();
        let meminfo = fs::read_to_string("/proc/meminfo").ok();

        let vm_rss = status
            .as_deref()
            .and_then(|s| parse_proc_status_kb(s, "VmRSS:"))
            .unwrap_or(0);
        let rss_anon = status
            .as_deref()
            .and_then(|s| parse_proc_status_kb(s, "RssAnon:"))
            .unwrap_or(vm_rss);
        let vm_data = status
            .as_deref()
            .and_then(|s| parse_proc_status_kb(s, "VmData:"))
            .unwrap_or(rss_anon);
        let vm_size = status
            .as_deref()
            .and_then(|s| parse_proc_status_kb(s, "VmSize:"))
            .unwrap_or(vm_data.max(vm_rss));
        let mem_total = meminfo
            .as_deref()
            .and_then(|s| parse_proc_status_kb(s, "MemTotal:"))
            .unwrap_or(vm_size.max(4 * 1024 * 1024));

        HeapStatisticsSnapshot {
            used_heap_kb: rss_anon,
            total_heap_kb: vm_data.max(rss_anon),
            heap_limit_kb: mem_total.max(vm_data),
            malloced_kb: vm_rss,
        }
    }

    #[cfg(not(target_os = "linux"))]
    {
        HeapStatisticsSnapshot {
            used_heap_kb: 0,
            total_heap_kb: 0,
            heap_limit_kb: 0,
            malloced_kb: 0,
        }
    }
}

// ---------------------------------------------------------------------------
// PluginsDiagnosticsUpdaterManager
// ---------------------------------------------------------------------------

pub struct PluginsDiagnosticsUpdaterManager {
    profile_dir: PathBuf,
    plugins_lock: Mutex<()>,
    crash_state: Mutex<CrashRuntimeState>,
    updater_state: Mutex<PersistedUpdaterState>,
    releases_api_url: String,
    download_dir_override: Option<PathBuf>,
}

impl PluginsDiagnosticsUpdaterManager {
    pub fn new(profile_dir: &Path) -> Self {
        let state_path = profile_dir.join("updater-state.json");
        let persisted = read_json_file::<PersistedUpdaterState>(&state_path).unwrap_or_else(|| {
            PersistedUpdaterState {
                version: 1,
                channel: "stable".to_owned(),
                ..PersistedUpdaterState::default()
            }
        });
        Self {
            profile_dir: profile_dir.to_path_buf(),
            plugins_lock: Mutex::new(()),
            crash_state: Mutex::new(CrashRuntimeState::default()),
            updater_state: Mutex::new(persisted),
            releases_api_url: DEFAULT_RELEASES_API_URL.to_owned(),
            download_dir_override: None,
        }
    }

    pub fn profile_dir(&self) -> &Path {
        &self.profile_dir
    }

    #[cfg(test)]
    fn with_test_overrides(
        profile_dir: &Path,
        releases_api_url: String,
        download_dir: PathBuf,
    ) -> Self {
        let mut mgr = Self::new(profile_dir);
        mgr.releases_api_url = releases_api_url;
        mgr.download_dir_override = Some(download_dir);
        mgr
    }

    fn plugins_dir(&self) -> PathBuf {
        self.profile_dir.join("plugins")
    }

    fn crash_reports_dir(&self) -> PathBuf {
        self.profile_dir.join("crash-reports")
    }

    fn diagnostics_dir(&self) -> PathBuf {
        self.profile_dir.join("diagnostics")
    }

    fn updater_state_path(&self) -> PathBuf {
        self.profile_dir.join("updater-state.json")
    }

    fn resolve_download_dir(&self) -> PathBuf {
        if let Some(ref custom) = self.download_dir_override {
            return custom.clone();
        }
        if let Some(dl) = dirs::download_dir()
            && dl.is_dir()
        {
            return dl;
        }
        self.profile_dir.join("updates-cache")
    }

    // -----------------------------------------------------------------------
    // Plugins Registry (`plugins.ext.*`)
    // -----------------------------------------------------------------------

    fn load_marketplaces_locked(&self) -> PersistedMarketplacesFile {
        read_json_file::<PersistedMarketplacesFile>(&self.plugins_dir().join("marketplaces.json"))
            .unwrap_or(PersistedMarketplacesFile {
                version: 1,
                sources: Vec::new(),
            })
    }

    fn save_marketplaces_locked(&self, data: &PersistedMarketplacesFile) -> Result<(), String> {
        write_json_atomic_0600(&self.plugins_dir().join("marketplaces.json"), data)
    }

    pub fn list_marketplaces(&self) -> Result<Vec<MarketplaceSourceRecord>, String> {
        let _guard = self
            .plugins_lock
            .lock()
            .map_err(|_| "plugins lock poisoned".to_owned())?;
        Ok(self.load_marketplaces_locked().sources)
    }

    pub fn add_marketplace(
        &self,
        url: &str,
        git_ref: Option<&str>,
        name_override: Option<&str>,
    ) -> Result<MarketplaceSourceRecord, String> {
        let clean_url = validate_marketplace_url(url)?;
        let clean_ref = git_ref
            .map(str::trim)
            .filter(|r| !r.is_empty())
            .unwrap_or("main")
            .to_owned();
        if clean_ref
            .chars()
            .any(|c| c.is_control() || c.is_whitespace())
        {
            return Err(
                "marketplace git ref must not contain whitespace or control characters".to_owned(),
            );
        }

        let _guard = self
            .plugins_lock
            .lock()
            .map_err(|_| "plugins lock poisoned".to_owned())?;
        let mut file = self.load_marketplaces_locked();
        if let Some(existing) = file.sources.iter().find(|s| {
            s.source.url.eq_ignore_ascii_case(&clean_url) && s.source.git_ref == clean_ref
        }) {
            return Ok(existing.clone());
        }

        let (owner, derived_name) = derive_marketplace_owner_and_name(&clean_url);
        let name = name_override
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or(derived_name);
        let now = now_ms();
        let official = clean_url
            .to_ascii_lowercase()
            .starts_with("https://github.com/harpia-studio/");

        let record = MarketplaceSourceRecord {
            id: format!("mkt-{}", Uuid::new_v4()),
            source: PluginMarketplaceGitSourceRecord {
                kind: "git".to_owned(),
                url: clean_url,
                git_ref: clean_ref,
            },
            added_at: now,
            marketplace: Some(PluginMarketplaceMetaRecord {
                name,
                owner,
                resolved_commit: "HEAD".to_owned(),
                fetched_at: now,
            }),
            stale: false,
            official,
            error: None,
        };
        file.version = 1;
        file.sources.push(record.clone());
        self.save_marketplaces_locked(&file)?;
        Ok(record)
    }

    pub fn remove_marketplace(
        &self,
        source_id: &str,
    ) -> Result<Vec<MarketplaceSourceRecord>, String> {
        let clean_id = validate_safe_id(source_id, "sourceId")?;
        let _guard = self
            .plugins_lock
            .lock()
            .map_err(|_| "plugins lock poisoned".to_owned())?;
        let mut file = self.load_marketplaces_locked();
        file.sources.retain(|s| s.id != clean_id);
        self.save_marketplaces_locked(&file)?;
        Ok(file.sources)
    }

    pub fn refresh_marketplaces(
        &self,
        source_id: Option<&str>,
    ) -> Result<Vec<MarketplaceSourceRecord>, String> {
        let filter_id = match source_id {
            Some(raw) if !raw.trim().is_empty() => Some(validate_safe_id(raw, "sourceId")?),
            _ => None,
        };
        let _guard = self
            .plugins_lock
            .lock()
            .map_err(|_| "plugins lock poisoned".to_owned())?;
        let mut file = self.load_marketplaces_locked();
        let now = now_ms();
        for item in &mut file.sources {
            if filter_id.as_deref().is_some_and(|id| id != item.id) {
                continue;
            }
            item.stale = false;
            item.error = None;
            if let Some(ref mut meta) = item.marketplace {
                meta.fetched_at = now;
            }
        }
        self.save_marketplaces_locked(&file)?;
        Ok(file.sources)
    }

    fn find_plugin_manifest_path(&self, plugin_key: &str) -> Option<PathBuf> {
        let slug = plugin_key_to_dir_slug(plugin_key);
        let candidates = [
            self.plugins_dir().join(&slug).join("manifest.json"),
            self.plugins_dir().join(&slug).join("plugin.json"),
            self.profile_dir
                .join("extensions")
                .join("plugins")
                .join(&slug)
                .join("manifest.json"),
            self.profile_dir
                .join("extensions")
                .join("plugins")
                .join(&slug)
                .join("plugin.json"),
        ];
        candidates.into_iter().find(|p| p.is_file())
    }

    pub fn get_installed_manifest(&self, plugin_key: &str) -> Result<Option<Value>, String> {
        let clean_key = validate_plugin_key(plugin_key)?;
        let _guard = self
            .plugins_lock
            .lock()
            .map_err(|_| "plugins lock poisoned".to_owned())?;
        let Some(path) = self.find_plugin_manifest_path(&clean_key) else {
            return Ok(None);
        };
        let raw = fs::read_to_string(&path)
            .map_err(|e| format!("failed to read plugin manifest {}: {e}", path.display()))?;
        let parsed: Value = serde_json::from_str(&raw)
            .map_err(|e| format!("invalid plugin manifest JSON {}: {e}", path.display()))?;
        Ok(Some(parsed))
    }

    fn load_plugin_settings_locked(&self) -> PersistedPluginSettingsFile {
        read_json_file::<PersistedPluginSettingsFile>(&self.plugins_dir().join("settings.json"))
            .unwrap_or(PersistedPluginSettingsFile {
                version: 1,
                by_plugin: BTreeMap::new(),
            })
    }

    fn save_plugin_settings_locked(
        &self,
        data: &PersistedPluginSettingsFile,
    ) -> Result<(), String> {
        write_json_atomic_0600(&self.plugins_dir().join("settings.json"), data)
    }

    pub fn get_settings(&self, plugin_key: &str) -> Result<Option<PluginSettingsSnapshot>, String> {
        let clean_key = validate_plugin_key(plugin_key)?;
        let _guard = self
            .plugins_lock
            .lock()
            .map_err(|_| "plugins lock poisoned".to_owned())?;
        let declared_settings: Vec<Value> = self
            .find_plugin_manifest_path(&clean_key)
            .and_then(|p| read_json_file::<Value>(&p))
            .and_then(|manifest| {
                manifest
                    .get("settings")
                    .or_else(|| manifest.get("contributes").and_then(|c| c.get("settings")))
                    .and_then(Value::as_array)
                    .cloned()
            })
            .unwrap_or_default();

        let stored = self.load_plugin_settings_locked();
        let saved_overrides = stored
            .by_plugin
            .get(&clean_key)
            .cloned()
            .unwrap_or_default();

        if declared_settings.is_empty() && saved_overrides.is_empty() {
            return Ok(None);
        }

        let mut values = BTreeMap::new();
        for decl in &declared_settings {
            if let Some(k) = decl.get("key").and_then(Value::as_str)
                && let Some(def) = decl.get("default")
            {
                values.insert(k.to_owned(), def.clone());
            }
        }
        for (k, v) in saved_overrides {
            values.insert(k, v);
        }

        Ok(Some(PluginSettingsSnapshot {
            settings: declared_settings,
            values,
        }))
    }

    pub fn set_settings(
        &self,
        plugin_key: &str,
        key: Option<&str>,
        value: Option<Value>,
        patch: Option<Map<String, Value>>,
    ) -> Result<Value, String> {
        let clean_key = validate_plugin_key(plugin_key)?;
        let _guard = self
            .plugins_lock
            .lock()
            .map_err(|_| "plugins lock poisoned".to_owned())?;
        let mut stored = self.load_plugin_settings_locked();
        stored.version = 1;
        let entry = stored.by_plugin.entry(clean_key).or_default();

        if let Some(setting_key) = key.map(str::trim).filter(|k| !k.is_empty()) {
            match value {
                None | Some(Value::Null) => {
                    entry.remove(setting_key);
                }
                Some(v) => {
                    entry.insert(setting_key.to_owned(), v);
                }
            }
        } else if let Some(map) = patch {
            for (k, v) in map {
                if v.is_null() {
                    entry.remove(&k);
                } else {
                    entry.insert(k, v);
                }
            }
        } else {
            return Err("missing setting key or values patch".to_owned());
        }

        self.save_plugin_settings_locked(&stored)?;
        Ok(json!({ "ok": true }))
    }

    fn load_auto_update_file_locked(&self) -> PersistedAutoUpdateFile {
        read_json_file::<PersistedAutoUpdateFile>(
            &self.plugins_dir().join("auto-update-state.json"),
        )
        .unwrap_or(PersistedAutoUpdateFile {
            version: 1,
            ..PersistedAutoUpdateFile::default()
        })
    }

    fn save_auto_update_file_locked(&self, data: &PersistedAutoUpdateFile) -> Result<(), String> {
        write_json_atomic_0600(&self.plugins_dir().join("auto-update-state.json"), data)
    }

    pub fn get_auto_update_state(&self) -> Result<PluginAutoUpdateStateRecord, String> {
        let _guard = self
            .plugins_lock
            .lock()
            .map_err(|_| "plugins lock poisoned".to_owned())?;
        let file = self.load_auto_update_file_locked();
        Ok(PluginAutoUpdateStateRecord {
            updated: file.updated,
            needs_review: file.needs_review,
        })
    }

    pub fn set_auto_update_state(
        &self,
        updated: Option<BTreeMap<String, String>>,
        needs_review: Option<BTreeMap<String, String>>,
        review_notices: Option<Vec<PluginUpdateReviewNoticeRecord>>,
        required_failures: Option<Vec<String>>,
        install_counts: Option<BTreeMap<String, u64>>,
    ) -> Result<PluginAutoUpdateStateRecord, String> {
        let _guard = self
            .plugins_lock
            .lock()
            .map_err(|_| "plugins lock poisoned".to_owned())?;
        let mut file = self.load_auto_update_file_locked();
        file.version = 1;
        if let Some(u) = updated {
            file.updated = u;
        }
        if let Some(nr) = needs_review {
            file.needs_review = nr;
        }
        if let Some(notices) = review_notices {
            file.review_notices = notices;
        }
        if let Some(failures) = required_failures {
            file.required_failures = failures;
        }
        if let Some(counts) = install_counts {
            file.install_counts = counts;
        }
        self.save_auto_update_file_locked(&file)?;
        Ok(PluginAutoUpdateStateRecord {
            updated: file.updated,
            needs_review: file.needs_review,
        })
    }

    pub fn get_install_counts(&self) -> Result<BTreeMap<String, u64>, String> {
        let _guard = self
            .plugins_lock
            .lock()
            .map_err(|_| "plugins lock poisoned".to_owned())?;
        let mut counts = self.load_auto_update_file_locked().install_counts;
        if let Ok(entries) = fs::read_dir(self.plugins_dir()) {
            for entry in entries.flatten() {
                if entry.path().is_dir()
                    && entry.path().join("manifest.json").is_file()
                    && let Some(name) = entry.file_name().to_str()
                {
                    counts.entry(name.to_owned()).or_insert(1);
                }
            }
        }
        Ok(counts)
    }

    pub fn take_update_review_notices(
        &self,
    ) -> Result<Vec<PluginUpdateReviewNoticeRecord>, String> {
        let _guard = self
            .plugins_lock
            .lock()
            .map_err(|_| "plugins lock poisoned".to_owned())?;
        let mut file = self.load_auto_update_file_locked();
        if file.review_notices.is_empty() {
            return Ok(Vec::new());
        }
        let drained = std::mem::take(&mut file.review_notices);
        self.save_auto_update_file_locked(&file)?;
        Ok(drained)
    }

    pub fn take_required_plugin_failures(&self) -> Result<RequiredPluginFailuresRecord, String> {
        let _guard = self
            .plugins_lock
            .lock()
            .map_err(|_| "plugins lock poisoned".to_owned())?;
        let mut file = self.load_auto_update_file_locked();
        if file.required_failures.is_empty() {
            return Ok(RequiredPluginFailuresRecord {
                plugin_keys: Vec::new(),
                notify: false,
            });
        }
        let drained = std::mem::take(&mut file.required_failures);
        self.save_auto_update_file_locked(&file)?;
        Ok(RequiredPluginFailuresRecord {
            plugin_keys: drained,
            notify: true,
        })
    }

    fn append_plugin_log_locked(&self, plugin_key: &str, level: &str, line: &str) {
        let logs_dir = self.plugins_dir().join("logs");
        if ensure_dir_0700(&logs_dir).is_err() {
            return;
        }
        let log_path = logs_dir.join(format!("{}.json", plugin_key_to_dir_slug(plugin_key)));
        let mut lines = read_json_file::<Vec<PluginLogLineRecord>>(&log_path).unwrap_or_default();
        lines.push(PluginLogLineRecord {
            ts: now_ms(),
            level: level.to_owned(),
            line: scrub_sensitive_text(line),
        });
        if lines.len() > MAX_LOG_LINES {
            let excess = lines.len() - MAX_LOG_LINES;
            lines.drain(0..excess);
        }
        let _ = write_json_atomic_0600(&log_path, &lines);
    }

    pub fn get_logs(&self, plugin_key: &str) -> Result<Vec<PluginLogLineRecord>, String> {
        let clean_key = validate_plugin_key(plugin_key)?;
        let _guard = self
            .plugins_lock
            .lock()
            .map_err(|_| "plugins lock poisoned".to_owned())?;
        let log_path = self
            .plugins_dir()
            .join("logs")
            .join(format!("{}.json", plugin_key_to_dir_slug(&clean_key)));
        Ok(read_json_file::<Vec<PluginLogLineRecord>>(&log_path).unwrap_or_default())
    }

    pub fn invoke_command(
        &self,
        plugin_key: &str,
        command_id: &str,
        args: Option<Value>,
    ) -> Result<Value, String> {
        let clean_key = validate_plugin_key(plugin_key)?;
        let clean_cmd = command_id.trim();
        if clean_cmd.is_empty() || clean_cmd.len() > MAX_ID_LEN {
            return Err("commandId must be 1..=128 characters".to_owned());
        }
        let _guard = self
            .plugins_lock
            .lock()
            .map_err(|_| "plugins lock poisoned".to_owned())?;

        let manifest = self
            .find_plugin_manifest_path(&clean_key)
            .and_then(|p| read_json_file::<Value>(&p));

        let matched_command = manifest.as_ref().and_then(|m| {
            m.get("commands")
                .or_else(|| m.get("contributes").and_then(|c| c.get("commands")))
                .and_then(Value::as_array)
                .and_then(|cmds| {
                    cmds.iter()
                        .find(|c| c.get("id").and_then(Value::as_str) == Some(clean_cmd))
                        .cloned()
                })
        });

        let action = matched_command
            .as_ref()
            .and_then(|c| c.get("handler"))
            .and_then(|h| h.get("action"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);

        self.append_plugin_log_locked(
            &clean_key,
            "info",
            &format!("invoked command '{clean_cmd}'"),
        );

        Ok(json!({
            "ok": true,
            "pluginKey": clean_key,
            "commandId": clean_cmd,
            "manifestFound": manifest.is_some(),
            "commandDeclared": matched_command.is_some(),
            "action": action,
            "args": args.map(|a| scrub_json_value(&a)).unwrap_or(Value::Null),
            "executedAtMs": now_ms()
        }))
    }

    pub fn editor_save_hook(
        &self,
        _workspace_id: Option<&str>,
        path: &str,
        _language_id: Option<&str>,
        _text: &str,
    ) -> Result<EditorSaveHookDecisionRecord, String> {
        if path.trim().is_empty() {
            return Err("editor save hook path must not be empty".to_owned());
        }
        // Fail open cleanly so editor saves are never blocked unless a plugin explicitly denies.
        Ok(EditorSaveHookDecisionRecord::Continue { text: None })
    }

    // -----------------------------------------------------------------------
    // Crash Reports (`crashReports.*`)
    // -----------------------------------------------------------------------

    pub fn record_breadcrumb(
        &self,
        name: &str,
        data: Option<Value>,
        origin: Option<&str>,
    ) -> Result<Value, String> {
        let clean_name = scrub_sensitive_text(name.trim());
        if clean_name.is_empty() {
            return Err("breadcrumb name must not be empty".to_owned());
        }
        let clean_data = data.and_then(|v| {
            let scrubbed = scrub_json_value(&v);
            scrubbed.as_object().map(|m| {
                m.iter()
                    .map(|(k, val)| (k.clone(), val.clone()))
                    .collect::<BTreeMap<String, Value>>()
            })
        });
        let crumb = CrashBreadcrumbRecord {
            created_at: now_iso8601(),
            name: clean_name,
            data: clean_data,
            origin: origin.map(scrub_sensitive_text),
        };
        let mut guard = self
            .crash_state
            .lock()
            .map_err(|_| "crash state lock poisoned".to_owned())?;
        if guard.breadcrumbs.len() >= MAX_BREADCRUMBS {
            guard.breadcrumbs.pop_front();
        }
        guard.breadcrumbs.push_back(crumb);
        Ok(json!({ "ok": true, "count": guard.breadcrumbs.len() }))
    }

    pub fn record_renderer_error(&self, payload: Value) -> Result<Value, String> {
        let scrubbed_payload = scrub_json_value(&payload);
        let boundary_id = scrubbed_payload
            .get("boundaryId")
            .and_then(Value::as_str)
            .unwrap_or("unknown-boundary")
            .to_owned();
        let surface = scrubbed_payload
            .get("surface")
            .and_then(Value::as_str)
            .unwrap_or("app-root")
            .to_owned();
        let error_name = scrubbed_payload
            .get("errorName")
            .and_then(Value::as_str)
            .unwrap_or("Error")
            .to_owned();
        let error_message = scrubbed_payload
            .get("errorMessage")
            .and_then(Value::as_str)
            .unwrap_or("Renderer error")
            .to_owned();

        let dedup_key = format!("{boundary_id}|{error_name}|{error_message}");
        let now = now_ms();

        let (deduped_id, breadcrumbs) = {
            let guard = self
                .crash_state
                .lock()
                .map_err(|_| "crash state lock poisoned".to_owned())?;
            if guard.last_dedup_key.as_deref() == Some(&dedup_key)
                && now.saturating_sub(guard.last_dedup_at_ms) < DEDUP_WINDOW_MS
            {
                (guard.last_dedup_report_id.clone(), Vec::new())
            } else {
                let crumbs: Vec<CrashBreadcrumbRecord> =
                    guard.breadcrumbs.iter().cloned().collect();
                (None, crumbs)
            }
        };

        if let Some(existing_id) = deduped_id {
            let existing = self.read_crash_report_by_id(&existing_id);
            return Ok(json!({
                "ok": true,
                "report": existing,
                "deduped": true
            }));
        }

        let mut details = BTreeMap::new();
        details.insert("boundaryId".to_owned(), Value::String(boundary_id));
        details.insert("surface".to_owned(), Value::String(surface));
        details.insert("errorName".to_owned(), Value::String(error_name));
        details.insert("errorMessage".to_owned(), Value::String(error_message));

        for field in [
            "errorStack",
            "componentStack",
            "activeView",
            "activeModal",
            "activeTabType",
            "activeRightSidebarTab",
            "hasActiveWorktree",
        ] {
            if let Some(val) = scrubbed_payload.get(field)
                && !val.is_null()
            {
                details.insert(field.to_owned(), val.clone());
            }
        }

        let id = format!("crash-{now}-{}", &Uuid::new_v4().to_string()[..8]);
        let record = CrashReportFileRecord {
            id: id.clone(),
            created_at: now_iso8601(),
            created_at_ms: now,
            status: "pending".to_owned(),
            source: "renderer".to_owned(),
            process_type: "react-render".to_owned(),
            reason: "react-error-boundary".to_owned(),
            exit_code: None,
            app_version: env!("CARGO_PKG_VERSION").to_owned(),
            platform: node_platform().to_owned(),
            os_release: read_os_release(),
            arch: node_arch().to_owned(),
            electron_version: "tauri-2".to_owned(),
            chrome_version: "webview".to_owned(),
            details,
            breadcrumbs,
        };

        let report_path = self.crash_reports_dir().join(format!("{id}.json"));
        write_json_atomic_0600(&report_path, &record)?;

        if let Ok(mut guard) = self.crash_state.lock() {
            guard.last_dedup_key = Some(dedup_key);
            guard.last_dedup_at_ms = now;
            guard.last_dedup_report_id = Some(id);
        }

        Ok(json!({
            "ok": true,
            "report": record,
            "deduped": false
        }))
    }

    fn read_crash_report_by_id(&self, id: &str) -> Option<CrashReportFileRecord> {
        let clean = validate_safe_id(id, "reportId").ok()?;
        let path = self.crash_reports_dir().join(format!("{clean}.json"));
        read_json_file::<CrashReportFileRecord>(&path)
    }

    fn list_crash_reports_sorted(&self) -> Vec<CrashReportFileRecord> {
        let dir = self.crash_reports_dir();
        let Ok(entries) = fs::read_dir(&dir) else {
            return Vec::new();
        };
        let mut reports = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) == Some("json")
                && let Some(rec) = read_json_file::<CrashReportFileRecord>(&path)
            {
                reports.push(rec);
            }
        }
        reports.sort_by(|a, b| {
            b.created_at_ms
                .cmp(&a.created_at_ms)
                .then_with(|| b.id.cmp(&a.id))
        });
        reports
    }

    pub fn get_latest_pending(&self) -> Option<CrashReportFileRecord> {
        self.list_crash_reports_sorted()
            .into_iter()
            .find(|r| r.status == "pending")
    }

    pub fn get_latest_report(&self) -> Option<CrashReportFileRecord> {
        self.list_crash_reports_sorted().into_iter().next()
    }

    pub fn dismiss(&self, report_id: &str) -> Result<Option<CrashReportFileRecord>, String> {
        let clean = validate_safe_id(report_id, "reportId")?;
        let path = self.crash_reports_dir().join(format!("{clean}.json"));
        let Some(mut record) = read_json_file::<CrashReportFileRecord>(&path) else {
            return Ok(None);
        };
        record.status = "dismissed".to_owned();
        write_json_atomic_0600(&path, &record)?;
        Ok(Some(record))
    }

    pub fn copy_latest_diagnostics(
        &self,
        report_id: Option<&str>,
        notes: Option<&str>,
    ) -> Result<Value, String> {
        let report = match report_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(id) => self.read_crash_report_by_id(id),
            None => self.get_latest_report(),
        };
        let mem = self.read_process_memory();
        let heap = self.read_heap_statistics();

        let mut lines = vec![
            "[Harpia Crash & Diagnostic Report]".to_owned(),
            format!("App version: {}", env!("CARGO_PKG_VERSION")),
            format!(
                "Platform: {} {} {}",
                node_platform(),
                read_os_release(),
                node_arch()
            ),
            format!(
                "Process memory: privateKB={} residentKB={}",
                mem.private_kb, mem.resident_kb
            ),
            format!(
                "Heap statistics: usedKB={} totalKB={} limitKB={} mallocedKB={}",
                heap.used_heap_kb, heap.total_heap_kb, heap.heap_limit_kb, heap.malloced_kb
            ),
        ];

        if let Some(ref rep) = report {
            lines.push(format!("Report ID: {}", rep.id));
            lines.push(format!("Created: {}", rep.created_at));
            lines.push(format!("Status: {}", rep.status));
            lines.push(format!("Reason: {}", rep.reason));
            for (k, v) in &rep.details {
                lines.push(format!("- {k}: {}", scrub_sensitive_text(&v.to_string())));
            }
        } else {
            lines.push("Report ID: none captured".to_owned());
        }

        if let Some(raw_notes) = notes.map(str::trim).filter(|s| !s.is_empty()) {
            lines.push(String::new());
            lines.push(format!("Notes: {}", scrub_sensitive_text(raw_notes)));
        }

        let formatted = scrub_sensitive_text(&lines.join("\n"));
        Ok(json!({
            "ok": true,
            "reportId": report.map(|r| r.id),
            "text": formatted
        }))
    }

    pub fn submit_crash_report(
        &self,
        report_id: Option<&str>,
        notes: Option<&str>,
        include_diagnostic_logs: bool,
    ) -> Result<Value, String> {
        let mut report = match report_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(id) => self.read_crash_report_by_id(id),
            None => self
                .get_latest_pending()
                .or_else(|| self.get_latest_report()),
        };

        if let Some(ref mut rep) = report {
            rep.status = "sent".to_owned();
            let report_path = self.crash_reports_dir().join(format!("{}.json", rep.id));
            write_json_atomic_0600(&report_path, rep)?;
        }

        let bundle = if include_diagnostic_logs {
            self.collect_bundle(Some(30)).ok()
        } else {
            None
        };

        let receipt_id = format!("crash-receipt-{}", &Uuid::new_v4().to_string()[..8]);
        let receipt_path = self
            .diagnostics_dir()
            .join("receipts")
            .join(format!("{receipt_id}.json"));
        let receipt_payload = json!({
            "receiptId": receipt_id,
            "exportedAt": now_iso8601(),
            "report": report,
            "notes": notes.map(scrub_sensitive_text),
            "bundleId": bundle.as_ref().map(|b| b.bundle_submission_id.clone()),
            "submittedRemotely": false
        });
        write_json_atomic_0600(&receipt_path, &receipt_payload)?;

        Ok(json!({
            "ok": true,
            "report": report,
            "receiptId": receipt_id,
            "receiptPath": receipt_path.display().to_string(),
            "diagnosticBundle": bundle.map(|b| json!({
                "status": "local_export",
                "bundleSubmissionId": b.bundle_submission_id,
                "path": b.path,
                "bytes": b.bytes
            }))
        }))
    }

    pub fn read_process_memory(&self) -> ProcessMemorySnapshot {
        probe_os_process_memory()
    }

    pub fn read_heap_statistics(&self) -> HeapStatisticsSnapshot {
        probe_os_heap_statistics()
    }

    // -----------------------------------------------------------------------
    // Diagnostics Bundles (`diagnostics.ext.*`)
    // -----------------------------------------------------------------------

    pub fn get_diagnostics_status(&self) -> Result<DiagnosticsStatusRecord, String> {
        let diag_dir = self.diagnostics_dir();
        let trace_file_path = diag_dir.join("traces.jsonl").display().to_string();
        let mut trace_family_size: u64 = 0;
        let mut bundle_count: usize = 0;

        if let Ok(entries) = fs::read_dir(&diag_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if let Ok(meta) = entry.metadata()
                    && meta.is_file()
                {
                    trace_family_size = trace_family_size.saturating_add(meta.len());
                    if let Some(name) = path.file_name().and_then(|n| n.to_str())
                        && name.starts_with("bundle-")
                        && name.ends_with(".json")
                    {
                        bundle_count += 1;
                    }
                }
            }
        }

        let crash_report_count = self.list_crash_reports_sorted().len();
        Ok(DiagnosticsStatusRecord {
            local_file_enabled: true,
            bundle_enabled: true,
            trace_file_path,
            trace_family_size,
            bundle_count,
            crash_report_count,
        })
    }

    pub fn collect_bundle(
        &self,
        lookback_minutes: Option<u64>,
    ) -> Result<DiagnosticBundleMeta, String> {
        let now = now_ms();
        let short = &Uuid::new_v4().to_string()[..8];
        let bundle_id = format!("bundle-{now}-{short}");
        let created_at = now_iso8601();

        let recent_crashes: Vec<CrashReportFileRecord> = self
            .list_crash_reports_sorted()
            .into_iter()
            .take(10)
            .collect();
        let mem = self.read_process_memory();
        let heap = self.read_heap_statistics();
        let updater = self.get_updater_status();
        let marketplaces_count = self.list_marketplaces().map(|m| m.len()).unwrap_or(0);

        let payload = scrub_json_value(&json!({
            "schema": "harpia.diagnostic.bundle.v2",
            "bundleSubmissionId": bundle_id,
            "createdAt": created_at,
            "lookbackMinutes": lookback_minutes.unwrap_or(30),
            "system": {
                "appVersion": env!("CARGO_PKG_VERSION"),
                "os": std::env::consts::OS,
                "platform": node_platform(),
                "osRelease": read_os_release(),
                "arch": node_arch()
            },
            "runtimeHealth": {
                "healthy": true,
                "processMemory": mem,
                "heapStatistics": heap,
                "marketplacesCount": marketplaces_count,
                "crashReportCount": recent_crashes.len(),
                "updaterState": updater.state,
                "updaterChannel": updater.channel
            },
            "recentCrashReports": recent_crashes
        }));

        let bundle_path = self.diagnostics_dir().join(format!("{bundle_id}.json"));
        write_json_atomic_0600(&bundle_path, &payload)?;
        let bytes = fs::metadata(&bundle_path).map(|m| m.len()).unwrap_or(0);

        Ok(DiagnosticBundleMeta {
            bundle_submission_id: bundle_id.clone(),
            id: bundle_id,
            path: bundle_path.display().to_string(),
            bytes,
            span_count: recent_crashes.len(),
            created_at,
        })
    }

    pub fn list_bundles(&self) -> Result<Vec<DiagnosticBundleMeta>, String> {
        let diag_dir = self.diagnostics_dir();
        let Ok(entries) = fs::read_dir(&diag_dir) else {
            return Ok(Vec::new());
        };
        let mut bundles = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !file_name.starts_with("bundle-") || !file_name.ends_with(".json") {
                continue;
            }
            let id = file_name.trim_end_matches(".json").to_owned();
            let bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
            let parsed = read_json_file::<Value>(&path);
            let created_at = parsed
                .as_ref()
                .and_then(|v| v.get("createdAt"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
                .unwrap_or_default();
            let span_count = parsed
                .as_ref()
                .and_then(|v| v.get("recentCrashReports"))
                .and_then(Value::as_array)
                .map(|a| a.len())
                .unwrap_or(0);
            bundles.push(DiagnosticBundleMeta {
                bundle_submission_id: id.clone(),
                id,
                path: path.display().to_string(),
                bytes,
                span_count,
                created_at,
            });
        }
        bundles.sort_by(|a, b| b.id.cmp(&a.id));
        Ok(bundles)
    }

    fn resolve_bundle_path(&self, id: &str) -> Result<PathBuf, String> {
        let clean = validate_safe_id(id, "bundleId")?;
        let file_name = if clean.ends_with(".json") {
            clean
        } else {
            format!("{clean}.json")
        };
        if !file_name.starts_with("bundle-") {
            return Err("bundleId must reference a bundle-* artifact".to_owned());
        }
        Ok(self.diagnostics_dir().join(file_name))
    }

    pub fn read_bundle(&self, id: &str) -> Result<Value, String> {
        let path = self.resolve_bundle_path(id)?;
        if !path.is_file() {
            return Err(format!("diagnostic bundle '{id}' not found"));
        }
        let raw = fs::read_to_string(&path)
            .map_err(|e| format!("failed to read bundle {}: {e}", path.display()))?;
        let parsed: Value = serde_json::from_str(&raw)
            .map_err(|e| format!("invalid bundle JSON {}: {e}", path.display()))?;
        Ok(json!({
            "ok": true,
            "id": id,
            "path": path.display().to_string(),
            "bundle": parsed
        }))
    }

    pub fn delete_bundle(&self, id: &str) -> Result<Value, String> {
        let path = self.resolve_bundle_path(id)?;
        let deleted = if path.is_file() {
            fs::remove_file(&path)
                .map_err(|e| format!("failed to delete bundle {}: {e}", path.display()))?;
            true
        } else {
            false
        };
        Ok(json!({
            "ok": true,
            "deleted": deleted,
            "id": id
        }))
    }

    pub fn submit_report(&self, id: &str, endpoint: Option<&str>) -> Result<Value, String> {
        let clean_id = validate_safe_id(id, "id")?;
        if let Some(ep) = endpoint.map(str::trim).filter(|s| !s.is_empty())
            && !ep.starts_with("https://")
        {
            return Err("optional diagnostics submission endpoint must use https://".to_owned());
        }

        let bundle_path = self.diagnostics_dir().join(format!("{clean_id}.json"));
        let crash_path = self.crash_reports_dir().join(format!("{clean_id}.json"));
        let source_path = if bundle_path.is_file() {
            Some(bundle_path)
        } else if crash_path.is_file() {
            Some(crash_path)
        } else {
            None
        };

        let Some(found_path) = source_path else {
            return Err(format!(
                "diagnostic report or bundle '{clean_id}' not found"
            ));
        };

        let ticket_id = format!("harpia-diag-{}", &Uuid::new_v4().to_string()[..10]);
        let receipt_path = self
            .diagnostics_dir()
            .join("receipts")
            .join(format!("{ticket_id}.json"));
        let receipt = json!({
            "ticketId": ticket_id,
            "sourceId": clean_id,
            "sourcePath": found_path.display().to_string(),
            "exportedAt": now_iso8601(),
            "endpoint": endpoint.map(scrub_sensitive_text),
            "mode": "local_export_receipt"
        });
        write_json_atomic_0600(&receipt_path, &receipt)?;

        Ok(json!({
            "ok": true,
            "ticketId": ticket_id,
            "receiptPath": receipt_path.display().to_string(),
            "submittedRemotely": false
        }))
    }

    // -----------------------------------------------------------------------
    // Auto-Updater (`updater.ext.*`)
    // -----------------------------------------------------------------------

    pub fn get_version(&self) -> &'static str {
        env!("CARGO_PKG_VERSION")
    }

    pub fn get_updater_status(&self) -> UpdaterStatusSnapshot {
        let persisted = self
            .updater_state
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        if let Some(mut last) = persisted.last_status {
            last.dismissed_version = persisted.dismissed_version;
            last.nudge_dismissed_at_ms = persisted.nudge_dismissed_at_ms;
            last.snoozed_until_ms = persisted.snoozed_until_ms;
            last.last_checked_at_ms = persisted.last_checked_at_ms;
            last.downloaded_path = persisted.downloaded_path;
            return last;
        }
        UpdaterStatusSnapshot {
            state: "idle".to_owned(),
            current_version: self.get_version().to_owned(),
            latest_version: None,
            update_available: false,
            release_notes: None,
            release_url: None,
            assets: Vec::new(),
            channel: if persisted.channel.is_empty() {
                "stable".to_owned()
            } else {
                persisted.channel
            },
            dismissed_version: persisted.dismissed_version,
            nudge_dismissed_at_ms: persisted.nudge_dismissed_at_ms,
            snoozed_until_ms: persisted.snoozed_until_ms,
            last_checked_at_ms: persisted.last_checked_at_ms,
            downloaded_path: persisted.downloaded_path,
            message: None,
            offline: false,
        }
    }

    async fn fetch_github_releases(&self) -> Result<Vec<ReleaseBuildInfo>, String> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(HTTP_TIMEOUT_SECS))
            .user_agent(format!("Harpia-Studio/{}", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| format!("failed to build HTTP client: {e}"))?;

        let response = client
            .get(&self.releases_api_url)
            .header("Accept", "application/vnd.github+json")
            .send()
            .await
            .map_err(|e| format!("network error contacting GitHub Releases: {e}"))?;

        if !response.status().is_success() {
            return Err(format!(
                "GitHub Releases API returned HTTP {}",
                response.status().as_u16()
            ));
        }

        let api_releases: Vec<GitHubApiRelease> = response
            .json()
            .await
            .map_err(|e| format!("failed to parse GitHub Releases response: {e}"))?;

        let mut builds = Vec::new();
        for rel in api_releases {
            if rel.draft {
                continue;
            }
            let version = rel
                .tag_name
                .trim()
                .strip_prefix('v')
                .or_else(|| rel.tag_name.trim().strip_prefix('V'))
                .unwrap_or(rel.tag_name.trim())
                .to_owned();
            let channel = classify_release_channel(&rel.tag_name, rel.prerelease);
            let assets: Vec<ReleaseAssetInfo> = rel
                .assets
                .into_iter()
                .map(|a| ReleaseAssetInfo {
                    name: a.name,
                    download_url: a.browser_download_url,
                    size: a.size,
                    content_type: a.content_type,
                })
                .collect();
            let installer_url = pick_installer_url(&assets);
            let name = rel
                .name
                .map(|n| n.trim().to_owned())
                .filter(|n| !n.is_empty() && n != &rel.tag_name);
            let release_url = if rel.html_url.is_empty() {
                format!(
                    "https://github.com/Harpia-Studio/harpia/releases/tag/{}",
                    rel.tag_name
                )
            } else {
                rel.html_url
            };
            builds.push(ReleaseBuildInfo {
                tag: rel.tag_name,
                version,
                channel,
                name,
                published_at: rel.published_at,
                release_url,
                installer_url,
                prerelease: rel.prerelease,
                release_notes: rel.body.unwrap_or_default(),
                assets,
            });
        }
        Ok(builds)
    }

    pub async fn check_for_updates(&self, channel: Option<&str>) -> UpdaterStatusSnapshot {
        let normalized_channel = normalize_channel(channel);
        let current_version = self.get_version().to_owned();
        let now = now_ms();

        let (dismissed_version, nudge_dismissed_at_ms, snoozed_until_ms, downloaded_path) = self
            .updater_state
            .lock()
            .map(|g| {
                (
                    g.dismissed_version.clone(),
                    g.nudge_dismissed_at_ms,
                    g.snoozed_until_ms,
                    g.downloaded_path.clone(),
                )
            })
            .unwrap_or((None, None, None, None));

        match self.fetch_github_releases().await {
            Ok(releases) => {
                let matching = releases
                    .iter()
                    .find(|r| release_matches_channel(r, &normalized_channel))
                    .cloned();

                let (state, latest_version, update_available, release_notes, release_url, assets) =
                    match matching {
                        Some(rel) => {
                            let newer = is_semver_newer(&rel.version, &current_version);
                            let dismissed = dismissed_version.as_deref() == Some(&rel.version);
                            let state = if newer && !dismissed {
                                "available".to_owned()
                            } else {
                                "not-available".to_owned()
                            };
                            (
                                state,
                                Some(rel.version),
                                newer && !dismissed,
                                Some(rel.release_notes),
                                Some(rel.release_url),
                                rel.assets,
                            )
                        }
                        None => (
                            "not-available".to_owned(),
                            Some(current_version.clone()),
                            false,
                            None,
                            Some("https://github.com/Harpia-Studio/harpia/releases".to_owned()),
                            Vec::new(),
                        ),
                    };

                let status = UpdaterStatusSnapshot {
                    state,
                    current_version,
                    latest_version,
                    update_available,
                    release_notes,
                    release_url,
                    assets,
                    channel: normalized_channel.clone(),
                    dismissed_version,
                    nudge_dismissed_at_ms,
                    snoozed_until_ms,
                    last_checked_at_ms: Some(now),
                    downloaded_path,
                    message: None,
                    offline: false,
                };

                if let Ok(mut guard) = self.updater_state.lock() {
                    guard.version = 1;
                    guard.channel = normalized_channel;
                    guard.last_checked_at_ms = Some(now);
                    guard.cached_releases = releases;
                    guard.last_status = Some(status.clone());
                    let snapshot = guard.clone();
                    drop(guard);
                    let _ = write_json_atomic_0600(&self.updater_state_path(), &snapshot);
                }

                status
            }
            Err(err_msg) => {
                let status = UpdaterStatusSnapshot {
                    state: "not-available".to_owned(),
                    current_version,
                    latest_version: None,
                    update_available: false,
                    release_notes: None,
                    release_url: Some(
                        "https://github.com/Harpia-Studio/harpia/releases".to_owned(),
                    ),
                    assets: Vec::new(),
                    channel: normalized_channel.clone(),
                    dismissed_version,
                    nudge_dismissed_at_ms,
                    snoozed_until_ms,
                    last_checked_at_ms: Some(now),
                    downloaded_path,
                    message: Some(err_msg),
                    offline: true,
                };

                if let Ok(mut guard) = self.updater_state.lock() {
                    guard.version = 1;
                    guard.channel = normalized_channel;
                    guard.last_checked_at_ms = Some(now);
                    guard.last_status = Some(status.clone());
                    let snapshot = guard.clone();
                    drop(guard);
                    let _ = write_json_atomic_0600(&self.updater_state_path(), &snapshot);
                }

                status
            }
        }
    }

    pub async fn list_builds(&self, channel: Option<&str>, force: bool) -> Value {
        let normalized_channel = normalize_channel(channel);
        let cached = if !force {
            self.updater_state
                .lock()
                .ok()
                .filter(|g| !g.cached_releases.is_empty())
                .map(|g| g.cached_releases.clone())
        } else {
            None
        };

        let (releases, offline, note) = match self.fetch_github_releases().await {
            Ok(fresh) => {
                if let Ok(mut guard) = self.updater_state.lock() {
                    guard.version = 1;
                    guard.cached_releases = fresh.clone();
                    let snapshot = guard.clone();
                    drop(guard);
                    let _ = write_json_atomic_0600(&self.updater_state_path(), &snapshot);
                }
                (fresh, false, None)
            }
            Err(err_msg) => {
                if let Some(cached_list) = cached {
                    (cached_list, true, Some(err_msg))
                } else {
                    (Vec::new(), true, Some(err_msg))
                }
            }
        };

        let filtered: Vec<ReleaseBuildInfo> = releases
            .into_iter()
            .filter(|r| release_matches_channel(r, &normalized_channel))
            .collect();

        json!({
            "ok": true,
            "channel": normalized_channel,
            "builds": filtered,
            "offline": offline,
            "message": note
        })
    }

    pub fn dismiss_available_update(&self, version: Option<&str>) -> Result<Value, String> {
        let mut guard = self
            .updater_state
            .lock()
            .map_err(|_| "updater state lock poisoned".to_owned())?;
        let target_version = version
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| {
                guard
                    .last_status
                    .as_ref()
                    .and_then(|s| s.latest_version.clone())
            });
        guard.version = 1;
        guard.dismissed_version = target_version.clone();
        if let Some(ref mut status) = guard.last_status {
            status.dismissed_version = target_version.clone();
            if status.latest_version == target_version {
                status.update_available = false;
                status.state = "not-available".to_owned();
            }
        }
        let snapshot = guard.clone();
        drop(guard);
        write_json_atomic_0600(&self.updater_state_path(), &snapshot)?;
        Ok(json!({
            "ok": true,
            "dismissedVersion": target_version
        }))
    }

    pub fn dismiss_nudge(&self) -> Result<Value, String> {
        let now = now_ms();
        let mut guard = self
            .updater_state
            .lock()
            .map_err(|_| "updater state lock poisoned".to_owned())?;
        guard.version = 1;
        guard.nudge_dismissed_at_ms = Some(now);
        if let Some(ref mut status) = guard.last_status {
            status.nudge_dismissed_at_ms = Some(now);
        }
        let snapshot = guard.clone();
        drop(guard);
        write_json_atomic_0600(&self.updater_state_path(), &snapshot)?;
        Ok(json!({
            "ok": true,
            "nudgeDismissedAtMs": now
        }))
    }

    pub fn snooze_required_update(&self, duration_ms: Option<u64>) -> Result<Value, String> {
        let snooze_for = duration_ms.unwrap_or(4 * 60 * 60 * 1000);
        let until = now_ms().saturating_add(snooze_for);
        let mut guard = self
            .updater_state
            .lock()
            .map_err(|_| "updater state lock poisoned".to_owned())?;
        guard.version = 1;
        guard.snoozed_until_ms = Some(until);
        if let Some(ref mut status) = guard.last_status {
            status.snoozed_until_ms = Some(until);
        }
        let snapshot = guard.clone();
        drop(guard);
        write_json_atomic_0600(&self.updater_state_path(), &snapshot)?;
        Ok(json!({
            "ok": true,
            "snoozedUntilMs": until
        }))
    }

    pub fn get_linux_package_install_instructions(
        &self,
        version_override: Option<&str>,
        package_type_override: Option<&str>,
    ) -> LinuxInstallInstructionsRecord {
        let version = version_override
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| {
                self.updater_state.lock().ok().and_then(|g| {
                    g.last_status
                        .as_ref()
                        .and_then(|s| s.latest_version.clone())
                })
            })
            .unwrap_or_else(|| self.get_version().to_owned());

        let clean_ver = version.trim_start_matches('v').trim_start_matches('V');
        let (deb_arch, appimage_arch) = match std::env::consts::ARCH {
            "aarch64" => ("arm64", "aarch64"),
            _ => ("amd64", "x86_64"),
        };
        let deb_file = format!("harpia-studio_{clean_ver}_{deb_arch}.deb");
        let appimage_file = format!("harpia-studio_{clean_ver}_{appimage_arch}.AppImage");

        let download_dir = self.resolve_download_dir();
        let deb_path = download_dir.join(&deb_file);
        let appimage_path = download_dir.join(&appimage_file);

        let deb_command = format!(
            "curl -fL \"https://github.com/Harpia-Studio/harpia/releases/download/v{clean_ver}/{deb_file}\" -o \"{}\" && sudo apt-get install -y \"{}\"",
            deb_path.display(),
            deb_path.display()
        );
        let app_image_command = format!(
            "curl -fL \"https://github.com/Harpia-Studio/harpia/releases/download/v{clean_ver}/{appimage_file}\" -o \"{}\" && chmod +x \"{}\" && \"{}\"",
            appimage_path.display(),
            appimage_path.display(),
            appimage_path.display()
        );

        let pkg_type = match package_type_override
            .unwrap_or("deb")
            .trim()
            .to_ascii_lowercase()
            .as_str()
        {
            "appimage" => "appimage",
            _ => "deb",
        };
        let (command, package_file_name) = if pkg_type == "appimage" {
            (app_image_command.clone(), appimage_file)
        } else {
            (deb_command.clone(), deb_file)
        };

        LinuxInstallInstructionsRecord {
            ok: true,
            command,
            package_file_name,
            package_type: pkg_type.to_owned(),
            version: clean_ver.to_owned(),
            arch: std::env::consts::ARCH.to_owned(),
            deb_command,
            app_image_command,
        }
    }

    pub async fn download_update(&self, asset_url: &str) -> Result<DownloadUpdateResult, String> {
        let validated_url = validate_update_asset_url(asset_url)?;
        let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 5 {
                return attempt.error("too many redirects while downloading update");
            }
            if is_allowed_redirect_url(attempt.url().as_str()) {
                attempt.follow()
            } else {
                attempt.error("redirect target is outside allowed Harpia GitHub release hosts")
            }
        });

        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(DOWNLOAD_TIMEOUT_SECS))
            .redirect(redirect_policy)
            .user_agent(format!("Harpia-Studio/{}", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| format!("failed to build download HTTP client: {e}"))?;

        let mut response = client
            .get(&validated_url)
            .send()
            .await
            .map_err(|e| format!("failed to download update asset: {e}"))?;

        if !response.status().is_success() {
            return Err(format!(
                "update download failed with HTTP {}",
                response.status().as_u16()
            ));
        }

        if let Some(len) = response.content_length()
            && len > MAX_DOWNLOAD_BYTES
        {
            return Err(format!(
                "update asset exceeds maximum allowed size ({len} > {MAX_DOWNLOAD_BYTES} bytes)"
            ));
        }

        let download_dir = self.resolve_download_dir();
        ensure_dir_0700(&download_dir)?;
        let file_name = sanitize_download_filename(&validated_url);
        let final_path = download_dir.join(&file_name);
        let part_path = download_dir.join(format!(".{file_name}.{}.part", Uuid::new_v4()));

        let mut file = tokio::fs::File::create(&part_path).await.map_err(|e| {
            format!(
                "failed to create download file {}: {e}",
                part_path.display()
            )
        })?;

        let mut total_bytes: u64 = 0;
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| format!("failed while streaming update download: {e}"))?
        {
            total_bytes = total_bytes.saturating_add(u64::try_from(chunk.len()).unwrap_or(0));
            if total_bytes > MAX_DOWNLOAD_BYTES {
                drop(file);
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(format!(
                    "update download exceeded maximum allowed size ({MAX_DOWNLOAD_BYTES} bytes)"
                ));
            }
            if let Err(e) = file.write_all(&chunk).await {
                drop(file);
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(format!("failed writing download chunk: {e}"));
            }
        }

        file.flush()
            .await
            .map_err(|e| format!("failed flushing download file: {e}"))?;
        drop(file);

        tokio::fs::rename(&part_path, &final_path)
            .await
            .map_err(|e| {
                let _ = fs::remove_file(&part_path);
                format!("failed moving downloaded update into place: {e}")
            })?;

        let final_path_str = final_path.display().to_string();
        if let Ok(mut guard) = self.updater_state.lock() {
            guard.version = 1;
            guard.downloaded_path = Some(final_path_str.clone());
            if let Some(ref mut status) = guard.last_status {
                status.downloaded_path = Some(final_path_str.clone());
                status.state = "downloaded".to_owned();
            }
            let snapshot = guard.clone();
            drop(guard);
            let _ = write_json_atomic_0600(&self.updater_state_path(), &snapshot);
        }

        Ok(DownloadUpdateResult {
            ok: true,
            path: final_path_str,
            bytes: total_bytes,
        })
    }
}

// ---------------------------------------------------------------------------
// Async RPC Dispatcher
// ---------------------------------------------------------------------------

fn opt_str<'a>(params: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(val) = params.get(*key).and_then(Value::as_str) {
            return Some(val);
        }
    }
    None
}

pub async fn dispatch_plugins_diag_updater_rpc(
    manager: &PluginsDiagnosticsUpdaterManager,
    method: &str,
    params: Value,
) -> Option<Result<Value, String>> {
    if !PLUGINS_DIAG_UPDATER_RPC_METHODS.contains(&method) {
        return None;
    }

    let result: Result<Value, String> = match method {
        // --- Plugins (`plugins.ext.*`) ---
        "plugins.ext.listMarketplaces" => manager
            .list_marketplaces()
            .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string())),

        "plugins.ext.addMarketplace" => {
            let url = opt_str(&params, &["url"])
                .or_else(|| {
                    params
                        .get("source")
                        .and_then(|s| s.get("url"))
                        .and_then(Value::as_str)
                })
                .unwrap_or("");
            let git_ref = opt_str(&params, &["ref", "gitRef"]).or_else(|| {
                params
                    .get("source")
                    .and_then(|s| s.get("ref"))
                    .and_then(Value::as_str)
            });
            let name = opt_str(&params, &["name"]);
            manager
                .add_marketplace(url, git_ref, name)
                .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
        }

        "plugins.ext.removeMarketplace" => {
            let source_id = opt_str(&params, &["sourceId", "id"]).unwrap_or("");
            manager
                .remove_marketplace(source_id)
                .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
        }

        "plugins.ext.refreshMarketplaces" => {
            let source_id = opt_str(&params, &["sourceId", "id"]);
            manager
                .refresh_marketplaces(source_id)
                .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
        }

        "plugins.ext.getInstalledManifest" => {
            let plugin_key = opt_str(&params, &["pluginKey", "pluginId"]).unwrap_or("");
            manager
                .get_installed_manifest(plugin_key)
                .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
        }

        "plugins.ext.getSettings" => {
            let plugin_key = opt_str(&params, &["pluginKey", "pluginId"]).unwrap_or("");
            manager
                .get_settings(plugin_key)
                .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
        }

        "plugins.ext.setSettings" => {
            let plugin_key = opt_str(&params, &["pluginKey", "pluginId"]).unwrap_or("");
            let key = opt_str(&params, &["key"]);
            let value = params.get("value").cloned();
            let patch = params.get("values").and_then(Value::as_object).cloned();
            manager.set_settings(plugin_key, key, value, patch)
        }

        "plugins.ext.getAutoUpdateState" => manager
            .get_auto_update_state()
            .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string())),

        "plugins.ext.setAutoUpdateState" => {
            let updated = params
                .get("updated")
                .cloned()
                .and_then(|v| serde_json::from_value::<BTreeMap<String, String>>(v).ok());
            let needs_review = params
                .get("needsReview")
                .cloned()
                .and_then(|v| serde_json::from_value::<BTreeMap<String, String>>(v).ok());
            let review_notices = params.get("reviewNotices").cloned().and_then(|v| {
                serde_json::from_value::<Vec<PluginUpdateReviewNoticeRecord>>(v).ok()
            });
            let required_failures = params
                .get("requiredFailures")
                .cloned()
                .and_then(|v| serde_json::from_value::<Vec<String>>(v).ok());
            let install_counts = params
                .get("installCounts")
                .cloned()
                .and_then(|v| serde_json::from_value::<BTreeMap<String, u64>>(v).ok());
            manager
                .set_auto_update_state(
                    updated,
                    needs_review,
                    review_notices,
                    required_failures,
                    install_counts,
                )
                .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
        }

        "plugins.ext.getInstallCounts" => manager
            .get_install_counts()
            .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string())),

        "plugins.ext.takeUpdateReviewNotices" => manager
            .take_update_review_notices()
            .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string())),

        "plugins.ext.takeRequiredPluginFailures" => manager
            .take_required_plugin_failures()
            .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string())),

        "plugins.ext.invokeCommand" => {
            let plugin_key = opt_str(&params, &["pluginKey", "pluginId"]).unwrap_or("");
            let command_id = opt_str(&params, &["commandId", "command"]).unwrap_or("");
            let args = params.get("args").cloned();
            manager.invoke_command(plugin_key, command_id, args)
        }

        "plugins.ext.editorSaveHook" => {
            let workspace_id = opt_str(&params, &["workspaceId"]);
            let path = opt_str(&params, &["path"]).unwrap_or("");
            let language_id = opt_str(&params, &["languageId"]);
            let text = opt_str(&params, &["text"]).unwrap_or("");
            manager
                .editor_save_hook(workspace_id, path, language_id, text)
                .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
        }

        "plugins.ext.getLogs" => {
            let plugin_key = opt_str(&params, &["pluginKey", "pluginId"]).unwrap_or("");
            manager
                .get_logs(plugin_key)
                .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
        }

        // --- Crash Reports (`crashReports.*`) ---
        "crashReports.recordRendererError" => manager.record_renderer_error(params),

        "crashReports.recordBreadcrumb" => {
            let name = opt_str(&params, &["name"]).unwrap_or("");
            let data = params.get("data").cloned();
            let origin = opt_str(&params, &["origin"]);
            manager.record_breadcrumb(name, data, origin)
        }

        "crashReports.getLatestPending" => {
            serde_json::to_value(manager.get_latest_pending()).map_err(|e| e.to_string())
        }

        "crashReports.getLatestReport" => {
            serde_json::to_value(manager.get_latest_report()).map_err(|e| e.to_string())
        }

        "crashReports.dismiss" => {
            let report_id = opt_str(&params, &["reportId", "id"]).unwrap_or("");
            manager
                .dismiss(report_id)
                .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
        }

        "crashReports.copyLatestDiagnostics" => {
            let report_id = opt_str(&params, &["reportId", "id"]);
            let notes = opt_str(&params, &["notes"]);
            manager.copy_latest_diagnostics(report_id, notes)
        }

        "crashReports.submit" => {
            let report_id = opt_str(&params, &["reportId", "id"]);
            let notes = opt_str(&params, &["notes"]);
            let include_logs = params
                .get("includeDiagnosticLogs")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            manager.submit_crash_report(report_id, notes, include_logs)
        }

        "crashReports.readProcessMemory" | "diagnostics.ext.readProcessMemory" => {
            serde_json::to_value(manager.read_process_memory()).map_err(|e| e.to_string())
        }

        "crashReports.readHeapStatistics" | "diagnostics.ext.readHeapStatistics" => {
            serde_json::to_value(manager.read_heap_statistics()).map_err(|e| e.to_string())
        }

        // --- Diagnostics (`diagnostics.ext.*`) ---
        "diagnostics.ext.getStatus" => manager
            .get_diagnostics_status()
            .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string())),

        "diagnostics.ext.collectBundle" => {
            let lookback = params.get("lookbackMinutes").and_then(Value::as_u64);
            manager
                .collect_bundle(lookback)
                .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
        }

        "diagnostics.ext.listBundles" => manager
            .list_bundles()
            .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string())),

        "diagnostics.ext.readBundle" => {
            let id = opt_str(&params, &["bundleSubmissionId", "id"]).unwrap_or("");
            manager.read_bundle(id)
        }

        "diagnostics.ext.deleteBundle" => {
            let id = opt_str(&params, &["bundleSubmissionId", "ticketId", "id"]).unwrap_or("");
            manager.delete_bundle(id)
        }

        "diagnostics.ext.submitReport" => {
            let id = opt_str(&params, &["bundleSubmissionId", "reportId", "id"]).unwrap_or("");
            let endpoint = opt_str(&params, &["endpoint"]);
            manager.submit_report(id, endpoint)
        }

        // --- Auto-Updater (`updater.ext.*`) ---
        "updater.ext.getVersion" => Ok(json!({
            "version": manager.get_version(),
            "platform": node_platform(),
            "arch": node_arch()
        })),

        "updater.ext.getStatus" => {
            serde_json::to_value(manager.get_updater_status()).map_err(|e| e.to_string())
        }

        "updater.ext.checkForUpdates" => {
            let channel = opt_str(&params, &["channel"]);
            let status = manager.check_for_updates(channel).await;
            serde_json::to_value(status).map_err(|e| e.to_string())
        }

        "updater.ext.listBuilds" => {
            let channel = opt_str(&params, &["channel"]);
            let force = params
                .get("force")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            Ok(manager.list_builds(channel, force).await)
        }

        "updater.ext.dismissAvailableUpdate" => {
            let version = opt_str(&params, &["version"]);
            manager.dismiss_available_update(version)
        }

        "updater.ext.dismissNudge" => manager.dismiss_nudge(),

        "updater.ext.snoozeRequiredUpdate" => {
            let duration_ms = params.get("durationMs").and_then(Value::as_u64);
            manager.snooze_required_update(duration_ms)
        }

        "updater.ext.getLinuxPackageInstallInstructions" => {
            let version = opt_str(&params, &["version"]);
            let package_type = opt_str(&params, &["packageType"]);
            serde_json::to_value(
                manager.get_linux_package_install_instructions(version, package_type),
            )
            .map_err(|e| e.to_string())
        }

        "updater.ext.downloadUpdate" => {
            let asset_url = opt_str(&params, &["assetUrl", "url"]).unwrap_or("");
            manager
                .download_update(asset_url)
                .await
                .and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
        }

        _ => return None,
    };

    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_profile_dir(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!("harpia-pdu-{tag}-{}", Uuid::new_v4()))
    }

    #[test]
    fn plugins_marketplaces_settings_auto_update_and_commands_roundtrip() {
        let dir = temp_profile_dir("plugins");
        let mgr = PluginsDiagnosticsUpdaterManager::new(&dir);

        // Marketplaces add / list / refresh / remove
        let added = mgr.add_marketplace(
            "https://github.com/Harpia-Studio/plugins",
            Some("main"),
            None,
        );
        assert!(added.is_ok());
        let Ok(added_rec) = added else {
            let _ = fs::remove_dir_all(&dir);
            return;
        };
        assert!(added_rec.official);
        assert_eq!(added_rec.source.git_ref, "main");
        assert!(
            mgr.add_marketplace("http://insecure.example.com/repo", None, None)
                .is_err()
        );

        let listed = mgr.list_marketplaces();
        assert!(listed.is_ok());
        if let Ok(list) = listed {
            assert_eq!(list.len(), 1);
        }

        let refreshed = mgr.refresh_marketplaces(Some(&added_rec.id));
        assert!(refreshed.is_ok());

        let after_remove = mgr.remove_marketplace(&added_rec.id);
        assert!(after_remove.is_ok());
        if let Ok(list) = after_remove {
            assert!(list.is_empty());
        }

        // Manifest & settings
        let plugin_dir = dir.join("plugins").join("sample-plugin");
        let manifest = json!({
            "name": "Sample Plugin",
            "version": "1.2.3",
            "settings": [
                { "key": "theme", "default": "dark" }
            ],
            "commands": [
                { "id": "sample.run", "title": "Run Sample", "handler": { "type": "built-in", "action": "noop" } }
            ]
        });
        assert!(write_json_atomic_0600(&plugin_dir.join("manifest.json"), &manifest).is_ok());

        let loaded_manifest = mgr.get_installed_manifest("sample-plugin");
        assert!(loaded_manifest.is_ok());
        if let Ok(Some(m)) = loaded_manifest {
            assert_eq!(m.get("version").and_then(Value::as_str), Some("1.2.3"));
        }
        assert!(mgr.get_installed_manifest("../escape").is_err());

        let settings_before = mgr.get_settings("sample-plugin");
        assert!(settings_before.is_ok());
        if let Ok(Some(snap)) = settings_before {
            assert_eq!(
                snap.values.get("theme").and_then(Value::as_str),
                Some("dark")
            );
        }

        assert!(
            mgr.set_settings("sample-plugin", Some("theme"), Some(json!("light")), None)
                .is_ok()
        );
        if let Ok(Some(snap)) = mgr.get_settings("sample-plugin") {
            assert_eq!(
                snap.values.get("theme").and_then(Value::as_str),
                Some("light")
            );
        }

        // Resetting with null restores declared default
        assert!(
            mgr.set_settings("sample-plugin", Some("theme"), Some(Value::Null), None)
                .is_ok()
        );
        if let Ok(Some(snap)) = mgr.get_settings("sample-plugin") {
            assert_eq!(
                snap.values.get("theme").and_then(Value::as_str),
                Some("dark")
            );
        }

        // Auto-update state & once-only notices/failures draining
        let mut updated = BTreeMap::new();
        updated.insert("sample-plugin".to_owned(), "1.2.4".to_owned());
        let notices = vec![PluginUpdateReviewNoticeRecord {
            plugin_key: "sample-plugin".to_owned(),
            name: "Sample Plugin".to_owned(),
            publisher: "Harpia-Studio".to_owned(),
            version: "1.3.0".to_owned(),
            reason: "access".to_owned(),
        }];
        let failures = vec!["required-corp-plugin".to_owned()];
        assert!(
            mgr.set_auto_update_state(Some(updated), None, Some(notices), Some(failures), None)
                .is_ok()
        );

        if let Ok(state) = mgr.get_auto_update_state() {
            assert_eq!(
                state.updated.get("sample-plugin").map(String::as_str),
                Some("1.2.4")
            );
        }
        if let Ok(first_take) = mgr.take_update_review_notices() {
            assert_eq!(first_take.len(), 1);
        }
        if let Ok(second_take) = mgr.take_update_review_notices() {
            assert!(second_take.is_empty());
        }
        if let Ok(first_fail) = mgr.take_required_plugin_failures() {
            assert!(first_fail.notify);
            assert_eq!(first_fail.plugin_keys, vec!["required-corp-plugin"]);
        }
        if let Ok(second_fail) = mgr.take_required_plugin_failures() {
            assert!(!second_fail.notify);
            assert!(second_fail.plugin_keys.is_empty());
        }

        if let Ok(counts) = mgr.get_install_counts() {
            assert_eq!(counts.get("sample-plugin").copied(), Some(1));
        }

        // Command invocation & log capture + editor save hook
        let invoked =
            mgr.invoke_command("sample-plugin", "sample.run", Some(json!({ "ok": true })));
        assert!(invoked.is_ok());
        if let Ok(logs) = mgr.get_logs("sample-plugin") {
            assert_eq!(logs.len(), 1);
        }

        let hook = mgr.editor_save_hook(None, "/tmp/demo.ts", Some("typescript"), "const x = 1;");
        assert!(matches!(
            hook,
            Ok(EditorSaveHookDecisionRecord::Continue { text: None })
        ));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn crash_reports_scrub_secrets_dedup_persist_and_dismiss() {
        let dir = temp_profile_dir("crash");
        let mgr = PluginsDiagnosticsUpdaterManager::new(&dir);

        assert!(
            mgr.record_breadcrumb(
                "api_call",
                Some(json!({ "token": "ghp_1234567890abcdef123456", "route": "/test" })),
                Some("renderer")
            )
            .is_ok()
        );

        let payload = json!({
            "boundaryId": "workspace-shell",
            "surface": "workspace-shell",
            "errorName": "TypeError",
            "errorMessage": "Auth failed with Bearer supersecrettoken12345 and ghp_abcdef1234567890",
            "errorStack": "at fetch (sk-ant-secretvalue123456)"
        });

        let recorded = mgr.record_renderer_error(payload.clone());
        assert!(recorded.is_ok());
        let Ok(rec_val) = recorded else {
            let _ = fs::remove_dir_all(&dir);
            return;
        };
        assert_eq!(rec_val.get("deduped").and_then(Value::as_bool), Some(false));

        let report_id = rec_val
            .get("report")
            .and_then(|r| r.get("id"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        assert!(!report_id.is_empty());

        // Verify persisted JSON scrubbed every secret and has 0600 permissions on Unix
        let report_path = dir.join("crash-reports").join(format!("{report_id}.json"));
        let raw = fs::read_to_string(&report_path).unwrap_or_default();
        assert!(!raw.contains("supersecrettoken12345"));
        assert!(!raw.contains("ghp_abcdef1234567890"));
        assert!(!raw.contains("ghp_1234567890abcdef123456"));
        assert!(!raw.contains("sk-ant-secretvalue123456"));
        assert!(raw.contains("[REDACTED]"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Ok(meta) = fs::metadata(&report_path) {
                assert_eq!(meta.permissions().mode() & 0o777, 0o600);
            }
        }

        // Duplicate within window returns deduped: true
        let second = mgr.record_renderer_error(payload);
        assert!(second.is_ok());
        if let Ok(val) = second {
            assert_eq!(val.get("deduped").and_then(Value::as_bool), Some(true));
        }

        assert!(mgr.get_latest_pending().is_some());
        let copied = mgr.copy_latest_diagnostics(None, Some("User note with ghp_secret99999999"));
        assert!(copied.is_ok());
        if let Ok(val) = copied {
            let text = val.get("text").and_then(Value::as_str).unwrap_or("");
            assert!(!text.contains("ghp_secret99999999"));
        }

        let dismissed = mgr.dismiss(&report_id);
        assert!(dismissed.is_ok());
        assert!(mgr.get_latest_pending().is_none());
        assert!(mgr.get_latest_report().is_some());

        let mem = mgr.read_process_memory();
        let heap = mgr.read_heap_statistics();
        #[cfg(target_os = "linux")]
        {
            assert!(mem.resident_kb > 0);
            assert!(heap.heap_limit_kb > 0);
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = (mem, heap);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn diagnostics_bundles_collect_list_submit_and_delete() {
        let dir = temp_profile_dir("diag");
        let mgr = PluginsDiagnosticsUpdaterManager::new(&dir);

        let bundle = mgr.collect_bundle(Some(15));
        assert!(bundle.is_ok());
        let Ok(meta) = bundle else {
            let _ = fs::remove_dir_all(&dir);
            return;
        };
        assert!(meta.bytes > 0);
        assert!(Path::new(&meta.path).is_file());

        if let Ok(list) = mgr.list_bundles() {
            assert_eq!(list.len(), 1);
            assert_eq!(list[0].id, meta.id);
        }

        if let Ok(status) = mgr.get_diagnostics_status() {
            assert!(status.bundle_enabled);
            assert_eq!(status.bundle_count, 1);
        }

        let receipt = mgr.submit_report(&meta.id, None);
        assert!(receipt.is_ok());
        assert!(
            mgr.submit_report(&meta.id, Some("http://plain.example.com"))
                .is_err()
        );

        assert!(mgr.delete_bundle("../escape").is_err());
        let deleted = mgr.delete_bundle(&meta.id);
        assert!(deleted.is_ok());
        if let Ok(list) = mgr.list_bundles() {
            assert!(list.is_empty());
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn updater_semver_url_allowlist_state_and_linux_instructions() {
        let dir = temp_profile_dir("updater");
        let mgr = PluginsDiagnosticsUpdaterManager::new(&dir);

        assert_eq!(mgr.get_version(), env!("CARGO_PKG_VERSION"));
        assert!(is_semver_newer("0.2.0", "0.1.0"));
        assert!(is_semver_newer("v1.0.0", "0.9.9"));
        assert!(is_semver_newer("0.2.0", "0.2.0-rc.1"));
        assert!(!is_semver_newer("0.1.0", "0.1.0"));
        assert!(!is_semver_newer("0.0.9", "0.1.0"));

        // Strict download URL allowlist
        assert!(
            validate_update_asset_url(
                "https://github.com/Harpia-Studio/harpia/releases/download/v0.2.0/harpia.deb"
            )
            .is_ok()
        );
        assert!(
            validate_update_asset_url(
                "https://objects.githubusercontent.com/github-production-release-asset-2e65be/harpia.AppImage"
            )
            .is_ok()
        );
        assert!(
            validate_update_asset_url(
                "http://github.com/Harpia-Studio/harpia/releases/download/v0.2.0/harpia.deb"
            )
            .is_err()
        );
        assert!(
            validate_update_asset_url("https://evil.example.com/Harpia-Studio/harpia/a.deb")
                .is_err()
        );
        assert!(
            validate_update_asset_url(
                "https://github.com/Other-Org/harpia/releases/download/v0.2.0/a.deb"
            )
            .is_err()
        );
        assert!(
            validate_update_asset_url(
                "https://user:pass@github.com/Harpia-Studio/harpia/releases/a.deb"
            )
            .is_err()
        );
        assert!(
            validate_update_asset_url(
                "https://github.com/Harpia-Studio/harpia/releases/../../etc/passwd"
            )
            .is_err()
        );

        // Dismiss & nudge persistence
        assert!(mgr.dismiss_available_update(Some("0.9.0")).is_ok());
        assert!(mgr.dismiss_nudge().is_ok());

        let reloaded = PluginsDiagnosticsUpdaterManager::new(&dir);
        let status = reloaded.get_updater_status();
        assert_eq!(status.dismissed_version.as_deref(), Some("0.9.0"));
        assert!(status.nudge_dismissed_at_ms.is_some());

        // Linux install instructions
        let deb_instr = mgr.get_linux_package_install_instructions(Some("0.5.0"), Some("deb"));
        assert!(deb_instr.ok);
        assert!(deb_instr.package_file_name.ends_with(".deb"));
        assert!(deb_instr.command.contains("apt-get install"));
        assert!(deb_instr.app_image_command.contains("chmod +x"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn dispatch_handles_known_methods_offline_gracefully_and_ignores_unknown() {
        let dir = temp_profile_dir("dispatch");
        let dl_dir = dir.join("downloads");
        // Unreachable local closed port verifies offline graceful degradation with zero panic.
        let mgr = PluginsDiagnosticsUpdaterManager::with_test_overrides(
            &dir,
            "http://127.0.0.1:1/releases".to_owned(),
            dl_dir,
        );

        assert!(
            dispatch_plugins_diag_updater_rpc(&mgr, "unknown.method", json!({}))
                .await
                .is_none()
        );

        let ver =
            dispatch_plugins_diag_updater_rpc(&mgr, "updater.ext.getVersion", json!({})).await;
        assert!(matches!(ver, Some(Ok(_))));
        if let Some(Ok(val)) = ver {
            assert_eq!(
                val.get("version").and_then(Value::as_str),
                Some(env!("CARGO_PKG_VERSION"))
            );
        }

        let check = dispatch_plugins_diag_updater_rpc(
            &mgr,
            "updater.ext.checkForUpdates",
            json!({ "channel": "stable" }),
        )
        .await;
        assert!(matches!(check, Some(Ok(_))));
        if let Some(Ok(val)) = check {
            assert_eq!(val.get("offline").and_then(Value::as_bool), Some(true));
            assert_eq!(
                val.get("updateAvailable").and_then(Value::as_bool),
                Some(false)
            );
        }

        let bad_dl = dispatch_plugins_diag_updater_rpc(
            &mgr,
            "updater.ext.downloadUpdate",
            json!({ "assetUrl": "https://evil.example.com/malware.bin" }),
        )
        .await;
        assert!(matches!(bad_dl, Some(Err(_))));

        let _ = fs::remove_dir_all(&dir);
    }
}
