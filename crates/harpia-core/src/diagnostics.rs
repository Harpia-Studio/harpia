use std::collections::VecDeque;
use std::path::Path;
use std::process::Command;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use harpia_cdp::browser::detect_chromium_binaries;
use harpia_cdp::computer_use::detect_computer_use_capabilities;
use harpia_protocol::{
    DiagnosticBundleResult, DoctorCheckItem, DoctorCheckStatus, DoctorReport, RecordSpanParams,
    SpanRecord,
};
use harpia_vault::shield::detect_sandbox_engine;
use uuid::Uuid;

use crate::agents_catalog::detect_installed_agents;

const MAX_SPANS: usize = 256;
const MAX_SPAN_META_LEN: usize = 128;
const MAX_SPAN_DETAIL_LEN: usize = 2048;

#[derive(Debug)]
pub struct DiagnosticsEngine {
    spans: Mutex<VecDeque<SpanRecord>>,
}

impl Default for DiagnosticsEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl DiagnosticsEngine {
    pub fn new() -> Self {
        Self {
            spans: Mutex::new(VecDeque::with_capacity(MAX_SPANS)),
        }
    }

    pub fn record_span(&self, params: RecordSpanParams) -> Result<SpanRecord, String> {
        let name = params.name.trim();
        let category = params.category.trim();
        let status = params.status.trim();
        if name.is_empty() || category.is_empty() || status.is_empty() {
            return Err("span name, category, and status must be non-empty".to_owned());
        }
        if name.len() > MAX_SPAN_META_LEN
            || category.len() > MAX_SPAN_META_LEN
            || status.len() > MAX_SPAN_META_LEN
        {
            return Err(format!(
                "span name, category, and status must each be <= {MAX_SPAN_META_LEN} bytes"
            ));
        }
        if let Some(ref d) = params.detail
            && d.len() > MAX_SPAN_DETAIL_LEN
        {
            return Err(format!(
                "span detail must be <= {MAX_SPAN_DETAIL_LEN} bytes"
            ));
        }

        let record = SpanRecord {
            span_id: Uuid::new_v4().to_string(),
            name: redact_sensitive_text(name).0,
            category: redact_sensitive_text(category).0,
            started_at_ms: now_ms(),
            duration_ms: params.duration_ms,
            status: redact_sensitive_text(status).0,
            detail: params.detail.map(|d| redact_sensitive_text(&d).0),
        };
        let mut guard = self
            .spans
            .lock()
            .map_err(|_| "diagnostics span mutex poisoned".to_owned())?;
        if guard.len() >= MAX_SPANS {
            guard.pop_front();
        }
        guard.push_back(record.clone());
        Ok(record)
    }

    pub fn list_spans(&self) -> Result<Vec<SpanRecord>, String> {
        let guard = self
            .spans
            .lock()
            .map_err(|_| "diagnostics span mutex poisoned".to_owned())?;
        Ok(guard.iter().cloned().collect())
    }

    pub fn run_doctor(
        &self,
        channel: &str,
        app_version: &str,
        instance_dir: &Path,
        profile_dir: Option<&Path>,
    ) -> DoctorReport {
        let mut checks = Vec::new();

        // 1. Channel & instance directory posture (read-only probe, no directory creation side-effect)
        let path_exists = instance_dir.exists();
        let dir_exists = instance_dir.is_dir();
        let dir_writable = if dir_exists {
            probe_dir_writable(instance_dir)
        } else if path_exists {
            // Exists as a non-directory (e.g. regular file) -> cannot be used as instance dir
            false
        } else {
            nearest_existing_ancestor(instance_dir).is_some_and(probe_dir_writable)
        };
        checks.push(DoctorCheckItem {
            id: "channel_isolation".to_owned(),
            category: "runtime".to_owned(),
            title: "Channel & Instance Directory".to_owned(),
            status: if dir_exists && dir_writable {
                DoctorCheckStatus::Ok
            } else if !path_exists && dir_writable {
                DoctorCheckStatus::Warn
            } else {
                DoctorCheckStatus::Fail
            },
            detail: format!(
                "channel={channel}, dir={}, exists={dir_exists}, writable={dir_writable}",
                instance_dir.display()
            ),
            remediation: if dir_exists && dir_writable {
                None
            } else if !path_exists && dir_writable {
                Some("Instance directory has not been initialized yet; it will be created on first write.".to_owned())
            } else {
                Some("Ensure the Harpia instance directory is a writable directory.".to_owned())
            },
        });

        // 2. Git binary
        checks.push(probe_binary(
            "git_binary",
            "git",
            "Git CLI",
            "git",
            &["--version"],
            true,
            "Install Git 2.35+ and ensure `git` is on PATH.",
        ));

        // 3. Ripgrep binary (recommended for fast workspace search)
        checks.push(probe_binary(
            "ripgrep_binary",
            "search",
            "Ripgrep (rg)",
            "rg",
            &["--version"],
            false,
            "Install ripgrep (`rg`) for accelerated full-text workspace search.",
        ));

        // 4. Profile storage directory
        if let Some(pdir) = profile_dir {
            let ok = pdir.exists();
            checks.push(DoctorCheckItem {
                id: "profile_storage".to_owned(),
                category: "storage".to_owned(),
                title: "Active Profile Storage".to_owned(),
                status: if ok {
                    DoctorCheckStatus::Ok
                } else {
                    DoctorCheckStatus::Warn
                },
                detail: format!("profile_dir={}, exists={ok}", pdir.display()),
                remediation: if ok {
                    None
                } else {
                    Some("Profile storage will be initialized on first state write.".to_owned())
                },
            });
        }

        // 5. OS Secret Shield posture
        let (sandbox_available, sandbox_engine) = detect_sandbox_engine();
        checks.push(DoctorCheckItem {
            id: "vault_shield".to_owned(),
            category: "security".to_owned(),
            title: "OS Agent Secret Shield".to_owned(),
            status: if sandbox_available {
                DoctorCheckStatus::Ok
            } else {
                DoctorCheckStatus::Warn
            },
            detail: format!("engine={sandbox_engine}, available={sandbox_available}"),
            remediation: if sandbox_available {
                None
            } else {
                Some("Install bubblewrap (`bwrap`) on Linux or run on macOS Seatbelt.".to_owned())
            },
        });

        // 6. Installed AI Agents
        let agents = detect_installed_agents();
        let installed_count = agents.iter().filter(|a| a.installed).count();
        checks.push(DoctorCheckItem {
            id: "installed_agents".to_owned(),
            category: "agents".to_owned(),
            title: "AI Coding Agent CLIs".to_owned(),
            status: if installed_count > 0 {
                DoctorCheckStatus::Ok
            } else {
                DoctorCheckStatus::Warn
            },
            detail: format!(
                "{installed_count} of {} cataloged agent CLIs detected on PATH",
                agents.len()
            ),
            remediation: if installed_count > 0 {
                None
            } else {
                Some(
                    "Install at least one supported agent CLI (Claude Code, Codex, Gemini, Aider, etc.)."
                        .to_owned(),
                )
            },
        });

        // 7. External Chromium binaries (for CDP browser sessions)
        let browsers = detect_chromium_binaries();
        checks.push(DoctorCheckItem {
            id: "browser_binaries".to_owned(),
            category: "automation".to_owned(),
            title: "External Chromium / Chrome Binaries".to_owned(),
            status: if !browsers.is_empty() {
                DoctorCheckStatus::Ok
            } else {
                DoctorCheckStatus::Warn
            },
            detail: if browsers.is_empty() {
                "No external Chromium/Chrome binary detected on PATH or standard locations"
                    .to_owned()
            } else {
                format!("{} browser binary candidate(s) detected", browsers.len())
            },
            remediation: if browsers.is_empty() {
                Some(
                    "Install Chromium or Google Chrome to enable per-worktree CDP browser sessions."
                        .to_owned(),
                )
            } else {
                None
            },
        });

        // 8. Computer Use OS capabilities
        let cu = detect_computer_use_capabilities();
        checks.push(DoctorCheckItem {
            id: "computer_use_os".to_owned(),
            category: "automation".to_owned(),
            title: "Computer Use OS Capabilities".to_owned(),
            status: DoctorCheckStatus::Ok,
            detail: format!(
                "platform={:?}, a11y={}, capture={}, background_default={}",
                cu.platform,
                cu.accessibility_backend,
                cu.capture_backend,
                cu.background_launch_default
            ),
            remediation: None,
        });

        let healthy = checks.iter().all(|c| c.status != DoctorCheckStatus::Fail);

        DoctorReport {
            generated_at_ms: now_ms(),
            channel: channel.to_owned(),
            app_version: app_version.to_owned(),
            os: std::env::consts::OS.to_owned(),
            arch: std::env::consts::ARCH.to_owned(),
            healthy,
            checks,
        }
    }

    pub fn export_redacted_bundle(
        &self,
        channel: &str,
        app_version: &str,
        instance_dir: &Path,
        profile_dir: Option<&Path>,
    ) -> Result<DiagnosticBundleResult, String> {
        let mut report = self.run_doctor(channel, app_version, instance_dir, profile_dir);
        let mut spans = self.list_spans()?;
        let mut redacted_field_count: u64 = 0;

        for check in &mut report.checks {
            let (clean_detail, count) = redact_sensitive_text(&check.detail);
            check.detail = clean_detail;
            redacted_field_count += count;
            if let Some(ref rem) = check.remediation {
                let (clean_rem, rem_count) = redact_sensitive_text(rem);
                check.remediation = Some(clean_rem);
                redacted_field_count += rem_count;
            }
        }
        for span in &mut spans {
            let (clean_name, n_count) = redact_sensitive_text(&span.name);
            span.name = clean_name;
            redacted_field_count += n_count;

            let (clean_cat, c_count) = redact_sensitive_text(&span.category);
            span.category = clean_cat;
            redacted_field_count += c_count;

            let (clean_status, s_count) = redact_sensitive_text(&span.status);
            span.status = clean_status;
            redacted_field_count += s_count;

            if let Some(ref det) = span.detail {
                let (clean, count) = redact_sensitive_text(det);
                span.detail = Some(clean);
                redacted_field_count += count;
            }
        }

        let generated_at_ms = now_ms();
        let payload = serde_json::json!({
            "schema": "harpia.diagnostic.bundle.v1",
            "generatedAtMs": generated_at_ms,
            "redactedFieldCount": redacted_field_count,
            "report": report,
            "recentSpans": spans,
        });
        let summary_json = serde_json::to_string_pretty(&payload).map_err(|e| e.to_string())?;

        Ok(DiagnosticBundleResult {
            generated_at_ms,
            redacted_field_count,
            report,
            recent_spans: spans,
            summary_json,
        })
    }
}

fn nearest_existing_ancestor(path: &Path) -> Option<&Path> {
    let mut cur = path.parent();
    while let Some(p) = cur {
        if p.exists() {
            return Some(p);
        }
        cur = p.parent();
    }
    None
}

fn probe_dir_writable(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    let probe = dir.join(format!(".harpia-probe-{}", Uuid::new_v4()));
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn probe_binary(
    id: &str,
    category: &str,
    title: &str,
    bin: &str,
    args: &[&str],
    required: bool,
    remediation: &str,
) -> DoctorCheckItem {
    match Command::new(bin).args(args).output() {
        Ok(out) if out.status.success() => {
            let first_line = String::from_utf8_lossy(&out.stdout)
                .lines()
                .next()
                .unwrap_or("available")
                .trim()
                .to_owned();
            DoctorCheckItem {
                id: id.to_owned(),
                category: category.to_owned(),
                title: title.to_owned(),
                status: DoctorCheckStatus::Ok,
                detail: first_line,
                remediation: None,
            }
        }
        Ok(out) => DoctorCheckItem {
            id: id.to_owned(),
            category: category.to_owned(),
            title: title.to_owned(),
            status: if required {
                DoctorCheckStatus::Fail
            } else {
                DoctorCheckStatus::Warn
            },
            detail: format!("exited with status {}", out.status),
            remediation: Some(remediation.to_owned()),
        },
        Err(err) => DoctorCheckItem {
            id: id.to_owned(),
            category: category.to_owned(),
            title: title.to_owned(),
            status: if required {
                DoctorCheckStatus::Fail
            } else {
                DoctorCheckStatus::Warn
            },
            detail: format!("not found ({err})"),
            remediation: Some(remediation.to_owned()),
        },
    }
}

/// Redacts common credential/token patterns from diagnostic text before export.
fn may_contain_sensitive_material(input: &str) -> bool {
    let bytes = input.as_bytes();
    for &b in bytes {
        if matches!(b, b':' | b'=' | b'-' | b'_' | b'@') {
            return true;
        }
    }
    // Check case-insensitive markers that don't require punctuation (`Bearer `, `Basic `, `AKIA`, `ASIA`, `AIza`, `eyJ`).
    let lower = input.as_bytes();
    for win in lower.windows(4) {
        if win.eq_ignore_ascii_case(b"bear")
            || win.eq_ignore_ascii_case(b"basi")
            || win.eq_ignore_ascii_case(b"akia")
            || win.eq_ignore_ascii_case(b"asia")
            || win.eq_ignore_ascii_case(b"aiza")
            || win == b"eyJ0"
            || win.starts_with(b"eyJ")
        {
            return true;
        }
    }
    false
}

/// Idempotent: already-redacted `[REDACTED]` / `[REDACTED_PEM_BLOCK]` placeholders are not re-counted.
pub fn redact_sensitive_text(input: &str) -> (String, u64) {
    if !may_contain_sensitive_material(input) {
        return (input.to_owned(), 0);
    }
    let mut redactions: u64 = 0;

    // Pass 1: PEM private key blocks (multiline)
    let mut text = input.to_owned();
    while let Some(begin_idx) = text.find("-----BEGIN ") {
        let rest = &text[begin_idx..];
        if let Some(end_rel) = rest.find("-----END ") {
            let after_end = &rest[end_rel..];
            let block_end = after_end
                .find("-----")
                .and_then(|_| {
                    let tail = &after_end["-----END ".len()..];
                    tail.find("-----")
                        .map(|i| begin_idx + end_rel + "-----END ".len() + i + 5)
                })
                .unwrap_or(text.len());
            text.replace_range(begin_idx..block_end, "[REDACTED_PEM_BLOCK]");
            redactions += 1;
        } else {
            text.replace_range(begin_idx.., "[REDACTED_PEM_BLOCK]");
            redactions += 1;
            break;
        }
    }

    // Pass 2: URL embedded credentials (scheme://user:pass@host)
    text = redact_url_credentials(&text, &mut redactions);

    // Pass 3: Authorization Bearer / Basic schemes (line-bounded, quote-aware, prefix-aware)
    // and known secret token prefixes (delimiter-preserving).
    let pass3 = redact_auth_and_tokens(&text, &mut redactions);

    // Pass 4: Quoted/unquoted key=value or key:value pairs (supports spaces inside quotes)
    let out = redact_sensitive_kv(&pass3, &mut redactions);

    (out, redactions)
}

fn redact_auth_and_tokens(text: &str, redactions: &mut u64) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.char_indices().peekable();
    let mut redact_next_word = false;

    while let Some((start, ch)) = chars.next() {
        if ch == '\n' || ch == '\r' {
            redact_next_word = false;
            out.push(ch);
            continue;
        }
        if ch.is_whitespace() {
            out.push(ch);
            continue;
        }

        // If expecting a Bearer/Basic credential and it starts with a quote, consume the full quoted span
        if redact_next_word && (ch == '"' || ch == '\'') {
            redact_next_word = false;
            let quote = ch;
            let val_start = start + ch.len_utf8();
            let mut end = text.len();
            let mut escaped = false;
            while let Some(&(idx, c)) = chars.peek() {
                if c == '\n' || c == '\r' {
                    end = idx;
                    break;
                }
                chars.next();
                if escaped {
                    escaped = false;
                } else if c == '\\' {
                    escaped = true;
                } else if c == quote {
                    end = idx;
                    break;
                }
            }
            let inner = &text[val_start..end];
            out.push(quote);
            if inner == "[REDACTED]" || inner.is_empty() {
                out.push_str(inner);
            } else {
                out.push_str("[REDACTED]");
                *redactions += 1;
            }
            if end < text.len() && text[end..].starts_with(quote) {
                out.push(quote);
            }
            continue;
        }

        let mut end = text.len();
        while let Some(&(idx, c)) = chars.peek() {
            if c.is_whitespace() {
                end = idx;
                break;
            }
            chars.next();
        }
        let word = &text[start..end];
        let (lead, core, trail) = split_token_delimiters(word);
        let core_lower = core.to_ascii_lowercase();

        if redact_next_word {
            redact_next_word = false;
            if is_already_redacted(word) || core.is_empty() {
                out.push_str(word);
            } else {
                out.push_str(lead);
                out.push_str("[REDACTED]");
                out.push_str(trail);
                *redactions += 1;
            }
            continue;
        }

        // Match standalone "Bearer"/"Basic", quoted "\"Bearer", or prefixed "Authorization:Bearer" / "token=Bearer"
        if core_lower == "bearer"
            || core_lower == "basic"
            || core_lower.ends_with(":bearer")
            || core_lower.ends_with("=bearer")
            || core_lower.ends_with(":basic")
            || core_lower.ends_with("=basic")
        {
            out.push_str(word);
            redact_next_word = true;
            continue;
        }

        if looks_like_secret_token(core) {
            out.push_str(lead);
            out.push_str("[REDACTED]");
            out.push_str(trail);
            *redactions += 1;
            continue;
        }

        out.push_str(word);
    }

    out
}

fn is_already_redacted(token: &str) -> bool {
    let trimmed =
        token.trim_matches(|c: char| matches!(c, '"' | '\'' | ',' | ';' | '.' | ')' | '}'));
    trimmed == "[REDACTED]" || trimmed == "[REDACTED_PEM_BLOCK]"
}

fn split_token_delimiters(word: &str) -> (&str, &str, &str) {
    let is_delim = |c: char| {
        matches!(
            c,
            '"' | '\'' | ',' | ';' | ')' | ']' | '}' | '(' | '[' | '{' | '.'
        )
    };
    let lead_len = word
        .char_indices()
        .find(|&(_, c)| !is_delim(c))
        .map(|(i, _)| i)
        .unwrap_or(word.len());
    let rest = &word[lead_len..];
    let trail_start = rest
        .char_indices()
        .rev()
        .find(|&(_, c)| !is_delim(c))
        .map(|(i, c)| i + c.len_utf8())
        .unwrap_or(0);
    (
        &word[..lead_len],
        &rest[..trail_start],
        &rest[trail_start..],
    )
}

fn redact_url_credentials(input: &str, redactions: &mut u64) -> String {
    let mut result = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(scheme_pos) = rest.find("://") {
        let after_scheme = &rest[scheme_pos + 3..];
        let authority_end = after_scheme
            .find(|c: char| c.is_whitespace() || matches!(c, '/' | '?' | '#' | '"' | '\'' | ')'))
            .unwrap_or(after_scheme.len());
        let authority = &after_scheme[..authority_end];
        if let Some(at_pos) = authority.rfind('@') {
            let userinfo = &authority[..at_pos];
            result.push_str(&rest[..scheme_pos + 3]);
            if userinfo == "[REDACTED]" {
                result.push_str(authority);
            } else {
                result.push_str("[REDACTED]");
                result.push_str(&authority[at_pos..]);
                *redactions += 1;
            }
            rest = &after_scheme[authority_end..];
        } else {
            result.push_str(&rest[..scheme_pos + 3]);
            rest = after_scheme;
        }
    }
    result.push_str(rest);
    result
}

fn is_sensitive_key_name(key: &str) -> bool {
    let cleaned = key
        .trim_matches(|c: char| matches!(c, '"' | '\'' | '(' | '[' | '{' | ','))
        .to_ascii_lowercase();
    cleaned.contains("token")
        || cleaned.contains("secret")
        || cleaned.contains("password")
        || cleaned.contains("passwd")
        || cleaned.contains("passphrase")
        || cleaned.contains("apikey")
        || cleaned.contains("api_key")
        || cleaned.contains("api-key")
        || cleaned.contains("private_key")
        || cleaned.contains("signing_key")
        || cleaned.contains("authorization")
        || cleaned.contains("x-api-key")
        || cleaned.contains("cookie")
        || cleaned.contains("credential")
}

fn redact_sensitive_kv(input: &str, redactions: &mut u64) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        let ch = input[i..].chars().next().unwrap_or('\0');
        let ch_len = ch.len_utf8();

        if ch == '=' || ch == ':' {
            // Find the key immediately preceding this separator (UTF-8 char-boundary safe)
            let key_start = out
                .char_indices()
                .rfind(|&(_, c)| c.is_whitespace() || matches!(c, ',' | ';' | '{' | '(' | '['))
                .map(|(idx, c)| idx + c.len_utf8())
                .unwrap_or(0);
            let key_slice = &out[key_start..];

            if is_sensitive_key_name(key_slice) {
                out.push(ch);
                i += ch_len;

                // Preserve whitespace after ':' or '='
                while i < bytes.len() {
                    let ws = input[i..].chars().next().unwrap_or('\0');
                    if ws == ' ' || ws == '\t' {
                        out.push(ws);
                        i += ws.len_utf8();
                    } else {
                        break;
                    }
                }

                if i >= bytes.len() {
                    break;
                }

                let next_ch = input[i..].chars().next().unwrap_or('\0');
                if next_ch == '"' || next_ch == '\'' {
                    let quote = next_ch;
                    let val_start = i + quote.len_utf8();
                    let mut j = val_start;
                    let mut escaped = false;
                    while j < bytes.len() {
                        let c = input[j..].chars().next().unwrap_or('\0');
                        if escaped {
                            escaped = false;
                        } else if c == '\\' {
                            escaped = true;
                        } else if c == quote {
                            break;
                        }
                        j += c.len_utf8();
                    }
                    let val = &input[val_start..j];
                    out.push(quote);
                    if val == "[REDACTED]" || val.is_empty() {
                        out.push_str(val);
                    } else {
                        out.push_str("[REDACTED]");
                        *redactions += 1;
                    }
                    if j < bytes.len() {
                        out.push(quote);
                        i = j + quote.len_utf8();
                    } else {
                        i = j;
                    }
                    continue;
                } else {
                    let val_start = i;
                    let mut j = val_start;
                    while j < bytes.len() {
                        let c = input[j..].chars().next().unwrap_or('\0');
                        if c.is_whitespace() || matches!(c, ',' | ';' | ')' | '}' | ']') {
                            break;
                        }
                        j += c.len_utf8();
                    }
                    let val = &input[val_start..j];
                    let (_, val_core, val_trail) = split_token_delimiters(val);
                    let val_lower = val_core.to_ascii_lowercase();
                    if is_already_redacted(val)
                        || val_core.is_empty()
                        || val_lower == "bearer"
                        || val_lower == "basic"
                    {
                        out.push_str(val);
                    } else {
                        out.push_str("[REDACTED]");
                        out.push_str(val_trail);
                        *redactions += 1;
                    }
                    i = j;
                    continue;
                }
            }
        }

        out.push(ch);
        i += ch_len;
    }

    out
}

fn looks_like_secret_token(token: &str) -> bool {
    let trimmed = token.trim_matches(|c: char| {
        matches!(
            c,
            '"' | '\'' | ',' | ';' | ')' | ']' | '}' | '(' | '[' | '{' | ':' | '='
        )
    });
    let prefixes = [
        "sk-",
        "sk-ant-",
        "sk-proj-",
        "sk_live_",
        "sk_test_",
        "ghp_",
        "gho_",
        "github_pat_",
        "glpat-",
        "xoxb-",
        "xoxp-",
        "AKIA",
        "ASIA",
        "AIza",
        "npm_",
        "hf_",
        "whsec_",
        "harpia_",
        "hgl_",
        "eyJ",
    ];
    prefixes
        .iter()
        .any(|p| trimmed.starts_with(p) && trimmed.len() >= p.len() + 8)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn doctor_report_runs_real_checks_and_detects_git() {
        let engine = DiagnosticsEngine::new();
        let dir = std::env::temp_dir().join(format!("harpia-doctor-test-{}", Uuid::new_v4()));
        let created = std::fs::create_dir_all(&dir);
        assert!(created.is_ok());
        let report = engine.run_doctor("dev", "0.1.0", &dir, Some(&dir));
        assert!(!report.checks.is_empty());
        let git_check = report.checks.iter().find(|c| c.id == "git_binary");
        assert!(git_check.is_some());
        if let Some(gc) = git_check {
            assert_eq!(gc.status, DoctorCheckStatus::Ok);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn span_ring_buffer_bounds_at_capacity() {
        let engine = DiagnosticsEngine::new();
        for i in 0..(MAX_SPANS + 15) {
            let res = engine.record_span(RecordSpanParams {
                name: format!("span-{i}"),
                category: "git".to_owned(),
                duration_ms: 4,
                status: "ok".to_owned(),
                detail: None,
            });
            assert!(res.is_ok());
        }
        let spans = engine.list_spans();
        assert!(spans.is_ok());
        if let Ok(list) = spans {
            assert_eq!(list.len(), MAX_SPANS);
            assert_eq!(list.first().map(|s| s.name.as_str()), Some("span-15"));
        }
    }

    #[test]
    fn export_redacted_bundle_produces_valid_parseable_json_and_redacts_all_patterns() {
        let engine = DiagnosticsEngine::new();
        let dir = std::env::temp_dir().join(format!("harpia-bundle-test-{}", Uuid::new_v4()));
        let _ = std::fs::create_dir_all(&dir);

        let recorded = engine.record_span(RecordSpanParams {
            name: "auth.probe".to_owned(),
            category: "security".to_owned(),
            duration_ms: 12,
            status: "ok".to_owned(),
            detail: Some(
                "Authorization: Bearer opaque_token_xyz password=\"my secret pass\" https://alice:hunter2@example.com/api sk-1234567890abcdef"
                    .to_owned(),
            ),
        });
        assert!(recorded.is_ok());

        let bundle = engine.export_redacted_bundle("dev", "0.1.0", &dir, Some(&dir));
        assert!(bundle.is_ok());
        if let Ok(b) = bundle {
            // Must be valid, pretty-printed JSON
            let parsed: Result<serde_json::Value, _> = serde_json::from_str(&b.summary_json);
            assert!(parsed.is_ok(), "summary_json must parse cleanly");
            assert!(!b.summary_json.contains("opaque_token_xyz"));
            assert!(!b.summary_json.contains("my secret pass"));
            assert!(!b.summary_json.contains("hunter2"));
            assert!(!b.summary_json.contains("sk-1234567890abcdef"));
            assert!(b.summary_json.contains("[REDACTED]"));
            // Idempotency: re-running redactor on already-redacted text yields 0 new redactions
            let (again, count) = redact_sensitive_text(
                b.recent_spans
                    .first()
                    .and_then(|s| s.detail.as_deref())
                    .unwrap_or(""),
            );
            assert_eq!(count, 0);
            assert!(!again.contains("hunter2"));
        }

        // PEM multiline block redaction
        let pem = "prefix -----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA...\n-----END RSA PRIVATE KEY----- suffix";
        let (clean_pem, pem_count) = redact_sensitive_text(pem);
        assert_eq!(pem_count, 1);
        assert!(!clean_pem.contains("MIIEowIBAAKCAQEA"));
        assert!(clean_pem.contains("[REDACTED_PEM_BLOCK]"));

        // UTF-8 multi-byte whitespace before sensitive key must not panic
        let (clean_utf8, utf8_count) =
            redact_sensitive_text("\u{00A0}\u{3000}password=secret_utf8");
        assert_eq!(utf8_count, 1);
        assert!(!clean_utf8.contains("secret_utf8"));

        // key=Bearer <token>, quoted Bearer, and newline isolation
        let (clean_bearer, _) = redact_sensitive_text(
            "Authorization:Bearer tok_12345\nBearer \"quoted secret\"\nBearer\nnext_line_ok",
        );
        assert!(!clean_bearer.contains("tok_12345"));
        assert!(!clean_bearer.contains("quoted secret"));
        assert!(clean_bearer.contains("next_line_ok"));

        // Embedded JSON delimiter preservation + idempotency
        let (clean_json_str, c1) =
            redact_sensitive_text("{\"val\": \"sk-1234567890abcdef\", \"ok\": true}");
        assert_eq!(c1, 1);
        let reparsed: Result<serde_json::Value, _> = serde_json::from_str(&clean_json_str);
        assert!(
            reparsed.is_ok(),
            "embedded JSON delimiters must remain valid"
        );
        let (_, c2) = redact_sensitive_text(&clean_json_str);
        assert_eq!(c2, 0);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
