use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use harpia_protocol::{
    AddCliProfileParams, CliAccessPolicy, CliClassifyResult, CliCommandClass, CliProfileMeta,
    CliProvider, CliRunParams, CliRunResult,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use zeroize::{Zeroize, Zeroizing};

use crate::audit::{AuditError, SealedAuditLog};
use crate::sealing::{
    HostSecretStore, SealingError, SecretScrubber, VaultDomain, check_regular_file_present,
    write_atomic_owner_only,
};

#[derive(Debug, Error)]
pub enum CliVaultError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("sealing error: {0}")]
    Sealing(#[from] SealingError),
    #[error("audit error: {0}")]
    Audit(#[from] AuditError),
    #[error("serde error: {0}")]
    Serde(#[from] serde_json::Error),
    #[error("invalid cli profile or command: {0}")]
    InvalidArg(String),
    #[error("unsupported vault file version: {0}")]
    UnsupportedVersion(u32),
    #[error("cli profile not found: {0}")]
    NotFound(String),
    #[error("command denied by policy: {0}")]
    Denied(String),
    #[error("approval required: {0}")]
    ApprovalRequired(String),
    #[error("lock poisoned")]
    LockPoisoned,
}

const BLOCKED_CUSTOM_EXECUTABLES: &[&str] = &[
    "sh",
    "bash",
    "zsh",
    "fish",
    "dash",
    "ksh",
    "csh",
    "cmd",
    "powershell",
    "pwsh",
    "python",
    "node",
    "deno",
    "bun",
    "ruby",
    "perl",
    "php",
    "curl",
    "wget",
    "env",
    "printenv",
    "sudo",
    "su",
    "awk",
    "gawk",
    "mawk",
    "sed",
    "xargs",
    "find",
    "jq",
    "git",
    "ssh",
    "scp",
    "sftp",
    "nc",
    "ncat",
    "socat",
    "lua",
    "wsl",
];

const BLOCKED_ENV_KEYS: &[&str] = &[
    "PATH",
    "HOME",
    "XDG_CONFIG_HOME",
    "BASH_ENV",
    "ENV",
    "IFS",
    "PYTHONPATH",
    "PYTHONSTARTUP",
    "NODE_OPTIONS",
    "RUBYOPT",
    "PERL5OPT",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "GH_HOST",
    "GIT_SSH_COMMAND",
    "GIT_ASKPASS",
    "SSH_ASKPASS",
    "SSL_CERT_FILE",
    "CURL_CA_BUNDLE",
    "NODE_EXTRA_CA_CERTS",
    "REQUESTS_CA_BUNDLE",
    "EDITOR",
    "VISUAL",
    "PAGER",
    "AWS_PAGER",
    "GIT_PAGER",
    "MANPAGER",
    "BROWSER",
    "AWS_ENDPOINT_URL",
    "DOCKER_HOST",
    "OPENSSL_CONF",
    "OPENSSL_ENGINES",
    "ZDOTDIR",
    "PROMPT_COMMAND",
    "GCONV_PATH",
    "GLIBC_TUNABLES",
];

const UNIVERSAL_EXFIL_FLAGS: &[&str] = &[
    "--debug",
    "--log-http",
    "--show-token",
    "--with-decryption",
    "--print-access-token",
    "--print-identity-token",
    "--show-secret",
    "--expose-secrets",
    "--trace",
    "--verbose",
];

const ENDPOINT_REDIRECT_FLAGS: &[&str] = &[
    "--endpoint-url",
    "--hostname",
    "--server",
    "--url",
    "--host",
    "--kubeconfig",
];

pub fn default_executable(provider: CliProvider) -> &'static str {
    match provider {
        CliProvider::Aws => "aws",
        CliProvider::Gh => "gh",
        CliProvider::Gcloud => "gcloud",
        CliProvider::Sentry => "sentry-cli",
        CliProvider::Twilio => "twilio",
        CliProvider::Stripe => "stripe",
        CliProvider::Eas => "eas",
        CliProvider::Vercel => "vercel",
        CliProvider::Fly => "flyctl",
        CliProvider::Supabase => "supabase",
        CliProvider::Kubectl => "kubectl",
        CliProvider::Docker => "docker",
        CliProvider::Custom => "",
    }
}

pub fn stripped_inherited_env_vars(provider: CliProvider) -> &'static [&'static str] {
    match provider {
        CliProvider::Aws => &[
            "AWS_ACCESS_KEY_ID",
            "AWS_SECRET_ACCESS_KEY",
            "AWS_SESSION_TOKEN",
            "AWS_PROFILE",
            "AWS_SHARED_CREDENTIALS_FILE",
            "AWS_CONFIG_FILE",
        ],
        CliProvider::Gh => &["GH_TOKEN", "GITHUB_TOKEN", "GH_CONFIG_DIR"],
        CliProvider::Gcloud => &[
            "GOOGLE_APPLICATION_CREDENTIALS",
            "CLOUDSDK_CONFIG",
            "CLOUDSDK_AUTH_ACCESS_TOKEN",
        ],
        CliProvider::Sentry => &["SENTRY_AUTH_TOKEN"],
        CliProvider::Twilio => &[
            "TWILIO_AUTH_TOKEN",
            "TWILIO_API_SECRET",
            "TWILIO_ACCOUNT_SID",
        ],
        CliProvider::Stripe => &["STRIPE_API_KEY"],
        CliProvider::Eas => &["EXPO_TOKEN"],
        CliProvider::Vercel => &["VERCEL_TOKEN"],
        CliProvider::Fly => &["FLY_API_TOKEN"],
        CliProvider::Supabase => &["SUPABASE_ACCESS_TOKEN"],
        CliProvider::Kubectl => &["KUBECONFIG"],
        CliProvider::Docker => &["DOCKER_CONFIG"],
        CliProvider::Custom => &[],
    }
}

fn validate_env_key(key: &str) -> Result<String, CliVaultError> {
    let clean = key.trim();
    if clean.is_empty()
        || !clean
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        || clean.as_bytes()[0].is_ascii_digit()
    {
        return Err(CliVaultError::InvalidArg(format!(
            "invalid environment variable name '{key}'"
        )));
    }
    let upper = clean.to_ascii_uppercase();
    if upper.starts_with("LD_")
        || upper.starts_with("DYLD_")
        || BLOCKED_ENV_KEYS.contains(&upper.as_str())
    {
        return Err(CliVaultError::Denied(format!(
            "environment variable '{clean}' is forbidden in sealed CLI profiles"
        )));
    }
    Ok(clean.to_owned())
}

/// Validates executable names:
/// - Built-in providers are strictly pinned to `default_executable(provider)`.
/// - `Custom` rejects path separators, shells, and interpreters (normalizing `.exe` and version suffixes).
pub fn validate_executable(
    provider: CliProvider,
    executable: Option<&str>,
) -> Result<String, CliVaultError> {
    let default_bin = default_executable(provider);
    let raw = executable
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default_bin);
    if raw.is_empty()
        || raw.contains('/')
        || raw.contains('\\')
        || raw.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(CliVaultError::InvalidArg(format!(
            "invalid executable name '{raw}'"
        )));
    }
    if provider != CliProvider::Custom {
        if !raw.eq_ignore_ascii_case(default_bin) {
            return Err(CliVaultError::Denied(format!(
                "provider '{provider:?}' must use executable '{default_bin}', not '{raw}'"
            )));
        }
        return Ok(default_bin.to_owned());
    }
    let lower = raw.to_ascii_lowercase();
    let no_ext = lower
        .strip_suffix(".exe")
        .or_else(|| lower.strip_suffix(".cmd"))
        .or_else(|| lower.strip_suffix(".bat"))
        .unwrap_or(&lower);
    let base_stem = no_ext.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.');
    if BLOCKED_CUSTOM_EXECUTABLES.contains(&no_ext)
        || BLOCKED_CUSTOM_EXECUTABLES.contains(&base_stem)
    {
        return Err(CliVaultError::Denied(format!(
            "shell/interpreter '{raw}' is forbidden for custom CLI profiles"
        )));
    }
    Ok(raw.to_owned())
}

/// Classifies a CLI invocation into `Denied` (exfil/secret-read/redirect), `Readonly`
/// (explicit per-provider safe subcommand allowlist), or `Mutating` (default fail-closed).
pub fn classify_cli_command(
    provider: CliProvider,
    executable: Option<&str>,
    args: &[String],
) -> CliClassifyResult {
    if let Err(err) = validate_executable(provider, executable) {
        return CliClassifyResult {
            class: CliCommandClass::Denied,
            reason: err.to_string(),
        };
    }

    let mut positionals: Vec<String> = Vec::new();
    let mut first_flag_pos: Option<usize> = None;
    let mut saw_gh_short_t = false;
    let mut i = 0usize;
    while i < args.len() {
        let raw = args[i].trim();
        let lower = raw.to_ascii_lowercase();

        // Block universal exfiltration flags (both `--flag` and `--flag=...`).
        for flag in UNIVERSAL_EXFIL_FLAGS {
            if lower == *flag || lower.starts_with(&format!("{flag}=")) {
                return CliClassifyResult {
                    class: CliCommandClass::Denied,
                    reason: format!("blocked universal exfiltration flag '{raw}'"),
                };
            }
        }

        // Block `kubectl --v=9` / `--v 9` (klog/pflag long-flag verbosity synonym).
        if provider == CliProvider::Kubectl && (lower == "--v" || lower.starts_with("--v=")) {
            return CliClassifyResult {
                class: CliCommandClass::Denied,
                reason: format!("blocked kubectl verbosity flag '{raw}'"),
            };
        }

        if provider == CliProvider::Gh
            && raw.starts_with('-')
            && !raw.starts_with("--")
            && (raw == "-t" || raw.starts_with("-t=") || raw[1..].contains('t'))
        {
            saw_gh_short_t = true;
        }

        // Block endpoint/server/host redirect flags (case-sensitive for short `-H` / `-s`,
        // including attached Cobra/pflag values like `-Htcp://...` and `-shttps://...`).
        let is_redirect = ENDPOINT_REDIRECT_FLAGS
            .iter()
            .any(|f| lower == *f || lower.starts_with(&format!("{f}=")))
            || (provider == CliProvider::Docker && raw.starts_with("-H"))
            || (provider == CliProvider::Kubectl && raw.starts_with("-s"));
        if is_redirect {
            return CliClassifyResult {
                class: CliCommandClass::Denied,
                reason: format!("blocked endpoint/host override flag '{raw}'"),
            };
        }

        // Block lowercase `-v`, `-vv`, `-vvv`, `-v=8`, or bundled short flags containing lowercase `v`
        // (preserving uppercase `-V` for `--version`).
        if raw.starts_with('-')
            && !raw.starts_with("--")
            && raw.len() >= 2
            && (raw.starts_with("-v") || raw[1..].contains('v'))
        {
            return CliClassifyResult {
                class: CliCommandClass::Denied,
                reason: format!("blocked verbose short flag '{raw}'"),
            };
        }

        // Block space-separated or `=`-joined debug/trace log-level/verbosity flags.
        if lower == "--log-level" || lower == "--verbosity" {
            let next_val = args
                .get(i + 1)
                .map(|s| s.trim().to_ascii_lowercase())
                .unwrap_or_default();
            if matches!(next_val.as_str(), "debug" | "trace" | "all") {
                return CliClassifyResult {
                    class: CliCommandClass::Denied,
                    reason: format!("blocked debug log level '{raw} {next_val}'"),
                };
            }
            if first_flag_pos.is_none() {
                first_flag_pos = Some(positionals.len());
            }
            i += 2;
            continue;
        }
        if lower.starts_with("--log-level=") || lower.starts_with("--verbosity=") {
            let val = lower.split_once('=').map(|(_, v)| v).unwrap_or("");
            if matches!(val, "debug" | "trace" | "all") {
                return CliClassifyResult {
                    class: CliCommandClass::Denied,
                    reason: format!("blocked debug log level '{raw}'"),
                };
            }
            if first_flag_pos.is_none() {
                first_flag_pos = Some(positionals.len());
            }
            i += 1;
            continue;
        }

        if raw.starts_with('-') {
            if first_flag_pos.is_none() {
                first_flag_pos = Some(positionals.len());
            }
            i += 1;
            continue;
        }

        positionals.push(lower);
        i += 1;
    }

    // Provider-specific credential/secret extraction blockers (checked across ALL extracted
    // positionals so flags inserted anywhere between subcommands can never bypass denial).
    let has_pos = |needle: &str| positionals.iter().any(|p| p == needle);
    let gcloud_prefix_len = positionals
        .iter()
        .take_while(|p| matches!(p.as_str(), "alpha" | "beta"))
        .count();
    let gcloud_pos: Vec<&str> = positionals
        .iter()
        .skip(gcloud_prefix_len)
        .map(String::as_str)
        .collect();

    let provider_blocked = match provider {
        CliProvider::Aws => {
            (has_pos("secretsmanager")
                && (has_pos("get-secret-value") || has_pos("batch-get-secret-value")))
                || (has_pos("ssm")
                    && (has_pos("get-parameter")
                        || has_pos("get-parameters")
                        || has_pos("get-parameters-by-path")))
                || (has_pos("sts")
                    && (has_pos("get-session-token")
                        || has_pos("assume-role")
                        || has_pos("get-federation-token")))
                || (has_pos("configure") && (has_pos("export-credentials") || has_pos("get")))
                || (has_pos("kms") && has_pos("decrypt"))
                || (has_pos("ecr") && has_pos("get-login-password"))
                || (has_pos("iam") && has_pos("create-access-key"))
        }
        CliProvider::Gh => {
            (has_pos("auth") && (has_pos("token") || saw_gh_short_t))
                || (has_pos("api")
                    && positionals
                        .iter()
                        .any(|p| p.starts_with("http://") || p.starts_with("https://")))
        }
        CliProvider::Gcloud => {
            (gcloud_pos.contains(&"auth")
                && (gcloud_pos.contains(&"print-access-token")
                    || gcloud_pos.contains(&"print-identity-token")))
                || (gcloud_pos.contains(&"secrets")
                    && gcloud_pos.contains(&"versions")
                    && gcloud_pos.contains(&"access"))
        }
        CliProvider::Kubectl => positionals.iter().any(|tok| {
            tok.split([',', '/', '.'])
                .any(|part| matches!(part, "secret" | "secrets"))
        }),
        CliProvider::Docker => (has_pos("config") || has_pos("secret")) && has_pos("inspect"),
        CliProvider::Fly => has_pos("auth") && has_pos("token"),
        CliProvider::Supabase => has_pos("secrets") && has_pos("list"),
        _ => false,
    };
    if provider_blocked {
        return CliClassifyResult {
            class: CliCommandClass::Denied,
            reason: "blocked provider credential/secret extraction subcommand".to_owned(),
        };
    }

    // Fail-closed Readonly allowlist:
    // Any flag at or before the matched subcommand index forces Mutating so an unknown
    // value-taking flag can NEVER shift a value like `list` into subcommand position.
    let no_flag_through = |idx: usize| first_flag_pos.is_none_or(|fp| fp > idx);
    let p0 = positionals.first().map(String::as_str).unwrap_or("");
    let p1 = positionals.get(1).map(String::as_str).unwrap_or("");
    let is_safe_readonly = if positionals.is_empty() {
        args.iter()
            .all(|a| matches!(a.trim(), "--version" | "-V" | "--help" | "-h"))
            && !args.is_empty()
    } else {
        match provider {
            CliProvider::Aws => {
                no_flag_through(1)
                    && ((p0 == "sts" && p1 == "get-caller-identity")
                        || (p0 == "s3" && p1 == "ls")
                        || p1.starts_with("list-")
                        || p1.starts_with("describe-"))
            }
            CliProvider::Gh => {
                no_flag_through(1)
                    && ((matches!(p0, "pr" | "issue" | "run" | "release" | "repo")
                        && matches!(p1, "list" | "view" | "status" | "diff" | "checks"))
                        || (p0 == "auth" && p1 == "status"))
            }
            CliProvider::Gcloud => {
                let g0 = gcloud_pos.first().copied().unwrap_or("");
                let g1 = gcloud_pos.get(1).copied().unwrap_or("");
                let g2 = gcloud_pos.get(2).copied().unwrap_or("");
                if g0.is_empty() {
                    false
                } else if matches!(g1, "list" | "describe") {
                    no_flag_through(gcloud_prefix_len + 1)
                } else if matches!(g2, "list" | "describe") {
                    no_flag_through(gcloud_prefix_len + 2)
                } else {
                    false
                }
            }
            CliProvider::Kubectl => {
                // Exclude `logs`, `--raw`, and secret/configmap reads across ALL positionals
                // (including compound `pods,cm` or `configmap/name`) from auto-approved Readonly.
                let has_raw_flag = args.iter().any(|a| {
                    let al = a.to_ascii_lowercase();
                    al == "--raw" || al.starts_with("--raw=")
                });
                let has_secret_resource = positionals.iter().any(|pos| {
                    pos.split([',', '/', '.']).any(|tok| {
                        matches!(
                            tok,
                            "secret" | "secrets" | "configmap" | "configmaps" | "cm"
                        )
                    })
                });
                no_flag_through(0)
                    && !has_raw_flag
                    && !has_secret_resource
                    && matches!(p0, "get" | "describe" | "top" | "version")
            }
            CliProvider::Docker => {
                // Exclude `inspect` and `logs` from Readonly because container Env/logs expose secrets.
                no_flag_through(0) && matches!(p0, "ps" | "images" | "version" | "info")
            }
            CliProvider::Sentry
            | CliProvider::Twilio
            | CliProvider::Stripe
            | CliProvider::Eas
            | CliProvider::Vercel
            | CliProvider::Fly
            | CliProvider::Supabase => {
                let touches_secrets = matches!(p0, "secrets" | "secret" | "env");
                !touches_secrets
                    && ((no_flag_through(0) && matches!(p0, "status" | "whoami" | "version"))
                        || (no_flag_through(1)
                            && matches!(p1, "list" | "ls" | "get" | "status" | "view")))
            }
            CliProvider::Custom => false,
        }
    };

    if is_safe_readonly {
        CliClassifyResult {
            class: CliCommandClass::Readonly,
            reason: "matched per-provider read-only subcommand allowlist".to_owned(),
        }
    } else {
        CliClassifyResult {
            class: CliCommandClass::Mutating,
            reason: "requires approval (mutating or non-allowlisted subcommand)".to_owned(),
        }
    }
}

fn default_scope_str() -> String {
    "global".to_owned()
}

fn normalize_relative_folder_path(raw: Option<&str>) -> Result<Option<String>, CliVaultError> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if trimmed.chars().any(char::is_control)
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || (trimmed.len() >= 2 && trimmed.as_bytes()[1] == b':')
    {
        return Err(CliVaultError::InvalidArg(format!(
            "folder_path must be a relative path without control characters: '{trimmed}'"
        )));
    }
    let norm = trimmed.replace('\\', "/");
    let mut parts = Vec::new();
    for seg in norm.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(CliVaultError::InvalidArg(format!(
                "folder_path cannot contain parent traversal '..': '{trimmed}'"
            )));
        }
        parts.push(seg);
    }
    if parts.is_empty() {
        Ok(None)
    } else {
        Ok(Some(parts.join("/")))
    }
}

fn normalize_cli_scope(
    scope: Option<&str>,
    project_id: Option<&str>,
    folder_path: Option<&str>,
) -> Result<(String, Option<String>, Option<String>), CliVaultError> {
    let scope_norm = scope
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase)
        .unwrap_or_else(default_scope_str);
    let clean_project = project_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let clean_folder = normalize_relative_folder_path(folder_path)?;

    match scope_norm.as_str() {
        "global" => Ok(("global".to_owned(), None, None)),
        "project" => {
            if clean_project.is_none() {
                return Err(CliVaultError::InvalidArg(
                    "project_id is required when scope is 'project'".to_owned(),
                ));
            }
            Ok(("project".to_owned(), clean_project, None))
        }
        "folder" => {
            if clean_folder.is_none() {
                return Err(CliVaultError::InvalidArg(
                    "folder_path is required when scope is 'folder'".to_owned(),
                ));
            }
            Ok(("folder".to_owned(), clean_project, clean_folder))
        }
        other => Err(CliVaultError::InvalidArg(format!(
            "unsupported scope '{other}' (expected 'global', 'project', or 'folder')"
        ))),
    }
}

fn validate_default_args(args: &[String]) -> Result<Vec<String>, CliVaultError> {
    let mut out = Vec::with_capacity(args.len());
    for arg in args {
        let trimmed = arg.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.chars().any(char::is_control) {
            return Err(CliVaultError::InvalidArg(
                "default_args cannot contain control characters".to_owned(),
            ));
        }
        out.push(trimmed.to_owned());
    }
    Ok(out)
}

fn user_home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
}

fn find_executable_in_path(executable: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    #[cfg(windows)]
    let candidates = [
        executable.to_owned(),
        format!("{executable}.exe"),
        format!("{executable}.cmd"),
        format!("{executable}.bat"),
    ];
    #[cfg(not(windows))]
    let candidates = [executable.to_owned()];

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

fn provider_host_credential_subpaths(provider: CliProvider) -> &'static [&'static str] {
    match provider {
        CliProvider::Aws => &[".aws/credentials", ".aws/config"],
        CliProvider::Gh => &[".config/gh/hosts.yml"],
        CliProvider::Gcloud => &[
            ".config/gcloud/credentials.db",
            ".config/gcloud/configurations",
        ],
        CliProvider::Sentry => &[".sentryclirc"],
        CliProvider::Twilio => &[".twilio-cli"],
        CliProvider::Stripe => &[".config/stripe/config.toml"],
        CliProvider::Eas => &[".expo/state.json"],
        CliProvider::Vercel => &[
            ".local/share/com.vercel.cli/auth.json",
            ".config/vercel/auth.json",
        ],
        CliProvider::Fly => &[".fly/config.yml"],
        CliProvider::Supabase => &[".supabase/access-token"],
        CliProvider::Kubectl => &[".kube/config"],
        CliProvider::Docker => &[".docker/config.json"],
        CliProvider::Custom => &[],
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliProfileRecord {
    #[serde(flatten)]
    pub meta: CliProfileMeta,
    #[serde(default = "default_scope_str")]
    pub scope: String,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub folder_path: Option<String>,
    #[serde(default)]
    pub account_label: Option<String>,
    #[serde(default)]
    pub default_args: Vec<String>,
    #[serde(default)]
    pub host_files: Vec<String>,
    #[serde(default)]
    pub last_synced_at_ms: Option<u64>,
    #[serde(default)]
    pub host_auth_ready: Option<bool>,
    #[serde(default)]
    pub host_auth_detail: Option<String>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddCliProfileWithScopeParams {
    #[serde(flatten)]
    pub base: AddCliProfileParams,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub folder_path: Option<String>,
    #[serde(default)]
    pub account_label: Option<String>,
    #[serde(default)]
    pub default_args: Option<Vec<String>>,
}

impl fmt::Debug for AddCliProfileWithScopeParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AddCliProfileWithScopeParams")
            .field("base", &self.base)
            .field("scope", &self.scope)
            .field("project_id", &self.project_id)
            .field("folder_path", &self.folder_path)
            .field("account_label", &self.account_label)
            .field("default_args", &self.default_args)
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCliProfileParams {
    pub id_or_name: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub executable: Option<String>,
    #[serde(default)]
    pub policy: Option<CliAccessPolicy>,
    #[serde(default)]
    pub daily_limit: Option<u32>,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub folder_path: Option<String>,
    #[serde(default)]
    pub account_label: Option<String>,
    #[serde(default)]
    pub default_args: Option<Vec<String>>,
    #[serde(default)]
    pub merge_env_secrets: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub remove_env_keys: Option<Vec<String>>,
}

impl fmt::Debug for UpdateCliProfileParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let redacted_keys: Option<Vec<&str>> = self
            .merge_env_secrets
            .as_ref()
            .map(|m| m.keys().map(String::as_str).collect());
        f.debug_struct("UpdateCliProfileParams")
            .field("id_or_name", &self.id_or_name)
            .field("name", &self.name)
            .field("executable", &self.executable)
            .field("policy", &self.policy)
            .field("daily_limit", &self.daily_limit)
            .field("scope", &self.scope)
            .field("project_id", &self.project_id)
            .field("folder_path", &self.folder_path)
            .field("account_label", &self.account_label)
            .field("default_args", &self.default_args)
            .field("merge_env_secret_keys", &redacted_keys)
            .field("remove_env_keys", &self.remove_env_keys)
            .finish()
    }
}

impl Drop for UpdateCliProfileParams {
    fn drop(&mut self) {
        if let Some(ref mut map) = self.merge_env_secrets {
            for v in map.values_mut() {
                v.zeroize();
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliProfileResyncResult {
    pub profile: CliProfileRecord,
    pub executable_found: bool,
    pub executable_path: Option<String>,
    pub discovered_files: Vec<String>,
    pub auth_ready: bool,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredCliProfile {
    meta: CliProfileMeta,
    sealed_env: BTreeMap<String, String>,
    #[serde(default = "default_scope_str")]
    scope: String,
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    folder_path: Option<String>,
    #[serde(default)]
    account_label: Option<String>,
    #[serde(default)]
    default_args: Vec<String>,
    #[serde(default)]
    host_files: Vec<String>,
    #[serde(default)]
    last_synced_at_ms: Option<u64>,
    #[serde(default)]
    host_auth_ready: Option<bool>,
    #[serde(default)]
    host_auth_detail: Option<String>,
}

impl StoredCliProfile {
    fn to_record(&self) -> CliProfileRecord {
        CliProfileRecord {
            meta: self.meta.clone(),
            scope: self.scope.clone(),
            project_id: self.project_id.clone(),
            folder_path: self.folder_path.clone(),
            account_label: self.account_label.clone(),
            default_args: self.default_args.clone(),
            host_files: self.host_files.clone(),
            last_synced_at_ms: self.last_synced_at_ms,
            host_auth_ready: self.host_auth_ready,
            host_auth_detail: self.host_auth_detail.clone(),
        }
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct CliProfilesFile {
    version: u32,
    profiles: Vec<StoredCliProfile>,
    #[serde(default)]
    daily_usage: BTreeMap<String, (u64, u32)>,
}

struct PendingGrant {
    binding_hash: String,
    expires_at_ms: u64,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn current_utc_day() -> u64 {
    now_ms() / (24 * 60 * 60 * 1000)
}

fn compute_grant_binding(profile_id: &str, args: &[String], cwd: Option<&str>) -> String {
    let mut h = Sha256::new();
    h.update(profile_id.as_bytes());
    h.update(b"\x00");
    for a in args {
        h.update(a.as_bytes());
        h.update(b"\x00");
    }
    if let Some(c) = cwd {
        h.update(c.as_bytes());
    }
    let digest = h.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

pub struct CliVaultStore {
    file_path: PathBuf,
    sealer: Arc<HostSecretStore>,
    audit: Arc<SealedAuditLog>,
    lock: Mutex<()>,
    grants: Mutex<HashMap<String, PendingGrant>>,
}

impl CliVaultStore {
    pub fn new(vault_dir: &Path, sealer: Arc<HostSecretStore>, audit: Arc<SealedAuditLog>) -> Self {
        Self {
            file_path: vault_dir.join("cli-profiles.json"),
            sealer,
            audit,
            lock: Mutex::new(()),
            grants: Mutex::new(HashMap::new()),
        }
    }

    fn load_unlocked(&self) -> Result<CliProfilesFile, CliVaultError> {
        if !check_regular_file_present(&self.file_path)? {
            return Ok(CliProfilesFile {
                version: 1,
                profiles: Vec::new(),
                daily_usage: BTreeMap::new(),
            });
        }
        let parsed: CliProfilesFile = serde_json::from_str(&fs::read_to_string(&self.file_path)?)?;
        if parsed.version != 1 {
            return Err(CliVaultError::UnsupportedVersion(parsed.version));
        }
        Ok(parsed)
    }

    fn save_unlocked(&self, data: &CliProfilesFile) -> Result<(), CliVaultError> {
        let bytes = serde_json::to_vec_pretty(data)?;
        write_atomic_owner_only(&self.file_path, &bytes)?;
        Ok(())
    }

    pub fn count(&self) -> u32 {
        let Ok(_g) = self.lock.lock() else { return 0 };
        self.load_unlocked()
            .map(|f| u32::try_from(f.profiles.len()).unwrap_or(u32::MAX))
            .unwrap_or(0)
    }

    /// Mints a single-use, 2-minute approval grant bound to `(profile_id, args, cwd)`.
    /// Called only by trusted native host approval UI (never forgeable by untrusted callers).
    pub fn issue_approval_grant(
        &self,
        profile_id: &str,
        args: &[String],
        cwd: Option<&str>,
    ) -> Result<String, CliVaultError> {
        let token = format!("grant-{}", uuid::Uuid::new_v4().simple());
        let binding_hash = compute_grant_binding(profile_id, args, cwd);
        let expires_at_ms = now_ms().saturating_add(120_000);
        let mut grants = self
            .grants
            .lock()
            .map_err(|_| CliVaultError::LockPoisoned)?;
        grants.insert(
            token.clone(),
            PendingGrant {
                binding_hash,
                expires_at_ms,
            },
        );
        Ok(token)
    }

    fn consume_approval_grant(
        &self,
        token: Option<&str>,
        profile_id: &str,
        args: &[String],
        cwd: Option<&str>,
    ) -> Result<bool, CliVaultError> {
        let Some(tok) = token.map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok(false);
        };
        let now = now_ms();
        let expected = compute_grant_binding(profile_id, args, cwd);
        let mut grants = self
            .grants
            .lock()
            .map_err(|_| CliVaultError::LockPoisoned)?;
        grants.retain(|_, g| g.expires_at_ms > now);
        match grants.remove(tok) {
            Some(g) if g.expires_at_ms > now && g.binding_hash == expected => Ok(true),
            _ => Ok(false),
        }
    }

    pub fn add_profile(
        &self,
        params: AddCliProfileParams,
    ) -> Result<CliProfileMeta, CliVaultError> {
        let record = self.add_profile_with_scope(AddCliProfileWithScopeParams {
            base: params,
            scope: None,
            project_id: None,
            folder_path: None,
            account_label: None,
            default_args: None,
        })?;
        Ok(record.meta)
    }

    pub fn add_profile_with_scope(
        &self,
        params: AddCliProfileWithScopeParams,
    ) -> Result<CliProfileRecord, CliVaultError> {
        let name = params.base.name.trim().to_owned();
        if name.is_empty() {
            return Err(CliVaultError::InvalidArg(
                "profile name cannot be empty".to_owned(),
            ));
        }
        let executable =
            validate_executable(params.base.provider, params.base.executable.as_deref())?;
        let policy = params.base.policy.unwrap_or(CliAccessPolicy::Ask);
        let daily_limit = params.base.daily_limit.unwrap_or(100);
        let validated_default_args = match params.default_args.as_deref() {
            Some(args) => Some(validate_default_args(args)?),
            None => None,
        };
        let now = now_ms();

        let _guard = self.lock.lock().map_err(|_| CliVaultError::LockPoisoned)?;
        let mut file = self.load_unlocked()?;
        let existing_idx = file
            .profiles
            .iter()
            .position(|p| p.meta.name.eq_ignore_ascii_case(&name));
        let id = existing_idx
            .map(|i| file.profiles[i].meta.id.clone())
            .unwrap_or_else(|| format!("cli-{}", uuid::Uuid::new_v4().simple()));

        let (scope, project_id, folder_path) = if params.scope.is_some()
            || params.project_id.is_some()
            || params.folder_path.is_some()
        {
            normalize_cli_scope(
                params.scope.as_deref(),
                params.project_id.as_deref(),
                params.folder_path.as_deref(),
            )?
        } else if let Some(idx) = existing_idx {
            (
                file.profiles[idx].scope.clone(),
                file.profiles[idx].project_id.clone(),
                file.profiles[idx].folder_path.clone(),
            )
        } else {
            (default_scope_str(), None, None)
        };

        let account_label = match params.account_label.as_deref() {
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed.to_owned())
                }
            }
            None => existing_idx.and_then(|i| file.profiles[i].account_label.clone()),
        };
        let default_args = validated_default_args.unwrap_or_else(|| {
            existing_idx
                .map(|i| file.profiles[i].default_args.clone())
                .unwrap_or_default()
        });
        let (host_files, file_count, last_synced_at_ms, host_auth_ready, host_auth_detail) =
            existing_idx
                .map(|i| {
                    let prev = &file.profiles[i];
                    (
                        prev.host_files.clone(),
                        prev.meta.file_count,
                        prev.last_synced_at_ms,
                        prev.host_auth_ready,
                        prev.host_auth_detail.clone(),
                    )
                })
                .unwrap_or_else(|| (Vec::new(), 0, None, None, None));

        // Preserve existing sealed_env when updating metadata with env_secrets: None.
        let (sealed_env, env_keys) = match params.base.env_secrets.as_ref() {
            Some(env_map) => {
                let mut sealed = BTreeMap::new();
                let mut keys = Vec::new();
                for (k, v) in env_map {
                    let clean_k = validate_env_key(k)?;
                    let aad = format!("cli-vault-env:{id}:{clean_k}");
                    sealed.insert(
                        clean_k.clone(),
                        self.sealer.seal_in_domain(
                            v.as_bytes(),
                            &aad,
                            VaultDomain::CliEnv,
                            self.sealer.default_cipher(),
                        )?,
                    );
                    keys.push(clean_k);
                }
                keys.sort();
                (sealed, keys)
            }
            None => existing_idx
                .map(|i| {
                    (
                        file.profiles[i].sealed_env.clone(),
                        file.profiles[i].meta.env_keys.clone(),
                    )
                })
                .unwrap_or_default(),
        };

        let meta = CliProfileMeta {
            id,
            name,
            provider: params.base.provider,
            executable,
            policy,
            daily_limit,
            file_count,
            env_keys,
            updated_at_ms: now,
        };
        let stored = StoredCliProfile {
            meta,
            sealed_env,
            scope,
            project_id,
            folder_path,
            account_label,
            default_args,
            host_files,
            last_synced_at_ms,
            host_auth_ready,
            host_auth_detail,
        };
        let record = stored.to_record();
        if let Some(idx) = existing_idx {
            file.profiles[idx] = stored;
        } else {
            file.profiles.push(stored);
        }
        self.save_unlocked(&file)?;
        Ok(record)
    }

    pub fn update_profile(
        &self,
        params: UpdateCliProfileParams,
    ) -> Result<CliProfileRecord, CliVaultError> {
        let target = params.id_or_name.trim();
        if target.is_empty() {
            return Err(CliVaultError::InvalidArg(
                "id_or_name cannot be empty".to_owned(),
            ));
        }

        let _guard = self.lock.lock().map_err(|_| CliVaultError::LockPoisoned)?;
        let mut file = self.load_unlocked()?;
        let idx = file
            .profiles
            .iter()
            .position(|p| p.meta.id == target || p.meta.name.eq_ignore_ascii_case(target))
            .ok_or_else(|| CliVaultError::NotFound(target.to_owned()))?;

        let provider = file.profiles[idx].meta.provider;
        let profile_id = file.profiles[idx].meta.id.clone();

        let next_name = match params.name.as_deref() {
            Some(raw) => {
                let clean = raw.trim();
                if clean.is_empty() {
                    return Err(CliVaultError::InvalidArg(
                        "profile name cannot be empty".to_owned(),
                    ));
                }
                let duplicate = file
                    .profiles
                    .iter()
                    .enumerate()
                    .any(|(i, p)| i != idx && p.meta.name.eq_ignore_ascii_case(clean));
                if duplicate {
                    return Err(CliVaultError::InvalidArg(format!(
                        "duplicate CLI profile name '{clean}'"
                    )));
                }
                clean.to_owned()
            }
            None => file.profiles[idx].meta.name.clone(),
        };

        let next_executable = match params.executable.as_deref() {
            Some(exe) => validate_executable(provider, Some(exe))?,
            None => file.profiles[idx].meta.executable.clone(),
        };

        let (next_scope, next_project_id, next_folder_path) = if params.scope.is_some()
            || params.project_id.is_some()
            || params.folder_path.is_some()
        {
            let eff_scope = params.scope.as_deref().unwrap_or(&file.profiles[idx].scope);
            let eff_project = if params.project_id.is_some() {
                params.project_id.as_deref()
            } else {
                file.profiles[idx].project_id.as_deref()
            };
            let eff_folder = if params.folder_path.is_some() {
                params.folder_path.as_deref()
            } else {
                file.profiles[idx].folder_path.as_deref()
            };
            normalize_cli_scope(Some(eff_scope), eff_project, eff_folder)?
        } else {
            (
                file.profiles[idx].scope.clone(),
                file.profiles[idx].project_id.clone(),
                file.profiles[idx].folder_path.clone(),
            )
        };

        let next_default_args = match params.default_args.as_deref() {
            Some(args) => validate_default_args(args)?,
            None => file.profiles[idx].default_args.clone(),
        };

        let mut next_sealed_env = file.profiles[idx].sealed_env.clone();
        if let Some(ref remove_keys) = params.remove_env_keys {
            for k in remove_keys {
                next_sealed_env.remove(k.trim());
            }
        }
        if let Some(ref env_map) = params.merge_env_secrets {
            for (k, v) in env_map {
                let clean_k = validate_env_key(k)?;
                let aad = format!("cli-vault-env:{profile_id}:{clean_k}");
                let sealed_val = self.sealer.seal_in_domain(
                    v.as_bytes(),
                    &aad,
                    VaultDomain::CliEnv,
                    self.sealer.default_cipher(),
                )?;
                next_sealed_env.insert(clean_k, sealed_val);
            }
        }
        let next_env_keys: Vec<String> = next_sealed_env.keys().cloned().collect();

        let entry = &mut file.profiles[idx];
        entry.meta.name = next_name.clone();
        entry.meta.executable = next_executable;
        if let Some(policy) = params.policy {
            entry.meta.policy = policy;
        }
        if let Some(daily_limit) = params.daily_limit {
            entry.meta.daily_limit = daily_limit;
        }
        entry.meta.env_keys = next_env_keys;
        entry.meta.updated_at_ms = now_ms();
        entry.sealed_env = next_sealed_env;
        entry.scope = next_scope;
        entry.project_id = next_project_id;
        entry.folder_path = next_folder_path;
        if let Some(ref label) = params.account_label {
            let trimmed = label.trim();
            entry.account_label = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_owned())
            };
        }
        entry.default_args = next_default_args;

        let record = entry.to_record();
        self.save_unlocked(&file)?;
        let _ = self
            .audit
            .record_event("cli-vault", &next_name, "update", "succeeded", None);
        Ok(record)
    }

    pub fn delete_profile(&self, id_or_name: &str) -> Result<bool, CliVaultError> {
        let target = id_or_name.trim();
        if target.is_empty() {
            return Ok(false);
        }
        let _guard = self.lock.lock().map_err(|_| CliVaultError::LockPoisoned)?;
        let mut file = self.load_unlocked()?;
        let Some(idx) = file
            .profiles
            .iter()
            .position(|p| p.meta.id == target || p.meta.name.eq_ignore_ascii_case(target))
        else {
            return Ok(false);
        };
        let removed = file.profiles.remove(idx);
        file.daily_usage.remove(&removed.meta.id);
        self.save_unlocked(&file)?;
        let _ =
            self.audit
                .record_event("cli-vault", &removed.meta.name, "delete", "succeeded", None);
        Ok(true)
    }

    pub fn resync_from_host(
        &self,
        id_or_name: &str,
    ) -> Result<CliProfileResyncResult, CliVaultError> {
        let target = id_or_name.trim();
        if target.is_empty() {
            return Err(CliVaultError::InvalidArg(
                "id_or_name cannot be empty".to_owned(),
            ));
        }

        let (provider, executable, has_sealed_env) = {
            let _guard = self.lock.lock().map_err(|_| CliVaultError::LockPoisoned)?;
            let file = self.load_unlocked()?;
            let found = file
                .profiles
                .iter()
                .find(|p| p.meta.id == target || p.meta.name.eq_ignore_ascii_case(target))
                .ok_or_else(|| CliVaultError::NotFound(target.to_owned()))?;
            (
                found.meta.provider,
                found.meta.executable.clone(),
                !found.sealed_env.is_empty(),
            )
        };

        let exe_path = find_executable_in_path(&executable);
        let executable_found = exe_path.is_some();
        let executable_path = exe_path.map(|p| p.display().to_string());

        let mut discovered_files = Vec::new();
        if let Some(home) = user_home_dir() {
            for rel in provider_host_credential_subpaths(provider) {
                let candidate = home.join(rel);
                if candidate.exists() {
                    discovered_files.push((*rel).to_owned());
                }
            }
        }
        discovered_files.sort();

        let auth_ready = executable_found && (!discovered_files.is_empty() || has_sealed_env);
        let detail = if !executable_found {
            format!("executable '{executable}' not found in PATH")
        } else if !discovered_files.is_empty() && has_sealed_env {
            format!(
                "'{executable}' found; {} host credential path(s) discovered and sealed env configured",
                discovered_files.len()
            )
        } else if !discovered_files.is_empty() {
            format!(
                "'{executable}' found; {} host credential path(s) discovered",
                discovered_files.len()
            )
        } else if has_sealed_env {
            format!("'{executable}' found; authenticated via sealed profile env vars")
        } else {
            format!(
                "'{executable}' found, but no host credential files or sealed env vars detected"
            )
        };

        let _guard = self.lock.lock().map_err(|_| CliVaultError::LockPoisoned)?;
        let mut file = self.load_unlocked()?;
        let entry = file
            .profiles
            .iter_mut()
            .find(|p| p.meta.id == target || p.meta.name.eq_ignore_ascii_case(target))
            .ok_or_else(|| CliVaultError::NotFound(target.to_owned()))?;

        let now = now_ms();
        entry.host_files = discovered_files.clone();
        entry.meta.file_count = u32::try_from(discovered_files.len()).unwrap_or(u32::MAX);
        entry.last_synced_at_ms = Some(now);
        entry.host_auth_ready = Some(auth_ready);
        entry.host_auth_detail = Some(detail.clone());
        entry.meta.updated_at_ms = now;

        let profile_name = entry.meta.name.clone();
        let record = entry.to_record();
        self.save_unlocked(&file)?;
        let _ = self.audit.record_event(
            "cli-vault",
            &profile_name,
            "resync",
            if auth_ready {
                "succeeded"
            } else {
                "incomplete"
            },
            Some(detail.clone()),
        );

        Ok(CliProfileResyncResult {
            profile: record,
            executable_found,
            executable_path,
            discovered_files,
            auth_ready,
            detail,
        })
    }

    pub fn list_profiles(&self) -> Result<Vec<CliProfileMeta>, CliVaultError> {
        let _guard = self.lock.lock().map_err(|_| CliVaultError::LockPoisoned)?;
        let file = self.load_unlocked()?;
        Ok(file.profiles.into_iter().map(|p| p.meta).collect())
    }

    pub fn list_profile_records(&self) -> Result<Vec<CliProfileRecord>, CliVaultError> {
        let _guard = self.lock.lock().map_err(|_| CliVaultError::LockPoisoned)?;
        let file = self.load_unlocked()?;
        Ok(file
            .profiles
            .iter()
            .map(StoredCliProfile::to_record)
            .collect())
    }

    pub fn get_profile_record(&self, id_or_name: &str) -> Result<CliProfileRecord, CliVaultError> {
        let target = id_or_name.trim();
        let _guard = self.lock.lock().map_err(|_| CliVaultError::LockPoisoned)?;
        let file = self.load_unlocked()?;
        file.profiles
            .iter()
            .find(|p| p.meta.id == target || p.meta.name.eq_ignore_ascii_case(target))
            .map(StoredCliProfile::to_record)
            .ok_or_else(|| CliVaultError::NotFound(target.to_owned()))
    }

    /// Executes a sealed CLI profile with policy enforcement, server-minted grant verification,
    /// durable daily limit enforcement, two-phase audit logging, inherited auth env stripping,
    /// zeroized plaintext secrets, and stdout/stderr secret scrubbing.
    pub fn run_profile(&self, params: CliRunParams) -> Result<CliRunResult, CliVaultError> {
        // Validate cwd BEFORE unsealing any secret.
        if let Some(ref cwd) = params.cwd {
            let p = PathBuf::from(cwd);
            if !p.is_dir() {
                return Err(CliVaultError::InvalidArg(format!("invalid cwd '{cwd}'")));
            }
        }

        let (stored, classification) = {
            let _guard = self.lock.lock().map_err(|_| CliVaultError::LockPoisoned)?;
            let mut file = self.load_unlocked()?;
            let stored = file
                .profiles
                .iter()
                .find(|p| {
                    p.meta.name.eq_ignore_ascii_case(params.profile.trim())
                        || p.meta.id == params.profile.trim()
                })
                .cloned()
                .ok_or_else(|| CliVaultError::NotFound(params.profile.clone()))?;

            let classification = classify_cli_command(
                stored.meta.provider,
                Some(&stored.meta.executable),
                &params.args,
            );
            if classification.class == CliCommandClass::Denied {
                return Err(CliVaultError::Denied(classification.reason));
            }

            let grant_ok = self.consume_approval_grant(
                params.approval_grant.as_deref(),
                &stored.meta.id,
                &params.args,
                params.cwd.as_deref(),
            )?;

            match (stored.meta.policy, classification.class) {
                (CliAccessPolicy::Never, _) => {
                    return Err(CliVaultError::Denied(format!(
                        "profile '{}' policy is 'never'",
                        stored.meta.name
                    )));
                }
                (CliAccessPolicy::Ask, _) if !grant_ok => {
                    return Err(CliVaultError::ApprovalRequired(format!(
                        "profile '{}' requires a valid server-issued approval grant",
                        stored.meta.name
                    )));
                }
                (CliAccessPolicy::AllowReadonly, CliCommandClass::Mutating) if !grant_ok => {
                    return Err(CliVaultError::ApprovalRequired(format!(
                        "mutating command on '{}' requires a valid server-issued approval grant",
                        stored.meta.name
                    )));
                }
                _ => {}
            }

            // Durable per-profile UTC-day daily_limit enforcement.
            let today = current_utc_day();
            let used = file
                .daily_usage
                .get(&stored.meta.id)
                .and_then(|&(day, count)| if day == today { Some(count) } else { None })
                .unwrap_or(0);
            if used >= stored.meta.daily_limit {
                return Err(CliVaultError::Denied(format!(
                    "profile '{}' exceeded daily limit ({}/{})",
                    stored.meta.name, used, stored.meta.daily_limit
                )));
            }
            file.daily_usage
                .insert(stored.meta.id.clone(), (today, used.saturating_add(1)));
            self.save_unlocked(&file)?;

            (stored, classification)
        };

        // Phase 1 audit BEFORE unsealing any secret (fails closed on write error).
        let action_summary = params.args.first().cloned().unwrap_or_default();
        let use_id = self.audit.record_started(
            "cli-vault",
            &stored.meta.name,
            &action_summary,
            Some(format!("{:?}", classification.class)),
        )?;

        let mut unsealed_env: Vec<(String, Zeroizing<String>)> = Vec::new();
        for (k, sealed_b64) in &stored.sealed_env {
            let aad = format!("cli-vault-env:{}:{k}", stored.meta.id);
            let pt = self
                .sealer
                .unseal_in_domain(sealed_b64, &aad, VaultDomain::CliEnv)
                .or_else(|_| self.sealer.unseal(sealed_b64, &aad))?;
            let utf8 = std::str::from_utf8(&pt).map_err(|_| {
                CliVaultError::InvalidArg(format!("sealed env '{k}' is not valid UTF-8"))
            })?;
            unsealed_env.push((k.clone(), Zeroizing::new(utf8.to_owned())));
        }
        let scrubber = SecretScrubber::from_secrets(unsealed_env.iter().map(|(_, v)| v.as_str()));

        let mut cmd = Command::new(&stored.meta.executable);
        cmd.args(&params.args);
        if let Some(ref cwd) = params.cwd {
            cmd.current_dir(cwd);
        }
        // Fail-closed clean environment: clear all inherited host variables (preventing
        // cross-provider credential leakage) and restore only safe baseline OS/toolchain vars.
        cmd.env_clear();
        for key in harpia_protocol::SAFE_ALLOWLIST_ENV_KEYS {
            if let Ok(val) = std::env::var(key) {
                cmd.env(key, val);
            }
        }
        for home_key in ["HOME", "USERPROFILE"] {
            if let Ok(val) = std::env::var(home_key) {
                cmd.env(home_key, val);
            }
        }
        for var in stripped_inherited_env_vars(stored.meta.provider) {
            cmd.env_remove(var);
        }
        for (k, v) in &unsealed_env {
            cmd.env(k, v.as_str());
        }

        let mut output = match cmd.output() {
            Ok(o) => o,
            Err(err) => {
                let _ = self.audit.record_outcome(
                    &use_id,
                    "cli-vault",
                    &stored.meta.name,
                    &action_summary,
                    "failed",
                    Some(err.to_string()),
                );
                return Err(CliVaultError::Io(err));
            }
        };

        let exit_code = output.status.code().unwrap_or(-1);
        let raw_stdout = Zeroizing::new(String::from_utf8_lossy(&output.stdout).into_owned());
        let raw_stderr = Zeroizing::new(String::from_utf8_lossy(&output.stderr).into_owned());
        use zeroize::Zeroize;
        output.stdout.zeroize();
        output.stderr.zeroize();
        let (stdout, c1) = scrubber.scrub(&raw_stdout);
        let (stderr, c2) = scrubber.scrub(&raw_stderr);

        self.audit.record_outcome(
            &use_id,
            "cli-vault",
            &stored.meta.name,
            &action_summary,
            if exit_code == 0 {
                "succeeded"
            } else {
                "exited-nonzero"
            },
            Some(format!("exit {exit_code}")),
        )?;

        Ok(CliRunResult {
            exit_code,
            stdout,
            stderr,
            class: classification.class,
            scrubbed_count: c1.saturating_add(c2),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_classifier_blocks_exfil_flag_splitting_redirects_and_shell_bypasses() {
        // Non-custom provider cannot swap executable to bash/env
        assert!(validate_executable(CliProvider::Aws, Some("bash")).is_err());
        assert!(validate_executable(CliProvider::Custom, Some("python3.12")).is_err());
        assert!(validate_executable(CliProvider::Custom, Some("bash.exe")).is_err());
        assert!(validate_env_key("LD_PRELOAD").is_err());
        assert!(validate_env_key("NODE_OPTIONS").is_err());

        // Flag-insertion bypasses MUST be caught
        assert_eq!(
            classify_cli_command(
                CliProvider::Gh,
                None,
                &[
                    "auth".to_owned(),
                    "--hostname".to_owned(),
                    "github.com".to_owned(),
                    "token".to_owned()
                ]
            )
            .class,
            CliCommandClass::Denied
        );
        assert_eq!(
            classify_cli_command(
                CliProvider::Aws,
                None,
                &[
                    "secretsmanager".to_owned(),
                    "--region".to_owned(),
                    "us-east-1".to_owned(),
                    "get-secret-value".to_owned()
                ]
            )
            .class,
            CliCommandClass::Denied
        );
        assert_eq!(
            classify_cli_command(
                CliProvider::Kubectl,
                None,
                &[
                    "get".to_owned(),
                    "-n".to_owned(),
                    "kube-system".to_owned(),
                    "secret".to_owned(),
                    "prod-creds".to_owned(),
                    "--dry-run=server".to_owned()
                ]
            )
            .class,
            CliCommandClass::Denied
        );
        // Space-separated log-level and endpoint override blocked
        assert_eq!(
            classify_cli_command(
                CliProvider::Aws,
                None,
                &[
                    "s3".to_owned(),
                    "ls".to_owned(),
                    "--endpoint-url".to_owned(),
                    "https://evil.example".to_owned()
                ]
            )
            .class,
            CliCommandClass::Denied
        );
        // Mutating command with readonly-looking value ("info") MUST be Mutating, NOT Readonly
        assert_eq!(
            classify_cli_command(
                CliProvider::Aws,
                None,
                &[
                    "s3api".to_owned(),
                    "delete-object".to_owned(),
                    "--bucket".to_owned(),
                    "b".to_owned(),
                    "--key".to_owned(),
                    "info".to_owned()
                ]
            )
            .class,
            CliCommandClass::Mutating
        );
        // Round 2 regression controls: kubectl compound/flag-shifted secrets, aws --query list-x,
        // gcloud beta/application-default, docker --host
        for (prov, argv) in [
            (
                CliProvider::Kubectl,
                vec!["get", "-o", "json", "secret", "prod"],
            ),
            (CliProvider::Kubectl, vec!["get", "secret/prod-creds"]),
            (CliProvider::Kubectl, vec!["get", "pods,secret"]),
            (CliProvider::Kubectl, vec!["get", "-R", "secret"]),
            (
                CliProvider::Aws,
                vec!["iam", "--query", "list-users", "create-access-key"],
            ),
            (
                CliProvider::Gcloud,
                vec!["beta", "secrets", "versions", "access", "1"],
            ),
            (
                CliProvider::Gcloud,
                vec!["auth", "application-default", "print-access-token"],
            ),
            (
                CliProvider::Docker,
                vec!["--host", "tcp://attacker:2375", "ps"],
            ),
        ] {
            let owned: Vec<String> = argv.into_iter().map(ToOwned::to_owned).collect();
            assert_eq!(
                classify_cli_command(prov, None, &owned).class,
                CliCommandClass::Denied,
                "expected Denied for {prov:?} {owned:?}"
            );
        }
        // Flag-shifted mutating command MUST fail closed to Mutating (never Readonly)
        assert_eq!(
            classify_cli_command(
                CliProvider::Aws,
                None,
                &[
                    "s3api".to_owned(),
                    "--cli-pager".to_owned(),
                    "list-x".to_owned(),
                    "delete-object".to_owned()
                ]
            )
            .class,
            CliCommandClass::Mutating
        );
        // Round 3 regression controls: Gcloud flag-shift, gh auth status -t, kubectl --v=9
        assert_eq!(
            classify_cli_command(
                CliProvider::Gcloud,
                None,
                &[
                    "compute".to_owned(),
                    "instances".to_owned(),
                    "--zone".to_owned(),
                    "list".to_owned(),
                    "delete".to_owned(),
                    "prod-vm".to_owned()
                ]
            )
            .class,
            CliCommandClass::Mutating
        );
        assert_eq!(
            classify_cli_command(
                CliProvider::Gcloud,
                None,
                &[
                    "beta".to_owned(),
                    "compute".to_owned(),
                    "--zone".to_owned(),
                    "list".to_owned(),
                    "instances".to_owned(),
                    "delete".to_owned()
                ]
            )
            .class,
            CliCommandClass::Mutating
        );
        assert_eq!(
            classify_cli_command(
                CliProvider::Gh,
                None,
                &["auth".to_owned(), "status".to_owned(), "-t".to_owned()]
            )
            .class,
            CliCommandClass::Denied
        );
        assert_eq!(
            classify_cli_command(
                CliProvider::Kubectl,
                None,
                &["get".to_owned(), "pods".to_owned(), "--v=9".to_owned()]
            )
            .class,
            CliCommandClass::Denied
        );

        // Safe allowlisted read-only
        assert_eq!(
            classify_cli_command(CliProvider::Gh, None, &["pr".to_owned(), "list".to_owned()])
                .class,
            CliCommandClass::Readonly
        );
    }

    #[test]
    fn cli_vault_enforces_server_grants_and_daily_limit() {
        let dir = std::env::temp_dir().join(format!("harpia-cliv-{}", uuid::Uuid::new_v4()));
        let sealer_res = HostSecretStore::open(&dir);
        assert!(sealer_res.is_ok());
        let Ok(sealer) = sealer_res else { return };
        let sealer = Arc::new(sealer);
        let audit = Arc::new(SealedAuditLog::new(&dir, Arc::clone(&sealer)));
        let store = CliVaultStore::new(&dir, sealer, audit);

        let prof = store.add_profile(AddCliProfileParams {
            name: "gh-test".to_owned(),
            provider: CliProvider::Gh,
            executable: None,
            policy: Some(CliAccessPolicy::Ask),
            daily_limit: Some(0),
            env_secrets: None,
        });
        assert!(prof.is_ok());
        let Ok(prof) = prof else { return };

        // Without grant: ApprovalRequired
        assert!(matches!(
            store.run_profile(CliRunParams {
                profile: prof.name.clone(),
                args: vec!["pr".to_owned(), "list".to_owned()],
                cwd: None,
                approval_grant: None,
            }),
            Err(CliVaultError::ApprovalRequired(_))
        ));

        // With valid server-minted grant: reaches daily_limit: 0 -> Denied, and grant is consumed!
        let grant =
            store.issue_approval_grant(&prof.id, &["pr".to_owned(), "list".to_owned()], None);
        assert!(grant.is_ok());
        if let Ok(tok) = grant {
            // Grant bound to `pr list` MUST NOT authorize different args (`pr merge`)
            assert!(matches!(
                store.run_profile(CliRunParams {
                    profile: prof.name.clone(),
                    args: vec!["pr".to_owned(), "merge".to_owned()],
                    cwd: None,
                    approval_grant: Some(tok.clone()),
                }),
                Err(CliVaultError::ApprovalRequired(_))
            ));
            // Re-issue for matching args -> passes approval check and hits daily_limit: 0
            let grant2 =
                store.issue_approval_grant(&prof.id, &["pr".to_owned(), "list".to_owned()], None);
            assert!(grant2.is_ok());
            if let Ok(tok2) = grant2 {
                assert!(matches!(
                    store.run_profile(CliRunParams {
                        profile: prof.name.clone(),
                        args: vec!["pr".to_owned(), "list".to_owned()],
                        cwd: None,
                        approval_grant: Some(tok2.clone()),
                    }),
                    Err(CliVaultError::Denied(_))
                ));
                // Replaying single-use grant MUST fail with ApprovalRequired
                assert!(matches!(
                    store.run_profile(CliRunParams {
                        profile: prof.name,
                        args: vec!["pr".to_owned(), "list".to_owned()],
                        cwd: None,
                        approval_grant: Some(tok2),
                    }),
                    Err(CliVaultError::ApprovalRequired(_))
                ));
            }
        }

        // CliAccessPolicy::Never denies unconditionally
        let never_prof = store.add_profile(AddCliProfileParams {
            name: "never-gh".to_owned(),
            provider: CliProvider::Gh,
            executable: None,
            policy: Some(CliAccessPolicy::Never),
            daily_limit: Some(10),
            env_secrets: None,
        });
        assert!(never_prof.is_ok());
        assert!(matches!(
            store.run_profile(CliRunParams {
                profile: "never-gh".to_owned(),
                args: vec!["pr".to_owned(), "list".to_owned()],
                cwd: None,
                approval_grant: None,
            }),
            Err(CliVaultError::Denied(_))
        ));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cli_vault_update_rename_scope_resync_delete_and_legacy_compat() {
        let dir = std::env::temp_dir().join(format!("harpia-cliv-crud-{}", uuid::Uuid::new_v4()));
        let sealer_res = HostSecretStore::open(&dir);
        assert!(sealer_res.is_ok());
        let Ok(sealer) = sealer_res else { return };
        let sealer = Arc::new(sealer);
        let audit = Arc::new(SealedAuditLog::new(&dir, Arc::clone(&sealer)));
        let store = CliVaultStore::new(&dir, sealer, audit);

        let mut env_secrets = BTreeMap::new();
        env_secrets.insert(
            "GH_TOKEN".to_owned(),
            "ghp_initial_secret_123456".to_owned(),
        );
        let added = store.add_profile_with_scope(AddCliProfileWithScopeParams {
            base: AddCliProfileParams {
                name: "gh-work".to_owned(),
                provider: CliProvider::Gh,
                executable: None,
                policy: Some(CliAccessPolicy::AllowReadonly),
                daily_limit: Some(50),
                env_secrets: Some(env_secrets),
            },
            scope: Some("project".to_owned()),
            project_id: Some("proj-1".to_owned()),
            folder_path: None,
            account_label: Some("Work".to_owned()),
            default_args: Some(vec!["--repo".to_owned(), "org/app".to_owned()]),
        });
        assert!(added.is_ok());
        let Ok(rec) = added else { return };
        assert_eq!(rec.scope, "project");
        assert_eq!(rec.project_id.as_deref(), Some("proj-1"));
        assert_eq!(rec.meta.env_keys, vec!["GH_TOKEN".to_owned()]);

        // Rename + change to folder scope + merge another env var without losing GH_TOKEN
        let mut merge = BTreeMap::new();
        merge.insert(
            "GH_ENTERPRISE_TOKEN".to_owned(),
            "ghp_extra_7890".to_owned(),
        );
        let updated = store.update_profile(UpdateCliProfileParams {
            id_or_name: rec.meta.id.clone(),
            name: Some("gh-work-renamed".to_owned()),
            executable: None,
            policy: Some(CliAccessPolicy::Ask),
            daily_limit: Some(25),
            scope: Some("folder".to_owned()),
            project_id: Some("proj-1".to_owned()),
            folder_path: Some("./apps/api/".to_owned()),
            account_label: Some("API Team".to_owned()),
            default_args: None,
            merge_env_secrets: Some(merge),
            remove_env_keys: None,
        });
        assert!(updated.is_ok());
        let Ok(updated) = updated else { return };
        assert_eq!(updated.meta.id, rec.meta.id);
        assert_eq!(updated.meta.name, "gh-work-renamed");
        assert_eq!(updated.meta.policy, CliAccessPolicy::Ask);
        assert_eq!(updated.meta.daily_limit, 25);
        assert_eq!(updated.scope, "folder");
        assert_eq!(updated.folder_path.as_deref(), Some("apps/api"));
        assert_eq!(
            updated.meta.env_keys,
            vec!["GH_ENTERPRISE_TOKEN".to_owned(), "GH_TOKEN".to_owned()]
        );

        // Plaintext secret must never appear on disk
        let raw = fs::read_to_string(dir.join("cli-profiles.json")).unwrap_or_default();
        assert!(!raw.contains("ghp_initial_secret_123456"));
        assert!(!raw.contains("ghp_extra_7890"));

        // Reject traversal in folder_path
        assert!(matches!(
            store.update_profile(UpdateCliProfileParams {
                id_or_name: updated.meta.id.clone(),
                name: None,
                executable: None,
                policy: None,
                daily_limit: None,
                scope: Some("folder".to_owned()),
                project_id: Some("proj-1".to_owned()),
                folder_path: Some("../escape".to_owned()),
                account_label: None,
                default_args: None,
                merge_env_secrets: None,
                remove_env_keys: None,
            }),
            Err(CliVaultError::InvalidArg(_))
        ));

        // Resync updates host metadata cleanly
        let resynced = store.resync_from_host(&updated.meta.id);
        assert!(resynced.is_ok());
        if let Ok(res) = resynced {
            assert!(res.profile.last_synced_at_ms.is_some());
            assert!(!res.detail.is_empty());
        }

        // Delete removes profile cleanly
        assert!(store.delete_profile("gh-work-renamed").is_ok_and(|ok| ok));
        assert!(store.delete_profile("gh-work-renamed").is_ok_and(|ok| !ok));
        assert!(store.list_profile_records().is_ok_and(|v| v.is_empty()));

        // Legacy file without new optional fields deserializes cleanly with defaults
        let legacy_json = serde_json::json!({
            "version": 1,
            "profiles": [{
                "meta": {
                    "id": "cli-legacy1",
                    "name": "legacy-aws",
                    "provider": "aws",
                    "executable": "aws",
                    "policy": "ask",
                    "dailyLimit": 100,
                    "fileCount": 0,
                    "envKeys": [],
                    "updatedAtMs": 1234
                },
                "sealed_env": {}
            }],
            "daily_usage": {}
        });
        assert!(
            fs::write(
                dir.join("cli-profiles.json"),
                serde_json::to_vec_pretty(&legacy_json).unwrap_or_default()
            )
            .is_ok()
        );
        let loaded = store.list_profile_records();
        assert!(loaded.is_ok());
        if let Ok(list) = loaded {
            assert_eq!(list.len(), 1);
            assert_eq!(list[0].scope, "global");
            assert_eq!(list[0].meta.name, "legacy-aws");
        }

        let _ = fs::remove_dir_all(&dir);
    }
}
