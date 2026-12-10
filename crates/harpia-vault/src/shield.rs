use std::fs;
use std::path::{Path, PathBuf};

use harpia_protocol::{FileGuardCheckParams, FileGuardDecision, FileProtectionMode};

/// Default sensitive file patterns protected against direct AI agent reads.
const DEFAULT_HARD_PATTERNS: &[&str] = &[
    ".env",
    ".env.",
    ".envrc",
    ".pem",
    ".key",
    ".p12",
    ".pfx",
    "id_rsa",
    "id_ed25519",
    "id_ecdsa",
    "service-account",
    ".npmrc",
    ".netrc",
    ".tfstate",
    ".git-credentials",
    ".aws/credentials",
    ".config/gh/hosts.yml",
    ".docker/config.json",
    ".kube/config",
    "host-master.key",
    "scoped-secrets.json",
    "cli-profiles.json",
    "sudo-rules.json",
    "api-keys.json",
    "sealed-audit.ndjson",
];

const ALLOW_OVERRIDE_PATTERNS: &[&str] = &[".env.example", ".env.sample", ".env.template"];

const MAX_SHELL_SEGMENTS: usize = 64;

fn normalize_path_lexical(raw: &str) -> String {
    let norm = raw.trim().replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for seg in norm.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            parts.pop();
            continue;
        }
        parts.push(seg);
    }
    parts.join("/").to_ascii_lowercase()
}

fn glob_could_match_protected(norm: &str, base: &str) -> Option<&'static str> {
    if !norm
        .chars()
        .any(|c| matches!(c, '*' | '?' | '[' | ']' | '{' | '}'))
    {
        return None;
    }
    // Character classes and brace expansions in path tokens fail closed.
    if norm.contains('[') || norm.contains('{') || norm.contains('}') {
        return Some("glob-charclass-or-brace");
    }
    // Bare wildcards, wildcarded hidden/home dirs, or directory wildcards under sensitive parents fail closed.
    if matches!(base, "*" | "**" | "?" | "*.*")
        || norm.starts_with(".*")
        || norm.contains("/.*")
        || norm.starts_with("~/")
        || norm.contains(".aws/")
        || norm.contains(".ssh/")
        || norm.contains(".kube/")
        || norm.contains(".docker/")
        || norm.contains(".config/gh/")
        || norm.contains("vault/")
    {
        return Some("glob-protected-scope");
    }
    if base.starts_with(".*")
        || base.starts_with(".?")
        || base.starts_with(".e")
        || base.starts_with("*.k")
        || base.starts_with("*.p")
        || base.starts_with("*.t")
        || base.contains("env")
        || base.contains("key")
        || base.contains("rsa")
        || base.contains("ed255")
        || base.contains("ecdsa")
        || base.contains("id_")
        || base.contains("id?")
        || base.contains("credentials")
        || base.contains("npmrc")
        || base.contains("netrc")
        || base.contains("audit")
        || base.contains("profile")
        || base.contains("master")
        || base.contains("secret")
        || base.contains("tfstate")
    {
        return Some("glob-protected-secret");
    }
    None
}

fn match_normalized_path(norm: &str) -> (FileProtectionMode, Option<String>) {
    let base = norm.rsplit('/').next().unwrap_or(norm);

    if let Some(glob_rule) = glob_could_match_protected(norm, base) {
        return (FileProtectionMode::Hard, Some(glob_rule.to_owned()));
    }

    for allow in ALLOW_OVERRIDE_PATTERNS {
        if base == *allow {
            return (FileProtectionMode::Allow, Some((*allow).to_owned()));
        }
    }

    if base.ends_with(".env") || base.contains(".tfstate") {
        return (
            FileProtectionMode::Hard,
            Some("*.env/*.tfstate*".to_owned()),
        );
    }

    for pat in DEFAULT_HARD_PATTERNS {
        let matched = if *pat == ".env" {
            base == ".env"
        } else if *pat == ".env." {
            base.starts_with(".env.")
        } else if pat.starts_with('.') && !pat.contains('/') {
            base == *pat || base.ends_with(pat)
        } else if pat.contains('/') {
            norm.contains(pat)
        } else {
            base == *pat || base.contains(pat)
        };
        if matched {
            return (FileProtectionMode::Hard, Some((*pat).to_owned()));
        }
    }

    (FileProtectionMode::Allow, None)
}

/// Evaluates 3-mode file protection (`allow > hard > soft-scrub`) for a single path,
/// resolving symlinks on disk (anchored at optional `cwd` for relative paths) BEFORE
/// applying `ALLOW_OVERRIDE_PATTERNS` so `.env.example -> .env` cannot bypass protection.
pub fn match_file_protection_in(
    path: &str,
    cwd: Option<&Path>,
) -> (FileProtectionMode, Option<String>) {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return (FileProtectionMode::Allow, None);
    }

    // Fast path: check lexical pattern first so already-blocked paths fail immediately with 0 syscalls.
    let norm = normalize_path_lexical(trimmed);
    let (lex_mode, lex_rule) = match_normalized_path(&norm);
    if lex_mode != FileProtectionMode::Allow {
        return (lex_mode, lex_rule);
    }

    // Skip filesystem syscalls for obvious shell flags (`-m`, `--verbose`) or pure numbers.
    if (trimmed.starts_with('-') && !trimmed.contains(['/', '\\']))
        || trimmed.bytes().all(|b| b.is_ascii_digit())
    {
        return (FileProtectionMode::Allow, None);
    }

    let raw_p = Path::new(trimmed);
    let has_sep = trimmed.contains(['/', '\\']);
    let candidate = if raw_p.is_relative()
        && let Some(base_dir) = cwd
    {
        base_dir.join(raw_p)
    } else {
        raw_p.to_path_buf()
    };

    // For bare single-segment tokens (like `git`, `push`, `origin`, `main`), a single cheap
    // `symlink_metadata` avoids `canonicalize` path walking on non-existent words while still
    // catching symlinks (`alias.txt -> .env` or `.env.example -> .env`).
    if !has_sep && fs::symlink_metadata(&candidate).is_err() {
        return (FileProtectionMode::Allow, None);
    }

    if let Ok(canon) = fs::canonicalize(&candidate) {
        let canon_norm = normalize_path_lexical(&canon.to_string_lossy());
        let (canon_mode, canon_rule) = match_normalized_path(&canon_norm);
        if canon_mode != FileProtectionMode::Allow {
            return (canon_mode, canon_rule);
        }
    }

    (lex_mode, lex_rule)
}

pub fn match_file_protection(path: &str) -> (FileProtectionMode, Option<String>) {
    match_file_protection_in(path, None)
}

/// Unescapes simple shell quoting (`".e""nv"`, `.e\nv`) so obfuscated secret names are caught.
fn unescape_shell_token(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                if let Some(next) = chars.next() {
                    out.push(next);
                }
            }
            '"' | '\'' => {}
            _ => out.push(c),
        }
    }
    out
}

/// Evaluates a `PreToolUse` file or shell guard check against protected secret files.
/// Fails closed if a shell command exceeds `MAX_SHELL_SEGMENTS`.
pub fn evaluate_file_guard(params: &FileGuardCheckParams) -> FileGuardDecision {
    let cwd_path = params
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let cwd_ref = cwd_path.as_deref();

    if let Some(ref p) = params.path {
        let (mode, rule) = match_file_protection_in(p, cwd_ref);
        if mode != FileProtectionMode::Allow {
            return FileGuardDecision {
                allowed: false,
                mode,
                matched_rule: rule.clone(),
                reason: format!(
                    "blocked tool '{}' from reading protected path '{}' (rule: {})",
                    params.tool_name,
                    p,
                    rule.as_deref().unwrap_or("default")
                ),
            };
        }
    }

    if let Some(ref cmd) = params.shell_command {
        // Block any ANSI-C escape quoting (`$'\x...'`, `$'\56...'`, `$'\u002e...'`)
        if cmd.contains("$'\\") {
            return FileGuardDecision {
                allowed: false,
                mode: FileProtectionMode::Hard,
                matched_rule: Some("ansi-c-escape".to_owned()),
                reason: "blocked ANSI-C shell escape sequence (fail-closed)".to_owned(),
            };
        }
        let segments: Vec<&str> = cmd.split([';', '|', '&', '\n', '`']).collect();
        if segments.len() > MAX_SHELL_SEGMENTS {
            return FileGuardDecision {
                allowed: false,
                mode: FileProtectionMode::Hard,
                matched_rule: Some("max-shell-segments".to_owned()),
                reason: format!(
                    "blocked shell command exceeding {MAX_SHELL_SEGMENTS} segments (fail-closed)"
                ),
            };
        }

        for segment in segments {
            for raw_piece in segment
                .split(|c: char| c.is_whitespace() || matches!(c, '<' | '>' | '(' | ')' | '='))
            {
                let unescaped = unescape_shell_token(raw_piece);
                let tok = unescaped.trim_start_matches('$');
                if tok.is_empty() {
                    continue;
                }
                let (mode, rule) = match_file_protection_in(tok, cwd_ref);
                if mode != FileProtectionMode::Allow {
                    return FileGuardDecision {
                        allowed: false,
                        mode,
                        matched_rule: rule.clone(),
                        reason: format!(
                            "blocked shell command referencing protected secret file '{}' (rule: {})",
                            tok,
                            rule.as_deref().unwrap_or("default")
                        ),
                    };
                }
            }
        }
    }

    FileGuardDecision {
        allowed: true,
        mode: FileProtectionMode::Allow,
        matched_rule: None,
        reason: "allowed".to_owned(),
    }
}

/// Detects whether an OS-level Agent Secret Shield sandbox is available on this host.
pub fn detect_sandbox_engine() -> (bool, String) {
    #[cfg(target_os = "linux")]
    {
        if find_binary_in_path("bwrap").is_some() {
            return (true, "bubblewrap (bwrap)".to_owned());
        }
        (false, "bubblewrap (bwrap not installed)".to_owned())
    }
    #[cfg(target_os = "macos")]
    {
        if Path::new("/usr/bin/sandbox-exec").is_file() {
            return (true, "seatbelt (sandbox-exec)".to_owned());
        }
        (false, "seatbelt (unavailable)".to_owned())
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        (false, "unsupported-os".to_owned())
    }
}

/// Configuration for OS-level process sandboxing (Linux `bwrap` / macOS `sandbox-exec`).
#[derive(Debug, Clone, Default)]
pub struct SandboxPolicyConfig {
    pub hidden_dirs: Vec<PathBuf>,
    pub hidden_files: Vec<PathBuf>,
    pub readonly_paths: Vec<PathBuf>,
    pub unshare_pid: bool,
    pub unshare_net: bool,
    /// Set `false` for interactive PTY TUIs so the controlling TTY is preserved.
    pub new_session: bool,
}

impl SandboxPolicyConfig {
    pub fn has_any_restrictions(&self) -> bool {
        !self.hidden_dirs.is_empty()
            || !self.hidden_files.is_empty()
            || !self.readonly_paths.is_empty()
            || self.unshare_pid
            || self.unshare_net
    }
}

/// Builds a hardened Linux `bwrap` command line:
/// - `--new-session` when `config.new_session == true` (prevents TIOCSTI injection on non-PTY runs)
/// - `--unshare-net` when `config.unshare_net == true`
/// - `--unshare-pid --proc /proc` when `config.unshare_pid == true`
/// - Canonicalizes existing `hidden_dirs` (`--tmpfs`), `hidden_files` (`--ro-bind /dev/null`),
///   and `readonly_paths` (`--ro-bind <path> <path>`) so nonexistent paths or symlinks never crash `bwrap`.
pub fn build_bwrap_args_for_policy(
    config: &SandboxPolicyConfig,
    program: &str,
    args: &[String],
) -> Vec<String> {
    let mut out = vec![
        "--dev-bind".to_owned(),
        "/".to_owned(),
        "/".to_owned(),
        "--die-with-parent".to_owned(),
    ];
    if config.new_session {
        out.push("--new-session".to_owned());
    }
    if config.unshare_pid {
        out.push("--unshare-pid".to_owned());
        out.push("--proc".to_owned());
        out.push("/proc".to_owned());
    }
    if config.unshare_net {
        out.push("--unshare-net".to_owned());
    }
    let mut seen_ro = std::collections::BTreeSet::<PathBuf>::new();
    for ro in &config.readonly_paths {
        if let Ok(resolved) = fs::canonicalize(ro)
            && (resolved.is_file() || resolved.is_dir())
            && seen_ro.insert(resolved.clone())
        {
            let s = resolved.display().to_string();
            out.push("--ro-bind".to_owned());
            out.push(s.clone());
            out.push(s);
        }
    }
    for dir in &config.hidden_dirs {
        let resolved = fs::canonicalize(dir).unwrap_or_else(|_| dir.clone());
        if resolved.is_dir() {
            out.push("--tmpfs".to_owned());
            out.push(resolved.display().to_string());
        }
    }
    for file in &config.hidden_files {
        if let Ok(resolved) = fs::canonicalize(file)
            && resolved.is_file()
        {
            out.push("--ro-bind".to_owned());
            out.push("/dev/null".to_owned());
            out.push(resolved.display().to_string());
        }
    }
    out.push("--".to_owned());
    out.push(program.to_owned());
    out.extend(args.iter().cloned());
    out
}

fn escape_seatbelt_string(raw: &str) -> String {
    raw.replace('\\', "\\\\").replace('"', "\\\"")
}

/// Builds a macOS Seatbelt (`sandbox-exec -p`) profile enforcing read-only and hidden paths.
pub fn build_seatbelt_profile(config: &SandboxPolicyConfig) -> String {
    let mut lines = vec!["(version 1)".to_owned(), "(allow default)".to_owned()];
    if config.unshare_net {
        lines.push("(deny network*)".to_owned());
    }
    for ro in &config.readonly_paths {
        if let Ok(resolved) = fs::canonicalize(ro) {
            let escaped = escape_seatbelt_string(&resolved.to_string_lossy());
            if resolved.is_dir() {
                lines.push(format!("(deny file-write* (subpath \"{escaped}\"))"));
            } else if resolved.is_file() {
                lines.push(format!("(deny file-write* (literal \"{escaped}\"))"));
            }
        }
    }
    for dir in &config.hidden_dirs {
        if let Ok(resolved) = fs::canonicalize(dir)
            && resolved.is_dir()
        {
            let escaped = escape_seatbelt_string(&resolved.to_string_lossy());
            lines.push(format!("(deny file-read* (subpath \"{escaped}\"))"));
            lines.push(format!("(deny file-write* (subpath \"{escaped}\"))"));
        }
    }
    for file in &config.hidden_files {
        if let Ok(resolved) = fs::canonicalize(file)
            && resolved.is_file()
        {
            let escaped = escape_seatbelt_string(&resolved.to_string_lossy());
            lines.push(format!("(deny file-read* (literal \"{escaped}\"))"));
            lines.push(format!("(deny file-write* (literal \"{escaped}\"))"));
        }
    }
    lines.join("\n")
}

/// Wraps `program` + `args` inside the host OS sandbox (`bwrap` on Linux, `sandbox-exec` on macOS)
/// when an engine is available and `config` specifies at least one effective restriction.
/// Returns `None` if no sandbox engine is available or no existing paths needed protection.
pub fn wrap_command_with_sandbox(
    config: &SandboxPolicyConfig,
    program: &str,
    args: &[String],
) -> Option<(String, Vec<String>)> {
    if !config.has_any_restrictions() {
        return None;
    }
    let has_existing_path_rule = config.readonly_paths.iter().any(|p| p.exists())
        || config.hidden_dirs.iter().any(|p| p.is_dir())
        || config.hidden_files.iter().any(|p| p.is_file());
    if !has_existing_path_rule && !config.unshare_pid && !config.unshare_net {
        return None;
    }

    #[cfg(target_os = "linux")]
    {
        let bwrap_bin = find_binary_in_path("bwrap")?;
        let wrapped = build_bwrap_args_for_policy(config, program, args);
        Some((bwrap_bin.display().to_string(), wrapped))
    }
    #[cfg(target_os = "macos")]
    {
        if !Path::new("/usr/bin/sandbox-exec").is_file() {
            return None;
        }
        let profile = build_seatbelt_profile(config);
        let mut wrapped = vec!["-p".to_owned(), profile, program.to_owned()];
        wrapped.extend(args.iter().cloned());
        Some(("/usr/bin/sandbox-exec".to_owned(), wrapped))
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (program, args);
        None
    }
}

/// Builds a hardened Linux `bwrap` command line (backwards-compatible helper).
pub fn build_bwrap_args(
    hidden_dirs: &[PathBuf],
    hidden_files: &[PathBuf],
    unshare_pid: bool,
    unshare_net: bool,
    program: &str,
    args: &[String],
) -> Vec<String> {
    build_bwrap_args_for_policy(
        &SandboxPolicyConfig {
            hidden_dirs: hidden_dirs.to_vec(),
            hidden_files: hidden_files.to_vec(),
            readonly_paths: Vec::new(),
            unshare_pid,
            unshare_net,
            new_session: true,
        },
        program,
        args,
    )
}

#[cfg(target_os = "linux")]
fn find_binary_in_path(name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let p = dir.join(name);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_guard_blocks_globs_obfuscation_trailing_slash_symlinks_and_segment_flood() {
        // Basic + trailing slash + *.env + .. collapsing + .tfstate.backup
        for bad_path in [
            "/repo/apps/api/.env.production",
            "/repo/.env/",
            "/repo/prod.env",
            "/repo/.aws/./credentials",
            "~/.aws/x/../credentials",
            "/repo/terraform.tfstate.backup",
            "/data/vault/host-master.key",
        ] {
            assert!(
                !evaluate_file_guard(&FileGuardCheckParams {
                    tool_name: "read_file".to_owned(),
                    path: Some(bad_path.to_owned()),
                    shell_command: None,
                    cwd: None,
                })
                .allowed,
                "expected '{bad_path}' to be blocked"
            );
        }

        // .env.example allowed when regular file
        assert!(
            evaluate_file_guard(&FileGuardCheckParams {
                tool_name: "read_file".to_owned(),
                path: Some("/repo/.env.example".to_owned()),
                shell_command: None,
                cwd: None,
            })
            .allowed
        );

        // Relative symlink alias.txt -> .env MUST be blocked when cwd is supplied
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let tmp = std::env::temp_dir().join(format!("harpia-shield-{}", uuid::Uuid::new_v4()));
            assert!(fs::create_dir_all(&tmp).is_ok());
            assert!(fs::write(tmp.join(".env"), "SECRET=12345678\n").is_ok());
            assert!(symlink(tmp.join(".env"), tmp.join(".env.example")).is_ok());
            assert!(symlink(tmp.join(".env"), tmp.join("alias.txt")).is_ok());
            assert!(
                !evaluate_file_guard(&FileGuardCheckParams {
                    tool_name: "read_file".to_owned(),
                    path: Some(tmp.join(".env.example").display().to_string()),
                    shell_command: None,
                    cwd: None,
                })
                .allowed
            );
            assert!(
                !evaluate_file_guard(&FileGuardCheckParams {
                    tool_name: "read_file".to_owned(),
                    path: Some("alias.txt".to_owned()),
                    shell_command: None,
                    cwd: Some(tmp.display().to_string()),
                })
                .allowed
            );
            let _ = fs::remove_dir_all(&tmp);
        }

        // Shell bypasses: globs, bare *, .ssh/*, brace obfuscation, char class, ANSI-C hex/octal/unicode
        for bad_cmd in [
            "cat ~/.ssh/id_ed25519 | base64",
            "cat .env*",
            "cat *",
            "cat *.*",
            "cat ~/.ssh/*",
            "cat ~/.a*/c*",
            "cat [.]env",
            "cat {.e,x}nv",
            "cat {a,.env}",
            "cat .?nv",
            "cat $'\\x2eenv'",
            "cat $'\\56env'",
            "cat $'\\u002eenv'",
            "cat<.env",
            "cat \".e\"\"nv\"",
            "cat .e\\nv",
            "F=.env; cat $F",
        ] {
            assert!(
                !evaluate_file_guard(&FileGuardCheckParams {
                    tool_name: "run_command".to_owned(),
                    path: None,
                    shell_command: Some(bad_cmd.to_owned()),
                    cwd: None,
                })
                .allowed,
                "expected shell cmd '{bad_cmd}' to be blocked"
            );
        }

        // >64 segments fails closed
        let flood = format!("{} cat .env", "true;".repeat(70));
        assert!(
            !evaluate_file_guard(&FileGuardCheckParams {
                tool_name: "run_command".to_owned(),
                path: None,
                shell_command: Some(flood),
                cwd: None,
            })
            .allowed
        );
    }

    #[test]
    fn sandbox_readonly_args_and_seatbelt_profile_lock_deny_paths() {
        let tmp = std::env::temp_dir().join(format!("harpia-ro-sandbox-{}", uuid::Uuid::new_v4()));
        let locked_dir = tmp.join("migrations");
        let locked_file = tmp.join("policy.json");
        assert!(fs::create_dir_all(&locked_dir).is_ok());
        assert!(fs::write(&locked_file, "{}\n").is_ok());

        let cfg = SandboxPolicyConfig {
            hidden_dirs: vec![],
            hidden_files: vec![],
            readonly_paths: vec![locked_dir.clone(), locked_file.clone()],
            unshare_pid: false,
            unshare_net: false,
            new_session: false,
        };
        let bwrap_args =
            build_bwrap_args_for_policy(&cfg, "sh", &["-c".to_owned(), "true".to_owned()]);
        assert!(!bwrap_args.iter().any(|a| a == "--new-session"));
        let ro_count = bwrap_args.iter().filter(|a| *a == "--ro-bind").count();
        assert_eq!(ro_count, 2);

        let seatbelt = build_seatbelt_profile(&cfg);
        assert!(seatbelt.contains("(deny file-write* (subpath"));
        assert!(seatbelt.contains("(deny file-write* (literal"));

        let _ = fs::remove_dir_all(&tmp);
    }
}
