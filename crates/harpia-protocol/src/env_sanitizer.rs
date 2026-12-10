//! Centralized environment sanitization profiles for Harpia Studio child processes.
//!
//! Enforces three distinct tiers so autonomous AI agents, workspace hooks, and CLI Vault
//! commands cannot harvest ambient host credentials, while interactive human PTYs retain
//! ergonomic developer tooling (`PATH`, `HOME`, `TERM`, toolchains).

/// Sanitization tier applied when spawning a child process.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnvSanitizationTier {
    /// Minimum baseline applied to EVERY child process (including interactive human PTYs):
    /// strips dynamic loader / shell startup hijacks and Harpia internal auth secrets.
    InteractivePty,
    /// Strict sanitization for autonomous AI agents, workspace hooks, and CLI Vault runs:
    /// strips all ambient cloud, AI provider, VCS, and generic secret/token variables
    /// in addition to loader/shell hijack variables.
    AgentAndVault,
}

/// Loader, runtime-injection, and Harpia-internal variables stripped from ALL child processes.
const ALWAYS_STRIP_EXACT: &[&str] = &[
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "LD_AUDIT",
    "LD_DEBUG",
    "LD_ORIGIN_PATH",
    "GCONV_PATH",
    "GLIBC_TUNABLES",
    "BASH_ENV",
    "ENV",
    "IFS",
    "ZDOTDIR",
    "PROMPT_COMMAND",
    "NODE_OPTIONS",
    "PYTHONPATH",
    "PYTHONSTARTUP",
    "PERL5OPT",
    "RUBYOPT",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
    "GIT_EXEC_PATH",
    "HARPIA_AUTH_TOKEN",
    "HARPIA_DAEMON_TOKEN",
    "HARPIA_MASTER_KEY",
    "HARPIA_POLICY_SHA256",
    "HARPIA_SERVER_TOKEN",
];

const ALWAYS_STRIP_PREFIXES: &[&str] = &["DYLD_", "LD_", "BASH_FUNC_"];

/// Additional ambient credential/secret prefixes stripped for autonomous agents, hooks,
/// and CLI Vault subprocesses.
const AGENT_STRIP_EXACT: &[&str] = &[
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GITLAB_TOKEN",
    "GIT_ASKPASS",
    "GIT_SSH_COMMAND",
    "SSH_ASKPASS",
    "SSL_CERT_FILE",
    "CURL_CA_BUNDLE",
    "NODE_EXTRA_CA_CERTS",
    "REQUESTS_CA_BUNDLE",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "NPM_TOKEN",
    "NODE_AUTH_TOKEN",
    "PYPI_TOKEN",
    "CARGO_REGISTRY_TOKEN",
    "DOCKER_AUTH_CONFIG",
    "KUBECONFIG",
    "DATABASE_URL",
    "REDIS_URL",
];

const AGENT_STRIP_PREFIXES: &[&str] = &[
    "AWS_",
    "AZURE_",
    "GCP_",
    "GOOGLE_CLOUD_",
    "OPENAI_",
    "ANTHROPIC_",
    "GEMINI_",
    "CLAUDE_API_",
    "GROK_",
    "STRIPE_",
    "TWILIO_",
    "SENTRY_AUTH_",
    "VERCEL_",
    "FLY_API_",
    "SUPABASE_",
    "LINEAR_",
    "SLACK_",
    "HF_TOKEN",
    "HUGGING_FACE_",
    "NETLIFY_AUTH_",
    "CLOUDFLARE_API_",
    "DIGITALOCEAN_",
    "HEROKU_API_",
];

const AGENT_STRIP_SUFFIXES: &[&str] = &[
    "_API_KEY",
    "_SECRET",
    "_SECRET_KEY",
    "_ACCESS_KEY",
    "_PRIVATE_KEY",
    "_SIGNING_KEY",
    "_MASTER_KEY",
    "_ENCRYPTION_KEY",
    "_TOKEN",
    "_AUTH_TOKEN",
    "_ACCESS_TOKEN",
    "_REFRESH_TOKEN",
    "_PASSWORD",
    "_PASSWD",
    "_PASSPHRASE",
    "_PAT",
    "_BEARER",
    "_CREDENTIAL",
    "_CREDENTIALS",
    "_CONNECTION_STRING",
    "_DSN",
];

/// Returns `true` if `key` must be removed from an inherited host environment under `tier`.
pub fn should_strip_env_key(key: &str, tier: EnvSanitizationTier) -> bool {
    let upper = key.trim().to_ascii_uppercase();
    if upper.is_empty() {
        return true;
    }

    if ALWAYS_STRIP_EXACT.contains(&upper.as_str())
        || ALWAYS_STRIP_PREFIXES.iter().any(|p| upper.starts_with(p))
    {
        return true;
    }

    if tier == EnvSanitizationTier::AgentAndVault
        && (AGENT_STRIP_EXACT.contains(&upper.as_str())
            || AGENT_STRIP_PREFIXES.iter().any(|p| upper.starts_with(p))
            || AGENT_STRIP_SUFFIXES.iter().any(|s| upper.ends_with(s)))
    {
        return true;
    }

    false
}

/// Filters an iterator of `(key, value)` environment pairs according to `tier`.
pub fn sanitize_env_pairs<I>(pairs: I, tier: EnvSanitizationTier) -> Vec<(String, String)>
where
    I: IntoIterator<Item = (String, String)>,
{
    pairs
        .into_iter()
        .filter(|(k, _)| !should_strip_env_key(k, tier))
        .collect()
}

/// Safe baseline host variables preserved when constructing a clean allowlisted environment
/// (e.g. for `CliVaultStore` executions where `env_clear()` is enforced).
pub const SAFE_ALLOWLIST_ENV_KEYS: &[&str] = &[
    "PATH",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "COLORTERM",
    "TMPDIR",
    "TEMP",
    "TMP",
    "TZ",
    "USER",
    "LOGNAME",
    "SYSTEMROOT",
    "COMSPEC",
    "WINDIR",
    "PATHEXT",
    "NO_COLOR",
    "FORCE_COLOR",
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interactive_pty_strips_loader_and_harpia_tokens_but_keeps_toolchains() {
        assert!(should_strip_env_key(
            "LD_PRELOAD",
            EnvSanitizationTier::InteractivePty
        ));
        assert!(should_strip_env_key(
            "DYLD_INSERT_LIBRARIES",
            EnvSanitizationTier::InteractivePty
        ));
        assert!(should_strip_env_key(
            "HARPIA_AUTH_TOKEN",
            EnvSanitizationTier::InteractivePty
        ));
        assert!(should_strip_env_key(
            "BASH_ENV",
            EnvSanitizationTier::InteractivePty
        ));
        assert!(!should_strip_env_key(
            "PATH",
            EnvSanitizationTier::InteractivePty
        ));
        assert!(!should_strip_env_key(
            "HOME",
            EnvSanitizationTier::InteractivePty
        ));
        assert!(!should_strip_env_key(
            "CARGO_HOME",
            EnvSanitizationTier::InteractivePty
        ));
    }

    #[test]
    fn agent_and_vault_tier_strips_ambient_cloud_and_ai_secrets() {
        for key in [
            "AWS_SECRET_ACCESS_KEY",
            "GITHUB_TOKEN",
            "GH_TOKEN",
            "OPENAI_API_KEY",
            "ANTHROPIC_API_KEY",
            "CUSTOM_SERVICE_SECRET",
            "DB_PASSWORD",
            "GIT_SSH_COMMAND",
            "SSL_CERT_FILE",
            "GOOGLE_APPLICATION_CREDENTIALS",
        ] {
            assert!(
                should_strip_env_key(key, EnvSanitizationTier::AgentAndVault),
                "expected {key} to be stripped"
            );
        }
        for safe in ["PATH", "HOME", "TERM", "LANG", "RUSTUP_HOME", "CARGO_HOME"] {
            assert!(
                !should_strip_env_key(safe, EnvSanitizationTier::AgentAndVault),
                "expected {safe} to be preserved"
            );
        }
    }
}
